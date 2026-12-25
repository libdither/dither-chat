/** Loaded only on explicit network search. One interruptible job owns the initial
 * request, the wait between snapshots, and the HTTP read in flight. Never replay
 * a POST automatically. An interrupted client stops following the hub's job. */
import type { NetSearchView } from '@dither-chat/protocol';
import * as Effect from 'effect/Effect';

export type NetworkCommand =
  | { kind: 'start'; q: string }
  | { kind: 'more' | 'follow'; id: string };

type Request = (path: string, init: { signal: AbortSignal; body?: unknown }) => Promise<NetSearchView>;

export function followNetworkSearch(command: NetworkCommand, request: Request, publish: (view: NetSearchView) => void, signal: AbortSignal) {
  const ask = (cmd: NetworkCommand) => Effect.tryPromise({
    try: (signal) => {
      const base = '/api/search/network';
      if (cmd.kind === 'start') return request(base, { signal, body: { q: cmd.q } });
      const url = `${base}/${encodeURIComponent(cmd.id)}`;
      return cmd.kind === 'more' ? request(`${url}/more`, { signal, body: {} }) : request(url, { signal });
    },
    catch: (error) => (error as { status?: number })?.status === 404
      ? { kind: 'expired' as const, message: 'That search is over. Search again.' }
      : { kind: 'failed' as const, message: (error as Error)?.message || 'Search failed' },
  });
  const job = Effect.gen(function* () {
    let view = yield* ask(command);
    while (true) {
      publish(view);
      if (!view.running) return;
      yield* Effect.sleep(1000);
      view = yield* ask({ kind: 'follow', id: view.id });
    }
  });
  return Effect.runPromise(Effect.result(job), { signal });
}
