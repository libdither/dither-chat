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

const EMPTY_RANGE: VirtualRange = {
  start: 0,
  end: 0,
  visibleStart: 0,
  visibleEnd: 0,
  topSpacer: 0,
  bottomSpacer: 0,
  totalHeight: 0,
  extraBefore: [],
  extraAfter: [],
};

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

  let beforePinnedH = 0;
  for (const idx of extraBefore) beforePinnedH += offsets[idx + 1] - offsets[idx];
  let afterPinnedH = 0;
  for (const idx of extraAfter) afterPinnedH += offsets[idx + 1] - offsets[idx];

  const topSpacer = Math.max(0, Math.round(offsets[start] - beforePinnedH));
  const bottomSpacer = Math.max(0, Math.round(totalHeight - offsets[end] - afterPinnedH));

  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    topSpacer,
    bottomSpacer,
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
  if (prev.totalHeight !== next.totalHeight) return true;
  if (prev.end > count || prev.start > count) return true;
  if (prev.start === next.start && prev.end === next.end && prev.topSpacer === next.topSpacer && prev.bottomSpacer === next.bottomSpacer) {
    return !sameNumArray(prev.extraBefore, next.extraBefore) || !sameNumArray(prev.extraAfter, next.extraAfter);
  }
  if (!sameNumArray(prev.extraBefore, next.extraBefore) || !sameNumArray(prev.extraAfter, next.extraAfter)) return true;

  const { offsets } = metrics;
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
  } = opts;

  const active = keys.length > threshold;
  const ownCache = useRef<VirtualCache | null>(null);
  if (!ownCache.current && !opts.cache) ownCache.current = new VirtualCache();
  const cache = opts.cache ?? ownCache.current!;

  const [measureTick, setMeasureTick] = useState(0);
  const topSpacerRef = useRef<HTMLDivElement>(null);
  const botSpacerRef = useRef<HTMLDivElement>(null);
  const scrollState = useRef({
    scrollTop: 0,
    viewportSize: fallbackViewport(),
    leadingOffset: 0,
    trailingOffset: 0,
  });

  const metrics = useMemo(
    () => (active ? buildOffsets(keys, estimateHeight, cache) : { offsets: new Float64Array(1), totalHeight: 0 }),
    [active, keys, estimateHeight, cache, measureTick],
  );

  // Stable key for pinned list so dependency checks don't churn on fresh array identities.
  const pinnedSig = pinned && pinned.length ? pinned.join(',') : '';

  const computeNow = useCallback((): VirtualRange => {
    if (!active) {
      return {
        start: 0,
        end: keys.length,
        visibleStart: 0,
        visibleEnd: keys.length,
        topSpacer: 0,
        bottomSpacer: 0,
        totalHeight: 0,
        extraBefore: [],
        extraAfter: [],
      };
    }
    const st = scrollState.current;
    return computeVirtualRange({
      metrics,
      scrollTop: st.scrollTop,
      viewportSize: st.viewportSize,
      overscanPx,
      overscanItems,
      leadingOffset: st.leadingOffset,
      trailingOffset: st.trailingOffset,
      reverse,
      pinned,
    });
  }, [active, keys.length, metrics, overscanPx, overscanItems, reverse, pinnedSig]);

  const [range, setRange] = useState<VirtualRange>(computeNow);
  const rangeRef = useRef<VirtualRange>(range);
  rangeRef.current = range;

  // Keep latest inputs in a ref for passive scroll & ResizeObserver callbacks without re-binding listeners.
  const latest = useRef({ active, keys, metrics, overscanPx, overscanItems, hysteresisPx, reverse, pinned, cache });
  latest.current = { active, keys, metrics, overscanPx, overscanItems, hysteresisPx, reverse, pinned, cache };

  // Synchronize range immediately during render when metrics, activation, or pinned set changed.
  // Pure math only — zero DOM reads.
  const effectiveRange = useMemo(() => {
    if (!active) {
      return {
        start: 0,
        end: keys.length,
        visibleStart: 0,
        visibleEnd: keys.length,
        topSpacer: 0,
        bottomSpacer: 0,
        totalHeight: 0,
        extraBefore: [],
        extraAfter: [],
      };
    }
    const next = computeNow();
    if (shouldUpdateRange(rangeRef.current, next, metrics, hysteresisPx)) {
      rangeRef.current = next;
      return next;
    }
    return rangeRef.current;
  }, [active, keys.length, computeNow, metrics, hysteresisPx]);

  // Attach scroll + container ResizeObserver only while active.
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;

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
        const cur = rangeRef.current;
        const offs = latest.current.metrics.offsets;
        let extraH = 0;
        for (const idx of cur.extraBefore) extraH += offs[idx + 1] - offs[idx];
        const rawLeading = topEl.getBoundingClientRect().top - scrollerRect.top + scrollTop - extraH;
        leadingOffset = Math.max(0, Math.round(rawLeading));
      }
      if (botEl && latest.current.reverse) {
        const cur = rangeRef.current;
        const offs = latest.current.metrics.offsets;
        let extraH = 0;
        for (const idx of cur.extraAfter) extraH += offs[idx + 1] - offs[idx];
        const botRect = botEl.getBoundingClientRect();
        const inner = botEl.parentElement;
        if (inner) {
          const innerRect = inner.getBoundingClientRect();
          trailingOffset = Math.max(0, Math.round(innerRect.bottom - botRect.bottom - extraH));
        }
      }
      scrollState.current = { scrollTop, viewportSize, leadingOffset, trailingOffset };
    };

    const sameIds = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
    const sameRange = (a: VirtualRange, b: VirtualRange) =>
      a.start === b.start &&
      a.end === b.end &&
      a.topSpacer === b.topSpacer &&
      a.bottomSpacer === b.bottomSpacer &&
      sameIds(a.extraBefore, b.extraBefore) &&
      sameIds(a.extraAfter, b.extraAfter);

    const sync = (force = false, fullLayout = force) => {
      const cur = latest.current;
      if (!cur.active) return;
      readLayout(fullLayout);
      const next = computeVirtualRange({
        metrics: cur.metrics,
        scrollTop: scrollState.current.scrollTop,
        viewportSize: scrollState.current.viewportSize,
        overscanPx: cur.overscanPx,
        overscanItems: cur.overscanItems,
        leadingOffset: scrollState.current.leadingOffset,
        trailingOffset: scrollState.current.trailingOffset,
        reverse: cur.reverse,
        pinned: cur.pinned,
      });
      if (!sameRange(rangeRef.current, next) && (force || shouldUpdateRange(rangeRef.current, next, cur.metrics, cur.hysteresisPx))) {
        rangeRef.current = next;
        setRange(next);
      }
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        sync(false, false);
      });
    };

    const scrolledAway = latest.current.reverse ? scroller.scrollTop < -1 : scroller.scrollTop > 0;
    if (scrolledAway) sync(true, true);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => sync(false, true)) : null;
    if (ro) ro.observe(scroller);
    else if (!scrolledAway) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        sync(true, true);
      });
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [active, scrollerRef]);

  // Measure mounted items between topSpacer and botSpacer in useLayoutEffect + ResizeObserver (never in render).
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollerRef.current;
    const topEl = topSpacerRef.current;
    const botEl = botSpacerRef.current;
    if (!scroller || !topEl || !botEl) return;

    const collectEls = (): { el: HTMLElement; idx: number; key: string }[] => {
      const cur = latest.current;
      const r = rangeRef.current;
      const out: { el: HTMLElement; idx: number; key: string }[] = [];
      const siblings: HTMLElement[] = [];
      for (let node = topEl.nextElementSibling; node && node !== botEl; node = node.nextElementSibling) {
        if (node instanceof HTMLElement) siblings.push(node);
      }
      const expected = Math.max(0, r.end - r.start);
      if (siblings.length === expected) {
        for (let j = 0; j < siblings.length; j++) {
          const idx = r.start + j;
          const key = cur.keys[idx];
          if (key !== undefined) out.push({ el: siblings[j], idx, key });
        }
      } else {
        // Fallback: match by explicit data-vkey if any child returned null/fragment.
        const indexByKey = new Map<string, number>();
        for (let idx = r.start; idx < r.end; idx++) indexByKey.set(cur.keys[idx], idx);
        for (const el of siblings) {
          const key = el.dataset.vkey;
          if (!key) continue;
          const idx = indexByKey.get(key);
          if (idx !== undefined) out.push({ el, idx, key });
        }
      }
      return out;
    };

    let measureRaf = 0;
    const measure = () => {
      const cur = latest.current;
      const r = rangeRef.current;
      // Never record 0px heights while a tab/pane is hidden (display: none) or unlaid-out.
      if (scroller.clientHeight <= 0) return;
      const entries = collectEls();
      if (!entries.length) return;
      let changed = false;
      let aboveDelta = 0;
      let belowDelta = 0;
      for (let j = 0; j < entries.length; j++) {
        const { el, idx, key } = entries[j];
        const rect = el.getBoundingClientRect();
        // Pitch to next sibling captures margins/gaps cleanly; fall back to box height on the last item.
        const nextRect = j + 1 < entries.length ? entries[j + 1].el.getBoundingClientRect() : null;
        const rawH = nextRect && nextRect.top > rect.top ? nextRect.top - rect.top : rect.height;
        if (!Number.isFinite(rawH) || rawH <= 0) continue;
        const h = Math.max(1, Math.round(rawH));
        const prevH = cur.metrics.offsets[idx + 1] - cur.metrics.offsets[idx];
        if (cur.cache.set(key, h)) {
          changed = true;
          const delta = h - prevH;
          if (idx < r.visibleStart) aboveDelta += delta;
          else if (idx >= r.visibleEnd) belowDelta += delta;
        }
      }
      if (!changed) return;
      // Preserve viewport stability when an off-screen item's measured height differs from its estimate.
      if (!cur.reverse && aboveDelta !== 0 && scroller.scrollTop > 0) {
        scroller.scrollTop += aboveDelta;
        scrollState.current.scrollTop = scroller.scrollTop;
      } else if (cur.reverse && belowDelta !== 0 && scroller.scrollTop < -1) {
        scroller.scrollTop -= belowDelta;
        scrollState.current.scrollTop = scroller.scrollTop;
      }
      if (!measureRaf) {
        measureRaf = requestAnimationFrame(() => {
          measureRaf = 0;
          setMeasureTick((n) => n + 1);
        });
      }
    };

    const scrolledAway = latest.current.reverse ? scroller.scrollTop < -1 : scroller.scrollTop > 0;
    if (scrolledAway) measure();
    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (measureRaf) return;
            measureRaf = requestAnimationFrame(() => {
              measureRaf = 0;
              measure();
            });
          })
        : null;
    if (ro) {
      for (const { el } of collectEls()) ro.observe(el);
    } else if (!scrolledAway) {
      measureRaf = requestAnimationFrame(() => {
        measureRaf = 0;
        measure();
      });
    }

    return () => {
      if (measureRaf) cancelAnimationFrame(measureRaf);
      ro?.disconnect();
    };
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
      const next = computeVirtualRange({
        metrics: cur.metrics,
        scrollTop: scroller.scrollTop,
        viewportSize,
        overscanPx: cur.overscanPx,
        overscanItems: cur.overscanItems,
        leadingOffset: scrollState.current.leadingOffset,
        trailingOffset: scrollState.current.trailingOffset,
        reverse: cur.reverse,
        pinned: cur.pinned,
      });
      rangeRef.current = next;
      setRange(next);
    },
    [scrollerRef],
  );

  return {
    active,
    range: effectiveRange,
    topSpacerRef,
    botSpacerRef,
    scrollToIndex,
  };
}
