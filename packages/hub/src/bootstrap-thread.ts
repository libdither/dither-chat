/**
 * GET /api/bootstrap's heavy read-only SQLite assembly on a thread of its own (docs/writer-thread.md): the hub's main
 * thread flushes dirty state to SQLite, hands the snapshot read to a read-only Worker (bootstrap-worker.ts) so reading
 * thousands of conversations, identities, persons, edges, and signing media URLs never holds the event loop, and then
 * merges the small live in-memory overlays (accounts, presence, attention, mail, sends, devices, calendar, notices)
 * back on the main thread.
 *
 * In-memory (`:memory:`) databases, custom non-standard media signers, or a worker that fails to open the file fall
 * back transparently to the main thread. A request whose client goes away (`signal`) while queued is skipped atomically
 * via `states`, matching search-thread.ts.
 */
import type * as P from '@dither-chat/protocol';
import { SYNC_VERSION } from '@dither-chat/protocol';
import { requestViews } from './add.ts';
import { mediaSignerSecret } from './mediasign.ts';
import type { Store } from './store.ts';

/** One slot per bootstrap in flight; a request's slot is its id modulo this. */
const SLOTS = 1024;

export interface BootstrapAsk {
  edgesInConversations: boolean;
}

interface BootstrapDbResult {
  /** UTF-8 JSON object bytes for all DB-backed bootstrap fields with the trailing '}' omitted so overlays append cleanly. */
  prefix: Uint8Array<ArrayBuffer>;
  sync: P.SyncPosition | null;
  /** Lazy accessors for tests/callers inspecting the parsed DB snapshot; unused on the HTTP fast path. */
  readonly boot: P.Bootstrap;
  readonly requests: P.RequestView[];
}

/**
 * Serialize the DB-backed fields of a bootstrap snapshot into UTF-8 JSON bytes without the closing '}'.
 * Excludes live overlay fields (accounts, categoryProvider, accountsManager, presence, now) that the HTTP route
 * appends directly on the main thread.
 */
export function encodeBootstrapPrefix(boot: P.Bootstrap, requests: P.RequestView[]): Uint8Array<ArrayBuffer> {
  const { accounts: _a, categoryProvider: _cp, accountsManager: _am, presence: _pr, now: _n, ...dbFields } = boot;
  const json = JSON.stringify({ ...dbFields, requests });
  const buf = Buffer.from(json.slice(0, -1), 'utf8');
  // Copy into a standalone ArrayBuffer when backed by Node/Bun's pooled slab so Transferable detaches only this slice.
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer as ArrayBuffer);
  }
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

function wrapPrefixResult(prefix: Uint8Array<ArrayBuffer>, sync: P.SyncPosition | null, cached?: { boot: P.Bootstrap; requests: P.RequestView[] }): BootstrapDbResult {
  let parsed = cached ?? null;
  const parse = () => {
    if (!parsed) {
      const text = new TextDecoder().decode(prefix) + '}';
      const raw = JSON.parse(text) as Record<string, unknown>;
      const { requests, ...rest } = raw;
      parsed = { boot: { accounts: [], presence: [], now: 0, ...rest } as unknown as P.Bootstrap, requests: (requests as P.RequestView[]) ?? [] };
    }
    return parsed;
  };
  return {
    prefix,
    sync,
    get boot() {
      return parse().boot;
    },
    get requests() {
      return parse().requests;
    },
  };
}

export type BootstrapWorkerIn =
  | { t: 'open'; file: string; media: 'signed'; secret: string; states: SharedArrayBuffer }
  | { t: 'open'; file: string; media: 'null'; states: SharedArrayBuffer }
  | { t: 'hold'; gate: SharedArrayBuffer }
  | ({ t: 'bootstrap'; id: number } & BootstrapAsk);

export type BootstrapWorkerOut =
  | { t: 'opened' }
  | { t: 'broken'; error: string }
  | { t: 'holding' }
  | { t: 'done'; id: number; prefix: Uint8Array<ArrayBuffer>; sync: P.SyncPosition | null }
  | { t: 'failed'; id: number; error: string }
  | { t: 'skipped'; id: number };

/** A bootstrap called off before it ran because its HTTP request went away. */
export class BootstrapCalledOff extends Error {
  constructor() {
    super('the request went away');
  }
}

interface Caller {
  resolve: (r: BootstrapDbResult) => void;
  reject: (e: Error) => void;
  done: () => void;
}

interface Waiting {
  ask: BootstrapAsk;
  cacheKey: string | null;
  callers: Set<Caller>;
}

type MediaMode = { media: 'signed'; secret: string } | { media: 'null' } | null;

function resolveMediaMode(media: Store['media']): MediaMode {
  const secret = mediaSignerSecret(media);
  if (secret !== undefined) return { media: 'signed', secret };
  try {
    if (media('https://example.invalid/probe', 'acc') === null) return { media: 'null' };
  } catch {}
  return null;
}

export function readSyncPosition(store: Store): P.SyncPosition | null {
  const epoch = (store.db.query(`SELECT value FROM meta WHERE key = 'sync_epoch'`).get() as { value: string } | null)?.value ?? null;
  const seqRaw = (store.db.query(`SELECT value FROM meta WHERE key = 'sync_seq'`).get() as { value: string } | null)?.value ?? null;
  if (epoch === null || seqRaw === null) return null;
  const seq = Number(seqRaw);
  return Number.isSafeInteger(seq) ? { v: SYNC_VERSION, epoch, seq } : null;
}

export class BootstrapThread {
  private worker: Worker | null = null;
  private readonly states = new Int32Array(new SharedArrayBuffer(4 * SLOTS));
  private lastId = 0;
  private waiting = new Map<number, Waiting>();
  /** Coalesces concurrent requests for the exact same DB snapshot key. */
  private inFlightByKey = new Map<string, number>();
  /** Cached pre-serialized DB prefix per `edgesInConversations` mode, invalidated on any SQLite write. */
  private cache = new Map<boolean, { key: string; result: BootstrapDbResult }>();
  private readonly mediaMode: MediaMode;
  /** Why the worker is not used (in-memory DB, custom media signer, or open error): builds on the main thread instead. */
  private broken: string | null = null;
  private stopped = false;
  /** For tests: the ids of the latest bootstraps the worker ran, and of those it skipped. */
  readonly ran: number[] = [];
  readonly skipped: number[] = [];
  private holding: (() => void) | null = null;

  constructor(private d: { store: Store; file: string | null; log?: (line: string) => void }) {
    this.mediaMode = resolveMediaMode(d.store.media);
    if (!d.file) this.broken = 'in-memory database';
    else if (!this.mediaMode) this.broken = 'custom media signer';
  }

  /** Whether requests will offload to the read-only worker thread rather than running inline. */
  get usingWorker(): boolean {
    return this.broken === null && !this.stopped;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** For tests: the id the latest worker bootstrap got. */
  get lastAsked(): number {
    return this.lastId;
  }

  /** Fast O(1) SQLite change fingerprint: bumps on any INSERT/UPDATE/DELETE on this handle or another connection. */
  private snapshotKey(edgesInConversations: boolean): string | null {
    try {
      const db = this.d.store.db;
      const tc = (db.query('SELECT total_changes() AS n').get() as { n: number } | null)?.n ?? 0;
      const dv = (db.query('PRAGMA data_version').get() as { data_version: number } | null)?.data_version ?? 0;
      const pos = this.d.store.journal.position();
      return `${edgesInConversations ? 1 : 0}:${tc}:${dv}:${pos.epoch}:${pos.seq}`;
    } catch {
      return null;
    }
  }

  run(ask: BootstrapAsk, o: { signal?: AbortSignal } = {}): Promise<BootstrapDbResult> {
    if (this.stopped) return Promise.reject(new Error('bootstrap stopped'));
    if (o.signal?.aborted) return Promise.reject(new BootstrapCalledOff());
    // Fall back to main thread for :memory: DBs, worker failure, or tests that stub `store.bootstrap`.
    if (this.broken || Object.hasOwn(this.d.store, 'bootstrap')) return Promise.resolve(this.here(ask));

    const cacheKey = this.snapshotKey(ask.edgesInConversations);
    if (cacheKey) {
      const hit = this.cache.get(ask.edgesInConversations);
      if (hit && hit.key === cacheKey) return Promise.resolve(hit.result);

      // Coalesce onto an identical in-flight worker job so reconnect storms do one SQLite pass.
      const existingId = this.inFlightByKey.get(cacheKey);
      const existing = existingId !== undefined ? this.waiting.get(existingId) : undefined;
      if (existing) {
        return new Promise<BootstrapDbResult>((resolve, reject) => {
          const caller: Caller = {
            resolve,
            reject,
            done: () => o.signal?.removeEventListener('abort', gone),
          };
          const gone = () => this.callOffCaller(existingId!, caller);
          o.signal?.addEventListener('abort', gone, { once: true });
          existing.callers.add(caller);
        });
      }
    }

    const id = this.nextId();
    if (id === null) return Promise.reject(new Error('too many bootstraps in flight'));
    return new Promise<BootstrapDbResult>((resolve, reject) => {
      const caller: Caller = {
        resolve,
        reject,
        done: () => o.signal?.removeEventListener('abort', gone),
      };
      const gone = () => this.callOffCaller(id, caller);
      o.signal?.addEventListener('abort', gone, { once: true });
      this.waiting.set(id, { ask, cacheKey, callers: new Set([caller]) });
      if (cacheKey) this.inFlightByKey.set(cacheKey, id);
      Atomics.store(this.states, id % SLOTS, id);
      this.post({ t: 'bootstrap', id, ...ask });
    });
  }

  /** For tests: keeps the worker busy until the returned release function is called. */
  hold(): Promise<() => void> {
    if (this.broken || this.stopped) return Promise.reject(new Error(`bootstrap worker unavailable: ${this.stopped ? 'stopped' : this.broken}`));
    const gate = new SharedArrayBuffer(4);
    const release = () => (Atomics.store(new Int32Array(gate), 0, 1), Atomics.notify(new Int32Array(gate), 0));
    return new Promise((resolve) => {
      this.holding = () => resolve(release);
      this.post({ t: 'hold', gate });
    });
  }

  stop() {
    this.stopped = true;
    this.cache.clear();
    this.inFlightByKey.clear();
    this.worker?.terminate();
    this.worker = null;
    this.holding = null;
    this.failAll(new Error('bootstrap stopped'));
  }

  private callOffCaller(id: number, caller: Caller) {
    const w = this.waiting.get(id);
    if (!w || !w.callers.delete(caller)) return;
    caller.done();
    caller.reject(new BootstrapCalledOff());
    // Only cancel the worker job when all coalesced callers have gone away.
    if (w.callers.size > 0) return;
    if (w.cacheKey && this.inFlightByKey.get(w.cacheKey) === id) this.inFlightByKey.delete(w.cacheKey);
    if (Atomics.compareExchange(this.states, id % SLOTS, id, 0) !== id) return;
    this.waiting.delete(id);
  }

  private nextId(): number | null {
    for (let tries = 0; tries < SLOTS; tries++) {
      this.lastId = this.lastId >= 0x3fffffff ? 1 : this.lastId + 1;
      if (Atomics.load(this.states, this.lastId % SLOTS) === 0 && !this.waiting.has(this.lastId)) return this.lastId;
    }
    return null;
  }

  private settle(id: number): Waiting | undefined {
    const w = this.waiting.get(id);
    if (!w) return undefined;
    this.waiting.delete(id);
    if (w.cacheKey && this.inFlightByKey.get(w.cacheKey) === id) this.inFlightByKey.delete(w.cacheKey);
    for (const c of w.callers) c.done();
    return w;
  }

  private post(m: BootstrapWorkerIn) {
    if (this.stopped) return;
    this.worker ??= this.startWorker();
    this.worker.postMessage(m);
  }

  private startWorker(): Worker {
    const w = new Worker(new URL('./bootstrap-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    w.onmessage = (e: MessageEvent<BootstrapWorkerOut>) => this.heard(e.data);
    w.onerror = (e) => {
      this.d.log?.(`bootstrap: worker failed: ${e.message}`);
      if (this.worker === w) this.worker = null;
      this.failAll(new Error(`bootstrap worker failed: ${e.message}`));
    };
    const open: BootstrapWorkerIn =
      this.mediaMode!.media === 'signed'
        ? { t: 'open', file: this.d.file!, media: 'signed', secret: this.mediaMode!.secret, states: this.states.buffer as SharedArrayBuffer }
        : { t: 'open', file: this.d.file!, media: 'null', states: this.states.buffer as SharedArrayBuffer };
    w.postMessage(open);
    return w;
  }

  private heard(m: BootstrapWorkerOut) {
    if (this.stopped) return;
    if (m.t === 'opened') return;
    if (m.t === 'holding') return void (this.holding?.(), (this.holding = null));
    if (m.t === 'broken') {
      this.broken = m.error;
      this.d.log?.(`bootstrap: no thread of its own (${m.error}); building on the hub's thread`);
      this.worker?.terminate();
      this.worker = null;
      for (const [id, w] of [...this.waiting]) {
        Atomics.store(this.states, id % SLOTS, 0);
        this.settle(id);
        try {
          const r = this.here(w.ask);
          for (const c of w.callers) c.resolve(r);
        } catch (e) {
          for (const c of w.callers) c.reject(e as Error);
        }
      }
      return;
    }
    if (m.t === 'skipped') return void keep(this.skipped, m.id);
    Atomics.store(this.states, m.id % SLOTS, 0);
    keep(this.ran, m.id);
    const w = this.settle(m.id);
    if (!w) return;
    if (m.t === 'done') {
      const result = wrapPrefixResult(m.prefix, m.sync);
      if (w.cacheKey) this.cache.set(w.ask.edgesInConversations, { key: w.cacheKey, result });
      for (const c of w.callers) c.resolve(result);
    } else {
      const err = new Error(m.error);
      for (const c of w.callers) c.reject(err);
    }
  }

  private here(ask: BootstrapAsk): BootstrapDbResult {
    const s = this.d.store;
    const boot = s.bootstrap({ edgesInConversations: ask.edgesInConversations, skipLiveOverlays: true });
    const requests = requestViews(s);
    const sync = readSyncPosition(s);
    return wrapPrefixResult(encodeBootstrapPrefix(boot, requests), sync, { boot, requests });
  }

  private failAll(e: Error) {
    for (const id of [...this.waiting.keys()]) {
      Atomics.store(this.states, id % SLOTS, 0);
      const w = this.settle(id);
      if (w) for (const c of w.callers) c.reject(e);
    }
  }
}

const keep = (list: number[], id: number) => (list.push(id), list.length > 100 && list.shift());
