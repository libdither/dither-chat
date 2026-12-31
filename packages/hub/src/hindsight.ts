/**
 * Passive behavioral chat-worth estimator, top-bar worth breakdown, and on-demand blind hindsight ratings.
 *
 * Never sends notifications or nags the inbox. Instead:
 *  - Estimates every conversation's endorsed-value multiplier m = exp(theta) and posterior uncertainty
 *    passively from signals the hub already collects:
 *      1. Proactive opens vs notification-driven opens/bounces (`visit.source` / `visit.push_id` + `notification`),
 *      2. Two-way engagement & reply share (`message` over 60d),
 *      3. Social closeness bond (`bondsOf` via `closeness.ts`) & peer-graph neighborhood (`priorsOf`),
 *      4. Explicit rules (`Always alert`, `List only`, `Mute`) & past notification marks/answers (`attn_answer`).
 *  - Strong behavioral evidence tightens posterior variance so obvious chats (close friends, muted chatter)
 *    are confident without ever needing a question; genuine ambiguity (e.g. long passive dwell with zero replies)
 *    flags `highUncertainty = true` so the chat's top-bar worth menu lets you inspect the factors and optionally
 *    rate once to cut uncertainty immediately.
 *  - Reserves 20% of explicit ratings for unbiased Return on Attention (RoA) tracking alongside IPS weighting.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { bondAt, bondScale, groupBondAt } from './bonds.ts';
import { routed } from './loudlearn.ts';
import { overlapMs, readEffectiveGaps, readHubGaps } from './downtime.ts';
import { smoothOverNeighbors, type GraphPriors, type NeighborObservation } from './graph-priors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 86_400_000;
const HALF_LIFE_MS = 60 * DAY;

/** Prior variance on log-multiplier theta = ln(m) before behavioral or explicit evidence (std ~0.7). */
const PRIOR_VAR = 0.49;
/** Observation variance for an explicit hindsight session rating. */
const RATING_OBS_VAR = 0.22;
/** Observation variance for an indirect notification answer (worth / could_wait / louder / quieter). */
const ATTN_OBS_VAR = 0.55;
/** Maximum background pending questions kept at once (quiet fallback; no inbox nag). */
const MAX_PENDING = 1;
/** Minimum dwell time (seconds) for a visit to be eligible for a session hindsight check. */
const MIN_SESSION_SEC = 90;
/** Cooldown before generating another background prompt for the same conversation (14 days). */
const CONV_COOLDOWN_MS = 14 * DAY;
/** Unbiased audit sampling probability (20% of eligible sessions). */
const AUDIT_PROB = 0.2;
/** Default personal EVOI threshold (endorsed minutes saved over 30d). */
const DEFAULT_ASK_BAR = 6.0;
const ASK_BAR_META = 'hindsight_ask_bar';
/** Cache behavioral passive priors per conversation and author for 5 minutes. */
const BEH_CACHE_MS = 5 * MIN;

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

interface BehavioralEstimate {
  /** Base log-multiplier prior mean from topology + passive behavioral signals. */
  mean: number;
  /** Posterior variance after folding passive behavioral evidence (<= PRIOR_VAR). */
  variance: number;
  /** Effective passive pseudo-observation count. */
  evidence: number;
  /** True when passive dwell contradicts zero-reply behavior (genuinely ambiguous reading vs time sink). */
  ambiguousDwell: boolean;
  /** Recent completed dwell duration (minutes) if >= 0.75m in last 7d. */
  recentMin?: number;
  /** Human-readable factors for the top-bar worth breakdown popover. */
  factors: P.WorthFactor[];
  at: number;
}

export class Hindsight {
  private byConv = new Map<string, Posterior>();
  private byPerson = new Map<string, Posterior>();
  private explicitCountByConv = new Map<string, number>();
  private neighborObs = new Map<string, NeighborObservation>();
  private behCache = new Map<string, BehavioralEstimate>();
  private pricing: HindsightPricing = { switchLog: 0, deskSwitchLog: 0 };
  private fittedAt = 0;
  private askBar = DEFAULT_ASK_BAR;
  private answeredCount = 0;

  /** Optional non-blocking soft person-graph priors (closeness.ts `peekPriors`). */
  priorsOf?: () => GraphPriors | null;
  /** Optional non-blocking closeness bonds map (key -> monthly [month, weight*10] pairs). */
  bondsOf?: () => ReadonlyMap<string, number[]> | null;
  /** Called after answering or dismissing a question so the inbox/triage updates immediately. */
  onChange?: (conversationId: string) => void;

  constructor(private db: Database, private rejected: readonly string[] = []) {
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

  /** Whether mail tables (mail_triage, mail_message, mail_thread) exist in this database. */
  private hasMailTables(): boolean {
    const r = this.db.query(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('mail_triage', 'mail_message', 'mail_thread')`).get() as { n: number } | null;
    return Number(r?.n ?? 0) === 3;
  }

  /** Recompute conjugate Normal-Normal posteriors from `session_feedback`, `attn_answer`, and mail/notice marks. */
  refit(now = Date.now(), rejected = this.rejected) {
    this.rejected = rejected;
    this.behCache.clear();
    // Only the want head affects worth. Timing, owed and ambient-only keys have their own scope.
    const skip = new Set(rejected.filter((key) => key.startsWith('want|')).map((key) => key.slice(5)));
    const convAcc = new Map<string, { prec: number; sum: number; n: number }>();
    const personAcc = new Map<string, { prec: number; sum: number; n: number }>();
    const expCounts = new Map<string, number>();

    const add = (map: Map<string, { prec: number; sum: number; n: number }>, key: string, y: number, w: number, obsVar: number) => {
      if (skip.has(`${map === convAcc ? 'conv' : 'author'}:${key}`)) return;
      let s = map.get(key);
      if (!s) map.set(key, (s = { prec: 1 / PRIOR_VAR, sum: 0, n: 0 }));
      const p = w / obsVar;
      s.prec += p;
      s.sum += p * y;
      s.n += w;
    };

    // 1. Explicit hindsight ratings (primary signal — covers chat, mail threads, and notice groups)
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
      const cid = r.cid as string;
      if (!skip.has(`conv:${cid}`)) expCounts.set(cid, (expCounts.get(cid) ?? 0) + 1);
      const age = Math.max(0, now - Number(r.rated_at));
      const w = Math.pow(0.5, age / HALF_LIFE_MS);
      const rating = r.rating as P.HindsightRating;
      if (r.kind === 'session' && rating in SESSION_RATING_MULT) {
        const y = Math.log(SESSION_RATING_MULT[rating as keyof typeof SESSION_RATING_MULT]);
        add(convAcc, cid, y, w, RATING_OBS_VAR);
        if (r.pk) add(personAcc, r.pk as string, y, w * 0.75, RATING_OBS_VAR);
      } else if (r.kind === 'delay') {
        const y = rating === 'interrupt' ? 0.55 : -0.35;
        add(convAcc, cid, y, w * 0.7, RATING_OBS_VAR);
        if (r.pk) add(personAcc, r.pk as string, y, w * 0.5, RATING_OBS_VAR);
        swPrec += w;
        swSum += w * (rating === 'interrupt' ? -0.3 : 0.25);
      }
    }

    // 2. Notification answers (`attn_answer`): Louder/Quieter/Worth-it/Could-wait across chat, mail, and notices
    const hasMail = this.hasMailTables();
    const seenAnswerMsgs = new Set<string>();
    const ansRows = this.db
      .query(
        `SELECT a.message_id AS mid, a.answer, a.scope, a.at, a.band, a.reason, a.source, a.parts, a.wait, a.until, a.sounded, t.facts,
                COALESCE(a.conversation_id, m.conversation_id) AS cid,
                COALESCE(i.person_id, m.author_id, a.author) AS pk,
                t.loud_view AS lv
         FROM attn_answer a
         LEFT JOIN message m ON m.id = a.message_id
         LEFT JOIN identity i ON i.id = m.author_id
         LEFT JOIN triage t ON t.message_id = a.message_id
         WHERE a.at >= ?`,
      )
      .all(now - 180 * DAY) as Row[];

    for (const r of ansRows) {
      const mid = r.mid as string | null;
      if (mid) seenAnswerMsgs.add(mid);
      const cid = r.cid as string | null;
      const pk = r.pk as string | null;
      const age = Math.max(0, now - Number(r.at));
      const w = Math.pow(0.5, age / HALF_LIFE_MS);
      const a = r.answer as string;
      if (r.until != null && r.until <= now) continue;
      // Use the very same targets as loudness. Topic, wait and ambient-only examples have no general tie update.
      const examples = routed(r, { facts: r.facts ? JSON.parse(r.facts) : { shape: 'direct' }, words: [], weight: 1, at: r.at }, 1);
      for (const ex of examples) {
        if (ex.want == null || ex.only === 'conv_ambient' || ex.only === 'words') continue;
        const y = ex.want ? 0.45 : -0.55;
        if (cid && ex.only !== 'author') add(convAcc, cid, y, w, ATTN_OBS_VAR);
        if (pk && ex.only !== 'conv') add(personAcc, pk, y, w * (ex.only === 'author' ? 1 : 0.6), ATTN_OBS_VAR);
      }
      // A notice has no chat context. Its unscoped dismissal applies to this stream alone.
      if (!r.reason && cid && mid?.startsWith('ntc_') && a === 'could_wait') add(convAcc, cid, -0.55, w, ATTN_OBS_VAR);
      const moment = r.reason ?? a;
      if (moment === 'worth' || moment === 'sooner' || moment === 'could_wait' || moment === 'shouldnt' || moment === 'bad_moment' || moment === 'was_free') {
        const delta = moment === 'worth' || moment === 'sooner' || moment === 'was_free' ? -0.25 : 0.35;
        let lvRaw = r.lv as string | null;
        if (!lvRaw && mid?.startsWith('mml_') && hasMail) {
          lvRaw = (this.db.query('SELECT loud_view FROM mail_triage WHERE message_id = ?').get(mid) as { loud_view: string | null } | null)?.loud_view ?? null;
        } else if (!lvRaw && mid?.startsWith('ntc_')) {
          lvRaw = (this.db.query('SELECT loud_view FROM notice WHERE id = ?').get(mid) as { loud_view: string | null } | null)?.loud_view ?? null;
        }
        let isDesk = false;
        if (lvRaw) {
          try {
            const lv = JSON.parse(lvRaw);
            isDesk = (Array.isArray(lv.moment) && lv.moment.includes('desk')) || lv.shadowVal?.momentState === 'desk_flow';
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

    // 3. Direct mail marks (`mail_triage.feedback` / `alert_mark`) not already mirrored in `attn_answer`
    if (hasMail) {
      try {
        const mailMarks = this.db
          .query(
            `SELECT mt.message_id AS mid, mt.thread_id AS tid, lower(mt.address) AS addr, mt.feedback, mt.alert_mark, mt.feedback_at AS at,
                    COALESCE(i.person_id, i.id) AS pk
             FROM mail_triage mt
             LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(mt.address)
             WHERE (mt.feedback = 'drop' OR mt.alert_mark IS NOT NULL) AND mt.feedback_at >= ?`,
          )
          .all(now - 180 * DAY) as Row[];
        for (const r of mailMarks) {
          if (seenAnswerMsgs.has(r.mid as string)) continue;
          const age = Math.max(0, now - Number(r.at ?? now));
          const w = Math.pow(0.5, age / HALF_LIFE_MS);
          const pk = (r.pk as string | null) ?? (r.addr ? hubId('idn', 'email', r.addr as string) : null);
          const y = r.alert_mark === 1 ? 0.55 : r.feedback === 'drop' ? -0.65 : r.alert_mark === 0 ? -0.55 : null;
          if (y !== null) {
            if (r.tid) add(convAcc, r.tid as string, y, w, ATTN_OBS_VAR);
            if (pk) add(personAcc, pk, y, w * 0.75, ATTN_OBS_VAR);
          }
        }
      } catch {}
    }

    // 4. Direct notice marks (`notice.alert_mark` / `less_mark`) not already mirrored in `attn_answer`
    try {
      const noticeMarks = this.db
        .query(
          `SELECT id, grp, alert_mark, less_mark, marked_at AS at
           FROM notice
           WHERE (alert_mark IS NOT NULL OR less_mark = 1) AND marked_at >= ?`,
        )
        .all(now - 180 * DAY) as Row[];
      for (const r of noticeMarks) {
        if (seenAnswerMsgs.has(r.id as string)) continue;
        const age = Math.max(0, now - Number(r.at ?? now));
        const w = Math.pow(0.5, age / HALF_LIFE_MS);
        const y = r.alert_mark === 1 ? 0.55 : r.less_mark ? -0.65 : r.alert_mark === 0 ? -0.55 : null;
        if (y !== null && r.grp) add(convAcc, r.grp as string, y, w, ATTN_OBS_VAR);
      }
    } catch {}

    this.byConv.clear();
    for (const [k, s] of convAcc) this.byConv.set(k, { mean: clamp(s.sum / s.prec, -1.6, 0.9), variance: 1 / s.prec, n: s.n });

    this.byPerson.clear();
    this.neighborObs.clear();
    for (const [k, s] of personAcc) {
      const mean = clamp(s.sum / s.prec, -1.6, 0.9);
      this.byPerson.set(k, { mean, variance: 1 / s.prec, n: s.n });
      this.neighborObs.set(k, { mean, weight: s.n });
    }

    this.explicitCountByConv = expCounts;
    this.pricing = {
      switchLog: round3(clamp(swSum / swPrec, -0.8, 0.8)),
      deskSwitchLog: round3(clamp(deskSum / deskPrec, -0.8, 0.8)),
    };
    this.answeredCount = answered;
    this.fittedAt = now;
  }

  /**
   * Estimate a conversation's worth passively from observed behavior, topology, closeness bonds,
   * rules, and graph neighbors — reducing uncertainty automatically for obvious chats without asking.
   */
  behavioralEstimate(conversationId: string, personKey: string | null, now = Date.now()): BehavioralEstimate {
    const key = `${conversationId}\0${personKey ?? ''}`;
    const cached = this.behCache.get(key);
    if (cached && now >= cached.at && now - cached.at < BEH_CACHE_MS) return cached;

    if (conversationId.startsWith('mth_') && this.hasMailTables()) {
      return this.cacheBeh(key, this.mailBehavioralEstimate(conversationId, personKey, now));
    }
    if (conversationId.startsWith('ntg_')) {
      return this.cacheBeh(key, this.noticeBehavioralEstimate(conversationId, personKey, now));
    }

    const factors: P.WorthFactor[] = [];
    const conv = this.db
      .query(`SELECT id, shape FROM conversation WHERE id = ?`)
      .get(conversationId) as Row | null;
    const shape = (conv?.shape as string) ?? 'channel';

    // Base prior mean by conversation topology
    let baseLog = shape === 'direct' ? Math.log(1.1) : shape === 'group' ? Math.log(0.75) : Math.log(0.45);
    let prec = 1 / PRIOR_VAR;
    let sum = prec * baseLog;
    let evidence = 0;

    const addPassive = (targetLog: number, weight: number, obsVar = 0.55) => {
      const p = weight / obsVar;
      prec += p;
      sum += p * targetLog;
      evidence += weight;
    };

    const shapeLabel = shape === 'direct' ? 'Direct message' : shape === 'group' ? 'Group chat' : shape === 'thread' ? 'Thread' : 'Channel';
    factors.push({
      label: shapeLabel,
      detail: `Base prior ~${Math.exp(baseLog).toFixed(1)}×`,
      effect: shape === 'direct' ? 'up' : shape === 'channel' || shape === 'thread' ? 'down' : 'neutral',
    });

    // 1. Explicit conversation rule or network mute
    const rule = this.db
      .query(`SELECT level FROM notify_rule WHERE scope = 'conversation' AND target = ? LIMIT 1`)
      .get(conversationId) as { level: string } | null;
    const vMute = this.db
      .query(`SELECT native_mute FROM vantage WHERE target_kind = 'conversation' AND target_id = ? AND native_mute IS NOT NULL LIMIT 1`)
      .get(conversationId) as { native_mute: string } | null;
    let nativeMuted = false;
    if (vMute?.native_mute) {
      try {
        const mj = JSON.parse(vMute.native_mute);
        nativeMuted = mj?.muted === true || mj?.level === 'none';
      } catch {}
    }
    if (rule?.level === 'all') {
      addPassive(Math.log(1.7), 2.0, 0.35);
      factors.push({ label: 'Always alert rule', detail: 'Pinned high priority by your rule', effect: 'up' });
    } else if (rule?.level === 'none' || rule?.level === 'digest' || nativeMuted) {
      addPassive(Math.log(0.25), 2.0, 0.35);
      factors.push({
        label: rule?.level === 'none' ? 'Muted rule' : rule?.level === 'digest' ? 'List only rule' : 'Muted on network',
        detail: 'Kept quiet by your setting',
        effect: 'down',
      });
    }

    // 2. Visits: proactive opens (no push tap / not from notification) vs notification-driven bounces
    const since60 = now - 60 * DAY;
    const vStat = this.db
      .query(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN source != 'notification' AND push_id IS NULL THEN 1 ELSE 0 END) AS proactive,
           SUM(active) AS active_sec,
           AVG(active) AS avg_sec
         FROM visit
         WHERE conversation_id = ? AND start_at >= ? AND active >= 5`,
      )
      .get(conversationId, since60) as Row | null;
    const totalVisits = Number(vStat?.total ?? 0);
    const proactiveVisits = Number(vStat?.proactive ?? 0);
    const activeMin60 = Number(vStat?.active_sec ?? 0) / 60;
    const avgSec = Number(vStat?.avg_sec ?? 0);

    const recentRow = this.db
      .query(
        `SELECT active FROM visit
         WHERE conversation_id = ? AND start_at >= ? AND active >= 45
         ORDER BY start_at DESC LIMIT 1`,
      )
      .get(conversationId, now - 7 * DAY) as { active: number } | null;
    const recentMin = recentRow ? round1(Number(recentRow.active) / 60) : undefined;

    if (totalVisits >= 3) {
      const proRate = proactiveVisits / totalVisits;
      if (proRate >= 0.55 && proactiveVisits >= 3) {
        const w = Math.min(2.2, 0.45 * Math.log1p(proactiveVisits));
        addPassive(Math.log(1.15 + 0.35 * proRate), w, 0.45);
        factors.push({
          label: 'Proactive opens',
          detail: `${proactiveVisits} of ${totalVisits} visits opened on your own`,
          effect: 'up',
        });
      } else if (proRate <= 0.25 && avgSec < 25) {
        const w = Math.min(1.6, 0.35 * Math.log1p(totalVisits));
        addPassive(Math.log(0.45), w, 0.5);
        factors.push({
          label: 'Quick notification bounces',
          detail: `Mostly opened from alerts (~${Math.round(avgSec)}s avg)`,
          effect: 'down',
        });
      } else {
        factors.push({
          label: 'Visit pattern',
          detail: `${proactiveVisits}/${totalVisits} proactive · ~${round1(activeMin60)}m in 60d`,
          effect: 'neutral',
        });
      }
    }

    // 3. Notification dismissals vs taps/replies (last 60d)
    const nStat = this.db
      .query(
        `SELECT
           SUM(CASE WHEN dismissed_at IS NOT NULL AND tapped_at IS NULL AND replied_at IS NULL THEN 1 ELSE 0 END) AS dism,
           SUM(CASE WHEN tapped_at IS NOT NULL OR replied_at IS NOT NULL THEN 1 ELSE 0 END) AS acted
         FROM notification
         WHERE conversation_id = ? AND sent_at >= ?`,
      )
      .get(conversationId, since60) as Row | null;
    const dism = Number(nStat?.dism ?? 0);
    const acted = Number(nStat?.acted ?? 0);
    if (dism + acted >= 3) {
      if (dism >= acted * 2 && dism >= 3) {
        addPassive(Math.log(0.35), Math.min(1.5, dism * 0.25), 0.5);
        factors.push({ label: 'Dismissed alerts', detail: `${dism} dismissed vs ${acted} tapped`, effect: 'down' });
      } else if (acted >= dism * 2 && acted >= 3) {
        addPassive(Math.log(1.25), Math.min(1.2, acted * 0.2), 0.5);
        factors.push({ label: 'Acted on alerts', detail: `${acted} tapped/replied vs ${dism} dismissed`, effect: 'up' });
      }
    }

    // 4. Two-way engagement & reply share (last 60d)
    const mStat = this.db
      .query(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN author_id IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL) THEN 1 ELSE 0 END) AS mine,
           MIN(ts) AS first_ts
         FROM message
         WHERE conversation_id = ? AND ts >= ?`,
      )
      .get(conversationId, since60) as Row | null;
    const totalMsgs = Number(mStat?.total ?? 0);
    const selfMsgs = Number(mStat?.mine ?? 0);
    const otherMsgs = Math.max(0, totalMsgs - selfMsgs);
    const firstMsgTs = mStat?.first_ts != null ? Number(mStat.first_ts) : null;
    const spanStart = firstMsgTs !== null ? Math.max(since60, Math.min(firstMsgTs, now - DAY)) : since60;
    const vantageAccounts = (
      this.db.query(`SELECT account_id FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).all(conversationId) as { account_id: string }[]
    ).map((r) => r.account_id);
    const { cov: obsCov, gapMs } = this.observationCoverage(vantageAccounts, spanStart, now);
    let ambiguousDwell = false;

    if (totalMsgs >= 4) {
      const share = selfMsgs / totalMsgs;
      if (selfMsgs >= 3 && share >= 0.12) {
        const w = Math.min(2.4, 0.5 * Math.log1p(selfMsgs));
        addPassive(Math.log(1.1 + 0.45 * Math.min(1, share * 2)), w, 0.42);
        factors.push({
          label: 'Two-way conversation',
          detail: `You wrote ${Math.round(share * 100)}% of recent messages (${selfMsgs}/${totalMsgs})`,
          effect: 'up',
        });
      } else if (selfMsgs === 0 && otherMsgs >= 20 && activeMin60 >= 5) {
        // Genuine ambiguity: you spent real time reading without replying (enriching read vs time sink?)
        ambiguousDwell = true;
        factors.push({
          label: 'Passive reading',
          detail: `${Math.round(activeMin60)}m read, 0 replies — unclear if enriching or time sink`,
          effect: 'neutral',
        });
      } else if (selfMsgs === 0 && otherMsgs >= 25 && activeMin60 < 2 && obsCov >= 0.35) {
        const w = Math.min(2.0, 0.4 * Math.log1p(otherMsgs / 10)) * obsCov;
        addPassive(Math.log(0.25), w, 0.45);
        factors.push({
          label: 'Unengaged chatter',
          detail: `${otherMsgs} messages in 60d, 0 replies, barely opened`,
          effect: 'down',
        });
      }
    }

    // 5. Social closeness bond (`bondsOf`) + soft graph neighbors (`priorsOf`)
    const bonds = this.bondsOf?.() ?? null;
    let resolvedPerson = personKey;
    if (!resolvedPerson && shape === 'direct') {
      const peerRow = this.db
        .query(
          `SELECT COALESCE(i.person_id, pa.identity_id) AS k
           FROM participant pa JOIN identity i ON i.id = pa.identity_id
           LEFT JOIN person p ON p.id = i.person_id
           WHERE pa.conversation_id = ? AND i.is_bot = 0 AND (p.is_self IS NULL OR p.is_self = 0)
             AND pa.identity_id NOT IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)
           LIMIT 1`,
        )
        .get(conversationId) as { k: string } | null;
      resolvedPerson = peerRow?.k ?? null;
    }

    if (bonds) {
      let bondVal = 0;
      if (resolvedPerson) {
        bondVal = bondScale(bondAt(bonds.get(resolvedPerson), now));
      } else if (shape === 'group') {
        const peers = (
          this.db
            .query(
              `SELECT COALESCE(i.person_id, pa.identity_id) AS k
               FROM participant pa JOIN identity i ON i.id = pa.identity_id
               LEFT JOIN person p ON p.id = i.person_id
               WHERE pa.conversation_id = ? AND i.is_bot = 0 AND (p.is_self IS NULL OR p.is_self = 0)
                 AND pa.identity_id NOT IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)`,
            )
            .all(conversationId) as { k: string }[]
        ).map((r) => r.k);
        if (peers.length) bondVal = groupBondAt(peers, bonds, now);
      }
      if (bondVal >= 0.35) {
        addPassive(Math.log(1.0 + 0.55 * bondVal), 0.9 * bondVal, 0.5);
        factors.push({
          label: shape === 'group' ? 'Close group circle' : 'Close personal tie',
          detail: `Closeness strength ${Math.round(bondVal * 100)}%`,
          effect: 'up',
        });
      }
    }

    const priors = this.priorsOf?.() ?? null;
    if (priors && resolvedPerson && this.neighborObs.size) {
      const smoothed = smoothOverNeighbors(priors, resolvedPerson, this.neighborObs, 0, 2.0);
      if (smoothed.effectiveN >= 0.3 && Math.abs(smoothed.value) >= 0.05) {
        addPassive(smoothed.value, Math.min(1.2, smoothed.effectiveN * 0.4), 0.55);
        const nm = Math.exp(smoothed.value);
        factors.push({
          label: 'Peer circle signal',
          detail: `Close peers average ~${nm.toFixed(1)}×`,
          effect: nm >= 1.05 ? 'up' : nm <= 0.85 ? 'down' : 'neutral',
        });
      }
    }

    const mean = clamp(sum / prec, -1.6, 0.9);
    // Keep variance slightly wider when passive dwell is ambiguous or monitoring had substantial observation gaps.
    const gapFloor = obsCov <= 0.85 ? PRIOR_VAR * (1 - obsCov) * 0.85 : 0;
    if (obsCov <= 0.85 && gapMs > 0) {
      factors.push({
        label: 'Monitoring gap',
        detail: `${Math.round((1 - obsCov) * 100)}% of recent window unmonitored (${formatGapDuration(gapMs)})`,
        effect: 'neutral',
      });
    }
    const variance = Math.max(ambiguousDwell ? 0.28 : 0.08, 1 / prec, gapFloor);
    const est: BehavioralEstimate = { mean, variance, evidence: evidence * obsCov, ambiguousDwell, recentMin, factors, at: now };
    return this.cacheBeh(key, est);
  }

  /** Fraction of [spanStart, now] observed outside hub/account observation gaps, plus total gap duration. */
  private observationCoverage(accountIds: readonly string[], spanStart: number, now: number): { cov: number; gapMs: number } {
    const span = now - spanStart;
    if (span <= 0) return { cov: 1, gapMs: 0 };
    const gaps = accountIds.length ? readEffectiveGaps(this.db, accountIds, spanStart, now, { includeOngoingAt: now }) : readHubGaps(this.db, spanStart, now);
    if (!gaps.length) return { cov: 1, gapMs: 0 };
    const gapMs = overlapMs(gaps, spanStart, now);
    return { cov: clamp(1 - gapMs / span, 0.1, 1), gapMs };
  }

  private cacheBeh(key: string, est: BehavioralEstimate): BehavioralEstimate {
    this.behCache.set(key, est);
    if (this.behCache.size > 500) {
      const oldest = this.behCache.keys().next().value;
      if (oldest) this.behCache.delete(oldest);
    }
    return est;
  }

  /** Passive behavioral worth estimation for a mail thread (`mth_*`), respecting the anti-Goodhart passive cap <= 1.0x. */
  private mailBehavioralEstimate(threadId: string, personKey: string | null, now: number): BehavioralEstimate {
    const factors: P.WorthFactor[] = [];
    const t = this.db.query(`SELECT id, class, participants, muted FROM mail_thread WHERE id = ?`).get(threadId) as Row | null;
    const latest = this.db
      .query(
        `SELECT lower(m.from_addr) AS addr, COALESCE(i.person_id, i.id) AS pk
         FROM mail_message m LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(m.from_addr)
         WHERE m.thread_id = ? AND m.addressed != 'self' AND m.from_addr IS NOT NULL
         ORDER BY m.received_at DESC LIMIT 1`,
      )
      .get(threadId) as { addr: string | null; pk: string | null } | null;
    const fromAddr = latest?.addr ?? null;
    const resolvedPerson = personKey ?? latest?.pk ?? (fromAddr ? hubId('idn', 'email', fromAddr) : null);

    let others = 1;
    if (t?.participants) {
      try {
        others = Math.max(1, (JSON.parse(t.participants as string) as unknown[]).length - 1);
      } catch {}
    }
    const isBulk = t?.class === 'bulk';
    const mailShape = isBulk ? 'bulk' : others <= 1 ? 'direct' : 'group';
    const baseLog = mailShape === 'direct' ? Math.log(1.0) : mailShape === 'group' ? Math.log(0.7) : Math.log(0.45);
    let prec = 1 / PRIOR_VAR;
    let sum = prec * baseLog;
    let evidence = 0;
    const addPassive = (targetLog: number, weight: number, obsVar = 0.55) => {
      const p = weight / obsVar;
      prec += p;
      sum += p * targetLog;
      evidence += weight;
    };

    factors.push({
      label: mailShape === 'direct' ? 'Direct email' : mailShape === 'group' ? 'Group email' : 'Updates / newsletter',
      detail: `Base prior ~${Math.exp(baseLog).toFixed(1)}×`,
      effect: mailShape === 'direct' ? 'up' : mailShape === 'bulk' ? 'down' : 'neutral',
    });

    if (t?.muted) {
      addPassive(Math.log(0.2), 2.0, 0.35);
      factors.push({ label: 'Muted thread', detail: 'Silenced by your setting', effect: 'down' });
    }

    const since60 = now - 60 * DAY;
    // Visits in mail view
    const vStat = this.db
      .query(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN source != 'notification' AND push_id IS NULL THEN 1 ELSE 0 END) AS proactive,
                SUM(active) AS active_sec, AVG(active) AS avg_sec
         FROM visit WHERE conversation_id = ? AND start_at >= ? AND active >= 5`,
      )
      .get(threadId, since60) as Row | null;
    const totalVisits = Number(vStat?.total ?? 0);
    const proactiveVisits = Number(vStat?.proactive ?? 0);
    const activeMin60 = Number(vStat?.active_sec ?? 0) / 60;
    const avgSec = Number(vStat?.avg_sec ?? 0);
    const recentRow = this.db
      .query(`SELECT active FROM visit WHERE conversation_id = ? AND start_at >= ? AND active >= 45 ORDER BY start_at DESC LIMIT 1`)
      .get(threadId, now - 7 * DAY) as { active: number } | null;
    const recentMin = recentRow ? round1(Number(recentRow.active) / 60) : undefined;

    if (totalVisits >= 2) {
      const proRate = proactiveVisits / totalVisits;
      if (proRate >= 0.55 && proactiveVisits >= 2) {
        // Anti-Goodhart: passive opens never push above neutral 1.0x without replies or explicit ratings.
        addPassive(Math.log(Math.min(1.0, 0.8 + 0.2 * proRate)), Math.min(1.8, 0.45 * Math.log1p(proactiveVisits)), 0.48);
        factors.push({ label: 'Proactive opens', detail: `${proactiveVisits} of ${totalVisits} visits opened on your own`, effect: 'up' });
      } else if (proRate <= 0.25 && avgSec < 25) {
        addPassive(Math.log(0.45), Math.min(1.4, 0.35 * Math.log1p(totalVisits)), 0.5);
        factors.push({ label: 'Quick notification bounces', detail: `Mostly opened from alerts (~${Math.round(avgSec)}s avg)`, effect: 'down' });
      }
    }

    // Two-way replies in this thread + sender open / archive-unread history over 60d
    const tStat = this.db
      .query(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN addressed = 'self' THEN 1 ELSE 0 END) AS mine, MIN(received_at) AS first_ts
         FROM mail_message WHERE thread_id = ? AND draft = 0 AND received_at >= ?`,
      )
      .get(threadId, since60) as Row | null;
    const threadTotal = Number(tStat?.total ?? 0);
    const threadMine = Number(tStat?.mine ?? 0);
    const mailSpanStart = tStat?.first_ts != null ? Math.max(since60, Math.min(Number(tStat.first_ts), now - DAY)) : since60;
    const { cov: obsCov, gapMs } = this.observationCoverage([], mailSpanStart, now);
    let replied = false;
    if (threadMine >= 1 && threadTotal >= 2) {
      replied = true;
      const share = threadMine / threadTotal;
      addPassive(Math.log(1.1 + 0.4 * Math.min(1, share * 2)), Math.min(2.0, 0.55 * Math.log1p(threadMine)), 0.45);
      factors.push({ label: 'Two-way email thread', detail: `You replied ${threadMine} time${threadMine === 1 ? '' : 's'} here`, effect: 'up' });
    }

    let ambiguousDwell = false;
    if (fromAddr) {
      const sStat = this.db
        .query(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN seen = 1 OR seen_local = 1 OR flagged = 1 THEN 1 ELSE 0 END) AS opened,
                  SUM(CASE WHEN seen = 0 AND seen_local = 0 AND NOT EXISTS (
                    SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = m.id AND b.role = 'inbox'
                  ) THEN 1 ELSE 0 END) AS archived_unread
           FROM mail_message m
           WHERE lower(m.from_addr) = ? AND m.addressed != 'self' AND m.draft = 0 AND m.received_at >= ?`,
        )
        .get(fromAddr, since60) as Row | null;
      const sTotal = Number(sStat?.total ?? 0);
      const sOpened = Number(sStat?.opened ?? 0);
      const sArchUnread = Number(sStat?.archived_unread ?? 0);
      if (sTotal >= 3) {
        const openRate = sOpened / sTotal;
        const archRate = sArchUnread / sTotal;
        if (archRate >= 0.5 && sArchUnread >= 3) {
          addPassive(Math.log(0.28), Math.min(1.8, 0.45 * Math.log1p(sArchUnread)), 0.48);
          factors.push({ label: 'Archived unread', detail: `${sArchUnread} of ${sTotal} from this sender archived without reading`, effect: 'down' });
        } else if (openRate >= 0.5 && sOpened >= 3) {
          // Anti-Goodhart cap: passive reading alone can lift toward neutral 1.0x, never above 1.0x.
          addPassive(Math.log(Math.min(1.0, 0.55 + 0.45 * openRate)), Math.min(1.8, 0.45 * Math.log1p(sOpened)), 0.5);
          factors.push({ label: 'Regularly read sender', detail: `Opened ${sOpened} of ${sTotal} in 60d`, effect: 'up' });
          if (!replied && activeMin60 >= 5) ambiguousDwell = true;
        } else if (openRate <= 0.1 && sTotal >= 5 && obsCov >= 0.35) {
          addPassive(Math.log(0.22), Math.min(1.8, 0.4 * Math.log1p(sTotal)) * obsCov, 0.48);
          factors.push({ label: 'Rarely opened sender', detail: `Opened ${sOpened} of ${sTotal} in 60d`, effect: 'down' });
        }
      }
    }

    // Notification dismissals vs taps
    const nStat = this.db
      .query(
        `SELECT SUM(CASE WHEN dismissed_at IS NOT NULL AND tapped_at IS NULL AND replied_at IS NULL THEN 1 ELSE 0 END) AS dism,
                SUM(CASE WHEN tapped_at IS NOT NULL OR replied_at IS NOT NULL THEN 1 ELSE 0 END) AS acted
         FROM notification WHERE conversation_id = ? AND sent_at >= ?`,
      )
      .get(threadId, since60) as Row | null;
    const dism = Number(nStat?.dism ?? 0);
    const acted = Number(nStat?.acted ?? 0);
    if (dism + acted >= 3) {
      if (dism >= acted * 2 && dism >= 3) {
        addPassive(Math.log(0.35), Math.min(1.5, dism * 0.25), 0.5);
        factors.push({ label: 'Dismissed alerts', detail: `${dism} dismissed vs ${acted} tapped`, effect: 'down' });
      } else if (acted >= dism * 2 && acted >= 3) {
        addPassive(Math.log(1.2), Math.min(1.2, acted * 0.2), 0.5);
        factors.push({ label: 'Acted on alerts', detail: `${acted} tapped/replied vs ${dism} dismissed`, effect: 'up' });
      }
    }

    // Social closeness + peer graph (cross-network transfer between chat and mail)
    const bonds = this.bondsOf?.() ?? null;
    if (bonds && resolvedPerson) {
      const bondVal = bondScale(bondAt(bonds.get(resolvedPerson), now));
      if (bondVal >= 0.35) {
        addPassive(Math.log(1.0 + 0.55 * bondVal), 0.9 * bondVal, 0.5);
        factors.push({ label: 'Close personal tie', detail: `Closeness strength ${Math.round(bondVal * 100)}%`, effect: 'up' });
      }
    }
    const priors = this.priorsOf?.() ?? null;
    if (priors && resolvedPerson && this.neighborObs.size) {
      const smoothed = smoothOverNeighbors(priors, resolvedPerson, this.neighborObs, 0, 2.0);
      if (smoothed.effectiveN >= 0.3 && Math.abs(smoothed.value) >= 0.05) {
        addPassive(smoothed.value, Math.min(1.2, smoothed.effectiveN * 0.4), 0.55);
        const nm = Math.exp(smoothed.value);
        factors.push({ label: 'Peer circle signal', detail: `Close peers average ~${nm.toFixed(1)}×`, effect: nm >= 1.05 ? 'up' : nm <= 0.85 ? 'down' : 'neutral' });
      }
    }

    // Anti-Goodhart safeguard: without two-way replies, explicit bond/alert action, cap passive mean at log(1.0).
    const rawMean = sum / prec;
    const mean = clamp(!replied && acted === 0 && !factors.some((f) => f.label === 'Close personal tie') ? Math.min(0, rawMean) : rawMean, -1.6, 0.9);
    const gapFloor = obsCov <= 0.85 ? PRIOR_VAR * (1 - obsCov) * 0.85 : 0;
    if (obsCov <= 0.85 && gapMs > 0) {
      factors.push({
        label: 'Monitoring gap',
        detail: `${Math.round((1 - obsCov) * 100)}% of recent window unmonitored (${formatGapDuration(gapMs)})`,
        effect: 'neutral',
      });
    }
    const variance = Math.max(ambiguousDwell ? 0.28 : 0.08, 1 / prec, gapFloor);
    return { mean, variance, evidence: evidence * obsCov, ambiguousDwell, recentMin, factors, at: now };
  }

  /** Passive behavioral worth estimation for a notice group (`ntg_*`). */
  private noticeBehavioralEstimate(groupId: string, _personKey: string | null, now: number): BehavioralEstimate {
    const factors: P.WorthFactor[] = [];
    const baseLog = Math.log(0.65);
    let prec = 1 / PRIOR_VAR;
    let sum = prec * baseLog;
    let evidence = 0;
    const addPassive = (targetLog: number, weight: number, obsVar = 0.55) => {
      const p = weight / obsVar;
      prec += p;
      sum += p * targetLog;
      evidence += weight;
    };
    factors.push({ label: 'Notices', detail: `Base prior ~${Math.exp(baseLog).toFixed(1)}×`, effect: 'neutral' });

    const rule = this.db.query(`SELECT level FROM notify_rule WHERE scope = 'conversation' AND target = ? LIMIT 1`).get(groupId) as { level: string } | null;
    if (rule?.level === 'all') {
      addPassive(Math.log(1.6), 2.0, 0.35);
      factors.push({ label: 'Always alert rule', detail: 'Pinned high priority by your rule', effect: 'up' });
    } else if (rule?.level === 'none' || rule?.level === 'digest') {
      addPassive(Math.log(0.25), 2.0, 0.35);
      factors.push({ label: rule.level === 'none' ? 'Muted rule' : 'List only rule', detail: 'Kept quiet by your setting', effect: 'down' });
    }

    const since60 = now - 60 * DAY;
    const nStat = this.db
      .query(
        `SELECT SUM(CASE WHEN dismissed_at IS NOT NULL AND tapped_at IS NULL AND replied_at IS NULL THEN 1 ELSE 0 END) AS dism,
                SUM(CASE WHEN tapped_at IS NOT NULL OR replied_at IS NOT NULL THEN 1 ELSE 0 END) AS acted
         FROM notification WHERE conversation_id = ? AND sent_at >= ?`,
      )
      .get(groupId, since60) as Row | null;
    const dism = Number(nStat?.dism ?? 0);
    const acted = Number(nStat?.acted ?? 0);
    if (dism + acted >= 3) {
      if (dism >= acted * 2 && dism >= 3) {
        addPassive(Math.log(0.32), Math.min(1.6, dism * 0.25), 0.5);
        factors.push({ label: 'Dismissed notices', detail: `${dism} dismissed vs ${acted} tapped`, effect: 'down' });
      } else if (acted >= dism * 2 && acted >= 3) {
        addPassive(Math.log(1.2), Math.min(1.2, acted * 0.2), 0.5);
        factors.push({ label: 'Acted on notices', detail: `${acted} tapped vs ${dism} dismissed`, effect: 'up' });
      }
    }

    const gStat = this.db
      .query(`SELECT COUNT(*) AS total, SUM(CASE WHEN unread = 0 THEN 1 ELSE 0 END) AS read_n, MIN(at) AS first_ts FROM notice WHERE grp = ? AND at >= ?`)
      .get(groupId, since60) as Row | null;
    const total = Number(gStat?.total ?? 0);
    const readN = Number(gStat?.read_n ?? 0);
    const noticeSpanStart = gStat?.first_ts != null ? Math.max(since60, Math.min(Number(gStat.first_ts), now - DAY)) : since60;
    const { cov: obsCov, gapMs } = this.observationCoverage([], noticeSpanStart, now);
    if (total >= 4) {
      const readRate = readN / total;
      if (readRate <= 0.25 && total >= 6 && obsCov >= 0.35) {
        addPassive(Math.log(0.32), Math.min(1.6, 0.4 * Math.log1p(total)) * obsCov, 0.5);
        factors.push({ label: 'Ignored notices', detail: `Only ${readN} of ${total} read in 60d`, effect: 'down' });
      } else if (readRate >= 0.7) {
        // Passive reads cap at neutral 1.0x (anti-Goodhart).
        addPassive(Math.log(Math.min(1.0, 0.6 + 0.4 * readRate)), Math.min(1.4, 0.35 * Math.log1p(readN)), 0.5);
        factors.push({ label: 'Regularly checked notices', detail: `${readN} of ${total} read in 60d`, effect: 'up' });
      }
    }

    const rawMean = sum / prec;
    const mean = clamp(rule?.level !== 'all' && acted < 3 ? Math.min(0, rawMean) : rawMean, -1.6, 0.9);
    const gapFloor = obsCov <= 0.85 ? PRIOR_VAR * (1 - obsCov) * 0.85 : 0;
    if (obsCov <= 0.85 && gapMs > 0) {
      factors.push({
        label: 'Monitoring gap',
        detail: `${Math.round((1 - obsCov) * 100)}% of recent window unmonitored (${formatGapDuration(gapMs)})`,
        effect: 'neutral',
      });
    }
    const variance = Math.max(0.08, 1 / prec, gapFloor);
    return { mean, variance, evidence: evidence * obsCov, ambiguousDwell: false, factors, at: now };
  }

  /**
   * Posterior log-multiplier offset (relative to neutral 1.0×) and variance for a conversation/person,
   * pooling passive behavioral signals with explicit hindsight ratings and notification answers.
   */
  posteriorFor(conversationId: string, personKey: string | null, now = Date.now()): Posterior {
    if (now - this.fittedAt > 10 * MIN) this.refit(now);
    const beh = this.behavioralEstimate(conversationId, personKey, now);
    const c = this.byConv.get(conversationId);
    const p = personKey ? this.byPerson.get(personKey) : undefined;

    const pBeh = 1 / beh.variance;
    const pConv = c ? Math.max(0, 1 / c.variance - 1 / PRIOR_VAR) : 0;
    const pPers = p ? Math.max(0, 1 / p.variance - 1 / PRIOR_VAR) * 0.5 : 0;

    // When no explicit ratings exist yet, keep mean as gentle behavioral offset (0.35x pull on top of value.ts's
    // own topology multiplier so we don't double-count shape while still lifting proactive chats and damping lurks).
    if (pConv === 0 && pPers === 0) {
      return {
        mean: clamp(beh.mean * 0.35, -0.8, 0.5),
        variance: beh.variance,
        n: beh.evidence > 0 ? round2(beh.evidence * 0.4) : 0,
      };
    }

    // The stored means already include the zero-mean prior. Recover the observed sums with full precision.
    // Multiplying by the prior-subtracted precision twice could make a negative correction raise the estimate.
    const totalPrec = pBeh + pConv + pPers;
    const mean = clamp(
      (beh.mean * pBeh * 0.35 + (c ? c.mean / c.variance : 0) + (p ? 0.5 * p.mean / p.variance : 0)) / totalPrec,
      -1.6,
      0.9,
    );
    return {
      mean,
      variance: 1 / totalPrec,
      n: (c?.n ?? 0) + (p?.n ?? 0) * 0.5 + beh.evidence * 0.3,
    };
  }

  /** Full passive + explicit worth breakdown for a conversation (GET /api/conversations/:id/worth). */
  worthDetail(conversationId: string, personKey: string | null, now = Date.now()): P.ConversationWorthView {
    if (now - this.fittedAt > 10 * MIN) this.refit(now);
    const beh = this.behavioralEstimate(conversationId, personKey, now);
    const c = this.byConv.get(conversationId);
    const p = personKey ? this.byPerson.get(personKey) : undefined;

    const pBeh = 1 / beh.variance;
    const pConv = c ? Math.max(0, 1 / c.variance - 1 / PRIOR_VAR) : 0;
    const pPers = p ? Math.max(0, 1 / p.variance - 1 / PRIOR_VAR) * 0.5 : 0;
    const totalPrec = pBeh + pConv + pPers;
    // Full absolute log-multiplier (combining behavioral prior + explicit ratings on the same log scale)
    const absMean = clamp(
      (beh.mean * pBeh + (c ? c.mean * pConv : 0) + (p ? p.mean * pPers : 0)) / totalPrec,
      -1.8,
      0.95,
    );
    const variance = 1 / totalPrec;
    const std = Math.sqrt(variance);
    const mult = round2(clamp(Math.exp(absMean), 0.1, 2.5));
    const lo = round2(clamp(Math.exp(absMean - 1.28 * std), 0.1, mult));
    const hi = round2(clamp(Math.exp(absMean + 1.28 * std), mult, 3.0));

    const uncertaintyPct = Math.round(clamp((variance / PRIOR_VAR) * 100, 5, 100));
    const varAfter = 1 / (totalPrec + 1 / RATING_OBS_VAR);
    const dropPct = Math.round(100 * Math.max(0, 1 - varAfter / variance));
    const ratings = this.explicitCountByConv.get(conversationId) ?? 0;

    const factors: P.WorthFactor[] = [...beh.factors];
    if (ratings > 0 && c) {
      const rm = Math.exp(c.mean);
      factors.push({
        label: 'Your ratings here',
        detail: `${ratings} ${ratings === 1 ? 'rating' : 'ratings'} (~${rm.toFixed(1)}×)`,
        effect: rm >= 1.05 ? 'up' : rm <= 0.8 ? 'down' : 'neutral',
      });
    } else if (pConv > 0 && c) {
      const am = Math.exp(c.mean);
      factors.push({
        label: 'Notification feedback',
        detail: `Past Louder/Quieter answers (~${am.toFixed(1)}×)`,
        effect: am >= 1.05 ? 'up' : am <= 0.8 ? 'down' : 'neutral',
      });
    }

    const pending = this.db
      .query(
        `SELECT id, actual_min FROM session_feedback
         WHERE conversation_id = ? AND rated_at IS NULL AND dismissed_at IS NULL
         ORDER BY evoi_min DESC LIMIT 1`,
      )
      .get(conversationId) as { id: string; actual_min: number } | null;

    // Flag high uncertainty ONLY when we genuinely lack strong behavioral/explicit evidence or dwell is ambiguous.
    const highUncertainty = ratings === 0 && (beh.ambiguousDwell || uncertaintyPct >= 62);

    return {
      conversationId,
      multiplier: mult,
      range: [lo, hi],
      uncertaintyPct,
      highUncertainty,
      factors,
      ...(pending ? { recentMin: round1(Number(pending.actual_min)), questionId: pending.id } : beh.recentMin !== undefined ? { recentMin: beh.recentMin } : {}),
      dropPct,
      ratings,
    };
  }

  /** Record an on-demand rating from the top-bar worth menu, refit immediately, and return updated breakdown. */
  rateConversation(
    conversationId: string,
    personKey: string | null,
    rating: 'more' | 'worth' | 'less' | 'waste',
    now = Date.now(),
    questionId?: string,
  ): P.ConversationWorthAnswerResult {
    const before = this.worthDetail(conversationId, personKey, now);
    const existingId =
      questionId ??
      (
        this.db
          .query(
            `SELECT id FROM session_feedback
             WHERE conversation_id = ? AND rated_at IS NULL AND dismissed_at IS NULL
             ORDER BY evoi_min DESC LIMIT 1`,
          )
          .get(conversationId) as { id: string } | null
      )?.id;

    if (existingId) {
      this.db.query(`UPDATE session_feedback SET rating = ?, rated_at = ? WHERE id = ?`).run(rating, now, existingId);
    } else {
      const id = `sfb_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const actualMin = before.recentMin ?? 2.0;
      this.db
        .query(
          `INSERT INTO session_feedback
             (id, kind, conversation_id, person_key, actual_min, pred_mult, evoi_min, uncertainty_drop, sample_prob, sample_kind, created_at, rating, rated_at)
           VALUES (?, 'session', ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(id, conversationId, personKey, actualMin, before.multiplier, 0, before.dropPct, 1.0, now, rating, now);
    }

    this.refit(now);
    const after = this.worthDetail(conversationId, personKey, now);
    this.onChange?.(conversationId);
    return { ok: true, beforeMult: before.multiplier, afterMult: after.multiplier, worth: after };
  }

  /** Compute closed-form EVOI (endorsed minutes saved over 30d) and % uncertainty reduction for asking about a chat. */
  evoiOf(conversationId: string, personKey: string | null, actualMin: number, visits30d: number, now = Date.now()): { evoiMin: number; dropPct: number } {
    const post = this.posteriorFor(conversationId, personKey, now);
    const varBefore = post.variance;
    const varAfter = 1 / (1 / varBefore + 1 / RATING_OBS_VAR);
    const dropPct = Math.round(100 * Math.max(0, 1 - varAfter / varBefore));
    const stdGain = Math.sqrt(varBefore) - Math.sqrt(varAfter);
    const priors = this.priorsOf?.() ?? null;
    const nbrSpill = personKey && priors ? Math.min(6, (priors.neighbors.get(personKey)?.length ?? 0) * 0.25) : 0;
    const futureSessions = Math.max(2, visits30d) + nbrSpill;
    const evoiMin = round2(stdGain * Math.max(0.5, Math.min(12, actualMin)) * futureSessions * 0.45);
    return { evoiMin, dropPct };
  }

  /**
   * Scan recent completed visits and keep at most MAX_PENDING background audit rows.
   * Never sends notifications and never nags the inbox.
   */
  refreshQuestions(now = Date.now(), rand = Math.random): HindsightQuestionSummary[] {
    this.db.query(`UPDATE session_feedback SET dismissed_at = ? WHERE rated_at IS NULL AND dismissed_at IS NULL AND created_at < ?`).run(now, now - 5 * DAY);

    const active = this.pendingSummary();
    if (active.length >= MAX_PENDING) return active;

    const recentAsked = new Set<string>(
      (this.db.query(`SELECT DISTINCT conversation_id AS cid FROM session_feedback WHERE created_at >= ?`).all(now - CONV_COOLDOWN_MS) as Row[]).map((r) => r.cid as string),
    );

    const candidates = this.db
      .query(
        `SELECT v.id AS visit_id, v.conversation_id AS cid, v.person_id AS pid, v.active AS active, v.start_at AS at,
                (SELECT count(*) FROM visit v2 WHERE v2.conversation_id = v.conversation_id AND v2.start_at >= ? AND v2.active >= 5) AS v30
         FROM visit v
         LEFT JOIN conversation c ON c.id = v.conversation_id
         WHERE v.conversation_id IS NOT NULL
           AND (c.shape IN ('direct', 'group', 'channel', 'thread') OR v.view IN ('mail', 'notices'))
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
      const beh = this.behavioralEstimate(cid, pk, now);
      // Skip chats where passive behavior already gives high confidence unless picked for uniform audit.
      const audit = rand() < AUDIT_PROB;
      if (!audit && !beh.ambiguousDwell && beh.variance < 0.28) continue;
      const post = this.posteriorFor(cid, pk, now);
      const { evoiMin, dropPct } = this.evoiOf(cid, pk, actualMin, Number(r.v30 ?? 1), now);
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
    this.askBar = Math.max(2.0, this.askBar * 0.95);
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
    this.askBar = Math.min(16.0, Math.max(this.askBar * 1.25, Number(row.evoi_min) * 1.05));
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
function formatGapDuration(ms: number): string {
  const m = Math.round(ms / MIN);
  return m < 90 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
