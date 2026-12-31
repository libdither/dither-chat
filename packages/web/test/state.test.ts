/**
 * Direct unit tests for the real src/state.ts state machine.
 *
 * Uses a `?real` specifier on dynamic import so it always loads the genuine src/state.ts even when
 * other web test files in the same `bun test` process have mocked `../src/state.ts` via `stateMock`.
 * Connects against a local port-0 Bun.serve HTTP + WebSocket test hub, resets shared store signals/maps
 * and snapshot module state between tests, restores overridden globals, and clears timers/intervals
 * captured during setup and each test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { effect } from '@preact/signals';
import { IDBFactory } from 'fake-indexeddb';
import type * as P from '@dither-chat/protocol';
import { LIVE_RESUME, MAX_SYNC_TIMELINES, SYNC_VERSION } from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { cachedTimeline, dropPages, pages, resetSnapshotForTest } from '../src/snapshot.ts';
import { emptyDb } from '../src/syncmodel.ts';
import { addArrived, dropArrived, isArrivedCopy, reopenArrived } from '../src/arrived.ts';
import { flush, reactionUsageRev } from '../src/versions.ts';
import { login } from '../src/login.ts';
import { waits } from '../src/waits.ts';
import { showTimeline } from '../src/client/banners.ts';
import { dismissToastsWhere, toasts } from '../src/toasts.ts';
import { UploadJob } from '../src/upload.ts';

type StateMod = typeof import('../src/state.ts');

/** Await a reactive signal predicate with zero real-time waits. */
function waitUntil(predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let stop: (() => void) | undefined;
    stop = effect(() => {
      if (!predicate()) return;
      queueMicrotask(() => stop?.());
      resolve();
    });
  });
}

function makeConv(id: string, unread = 0, lastMessage: P.ConversationView['lastMessage'] = null): P.ConversationView {
  return {
    id,
    network: 'discord',
    nativeId: id,
    shape: 'direct',
    variant: 'text',
    name: 'Alice Rivera',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: [],
    participantIds: ['idn_self', 'idn_alice'],
    peerPersonId: 'per_alice',
    vantages: [{ accountId: 'acc_1', unread, mentions: 0, lastReadTs: null }],
    lastMessage,
    lastMessageAt: lastMessage?.ts ?? 1_700_000_000_000,
    nativeMute: null,
  } as unknown as P.ConversationView;
}

function makeMsg(id: string, conversationId: string, authorId: string, body: string, ts: number, extra: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id,
    conversationId,
    network: 'discord',
    nativeId: id,
    authorId,
    ts,
    body,
    kind: 'text',
    replyToId: null,
    editedTs: null,
    deleted: false,
    mentionsSelf: false,
    reactions: [],
    attachments: [],
    embeds: [],
    ...extra,
  } as unknown as P.MessageView;
}

function makeBootstrap(syncSeq: number, epoch = 'ep-1', unread = 2): P.Bootstrap {
  return {
    sync: { v: SYNC_VERSION, epoch, seq: syncSeq },
    boot: 'boot-1',
    build: 'sha-1',
    selfPersonId: 'per_self',
    accounts: [
      { id: 'acc_1', network: 'discord', label: 'Primary', status: 'online', selfIdentityId: 'idn_self', capabilities: ['edit', 'redact'] } as unknown as P.AccountView,
    ],
    identities: [
      { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: 'u_self', displayName: 'Me', handle: 'me', avatar: null, personId: 'per_self' } as unknown as P.IdentityView,
      { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: 'per_alice' } as unknown as P.IdentityView,
    ],
    persons: [
      { id: 'per_self', name: 'Me', isSelf: true, identityIds: ['idn_self'] } as unknown as P.PersonView,
      { id: 'per_alice', name: 'Alice Rivera', isSelf: false, identityIds: ['idn_alice'] } as unknown as P.PersonView,
    ],
    spaces: [],
    edges: [],
    conversations: [makeConv('cnv_1', unread)],
    rules: [],
    folders: [],
    placePrefs: [],
    attention: [],
    reactionUsage: [],
    sends: { rows: [], now: 1_700_000_000_000 },
  } as unknown as P.Bootstrap;
}

interface MockHub {
  port: number;
  allowWs: boolean;
  silent?: boolean;
  onRecovery?: (socket: Bun.ServerWebSocket<unknown>, report: P.ClientRecovery) => void;
  resume?: P.SyncResponse;
  sockets: Bun.ServerWebSocket<unknown>[];
  requests: { method: string; path: string; body: unknown }[];
  bootstrapHandler: () => Response;
  syncHandler: (req: P.SyncRequest) => Response;
  sendHandler: (convId: string, body: Record<string, unknown>) => Response;
  routeHandler: ((method: string, path: string, body: unknown) => Response | Promise<Response> | null) | null;
  waitWs: (count?: number) => Promise<Bun.ServerWebSocket<unknown>>;
  waitReq: (pred: (r: { method: string; path: string; body: unknown }) => boolean) => Promise<{ method: string; path: string; body: unknown }>;
  stop: () => void;
}

function createMockHub(): MockHub {
  const sockets: Bun.ServerWebSocket<unknown>[] = [];
  const requests: { method: string; path: string; body: unknown }[] = [];
  const wsWaiters: { count: number; resolve: (ws: Bun.ServerWebSocket<unknown>) => void }[] = [];
  const reqWaiters: { pred: (r: { method: string; path: string; body: unknown }) => boolean; resolve: (r: { method: string; path: string; body: unknown }) => void }[] = [];

  const hub: MockHub = {
    port: 0,
    allowWs: true,
    sockets,
    requests,
    bootstrapHandler: () => Response.json(makeBootstrap(10)),
    syncHandler: (req) => Response.json({ full: false, sync: { v: SYNC_VERSION, epoch: req.epoch, seq: req.since ?? 10 }, events: [], timelines: [], identities: [], quoted: [] }),
    sendHandler: (convId, body) => {
      const row: P.SendRow = {
        clientId: String(body.clientId),
        conversationId: convId,
        body: String(body.body ?? ''),
        state: 'queued',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_100,
      } as unknown as P.SendRow;
      return Response.json({ row } satisfies Partial<P.SendAccepted>);
    },
    routeHandler: null,
    waitWs(count = 1) {
      if (sockets.length >= count) return Promise.resolve(sockets[count - 1]!);
      return new Promise((resolve) => wsWaiters.push({ count, resolve }));
    },
    waitReq(pred) {
      const hit = requests.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => reqWaiters.push({ pred, resolve }));
    },
    stop() {
      server.stop(true);
    },
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/api/live') {
        if (!hub.allowWs) return new Response('unavailable', { status: 503 });
        if (srv.upgrade(req, hub.resume ? { headers: { 'Sec-WebSocket-Protocol': LIVE_RESUME } } : undefined)) return;
      }
      let body: unknown = null;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        const text = await req.text();
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
      }
      const entry = { method: req.method, path: url.pathname + url.search, body };
      requests.push(entry);
      for (let i = reqWaiters.length - 1; i >= 0; i--) {
        if (reqWaiters[i]!.pred(entry)) {
          const w = reqWaiters.splice(i, 1)[0]!;
          w.resolve(entry);
        }
      }

      if (hub.routeHandler) {
        const custom = await hub.routeHandler(req.method, url.pathname, body);
        if (custom) return custom;
      }
      if (url.pathname === '/api/health') return new Response('ok');
      if (url.pathname === '/api/bootstrap') return hub.bootstrapHandler();
      if (url.pathname === '/api/sync') return hub.syncHandler(body as P.SyncRequest);
      if (url.pathname === '/api/inbox') return Response.json({ items: [], identities: [] });
      if (url.pathname === '/api/calls/ringing') return Response.json({ calls: [] });
      if (url.pathname === '/api/voice') return Response.json({ channels: [] });
      if (url.pathname === '/api/plans') return Response.json({ plans: [] });
      if (/^\/api\/conversations\/[^/]+\/messages$/.test(url.pathname)) return Response.json({ messages: [], identities: [], hasMore: false });
      if (/^\/api\/conversations\/[^/]+\/history$/.test(url.pathname)) return Response.json({ count: 0, done: true });
      const sendMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/send$/);
      if (sendMatch) return hub.sendHandler(sendMatch[1]!, (body ?? {}) as Record<string, unknown>);
      return Response.json({});
    },
    websocket: {
      open(ws) {
        sockets.push(ws);
        if (hub.resume) ws.send(JSON.stringify({ resume: hub.resume }));
        for (let i = wsWaiters.length - 1; i >= 0; i--) {
          if (sockets.length >= wsWaiters[i]!.count) {
            const w = wsWaiters.splice(i, 1)[0]!;
            w.resolve(sockets[w.count - 1]!);
          }
        }
      },
      message(ws, data) {
        if (data === 'ping' && !hub.silent) ws.send('pong');
        if (hub.onRecovery && typeof data === 'string' && data.startsWith('{')) {
          const report = JSON.parse(data);
          if (report.t === 'recovery') hub.onRecovery(ws, report);
        }
      },
    },
  });

  hub.port = server.port!;
  return hub;
}

let dom: DomEnv;
let state: StateMod;
let hub: MockHub | null = null;
let realFetch: typeof fetch;
let realIdbDesc: PropertyDescriptor | undefined;
let realSetTimeout: typeof setTimeout;
let realSetInterval: typeof setInterval;
let realClearTimeout: typeof clearTimeout;
let realClearInterval: typeof clearInterval;
const trackedTimeouts = new Set<ReturnType<typeof setTimeout>>();
const trackedIntervals = new Set<ReturnType<typeof setInterval>>();
const moduleIntervals = new Set<ReturnType<typeof setInterval>>();

function clearTrackedTimers() {
  for (const id of trackedTimeouts) realClearTimeout(id);
  trackedTimeouts.clear();
  for (const id of trackedIntervals) realClearInterval(id);
  trackedIntervals.clear();
}

function resetStateStore() {
  Object.assign(state.db, emptyDb());
  state.timelines.clear();
  waits.value = new Map();
  state.quoted.clear();
  state.loaded.value = false;
  state.connected.value = false;
  state.pending.value = [];
  state.hubSends.value = { rows: [], offset: 0 };
  state.sentHere.clear();
  state.savingEdits.value = new Map();
  state.editDrafts.clear();
  state.editing.value = null;
  state.typing.value = {};
  dismissToastsWhere(() => true);
  state.inbox.value = [];
  state.mailTriage.value = [];
  state.catchingUp.value = null;
  state.caught.value = null;
  state.unreachable.value = false;
  state.restarting.value = null;
  state.nextTry.value = null;
  login.value = null;
  flush();
}

beforeAll(async () => {
  await resetSnapshotForTest();
  realFetch = globalThis.fetch;
  realIdbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true, writable: true });
  realSetTimeout = globalThis.setTimeout;
  realSetInterval = globalThis.setInterval;
  realClearTimeout = globalThis.clearTimeout;
  realClearInterval = globalThis.clearInterval;

  dom = createDom('http://127.0.0.1/');
  // Make requestAnimationFrame settle on the next microtask so state.ts's painted() never waits 100 ms.
  const fastRaf = (cb: FrameRequestCallback) => {
    queueMicrotask(() => cb(0));
    return 0;
  };
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: fastRaf, configurable: true, writable: true });
  (dom.window as unknown as Record<string, unknown>).requestAnimationFrame = fastRaf;

  // Capture module-level intervals created while evaluating state.ts so afterAll clears them cleanly.
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const id = realSetInterval(fn, ms, ...rest);
    moduleIntervals.add(id);
    return id;
  }) as typeof setInterval;

  const realSpec = '../src/state.ts?real';
  state = (await import(realSpec)) as StateMod;

  globalThis.setInterval = realSetInterval;
});

afterAll(async () => {
  // Prevent any pending socket reconnect while shutting down.
  login.value = { setup: false };
  state.connect();
  await resetSnapshotForTest();
  clearTrackedTimers();
  for (const id of moduleIntervals) realClearInterval(id);
  moduleIntervals.clear();
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
  globalThis.clearTimeout = realClearTimeout;
  globalThis.clearInterval = realClearInterval;
  globalThis.fetch = realFetch;
  if (realIdbDesc) Object.defineProperty(globalThis, 'indexedDB', realIdbDesc);
  else delete (globalThis as Record<string, unknown>).indexedDB;
  resetStateStore();
  await dom.cleanup();
});

beforeEach(() => {
  // Closing the snapshot handle leaves both the saved records and unread page cache intact.
  // Each mock hub represents a separate device.
  pages.clear();
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true, writable: true });
  hub = createMockHub();
  // Point location at the per-test port-0 server and rewrite relative /api/... fetches to it.
  Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'http:', host: `127.0.0.1:${hub.port}`, hash: '#/inbox' },
    configurable: true,
    writable: true,
  });
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/')) {
      return realFetch(`http://127.0.0.1:${hub!.port}${input}`, init);
    }
    return realFetch(input, init);
  }) as typeof fetch;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const id = realSetTimeout(() => {
      trackedTimeouts.delete(id);
      fn(...rest);
    }, ms);
    trackedTimeouts.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) trackedTimeouts.delete(id);
    return realClearTimeout(id);
  }) as typeof clearTimeout;
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const id = realSetInterval(fn, ms, ...rest);
    trackedIntervals.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval> | undefined) => {
    if (id !== undefined) trackedIntervals.delete(id);
    return realClearInterval(id);
  }) as typeof clearInterval;

  resetStateStore();
});

afterEach(async () => {
  // Close active sockets while setTimeout is still tracked so any resulting dropped() retry timer is captured and cleared.
  if (hub) {
    hub.allowWs = false;
    const active = [...hub.sockets];
    hub.stop();
    hub = null;
    if (active.length && state.connected.value) await waitUntil(() => !state.connected.value);
    await Bun.sleep(0);
  }
  login.value = { setup: false };
  state.connect();
  await resetSnapshotForTest();
  clearTrackedTimers();
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
  globalThis.clearTimeout = realClearTimeout;
  globalThis.clearInterval = realClearInterval;
  globalThis.fetch = realFetch;
  resetStateStore();
});

test('connect loads bootstrap over HTTP, opens live WS, populates db/unread counts, and applies live WS frames', async () => {
  state.connect();
  const ws = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  expect(state.db.accounts.has('acc_1')).toBe(true);
  expect(state.db.conversations.get('cnv_1')?.vantages[0]?.unread).toBe(2);
  expect(state.db.sync).toEqual({ v: SYNC_VERSION, epoch: 'ep-1', seq: 10 });
  expect(state.isSelfIdentity('idn_self')).toBe(true);
  expect(state.isSelfIdentity('idn_alice')).toBe(false);

  // Open a timeline in memory and deliver a live WS frame with a new message + updated unread count + sync seq.
  state.timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [], hasMore: false, loading: false, fetchedAt: Date.now() });
  const incoming = makeMsg('msg_live_1', 'cnv_1', 'idn_alice', 'Live hello!', 1_700_000_500_000);
  const updatedConv = makeConv('cnv_1', 3, { id: incoming.id, authorId: incoming.authorId, text: incoming.body, ts: incoming.ts, kind: 'text' });

  const prevRev = state.timelineRev('c:cnv_1').value;
  ws.send(JSON.stringify([
    { t: 'conversation', conversation: updatedConv },
    { t: 'message', message: incoming, identities: [], live: true },
    { t: 'sync', seq: 11 },
  ] satisfies P.ClientEvent[]));

  await waitUntil(() => {
    state.timelineRev('c:cnv_1').value;
    state.rev.value;
    return (state.timelines.get('c:cnv_1')?.messages.length ?? 0) === 1;
  });
  flush();
  expect(state.timelines.get('c:cnv_1')?.messages[0]?.body).toBe('Live hello!');
  expect(state.db.conversations.get('cnv_1')?.vantages[0]?.unread).toBe(3);
  expect(state.db.sync?.seq).toBe(11);
  expect(state.timelineRev('c:cnv_1').value).toBeGreaterThan(prevRev);

  // patchMessage updates both timeline copies and quoted copies.
  state.quoted.set('msg_live_1', incoming);
  state.patchMessage('msg_live_1', (m) => ({ ...m, body: 'Edited live hello!' }));
  expect(state.timelines.get('c:cnv_1')?.messages[0]?.body).toBe('Edited live hello!');
  expect(state.quoted.get('msg_live_1')?.body).toBe('Edited live hello!');
});

test('optimistic send posts to hub and reconciles into hubSends; refusal marks failed and supports retry and discard', async () => {
  let rejectNext = false;
  hub!.sendHandler = (convId, body) => {
    if (rejectNext) return Response.json({ error: 'Rate limited' }, { status: 429 });
    const row = {
      clientId: String(body.clientId),
      conversationId: convId,
      body: String(body.body),
      state: 'queued',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_500,
    } as unknown as P.SendRow;
    return Response.json({ row });
  };

  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);

  // Connected optimistic send reconciles into hubSends and clears pending.
  await state.send('cnv_1', 'Optimistic hello');
  expect(state.pending.value).toHaveLength(0);
  expect(state.hubSends.value.rows).toHaveLength(1);
  const sentRow = state.hubSends.value.rows[0]!;
  expect(sentRow.body).toBe('Optimistic hello');
  expect(state.sentHere.has(sentRow.clientId)).toBe(true);

  // Server 4xx refusal keeps the pending entry with `failed` set; retrySend succeeds once refusal clears.
  rejectNext = true;
  await state.send('cnv_1', 'Will fail first');
  expect(state.pending.value).toHaveLength(1);
  const failedTempId = state.pending.value[0]!.tempId;
  expect(state.pending.value[0]!.failed).toBeTruthy();

  rejectNext = false;
  state.retrySend(failedTempId);
  await waitUntil(() => state.pending.value.length === 0);
  expect(state.hubSends.value.rows.some((r) => r.clientId === failedTempId)).toBe(true);

  // Another refusal can be thrown away cleanly with discardSend.
  rejectNext = true;
  await state.send('cnv_1', 'Discard me');
  expect(state.pending.value).toHaveLength(1);
  state.discardSend(state.pending.value[0]!.tempId);
  expect(state.pending.value).toHaveLength(0);
});

test('editing before the upload has an id keeps its job and posts only the new caption', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const file = new File(['photo'], 'one.png', { type: 'image/png' });
  const upload = { id: 'up_one', name: file.name, mime: file.type, size: file.size, received: 0 };
  const start = Promise.withResolvers<P.UploadState>();
  const calls: string[] = [];
  const job = new UploadJob(file, file.name, file.type, {
    transport: {
      start: () => start.promise,
      state: async () => upload,
      put: async (id) => {
        calls.push(id);
        return { ...upload, received: file.size };
      },
      cancel: async () => { calls.push('cancel'); },
    },
  });
  const posting = state.send('cnv_1', 'old', { files: [file], uploads: [job], replyTo: 'parent', silent: true });
  const id = state.pending.value[0].tempId;
  await waitUntil(() => state.pending.value.some((p) => p.tempId === id && !!p.uploading));
  await state.sendAction(id, { action: 'pause' });
  start.resolve(upload);
  await Promise.all([posting, job.settle()]);
  expect(state.uploadsOf(id)[0]).toBe(job);
  expect(calls).toEqual([upload.id]);
  const posts = () => hub!.requests.filter((r) => r.path === '/api/conversations/cnv_1/send').map((r) => r.body);
  await state.send('cnv_1', 'after');
  expect(posts()).toEqual([]);
  await state.sendAction(id, { action: 'resume', body: 'new' });
  await waitUntil(() => !state.pending.value.length);
  expect(posts()).toMatchObject([{ body: 'new', clientId: id, replyTo: 'parent', silent: true, attachments: [upload.id] }, { body: 'after' }]);
  expect(calls).toEqual([upload.id]);
});

test('reconnect performs incremental /api/sync, flushes queued offline sends, and falls back to full bootstrap on { full: true }', async () => {
  let syncCalls = 0;
  let forceFullNext = false;
  const freshMsg = makeMsg('msg_delta_1', 'cnv_1', 'idn_alice', 'Arrived while away', Date.now() + 1000);
  const unreadZeroConv = makeConv('cnv_1', 0, { id: freshMsg.id, authorId: freshMsg.authorId, text: freshMsg.body, ts: freshMsg.ts, kind: 'text' });

  hub!.syncHandler = (req) => {
    syncCalls++;
    if (forceFullNext) return Response.json({ full: true });
    return Response.json({
      full: false,
      sync: { v: SYNC_VERSION, epoch: req.epoch, seq: (req.since ?? 10) + 2 },
      boot: 'boot-1',
      build: 'sha-1',
      events: [
        { t: 'conversation', conversation: unreadZeroConv },
        { t: 'message', message: freshMsg, identities: [] },
      ],
      timelines: [],
      identities: [],
      quoted: [],
    });
  };

  state.connect();
  const ws1 = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  state.timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [], hasMore: false, loading: false, fetchedAt: Date.now() });

  // Take the hub offline, drop the first socket, and queue a send while disconnected.
  hub!.allowWs = false;
  ws1.close();
  await waitUntil(() => !state.connected.value);
  await state.send('cnv_1', 'Queued offline');
  expect(state.pending.value).toHaveLength(1);
  expect(state.pending.value[0]!.queued).toBe(true);

  // Bring the hub back and trigger immediate reconnect -> opens ws2, calls /api/sync with since: 10, applies delta, and flushes queued send.
  hub!.allowWs = true;
  const ok = await state.tryNow();
  expect(ok).toBe(true);
  const ws2 = await hub!.waitWs(2);
  await waitUntil(() => {
    state.rev.value;
    state.caught.value;
    return syncCalls >= 1 && state.db.sync?.seq === 12;
  });
  await waitUntil(() => state.pending.value.length === 0);

  expect(state.timelines.get('c:cnv_1')?.messages.some((m) => m.id === 'msg_delta_1')).toBe(true);
  expect(state.db.conversations.get('cnv_1')?.vantages[0]?.unread).toBe(0);
  expect(state.hubSends.value.rows.some((r) => r.body === 'Queued offline')).toBe(true);
  expect(state.caught.value?.fresh).toBe(1);

  // Second disconnect where /api/sync refuses with { full: true } falls back to a full /api/bootstrap.
  forceFullNext = true;
  let bootCount = 0;
  hub!.bootstrapHandler = () => {
    bootCount++;
    return Response.json(makeBootstrap(50, 'ep-2', 5));
  };
  hub!.allowWs = false;
  ws2.close();
  await waitUntil(() => !state.connected.value);
  hub!.allowWs = true;
  expect(await state.tryNow()).toBe(true);
  await waitUntil(() => {
    state.rev.value;
    state.caught.value;
    return bootCount >= 1 && state.db.sync?.epoch === 'ep-2';
  });
  await waitUntil(() => {
    state.timelineRev('c:cnv_1').value;
    return !state.timelines.get('c:cnv_1')?.loading;
  });
  expect(state.db.sync?.seq).toBe(50);
  expect(state.db.conversations.get('cnv_1')?.vantages[0]?.unread).toBe(5);
});

const journalGap = () => Response.json({ full: true, reason: 'changes waiting for the journal' });

for (const refusal of ['refused', 'failed']) {
  test(`a ${refusal} resume replaces stale history even when the journal position has not changed`, async () => {
    state.connect();
    const ws = await hub!.waitWs(1);
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'c:cnv_1';
    const old = makeMsg('old', 'cnv_1', 'peer', 'before the edit', 1000);
    state.timelines.set(key, { key, messages: [old], hasMore: true, loading: false, fetchedAt: 1 });
    state.quoted.set(old.id, old);
    const saved = { key: 'p:per_alice', messages: [old], identities: [], quoted: [old], sync: state.db.sync };
    pages.adopt([{ schema: pages.schema, key: saved.key, text: JSON.stringify(saved) }]);
    const context = Promise.withResolvers<Response>();
    hub!.routeHandler = (_method, path) => path === '/api/messages/target/context' ? context.promise : null;
    const jump = state.jumpTo('cnv_1', 'target');
    await hub!.waitReq((r) => r.path === '/api/messages/target/context');
    hub!.syncHandler = () => refusal === 'failed' ? new Response('storage failure', { status: 500 }) : journalGap();
    hub!.bootstrapHandler = () => Response.json(makeBootstrap(10, 'ep-1', 5));
    hub!.allowWs = false;
    ws.close();
    await waitUntil(() => !state.connected.value);
    hub!.allowWs = true;
    expect(await state.tryNow()).toBe(true);
    await waitUntil(() => state.db.conversations.get('cnv_1')?.vantages[0]?.unread === 5);
    await waitUntil(() => {
      state.timelineRev(key).value;
      return state.timelines.get(key)?.loading === false;
    });
    expect(state.db.sync).toEqual(saved.sync);
    expect(state.timelines.get(key)?.messages).toEqual([]);
    expect(state.quoted.has(old.id)).toBe(false);
    expect(pages.take(saved.key)).toBeUndefined();
    context.resolve(Response.json({ messages: [old], identities: [], hasMore: false, hasNewer: false }));
    await jump;
    expect(state.timelines.get(key)?.messages).toEqual([]);
  });
}

function keepBeforeGap(key = 'c:cnv_1', quoteId = 'quote') {
  const old = makeMsg('old', 'cnv_1', 'peer', 'before the edit', 1000);
  const quote = makeMsg(quoteId, 'cnv_1', 'peer', 'before the deletion', 900);
  const saved = { key, messages: [old], identities: [], quoted: [quote], sync: { ...state.db.sync!, seq: 3 } };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  return saved;
}

const messagePath = '/api/conversations/cnv_1/messages';
const head = makeMsg('head', 'cnv_1', 'peer', 'new page', 2000);
const headPage = () => Response.json({ messages: [head], identities: [], hasMore: true });
const refusedTimeline = (req: P.SyncRequest) => req.since === undefined ? journalGap() : Response.json({
  sync: state.db.sync, events: [], timelines: [], identities: [], quoted: [],
});

for (const queued of ['before', 'after']) {
  test(`a frame queued ${queued} a wake probe in the same clock tick cannot stand in for a pong`, async () => {
    hub!.silent = true;
    state.connect();
    await hub!.waitWs();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const { ws, nudge } = await import('../src/client/connection.ts');
    const schedule = globalThis.setTimeout;
    const cancel = globalThis.clearTimeout;
    let probe: (() => void) | undefined;
    let handle: ReturnType<typeof setTimeout> | undefined;
    setSystemTime(2_000_000_000_000);
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = schedule(fn, ms);
      if (ms === 1200) {
        cancel(id);
        handle = id;
        probe = fn;
      }
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      if (id === handle) probe = undefined;
      cancel(id);
    }) as typeof clearTimeout;
    try {
      const frame = () => ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify([{ t: 'sync', seq: 11 }]) }));
      if (queued === 'before') frame();
      nudge('wake');
      if (queued === 'after') frame();
      expect(probe).toBeDefined();
      probe!();
    } finally {
      globalThis.setTimeout = schedule;
      globalThis.clearTimeout = cancel;
      setSystemTime();
    }
    await hub!.waitWs(2);
  });
}

test('one recovery spans a failed catch-up and ends on the socket that applied the delta', async () => {
  const boot = Promise.withResolvers<P.ClientRecovery>();
  const back = Promise.withResolvers<P.ClientRecovery>();
  const reports: P.ClientRecovery[] = [];
  hub!.onRecovery = (ws, report) => {
    reports.push(report);
    if (ws === hub!.sockets[0]) boot.resolve(report);
    if (ws === hub!.sockets[2]) back.resolve(report);
  };
  state.connect();
  const first = await hub!.waitWs(1);
  expect(await boot.promise).toMatchObject({ via: 'bootstrap', attempts: 1, posts: 0 });
  first.close();
  await waitUntil(() => !state.connected.value);
  const unanswered = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? unanswered.promise : null;
  state.wakeLink('network');
  const second = await hub!.waitWs(2);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === 10);
  second.close();
  await waitUntil(() => !state.connected.value);
  unanswered.resolve(Response.json({ full: true }));
  hub!.routeHandler = null;
  hub!.resume = { boot: 'test', sync: { ...state.db.sync!, seq: 12 }, events: [], timelines: [], identities: [], quoted: [] };
  state.wakeLink('network');
  const report = await back.promise;
  expect(state.db.sync?.seq).toBe(12);
  expect(report).toMatchObject({ reason: 'close', networkChange: true, via: 'socket', attempts: 2 });
  expect(report.posts).toBe(hub!.requests.filter((r) => r.path === '/api/sync').length);
  expect(reports).toHaveLength(2);
});

test('a wake racing a silent socket preserves the network signal that started the probe', async () => {
  const boot = Promise.withResolvers<void>();
  const back = Promise.withResolvers<P.ClientRecovery>();
  hub!.onRecovery = (ws, report) => {
    if (ws === hub!.sockets[0]) boot.resolve();
    if (ws === hub!.sockets[1]) back.resolve(report);
  };
  state.connect();
  await boot.promise;
  hub!.silent = true;
  const { nudge } = await import('../src/client/connection.ts');
  nudge('network');
  nudge('wake', 120_000);
  expect(await back.promise).toMatchObject({ reason: 'network', networkChange: true, attempts: 1, via: 'post', posts: 1 });
});

// Answer just the selected requests in process. Socket frames and other requests still use the mock hub.
function answerLocally(answer: (path: string, init?: RequestInit) => Response | undefined) {
  const request = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    const response = answer(String(input), init);
    return response ? Promise.resolve(response) : request(input, init);
  }) as typeof fetch;
  return { [Symbol.dispose]() { globalThis.fetch = request; } };
}

for (const hot of [true, false]) test('reopening a closed profile checks pins after ' + (hot ? 'an unpin in RAM' : 'a cross-topic deletion on disk'), async () => {
  const { startProfileCache, clearProfileCache, getProfileSync, putProfileCached } = await import('../src/profilecache.ts');
  const { loadProfileBundle } = await import('../src/profileloader.ts');
  state.applyBootstrap(makeBootstrap(10));
  startProfileCache();
  await clearProfileCache();
  try {
    const key = 'c:cnv_1';
    const cacheKey = key + '@acc_1';
    const original = makeMsg('original', hot ? 'cnv_1' : 'topic', 'peer', 'Pinned', 1, { pinned: true, seenVia: ['acc_1'] });
    const about: P.AboutView = {
      target: { kind: 'conversation', id: 'cnv_1' }, network: 'discord', accountId: 'acc_1', canConfigure: true,
      fields: {}, identities: [], fetchedAt: Date.now(), pinned: { messages: [original], missing: 0, canEdit: true },
    };
    const bundle: P.PlaceProfileBundle = { kind: 'place', key, accountId: 'acc_1', about, syncSeq: 10, etag: 'old', fetchedAt: Date.now() };
    await putProfileCached(bundle, { cacheKey, promoteRam: hot });
    expect(!!getProfileSync(cacheKey)).toBe(hot);
    if (hot) state.applyEvents([messageEvent({ ...original, pinned: undefined })]);
    else {
      const { applySync } = await import('../src/client/sync.ts');
      applySync({ boot: 'boot-1', sync: { ...state.db.sync!, seq: 11 }, timelines: [], identities: [], quoted: [],
        events: [{ t: 'message.deleted', id: original.id, conversationId: 'topic' }] });
    }
    const checks: (string | null)[] = [];
    using _ = answerLocally((path, init) => {
      if (!path.startsWith('/api/profiles/')) return;
      checks.push(new Headers(init?.headers).get('if-none-match'));
      return Response.json({ ...bundle, etag: 'new', syncSeq: 11, about: { ...about, pinned: { ...about.pinned!, messages: [] } } });
    });
    const previews: P.ProfileBundle[] = [];
    const result = await loadProfileBundle(key, { accountId: 'acc_1', onCached: b => previews.push(b) });
    expect(previews).toHaveLength(1);
    expect(previews[0]).toMatchObject({ about: { accountId: 'acc_1', pinned: undefined } });
    expect(checks).toEqual(['old']);
    expect(result).toMatchObject({ about: { pinned: { messages: [] } } });
    if (!hot) {
      const { advanceSyncSeq } = await import('../src/store.ts');
      advanceSyncSeq(12);
      const validated: string[] = [];
      using _unchanged = answerLocally(path => {
        if (!path.startsWith('/api/profiles/')) return;
        validated.push(path);
        return new Response(null, { status: 304 });
      });
      await loadProfileBundle(key, { accountId: 'acc_1' });
      const latest = await loadProfileBundle(key, { accountId: 'acc_1' });
      expect(latest).toMatchObject({ etag: 'new', about: { pinned: { messages: [] } } });
      expect(validated).toHaveLength(1);
    }
  } finally {
    await clearProfileCache();
  }
});

async function reconnectFrom(seq: number) {
  const { syncSettled } = await import('../src/client/connection.ts');
  state.connect();
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === seq);
  await syncSettled();
}

test('reconnect batches distinct opened rooms with the visible page first and edits beyond the first batch', async () => {
  state.connect();
  const socket = await hub!.waitWs();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const keys: string[] = [];
  const retained: number[][] = [];
  // Load all 102 pages in order without a network round trip for every fixture.
  using _pages = answerLocally((path) => {
    const id = path.match(/^\/api\/conversations\/(room\d+)\/messages(?:\?|$)/)?.[1];
    if (!id) return;
    const msg = makeMsg(id, id, 'peer', 'original', 1, { replyToId: 'quote_' + id });
    const tail = makeMsg('tail_' + id, id, 'peer', 'newer', 2);
    return Response.json({ messages: [msg, tail], identities: [], quoted: [{ ...msg, id: msg.replyToId, replyToId: null }], hasMore: false });
  });
  for (let cycle = 0; cycle < 3; cycle++) {
    for (let i = 0; i < 34; i++) {
      const key = 'c:room' + keys.length;
      keys.push(key);
      await state.loadTimeline(key);
    }
    retained.push([state.timelines.size, [...state.timelines.values()].reduce((n, t) => n + t.messages.length, 0), state.quoted.size]);
  }
  expect(retained).toEqual([[34, 68, 34], [68, 136, 68], [102, 204, 102]]);
  hub!.allowWs = false;
  socket.close();
  await waitUntil(() => !state.connected.value);
  const target = state.timelines.get(keys[100]!)!;
  const visible = keys[101]!;
  const hide = showTimeline(['room101'], visible);
  const batches: P.SyncRequest[] = [];
  hub!.syncHandler = (req) => {
    batches.push(req);
    const timelines = req.timelines!.slice(0, MAX_SYNC_TIMELINES).map(({ key }) => ({
      key, replace: false, messages: key === target.key ? [{ ...target.messages[0], body: 'edited' }] : [],
    }));
    return Response.json({ sync: { ...state.db.sync, seq: 12 }, events: [], timelines, identities: [], quoted: [] });
  };
  try {
    hub!.allowWs = true;
    await reconnectFrom(10);
    expect(target.messages.map((m) => m.body)).toEqual(['edited', 'newer']);
    expect(batches.map((b) => [b.since, b.timelines!.length])).toEqual([[10, 100], [undefined, 2]]);
    expect(batches[0]!.timelines![0]!.key).toBe(visible);
    expect(new Set(batches.flatMap((b) => b.timelines!.map((t) => t.key)))).toEqual(new Set(keys));
    expect(target.from).toBeUndefined();
  } finally {
    hide();
  }
});

test('a socket resume batches just the pages and applies held live edits after the last batch', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const q = makeMsg('shared', 'other', 'peer', 'before', 1);
  const absent = { ...q, id: 'missing' };
  state.quoted.set(q.id, q);
  state.quoted.set(absent.id, absent);
  const page = { key, messages: [{ ...head, replyToId: q.id }], fetchedAt: 1, loading: false, hasMore: false };
  state.timelines.set(key, page);
  for (let i = 0; i < MAX_SYNC_TIMELINES; i++) {
    const k = 'c:other' + i;
    state.timelines.set(k, { ...page, key: k, messages: [] });
  }
  hub!.resume = { sync: { ...state.db.sync!, seq: 12 }, boot: 'test', events: [], timelines: [], identities: [], quoted: [] };
  const last = Promise.withResolvers<Response>();
  const batches: P.SyncRequest[] = [];
  hub!.routeHandler = (_, path, body) => {
    if (path !== '/api/sync') return null;
    const req = body as P.SyncRequest;
    batches.push(req);
    if (req.timelines?.length === 1) return last.promise;
    return Response.json({
      sync: { ...state.db.sync, seq: 13 }, events: [], identities: [], quoted: [{ ...q, body: 'updated' }],
      timelines: req.timelines?.map((t) => ({ key: t.key, replace: false, messages: t.key === key ? [{ ...head, body: 'edit' }] : [] })),
    });
  };
  state.connect();
  const socket = await hub!.waitWs();
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === 'c:other' + (MAX_SYNC_TIMELINES - 1));
  const { ws } = await import('../src/client/connection.ts');
  const received = Promise.withResolvers<void>();
  const frame = JSON.stringify([{ t: 'message', message: { ...head, body: 'live' }, identities: [] }, { t: 'sync', seq: 14 }]);
  ws!.addEventListener('message', (e) => { if (e.data === frame) received.resolve(); });
  socket.send(frame);
  await received.promise;
  expect(state.db.sync?.seq).toBe(10);
  last.resolve(Response.json({
    sync: { ...state.db.sync, seq: 15 }, events: [], identities: [], quoted: [{ ...q, deleted: true }], removedQuotes: [absent.id],
    timelines: [{ key: 'c:other' + (MAX_SYNC_TIMELINES - 1), replace: false, messages: [] }],
  }));
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.db.sync?.seq === 14;
  });
  expect(batches.map((b) => [b.since, b.timelines!.length])).toEqual([[undefined, MAX_SYNC_TIMELINES], [undefined, 1]]);
  expect(page.messages[0]!.body).toBe('live');
  expect(batches[0]!.timelines?.[0]?.quoteIds).toEqual([q.id]);
  expect(state.quoted.get(q.id)?.deleted).toBe(true);
  expect(state.quoted.has(absent.id)).toBe(false);
});

test('reconnect keeps the cursor of an unanswered page until a matching answer arrives', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const page = { key, messages: [head], fetchedAt: 1, loading: false, hasMore: true };
  state.timelines.set(key, page);
  const cursors: number[] = [];
  hub!.syncHandler = (req) => {
    cursors.push(req.timelines![0]!.seq);
    const timelines = req.since === undefined ? [{ key, replace: false, messages: [{ ...head, body: 'edited' }] }] : [];
    return Response.json({ sync: { ...state.db.sync, seq: 12 }, events: [], timelines, identities: [], quoted: [] });
  };
  await reconnectFrom(10);
  expect(state.db.sync?.seq).toBe(12);
  expect(state.timelines.get(key)?.from?.seq).toBe(10);
  expect(page.fetchedAt).toBe(1);
  const { cachedTimelineAsync, persistNow } = await import('../src/snapshot.ts');
  pages.touch(key);
  await persistNow();
  pages.clear();
  await resetSnapshotForTest();
  expect((await cachedTimelineAsync(key))?.sync?.seq).toBe(10);
  await state.loadTimeline(key);
  expect(cursors).toEqual([10, 10]);
  expect(page.messages[0]!.body).toBe('edited');
  expect(state.timelines.get(key)?.from).toBeUndefined();
});

test('reconnect reconciles a page once an older history fetch finishes, including edits within both ranges', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const old = makeMsg('old', 'cnv_1', 'peer', 'older', 1);
  const page = { key, messages: [head], fetchedAt: 1, loading: false, hasMore: true };
  state.timelines.set(key, page);
  const past = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === messagePath ? past.promise : null;
  const older = state.loadTimeline(key, true);
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?') && r.path.includes('before='));
  const asks: P.SyncTimelineRequest[] = [];
  hub!.syncHandler = (req) => {
    asks.push(...req.timelines ?? []);
    const timelines = (req.timelines ?? []).map(({ key }) => ({ key, replace: false, messages: [{ ...old, deleted: true }, { ...head, body: 'edited' }] }));
    return Response.json({ sync: { ...state.db.sync, seq: 12 }, events: [], timelines, identities: [], quoted: [] });
  };
  await reconnectFrom(10);
  const pinned = state.timelines.get(key)?.from?.seq;
  past.resolve(Response.json({ messages: [old], identities: [], hasMore: true }));
  await older;
  expect(pinned).toBe(10);
  await waitUntil(() => {
    state.timelineRev(key).value;
    return page.messages[1]?.body === 'edited';
  });
  expect(asks).toMatchObject([{ key, seq: 10, oldestId: old.id, newestId: head.id }]);
  expect(page.messages[0]!.deleted).toBe(true);
  expect(state.timelines.get(key)?.from).toBeUndefined();
});

test('a detached window that starts paging during reconnect checks its new edges once', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const extra = makeMsg('more', 'cnv_1', 'peer', 'next', 3000);
  const page = { key, messages: [head], loading: false, detached: true, hasMore: true, fetchedAt: 1 };
  state.timelines.set(key, page);
  const initial = Promise.withResolvers<Response>();
  const next = Promise.withResolvers<Response>();
  const asks: P.SyncTimelineRequest[] = [];
  hub!.routeHandler = (_, path, body) => {
    if (path === messagePath) return next.promise;
    if (path !== '/api/sync') return null;
    const req = body as P.SyncRequest;
    asks.push(...req.timelines ?? []);
    if (req.since !== undefined) return initial.promise;
    return Response.json({
      sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: false, messages: [{ ...extra, deleted: true }] }],
    });
  };
  const reconnect = reconnectFrom(10);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === 10);
  const paging = state.loadNewer(key);
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?after='));
  initial.resolve(Response.json({
    sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [],
    timelines: [{ key, replace: false, messages: [] }],
  }));
  await reconnect;
  next.resolve(Response.json({ messages: [extra], hasMore: true, identities: [] }));
  await paging;
  await waitUntil(() => {
    state.timelineRev(key).value;
    return page.messages[1]?.deleted;
  });
  expect(asks.map((r) => [r.seq, r.newer, r.newestId])).toEqual([[10, false, head.id], [10, false, extra.id]]);
  expect(page.detached).toBe(true);
});

test('refusal of a later timeline batch discards the entire resume before a fresh bootstrap', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const page = { key, messages: [head], loading: false, hasMore: false, fetchedAt: 1 };
  state.timelines.set(key, page);
  for (let i = 0; i < MAX_SYNC_TIMELINES; i++) {
    const k = 'c:batch' + i;
    state.timelines.set(k, { ...page, key: k, messages: [] });
  }
  hub!.syncHandler = (req) => {
    if (req.since !== undefined) return Response.json({
      sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: true, messages: [] }],
    });
    // Retire the other pages before bootstrap so only the observed one needs a fresh fetch.
    for (const k of state.timelines.keys()) if (k !== key) state.timelines.delete(k);
    return journalGap();
  };
  hub!.bootstrapHandler = () => Response.json(makeBootstrap(20, 'fresh', 4));
  await reconnectFrom(10);
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  await waitUntil(() => {
    state.timelineRev(key).value;
    return !state.timelines.get(key)?.loading;
  });
  expect(state.db.sync?.epoch).toBe('fresh');
  expect(page.messages).toEqual([head]);
  expect(state.timelines.get(key)!.messages).toEqual([]);
});

for (const change of ['edit', 'move', 'unrelated', 'already covered', 'unsaved']) {
  test(`single-page sync keeps newer changes and accepts the rest of its answer during a live ${change} event`, async () => {
    const { catchUp } = await import('../src/client/timelines.ts');
    state.connect();
    const socket = await hub!.waitWs();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'c:cnv_1';
    const from = change === 'unsaved' ? undefined : { ...state.db.sync!, seq: 3 };
    const page = { key, messages: [head], from, loading: false, hasMore: true };
    state.timelines.set(key, page);
    state.timelines.set('c:other', { key: 'c:other', messages: [], loading: false, hasMore: false });
    const response = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === '/api/sync' ? response.promise : null;
    const pending = catchUp(key);
    await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
    const live = change === 'unrelated' ? makeMsg('other', 'other', 'peer', 'other room', 10)
      : { ...head, conversationId: change === 'move' ? 'other' : head.conversationId, body: 'live' };
    socket.send(JSON.stringify([{ t: 'message', message: live, identities: [] }, { t: 'sync', seq: 12 }]));
    await waitUntil(() => {
      state.timelineRev('c:' + live.conversationId).value;
      return state.db.sync?.seq === 12;
    });
    const missed = makeMsg('missed', 'cnv_1', 'peer', 'older edit', 1);
    const answer = { ...head, body: 'from delta' };
    response.resolve(Response.json({
      sync: { ...state.db.sync, seq: change === 'already covered' ? 13 : 10 }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: change !== 'unsaved', messages: [missed, answer] }],
    }));
    await pending;
    const expected = change === 'unrelated' || change === 'already covered' ? answer : live;
    expect(page.messages).toEqual(change === 'move' ? [missed] : [missed, expected]);
    if (change === 'move') expect(state.timelines.get('c:other')!.messages).toEqual([live]);
    expect(page.from).toBeUndefined();
  });
}

test('opening a mixed person page asks for the missed chat edits even when it also has mail', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'one', threadIds: ['mth_1'] } as P.MailChatView);
  const key = 'p:one';
  const page = { key, messages: [head], fetchedAt: 1, loading: false, hasMore: true };
  state.timelines.set(key, page);
  const cursors: number[] = [];
  hub!.syncHandler = (req) => {
    cursors.push(req.timelines![0]!.seq);
    const timelines = req.since === undefined ? [{ key, replace: false, messages: [{ ...head, body: 'edited' }] }] : [];
    return Response.json({ sync: { ...state.db.sync, seq: 12 }, events: [], timelines, identities: [], quoted: [] });
  };
  await reconnectFrom(10);
  await Promise.all([state.loadTimeline(key), state.loadTimeline(key)]);
  expect(cursors).toEqual([10, 10]);
  expect(page.messages[0]!.body).toBe('edited');
  expect(state.timelines.get(key)?.from).toBeUndefined();
});

test('an older single-page answer cannot undo a deletion already received on reconnect', async () => {
  const { catchUp } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const page = { key, messages: [head], fetchedAt: 1, loading: false, hasMore: false };
  state.timelines.set(key, page);
  const reply = (seq: number, message: P.MessageView) => Response.json({
    sync: { ...state.db.sync, seq }, events: [], timelines: [{ key, replace: false, messages: [message] }], identities: [], quoted: [],
  });
  const delayed = Promise.withResolvers<Response>();
  const removed = { ...head, deleted: true, body: '' };
  hub!.routeHandler = (_, path, body) => path !== '/api/sync' ? null
    : (body as P.SyncRequest).since === undefined ? delayed.promise : reply(12, removed);
  const pending = catchUp(key);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === undefined);
  await reconnectFrom(10);
  expect(page.messages).toEqual([removed]);
  delayed.resolve(reply(11, head));
  await pending;
  expect(page.messages).toEqual([removed]);
});

test('a late reconnect answer cannot overwrite a replacement page with the same key', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [head], fetchedAt: 1, loading: false, hasMore: false });
  const response = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path, body) => path === '/api/sync' && (body as P.SyncRequest).since === 10 ? response.promise : null;
  const reconnect = reconnectFrom(10);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === 10);
  const replacement = { key, messages: [head], fetchedAt: 2, loading: false, hasMore: true };
  state.timelines.set(key, replacement);
  response.resolve(Response.json({
    sync: { ...state.db.sync, seq: 12 }, events: [], timelines: [{ key, replace: true, messages: [] }], identities: [], quoted: [],
  }));
  await reconnect;
  expect(state.timelines.get(key)).toBe(replacement);
  expect(replacement.messages).toEqual([head]);
  expect(replacement.fetchedAt).toBe(2);
});

test('a refused timeline discards saved quotes and old messages outside the new page', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { key } = keepBeforeGap();
  hub!.syncHandler = journalGap;
  hub!.routeHandler = (_method, path) => path === messagePath ? headPage() : null;
  await state.loadTimeline(key, false, { glance: true });
  expect(hub!.requests.some((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key)).toBe(true);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(state.quoted.has('quote')).toBe(false);
  const { catchUp } = await import('../src/client/timelines.ts');
  state.timelines.get(key)!.messages.unshift(makeMsg('old2', 'cnv_1', 'peer', 'older scrollback', 500));
  await catchUp(key);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
});

async function openOffline() {
  state.connect();
  const ws = await hub!.waitWs(1);
  await waitUntil(() => state.connected.value && state.loaded.value);
  hub!.allowWs = false;
  ws.close();
  await waitUntil(() => !state.connected.value);
  return keepBeforeGap();
}

test('a failed fallback fetch keeps the saved cursor until the page succeeds after reconnect', async () => {
  const { key, sync } = await openOffline();
  hub!.syncHandler = refusedTimeline;
  const fetch = globalThis.fetch;
  let pagesAsked = 0;
  globalThis.fetch = ((input, init) => {
    if (String(input).startsWith(messagePath + '?')) {
      if (!pagesAsked++) return Promise.reject(new TypeError('link dropped'));
      return Promise.resolve(headPage());
    }
    return fetch(input, init);
  }) as typeof fetch;
  try {
    const open = state.loadTimeline(key);
    await waitUntil(() => waits.value.get(key)?.step === 'link');
    const pending = state.timelines.get(key)?.from;
    hub!.allowWs = true;
    expect(await state.tryNow()).toBe(true);
    await open;
    expect(pending).toEqual(sync);
    expect(pagesAsked).toBe(2);
    expect(state.timelines.get(key)?.messages).toEqual([head]);
    expect(state.timelines.get(key)?.from).toBeUndefined();
  } finally {
    globalThis.fetch = fetch;
  }
});

test('a late parallel open cannot retry against the replacement timeline or finish its loading indicator', async () => {
  const { key, messages } = await openOffline();
  const first = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  let deltas = 0;
  const staleAnswer = () => Response.json({ sync: state.db.sync, events: [], timelines: [{ key, messages, replace: true }], identities: [], quoted: [] });
  hub!.routeHandler = (_method, path, body) => {
    if (path === messagePath) return fresh.promise;
    if (path !== '/api/sync') return null;
    if ((body as P.SyncRequest).since !== undefined) return journalGap();
    return ++deltas === 1 ? first.promise : staleAnswer();
  };
  const open = state.loadTimeline(key);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
  hub!.allowWs = true;
  expect(await state.tryNow()).toBe(true);
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  first.resolve(staleAnswer());
  try {
    await open;
    expect(deltas).toBe(1);
    expect(waits.value.get(key)?.step).toBe('hub');
    expect(state.timelines.get(key)?.messages).toEqual([]);
  } finally {
    fresh.resolve(headPage());
    await waitUntil(() => {
      state.timelineRev(key).value;
      return state.timelines.get(key)?.loading === false;
    });
  }
  expect(state.timelines.get(key)?.messages).toEqual([head]);
});

test('a refused batch removes saved quotes but leaves a newer live copy intact', async () => {
  const bootstrap = makeBootstrap(10);
  bootstrap.conversations.push(makeConv('other'));
  hub!.bootstrapHandler = () => Response.json(bootstrap);
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { key } = keepBeforeGap();
  const second = keepBeforeGap('c:other', 'withdraw');
  const newer = makeMsg('quote', 'cnv_1', 'peer', 'new version', 900);
  const refusal = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => path === '/api/sync' ? refusal.promise : null;
  const batch = state.glanceBatch([key, second.key]);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  expect(state.quoted.get('quote')?.body).toBe('before the deletion');
  expect(state.quoted.has('withdraw')).toBe(true);
  state.quoted.set(newer.id, newer);
  refusal.resolve(journalGap());
  await batch;
  expect(state.quoted.get('quote')).toBe(newer);
  expect(state.quoted.has('withdraw')).toBe(false);
  expect(state.timelines.get(key)?.messages).toEqual([]);
});

test('an open wins the first refused preview while both calls check local storage', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  await resetSnapshotForTest();
  const { key } = keepBeforeGap();
  keepBeforeGap('p:per_alice');
  const refusal = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => {
    if (path === '/api/sync') return refusal.promise;
    if (path === messagePath || path === '/api/chats/person:per_alice/messages') return headPage();
    return null;
  };
  const batch = state.glanceBatch([key, 'p:per_alice']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  const open = state.loadTimeline(key);
  refusal.resolve(journalGap());
  await Promise.all([open, batch]);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(state.timelines.get(key)?.glance).not.toBe(true);
  await waitUntil(() => !waits.value.has(key));
});

test('opening the second chat during a refused prefetch keeps the new page and finishes the open', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { key } = keepBeforeGap();
  const refusal = Promise.withResolvers<Response>();
  const first = Promise.withResolvers<Response>();
  const history = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => {
    if (path === '/api/sync') return refusal.promise;
    if (path === '/api/conversations/first/messages') return first.promise;
    if (path === messagePath) return headPage();
    if (path === '/api/conversations/cnv_1/history') return history.promise;
    return null;
  };
  const batch = state.glanceBatch(['c:first', key]);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  const open = state.loadTimeline(key);
  refusal.resolve(journalGap());
  await hub!.waitReq((r) => r.path === '/api/conversations/cnv_1/history');
  const promoted = state.timelines.get(key);
  first.resolve(headPage());
  await Promise.all([batch, open]);
  history.resolve(Response.json({ count: 0, done: true }));
  expect(state.timelines.get(key)).toBe(promoted);
  expect(promoted?.glance).not.toBe(true);
  expect(promoted?.messages).toEqual([head]);
  await waitUntil(() => !waits.value.has(key));
});

for (const older of [true, false]) test('network history restores a notice target ' + (older ? 'backfilled after a miss' : 'outside the new page'), async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const original = makeMsg('original', 'cnv_1', 'peer', 'Original', 100, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 3000, {
    kind: 'system', seenVia: ['acc_1'],
    system: [{ account: 'acc_1', event: { v: 1, items: [{ kind: 'pin', event: 'pinned', message: original.id }] } }],
  });
  if (older) {
    state.timelines.set(key, { key, messages: [pin], hasMore: true, loading: false, fetchedAt: 1 });
    state.quoted.apply(original.id, undefined, { seq: 10 });
  }
  let fetched = false;
  hub!.routeHandler = (_method, path, body) => {
    if (path === '/api/conversations/cnv_1/history' && (body as { beforeTs?: number }).beforeTs === (older ? pin.ts : undefined)) {
      fetched = true;
      return Response.json({ count: 1, done: true });
    }
    if (path !== messagePath) return null;
    if (!fetched) return Response.json({ seq: 10, messages: older ? [] : [head], identities: [], hasMore: false });
    return Response.json({ seq: 11, messages: older ? [original] : [head, pin], quoted: older ? [] : [original], identities: [], hasMore: false });
  };
  await state.loadTimeline(key, older);
  if (!older) await waitUntil(() => !waits.value.has(key));
  expect(fetched).toBe(true);
  expect(state.timelines.get(key)?.messages.map(m => m.id)).toEqual(older ? ['original', 'pin'] : ['head', 'pin']);
  expect(state.quoted.noticeTarget(original.id)).toEqual(original);
  expect(state.quoted.sequence(original.id)).toBe(11);
});

test('jumping to a message retires the loading bar for the page it replaced', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const page = Promise.withResolvers<Response>();
  const key = 'c:cnv_1';
  hub!.routeHandler = (_method, path) => {
    if (path === messagePath) return page.promise;
    if (path === '/api/messages/head/context') return headPage();
    return null;
  };
  const open = state.loadTimeline(key);
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  expect(waits.value.get(key)?.step).toBe('hub');
  await state.jumpTo('cnv_1', head.id);
  page.resolve(Response.json({ messages: [], identities: [], hasMore: false }));
  await open;
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(waits.value.has(key)).toBe(false);
});

test('catching up a saved timeline retires its cursor only after success', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { catchUp } = await import('../src/client/timelines.ts');
  const key = 'c:cnv_1';
  const from = { ...state.db.sync!, seq: 3 };
  hub!.syncHandler = () => Response.json({
    sync: state.db.sync, events: [], timelines: [{ key, replace: false, messages: [] }], identities: [], quoted: [],
  });
  state.timelines.set(key, { key, messages: [head], from, hasMore: false, loading: false });
  await catchUp(key);
  await catchUp(key);
  const cursors = hub!.requests.filter((r) => r.path === '/api/sync').map((r) => (r.body as P.SyncRequest).timelines?.[0]?.seq);
  expect(cursors).toEqual([from.seq, state.db.sync!.seq]);
  expect(state.timelines.get(key)?.from).toBeUndefined();
});

const removeRoom = { t: 'conversation.removed', id: 'cnv_1' } as const;
const rejoinRoom = { t: 'conversation', conversation: makeConv('cnv_1') } as const;

const previewOf = (m: P.MessageView): P.MessagePreview => ({ id: m.id, ts: m.ts, text: m.body, kind: m.kind, authorId: m.authorId });

for (const mode of ['socket', 'split', 'same frame', 'unnumbered', 'commit later', 'page first']) {
  test(`a held purge cannot erase rejoined pages from a newer batch (${mode})`, async () => {
    const { syncSettled } = await import('../src/client/connection.ts');
    const { persistNow, cachedTimelineAsync } = await import('../src/snapshot.ts');
    const b = makeBootstrap(10);
    const direct = makeConv('cnv_1');
    const thread = { ...makeConv('thread'), shape: 'thread' as const, parentId: 'channel', peerPersonId: null };
    b.conversations = [direct, thread, makeConv('channel')];
    state.applyBootstrap(b);
    const dm = { ...head, body: 'after rejoining' };
    const reply = makeMsg('reply', thread.id, 'peer', 'returned thread', 1000);
    const other = makeMsg('other', 'channel', 'peer', 'newer message', 3000);
    const fresh = [
      { key: 'c:cnv_1', messages: [dm], replace: true },
      { key: 'p:per_alice', messages: [dm], conversationIds: [direct.id], replace: true },
      { key: 'k:channel', messages: [reply, other], conversationIds: ['channel', thread.id], replace: true },
    ];
    state.quoted.set(dm.id, head);
    state.quoted.set(reply.id, reply);
    const split = mode === 'split';
    if (split) for (let i = 0; i < MAX_SYNC_TIMELINES; i++) {
      const key = 'c:unrelated' + i;
      state.timelines.set(key, { key, messages: [], loading: false, hasMore: true, fetchedAt: 1 });
    }
    for (const { key, messages, conversationIds } of fresh) {
      state.timelines.set(key, { key, messages: [{ ...messages[0]!, body: 'old' }], conversationIds, loading: false, hasMore: true, fetchedAt: 1 });
      pages.touch(key);
    }
    await persistNow();
    const inbox = { sync: { ...state.db.sync!, seq: 11 }, boot: 'test', events: [], timelines: [], identities: [], quoted: [] };
    if (!split) hub!.resume = inbox;
    const asked = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Uint8Array>();
    let requests = 0;
    using _sync = answerLocally((path, init) => {
      if (path !== '/api/sync') return;
      requests++;
      const req = JSON.parse(String(init?.body)) as P.SyncRequest;
      if (req.since !== undefined) return Response.json({ ...inbox, timelines: req.timelines?.map(({ key }) => ({ key, messages: [], replace: false })) });
      // Hold the body after headers arrive so a slow frame cannot trigger a second request.
      return new Response(new ReadableStream({
        async pull(controller) {
          if (req.timelines?.[0]?.key === 'c:cnv_1') asked.resolve();
          controller.enqueue(await pending.promise);
          controller.close();
        },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } });
    });
    state.connect();
    const socket = await hub!.waitWs();
    await asked.promise;
    const { ws } = await import('../src/client/connection.ts');
    // An earlier move must not take the new copy out of its room before the purge is replayed.
    socket.send(JSON.stringify([messageEvent({ ...head, conversationId: 'before' }), { t: 'sync', seq: 12 }]));
    const removed: P.ClientEvent[] = [removeRoom, { t: 'conversation.removed', id: thread.id }];
    const back: P.ClientEvent[] = [
      { t: 'conversation', conversation: { ...direct, lastMessage: previewOf(dm) } },
      { t: 'conversation', conversation: { ...thread, lastMessage: previewOf(reply) } },
    ];
    const same = mode === 'same frame';
    const send = async (events: P.ClientEvent[]) => {
      const frame = JSON.stringify(events);
      const received = Promise.withResolvers<void>();
      const onFrame = (e: MessageEvent) => { if (e.data === frame) received.resolve(); };
      ws!.addEventListener('message', onFrame);
      socket.send(frame);
      await received.promise;
      ws!.removeEventListener('message', onFrame);
    };
    const later = mode === 'commit later' || mode === 'page first';
    const edit = messageEvent({ ...dm, body: 'earlier edit' });
    const waiting = { t: 'sync.pending', seq: 14 } as const;
    if (mode === 'unnumbered') {
      // A prior hub sends no indication of which write will cover these changes.
      await send([edit]);
      await send(removed);
    } else if (mode === 'commit later') {
      await send([edit, waiting]);
      await send([...removed, waiting]);
    } else if (!same && !later) await send([...removed, { t: 'sync', seq: 13 }]);
    const commit: P.ClientEvent[] = [...(same ? removed : []), ...back, { t: 'sync', seq: 14 }];
    if (!later) await send(commit);
    expect(state.db.sync!.seq).toBe(10);
    pending.resolve(new TextEncoder().encode(JSON.stringify({ ...inbox, sync: { ...inbox.sync, seq: 14 }, timelines: fresh })));
    await syncSettled();
    if (later) {
      if (mode === 'page first') {
        await send([edit, waiting]);
        await send([...removed, waiting]);
      }
      expect(state.db.sync!.seq).toBe(12);
      expect(state.quoted.peek(dm.id)).toEqual(dm);
      expect(state.timelines.get('c:cnv_1')?.messages).toEqual([dm]);
      await send(commit);
    }
    expect(state.db.sync!.seq).toBe(14);
    for (const { key, messages, conversationIds } of fresh) {
      expect(state.timelines.get(key)?.messages).toEqual(messages);
      expect(state.timelines.get(key)?.conversationIds).toEqual(conversationIds);
    }
    expect(state.quoted.peek(dm.id)).toEqual(dm);
    expect(state.quoted.peek(reply.id)).toEqual(reply);
    expect(requests).toBe(split ? 2 : 1);
    await persistNow();
    pages.clear();
    await resetSnapshotForTest();
    for (const { key, messages } of fresh) expect((await cachedTimelineAsync(key))?.messages).toEqual(messages);
    // A genuinely newer removal must still win.
    state.applyEvents([...removed, { t: 'sync', seq: 15 }]);
    expect(state.timelines.has('c:cnv_1')).toBe(false);
    expect(state.timelines.get('p:per_alice')?.messages).toEqual([]);
    expect(state.timelines.get('k:channel')?.messages).toEqual([other]);
  });
}

for (const key of ['k:channel', 'p:per_alice']) {
  test(`a reconnect delta with the first message keeps loaded scrollback (${key})`, async () => {
    const stream = key.startsWith('k:');
    const b = makeBootstrap(10);
    const room = stream ? { ...makeConv('thread'), shape: 'thread' as const, parentId: 'channel' } : makeConv('cnv_1');
    const other = stream ? 'channel' : 'other';
    b.conversations = [makeConv(other), ...(stream ? [] : [room])];
    state.applyBootstrap(b);
    const history = Array.from({ length: 120 }, (_, i) => makeMsg('old' + i, other, 'peer', 'older', i + 1));
    const fresh = makeMsg('new', room.id, 'peer', 'first', 200);
    const conversationIds = [other, room.id];
    state.timelines.set(key, { key, messages: history.slice(), conversationIds: stream ? [other] : conversationIds, loading: false, hasMore: true, fetchedAt: 1 });
    hub!.syncHandler = req => Response.json({
      sync: { ...state.db.sync, seq: 11 }, identities: [], quoted: [],
      events: req.since === undefined ? [] : [{ t: 'conversation', conversation: { ...room, lastMessage: previewOf(fresh) } }],
      timelines: [{ key, replace: req.since === undefined, messages: [fresh], conversationIds }],
    });
    await reconnectFrom(10);
    const page = state.timelines.get(key)!;
    expect(page.from).toBeUndefined();
    expect(page.messages).toEqual([...history, fresh]);
    expect(page.conversationIds).toEqual(conversationIds);
    expect(hub!.requests.filter(r => r.path === '/api/sync')).toHaveLength(1);
  });
}

test('a person page can arrive between a pending removal and its commit', async () => {
  const { catchUp } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'p:per_alice';
  const page = { key, messages: [head], conversationIds: ['cnv_1'], loading: false, hasMore: false, fetchedAt: 1 };
  state.timelines.set(key, page);
  state.quoted.set(head.id, head);
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const loading = catchUp(key);
  await hub!.waitReq(r => r.path === '/api/sync');
  const waiting = { t: 'sync.pending', seq: 12 } as const;
  state.applyEvents([messageEvent({ ...head, body: 'obsolete' }), waiting]);
  state.applyEvents([removeRoom, waiting]);
  expect(page.messages).toEqual([]);
  expect(state.quoted.has(head.id)).toBe(false);
  const fresh = { ...head, body: 'rejoined' };
  delayed.resolve(Response.json({
    sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [fresh],
    timelines: [{ key, replace: true, messages: [fresh], conversationIds: ['cnv_1'] }],
  }));
  await loading;
  expect(state.db.sync!.seq).toBe(10);
  state.applyEvents([rejoinRoom, { t: 'sync', seq: 12 }]);
  expect(page.messages).toEqual([fresh]);
  expect(page.conversationIds).toEqual(['cnv_1']);
  expect(state.quoted.peek(head.id)).toEqual(fresh);
});

test('a mounted room that returns after a pending removal gets a new page', async () => {
  state.applyBootstrap(makeBootstrap(10));
  await reconnectFrom(10);
  const key = 'c:cnv_1';
  const hide = showTimeline(['cnv_1'], key);
  const fresh = { ...head, id: 'returned' };
  hub!.routeHandler = (_, path) => path === messagePath
    ? Response.json({ seq: 11, messages: [fresh], identities: [], hasMore: false }) : null;
  try {
    state.timelines.set(key, { key, messages: [head], loading: false, hasMore: false, fetchedAt: 1 });
    state.applyEvents([removeRoom, { t: 'sync.pending', seq: 11 }]);
    expect(state.timelines.has(key)).toBe(false);
    state.applyEvents([{ t: 'conversation', conversation: makeConv('cnv_1', 0, previewOf(fresh)) }, { t: 'sync', seq: 11 }]);
    await waitUntil(() => {
      state.timelineRev(key).value;
      return state.timelines.get(key)?.messages[0]?.id === fresh.id;
    });
    expect(state.timelines.get(key)?.messages).toEqual([fresh]);
  } finally {
    hide();
  }
});

for (const key of ['p:per_alice', 'k:channel']) for (const timing of ['same frame', 'later backfill', 'already listed', 'backfill with live']) {
  test(`a live rejoin recovers shared history older than the newest message (${key}, ${timing})`, async () => {
    const b = makeBootstrap(10);
    const stream = key.startsWith('k:');
    const room = stream ? { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' } : makeConv('cnv_1');
    const other = makeMsg('other', stream ? 'channel' : 'other', 'peer', 'newer', 3000);
    b.conversations = [room, makeConv(other.conversationId)];
    state.applyBootstrap(b);
    await reconnectFrom(10);
    const conversationIds = [other.conversationId, room.id];
    const fresh = { ...head, id: 'returned' };
    state.timelines.set(key, { key, messages: [head, other], conversationIds, loading: false, hasMore: false, fetchedAt: 1 });
    const together = timing === 'backfill with live';
    const live = { ...fresh, id: 'live', ts: 2500 };
    const messages = together ? [fresh, live, other] : [fresh, other];
    hub!.syncHandler = () => Response.json({
      sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: true, messages, conversationIds }],
    });
    const later = timing !== 'same frame';
    if (later) state.applyEvents([removeRoom, { t: 'conversation', conversation: room }, { t: 'sync', seq: 11 }]);
    if (timing === 'already listed') {
      // A page received before the backfill can already list the empty route.
      const { applyTimeline } = await import('../src/client/timelines.ts');
      applyTimeline(state.timelines.get(key)!, { key, messages: [other], replace: true, conversationIds }, 11);
    }
    state.applyEvents([
      ...(later ? [] : [removeRoom]),
      { t: 'conversation', conversation: { ...room, lastMessage: previewOf(together ? live : fresh) }, ...(together ? { backfilled: true as const } : {}) },
      ...(together ? [messageEvent(live)] : []),
      // Another conversation in this frame already has its newest message.
      { t: 'conversation', conversation: { ...makeConv(other.conversationId), lastMessage: previewOf(other) } },
      { t: 'sync', seq: 12 },
    ]);
    const current = () => state.timelines.get(key)!;
    expect(current().from?.seq).toBe(-1);
    await waitUntil(() => {
      state.timelineRev(key).value;
      return current().messages.some(m => m.id === fresh.id);
    });
    expect(current().messages).toEqual(messages);
    expect(current().conversationIds).toEqual(conversationIds);
    expect(hub!.requests.filter(r => r.path === '/api/sync').map(r => (r.body as P.SyncRequest).since)).toEqual([10, undefined]);
  });
}

test('a thread that returns in a later frame gets a fresh page after scrollback finishes', async () => {
  const b = makeBootstrap(10);
  const room = { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' };
  b.conversations = [room, makeConv('channel')];
  state.applyBootstrap(b);
  await reconnectFrom(10);
  const key = 'k:channel';
  const newer = makeMsg('newer', 'channel', 'peer', 'newer', 3000);
  const fresh = { ...head, id: 'returned' };
  const conversationIds = ['channel', room.id];
  state.timelines.set(key, { key, messages: [head, newer], conversationIds, loading: false, hasMore: true, fetchedAt: 1 });
  const older = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path.endsWith('/stream') ? older.promise : null;
  hub!.syncHandler = (req) => Response.json({
    sync: { ...state.db.sync, seq: 12 }, events: [], identities: [], quoted: [],
    timelines: req.timelines?.map(({ key, seq }) => ({ key, replace: seq < 11, messages: seq < 11 ? [fresh, newer] : [], conversationIds })),
  });
  const loading = state.loadTimeline(key, true);
  await hub!.waitReq((r) => r.path.includes('/stream?'));
  state.applyEvents([removeRoom, { t: 'sync', seq: 11 }]);
  state.db.sync = { ...state.db.sync!, seq: 11 };
  state.applyEvents([{ t: 'conversation', conversation: { ...room, lastMessage: previewOf(fresh) } }, { t: 'sync', seq: 12 }]);
  older.resolve(Response.json({ messages: [head], identities: [], hasMore: true, conversationIds }));
  await loading;
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.messages[0]?.id === fresh.id;
  });
  expect(state.timelines.get(key)?.messages).toEqual([fresh, newer]);
  expect(state.timelines.get(key)?.from).toBeUndefined();
  expect(hub!.requests.filter(r => r.path === '/api/sync').map(r => (r.body as P.SyncRequest).since)).toEqual([10, undefined]);
});

for (const partial of ['chat', 'mail', 'neither']) {
  test(`a rejoined chat replaces only chat rows in a mixed page (${partial} partial)`, async () => {
    const { timelineResume } = await import('../src/client/timelines.ts');
    const { applySync } = await import('../src/client/sync.ts');
    state.applyBootstrap(makeBootstrap(10));
    const key = 'p:per_alice';
    const id = 'email:account:peer';
    state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mth_mail'] } as P.MailChatView);
    const mail = makeMsg('mail', 'mth_mail', 'peer', 'mail', 1000, { network: 'email' });
    const fresh = { ...head, id: 'returned', ts: partial === 'mail' ? 500 : 1500 };
    const conversationIds = [head.conversationId];
    state.timelines.set(key, { key, messages: [mail, head], conversationIds, loading: false, hasMore: partial === 'mail', fetchedAt: 1 });
    const resume = timelineResume(state.db.sync!);
    const base = { boot: 'test', events: [], identities: [], quoted: [] };
    resume.batches.push({
      ...base, sync: { ...state.db.sync!, seq: 14 },
      timelines: [{ key, replace: true, messages: [fresh], conversationIds, hasMore: partial === 'chat' }],
    });
    applySync({ ...base, sync: { ...state.db.sync!, seq: 12 }, timelines: [] }, resume);
    state.applyEvents([removeRoom, rejoinRoom, { t: 'sync', seq: 13 }]);
    const page = state.timelines.get(key)!;
    expect(page.messages).toEqual(partial === 'mail' ? [fresh, mail] : [mail, fresh]);
    expect(page.hasMore).toBe(partial !== 'neither');
    expect(page.before).toBe(partial === 'chat' ? '1500:returned' : partial === 'mail' ? '1000:mail' : undefined);
  });
}

test('mixed scrollback keeps its mail boundary when the chat anchor leaves the page', async () => {
  const { applyTimelineDelta, messageCursor } = await import('../src/syncmodel.ts');
  const mail = makeMsg('mail', 'mth_mail', 'peer', 'mail', 500, { network: 'email' });
  const edge = { ...head, id: 'previous:anchor' };
  const anchor = messageCursor(edge);
  const page = { messages: [mail, edge], hasMore: true, before: anchor };
  const replace = (messages: P.MessageView[]) => applyTimelineDelta(page, { key: 'p:per_alice', replace: true, messages, hasMore: true }, true);
  replace([]);
  expect(page.before).toBe(anchor);
  replace([head]);
  expect(page.before).toBe(anchor);
  expect(page.messages).toEqual([mail, head]);
});

test('a live rejoin in a mixed chat is checked after an earlier mail refresh', async () => {
  const { catchUp } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  await reconnectFrom(10);
  const key = 'p:per_alice';
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mth_mail'] } as P.MailChatView);
  const mail = makeMsg('mail', 'mth_mail', 'peer', 'mail', 3000, { network: 'email' });
  const conversationIds = [head.conversationId];
  const page = { key, messages: [head, mail], conversationIds, loading: false, hasMore: false, fetchedAt: 1 };
  state.timelines.set(key, page);
  const quote = makeMsg('quote', head.conversationId, 'peer', 'current target', 100);
  const fresh = { ...head, id: 'returned', replyToId: quote.id };
  const path = '/api/chats/person:per_alice/messages';
  const pending = Promise.withResolvers<Response>();
  let requests = 0;
  hub!.routeHandler = (_, url) => {
    if (url !== path) return null;
    if (++requests === 1) return pending.promise;
    return Response.json({ messages: [fresh, mail], identities: [], quoted: [quote], seq: 12, conversationIds, hasMore: false });
  };
  const old = catchUp(key);
  await hub!.waitReq((r) => r.path.startsWith(path + '?'));
  state.applyEvents([removeRoom, { t: 'conversation', conversation: makeConv(head.conversationId, 0, previewOf(fresh)) }, { t: 'sync', seq: 12 }]);
  pending.resolve(Response.json({ messages: [head, mail], identities: [], seq: 10, conversationIds, hasMore: false }));
  await old;
  await waitUntil(() => state.quoted.get(quote.id)?.body === quote.body);
  expect(requests).toBe(2);
  expect(page.messages).toEqual([fresh, mail]);
  expect(page.conversationIds).toEqual(conversationIds);
  expect(hub!.requests.filter(r => r.path === '/api/sync').map(r => (r.body as P.SyncRequest).since)).toEqual([10]);
});

test('a mixed page refresh waits for consecutive loads of the same page', async () => {
  const { catchUp, underWay } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  await reconnectFrom(10);
  const key = 'p:per_alice';
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mth_mail'] } as P.MailChatView);
  const page = { key, messages: [] as P.MessageView[], loading: true, hasMore: true };
  state.timelines.set(key, page);
  const path = '/api/chats/person:per_alice/messages';
  hub!.routeHandler = (_, url) => url === path ? Response.json({ messages: [head], identities: [], hasMore: false }) : null;
  const first = underWay.begin(key);
  const done = underWay.whenDone(key)!;
  const refreshing = catchUp(key, true);
  first();
  const second = underWay.begin(key);
  // The next page load started before the first one's waiters ran.
  await done;
  page.loading = false;
  second();
  await refreshing;
  expect(page.messages).toEqual([head]);
  expect(hub!.requests.filter(r => r.path.startsWith(path + '?'))).toHaveLength(1);
});

test('a purge retires a live quote from an earlier unnumbered frame at the same journal position', () => {
  state.applyBootstrap(makeBootstrap(10));
  state.quoted.set(head.id, head);
  state.applyEvents([messageEvent({ ...head, body: 'before purge' })]);
  state.applyEvents([removeRoom, { t: 'sync', seq: 11 }]);
  expect(state.quoted.has(head.id)).toBe(false);
});

for (const late of ['page', 'refusal', 'rejection']) {
  test(`one reconnect request takes over an interrupted prefetch batch despite a late ${late}`, async () => {
    state.connect();
    const socket = await hub!.waitWs();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const saved = keepBeforeGap();
    const cold = 'c:other';
    const other = makeMsg('other', 'other', 'peer', 'fresh', 2000);
    const old = { ...other, body: 'obsolete' };
    const newest = makeMsg('live', 'other', 'peer', 'arrived during prefetch', 3000);
    const started = Promise.withResolvers<AbortSignal | null | undefined>();
    const delayed = Promise.withResolvers<Response>();
    const fetch = globalThis.fetch;
    // The network has delivered the response but the page has yet to consume it.
    // Aborting the request alone cannot recall the result.
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (input !== '/api/sync?ahead=1') return fetch(input, init);
      started.resolve(init?.signal);
      return delayed.promise;
    }) as typeof fetch;
    const asks: P.SyncRequest[] = [];
    hub!.syncHandler = (req) => {
      asks.push(req);
      return Response.json({
        sync: { ...state.db.sync, seq: 13 }, events: [removeRoom, rejoinRoom], identities: [], quoted: [other],
        timelines: req.timelines?.map(({ key }) => ({ key, replace: true, messages: key === cold ? [other, newest] : [head] })),
      });
    };
    const mail = 'c:mth_mail';
    hub!.routeHandler = (_, path) => path === '/api/mail/chats/mth_mail/messages'
      ? Response.json({ messages: [], identities: [], hasMore: false }) : null;
    const batch = state.glanceBatch([saved.key, cold, mail]);
    const signal = await started.promise;
    try {
      state.applyEvents([messageEvent(newest)]);
      expect(state.timelines.get(cold)?.messages).toEqual([newest]);
      hub!.allowWs = false;
      socket.close();
      await waitUntil(() => !state.connected.value);
      hub!.allowWs = true;
      await reconnectFrom(10);
      expect(asks.map((req) => req.timelines?.map(({ key, seq }) => [key, seq]))).toEqual([[[saved.key, 3], [cold, -1]]]);
      expect(signal?.aborted).toBe(true);
      expect(state.timelines.get(cold)).toMatchObject({ loading: false, messages: [other, newest] });
      await state.loadTimeline(cold);
      await waitUntil(() => !waits.value.has(cold));
    } finally {
      globalThis.fetch = fetch;
      if (late === 'rejection') delayed.reject(new DOMException('cancelled', 'AbortError'));
      else delayed.resolve(late === 'refusal' ? journalGap() : Response.json({
        sync: { ...state.db.sync, seq: 10 }, events: [], identities: [], quoted: [old],
        timelines: [{ key: cold, replace: true, messages: [old] }, { key: saved.key, replace: true, messages: saved.messages }],
      }));
      await batch;
    }
    expect(state.timelines.get(cold)).toMatchObject({ loading: false, glance: false, messages: [other, newest] });
    expect(state.timelines.get(saved.key)?.messages).toEqual([head]);
    expect(state.quoted.get(other.id)).toEqual(other);
    expect(asks.length).toBe(1);
    expect(state.timelines.has(mail)).toBe(false);
  });
}

test('aborting a prefetch after another sync pinned its pages still requests a full first page', async () => {
  const { timelineResume } = await import('../src/client/timelines.ts');
  state.connect();
  const socket = await hub!.waitWs();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const saved = keepBeforeGap();
  const cold = 'c:other';
  const first = makeMsg('first', 'other', 'peer', 'earlier', 1000);
  const live = makeMsg('live', 'other', 'peer', 'newest', 2000);
  const delayed = Promise.withResolvers<Response>();
  const asks: P.SyncRequest[] = [];
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const batch = state.glanceBatch([saved.key, cold]);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  hub!.routeHandler = null;
  hub!.syncHandler = (req) => {
    asks.push(req);
    const timelines = req.timelines?.map(({ key, seq }) => {
      const replace = key === cold && seq < 0;
      return { key, replace, messages: replace ? [first, live] : [] };
    });
    return Response.json({ sync: state.db.sync, events: [], identities: [], quoted: [], timelines });
  };
  try {
    // An early socket asked from an older inbox than either saved copy. Its catch-up
    // records both loads for a check when they finish, before this connection drops.
    const sync = state.db.sync!;
    const earlier = { ...sync, seq: 2 };
    timelineResume(earlier).apply({ sync, boot: 'boot-1', events: [], identities: [], quoted: [], timelines: [] });
    expect(state.timelines.get(cold)?.from).toEqual(earlier);
    expect(state.timelines.get(saved.key)?.from).toEqual(earlier);
    state.applyEvents([messageEvent(live)]);
    hub!.allowWs = false;
    socket.close();
    await waitUntil(() => !state.connected.value);
    expect(state.timelines.get(cold)?.fetchedAt).toBeUndefined();
    hub!.allowWs = true;
    await reconnectFrom(sync.seq);
    expect(state.timelines.get(cold)?.messages).toEqual([first, live]);
    expect(asks.map((req) => req.timelines?.map(({ key, seq }) => [key, seq]))).toEqual([[[saved.key, earlier.seq], [cold, -1]]]);
  } finally {
    delayed.resolve(journalGap());
    await batch;
  }
});

for (const mode of ['direct', 'person', 'stream', 'socket'] as const) {
  test(`reconnect covers a purge even when the saved page is ahead of the inbox (${mode})`, async () => {
    const b = makeBootstrap(10);
    const stream = mode === 'stream';
    const room = stream ? { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' } : makeConv('cnv_1');
    if (stream) b.conversations = [room, makeConv('channel')];
    state.applyBootstrap(b);
    const key = stream ? 'k:channel' : mode === 'direct' ? 'c:cnv_1' : 'p:per_alice';
    const conversationIds = stream ? ['channel', room.id] : [room.id];
    const from = { ...state.db.sync!, seq: 13 };
    const fresh = { ...head, body: 'after rejoining' };
    state.timelines.set(key, { key, from, messages: [fresh], conversationIds, loading: false, hasMore: false });
    const events: P.ClientEvent[] = [removeRoom, { t: 'conversation', conversation: room }];
    const sync = { ...from, seq: 14 };
    const socket = mode === 'socket';
    if (socket) hub!.resume = { sync, boot: 'test', events, timelines: [], identities: [], quoted: [] };
    const cursors: number[] = [];
    hub!.syncHandler = (req) => {
      const timelines = (req.timelines ?? []).map(({ key, seq }) => {
        cursors.push(seq);
        // The purge was at 11. A page asking from 13 would get an empty delta.
        const replace = seq < 11;
        return { key, replace, messages: replace ? [fresh] : [], conversationIds };
      });
      return Response.json({ sync, events: socket ? [] : events, timelines, identities: [], quoted: [] });
    };
    if (socket) {
      const { syncSettled } = await import('../src/client/connection.ts');
      state.connect();
      // The early socket asked from 10 before the newer snapshot finished loading.
      state.applyBootstrap(makeBootstrap(13));
      await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
      await syncSettled();
    } else await reconnectFrom(10);
    expect(state.timelines.get(key)?.messages).toEqual([fresh]);
    expect(state.timelines.get(key)?.from).toBeUndefined();
    expect(cursors).toEqual([10]);
  });
}

for (const timing of ['before', 'during']) {
  for (const key of ['c:cnv_1', 'k:channel']) {
    test(`a page loading ${timing} reconnect recovers new history after a replayed purge (${key})`, async () => {
      const b = makeBootstrap(10);
      const room = { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' };
      b.conversations = [room, makeConv('channel')];
      state.applyBootstrap(b);
      const path = key.startsWith('k:') ? '/api/conversations/channel/stream' : messagePath;
      const sync = { ...state.db.sync!, seq: 13 };
      const fresh = { messages: [head], conversationIds: ['channel', room.id], hasMore: true };
      const initial = Promise.withResolvers<Response>();
      const past = Promise.withResolvers<Response>();
      const reply = Promise.withResolvers<Response>();
      hub!.routeHandler = (_, p, body) => {
        if (p === path) return timing === 'before' ? past.promise : Response.json({ ...fresh, identities: [] });
        if (p !== '/api/sync') return null;
        return (body as P.SyncRequest).since === undefined ? reply.promise : initial.promise;
      };
      let older: Promise<void> | undefined;
      if (timing === 'before') {
        state.timelines.set(key, { key, ...fresh, from: sync, loading: false });
        older = state.loadTimeline(key, true);
        await hub!.waitReq((r) => r.path.startsWith(path + '?') && r.path.includes('before='));
      }
      const reconnect = reconnectFrom(10);
      await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === 10);
      if (timing === 'during') await state.loadTimeline(key);
      expect(state.timelines.get(key)?.messages).toEqual([head]);
      initial.resolve(Response.json({ sync, events: [removeRoom, { t: 'conversation', conversation: room }], timelines: [], identities: [], quoted: [] }));
      await reconnect;
      expect(state.timelines.get(key)?.from?.seq).toBe(10);
      if (older) {
        past.resolve(Response.json({ messages: [], identities: [], hasMore: true }));
        await older;
      }
      await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.seq === 10);
      reply.resolve(Response.json({ sync, events: [], timelines: [{ key, replace: true, ...fresh }], identities: [], quoted: [] }));
      await waitUntil(() => {
        state.timelineRev(key).value;
        return state.timelines.get(key)?.messages[0]?.id === head.id;
      });
      expect(state.timelines.get(key)?.from).toBeUndefined();
    });
  }
}

for (const key of ['k:channel', 'p:per_alice']) {
  for (const mode of ['open', 'prefetch']) {
    test(`a replayed purge covers a shared page still waiting for its first reply (${key}, ${mode})`, async () => {
      const b = makeBootstrap(10);
      const stream = key.startsWith('k:');
      const room = stream ? { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' } : makeConv('cnv_1');
      b.conversations = [room, makeConv('channel')];
      state.applyBootstrap(b);
      const path = stream ? '/api/conversations/channel/stream' : '/api/chats/person:per_alice/messages';
      const conversationIds = stream ? ['channel', room.id] : [room.id];
      const fresh = { messages: [head], conversationIds, hasMore: false };
      const initial = Promise.withResolvers<Response>();
      const first = Promise.withResolvers<Response>();
      const recovery = Promise.withResolvers<Response>();
      hub!.routeHandler = (_, p, body) => {
        if (p === path) return first.promise;
        if (p !== '/api/sync') return null;
        const req = body as P.SyncRequest;
        if (req.since !== undefined) return initial.promise;
        return req.timelines?.[0]?.seq === -1 ? first.promise : recovery.promise;
      };
      const reconnect = reconnectFrom(10);
      await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).since === 10);
      const ahead = mode === 'prefetch';
      const load = ahead ? state.glanceBatch([key, 'c:other']) : state.loadTimeline(key);
      await hub!.waitReq((r) => ahead ? r.path === '/api/sync?ahead=1' : r.path.startsWith(path + '?'));
      expect(state.timelines.get(key)).toMatchObject({ loading: true, messages: [] });
      const sync = { ...state.db.sync!, seq: 14 };
      initial.resolve(Response.json({ sync, events: [removeRoom, { t: 'conversation', conversation: room }], timelines: [], identities: [], quoted: [] }));
      await reconnect;
      // The first page already includes the rejoined room. Without its purge position
      // the client has to discard those rows and check again from the older inbox.
      const answer = { sync, events: [], timelines: [{ key, replace: true, ...fresh }], identities: [], quoted: [] };
      first.resolve(Response.json(ahead ? { ...answer, sync: { ...sync, seq: 13 } } : { ...fresh, identities: [] }));
      await load;
      expect(state.timelines.get(key)?.from?.seq).toBe(10);
      const check = await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
      expect((check.body as P.SyncRequest).timelines).toMatchObject([{ key, seq: 10 }]);
      recovery.resolve(Response.json(answer));
      await waitUntil(() => {
        state.timelineRev(key).value;
        return state.timelines.get(key)?.messages[0]?.id === head.id;
      });
      expect(state.timelines.get(key)?.conversationIds).toEqual(conversationIds);
      expect(state.timelines.get(key)?.from).toBeUndefined();
    });
  }
}

for (const source of ['timeline', 'quote']) {
  test(`a purge removes moved activity without a pending read (${source})`, () => {
    const b = makeBootstrap(10);
    const target = { ...makeConv('target'), shape: 'group' as const, peerPersonId: null };
    b.conversations.push(target);
    state.applyBootstrap(b);
    const key = 'c:cnv_1';
    const row: P.ElsewhereView = {
      place: 'previous', placeKind: 'conversation', title: 'Previous', others: [], messageId: 'moved',
      ts: head.ts, unread: false, awaits: false,
    };
    const other = { ...row, messageId: 'other' };
    const dm = { key, messages: [head], elsewhere: [row, other], loading: false, hasMore: false };
    state.timelines.set(key, dm);
    const moved = { ...head, id: row.messageId, conversationId: target.id };
    if (source === 'quote') state.quoted.set(moved.id, moved);
    else state.timelines.set('c:target', { key: 'c:target', messages: [moved], loading: false, hasMore: false });
    state.applyEvents([{ t: 'conversation.removed', id: target.id }]);
    expect(dm.elsewhere).toEqual([other]);
    expect(dm.messages).toEqual([head]);
  });
}

test('a live destination expires once every read that predates the move finishes', async () => {
  const { pageRead } = await import('../src/client/history.ts');
  state.applyBootstrap(makeBootstrap(10));
  const early = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const first = pageRead(early.promise);
  const moved = { ...head, conversationId: 'target' };
  const old = { ...moved, id: 'old' };
  state.applyEvents([messageEvent(moved), messageEvent(old), { t: 'sync', seq: 11 }]);
  const second = pageRead(later.promise);
  state.applyEvents([messageEvent(moved), { t: 'sync', seq: 12 }]);
  early.resolve();
  await first;
  state.applyEvents([{ t: 'conversation.removed', id: 'target' }, { t: 'sync', seq: 13 }]);
  later.resolve();
  const { gone } = await second;
  expect(gone.ids.has(old.id)).toBe(false);
  expect(gone.ids.has(moved.id)).toBe(true);
});

for (const mode of ['reload', 'older', 'newer', 'jump', 'prefetch', 'moved again'] as const) {
  test(`a purge sees moves to an unopened room during a pending read (${mode})`, async () => {
    const { reload } = await import('../src/client/timelines.ts');
    const b = makeBootstrap(10);
    b.conversations.push(makeConv('target'));
    hub!.bootstrapHandler = () => Response.json(b);
    state.connect();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'c:cnv_1';
    const other = { ...head, id: 'other', ts: head.ts + (mode === 'newer' ? -1 : 1) };
    if (mode !== 'prefetch') state.timelines.set(key, {
      key, messages: [mode === 'reload' ? head : other], loading: false, hasMore: true, detached: mode === 'newer',
    });
    const path = mode === 'prefetch' ? '/api/sync' : mode === 'jump' ? '/api/messages/head/context' : messagePath;
    const delayed = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, p) => p === path ? delayed.promise : null;
    const load = mode === 'reload' ? reload(key)
      : mode === 'jump' ? state.jumpTo(head.conversationId, head.id)
      : mode === 'prefetch' ? state.glanceBatch([key, 'c:unrelated'])
      : mode === 'newer' ? state.loadNewer(key) : state.loadTimeline(key, true);
    await hub!.waitReq((r) => r.path.split('?')[0] === path);
    state.applyEvents([messageEvent({ ...head, conversationId: 'target' }), { t: 'sync', seq: 11 }]);
    expect(state.timelines.has('c:target')).toBe(false);
    expect(state.quoted.has(head.id)).toBe(false);
    if (mode === 'moved again') state.applyEvents([messageEvent(head), { t: 'sync', seq: 12 }]);
    state.applyEvents([{ t: 'conversation.removed', id: 'target' }, { t: 'sync', seq: 13 }]);
    const messages = mode === 'reload' ? [] : [head];
    delayed.resolve(Response.json(mode === 'prefetch' ? {
      sync: { ...state.db.sync, seq: 10 }, events: [], identities: [], quoted: [], timelines: [{ key, replace: true, messages }],
    } : { messages, identities: [], hasMore: true }));
    await load;
    const expected = mode === 'reload' || mode === 'prefetch' ? [] : mode === 'moved again' ? [head, other] : [other];
    expect(state.timelines.get(key)?.messages).toEqual(expected);
  });
}

test('a purge followed by rejoining while offline keeps only the new room and its fresh quotes', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const old = { key, messages: [head], loading: false, hasMore: true, fetchedAt: 1 };
  state.timelines.set(key, old);
  state.quoted.set(head.id, head);
  const quote = { ...head, id: 'fresh' };
  const reply = { ...head, id: 'reply', replyToId: quote.id };
  hub!.syncHandler = () => Response.json({
    sync: { ...state.db.sync, seq: 14 }, events: [removeRoom, rejoinRoom], identities: [], quoted: [quote],
    timelines: [{ key, replace: true, messages: [reply], hasMore: true }],
  });
  const seen: string[][] = [];
  const stop = effect(() => {
    state.timelineRev(key).value;
    seen.push(state.timelines.get(key)?.messages.map((m) => m.id) ?? []);
  });
  try {
    await reconnectFrom(10);
    flush();
    expect(seen).toContainEqual([reply.id]);
    expect(seen).not.toContainEqual([]);
  } finally {
    stop();
  }
  expect(state.timelines.get(key)).not.toBe(old);
  expect(state.timelines.get(key)?.messages).toEqual([reply]);
  expect(state.quoted.get(quote.id)).toEqual(quote);
  expect(state.quoted.has(head.id)).toBe(false);
  expect(hub!.requests.some((r) => r.path.startsWith(messagePath))).toBe(false);
});

test('a purged room reopens empty even if a history page and a jump arrive after rejoining', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [head], loading: false, hasMore: true, fetchedAt: 1 });
  const older = Promise.withResolvers<Response>();
  const context = Promise.withResolvers<Response>();
  let first = true;
  hub!.routeHandler = (_, path) => {
    if (path === '/api/messages/target/context') return context.promise;
    if (path === messagePath && first) {
      first = false;
      return older.promise;
    }
    return null;
  };
  const load = state.loadTimeline(key, true);
  const jump = state.jumpTo('cnv_1', 'target');
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  await hub!.waitReq((r) => r.path === '/api/messages/target/context');
  state.applyEvents([removeRoom]);
  expect(state.timelines.has(key)).toBe(false);
  state.applyEvents([rejoinRoom]);
  await state.loadTimeline(key);
  expect(state.timelines.get(key)?.messages).toEqual([]);
  older.resolve(Response.json({ messages: [head], identities: [], quoted: [head], hasMore: false }));
  context.resolve(headPage());
  await Promise.all([load, jump]);
  expect(state.timelines.get(key)?.messages).toEqual([]);
  expect(state.quoted.has(head.id)).toBe(false);
});

test('a purge retires copies in streams, direct routes, quotes and elsewhere without evicting unrelated history', async () => {
  const b = makeBootstrap(10);
  b.conversations.push(makeConv('other'));
  state.applyBootstrap(b);
  const other = makeMsg('other', 'other', 'peer', 'kept', 3000);
  for (const key of ['p:per_alice', 'k:other', 'c:other']) {
    const affected = key !== 'c:other';
    state.timelines.set(key, { key, messages: affected ? [head, other] : [other], conversationIds: affected ? ['cnv_1', 'other'] : undefined, loading: false, hasMore: true, fetchedAt: 1 });
  }
  state.quoted.set(head.id, head);
  state.quoted.set(other.id, other);
  const untouched = state.timelines.get('c:other');
  const keys = ['c:cnv_1', 'k:cnv_1', 'p:per_alice', 'k:other', 'c:quoting', 'p:elsewhere', 'c:other'];
  for (const key of keys) {
    const page = { key, messages: [other], identities: [], quoted: key === 'c:quoting' ? [head] : [],
      conversationIds: key === 'k:other' || key === 'p:per_alice' ? ['cnv_1'] : [],
      elsewhere: key === 'p:elsewhere' ? [{ place: 'cnv_1' }] : [] };
    pages.adopt([{ key, schema: pages.schema, text: JSON.stringify(page) }]);
  }
  state.applyEvents([removeRoom]);
  expect(state.quoted.has(head.id)).toBe(false);
  expect(state.quoted.get(other.id)).toBe(other);
  expect(state.timelines.get('c:other')).toBe(untouched);
  for (const key of ['p:per_alice', 'k:other']) {
    expect(state.timelines.get(key)?.messages).toEqual([other]);
    expect(state.timelines.get(key)?.conversationIds).toEqual(['other']);
  }
  expect(pages.unopened()).toEqual(['c:other']);
});

test('an open single-route DM forgets purged group activity before saving it again', async () => {
  const { cachedTimelineAsync, persistNow } = await import('../src/snapshot.ts');
  const b = makeBootstrap(10);
  b.conversations.push({ ...makeConv('group'), shape: 'group', peerPersonId: null });
  state.applyBootstrap(b);
  const key = 'c:cnv_1';
  const row = (place: string): P.ElsewhereView => ({
    place, placeKind: 'conversation', title: place, others: [], messageId: place, ts: head.ts, unread: false, awaits: false,
  });
  const kept = row('another');
  const dm = { key, messages: [head], elsewhere: [row('group'), kept], loading: false, hasMore: false, fetchedAt: 1 };
  state.timelines.set(key, dm);
  pages.touch(key);
  await persistNow();
  state.applyEvents([{ t: 'conversation.removed', id: 'group' }]);
  expect(dm.elsewhere).toEqual([kept]);
  expect(dm.messages).toEqual([head]);
  pages.touch(key);
  await persistNow();
  pages.clear();
  await resetSnapshotForTest();
  expect((await cachedTimelineAsync(key))?.elsewhere).toEqual([kept]);
});

for (const [seq, when] of [[10, 'before the purge'], [11, 'while absent'], [12, 'after rejoining']] as const) {
  test(`a person page answered ${when} keeps the rejoined DM and its new messages`, async () => {
    state.applyBootstrap(makeBootstrap(10));
    const { catchUp } = await import('../src/client/timelines.ts');
    const key = 'p:per_alice';
    const page = { key, messages: [head], conversationIds: ['cnv_1'], loading: false, hasMore: false, fetchedAt: 1 };
    state.timelines.set(key, page);
    const delayed = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
    const pending = catchUp(key);
    await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
    state.applyEvents([removeRoom, { t: 'sync', seq: 11 }]);
    const fresh = { ...head, id: 'fresh', ts: head.ts + 1 };
    state.applyEvents([rejoinRoom, messageEvent(fresh), { t: 'sync', seq: 12 }]);
    expect(page.messages).toEqual([fresh]);
    const server = { ...fresh, id: 'server', ts: head.ts + 2 };
    const messages = seq === 10 ? [head] : seq === 11 ? [] : [fresh, server];
    delayed.resolve(Response.json({
      sync: { ...state.db.sync, seq }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: true, messages, conversationIds: seq === 11 ? [] : ['cnv_1'] }],
    }));
    await pending;
    expect(page.messages).toEqual(seq === 12 ? [fresh, server] : [fresh]);
    expect(page.conversationIds).toEqual(['cnv_1']);
  });
}

test('a purge during a person delta also retires edits buffered for replay', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const { catchUp } = await import('../src/client/timelines.ts');
  const key = 'p:per_alice';
  const page = { key, messages: [head], conversationIds: ['cnv_1'], loading: false, hasMore: false, fetchedAt: 1 };
  state.timelines.set(key, page);
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const pending = catchUp(key);
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
  state.applyEvents([messageEvent({ ...head, body: 'edited' }), { t: 'sync', seq: 11 }]);
  expect(page.messages[0]?.body).toBe('edited');
  state.applyEvents([removeRoom, { t: 'sync', seq: 12 }]);
  expect(page.messages).toEqual([]);
  delayed.resolve(Response.json({
    sync: { ...state.db.sync, seq: 10 }, events: [], identities: [], quoted: [head],
    timelines: [{ key, replace: true, messages: [head], conversationIds: ['cnv_1'] }],
  }));
  await pending;
  expect(page.messages).toEqual([]);
  expect(page.conversationIds).toEqual([]);
  expect(state.quoted.has(head.id)).toBe(false);
});

for (const mode of ['delta', 'replacement', 'rejoin', 'history', 'prefetch', 'quote', 'second purge'] as const) {
  test(`a message moved into a purged thread stays gone after a delayed reply (${mode})`, async () => {
    const { catchUp } = await import('../src/client/timelines.ts');
    const b = makeBootstrap(10);
    const thread = (id: string) => ({ ...makeConv(id), shape: 'thread' as const, parentId: 'channel' });
    const target = thread('target');
    b.conversations = [makeConv('channel'), thread(head.conversationId), target];
    hub!.bootstrapHandler = () => Response.json(b);
    state.connect();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'k:channel';
    const conversationIds = ['channel', head.conversationId, target.id];
    const other = { ...head, id: 'other', ts: head.ts + 1, replyToId: mode === 'quote' ? head.id : null };
    const rejoined = mode === 'rejoin' || mode === 'second purge';
    if (mode !== 'prefetch') {
      state.timelines.set(key, { key, messages: mode === 'history' || mode === 'quote' ? [other] : [head, other], conversationIds, loading: false, hasMore: true });
    }
    if (mode === 'quote') state.quoted.set(head.id, head);
    const delayed = Promise.withResolvers<Response>();
    const path = mode === 'history' ? '/api/conversations/channel/stream' : '/api/sync';
    hub!.routeHandler = (_, p) => p === path ? delayed.promise : null;
    const pending = mode === 'history' ? state.loadTimeline(key, true)
      : mode === 'prefetch' ? state.glanceBatch([key, 'c:other']) : catchUp(key);
    await hub!.waitReq((r) => r.path.split('?')[0] === path);
    const page = state.timelines.get(key)!;
    const moved = { ...head, conversationId: target.id };
    state.applyEvents([messageEvent(moved), { t: 'sync', seq: 11 }]);
    expect(page.messages).toContainEqual(moved);
    state.applyEvents([{ t: 'conversation.removed', id: target.id }, { t: 'sync', seq: 12 }]);
    expect(page.messages).not.toContainEqual(moved);
    expect(state.quoted.has(head.id)).toBe(false);
    const fresh = { ...moved, body: 'after rejoining' };
    if (rejoined) state.applyEvents([{ t: 'conversation', conversation: target }, messageEvent(fresh), { t: 'sync', seq: 13 }]);
    // The reply can include the rejoined target but predate a second purge of the source.
    const covered = mode === 'second purge';
    if (covered) state.applyEvents([removeRoom, { t: 'sync', seq: 14 }]);
    const messages = covered ? [fresh, other] : mode === 'quote' ? [other] : [head, other];
    delayed.resolve(Response.json(mode === 'history' ? { messages: [head], conversationIds, hasMore: false, identities: [] } : {
      identities: [], quoted: mode === 'quote' ? [head] : [], sync: { ...state.db.sync, seq: covered ? 13 : 10 }, events: [],
      timelines: [{ key, replace: mode !== 'delta', messages, conversationIds }],
    }));
    await pending;
    expect(page.messages).toEqual(covered ? [fresh] : rejoined ? [fresh, other] : [other]);
    expect(page.conversationIds).toEqual(covered ? ['channel', target.id] : rejoined ? conversationIds : ['channel', head.conversationId]);
    expect(state.quoted.has(head.id)).toBe(false);
  });
}

for (const update of ['edit', 'move', 'purge', 'later edit'] as const) {
  test(`stream sync reconciles an unnumbered ${update} across a purge`, async () => {
    const { catchUp } = await import('../src/client/timelines.ts');
    const b = makeBootstrap(10);
    const thread = { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' };
    b.conversations = [thread, makeConv('channel'), makeConv('other')];
    state.applyBootstrap(b);
    const key = 'k:channel';
    const page = { key, messages: [head], conversationIds: ['channel', 'cnv_1'], loading: false, hasMore: true };
    state.timelines.set(key, page);
    const delayed = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
    const pending = catchUp(key);
    await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
    // An uncommitted frame has no sync event. Its changes are committed with the next numbered frame.
    const old = { ...head, body: 'old edit', conversationId: update === 'move' ? 'other' : head.conversationId };
    state.applyEvents([messageEvent(old)]);
    expect(page.messages).toEqual(update === 'move' ? [] : [old]);
    state.applyEvents(update === 'purge' ? [removeRoom] : [removeRoom, { t: 'sync', seq: 12 }]);
    const fresh = { ...head, body: 'current' };
    const messages = update === 'edit' ? [] : [fresh];
    const conversationIds = update === 'edit' ? ['channel'] : ['channel', 'cnv_1'];
    if (update !== 'edit') state.applyEvents([{ t: 'conversation', conversation: thread }, { t: 'sync', seq: 13 }]);
    // An unnumbered edit *after* the rejoin is still pending and must win over this answer.
    const live = { ...fresh, body: 'later' };
    if (update === 'later edit') state.applyEvents([messageEvent(live)]);
    delayed.resolve(Response.json({
      sync: { ...state.db.sync, seq: update === 'edit' ? 12 : 13 }, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: true, messages, conversationIds }],
    }));
    await pending;
    expect(page.messages).toEqual(update === 'later edit' ? [live] : messages);
    expect(page.conversationIds).toEqual(conversationIds);
  });
}

test('a cold stream page keeps membership for a thread that rejoined during the read', async () => {
  const thread = { ...makeConv('cnv_1'), shape: 'thread' as const, parentId: 'channel' };
  const b = makeBootstrap(10);
  b.conversations = [thread, makeConv('channel')];
  hub!.bootstrapHandler = () => Response.json(b);
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const path = '/api/conversations/channel/stream';
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, p) => p === path ? delayed.promise : null;
  const key = 'k:channel';
  const open = state.loadTimeline(key, false, { glance: true });
  await hub!.waitReq((r) => r.path.startsWith(path + '?'));
  state.applyEvents([removeRoom, { t: 'sync', seq: 11 }]);
  const fresh = { ...head, id: 'fresh' };
  state.applyEvents([{ t: 'conversation', conversation: thread }, messageEvent(fresh), { t: 'sync', seq: 12 }]);
  delayed.resolve(Response.json({ messages: [head], conversationIds: ['channel', 'cnv_1'], identities: [], hasMore: false }));
  await open;
  expect(state.timelines.get(key)?.messages).toEqual([fresh]);
  expect(state.timelines.get(key)?.conversationIds).toEqual(['channel', 'cnv_1']);
});

test('a speculative person page from between purge and rejoin keeps the live DM', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'p:per_alice';
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const pending = state.glanceBatch([key, 'c:other']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  state.applyEvents([removeRoom, { t: 'sync', seq: 11 }]);
  state.applyEvents([rejoinRoom, messageEvent(head), { t: 'sync', seq: 12 }]);
  delayed.resolve(Response.json({
    sync: { ...state.db.sync, seq: 11 }, events: [], identities: [], quoted: [],
    timelines: [{ key, replace: true, messages: [], conversationIds: [] }, { key: 'c:other', replace: true, messages: [] }],
  }));
  await pending;
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(state.timelines.get(key)?.conversationIds).toEqual(['cnv_1']);
});

test('a purge during a speculative batch leaves the other page usable and drops the old quote', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const { glanceBatch } = await import('../src/client/glances.ts');
  const delayed = Promise.withResolvers<Response>();
  const other = makeMsg('other', 'other', 'peer', 'unrelated', 3000);
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const pending = glanceBatch(['c:cnv_1', 'c:other']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  state.applyEvents([removeRoom]);
  state.applyEvents([rejoinRoom]);
  delayed.resolve(Response.json({
    sync: state.db.sync, events: [], identities: [], quoted: [head],
    timelines: [{ key: 'c:cnv_1', replace: true, messages: [head] }, { key: 'c:other', replace: true, messages: [other] }],
  }));
  await pending;
  expect(state.timelines.has('c:cnv_1')).toBe(false);
  expect(state.timelines.get('c:other')?.messages).toEqual([other]);
  expect(state.quoted.has(head.id)).toBe(false);
});

test('a purge and recreation on reconnect invalidate a saved page even during its first IndexedDB read', async () => {
  const { cachedTimelineAsync, persistNow } = await import('../src/snapshot.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [head], loading: false, hasMore: false, fetchedAt: 1 });
  pages.touch(key);
  await persistNow();
  pages.clear();
  state.timelines.clear();
  await resetSnapshotForTest();
  const { applySync } = await import('../src/client/sync.ts');
  const pending = cachedTimelineAsync(key);
  applySync({ boot: 'boot-1', sync: { ...state.db.sync!, seq: 13 }, events: [removeRoom, rejoinRoom], timelines: [], identities: [], quoted: [] });
  expect(state.db.conversations.has('cnv_1')).toBe(true);
  expect(await pending).toBeUndefined();
  pages.touch(key);
  await persistNow();
  pages.clear();
  await resetSnapshotForTest();
  expect(await cachedTimelineAsync(key)).toBeUndefined();
});

for (const first of ['startup', 'single-key read', 'purge and full hydration']) {
  test(`the startup page is handed out once at most when ${first} finishes first`, async () => {
    const { cachedTimelineAsync, pagesReady, persistNow, readSnapshot } = await import('../src/snapshot.ts');
    const key = 'c:cnv_1';
    const page = { key, schema: pages.schema, text: JSON.stringify({ key, messages: [head], identities: [], quoted: [] }) };
    const { openAppDb, PAGES_STORE } = await import('../src/idb.ts');
    const db = await openAppDb();
    db.transaction(PAGES_STORE, 'readwrite').objectStore(PAGES_STORE).put(page, key);
    const early = Promise.withResolvers<{ page: typeof page }>();
    const host = globalThis as { __ditherEarly?: { snap: typeof early.promise | null } };
    const previous = host.__ditherEarly;
    host.__ditherEarly = { snap: early.promise };
    try {
      const reading = readSnapshot();
      expect(host.__ditherEarly.snap).toBeNull();
      if (first === 'single-key read') {
        expect((await cachedTimelineAsync(key))?.messages).toEqual([head]);
        expect(pagesReady()).toBe(false);
      } else if (first === 'purge and full hydration') {
        state.applyBootstrap(makeBootstrap(10));
        state.applyEvents([removeRoom, rejoinRoom]);
        await persistNow();
        expect(pagesReady()).toBe(true);
        expect(pages.has(key)).toBe(false);
      }
      early.resolve({ page });
      await reading;
      if (first === 'startup') expect(cachedTimeline(key)?.messages).toEqual([head]);
      expect(await cachedTimelineAsync(key)).toBeUndefined();
    } finally {
      if (previous) host.__ditherEarly = previous;
      else delete host.__ditherEarly;
    }
  });
}

test('a late legacy snapshot cannot restore its embedded pages after the hub takes over', async () => {
  const { restore } = await import('../src/snapshot.ts');
  const key = 'c:cnv_1';
  state.applyBootstrap(makeBootstrap(10));
  state.applyEvents([removeRoom, rejoinRoom]);
  const saved = {
    schema: pages.schema, savedAt: 1, bootstrap: JSON.stringify(makeBootstrap(9)),
    rest: JSON.stringify({ inbox: [], identities: [], quoted: [], timelines: [{ key, messages: [head] }] }),
  };
  expect(restore(saved, state.applyBootstrap, () => {})).toBe(false);
  expect(cachedTimeline(key)).toBeUndefined();
});

test('background hydration drops the old record but keeps a rejoined page opened since the purge', async () => {
  const { cachedTimelineAsync, persistNow, touchTimeline } = await import('../src/snapshot.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [head], loading: false, hasMore: false, fetchedAt: 1 });
  touchTimeline(key);
  await persistNow();
  pages.clear();
  state.timelines.clear();
  await resetSnapshotForTest();
  const fresh = { ...head, id: 'fresh' };
  state.applyEvents([removeRoom, rejoinRoom]);
  state.timelines.set(key, { key, messages: [fresh], loading: false, hasMore: false, fetchedAt: 2 });
  touchTimeline(key);
  await persistNow();
  pages.clear();
  await resetSnapshotForTest();
  expect((await cachedTimelineAsync(key))?.messages).toEqual([fresh]);
});

for (const rejoined of [false, true]) {
  test(`a purge during the first storage read ${rejoined ? 'loads the new room' : 'cancels the removed room'}`, async () => {
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    await resetSnapshotForTest();
    hub!.routeHandler = (_, path) => path === messagePath ? headPage() : null;
    const key = 'c:cnv_1';
    const open = state.loadTimeline(key, false, { glance: true });
    expect(state.timelines.has(key)).toBe(false);
    state.applyEvents(rejoined ? [removeRoom, rejoinRoom] : [removeRoom]);
    await open;
    expect(state.timelines.get(key)?.messages).toEqual(rejoined ? [head] : undefined);
    expect(hub!.requests.filter((r) => r.path.startsWith(messagePath + '?'))).toHaveLength(rejoined ? 1 : 0);
  });
}

test('a saved page resolved just before a same-epoch reset cannot be adopted after it', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  await resetSnapshotForTest();
  const { key } = keepBeforeGap();
  // The page becomes available between the synchronous cache miss and cachedTimelineAsync.
  const take = pages.take;
  let missed = false;
  pages.take = (k) => {
    if (!missed && k === key) {
      missed = true;
      return undefined;
    }
    return take.call(pages, k);
  };
  hub!.routeHandler = (_method, path) => path === messagePath ? headPage() : null;
  try {
    const open = state.loadTimeline(key, false, { glance: true });
    expect(missed).toBe(true);
    expect(pages.unopened()).not.toContain(key);
    state.applyBootstrap(makeBootstrap(10), true);
    await open;
    expect(state.quoted.has('quote')).toBe(false);
    expect(state.timelines.get(key)?.messages).toEqual([head]);
  } finally {
    pages.take = take;
  }
});

test.each(['scheduled', 'manual'])('a refused %s retry withdraws a saved quote and replaces the page', async (retry) => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { key, sync } = keepBeforeGap();
  const fetch = globalThis.fetch;
  const schedule = globalThis.setTimeout;
  const retries: (() => Promise<void>)[] = [];
  globalThis.fetch = ((input, init) => String(input) === '/api/sync' ? Promise.reject(new TypeError('link dropped')) : fetch(input, init)) as typeof fetch;
  globalThis.setTimeout = ((fn: () => Promise<void>, ms?: number) => {
    const id = schedule(fn, ms);
    if (ms === 2000) {
      clearTimeout(id);
      retries.push(fn);
    }
    return id;
  }) as typeof setTimeout;
  try {
    await state.loadTimeline(key, false, { glance: true });
  } finally {
    globalThis.fetch = fetch;
    globalThis.setTimeout = schedule;
  }
  expect(state.timelines.get(key)?.from).toEqual(sync);
  expect(state.quoted.has('quote')).toBe(true);
  expect(retries).toHaveLength(1);
  hub!.syncHandler = journalGap;
  hub!.routeHandler = (_method, path) => path === messagePath ? headPage() : null;
  if (retry === 'manual') {
    const { catchUp } = await import('../src/client/timelines.ts');
    await catchUp(key);
  }
  await retries[0]!();
  expect(state.quoted.has('quote')).toBe(false);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
});

test('a same-epoch reset discards in-flight prefetch and older scrollback from a previous refresh', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const { reload } = await import('../src/client/timelines.ts');
  const old = makeMsg('stale', 'cnv_1', 'peer', 'before reset', 1000);
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [old], hasMore: true, loading: false });
  const page = Promise.withResolvers<Response>();
  const ahead = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => path === messagePath ? page.promise : path === '/api/sync' ? ahead.promise : null;
  const refresh = reload(key);
  const batch = state.glanceBatch(['c:first', 'c:second']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  state.applyBootstrap(makeBootstrap(10), true);
  hub!.routeHandler = null;
  await reload(key, true);
  page.resolve(Response.json({ messages: [old], identities: [], hasMore: false }));
  ahead.resolve(Response.json({ sync: state.db.sync, events: [], timelines: [{ key: 'c:first', messages: [old] }], identities: [], quoted: [old] }));
  await Promise.all([refresh, batch]);
  expect(state.timelines.get(key)?.messages).toEqual([]);
  expect(state.timelines.has('c:first')).toBe(false);
  expect(state.timelines.has('c:second')).toBe(false);
  expect(state.quoted.has(old.id)).toBe(false);
  // The unanswered page from the old generation must still fetch on open.
  hub!.routeHandler = (_, path) => path === '/api/conversations/first/messages'
    ? Response.json({ messages: [{ ...head, conversationId: 'first' }], identities: [], hasMore: false }) : null;
  await state.loadTimeline('c:first');
  expect(state.timelines.get('c:first')?.messages).toEqual([{ ...head, conversationId: 'first' }]);
  await waitUntil(() => !waits.value.has('c:first'));
});

test('desktop refresh asks for changes from the current position even after a socket resume', async () => {
  state.applyBootstrap(makeBootstrap(10));
  const answer = { sync: { ...state.db.sync!, seq: 12 }, boot: 'test', events: [], timelines: [], identities: [], quoted: [] };
  hub!.resume = answer;
  const { apiHooks } = await import('../src/api.ts');
  const reads: string[] = [];
  const record = (path: string) => {
    if (path === '/api/calls/ringing' || path === '/api/voice') reads.push(path);
  };
  apiHooks.add(record);
  try {
    state.connect();
    await waitUntil(() => state.connected.value && state.caught.value !== null);
    expect(state.db.sync?.seq).toBe(12);
    const since: (number | undefined)[] = [];
    hub!.syncHandler = (r) => {
      since.push(r.since);
      return Response.json({ ...answer, sync: { ...answer.sync, seq: r.since! + 1 } });
    };
    await state.refresh('changes');
    await state.refresh('changes');
    expect(since).toEqual([12, 13]);
    expect(state.db.sync?.seq).toBe(14);
    expect(hub!.requests.some((r) => r.path.startsWith('/api/bootstrap'))).toBe(false);
    expect(reads).toEqual(['/api/calls/ringing', '/api/voice']);
  } finally {
    apiHooks.delete(record);
  }
});

test('normal same-epoch refresh keeps older history and unopened saved pages', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const saved = keepBeforeGap('p:per_alice');
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [...saved.messages], hasMore: true, loading: false, fetchedAt: 1 });
  hub!.routeHandler = (_method, path) => path === messagePath ? headPage() : null;
  await state.refresh();
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.loading === false;
  });
  expect(state.timelines.get(key)?.messages).toEqual([...saved.messages, head]);
  expect(pages.take(saved.key)?.messages).toEqual(saved.messages);
});

test('a resync after Forget drops older messages, quoted copies and saved pages from the last journal', async () => {
  state.connect();
  const ws = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const m = makeMsg('old', 'cnv_1', 'peer', 'before erasure', 1000);
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [m], hasMore: true, loading: false, fetchedAt: Date.now() });
  state.quoted.set(m.id, m);
  // An older page was requested before the reset. It can still carry a quote of the forgotten text.
  const old = Promise.withResolvers<Response>();
  const context = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => {
    if (path === '/api/conversations/cnv_1/messages') return old.promise;
    if (path === '/api/messages/target/context') return context.promise;
    return null;
  };
  const older = state.loadTimeline(key, true);
  const jump = state.jumpTo('cnv_1', 'target');
  await hub!.waitReq((r) => r.path.startsWith('/api/conversations/cnv_1/messages?'));
  await hub!.waitReq((r) => r.path === '/api/messages/target/context');
  hub!.routeHandler = null;
  const saved = { key: 'p:per_alice', messages: [m], identities: [], quoted: [m], sync: state.db.sync };
  pages.adopt([{ schema: pages.schema, key: saved.key, text: JSON.stringify(saved) }]);
  hub!.bootstrapHandler = () => Response.json(makeBootstrap(50, 'after-forget'));
  ws.send(JSON.stringify([{ t: 'resync' }]));
  await waitUntil(() => {
    state.rev.value;
    state.caught.value;
    return state.db.sync?.epoch === 'after-forget';
  });
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.loading === false;
  });
  old.resolve(Response.json({ messages: [], quoted: [m], identities: [], hasMore: true }));
  await older;
  context.resolve(Response.json({ messages: [m], identities: [], hasMore: false, hasNewer: false }));
  await jump;
  expect(state.timelines.get(key)?.messages).toEqual([]);
  expect(state.quoted.has(m.id)).toBe(false);
  expect(pages.take(saved.key)).toBeUndefined();
  // A read from storage that finished after the reset cannot put the previous page back on screen.
  pages.adopt([{ schema: pages.schema, key: saved.key, text: JSON.stringify(saved) }]);
  expect(cachedTimeline(saved.key)).toBeUndefined();
});

const ranked = (id: string, decision: P.TriageDecision, score: number, ts = Date.now()) =>
  makeMsg(id, 'cnv_1', 'idn_alice', id, ts, { triage: { decision, score, reasons: [], decidedBy: 'rules', feedback: null } });
const messageEvent = (message: P.MessageView): P.ClientEvent => ({ t: 'message', message, live: true, identities: [] });
const inboxResponse = (ms: P.MessageView[]) => Response.json({ items: ms.map((message) => ({ message, conversationId: message.conversationId })), identities: [] });

const inboxSync = (inbox: P.MessageView[], events: P.ClientEvent[] = [], inboxReplace = true) =>
  ({ sync: state.db.sync!, boot: 'test', events, inbox, inboxReplace, identities: [], timelines: [], quoted: [] });

test('the first live frame cannot withdraw a decision already in the pending page', async () => {
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  const { inboxBadge } = await import('../src/model/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const alert = ranked('decision', 'push', 1);
  const answer = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? answer.promise : null;
  const loading = loadChatInbox();
  state.applyEvents([messageEvent(makeMsg(alert.id, alert.conversationId, alert.authorId!, alert.body, alert.ts))]);
  answer.resolve(inboxResponse([alert]));
  await loading;
  expect(inboxBadge()).toBe(1);
  state.applyEvents([messageEvent(alert)]);
  expect(state.inbox.value).toEqual([alert]);
});

test('removing then rejoining a room during a refresh keeps only the new messages', async () => {
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const answer = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? answer.promise : null;
  const loading = loadChatInbox();
  const old = ranked('old', 'quiet', 1);
  const fresh = ranked('fresh', 'push', 1);
  state.applyEvents([messageEvent(old), { t: 'conversation.removed', id: old.conversationId }]);
  state.applyEvents([{ t: 'conversation', conversation: makeConv(fresh.conversationId) }, messageEvent(fresh)]);
  answer.resolve(inboxResponse([old, ranked('also-old', 'drop', 0)]));
  await loading;
  expect(state.inbox.value).toEqual([fresh]);
});

for (const replace of [true, false]) {
  test(`resume applies a removal with the ${replace ? 'complete inbox' : 'new top item'} without fetching an intermediate page`, async () => {
    const { applySync } = await import('../src/client/sync.ts');
    const { apiHooks } = await import('../src/api.ts');
    state.applyBootstrap(makeBootstrap(10));
    const now = Date.now();
    const rest = Array.from({ length: 39 }, (_, i) => ranked('other-' + i, 'drop', 0.5, now - i));
    const old = { ...ranked('old', 'drop', 0), conversationId: 'cnv_old' };
    const top = ranked('top', 'drop', 1);
    if (!replace) applySync(inboxSync([old, ...rest]));
    const reads: string[] = [];
    const record = (path: string) => reads.push(path);
    apiHooks.add(record);
    try {
      applySync(inboxSync(replace ? [top, ...rest] : [top], [{ t: 'conversation.removed', id: old.conversationId }], replace));
      await Promise.resolve();
      expect(reads).not.toContain('/api/inbox');
      expect(state.inbox.value).toHaveLength(40);
      expect(state.inbox.value).toContain(top);
      expect(state.inbox.value).not.toContain(old);
    } finally {
      apiHooks.delete(record);
    }
  });
}

test('a full page already expired on a fast device does not loop back to the hub', async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  const { apiHooks } = await import('../src/api.ts');
  state.applyBootstrap(makeBootstrap(10));
  const now = Date.now();
  const ms = Array.from({ length: 40 }, (_, i) => ranked('early-' + i, 'drop', 1, i ? now : now - 2 * 86_400_000 - 1));
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse(ms) : null;
  const reads: string[] = [];
  const record = (path: string) => reads.push(path);
  apiHooks.add(record);
  try {
    await loadChatInbox();
    expect(state.inbox.value).toHaveLength(39);
    applySync(inboxSync(ms));
    await Promise.resolve();
    expect(reads.filter((p) => p === '/api/inbox')).toHaveLength(1);
    expect(state.inbox.value).toHaveLength(39);
  } finally {
    apiHooks.delete(record);
  }
});

test('a score-only change refills a full group, with live edits and removals winning over a delayed page', async () => {
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  const { board, inboxBadge } = await import('../src/model/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const now = Date.now();
  const below = Array.from({ length: 41 }, (_, i) => ranked('below-' + i, 'drop', (41 - i) / 41, now - i));
  const alert = ranked('alert', 'push', 1, now);
  const stale = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  hub!.routeHandler = (_, path) => {
    if (path !== '/api/inbox') return null;
    if (++reads === 1) return inboxResponse([alert, ...below.slice(0, 40)]);
    started.resolve();
    return stale.promise;
  };
  await loadChatInbox();
  expect(inboxBadge()).toBe(1);
  expect(board().below).toHaveLength(40);
  state.applyEvents([messageEvent(ranked('below-0', 'drop', 0, now))]);
  await started.promise;
  const quiet = ranked('new', 'quiet', 0, now);
  state.applyEvents([messageEvent({ ...alert, deleted: true }), messageEvent(quiet), messageEvent(ranked('new', 'push', 1, now))]);
  expect(state.inbox.value.find((m) => m.id === 'alert')).toBeUndefined();
  stale.resolve(inboxResponse([alert, ...below.slice(1)]));
  await waitUntil(() => state.inbox.value.some((m) => m.id === 'below-40'));
  expect(reads).toBe(2);
  expect(board().alerts.map((m) => m.id)).toEqual(['new']);
  expect(board().below.map((m) => m.id)).toEqual(below.slice(1).map((m) => m.id));
  expect(inboxBadge()).toBe(1);
  state.applyEvents([messageEvent(ranked('new', 'silent', 0, now))]);
  expect(inboxBadge()).toBe(0);
  state.applyEvents([messageEvent(quiet), { t: 'message.deleted', id: quiet.id, conversationId: quiet.conversationId }]);
  expect(board().conversations).toHaveLength(0);
});

// Drive exactly the armed expiry, including detection of a timer cancelled by a reset.
function inboxClock() {
  const now = Date.UTC(2026, 9, 1);
  const delay = 12_345;
  const schedule = globalThis.setTimeout;
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  setSystemTime(now);
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = schedule(fn, ms);
    if (ms === delay) timers.set(id, fn);
    return id;
  }) as typeof setTimeout;
  return {
    now,
    due: (days: number) => now - days * 86_400_000 + delay - 1,
    expire() {
      const active = [...timers].filter(([id]) => trackedTimeouts.has(id));
      expect(active).toHaveLength(1);
      setSystemTime(now + delay);
      active[0][1]();
    },
    [Symbol.dispose]() {
      globalThis.setTimeout = schedule;
      setSystemTime();
    },
  };
}

for (const offline of [true, false]) {
  test(`a restored alert expires ${offline ? 'offline' : 'when a same-epoch refresh fails'}`, async () => {
    const { restore } = await import('../src/snapshot.ts');
    const { loadChatInbox } = await import('../src/client/inbox.ts');
    const { inboxBadge } = await import('../src/model/inbox.ts');
    const { apiHooks } = await import('../src/api.ts');
    using clock = inboxClock();
    const alert = ranked('saved', 'push', 1, clock.due(7));
    const snapshot = {
      schema: pages.schema, savedAt: clock.now, bootstrap: JSON.stringify(makeBootstrap(10)),
      rest: JSON.stringify({ inbox: [alert], identities: [], quoted: [] }),
    };
    const reads: string[] = [];
    const record = (path: string) => reads.push(path);
    apiHooks.add(record);
    try {
      expect(restore(snapshot, state.applyBootstrap, () => {})).toBe(true);
      if (!offline) {
        state.applyBootstrap(makeBootstrap(11));
        hub!.routeHandler = (_, path) => path === '/api/inbox' ? new Response(null, { status: 503 }) : null;
        await loadChatInbox();
        hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse([ranked('newer', 'digest', 1)]) : null;
      }
      expect(inboxBadge()).toBe(1);
      clock.expire();
      expect(inboxBadge()).toBe(0);
      await Promise.resolve();
      if (offline) expect(reads).not.toContain('/api/inbox');
      else await waitUntil(() => state.inbox.value[0]?.id === 'newer');
    } finally {
      apiHooks.delete(record);
    }
  });
}

test('without another frame the next expiry updates the badge and fetches the next ranked item', async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { board, inboxBadge } = await import('../src/model/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  using clock = inboxClock();
  const alert = ranked('alert', 'push', 1, clock.due(7));
  const top = ranked('top', 'drop', 1, clock.due(2));
  const rest = Array.from({ length: 40 }, (_, i) => ranked('recent-' + i, 'drop', 0.1, clock.now - i));
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse(rest) : null;
  applySync(inboxSync([alert, top, ...rest.slice(0, 39)]));
  expect(inboxBadge()).toBe(1);
  expect(board().below[0].id).toBe('top');
  clock.expire();
  expect(inboxBadge()).toBe(0);
  await waitUntil(() => state.inbox.value.some((m) => m.id === 'recent-39'));
  expect(board().below.map((m) => m.id)).toEqual(rest.map((m) => m.id));
});

test('same-epoch bootstrap with a failed page keeps expiry active and repairs the preview on expiry', async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  using clock = inboxClock();
  const alert = ranked('expiring', 'push', 1, clock.due(7));
  const fresh = ranked('fresh', 'quiet', 0, clock.now);
  applySync(inboxSync([alert]));
  state.applyBootstrap(makeBootstrap(11));
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? new Response(null, { status: 503 }) : null;
  await loadChatInbox();
  expect(state.inbox.value).toEqual([alert]);
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse([fresh]) : null;
  clock.expire();
  expect(state.inbox.value).toEqual([]);
  await waitUntil(() => state.inbox.value[0]?.id === fresh.id);
});

test('a failed inbox fetch leaves the preview intact and the next resume repairs it', async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const preview = ranked('preview', 'quiet', 0);
  state.inbox.value = [preview];
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? new Response(null, { status: 503 }) : null;
  await loadChatInbox();
  expect(state.inbox.value).toEqual([preview]);
  const fresh = ranked('fresh', 'push', 1);
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse([fresh]) : null;
  applySync(inboxSync([], [], false));
  await waitUntil(() => state.inbox.value[0]?.id === fresh.id);
  expect(state.inbox.value).toEqual([fresh]);
});

test('resume repairs a truncated snapshot, and a newer replacement wins over an earlier refill', async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const now = Date.now();
  const items = Array.from({ length: 110 }, (_, i) => ranked('saved-' + i, 'quiet', 1, now - i));
  state.inbox.value = items.slice(0, 100);
  const next = inboxSync([], [], false);
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? inboxResponse(items) : null;
  applySync(next);
  await waitUntil(() => state.inbox.value.length === 110);
  const stale = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? stale.promise : null;
  const loading = loadChatInbox();
  applySync({ ...next, inboxReplace: true });
  stale.resolve(inboxResponse(items));
  await loading;
  expect(state.inbox.value).toEqual([]);
});

test('a late inbox response from a previous journal cannot put erased messages back', async () => {
  const { loadChatInbox } = await import('../src/client/inbox.ts');
  state.applyBootstrap(makeBootstrap(10));
  const old = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/inbox' ? old.promise : null;
  const loading = loadChatInbox();
  await hub!.waitReq((r) => r.path === '/api/inbox');
  state.applyBootstrap(makeBootstrap(11, 'reset'));
  old.resolve(inboxResponse([ranked('old', 'push', 1)]));
  await loading;
  expect(state.inbox.value).toEqual([]);
});

test('applyEvents isolates scoped signals: usage stays off rev, conv/rule updates stay scoped, and removals evict', () => {
  const count = (fn: () => void, signals: Record<string, { value: number }>) => {
    const seen: Record<string, number> = {};
    const stops = Object.entries(signals).map(([k, s]) => {
      seen[k] = -1;
      return effect(() => void (s.value, seen[k]++));
    });
    fn();
    flush();
    stops.forEach((stop) => stop());
    return seen;
  };

  state.applyBootstrap({
    ...makeBootstrap(1),
    conversations: [
      makeConv('cnv_a', 0),
      { ...makeConv('cnv_b', 0), peerPersonId: 'per_other' } as unknown as P.ConversationView,
      { ...makeConv('cnv_thread', 0), shape: 'thread', parentId: 'cnv_a' } as unknown as P.ConversationView,
    ],
  });
  flush();

  const revA = state.convRev('cnv_a');
  const revB = state.convRev('cnv_b');
  const revThread = state.convRev('cnv_thread');

  // 1. Background usage & arrange events never bump rev or any db revision signal.
  const usageSeen = count(
    () => {
      state.applyEvents([
        { t: 'usage', entries: [] } as unknown as P.ClientEvent,
        { t: 'arrange', arrange: {} } as unknown as P.ClientEvent,
      ]);
    },
    { rev: state.rev, metaRev: state.metaRev, revA, revB, identitiesRev: state.identitiesRev, rulesRev: state.rulesRev },
  );
  expect(usageSeen).toEqual({ rev: 0, metaRev: 0, revA: 0, revB: 0, identitiesRev: 0, rulesRev: 0 });

  // 2. Updating conversation A bumps convRev('cnv_a') and not convRev('cnv_b') or identitiesRev/rulesRev.
  const convSeen = count(
    () => {
      state.applyEvents([{ t: 'conversation', conversation: makeConv('cnv_a', 3) }]);
    },
    { revA, revB, identitiesRev: state.identitiesRev, rulesRev: state.rulesRev, accountsRev: state.accountsRev },
  );
  expect(convSeen).toEqual({ revA: 1, revB: 0, identitiesRev: 0, rulesRev: 0, accountsRev: 0 });

  // 3. A conversation-scoped rule on cnv_a wakes rulesRev, convRev('cnv_a'), and its thread, not cnv_b or identitiesRev/globalRulesRev.
  const convRuleSeen = count(
    () => {
      state.applyEvents([{ t: 'rules', rules: [{ id: 'r1', scope: 'conversation', target: 'cnv_a', level: 'none' } as P.RuleView] }]);
    },
    { revA, revB, revThread, rulesRev: state.rulesRev, globalRulesRev: state.globalRulesRev, identitiesRev: state.identitiesRev },
  );
  expect(convRuleSeen).toEqual({ revA: 1, revB: 0, revThread: 1, rulesRev: 1, globalRulesRev: 0, identitiesRev: 0 });

  // 4. A person-scoped rule wakes only rulesRev, never convRev or globalRulesRev.
  const personRuleSeen = count(
    () => {
      state.applyEvents([
        {
          t: 'rules',
          rules: [
            { id: 'r1', scope: 'conversation', target: 'cnv_a', level: 'none' } as P.RuleView,
            { id: 'r2', scope: 'person', target: 'per_alice', level: 'all' } as P.RuleView,
          ],
        },
      ]);
    },
    { revA, revB, rulesRev: state.rulesRev, globalRulesRev: state.globalRulesRev, identitiesRev: state.identitiesRev },
  );
  expect(personRuleSeen).toEqual({ revA: 0, revB: 0, rulesRev: 1, globalRulesRev: 0, identitiesRev: 0 });

  // 5. Pure attention rescores (e.g. visit counted) bump rev for the inbox without waking placesRev or convRev.
  const attnSeen = count(
    () => {
      state.applyEvents([{ t: 'attention', items: [{ id: 'cnv_a', kind: 'conversation', score: 0.9, needs: false, reasons: [], owedSince: null, at: 1 } as unknown as P.AttentionView], removed: [] }]);
    },
    { rev: state.rev, placesRev: state.placesRev, revA, revB },
  );
  expect(attnSeen).toEqual({ rev: 1, placesRev: 0, revA: 0, revB: 0 });

  // 6. Opening a folder (placePrefs onlyOpens) bumps placesRev without waking spacesRev or convRev.
  state.applyEvents([{ t: 'placePrefs', prefs: [{ kind: 'folder', id: 'f1', position: 0, pinned: false, hidden: false, open: false, railed: false }] }]);
  flush();
  const openSeen = count(
    () => {
      state.applyEvents([{ t: 'placePrefs', prefs: [{ kind: 'folder', id: 'f1', position: 0, pinned: false, hidden: false, open: true, railed: false }] }]);
    },
    { placesRev: state.placesRev, spacesRev: state.spacesRev, revA },
  );
  expect(openSeen).toEqual({ placesRev: 1, spacesRev: 0, revA: 0 });

  // 7. Removing cnv_b notifies its signal then evicts it so convRevs does not leak.
  const removedSeen = count(
    () => {
      state.applyEvents([{ t: 'conversation.removed', id: 'cnv_b' }]);
    },
    { revA, revB },
  );
  expect(removedSeen).toEqual({ revA: 0, revB: 1 });
  expect(state.db.conversations.has('cnv_b')).toBe(false);
});

test('applyEvents space re-parenting wakes child conversations (or globalRulesRev when >256), and default/categories wake expected domains', () => {
  const count = (fn: () => void, signals: Record<string, { value: number }>) => {
    const seen: Record<string, number> = {};
    const stops = Object.entries(signals).map(([k, s]) => {
      seen[k] = -1;
      return effect(() => void (s.value, seen[k]++));
    });
    fn();
    flush();
    stops.forEach((stop) => stop());
    return seen;
  };

  const makeSpace = (id: string, name: string): P.SpaceView =>
    ({
      id,
      network: 'discord',
      nativeId: id,
      kind: 'section',
      name,
      topic: null,
      icon: null,
      accountIds: ['acc_1'],
      nativeMute: null,
    }) as unknown as P.SpaceView;

  state.applyBootstrap({
    ...makeBootstrap(1),
    spaces: [makeSpace('sp_ruled', 'Ruled'), makeSpace('sp_child', 'Child')],
    edges: [{ parentId: 'sp_child', childKind: 'conversation', childId: 'cnv_in', position: null }],
    rules: [{ id: 'r_sp', scope: 'space', target: 'sp_ruled', level: 'none' } as P.RuleView],
    conversations: [
      { ...makeConv('cnv_in', 1), shape: 'channel', spaceIds: ['sp_child'] } as unknown as P.ConversationView,
      { ...makeConv('cnv_in_t', 1), shape: 'thread', parentId: 'cnv_in', spaceIds: [] } as unknown as P.ConversationView,
      makeConv('cnv_out', 0),
    ],
  });
  flush();

  const revIn = state.convRev('cnv_in');
  const revThread = state.convRev('cnv_in_t');
  const revOut = state.convRev('cnv_out');

  // 1. Renaming sp_child without changing parent edges or nativeMute wakes spacesRev only, not convRev.
  const renameSeen = count(
    () => {
      state.applyEvents([
        {
          t: 'space',
          space: makeSpace('sp_child', 'Child Renamed'),
          edges: [{ parentId: 'sp_child', childKind: 'conversation', childId: 'cnv_in', position: null }],
        },
      ]);
    },
    { spacesRev: state.spacesRev, revIn, revThread, revOut, globalRulesRev: state.globalRulesRev },
  );
  expect(renameSeen).toEqual({ spacesRev: 1, revIn: 0, revThread: 0, revOut: 0, globalRulesRev: 0 });

  // 2. Moving sp_child under sp_ruled wakes convRev for conversations (and threads) under sp_child, not unrelated convs.
  const reparentSeen = count(
    () => {
      state.applyEvents([
        {
          t: 'space',
          space: makeSpace('sp_child', 'Child Renamed'),
          edges: [
            { parentId: 'sp_ruled', childKind: 'space', childId: 'sp_child', position: null },
            { parentId: 'sp_child', childKind: 'conversation', childId: 'cnv_in', position: null },
          ],
        },
      ]);
    },
    { spacesRev: state.spacesRev, revIn, revThread, revOut, globalRulesRev: state.globalRulesRev },
  );
  expect(reparentSeen).toEqual({ spacesRev: 1, revIn: 1, revThread: 1, revOut: 0, globalRulesRev: 0 });

  // 3. Re-parenting a large space (>256 conversations) falls back to bumping globalRulesRev.
  const manyConvs = Array.from({ length: 260 }, (_, i) => ({
    ...makeConv(`cnv_big_${i}`, 0),
    shape: 'channel',
    spaceIds: ['sp_big'],
  })) as unknown as P.ConversationView[];
  state.applyBootstrap({
    ...makeBootstrap(2),
    spaces: [makeSpace('sp_ruled', 'Ruled'), makeSpace('sp_big', 'Big')],
    edges: manyConvs.map((c) => ({ parentId: 'sp_big', childKind: 'conversation' as const, childId: c.id, position: null })),
    conversations: [makeConv('cnv_out', 0), ...manyConvs],
  });
  flush();
  const bigReparentSeen = count(
    () => {
      state.applyEvents([
        {
          t: 'space',
          space: makeSpace('sp_big', 'Big'),
          edges: [{ parentId: 'sp_ruled', childKind: 'space', childId: 'sp_big', position: null }],
        },
      ]);
    },
    { spacesRev: state.spacesRev, globalRulesRev: state.globalRulesRev },
  );
  expect(bigReparentSeen).toEqual({ spacesRev: 1, globalRulesRev: 1 });

  // 4. categories event wakes rev/metaRev/placesRev/spacesRev without waking unrelated domains.
  const revWatch = state.convRev('cnv_out');
  const catSeen = count(
    () => {
      state.applyEvents([{ t: 'categories', categories: [], placeCategories: [] }]);
    },
    {
      rev: state.rev,
      metaRev: state.metaRev,
      placesRev: state.placesRev,
      spacesRev: state.spacesRev,
      identitiesRev: state.identitiesRev,
      rulesRev: state.rulesRev,
      revWatch,
    },
  );
  expect(catSeen).toEqual({ rev: 1, metaRev: 1, placesRev: 1, spacesRev: 1, identitiesRev: 0, rulesRev: 0, revWatch: 0 });

  // 5. Unknown/unhandled event hitting `default:` conservatively wakes all scoped domains and convRevs.
  const unknownSeen = count(
    () => {
      state.applyEvents([{ t: 'future.unknown' } as unknown as P.ClientEvent]);
    },
    {
      rev: state.rev,
      metaRev: state.metaRev,
      placesRev: state.placesRev,
      revWatch,
      identitiesRev: state.identitiesRev,
      accountsRev: state.accountsRev,
      spacesRev: state.spacesRev,
      rulesRev: state.rulesRev,
      globalRulesRev: state.globalRulesRev,
      requestsRev: state.requestsRev,
      convNamesRev: state.convNamesRev,
      reactionUsageRev,
    },
  );
  expect(unknownSeen).toEqual({
    rev: 1,
    metaRev: 1,
    placesRev: 1,
    revWatch: 1,
    identitiesRev: 1,
    accountsRev: 1,
    spacesRev: 1,
    rulesRev: 1,
    globalRulesRev: 1,
    requestsRev: 1,
    convNamesRev: 1,
    reactionUsageRev: 1,
  });
});

test('showsHere suppresses notify events for messages already read in local state', () => {
  resetStateStore();
  state.db.conversations.set('cnv_seen', {
    id: 'cnv_seen',
    network: 'signal',
    shape: 'direct',
    title: 'Ann',
    vantages: [{ accountId: 'acc_1', lastReadTs: 2000, unread: 0, mentions: 0 }],
  } as unknown as P.ConversationView);

  const base = { t: 'notify' as const, title: 'Ann', body: 'hi', conversationId: 'cnv_seen', messageId: 'm1', reasons: [] };
  expect(state.showsHere({ ...base, ts: 1500 })).toBe(false);
  expect(state.showsHere({ ...base, ts: 2000 })).toBe(false);
  expect(state.showsHere({ ...base, ts: 2500 })).toBe(true);
  expect(state.showsHere({ ...base, ts: 1500, keep: true })).toBe(true);
});

for (const failure of ['unavailable', 'omitted']) {
  for (const timing of ['during', 'after']) {
    test(`opening a person chat ${timing} an ${failure} prefetch asks for the missing first page once`, async () => {
      state.connect();
      await waitUntil(() => state.loaded.value && state.connected.value);
      const key = 'p:per_alice';
      const path = '/api/chats/person:per_alice/messages';
      const messages = [head, makeMsg('second', 'other', 'peer', 'second route', 3000)];
      const delayed = Promise.withResolvers<Response>();
      hub!.routeHandler = (_, url) => {
        if (url === '/api/sync') return delayed.promise;
        if (url === path) return Response.json({ messages, identities: [], hasMore: false, conversationIds: ['cnv_1', 'other'] });
        return null;
      };
      const batch = state.glanceBatch([key, 'p:empty']);
      await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
      const open = timing === 'during' ? state.loadTimeline(key) : undefined;
      delayed.resolve(failure === 'unavailable' ? new Response('unavailable', { status: 503 }) : Response.json({
        sync: state.db.sync, events: [], identities: [], quoted: [],
        timelines: [{ key: 'p:empty', replace: true, messages: [] }],
      }));
      await batch;
      await (open ?? state.loadTimeline(key));
      expect(state.timelines.get(key)?.messages).toEqual(messages);
      expect(state.timelines.get(key)?.glance).not.toBe(true);
      expect(state.timelines.get(key)?.loading).toBe(false);
      if (failure === 'omitted') {
        await state.loadTimeline('p:empty');
        expect(state.timelines.get('p:empty')).toMatchObject({ messages: [], glance: false });
      } else expect(state.timelines.has('p:empty')).toBe(false);
      expect(hub!.requests.filter((r) => r.path.startsWith('/api/chats/') || r.path.startsWith('/api/sync')).map((r) => r.path))
        .toEqual(['/api/sync?ahead=1', path + '?limit=60']);
    });
  }
}

test('a missed batch preserves the saved cursor and quote but asks for the whole page behind a lone live arrival', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const saved = keepBeforeGap('p:per_alice');
  const cold = 'c:other';
  const first = makeMsg('first', 'other', 'peer', 'earlier', 1000);
  const live = makeMsg('live', 'other', 'peer', 'latest', 2000);
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const batch = state.glanceBatch([saved.key, cold]);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  state.applyEvents([messageEvent(live)]);
  delayed.resolve(Response.json({ sync: state.db.sync, events: [], identities: [], quoted: [], timelines: [] }));
  await batch;
  expect(state.timelines.get(saved.key)).toMatchObject({ messages: saved.messages, from: saved.sync, loading: false });
  expect(state.quoted.peek('quote')).toEqual(saved.quoted[0]);
  expect(state.timelines.get(cold)?.messages).toEqual([live]);
  const asks: [string, number][] = [];
  hub!.routeHandler = null;
  hub!.syncHandler = (req) => {
    const timelines = req.timelines?.map(({ key, seq }) => {
      asks.push([key, seq]);
      return { key, replace: seq < 0, messages: seq < 0 ? [first, live] : [head] };
    });
    return Response.json({ sync: state.db.sync, events: [], identities: [], quoted: [], timelines });
  };
  await state.loadTimeline(saved.key);
  await state.loadTimeline(cold);
  expect(asks).toEqual([[saved.key, saved.sync.seq], [cold, -1]]);
  expect(state.timelines.get(saved.key)?.messages).toEqual([...saved.messages, head]);
  expect(state.timelines.get(cold)?.messages).toEqual([first, live]);
  await waitUntil(() => !waits.value.has(cold));
});

test('a failed preview keeps the full-page request when an overlapping reconnect finishes later', async () => {
  const { timelineResume } = await import('../src/client/timelines.ts');
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const batch = state.glanceBatch([key, 'c:other']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  const sync = state.db.sync!;
  const resume = timelineResume(sync);
  const live = makeMsg('latest', 'cnv_1', 'peer', 'live', 3000);
  state.applyEvents([messageEvent(live)]);
  delayed.resolve(new Response('unavailable', { status: 503 }));
  await batch;
  const asked = Promise.withResolvers<number>();
  hub!.routeHandler = null;
  hub!.syncHandler = (req) => {
    const seq = req.timelines!.find((t) => t.key === key)!.seq;
    asked.resolve(seq);
    return Response.json({ sync, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: true, messages: [head, live] }] });
  };
  resume.apply({ sync, boot: 'boot-1', events: [], identities: [], quoted: [], timelines: [] });
  expect(await asked.promise).toBe(-1);
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.messages.length === 2;
  });
  expect(state.timelines.get(key)?.messages).toEqual([head, live]);
});

test('a late failed preview cannot remove the page that replaced it', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const batch = state.glanceBatch([key, 'c:other']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  const current = { key, messages: [head], loading: false, fetchedAt: 1, hasMore: false };
  state.timelines.set(key, current);
  delayed.resolve(new Response('unavailable', { status: 503 }));
  await batch;
  expect(state.timelines.get(key)).toBe(current);
  expect(current.fetchedAt).toBe(1);
  expect(state.timelines.has('c:other')).toBe(false);
});

test('opening a legacy saved preview after an omitted answer replaces the saved window', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'p:per_alice';
  const old = makeMsg('old', 'cnv_1', 'peer', 'saved', 1000);
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify({ key, messages: [old], identities: [], quoted: [] }) }]);
  await state.glanceBatch([key, 'c:other']);
  expect(state.timelines.get(key)?.messages).toEqual([old]);
  expect(state.timelines.get(key)?.fetchedAt).toBeUndefined();
  const asks: number[] = [];
  hub!.syncHandler = (req) => {
    const seq = req.timelines![0]!.seq;
    asks.push(seq);
    return Response.json({
      sync: state.db.sync, events: [], identities: [], quoted: [],
      timelines: [{ key, replace: seq < 0, messages: [head] }],
    });
  };
  await state.loadTimeline(key);
  expect(asks).toEqual([-1]);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(state.timelines.get(key)?.fetchedAt).toBeDefined();
});

for (const source of ['live', 'legacy', 'saved', 'overlap', 'pinned']) {
  test(`a missed person preview still asks for both chat and mail after reconnect (${source})`, async () => {
    const { timelineResume } = await import('../src/client/timelines.ts');
    state.connect();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'p:per_alice';
    const path = '/api/chats/person:per_alice/messages';
    const id = 'email:account:peer';
    state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mth_mail'] } as P.MailChatView);
    const mail = makeMsg('mail', 'mth_mail', 'peer', 'saved mail', 1000, { network: 'email' });
    const sync = state.db.sync!;
    const saved = source === 'saved' || source === 'pinned' ? { ...sync, seq: 3 } : undefined;
    const kept = source === 'legacy' || !!saved;
    if (kept) {
      const page = { key, messages: [mail], identities: [], quoted: [], sync: saved };
      pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(page) }]);
    }
    const delayed = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, url) => url === path ? delayed.promise : null;
    const batch = state.glanceBatch([key]);
    await hub!.waitReq((r) => r.path === path + '?limit=60');
    if (!kept) state.applyEvents([messageEvent(head)]);
    const early = source === 'overlap' || source === 'pinned' ? timelineResume(sync) : undefined;
    const answer = { sync, boot: 'boot-1', events: [], identities: [], quoted: [], timelines: [] };
    if (source === 'pinned') early!.apply(answer);
    delayed.resolve(new Response('unavailable', { status: 503 }));
    await batch;
    const resume = early ?? timelineResume(sync);
    expect(resume.requests).toEqual([]);
    if (source !== 'pinned') resume.apply(answer);
    expect(state.timelines.get(key)?.from).toEqual(saved);
    expect(state.timelines.get(key)?.messages).toEqual(kept ? [mail] : [head]);
    hub!.routeHandler = (_, url) => url === path ? Response.json({ messages: [mail, head], identities: [], hasMore: false }) : null;
    await state.loadTimeline(key);
    expect(state.timelines.get(key)?.messages).toEqual([mail, head]);
    expect(state.timelines.get(key)?.from).toBeUndefined();
    expect(hub!.requests.filter((r) => r.path === path + '?limit=60')).toHaveLength(2);
    expect(hub!.requests.some((r) => r.path === '/api/sync')).toBe(false);
  });
}

test('a missed preview releases a temporary push once the overlay closes', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const ts = state.db.conversations.get('cnv_1')!.lastMessageAt! + 1;
  const message = { ...head, id: 'temporary', ts };
  reopenArrived();
  addArrived([{ key: 'm:temporary', kind: 'message', conv: 'cnv_1', at: Date.now(), arrived: { message, lastMessage: null, lastMessageAt: ts, vantages: [] } }]);
  const delayed = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? delayed.promise : null;
  const batch = state.glanceBatch([key, 'c:other']);
  await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
  dropArrived();
  const pending = state.timelines.get(key)?.messages.some(isArrivedCopy);
  delayed.resolve(new Response('unavailable', { status: 503 }));
  await batch;
  expect(pending).toBe(true);
  expect(state.timelines.has(key)).toBe(false);
});

test('a failed single preview can be opened even when the page has no journal cursor', async () => {
  state.connect();
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:mth_mail';
  const path = '/api/mail/chats/mth_mail/messages';
  const message = makeMsg('fresh', 'mth_mail', 'peer', 'new mail', 3000, { network: 'email' });
  let reads = 0;
  hub!.routeHandler = (_, url) => url !== path ? null : ++reads === 1
    ? new Response('unavailable', { status: 503 })
    : Response.json({ messages: [message], identities: [], hasMore: false });
  await state.glanceBatch([key]);
  await state.loadTimeline(key);
  expect(reads).toBe(2);
  expect(state.timelines.get(key)?.messages).toEqual([message]);
});

test('the lazy batch prefetch uses the active socket and fills both pages in the browser store', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  const keys = ['c:first', 'c:second'];
  hub!.syncHandler = (req) => Response.json({
    full: false, sync: { v: SYNC_VERSION, epoch: req.epoch, seq: 10 }, events: [], identities: [], quoted: [],
    timelines: req.timelines?.map(({ key }) => ({
      key, replace: true, messages: [makeMsg('reply-' + key, key.slice(2), 'peer', 'test', 1)],
    })),
  });
  await state.glanceBatch(keys);
  expect(hub!.requests.filter((r) => r.path === '/api/sync?ahead=1')).toHaveLength(1);
  for (const key of keys) {
    const page = state.timelines.get(key);
    expect(page?.messages.map((m) => m.id)).toEqual(['reply-' + key]);
    expect(page?.loading).toBe(false);
    expect(page?.glance).toBe(true);
  }
});

test('a background glance on a kept page preserves kept open attribution on real open', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  pages.adopt([
    {
      schema: pages.schema,
      key: 'c:cnv_kept',
      text: JSON.stringify({ key: 'c:cnv_kept', messages: [], identities: [], quoted: [] }),
    },
  ]);

  const seen: [string, string][] = [];
  const hook = (key: string, from: string) => {
    seen.push([key, from]);
  };
  state.openHooks.add(hook);
  try {
    await state.loadTimeline('c:cnv_kept', false, { glance: true });
    expect(seen).toEqual([]);
    await state.loadTimeline('c:cnv_kept');
    await state.loadTimeline('c:cnv_kept');

    await state.loadTimeline('c:cnv_cold', false, { glance: true });
    await state.loadTimeline('c:cnv_cold');

    expect(seen).toEqual([
      ['c:cnv_kept', 'kept'],
      ['c:cnv_kept', 'memory'],
      ['c:cnv_cold', 'glance'],
    ]);
  } finally {
    state.openHooks.delete(hook);
  }
});

test('setRule applies optimistically, rolls back on failure, and never rolls back over an intervening live WebSocket rules event', async () => {
  state.connect();
  const ws = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  const initialRule: P.RuleView = { id: 'rul_init', scope: 'conversation', target: 'cnv_1', level: 'all', createdAt: 1000 };
  state.applyEvents([{ t: 'rules', rules: [initialRule] }]);
  flush();
  expect(state.db.rules.map((r) => r.level)).toEqual(['all']);

  // 1. Plain failure with no intervening live WS rules event rolls back to the original rule and toasts.
  let entered1!: () => void;
  const hit1 = new Promise<void>((r) => (entered1 = r));
  let releaseFail1!: () => void;
  hub!.routeHandler = (method, path) => {
    if (method === 'PUT' && path === '/api/rules') {
      return new Promise<Response>((resolve) => {
        releaseFail1 = () => resolve(Response.json({ error: 'hub down' }, { status: 500 }));
        entered1();
      });
    }
    return null;
  };
  const p1 = state.setRule('conversation', 'cnv_1', 'none');
  // Optimistic update visible immediately before PUT settles.
  expect(state.db.rules.map((r) => `${r.scope}:${r.target}:${r.level}`)).toEqual(['conversation:cnv_1:none']);
  await hit1;
  releaseFail1();
  expect(await p1).toBe(false);
  expect(state.db.rules).toEqual([initialRule]);
  expect(toasts.value.some((t) => t.title === 'Could not update notification setting')).toBe(true);

  // 2. Intervening live WebSocket `rules` event arrives before PUT fails: rollback MUST NOT clobber the WS state.
  let entered2!: () => void;
  const hit2 = new Promise<void>((r) => (entered2 = r));
  let releaseFail2!: () => void;
  hub!.routeHandler = (method, path) => {
    if (method === 'PUT' && path === '/api/rules') {
      return new Promise<Response>((resolve) => {
        releaseFail2 = () => resolve(Response.json({ error: 'stale write' }, { status: 500 }));
        entered2();
      });
    }
    return null;
  };
  const p2 = state.setRule('conversation', 'cnv_1', 'none');
  expect(state.db.rules.map((r) => r.level)).toEqual(['none']);
  await hit2;

  const wsRule: P.RuleView = { id: 'rul_ws', scope: 'conversation', target: 'cnv_1', level: 'digest', createdAt: 2000 };
  ws.send(JSON.stringify([{ t: 'rules', rules: [wsRule] }] satisfies P.ClientEvent[]));
  await waitUntil(() => {
    state.rulesRev.value;
    return state.db.rules.some((r) => r.id === 'rul_ws');
  });
  expect(state.db.rules).toEqual([wsRule]);

  // Now fail the earlier setRule PUT: live WS rule MUST remain intact.
  releaseFail2();
  expect(await p2).toBe(false);
  expect(state.db.rules).toEqual([wsRule]);
  hub!.routeHandler = null;
});

test('savingEdits and deletingIds track in-flight edits/deletes and block startEditing / editMessage while active', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  const m = makeMsg('m_inflight', 'cnv_1', 'idn_self', 'original', 1_700_000_000_000);
  let delEntered!: () => void;
  const delHit = new Promise<void>((r) => (delEntered = r));
  let editEntered!: () => void;
  const editHit = new Promise<void>((r) => (editEntered = r));
  let releaseDel!: () => void;
  let releaseEdit!: () => void;
  let editCalls = 0;
  let delCalls = 0;
  hub!.routeHandler = (method, path) => {
    if (method === 'POST' && path === `/api/messages/${m.id}/delete`) {
      delCalls++;
      return new Promise<Response>((resolve) => {
        releaseDel = () => resolve(Response.json({ ok: true }));
        delEntered();
      });
    }
    if (method === 'POST' && path === `/api/messages/${m.id}/edit`) {
      editCalls++;
      return new Promise<Response>((resolve) => {
        releaseEdit = () => resolve(Response.json({ ok: true }));
        editEntered();
      });
    }
    return null;
  };

  // Start delete (force=true bypasses window.confirm).
  const delP = state.deleteMessage(m, true);
  expect(state.deletingIds.value.has(m.id)).toBe(true);
  await delHit;
  // Duplicate delete, startEditing, and editMessage must all be blocked while deleting.
  await state.deleteMessage(m, true);
  expect(delCalls).toBe(1);
  state.startEditing(m);
  expect(state.editing.value).toBeNull();
  await state.editMessage(m, 'blocked edit');
  expect(editCalls).toBe(0);

  releaseDel();
  await delP;
  expect(state.deletingIds.value.has(m.id)).toBe(false);

  // Now test in-flight edit blocking startEditing and duplicate editMessage.
  const editP = state.editMessage(m, 'updated');
  expect(state.savingEdits.value.has(m.id)).toBe(true);
  await editHit;
  state.startEditing(m);
  expect(state.editing.value).toBeNull();
  await state.editMessage(m, 'duplicate edit');
  expect(editCalls).toBe(1);

  releaseEdit();
  await editP;
  expect(state.savingEdits.value.get(m.id)?.body).toBe('updated');
  state.applyEvents([messageEvent({ ...m, pinned: true })]);
  expect(state.savingEdits.value.has(m.id)).toBe(true);
  state.applyEvents([messageEvent({ ...m, body: 'Updated', editedTs: m.ts + 1 })]);
  expect(state.savingEdits.value.has(m.id)).toBe(false);
  hub!.routeHandler = null;
});

test('a refused edit keeps its words, but a late refusal cannot restore a deleted message or replace a newer edit', async () => {
  const m = makeMsg('mine', 'cnv_1', 'idn_self', 'first', 100);
  const path = `/api/messages/${m.id}/edit`;
  const refused = () => Response.json({ error: 'refused' }, { status: 409 });
  state.route.value = { view: 'inbox', conv: m.conversationId };
  hub!.routeHandler = (_, url) => url === path ? refused() : null;
  await state.editMessage(m, 'try again');
  expect(state.editDrafts.get(m.id)).toBe('try again');
  expect(state.editing.peek()?.id).toBe(m.id);
  expect(state.savingEdits.peek().has(m.id)).toBe(false);
  state.editing.value = null;

  const first = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  hub!.routeHandler = (_, url) => {
    if (url !== path) return null;
    entered.resolve();
    return first.promise;
  };
  const older = state.editMessage(m, 'second');
  await entered.promise;
  const newer = { ...m, body: 'Second', editedTs: 200 };
  state.applyEvents([messageEvent(newer)]);
  const last = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, url) => url === path ? last.promise : null;
  const saving = state.editMessage(newer, 'third');
  first.resolve(refused());
  await older;
  expect(state.savingEdits.peek().get(m.id)?.body).toBe('third');
  state.applyEvents([{ t: 'message.deleted', id: m.id, conversationId: m.conversationId }]);
  last.resolve(refused());
  await saving;
  expect(state.editing.peek()).toBeNull();
  expect(state.editDrafts.has(m.id)).toBe(false);
  expect(state.savingEdits.peek().has(m.id)).toBe(false);
});

test('opening a timeline on an already-open reconnecting page fetches over HTTP in parallel instead of waiting for socketOpen', async () => {
  pages.forget('c:cnv_1');
  await dropPages();
  state.connect();
  const ws1 = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);

  // Disconnect and hold the next WebSocket upgrade so the page stays disconnected while HTTP stays reachable.
  hub!.allowWs = false;
  ws1.close();
  await waitUntil(() => !state.connected.value);

  const msg = makeMsg('m_fast_open', 'cnv_1', 'idn_alice', 'arrived right before tap', 1_700_000_005_000);
  const pageReq = Promise.withResolvers<void>();
  hub!.routeHandler = (method, path) => {
    if (method === 'GET' && path === '/api/conversations/cnv_1/messages') {
      pageReq.resolve();
      return Response.json({ messages: [msg], identities: [], hasMore: false } satisfies P.MessagePage);
    }
    return null;
  };

  // Load timeline while WS is still down: HTTP fetch completes immediately without awaiting socketOpen().
  const loadP = state.loadTimeline('c:cnv_1');
  await pageReq.promise;
  await loadP;
  expect(state.connected.value).toBe(false);
  expect(state.timelines.get('c:cnv_1')?.messages.map((m) => m.id)).toEqual(['m_fast_open']);

  // Once the socket reconnects, resync covers the timeline cleanly.
  hub!.routeHandler = null;
  hub!.allowWs = true;
  state.wakeLink('wake');
  await waitUntil(() => state.connected.value);
});

test('openFromNotification wakes the link, sets one-shot instant pager snap, navigates, and invokes openRouteHooks synchronously', async () => {
  const seen: string[] = [];
  const hook = (r: Parameters<typeof state.href>[0]) => seen.push(state.href(r));
  state.openRouteHooks.add(hook);
  try {
    state.openFromNotification('#/inbox/c/cnv_1?n=nid_99');
    expect(state.route.value).toEqual({ view: 'inbox', conv: 'cnv_1', msg: undefined });
    expect(seen).toEqual(['#/inbox/c/cnv_1']);
    expect(state.consumeInstantNav()).toBe(true);
    expect(state.consumeInstantNav()).toBe(false);
    // Waking the link opens the live socket cleanly before teardown.
    await hub!.waitWs(1);
    await waitUntil(() => state.connected.value);
  } finally {
    state.openRouteHooks.delete(hook);
  }
});

test('an unused notification snap cannot apply to a later visit to the same chat', () => {
  state.openFromNotification('#/inbox/c/cnv_1', { wake: false });
  state.go({ view: 'inbox' });
  state.go({ view: 'inbox', conv: 'cnv_1' });
  expect(state.consumeInstantNav()).toBe(false);
});

test('only the tapped message gets feedback inline, for this visit even when opening the same chat twice', () => {
  const open = (query: string) => state.openFromNotification('#/inbox/c/cnv_1?' + query, { wake: false });
  const seq0 = state.notificationTapSeq.value;
  open('n=nid_1&nm=msg_1');
  expect(state.notificationMessage.value).toBe('msg_1');
  expect(state.notificationTapSeq.value).toBe(seq0 + 1);
  expect(state.href(state.route.value)).toBe('#/inbox/c/cnv_1');
  open('nm=msg_1');
  expect(state.notificationMessage.value).toBe('msg_1');
  expect(state.notificationTapSeq.value).toBe(seq0 + 2);
  open('nm=msg_2');
  expect(state.notificationMessage.value).toBe('msg_2');
  open('n=nid_3');
  expect(state.notificationMessage.value).toBeNull();
  open('nm=msg_1');
  state.go({ view: 'inbox', conv: 'cnv_1', msg: 'msg_1' });
  expect(state.notificationMessage.value).toBeNull();
  open('nm=msg_1');
  state.go({ view: 'inbox' });
  state.go({ view: 'inbox', conv: 'cnv_1' });
  expect(state.notificationMessage.value).toBeNull();
});

test('receiving a toast leaves the timeline alone until the user opens that specific toast', () => {
  state.go({ view: 'inbox' });
  state.applyEvents([{ t: 'notify', title: 'Chat', body: 'Hello', conversationId: 'cnv_1', messageId: 'msg_toast', reasons: [] }]);
  expect(state.notificationMessage.value).toBeNull();
  const seqBefore = state.notificationTapSeq.value;
  const toast = toasts.value.find((t) => t.conversationId === 'cnv_1');
  toast?.action?.();
  expect(state.href(state.route.value)).toBe('#/inbox/c/cnv_1');
  expect(state.notificationMessage.value).toBe('msg_toast');
  expect(state.notificationTapSeq.value).toBe(seqBefore + 1);
  // Mail toasts carry their mml_ message id too so opening scrolls and highlights the email.
  state.applyEvents([{ t: 'notify', title: 'Mail', body: 'Hi', conversationId: 'mth_1', mailThreadId: 'mth_1', messageId: 'mml_toast', reasons: [] }]);
  const mailToast = toasts.value.find((t) => t.conversationId === 'mth_1');
  mailToast?.action?.();
  expect(state.href(state.route.value)).toBe('#/inbox/c/mth_1');
  expect(state.notificationMessage.value).toBe('mml_toast');
  expect(state.notificationTapSeq.value).toBe(seqBefore + 2);
});

test('mail updates replace one banner, and opening the thread or its person clears just that conversation', () => {
  state.go({ view: 'inbox' });
  const mail = (id: string, body: string, ts: number) => ({
    t: 'notify' as const, title: 'Account', body, conversationId: id, mailThreadId: id, reasons: [], ts,
  });
  const bodies = () => toasts.value.map((t) => t.body);
  state.applyEvents([mail('mth_1', 'First', 1), mail('mth_2', 'Separate', 1)]);
  state.toast({ kind: 'info', conversationId: 'mth_1', title: 'Archived', body: 'Undo', actionLabel: 'Undo' });
  state.applyEvents([
    { ...mail('mth_1', 'Second', 2), alert: false },
    { ...mail('mth_1', 'Newest', 3), alert: false },
    mail('mth_1', 'Late', 2),
    { ...mail('mth_1', 'Quiet', 4), level: 'quiet' },
  ]);
  expect(bodies()).toEqual(['Newest', 'Separate', 'Undo']);
  state.go({ view: 'inbox', conv: 'mth_1' });
  expect(bodies()).toEqual(['Separate', 'Undo']);
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'one', threadIds: ['mth_2'] } as P.MailChatView);
  state.go({ view: 'profile', person: 'one' });
  expect(bodies()).toEqual(['Separate', 'Undo']);
  state.go({ view: 'people', person: 'one' });
  const close = showTimeline([id]);
  try {
    expect(bodies()).toEqual(['Undo']);
  } finally {
    close();
  }
});

test('opening a combined chat clears just the routes shown, whichever address opened it', () => {
  const email = 'email:account:peer';
  state.db.mail.chats.set(email, { id: email, personId: 'one', threadIds: ['mth_1', 'mth_2'] } as P.MailChatView);
  const dm = { ...makeConv('cnv_direct'), peerPersonId: 'one' };
  state.db.conversations.set(dm.id, dm);
  const notify = (id: string) => ({
    t: 'notify' as const, title: 'New', body: id, conversationId: id, reasons: [],
    mailThreadId: id.startsWith('mth_') ? id : undefined,
  });
  for (const conv of [email, dm.id, 'mth_1']) {
    state.go({ view: 'inbox' });
    state.applyEvents(['mth_1', 'mth_2', dm.id, 'cnv_elsewhere'].map(notify));
    state.go({ view: 'inbox', conv });
    const close = showTimeline([email, dm.id]);
    try {
      expect(toasts.value.map((t) => t.body)).toEqual(['cnv_elsewhere']);
      state.applyEvents([notify('mth_2'), notify(dm.id)]);
      expect(toasts.value.map((t) => t.body)).toEqual(['cnv_elsewhere']);
      state.toast({ title: 'Undo', body: 'Here', chat: conv, actionLabel: 'Undo' });
    } finally {
      close();
    }
    state.go({ view: 'inbox' });
    expect(toasts.value.map((t) => t.body)).toEqual(['cnv_elsewhere']);
    dismissToastsWhere(() => true);
  }
});

test('filtering a chat opened from a DM to email alone lets new DM alerts through', () => {
  state.go({ view: 'inbox', conv: 'cnv_direct' });
  const close = showTimeline(['email:account:peer']);
  try {
    state.applyEvents([{ t: 'notify', title: 'Message', body: 'DM', conversationId: 'cnv_direct', reasons: [] }]);
    expect(toasts.value.map((t) => t.body)).toEqual(['DM']);
  } finally {
    close();
  }
});

test('a child thread banner stays on a channel until the stream displays it', () => {
  const parent = { ...makeConv('cnv_parent'), shape: 'channel' as const, peerPersonId: null };
  const child = { ...makeConv('cnv_child'), shape: 'thread' as const, parentId: parent.id, peerPersonId: null };
  state.db.conversations.set(parent.id, parent);
  state.db.conversations.set(child.id, child);
  state.go({ view: 'inbox' });
  const alert = { t: 'notify' as const, title: 'Thread', body: 'New', reasons: [], conversationId: child.id };
  state.applyEvents([alert]);
  state.go({ view: 'inbox', conv: parent.id });
  const own = showTimeline([parent.id]);
  try {
    expect(toasts.value).toHaveLength(1);
  } finally {
    own();
  }
  const stream = showTimeline([parent.id, child.id]);
  try {
    expect(toasts.value).toHaveLength(0);
    state.applyEvents([alert]);
    expect(toasts.value).toHaveLength(0);
  } finally {
    stream();
  }
});

test('returning to the visible conversation removes its hidden-tab banner', () => {
  const prev = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  try {
    state.go({ view: 'inbox', conv: 'cnv_here' });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    state.applyEvents(['cnv_here', 'cnv_elsewhere'].map((id) => ({ t: 'notify', title: 'Message', body: id, conversationId: id, reasons: [] })));
    expect(toasts.value).toHaveLength(2);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(toasts.value.map((t) => t.body)).toEqual(['cnv_elsewhere']);
  } finally {
    if (prev) Object.defineProperty(document, 'visibilityState', prev);
    else Reflect.deleteProperty(document, 'visibilityState');
  }
});

test('overlapping Calendar chat reminders stay separate until that chat opens', () => {
  state.go({ view: 'inbox' });
  const base = { t: 'notify' as const, network: 'calendar' as const, conversationId: 'cnv_calendar', title: 'Meeting', reasons: [] };
  state.applyEvents([{ ...base, messageId: 'msg_a', body: 'A' }, { ...base, messageId: 'msg_b', body: 'B' }]);
  expect(toasts.value.map((t) => t.body)).toEqual(['A', 'B']);
  state.go({ view: 'inbox', conv: 'cnv_calendar' });
  expect(toasts.value).toHaveLength(0);
});

test('the updated banner opens the newest chat message and leaves held alerts and notices alone', () => {
  state.go({ view: 'inbox' });
  const base = { t: 'notify' as const, title: 'Chat', conversationId: 'cnv_1', reasons: [] };
  state.applyEvents([
    { ...base, body: 'Held', keep: true },
    { ...base, body: 'First', messageId: 'msg_first' },
    { ...base, body: 'Notice', noticeId: 'nt_1' },
    { ...base, body: 'Approval', noticeId: 'nt_2', approvalChat: 'apv_chat:task' },
    { ...base, body: 'Second', messageId: 'msg_second', alert: false },
  ]);
  expect(toasts.value.map((t) => t.body)).toEqual(['Held', 'Second', 'Notice', 'Approval']);
  toasts.value[1].action!();
  expect(state.notificationMessage.value).toBe('msg_second');
  expect(toasts.value.map((t) => t.body)).toEqual(['Held', 'Notice', 'Approval']);
});

test('calendar reminders and untargeted alerts do not share a banner', () => {
  state.go({ view: 'inbox' });
  const base = { t: 'notify' as const, title: 'Reminder', reasons: [] };
  const calendar = { open: 'today', eventKey: 'meeting', reminderId: 'first', meetingUrl: null };
  state.applyEvents([
    { ...base, body: 'Soon', conversationId: 'cnv_1', calendar },
    { ...base, body: 'Now', conversationId: 'cnv_1', calendar: { ...calendar, reminderId: 'second' } },
    { ...base, body: 'One' },
    { ...base, body: 'Two' },
  ]);
  state.go({ view: 'inbox', conv: 'cnv_1' });
  expect(toasts.value.map((t) => t.body)).toEqual(['Soon', 'Now', 'One', 'Two']);
});

test('a read thread updates held mail before a refresh, including messages outside the newest page', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'p:one';
  const mail = (threadId: string, ts: number) => makeMsg('mail-' + ts, 'email:account:peer', 'peer', 'Plans', ts, { mail: { threadId, seen: false } as P.MessageMailView });
  const messages = [mail('mth_1', 1), mail('mth_2', 2), mail('mth_1', 3)];
  state.timelines.set(key, { key, messages, hasMore: false, loading: false });
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'one', threadIds: ['mth_1'] } as P.MailChatView);
  const fresh = mail('mth_2', 4);
  hub!.routeHandler = (_, url) => url === '/api/chats/person:one/messages' ? Response.json({ messages: [fresh], identities: [], hasMore: false }) : null;
  const thread = { id: 'mth_1', personIds: ['one'], unread: 0, lastAt: 2 } as P.MailThreadView;
  state.applyEvents([{ t: 'mail.threads', threads: [thread], removed: [] }]);
  expect(state.timelines.get(key)!.messages.map((m) => m.mail?.seen)).toEqual([true, false, false]);
  await waitUntil(() => {
    state.timelineRev(key).value;
    return messages.some((m) => m.id === fresh.id);
  });
});

test('an earlier mail refresh keeps new feedback, then a later page can bring a change from elsewhere', async () => {
  const { catchUp } = await import('../src/client/timelines.ts');
  const { answer } = await import('../src/loudness.ts');
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:mth_1';
  const path = '/api/mail/chats/mth_1/messages';
  const m = makeMsg('mml_choice', 'mth_1', 'peer', 'Plans', 1, {
    network: 'email', mail: { threadId: 'mth_1', seen: false } as P.MessageMailView,
    triage: { decision: 'quiet', score: null, decidedBy: 'rules', feedback: null, reasons: [] },
  });
  const messages = [m];
  state.timelines.set(key, { key, messages, hasMore: false, loading: false });
  const stale = Promise.withResolvers<Response>();
  const page = (marks: P.TriageMarks) => Response.json({
    messages: [{ ...m, mail: { ...m.mail, seen: true }, triage: { ...m.triage, marks } }], identities: [], hasMore: false,
  });
  hub!.routeHandler = (_, url) => url === path ? stale.promise : url === '/api/loudness/answers' ? Response.json({ ok: true }) : null;
  const refresh = catchUp(key);
  await hub!.waitReq((r) => r.path === path + '?limit=60');
  await answer(m, 'louder');
  expect(messages[0].triage?.marks).toEqual({ alert: true });
  stale.resolve(page({}));
  await refresh;
  expect(messages[0].mail?.seen).toBe(true);
  expect(messages[0].triage?.marks).toEqual({ alert: true });
  hub!.routeHandler = (_, url) => url === path ? page({ less: true }) : null;
  await catchUp(key);
  expect(messages[0].triage?.marks).toEqual({ less: true });
});

test('email-only history follows both a replayed thread and a live route update', async () => {
  state.connect();
  const first = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const id = 'email:macc_1:peer+plans@example.com';
  const key = state.timelineKey('c', id);
  const path = '/api/mail/chats/' + encodeURIComponent(id) + '/messages';
  const chat = { id, personId: 'one', threadIds: ['mth_1'] } as P.MailChatView;
  state.db.mail.chats.set(id, chat);
  const msg = (name: string, ts: number) => makeMsg(name, id, 'peer', name, ts, { network: 'email' });
  state.timelines.set(key, { key, messages: [msg('held', 1)], hasMore: false, loading: false, fetchedAt: Date.now() });
  const arrived = (name: string) => waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.messages.some((m) => m.id === name) ?? false;
  });
  let fresh = msg('away', 2);
  hub!.routeHandler = (_, url) => url === path ? Response.json({ messages: [fresh], identities: [], hasMore: false }) : null;
  const thread = { id: 'mth_2', personIds: ['one'], unread: 1, lastAt: 2 } as P.MailThreadView;
  hub!.syncHandler = (req) => Response.json({
    sync: { v: SYNC_VERSION, epoch: req.epoch, seq: 11 }, boot: 'boot-1', build: 'sha-1',
    events: [{ t: 'mail.threads', threads: [thread], removed: [] }], timelines: [], identities: [], quoted: [],
  });
  hub!.allowWs = false;
  first.close();
  await waitUntil(() => !state.connected.value);
  hub!.allowWs = true;
  state.wakeLink('wake');
  const sync = await hub!.waitReq((r) => r.path === '/api/sync');
  expect((sync.body as P.SyncRequest).timelines?.map((t) => t.key)).not.toContain(key);
  await hub!.waitReq((r) => r.path === path + '?limit=60');
  await arrived('away');

  fresh = msg('live', 3);
  const second = await hub!.waitWs(2);
  second.send(JSON.stringify([{ t: 'mail.chats', chats: [{ ...chat, threadIds: ['mth_2', 'mth_1'] }], removed: [] }]));
  await arrived('live');
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['held', 'away', 'live']);
  expect(hub!.requests.filter((r) => r.path === path + '?limit=60')).toHaveLength(2);
});

test('email opened over HTTP during a disconnect catches up even without a replayed thread', async () => {
  state.connect();
  const first = await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  hub!.allowWs = false;
  first.close();
  await waitUntil(() => !state.connected.value);

  const id = 'email:macc_2:peer@example.com';
  const key = state.timelineKey('c', id);
  const path = '/api/mail/chats/' + encodeURIComponent(id) + '/messages';
  const messages: P.MessageView[] = [];
  hub!.routeHandler = (_, url) => url === path ? Response.json({ messages, identities: [], hasMore: false }) : null;
  await state.loadTimeline(key);
  expect(state.connected.value).toBe(false);
  expect(state.timelines.get(key)?.messages).toEqual([]);

  messages.push(makeMsg('during', id, 'peer', 'Plans', 1, { network: 'email' }));
  hub!.allowWs = true;
  state.wakeLink('wake');
  await waitUntil(() => {
    state.timelineRev(key).value;
    return state.timelines.get(key)?.messages.some((m) => m.id === 'during') ?? false;
  });
  expect(hub!.requests.filter((r) => r.path === path + '?limit=60')).toHaveLength(2);
});

test('a jump in email-only history requests context with the full account and address, including a plus tag', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const id = 'email:macc_1:peer+plans@example.com';
  const key = state.timelineKey('c', id);
  const path = '/api/mail/chats/' + encodeURIComponent(id) + '/messages';
  const msg = (name: string, ts = 1000) => makeMsg(name, id, 'peer', name, ts, { network: 'email' });
  hub!.routeHandler = (_method, url) => {
    if (url !== path) return null;
    const full = hub!.requests.at(-1)!.path;
    if (full === path + '?around=a') {
      return Response.json({ messages: [msg('a', 1000), msg('b', 1001)], identities: [], hasMore: false, hasNewer: true });
    }
    if (full === path + '?after=1001:b&limit=60') {
      return Response.json({ messages: [msg('c', 1002)], identities: [], hasMore: false });
    }
    return null;
  };
  await state.jumpTo(id, 'a');
  expect(hub!.requests.filter((r) => r.path.includes('/messages?')).map((r) => r.path)).toEqual([path + '?around=a']);
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['a', 'b']);
  expect(state.timelines.get(key)?.detached).toBe(true);
  await state.loadNewer(key);
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  expect(state.timelines.get(key)?.detached).toBe(false);
});

test('concurrent jumpTo calls deduplicate into one context request and openMessage fires openRouteHooks', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const target = makeMsg('m_old', 'cnv_1', 'idn_alice', 'hello', 500);
  const deferred = Promise.withResolvers<Response>();
  hub!.routeHandler = (_method, path) => (path === '/api/messages/m_old/context' ? deferred.promise : null);
  const j1 = state.jumpTo('cnv_1', 'm_old');
  const j2 = state.jumpTo('cnv_1', 'm_old');
  await hub!.waitReq((r) => r.path === '/api/messages/m_old/context');
  deferred.resolve(Response.json({ messages: [target], identities: [], hasMore: false, hasNewer: true }));
  await Promise.all([j1, j2]);
  expect(hub!.requests.filter((r) => r.path === '/api/messages/m_old/context')).toHaveLength(1);
  expect(state.timelines.get('c:cnv_1')?.messages.map((m) => m.id)).toEqual(['m_old']);

  const seen: unknown[] = [];
  const hook = (r: unknown) => seen.push(r);
  state.openRouteHooks.add(hook);
  try {
    state.openMessage('cnv_1', 'm_old');
  } finally {
    state.openRouteHooks.delete(hook);
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ conv: 'cnv_1', msg: 'm_old' });
});

test('jumpInChat on a person chat fetches context in one ?around= request and loadNewer pages ?after=', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = state.timelineKey('p', 'per_alice');
  const m1 = makeMsg('pm_1', 'cnv_1', 'idn_alice', 'old', 1000);
  const m2 = makeMsg('pm_2', 'cnv_1', 'idn_alice', 'mid', 2000);
  const m3 = makeMsg('pm_3', 'cnv_1', 'idn_alice', 'newer', 3000);
  hub!.routeHandler = (_method, path) => {
    if (path !== '/api/chats/person:per_alice/messages') return null;
    const full = hub!.requests.at(-1)!.path;
    if (full === '/api/chats/person:per_alice/messages?around=pm_1') {
      return Response.json({ messages: [m1, m2], identities: [], hasMore: true, hasNewer: true, conversationIds: ['cnv_1'] });
    }
    if (full === '/api/chats/person:per_alice/messages?after=2000:pm_2&limit=60') {
      return Response.json({ messages: [m3], identities: [], hasMore: false, conversationIds: ['cnv_1'] });
    }
    return null;
  };
  expect(await state.jumpInChat(key, 'pm_1')).toBe(true);
  expect(hub!.requests.filter((r) => r.path.startsWith('/api/chats/person:per_alice/messages?')).map((r) => r.path)).toEqual([
    '/api/chats/person:per_alice/messages?around=pm_1',
  ]);
  expect(state.timelines.get(key)?.detached).toBe(true);
  await state.loadNewer(key);
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['pm_1', 'pm_2', 'pm_3']);
  expect(state.timelines.get(key)?.detached).toBe(false);
});

test('opening prefetched mail keeps each account separate and never requests chat network history', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const paths: string[] = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    const path = input instanceof Request ? input.url : String(input);
    if (path.includes('/history')) paths.push(path);
    return fetch(input, init);
  }) as typeof globalThis.fetch;
  try {
    for (const id of ['email:macc_1:peer@example.com', 'email:macc_2:peer@example.com', 'mth_1']) {
      const key = state.timelineKey('c', id);
      const path = '/api/mail/chats/' + encodeURIComponent(id) + '/messages';
      const mail = makeMsg('reply-' + id, id, 'peer', 'Hello', 1000, { network: 'email' });
      hub!.routeHandler = (_method, url) => url === path ? Response.json({ messages: [mail], identities: [], hasMore: false }) : null;
      await state.loadTimeline(key, false, { glance: true });
      await state.loadTimeline(key);
      expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual([mail.id]);
      expect(state.timelines.get(key)?.glance).toBe(false);
      expect(hub!.requests.filter((r) => r.path === path + '?limit=60')).toHaveLength(1);
    }
    expect(paths).toEqual([]);
  } finally {
    globalThis.fetch = fetch;
  }
});

test('a detached chat pages from both exact edges when timestamps tie', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const msg = (id: string) => makeMsg(id, 'cnv_1', 'peer', id, 1000);
  state.timelines.set(key, { key, messages: [msg('b'), msg('c')], hasMore: true, loading: false, detached: true });
  let older = true;
  hub!.routeHandler = (_method, path) => {
    if (path !== '/api/conversations/cnv_1/messages') return null;
    return Response.json({ messages: [msg(older ? 'a' : 'd')], identities: [], hasMore: older });
  };
  await state.loadTimeline(key, true);
  older = false;
  await state.loadNewer(key);
  expect(hub!.requests.filter((r) => r.path.startsWith('/api/conversations/cnv_1/messages?')).map((r) => r.path)).toEqual(['/api/conversations/cnv_1/messages?limit=60&before=1000:b', '/api/conversations/cnv_1/messages?after=1000:c&limit=60']);
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
  expect(state.timelines.get(key)?.detached).toBe(false);
});

test('a live message sorting before a partially loaded page cannot skip the messages in between', async () => {
  state.connect();
  await hub!.waitWs(1);
  await waitUntil(() => state.loaded.value && state.connected.value);
  const key = 'c:cnv_1';
  const msg = (id: string) => makeMsg(id, 'cnv_1', 'peer', id, 1000);
  state.timelines.set(key, { key, messages: [msg('d'), msg('e')], hasMore: true, loading: false });
  state.applyEvents([{ t: 'message', message: msg('a'), identities: [], live: true }]);
  const pages = [[msg('c')], [msg('a'), msg('b')]];
  hub!.routeHandler = (_method, path) => {
    if (path !== '/api/conversations/cnv_1/messages') return null;
    const messages = pages.shift()!;
    return Response.json({ messages, identities: [], hasMore: pages.length > 0 });
  };
  await state.loadTimeline(key, true);
  await state.loadTimeline(key, true);
  const requests = hub!.requests.filter((r) => r.path.startsWith('/api/conversations/cnv_1/messages?'));
  expect(requests.map((r) => r.path.split('before=')[1])).toEqual(['1000:d', '1000:c']);
  expect(state.timelines.get(key)?.messages.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
});

for (const delta of [true, false]) {
  test(`an earlier push cannot move the first page boundary during a ${delta ? 'delta' : 'fresh page'}`, async () => {
    state.connect();
    await hub!.waitWs(1);
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'c:cnv_1';
    const ts = state.db.conversations.get('cnv_1')!.lastMessageAt!;
    const msg = (id: string) => makeMsg(id, 'cnv_1', 'peer', id, ts);
    const saved = { key, messages: [msg('d'), msg('z')], identities: [], quoted: [], sync: delta ? state.db.sync : undefined };
    pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
    reopenArrived();
    addArrived([{ key: 'm:a', kind: 'message', conv: 'cnv_1', at: Date.now(), arrived: { message: msg('a'), lastMessage: null, lastMessageAt: ts, vantages: [] } }]);
    const response = Promise.withResolvers<Response>();
    const path = '/api/conversations/cnv_1/messages';
    hub!.routeHandler = (_, url) => url === (delta ? '/api/sync' : path) ? response.promise : null;
    const opening = state.loadTimeline(key, false, { glance: true });
    const request = await hub!.waitReq((r) => delta ? r.path === '/api/sync' : r.path.startsWith(path + '?'));
    dropArrived();
    const t = state.timelines.get(key)!;
    expect(isArrivedCopy(t.messages[0]!)).toBe(true);
    if (delta) {
      expect((request.body as P.SyncRequest).timelines?.[0]?.oldestId).toBe('d');
      response.resolve(Response.json({ sync: state.db.sync, timelines: [{ key, messages: [msg('a')] }], identities: [], quoted: [] }));
    } else response.resolve(Response.json({ ...saved, hasMore: true }));
    await opening;
    expect(t.messages.map((m) => m.id)).toEqual(delta ? ['a', 'd', 'z'] : ['d', 'z']);
    expect(t.before).toBe(delta ? ts + ':d' : undefined);
    hub!.routeHandler = (_, url) => url === path ? Response.json({ messages: [msg('a'), msg('b'), msg('c')], identities: [], hasMore: false }) : null;
    await state.loadTimeline(key, true);
    expect(hub!.requests.some((r) => r.path === path + '?limit=60&before=' + ts + ':d')).toBe(true);
    expect(t.messages.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd', 'z']);
    expect(t.before).toBeUndefined();
  });
}

for (const sibling of [true, false]) test('a detached stream page preserves a live move ' + (sibling ? 'between sibling topics' : 'out of the stream'), async () => {
  state.applyBootstrap(makeBootstrap(10));
  const topic = (id: string, parentId: string) => ({ ...makeConv(id), shape: 'thread' as const, parentId, peerPersonId: null });
  state.db.conversations.set('old', topic('old', 'channel'));
  state.db.conversations.set('next', topic('next', sibling ? 'channel' : 'elsewhere'));
  const key = 'k:channel';
  const row = (id: string, ts: number) => makeMsg(id, 'old', 'peer', id, ts);
  const page = { key, messages: [row('first', 1)], loading: false, hasMore: true, detached: true, fetchedAt: 1 };
  state.timelines.set(key, page);
  const deferred = Promise.withResolvers<Response>();
  const path = '/api/conversations/channel/stream';
  hub!.routeHandler = (_, url) => url === path ? deferred.promise : null;
  const paging = state.loadNewer(key);
  await hub!.waitReq(r => r.path.startsWith(path + '?after='));
  const original = row('moved', 3);
  const moved = { ...original, conversationId: 'next' };
  state.applyEvents([messageEvent(moved), { t: 'sync', seq: 11 }]);
  const a = row('a', 2);
  const b = row('b', 4);
  deferred.resolve(Response.json({ seq: 10, messages: [a, original, b], identities: [], hasMore: true }));
  await paging;
  expect(page.messages.slice(1)).toEqual(sibling ? [a, moved, b] : [a, b]);
});

for (const delivery of ['live', 'page', 'after restart']) test('a live pin picks up a later original · ' + delivery, async () => {
  state.applyBootstrap(makeBootstrap(10));
  const original = makeMsg('moved', 'destination', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const key = 'c:cnv_1';
  state.timelines.set(key, { key, messages: [], loading: false, hasMore: false, fetchedAt: 1 });
  state.applyEvents([messageEvent(pin), { t: 'sync', seq: 11 }]);
  expect(state.quoted.noticeTarget(original.id)).toBeUndefined();
  expect(state.quoted.sequence(original.id)).toBeUndefined();
  if (delivery === 'after restart') {
    const { showKept } = await import('../src/client/quotes.ts');
    state.quoted.clear();
    expect(state.quoted.tracks(original.id)).toBe(false);
    showKept({ key, messages: [pin], identities: [], quoted: [], sync: state.db.sync! });
  }
  if (delivery !== 'page') state.applyEvents([messageEvent(original), { t: 'sync', seq: 12 }]);
  else {
    const { absorbQuotes } = await import('../src/client/quotes.ts');
    absorbQuotes([{ seq: 12, messages: [original], identities: [], hasMore: false }]);
  }
  expect(state.quoted.noticeTarget(original.id)).toEqual(original);
});

test('a live pin with a deleted original cannot jump to an older saved copy', async () => {
  const { absorbQuotes, showKept } = await import('../src/client/quotes.ts');
  state.applyBootstrap(makeBootstrap(10));
  const original = makeMsg('old', 'cnv_1', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const removed = { ...original, deleted: true, body: '' };
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const key = 'c:cnv_1';
  absorbQuotes([{ messages: [removed], identities: [], hasMore: false, seq: 12 }]);
  state.timelines.set(key, { key, messages: [removed], loading: false, hasMore: false, fetchedAt: 1 });
  state.applyEvents([{ t: 'message', message: pin, identities: [], live: true, noticeQuotes: [removed] }, { t: 'sync', seq: 13 }]);
  showKept({ key: 'p:per_alice', messages: [pin], identities: [], quoted: [original], sync: { ...state.db.sync!, seq: 10 } });
  expect(state.quoted.noticeTarget(original.id)).toEqual(removed);
});

test('a pre-upgrade place profile cannot restore a pin visible only to another account', async () => {
  const { clearProfileCache, getProfileCached } = await import('../src/profilecache.ts');
  const { openAppDb, PROFILES_STORE } = await import('../src/idb.ts');
  await clearProfileCache();
  const db = await openAppDb();
  const tx = db.transaction(PROFILES_STORE, 'readwrite');
  const profiles = tx.objectStore(PROFILES_STORE);
  const key = 'c:cnv_1@acc_1';
  const schema = 'pb1';
  const meta = { bytes: 100, checkedAt: Date.now(), at: Date.now(), hits: 0 };
  const about = { accountId: 'acc_1', pinned: { messages: [{ ...head, seenVia: ['other'] }] } };
  profiles.put({ schema, entries: [[key, meta], ['p:peer', meta]] }, '#index');
  profiles.put({ schema, key, data: JSON.stringify({ kind: 'place', key: 'c:cnv_1', accountId: 'acc_1', about }) }, key);
  profiles.put({ schema, key: 'p:peer', data: JSON.stringify({ kind: 'person', key: 'p:peer', profile: {} }) }, 'p:peer');
  try {
    expect((await getProfileCached('p:peer'))?.key).toBe('p:peer');
    expect(await getProfileCached(key)).toBeUndefined();
  } finally {
    await clearProfileCache();
  }
});

test('a join does not request an inaccessible original already on the pin’s page', async () => {
  const { refreshHiddenTargets } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const original = { ...head, systemObservers: [] };
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  state.timelines.set(key, { key, messages: [original, pin], loading: false, hasMore: false, fetchedAt: 1 });
  state.quoted.apply(original.id, original, state.db.sync!);
  refreshHiddenTargets(new Set(['acc_1']), state.db.sync!);
  expect(state.timelines.get(key)!.from).toBeUndefined();
});

for (const missing of [true, false]) test('reconnect checks a confirmed pin only once · ' + (missing ? 'absent' : 'hidden'), async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { timelineResume } = await import('../src/client/timelines.ts');
  const { syncSettled } = await import('../src/client/connection.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: 'old' });
  state.timelines.set(key, { key, messages: [pin], loading: false, hasMore: false, fetchedAt: 1 });
  const room = makeConv('other', 0, previewOf(head));
  state.db.conversations.set(room.id, room);
  const resume = timelineResume(state.db.sync!);
  expect(resume.requests).toMatchObject([{ key, seq: 10, quoteIds: ['old'] }]);
  const sync = { ...state.db.sync!, seq: 11 };
  const answer = { boot: 'boot-1', sync, timelines: [{ key, replace: false, messages: [] }], identities: [], quoted: [],
    ...(missing ? { removedQuotes: ['old'] } : { hiddenNoticeQuotes: { old: ['acc_1'] } }) };
  let repeats = 0;
  using _sync = answerLocally(path => {
    if (path !== '/api/sync') return;
    repeats++;
    return Response.json({ ...answer, events: [] });
  });
  applySync({ ...answer, events: [{ t: 'conversation', conversation: makeConv(room.id, 1, room.lastMessage) }] }, resume);
  await syncSettled();
  expect(repeats).toBe(0);
  expect(state.timelines.get(key)!.from).toBeUndefined();
});

for (const first of ['history', 'reconnect', 'other account']) test('reconnect checks a pin added to an open timeline mid-request · ' + first, async () => {
  const { applySync } = await import('../src/client/sync.ts');
  const { timelineResume } = await import('../src/client/timelines.ts');
  const { readMessages } = await import('../src/client/history.ts');
  const { absorbQuotes } = await import('../src/client/quotes.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:cnv_1';
  const original = makeMsg('old', 'other', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const t = { key, messages: [head], loading: false, hasMore: true, fetchedAt: 1 };
  const shared = first === 'other account';
  if (shared) t.messages.unshift({ ...pin, id: 'earlier', seenVia: ['two'] });
  state.timelines.set(key, t);
  const resume = timelineResume(state.db.sync!);
  expect(resume.requests[0]?.noticeQuoteAccounts).toEqual(shared ? { old: ['two'] } : undefined);
  const sync = { ...state.db.sync!, seq: 11 };
  const answer = { boot: 'boot-1', sync, timelines: [{ key, replace: false, messages: [] }], identities: [], quoted: [] };
  const reconnect = () => applySync({ ...answer, events: [{ t: 'conversation', conversation: makeConv('other') }] }, resume);
  const requests: P.SyncTimelineRequest[] = [];
  hub!.syncHandler = req => {
    requests.push(...req.timelines!);
    return Response.json({ ...answer, events: [], quoted: [original] });
  };
  const history = Promise.withResolvers<P.MessagePage>();
  const read = readMessages(history.promise);
  if (first === 'reconnect') reconnect();
  history.resolve({ messages: [pin], identities: [], hasMore: false, seq: 10, hiddenNoticeQuotes: { old: ['acc_1'] } });
  const result = await read;
  absorbQuotes([result.page], { key, read: result });
  t.messages.unshift(pin);
  if (first !== 'reconnect') reconnect();
  await waitUntil(() => state.quoted.get('old')?.id === original.id);
  expect(requests).toMatchObject([{ key, seq: 10, noticeQuoteAccounts: { old: shared ? ['acc_1', 'two'] : ['acc_1'] } }]);
});

test('a pre-upgrade page cannot restore a backup-only original as a notice target', () => {
  const key = 'c:cnv_1';
  const original = makeMsg('old', 'cnv_1', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const text = JSON.stringify({ key, messages: [pin], identities: [], quoted: [original] });
  pages.adopt([{ schema: 'v1', key, text }]);
  expect(cachedTimeline(key)).toBeUndefined();
});

for (const source of ['missing', 'hidden', 'purged', 'restricted before reconnect', 'backfilled during reconnect']) test('a delayed pin recovers an original that was ' + source, async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const original = makeMsg('moved', 'destination', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const key = 'c:cnv_1';
  const answer = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === messagePath ? answer.promise : null;
  const requests: P.SyncTimelineRequest[] = [];
  hub!.syncHandler = (req) => {
    requests.push(...req.timelines!);
    return Response.json({ sync: { ...state.db.sync, seq: 11 }, events: [], timelines: [{ key, replace: false, messages: [] }], identities: [], quoted: [original] });
  };
  const opening = state.loadTimeline(key, false, { glance: true });
  await hub!.waitReq(r => r.path.startsWith(messagePath + '?'));
  const backfilled = source === 'backfilled during reconnect';
  const destination = { ...makeConv('destination', 0, previewOf(head)), peerPersonId: null };
  if (source === 'purged' || backfilled) state.db.conversations.set(destination.id, destination);
  const join = { t: 'conversation' as const, conversation: destination };
  const sync = { ...state.db.sync!, seq: 11 };
  if (source === 'restricted before reconnect' || backfilled) {
    const { applySync } = await import('../src/client/sync.ts');
    if (!backfilled) state.quoted.hideNotice(original.id, ['acc_1'], 10);
    applySync({ boot: 'boot-1', sync, events: [join], timelines: [], identities: [], quoted: [] });
  } else {
    state.applyEvents([
      ...(source === 'purged' ? [{ t: 'conversation.removed' as const, id: destination.id }] : []),
      join, { t: 'sync', seq: 11 },
    ]);
    state.db.sync = sync;
  }
  const before = backfilled || source === 'missing' ? { removedQuotes: [original.id] } : source === 'hidden'
    ? { hiddenNoticeQuotes: { [original.id]: ['acc_1'] } } : { quoted: [original] };
  answer.resolve(Response.json({ messages: [pin], identities: [], hasMore: false, seq: 10, ...before }));
  await opening;
  await waitUntil(() => state.quoted.get(original.id)?.conversationId === original.conversationId
    && !state.quoted.needsNoticeRefresh(original.id, 'acc_1'));
  expect(state.quoted.noticeTarget(original.id)).toEqual(original);
  expect(requests).toMatchObject([{ key, seq: 10, quoteIds: [original.id] }]);
});

for (const mode of ['purged', 'hidden', 'first history', 'older history']) test('a pin and reply recover their shared target · ' + mode, async () => {
  const { timelineRequest } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const original = makeMsg('moved', 'destination', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: original.id });
  const key = 'c:cnv_1';
  const t = { key, messages: [pin, { ...head, replyToId: original.id }], loading: false, hasMore: false, fetchedAt: 1 };
  // An earlier open page references the same original through a different observer.
  const other = { ...pin, id: 'other-pin', conversationId: 'other', seenVia: ['two'] };
  state.timelines.set('c:other', { ...t, key: 'c:other', messages: [other] });
  state.timelines.set(key, t);
  state.quoted.apply(original.id, { ...original, conversationId: 'cnv_1' }, { seq: 8 });
  if (mode !== 'hidden') state.quoted.live(original.id, undefined, { seq: 9 });
  else state.quoted.hideNotice(original.id, ['acc_1'], 9);
  expect(timelineRequest(t, 10).noticeQuoteAccounts).toEqual({ [original.id]: [] });
  const requests: P.SyncTimelineRequest[] = [];
  hub!.syncHandler = (req) => {
    requests.push(...req.timelines!);
    return Response.json({ sync: { ...state.db.sync, seq: 11 }, events: [], timelines: [{ key: req.timelines![0]!.key, replace: false, messages: [] }], identities: [], quoted: [original] });
  };
  const room = makeConv('destination', 0, previewOf(original));
  if (mode === 'first history') state.db.conversations.set(room.id, makeConv(room.id));
  if (mode === 'older history') state.db.conversations.set(room.id, room);
  state.applyEvents([
    { t: 'conversation', conversation: room, ...(mode === 'older history' ? { backfilled: true as const } : {}) },
    { t: 'sync', seq: 11 },
  ]);
  await waitUntil(() => state.quoted.get(original.id)?.conversationId === room.id);
  expect(state.quoted.noticeTarget(original.id)).toEqual(original);
  expect(requests).toMatchObject([{ key, seq: 10, quoteIds: [original.id] }]);
});

test('a kept reply checks each external quote once, even when no reply changed', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:cnv_1';
  const q = makeMsg('external', 'cnv_1', 'peer', 'before', 1);
  const absent = { ...q, id: 'absent' };
  const messages = [q.id, q.id, 'row0', absent.id].map((replyToId, i) => makeMsg('row' + i, 'cnv_1', 'peer', 'reply', 10 + i, { replyToId }));
  const saved = { key, messages, quoted: [q, absent], identities: [], sync: { ...state.db.sync!, seq: 3 } };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const removed = { ...q, body: '', deleted: true };
  let asked: P.SyncTimelineRequest | undefined;
  let before: P.MessageView | undefined;
  hub!.syncHandler = (req) => {
    before = state.quoted.peek(absent.id);
    asked = req.timelines?.[0];
    return Response.json({ sync: state.db.sync, events: [], identities: [], timelines: [{ key, replace: false, messages: [] }], quoted: [removed], removedQuotes: [absent.id] });
  };
  await state.loadTimeline(key, false, { glance: true });
  expect(before).toEqual(absent);
  expect(asked).toMatchObject({ seq: 3, quoteIds: [q.id, absent.id] });
  expect(state.timelines.get(key)?.messages).toEqual(messages);
  expect(state.quoted.get(q.id)).toEqual(removed);
  expect(state.quoted.has(absent.id)).toBe(false);
});

for (const mode of ['single', 'batch', 'first page']) {
  test(`a delayed ${mode} reply cannot undo a newer live deletion of a quote in another room`, async () => {
    state.connect();
    const socket = await hub!.waitWs();
    await waitUntil(() => state.loaded.value && state.connected.value);
    const key = 'c:cnv_1';
    const q = makeMsg('external', 'other', 'peer', 'before', 1);
    const saved = { key, messages: [{ ...head, replyToId: q.id }], quoted: [q], identities: [], sync: { ...state.db.sync!, seq: 3 } };
    if (mode !== 'first page') pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
    const answer = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === (mode === 'first page' ? messagePath : '/api/sync') ? answer.promise : null;
    const pending = mode === 'batch' ? state.glanceBatch([key, 'c:two']) : state.loadTimeline(key, false, { glance: true });
    await hub!.waitReq((r) => mode === 'first page' ? r.path.startsWith(messagePath + '?') : r.path === (mode === 'batch' ? '/api/sync?ahead=1' : '/api/sync') && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
    state.timelines.set('c:other', { key: 'c:other', messages: [q], hasMore: false, loading: false });
    const removed = { ...q, body: '', deleted: true };
    socket.send(JSON.stringify([{ t: 'message', message: removed, identities: [] }, { t: 'sync', seq: 12 }]));
    await waitUntil(() => {
      state.timelineRev('c:other').value;
      return state.timelines.get('c:other')?.messages[0]?.deleted === true;
    });
    answer.resolve(Response.json(mode === 'first page' ? { messages: saved.messages, quoted: [q], identities: [], hasMore: false } : {
      sync: { ...state.db.sync, seq: 11 }, events: [], identities: [], quoted: [{ ...q, body: 'older edit' }],
      timelines: [{ key, replace: false, messages: [] }],
    }));
    await pending;
    expect(state.quoted.get(q.id)).toEqual(removed);
  });
}

test('a cold batch shares targets across timelines without redrawing unrelated timelines', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const target = { ...head, id: 'shared-target', conversationId: 'other' };
  const separate = { ...target, id: 'separate' };
  const reply = { ...head, replyToId: target.id };
  const second = { ...head, id: 'second', replyToId: separate.id };
  hub!.syncHandler = () => Response.json({
    sync: state.db.sync, events: [], identities: [], quoted: [separate],
    timelines: [
      { key: 'c:cnv_1', replace: true, messages: [reply, second] },
      { key: 'c:other', replace: true, messages: [target] },
    ],
  });
  flush();
  const other = state.timelineRev('c:unrelated');
  const before = other.value;
  await state.glanceBatch(['c:cnv_1', 'c:other']);
  flush();
  expect(other.value).toBe(before);
  expect(state.quoted.get(separate.id)).toEqual(separate);
  expect(state.quoted.get(target.id)).toEqual(target);
  expect(state.quoted.has(second.id)).toBe(false);
});

test('an unchanged reply recovers its target from a rejoined room in another timeline', async () => {
  const { timelineResume } = await import('../src/client/timelines.ts');
  const { applySync } = await import('../src/client/sync.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:reply';
  const reply = { ...head, conversationId: 'reply', id: 'reply', replyToId: head.id };
  state.timelines.set(key, { key, messages: [reply], fetchedAt: 1, hasMore: false, loading: false });
  state.timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [head], fetchedAt: 1, hasMore: false, loading: false });
  state.quoted.set(head.id, head);
  const fresh = { ...head, body: 'after rejoin' };
  const resume = timelineResume(state.db.sync!);
  applySync({
    sync: { ...state.db.sync!, seq: 12 }, boot: 'test', events: [removeRoom, rejoinRoom], identities: [], quoted: [],
    timelines: [{ key, replace: false, messages: [] }, { key: 'c:cnv_1', replace: true, messages: [fresh] }],
  }, resume);
  expect(state.quoted.get(head.id)).toEqual(fresh);
});

test('inbox targets cover new replies and can return after withdrawal, even with no cached copy', async () => {
  const { timelineResume } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:reply';
  const pos = state.db.sync!;
  const reply = { ...head, conversationId: 'reply', id: 'reply', replyToId: head.id };
  state.timelines.set(key, { key, messages: [], fetchedAt: 1, hasMore: false, loading: false });
  const base = { boot: 'test', identities: [], quoted: [], events: [], timelines: [] };
  timelineResume(pos).apply({ ...base, sync: pos, inbox: [head], timelines: [{ key, messages: [reply], replace: true }] });
  expect(state.quoted.get(head.id)).toEqual(head);
  timelineResume(pos).apply({ ...base, sync: { ...pos, seq: 11 }, removedQuotes: [head.id] });
  expect(state.quoted.has(head.id)).toBe(false);
  const back = { ...head, body: 'back' };
  timelineResume(pos).apply({ ...base, sync: { ...pos, seq: 12 }, inbox: [back] });
  expect(state.quoted.get(head.id)).toEqual(back);
  state.patchMessage(head.id, (m) => ({ ...m, body: 'local update' }));
  timelineResume(pos).apply({ ...base, sync: { ...pos, seq: 11 }, quoted: [head] });
  expect(state.quoted.get(head.id)?.body).toBe('local update');
});

for (const inline of [false, true]) {
  test(`a late page uses a live post-rejoin quote instead of its old target (inline=${inline})`, async () => {
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const answer = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === '/api/sync' ? answer.promise : null;
    const key = 'c:reply';
    const loading = state.glanceBatch([key, 'c:cnv_1']);
    await hub!.waitReq((r) => r.path === '/api/sync?ahead=1');
    const fresh = { ...head, body: 'new incarnation' };
    state.applyEvents([removeRoom, rejoinRoom, { t: 'sync', seq: 12 }]);
    state.applyEvents([messageEvent(fresh), { t: 'sync', seq: 13 }]);
    const reply = { ...head, conversationId: 'reply', id: 'reply', replyToId: head.id };
    answer.resolve(Response.json({
      sync: { ...state.db.sync, seq: 10 }, identities: [], events: [], quoted: inline ? [] : [head],
      timelines: [{ key, messages: [reply], replace: true }, { key: 'c:cnv_1', messages: inline ? [head] : [], replace: true }],
    }));
    await loading;
    expect(state.quoted.get(head.id)).toEqual(fresh);
  });
}

for (const purgeSeq of [13, 14]) test(`a held purge at ${purgeSeq} cannot erase a confirmed quote from the side request`, async () => {
  const { timelineResume } = await import('../src/client/timelines.ts');
  const { applySync } = await import('../src/client/sync.ts');
  state.applyBootstrap(makeBootstrap(10));
  const key = 'c:reply';
  const reply = makeMsg('reply', 'reply', 'peer', 'reply', 3000, { replyToId: head.id });
  state.timelines.set(key, { key, messages: [reply], fetchedAt: 1, hasMore: false, loading: false });
  state.quoted.set(head.id, head);
  const resume = timelineResume(state.db.sync!);
  const base = { boot: 'test', events: [], identities: [], quoted: [], timelines: [] };
  const fresh = { ...head, body: 'after rejoin' };
  resume.batches.push({
    ...base, sync: { ...state.db.sync!, seq: 14 }, quoted: [fresh], timelines: [{ key, replace: false, messages: [] }],
  });
  applySync({ ...base, sync: { ...state.db.sync!, seq: 12 } }, resume);
  expect(state.quoted.peek(head.id)).toEqual(fresh);
  state.applyEvents([removeRoom, rejoinRoom, { t: 'sync', seq: purgeSeq }]);
  expect(state.quoted.peek(head.id)).toEqual(fresh);
  state.applyEvents([messageEvent(fresh), { t: 'sync', seq: 14 }]);
  expect(state.quoted.peek(head.id)).toEqual(fresh);
});

test('a kept reply follows a live purge and rejoin while its empty delta is in flight', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:reply';
  const reply = makeMsg('reply', 'reply', 'peer', 'reply', 3000, { replyToId: head.id });
  const saved = { key, messages: [reply], quoted: [head], identities: [], sync: { ...state.db.sync!, seq: 3 } };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const answer = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? answer.promise : null;
  const loading = state.loadTimeline(key, false, { glance: true });
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.quoteIds?.includes(head.id) === true);
  expect(state.quoted.peek(head.id)).toEqual(head);
  state.applyEvents([removeRoom, rejoinRoom, { t: 'sync', seq: 12 }]);
  expect(state.quoted.has(head.id)).toBe(false);
  const fresh = { ...head, body: 'after rejoin' };
  state.applyEvents([messageEvent(fresh), { t: 'sync', seq: 13 }]);
  answer.resolve(Response.json({
    sync: { ...state.db.sync, seq: 10 }, identities: [], events: [], quoted: [], timelines: [{ key, replace: false, messages: [] }],
  }));
  await loading;
  expect(state.quoted.peek(head.id)).toEqual(fresh);
  const again = { ...head, body: 'returned in the same frame' };
  state.applyEvents([removeRoom, rejoinRoom, messageEvent(again), { t: 'sync', seq: 14 }]);
  expect(state.quoted.peek(head.id)).toEqual(again);
});

for (const missing of [false, true]) {
  test(`a single kept glance redraws other pages only when withdrawing a shared quote (missing=${missing})`, async () => {
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const key = 'c:cnv_1';
    const target = makeMsg('target', 'other', 'peer', 'earlier', 1);
    const reply = makeMsg('reply', 'cnv_1', 'peer', 'reply', 3000, { replyToId: target.id });
    const saved = { key, messages: [head], identities: [], quoted: [], sync: { ...state.db.sync!, seq: 3 } };
    pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
    if (missing) {
      state.quoted.set(target.id, target);
      state.timelines.set('c:held', { key: 'c:held', messages: [{ ...reply, id: 'held', conversationId: 'held' }], hasMore: false, loading: false });
    }
    hub!.syncHandler = () => Response.json({
      sync: state.db.sync, events: [], identities: [], quoted: missing ? [] : [target], removedQuotes: missing ? [target.id] : [],
      timelines: [{ key, replace: false, messages: [reply] }],
    });
    flush();
    const other = state.timelineRev('c:held');
    const before = other.value;
    await state.loadTimeline(key, false, { glance: true });
    flush();
    expect(state.timelines.get(key)?.messages).toEqual([head, reply]);
    expect(state.quoted.peek(target.id)).toEqual(missing ? undefined : target);
    expect(other.value > before).toBe(missing);
  });
}

for (const order of ['older first', 'newer first', 'older refused', 'same position refused']) {
  test(`a newer saved deletion wins for shared quotes before sync and after saving again (${order})`, async () => {
    const { persistNow, cachedTimelineAsync } = await import('../src/snapshot.ts');
    const boot = makeBootstrap(12);
    boot.conversations.push(makeConv('other'));
    hub!.bootstrapHandler = () => Response.json(boot);
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const target = makeMsg('target', 'source', 'peer', 'before deletion', 1);
    const deleted = { ...target, body: '', deleted: true };
    const older = 'c:cnv_1';
    const newer = 'c:other';
    const records = [older, newer].map((key) => {
      const msg = makeMsg('reply-' + key, key.slice(2), 'peer', 'reply', 2, { replyToId: target.id });
      const stale = key === older && order !== 'same position refused';
      const sync = { ...state.db.sync!, seq: stale ? 3 : 10 };
      const text = JSON.stringify({ key, messages: [msg], identities: [], quoted: [stale ? target : deleted], sync });
      return { schema: pages.schema, key, text };
    });
    const { openAppDb, PAGES_STORE } = await import('../src/idb.ts');
    const db = await openAppDb();
    const tx = db.transaction(PAGES_STORE, 'readwrite');
    const store = tx.objectStore(PAGES_STORE);
    for (const record of records) store.put(record, record.key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const answer = Promise.withResolvers<Response>();
    const delta = { key: newer, replace: false, messages: [] };
    const base = { sync: state.db.sync, events: [], identities: [], quoted: [] };
    hub!.routeHandler = (_, path, body) => {
      if (path === messagePath) return headPage();
      if (path !== '/api/sync') return null;
      const req = body as P.SyncRequest;
      return req.timelines?.length === 1 && req.timelines[0]?.key === newer
        ? Response.json({ ...base, timelines: [delta] }) : answer.promise;
    };
    const single = order.endsWith('refused');
    const keys = order === 'newer first' ? [newer, older] : [older, newer];
    const loading = single ? state.loadTimeline(older, false, { glance: true }) : state.glanceBatch(keys);
    await hub!.waitReq((r) => r.path === (single ? '/api/sync' : '/api/sync?ahead=1') && (r.body as P.SyncRequest).timelines?.[0]?.key === keys[0]);
    if (single) {
      expect(state.quoted.peek(target.id)).toEqual(order === 'older refused' ? target : deleted);
      await state.loadTimeline(newer, false, { glance: true });
    }
    const beforeAnswer = state.quoted.peek(target.id);
    answer.resolve(single ? journalGap() : Response.json({ ...base, timelines: [{ key: older, replace: true, messages: [head] }, delta] }));
    await loading;
    const afterAnswer = state.quoted.peek(target.id);
    await persistNow();
    pages.clear();
    await resetSnapshotForTest();
    expect((await cachedTimelineAsync(newer))?.quoted).toEqual([deleted]);
    expect(beforeAnswer).toEqual(deleted);
    expect(afterAnswer).toEqual(deleted);
  });
}

test('saved pages only upgrade older quotes in a separately saved inbox preview', async () => {
  const { buildRest, restore } = await import('../src/snapshot.ts');
  const { showKept } = await import('../src/client/quotes.ts');
  const { createClientStore } = await import('../src/client/store.ts');
  const { quoted } = createClientStore();
  const older = { ...head, id: 'older' };
  const newer = { ...head, id: 'newer', deleted: true, body: '' };
  quoted.apply(older.id, older, { seq: 4 });
  quoted.apply(newer.id, newer, { seq: 12 });
  const inbox = [older, newer].map((q) => ({ ...head, id: 'reply-' + q.id, replyToId: q.id }));
  const rest = buildRest({ inbox, identities: new Map(), quoted });
  const snapshot = { schema: pages.schema, savedAt: 1, restAt: 2, bootstrap: JSON.stringify(makeBootstrap(3)), rest };
  expect(restore(snapshot, state.applyBootstrap, () => {})).toBe(true);
  const updated = { ...older, body: 'newer copy' };
  const page = { key: 'c:cnv_1', messages: inbox, identities: [], sync: { ...state.db.sync!, seq: 10 } };
  const withdraw = showKept({ ...page, quoted: [updated, { ...head, id: newer.id }] });
  expect(state.quoted.peek(older.id)).toEqual(updated);
  withdraw();
  expect(state.quoted.peek(older.id)).toEqual(updated);
  expect(state.quoted.sequence(older.id)).toBe(10);
  expect(state.quoted.peek(newer.id)).toEqual(newer);
});

test('a saved quote cannot displace an equal live edit, a withdrawal or an unpositioned copy', async () => {
  const { showKept } = await import('../src/client/quotes.ts');
  state.applyBootstrap(makeBootstrap(10));
  const live = { ...head, body: 'live' };
  const local = { ...head, id: 'local', body: 'local' };
  state.quoted.apply(live.id, live, state.db.sync!);
  state.quoted.set(local.id, local);
  const page = { key: 'c:reply', messages: [], identities: [], quoted: [head, { ...head, id: local.id }], sync: state.db.sync! };
  showKept(page);
  expect(state.quoted.peek(live.id)).toBe(live);
  expect(state.quoted.peek(local.id)).toBe(local);
  state.quoted.apply(live.id, undefined, state.db.sync!);
  showKept(page);
  expect(state.quoted.has(live.id)).toBe(false);
});

test('an absent target reported for a new reply stays absent when an older page opens', async () => {
  const { showKept } = await import('../src/client/quotes.ts');
  const { timelineResume } = await import('../src/client/timelines.ts');
  state.applyBootstrap(makeBootstrap(10));
  const reply = { ...head, id: 'reply', replyToId: head.id };
  const sync = state.db.sync!;
  timelineResume(sync).apply({ sync, boot: 'test', events: [], identities: [], inbox: [reply], timelines: [], quoted: [], removedQuotes: [head.id] });
  showKept({ key: 'c:cnv_1', messages: [reply], identities: [], quoted: [head], sync: { ...sync, seq: 3 } });
  expect(state.quoted.has(head.id)).toBe(false);
});

for (const firstSeq of [3, 10, 12]) {
  test(`only refusing every page supplying a shared quote withdraws it (first at ${firstSeq})`, async () => {
    const { showKept } = await import('../src/client/quotes.ts');
    state.applyBootstrap(makeBootstrap(12));
    const supply = (key: string, seq: number) => showKept({
      key, messages: [], identities: [], quoted: [{ ...head }], sync: { ...state.db.sync!, seq },
    });
    const first = supply('c:first', firstSeq);
    const second = supply('c:second', 10);
    second();
    second(); // The same page can fall back again after the socket opens.
    expect(state.quoted.peek(head.id)).toEqual(head);
    first();
    expect(state.quoted.has(head.id)).toBe(false);
  });
}

for (const source of ['quote', 'row', 'missing', 'later sync']) {
  test(`a fresh page orders a shared target against previews ahead of the bootstrap (${source})`, async () => {
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    expect(state.db.sync?.seq).toBe(10);
    const q = { ...head, id: 'target' };
    state.quoted.apply(q.id, q, { seq: 15 });
    const removed = { ...q, body: '', deleted: true };
    const reply = { ...head, replyToId: q.id };
    const answer = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, path) => path === messagePath ? answer.promise : null;
    const loading = state.loadTimeline('c:cnv_1', false, { glance: true });
    await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
    const later = { ...q, body: 'after rejoining' };
    if (source === 'later sync') state.quoted.apply(q.id, later, { seq: 20 });
    const contents = source === 'row' ? { messages: [removed, reply] }
      : source === 'missing' ? { messages: [reply], removedQuotes: [q.id] }
      : { messages: [reply], quoted: [removed] };
    answer.resolve(Response.json({ ...contents, identities: [], hasMore: false, seq: 18 }));
    await loading;
    expect(state.quoted.peek(q.id)).toEqual(source === 'later sync' ? later : source === 'missing' ? undefined : removed);
    expect(state.quoted.sequence(q.id)).toBe(source === 'later sync' ? 20 : 18);
    expect(state.db.sync?.seq).toBe(10);
  });
}

test('refusing a saved upgrade preserves an earlier withdrawal against stale pages', async () => {
  const { showKept } = await import('../src/client/quotes.ts');
  state.applyBootstrap(makeBootstrap(12));
  state.quoted.apply(head.id, undefined, { seq: 8 });
  const saved = { key: 'c:reply', messages: [], identities: [], quoted: [head], sync: state.db.sync! };
  const withdraw = showKept(saved);
  expect(state.quoted.peek(head.id)).toBe(head);
  // A page from before the withdrawal cannot keep the provisional copy alive.
  showKept({ ...saved, sync: { ...saved.sync, seq: 6 } });
  withdraw();
  showKept({ ...saved, sync: { ...saved.sync, seq: 8 } });
  expect(state.quoted.has(head.id)).toBe(false);
  expect(state.quoted.sequence(head.id)).toBe(8);
});

for (const mode of ['open', 'prefetch', 'reconnect']) {
  test(`a replacement releases only discarded saved quotes during ${mode}`, async () => {
    const { timelineResume } = await import('../src/client/timelines.ts');
    const { showKept } = await import('../src/client/quotes.ts');
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const key = 'c:cnv_1';
    const discarded = { ...head, id: 'discarded', conversationId: 'source' };
    const target = { ...discarded, id: 'retained' };
    const reply = { ...head, replyToId: target.id };
    const messages = [{ ...reply, id: 'old', ts: 1, replyToId: discarded.id }, reply];
    const sync = { ...state.db.sync!, seq: 6 };
    const saved = { key, messages, identities: [], quoted: [discarded, target], sync };
    state.quoted.apply(discarded.id, undefined, { seq: 4 });
    const deleted = { ...target, body: '', deleted: true };
    const answer = {
      boot: 'test', sync: state.db.sync!, events: [], identities: [], quoted: [deleted],
      timelines: [{ key, replace: true, messages: [reply] }],
    };
    if (mode === 'reconnect') {
      state.timelines.set(key, { key, messages, from: sync, hasMore: true, loading: false, withdrawQuotes: showKept(saved) });
      expect(state.quoted.peek(discarded.id)).toEqual(discarded);
      timelineResume(state.db.sync!).apply(answer);
    } else {
      pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
      const pending = Promise.withResolvers<Response>();
      hub!.routeHandler = (_, path) => path === '/api/sync' ? pending.promise : null;
      const loading = mode === 'open' ? state.loadTimeline(key) : state.glanceBatch([key, 'c:other']);
      await hub!.waitReq((r) => r.path.startsWith('/api/sync') && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
      const before = state.quoted.peek(discarded.id);
      pending.resolve(Response.json(answer));
      await loading;
      expect(before).toEqual(discarded);
    }
    expect(state.timelines.get(key)?.messages).toEqual([reply]);
    expect(state.quoted.peek(target.id)).toEqual(deleted);
    expect(state.quoted.peek(discarded.id)).toBeUndefined();
    expect(state.quoted.sequence(discarded.id)).toBe(4);
  });
}

for (const mode of ['purge', 'evict', 'jump', 'latest']) {
  test(`discarding an unconfirmed page releases its share of a saved quote on ${mode}`, async () => {
    const { showKept } = await import('../src/client/quotes.ts');
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const key = 'c:cnv_1';
    const target = { ...head, id: 'target', conversationId: 'source' };
    const messages = [{ ...head, id: 'reply', replyToId: target.id }];
    const saved = { key, messages, identities: [], quoted: [target], sync: state.db.sync! };
    state.timelines.set(key, { key, messages, hasMore: true, loading: false, glance: true, from: saved.sync, withdrawQuotes: showKept(saved) });
    const releaseOther = showKept({ ...saved, key: 'c:other' });
    hub!.routeHandler = (_, path) => path === messagePath || path === '/api/messages/head/context' ? headPage() : null;
    if (mode === 'purge') state.applyEvents([removeRoom]);
    if (mode === 'evict') expect(state.dropGlanceTimeline(key)).toBe(true);
    if (mode === 'jump') await state.jumpTo('cnv_1', head.id);
    if (mode === 'latest') await state.toLatest(key);
    expect(state.quoted.peek(target.id)).toEqual(target);
    releaseOther();
    expect(state.quoted.has(target.id)).toBe(false);
  });
}

test('a mixed page checks older saved notices even without an original message', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mail'] } as P.MailChatView);
  const key = 'p:per_alice';
  const timer = makeMsg('timer', 'cnv_1', 'peer', 'Timer changed', 2, { kind: 'system', seenVia: ['acc_1'] });
  const saved = { key, messages: [timer], identities: [], sync: { ...state.db.sync!, seq: 3 } };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const removed = { ...timer, deleted: true, body: '' };
  hub!.syncHandler = () => Response.json({ sync: state.db.sync, events: [], timelines: [{ key, replace: false, messages: [removed] }], identities: [] });
  const mail = makeMsg('mail', 'mail', 'peer', 'New mail', 100, { network: 'email' });
  hub!.routeHandler = (_, p) => p === '/api/chats/person:per_alice/messages'
    ? Response.json({ messages: [mail], identities: [], hasMore: true, seq: 10 }) : null;
  await state.loadTimeline(key, false, { glance: true });
  expect(state.timelines.get(key)?.messages).toEqual([removed, mail]);
});

for (const cursor of ['valid', 'refused', 'absent']) test('a mixed page checks older saved pins before keeping them · ' + cursor, async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const id = 'email:account:peer';
  state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mail'] } as P.MailChatView);
  const key = 'p:per_alice';
  const old = makeMsg('old', 'cnv_1', 'peer', 'Original', 1, { seenVia: ['acc_1'] });
  const pin = makeMsg('pin', 'cnv_1', 'peer', 'Pinned', 2, { kind: 'system', seenVia: ['acc_1'], replyToId: old.id });
  const sync = cursor === 'absent' ? undefined : { ...state.db.sync!, seq: 3 };
  const saved = { key, messages: [pin], identities: [], quoted: [old], sync };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const requests: P.SyncTimelineRequest[] = [];
  hub!.syncHandler = req => {
    requests.push(...req.timelines!);
    return Response.json(cursor === 'refused' ? { full: true } : {
      sync: state.db.sync, events: [], timelines: [{ key, replace: false, messages: [] }], identities: [], removedQuotes: [old.id],
    });
  };
  const mail = makeMsg('mail', 'mail', 'peer', 'New mail', 100, { network: 'email' });
  hub!.routeHandler = (_, p) => p === '/api/chats/person:per_alice/messages'
    ? Response.json({ messages: [mail], identities: [], hasMore: true, seq: 10 }) : null;
  await state.loadTimeline(key, false, { glance: true });
  expect(requests).toMatchObject(cursor === 'absent' ? [] : [{ key, seq: 3, noticeQuoteAccounts: { old: ['acc_1'] } }]);
  expect(state.timelines.get(key)?.messages).toEqual(cursor === 'valid' ? [pin, mail] : [mail]);
  expect(state.quoted.noticeTarget(old.id)).toBeUndefined();
  expect(state.timelines.get(key)?.from).toBeUndefined();
});

for (const mode of ['mixed', 'legacy', 'refresh', 'stream purge']) {
  test(`a fresh page releases quotes of discarded saved replies and keeps older ones (${mode})`, async () => {
    const { reload } = await import('../src/client/timelines.ts');
    const { showKept } = await import('../src/client/quotes.ts');
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const mixed = mode === 'mixed' || mode === 'refresh';
    const key = mixed ? 'p:per_alice' : mode === 'stream purge' ? 'k:channel' : 'c:cnv_1';
    if (mixed) {
      const id = 'email:account:peer';
      state.db.mail.chats.set(id, { id, personId: 'per_alice', threadIds: ['mail'] } as P.MailChatView);
    }
    const dropped = { ...head, id: 'dropped', conversationId: 'elsewhere' };
    const kept = { ...dropped, id: 'kept' };
    const older = { ...head, id: 'older', ts: 1, replyToId: kept.id };
    const old = { ...head, replyToId: dropped.id };
    const messages = [older, old];
    const sync = mode === 'legacy' ? undefined : { ...state.db.sync!, seq: 6 };
    const saved = { key, messages, identities: [], quoted: [kept, dropped], sync };
    const path = mixed ? '/api/chats/person:per_alice/messages'
      : mode === 'stream purge' ? '/api/conversations/channel/stream' : messagePath;
    const answer = Promise.withResolvers<Response>();
    hub!.routeHandler = (_, p) => p === path ? answer.promise : null;
    if (mode === 'refresh') {
      state.timelines.set(key, { key, messages, from: sync, hasMore: true, loading: false, glance: true, withdrawQuotes: showKept(saved) });
    } else pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
    const load = mode === 'refresh' ? reload(key) : state.loadTimeline(key, false, { glance: true });
    if (mode === 'stream purge') state.applyEvents([removeRoom]);
    await hub!.waitReq((r) => r.path.startsWith(path + '?'));
    const before = state.quoted.peek(dropped.id);
    const sibling = showKept({ ...saved, key: 'c:other', quoted: [dropped] });
    const row = mode === 'stream purge' ? { ...head, conversationId: 'channel' } : head;
    answer.resolve(Response.json({ messages: [row], identities: [], hasMore: true, seq: 10 }));
    await load;
    expect(before).toEqual(dropped);
    expect(state.quoted.peek(dropped.id)).toEqual(dropped);
    sibling();
    expect(state.quoted.has(dropped.id)).toBe(false);
    expect(state.quoted.peek(kept.id)).toEqual(mode === 'stream purge' ? undefined : kept);
    expect(state.timelines.get(key)?.messages).toEqual(mode === 'stream purge' ? [row] : [older, row]);
    expect(state.timelines.get(key)?.from).toBeUndefined();
  });
}

test('a failed same-epoch reload leaves the saved cursor and quote available until eviction', async () => {
  const { reload } = await import('../src/client/timelines.ts');
  const { showKept } = await import('../src/client/quotes.ts');
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:cnv_1';
  const target = { ...head, id: 'target', conversationId: 'source' };
  const messages = [{ ...head, replyToId: target.id }];
  const sync = { ...state.db.sync!, seq: 6 };
  const saved = { key, messages, identities: [], quoted: [target], sync };
  state.timelines.set(key, { key, messages, hasMore: true, loading: false, glance: true, from: sync, withdrawQuotes: showKept(saved) });
  hub!.syncHandler = () => Response.json({ sync: state.db.sync, events: [], timelines: [], identities: [], quoted: [] });
  await reload(key);
  expect(state.timelines.get(key)?.from).toEqual(sync);
  expect(state.timelines.get(key)?.messages).toEqual(messages);
  expect(state.quoted.peek(target.id)).toEqual(target);
  expect(state.dropGlanceTimeline(key)).toBe(true);
  expect(state.quoted.has(target.id)).toBe(false);
});

test('a refresh rechecks the saved cursor and an earlier refusal cannot withdraw the confirmed quote', async () => {
  const { reload } = await import('../src/client/timelines.ts');
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:cnv_1';
  const target = { ...head, id: 'source', conversationId: 'other' };
  const reply = { ...head, replyToId: target.id };
  const sync = { ...state.db.sync!, seq: 5 };
  const saved = { key, messages: [reply], identities: [], quoted: [target], sync };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const pending = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === '/api/sync' ? pending.promise : null;
  const opening = state.loadTimeline(key, false, { glance: true });
  await hub!.waitReq((r) => r.path === '/api/sync' && (r.body as P.SyncRequest).timelines?.[0]?.key === key);
  hub!.routeHandler = null;
  let checked: P.SyncTimelineRequest | undefined;
  hub!.syncHandler = (req) => {
    checked = req.timelines?.[0];
    return Response.json({ sync: state.db.sync, events: [], identities: [], quoted: [], timelines: [{ key, replace: false, messages: [] }] });
  };
  await reload(key);
  pending.resolve(journalGap());
  await opening;
  expect(checked).toMatchObject({ key, seq: sync.seq, quoteIds: [target.id] });
  expect(state.timelines.get(key)?.from).toBeUndefined();
  expect(state.quoted.peek(target.id)).toEqual(target);
});

for (const outcome of ['failed', 'superseded']) {
  test(`a ${outcome} fallback keeps a saved reply and its unchanged quote together`, async () => {
    const { catchUp, reload } = await import('../src/client/timelines.ts');
    state.connect();
    await waitUntil(() => state.connected.value && state.loaded.value);
    const key = 'c:cnv_1';
    const target = { ...head, id: 'target', conversationId: 'source' };
    const reply = { ...head, replyToId: target.id };
    const sync = { ...state.db.sync!, seq: 3 };
    const saved = { key, messages: [reply], identities: [], quoted: [target], sync };
    pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
    const fallback = Promise.withResolvers<Response>();
    hub!.syncHandler = () => new Response('unavailable', { status: 503 });
    hub!.routeHandler = (_, path) => path === messagePath ? fallback.promise : null;
    const opening = state.loadTimeline(key, false, { glance: true });
    await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
    const during = state.quoted.peek(target.id);
    let checked: P.SyncTimelineRequest | undefined;
    hub!.syncHandler = (req) => {
      checked = req.timelines?.[0];
      return Response.json({ sync: state.db.sync, events: [], timelines: [{ key, replace: false, messages: [] }], identities: [], quoted: [] });
    };
    if (outcome === 'superseded') await reload(key);
    fallback.resolve(outcome === 'failed' ? new Response('unavailable', { status: 503 }) : headPage());
    await opening;
    if (outcome === 'failed') {
      expect(state.timelines.get(key)?.from).toEqual(sync);
      await catchUp(key);
    }
    expect(checked).toMatchObject({ key, seq: sync.seq, quoteIds: [target.id] });
    expect(state.timelines.get(key)?.from).toBeUndefined();
    expect(state.timelines.get(key)?.messages).toEqual([reply]);
    expect(state.quoted.peek(target.id)).toEqual(target);
    expect(during).toEqual(target);
  });
}

test('a temporary push cannot retain a quote after its saved reply leaves the page', async () => {
  state.connect();
  await waitUntil(() => state.connected.value && state.loaded.value);
  const key = 'c:cnv_1';
  const target = { ...head, id: 'target', conversationId: 'source' };
  const reply = { ...head, replyToId: target.id };
  const saved = { key, messages: [reply], identities: [], quoted: [target] };
  pages.adopt([{ schema: pages.schema, key, text: JSON.stringify(saved) }]);
  const ts = state.db.conversations.get('cnv_1')!.lastMessageAt! + 1;
  const message = { ...reply, id: 'temporary', ts };
  reopenArrived();
  addArrived([{ key: 'm:temporary', kind: 'message', conv: 'cnv_1', at: Date.now(), arrived: { message, lastMessage: null, lastMessageAt: ts, vantages: [] } }]);
  const page = Promise.withResolvers<Response>();
  hub!.routeHandler = (_, path) => path === messagePath ? page.promise : null;
  const opening = state.loadTimeline(key, false, { glance: true });
  await hub!.waitReq((r) => r.path.startsWith(messagePath + '?'));
  dropArrived();
  const pending = state.timelines.get(key)!.messages.some(isArrivedCopy);
  page.resolve(headPage());
  await opening;
  expect(pending).toBe(true);
  expect(state.timelines.get(key)?.messages).toEqual([head]);
  expect(state.quoted.has(target.id)).toBe(false);
});
