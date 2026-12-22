import type { ValidationResult } from '../validate.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Decode<Input, Output> = (raw: Input) => ValidationResult<Output>;

/** Only method, path and optional decoders exist at runtime. A response type never adds a browser dependency. */
export interface Endpoint<Method extends HttpMethod, Path extends string, Params, Query, Body, Result> {
  readonly method: Method;
  readonly path: Path;
  readonly params?: Decode<Record<string, string>, Params>;
  readonly query?: Decode<URLSearchParams, Query>;
  readonly body?: Decode<Record<string, unknown>, Body>;
  readonly result?: Result;
}

// The router also accepts constrained segments such as :id([\w-]+).
type Name<S> = S extends `${infer N}(${string})` ? N : S;
type Keys<Path> = Path extends `${string}:${infer Segment}/${infer Rest}` ? Name<Segment> | Keys<Rest>
  : Path extends `${string}:${infer Segment}` ? Name<Segment> : never;
type Params<Path> = [Keys<Path>] extends [never] ? undefined : Record<Keys<Path>, string>;

/** Specify the payloads once and infer the method, path and required params from the template. */
export function endpoint<Result, Body = undefined, Query = undefined>() {
  return <M extends HttpMethod, Path extends string>(
    method: M,
    path: Path,
    decode?: Pick<Endpoint<M, Path, Params<Path>, Query, Body, Result>, 'params' | 'query' | 'body'>,
  ): Endpoint<M, Path, Params<Path>, Query, Body, Result> => ({ method, path, ...decode });
}

export function buildPath<P, Q>(
  endpoint: Endpoint<HttpMethod, string, P, Q, unknown, unknown>,
  params: NoInfer<P>,
  query: NoInfer<Q>,
): string {
  const path = endpoint.path.replace(/:(\w+)(?:\([^)]+\))?/g, (_, name: string) =>
    encodeURIComponent((params as Record<string, string>)[name]));
  if (!query) return path;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) search.set(key, String(value));
  return search.size ? path + '?' + search : path;
}
