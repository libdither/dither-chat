/**
 * Local mail search on a thread of its own (mail/search-worker.ts), matching chat's SearchThread (search-thread.ts):
 * FTS5, LIKE substring scans, spell correction over mail_fts_vocab, and snippet extraction run against a read-only
 * WAL connection off the main thread. In-memory (`:memory:`) databases or a worker that fails to open fall back
 * transparently to the main thread.
 */
import type { Database } from 'bun:sqlite';
import { localMailSearch, type LocalMailSearchResult } from './search-core.ts';

const SLOTS = 2048;

export interface MailSearchAsk {
  input: string;
  limit: number;
  cursor: string | null;
  now: number;
}

export type MailSearchWorkerIn =
  | { t: 'open'; file: string; states: SharedArrayBuffer }
  | { t: 'hold'; gate: SharedArrayBuffer }
  | ({ t: 'search'; id: number } & MailSearchAsk);

export type MailSearchWorkerOut =
  | { t: 'opened' }
  | { t: 'broken'; error: string }
  | { t: 'holding' }
  | { t: 'done'; id: number; result: LocalMailSearchResult }
  | { t: 'failed'; id: number; error: string }
  | { t: 'skipped'; id: number };

/** A mail search called off before the worker started it because the request went away. */
export class MailSearchCalledOff extends Error {
  constructor() {
    super('the request went away');
  }
}

interface Waiting {
  ask: MailSearchAsk;
  resolve: (r: LocalMailSearchResult) => void;
  reject: (e: Error) => void;
  done: () => void;
}

export class MailSearchThread {
  private worker: Worker | null = null;
  private readonly states = new Int32Array(new SharedArrayBuffer(4 * SLOTS));
  private lastId = 0;
  private waiting = new Map<number, Waiting>();
  private broken: string | null = null;
  private stopped = false;
  /** For tests: the ids of the latest searches the worker ran, and of those it skipped. */
  readonly ran: number[] = [];
  readonly skipped: number[] = [];
  private holding: (() => void) | null = null;

  constructor(
    private d: {
      db: Database;
      file: string | null;
      addressesOf?: (who: string) => string[];
      log?: (line: string) => void;
    },
  ) {
    if (!d.file) this.broken = 'in-memory database';
  }

  get usingWorker(): boolean {
    return this.broken === null && !this.stopped;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get lastAsked(): number {
    return this.lastId;
  }

  search(ask: MailSearchAsk, o: { signal?: AbortSignal } = {}): Promise<LocalMailSearchResult> {
    if (this.stopped) return Promise.reject(new Error('mail search stopped'));
    if (o.signal?.aborted) return Promise.reject(new MailSearchCalledOff());
    if (this.broken) return Promise.resolve(this.here(ask));
    const id = this.nextId();
    if (id === null) return Promise.reject(new Error('too many mail searches in flight'));
    return new Promise<LocalMailSearchResult>((resolve, reject) => {
      const gone = () => this.callOff(id);
      o.signal?.addEventListener('abort', gone, { once: true });
      this.waiting.set(id, { ask, resolve, reject, done: () => o.signal?.removeEventListener('abort', gone) });
      Atomics.store(this.states, id % SLOTS, id);
      this.post({ t: 'search', id, ...ask });
    });
  }

  /** For tests: keeps the worker busy until the returned release function is called. */
  hold(): Promise<() => void> {
    if (this.broken || this.stopped) return Promise.reject(new Error(`mail search worker unavailable: ${this.stopped ? 'stopped' : this.broken}`));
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
    this.failAll(new Error('mail search stopped'));
  }

  private callOff(id: number) {
    if (Atomics.compareExchange(this.states, id % SLOTS, id, 0) !== id) return;
    this.settle(id)?.reject(new MailSearchCalledOff());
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

  private post(m: MailSearchWorkerIn) {
    if (this.stopped) return;
    this.worker ??= this.startWorker();
    this.worker.postMessage(m);
  }

  private startWorker(): Worker {
    const w = new Worker(new URL('./search-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    w.onmessage = (e: MessageEvent<MailSearchWorkerOut>) => this.heard(e.data);
    w.onerror = (e) => {
      this.d.log?.(`mail search: worker failed: ${e.message}`);
      if (this.worker === w) this.worker = null;
      this.failAll(new Error(`mail search worker failed: ${e.message}`));
    };
    w.postMessage({ t: 'open', file: this.d.file!, states: this.states.buffer as SharedArrayBuffer } satisfies MailSearchWorkerIn);
    return w;
  }

  private heard(m: MailSearchWorkerOut) {
    if (this.stopped) return;
    if (m.t === 'opened') return;
    if (m.t === 'holding') return void (this.holding?.(), (this.holding = null));
    if (m.t === 'broken') {
      this.broken = m.error;
      this.d.log?.(`mail search: no thread of its own (${m.error}); searching on the hub's thread`);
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

  private here(ask: MailSearchAsk): LocalMailSearchResult {
    return localMailSearch(this.d.db, ask.input, ask.limit, ask.cursor, { now: ask.now, addressesOf: this.d.addressesOf });
  }

  private failAll(e: Error) {
    for (const id of [...this.waiting.keys()]) {
      Atomics.store(this.states, id % SLOTS, 0);
      this.settle(id)?.reject(e);
    }
  }
}

const keep = (list: number[], id: number) => (list.push(id), list.length > 100 && list.shift());
