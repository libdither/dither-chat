/** Conversation priors, optional session questions and reports. All corrections come from preferences.ts. */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { bondAt, bondScale, groupBondAt } from './bonds.ts';
import { preferences, PRIOR_VARIANCE as PRIOR_VAR } from './preferences.ts';
import { mailAt, messageContext, ratings as SESSION_RATING_MULT, RATING_PRECISION, type Subjects } from './evidence.ts';
import { overlapMs, readEffectiveGaps, readHubGaps } from './downtime.ts';
import { smoothOverNeighbors, type GraphPriors, type NeighborObservation } from './graph-priors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 86_400_000;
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
  private behCache = new Map<string, BehavioralEstimate>();
  private revision = -1;
  private askBar = DEFAULT_ASK_BAR;


  /** Optional non-blocking soft person-graph priors (closeness.ts `peekPriors`). */
  priorsOf?: () => GraphPriors | null;
  /** Optional non-blocking closeness bonds map (key -> monthly [month, weight*10] pairs). */
  bondsOf?: () => ReadonlyMap<string, number[]> | null;
  /** Called after answering or dismissing a question so the inbox/triage updates immediately. */
  onChange?: (conversationId: string) => void;

  constructor(private db: Database, private rejected: readonly string[] = [], private clock = () => Date.now()) {
    this.loadAskBar();
    const model = preferences(db);
    this.revision = model.revision;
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
    return (this.db.query('SELECT COUNT(*) AS n FROM session_feedback WHERE rated_at IS NOT NULL').get() as { n: number }).n;
  }

  /** Learned positive-preserving log adjustments on inferred attention pricing. */
  get priceParams(): HindsightPricing {
    const now = this.clock();
    const cost = (place: string) => preferences(this.db).estimate({ place }, now, 'timing').mean;
    const switchLog = cost('moment:all');
    return { switchLog, deskSwitchLog: cost('moment:desk') };
  }

  /** Map of personKey -> neighbor log-multiplier observation for GraphPriors smoothing. */
  get neighborLogMult(): ReadonlyMap<string, NeighborObservation> {
    return this.neighborsAt(this.clock());
  }

  private neighborsAt(now: number) {
    const model = preferences(this.db);
    const out = new Map<string, NeighborObservation>();
    for (const row of model.active(now)) {
      if (row.subject_kind !== 'person' || row.aspect !== 'worth' || out.has(row.subject_id)) continue;
      const post = model.estimate({ person: row.subject_id }, now);
      out.set(row.subject_id, { mean: post.mean, weight: post.effectiveN });
    }
    return out;
  }

  /** Whether mail tables (mail_triage, mail_message, mail_thread) exist in this database. */
  private hasMailTables(): boolean {
    const r = this.db.query(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('mail_triage', 'mail_message', 'mail_thread')`).get() as { n: number } | null;
    return Number(r?.n ?? 0) === 3;
  }

  /** Flush corrections before the caller reads results, independently of the rollback worker. */
  refit(now = Date.now(), rejected = this.rejected) {
    this.rejected = rejected;
    const model = preferences(this.db);
    model.sync(now);
    this.revision = model.revision;
    this.behCache.clear();
  }

  /**
   * Estimate a conversation's worth passively from observed behavior, topology, closeness bonds,
   * rules, and graph neighbors — reducing uncertainty automatically for obvious chats without asking.
   */
  behavioralEstimate(conversationId: string, personKey: string | null, now = Date.now()): BehavioralEstimate {
    const model = preferences(this.db);
    model.sync(now);
    if (this.revision !== model.revision) this.refit(now);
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
        factors.push({
          label: 'Proactive opens',
          detail: `${proactiveVisits} of ${totalVisits} visits opened on your own`,
          effect: 'neutral',
        });
      } else if (proRate <= 0.25 && avgSec < 25) {
        factors.push({
          label: 'Quick notification bounces',
          detail: `Mostly opened from alerts (~${Math.round(avgSec)}s avg)`,
          effect: 'neutral',
        });
      } else {
        factors.push({
          label: 'Visit pattern',
          detail: `${proactiveVisits}/${totalVisits} proactive · ~${round1(activeMin60)}m in 60d`,
          effect: 'neutral',
        });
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
      }
      if (selfMsgs === 0 && otherMsgs >= 25 && obsCov >= 0.35) {
        const w = Math.min(2.0, 0.4 * Math.log1p(otherMsgs / 10)) * obsCov;
        addPassive(Math.log(0.25), w, 0.45);
        factors.push({
          label: 'Unengaged chatter',
          detail: `${otherMsgs} messages in 60d, 0 replies`,
          effect: 'down',
        });
      }
    }

    // 5. Social closeness bond (`bondsOf`) + soft graph neighbors (`priorsOf`)
    const bonds = this.bondsOf?.() ?? null;
    const resolvedPerson = personKey ?? (shape === 'direct' ? this.peer(conversationId) : null);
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
    const neighbors = priors ? this.neighborsAt(now) : null;
    if (priors && resolvedPerson && neighbors?.size) {
      const smoothed = smoothOverNeighbors(priors, resolvedPerson, neighbors, 0, 2.0);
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
        factors.push({ label: 'Proactive opens', detail: `${proactiveVisits} of ${totalVisits} visits opened on your own`, effect: 'neutral' });
      } else if (proRate <= 0.25 && avgSec < 25) {
        factors.push({ label: 'Quick notification bounces', detail: `Mostly opened from alerts (~${Math.round(avgSec)}s avg)`, effect: 'neutral' });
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
          factors.push({ label: 'Regularly read sender', detail: `Opened ${sOpened} of ${sTotal} in 60d`, effect: 'neutral' });
          if (!replied && activeMin60 >= 5) ambiguousDwell = true;
        } else if (openRate <= 0.1 && sTotal >= 5 && obsCov >= 0.35) {
          addPassive(Math.log(0.22), Math.min(1.8, 0.4 * Math.log1p(sTotal)) * obsCov, 0.48);
          factors.push({ label: 'Rarely opened sender', detail: `Opened ${sOpened} of ${sTotal} in 60d`, effect: 'down' });
        }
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
    const neighbors = priors ? this.neighborsAt(now) : null;
    if (priors && resolvedPerson && neighbors?.size) {
      const smoothed = smoothOverNeighbors(priors, resolvedPerson, neighbors, 0, 2.0);
      if (smoothed.effectiveN >= 0.3 && Math.abs(smoothed.value) >= 0.05) {
        addPassive(smoothed.value, Math.min(1.2, smoothed.effectiveN * 0.4), 0.55);
        const nm = Math.exp(smoothed.value);
        factors.push({ label: 'Peer circle signal', detail: `Close peers average ~${nm.toFixed(1)}×`, effect: nm >= 1.05 ? 'up' : nm <= 0.85 ? 'down' : 'neutral' });
      }
    }

    // Anti-Goodhart safeguard: without two-way replies, explicit bond/alert action, cap passive mean at log(1.0).
    const rawMean = sum / prec;
    const mean = clamp(!replied && !factors.some((f) => f.label === 'Close personal tie') ? Math.min(0, rawMean) : rawMean, -1.6, 0.9);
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
        factors.push({ label: 'Regularly checked notices', detail: `${readN} of ${total} read in 60d`, effect: 'neutral' });
      }
    }

    const rawMean = sum / prec;
    const mean = clamp(rule?.level !== 'all' ? Math.min(0, rawMean) : rawMean, -1.6, 0.9);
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

  private peer(cid: string) {
    return this.db.query<{ id: string }, [string]>(`SELECT COALESCE(i.person_id, i.id) AS id
      FROM participant pa JOIN conversation c ON c.id = pa.conversation_id JOIN identity i ON i.id = pa.identity_id
      LEFT JOIN person p ON p.id = i.person_id
      WHERE c.id = ? AND c.shape = 'direct' AND i.is_bot = 0 AND COALESCE(p.is_self, 0) = 0
        AND i.id NOT IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL) LIMIT 1`).get(cid)?.id;
  }

  private targets(cid: string, person: string | null, now: number): Subjects {
    if (cid.startsWith('ntg_')) return { place: cid, sender: person ?? undefined };
    if (cid.startsWith('mth_') && this.hasMailTables()) {
      const id = mailAt(this.db, cid, person, now);
      const r = id ? messageContext(this.db, id) : null;
      const sender = r?.address ? hubId('idn', 'email', r.address.toLowerCase()) : undefined;
      return { chat: cid, person: r?.person ?? person ?? sender, sender, place: r?.account_id };
    }
    const peer = person ?? this.peer(cid);
    return { chat: cid, person: peer, ambient: !peer };
  }

  posteriorFor(conversationId: string, personKey: string | null, now = Date.now()): Posterior {
    const post = preferences(this.db).estimate(this.targets(conversationId, personKey, now), now);
    return { mean: post.mean, variance: post.variance, n: post.effectiveN };
  }

  /** The conversation prior replaces the per-message topology prior for this aggregate view. */
  worthDetail(conversationId: string, personKey: string | null, now = Date.now()): P.ConversationWorthView {
    const beh = this.behavioralEstimate(conversationId, personKey, now);
    const targets = this.targets(conversationId, personKey, now);
    const post = preferences(this.db).estimate(targets, now, 'worth', beh);
    const { mean: absMean, variance } = post;
    const totalPrec = 1 / variance;
    const std = Math.sqrt(variance);
    const mult = round2(clamp(Math.exp(absMean), 0.1, 2.5));
    const lo = round2(clamp(Math.exp(absMean - 1.28 * std), 0.1, mult));
    const hi = round2(clamp(Math.exp(absMean + 1.28 * std), mult, 3.0));

    const uncertaintyPct = Math.round(clamp((variance / PRIOR_VAR) * 100, 5, 100));
    const varAfter = 1 / (totalPrec + RATING_PRECISION);
    const dropPct = Math.round(100 * Math.max(0, 1 - varAfter / variance));
    const ratings = !preferences(this.db).available ? 0 : (this.db.query(`SELECT COUNT(*) AS n FROM evidence WHERE subject_kind = ? AND subject_id = ?
      AND revoked_at IS NULL AND at <= ? AND aspect = 'worth' AND source = 'session'`).get(targets.chat ? 'chat' : 'place', conversationId, now) as Row).n;
    const factors: P.WorthFactor[] = [...beh.factors];
    for (const r of post.top) {
      factors.push({
        label: r.source === 'session' ? 'Your ratings here' : 'Notification feedback',
        detail: `${r.kind} · ${r.source} · ${Math.exp(r.value).toFixed(1)}× target`,
        effect: r.value > 0 ? 'up' : r.value < 0 ? 'down' : 'neutral',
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
             (id, kind, conversation_id, person_key, message_id, actual_min, pred_mult, evoi_min, uncertainty_drop, sample_prob, sample_kind, created_at, rating, rated_at)
           VALUES (?, 'session', ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(id, conversationId, personKey, mailAt(this.db, conversationId, personKey, now), actualMin, before.multiplier, 0, before.dropPct, 1.0, now, rating, now);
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
    const varAfter = 1 / (1 / varBefore + RATING_PRECISION);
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
         (id, kind, conversation_id, person_key, visit_id, message_id, actual_min, pred_mult, evoi_min, uncertainty_drop, sample_prob, sample_kind, created_at)
       VALUES (?, 'session', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const pick of scored.slice(0, need)) {
      const id = `sfb_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      ins.run(
        id,
        pick.row.cid as string,
        (pick.row.pid as string | null) ?? null,
        pick.row.visit_id as string,
        mailAt(this.db, pick.row.cid, pick.row.pid, pick.row.at),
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
