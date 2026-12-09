/**
 * Adapter-side link to the hub. Every out-of-process adapter uses this:
 *
 *   const hub = linkHub({
 *     onConnect: () => { hub.emit({ t: 'hello', ... }); resendSnapshot(); },
 *     onCommand: async (cmd) => { ...; return result },   // auto-replied if cmd has an id
 *   });
 *
 * Events emitted while disconnected are buffered in an O(1) circular ring queue and flushed on
 * reconnect strictly AFTER `onConnect()` (so `hello` always arrives before replayed events). If
 * any queued events were evicted while disconnected, a `{ t: 'gap', from, to, dropped, note }`
 * frame is emitted right after `onConnect()` before the surviving queued events flush.
 * Throwing from onCommand sends { ok: false, error }.
 */

import { join } from 'node:path';
import { PROTOCOL_VERSION, type AdapterCommand, type AdapterEvent } from './adapter.ts';
import { readSecretFile, writeSecretFile } from './secret-file.ts';
import { validateHubCommand } from './validate.ts';

/** O(1) bounded circular ring queue that evicts the oldest entry on overflow and tracks eviction count. */
export class RingQueue<T> {
  private buf: (T | undefined)[] = [];
  private head = 0;
  private count = 0;
  private evicted = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('RingQueue capacity must be a positive integer');
  }

  get size(): number {
    return this.count;
  }

  get dropped(): number {
    return this.evicted;
  }

  /** Appends an item in O(1). Returns true if the oldest item was evicted to make room. */
  push(item: T): boolean {
    if (this.buf.length === 0) this.buf = new Array<T | undefined>(this.capacity);
    if (this.count === this.capacity) {
      this.buf[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
      this.evicted++;
      return true;
    }
    const tail = (this.head + this.count) % this.capacity;
    this.buf[tail] = item;
    this.count++;
    return false;
  }

  /** Removes and returns the oldest item in O(1), or undefined if empty. */
  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count--;
    if (this.count === 0) {
      this.head = 0;
      this.buf = [];
    }
    return item;
  }

  /** Returns and resets the number of evicted items since the last drain. */
  takeDropped(): number {
    const n = this.evicted;
    this.evicted = 0;
    return n;
  }
}

export interface HubLink {
  readonly accountId: string;
  readonly accountDir: string;
  readonly config: Record<string, any>;
  readonly label: string;
  emit(ev: AdapterEvent): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown): void;
  /** Contents of $DITHER_ACCOUNT_DIR/secret.json ({} if absent). */
  secret<T = Record<string, any>>(): T;
  saveSecret(value: unknown): void;
  readonly connected: boolean;
  close(): void;
}

export interface LinkOptions {
  onCommand: (cmd: AdapterCommand) => unknown | Promise<unknown>;
  /** Called on every (re)connect, BEFORE queued events are flushed, so `hello` and status always go first. */
  onConnect?: () => void;
  onShutdown?: () => void | Promise<void>;
  /** Maximum buffered outbound frames while disconnected (default 100_000). */
  maxQueue?: number;
}

const MAX_QUEUE = 100_000;

export function linkHub(opts: LinkOptions): HubLink {
  const env = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`missing ${k}; adapters are started by the hub`);
    return v;
  };
  const url = `${env('DITHER_HUB_URL')}?account=${encodeURIComponent(env('DITHER_ACCOUNT_ID'))}&token=${encodeURIComponent(env('DITHER_ADAPTER_TOKEN'))}`;
  const accountDir = env('DITHER_ACCOUNT_DIR');
  const config = JSON.parse(process.env.DITHER_ACCOUNT_CONFIG || '{}');
  const queue = new RingQueue<string>(opts.maxQueue ?? MAX_QUEUE);
  let droppedSince = 0;
  let ws: WebSocket | null = null;
  let open = false;
  let closed = false;
  let attempt = 0;

  const enqueue = (s: string) => {
    if (queue.push(s) && droppedSince === 0) droppedSince = Date.now();
  };

  const send = (s: string) => {
    if (open && ws) ws.send(s);
    else enqueue(s);
  };

  const connect = () => {
    if (closed) return;
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      if (closed || ws !== sock) return;
      open = true;
      attempt = 0;
      // Strict post-hello ordering: let onConnect emit hello/status first, then announce any
      // dropped-event gap, then drain buffered events in O(1) FIFO order.
      opts.onConnect?.();
      if (!open || ws !== sock) return;
      const dropped = queue.takeDropped();
      if (dropped > 0) {
        const from = droppedSince || Date.now();
        droppedSince = 0;
        sock.send(
          JSON.stringify({
            t: 'gap',
            from,
            to: Date.now(),
            dropped,
            note: `adapter queue overflow: dropped ${dropped} queued event${dropped === 1 ? '' : 's'} while disconnected`,
          } satisfies AdapterEvent),
        );
      }
      while (open && ws === sock) {
        const item = queue.shift();
        if (item === undefined) break;
        sock.send(item);
      }
    };
    sock.onmessage = async (e) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const checked = validateHubCommand(raw);
      if (!checked.ok) {
        const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : '';
        if (id) send(JSON.stringify({ t: 'reply', id, ok: false, error: `invalid command: ${checked.error}` } satisfies AdapterEvent));
        return;
      }
      const cmd = checked.value;
      if (cmd.t === 'shutdown') {
        await opts.onShutdown?.();
        process.exit(0);
      }
      try {
        const result = await opts.onCommand(cmd);
        if ('id' in cmd) send(JSON.stringify({ t: 'reply', id: cmd.id, ok: true, result } satisfies AdapterEvent));
      } catch (err: any) {
        if ('id' in cmd) send(JSON.stringify({ t: 'reply', id: cmd.id, ok: false, error: String(err?.message ?? err) } satisfies AdapterEvent));
      }
    };
    sock.onclose = () => {
      if (ws === sock) open = false;
      if (closed) return;
      const delay = Math.min(30_000, 500 * 2 ** attempt++);
      setTimeout(connect, delay);
    };
    sock.onerror = () => {};
  };
  connect();

  const link: HubLink = {
    accountId: env('DITHER_ACCOUNT_ID'),
    accountDir,
    config,
    label: process.env.DITHER_ACCOUNT_LABEL ?? '',
    // Every hello says which protocol this side speaks (adapter.ts PROTOCOL_VERSION).
    emit: (ev) => send(JSON.stringify(ev.t === 'hello' && ev.protocol === undefined ? { ...ev, protocol: PROTOCOL_VERSION } : ev)),
    log: (level, msg, data) => {
      send(JSON.stringify({ t: 'log', level, msg, data } satisfies AdapterEvent));
      // When connected, the hub already persists this via the log event; only
      // echo to stdout when standalone (else every line lands in adapter.log twice).
      if (level !== 'debug' && !open) console.log(`[${level}] ${msg}`, data ?? '');
    },
    // Written whole or not at all, with the last good copy kept (secret-file.ts).
    secret: <T>() => readSecretFile<T>(join(accountDir, 'secret.json'), (m) => console.error(m)),
    saveSecret: (value) => writeSecretFile(join(accountDir, 'secret.json'), value),
    get connected() {
      return open;
    },
    close: () => {
      closed = true;
      open = false;
      ws?.close();
    },
  };

  const stop = async () => {
    await opts.onShutdown?.();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return link;
}
