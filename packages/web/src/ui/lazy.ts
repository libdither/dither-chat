/**
 * Shared typed helper for lazy-loaded JS chunks: deduplicated in-flight promise, module cache,
 * failure recovery, explicit retry, and Preact hook with unmount guard.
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
   * deduplicates concurrent loads, guards against setting state after unmount, and supports `retry()`.
   */
  use(want?: boolean): LazyChunkState<T>;
}

export function lazyChunk<T>(loader: () => Promise<T>): LazyChunk<T> {
  let cached: T | null = null;
  let inflight: Promise<T> | null = null;

  const load = (): Promise<T> => {
    if (cached !== null) return Promise.resolve(cached);
    return (inflight ??= loader().then(
      (m) => {
        cached = m;
        return m;
      },
      (err) => {
        inflight = null;
        throw err;
      },
    ));
  };

  const use = (want = true): LazyChunkState<T> => {
    const [mod, setMod] = useState<T | null>(() => cached);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
      if (!want) return;
      if (cached !== null) {
        if (mod !== cached) setMod(() => cached);
        if (failed) setFailed(false);
        return;
      }
      let live = true;
      setFailed(false);
      load().then(
        (m) => live && setMod(() => m),
        () => live && setFailed(true),
      );
      return () => {
        live = false;
      };
    }, [want, attempt]);

    const retry = useCallback(() => {
      setFailed(false);
      setAttempt((n) => n + 1);
    }, []);

    return {
      mod: want ? (cached ?? mod) : null,
      failed: want && cached === null && failed,
      retry,
    };
  };

  return { current: () => cached, load, use };
}
