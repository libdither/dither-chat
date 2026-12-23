/**
 * Checkpoints off the hub's thread (docs/perf.md, "Checkpoints"). In WAL mode SQLite copies the log back into the
 * database file now and then. By default the connection whose commit takes the log past 1,000 pages does it, inside
 * that commit, with an fsync of the database file; on the live hub (1.4 GB, a busy disk) that held the hub's one
 * thread for 2 to 10 s after a burst of writes, under whatever happened to commit next (an adapter event, a flush).
 *
 * So the hub's connection does none (wal_autocheckpoint = 0), and a worker thread with a connection of its own runs a
 * passive checkpoint every `everyMs`: it copies what it can without waiting for anyone, and the log is written from
 * its start again once all of it is in. Nothing about what is kept or how safely changes: commits are as before. If
 * the worker stops, the hub's connection checkpoints again as SQLite would by default.
 */
import type { Database } from 'bun:sqlite';
import { reportError } from './errors.ts';

interface Checkpointer {
  /** Checkpoints done, and the longest one (ms, on the worker's thread). */
  readonly stats: { done: number; longestMs: number; failed: number };
  /** Resolves once the worker has closed its SQLite connection. */
  stop(): Promise<void>;
}

/** SQLite's own default: a checkpoint once the log passes this many pages. */
const DEFAULT_PAGES = 1000;

export function startCheckpointer(db: Database, file: string, o: { everyMs?: number; log?: (line: string) => void; onDone?: (r: { log: number; checkpointed: number }) => void } = {}): Checkpointer {
  const log = o.log ?? ((l) => console.error(l));
  const stats = { done: 0, longestMs: 0, failed: 0 };
  let restored = false;
  let terminating = false;
  const closed = Promise.withResolvers<void>();
  db.exec('PRAGMA wal_autocheckpoint = 0');
  const worker = new Worker(new URL('./checkpoint-worker.ts', import.meta.url).href);
  const restoreAutoCheckpoint = (why?: string) => {
    if (restored) return;
    restored = true;
    // A late worker error can arrive after the main connection has closed.
    let fallback = "the hub's connection checkpoints again";
    try {
      db.exec(`PRAGMA wal_autocheckpoint = ${DEFAULT_PAGES}`);
    } catch (error) {
      fallback = 'could not restore automatic checkpoints';
      reportError({ source: 'job', where: 'restore automatic checkpoints', error });
    }
    if (!why) return;
    log(`checkpoints: the worker ${why}; ${fallback}`);
    reportError({ source: 'job', where: 'checkpoint worker', name: 'Error', message: `the worker ${why}` });
  };
  worker.onmessage = (e: MessageEvent<{ t: 'done' | 'failed'; ms?: number; log?: number; checkpointed?: number; error?: string }>) => {
    if (e.data.t === 'done') {
      stats.done++;
      stats.longestMs = Math.max(stats.longestMs, e.data.ms ?? 0);
      o.onDone?.({ log: e.data.log ?? 0, checkpointed: e.data.checkpointed ?? 0 });
    } else {
      if (++stats.failed % 60 === 1) log(`checkpoints: ${e.data.error}`);
      reportError({ source: 'job', where: 'checkpoint', name: 'SQLiteError', message: e.data.error ?? 'failed' });
    }
  };
  worker.onerror = (e) => restoreAutoCheckpoint(`failed (${e.message})`);
  worker.addEventListener('close', () => {
    terminating = true;
    try {
      restoreAutoCheckpoint('stopped');
    } finally {
      closed.resolve();
    }
  });
  worker.postMessage({ file, everyMs: o.everyMs ?? 1000 });
  (worker as { unref?: () => void }).unref?.();
  return {
    stats,
    stop() {
      // terminate() only requests shutdown. The last writable connection can still unlink the WAL
      // and shared memory files while the caller is removing its data directory.
      if (!terminating) {
        terminating = true;
        // Startup rollback may have no other handle keeping Bun alive until the close event.
        (worker as { ref?: () => void }).ref?.();
        worker.terminate();
        restoreAutoCheckpoint();
      }
      return closed.promise;
    },
  };
}
