import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import type { api } from '../api.ts';
import type { ClientStore } from './store.ts';

type RetentionClient = Pick<ClientStore, 'connected' | 'retention' | 'eventHooks'> & { api: typeof api };

export function createRetention({ api, connected, eventHooks, retention }: RetentionClient) {
  /** The load in flight, or the last one that worked; null after one that failed, so the next call asks again. */
  let loading: Promise<void> | null = null;
  let inFlight = false;

  function loadRetention(): Promise<void> {
    if (!loading) {
      inFlight = true;
      loading = api<P.RetentionSettings>('/api/retention').then(
        (r) => void (retention.value = r),
        () => void (loading = null),
      );
      void loading.finally(() => (inFlight = false));
    }
    return loading;
  }

  let started = false;
  /**
   * Load the settings, and again on every (re)connect: a start that found the hub out of reach (the device between
   * networks, as it woke) would otherwise show the defaults until the page reloaded, and a change made on another device
   * while this one was away comes in too.
   */
  function startRetention(): void {
    if (started) return;
    started = true;
    void loadRetention();
    effect(() => {
      if (!connected.value || inFlight) return;
      loading = null;
      void loadRetention();
    });
  }

  eventHooks.add((ev) => {
    if (ev.t === 'retention') retention.value = ev.retention;
  });

  return { loadRetention, startRetention };
}
