import { describe, expect, test } from 'bun:test';
import {
  describeCondition,
  describeRepeat,
  describeStop,
  describeTrigger,
  inTimeWindow,
  nextOccurrence,
  nextOccurrences,
  safeRegex,
  validateScheduleSpec,
  zonedTime,
} from '../src/schedule.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('zonedTime and DST handling', () => {
  test('converts standard and daylight times accurately in America/New_York', () => {
    // Winter (EST = UTC-5): 2026-01-15 09:00 -> 14:00 UTC
    expect(zonedTime(2026, 1, 15, 9, 0, 'America/New_York')).toBe(Date.UTC(2026, 0, 15, 14, 0));
    // Summer (EDT = UTC-4): 2026-07-15 09:00 -> 13:00 UTC
    expect(zonedTime(2026, 7, 15, 9, 0, 'America/New_York')).toBe(Date.UTC(2026, 6, 15, 13, 0));
  });

  test('spring-forward gap (2026-03-08 02:30 America/New_York) resolves forward, never backward', () => {
    // Clocks jump 01:59 EST (06:59Z) -> 03:00 EDT (07:00Z).
    const t = zonedTime(2026, 3, 8, 2, 30, 'America/New_York');
    expect(t).toBeGreaterThanOrEqual(Date.UTC(2026, 2, 8, 7, 0));
    expect(t).toBeLessThanOrEqual(Date.UTC(2026, 2, 8, 8, 0));
  });

  test('fall-back overlap (2026-11-01 01:30 America/New_York) picks the first occurrence (EDT)', () => {
    // 01:30 EDT = 05:30Z, 01:30 EST = 06:30Z.
    expect(zonedTime(2026, 11, 1, 1, 30, 'America/New_York')).toBe(Date.UTC(2026, 10, 1, 5, 30));
  });
});

describe('nextOccurrence and nextOccurrences', () => {
  test('daily stays at 09:00 local across spring-forward DST transition', () => {
    // Saturday 2026-03-07 10:00 EST (15:00Z)
    const start = Date.UTC(2026, 2, 7, 15, 0);
    const list = nextOccurrences({ unit: 'daily', time: '09:00', tz: 'America/New_York' }, start, 3);
    // Sun Mar 8 is EDT (UTC-4) -> 13:00Z; Mon Mar 9 -> 13:00Z; Tue Mar 10 -> 13:00Z
    expect(list).toEqual([
      Date.UTC(2026, 2, 8, 13, 0),
      Date.UTC(2026, 2, 9, 13, 0),
      Date.UTC(2026, 2, 10, 13, 0),
    ]);
  });

  test('weekdays skips Saturday and Sunday', () => {
    // Friday 2026-11-13 09:00 UTC
    const fri9 = Date.UTC(2026, 10, 13, 9, 0);
    const list = nextOccurrences({ unit: 'weekdays', time: '09:00', tz: 'UTC' }, fri9, 3);
    expect(list).toEqual([
      Date.UTC(2026, 10, 16, 9, 0), // Mon
      Date.UTC(2026, 10, 17, 9, 0), // Tue
      Date.UTC(2026, 10, 18, 9, 0), // Wed
    ]);
  });

  test('weekly with multiple days and every=2 skips alternate weeks', () => {
    // Monday 2026-11-02 08:00 UTC (week 1)
    const start = Date.UTC(2026, 10, 2, 8, 0);
    const list = nextOccurrences({ unit: 'weekly', every: 2, days: [1, 3], time: '09:00', tz: 'UTC' }, start, 4, start);
    expect(list).toEqual([
      Date.UTC(2026, 10, 2, 9, 0),  // Mon Nov 2
      Date.UTC(2026, 10, 4, 9, 0),  // Wed Nov 4
      Date.UTC(2026, 10, 16, 9, 0), // Mon Nov 16 (skipped week of Nov 9)
      Date.UTC(2026, 10, 18, 9, 0), // Wed Nov 18
    ]);
  });

  test('monthly on the 31st clamps to month end (Feb 28 / Apr 30) and returns to 31st', () => {
    const start = Date.UTC(2026, 0, 15, 0, 0); // Jan 15 2026 (non-leap year)
    const list = nextOccurrences({ unit: 'monthly', dayOfMonth: 31, time: '10:00', tz: 'UTC' }, start, 4);
    expect(list).toEqual([
      Date.UTC(2026, 0, 31, 10, 0),
      Date.UTC(2026, 1, 28, 10, 0),
      Date.UTC(2026, 2, 31, 10, 0),
      Date.UTC(2026, 3, 30, 10, 0),
    ]);
  });

  test('interval jumps cleanly over missed slots in O(1) without burst firing', () => {
    const anchor = Date.UTC(2026, 10, 1, 9, 0);
    // 10 days + 30 min later, with 1-day interval -> next is day 11 at 09:00
    const next = nextOccurrence({ unit: 'interval', every: DAY }, anchor + 10 * DAY + 30 * MIN, anchor);
    expect(next).toBe(anchor + 11 * DAY);
  });

  test('respects until and maxSends bounds', () => {
    const start = Date.UTC(2026, 10, 1, 8, 0);
    expect(nextOccurrences({ unit: 'daily', time: '09:00', tz: 'UTC', maxSends: 2 }, start, 5).length).toBe(2);
    expect(
      nextOccurrences({ unit: 'daily', time: '09:00', tz: 'UTC', until: Date.UTC(2026, 10, 2, 12, 0) }, start, 5),
    ).toEqual([Date.UTC(2026, 10, 1, 9, 0), Date.UTC(2026, 10, 2, 9, 0)]);
  });
});

describe('inTimeWindow', () => {
  test('daytime and overnight windows with day-of-week filters', () => {
    // Wednesday 2026-11-11
    expect(inTimeWindow(Date.UTC(2026, 10, 11, 10, 0), { start: '09:00', end: '17:00', tz: 'UTC' })).toBe(true);
    expect(inTimeWindow(Date.UTC(2026, 10, 11, 17, 0), { start: '09:00', end: '17:00', tz: 'UTC' })).toBe(false);
    // Overnight 22:00 - 08:00 on Wednesday (dow=3) covers Wed 23:00 and Thu 07:00, not Wed 07:00
    const overnight = { start: '22:00', end: '08:00', tz: 'UTC', days: [3] };
    expect(inTimeWindow(Date.UTC(2026, 10, 11, 23, 0), overnight)).toBe(true);
    expect(inTimeWindow(Date.UTC(2026, 10, 12, 7, 0), overnight)).toBe(true);
    expect(inTimeWindow(Date.UTC(2026, 10, 11, 7, 0), overnight)).toBe(false);
  });
});

describe('safeRegex and validation', () => {
  test('accepts simple regex and rejects nested quantifiers, quantified alternations, backreferences, or syntax errors', () => {
    expect('re' in safeRegex('wifi|password')).toBe(true);
    expect('re' in safeRegex('(\\+1)+')).toBe(true);
    expect('re' in safeRegex('(?:foo|bar)')).toBe(true);
    expect('error' in safeRegex('(a+)+b')).toBe(true);
    expect('error' in safeRegex('((a+))+')).toBe(true);
    expect('error' in safeRegex('(a|a)+')).toBe(true);
    expect('error' in safeRegex('(foo)\\1')).toBe(true);
    expect('error' in safeRegex('[unclosed')).toBe(true);
  });

  test('validateScheduleSpec catches invalid specs and accepts valid ones (and relaxes unchanged deadlines on edit)', () => {
    const now = Date.UTC(2026, 10, 12, 12, 0);
    expect(validateScheduleSpec({ dueAt: now + 10 * MIN }, now)).toBeNull();
    expect(validateScheduleSpec({ trigger: { kind: 'online' }, expiresAt: now + DAY }, now)).toBeNull();
    expect(validateScheduleSpec({ trigger: { kind: 'message', match: 'wifi', cooldownMs: 5 * MIN }, repeat: { unit: 'each' } }, now)).toBeNull();
    expect(validateScheduleSpec({ repeat: { unit: 'weekdays', time: '09:00', tz: 'UTC' } }, now)).toBeNull();
    expect(validateScheduleSpec({ trigger: { kind: 'quiet', quietMs: 1000 } }, now)).toContain('between 1 minute');
    expect(validateScheduleSpec({ repeat: { unit: 'interval', every: 60_000 }, dueAt: now + 10 * MIN }, now)).toContain('between 5 minutes');
    expect(validateScheduleSpec({ trigger: { kind: 'message', match: '(a+)+', matchMode: 'regex' } }, now)).toContain('nested repeats');
    expect(validateScheduleSpec({ trigger: { kind: 'time' }, repeat: { unit: 'each' }, dueAt: now + 10 * MIN }, now)).toContain('time schedule');
    // Unchanged imminent calendar stop or repeat.until is allowed during unrelated body edits
    expect(
      validateScheduleSpec(
        { dueAt: now + 10 * MIN, stopOn: [{ kind: 'calendar', title: 'Standup', when: 'start', at: now + 20_000 }] },
        now,
        { checkCalendarStops: false },
      ),
    ).toBeNull();
  });

  test('plain-English descriptions read cleanly', () => {
    expect(describeRepeat({ unit: 'weekdays', time: '09:00' })).toBe('Weekdays at 09:00');
    expect(describeRepeat({ unit: 'weekly', days: [1, 3, 5], time: '10:30' })).toBe('Every Mon, Wed, Fri at 10:30');
    expect(describeRepeat({ unit: 'monthly', dayOfMonth: 1, time: '09:00' })).toBe('Monthly on the 1st at 09:00');
    expect(describeTrigger({ kind: 'message', match: 'wifi' })).toBe('When a message says “wifi”');
    expect(describeCondition({ kind: 'noReply' })).toBe('if no reply');
    expect(describeStop({ kind: 'keyword', match: 'done' })).toBe('until “done”');
    expect(describeStop({ kind: 'reaction', emoji: '✅' })).toBe('until ✅ reaction');
    expect(describeStop({ kind: 'presence', state: 'offline' })).toBe('until offline');
    expect(describeStop({ kind: 'calendar', title: 'Standup', when: 'start', at: Date.UTC(2026, 10, 13, 9, 0) })).toBe('until Standup starts');
    expect(validateScheduleSpec({ dueAt: Date.UTC(2026, 10, 12, 13, 0), stopOn: [{ kind: 'keyword', match: ' ' }] }, Date.UTC(2026, 10, 12, 12, 0))).toContain('keyword');
    expect(validateScheduleSpec({ dueAt: Date.UTC(2026, 10, 12, 13, 0), stopOn: [{ kind: 'keyword', match: '(a+)+', matchMode: 'regex' }] }, Date.UTC(2026, 10, 12, 12, 0))).toContain('nested repeats');
  });
});
