/**
 * The people graph's closeness and shared attention-time worked out on dedicated worker threads (closeness.ts,
 * attention-time.ts): a read-only connection to the hub's database, incrementally updating from `rollup_cache` past
 * its rowid watermark and returning the updated snapshot for the hub's main connection to persist.
 */
import { Database } from 'bun:sqlite';
import { attentionTimeIncremental } from './attention-time.ts';
import { closenessIncremental } from './closeness.ts';

declare const self: Worker;

let db: Database | null = null;

self.onmessage = (e: MessageEvent<{ file: string; kind?: 'closeness' | 'time' }>) => {
  try {
    db ??= new Database(e.data.file, { readonly: true });
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16384;');
    if (e.data.kind === 'time') {
      const { run, save } = attentionTimeIncremental(db);
      postMessage({ t: 'done', kind: 'time', run, save });
    } else {
      const { run, save } = closenessIncremental(db);
      postMessage({ t: 'done', kind: 'closeness', run, save });
    }
  } catch (err) {
    postMessage({ t: 'failed', kind: e.data.kind ?? 'closeness', error: String((err as Error)?.message ?? err) });
  }
};
