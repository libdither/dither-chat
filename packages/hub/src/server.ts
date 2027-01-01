import { unknownOutcome } from './outcome.ts';
import type { Server, ServerWebSocket, Socket, WebSocketHandler } from 'bun';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { codeBuild } from './restarts.ts';
import type * as P from '@dither-chat/protocol';
import type { DownloadAs } from '@dither-chat/protocol';
import { chatIdOf, chatRef, chatRoutes, defaultRoute, isEmailRoute } from './chats.ts';
import { ATTACHMENT_LIMITS, LIVE_RESUME, discordEmojiUrl, downloadsAs, firstLink, formatLimitMb, linkPreviewMode, NETWORK_META, PRESENT_STALE_MS, sendBlocker, WATCH_EVERY } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { dbFilePath, type Store } from './store.ts';
import type { AdapterSocketData, AdapterSupervisor } from './supervisor.ts';
import type { Triage } from './triage.ts';
import { Uploads } from './uploads.ts';
import { TransformManager } from './transform.ts';
import { ImportRunner } from './imports/engine.ts';
import { GapFill } from './imports/gapfill.ts';
import { Jobs } from './jobs.ts';
import { CatchUp } from './catchup.ts';
import { READING, ReadingPace } from './readingpace.ts';
import { realClock } from './clock.ts';
import { SendQueue, type QueueBody } from './sendqueue.ts';
import { NetSearch } from './netsearch.ts';
import { linkPath, MediaArchiver } from './mediaarchive.ts';
import { MediaInfo, mediaKey } from './mediainfo.ts';
import { genericType } from './fileinfo.ts';
import { downloadDisposition, mediaHeaders, SAFE_HEADERS, sniffMime } from './mediaheaders.ts';
import { findJxl, JxlServe, MediaPacker, PACKED_TYPES, takesJxl, type JxlTools } from './jxl.ts';
import { JXL } from './jxlformat.ts';
import { ImportSources } from './imports/sources.ts';
import { Calls, type CallSocketData, type VoiceSocketData } from './calls.ts';
import type { CallRoomSocketData } from './democalls.ts';
import { compress, PackedFiles, pickEncoding } from './compress.ts';
import { LinkPreviews } from './unfurl.ts';
import { UsageStore } from './usage.ts';
import { ClickCounts } from './clicks.ts';
import type { Attention } from './attention.ts';
import { syncResponse } from './sync.ts';
import { TypingGate } from './typing.ts';
import { hostAllowed, hostNames } from './hosts.ts';
import { noteWork, pathShape, timedWrite } from './stalls.ts';
import { parseTraceparent, span, startSpan } from './trace.ts';
import { fetchPublicToFile } from './fetchsafe.ts';
import { Abouts } from './about.ts';
import { Servers } from './servers.ts';
import { Apps } from './apps.ts';
import { Media, sendMediaProblem } from './media.ts';
import { Threads } from './threads.ts';
import { Moderation } from './moderation.ts';
import { Groups } from './groups.ts';
import { People } from './people.ts';
import { Answers } from './theiranswer.ts';
import { Clocks } from './theirclock.ts';
import { AccountSelf } from './accountself.ts';
import { lowerForSend } from './mentionrefs.ts';
import { Closeness } from './closeness.ts';
import { Hindsight } from './hindsight.ts';
import { ProfileCollector, SameMatches } from './samepeople.ts';
import { Adding, requestHeld } from './add.ts';
import { feedRefusalFor, isFeed } from './feed.ts';
import { Posts } from './posts.ts';
import { Follows } from './follows.ts';
import { Events } from './events.ts';
import { Timelines } from './timelines.ts';
import { Translator } from './translate.ts';
import { calendarOff } from './calendar.ts';
import { ReplyMarks } from './replymarks.ts';
import { AnswerClock, clientReport, jobFailed, lossCovered, PerClientCap, reportedInRequest, reportError, withRequest } from './errors.ts';
import { callRoute } from './callstate.ts';
import { handlesSurfaces, surfaceRoute } from './surfaces.ts';
import { PHONE } from './delivery.ts';
import { handlesPolls, pollRoute } from './polls.ts';
import { SendExtras } from './sendextras.ts';
import { reminderWords } from './saved.ts';
import { BootstrapThread } from './bootstrap-thread.ts';
import { SearchThread } from './search-thread.ts';
import { Auth, bearerOf, clientIp, cookieOf, fromOwnPage, MIN_PASSWORD, overHttps, sessionCookie, ticketGood, USER, type Who } from './auth.ts';
import { HttpError, jsonErr, readJsonBody, Router } from './router.ts';
import type { HubRouteContext } from './routes/context.ts';
import type { DemoCallRoomHandle, SendBody, ServerOpts } from './routes/core.ts';
import { registerAccountRoutes } from './routes/accounts.ts';
import { registerConversationRoutes } from './routes/conversations.ts';
import { registerMediaRoutes } from './routes/media.ts';
import { registerMessageRoutes } from './routes/messages.ts';
import { registerPeopleRoutes } from './routes/people.ts';
import { registerTriageRoutes } from './routes/triage.ts';

/** A page's socket, and what it says it is watching (`P.ClientWatching`), with when it said so. */
/** `resume`: the position it asked to be caught up from, as its first frame (docs/sync.md "On the socket"). */
type Watching = { device: string | null; label: string; phone: boolean; active: boolean; present: boolean; conversationIds: string[]; at: number };
type ClientData = {
  kind: 'client';
  device?: string;
  watching?: Watching;
  resume?: P.SyncPosition;
  resumeCost?: { hubMs: number; payloadBytes: number };
  reported?: boolean;
};

/** Record only known fields from the page. Keep the hub's own cost on the socket to match it without a device id. */
function recordRecovery(data: ClientData, m: Partial<P.ClientRecovery>) {
  if (data.reported) return;
  const { reason, via, android, hidden, networkChange, quietMs, waitMs, openMs, syncMs, applyMs, attempts, posts } = m;
  if (!reason || !['start', 'close', 'restart', 'network', 'wake', 'action', 'interact', 'manual', 'heartbeat'].includes(reason)) return;
  if (!via || !['socket', 'post', 'bootstrap'].includes(via)) return;
  if (typeof android !== 'boolean' || typeof hidden !== 'boolean' || typeof networkChange !== 'boolean') return;
  const count = (n: unknown, max = 7 * 86_400_000): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;
  if (!count(quietMs) || !count(waitMs) || !count(openMs) || !count(syncMs) || !count(applyMs) || applyMs > syncMs) return;
  if (!count(attempts, 100_000) || !attempts || !count(posts, 100_000)) return;
  data.reported = true;
  startSpan('client recovery', {
    reason, via, android, hidden, networkChange, quietMs, waitMs, openMs, syncMs, applyMs, attempts, posts,
    totalMs: waitMs + openMs + syncMs, ...data.resumeCost,
  }).end();
}
/** A catch-up on the socket longer than this goes gzip'd, as the same answer by POST would go compressed. */
const RESUME_GZIP_OVER = 2048;

/** The position a live socket asks to be caught up from, when it offers LIVE_RESUME (docs/sync.md "On the socket"). */
function liveResume(url: URL, protocols: string | null): P.SyncPosition | undefined {
  if (!protocols?.split(',').some((p) => p.trim() === LIVE_RESUME)) return undefined;
  const q = url.searchParams;
  const v = Number(q.get('v'));
  const seq = Number(q.get('since'));
  const epoch = q.get('epoch');
  if (!epoch || !Number.isSafeInteger(v) || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  return { v, epoch, seq };
}
/** Drop slow client WebSockets whose outbound send buffer exceeds this high-water mark (bytes). */
const WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** Pre-open LiveView proxy message queue caps so a stalled upstream cannot grow memory unboundedly. */
export const LIVEVIEW_QUEUE_MAX_MSGS = 256;
export const LIVEVIEW_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
/** A browser's live view, carried to the account's VNC socket here, or (remote accounts) to dither-accounts' socket for it. */
type LiveViewData = { kind: 'liveview'; accountId: string; socket?: string; url?: string; vnc?: Socket<unknown>; up?: WebSocket; queue: Uint8Array[]; queuedBytes: number; closed?: boolean };

/**
 * Whether a local adapter's live view is one to connect to: a Unix socket owned by this user (its sandbox's x11vnc,
 * which listens on no TCP port). Anything else (gone, a file, someone else's socket) is not.
 */
function ownSocket(path: string): boolean {
  try {
    const st = lstatSync(path);
    const uid = process.getuid?.();
    return st.isSocket() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

type WsData = ClientData | LiveViewData | AdapterSocketData | CallSocketData | VoiceSocketData | CallRoomSocketData;

// ------------------------------------------------------------------ access

const v4 = (ip: string) => ip.replace(/^::ffff:/, '');
function isLoopback(ip: string) {
  return ip === '::1' || v4(ip).startsWith('127.');
}
export function isTailnet(ip: string) {
  const a = v4(ip);
  const m = a.match(/^(\d+)\.(\d+)\./);
  if (m && +m[1] === 100 && +m[2] >= 64 && +m[2] <= 127) return true; // 100.64.0.0/10
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

/**
 * A write or a socket from this hub's own page: its Origin (or, without one, its Referer) names the host it was sent
 * to (auth.ts fromOwnPage). One with neither is refused: a program without a browser sends the service token instead,
 * and those requests are not asked this (docs/login.md "Cross-site requests").
 */
export function sameOrigin(req: Request): boolean {
  return fromOwnPage(req);
}

/**
 * The same on an open hub (a demo world, a test: `open`): programs there send no Origin, and the vite dev server
 * proxies from localhost. Never on a hub behind the login.
 */
function sameOriginOpen(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const o = new URL(origin);
    return o.host === req.headers.get('host') || o.hostname === 'localhost' || o.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

/**
 * Paths that answer only behind the login. Everything else a request without a session gets is the web app's own
 * files (static(): files of the build, else its index.html), whatever the path: a route added outside these still
 * never answers without a session, because the router is never reached without one.
 */
export const GATED = /^\/(api|media|emoji|voice|calendar|demo|adapter)(\/|$)/;
/**
 * Discord's DAVE library, as scripts/dave/update.ts extracted it from the public web client (docs/calls.md): public code,
 * named by its hash. Direct mode loads it in a worker with an opaque origin, which sends no cookie, so it answers
 * without a session.
 */
const DAVE_FILE = /^\/voice\/dave\/([0-9a-f]{16})\/(libdave\.mjs|libdave\.wasm)$/;
/** The only gated paths open without a session: the login itself and a bare health check. */
export const PUBLIC_API = new Set(['/api/health', '/api/login', '/api/logout']);

/** A name this hub does not have (hosts.ts). DITHER_ALLOWED_HOSTS adds one. */
const unknownHost = () => new Response('unknown host: add it to DITHER_ALLOWED_HOSTS (docs/deploy.md)', { status: 421 });

/** Adapter kinds: a package name under packages/ or extractors/, never a path. */
export const validAdapterName = (a: unknown): a is string => typeof a === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(a);

// ------------------------------------------------------------------ media

export { mediaSigner } from './mediasign.ts';

/**
 * A request answered with 5xx, as a line of traces/errors.ndjson: the route's template, the status, and the answer's
 * `error` (what the handler caught, an Error's message) when it is JSON. 503 (an account offline, the manager not
 * reachable: a state the page shows) is left out. 504 is kept: one timeout is explained to you, but the same route
 * timing out again and again is a bug, and the watcher's spike rule and ignore list tell the two apart.
 */
async function reportAnswer(req: Request, route: string, res: Response, trace: string | undefined) {
  if (res.status === 503) return;
  let message = `status ${res.status}`;
  try {
    if (res.headers.get('content-type')?.includes('json')) {
      const e = ((await res.clone().json()) as { error?: unknown })?.error;
      if (typeof e === 'string' && e) message = e;
    }
  } catch {}
  reportError({ source: 'request', where: `${req.method} ${route}`, name: 'HttpError', message, status: res.status, trace });
}

/**
 * Which account sends into a conversation: the requested one, else the last one you used there, else any connected.
 * With one connected account to choose from (nearly every conversation) the messages are not read: finding the last
 * one you wrote reads every message of a conversation you never wrote in, a second or more for one of 100k on the
 * live hub, and this is asked on every open (reactions, history) and every push (docs/perf.md).
 */
export function pickAccount(store: Store, online: (accountId: string) => boolean, conversationId: string, requested?: string): string | null {
  const vs = store.vantageAccounts('conversation', conversationId);
  if (requested && vs.includes(requested)) return requested;
  const live = vs.filter(online);
  if (live.length <= 1) return live[0] ?? vs[0] ?? null;
  const last = store.one<{ account_id: string }>(
    `SELECT s.account_id FROM message m JOIN message_seen s ON s.message_id = m.id JOIN account a ON a.id = s.account_id
     WHERE m.conversation_id = ? AND m.author_id = a.self_identity ORDER BY m.ts DESC LIMIT 1`,
    conversationId,
  );
  return last && live.includes(last.account_id) ? last.account_id : live[0];
}

export function buildApiRouter(r = new Router<HubRouteContext>()): Router<HubRouteContext> {
  registerAccountRoutes(r);

  // Domain sub-routers mounted in their original precedence order.
  r.mount(
    (p) => p.startsWith('/api/calls/') || p === '/api/voice',
    (req, url, ctx) =>
      callRoute({ store: ctx.store, active: () => ctx.calls.active(), online: (a) => ctx.sup.online(a), command: (a, c, t) => ctx.sup.command(a, c, t), flush: () => ctx.flush() }, req, url, url.pathname),
  );
  r.mount(handlesSurfaces, (req, url, ctx) =>
    surfaceRoute(
      {
        store: ctx.store,
        online: (a) => ctx.sup.online(a),
        command: (a, c, t) => ctx.sup.command(a, c, t),
        pickAccount: (c, a) => ctx.pickAccount(c, a),
        liveView: (a) => !!ctx.sup.liveViewUrl?.(a) || !!ctx.store.account(a)?.live_view,
        flush: () => ctx.flush(),
      },
      req,
      url.pathname,
    ),
  );
  r.mount(handlesPolls, (req, url, ctx) =>
    pollRoute(
      { store: ctx.store, online: (a) => ctx.sup.online(a), command: (a, c, t) => ctx.sup.command(a, c, t), pickAccount: (c, a) => ctx.pickAccount(c, a), flush: () => ctx.flush() },
      req,
      url.pathname,
    ),
  );
  r.mount(
    (p) => p === '/api/add' || p.startsWith('/api/add/') || p.startsWith('/api/requests') || p === '/api/people' || /^\/api\/people\/[\w-]+\/remove$/.test(p),
    (req, url, ctx) => ctx.adding.route(req, url, url.pathname),
  );
  r.mount(
    (p) => p.startsWith('/api/self/'),
    (req, url, ctx) => ctx.self.route(req, url, url.pathname),
  );
  r.mount(
    (p) => Servers.handles(p),
    (req, url, ctx) => ctx.servers.route(req, url, url.pathname),
  );
  r.mount(
    (p) => Apps.handles(p),
    (req, url, ctx) => ctx.apps.route(req, url, url.pathname, () => ctx.flush()),
  );
  r.mount(
    (p) => Threads.handles(p),
    (req, url, ctx) => ctx.threads.route(req, url, url.pathname),
  );
  r.mount(
    (p) => Moderation.handles(p),
    (req, url, ctx) => ctx.moderation.route(req, url, url.pathname),
  );
  r.mount(
    (p) => SendExtras.handles(p),
    (req, url, ctx) => ctx.sendExtras.route(req, url, url.pathname),
  );

  // Message routes (includes /api/mail/messages/:id/reply-mark before the /api/mail mount).
  registerMessageRoutes(r);

  // Notices & Mail sub-routers.
  r.mount(
    (p) => p === '/api/notices' || p.startsWith('/api/notices/'),
    async (req, url, ctx) => {
      if (!ctx.opts.notices) return jsonErr('notices are off on this hub', 404);
      return (await ctx.opts.notices.route(req, url)) ?? jsonErr('no such notices route', 404);
    },
  );
  r.mount(
    (p) => p === '/api/mail' || (p.startsWith('/api/mail/') && !/^\/api\/mail\/messages\/[\w-]+\/reply-mark$/.test(p)),
    async (req, url, ctx) => {
      if (!ctx.opts.mail) return jsonErr('mail is off on this hub', 404);
      return (await ctx.opts.mail.route(req, url)) ?? jsonErr('no such mail route', 404);
    },
  );

  registerTriageRoutes(r);
  registerPeopleRoutes(r);
  registerConversationRoutes(r);
  registerMediaRoutes(r);
  return r;
}

const API_ROUTER = buildApiRouter();

export class HubServer {
  server!: Server<WsData>;
  /** The plain HTTP listener beside TLS (plainPort), for adapters and the CA download; its port is the one it got when plainPort is 0. */
  plain?: Server<WsData>;
  /** Listeners on the other addresses of a comma-separated `hostname` (DITHER_HOST), e.g. loopback and the tailnet IP. */
  private extra: Server<WsData>[] = [];
  /** The names a request's Host may carry (hosts.ts): DNS rebinding gets nowhere. */
  private names = hostNames();
  private clients = new Set<ServerWebSocket<ClientData>>();
  /** High-water mark (bytes) for per-client WebSocket send backpressure; tests may lower it. */
  wsMaxBufferedBytes = WS_MAX_BUFFERED_BYTES;
  private flushTimer?: Timer;
  private pruneTimer?: Timer;
  private stopped = false;
  private detachVotes?: () => void;
  private rescoringRules = false;
  private rescoreRulesAgain = false;
  private uploads: Uploads;
  /** Raw history sources waiting to be imported (imports/sources.ts, docs/import.md). */
  readonly imports: ImportSources;
  readonly importer: ImportRunner;
  readonly gapfill: GapFill;
  /** Index jobs: servers, folders and conversations fetched whole (jobs.ts, docs/indexing.md). */
  readonly jobs: Jobs;
  /** Missing messages found and fetched (catchup.ts, docs/catch-up.md). */
  readonly catchup: CatchUp;
  /** The networks' own search (netsearch.ts). */
  readonly netsearch: NetSearch;
  private archiver?: MediaArchiver;
  /** What each kept file is (mediainfo.ts, docs/files.md). */
  readonly mediaInfo: MediaInfo;
  /** cjxl and djxl, asked for once (jxl.ts). */
  private readonly jxlTools: () => Promise<JxlTools | null>;
  /** Pictures rebuilt for devices that don't show JPEG XL (jxl.ts). */
  private readonly jxlServe: JxlServe;
  /** Kept pictures stored as JPEG XL (jxl.ts). */
  readonly packer?: MediaPacker;
  private typingGate = new TypingGate();
  private usage: UsageStore;
  /** Button counts (clicks.ts). */
  private clicks: ClickCounts;
  readonly calls: Calls;
  readonly abouts: Abouts;
  readonly groups: Groups;
  readonly people: People;
  /** What time it is for someone, and their usual day (theirclock.ts, docs/profile.md "Their time"). */
  readonly clocks: Clocks;
  /** When someone is likely to answer you (theiranswer.ts, docs/profile.md "When they answer"). */
  readonly theirAnswers: Answers;
  /** Same person? suggestions, and profiles collected in the background (samepeople.ts, docs/same-person.md). */
  readonly matches: SameMatches;
  /** How much you have had to do with each person, by month, for the people graph (closeness.ts). */
  readonly closeness: Closeness;
  readonly hindsight: Hindsight;
  /** Message search on its own thread, when the hub was given its database file (search-thread.ts). */
  readonly searchThread: SearchThread | null;
  /** GET /api/bootstrap's read-only SQLite assembly on a thread of its own (bootstrap-thread.ts); falls back inline for :memory:. */
  readonly bootstrapThread: BootstrapThread;
  readonly collector: ProfileCollector;
  /** Public posts read and logged as messages (posts.ts, docs/feed.md "Threads"). */
  readonly posts: Posts;
  /** Posts you follow, read again for new replies (follows.ts, docs/feed.md "Following a post"). */
  readonly follows: Follows;
  readonly timelines: Timelines;
  /** Events from Luma and Partiful: an event's page and RSVPs (events.ts, docs/events.md). */
  readonly events: Events;
  /** Translating posts and messages: the network's own, or a translation server (translate.ts). */
  readonly translator: Translator;
  /** The account's own self, block, ignore and notes (accountself.ts). */
  readonly self: AccountSelf;
  /** Joining, adding people, and requests waiting on you (add.ts, docs/add.md). */
  readonly adding: Adding;
  /** Scheduled events, leaving, and what a space asks on joining (servers.ts, docs/servers.md). */
  readonly servers: Servers;
  /** Bots' buttons, selects, slash commands and forms (apps.ts, docs/apps.md). */
  readonly apps: Apps;
  /** Sticker pages, installing packs, stories (media.ts, docs/media-kinds.md). */
  readonly kinds: Media;
  /** Following threads, starting threads and posts, archiving, publishing, running a group (threads.ts, docs/threads.md). */
  readonly threads: Threads;
  /** Removing, banning, roles and timeouts, others' messages and reactions, member labels (moderation.ts, docs/moderation.md). */
  readonly moderation: Moderation;
  /** Send later, saved on the network, previews off (sendextras.ts, docs/sending.md). */
  readonly sendExtras: SendExtras;
  /** Hub-side upload inspection and compression/transcoding (transform.ts, docs/uploads.md). */
  readonly transforms: TransformManager;
  /** Your marks on whether a message needs a reply (replymarks.ts). */
  private get marks(): ReplyMarks {
    return (this._marks ??= new ReplyMarks(this.store));
  }
  private _marks: ReplyMarks | null = null;
  /** The login: password, sessions, the service token (auth.ts, docs/login.md). */
  readonly auth: Auth;
  /** This process. A client that sees it change knows the hub restarted, and may have a new web build. */
  readonly boot = Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString('base64url');
  /** The hub's code (its git commit), read once: a page back after a restart says "updated" when it changed (restarts.ts). */
  readonly build = codeBuild(resolve(import.meta.dir, '../../..'));
  /** Each chat's sends, kept until the network has them, in order, held when the chat moved on (sendqueue.ts). */
  readonly queue: SendQueue;
  private readonly previews: LinkPreviews;
  /** Messages a viewed receipt was asked for (once each; viewed). */
  private viewedSent = new Set<string>();
  private callRoom: DemoCallRoomHandle | null = null;
  private readonly loginRouter: Router<{ who: string; https: boolean }>;

  constructor(
    private store: Store,
    private sup: AdapterSupervisor,
    private triage: Triage,
    private opts: ServerOpts,
  ) {
    if (!existsSync(opts.dataDir)) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
    if (opts.demoCallRoom) this.callRoom = opts.demoCallRoom;
    this.auth = new Auth(opts.dataDir);
    this.previews = new LinkPreviews(join(opts.dataDir, 'previews'));
    this.loginRouter = this.buildLoginRouter();
    this.uploads = new Uploads(join(opts.dataDir, 'uploads'));
    this.transforms = new TransformManager(this.uploads, opts.dataDir, { onUpdate: (job) => this.broadcast([{ t: 'uploadTransform', job }]) });
    if (opts.mail) opts.mail.outbox.files = this.uploads;
    this.imports = new ImportSources(opts.dataDir, (msg) => console.warn(msg));
    this.importer = new ImportRunner(store, this.imports, opts.dataDir, (msg) => console.warn(msg), () => this.resync());
    const pace = new ReadingPace(store, opts.pace ?? READING, realClock);
    const settled = (acc: string) => this.sup.settled(acc);
    this.gapfill = new GapFill(store, (acc, cmd) => this.sup.command(acc, cmd, 180_000), (msg) => console.warn(msg), realClock, pace, settled);
    this.jobs = new Jobs(store, { command: (acc, cmd, t) => this.sup.command(acc, cmd, t ?? 180_000), settled, online: (a) => sup.online(a), log: (msg) => console.warn(msg), pace });
    this.catchup = new CatchUp(store, { command: (acc, cmd, t) => this.sup.command(acc, cmd, t ?? 180_000), settled, online: (a) => sup.online(a), backlog: () => sup.backlog, log: (msg) => console.warn(msg), pace });
    sup.watch = this.catchup;
    this.netsearch = new NetSearch(store, {
      command: (acc, cmd, t) => this.sup.command(acc, cmd, t ?? 60_000),
      online: (a) => sup.online(a),
      probe: opts.probeCategory ? (q) => opts.probeCategory!(q) : undefined,
      log: (msg) => console.warn(msg),
    });
    this.mediaInfo = new MediaInfo(store, opts.dataDir, {
      behindArchive: !!opts.archiveMedia,
      fetch: opts.archiveMedia ? undefined : (url, acc) => (/^https?:/i.test(url) ? Promise.resolve(false) : this.archiveOne(url, acc)),
      log: (msg) => console.warn(msg),
    });
    if (opts.archiveMedia)
      this.archiver = new MediaArchiver(store, join(opts.dataDir, 'media-cache'), (url, acc, from) => this.archiveOne(url, acc, from), (msg) => console.warn(msg), (acc, urls) => this.refreshUrls(acc, urls), (a) => this.mediaInfo.kept(a));
    let tools: Promise<JxlTools | null> | null = null;
    this.jxlTools = () => (tools ??= (opts.jxl ?? (() => findJxl()))().catch(() => null));
    this.jxlServe = new JxlServe(this.jxlTools);
    if (opts.packMedia) this.packer = new MediaPacker(store, join(opts.dataDir, 'media-cache'), this.jxlTools, (msg) => console.warn(msg));
    this.calls = new Calls(store, sup, {
      turn: opts.turn,
      pickAccount: (c, a) => this.pickAccount(c, a),
      answered: () => this.flush(),
      changed: (active) => this.broadcast([{ t: 'calls', calls: [], active }]),
    });
    this.abouts = new Abouts({
      store,
      online: (a) => sup.online(a),
      command: (a, c, t) => sup.command(a, c, t),
      pickAccount: (c, a) => this.pickAccount(c, a),
      note: (a, line) => sup.note(a, line),
      changed: () => this.flush(),
    });
    this.groups = new Groups({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), note: (a, line) => sup.note(a, line) });
    this.posts = new Posts({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), changed: () => this.flush(), fresh: (ids) => this.opts.onFresh?.(ids) });
    this.follows = new Follows({ store, posts: this.posts, online: (a) => sup.online(a), pace, config: opts.follow, changed: () => this.flush(), log: (l) => console.warn(l) });
    this.events = new Events({ store, posts: this.posts, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t) });
    this.timelines = new Timelines({ store, posts: this.posts, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), files: (ids) => this.postFiles(ids), changed: () => this.flush() });
    this.translator = new Translator({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t) });
    this.self = new AccountSelf({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), note: (a, line) => sup.note(a, line), flush: () => this.flush() });
    this.people = new People({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), note: (a, line) => sup.note(a, line), posts: (a, ps) => this.posts.log(a, ps), changed: () => this.flush() });
    store.contactNotesOut = (id, change) => this.people.pushContactNotes(id, change);
    this.clocks = new Clocks({
      db: store.db,
      pins: { get: store.zonePins, set: store.setZonePins },
      acks: { get: store.zoneAck, set: store.setZoneAck },
      askProfile: (id) => this.people.get(id),
      logged: () => ({ presence: store.logsPresence(), statuses: store.logsStatuses() }),
      mergeSeq: () => store.personMergeRev,
    });
    this.theirAnswers = new Answers({ db: store.db, clocks: this.clocks });
    this.closeness = new Closeness({ store, file: opts.matches?.file ?? null, log: (l) => console.log(l) });
    this.hindsight = new Hindsight(store.db, triage.loud?.rejectedKeys);
    if (triage.loud) triage.loud.onForget = (keys, now) => this.hindsight.refit(now, keys);
    this.hindsight.priorsOf = () => this.closeness.peekPriors();
    this.hindsight.bondsOf = () => triage.bonds?.() ?? null;
    triage.hindsight = this.hindsight;
    if (opts.attention) {
      opts.attention.priorsOf = () => this.closeness.peekPriors();
      this.hindsight.onChange = (cid) => {
        const evs = opts.attention!.sync([cid]);
        if (evs.length) this.broadcast(evs);
      };
    }
    this.matches = new SameMatches({
      store,
      file: opts.matches?.file ?? null,
      jevUrl: opts.matches?.jevUrl ?? null,
      visionDir: opts.matches?.visionDir ?? null,
      closeness: () => this.closeness.peek(),
      log: (l) => console.log(l),
      flush: () => this.flush(),
      onDone: (at, running) => this.broadcast([{ t: 'matches', at, running }]),
    });
    this.searchThread = opts.searchFile ? new SearchThread({ store, file: opts.searchFile, secret: opts.secret, log: (l) => console.log(l) }) : null;
    this.bootstrapThread = new BootstrapThread({
      store,
      file: opts.bootstrapFile !== undefined ? opts.bootstrapFile : dbFilePath(store.db),
      log: (l) => console.log(l),
    });
    this.collector = new ProfileCollector({ store, people: this.people, online: (a) => sup.online(a), pace, prioritize: () => this.matches.uncertainIdentities(), log: (l) => console.log(l) });
    this.adding = new Adding({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), note: (a, line) => sup.note(a, line), flush: () => this.flush(), liveView: (a) => !!sup.liveViewUrl?.(a) || !!store.account(a)?.live_view });
    this.threads = new Threads({
      store,
      online: (a) => sup.online(a),
      command: (a, c, t) => sup.command(a, c, t),
      pickAccount: (c, a) => this.pickAccount(c, a),
      uploads: this.uploads,
      note: (a, line) => sup.note(a, line),
      flush: () => this.flush(),
      aboutView: (k, i, n, a, ab) => this.abouts.view(k, i, n, a, ab, Date.now(), undefined, true),
    });
    this.moderation = new Moderation({
      store,
      online: (a) => sup.online(a),
      command: (a, c, t) => sup.command(a, c, t),
      pickAccount: (c, a) => this.pickAccount(c, a),
      keep: (...args) => this.abouts.keepView(...args),
      note: (a, line) => sup.note(a, line),
      flush: () => this.flush(),
    });
    this.servers = new Servers({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), pickAccount: (c, a) => this.pickAccount(c, a), note: (a, line) => sup.note(a, line), flush: () => this.flush(), aboutView: (k, i, n, a, ab) => this.abouts.view(k, i, n, a, ab, Date.now(), undefined, true) });
    this.apps = new Apps({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), pickAccount: (c, a) => this.pickAccount(c, a), note: (a, line) => sup.note(a, line) });
    this.kinds = new Media({ store, online: (a) => sup.online(a), command: (a, c, t) => sup.command(a, c, t), pickAccount: (c, a) => this.pickAccount(c, a), flush: () => this.flush() });
    sup.calls = this.calls;
    this.sendExtras = new SendExtras({
      store,
      online: (a) => sup.online(a),
      command: (a, c, t) => sup.command(a, c, t) as Promise<any>,
      send: (cid, b) => this.sendNow(cid, b),
      chatRoute: (chatId, b) => this.chatRoute(chatId, b),
      pickAccount: (c, a) => this.pickAccount(c, a),
      files: (ids) => this.uploads.names(ids),
      dropFiles: (ids) => this.uploads.remove(ids),
      checkAttachments: (cid, aid, ids) => this.checkAttachments(cid, aid, ids, false),
      broadcast: (evs) => this.broadcast(evs),
      onReady: (v, triggerMessageId) => this.scheduledReady(v, triggerMessageId),
      flush: () => this.flush(),
      messages: (ids) => {
        const views = store.messageViews(store.raw(`SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)));
        return { messages: views, identities: store.identitiesOf(views) };
      },
    });
    this.queue = new SendQueue(store, {
      send: (cid, b, hold) => this.sendNow(cid, b, hold),
      watched: (cid) => this.shown(cid),
      broadcast: (evs) => this.broadcast(evs),
      files: (ids) => this.uploads.names(ids),
      dropFiles: (ids) => this.uploads.remove(ids),
      checkAttachments: (cid, aid, ids) => this.checkAttachments(cid, aid, ids, true),
      told: (row) => this.heldTold(row),
      clock: opts.clock,
      upload: (id) => this.uploads.state(id),
      idle: (id, now) => this.uploads.idle(id, now),
      cuttable: (id) => this.uploads.cuttable(id),
      cut: (id) => this.uploads.cut(id),
      cutSettings: () => store.cutSettings(),
    });
    this.uploads.onWhole = (id) => this.queue.uploaded(id);
    this.uploads.sent = (id) => this.queue.sentUpload(id);
    this.uploads.held = () => new Set([...this.sendExtras.later.heldUploads(), ...this.queue.heldUploads(), ...this.transforms.heldUploads()]);
    store.reminderDue = (r) => {
      const w = reminderWords(store.db, r);
      const cid = w.conversationId;
      if (cid) queueMicrotask(() => this.opts.onSavedReminder?.({ title: w.title, body: w.body, conversationId: cid, messageId: r.messageId }));
    };
    if (opts.votes) {
      const prev = opts.votes.onLearned;
      const onLearned = (policy: P.TriagePolicyView) => {
        prev?.(policy);
        if (!this.stopped && this.clients.size > 0) this.broadcast([{ t: 'triagePolicy', policy }]);
      };
      opts.votes.onLearned = onLearned;
      this.detachVotes = () => {
        if (opts.votes?.onLearned === onLearned) opts.votes.onLearned = prev;
      };
    }
    store.onReactionAdded = (r) => {
      queueMicrotask(() => void this.sendExtras.later.onReaction(r).catch((e) => jobFailed('sendlater: reaction', e)));
    };
    this.clicks = new ClickCounts(store.db);
    this.usage = new UsageStore(store.db, (changed, removed, all) => {
      const a = this.opts.attention;
      if (all) {
        this.broadcast([{ t: 'usage', places: this.usage.get(changed), removed, replace: true as const }]);
        if (a) {
          void a
            .rescoreAllSliced()
            .then((scores) => {
              if (!this.stopped && scores.length) this.broadcast(scores);
            })
            .catch((e) => jobFailed('attention: usage rescore', e));
        }
        return;
      }
      const scores = a ? a.visited([...changed, ...removed]) : [];
      this.broadcast([{ t: 'usage', places: this.usage.get(changed), removed }, ...scores]);
    });
  }

  private buildLoginRouter(): Router<{ who: string; https: boolean }> {
    const r = new Router<{ who: string; https: boolean }>(8192);
    const noStore = (x: unknown, status = 200, headers: Record<string, string> = {}) =>
      Response.json(x, { status, headers: { 'cache-control': 'no-store', ...headers } });

    r.on(['GET', 'HEAD'], '/api/login', ({ req, ctx }) => {
      const signedIn = !!this.opts.open || !!this.auth.session(cookieOf(req), ctx.who);
      return noStore({ signedIn, passwordSet: !!this.auth.password(), user: USER, open: !!this.opts.open, minPassword: MIN_PASSWORD });
    });

    r.post('/api/logout', ({ req, ctx }) => {
      if (!(this.opts.open ? sameOriginOpen(req) : fromOwnPage(req))) return noStore({ error: 'cross-site request refused' }, 403);
      const s = this.auth.session(cookieOf(req), ctx.who);
      if (s) this.auth.revoke(s.id);
      return noStore({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0, ctx.https), 'clear-site-data': '"cache", "storage"' });
    });

    r.post('/api/login', async ({ req, ctx, json }) => {
      if (!(this.opts.open ? sameOriginOpen(req) : fromOwnPage(req))) return noStore({ error: 'cross-site request refused' }, 403);
      const b = await json<{ username?: unknown; password?: unknown }>(8192);
      const res = await this.auth.login(typeof b.username === 'string' ? b.username : USER, typeof b.password === 'string' ? b.password : '', ctx.who, req.headers.get('user-agent'));
      if (res.ok) {
        console.log(`login from ${ctx.who}`);
        return noStore({ ok: true }, 200, { 'set-cookie': sessionCookie(res.token, res.maxAge, ctx.https) });
      }
      if (res.status !== 503) console.log(`login refused from ${ctx.who}: ${res.status}`);
      return noStore({ error: res.error, ...(res.status === 503 ? { setup: true } : {}) }, res.status, res.retryAfter ? { 'retry-after': String(res.retryAfter) } : {});
    });

    return r;
  }

  private routeContext(me: Who | null, ip: string): HubRouteContext {
    const self = this;
    return {
      store: this.store,
      sup: this.sup,
      triage: this.triage,
      opts: this.opts,
      me,
      ip,
      get rescoringRules() {
        return self.rescoringRules;
      },
      auth: this.auth,
      boot: this.boot,
      build: this.build,
      uploads: this.uploads,
      transforms: this.transforms,
      imports: this.imports,
      importer: this.importer,
      gapfill: this.gapfill,
      jobs: this.jobs,
      catchup: this.catchup,
      netsearch: this.netsearch,
      mediaInfo: this.mediaInfo,
      jxlTools: this.jxlTools,
      usage: this.usage,
      clicks: this.clicks,
      calls: this.calls,
      abouts: this.abouts,
      groups: this.groups,
      people: this.people,
      clocks: this.clocks,
      theirAnswers: this.theirAnswers,
      matches: this.matches,
      closeness: this.closeness,
      hindsight: this.hindsight,
      searchThread: this.searchThread,
      bootstrapThread: this.bootstrapThread,
      collector: this.collector,
      posts: this.posts,
      follows: this.follows,
      timelines: this.timelines,
      events: this.events,
      translator: this.translator,
      self: this.self,
      adding: this.adding,
      servers: this.servers,
      apps: this.apps,
      kinds: this.kinds,
      threads: this.threads,
      moderation: this.moderation,
      sendExtras: this.sendExtras,
      queue: this.queue,
      get marks() {
        return self.marks;
      },
      flush: (all) => this.flush(all),
      resync: () => this.resync(),
      broadcast: (evs) => this.broadcast(evs),
      syncContext: () => this.syncContext(),
      pickAccount: (cid, a) => this.pickAccount(cid, a),
      chatRoute: (chatId, b) => this.chatRoute(chatId, b),
      readConversation: (cid, ts) => this.readConversation(cid, ts),
      queueSend: (cid, b) => this.queueSend(cid, b),
      previews: this.previews,
      sendRefusal: (cid, a) => this.sendRefusal(cid, a),
      mediaBytes: (raw, a) => this.mediaBytes(raw, a),
      archiveOne: (u, a, from) => this.archiveOne(u, a, from),
      typing: (cid, a, stop) => this.typing(cid, a, stop),
      viewed: (mid) => this.viewed(mid),
      resetSession: (cid, a) => this.resetSession(cid, a),
      resolveTransformTarget: (b) => this.resolveTransformTarget(b),
      serveUploadFile: (req, id) => this.serveUploadFile(req, id),
      sameOriginOpen,
      sameOrigin,
      validAdapterName,
      swapWeb: (req, who) => this.swapWeb(req, who),
      clientError: (req, addr) => this.clientError(req, addr),
      daveCurrent: () => this.daveCurrent(),
      callSounds: () => this.callSounds(),
    };
  }

  start() {
    this.stopped = false;
    this.searchThread?.start();
    const self = this;
    const guarded = (handler: (req: Request, server: Server<WsData>) => Promise<Response | undefined> | Response | undefined) =>
      (req: Request, server: Server<WsData>) => {
        const route = pathShape(new URL(req.url).pathname);
        return span(
          `${req.method} ${route}`,
          { 'http.method': req.method, 'http.route': route },
          (s) =>
            withRequest(async () => {
              try {
                const raw = await handler(req, server);
                self.answers.answered();
                if (raw && raw.status >= 500 && !reportedInRequest() && !req.signal.aborted) await reportAnswer(req, route, raw, s.traceId);
                const res = await compress(req, raw);
                s.set({ 'http.status': res?.status ?? 101 });
                if (res && res.status >= 500) s.fail(`status ${res.status}`);
                return res;
              } catch (e: any) {
                if (e instanceof HttpError) {
                  s.set({ 'http.status': e.status });
                  return jsonErr(e.message, e.status, e.extra, e.headers);
                }
                console.error('request failed', req.method, new URL(req.url).pathname, e);
                s.set({ 'http.status': 500 }).fail(e);
                if (!req.signal.aborted) reportError({ source: 'request', where: `${req.method} ${route}`, error: e, status: 500, trace: s.traceId });
                return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
              }
            }),
          { parent: parseTraceparent(req.headers.get('traceparent')) },
        );
      };
    const tls = this.opts.tls;
    const websocket: WebSocketHandler<WsData> = {
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        const d = ws.data;
        if (d.kind === 'client') {
          if (d.resume) self.resumeOn(ws as ServerWebSocket<ClientData>, d.resume);
          self.clients.add(ws as ServerWebSocket<ClientData>);
        } else if (d.kind === 'adapter') self.sup.attach(ws as ServerWebSocket<AdapterSocketData>);
        else if (d.kind === 'call') self.store.callSetup.hold(d, 10_000);
        else if (d.kind === 'voice') self.calls.voiceOpen(ws as ServerWebSocket<VoiceSocketData>);
        else if (d.kind === 'callroom') self.callRoom?.attach(ws as ServerWebSocket<CallRoomSocketData>);
        else self.openLiveView(ws as ServerWebSocket<LiveViewData>);
      },
      message(ws, msg) {
        const d = ws.data;
        if (d.kind === 'client') {
          if (msg === 'ping') {
            try {
              ws.send('pong');
            } catch {}
          } else if (typeof msg === 'string' && msg.startsWith('{')) self.clientSaid(ws as ServerWebSocket<ClientData>, msg);
        } else if (d.kind === 'adapter') self.sup.receive(ws as ServerWebSocket<AdapterSocketData>, msg);
        else if (d.kind === 'call') self.calls.message(ws as ServerWebSocket<CallSocketData>, msg);
        else if (d.kind === 'voice') self.calls.voiceMessage(ws as ServerWebSocket<VoiceSocketData>, msg);
        else if (d.kind === 'callroom') self.callRoom?.message(msg);
        else if (d.kind === 'liveview') {
          if (d.closed) return;
          const buf = typeof msg === 'string' ? new TextEncoder().encode(msg) : new Uint8Array(msg);
          if (d.vnc) d.vnc.write(buf);
          else if (d.up?.readyState === WebSocket.OPEN) d.up.send(buf);
          else if (d.queue.length >= LIVEVIEW_QUEUE_MAX_MSGS || d.queuedBytes + buf.byteLength > LIVEVIEW_QUEUE_MAX_BYTES) {
            d.closed = true;
            d.queue = [];
            d.queuedBytes = 0;
            try {
              d.up?.close(1008, 'proxy queue full');
            } catch {}
            try {
              ws.close(1008, 'proxy queue full');
            } catch {}
          } else {
            d.queue.push(buf);
            d.queuedBytes += buf.byteLength;
          }
        }
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === 'client') {
          self.clients.delete(ws as ServerWebSocket<ClientData>);
          if (ws.data.kind === 'client' && ws.data.watching) self.watchChanged();
        } else if (d.kind === 'adapter') self.sup.detach(ws as ServerWebSocket<AdapterSocketData>);
        else if (d.kind === 'call') self.calls.close(ws as ServerWebSocket<CallSocketData>);
        else if (d.kind === 'voice') self.calls.voiceClose(ws as ServerWebSocket<VoiceSocketData>);
        else if (d.kind === 'callroom') self.callRoom?.detach(ws as ServerWebSocket<CallRoomSocketData>);
        else {
          d.closed = true;
          d.queue = [];
          d.queuedBytes = 0;
          d.vnc?.end();
          d.up?.close();
        }
      },
    };
    const common = { idleTimeout: 120, websocket };
    const hosts = this.opts.hostname.split(',').map((h) => h.trim()).filter(Boolean);
    const [first, ...rest] = hosts.length ? hosts : ['0.0.0.0'];
    const serve = (hostname: string) =>
      Bun.serve<WsData, never>({
        ...common,
        port: this.opts.port,
        hostname,
        ...(tls ? { tls: { cert: Bun.file(tls.cert), key: Bun.file(tls.key) } } : {}),
        fetch: guarded((req, server) => self.route(req, server)),
      });
    this.server = serve(first);
    this.extra = rest.map(serve);
    if (tls && this.opts.plainPort !== undefined) {
      const plain = (hostname: string) =>
        Bun.serve<WsData, never>({
          ...common,
          port: this.opts.plainPort,
          hostname,
          fetch: guarded((req, server) => self.plainRoute(req, server)),
        });
      this.plain = plain(first);
      this.extra.push(...rest.map(plain));
    }
    this.flushTimer = setInterval(() => this.flush(), 80);
    this.imports.resume();
    this.gapfill.resume();
    this.jobs.start();
    this.catchup.start({ unclean: this.store.journal.started === 'unclean' });
    void this.archiver?.start();
    this.mediaInfo.start();
    this.packer?.start();
    this.store.journal.prune();
    this.queue.prune();
    this.pruneTimer = setInterval(() => {
      this.store.journal.prune();
      this.queue.prune();
    }, 3_600_000);
    this.sendExtras.later.start();
    void this.sendExtras.later.drainArrivals().catch((e) => jobFailed('sendlater: recovery', e));
    this.queue.start();
    this.timelines.start();
    this.follows.start();
    this.collector.start();
    return this.server;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.flushTimer);
    clearInterval(this.pruneTimer);
    this.sendExtras.later.stop();
    this.queue.stop();
    this.previews.clear();
    this.transforms.stop();
    this.timelines.stop();
    this.follows.stop();
    this.importer.stop();
    this.gapfill.stopAll();
    this.jobs.stop();
    this.catchup.stop();
    this.archiver?.stop();
    this.mediaInfo.stop();
    this.packer?.stop();
    this.imports.stop();
    this.matches.stop();
    this.closeness.stop();
    this.searchThread?.stop();
    this.bootstrapThread.stop();
    this.detachVotes?.();
    this.collector.stop();
    this.flush(true);
    this.server?.stop(true);
    this.plain?.stop(true);
    for (const s of this.extra) s.stop(true);
  }

  /** Cheap in-memory check before opening a write transaction on the 80 ms flush timer. */
  private hasFlushWork(): boolean {
    if (!this.store.dirty.empty || this.store.sizelessPictures) return true;
    if (this.store.presenceNow.due()) return true;
    if (this.opts.mail && (this.opts.mail.dirty ?? true)) return true;
    const a = this.opts.attention;
    if (a && a.hasScores !== false && (a.busy || this.store.ingested.size > 0 || this.store.selfReacted.size > 0 || this.store.replyMarked.size > 0 || a.sources?.some((s) => s.busy !== false))) return true;
    return false;
  }

  /** Rescore attention after a rules change, a slice at a time outside flush's write lock. */
  private scheduleRulesRescore(a: Attention) {
    if (this.stopped) return;
    if (typeof a.rescoreAllSliced !== 'function') {
      try {
        const evs = a.rescoreAll?.() ?? [];
        if (evs.length && !this.stopped) this.broadcast(evs);
      } catch (e) {
        console.error('flush: attention failed', e);
        jobFailed('flush: attention', e);
      }
      return;
    }
    if (this.rescoringRules) {
      this.rescoreRulesAgain = true;
      return;
    }
    this.rescoringRules = true;
    const run = () => {
      void a
        .rescoreAllSliced()
        .then((evs) => {
          if (evs.length && !this.stopped) this.broadcast(evs);
        })
        .catch((e) => {
          if (this.stopped) return;
          console.error('flush: attention failed', e);
          jobFailed('flush: attention', e);
        })
        .finally(() => {
          if (this.rescoreRulesAgain && !this.stopped) {
            this.rescoreRulesAgain = false;
            run();
          } else {
            this.rescoringRules = false;
          }
        });
    };
    if (a.isRescoring) {
      void a.rescoreAllSliced().then(
        () => {
          if (!this.stopped) run();
          else this.rescoringRules = false;
        },
        () => {
          if (!this.stopped) run();
          else this.rescoringRules = false;
        },
      );
      return;
    }
    run();
  }

  flush(all = false) {
    if (!all && !this.hasFlushWork()) {
      try {
        this.store.presenceNow.save();
      } catch (e) {
        console.error('flush: presence not written; again next time', e);
      }
      return;
    }
    const s = startSpan('flush');
    let events: P.ClientEvent[] = [];
    let rules = false;
    let frame: string | null = null;
    const mark = this.store.journal.mark();
    try {
      frame = timedWrite('flush', () =>
        this.store.db
          .transaction(() => {
            ({ events, rules } = this.gather(all));
            return this.record(events);
          })
          .immediate(),
      );
    } catch (e) {
      console.error('flush: one transaction failed; sending what changed as it is', e);
      jobFailed('flush', e);
      this.store.journal.undo(mark);
      frame = this.record(events);
      s.fail(e);
    }
    if (frame) this.sendToClients(frame);
    try {
      this.store.presenceNow.save();
    } catch (e) {
      console.error('flush: presence not written; again next time', e);
    }
    if (!this.stopped && events.some((ev) => ev.t === 'account.removed')) this.queue.accountRemoved();
    // The scheduler tracks new arrivals in the ingest transaction. UI updates also include edits and feedback.
    if (!this.stopped) void this.sendExtras.later.drainArrivals().catch((e) => jobFailed('sendlater: message', e));
    for (const ev of events) {
      if (ev.t === 'conversation') this.notificationChanged?.(ev.conversation.id);
      if (ev.t === 'presence' && ev.items.length) void this.sendExtras.later.onPresence(ev.items).catch((e) => jobFailed('sendlater: presence', e));
    }
    if (rules && this.opts.attention) this.scheduleRulesRescore(this.opts.attention);
    if (!events.length) s.drop();
    else {
      s.set({ events: events.length });
      s.end();
    }
  }

  /** What changed since the last flush: the store's, mail's, and the scores they move. */
  private gather(all = false): { events: P.ClientEvent[]; rules: boolean } {
    // Deletion can retire a sent payload outside the queue worker. Publish even an empty list.
    const sends = this.store.dirty.sends;
    const events = this.store.flush(all);
    if (sends) events.push(this.queue.event());
    if (events.length) noteWork('flush');
    if (this.store.sizelessPictures) {
      this.store.sizelessPictures = false;
      void this.archiver?.nudge();
    }
    try {
      if (this.opts.mail) events.push(...this.opts.mail.flush());
    } catch (e) {
      console.error('flush: mail failed', e);
      jobFailed('flush: mail', e);
    }
    const a = this.opts.attention;
    let rules = false;
    if (a) {
      const changed: string[] = [];
      const removed: string[] = [];
      for (const e of events) {
        if (e.t === 'conversation') changed.push(e.conversation.id);
        else if (e.t === 'conversation.removed') removed.push(e.id);
        else if (e.t === 'requests' || e.t === 'account.removed') this.triage.inbox.changed('requests');
        else if (e.t === 'rules') rules = true;
      }
      try {
        events.push(...a.sync(changed, removed));
      } catch (e) {
        console.error('flush: attention failed', e);
        jobFailed('flush: attention', e);
      }
    }
    return { events, rules };
  }

  /** Every device drops what it kept and loads again: for changes made behind the journal's back. */
  resync() {
    this.flush();
    this.broadcast([{ t: 'resync' }]);
  }

  private syncContext() {
    return { store: this.store, attention: this.opts.attention, usage: this.usage, devices: this.opts.devices, mail: this.opts.mail, boot: this.boot, build: this.build, sends: this.queue };
  }

  resumeOn(ws: ServerWebSocket<ClientData>, pos: P.SyncPosition) {
    const started = performance.now();
    const s = startSpan('live resume');
    let answer: P.SyncResponse | null = null;
    try {
      this.flush();
      s.event('flushed');
      answer = syncResponse({ ...this.syncContext(), trace: s }, { v: pos.v, epoch: pos.epoch, since: pos.seq });
    } catch (e) {
      console.error('live resume failed', e);
      s.fail(e);
    }
    s.event('assembled');
    const text = JSON.stringify({ resume: answer } satisfies P.LiveResume);
    let payloadBytes = 0;
    try {
      const frame = text.length > RESUME_GZIP_OVER ? Bun.gzipSync(Buffer.from(text)) : text;
      payloadBytes = typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength;
      ws.send(frame);
    } catch {}
    ws.data.resumeCost = { hubMs: Math.round(performance.now() - started), payloadBytes };
    s.set({ bytes: text.length, payloadBytes });
    s.end();
  }

  sayStopping(usualMs: number | undefined) {
    const frame = JSON.stringify([{ t: 'stopping', ...(usualMs !== undefined ? { usualMs } : {}) } satisfies P.ClientEvent]);
    this.sendToClients(frame);
  }

  broadcast(events: P.ClientEvent[]) {
    const frame = this.record(events);
    if (frame) this.sendToClients(frame);
  }

  private sendToClients(frame: string) {
    for (const c of [...this.clients]) {
      try {
        if (typeof c.getBufferedAmount === 'function' && c.getBufferedAmount() > this.wsMaxBufferedBytes) {
          this.dropClient(c, 1008, 'slow consumer');
          continue;
        }
        if (c.send(frame) === 0) {
          this.dropClient(c, 1008, 'send dropped');
        }
      } catch {
        this.dropClient(c, 1011, 'send failed');
      }
    }
  }

  private dropClient(c: ServerWebSocket<ClientData>, code: number, reason: string) {
    const hadWatch = !!c.data?.watching;
    this.clients.delete(c);
    if (hadWatch) this.watchChanged();
    try {
      if (typeof c.terminate === 'function') c.terminate();
      else c.close?.(code, reason);
    } catch {}
  }

  private record(events: P.ClientEvent[]): string | null {
    if (!events.length) return null;
    if (events.some((e) => e.t === 'resync')) this.store.journal.restart();
    return JSON.stringify(this.store.journal.recordFrame(events));
  }

  private openLiveView(ws: ServerWebSocket<LiveViewData>) {
    const d = ws.data;
    if (d.url) {
      const up = new WebSocket(d.url, ['binary']);
      up.binaryType = 'arraybuffer';
      d.up = up;
      up.onopen = () => {
        if (d.closed) return up.close();
        for (const b of d.queue) up.send(b);
        d.queue = [];
        d.queuedBytes = 0;
      };
      up.onmessage = (e) => {
        try {
          ws.sendBinary(new Uint8Array(e.data as ArrayBuffer));
        } catch {}
      };
      up.onclose = () => {
        try {
          ws.close();
        } catch {}
      };
      up.onerror = () => {
        try {
          ws.close(1011, 'live view unreachable');
        } catch {}
      };
      return;
    }
    if (!d.socket || !ownSocket(d.socket)) return void ws.close(1011, 'vnc unreachable');
    Bun.connect({
      unix: d.socket,
      socket: {
        open(sock) {
          if (d.closed) {
            sock.end();
            return;
          }
          d.vnc = sock;
          for (const b of d.queue) sock.write(b);
          d.queue = [];
          d.queuedBytes = 0;
        },
        data(_sock, data) {
          try {
            ws.sendBinary(data);
          } catch {}
        },
        close() {
          try {
            ws.close();
          } catch {}
        },
        error() {
          try {
            ws.close(1011, 'vnc error');
          } catch {}
        },
      },
    }).catch(() => ws.close(1011, 'vnc unreachable'));
  }

  // ---------------------------------------------------------------- routing

  private plainRoute(req: Request, server: Server<WsData>): Promise<Response | undefined> | Response {
    const url = new URL(req.url);
    const ip = server.requestIP(req)?.address ?? '';
    if (isLoopback(ip) && url.pathname === '/adapter') return this.route(req, server);
    if (!isLoopback(ip) && !isTailnet(ip)) return new Response('tailnet only', { status: 403 });
    if (!hostAllowed(req.headers.get('host'), this.names)) return unknownHost();
    if (url.pathname === '/ca.crt') return this.caCert();
    if (url.pathname === '/api/health') return Response.json({ ok: true, now: Date.now() });
    if (url.pathname === '/trust') return new Response(this.trustPage(req), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    const host = (req.headers.get('host') ?? url.host).replace(/:\d+$/, '');
    return Response.redirect(`https://${host}:${this.server.port}${url.pathname}${url.search}${url.hash}`, 307);
  }

  private caCert(): Response {
    const ca = this.opts.tls?.ca;
    if (!ca || !existsSync(ca)) return new Response('this hub has no private CA', { status: 404 });
    return new Response(Bun.file(ca), { headers: { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="dither-chat-ca.crt"', 'cache-control': 'no-cache' } });
  }

  private trustPage(req: Request): string {
    const host = (req.headers.get('host') ?? '').replace(/:\d+$/, '');
    const fp = this.opts.tls?.ca && existsSync(this.opts.tls.ca) ? new Bun.CryptoHasher('sha256').update(Buffer.from(readFileSync(this.opts.tls.ca, 'utf8').replace(/-----[^-]+-----|\s/g, ''), 'base64')).digest('hex').toUpperCase().match(/../g)!.join(':') : 'none';
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Trust dither-chat</title>
<style>body{font:16px system-ui;max-width:40em;margin:2em auto;padding:0 1em;line-height:1.5}code{word-break:break-all}</style>
<h1>Trust this hub</h1><p>Installing dither-chat needs HTTPS, and this hub uses a private certificate authority limited to the tailnet.</p>
<ol><li><a href="/ca.crt">Download the certificate</a></li><li>Install it as a trusted CA on this device (steps below)</li><li><a href="https://${host}:${this.server.port}/">Open dither-chat</a> and install it</li></ol>
<p>SHA-256 fingerprint:<br><code>${fp}</code></p>
<ul><li><b>Android:</b> Settings → Security → More security settings → Install from device storage → CA certificate. The exact path varies by vendor; search settings for "CA certificate".</li>
<li><b>iOS:</b> open the download in Safari, Settings → Profile Downloaded → Install, then Settings → General → About → Certificate Trust Settings → enable it. Install with Share → Add to Home Screen.</li>
<li><b>Desktop:</b> see docs/deploy.md for your browser.</li></ul>`;
  }

  private async route(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    const ip = server.requestIP(req)?.address ?? '';

    if (path === '/adapter') {
      if (!isLoopback(ip)) return new Response('adapters connect from localhost only', { status: 403 });
      const accountId = this.sup.authorize(url.searchParams.get('account'), url.searchParams.get('token'));
      if (!accountId) return new Response('bad adapter token', { status: 401 });
      if (server.upgrade(req, { data: { kind: 'adapter', accountId } satisfies AdapterSocketData })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    }

    if (!isLoopback(ip) && !isTailnet(ip)) return new Response('tailnet only', { status: 403 });
    if (!hostAllowed(req.headers.get('host'), this.names)) return unknownHost();

    if (path === '/ca.crt') return this.caCert();

    const who = clientIp(req, ip);
    const https = overHttps(req, ip);
    if (path === '/api/login' || path === '/api/logout') {
      const res = (await this.loginRouter.dispatch(req, url, { who, https })) ?? jsonErr('not found', 404);
      res.headers.set('cache-control', 'no-store');
      return res;
    }
    const me = this.whoIs(req, who);
    if (this.opts.approvals && (path === '/api/approvals' || path.startsWith('/api/approvals/'))) {
      const asker = this.opts.approvals.askers.of(bearerOf(req));
      if (asker) return this.opts.approvals.route(req, url, asker);
    }
    if (path === '/api/health' && !me) return Response.json({ ok: true, now: Date.now() }, { headers: { 'cache-control': 'no-store' } });
    if (!me) {
      const ticketed = (path.startsWith('/media/') || path.startsWith('/emoji/')) && (req.method === 'GET' || req.method === 'HEAD') && ticketGood(this.opts.secret, path, url.searchParams.get('ticket'));
      const dave = (req.method === 'GET' || req.method === 'HEAD') && path.match(DAVE_FILE);
      if (dave) return this.daveFile(dave[1]!, dave[2]!);
      if (!ticketed) {
        if (GATED.test(path)) return this.signIn();
        return this.static(path, req);
      }
    }
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    const socket = req.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const ownPage = me?.kind === 'open' ? sameOriginOpen(req) : me?.kind === 'token' || fromOwnPage(req);
    if ((write || socket) && !ownPage) return new Response(socket ? 'cross-site socket refused' : 'cross-site request refused', { status: 403 });
    if (me?.kind === 'session' && me.refresh !== null) {
      const res = await this.routeIn(req, server, url, path, ip, me);
      res?.headers.append('set-cookie', sessionCookie(cookieOf(req)!, me.refresh, https));
      return res;
    }
    return this.routeIn(req, server, url, path, ip, me);
  }

  private whoIs(req: Request, who: string): Who | null {
    if (this.auth.isToken(bearerOf(req))) return { kind: 'token' };
    if (this.opts.open) return { kind: 'open' };
    const s = this.auth.session(cookieOf(req), who);
    return s ? { kind: 'session', ...s } : null;
  }

  private signIn(): Response {
    const setup = !this.auth.password();
    return Response.json(
      { error: setup ? 'This hub has no password yet: set one with `bun packages/hub/src/cli.ts set-password` (docs/login.md).' : 'Sign in first.', login: true, ...(setup ? { setup: true } : {}) },
      { status: 401, headers: { 'cache-control': 'no-store' } },
    );
  }

  /** Everything behind the login. */
  private async routeIn(req: Request, server: Server<WsData>, url: URL, path: string, ip: string, me: Who | null): Promise<Response | undefined> {
    if (path === '/calendar' || path.startsWith('/calendar/')) {
      const link = this.opts.calendar?.link();
      return link ? link.proxy(req, url) : calendarOff(path);
    }
    if (path === '/api/approvals' || path.startsWith('/api/approvals/')) {
      if (!this.opts.approvals) return Response.json({ error: 'approvals are off on this hub' }, { status: 404 });
      return this.opts.approvals.route(req, url, { admin: true, page: me?.kind === 'session' || me?.kind === 'open' });
    }

    // WebSocket upgrades
    if (path === '/api/live') {
      const resume = liveResume(url, req.headers.get('sec-websocket-protocol'));
      const data: ClientData = resume ? { kind: 'client', resume } : { kind: 'client' };
      if (server.upgrade(req, { data, ...(resume ? { headers: { 'Sec-WebSocket-Protocol': LIVE_RESUME } } : {}) })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    }
    if (path === '/api/call') {
      if (server.upgrade(req, { data: { kind: 'call' } satisfies CallSocketData })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    }
    if (path === '/api/demo/callroom' || path === '/demo/callroom.html') {
      if (!this.store.accounts().some((a) => a.demo)) return new Response('not a demo hub', { status: 404 });
      if (path === '/demo/callroom.html') return new Response(Bun.file(join(import.meta.dir, 'demo-callroom.html')), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
      this.callRoom ??= (await import('./democalls.ts')).demoCallRoom;
      if (server.upgrade(req, { data: { kind: 'callroom' } satisfies CallRoomSocketData })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    }
    let m: RegExpMatchArray | null;
    if (process.env.DITHER_LAB === '1' && req.method === 'POST' && !req.headers.get('origin') && /^(127\.|::1$|::ffff:127\.)/.test(server.requestIP(req)?.address ?? '') && (m = path.match(/^\/api\/lab\/([\w-]+)$/))) {
      const b = await readJsonBody<{ op: string; timeout?: number }>(req, undefined, { requireObject: true });
      try {
        return Response.json({ ok: true, result: await this.sup.command(m[1]!, { t: 'lab', lab: b, timeout: b.timeout }, (b.timeout ?? 30_000) + 5000) });
      } catch (e: any) {
        return Response.json({ ok: false, error: String(e?.message ?? e) });
      }
    }
    if ((m = path.match(/^\/api\/call\/([\w-]+)\/voice$/))) return this.calls.upgradeVoice(req, server, m[1]!, url);
    if ((m = path.match(/^\/api\/liveview\/([\w-]+)$/))) {
      const lvUrl = this.sup.liveViewUrl?.(m[1]!) ?? null;
      const acc = this.store.account(m[1]!);
      const lv = !lvUrl && acc?.live_view ? (JSON.parse(acc.live_view) as { vncSocket?: unknown }) : null;
      if (!lvUrl && (typeof lv?.vncSocket !== 'string' || !lv.vncSocket.startsWith('/'))) return new Response('no live view for this account', { status: 404 });
      const proto = req.headers.get('sec-websocket-protocol');
      const headers = proto?.split(',').map((s) => s.trim()).includes('binary') ? { 'Sec-WebSocket-Protocol': 'binary' } : undefined;
      const data: LiveViewData = lvUrl ? { kind: 'liveview', accountId: m[1]!, url: lvUrl, queue: [], queuedBytes: 0 } : { kind: 'liveview', accountId: m[1]!, socket: lv!.vncSocket as string, queue: [], queuedBytes: 0 };
      if (server.upgrade(req, { data, headers })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    }

    // Non-API media & voice files
    if ((m = path.match(DAVE_FILE))) return this.daveFile(m[1]!, m[2]!);
    if ((m = path.match(/^\/voice\/sounds\/([a-z0-9_]{1,40})\.mp3$/))) return this.callSound(m[1]!);
    if ((m = path.match(/^\/media\/([\w-]+)\/([\w-]+)$/))) return this.media(m[1]!, m[2]!, url.searchParams.get('a'), takesJxl(req), url.searchParams.get('as'), url.searchParams.get('name'));
    if ((m = path.match(/^\/emoji\/discord\/(\d+)(\.animated)?$/))) return this.fetchMedia(discordEmojiUrl(m[1]!, !!m[2]), null);

    if (path.startsWith('/api/')) {
      return (await API_ROUTER.dispatch(req, url, this.routeContext(me, ip))) ?? jsonErr('not found', 404);
    }
    return this.static(path, req);
  }

  /** At most 60 of the page's error reports a minute from one address. */
  private readonly errorCap = new PerClientCap(60, 60_000);
  /** Answers given, per second, to judge the page's reports of a hub it could not reach (errors.ts lossCovered). */
  readonly answers = new AnswerClock();

  private async clientError(req: Request, ip: string): Promise<Response> {
    const body = await readJsonBody<unknown>(req, 16_384, { allowEmpty: false });
    const r = clientReport(body);
    if (!r) return Response.json({ error: 'Send { name, message, stack, where, status?, version }, where a route template like #/chat/:id' }, { status: 400 });
    if (!this.errorCap.take(ip)) return Response.json({ error: 'too many reports' }, { status: 429 });
    const covered = lossCovered(r.extra, this.answers, Date.now());
    if (covered) {
      console.log(`errors: a device lost the hub for ${Math.round(Number(r.extra?.lostMs) / 1000)} s, not written: ${covered === 'restarted' ? 'the hub restarted meanwhile' : 'the hub answered others meanwhile'}`);
      return new Response(null, { status: 204 });
    }
    reportError(r);
    return new Response(null, { status: 204 });
  }

  private chatRoute(chatId: string, b: Pick<P.ScheduleBody, 'route' | 'accountId' | 'replyTo'>): { conversationId: string; accountId: string } | string {
    const s = this.store;
    const ref = chatRef(s, chatId);
    if (!ref) return 'no such chat';
    if (b.route?.conversationId && isEmailRoute({ conversationId: b.route.conversationId })) return 'mail is sent through /api/mail/send';
    const routes = chatRoutes(s, ref).filter((r) => !isEmailRoute(r));
    const asked = b.route ? routes.find((r) => r.conversationId === b.route!.conversationId) : undefined;
    if (b.route && !asked) return 'that is not a route of this chat';
    const replied = !asked && b.replyTo ? s.one<{ conversation_id: string }>('SELECT conversation_id FROM message WHERE id = ?', b.replyTo) : null;
    const replyRoute = replied ? routes.find((r) => r.conversationId === replied.conversation_id) : undefined;
    const r = asked ?? replyRoute ?? defaultRoute(s, chatIdOf(ref), routes);
    if (!r) return 'nowhere to send this';
    // Choose the conversation first. An explicit sender may only select a route within it.
    const accountId = b.route?.accountId ?? b.accountId ?? r.accountId;
    if (b.accountId != null && accountId !== b.accountId) return 'The sending account does not match the route';
    if (!routes.some((v) => v.conversationId === r.conversationId && v.accountId === accountId)) return 'that is not a route of this chat';
    return { conversationId: r.conversationId, accountId };
  }

  private readConversation(conversationId: string, upToTs?: number) {
    const s = this.store;
    const targets = s.markRead(conversationId, upToTs ?? { allAt: this.opts.clock?.now() ?? Date.now() });
    const conv = s.nativeOf('conversation', conversationId);
    for (const t of requestHeld(s.db, conversationId) || isFeed(s.db, conversationId) ? [] : targets) {
      if (conv && t.upTo && this.sup.online(t.accountId))
        this.sup.command(t.accountId, { t: 'markRead', conversation: conv.nativeId, upTo: t.upTo }).catch(() => {});
    }
  }

  private async queueSend(conversationId: string, b: QueueBody): Promise<Response> {
    const bad = (msg: string, status = 400) => Response.json({ error: msg }, { status });
    if (!this.store.nativeOf('conversation', conversationId)) return bad('no such conversation', 404);
    const known = this.queue.get(b.clientId);
    if (!known) {
      // Only a new send without a sender may choose a default. Queue the resolved route even if it waits.
      const accountId = b.accountId ?? this.pickAccount(conversationId);
      if (accountId == null) return bad('no connected account can send here', 409);
      if (!accountId || typeof accountId !== 'string') return bad('Invalid sending account', 409);
      const refused = this.sendRefusal(conversationId, accountId);
      if (refused) return bad(refused, 409);
      b = { ...b, accountId };
    }
    let row: P.SendRow;
    try {
      row = this.queue.accept(conversationId, b, { answered: b.ack !== 'hub' });
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
    if (b.ack === 'hub') return Response.json({ ok: true, queued: true, row } satisfies P.SendAccepted);
    return this.queue.answer(row.clientId);
  }

  private shown(conversationId: string, now = Date.now()): boolean {
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (w && now - w.at <= 2 * WATCH_EVERY && w.conversationIds.includes(conversationId)) return true;
    }
    return false;
  }

  private heldTold(row: P.SendRow) {
    const s = this.store;
    const conv = s.conversationViews([row.conversationId])[0];
    const where = conv?.name ? ` to ${conv.name}` : '';
    const n = row.hold?.count ?? 0;
    const last = row.hold?.ids.at(-1);
    this.opts.onSendHeld?.({
      title: `Your message${where} is waiting`,
      body: `${n} new message${n === 1 ? '' : 's'} came in since you wrote "${row.body.slice(0, 80)}". Open the chat to send it, change it or cancel it.`,
      conversationId: row.conversationId,
      messageId: last ?? '',
    });
  }

  /** A confirm-before-sending scheduled/auto send is ready: notify devices using the held-send pipeline. */
  private scheduledReady(v: P.ScheduledSendView, triggerMessageId?: string) {
    const conv = this.store.conversationViews([v.conversationId])[0];
    const where = conv?.name ? ` to ${conv.name}` : '';
    this.opts.onSendHeld?.({
      title: `Scheduled message${where} is ready`,
      body: `${v.note ?? 'Ready to send'} — “${v.body.slice(0, 80)}”.`,
      conversationId: v.conversationId,
      messageId: triggerMessageId ?? '',
    });
  }

  private sendNow(conversationId: string, b: SendBody): Promise<Response>;
  private sendNow(conversationId: string, b: SendBody, hold: () => boolean): Promise<Response | null>;
  private async sendNow(conversationId: string, b: SendBody, hold?: () => boolean): Promise<Response | null> {
    const s = this.store;
    const ok = (x: unknown) => Response.json(x);
    const bad = (msg: string, status = 400) => Response.json({ error: msg }, { status });
    const ids = b.attachments ?? [];
    const sticker = typeof b.sticker === 'string' && b.sticker ? b.sticker.slice(0, 128) : undefined;
    if (!b.body?.trim() && !ids.length && !sticker) return bad('empty message');
    const conv = s.nativeOf('conversation', conversationId);
    if (!conv) return bad('no such conversation', 404);
    // Both queue and schedule have chosen the sender. Old unbound rows need a new user choice.
    const accountId = b.accountId;
    if (!accountId) return bad('No sender saved for this message. Choose an account and send it again.', 409);
    const refused = this.sendRefusal(conversationId, accountId);
    if (refused) return bad(refused, 409);
    const replyTo = b.replyTo ? s.nativeOf('message', b.replyTo)?.nativeId : undefined;
    let files = this.uploads.get(ids);
    if (!files) return bad('that upload has expired, attach the file again', 410);
    if (files.length && conv.network !== 'email') files = await this.uploads.common(files, await this.jxlTools());
    const acc = s.account(accountId);
    if (!acc) return bad('The sending account was removed', 409);
    const accCaps = JSON.parse(acc.capabilities) as P.Capability[];
    const name = NETWORK_META[conv.network].name;
    if (files.length) {
      const limit = s.effectiveAttachmentLimit(conversationId, accountId) ?? ATTACHMENT_LIMITS[conv.network];
      if (!accCaps.includes('sendMedia')) return bad(`${acc.label} cannot send files on ${name}`, 409);
      if (files.length > limit.files) return bad(`${name} takes ${limit.files} files at a time`, 413);
      if (files.some((f) => f.size > limit.bytes)) return bad(`${name} takes files up to ${formatLimitMb(limit.bytes)}`, 413);
    }
    const can = accCaps;
    if (b.silent === true && !can.includes('silentSend')) return bad(`${acc.label} cannot send silently on ${name}`, 409);
    const noPing = b.mentionReplied === false && !!replyTo;
    if (noPing && !can.includes('replyMention')) return bad(`${acc.label} cannot reply without a ping on ${name}`, 409);
    const extras = { ...(b.silent === true ? { silent: true } : {}), ...(noPing ? { mentionReplied: false } : {}) };
    const media = sendMediaProblem({ sticker, files: files.length, voice: b.voice, viewOnce: b.viewOnce === true }, accCaps, `${acc.label} on ${name}`);
    if (media.error) return bad(media.error, 409);
    if (media.voice) files = files.map((f, i) => (i === 0 ? { ...f, voice: media.voice } : f));
    if (b.gif === true && files.length === 1 && !media.voice && can.includes('sendGifs')) files = [{ ...files[0]!, gif: true }];
    const text = lowerForSend(s, conversationId, accCaps, b.body ?? '');
    const previewMode = linkPreviewMode(acc.network, can);
    const preview = previewMode === 'attach' && !files.length && !sticker && !b.noPreview ? await this.previews.forSend(acc, text).catch(() => null) : null;
    let result: unknown;
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const sendTimeout = files.length ? Math.min(600_000, Math.max(180_000, 60_000 + Math.ceil(totalBytes / (128 * 1024)) * 1000)) : undefined;
    s.beginSend(conversationId);
    let messageId: string | undefined;
    try {
      // Preparing files and link previews can yield while the sender leaves the chat.
      const blocked = this.sendRefusal(conversationId, accountId);
      if (blocked) return bad(blocked, 409);
      if (hold?.()) return null;
      try {
        result = await this.sup.command(
          accountId,
          { t: 'send', conversation: conv.nativeId, body: text, replyTo, ...(files.length ? { attachments: files } : {}), ...(preview ? { preview } : {}), ...(sticker ? { sticker } : {}), ...(media.viewOnce ? { viewOnce: true } : {}), ...extras },
          sendTimeout,
        );
      } catch (e) {
        // Only the account boundary can distinguish a refusal from a lost answer. A later hub fault
        // (recording the echo or cleaning up) must leave the scheduled batch in doubt.
        if (unknownOutcome(e)) throw e;
        return bad((e as Error)?.message || String(e), 500);
      }
      const native = (result as { nativeId?: unknown } | undefined)?.nativeId;
      messageId = typeof native === 'string' && native ? hubId('msg', conv.network, native) : undefined;
      if (messageId) s.recordSentHere(messageId);
      // Use this send's id even if the message event hasn't arrived. A removal failure must never retry the send.
      if (b.noPreview && previewMode === 'remove' && firstLink(text, conv.network)) {
        const warn = () => {
          if (!this.stopped) this.opts.onPreviewFailure?.(conversationId, messageId, name);
        };
        if (messageId && typeof native === 'string') {
          void this.sendExtras.suppressEmbeds(accountId, messageId, { conversation: conv.nativeId, message: native, body: text }).catch(warn);
        } else warn();
      }
    } finally {
      s.endSend(conversationId);
      if (preview?.image) rmSync(preview.image, { force: true });
      if (!s.dirty.empty) this.flush();
    }
    if (!b.keepUploads) this.uploads.remove(ids);
    if (messageId && typeof b.clientId === 'string' && b.clientId && !b.clientId.startsWith('hub-')) {
      s.dirty.extra.push({ t: 'sent', conversationId, clientId: b.clientId.slice(0, 64), messageId });
      this.flush();
    }
    return ok({ ok: true, accountId, result, ...(messageId ? { messageId } : {}) } satisfies P.SendResult);
  }

  typing(conversationId: string, requested: string | undefined, stop: boolean): { sent: boolean; accountId?: string; why?: string } {
    if (!stop && !this.store.privacy().shareTyping) return { sent: false, why: 'off' };
    if (requestHeld(this.store.db, conversationId)) return { sent: false, why: 'a message request' };
    if (isFeed(this.store.db, conversationId)) return { sent: false, why: 'notifications' };
    const conv = this.store.nativeOf('conversation', conversationId);
    const accountId = conv && this.pickAccount(conversationId, requested);
    if (!conv || !accountId || !this.sup.online(accountId)) return { sent: false, why: 'no connected account' };
    const acc = this.store.account(accountId)!;
    if (!(JSON.parse(acc.capabilities) as P.Capability[]).includes('typing')) return { sent: false, why: 'not on this network' };
    if (this.sendRefusal(conversationId, accountId)) return { sent: false, why: 'cannot write here' };
    if (!this.typingGate.allow(accountId, conversationId, stop)) return { sent: false, why: 'throttled' };
    this.sup.command(accountId, { t: 'typing', conversation: conv.nativeId, ...(stop ? { stop: true } : {}) }, 15_000).catch(() => {});
    return { sent: true, accountId };
  }

  viewed(messageId: string): { sent: boolean; why?: string } {
    const s = this.store;
    const row = s.db.query('SELECT conversation_id, native_id, author_id FROM message WHERE id = ?').get(messageId) as { conversation_id: string; native_id: string; author_id: string | null } | null;
    if (!row) return { sent: false, why: 'no such message' };
    if (s.isSelf(row.author_id)) return { sent: false, why: 'your own' };
    if (this.viewedSent.has(messageId)) return { sent: false, why: 'already' };
    if (requestHeld(s.db, row.conversation_id)) return { sent: false, why: 'a message request' };
    const conv = s.nativeOf('conversation', row.conversation_id);
    const accountId = conv && this.pickAccount(row.conversation_id);
    if (!conv || !accountId || !this.sup.online(accountId)) return { sent: false, why: 'no connected account' };
    if (!(JSON.parse(s.account(accountId)!.capabilities) as P.Capability[]).includes('viewed')) return { sent: false, why: 'not on this network' };
    this.viewedSent.add(messageId);
    if (this.viewedSent.size > 5000) this.viewedSent.delete(this.viewedSent.values().next().value!);
    this.sup.command(accountId, { t: 'viewed', conversation: conv.nativeId, message: row.native_id }, 30_000).catch(() => {});
    return { sent: true };
  }

  async resetSession(conversationId: string, requested?: string): Promise<{ ok: true } | { error: string; status: number }> {
    const s = this.store;
    const c = s.conversationView(conversationId);
    const conv = s.nativeOf('conversation', conversationId);
    if (!c || !conv) return { error: 'no such conversation', status: 404 };
    if (c.shape !== 'direct') return { error: 'Only a conversation with one person has a secure session to reset', status: 400 };
    if (requestHeld(s.db, conversationId)) return { error: 'Accept the message request first', status: 409 };
    const accountId = this.pickAccount(conversationId, requested);
    if (!accountId || !this.sup.online(accountId)) return { error: 'no connected account can do that here', status: 409 };
    if (!(JSON.parse(s.account(accountId)!.capabilities) as P.Capability[]).includes('resetSession')) return { error: `Resetting the session is not built for ${NETWORK_META[conv.network].name}`, status: 409 };
    try {
      await this.sup.command(accountId, { t: 'resetSession', conversation: conv.nativeId }, 60_000);
      return { ok: true };
    } catch (e) {
      return { error: `The network refused it: ${(e as Error).message}`, status: 502 };
    }
  }

  private resolveTransformTarget(b: { targetBytes?: number; conversationId?: string; accountId?: string }): number | null {
    if (typeof b.targetBytes === 'number' && Number.isFinite(b.targetBytes) && b.targetBytes > 0) return Math.floor(b.targetBytes);
    if (typeof b.conversationId === 'string' && b.conversationId) {
      const accountId = typeof b.accountId === 'string' && b.accountId ? b.accountId : this.pickAccount(b.conversationId);
      const lim = this.store.effectiveAttachmentLimit(b.conversationId, accountId);
      if (lim && lim.bytes > 0) return lim.bytes;
    }
    return null;
  }

  private serveUploadFile(req: Request, id: string): Response {
    const f = this.uploads.file(id);
    if (!f) return Response.json({ error: 'upload not found or still uploading' }, { status: 404 });
    const head = new Uint8Array(64);
    const fd = openSync(f.path, 'r');
    let n = 0;
    try {
      n = readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    const mime = sniffMime(head.subarray(0, n)) ?? f.mime;
    const headers: Record<string, string> = {
      ...mediaHeaders(f.name, id, mime),
      'cache-control': 'private, no-store',
      'accept-ranges': 'bytes',
    };
    const file = Bun.file(f.path);
    const range = req.headers.get('range');
    if (range) {
      const rm = range.match(/^bytes=(\d*)-(\d*)$/);
      if (!rm || (!rm[1] && !rm[2])) {
        return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${f.size}` } });
      }
      const start = rm[1] ? Number(rm[1]) : Math.max(0, f.size - Number(rm[2]));
      const end = rm[1] ? (rm[2] ? Math.min(f.size - 1, Number(rm[2])) : f.size - 1) : f.size - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= f.size || end < start) {
        return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${f.size}` } });
      }
      const len = end - start + 1;
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${start}-${end}/${f.size}`, 'content-length': String(len) },
      });
    }
    return new Response(file, { status: 200, headers: { ...headers, 'content-length': String(f.size) } });
  }

  private checkAttachments(conversationId: string, requested: string | undefined, ids: string[], checkCount: boolean): { error: string; status: number } | null {
    if (!ids.length) return null;
    const conv = this.store.nativeOf('conversation', conversationId);
    if (!conv) return null;
    const accountId = requested ?? this.pickAccount(conversationId);
    const limit = this.store.effectiveAttachmentLimit(conversationId, accountId) ?? ATTACHMENT_LIMITS[conv.network];
    const name = NETWORK_META[conv.network].name;
    if (checkCount && ids.length > limit.files) return { error: `${name} takes ${limit.files} files at a time`, status: 413 };
    for (const id of ids) {
      const st = this.uploads.state(id);
      if (st && st.size > limit.bytes) return { error: `${name} takes files up to ${formatLimitMb(limit.bytes)}`, status: 413 };
    }
    return null;
  }

  private sendRefusal(conversationId: string, accountId: string | null): string | null {
    if (requestHeld(this.store.db, conversationId)) return 'Accept the message request first';
    const feed = feedRefusalFor(this.store.db, conversationId);
    if (feed) return feed;
    const c = this.store.conversationView(conversationId);
    if (!c) return 'No such conversation';
    if (accountId && !c.vantages.some((v) => v.accountId === accountId)) return 'The sending account is no longer in this conversation';
    const acc = accountId ? this.store.account(accountId) : null;
    return sendBlocker(c, acc ? this.store.accountView(acc) : null);
  }

  replyFields(conversationId: string, messageId: string): { canReply?: true; replyTo?: string } {
    if (this.sendRefusal(conversationId, this.pickAccount(conversationId))) return {};
    return this.store.conversationView(conversationId)?.shape === 'direct' ? { canReply: true } : { canReply: true, replyTo: messageId };
  }

  private pickAccount(conversationId: string, requested?: string): string | null {
    return pickAccount(this.store, (a) => this.sup.online(a), conversationId, requested);
  }

  // ---------------------------------------------------------------- voice crypto

  private daveRoot(): string {
    return process.env.DITHER_DAVE_DIR ?? join(this.opts.dataDir, 'dave');
  }

  private daveCurrent(): Response {
    const file = join(this.daveRoot(), 'current.json');
    if (!existsSync(file)) return Response.json({ error: 'No DAVE library yet. Run: bun scripts/dave/update.ts --root ' + this.daveRoot() }, { status: 404 });
    const cur = JSON.parse(readFileSync(file, 'utf8')) as { dir: string; build?: string; maxProtocolVersion?: number };
    const id = cur.dir.split('/').filter(Boolean).pop()!;
    return Response.json({ id, build: cur.build ?? null, maxProtocolVersion: cur.maxProtocolVersion ?? null, module: `/voice/dave/${id}/libdave.mjs` }, { headers: { 'cache-control': 'no-cache' } });
  }

  private daveFile(id: string, name: string): Response {
    const file = join(this.daveRoot(), id, name);
    if (!existsSync(file)) return new Response('not found', { status: 404 });
    return new Response(Bun.file(file), {
      headers: {
        'content-type': name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8',
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  }

  private callSounds(): Response {
    const file = join(this.daveRoot(), 'sounds', 'sounds.json');
    const names = existsSync(file) ? ((JSON.parse(readFileSync(file, 'utf8')) as { sounds?: Record<string, unknown> }).sounds ?? {}) : {};
    return Response.json({ sounds: Object.keys(names).filter((n) => /^[a-z0-9_]{1,40}$/.test(n)) }, { headers: { 'cache-control': 'no-cache' } });
  }

  private callSound(name: string): Response {
    const file = join(this.daveRoot(), 'sounds', `${name}.mp3`);
    if (!existsSync(file)) return new Response('not found', { status: 404 });
    return new Response(Bun.file(file), { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400' } });
  }

  // ---------------------------------------------------------------- media

  private async postFiles(ids: string[]): Promise<P.OutgoingAttachment[] | null> {
    const f = this.uploads.get(ids);
    return f && this.uploads.common(f, await this.jxlTools());
  }

  private validMediaSig(sig: string, raw: string, accountId: string | null): boolean {
    const want = Buffer.from(createHmac('sha256', this.opts.secret).update(`${raw}|${accountId ?? ''}`).digest('base64url').slice(0, 16));
    const got = Buffer.from(sig);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private async media(sig: string, b64: string, accountId: string | null, jxl = false, as: string | null = null, name: string | null = null): Promise<Response> {
    const raw = Buffer.from(b64, 'base64url').toString('utf8');
    if (!this.validMediaSig(sig, raw, accountId)) return new Response('bad signature', { status: 403 });
    if (as !== null) return this.mediaAs(raw, accountId, as, name, jxl);
    return this.fetchMedia(raw, accountId, undefined, jxl);
  }

  private keptFile(raw: string): { src: string; key: string; type: string; packed: boolean; base: string } | null {
    const key = mediaKey(raw);
    const file = join(this.opts.dataDir, 'media-cache', key);
    if (raw.startsWith('file://')) {
      const p = normalize(decodeURIComponent(raw.slice('file://'.length)));
      if (resolve(p).startsWith(resolve(this.opts.dataDir) + '/')) return existsSync(p) && statSync(p).isFile() ? { src: p, key, type: this.diskType(p, key), packed: false, base: file } : null;
    }
    if (!existsSync(file + '.mime')) return null;
    const type = this.trueType(key, readFileSync(file + '.mime', 'utf8'));
    if (existsSync(file)) return { src: file, key, type, packed: false, base: file };
    if (existsSync(file + '.jxl')) return { src: file + '.jxl', key, type, packed: true, base: file };
    return null;
  }

  private diskType(p: string, key: string): string {
    const f = Bun.file(p);
    const named = f.type.split(';')[0]!;
    if (named !== 'application/octet-stream') return f.type;
    const fd = openSync(p, 'r');
    const head = new Uint8Array(16);
    try {
      readSync(fd, head, 0, 16, 0);
    } finally {
      closeSync(fd);
    }
    return sniffMime(head) ?? this.trueType(key, named);
  }

  private async mediaAs(raw: string, accountId: string | null, as: string, name: string | null, jxl: boolean): Promise<Response> {
    if (as !== 'info' && !['original', 'jxl', 'png', 'jpeg'].includes(as)) return new Response('as: info, original, jxl, png or jpeg', { status: 400 });
    let k = this.keptFile(raw);
    if (!k) {
      const res = await this.fetchMedia(raw, accountId, undefined, true);
      await res.body?.cancel().catch(() => {});
      if (!res.ok) return new Response('not found', { status: res.status });
      k = this.keptFile(raw);
      if (!k) return new Response('not kept', { status: 404 });
    }
    const essence = k.type.split(';')[0]!.trim().toLowerCase();
    const forms = downloadsAs(essence);
    if (as === 'info') {
      const kept = statSync(k.src).size;
      const known = k.packed ? (this.store.db.query('SELECT size FROM media_info WHERE key = ?').get(k.key) as { size: number } | null) : null;
      const sent = k.packed ? (jxl ? JXL : essence) : essence === JXL && !jxl ? null : essence;
      const body = { type: essence, size: k.packed ? (known?.size ?? null) : kept, kept: { type: k.packed ? JXL : essence, size: kept }, sent, as: forms };
      return Response.json(body, { headers: { 'cache-control': 'no-store', ...SAFE_HEADERS } });
    }
    if (!forms.includes(as as DownloadAs)) return new Response(`a ${essence} file is not offered as ${as}`, { status: 400 });
    const send = (body: BodyInit, mime: string) =>
      new Response(body, { headers: { ...mediaHeaders(raw, k.key, mime), 'content-disposition': downloadDisposition(raw, k.key, mime, name) } });
    if (as === 'original') {
      if (!k.packed) return send(Bun.file(k.src), k.type);
      const r = await this.jxlServe.rebuilt(k.key, k.src);
      return r ? send(Buffer.from(r.bytes), r.mime) : new Response('this picture could not be rebuilt', { status: 503 });
    }
    if (as === 'jxl' && k.packed) return send(Bun.file(k.src), JXL);
    const r = await this.jxlServe.as(k.key, k.src, k.packed ? JXL : essence, as as Exclude<DownloadAs, 'original'>, k.base);
    return r ? send(Buffer.from(r.bytes), r.mime) : new Response('this picture could not be converted', { status: 503 });
  }

  private trueType(key: string, stored: string): string {
    if (!genericType(stored)) return stored;
    const r = this.store.db.query('SELECT mime FROM media_info WHERE key = ?').get(key) as { mime: string } | null;
    return r?.mime ?? stored;
  }

  private async archiveOne(url: string, accountId: string | null, from?: string): Promise<boolean> {
    const res = await this.fetchMedia(url, accountId, from, true);
    await res.body?.cancel().catch(() => {});
    return res.ok;
  }

  async warm(paths: (string | undefined | null)[], ms = 3000): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const p of new Set(paths)) {
      const m = p?.match(/^\/media\/([^/?]+)\/([^/?]+)(?:\?a=([^&]+))?$/);
      if (!m) continue;
      const raw = Buffer.from(m[2]!, 'base64url').toString('utf8');
      const acc = m[3] ? decodeURIComponent(m[3]) : null;
      if (!this.validMediaSig(m[1]!, raw, acc)) continue;
      jobs.push(this.archiveOne(raw, acc).catch(() => false));
    }
    if (!jobs.length) return;
    let timer: Timer | undefined;
    await Promise.race([Promise.all(jobs), new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  private async mediaBytes(raw: string, accountId: string | null): Promise<{ bytes: Uint8Array; mime: string } | null> {
    const data = raw.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
    if (data) return { mime: data[1] ?? 'application/octet-stream', bytes: data[2] ? Buffer.from(data[3]!, 'base64') : new TextEncoder().encode(decodeURIComponent(data[3]!)) };
    const res = await this.fetchMedia(raw, accountId);
    if (!res.ok) return null;
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  private async refreshUrls(accountId: string, urls: string[]): Promise<Map<string, string>> {
    if (this.store.account(accountId)?.network !== 'discord') throw new Error('not a Discord account');
    const r = await this.sup.command<{ refreshed?: { original: string; refreshed: string }[] }>(accountId, { t: 'action', action: 'refreshUrls', args: { urls } }, 90_000);
    if (!Array.isArray(r?.refreshed)) throw new Error('the extractor cannot refresh links');
    return new Map(r.refreshed.map((x) => [x.original, x.refreshed]));
  }

  private async fetchMedia(raw: string, accountId: string | null, from?: string, jxl = false): Promise<Response> {
    const cacheDir = join(this.opts.dataDir, 'media-cache');
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const key = new Bun.CryptoHasher('sha256').update(raw).digest('hex');
    const file = join(cacheDir, key);
    if (existsSync(file + '.mime') && (existsSync(file) || existsSync(file + '.jxl'))) {
      try {
        const t = new Date();
        utimesSync(existsSync(file) ? file : file + '.jxl', t, t);
      } catch {}
      return this.serveKept(file, key, raw, this.trueType(key, readFileSync(file + '.mime', 'utf8')), jxl);
    }

    let bytes: Uint8Array;
    let mime = 'application/octet-stream';
    if (raw.startsWith('https://') || raw.startsWith('http://')) {
      if (!from && accountId && MediaArchiver.expired(raw))
        from = await this.refreshUrls(accountId, [raw])
          .then((m) => m.get(raw) ?? [...m.entries()].find(([o]) => linkPath(o) === linkPath(raw))?.[1])
          .catch(() => undefined);
      const r = await fetchPublicToFile(from ?? raw, file);
      if (!r.ok) return new Response(r.error, { status: r.status });
      writeFileSync(file + '.mime', r.mime, { mode: 0o600 });
      return this.serveKept(file, key, raw, r.mime, jxl);
    } else if (raw.startsWith('file://') && resolve(normalize(decodeURIComponent(raw.slice('file://'.length)))).startsWith(resolve(this.opts.dataDir) + '/')) {
      const p = normalize(decodeURIComponent(raw.slice('file://'.length)));
      if (!existsSync(p) || !statSync(p).isFile()) return new Response('not found', { status: 404 });
      const f = Bun.file(p);
      const type = this.diskType(p, key);
      const common = !jxl && type.split(';')[0] === JXL ? await this.jxlServe.common(key, p) : null;
      if (common) return new Response(Buffer.from(common.bytes), { headers: mediaHeaders(raw, key, common.mime) });
      return new Response(f, { headers: mediaHeaders(raw, key, type) });
    } else {
      if (!accountId) return new Response('no account to resolve media', { status: 404 });
      const r = await this.sup.command<{ mime: string; base64: string }>(accountId, { t: 'fetchMedia', url: raw }, 30_000).catch(() => null);
      if (!r) return new Response('adapter could not fetch media', { status: 502 });
      mime = r.mime;
      bytes = Buffer.from(r.base64, 'base64');
    }
    writeFileSync(file, bytes, { mode: 0o600 });
    writeFileSync(file + '.mime', mime, { mode: 0o600 });
    return this.serveKept(file, key, raw, mime, jxl);
  }

  private async serveKept(file: string, key: string, raw: string, type: string, jxl: boolean): Promise<Response> {
    const headers = (mime: string) => mediaHeaders(raw, key, mime);
    const essence = type.split(';')[0]!.trim().toLowerCase();
    if (!existsSync(file) && existsSync(file + '.jxl')) {
      if (jxl) return new Response(Bun.file(file + '.jxl'), { headers: headers(JXL) });
      const r = await this.jxlServe.rebuilt(key, file + '.jxl');
      return r ? new Response(Buffer.from(r.bytes), { headers: headers(r.mime) }) : new Response('this picture could not be rebuilt', { status: 503 });
    }
    if (essence === JXL && !jxl) {
      const r = await this.jxlServe.common(key, file);
      if (r) return new Response(Buffer.from(r.bytes), { headers: headers(r.mime) });
    }
    if (!PACKED_TYPES.has(essence)) return new Response(Bun.file(file), { headers: headers(type) });
    try {
      return new Response(readFileSync(file), { headers: headers(type) });
    } catch (e) {
      if (existsSync(file + '.jxl')) return this.serveKept(file, key, raw, type, jxl);
      throw e;
    }
  }

  // ---------------------------------------------------------------- static PWA

  private async swapWeb(req: Request, me: Who | null): Promise<Response> {
    if (me?.kind !== 'token') return Response.json({ error: 'the service token only' }, { status: 403 });
    const { dir } = await readJsonBody<{ dir?: unknown }>(req, undefined, { requireObject: true });
    const next = typeof dir === 'string' ? webDirBeside(this.opts.webDist, dir) : null;
    if (!next) return Response.json({ error: 'not the web build of a release beside this one' }, { status: 400 });
    const was = this.webDir;
    this.webDir = next;
    if (next !== was) {
      console.log(`web build: now ${next}`);
      void this.packed.packAll(next);
      const frame = JSON.stringify([{ t: 'webBuild' } satisfies P.ClientEvent]);
      this.sendToClients(frame);
    }
    return Response.json({ ok: true, dir: next });
  }

  private webDir: string | null = null;

  private static(path: string, req: Request): Response {
    const root = this.webDir ?? resolve(this.opts.webDist);
    const candidate = resolve(join(root, normalize(decodeURIComponent(path))));
    if (candidate.startsWith(root) && existsSync(candidate) && statSync(candidate).isFile()) {
      const immutable = path.startsWith('/assets/');
      return this.webFile(req, candidate, {
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...(path.endsWith('.webmanifest') ? { 'content-type': 'application/manifest+json' } : {}),
      });
    }
    if (path.startsWith('/assets/')) return new Response('not found', { status: 404 });
    const index = join(root, 'index.html');
    if (existsSync(index)) return this.webFile(req, index, { 'cache-control': 'no-cache', 'content-type': 'text/html; charset=utf-8' });
    return new Response('dither-chat hub is running; the web app has not been built yet (bun run web:build).', { status: 200 });
  }

  readonly packed = new PackedFiles();

  private webFile(req: Request, file: string, headers: Record<string, string>): Response {
    const f = Bun.file(file);
    if (req.method === 'GET' && !req.headers.has('range') && pickEncoding(req.headers.get('accept-encoding')) === 'zstd') {
      const st = statSync(file);
      const body = this.packed.get(file, st.size, st.mtimeMs);
      if (body) return new Response(body, { headers: { 'content-type': f.type, ...headers, 'content-encoding': 'zstd', vary: 'accept-encoding' } });
    }
    return new Response(f, { headers });
  }

  notify(ev: Extract<P.ClientEvent, { t: 'notify' }>) {
    this.store.dirty.extra.push(ev);
  }

  private clientSaid(ws: ServerWebSocket<ClientData>, msg: string, now = Date.now()) {
    let m: Partial<P.ClientWatching> | Partial<P.ClientRecovery>;
    try {
      m = JSON.parse(msg);
    } catch {
      return;
    }
    if (m?.t === 'recovery') return recordRecovery(ws.data, m);
    if (m?.t !== 'watching' || !Array.isArray(m.conversationIds)) return;
    const ids = m.conversationIds.filter((x): x is string => typeof x === 'string').slice(0, 20);
    const active = typeof m.active === 'boolean' ? m.active : ids.length > 0;
    const present = typeof m.present === 'boolean' ? m.present || active : active;
    const label = String(m.label ?? '').slice(0, 100);
    const device = typeof m.device === 'string' && m.device ? m.device.slice(0, 64) : null;
    if (device) ws.data.device = device;
    ws.data.watching = active || present || ids.length ? { device, label, phone: PHONE.test(label), active, present, conversationIds: ids, at: now } : undefined;
    this.watchChanged();
  }

  /** A chat changed its read position, or desktop presence changed (no tag). */
  notificationChanged?: (tag?: string) => void;

  private watchChanged() {
    this.queue.watchChanged();
    this.notificationChanged?.();
  }

  hasDevice(device: string): boolean {
    for (const ws of this.clients) if (ws.data.device === device) return true;
    return false;
  }

  /** Active app use only. Desktop presence can also mean working in some other application. */
  usingChat(now: number): boolean {
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (w?.active && now - w.at <= 2 * WATCH_EVERY) return true;
    }
    return false;
  }

  /** If no more heartbeats arrive, the last currently present desktop goes idle at this time. */
  desktopIdleAt(now: number) {
    let at = now;
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (w && !w.phone && w.present) at = Math.max(at, w.at + (w.active ? 2 * WATCH_EVERY : PRESENT_STALE_MS) + 1);
    }
    return at;
  }

  presence(now = Date.now()): { desktops: number; phones: number } {
    let desktops = 0;
    let phones = 0;
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (!w) continue;
      if (w.phone) {
        if (w.active && now - w.at <= 2 * WATCH_EVERY) phones++;
      } else {
        const fresh = w.active ? now - w.at <= 2 * WATCH_EVERY : w.present && now - w.at <= PRESENT_STALE_MS;
        if (fresh) desktops++;
      }
    }
    return { desktops, phones };
  }

  watched(conversationId: string, now = Date.now()): boolean {
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (w && w.active && !w.phone && now - w.at <= 2 * WATCH_EVERY && w.conversationIds.includes(conversationId)) return true;
    }
    return false;
  }

  watchedOnPhone(conversationId: string, now = Date.now()): boolean {
    for (const ws of this.clients) {
      const w = ws.data.watching;
      if (w && w.active && w.phone && now - w.at <= 2 * WATCH_EVERY && w.conversationIds.includes(conversationId)) return true;
    }
    return false;
  }
}

/**
 * `dir` as a real path when it is the web build (`packages/web/dist`, with an index.html) of a release in the same
 * folder as the one `started` (the web build the hub started with) is in, or that one itself; else null.
 */
export function webDirBeside(started: string, dir: string): string | null {
  let a: string;
  let b: string;
  try {
    a = realpathSync(resolve(started));
    b = realpathSync(resolve(dir));
  } catch {
    return null;
  }
  const tail = join('packages', 'web', 'dist');
  const release = (d: string) => (d.endsWith(`/${tail}`) ? d.slice(0, -tail.length - 1) : null);
  const ra = release(a);
  const rb = release(b);
  if (!ra || !rb || dirname(ra) !== dirname(rb) || !existsSync(join(b, 'index.html'))) return null;
  return b;
}
