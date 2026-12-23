/** Only the first live observation can trigger an automatic reply. Stored history can still prevent a send. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { SendLater } from '../src/sendlater.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { PENDING_EVENTS, Supervisor } from '../src/supervisor.ts';
import { Triage } from '../src/triage.ts';
import { FakeClock } from './fixtures/clock.ts';

const conversationId = hubId('cnv', 'discord', 'room');
const trigger = { kind: 'message', match: 'hello', replyToTrigger: true } as const;
let dir: string;
let store: Store;
let hub: HubServer | undefined;
let accountId: string;
let calls: string[];
let clock: FakeClock;

function open() {
  return new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scheduled-arrivals-'));
  store = open();
  calls = [];
  clock = new FakeClock(Date.UTC(2026, 0, 1));
  const acc = store.createAccount({ network: 'discord', label: 'main', color: '#000', adapter: 'discord' });
  accountId = acc.id;
  store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'direct', participants: ['me', 'peer'] } });
});
afterEach(() => {
  hub?.stop();
  hub?.auth.close();
  hub = undefined;
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function setupHub(onSendHeld?: (n: { messageId: string }) => void) {
  const sup = { online: () => true, command: async () => { throw new Error('Unexpected dispatch'); } };
  hub = new HubServer(store, sup as any, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 'demo', onSendHeld });
  return hub;
}

function scheduler() {
  return new SendLater(store, {
    clock,
    files: () => [],
    dropFiles: () => {},
    broadcast: () => {},
    online: () => true,
    send: async (_, b) => {
      calls.push(b.clientId);
      return Response.json({ ok: true });
    },
  });
}

function message(nativeId: string, ts: number, author = 'peer', body = 'hello', live = false) {
  store.ingest(store.account(accountId)!, { t: 'message', live, message: { conversation: 'room', nativeId, ts, body, author } });
  return hubId('msg', 'discord', nativeId);
}

test('feedback, pins, edits and live replays of history never create a reply', () => {
  const server = setupHub();
  const later = server.sendExtras.later;
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, confirm: true });
  const ts = Date.now() + 1000;
  const id = message('old', ts);
  store.setTriage(id, { decision: 'digest', score: 0.8, reasons: ['test'], decidedBy: 'rules' });
  server.flush();
  store.triageMark(id, { alert: true });
  server.flush();
  expect(later.get(rule.id)?.state).toBe('waiting');
  store.ingest(store.account(accountId)!, { t: 'pin', conversation: 'room', message: 'old', pinned: true, ts });
  expect(store.dirty.messages.get(id)).toBe(true);
  server.flush();
  expect(later.get(rule.id)?.state).toBe('waiting');
  message('old', ts, 'peer', 'hello', true);
  server.flush();
  message('old', ts, 'peer', 'hello again', true);
  server.flush();
  expect(later.get(rule.id)?.state).toBe('waiting');
  const fresh = message('new', ts, 'peer', 'hello', true);
  server.flush();
  expect(later.get(rule.id)?.state).toBe('held');
  expect(store.one('SELECT trigger_msg_id FROM send_later WHERE id = ?', rule.id)).toEqual({ trigger_msg_id: fresh });
});

test('a read receipt refreshes my message without delivering it as a new self-message', () => {
  const server = setupHub();
  const later = server.sendExtras.later;
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, stopOn: [{ kind: 'selfMessage' }], confirm: true });
  const ts = Date.now() + 1000;
  const id = message('mine', ts, 'me');
  server.flush();
  store.ingest(store.account(accountId)!, { t: 'receipt', conversation: 'room', messages: ['mine'], who: 'peer', state: 'read', ts });
  expect(store.dirty.messages.get(id)).toBe(true);
  server.flush();
  expect(later.get(rule.id)?.state).toBe('waiting');
});

test('a late mention, a first-seen edit and a message changed before flush cannot trigger a reply', () => {
  const server = setupHub();
  const later = server.sendExtras.later;
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, confirm: true });
  const ts = Date.now() + 1000;
  const fact = { conversation: 'room', ts, author: 'peer', body: 'hello' };
  store.ingest(store.account(accountId)!, { t: 'message', late: true, message: { ...fact, nativeId: 'late' } });
  store.ingest(store.account(accountId)!, { t: 'message', live: true, message: { ...fact, nativeId: 'edited', editedTs: ts + 1 } });
  message('changed', ts, 'peer', 'other', true);
  message('changed', ts, 'peer', 'hello', true);
  message('gone', ts, 'peer', 'hello', true);
  store.ingest(store.account(accountId)!, { t: 'delete', conversation: 'room', nativeId: 'gone' });
  server.flush();
  expect(later.get(rule.id)?.state).toBe('waiting');
});

for (const guard of ['noReply', 'noSelfMessage', 'reply', 'selfMessage', 'keyword'] as const) {
  test(`${guard} still blocks a scheduled send after 50 newer messages and a restart`, async () => {
    let later = scheduler();
    const rule = later.create({
      conversationId, accountId, body: 'hi', dueAt: clock.now() + 120_000,
      ...(guard === 'noReply' || guard === 'noSelfMessage' ? { conditions: [{ kind: guard }] }
        : { stopOn: [guard === 'keyword' ? { kind: guard, match: '^done$', matchMode: 'regex' } : { kind: guard }] }),
    });
    const self = guard === 'noSelfMessage' || guard === 'selfMessage';
    message('first', clock.now() + 1, self ? 'me' : 'peer', 'DONE');
    for (let i = 0; i < 50; i++) message(`later-${i}`, clock.now() + 2 + i, self ? 'peer' : 'me');
    store.db.close();
    store = open();
    later = scheduler();
    await clock.advance(120_000);
    await later.tick();
    expect(calls).toEqual([]);
    expect(later.get(rule.id)?.state).toBe('done');
  });
}

test('two scheduled sends can both stop on tied history after an early match', async () => {
  const later = scheduler();
  const schedule = () => later.create({ conversationId, accountId, body: 'hi', dueAt: clock.now() + 120_000, stopOn: [{ kind: 'keyword', match: 'done' }] });
  const rules = [schedule(), schedule()];
  for (const id of ['one', 'two']) message(id, clock.now() + 1, 'peer', 'done');
  await clock.advance(120_000);
  await later.tick();
  expect(rules.map((r) => later.get(r.id)?.state)).toEqual(['done', 'done']);
  expect(calls).toEqual([]);
});

test('a historical stop also prevents an immediate live auto-reply before the next tick', () => {
  const server = setupHub();
  const later = server.sendExtras.later;
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, stopOn: [{ kind: 'keyword', match: 'done' }], confirm: true });
  const ts = Date.now() + 1000;
  message('stop', ts, 'peer', 'done');
  message('trigger', ts + 1, 'peer', 'hello', true);
  server.flush();
  expect(later.get(rule.id)?.state).toBe('done');
});

test('a rolled-back arrival leaves no trigger, even if history later supplies the same ID', async () => {
  const later = scheduler();
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger });
  await clock.advance(1);
  expect(() => store.db.transaction(() => {
    message('rolled-back', clock.now(), 'peer', 'hello', true);
    throw new Error('rollback');
  })()).toThrow('rollback');
  message('rolled-back', clock.now());
  await later.drainArrivals();
  expect(calls).toEqual([]);
  expect(later.get(rule.id)?.state).toBe('waiting');
});

test('an arrival belongs only to rules waiting at ingest, even with clock skew and same-tick changes', async () => {
  const later = scheduler();
  const input = { conversationId, accountId, body: 'hi', trigger };
  const paused = later.create(input);
  const changed = later.create({ ...input, trigger: { ...trigger, match: 'other' } });
  message('early', clock.now() + 1000, 'peer', 'hello', true);
  later.edit(paused.id, { paused: true });
  later.edit(paused.id, { paused: false });
  later.edit(changed.id, { trigger });
  later.create(input);
  await later.drainArrivals();
  expect(calls).toEqual([]);
});

test('repeated flushes, another account and replays after the cooldown cannot reuse an arrival', async () => {
  const later = scheduler();
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, repeat: { unit: 'each' } });
  await clock.advance(1);
  const ts = clock.now() + 1;
  message('once', ts, 'peer', 'hello', true);
  await Promise.all([later.drainArrivals(), later.drainArrivals()]);
  expect(calls).toEqual([`${rule.id}@0`]);
  await clock.advance(2 * 3_600_000);
  const second = store.createAccount({ network: 'discord', label: 'secondary', color: '#000', adapter: 'discord' });
  store.ingest(second, { t: 'message', live: true, message: { nativeId: 'once', conversation: 'room', ts, author: 'peer', body: 'hello' } });
  message('once', ts, 'peer', 'hello again', true);
  await later.drainArrivals();
  expect(calls).toEqual([`${rule.id}@0`]);
  message('next', clock.now(), 'peer', 'hello', true);
  await later.drainArrivals();
  expect(calls).toEqual([`${rule.id}@0`, `${rule.id}@1`]);
});

test('a restart between ingest and flush holds the pending reply for confirmation exactly once', async () => {
  let later = scheduler();
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger });
  await clock.advance(1);
  const id = message('pending', clock.now(), 'peer', 'hello', true);
  store.db.close();
  store = open();
  later = scheduler();
  await later.drainArrivals();
  expect(calls).toEqual([]);
  expect(later.get(rule.id)?.state).toBe('held');
  expect(store.one('SELECT trigger_msg_id FROM send_later WHERE id = ?', rule.id)).toEqual({ trigger_msg_id: id });
  await later.sendNow(rule.id);
  await later.drainArrivals();
  expect(calls).toEqual([rule.id]);
});

test('a first-seen move and a move before dispatch cannot trigger a reply in either conversation', async () => {
  const later = scheduler();
  const acc = store.account(accountId)!;
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'other', shape: 'group' } });
  const other = hubId('cnv', 'discord', 'other');
  for (const cid of [conversationId, other]) later.create({ conversationId: cid, accountId, body: 'hi', trigger });
  await clock.advance(1);
  const fact = { author: 'peer', body: 'hello', ts: clock.now(), moved: true };
  message('moved', clock.now(), 'peer', 'hello', true);
  store.ingest(acc, { t: 'message', live: true, message: { ...fact, nativeId: 'moved', conversation: 'other' } });
  store.ingest(acc, { t: 'message', live: true, message: { ...fact, nativeId: 'first', conversation: 'room' } });
  expect(store.one('SELECT conversation_id FROM message WHERE native_id = ?', 'moved')).toEqual({ conversation_id: other });
  await later.drainArrivals();
  expect(calls).toEqual([]);
});

test('bringing the start time forward cannot make an earlier arrival eligible', async () => {
  const later = scheduler();
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger, dueAt: clock.now() + 60_000 });
  message('early', clock.now() + 1000, 'peer', 'hello', true);
  later.edit(rule.id, { dueAt: clock.now() });
  await later.drainArrivals();
  expect(calls).toEqual([]);
  await clock.advance(1);
  message('later', clock.now(), 'peer', 'hello', true);
  await later.drainArrivals();
  expect(calls).toEqual([rule.id]);
});

test('a recovered reply is stopped by earlier history and stale live events stay ineligible', async () => {
  let later = scheduler();
  const stopped = later.create({ conversationId, accountId, body: 'hi', trigger, stopOn: [{ kind: 'keyword', match: 'done' }] });
  await clock.advance(1);
  message('stop', clock.now(), 'peer', 'done');
  message('pending', clock.now() + 1, 'peer', 'hello', true);
  store.db.close();
  store = open();
  later = scheduler();
  await later.drainArrivals();
  expect(later.get(stopped.id)?.state).toBe('done');
  const waiting = later.create({ conversationId, accountId, body: 'hi', trigger });
  const old = clock.now() + 1;
  await clock.advance(25 * 3_600_000);
  message('stale', old, 'peer', 'hello', true);
  await later.drainArrivals();
  expect(later.get(waiting.id)?.state).toBe('waiting');
  expect(calls).toEqual([]);
});

for (const locked of [false, true]) {
  test(`a carried-over live message requires confirmation${locked ? ' even if applied after a lock clears' : ' at startup'}`, async () => {
    const later = scheduler();
    const rule = later.create({ conversationId, accountId, body: 'hi', trigger });
    await clock.advance(1);
    const message = { nativeId: 'carried', conversation: 'room', author: 'peer', body: 'hello', ts: clock.now() };
    writeFileSync(join(dir, PENDING_EVENTS), JSON.stringify({ account: accountId, events: [{ t: 'message', live: true, message }] }));
    const supervisor = new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });
    const ingest = store.ingest.bind(store);
    if (locked) store.ingest = () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); };
    expect(supervisor.resume()).toBe(1);
    if (locked) {
      expect(supervisor.heldEvents).toBe(1);
      store.ingest = ingest;
      supervisor.retryHeld();
    }
    await later.drainArrivals();
    expect(calls).toEqual([]);
    expect(later.get(rule.id)?.state).toBe('held');
    const next = later.create({ conversationId, accountId, body: 'hi', trigger });
    await clock.advance(1);
    supervisor.apply(accountId, [{ t: 'message', live: true, message: { ...message, nativeId: 'new', ts: clock.now() } }]);
    await later.drainArrivals();
    expect(calls).toEqual([next.id]);
  });
}

test('shutdown leaves a live arrival pending and server startup recovers it for confirmation', async () => {
  const server = setupHub();
  const later = server.sendExtras.later;
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger });
  const id = message('shutdown', Date.now() + 1000, 'peer', 'hello', true);
  server.stop();
  expect(later.get(rule.id)?.state).toBe('waiting');
  server.auth.close();
  hub = undefined;
  store.db.close();
  store = open();
  const held = Promise.withResolvers<string>();
  const restarted = setupHub((n) => held.resolve(n.messageId));
  restarted.start();
  expect(await held.promise).toBe(id);
  expect(restarted.sendExtras.later.get(rule.id)?.state).toBe('held');
});

test('the next tick consumes a pending arrival after a failed drain without another UI update', async () => {
  const later = scheduler();
  const rule = later.create({ conversationId, accountId, body: 'hi', trigger });
  later.create({ conversationId, accountId, body: 'plain timer', dueAt: clock.now() + 120_000 });
  await clock.advance(1);
  message('pending', clock.now(), 'peer', 'hello', true);
  expect(store.raw('SELECT schedule_id FROM send_later_arrival')).toEqual([{ schedule_id: rule.id }]);
  store.db.exec(`CREATE TEMP TRIGGER block_drain BEFORE DELETE ON send_later_arrival
    BEGIN SELECT RAISE(ABORT, 'blocked drain'); END`);
  await expect(later.drainArrivals()).rejects.toThrow('blocked drain');
  store.db.exec('DROP TRIGGER block_drain');
  expect(calls).toEqual([]);
  await later.tick();
  expect(calls).toEqual([rule.id]);
});

for (const deadline of ['expiry', 'repeat end'] as const) {
  test(`extending the ${deadline} cannot revive a message received after it`, async () => {
    const later = scheduler();
    const window = (until: number) => deadline === 'expiry' ? { expiresAt: until } : { repeat: { unit: 'each' as const, until } };
    const rule = later.create({ conversationId, accountId, body: 'hi', trigger, ...window(clock.now() + 120_000) });
    await clock.advance(120_001);
    message('late', clock.now(), 'peer', 'hello', true);
    later.edit(rule.id, window(clock.now() + 120_000));
    await later.drainArrivals();
    expect(calls).toEqual([]);
    expect(later.get(rule.id)?.state).toBe('waiting');
  });
}
