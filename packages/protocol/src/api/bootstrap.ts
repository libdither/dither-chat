/**
 * Hub <-> client API: bootstrap payload and delta sync (docs/sync.md).
 */

import type { AccountsManagerView } from '../accounts.ts';
import type { HubId } from '../brands.ts';
import type { CalendarLinkView } from '../calendar.ts';
import type { MailBootstrap } from '../mail.ts';
import type { NoticesBoot } from '../notices.ts';
import type { SendRow } from '../sendqueue.ts';
import type { AccountView, IdentityView } from './accounts.ts';
import type { CategoryView, ConversationView, FolderView, PlaceCategoryView, PlacePrefView, RequestView, SpaceEdgeView, SpaceView } from './conversations.ts';
import type { ClientEvent } from './events.ts';
import type { PresenceNowView } from './history.ts';
import type { MessageView, ReactionUsage } from './messages.ts';
import type { PersonView } from './people.ts';
import type { AttentionView, DeviceView, RuleView } from './triage.ts';

export interface Bootstrap {
  selfPersonId: HubId | null;
  accounts: AccountView[];
  persons: PersonView[];
  identities: IdentityView[];
  spaces: SpaceView[];
  /** Every edge; asked for with `?edges=spaces`, only those between spaces, with `conversationEdges` beside. */
  edges: SpaceEdgeView[];
  conversations: ConversationView[];
  /**
   * Asked for with `?edges=spaces`: each conversation's edges to its places, as their positions in the order of its
   * spaceIds, by its index in `conversations`. Absent: `edges` holds them all.
   */
  conversationEdges?: (string | null)[][];
  folders: FolderView[];
  placePrefs: PlacePrefView[];
  categories: CategoryView[];
  placeCategories: PlaceCategoryView[];
  categoryProvider: string;
  /** Set when this hub's chat accounts run in dither-accounts. Absent from older hubs and hubs that run their own. */
  accountsManager?: AccountsManagerView;
  rules: RuleView[];
  /** Absent from hubs that predate per-device rules. */
  devices?: DeviceView[];
  reactionUsage: ReactionUsage[];
  /**
   * The inbox's ranking (docs/inbox.md). Absent from hubs that predate it, and just after a start while the first scores
   * are worked out: then the page keeps what it holds, and the whole list follows as an `attention` event with `replace`.
   */
  attention?: (Omit<AttentionView, 'at'> & { at?: number })[];
  /** A full rescore shares one timestamp. Rows computed at a different time still carry their own. */
  attentionAt?: number;
  now: number;
  /** Where in the hub's change journal this bootstrap stands, so the next reconnect asks only for what changed since (docs/sync.md). */
  sync?: SyncPosition;
  /** Mail (docs/mail.md). Absent from hubs that predate it. */
  mail?: MailBootstrap;
  /** Requests waiting on you (docs/add.md). Absent from hubs that predate them. */
  requests?: RequestView[];
  /** dither-calendar beside the hub (docs/calendar.md). Absent when the hub has none. */
  calendar?: CalendarLinkView;
  /** Notices (docs/notices.md). Absent when the hub has none. */
  notices?: NoticesBoot;
  /** Changes when the hub process starts again, as in a sync answer: a new one may have brought a new web build. */
  boot?: string;
  /** The hub's code (its git commit), as in a sync answer; absent where it cannot tell. */
  build?: string;
  /** Status dots: everyone's presence as last heard (PresenceNowView). Absent from hubs that predate them. */
  presence?: PresenceNowView[];
  /** The send queue, as its `sends` event has it. Absent from hubs that predate it. */
  sends?: { rows: SendRow[]; now: number };
}

// ------------------------------------------------------------------ delta sync (docs/sync.md)

/** Bumped when a journal from an older hub cannot be read the same way: a client from another version starts over. */
export const SYNC_VERSION = 1;

/** Most timelines the hub answers in one sync request. */
export const MAX_SYNC_TIMELINES = 100;

/** A place in the hub's change journal. `epoch` changes when the journal starts over, which makes every older position void. */
export interface SyncPosition {
  v: number;
  epoch: string;
  seq: number;
}

/**
 * The catch-up on the live socket (docs/sync.md "On the socket"): a socket asked for at `/api/live?v=&epoch=&since=`
 * with the subprotocols `[LIVE_PROTOCOL, LIVE_RESUME]` gets, from a hub that can, LIVE_RESUME back and `LiveResume` as
 * its first frame: what `POST /api/sync` would answer for that position without timelines, read as the socket joined,
 * so every frame after it is newer. As text, or gzip'd as a binary frame when it is long. A hub without it takes the
 * first subprotocol offered (Bun does) or none, and sends nothing of the kind: the client asks by POST as before.
 */
export const LIVE_PROTOCOL = 'dither-live';
export const LIVE_RESUME = 'dither-resume';

/** null: the hub could not say (it failed): ask by POST. */
export interface LiveResume {
  resume: SyncResponse | null;
}

/** Sent once on the live socket after its first successful catch-up. No identifiers or absolute times. */
export interface ClientRecovery {
  t: 'recovery';
  reason: 'start' | 'close' | 'restart' | 'network' | 'wake' | 'action' | 'interact' | 'manual' | 'heartbeat';
  via: 'socket' | 'post' | 'bootstrap';
  android: boolean;
  hidden: boolean;
  networkChange: boolean;
  /** Silence before the first signal. The actual moment of a silent loss is unknown. */
  quietMs: number;
  /** Signal to final attempt (including retries), handshake, then open to applied. */
  waitMs: number;
  openMs: number;
  syncMs: number;
  /** Part of syncMs spent applying the answer and releasing queued frames. */
  applyMs: number;
  attempts: number;
  posts: number;
}

export interface SyncTimelineRequest {
  /** `c:<conversation>`, `p:<person>` or `k:<channel>` (a channel's stream), as the client keys its timelines. */
  key: string;
  /** The journal position this copy of the timeline is current to. */
  seq: number;
  /** Distinct targets quoted by held replies but outside this window. */
  quoteIds?: HubId[];
  /** Observers for external notice targets. An empty list means an ordinary reply
   * also uses this target, so keep its preview even if the notice loses access. */
  noticeQuoteAccounts?: Record<HubId, HubId[]>;
  /** The newest and oldest message held. */
  newest: number;
  oldest: number;
  /** Exact edges when several messages have the same time. Older clients send only times. */
  newestId?: HubId;
  oldestId?: HubId;
  /** False for a window around an old message: only changes inside it, nothing newer. */
  newer?: boolean;
  /**
   * A person timeline: the conversations it merged. Another set now (people merged or split) means a fresh page. A
   * channel's stream sends it too; a thread new since does not need one.
   */
  conversationIds?: HubId[];
}

export interface SyncRequest {
  v: number;
  epoch: string;
  /** Everything but messages, changed after this. Absent: only the timelines. */
  since?: number;
  timelines?: SyncTimelineRequest[];
}

export interface SyncTimeline {
  key: string;
  /** New messages after `newest`, and changed ones (edited, deleted, reacted to) inside the held range. */
  messages: MessageView[];
  /** The held copy is past saving (too many new messages, or older than the journal): `messages` is the newest page instead. */
  replace: boolean;
  /** With `replace`: whether there are older messages than the page. */
  hasMore?: boolean;
  conversationIds?: HubId[];
}

export type SyncResponse =
  | { full: true; reason: string }
  | {
      full?: false;
      sync: SyncPosition;
      /** Changes since the hub process started; a new one may have brought a new web build. */
      boot: string;
      /** The hub's code (its git commit), to tell a restart onto a new release from one onto the same; absent where it cannot tell. */
      build?: string;
      /** The same events the live socket sends, current as of `sync.seq`. Empty when only timelines were asked for. */
      events: ClientEvent[];
      selfPersonId?: HubId | null;
      categoryProvider?: string;
      /** As in the bootstrap; null: this hub runs its own accounts. */
      accountsManager?: AccountsManagerView | null;
      reactionUsage?: ReactionUsage[];
      /** Changed inbox candidates, including items below the list. */
      inbox?: MessageView[];
      /** Withdrawn candidates. Their contents need not travel to the device. */
      inboxRemoved?: HubId[];
      /** A large catch-up sends the complete, bounded inbox instead of a patch. */
      inboxReplace?: boolean;
      timelines: SyncTimeline[];
      /** Authors, reactors and mentions in the messages above. */
      identities: IdentityView[];
      /** Targets of new replies and changes to the quotes of held replies. */
      quoted: MessageView[];
      /** Quoted IDs for which no message row remains. */
      removedQuotes?: HubId[];
      /** Existing originals unavailable to the listed notice observers, as on a message page. */
      hiddenNoticeQuotes?: Record<HubId, HubId[]>;
    };
