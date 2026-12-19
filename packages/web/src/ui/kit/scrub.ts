/**
 * Pure, framework-free math and date/time helpers for the universal design library (`packages/web/src/ui/kit/`).
 * Covered by unit tests in `packages/web/test/kit.test.ts` and `packages/web/test/wheel.test.ts`.
 */
import type { ComponentChildren } from 'preact';
export {
  SLIDE_GIVE,
  WHEEL_PAD_EDGE,
  computeDrumFrame,
  computeDrumGeo,
  computeStationaryMenuGeo,
  settleIndex,
  settleIndexWithWrap,
  slidePosition,
  slidePositionWrapped,
  type DrumGeo,
  type StationaryMenuGeo,
  type WheelAnchor,
  type WheelBounds,
} from '../../wheel.ts';

export interface PickerOption<T> {
  value: T;
  label: string;
  /** Compact label shown inside the trigger when selected (falls back to `label`). */
  shortLabel?: string;
  /** Optional leading visual (icon, colour dot, avatar). */
  leading?: ComponentChildren;
  /** Optional trailing visual (subtle tag, count, warning sign). */
  trailing?: ComponentChildren;
  /** Optional secondary line in list menus (not shown in compact grids or rolling drum). */
  detail?: string;
  /** Optional section/group name; a thin divider is drawn between adjacent groups. */
  group?: string;
  /** Optional hover tooltip for this option. */
  title?: string;
  disabled?: boolean;
}

type Activation = { timeStamp: number; clientX: number; clientY: number };

/** The second tap lands on a portaled option, so the browser cannot dispatch dblclick on the trigger. */
export function doubleActivation(first: Activation, second: Activation): boolean {
  const elapsed = second.timeStamp - first.timeStamp;
  return elapsed >= 0 && elapsed <= 400 && Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY) <= 12;
}

type DragKind = 'none' | 'scrub' | 'pulldown';

const SCRUB_THRESHOLD_PX = 7;
const PULLDOWN_THRESHOLD_PX = 8;

/**
 * Decide whether a pointer displacement starts horizontal scrubbing, desktop pull-down menu drag, or stays a click.
 * On touch devices, vertical drags stay `'none'` so native page scrolling is never hijacked.
 */
export function classifyDrag(dx: number, dy: number, allowScrub: boolean, isTouch: boolean): DragKind {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (allowScrub && ax >= SCRUB_THRESHOLD_PX && ax >= ay * 1.15) return 'scrub';
  if (!isTouch) {
    // Vertical drag (down when menu opens below, or up when anchored near the bottom edge) opens the popover immediately.
    if (ay >= PULLDOWN_THRESHOLD_PX && ay >= ax) return 'pulldown';
    if (!allowScrub && Math.hypot(dx, dy) >= PULLDOWN_THRESHOLD_PX) return 'pulldown';
  }
  return 'none';
}

/** Step an index by horizontal drag distance `deltaPx`, returning both the new index and how many times it wrapped. */
export function stepIndexWithWrap(startIdx: number, deltaPx: number, stepPx: number, count: number, wrap: boolean): { index: number; wraps: number } {
  if (count <= 0) return { index: -1, wraps: 0 };
  const safeStart = startIdx >= 0 && startIdx < count ? startIdx : 0;
  const safeStep = Math.max(4, stepPx);
  const deltaSteps = Math.trunc(deltaPx / safeStep);
  if (deltaSteps === 0) return { index: safeStart, wraps: 0 };
  const raw = safeStart + deltaSteps;
  if (wrap) return { index: ((raw % count) + count) % count, wraps: Math.floor(raw / count) };
  return { index: Math.max(0, Math.min(count - 1, raw)), wraps: 0 };
}

/** Step an index by horizontal drag distance `deltaPx`, clamping or wrapping cleanly within `[0, count - 1]`. */
export function stepIndex(startIdx: number, deltaPx: number, stepPx: number, count: number, wrap: boolean): number {
  return stepIndexWithWrap(startIdx, deltaPx, stepPx, count, wrap).index;
}

export interface PopoverRect {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  above: boolean;
}

/** Position a fixed desktop popover below (or above if needed) `anchor`, clamped inside the viewport. */
export function clampPopover(
  anchor: { top: number; bottom: number; left: number; right: number; width: number },
  popW: number,
  popH: number,
  vpW: number,
  vpH: number,
  gap = 4,
  margin = 8,
): PopoverRect {
  const spaceBelow = Math.max(0, vpH - anchor.bottom - gap - margin);
  const spaceAbove = Math.max(0, anchor.top - gap - margin);
  const above = spaceBelow < Math.min(popH, 220) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(120, Math.min(340, above ? spaceAbove : spaceBelow));
  const usedH = Math.min(popH, maxHeight);
  const top = above ? Math.max(margin, anchor.top - gap - usedH) : Math.min(vpH - margin - usedH, anchor.bottom + gap);
  const minWidth = Math.max(anchor.width, Math.min(popW, vpW - margin * 2));
  const actualW = Math.min(Math.max(popW, minWidth), vpW - margin * 2);
  const left = Math.max(margin, Math.min(anchor.left, vpW - margin - actualW));
  return { top: Math.round(top), left: Math.round(left), minWidth: Math.round(minWidth), maxHeight: Math.round(maxHeight), above };
}

/** Find the next enabled option whose label starts with `query` (case-insensitive), wrapping around. */
export function typeAheadMatch<T>(options: readonly PickerOption<T>[], query: string, fromIdx: number): number {
  const q = query.trim().toLowerCase();
  if (!q || !options.length) return -1;
  const n = options.length;
  for (let offset = 1; offset <= n; offset++) {
    const idx = (Math.max(-1, fromIdx) + offset) % n;
    const o = options[idx];
    if (!o.disabled && o.label.toLowerCase().startsWith(q)) return idx;
  }
  return -1;
}

// ------------------------------------------------------------------ Time & Date helpers

export function parseTimeHM(hm: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(hm.trim());
  if (!m) return { hour: 9, minute: 0 };
  const hour = Math.max(0, Math.min(23, Number(m[1])));
  const minute = Math.max(0, Math.min(59, Number(m[2])));
  return { hour, minute };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function formatTimeHM(hour: number, minute: number): string {
  const h = ((Math.trunc(hour) % 24) + 24) % 24;
  const m = ((Math.trunc(minute) % 60) + 60) % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

export function buildHourOptions(): PickerOption<number>[] {
  return Array.from({ length: 24 }, (_, h) => ({
    value: h,
    label: pad2(h),
    shortLabel: pad2(h),
  }));
}

export function buildMinuteOptions(step = 5, currentMinute?: number): PickerOption<number>[] {
  const safeStep = Math.max(1, Math.min(30, Math.trunc(step)));
  const set = new Set<number>();
  for (let m = 0; m < 60; m += safeStep) set.add(m);
  if (currentMinute !== undefined && Number.isInteger(currentMinute) && currentMinute >= 0 && currentMinute < 60) {
    set.add(currentMinute);
  }
  return [...set]
    .sort((a, b) => a - b)
    .map((m) => ({
      value: m,
      label: pad2(m),
      shortLabel: pad2(m),
    }));
}

export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Parse `"YYYY-MM-DD"` into local midnight epoch ms, or null if empty/invalid. */
export function parseLocalISODate(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const day = Number(m[3]);
  const d = new Date(y, mo, day);
  if (d.getFullYear() !== y || d.getMonth() !== mo || d.getDate() !== day) return null;
  return d.getTime();
}

/** Format local day timestamp into `"YYYY-MM-DD"`. */
export function formatLocalISODate(dayStartMs: number): string {
  const d = new Date(dayStartMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function addLocalDays(dayStartMs: number, days: number): number {
  const d = new Date(dayStartMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

export function combineDateAndTime(dayStartMs: number, hm: string): number {
  const d = new Date(dayStartMs);
  const { hour, minute } = parseTimeHM(hm);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0).getTime();
}

const SHORT_DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatShortDate(dayStartMs: number, todayStartMs: number): string {
  const diffDays = Math.round((dayStartMs - todayStartMs) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Tomorrow';
  const d = new Date(dayStartMs);
  const today = new Date(todayStartMs);
  const base = `${SHORT_DAY[d.getDay()]}, ${SHORT_MONTH[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === today.getFullYear() ? base : `${base}, ${d.getFullYear()}`;
}

interface CalendarCell {
  dayStartMs: number;
  dayOfMonth: number;
  inMonth: boolean;
  disabled: boolean;
}

/** 42-cell (6-week, Sunday-start) local calendar grid for `year` / `month` (0-indexed). */
export function monthCalendarCells(year: number, month: number, minDayMs?: number, maxDayMs?: number): CalendarCell[] {
  const first = new Date(year, month, 1);
  const offset = first.getDay();
  const start = new Date(year, month, 1 - offset);
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const ms = cur.getTime();
    cells.push({
      dayStartMs: ms,
      dayOfMonth: cur.getDate(),
      inMonth: cur.getMonth() === month && cur.getFullYear() === year,
      disabled: (minDayMs !== undefined && ms < minDayMs) || (maxDayMs !== undefined && ms > maxDayMs),
    });
  }
  return cells;
}

export function buildDateOptions(selectedDayMs: number, todayStartMs: number, minDayMs?: number, maxDayMs?: number, spanDays = 30): PickerOption<number>[] {
  const days = new Set<number>();
  const baseStart = minDayMs !== undefined ? Math.max(todayStartMs, minDayMs) : todayStartMs;
  for (let i = 0; i < spanDays; i++) {
    const ms = addLocalDays(baseStart, i);
    if (maxDayMs !== undefined && ms > maxDayMs) break;
    days.add(ms);
  }
  if ((minDayMs === undefined || selectedDayMs >= minDayMs) && (maxDayMs === undefined || selectedDayMs <= maxDayMs)) {
    days.add(selectedDayMs);
  }
  return [...days]
    .sort((a, b) => a - b)
    .map((ms) => ({
      value: ms,
      label: formatShortDate(ms, todayStartMs),
      shortLabel: formatShortDate(ms, todayStartMs),
    }));
}
