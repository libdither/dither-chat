/**
 * The people graph's closeness and shared attention-time worked out on dedicated worker threads (closeness.ts,
 * attention-time.ts): a read-only connection to the hub's database, incrementally updating from `rollup_cache` past
 * its rowid watermark and returning the updated snapshot for the hub's main connection to persist.
 */
import { Database } from 'bun:sqlite';
import { attentionTimeIncremental } from './attention-time.ts';
import { closenessIncremental } from './closeness.ts';
import { packRollup } from './rollup-cache.ts';

declare const self: Worker;

let db: Database | null = null;

self.onmessage = (e: MessageEvent<{ file: string; kind?: 'closeness' | 'time' }>) => {
  try {
    if (!db) {
      db = new Database(e.data.file, { readonly: true });
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -4096;');
    }
    if (e.data.kind === 'time') {
      const { run, save } = attentionTimeIncremental(db);
      const packed = save ? packRollup(save.key, save.version, save.watermark, save.data) : null;
      postMessage({ t: 'done', kind: 'time', run, packed }, packed ? [packed.blob.buffer] : []);
    } else {
      const { run, save } = closenessIncremental(db);
      const packed = save ? packRollup(save.key, save.version, save.watermark, save.data) : null;
      postMessage({ t: 'done', kind: 'closeness', run, packed }, packed ? [packed.blob.buffer] : []);
    }
    try {
      db.exec('PRAGMA shrink_memory;');
    } catch {}
  } catch (err) {
    postMessage({ t: 'failed', kind: e.data.kind ?? 'closeness', error: String((err as Error)?.message ?? err) });
  }
};

self.addEventListener('close', () => {
  try {
    db?.close();
  } catch {}
  db = null;
});
