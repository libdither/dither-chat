import type * as P from '@dither-chat/protocol';
import { LIVE_RESUME } from '@dither-chat/protocol';
import { afterContent } from '../boot.ts';
import { copyAt } from '../snapshot.ts';
import { reopenArrived } from '../arrived.ts';
import { loadPlans } from '../plans.ts';
import { apiNetworkErrorHooks } from '../api.ts';
import { CONNECT_TIMEOUT_MS, INITIAL_BACKOFF_MS, connectProbeDelayMs, linkPhaseAt, nextBackoffMs, nextPhaseDelayMs, planNudge, type NudgeReason, type SocketState } from '../reconnect.ts';
import { login, needLogin } from '../login.ts';
import { initialSocket, keepEarly, liveResumePos, openLiveSocket, readResume, takeEarly, type Early, type Resume } from './handshake.ts';
import { loaded, connected, pending, linkPhase, unreachable, everLinked, restarting, nextTry, catchingUp, caught } from '../store.ts';

/** The socket delivers events synchronously. Catch-up owns their ordering and the journal position. */
interface SyncHandlers {
  opened(): void;
  disconnected(): void;
  frame(events: P.ClientEvent[]): void;
  resyncAfterFrameError(): void;
  bootstrap(): Promise<void>;
  ready(): boolean;
  settled(): Promise<unknown>;
}

let sync: SyncHandlers;
export function bindSync(handlers: SyncHandlers) {
  sync = handlers;
}
export const requestBootstrap = () => sync.bootstrap();
export const syncSettled = () => sync.settled();
export const readyToSend = () => sync.ready();

// ------------------------------------------------------------------ live connection
//
// One socket for live events. Coming back (a new socket after a drop, or a cold start from the snapshot) asks the hub
// for what changed since this copy's journal position (POST /api/sync) instead of loading everything again; only when
// the hub cannot say (another epoch, too old) does it take a full bootstrap. Short drops are not shown at all: the
// app keeps showing what it has, and a small notice appears only after the hub has been out of reach for a while, or
// when a send is waiting for it. docs/sync.md.

const RESTART_LONGEST = 2 * 60_000;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/** pwa.ts's mark that the reload is a new version the user asked for: said once it is caught up. */
const APP_UPDATED = 'dither-chat:app-updated';
/**
 * The heartbeat: a ping this often while in sight. A socket that does not answer within PONG_WAIT is raced against a
 * new one (nudge); with neither a frame nor the new socket within SPARE_WAIT more, it is dead.
 */
const PING_EVERY = 25_000;
const PONG_WAIT = 3000;
const SPARE_WAIT = 5000;
/** How long the socket in use took to open: the link's round trip as it is now, queues included. */
export let openMs = 0;

export let ws: WebSocket | null = null;
let backoff = INITIAL_BACKOFF_MS;
let retry: ReturnType<typeof setTimeout> | undefined;
let phaseTimer: ReturnType<typeof setTimeout> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let connectProbeTimer: ReturnType<typeof setTimeout> | undefined;
let connectTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
let connectProbeCtl: AbortController | null = null;
let lastAttemptAt = 0;
let lastConnectReplaceAt = 0;
let lastHeard = 0;
let lastPingAt = 0;
let linkStarted = false;
/** True once a connecting/slow/offline indicator was shown during the current outage, so recovery shows "Up to date". */
let phaseWasShown = false;
/** Which socket a sync was for: one that finishes after its socket was replaced does not vouch for the new one. */
export let socketGen = 0;
/** Aborts what was asked over the socket in use (its catch-up, bootstrap and sends) once it is found dead or replaced. */
export let link = new AbortController();
/** The hub process last synced with; a new one may serve a new build (pwa.ts). */
let hubBoot: string | null = null;
const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
export const isNavOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

// One observation across retries, including sockets that opened but failed to sync. A spare that
// loses to the original socket never starts an observation. Use the same clock as index.html.
let recovery: ReturnType<typeof observation> | null = null;
// Multiple network callbacks can restart a race. Keep the first ping until a reply or replacement.
let probing: ReturnType<typeof observation> | null = null;
let lastHidden = isVisible() ? 0 : Date.now();

function observation(reason: P.ClientRecovery['reason'], at: number) {
  return { reason, at, quietMs: lastHeard ? Math.max(0, at - lastHeard) : 0, hidden: !isVisible(), networkChange: reason === 'network', attempts: 0, posts: 0 };
}

export function noteSyncPost(gen: number) {
  if (gen === socketGen && recovery) recovery.posts++;
}

/** Report through this very socket, once. A manual refresh or a stale answer cannot complete another connection. */
export function reportRecovery(gen: number, via: P.ClientRecovery['via'], applyingAt: number) {
  const r = recovery;
  if (!r || gen !== socketGen || !readyToSend() || ws?.readyState !== WebSocket.OPEN) return;
  recovery = null;
  const now = Date.now();
  const syncMs = Math.max(0, now - socketStartedAt - openMs);
  sayLive(JSON.stringify({
    t: 'recovery', reason: r.reason, via,
    android: 'DitherAndroid' in globalThis,
    hidden: r.hidden || lastHidden >= r.at,
    networkChange: r.networkChange,
    quietMs: r.quietMs,
    waitMs: Math.max(0, socketStartedAt - r.at),
    openMs, syncMs, applyMs: Math.min(syncMs, Math.max(0, now - applyingAt)),
    attempts: r.attempts, posts: r.posts,
  } satisfies P.ClientRecovery));
}

/** Since when the hub has not answered; null while it does. A start counts as not answering yet. */
let downSince: number | null = Date.now();
/** Since when the current disconnect has been observed while visible; resets when returning to the app. */
let visibleDownSince: number | null = isVisible() ? downSince : null;
/** When the page became hidden; null while visible. */
let hiddenAt: number | null = isVisible() ? null : Date.now();
/** This page has reached the hub; before that, what it shows is as old as the snapshot it started from. */
export let everConnected = false;
/** The time the copy shown was current, for counting what a catch-up brought that is new. */
export let catchFrom = 0;
/**
 * Since when what is shown has not been current: the last answer, or, before this page ever reached the hub, when its
 * snapshot was written (`saved`). For the notice's "Since 6:01 PM" (ui/Offline.tsx) and the inbox's status line.
 */
export function offlineFrom(): { at: number; saved: boolean } | null {
  if (downSince === null) return null;
  return everConnected || !copyAt ? { at: downSince, saved: false } : { at: copyAt, saved: true };
}
export const offlineSince = () => offlineFrom()?.at ?? null;

/** Recompute the gradual connecting/offline phase and schedule a single timer for the next threshold, if any. */
function syncLinkPhase() {
  clearTimeout(phaseTimer);
  phaseTimer = undefined;
  if (!linkStarted) return;
  const input = {
    now: Date.now(),
    connected: connected.peek(),
    restarting: !!restarting.peek(),
    visibleDownSince,
    hasQueuedSend: pending.peek().some((x) => x.queued),
    navigatorOffline: isNavOffline(),
  };
  const next = linkPhaseAt(input);
  if (next !== 'quiet') phaseWasShown = true;
  if (linkPhase.peek() !== next) linkPhase.value = next;
  const isOff = next === 'offline';
  if (unreachable.peek() !== isOff) unreachable.value = isOff;
  const delay = nextPhaseDelayMs(input);
  if (delay !== null) phaseTimer = setTimeout(syncLinkPhase, delay);
}

pending.subscribe(() => {
  if (linkStarted && !connected.peek()) syncLinkPhase();
});

/** `since`: when the hub was last known to answer. Going down again while down keeps the first time. */
function setConnected(v: boolean, since = Date.now()) {
  linkStarted = true;
  connected.value = v;
  if (v) {
    catchFrom = everConnected ? (downSince ?? Date.now()) : copyAt;
    everConnected = true;
    everLinked.value = true;
    downSince = null;
    visibleDownSince = null;
    syncLinkPhase();
    return;
  }
  downSince ??= since;
  if (isVisible()) visibleDownSince ??= since;
  syncLinkPhase();
}

/**
 * A catch-up for socket `gen` got no answer. Still the socket in use: it answers pings but its catch-up did not come
 * (a connection that died under the request), so it goes, and a new one after the backoff asks again. Without that the
 * app would stay uncaught-up on a socket that looks fine.
 */
export function noAnswer(gen: number) {
  if (gen === socketGen && ws) dropped();
}

export function sawHub(boot: string | undefined, build?: string) {
  if (build) hubBuild = build;
  if (!boot) return;
  // A new hub process may have brought a new build: pwa.ts checks.
  if (hubBoot && boot !== hubBoot) window.dispatchEvent(new Event('dither:reconnected'));
  hubBoot = boot;
}

/** The hub's code as last synced (restarts.ts codeBuild): a restart onto other code is an update. */
let hubBuild: string | null = null;
/** The hub's git commit, as it last said (Settings' version); null where it cannot tell. */
export const hubCommit = () => hubBuild;

/** A catch-up finished, with `fresh` new messages from others: what the inbox's status line says for a moment. */
export function caughtUp(fresh: number) {
  const now = Date.now();
  const r = restarting.value;
  let after: 'updated' | 'restarted' | 'app' | undefined;
  if (r) {
    after = r.build && hubBuild && r.build !== hubBuild ? 'updated' : 'restarted';
    clearTimeout(restartTimer);
    restarting.value = null;
    syncLinkPhase();
  } else if (appUpdated()) after = 'app';
  const shown = phaseWasShown;
  phaseWasShown = false;
  caught.value = { at: now, took: now - (catchingUp.value ?? now), fresh, after, ...(shown ? { shown: true } : {}) };
  catchingUp.value = null;
}

/** pwa.ts marked this reload as the new version the user tapped for: once. */
function appUpdated(): boolean {
  try {
    if (!sessionStorage.getItem(APP_UPDATED)) return false;
    sessionStorage.removeItem(APP_UPDATED);
    return true;
  } catch {
    return false;
  }
}

/** The hub said it is stopping: a restart to wait for, not a link lost (docs/sync.md "Restarts"). */
export function hubStopping(usualMs?: number) {
  restarting.value = { at: Date.now(), usualMs, build: hubBuild ?? undefined };
  syncLinkPhase();
  clearTimeout(restartTimer);
  // Not back after a long while: no longer a restart to wait for, but the hub out of reach as at any other time.
  restartTimer = setTimeout(() => {
    restarting.value = null;
    syncLinkPhase();
  }, Math.max(RESTART_LONGEST, 4 * (usualMs ?? 0)));
}

export let openedAt = 0;
let opened: Promise<void> | null = null;
let markOpen: (() => void) | null = null;
/** Resolves once the live socket is open. */
export function socketOpen(): Promise<void> {
  if (ws?.readyState === WebSocket.OPEN) return Promise.resolve();
  return (opened ??= new Promise((r) => (markOpen = r)));
}

/** Called each time the live socket opens: what the hub held about this page went with the old one. */
export const socketOpenHooks = new Set<() => void>();

/** Says something to the hub over the live socket. False when it is not open. */
export function sayLive(msg: string): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(msg);
    return true;
  } catch {
    return false;
  }
}

export let resume: Resume | null = null;

function clearConnectTimers() {
  clearTimeout(connectProbeTimer);
  connectProbeTimer = undefined;
  clearTimeout(connectTimeoutTimer);
  connectTimeoutTimer = undefined;
  connectProbeCtl?.abort();
  connectProbeCtl = null;
}

/**
 * Guard a CONNECTING socket against silent blackholes (RFC 6455 §4.1 blocks a parallel WS to the same host while one
 * is CONNECTING): probe /api/health once it lingers — if HTTP answers while the WS stays stuck, the WS is on a dead
 * route and replaced immediately — and cap total connect wait at CONNECT_TIMEOUT_MS.
 */
function armConnectGuards(sock: WebSocket) {
  clearConnectTimers();
  connectProbeTimer = setTimeout(() => {
    connectProbeTimer = undefined;
    if (ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
    const ctl = (connectProbeCtl = new AbortController());
    fetch('/api/health', { cache: 'no-store', signal: ctl.signal })
      .then((r) => {
        if (!r.ok || ctl.signal.aborted || ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
        // Brief beat in case the WS upgrade was right behind /api/health on a slow link.
        connectProbeTimer = setTimeout(() => {
          connectProbeTimer = undefined;
          if (ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
          lastConnectReplaceAt = Date.now();
          replaceConnecting();
        }, 250);
      })
      .catch(() => {});
  }, connectProbeDelayMs(openMs));
  connectTimeoutTimer = setTimeout(() => {
    connectTimeoutTimer = undefined;
    if (ws === sock && sock.readyState !== WebSocket.OPEN) dropped();
  }, CONNECT_TIMEOUT_MS);
}

function replaceConnecting() {
  retire(ws);
  ws = null;
  clearConnectTimers();
  endRace();
  sync.disconnected();
  link.abort();
  resume?.settle(null);
  setConnected(false);
  catchingUp.value = null;
  clearTimeout(retry);
  retry = undefined;
  backoff = INITIAL_BACKOFF_MS;
  connect();
}

export function connect() {
  clearTimeout(retry);
  retry = undefined;
  nextTry.value = null;
  clearConnectTimers();
  const e = initialSocket();
  // Signed out: nothing to connect to until the sign-in screen has reloaded the page (login.ts).
  if (login.value) {
    recovery = null;
    if (e) (e.taken = true), e.abort?.(), e.ws?.close();
    return;
  }
  if (!connected.value) setConnected(false);
  lastAttemptAt = Date.now();
  recovery ??= observation(everConnected ? 'close' : 'start', e?.at ?? lastAttemptAt);
  recovery.attempts++;
  if (e?.ws && e.ws.readyState <= WebSocket.OPEN) {
    socketStartedAt = e.at;
    use(e.ws, e.at, e, e.from ?? null);
    // No sync is asked for before the snapshot is read, so the socket's own catch-up finds this here.
    keepEarly(e, socketGen);
    if (e.ws.readyState === WebSocket.CONNECTING) armConnectGuards(e.ws);
  } else {
    if (e) (e.taken = true), e.abort?.();
    socketStartedAt = lastAttemptAt;
    // Asked from this copy's position, once there is one: a hub that can answers LIVE_RESUME and sends the catch-up as
    // its first frame (docs/sync.md "On the socket"). Only where a long one can be read (gzip'd: DecompressionStream).
    const from = liveResumePos();
    const sock = openLiveSocket(from);
    use(sock, socketStartedAt, undefined, from);
    if (sock.readyState === WebSocket.CONNECTING) armConnectGuards(sock);
  }
}

/**
 * `sock` is the live socket from now: a new one, a spare that won its race (nudge), already open, or the one index.html
 * opened (`e`), with the frames that came before this script did.
 */
function use(sock: WebSocket, startedAt: number, e?: Early, from: P.SyncPosition | null = null) {
  ws = sock;
  probing = null;
  sync.disconnected();
  socketGen++;
  link.abort();
  link = new AbortController();
  resume?.settle(null);
  resume = null;
  if (from) {
    let settle!: (r: P.SyncResponse | null) => void;
    const answer = new Promise<P.SyncResponse | null>((r) => (settle = r));
    resume = { sock, gen: socketGen, from, startedAt, answer, settle, seen: false };
  }
  // A bootstrap of a socket no longer in use: its frames will not come to this page.
  takeEarly(-1);
  const onopen = () => {
    if (ws !== sock) return;
    clearConnectTimers();
    // An older hub: no catch-up will come on it.
    if (resume?.sock === sock && sock.protocol !== LIVE_RESUME) resume.settle(null);
    setConnected(true);
    backoff = INITIAL_BACKOFF_MS;
    openedAt = lastHeard = Date.now();
    openMs = Math.max(0, (e?.openedAt || openedAt) - startedAt);
    markOpen?.();
    opened = markOpen = null;
    sync.opened();
    afterContent(() => void loadPlans());
    for (const h of socketOpenHooks) h();
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastHeard = Date.now();
    // A data frame may have been queued before the probe, even in the same clock tick.
    // Wait for a pong. Once a spare is racing, fresh traffic still wins the race.
    if (race || e.data === 'pong') probing = null;
    endRace();
    if (e.data === 'pong') {
      clearTimeout(pongTimer);
      pongTimer = undefined;
      return;
    }
    // The catch-up it asked for, before any live frame (docs/sync.md "On the socket"); resync takes it.
    const r = resume?.sock === sock && !resume.seen && sock.protocol === LIVE_RESUME ? resume : null;
    if (r && (typeof e.data !== 'string' || e.data.startsWith('{"resume"'))) {
      r.seen = true;
      return void readResume(e.data).then(r.settle, () => r.settle(null));
    }
    try {
      const f = JSON.parse(String(e.data)) as P.ClientEvent[];
      sync.frame(f);
    } catch (err) {
      console.error('live frame failed; resyncing', err);
      if (ws === sock) sync.resyncAfterFrameError();
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    // Refused before it opened: maybe this device is not signed in (the hub answers the upgrade with 401, which a
    // socket cannot read). /api/login says.
    if (sock.readyState === WebSocket.CLOSED && openedAt < socketStartedAt) void checkSignedIn();
    dropped();
  };
  sock.onopen = onopen;
  if (sock.readyState === WebSocket.OPEN) onopen();
  // Held behind the catch-up onopen began, as any frame that comes while it is on its way.
  for (const data of e?.frames.splice(0) ?? []) sock.onmessage?.call(sock, new MessageEvent('message', { data }));
}

let socketStartedAt = 0;
/** Whether this device still has a session; the sign-in screen when not (login.ts). */
async function checkSignedIn() {
  try {
    const r = await fetch('/api/login', { cache: 'no-store' });
    if (!r.ok) return;
    const b = (await r.json()) as { signedIn?: boolean; passwordSet?: boolean };
    if (b.signedIn === false) needLogin(!b.passwordSet);
  } catch {}
}

/** The socket is gone, or as good as: forget it now rather than wait for its close to time out. */
function dropped(since = Date.now()) {
  retire(ws);
  recovery ??= observation(restarting.peek() ? 'restart' : 'close', since);
  ws = null;
  clearConnectTimers();
  sync.disconnected();
  link.abort();
  resume?.settle(null);
  endRace();
  setConnected(false, since);
  if (loaded.peek()) reopenArrived();
  catchingUp.value = null;
  clearTimeout(retry);
  // A hub restarting is back in seconds; while visible, keep backoff short (<= 5 s) so recovery feels automatic.
  const wait = (backoff = nextBackoffMs(backoff, { restarting: !!restarting.value, visible: isVisible() }));
  retry = setTimeout(connect, wait);
  nextTry.value = Date.now() + wait;
}

/** A socket no longer the app's: closed without a word to its handlers. */
function retire(old: WebSocket | null) {
  if (probing?.attempts) {
    if (recovery) recovery.attempts += probing.attempts;
    else recovery = probing;
  }
  probing = null;
  clearTimeout(pongTimer);
  pongTimer = undefined;
  if (!old) return;
  old.onopen = old.onmessage = old.onclose = null;
  try {
    old.close();
  } catch {}
}

function socketState(): SocketState {
  if (!ws) return 'none';
  if (ws.readyState === WebSocket.CONNECTING) return 'connecting';
  if (ws.readyState === WebSocket.OPEN) return 'open';
  if (ws.readyState === WebSocket.CLOSING) return 'closing';
  return 'closed';
}

function sendPing(sock: WebSocket, pongWaitMs: number, raceNow: boolean, reason: NudgeReason) {
  const sent = Date.now();
  lastPingAt = sent;
  probing ??= observation(reason, sent);
  try {
    sock.send('ping');
  } catch {
    dropped();
    return;
  }
  clearTimeout(pongTimer);
  pongTimer = undefined;
  if (raceNow) {
    startRace(sock, sent);
    return;
  }
  pongTimer = setTimeout(() => {
    pongTimer = undefined;
    if (ws === sock && !race) startRace(sock, sent);
  }, pongWaitMs);
}

/**
 * Wake, network change, user interaction, app action, manual retry, or heartbeat: ask `planNudge` what to do so
 * disconnected state is as fleeting as possible without livelocking slow handshakes or hammering dead links.
 */
export function nudge(reason: NudgeReason, awayMs = 0) {
  if (login.value) return;
  const now = Date.now();
  if (reason === 'network') {
    if (recovery) recovery.networkChange = true;
    if (probing) probing.networkChange = true;
  }
  const state = socketState();
  const plan = planNudge({
    now,
    reason,
    socket: state,
    connectStartedAt: socketStartedAt,
    lastConnectReplaceAt,
    lastAttemptAt,
    hasRetryTimer: retry !== undefined,
    raceStartedAt: race?.startedAt ?? 0,
    lastHeardAt: lastHeard,
    lastPingAt,
    pongPending: pongTimer !== undefined,
    awayMs,
    navigatorOffline: isNavOffline(),
    heartbeatPongWaitMs: PONG_WAIT,
  });
  switch (plan.kind) {
    case 'noop':
      return;
    case 'connect':
      if (plan.dropExisting && ws) {
        if (state === 'connecting') lastConnectReplaceAt = now;
        replaceConnecting();
        return;
      }
      clearTimeout(retry);
      retry = undefined;
      if (plan.resetBackoff) backoff = INITIAL_BACKOFF_MS;
      connect();
      return;
    case 'schedule':
      if (plan.resetBackoff) backoff = INITIAL_BACKOFF_MS;
      if (nextTry.peek() === null || now + plan.waitMs < nextTry.peek()!) {
        clearTimeout(retry);
        retry = setTimeout(connect, plan.waitMs);
        nextTry.value = now + plan.waitMs;
      }
      return;
    case 'ping':
      if (ws?.readyState === WebSocket.OPEN) sendPing(ws, plan.pongWaitMs, false, reason);
      return;
    case 'race_now':
      if (ws?.readyState === WebSocket.OPEN) {
        if (plan.restart) endRace();
        sendPing(ws, 0, true, reason);
      }
      return;
  }
}

/**
 * The notice's Try now (ui/Offline.tsx) and inbox status tap: a new socket at once, even over one still trying, rather
 * than at the end of the backoff. Says whether that socket opened, once it has opened or failed.
 */
export function tryNow(): Promise<boolean> {
  nudge('manual');
  const sock = ws;
  if (!sock) return Promise.resolve(false);
  if (sock.readyState === WebSocket.OPEN) return Promise.resolve(true);
  return new Promise((done) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(ok);
    };
    sock.addEventListener('open', () => finish(true), { once: true });
    sock.addEventListener('close', () => finish(false), { once: true });
    // A network that drops packets without a word can hold a socket half-open for a long while: no answer yet, after 5 s.
    timer = setTimeout(() => finish(false), 5000);
  });
}

/** Called by the Android bridge on Activity.onResume or ConnectivityManager network changes. */
export function wakeLink(reason: 'wake' | 'network') {
  if (reason === 'network') {
    syncLinkPhase();
    nudge('network');
    return;
  }
  const awayMs = hiddenAt !== null ? Math.max(0, Date.now() - hiddenAt) : 0;
  if (hiddenAt !== null) {
    hiddenAt = null;
    if (!connected.peek()) {
      visibleDownSince = Date.now();
      phaseWasShown = false;
      syncLinkPhase();
    }
  }
  nudge('wake', awayMs);
}

/** A new socket racing the pong of `old`'s ping at `sent` (nudge). */
let race: { spare: WebSocket; startedAt: number; from: P.SyncPosition | null; frames: unknown[]; deadline: ReturnType<typeof setTimeout> } | null = null;

function startRace(old: WebSocket, sent: number) {
  endRace();
  const from = liveResumePos();
  const spare = openLiveSocket(from);
  const startedAt = Date.now();
  const frames: unknown[] = [];
  spare.onmessage = (ev) => frames.push(ev.data);
  if (probing) probing.attempts++;
  const lost = () => {
    if (race?.spare !== spare) return;
    endRace();
    if (ws !== old) return;
    dropped(sent);
  };
  race = { spare, startedAt, from, frames, deadline: setTimeout(lost, SPARE_WAIT) };
  spare.onopen = () => {
    if (race?.spare !== spare) return;
    if (ws !== old) return endRace();
    const r = race;
    race = null;
    clearTimeout(r.deadline);
    // The old one is dead: this one takes its place, and catches up with a delta like any new socket.
    retire(old);
    socketStartedAt = r.startedAt;
    use(spare, r.startedAt, { ws: spare, from: r.from, at: r.startedAt, openedAt: Date.now(), frames: r.frames, boot: null, abort: null, taken: true }, r.from);
  };
  // Refused or unreachable: the hub is out of reach.
  spare.onclose = lost;
}

function endRace() {
  if (!race) return;
  const { spare, deadline } = race;
  race = null;
  clearTimeout(deadline);
  spare.onopen = spare.onmessage = spare.onclose = null;
  try {
    spare.close();
  } catch {}
}

if (typeof window !== 'undefined') {
  const onVisible = () => {
    if (document.visibilityState === 'hidden') {
      lastHidden = hiddenAt = Date.now();
      visibleDownSince = null;
      syncLinkPhase();
      return;
    }
    const awayMs = hiddenAt !== null ? Math.max(0, Date.now() - hiddenAt) : 0;
    hiddenAt = null;
    if (!connected.peek()) {
      visibleDownSince = Date.now();
      phaseWasShown = false;
      syncLinkPhase();
    }
    nudge('wake', awayMs);
  };
  const onWake = () => {
    if (document.visibilityState === 'visible') wakeLink('wake');
  };
  const onNetwork = () => {
    syncLinkPhase();
    if (document.visibilityState === 'visible') nudge('network');
  };
  const onInteract = (e: Event) => {
    if (document.visibilityState !== 'visible') return;
    // Manual retry buttons call tryNow() on click right after pointerdown; avoid racing them with a passive nudge.
    const target = e.target as Element | null;
    if (target?.closest?.('[data-track="offline: try now"], [data-track="inbox status: try now"]')) return;
    nudge('interact');
  };
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', () => syncLinkPhase());
  (navigator as { connection?: EventTarget }).connection?.addEventListener?.('change', onNetwork);
  window.addEventListener('focus', onWake);
  window.addEventListener('pageshow', onWake);
  document.addEventListener('resume', onWake);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pointerdown', onInteract, { capture: true, passive: true });
  window.addEventListener('keydown', onInteract, { capture: true, passive: true });
  setInterval(() => document.visibilityState === 'visible' && nudge('heartbeat'), PING_EVERY);
  apiNetworkErrorHooks.add(() => document.visibilityState === 'visible' && nudge('action'));
}
