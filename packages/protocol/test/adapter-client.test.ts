/**
 * Unit tests for packages/protocol/src/adapter-client.ts (RingQueue & linkHub).
 * Runs against a local port-0 Bun.serve WebSocket server and covers O(1) circular ring wraparound,
 * env validation, hello handshake, strict post-hello flush ordering across reconnects,
 * queue overflow eviction + `{ t: 'gap', dropped }` emission, inbound command validation,
 * command reply/error handling, secret persistence, and clean shutdown.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION, type AdapterEvent } from '../src/adapter.ts';
import { linkHub, RingQueue, type HubLink } from '../src/adapter-client.ts';

interface MockHubServer {
  port: number;
  urls: string[];
  sockets: Bun.ServerWebSocket<unknown>[];
  events: AdapterEvent[];
  waitSocket: (index?: number) => Promise<Bun.ServerWebSocket<unknown>>;
  waitEvent: (pred: (ev: AdapterEvent) => boolean) => Promise<AdapterEvent>;
  waitCount: (n: number) => Promise<void>;
  stop: () => void;
}

function startHubServer(): MockHubServer {
  const urls: string[] = [];
  const sockets: Bun.ServerWebSocket<unknown>[] = [];
  const events: AdapterEvent[] = [];
  const sockWaiters: { index: number; resolve: (ws: Bun.ServerWebSocket<unknown>) => void }[] = [];
  const evWaiters: { pred: (ev: AdapterEvent) => boolean; resolve: (ev: AdapterEvent) => void }[] = [];
  const countWaiters: { n: number; resolve: () => void }[] = [];

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      urls.push(req.url);
      if (srv.upgrade(req)) return;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      open(ws) {
        sockets.push(ws);
        for (let i = sockWaiters.length - 1; i >= 0; i--) {
          if (sockets.length > sockWaiters[i]!.index) {
            const w = sockWaiters.splice(i, 1)[0]!;
            w.resolve(sockets[w.index]!);
          }
        }
      },
      message(_ws, raw) {
        const ev = JSON.parse(String(raw)) as AdapterEvent;
        events.push(ev);
        for (let i = evWaiters.length - 1; i >= 0; i--) {
          if (evWaiters[i]!.pred(ev)) {
            const w = evWaiters.splice(i, 1)[0]!;
            w.resolve(ev);
          }
        }
        for (let i = countWaiters.length - 1; i >= 0; i--) {
          if (events.length >= countWaiters[i]!.n) {
            const w = countWaiters.splice(i, 1)[0]!;
            w.resolve();
          }
        }
      },
    },
  });

  return {
    port: server.port!,
    urls,
    sockets,
    events,
    waitSocket(index = 0) {
      if (sockets.length > index) return Promise.resolve(sockets[index]!);
      return new Promise((resolve) => sockWaiters.push({ index, resolve }));
    },
    waitEvent(pred) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => evWaiters.push({ pred, resolve }));
    },
    waitCount(n) {
      if (events.length >= n) return Promise.resolve();
      return new Promise((resolve) => countWaiters.push({ n, resolve }));
    },
    stop() {
      server.stop(true);
    },
  };
}

const ENV_KEYS = ['DITHER_HUB_URL', 'DITHER_ACCOUNT_ID', 'DITHER_ADAPTER_TOKEN', 'DITHER_ACCOUNT_DIR', 'DITHER_ACCOUNT_CONFIG', 'DITHER_ACCOUNT_LABEL'] as const;

let savedEnv: Record<string, string | undefined>;
let savedSigterm: Set<Function>;
let savedSigint: Set<Function>;
let tempDir: string;
let activeLinks: HubLink[];
let activeServers: MockHubServer[];

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  savedSigterm = new Set(process.listeners('SIGTERM'));
  savedSigint = new Set(process.listeners('SIGINT'));
  tempDir = mkdtempSync(join(tmpdir(), 'dither-adapter-client-'));
  activeLinks = [];
  activeServers = [];
});

afterEach(() => {
  for (const l of activeLinks) l.close();
  for (const s of activeServers) s.stop();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const fn of process.listeners('SIGTERM')) {
    if (!savedSigterm.has(fn)) process.off('SIGTERM', fn);
  }
  for (const fn of process.listeners('SIGINT')) {
    if (!savedSigint.has(fn)) process.off('SIGINT', fn);
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function configureEnv(port: number, extra: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  process.env.DITHER_HUB_URL = `ws://127.0.0.1:${port}/adapter`;
  process.env.DITHER_ACCOUNT_ID = 'acc_demo_1';
  process.env.DITHER_ADAPTER_TOKEN = 'tok_secret_demo';
  process.env.DITHER_ACCOUNT_DIR = tempDir;
  process.env.DITHER_ACCOUNT_CONFIG = JSON.stringify({ syncHistory: true });
  process.env.DITHER_ACCOUNT_LABEL = 'Demo Account';
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) process.env[k] = v;
  }
}

test('RingQueue handles wraparound, O(1) eviction, partial drains, and dropped counters', () => {
  expect(() => new RingQueue(0)).toThrow(RangeError);
  const q = new RingQueue<number>(4);
  expect(q.size).toBe(0);
  expect(q.shift()).toBeUndefined();

  // Fill to capacity without eviction.
  expect(q.push(1)).toBe(false);
  expect(q.push(2)).toBe(false);
  expect(q.push(3)).toBe(false);
  expect(q.push(4)).toBe(false);
  expect(q.size).toBe(4);
  expect(q.dropped).toBe(0);

  // Advance head and wrap tail around end of backing array.
  expect(q.shift()).toBe(1);
  expect(q.shift()).toBe(2);
  expect(q.push(5)).toBe(false);
  expect(q.push(6)).toBe(false);
  expect(q.size).toBe(4);
  expect(q.dropped).toBe(0);

  // Overflow across multiple full wraps: 3, 4, 5 evicted; 6, 7, 8, 9 survive.
  expect(q.push(7)).toBe(true);
  expect(q.push(8)).toBe(true);
  expect(q.push(9)).toBe(true);
  expect(q.size).toBe(4);
  expect(q.dropped).toBe(3);
  expect(q.takeDropped()).toBe(3);
  expect(q.dropped).toBe(0);

  const drained: number[] = [];
  for (let v = q.shift(); v !== undefined; v = q.shift()) drained.push(v);
  expect(drained).toEqual([6, 7, 8, 9]);
  expect(q.size).toBe(0);
  expect(q.shift()).toBeUndefined();

  // Reusable cleanly after full drain.
  expect(q.push(42)).toBe(false);
  expect(q.shift()).toBe(42);
});

test('linkHub validates required environment variables', () => {
  for (const k of ENV_KEYS) delete process.env[k];
  expect(() => linkHub({ onCommand: () => {} })).toThrow('missing DITHER_HUB_URL');
});

test('hello handshake populates protocol version, exposes account metadata, and persists secrets', async () => {
  const srv = startHubServer();
  activeServers.push(srv);
  configureEnv(srv.port);

  let connectedCount = 0;
  const link = linkHub({
    onConnect: () => {
      connectedCount++;
      link.emit({ t: 'hello', network: 'discord', version: '0.1.0', capabilities: ['edit'] });
    },
    onCommand: () => {},
  });
  activeLinks.push(link);

  await srv.waitSocket(0);
  const hello = await srv.waitEvent((e) => e.t === 'hello');
  expect(connectedCount).toBe(1);
  expect(link.connected).toBe(true);
  expect(link.accountId).toBe('acc_demo_1');
  expect(link.accountDir).toBe(tempDir);
  expect(link.config).toEqual({ syncHistory: true });
  expect(link.label).toBe('Demo Account');
  expect(srv.urls[0]).toContain('account=acc_demo_1&token=tok_secret_demo');
  expect(hello).toMatchObject({ t: 'hello', network: 'discord', protocol: PROTOCOL_VERSION });

  // Secret file round-trip.
  expect(link.secret()).toEqual({});
  link.saveSecret({ session: 'abc123' });
  expect(link.secret<{ session: string }>()).toEqual({ session: 'abc123' });
});

test('queued events flush strictly AFTER hello/onConnect in FIFO order across reconnects', async () => {
  const srv = startHubServer();
  activeServers.push(srv);
  configureEnv(srv.port);

  const realSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  let triggerReconnect: (() => void) | null = null;
  let resolveReconnectScheduled!: () => void;
  const reconnectScheduled = new Promise<void>((r) => (resolveReconnectScheduled = r));
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === 'number' && ms >= 500) {
      scheduledDelays.push(ms);
      triggerReconnect = () => fn(...rest);
      resolveReconnectScheduled();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout;

  try {
    let connectSeq = 0;
    const link = linkHub({
      onConnect: () => {
        connectSeq++;
        link.emit({ t: 'hello', network: 'discord', version: '0.1.0', capabilities: ['edit'] });
        link.emit({ t: 'log', level: 'info', msg: `connected-${connectSeq}` });
      },
      onCommand: () => {},
    });
    activeLinks.push(link);

    // Emit before the initial socket opens -> must flush strictly AFTER hello/onConnect in FIFO order.
    link.emit({ t: 'log', level: 'info', msg: 'pre-open-1' });
    link.emit({ t: 'log', level: 'info', msg: 'pre-open-2' });

    const ws1 = await srv.waitSocket(0);
    await srv.waitCount(4);
    expect(srv.events[0]!.t).toBe('hello');
    expect(srv.events.slice(1, 4).map((e) => (e as { msg: string }).msg)).toEqual(['connected-1', 'pre-open-1', 'pre-open-2']);

    // Drop connection -> wait for reconnect timer -> queue events while disconnected -> reconnect.
    ws1.close();
    await reconnectScheduled;
    expect(link.connected).toBe(false);
    link.emit({ t: 'log', level: 'info', msg: 'offline-1' });
    link.emit({ t: 'log', level: 'info', msg: 'offline-2' });
    triggerReconnect!();

    await srv.waitSocket(1);
    await srv.waitCount(8);
    expect(scheduledDelays[0]).toBe(500);
    expect(srv.events[4]!.t).toBe('hello');
    expect(srv.events.slice(5, 8).map((e) => (e as { msg: string }).msg)).toEqual(['connected-2', 'offline-1', 'offline-2']);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('outbound ring queue evicts oldest entries and emits a post-hello gap frame with dropped count', async () => {
  const srv = startHubServer();
  activeServers.push(srv);
  configureEnv(srv.port);

  const link = linkHub({
    maxQueue: 5,
    onConnect: () => {
      link.emit({ t: 'hello', network: 'matrix', version: '0.1.0', capabilities: [] });
    },
    onCommand: () => {},
  });
  activeLinks.push(link);

  // Queue 12 events before socket opens with capacity 5: 7 evicted (0..6), 5 survive (7..11).
  for (let i = 0; i < 12; i++) {
    link.emit({ t: 'log', level: 'debug', msg: String(i) });
  }

  await srv.waitSocket(0);
  // Expect: hello + gap(dropped: 7) + 5 surviving log frames = 7 events.
  await srv.waitCount(7);
  expect(srv.events[0]!.t).toBe('hello');
  expect(srv.events[1]).toMatchObject({ t: 'gap', dropped: 7 });
  expect(typeof (srv.events[1] as Extract<AdapterEvent, { t: 'gap' }>).from).toBe('number');
  expect(srv.events.slice(2).map((e) => (e as { msg: string }).msg)).toEqual(['7', '8', '9', '10', '11']);
});

test('outbound default 100k queue evicts oldest entries in O(1) and emits gap frame', async () => {
  const srv = startHubServer();
  activeServers.push(srv);
  configureEnv(srv.port);

  const link = linkHub({
    onCommand: () => {},
  });
  activeLinks.push(link);

  // Queue 100_005 events before the socket opens: oldest 5 (0..4) evicted, gap emitted, then 5..100004.
  const total = 100_005;
  for (let i = 0; i < total; i++) {
    link.emit({ t: 'log', level: 'debug', msg: String(i) });
  }

  await srv.waitSocket(0);
  await srv.waitCount(100_001);
  expect(srv.events).toHaveLength(100_001);
  expect(srv.events[0]).toMatchObject({ t: 'gap', dropped: 5 });
  expect((srv.events[1] as { msg: string }).msg).toBe('5');
  expect((srv.events[srv.events.length - 1] as { msg: string }).msg).toBe(String(total - 1));
});

test('commands validate frames, send ok/error replies, ignore malformed JSON, and shutdown awaits onShutdown before exit', async () => {
  const srv = startHubServer();
  activeServers.push(srv);
  configureEnv(srv.port);

  let shutdownCalled = false;
  const link = linkHub({
    onCommand: async (cmd) => {
      if (cmd.t === 'resolve' && 'id' in cmd) return { resolved: true };
      if (cmd.t === 'send') throw new Error('network refused');
      return null;
    },
    onShutdown: async () => {
      await Promise.resolve();
      shutdownCalled = true;
    },
  });
  activeLinks.push(link);

  const ws = await srv.waitSocket(0);

  // Malformed JSON is silently ignored.
  ws.send('{not-json');

  // Invalid command frame with an id fails fast with an error reply without invoking onCommand.
  ws.send(JSON.stringify({ t: 'send', id: 'cmd_bad', body: 'missing conversation' }));
  const badReply = await srv.waitEvent((e) => e.t === 'reply' && e.id === 'cmd_bad');
  expect(badReply).toMatchObject({ t: 'reply', id: 'cmd_bad', ok: false });
  expect((badReply as { error: string }).error).toContain('invalid command');

  // Successful command with id replies { ok: true, result }.
  ws.send(JSON.stringify({ t: 'resolve', id: 'cmd_1', ref: { network: 'discord', kind: 'person', value: 'alice' } }));
  const okReply = await srv.waitEvent((e) => e.t === 'reply' && e.id === 'cmd_1');
  expect(okReply).toEqual({ t: 'reply', id: 'cmd_1', ok: true, result: { resolved: true } });

  // Throwing command replies { ok: false, error }.
  ws.send(JSON.stringify({ t: 'send', id: 'cmd_2', conversation: 'c1', body: 'hi' }));
  const errReply = await srv.waitEvent((e) => e.t === 'reply' && e.id === 'cmd_2');
  expect(errReply).toEqual({ t: 'reply', id: 'cmd_2', ok: false, error: 'network refused' });

  // Shutdown command awaits onShutdown then calls process.exit(0).
  const realExit = process.exit;
  let exitedWith: number | undefined;
  let resolveExit!: () => void;
  const exitDone = new Promise<void>((r) => (resolveExit = r));
  process.exit = ((code?: number) => {
    exitedWith = code;
    resolveExit();
    return undefined as never;
  }) as typeof process.exit;

  try {
    ws.send(JSON.stringify({ t: 'shutdown' }));
    await exitDone;
    expect(shutdownCalled).toBe(true);
    expect(exitedWith).toBe(0);
  } finally {
    process.exit = realExit;
  }

  // Closing the link prevents further reconnects and marks connected false.
  link.close();
  while (link.connected) await Bun.sleep(0);
  expect(link.connected).toBe(false);
});
