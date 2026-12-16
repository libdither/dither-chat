/**
 * Off-main-thread ML retraining (retrain-worker.ts): shares one read-only worker across TriageVotes and LoudLearner
 * so `gatherOutcomes` runs once per daily cycle and model fitting (`train`, `trainAttn`) never blocks HTTP feedback
 * handlers or the hub event loop. In-memory (`:memory:`) databases fall back to async macrotask-yielded execution.
 */
import type { Database } from 'bun:sqlite';
import { train, type Example, type Model } from './learn.ts';
import { trainAttn, type AttnExample, type AttnModel } from './loudness.ts';
import { gatherImplicitOnce, type GatheredImplicit } from './retrain-core.ts';
import { dbFilePath, type Store } from './store.ts';

export type RetrainWorkerIn =
  | { t: 'open'; file: string }
  | { t: 'hold'; gate: SharedArrayBuffer }
  | { t: 'gather'; id: number; now: number; votes: boolean; loud: boolean }
  | { t: 'trainVotes'; id: number; examples: Example[]; rejected: string[] }
  | { t: 'trainLoud'; id: number; examples: AttnExample[]; rejected: string[]; now: number };

export type RetrainWorkerOut =
  | { t: 'opened' }
  | { t: 'broken'; error: string }
  | { t: 'holding' }
  | { t: 'gathered'; id: number; result: GatheredImplicit }
  | { t: 'trainedVotes'; id: number; model: Model }
  | { t: 'trainedLoud'; id: number; model: AttnModel }
  | { t: 'failed'; id: number; error: string };

/** Raised when a pending retrain job is cancelled by shutdown. */
export class RetrainStopped extends Error {
  constructor() {
    super('retrain stopped');
  }
}

/** True when an error is SQLite rejecting an operation on a closed database handle during teardown. */
export function isClosedDbError(e: unknown): boolean {
  if (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'SQLITE_MISUSE') return true;
  const msg = typeof e === 'object' && e !== null && 'message' in e ? String((e as { message?: unknown }).message ?? '') : String(e ?? '');
  return /\bSQLITE_MISUSE\b|database.*closed|cannot use a closed database|closed database/i.test(msg);
}

type Job =
  | { kind: 'gather'; now: number; votes: boolean; loud: boolean; resolve: (r: GatheredImplicit) => void; reject: (e: Error) => void }
  | { kind: 'trainVotes'; examples: Example[]; rejected: string[]; resolve: (m: Model) => void; reject: (e: Error) => void }
  | { kind: 'trainLoud'; examples: AttnExample[]; rejected: string[]; now: number; resolve: (m: AttnModel) => void; reject: (e: Error) => void };

const yieldTurn = () => new Promise<void>((r) => setImmediate(r));

export class RetrainThread {
  private worker: Worker | null = null;
  private workerIdle: Timer | null = null;
  private lastId = 0;
  private waiting = new Map<number, Job>();
  private broken: string | null = null;
  private stopped = false;
  private holding: (() => void) | null = null;
  /** Number of `gatherOutcomes` passes executed through this coordinator (for tests & observability). */
  gatherCount = 0;
  /** Number of off-main-thread / async fits completed through this coordinator. */
  trainCount = 0;
  /** Active daily retrain promise, coalescing overlapping 60 s ticks. */
  private dailyBusy: Promise<DailyRetrainResult> | null = null;

  constructor(private d: { db: Database; file: string | null; log?: (line: string) => void }) {
    if (!d.file) this.broken = 'in-memory database';
  }

  get usingWorker(): boolean {
    return this.broken === null && !this.stopped;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Runs a single `gatherOutcomes` pass for votes and/or loudness off the main thread. */
  async gatherImplicit(now: number, want: { votes: boolean; loud: boolean }): Promise<GatheredImplicit> {
    if (this.stopped) throw new RetrainStopped();
    if (!want.votes && !want.loud) return { votesImplicit: [], loudImplicit: [] };
    if (this.broken) {
      await yieldTurn();
      if (this.stopped) throw new RetrainStopped();
      this.gatherCount++;
      return gatherImplicitOnce(this.d.db, now, want);
    }
    const id = ++this.lastId;
    return new Promise<GatheredImplicit>((resolve, reject) => {
      this.waiting.set(id, { kind: 'gather', now, votes: want.votes, loud: want.loud, resolve, reject });
      this.post({ t: 'gather', id, now, votes: want.votes, loud: want.loud });
    });
  }

  /** Fits the triage-votes model off the main thread. */
  async trainVotes(examples: Example[], rejected: readonly string[]): Promise<Model> {
    if (this.stopped) throw new RetrainStopped();
    const rej = [...rejected];
    if (this.broken) {
      await yieldTurn();
      if (this.stopped) throw new RetrainStopped();
      this.trainCount++;
      return train(examples, new Set(rej));
    }
    const id = ++this.lastId;
    return new Promise<Model>((resolve, reject) => {
      this.waiting.set(id, { kind: 'trainVotes', examples, rejected: rej, resolve, reject });
      this.post({ t: 'trainVotes', id, examples, rejected: rej });
    });
  }

  /** Fits the loudness model off the main thread. */
  async trainLoud(examples: AttnExample[], rejected: readonly string[], now: number): Promise<AttnModel> {
    if (this.stopped) throw new RetrainStopped();
    const rej = [...rejected];
    if (this.broken) {
      await yieldTurn();
      if (this.stopped) throw new RetrainStopped();
      this.trainCount++;
      return trainAttn(examples, new Set(rej), now);
    }
    const id = ++this.lastId;
    return new Promise<AttnModel>((resolve, reject) => {
      this.waiting.set(id, { kind: 'trainLoud', examples, rejected: rej, now, resolve, reject });
      this.post({ t: 'trainLoud', id, examples, rejected: rej, now });
    });
  }

  /** For tests: keeps the worker busy until the returned release function is called. */
  hold(): Promise<() => void> {
    if (this.broken || this.stopped) return Promise.reject(new Error(`retrain worker unavailable: ${this.stopped ? 'stopped' : this.broken}`));
    const gate = new SharedArrayBuffer(4);
    const release = () => (Atomics.store(new Int32Array(gate), 0, 1), Atomics.notify(new Int32Array(gate), 0));
    return new Promise((resolve) => {
      this.holding = () => resolve(release);
      this.post({ t: 'hold', gate });
    });
  }

  /** Coalesced daily retrain: computes `gatherOutcomes` once for both models when either is due. */
  runDaily(votes: DailyVotesTarget | null, loud: DailyLoudTarget | null, now = Date.now()): Promise<DailyRetrainResult> {
    if (this.stopped) return Promise.resolve({ gathered: false, votes: false, loud: false });
    if (this.dailyBusy) return this.dailyBusy;
    const needVotes = votes?.dailyDue(now) ?? false;
    const needLoud = loud?.dailyDue(now) ?? false;
    if (!needVotes && !needLoud) return Promise.resolve({ gathered: false, votes: false, loud: false });
    const run = (async (): Promise<DailyRetrainResult> => {
      try {
        const gathered = await this.gatherImplicit(now, { votes: needVotes, loud: needLoud });
        if (this.stopped) return { gathered: false, votes: false, loud: false };
        if (needVotes && votes) votes.setImplicitCache(now, gathered.votesImplicit);
        if (needLoud && loud) loud.setImplicitCache(now, gathered.loudImplicit);
        const tasks: Promise<void>[] = [];
        if (needVotes && votes) tasks.push(votes.learnAsync('daily', now, { skipImplicitGather: true }));
        if (needLoud && loud) tasks.push(loud.learnAsync(now, { daily: true, skipImplicitGather: true }));
        await Promise.all(tasks);
        return { gathered: true, votes: needVotes, loud: needLoud };
      } catch (e) {
        if (e instanceof RetrainStopped) return { gathered: false, votes: false, loud: false };
        throw e;
      }
    })().finally(() => {
      if (this.dailyBusy === run) this.dailyBusy = null;
    });
    this.dailyBusy = run;
    return run;
  }

  stop() {
    this.stopped = true;
    if (this.workerIdle) {
      clearTimeout(this.workerIdle);
      this.workerIdle = null;
    }
    this.worker?.terminate();
    this.worker = null;
    this.holding = null;
    this.failAll(new RetrainStopped());
  }

  private scheduleWorkerIdle() {
    if (this.workerIdle) clearTimeout(this.workerIdle);
    if (!this.worker || this.stopped || this.waiting.size > 0 || this.holding) return;
    this.workerIdle = setTimeout(() => {
      this.workerIdle = null;
      if (this.worker && this.waiting.size === 0 && !this.holding) {
        this.worker.terminate();
        this.worker = null;
      }
    }, 5_000);
    (this.workerIdle as { unref?: () => void }).unref?.();
  }

  private post(m: RetrainWorkerIn) {
    if (this.workerIdle) {
      clearTimeout(this.workerIdle);
      this.workerIdle = null;
    }
    this.worker ??= this.startWorker();
    this.worker.postMessage(m);
  }

  private startWorker(): Worker {
    const w = new Worker(new URL('./retrain-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    w.onmessage = (e: MessageEvent<RetrainWorkerOut>) => this.heard(e.data);
    w.onerror = (e) => {
      this.d.log?.(`retrain: worker failed: ${e.message}`);
      if (this.worker === w) this.worker = null;
      this.failAll(new Error(`retrain worker failed: ${e.message}`));
    };
    w.postMessage({ t: 'open', file: this.d.file! } satisfies RetrainWorkerIn);
    return w;
  }

  private heard(m: RetrainWorkerOut) {
    if (m.t === 'opened') return;
    if (m.t === 'holding') return void (this.holding?.(), (this.holding = null));
    if (m.t === 'broken') {
      this.broken = m.error;
      this.d.log?.(`retrain: no thread of its own (${m.error}); running async on hub thread`);
      this.worker?.terminate();
      this.worker = null;
      for (const [id, job] of [...this.waiting]) {
        this.waiting.delete(id);
        this.runFallback(job);
      }
      return;
    }
    const job = this.waiting.get(m.id);
    if (!job) return;
    this.waiting.delete(m.id);
    this.scheduleWorkerIdle();
    if (m.t === 'failed') return job.reject(new Error(m.error));
    if (m.t === 'gathered' && job.kind === 'gather') {
      this.gatherCount++;
      return job.resolve(m.result);
    }
    if (m.t === 'trainedVotes' && job.kind === 'trainVotes') {
      this.trainCount++;
      return job.resolve(m.model);
    }
    if (m.t === 'trainedLoud' && job.kind === 'trainLoud') {
      this.trainCount++;
      return job.resolve(m.model);
    }
  }

  private runFallback(job: Job) {
    void yieldTurn().then(() => {
      if (this.stopped) return job.reject(new RetrainStopped());
      try {
        if (job.kind === 'gather') {
          this.gatherCount++;
          job.resolve(gatherImplicitOnce(this.d.db, job.now, { votes: job.votes, loud: job.loud }));
        } else if (job.kind === 'trainVotes') {
          this.trainCount++;
          job.resolve(train(job.examples, new Set(job.rejected)));
        } else {
          this.trainCount++;
          job.resolve(trainAttn(job.examples, new Set(job.rejected), job.now));
        }
      } catch (e) {
        job.reject(e as Error);
      }
    });
  }

  private failAll(e: Error) {
    for (const [id, job] of [...this.waiting]) {
      this.waiting.delete(id);
      job.reject(e);
    }
  }
}

interface DailyVotesTarget {
  readonly retrain: RetrainThread;
  dailyDue(now?: number): boolean;
  setImplicitCache(at: number, examples: Example[]): void;
  learnAsync(reason: string, now?: number, o?: { skipImplicitGather?: boolean }): Promise<void>;
}

interface DailyLoudTarget {
  readonly retrain: RetrainThread;
  dailyDue(now?: number): boolean;
  setImplicitCache(at: number, examples: AttnExample[]): void;
  learnAsync(now?: number, o?: { daily?: boolean; skipImplicitGather?: boolean }): Promise<void>;
}

interface DailyRetrainResult {
  gathered: boolean;
  votes: boolean;
  loud: boolean;
}

const byStore = new WeakMap<Store, { thread: RetrainThread; refs: number }>();

/** Acquires the shared RetrainThread for a Store so TriageVotes and LoudLearner share one worker and outcome pass. */
export function acquireRetrainThread(store: Store): RetrainThread {
  const existing = byStore.get(store);
  if (existing && !existing.thread.isStopped) {
    existing.refs++;
    return existing.thread;
  }
  const thread = new RetrainThread({ db: store.db, file: dbFilePath(store.db) });
  byStore.set(store, { thread, refs: 1 });
  return thread;
}

/** Releases a caller's hold on the Store's shared RetrainThread, terminating its worker when the last holder stops. */
export function releaseRetrainThread(store: Store, thread: RetrainThread) {
  const entry = byStore.get(store);
  if (!entry || entry.thread !== thread) {
    thread.stop();
    return;
  }
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0) {
    entry.thread.stop();
    byStore.delete(store);
  }
}

/**
 * Runs the daily retrain for triage votes and loudness together, computing `gatherOutcomes` once when either model is
 * due and fitting off the main thread.
 */
export function dailyRetrain(votes: DailyVotesTarget | null, loud: DailyLoudTarget | null, now = Date.now()): Promise<DailyRetrainResult> {
  const thread = votes?.retrain ?? loud?.retrain;
  if (!thread) return Promise.resolve({ gathered: false, votes: false, loud: false });
  return thread.runDaily(votes, loud, now);
}
