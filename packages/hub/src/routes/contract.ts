import type { Endpoint, HttpMethod } from '@dither-chat/protocol';
import type { ValidationResult } from '@dither-chat/protocol/validate';
import { HttpError, type RouteCall, type Router } from '../router.ts';

function decode<T>(result: ValidationResult<T>): T {
  if (!result.ok) throw new HttpError(400, result.error);
  return result.value;
}

// Only the checked success and error helpers can finish a JSON handler.
declare const checked: unique symbol;
type Reply = Response & { [checked]: true };

type Call<C, P, Q, B, R> = Pick<RouteCall<C>, 'ctx' | 'req'> & {
  params: P;
  query: Q;
  json: () => Promise<B>;
  ok: (result: R, status?: number, headers?: Record<string, string>) => Reply;
  bad: (...args: Parameters<RouteCall<C>['bad']>) => Reply;
};

/** Keep Router's byte limits, object check, 405s and error serialization. Read the body only
 * when asked, after any availability/permission checks that take precedence over a bad body. */
export function route<C, P, Q, B, R>(
  router: Router<C>,
  endpoint: Endpoint<HttpMethod, string, P, Q, B, R>,
  handler: (call: Call<C, NoInfer<P>, NoInfer<Q>, NoInfer<B>, NoInfer<R>>) => Reply | Promise<Reply>,
) {
  router.on(endpoint.method, endpoint.path, (call) => {
    const search = call.url.searchParams;
    return handler({
      ctx: call.ctx,
      req: call.req,
      ok: call.ok as Call<C, P, Q, B, R>['ok'],
      bad: call.bad as Call<C, P, Q, B, R>['bad'],
      params: endpoint.params ? decode(endpoint.params(call.params)) : call.params as P,
      // URLSearchParams.get returns the first occurrence, even for repeated keys.
      query: endpoint.query ? decode(endpoint.query(search)) : Object.fromEntries([...search].reverse()) as Q,
      json: async () => endpoint.body ? decode(endpoint.body(await call.json())) : call.json<B>(),
    });
  }, { lazyParams: true });
}
