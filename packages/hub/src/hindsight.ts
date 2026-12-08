/**
 * Blind in-chat EVOI hindsight questions and Bayesian multiplier/pricing learner (Phase 3).
 *
 * Never sends notifications. Instead, attaches at most a few high-EVOI questions directly to
 * their relevant chats:
 *  - Computes exact Normal-Normal conjugate posteriors over log-multiplier theta = ln(m) per
 *    conversation and person (incorporating both `session_feedback` and existing `attn_answer`),
 *    plus L2-shrunk adjustments on inferred attention pricing (`switchLog`, `deskSwitchLog`).
 *  - Evaluates closed-form Expected Value of Information (EVOI in future endorsed minutes saved
 *    over 30 days, including attenuated graph-neighborhood spill via `GraphPriors`).
 *  - Reserves 20% of questions for a uniform random audit stratum (`sample_kind = 'uniform_audit'`)
 *    so Return on Attention (RoA) stays statistically unbiased while 80% do active learning.
 *  - Strictly blind: `pred_mult` is stored for calibration and NEVER returned before the user answers.
 *  - Dismissing a question raises the personal `askThresholdMin` bar immediately.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import type { GraphPriors, NeighborObservation } from './graph-priors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 86_400_000;
const HALF_LIFE_MS = 60 * DAY;

/** Prior variance on log-multiplier theta = ln(m) (std ~0.7 -> ~0.5x to ~2.0x). */
const PRIOR_VAR = 0.49;
/** Observation variance for an explicit hindsight session rating. */
const RATING_OBS_VAR = 0.25;
/** Observation variance for an indirect notification answer (worth / could_wait / louder / quieter). */
const ATTN_OBS_VAR = 0.55;
/** Maximum active pending questions across the inbox at once. */
const MAX_PENDING = 3;
/** Minimum dwell time (seconds) for a visit to be eligible for a session hindsight check. */
const MIN_SESSION_SEC = 45;
/** Cooldown before asking about the same conversation again (7 days). */
const CONV_COOLDOWN_MS = 7 * DAY;
/** Unbiased audit sampling probability (20% of eligible sessions). */
const AUDIT_PROB = 0.2;
/** Default personal EVOI threshold (endorsed minutes saved over 30d to justify a 5s inline question). */
const DEFAULT_ASK_BAR = 2.0;
const ASK_BAR_META = 'hindsight_ask_bar';

/** Rating -> target multiplier m (endorsed min / actual min). */
const SESSION_RATING_MULT: Record<'more' | 'worth' | 'less' | 'waste', number> = {
  more: 2.0,
  worth: 1.0,
  less: 0.4,
  waste: 0.1,
};

interface Posterior {
  mean: number;
  variance: number;
  n: number;
}

interface HindsightPricing {
  switchLog: number;
  deskSwitchLog: number;
}

export class Hindsight {
  private byConv = new Map<string, Posterior>();
  private byPerson = new Map<string, Posterior>();
  private neighborObs = new Map<string, NeighborObservation>();
  private pricing: HindsightPricing = { switchLog: 0, deskSwitchLog: 0 };
  private fittedAt = 0;
  private refreshedAt = 0;
  private askBar = DEFAULT_ASK_BAR;
  private answeredCount = 0;

  /** Optional non-blocking soft person-graph priors (closeness.ts `peekPriors`). */
  priorsOf?: () => GraphPriors | null;
  /** Called after answering or dismissing a question so the inbox updates immediately. */
  onChange?: (conversationId: string) => void;

  constructor(private db: Database) {
    this.loadAskBar();
    this.refit(Date.now());
  }

  private loadAskBar() {
    const r = this.db.query('SELECT value FROM meta WHERE key = ?').get(ASK_BAR_META) as { value: string } | null;
    const v = r ? Number(r.value) : NaN;
    if (Number.isFinite(v) && v >= 1.0 && v <= 20.0) this.askBar = v;
  }

  private saveAskBar() {
    this.db.query('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(ASK_BAR_META, String(round2(this.askBar)));
  }

  /** Current learned EVOI ask threshold in endorsed minutes. */
  get askThresholdMin(): number {
    return round2(this.askBar);
  }

  /** Total hindsight questions answered. */
  get answered(): number {
    return this.answeredCount;
  }

  /** Learned positive-preserving log adjustments on inferred attention pricing. */
  get priceParams(): HindsightPricing {
    return this.pricing;
  }

  /** Map of personKey -> neighbor log-multiplier observation for GraphPriors smoothing. */
  get neighborLogMult(): ReadonlyMap<string, NeighborObservation> {
    return this.neighborObs;
  }

  /** Recompute conjugate Normal-Normal posteriors from `session_feedback` and `attn_answer`. */
  refit(now = Date.now()) {
    const convAcc = new Map<string, { prec: number; sum: number; n: number }>();
    const personAcc = new Map<string, { prec: number; sum: number; n: number }>();

    const add = (map: Map<string, { prec: number; sum: number; n: number }>, key: string, y: number, w: number, obsVar: number) => {
      let s = map.get(key);
      if (!s) map.set(key, (s = { prec: 1 / PRIOR_VAR, sum: 0, n: 0 }));
      const p = w / obsVar;
      s.prec += p;
      s.sum += p * y;
      s.n += w;
    };

    // 1. Explicit hindsight ratings (primary signal)
    let swSum = 0, swPrec = 6; // L2 prior precision = 6 around 0
    let deskSum = 0, deskPrec = 6;
    let answered = 0;

    const fbRows = this.db
      .query(
        `SELECT kind, conversation_id AS cid, person_key AS pk, rating, rated_at
         FROM session_feedback
         WHERE rated_at IS NOT NULL AND rating IS NOT NULL`,
      )
      .all() as Row[];

    for (const r of fbRows) {
      answered++;
      const age = Math.max(0, now - Number(r.rated_at));
      const w = Math.pow(0.5, age / HALF_LIFE_MS);
      const rating = r.rating as P.HindsightRating;
      if (r.kind === 'session' && rating in SESSION_RATING_MULT) {
        const y = Math.log(SESSION_RATING_MULT[rating as keyof typeof SESSION_RATING_MULT]);
        add(convAcc, r.cid as string, y, w, RATING_OBS_VAR);
        if (r.pk) add(personAcc, r.pk as string, y, w * 0.75, RATING_OBS_VAR);
      } else if (r.kind === 'delay') {
        const y = rating === 'interrupt' ? 0.55 : -0.35;
        add(convAcc, r.cid as string, y, w * 0.7, RATING_OBS_VAR);
        if (r.pk) add(personAcc, r.pk as string, y, w * 0.5, RATING_OBS_VAR);
        // Delay answers also gently calibrate switch cost
        swPrec += w;
        swSum += w * (rating === 'interrupt' ? -0.3 : 0.25);
      }
    }

    // 2. Existing notification answers (`attn_answer`): carry over user's prior Louder/Quieter/Worth-it marks
    const ansRows = this.db
      .query(
        `SELECT a.answer, a.scope, a.at, m.conversation_id AS cid, COALESCE(i.person_id, m.author_id) AS pk, t.loud_view AS lv
         FROM attn_answer a
         JOIN message m ON m.id = a.message_id
         LEFT JOIN identity i ON i.id = m.author_id
         LEFT JOIN triage t ON t.message_id = a.message_id
         WHERE a.at >= ?`,
      )
      .all(now - 180 * DAY) as Row[];

    for (const r of ansRows) {
      const age = Math.max(0, now - Number(r.at));
      const w = Math.pow(0.5, age / HALF_LIFE_MS);
      const a = r.answer as string;
      let y: number | null = null;
      if (a === 'worth' || a === 'louder' || a === 'sound' || a === 'sooner' || a === 'should_alert') y = 0.45;
      else if (a === 'could_wait' || a === 'quieter' || a === 'shouldnt' || a === 'alert_wrong') y = -0.55;
      if (y !== null) {
        if (r.scope !== 'person') add(convAcc, r.cid as string, y, w, ATTN_OBS_VAR);
        if (r.pk) add(personAcc, r.pk as string, y, w * (r.scope === 'person' ? 1.0 : 0.5), ATTN_OBS_VAR);
      }
      // Calibrate switch cost from Worth it / Could have waited answers
      if (a === 'worth' || a === 'could_wait' || a === 'shouldnt') {
        const delta = a === 'worth' ? -0.25 : 0.35;
        let isDesk = false;
        if (r.lv) {
          try {
            const lv = JSON.parse(r.lv as string);
            isDesk = Array.isArray(lv.moment) && lv.moment.includes('desk');
          } catch {}
        }
        if (isDesk) {
          deskPrec += w;
          deskSum += w * delta;
        } else {
          swPrec += w;
          swSum += w * delta;
        }
      }
    }

    this.byConv.clear();
    for (const [k, s] of convAcc) this.byConv.set(k, { mean: clamp(s.sum / s.prec, -1.6, 0.9), variance: 1 / s.prec, n: s.n });

    this.byPerson.clear();
    this.neighborObs.clear();
    for (const [k, s] of personAcc) {
      const mean = clamp(s.sum / s.prec, -1.6, 0.9);
      this.byPerson.set(k, { mean, variance: 1 / s.prec, n: s.n });
      this.neighborObs.set(k, { mean, weight: s.n });
    }

    this.pricing = {
      switchLog: round3(clamp(swSum / swPrec, -0.8, 0.8)),
      deskSwitchLog: round3(clamp(deskSum / deskPrec, -0.8, 0.8)),
    };
    this.answeredCount = answered;
    this.fittedAt = now;
  }

  /** Posterior log-multiplier offset and variance for a conversation/person. */
  posteriorFor(conversationId: string, personKey: string | null, now = Date.now()): Posterior {
    if (now - this.fittedAt > 10 * MIN) this.refit(now);
    const c = this.byConv.get(conversationId);
    const p = personKey ? this.byPerson.get(personKey) : undefined;
    if (c && p) {
      // Combine conversation and person evidence with gentle precision pooling
      const pConv = 1 / c.variance - 1 / PRIOR_VAR;
      const pPers = (1 / p.variance - 1 / PRIOR_VAR) * 0.5;
      const prec = 1 / PRIOR_VAR + Math.max(0, pConv) + Math.max(0, pPers);
      const mean = clamp((c.mean * Math.max(0, pConv) + p.mean * Math.max(0, pPers)) / prec, -1.6, 0.9);
      return { mean, variance: 1 / prec, n: c.n + p.n * 0.5 };
    }
    if (c) return c;
    if (p) return { mean: p.mean * 0.7, variance: Math.min(PRIOR_VAR, p.variance + 0.08), n: p.n * 0.5 };
    return { mean: 0, variance: PRIOR_VAR, n: 0 };
  }

  /** Compute closed-form EVOI (endorsed minutes saved over 30d) and % uncertainty reduction for asking about a chat. */
  evoiOf(conversationId: string, personKey: string | null, actualMin: number, visits30d: number, now = Date.now()): { evoiMin: number; dropPct: number } {
    const post = this.posteriorFor(conversationId, personKey, now);
    const varBefore = post.variance;
    const varAfter = 1 / (1 / varBefore + 1 / RATING_OBS_VAR);
    const dropPct = Math.round(100 * Math.max(0, 1 - varAfter / varBefore));
    const stdGain = Math.sqrt(varBefore) - Math.sqrt(varAfter);
    // Graph neighborhood spill: learning about someone informs their soft peer circle
    const priors = this.priorsOf?.() ?? null;
    const nbrSpill = personKey && priors ? Math.min(6, (priors.neighbors.get(personKey)?.length ?? 0) * 0.25) : 0;
    const futureSessions = Math.max(2, visits30d) + nbrSpill;
    const evoiMin = round2(stdGain * Math.max(0.5, Math.min(12, actualMin)) * futureSessions * 0.45);
    return { evoiMin, dropPct };
  }

  /**
   * Scan recent completed visits and create at most MAX_PENDING blind in-chat questions.
   * Never sends notifications; 20% of newly generated eligible items use uniform audit sampling.
   */
  refreshQuestions(now = Date.now(), rand = Math.random): HindsightQuestionSummary[] {
    this.refreshedAt = now;
    // Expire unanswered questions older than 5 days so stale cards don't linger forever.
    this.db.query(`UPDATE session_feedback SET dismissed_at = ? WHERE rated_at IS NULL AND dismissed_at IS NULL AND created_at < ?`).run(now, now - 5 * DAY);

    const active = this.pendingSummary();
    if (active.length >= MAX_PENDING) return active;

    const recentAsked = new Set<string>(
      (this.db.query(`SELECT DISTINCT conversation_id AS cid FROM session_feedback WHERE created_at >= ?`).all(now - CONV_COOLDOWN_MS) as Row[]).map((r) => r.cid as string),
    );

    // Recent visits in the last 48h that lasted >= 45s (genuine interactions, not pass-through peeks)
    const candidates = this.db
      .query(
        `SELECT v.id AS visit_id, v.conversation_id AS cid, v.person_id AS pid, v.active AS active, v.start_at AS at,
                (SELECT count(*) FROM visit v2 WHERE v2.conversation_id = v.conversation_id AND v2.start_at >= ? AND v2.active >= 5) AS v30
         FROM visit v
         JOIN conversation c ON c.id = v.conversation_id
         WHERE v.conversation_id IS NOT NULL
           AND c.shape IN ('direct', 'group', 'channel', 'thread')
           AND v.active >= ?
           AND v.start_at >= ?
           AND v.start_at <= ?
         ORDER BY v.start_at DESC
         LIMIT 40`,
      )
      .all(now - 30 * DAY, MIN_SESSION_SEC, now - 2 * DAY, now - 5 * MIN) as Row[];

    const scored: { row: Row; actualMin: number; evoiMin: number; dropPct: number; predMult: number; audit: boolean }[] = [];
    const seenConv = new Set<string>(recentAsked);
    for (const r of candidates) {
      const cid = r.cid as string;
      if (seenConv.has(cid)) continue;
      seenConv.add(cid);
      const actualMin = round2(Number(r.active) / 60);
      const pk = (r.pid as string | null) ?? null;
      const post = this.posteriorFor(cid, pk, now);
      const { evoiMin, dropPct } = this.evoiOf(cid, pk, actualMin, Number(r.v30 ?? 1), now);
      const audit = rand() < AUDIT_PROB;
      if (audit || evoiMin >= this.askBar) {
        scored.push({ row: r, actualMin, evoiMin, dropPct, predMult: round3(Math.exp(post.mean)), audit });
      }
    }

    scored.sort((a, b) => b.evoiMin - a.evoiMin);
    const need = MAX_PENDING - active.length;
    const ins = this.db.query(
      `INSERT INTO session_feedback
         (id, kind, conversation_id, person_key, visit_id, actual_min, pred_mult, evoi_min, uncertainty_drop, sample_prob, sample_kind, created_at)
       VALUES (?, 'session', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const pick of scored.slice(0, need)) {
      const id = `sfb_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      ins.run(
        id,
        pick.row.cid as string,
        (pick.row.pid as string | null) ?? null,
        pick.row.visit_id as string,
        pick.actualMin,
        pick.predMult,
        pick.evoiMin,
        pick.dropPct,
        pick.audit ? AUDIT_PROB : 1.0,
        pick.audit ? 'uniform_audit' : 'active',
        now,
      );
      this.onChange?.(pick.row.cid as string);
    }
    return this.pendingSummary();
  }

  /** Compact map of conversationId -> { id, evoiMin, dropPct } for AttentionView (strictly blind). */
  pendingByConv(now = Date.now()): Map<string, { id: string; evoiMin: number; dropPct: number }> {
    if (now - this.refreshedAt > 15 * MIN) this.refreshQuestions(now);
    const m = new Map<string, { id: string; evoiMin: number; dropPct: number }>();
    for (const q of this.pendingSummary()) m.set(q.conversationId, { id: q.id, evoiMin: q.evoiMin, dropPct: q.dropPct });
    return m;
  }

  private pendingSummary(): HindsightQuestionSummary[] {
    return (
      this.db
        .query(
          `SELECT id, conversation_id AS cid, evoi_min, uncertainty_drop
           FROM session_feedback
           WHERE rated_at IS NULL AND dismissed_at IS NULL
           ORDER BY evoi_min DESC
           LIMIT ?`,
        )
        .all(MAX_PENDING) as Row[]
    ).map((r) => ({
      id: r.id as string,
      conversationId: r.cid as string,
      evoiMin: round1(Number(r.evoi_min)),
      dropPct: Math.round(Number(r.uncertainty_drop)),
    }));
  }

  /** Blind pending questions (optionally filtered to one conversation). Never includes `pred_mult`. */
  listPending(conversationId?: string): P.HindsightQuestion[] {
    const sql = conversationId
      ? `SELECT id, kind, conversation_id, actual_min, delay_min, evoi_min, uncertainty_drop, created_at
         FROM session_feedback
         WHERE rated_at IS NULL AND dismissed_at IS NULL AND conversation_id = ?
         ORDER BY evoi_min DESC LIMIT 1`
      : `SELECT id, kind, conversation_id, actual_min, delay_min, evoi_min, uncertainty_drop, created_at
         FROM session_feedback
         WHERE rated_at IS NULL AND dismissed_at IS NULL
         ORDER BY evoi_min DESC LIMIT ?`;
    const rows = (conversationId ? this.db.query(sql).all(conversationId) : this.db.query(sql).all(MAX_PENDING)) as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      kind: r.kind as 'session' | 'delay',
      conversationId: r.conversation_id as string,
      actualMin: round1(Number(r.actual_min)),
      ...(r.delay_min != null ? { delayMin: round1(Number(r.delay_min)) } : {}),
      evoiMin: round1(Number(r.evoi_min)),
      dropPct: Math.round(Number(r.uncertainty_drop)),
      createdAt: Number(r.created_at),
    }));
  }

  /** Record a user rating on a blind question, refit immediately, and reveal before -> after multiplier. */
  answer(id: string, rating: P.HindsightRating, now = Date.now()): P.HindsightAnswerResult | null {
    const row = this.db
      .query(`SELECT id, conversation_id AS cid, person_key AS pk, pred_mult, evoi_min FROM session_feedback WHERE id = ?`)
      .get(id) as Row | null;
    if (!row) return null;
    const beforeMult = round2(Number(row.pred_mult));
    this.db.query(`UPDATE session_feedback SET rating = ?, rated_at = ? WHERE id = ?`).run(rating, now, id);
    // Answering signals the EVOI bar wasn't too annoying: gently relax toward 1.5m floor.
    this.askBar = Math.max(1.5, this.askBar * 0.95);
    this.saveAskBar();
    this.refit(now);
    const afterPost = this.posteriorFor(row.cid as string, (row.pk as string | null) ?? null, now);
    const afterMult = round2(Math.exp(afterPost.mean));
    this.onChange?.(row.cid as string);
    return { ok: true, beforeMult, afterMult, evoiMin: round1(Number(row.evoi_min)) };
  }

  /** Dismiss/downrank a question and raise the personal EVOI ask threshold immediately. */
  dismiss(id: string, now = Date.now()): boolean {
    const row = this.db.query(`SELECT conversation_id AS cid, evoi_min FROM session_feedback WHERE id = ?`).get(id) as Row | null;
    if (!row) return false;
    this.db.query(`UPDATE session_feedback SET dismissed_at = ? WHERE id = ?`).run(now, id);
    // Dismissing teaches us this EVOI wasn't worth 5 seconds: raise bar smoothly.
    this.askBar = Math.min(12.0, Math.max(this.askBar * 1.25, Number(row.evoi_min) * 1.05));
    this.saveAskBar();
    this.onChange?.(row.cid as string);
    return true;
  }

  /** IPS-weighted Return on Attention (endorsed min / actual min) from rated session questions over last 30d. */
  roaSummary(now = Date.now()): { roa: number | null; n: number } {
    const rows = this.db
      .query(
        `SELECT actual_min, rating, sample_prob, sample_kind
         FROM session_feedback
         WHERE kind = 'session' AND rated_at IS NOT NULL AND rated_at >= ? AND rating IN ('more', 'worth', 'less', 'waste')`,
      )
      .all(now - 30 * DAY) as Row[];
    if (!rows.length) return { roa: null, n: 0 };
    // Prefer uniform audit rows once >= 5 exist; otherwise use IPS weighting across all rated sessions.
    const audit = rows.filter((r) => r.sample_kind === 'uniform_audit');
    const use = audit.length >= 5 ? audit : rows;
    let num = 0;
    let den = 0;
    for (const r of use) {
      const m = SESSION_RATING_MULT[r.rating as keyof typeof SESSION_RATING_MULT];
      const w = 1 / Math.max(0.05, Number(r.sample_prob));
      const t = Math.max(0.25, Number(r.actual_min));
      num += w * m * t;
      den += w * t;
    }
    return { roa: den > 0 ? round2(num / den) : null, n: rows.length };
  }
}

interface HindsightQuestionSummary {
  id: string;
  conversationId: string;
  evoiMin: number;
  dropPct: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const round1 = (x: number) => Math.round(x * 10) / 10;
const round2 = (x: number) => Math.round(x * 100) / 100;
const round3 = (x: number) => Math.round(x * 1000) / 1000;
