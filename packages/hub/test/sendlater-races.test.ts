/** A send can wait on the network while another schedule changes, or another worker reaches it first. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { type LaterSend, SendLater } from '../src/sendlater.ts';
import { mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { FakeClock } from './fixtures/clock.ts';

const minute = 60_000;
const conversationId = hubId('cnv', 'discord', 'room');
const peer = hubId('idn', 'discord', 'peer');
let store: Store;
let clock: FakeClock;
let later: SendLater;
let accountId: string;
let first: P.ScheduledSendView;
let started: ReturnType<typeof Promise.withResolvers<void>>;
let release: ReturnType<typeof Promise.withResolvers<void>>;
let calls: LaterSend[];

beforeEach(() => {
  store = new Store(':memory:', mediaSigner('s'));
  clock = new FakeClock(Date.UTC(2026, 0, 1));
  const account = store.createAccount({ network: 'discord', label: 'main', color: '#000', adapter: 'discord' });
  accountId = account.id;
  store.ingest(account, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  store.ingest(account, { t: 'conversation', conversation: { nativeId: 'room', shape: 'direct', participants: ['me', 'peer'] } });
  started = Promise.withResolvers<void>();
  release = Promise.withResolvers<void>();
  calls = [];
  later = new SendLater(store, {
    clock,
    files: () => [],
    dropFiles: () => {},
    broadcast: () => {},
    online: () => true,
    send: async (_, b) => {
      calls.push(b);
      if (b.clientId === first.id) {
        started.resolve();
        await release.promise;
      }
      return Response.json({ ok: true });
    },
  });
});
afterEach(() => store.db.close());

function schedule(body: string, minutes: number, trigger?: P.ScheduledTrigger) {
  return later.create({ conversationId, accountId, body, dueAt: clock.now() + minutes * minute, trigger });
}

test('a tick respects a successful cancellation, pause and new delivery time behind a slow send', async () => {
  first = schedule('first', 1);
  const cancelled = schedule('cancel', 2);
  const paused = schedule('pause', 3);
  const moved = schedule('old', 4);
  await clock.advance(4 * minute);
  const tick = later.tick();
  await started.promise;
  expect(() => later.cancel(first.id)).toThrow('being sent');
  expect(() => later.edit(first.id, { paused: true })).toThrow('being sent');
  await expect(later.sendNow(first.id)).rejects.toMatchObject({ status: 409, message: 'It is being sent now' });
  later.cancel(cancelled.id);
  later.edit(paused.id, { paused: true });
  later.edit(moved.id, { body: 'new', dueAt: clock.now() + minute });
  release.resolve();
  await tick;
  expect(calls.map((b) => b.clientId)).toEqual([first.id]);
  expect(later.get(cancelled.id)).toBeNull();
  expect(later.get(paused.id)?.state).toBe('paused');
  expect(later.get(moved.id)?.state).toBe('waiting');
  await clock.advance(minute);
  await later.tick();
  expect(calls.map((b) => b.body)).toEqual(['first', 'new']);
});

for (const winner of ['another tick', 'Send now']) {
  test(`a schedule completed by ${winner} is not dispatched again when the first tick resumes`, async () => {
    first = schedule('first', 1);
    const next = schedule('next', 2);
    await clock.advance(2 * minute);
    const tick = later.tick();
    await started.promise;
    if (winner === 'another tick') await later.tick();
    else await later.sendNow(next.id);
    expect(later.get(next.id)?.state).toBe('sent');
    release.resolve();
    await tick;
    expect(calls.map((b) => b.clientId)).toEqual([first.id, next.id]);
  });
}

test('another tick advancing a repeat leaves the next occurrence waiting, even on a legacy row', async () => {
  first = schedule('first', 1);
  const repeat = later.create({ conversationId, accountId, body: 'repeat', repeat: { unit: 'daily', time: '00:02', tz: 'UTC' } });
  store.db.query('UPDATE send_later SET armed_at = NULL WHERE id = ?').run(repeat.id);
  await clock.advance(2 * minute);
  const tick = later.tick();
  await started.promise;
  await later.tick();
  release.resolve();
  await tick;
  expect(later.get(repeat.id)).toMatchObject({ state: 'waiting', sentCount: 1, dueAt: Date.UTC(2026, 0, 2, 0, 2) });
  expect(calls.map((b) => b.clientId)).toEqual([first.id, `${repeat.id}@0`]);
});

function arrive(ts = clock.now()) {
  store.ingest(store.account(accountId)!, { t: 'message', live: true, message: { nativeId: 'question', conversation: 'room', author: 'peer', ts, body: 'hi' } });
  return later.drainArrivals();
}

test('a remote clock ahead of the hub cannot trigger a rule rearmed after message receipt', async () => {
  first = schedule('first', 0, { kind: 'message' });
  await clock.advance(1);
  const rule = schedule('reply', 0, { kind: 'message', match: 'other' });
  await clock.advance(1);
  const event = arrive(clock.now() + 500);
  await started.promise;
  await clock.advance(100);
  later.edit(rule.id, { trigger: { kind: 'message', match: 'hi' } });
  release.resolve();
  await event;
  expect(calls.map((b) => b.clientId)).toEqual([first.id]);
  expect(later.get(rule.id)?.state).toBe('waiting');
});

test('message rules use the latest text and confirmation setting, skipping cancelled rules', async () => {
  const trigger = { kind: 'message' } as const;
  first = schedule('first', 0, trigger);
  await clock.advance(1);
  const edited = schedule('old', 0, trigger);
  const held = schedule('ask', 0, trigger);
  const cancelled = schedule('cancel', 0, trigger);
  await clock.advance(1);
  const event = arrive();
  await started.promise;
  later.edit(edited.id, { body: 'new' });
  later.edit(held.id, { confirm: true });
  later.cancel(cancelled.id);
  release.resolve();
  await event;
  expect(calls.map((b) => b.body)).toEqual(['first', 'new']);
  expect(later.get(held.id)?.state).toBe('held');
  expect(later.get(cancelled.id)).toBeNull();
});

test('a presence event rechecks paused and cancelled schedules and time spent waiting', async () => {
  const trigger = { kind: 'online' } as const;
  first = schedule('first', 0, trigger);
  const paused = schedule('pause', 1, trigger);
  const cancelled = schedule('cancel', 2, trigger);
  const rearmed = schedule('changed', 2, trigger);
  const future = schedule('future', 4, trigger);
  const expiring = later.create({ conversationId, accountId, body: 'expired', trigger, dueAt: clock.now() + 3 * minute, expiresAt: clock.now() + 5 * minute });
  await clock.advance(3 * minute);
  store.presenceNow.set(peer, 'online', [], accountId, clock.now());
  const event = later.onPresence([{ identityId: peer, state: 'online', at: clock.now() }]);
  await started.promise;
  later.edit(paused.id, { paused: true });
  later.cancel(cancelled.id);
  await clock.advance(3 * minute);
  later.edit(rearmed.id, { stopOn: [{ kind: 'presence', state: 'online' }] });
  release.resolve();
  await event;
  expect(calls.map((b) => b.clientId)).toEqual([first.id]);
  expect(later.get(rearmed.id)?.state).toBe('waiting');
  expect(later.get(future.id)?.state).toBe('waiting');
  expect(later.get(expiring.id)?.state).toBe('done');
  expect(later.get(paused.id)?.state).toBe('paused');
});

test('neither automatic nor manual dispatch proceeds when the database declines the claim', async () => {
  first = schedule('first', 1);
  await clock.advance(minute);
  // Make the conditional UPDATE affect no rows without relying on a concurrent connection.
  store.db.exec(`CREATE TEMP TRIGGER decline_claim BEFORE UPDATE OF state ON send_later
    WHEN NEW.state = 'sending' BEGIN SELECT RAISE(IGNORE); END`);
  release.resolve();
  await later.tick();
  await expect(later.sendNow(first.id)).rejects.toMatchObject({ status: 409 });
  expect(calls).toHaveLength(0);
  expect(later.get(first.id)?.state).toBe('waiting');
});

test('waiting behind an earlier send cannot turn an early message into an eligible trigger', async () => {
  const trigger = { kind: 'message' } as const;
  first = schedule('first', 0, trigger);
  await clock.advance(1);
  const future = schedule('future', 2, trigger);
  await clock.advance(1);
  const event = arrive();
  await started.promise;
  await clock.advance(3 * minute);
  release.resolve();
  await event;
  expect(calls.map((b) => b.clientId)).toEqual([first.id]);
  expect(later.get(future.id)?.state).toBe('waiting');
});

test('the earliest matching message wins for each rule across overlapping drains, independently per chat', async () => {
  const trigger = { kind: 'message', replyToTrigger: true } as const;
  first = schedule('slow', 0, trigger);
  await clock.advance(1);
  const second = schedule('next', 0, trigger);
  const acc = store.account(accountId)!;
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'other', shape: 'group' } });
  const other = later.create({ conversationId: hubId('cnv', 'discord', 'other'), accountId, body: 'other', trigger });
  await clock.advance(1);
  function receive(nativeId: string, conversation = 'room') {
    store.ingest(acc, { t: 'message', live: true, message: { nativeId, conversation, author: 'peer', ts: clock.now(), body: 'hi' } });
  }
  receive('earliest');
  receive('second');
  const drain = later.drainArrivals();
  await started.promise;
  receive('third');
  receive('independent', 'other');
  const overlap = later.drainArrivals();
  const dispatched = calls.map((b) => b.clientId);
  release.resolve();
  await Promise.all([drain, overlap]);
  expect(dispatched).toEqual([first.id, other.id]);
  expect(calls.find((b) => b.clientId === second.id)?.replyTo).toBe(hubId('msg', 'discord', 'earliest'));
});

test('editing the triggering message while an earlier rule is sending withdraws it from the next rule', async () => {
  const trigger = { kind: 'message' } as const;
  first = schedule('first', 0, trigger);
  await clock.advance(1);
  const next = schedule('second', 0, trigger);
  await clock.advance(1);
  const event = arrive();
  await started.promise;
  store.ingest(store.account(accountId)!, { t: 'message', live: true, message: { nativeId: 'question', conversation: 'room', author: 'peer', ts: clock.now(), body: 'changed' } });
  release.resolve();
  await event;
  expect(calls.map((b) => b.clientId)).toEqual([first.id]);
  expect(later.get(next.id)?.state).toBe('waiting');
});
