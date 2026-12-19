/**
 * Hub <-> client API: people, profiles, relationships, activity charts, clocks, and the people graph.
 */

import type { PersonAbout } from '../about.ts';
import type { LinkRelationship } from '../add.ts';
import type { HubId, NativeId } from '../brands.ts';
import type { PostFact } from '../feed.ts';
import type { MailThreadView } from '../mail.ts';
import type { Network } from '../ontology.ts';
import type { IdentityView } from './accounts.ts';
import type { PersonEventView } from './feed.ts';
import type { PresenceView } from './history.ts';
import type { MessageView } from './messages.ts';

export interface PersonView {
  id: HubId;
  name: string;
  avatar: string | null;
  starred: boolean;
  isSelf: boolean;
  identityIds: HubId[];
  /** Where `name` came from (NameSource). */
  nameSource: NameSource;
  /**
   * The account they are shown by, for someone of several: `name` is its name as you see it, `avatar` its picture
   * (else another of theirs). Absent for one account, which is it.
   */
  faceId?: HubId;
  /** You chose `faceId` (PATCH /api/persons/:id `{ face }`, Make Main Account); absent where the hub keeps one or chooses again. */
  facePinned?: true;
  /** The account whose picture they show instead of their face's, when you chose one (PATCH `{ picture }`). */
  pictureIdentityId?: HubId;
  /**
   * The name you chose to show for them instead of their face's (PATCH `{ nameFrom }`): one of their accounts' nickname
   * (yours), display name or handle. `name` is it while that account has it; absent where it follows the face.
   */
  nameFrom?: NameFrom;
  /** Your nickname for them, no account's (PATCH `{ nickname }`): `name` is it, over every account's name. */
  nickname?: string;
}

/** Which of an account's names a person's name is (docs/profile.md, "Which account speaks for them"). */
export type NameField = 'nickname' | 'display' | 'handle';
export interface NameFrom {
  identityId: HubId;
  field: NameField;
}

/**
 * Where a person's name came from, always from their accounts' names as you see them (a nickname you gave an account
 * counts): `network`, their one account's; `merge`, one account's of several. A person has no nickname of their own
 * since 2026-11-11 (docs/chats.md, Names).
 */
export type NameSource = 'network' | 'merge';

/**
 * A friend or follow request between an account and someone, not yet answered. incoming: they asked; the request
 * to answer is `requestId`. Outgoing: the account asked (its list says 'requested'); Cancel removes it.
 */
export interface PendingLinkView {
  accountId: HubId;
  identityId: HubId;
  incoming: boolean;
  requestId: HubId | null;
}

/** One entry of an account's list (capability 'relationships', the hub's person_link). */
export interface PersonLinkView {
  accountId: HubId;
  identityId: HubId;
  personId: HubId | null;
  relationship: LinkRelationship;
  /** ms epoch, when the network said. */
  since: number | null;
  /**
   * They follow this account back, as its last profile of them said (X). With `relationship: 'following'`, you follow
   * each other: People's Friends has them (docs/profile.md "Connections").
   */
  followsYou?: true;
  /**
   * Not from the account's list but from what its last profile of them said (an account with no list, such as X):
   * as of then, not kept up to date. `since` is null; `seenAt` says when the profile said it.
   */
  from?: 'profile';
  /** ms epoch, with `from: 'profile'`. */
  seenAt?: number;
}

/**
 * GET /api/people?relationship=friend&account=acc_…: who is on your accounts' lists, newest first. Follows come from
 * the accounts' lists and also from their kept profiles (`from: 'profile'`), and `friend` includes accounts that
 * follow each other (`relationship: 'following'`, `followsYou`).
 */
export interface PeopleLinksView {
  links: PersonLinkView[];
  identities: IdentityView[];
}

/**
 * People and the places they share (GET /api/graph, docs/people-graph.md): who is in which server or group, as far as
 * the hub knows. Server members come only with the adversarial `members` setting; a profile's mutual servers and a
 * group's participants always. Never message text.
 */
export interface PeopleGraph {
  /** Whether server members are recorded. Without it, a server has only who a profile or a channel's members named. */
  members: boolean;
  /** Your account ids; the `accounts` below are indexes into this. */
  accounts: HubId[];
  people: GraphPerson[];
  places: GraphPlace[];
  /** You, drawn in the middle: your name and picture. */
  me?: { name: string; pic?: string };
  /** Person–place links as flat triples: person index, place index, GRAPH_SOURCE bits. Each pair once. */
  links: number[];
}

export interface GraphPerson {
  /** A person's id, or an identity's when no person holds it (`identity`). */
  id: HubId;
  identity?: true;
  name: string;
  networks: Network[];
  /** Accounts that have a direct chat with them. */
  dm: number[];
  /** Accounts that list them as a friend or a contact. */
  friend?: number[];
  bot?: true;
  /** Their picture (a signed media link), when one of their accounts has one. */
  pic?: string;
}

export interface GraphPlace {
  /** A community space (`space`) or a group conversation (`group`). */
  id: HubId;
  kind: 'space' | 'group';
  name: string | null;
  network: Network;
  /** Accounts that see it. */
  accounts: number[];
  /** The network's member count, when it gave one (members setting on). */
  total?: number;
  /** A server's icon or a group's picture (a signed media link). */
  pic?: string;
}

/**
 * GET /api/graph/activity: how much you have had to do with each person, month by month (closeness.ts), for sizing
 * people by it and replaying it over time. Months are year × 12 + month (0-based), UTC.
 */
export interface GraphActivity {
  from: number;
  to: number;
  /** A graph person's id → flat [month, weight × 10] pairs, months ascending. */
  people: Record<string, number[]>;
  /** A graph person's id → friends you share, as a profile said. */
  mutual: Record<string, number>;
  /**
   * A graph place's id → flat [month, weight × 10] pairs: your own messages there (1 each) and the time you spent in
   * it (1 a minute, since the hub kept track). Absent from an older hub.
   */
  places?: Record<string, number[]>;
  /** Ties between people, neither of them you (closeness.ts, docs/people-graph.md "Ties and circles"). Absent from an older hub. */
  ties?: GraphTies;
}

/** A place in GET /api/graph/time: a server (`space`), group chat (`group`), or per-network direct-chat bucket (`dm`). */
export interface GraphTimePlace {
  id: string;
  kind: 'space' | 'group' | 'dm';
  name: string | null;
  network: Network | '';
  total?: number;
  pic?: string;
}

/** Inline metadata for one person in `GraphTime.people` so the graph view needs no separate `/api/graph` fetch. */
export interface GraphTimePerson {
  id: HubId;
  identity?: true;
  name: string;
  networks: Network[];
  dm: number[];
  pic?: string;
}

/**
 * GET /api/graph/time: shared attention time (in minutes) per pair and per place, you included (attention-time.ts,
 * docs/people-graph.md "Shared attention time"). Four physical minute channels (direct chat sessions, group/thread
 * co-presence split 1/(k-1), explicit replies/reactions/mentions, and voice calls together split 1/(k-1)) across
 * three exponential half-life windows (all time, 1-year half-life, 2-month half-life). Counts and timings only,
 * never message text.
 */
export interface GraphTime {
  /** Graph person ids: `'me'` at index 0, followed by graph person/identity keys matching PeopleGraph.people[i].id. */
  people: string[];
  places: GraphTimePlace[];
  /**
   * Flat pair runs: [a, b, months, abPct, nPlaces, (placeIx, 12 tenths-of-minutes)*].
   * `a < b` index into `people` (0 = you); `abPct` is 0..100 share initiated by `a` toward `b` (for reciprocity);
   * each place block holds 4 channels × 3 windows ([direct, group, response, voice] for all, 1yr, 2mo) in 0.1 min.
   */
  pairs: number[];
  /** Inline metadata for the people in `people`, `me`, and whether server members are recorded. */
  me?: { name: string; pic?: string };
  members?: boolean;
  peopleMeta?: GraphTimePerson[];
  /** Timestamp when the underlying attention-time rollup was produced, for client cache revalidation. */
  at?: number;
}

/**
 * Ties between two people, neither of them you, keyed by graph person id: `ids` lists the people, and the rest index it.
 *  - `links`: runs of [a, b, n, then n pairs of month and weight × 10], months ascending. A month's weight is replies
 *    between them (1 each, either way), reactions to each other's messages (0.3 each), and turns one right after the
 *    other within five minutes in a group chat of 60 people or fewer (0.5 each). Pairs under 2 in all are left out.
 *  - `friends`: flat [a, b] pairs that a fetched profile says are friends (its friends in common with you).
 */
export interface GraphTies {
  ids: string[];
  links: number[];
  friends: number[];
  /**
   * Time in a voice channel together (adversarial voice log only), as `links` is: runs of [a, b, n, then n pairs of
   * month and weight × 10]. A month's weight is 0.1 a minute, split over the others in the channel then (÷ people − 1);
   * stretches together under five minutes and channels of more than 25 are left out. Absent with the log off.
   */
  voice?: number[];
}

/** Why two people are tied, in all (GET /api/persons/:id/close). */
export interface CloseView {
  /** The other side, keyed as the graph keys people (a person id, else an identity id), and one identity of theirs. */
  key: HubId;
  identityId: HubId;
  /** How tied, 0 to 1 (association strength, as the graph's ties). */
  strength: number;
  replies: number;
  reactions: number;
  /** Turns one right after the other in a small group chat or thread. */
  turns: number;
  /** Minutes in a voice channel together. */
  voiceMinutes: number;
  /** Direct @mentions between them in channels or groups. */
  mentions?: number;
  /** Small events (<= 35 guests) both hosted or RSVP'd to. */
  events?: number;
  /** True when both sides interact back and forth (reciprocal replies/reactions/mentions, or shared voice/friends). */
  mutual?: boolean;
  /** A fetched profile says they are friends. */
  friends: boolean;
}

/** A person's time in voice channels, for their profile (GET /api/persons/:id/voice); null with the voice log off. */
export interface PersonVoiceView {
  /** When the log first has them in voice; null if never. */
  since: number | null;
  /** Minutes in voice: this month (UTC), in the past 30 days, and in all the log has. */
  minutes: { month: number; days30: number; total: number };
  /** Their latest stretches in a channel, newest first (up to 20); `to` null while they are still in it. */
  sessions: { conversationId: HubId; from: number; to: number | null }[];
  /** Who they were in a channel with most in the past 90 days, keyed as the graph keys people, most first (up to 8). */
  with: { key: HubId; identityId: HubId; minutes: number }[];
}

/** What the people graph's importance weighs, and how much (docs/people-graph.md "Who matters"). */
export const GRAPH_WEIGHT_KEYS = ['talk', 'places', 'friends', 'listed', 'networks', 'circle'] as const;
export type GraphWeightKey = (typeof GRAPH_WEIGHT_KEYS)[number];

/** Your own tuning of importance, kept by the hub (GET/PUT /api/graph/tuning); null when never tuned. */
export interface GraphTuning {
  /** Each signal's weight, 0 to 3. */
  weights: Record<GraphWeightKey, number>;
  /** Talk fades by e every this many months (3 to 60). */
  fade: number;
  /** How much time in voice together counts toward a tie between two people, 0 to 3; absent: 1. */
  voice?: number;
  /** Set when the weights were fitted to what came next (Fit to me): when, and how well before and after. */
  fitted?: { at: number; before: number; after: number };
}

/** Where a link came from: members seen (adversarial), a profile's mutual servers, a conversation's participants, a thread's authors, the voice log (adversarial). */
export const GRAPH_SOURCE = { members: 1, profile: 2, participant: 4, author: 8, voice: 16 } as const;

/** Everything the hub has stored about someone. It only knows what crossed your accounts. */
/** What one network says about one of a person's identities (docs/profile.md): PersonAbout in hub ids. */
export interface PersonAboutView extends Omit<PersonAbout, 'avatar' | 'banner' | 'status' | 'facts' | 'mutualSpaces' | 'mutualFriends' | 'friends' | 'posts'> {
  identityId: HubId;
  network: Network;
  /** The account that asked. */
  accountId: HubId | null;
  fetchedAt: number;
  /** Why this is not fresh: no account could ask, it is offline, or the network refused. */
  stale?: string;
  avatar?: string | null;
  banner?: string | null;
  /** As PersonAbout's, with a custom emoji's picture a signed media path. */
  status?: { text?: string; emoji?: string; emojiUrl?: string };
  /** As PersonAbout's, with the people each names as hub identity ids. */
  facts?: { label: string; value: string; people?: HubId[] }[];
  /** Spaces you share; `spaceId` null for one the hub does not have. */
  mutualSpaces?: { spaceId: HubId | null; nativeId: NativeId; nick?: string; roles?: { name: string; color?: string }[]; joinedAt?: number; bio?: string; pronouns?: string }[];
  mutualFriends?: HubId[];
  friends?: HubId[];
  /** Their recent posts (X), as PersonAbout's, with each `author` a hub identity id and pictures signed media paths. */
  posts?: PostFact<HubId>[];
  /**
   * Kept from what the network showed unasked (a `personAbout` event: X's notifications), not from asking it: no
   * posts of their own, and the profile asks the network for them.
   */
  unasked?: true;
  /** Everyone those name, for rendering. */
  identities: IdentityView[];
}

export interface ProfileView {
  personId: HubId | null;
  note: string | null;
  identityIds: HubId[];
  identities: IdentityView[];
  /** Places they have posted in or are listed as a member of, most recent first. */
  conversations: { id: HubId; messages: number; lastTs: number | null }[];
  /** Their newest messages: up to 15 in direct chats and up to 15 elsewhere (groups, servers, feeds), newest first. */
  recent: MessageView[];
  /** Everyone else named in those messages. */
  mentioned: IdentityView[];
  totalMessages: number;
  firstSeenTs: number | null;
  /** What each network said last, kept by the hub; ask `GET /api/identities/:id/about` for a fresh one. */
  abouts: PersonAboutView[];
  /** How each of your accounts stands with them, from the accounts' own lists (capability 'relationships'). */
  links?: PersonLinkView[];
  /** Your accounts that ignore them on their network (capability 'ignore', self.ts): their messages never alert. */
  ignored?: { accountId: HubId; identityId: HubId }[];
  /**
   * Spaces your accounts' clients have seen them as a member of, last seen first. Only with the adversarial `members`
   * setting on; not every space they are in.
   */
  memberOf?: { spaceId: HubId; nick?: string; roles?: string[]; joinedAt?: number; lastSeenAt: number }[];
  /**
   * Mail with them (hub mail/people.ts, docs/mail.md): their newest threads across your mail accounts, and how many
   * there are. Only when they have an email identity; `withList` opens all of it.
   */
  mail?: { threads: MailThreadView[]; total: number };
  /** Events they were seen at (docs/events.md "People"): hosting first, then the newest. */
  events?: PersonEventView[];
}

/**
 * How many messages someone has posted in a server, from the messages the hub holds and nothing else (hub
 * msgcount.ts, docs/profile.md). `observed` is exact and a lower bound; a total is given only where the data supports it.
 */
export interface MessageCountEstimate {
  /** The server (its top-level community). */
  spaceId: HubId;
  /** Their messages the hub holds there: they posted at least this many. */
  observed: number;
  /** Messages by anyone the hub holds there. */
  captured: number;
  /** Their share of those, a 95% Wilson interval. */
  shareLow: number;
  shareHigh: number;
  /** Their estimated count with its range, only when a total could be estimated. */
  estimate?: number;
  low?: number;
  high?: number;
  /**
   * Their messages in channels with no estimate (gaps in what is held, or too little of it), counted as seen only:
   * `high` is then not a ceiling, and the count may be more. At most a tenth of `observed`, or there is no estimate.
   */
  unestimated?: number;
  /** The server's own estimated total, when channels with no estimate hold at most a tenth of what is held. */
  total?: { estimate: number; low: number; high: number };
  /**
   * 'share': observed and share only, the total unknown. 'complete': the hub holds the channels back to their start.
   * 'snowflake-lifetime': the unseen time before the oldest message held, from each channel's id, at its own rate.
   */
  method: 'share' | 'complete' | 'snowflake-lifetime';
  /** Why, in a sentence: what the total rests on, or why there is none. */
  reason?: string;
  /** ms epoch: the newest message held there, which the estimate is as of. null when none. */
  asOf: number | null;
  networks: Network[];
}

/** GET /api/persons/:id/activity, /api/identities/:id/activity[?space=]: servers they posted in, most messages first. */
export interface ActivityView {
  spaces: MessageCountEstimate[];
}

/** Where a message was: a DM with you, a group, or a server's channel or thread. */
export type ActivityWhere = 'dm' | 'group' | 'server';
export type PresenceState = PresenceView['state'];

/** Messages per local hour from one kind of place on one network: `hours[i]` is hour i of the range. */
export interface ActivitySeries {
  where: ActivityWhere;
  network: Network;
  count: number;
  hours: number[];
}

/**
 * GET /api/people/:id/activity?days=30&tz=Europe/Berlin (or &offset=<minutes east of UTC>), :id a person or an
 * identity (hub activitychart.ts, docs/profile.md "Activity"): when someone is around, from what the hub holds. The
 * range is whole local days ending today; hour i is local hour i % 24 of day floor(i / 24), so a day is always 24
 * hours (the hour a clock skips is empty, the hour it repeats holds both).
 */
export interface ActivityChartView {
  /** The zone the hours are in: an IANA name, or "UTC+05:30" for an offset. */
  zone: string;
  /** The first day, local, YYYY-MM-DD; `days` days from it, today last. */
  firstDay: string;
  days: number;
  /** The first day's weekday, 0 Monday to 6 Sunday. */
  firstWeekday: number;
  /** The hour holding now; the hours after it are still to come. */
  nowHour: number;
  /** ms epoch: the first day's local midnight, and now. */
  from: number;
  to: number;
  /** Their messages (not system lines), by where and network. Only series with any. */
  sent: ActivitySeries[];
  /** Your messages in DMs and groups they are in, by where and network. Absent on your own page. */
  mine?: ActivitySeries[];
  /** Reactions they gave, at the hour of the message they reacted to (the hub does not keep when a reaction came). */
  reactions: { count: number; hours: number[] };
  /**
   * Weekday by hour, 7 × 24, Monday first (index weekday * 24 + hour): their messages, yours, and with presence the
   * seconds they were online or do not disturb (`online`) out of the seconds their presence was known (`known`).
   */
  week: { sent: number[]; mine?: number[]; online?: number[]; known?: number[] };
  /**
   * Their presence, only while presence is logged (an adversarial feature): merged across their identities (online,
   * then do not disturb, then idle, then offline wins). Stretches in hours from the range's start, fractional; per
   * hour, seconds in each state, only hours where it was known.
   */
  presence?: {
    stretches: [from: number, to: number, state: PresenceState][];
    hours: [hour: number, online: number, idle: number, dnd: number, offline: number][];
  };
  /** Their status changes in the range, only while statuses are logged (an adversarial feature). null text and emoji: cleared. */
  statuses?: { at: number; hour: number; text: string | null; emoji: string | null; network: Network }[];
}

/** Why a person's time button asks for your eye (orange): a recent shift, or a set zone that clashes with their hours. */
export interface ClockFeedback {
  kind: 'shift' | 'mismatch';
  /** Whole-hour offset (minutes east of UTC) that fits recent activity best, when clear. */
  suggestedOffset?: number;
  /** Signed hours their quiet stretch moved in local-equivalent offset (positive = shifted east), for `shift`. */
  shiftHours?: number;
  /** Epoch ms when the recent shift appears to have started, for `shift`. */
  since?: number;
  /** Model's posterior probability for the shift or mismatch, 0 to 1. */
  confidence: number;
  /** Whether the pattern looks more like travel/a move, a sleep-schedule shift, or either. */
  likelyCause?: 'travel' | 'schedule' | 'either';
}

/**
 * Someone's clock (hub theirclock.ts, docs/profile.md "Their time"): a zone you set for them, else the zone a profile of
 * theirs states, else a Bayesian offset estimate with an 80% credible interval from when they are around.
 */
export type TheirClock =
  | { source: 'pinned'; /** An IANA name, set on their card. */ zone: string; feedback?: ClockFeedback }
  | { source: 'profile'; /** An IANA name. */ zone: string; /** The network whose profile said it. */ network: Network; feedback?: ClockFeedback }
  | {
      source: 'rhythm';
      /** Minutes east of UTC, a whole hour (posterior mode). */
      offset: number;
      /** 80% credible interval around the mode, minutes east of UTC (low <= offset <= high). */
      low: number;
      high: number;
      /** The model’s weight within one hour of the estimated offset, 0 to 1. */
      sure: number;
      /** Days they were around (wrote, reacted, read, came online…) that it was guessed from. */
      days: number;
      feedback?: ClockFeedback;
    };

/** One plausible (offset, sleep schedule) explanation from the joint Bayesian clock model. */
export interface ClockHypothesis {
  /** Minutes east of UTC, a whole hour. */
  offset: number;
  /** Posterior probability of this (offset, schedule) explanation, 0 to 1. */
  prob: number;
  /** Implied sleep schedule at this offset. */
  schedule: 'early' | 'typical' | 'late';
  /** Implied quiet midpoint in local minutes after midnight (0..1439). */
  quietMid: number;
}

/** One 7-day bin of quiet-window history, to visualize moves, travel, or sleep drift. */
export interface ClockTrendWeek {
  /** Start of this 7-day bin, epoch ms. */
  from: number;
  /** Active days in this bin. */
  days: number;
  /** Estimated quiet midpoint in minutes after midnight in `frame`, null when too sparse. */
  quietMid: number | null;
}

/** What counts as their being around, on their day (TheirDayView.counts): each a moment they did something. */
export type TheirActivity = 'messages' | 'reactions' | 'reads' | 'votes' | 'calls' | 'statuses' | 'presence';

/**
 * GET /api/people/clocks?ids=<identity ids>&tz=<your zone>: each author's clock, null where none is known or the
 * guess is too unsure to show. `asking`: ids whose profile is being asked for a zone now; ask again for them shortly.
 */
export interface TheirClocksView {
  clocks: Record<string, TheirClock | null>;
  asking?: HubId[];
}

/**
 * GET /api/people/:id/day?tz=<your zone> (:id a person or an identity): when they are usually around, over the last
 * 90 days, by hour of the day in `frame` (their zone, or yours when theirs is not known). Around is anything they did
 * that the hub logs with a time (TheirActivity): a message, a reaction, a read receipt, a vote, a call, a status set,
 * coming online or leaving (the last two only while presence is logged). Shares are of the days observed that had any
 * of it in that hour, in percent, with an 80% interval, and the share that had a message: [share, low, high, wrote].
 */
export interface TheirDayView {
  clock: TheirClock | null;
  /** The zone the hours are in: theirs when `clock` is set, else yours. Its offset now, minutes east of UTC. */
  frame: { theirs: boolean; zone: string; offsetNow: number };
  /** Days observed (from the first thing they did in the window, or the window's start), and what they did in them, by kind. */
  days: number;
  counts: Partial<Record<TheirActivity, number>>;
  hours: [share: number, low: number, high: number, wrote: number][];
  /** Weekday by hour, 7 × 24, Monday first, and how many of each weekday were observed. */
  week: [share: number, low: number, high: number][];
  weekDays: number[];
  /**
   * Their usual night: when they go quiet and when they are around again, in minutes after midnight in `frame`, each
   * with its spread (minutes, about one standard deviation), from `nights` nights. Absent with fewer than 7.
   */
  quiet?: { from: number; to: number; fromSpread: number; toSpread: number; nights: number };
  /** Bayesian clock breakdown for the day card & world map: 24-offset posterior, joint (zone, schedule) hypotheses, weekly trend, and feedback. */
  model?: {
    /** Posterior weight per whole-hour offset from UTC−11 through UTC+12 (24 values, sum ~1). */
    post: number[];
    /** 80% credible interval in minutes east of UTC, when enough data exists. */
    interval?: [low: number, high: number];
    /** Top (offset, sleep schedule) explanations, sorted by posterior probability. */
    hypotheses: ClockHypothesis[];
    /** Weekly quiet-midpoint history (up to 12 weeks, oldest first) to show travel, moves, or sleep drift. */
    trend?: ClockTrendWeek[];
    /** Pending shift or mismatch feedback, if any. */
    feedback?: ClockFeedback;
  };
}

/**
 * GET /api/people/:id/answer: when they are likely to answer you (docs/profile.md "When they answer"), from how long
 * they took with your earlier messages in your direct chats, timed in the hours they are usually around. For your
 * message they have not answered yet, as of now; else for one you would send now.
 */
export interface TheirAnswerView {
  /** When your unanswered message was sent (the first of your run); null: the last word is theirs, and this is for a message sent now. */
  waiting: number | null;
  /** The chance, in percent, they have answered by each half hour from now, for a day, given no answer yet. */
  by: number[];
  /** When that chance reaches a half, and 8 in 10; null when it does not within a week of the message. */
  half: number | null;
  likely: number | null;
  /** The chance, in percent, of an answer within a week of the message. */
  week: number;
  /** Your earlier messages to them it is from, and how many days back the first was. */
  turns: number;
  days: number;
  /** How much of it is theirs rather than everyone's answers to you, 0 to 1. */
  own: number;
}

/** PUT /api/people/:id/zone: set their zone by hand (an IANA name), or null to go back to what is said or guessed. */
export interface ZonePinBody {
  zone: string | null;
}

/** POST /api/people/:id/zone-feedback: acknowledge a shift or mismatch flag ('confirm' keeps zone/learns baseline, 'travel' snoozes 14 days). */
export interface ZoneFeedbackBody {
  action: 'confirm' | 'travel';
}
