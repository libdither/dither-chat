/** A schedule keeps progress within an occurrence, including a split album, across a lost answer and restart. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { hubId } from '@dither-chat/protocol/ids';
import { type LaterSend, SendLater } from '../src/sendlater.ts';
import { mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { FakeClock } from './fixtures/clock.ts';

const minute = 60_000;
const conversationId = hubId('cnv', 'discord', 'room');
const attachments = Array.from({ length: 12 }, (_, i) => `image-${i}`);
let store: Store;
let clock: FakeClock;
let accountId: string;
let calls: LaterSend[];
const ok = () => Response.json({ ok: true, messageId: 'accepted' });

function open(answer: (b: LaterSend) => Response = ok) {
  return new SendLater(store, {
    clock,
    files: (ids) => ids,
    dropFiles: () => {},
    broadcast: () => {},
    online: () => true,
    send: async (_, b) => {
      calls.push(b);
      return answer(b);
    },
  });
}

beforeEach(() => {
  store = new Store(':memory:', mediaSigner('s'));
  clock = new FakeClock(Date.UTC(2026, 0, 1));
  const account = store.createAccount({ network: 'discord', label: 'main', color: '#000', adapter: 'discord' });
  accountId = account.id;
  store.ingest(account, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
  calls = [];
});
afterEach(() => store.db.close());

test('a retry after a definite refusal resumes at the first unsent file and preserves the first message ID', async () => {
  const later = open((b) => b.body ? ok() : Response.json({ error: 'too large' }, { status: 413 }));
  const { id } = later.create({ conversationId, accountId, body: 'album', attachments, dueAt: clock.now() + minute });
  await clock.advance(minute);
  await later.tick();
  expect(later.get(id)).toMatchObject({ state: 'failed', note: expect.stringContaining('1 of 2') });
  await clock.advance(30 * minute);
  const again = open(() => Response.json({ ok: true, messageId: 'tail' }));
  expect(await again.sendNow(id)).toMatchObject({ state: 'sent', messageId: 'accepted' });
  expect(calls.map((b) => b.clientId)).toEqual([id, id + '#1', id + '#1']);
  expect(calls[2]).toMatchObject({ body: '', attachments: attachments.slice(10) });
  expect(store.one('SELECT * FROM send_later_progress')).toBeNull();
});

test('a repeat resumes a partial occurrence without using its receipts for the next one', async () => {
  const later = open((b) => b.body ? ok() : Response.json({ error: 'no connected account' }, { status: 409 }));
  const { id } = later.create({ conversationId, accountId, body: 'album', attachments, repeat: { unit: 'daily', time: '00:01', tz: 'UTC' } });
  await clock.advance(minute);
  await later.tick();
  expect(later.get(id)?.state).toBe('failed');
  const again = open();
  expect(() => again.edit(id, { body: 'changed' })).toThrow('part');
  await again.tick();
  expect(calls).toHaveLength(2);
  expect(await again.sendNow(id)).toMatchObject({ state: 'waiting', sentCount: 1 });
  await clock.advance(24 * 60 * minute);
  await again.tick();
  expect(calls.map((b) => b.clientId)).toEqual(['@0', '@0#1', '@0#1', '@1', '@1#1'].map((suffix) => id + suffix));
  expect(again.get(id)?.sentCount).toBe(2);
});

test('an ambiguous second batch survives restart without a false refusal or another dispatch', async () => {
  const later = open((b) => b.body ? ok() : Response.json({ unknown: true, error: 'timeout' }, { status: 504 }));
  const { id } = later.create({ conversationId, accountId, body: 'album', attachments, dueAt: clock.now() + minute });
  await later.sendNow(id);
  expect(later.get(id)).toMatchObject({ state: 'failed', note: expect.stringContaining('may have been sent') });
  await clock.advance(30 * minute);
  const again = open();
  expect(() => again.edit(id, { dueAt: clock.now() + minute })).toThrow('may have been sent');
  await expect(again.sendNow(id)).rejects.toMatchObject({ status: 409 });
  await again.tick();
  expect(calls.map((b) => b.clientId)).toEqual([id, id + '#1']);
  again.cancel(id);
  expect(store.one('SELECT * FROM send_later_progress')).toBeNull();
});

test('a thrown timeout on a later batch reports how far the send got', async () => {
  const later = open((b) => {
    if (!b.body) throw Object.assign(new Error('no answer'), { code: 'timeout' });
    return ok();
  });
  const { id } = later.create({ conversationId, accountId, body: 'album', attachments, dueAt: clock.now() + minute });
  const result = await later.sendNow(id);
  expect(result.note).toContain('1 of 2 messages went');
  expect(result.note).toContain('may have been sent');
  await expect(open().sendNow(id)).rejects.toMatchObject({ status: 409 });
  expect(calls).toHaveLength(2);
});

test('a restart between batches resumes at the saved boundary', async () => {
  const later = open();
  const { id } = later.create({ conversationId, accountId, body: 'album', attachments, dueAt: clock.now() + minute });
  store.db.query("UPDATE send_later SET state = 'sending' WHERE id = ?").run(id);
  store.db.query(`INSERT INTO send_later_progress (schedule_id, batch_size, next_batch, message_id)
                  VALUES (?, 8, 1, 'first')`).run(id);
  const again = open();
  expect(again.get(id)?.note).toContain('Use Send now');
  expect(await again.sendNow(id)).toMatchObject({ state: 'sent', messageId: 'first' });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ clientId: id + '#1', body: '', attachments: attachments.slice(8) });
});

for (const legacy of [false, true]) {
  test(`a restart during a send ${legacy ? 'without' : 'with'} a reservation needs a new schedule`, async () => {
    const later = open();
    const { id } = later.create({ conversationId, accountId, body: 'once', dueAt: clock.now() + minute });
    store.db.query("UPDATE send_later SET state = 'sending' WHERE id = ?").run(id);
    if (!legacy) store.db.query('INSERT INTO send_later_progress (schedule_id, batch_size, in_flight) VALUES (?, 0, 1)').run(id);
    const again = open();
    expect(again.get(id)).toMatchObject({ state: 'failed', note: expect.stringContaining('may have been sent') });
    expect(() => again.edit(id, { body: 'changed' })).toThrow('may have been sent');
    await expect(again.sendNow(id)).rejects.toMatchObject({ status: 409 });
    await clock.advance(minute);
    await again.tick();
    expect(calls).toHaveLength(0);
  });
}

test('a failed final database write can finish the occurrence without dispatching the last batch again', async () => {
  const later = open();
  const { id } = later.create({ conversationId, accountId, body: 'once', dueAt: clock.now() + minute });
  store.db.exec(`CREATE TRIGGER fail_finish BEFORE UPDATE OF sent_count ON send_later
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END;`);
  expect(await later.sendNow(id)).toMatchObject({ state: 'failed', note: expect.stringContaining('Send now') });
  store.db.exec('DROP TRIGGER fail_finish');
  const again = open();
  expect(await again.sendNow(id)).toMatchObject({ state: 'sent', messageId: 'accepted' });
  expect(calls.map((b) => b.clientId)).toEqual([id]);
});
