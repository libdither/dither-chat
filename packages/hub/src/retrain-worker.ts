/**
 * The worker behind RetrainThread (retrain.ts): opens the hub database read-only for a single `gatherOutcomes` pass
 * per cycle and runs `train` / `trainAttn` off the hub's event loop.
 */
import { Database } from 'bun:sqlite';
import { train } from './learn.ts';
import { trainAttn } from './loudness.ts';
import { gatherImplicitOnce } from './retrain-core.ts';
import type { RetrainWorkerIn, RetrainWorkerOut } from './retrain.ts';

declare const self: Worker;
const send = (m: RetrainWorkerOut) => self.postMessage(m);

let db: Database | null = null;

self.onmessage = (e: MessageEvent<RetrainWorkerIn>) => {
  const m = e.data;
  if (m.t === 'open') {
    try {
      db = new Database(m.file, { readonly: true, strict: true });
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16384;');
      send({ t: 'opened' });
    } catch (err) {
      send({ t: 'broken', error: (err as Error).message });
    }
    return;
  }
  if (m.t === 'hold') {
    send({ t: 'holding' });
    Atomics.wait(new Int32Array(m.gate), 0, 0);
    return;
  }
  if (m.t === 'gather') {
    if (!db) return send({ t: 'failed', id: m.id, error: 'database not open' });
    try {
      const result = gatherImplicitOnce(db, m.now, { votes: m.votes, loud: m.loud });
      send({ t: 'gathered', id: m.id, result });
    } catch (err) {
      send({ t: 'failed', id: m.id, error: (err as Error).message });
    }
    return;
  }
  if (m.t === 'trainVotes') {
    try {
      const model = train(m.examples, new Set(m.rejected));
      send({ t: 'trainedVotes', id: m.id, model });
    } catch (err) {
      send({ t: 'failed', id: m.id, error: (err as Error).message });
    }
    return;
  }
  if (m.t === 'trainLoud') {
    try {
      const model = trainAttn(m.examples, new Set(m.rejected), m.now);
      send({ t: 'trainedLoud', id: m.id, model });
    } catch (err) {
      send({ t: 'failed', id: m.id, error: (err as Error).message });
    }
  }
};

self.addEventListener('close', () => {
  try {
    db?.close();
  } catch {}
  db = null;
});
