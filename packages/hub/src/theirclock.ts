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
/** How far back message timestamps are read for DST transition checks (cheap index-only scan). */
const DST_WINDOW = 240;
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
/** Minimum active days, night-identifiability, and maximum credible-interval span to show a guessed clock. */
const SHOW_DAYS = 10;
const SHOW_KNOWN = 0.55;
const SHOW_MAX_SPAN = 240; // minutes (up to 4h wide credible interval)
const CREDIBLE_MASS = 0.75;
/** Minimum shift evidence (log Bayes factor with 1:50 prior odds → ~85% posterior) and minimum hours moved. */
const SHIFT_PRIOR_LOG_ODDS = Math.log(1 / 50);
const SHIFT_MIN_PROB = 0.85;
const TRAVEL_SNOOZE_MS = 14 * DAY;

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
const signedDiff = (a: number, b: number) => mod(a - b + 12, 24) - 12;
const distance = (a: number, b: number) => Math.abs(signedDiff(a, b));
const bell = (x: number, sd: number) => Math.exp(-0.5 * (x / sd) ** 2) / sd;
const round5 = (x: number) => Math.round(x / 5) * 5;
const offsetIndex = (offsetMin: number) => Math.max(0, Math.min(23, Math.round(offsetMin / 60) + 11));
/** Wrap an hour offset into [-11, +12]. */
const wrapOffsetHour = (h: number) => {
  const w = mod(Math.round(h) + 11, 24) - 11;
  return w;
};

/**
 * Geographic background rates per whole-hour UTC offset (-11..+12): major inhabited zones stay close (0.90..1.10)
 * so adjacent real zones aren't pulled off by an hour on a normal day, smaller inhabited zones (Hawaii, Alaska,
 * Australia/NZ) get 0.60..0.85, and sparsely inhabited ocean bands (-11, -2, -1) get 0.25 so early/late
 * schedules don't default into the mid-Atlantic or mid-Pacific on an identifiability tie.
 */
const GEO_RAW = [
  0.25, 0.60, 0.60, 1.00, 0.92, 1.05, 1.08, 0.95, 1.00, 0.25, 0.28, 1.02,
  1.10, 1.06, 1.04, 0.92, 1.06, 1.06, 1.02, 1.10, 1.04, 0.88, 0.82, 0.75,
];
const POP_PRIOR = (() => {
  const sum = GEO_RAW.reduce((a, b) => a + b, 0);
  return GEO_RAW.map((x) => x / sum);
})();

/**
 * Explicit chronotype mixture: ordinary, early, and late schedules in local time.
 * Sleep itself is unobserved; keeping the joint (offset, schedule) posterior preserves both sources of uncertainty.
 */
const SCHEDULES: readonly { name: P.ClockHypothesis['schedule']; center: number; sd: number; prior: number }[] = [
  { name: 'early', center: 1, sd: 1.0, prior: 0.10 },
  { name: 'typical', center: 4, sd: 0.9, prior: 0.80 },
  { name: 'late', center: 7, sd: 1.0, prior: 0.10 },
];

// Each pair is quiet hours and prior weight. Reserve 20% for a flat day and another 20% for someone who only
// posts in a narrow window. Such a window can be very regular without telling us where their night falls.
const FLAT = 0.2;
const LOG_FLAT = Math.log(FLAT);
const DURATIONS: readonly [number, number][] = [[4, 0.05], [6, 0.15], [8, 0.3], [10, 0.1], [12, 0.05], [15, 0.05], [18, 0.05], [21, 0.05]];
/** Total prior mass assigned to night curves (hours < 12), used to normalize conditional night marginals. */
const LOG_NIGHT_PRIOR = Math.log(DURATIONS.reduce((s, [h, p]) => (h < 12 ? s + p : s), 0));

/** Precompute the half-hour curve grid. Night curves use log(prior) because P(phase | offset, schedule) sums to 1. */
const phases = Array.from({ length: PHASES }, (_, i) => {
  const middle = i / 2;
  const curves = DURATIONS.map(([hours, prior]) => {
    const rates = Array.from({ length: 24 }, (_, h) => 0.025 + 0.975 / (1 + Math.exp((hours / 2 - distance(h + 0.5, middle)) / 0.4)));
    const mean = rates.reduce((a, b) => a + b, 0) / 24;
    return {
      night: hours < 12,
      logPrior: Math.log(hours < 12 ? prior : prior / PHASES),
      logRate: rates.map((x) => Math.log(x / mean)),
    };
  });
  return { middle, curves };
});

/** Precompute P(phase i | offset j, schedule s), normalized over i = 0..47 for each (j, s). */
const PHASE_GIVEN_OS: number[][][] = OFFSETS.map((o) =>
  SCHEDULES.map((s) => {
    const w = phases.map(({ middle }) => bell(distance(middle + o, s.center), s.sd));
    const total = w.reduce((a, b) => a + b, 0);
    return w.map((x) => x / total);
  }),
);

/** Combine geographic background rates, viewer proximity, and known-contact background rates into P(offset). */
function offsetPrior(near: number | null, background?: readonly number[], backgroundCount = 0): number[] {
  let base = POP_PRIOR;
  if (near !== null) {
    const nearH = wrapOffsetHour(Math.round(near / 60));
    const vRaw = OFFSETS.map((o, j) => {
      const d = Math.abs(o - nearH);
      const mult = d === 0 ? 4.5 : d === 1 ? 1.8 : d === 2 ? 1.3 : d === 3 ? 1.25 : 1;
      return POP_PRIOR[j] * mult;
    });
    const vSum = vRaw.reduce((a, b) => a + b, 0);
    base = vRaw.map((x) => x / vSum);
  }
  if (background && background.length === OFFSETS.length && backgroundCount > 0) {
    const alpha = Math.min(0.35, (backgroundCount / (backgroundCount + 10)) * 0.35);
    base = base.map((p, j) => (1 - alpha) * p + alpha * background[j]);
  }
  const sum = base.reduce((a, b) => a + b, 0);
  return base.map((p) => p / sum);
}

/**
 * Evaluate the 48-phase hourly fit with log-sum-exp so arbitrarily large counts never overflow or underflow.
 * Returns per-phase night weights (shifted by maxLog), marginal night evidence, unknown evidence, log conditional
 * night marginal (normalized by night prior mass for exact changepoint Bayes factors), log pooled marginal, and
 * UTC quiet midpoint.
 */
function scoreHourly(counts: Float64Array): {
  nights: number[];
  nightEv: number;
  unknown: number;
  logNightCondMarg: number;
  logAllMarg: number;
  quietMidUtc: number;
} {
  let maxLog = LOG_FLAT;
  const curveLogs: number[][] = phases.map(({ curves }) =>
    curves.map((curve) => {
      let log = curve.logPrior;
      for (let h = 0; h < 24; h++) log += counts[h] * curve.logRate[h];
      if (log > maxLog) maxLog = log;
      return log;
    }),
  );

  let unknown = Math.exp(LOG_FLAT - maxLog);
  let nightUniform = 0;
  let bestPhase = 0;
  let bestW = -1;
  const nights = phases.map(({ curves }, i) => {
    let w = 0;
    for (let c = 0; c < curves.length; c++) {
      const curve = curves[c];
      if (curve.night) {
        const val = Math.exp(curveLogs[i][c] - maxLog);
        w += val;
        // Uniform-phase marginal for nightEv / changepoint comparison (divided by PHASES).
        nightUniform += val / PHASES;
      } else {
        unknown += Math.exp(curveLogs[i][c] - maxLog);
      }
    }
    if (w > bestW) {
      bestW = w;
      bestPhase = i;
    }
    return w;
  });

  // Circular mean around the best phase for sub-half-hour smoothness.
  let sinSum = 0;
  let cosSum = 0;
  for (let i = 0; i < PHASES; i++) {
    const a = (phases[i].middle / 24) * 2 * Math.PI;
    sinSum += nights[i] * Math.sin(a);
    cosSum += nights[i] * Math.cos(a);
  }
  const quietMidUtc = sinSum === 0 && cosSum === 0 ? phases[bestPhase].middle : mod((Math.atan2(sinSum, cosSum) / (2 * Math.PI)) * 24, 24);
  const logNightCondMarg = maxLog + Math.log(Math.max(1e-300, nightUniform)) - LOG_NIGHT_PRIOR;
  const logAllMarg = maxLog + Math.log(Math.max(1e-300, nightUniform + unknown));
  return { nights, nightEv: nightUniform, unknown, logNightCondMarg, logAllMarg, quietMidUtc };
}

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
 * Geographic DST anchor: when history spans both Northern summer (May-Sep) and Northern winter (Dec-Feb),
 * compare UTC quiet midpoints between seasons. Northern DST moves UTC quiet earlier by ~1h in summer (-1),
 * Southern DST moves it later (+1), and non-DST zones stay near 0. Independent of early/late sleep schedules.
 */
function dstLikelihoods(longTs: readonly number[] | undefined, now: number): number[] {
  const neutral = OFFSETS.map(() => 1);
  if (!longTs || longTs.length < 40) return neutral;
  const summerDays = new Map<number, Set<number>>();
  const winterDays = new Map<number, Set<number>>();
  for (const t of longTs) {
    if (t < now - DST_WINDOW * DAY || t > now + MIN) continue;
    const m = new Date(t).getUTCMonth(); // 0=Jan..11=Dec
    const target = m >= 4 && m <= 8 ? summerDays : m === 11 || m <= 1 ? winterDays : null;
    if (!target) continue;
    const d = Math.floor(t / DAY);
    let s = target.get(d);
    if (!s) target.set(d, (s = new Set()));
    s.add(Math.floor((t - d * DAY) / HOUR));
  }
  if (summerDays.size < 10 || winterDays.size < 10) return neutral;
  const toCounts = (map: Map<number, Set<number>>) => {
    const c = new Float64Array(24);
    for (const hs of map.values()) {
      const w = Math.min(1, DAY_CAP / hs.size);
      for (const h of hs) c[h] += w;
    }
    return c;
  };
  const sScore = scoreHourly(toCounts(summerDays));
  const wScore = scoreHourly(toCounts(winterDays));
  const sKnown = sScore.nightEv / (sScore.nightEv + sScore.unknown);
  const wKnown = wScore.nightEv / (wScore.nightEv + wScore.unknown);
  if (sKnown < 0.7 || wKnown < 0.7) return neutral;
  const delta = signedDiff(sScore.quietMidUtc, wScore.quietMidUtc);
  // Shifts over 2.2h are travel/moves rather than a 1h DST step.
  if (Math.abs(delta) > 2.2) return neutral;

  // Northern DST runs mid-March through late October (approx Mar 15..Oct 31 UTC).
  const nowDate = new Date(now);
  const nowMonth = nowDate.getUTCMonth();
  const nowDay = nowDate.getUTCDate();
  const northSummer = (nowMonth > 2 || (nowMonth === 2 && nowDay >= 15)) && nowMonth < 10;
  const northDst = new Set(northSummer ? [-7, -6, -5, -4, 1, 2, 3] : [-8, -7, -6, -5, 0, 1, 2]);
  const southDst = new Set(northSummer ? [-4, 10, 12] : [-3, 11, 12]);
  const sd = 0.55;
  const lik = OFFSETS.map((o) => {
    const inN = northDst.has(o);
    const inS = southDst.has(o);
    // Keep mixture weights mutually exclusive and summing to 1 (notably UTC-4 has both Northern & Southern DST in summer).
    const pN = inN ? (inS ? 0.55 : 0.7) : 0.03;
    const pS = inS ? (inN ? 0.25 : 0.55) : 0.02;
    const p0 = Math.max(0.05, 1 - pN - pS);
    return pN * bell(delta + 1, sd) + p0 * bell(delta, sd) + pS * bell(delta - 1, sd);
  });
  const mean = lik.reduce((a, b) => a + b, 0) / lik.length;
  return mean > 0 ? lik.map((x) => x / mean) : neutral;
}

/** Exact shortest contiguous interval containing `best` and covering at least `target` mass without crossing the date line. */
export function credibleInterval(post: readonly number[], best: number, target = CREDIBLE_MASS): [number, number] {
  let bestLo = 0;
  let bestHi = post.length - 1;
  let bestLen = Infinity;
  let bestMass = -1;
  let bestCenterDist = Infinity;
  for (let lo = 0; lo <= best; lo++) {
    let mass = 0;
    for (let hi = lo; hi < post.length; hi++) {
      mass += post[hi];
      if (hi < best || mass < target) continue;
      const len = hi - lo;
      const centerDist = Math.abs((lo + hi) / 2 - best);
      if (len < bestLen || (len === bestLen && (mass > bestMass + 1e-12 || (Math.abs(mass - bestMass) <= 1e-12 && centerDist < bestCenterDist)))) {
        bestLo = lo;
        bestHi = hi;
        bestLen = len;
        bestMass = mass;
        bestCenterDist = centerDist;
      }
      break;
    }
  }
  return [OFFSETS[bestLo] * 60, OFFSETS[bestHi] * 60];
}

interface GuessOptions {
  /** Empirical offset distribution from other known contacts (24 entries for -11..+12, sum = 1). */
  background?: readonly number[];
  /** Number of known contacts behind `background`. */
  backgroundCount?: number;
  /** Reference epoch ms (defaults to newest timestamp in `ts`). */
  now?: number;
  /** Longer timestamp history (up to DST_WINDOW days) used only for the seasonal DST anchor. */
  longTs?: readonly number[];
}

interface OffsetGuess {
  /** Mode offset, minutes east of UTC (-660..+720). */
  offset: number;
  /** 75% credible interval around mode, minutes east of UTC (low <= offset <= high). */
  low: number;
  high: number;
  /** Posterior mass within ±1h of mode (0..1). */
  sure: number;
  /** Posterior probability of having an identifiable night vs flat/narrow activity (0..1). */
  known: number;
  /** Number of active UTC days. */
  days: number;
  /** 24-element marginal posterior over OFFSETS (-11..+12). */
  post: number[];
  /** Leading joint (offset, sleep schedule) explanations, sorted by posterior probability. */
  hypotheses: P.ClockHypothesis[];
  /** Best-fitting UTC quiet midpoint in hours (0..24), null when flat/unclear. */
  quietMidUtc: number | null;
}

/**
 * Joint Bayesian model over (timezone offset, sleep schedule) with population & social background rates,
 * weekday/weekend work-hour evidence, and seasonal DST anchors. `post` is the marginal posterior over
 * UTC-11..UTC+12, `[low, high]` is the 75% credible interval, `sure` is the mass within ±1h of the mode,
 * and `hypotheses` lists the top (offset, schedule) pairs so callers can communicate both kinds of uncertainty.
 */
export function guessOffset(ts: number[], near: number | null, opts?: GuessOptions): OffsetGuess | null {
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

  const { nights, nightEv, unknown, quietMidUtc } = scoreHourly(counts);
  const prior = offsetPrior(near, opts?.background, opts?.backgroundCount);
  const work = OFFSETS.map((o) => workdayWeight(week, o));
  const scale = Math.max(1, Math.max(...work) / 40);
  const dst = dstLikelihoods(opts?.longTs, opts?.now ?? (newest + 1) * DAY);

  // Joint unnormalized posterior over (offset j, schedule s).
  const joint: { j: number; s: number; w: number; quietMid: number }[] = [];
  const fit = new Float64Array(OFFSETS.length);
  let totalJoint = 0;
  for (let j = 0; j < OFFSETS.length; j++) {
    const o = OFFSETS[j];
    const extra = prior[j] * (1 + work[j] / scale) * dst[j];
    for (let s = 0; s < SCHEDULES.length; s++) {
      const pPhase = PHASE_GIVEN_OS[j][s];
      let rhythm = 0;
      let sinSum = 0;
      let cosSum = 0;
      for (let i = 0; i < PHASES; i++) {
        const pw = nights[i] * pPhase[i];
        rhythm += pw;
        const a = (phases[i].middle / 24) * 2 * Math.PI;
        sinSum += pw * Math.sin(a);
        cosSum += pw * Math.cos(a);
      }
      const w = SCHEDULES[s].prior * extra * rhythm;
      fit[j] += w;
      totalJoint += w;
      const utcMid = sinSum === 0 && cosSum === 0 ? quietMidUtc : mod((Math.atan2(sinSum, cosSum) / (2 * Math.PI)) * 24, 24);
      const localMid = mod(round5((utcMid + o) * 60), 1440);
      joint.push({ j, s, w, quietMid: localMid });
    }
  }

  // Spread the unknown part uniformly so flat/narrow activity never pretends to know a zone.
  const samples = counts.reduce((a, b) => a + b, 0);
  const known = (nightEv / (nightEv + unknown)) * (samples / (samples + DAY_CAP));
  const post = Array.from(fit, (x) => (totalJoint > 0 ? known * (x / totalJoint) : 0) + (1 - known) / OFFSETS.length);
  const best = post.indexOf(Math.max(...post));
  // Across the date line the wall clocks are close but the dates differ by a day.
  const sure = post[best] + (post[best - 1] ?? 0) + (post[best + 1] ?? 0);
  const [low, high] = credibleInterval(post, best);

  const hypotheses: P.ClockHypothesis[] = totalJoint > 0
    ? joint
        .map((x) => ({
          offset: OFFSETS[x.j] * 60,
          prob: Math.round(known * (x.w / totalJoint) * 1000) / 1000,
          schedule: SCHEDULES[x.s].name,
          quietMid: x.quietMid,
        }))
        .filter((h) => h.prob >= 0.03)
        .sort((a, b) => b.prob - a.prob)
        .slice(0, 6)
    : [];

  return {
    offset: OFFSETS[best] * 60,
    low,
    high,
    sure,
    known,
    days: perDay.size,
    post,
    hypotheses,
    quietMidUtc: known >= 0.3 ? quietMidUtc : null,
  };
}

/** Build daily active-hour sets from timestamps, sorted oldest first. */
function dailyActivity(ts: readonly number[]): [day: number, hours: Set<number>][] {
  const map = new Map<number, Set<number>>();
  for (const t of ts) {
    const d = Math.floor(t / DAY);
    let s = map.get(d);
    if (!s) map.set(d, (s = new Set()));
    s.add(Math.floor((t - d * DAY) / HOUR));
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * Online Bayesian changepoint detector over daily activity summaries: compares a stationary quiet-phase model
 * against a split into pre-shift and post-shift regimes over the last 4–35 days, marginalizing across candidate
 * split days to avoid multiple-testing inflation. Returns a ClockFeedback ('shift') when posterior >= SHIFT_MIN_PROB.
 */
export function detectShift(
  ts: readonly number[],
  now: number,
  opts?: { minSince?: number; minHours?: number; baseOffsetMin?: number; near?: number | null; background?: readonly number[]; backgroundCount?: number },
): P.ClockFeedback | null {
  const days = dailyActivity(ts);
  if (days.length < 14) return null;
  const nowDay = Math.floor(now / DAY);
  const lastDay = days.at(-1)![0];
  // Don't flag a shift for someone who hasn't been active recently.
  if (nowDay - lastDay > 14) return null;

  const minHours = opts?.minHours ?? 2.5;
  // When a baseline was confirmed at `minSince`, start both the baseline (`bStart`) and candidate splits strictly after it.
  const minBaseDay = opts?.minSince ? Math.floor(opts.minSince / DAY) + 1 : -Infinity;

  // Prefix sums of capped daily hourly weights (no decay inside changepoint test so recent vs baseline are on equal footing).
  const n = days.length;
  const prefix = new Float64Array((n + 1) * 24);
  for (let i = 0; i < n; i++) {
    const hs = days[i][1];
    const w = Math.min(1, DAY_CAP / hs.size);
    const prevOff = i * 24;
    const curOff = (i + 1) * 24;
    for (let h = 0; h < 24; h++) prefix[curOff + h] = prefix[prevOff + h];
    for (const h of hs) prefix[curOff + h] += w;
  }

  // Collect eligible split indices first so we can stride by 2 on long windows (caps CPU work cleanly).
  const candidates: number[] = [];
  for (let k = 8; k <= n - 4; k++) {
    const splitDay = days[k][0];
    if (splitDay < minBaseDay) continue;
    const age = nowDay - splitDay;
    if (age < 4 || age > 35) continue;
    candidates.push(k);
  }
  if (!candidates.length) return null;
  const step = candidates.length > 16 ? 2 : 1;

  let bestLogBF = -Infinity;
  let bestSplit = -1;
  let bestDeltaUtc = 0;
  let bestAfterMidUtc = 0;
  const splitLogBFs: number[] = [];
  let evaluated = 0;

  const before = new Float64Array(24);
  const after = new Float64Array(24);
  const both = new Float64Array(24);

  for (let idx = 0; idx < candidates.length; idx += step) {
    const k = candidates[idx];
    const splitDay = days[k][0];
    // Use up to 60 days immediately before the split as the personal baseline, bounded by `minBaseDay`.
    let bStart = k - 1;
    while (bStart > 0 && splitDay - days[bStart - 1][0] <= 60 && days[bStart - 1][0] >= minBaseDay) bStart--;
    if (days[bStart][0] < minBaseDay || k - bStart < 8) continue;
    evaluated++;

    for (let h = 0; h < 24; h++) {
      before[h] = prefix[k * 24 + h] - prefix[bStart * 24 + h];
      after[h] = prefix[n * 24 + h] - prefix[k * 24 + h];
      both[h] = before[h] + after[h];
    }
    const sb = scoreHourly(before);
    const sa = scoreHourly(after);
    const bKnown = sb.nightEv / (sb.nightEv + sb.unknown);
    const aKnown = sa.nightEv / (sa.nightEv + sa.unknown);
    if (bKnown < 0.65 || aKnown < 0.35) continue;

    const deltaUtc = signedDiff(sa.quietMidUtc, sb.quietMidUtc);
    if (Math.abs(deltaUtc) < minHours) continue;

    const sAll = scoreHourly(both);
    const logBF = sb.logNightCondMarg + sa.logNightCondMarg - sAll.logAllMarg;
    splitLogBFs.push(logBF);
    if (logBF > bestLogBF) {
      bestLogBF = logBF;
      bestSplit = k;
      bestDeltaUtc = deltaUtc;
      bestAfterMidUtc = sa.quietMidUtc;
    }
  }

  if (bestSplit < 0 || !evaluated) return null;
  // Marginalize BF uniformly across all evaluated split days: log(mean_k exp(logBF_k)).
  let sumExp = 0;
  for (const lf of splitLogBFs) sumExp += Math.exp(lf - bestLogBF);
  const margLogBF = bestLogBF + Math.log(sumExp / evaluated);
  const prob = 1 / (1 + Math.exp(-(margLogBF + SHIFT_PRIOR_LOG_ODDS)));
  if (prob < SHIFT_MIN_PROB) return null;

  // Moving UTC quiet midpoint earlier (deltaUtc < 0) corresponds to moving east (shiftHours > 0).
  const shiftHours = Math.round(-bestDeltaUtc * 2) / 2;
  const since = days[bestSplit][0] * DAY;
  let suggestedOffset: number | undefined;
  if (opts?.baseOffsetMin !== undefined) {
    suggestedOffset = wrapOffsetHour(opts.baseOffsetMin / 60 - bestDeltaUtc) * 60;
  } else {
    const afterTs = ts.filter((t) => t >= since);
    const gAfter = guessOffset(afterTs, opts?.near ?? null, { background: opts?.background, backgroundCount: opts?.backgroundCount, now });
    suggestedOffset = gAfter ? gAfter.offset : wrapOffsetHour(4 - bestAfterMidUtc) * 60;
  }
  return {
    kind: 'shift',
    suggestedOffset,
    shiftHours,
    since,
    confidence: Math.round(prob * 100) / 100,
    likelyCause: Math.abs(shiftHours) >= 4.5 ? 'travel' : 'either',
  };
}

/**
 * Weekly quiet-midpoint history (up to 12 7-day bins, oldest first) in `offsetMin`, for visualizing
 * travel, moves, or gradual sleep drift on the day card.
 */
export function weeklyTrend(ts: readonly number[], offsetMin: number, now: number, weeks = 12): P.ClockTrendWeek[] {
  const days = dailyActivity(ts);
  if (!days.length) return [];
  const endDay = Math.floor(now / DAY);
  const startDay = endDay - weeks * 7 + 1;
  const out: P.ClockTrendWeek[] = [];
  for (let w = 0; w < weeks; w++) {
    const lo = startDay + w * 7;
    const hi = lo + 6;
    const c = new Float64Array(24);
    let active = 0;
    for (const [d, hs] of days) {
      if (d < lo || d > hi) continue;
      active++;
      const wt = Math.min(1, DAY_CAP / hs.size);
      for (const h of hs) c[h] += wt;
    }
    let quietMid: number | null = null;
    if (active >= 3) {
      const s = scoreHourly(c);
      if (s.nightEv / (s.nightEv + s.unknown) >= 0.55) {
        quietMid = mod(round5((s.quietMidUtc + offsetMin / 60) * 60), 1440);
      }
    }
    out.push({ from: lo * DAY, days: active, quietMid });
  }
  // Drop leading empty weeks so newcomers don't get blank bars.
  const first = out.findIndex((x) => x.days > 0);
  return first < 0 ? [] : out.slice(first);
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

/** Batched index-only message timestamps for several identities in one query, keyed by author_id. */
function messageTimesByAuthor(db: Database, ids: string[], from: number): Map<string, number[]> {
  const out = new Map<string, number[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const rows = db
    .query(`SELECT author_id AS i, MIN(ts) AS a, MAX(ts) AS b FROM message WHERE author_id IN (${marks(ids.length)}) AND ts >= ? GROUP BY author_id, ts / ${HOUR}`)
    .all(...ids, from) as Row[];
  for (const r of rows) {
    const arr = out.get(r.i);
    if (!arr) continue;
    arr.push(r.a as number);
    if (r.b !== r.a) arr.push(r.b as number);
  }
  for (const arr of out.values()) arr.sort((a, b) => a - b);
  return out;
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

export interface ZoneAck {
  kind: 'confirm' | 'travel';
  at: number;
  until?: number;
  zone?: string;
  quietMidUtc?: number;
}

interface ClockDeps {
  db: Database;
  /** Zones set by hand, by person id or identity id (store.ts zonePins). */
  pins?: { get: () => Record<string, string>; set: (m: Record<string, string>) => void };
  /** Feedback acknowledgements/snoozes, by person id or identity id (store.ts zoneAck). */
  acks?: { get: () => Record<string, ZoneAck>; set: (m: Record<string, ZoneAck>) => void };
  /** Ask a network for an identity's profile, which keeps its zone (people.ts). */
  askProfile?: (identityId: string) => Promise<unknown>;
  /** Whether presence and statuses are logged now; both read when not given (the log holds them only while they were). */
  logged?: () => Logged;
  /** Monotonic counter bumped on person merges/splits so cached per-person clocks invalidate automatically. */
  mergeSeq?: () => number;
  now?: () => number;
}

/** Clocks, kept a while per person: a chat's authors are asked for as it opens, and the answer barely moves. */
export class Clocks {
  private kept = new Map<string, { at: number; clock: P.TheirClock | null; ids: string[] }>();
  private lastMergeSeq = -1;
  private asked = new Set<string>();
  private queue: string[] = [];
  /** Queued or being asked. */
  private pending = new Set<string>();
  /** Asks that kept no profile: how many, and when the last ended. */
  private failed = new Map<string, { n: number; at: number }>();
  private inFlight = 0;
  /** What else the authors of one clocks() call did, read for all of them at once. */
  private pre: Map<string, Moment[]> | null = null;
  /** Batched message timestamps for one clocks() call, avoiding N separate queries and redundant 90d/240d scans. */
  private preMsgs: { from: number; map: Map<string, number[]> } | null = null;
  private bursts: { at: number; from: number; minutes: Set<number> } | null = null;
  private bgCache: { at: number; dist: number[]; count: number } | null = null;

  constructor(private d: ClockDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /** Drop cached clocks and background priors whenever person merges/splits have occurred. */
  private syncMergeSeq() {
    const seq = this.d.mergeSeq?.();
    if (seq !== undefined && seq !== this.lastMergeSeq) {
      this.lastMergeSeq = seq;
      this.kept.clear();
      this.bgCache = null;
    }
  }

  /** Clear cached clocks for a person/identity key (after pinning or acknowledging feedback). */
  private forgetKey(key: string) {
    const prefix = `${key}|`;
    for (const k of this.kept.keys()) if (k.startsWith(prefix)) this.kept.delete(k);
  }

  /** Empirical background offset distribution from other contacts with known zones (pinned or profile), cached 30 min. */
  private backgroundPrior(): { dist: number[]; count: number } {
    const now = this.now();
    if (this.bgCache && now - this.bgCache.at < 30 * MIN) return this.bgCache;
    const counts = new Float64Array(OFFSETS.length);
    let total = 0;
    const seenKeys = new Set<string>();
    const addZone = (key: string, z: string | null) => {
      if (!z || seenKeys.has(key)) return;
      seenKeys.add(key);
      const offMin = offsetAt({ tz: z }, now) / MIN;
      counts[offsetIndex(offMin)] += 1;
      total++;
    };
    const pins = this.d.pins?.get() ?? {};
    for (const [k, z] of Object.entries(pins)) addZone(k, knownZone(z));
    if (hasTable(this.d.db, 'about')) {
      const hasAcc = hasTable(this.d.db, 'account');
      const hasPerson = hasTable(this.d.db, 'person');
      const selfWhere = [
        hasPerson ? '(p.is_self IS NULL OR p.is_self = 0)' : '1=1',
        hasAcc ? 'i.id NOT IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)' : '1=1',
      ].join(' AND ');
      const personJoin = hasPerson ? 'LEFT JOIN person p ON p.id = i.person_id' : '';
      const rows = this.d.db
        .query(
          `SELECT a.target_id, i.person_id, a.data FROM about a CROSS JOIN identity i ON i.id = a.target_id ${personJoin} WHERE (a.data LIKE '%timeZone%' OR a.data LIKE '%Time zone%') AND ${selfWhere} ORDER BY a.fetched_at DESC`,
        )
        .all() as Row[];
      for (const r of rows) {
        try {
          const a = JSON.parse(r.data) as P.PersonAbout;
          const z = knownZone(a.timeZone) ?? knownZone(a.facts?.find((f) => f.label === 'Time zone')?.value);
          addZone((r.person_id ?? r.target_id) as string, z);
        } catch {
          continue;
        }
      }
    }
    // Smooth with a small Dirichlet prior from POP_PRIOR so zero-count zones stay nonzero.
    const dist = POP_PRIOR.map((p, j) => (counts[j] + 2 * p) / (total + 2));
    this.bgCache = { at: now, dist, count: total };
    return this.bgCache;
  }

  /** Presence bursts, kept a while: reading them goes through every presence change. */
  private burstsFrom(from: number): Set<number> {
    const b = this.bursts;
    if (b && b.from <= from && this.now() - b.at < 30 * MIN) return b.minutes;
    this.bursts = { at: this.now(), from, minutes: burstMinutes(this.d.db, from) };
    return this.bursts.minutes;
  }

  /** Message timestamps for `ids` from `from` on, reusing the batched `preMsgs` map when it covers `from`. */
  private msgs(ids: string[], from: number): number[] {
    const pm = this.preMsgs;
    if (pm && pm.from <= from && ids.every((id) => pm.map.has(id))) {
      const merged = ids.flatMap((id) => pm.map.get(id)!);
      const filtered = pm.from === from ? merged : merged.filter((t) => t >= from);
      return ids.length > 1 ? filtered.sort((a, b) => a - b) : filtered;
    }
    return messageTimes(this.d.db, ids, from);
  }

  /** When they were around from `from` on: their messages and what else they did. */
  private around(ids: string[], from: number, preWrote?: number[]): Around {
    const pre = this.pre;
    const moments = pre && ids.every((id) => pre.has(id)) ? ids.flatMap((id) => pre.get(id)!) : [...this.others(ids, from).values()].flat();
    return aroundOf(preWrote ?? this.msgs(ids, from), moments);
  }

  private others(ids: string[], from: number) {
    return otherMoments(this.d.db, ids, from, this.d.logged?.() ?? { presence: true, statuses: true }, () => this.burstsFrom(from));
  }

  /** Check whether a person's activity shows a shift or strongly contradicts a set zone, respecting user acks/snoozes. */
  private evaluateFeedback(
    key: string,
    times: readonly number[],
    guess: OffsetGuess | null,
    setZone: string | null,
    near: number | null,
    bg: { dist: number[]; count: number },
  ): P.ClockFeedback | undefined {
    const now = this.now();
    const ack = this.d.acks?.get()[key];
    const ackMatchesZone = setZone ? ack?.zone === setZone : !ack?.zone;
    // Travel snooze suppresses feedback until expiry (unless zone changed).
    if (ack?.kind === 'travel' && ack.until && now < ack.until && ackMatchesZone) {
      return undefined;
    }

    const setOffsetMin = setZone ? offsetAt({ tz: setZone }, now) / MIN : undefined;
    const confirmedThisZone = ack?.kind === 'confirm' && ackMatchesZone;
    const minSince = confirmedThisZone ? ack.at : undefined;

    // 1. Recent shift from their own learned baseline (works for pinned, profile, and unpinned alike).
    const shift = detectShift(times, now, {
      minSince,
      minHours: setZone ? 2.5 : 3.0,
      baseOffsetMin: setOffsetMin,
      near,
      background: bg.dist,
      backgroundCount: bg.count,
    });
    if (shift) return shift;

    // 2. For a pinned/profile zone, flag an extreme mismatch (e.g., consistently quiet during local daytime)
    //    unless the user already confirmed this zone and their quiet midpoint hasn't moved away from what they confirmed.
    if (setZone && setOffsetMin !== undefined && guess && guess.days >= 12 && guess.known >= 0.7 && guess.quietMidUtc !== null) {
      if (confirmedThisZone && (ack.quietMidUtc === undefined || distance(guess.quietMidUtc, ack.quietMidUtc) < 3)) {
        return undefined;
      }
      const localMid = mod(guess.quietMidUtc + setOffsetMin / 60, 24);
      const distFromNight = distance(localMid, 4);
      const setIdx = offsetIndex(setOffsetMin);
      const bestIdx = offsetIndex(guess.offset);
      const bf = guess.post[bestIdx] / Math.max(1e-6, guess.post[setIdx]);
      // Only flag when their quiet stretch falls squarely in local daytime (>= 6.5h from 4am, i.e. 10:30am-9:30pm)
      // AND the alternative offset beats the set zone by >= 50:1. Early/late sleepers (1am/7am) never trip this.
      if (distFromNight >= 6.5 && bf >= 50 && distance(OFFSETS[bestIdx], OFFSETS[setIdx]) >= 4) {
        return {
          kind: 'mismatch',
          suggestedOffset: guess.offset,
          confidence: Math.round((bf / (bf + 1)) * 100) / 100,
        };
      }
    }
    return undefined;
  }

  /** One author's clock; `asking` when a profile is being asked for a zone. Keyed by the ids' first, so a person is worked out once. */
  clock(ref: string, near: number | null): { clock: P.TheirClock | null; asking: boolean } {
    this.syncMergeSeq();
    const who = identitiesOf(this.d.db, ref);
    if (!who || who.self) return { clock: null, asking: false };
    const pinned = knownZone(this.d.pins?.get()[who.key]);
    const key = `${who.key}|${near}`;
    const k = this.kept.get(key);
    if (k && this.now() - k.at < 30 * MIN) return { clock: k.clock, asking: false };

    const now = this.now();
    const bg = this.backgroundPrior();
    const stated = pinned ? null : statedZone(this.d.db, who.ids);
    const asking = !pinned && !stated && this.askForZone(who.ids);
    const from90 = now - DAY_WINDOW * DAY;
    // Fetch 240d once for unpinned/unprofiled authors (sliced in memory to 90d); pinned/profile only need 90d.
    const longMsgs = !pinned && !stated ? this.msgs(who.ids, now - DST_WINDOW * DAY) : undefined;
    const wrote90 = longMsgs ? longMsgs.filter((t) => t >= from90) : undefined;
    const { times } = this.around(who.ids, from90, wrote90);
    const longTs = longMsgs && times.length >= SHOW_DAYS ? longMsgs : undefined;
    const g = times.length < SHOW_DAYS ? null : guessOffset(times, near, { background: bg.dist, backgroundCount: bg.count, now, longTs });

    let clock: P.TheirClock | null = null;
    if (pinned) {
      const feedback = this.evaluateFeedback(who.key, times, g, pinned, near, bg);
      clock = { source: 'pinned', zone: pinned, ...(feedback ? { feedback } : {}) };
    } else if (stated) {
      const feedback = this.evaluateFeedback(who.key, times, g, stated.zone, near, bg);
      clock = { source: 'profile', zone: stated.zone, network: stated.network, ...(feedback ? { feedback } : {}) };
    } else if (g && g.days >= SHOW_DAYS) {
      const feedback = this.evaluateFeedback(who.key, times, g, null, near, bg);
      // If a strong recent shift occurred, estimate the current clock from post-shift activity so the range reflects now.
      const recent = feedback?.kind === 'shift' && feedback.since ? guessOffset(times.filter((t) => t >= feedback.since!), near, { background: bg.dist, backgroundCount: bg.count, now }) : null;
      const active = recent && recent.known >= 0.45 ? recent : g;
      const tightEnough = active.known >= SHOW_KNOWN && active.high - active.low <= SHOW_MAX_SPAN;
      if (tightEnough || feedback) {
        clock = {
          source: 'rhythm',
          offset: active.offset,
          low: active.low,
          high: active.high,
          sure: Math.round(active.sure * 100) / 100,
          days: g.days,
          ...(feedback ? { feedback } : {}),
        };
      }
    }

    if (!asking) {
      if (this.kept.size >= 1000) {
        const cutoff = now - 30 * MIN;
        for (const [ck, cv] of this.kept) if (cv.at < cutoff) this.kept.delete(ck);
        if (this.kept.size >= 1000) {
          let drop = 200;
          for (const ck of this.kept.keys()) {
            this.kept.delete(ck);
            if (--drop <= 0) break;
          }
        }
      }
      this.kept.set(key, { at: now, clock, ids: who.ids });
    }
    return { clock, asking };
  }

  /** Several authors at once (GET /api/people/clocks). */
  clocks(refs: string[], near: number | null): P.TheirClocksView {
    this.syncMergeSeq();
    // What they wrote and what else they did, for every uncached author, in one batched pass per table.
    const now = this.now();
    const need = refs.flatMap((r) => {
      const who = identitiesOf(this.d.db, r);
      if (!who || who.self) return [];
      const k = this.kept.get(`${who.key}|${near}`);
      return k && now - k.at < 30 * MIN ? [] : who.ids;
    });
    const unique = [...new Set(need)];
    this.pre = unique.length > 1 ? this.others(unique, now - DAY_WINDOW * DAY) : null;
    const msgFrom = now - DST_WINDOW * DAY;
    this.preMsgs = unique.length > 1 ? { from: msgFrom, map: messageTimesByAuthor(this.d.db, unique, msgFrom) } : null;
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
      this.preMsgs = null;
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
    const start = now - DAY_WINDOW * DAY;
    const isUnpinned = !clock || clock.source === 'rhythm';
    const longMsgs = !who.self && isUnpinned ? messageTimes(this.d.db, who.ids, now - DST_WINDOW * DAY) : undefined;
    const wrote91 = longMsgs ? longMsgs.filter((t) => t >= now - (DAY_WINDOW + 1) * DAY) : undefined;
    const a = this.around(who.ids, now - (DAY_WINDOW + 1) * DAY, wrote91);
    const gaps = readHubGaps(this.d.db, start, now);
    const day = usualDay(a.times, zone, now, DAY_WINDOW, a.wrote, gaps);
    const counts: P.TheirDayView['counts'] = {};
    const wrote = who.ids.length ? ((this.d.db.query(`SELECT COUNT(*) AS n FROM message WHERE author_id IN (${marks(who.ids.length)}) AND ts >= ?`).get(...who.ids, start) as Row).n as number) : 0;
    if (wrote) counts.messages = wrote;
    for (const [kind, at] of a.moments) if (at >= start) counts[kind] = (counts[kind] ?? 0) + 1;
    const frameOffset = offsetAt(zone, now) / MIN;

    let model: P.TheirDayView['model'];
    if (!who.self && a.times.length > 0) {
      const bg = this.backgroundPrior();
      const times90 = a.times.filter((t) => t >= start);
      const feedback = clock?.feedback;
      // If an unpinned contact shifted recently, align model posteriors/hypotheses with the post-shift regime used for `clock`.
      const postShift =
        clock?.source === 'rhythm' && feedback?.kind === 'shift' && feedback.since
          ? guessOffset(times90.filter((t) => t >= feedback.since!), near, { background: bg.dist, backgroundCount: bg.count, now })
          : null;
      const longTs = longMsgs && times90.length >= SHOW_DAYS ? longMsgs : undefined;
      const g = postShift && postShift.known >= 0.45 ? postShift : guessOffset(times90, near, { background: bg.dist, backgroundCount: bg.count, now, longTs });
      if (g) {
        const trend = weeklyTrend(times90, frameOffset, now, 12);
        model = {
          post: g.post.map((p) => Math.round(p * 1000) / 1000),
          ...(g.days >= SHOW_DAYS && g.known >= 0.45 ? { interval: [g.low, g.high] as [number, number] } : {}),
          hypotheses: g.hypotheses,
          ...(trend.length >= 3 ? { trend } : {}),
          ...(feedback ? { feedback } : {}),
        };
      }
    }
    return { clock, frame: { theirs: !!clock, zone: zoneName(zone), offsetNow: frameOffset }, ...day, counts, ...(model ? { model } : {}) };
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
    if (this.d.acks) {
      const a = { ...this.d.acks.get() };
      if (who.key in a) {
        delete a[who.key];
        this.d.acks.set(a);
      }
    }
    this.bgCache = null;
    this.forgetKey(who.key);
    return true;
  }

  /** Acknowledge or snooze a feedback flag on a person's clock ('confirm' re-learns baseline, 'travel' snoozes 14d). */
  ackFeedback(ref: string, action: 'confirm' | 'travel'): boolean {
    const who = identitiesOf(this.d.db, ref);
    if (!who || who.self || !this.d.acks) return false;
    const now = this.now();
    const pinned = knownZone(this.d.pins?.get()[who.key]);
    const stated = pinned ? null : statedZone(this.d.db, who.ids);
    const zone = pinned ?? stated?.zone;
    let quietMidUtc: number | undefined;
    if (action === 'confirm') {
      const { times } = this.around(who.ids, now - DAY_WINDOW * DAY);
      // If confirming after a shift, record the recent post-shift quiet midpoint rather than the blended 90-day average.
      const shift = times.length >= 14 ? detectShift(times, now, { minHours: zone ? 2.5 : 3.0 }) : null;
      const sample = shift?.since ? times.filter((t) => t >= shift.since!) : times;
      const g = sample.length ? guessOffset(sample, null, { now }) : null;
      if (g?.quietMidUtc != null) quietMidUtc = g.quietMidUtc;
    }
    const a = { ...this.d.acks.get() };
    a[who.key] = {
      kind: action,
      at: now,
      ...(action === 'travel' ? { until: now + TRAVEL_SNOOZE_MS } : {}),
      ...(zone ? { zone } : {}),
      ...(quietMidUtc !== undefined ? { quietMidUtc } : {}),
    };
    this.d.acks.set(a);
    this.forgetKey(who.key);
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
