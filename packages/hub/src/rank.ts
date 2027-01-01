/**
 * The inbox's learned order (docs/inbox.md, "A learned order"). Two chances per conversation, each a logistic
 * regression over its metadata (never its text):
 *
 *  - open: you open it within the next few hours (`HORIZON`), given it is listed;
 *  - send: you write in it, given you opened it.
 *
 * The order is the expected value, open × (1 + send), turned back into the formula's points so the client still
 * sorts by one score and the switcher's lift means the same. "Seeing a chat because it is listed" is the third
 * chance, and it depends on where the row is, not on the chat: rows higher up are looked at more, so they get
 * opened more whatever they are. That is `examination`, and training divides it out of what you opened from the
 * inbox (the visit log keeps the row's position then).
 *
 * Both start from a prior that orders a fresh hub as the formula does: the open chance is a function of the
 * formula's score alone, the send chance a constant. What the hub learns from your opens is added on top, pulled
 * back to the prior (L2), so a few days of opens move it a little and a few weeks more.
 */
import { decayed } from '@dither-chat/protocol';
import { lastThere, splitUnread, type ScoreInput, type Scored } from './attention.ts';
import { toward } from './tally.ts';
export { bondAt } from './bonds.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "Opened within the next few hours": the open chance's horizon. */
export const HORIZON = 3 * HOUR;
/** An open that leads to a message of yours is worth this much more than one that does not. */
export const SEND_VALUE = 3;

/** The features, in a fixed order. All from metadata: times, counts, shapes, the formula's parts. */
export const FEATURES = [
  'bias',
  'formula',
  'here',
  'hereDay',
  'never',
  'message',
  'messageDay',
  'wrote',
  'unread',
  'unreadOther',
  'mentions',
  'owed',
  'live',
  'pinged',
  'relationship',
  'noise',
  'visits',
  'minutes',
  'direct',
  'group',
  'groupSize',
  'bond',
  'chatter',
  'self',
  'muted',
  'important',
  'active',
  'digest',
  'notInteresting',
  'votedUp',
  'votedDown',
  // Preserve the fitted scale of endorsed minutes. Age-dependent importance enters through the formula.
  'valueEndorsed',
  'preference',
  // A mail thread's row (MAIL_FEATURES): 0 on every conversation's.
  'mail',
  'mailTo',
  'mailCc',
  'mailUnknown',
  'mailFlagged',
  'mailGoogle',
  'mailProton',
  'mailKnown',
  'mailBond',
] as const;
export type Feature = (typeof FEATURES)[number];
export type Features = Record<Feature, number>;

/** One conversation at one moment, as the model sees it. `s` is the formula's score of the same input; `bond` is 0..1 people-graph closeness. */
export function rankFeatures(x: ScoreInput, s: Scored, bond = 0): Features {
  const now = x.now;
  const since = (t: number | null | undefined) => (t ? Math.max(0, now - t) : Infinity);
  const there = since(lastThere(x.usage));
  const message = since(x.lastMessageAt);
  const u = x.usage;
  // Trailing messages/day from attention.ts's 30-day half-life received count, compressed on a continuous log scale.
  const rec30 = x.state.at ? x.state.received * toward(x.state.at, now) : 0;
  const msgsPerDay = (rec30 * Math.LN2) / 30;
  // Split unread into addressed (DMs and direct mentions) vs background group/channel chatter so 100 unaddressed
  // group messages do not masquerade as unread DMs.
  const { addressed: unreadAddressed, wild, other: unreadOther } = splitUnread(x);
  const endorsed = x.valueEndorsed ?? 0;
  return {
    bias: 1,
    formula: s.score / 10,
    here: 2 ** (-there / HOUR),
    hereDay: 2 ** (-there / DAY),
    never: there === Infinity ? 1 : 0,
    message: 2 ** (-message / HOUR),
    messageDay: 2 ** (-message / DAY),
    wrote: 2 ** (-since(x.state.lastSent) / DAY),
    unread: Math.min(unreadAddressed + 0.5 * wild, 5) / 5,
    unreadOther: Math.min(unreadOther, 10) / 10,
    // An @everyone counts half a mention of you (attention.ts unreadWildcard).
    mentions: Math.min(x.mentions - Math.min(x.wildcards ?? 0, x.mentions) / 2, 3) / 3,
    owed: (s.parts.owed ?? 0) / 60,
    live: (s.parts.live ?? 0) / 30,
    pinged: x.pinged ? 1 : 0,
    relationship: s.relationship,
    noise: s.noise.fit,
    visits: u ? Math.log1p(decayed(u.visitScore, u.at, now)) : 0,
    minutes: u ? Math.log1p(decayed(u.score, u.at, now) / 60) : 0,
    direct: x.shape === 'direct' ? 1 : 0,
    group: x.shape === 'group' ? 1 : 0,
    groupSize: x.shape === 'group' && x.members > 2 ? Math.min(Math.log2(x.members / 2) / 8, 1) : 0,
    bond: Math.max(0, Math.min(1, bond)),
    chatter: Math.min(1, Math.log1p(Math.max(0, msgsPerDay)) / Math.log1p(100)),
    self: x.shape === 'self' ? 1 : 0,
    muted: x.muted ? 1 : 0,
    // Where triage put the newest unread message, and your votes here lately (votes.ts): TRIAGE_FEATURES.
    important: x.level === 'push' ? 1 : 0,
    active: x.level === 'quiet' ? 1 : 0,
    digest: x.level === 'digest' ? 1 : 0,
    notInteresting: x.level === 'drop' ? 1 : 0,
    votedUp: Math.log1p(x.votes?.up ?? 0),
    votedDown: Math.log1p(x.votes?.down ?? 0),
    preference: x.affinity ?? 0,
    valueEndorsed: endorsed > 0 ? Math.min(2, Math.log1p(endorsed) / 3) : 0,
    ...NO_MAIL,
  };
}

/** What a conversation's row says of mail: nothing. */
const NO_MAIL = { mail: 0, mailTo: 0, mailCc: 0, mailUnknown: 0, mailFlagged: 0, mailGoogle: 0, mailProton: 0, mailKnown: 0, mailBond: 0 } as const;

/**
 * The features only a mail thread's row has (docs/inbox.md, "Mail in the learned order"): it is mail; how the latest
 * message from someone else reached you (in To, in Cc, else hidden: Bcc or a list); from a person only because they
 * look human (classify.ts rule 11); flagged; the account's kind (IMAP is neither); its sender is a person the hub
 * knows, and how close you are to them (the people graph's closeness, docs/people-graph.md "Who matters").
 */
export const MAIL_FEATURES: readonly Feature[] = Object.keys(NO_MAIL) as Feature[];

/** A mail thread's facts beyond the formula's input. Metadata only. */
export interface MailFacts {
  /** How the latest message from someone else reached you. */
  addressed: 'to' | 'cc' | 'hidden' | null;
  unknown: boolean;
  flagged: boolean;
  /** mail_account.kind: imap, proton, google. */
  account: string;
  /** The sender is a person the hub knows (an identity with a person). */
  known: boolean;
  /** Closeness with the sender before now, months decayed (bondAt): 0 for none. */
  bond: number;
  /** Thread-level closeness across all known participants on the thread (chatBondAt, 0..1): 0 for none. */
  threadBond?: number;
}

/** What the mail side knows of a thread (mail/attention.ts): the ranker adds `known`, `bond` and `threadBond` from `person`/`persons`. */
export type MailSide = Omit<MailFacts, 'known' | 'bond' | 'threadBond'> & { person: string | null; persons?: string[] };

/** A mail thread's row as the model sees it: the shared features as for a chat, then mail's own. */
export function mailRankFeatures(x: ScoreInput, s: Scored, m: MailFacts): Features {
  const threadBond = Math.max(0, Math.min(1, m.threadBond ?? 0));
  const bestBond = Math.max(0, m.bond, threadBond);
  return {
    ...rankFeatures(x, s, threadBond),
    mail: 1,
    mailTo: m.addressed === 'to' ? 1 : 0,
    mailCc: m.addressed === 'cc' ? 1 : 0,
    mailUnknown: m.unknown ? 1 : 0,
    mailFlagged: m.flagged ? 1 : 0,
    mailGoogle: m.account === 'google' ? 1 : 0,
    mailProton: m.account === 'proton' ? 1 : 0,
    mailKnown: m.known ? 1 : 0,
    mailBond: Math.log1p(bestBond) / 5,
  };
}

const vector = (f: Features): number[] => FEATURES.map((k) => f[k]);

// ------------------------------------------------------------------ the model

export type Weights = Partial<Record<Feature, number>>;

export interface RankModel {
  open: Weights;
  send: Weights;
  /** When it was fitted, and from how many moments (opens) and rows. Null: the prior. */
  fitAt: number | null;
  moments: number;
  rows: number;
  /** The examination curve fitted with it, one value per EXAM_AT bucket, and from how many inbox opens; absent: the guess. */
  curve?: number[] | null;
  curveFrom?: number;
  /** How sure the fit is of each chance's weights (Laplace, `posteriorSteps`), for exploring; absent: not worked out. */
  cov?: Covariance | null;
  /** The model version (ranker.ts RANK_MODEL_VERSION / MAIL_MODEL_VERSION) it was fitted at. */
  v?: number;
}

/** A covariance of the weights over the features the fit moves (not those kept at the prior). */
export interface Covariance {
  features: Feature[];
  open: number[][];
  send: number[][];
  /** How many moments an open was a row of, on average: the open chance's covariance is that much wider. */
  repeat?: number;
}

/**
 * The prior. The open chance is logistic in the formula's score: about 1 in 160 at 0 points, 1 in 7 at 50, even at
 * 77, as fitted to the opens on a real hub (2026-11, `inbox-replay.ts --calibrate`). Only the formula's score moves
 * it, so it orders as the formula. About one open in six leads to a message of yours.
 */
export const PRIOR: RankModel = { open: { bias: -5.1, formula: 0.66 }, send: { bias: -1.6 }, fitAt: null, moments: 0, rows: 0 };

/**
 * What triage knows of importance: where it put the newest unread message, and your votes lately. Measured in the
 * replay (2026-11-10) they did not help, so the hub keeps them at the prior's 0 (`--triage` tries them again).
 */
export const TRIAGE_FEATURES: readonly Feature[] = ['important', 'active', 'digest', 'notInteresting', 'votedUp', 'votedDown'];

/** How hard each weight is pulled back to the prior: bias light, formula anchored, mail provider strong (small sample), triage pinned at 0, everything else 30. */
export const LAMBDA: Record<Feature, number> = Object.fromEntries(
  FEATURES.map((f) => [f, f === 'bias' ? 1 : f === 'mailGoogle' || f === 'mailProton' ? 100 : TRIAGE_FEATURES.includes(f) ? Infinity : 30]),
) as Record<Feature, number>;

/**
 * What can only count for a row, never against it: the formula's own score, addressed unread, a mention, a reply you
 * owe, a conversation going on, an alert or a message waiting, a DM, signal-to-noise fit (positive = engaged/quiet,
 * negative = drowning), relationship, people-graph closeness, and mail addressed To you, flagged, or from a known
 * contact. The fit may raise their weights above the prior's and not lower them. Keeping `formula` and `noise` floored
 * preserves owed replies, loudness affinity, and the drowning penalty instead of letting collinear click features
 * invert them.
 */
export const FLOORED: readonly Feature[] = ['formula', 'unread', 'mentions', 'owed', 'live', 'pinged', 'direct', 'noise', 'relationship', 'bond', 'valueEndorsed', 'preference', 'mailTo', 'mailFlagged', 'mailKnown', 'mailBond'];

/**
 * What can never count *for* a row: being a group chat, bigger group size, background unaddressed group chatter, high
 * chatter velocity, a mute, CC'd mail, or mail from an unknown sender. Without a ceiling, frequent lurk/badge-clear
 * opens in large active groups or a handful of CC'd emails teach positive weights that crowd out DMs and owed replies.
 */
export const CEILED: readonly Feature[] = ['group', 'groupSize', 'chatter', 'muted', 'unreadOther', 'mailCc', 'mailUnknown'];

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const logit = (p: number) => Math.log(p / (1 - p));
const dot = (w: Weights, f: Features) => FEATURES.reduce((a, k) => a + (w[k] ?? 0) * f[k], 0);

export interface Prediction {
  open: number;
  send: number;
  /** open × (1 + SEND_VALUE × send). */
  value: number;
  /** The value in the formula's points: under the prior, exactly the formula's own score. */
  points: number;
}

/**
 * The chances and the value. With `z` (drawZ) and a model that knows its uncertainty, a Thompson sample: the open
 * logit moves by `scale` × max(`floor`, spread) × `z.open`, and the send logit by `scale` × its own posterior spread
 * × `z.send`. Points stay in log-odds space (`lo + log((1 + SEND_VALUE × send) / (1 + SEND_VALUE × priorSend))`) so
 * high-priority rows never hit the `logit(1)` clamp at 200 and keep their ordering at the top of the inbox.
 */
export function predict(m: RankModel, f: Features, z?: { open: number; send: number } | null, scale = EXPLORE_SCALE, floor = EXPLORE_FLOOR): Prediction {
  let lo = dot(m.open, f);
  let ls = dot(m.send, f);
  if (z && m.cov) {
    lo += scale * Math.max(floor, spread(m.cov.features, m.cov.open, f)) * z.open;
    ls += scale * spread(m.cov.features, m.cov.send, f) * z.send;
  }
  const open = sigmoid(lo);
  const send = sigmoid(ls);
  const value = open * (1 + SEND_VALUE * send);
  const effLo = lo + Math.log((1 + SEND_VALUE * send) / (1 + SEND_VALUE * sigmoid(PRIOR.send.bias!)));
  return { open, send, value, points: pointsOfLogOdds(effLo) };
}

/** Log-odds back into the formula's points: under the prior (`lo = bias + formula × score / 10`), exact identity. */
export function pointsOfLogOdds(lo: number): number {
  const points = (10 * (lo - PRIOR.open.bias!)) / PRIOR.open.formula!;
  return Math.round(Math.max(-100, Math.min(200, points)) * 10) / 10;
}

/**
 * How likely you are to look at the row at `position` (0 = top), relative to the top: "seeing a chat because it
 * is listed". With a fitted `curve` (fitRank's `curve`), its value for the position's bucket; else the guess, a
 * power law as for search results (`eta` 0 says position does not matter).
 */
export function examination(position: number, eta = EXAMINATION_ETA, curve?: readonly number[] | null): number {
  if (curve?.length) return curve[Math.min(bucketOf(position), curve.length - 1)];
  return (1 + Math.max(0, position)) ** -eta;
}
export const EXAMINATION_ETA = 0.5;
/** An open from far down counts at most this many times: one click must not outweigh the rest. */
export const MAX_IPW = 10;
/** Where a fitted curve steps: bucket i holds the positions from EXAM_AT[i] up to the next. */
export const EXAM_AT = [0, 1, 2, 3, 5, 8, 12, 20, 35, 60, 100] as const;
/** A fitted curve never goes below this, so an open from far down counts at most MAX_IPW times. */
export const EXAM_FLOOR = 1 / MAX_IPW;
/** The guess per bucket, at each bucket's first position: where a fit starts, and what few opens are pulled back to. */
export const GUESSED_CURVE: readonly number[] = EXAM_AT.map((p) => (1 + p) ** -EXAMINATION_ETA);
/** Pseudo-opens of the guess in each bucket: a bucket with a handful of opens stays near it. */
const CURVE_PRIOR = 3;

export function bucketOf(position: number): number {
  let i = 0;
  while (i + 1 < EXAM_AT.length && position >= EXAM_AT[i + 1]) i++;
  return i;
}

/** One training row: the features, what happened (a chance, for a soft label), and how much it counts. */
export interface RankRow {
  x: Features;
  y: number;
  w: number;
}

/** Run a generator of steps to the end. */
export function drain<T>(g: Generator<undefined, T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/**
 * L2-regularised logistic regression toward `prior`, by coordinate Newton steps (as learn.ts). Dense: every row has
 * every feature.
 */
export function fitLogistic(rows: readonly RankRow[], prior: Weights, lambda: Record<Feature, number> = LAMBDA, sweeps = 25, floor: readonly Feature[] = [], ceil: readonly Feature[] = []): Weights {
  return drain(fitSteps(rows, prior, lambda, sweeps, floor, ceil));
}

/** `fitLogistic`, a feature at a time: the hub pauses between steps. */
export function* fitSteps(rows: readonly RankRow[], prior: Weights, lambda: Record<Feature, number> = LAMBDA, sweeps = 25, floor: readonly Feature[] = [], ceil: readonly Feature[] = []): Generator<undefined, Weights> {
  const xs = rows.map((r) => vector(r.x));
  const w = FEATURES.map((k) => prior[k] ?? 0);
  const p0 = [...w];
  const floored = FEATURES.map((k) => floor.includes(k));
  const ceiled = FEATURES.map((k) => ceil.includes(k));
  const z = xs.map((x) => x.reduce((a, v, j) => a + v * w[j], 0));
  for (let s = 0; s < sweeps; s++) {
    let moved = 0;
    for (let j = 0; j < FEATURES.length; j++) {
      const lam = lambda[FEATURES[j]];
      if (lam === Infinity) continue;
      let g = lam * (w[j] - p0[j]);
      let H = lam;
      for (let i = 0; i < rows.length; i++) {
        const x = xs[i][j];
        if (!x) continue;
        const p = sigmoid(z[i]);
        g += rows[i].w * (p - rows[i].y) * x;
        H += rows[i].w * p * (1 - p) * x * x;
      }
      let d = Math.max(-2, Math.min(2, -g / H));
      // Floored: never below the prior's weight; ceiled: never above it.
      if (floored[j] && w[j] + d < p0[j]) d = p0[j] - w[j];
      if (ceiled[j] && w[j] + d > p0[j]) d = p0[j] - w[j];
      if (!d) continue;
      w[j] += d;
      for (let i = 0; i < rows.length; i++) if (xs[i][j]) z[i] += d * xs[i][j];
      moved = Math.max(moved, Math.abs(d));
      yield;
    }
    if (moved < 1e-4) break;
  }
  return Object.fromEntries(FEATURES.map((k, j) => [k, Math.round(w[j] * 1e4) / 1e4]).filter(([, v]) => v !== 0));
}

/**
 * A moment you opened something: the listed conversations then (a sample, each row counting `weight` times), which
 * of them you opened within the horizon and how you first got there, and whether you wrote in the one you opened.
 */
export interface Moment {
  at: number;
  /** `pos`: where the row stood in the formula's one list then (0 = top), as the inbox had it, near enough. */
  rows: { x: Features; weight: number; open: Opened | null; chosen: boolean; sent?: boolean; pos?: number; mail?: boolean }[];
}

/** How you first got to a conversation after a moment: the source, its inbox row then, and how long after (ms). */
export interface Opened {
  /** A meaningful visit after searching for a chat outside the first ten inbox rows. */
  sought?: boolean;
  source: string;
  rank: number | null;
  after?: number;
}

/** What a fit can be told: the pull to the prior, the position correction and its cap, and the horizon. */
export interface FitOptions {
  lambda?: Record<Feature, number>;
  eta?: number;
  cap?: number;
  /** Only opens this soon count (the moments must have been built with at least this horizon). */
  horizon?: number;
  /**
   * Fit the examination curve too: a position-based click model (P(open from the inbox) = examination(position) ×
   * the open chance), fitted by alternating the two, `rounds` times (curveFit). 'ipw' weights an inbox open by
   * 1/examination, as the guess does; 'em' instead takes a row not opened as a chance that it was wanted but not
   * seen (regression-EM, Wang et al. 2018).
   */
  curve?: 'ipw' | 'em';
  rounds?: number;
  /** False: skip working out how sure it is (the replay's grid, which never explores). */
  cov?: boolean;
  /** Features whose `open` and `send` weights may not fall below the prior's (`FLOORED`). */
  floor?: readonly Feature[];
  /** Features whose `open` and `send` weights may not rise above the prior's (`CEILED`). */
  ceil?: readonly Feature[];
}

/** Fit both chances from the moments, starting from the prior. `eta` is the position correction (`examination`). */
export function fitRank(moments: readonly Moment[], at: number, o: FitOptions = {}): RankModel {
  return drain(fitRankSteps(moments, at, o));
}

/** How the hub fits: the examination curve fitted to your opens, each inbox open weighted by 1/examination, and the sign constraints. */
export const FIT: FitOptions = { eta: EXAMINATION_ETA, curve: 'ipw', floor: FLOORED, ceil: CEILED };

/** One row as the fit sees it: opened within the horizon or not, and where it stood. */
export interface FitRow {
  x: Features;
  w: number;
  opened: Opened | null;
  pos: number | null;
}

/** `fitRank` in steps. */
export function* fitRankSteps(moments: readonly Moment[], at: number, o: FitOptions = {}): Generator<undefined, RankModel> {
  const rows: FitRow[] = [];
  const send: RankRow[] = [];
  const horizon = o.horizon ?? HORIZON;
  for (const m of moments)
    for (const r of m.rows) {
      rows.push({ x: r.x, w: r.weight, opened: r.open && (r.open.after ?? 0) <= horizon ? r.open : null, pos: r.pos ?? null });
      if (r.chosen && r.sent !== undefined) send.push({ x: r.x, y: r.sent ? 1 : 0, w: 1 });
    }
  // The guess first: an inbox open counts 1/examination times.
  let labelled = rows.map((r) => ({ x: r.x, y: r.opened ? 1 : 0, w: r.w * openWeight(r.opened, o.eta, o.cap) }));
  let open = yield* fitSteps(labelled, PRIOR.open, o.lambda, 25, o.floor, o.ceil);
  let curve: number[] | null = null;
  let curveFrom = 0;
  if (o.curve && rows.length) {
    for (let i = 0; i < (o.rounds ?? 2); i++) {
      ({ curve, from: curveFrom } = curveFit(rows, open));
      yield;
      labelled = o.curve === 'ipw' ? rows.map((r) => ({ x: r.x, y: r.opened ? 1 : 0, w: r.w * openWeight(r.opened, o.eta, o.cap, curve) })) : emRows(rows, open, curve);
      open = yield* fitSteps(labelled, PRIOR.open, o.lambda, 25, o.floor, o.ceil);
    }
  }
  const sendW = send.length ? yield* fitSteps(send, PRIOR.send, o.lambda, 25, o.floor, o.ceil) : { ...PRIOR.send };
  const lambda = o.lambda ?? LAMBDA;
  // An open is a row of every moment in the horizon before it, so the rows say it several times over: the open
  // chance is as sure as that many fewer rows make it (the send chance has one row per open).
  const repeat = Math.max(1, rows.filter((r) => r.opened).length / Math.max(1, moments.length));
  const cov =
    o.cov === false
      ? null
      : {
          features: FEATURES.filter((f) => lambda[f] !== Infinity),
          open: (yield* posteriorSteps(labelled, open, lambda)).map((row) => row.map((v) => Number((v * repeat).toPrecision(5)))),
          send: yield* posteriorSteps(send, sendW, lambda),
          repeat: Math.round(repeat * 100) / 100,
        };
  return {
    open,
    send: sendW,
    fitAt: at,
    moments: moments.length,
    rows: rows.length,
    ...(curve ? { curve, curveFrom } : {}),
    ...(cov ? { cov } : {}),
  };
}

// ------------------------------------------------------------------ exploring (Thompson sampling)

/**
 * How sure the fit is of its weights: near the fit they are about Gaussian (Laplace), the L2 pull being a Gaussian
 * prior, with covariance the inverse of the Hessian there, Σᵢ wᵢ pᵢ(1 − pᵢ) xᵢxᵢᵀ + diag(λ). Over the features the fit
 * moves. In steps: the hub pauses between them.
 */
export function* posteriorSteps(rows: readonly RankRow[], w: Weights, lambda: Record<Feature, number> = LAMBDA): Generator<undefined, number[][]> {
  const free = FEATURES.filter((f) => lambda[f] !== Infinity);
  const k = free.length;
  const H = free.map((f, i) => free.map((_, j) => (i === j ? lambda[f] : 0)));
  const x = new Array<number>(k);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const p = sigmoid(dot(w, r.x));
    const c = r.w * p * (1 - p);
    for (let a = 0; a < k; a++) x[a] = r.x[free[a]];
    for (let a = 0; a < k; a++) {
      if (!x[a]) continue;
      const ca = c * x[a];
      for (let b = a; b < k; b++) H[a][b] += ca * x[b];
    }
    if (i % 2000 === 1999) yield;
  }
  for (let a = 0; a < k; a++) for (let b = 0; b < a; b++) H[a][b] = H[b][a];
  return invertSPD(H).map((row) => row.map((v) => Number(v.toPrecision(5))));
}

/** The inverse of a symmetric positive-definite matrix, by Cholesky. */
export function invertSPD(A: readonly number[][]): number[][] {
  const n = A.length;
  const L = A.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      L[i][j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j][j];
    }
  // Solve L Lᵀ X = I a column at a time.
  const inv = A.map(() => new Array<number>(n).fill(0));
  for (let c = 0; c < n; c++) {
    const y = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      let s = i === c ? 1 : 0;
      for (let k = 0; k < i; k++) s -= L[i][k] * y[k];
      y[i] = s / L[i][i];
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = y[i];
      for (let k = i + 1; k < n; k++) s -= L[k][i] * inv[k][c];
      inv[i][c] = s / L[i][i];
    }
  }
  return inv;
}

/** How uncertain one row's logit is: sqrt(xᵀΣx). */
export function spread(features: readonly Feature[], cov: readonly number[][], f: Features): number {
  let s = 0;
  for (let a = 0; a < features.length; a++) {
    const xa = f[features[a]];
    if (!xa) continue;
    for (let b = 0; b < features.length; b++) s += xa * cov[a][b] * f[features[b]];
  }
  return Math.sqrt(Math.max(0, s));
}

/** A draw is never more than this many standard deviations from the fit: exploring lifts a row, it never flings it. */
export const Z_CLIP = 2;
/** A new draw for every conversation this often, and at every refit. */
export const EXPLORE_EPOCH = 30 * 60_000;
/** How far the sample may stray, as a share of the uncertainty: the replay's cost rule sets it (docs/inbox.md). */
export const EXPLORE_SCALE = 1;
/**
 * The least spread a sample moves a row's open log-odds by. As opens pile up the fit grows sure of every row and the
 * sample stops straying, so the order would settle into the mean; the floor keeps gentle movement in it (~6 pt p95)
 * without flinging stale chats above active DMs (docs/inbox.md, "Exploring").
 */
export const EXPLORE_FLOOR = 0.2;

/** Which draw holds now: changes at a refit and every EXPLORE_EPOCH. */
export const epochOf = (m: Pick<RankModel, 'fitAt'>, now: number) => `${m.fitAt ?? 0}:${Math.floor(now / EXPLORE_EPOCH)}`;

/**
 * Two standard normal draws for one key (the conversation and the epoch), clipped to ±Z_CLIP: the same key gives the
 * same draws, so a row keeps its place between live updates and moves only when the epoch does.
 */
export function drawZ(key: string): { open: number; send: number } {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  // mulberry32
  let a = h >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const u1 = Math.max(rand(), 1e-12);
  const u2 = rand();
  const r = Math.sqrt(-2 * Math.log(u1));
  const clip = (z: number) => Math.max(-Z_CLIP, Math.min(Z_CLIP, z));
  return { open: clip(r * Math.cos(2 * Math.PI * u2)), send: clip(r * Math.sin(2 * Math.PI * u2)) };
}

/**
 * The E-step of regression-EM: a row opened is wanted; a row not opened was either not wanted or wanted and not
 * seen, so it counts as wanted with the chance (1 − e)·p / (1 − e·p), e its examination, p the open chance now.
 */
function emRows(rows: readonly FitRow[], w: Weights, curve: readonly number[]): RankRow[] {
  return rows.map((r) => {
    if (r.opened) return { x: r.x, y: 1, w: r.w };
    const e = r.pos == null ? 1 : examination(r.pos, 0, curve);
    const p = sigmoid(dot(w, r.x));
    return { x: r.x, y: ((1 - e) * p) / (1 - e * p), w: r.w };
  });
}

/**
 * The examination curve that best explains where your inbox opens came from, given the open chance `w`: per bucket,
 * the e that makes the opens there as likely as possible when each row is opened with e × p (rows opened from
 * elsewhere say nothing about the inbox and are left out). Then relative to the top row, pulled toward the guess
 * by CURVE_PRIOR opens per bucket, never rising further down, and between EXAM_FLOOR and 1.
 */
export function curveFit(rows: readonly FitRow[], w: Weights): { curve: number[]; from: number } {
  const n = EXAM_AT.length;
  const opens = new Array<number>(n).fill(0);
  const ps: { p: number; w: number }[][] = Array.from({ length: n }, () => []);
  let from = 0;
  for (const r of rows) {
    if (r.opened?.source === 'inbox' && r.opened.rank != null) {
      opens[bucketOf(r.opened.rank)] += r.w;
      from++;
    } else if (!r.opened && r.pos != null) ps[bucketOf(r.pos)].push({ p: sigmoid(dot(w, r.x)), w: r.w });
  }
  // Per bucket, the e where opens/e = Σ p/(1 − e·p) over the rows not opened (decreasing in e: bisect).
  const raw = opens.map((c, b) => {
    if (!c || !ps[b].length) return null;
    const maxP = Math.max(...ps[b].map((x) => x.p));
    let lo = 1e-6;
    let hi = Math.min(50, 0.999 / maxP);
    for (let k = 0; k < 50; k++) {
      const e = (lo + hi) / 2;
      const g = c / e - ps[b].reduce((a, x) => a + (x.w * x.p) / (1 - e * x.p), 0);
      if (g > 0) lo = e;
      else hi = e;
    }
    return (lo + hi) / 2;
  });
  const top = raw[0];
  const est = raw.map((e, b) => (e == null || !top ? GUESSED_CURVE[b] : e / top));
  const weight = opens.map((c) => c + CURVE_PRIOR);
  const pulled = est.map((e, b) => (opens[b] * e + CURVE_PRIOR * GUESSED_CURVE[b]) / weight[b]);
  const curve = decreasing(pulled, weight).map((e, b) => (b === 0 ? 1 : Math.round(Math.max(EXAM_FLOOR, Math.min(1, e)) * 1000) / 1000));
  return { curve, from };
}

/** The closest sequence that never rises (pool adjacent violators), each value counting `w` times. */
export function decreasing(v: readonly number[], w: readonly number[]): number[] {
  const blocks: { v: number; w: number; n: number }[] = [];
  v.forEach((x, i) => {
    blocks.push({ v: x, w: w[i], n: 1 });
    while (blocks.length > 1 && blocks[blocks.length - 2].v < blocks[blocks.length - 1].v) {
      const b = blocks.pop()!;
      const a = blocks[blocks.length - 1];
      a.v = (a.v * a.w + b.v * b.w) / (a.w + b.w || 1);
      a.w += b.w;
      a.n += b.n;
    }
  });
  return blocks.flatMap((b) => new Array<number>(b.n).fill(b.v));
}

/**
 * How much a row that was opened counts: an open from an inbox row far down says more than one from the top,
 * since you were less likely to see it there (inverse propensity, capped). `curve`: a fitted one, else the guess.
 */
export function openWeight(open: Opened | null, eta = EXAMINATION_ETA, cap = MAX_IPW, curve?: readonly number[] | null): number {
  if (open?.source === 'search' && open.sought) return Math.min(cap, 1.5);
  if (!open || open.source !== 'inbox' || open.rank == null) return 1;
  return Math.min(cap, 1 / examination(open.rank, eta, curve));
}

export { logit, sigmoid };
