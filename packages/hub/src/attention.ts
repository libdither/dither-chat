/**
 * The inbox's order: how much each conversation needs you, from its metadata only (docs/inbox.md).
 *
 * Two halves:
 *  - features: a fold over each conversation's messages in order (who wrote, when, who replied to whom, mentions,
 *    triage decisions), kept per conversation with a cursor. New messages are added as they arrive; an older one
 *    (backfill, imported history) makes the conversation fold again from the start, in batches, once it is quiet.
 *  - the score: those features plus unread state, mutes and time spent (usage.ts), at a given moment, with the
 *    reasons in words.
 *
 * Nothing here reads what was said. "Asks a question" comes from triage's stored decision, never from the text.
 */
import type * as P from '@dither-chat/protocol';
import { decayed, EXPLORE_REASON, USAGE_HALF_LIFE } from '@dither-chat/protocol';
import { readPosition } from './readposition.ts';
import type { ReplyMarkChange, Store } from './store.ts';
import type { OpenReply, Triage } from './triage.ts';
import { preferences } from './preferences.ts';
import { inboxImportance, storedValue } from './value.ts';
import type { ActivityStore } from './activity.ts';
import type { MailSide } from './rank.ts';
import { requestHeld } from './add.ts';
import { QUIET_VARIANTS, QUIET_VARIANTS_SQL } from './feed.ts';
import { sliced, whole, type SliceOptions } from './slices.ts';
import { noteWork } from './stalls.ts';
import { foldMark, NEEDS_HOLD } from './replymarks.ts';
import { emptyTally, FEATURE_HALF_LIFE, medianLatency, record, recordDismissed, REPLY_WINDOW, replyRate, sumTallies, tallyAt, toward, type Tally } from './tally.ts';
import { DEFAULT_OWED_TABLE, fitOwedTable, OWED_SHOWN, owedChance, rateBucket, turnRate, validTable, type OwedTable, type OwedTurn } from './owed.ts';
import { calibrationReport, fitNeedsModelSteps, lateRate, needsChance, needsOutcomes, RECORD_AGES, turnMessagesQuery, validNeedsModel, type CalibrationReport, type MessageFacts, type NeedsModel, type TurnMessages } from './needsreply.ts';
import { clusterAnswered, smoothOverNeighbors, type GraphPriors, type NeighborObservation } from './graph-priors.ts';
import { fitTimeCost, loadVisitObs, predictTimeCost, type TimeCostModel } from './timecost.ts';
import { clipIntervals, hasGapTable, intersectIntervals, mergeIntervals, ongoingAccountGaps, overlapMs, readHubGaps, type Interval } from './downtime.ts';
import { jobFailed } from './errors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** In a small group, the first message from someone else this soon after yours answers you. */
const FOLLOW_UP = HOUR;
/** A group this size or smaller (you included) is talking to you. */
const SMALL_GROUP = 6;
/** 4 kept settled turns. 5 repaired deleted turns. 6 reads group questions from facts. */
const FEATURE_VERSION = 6;
/** A conversation that got older messages folds again once none have arrived for this long. */
const QUIET = 5_000;
/** Scores move with time (an unanswered message ages, recency fades): all are recomputed this often. */
const RESCORE_EVERY = 5 * MIN;
/** Conversations scored between turns of the event loop when all are. */
export const RESCORE_STEP = 32;

// ------------------------------------------------------------------ features

// The tallies of reply habits are in tally.ts.
export { emptyTally,   medianLatency, record,    sumTallies,  type Tally } from './tally.ts';


/** How a turn came to be owed; `marked`: you marked one of its messages "Reply needed". */
export type OwedKind = 'direct' | 'mention' | 'reply' | 'question' | 'answer' | 'marked';

/** Messages from others since your last one; `addressed` is the first of them meant for you. */
export interface Turn {
  since: number;
  count: number;
  addressed: number | null;
  kind: OwedKind | null;
  author: string | null;
  authorKey: string | null;
  /** The first addressed message. Older folds only kept its timestamp. */
  messageId?: string;
  /** When you marked one of its messages "Reply needed": owed in full for NEEDS_HOLD from then, until you answer. */
  held?: number | null;
}

export interface ConvState {
  /** The decayed sums below are as of this time. */
  at: number;
  /** Messages from others, from you, and those triage put in a tier (an alert, a Conversation, the list): decayed. */
  received: number;
  sent: number;
  pushed: number;
  tally: Tally;
  totalReceived: number;
  totalSent: number;
  lastReceived: number | null;
  lastSent: number | null;
  /** The last message was yours. */
  lastWasMine: boolean;
  turn: Turn | null;
  /** The latest message triage put in a tier. */
  lastPush: { ts: number; id: string } | null;
}

export const freshState = (): ConvState => ({
  at: 0,
  received: 0,
  sent: 0,
  pushed: 0,
  tally: emptyTally(),
  totalReceived: 0,
  totalSent: 0,
  lastReceived: null,
  lastSent: null,
  lastWasMine: false,
  turn: null,
  lastPush: null,
});

/** One message as the fold sees it: no text. */
export interface FoldMessage {
  id: string;
  ts: number;
  author: string | null;
  /** The author's person, else the identity. */
  authorKey: string | null;
  mine: boolean;
  bot: boolean;
  mentionsMe: boolean;
  repliesToMe: boolean;
  /** Triage detected a question. */
  question: boolean;
  pushed: boolean;
  /** Deleted, or a system line: moves the cursor, counts for nothing. */
  ignore: boolean;
  /** You reacted to it: an answer, as far as what you owe goes. */
  reactedByMe?: boolean;
  /** You marked it "No reply needed": what was owed up to it is settled, as dismissed (replymarks.ts). */
  clearedByMe?: boolean;
  /** You marked it "Reply needed", at this time: the turn is held (replymarks.ts). */
  neededByMe?: number | null;
}

export interface Place {
  shape: P.Shape;
  /** Listed members, you included; 0 when the network does not list them (big channels). */
  members: number;
  /** How long a turn stays owed before it runs out unanswered: REPLY_WINDOW, three days; mail's is two weeks. */
  window?: number;
}


/** Bring the state's sums to `when` if that is later; returns the weight of something that happened at `when`. */
function advance(s: ConvState, when: number): number {
  if (when < s.at) return toward(when, s.at);
  const f = toward(s.at, when);
  s.received *= f;
  s.sent *= f;
  s.pushed *= f;
  s.at = when;
  return 1;
}





/** Whether a message from someone else is meant for you, and how. */
function addressedKind(m: FoldMessage, place: Place, s: ConvState): OwedKind | null {
  if (m.mine || m.bot || place.shape === 'self') return null;
  if (place.shape === 'direct') return 'direct';
  if (m.mentionsMe) return 'mention';
  if (m.repliesToMe) return 'reply';
  const small = place.shape === 'group' && place.members > 0 && place.members <= SMALL_GROUP;
  if (small && m.question) return 'question';
  if (small && s.lastWasMine && s.lastSent !== null && m.ts - s.lastSent <= FOLLOW_UP) return 'answer';
  return null;
}

/** A turn the fold closed: answered at `answeredAt` (`timed`: whether that is when, false for a reaction), or (null) it ran out. */
export interface Settled {
  addressed: number;
  kind: OwedKind | null;
  authorKey: string | null;
  answeredAt: number | null;
  timed: boolean;
  /** You marked it "No reply needed". */
  dismissed?: boolean;
}
type OnSettle = (t: Settled) => void;

/** The open turn is over: answered at `answeredAt`, or (null) it ran out. `timed`: whether that is when you answered. */
function settle(s: ConvState, tallyOf: (key: string) => Tally, answeredAt: number | null, timed = true, onSettle?: OnSettle, window = REPLY_WINDOW) {
  const t = s.turn;
  if (!t || t.addressed === null) return;
  const latency = answeredAt === null ? null : answeredAt - t.addressed;
  const when = answeredAt ?? t.addressed + window;
  record(s.tally, when, latency, timed, window);
  if (t.authorKey) record(tallyOf(t.authorKey), when, latency, timed, window);
  onSettle?.({ addressed: t.addressed, kind: t.kind, authorKey: t.authorKey, answeredAt, timed });
}

/**
 * Add one message, in (ts, rowid) order. `tallyOf` gives this conversation's tally for an author, to update;
 * `onSettle` hears of each turn it closes (the owed table learns from them: owed.ts).
 */
export function foldMessage(s: ConvState, tallyOf: (key: string) => Tally, m: FoldMessage, place: Place, onSettle?: OnSettle) {
  if (m.ignore) return;
  if (m.mine) {
    s.sent += advance(s, m.ts);
    s.totalSent++;
    s.lastSent = Math.max(s.lastSent ?? 0, m.ts);
    settle(s, tallyOf, m.ts, true, onSettle, place.window);
    s.turn = null;
    s.lastWasMine = true;
    return;
  }
  const w = advance(s, m.ts);
  s.received += w;
  s.totalReceived++;
  s.lastReceived = Math.max(s.lastReceived ?? 0, m.ts);
  if (m.pushed) {
    s.pushed += w;
    if (!s.lastPush || m.ts >= s.lastPush.ts) s.lastPush = { ts: m.ts, id: m.id };
  }
  // A message you marked "Reply needed" is meant for you, whatever else it is.
  const kind = addressedKind(m, place, s) ?? (m.neededByMe != null && !m.bot && place.shape !== 'self' ? 'marked' : null);
  s.lastWasMine = false;
  s.turn ??= { since: m.ts, count: 0, addressed: null, kind: null, author: null, authorKey: null };
  s.turn.count++;
  if (!kind) return acknowledge(s, tallyOf, m, onSettle, place.window);
  // Unanswered for so long it ran out: that turn is over, and this one starts the clock again.
  if (s.turn.addressed !== null && m.ts - s.turn.addressed > (place.window ?? REPLY_WINDOW)) {
    settle(s, tallyOf, null, true, onSettle, place.window);
    s.turn = { since: m.ts, count: 1, addressed: null, kind: null, author: null, authorKey: null };
  }
  if (s.turn.addressed === null) Object.assign(s.turn, { addressed: m.ts, messageId: m.id, kind, author: m.author, authorKey: m.authorKey });
  acknowledge(s, tallyOf, m, onSettle, place.window);
  if (m.neededByMe != null && s.turn) s.turn.held = Math.max(s.turn.held ?? 0, m.neededByMe);
}

/**
 * A reaction of yours to a message from someone else answers what was owed up to it: a 👍 is often the whole reply.
 * It counts where the message is, since reactions carry no time, so what they wrote after it is owed afresh. It
 * counts toward how often you answer, not how fast.
 */
function acknowledge(s: ConvState, tallyOf: (key: string) => Tally, m: FoldMessage, onSettle?: OnSettle, window?: number) {
  if (s.turn?.addressed == null) return;
  if (m.reactedByMe) {
    settle(s, tallyOf, m.ts, false, onSettle, window);
    s.turn = null;
  } else if (m.clearedByMe) dismiss(s, tallyOf, m, onSettle);
}

/**
 * "No reply needed" on a message settles what was owed up to it, as a reaction does, but as dismissed: it counts
 * neither as addressed nor as answered, so how often you answer is what you answer of what you meant to.
 */
function dismiss(s: ConvState, tallyOf: (key: string) => Tally, m: FoldMessage, onSettle?: OnSettle) {
  const t = s.turn!;
  recordDismissed(s.tally, m.ts);
  if (t.authorKey) recordDismissed(tallyOf(t.authorKey), m.ts);
  onSettle?.({ addressed: t.addressed!, kind: t.kind, authorKey: t.authorKey, answeredAt: null, timed: false, dismissed: true });
  s.turn = null;
}

/** Count the first transition into a notified tier at the original message age. */
export function foldLatePush(s: ConvState, id: string, ts: number) {
  s.pushed += ts >= s.at ? 1 : toward(ts, s.at);
  if (!s.lastPush || ts >= s.lastPush.ts) s.lastPush = { ts, id };
}

/** Triage decided after the message was folded: a push counts, and a question in a small group opens what you owe. */
function lateTriage(s: ConvState, place: Place, m: Pick<FoldMessage, 'id' | 'ts' | 'author' | 'authorKey'>, d: { pushed: boolean; question: boolean }): boolean {
  let changed = false;
  if (d.pushed) {
    foldLatePush(s, m.id, m.ts);
    changed = true;
  }
  const small = place.shape === 'group' && place.members > 0 && place.members <= SMALL_GROUP;
  const t = s.turn;
  if (d.question && small && t && t.addressed === null && m.ts >= t.since) {
    Object.assign(t, { addressed: m.ts, messageId: m.id, kind: 'question', author: m.author, authorKey: m.authorKey });
    changed = true;
  }
  return changed;
}

// ------------------------------------------------------------------ reading features at a moment

/**
 * How an unanswered message used to weigh as it aged: all of it through the first day, then half every two days.
 * Replaced by the owed table (owed.ts), which asks how likely an answer still is at that age; kept for `explain` and
 * the replays, to compare.
 */
export function owedCurve(age: number): number {
  if (age < 0) return 0;
  return age <= DAY ? 1 : 2 ** (-(age - DAY) / (2 * DAY));
}

/** A decayed sum with half-life `h`, as a steady rate per day. */
const perDay = (sum: number, h: number) => (sum * Math.LN2) / (h / DAY);

// ------------------------------------------------------------------ the score

export const WEIGHTS = {
  /** An unanswered message, times the chance you still answer it in time (owed.ts). */
  owed: 60,
  /** Per unread DM message or mention, up to `unreadCap` of them. */
  unreadAddressed: 12,
  /**
   * Per unread @everyone, @all, @here or @topic, up to `unreadCap`: it pinged you with everyone else, so it counts
   * more than a message that did not and less than one to you.
   */
  unreadWildcard: 6,
  /** Per other unread message, up to `unreadCap`. */
  unreadOther: 3,
  unreadCap: 3,
  /** Anything unread at all. */
  unreadAny: 8,
  /** An alert or a Conversation message you have not read (or swiped away). */
  pinged: 15,
  /** An alert you have not seen, on top: with `ALERT_PIN` it sorts before everything else. */
  alerted: 40,
  /** The importance, 0 to 1, of the newest unread message triage put in a tier, times this. */
  importance: 25,
  /** A conversation going on now (you wrote, they wrote around then), halving each `liveHalfLife` after your last message. */
  live: 30,
  liveHalfLife: 30 * MIN,
  /** Their message and yours this close together make it a conversation rather than a one-off. */
  liveGap: HOUR,
  /** Relationship strength 0..1 times this. */
  relationship: 25,
  /** Noise fit -1..1: drowning sinks this much, quiet-but-engaged rises `quiet`. */
  noise: 20,
  quiet: 8,
  /** The latest message, halving each `recencyHalfLife`: the tiebreaker. */
  recency: 10,
  recencyHalfLife: DAY,
  /** You were here, halving each `visitedHalfLife` since you left: the chat you were just in stays near the top. */
  visited: 30,
  visitedHalfLife: 2 * HOUR,
  /** At or above this (without `visited`), a conversation needs you. */
  needs: 20,
  /** Muted places sit here, ordered among themselves by recency. */
  mutedFloor: -50,
  /** Learned notification preference -1..1 (loudlearn.ts `affinity`): Louder lifts a chat, Quieter sinks it. */
  affinity: 15,
  /** A local model's importance 0..1 times this (follow-up; nothing provides it yet). */
  judged: 10,
};

export interface ScoreInput {
  now: number;
  shape: P.Shape;
  members: number;
  lastMessageAt: number | null;
  state: ConvState;
  /** Your answers to whoever you owe, over all your conversations with them. */
  author: Tally | null;
  /** Their name, for the reasons. */
  authorName: string | null;
  unread: number;
  /** Unread mentions of you, `wildcards` among them. */
  mentions: number;
  /** Of `mentions`, the @everyone-style ones (vantage.wildcards); absent, none. */
  wildcards?: number;
  /** The first reason of an unread alert or Conversation message, until you swipe its notification away. */
  pinged: string | null;
  /** That message is an alert. */
  alerted?: boolean;
  /** The importance, 0 to 1, of the selected unread message at its current age, until you swipe it away. */
  importance?: number | null;
  /** Where the mute comes from, when the place is muted or kept to the list. */
  muted: string | null;
  /** usage.ts: decayed seconds and visits (half-life a week) as of `at` (the last time you were there), and the last visit. */
  usage: { score: number; visitScore: number; at: number; lastVisit: number | null } | null;
  /** Follow-up seam: a local model's answer for this conversation (AttentionJudge). */
  judged?: Judged | null;
  /**
   * Where triage put the newest unread message it decided on (your vote, else its decision), and your votes on this
   * conversation's messages lately, up a level and down (decayed, VOTE_HALF_LIFE). The replay fills them in to try
   * them as features of the learned order (rank.ts TRIAGE_FEATURES); the hub does not yet.
   */
  level?: P.TriageDecision | null;
  votes?: { up: number; down: number } | null;
  /** The owed table to weigh an unanswered turn by (owed.ts); the default one when not given. */
  owedTable?: OwedTable | null;
  /** The needs-reply model (needsreply.ts) over the table; the table's chance alone when not given. */
  needsModel?: NeedsModel | null;
  /** The open turn's messages from others, as facts (needsreply.ts), for the needs-reply model. */
  turnMessages?: readonly MessageFacts[] | null;
  /** Optional graph-neighborhood late reply rate at this turn's age (graph-priors.ts). */
  nbrLate?: number | null;
  /** Optional cluster explaining-away score (0..0.9) for group/thread turns. */
  clusterAnswered?: number | null;
  /** Optional reciprocal mutual attention minutes (1-year half-life) with the turn's author. */
  meMin?: number | null;
  /** Learned loudness preference for this chat (and peer in a DM), -1..1 (loudlearn.ts `affinity`). */
  affinity?: number;
  /** Physical endorsed attention value in minutes from the latest unread message's value engine decision, if any. */
  valueEndorsed?: number | null;
  /** Unmonitored hub/account downtime overlapping the open turn [turn.addressed, now], ms: subtracted from effective reply-decay age. */
  downtimeMs?: number;
}

/** Added to the score of a conversation with an alert you have not seen: above any score the formula or the model gives. */
export const ALERT_PIN = 1000;
/** An alert is pinned this long at most: what could not wait an hour is, a day later, an unread message like any other. */
export const PIN_FOR = DAY;

/** A vote on a message counts half after two weeks, as far as the learned order goes. */
export const VOTE_HALF_LIFE = 14 * DAY;
const LEVEL_ORDER: Record<P.TriageDecision, number> = { silent: -1, drop: 0, digest: 1, quiet: 2, push: 3 };
/** A vote's direction: 1 up a level or more, −1 down, 0 "it was right". */
export const voteDirection = (decision: P.TriageDecision, feedback: P.TriageDecision): number => Math.sign(LEVEL_ORDER[feedback] - LEVEL_ORDER[decision]);

/** Votes as of `now`: up and down, each decayed by VOTE_HALF_LIFE; votes after `now` do not count yet. */
export function votesAt(votes: readonly { at: number; dir: number }[] | undefined, now: number): { up: number; down: number } | null {
  if (!votes?.length) return null;
  let up = 0;
  let down = 0;
  for (const v of votes) {
    if (v.at > now) continue;
    const w = 2 ** (-(now - v.at) / VOTE_HALF_LIFE);
    if (v.dir > 0) up += w;
    else if (v.dir < 0) down += w;
  }
  return up || down ? { up, down } : null;
}

export interface Judged {
  /** 0..1: does the latest message need a reply from you. */
  needsReply: number;
  /** 0..1. */
  importance: number;
  reason: string;
}

/** Per-place volume against your engagement. Kept so triage can use it later (docs/inbox.md). */
export interface Noise {
  receivedPerDay: number;
  pushedPerDay: number;
  /** Your messages and visits per day. */
  engagedPerDay: number;
  /** -1: busy and you never take part .. 1: quiet and you always do. */
  fit: number;
}

export interface Scored {
  score: number;
  needs: boolean;
  reasons: string[];
  /** Each term's points. */
  parts: Record<string, number>;
  noise: Noise;
  relationship: number;
  /** When the turn you owe began, while its chance is worth showing (OWED_SHOWN); null otherwise. */
  owedSince: number | null;
  /**
   * The open turn as weighed: its age, your reply rate there, and the chance it needs a reply (needsreply.ts: that you
   * still answer it in time; 1 while held), with the owed table's chance alone (`table`).
   */
  owed: { age: number; rate: number; chance: number; table: number; held?: boolean } | null;
  /** The chance it needs a reply as shown (to 5 points), while the turn is shown as owed and not held; else null. */
  needsReply: number | null;
}

/** "Likely needs a reply: 70%", or "May need a reply: 30%" below even odds. */
const needsReplyText = (p: number) => `${p >= 0.5 ? 'Likely needs a reply' : 'May need a reply'}: ${Math.round(p * 100)}%`;
/** A chance as shown: to 5 points, so a row is not sent again for every point it moves. */
const shownChance = (p: number) => Math.round(p * 20) / 20;

function noiseOf(s: ConvState, usage: ScoreInput['usage'], now: number): Noise {
  const receivedPerDay = perDay(decayed(s.received, s.at, now, FEATURE_HALF_LIFE), FEATURE_HALF_LIFE);
  const pushedPerDay = perDay(decayed(s.pushed, s.at, now, FEATURE_HALF_LIFE), FEATURE_HALF_LIFE);
  const sentPerDay = perDay(decayed(s.sent, s.at, now, FEATURE_HALF_LIFE), FEATURE_HALF_LIFE);
  const visitsPerDay = usage ? perDay(decayed(usage.visitScore, usage.at, now), USAGE_HALF_LIFE) : 0;
  const engagedPerDay = sentPerDay + visitsPerDay;
  const fit = Math.max(-1, Math.min(1, Math.log2((1 + 4 * engagedPerDay) / (1 + receivedPerDay + pushedPerDay)) / 5));
  return { receivedPerDay, pushedPerDay, engagedPerDay, fit };
}

/** 0..1, and which part says the most. For a direct place, pools the correspondent's tally (e.g. brand-new email threads). */
function relationshipOf(s: ConvState, usage: ScoreInput['usage'], now: number, shape?: P.Shape, author?: Tally | null): { strength: number; top: string; parts: Record<string, number> } {
  const convTally = tallyAt(s.tally, now);
  const aTally = shape === 'direct' && author ? tallyAt(author, now) : null;
  const tally = aTally && aTally.addressed > convTally.addressed ? aTally : convTally;
  const sent = Math.max(decayed(s.sent, s.at, now, FEATURE_HALF_LIFE), aTally ? aTally.replied : 0);
  const received = Math.max(decayed(s.received, s.at, now, FEATURE_HALF_LIFE), aTally ? aTally.addressed : 0);
  const median = medianLatency(tally);
  const minutes = usage ? decayed(usage.score, usage.at, now) / 60 : 0;
  const parts = {
    talk: 0.25 * (1 - Math.exp(-(perDay(sent, FEATURE_HALF_LIFE) * 7) / 5)),
    reply: 0.15 * replyRate(tally, 0, 1),
    speed: 0.1 * (median === null ? 0 : 1 / (1 + median / (2 * HOUR))),
    mutual: 0.15 * (sent > 0 && received > 0 ? Math.min(sent, received) / Math.max(sent, received) : 0),
    recent: 0.15 * (s.lastSent ? 2 ** (-Math.max(0, now - s.lastSent) / (14 * DAY)) : 0),
    time: 0.2 * (1 - Math.exp(-minutes / 60)),
  };
  const top = Object.entries(parts).sort((a, b) => b[1] - a[1])[0][0];
  return { strength: Object.values(parts).reduce((a, b) => a + b, 0), top, parts };
}

/** When you were last here: the end of your latest stay. Null for a place you never stayed in long enough to count a visit. */
export function lastThere(usage: ScoreInput['usage']): number | null {
  return usage?.lastVisit ? Math.max(usage.lastVisit, usage.at) : null;
}

/** "a minute", "5 minutes", "an hour", "3 days", "2 weeks". */
function duration(ms: number): string {
  const n = (x: number, one: string, many: string) => (Math.round(x) <= 1 ? one : `${Math.round(x)} ${many}`);
  if (ms < 45_000) return 'a moment';
  if (ms < 50 * MIN) return n(ms / MIN, 'a minute', 'minutes');
  if (ms < 22 * HOUR) return n(ms / HOUR, 'an hour', 'hours');
  if (ms < 13 * DAY) return n(ms / DAY, 'a day', 'days');
  return n(ms / (7 * DAY), 'a week', 'weeks');
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const round = (x: number) => Math.round(x * 10) / 10;

/** Split unread count into addressed (DMs and direct mentions), @everyone-style wildcards, and background chatter. */
export function splitUnread(x: Pick<ScoreInput, 'shape' | 'unread' | 'mentions' | 'wildcards'>): { addressed: number; wild: number; other: number } {
  const wild = x.shape === 'direct' ? 0 : Math.min(x.wildcards ?? 0, x.mentions, x.unread);
  const addressed = x.shape === 'direct' ? x.unread : Math.min(x.mentions - wild, x.unread - wild);
  return { addressed, wild, other: Math.max(0, x.unread - addressed - wild) };
}

/** The whole formula; docs/inbox.md explains it term by term. Pure: same input, same answer. */
export function scoreConversation(x: ScoreInput): Scored {
  const W = WEIGHTS;
  const { now, state: s } = x;
  const reasons: { w: number; text: string }[] = [];
  const parts: Record<string, number> = {};
  const age = x.lastMessageAt ? Math.max(0, now - x.lastMessageAt) : Infinity;
  parts.recency = W.recency * 2 ** (-age / W.recencyHalfLife);
  const noise = noiseOf(s, x.usage, now);
  const rel = relationshipOf(s, x.usage, now, x.shape, x.author);
  const turn = s.turn?.addressed != null && x.shape !== 'self' ? s.turn : null;
  // Owed reply: the chance you still answer it in time, at its age and how often you answer this person (everywhere),
  // then this conversation (owed.ts).
  let owed: Scored['owed'] = null;
  const person = turn && x.author ? tallyAt(x.author, now) : null;
  const conv = tallyAt(s.tally, now);
  if (turn) {
    let rate = turnRate(conv, person);
    if (x.judged) rate = (rate + x.judged.needsReply) / 2;
    const wallAge = Math.max(0, now - turn.addressed!);
    // Subtract unmonitored hub/account downtime overlapping [turn.addressed, now] when evaluating owed decay so an
    // outage does not look like hours of ignored silence, while keeping wall-clock elapsed time for display.
    const effAge = Math.max(0, wallAge - Math.max(0, Math.min(wallAge, x.downtimeMs ?? 0)));
    // Marked "Reply needed": owed in full, at any age, for a week from the mark.
    const held = turn.held != null && now - turn.held < NEEDS_HOLD;
    const table = owedChance(x.owedTable ?? DEFAULT_OWED_TABLE, x.shape, rate, effAge);
    const chance = held
      ? 1
      : needsChance(x.needsModel, {
          shape: x.shape,
          kind: turn.kind,
          age: effAge,
          tableChance: table,
          conv,
          person,
          messages: x.turnMessages ?? [],
          authorKey: turn.authorKey,
          nbrLate: x.nbrLate ?? null,
          clusterAnswered: x.clusterAnswered ?? null,
          meMin: x.meMin ?? null,
        });
    owed = { age: wallAge, rate, chance, table, ...(held ? { held: true } : {}) };
  }
  // A dismissal says the reminder wasn't useful. Keep the answer forecast calibrated independently.
  // Answered turns dilute it and an explicit hold always wins.
  const dismissed = conv.dismissed ?? 0;
  const usefulness = owed?.held ? 1 : (4 + conv.replied) / (4 + conv.replied + dismissed);
  const owedSince = turn && owed && owed.chance * usefulness >= OWED_SHOWN ? turn.addressed : null;
  const needsReply = owedSince !== null && owed && !owed.held ? shownChance(owed.chance) : null;

  if (x.muted) {
    const score = W.mutedFloor + parts.recency;
    const why = [`Muted: ${x.muted}`];
    if (x.unread) why.push(`${plural(x.unread, 'unread message')}`);
    return { score: round(score), needs: false, reasons: why, parts, noise, relationship: rel.strength, owedSince, owed, needsReply };
  }

  if (turn && owed) {
    const owedAge = owed.age;
    const p = owed.rate;
    const personUsual = medianLatency(person);
    const usual = personUsual ?? medianLatency(conv);
    parts.owed = W.owed * owed.chance * usefulness;
    const who = x.authorName ?? (x.shape === 'direct' ? 'They' : 'Someone');
    const since = duration(owedAge);
    let text: string;
    if (owed.held) text = `You marked it Reply needed; unanswered for ${since}`;
    else if (personUsual !== null) text = `You usually reply to ${who} within ${duration(personUsual)}; unanswered for ${since}`;
    else if (usual !== null) text = `You usually reply here within ${duration(usual)}; unanswered for ${since}`;
    else if ((person?.addressed ?? 0) >= 3) text = `You reply to ${who} ${p >= 0.7 ? 'most of the time' : p >= 0.35 ? 'about half the time' : 'rarely'}; unanswered for ${since}`;
    else {
      const did = { direct: 'wrote to you', mention: 'mentioned you', reply: 'replied to you', question: 'asked the group something', answer: 'answered you', marked: 'wrote' }[turn.kind ?? 'direct'];
      text = `${who} ${did} ${since} ago; not answered yet`;
    }
    if (needsReply !== null) text += `. ${needsReplyText(needsReply)}`;
    reasons.push({ w: parts.owed, text });
  }

  // Unread: what is addressed to you counts most. Full weight for the first day, then fades gently (4-day half-life)
  // so weeks-old skipped unreads do not stay pinned near the top forever.
  if (x.unread > 0) {
    const { addressed, wild, other } = splitUnread(x);
    const decay = Number.isFinite(age) && age > DAY ? 2 ** (-(age - DAY) / (4 * DAY)) : 1;
    parts.unread = (W.unreadAny + W.unreadAddressed * Math.min(addressed, W.unreadCap) + W.unreadWildcard * Math.min(wild, W.unreadCap) + W.unreadOther * Math.min(other, W.unreadCap)) * decay;
    const said = [addressed ? plural(addressed, 'unread mention') : '', wild ? `${wild} @everyone` : ''].filter(Boolean).join(', ');
    const text = x.shape === 'direct' ? plural(x.unread, 'unread message') : said ? `${said}${other ? `, ${other} more unread` : ''}` : plural(x.unread, 'unread message');
    reasons.push({ w: parts.unread, text });
  }
  if (x.pinged) {
    parts.pinged = W.pinged + (x.alerted ? W.alerted : 0);
    const why = x.pinged.length > 70 ? x.pinged.slice(0, 69) + '…' : x.pinged;
    reasons.push({ w: parts.pinged, text: x.alerted ? `Alerted you: ${why}` : why });
  }
  if (x.importance) {
    parts.importance = W.importance * x.importance;
    if (!x.pinged) reasons.push({ w: parts.importance, text: `On your list: importance ${Math.round(x.importance * 100)}%` });
  }

  // A conversation going on right now keeps its place above the line while the back-and-forth lasts, so the chat you
  // just answered is easy to find again, and lets go as it fades.
  if (x.shape !== 'self' && s.lastSent && s.lastReceived && Math.abs(s.lastReceived - s.lastSent) <= W.liveGap) {
    const since = Math.max(0, now - s.lastSent);
    parts.live = W.live * 2 ** (-since / W.liveHalfLife);
    reasons.push({ w: parts.live, text: `You're in a conversation here: you wrote ${duration(since)} ago` });
  }

  // Something to read, something to answer and a conversation going on are one need, not three: the largest counts.
  // So reading a message you will answer leaves it where it was, and reading one you would not answer lets it go.
  const toRead = (parts.unread ?? 0) + (parts.pinged ?? 0);
  const need = [parts.owed ?? 0, toRead, parts.live ?? 0];
  const sum = need.reduce((a, b) => a + b, 0);
  if (sum > Math.max(...need)) parts.overlap = Math.max(...need) - sum;

  parts.relationship = W.relationship * rel.strength;
  // "You wrote here a moment ago" says nothing a conversation going on has not.
  if (rel.strength >= 0.3 && !(parts.live && rel.top === 'recent')) {
    const sentPerWeek = perDay(decayed(s.sent, s.at, now, FEATURE_HALF_LIFE), FEATURE_HALF_LIFE) * 7;
    const minutes = x.usage ? decayed(x.usage.score, x.usage.at, now) / 60 : 0;
    const with_ = x.shape === 'direct' && x.authorName ? ` with ${x.authorName}` : ' here';
    const text = {
      talk: `You talk${with_} often: about ${plural(Math.max(1, Math.round(sentPerWeek)), 'message')} a week`,
      time: `You spend time here: ${duration(minutes * MIN)} lately`,
      recent: `You wrote here ${duration(now - (s.lastSent ?? now))} ago`,
      reply: `You answer${with_} ${Math.round(replyRate(tallyAt(s.tally, now), 0, 1) * 100)}% of the time`,
      speed: `You answer${with_} quickly`,
      mutual: `It goes both ways${with_}`,
    }[rel.top]!;
    reasons.push({ w: parts.relationship, text });
  }

  parts.noise = noise.fit < 0 ? W.noise * noise.fit : W.quiet * noise.fit;
  if (noise.fit <= -0.3) reasons.push({ w: parts.noise, text: `Busy (about ${Math.round(noise.receivedPerDay)} messages a day) and you rarely take part` });
  else if (noise.fit >= 0.3 && noise.receivedPerDay < 5) reasons.push({ w: parts.noise, text: 'Quiet, and you take part when it speaks' });

  if (x.affinity) {
    const a = Math.max(-1, Math.min(1, x.affinity));
    parts.affinity = W.affinity * a;
    if (Math.abs(a) >= 0.25) reasons.push({ w: parts.affinity, text: a > 0 ? 'Your feedback favors this chat' : 'Your feedback favors less from this chat' });
  }

  if (x.judged) {
    parts.judged = W.judged * x.judged.importance;
    reasons.push({ w: parts.judged, text: `Model: ${x.judged.reason}` });
  }

  // You were just here: the chat you left is still near the top when you go back to it. It moves the row, not
  // whether the row needs you.
  const there = lastThere(x.usage);
  if (there !== null) {
    parts.visited = W.visited * 2 ** (-Math.max(0, now - there) / W.visitedHalfLife);
    reasons.push({ w: parts.visited, text: `You were here ${duration(Math.max(0, now - there))} ago` });
  }

  const score = Object.values(parts).reduce((a, b) => a + b, 0);
  const shown = reasons.filter((r) => Math.abs(r.w) >= 2).sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
  if (!shown.length && x.lastMessageAt) shown.push({ w: parts.recency, text: `Last message ${duration(age)} ago` });
  return {
    score: round(score),
    needs: score - (parts.visited ?? 0) >= W.needs,
    reasons: shown.slice(0, 4).map((r) => r.text),
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v)])),
    noise,
    relationship: rel.strength,
    owedSince,
    owed,
    needsReply,
  };
}

// ------------------------------------------------------------------ the follow-up seam

/**
 * A model's say in the order (docs/inbox.md). Two ways in:
 *  - `judge`: a local model asked "does this need a reply from me?" and "how important is it?" for a few candidate
 *    conversations. Nothing implements it yet; `Attention.judged` is where answers
 *    would go, and `scoreConversation` already uses them.
 *  - `rank`: a learned order (ranker.ts), asked as each conversation is scored, with the formula's answer. Its score
 *    is what the inbox sorts by; `needs` and the reasons stay the formula's. Null keeps the formula's score. A mail
 *    thread's row (mail/attention.ts) is asked with what the mail side knows of it (`mail`).
 *  - `shadow`: an order worked out beside the one that sorts (the order with mail, ranker.ts): its score for the row,
 *    sent as the view's `shadow` to compare, or null.
 */
export interface AttentionJudge {
  judge?(items: { conversationId: string; messageIds: string[] }[]): Promise<Map<string, Judged>>;
  rank?(conversationId: string, x: ScoreInput, formula: Scored, mail?: MailSide | null): { score: number; reason?: string } | null;
  shadow?(conversationId: string, x: ScoreInput, formula: Scored, mail?: MailSide | null): number | null;
  /** What it says about one conversation, for `explain`. */
  explain?(conversationId: string): unknown;
  forget?(conversationId: string): void;
}

/**
 * Rows of another kind in the same inbox (mail/attention.ts): scored by their own code with `scoreConversation`, and
 * listed, sent and kept with the conversations' views, in the same `attention` events.
 */
export interface AttentionSource {
  /** Score everything (`all`), or what changed since it last did: the views that changed, and ids no longer listed. */
  rescore(now: number, all: boolean): { items: P.AttentionView[]; removed: string[] };
  /** Optional sliced rescore for `rescoreAllSteps` so full rescans yield back to the event loop. */
  rescoreSteps?(now: number, all: boolean): Generator<number, { items: P.AttentionView[]; removed: string[] }>;
  view(id: string): P.AttentionView | undefined;
  list(): P.AttentionView[];
  explain?(id: string, now: number): unknown;
  /** Whether it has changes waiting for the next rescore. */
  readonly busy?: boolean;
}

// ------------------------------------------------------------------ kept in the database

const FOLD_SQL = `
  SELECT m.id, m.rowid AS rid, m.ts, m.author_id, m.mentions_self, m.mentions_all, m.kind, m.deleted, i.is_bot, i.person_id,
         r.author_id AS reply_author,
         EXISTS (SELECT 1 FROM reaction x JOIN identity xi ON xi.id = x.identity_id LEFT JOIN person xp ON xp.id = xi.person_id
                 WHERE x.message_id = m.id AND (xp.is_self = 1 OR xi.id IN (SELECT self_identity FROM account))) AS reacted, t.decision IN ('push', 'quiet', 'digest') AS pushed, json_extract(t.facts, '$.question') AS question,
         (SELECT rm.mark || ':' || rm.at FROM reply_mark rm WHERE rm.message_id = m.id AND rm.undone_at IS NULL) AS reply_mark
  FROM message m
  LEFT JOIN identity i ON i.id = m.author_id
  LEFT JOIN message r ON r.id = m.reply_to_id
  LEFT JOIN triage t ON t.message_id = m.id
  WHERE m.conversation_id = ? AND (m.ts, m.rowid) > (?, ?)
  ORDER BY m.ts, m.rowid LIMIT ?`;

const LISTED = `(c.shape IN ('direct', 'group', 'self') OR (c.shape = 'channel' AND NOT EXISTS (
  SELECT 1 FROM space_edge e WHERE e.child_kind = 'conversation' AND e.child_id = c.id)))`;

export const sameView = (a: P.AttentionView, b: P.AttentionView) =>
  Math.abs(a.score - b.score) < 0.5 &&
  a.needs === b.needs &&
  a.owedSince === b.owedSince &&
  a.replyMark === b.replyMark &&
  a.needsReply === b.needsReply &&
  sameEst(a.estMin, b.estMin) &&
  sameShadow(a.shadow, b.shadow) &&
  a.reasons.join('\n') === b.reasons.join('\n');

/** A shadow score moved enough to send again: as `score`, half a point (or it came or went). */
const sameShadow = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? a === b : Math.abs(a - b) < 0.5);
const sameEst = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? a === b : Math.abs(a - b) < 0.2);

/** Refresh the cached visit-duration model at most this often. */
const TIME_MODEL_KEEP_MS = 30 * MIN;

export class Attention {
  /** What the inbox lists, as last computed. */
  private views = new Map<string, P.AttentionView>();
  /** Conversations to fold and score at the next sync. */
  private pending = new Set<string>();
  private scored = false;
  /** Whether the first scores are in (list() works them out at once otherwise). */
  get hasScores(): boolean {
    return this.scored;
  }
  private selfPerson: string | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  /** Wakes the background pump without waiting for its 2 s interval when a sync hits a >500-message refold. */
  private wakePump?: () => void;
  private pumpTimer?: Timer;
  /** Answers from an AttentionJudge, by conversation (follow-up). */
  readonly judged = new Map<string, Judged>();
  /** A model's say in the order: the learned one (ranker.ts). */
  judge?: AttentionJudge;
  /** The activity log's per-place features (docs/activity.md): shown by `explain`, not scored yet. */
  activity?: Pick<ActivityStore, 'features'>;
  /** Refresh only model inputs. What actually sounded and when remains historical. */
  preferenceView(id: string, now: number) {
    return this.triage.loud?.preview(id, now)?.loud;
  }
  /** Cached soft person-graph priors (closeness.ts `peekPriors`), for graph-aware reply scoring and fitting. */
  priorsOf?: () => GraphPriors | null;
  private timeModel: TimeCostModel | null = null;
  private timeModelAt = 0;
  get inbox() { return this.triage.inbox; }
  get sources() { return this.inbox.attention; }
  /** The clock the pump's and a sync's time budgets are kept by, in ms (a test's stands in for it). */
  budgetClock: () => number = () => performance.now();
  /** What an unanswered turn weighs at its age (owed.ts): fitted on this hub's turns, else the default. */
  owedTable: OwedTable = DEFAULT_OWED_TABLE;
  /** The pump had nothing left to fold last time: the turns are all in, and the table may be fitted. */
  private caughtUp = false;
  /** The chance a turn needs a reply (needsreply.ts): fitted here once a day after the table; null until the first fit. */
  needsModel: NeedsModel | null = null;
  private needsFitting: Promise<NeedsModel | null> | null = null;
  /** When a fit last began: one that failed is tried again an hour later, not at every rescore. */
  private needsTriedAt = 0;
  /** Open turns' messages as facts, by conversation, while its turn and newest message stay the same. */
  private turnFacts = new Map<string, { key: string; messages: MessageFacts[] }>();
  private readTurn: ((cid: string, shape: P.Shape, from: number, to: number) => TurnMessages) | null = null;
  /** Predictions kept for the calibration record this run (needs_prediction), so each is written once. */
  private recorded = new Set<string>();
  /** Per-pass snapshot of recent observation gaps during rescoreAll, so scoring never repeats gap queries per chat. */
  private passGaps: { from: number; to: number; hub: Interval[]; byAccount: Map<string, Interval[]> } | null = null;
  /** Per-pass notify_rule map & open request set during rescoreAll, avoiding ~2×N redundant scans. */
  private passRules: Map<string, P.NotifyLevel> | null = null;
  private passHeldRequests: Set<string> | null = null;

  constructor(
    private store: Store,
    private triage: Triage,
    private now: () => number = Date.now,
  ) {
    const db = store.db;
    const v = db.query(`SELECT value FROM meta WHERE key = 'attention_version'`).get() as Row | null;
    if (v?.value !== String(FEATURE_VERSION)) {
      if (v?.value === '4' || v?.value === '5') {
        // Only group turns use the question flag. Replay them in the normal sliced pump.
        db.exec(`UPDATE conv_feature SET stale_at = 0 WHERE conversation_id IN
          (SELECT id FROM conversation WHERE shape = 'group')`);
        // Version 4 already skipped deleted messages on replay. Only conversations with deletions since
        // message history began (the message_gone index) can need repair.
        if (v.value === '4') db.exec(`UPDATE conv_feature SET stale_at = 0 WHERE conversation_id IN
          (SELECT conversation_id FROM message WHERE gone_how IS NOT NULL)`);
      } else {
        // Rows from another version mean something else: drop them, and the pump folds everything again.
        db.exec('DELETE FROM conv_feature; DELETE FROM conv_author_feature; DELETE FROM owed_turn;');
      }
      db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('attention_version', ?)`).run(String(FEATURE_VERSION));
    }
    try {
      const t = JSON.parse((db.query(`SELECT value FROM meta WHERE key = 'owed_table'`).get() as Row | null)?.value ?? 'null');
      if (validTable(t)) this.owedTable = t;
    } catch {
      // A table from another shape of the code: the default until the next fit.
    }
    try {
      const m = JSON.parse((db.query(`SELECT value FROM meta WHERE key = 'needs_model'`).get() as Row | null)?.value ?? 'null');
      if (validNeedsModel(m)) this.needsModel = m;
    } catch {
      // A model of other features: the table alone until the next fit.
    }
  }

  // ---------------------------------------------------------------- the owed table (owed.ts)

  /** Every turn the fold closed, and those still open: what the owed table is fitted on. */
  owedTurns(): OwedTurn[] {
    const db = this.store.db;
    const out = (db.query(`SELECT conversation_id, shape, author_key, addressed, answered_at, timed, dismissed FROM owed_turn`).all() as Row[]).map(
      (r): OwedTurn => ({ conversationId: r.conversation_id, shape: r.shape, authorKey: r.author_key, addressed: r.addressed, answeredAt: r.answered_at, timed: !!r.timed, ...(r.dismissed ? { dismissed: true } : {}) }),
    );
    const open = db
      .query(
        `SELECT f.conversation_id, c.shape, json_extract(f.state, '$.turn.authorKey') AS author_key, json_extract(f.state, '$.turn.addressed') AS addressed
         FROM conv_feature f JOIN conversation c ON c.id = f.conversation_id WHERE json_extract(f.state, '$.turn.addressed') IS NOT NULL`,
      )
      .all() as Row[];
    for (const r of open) out.push({ conversationId: r.conversation_id, shape: r.shape, authorKey: r.author_key, addressed: r.addressed, answeredAt: null, timed: true });
    return out;
  }

  /** Fit the owed table on this hub's turns, keep it, and use it. */
  fitOwed(now = this.now()): OwedTable {
    noteWork('owed table fit');
    const gaps = readHubGaps(this.store.db, 0, now);
    const t = fitOwedTable(this.owedTurns(), { now, ...(gaps.length ? { gaps } : {}) });
    this.owedTable = t;
    this.store.db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('owed_table', ?)`).run(JSON.stringify(t));
    return t;
  }

  /** A fit is due: none yet, or a day old, and the fold has caught up (after a version bump it refolds everything). */
  private owedDue(now: number) {
    return this.caughtUp && (this.owedTable.fittedAt === null || now - this.owedTable.fittedAt >= DAY);
  }

  // ---------------------------------------------------------------- needs a reply (needsreply.ts)

  /** Called after a fresh `needs_model` is fitted and saved so dependent rankers can refit against it. */
  onNeedsFit?: () => void;

  /**
   * Fit the needs-reply model on this hub's turns, a slice at a time (it reads each turn's messages, one indexed read
   * each), keep it and use it. One at a time; a second call while one runs gets its answer.
   */
  fitNeeds(now = this.now(), o: SliceOptions = this.slices): Promise<NeedsModel | null> {
    if (!this.needsFitting) this.needsTriedAt = now;
    this.needsFitting ??= sliced('needs reply: fit', this.whileRunning<NeedsModel | null>(this.fitNeedsSteps(now), null), o)
      .catch((e) => {
        console.error('attention: needs-reply fit failed', e);
        jobFailed('attention: needs-reply fit', e);
        return null;
      })
      .finally(() => (this.needsFitting = null));
    return this.needsFitting;
  }

  private *fitNeedsSteps(now: number): Generator<number, NeedsModel> {
    this.refreshSelf();
    const turns = this.owedTurns();
    yield turns.length;
    const gaps = readHubGaps(this.store.db, 0, now);
    const m = yield* fitNeedsModelSteps(this.store.db, turns, { now, table: this.owedTable, mine: (i, p) => this.mine(i, p), priors: this.priorsOf?.() ?? null, ...(gaps.length ? { gaps } : {}) });
    this.needsModel = m;
    this.turnFacts.clear();
    this.store.db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('needs_model', ?)`).run(JSON.stringify(m));
    // The calibration record keeps a year.
    this.store.db.query('DELETE FROM needs_prediction WHERE addressed < ?').run(now - 365 * DAY);
    this.onNeedsFit?.();
    return m;
  }

  /** A fit is due: none yet, or a day old, after the owed table it builds on. */
  private needsDue(now: number) {
    return this.caughtUp && this.owedTable.fittedAt !== null && now - this.needsTriedAt >= HOUR && (!this.needsModel || now - this.needsModel.fittedAt >= DAY);
  }

  /** The open turn's messages as facts: read once while the turn and the conversation's newest message stay the same. */
  private turnMessages(cid: string, shape: P.Shape, turn: Turn, lastMessageAt: number | null, now: number): MessageFacts[] {
    const key = `${turn.addressed}:${lastMessageAt}`;
    const had = this.turnFacts.get(cid);
    if (had?.key === key) return had.messages;
    this.readTurn ??= turnMessagesQuery(this.store.db, (i, p) => this.mine(i, p));
    // As the model learned them: up to two days from its first message for you.
    const messages = this.readTurn(cid, shape, turn.addressed!, Math.min(now, turn.addressed! + 2 * DAY)).messages;
    this.turnFacts.set(cid, { key, messages });
    return messages;
  }

  /**
   * Keep the chance shown for the calibration record, once per open turn at each of RECORD_AGES: the first scoring
   * after it reaches that age (within 20 minutes; a hub that was down then keeps none).
   */
  private recordNeeds(cid: string, turn: Turn, owed: NonNullable<Scored['owed']>, now: number) {
    if (owed.held || owed.table <= 0) return;
    for (const age of RECORD_AGES) {
      if (owed.age < age || owed.age >= age + 20 * MIN) continue;
      const k = `${cid}:${turn.addressed}:${age}`;
      if (this.recorded.has(k)) continue;
      this.recorded.add(k);
      this.store.db
        .query('INSERT OR IGNORE INTO needs_prediction (conversation_id, addressed, age, p, table_p, at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(cid, turn.addressed, age, Math.round(owed.chance * 1000) / 1000, Math.round(owed.table * 1000) / 1000, now);
    }
  }

  /**
   * How well the chances shown matched what you did (docs/inbox.md, "Needs a reply"): the predictions kept over the
   * last `days`, against whether you answered within the window, by day and in bins. Turns whose window is still
   * running are left out.
   */
  needsCalibration(now = this.now(), days = 60): CalibrationReport {
    return calibrationReport(needsOutcomes(this.store.db, now - days * DAY, now, now), this.needsModel);
  }

  // ---------------------------------------------------------------- folding

  private refreshSelf() {
    this.selfPerson = (this.store.db.query('SELECT id FROM person WHERE is_self = 1').get() as Row | null)?.id ?? null;
  }
  private mine(identityId: string | null, personId?: string | null) {
    return this.store.isSelf(identityId) || (!!personId && personId === this.selfPerson);
  }

  private place(cid: string): Place | null {
    const c = this.store.db.query('SELECT shape FROM conversation WHERE id = ?').get(cid) as Row | null;
    if (!c) return null;
    const members = (this.store.db.query('SELECT COUNT(*) AS n FROM participant WHERE conversation_id = ?').get(cid) as Row).n;
    return { shape: c.shape, members };
  }

  /** Fold up to `limit` more messages of one conversation. Returns how many it folded; fewer than `limit` means it is up to date. */
  fold(cid: string, limit = 1000): number {
    const db = this.store.db;
    const place = this.place(cid);
    if (!place) {
      this.forget(cid);
      return 0;
    }
    const row = db.query('SELECT * FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
    const rows = db.query(FOLD_SQL).all(cid, row?.cursor_ts ?? -1, row?.cursor_rid ?? 0, limit) as Row[];
    if (!rows.length) {
      if (!row) db.query('INSERT INTO conv_feature (conversation_id, state) VALUES (?, ?)').run(cid, JSON.stringify(freshState()));
      return 0;
    }
    const s: ConvState = row ? JSON.parse(row.state) : freshState();
    const closed: Settled[] = [];
    const authors = new Map<string, Tally>();
    const tallyOf = (key: string) => {
      let t = authors.get(key);
      if (!t) {
        const r = db.query('SELECT tally FROM conv_author_feature WHERE conversation_id = ? AND author_key = ?').get(cid, key) as Row | null;
        authors.set(key, (t = r ? JSON.parse(r.tally) : emptyTally()));
      }
      return t!;
    };
    for (const r of rows) {
      foldMessage(
        s,
        tallyOf,
        {
          id: r.id,
          ts: r.ts,
          author: r.author_id,
          authorKey: r.person_id ?? r.author_id,
          mine: this.mine(r.author_id, r.person_id),
          bot: !!r.is_bot,
          // @everyone is not addressed to you: it notifies, but owes no answer.
          mentionsMe: !!r.mentions_self && !r.mentions_all,
          repliesToMe: this.mine(r.reply_author),
          question: !!r.question,
          pushed: !!r.pushed,
          ignore: !!r.deleted || r.kind === 'system',
          reactedByMe: !!r.reacted,
          ...foldMark(r.reply_mark),
        },
        place,
        (t) => closed.push(t),
      );
    }
    const last = rows[rows.length - 1];
    db.transaction(() => {
      db.query(
        `INSERT INTO conv_feature (conversation_id, cursor_ts, cursor_rid, state) VALUES (?, ?, ?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET cursor_ts = excluded.cursor_ts, cursor_rid = excluded.cursor_rid, state = excluded.state`,
      ).run(cid, last.ts, last.rid, JSON.stringify(s));
      for (const [key, t] of authors) db.query('INSERT OR REPLACE INTO conv_author_feature (conversation_id, author_key, tally) VALUES (?, ?, ?)').run(cid, key, JSON.stringify(t));
      const put = db.query('INSERT OR REPLACE INTO owed_turn (conversation_id, addressed, shape, author_key, answered_at, timed, dismissed) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const t of closed) put.run(cid, t.addressed, place.shape, t.authorKey, t.answeredAt, +t.timed, +!!t.dismissed);
    })();
    return rows.length;
  }

  /** Start a conversation's features over; the pump folds it again. */
  private reset(cid: string) {
    // A deletion inside a turn can leave both its start and the newest message unchanged.
    this.turnFacts.delete(cid);
    this.store.db.query('DELETE FROM owed_turn WHERE conversation_id = ?').run(cid);
    this.store.db.query('DELETE FROM conv_author_feature WHERE conversation_id = ?').run(cid);
    this.store.db.query('DELETE FROM conv_feature WHERE conversation_id = ?').run(cid);
  }
  private forget(cid: string) {
    this.reset(cid);
    this.judged.delete(cid);
    this.judge?.forget?.(cid);
  }

  /**
   * Fold again from the start: these conversations, or all of them. For history imported by other means than
   * the ingest (which notices older messages by itself), and for anything that changed what was already folded.
   */
  invalidate(ids?: string[]) {
    const now = this.now();
    if (!ids) this.store.db.query('UPDATE conv_feature SET stale_at = ? WHERE stale_at IS NOT 0').run(now);
    else for (const id of ids) this.store.db.query('UPDATE conv_feature SET stale_at = ? WHERE conversation_id = ? AND stale_at IS NOT 0').run(now, id);
  }

  /** Whether messages remain past the cursor, or undefined before the first batch. */
  private hasMore(cid: string): boolean | undefined {
    const row = this.store.db
      .query(
        `SELECT EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = f.conversation_id
                        AND (m.ts, m.rowid) > (f.cursor_ts, f.cursor_rid)) AS more
         FROM conv_feature f WHERE f.conversation_id = ?`,
      )
      .get(cid) as Row | null;
    return row ? !!row.more : undefined;
  }

  /**
   * Apply a reply mark change directly to an up-to-date fold when it touches the latest non-ignored message, avoiding a
   * full-history reset and refold. Returns true when handled in place (so the caller just rescores), or false when the
   * conversation needs a full refold from message 1.
   */
  private tryApplyMarks(cid: string, changes: ReplyMarkChange[]): boolean {
    if (changes.length !== 1) return false;
    const [ch] = changes;
    if (ch.mark === ch.prevMark) return true;
    const db = this.store.db;
    if (db.query(`SELECT 1 FROM conversation WHERE id = ? AND variant IN ${QUIET_VARIANTS_SQL}`).get(cid)) return true;
    let row = db.query('SELECT * FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
    if (!row || row.stale_at !== null) return false;
    const m = db
      .query(
        `SELECT m.id, m.rowid AS rid, m.ts, m.author_id, m.deleted, m.kind, i.is_bot, i.person_id,
                EXISTS (SELECT 1 FROM reaction x JOIN identity xi ON xi.id = x.identity_id LEFT JOIN person xp ON xp.id = xi.person_id
                        WHERE x.message_id = m.id AND (xp.is_self = 1 OR xi.id IN (SELECT self_identity FROM account))) AS reacted
         FROM message m
         LEFT JOIN identity i ON i.id = m.author_id
         WHERE m.id = ?`,
      )
      .get(ch.messageId) as Row | null;
    if (!m) return false;
    // Not folded yet: folding reads the new mark directly from reply_mark.
    if (m.ts > row.cursor_ts || (m.ts === row.cursor_ts && m.rid > row.cursor_rid)) {
      return this.fold(cid, 500) < 500 || !this.hasMore(cid);
    }
    if (m.deleted || m.kind === 'system' || m.reacted) return false;
    // Any non-ignored message after m could open or settle a turn after this mark: refold to stay exact.
    if (db.query(`SELECT 1 FROM message WHERE conversation_id = ? AND (ts > ? OR (ts = ? AND rowid > ?)) AND deleted = 0 AND kind != 'system' LIMIT 1`).get(cid, m.ts, m.ts, m.rid)) return false;
    // Advance cursor past any trailing deleted/system lines first.
    if (this.fold(cid, 500) === 500 && this.hasMore(cid)) return false;
    row = db.query('SELECT * FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
    if (!row || row.stale_at !== null) return false;
    const place = this.place(cid);
    if (!place || place.shape === 'self') return false;
    const s: ConvState = JSON.parse(row.state);

    // "No reply needed" on an open turn (not one opened solely by a "Reply needed" mark on this very message).
    if (ch.mark === 'none' && (ch.prevMark === null || (ch.prevMark === 'needs' && s.turn?.kind !== 'marked'))) {
      if (s.turn?.addressed == null || m.ts < s.turn.addressed) return false;
      const closed: Settled[] = [];
      const authors = new Map<string, Tally>();
      const tallyOf = (key: string) => {
        let t = authors.get(key);
        if (!t) {
          const r = db.query('SELECT tally FROM conv_author_feature WHERE conversation_id = ? AND author_key = ?').get(cid, key) as Row | null;
          authors.set(key, (t = r ? JSON.parse(r.tally) : emptyTally()));
        }
        return t!;
      };
      dismiss(s, tallyOf, { ts: m.ts } as FoldMessage, (t) => closed.push(t));
      db.transaction(() => {
        db.query('UPDATE conv_feature SET state = ? WHERE conversation_id = ?').run(JSON.stringify(s), cid);
        for (const [key, t] of authors) db.query('INSERT OR REPLACE INTO conv_author_feature (conversation_id, author_key, tally) VALUES (?, ?, ?)').run(cid, key, JSON.stringify(t));
        const put = db.query('INSERT OR REPLACE INTO owed_turn (conversation_id, addressed, shape, author_key, answered_at, timed, dismissed) VALUES (?, ?, ?, ?, ?, ?, ?)');
        for (const t of closed) put.run(cid, t.addressed, place.shape, t.authorKey, t.answeredAt, +t.timed, +!!t.dismissed);
      })();
      return true;
    }

    // "Reply needed" on an unmarked message at the end of the conversation.
    if (ch.mark === 'needs' && ch.prevMark === null) {
      if (m.is_bot || this.mine(m.author_id, m.person_id)) return false;
      if (!s.turn || m.ts < s.turn.since) return false;
      if (s.turn.addressed !== null && m.ts - s.turn.addressed > (place.window ?? REPLY_WINDOW)) return false;
      if (s.turn.addressed === null) Object.assign(s.turn, { addressed: m.ts, messageId: ch.messageId, kind: 'marked', author: m.author_id, authorKey: m.person_id ?? m.author_id });
      s.turn.held = Math.max(s.turn.held ?? 0, ch.at);
      db.query('UPDATE conv_feature SET state = ? WHERE conversation_id = ?').run(JSON.stringify(s), cid);
      return true;
    }

    // Undoing "Reply needed" (or releasing a hold that created a 'marked' turn).
    if ((ch.mark === null || ch.mark === 'none') && ch.prevMark === 'needs') {
      if (!s.turn || m.ts < s.turn.since) return false;
      const otherNeeds = db.query(`SELECT 1 FROM reply_mark rm JOIN message m ON m.id = rm.message_id WHERE rm.conversation_id = ? AND rm.mark = 'needs' AND rm.undone_at IS NULL AND m.ts >= ? LIMIT 1`).get(cid, s.turn.since);
      if (otherNeeds) return false;
      if (s.turn.kind === 'marked' && s.turn.addressed === m.ts) {
        Object.assign(s.turn, { addressed: null, kind: null, author: null, authorKey: null });
        delete s.turn.messageId;
        delete s.turn.held;
        db.query('UPDATE conv_feature SET state = ? WHERE conversation_id = ?').run(JSON.stringify(s), cid);
        return true;
      }
      if (ch.mark === null && s.turn.addressed != null && s.turn.kind !== 'marked') {
        delete s.turn.held;
        db.query('UPDATE conv_feature SET state = ? WHERE conversation_id = ?').run(JSON.stringify(s), cid);
        return true;
      }
    }

    return false;
  }

  /** Messages the store took in since last time: appends fold now, anything older than a cursor means starting over. */
  private noteIngested(quietBefore = 0) {
    const ing = this.store.ingested;
    if (ing.size) {
      const now = this.now();
      for (const [cid, ts] of ing) {
        // A feed or logged posts is never scored (input() above): nothing to fold again.
        if (this.store.db.query(`SELECT 1 FROM conversation WHERE id = ? AND variant IN ${QUIET_VARIANTS_SQL}`).get(cid)) continue;
        const row = this.store.db.query('SELECT cursor_ts FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
        if (row && ts < row.cursor_ts) this.store.db.query('UPDATE conv_feature SET stale_at = ? WHERE conversation_id = ? AND stale_at IS NOT 0').run(now, cid);
        this.pending.add(cid);
      }
      ing.clear();
    }
    // Your reactions answer what you owed where they are, so those conversations fold again from the start once quiet.
    if (this.store.selfReacted.size) {
      this.invalidate([...this.store.selfReacted]);
      this.store.selfReacted.clear();
    }
    // Reply marks are explicit user clicks: update in place when exact, else reset and refold at once without QUIET.
    if (this.store.replyMarked.size) {
      this.refreshSelf();
      for (const [cid, changes] of this.store.replyMarked) {
        if (!this.tryApplyMarks(cid, changes)) this.reset(cid);
        this.pending.add(cid);
      }
      this.store.replyMarked.clear();
    }
    // A deletion sets stale_at to zero for replay on the next flush. Only the pump takes older
    // backfill here. Queue even a chat with no last message left, which the pump's scan skips.
    const db = this.store.db;
    const stale = db.query('SELECT conversation_id FROM conv_feature WHERE stale_at IS NOT NULL AND stale_at <= ? ORDER BY stale_at LIMIT 100').all(quietBefore) as Row[];
    if (stale.length) db.transaction(() => {
      for (const r of stale) {
        this.reset(r.conversation_id);
        this.pending.add(r.conversation_id);
      }
    })();
  }

  /**
   * Background work, `budget` messages at a time: conversations whose older messages arrived start over once
   * quiet, then everything behind its cursor catches up. At most `budget` messages and about `maxMs` per call, so
   * the hub keeps answering while millions of imported messages fold. Returns how many it folded; 0 when idle.
   */
  pump(budget = 5000, maxMs = 30): number {
    const start = this.budgetClock();
    const db = this.store.db;
    const now = this.now();
    this.refreshSelf();
    this.noteIngested(Math.max(0, now - QUIET));
    const behind = db
      .query(
        `SELECT c.id FROM conversation c LEFT JOIN conv_feature f ON f.conversation_id = c.id
         WHERE c.last_message_at IS NOT NULL AND (f.conversation_id IS NULL OR (c.last_message_at > f.cursor_ts AND f.stale_at IS NULL))
         ORDER BY c.last_message_at DESC LIMIT 200`,
      )
      .all() as Row[];
    let spent = 0;
    let folded = 0;
    for (const r of behind) {
      // At least one each call, however slow the machine: 0 says there was nothing to fold.
      if (spent >= budget || (folded > 0 && this.budgetClock() - start > maxMs)) break;
      const chunk = Math.min(500, budget - spent);
      const n = this.fold(r.id, chunk);
      spent += n;
      folded++;
      this.pending.add(r.id);
    }
    return spent;
  }

  /** Triage decided on a message: if it was folded already, add what the fold could not see yet. */
  triaged(messageId: string, d: { decision: P.TriageDecision; reasons: string[]; facts?: { question?: boolean } }, previous?: P.TriageDecision) {
    const db = this.store.db;
    const m = db.query(`SELECT m.rowid AS rid, m.ts, m.conversation_id AS cid, m.author_id, i.person_id, i.is_bot
      FROM message m LEFT JOIN identity i ON i.id = m.author_id
      WHERE m.id = ? AND m.deleted = 0 AND m.kind != 'system'`).get(messageId) as Row | null;
    if (!m) return;
    const row = db.query('SELECT * FROM conv_feature WHERE conversation_id = ?').get(m.cid) as Row | null;
    // Not folded yet: the fold reads the decision itself.
    if (!row || m.ts > row.cursor_ts || (m.ts === row.cursor_ts && m.rid > row.cursor_rid)) return;
    const place = this.place(m.cid);
    if (!place) return;
    const s: ConvState = JSON.parse(row.state);
    const question = !m.is_bot && !!d.facts?.question;
    // A late escalation changes the score, but the original Show or Inbox already counted toward noise.
    const counted = previous === 'push' || previous === 'quiet' || previous === 'digest' || s.lastPush?.id === messageId;
    if (lateTriage(s, place, { id: messageId, ts: m.ts, author: m.author_id, authorKey: m.person_id ?? m.author_id }, { pushed: !counted && (d.decision === 'push' || d.decision === 'quiet' || d.decision === 'digest'), question })) {
      db.query('UPDATE conv_feature SET state = ? WHERE conversation_id = ?').run(JSON.stringify(s), m.cid);
    }
    this.pending.add(m.cid);
  }

  // ---------------------------------------------------------------- scoring

  /** Snapshot hub and per-account observation gaps over [from, to] (cached across a rescoreAll pass). */
  private readGapSnapshot(from: number, to: number): { from: number; to: number; hub: Interval[]; byAccount: Map<string, Interval[]> } {
    const db = this.store.db;
    const hub = readHubGaps(db, from, to);
    const byAccount = new Map<string, Interval[]>();
    if (hasGapTable(db)) {
      const rows = db
        .query(`SELECT account_id, from_ts, to_ts FROM observation_gap WHERE scope = 'account' AND to_ts >= ? AND from_ts <= ? ORDER BY to_ts`)
        .all(from, to) as { account_id: string | null; from_ts: number; to_ts: number }[];
      for (const r of rows) {
        if (!r.account_id) continue;
        let list = byAccount.get(r.account_id);
        if (!list) byAccount.set(r.account_id, (list = []));
        list.push({ from: r.from_ts, to: r.to_ts });
      }
    }
    for (const g of ongoingAccountGaps(db, to)) {
      let list = byAccount.get(g.accountId);
      if (!list) byAccount.set(g.accountId, (list = []));
      list.push({ from: g.from, to: g.to });
    }
    for (const [k, list] of byAccount) byAccount.set(k, clipIntervals(list, from, to));
    return { from, to, hub, byAccount };
  }

  /** Effective hub/account downtime overlapping [from, now] for a conversation's open turn. */
  private downtimeFor(cid: string, from: number, now: number): number {
    if (now <= from) return 0;
    const snap = this.passGaps && from >= this.passGaps.from && now <= this.passGaps.to ? this.passGaps : this.readGapSnapshot(from, now);
    if (!snap.hub.length && !snap.byAccount.size) return 0;
    if (!snap.byAccount.size) return overlapMs(snap.hub, from, now);
    const accs = (this.store.db.query(`SELECT account_id FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).all(cid) as { account_id: string }[]).map((r) => r.account_id);
    if (!accs.length) return overlapMs(snap.hub, from, now);
    const allDown = intersectIntervals(accs.map((id) => snap.byAccount.get(id) ?? []));
    const merged = allDown.length ? mergeIntervals([...snap.hub, ...allDown]) : snap.hub;
    return overlapMs(merged, from, now);
  }

  private unreadAlert(cid: string, read: number, dismissed: number, now: number) {
    const db = this.store.db;
    const delivery = db.query('SELECT alert_id, band, message_id, read_ts, desk_sound_at FROM notify_state WHERE tag = ?').get(cid) as Row | null;
    const since = Math.max(read + 1, (delivery?.read_ts ?? 0) + 1, dismissed + 1, now - PIN_FOR);
    const alertId = delivery?.alert_id ?? (delivery?.band === 'push' ? delivery.message_id : null);
    if (alertId) {
      const current = db.query(
        `SELECT t.message_id, t.decision, t.score, t.reasons, t.loud, t.loud_view, t.value_json, m.ts FROM message m JOIN triage t ON t.message_id = m.id
         WHERE m.id = ? AND m.conversation_id = ? AND m.deleted = 0 AND m.kind != 'system'`,
      ).get(alertId, cid) as Row | null;
      if (current) return current.ts >= since ? current : null;
      // The trigger was deleted. An earlier unread Sound can still be outstanding.
    } else if (delivery?.message_id && delivery.desk_sound_at == null) return null;
    return db.query(
      `SELECT t.message_id, t.decision, t.score, t.reasons, t.loud, t.loud_view, t.value_json, m.ts FROM message m CROSS JOIN triage t ON t.message_id = m.id
       WHERE m.conversation_id = ? AND m.ts >= ? AND m.deleted = 0 AND m.kind != 'system' AND t.decision = 'push'
         AND (t.alert_at IS NOT NULL OR t.value_json IS NULL)
       ORDER BY m.ts DESC, m.id DESC LIMIT 1`,
    ).get(cid, since) as Row | null;
  }

  private input(cid: string, now: number): (ScoreInput & { listed: boolean; peerKey: string | null }) | null {
    const db = this.store.db;
    const c = db.query(`SELECT c.*, ${LISTED} AS listed FROM conversation c WHERE c.id = ?`).get(cid) as Row | null;
    // An open message request waits under Requests, not in the inbox (add.ts); a network's notifications have a row
    // of their own (docs/feed.md).
    if (!c || QUIET_VARIANTS.has(c.variant) || (this.passHeldRequests ? this.passHeldRequests.has(cid) : requestHeld(db, cid))) return null;
    const { read, unread, mentions, direct } = readPosition(this.store, cid);
    const wildcards = Math.max(0, mentions - Math.max(0, direct));
    const listed = !!c.listed;
    if (!listed && !unread) return null;
    const row = db.query('SELECT state FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
    const state: ConvState = row ? JSON.parse(row.state) : freshState();
    const pushedUnread = unread > 0 && !!state.lastPush && state.lastPush.ts > read;
    // Everything else only while it has something for you.
    if (!listed && !mentions && !pushedUnread) return null;
    const eff = this.triage.effectiveLevel(cid, this.passRules ? { rules: this.passRules, conv: c } : { conv: c });
    // Notes to self are silent by default because you do not notify yourself, not because you muted them.
    const quiet = eff.level === 'none' || eff.level === 'digest';
    const muted = quiet && !(c.shape === 'self' && !eff.explicit) ? eff.source : null;
    if (!listed && muted) return null;
    let pinged: string | null = null;
    let alerted = false;
    let importance: number | null = null;
    let valueEndorsed: number | null = null;
    let currentAffinity: number | undefined;
    const dismissed = pushedUnread ? (db.query('SELECT MAX(dismissed_at) AS at FROM notification WHERE conversation_id = ?').get(cid) as Row).at ?? 0 : 0;
    if (pushedUnread && state.lastPush!.ts > dismissed) {
      const alert = this.unreadAlert(cid, read, dismissed, now);
      alerted = !!alert;
      const t = alert ?? db.query('SELECT decision, score, reasons, loud, loud_view, value_json FROM triage WHERE message_id = ?').get(state.lastPush!.id) as Row | null;
      const live = this.preferenceView(alert?.message_id ?? state.lastPush!.id, now);
      const value = live?.messageValue ?? storedValue(t?.value_json);
      currentAffinity = live?.messageValue?.preference;
      importance = value ? inboxImportance(value, now - (alert?.ts ?? state.lastPush!.ts)) : t?.loud != null ? t.loud / 100 : (t?.score ?? null);
      if (alerted || !t || t.decision === 'push' || t.decision === 'quiet') pinged = live?.reasons[0]?.text ?? (t ? (JSON.parse(t.reasons) as string[])[0] : null) ?? 'a message you have not read';
      if (t?.loud_view) {
        try {
          const sv = live?.shadowVal ?? JSON.parse(t.loud_view)?.shadowVal;
          if (typeof sv?.endorsedMin === 'number' && sv.endorsedMin > 0) valueEndorsed = sv.endorsedMin;
        } catch {}
      }
    }
    const members = (db.query('SELECT COUNT(*) AS n FROM participant WHERE conversation_id = ?').get(cid) as Row).n;
    const nameOf = (identityId: string | null) =>
      identityId
        ? ((db.query('SELECT COALESCE(p.name, i.display_name, i.handle, i.native_id) AS n FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.id = ?').get(identityId) as Row | null)?.n ?? null)
        : null;
    let peer: Row | null = null;
    if (c.shape === 'direct') {
      peer = (db.query('SELECT i.id, i.person_id FROM participant pa JOIN identity i ON i.id = pa.identity_id WHERE pa.conversation_id = ?').all(cid) as Row[]).find((p) => !this.mine(p.id, p.person_id)) ?? null;
    }
    const turn = state.turn?.addressed != null ? state.turn : null;
    if (!turn) this.turnFacts.delete(cid);
    const author = turn?.authorKey
      ? sumTallies([...(db.query('SELECT tally FROM conv_author_feature WHERE author_key = ?').all(turn.authorKey) as Row[]).map((r) => JSON.parse(r.tally)), ...this.inbox.tallies(turn.authorKey)], now)
      : null;
    const usageKey = c.shape === 'direct' && peer?.person_id ? ['person', peer.person_id] : ['conversation', cid];
    const u = db.query('SELECT score, visit_score, score_at, last_visit FROM place_usage WHERE kind = ? AND id = ?').get(usageKey[0], usageKey[1]) as Row | null;
    const peerKey = c.shape === 'direct' ? (peer?.person_id ?? peer?.id ?? null) : null;
    const affinity = currentAffinity ?? Math.tanh(preferences(db).estimate({ chat: cid, person: peerKey ?? undefined, ambient: true }, now).mean);
    const downtimeMs = turn ? this.downtimeFor(cid, turn.addressed!, now) : 0;
    const effTurnAge = turn ? Math.max(0, Math.max(0, now - turn.addressed!) - downtimeMs) : Infinity;
    const turnMessages = turn && this.needsModel && effTurnAge < REPLY_WINDOW ? this.turnMessages(cid, c.shape, turn, c.last_message_at, now) : null;
    const priors = turn && this.needsModel && effTurnAge < REPLY_WINDOW ? (this.priorsOf?.() ?? null) : null;
    let nbrLate: number | null = null;
    let cAns: number | null = null;
    let meMin: number | null = null;
    if (priors && turn?.authorKey) {
      meMin = priors.meMin.get(turn.authorKey) ?? 0;
      if (c.shape !== 'direct' && turnMessages?.length) {
        cAns = clusterAnswered(
          priors,
          turn.authorKey,
          turnMessages.slice(1).map((m) => m.authorKey),
        );
      }
      const nbrs = priors.neighbors.get(turn.authorKey);
      if (nbrs?.length) {
        const age = effTurnAge;
        const keys = nbrs.map((n) => n.key);
        const byKey = new Map<string, Tally[]>();
        for (const r of db.query(`SELECT author_key, tally FROM conv_author_feature WHERE author_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys)) as Row[]) {
          const k = r.author_key as string;
          let list = byKey.get(k);
          if (!list) byKey.set(k, (list = []));
          list.push(JSON.parse(r.tally));
        }
        const obs = new Map<string, NeighborObservation>();
        for (const [k, list] of byKey) {
          const nt = sumTallies(list, now);
          if (nt.addressed > 0) obs.set(k, { mean: lateRate(nt, age, 0.5, 2), weight: nt.addressed });
        }
        if (obs.size) {
          const baseTable = owedChance(this.owedTable, c.shape, turnRate(tallyAt(state.tally, now), author ? tallyAt(author, now) : null), age);
          nbrLate = smoothOverNeighbors(priors, turn.authorKey, obs, baseTable, 1.5).value;
        }
      }
    }
    return {
      listed,
      peerKey,
      now,
      shape: c.shape,
      members,
      lastMessageAt: c.last_message_at,
      state,
      author,
      authorName: nameOf(turn?.author ?? peer?.id ?? null),
      unread,
      mentions,
      wildcards,
      pinged,
      alerted,
      importance,
      muted,
      usage: u ? { score: u.score, visitScore: u.visit_score, at: u.score_at, lastVisit: u.last_visit } : null,
      judged: this.judged.get(cid) ?? null,
      owedTable: this.owedTable,
      needsModel: this.needsModel,
      turnMessages,
      ...(nbrLate !== null ? { nbrLate } : {}),
      ...(cAns !== null ? { clusterAnswered: cAns } : {}),
      ...(meMin !== null ? { meMin } : {}),
      ...(affinity ? { affinity } : {}),
      ...(valueEndorsed !== null ? { valueEndorsed } : {}),
      ...(downtimeMs > 0 ? { downtimeMs } : {}),
    };
  }

  /** Everything about one conversation's score, for the API and for checking the formula. */
  explain(cid: string, now = this.now()) {
    this.refreshSelf();
    const x = this.input(cid, now);
    if (!x) {
      for (const src of this.sources) {
        const e = src.explain?.(cid, now);
        if (e) return e;
      }
      return null;
    }
    const s = scoreConversation(x);
    const f = x.state;
    // So what the learned order says is as of now too.
    this.judge?.rank?.(cid, x, s);
    const pReply = s.owed?.held ? 1 : s.needsReply !== null ? s.needsReply : s.owedSince !== null ? (s.owed?.chance ?? 0.5) : 0;
    const time = this.estimateTime(cid, x.shape, f.turn?.authorKey ?? x.peerKey, { unread: x.unread, owed: s.owedSince !== null, pReply }, now);
    return {
      ...s,
      listed: x.listed,
      time: { readMin: time.readMin, replyMin: time.replyMin, expectedMin: time.expectedMin },
      features: {
        received: f.totalReceived,
        sent: f.totalSent,
        lastReceived: f.lastReceived,
        lastSent: f.lastSent,
        replyRate: replyRate(tallyAt(f.tally, now), 0, 1),
        usualReply: medianLatency(tallyAt(f.tally, now)),
        // Turns you marked "No reply needed" here, decayed as the rest.
        dismissed: Math.round((tallyAt(f.tally, now).dismissed ?? 0) * 100) / 100,
        owedKind: f.turn?.kind ?? null,
      },
      owed: s.owed && {
        ...s.owed,
        bucket: rateBucket(s.owed.rate, this.owedTable.rateEdges),
        points: s.parts.owed ?? 0,
        // What the formula before the owed table gave (rate × owedCurve), to compare.
        before: Math.round(WEIGHTS.owed * s.owed.rate * owedCurve(s.owed.age) * 10) / 10,
        table: { fittedAt: this.owedTable.fittedAt, turns: this.owedTable.turns, chance: s.owed.table },
        needs: { chance: s.owed.chance, fittedAt: this.needsModel?.fittedAt ?? null },
      },
      activity: this.activity?.features(cid, now) ?? null,
      learned: this.judge?.explain?.(cid) ?? null,
    };
  }

  /** Volume against engagement for one place, or null before it is folded. For triage, later. */
  placeNoise(cid: string, now = this.now()): Noise | null {
    const row = this.store.db.query('SELECT state FROM conv_feature WHERE conversation_id = ?').get(cid) as Row | null;
    if (!row) return null;
    const u = this.store.db.query(`SELECT score, visit_score, score_at, last_visit FROM place_usage WHERE kind = 'conversation' AND id = ?`).get(cid) as Row | null;
    return noiseOf(JSON.parse(row.state), u ? { score: u.score, visitScore: u.visit_score, at: u.score_at, lastVisit: u.last_visit } : null, now);
  }

  /** Cached Empirical-Bayes visit-duration model, refreshed lazily from the last 90 days of visits. */
  private ensureTimeModel(now: number): TimeCostModel {
    if (!this.timeModel || Math.abs(now - this.timeModelAt) >= TIME_MODEL_KEEP_MS) {
      const obs = loadVisitObs(this.store.db, { since: now - 90 * DAY, until: now });
      this.timeModel = fitTimeCost(obs, this.priorsOf?.() ?? null, { now });
      this.timeModelAt = now;
    }
    return this.timeModel;
  }

  /** Expected read/reply/combined minutes for a conversation, using cached Empirical-Bayes + graph priors. */
  estimateTime(
    cid: string,
    shape: P.Shape | string,
    personKey: string | null,
    opts: { unread?: number; owed?: boolean; pReply?: number; pOpen?: number } = {},
    now = this.now(),
  ) {
    const model = this.ensureTimeModel(now);
    const priors = this.priorsOf?.() ?? null;
    return predictTimeCost(
      model,
      {
        conversationId: cid,
        personKey,
        shape,
        unread: opts.unread,
        owed: opts.owed,
        pOpen: opts.pOpen ?? 1,
        pReply: opts.pReply ?? 0,
      },
      priors,
    );
  }

  private compute(cid: string, now: number): P.AttentionView | null {
    const x = this.input(cid, now);
    if (!x) return null;
    const s = scoreConversation(x);
    const r = this.judge?.rank?.(cid, x, s) ?? null;
    const shadow = this.judge?.shadow?.(cid, x, s) ?? null;
    // Lifted to learn about it: that comes first, since it is why the row is where it is.
    const reasons = !r?.reason ? s.reasons : r.reason === EXPLORE_REASON ? [r.reason, ...s.reasons.slice(0, 3)] : [...s.reasons.slice(0, 3), r.reason];
    const turn = x.state.turn;
    if (s.owed && turn?.addressed != null) this.recordNeeds(cid, turn, s.owed, now);
    let estMin: number | undefined;
    if (s.needs) {
      const pReply = s.owed?.held ? 1 : s.needsReply !== null ? s.needsReply : s.owedSince !== null ? (s.owed?.chance ?? 0.5) : 0;
      const est = this.estimateTime(cid, x.shape, turn?.authorKey ?? x.peerKey, { unread: x.unread, owed: s.owedSince !== null, pReply }, now);
      const rounded = Math.round(est.expectedMin * 10) / 10;
      if (rounded > 0) estMin = rounded;
    }
    // An alert you have not seen comes before everything, whatever the order learned.
    return {
      id: cid,
      score: (r ? r.score : s.score) + (x.alerted ? ALERT_PIN : 0),
      needs: s.needs,
      reasons,
      owedSince: s.owedSince,
      ...(s.owed?.held ? { replyMark: 'needs' as const } : {}),
      ...(s.needsReply !== null ? { needsReply: s.needsReply } : {}),
      ...(estMin !== undefined ? { estMin } : {}),
      ...(shadow !== null ? { shadow: shadow + (x.alerted ? ALERT_PIN : 0) } : {}),
      at: now,
    };
  }

  /** The view if it changed, 'removed' if the inbox no longer lists it, null if nothing changed. */
  private rescore(cid: string, now: number): P.AttentionView | 'removed' | null {
    const v = this.compute(cid, now);
    const prev = this.views.get(cid);
    if (!v) {
      if (!prev) return null;
      this.views.delete(cid);
      return 'removed';
    }
    // Unchanged: keep the view as it was sent, so what clients hold and what a bootstrap lists stay the same.
    if (prev && sameView(prev, v)) return null;
    this.views.set(cid, v);
    return v;
  }

  private event(items: P.AttentionView[], removed: string[]): P.ClientEvent[] {
    return items.length || removed.length ? [{ t: 'attention', items, removed }] : [];
  }

  /** Every conversation the inbox may list, scored now. Returns what changed. */
  rescoreAll(now = this.now()): P.ClientEvent[] {
    return whole(this.rescoreAllSteps(now));
  }

  private stopped = false;

  /** Stop before the next slice can read a closed database, including a mail or notice rescore. */
  private *whileRunning<T>(steps: Generator<number, T>, cancelled: T): Generator<number, T> {
    while (!this.stopped) {
      const step = steps.next();
      if (step.done) return step.value;
      yield step.value;
    }
    steps.return(cancelled);
    return cancelled;
  }

  /** How `rescoreAllSliced` shares the hub's thread (slices.ts); a test's clock and pauses. */
  slices: SliceOptions = {};
  private rescoring: Promise<P.ClientEvent[]> | null = null;
  /** The first scoring after start (main.ts sends the whole list once it is done). */
  firstScores: Promise<unknown> = Promise.resolve();

  /**
   * The same, a slice at a time: every listed conversation scored is most of a second on the live hub (every five
   * minutes, and after the learned order refits). One at a time; a second call while one runs gets its answer.
   */
  rescoreAllSliced(now = this.now(), o: SliceOptions = this.slices): Promise<P.ClientEvent[]> {
    this.rescoring ??= sliced('attention: rescore all', this.whileRunning(this.rescoreAllSteps(now), []), o).finally(() => (this.rescoring = null));
    return this.rescoring;
  }

  private *rescoreAllSteps(now: number): Generator<number, P.ClientEvent[]> {
    const db = this.store.db;
    this.refreshSelf();
    this.noteIngested();
    const ids = new Set<string>(this.views.keys());
    // Three reads, a slice each: with the pages not in memory (after a start, or a new device's first load) the last
    // walks two weeks of triage and their messages from disk, seconds on a busy machine.
    for (const r of db.query(`SELECT c.id FROM conversation c WHERE ${LISTED}`).all() as Row[]) ids.add(r.id);
    yield 1;
    for (const r of db.query(`SELECT DISTINCT target_id AS id FROM vantage WHERE target_kind = 'conversation' AND mentions > 0`).all() as Row[]) ids.add(r.id);
    yield 1;
    for (const r of db.query(`SELECT DISTINCT m.conversation_id AS id FROM triage t JOIN message m ON m.id = t.message_id WHERE t.decision IN ('push', 'quiet', 'digest') AND t.created_at > ?`).all(now - 14 * DAY) as Row[]) ids.add(r.id);
    const items: P.AttentionView[] = [];
    const removed: string[] = [];
    this.passGaps = this.readGapSnapshot(Math.max(0, now - 14 * DAY), now);
    this.passRules = new Map(
      this.store
        .rules()
        .filter((r) => r.level !== 'smart')
        .map((r) => [`${r.scope}:${r.target ?? ''}`, r.level]),
    );
    this.passHeldRequests = new Set(
      (db.query(`SELECT target_id FROM add_request WHERE kind = 'message' AND target_kind = 'conversation' AND target_id IS NOT NULL AND resolved_at IS NULL`).all() as Row[]).map(
        (r) => r.target_id as string,
      ),
    );
    if (this.recorded.size > 5000) this.recorded.clear();
    let done = 0;
    try {
      yield 1;
      for (const id of ids) {
        // Keep the last complete view before and between batches. A new chat with no cursor or
        // previous view still gets an initial score for its unread count.
        const unfinished = this.pending.has(id) && (this.hasMore(id) ?? this.views.has(id));
        if (!unfinished) {
          const r = this.rescore(id, now);
          if (r === 'removed') removed.push(id);
          else if (r) items.push(r);
        }
        if (++done % RESCORE_STEP === 0) yield RESCORE_STEP;
      }
      yield* this.fromSourcesSteps(now, true, items, removed);
    } finally {
      this.passGaps = null;
      this.passRules = null;
      this.passHeldRequests = null;
    }
    this.scored = true;
    // A live sync during a yield can already have sent a newer answer for any source.
    return this.event(items.filter(v => this.view(v.id) === v), removed.filter(id => !this.view(id)));
  }

  private *fromSourcesSteps(now: number, all: boolean, items: P.AttentionView[], removed: string[]): Generator<number, void> {
    for (const src of this.sources) {
      const r = src.rescoreSteps ? yield* src.rescoreSteps(now, all) : src.rescore(now, all);
      items.push(...r.items);
      removed.push(...r.removed);
      yield 1;
    }
  }

  private fromSources(now: number, all: boolean, items: P.AttentionView[], removed: string[]) {
    for (const src of this.sources) {
      const r = src.rescore(now, all);
      items.push(...r.items);
      removed.push(...r.removed);
    }
  }

  /** Whether a sliced full rescore (`rescoreAllSliced`) is currently in progress. */
  get isRescoring(): boolean {
    return this.rescoring !== null;
  }

  /** Whether conversations (or a source's rows) wait to be scored again: the next sync has them. */
  get busy(): boolean {
    return this.pending.size > 0 || this.sources.some((s) => s.busy);
  }

  /**
   * Whether scores are still to come out of what already happened: conversations waiting to be sent, folded again
   * (a stale one waits QUIET first) or folded at all. `GET /api/attention/waiting`, which verify-response.ts waits on
   * after a click so the scores the click set off are counted with it.
   */
  get waiting(): boolean {
    if (this.busy || this.rescoring) return true;
    const db = this.store.db;
    if (db.query('SELECT 1 FROM conv_feature WHERE stale_at IS NOT NULL LIMIT 1').get()) return true;
    // Behind as pump() sees it, and with a message past the cursor: a conversation whose last message time is later
    // than any message it holds (one a request was accepted into) has nothing to fold however often it is tried.
    return !!db
      .query(
        `SELECT 1 FROM conversation c LEFT JOIN conv_feature f ON f.conversation_id = c.id
         WHERE c.last_message_at IS NOT NULL AND (f.conversation_id IS NULL OR (c.last_message_at > f.cursor_ts AND f.stale_at IS NULL))
           AND EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = c.id
                       AND (f.conversation_id IS NULL OR m.ts > f.cursor_ts OR (m.ts = f.cursor_ts AND m.rowid > f.cursor_rid)))
         LIMIT 1`,
      )
      .get();
  }

  /** Pair the cached chance with the exact turn that earned it. Never force a full rescore on arrival. */
  openReply(cid: string, now: number): OpenReply | null {
    if (!this.hasScores) return null;
    const view = this.view(cid);
    if (view?.owedSince == null) return null;
    const p = view.replyMark === 'needs' ? 1 : view.needsReply;
    if (!p) return null;
    const chance = Math.min(1, p * (1 + Math.min(1, Math.max(0, now - view.owedSince) / DAY)));
    if (view.kind === 'mail') return { chance, openAuthor: null, messageId: null, openTs: view.owedSince, openRid: null };
    const row = this.store.one<{ state: string }>('SELECT state FROM conv_feature WHERE conversation_id = ? AND stale_at IS NULL', cid);
    const turn: Turn | null = row && JSON.parse(row.state).turn;
    if (!turn || turn.addressed !== view.owedSince) return null;
    const first = turn.messageId
      ? this.store.one<{ id: string; rid: number }>('SELECT id, rowid AS rid FROM message WHERE id = ? AND deleted = 0', turn.messageId)
      : this.store.one<{ id: string; rid: number }>(
          'SELECT id, rowid AS rid FROM message WHERE conversation_id = ? AND ts = ? AND author_id IS ? AND deleted = 0 ORDER BY rowid LIMIT 1',
          cid, turn.addressed, turn.author,
        );
    if (!first) return null;
    return { chance, openAuthor: turn.authorKey, messageId: first.id, openTs: view.owedSince, openRid: first.rid };
  }

  /** One conversation's score as last sent, if the inbox lists it. */
  view(id: string): P.AttentionView | undefined {
    if (!this.scored) this.rescoreAll();
    const v = this.views.get(id);
    if (v || !this.sources.length) return v;
    for (const src of this.sources) {
      const x = src.view(id);
      if (x) return x;
    }
    return undefined;
  }

  /** For the bootstrap: every listed conversation's score. */
  list(): P.AttentionView[] {
    if (!this.scored) this.rescoreAll();
    const out = [...this.views.values()];
    for (const src of this.sources) out.push(...src.list());
    return out;
  }

  /**
   * After the store flushed: fold what arrived in the conversations that changed, and score them again.
   * Bounded by `budgetMs`; the rest waits for the next flush. Returns the events to send with the flush.
   */
  sync(changed: Iterable<string>, removed: Iterable<string> = [], budgetMs = 20): P.ClientEvent[] {
    if (!this.scored) return [];
    this.noteIngested();
    for (const id of changed) this.pending.add(id);
    const items: P.AttentionView[] = [];
    const gone: string[] = [];
    for (const id of removed) {
      this.pending.delete(id);
      this.forget(id);
      if (this.views.delete(id)) gone.push(id);
    }
    const now = this.now();
    if (this.sources.length) this.fromSources(now, false, items, gone);
    if (!this.pending.size) return this.event(items, gone);
    this.refreshSelf();
    const start = this.budgetClock();
    const unfinished: string[] = [];
    let steps = 0;
    for (const id of this.pending) {
      // At least one each sync, however slow the machine.
      if (steps++ > 0 && this.budgetClock() - start > budgetMs) break;
      this.pending.delete(id);
      // Waiting out QUIET before a full refold: do not emit a stale view in the meantime.
      if (this.store.db.query('SELECT 1 FROM conv_feature WHERE conversation_id = ? AND stale_at IS NOT NULL').get(id)) continue;
      if (this.fold(id, 500) === 500 && this.hasMore(id)) {
        unfinished.push(id);
        continue;
      }
      const r = this.rescore(id, now);
      if (r === 'removed') gone.push(id);
      else if (r) items.push(r);
    }
    // Requeue at the back so one long chat cannot block the others. After a deletion the preview
    // time can fall behind the cursor, so the pump alone may never see the remaining rows.
    for (const id of unfinished) this.pending.add(id);
    if (unfinished.length) this.wakePump?.();
    return this.event(items, gone);
  }

  /**
   * A device said where you have been (usage.ts): score those conversations again now, so the chat you were just in
   * is near the top by the time you leave it. A person's usage is their DMs'.
   */
  visited(places: { kind: string; id: string }[]): P.ClientEvent[] {
    const db = this.store.db;
    const ids = new Set<string>();
    for (const p of places) {
      if (p.kind === 'conversation') ids.add(p.id);
      else if (p.kind === 'person')
        for (const r of db
          .query(`SELECT DISTINCT c.id FROM conversation c JOIN participant pa ON pa.conversation_id = c.id JOIN identity i ON i.id = pa.identity_id WHERE c.shape = 'direct' AND i.person_id = ?`)
          .all(p.id) as Row[])
          ids.add(r.id);
    }
    return ids.size ? this.sync(ids) : [];
  }

  /** The background pump, and scores that move with time. `send` broadcasts to clients. */
  start(send: (events: P.ClientEvent[]) => void) {
    this.stopped = false;
    // The first scores a slice at a time too: the hub is answering by now. A bootstrap before they are done works them
    // out at once (list()).
    this.firstScores = this.rescoreAllSliced().catch((e) => {
      console.error('attention: first scoring failed', e);
      jobFailed('attention: first scoring', e);
      return [];
    });
    let busy = false;
    const pumpSoon = () => {
      if (busy) return;
      clearTimeout(this.pumpTimer);
      busy = true;
      const step = () => {
        this.pumpTimer = undefined;
        const n = this.pump();
        this.caughtUp = n === 0;
        if (n > 0) this.pumpTimer = setTimeout(step, 5);
        else busy = false;
      };
      step();
    };
    this.wakePump = () => {
      if (!busy && !this.pumpTimer) this.pumpTimer = setTimeout(pumpSoon, 0);
    };
    pumpSoon();
    this.timers.push(setInterval(pumpSoon, 2000));
    this.timers.push(
      setInterval(() => {
        // The owed table, once a day, when the fold has nothing left to do: the scores below use it at once.
        if (this.owedDue(this.now())) {
          try {
            this.fitOwed();
          } catch (e) {
            console.error('attention: owed table fit failed', e);
            jobFailed('attention: owed table fit', e);
          }
        }
        // Then the needs-reply model over it, in slices: the next rescore uses it.
        if (this.needsDue(this.now())) void this.fitNeeds();
        void this.rescoreAllSliced()
          .then(send)
          .catch((e) => (console.error('attention: rescore failed', e), jobFailed('attention: rescore', e)));
      }, RESCORE_EVERY),
    );
  }

  stop() {
    this.stopped = true;
    this.wakePump = undefined;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
