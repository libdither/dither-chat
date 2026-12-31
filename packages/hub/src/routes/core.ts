/**
 * Shared type-only context passed to hub API route modules (`routes/*.ts`).
 *
 * Kept strictly type-only so route modules never import `server.ts` at runtime,
 * guaranteeing an acyclic dependency graph (`server.ts` -> `routes/*` -> `router.ts`).
 */
import type * as P from '@dither-chat/protocol';
import type { Abouts } from '../about.ts';
import type { ManagerLink } from '../accounts-manager.ts';
import type { ActivityStore } from '../activity.ts';
import type { Approvals } from '../approvals.ts';
import type { Attention } from '../attention.ts';
import type { CalendarLink } from '../calendar.ts';
import type { TurnConfig } from '../calls.ts';
import type { Clock } from '../clock.ts';
import type { CallRoomSocketData } from '../democalls.ts';
import type { Devices } from '../devices.ts';
import type { EmbeddingStore } from '../embeddings.ts';
import type { FollowConfig } from '../follows.ts';
import type { ForYou } from '../foryou.ts';
import type { JxlTools } from '../jxl.ts';
import type { LoudLearner } from '../loudlearn.ts';
import type { MailHub } from '../mail/index.ts';
import type { Media } from '../media.ts';
import type { Notices } from '../notices/index.ts';
import type { PushService } from '../push.ts';
import type { PaceConfig } from '../readingpace.ts';
import type { ReadQueue } from '../readqueue.ts';
import type { SameMatches } from '../samepeople.ts';
import type { Scorecard } from '../scorecard.ts';
import type { QueueBody, SendQueue } from '../sendqueue.ts';
import type { Store } from '../store.ts';
import type { AdapterSupervisor } from '../supervisor.ts';
import type { Triage } from '../triage.ts';
import type { Uploads } from '../uploads.ts';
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
  /** Send the link as text, even if the account allows previews. */
  noPreview?: boolean;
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
  reactionVectors?: EmbeddingStore;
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
  onPreviewFailure?: (conversationId: string, messageId: string | undefined, networkName: string) => void;
  clock?: Clock;
  onSavedReminder?: (n: { title: string; body: string; conversationId: string; messageId: string }) => void;
  matches?: { file: string | null; jevUrl: string | null; visionDir?: string | null };
  searchFile?: string | null;
  bootstrapFile?: string | null;
  onFresh?: (messageIds: string[]) => void;
  follow?: FollowConfig;
}

/** Capabilities used by more than one route family. */
export interface RouteHelpers {
  readonly store: Store;
  readonly sup: AdapterSupervisor;
  readonly triage: Triage;
  readonly uploads: Uploads;
  readonly jxlTools: () => Promise<JxlTools | null>;
  readonly abouts: Abouts;
  readonly matches: SameMatches;
  readonly kinds: Media;
  readonly queue: SendQueue;
  flush(all?: boolean): void;
  broadcast(events: P.ClientEvent[]): void;
  readConversation(conversationId: string, upToTs?: number): void;
  queueSend(conversationId: string, b: QueueBody): Promise<Response>;
}
