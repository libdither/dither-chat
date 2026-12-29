/**
 * Hub <-> client API: messages, attachments, uploads, reactions, forwards, search, and pages.
 */

import type { ReceiptState } from '../adapter.ts';
import type { HubId, NativeId } from '../brands.ts';
import type { ContactCardView, MissingAttachmentFact, QuoteView, SendFailureView, StoryReplyView } from '../extra.ts';
import type { FeedItem, PostFact } from '../feed.ts';
import type { FileInfo } from '../files.ts';
import type { CutQuality } from '../jpegscans.ts';
import type { ElsewhereView, MessageMailView } from '../mail.ts';
import type { MessageModeration } from '../moderation.ts';
import type { AttachmentKind, MessageKind, Network, ReactionStyle } from '../ontology.ts';
import type { PollView } from '../poll.ts';
import type { RichView, VoiceFact } from '../rich.ts';
import type { IdentityView } from './accounts.ts';
import type { ReplyMark, TriageView } from './triage.ts';

export interface AttachmentView {
  id: HubId;
  kind: AttachmentKind;
  mime: string | null;
  name: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  url: string;
  /** What the file is by its bytes, once the hub has kept and looked at them (files.ts, docs/files.md). */
  info?: FileInfo;
  /** As AttachmentFact has them (docs/rich-messages.md): alt text, spoiler, explicit, voice message. */
  alt?: string;
  spoiler?: true;
  explicit?: true;
  voice?: VoiceFact;
  /** A GIF the network sent as a video (AttachmentFact.gif): drawn looping and silent, with no player. */
  gif?: true;
  /** Recorded as a voice note (extra.ts AttachmentNote). */
  voiceNote?: true;
  /** Its own caption, where the network has one per file. */
  caption?: string;
}

/** A file uploaded to the hub and waiting to be sent. */
export interface UploadView {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** Original upload id when this upload was produced by a hub transform (transform.ts). */
  from?: string;
}

/**
 * An upload made a piece at a time (docs/uploads.md): `POST /api/uploads/start` with { name, mime, size }, then
 * `PUT /api/uploads/:id?offset=<received>` with up to UPLOAD_CHUNK bytes each (the app sends UPLOAD_PIECE). It can be sent once `received` is
 * `size`. A piece at the wrong offset is refused with 409 and { received }, where to carry on from.
 */
export interface UploadState extends UploadView {
  received: number;
}

/**
 * The answer to `POST /api/conversations/:id/send`. `messageId` is the hub's id for the sent message when the network
 * said which it is: the app replaces its pending copy with that message (packages/web/src/outbox.ts).
 */
export interface SendResult {
  ok: true;
  accountId: HubId;
  result?: unknown;
  messageId?: HubId;
}

/**
 * Settings → Sending → "When a picture is cut off" (`GET`/`PUT /api/sending/cut`): how long the hub waits for a phone
 * that stopped uploading a send's pictures (null: for good), and how good what it has must be to go as it is.
 */
export interface CutSettings {
  afterMs: number | null;
  atLeast: CutQuality;
}

/**
 * The answer (504) to a send the hub handed on and then lost track of: the account stopped answering, the connection to
 * it dropped, or the accounts manager gave up waiting. It may or may not have gone out. The hub keeps the send's row
 * under its `clientId` for good (state `unsure`), so a repeat of the same send gets this again rather than going out a
 * second time; sending it again is the person's call (docs/sync.md "The send queue").
 */
export interface SendUnsure {
  error: string;
  unknown: true;
  code: 'unsure';
}

/** A link preview or bot card attached to a message. */
export interface EmbedView {
  title?: string;
  description?: string;
  url?: string;
  provider?: string;
  author?: string;
  image?: string;
  fields?: { name: string; value: string }[];
  /** The colour bar down its side, CSS hex. */
  color?: string;
  footer?: string;
  footerIcon?: string;
  /** The time it shows in its footer, ms. */
  timestamp?: number;
  authorIcon?: string;
  authorUrl?: string;
  /**
   * A video: `url` is a player page (YouTube, Twitch, Vimeo) loaded only once clicked (`player`), or a file the
   * <video> plays (`gifv` loops it silently, as a GIF).
   */
  video?: { url: string; width?: number; height?: number; player?: true; gifv?: true };
}

export interface CustomEmojiView {
  key: string;
  name: string;
  url: string;
  animated: boolean;
}

export interface ReactionView {
  key: string;
  style: ReactionStyle;
  /** The total. Can exceed identityIds: Discord reports totals without naming everyone. */
  count: number;
  identityIds: HubId[];
  /**
   * When each of identityIds reacted, by identity, as the network says (docs/reactions.md "When"). Those the network
   * gives no time for are in seenAt instead, and those nobody knows a time for (already there when the hub first saw
   * the message) are in neither. Keyed by identity, so a reaction shown before the network confirms it needs no entry.
   */
  at?: Record<string, number>;
  /** When the hub first heard of the reaction, where the network gives no time (Discord): it was made no later. */
  seenAt?: Record<string, number>;
  emoji?: CustomEmojiView;
  colors?: string[];
}

/** One reaction taken back, for its emoji's list of who reacted (MessageReactorsView). */
export interface ReactionTakenBack {
  identityId: HubId;
  /** When it was taken back. */
  at: number;
  /** `at` is when the hub heard, not the network's own time. */
  seen?: true;
  /** When it had been added, where known. */
  added?: number;
  addedSeen?: true;
  /** A moderator took it off. */
  cleared?: true;
}

/** GET /api/messages/:id/reactors?key&style: who reacted with one emoji, when, and who took theirs back. */
export interface MessageReactorsView {
  count: number;
  identityIds: HubId[];
  at?: Record<string, number>;
  seenAt?: Record<string, number>;
  /** Taken back, oldest first, while Message history keeps reactions taken back (docs/history.md). Never your own. */
  takenBack: ReactionTakenBack[];
  identities: IdentityView[];
}

/** What one of your accounts can react with in a conversation. */
export interface ReactionContextView {
  accountId: HubId | null;
  canReact: boolean;
  reason?: string;
  existingOnly?: boolean;
  custom: { id: string; name: string; icon: string | null; emoji: CustomEmojiView[] }[];
  super?: { available: boolean; reason?: string };
  /** What this account may do to others' messages here (moderation.ts). */
  moderation?: MessageModeration;
}

/** How often you have reacted with something: the quick row and "frequently used". */
export interface ReactionUsage {
  key: string;
  network: Network;
  count: number;
  emoji?: CustomEmojiView;
}

export interface SystemRefs {
  replyToId?: HubId;
  threadId?: HubId;
  eventId?: string;
}

export interface MessageView {
  /** When backups supplied copies, only these accounts can link to or from this message in a notice. */
  systemObservers?: HubId[];
  /** Per-observer references. An empty list explicitly disables the shared legacy shortcuts. */
  systemRefs?: (SystemRefs & { account: HubId })[];
  /** Accounts with nearby chat history. Time alone does not attribute a change to this line. */
  nearbyChanges?: HubId[];
  /** Observations disabled by a conflicting replay, scoped to the observer. */
  systemConflicts?: HubId[];
  /** An account's view of the same system message can differ from another's. */
  system?: { account: HubId; event: import('../system.ts').SystemFact<HubId>; partial?: true }[];
  id: HubId;
  conversationId: HubId;
  network: Network;
  nativeId: NativeId;
  authorId: HubId | null;
  ts: number;
  /** Order of first live delivery in this conversation, absent on backfill and older copies. */
  liveSeq?: number;
  editedTs: number | null;
  kind: MessageKind;
  body: string;
  replyToId: HubId | null;
  threadId: HubId | null;
  mentionsSelf: boolean;
  /**
   * Gone on the network. When the hub kept it (docs/history.md) `body` and the attachments are still here, and
   * `gone` says how: deleted, or its disappearing timer ran out; else the body is empty.
   */
  deleted: boolean;
  gone?: { how: 'deleted' | 'disappeared'; at: number; kept: boolean };
  /** Earlier versions the hub kept: GET /api/messages/:id/history. */
  edits?: number;
  /** The version before this one, when the hub kept it: the chat marks the words the last edit put in (docs/history.md "A message's history"). */
  prevBody?: string;
  /** Up to the last four bodies replaced by edits, oldest first (when `edits > 1`): the chat marks earlier edits beside the last one (docs/history.md "A message's history"). */
  prevBodies?: string[];
  /** When it was last moved to the conversation it is in now (ms epoch): a Zulip message moved to another topic (extra.ts movedAt). */
  movedAt?: number;
  /** An event host's announcement to every guest (extra.ts blast; docs/events.md "Conversations"). */
  blast?: true;
  /** Native event for a host announcement or service message, on event networks only. */
  eventId?: string;
  /** Other things that happened to it the hub kept: reactions taken back, pins (docs/history.md). Reaction times are on `reactions`. */
  events?: number;
  /** Pinned, as the last pin or unpin the hub saw says. */
  pinned?: boolean;
  /** Latest observed state is an unpin. An absent flag alone says nothing about a network pin list. */
  unpinnedAt?: number;
  /** Your own messages: how many people it reached, read and played, and the latest of those. */
  receipts?: { delivered: number; read: number; played: number; latest: { identityId: HubId; state: ReceiptState; at: number } };
  /** Something is wrong with this message's encryption, e.g. it came in the clear in an encrypted room. */
  encryptionWarning?: string;
  attachments: AttachmentView[];
  embeds: EmbedView[];
  reactions: ReactionView[];
  seenVia: HubId[];
  triage: TriageView | null;
  /** Your mark on whether it needs a reply, when there is one. */
  replyMark?: ReplyMark;
  /** This message forwards another: body and attachments are what was forwarded. */
  forward?: ForwardView;
  /** Controls, marks and the rest of rich.ts, when it has any (docs/rich-messages.md). */
  rich?: RichView;
  /** What the message quotes, as the message itself carries it (extra.ts QuoteFact). Shown when replyToId is not stored. */
  quote?: QuoteView;
  /** Contact cards shared in it. */
  contacts?: ContactCardView[];
  /** A reply (or reaction) to a story. */
  storyReply?: StoryReplyView;
  /** Sent as a text message (SMS or MMS), not over the network: from a Signal backup (extra.ts MessageExtra.sms). */
  sms?: 'sms' | 'mms';
  /** Your own message sent outside dither-chat (from the platform's own app, after origin tracking started). */
  sentFrom?: 'platform';
  /** Your message did not reach these people (it reached the others). */
  failed?: SendFailureView[];
  /** Files it had that the account could not download. */
  missingAttachments?: MissingAttachmentFact[];
  /** A disappearing message: its timer in seconds, from when it is read (your own: from when it is sent). */
  disappears?: number;
  /** A poll, with its votes as the hub has them (poll.ts). */
  poll?: PollView;
  /**
   * A feed conversation's message (variant 'feed', docs/feed.md): what they did, as the adapter's `extra.feed` said,
   * with each post's `author` a hub identity id and its pictures the hub's signed media paths.
   */
  feed?: FeedItem<HubId>;
  /** A mail message, drawn in a chat (docs/mail.md "Mail as chats"). */
  mail?: MessageMailView;
  /**
   * A logged post's message (variant 'posts', docs/feed.md "Threads"): the post as the network last showed it, with
   * each `author` a hub identity id and its pictures signed media paths.
   */
  post?: PostFact<HubId>;
  /**
   * Posts sent in the message (`extra.shared`, docs/rich-messages.md "Shared posts"): hub ids and signed pictures, drawn
   * under its words as the feed's cards are, each opening its thread.
   */
  shared?: PostFact<HubId>[];
}

/** A forward, shown as a card with where it came from. */
export interface ForwardView {
  /** The original, when this hub has it. */
  messageId: HubId | null;
  conversationId: HubId | null;
  authorId: HubId | null;
  /** Who wrote the original, in words, when no identity is known. */
  authorName: string | null;
  network: Network | null;
  /** Where the original was: "#general · Some server". */
  source: string | null;
  ts: number | null;
  /** The forwarded text, when the message's own body also carries a note and a line saying where it came from. */
  text?: string;
  /** What was written with it, when the network carried both as one message (a forward this hub sent across networks). */
  note?: string;
  /** How it went out, for forwards this hub sent: the network's own forward, the content again, or into another network. */
  sentAs?: ForwardMode;
}

export type ForwardMode = 'native' | 'resend' | 'cross';

/** POST /api/messages/:id/forward */
export interface ForwardRequest {
  targets: { conversationId: HubId; accountId?: HubId }[];
  note?: string;
}

export interface ForwardResult {
  conversationId: HubId;
  ok: boolean;
  mode?: ForwardMode;
  accountId?: HubId;
  error?: string;
  /** Attachments that could not go along (too large for the destination, or gone). */
  skipped?: string[];
}

export interface SearchHit {
  message: MessageView;
  /** The matching text, with matches between \u0001 and \u0002. Plain text otherwise, not HTML. */
  snippet: string;
  /** With &context=n: the messages just before and after it in its conversation, oldest first. */
  before?: MessageView[];
  after?: MessageView[];
  /** A top match's reason in a few words ("DM · you talk often"), from what ranked it (docs/search.md, "Ranking"). */
  why?: string;
}

/** Someone found by a name, a handle, a name they had before, your nickname or note, their status or bio. */
export interface PersonHit {
  /** The identity that matched best. */
  id: HubId;
  /** What matched when the name shown does not, e.g. a handle, "was Sam", a piece of their bio. Matches between \u0001 and \u0002. */
  match: string | null;
}

export interface SearchPage {
  hits: SearchHit[];
  /** Identities for rendering, including people matched by name. */
  identities: IdentityView[];
  /** People matching the words, best first, one identity per person. */
  people: PersonHit[];
  /** Pass as &cursor= for the next page; null at the end. */
  next: string | null;
  mode: 'fulltext' | 'substring' | 'filters';
  /** Nothing matched as typed, so these hits are for this query instead, a misspelt word corrected. Page with it. */
  corrected?: string;
  /**
   * With no sort: the best few matches, ranked by how well, how lately and how close to you (docs/search.md,
   * "Ranking"), shown above the newest. First page only; they also appear in `hits` where they fall.
   */
  top?: SearchHit[];
  /** Best match scored a bounded selection. Date order still reaches every local match. */
  limited?: boolean;
}

/** A message with what surrounds it, for jumping to it. */
export interface MessageContext extends MessagePage {
  hasNewer: boolean;
}

export interface MessagePage {
  /** Chat journal position at the read. Orders shared quotes without advancing the inbox. */
  seq?: number;
  /** Targets outside the page, and IDs with no remaining message row. */
  quoted?: MessageView[];
  removedQuotes?: HubId[];
  /** Original ID to observers that can no longer use it for a notice. Other previews stay valid. */
  hiddenNoticeQuotes?: Record<HubId, HubId[]>;
  messages: MessageView[];
  identities: IdentityView[];
  hasMore: boolean;
  /** A person's chat: what they wrote in threads with others in this page's range (mail.ts ElsewhereView). */
  elsewhere?: ElsewhereView[];
}

export interface InboxItem {
  message: MessageView;
  conversationId: HubId;
}

/** The chat inbox reserves space for each group independently. Push and quiet share the newest slots. */
export const INBOX_LIMITS = { notified: 150, digest: 300, drop: 40 } as const;
export const INBOX_DAYS = 7;
export const BELOW_DAYS = 2;

export function inboxGroup(d: TriageView['decision'] | null | undefined): keyof typeof INBOX_LIMITS | null {
  if (!d || d === 'silent') return null;
  return d === 'push' || d === 'quiet' ? 'notified' : d;
}

export interface InboxPage {
  items: InboxItem[];
  identities: IdentityView[];
}

/** Same identity dependencies for pages, individual events in a batch, and saved timelines. */
export function addSystemIdentities(ids: Set<string>, m: MessageView): void {
  for (const observation of m.system ?? []) for (const part of observation.event.items) {
    if (part.actor) ids.add(part.actor);
    if (part.kind === 'safety') ids.add(part.peer);
    if (part.kind === 'contact') ids.add(part.person);
    if (part.kind === 'membership' && Array.isArray(part.subjects)) for (const who of part.subjects) ids.add(who);
  }
}

export function noticeAccounts(m: MessageView): HubId[] {
  return m.systemObservers ?? m.seenVia;
}

// Old hubs did not record who supplied a shortcut. Only a sole observer is unambiguous.
export function noticeRefs(m: MessageView, account: HubId): SystemRefs {
  if (!noticeAccounts(m).includes(account)) return {};
  if (m.systemRefs) return m.systemRefs.find(r => r.account === account) ?? {};
  if (m.seenVia.length !== 1 || m.seenVia[0] !== account || m.systemConflicts?.length) return {};
  return { replyToId: m.replyToId ?? undefined, threadId: m.threadId ?? undefined, eventId: m.eventId };
}

// A pin or poll may identify its original by a reply, an explicit target or both.
export function noticeOriginal(message: HubId | undefined, replyToId: HubId | undefined) {
  if (message && replyToId && message !== replyToId) return;
  return message ?? replyToId;
}

// Ordinary replies use the unified inbox. Notice-only targets require a matching observer.
export type OriginalSources = Map<HubId, Set<HubId> | null>;

export function addOriginal(refs: OriginalSources, id: HubId, account?: HubId) {
  if (!account) refs.set(id, null);
  else if (!refs.has(id)) refs.set(id, new Set([account]));
  else refs.get(id)?.add(account);
}

export function originalSources(messages: MessageView[], skip?: (m: MessageView) => boolean): OriginalSources {
  const refs: OriginalSources = new Map();
  for (const m of messages) {
    if (skip?.(m)) continue;
    if (m.kind !== 'system') {
      if (m.replyToId) addOriginal(refs, m.replyToId);
      continue;
    }
    if (m.deleted) continue;
    for (const account of noticeAccounts(m)) {
      if (m.systemConflicts?.includes(account)) continue;
      const { replyToId } = noticeRefs(m, account);
      const items = m.system?.find(o => o.account === account)?.event.items ?? [];
      let independent = true;
      for (const item of items) {
        if (item.kind !== 'pin' && item.kind !== 'pollEnded') continue;
        independent = false;
        const original = noticeOriginal(item.message, replyToId);
        if (original) addOriginal(refs, original, account);
      }
      if (independent && replyToId) addOriginal(refs, replyToId, account);
    }
  }
  return refs;
}
