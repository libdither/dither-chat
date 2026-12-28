/** Which rows of the emoji picker are drawn (src/emojiGrid.ts): what is in view always, never all of them, and what Tab needs. */
import { describe, expect, test } from 'bun:test';
import { gridShape, gridWindow, rowsOf, type GridPart } from '../src/emojiGrid.ts';

const HEAD = 31;
const parts: GridPart[] = [36, 2, 550, 150, 130, 90, 220, 250, 220, 270].map((count) => ({ head: HEAD, count }));
const shape = gridShape(376);
const heightOf = (ps: GridPart[], s = shape) => ps.reduce((y, p) => y + p.head + rowsOf(p.count, s.cols) * s.size, 0);
const has = (runs: [number, number][], row: number) => runs.some(([a, b]) => row >= a && row < b);
const drawnRows = (runs: [number, number][][]) => runs.flat().reduce((n, [a, b]) => n + b - a, 0);

describe('gridShape', () => {
  test('as many cells of 42 px or more as fit, in whole-pixel rows', () => {
    expect(gridShape(376)).toEqual({ cols: 8, size: 47 });
    expect(gridShape(377.9)).toEqual({ cols: 8, size: 47 });
    expect(gridShape(378)).toEqual({ cols: 9, size: 42 });
    expect(gridShape(20)).toEqual({ cols: 1, size: 20 });
  });
});

describe('gridWindow', () => {
  test('every row in view is drawn wherever it is scrolled to, and only a part of the grid ever is', () => {
    const all = parts.reduce((n, p) => n + rowsOf(p.count, shape.cols), 0);
    const view = 300;
    for (let top = 0; top <= heightOf(parts) - view; top += 7) {
      const { tops, runs } = gridWindow(parts, shape, top, view);
      parts.forEach((p, i) => {
        for (let r = 0; r < rowsOf(p.count, shape.cols); r++) {
          const y = tops[i] + HEAD + r * shape.size;
          if (y + shape.size > top - 400 && y < top + view + 400) expect(has(runs[i], r)).toBe(true);
        }
      });
      expect(drawnRows(runs)).toBeLessThan(all / 5);
    }
  });

  test('runs are in order, apart, and inside their category', () => {
    for (let top = 0; top < heightOf(parts); top += 113) {
      const { runs } = gridWindow(parts, shape, top, 300, { part: 2, item: 280 });
      runs.forEach((rs, i) => {
        let end = -1;
        for (const [a, b] of rs) {
          expect(a).toBeGreaterThan(end);
          expect(b).toBeGreaterThan(a);
          expect(b).toBeLessThanOrEqual(rowsOf(parts[i].count, shape.cols));
          end = b;
        }
      });
    }
  });

  test('most scroll events change nothing', () => {
    const seen = new Set<string>();
    for (let top = 3000; top < 4000; top++) seen.add(JSON.stringify(gridWindow(parts, shape, top, 300).runs));
    expect(seen.size).toBeLessThan(16);
  });

  test('the focused row and its neighbours stay, however far away', () => {
    const { runs } = gridWindow(parts, shape, 9000, 300, { part: 2, item: 5 * shape.cols + 3 });
    expect(runs[2][0]).toEqual([4, 7]);
  });

  test('a focused heading keeps the rows either side of it, past folded categories', () => {
    const folded = parts.map((p, i) => (i === 1 ? { ...p, count: 0 } : p));
    const { runs } = gridWindow(folded, shape, 9000, 300, { part: 2, item: -1 });
    expect(runs[0]).toEqual([[rowsOf(36, shape.cols) - 1, rowsOf(36, shape.cols)]]);
    expect(runs[1]).toEqual([]);
    expect(runs[2][0]).toEqual([0, 1]);
  });

  test('the last row is there for Shift+Tab, in the last category that is open', () => {
    const last = rowsOf(270, shape.cols);
    expect(gridWindow(parts, shape, 0, 300).runs[9]).toEqual([[last - 1, last]]);
    const folded = parts.map((p, i) => (i === 9 ? { ...p, count: 0 } : p));
    expect(gridWindow(folded, shape, 0, 300).runs[8]).toEqual([[rowsOf(220, shape.cols) - 1, rowsOf(220, shape.cols)]]);
  });

  test('no categories, or none open, is no rows', () => {
    expect(gridWindow([], shape, 0, 300)).toEqual({ tops: [], runs: [] });
    expect(gridWindow([{ head: HEAD, count: 0 }], shape, 0, 300, { part: 0, item: -1 }).runs).toEqual([[]]);
  });
});
