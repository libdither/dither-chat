import { createHmac } from 'node:crypto';

const SECRETS = new WeakMap<Function, string>();

/**
 * Signs a stored media URL into the hub's /media path (server.ts checks it). Its own module so worker threads
 * (search-worker.ts, bootstrap-worker.ts) sign as the hub's does without loading the server.
 */
export function mediaSigner(secret: string) {
  // The same link signs the same way every time: a bootstrap signs every picture it names (15k on the live hub), so
  // they are remembered rather than worked out again.
  const signed = new Map<string, string>();
  const fn = (raw: string | null | undefined, accountId: string | null | undefined): string | null => {
    if (!raw) return null;
    if (raw.startsWith('data:')) return raw;
    const key = `${raw}|${accountId ?? ''}`;
    const hit = signed.get(key);
    if (hit) return hit;
    const sig = createHmac('sha256', secret).update(key).digest('base64url').slice(0, 16);
    const out = `/media/${sig}/${Buffer.from(raw).toString('base64url')}${accountId ? `?a=${accountId}` : ''}`;
    if (signed.size >= 100_000) signed.clear();
    signed.set(key, out);
    return out;
  };
  SECRETS.set(fn, secret);
  return fn;
}

/** The secret a signer made with `mediaSigner` uses, or undefined for any other signer function. */
export function mediaSignerSecret(fn: Function): string | undefined {
  return SECRETS.get(fn);
}
