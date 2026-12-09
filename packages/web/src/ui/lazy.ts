/**
 * Shared typed helper for lazy-loaded JS chunks: deduplicated in-flight promise, module cache,
 * shared reactive subscriber notifications across all mounted consumers, failure recovery, explicit
 * retry, and Preact hook with unmount guard.
 *
 * Each caller keeps its own literal `() => import('./Chunk.tsx')` loader so Vite/rolldown preserves
 * the exact code-splitting chunk boundaries.
 */
import { useCallback, useEffect, useState } from 'preact/hooks';

interface LazyChunkState<T> {
  mod: T | null;
  failed: boolean;
  retry: () => void;
}

interface LazyChunk<T> {
  /** Cached module if already loaded, otherwise null. */
  current(): T | null;
  /** Starts or joins the in-flight load. Resets the in-flight slot on failure so a later call can retry. */
  load(): Promise<T>;
  /**
   * Preact hook returning `{ mod, failed, retry }`. Loads lazily once `want` is true (default true),
   * deduplicates concurrent loads, shares reactive updates across all mounted consumers of this chunk,
   * guards against setting state after unmount, and supports `retry()`.
   */
  use(want?: boolean): LazyChunkState<T>;
}

export function lazyChunk<T>(loader: () => Promise<T>): LazyChunk<T> {
  let cached: T | null = null;
  let inflight: Promise<T> | null = null;
  let failedState = false;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  const load = (): Promise<T> => {
    if (cached !== null) return Promise.resolve(cached);
    if (inflight !== null) return inflight;
    if (failedState) {
      failedState = false;
      notify();
    }
    const p = loader().then(
      (m) => {
        cached = m;
        inflight = null;
        failedState = false;
        notify();
        return m;
      },
      (err) => {
        if (inflight === p) inflight = null;
        if (listeners.size > 0) {
          failedState = true;
          notify();
        }
        throw err;
      },
    );
    inflight = p;
    return p;
  };

  const use = (want = true): LazyChunkState<T> => {
    const [, bump] = useState(0);
    const renderedMod = want ? cached : null;
    const renderedFailed = want && cached === null && failedState;

    useEffect(() => {
      if (!want) return;
      let live = true;
      const onChange = () => {
        if (live) bump((n) => n + 1);
      };
      listeners.add(onChange);
      if (cached !== null) {
        if (renderedMod !== cached) onChange();
      } else if (inflight === null) {
        if (failedState !== renderedFailed) onChange();
        void load().catch(() => {});
      } else if (failedState !== renderedFailed) {
        onChange();
      }
      return () => {
        live = false;
        listeners.delete(onChange);
        if (listeners.size === 0) failedState = false;
      };
    }, [want]);

    const retry = useCallback(() => {
      void load().catch(() => {});
    }, []);

    return {
      mod: renderedMod,
      failed: renderedFailed,
      retry,
    };
  };

  return { current: () => cached, load, use };
}
