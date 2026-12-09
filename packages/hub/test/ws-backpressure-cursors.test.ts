/**
 * WebSocket backpressure, proxy queue caps, ReadableStream cursor cleanup, and MediaArchiver keyset pagination:
 * - WS broadcast fanout isolates throwing clients and drops slow consumers exceeding `wsMaxBufferedBytes`
 *   without disrupting healthy clients;
 * - LiveView and Voice pre-open proxy queues enforce message and byte caps and close overflowing sockets with 1008;
 * - Cancelling `/api/activity/export` and `/api/activity/examples` `ReadableStream`s closes underlying SQLite cursors;
 * - `MediaArchiver.refreshExpired()` and `retry()` paginate via keyset `rowid` instead of holding `.iterate()` across `await`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { ActivityStore } from '../src/activity.ts';
import { Calls, VOICE_QUEUE_MAX_BYTES, VOICE_QUEUE_MAX_MSGS, type VoiceSocketData } from '../src/calls.ts';
import { MediaArchiver } from '../src/mediaarchive.ts';
import { mediaSigner } from '../src/mediasign.ts';
import { HubServer, LIVEVIEW_QUEUE_MAX_BYTES, LIVEVIEW_QUEUE_MAX_MSGS } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Supervisor } from '../src/supervisor.ts';
import { Triage } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {}
  }
});

function startHub(store: Store, dir: string, activity?: ActivityStore) {
  const sup = new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  const server = new HubServer(store, sup, new Triage(store, activity), {
    port: 0,
    hostname: '127.0.0.1',
    webDist,
    dataDir: dir,
    secret: 'test-secret',
    open: true,
    ...(activity ? { activity } : {}),
  });
  const port = server.start().port;
  cleanups.push(() => {
    server.stop();
    try {
      store.db.close();
    } catch {}
  });
  return { server, sup, port, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}` };
}

describe('WebSocket broadcast backpressure and error isolation', () => {
  test('drops slow and throwing clients without interrupting healthy clients', async () => {
    const dir = memTempDir('dither-ws-bp-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(':memory:', mediaSigner('s'));
    const { server, wsBase } = startHub(store, dir);
    server.wsMaxBufferedBytes = 1024;

    // Connect a real healthy client over WebSocket.
    const received: string[] = [];
    const ws = new WebSocket(`${wsBase}/api/live`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('ws failed to open'));
    });

    // Inject two synthetic client sockets into server.clients: one exceeding backpressure, one throwing on send.
    const clients = (server as unknown as { clients: Set<ServerWebSocket<any>> }).clients;
    const closed: { who: string; code: number; reason: string }[] = [];
    const slowClient = {
      data: { kind: 'client' },
      getBufferedAmount: () => 2048,
      send: () => {
        throw new Error('should not send to slow client');
      },
      close: (code: number, reason: string) => closed.push({ who: 'slow', code, reason }),
    } as unknown as ServerWebSocket<any>;
    const brokenClient = {
      data: { kind: 'client' },
      getBufferedAmount: () => 0,
      send: () => {
        throw new Error('EPIPE');
      },
      close: (code: number, reason: string) => closed.push({ who: 'broken', code, reason }),
    } as unknown as ServerWebSocket<any>;
    clients.add(slowClient);
    clients.add(brokenClient);

    const gotFrame = new Promise<string>((resolve) => {
      ws.onmessage = (e) => {
        const s = String(e.data);
        received.push(s);
        resolve(s);
      };
    });

    server.broadcast([{ t: 'webBuild' }]);
    const frame = await gotFrame;
    expect(JSON.parse(frame)).toEqual([{ t: 'webBuild' }]);
    expect(clients.has(slowClient)).toBe(false);
    expect(clients.has(brokenClient)).toBe(false);
    expect(closed).toContainEqual({ who: 'slow', code: 1008, reason: 'slow consumer' });
    expect(closed).toContainEqual({ who: 'broken', code: 1011, reason: 'send failed' });
    expect(received.length).toBe(1);
  });

  test('drops clients when send() returns 0 and prefers terminate() over close()', () => {
    const dir = memTempDir('dither-ws-terminate-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(':memory:', mediaSigner('s'));
    const { server } = startHub(store, dir);
    server.wsMaxBufferedBytes = 1024;

    const clients = (server as unknown as { clients: Set<ServerWebSocket<any>> }).clients;
    const events: string[] = [];
    // 1. Socket with terminate() whose send() returns 0 (Bun dropped the frame).
    const droppedWithTerminate = {
      data: { kind: 'client' },
      getBufferedAmount: () => 0,
      send: () => 0,
      terminate: () => events.push('dropped:terminate'),
      close: () => events.push('dropped:close'),
    } as unknown as ServerWebSocket<any>;
    // 2. Slow socket with terminate() exceeding wsMaxBufferedBytes.
    const slowWithTerminate = {
      data: { kind: 'client' },
      getBufferedAmount: () => 4096,
      send: () => 10,
      terminate: () => events.push('slow:terminate'),
      close: () => events.push('slow:close'),
    } as unknown as ServerWebSocket<any>;
    // 3. Socket without terminate() whose send() returns 0 -> falls back to close(1008, 'send dropped').
    const droppedFallbackClose = {
      data: { kind: 'client' },
      getBufferedAmount: () => 0,
      send: () => 0,
      close: (code: number, reason: string) => events.push(`fallback:close:${code}:${reason}`),
    } as unknown as ServerWebSocket<any>;
    // 4. Healthy socket returning > 0 stays connected; backpressure-queued (-1) under limit also stays connected.
    const healthy = {
      data: { kind: 'client' },
      getBufferedAmount: () => 0,
      send: () => 42,
      terminate: () => events.push('healthy:terminate'),
    } as unknown as ServerWebSocket<any>;
    const queuedUnderCap = {
      data: { kind: 'client' },
      getBufferedAmount: () => 512,
      send: () => -1,
      terminate: () => events.push('queued:terminate'),
    } as unknown as ServerWebSocket<any>;

    clients.add(droppedWithTerminate);
    clients.add(slowWithTerminate);
    clients.add(droppedFallbackClose);
    clients.add(healthy);
    clients.add(queuedUnderCap);

    server.broadcast([{ t: 'webBuild' }]);

    expect(clients.has(droppedWithTerminate)).toBe(false);
    expect(clients.has(slowWithTerminate)).toBe(false);
    expect(clients.has(droppedFallbackClose)).toBe(false);
    expect(clients.has(healthy)).toBe(true);
    expect(clients.has(queuedUnderCap)).toBe(true);
    expect(events).toEqual(['dropped:terminate', 'slow:terminate', 'fallback:close:1008:send dropped']);
  });
});

describe('Pre-open proxy queue caps', () => {
  test('LiveView proxy closes socket with 1008 when pre-open queue exceeds message or byte cap', async () => {
    const dir = memTempDir('dither-lv-cap-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(':memory:', mediaSigner('s'));
    // A local TCP server that accepts connections and deliberately never finishes the WebSocket handshake.
    const stallingSockets: any[] = [];
    const stall = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(s) {
          stallingSockets.push(s);
        },
        data() {},
      },
    });
    cleanups.push(() => {
      for (const s of stallingSockets) {
        try {
          s.end();
        } catch {}
      }
      stall.stop(true);
    });

    const { sup, wsBase } = startHub(store, dir);
    sup.liveViewUrl = () => `ws://127.0.0.1:${stall.port}/live`;

    // 1. Exceed message count cap (LIVEVIEW_QUEUE_MAX_MSGS).
    const ws1 = new WebSocket(`${wsBase}/api/liveview/acc_lv1`, ['binary']);
    cleanups.push(() => ws1.close());
    const close1 = new Promise<{ code: number; reason: string }>((resolve) => {
      ws1.onclose = (e) => resolve({ code: e.code, reason: e.reason });
    });
    await new Promise<void>((resolve) => {
      ws1.onopen = () => resolve();
    });
    const tiny = new Uint8Array([1, 2, 3, 4]);
    for (let i = 0; i <= LIVEVIEW_QUEUE_MAX_MSGS; i++) ws1.send(tiny);
    const r1 = await close1;
    expect(r1.code).toBe(1008);
    expect(r1.reason).toBe('proxy queue full');

    // 2. Exceed byte cap (LIVEVIEW_QUEUE_MAX_BYTES) with just a few large frames.
    const ws2 = new WebSocket(`${wsBase}/api/liveview/acc_lv2`, ['binary']);
    cleanups.push(() => ws2.close());
    const close2 = new Promise<{ code: number; reason: string }>((resolve) => {
      ws2.onclose = (e) => resolve({ code: e.code, reason: e.reason });
    });
    await new Promise<void>((resolve) => {
      ws2.onopen = () => resolve();
    });
    const chunk = new Uint8Array(Math.floor(LIVEVIEW_QUEUE_MAX_BYTES / 2) + 1024);
    ws2.send(chunk);
    ws2.send(chunk);
    const r2 = await close2;
    expect(r2.code).toBe(1008);
    expect(r2.reason).toBe('proxy queue full');
  });

  test('Voice proxy closes socket with 1008 when pre-open queue exceeds message or byte cap', () => {
    const dir = memTempDir('dither-voice-cap-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(':memory:', mediaSigner('s'));
    cleanups.push(() => store.db.close());
    const sup = new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });
    const calls = new Calls(store, sup, { pickAccount: () => 'acc_1' });

    // Register a synthetic live call in `calls.live` so voiceMessage accepts messages for it.
    const live = (calls as unknown as { live: Map<string, any> }).live;
    const callVoice = new Set<ServerWebSocket<VoiceSocketData>>();
    live.set('call-1', { id: 'call-1', accountId: 'acc_1', network: 'discord', conversation: 'c1', mode: 'direct', bytes: { up: 0, down: 0 }, voice: callVoice });

    // 1. Message-count cap.
    const closed1: { code?: number; reason?: string } = {};
    const ws1 = {
      data: { kind: 'voice', call: 'call-1', upstreamUrl: 'wss://v.discord.media/?v=8', queue: [], queuedBytes: 0, upstream: { readyState: WebSocket.CONNECTING, close: () => {} } as any },
      close: (code?: number, reason?: string) => {
        closed1.code = code;
        closed1.reason = reason;
      },
    } as unknown as ServerWebSocket<VoiceSocketData>;
    callVoice.add(ws1);
    for (let i = 0; i <= VOICE_QUEUE_MAX_MSGS; i++) calls.voiceMessage(ws1, 'ping');
    expect(closed1.code).toBe(1008);
    expect(closed1.reason).toBe('voice proxy queue full');
    expect(ws1.data.queue.length).toBe(0);
    expect(ws1.data.queuedBytes).toBe(0);

    // 2. Byte cap.
    const closed2: { code?: number; reason?: string } = {};
    const ws2 = {
      data: { kind: 'voice', call: 'call-1', upstreamUrl: 'wss://v.discord.media/?v=8', queue: [], queuedBytes: 0, upstream: { readyState: WebSocket.CONNECTING, close: () => {} } as any },
      close: (code?: number, reason?: string) => {
        closed2.code = code;
        closed2.reason = reason;
      },
    } as unknown as ServerWebSocket<VoiceSocketData>;
    callVoice.add(ws2);
    const bigBuf = Buffer.alloc(Math.floor(VOICE_QUEUE_MAX_BYTES / 2) + 1024);
    calls.voiceMessage(ws2, bigBuf);
    calls.voiceMessage(ws2, bigBuf);
    expect(closed2.code).toBe(1008);
    expect(closed2.reason).toBe('voice proxy queue full');
    expect(ws2.data.queue.length).toBe(0);
    expect(ws2.data.queuedBytes).toBe(0);
  });
});

describe('ReadableStream cancel() cursor cleanup', () => {
  test('cancelling /api/activity/export and /api/activity/examples mid-stream finalizes SQLite cursors cleanly', async () => {
    const dir = memTempDir('dither-stream-cancel-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    const activity = new ActivityStore(store);
    const acc = store.createAccount({ id: 'acc_act', network: 'signal', label: 'Signal', color: '#336699', adapter: 'demo' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'act-dm', shape: 'direct', name: 'Jules' } });
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'act-dm'`)!.id;

    // Seed >600 visits and >600 recent triage rows so the 500-line pull() leaves an active cursor open after chunk 1.
    const now = Date.now() - 3_600_000;
    store.db.transaction(() => {
      const insVisit = store.db.query(`INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, active, source, updated_at) VALUES (?, 'dev1', 'conversation', ?, ?, ?, 10, 'web', ?)`);
      const insMsg = store.db.query(`INSERT INTO message (id, conversation_id, network, native_id, ts, body) VALUES (?, ?, 'signal', ?, ?, 'hello')`);
      const insTri = store.db.query(`INSERT INTO triage (message_id, decision, score, reasons, decided_by, created_at) VALUES (?, 'quiet', 0.5, '[]', 'rules', ?)`);
      for (let i = 0; i < 700; i++) {
        insVisit.run(`v-${i}`, convId, now + i * 1000, now + i * 1000 + 500, now + i * 1000 + 500);
        insMsg.run(`m-${i}`, convId, `nm-${i}`, now + i * 1000);
        insTri.run(`m-${i}`, now + i * 1000);
      }
    })();

    const { server, base } = startHub(store, dir, activity);

    for (const ep of ['/api/activity/export', '/api/activity/examples']) {
      const res = await fetch(`${base}${ep}`);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();
    }

    // Stop server and close DB with throwOnError=true: any leaked unfinalized SQLite cursor throws SQLITE_BUSY.
    server.stop();
    expect(() => store.db.close(true)).not.toThrow();
    // Mark hub already stopped so afterEach does not flush on the closed DB.
    cleanups.pop();
  });
});

describe('MediaArchiver keyset pagination (no open cursor across await)', () => {
  test('refreshExpired and retry paginate across >256 rows without holding SQLite cursors across async I/O', async () => {
    const dir = memTempDir('dither-archiver-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    cleanups.push(() => store.db.close());
    const acc = store.createAccount({ id: 'acc_ma', network: 'discord', label: 'Discord', color: '#5865f2', adapter: 'demo' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'ma-ch', shape: 'channel', name: 'media' } });
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'ma-ch'`)!.id;

    const sha = (u: string) => createHash('sha256').update(u).digest('hex');
    const expiredUrl = 'https://cdn.discordapp.com/attachments/1/2/old.png?ex=00000001&is=00000000&hm=abc';
    const retryUrl = 'https://media.example.org/files/retry-target.png';

    // Seed 320 attachments (> SCAN_ROWS=256) with target rows placed past rowid 280 so pagination must cross page boundaries.
    store.db.transaction(() => {
      const insMsg = store.db.query(`INSERT INTO message (id, conversation_id, network, native_id, ts, body) VALUES (?, ?, 'discord', ?, ?, 'img')`);
      const insAtt = store.db.query(`INSERT INTO attachment (message_id, position, kind, url, name, mime) VALUES (?, 0, 'image', ?, 'img.png', 'image/png')`);
      const insSeen = store.db.query(`INSERT INTO message_seen (message_id, account_id) VALUES (?, ?)`);
      for (let i = 0; i < 320; i++) {
        const mid = `ma-m-${i}`;
        const url = i === 290 ? expiredUrl : i === 305 ? retryUrl : `https://static.example.org/ok-${i}.png`;
        insMsg.run(mid, convId, `ma-n-${i}`, 1_750_000_000_000 + i * 1000);
        insAtt.run(mid, url);
        insSeen.run(mid, acc.id);
      }
      store.db.query(`INSERT INTO media_archive_fail (key, tries, last_at, error) VALUES (?, 3, ?, 'expired')`).run(sha(expiredUrl), 1000);
      store.db.query(`INSERT INTO media_archive_fail (key, tries, last_at, error) VALUES (?, 1, ?, 'network')`).run(sha(retryUrl), 1000);
    })();

    const fetched: string[] = [];
    const archiver = new MediaArchiver(
      store,
      join(dir, 'cache'),
      async (url, _accountId, from) => {
        fetched.push(from ?? url);
        // Perform a concurrent write + checkpoint during async I/O to prove no SQLite read cursor is held open.
        store.db.query(`DELETE FROM attachment WHERE message_id = 'ma-m-0'`).run();
        store.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        return true;
      },
      () => {},
      async (_accountId, urls) => new Map(urls.map((u) => [u, `${u}&refreshed=1`])),
    );
    archiver.slices = { pause: () => Promise.resolve() };
    cleanups.push(() => archiver.stop());

    await archiver.refreshExpired();
    expect(archiver.refreshed).toBe(1);
    expect(fetched).toContain(`${expiredUrl}&refreshed=1`);
    expect(store.one('SELECT 1 FROM media_archive_fail WHERE key = ?', sha(expiredUrl))).toBeNull();

    // Run private retry() through the public archiver tick-like path (direct method call in test).
    await (archiver as unknown as { retry(): Promise<void> }).retry();
    expect(fetched).toContain(retryUrl);
    expect(store.one('SELECT 1 FROM media_archive_fail WHERE key = ?', sha(retryUrl))).toBeNull();
  });
});
