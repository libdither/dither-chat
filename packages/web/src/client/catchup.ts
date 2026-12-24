import type * as P from '@dither-chat/protocol';
import { LIVE_RESUME, MAX_SYNC_TIMELINES, SYNC_VERSION } from '@dither-chat/protocol';
import { afterContent } from '../boot.ts';
import { freshFromHub, persistSoon } from '../snapshot.ts';
import { doneArrived, dropArrived } from '../arrived.ts';
import { api, hedged, hubFetch } from '../api.ts';
import { isLoginRefusal, needLogin } from '../login.ts';
import { advanceSyncSeq, db, loaded, timelines, catchingUp, firstLoad } from '../store.ts';
import { loadCalls } from '../ringing.ts';
import { toast } from '../toasts.ts';
import { freshHooks } from './navigation.ts';
import { applyBootstrap, applyEvents, isSelfIdentity, loadInbox, applySync } from './sync.ts';
import { reload, timelineResume } from './timelines.ts';
import { flushOutgoing } from './sends.ts';
import { takeEarly, type Resume } from './handshake.ts';
import { bindSync, openMs, ws, socketGen, link, catchFrom, noAnswer, sawHub, caughtUp, openedAt, socketOpen, resume, nudge, noteSyncPost, reportRecovery } from './connection.ts';

/** A catch-up or bootstrap with nothing coming for this long is given up, as no answer (api.ts hubFetch). */
const SYNC_QUIET = 20_000;
/** Conversations' edges as positions beside them, not as edges of their own (syncmodel.ts indexEdges); index.html asks the same. */
const BOOTSTRAP_PATH = '/api/bootstrap?edges=spaces';
/**
 * A catch-up not answering is asked again on another connection after this many times the round trip the socket took
 * to open, at least HEDGE_MIN, HEDGE_TRIES times in all (api.ts hedged).
 */
const HEDGE_ROUNDS = 4;
const HEDGE_MIN = 1000;
const HEDGE_TRIES = 8;
/** This socket's events are applied on top of a synced copy: each frame's position is ours. */
let synced = false;
/**
 * Frames that came while a sync was in flight, applied after its answer, in order, so the answer cannot undo them.
 * Each carries whole objects, so one the answer already covers only sets the same thing again.
 */
let held: P.ClientEvent[][] | null = null;
/** Waited for before the first sync: the snapshot read, so a cold start resumes from it rather than from nothing. */
export const beforeSync = { wait: Promise.resolve() as Promise<unknown> };

/** Pull to refresh reloads everything. Repeated desktop checks ask only for changes since the current position. */
export async function refresh(mode: 'full' | 'changes' = 'full') {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    nudge('manual');
    return;
  }
  nudge('wake');
  await (mode === 'changes' ? resync() : bootstrap());
}

/** One sync at a time, in order. */
let chain: Promise<unknown> = Promise.resolve();
function serial(fn: () => Promise<void>): Promise<void> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

const frameSeq = (f: P.ClientEvent[]) => {
  const last = f[f.length - 1];
  return last?.t === 'sync' ? last.seq : undefined;
};

function applyFrame(f: P.ClientEvent[], committedAt?: number) {
  applyEvents(f, committedAt);
  const seq = frameSeq(f);
  if (seq !== undefined && synced) advanceSyncSeq(seq);
}

let frameResync = false;
function resyncAfterFrameError() {
  if (frameResync) return;
  frameResync = true;
  synced = false;
  void resync().finally(() => (frameResync = false));
}

function release() {
  const h = held ?? [];
  held = null;
  let failed = false;
  // A journal write can cover several frames. Give them that position
  // before replay, while advancing the inbox only on the numbered frame.
  let first = 0;
  for (let i = 0; i < h.length; i++) {
    const seq = frameSeq(h[i]);
    if (seq === undefined && i + 1 < h.length) continue;
    for (; first <= i; first++) {
      try {
        applyFrame(h[first], seq);
      } catch (err) {
        console.error('held frame failed; resyncing', err);
        failed = true;
      }
    }
  }
  if (failed && ws) resyncAfterFrameError();
}

function bootstrap(refused = false) {
  return serial(async () => {
    held ??= [];
    // Nothing shown yet: the start screen counts its bytes. Over a copy: a catch-up like any other.
    const first = !loaded.value;
    if (!first) catchingUp.value ??= Date.now();
    let done = false;
    let applyingAt = 0;
    const since = openedAt;
    const gen = socketGen;
    const early = takeEarly(gen);
    // When this was asked: pushes kept before then are in the answer (arrived.ts doneArrived). One index.html asked for
    // goes by when its socket began, before it was asked: a push kept in between stays for the next start.
    const asked = early?.at ?? Date.now();
    try {
      // As text too: the snapshot keeps the hub's answer as it came, without serializing it again.
      const onBytes = first ? (got: number, total: number | null) => void (firstLoad.value = { phase: 'download', got, total }) : undefined;
      const { res, text } = await hubFetch(BOOTSTRAP_PATH, { quiet: SYNC_QUIET, signal: link.signal, early, onBytes });
      if (res.status === 401) {
        let body: { setup?: boolean } | null = null;
        try {
          body = JSON.parse(text);
        } catch {}
        if (isLoginRefusal(res.status, body)) return void needLogin(!!body?.setup);
      }
      if (!res.ok) throw new Error(text.slice(0, 200) || `${res.status}`);
      if (first) {
        // Setting it up holds the page for a while, with no bytes left to count: the start screen says so first.
        firstLoad.value = { ...firstLoad.value, phase: 'draw' };
        await painted();
      }
      applyingAt = Date.now();
      const b = JSON.parse(text) as P.Bootstrap;
      // What pushes laid over the snapshot goes in the same task as the hub's state comes (arrived.ts).
      dropArrived();
      const reset = applyBootstrap(b, refused);
      synced = !!b.sync && ws?.readyState === WebSocket.OPEN && gen === socketGen;
      sawHub(b.boot, b.build);
      freshFromHub();
      doneArrived(asked);
      if (!first) caughtUp(0);
      done = true;
      performance.mark('dither:fresh');
      for (const h of freshHooks) h();
      afterContent(() => {
        loadInbox().catch(() => {});
        void loadCalls();
      });
      // A refused resume can mean a missing edit even in this epoch. Reload every page from scratch.
      for (const [key, t] of [...timelines]) if (reset || !t.fetchedAt || t.fetchedAt < since) void reload(key, reset);
      persistSoon(text);
      void flushOutgoing();
    } catch (e: any) {
      // No answer: on the socket it was for, start again with a new one (the next sync asks again); one already
      // replaced has its own on the way.
      if (e instanceof TypeError) noAnswer(gen);
      else toast({ kind: 'error', title: 'Could not load', body: String(e.message) });
    } finally {
      if (!done && !first) catchingUp.value = null;
      release();
      if (done) reportRecovery(gen, 'bootstrap', applyingAt);
    }
  });
}

/** After the next frame is drawn, or a moment where none will be (a page out of sight draws none). */
const painted = () =>
  typeof requestAnimationFrame === 'function'
    ? new Promise<void>((r) => (requestAnimationFrame(() => setTimeout(r)), setTimeout(r, 100)))
    : Promise.resolve();

/**
 * The socket's catch-up (`Resume`), or null: not one (an older hub), or not come within `every` of the socket opening,
 * the wait after which a catch-up by POST is asked again on another connection (api.ts hedged). A socket that opens
 * and then says nothing is caught up by POST, as before.
 */
function resumeAnswer(sr: Resume, every: number): Promise<P.SyncResponse | null> {
  return new Promise((done) => {
    const t = setTimeout(() => done(null), Math.max(0, openedAt + every - Date.now()));
    void sr.answer.then((r) => (clearTimeout(t), done(r)));
  });
}

/** Catch up from this copy's position; a full bootstrap where that cannot be done. */
function resync(opening?: Resume | null) {
  return serial(async () => {
    held ??= [];
    catchingUp.value ??= Date.now();
    const gen = socketGen;
    // A cold start resumes from the snapshot, once it is read; IndexedDB can be slow, but not this slow.
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      beforeSync.wait,
      new Promise<void>((r) => {
        waitTimer = setTimeout(r, 1500);
      }),
    ]).finally(() => clearTimeout(waitTimer));
    const pos = db.sync;
    // Nothing to catch up from: a bootstrap, which says what it is itself (the start screen, or a catch-up over a copy).
    if (!loaded.value || !pos || pos.v !== SYNC_VERSION) return void ((catchingUp.value = null), release(), bootstrap());
    // A snapshot after all (index.html could not tell): the bootstrap it asked for is not wanted.
    takeEarly(gen)?.abort();
    // The socket may replay a purge older than the snapshot read during startup.
    const sr = opening?.gen === gen && opening.sock.protocol === LIVE_RESUME && opening.from.v === pos.v && opening.from.epoch === pos.epoch && opening.from.seq <= pos.seq ? opening : null;
    const pages = timelineResume(sr?.from ?? pos);
    const batch = (start: number) => pages.requests.slice(start, start + MAX_SYNC_TIMELINES);
    let r: P.SyncResponse | null = null;
    let asked = Date.now();
    let onSocket = false;
    const every = Math.max(HEDGE_MIN, HEDGE_ROUNDS * openMs);
    const ask = (body: P.SyncRequest) => hedged((o) => {
      noteSyncPost(gen);
      return api<P.SyncResponse>('/api/sync', { body, quiet: SYNC_QUIET, ...o });
    }, { every, tries: HEDGE_TRIES, signal: link.signal });
    const tlAsk = batch(0);
    try {
      // The socket's own catch-up, asked from this copy's position or one before it, came as its first frame (docs/sync.md
      // "On the socket"): no request, no round trip. Timelines are not in it; they are asked for beside it.
      let side: Promise<P.SyncResponse> | null = null;
      if (sr) {
        if (tlAsk.length) (side = ask({ v: pos.v, epoch: pos.epoch, timelines: tlAsk })).catch(() => {});
        r = await resumeAnswer(sr, every);
        // An answer older than this copy, or a refusal of a position older than its own: asked by POST, from its own.
        if (r && (r.full ? sr.from.seq < pos.seq : r.sync.epoch !== pos.epoch || r.sync.seq < pos.seq)) r = null;
        if (r) (asked = sr.startedAt), (onSocket = true);
        else side = null;
      }
      r ??= await ask({ v: pos.v, epoch: pos.epoch, since: pos.seq, timelines: tlAsk });
      // Only the first answer advances the inbox. Later batches and the socket's side request
      // contribute pages, quotes and identities. Live frames still wait for the whole catch-up.
      if (side && !r.full) {
        const first = await side;
        if (first.full) r = first;
        else pages.batches.push(first);
      }
      for (let start = MAX_SYNC_TIMELINES; !r.full && start < pages.requests.length; start += MAX_SYNC_TIMELINES) {
        const next = await ask({ v: pos.v, epoch: pos.epoch, timelines: batch(start) });
        if (next.full) {
          r = next;
          break;
        }
        pages.batches.push(next);
      }
    } catch (e) {
      catchingUp.value = null;
      release();
      // No answer (or given up): the next socket tries again. An answer that is an error (a hub without /api/sync)
      // means starting over.
      if (e instanceof TypeError) noAnswer(gen);
      else void bootstrap(true);
      return;
    }
    if (r.full) {
      release();
      void bootstrap(true);
      return;
    }
    // What pushes laid over the snapshot goes in the same task as the hub's answer comes (arrived.ts).
    const applyingAt = Date.now();
    dropArrived();
    applySync(r, pages);
    // An opening or repaired socket needs the calls missing from snapshots. A manual check on
    // a synced socket already has live call and voice events, so keep the row indicators intact.
    if (!synced) void loadCalls();
    synced = ws?.readyState === WebSocket.OPEN && gen === socketGen;
    sawHub(r.boot, r.build);
    freshFromHub();
    doneArrived(asked);
    caughtUp(r.events.reduce((n, e) => n + (e.t === 'message' && e.message.ts > catchFrom && !e.message.editedTs && !isSelfIdentity(e.message.authorId) ? 1 : 0), 0));
    // Which way the catch-up came, for scripts/manual/verify-sync.ts.
    performance.mark('dither:fresh', { detail: { socket: onSocket } });
    for (const h of freshHooks) h();
    release();
    reportRecovery(gen, onSocket ? 'socket' : 'post', applyingAt);
    persistSoon();
    void flushOutgoing();
  });
}

/** A promise that settles once the hub has been caught up with (or a few seconds have passed). For usage.ts. */
export function afterSync(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = new Promise<void>((r) => {
    timer = setTimeout(r, 4000);
  });
  return Promise.race([settle, socketOpen().then(() => chain).then(() => {})]).finally(() => clearTimeout(timer));
}


bindSync({
  opened() {
    held ??= [];
    void resync(resume);
  },
  disconnected() {
    synced = false;
  },
  frame(f) {
    if (held) held.push(f);
    else applyFrame(f);
  },
  resyncAfterFrameError,
  bootstrap,
  settled: () => chain,
  ready: () => synced && !held,
});
