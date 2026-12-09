/**
 * Off-main-thread & debounced ML retraining (retrain.ts, votes.ts, loudlearn.ts):
 * - `dailyRetrain(votes, loud)` runs `gatherOutcomes` ONCE per cycle even when both models are due;
 * - concurrent `dailyRetrain` calls coalesce without duplicate outcome scans;
 * - rapid per-click feedback retrains (`{ defer: true }`) do not block the caller and coalesce into a single fit;
 * - `stop()` cleanly cancels pending debounced and in-flight worker fits;
 * - `:memory:` databases fall back transparently to async main-thread execution.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityStore } from '../src/activity.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { mediaSigner } from '../src/mediasign.ts';
import { dailyRetrain } from '../src/retrain.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { TriageVotes } from '../src/votes.ts';
import { memTempDir } from './fixtures/memdir.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {}
  }
});

async function setupWorld(file: string) {
  const store = new Store(file, mediaSigner('s'));
  const activity = new ActivityStore(store);
  const triage = new Triage(store, activity);
  const votes = new TriageVotes(store, triage);
  const loud = new LoudLearner(store);
  triage.loud = loud;
  cleanups.push(() => {
    votes.stop();
    loud.stop();
    store.db.close();
  });

  const acc = store.createAccount({ id: 'acc_rt', network: 'signal', label: 'Signal', color: '#336699', adapter: 'demo' });
  store.ingest(acc, { t: 'identity', identity: { nativeId: 'self-1', displayName: 'Me' } });
  store.ingest(acc, { t: 'identity', identity: { nativeId: 'peer-1', displayName: 'Rowan' } });
  const selfId = store.one<{ id: string }>(`SELECT id FROM identity WHERE native_id = 'self-1'`)!.id;
  store.db.query('UPDATE account SET self_identity = ? WHERE id = ?').run(selfId, acc.id);
  store.ingest(acc, {
    t: 'conversation',
    conversation: { nativeId: 'dm-1', shape: 'direct', name: 'Rowan', participants: ['self-1', 'peer-1'] },
  });

  const now = 1_750_000_000_000;
  const msgIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const ts = now - (6 - i) * HOUR;
    store.ingest(acc, {
      t: 'message',
      message: { nativeId: `m-${i}`, conversation: 'dm-1', author: 'peer-1', ts, body: `check message ${i}` },
    });
    const mid = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = ?`, `m-${i}`)!.id;
    msgIds.push(mid);
    const dec = await triage.decide(mid, ts);
    if (dec) {
      store.setTriage(mid, { decision: dec.decision, score: dec.score, reasons: dec.reasons, decidedBy: dec.decidedBy, probs: dec.probs, loud: dec.loud }, dec.facts);
    }
  }
  // Reply to the earliest message so gatherOutcomes produces a real implicit outcome.
  store.ingest(acc, {
    t: 'message',
    message: { nativeId: 'm-reply', conversation: 'dm-1', author: 'self-1', ts: now - 5 * HOUR - 30 * 60_000, body: 'on it' },
  });
  return { store, triage, votes, loud, msgIds, now };
}

describe('off-main-thread ML retraining', () => {
  test('dailyRetrain computes gatherOutcomes ONCE per cycle on worker thread and coalesces concurrent calls', async () => {
    const dir = memTempDir('dither-retrain-worker-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { votes, loud, now } = await setupWorld(join(dir, 'hub.sqlite'));

    expect(votes.retrain).toBe(loud.retrain);
    expect(votes.retrain.usingWorker).toBe(true);
    expect(votes.dailyDue(now)).toBe(true);
    expect(loud.dailyDue(now)).toBe(true);

    // Concurrent calls coalesce into a single outcome pass and a single fit per model.
    const [r1, r2] = await Promise.all([dailyRetrain(votes, loud, now), dailyRetrain(votes, loud, now)]);
    expect(r1).toEqual({ gathered: true, votes: true, loud: true });
    expect(r2).toEqual({ gathered: true, votes: true, loud: true });
    expect(votes.retrain.gatherCount).toBe(1);
    expect(votes.retrain.trainCount).toBe(2);
    expect(votes.dailyDue(now)).toBe(false);
    expect(loud.dailyDue(now)).toBe(false);

    // Another tick before 24h is a no-op with zero extra outcome scans.
    const r3 = await dailyRetrain(votes, loud, now + HOUR);
    expect(r3).toEqual({ gathered: false, votes: false, loud: false });
    expect(votes.retrain.gatherCount).toBe(1);

    // Next day runs gatherOutcomes once again for both learners.
    const r4 = await dailyRetrain(votes, loud, now + DAY + 1000);
    expect(r4).toEqual({ gathered: true, votes: true, loud: true });
    expect(votes.retrain.gatherCount).toBe(2);
  });

  test('rapid per-click feedback retrains debounce and coalesce into one off-main-thread fit', async () => {
    const dir = memTempDir('dither-retrain-debounce-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { votes, loud, msgIds, now } = await setupWorld(join(dir, 'hub.sqlite'));
    // Prime implicit caches via daily retrain so clicks only run training fits.
    await dailyRetrain(votes, loud, now);
    const trainsBefore = votes.retrain.trainCount;
    const gathersBefore = votes.retrain.gatherCount;

    votes.debounceMs = 60_000;
    loud.debounceMs = 60_000;

    // 5 rapid clicks return immediately without fitting synchronously.
    for (let i = 0; i < 5; i++) {
      const r = votes.mark(msgIds[i], { alert: i % 2 === 0 }, now + i * 10, { defer: true });
      expect(r.marks.alert).toBe(i % 2 === 0);
      expect(r.policy.votes).toBe(i + 1);
      loud.fromMark(msgIds[i], { alert: i % 2 === 0 }, now + i * 10, { defer: true });
    }
    // No fits have run yet during the debounce window.
    expect(votes.retrain.trainCount).toBe(trainsBefore);
    expect(votes.retrain.gatherCount).toBe(gathersBefore);

    // Flushing triggers ONE coalesced fit per learner (2 total, not 10!).
    await Promise.all([votes.flushLearn(), loud.flushLearn()]);
    expect(votes.retrain.trainCount).toBe(trainsBefore + 2);
    expect(votes.retrain.gatherCount).toBe(gathersBefore);
    expect(votes.view(now + 100).votes).toBe(5);
  });

  test('stop() cancels pending debounced and in-flight worker retrains cleanly', async () => {
    const dir = memTempDir('dither-retrain-stop-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { votes, loud, msgIds, now } = await setupWorld(join(dir, 'hub.sqlite'));

    const release = await votes.retrain.hold();
    votes.debounceMs = 0;
    const pending = votes.learnAsync('a mark', now);
    loud.mark = null;
    loud.answer({ messageId: msgIds[0], answer: 'quieter', source: 'sheet' }, now, { defer: true });

    // Stopping cancels both the in-flight worker job and the debounced timer without throwing.
    votes.stop();
    loud.stop();
    release();
    await pending;
    expect(votes.retrain.isStopped).toBe(true);
  });

  test(':memory: database falls back transparently to async off-handler execution', async () => {
    const { votes, loud, msgIds, now } = await setupWorld(':memory:');
    expect(votes.retrain.usingWorker).toBe(false);

    const res = await dailyRetrain(votes, loud, now);
    expect(res).toEqual({ gathered: true, votes: true, loud: true });
    expect(votes.retrain.gatherCount).toBe(1);
    expect(votes.retrain.trainCount).toBe(2);

    const trainsBefore = votes.retrain.trainCount;
    votes.debounceMs = 60_000;
    votes.mark(msgIds[0], { alert: true }, now + 50, { defer: true });
    votes.mark(msgIds[1], { less: true }, now + 60, { defer: true });
    expect(votes.retrain.trainCount).toBe(trainsBefore);
    await votes.flushLearn();
    expect(votes.retrain.trainCount).toBe(trainsBefore + 1);
  });
});
