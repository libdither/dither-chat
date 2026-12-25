import type { NetSearchView } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { absorbIdentities, api } from '../state.ts';
import { useLifetime } from './lifetime.ts';

type NetworkCommand =
  | { kind: 'start'; q: string }
  | { kind: 'more' | 'follow'; id: string };

export type NetworkState =
  | { tag: 'idle'; view: null }
  | { tag: 'asking'; view: NetSearchView | null }
  | { tag: 'showing'; view: NetSearchView }
  | { tag: 'failed'; view: NetSearchView | null; error: string; retry: NetworkCommand };

function request(cmd: NetworkCommand, signal: AbortSignal): Promise<NetSearchView> {
  const base = '/api/search/network';
  if (cmd.kind === 'start') return api(base, { signal, body: { q: cmd.q } });
  const url = `${base}/${encodeURIComponent(cmd.id)}`;
  return cmd.kind === 'more' ? api(`${url}/more`, { signal, body: {} }) : api(url, { signal });
}

/** The parent is keyed by query. Asking for more supersedes any earlier poll.
 * Only a user action sends a POST. Polls and their retries read the job by ID. */
export function useNetworkSearch(q: string) {
  const [state, setState] = useState<NetworkState>({ tag: 'idle', view: null });
  const [command, setCommand] = useState<NetworkCommand | null>(null);
  const life = useLifetime(command);
  const send = (next: NetworkCommand) => {
    setState({ tag: 'asking', view: state.view });
    setCommand({ ...next });
  };
  useEffect(() => {
    if (!command || life.aborted) return;
    let timer: ReturnType<typeof setTimeout>;
    async function run(cmd: NetworkCommand) {
      if (life.aborted) return;
      try {
        const view = await request(cmd, life);
        if (life.aborted) return;
        absorbIdentities(view.identities, { quietUnasked: true });
        setState({ tag: 'showing', view });
        if (view.running) timer = setTimeout(() => void run({ kind: 'follow', id: view.id }), 1000);
      } catch (error) {
        if (life.aborted) return;
        const expired = (error as { status?: number })?.status === 404;
        setState(({ view }) => ({
          tag: 'failed', view,
          error: expired ? 'That search is over. Search again.' : (error as Error)?.message || 'Search failed',
          retry: expired ? { kind: 'start', q } : cmd,
        }));
      }
    }
    void run(command);
    return () => clearTimeout(timer);
  }, [life]);
  return { state, send };
}
