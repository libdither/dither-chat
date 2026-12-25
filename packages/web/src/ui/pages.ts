import { signal } from '@preact/signals';
import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { type Reader, type Remote, useLifetime, useResource } from './lifetime.ts';

/** Opt in to dimming the previous result during a read. Never use its cursor or actions. */
export function useWhileLoading<T>(result: Remote<T> | null) {
  const previous = useRef<T | null>(null);
  const data = result?.tag === 'ready' ? result.data : null;
  useLayoutEffect(() => {
    if (result?.tag !== 'loading') previous.current = data;
  }, [result]);
  return result?.tag === 'loading' ? previous.current : data;
}

type Pages<T> = {
  data: T;
  more: { tag: 'idle' | 'loading' } | { tag: 'failed'; error: unknown };
};

/** The reader for the next page takes the current aggregate and returns its successor.
 * One cursor at a time, scoped to this first page (including a refresh of the same query). */
export function usePagedResource<K, T>(key: K | null, first: Reader<K, T>, append: (key: K, from: T, signal: AbortSignal) => Promise<T>) {
  const initial = useResource(key, first);
  const life = useLifetime(initial);
  const pages = useMemo(() => signal<Pages<T> | null>(
    initial?.tag === 'ready' ? { data: initial.data, more: { tag: 'idle' } } : null,
  ), [initial]);
  const current = pages.value;
  async function more() {
    if (key === null || life.aborted || !current || pages.peek() !== current || current.more.tag === 'loading') return;
    pages.value = { data: current.data, more: { tag: 'loading' } };
    try {
      const data = await append(key, current.data, life);
      if (!life.aborted) pages.value = { data, more: { tag: 'idle' } };
    } catch (error) {
      if (!life.aborted) pages.value = { data: current.data, more: { tag: 'failed', error } };
    }
  }
  const result: Remote<T> | null = current ? { tag: 'ready', data: current.data } : initial;
  return { result, more, progress: current?.more };
}
