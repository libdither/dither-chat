import { expect, test } from 'bun:test';
import { buildPath, http } from '@dither-chat/protocol';
import { apiHooks, apiNetworkErrorHooks, callEndpoint } from '../src/api.ts';

test('typed calls use api hooks, JSON serialization and the endpoint method', async () => {
  const requests: Request[] = [];
  const calls: unknown[] = [];
  const hook = (path: string, init?: { method?: string; body?: unknown }) => calls.push([path, init?.method, init?.body]);
  const original = globalThis.fetch;
  apiHooks.add(hook);
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    requests.push(new Request(new URL(path, 'https://hub.example'), init));
    return Response.json({ ok: true });
  }) as typeof fetch;
  try {
    const body = { enabled: false };
    expect(await callEndpoint(http.editAccount, { params: { id: 'test' }, body })).toEqual({ ok: true });
    expect(calls).toEqual([['/api/accounts/test', 'PATCH', body]]);
    expect(requests[0].method).toBe('PATCH');
    expect(requests[0].headers.get('content-type')).toBe('application/json');
    expect(await requests[0].json()).toEqual(body);
    expect(buildPath(http.candidates, undefined, { q: 'a + b', except: undefined })).toBe('/api/persons/candidates?q=a+%2B+b');
    expect(buildPath(http.removeAccount, { id: 'test' }, {})).toBe('/api/accounts/test');
  } finally {
    apiHooks.delete(hook);
    globalThis.fetch = original;
  }
});

test('early answers, progress, refusals and network failures follow api semantics', async () => {
  let answered = false;
  let bytes = 0;
  let errors = 0;
  const hook = () => errors++;
  apiNetworkErrorHooks.add(hook);
  const early = (res: Response | Promise<Response>) => ({ res: Promise.resolve(res), abort() {} });
  try {
    const result = await callEndpoint(http.sessions, {
      early: early(Response.json({ sessions: [] })),
      quiet: 5000,
      signal: new AbortController().signal,
      onAnswer: () => { answered = true; },
      onBytes: (n) => { bytes = n; },
    });
    expect(result.sessions).toEqual([]);
    expect(answered).toBe(true);
    expect(bytes).toBeGreaterThan(0);
    const refusal = Response.json({ error: 'missing' }, { status: 404 });
    await expect(callEndpoint(http.policy, { early: early(refusal) })).rejects.toMatchObject({ message: 'missing', status: 404 });
    expect(errors).toBe(0);
    await expect(callEndpoint(http.policy, { early: early(Promise.reject(new TypeError('offline'))) })).rejects.toThrow('offline');
    expect(errors).toBe(1);
  } finally {
    apiNetworkErrorHooks.delete(hook);
  }
});

function wrongCalls() {
  // @ts-expect-error constrained ids are strings
  buildPath(http.about, { id: 2 }, {});
  // @ts-expect-error path params are required
  callEndpoint(http.about);
  // @ts-expect-error incorrect param name
  callEndpoint(http.factor, { params: { id: 'x' }, body: { rejected: false } });
  // @ts-expect-error days is numeric
  callEndpoint(http.scores, { query: { days: 'seven' } });
  // @ts-expect-error missing request body
  callEndpoint(http.editAccount, { params: { id: 'test' } });
  // @ts-expect-error rejected is boolean
  callEndpoint(http.factor, { params: { key: 'x' }, body: { rejected: 1 } });
  // @ts-expect-error GET takes no body
  callEndpoint(http.policy, { body: {} });
  // @ts-expect-error the caller cannot supply its own response shape
  const wrong: Promise<{ devices: string[] }> = callEndpoint(http.sessions);
  return wrong;
}
void wrongCalls;
