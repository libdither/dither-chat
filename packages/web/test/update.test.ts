/** src/update.ts: when a new build may replace the page, timing history, and progress curve. In Chromium: scripts/verify-update.ts. */
import { describe, expect, test } from 'bun:test';
import {
  AUTO_MAX_MS,
  busyReasons,
  canAutoSwitch,
  formatSwitchEta,
  formatSwitchTook,
  nextStep,
  recordSwitchTime,
  STALL_MIN_MS,
  stallAfterMs,
  SWITCH_KEEP,
  SWITCH_MAX_MS,
  switchProgress,
  usualSwitchMs,
  type BusyInput,
  type UpdateState,
} from '../src/update.ts';

const s = (x: Partial<UpdateState>): UpdateState => ({
  waiting: false,
  stale: false,
  asked: false,
  hidden: false,
  quiet: false,
  busy: false,
  usualMs: 800,
  offline: false,
  ...x,
});

describe('nextStep and auto-switch gating', () => {
  test('nothing new, nothing to do', () => {
    expect(nextStep(s({}))).toBe('none');
    expect(nextStep(s({ hidden: true }))).toBe('none');
    expect(nextStep(s({ asked: true }))).toBe('none');
  });

  test('fast device (< 2 s): in sight being used offers; once quiet and idle it switches automatically', () => {
    expect(nextStep(s({ waiting: true }))).toBe('offer');
    expect(nextStep(s({ waiting: true, busy: true }))).toBe('offer');
    expect(nextStep(s({ waiting: true, quiet: true, usualMs: 1999 }))).toBe('apply');
    // Untouched, but with something in progress: waits.
    expect(nextStep(s({ waiting: true, quiet: true, busy: true, usualMs: 600 }))).toBe('offer');
    // Offline or hub restarting: waits rather than auto-reloading while disconnected.
    expect(nextStep(s({ waiting: true, quiet: true, offline: true, usualMs: 600 }))).toBe('offer');
  });

  test('first switch (no history yet, usualMs === null): always waits until asked, even if hidden or quiet', () => {
    expect(canAutoSwitch({ usualMs: null, busy: false })).toBe(false);
    expect(nextStep(s({ waiting: true, quiet: true, usualMs: null }))).toBe('offer');
    expect(nextStep(s({ waiting: true, hidden: true, usualMs: null }))).toBe('offer');
    expect(nextStep(s({ stale: true, quiet: true, usualMs: null }))).toBe('offer');
    expect(nextStep(s({ stale: true, hidden: true, usualMs: null }))).toBe('offer');
    expect(nextStep(s({ waiting: true, asked: true, usualMs: null }))).toBe('apply');
    expect(nextStep(s({ stale: true, asked: true, usualMs: null }))).toBe('reload');
  });

  test('slow device (>= 2 s): always waits until asked, even when quiet or hidden', () => {
    expect(canAutoSwitch({ usualMs: AUTO_MAX_MS, busy: false })).toBe(false);
    expect(canAutoSwitch({ usualMs: 3200, busy: false })).toBe(false);
    expect(nextStep(s({ waiting: true, quiet: true, usualMs: AUTO_MAX_MS }))).toBe('offer');
    expect(nextStep(s({ waiting: true, hidden: true, usualMs: 3500 }))).toBe('offer');
    expect(nextStep(s({ stale: true, quiet: true, usualMs: 2500 }))).toBe('offer');
    expect(nextStep(s({ stale: true, hidden: true, usualMs: 2500 }))).toBe('offer');
    expect(nextStep(s({ waiting: true, asked: true, usualMs: 3500 }))).toBe('apply');
    expect(nextStep(s({ stale: true, asked: true, usualMs: 3500 }))).toBe('reload');
  });

  test('out of sight and idle on a fast device lets the new worker in; out of sight but busy waits', () => {
    expect(nextStep(s({ waiting: true, hidden: true, usualMs: 900 }))).toBe('apply');
    expect(nextStep(s({ waiting: true, hidden: true, busy: true, usualMs: 900 }))).toBe('offer');
  });

  test('asking manually applies at once, whatever is open or how slow past switches were', () => {
    expect(nextStep(s({ waiting: true, asked: true, busy: true, usualMs: 5000 }))).toBe('apply');
    expect(nextStep(s({ stale: true, asked: true, busy: true, usualMs: 5000 }))).toBe('reload');
  });

  test('a tab another tab updated reloads by the same rule: once idle and fast, in sight or not', () => {
    expect(nextStep(s({ stale: true }))).toBe('offer');
    expect(nextStep(s({ stale: true, busy: true }))).toBe('offer');
    expect(nextStep(s({ stale: true, hidden: true, busy: true }))).toBe('offer');
    expect(nextStep(s({ stale: true, quiet: true, busy: true }))).toBe('offer');
    expect(nextStep(s({ stale: true, hidden: true, usualMs: 1200 }))).toBe('reload');
    expect(nextStep(s({ stale: true, quiet: true, usualMs: 1200 }))).toBe('reload');
  });

  test('a stale page with yet another build waiting reloads into the one in control', () => {
    expect(nextStep(s({ stale: true, waiting: true, hidden: true, usualMs: 900 }))).toBe('reload');
  });
});

describe('switch timing history and formatting', () => {
  test('records valid foreground durations, keeps rolling window, and rejects invalid or huge outliers', () => {
    let h: number[] = [];
    expect(usualSwitchMs(h)).toBeNull();
    h = recordSwitchTime(h, -50);
    h = recordSwitchTime(h, Number.NaN);
    h = recordSwitchTime(h, SWITCH_MAX_MS + 1);
    expect(h).toEqual([]);
    for (let i = 1; i <= SWITCH_KEEP + 3; i++) h = recordSwitchTime(h, i * 100);
    expect(h).toHaveLength(SWITCH_KEEP);
    expect(h[0]).toBe(400);
    expect(h[h.length - 1]).toBe(1200);
    expect(usualSwitchMs(h)).toBe(800);
  });

  test('median ignores a single slow spike once enough normal runs exist', () => {
    expect(usualSwitchMs([700, 900, 8500])).toBe(900);
    expect(usualSwitchMs([3200])).toBe(3200);
  });

  test('formats estimates and measured durations cleanly', () => {
    expect(formatSwitchEta(null)).toBe('');
    expect(formatSwitchEta(50)).toBe('~0.1 s');
    expect(formatSwitchEta(840)).toBe('~0.8 s');
    expect(formatSwitchEta(2000)).toBe('~2 s');
    expect(formatSwitchEta(3240)).toBe('~3.2 s');
    expect(formatSwitchEta(12_400)).toBe('~12 s');
    expect(formatSwitchTook(1360)).toBe('1.4 s');
    expect(formatSwitchTook(2000)).toBe('2 s');
  });

  test('stall threshold respects minimum and scales with usual switch time', () => {
    expect(stallAfterMs(null)).toBe(STALL_MIN_MS);
    expect(stallAfterMs(1000)).toBe(STALL_MIN_MS);
    expect(stallAfterMs(5000)).toBe(12_500);
  });

  test('progress curve is monotonic within and across phases and never hits 1 until done', () => {
    expect(switchProgress(0, 1500, 'idle')).toBe(0);
    expect(switchProgress(500, 1500, 'ready')).toBe(0);
    const a0 = switchProgress(0, 1500, 'activating');
    const a1 = switchProgress(700, 1500, 'activating');
    const a2 = switchProgress(30_000, 1500, 'activating');
    expect(a0).toBeGreaterThan(0);
    expect(a1).toBeGreaterThan(a0);
    expect(a2).toBeLessThanOrEqual(0.55);

    const r0 = switchProgress(0, 1500, 'reloading');
    const r1 = switchProgress(1000, 1500, 'reloading');
    expect(r0).toBeGreaterThanOrEqual(0.55);
    expect(r1).toBeGreaterThan(r0);
    expect(r1).toBeLessThan(0.85);

    const f0 = switchProgress(500, 1500, 'finishing');
    const f1 = switchProgress(20_000, 1500, 'finishing');
    expect(f0).toBeGreaterThanOrEqual(0.72);
    expect(f1).toBeLessThanOrEqual(0.94);
    expect(switchProgress(1000, 1500, 'done')).toBe(1);
  });
});

const idle: BusyInput = {
  typed: false,
  call: false,
  ringing: false,
  playing: false,
  uploading: false,
  verifying: false,
  layers: 0,
  menus: 0,
  detached: false,
  scrolledUp: false,
  sending: 0,
};

test('busy: everything a reload would lose or interrupt', () => {
  expect(busyReasons(idle)).toEqual([]);
  expect(busyReasons({ ...idle, call: true })).toEqual(['a call']);
  expect(busyReasons({ ...idle, ringing: true })).toEqual(['an incoming call']);
  expect(busyReasons({ ...idle, playing: true })).toEqual(['media playing']);
  expect(busyReasons({ ...idle, uploading: true })).toEqual(['an upload in progress']);
  expect(busyReasons({ ...idle, typed: true })).toEqual(['text typed']);
  expect(busyReasons({ ...idle, verifying: true })).toEqual(['a device verification']);
  expect(busyReasons({ ...idle, layers: 1 })).toEqual(['something open']);
  expect(busyReasons({ ...idle, menus: 2 })).toEqual(['something open']);
  expect(busyReasons({ ...idle, detached: true })).toEqual(['an older message on screen']);
  expect(busyReasons({ ...idle, scrolledUp: true })).toEqual(['reading back']);
  expect(busyReasons({ ...idle, sending: 1 })).toEqual(['a message sending']);
  expect(busyReasons({ ...idle, call: true, playing: true, typed: true, layers: 1, sending: 3 })).toHaveLength(5);
});
