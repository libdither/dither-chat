/**
 * Hierarchical Empirical-Bayes visit duration estimator (`timecost.ts`).
 *
 * Predicts how many minutes a visit to a conversation will take — separately for read-only visits (`sent = 0`) and
 * reply visits (`sent > 0`) — from `visit.active` history and metadata only (never message text).
 *
 * Shrinkage strengths are estimated directly from the data's variance components (within-conversation noise sigma_w^2
 * vs between-conversation variance tau_c^2, falling back to cold-start priors only until enough visits exist), with
 * four hierarchical levels:
 *
 *   global shape -> person-graph neighborhood K(u, .) -> person -> conversation
 *
 * plus a small L2-regularized context/backlog adjustment (phone vs desktop, unread burst since last visit, owed flag).
 * Returns both expected minutes (for budget math) and median minutes (for human-readable UI badges), plus calibrated
 * predictive uncertainty `sigmaLog` for Weitzman option value and EVOI.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { formatEstTime } from '@dither-chat/protocol';
import { smoothOverNeighbors, type GraphPriors, type NeighborObservation } from './graph-priors.ts';

export { formatEstTime };

type Row = Record<string, any>;

const DAY = 86_400_000;
const HALF_LIFE_MS = 30 * DAY;
const MIN_ACTIVE_S = 3;
const MAX_READ_MIN = 15;
const MAX_REPLY_MIN = 30;
/** Minimum visits of a mode before Empirical-Bayes variance components override cold-start priors. */
const MIN_EB_VISITS = 40;

type TimeShape = 'direct' | 'group' | 'channel' | 'mail' | 'notice';
const timeShape = (shape: P.Shape | string): TimeShape =>
  shape === 'direct' || shape === 'group' || shape === 'mail' || shape === 'notice' ? shape : 'channel';

export interface VisitObs {
  conversationId: string;
  personKey: string | null;
  shape: P.Shape | string;
  /** Active dwell time in seconds. */
  activeSec: number;
  /** True when the user sent at least one message during the visit. */
  replied: boolean;
  /** Visit start timestamp (ms). */
  at: number;
  /** True when opened on a phone layout/device. */
  phone?: boolean;
  /** Approximate unread/new messages waiting at visit start (optional). */
  unread?: number;
  /** Approximate unread characters waiting at visit start (SQLite length only, never text). */
  unreadChars?: number;
  /** Whether an owed reply was shown on the row (optional). */
  owed?: boolean;
}

export interface ModeStats {
  /** Global mean of log-minutes across all visits in this mode. */
  globalMean: number;
  /** Per-shape mean of log-minutes. */
  shapeMean: Record<TimeShape, number>;
  /** Empirical-Bayes within-conversation variance sigma_w^2. */
  sigmaWSq: number;
  /** Empirical-Bayes between-conversation variance tau_conv^2. */
  tauConvSq: number;
  /** Empirical-Bayes between-person variance tau_person^2. */
  tauPersonSq: number;
  /** Shrinkage pseudo-counts k_conv = sigma_w^2 / tau_conv^2, k_person = sigma_w^2 / tau_person^2. */
  kConv: number;
  kPerson: number;
  kNbr: number;
  /** Weighted decayed log-minute summaries per conversation and per person. */
  byConv: Map<string, { sum: number; w: number; n: number }>;
  byPerson: Map<string, { sum: number; w: number; n: number }>;
  /** Pre-built observation map for graph-priors smoothOverNeighbors. */
  personObs: Map<string, NeighborObservation>;
  /** Context/backlog ridge weights [phone, log1p(unread), log1p(unreadChars/200), owed] on centered residuals. */
  ctxWeights: [number, number, number, number];
  /** Weighted training means of the 4 context features (centered so context never drifts the global mean). */
  ctxMeans: [number, number, number, number];
  /** Total visits fitted in this mode. */
  n: number;
}

export interface TimeCostModel {
  read: ModeStats;
  reply: ModeStats;
  fittedAt: number;
}

interface TimePredictInput {
  conversationId: string;
  personKey?: string | null;
  shape: P.Shape | string;
  phone?: boolean;
  unread?: number;
  unreadChars?: number;
  owed?: boolean;
  /** Optional probability of opening (0..1) and replying given open (0..1) for combined expectedMin. */
  pOpen?: number;
  pReply?: number;
}

interface TimeEstimate {
  /** Expected read-only duration in minutes (log-normal mean, capped). */
  readMin: number;
  /** Median read-only duration in minutes (exp(mu), outlier-robust for UI badges). */
  readMedianMin: number;
  /** Expected reply-visit duration in minutes (log-normal mean, capped). */
  replyMin: number;
  /** Median reply-visit duration in minutes. */
  replyMedianMin: number;
  /** Log-space predictive mean and std for read and reply (for NLL evaluation & Weitzman variance). */
  readLogMu: number;
  readLogSigma: number;
  replyLogMu: number;
  replyLogSigma: number;
  /** Combined expected minutes = pOpen * readMin + pReply * max(0, replyMin - readMin). */
  expectedMin: number;
  /** Effective observation count backing this conversation's read & reply estimates. */
  readEffN: number;
  replyEffN: number;
}

interface FitTimeOptions {
  /** Reference timestamp for recency decay (default: max obs.at or Date.now()). */
  now?: number;
  /** Disable graph-neighborhood smoothing (for ablations). */
  useGraph?: boolean;
  /** Disable context/backlog ridge adjustment (for ablations). */
  useContext?: boolean;
  /** Override neighborhood prior weight (default: estimated from variance ratio). */
  kNbr?: number;
  /** L2 penalty for context ridge regression (default 15). */
  ctxL2?: number;
}

const COLD_READ_MU: Record<TimeShape, number> = {
  direct: Math.log(0.45),
  group: Math.log(0.3),
  channel: Math.log(0.25),
  mail: Math.log(0.65),
  notice: Math.log(0.25),
};
const COLD_REPLY_MU: Record<TimeShape, number> = {
  direct: Math.log(1.6),
  group: Math.log(1.0),
  channel: Math.log(1.0),
  mail: Math.log(2.5),
  notice: Math.log(0.8),
};

/** Solve a tiny symmetric positive-definite linear system A x = b by Gaussian elimination. */
function solveSmall(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-12) return new Array(n).fill(0);
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / (M[r][r] || 1e-12);
  }
  return x;
}

/** Empirical-Bayes variance components (within-group sigma_w^2 and between-group tau^2) from grouped samples. */
function varianceComponents(groups: Iterable<number[]>): { sigmaWSq: number; tauSq: number } {
  let ssWithin = 0;
  let dfWithin = 0;
  const means: { m: number; n: number }[] = [];
  for (const xs of groups) {
    const n = xs.length;
    if (!n) continue;
    const m = xs.reduce((a, b) => a + b, 0) / n;
    means.push({ m, n });
    if (n >= 2) {
      for (const x of xs) ssWithin += (x - m) ** 2;
      dfWithin += n - 1;
    }
  }
  const sigmaWSq = dfWithin >= 5 ? Math.max(0.15, Math.min(3.5, ssWithin / dfWithin)) : 0.9;
  if (means.length < 3) return { sigmaWSq, tauSq: 0.25 };
  // Weighted between-group ANOVA estimator (DerSimonian-Laird / random-effects moments).
  const N = means.reduce((s, g) => s + g.n, 0);
  const grand = means.reduce((s, g) => s + g.n * g.m, 0) / (N || 1);
  const Q = means.reduce((s, g) => s + g.n * (g.m - grand) ** 2, 0);
  const sumNSq = means.reduce((s, g) => s + g.n * g.n, 0);
  const cDen = N - sumNSq / (N || 1);
  const rawTau = cDen > 0 ? (Q - (means.length - 1) * sigmaWSq) / cDen : 0.25;
  const tauSq = Math.max(0.03, Math.min(2.0, rawTau));
  return { sigmaWSq, tauSq };
}

function fitMode(obs: readonly VisitObs[], cold: Record<TimeShape, number>, now: number, priors: GraphPriors | null | undefined, opts: FitTimeOptions): ModeStats {
  const byConv = new Map<string, { sum: number; w: number; n: number }>();
  const byPerson = new Map<string, { sum: number; w: number; n: number }>();
  const rawConv = new Map<string, number[]>();
  const rawPerson = new Map<string, number[]>();
  const shapeSum: Record<TimeShape, number> = { direct: 0, group: 0, channel: 0, mail: 0, notice: 0 };
  const shapeW: Record<TimeShape, number> = { direct: 0, group: 0, channel: 0, mail: 0, notice: 0 };
  let totalSum = 0;
  let totalW = 0;

  for (const o of obs) {
    const z = Math.log(Math.max(MIN_ACTIVE_S, o.activeSec) / 60);
    const age = Math.max(0, now - o.at);
    const w = 0.5 ** (age / HALF_LIFE_MS);
    const sh = timeShape(o.shape);
    totalSum += w * z;
    totalW += w;
    shapeSum[sh] += w * z;
    shapeW[sh] += w;
    let c = byConv.get(o.conversationId);
    if (!c) byConv.set(o.conversationId, (c = { sum: 0, w: 0, n: 0 }));
    c.sum += w * z;
    c.w += w;
    c.n += 1;
    let rc = rawConv.get(o.conversationId);
    if (!rc) rawConv.set(o.conversationId, (rc = []));
    rc.push(z);
    if (o.personKey) {
      let p = byPerson.get(o.personKey);
      if (!p) byPerson.set(o.personKey, (p = { sum: 0, w: 0, n: 0 }));
      p.sum += w * z;
      p.w += w;
      p.n += 1;
      let rp = rawPerson.get(o.personKey);
      if (!rp) rawPerson.set(o.personKey, (rp = []));
      rp.push(z);
    }
  }

  const coldGlobal = (cold.direct + cold.group + cold.channel) / 3;
  const globalMean = totalW > 0 ? (totalSum + 3 * coldGlobal) / (totalW + 3) : coldGlobal;
  const shapeMean: Record<TimeShape, number> = {
    direct: (shapeSum.direct + 3 * cold.direct) / (shapeW.direct + 3),
    group: (shapeSum.group + 3 * cold.group) / (shapeW.group + 3),
    channel: (shapeSum.channel + 3 * cold.channel) / (shapeW.channel + 3),
    mail: (shapeSum.mail + 3 * cold.mail) / (shapeW.mail + 3),
    notice: (shapeSum.notice + 3 * cold.notice) / (shapeW.notice + 3),
  };

  let sigmaWSq = 0.9;
  let tauConvSq = 0.25;
  let tauPersonSq = 0.22;
  if (obs.length >= MIN_EB_VISITS) {
    const vc = varianceComponents(rawConv.values());
    sigmaWSq = vc.sigmaWSq;
    tauConvSq = vc.tauSq;
    const vp = varianceComponents(rawPerson.values());
    tauPersonSq = Math.max(0.03, vp.tauSq);
  }
  const kConv = Math.max(1, Math.min(25, sigmaWSq / tauConvSq));
  const kPerson = Math.max(1, Math.min(25, sigmaWSq / tauPersonSq));
  const kNbr = opts.kNbr ?? Math.max(1.5, Math.min(12, kPerson * 0.6));

  const personObs = new Map<string, NeighborObservation>();
  for (const [k, p] of byPerson) {
    if (p.w > 0) personObs.set(k, { mean: p.sum / p.w, weight: p.w });
  }

  const stats: ModeStats = {
    globalMean,
    shapeMean,
    sigmaWSq,
    tauConvSq,
    tauPersonSq,
    kConv,
    kPerson,
    kNbr,
    byConv,
    byPerson,
    personObs,
    ctxWeights: [0, 0, 0, 0],
    ctxMeans: [0, 0, 0, 0],
    n: obs.length,
  };

  // Fit L2-regularized context adjustment on centered features [phone, log1p(unread), log1p(unreadChars/200), owed].
  if (opts.useContext !== false && obs.length >= MIN_EB_VISITS) {
    const l2 = opts.ctxL2 ?? 30;
    const xs: [number, number, number, number][] = [];
    const ws: number[] = [];
    const rs: number[] = [];
    const mean = [0, 0, 0, 0];
    let wSum = 0;
    const ordered = [...obs].sort((a, b) => a.at - b.at);
    for (const o of ordered) {
      const z = Math.log(Math.max(MIN_ACTIVE_S, o.activeSec) / 60);
      const age = Math.max(0, now - o.at);
      const w = 0.5 ** (age / HALF_LIFE_MS);
      const base = predictModeBase(stats, o.conversationId, o.personKey, o.shape, opts.useGraph === false ? null : priors).mu;
      const x: [number, number, number, number] = [o.phone ? 1 : 0, Math.log1p(Math.max(0, o.unread ?? 0)), Math.log1p(Math.max(0, o.unreadChars ?? 0) / 200), o.owed ? 1 : 0];
      xs.push(x);
      ws.push(w);
      rs.push(z - base);
      wSum += w;
      for (let i = 0; i < 4; i++) mean[i] += w * x[i];
    }
    if (wSum > 0) for (let i = 0; i < 4; i++) mean[i] /= wSum;
    stats.ctxMeans = [mean[0], mean[1], mean[2], mean[3]];
    const A = Array.from({ length: 4 }, (_, i) => Array.from({ length: 4 }, (_, j) => (i === j ? l2 : 0)));
    const b = [0, 0, 0, 0];
    for (let idx = 0; idx < xs.length; idx++) {
      const w = ws[idx];
      const r = rs[idx];
      const xc = [xs[idx][0] - mean[0], xs[idx][1] - mean[1], xs[idx][2] - mean[2], xs[idx][3] - mean[3]];
      for (let i = 0; i < 4; i++) {
        b[i] += w * xc[i] * r;
        for (let j = 0; j < 4; j++) A[i][j] += w * xc[i] * xc[j];
      }
    }
    const wCtx = solveSmall(A, b);
    const cand: [number, number, number, number] = [
      Math.max(-1.2, Math.min(1.2, wCtx[0])),
      Math.max(-0.5, Math.min(0.8, wCtx[1])),
      Math.max(-0.5, Math.min(0.8, wCtx[2])),
      Math.max(-0.8, Math.min(1.0, wCtx[3])),
    ];
    // Empirical-Bayes / held-out temporal gate: only keep context adjustment when it beats zero on the newest 25% of training visits.
    const split = Math.floor(xs.length * 0.75);
    if (xs.length - split >= 20) {
      let se0 = 0;
      let se1 = 0;
      // Fit on the earlier 75% to evaluate honestly on the newer 25%.
      const A75 = Array.from({ length: 4 }, (_, i) => Array.from({ length: 4 }, (_, j) => (i === j ? l2 : 0)));
      const b75 = [0, 0, 0, 0];
      for (let idx = 0; idx < split; idx++) {
        const w = ws[idx];
        const r = rs[idx];
        const xc = [xs[idx][0] - mean[0], xs[idx][1] - mean[1], xs[idx][2] - mean[2], xs[idx][3] - mean[3]];
        for (let i = 0; i < 4; i++) {
          b75[i] += w * xc[i] * r;
          for (let j = 0; j < 4; j++) A75[i][j] += w * xc[i] * xc[j];
        }
      }
      const w75 = solveSmall(A75, b75);
      for (let idx = split; idx < xs.length; idx++) {
        const r = rs[idx];
        const pred =
          w75[0] * (xs[idx][0] - mean[0]) +
          w75[1] * (xs[idx][1] - mean[1]) +
          w75[2] * (xs[idx][2] - mean[2]) +
          w75[3] * (xs[idx][3] - mean[3]);
        se0 += r * r;
        se1 += (r - pred) * (r - pred);
      }
      if (se1 < se0 * 0.995) stats.ctxWeights = cand;
    } else {
      stats.ctxWeights = cand;
    }
  }

  return stats;
}

/** Hierarchical mean and predictive variance before context features. */
function predictModeBase(
  m: ModeStats,
  conversationId: string,
  personKey: string | null | undefined,
  shape: P.Shape | string,
  priors: GraphPriors | null | undefined,
): { mu: number; varPred: number; effN: number } {
  const sh = timeShape(shape);
  const shMu = m.shapeMean[sh] ?? m.globalMean;

  // Level 2: graph neighborhood prior (for personKey, excluding self via K(u, v)).
  const nbr = priors && personKey ? smoothOverNeighbors(priors, personKey, m.personObs, shMu, m.kNbr) : { value: shMu, effectiveN: 0 };

  // Level 3: person-level shrinkage toward neighborhood prior.
  const p = personKey ? m.byPerson.get(personKey) : undefined;
  const pMu = p && p.w > 0 ? (p.sum + m.kPerson * nbr.value) / (p.w + m.kPerson) : nbr.value;

  // Level 4: conversation-level shrinkage toward person (or neighborhood/shape) prior.
  const c = m.byConv.get(conversationId);
  const mu = c && c.w > 0 ? (c.sum + m.kConv * pMu) / (c.w + m.kConv) : pMu;

  // Effective precision combines local conv weight, person weight, and attenuated neighborhood weight.
  const effN = (c?.w ?? 0) + 0.5 * Math.max(0, (p?.w ?? 0) - (c?.w ?? 0)) + 0.25 * nbr.effectiveN;
  const epistemicVar = m.tauConvSq / (1 + effN / Math.max(1, m.kConv));
  return { mu, varPred: m.sigmaWSq + epistemicVar, effN };
}

/** Fit the read-only and reply duration models from historical visits. */
export function fitTimeCost(visits: readonly VisitObs[], priors?: GraphPriors | null, opts: FitTimeOptions = {}): TimeCostModel {
  const now = opts.now ?? (visits.length ? Math.max(...visits.map((v) => v.at)) : Date.now());
  const readObs: VisitObs[] = [];
  const replyObs: VisitObs[] = [];
  for (const v of visits) {
    if (!(v.activeSec > 0)) continue;
    if (v.replied) replyObs.push(v);
    else readObs.push(v);
  }
  return {
    read: fitMode(readObs, COLD_READ_MU, now, priors, opts),
    reply: fitMode(replyObs, COLD_REPLY_MU, now, priors, opts),
    fittedAt: now,
  };
}

/** Predict read-only, reply, and combined expected visit minutes for a conversation. */
export function predictTimeCost(model: TimeCostModel, input: TimePredictInput, priors?: GraphPriors | null): TimeEstimate {
  const x0 = input.phone !== undefined ? (input.phone ? 1 : 0) : null;
  const x1 = input.unread !== undefined ? Math.log1p(Math.max(0, input.unread)) : null;
  const x2 = input.unreadChars !== undefined ? Math.log1p(Math.max(0, input.unreadChars) / 200) : null;
  const x3 = input.owed !== undefined ? (input.owed ? 1 : 0) : null;

  const rBase = predictModeBase(model.read, input.conversationId, input.personKey, input.shape, priors);
  const rm = model.read.ctxMeans;
  const readLogMu =
    rBase.mu +
    (x0 !== null ? model.read.ctxWeights[0] * (x0 - rm[0]) : 0) +
    (x1 !== null ? model.read.ctxWeights[1] * (x1 - rm[1]) : 0) +
    (x2 !== null ? model.read.ctxWeights[2] * (x2 - rm[2]) : 0) +
    (x3 !== null ? model.read.ctxWeights[3] * (x3 - rm[3]) : 0);
  const readLogSigma = Math.sqrt(Math.max(0.05, rBase.varPred));
  const readMedianMin = Math.min(MAX_READ_MIN, Math.exp(readLogMu));
  const readMin = Math.min(MAX_READ_MIN, Math.exp(readLogMu + 0.5 * rBase.varPred));

  const yBase = predictModeBase(model.reply, input.conversationId, input.personKey, input.shape, priors);
  const ym = model.reply.ctxMeans;
  const replyLogMu =
    yBase.mu +
    (x0 !== null ? model.reply.ctxWeights[0] * (x0 - ym[0]) : 0) +
    (x1 !== null ? model.reply.ctxWeights[1] * (x1 - ym[1]) : 0) +
    (x2 !== null ? model.reply.ctxWeights[2] * (x2 - ym[2]) : 0) +
    (x3 !== null ? model.reply.ctxWeights[3] * (x3 - ym[3]) : 0);
  const replyLogSigma = Math.sqrt(Math.max(0.05, yBase.varPred));
  const replyMedianMin = Math.min(MAX_REPLY_MIN, Math.exp(replyLogMu));
  const replyMin = Math.min(MAX_REPLY_MIN, Math.max(readMin, Math.exp(replyLogMu + 0.5 * yBase.varPred)));

  const pOpen = Math.max(0, Math.min(1, input.pOpen ?? 1));
  const pReply = Math.max(0, Math.min(1, input.pReply ?? 0));
  const expectedMin = pOpen * readMin + pReply * Math.max(0, replyMin - readMin);

  return {
    readMin: round2(readMin),
    readMedianMin: round2(readMedianMin),
    replyMin: round2(replyMin),
    replyMedianMin: round2(replyMedianMin),
    readLogMu,
    readLogSigma,
    replyLogMu,
    replyLogSigma,
    expectedMin: round2(expectedMin),
    readEffN: round2(rBase.effN),
    replyEffN: round2(yBase.effN),
  };
}

/**
 * Load recent conversation visits from SQLite as `VisitObs` (metadata only — never message text).
 * Fast indexed read over `visit(start_at)`; skips very short pass-throughs (< MIN_ACTIVE_S).
 */
export function loadVisitObs(db: Database, opts: { since?: number; until?: number } = {}): VisitObs[] {
  const since = opts.since ?? 0;
  const until = opts.until ?? Number.MAX_SAFE_INTEGER;
  const selfIds = new Set<string>(
    (
      db
        .query(
          `SELECT self_identity AS id FROM account WHERE self_identity IS NOT NULL
           UNION SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1`,
        )
        .all() as Row[]
    ).map((r) => r.id as string),
  );
  const dmPeer = new Map<string, string>();
  for (const [cid, iid, pid] of db
    .query(
      `SELECT p.conversation_id, p.identity_id, i.person_id
       FROM participant p
       JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct'
       JOIN identity i ON i.id = p.identity_id`,
    )
    .values() as [string, string, string | null][]) {
    if (!selfIds.has(iid)) dmPeer.set(cid, pid ?? iid);
  }
  const rows = db
    .query(
      `SELECT v.conversation_id AS cid, v.person_id AS pid, c.shape AS shape,
              v.active AS active, v.sent AS sent, v.start_at AS at,
              v.device_label AS dev, v.owed_shown AS owed
       FROM visit v
       JOIN conversation c ON c.id = v.conversation_id
       WHERE v.conversation_id IS NOT NULL
         AND v.active >= ?
         AND v.start_at >= ?
         AND v.start_at <= ?
       ORDER BY v.start_at ASC`,
    )
    .all(MIN_ACTIVE_S, since, until) as Row[];

  const out: VisitObs[] = [];
  for (const r of rows) {
    const cid = r.cid as string;
    const shape = (r.shape as string) || 'direct';
    const dev = String(r.dev ?? '').toLowerCase();
    const phone = dev.includes('phone') || dev.includes('android') || dev.includes('ios') || dev.includes('mobile');
    out.push({
      conversationId: cid,
      personKey: (r.pid as string | null) ?? (shape === 'direct' ? (dmPeer.get(cid) ?? null) : null),
      shape,
      activeSec: Number(r.active),
      replied: Number(r.sent) > 0,
      at: Number(r.at),
      phone,
      owed: Boolean(r.owed),
    });
  }

  // Mail & notice visits: learn reading and reply times for mail threads and notice groups alongside chats.
  const hasMail = !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_message'`).get();
  const mailSender = new Map<string, string>();
  if (hasMail) {
    for (const [tid, pid, iid] of db
      .query(
        `SELECT m.thread_id, i.person_id, i.id
         FROM mail_message m
         JOIN identity i ON i.network = 'email' AND i.native_id = lower(trim(m.from_addr))
         WHERE m.addressed != 'self' AND m.draft = 0 AND m.from_addr IS NOT NULL
         ORDER BY m.received_at ASC`,
      )
      .values() as [string, string | null, string][]) {
      mailSender.set(tid, pid ?? iid);
    }
  }
  const extraRows = db
    .query(
      `SELECT v.conversation_id AS cid, v.person_id AS pid, v.view AS view,
              v.active AS active, v.sent AS sent, v.start_at AS at,
              v.device_label AS dev, v.owed_shown AS owed
       FROM visit v
       WHERE v.conversation_id IS NOT NULL
         AND v.view IN ('mail', 'notices')
         AND v.active >= ?
         AND v.start_at >= ?
         AND v.start_at <= ?
       ORDER BY v.start_at ASC`,
    )
    .all(MIN_ACTIVE_S, since, until) as Row[];
  for (const r of extraRows) {
    const cid = r.cid as string;
    const shape: TimeShape = r.view === 'notices' || cid.startsWith('ntg_') ? 'notice' : 'mail';
    const dev = String(r.dev ?? '').toLowerCase();
    const phone = dev.includes('phone') || dev.includes('android') || dev.includes('ios') || dev.includes('mobile');
    out.push({
      conversationId: cid,
      personKey: (r.pid as string | null) ?? (shape === 'mail' ? (mailSender.get(cid) ?? null) : null),
      shape,
      activeSec: Number(r.active),
      replied: Number(r.sent) > 0,
      at: Number(r.at),
      phone,
      owed: Boolean(r.owed),
    });
  }
  if (extraRows.length) out.sort((a, b) => a.at - b.at);
  return out;
}

/** Log-normal negative log-likelihood of an observed duration (in seconds) under (mu, sigma) in log-minutes. */
export function logNormalNll(actualSec: number, mu: number, sigma: number): number {
  const z = Math.log(Math.max(MIN_ACTIVE_S, actualSec) / 60);
  const s = Math.max(0.1, sigma);
  return 0.5 * Math.log(2 * Math.PI * s * s) + ((z - mu) ** 2) / (2 * s * s);
}

const round2 = (x: number) => Math.round(x * 100) / 100;
