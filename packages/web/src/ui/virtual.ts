/**
 * Lightweight shared windowed virtualization engine and Preact hook (`useVirtualList`).
 *
 * Keeps DOM node counts bounded for long scrollable lists (Inbox, People, SpaceTree, Feed, Timeline)
 * without adding wrapper elements around rows (preserving direct-child CSS selectors like
 * `.side-scroll > .row` and `:where(.timeline-inner > *)`).
 *
 * Design notes:
 * - Pure range/offset math (`buildOffsets`, `computeVirtualRange`, `shouldUpdateRange`,
 *   `computeScrollToOffset`) has zero DOM dependencies and can be tested directly.
 * - Height measurements live in a bounded LRU `VirtualCache` keyed by stable item key so navigating
 *   across many lists never leaks memory.
 * - All DOM reads happen in `useLayoutEffect` / `ResizeObserver` / `scroll` handlers — never in render.
 * - Buffered hysteresis (`shouldUpdateRange`) prevents per-frame re-renders and layout churn while
 *   scrolling inside the overscan cushion.
 * - Supports `flex-direction: column-reverse` containers (`reverse: true`) where `scrollTop <= 0`.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

type ScrollAlign = 'start' | 'center' | 'end' | 'nearest';

interface VirtualMetrics {
  /** Prefix sums of item heights: `offsets[i]` is the start of item `i`, `offsets[n]` is `totalHeight`. */
  offsets: Float64Array;
  totalHeight: number;
}

interface VirtualRange {
  /** First rendered index in the contiguous window (inclusive). */
  start: number;
  /** End rendered index in the contiguous window (exclusive). */
  end: number;
  /** First viewport-visible index without overscan (inclusive). */
  visibleStart: number;
  /** Last viewport-visible index without overscan (exclusive). */
  visibleEnd: number;
  /** Spacer height in px above the contiguous window (deducting `extraBefore` pinned items). */
  topSpacer: number;
  /** Spacer height in px below the contiguous window (deducting `extraAfter` pinned items). */
  bottomSpacer: number;
  /** Total estimated + measured content height in px. */
  totalHeight: number;
  /** Sorted unique pinned indices `< start` kept mounted above `topSpacer`. */
  extraBefore: number[];
  /** Sorted unique pinned indices `>= end` kept mounted below `bottomSpacer`. */
  extraAfter: number[];
}

/**
 * Bounded LRU height cache keyed by stable item key.
 * Integer pixel values (`>= 1`) avoid subpixel accumulation drift across spacer handoffs.
 */
export class VirtualCache {
  private readonly map = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 2000) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): number | undefined {
    return this.map.get(key);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Record a measured height (rounded up to whole px). Returns true iff the cached height changed. */
  set(key: string, height: number): boolean {
    if (!Number.isFinite(height) || height <= 0) return false;
    const px = Math.max(1, Math.round(height));
    const prev = this.map.get(key);
    if (prev === px) return false;
    // Refresh recency for LRU eviction.
    if (prev !== undefined) this.map.delete(key);
    this.map.set(key, px);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    return true;
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

/** Build prefix-sum offsets in O(N) using cached measurements where available and `estimate` otherwise. */
export function buildOffsets(
  keys: readonly string[],
  estimate: number | ((index: number) => number),
  cache?: VirtualCache,
): VirtualMetrics {
  const n = keys.length;
  const offsets = new Float64Array(n + 1);
  let y = 0;
  const isFn = typeof estimate === 'function';
  const fixed = isFn ? 0 : Math.max(1, Math.round(estimate));
  for (let i = 0; i < n; i++) {
    offsets[i] = y;
    const measured = cache?.get(keys[i]);
    const h = measured !== undefined ? measured : isFn ? Math.max(1, Math.round(estimate(i))) : fixed;
    y += h;
  }
  offsets[n] = y;
  return { offsets, totalHeight: y };
}

/** Binary search for the item covering `offset` (`offsets[i] <= offset < offsets[i + 1]`). */
export function findIndexAtOffset(offsets: Float64Array, offset: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  if (offset <= 0) return 0;
  if (offset >= offsets[n]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface ComputeRangeOpts {
  metrics: VirtualMetrics;
  /** Raw `el.scrollTop` (`>= 0` in normal mode, `<= 0` in `reverse` mode). */
  scrollTop: number;
  /** Viewport height in px (`el.clientHeight`). */
  viewportSize: number;
  /** Extra px rendered above and below the viewport (default 600). */
  overscanPx?: number;
  /** Minimum extra items rendered above and below the viewport (default 4). */
  overscanItems?: number;
  /** Height in px of non-virtualized content before the list (normal mode, default 0). */
  leadingOffset?: number;
  /** Height in px of non-virtualized content after the list (`reverse` mode, default 0). */
  trailingOffset?: number;
  /** True for `flex-direction: column-reverse` containers where `scrollTop <= 0`. */
  reverse?: boolean;
  /** Indices that must remain mounted regardless of scroll position. */
  pinned?: readonly number[];
}

const fullRange = (end: number): VirtualRange => ({
  start: 0,
  end,
  visibleStart: 0,
  visibleEnd: end,
  topSpacer: 0,
  bottomSpacer: 0,
  totalHeight: 0,
  extraBefore: [],
  extraAfter: [],
});

const EMPTY_RANGE: VirtualRange = fullRange(0);

function sumSpan(idxs: readonly number[], offsets: Float64Array): number {
  let h = 0;
  for (const idx of idxs) h += offsets[idx + 1] - offsets[idx];
  return h;
}

/** What stands for the rows above a window from `start`, less the pinned ones drawn there. */
const spaceAbove = (offsets: Float64Array, start: number, extra: readonly number[]) =>
  Math.max(0, Math.round(offsets[start] - sumSpan(extra, offsets)));
/** The same for the rows from `end` down. */
const spaceBelow = (offsets: Float64Array, end: number, extra: readonly number[]) =>
  Math.max(0, Math.round(offsets[offsets.length - 1] - offsets[end] - sumSpan(extra, offsets)));

/** Compute the visible + overscanned index window, spacer heights, and out-of-window pinned indices. */
export function computeVirtualRange(opts: ComputeRangeOpts): VirtualRange {
  const { metrics, scrollTop, reverse = false, pinned } = opts;
  const { offsets, totalHeight } = metrics;
  const count = offsets.length - 1;
  if (count <= 0) return EMPTY_RANGE;

  const viewport = Math.max(1, opts.viewportSize);
  const overscanPx = Math.max(0, opts.overscanPx ?? 600);
  const overscanItems = Math.max(0, opts.overscanItems ?? 4);
  const leading = Math.max(0, opts.leadingOffset ?? 0);
  const trailing = Math.max(0, opts.trailingOffset ?? 0);

  let viewTop: number;
  let viewBottom: number;
  if (reverse) {
    const distFromBottom = Math.max(0, -scrollTop - trailing);
    viewBottom = Math.max(0, totalHeight - distFromBottom);
    viewTop = Math.max(0, viewBottom - viewport);
  } else {
    viewTop = Math.max(0, scrollTop - leading);
    viewBottom = viewTop + viewport;
  }

  const visibleStart = viewTop >= totalHeight ? count - 1 : findIndexAtOffset(offsets, viewTop);
  const visibleEnd = viewBottom <= 0 ? Math.min(count, 1) : Math.min(count, findIndexAtOffset(offsets, Math.max(0, viewBottom - 0.5)) + 1);

  const pxStart = findIndexAtOffset(offsets, Math.max(0, viewTop - overscanPx));
  const pxEnd = Math.min(count, findIndexAtOffset(offsets, Math.min(totalHeight, viewBottom + overscanPx)) + 1);

  const start = Math.max(0, Math.min(pxStart, visibleStart - overscanItems));
  const end = Math.min(count, Math.max(pxEnd, visibleEnd + overscanItems));

  const extraBefore: number[] = [];
  const extraAfter: number[] = [];
  if (pinned && pinned.length > 0) {
    const seen = new Set<number>();
    for (const raw of pinned) {
      if (raw < 0 || raw >= count || seen.has(raw)) continue;
      seen.add(raw);
      if (raw < start) extraBefore.push(raw);
      else if (raw >= end) extraAfter.push(raw);
    }
    extraBefore.sort((a, b) => a - b);
    extraAfter.sort((a, b) => a - b);
  }

  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    topSpacer: spaceAbove(offsets, start, extraBefore),
    bottomSpacer: spaceBelow(offsets, end, extraAfter),
    totalHeight,
    extraBefore,
    extraAfter,
  };
}

function sameNumArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Buffered hysteresis check: returns `false` while the newly visible viewport still sits comfortably
 * inside `prev`'s rendered window with at least `hysteresisPx` cushion on every non-boundary side.
 */
export function shouldUpdateRange(
  prev: VirtualRange | null,
  next: VirtualRange,
  metrics: VirtualMetrics,
  hysteresisPx = 200,
): boolean {
  if (!prev) return true;
  const count = metrics.offsets.length - 1;
  if (prev.end > count || prev.start > count) return true;
  if (prev.start === next.start && prev.end === next.end && prev.topSpacer === next.topSpacer && prev.bottomSpacer === next.bottomSpacer) {
    return !sameNumArray(prev.extraBefore, next.extraBefore) || !sameNumArray(prev.extraAfter, next.extraAfter);
  }
  if (!sameNumArray(prev.extraBefore, next.extraBefore) || !sameNumArray(prev.extraAfter, next.extraAfter)) return true;

  const { offsets } = metrics;
  // The spacers stand for the rows that are not mounted. Measuring a mounted row changes the total and neither spacer,
  // so it is no reason to draw the window again; a row that changed outside it is.
  if (prev.topSpacer !== spaceAbove(offsets, prev.start, prev.extraBefore)) return true;
  if (prev.bottomSpacer !== spaceBelow(offsets, prev.end, prev.extraAfter)) return true;
  const cushion = Math.max(0, hysteresisPx);
  const topSafe =
    prev.start === 0 ||
    (next.visibleStart >= prev.start && offsets[next.visibleStart] - offsets[prev.start] >= cushion);
  const bottomSafe =
    prev.end >= count ||
    (next.visibleEnd <= prev.end && offsets[prev.end] - offsets[next.visibleEnd] >= cushion);

  return !(topSafe && bottomSafe);
}

/**
 * Compute the `scrollTop` value that aligns `index` within the viewport.
 * Returns `0` for empty lists and handles `reverse` (`column-reverse`) coordinates accurately.
 */
export function computeScrollToOffset(opts: {
  metrics: VirtualMetrics;
  index: number;
  viewportSize: number;
  currentScrollTop: number;
  align?: ScrollAlign;
  leadingOffset?: number;
  trailingOffset?: number;
  reverse?: boolean;
}): number {
  const { metrics, index, viewportSize, currentScrollTop, align = 'center', reverse = false } = opts;
  const { offsets, totalHeight } = metrics;
  const count = offsets.length - 1;
  if (count <= 0) return 0;

  const viewport = Math.max(1, viewportSize);
  const leading = Math.max(0, opts.leadingOffset ?? 0);
  const trailing = Math.max(0, opts.trailingOffset ?? 0);
  const i = Math.max(0, Math.min(count - 1, Math.floor(index)));
  const itemTop = offsets[i];
  const itemBottom = offsets[i + 1];
  const itemHeight = itemBottom - itemTop;

  const curViewTop = reverse
    ? Math.max(0, totalHeight - Math.max(0, -currentScrollTop - trailing) - viewport)
    : Math.max(0, currentScrollTop - leading);
  const curViewBottom = curViewTop + viewport;

  let effectiveAlign = align;
  if (align === 'nearest') {
    if (itemTop >= curViewTop && itemBottom <= curViewBottom) return currentScrollTop;
    effectiveAlign = itemTop < curViewTop ? 'start' : 'end';
  }

  let targetViewTop: number;
  if (effectiveAlign === 'start') targetViewTop = itemTop;
  else if (effectiveAlign === 'end') targetViewTop = itemBottom - viewport;
  else targetViewTop = itemTop - (viewport - itemHeight) / 2;

  const maxViewTop = Math.max(0, totalHeight - viewport);
  targetViewTop = Math.max(0, Math.min(maxViewTop, targetViewTop));

  if (reverse) {
    const distFromBottom = Math.max(0, totalHeight - (targetViewTop + viewport));
    const maxScroll = Math.max(0, totalHeight + trailing - viewport);
    const val = -Math.min(maxScroll, Math.round(distFromBottom + trailing));
    return Object.is(val, -0) ? 0 : val;
  }
  return Math.round(targetViewTop + leading);
}

// ------------------------------------------------------------------ Preact hook

/** Non-layout-forcing initial viewport height estimate (never reads `innerHeight` during render). */
const fallbackViewport = () => (typeof screen === 'object' && screen.height ? Math.max(600, Math.min(1400, screen.height)) : 800);

interface UseVirtualListOpts {
  /** Scroll container (`overflow-y: auto`). */
  scrollerRef: { current: HTMLElement | null };
  /** Ordered stable keys for each list item. */
  keys: readonly string[];
  /** Estimated height in px for unmeasured items. */
  estimateHeight: number | ((index: number) => number);
  /** Activate windowing only when `keys.length > threshold` (default 0). */
  threshold?: number;
  /** Extra px rendered above and below the viewport (default 900). */
  overscanPx?: number;
  /** Minimum extra items rendered above and below (default 6). */
  overscanItems?: number;
  /** Cushion in px before re-windowing on scroll (default 300). */
  hysteresisPx?: number;
  /** True for `flex-direction: column-reverse` containers (Timeline). */
  reverse?: boolean;
  /** Indices that must remain mounted regardless of scroll position. */
  pinned?: readonly number[];
  /** Optional external cache to persist measurements across remounts. */
  cache?: VirtualCache;
  /** Called synchronously after `measure()` adjusts `scrollTop` for newly measured off-screen rows. */
  onMeasure?: () => void;
}

interface UseVirtualListResult {
  /** Whether virtualization is active (`keys.length > threshold`). */
  active: boolean;
  /** Current rendered index window and spacer heights. */
  range: VirtualRange;
  /** Ref for the top spacer `<div aria-hidden="true" />` placed right before `[start, end)`. */
  topSpacerRef: { current: HTMLDivElement | null };
  /** Ref for the bottom spacer `<div aria-hidden="true" />` placed right after `[start, end)`. */
  botSpacerRef: { current: HTMLDivElement | null };
  /** Programmatically scroll an item into view and immediately update the window. */
  scrollToIndex: (index: number, align?: ScrollAlign) => void;
  /** Live visible range computed from current `scroller.scrollTop` and cached metrics (never forces re-render). */
  getVisibleRange: () => { visibleStart: number; visibleEnd: number };
}

/**
 * Shared Preact hook for windowed virtualization of direct-child list items.
 *
 * Mounts only `[range.start, range.end)` (plus `extraBefore` / `extraAfter` pinned indices) between
 * `topSpacerRef` and `botSpacerRef` so items stay direct children of the scroll container.
 * When `keys.length <= threshold`, returns `{ active: false }` with zero DOM listeners or observers.
 */
export function useVirtualList(opts: UseVirtualListOpts): UseVirtualListResult {
  const {
    scrollerRef,
    keys,
    estimateHeight,
    threshold = 0,
    overscanPx = 900,
    overscanItems = 6,
    hysteresisPx = 300,
    reverse = false,
    pinned,
    onMeasure,
  } = opts;

  const active = keys.length > threshold;
  const wasActive = useRef(active);
  const justActivated = active && !wasActive.current;
  wasActive.current = active;
  const ownCache = useRef<VirtualCache | null>(null);
  if (!ownCache.current && !opts.cache) ownCache.current = new VirtualCache();
  const cache = opts.cache ?? ownCache.current!;

  /** Moves with each measured height, so a render builds its offsets from the cache as it is by then. */
  const measured = useRef(0);
  const topSpacerRef = useRef<HTMLDivElement>(null);
  const botSpacerRef = useRef<HTMLDivElement>(null);
  const scrollState = useRef({
    scrollTop: 0,
    viewportSize: fallbackViewport(),
    leadingOffset: 0,
    trailingOffset: 0,
  });

  // When transitioning `active: false -> true` (e.g. a timeline growing past threshold while scrolled up),
  // synchronously seed scroll position and already-laid-out item heights before building offsets/range so visible
  // items never unmount and drop scroll anchors.
  if (justActivated) {
    const scroller = scrollerRef.current;
    if (scroller) {
      scrollState.current.scrollTop = scroller.scrollTop;
      if (scroller.clientHeight > 0) scrollState.current.viewportSize = scroller.clientHeight;
      const first = scroller.firstElementChild;
      const container =
        reverse && first instanceof HTMLElement && !first.id.startsWith('m-') && !first.dataset.rowKey && !first.dataset.row
          ? first
          : scroller;
      if (container && scroller.clientHeight > 0) {
        const keySet = new Set(keys);
        const kids = container.children;
        for (let i = 0; i < kids.length; i++) {
          const el = kids[i];
          if (!(el instanceof HTMLElement)) continue;
          const rawId = el.id.startsWith('m-') ? el.id.slice(2) : '';
          // `||`: a separator has no message id, and an empty one is not nullish. Left to its estimate, it moved the view.
          const k = (rawId && (keySet.has(rawId) ? rawId : keySet.has(`m:${rawId}`) && `m:${rawId}`)) || el.dataset.rowKey || el.dataset.row;
          if (k && keySet.has(k) && cache.get(k) === undefined) {
            const next = kids[i + 1];
            const rect = el.getBoundingClientRect();
            const nextRect = next instanceof HTMLElement ? next.getBoundingClientRect() : null;
            const h = nextRect && nextRect.top > rect.top ? nextRect.top - rect.top : rect.height || el.offsetHeight;
            if (h > 0) cache.set(k, Math.round(h));
          }
        }
      }
    }
  }

  const metrics = useMemo(
    () => (active ? buildOffsets(keys, estimateHeight, cache) : { offsets: new Float64Array(1), totalHeight: 0 }),
    [active, keys, estimateHeight, cache, measured.current],
  );

  // Stable key for pinned list so dependency checks don't churn on fresh array identities.
  const pinnedSig = pinned && pinned.length ? pinned.join(',') : '';

  // Keep latest inputs in a ref for passive scroll & ResizeObserver callbacks without re-binding listeners.
  const latest = useRef({ active, keys, metrics, estimateHeight, overscanPx, overscanItems, hysteresisPx, reverse, pinned, cache, onMeasure });
  latest.current = { active, keys, metrics, estimateHeight, overscanPx, overscanItems, hysteresisPx, reverse, pinned, cache, onMeasure };

  const computeFromLatest = (scrollTop: number, viewportSize: number, withOverscan = true): VirtualRange => {
    const cur = latest.current;
    if (!cur.active) return fullRange(cur.keys.length);
    const st = scrollState.current;
    return computeVirtualRange({
      metrics: cur.metrics,
      scrollTop,
      viewportSize,
      overscanPx: withOverscan ? cur.overscanPx : 0,
      overscanItems: withOverscan ? cur.overscanItems : 0,
      leadingOffset: st.leadingOffset,
      trailingOffset: st.trailingOffset,
      reverse: cur.reverse,
      pinned: withOverscan ? cur.pinned : undefined,
    });
  };

  const [range, setRange] = useState<VirtualRange>(() => computeFromLatest(scrollState.current.scrollTop, scrollState.current.viewportSize));
  const rangeRef = useRef<VirtualRange>(range);
  const lastStateRange = useRef<VirtualRange>(range);
  if (lastStateRange.current !== range) {
    lastStateRange.current = range;
    rangeRef.current = range;
  }

  // Synchronize range immediately during render when metrics, activation, pinned set, or scroll-driven `range` changed.
  // Pure math only — zero DOM reads.
  const effectiveRange = useMemo(() => {
    if (!active) return fullRange(keys.length);
    const base = rangeRef.current;
    const next = computeFromLatest(scrollState.current.scrollTop, scrollState.current.viewportSize);
    if (shouldUpdateRange(base, next, metrics, hysteresisPx)) {
      rangeRef.current = next;
      return next;
    }
    return base;
  }, [active, keys.length, metrics, overscanPx, overscanItems, reverse, pinnedSig, hysteresisPx, range]);
  rangeRef.current = effectiveRange;

  /** Draws another window once the position last read, or the heights, need one. */
  const moveWindow = () => {
    const next = computeFromLatest(scrollState.current.scrollTop, scrollState.current.viewportSize);
    if (!shouldUpdateRange(rangeRef.current, next, latest.current.metrics, latest.current.hysteresisPx)) return;
    rangeRef.current = next;
    setRange(next);
  };

  /**
   * Whether the list is off its resting end, from the position last read. Asking the element as it is put on the page
   * lays the whole page out an extra time; its ResizeObserver reports before the first paint and reads it then.
   */
  const isScrolledAway = (scroller: HTMLElement) => {
    const top = typeof ResizeObserver === 'function' ? scrollState.current.scrollTop : scroller.scrollTop;
    return latest.current.reverse ? top < -1 : top > 0;
  };

  // Attach scroll + container ResizeObserver only while active.
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;

    // Disable browser native scroll anchoring while manual off-screen height compensation is active
    // so Chrome/Firefox never double-adjust `scrollTop`.
    const prevOverflowAnchor = scroller.style.overflowAnchor;
    scroller.style.overflowAnchor = 'none';

    let rafId = 0;

    const readLayout = (full: boolean) => {
      const scrollTop = scroller.scrollTop;
      if (!full) {
        scrollState.current.scrollTop = scrollTop;
        return;
      }
      const topEl = topSpacerRef.current;
      const botEl = botSpacerRef.current;
      const scrollerRect = scroller.getBoundingClientRect();
      const viewportSize = scroller.clientHeight || fallbackViewport();
      let leadingOffset = scrollState.current.leadingOffset;
      let trailingOffset = scrollState.current.trailingOffset;
      if (topEl && !latest.current.reverse) {
        const extraH = sumSpan(rangeRef.current.extraBefore, latest.current.metrics.offsets);
        leadingOffset = Math.max(0, Math.round(topEl.getBoundingClientRect().top - scrollerRect.top + scrollTop - extraH));
      }
      if (botEl && latest.current.reverse) {
        const extraH = sumSpan(rangeRef.current.extraAfter, latest.current.metrics.offsets);
        const inner = botEl.parentElement;
        if (inner) {
          trailingOffset = Math.max(0, Math.round(inner.getBoundingClientRect().bottom - botEl.getBoundingClientRect().bottom - extraH));
        }
      }
      scrollState.current = { scrollTop, viewportSize, leadingOffset, trailingOffset };
    };

    const sync = (fullLayout: boolean) => {
      if (!latest.current.active) return;
      readLayout(fullLayout);
      moveWindow();
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        sync(false);
      });
    };

    const scrolledAway = isScrolledAway(scroller);
    if (scrolledAway) sync(true);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => sync(true)) : null;
    if (ro) ro.observe(scroller);
    else if (!scrolledAway) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        sync(true);
      });
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      scroller.style.overflowAnchor = prevOverflowAnchor;
    };
  }, [active, scrollerRef]);

  // Measure mounted items between topSpacer and botSpacer in useLayoutEffect + a single persistent ResizeObserver
  // that incrementally diffs observed nodes and checks borderBoxSize before scheduling layout reads.
  const observedRef = useRef<Set<HTMLElement>>(new Set());
  const borderHeightsRef = useRef<WeakMap<Element, number>>(new WeakMap());
  const itemRoRef = useRef<ResizeObserver | null>(null);
  const measureFnRef = useRef<() => void>(() => {});
  const measureRafRef = useRef(0);
  const scheduleMeasure = () => {
    if (measureRafRef.current) return;
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = 0;
      measureFnRef.current();
    });
  };

  useLayoutEffect(() => {
    if (!active) return;
    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver((entries) => {
            let changed = false;
            const heights = borderHeightsRef.current;
            for (let i = 0; i < entries.length; i++) {
              const e = entries[i];
              const h = Math.round(e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height);
              if (h > 0 && heights.get(e.target) !== h) {
                heights.set(e.target, h);
                changed = true;
              }
            }
            if (changed) scheduleMeasure();
          })
        : null;
    itemRoRef.current = ro;
    const observed = observedRef.current;
    return () => {
      if (measureRafRef.current) {
        cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = 0;
      }
      ro?.disconnect();
      itemRoRef.current = null;
      observed.clear();
    };
  }, [active, scrollerRef]);

  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollerRef.current;
    const topEl = topSpacerRef.current;
    const botEl = botSpacerRef.current;
    if (!scroller || !topEl || !botEl) return;

    const collectEls = (): { el: HTMLElement; idx: number; key: string }[] => {
      const { start, end } = rangeRef.current;
      const els: HTMLElement[] = [];
      for (let node = topEl.nextElementSibling; node && node !== botEl; node = node.nextElementSibling) {
        if (node instanceof HTMLElement) els.push(node);
      }
      if (els.length !== end - start) return [];
      return els.map((el, j) => ({ el, idx: start + j, key: latest.current.keys[start + j] })).filter((e) => e.key !== undefined);
    };

    const measure = () => {
      const cur = latest.current;
      const r = rangeRef.current;
      // Never record 0px heights while a tab/pane is hidden (display: none) or unlaid-out.
      if (scroller.clientHeight <= 0) return;
      const entries = collectEls();
      if (!entries.length) return;
      const before = cur.metrics;
      let changed = false;
      let aboveDelta = 0;
      let belowDelta = 0;
      const heights = borderHeightsRef.current;
      for (let j = 0; j < entries.length; j++) {
        const { el, idx, key } = entries[j];
        const rect = el.getBoundingClientRect();
        // Pitch to the next row, or to the spacer after the last, takes margins and gaps in.
        const nextRect = (j + 1 < entries.length ? entries[j + 1].el : botEl).getBoundingClientRect();
        const rawH = nextRect.top > rect.top ? nextRect.top - rect.top : rect.height;
        if (!Number.isFinite(rawH) || rawH <= 0) continue;
        heights.set(el, Math.round(rect.height));
        const h = Math.max(1, Math.round(rawH));
        const prevH = before.offsets[idx + 1] - before.offsets[idx];
        if (cur.cache.set(key, h)) {
          changed = true;
          const delta = h - prevH;
          if (idx < r.visibleStart) aboveDelta += delta;
          else if (idx >= r.visibleEnd) belowDelta += delta;
        }
      }
      if (!changed) return;
      // Preserve viewport stability when an off-screen item's measured height differs from its estimate.
      let adjusted = false;
      if (!cur.reverse && aboveDelta !== 0 && scroller.scrollTop > 0) {
        scroller.scrollTop += aboveDelta;
        scrollState.current.scrollTop = scroller.scrollTop;
        adjusted = true;
      } else if (cur.reverse && belowDelta !== 0 && scroller.scrollTop < -1) {
        scroller.scrollTop -= belowDelta;
        scrollState.current.scrollTop = scroller.scrollTop;
        adjusted = true;
      }
      // The offsets take the new heights at once. The rows are drawn again only if that moves the window or a spacer:
      // each window moved used to be drawn, and laid out, twice.
      measured.current++;
      cur.metrics = buildOffsets(cur.keys, cur.estimateHeight, cur.cache);
      if (adjusted) cur.onMeasure?.();
      moveWindow();
    };
    measureFnRef.current = measure;

    const scrolledAway = isScrolledAway(scroller);
    if (scrolledAway) measure();
    const ro = itemRoRef.current;
    if (ro) {
      const nextEls = new Set<HTMLElement>();
      for (const { el } of collectEls()) {
        nextEls.add(el);
        if (!observedRef.current.has(el)) {
          ro.observe(el);
          observedRef.current.add(el);
        }
      }
      for (const prev of observedRef.current) {
        if (!nextEls.has(prev)) {
          ro.unobserve(prev);
          observedRef.current.delete(prev);
        }
      }
    } else if (!scrolledAway) {
      scheduleMeasure();
    }
  }, [active, scrollerRef, effectiveRange.start, effectiveRange.end]);

  const scrollToIndex = useCallback(
    (index: number, align: ScrollAlign = 'center') => {
      const scroller = scrollerRef.current;
      const cur = latest.current;
      if (!scroller || !cur.active || !cur.keys.length) return;
      const viewportSize = scroller.clientHeight || scrollState.current.viewportSize;
      const targetTop = computeScrollToOffset({
        metrics: cur.metrics,
        index,
        viewportSize,
        currentScrollTop: scroller.scrollTop,
        align,
        leadingOffset: scrollState.current.leadingOffset,
        trailingOffset: scrollState.current.trailingOffset,
        reverse: cur.reverse,
      });
      scroller.scrollTop = targetTop;
      scrollState.current.scrollTop = scroller.scrollTop;
      scrollState.current.viewportSize = viewportSize;
      const next = computeFromLatest(scroller.scrollTop, viewportSize);
      rangeRef.current = next;
      setRange(next);
    },
    [scrollerRef],
  );

  const getVisibleRange = useCallback(() => {
    const cur = latest.current;
    if (!cur.active) return { visibleStart: 0, visibleEnd: cur.keys.length };
    const scroller = scrollerRef.current;
    const r = computeFromLatest(scroller ? scroller.scrollTop : scrollState.current.scrollTop, scroller?.clientHeight || scrollState.current.viewportSize, false);
    return { visibleStart: r.visibleStart, visibleEnd: r.visibleEnd };
  }, [scrollerRef]);

  return {
    active,
    range: effectiveRange,
    topSpacerRef,
    botSpacerRef,
    scrollToIndex,
    getVisibleRange,
  };
}
