/**
 * Lightweight typed HTTP router and JSON body guards shared by the hub server, approvals, and sub-routers.
 *
 * Guarantees:
 * - Declarative method + path pattern matching (exact string, `:param` template, or RegExp).
 * - Automatic `405 Method Not Allowed` with an `Allow` header when a path matches another method.
 * - Centralized `readJsonBody(req, maxBytes)` enforcing a byte cap (`413 Payload Too Large`, checking both
 *   Content-Length and streamed body bytes) and returning `400 Bad Request` on malformed JSON.
 */

type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const METHOD_ORDER: readonly HttpMethod[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Global default cap for JSON API request bodies (1 MiB). */
export const DEFAULT_JSON_MAX_BYTES = 1024 * 1024;

interface ReadJsonOpts {
  /** Allow an empty body and return `{}` (default: true). */
  allowEmpty?: boolean;
  /** Require the parsed value to be a plain JSON object (non-null, non-array; default: false). */
  requireObject?: boolean;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra?: Record<string, unknown>,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * Read and parse a JSON request body with a strict byte limit.
 * Throws `HttpError(413)` if Content-Length or streamed bytes exceed `maxBytes`,
 * and `HttpError(400)` on malformed JSON (or non-object when `requireObject` is set).
 */
export async function readJsonBody<T = Record<string, unknown>>(
  req: Request,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
  opts: ReadJsonOpts = {},
): Promise<T> {
  const allowEmpty = opts.allowEmpty !== false;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!allowEmpty) throw new HttpError(400, 'Expected a JSON body');
    return {} as T;
  }

  const clHeader = req.headers.get('content-length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new HttpError(413, 'Request body too large');
    }
  }

  let text = '';
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(413, 'Request body too large');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total > 0) {
      const merged = chunks.length === 1 ? chunks[0]! : concatBytes(chunks, total);
      text = new TextDecoder().decode(merged);
    }
  }

  if (!text.trim()) {
    if (!allowEmpty) throw new HttpError(400, 'Expected a JSON body');
    return {} as T;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }

  if (opts.requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new HttpError(400, 'Expected a JSON object');
  }

  return parsed as T;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function methodNotAllowed(allowed: Iterable<string>, headers?: Record<string, string>): Response {
  const set = new Set(allowed);
  const ordered = METHOD_ORDER.filter((m) => set.has(m));
  for (const m of set) if (!ordered.includes(m as HttpMethod)) ordered.push(m as HttpMethod);
  const allow = ordered.join(', ');
  return Response.json(
    { error: `Method not allowed; use ${allow}` },
    { status: 405, headers: { allow, ...headers } },
  );
}

function jsonOk(data: unknown = { ok: true }, status = 200, headers?: Record<string, string>): Response {
  return Response.json(data, headers ? { status, headers } : { status });
}

export function jsonErr(message: string, status = 400, extra?: Record<string, unknown>, headers?: Record<string, string>): Response {
  const body = extra ? { error: message, ...extra } : { error: message };
  return Response.json(body, headers ? { status, headers } : { status });
}

type RoutePattern = string | RegExp;

export interface RouteCall<Ctx> {
  req: Request;
  url: URL;
  path: string;
  method: HttpMethod;
  ctx: Ctx;
  params: Record<string, string>;
  match: RegExpMatchArray;
  num: (key: string) => number | null;
  json: <T = Record<string, unknown>>(maxBytes?: number, opts?: ReadJsonOpts) => Promise<T>;
  ok: (data?: unknown, status?: number, headers?: Record<string, string>) => Response;
  bad: (message: string, status?: number, extra?: Record<string, unknown>, headers?: Record<string, string>) => Response;
}

type RouteHandler<Ctx> = (call: RouteCall<Ctx>) => Promise<Response> | Response;

interface CompiledPattern {
  test(path: string): { params: Record<string, string>; match: RegExpMatchArray } | null;
}

export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'Invalid URL encoding');
  }
}

function compilePattern(pattern: RoutePattern, lazyParams = false): CompiledPattern {
  if (pattern instanceof RegExp) {
    return {
      test(path) {
        const m = path.match(pattern);
        if (!m) return null;
        const params: Record<string, string> = {};
        if (m.groups) {
          for (const [k, v] of Object.entries(m.groups)) {
            if (v !== undefined) params[k] = safeDecode(v);
          }
        }
        return { params, match: m };
      },
    };
  }
  if (!pattern.includes(':')) {
    return {
      test(path) {
        if (path !== pattern) return null;
        const m = [path] as RegExpMatchArray;
        m.index = 0;
        m.input = path;
        return { params: {}, match: m };
      },
    };
  }
  const names: string[] = [];
  const escaped = pattern
    .split('/')
    .map((seg) => {
      if (!seg.startsWith(':')) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const custom = seg.match(/^:([A-Za-z_][\w]*)\((.+)\)$/);
      if (custom) {
        names.push(custom[1]!);
        return `(${custom[2]!})`;
      }
      const name = seg.slice(1);
      names.push(name);
      return '([^/]+)';
    })
    .join('/');
  const re = new RegExp(`^${escaped}$`);
  return {
    test(path) {
      const m = path.match(re);
      if (!m) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < names.length; i++) {
        const raw = m[i + 1];
        // Some handlers check feature availability or the body before reading a free-form key.
        // Keep that ordering even for malformed escapes, including a wrong method's 405.
        if (lazyParams && raw?.includes('%')) {
          Object.defineProperty(params, names[i]!, { enumerable: true, get: () => safeDecode(raw) });
        } else {
          params[names[i]!] = raw === undefined ? '' : safeDecode(raw);
        }
      }
      return { params, match: m };
    },
  };
}

type RouteEntry<Ctx> = { kind: 'route'; order: number; methods: readonly HttpMethod[]; compiled: CompiledPattern; handler: RouteHandler<Ctx> };
type MountEntry<Ctx> = { kind: 'mount'; order: number; predicate: (path: string) => boolean; handler: (req: Request, url: URL, ctx: Ctx) => Promise<Response | null> | Response | null };
type RouterEntry<Ctx> = RouteEntry<Ctx> | MountEntry<Ctx>;

export class Router<Ctx = undefined> {
  /** Dynamic (regex/param) routes and mounts, in registration order. */
  private dynamic: RouterEntry<Ctx>[] = [];
  /** Exact-path static routes keyed by pathname for O(1) lookup, preserving registration order via `order`. */
  private exact = new Map<string, RouteEntry<Ctx>[]>();
  private nextOrder = 0;

  constructor(private readonly defaultMaxBytes = DEFAULT_JSON_MAX_BYTES) {}

  on(methods: HttpMethod | readonly HttpMethod[], pattern: RoutePattern, handler: RouteHandler<Ctx>, opts?: { lazyParams?: boolean }): this {
    const list = typeof methods === 'string' ? [methods] : methods;
    const order = this.nextOrder++;
    const entry: RouteEntry<Ctx> = { kind: 'route', order, methods: list, compiled: compilePattern(pattern, opts?.lazyParams), handler };
    if (typeof pattern === 'string' && !pattern.includes(':')) {
      const bucket = this.exact.get(pattern);
      if (bucket) bucket.push(entry);
      else this.exact.set(pattern, [entry]);
    } else {
      this.dynamic.push(entry);
    }
    return this;
  }

  get(pattern: RoutePattern, handler: RouteHandler<Ctx>): this {
    return this.on('GET', pattern, handler);
  }

  post(pattern: RoutePattern, handler: RouteHandler<Ctx>): this {
    return this.on('POST', pattern, handler);
  }

  put(pattern: RoutePattern, handler: RouteHandler<Ctx>): this {
    return this.on('PUT', pattern, handler);
  }

  patch(pattern: RoutePattern, handler: RouteHandler<Ctx>): this {
    return this.on('PATCH', pattern, handler);
  }

  delete(pattern: RoutePattern, handler: RouteHandler<Ctx>): this {
    return this.on('DELETE', pattern, handler);
  }

  mount(
    predicate: (path: string) => boolean,
    handler: (req: Request, url: URL, ctx: Ctx) => Promise<Response | null> | Response | null,
  ): this {
    this.dynamic.push({ kind: 'mount', order: this.nextOrder++, predicate, handler });
    return this;
  }

  async dispatch(req: Request, url: URL, ctx: Ctx): Promise<Response | null> {
    const path = url.pathname;
    const method = req.method.toUpperCase() as HttpMethod;
    const allowed = new Set<HttpMethod>();
    const exactList = this.exact.get(path);

    // Merge-walk exact matches for `path` and dynamic/mount entries strictly in registration `order`.
    let ei = 0;
    let di = 0;
    const eLen = exactList?.length ?? 0;
    const dLen = this.dynamic.length;
    while (ei < eLen || di < dLen) {
      const entry =
        ei < eLen && (di >= dLen || exactList![ei]!.order < this.dynamic[di]!.order)
          ? exactList![ei++]!
          : this.dynamic[di++]!;
      if (entry.kind === 'mount') {
        if (!entry.predicate(path)) continue;
        try {
          const res = await entry.handler(req, url, ctx);
          if (res) return res;
        } catch (e) {
          if (e instanceof HttpError) return jsonErr(e.message, e.status, e.extra, e.headers);
          throw e;
        }
        continue;
      }

      let hit: { params: Record<string, string>; match: RegExpMatchArray } | null;
      try {
        hit = entry.compiled.test(path);
      } catch (e) {
        if (e instanceof HttpError) return jsonErr(e.message, e.status, e.extra, e.headers);
        throw e;
      }
      if (!hit) continue;

      if (!entry.methods.includes(method)) {
        for (const m of entry.methods) allowed.add(m);
        continue;
      }

      const call: RouteCall<Ctx> = {
        req,
        url,
        path,
        method,
        ctx,
        params: hit.params,
        match: hit.match,
        num: (k) => (url.searchParams.get(k) ? Number(url.searchParams.get(k)) : null),
        json: <T = Record<string, unknown>>(maxBytes = this.defaultMaxBytes, opts?: ReadJsonOpts) =>
          readJsonBody<T>(req, maxBytes, { requireObject: true, ...opts }),
        ok: jsonOk,
        bad: jsonErr,
      };
      try {
        return await entry.handler(call);
      } catch (e) {
        if (e instanceof HttpError) return jsonErr(e.message, e.status, e.extra, e.headers);
        throw e;
      }
    }

    if (allowed.size > 0) return methodNotAllowed(allowed);
    return null;
  }
}
