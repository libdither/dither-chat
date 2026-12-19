/**
 * Hub <-> client API: retention, presence, change logs, and message history (docs/history.md).
 */

import type { ReceiptState } from '../adapter.ts';
import type { HubId } from '../brands.ts';
import type { ReactionStyle } from '../ontology.ts';
import type { IdentityView } from './accounts.ts';

/** What the hub keeps of what the networks take back, per source: deleted, disappeared, and edited messages. */
export interface KeepSettings {
  deleted: boolean;
  disappearing: boolean;
  edits: boolean;
  /** Reactions taken back: who took back what. */
  reactions: boolean;
  /** Who got, read and played your messages, and when. */
  receipts: boolean;
}

export interface RetentionSettings extends KeepSettings {
  /** Names, descriptions, pictures, settings, members, roles, pins, and people's profiles, as they change. */
  changes: boolean;
  /** People's statuses over time (an adversarial feature). */
  statuses: boolean;
  /** People's presence (online, idle, do not disturb, offline) over time, as it changes. Adversarial. */
  presence: boolean;
  /** Who is in which server, from what the network's client loads anyway (passive). Adversarial. */
  members: boolean;
  /**
   * Who is in which voice channel when you are not, from what the network's client is sent anyway (passive), and when
   * each of them joined and left. Adversarial. Absent (a hub from before it): off.
   */
  voice?: boolean;
  /**
   * Profiles collected in the background, slowly, for everyone your accounts share a chat or a server with, and each
   * version of a profile kept as it changes (docs/same-person.md). Adversarial. Absent (a hub from before it): off.
   */
  profiles?: boolean;
  /**
   * Adversarial features shown, after the warning (docs/history.md): their switches, and what they kept, in sight.
   * Statuses, presence and members are logged only while shown. Deleted and disappearing messages are kept as their
   * switches say whether shown or not: hiding never loses a message, it only keeps what was kept out of sight.
   */
  adversarial: boolean;
  /** Kept deleted and disappeared messages in chats: shown in full, marked, or not shown at all. */
  show: 'shown' | 'hidden';
  /** The same for one chat (conversation id), over `show`. */
  showIn: Record<string, 'shown' | 'hidden'>;
  /** Overrides by network ("signal") or account id, the account's first. */
  sources: Record<string, Partial<KeepSettings>>;
}

export const DEFAULT_RETENTION: RetentionSettings = {
  deleted: false,
  disappearing: false,
  edits: true,
  reactions: true,
  receipts: true,
  changes: true,
  statuses: false,
  presence: false,
  members: false,
  voice: false,
  profiles: false,
  adversarial: false,
  show: 'shown',
  showIn: {},
  sources: {},
};

/** One change to the retention settings: each field's [before, after], and the device that made it. */
export interface RetentionChange {
  at: number;
  by: string | null;
  changed: Record<string, [unknown, unknown]>;
}

/** Switches whose turning off is confirmed (PUT /api/retention takes `confirm: true` for it). */
export const RETENTION_GUARDED = ['deleted', 'disappearing', 'statuses', 'presence', 'members', 'voice', 'profiles', 'adversarial'] as const satisfies readonly (keyof RetentionSettings)[];

/** Whether kept deleted and disappeared messages show in this chat. */
export const showsGone = (r: RetentionSettings, conversationId: string | null | undefined): boolean =>
  r.adversarial && ((conversationId ? r.showIn?.[conversationId] : undefined) ?? r.show) !== 'hidden';

/**
 * How someone is on their network right now, for status dots (docs/profile.md, "Status dots"): the latest state the
 * hub heard, kept always (it is what the network's own app shows), unlike presence over time. No entry: unknown.
 */
export interface PresenceNowView {
  identityId: HubId;
  state: 'online' | 'idle' | 'dnd' | 'offline';
  /** Where they are on, when the network says. */
  devices?: ('desktop' | 'mobile' | 'web')[];
  /** When it became so, as near as the hub knows (ms epoch). */
  at: number;
}

/** Someone's presence, as a presence change's `old` and `new` (ChangeView, field "presence"). */
export interface PresenceView {
  state: 'online' | 'idle' | 'dnd' | 'offline';
  /** Where they are on, when the network says. */
  devices?: ('desktop' | 'mobile' | 'web')[];
}

/** The kinds that are adversarial: their switches show only with adversarial features shown. */
export const ADVERSARIAL_KEEPS = ['deleted', 'disappearing'] as const satisfies readonly (keyof KeepSettings)[];

/** What Forget erases, one kind at a time (POST /api/retention/erase); GET /api/retention/kept says which have anything kept. */
export const KEPT_KINDS = ['deleted', 'disappeared', 'edits', 'reactions', 'receipts', 'changes', 'statuses', 'presence', 'members', 'voice', 'profiles'] as const;
export type KeptKind = (typeof KEPT_KINDS)[number];

/**
 * One thing that changed about a place or a person. `old` and `new` are the values themselves: text for names and
 * descriptions, a media path for pictures, a setting's own type (seconds, true or false, "admins"), `{ text, emoji }`
 * for a status, `{ state, devices }` for presence, an identity id for a member, `{ identityId, role, color }` for a role. null: nothing.
 */
export interface ChangeView {
  id: number;
  target: { kind: 'conversation' | 'space' | 'identity'; id: HubId };
  /** name, topic, avatar, displayName, handle, bio, status, presence, pronouns, banner, a setting key, member, role. */
  field: string;
  old: unknown;
  new: unknown;
  at: number;
  /** Who made the change, where the network says. */
  actorId?: HubId;
  /** For member and role changes: whose. */
  identityId?: HubId;
}

/** Something that happened to one message, besides its text changing. */
export interface MessageEventView {
  kind: 'edit' | 'unreact' | 'pin' | 'unpin';
  /** edit: the text it had before; unreact: UnreactData. */
  data: unknown;
  actorId?: HubId;
  at: number;
  /** `at` is when the hub heard, not the network's own time. */
  seen?: true;
}

/** What an unreact event says: which reaction, and when it had been added where known. */
export interface UnreactData {
  key: string;
  style: ReactionStyle;
  cleared?: true;
  added?: number;
  addedSeen?: true;
}

/** GET /api/messages/:id/history */
export interface MessageHistoryView {
  /** Every version, oldest first, the last as it reads now. */
  versions: { body: string; at: number | null }[];
  events: MessageEventView[];
  /** Reactions on it now whose time is known, oldest first. Those taken back are in events, with when they were added. */
  reactions: { identityId: HubId; key: string; style: ReactionStyle; at: number; seen?: true }[];
  /** Your message: who got it, read it, played it, and when. */
  receipts: { identityId: HubId; state: ReceiptState; at: number }[];
  /** Where your own message was sent from, when known: dither-chat (`dither`) or the platform's own app (`platform`). */
  sentFrom?: 'dither' | 'platform';
  identities: IdentityView[];
}
