/**
 * Pure schedule, recurrence, time-window, regex safety and validation helpers for Send later & auto-sends
 * (docs/sending.md). Imported as `@dither-chat/protocol/schedule`, not from the index, so the web's startup chunk
 * does not carry it: only the lazy SendLists chunk and the hub import it.
 */
import {
  SEND_LATER_COOLDOWN_MIN_MS,
  SEND_LATER_MAX_MS,
  SEND_LATER_MAX_SENDS,
  SEND_LATER_MIN_MS,
  SEND_LATER_QUIET_MAX_MS,
  SEND_LATER_QUIET_MIN_MS,
  SEND_LATER_REPEAT_MIN_MS,
  sendLaterProblem,
  type ConditionMiss,
  type ScheduledCondition,
  type ScheduledRepeat,
  type ScheduledStop,
  type ScheduledTrigger,
} from './sending.ts';

const DAY_MS = 24 * 3_600_000;
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (fmtCache.size > 64) fmtCache.clear();
    fmtCache.set(tz, f);
  }
  return f;
}

/** Validated IANA time zone name, or null. */
export function validZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    formatter(tz);
    return tz;
  } catch {
    return null;
  }
}

/** This runtime's local IANA time zone, falling back to UTC. */
export function localZone(): string {
  try {
    return validZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Parse wall-clock "HH:MM" (00:00–23:59), or null. */
export function parseClock(s: unknown): { hour: number; minute: number } | null {
  if (typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

export function formatClock(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

function zonedParts(ms: number, tz: string): ZonedParts {
  const parts = formatter(tz).formatToParts(new Date(ms));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

/** Days in a Gregorian calendar month (month is 1..12). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Convert local wall-clock `(year, month 1..12, day, hour, minute)` in IANA `tz` to UTC ms.
 * - Spring-forward gaps (e.g. 02:30 on DST start) advance to the post-transition time rather than jumping backwards.
 * - Fall-back overlaps (e.g. 01:30 occurring twice) pick the first (earlier) occurrence deterministically.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = (t: number) => {
    const p = zonedParts(t, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - t;
  };
  const g1 = desired - offsetAt(desired);
  const o2 = offsetAt(g1);
  const g2 = desired - o2;
  if (g2 === g1) {
    // Check one hour earlier in case g1 landed on the second pass of a fall-back overlap.
    const earlier = g1 - 3_600_000;
    if (earlier + offsetAt(earlier) === desired) return earlier;
    return g1;
  }
  // Verify whether g2 hits the exact desired wall clock (handles transitions).
  if (g2 + offsetAt(g2) === desired) return g2;
  if (g1 + o2 === desired) return g1;
  // Spring-forward gap: desired wall time does not exist; pick the later (post-transition) instant.
  return Math.max(g1, g2);
}

/** UTC day number (1970-01-01 = 0) for a calendar date. */
const dayNumber = (year: number, month: number, day: number) => Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
const fromDayNumber = (dn: number) => {
  const d = new Date(dn * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), dow: d.getUTCDay() };
};
/** Sunday-based week number (1970-01-01 was Thursday = 4). */
const weekNumber = (dn: number) => Math.floor((dn + 4) / 7);

/**
 * Next occurrence strictly after `afterMs` for a repeating schedule, or null when finished (`until` passed)
 * or event-driven (`unit: 'each'`). `anchorMs` anchors multi-day/week/month intervals and default clock time.
 */
export function nextOccurrence(repeat: ScheduledRepeat, afterMs: number, anchorMs?: number): number | null {
  if (repeat.unit === 'each') return null;
  const until = typeof repeat.until === 'number' && Number.isFinite(repeat.until) ? repeat.until : null;
  const finish = (t: number | null) => (t === null || (until !== null && t > until) ? null : t);

  if (repeat.unit === 'interval') {
    const step = repeat.every ?? 0;
    if (!Number.isFinite(step) || step < SEND_LATER_REPEAT_MIN_MS) return null;
    const base = anchorMs ?? afterMs;
    const t = base > afterMs ? base : base + (Math.floor((afterMs - base) / step) + 1) * step;
    return finish(t);
  }

  const tz = validZone(repeat.tz) ?? localZone();
  const anchor = zonedParts(anchorMs ?? afterMs, tz);
  const clock = parseClock(repeat.time) ?? { hour: anchor.hour, minute: anchor.minute };
  const after = zonedParts(afterMs, tz);
  const afterDn = dayNumber(after.year, after.month, after.day);
  const anchorDn = dayNumber(anchor.year, anchor.month, anchor.day);

  if (repeat.unit === 'daily') {
    const every = Math.max(1, Math.floor(repeat.every ?? 1));
    let k = every === 1 ? Math.max(0, afterDn - anchorDn) : Math.max(0, Math.floor((afterDn - anchorDn) / every));
    for (let i = 0; i < 400; i++, k++) {
      const c = fromDayNumber(anchorDn + k * every);
      const t = zonedTime(c.year, c.month, c.day, clock.hour, clock.minute, tz);
      if (t > afterMs) return finish(t);
    }
    return null;
  }

  if (repeat.unit === 'weekdays' || repeat.unit === 'weekly') {
    const every = repeat.unit === 'weekdays' ? 1 : Math.max(1, Math.floor(repeat.every ?? 1));
    const days =
      repeat.unit === 'weekdays'
        ? [1, 2, 3, 4, 5]
        : [...new Set((repeat.days?.length ? repeat.days : [anchor.dow]).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
    if (!days.length) return null;
    const daySet = new Set(days);
    const anchorWk = weekNumber(anchorDn);
    // Start scanning from max(afterDn, anchorDn) (or afterDn if anchor is in the past).
    const startDn = afterDn;
    const maxScan = 400 + every * 7;
    for (let offset = 0; offset <= maxScan; offset++) {
      const dn = startDn + offset;
      const c = fromDayNumber(dn);
      if (!daySet.has(c.dow)) continue;
      if (every > 1) {
        const wdiff = weekNumber(dn) - anchorWk;
        if (((wdiff % every) + every) % every !== 0) continue;
      }
      const t = zonedTime(c.year, c.month, c.day, clock.hour, clock.minute, tz);
      if (t > afterMs) return finish(t);
    }
    return null;
  }

  if (repeat.unit === 'monthly') {
    const every = Math.max(1, Math.floor(repeat.every ?? 1));
    const dom = Math.min(31, Math.max(1, Math.floor(repeat.dayOfMonth ?? anchor.day)));
    const anchorTotal = anchor.year * 12 + (anchor.month - 1);
    const afterTotal = after.year * 12 + (after.month - 1);
    let k = Math.max(0, Math.floor((afterTotal - anchorTotal) / every));
    for (let i = 0; i < 60; i++, k++) {
      const total = anchorTotal + k * every;
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      const d = Math.min(dom, daysInMonth(y, m));
      const t = zonedTime(y, m, d, clock.hour, clock.minute, tz);
      if (t > afterMs) return finish(t);
    }
    return null;
  }

  return null;
}

/** Up to `count` upcoming occurrences strictly after `startAfterMs`, respecting `maxSends` and `until`. */
export function nextOccurrences(repeat: ScheduledRepeat, startAfterMs: number, count: number, anchorMs?: number): number[] {
  const cap = repeat.maxSends ? Math.min(count, repeat.maxSends) : count;
  const out: number[] = [];
  let cursor = startAfterMs;
  for (let i = 0; i < cap; i++) {
    const next = nextOccurrence(repeat, cursor, anchorMs ?? startAfterMs);
    if (next === null) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/**
 * Whether `ms` falls inside local wall-clock window `[start, end)` in `tz`.
 * Supports overnight windows (e.g. `22:00`–`08:00`): after midnight, optional `days` checks the previous day.
 */
export function inTimeWindow(ms: number, w: { start: string; end: string; tz?: string; days?: number[] }): boolean {
  const s = parseClock(w.start);
  const e = parseClock(w.end);
  if (!s || !e) return false;
  const tz = validZone(w.tz) ?? localZone();
  const p = zonedParts(ms, tz);
  const cur = p.hour * 60 + p.minute;
  const startMin = s.hour * 60 + s.minute;
  const endMin = e.hour * 60 + e.minute;
  const days = w.days?.length ? new Set(w.days) : null;
  if (startMin === endMin) return !days || days.has(p.dow);
  if (startMin < endMin) {
    if (days && !days.has(p.dow)) return false;
    return cur >= startMin && cur < endMin;
  }
  // Overnight window (e.g. 22:00–08:00): [startMin, 1440) on day D, or [0, endMin) belonging to day D-1.
  if (cur >= startMin) return !days || days.has(p.dow);
  if (cur < endMin) return !days || days.has((p.dow + 6) % 7);
  return false;
}

/**
 * Validate and compile a user-supplied regex pattern safely: max 200 chars, rejects catastrophic
 * backtracking constructs (nested quantifiers at any group depth, quantified alternations, and
 * backreferences) while properly respecting escapes and character classes. Case-insensitive by default.
 */
export function safeRegex(pattern: string): { re: RegExp } | { error: string } {
  if (pattern.length === 0) return { error: 'Enter a pattern to match' };
  if (pattern.length > 200) return { error: 'Pattern is too long (at most 200 characters)' };

  const stack: { hasQuant: boolean; hasAlt: boolean }[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inClass && next && ((next >= '1' && next <= '9') || next === 'k')) {
        return { error: 'Backreferences are not allowed in match patterns' };
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuant: false, hasAlt: false });
      continue;
    }
    if (ch === '|') {
      if (stack.length) stack[stack.length - 1].hasAlt = true;
      continue;
    }
    if (ch === ')') {
      const top = stack.pop();
      if (!top) continue;
      // Check if this closing group is immediately followed by a quantifier (+, *, {).
      let j = i + 1;
      while (j < pattern.length && pattern[j] === ' ') j++;
      const next = pattern[j];
      const followedByQuant = next === '+' || next === '*' || next === '{';
      if (followedByQuant && (top.hasQuant || top.hasAlt)) {
        return { error: 'That pattern has nested repeats and could be too slow: simplify it' };
      }
      if (stack.length) {
        if (top.hasQuant || followedByQuant) stack[stack.length - 1].hasQuant = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      // Ignore lazy modifier `?` on a quantifier or `(?:` / `(?=` group opener.
      if (ch === '?' && i > 0 && pattern[i - 1] === '(') continue;
      if (stack.length) stack[stack.length - 1].hasQuant = true;
    }
  }

  try {
    return { re: new RegExp(pattern, 'i') };
  } catch (e) {
    return { error: `Invalid regular expression: ${(e as Error).message}` };
  }
}

/** Default behavior when a condition is not met: 'stop' for reply/self checks, 'defer' for online/quiet/window. */
export function defaultOnMiss(conditions: readonly ScheduledCondition[] | undefined): ConditionMiss {
  if (conditions?.some((c) => c.kind === 'noReply' || c.kind === 'noSelfMessage')) return 'stop';
  return 'defer';
}

export interface ScheduleSpecInput {
  trigger?: ScheduledTrigger;
  repeat?: ScheduledRepeat | null;
  conditions?: ScheduledCondition[];
  stopOn?: ScheduledStop[];
  onMiss?: ConditionMiss | null;
  dueAt?: number;
  expiresAt?: number | null;
}

export interface ValidateScheduleOptions {
  /** Enforce that `repeat.until` is still >60s ahead (default true; false when editing unrelated fields). */
  checkEndDates?: boolean;
  /** Enforce that `stopOn` calendar deadlines are >60s ahead (default true; false when editing unrelated fields). */
  checkCalendarStops?: boolean;
  /** Enforce that `expiresAt` is >60s ahead (default true; false when editing unrelated fields). */
  checkExpiry?: boolean;
}

/** Validate a schedule / repeat / trigger / conditions spec. Returns a human error sentence, or null if valid. */
export function validateScheduleSpec(spec: ScheduleSpecInput, now = Date.now(), opts: ValidateScheduleOptions = {}): string | null {
  const checkEndDates = opts.checkEndDates ?? true;
  const checkCalendarStops = opts.checkCalendarStops ?? true;
  const checkExpiry = opts.checkExpiry ?? true;
  const trigger: ScheduledTrigger = spec.trigger ?? { kind: 'time' };

  // Validate trigger
  if (trigger.kind === 'time') {
    // dueAt validated below unless a calendar repeat computes it
  } else if (trigger.kind === 'online') {
    // valid as-is
  } else if (trigger.kind === 'quiet') {
    if (typeof trigger.quietMs !== 'number' || !Number.isFinite(trigger.quietMs) || trigger.quietMs < SEND_LATER_QUIET_MIN_MS || trigger.quietMs > SEND_LATER_QUIET_MAX_MS) {
      return 'Pick a quiet duration between 1 minute and 7 days';
    }
  } else if (trigger.kind === 'message') {
    if (trigger.match !== undefined && trigger.match !== '') {
      if (typeof trigger.match !== 'string' || trigger.match.length > 200) return 'Match text is too long (at most 200 characters)';
      if (trigger.matchMode === 'regex') {
        const r = safeRegex(trigger.match);
        if ('error' in r) return r.error;
      }
    }
    if (trigger.cooldownMs !== undefined) {
      if (typeof trigger.cooldownMs !== 'number' || !Number.isFinite(trigger.cooldownMs) || trigger.cooldownMs < SEND_LATER_COOLDOWN_MIN_MS || trigger.cooldownMs > SEND_LATER_MAX_MS) {
        return 'Cooldown must be at least 1 minute';
      }
    }
  } else {
    return 'Unknown trigger kind';
  }

  // Validate repeat
  const repeat = spec.repeat ?? null;
  if (repeat) {
    if (repeat.unit === 'each') {
      if (trigger.kind === 'time') return 'Use a time schedule (daily, weekly, monthly, or interval) for timed repeats';
    } else {
      if (trigger.kind !== 'time') return 'Event triggers repeat with "each" rather than a calendar schedule';
      if (repeat.unit === 'interval') {
        if (typeof repeat.every !== 'number' || !Number.isFinite(repeat.every) || repeat.every < SEND_LATER_REPEAT_MIN_MS || repeat.every > SEND_LATER_MAX_MS) {
          return 'Repeat interval must be between 5 minutes and a year';
        }
      } else if (repeat.unit === 'daily' || repeat.unit === 'weekdays' || repeat.unit === 'weekly' || repeat.unit === 'monthly') {
        if (repeat.tz !== undefined && !validZone(repeat.tz)) return 'Unknown time zone';
        if (repeat.time !== undefined && !parseClock(repeat.time)) return 'Pick a valid time of day (HH:MM)';
        if (repeat.every !== undefined) {
          const maxEvery = repeat.unit === 'daily' ? 365 : repeat.unit === 'weekly' ? 52 : 12;
          if (!Number.isInteger(repeat.every) || repeat.every < 1 || repeat.every > maxEvery) return `Repeat count must be between 1 and ${maxEvery}`;
        }
        if (repeat.unit === 'weekly' && repeat.days !== undefined) {
          if (!Array.isArray(repeat.days) || !repeat.days.length || repeat.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
            return 'Pick at least one day of the week';
          }
        }
        if (repeat.unit === 'monthly' && repeat.dayOfMonth !== undefined) {
          if (!Number.isInteger(repeat.dayOfMonth) || repeat.dayOfMonth < 1 || repeat.dayOfMonth > 31) {
            return 'Pick a day of the month from 1 to 31';
          }
        }
      } else {
        return 'Unknown repeat cadence';
      }
    }
    if (repeat.maxSends !== undefined) {
      if (!Number.isInteger(repeat.maxSends) || repeat.maxSends < 1 || repeat.maxSends > SEND_LATER_MAX_SENDS) {
        return `Stop-after count must be between 1 and ${SEND_LATER_MAX_SENDS}`;
      }
    }
    if (repeat.until !== undefined) {
      if (typeof repeat.until !== 'number' || !Number.isFinite(repeat.until) || (checkEndDates && repeat.until <= now + SEND_LATER_MIN_MS)) {
        return 'End date must be in the future';
      }
    }
  }

  // Validate dueAt
  if (trigger.kind === 'time') {
    if (spec.dueAt !== undefined) {
      const p = sendLaterProblem(spec.dueAt, now);
      if (p) return p;
    } else if (!repeat || repeat.unit === 'each') {
      return 'Pick a time';
    } else if (nextOccurrence(repeat, now) === null) {
      return 'No upcoming time fits that repeat schedule';
    }
  } else if (spec.dueAt !== undefined) {
    if (typeof spec.dueAt !== 'number' || !Number.isFinite(spec.dueAt)) return 'Pick a valid start time';
    if (spec.dueAt > now + SEND_LATER_MAX_MS) return 'Pick a start time within a year';
  }

  // Validate expiresAt
  if (spec.expiresAt !== undefined && spec.expiresAt !== null) {
    if (typeof spec.expiresAt !== 'number' || !Number.isFinite(spec.expiresAt)) return 'Pick a valid expiry time';
    if (checkExpiry && spec.expiresAt <= now + SEND_LATER_MIN_MS) return 'Expiry time must be at least a minute from now';
    if (spec.expiresAt > now + SEND_LATER_MAX_MS) return 'Expiry time must be within a year';
    if (spec.dueAt !== undefined && spec.expiresAt <= spec.dueAt) return 'Expiry time must be after the start time';
  }

  // Validate conditions
  const conditions = spec.conditions ?? [];
  if (conditions.length > 6) return 'Too many conditions (at most 6)';
  for (const c of conditions) {
    if (c.kind === 'noReply' || c.kind === 'noSelfMessage' || c.kind === 'online') continue;
    if (c.kind === 'quiet') {
      if (typeof c.quietMs !== 'number' || !Number.isFinite(c.quietMs) || c.quietMs < SEND_LATER_QUIET_MIN_MS || c.quietMs > SEND_LATER_QUIET_MAX_MS) {
        return 'Pick a quiet duration between 1 minute and 7 days';
      }
      continue;
    }
    if (c.kind === 'window') {
      if (!parseClock(c.start) || !parseClock(c.end)) return 'Pick valid window start and end times (HH:MM)';
      if (c.tz !== undefined && !validZone(c.tz)) return 'Unknown time zone';
      if (c.days !== undefined && (!Array.isArray(c.days) || !c.days.length || c.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) {
        return 'Pick valid days of the week for the active window';
      }
      continue;
    }
    return 'Unknown condition';
  }

  // Validate custom stopOn endings
  const stops = spec.stopOn ?? [];
  if (stops.length > 8) return 'Too many stop conditions (at most 8)';
  for (const s of stops) {
    if (s.kind === 'reply' || s.kind === 'selfMessage') continue;
    if (s.kind === 'keyword') {
      if (typeof s.match !== 'string' || !s.match.trim()) return 'Enter a keyword to stop on';
      if (s.match.length > 200) return 'Stop keyword is too long (at most 200 characters)';
      if (s.matchMode === 'regex') {
        const r = safeRegex(s.match);
        if ('error' in r) return r.error;
      }
      if (s.who !== undefined && s.who !== 'others' && s.who !== 'any' && s.who !== 'self') return 'Unknown stop sender filter';
      continue;
    }
    if (s.kind === 'reaction') {
      if (s.emoji !== undefined && (typeof s.emoji !== 'string' || s.emoji.length > 64)) return 'Pick a valid emoji to stop on';
      if (s.on !== undefined && s.on !== 'lastSent' && s.on !== 'any') return 'Unknown reaction target';
      if (s.who !== undefined && s.who !== 'others' && s.who !== 'any' && s.who !== 'self') return 'Unknown reaction sender filter';
      continue;
    }
    if (s.kind === 'presence') {
      if (s.state !== 'online' && s.state !== 'offline') return 'Pick online or offline for presence ending';
      continue;
    }
    if (s.kind === 'calendar') {
      if (s.when !== 'start' && s.when !== 'end') return 'Pick event start or end';
      if (typeof s.at !== 'number' || !Number.isFinite(s.at) || (checkCalendarStops && s.at <= now + SEND_LATER_MIN_MS)) return 'Calendar ending must be in the future';
      if (s.at > now + SEND_LATER_MAX_MS) return 'Calendar ending must be within a year';
      continue;
    }
    return 'Unknown stop condition';
  }

  if (spec.onMiss !== undefined && spec.onMiss !== null && spec.onMiss !== 'skip' && spec.onMiss !== 'stop' && spec.onMiss !== 'defer') {
    return 'Unknown condition fallback';
  }
  return null;
}

// ------------------------------------------------------------------ plain-English descriptions

/** Short duration in words: "15 min", "2 hours", "3 days". */
export function durationWords(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  if (m % 60 === 0 && m < 48 * 60) {
    const h = m / 60;
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  if (m % (24 * 60) === 0) {
    const d = m / (24 * 60);
    return `${d} day${d === 1 ? '' : 's'}`;
  }
  const h = Math.round(m / 60);
  return h < 36 ? `${h} hours` : `${Math.round(h / 24)} days`;
}

export function describeRepeat(r: ScheduledRepeat): string {
  const at = r.time ? ` at ${r.time}` : '';
  const n = r.every && r.every > 1 ? r.every : 1;
  switch (r.unit) {
    case 'daily':
      return n === 1 ? `Every day${at}` : `Every ${n} days${at}`;
    case 'weekdays':
      return `Weekdays${at}`;
    case 'weekly': {
      const days = r.days?.length ? r.days.map((d) => DAY_NAMES[d]).join(', ') : '';
      const prefix = n === 1 ? 'Every' : `Every ${n} weeks on`;
      return `${prefix}${days ? ` ${days}` : ' week'}${at}`;
    }
    case 'monthly': {
      const dom = r.dayOfMonth ?? 1;
      const ord = dom === 1 || dom === 21 || dom === 31 ? 'st' : dom === 2 || dom === 22 ? 'nd' : dom === 3 || dom === 23 ? 'rd' : 'th';
      return n === 1 ? `Monthly on the ${dom}${ord}${at}` : `Every ${n} months on the ${dom}${ord}${at}`;
    }
    case 'interval':
      return `Every ${durationWords(r.every ?? SEND_LATER_REPEAT_MIN_MS)}`;
    case 'each':
      return 'Repeating';
  }
}

export function describeTrigger(t: ScheduledTrigger): string {
  switch (t.kind) {
    case 'time':
      return 'Scheduled';
    case 'online':
      return 'When online';
    case 'quiet':
      return `After ${durationWords(t.quietMs)} quiet`;
    case 'message':
      if (t.match) return t.matchMode === 'regex' ? `When a message matches /${t.match}/` : `When a message says “${t.match}”`;
      return 'When someone messages here';
  }
}

export function describeCondition(c: ScheduledCondition): string {
  switch (c.kind) {
    case 'noReply':
      return 'if no reply';
    case 'noSelfMessage':
      return 'if you haven’t messaged';
    case 'quiet':
      return `if quiet ${durationWords(c.quietMs)}`;
    case 'online':
      return 'if online';
    case 'window':
      return `between ${c.start}–${c.end}`;
  }
}

export function describeStop(s: ScheduledStop): string {
  switch (s.kind) {
    case 'reply':
      return 'until reply';
    case 'selfMessage':
      return 'until you message';
    case 'keyword':
      return s.matchMode === 'regex' ? `until /${s.match}/` : `until “${s.match}”`;
    case 'reaction':
      return s.emoji ? `until ${s.emoji} reaction` : 'until reaction';
    case 'presence':
      return s.state === 'online' ? 'until online' : 'until offline';
    case 'calendar':
      return s.title ? `until ${s.title} ${s.when === 'end' ? 'ends' : 'starts'}` : `until event ${s.when === 'end' ? 'ends' : 'starts'}`;
  }
}
