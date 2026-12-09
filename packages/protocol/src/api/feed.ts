/**
 * Hub <-> client API: posts, events, feeds, publishing, and drafts.
 */

import type { HubId } from '../brands.ts';
import type { PostPollDraft } from '../compose.ts';
import type { EventRsvp, HomeFeed, HomeReason, PostFact, ReplyGate } from '../feed.ts';
import type { MixOrder } from '../mix.ts';
import type { Network } from '../ontology.ts';
import type { IdentityView } from './accounts.ts';

/**
 * A post you follow (docs/feed.md "Following a post"): its replies found from then on come to a conversation of their
 * own (variant 'follow'), and the hub reads the thread again now and then for them. PUT and DELETE
 * /api/posts/:network/:post/follow answer with it; GET adds `fresh`.
 */
export interface PostFollow {
  /** The followed post's conversation. It stays when checks stop. */
  conversationId: HubId;
  /** The account that follows it: the one whose reads find the replies. */
  accountId: HubId;
  /** ms epoch: followed (again). */
  since: number;
  /** ms epoch: checks stopped, or null while they go on. */
  stopped: number | null;
  /** Why they stopped: unfollowed, or no new reply in a week. */
  why?: 'unfollowed' | 'quiet';
  /** ms epoch: the next check, while they go on (it waits for the account's reading pace and its being online). */
  next: number | null;
  /** ms epoch: the hub last read the thread for replies. */
  checked: number | null;
  /** ms epoch: the last time a check found a new reply (or `since`). */
  lastNew: number;
  /** GET only: the replies found since the conversation was last read (post ids), for the thread to mark them new. */
  fresh?: string[];
}

/**
 * A post with the hub message it was logged as (docs/feed.md "Threads"). An event's (docs/events.md) `event.hosts` and
 * `event.guests` are hub identity ids, the guests the people you know first; on a card the guests are only the first
 * few (EVENT_CARD_GUESTS), `guestsMore` saying how many more the site showed.
 */
export type PostView = PostFact<HubId> & { messageId: HubId | null; eventView?: EventPostView };

/** What the hub adds to an event post (docs/events.md "The event card"). */
export interface EventPostView {
  /** Hosts and guests who belong to someone you have a direct chat or a group with (not an event's own chat). */
  known: HubId[];
  /** Guests the site showed beyond those in `event.guests` here (a card's trimmed row). */
  guestsMore: number;
  /** The event's conversation on the hub, when it holds one (event.conversation). */
  conversationId: HubId | null;
  /** Your account it came through, which an RSVP is sent as. */
  accountId: HubId | null;
}

/** Guests a card names; the event's page names all the site showed. */
export const EVENT_CARD_GUESTS = 12;

/**
 * GET /api/events/:network/:event: one event as the hub holds it (logged from a timeline), every guest the site showed,
 * hosts and guests as identities. POST /api/events/:network/:event/rsvp { account, status, note? } sends an RSVP
 * (EventRsvpArgs) as that account and answers this again.
 */
export interface EventPageView {
  network: Network;
  event: string;
  post: PostView;
  identities: IdentityView[];
  /** The account can send an RSVP from here (connected, an event site's account). */
  canRsvp: boolean;
}

/** An event someone was seen at (docs/events.md "People"), for their profile's Events. */
export interface PersonEventView {
  network: Network;
  event: string;
  identityId: HubId;
  /** 'host': they host it; 'guest': on the guest list the site showed; 'self': you, by your own RSVP. */
  role: 'host' | 'guest';
  /** Their RSVP when the site said it (yours, always). */
  rsvp: EventRsvp | null;
  title: string | null;
  start: number | null;
  timeZone?: string;
  url: string | null;
  place: string | null;
  /** The event post's message, which opens it. */
  messageId: HubId | null;
  /** First and last seen there. */
  firstAt: number;
  seenAt: number;
}

/**
 * GET /api/posts/:network/:post/thread: a post's thread (PostThread in hub ids), each post logged as a message as it
 * is read. `stored`: the network was not asked (no account could, or it failed), so this is what the hub logged.
 */
export interface PostThreadView {
  network: Network;
  /** The post's id on its network. */
  post: string;
  focal: PostView | null;
  ancestors: PostView[];
  replies: PostView[][];
  more: string | null;
  /**
   * Posts the hub logged under it before, at any depth (to 10) and through any account, that `replies` does not hold:
   * the branches opened earlier, so the comment tree keeps them (docs/feed.md "Threads").
   */
  logged?: PostView[];
  /** The conversation the posts were logged in (variant 'posts'), when there is one. */
  conversationId: HubId | null;
  /** The post followed (docs/feed.md "Following a post"), or null; absent from a page of more replies. */
  follow?: PostFollow | null;
  stored?: string;
  /** Everyone the posts name, for rendering. */
  identities: IdentityView[];
}

/** Someone who liked or reposted a post, and why they are where they are in the list (GET /api/posts/:network/:id/reactors). */
export interface ReactorView {
  identityId: HubId;
  /** 0 to 1: how much they are likely to matter to you (docs/feed.md "Who reacted"). The list is sorted by it. */
  score: number;
  /** What put them there, in words: "You talk often", "Follows you", "12K followers", "Liked 4 of your posts". */
  why: string[];
  followers?: number;
  followsYou?: boolean;
  following?: boolean;
  /** When they did it, where known (from your notifications). */
  ts?: number;
}

export interface ReactorsView {
  network: Network;
  post: string;
  kind: 'like' | 'repost';
  people: ReactorView[];
  /** More from the network with this cursor. */
  more: string | null;
  /** 'network': asked (X ranks them too); 'notifications': the people your notifications named, when it could not be asked. */
  from: 'network' | 'notifications';
  /** Why the list is what it is, when it is not the network's whole list. */
  note?: string;
  identities: IdentityView[];
}

// ------------------------------------------------------------------ the Feed page (docs/feed.md "The Feed page")

/** An account the Feed page lists: what it can read and post (GET /api/feed/sources). */
export interface FeedAccountView {
  accountId: HubId;
  network: Network;
  label: string;
  /** The account's own identity (its picture, name and handle). */
  identityId: HubId | null;
  online: boolean;
  /** Its home timelines can be read (capability 'home'). */
  home: boolean;
  /** It can post (capability 'publish'), with pictures ('postMedia'), and delete its posts ('unpublish'). */
  publish: boolean;
  media: boolean;
  unpublish: boolean;
  /** It can put a poll on a post it writes (capability 'postPoll'). */
  poll: boolean;
  /** Its notifications conversation (variant 'feed'), the Activity source's, when it has one. */
  feedConvId: HubId | null;
}

export interface FeedSourcesView {
  accounts: FeedAccountView[];
  /** Your feeds, Following and Discover first, then the ones you made. */
  mixes: FeedMixView[];
  /** Drafts and scheduled posts waiting (the Drafts source's count). */
  drafts: number;
}

/**
 * A feed of yours (docs/feed.md "Feeds", mix.ts): home timelines from any of your accounts in one list, each with its
 * share, put in an order you can swap. PUT /api/feed/mixes/<id> with any of name, order and sources saves it (a new id
 * makes one); DELETE removes one you made, or puts Following or Discover back as they were.
 */
export interface FeedMixView {
  id: string;
  name: string;
  order: MixOrder;
  /** Every timeline it could take, each with its share: a step of SHARE_WEIGHTS, 0 left out. */
  sources: { accountId: HubId; feed: HomeFeed; share: number }[];
  /** You made it; Following and Discover are always there. */
  custom: boolean;
}

/**
 * Which posts a Feed source shows: a feed's id (`following`, `discover`, or one you made); `<accountId>:following`
 * or `<accountId>:foryou` one account's own timeline in its network's order; `mine` what you posted, from every
 * account, your cross-posts as one, or `<accountId>:mine` one account's.
 */
export type FeedSource = string;

/** One post in a Feed source, as its card shows it. */
export interface FeedEntryView {
  /** `<network>:<id of the post shown>`: the same post through two accounts is one entry. */
  key: string;
  network: Network;
  /** The post as the timeline gave it (a repost is the reposter's, with `repostOf`). */
  post: PostView;
  /** A conversation shown with it, the posts above it, oldest first. */
  above?: PostView[];
  /** Why it is there, beyond following its author ("Ann Lee liked"); `who` a hub identity id. */
  reason?: HomeReason<HubId>;
  /** Which of your accounts it came through, and from which of their timelines. */
  seenBy: { accountId: HubId; feed: HomeFeed | 'mine' }[];
  /** Your post made in one press to several accounts: the others (`mine` only), each with its account. */
  copies?: { accountId: HubId; post: PostView }[];
  /** The order key: newer or higher in the timeline is larger. */
  at: number;
}

/**
 * GET /api/feed/entries?source=…[&before=…]: what the hub holds, at once; POST /api/feed/read { source, older? } asks
 * the networks first (a person's own look at their timeline, at the reading pace) and answers the same.
 */
export interface FeedEntriesView {
  source: FeedSource;
  entries: FeedEntryView[];
  /** Older entries the hub holds: ask again with `before` this. Null when it holds no more. */
  before: number | null;
  /** Where the page after this one starts, to ask with once older posts were read (`before` is null then). */
  next: number | null;
  /** The networks have older posts than the hub holds: POST /api/feed/read with `older` brings them. */
  older: boolean;
  /** When the networks were last asked for this source (the oldest of its timelines), or null when never. */
  readAt: number | null;
  /** What could not be read, per account, in words. */
  notes: { accountId: HubId; text: string }[];
  identities: IdentityView[];
}

/** One destination of a post from the Feed page's composer: an account, and its own words when they differ. */
export interface PublishDestination {
  accountId: HubId;
  /** The post's words; with `parts`, the first post of a thread. */
  text: string;
  /** The rest of a thread, each posted as a reply to the one before. */
  parts?: string[];
  /** A title, a place and a content warning for its first post, where its network has them (POST_RULES). */
  title?: string;
  place?: string;
  warning?: string;
}

/** A new post's fields beyond its words, per account (POST_RULES `title`, `place`, `warning`). */
export interface PostFields {
  title?: string;
  place?: string;
  warning?: string;
}

/** POST /api/feed/publish: one press of Post, to several accounts at once. */
export interface PublishRequest {
  /** The composer's id for this press: the same key again is answered with the first results, never posted twice. */
  key: string;
  destinations: PublishDestination[];
  /** Upload ids (/api/uploads) of pictures or a video, posted with the first post on each destination. */
  media?: string[];
  /** Who may reply. Absent: everyone. */
  replies?: ReplyGate;
  /** A poll on the first post of each destination (postpoll.ts postPollProblem): never with `media`. */
  poll?: PostPollDraft;
}

export interface PublishResult {
  accountId: HubId;
  ok: boolean;
  /** The first post, and the rest of the thread, as made. */
  post?: PostView;
  parts?: PostView[];
  /** Why not, in words; `unsure`: no answer came, so it may have posted (look before posting again). */
  error?: string;
  unsure?: boolean;
}

export interface PublishView {
  results: PublishResult[];
}

/** A post written and kept for later (GET/PUT /api/feed/drafts): on the hub, so every device has it. */
export interface DraftView {
  id: string;
  /** The composer's state: the words, and per account words where they differ. */
  text: string;
  accounts: HubId[];
  /** Per account words, when written apart ("Customize per network"). */
  own?: Record<string, string>;
  /** Per account title, place and content warning, where its network has them. */
  fields?: Record<string, PostFields>;
  replies?: ReplyGate;
  /** Post it then (ms epoch); the hub posts it at that time. */
  scheduledAt?: number;
  /** A scheduled post that could not go out, and why. */
  failed?: string;
  updatedAt: number;
}
