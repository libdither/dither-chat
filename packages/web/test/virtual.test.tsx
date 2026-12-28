/**
 * Unit tests for src/ui/virtual.ts:
 * - VirtualCache rounding, change detection, and LRU eviction
 * - Prefix-sum offsets and binary-search offset lookup
 * - Range calculation, dynamic measured height updates, overscan, hysteresis, pinned indices
 * - Reverse (column-reverse) mode and scrollToIndex alignment & clamping edge cases
 * - Preact useVirtualList hook DOM windowing and threshold gating
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { useMemo, useRef } from 'preact/hooks';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import {
  buildOffsets,
  computeScrollToOffset,
  computeVirtualRange,
  findIndexAtOffset,
  shouldUpdateRange,
  useVirtualList,
  VirtualCache,
} from '../src/ui/virtual.ts';

describe('VirtualCache', () => {
  test('rounds positive heights to integers, reports changes, and ignores invalid inputs', () => {
    const cache = new VirtualCache(100);
    expect(cache.set('a', 0)).toBe(false);
    expect(cache.set('a', -10)).toBe(false);
    expect(cache.set('a', Number.NaN)).toBe(false);
    expect(cache.size).toBe(0);

    expect(cache.set('a', 54.4)).toBe(true);
    expect(cache.get('a')).toBe(54);
    expect(cache.set('a', 54.2)).toBe(false);
    expect(cache.set('a', 80.6)).toBe(true);
    expect(cache.get('a')).toBe(81);
  });

  test('evicts least-recently-updated entries once maxEntries is exceeded', () => {
    const cache = new VirtualCache(16);
    for (let i = 0; i < 16; i++) cache.set(`k${i}`, 50 + i);
    expect(cache.size).toBe(16);
    // Refresh k0 so k1 becomes the oldest.
    cache.set('k0', 99);
    cache.set('k16', 120);
    expect(cache.size).toBe(16);
    expect(cache.has('k0')).toBe(true);
    expect(cache.has('k1')).toBe(false);
    expect(cache.has('k16')).toBe(true);
    cache.delete('k0');
    expect(cache.has('k0')).toBe(false);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('buildOffsets and findIndexAtOffset', () => {
  test('combines measured heights with estimated heights and locates offsets via binary search', () => {
    const keys = ['a', 'b', 'c', 'd', 'e'];
    const cache = new VirtualCache();
    cache.set('b', 120);
    cache.set('d', 40);
    const metrics = buildOffsets(keys, 50, cache);
    // Heights: [50, 120, 50, 40, 50] -> offsets: [0, 50, 170, 220, 260, 310]
    expect([...metrics.offsets]).toEqual([0, 50, 170, 220, 260, 310]);
    expect(metrics.totalHeight).toBe(310);

    expect(findIndexAtOffset(metrics.offsets, -20)).toBe(0);
    expect(findIndexAtOffset(metrics.offsets, 0)).toBe(0);
    expect(findIndexAtOffset(metrics.offsets, 49)).toBe(0);
    expect(findIndexAtOffset(metrics.offsets, 50)).toBe(1);
    expect(findIndexAtOffset(metrics.offsets, 169)).toBe(1);
    expect(findIndexAtOffset(metrics.offsets, 170)).toBe(2);
    expect(findIndexAtOffset(metrics.offsets, 220)).toBe(3);
    expect(findIndexAtOffset(metrics.offsets, 260)).toBe(4);
    expect(findIndexAtOffset(metrics.offsets, 9999)).toBe(4);
  });

  test('handles empty lists safely', () => {
    const metrics = buildOffsets([], 50);
    expect(metrics.totalHeight).toBe(0);
    expect(findIndexAtOffset(metrics.offsets, 0)).toBe(0);
    expect(findIndexAtOffset(metrics.offsets, 500)).toBe(0);
  });
});

describe('computeVirtualRange', () => {
  const keys = Array.from({ length: 200 }, (_, i) => `item-${i}`);

  test('computes visible range, overscan, and exact spacer heights for normal scrolling', () => {
    const metrics = buildOffsets(keys, 50); // 200 * 50 = 10,000 px
    const r = computeVirtualRange({
      metrics,
      scrollTop: 2500, // item 50 at top
      viewportSize: 500, // 10 visible items (50..60)
      overscanPx: 250, // 5 items above & below
      overscanItems: 2,
    });
    expect(r.visibleStart).toBe(50);
    expect(r.visibleEnd).toBe(60);
    expect(r.start).toBe(45);
    expect(r.end).toBe(66); // covers [2250, 3250]
    expect(r.topSpacer).toBe(45 * 50);
    expect(r.bottomSpacer).toBe((200 - r.end) * 50);
    const renderedH = (r.end - r.start) * 50;
    expect(r.topSpacer + renderedH + r.bottomSpacer).toBe(metrics.totalHeight);
  });

  test('reflects dynamic height measurements in offsets and spacers', () => {
    const cache = new VirtualCache();
    // Make items 0..9 much taller (200px each instead of 50px).
    for (let i = 0; i < 10; i++) cache.set(keys[i], 200);
    const metrics = buildOffsets(keys, 50, cache);
    expect(metrics.totalHeight).toBe(10 * 200 + 190 * 50); // 11,500 px

    const r = computeVirtualRange({
      metrics,
      scrollTop: 2000, // starts right at item 10
      viewportSize: 500,
      overscanPx: 200,
      overscanItems: 2,
    });
    expect(r.visibleStart).toBe(10);
    expect(r.visibleEnd).toBe(20);
    expect(r.start).toBe(8); // item 8 (1600..1800) & item 9 (1800..2000)
    expect(r.topSpacer).toBe(1600);
  });

  test('honors leadingOffset for non-virtualized headers above the list', () => {
    const metrics = buildOffsets(keys, 50);
    const r = computeVirtualRange({
      metrics,
      scrollTop: 800,
      leadingOffset: 300, // effective viewTop = 500 -> item 10
      viewportSize: 500,
      overscanPx: 0,
      overscanItems: 0,
    });
    expect(r.visibleStart).toBe(10);
    expect(r.visibleEnd).toBe(20);
  });

  test('supports reverse (column-reverse) mode where scrollTop <= 0', () => {
    const metrics = buildOffsets(keys, 50); // 10,000 px
    // At newest end (scrollTop = 0): items 190..200 visible.
    const bottom = computeVirtualRange({
      metrics,
      scrollTop: 0,
      viewportSize: 500,
      overscanPx: 100,
      overscanItems: 2,
      reverse: true,
    });
    expect(bottom.visibleStart).toBe(190);
    expect(bottom.visibleEnd).toBe(200);
    expect(bottom.end).toBe(200);
    expect(bottom.bottomSpacer).toBe(0);
    expect(bottom.start).toBe(188);

    // Scrolled all the way up to oldest end (scrollTop = -9500): items 0..10 visible.
    const top = computeVirtualRange({
      metrics,
      scrollTop: -9500,
      viewportSize: 500,
      overscanPx: 100,
      overscanItems: 2,
      reverse: true,
    });
    expect(top.visibleStart).toBe(0);
    expect(top.visibleEnd).toBe(10);
    expect(top.start).toBe(0);
    expect(top.topSpacer).toBe(0);
  });

  test('keeps out-of-window pinned indices mounted and deducts their heights from spacers', () => {
    const metrics = buildOffsets(keys, 50);
    const r = computeVirtualRange({
      metrics,
      scrollTop: 5000, // visible 100..110
      viewportSize: 500,
      overscanPx: 200,
      overscanItems: 2,
      pinned: [3, 105, 195, 3, -1, 999],
    });
    expect(r.extraBefore).toEqual([3]);
    expect(r.extraAfter).toEqual([195]);
    // Item 105 is already inside [start, end), so it is not duplicated in extraBefore/After.
    expect(r.start).toBeLessThanOrEqual(105);
    expect(r.end).toBeGreaterThan(105);
    expect(r.topSpacer).toBe(r.start * 50 - 50);
    expect(r.bottomSpacer).toBe((200 - r.end) * 50 - 50);
  });

  test('returns empty range cleanly for 0 items', () => {
    const metrics = buildOffsets([], 50);
    const r = computeVirtualRange({ metrics, scrollTop: 100, viewportSize: 500 });
    expect(r).toEqual({
      start: 0,
      end: 0,
      visibleStart: 0,
      visibleEnd: 0,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight: 0,
      extraBefore: [],
      extraAfter: [],
    });
  });
});

describe('shouldUpdateRange hysteresis', () => {
  const keys = Array.from({ length: 200 }, (_, i) => `item-${i}`);
  const metrics = buildOffsets(keys, 50);

  test('suppresses re-windowing while viewport stays inside the overscan cushion', () => {
    const r0 = computeVirtualRange({ metrics, scrollTop: 3000, viewportSize: 500, overscanPx: 600, overscanItems: 4 });
    // Small 100px scroll stays well inside the 600px overscan (cushion 250px).
    const rSmall = computeVirtualRange({ metrics, scrollTop: 3100, viewportSize: 500, overscanPx: 600, overscanItems: 4 });
    expect(shouldUpdateRange(r0, rSmall, metrics, 250)).toBe(false);

    // Large 500px scroll breaches the 250px cushion and triggers a window update.
    const rFar = computeVirtualRange({ metrics, scrollTop: 3500, viewportSize: 500, overscanPx: 600, overscanItems: 4 });
    expect(shouldUpdateRange(r0, rFar, metrics, 250)).toBe(true);
  });

  test('a measured row draws the window again only when a spacer changes', () => {
    const cache = new VirtualCache();
    const list = Array.from({ length: 100 }, (_, i) => `r${i}`);
    const at = () => computeVirtualRange({ metrics: buildOffsets(list, 50, cache), scrollTop: 2000, viewportSize: 500, overscanPx: 300 });
    const r0 = at();
    // Rows mounted in the window turn out taller: the total grows, both spacers stand for what they stood for.
    cache.set(`r${r0.start + 2}`, 61);
    cache.set(`r${r0.end - 1}`, 78);
    expect(at().totalHeight).toBe(r0.totalHeight + 39);
    expect(shouldUpdateRange(r0, at(), buildOffsets(list, 50, cache), 250)).toBe(false);
    // One outside it does move a spacer.
    cache.set('r0', 70);
    expect(shouldUpdateRange(r0, at(), buildOffsets(list, 50, cache), 250)).toBe(true);
  });
});

describe('computeScrollToOffset', () => {
  const keys = Array.from({ length: 100 }, (_, i) => `item-${i}`);
  const metrics = buildOffsets(keys, 60); // 6,000 px

  test('aligns start, center, end, and nearest accurately and clamps out-of-range indices', () => {
    expect(computeScrollToOffset({ metrics, index: 50, viewportSize: 600, currentScrollTop: 0, align: 'start' })).toBe(3000);
    expect(computeScrollToOffset({ metrics, index: 50, viewportSize: 600, currentScrollTop: 0, align: 'center' })).toBe(2730);
    expect(computeScrollToOffset({ metrics, index: 50, viewportSize: 600, currentScrollTop: 0, align: 'end' })).toBe(2460);

    // Nearest keeps currentScrollTop when already in view.
    expect(computeScrollToOffset({ metrics, index: 52, viewportSize: 600, currentScrollTop: 3000, align: 'nearest' })).toBe(3000);
    // Nearest jumps to start when target is above, end when target is below.
    expect(computeScrollToOffset({ metrics, index: 10, viewportSize: 600, currentScrollTop: 3000, align: 'nearest' })).toBe(600);
    expect(computeScrollToOffset({ metrics, index: 80, viewportSize: 600, currentScrollTop: 3000, align: 'nearest' })).toBe(4260);

    // Clamping negative, oversized, and empty list indices.
    expect(computeScrollToOffset({ metrics, index: -10, viewportSize: 600, currentScrollTop: 1000, align: 'start' })).toBe(0);
    expect(computeScrollToOffset({ metrics, index: 9999, viewportSize: 600, currentScrollTop: 0, align: 'end' })).toBe(5400);
    expect(computeScrollToOffset({ metrics: buildOffsets([], 60), index: 5, viewportSize: 600, currentScrollTop: 0 })).toBe(0);
  });

  test('round-trips reverse (column-reverse) scroll offsets accurately', () => {
    const targetTop = computeScrollToOffset({
      metrics,
      index: 40,
      viewportSize: 600,
      currentScrollTop: 0,
      align: 'center',
      reverse: true,
    });
    expect(targetTop).toBeLessThan(0);
    const r = computeVirtualRange({
      metrics,
      scrollTop: targetTop,
      viewportSize: 600,
      overscanPx: 0,
      overscanItems: 0,
      reverse: true,
    });
    expect(r.visibleStart).toBeLessThanOrEqual(40);
    expect(r.visibleEnd).toBeGreaterThan(40);

    // Last item at end aligns to scrollTop === 0 (never -0).
    const bottomOffset = computeScrollToOffset({
      metrics,
      index: 99,
      viewportSize: 600,
      currentScrollTop: -2000,
      align: 'end',
      reverse: true,
    });
    expect(Object.is(bottomOffset, 0)).toBe(true);
  });
});

describe('useVirtualList hook in DOM', () => {
  let dom: DomEnv;

  beforeEach(() => {
    dom = createDom('http://localhost/#/inbox');
  });

  afterEach(async () => {
    await dom.cleanup();
  });

  test('stays inactive at or below threshold and virtualizes with spacers + scrollToIndex above threshold', async () => {
    let jump: ((idx: number) => void) | null = null;
    function List({ count }: { count: number }) {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const keys = Array.from({ length: count }, (_, i) => `row-${i}`);
      const { active, range, topSpacerRef, botSpacerRef, scrollToIndex } = useVirtualList({
        scrollerRef,
        keys,
        estimateHeight: 50,
        threshold: 30,
        overscanPx: 150,
        overscanItems: 2,
        hysteresisPx: 50,
      });
      jump = (i) => scrollToIndex(i, 'start');
      const items = [];
      for (let i = range.start; i < range.end; i++) {
        items.push(
          <div key={keys[i]} class="v-row" data-idx={i}>
            Row {i}
          </div>,
        );
      }
      return (
        <div ref={scrollerRef} class="v-scroll" data-active={active ? '1' : '0'}>
          {active && <div key="__vtop" ref={topSpacerRef} data-spacer="top" style={{ height: `${range.topSpacer}px` }} />}
          {items}
          {active && <div key="__vbot" ref={botSpacerRef} data-spacer="bot" style={{ height: `${range.bottomSpacer}px` }} />}
        </div>
      );
    }

    // Below threshold: all 20 items mounted, no spacers.
    await dom.mount(<List count={20} />);
    expect(dom.container.querySelector('.v-scroll')?.getAttribute('data-active')).toBe('0');
    expect(dom.container.querySelectorAll('.v-row')).toHaveLength(20);
    expect(dom.container.querySelector('[data-spacer="top"]')).toBeNull();

    // Above threshold (200 items): only a bounded window is mounted.
    await dom.rerender(<List count={200} />);
    const scroller = dom.container.querySelector('.v-scroll') as HTMLDivElement;
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    expect(scroller.getAttribute('data-active')).toBe('1');
    const mountedCount = dom.container.querySelectorAll('.v-row').length;
    expect(mountedCount).toBeLessThan(60);
    expect(mountedCount).toBeGreaterThan(5);

    // Jumping to index 150 moves scrollTop and mounts row 150 with a non-zero topSpacer.
    jump!(150);
    await dom.flush();
    expect(scroller.scrollTop).toBe(150 * 50);
    expect(dom.container.querySelector('[data-idx="150"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-idx="0"]')).toBeNull();
    const topSpacer = dom.container.querySelector('[data-spacer="top"]') as HTMLDivElement;
    expect(Number.parseInt(topSpacer.style.height, 10)).toBeGreaterThan(0);
  });

  test('advances the virtual window on real scroll events with a stable keys reference', async () => {
    const stableKeys = Array.from({ length: 200 }, (_, i) => `stable-${i}`);
    let lastRangeStart = 0;

    function StableList() {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const keys = useMemo(() => stableKeys, []);
      const { active, range, topSpacerRef, botSpacerRef } = useVirtualList({
        scrollerRef,
        keys,
        estimateHeight: 50,
        threshold: 30,
        overscanPx: 150,
        overscanItems: 2,
        hysteresisPx: 50,
      });
      lastRangeStart = range.start;
      const items = [];
      for (let i = range.start; i < range.end; i++) {
        items.push(
          <div key={keys[i]} class="v-row" data-idx={i}>
            Row {i}
          </div>,
        );
      }
      return (
        <div ref={scrollerRef} class="v-scroll" data-active={active ? '1' : '0'}>
          {active && <div key="__vtop" ref={topSpacerRef} data-spacer="top" style={{ height: `${range.topSpacer}px` }} />}
          {items}
          {active && <div key="__vbot" ref={botSpacerRef} data-spacer="bot" style={{ height: `${range.bottomSpacer}px` }} />}
        </div>
      );
    }

    await dom.mount(<StableList />);
    const scroller = dom.container.querySelector('.v-scroll') as HTMLDivElement;
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    expect(lastRangeStart).toBe(0);
    expect(dom.container.querySelector('[data-idx="0"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-idx="100"]')).toBeNull();

    // Scroll to row 100 (5000px) with a real scroll event while `keys` reference never changes.
    scroller.scrollTop = 5000;
    scroller.dispatchEvent(new Event('scroll'));
    await dom.flush();

    expect(lastRangeStart).toBeGreaterThan(0);
    expect(dom.container.querySelector('[data-idx="100"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-idx="0"]')).toBeNull();
  });

  test('scrollToIndex mounts the target item at its true positional slot in both normal and reverse modes', async () => {
    const stableKeys = Array.from({ length: 500 }, (_, i) => `msg-${i}`);
    let jump: ((idx: number) => void) | null = null;
    let lastRange = { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 };

    function ReverseList() {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const { active, range, topSpacerRef, botSpacerRef, scrollToIndex } = useVirtualList({
        scrollerRef,
        keys: stableKeys,
        estimateHeight: 50,
        threshold: 100,
        overscanPx: 200,
        overscanItems: 2,
        hysteresisPx: 50,
        reverse: true,
      });
      jump = (idx) => scrollToIndex(idx, 'center');
      lastRange = { start: range.start, end: range.end, topSpacer: range.topSpacer, bottomSpacer: range.bottomSpacer };
      const items = [];
      for (let i = range.start; i < range.end; i++) {
        items.push(
          <div key={stableKeys[i]} id={`m-${i}`} class="v-row" data-idx={i}>
            Msg {i}
          </div>,
        );
      }
      return (
        <div ref={scrollerRef} class="v-scroll">
          {active && <div key="__vtop" ref={topSpacerRef} data-spacer="top" style={{ height: `${range.topSpacer}px` }} />}
          {items}
          {active && <div key="__vbot" ref={botSpacerRef} data-spacer="bot" style={{ height: `${range.bottomSpacer}px` }} />}
        </div>
      );
    }

    await dom.mount(<ReverseList />);
    const scroller = dom.container.querySelector('.v-scroll') as HTMLDivElement;
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    // Initially at bottom (newest end): item 499 is mounted, item 50 is not.
    expect(dom.container.querySelector('#m-499')).not.toBeNull();
    expect(dom.container.querySelector('#m-50')).toBeNull();

    // Jump to item 50: must mount in its true positional slot between topSpacer and botSpacer (not pinned out of order).
    jump!(50);
    await dom.flush();

    expect(scroller.scrollTop).toBeLessThan(0);
    const target = dom.container.querySelector('#m-50') as HTMLElement | null;
    expect(target).not.toBeNull();
    expect(dom.container.querySelector('#m-499')).toBeNull();
    // Verify item 50 sits strictly between item 49 and item 51 inside [topSpacer, botSpacer].
    expect(target!.previousElementSibling?.getAttribute('data-idx')).toBe('49');
    expect(target!.nextElementSibling?.getAttribute('data-idx')).toBe('51');
    const children = [...scroller.children];
    const topIdx = children.findIndex((c) => c.getAttribute('data-spacer') === 'top');
    const botIdx = children.findIndex((c) => c.getAttribute('data-spacer') === 'bot');
    const targetPos = children.indexOf(target!);
    expect(topIdx).toBe(0);
    expect(botIdx).toBe(children.length - 1);
    expect(targetPos).toBeGreaterThan(topIdx);
    expect(targetPos).toBeLessThan(botIdx);
    expect(lastRange.topSpacer).toBe(lastRange.start * 50);
    expect(lastRange.bottomSpacer).toBe((500 - lastRange.end) * 50);
  });

  test('sets overflowAnchor=none on the scroller while active and restores previous value on deactivation/unmount', async () => {
    const keys20 = Array.from({ length: 20 }, (_, i) => `k-${i}`);
    const keys100 = Array.from({ length: 100 }, (_, i) => `k-${i}`);

    function AnchorList({ activeKeys }: { activeKeys: readonly string[] }) {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const { active, range, topSpacerRef, botSpacerRef } = useVirtualList({
        scrollerRef,
        keys: activeKeys,
        estimateHeight: 50,
        threshold: 50,
      });
      return (
        <div ref={scrollerRef} class="v-scroll" style={{ overflowAnchor: 'auto' }}>
          {active && <div ref={topSpacerRef} style={{ height: `${range.topSpacer}px` }} />}
          {active && <div ref={botSpacerRef} style={{ height: `${range.bottomSpacer}px` }} />}
        </div>
      );
    }

    await dom.mount(<AnchorList activeKeys={keys20} />);
    const scroller = dom.container.querySelector('.v-scroll') as HTMLDivElement;
    expect(scroller.style.overflowAnchor).toBe('auto');

    // Activating virtualization disables native scroll anchoring.
    await dom.rerender(<AnchorList activeKeys={keys100} />);
    expect(scroller.style.overflowAnchor).toBe('none');

    // Deactivating virtualization restores the prior overflowAnchor value.
    await dom.rerender(<AnchorList activeKeys={keys20} />);
    expect(scroller.style.overflowAnchor).toBe('auto');
  });

  test('seeds scrollTop and mounted heights synchronously on inactive -> active reverse transition without jumping to bottom', async () => {
    const keysBelow = Array.from({ length: 180 }, (_, i) => `m:${i}`);
    // A day separator among them: it has a row key and no message id.
    keysBelow[150] = 'day-1';
    const keysAbove = Array.from({ length: 240 }, (_, i) => `m:${i}`);
    keysAbove[150] = 'day-1';
    const firstActiveRanges: { start: number; end: number; visibleStart: number; visibleEnd: number }[] = [];
    const sharedCache = new VirtualCache();

    function GrowingReverseList({ listKeys }: { listKeys: readonly string[] }) {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const { active, range, topSpacerRef, botSpacerRef } = useVirtualList({
        scrollerRef,
        keys: listKeys,
        estimateHeight: 60,
        threshold: 200,
        overscanPx: 180,
        overscanItems: 2,
        hysteresisPx: 50,
        reverse: true,
        cache: sharedCache,
      });
      if (active) firstActiveRanges.push({ start: range.start, end: range.end, visibleStart: range.visibleStart, visibleEnd: range.visibleEnd });
      const items = [];
      for (let i = range.start; i < range.end; i++) {
        const raw = listKeys[i].slice(2);
        items.push(
          <div key={listKeys[i]} id={listKeys[i] === 'day-1' ? undefined : `m-${raw}`} data-row-key={listKeys[i]} class="v-row" data-idx={i}>
            Msg {raw}
          </div>,
        );
      }
      return (
        <div ref={scrollerRef} class="v-scroll" data-active={active ? '1' : '0'}>
          <div class="v-inner">
            {active && <div key="__vtop" ref={topSpacerRef} data-spacer="top" style={{ height: `${range.topSpacer}px` }} />}
            {items}
            {active && <div key="__vbot" ref={botSpacerRef} data-spacer="bot" style={{ height: `${range.bottomSpacer}px` }} />}
          </div>
        </div>
      );
    }

    // Start below threshold (inactive): all 180 messages are mounted.
    await dom.mount(<GrowingReverseList listKeys={keysBelow} />);
    const scroller = dom.container.querySelector('.v-scroll') as HTMLDivElement;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    // Give each currently-mounted item a real non-estimate height (75px) and scroll far up into history.
    for (const el of scroller.querySelectorAll('.v-row')) {
      Object.defineProperty(el, 'offsetHeight', { value: 75, configurable: true });
    }
    scroller.scrollTop = -5000;

    // Older history loads and pushes length past threshold (180 -> 240).
    await dom.rerender(<GrowingReverseList listKeys={keysAbove} />);
    expect(scroller.getAttribute('data-active')).toBe('1');
    // On the VERY FIRST active render, the window must center around scrollTop = -5000 (NOT bottom index 239).
    expect(firstActiveRanges.length).toBeGreaterThanOrEqual(1);
    expect(firstActiveRanges[0]!.end).toBeLessThan(220);
    expect(dom.container.querySelector('#m-239')).toBeNull();
    // Previously mounted item heights must be seeded into VirtualCache synchronously during the transition.
    expect(sharedCache.get('m:100')).toBe(75);
    expect(sharedCache.get('day-1')).toBe(75);
  });
});
