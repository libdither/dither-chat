/**
 * Sending with more than words (docs/sending.md): a reply that does not ping its author, a message sent silently,
 * sending later (the hub's own, on every network, with a network's own scheduled messages read beside them), taking the
 * link previews off a message, and a network's saved messages and reminders (Discord's).
 *
 * All additive: an adapter says it has each with a capability, and the hub and the app offer it only then. The hub's
 * own Send later needs nothing from an adapter: it sends through the ordinary send path when the time comes.
 */
import { PREVIEW_EDIT_WINDOW_MS } from './networks/rules.generated.ts';
import type { Network, Shape, Variant } from './ontology.ts';

export type SendCapability =
  /** `send` takes `silent`: the message goes out without notifying anyone (Discord's @silent). */
  | 'silentSend'
  /** `send` takes `mentionReplied`: a reply pings its author or not, as the network's own reply toggle does. */
  | 'replyMention'
  /**
   * Takes the link previews off your own message (the `suppressEmbeds` command): Discord's "Remove embeds", or on Signal
   * and Telegram your message sent again as an edit without its preview, as their apps do when you close the preview
   * while editing. On Discord also someone else's where the reaction context says `moderation.embeds`.
   */
  | 'suppressEmbeds'
  /** Says what you saved on the network and when it reminds you (the saved events), lists them and saves (`savedList`, `save`). */
  | 'savedMessages'
  /** Lists messages scheduled with the network's own Send later and cancels one (`nativeScheduled`, `cancelScheduled`). */
  | 'nativeScheduled';

/** A message saved on the network, as the network keeps it (native ids). */
export interface SavedFact {
  /** The conversation it is in, where the network said (a reminder always does; a bare saved id may not). */
  conversation?: string;
  message: string;
  /** ms epoch. */
  savedAt: number;
  /** ms epoch the network reminds you at (Discord's "Remind me"); absent, only saved. */
  dueAt?: number;
  /** Your note on it, where the network keeps one. */
  note?: string;
  /** What the network shows when the message itself is not loaded: its author, place and text, shortened. */
  summary?: { author?: string; place?: string; text?: string };
}

/** The `savedList` command's reply. Message facts for the saved messages it could load came first. */
export interface SavedListResult {
  saved: SavedFact[];
  /** More saved messages past these: ask again with `before` = the oldest `savedAt` here. */
  more: boolean;
}

/** A message scheduled with the network's own Send later (Discord's scheduled messages), native ids. */
export interface NativeScheduledFact {
  nativeId: string;
  conversation: string;
  body: string;
  /** ms epoch it goes out at. */
  dueAt: number;
  silent?: boolean;
  /** Native message id it replies to. */
  replyTo?: string;
}

/** The `nativeScheduled` command's reply. `enabled`: false when the network does not offer it to this account. */
export interface NativeScheduledResult {
  enabled: boolean;
  scheduled: NativeScheduledFact[];
}

/** Adapter events for the capabilities above. */
export type SendEvent =
  /**
   * Saved messages as the network now has them (capability 'savedMessages'). `complete`: these are every one of this
   * account's, and the hub forgets any it had that is not here. Without it, these are new or changed.
   */
  | { t: 'saved'; saved: SavedFact[]; complete?: boolean }
  /** No longer saved. */
  | { t: 'unsaved'; message: string; conversation?: string }
  /** A reminder you set on the network is due now (Discord's own client says so at its time). */
  | { t: 'reminderDue'; saved: SavedFact };

/** Adapter commands for the capabilities above. Each answers once the network took it. */
export type SendCommand =
  /**
   * Take the link previews off a message (capability 'suppressEmbeds'). The message fact again follows. `body`: its words
   * as the hub has them, for a network that does it with an edit (Signal: the network keeps no copy to send again).
   * `moderator`: someone else's message, as the reaction context's `moderation.embeds` allowed. reply.result: {}
   */
  | { t: 'suppressEmbeds'; id: string; conversation: string; message: string; body?: string; moderator?: true }
  /**
   * Save a message on the network, with a reminder at `dueAt` (ms epoch) where given, or (`remove`) stop keeping it
   * (capability 'savedMessages'). reply.result: SavedFact, or {} for a removal; a saved or unsaved event follows.
   */
  | { t: 'save'; id: string; conversation: string; message: string; dueAt?: number; remove?: true }
  /**
   * What you saved on the network, newest first, as the network's own list reads it when opened (capability
   * 'savedMessages'). `before`: the page after one whose oldest savedAt this is. Message facts first, then
   * reply.result: SavedListResult.
   */
  | { t: 'savedList'; id: string; before?: number }
  /** Messages scheduled with the network's own Send later (capability 'nativeScheduled'). reply.result: NativeScheduledResult */
  | { t: 'nativeScheduled'; id: string }
  /** Cancel one of them (capability 'nativeScheduled'). reply.result: {} */
  | { t: 'cancelScheduled'; id: string; nativeId: string };

/** At most this many saved on Discord: reminders and saved messages, its own limits. */
export const SAVED_LIMITS = { reminders: 50, saved: 500 } as const;

// ------------------------------------------------------------------ previews off

/** How long a network that takes previews off with an edit lets you edit: Signal's apps 24 hours, Telegram 48. */
export { PREVIEW_EDIT_WINDOW_MS };

/**
 * Whether the previews can still come off your own message sent at `sentAt`: where the network does it with an edit,
 * only while the message may still be edited (Signal: its first 24 hours, Note to Self always; Telegram: its first 48,
 * Saved Messages and a channel's posts always). Discord: always.
 */
export function previewsRemovable(network: Network, sentAt: number, place: { shape: Shape; variant?: Variant }, now = Date.now()): boolean {
  const window = PREVIEW_EDIT_WINDOW_MS[network];
  if (window === undefined || place.shape === 'self') return true;
  if (network === 'telegram' && place.variant === 'announcement') return true;
  return now - sentAt < window;
}

// ------------------------------------------------------------------ the hub's Send later & auto-sends

/**
 * Where a scheduled or auto-sent message stands (docs/sending.md "Send later, repeating and conditional sends"):
 * - waiting: armed and waiting for its time, repeat slot, trigger, or condition (`note` says if waiting for its account or condition);
 * - paused: turned off by you; keeps its files and rule until resumed;
 * - sending: going out now;
 * - held: waits for you to say Send now or Cancel (a one-shot missed its time by > SEND_LATER_LATE_MS, or `confirm` is on and its trigger fired);
 * - failed: the network or the hub refused it (`note` says why); edit/resume and try again, or cancel;
 * - sent: a one-shot went out (kept a little while, then gone from the list);
 * - done: a repeating or conditional send finished cleanly (hit its limit/expiry, or auto-stopped on its condition).
 */
export type ScheduledState = 'waiting' | 'paused' | 'sending' | 'held' | 'failed' | 'sent' | 'done';

/** What initiates a scheduled/auto send. Omitted means `{ kind: 'time' }`. */
export type ScheduledTrigger =
  /** Send at `dueAt` (classic Send later, optionally repeating and/or guarded by conditions). */
  | { kind: 'time' }
  /** Send when the target person/identity is online (networks that report presence). */
  | { kind: 'online'; identityId?: string; personId?: string }
  /** Send when someone else posts a live message in this conversation (auto-reply; always ignores self and bots). */
  | {
      kind: 'message';
      /** Optional text filter: case-insensitive substring (default) or regex pattern. */
      match?: string;
      matchMode?: 'contains' | 'regex';
      /** Optional sender filter. */
      fromIdentityId?: string;
      fromPersonId?: string;
      /** Reply directly to the triggering message. */
      replyToTrigger?: boolean;
      /** Minimum ms between automatic sends when repeating (default 1 hour, floor 1 minute). */
      cooldownMs?: number;
    }
  /** Send once this conversation has had no messages for `quietMs`. */
  | { kind: 'quiet'; quietMs: number };

/** Calendar or interval cadence, or 'each' for repeating event-triggered sends. */
export type RepeatUnit = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'each';

/** Repeating schedule attached to a timed or event-triggered send. */
export interface ScheduledRepeat {
  unit: RepeatUnit;
  /** For 'interval': ms between sends (>= 5 min). For 'daily'/'weekly'/'monthly': every N units (default 1). */
  every?: number;
  /** For 'weekly': days of week 0 (Sun) .. 6 (Sat). */
  days?: number[];
  /** For 'monthly': day of month 1..31 (clamped to month length). */
  dayOfMonth?: number;
  /** Local wall-clock "HH:MM" in `tz` for calendar repeats. */
  time?: string;
  /** IANA time zone (e.g. "America/Los_Angeles"); omitted uses hub local time. */
  tz?: string;
  /** Stop after this many sends (1..1000). */
  maxSends?: number;
  /** Stop after this ms epoch. */
  until?: number;
}

/** Guard evaluated before sending. */
export type ScheduledCondition =
  /** Only send if nobody else has sent a message here since creation (or the last send). */
  | { kind: 'noReply' }
  /** Only send if none of your own accounts have sent a message here since creation (or the last send). */
  | { kind: 'noSelfMessage' }
  /** Only send if the conversation has been quiet for at least `quietMs`. */
  | { kind: 'quiet'; quietMs: number }
  /** Only send if the target (DM peer or named person/identity) is currently online. */
  | { kind: 'online'; identityId?: string; personId?: string }
  /** Only send during this local wall-clock window ("HH:MM"–"HH:MM" in `tz`, optional days 0..6). */
  | { kind: 'window'; start: string; end: string; tz?: string; days?: number[] };

/**
 * Custom ending rule (`stopOn[]`): any matching ending permanently stops a repeating or waiting send (`state = 'done'`).
 * Multiple endings compose with OR semantics (whichever happens first stops the rule).
 */
export type ScheduledStop =
  /** Stop when someone else (or a specific person/identity) replies in this conversation. */
  | { kind: 'reply'; fromIdentityId?: string; fromPersonId?: string }
  /** Stop when you send a message in this conversation. */
  | { kind: 'selfMessage' }
  /** Stop when a message matching `match` (case-insensitive substring or regex) arrives here. */
  | { kind: 'keyword'; match: string; matchMode?: 'contains' | 'regex'; who?: 'others' | 'any' | 'self' }
  /** Stop when someone reacts (with `emoji`, or any reaction) to the last sent message (or any message here). */
  | { kind: 'reaction'; emoji?: string; on?: 'lastSent' | 'any'; who?: 'others' | 'any' | 'self' }
  /** Stop when the target person/identity becomes online or offline (presence-capable networks). */
  | { kind: 'presence'; state: 'online' | 'offline'; identityId?: string; personId?: string }
  /** Stop when a calendar event starts or ends (`at`: ms epoch). */
  | { kind: 'calendar'; eventKey?: string; title?: string; when: 'start' | 'end'; at: number };

/**
 * What happens when a condition is not met at fire time:
 * - 'skip': skip this occurrence (one-shot finishes as 'done'; repeat advances to next slot);
 * - 'stop': permanently stop the schedule (state 'done'), e.g. "nudge daily until they reply";
 * - 'defer': keep waiting until the condition becomes true (up to `expiresAt` or the late window).
 */
export type ConditionMiss = 'skip' | 'stop' | 'defer';

/** Never sent more than this late without asking: past it, a one-shot message waiting for its account is held. */
export const SEND_LATER_LATE_MS = 30 * 60_000;
/** At least this far ahead for timed sends, so a time picked by mistake in the past is caught. */
export const SEND_LATER_MIN_MS = 60_000;
/** At most this far ahead. */
export const SEND_LATER_MAX_MS = 366 * 24 * 3_600_000;
/** At most this many active (not sent/done) scheduled/auto sends at once. */
export const SEND_LATER_MAX = 200;
/** Minimum ms between interval repeats. */
export const SEND_LATER_REPEAT_MIN_MS = 5 * 60_000;
/** Default cooldown between repeating message-triggered auto-replies (1 hour). */
export const SEND_LATER_COOLDOWN_DEFAULT_MS = 60 * 60_000;
/** Minimum cooldown between repeating message-triggered auto-replies (1 minute). */
export const SEND_LATER_COOLDOWN_MIN_MS = 60_000;
/** Quiet-chat duration bounds (1 minute to 7 days). */
export const SEND_LATER_QUIET_MIN_MS = 60_000;
export const SEND_LATER_QUIET_MAX_MS = 7 * 24 * 3_600_000;
/** Maximum sends allowed on a repeating schedule's cap. */
export const SEND_LATER_MAX_SENDS = 1000;
/** Networks whose adapters report live presence (used for online triggers/conditions). */
export { PRESENCE_NETWORKS } from './networks/rules.generated.ts';

/** A scheduled, repeating, or conditional/auto send, as the app shows it. */
export interface ScheduledSendView {
  id: string;
  /** 'hub': the hub sends it. 'network': scheduled with the network's own Send later (Discord); cancel only. */
  where: 'hub' | 'network';
  conversationId: string;
  accountId: string;
  body: string;
  /** ms epoch it next goes out at (or earliest start time for event triggers). */
  dueAt: number;
  state: ScheduledState;
  /** Why it waits, is held, paused, failed, or done, in words. */
  note: string | null;
  replyTo: string | null;
  /** Files going with it: their names. */
  files: string[];
  silent: boolean;
  /** For a reply: whether it pings the author; null, the network's default. */
  mentionReplied: boolean | null;
  createdAt: number;
  /** The message it last became, once sent. */
  messageId: string | null;
  /** For where 'network': the network's own id, to cancel it by. */
  nativeId?: string;
  /** Omitted for classic time-only Send later. */
  trigger?: ScheduledTrigger;
  /** Repeating schedule, if any. */
  repeat?: ScheduledRepeat | null;
  /** Guards evaluated before sending, if any. */
  conditions?: ScheduledCondition[];
  /** Custom stop/ending rules (OR-combined: first match permanently stops the schedule). */
  stopOn?: ScheduledStop[];
  /** What to do when a condition is not met. */
  onMiss?: ConditionMiss;
  /** Ask before sending: moves to 'held' and notifies when ready instead of sending automatically. */
  confirm?: boolean;
  /** Optional deadline (ms epoch) after which an event-triggered or deferred send expires cleanly. */
  expiresAt?: number | null;
  /** How many times this rule has sent so far. */
  sentCount?: number;
  /** ms epoch of the most recent send. */
  lastSentAt?: number | null;
}

/** POST /api/scheduled. Where it goes is said as for a send: `chatId` (and `route`) or `conversationId` (and `accountId`). */
export interface ScheduleBody {
  chatId?: string;
  route?: { conversationId?: string; accountId?: string };
  conversationId?: string;
  accountId?: string;
  body?: string;
  replyTo?: string;
  /** Upload ids (docs/uploads.md): the hub keeps them until it sends (or until a repeating send finishes). */
  attachments?: string[];
  silent?: boolean;
  mentionReplied?: boolean;
  /** Send the link as text, even if the account allows previews. */
  noPreview?: boolean;
  /** ms epoch. Required for one-shot timed sends; optional for event triggers (defaults to now) or calendar repeats (computed from repeat). */
  dueAt?: number;
  trigger?: ScheduledTrigger;
  repeat?: ScheduledRepeat | null;
  conditions?: ScheduledCondition[];
  stopOn?: ScheduledStop[];
  onMiss?: ConditionMiss;
  confirm?: boolean;
  expiresAt?: number | null;
}

/** PATCH /api/scheduled/:id. */
export interface ScheduleEditBody {
  body?: string;
  dueAt?: number;
  trigger?: ScheduledTrigger;
  repeat?: ScheduledRepeat | null;
  conditions?: ScheduledCondition[];
  stopOn?: ScheduledStop[];
  onMiss?: ConditionMiss | null;
  confirm?: boolean;
  expiresAt?: number | null;
  paused?: boolean;
}

/** Why a time cannot be picked, or null. */
export function sendLaterProblem(dueAt: unknown, now = Date.now()): string | null {
  if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return 'Pick a time';
  if (dueAt < now + SEND_LATER_MIN_MS) return 'Pick a time at least a minute from now';
  if (dueAt > now + SEND_LATER_MAX_MS) return 'Pick a time within a year';
  return null;
}

/** A saved message as the app shows it (GET /api/saved). */
export interface SavedView {
  accountId: string;
  messageId: string;
  conversationId: string | null;
  savedAt: number;
  dueAt: number | null;
  note: string | null;
  summary: SavedFact['summary'] | null;
}

/** GET /api/saved. `messages`: those the hub has, by id, with the identities they name. */
export interface SavedPage {
  saved: SavedView[];
  messages: import('./api.ts').MessageView[];
  identities: import('./api.ts').IdentityView[];
  /** Accounts that could not be asked now, with why. */
  errors: { accountId: string; error: string }[];
  /** Accounts with more saved messages on the network than listed: ask again with `before`. */
  more: string[];
}
