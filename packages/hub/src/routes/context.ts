/**
 * Shared type-only context passed to hub API route modules (`routes/*.ts`).
 *
 * Kept strictly type-only so route modules never import `server.ts` at runtime,
 * guaranteeing an acyclic dependency graph (`server.ts` -> `routes/*` -> `router.ts`).
 */
import type * as P from '@dither-chat/protocol';
import type { Abouts } from '../about.ts';
import type { AccountSelf } from '../accountself.ts';
import type { ManagerLink } from '../accounts-manager.ts';
import type { ActivityStore } from '../activity.ts';
import type { Adding } from '../add.ts';
import type { Approvals } from '../approvals.ts';
import type { Apps } from '../apps.ts';
import type { Attention } from '../attention.ts';
import type { Auth, Who } from '../auth.ts';
import type { BootstrapThread } from '../bootstrap-thread.ts';
import type { CalendarLink } from '../calendar.ts';
import type { Calls, TurnConfig } from '../calls.ts';
import type { CatchUp } from '../catchup.ts';
import type { ClickCounts } from '../clicks.ts';
import type { Clock } from '../clock.ts';
import type { Closeness } from '../closeness.ts';
import type { CallRoomSocketData } from '../democalls.ts';
import type { Devices } from '../devices.ts';
import type { Events } from '../events.ts';
import type { FollowConfig, Follows } from '../follows.ts';
import type { ForYou } from '../foryou.ts';
import type { Groups } from '../groups.ts';
import type { Hindsight } from '../hindsight.ts';
import type { ImportRunner } from '../imports/engine.ts';
import type { GapFill } from '../imports/gapfill.ts';
import type { ImportSources } from '../imports/sources.ts';
import type { Jobs } from '../jobs.ts';
import type { JxlTools } from '../jxl.ts';
import type { LoudLearner } from '../loudlearn.ts';
import type { MailHub } from '../mail/index.ts';
import type { Media } from '../media.ts';
import type { MediaInfo } from '../mediainfo.ts';
import type { Moderation } from '../moderation.ts';
import type { NetSearch } from '../netsearch.ts';
import type { Notices } from '../notices/index.ts';
import type { People } from '../people.ts';
import type { Posts } from '../posts.ts';
import type { PushService } from '../push.ts';
import type { PaceConfig } from '../readingpace.ts';
import type { ReadQueue } from '../readqueue.ts';
import type { ReplyMarks } from '../replymarks.ts';
import type { ProfileCollector, SameMatches } from '../samepeople.ts';
import type { Scorecard } from '../scorecard.ts';
import type { SearchThread } from '../search-thread.ts';
import type { SendExtras } from '../sendextras.ts';
import type { QueueBody, SendQueue } from '../sendqueue.ts';
import type { Servers } from '../servers.ts';
import type { Store } from '../store.ts';
import type { AdapterSupervisor } from '../supervisor.ts';
import type { syncResponse } from '../sync.ts';
import type { Answers } from '../theiranswer.ts';
import type { Clocks } from '../theirclock.ts';
import type { Threads } from '../threads.ts';
import type { Timelines } from '../timelines.ts';
import type { TransformManager } from '../transform.ts';
import type { Translator } from '../translate.ts';
import type { Triage } from '../triage.ts';
import type { Uploads } from '../uploads.ts';
import type { UsageStore } from '../usage.ts';
import type { TriageVotes } from '../votes.ts';
import type { ServerWebSocket } from 'bun';

export interface DemoCallRoomHandle {
  attach(ws: ServerWebSocket<CallRoomSocketData>): void;
  message(raw: string | Buffer): void;
  detach(ws: ServerWebSocket<CallRoomSocketData>): void;
}

/** What a send carries (POST /api/conversations/:id/send, and a chat's /messages). */
export type SendBody = {
  body?: string;
  accountId?: string;
  replyTo?: string;
  attachments?: string[];
  clientId?: string;
  /** A sticker from the picker's page, by its id (media.ts). */
  sticker?: string;
  /** The one attached file is a recording: sent as the network's voice message where it has one, else as a file. */
  voice?: P.VoiceOut;
  /** The files open once (Signal's view-once). */
  viewOnce?: boolean;
  /**
   * The one attached file is a GIF from the GIF picker: sent as the network's own GIF where it has one (capability
   * 'sendGifs'), else as a file.
   */
  gif?: boolean;
  /** capability 'silentSend' (sending.ts) */
  silent?: boolean;
  /** capability 'replyMention' */
  mentionReplied?: boolean;
  /** Internal (sendlater.ts): keep uploaded files on disk after this send for future repeating runs. */
  keepUploads?: boolean;
};

export interface ServerOpts {
  port: number;
  open?: boolean;
  hostname: string;
  dataDir: string;
  webDist: string;
  secret: string;
  tls?: { cert: string; key: string; ca?: string };
  plainPort?: number;
  push?: PushService;
  readTs?: (tag: string) => number;
  readQueue?: ReadQueue;
  onCategoriesChanged?: (force?: boolean) => void;
  probeCategory?: (question: string) => Promise<P.CategoryProbe>;
  onDemoReset?: () => Promise<void>;
  demoCallRoom?: DemoCallRoomHandle;
  turn?: TurnConfig;
  attention?: Attention;
  activity?: ActivityStore;
  foryou?: ForYou;
  devices?: Devices;
  votes?: TriageVotes;
  loud?: LoudLearner;
  scorecard?: Scorecard;
  archiveMedia?: boolean;
  jxl?: () => Promise<JxlTools | null>;
  packMedia?: boolean;
  pace?: PaceConfig;
  mail?: MailHub;
  notices?: Notices;
  approvals?: Approvals;
  manager?: ManagerLink;
  calendar?: { link(): CalendarLink | undefined; sync(): void };
  onSendHeld?: (n: { title: string; body: string; conversationId: string; messageId: string }) => void;
  clock?: Clock;
  onSavedReminder?: (n: { title: string; body: string; conversationId: string; messageId: string }) => void;
  matches?: { file: string | null; jevUrl: string | null; visionDir?: string | null };
  searchFile?: string | null;
  bootstrapFile?: string | null;
  onFresh?: (messageIds: string[]) => void;
  follow?: FollowConfig;
}

export interface HubRouteContext {
  readonly store: Store;
  readonly sup: AdapterSupervisor;
  readonly triage: Triage;
  readonly opts: ServerOpts;
  readonly me: Who | null;
  readonly ip: string;
  readonly rescoringRules: boolean;
  readonly auth: Auth;
  readonly boot: string;
  readonly build: string | undefined;
  readonly uploads: Uploads;
  readonly transforms: TransformManager;
  readonly imports: ImportSources;
  readonly importer: ImportRunner;
  readonly gapfill: GapFill;
  readonly jobs: Jobs;
  readonly catchup: CatchUp;
  readonly netsearch: NetSearch;
  readonly mediaInfo: MediaInfo;
  readonly jxlTools: () => Promise<JxlTools | null>;
  readonly usage: UsageStore;
  readonly clicks: ClickCounts;
  readonly calls: Calls;
  readonly abouts: Abouts;
  readonly groups: Groups;
  readonly people: People;
  readonly clocks: Clocks;
  readonly theirAnswers: Answers;
  readonly matches: SameMatches;
  readonly closeness: Closeness;
  readonly hindsight: Hindsight;
  readonly searchThread: SearchThread | null;
  readonly bootstrapThread: BootstrapThread;
  readonly collector: ProfileCollector;
  readonly posts: Posts;
  readonly follows: Follows;
  readonly timelines: Timelines;
  readonly events: Events;
  readonly translator: Translator;
  readonly self: AccountSelf;
  readonly adding: Adding;
  readonly servers: Servers;
  readonly apps: Apps;
  readonly kinds: Media;
  readonly threads: Threads;
  readonly moderation: Moderation;
  readonly sendExtras: SendExtras;
  readonly queue: SendQueue;
  readonly marks: ReplyMarks;
  flush(all?: boolean): void;
  resync(): void;
  broadcast(events: P.ClientEvent[]): void;
  syncContext(): Parameters<typeof syncResponse>[0];
  pickAccount(conversationId: string, requested?: string): string | null;
  chatRoute(chatId: string, b: { route?: { conversationId?: string; accountId?: string }; replyTo?: string }): { conversationId: string; accountId: string } | string;
  readConversation(conversationId: string, upToTs: number): void;
  queueSend(conversationId: string, b: QueueBody): Promise<Response>;
  sendRefusal(conversationId: string, accountId: string | null): string | null;
  mediaBytes(raw: string, accountId: string | null): Promise<{ bytes: Uint8Array; mime: string } | null>;
  archiveOne(url: string, accountId: string | null, from?: string): Promise<boolean>;
  typing(conversationId: string, requested: string | undefined, stop: boolean): { sent: boolean; accountId?: string; why?: string };
  viewed(messageId: string): { sent: boolean; why?: string };
  resetSession(conversationId: string, requested?: string): Promise<{ ok: true } | { error: string; status: number }>;
  resolveTransformTarget(b: { targetBytes?: number; conversationId?: string; accountId?: string }): number | null;
  serveUploadFile(req: Request, id: string): Response;
  sameOriginOpen(req: Request): boolean;
  sameOrigin(req: Request): boolean;
  validAdapterName(a: unknown): a is string;
  swapWeb(req: Request, me: Who | null): Promise<Response>;
  clientError(req: Request, ip: string): Promise<Response>;
  daveCurrent(): Response;
  callSounds(): Response;
}
