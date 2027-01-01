/**
 * Off-main-thread & debounced ML retraining (retrain.ts, votes.ts, loudlearn.ts):
 * - `dailyRetrain(votes, loud)` runs `gatherOutcomes` ONCE per cycle even when both models are due;
 * - concurrent `dailyRetrain` calls coalesce without duplicate outcome scans;
 * - rapid per-click feedback retrains (`{ defer: true }`) do not block the caller and coalesce into a single fit;
 * - `stop()` cleanly cancels pending debounced and in-flight worker fits;
 * - `:memory:` databases fall back transparently to async main-thread execution.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { ActivityStore } from '../src/activity.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { mediaSigner } from '../src/mediasign.ts';
import { dailyRetrain, isClosedDbError } from '../src/retrain.ts';
import { HubServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Supervisor } from '../src/supervisor.ts';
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
  const loud = new LoudLearner(store, undefined, true);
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

  test('stop() persists dirty state for pending debounced and in-flight retrains so restart refits immediately', async () => {
    const dir = memTempDir('dither-retrain-dirty-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'hub.sqlite');
    const { store, triage, votes, loud, msgIds, now } = await setupWorld(file);

    // 1. Complete an initial fit so both models have a recent learnedAt and are not due.
    await dailyRetrain(votes, loud, now);
    expect(votes.dailyDue(now + 1000)).toBe(false);
    expect(loud.dailyDue(now + 1000)).toBe(false);

    // 2. Clean stop with no pending retrain preserves non-due state across restart.
    votes.stop();
    loud.stop();
    const votesClean = new TriageVotes(store, triage);
    const loudClean = new LoudLearner(store, undefined, true);
    cleanups.push(() => {
      votesClean.stop();
      loudClean.stop();
    });
    expect(votesClean.dailyDue(now + 1000)).toBe(false);
    expect(loudClean.dailyDue(now + 1000)).toBe(false);

    // 3. Queue a debounced mark on votes and an in-flight learn on loud, then stop before either commits.
    votesClean.debounceMs = 60_000;
    votesClean.mark(msgIds[0], { alert: true }, now + 2000, { defer: true });
    loudClean.mark = null;
    const release = await loudClean.retrain.hold();
    loudClean.answer({ messageId: msgIds[0], answer: 'quieter', source: 'sheet' }, now + 2000, { defer: true });
    const loudInFlight = loudClean.learnAsync(now + 2000);

    votesClean.stop();
    loudClean.stop();
    release();
    await loudInFlight;

    // 4. Simulate hub restart on the same SQLite store: both learners immediately see dirty state and refit on tick 1.
    const triageAfter = new Triage(store);
    const votesAfter = new TriageVotes(store, triageAfter);
    const loudAfter = new LoudLearner(store, undefined, true);
    triageAfter.loud = loudAfter;
    cleanups.push(() => {
      votesAfter.stop();
      loudAfter.stop();
    });
    expect(votesAfter.dailyDue(now + 3000)).toBe(true);
    expect(loudAfter.dailyDue(now + 3000)).toBe(true);

    const refit = await dailyRetrain(votesAfter, loudAfter, now + 3000);
    expect(refit).toEqual({ gathered: true, votes: true, loud: true });
    expect(votesAfter.dailyDue(now + 4000)).toBe(false);
    expect(loudAfter.dailyDue(now + 4000)).toBe(false);
    expect(votesAfter.view(now + 4000).votes).toBe(1);
    expect(votesAfter.view(now + 4000).learnedAt).toBe(now + 3000);
  });

  test('deferred mark invokes onLearned and broadcasts updated triagePolicy over WS; HubServer.stop() leaves caller-owned learners running', async () => {
    const dir = memTempDir('dither-retrain-policy-ws-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { store, triage, votes, loud, msgIds, now } = await setupWorld(join(dir, 'hub.sqlite'));
    await dailyRetrain(votes, loud, now);

    const learnedEvents: P.TriagePolicyView[] = [];
    votes.onLearned = (p) => learnedEvents.push(p);

    const webDist = join(dir, 'web');
    mkdirSync(webDist, { recursive: true });
    const sup = new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });
    const server = new HubServer(store, sup, triage, {
      port: 0,
      hostname: '127.0.0.1',
      webDist,
      dataDir: dir,
      secret: 'test-secret',
      open: true,
      votes,
      loud,
    });
    const port = server.start().port;
    cleanups.push(() => server.stop());

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('ws open failed'));
    });

    const policyEvent = new Promise<P.TriagePolicyView>((resolve) => {
      ws.onmessage = (e) => {
        const frames = JSON.parse(String(e.data)) as P.ClientEvent[];
        for (const ev of frames) if (ev.t === 'triagePolicy') resolve(ev.policy);
      };
    });

    // POST /api/messages/:id/feedback defers retraining off-main-thread; response returns immediately with old learnedAt.
    votes.debounceMs = 60_000;
    const res = await fetch(`http://127.0.0.1:${port}/api/messages/${msgIds[0]}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: true }),
    });
    expect(res.status).toBe(200);
    const immediate = (await res.json()) as { marks: P.TriageMarks; policy: P.TriagePolicyView };
    expect(immediate.marks).toEqual({ alert: true });
    expect(immediate.policy.learnedAt).toBe(now);
    expect(learnedEvents).toHaveLength(0);

    // Flush deferred fit -> onLearned fires and WS client receives updated triagePolicy with fresh learnedAt & factors.
    await votes.flushLearn();
    const pushed = await policyEvent;
    expect(learnedEvents).toHaveLength(1);
    expect(pushed.votes).toBe(1);
    expect(pushed.lastReason).toBe('a mark');
    expect(pushed.learnedAt).not.toBe(now);
    expect(pushed.learnedAt).toBeGreaterThan(now);
    expect(learnedEvents[0]).toEqual(pushed);

    // Stopping HubServer detaches its broadcast hook without stopping caller-owned votes or loud.
    server.stop();
    expect(votes.retrain.isStopped).toBe(false);
    expect(loud.retrain.isStopped).toBe(false);
    votes.mark(msgIds[1], { less: true }, now + 5000, { defer: true });
    await votes.flushLearn();
    expect(learnedEvents).toHaveLength(2);
    expect(learnedEvents[1]!.votes).toBe(2);
  });

  test('isClosedDbError matches only SQLite closed-DB / SQLITE_MISUSE errors', () => {
    expect(isClosedDbError(new RangeError('Cannot use a closed database'))).toBe(true);
    expect(isClosedDbError(new Error('database is closed'))).toBe(true);
    expect(isClosedDbError(Object.assign(new Error('bad handle'), { code: 'SQLITE_MISUSE' }))).toBe(true);
    expect(isClosedDbError(new Error('SQLITE_MISUSE: out of sequence'))).toBe(true);
    expect(isClosedDbError(new Error('connection closed unexpectedly'))).toBe(false);
    expect(isClosedDbError(new Error('conversation closed'))).toBe(false);
  });
});
