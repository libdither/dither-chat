/**
 * Defers non-critical boot work (service worker registration, prefetch, background metadata fetches) until right
 * after the first usable screen paints (`dither:content`, main.tsx). When `armBootDeferral()` is not called (unit
 * tests), callbacks run immediately so test modules keep their synchronous/direct behavior.
 */
let armed = false;
let ready = false;
const queued: (() => void)[] = [];

/** Called once at app startup (main.tsx) to hold deferred work until first content paint. */
export function armBootDeferral() {
  armed = true;
}

/** Called right after `performance.mark('dither:content')` (or when the login screen takes over). */
export function markContent() {
  if (ready) return;
  ready = true;
  if (!queued.length) return;
  const fns = queued.splice(0, queued.length);
  // Schedule strictly after the `dither:content` timestamp so requests do not land in cold/relaunch toContent counts.
  setTimeout(() => {
    for (const fn of fns) {
      try {
        fn();
      } catch (e) {
        console.warn('afterContent task failed', e);
      }
    }
  }, 0);
}

/** Run `fn` right after first content paint (or immediately if already painted or deferral is not armed). */
export function afterContent(fn: () => void): () => void {
  if (!armed || ready) {
    fn();
    return () => {};
  }
  queued.push(fn);
  return () => {
    const i = queued.indexOf(fn);
    if (i >= 0) queued.splice(i, 1);
  };
}
