/**
 * Same person? worked out on a thread of its own (matches.ts): a read-only connection to the hub's database, one run
 * per message, incrementally updating history/tie rollups from `rollup_cache` and returning the snapshots for the
 * hub's main connection to persist.
 */
import { Database } from 'bun:sqlite';
import { runWithRollups } from './matches.ts';

declare const self: Worker;

let db: Database | null = null;

self.onmessage = (e: MessageEvent<{ file: string }>) => {
  try {
    db ??= new Database(e.data.file, { readonly: true });
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16384;');
    const { run, saves } = runWithRollups(db);
    postMessage({ t: 'done', run, saves });
  } catch (err) {
    postMessage({ t: 'failed', error: String((err as Error)?.message ?? err) });
  }
};
