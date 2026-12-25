/** Work owned by one mounted feature. A key change gets a fresh destination during render,
 * even on A → B → A. Dispose at commit, before any passive effects for the next visit. */
import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';

export function useLifetime(key: unknown): AbortSignal {
  const owner = useMemo(() => new AbortController(), [key]);
  useLayoutEffect(() => () => owner.abort(), [owner]);
  return owner.signal;
}

/** Keep a single registration while the source is unchanged, but call the current handler. */
export function useSubscription<T>(subscribe: ((receive: (value: T) => void) => () => void) | null, receive: (value: T) => void) {
  const latest = useRef(receive);
  useLayoutEffect(() => { latest.current = receive; });
  useLayoutEffect(() => {
    if (!subscribe) return;
    let active = true;
    const stop = subscribe((value) => { if (active) latest.current(value); });
    return () => {
      active = false;
      stop();
    };
  }, [subscribe]);
}

export type Remote<T> =
  | { tag: 'loading' }
  | { tag: 'ready'; data: T }
  | { tag: 'failed'; error: unknown; retry: () => void };

export type Reader<K, T> = (key: K, signal: AbortSignal) => Promise<T>;

type Interval<T> = number | ((last: T | null) => number);

/** Stable reader and key, null while disabled. Only the latest read may publish.
 * Timing changes reschedule the next poll without discarding rows or in-flight work.
 * A failed first load waits for Retry. Later poll failures keep the last good snapshot. */
export function useRead<K, T>(key: K | null, read: Reader<K, T>, pollMs: Interval<T> = 0, delayMs = 0) {
  const owner = useMemo(() => {
    const state = signal<Remote<T>>({ tag: 'loading' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let disposed = false;
    let reading = false;
    let interval = pollMs;
    const stop = () => {
      clearTimeout(timer);
      controller?.abort();
    };
    const schedule = () => {
      const last = state.peek();
      if (disposed || last.tag !== 'ready') return;
      clearTimeout(timer);
      const ms = typeof interval === 'function' ? interval(last.data) : interval;
      if (ms) timer = setTimeout(refresh, ms);
    };
    const replace = (data: T) => {
      if (disposed) return;
      stop();
      reading = false;
      state.value = { tag: 'ready', data };
      schedule();
    };
    async function refresh() {
      if (disposed || key === null) return;
      stop();
      if (state.peek().tag === 'failed') state.value = { tag: 'loading' };
      reading = true;
      controller = new AbortController();
      const { signal } = controller;
      try {
        const data = await read(key, signal);
        if (signal.aborted) return;
        state.value = { tag: 'ready', data };
      } catch (error) {
        if (signal.aborted) return;
        if (!interval || state.peek().tag !== 'ready') state.value = { tag: 'failed', error, retry: refresh };
      }
      reading = false;
      schedule();
    }
    return {
      state, refresh, replace,
      setInterval(next: Interval<T>) {
        interval = next;
        if (!reading) schedule();
      },
      start() {
        if (key === null || disposed) return;
        if (delayMs) timer = setTimeout(refresh, delayMs);
        else void refresh();
      },
      dispose() {
        disposed = true;
        stop();
      },
    };
  }, [key, read, delayMs]);
  useLayoutEffect(() => owner.dispose, [owner]);
  useLayoutEffect(() => owner.setInterval(pollMs), [owner, pollMs]);
  useEffect(owner.start, [owner]);
  return { result: key === null ? null : owner.state.value, refresh: owner.refresh, replace: owner.replace };
}

/** The common case, with no external writes to reconcile. */
export function useResource<K, T>(key: K | null, read: Reader<K, T>, { delayMs = 0, pollMs = 0 } = {}) {
  return useRead(key, read, pollMs, delayMs).result;
}

/** Accept one command at a time, including two submissions in the same event turn.
 * The signal scopes UI follow-up. An accepted write may still finish at the hub. */
export function useMutation<C>(key: unknown, execute: (command: C, life: AbortSignal) => Promise<unknown>, failed: (error: unknown) => void) {
  const life = useLifetime(key);
  const pending = useMemo(() => signal<C | null>(null), [life]);
  async function run(command: C) {
    if (life.aborted || pending.peek() !== null) return;
    pending.value = command;
    try {
      await execute(command, life);
    } catch (error) {
      if (!life.aborted) failed(error);
    } finally {
      pending.value = null;
    }
  }
  return { pending: pending.value, run };
}
