/**
 * GET /api/bootstrap on a thread of its own (bootstrap-thread.ts, docs/writer-thread.md): a read-only Store on the
 * hub's SQLite database builds the heavy snapshot tables (conversations, identities, persons, spaces, edges, folders,
 * prefs, categories, rules, reaction usage, requests, and the snapshot's journal position) inside one read transaction
 * and posts the result back for the main thread to merge live overlays onto.
 */
import { requestViews } from './add.ts';
import { readSyncPosition, type BootstrapWorkerIn, type BootstrapWorkerOut } from './bootstrap-thread.ts';
import { mediaSigner } from './mediasign.ts';
import { Store } from './store.ts';

declare const self: Worker;

let store: Store | null = null;
let states: Int32Array | null = null;

self.onmessage = (e: MessageEvent<BootstrapWorkerIn>) => {
  const m = e.data;
  if (m.t === 'open') {
    try {
      const media = m.media === 'signed' ? mediaSigner(m.secret) : () => null;
      store = new Store(m.file, media, { reader: true });
      store.db.exec('PRAGMA busy_timeout = 5000');
      states = new Int32Array(m.states);
      postMessage({ t: 'opened' } satisfies BootstrapWorkerOut);
    } catch (err) {
      postMessage({ t: 'broken', error: String((err as Error)?.message ?? err) } satisfies BootstrapWorkerOut);
    }
    return;
  }
  if (m.t === 'hold') {
    postMessage({ t: 'holding' } satisfies BootstrapWorkerOut);
    Atomics.wait(new Int32Array(m.gate), 0, 0);
    return;
  }
  if (!store || !states) return;
  if (Atomics.compareExchange(states, m.id % states.length, m.id, -m.id) !== m.id) {
    postMessage({ t: 'skipped', id: m.id } satisfies BootstrapWorkerOut);
    return;
  }
  const s = store;
  try {
    // One read transaction: every table and the reported sync position see the exact same WAL snapshot.
    const result = s.db.transaction(() => {
      s.beforeRead();
      return {
        boot: s.bootstrap({ edgesInConversations: m.edgesInConversations, skipLiveOverlays: true }),
        requests: requestViews(s),
        sync: readSyncPosition(s),
      };
    })();
    postMessage({ t: 'done', id: m.id, result } satisfies BootstrapWorkerOut);
  } catch (err) {
    postMessage({ t: 'failed', id: m.id, error: String((err as Error)?.message ?? err) } satisfies BootstrapWorkerOut);
  }
};

self.addEventListener('close', () => {
  try {
    store?.db.close();
  } catch {}
});
