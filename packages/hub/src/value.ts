/**
 * Physical value-of-attention and interruption engine for live notification decisions.
 *
 * Every quantity is in physical units — expected minutes, endorsed attention minutes, and positive
 * opportunity-cost multipliers — with zero unitless 0-100 score brackets:
 *
 *  1. 100% inferred attention pricing (no manual focus toggle):
 *       lambda(t)    >= 1.0  opportunity cost multiplier of acting now vs during a natural break
 *       switchMin(t) >= 0.1  context-switch cost in minutes (desk flow, cyclic time of day, sound bursts)
 *  2. Endorsed value multiplier m(x) (endorsed minutes per actual minute spent):
 *       graph-smoothed over K(u, .) via graph-priors.ts, discounted by effective independence n_eff.
 *       Anti-Goodhart floor/cap: passive dwell never inflates m above 1.0.
 *  3. Spoilage S(d) over delay d (endorsed minutes lost by waiting):
 *       combines ordinal can-wait half-lives [10m, 1h, 6h, 7d] with owed-reply urgency.
 *  4. Four-band physics rule:
 *       Sound wins over Show  iff  E[S(silent)] - S(3m)   > lambda * switchMin + (lambda - 1) * min(actMin, 5)
 *       Show  wins over Inbox iff  S(240m) - E[S(silent)] > c_shade (0.18 endorsed min)
 *       Inbox wins over Unread iff V                > c_row   (0.24 endorsed min)
 */
import type * as P from '@dither-chat/protocol';
import { formatEstTime } from '@dither-chat/protocol';
import type { Facts } from './learn.ts';
import type { Participation } from './loudness.ts';
import { marginalNeff, smoothOverNeighbors, type GraphPriors, type NeighborObservation } from './graph-priors.ts';

/** Physical value engine decides live unless explicitly opted out via DITHER_VALUE_LIVE=0. */
export const isValueLive = () => process.env.DITHER_VALUE_LIVE !== '0';

/** Delays (in minutes) corresponding to the four bands: sound (3m), show (20m), inbox (4h), unread (24h). */
const DELAY_MIN = { sound: 3, show: 20, inbox: 240, unread: 1440 } as const;
/** Can-wait half-lives in minutes, matching loudness.ts WAIT_BUCKETS order: [10m, 1h, 6h, 7d]. */
const HALF_LIFE_MIN = [10, 60, 360, 7 * 1440] as const;
/** Shade clutter cost (endorsed minutes) to justify a silent Show notification over Inbox. */
const SHADE_COST_MIN = 0.18;
/** Row clutter cost (endorsed minutes) to justify lifting a message into Inbox over Unread only. */
const ROW_COST_MIN = 0.24;
/** Cap on deferral penalty duration (minutes) so genuine emergencies in long threads can still break through. */
const MAX_DEFER_MIN = 5.0;

/** Soft format prior for email in the unified value engine (replaces a hard personal-vs-bulk wall). */
export type MailKind = 'direct' | 'group' | 'automated' | 'newsletter';

/** Observed state used to infer attention shadow price lambda(t) and context-switch cost switchMin(t). */
export interface PriceContext {
  /** Active desktop session outside chat (delivery.inUse). */
  desk: boolean;
  /** Observed minutes to see silent notifications in this state, including misses. */
  silentDelaysMin?: readonly number[];
  /** The app is actively in use on a device. */
  inChat?: boolean;
  /** Local hour 0..23 (fractional allowed). */
  hour: number;
  /** Saturday or Sunday in local time. */
  weekend?: boolean;
  /** Continuous desktop focus streak in minutes (optional, 0..60). */
  deskStreakMin?: number;
  /** Milliseconds since the last sound notification, or null. */
  sinceSoundMs: number | null;
  /** Quiet hours active (caps band at Show unless forced). */
  quietHours?: boolean;
}

/** Optional learned log-adjustments on attention pricing (defaults to 0; strictly preserves positivity). */
export interface PriceParams {
  /** Added to log(lambda - 1) while at desk (clamped [-1.2, 1.2]). */
  deskLambdaLog?: number;
  /** Added to log(switchMin) globally (clamped [-1.2, 1.2]). */
  switchLog?: number;
  /** Added to log(switchMin) during desk focus (clamped [-1.2, 1.2]). */
  deskSwitchLog?: number;
}

export interface AttentionPrice {
  /** Opportunity-cost multiplier on time spent now vs natural break (>= 1.0). */
  lambda: number;
  /** Context-switch cost in minutes (>= 0.1). */
  switchMin: number;
  /** Plain-English tag for the inferred moment state. */
  state: 'in_chat' | 'desk_flow' | 'away';
}

/**
 * Infer lambda(t) and switchMin(t) purely from observed activity and cyclic time of day.
 * Parameterized via exp(.) so neither quantity can ever invert negative under noisy updates.
 */
export function inferAttentionPrice(ctx: PriceContext, params: PriceParams = {}): AttentionPrice {
  const clampAdj = (x?: number) => Math.max(-1.2, Math.min(1.2, x ?? 0));
  const swAdj = Math.exp(clampAdj(params.switchLog));

  // Smooth cyclic circadian factor on switch cost (peaks near 02:30 at ~1.57×).
  const rad = (2 * Math.PI * ((ctx.hour % 24) + 24)) / 24;
  // cos(rad - 0.65) peaks near 02:30 (2.5h = 0.65 rad) and troughs near 14:30.
  const nightWave = Math.cos(rad - 0.65);
  const workWave = !ctx.weekend ? Math.max(0, Math.cos(rad - (2 * Math.PI * 13.5) / 24)) : 0;
  const circadian = Math.exp(0.45 * nightWave + 0.15 * workWave);

  // Sound cascade protection: rapid back-to-back sounds pay sharply higher switch cost.
  let burstMult = 1;
  if (ctx.sinceSoundMs !== null && ctx.sinceSoundMs >= 0) {
    if (ctx.sinceSoundMs < 5 * 60_000) burstMult = 2.0;
    else if (ctx.sinceSoundMs < 30 * 60_000) burstMult = 1.3;
  }

  if (ctx.desk) {
    const streak = Math.max(0, Math.min(60, ctx.deskStreakMin ?? 15));
    const flowExtra = 1.0 + 0.6 * (1 - Math.exp(-streak / 25));
    const lambda = 1.0 + flowExtra * Math.exp(clampAdj(params.deskLambdaLog));
    const deskSwAdj = Math.exp(clampAdj(params.deskSwitchLog));
    const switchMin = Math.max(0.1, 2.6 * circadian * burstMult * swAdj * deskSwAdj);
    return { lambda: round2(lambda), switchMin: round2(switchMin), state: ctx.inChat ? 'in_chat' : 'desk_flow' };
  }

  if (ctx.inChat) {
    const switchMin = Math.max(0.1, 0.9 * Math.min(1.5, circadian) * burstMult * swAdj);
    return { lambda: 1.0, switchMin: round2(switchMin), state: 'in_chat' };
  }

  const switchMin = Math.max(0.1, 0.95 * circadian * burstMult * swAdj);
  return { lambda: 1.15, switchMin: round2(switchMin), state: 'away' };
}

/**
 * Prior endorsed value multiplier m (endorsed minutes per actual minute spent) from social topology
 * and optional graph-neighbor hindsight observations. Passive reading never inflates m above 1.0.
 */
export function endorsedMultiplier(
  facts: Facts,
  part: Participation,
  opts: {
    priors?: GraphPriors | null;
    authorKey?: string | null;
    neighborLogMult?: ReadonlyMap<string, NeighborObservation>;
    explicitLogMult?: number;
    mailKind?: MailKind;
    contentLift?: number;
    senderOpenRate?: number;
    noticeUrgency?: 'high' | 'normal' | 'low';
    spoofed?: boolean;
    /** Fraction (0..1) of the recent observation window obscured by hub/account downtime; dampens passive noise & negative suppression. */
    observationGapFrac?: number;
  } = {},
): number {
  let m0: number;
  const lift = Math.max(0, Math.min(1, opts.contentLift ?? 0));
  const gapFrac = Math.max(0, Math.min(1, opts.observationGapFrac ?? 0));
  const noiseDiscount = 1 - 0.6 * gapFrac;

  if (facts.shape === 'mail') {
    const bond = facts.authorBond ?? (facts.known ? 0.3 : 0.15);
    const chatBond = facts.chatBond ?? 0;
    const topBond = Math.max(bond, chatBond);
    const kind: MailKind = opts.mailKind ?? (facts.bot ? 'automated' : facts.mention || facts.reply ? 'direct' : 'group');

    if (kind === 'direct') {
      if (facts.known || facts.reply) {
        m0 = Math.min(1.4, 0.95 + 0.35 * topBond + 0.25 * lift);
      } else {
        // Unknown 1:1 sender: boring cold mail stays below ROW_COST_MIN; questions, invites or real substance lift in.
        m0 = Math.min(1.25, 0.24 + 0.35 * topBond + 0.75 * lift);
      }
    } else if (kind === 'group') {
      const base = 0.22 + 0.5 * topBond + 0.45 * part.recent + 0.4 * lift;
      m0 = Math.min(part.recent > 0.2 ? 1.1 : 1.0, Math.max(0.15, base));
      if (facts.novel) m0 = Math.max(m0, 0.85);
    } else if (kind === 'automated') {
      m0 = Math.min(1.1, Math.max(0.06, 0.06 + 0.88 * lift));
    } else {
      m0 = Math.min(1.0, 0.03 + 0.22 * lift);
    }
    if (facts.keyword) m0 = Math.max(m0, 0.85);
    if (opts.spoofed) m0 *= 0.35;
  } else if (facts.shape === 'notice') {
    const urg = opts.noticeUrgency ?? 'normal';
    if (urg === 'high') {
      m0 = 1.15;
    } else if (urg === 'low') {
      m0 = Math.min(0.85, Math.max(0.08, 0.14 + 0.45 * lift));
    } else {
      const start = facts.mention || facts.keyword ? 0.92 : 0.72;
      m0 = Math.min(1.2, start + 0.35 * lift);
    }
    if (facts.keyword) m0 = Math.max(m0, 0.85);
  } else if (facts.bot) {
    m0 = 0.15;
  } else {
    const chatter = part.chatter ?? facts.chatter ?? 0;
    const share = part.share ?? 0;
    const engaged = Math.min(1, share * 3);
    const noise = chatter * (1 - engaged) * noiseDiscount;
    const bond = facts.authorBond ?? (facts.known ? 0.3 : 0.15);

    if (facts.shape === 'direct') {
      m0 = 0.95 + 0.35 * bond;
    } else if (facts.mention || facts.reply || facts.followed) {
      m0 = 0.9 + 0.25 * bond;
    } else if (facts.group || facts.keyword) {
      m0 = 0.85;
    } else if (facts.shape === 'group') {
      if (facts.cap || facts.native === 'none' || groupInboxOnly(facts)) {
        m0 = 0.15;
      } else {
        const chatBond = facts.chatBond ?? 0;
        const topBond = 0.55 * bond + 0.45 * chatBond;
        // Active participation (recent turn / continuation or habit) lifts the group cleanly, decaying as talk moves on.
        const activeLift = 0.72 * part.recent + 0.35 * part.habit;
        const base = 0.2 + 0.55 * part.intimacy + 0.25 * topBond * (0.4 + 0.6 * part.intimacy) + activeLift;
        m0 = Math.min(part.recent > 0.2 ? 1.05 : 0.98, Math.max(0.12, base - 0.32 * noise * (1 - 0.5 * part.intimacy) * (1 - 0.8 * part.recent)));
        if (facts.novel) m0 = Math.max(m0, 0.9);
      }
    } else if (facts.cap || facts.native === 'none') {
      m0 = 0.15;
    } else if (facts.everyone && facts.notify) {
      m0 = 0.9;
    } else if (facts.notify && facts.native === 'all') {
      m0 = Math.min(1.0, Math.max(0.2, 0.95 - 0.35 * noise));
    } else {
      const base = 0.08 + 0.3 * (facts.score ?? 0.15) + 0.12 * bond + 0.55 * part.recent + 0.25 * part.habit - 0.2 * noise;
      m0 = Math.min(0.85, Math.max(0.08, base));
    }
  }

  let logM = Math.log(Math.max(0.05, m0));
  if (opts.priors && opts.authorKey && opts.neighborLogMult?.size) {
    logM = smoothOverNeighbors(opts.priors, opts.authorKey, opts.neighborLogMult, logM, 2.0).value;
  }
  if (opts.explicitLogMult !== undefined) {
    // Under monitoring gaps, dampen negative suppression conservatively so unmonitored silence does not over-suppress.
    const effExplicit = opts.explicitLogMult < 0 && gapFrac > 0 ? opts.explicitLogMult * (1 - 0.5 * gapFrac) : opts.explicitLogMult;
    logM = Math.max(Math.log(0.05), Math.min(Math.log(2.5), logM + effExplicit));
  }
  return round3(Math.max(0.05, Math.min(2.5, Math.exp(logM))));
}

/** A message's worth and time sensitivity, independent of where or when it arrived. */
export interface MessageValue {
  /** Endorsed minutes per actual minute. */
  worth: number;
  /** At-decision rank feature. Older snapshots default to neutral. */
  preference?: number;
  urgency: [number, number, number, number];
  owed: number;
  addressed: boolean;
  confidence: number;
  version: number;
}

interface MessageInput {
  confidence?: number;
  facts: Facts;
  part: Participation;
  /** Can-wait probability vector [10m, 1h, 6h, 7d] summing to 1 (from loudness.ts / mailWaitVector / noticeWaitVector). */
  wait: readonly [number, number, number, number];
  /** Probability user will reply or act (0..1, from needsreply.ts / owed.ts / content judge). */
  pReply: number;
  /** Optional soft person-graph priors for n_eff and multiplier smoothing. */
  priors?: GraphPriors | null;
  /** Canonical author person key (person_id ?? identity_id). */
  authorKey?: string | null;
  /** Absolute user rule overrides. */
  rule?: 'always' | 'list';
  /** Optional neighbor log-multiplier observations from hindsight ratings. */
  neighborLogMult?: ReadonlyMap<string, NeighborObservation>;
  /** Optional explicit log-multiplier offset for this conversation/person. */
  explicitLogMult?: number;
  /** Soft format prior for mail (replaces hard personal-vs-bulk gate). */
  mailKind?: MailKind;
  /** Content-interest / action lift (0..1) from jev or embeddings. */
  contentLift?: number;
  /** Decayed sender/domain open rate (0..1) for mail reading affinity. */
  senderOpenRate?: number;
  /** Source urgency for notices ('high' | 'normal' | 'low'). */
  noticeUrgency?: 'high' | 'normal' | 'low';
  /** Spoof warning on mail: suppresses sound alerts and discounts multiplier. */
  spoofed?: boolean;
  /** Fraction (0..1) of the recent observation window lost to hub/account downtime. */
  observationGapFrac?: number;
}

/**
 * Can-wait probability vector [10m, 1h, 6h, 7d] for an email, summing to 1.
 * Sign-in codes spoil within minutes; newsletters have near-zero short-term spoilage (never buzz or shade-clutter);
 * jev's stop-now and action/invite scores shift mass into faster half-lives smoothly.
 */
export function mailWaitVector(opts: {
  code?: boolean;
  spoofed?: boolean;
  stopNow?: number | null;
  actionOrInvite?: number | null;
  urgent?: boolean;
  reply?: boolean;
  mailKind?: MailKind;
}): [number, number, number, number] {
  if (opts.code && !opts.spoofed) return [0.95, 0.04, 0.01, 0];
  const stop = Math.max(0, Math.min(1, opts.stopNow ?? 0));
  const act = Math.max(0, Math.min(1, opts.actionOrInvite ?? 0));
  if (opts.mailKind === 'newsletter' && stop < 0.65) {
    return [0.002, 0.008, 0.04, 0.95];
  }
  // Map stopNow (same scale as chat's STOP_QUESTION, where >= 0.05..0.2 is time-sensitive) into fast buckets.
  const actShift = opts.mailKind === 'automated' ? Math.max(0, act - 0.35) / 0.65 : act;
  const fast = Math.min(0.9, stop * 2.2 + (opts.urgent ? 0.18 : 0));
  const w10 = Math.min(0.85, fast * 0.65);
  const w60 = Math.min(0.85 - w10, fast * 0.35 + actShift * 0.25 + (opts.reply ? 0.08 : 0));
  const w360 = Math.min(0.95 - w10 - w60, (opts.mailKind === 'direct' ? 0.22 : 0.1) + act * 0.45 + (opts.reply ? 0.15 : 0));
  const w7d = Math.max(0.01, 1 - w10 - w60 - w360);
  const sum = w10 + w60 + w360 + w7d;
  return [round3(w10 / sum), round3(w60 / sum), round3(w360 / sum), round3(w7d / sum)];
}

/** Can-wait probability vector [10m, 1h, 6h, 7d] for a notice from source urgency and optional jev stop-now score. */
export function noticeWaitVector(urgency: 'high' | 'normal' | 'low', stopNow?: number | null): [number, number, number, number] {
  if (urgency === 'high') return [0.75, 0.2, 0.04, 0.01];
  if (urgency === 'low') return [0.005, 0.025, 0.12, 0.85];
  const stop = Math.max(0, Math.min(1, stopNow ?? 0));
  const w10 = Math.min(0.8, 0.03 + stop * 1.4);
  const w60 = Math.min(0.85 - w10, 0.14 + stop * 0.5);
  const w360 = Math.min(0.95 - w10 - w60, 0.45);
  const w7d = Math.max(0.02, 1 - w10 - w60 - w360);
  const sum = w10 + w60 + w360 + w7d;
  return [round3(w10 / sum), round3(w60 / sum), round3(w360 / sum), round3(w7d / sum)];
}

/** Compact physical breakdown kept in triage.loud_view.shadowVal (and used by replays & Why sheet). */
export interface ValueDecision {
  band: P.LoudBand;
  /** Expected total minutes if opened (readMin + pReply * extraReplyMin). */
  estMin: number;
  /** Total expected endorsed value V in endorsed minutes. */
  endorsedMin: number;
  /** Spoilage saved by Sound (3m) vs waiting for a silent notification in endorsed minutes. */
  spoilageSoundMin: number;
  /** Spoilage saved by a silent notification vs Inbox (4h) in endorsed minutes. */
  spoilageShowMin: number;
  /** Interruption cost of sounding now (lambda * switchMin + deferral premium) in endorsed minutes. */
  interruptCostMin: number;
  /** Inferred shadow price lambda(t) >= 1.0. */
  lambda: number;
  /** Inferred context-switch cost switchMin(t) >= 0.1. */
  switchMin: number;
  /** Effective independence delta n_eff in (0, 1]. */
  neff: number;
  /** Endorsed value multiplier m (endorsed min / actual min). */
  multiplier: number;
  /** Inferred moment state tag. */
  momentState: AttentionPrice['state'];
}

/** Fraction of value spoiled after waiting `delayMin` minutes under ordinal can-wait weights. */
function waitSpoilageFrac(wait: readonly [number, number, number, number], delayMin: number): number {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    s += wait[i] * (1 - Math.pow(2, -delayMin / HALF_LIFE_MIN[i]));
  }
  return s;
}

/** Group chatter under mentions-only settings can still rank in the inbox. Explicit rules take precedence. */
export function groupInboxOnly(f: Facts): boolean {
  return f.shape === 'group' && f.notify === false && !f.mention && !f.reply && !f.keyword && !f.followed;
}

export interface InterruptionInput extends Pick<MessageInput,
  'facts' | 'part' | 'authorKey' | 'priors' | 'explicitLogMult' | 'rule' | 'observationGapFrac' | 'spoofed'> {
  /** Expected read-only duration in minutes (from timecost.ts). */
  readMin: number;
  /** Expected reply-visit duration in minutes (from timecost.ts, >= readMin). */
  replyMin: number;
  /** Other recent speakers in the same conversation burst (for n_eff discounting in groups/channels). */
  recentSpeakers?: readonly string[];
  priceParams?: PriceParams;
  independence?: number;
  silentLoss?: number[];
  mailKind?: MailKind;
  senderOpenRate?: number;
  silently?: boolean;
}

export function computeMessageValue(input: MessageInput): MessageValue {
  const pReply = Math.max(0, Math.min(1, input.pReply));
  const directToYou =
    input.facts.shape === 'direct' ||
    (!!input.facts.mention && !input.facts.bot) ||
    !!input.facts.reply ||
    ((!!input.facts.keyword || !!input.facts.group) && input.rule !== 'list') ||
    pReply >= 0.35;
  return {
    worth: endorsedMultiplier(input.facts, input.part, input),
    urgency: [...input.wait],
    owed: pReply,
    addressed: directToYou,
    confidence: Math.max(0, Math.min(1, input.confidence ?? (input.facts.judge == null ? 0.5 : 0.9))),
    version: 1,
  };
}

/** Remaining urgency over the next hour, plus the slower-fading value of reading and replying. */
export function inboxImportance(value: MessageValue, ageMs: number): number {
  const age = Number.isFinite(ageMs) ? Math.max(0, ageMs) / 60_000 : 0;
  const near = waitSpoilageFrac(value.urgency, age + 60) - waitSpoilageFrac(value.urgency, age);
  const read = (value.addressed ? 0.32 : 0.2) * 2 ** (-age / HALF_LIFE_MIN[3]);
  const reply = value.owed * 2 ** (-age / 1440);
  return Math.max(0, Math.min(1, value.worth * (read + 0.65 * near + 0.4 * reply)));
}

const probability = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;

/** Chat stores JSON, mail and notices can supply the decoded field from their breakdown. */
export function storedValue(raw: unknown): MessageValue | null {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as MessageValue;
  if (v.version !== 1 || !Number.isFinite(v.worth) || v.worth < 0 ||
      typeof v.addressed !== 'boolean' || !probability(v.owed) || !probability(v.confidence) ||
      !Array.isArray(v.urgency) || v.urgency.length !== 4 || !v.urgency.every(probability)) return null;
  if (v.preference != null && (!Number.isFinite(v.preference) || Math.abs(v.preference) > 1)) return null;
  // The four probabilities are each rounded to three decimal places.
  return Math.abs(v.urgency.reduce((a, b) => a + b, 0) - 1) <= 0.0021 ? v : null;
}

/** Average loss, including misses. Each observation replaces one of thirty prior delays. */
function expectedLoss(delays: readonly number[], priorDelay: number, lossAt: (delay: number) => number) {
  const prior = Math.max(0, 30 - delays.length);
  return (prior * lossAt(priorDelay) + delays.reduce((sum, d) => sum + lossAt(d), 0)) / (prior + delays.length);
}

/** Expected spoilage is linear in the four wait buckets and the owed loss. Keep these five
 * coefficients for replay instead of copying the entire delivery history into each decision. */
export function silentLoss(ctx: PriceContext, direct: boolean) {
  if (!ctx.silentDelaysMin?.length) return undefined;
  return [...HALF_LIFE_MIN, direct ? 90 : 360].map((half) =>
    expectedLoss(ctx.silentDelaysMin!, ctx.inChat ? 5 : DELAY_MIN.show, (d) => 1 - 2 ** (-d / half)));
}

/** Compatibility entry point for replays and counterfactuals. */
export function scoreValue(input: MessageInput & InterruptionInput & { priceCtx: PriceContext }): ValueDecision {
  return decideInterrupt(computeMessageValue(input), input.priceCtx.silentDelaysMin, input.priceCtx, input);
}

export function independence(input: InterruptionInput) {
  return input.facts.shape === 'direct' || input.facts.mention || input.facts.reply || !input.recentSpeakers?.length
      ? 1
      : marginalNeff(input.priors ?? null, input.authorKey ?? null, input.recentSpeakers);
}

/** Only delivery prices the moment. Changing the price never changes the stored message. */
export function decideInterrupt(value: MessageValue, delays: readonly number[] | undefined, priceCtx: PriceContext,
  input: InterruptionInput): ValueDecision {
  const price = inferAttentionPrice(priceCtx, input.priceParams);
  const { worth: mult, owed: pReply, urgency } = value;
  // First contact earns the same delivery consideration without making every speaker an addressee.
  const directToYou = value.addressed || !!input.facts.novel;
  // Effective independence: DMs and direct mentions/replies are always independent (1.0);
  // group/channel bursts discount correlated tight-circle pile-ons.
  const neff = input.independence ?? independence(input);

  const readMin = Math.max(0.08, input.readMin);
  const replyMin = Math.max(readMin, input.replyMin);
  const extraReplyMin = Math.max(0, replyMin - readMin);
  const estMin = readMin + pReply * extraReplyMin;

  const bond = input.facts.authorBond ?? (input.facts.known ? 0.3 : 0.15);
  const activeThread = !directToYou && input.part.recent >= 0.25;
  const epistemicV =
    neff * mult * readMin +
    (input.facts.novel ? 0.8 * mult : 0) +
    (input.facts.keyword && input.rule !== 'list' ? 1.5 * mult : 0) +
    (input.facts.group && input.rule !== 'list' ? 1.2 * mult : 0) +
    (input.facts.shape !== 'direct' && input.part.recent >= 0.25 ? 0.65 * input.part.recent * mult : 0);
  const owedMult = input.explicitLogMult !== undefined && input.explicitLogMult < 0 ? mult : Math.max(0.5, mult);
  const owedV = pReply * owedMult * Math.max(0.4, extraReplyMin) * (1 + 0.5 * bond);
  // Timely coordination stakes: an urgent 15-second ping ("I'm outside") carries stakes beyond typing duration.
  const urgentScale = directToYou ? 1.0 : activeThread ? 0.45 : 0.22;
  const urgentStakesV = neff * mult * urgentScale * (7.5 * urgency[0] + 1.4 * urgency[1]);
  const endorsedMin = epistemicV + owedV + urgentStakesV;

  // Owed-reply half-life: faster for direct/close ties (~90m), slower for async groups (~6h).
  const owedHalfLifeMin = input.facts.shape === 'direct' ? 90 : 360;
  const spoilageAt = (d: number) => {
    const wf = waitSpoilageFrac(urgency, d);
    const of = 1 - Math.pow(2, -d / owedHalfLifeMin);
    return (epistemicV + urgentStakesV) * wf + owedV * (0.65 * wf + 0.35 * of);
  };

  const loss = input.silentLoss;
  const lossIfSilent = loss
    ? (epistemicV + urgentStakesV + 0.65 * owedV) * urgency.reduce((sum, p, i) => sum + p * loss[i], 0) + 0.35 * owedV * loss[4]
    : expectedLoss(delays ?? [], priceCtx.inChat ? 5 : DELAY_MIN.show, spoilageAt);
  const spoilageSoundMin = Math.max(0, lossIfSilent - spoilageAt(DELAY_MIN.sound));
  const spoilageShowMin = Math.max(0, spoilageAt(DELAY_MIN.inbox) - lossIfSilent);

  // Interruption cost = context switch paid at current lambda + deferral premium on work that could wait for a break.
  const interruptCostMin = price.lambda * price.switchMin + Math.max(0, price.lambda - 1) * Math.min(estMin, MAX_DEFER_MIN);

  // Shade clutter cost rises sharply for high-chatter unengaged bursts so noisy groups settle into Inbox/Unread,
  // discounted when recent observation gaps mean engagement could not be monitored.
  const chatter = input.part.chatter ?? input.facts.chatter ?? 0;
  const engaged = Math.min(1, Math.max((input.part.share ?? 0) * 3, input.part.read ?? 0));
  const gapDiscount = 1 - 0.6 * Math.max(0, Math.min(1, input.observationGapFrac ?? 0));
  const shadeCost = directToYou || activeThread ? SHADE_COST_MIN : SHADE_COST_MIN * (1 + 2.5 * chatter * (1 - engaged) * gapDiscount);

  let band: P.LoudBand;
  if (input.rule === 'always') {
    band = input.silently || input.spoofed ? 'show' : 'sound';
  } else if (input.rule === 'list' || groupInboxOnly(input.facts)) {
    band = endorsedMin > ROW_COST_MIN * 0.5 ? 'inbox' : 'unread';
  } else if (spoilageSoundMin > interruptCostMin) {
    band = input.silently || input.spoofed || priceCtx.quietHours ? 'show' : 'sound';
  } else if (spoilageShowMin > shadeCost) {
    band = 'show';
  } else if (endorsedMin > ROW_COST_MIN ||
      // A frequently opened newsletter can be listed without raising worth or justifying a push.
      (input.mailKind === 'newsletter' && (input.senderOpenRate ?? 0) >= 0.4 && (input.explicitLogMult ?? 0) >= 0)) {
    band = 'inbox';
  } else {
    band = 'unread';
  }

  return {
    band,
    estMin: round2(estMin),
    endorsedMin: round2(endorsedMin),
    spoilageSoundMin: round2(spoilageSoundMin),
    spoilageShowMin: round2(spoilageShowMin),
    interruptCostMin: round2(interruptCostMin),
    lambda: price.lambda,
    switchMin: price.switchMin,
    neff: round3(neff),
    multiplier: mult,
    momentState: price.state,
  };
}

/**
 * Map a physical ValueDecision smoothly onto the legacy [0, 100] visual compatibility scale
 * strictly within its band's range (unread 0..10, inbox 10..30, show 30..80, sound 80..100).
 */
export function valueLoudness(v: ValueDecision): number {
  const sq = (x: number) => Math.max(0, Math.min(1, x / (1 + Math.max(0, x))));
  if (v.band === 'sound') {
    const ratio = v.interruptCostMin > 0 ? Math.max(0, v.spoilageSoundMin - v.interruptCostMin) / v.interruptCostMin : 1;
    return Math.round(82 + 18 * sq(ratio));
  }
  if (v.band === 'show') {
    const frac = v.interruptCostMin > 0 ? Math.max(0, Math.min(1, v.spoilageSoundMin / v.interruptCostMin)) : 0.5;
    return Math.round(35 + 44 * frac);
  }
  if (v.band === 'inbox') {
    const frac = Math.max(0, Math.min(1, v.spoilageShowMin / Math.max(0.05, SHADE_COST_MIN)));
    return Math.round(12 + 17 * frac);
  }
  const frac = Math.max(0, Math.min(1, v.endorsedMin / Math.max(0.05, ROW_COST_MIN)));
  return Math.round(9 * frac);
}

/** Plain-English physical reasons (in minutes) for triage logs and the Why sheet. */
export function valueReasons(v: ValueDecision, opts: { rule?: string; silently?: boolean; part?: Participation } = {}): P.LoudReason[] {
  const out: P.LoudReason[] = [];
  if (opts.silently) out.push({ text: 'Sent silently: it never alerts', by: 0 });
  if (opts.rule) out.push({ text: opts.rule, by: 0 });
  const momentLabel = v.momentState === 'desk_flow' ? 'desk focus' : v.momentState === 'in_chat' ? 'in chat' : 'away';
  out.push({
    text: `Est. ${formatEstTime(v.estMin)} · endorsed ~${v.endorsedMin.toFixed(1)}m (${v.multiplier.toFixed(1)}×)`,
    by: 0,
  });
  if (v.band === 'sound' || v.band === 'show') {
    // A rule can override the cost comparison, and displayed values are rounded.
    const label = v.band === 'sound' ? 'Urgent spoilage' : 'Spoilage';
    out.push({ text: `${label} ~${v.spoilageSoundMin.toFixed(1)}m vs ${momentLabel} cost ~${v.interruptCostMin.toFixed(1)}m`, by: 0 });
  } else if (v.band === 'inbox') {
    out.push({ text: `4h spoilage ~${v.spoilageShowMin.toFixed(1)}m can wait in the inbox`, by: 0 });
  } else {
    out.push({ text: `Low endorsed value (~${v.endorsedMin.toFixed(2)}m) kept unread`, by: 0 });
  }
  if (opts.part && opts.part.recent >= 0.15) {
    out.push({ text: opts.part.cont !== undefined ? 'Carries on your conversation here' : 'You were talking here recently', by: 0, key: 'part:recent' });
  }
  if (v.neff < 0.9) {
    out.push({ text: `Cluster burst overlap discounted (${Math.round(v.neff * 100)}% independent)`, by: 0 });
  }
  return out;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const round3 = (x: number) => Math.round(x * 1000) / 1000;
