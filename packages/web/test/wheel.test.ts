import { describe, expect, test } from 'bun:test';
import {
  SLIDE_GIVE,
  computeDrumFrame,
  computeDrumGeo,
  computeStationaryMenuGeo,
  settleIndex,
  settleIndexWithWrap,
  slidePosition,
  slidePositionWrapped,
} from '../src/wheel.ts';

describe('wheel detent math', () => {
  test('slidePosition holds sticky detents near integers and clamps end-stop give', () => {
    expect(slidePosition(0, 4)).toBe(0);
    expect(slidePosition(2, 4)).toBe(2);
    expect(slidePosition(4, 4)).toBe(4);
    expect(slidePosition(2.5, 4)).toBeCloseTo(2.5, 6);
    // Near an integer, sticky detent pulls closer to the integer than raw input
    expect(slidePosition(2.15, 4)).toBeLessThan(2.15);
    expect(slidePosition(2.85, 4)).toBeGreaterThan(2.85);
    // Past ends, clamps to SLIDE_GIVE
    expect(slidePosition(-2, 4)).toBe(-SLIDE_GIVE);
    expect(slidePosition(9, 4)).toBe(4 + SLIDE_GIVE);
  });

  test('slidePositionWrapped applies detents without end clamps', () => {
    expect(slidePositionWrapped(-1)).toBe(-1);
    expect(slidePositionWrapped(24)).toBe(24);
    expect(slidePositionWrapped(-0.85)).toBeLessThan(-0.85);
  });

  test('settleIndex and settleIndexWithWrap snap cleanly', () => {
    expect(settleIndex(-0.3, 4)).toBe(0);
    expect(settleIndex(2.49, 4)).toBe(2);
    expect(settleIndex(2.51, 4)).toBe(3);
    expect(settleIndex(5.2, 4)).toBe(4);

    expect(settleIndexWithWrap(23.6, 24, true)).toEqual({ index: 0, wraps: 1 });
    expect(settleIndexWithWrap(-0.6, 24, true)).toEqual({ index: 23, wraps: -1 });
    expect(settleIndexWithWrap(5.8, 5, false)).toEqual({ index: 4, wraps: 0 });
  });
});

describe('computeDrumGeo & computeDrumFrame', () => {
  const bounds = { top: 0, bottom: 300, left: 0, right: 400 };
  const rowH = 24;

  test('allocates 1 row up and 1 row down when centered', () => {
    const anchor = { left: 100, top: 130, width: 132, height: 26 };
    const geo = computeDrumGeo(anchor, rowH, bounds);
    expect(geo.rowsUp).toBe(1);
    expect(geo.rowsDown).toBe(1);
  });

  test('borrows up to 2 rows on the free side when pinned to top or bottom edge', () => {
    const topAnchor = { left: 100, top: 8, width: 132, height: 26 };
    const topGeo = computeDrumGeo(topAnchor, rowH, bounds);
    expect(topGeo.rowsUp).toBe(0);
    expect(topGeo.rowsDown).toBe(2);

    const botAnchor = { left: 100, top: 266, width: 132, height: 26 };
    const botGeo = computeDrumGeo(botAnchor, rowH, bounds);
    expect(botGeo.rowsUp).toBe(2);
    expect(botGeo.rowsDown).toBe(0);
  });

  test('never opens blank rows past first/last option and keeps active row locked at chip Y', () => {
    const anchor = { left: 100, top: 130, width: 132, height: 26 };
    const geo = computeDrumGeo(anchor, rowH, bounds);

    // At first option (g = 0): zero rows above, 1 row below
    const atStart = computeDrumFrame(anchor, geo, 0, 5, rowH, 1, false);
    expect(atStart.top).toBe(anchor.top);
    expect(atStart.height).toBe(anchor.height + rowH);

    // At last option (g = 5): 1 row above, zero rows below
    const atEnd = computeDrumFrame(anchor, geo, 5, 5, rowH, 1, false);
    expect(atEnd.top).toBe(anchor.top - rowH);
    expect(atEnd.height).toBe(anchor.height + rowH);

    // Active row screen Y stays invariant across openK and g
    for (const openK of [0, 0.35, 1]) {
      for (const g of [0, 1.4, 3, 5]) {
        const f = computeDrumFrame(anchor, geo, g, 5, rowH, openK, false);
        const activeScreenY = f.top + 1 + f.reelTop + f.gVis * rowH;
        expect(activeScreenY).toBeCloseTo(anchor.top + 1 + geo.innerPadY, 6);
      }
    }
  });
});

describe('computeStationaryMenuGeo', () => {
  const rowH = 24;
  const bounds = { top: 0, bottom: 300, left: 0, right: 400 };

  test('expands around the selected item when centered with room', () => {
    const anchor = { left: 100, top: 130, width: 132, height: 26 };
    const geo = computeStationaryMenuGeo(anchor, 2 * rowH, rowH, 8 * rowH, bounds);
    expect(geo.scrollable).toBe(false);
    expect(geo.width).toBe(anchor.width);
    expect(geo.left).toBe(anchor.left);
    expect(geo.targetTop).toBe(anchor.top - 2 * rowH);
    expect(geo.initScroll).toBe(0);
  });

  test('clamps cleanly to top/bottom edges and enables scrolling in tight viewports', () => {
    const topAnchor = { left: 100, top: 8, width: 132, height: 26 };
    const topGeo = computeStationaryMenuGeo(topAnchor, 3 * rowH, rowH, 8 * rowH, bounds);
    expect(topGeo.targetTop).toBe(6);
    expect(topGeo.scrollable).toBe(false);

    const tightBounds = { top: 0, bottom: 120, left: 0, right: 400 };
    const tightGeo = computeStationaryMenuGeo(topAnchor, 3 * rowH, rowH, 8 * rowH, tightBounds);
    expect(tightGeo.scrollable).toBe(true);
    expect(tightGeo.targetH).toBe(108);
    expect(tightGeo.initScroll).toBeGreaterThan(0);
    // Selected item aligns over the chip at initScroll
    const screenY = tightGeo.targetTop + 1 + tightGeo.innerPadY + 3 * rowH - tightGeo.initScroll;
    expect(screenY).toBeCloseTo(topAnchor.top + 1 + tightGeo.innerPadY, 6);
  });
});
