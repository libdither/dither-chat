/**
 * Mail search on a thread of its own (mail/search-thread.ts): opens the hub's SQLite database read-only and executes
 * FTS5 / LIKE / spell-fix mail searches off the hub's event loop.
 */
import { Database } from 'bun:sqlite';
import { localMailSearch } from './search-core.ts';
import type { MailSearchWorkerIn, MailSearchWorkerOut } from './search-thread.ts';

declare const self: Worker;

let db: Database | null = null;
let states: Int32Array | null = null;

self.onmessage = (e: MessageEvent<MailSearchWorkerIn>) => {
  const m = e.data;
  if (m.t === 'open') {
    try {
      db = new Database(m.file, { readonly: true, strict: true });
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16384;');
      states = new Int32Array(m.states);
      postMessage({ t: 'opened' } satisfies MailSearchWorkerOut);
    } catch (err) {
      postMessage({ t: 'broken', error: String((err as Error)?.message ?? err) } satisfies MailSearchWorkerOut);
    }
    return;
  }
  if (m.t === 'hold') {
    postMessage({ t: 'holding' } satisfies MailSearchWorkerOut);
    Atomics.wait(new Int32Array(m.gate), 0, 0);
    return;
  }
  if (!db || !states) return;
  if (Atomics.compareExchange(states, m.id % states.length, m.id, -m.id) !== m.id) {
    postMessage({ t: 'skipped', id: m.id } satisfies MailSearchWorkerOut);
    return;
  }
  const conn = db;
  try {
    const result = conn.transaction(() => localMailSearch(conn, m.input, m.limit, m.cursor, { now: m.now }))();
    postMessage({ t: 'done', id: m.id, result } satisfies MailSearchWorkerOut);
  } catch (err) {
    postMessage({ t: 'failed', id: m.id, error: String((err as Error)?.message ?? err) } satisfies MailSearchWorkerOut);
  }
};

self.addEventListener('close', () => {
  try {
    db?.close();
  } catch {}
});
