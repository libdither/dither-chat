/**
 * Deterministic tests verifying inbox rank (`arrivalOf`) and examination depth (`inboxDepth`)
 * remain exact full-list ranks when the inbox has >60 rows and is virtualized and scrolled past row 40.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { db, resetStateMock, stateMock } from './fixtures/state.ts';
import { useVirtualList } from '../src/ui/virtual.ts';

mock.module('../src/state.ts', stateMock);
const { arrivalOf, inboxDepth, setInboxView } = await import('../src/activity.ts');

const ROW_H = 56;
const VIEWPORT_H = 448; // 8 visible rows
const TOTAL_ROWS = 100;

function makeRect(top: number, height: number, width = 320): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    width,
    height,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

describe('virtualized inbox rank and examination depth', () => {
  let dom: DomEnv;

  beforeEach(() => {
    resetStateMock();
    dom = createDom('http://localhost/#/inbox');
    Object.defineProperty(dom.document, 'visibilityState', { value: 'visible', configurable: true });
    Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true });
  });

  afterEach(async () => {
    setInboxView(null);
    resetStateMock();
    await dom.cleanup();
  });

  test('arrivalOf and inboxDepth report exact full-list ranks and shadowRank when >60 virtualized rows are scrolled past row 40', async () => {
    const keys = Array.from({ length: TOTAL_ROWS }, (_, i) => `conv-${i}`);
    // Seed attention scores & shadow scores in reverse order so shadowRank differs sharply between
    // the full 100-row list and the ~25-row mounted virtual slice.
    for (let i = 0; i < TOTAL_ROWS; i++) {
      const id = keys[i];
      db.attention.set(id, {
        id,
        score: TOTAL_ROWS - i,
        shadow: i + 1, // reversed shadow order: conv-50 has 49 rows with higher shadow (51..99)
        needs: false,
        owedSince: null,
        reasons: [],
        at: 0,
      });
    }

    function VirtualInbox() {
      const scrollerRef = useRef<HTMLDivElement>(null);
      const stableKeys = useMemo(() => keys, []);
      const { active, range, topSpacerRef, botSpacerRef, getVisibleRange } = useVirtualList({
        scrollerRef,
        keys: stableKeys,
        estimateHeight: ROW_H,
        threshold: 60,
        overscanPx: 168, // 3 rows above & below
        overscanItems: 2,
        hysteresisPx: 56,
      });

      useLayoutEffect(() => {
        const view = { ids: stableKeys, visibleEnd: () => (active ? getVisibleRange().visibleEnd : null) };
        setInboxView(view);
        return () => setInboxView(null, view);
      }, [active, stableKeys, getVisibleRange]);

      const slice = [];
      for (let i = range.start; i < range.end; i++) {
        slice.push(
          <button key={stableKeys[i]} class="row conv-row" data-row={stableKeys[i]}>
            Row {i}
          </button>,
        );
      }

      return (
        <div class="sidebar-inner inbox-side">
          <div class="side-scroll" ref={scrollerRef}>
            {active && <div key="__vtop" ref={topSpacerRef} style={{ height: `${range.topSpacer}px` }} />}
            {slice}
            {active && <div key="__vbot" ref={botSpacerRef} style={{ height: `${range.bottomSpacer}px` }} />}
          </div>
        </div>
      );
    }

    await dom.mount(<VirtualInbox />);
    const scroll = dom.container.querySelector('.side-scroll') as HTMLDivElement;
    Object.defineProperty(scroll, 'clientHeight', { value: VIEWPORT_H, configurable: true });
    scroll.getBoundingClientRect = () => makeRect(0, VIEWPORT_H);

    // Helper: attach deterministic viewport-relative rects to every mounted row based on scrollTop & full-list index.
    const syncRowRects = () => {
      for (const el of dom.container.querySelectorAll<HTMLElement>('[data-row]')) {
        const rank = keys.indexOf(el.getAttribute('data-row')!);
        const top = rank * ROW_H - scroll.scrollTop;
        el.getBoundingClientRect = () => makeRect(top, ROW_H);
      }
    };

    // Scroll down past row 40: scrollTop = 45 * 56 = 2520 puts rows 45..52 inside the 448px viewport.
    scroll.scrollTop = 45 * ROW_H;
    scroll.dispatchEvent(new Event('scroll'));
    await dom.flush();

    const mounted = [...dom.container.querySelectorAll<HTMLElement>('[data-row]')];
    expect(mounted.length).toBeLessThan(40);
    expect(dom.container.querySelector('[data-row="conv-0"]')).toBeNull();
    const row50 = dom.container.querySelector<HTMLElement>('[data-row="conv-50"]');
    expect(row50).not.toBeNull();

    // Click row 50: arrivalOf must return exact true full-list rank 50 (from setInboxView, without data-rank)
    // and shadowRank 49 across all 100 rows (rows 51..99 all have higher shadow score than row 50).
    const arrival = arrivalOf(row50);
    expect(arrival.source).toBe('inbox');
    if (arrival.source === 'inbox') {
      expect(arrival.rank).toBe(50);
      expect(arrival.shadowRank).toBe(49);
    }

    // Deepest visible row at scrollTop = 45 * 56 with viewport height 8 * 56 is row 52 (top = 7 * 56 = 392 < 448; row 53 has top = 448).
    syncRowRects();
    const visible: [string, number][] = [];
    expect(inboxDepth(visible)).toBe(52);
    expect(visible.map(([, rank]) => rank)).toEqual([45, 46, 47, 48, 49, 50, 51, 52]);

    // Even if an out-of-order pinned row is injected at the top of the list, inboxDepth ignores it.
    const pinned = dom.document.createElement('button');
    pinned.setAttribute('data-row', 'conv-95');
    pinned.setAttribute('data-vpinned', '');
    pinned.getBoundingClientRect = () => makeRect(0, ROW_H);
    scroll.prepend(pinned);
    expect(inboxDepth()).toBe(52);
    pinned.remove();

    // If scrolled abruptly further down before the virtual window re-renders, live visibleEnd still gives exact depth.
    scroll.scrollTop = 70 * ROW_H; // rows 70..77 visible
    syncRowRects(); // mounted rows are still from the old 45..52 slice, all now above viewport top
    expect(inboxDepth()).toBe(77);

    setInboxView({ ids: ['conv-50'], finding: true });
    expect(arrivalOf(row50)).toEqual({ source: 'search' });

    // When the inbox reorders (e.g. top row moves out), updating setInboxView invalidates the rank lookup
    // immediately without changing props or DOM attributes on untouched rows.
    const reordered = keys.slice(1); // conv-0 left, so conv-50 is now rank 49
    setInboxView({ ids: reordered });
    const afterReorder = arrivalOf(row50);
    expect(afterReorder.source).toBe('inbox');
    if (afterReorder.source === 'inbox') {
      expect(afterReorder.rank).toBe(49);
    }
  });
});
