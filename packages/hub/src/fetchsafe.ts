import { chmodSync, renameSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolvesPrivate } from './webpush.ts';

export type Lookup = (host: string) => Promise<string[]>;

/** The most one media fetch may bring in: DITHER_MEDIA_MAX_MB, 500 MB unless told otherwise. */
const MEDIA_MAX_BYTES = Math.max(1, Number(process.env.DITHER_MEDIA_MAX_MB) || 500) * 1024 * 1024;

type PublicFetch = { ok: true; mime: string; bytes: number } | { ok: false; status: number; error: string };

/** Thrown when a name points anywhere but the public internet. */
class PrivateAddressError extends Error {
  status = 403;
}

/**
 * Sends a request to an already-checked IP, keeping the original Host and TLS SNI, with redirects, proxy and
 * credentials off. Eliminates DNS-rebinding TOCTOU between resolution and connect.
 */
export function sendToAddress(
  u: URL,
  ip: string,
  base: typeof fetch = fetch,
  init?: RequestInit,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addr = ip.replace(/^\[|\]$/g, '');
  const at = new URL(u.href);
  at.hostname = addr.includes(':') ? `[${addr}]` : addr;
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(extraHeaders ?? {})) headers.set(k, v);
  headers.set('host', u.host);
  return base(at.href, {
    ...init,
    headers,
    redirect: 'manual',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    proxy: false,
    ...(u.protocol === 'https:' && !isIP(host) ? { tls: { serverName: host } } : {}),
  } as RequestInit);
}

/**
 * fetch(), but to the address the name was checked at: every address it resolves to must be public, and the request
 * is sent to the first of them, with the name in Host and in TLS's server name. A name that resolves to something
 * else by the time the request goes out (DNS rebinding) changes nothing. Redirects are left to the caller.
 */
export function pinnedFetch(o: { lookup?: Lookup; fetch?: typeof fetch; headers?: Record<string, string> } = {}): typeof fetch {
  const base = o.fetch ?? fetch;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new PrivateAddressError('not http');
    if (u.username || u.password) throw new PrivateAddressError('credentials in the URL');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const where = await resolvesPrivate(host, o.lookup);
    if (where.private || !where.addresses.length) throw new PrivateAddressError(`${host} is not a public address`);
    return sendToAddress(u, where.addresses[0], base, init, o.headers);
  }) as typeof fetch;
}

/**
 * GET a URL that someone else chose (an embed's image, an avatar a network named) into a file, for the media proxy:
 * the public internet only, every redirect checked again and pinned to the resolved IP, at most `maxBytes` written,
 * streamed so memory stays flat. The file appears only when the whole body arrived. DITHER_MEDIA_ALLOW_PRIVATE=1
 * lifts the address check (a homeserver on this machine in a testbed).
 */
export async function fetchPublicToFile(
  raw: string,
  file: string,
  opts: { maxBytes?: number; timeoutMs?: number; allowPrivate?: boolean; lookup?: Lookup; fetch?: typeof fetch; headers?: Record<string, string> } = {},
): Promise<PublicFetch> {
  const max = opts.maxBytes ?? MEDIA_MAX_BYTES;
  const allowPrivate = opts.allowPrivate ?? process.env.DITHER_MEDIA_ALLOW_PRIVATE === '1';
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
  const base = opts.fetch ?? fetch;
  let url = raw;
  for (let hop = 0; hop <= 5; hop++) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return { ok: false, status: 400, error: 'not a URL' };
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, status: 400, error: 'not http' };
    if (u.username || u.password) return { ok: false, status: 400, error: 'credentials in the URL' };
    let res: Response;
    if (allowPrivate) {
      res = await base(u.href, {
        ...(opts.headers ? { headers: new Headers(opts.headers) } : {}),
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        proxy: false,
        signal,
      } as RequestInit);
    } else {
      const where = await resolvesPrivate(u.hostname, opts.lookup);
      if (where.private || !where.addresses.length) return { ok: false, status: 403, error: 'not a public address' };
      res = await sendToAddress(u, where.addresses[0], base, { signal }, opts.headers);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      try {
        url = new URL(location, u).toString();
      } catch {
        return { ok: false, status: 502, error: 'bad redirect' };
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 502, error: `upstream ${res.status}` };
    }
    if (Number(res.headers.get('content-length') ?? 0) > max) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 413, error: 'too large' };
    }
    const mime = res.headers.get('content-type') ?? 'application/octet-stream';
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const sink = Bun.file(tmp).writer();
    let bytes = 0;
    try {
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > max) {
            await reader.cancel().catch(() => {});
            throw new RangeError('too large');
          }
          sink.write(value);
        }
      }
      await sink.end();
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      return { ok: true, mime, bytes };
    } catch (e) {
      await Promise.resolve(sink.end()).catch(() => {});
      rmSync(tmp, { force: true });
      if (e instanceof RangeError) return { ok: false, status: 413, error: 'too large' };
      throw e;
    }
  }
  return { ok: false, status: 502, error: 'too many redirects' };
}
