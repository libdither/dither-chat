/** Inbox membership after live delivery or journal replay must agree with the indexed fresh page. */
import { expect, test } from 'bun:test';
import type { MessageView, TriageDecision } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { triageBoard } from '../../web/src/board.ts';
import { inboxWindow, mergeInbox } from '../../web/src/syncmodel.ts';
import { Store } from '../src/store.ts';
import { syncResponse } from '../src/sync.ts';
import { UsageStore } from '../src/usage.ts';

const DAY = 86_400_000;
const now = Date.UTC(2026, 9, 1);
const ids = (ms: MessageView[]) => ms.map((m) => m.id);
function world() {
  const store = new Store(':memory:', () => null);
  const usage = new UsageStore(store.db);
  const a = store.createAccount({ network: 'discord', label: 'Test', color: '#000', adapter: 'test' });
  store.ingest(a, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
  const cid = store.one<{ id: string }>('SELECT id FROM conversation')!.id;
  let serial = 0;
  const decide = (id: string, decision: TriageDecision, score: number | null) =>
    store.setTriage(id, { decision, score, reasons: [], decidedBy: 'rules', probs: null });
  const add = (decision: TriageDecision, ts = now, score: number | null = null) => {
    const nativeId = 'm' + serial++;
    store.ingest(a, { t: 'message', live: true, message: { nativeId, conversation: 'room', author: 'peer', ts, body: 'Test' } });
    const id = hubId('msg', 'discord', nativeId);
    decide(id, decision, score);
    return id;
  };
  const fresh = (at = now) => store.inbox(at - 7 * DAY, at).items.map((i) => i.message);
  const delta = (changed: string[], at = now) => {
    const pos = store.journal.position();
    if (changed.length) store.journal.record(changed.map((id) => ({ kind: 'message', id, conv: cid })));
    const r = syncResponse({ store, usage, boot: 'demo' }, { v: pos.v, epoch: pos.epoch, since: pos.seq }, at);
    if (r.full) throw Error(r.reason);
    return r;
  };
  return { store, add, decide, fresh, delta, [Symbol.dispose]() { store.db.close(); } };
}

test('a live alert and its badge survive 300 newer digest messages, including after resume', () => {
  using w = world();
  const alert = w.add('push', now - DAY);
  const changed = [alert, ...Array.from({ length: 300 }, (_, i) => w.add('digest', now - i, 0.7))];
  const fresh = w.fresh();
  expect(fresh).toHaveLength(301);
  const resumed = mergeInbox([], w.delta(changed).inbox!, now);
  const live = [...fresh].reverse().reduce((list, m) => mergeInbox(list, [m], now), [] as MessageView[]);
  for (const items of [fresh, resumed, live]) {
    const b = triageBoard(items, { now, shown: () => true, unread: () => true });
    expect(b.alertsUnread + b.conversationsUnread).toBe(1);
    expect(ids(items)).toEqual(ids(fresh));
  }
});

for (const [tier, cap] of [['quiet', 150], ['digest', 300], ['drop', 40]] as const) {
  test(`${tier}: tied items at capacity and one over agree in either arrival order`, () => {
    using w = world();
    const all = Array.from({ length: cap }, (_, i) => w.add(tier === 'quiet' && i % 2 ? 'push' : tier));
    expect(ids(w.fresh())).toEqual([...all].sort());
    const extra = w.add(tier, now - 1, 0);
    const changed = [...all, extra];
    const expected = all.sort().slice(0, tier === 'quiet' ? cap : cap - 1);
    if (tier !== 'quiet') expected.push(extra); // A score of zero outranks no score.
    expect(ids(w.fresh())).toEqual(expected);
    expect(ids(w.delta(changed).inbox!)).toEqual(expected);
    const ms = changed.map((id) => w.store.messageView(id)!);
    for (const input of [ms, [...ms].reverse()]) expect(ids(mergeInbox([], input, now))).toEqual(expected);
  });
}

test('a large catch-up replaces the whole window and drops obsolete rows', () => {
  using w = world();
  const old = w.add('push');
  w.decide(old, 'silent', null);
  const changed = [old, ...Array.from({ length: 610 }, (_, i) => w.add(i % 2 ? 'digest' : 'drop', now - i, i / 610))];
  const r = w.delta(changed);
  expect(r.inboxReplace).toBe(true);
  expect(r.inbox).toHaveLength(340);
  expect(ids(r.inbox!)).toEqual(ids(w.fresh()));
});

test('490 withdrawals fit a patch and 491 replace the inbox even when nothing is left', () => {
  using w = world();
  const changed = Array.from({ length: 491 }, () => w.add('silent'));
  const patch = w.delta(changed.slice(0, 490));
  expect(patch.inboxReplace).toBeUndefined();
  expect(patch.inboxRemoved?.sort()).toEqual(changed.slice(0, 490).sort());
  const full = w.delta(changed);
  expect(full.inboxReplace).toBe(true);
  expect(full.inboxRemoved).toBeUndefined();
  expect(full.inbox).toEqual([]);
});

test('sparse message changes stay a patch up to the scan limit, then replace the whole inbox', () => {
  using w = world();
  const unchanged = w.add('quiet');
  const history = Array.from({ length: 4096 }, (_, i) => 'history-' + i);
  const insert = w.store.db.query(`INSERT INTO message (id, conversation_id, network, native_id, ts)
    SELECT ?, id, 'discord', ?, ? FROM conversation`);
  w.store.db.transaction(() => {
    for (const [i, id] of history.entries()) insert.run(id, id, now - 10 * DAY + i);
  })();
  const patch = w.delta(history);
  expect(patch.inboxReplace).toBeUndefined();
  expect(patch.inboxRemoved).toBeUndefined();
  expect(patch.inbox).toEqual([]);
  expect(patch.reactionUsage).toBeDefined();

  // The one new alert is past the scan limit. A truncated patch would lose it.
  const alert = w.add('push', now - 1);
  const full = w.delta([...history, alert]);
  expect(full.inboxReplace).toBe(true);
  expect(full.inboxRemoved).toBeUndefined();
  expect(ids(full.inbox!)).toEqual([unchanged, alert]);
  expect(full.inbox).toEqual(w.fresh());
});

test('a small delta removes silenced and deleted items without sending their text, and includes lower tiers', () => {
  using w = world();
  const silenced = w.add('quiet'), deleted = w.add('digest'), promoted = w.add('drop');
  const before = w.fresh();
  w.decide(silenced, 'silent', null);
  w.decide(promoted, 'push', 0.8);
  w.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(deleted);
  const r = w.delta([deleted, silenced, promoted, w.add('drop')]);
  expect(r.inboxRemoved?.sort()).toEqual([silenced, deleted].sort());
  expect(r.inbox).toHaveLength(2);
  expect(ids(mergeInbox(before, r.inbox!, now, r.inboxRemoved))).toEqual(ids(w.fresh()));
});

test('a full group needs a refill only when its last place becomes easier to win', () => {
  using w = world();
  const changed = Array.from({ length: 41 }, (_, i) => w.add('drop', now - i, (41 - i) / 41));
  const full = w.fresh();
  const first = changed[0];
  const apply = () => inboxWindow(full, [w.store.messageView(first)!], now);
  w.decide(first, 'drop', 0.5);
  expect(apply().refill).toBe(false);
  expect(ids(apply().items)).toEqual(ids(w.fresh()));
  w.decide(first, 'drop', 0);
  expect(apply().refill).toBe(true);
  expect(ids(w.fresh())).toContain(changed[40]);
  w.decide(first, 'digest', 0);
  expect(apply().refill).toBe(true);
  expect(inboxWindow(full, [], now, [first]).refill).toBe(true);
  expect(inboxWindow(full.slice(0, 39), [], now, [first]).refill).toBe(false);
});

test('time alone can expire a high score and expose a newer message even on an empty delta', () => {
  using w = world();
  const alert = w.add('quiet', now - 7 * DAY);
  const high = w.add('drop', now - 2 * DAY, 1);
  const recent = Array.from({ length: 40 }, (_, i) => w.add('drop', now - i, 0.1));
  const full = w.fresh();
  expect(ids(full)).toContain(alert);
  expect(ids(full)).toContain(high);
  expect(ids(full)).not.toContain(recent[39]);
  const r = w.delta([], now + 1);
  expect(r.inbox).toEqual([]);
  const next = inboxWindow(full, [], now + 1);
  expect(next.refill).toBe(true);
  expect(ids(next.items)).toEqual(recent.slice(0, 39));
  expect(ids(w.fresh(now + 1))).toEqual(recent);
});
