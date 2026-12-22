import { expect, test } from 'bun:test';
import { buildPath, endpoint, http } from '@dither-chat/protocol';
import { Router } from '../src/router.ts';
import { route } from '../src/routes/contract.ts';
import type { HubRouteContext } from '../src/routes/context.ts';
import { buildApiRouter } from '../src/server.ts';

test('the API router registers every declared HTTP method and path exactly once', () => {
  const registrations: string[] = [];
  class Inventory extends Router<HubRouteContext> {
    override on(...args: Parameters<Router<HubRouteContext>['on']>) {
      const [methods, pattern] = args;
      for (const method of typeof methods === 'string' ? [methods] : methods) registrations.push(`${method} ${pattern}`);
      return super.on(...args);
    }
  }
  buildApiRouter(new Inventory());
  const declared = Object.values(http).map(({ method, path }) => `${method} ${path}`);
  expect(declared.length).toBeGreaterThan(0);
  expect(new Set(declared).size).toBe(declared.length);
  for (const key of declared) expect(registrations.filter((r) => r === key)).toEqual([key]);
});

const edit = endpoint<{ key: string; count: number }, { count: number }, { q: string }>()('PATCH', '/api/test/:key', {
  params: ({ key }) => key === 'invalid' ? { ok: false, error: 'bad key' } : { ok: true, value: { key } },
  query: (s) => s.has('q') ? { ok: true, value: { q: s.get('q')! } } : { ok: false, error: 'missing q' },
  body: ({ count }) => typeof count === 'number' ? { ok: true, value: { count } } : { ok: false, error: 'bad count' },
});

test('dispatch decodes each part once and preserves headers, status, errors and the router byte cap', async () => {
  const router = new Router(32);
  route(router, edit, async ({ params, query, json, ok }) => {
    const { count } = await json();
    return ok({ key: params.key + query.q, count }, 201, { 'cache-control': 'no-store' });
  });
  const dispatch = (path: string, body: string) => {
    const url = new URL(path, 'https://hub.example');
    return router.dispatch(new Request(url, { method: 'PATCH', body }), url, undefined);
  };
  const path = buildPath(edit, { key: 'a/%2F ?' }, { q: ' +&' });
  expect(path).toBe('/api/test/a%2F%252F%20%3F?q=+%2B%26');
  const res = await dispatch(path, '{"count":3}');
  expect(res?.status).toBe(201);
  expect(res?.headers.get('cache-control')).toBe('no-store');
  expect(await res?.json()).toEqual({ key: 'a/%2F ? +&', count: 3 });
  for (const [url, body, status, error] of [
    ['/api/test/invalid?q=', '{}', 400, 'bad key'],
    ['/api/test/id', '{}', 400, 'missing q'],
    [path, '{}', 400, 'bad count'],
    [path, '[]', 400, 'Expected a JSON object'],
    [path, '{', 400, 'Invalid JSON body'],
    [path, 'x'.repeat(33), 413, 'Request body too large'],
  ] as const) {
    const failure = await dispatch(url, body);
    expect(failure?.status).toBe(status);
    expect(await failure?.json()).toEqual({ error });
  }
});

test('existing routes retain constrained ids, first query value and refusal order', async () => {
  const router = buildApiRouter();
  const ctx = {
    opts: {},
    auth: { list: () => [] },
    store: { mergeCandidates: (q: string, except: string | null) => ({ q, except }) },
  } as unknown as HubRouteContext;
  const request = (path: string, method = 'GET', body?: string) => {
    const url = new URL(path, 'https://hub.example');
    return router.dispatch(new Request(url, { method, body }), url, ctx);
  };
  expect(await request('/api/accounts/bad.id', 'DELETE')).toBeNull();
  expect((await request('/api/accounts/kinds/a.b/ask', 'POST'))?.status).toBe(409);
  expect((await request('/api/accounts/test'))?.headers.get('allow')).toBe('PATCH, DELETE');
  expect((await request('/api/sessions'))?.headers.get('cache-control')).toBe('no-store');
  expect(await (await request('/api/persons/candidates?q=a&q=b'))?.json()).toEqual({ q: 'a', except: null });
  expect(await (await request('/api/people/test/zone', 'PUT', '{}'))?.json()).toEqual({ error: 'zone: an IANA name, or null' });
  expect((await request('/api/triage/factors/%ZZ'))?.status).toBe(405);
  expect((await request('/api/triage/factors/%ZZ', 'POST', '{'))?.status).toBe(404);
  ctx.opts.votes = {} as NonNullable<HubRouteContext['opts']['votes']>;
  expect(await (await request('/api/triage/factors/%ZZ', 'POST', '{}'))?.json()).toEqual({ error: 'Say rejected: true or false' });
  expect(await (await request('/api/triage/factors/%ZZ', 'POST', '{"rejected":true}'))?.json()).toEqual({ error: 'Invalid URL encoding' });
});

// Compile-time checks only. A handler cannot substitute its own response type.
function wrongResults() {
  const router = new Router();
  // @ts-expect-error count must be numeric
  route(router, edit, ({ ok }) => ok({ key: 'test', count: 'wrong' }));
  // @ts-expect-error a raw response would bypass the result contract
  route(router, edit, () => Response.json({}));
}
void wrongResults;
