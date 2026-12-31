import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ErrorLog, type ErrorRecord, setErrorLog } from '../src/errors.ts';
import { STALE_LIVE_MS } from '../src/latenews.ts';
import { Notifier } from '../src/notify.ts';
import { createNotifications } from '../src/runtime/notifications.ts';
import { Store } from '../src/store.ts';
import { type Attrs, setTraceSink } from '../src/trace.ts';
import type { Decision } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

const now = Date.UTC(2026, 9, 1);
const halfHour = 30 * 60_000;
const alert: Decision = { decision: 'push', score: 1, reasons: [], decidedBy: 'rules', title: 'Room', body: 'Example' };

beforeEach(() => setSystemTime(new Date(now)));
afterEach(() => {
  setSystemTime();
  setErrorLog(null);
  setTraceSink(null);
});

function fixture() {
  const dir = memTempDir('pending-triage-');
  const open = () => new Store(join(dir, 'hub.sqlite'), () => null);
  let store = open();
  const acc = store.createAccount({ network: 'discord', label: 'Example', color: '#000', adapter: 'discord' });
  store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
  function message(nativeId: string, { live = true, late = false, author = 'peer', ts = now } = {}) {
    return store.ingest(acc, { t: 'message', live, late, message: { nativeId, conversation: 'room', author, ts, body: 'Example' } });
  }
  const sent: string[] = [];
  const errors: ErrorRecord[] = [];
  const later: (() => Promise<void>)[] = [];
  const delays: number[] = [];
  const judged: string[] = [];
  const attempts: Attrs[] = [];
  setTraceSink((rec) => {
    if (rec.name === 'triage') attempts.push(rec.attrs);
  });
  setErrorLog(new ErrorLog((rec) => errors.push(rec)));
  const send = spyOn(Notifier.prototype, 'message').mockImplementation((_title, _body, _cid, id) => {
    sent.push(id);
    return true;
  });
  function worker(decide: (id: string) => Promise<Decision | null> = async () => alert, triaged = (_id: string) => {}) {
    const notifications = createNotifications({
      store, activity: {}, attention: { triaged }, devices: {}, delivery: { read: () => [] }, loud: {},
      triage: { decide(id: string) { judged.push(id); return decide(id); } },
      timers: { every() {}, after(fn: () => Promise<void>, delay: number) { later.push(fn); delays.push(delay); } },
    } as unknown as Parameters<typeof createNotifications>[0]);
    notifications.connect({ replyFields: () => ({}) } as any, { browsers: {} } as any);
    return notifications;
  }
  return {
    get store() { return store; }, message, worker, send, sent, judged, attempts, errors, later, delays,
    get outcomes() { return attempts.map((a) => a.outcome); },
    pending: () => store.takePendingTriage(0),
    decision: (id: string) => store.one<{ decision: string }>('SELECT decision FROM triage WHERE message_id = ?', id)?.decision,
    reopen() {
      store.db.close();
      store = open();
    },
    [Symbol.dispose]() {
      send.mockRestore();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('eligible messages and their pending work commit together before any callback', async () => {
  using f = fixture();
  f.store.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON triage_pending BEGIN SELECT RAISE(ABORT, 'no room'); END");
  expect(() => f.message('rollback')).toThrow('no room');
  expect(f.store.one('SELECT id FROM message')).toBeNull();
  f.store.db.exec('DROP TRIGGER full');
  const [a] = f.message('live');
  const [b] = f.message('mention', { live: false, late: true });
  expect(f.message('live')).toEqual([]);
  expect(f.message('mine', { author: 'me' })).toEqual([]);
  expect(f.message('history', { live: false })).toEqual([]);
  const stale = f.message('stale', { ts: now - STALE_LIVE_MS - 1 });
  expect(stale).toHaveLength(1);
  expect(f.pending()).toEqual([a, b]);
  f.reopen();
  const w = f.worker();
  const [c] = f.message('during-start');
  w.triageLater([c]);
  await w.pending();
  expect(f.judged).toEqual([]);
  w.start();
  w.triageLater([a, b, c, ...stale]);
  await w.pending();
  expect(f.sent).toEqual([a, b, c]);
  expect(f.judged).toEqual(f.sent);
  expect(f.attempts[0]).toMatchObject({ decision: 'push', unjudged: false, outcome: 'decided' });
  expect(f.pending()).toEqual([]);
});

for (const failure of ['model', 'insert', 'attention']) {
  test(`a failed ${failure} leaves only the undecided message for restart`, async () => {
    using f = fixture();
    const w = f.worker(async (id) => {
      if (id === first && failure === 'model') throw new Error('model failed');
      return alert;
    }, (id) => {
      if (id === first && failure === 'attention') throw new Error('attention failed');
    });
    w.start();
    const [first] = f.message('first');
    const [second] = f.message('second');
    if (failure === 'insert') f.store.db.exec(`CREATE TEMP TRIGGER fail_first BEFORE INSERT ON triage
      WHEN (SELECT native_id FROM message WHERE id = new.message_id) = 'first' BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
    w.triageLater([first, second]);
    await w.pending();
    expect(f.errors).toMatchObject([{ where: 'triage', extra: { messageId: first } }]);
    expect(f.outcomes).toEqual(['failed', 'decided']);
    expect(f.decision(first)).toBeUndefined();
    expect(f.decision(second)).toBe('push');
    expect(f.pending()).toEqual([first]);
    expect(f.sent).toEqual([second]);
    f.reopen();
    const restart = f.worker();
    restart.start();
    restart.triageLater([first, second]);
    await restart.pending();
    expect(f.decision(first)).toBe('push');
    expect(f.pending()).toEqual([]);
    expect(f.sent).toEqual([second, first]);
  });
}

test('a failed notification plan rolls the decision back and leaves it pending across restart', async () => {
  using f = fixture();
  const [id] = f.message('once');
  f.send.mockImplementationOnce(() => {
    expect(f.decision(id)).toBe('push');
    expect(f.pending()).toEqual([]);
    throw new Error('plan failed');
  });
  const w = f.worker();
  w.start();
  await w.pending();
  expect(f.errors).toMatchObject([{ where: 'triage', message: 'plan failed' }]);
  expect(f.decision(id)).toBeUndefined();
  expect(f.pending()).toEqual([id]);
  w.stop();
  f.reopen();
  const restart = f.worker();
  restart.start();
  await restart.pending();
  expect(f.outcomes).toEqual(['failed', 'decided']);
  expect(f.sent).toEqual([id]);
  expect(f.pending()).toEqual([]);
});

test('skipped, deleted and previously decided messages leave the queue without alerting', async () => {
  using f = fixture();
  const [skip] = f.message('skip');
  const [gone] = f.message('gone');
  const [decided] = f.message('decided');
  f.message('aging', { ts: now - STALE_LIVE_MS });
  f.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(gone);
  f.store.setTriage(decided, { ...alert, decision: 'silent' });
  f.reopen();
  setSystemTime(new Date(now + 1));
  const w = f.worker(async () => null);
  w.start();
  w.start();
  await w.pending();
  expect(f.pending()).toEqual([]);
  expect(f.outcomes).toEqual(['ignored', 'deleted', 'already decided', 'expired']);
  expect(f.judged).toEqual([skip]);
  expect(f.sent).toEqual([]);
  expect(f.decision(decided)).toBe('silent');
});

test('recovery uses the original arrival time, including the exact half-hour boundary', async () => {
  using f = fixture();
  f.message('old');
  setSystemTime(new Date(now + 1));
  const [just] = f.message('just');
  f.reopen();
  setSystemTime(new Date(now + halfHour + 1));
  const w = f.worker();
  w.start();
  await w.pending();
  expect(f.judged).toEqual([just]);
  expect(f.sent).toEqual([just]);
  expect(f.pending()).toEqual([]);
});

for (const [change, outcome] of Object.entries({
  delete: 'deleted', 'already decided': 'already decided', stop: 'stopped', replacement: 'superseded',
  'queue age': 'expired', 'message age': 'expired',
})) {
  test(`triage checks again after the model answers: ${change}`, async () => {
    using f = fixture();
    const [id] = f.message('waiting', { ts: change === 'message age' ? now - STALE_LIVE_MS : now });
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Decision>();
    const w = f.worker(() => {
      entered.resolve();
      return answer.promise;
    });
    w.start();
    await entered.promise;
    if (change === 'delete') f.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(id);
    if (change === 'already decided') f.store.setTriage(id, { ...alert, decision: 'silent' });
    if (change === 'stop') w.stop();
    if (change === 'replacement') f.store.db.query('UPDATE triage_pending SET at = at + 1 WHERE message_id = ?').run(id);
    if (change === 'queue age') setSystemTime(new Date(now + halfHour + 1));
    if (change === 'message age') setSystemTime(new Date(now + 1));
    answer.resolve(alert);
    await w.pending();
    expect(f.sent).toEqual([]);
    expect(f.decision(id)).toBe(change === 'already decided' ? 'silent' : undefined);
    expect(f.pending()).toEqual(change === 'stop' || change === 'replacement' ? [id] : []);
    expect(f.outcomes).toEqual([outcome]);
  });
}

for (const expired of [false, true]) {
  test(`a deferred model decision can escalate only while fresh (expired=${expired})`, async () => {
    using f = fixture();
    const [id] = f.message('deferred');
    const w = f.worker(async () => {
      if (f.judged.length === 1) return { ...alert, decision: 'digest', unjudged: true };
      if (expired) setSystemTime(new Date(now + halfHour + 1));
      return alert;
    });
    w.start();
    await w.pending();
    expect(f.decision(id)).toBe('digest');
    expect(f.attempts[0]).toMatchObject({ decision: 'digest', unjudged: true });
    expect(f.later).toHaveLength(1);
    await f.later[0]();
    await f.later[0]();
    expect(f.decision(id)).toBe(expired ? 'digest' : 'push');
    expect(f.sent).toEqual(expired ? [] : [id]);
  });
}

test('a desktop alert is not delivered again when the slow model answers', async () => {
  using f = fixture();
  const [id] = f.message('desktop');
  const w = f.worker(async () => ({ ...alert, decision: 'quiet', deskToast: true, unjudged: f.judged.length === 1 }));
  w.start();
  await w.pending();
  await f.later[0]?.();
  expect(f.sent).toEqual([id]);
});

for (const fail of [false, true]) {
  test(`a deferred desktop escalation commits once with its attention update (failure=${fail})`, async () => {
    using f = fixture();
    const [id] = f.message('escalation');
    const w = f.worker(async () => f.judged.length === 1
      ? { ...alert, decision: 'digest', unjudged: true }
      : { ...alert, decision: 'quiet', deskToast: true, facts: { shape: 'group' } as Decision['facts'] }, () => {
      if (fail && f.judged.length > 1) throw new Error('attention failed');
    });
    w.start();
    await w.pending();
    f.store.dirty.messages.clear();
    const [check] = f.later;
    await Promise.all([check(), check()]);
    await check();
    expect(f.decision(id)).toBe(fail ? 'digest' : 'quiet');
    expect(f.store.dirty.messages.has(id)).toBe(!fail);
    expect(f.sent).toEqual(fail ? [] : [id]);
    if (!fail) expect(f.send.mock.calls[0][9]).toMatchObject({ deskToast: true, capped: false });
    expect(f.judged).toEqual([id, id]);
    expect(f.errors.map((e) => e.where)).toEqual(fail ? ['late alert check'] : []);
  });
}

test('conversation forced Always-alert rule sets hold.rule=true in delivery', async () => {
  using f = fixture();
  const holds: unknown[] = [];
  f.send.mockImplementation((_t, _b, _c, id, _r, _e, _k, _tier, _imp, hold) => {
    holds.push(hold);
    f.sent.push(id);
    return true;
  });
  const [id] = f.message('forced-room');
  const w = f.worker(async () => ({ ...alert, forced: true, alwaysNotify: false }));
  w.start();
  await w.pending();
  expect(f.sent).toEqual([id]);
  expect(holds).toHaveLength(1);
  expect(holds[0]).toMatchObject({ rule: true });
});

test('outage checks back off until recovery, bounded by the original arrival', async () => {
  using f = fixture();
  const [id] = f.message('outage');
  const w = f.worker(async () => f.judged.length < 4 ? { ...alert, decision: 'digest', unjudged: true } : alert);
  w.start();
  await w.pending();
  expect(f.delays).toEqual([20_000]);
  await f.later[0]();
  await f.later[1]();
  expect(f.delays).toEqual([20_000, 40_000, 80_000]);
  expect(f.sent).toEqual([]);
  await f.later[2]();
  expect(f.sent).toEqual([id]);
  expect(f.later).toHaveLength(3);
});

test('an outage never schedules another check beyond the half-hour ceiling', async () => {
  using f = fixture();
  f.message('still-down');
  const w = f.worker(async () => ({ ...alert, decision: 'digest', unjudged: true }));
  w.start();
  await w.pending();
  setSystemTime(new Date(now + halfHour - 1));
  await f.later[0]();
  expect(f.delays).toEqual([20_000]);
  expect(f.sent).toEqual([]);
});
