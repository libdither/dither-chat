/**
 * Hub <-> client API: triage, attention, notification rules, devices, and Web Push.
 */

import type { HubId } from '../brands.ts';
import type { NotifyLevel, NotifyScope, NotifyTier, TriageDecision } from '../ontology.ts';

/** Latest unscoped notification correction on a chat message ('sooner' = Sound, 'could_wait' = No sound). */
export type BellAnswer = 'sooner' | 'could_wait' | 'louder' | 'quieter';

export interface TriageView {
  decision: TriageDecision;
  /** Mail records whether the hub sent a notification. A device may still silence it. */
  delivered?: boolean;
  rating?: 'up' | 'down';
  /** Latest unscoped notification correction on this message, when set. */
  answer?: BellAnswer;
  /** Its importance, 0 to 1 (the model's `important` chance): the phone's list and the inbox sort by it. */
  score: number | null;
  reasons: string[];
  /** 'learned': what your marks taught moved it from where it started (docs/notifications.md). */
  decidedBy: 'rules' | 'model' | 'learned';
  /** Your marks on it, if any. */
  marks?: TriageMarks | null;
  /** A vote from before the tiers (the level you voted it to), kept as an example of importance. */
  feedback: NotifyTier | null;
  /** The model's two chances. */
  probs?: TriageProbs | null;
  /** The local model's answer to "does this need the reader within an hour or two?", 0 to 1, when it was asked. */
  judge?: number | null;
  /** The bar that answer was held to: lower in DMs and messages about you (learn.ts `ALERT_BAR`). With `judge`. */
  bar?: number;
  /**
   * Its loudness on the one scale, 0 to 100 (docs/notifications.md), when it was worked out: deciding, or in shadow.
   * The whole of it, with its reasons, is GET /api/messages/:id/loudness (LoudView).
   */
  loudness?: number;
}

/**
 * What you said of a decision (POST /api/messages/:id/feedback). `alert` true: it should have alerted; false: the
 * alert was wrong. `less`: less like this (it was not important). Absent or null: no mark.
 */
export interface TriageMarks {
  alert?: boolean | null;
  less?: boolean | null;
}

/** What the decision model predicts for a message (docs/notifications.md): worth an alert, and its importance. */
export interface TriageProbs {
  alert: number;
  important: number;
}
export type TriageHead = keyof TriageProbs;

/** Something the model learned from your marks: a feature, in words, and how far it moves one of the chances. */
export interface LearnedFactorView {
  /** The feature, stable: for forgetting it. */
  key: string;
  text: string;
  head: TriageHead;
  /** In log-odds: +1 roughly doubles the odds again over. */
  weight: number;
  /** Marks it was part of. */
  votes: number;
}

/** What triage has learned from your marks, and how well it fits them. */
export interface TriagePolicyView {
  factors: LearnedFactorView[];
  /** Features you told it to forget: never learned again. */
  rejected: { key: string; text: string }[];
  /** Marks (and votes from before the tiers) it learns from. */
  votes: number;
  /** Marks the model gets wrong, and that its starting chances alone would. */
  errors: number;
  baseline: number;
  /** A message alerts at `alert` or more, and reaches the list at `important` or more (mail and notices). */
  thresholds: TriageProbs;
  /** The local model's answer at which a message alerts before any mark: in DMs and messages about you, and elsewhere. */
  bars: { direct: number; other: number };
  /** Chats a day the list would have held over the last week, at each level you could set. */
  preview: { level: number; perDay: number }[];
  learnedAt: number | null;
  /** Why it last learned. */
  lastReason: string | null;
}

/** One device that opted in to Web Push. The endpoint stays on the hub apart from this fingerprint. */
export interface PushDeviceView {
  id: string;
  label: string;
  /** Which relay carries it: Google, Apple, Mozilla, Microsoft, or a UnifiedPush server's host name. */
  relay: string;
  /** The UnifiedPush server's origin (ntfy), or null for a browser vendor's relay. */
  server: string | null;
  createdAt: number;
  /** The push server last took a push for it. */
  lastOkAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  lastTestAt: number | null;
  /** The device itself said a test push arrived (its service worker, or the Android app). */
  lastArrivedAt: number | null;
}

/** A UnifiedPush server the hub may send to, besides the browser vendors' relays (which are always allowed). */
export interface PushServerView {
  origin: string;
  /** default: allowed until turned off (ntfy.sh); environment: DITHER_PUSH_RELAYS; approved: allowed from the app. */
  source: 'default' | 'environment' | 'approved';
  /** Allowed although it is on a private address, such as a tailnet ntfy. */
  private: boolean;
  addedAt: number | null;
  /** A default the owner turned off. */
  off: boolean;
  devices: number;
}

/** Devices that tried to register through a server the hub does not send to yet, waiting for the owner to allow it. */
export interface PushPendingView {
  origin: string;
  labels: string[];
  at: number;
  /** Plain http: only allowed by typing it out. */
  http: boolean;
}

/** The older plain-text ntfy topic, DITHER_NTFY_URL. */
export interface PushTopicView {
  server: string;
  lastOkAt: number | null;
  lastError: string | null;
}

/** GET /api/push */
export interface PushInfo {
  publicKey: string;
  devices: PushDeviceView[];
  servers: PushServerView[];
  pending: PushPendingView[];
  topic: PushTopicView | null;
}

export interface RuleView {
  id: HubId;
  scope: NotifyScope;
  target: string | null;
  level: NotifyLevel;
  createdAt: number;
}

/**
 * Where a device wants notifications, on top of the rules every device shares (docs/devices.md). Only lowers:
 * `hub` follows the shared rules, `mentions` keeps only mentions and replies to you, `none` shows nothing here.
 */
export type DeviceLevel = 'hub' | 'mentions' | 'none';
export type DeviceScope = 'network' | 'account' | 'space' | 'conversation';

export interface DeviceRuleView {
  scope: DeviceScope;
  target: string;
  level: DeviceLevel;
}

/** A device that has said hello, or a push registration no open page has claimed yet. */
export interface DeviceView {
  id: string;
  label: string;
  lastSeenAt: number | null;
  /** Its push registrations (PushDeviceView ids). */
  pushIds: string[];
  rules: DeviceRuleView[];
}

/**
 * How much a conversation needs you, from its metadata only (docs/inbox.md). The hub sends one for every
 * conversation the inbox lists: direct, group, notes to self, rooms outside a space, and anything else while it
 * has an unread mention or pinged you.
 */
/** The reason a row the learned order's exploring lifted gives (docs/inbox.md, "Exploring"). */
export const EXPLORE_REASON = 'Shown higher to learn: not much history with this one yet';

export interface AttentionView {
  /** A conversation's id, a mail thread's (`mth_`) when `kind` is 'mail', or a notice's (`ntc_`) when `kind` is 'notice'. */
  id: HubId;
  /** A mail thread or notice in the unified inbox (docs/mail.md, docs/notices.md); a conversation without it. */
  kind?: 'mail' | 'notice';
  /** The inbox's order: higher first. Roughly 0..100; muted places sit below 0. */
  score: number;
  /** It needs you: something to answer or read, or a conversation going on. Not where you were. */
  needs: boolean;
  /** Why, most important first, as sentences. */
  reasons: string[];
  /** The first message addressed to you that you have not answered, if any. */
  owedSince: number | null;
  /** You marked what you owe here "Reply needed": it is held up until you answer (docs/inbox.md, "Marks"). */
  replyMark?: 'needs';
  /**
   * The chance the reply you owe is one you will want to give (docs/inbox.md, "Needs a reply"), 0..1 to 5 points: with
   * `owedSince`, unless you marked it "Reply needed".
   */
  needsReply?: number;
  /**
   * Expected attention minutes if opened now (timecost.ts, docs/inbox.md): read time plus `needsReply` times extra
   * reply time, rounded to 0.1 min. Present while `needs` is true.
   */
  estMin?: number;
  /**
   * The order with mail's score for it, while that order is worked out in shadow (docs/inbox.md, "Mail in the learned
   * order"): what `score` would be if it sorted the inbox. Only to compare; nothing sorts by it.
   */
  shadow?: number;
  /** When the hub computed it. */
  at: number;
}

/**
 * How well the "needs a reply" chances matched what you did (GET /api/attention/needs-reply, docs/inbox.md "Needs a
 * reply"): each open turn's chance kept at 15 minutes, an hour, 6 hours and a day, against whether you answered within
 * the reply window. By the day the turn began, and all together in bins. Counts and rates only.
 */
export interface NeedsReplyCalibration {
  days: { day: string; n: number; answered: number; predicted: number; brier: number; logLoss: number; tableBrier: number }[];
  n: number;
  brier: number;
  logLoss: number;
  auc: number;
  /** The owed table's chance alone, on the same turns, to compare. */
  tableBrier: number;
  tableAuc: number;
  /** Ten bins of the chance given: how many, the mean chance, and the share answered. */
  bins: { lo: number; hi: number; n: number; predicted: number; actual: number }[];
  /** When the model was fitted, and on how many turns of each shape (none: the table alone). */
  model: { fittedAt: number | null; turns: { direct?: number; group?: number } };
}

/**
 * Your mark on whether a message needs a reply (docs/inbox.md, "Marks"): `none`, no reply needed (it settles what was
 * owed up to it, as a reaction would); `needs`, reply needed (held up until you answer; it never notifies).
 */
export type ReplyMark = 'none' | 'needs';
