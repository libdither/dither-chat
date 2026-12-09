/**
 * Network-quality gating for speculative background work (idle lazy-pane preloads, mail chunk, emoji catalog).
 * Kept in a tiny standalone module so startup code (LazyPane.tsx, Rail.tsx, App.tsx) can check connection quality
 * without pulling prefetch.ts into the startup chunk.
 */

/** What the browser says of the connection (the Network Information API; Chromium and Android's WebView). */
interface Link {
  saveData?: boolean;
  type?: string;
  effectiveType?: string;
  addEventListener?: (type: 'change', fn: () => void) => void;
  removeEventListener?: (type: 'change', fn: () => void) => void;
}

/**
 * Background preloads stay off when Save-Data is enabled or on 2G/slow-2g speeds. Normal 4G/5G cellular (Android's
 * normal unmetered network state) is allowed unless Save-Data or 2G is active.
 */
const linkAllows = (l: Link | undefined) => !l || (!l.saveData && l.effectiveType !== 'slow-2g' && l.effectiveType !== '2g');

function navLink(): Link | undefined {
  return typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: Link }).connection : undefined;
}

/** Whether speculative background preloads may run on this browser's current connection. */
export function connectionAllows(nav: { onLine?: boolean; connection?: Link } | undefined = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: Link }) : undefined): boolean {
  if (!nav) return true;
  if (nav.onLine === false) return false;
  return linkAllows(nav.connection);
}

/**
 * Schedules a speculative background preload after `delayMs`, running `run` only if `connectionAllows()` holds
 * (online, not Save-Data, not 2G/slow-2g) and `may()` passes. When `connectionAllows()` is false (e.g. booted offline
 * from snapshot or on 2G/Save-Data), waits for `window`'s `online` event or `navigator.connection`'s `change` event and
 * re-arms once connectivity recovers. Returns a cancel/dispose function that clears pending timers and listeners.
 */
export function schedulePreload(run: () => void, delayMs: number, may: () => boolean = () => true): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listening = false;
  let listenedConn: Link | undefined;

  const unlisten = () => {
    if (!listening) return;
    listening = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('online', onRecover);
    listenedConn?.removeEventListener?.('change', onRecover);
    listenedConn = undefined;
  };

  const listen = () => {
    if (listening || disposed) return;
    listening = true;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('online', onRecover);
    listenedConn = navLink();
    listenedConn?.addEventListener?.('change', onRecover);
  };

  const onRecover = () => {
    if (disposed || !connectionAllows()) return;
    unlisten();
    arm();
  };

  const arm = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || !may()) return;
      if (!connectionAllows()) {
        listen();
        return;
      }
      run();
    }, delayMs);
  };

  arm();
  return () => {
    disposed = true;
    clearTimeout(timer);
    timer = undefined;
    unlisten();
  };
}
