/**
 * Unit tests for the universal design library helpers (`packages/web/src/ui/kit/scrub.ts`, `UI_DESIGN_PRINCIPLES.md`).
 */
import { describe, expect, test } from 'bun:test';
import {
  addLocalDays,
  buildDateOptions,
  buildHourOptions,
  buildMinuteOptions,
  clampPopover,
  classifyDrag,
  doubleActivation,
  combineDateAndTime,
  formatLocalISODate,
  formatShortDate,
  formatTimeHM,
  monthCalendarCells,
  parseLocalISODate,
  parseTimeHM,
  startOfLocalDay,
  stepIndex,
  stepIndexWithWrap,
  typeAheadMatch,
} from '../src/ui/kit/scrub.ts';

describe('classifyDrag', () => {
  test('treats small jitter as click (none)', () => {
    expect(classifyDrag(3, 2, true, false)).toBe('none');
    expect(classifyDrag(-5, 4, true, true)).toBe('none');
  });

  test('detects horizontal scrub on both mouse and touch when scrub is enabled', () => {
    expect(classifyDrag(14, 2, true, false)).toBe('scrub');
    expect(classifyDrag(-12, 3, true, true)).toBe('scrub');
    // Diagonal mostly vertical is not a horizontal scrub
    expect(classifyDrag(8, 12, true, true)).toBe('none');
  });

  test('detects vertical pull (down or up) on mouse, never hijacking touch vertical scroll', () => {
    expect(classifyDrag(2, 12, true, false)).toBe('pulldown');
    expect(classifyDrag(2, -12, true, false)).toBe('pulldown');
    expect(classifyDrag(2, 12, true, true)).toBe('none');
    expect(classifyDrag(2, -12, true, true)).toBe('none');
    // When scrub is disabled on mouse, any drag >= 8px opens pulldown menu
    expect(classifyDrag(10, 0, false, false)).toBe('pulldown');
    expect(classifyDrag(10, 0, false, true)).toBe('none');
  });
});

describe('stepIndex', () => {
  test('clamps at ends when wrap=false', () => {
    expect(stepIndex(2, 52, 26, 5, false)).toBe(4);
    expect(stepIndex(2, 500, 26, 5, false)).toBe(4);
    expect(stepIndex(2, -500, 26, 5, false)).toBe(0);
    expect(stepIndex(2, 20, 26, 5, false)).toBe(2);
  });

  test('wraps smoothly around ends when wrap=true (hours & minutes)', () => {
    expect(stepIndex(23, 20, 20, 24, true)).toBe(0);
    expect(stepIndex(0, -20, 20, 24, true)).toBe(23);
    expect(stepIndex(0, -60, 20, 24, true)).toBe(21);
    expect(stepIndexWithWrap(11, 18, 18, 12, true)).toEqual({ index: 0, wraps: 1 });
    expect(stepIndexWithWrap(0, -18, 18, 12, true)).toEqual({ index: 11, wraps: -1 });
    expect(stepIndexWithWrap(11, 234, 18, 12, true)).toEqual({ index: 0, wraps: 2 });
    expect(stepIndexWithWrap(11, 18, 18, 12, false)).toEqual({ index: 11, wraps: 0 });
  });
});

describe('clampPopover', () => {
  test('opens below trigger when room exists and flips above near bottom edge', () => {
    const below = clampPopover({ top: 100, bottom: 130, left: 40, right: 180, width: 140 }, 180, 200, 1280, 800);
    expect(below.above).toBe(false);
    expect(below.top).toBe(134);
    expect(below.left).toBe(40);

    const above = clampPopover({ top: 720, bottom: 750, left: 1180, right: 1270, width: 90 }, 200, 240, 1280, 800);
    expect(above.above).toBe(true);
    expect(above.top).toBeLessThan(720);
    expect(above.left + 200).toBeLessThanOrEqual(1272);
  });
});

describe('typeAheadMatch', () => {
  const opts = [
    { value: 'daily', label: 'Daily' },
    { value: 'weekdays', label: 'Weekdays' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'monthly', label: 'Monthly', disabled: true },
  ];

  test('cycles matching enabled options and skips disabled entries', () => {
    expect(typeAheadMatch(opts, 'w', -1)).toBe(1);
    expect(typeAheadMatch(opts, 'w', 1)).toBe(2);
    expect(typeAheadMatch(opts, 'm', -1)).toBe(-1);
  });
});

describe('time and date helpers', () => {
  test('parses, formats, and builds hour/minute options including off-step current minute', () => {
    expect(parseTimeHM('09:30')).toEqual({ hour: 9, minute: 30 });
    expect(parseTimeHM('bad')).toEqual({ hour: 9, minute: 0 });
    expect(formatTimeHM(9, 5)).toBe('09:05');
    expect(formatTimeHM(-1, 65)).toBe('23:05');

    expect(buildHourOptions()).toHaveLength(24);
    const mins = buildMinuteOptions(5, 17);
    expect(mins).toHaveLength(13);
    expect(mins.some((m) => m.value === 17 && m.label === '17')).toBe(true);
  });

  test('builds 42-cell calendar month grid with min/max bounds and short relative date labels', () => {
    const today = startOfLocalDay(new Date(2026, 11, 6, 12, 0).getTime());
    const tomorrow = addLocalDays(today, 1);
    expect(formatShortDate(today, today)).toBe('Today');
    expect(formatShortDate(tomorrow, today)).toBe('Tomorrow');

    const cells = monthCalendarCells(2026, 11, today, addLocalDays(today, 10));
    expect(cells).toHaveLength(42);
    expect(cells.filter((c) => c.inMonth)).toHaveLength(31);
    expect(cells.find((c) => c.dayStartMs === addLocalDays(today, -1))?.disabled).toBe(true);
    expect(cells.find((c) => c.dayStartMs === today)?.disabled).toBe(false);

    const opts = buildDateOptions(tomorrow, today, today, addLocalDays(today, 5), 30);
    expect(opts).toHaveLength(6);
    const combined = combineDateAndTime(tomorrow, '14:35');
    const d = new Date(combined);
    expect(d.getHours()).toBe(14);
    expect(d.getMinutes()).toBe(35);

    expect(formatLocalISODate(today)).toBe('2026-12-06');
    expect(parseLocalISODate('2026-12-06')).toBe(today);
    expect(parseLocalISODate('')).toBeNull();
    expect(parseLocalISODate('2026-02-31')).toBeNull();
  });
});

test('only a second activation close to the opening click in both time and position counts', () => {
  const tap = { timeStamp: 500, clientX: 100, clientY: 80 };
  expect(doubleActivation(tap, { ...tap, timeStamp: 680, clientY: 84 })).toBe(true);
  expect(doubleActivation(tap, { ...tap, timeStamp: 901 })).toBe(false);
  expect(doubleActivation(tap, { ...tap, clientX: 113 })).toBe(false);
});
