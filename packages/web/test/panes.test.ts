/** How wide a dragged panel may be (panes.ts, docs/desktop.md "Panel widths"). */
import { expect, test } from 'bun:test';
import { CENTER_MIN, clampPane, fitPanes } from '../src/panes.ts';

test('a width within bounds stays as dragged, rounded to a pixel', () => {
  expect(clampPane('sidebar', 400.4, 1600, 0)).toBe(400);
  expect(clampPane('details', 300, 1600, 332)).toBe(300);
});

test('each panel has a narrowest and a widest', () => {
  expect(clampPane('sidebar', 40, 1600, 0)).toBe(220);
  expect(clampPane('sidebar', 2000, 3000, 0)).toBe(640);
  expect(clampPane('details', 10, 1600, 332)).toBe(260);
});

test('the conversation keeps its room beside both panels', () => {
  // 1200 wide, details 320 open: the list may take what is left after the rail, the details and the conversation.
  expect(clampPane('sidebar', 600, 1200, 320)).toBe(1200 - 72 - 320 - CENTER_MIN);
});

test('a window too narrow for both still gets a usable panel', () => {
  expect(clampPane('sidebar', 500, 600, 320)).toBe(220);
});

test('the default list shrinks as well as a dragged one, without overwriting the wider choice', () => {
  const kept = { sidebar: 510 };
  expect(fitPanes(720, {}, false).sidebar).toBe(268);
  expect(fitPanes(720, kept, true).sidebar).toBe(268);
  expect(fitPanes(640, kept, false).sidebar).toBe(220);
  expect(fitPanes(1440, kept, false).sidebar).toBe(510);
});

test('details float over a narrow chat and take room only when docked', () => {
  expect(fitPanes(720, {}, true)).toEqual({ sidebar: 268, details: 320 });
  expect(fitPanes(390, { details: 520 }, true).details).toBe(351);
  const kept = { sidebar: 520, details: 520 };
  expect(fitPanes(1100, kept, true)).toEqual(kept);
  const { sidebar, details } = fitPanes(1101, kept, true);
  expect(sidebar + details + CENTER_MIN + 72).toBe(1101);
  expect(sidebar).toBeGreaterThanOrEqual(220);
});
