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
}

/** Background preloads stay off where data is dear: Save-Data, a cellular network, or 2G speeds. */
const linkAllows = (l: Link | undefined) => !l || (!l.saveData && l.type !== 'cellular' && !/(^|-)2g$/.test(l.effectiveType ?? ''));

/** Whether speculative background preloads may run on this browser's current connection. */
export function connectionAllows(nav: { onLine?: boolean; connection?: Link } | undefined = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: Link }) : undefined): boolean {
  if (!nav) return true;
  if (nav.onLine === false) return false;
  return linkAllows(nav.connection);
}

/**
 * Schedules a speculative background preload after `delayMs`, running `run` only if `connectionAllows()` holds
 * (not Save-Data, cellular, 2G/slow-2g, or offline) and `may()` passes. Returns a cancel function.
 */
export function schedulePreload(run: () => void, delayMs: number, may: () => boolean = () => true): () => void {
  const t = setTimeout(() => {
    if (connectionAllows() && may()) run();
  }, delayMs);
  return () => clearTimeout(t);
}
