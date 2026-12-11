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

export interface BootstrapDbResult {
  boot: P.Bootstrap;
  requests: P.RequestView[];
  sync: P.SyncPosition | null;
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
  | { t: 'done'; id: number; result: BootstrapDbResult }
  | { t: 'failed'; id: number; error: string }
  | { t: 'skipped'; id: number };

/** A bootstrap called off before it ran because its HTTP request went away. */
export class BootstrapCalledOff extends Error {
  constructor() {
    super('the request went away');
  }
}

interface Waiting {
  ask: BootstrapAsk;
  resolve: (r: BootstrapDbResult) => void;
  reject: (e: Error) => void;
  done: () => void;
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

  run(ask: BootstrapAsk, o: { signal?: AbortSignal } = {}): Promise<BootstrapDbResult> {
    if (this.stopped) return Promise.reject(new Error('bootstrap stopped'));
    if (o.signal?.aborted) return Promise.reject(new BootstrapCalledOff());
    // Fall back to main thread for :memory: DBs, worker failure, or tests that stub `store.bootstrap`.
    if (this.broken || Object.hasOwn(this.d.store, 'bootstrap')) return Promise.resolve(this.here(ask));
    const id = this.nextId();
    if (id === null) return Promise.reject(new Error('too many bootstraps in flight'));
    return new Promise<BootstrapDbResult>((resolve, reject) => {
      const gone = () => this.callOff(id);
      o.signal?.addEventListener('abort', gone, { once: true });
      this.waiting.set(id, { ask, resolve, reject, done: () => o.signal?.removeEventListener('abort', gone) });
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
    this.worker?.terminate();
    this.worker = null;
    this.holding = null;
    this.failAll(new Error('bootstrap stopped'));
  }

  private callOff(id: number) {
    if (Atomics.compareExchange(this.states, id % SLOTS, id, 0) !== id) return;
    this.settle(id)?.reject(new BootstrapCalledOff());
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
    w.done();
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
          w.resolve(this.here(w.ask));
        } catch (e) {
          w.reject(e as Error);
        }
      }
      return;
    }
    if (m.t === 'skipped') return void keep(this.skipped, m.id);
    Atomics.store(this.states, m.id % SLOTS, 0);
    keep(this.ran, m.id);
    const w = this.settle(m.id);
    if (!w) return;
    if (m.t === 'done') w.resolve(m.result);
    else w.reject(new Error(m.error));
  }

  private here(ask: BootstrapAsk): BootstrapDbResult {
    const s = this.d.store;
    return {
      boot: s.bootstrap({ edgesInConversations: ask.edgesInConversations, skipLiveOverlays: true }),
      requests: requestViews(s),
      sync: readSyncPosition(s),
    };
  }

  private failAll(e: Error) {
    for (const id of [...this.waiting.keys()]) {
      Atomics.store(this.states, id % SLOTS, 0);
      this.settle(id)?.reject(e);
    }
  }
}

const keep = (list: number[], id: number) => (list.push(id), list.length > 100 && list.shift());
