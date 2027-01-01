/**
 * One loudness scale (docs/notifications.md): how much of your attention a message is worth right now, 0 to 100, and
 * the band the devices draw from it (sound; show, silent in the shade; inbox; unread only).
 *
 * Four separate parts, each trained only by the answers and outcomes that concern it (loudlearn.ts):
 *  - want: the chance you'd be glad you saw it at all. Starts from social topology (DM, about you, group intimacy
 *    1 / log2(members), first-contact novelty for brand-new small groups, and smooth participation decay), never from
 *    a separate tier model, and moves with your answers and per-burst engagement (including negative outcomes when
 *    notified bursts go ignored).
 *  - can-wait: how fast it goes stale, as four half-life buckets (minutes, an hour, today, whenever), an ordinal
 *    logistic model on one urgency score. Starts from the local model's answer to the stop-now question
 *    (triage.ts STOP_QUESTION) against its bar, plus smooth participation and novelty.
 *  - owed: a person waiting on your reply (people only, never channels, bots or mail lists).
 *  - moment: the cost of interrupting you at this moment (a computer in use, the hour, minutes since the last sound),
 *    L2-shrunk toward its start so it stays calibrated and bounded.
 * There is no budget or cap: on a day full of things you want it sounds more.
 *
 *   lost(delay) = want · Σ wait_k (1 − 2^(−delay / halfLife_k)) + owed · min(delay, 1 day) / 1 day
 *   value(step) = lost(unread's delay) − lost(step's delay) − cost(step, moment)
 *   the step is the one of largest value; the loudness sits between its neighbours on the step's stretch.
 *
 * The values are weighed over five steps: unread (0-10), inbox (10-30), low show (30-55), high show (55-80) and sound
 * (80-100). Both middle steps are Show (silent in the phone's shade). List-only and natively muted places cap at Inbox.
 */
import type * as P from '@dither-chat/protocol';
import { BAND_NAME, bandOf, decayed } from '@dither-chat/protocol';
import { describe, features, voteWeight, type Facts, type Namer } from './learn.ts';
import { continuationRecent, continuationScore, type ContinuationFacts } from './continuation.ts';

type Band = P.LoudBand;
/** The scale's five steps (above): the low one is the bottom of Show. */
type Step = Band | 'low';
const STEPS: readonly Step[] = ['unread', 'inbox', 'low', 'show', 'sound'];
const STEP_RANGE: Record<Step, readonly [number, number]> = { unread: [0, 10], inbox: [10, 30], low: [30, 55], show: [55, 80], sound: [80, 100] };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How long each step keeps you from a message, roughly: the low step is a silent row you come across in a while. */
const DELAY: Record<Step, number> = { sound: 3 * MIN, show: 20 * MIN, low: 3 * HOUR, inbox: 8 * HOUR, unread: 24 * HOUR };
/** What each step costs you before the moment is counted, against what a message is worth (want 1 is "surely glad"). */
const INTERRUPT: Record<Step, number> = { sound: 0.3, show: 0.15, low: 0.06, inbox: 0.036, unread: 0 };
/** The can-wait buckets' half-lives. */
const HALF_LIFE = [10 * MIN, HOUR, 6 * HOUR, 7 * DAY] as const;
/** P(needed within bucket k) = sigmoid(urgency + CUTS[k]); urgency is the log-odds of "needed within the hour". */
const CUTS = [-1.5, 0, 2] as const;
/** The alert chance of a message the local model was not asked about. */
const UNJUDGED = 0.02;
/** An unjudged message that is directly to you or in a brand-new small group: not known to keep for days. */
const UNJUDGED_DIRECT = 0.12;

/** Continuous participation in a conversation, scaled by social topology (intimacy) and chatter volume. */
export interface Participation {
  /** 1 for a DM, 1 / log2(effectiveSize) for a group (blending members and active speakers), 0.1 for a channel/thread. */
  intimacy: number;
  /**
   * How much it carries on your conversation here, 0 to 1. In a group, channel or thread, from the exchange since your
   * last turn (continuation.ts); in a DM, or where that is not known, the recency of your last message (half-life
   * scales with intimacy).
   */
  recent: number;
  /** In a group, channel or thread within three days of your turn: the chance you answer it, from the exchange alone. */
  cont?: number;
  /** Long-term opening-answer habit here, 0 to 1, scaled by effective intimacy. */
  habit: number;
  /** Log-compressed trailing chatter velocity (0..1, log1p(msgsPerDay) / log1p(100)). */
  chatter?: number;
  /** Your decayed share of messages here (0..1, Laplace-smoothed). */
  share?: number;
  /** Reading engagement from place_usage (0..1, decayed visits & reading minutes). */
  read?: number;
  /** Distinct non-self speakers over the last 14 days, when known. */
  activeSpeakers?: number;
}

/** Trailing chatter stats from interact.ts (`Interactions.chatter`). */
interface ChatterStats {
  msgsPerDay: number;
  activeSpeakers: number;
  share: number;
  total: number;
}

/** Log-compressed trailing message velocity, 0 (silent/new) to 1 (100+ msgs/day). */
export const chatterScale = (msgsPerDay: number) => Math.min(1, Math.log1p(Math.max(0, msgsPerDay)) / Math.log1p(100));

/**
 * Reading engagement in a place from `place_usage` (0..1): blends active reading minutes (half-life 7d) and visit
 * frequency so read-mostly chats you open every day stay warm even if you rarely post.
 */
export function readAffinityOf(usage: { score: number; visitScore: number; at: number } | null | undefined, now: number): number {
  if (!usage) return 0;
  const minutes = Math.max(0, decayed(usage.score, usage.at, now)) / 60;
  const visits = Math.max(0, decayed(usage.visitScore, usage.at, now));
  return round3(0.5 * (1 - Math.exp(-minutes / 45)) + 0.5 * (1 - Math.exp(-visits / 4)));
}

/**
 * Social intimacy of a place: 1 for a DM, 1 / log2(effectiveSize) for a group, 0.1 for a channel or thread.
 * As message history accumulates (`historyTotal`), raw `members` smoothly blends with `sqrt(members * (activeSpeakers + 1))`
 * so lurkers in a quiet friend group don't dilute its intimacy while noisy megagroups stay quiet.
 */
export function intimacyOf(shape: string, members?: number, activeSpeakers?: number, historyTotal = 0): number {
  if (shape === 'direct') return 1;
  if (shape === 'group') {
    const raw = members && members > 0 ? Math.max(2, members) : 6;
    let eff = raw;
    if (activeSpeakers !== undefined && historyTotal > 0) {
      const w = Math.min(1, historyTotal / 15);
      const active = Math.max(2, activeSpeakers + 1);
      const adjusted = members && members > 0 ? Math.sqrt(raw * active) : active;
      eff = (1 - w) * raw + w * adjusted;
    }
    return 1 / Math.log2(Math.max(2, eff));
  }
  return 0.1;
}

/**
 * Continuous participation features as of a message. `cont` is the exchange since your last turn (continuation.ts):
 * where given, outside a DM, it says how much the message carries on your conversation in place of the clock. A reply
 * to you or a mention are weighed as such elsewhere, so here they count only as the exchange's shape.
 */
export function participationOf(shape: string, members: number | undefined, sinceOwn: number | null, answerRate: number, chatter?: ChatterStats, read = 0, cont?: ContinuationFacts | null): Participation {
  const intimacy = intimacyOf(shape, members, chatter?.activeSpeakers, chatter?.total ?? 0);
  // Half-life: ~2.25h in a DM, ~75m in a 4-person group, ~33m in a 100-person group, ~27m in a channel.
  const halfLife = 15 * MIN + intimacy * 2 * HOUR;
  const shaped = cont && shape !== 'direct' ? continuationScore({ ...cont, replyToMe: false, mentionsMe: false }) : null;
  const recent = shaped !== null ? continuationRecent(shaped) : sinceOwn !== null ? 2 ** (-Math.max(0, sinceOwn) / halfLife) : 0;
  const habit = Math.min(1, Math.max(0, answerRate) * (shape === 'group' ? Math.min(1, intimacy * 2.5) : 1));
  const chatterScore = chatter ? round3(chatterScale(chatter.msgsPerDay)) : 0;
  const share = chatter ? round3(Math.min(1, Math.max(0, chatter.share))) : 0;
  const readVal = round3(Math.min(1, Math.max(0, read)));
  return {
    intimacy: round3(intimacy),
    recent: round3(recent),
    ...(shaped !== null ? { cont: shaped } : {}),
    habit: round3(habit),
    ...(chatterScore > 0 ? { chatter: chatterScore } : {}),
    ...(share > 0 ? { share } : {}),
    ...(readVal > 0.01 ? { read: readVal } : {}),
    ...(chatter?.activeSpeakers ? { activeSpeakers: chatter.activeSpeakers } : {}),
  };
}

/** Starting want probability from social topology, people-graph closeness, reading engagement, and trailing chatter volume. */
export function wantPrior(f: Facts, part: Participation): number {
  if (f.bot) return 0.2;
  const chatter = part.chatter ?? f.chatter ?? 0;
  const share = part.share ?? 0;
  const read = part.read ?? 0;
  // High volume where you neither post nor regularly read damps want; chats you read or post in aren't penalized as noise.
  const engaged = Math.min(1, Math.max(share * 3, read));
  const noise = chatter * (1 - engaged);
  if (f.shape === 'direct') {
    const base = f.known ? 0.85 : 0.78;
    const bond = f.authorBond ?? (f.known ? 0.3 : 0.2);
    return clampP(base + 0.1 * bond);
  }
  if (f.followed) return 0.78;
  if (f.mention || f.reply) return clampP(0.85 + 0.08 * (f.authorBond ?? 0));
  if (f.group || f.keyword) return 0.75;
  if (f.shape === 'group') {
    if (f.cap || f.native === 'none') return 0.15;
    let base = 0.08 + 0.65 * part.intimacy;
    if (f.authorBond !== undefined || f.chatBond !== undefined) {
      const bond = 0.55 * (f.authorBond ?? 0) + 0.45 * (f.chatBond ?? 0);
      base += 0.28 * bond * (0.4 + 0.6 * part.intimacy);
    } else if (f.known) {
      base += 0.06 * part.intimacy;
    }
    if (read > 0) base += 0.16 * read * (0.4 + 0.6 * part.intimacy);
    base -= 0.28 * noise * (1 - 0.5 * part.intimacy);
    if (f.novel) base = Math.max(base, 0.82);
    return clampP(Math.max(0.05, base));
  }
  if (f.cap || f.native === 'none') return 0.12;
  if (f.everyone && f.notify) return 0.4;
  if (f.notify && f.native === 'all') return clampP(Math.max(0.12, 0.44 + 0.08 * read - 0.15 * noise));
  return clampP(Math.max(0.03, 0.05 + 0.3 * (f.score ?? 0.15) + 0.12 * (f.authorBond ?? 0) + 0.1 * read - 0.08 * noise));
}

const WANT_RECENT = 1.2;
const WANT_HABIT = 1.0;
const WAIT_DIRECT = 0.9;
const WAIT_ABOUT = 0.9;
const WAIT_SOFT_ABOUT = 0.5;
const WAIT_NOVEL = 1.4;
const WAIT_HABIT = 1.0;
const waitRecent = (intimacy: number) => 1.4 + 0.8 * intimacy;

const startAlert = (alert: number | undefined, f: Facts) => {
  if (f.bot) return UNJUDGED;
  if (alert !== undefined) return alert;
  return f.shape === 'direct' || f.mention || f.reply || f.novel ? UNJUDGED_DIRECT : UNJUDGED;
};

/** A sound's cost multipliers, in log, by kind of moment, before anything is learned. */
const MOMENT_START: Record<string, number> = { all: 0, desk: Math.log(3), 'hour:night': Math.log(1.5), 'hour:morning': 0, 'hour:day': 0, 'hour:evening': 0, burst5: Math.log(4), burst30: Math.log(1.5) };
/** How far your answers may move a moment's cost from its start, in log. */
const MOMENT_REACH = 1.5;
/** L2 shrinkage on moment cost updates: a few answers move it cleanly without drifting unboundedly. */
const MOMENT_LAMBDA = 1.5;
/** Your nudge (Settings: how readily it sounds), on the cost of a sound. */
const NUDGE: Record<P.AttentionPrefs['readily'], number> = { less: 1.6, learned: 1, more: 0.6 };

/** The moment a message arrives in. */
export interface Moment {
  /** A computer is in use (and you said it comes first). */
  desk: boolean;
  /** The local hour, 0-23. */
  hour: number;
  /** Since the last sound, or null. */
  sinceSound: number | null;
}

const hourKey = (h: number) => (h < 7 || h >= 23 ? 'hour:night' : h < 12 ? 'hour:morning' : h < 18 ? 'hour:day' : 'hour:evening');
/** The moment's kinds, as model keys. */
export function momentKeys(m: Pick<Moment, 'desk' | 'hour' | 'sinceSound'>): string[] {
  const out = ['all', hourKey(m.hour)];
  if (m.desk) out.push('desk');
  if (m.sinceSound !== null && m.sinceSound < 5 * MIN) out.push('burst5');
  else if (m.sinceSound !== null && m.sinceSound < 30 * MIN) out.push('burst30');
  return out;
}

/** What a message's loudness is worked out from. */
export interface LoudInput {
  facts: Facts;
  words: readonly string[];
  /** The local model's calibrated alert chance (judgedAlert); absent when the local model was not asked. */
  alert?: number;
  /** Smooth participation in this conversation; defaults to idle with the place's intimacy. */
  part?: Participation;
  /** The needs-reply chance where the inbox knows it (attention.ts); else worked out from the message. */
  owed?: number | null;
  /** On refinement the fast pass already applied the author multiplier. */
  resolvedOwed?: number;
  moment: Moment;
  /** A rule of yours: Always alert (100), List only / natively muted (capped at Inbox, never pushes). */
  rule?: 'always' | 'list';
}

/** What the answers and engagement taught each part (loudlearn.ts trains it). Weights in log-odds, by feature. */
export interface AttnModel {
  /** 2: decoupled want prior, group intimacy, normalized ordinal wait cuts, L2-shrunk moment. */
  v: 2;
  want: Record<string, number>;
  wait: Record<string, number>;
  /** Per person, on the owed part. */
  owed: Record<string, number>;
  /** Per kind of moment, on a sound's cost, added to MOMENT_START. */
  moment: Record<string, number>;
  /** Answers it learned from. */
  answers?: number;
  learnedAt?: number | null;
}
export const emptyAttnModel = (): AttnModel => ({ v: 2, want: {}, wait: {}, owed: {}, moment: {} });
export const validAttnModel = (m: unknown): m is AttnModel => !!m && typeof m === 'object' && (m as AttnModel).v === 2 && ['want', 'wait', 'owed', 'moment'].every((k) => typeof (m as any)[k] === 'object');

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const clampP = (p: number) => Math.max(0.001, Math.min(0.999, p));
const logit = (p: number) => Math.log(clampP(p) / (1 - clampP(p)));

const partOf = (f: Facts, p?: Participation): Participation => (f.bot ? { intimacy: 0, recent: 0, habit: 0 } : (p ?? { intimacy: intimacyOf(f.shape, f.members), recent: 0, habit: 0 }));

/** The features of a message for the want and can-wait models: learn.ts's, plus smooth participation, chatter, and closeness. */
function attnFeatures(f: Facts, ws: readonly string[], part: Participation): [string, number][] {
  const out = features(f, ws);
  if (part.recent > 0.01) out.push(['part:recent', part.recent]);
  if (part.habit > 0.01) out.push(['part:habit', part.habit]);
  const chatter = part.chatter ?? f.chatter ?? 0;
  if (chatter > 0.05) out.push(['part:chatter', chatter]);
  if ((part.share ?? 0) > 0.02) out.push(['part:share', part.share!]);
  if ((part.read ?? 0) > 0.02) out.push(['part:read', part.read!]);
  if ((f.authorBond ?? 0) > 0.05) out.push(['bond:author', f.authorBond!]);
  if ((f.chatBond ?? 0) > 0.05) out.push(['bond:chat', f.chatBond!]);
  return out;
}

const kindOf = (feature: string) => feature.slice(0, feature.search(/[:&]|$/));

/**
 * L2 penalties for the loudness model: interaction features (`&you` / `&!you`) are held *more* firmly than main
 * effects so a single mark in a large group cannot double-count `conv` + `conv&!you` and explode the whole chat.
 */
function attnLambda(k: string): number {
  const interaction = k.includes('&');
  switch (kindOf(k)) {
    case 'conv':
      return interaction ? 2.0 : 1.5;
    case 'author':
      return interaction ? 2.0 : 1.5;
    case 'w':
      return 2.0;
    case 'space':
      return interaction ? 8.0 : 6.0;
    case 'part':
    case 'bond':
      return 5.0;
    case 'all':
      return 80;
    default:
      return 35;
  }
}

/** Policy version for `waitLambda` / `attnLambda`; bumping forces LoudLearner to refit stored v2 models on startup. */
export const WAIT_POLICY_VERSION = 2;

/**
 * Can-wait cuts are normalized by the number of labelled cuts (1/3 each for Sound) and urgZ starts deep in the tail
 * (UNJUDGED = 0.02, logit -3.89), so chat/person/word need gentler L2 shrinkage than want for one Sound or
 * Should-have-alerted mark to move urgency meaningfully. Because `wait` has no implicit negative labels, global and
 * generic/negated flags (`!mention`, `!reply`, `notify`, `part:*`, `bond:*`, etc.) are pinned at 0 (`Infinity`) so
 * selection-biased explicit marks cannot inflate urgency across unrelated messages.
 */
function waitLambda(k: string): number {
  const kind = kindOf(k);
  if (kind !== 'conv' && kind !== 'author' && kind !== 'w' && kind !== 'space') return Infinity;
  const base = attnLambda(k);
  return kind === 'conv' || kind === 'author' ? base * 0.75 : base;
}

/**
 * Learned `want` logit delta solely from targets that `Hindsight` intentionally excludes (`w:*` topic words and
 * non-DM `conv:*&!you` ambient group/channel quieting), so `value.ts` never double-counts chat/person answers or
 * passive behavior (including ordinary DM feedback, where `learn.ts` also emits `conv:*&!you`).
 */
export function residualWantDelta(f: Facts, ws: readonly string[], part: Participation, m: AttnModel): number {
  const p = partOf(f, part);
  let sum = 0;
  for (const [k, x] of attnFeatures(f, ws, p)) {
    if (k.startsWith('w:') || (f.shape !== 'direct' && k.startsWith('conv:') && k.endsWith('&!you'))) sum += (m.want[k] ?? 0) * x;
  }
  return sum;
}

/** A person, not a channel, a bot or a mail list: owed is about people only (group intimacy scales it smoothly). */
const isPerson = (f: Pick<Facts, 'shape' | 'bot' | 'author' | 'known' | 'mention' | 'reply' | 'authorBond'>, intimacy: number) =>
  !f.bot && !!f.author && (f.shape === 'direct' || (f.shape === 'group' && (!!f.mention || !!f.reply || ((!!f.known || (f.authorBond ?? 0) >= 0.3) && intimacy >= 0.25))));

/** Where the parts stand for a message, in log-odds and costs, before the bands. */
interface Resolved {
  wantZ: number;
  urgZ: number;
  owed: number;
  /** log-multiplier of a sound's cost, and of a silent row's (a computer in use only). */
  soundLog: number;
  showLog: number;
  rule?: 'always' | 'list';
}

interface Scored {
  loudness: number;
  band: Band;
  want: number;
  wait: [number, number, number, number];
}

/** The bands' values, and where the best one sits. */
function score(r: Resolved): Scored {
  const want = sigmoid(r.wantZ);
  const cum = CUTS.map((c) => sigmoid(r.urgZ + c));
  const wait: [number, number, number, number] = [cum[0], Math.max(0, cum[1] - cum[0]), Math.max(0, cum[2] - cum[1]), Math.max(0, 1 - cum[2])];
  const lost = (d: number) => want * wait.reduce((s, p, k) => s + p * (1 - 2 ** (-d / HALF_LIFE[k])), 0) + (r.owed * Math.min(d, DAY)) / DAY;
  const cost = (b: Step) => (b === 'sound' ? INTERRUPT.sound * Math.exp(r.soundLog) : b === 'show' ? INTERRUPT.show * Math.exp(r.showLog) : INTERRUPT[b]);
  const base = lost(DELAY.unread);
  const gain = STEPS.map((b) => base - lost(DELAY[b]));
  const c = STEPS.map(cost);
  const v = STEPS.map((_, k) => gain[k] - c[k]);
  let i = 0;
  for (let k = 1; k < v.length; k++) if (v[k] > v[i]) i = k;
  // List only / natively muted places stay in the inbox (step 1, loudness 10..29.9) and never push.
  const capped = r.rule === 'list' && i > 1;
  if (capped) i = 1;
  const [lo, hi] = STEP_RANGE[STEPS[i]];
  // Compare against the best rival on each side (not just i±1); for `unread` (i === 0), measure the highest fraction
  // gain[k] / cost[k] across all louder steps so a message 71% of the way to Sound ranks above one 24% to Inbox.
  const down = i > 0 ? v[i] - Math.max(...v.slice(0, i)) : null;
  const up = i < v.length - 1 ? v[i] - Math.max(...v.slice(i + 1)) : null;
  let pos: number;
  if (capped) pos = 0.99;
  else if (down !== null && up !== null) pos = down + up > 0 && Number.isFinite(up) ? down / (down + up) : 0;
  else if (down !== null) pos = 1 - Math.exp(-down / 0.2);
  else {
    let best = 0;
    for (let k = 1; k < STEPS.length; k++) if (c[k] > 0 && Number.isFinite(c[k])) best = Math.max(best, gain[k] / c[k]);
    pos = best;
  }
  pos = Math.max(0, Math.min(0.999, Number.isFinite(pos) ? pos : 0));
  let loudness = Math.round((lo + pos * (hi - lo)) * 10) / 10;
  if (i < STEPS.length - 1 && loudness >= hi) loudness = Math.round((hi - 0.1) * 10) / 10;
  if (r.rule === 'always') loudness = 100;
  return { loudness, band: bandOf(loudness), want, wait };
}

/** The owed part before what was learned: the inbox's needs-reply chance where it knows it, else from the message. */
function owedStart(i: LoudInput, part: Participation): number {
  if (!isPerson(i.facts, part.intimacy)) return 0;
  const f = i.facts;
  if (typeof i.owed === 'number') {
    const scale = f.shape === 'direct' || f.mention || f.reply ? 1 : Math.min(1, part.intimacy * 2);
    return i.owed * scale;
  }
  return f.shape === 'direct' ? (f.question ? 0.5 : 0.25) : f.question && (f.mention || f.reply) ? 0.35 : f.mention || f.reply ? 0.15 : 0;
}

interface LoudOut {
  loudness: number;
  band: Band;
  parts: P.LoudParts;
  reasons: P.LoudReason[];
}

/** Starting log-odds for want and wait before learned weights, used identically by resolve() and trainAttn(). */
function startLogits(f: Facts, part: Participation, alert: number | undefined): { wantZ0: number; urgZ0: number } {
  const p = partOf(f, part);
  const wantZ0 = logit(wantPrior(f, p)) + WANT_RECENT * p.recent + WANT_HABIT * p.habit;
  const a0 = startAlert(alert, f);
  const directWait = !f.bot && f.shape === 'direct' ? WAIT_DIRECT : 0;
  const aboutWait = !f.bot && (f.mention || f.reply) ? WAIT_ABOUT : !f.bot && (f.group || f.keyword || f.followed) ? WAIT_SOFT_ABOUT : 0;
  const novelWait = !f.bot && f.novel ? WAIT_NOVEL : 0;
  const urgZ0 = logit(a0) + directWait + aboutWait + novelWait + waitRecent(p.intimacy) * p.recent + WAIT_HABIT * p.habit;
  return { wantZ0, urgZ0 };
}

/**
 * How many points of loudness each part of the model gave a message (the calibration feed's "What was it wrong
 * about?"): the person, the chat, the topic, how long it can wait, and the moment's cost of a sound.
 */
export function partPoints(i: LoudInput, m: AttnModel, readily: P.AttentionPrefs['readily'] = 'learned'): Record<'person' | 'chat' | 'topic' | 'wait' | 'moment', number> {
  const { r, fs, part, nudge } = resolve(i, m, readily);
  const s = score(r).loudness;
  const learned = (pre: (k: string) => boolean) => ({
    want: fs.reduce((t, [k, x]) => t + (pre(k) ? (m.want[k] ?? 0) * x : 0), 0),
    wait: fs.reduce((t, [k, x]) => t + (pre(k) ? (m.wait[k] ?? 0) * x : 0), 0),
  });
  const without = (alt: Partial<Resolved>) => Math.round((s - score({ ...r, ...alt }).loudness) * 10) / 10;
  const f = i.facts;
  const person = learned((k) => k.startsWith('author:') || k === 'bond:author');
  const chat = learned((k) => k.startsWith('conv:') || k.startsWith('space:') || k.startsWith('part:') || k === 'bond:chat' || k === 'group:size');
  const topic = learned((k) => k.startsWith('w:'));
  const chatWait = (!f.bot && f.shape === 'direct' ? WAIT_DIRECT : 0) + (!f.bot && f.novel ? WAIT_NOVEL : 0) + waitRecent(part.intimacy) * part.recent + WAIT_HABIT * part.habit;
  const chatWant = WANT_RECENT * part.recent + WANT_HABIT * part.habit;
  const topicWait = !f.bot && (f.mention || f.reply) ? WAIT_ABOUT : !f.bot && (f.group || f.keyword) ? WAIT_SOFT_ABOUT : 0;
  return {
    person: without({ wantZ: r.wantZ - person.want, urgZ: r.urgZ - person.wait, owed: 0 }),
    chat: without({ wantZ: r.wantZ - chat.want - chatWant, urgZ: r.urgZ - chat.wait - chatWait }),
    topic: without({ wantZ: r.wantZ - topic.want, urgZ: r.urgZ - topic.wait - topicWait }),
    wait: without({ urgZ: logit(UNJUDGED) }),
    moment: without({ soundLog: nudge, showLog: nudge / 2 }),
  };
}

/** Where the parts stand for a message, with its features: what loudness() and partPoints() start from. */
function resolve(i: LoudInput, m: AttnModel, readily: P.AttentionPrefs['readily']) {
  const part = partOf(i.facts, i.part);
  const fs = attnFeatures(i.facts, i.words, part);
  const sum = (w: Record<string, number>) => fs.reduce((s, [k, x]) => s + (w[k] ?? 0) * x, 0);
  const { wantZ0, urgZ0 } = startLogits(i.facts, part, i.alert);
  const alert = startAlert(i.alert, i.facts);
  const author = i.facts.author ? `author:${i.facts.author}` : null;
  const owedMult = author ? 2 * sigmoid(m.owed[author] ?? 0) : 1;
  const keys = momentKeys(i.moment);
  const mom = (k: string) => (MOMENT_START[k] ?? 0) + Math.max(-MOMENT_REACH, Math.min(MOMENT_REACH, m.moment[k] ?? 0));
  const nudge = Math.log(NUDGE[readily] ?? 1);
  const r: Resolved = {
    wantZ: wantZ0 + sum(m.want),
    urgZ: urgZ0 + sum(m.wait),
    owed: i.resolvedOwed ?? Math.min(1, owedStart(i, part) * owedMult),
    soundLog: keys.reduce((s, k) => s + mom(k), 0) + nudge,
    // A silent row costs the same at a desk: the computer coming first is about sounds.
    showLog: nudge / 2,
    ...(i.rule ? { rule: i.rule } : {}),
  };
  return { r, fs, part, alert, author, keys, mom, nudge };
}

/** One message's loudness, its parts, and what moved it, by how many points (each part taken away in turn). */
export function loudness(i: LoudInput, m: AttnModel, readily: P.AttentionPrefs['readily'] = 'learned', namer?: Namer | null): LoudOut {
  const { r, fs, part, alert, author, keys, mom, nudge } = resolve(i, m, readily);
  const deskLog = i.moment.desk ? mom('desk') : 0;
  const s = score(r);
  const parts: P.LoudParts = {
    want: round3(s.want),
    wait: s.wait.map(round3) as P.LoudParts['wait'],
    owed: round3(r.owed),
    moment: round3(Math.exp(r.soundLog)),
  };
  if (r.rule === 'always') return { loudness: 100, band: 'sound', parts, reasons: [{ text: 'A rule of yours: always alert', by: 100 }] };

  const f = i.facts;
  const reasons: P.LoudReason[] = [];
  const by = (alt: Partial<Resolved>) => Math.round(s.loudness - score({ ...r, ...alt }).loudness);
  const add = (text: string, n: number, key?: string) => {
    if (Math.abs(n) >= 1) reasons.push({ text, by: n, ...(key ? { key } : {}) });
  };
  if (i.alert !== undefined && !f.bot) {
    add(alert >= 0.5 ? "Can't wait an hour (local model: yes)" : 'Can wait an hour or more (local model)', by({ urgZ: r.urgZ - logit(alert) + logit(startAlert(undefined, f)) }));
  }
  if (!f.bot && f.shape === 'direct') add('A direct message', by({ wantZ: r.wantZ - (logit(wantPrior(f, part)) - logit(0.3)), urgZ: r.urgZ - WAIT_DIRECT }));
  if (!f.bot && f.followed) add('A reply to a post you follow', by({ wantZ: r.wantZ - (logit(wantPrior(f, part)) - logit(0.3)), urgZ: r.urgZ - WAIT_SOFT_ABOUT }));
  if (!f.bot && (f.mention || f.reply || f.group)) add(f.mention ? 'Mentions you' : f.reply ? 'Replies to your message' : 'Mentions a group you are in', by({ wantZ: r.wantZ - (logit(wantPrior(f, part)) - logit(0.3)), urgZ: r.urgZ - (f.mention || f.reply ? WAIT_ABOUT : WAIT_SOFT_ABOUT) }));
  if (!f.bot && f.keyword) add('Says one of your keywords', by({ wantZ: r.wantZ - (logit(wantPrior(f, part)) - logit(0.3)), urgZ: r.urgZ - WAIT_SOFT_ABOUT }));
  if (!f.bot && f.novel) add('A new group', by({ wantZ: r.wantZ - (logit(0.82) - logit(0.35)), urgZ: r.urgZ - WAIT_NOVEL }));
  if (part.recent >= 0.15) add(part.cont !== undefined ? 'Carries on your conversation here' : 'You were talking here recently', by({ wantZ: r.wantZ - WANT_RECENT * part.recent, urgZ: r.urgZ - waitRecent(part.intimacy) * part.recent }), 'part:recent');
  if (part.habit >= 0.1) add('You often reply here', by({ wantZ: r.wantZ - WANT_HABIT * part.habit, urgZ: r.urgZ - WAIT_HABIT * part.habit }), 'part:habit');
  if (!f.bot && (f.authorBond ?? 0) >= 0.45 && f.shape !== 'direct') {
    const noBond = wantPrior({ ...f, authorBond: 0 }, part);
    add('Someone you talk with often', by({ wantZ: r.wantZ - (logit(wantPrior(f, part)) - logit(noBond)) }), 'bond:author');
  }
  const chatter = part.chatter ?? f.chatter ?? 0;
  if (!f.bot && chatter >= 0.5 && (part.share ?? 0) < 0.1 && !f.mention && !f.reply) {
    const quietPrior = wantPrior({ ...f, chatter: 0 }, { ...part, chatter: 0 });
    add('Busy chat', by({ wantZ: r.wantZ + (logit(quietPrior) - logit(wantPrior(f, part))) }), 'part:chatter');
  }
  if (!f.bot && f.shape === 'group' && f.members && f.members > 20 && !f.mention && !f.reply) {
    add(`Large group (${f.members} members)`, by({ wantZ: r.wantZ + (logit(0.45) - logit(wantPrior(f, part))) }));
  }
  const learned = fs
    .flatMap(([k, x]) => [
      { k, head: 'want' as const, z: (m.want[k] ?? 0) * x },
      { k, head: 'wait' as const, z: (m.wait[k] ?? 0) * x },
    ])
    .filter((e) => Math.abs(e.z) >= 0.2)
    .sort((a, b) => Math.abs(b.z) - Math.abs(a.z))
    .slice(0, 3);
  for (const e of learned) {
    const what = featureLabel(e.k, namer);
    const n = by(e.head === 'want' ? { wantZ: r.wantZ - e.z } : { urgZ: r.urgZ - e.z });
    add(`${what}: ${e.head === 'want' ? (e.z > 0 ? 'you said it matters' : 'you said it does not matter') : e.z > 0 ? 'you said it could not wait' : 'you said it could wait'}`, n, e.k);
  }
  if (r.owed > 0.05) add(`${namer && i.facts.author ? namer.person(i.facts.author) : 'They'} may be waiting on your reply`, by({ owed: 0 }), author ?? undefined);
  if (i.moment.desk) add('A computer is in use', by({ soundLog: r.soundLog - deskLog }));
  if (keys.includes('burst5') || keys.includes('burst30')) add('A sound only minutes ago', by({ soundLog: r.soundLog - mom(keys.includes('burst5') ? 'burst5' : 'burst30') }));
  const hk = hourKey(i.moment.hour);
  if (Math.abs(mom(hk)) >= 0.1) add(hk === 'hour:night' ? 'Late at night' : 'At this time of day', by({ soundLog: r.soundLog - mom(hk) }));
  if (Math.abs(mom('all')) >= 0.1) add(mom('all') > 0 ? 'Your answers: sounds have often been more than needed' : 'Your answers: you wanted to know sooner', by({ soundLog: r.soundLog - mom('all') }));
  if (nudge) add(readily === 'less' ? 'You asked it to sound less readily' : 'You asked it to sound more readily', by({ soundLog: r.soundLog - nudge, showLog: r.showLog - nudge / 2 }));
  if (r.rule === 'list') reasons.push({ text: 'List only or muted on the network: stays in the inbox', by: 0 });
  reasons.sort((a, b) => Math.abs(b.by) - Math.abs(a.by));
  reasons.unshift({ text: `${BAND_NAME[s.band]}: wanted ${pct(s.want)}, ${staleWords(s.wait)}`, by: 0 });
  return { loudness: s.loudness, band: s.band, parts, reasons };
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const pct = (x: number) => `${Math.round(x * 100)}%`;
function staleWords(w: readonly number[]): string {
  const k = w.indexOf(Math.max(...w));
  return ['goes stale in minutes', 'keeps for about an hour', 'keeps for the day', 'keeps for days'][k];
}

/** The decision code a band is stored as, so older apps and the inbox keep working: sound push, show quiet, inbox digest, unread drop. */
export const BAND_DECISION: Record<Band, P.NotifyTier> = { sound: 'push', show: 'quiet', inbox: 'digest', unread: 'drop' };
/** Reverse mapping from stored decision code to band. */
export const TIER_BAND: Record<P.NotifyTier, Band> = { push: 'sound', quiet: 'show', digest: 'inbox', drop: 'unread' };

// ------------------------------------------------------------------ learning

/**
 * One thing it learns from: a message's facts as decided, smooth participation, and what an answer or engagement says
 * of each part. `only` keeps the example to the features of one scope (this chat, this person, this topic).
 */
export interface AttnExample {
  facts: Facts;
  words: readonly string[];
  part?: Participation;
  /** The local model's calibrated alert chance, when it was asked. */
  alert?: number;
  want?: 0 | 1;
  /** Labels for the cuts: needed within 10 minutes, an hour, the day. Normalized by the number of labelled cuts. */
  wait?: [(0 | 1)?, (0 | 1)?, (0 | 1)?];
  /** The person matters (1) or not (0), on the owed part. */
  owed?: 0 | 1;
  /** `conv_ambient` scopes to `conv:<id>&!you` so quieting group chatter never penalizes mentions, replies, or DMs. */
  only?: 'conv' | 'conv_ambient' | 'author' | 'words';
  /** Target offset on a sound's cost at the moment it came (+ dearer, − cheaper, in log), L2-shrunk toward 0. */
  moment?: { keys: string[]; by: number };
  weight: number;
  at: number;
}

/** The weight of each kind of label (docs/notifications.md, "What it learns from"). */
export const ATTN_WEIGHTS = {
  answer: 1,
  mark: 1,
  replied: 0.3,
  tapped: 0.15,
  opened: 0.05,
  swiped: 0.1,
  ignoredNotified: 0.08,
  ignoredBurst: 0.03,
  afterSound: 0,
} as const;

/** Fit every part to its examples. A few hundred answers and a few thousand behaviour labels: well under a second. */
export function trainAttn(examples: readonly AttnExample[], rejected: ReadonlySet<string> = new Set(), now = Date.now()): AttnModel {
  const m = emptyAttnModel();
  // `rejected` holds "head|feature" (learnedList's keys): what you told it to forget, for that part only.
  const scoped = (e: AttnExample) => (k: string) =>
    !e.only ||
    (e.only === 'conv'
      ? k === `conv:${e.facts.conversation}`
      : e.only === 'conv_ambient'
        ? k === `conv:${e.facts.conversation}&!you`
        : e.only === 'author'
          ? k === `author:${e.facts.author}`
          : k.startsWith('w:'));
  const rowsWant: Row[] = [];
  const rowsWait: Row[] = [];
  const rowsOwed: Row[] = [];
  const momNum: Record<string, number> = {};
  const momDen: Record<string, number> = {};
  for (const e of examples) {
    const part = partOf(e.facts, e.part);
    const all = attnFeatures(e.facts, e.words, part).filter(([k]) => scoped(e)(k));
    const wantFs = all.filter(([k]) => !rejected.has(`want|${k}`));
    const waitFs = all.filter(([k]) => !rejected.has(`wait|${k}`));
    const { wantZ0, urgZ0 } = startLogits(e.facts, part, e.alert);
    if (e.want !== undefined && wantFs.length) rowsWant.push({ fs: wantFs, z0: wantZ0, y: e.want, c: e.weight });
    if (e.wait && waitFs.length) {
      const nCuts = e.wait.filter((y) => y !== undefined).length;
      if (nCuts > 0) {
        const w = e.weight / nCuts;
        e.wait.forEach((y, c) => y !== undefined && rowsWait.push({ fs: waitFs, z0: urgZ0 + CUTS[c], y, c: w }));
      }
    }
    const a = e.facts.author ? `author:${e.facts.author}` : null;
    if (e.owed !== undefined && a && !rejected.has(`owed|${a}`)) rowsOwed.push({ fs: [[a, 1]], z0: 0, y: e.owed, c: e.weight });
    if (e.moment && e.moment.by !== 0) {
      for (const k of e.moment.keys) {
        if (rejected.has(`moment|${k}`)) continue;
        momNum[k] = (momNum[k] ?? 0) + e.moment.by * e.weight;
        momDen[k] = (momDen[k] ?? 0) + e.weight;
      }
    }
  }
  m.want = fit(rowsWant, attnLambda);
  m.wait = fit(rowsWait, waitLambda);
  m.owed = fit(rowsOwed, () => 1.5);
  for (const k of Object.keys(momNum)) {
    const v = momNum[k] / (momDen[k] + MOMENT_LAMBDA);
    if (Math.abs(v) >= 1e-3) m.moment[k] = round4(Math.max(-MOMENT_REACH, Math.min(MOMENT_REACH, v)));
  }
  m.answers = examples.filter((e) => e.weight >= 0.5).length;
  m.learnedAt = now;
  return m;
}

interface Row {
  fs: [string, number][];
  z0: number;
  y: 0 | 1;
  c: number;
}

/** Weighted L2 logistic regression by cyclic coordinate Newton steps, as learn.ts train. */
function fit(rows: Row[], lam: (k: string) => number, sweeps = 12): Record<string, number> {
  const index = new Map<string, number>();
  const names: string[] = [];
  const ids = rows.map((r) => r.fs.map(([k]) => index.get(k) ?? (index.set(k, names.push(k) - 1), names.length - 1)));
  const at: { i: number; x: number }[][] = names.map(() => []);
  rows.forEach((r, i) => ids[i].forEach((f, j) => at[f].push({ i, x: r.fs[j][1] })));
  const L = names.map(lam);
  const w = new Float64Array(names.length);
  const z = rows.map((r) => r.z0);
  for (let s = 0; s < sweeps; s++) {
    let moved = 0;
    for (let f = 0; f < names.length; f++) {
      if (!Number.isFinite(L[f])) continue;
      let g = L[f] * w[f];
      let H = L[f];
      for (const { i, x } of at[f]) {
        const p = sigmoid(z[i]);
        g += rows[i].c * (p - rows[i].y) * x;
        H += rows[i].c * p * (1 - p) * x * x;
      }
      const d = Math.max(-2, Math.min(2, -g / H));
      if (!d) continue;
      w[f] += d;
      for (const { i, x } of at[f]) z[i] += d * x;
      moved = Math.max(moved, Math.abs(d));
    }
    if (moved < 1e-4) break;
  }
  const out: Record<string, number> = {};
  for (let f = 0; f < names.length; f++) if (Math.abs(w[f]) >= 1e-3) out[names[f]] = round4(w[f]);
  return out;
}
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Older positive answers count less, as marks do (learn.ts voteWeight). */
export const answerWeight = voteWeight;

/** Negative answers halve every 30 days with no permanent floor, and each later self-writing session halves them again. */
export const NEGATIVE_HALF_LIFE = 30 * DAY;
const NEGATIVE_CUTOFF = 0.01;
export function negativeAnswerWeight(at: number, now: number, reengagements = 0): number {
  const w = 2 ** (-Math.max(0, now - at) / NEGATIVE_HALF_LIFE) * 0.5 ** Math.max(0, reengagements);
  return w < NEGATIVE_CUTOFF ? 0 : w;
}

function featureLabel(k: string, n: Namer | null | undefined): string {
  switch (k) {
    case 'part:recent':
      return 'Recent talking';
    case 'part:habit':
      return 'Usually replying';
    case 'part:chatter':
      return 'Chat volume';
    case 'part:share':
      return 'Your share of the chat';
    case 'part:read':
      return 'Reading here regularly';
    case 'bond:author':
      return 'Closeness to sender';
    case 'bond:chat':
      return 'Closeness to group';
    default:
      return n ? describe(k, n) : k;
  }
}

/** The biggest things learned, in words, for "What it learned" (with Forget). */
export function learnedList(m: AttnModel, n: Namer | null, max = 12): { key: string; text: string; by: number }[] {
  const out: { key: string; text: string; by: number }[] = [];
  const name = (k: string) => featureLabel(k, n);
  for (const [k, w] of Object.entries(m.want)) if (Math.abs(w) >= 0.15) out.push({ key: `want|${k}`, text: `${name(k)}: ${w > 0 ? 'matters more' : 'matters less'}`, by: w });
  for (const [k, w] of Object.entries(m.wait)) if (Math.abs(w) >= 0.15) out.push({ key: `wait|${k}`, text: `${name(k)}: ${w > 0 ? 'can wait less' : 'can wait longer'}`, by: w });
  for (const [k, w] of Object.entries(m.owed)) if (Math.abs(w) >= 0.15) out.push({ key: `owed|${k}`, text: `${name(k)}: ${w > 0 ? 'waiting on you counts more' : 'waiting on you counts less'}`, by: w });
  const MOMENT_WORDS: Record<string, string> = { all: 'Any sound', desk: 'A sound while a computer is in use', 'hour:night': 'A sound at night', 'hour:morning': 'A sound in the morning', 'hour:day': 'A sound in the afternoon', 'hour:evening': 'A sound in the evening', burst5: 'A sound minutes after another', burst30: 'A sound within half an hour of another' };
  for (const [k, w] of Object.entries(m.moment)) if (Math.abs(w) >= 0.1) out.push({ key: `moment|${k}`, text: `${MOMENT_WORDS[k] ?? k}: ${w > 0 ? 'costs more' : 'costs less'}`, by: w });
  return out.sort((a, b) => Math.abs(b.by) - Math.abs(a.by)).slice(0, max);
}
