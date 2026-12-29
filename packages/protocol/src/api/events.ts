/**
 * Hub <-> client API: live WebSocket events pushed over /api/live.
 */

import type { AccountsManagerView } from '../accounts.ts';
import type { AppModalView, InteractionView } from '../apps.ts';
import type { HubId } from '../brands.ts';
import type { CalendarNotifyRef, CalendarPlanView } from '../calendar.ts';
import type { CallView, DeviceCall, VoiceChannelView } from '../call.ts';
import type { MailAccess, MailAccountView, MailboxView, MailChatView, MailOutboxView, MailThreadView, PlaceRungView } from '../mail.ts';
import type { Network } from '../ontology.ts';
import type { ScheduledSendView } from '../sending.ts';
import type { SendRow } from '../sendqueue.ts';
import type { ActivityChannelView, ActivitySurfaceView } from '../surface.ts';
import type { UploadTransformJob } from '../transform.ts';
import type { ArrangeSettings, UsageKind, UsageView } from '../usage.ts';
import type { AccountView, IdentityView } from './accounts.ts';
import type { CategoryView, ConversationView, FolderView, PlaceCategoryView, PlacePrefView, RequestView, SpaceEdgeView, SpaceView } from './conversations.ts';
import type { PresenceNowView, RetentionSettings } from './history.ts';
import type { MessageView } from './messages.ts';
import type { PersonView } from './people.ts';
import type { AttentionView, DeviceView, RuleView, TriagePolicyView } from './triage.ts';

export type ClientEvent =
  | { t: 'account'; account: AccountView }
  | { t: 'account.removed'; id: HubId }
  /** dither-accounts' list for this hub, its requests waiting on you, or whether it is reachable changed (accounts.ts). */
  | { t: 'accountsManager'; manager: AccountsManagerView }
  | { t: 'identity'; identity: IdentityView }
  | { t: 'person'; person: PersonView }
  | { t: 'person.removed'; id: HubId }
  | { t: 'space'; space: SpaceView; edges: SpaceEdgeView[] }
  | { t: 'space.removed'; id: HubId }
  /** History arrived without individual message events, even if the preview stayed the same. */
  | { t: 'conversation'; conversation: ConversationView; backfilled?: true }
  | { t: 'conversation.removed'; id: HubId }
  | { t: 'message'; message: MessageView; identities: IdentityView[]; live: boolean; noticeQuotes?: MessageView[] }
  | { t: 'message.deleted'; id: HubId; conversationId: HubId }
  /** No conversation: it is about a request or a calendar reminder. */
  | { t: 'notify'; messageId?: HubId; conversationId?: HubId; title: string; body: string; reasons: string[]; /** Its tier; absent is an alert. */ level?: 'push' | 'quiet' | 'digest'; /** The notification's id in the activity log (docs/activity.md). */ nid?: string; /** Devices whose own rules keep this quiet (docs/devices.md). */ quiet?: string[]; /** The sender's (or the place's) picture, a hub media path. */ icon?: string; network?: Network; /** About a mail thread (slice 9): `conversationId` is the thread too. */ mailThreadId?: HubId; /** About a request waiting on you (docs/add.md): it opens under Requests. */ requestId?: HubId; /** About an event in the calendar (docs/calendar.md): it opens the calendar there. */ calendar?: CalendarNotifyRef; /** A notice (docs/notices.md): `conversationId` is its group, and it opens under Notices. */ noticeId?: string; /** An approval chat (`apv_chat:<slug>`): opens that approval chat in the inbox. */ approvalChat?: string; /** No read closes it, only a tap or a swipe: a reminder you set or a held send (docs/notifications.md, "Read elsewhere, gone here"). */ keep?: true; /** Newest message timestamp shown by this notification, for tidy-on-reconnect (shade.ts). */ ts?: number; /** False when a burst follow-up should update silently rather than sound again. */ alert?: boolean }
  | { t: 'approvalChange'; id?: string; chatId: string }
  /**
   * Someone started typing (it lasts `ttl` ms unless another start comes) or `stop`ped. Of the moment: not journaled,
   * and a client that reconnects simply does not see it. `name` only when the hub knows no name for the identity.
   */
  | { t: 'typing'; conversationId: HubId; identityId: HubId; ttl?: number; stop?: true; name?: string }
  /**
   * A send went out, and the network named the message it became: the page that sent it (`clientId`) can match its
   * pending copy by id before the answer to its POST arrives. Of the moment, like `typing`: not journaled.
   */
  | { t: 'sent'; conversationId: HubId; clientId: string; messageId: HubId }
  /** Progress or completion of a hub-side upload transform job (transform.ts). Ephemeral, not journaled. */
  | { t: 'uploadTransform'; job: UploadTransformJob }
  /**
   * The hub's send queue (docs/sync.md "The send queue"): every send still open (queued, sending, held, in doubt,
   * failed) and the ones sent in the last two minutes, whole. `now` is the hub's clock, for a countdown's seconds.
   * Journaled as a list.
   */
  | { t: 'sends'; rows: SendRow[]; now: number }
  /**
   * Status dots: presence that changed (`items`) or became unknown (`removed`, identity ids), at most once every two
   * seconds (hub presence.ts). `replace`: these are all of them. Journaled per identity, like attention.
   */
  | { t: 'presence'; items: PresenceNowView[]; removed: HubId[]; replace?: true }
  /**
   * Chats, mail threads and groups of notices read on some device since the hub notified about them (delivery.ts
   * `read`): an open page closes their notifications that show nothing newer than `upTo`, the newest message the hub
   * notified about (docs/notifications.md, "Read elsewhere, gone here"). Of the moment, like `typing`: not journaled;
   * a page that comes back tidies up by itself.
   */
  | { t: 'cleared'; reads: { id: string; upTo: number }[] }
  /** Calls that changed: ringing you, going on, or just over (call.ts CallView, docs/calls.md "Ringing"). Of the moment. */
  | { t: 'calls'; calls: CallView[]; active?: DeviceCall[] }
  /** Voice channels whose people or status line changed (call.ts VoiceChannelView). Of the moment. */
  | { t: 'voice'; channels: VoiceChannelView[] }
  /**
   * Conversations whose running apps changed, and accounts whose own client opened, moved or left one (surface.ts,
   * docs/surfaces.md). Of the moment, like `voice`: a page asks GET /api/surfaces after each bootstrap.
   */
  | { t: 'activities'; channels: ActivityChannelView[]; surfaces: (ActivitySurfaceView | { accountId: HubId; gone: true })[] }
  /**
   * Plans the calendar found in chats changed (docs/calendar.md): these, or all of them with `replace`. Of the moment,
   * like `typing`: not journaled. A page asks GET /api/plans again whenever its live socket (re)opens and on `resync`.
   */
  | { t: 'plans'; plans: CalendarPlanView[]; replace?: true }
  /**
   * Whether the hub reaches the calendar, and how many plans wait for you there. Of the moment too. `off`: the calendar
   * account was removed or turned off, so the calendar's pane, tab and plans go until one is on again (the next
   * `calendar` event without it).
   */
  | { t: 'calendar'; reachable: boolean; waiting: number; off?: true }
  | { t: 'folders'; folders: FolderView[] }
  | { t: 'placePrefs'; prefs: PlacePrefView[] }
  | { t: 'categories'; categories: CategoryView[]; placeCategories: PlaceCategoryView[] }
  | { t: 'rules'; rules: RuleView[] }
  | { t: 'devices'; devices: DeviceView[] }
  /** What the hub keeps of deleted, disappeared and edited messages changed (docs/history.md). */
  | { t: 'retention'; retention: RetentionSettings }
  /**
   * The hub kept a newer About/profile for an identity, conversation or space (people.ts, about.ts): clients with a
   * cached profile bundle mark it dirty and revalidate lazily. Journaled per target.
   */
  | { t: 'about'; targetKind: 'identity' | 'conversation' | 'space'; targetId: HubId; at: number }
  /** Same person? background match run completed (samepeople.ts): open pages reload without 2s polling. Ephemeral. */
  | { t: 'matches'; at: number | null; running: boolean }
  /** Triage's learned policy updated after a deferred or scheduled retrain (votes.ts). Ephemeral, not journaled. */
  | { t: 'triagePolicy'; policy: TriagePolicyView }
  /** New or changed inbox scores, and conversations the inbox no longer lists. `replace`: these are all of them. */
  | { t: 'attention'; items: AttentionView[]; removed: HubId[]; replace?: true }
  /** Mark-all-read still telling the networks: how many reads are left, how many were given up on. */
  | { t: 'readProgress'; pending: number; failed: number }
  /** Time spent in places changed (usage.ts, docs/organize.md). `replace`: these are all of them. */
  | { t: 'usage'; places: UsageView[]; removed: { kind: UsageKind; id: HubId }[]; replace?: true }
  | { t: 'arrange'; arrange: ArrangeSettings }
  /** Requests waiting on you changed (docs/add.md): the whole list. */
  | { t: 'requests'; requests: RequestView[] }
  /** Mail (docs/mail.md, docs/mail-design.md §5). Whether the hub may read it, its accounts, their mailboxes. */
  | { t: 'mail.access'; access: MailAccess }
  | { t: 'mail.account'; account: MailAccountView }
  | { t: 'mail.account.removed'; id: HubId }
  | { t: 'mail.mailboxes'; accountId: HubId; mailboxes: MailboxView[] }
  /** Threads new or changed, and threads gone (emptied, or merged into another). */
  | { t: 'mail.threads'; threads: MailThreadView[]; removed: HubId[] }
  /** A person's email routes that changed (mail as chats): new mail, a read, a merge. `removed`: ids that went. */
  | { t: 'mail.chats'; chats: MailChatView[]; removed: string[] }
  /** A rung chosen for a place in a view, or taken back (`rung` null). Older hubs omit the time of the choice. */
  | { t: 'rung'; view: string; place: string; rung: PlaceRungView['rung'] | null; setAt?: number }
  /** Lists the page holds that the hub changed without sending each thread: fetch them again when shown (slice 2). `w:*` names every list of mail with someone. */
  | { t: 'mail.lists'; stale: string[] }
  /** An account's sync, as it goes. Of the moment: not journaled (slice 2). */
  | { t: 'mail.progress'; accountId: HubId; sync: MailAccountView['sync'] }
  /** Every item the outbox still shows (held, queued, sending, failed, or sent a little while ago): the whole list. */
  | { t: 'mail.outbox'; items: MailOutboxView[] }
  /** Messages to send later changed (sending.ts, docs/sending.md): the whole list the hub sends. Of the moment, not journaled. */
  | { t: 'scheduled'; items: ScheduledSendView[] }
  /** Ends a frame whose changes went into the journal: a client holding everything up to here can resume from `seq`. */
  | { t: 'sync'; seq: number }
  /** A failed write will join the next commit. Orders this frame against pages but cannot advance a resume cursor. */
  | { t: 'sync.pending'; seq: number }
  /** How an interaction with a bot went (apps.ts, docs/apps.md). Of the moment: not journaled. */
  | { t: 'interaction'; interaction: InteractionView }
  /** A bot opened a form in answer to one of yours (apps.ts). Of the moment. */
  | { t: 'appModal'; modal: AppModalView }
  /**
   * The hub is stopping, most often to restart on a new release (docs/sync.md "Restarts"): sent to every socket as the
   * stop begins, so a page can say so at once and try every second rather than back off. `usualMs`: how long its last
   * few restarts took from here to answering again, when it knows. Of the moment: not journaled.
   */
  | { t: 'stopping'; usualMs?: number }
  /**
   * The hub serves a new web build without restarting (a deploy that changed the web app alone, docs/deploy.md): a page
   * checks for it now, and it goes in by the usual rule (pwa.ts). Of the moment: not journaled.
   */
  | { t: 'webBuild' }
  | { t: 'resync' };
