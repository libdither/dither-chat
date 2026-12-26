/**
 * What time it is for someone (docs/profile.md "Their time"): their clock from the hub (a zone set by hand, a zone a
 * profile states, or an offset guessed from when they are around), asked for a chat's authors in one request as their
 * messages are drawn, and kept a few hours; and their time at a moment, to show beside yours.
 */
import { callEndpoint } from './api.ts';
import { http } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { batch, signal, type Signal } from '@preact/signals';
import { zoneOffset } from './format.ts';

const KEEP_MS = 3 * 3_600_000;
/** How long after a hub says it is asking a profile for a zone to ask the hub again. */
const ASKING_AGAIN_MS = 8_000;

const MAX_CLOCK_CACHE = 2000;
const kept = new Map<string, { clock: P.TheirClock | null; at: number }>();
const wanted = new Set<string>();
const inFlight = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let askTimer: ReturnType<typeof setTimeout> | null = null;
const askQueue = new Set<string>();

/**
 * Each author's change signal, bumped only when their clock changes (comes in, or comes in different): what shows
 * one reads its author's, so an answer redraws only the times whose clock moved, not every message's (an answer
 * that changes nothing, as most asks-again do, redraws none).
 */
const revs = new Map<string, Signal<number>>();
export function clockRev(identityId: string): Signal<number> {
  let s = revs.get(identityId);
  if (!s) {
    if (revs.size >= MAX_CLOCK_CACHE) revs.delete(revs.keys().next().value!);
    revs.set(identityId, (s = signal(0)));
  }
  return s;
}
const bump = (ids: string[]) => batch(() => ids.forEach((id) => revs.get(id) && revs.get(id)!.value++));

/** This device's zone, as the hub is told it. */
export const myZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** An author's clock: undefined until the hub has said (it is asked for here), null when none is known. */
export function clockOf(identityId: string): P.TheirClock | null | undefined {
  const k = kept.get(identityId);
  if ((!k || Date.now() - k.at > KEEP_MS) && !inFlight.has(identityId)) want(identityId);
  return k?.clock;
}

function want(id: string) {
  wanted.add(id);
  timer ??= setTimeout(flush, 40);
}

async function flush() {
  timer = null;
  const ids = [...wanted].slice(0, 100);
  for (const id of ids) {
    wanted.delete(id);
    inFlight.add(id);
  }
  if (wanted.size) timer = setTimeout(flush, 40);
  try {
    const v = await callEndpoint(http.clocks, { query: { ids: ids.join(','), tz: myZone() } });
    const now = Date.now();
    const moved: string[] = [];
    for (const id of ids) {
      const clock = v.clocks[id] ?? null;
      if (JSON.stringify(kept.get(id)?.clock ?? null) !== JSON.stringify(clock)) moved.push(id);
      if (kept.has(id)) kept.delete(id);
      else if (kept.size >= MAX_CLOCK_CACHE) kept.delete(kept.keys().next().value!);
      kept.set(id, { clock, at: now });
    }
    // A profile is being asked for a zone: coalesce retry into one timer.
    if (v.asking?.length) {
      for (const id of v.asking) askQueue.add(id);
      askTimer ??= setTimeout(() => {
        askTimer = null;
        const retry = [...askQueue];
        askQueue.clear();
        retry.forEach(want);
      }, ASKING_AGAIN_MS);
    }
    bump(moved);
  } catch {
    // Asked again the next time one is drawn.
  } finally {
    for (const id of ids) inFlight.delete(id);
  }
}

/**
 * Their clock changed here (a zone set by hand): ask for it again now. The old one shows until the answer comes, so
 * their times are not taken away and drawn again in between (an open card is placed beside one of them, TheirDay.tsx).
 */
export function forgetClock(identityId: string) {
  const k = kept.get(identityId);
  if (k) k.at = 0;
  want(identityId);
}

/** Their offset from UTC at a moment, in minutes east; null for a zone this browser does not know. */
export function clockOffset(c: P.TheirClock, ts: number): number | null {
  return c.source === 'rhythm' ? c.offset : zoneOffset(c.zone, ts);
}

/** Your own offset from UTC at a moment, in minutes east. */
export const myOffset = (ts: number) => -new Date(ts).getTimezoneOffset();

let clockFmt: Intl.DateTimeFormat | undefined;
let weekdayFmt: Intl.DateTimeFormat | undefined;
let fullFmt: Intl.DateTimeFormat | undefined;
const MERIDIEM = /[\s\u202f]+(AM|PM)$/i;
const dayNum = (ts: number, offset: number) => Math.floor((ts + offset * 60_000) / 86_400_000);
const shortDay = (ts: number, offset: number) => (weekdayFmt ??= new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' })).format(ts + offset * 60_000);

/** A wall-clock time at `offset` minutes east of UTC: "3:41 AM", with the weekday when `withDay`. */
export function wallClock(ts: number, offset: number, withDay = false): string {
  const at = ts + offset * 60_000;
  const t = (clockFmt ??= new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' })).format(at);
  return withDay ? `${shortDay(ts, offset)} ${t}` : t;
}

/** A compact wall-clock range across a credible interval [low, high] minutes east of UTC: "1:10–3:10 PM", "11:10 PM–Sat 1:10 AM". */
export function wallRange(ts: number, low: number, high: number, mine: number): string {
  const dMine = dayNum(ts, mine);
  const dLo = dayNum(ts, low);
  if (low >= high) return wallClock(ts, low, dLo !== dMine);
  const dHi = dayNum(ts, high);
  const loRaw = wallClock(ts, low, false);
  const hiRaw = wallClock(ts, high, false);
  const mLo = MERIDIEM.exec(loRaw);
  const mHi = MERIDIEM.exec(hiRaw);
  const sameHalf = !!mLo && !!mHi && mLo[1].toUpperCase() === mHi[1].toUpperCase() && dLo === dHi;
  const loPart = `${dLo !== dMine ? `${shortDay(ts, low)} ` : ''}${sameHalf ? loRaw.slice(0, mLo!.index) : loRaw}`;
  const hiPart = `${dHi !== dMine && dHi !== dLo ? `${shortDay(ts, high)} ` : ''}${hiRaw}`;
  return `${loPart}–${hiPart}`;
}

/** "Saturday, November 28, 2026 at 10:58 PM" at a UTC offset in minutes, as format.ts fullTime writes yours. */
export function fullWallClock(ts: number, offset: number): string {
  return (fullFmt ??= new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })).format(ts + offset * 60_000);
}

/**
 * Their time at a moment, for beside yours: null when it is the same as yours, or when a guess's credible interval
 * includes yours (or sits within two hours without feedback). Guessed clocks show their credible interval by default.
 */
export function theirTimeAt(
  c: P.TheirClock,
  ts: number,
): { text: string; guessed: boolean; night: boolean; offset: number; low?: number; high?: number; feedback?: P.ClockFeedback } | null {
  const theirs = clockOffset(c, ts);
  const mine = myOffset(ts);
  if (theirs === null || theirs === mine) return null;
  const guessed = c.source === 'rhythm';
  const low = guessed ? (c.low ?? theirs) : theirs;
  const high = guessed ? (c.high ?? theirs) : theirs;
  // Never print an overly wide (>4h) interval on timeline messages; if feedback is pending, TheirTime turns your time orange.
  if (guessed && high - low > 240) return null;
  if (guessed && !c.feedback && ((mine >= low && mine <= high) || Math.abs(theirs - mine) < 120)) return null;
  const hour = Math.floor((((ts + theirs * 60_000) % 86_400_000) + 86_400_000) % 86_400_000 / 3_600_000);
  const text = guessed ? wallRange(ts, low, high, mine) : wallClock(ts, theirs, dayNum(ts, theirs) !== dayNum(ts, mine));
  return {
    text,
    guessed,
    night: hour >= 22 || hour < 7,
    offset: theirs,
    ...(guessed ? { low, high } : {}),
    ...(c.feedback ? { feedback: c.feedback } : {}),
  };
}
