/**
 * Same person? worked out on a thread of its own (matches.ts): a read-only connection to the hub's database, one run
 * per message, incrementally updating history/tie rollups from `rollup_cache` and returning the snapshots for the
 * hub's main connection to persist.
 */
import { Database } from 'bun:sqlite';
import { runWithRollups } from './matches.ts';
import { packRollup } from './rollup-cache.ts';

declare const self: Worker;

const MATCHES_LAST_KEY = 'same_matches_last';
const MATCHES_LAST_VER = 1;

let db: Database | null = null;

self.onmessage = (e: MessageEvent<{ file: string }>) => {
  try {
    if (!db) {
      db = new Database(e.data.file, { readonly: true });
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -4096;');
    }
    const { run, saves } = runWithRollups(db);
    const now = Date.now();
    const packed = [
      ...saves.map((s) => packRollup(s.key, s.version, s.watermark, s.data)),
      packRollup(MATCHES_LAST_KEY, MATCHES_LAST_VER, { at: now }, run),
    ];
    const transfers = packed.map((p) => p.blob.buffer);
    postMessage({ t: 'done', run, packed, at: now }, transfers);
    try {
      db.exec('PRAGMA shrink_memory;');
    } catch {}
  } catch (err) {
    postMessage({ t: 'failed', error: String((err as Error)?.message ?? err) });
  }
};

self.addEventListener('close', () => {
  try {
    db?.close();
  } catch {}
  db = null;
});
