import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { FITTED_AT } from '../src/calfeed.ts';
import { seedDemoCalibration } from '../src/demo-calibration.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

test('the demo keeps its past answer without triggering a refit on the first minute tick', async () => {
  const dir = memTempDir('demo-calibration-');
  const store = new Store(join(dir, 'hub.sqlite'), () => null);
  const loud = new LoudLearner(store);
  try {
    const acc = store.createAccount({ network: 'signal', label: 'Demo', color: '#000', adapter: 'signal' });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann', 'me'] } });
    const triage = new Triage(store);
    triage.loud = loud;
    triage.judge = async () => 0.6;
    const now = Date.now();
    const hour = 60 * 60_000;
    // Enough decisions for the calibration scenes and the marks that fit the model.
    for (let i = 0; i < FITTED_AT + 10; i++) {
      const nativeId = `m${i}`;
      const ts = now - 5 * hour - i * 60_000;
      store.ingest(acc, { t: 'message', message: { nativeId, conversation: 'dm', author: 'ann', ts, body: 'Are you coming?' }, live: true });
      const { id } = store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!;
      const d = (await triage.decide(id, ts))!;
      store.setTriage(id, d, d.facts);
    }
    expect(seedDemoCalibration(store.db, loud, loud.prefs(), now)).toBe(true);
    expect(store.raw("SELECT at FROM attn_answer WHERE source = 'feed'")).toEqual([{ at: now - 36 * hour }]);
    expect(loud.dailyDue(now + 60_000)).toBe(false);
    expect(loud.dailyDue(now + 25 * hour)).toBe(false); // Live decay needs no daily fit.
  } finally {
    loud.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
