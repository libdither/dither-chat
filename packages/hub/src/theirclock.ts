/**
 * What time it is for someone, and when they are usually around (docs/profile.md "Their time"): a zone you set for
 * them, else the zone a profile of theirs states (Zulip, Matrix), else a whole-hour offset guessed from the hours they
 * are around in; and their usual day, by hour, with how sure each hour is. Around is anything they did that the hub
 * logs with a time: writing, reacting, reading, voting, calling, setting a status, coming online or leaving (the last
 * two only while they are logged). Only what the hub holds; the one thing it asks a network is a profile, for a zone,
 * on networks whose profiles carry one.
 */
import type * as P from '@dither-chat/protocol';
import type { Database } from 'bun:sqlite';
import { HOUR, offsetAt, offsetPieces, zoneName, type Zone } from './activitychart.ts';
import { overlapMs, readHubGaps, type Interval } from './downtime.ts';

const MIN = 60_000;
const DAY = 24 * HOUR;
/** How far back their day is read from. */
const DAY_WINDOW = 90;
/** Networks whose profiles say a zone (`PersonAbout.timeZone`): worth asking when none is kept. */
const ZONE_NETWORKS = new Set<P.Network>(['zulip', 'matrix']);
/** A profile asked this recently is not asked again for a zone. */
const ASKED_FRESH = 7 * DAY;
/**
 * An ask that kept no profile (its account not connected yet, as just after a start, or the network erring) is tried
 * again this long after, this many times in all; meanwhile the app is told it is still asking, so it asks again too.
 */
const RETRY_MS = 5_000;
const TRIES = 5;
/** Require support for both the mode itself and its one-hour neighbourhood before showing a guess. */
const SHOW_MODE = 0.25;
const SHOW_SURE = 0.65;
const SHOW_DAYS = 10;

/**
 * A minute with this many presence changes, across everyone, is an account's fresh snapshot after a restart (each
 * person's state heard again at once), not people coming and going: about 6 a minute is usual.
 */
const BURST = 40;

type Row = Record<string, any>;
const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');
const mod = (a: number, n: number) => ((a % n) + n) % n;

/** A zone's IANA name, if this runtime knows it. */
function knownZone(z: unknown): string | null {
  if (typeof z !== 'string' || !z) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return z;
  } catch {
    return null;
  }
}

/** The zone a kept profile of theirs states: its `timeZone`, else a "Time zone" fact (older extractors). */
function statedZone(db: Database, ids: string[]): { zone: string; network: P.Network } | null {
  if (!ids.length) return null;
  const rows = db.query(`SELECT a.data, i.network FROM about a CROSS JOIN identity i ON i.id = a.target_id WHERE a.target_id IN (${marks(ids.length)}) ORDER BY a.fetched_at DESC`).all(...ids) as Row[];
  for (const r of rows) {
    let a: P.PersonAbout;
    try {
      a = JSON.parse(r.data);
    } catch {
      continue;
    }
    const zone = knownZone(a.timeZone) ?? knownZone(a.facts?.find((f) => f.label === 'Time zone')?.value);
    if (zone) return { zone, network: r.network };
  }
  return null;
}

const OFFSETS = Array.from({ length: 24 }, (_, i) => i - 11);
const PHASES = 48;
const DAY_CAP = 6;
const distance = (a: number, b: number) => Math.abs(mod(a - b + 12, 24) - 12);
const bell = (x: number, sd: number) => Math.exp(-0.5 * (x / sd) ** 2) / sd;

/**
 * A quiet interval places the middle of their night in UTC. The same interval could be an early night here or
 * ordinary hours farther east. Give ordinary, early and late schedules separate weight, even with unlimited data.
 * These are modelling assumptions about chat activity. Sleep itself is unobserved.
 */
function scheduleWeight(localMiddle: number): number {
  return 0.8 * bell(distance(localMiddle, 4), 0.9) + 0.1 * bell(distance(localMiddle, 1), 1) + 0.1 * bell(distance(localMiddle, 7), 1);
}

// Each pair is quiet hours and prior weight. Reserve 20% for a flat day and another 20% for someone who only
// posts in a narrow window. Such a window can be very regular without telling us where their night falls.
const FLAT = 0.2;
const DURATIONS = [[4, 0.05], [6, 0.15], [8, 0.3], [10, 0.1], [12, 0.05], [15, 0.05], [18, 0.05], [21, 0.05]];

/** Precompute the same half-hour grid for everyone. At a given UTC phase every offset shares the hourly fit. */
const phases = Array.from({ length: PHASES }, (_, i) => {
  const middle = i / 2;
  const weights = OFFSETS.map((o) => scheduleWeight(middle + o));
  const total = weights.reduce((a, b) => a + b, 0);
  const curves = DURATIONS.map(([hours, prior]) => {
    // Smooth the edges and allow occasional overnight activity. Score each occupied hour relative to a flat
    // day, normalizing each curve so a short night gets no advantage just for having more hours awake.
    const rates = Array.from({ length: 24 }, (_, h) => 0.025 + 0.975 / (1 + Math.exp((hours / 2 - distance(h + 0.5, middle)) / 0.4)));
    const mean = rates.reduce((a, b) => a + b, 0) / 24;
    return { night: hours < 12, logPrior: Math.log(prior / PHASES), logRate: rates.map((x) => Math.log(x / mean)) };
  });
  return { offsets: weights.map((w) => w / total), curves };
});

/**
 * A second clue tied to local time. Does the share of activity between 9 and 5 rise or fall on weekdays?
 * Compare fitting two shares to one pooled share, so simply writing less at weekends doesn't favour a zone.
 * Half an observation per cell smooths empty counts. Penalize the extra parameter (BIC) and give a regular
 * work schedule 1:4 prior odds against no such pattern.
 */
function workdayWeight(week: Float64Array, offset: number): number {
  let weekdayIn = 0.5;
  let weekdayOut = 0.5;
  let weekendIn = 0.5;
  let weekendOut = 0.5;
  for (let i = 0; i < week.length; i++) {
    const local = mod(i + offset, 168);
    const inside = local % 24 >= 9 && local % 24 < 17;
    if (local < 5 * 24) {
      if (inside) weekdayIn += week[i];
      else weekdayOut += week[i];
    } else if (inside) weekendIn += week[i];
    else weekendOut += week[i];
  }
  const logFit = (a: number, b: number) => a * Math.log(a / (a + b)) + b * Math.log(b / (a + b));
  const gain = logFit(weekdayIn, weekdayOut) + logFit(weekendIn, weekendOut) - logFit(weekdayIn + weekendIn, weekdayOut + weekendOut);
  return Math.exp(gain) / (4 * Math.sqrt(weekdayIn + weekdayOut + weekendIn + weekendOut));
}

/**
 * Sum over quiet intervals and schedules before picking the most supported whole-hour offset. `post` is the
 * model's weight for each offset from -11 through +12, `sure` the mass within one hour of the mode. The viewer's
 * offset (`near`, minutes east) is a prior only. Neither it nor a work pattern can turn a flat day into a night.
 */
export function guessOffset(ts: number[], near: number | null): { offset: number; sure: number; days: number; post: number[] } | null {
  if (!ts.length) return null;
  const perDay = new Map<number, Set<number>>();
  let newest = -Infinity;
  for (const t of ts) {
    const d = Math.floor(t / DAY);
    newest = Math.max(newest, d);
    let s = perDay.get(d);
    if (!s) perDay.set(d, (s = new Set()));
    s.add(Math.floor((t - d * DAY) / HOUR));
  }

  // Count a burst just once per UTC hour. Cap a busy day's influence and halve it every four weeks back.
  const counts = new Float64Array(24);
  const week = new Float64Array(168);
  for (const [d, hs] of perDay) {
    const w = 0.5 ** ((newest - d) / 28) * Math.min(1, DAY_CAP / hs.size);
    const weekday = mod(d + 3, 7); // Monday first, epoch Thursday.
    for (const h of hs) {
      counts[h] += w;
      week[weekday * 24 + h] += w;
    }
  }

  let unknown = FLAT;
  const nights = phases.map(({ curves }) => {
    let weight = 0;
    for (const curve of curves) {
      let log = curve.logPrior;
      for (let h = 0; h < 24; h++) log += counts[h] * curve.logRate[h];
      if (curve.night) weight += Math.exp(log);
      else unknown += Math.exp(log);
    }
    return weight;
  });

  // Work hours vary. Bound the strongest workday hint while preserving the relative fits of nearby offsets.
  const work = OFFSETS.map((o) => workdayWeight(week, o));
  const scale = Math.max(1, Math.max(...work) / 40);
  const fit = OFFSETS.map((o, j) => {
    const rhythm = nights.reduce((sum, w, i) => sum + w * phases[i].offsets[j], 0);
    const delta = near === null ? Infinity : Math.abs(o - Math.round(near / 60));
    const prior = delta === 0 ? 6 : delta === 1 ? 2 : 1;
    return rhythm * prior * (1 + work[j] / scale);
  });

  // Spread the unknown part uniformly. Shrink sparse samples by one busy day's worth of observations.
  const evidence = nights.reduce((a, b) => a + b, 0);
  const samples = counts.reduce((a, b) => a + b, 0);
  const known = (evidence / (evidence + unknown)) * (samples / (samples + DAY_CAP));
  const total = fit.reduce((a, b) => a + b, 0);
  const post = fit.map((x) => known * (x / total) + (1 - known) / OFFSETS.length);
  const best = post.indexOf(Math.max(...post));
  // Across the date line the wall clocks are close but the dates differ by a day.
  const sure = post[best] + (post[best - 1] ?? 0) + (post[best + 1] ?? 0);
  return { offset: OFFSETS[best] * 60, sure, days: perDay.size, post };
}

/**
 * When they wrote from `from` on, oldest first: the first and last message of each hour they wrote in, which is all an
 * hour's share and a night's edges need, read from the (author, time) index alone; reading every message of someone
 * who writes a lot took a hundred times as long. System lines they made (a pin, a call) count too: telling those apart
 * would read every row.
 */
function messageTimes(db: Database, ids: string[], from: number): number[] {
  if (!ids.length) return [];
  const rows = db.query(`SELECT MIN(ts) AS a, MAX(ts) AS b FROM message WHERE author_id IN (${marks(ids.length)}) AND ts >= ? GROUP BY ts / ${HOUR}`).all(...ids, from) as Row[];
  return rows.flatMap((r) => (r.a === r.b ? [r.a as number] : [r.a as number, r.b as number])).sort((a, b) => a - b);
}

/** Something else they did, and when. */
type Moment = [kind: Exclude<P.TheirActivity, 'messages'>, at: number];

/** Whether the change log holds presence and statuses now: adversarial features (store.ts logsPresence). */
interface Logged {
  presence: boolean;
  statuses: boolean;
}

/** Tables some modules make only when first used (polls, calls). */
const hasTable = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

const presenceState = (v: string | null): string | null => {
  try {
    return v ? ((JSON.parse(v) as { state?: string }).state ?? null) : null;
  } catch {
    return null;
  }
};
const present = (s: string | null) => s === 'online' || s === 'dnd';

/** The minutes from `from` on in which presence changed for at least BURST people at once. */
function burstMinutes(db: Database, from: number): Set<number> {
  if (!hasTable(db, 'change_log')) return new Set();
  return new Set((db.query(`SELECT at / ${MIN} AS m FROM change_log WHERE field = 'presence' AND at >= ? GROUP BY m HAVING COUNT(*) >= ${BURST}`).all(from) as Row[]).map((r) => r.m as number));
}

/**
 * What else they did from `from` on, for several people at once, by identity and time:
 * reactions (timed by the network, or when the hub heard them), reads and plays of messages,
 * poll votes, calls they started, and while they are logged, statuses they set and coming online (or to do not
 * disturb) or leaving it. Idle to offline is left out: often a laptop's lid or a lost connection, hours after they
 * went. So are presence changes in a burst minute. Every id asked for is in the answer.
 */
function otherMoments(db: Database, ids: string[], from: number, logged: Logged, bursts: () => Set<number>): Map<string, Moment[]> {
  const out = new Map<string, Moment[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const who = `IN (${marks(ids.length)})`;
  const read = (table: string, sql: string, kind: Moment[0]) => {
    if (!hasTable(db, table)) return;
    for (const r of db.query(sql).all(...ids, from) as Row[]) out.get(r.i)?.push([kind, r.at]);
  };
  read('reaction', `SELECT identity_id AS i, at FROM reaction WHERE identity_id ${who} AND at >= ?`, 'reactions');
  read('receipt', `SELECT identity_id AS i, at FROM receipt WHERE identity_id ${who} AND at >= ? AND state IN ('read', 'played')`, 'reads');
  read('poll_vote', `SELECT identity_id AS i, at FROM poll_vote WHERE identity_id ${who} AND at >= ?`, 'votes');
  read('call_log', `SELECT caller_id AS i, started_at AS at FROM call_log WHERE caller_id ${who} AND started_at >= ?`, 'calls');
  if (logged.statuses) read('change_log', `SELECT target_id AS i, at FROM change_log WHERE target_kind = 'identity' AND target_id ${who} AND field = 'status' AND at >= ?`, 'statuses');
  if (logged.presence && hasTable(db, 'change_log')) {
    const rows = db.query(`SELECT target_id AS i, at, new FROM change_log WHERE target_kind = 'identity' AND target_id ${who} AND field = 'presence' AND at >= ? ORDER BY target_id, at, id`).all(...ids, from) as Row[];
    const burst = rows.length ? bursts() : null;
    const hubGaps = rows.length ? readHubGaps(db, Math.max(0, from - 2 * MIN), Number.MAX_SAFE_INTEGER) : [];
    const inReconnect = (at: number) => hubGaps.some((g) => at >= g.from && at <= g.to + 2 * MIN);
    let id = '';
    let was: string | null = null;
    for (const r of rows) {
      if (r.i !== id) (id = r.i), (was = null);
      const s = presenceState(r.new);
      if (s && present(s) !== present(was) && !burst!.has(Math.floor(r.at / MIN)) && !inReconnect(r.at)) out.get(r.i)?.push(['presence', r.at]);
      was = s;
    }
  }
  return out;
}

/** Their messages and the rest together: every time, oldest first, the messages' alone, and how many of each kind. */
interface Around {
  times: number[];
  wrote: number[];
  moments: Moment[];
}
const aroundOf = (wrote: number[], moments: Moment[]): Around => ({ times: [...wrote, ...moments.map((m) => m[1])].sort((a, b) => a - b), wrote, moments });

/** A share of n with its 80% Wilson interval, in whole percent. */
function share(k: number, n: number): [number, number, number] {
  if (!n) return [0, 0, 100];
  const z = 1.2816;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  const pc = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 100);
  return [pc(p), pc(mid - half), pc(mid + half)];
}

/** The middle of values on a clock face (minutes of a day) around `about`, and their spread (1.4826 × MAD), unwrapped there. */
function clockMedian(xs: number[], about: number): { at: number; spread: number } {
  const rel = xs.map((x) => mod(x - about + 720, 1440) - 720).sort((a, b) => a - b);
  const med = (v: number[]) => (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2);
  const m = med(rel);
  const mad = med(rel.map((r) => Math.abs(r - m)).sort((a, b) => a - b));
  const round5 = (x: number) => Math.round(x / 5) * 5;
  return { at: mod(round5(about + m), 1440), spread: Math.max(5, round5(1.4826 * mad)) };
}

/**
 * Their usual day in `zone`, from the times they were around over [now - days, now] (`ts`, oldest first): per hour and
 * per weekday-hour, the share of the days observed that had any of it then, and per hour the share with a message
 * (`wrote`, the messages' times; all of `ts` when not given); and their usual night, from the gaps of 3 to 20 hours
 * that cover the quietest part of their day.
 */
export function usualDay(ts: number[], zone: Zone, now: number, days = DAY_WINDOW, wrote = ts, gaps: readonly Interval[] = []): Omit<P.TheirDayView, 'clock' | 'frame' | 'counts'> {
  const start = now - days * DAY;
  const within = (t: number) => t >= start && t <= now + MIN;
  const times = ts.filter(within);
  const pieces = offsetPieces(zone, start - DAY, now + HOUR);
  const offset = (t: number) => {
    let lo = 0;
    let hi = pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pieces[mid].from <= t) lo = mid;
      else hi = mid - 1;
    }
    return pieces[lo]?.offset ?? 0;
  };
  // Local days as whole numbers; 1970-01-01 (day 0) was a Thursday, weekday 3 counting from Monday.
  const localDay = (t: number) => Math.floor((t + offset(t)) / DAY);
  const weekday = (d: number) => mod(d + 3, 7);
  const today = localDay(now);
  const firstDay = times.length ? localDay(times[0]) : today;
  const observed = Math.max(1, today - Math.max(firstDay, localDay(start)) + 1);
  const weekDays = new Array(7).fill(0) as number[];
  for (let d = today - observed + 1; d <= today; d++) weekDays[weekday(d)]++;

  const localHour = (t: number) => {
    const local = t + offset(t);
    return Math.floor(local / DAY) * 24 + Math.floor(mod(local, DAY) / HOUR);
  };
  const seen = new Set(times.map(localHour));
  const wroteIn = new Set(wrote.filter(within).map(localHour));
  const byWrote = new Array(24).fill(0) as number[];
  for (const k of wroteIn) byWrote[mod(k, 24)]++;
  const byHour = new Array(24).fill(0) as number[];
  const byWeek = new Array(168).fill(0) as number[];
  for (const k of seen) {
    const h = mod(k, 24);
    byHour[h]++;
    byWeek[weekday(Math.floor(k / 24)) * 24 + h]++;
  }
  // Exclude hours largely covered by hub downtime (when no activity was logged in them) from per-hour denominators
  // so outages neither pull activity rates down nor produce overly narrow Wilson intervals.
  const obsByHour = new Array(24).fill(observed) as number[];
  const obsByWeek = Array.from({ length: 168 }, (_, i) => weekDays[Math.floor(i / 24)]);
  if (gaps.length) {
    const firstObsDay = today - observed + 1;
    const missed = new Set<number>();
    for (const g of gaps) {
      const a = Math.max(start, g.from);
      const b = Math.min(now, g.to);
      if (b - a < 0.5 * HOUR) continue;
      for (let t = Math.floor(a / HOUR) * HOUR; t < b; t += HOUR) {
        const ov = Math.min(b, t + HOUR) - Math.max(a, t);
        if (ov < 0.5 * HOUR) continue;
        const k = localHour(t + HOUR / 2);
        const d = Math.floor(k / 24);
        if (d < firstObsDay || d > today || seen.has(k) || missed.has(k)) continue;
        missed.add(k);
        const h = mod(k, 24);
        obsByHour[h] = Math.max(1, obsByHour[h] - 1);
        const wi = weekday(d) * 24 + h;
        obsByWeek[wi] = Math.max(1, obsByWeek[wi] - 1);
      }
    }
  }
  const hours = byHour.map((k, h) => [...share(k, obsByHour[h]), share(byWrote[h], obsByHour[h])[0]] as [number, number, number, number]);
  const week = byWeek.map((k, i) => share(k, obsByWeek[i]));

  const out: Omit<P.TheirDayView, 'clock' | 'frame' | 'counts'> = { days: observed, hours, week, weekDays };
  if (times.length < 2) return out;
  // The quietest six hours of their day; its middle is the night every gap counted has to cover.
  let low = 0;
  let lowSum = Infinity;
  for (let h = 0; h < 24; h++) {
    const s = [0, 1, 2, 3, 4, 5].reduce((n, k) => n + byHour[mod(h + k, 24)], 0);
    if (s < lowSum) (lowSum = s), (low = h);
  }
  const center = (low * 60 + 180) % 1440;
  const from: number[] = [];
  const to: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const a = times[i - 1];
    const b = times[i];
    if (b - a < 3 * HOUR || b - a > 20 * HOUR) continue;
    // Skip quiet stretches substantially overlapped by hub downtime so outages do not distort sleep boundaries.
    if (gaps.length && overlapMs(gaps, a, b) >= 30 * MIN) continue;
    const la = a + offset(a);
    const lb = b + offset(b);
    // The first local `center` at or after the gap's start: is it before the gap's end?
    const c = Math.floor(la / DAY) * DAY + center * MIN;
    if (!((c >= la && c <= lb) || (c + DAY >= la && c + DAY <= lb))) continue;
    from.push(Math.floor(mod(la, DAY) / MIN));
    to.push(Math.floor(mod(lb, DAY) / MIN));
  }
  if (from.length >= 7) {
    const f = clockMedian(from, center);
    const t = clockMedian(to, center);
    out.quiet = { from: f.at, to: t.at, fromSpread: f.spread, toSpread: t.spread, nights: from.length };
  }
  return out;
}

/** An identity's person's identities, or the identity alone, and the id a zone set by hand is kept under; null for an unknown id. */
function identitiesOf(db: Database, ref: string): { ids: string[]; self: boolean; key: string } | null {
  if (ref.startsWith('idn_')) {
    const r = db.query('SELECT i.person_id AS person, p.is_self AS self FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.id = ?').get(ref) as Row | null;
    if (!r) return null;
    const ids = r.person ? (db.query('SELECT id FROM identity WHERE person_id = ?').all(r.person) as Row[]).map((x) => x.id as string) : [ref];
    const own = db.query(`SELECT 1 FROM account WHERE self_identity IN (${marks(ids.length)}) LIMIT 1`).get(...ids);
    return { ids, self: !!r.self || !!own, key: r.person ?? ref };
  }
  const p = db.query('SELECT is_self FROM person WHERE id = ?').get(ref) as Row | null;
  if (!p) return null;
  return { ids: (db.query('SELECT id FROM identity WHERE person_id = ?').all(ref) as Row[]).map((x) => x.id as string), self: !!p.is_self, key: ref };
}

interface ClockDeps {
  db: Database;
  /** Zones set by hand, by person id or identity id (store.ts zonePins). */
  pins?: { get: () => Record<string, string>; set: (m: Record<string, string>) => void };
  /** Ask a network for an identity's profile, which keeps its zone (people.ts). */
  askProfile?: (identityId: string) => Promise<unknown>;
  /** Whether presence and statuses are logged now; both read when not given (the log holds them only while they were). */
  logged?: () => Logged;
  now?: () => number;
}

/** Clocks, kept a while per person: a chat's authors are asked for as it opens, and the answer barely moves. */
export class Clocks {
  private kept = new Map<string, { at: number; clock: P.TheirClock | null; ids: string[] }>();
  private asked = new Set<string>();
  private queue: string[] = [];
  /** Queued or being asked. */
  private pending = new Set<string>();
  /** Asks that kept no profile: how many, and when the last ended. */
  private failed = new Map<string, { n: number; at: number }>();
  private inFlight = 0;
  /** What else the authors of one clocks() call did, read for all of them at once. */
  private pre: Map<string, Moment[]> | null = null;
  private bursts: { at: number; from: number; minutes: Set<number> } | null = null;

  constructor(private d: ClockDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /** Presence bursts, kept a while: reading them goes through every presence change. */
  private burstsFrom(from: number): Set<number> {
    const b = this.bursts;
    if (b && b.from <= from && this.now() - b.at < 30 * MIN) return b.minutes;
    this.bursts = { at: this.now(), from, minutes: burstMinutes(this.d.db, from) };
    return this.bursts.minutes;
  }

  /** When they were around from `from` on: their messages and what else they did. */
  private around(ids: string[], from: number): Around {
    const pre = this.pre;
    const moments = pre && ids.every((id) => pre.has(id)) ? ids.flatMap((id) => pre.get(id)!) : [...this.others(ids, from).values()].flat();
    return aroundOf(messageTimes(this.d.db, ids, from), moments);
  }

  private others(ids: string[], from: number) {
    return otherMoments(this.d.db, ids, from, this.d.logged?.() ?? { presence: true, statuses: true }, () => this.burstsFrom(from));
  }

  /** One author's clock; `asking` when a profile is being asked for a zone. Keyed by the ids' first, so a person is worked out once. */
  clock(ref: string, near: number | null): { clock: P.TheirClock | null; asking: boolean } {
    const who = identitiesOf(this.d.db, ref);
    if (!who || who.self) return { clock: null, asking: false };
    const pinned = knownZone(this.d.pins?.get()[who.key]);
    if (pinned) return { clock: { source: 'pinned', zone: pinned }, asking: false };
    const key = `${who.key}|${near}`;
    const k = this.kept.get(key);
    if (k && this.now() - k.at < 30 * MIN) return { clock: k.clock, asking: false };
    const stated = statedZone(this.d.db, who.ids);
    let clock: P.TheirClock | null = stated ? { source: 'profile', zone: stated.zone, network: stated.network } : null;
    const asking = !stated && this.askForZone(who.ids);
    if (!clock) {
      const { times } = this.around(who.ids, this.now() - DAY_WINDOW * DAY);
      const g = times.length < SHOW_DAYS ? null : guessOffset(times, near);
      if (g && g.days >= SHOW_DAYS && g.sure >= SHOW_SURE && Math.max(...g.post) >= SHOW_MODE) {
        clock = { source: 'rhythm', offset: g.offset, sure: Math.round(g.sure * 100) / 100, days: g.days };
      }
    }
    if (!asking) {
      if (this.kept.size >= 1000) {
        const cutoff = this.now() - 30 * MIN;
        for (const [ck, cv] of this.kept) if (cv.at < cutoff) this.kept.delete(ck);
        if (this.kept.size >= 1000) {
          let drop = 200;
          for (const ck of this.kept.keys()) {
            this.kept.delete(ck);
            if (--drop <= 0) break;
          }
        }
      }
      this.kept.set(key, { at: this.now(), clock, ids: who.ids });
    }
    return { clock, asking };
  }

  /** Several authors at once (GET /api/people/clocks). */
  clocks(refs: string[], near: number | null): P.TheirClocksView {
    // What else they did, for every author to be worked out, in one pass over each table rather than one each.
    const pins = this.d.pins?.get() ?? {};
    const need = refs.flatMap((r) => {
      const who = identitiesOf(this.d.db, r);
      if (!who || who.self || knownZone(pins[who.key])) return [];
      const k = this.kept.get(`${who.key}|${near}`);
      return k && this.now() - k.at < 30 * MIN ? [] : who.ids;
    });
    this.pre = need.length > 1 ? this.others([...new Set(need)], this.now() - DAY_WINDOW * DAY) : null;
    const clocks: Record<string, P.TheirClock | null> = {};
    const asking: string[] = [];
    try {
      for (const r of refs) {
        const c = this.clock(r, near);
        clocks[r] = c.clock;
        if (c.asking) asking.push(r);
      }
    } finally {
      this.pre = null;
    }
    return { clocks, ...(asking.length ? { asking } : {}) };
  }

  /** Their usual day (GET /api/people/:id/day), in their zone when known, else in `yours`. */
  day(ref: string, yours: Zone): P.TheirDayView | null {
    const who = identitiesOf(this.d.db, ref);
    if (!who) return null;
    const now = this.now();
    const near = offsetAt(yours, now) / MIN;
    const { clock } = who.self ? { clock: null } : this.clock(ref, near);
    const zone: Zone = clock ? (clock.source === 'rhythm' ? { offset: clock.offset } : { tz: clock.zone }) : yours;
    const a = this.around(who.ids, now - (DAY_WINDOW + 1) * DAY);
    const start = now - DAY_WINDOW * DAY;
    const gaps = readHubGaps(this.d.db, start, now);
    const day = usualDay(a.times, zone, now, DAY_WINDOW, a.wrote, gaps);
    const counts: P.TheirDayView['counts'] = {};
    const wrote = who.ids.length ? ((this.d.db.query(`SELECT COUNT(*) AS n FROM message WHERE author_id IN (${marks(who.ids.length)}) AND ts >= ?`).get(...who.ids, start) as Row).n as number) : 0;
    if (wrote) counts.messages = wrote;
    for (const [kind, at] of a.moments) if (at >= start) counts[kind] = (counts[kind] ?? 0) + 1;
    return { clock, frame: { theirs: !!clock, zone: zoneName(zone), offsetNow: offsetAt(zone, now) / MIN }, ...day, counts };
  }

  /** Their identities, and when they were around from `from` on (theiranswer.ts). Null for you, or nobody by that id. */
  timesOf(ref: string, from: number): { ids: string[]; times: number[] } | null {
    const who = identitiesOf(this.d.db, ref);
    if (!who || who.self) return null;
    return { ids: who.ids, times: this.around(who.ids, from).times };
  }

  /** Set their zone by hand, or clear it (null). False for an unknown person or zone. */
  pin(ref: string, zone: string | null): boolean {
    const who = identitiesOf(this.d.db, ref);
    if (!who || !this.d.pins || (zone !== null && !knownZone(zone))) return false;
    const m = { ...this.d.pins.get() };
    if (zone) m[who.key] = zone;
    else delete m[who.key];
    this.d.pins.set(m);
    return true;
  }

  /**
   * Ask for a profile of theirs on a network whose profiles say a zone, unless one was kept lately: two at a time, each
   * identity once per hub run, or again (RETRY_MS, TRIES) when an ask kept nothing. Whether one is on its way.
   */
  private askForZone(ids: string[]): boolean {
    const ask = this.d.askProfile;
    if (!ask) return false;
    const nets = this.d.db.query(`SELECT id, network FROM identity WHERE id IN (${marks(ids.length)})`).all(...ids) as Row[];
    let any = false;
    for (const r of nets) {
      if (!ZONE_NETWORKS.has(r.network)) continue;
      if (this.asked.has(r.id)) {
        const f = this.failed.get(r.id);
        if (f && !this.pending.has(r.id) && f.n < TRIES) {
          if (this.now() - f.at >= RETRY_MS) {
            this.queue.push(r.id);
            this.pending.add(r.id);
          }
          any = true;
          continue;
        }
        any ||= this.pending.has(r.id);
        continue;
      }
      const kept = this.d.db.query('SELECT MAX(fetched_at) AS at FROM about WHERE target_id = ?').get(r.id) as Row | null;
      if (kept?.at && this.now() - kept.at < ASKED_FRESH) continue;
      this.asked.add(r.id);
      this.queue.push(r.id);
      this.pending.add(r.id);
      any = true;
    }
    this.pump();
    return any;
  }

  private pump() {
    while (this.inFlight < 2 && this.queue.length) {
      const id = this.queue.shift()!;
      this.inFlight++;
      const from = this.now();
      void this.d.askProfile!(id)
        .catch(() => {})
        .finally(() => {
          this.inFlight--;
          this.pending.delete(id);
          const kept = this.d.db.query('SELECT MAX(fetched_at) AS at FROM about WHERE target_id = ?').get(id) as Row | null;
          if (kept?.at != null && kept.at >= from) this.failed.delete(id);
          else this.failed.set(id, { n: (this.failed.get(id)?.n ?? 0) + 1, at: this.now() });
          for (const [k, v] of this.kept) if (v.ids.includes(id)) this.kept.delete(k);
          this.pump();
        });
    }
  }
}
