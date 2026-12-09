/**
 * Unified LIFO overlay stack core (re-exported as `pushLayer` / `pushOverlay` / `useLayer` / `useOverlay`
 * by `phone.ts`).
 *
 * History-backed entries (`history: true`, default) own one browser history entry with the same URL so
 * Android's back button, browser back, and Escape all dismiss the topmost layer first. Transient popovers
 * (`history: false`) join the exact same LIFO Escape & swipe-blocking stack without touching browser history.
 */
import { useLayoutEffect, useRef } from 'preact/hooks';

interface OverlayOpts {
  /** Whether this overlay owns a browser history entry (default true). */
  history?: boolean;
  /** Whether this overlay blocks phone Pager swipes globally (default true). Non-page-covering layers set false and put `data-overlay` on their own containers. */
  blocksPager?: boolean;
  /**
   * Optional DOM subtree test for this overlay. When Escape fires with target outside this subtree,
   * `escape.ts` intercepts Escape in capture phase so no underlying layer or page control can steal it.
   * Rootless layers (without `contains`) are not capture-intercepted and fall back to deferred bubble-phase Escape.
   */
  contains?: (el: Element | null) => boolean;
}

interface Entry {
  id: number;
  close: () => void;
  history: boolean;
  blocksPager: boolean;
  contains?: (el: Element | null) => boolean;
}

const entries: Entry[] = [];
let seq = typeof history !== 'undefined' ? Number(history.state?.layer ?? 0) : 0;
let pendingBack: ReturnType<typeof setTimeout> | undefined;
let skipPops = 0;
const boundWindows = new WeakSet<Window>();

const hasHistoryAbove = (at: number) => entries.some((l) => l.history && l.id > at);

function onPopstate() {
  if (skipPops) {
    skipPops--;
    return;
  }
  const at = typeof history !== 'undefined' ? Number(history.state?.layer ?? 0) : 0;
  // Pop history layers above `at` and any transient overlays stacked above them, without disturbing
  // transient overlays that sit underneath a popped history layer.
  while (entries.length) {
    const top = entries[entries.length - 1];
    if (top.id <= at) break;
    if (!top.history && !hasHistoryAbove(at)) break;
    entries.pop()!.close();
  }
  // An entry whose layer was closed some other way: step over it, so no press of back does nothing.
  if (at && !entries.some((l) => l.history && l.id === at) && typeof history !== 'undefined') {
    skipPops++;
    history.back();
  }
}

function ensurePopstate() {
  if (typeof window === 'undefined' || boundWindows.has(window)) return;
  boundWindows.add(window);
  window.addEventListener('popstate', onPopstate);
}

ensurePopstate();
// A reload leaves us on a layer's entry with nothing open.
if (typeof history !== 'undefined' && history.state?.layer !== undefined) {
  history.replaceState({ ...history.state, layer: undefined }, '');
}

export function pushEntry(close: () => void, opts?: OverlayOpts): number {
  ensurePopstate();
  const historyBacked = opts?.history !== false;
  const blocksPager = opts?.blocksPager !== false;
  const id = ++seq;
  if (historyBacked && typeof history !== 'undefined') {
    if (pendingBack !== undefined) {
      // A layer closed in this same moment (a sheet that opens the emoji picker): take over its entry.
      clearTimeout(pendingBack);
      pendingBack = undefined;
      history.replaceState({ ...history.state, layer: id }, '');
    } else history.pushState({ ...history.state, layer: id }, '');
  }
  entries.push({ id, close, history: historyBacked, blocksPager, contains: opts?.contains });
  return id;
}

export function pushTransient(close: () => void, opts?: Omit<OverlayOpts, 'history'>): number {
  return pushEntry(close, { ...opts, history: false });
}

export function dropEntry(id: number) {
  const i = entries.findIndex((l) => l.id === id);
  if (i < 0) return;
  const [removed] = entries.splice(i, 1);
  if (!removed.history || typeof history === 'undefined' || history.state?.layer !== id) return;
  clearTimeout(pendingBack);
  const win = typeof window !== 'undefined' ? window : null;
  pendingBack = setTimeout(() => {
    pendingBack = undefined;
    if (typeof history === 'undefined' || (win && typeof window !== 'undefined' && window !== win)) return;
    skipPops++;
    history.back();
  }, 0);
}

export function takeOverEntries(): boolean {
  clearTimeout(pendingBack);
  pendingBack = undefined;
  for (const l of entries.splice(0).reverse()) l.close();
  return typeof history !== 'undefined' && history.state?.layer !== undefined;
}

export function leaveEntry() {
  if (typeof history === 'undefined') return;
  skipPops++;
  history.back();
}

export const entryCount = () => entries.length;

export function blockingEntryCount(): number {
  let n = 0;
  for (const l of entries) if (l.blocksPager) n++;
  return n;
}

export const isTopEntry = (id: number) => entries.length > 0 && entries[entries.length - 1].id === id;

/**
 * Returns `true` when `target` is inside the topmost entry's DOM root, `false` when the topmost entry
 * defines a `contains` root and `target` is outside it, or `null` when no entry is open or the topmost
 * entry is rootless (no `contains` root, so capture-phase Escape must NOT intercept inner controls).
 */
export function targetInTopEntry(target: EventTarget | null): boolean | null {
  const top = entries[entries.length - 1];
  if (!top?.contains) return null;
  if (!(target instanceof Element)) return false;
  return top.contains(target);
}

export function closeTopEntry(): boolean {
  const top = entries[entries.length - 1];
  if (!top) return false;
  if (top.history && typeof history !== 'undefined' && history.state?.layer === top.id) {
    history.back();
    return true;
  }
  entries.pop();
  top.close();
  return true;
}

export function useStackEntry(onClose: () => void, root?: { current: Element | null } | OverlayOpts): { current: number } {
  const close = useRef(onClose);
  close.current = onClose;
  const idRef = useRef(0);
  const rootRef = root && 'current' in root ? root : undefined;
  const opts = root && !('current' in root) ? root : undefined;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  useLayoutEffect(() => {
    const id = pushEntry(() => close.current(), {
      ...optsRef.current,
      contains:
        optsRef.current?.contains ??
        (rootRef ? (el) => !rootRef.current || (!!el && rootRef.current.contains(el)) : undefined),
    });
    idRef.current = id;
    return () => {
      idRef.current = 0;
      dropEntry(id);
    };
  }, []);
  return idRef;
}

export function useTransientEntry(onClose: () => void, root?: { current: Element | null }, active = true): { current: number } {
  const close = useRef(onClose);
  close.current = onClose;
  const idRef = useRef(0);
  useLayoutEffect(() => {
    if (!active) return;
    const id = pushTransient(
      () => close.current(),
      root ? { contains: (el) => !root.current || (!!el && root.current.contains(el)) } : undefined,
    );
    idRef.current = id;
    return () => {
      idRef.current = 0;
      dropEntry(id);
    };
  }, [active]);
  return idRef;
}
