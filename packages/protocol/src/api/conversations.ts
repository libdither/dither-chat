/**
 * Hub <-> client API: conversations, spaces, chats, about/settings, requests, folders, and categories.
 */

import type { About, AboutFields, AddWho, GroupRule, PersonRelationship } from '../about.ts';
import type { AddAction, AddCheck, AddPreview, AddRef, RequestAnswer, RequestFact } from '../add.ts';
import type { NativeMute } from '../adapter.ts';
import type { HubId, NativeId } from '../brands.ts';
import type { MentionScope } from '../mentions.ts';
import type { AboutModerationView, MemberMod } from '../moderation.ts';
import type { MessageKind, Network, Shape, SpaceKind, UploadLimits, Variant } from '../ontology.ts';
import type { PictureLayout } from '../pictures.ts';
import type { FrozenPlaceView } from '../servers.ts';
import type { ForumView, ThreadView } from '../threads.ts';
import type { IdentityView } from './accounts.ts';
import type { PostFollow } from './feed.ts';
import type { MessageView } from './messages.ts';
import type { NameSource, PendingLinkView } from './people.ts';

/**
 * One way to reach a chat (docs/chats.md): a conversation and one of your accounts in it. A person reached from two of
 * your accounts in one conversation has two routes there.
 */
export interface ChatRoute {
  conversationId: HubId;
  accountId: HubId;
  network: Network;
  /** Their identity in the conversation (a direct one), null in a group. */
  theirIdentityId: HubId | null;
  /** Your identity on that account. */
  myIdentityId: HubId | null;
  lastTs: number | null;
  unread: number;
  mentions: number;
}

/**
 * A chat as one thing (docs/chats.md): `person:<id>`, every direct conversation with someone, or a conversation id on
 * its own. `route` is where a message goes when the sender does not say: the route you last chose, while it still
 * exists and no message has come on another route since (`at`, when it was chosen), else the one of the latest message.
 */
export interface ChatView {
  id: string;
  kind: 'person' | 'conversation';
  personId: HubId | null;
  conversationId: HubId | null;
  name: string;
  nameSource: NameSource | null;
  routes: ChatRoute[];
  route: { conversationId: HubId; accountId: HubId; why: 'chosen' | 'latest'; at?: number } | null;
}

/** One of your accounts observing a space or conversation, with its read state. */
export interface VantageView {
  accountId: HubId;
  unread: number;
  mentions: number;
  lastReadTs: number | null;
}

export interface SpaceView {
  id: HubId;
  network: Network;
  nativeId: NativeId;
  kind: SpaceKind;
  name: string;
  topic: string | null;
  icon: string | null;
  accountIds: HubId[];
  nativeMute: NativeMute | null;
  /** Present when no account is in this space and its stored history is kept frozen (read-only). */
  frozen?: FrozenPlaceView;
  /** Space-level upload limit reported by the adapter (e.g. Discord server boost tier). */
  uploadLimits?: UploadLimits;
}

export interface SpaceEdgeView {
  parentId: HubId;
  childKind: 'space' | 'conversation';
  childId: HubId;
  position: string | null;
}

export interface MessagePreview {
  id: HubId;
  authorId: HubId | null;
  ts: number;
  kind: MessageKind;
  text: string;
}

/**
 * A copy of the message a push is about, and where its conversation stands, for the device to show before it reaches
 * the hub (docs/notifications.md, "A copy in the push"). Only what fits beside the notification under a push's 4 KB:
 * `message` has no embeds or reactions, its attachments only when they fit, and its body is cut when it is long; `cut`
 * says it is not whole (attachments or the body's end left out). `lastMessage.text` is empty when it would repeat
 * `message.body`: the device fills it in. The hub's own data replaces it once the device has it.
 */
export interface PushArrived {
  message: MessageView;
  /** Immediately preceding text messages, oldest first, only when the whole target fits. */
  before?: MessageView[];
  cut?: true;
  lastMessage: MessagePreview | null;
  lastMessageAt: number | null;
  vantages: VantageView[];
}

export interface ConversationView {
  id: HubId;
  network: Network;
  nativeId: NativeId;
  shape: Shape;
  variant: Variant;
  name: string | null;
  topic: string | null;
  avatar: string | null;
  encrypted: boolean;
  archived: boolean;
  parentId: HubId | null;
  /** Spaces that directly contain this conversation (usually one; Matrix can give several). */
  spaceIds: HubId[];
  participantIds: HubId[];
  /** direct: the person on the other end. */
  peerPersonId: HubId | null;
  vantages: VantageView[];
  lastMessage: MessagePreview | null;
  lastMessageAt: number | null;
  nativeMute: NativeMute | null;
  /** direct: a friend request between one of your accounts here and the other person, waiting on one side (docs/add.md). */
  pending?: PendingLinkView;
  /** A thread's following, tags and first message (threads.ts). */
  thread?: ThreadView;
  /** A forum or media channel's tags and default order (threads.ts). */
  forum?: ForumView;
  /** A followed post's conversation (variant 'follow'): whether the hub still checks it for replies. */
  follow?: PostFollow;
  /** Present when no account is in this conversation and its stored history is kept frozen (read-only). */
  frozen?: FrozenPlaceView;
}

/**
 * A conversation's or space's About as the web app gets it (about.ts, docs/group-settings.md): the adapter's answer
 * in hub ids, from the account that asked. When no account could ask, the last answer the hub kept, with `stale`.
 */
export interface AboutView extends Omit<About, 'members' | 'pinned' | 'fields' | 'moderation'> {
  target: { kind: 'conversation' | 'space'; id: HubId };
  network: Network;
  /** The account whose view this is. null: none could ask, and nothing was kept. */
  accountId: HubId | null;
  fetchedAt: number;
  /** Why this is not fresh: the account is offline, or its adapter cannot read settings. */
  stale?: string;
  /** Some settings can be changed through this account. */
  canConfigure: boolean;
  fields: AboutFields;
  members?: {
    list: { identityId: HubId; role?: string; rank?: number; color?: string; label?: { text?: string; emoji?: string }; mod?: MemberMod }[];
    total?: number;
    complete: boolean;
  };
  /** About.moderation with hub identity ids for the banned and those asking to join. */
  moderation?: AboutModerationView;
  /** The members' identities, since strangers in a big place are not in the bootstrap. */
  identities: IdentityView[];
  /** A space's members your accounts have seen, with the adversarial `members` setting on. */
  coverage?: MemberCoverageView;
  pinned?: {
    /** When the list was read, if earlier than the profile itself. Defaults to fetchedAt. */
    observedAt?: number;
    /** Pinned messages the hub has, newest pin first. */
    messages: MessageView[];
    /** Reported pins with no visible original for this account. */
    missing: number;
    canEdit: boolean;
    reason?: string;
  };
}

/** GET /api/conversations/:id/members/candidates: whom this account could add here, people it talked with first. */
export interface MemberCandidatesView {
  accountId: HubId;
  /** Whom the network lets it add, from its last About. */
  who: AddWho;
  mode: 'add' | 'invite';
  room?: number;
  candidates: {
    identityId: HubId;
    /** On this account's list: friend, contact. */
    relationship?: PersonRelationship;
    /** When this account last had a message with them in a direct conversation. */
    lastTalked?: number;
  }[];
  identities: IdentityView[];
}

/** POST /api/conversations/:id/members { identities, accountId? }: who is in now, who was invited, who was refused and why. */
export interface AddMembersView {
  accountId: HubId;
  added: HubId[];
  invited: HubId[];
  failed: { identityId: HubId; reason: string }[];
  /** The About as it now stands, when the network said. */
  about: AboutView | null;
}

/** GET /api/groups/candidates (`?account=` for one): each connected account that can make a group, and whom it could put in one. */
export interface GroupCandidatesView {
  accounts: {
    accountId: HubId;
    network: Network;
    rule: GroupRule;
    /** People it talked with lately first, as for adding people. */
    candidates: { identityId: HubId; relationship?: PersonRelationship; lastTalked?: number }[];
  }[];
  /** Your other connected chat accounts, and why each cannot (WhatsApp's line, not built yet). Offline accounts are left out. */
  unable: { accountId: HubId; network: Network; reason: string }[];
  identities: IdentityView[];
}

/** POST /api/groups { accountId, name?, identities }: the group as made, who is in, who was invited, who was refused and why. */
export interface CreateGroupView {
  accountId: HubId;
  conversation: ConversationView;
  added: HubId[];
  invited: HubId[];
  failed: { identityId: HubId; reason: string }[];
  notes: string[];
}

/**
 * How much of a space's member list the hub has seen (passively: only what your accounts' clients loaded anyway).
 * Never everyone: Discord lists a big server's online members at most, and the client loads only what is in view.
 */
export interface MemberCoverageView {
  /** Members seen, ever, by any of your accounts. */
  seen: number;
  /** The network's member count and online count, as last reported. */
  total?: number;
  online?: number;
  /** seen / total, at most 1, when total is known. */
  fraction?: number;
  /** ms epoch: when someone here was last seen, and when the network last gave its counts. */
  lastSeenAt?: number;
  reportedAt?: number;
}

/** What a folder holds. A `folder` item is a folder inside it: one level only, so a folder that holds folders sits at the top. */
export type FolderItemKind = 'space' | 'conversation' | 'person' | 'folder';
export interface FolderView {
  id: HubId;
  name: string;
  icon: string | null;
  color: string | null;
  items: { kind: FolderItemKind; id: HubId }[];
}

/** Where a place sits in your sidebar. Hub-only: networks never see it. */
export type PlaceKind = 'folder' | 'space' | 'conversation';
export interface PlacePrefView {
  kind: PlaceKind;
  id: HubId;
  /** Manual order; null follows activity. */
  position: number | null;
  pinned: boolean;
  /** Out of the sidebar and lists. Notifications are a separate setting and do not change. */
  hidden: boolean;
  /** Folders: shown expanded in the sidebar. */
  open: boolean;
  /** Conversations: has its own sidebar entry, as communities do by default. */
  railed: boolean;
  /** Whom the @ picker offers here (docs/mentions.md). Absent: as the place it is in says, else the default. */
  mentionScope?: MentionScope;
  /** The @ picker's friends and everyone only on this chat's network. Absent: inherited, else false. */
  mentionSameNetwork?: boolean;
  /** How pictures are shown here (docs/pictures.md). Absent: as the place it is in says, else the global setting. */
  pictures?: PictureLayout;
}
/** The fields present change; null takes a mention or pictures setting away, so the place inherits it again. */
export type PlacePrefPatch = { kind: PlaceKind; id: HubId } & Partial<Omit<PlacePrefView, 'kind' | 'id' | 'mentionScope' | 'mentionSameNetwork' | 'pictures'>> & {
  mentionScope?: MentionScope | null;
  mentionSameNetwork?: boolean | null;
  pictures?: PictureLayout | null;
};

/** A category is a yes/no question asked of each place (hub categorize.ts). */
export interface CategoryView {
  id: HubId;
  name: string;
  question: string;
  /** Used when no model is running. Empty means words from the name and question. */
  keywords: string[];
  color: string | null;
  /** A place belongs when P(yes) is at least this; null is the provider's default (categoryThreshold). */
  threshold?: number | null;
}

/**
 * Where a category starts matching when you have not moved its slider. Keyword scores are coarse (0.8 for a name hit);
 * the reranker's P(yes) is uncalibrated and low (a Rust server scores about 0.5 for "programming"), so it starts lower.
 */
export const categoryThreshold = (c: Pick<CategoryView, 'threshold'> | undefined, provider: string | null | undefined): number =>
  c?.threshold ?? (provider?.startsWith('jev') ? 0.12 : 0.5);

/** Every place's P(yes) for a question asked once (POST /api/categories/probe), not saved. */
export interface CategoryProbe {
  provider: string;
  question: string;
  scores: { kind: 'space' | 'conversation'; id: HubId; p: number }[];
}

export interface PlaceCategoryView {
  categoryId: HubId;
  kind: 'space' | 'conversation';
  id: HubId;
  /** P(yes) from the provider; null if you decided before any score existed. */
  p: number | null;
  provider: string | null;
  /** Your decision, which always beats the score. */
  override: boolean | null;
}

export interface PlaceStats {
  /** Conversation id -> messages stored in the last 7 days. */
  week: Record<string, number>;
  /** Conversation id -> when you last posted. */
  mine: Record<string, number>;
}

/** POST /api/directs: a direct conversation, opened or found. */
export interface OpenedDirect {
  conversation: ConversationView | null;
  existed: boolean;
  /** Nothing exists on the network until the first message (Signal). */
  startsAtFirstSend: boolean;
}

/** POST /api/add/resolve: what a reading is, as one account sees it (add.ts, docs/add.md). Ids are hub ids. */
export interface AddPreviewView {
  accountId: HubId;
  ref: AddRef;
  what: AddPreview['what'];
  name: string;
  /** The network will not say more without acting: a missing count or id is not "not found". */
  partial?: true;
  nativeId: NativeId | null;
  /** A person: their identity's id. */
  identityId: HubId | null;
  /** The hub's media URL, as other views carry one. */
  avatar: string | null;
  description: string | null;
  members: number | null;
  online: number | null;
  /** Already in it: hub space and conversation ids. */
  joined: { space?: HubId; conversation?: HubId } | null;
  relationship: PersonRelationship | null;
  /** What this account can do now, best first: the network's list, less what this account cannot do yet. */
  actions: AddAction[];
  expires: number | null;
  /** Who made the invite: an identity id (its view is in `identities`). */
  inviter: HubId | null;
  notes: string[];
  identities: IdentityView[];
}

/** POST /api/add and POST /api/requests/:id: what was done. Ids are hub ids. */
export interface AddResultView {
  accountId: HubId;
  /** The conversation to open, when the network made or found one. */
  conversation: ConversationView | null;
  spaceId: HubId | null;
  identityId: HubId | null;
  relationship: PersonRelationship | null;
  /** Asked; waiting on the other side. */
  pending: boolean;
  /** The network wants a check first, in the account's live view. Nothing was done. */
  check: AddCheck | null;
  /** The network wants you to confirm first: its words. Nothing was done; send it again with confirm: true. */
  confirm: string | null;
  notes: string[];
  /** Where that check is done: this hub carries the account's live view, and/or its page on dither-accounts. */
  liveView: boolean;
  managerUrl: string | null;
}

/** How a closed request ended: answered here (`accepted`, `declined`, `blocked`) or no longer open on the network (`gone`). */
export const REQUEST_RESOLUTIONS = ['accepted', 'declined', 'blocked', 'gone'] as const;
export type RequestResolution = (typeof REQUEST_RESOLUTIONS)[number];

/** A request waiting on you (GET /api/requests, bootstrap `requests`, `requests` event) or in history (GET /api/requests/history). */
export interface RequestView {
  /** `req_`, per account. */
  id: HubId;
  accountId: HubId;
  network: Network;
  nativeId: NativeId;
  kind: RequestFact['kind'];
  /** Who asked: an identity id. */
  from: HubId | null;
  /** id: the hub's space or conversation, when it holds it. */
  target: { kind: 'space' | 'conversation'; id: HubId | null; name: string | null; members: number | null } | null;
  ts: number;
  answers: RequestAnswer[];
  /** The network flagged it, in its words: possible spam, or someone you share nothing with. */
  warning: string | null;
  /** The network filed it as spam: it never notifies, and sits quiet. */
  spam?: boolean;
  /** Someone else answers it (a room's moderators): shown muted, never counted or notified. */
  forOthers?: boolean;
  /** Other people who can also answer this request (identity ids), when the network says (`[]` when only you). */
  otherApprovers?: HubId[];
  /** Total other approvers when `otherApprovers` is capped (`> otherApprovers.length`). */
  otherApproverCount?: number;
  /** How a closed request ended; absent while still waiting. */
  resolution?: RequestResolution;
  /** When a closed request ended (epoch ms); absent while still waiting. */
  resolvedAt?: number;
  /** Saved message snippet for a message request (stays readable in history even if the chat is gone). */
  preview?: string;
}

/** GET /api/requests/history: paginated request feed (open and resolved), newest first within the page, plus referenced identities. */
export interface RequestHistoryView {
  requests: RequestView[];
  identities: IdentityView[];
  /** Pass as `?before=` to load older requests; null when at the beginning. */
  nextBefore: number | null;
  /** Most recent activity timestamp across all stored requests (open or closed), for ranking the inbox row. */
  lastAt: number | null;
  /** Total stored requests (open + closed). */
  total: number;
}
