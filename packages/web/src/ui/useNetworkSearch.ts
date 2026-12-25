import type { NetSearchView } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { absorbIdentities, api } from '../state.ts';
import { useLifetime } from './lifetime.ts';
import type { NetworkCommand } from './networkSearch.ts';

export type NetworkState =
  | { tag: 'idle'; view: null }
  | { tag: 'asking'; view: NetSearchView | null }
  | { tag: 'showing'; view: NetSearchView }
  | { tag: 'failed'; view: NetSearchView | null; error: string; retry: NetworkCommand };

/** The parent is keyed by query. Asking for more supersedes a running poll,
 * so its late snapshot cannot replace the newly requested batch. */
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
    const follow = async () => {
      const { followNetworkSearch } = await import('./networkSearch.ts');
      if (life.aborted) return;
      const result = await followNetworkSearch(command, api, (view) => {
        if (life.aborted) return;
        absorbIdentities(view.identities, { quietUnasked: true });
        setState({ tag: 'showing', view });
      }, life);
      if (life.aborted || result._tag === 'Success') return;
      const problem = result.failure;
      setState(({ view }) => ({
        tag: 'failed', view, error: problem.message,
        retry: problem.kind === 'expired' || !view ? { kind: 'start', q } : { kind: 'follow', id: view.id },
      }));
    };
    void follow().catch((e) => {
      if (!life.aborted) setState(({ view }) => ({ tag: 'failed', view, error: e.message, retry: command }));
    });
  }, [life]);
  return { state, send };
}
