import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageFact } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { HubServer } from '../src/server.ts';
import { Triage } from '../src/triage.ts';
import { FakeClock } from './fixtures/clock.ts';
import { Store } from '../src/store.ts';
import { markUnreadFrom } from '../src/unread.ts';
import { ReadQueue } from '../src/readqueue.ts';

const room = { nativeId: 'room', shape: 'group' } as const;
const cid = hubId('cnv', 'discord', room.nativeId);
const mid = (id: string) => hubId('msg', 'discord', id);
const all = { mentionsSelf: true, mentionsAll: true };
const counts = (last_read_ts: number | null, unread = 0, mentions = 0, wildcards = 0) => ({ last_read_ts, unread, mentions, wildcards });

function world(network: 'discord' | 'signal' = 'discord') {
  const store = new Store(':memory:', (raw) => raw ?? null);
  function account(label: string) {
    const a = store.createAccount({ network, label, color: '#111', adapter: network });
    store.ingest(a, { t: 'hello', network, version: 'test', capabilities: ['markRead', 'markUnread'] });
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: label, displayName: label } });
    store.ingest(a, { t: 'conversation', conversation: room });
    return a;
  }
  const a = account('first');
  const state = (acc = a, conversation = hubId('cnv', network, room.nativeId)) => store.one<ReturnType<typeof counts>>(
    "SELECT last_read_ts, unread, mentions, wildcards FROM vantage WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?", acc.id, conversation,
  )!;
  const put = (nativeId: string, ts: number, fields: Partial<MessageFact> = {}, acc = a, live = true) =>
    store.ingest(acc, { t: 'message', live, message: { nativeId, ts, conversation: 'room', author: 'peer', body: 'hi', ...fields } });
  const receipt = (upToTs: number, extra: { unread?: number; mentions?: number; wildcards?: number; manual?: boolean } = {}, acc = a) =>
    store.ingest(acc, { t: 'read', conversation: 'room', upToTs, ...extra });
  return { store, a, account, state, put, receipt, [Symbol.dispose]: () => store.db.close() };
}

test('Signal waits for a local read or read sync before advancing past disappearing messages', () => {
  using w = world('signal');
  const signalRoom = hubId('cnv', 'signal', room.nativeId);
  w.receipt(5);
  w.put('peer', 10, { ...all, extra: { expiresInSeconds: 60 } });
  w.put('update', 20, { author: 'first', kind: 'system' });
  expect(w.state()).toEqual(counts(5, 1, 1, 1));
  w.put('sent', 30, { author: 'first' });
  expect(w.state()).toEqual(counts(5, 1, 1, 1));
  w.receipt(10);
  expect(w.state()).toEqual(counts(10));
  w.put('next', 40, { extra: { expiresInSeconds: 60 } });
  w.put('history', 50, { author: 'first', kind: 'system' }, w.a, false);
  expect(w.state()).toEqual(counts(10, 1));
  expect(w.store.markRead(signalRoom, 40)).toMatchObject([{ accountId: w.a.id, upTo: 'next' }]);
  expect(w.state()).toEqual(counts(40));
  expect(w.store.markRead(signalRoom, { allAt: 60 })).toMatchObject([{ accountId: w.a.id, upTo: 'history' }]);
  expect(w.state()).toEqual(counts(60));
});

test('partial reads and older self history keep later messages, mentions and group alerts', () => {
  using w = world();
  w.put('one', 10, all);
  w.put('two', 20, { mentionsSelf: true });
  w.put('three', 30, all);
  w.put('mine', 15, { author: 'first' }, w.a, false);
  expect(w.state()).toEqual(counts(15, 2, 2, 1));
  w.store.markRead(cid, 20);
  expect(w.state()).toEqual(counts(20, 1, 1, 1));
  w.receipt(20);
  expect(w.state()).toEqual(counts(20, 1, 1, 1));
  w.put('late', 30, all, w.a, false);
  w.put('late', 30, all);
  w.put('live-self', 29, { author: 'first' });
  expect(w.state()).toEqual(counts(29, 2, 2, 2));
  w.store.markRead(cid, 30);
  expect(w.state()).toEqual(counts(30));
});

function orders(events: string[]): string[][] {
  return events.length ? events.flatMap((e) => orders(events.filter((other) => other !== e)).map((tail) => [e, ...tail])) : [[]];
}

for (const total of [false, true]) {
  test(`all 24 orders of local read, ${total ? 'superseded total' : 'network read'}, self history and mention agree`, () => {
    using w = world();
    const events: Record<string, () => void> = {
      local: () => w.store.markRead(cid, total ? 5 : 20),
      network: () => total ? w.receipt(8, { unread: 0 }) : w.receipt(25),
      backfill: () => w.put('old', 10, { author: 'first' }, w.a, false),
      peer: () => w.put('new', 30, all),
    };
    const permutations = orders(Object.keys(events));
    expect(permutations).toHaveLength(24);
    for (const order of permutations) {
      w.store.db.exec('SAVEPOINT before_reads');
      for (const name of order) events[name]!();
      expect(w.state(), order.join(' → ')).toEqual(counts(total ? 10 : 25, 1, 1, 1));
      w.store.db.exec('ROLLBACK TO before_reads; RELEASE before_reads');
    }
  });
}

test('only current totals override the tally, including count-only updates with no position', () => {
  using w = world();
  w.put('later', 40, all);
  w.receipt(30, { unread: 8, mentions: 3 });
  expect(w.state()).toEqual(counts(30, 8, 3, 1));
  w.put('old', 10, { author: 'first' }, w.a, false);
  w.put('tied', 30, { author: 'first' }, w.a, false);
  w.store.markRead(cid, 20);
  w.receipt(20, { unread: 0 });
  expect(w.state()).toEqual(counts(30, 8, 3, 1));
  w.receipt(0, { unread: 7, mentions: 1, wildcards: 2 });
  expect(w.state()).toEqual(counts(30, 7, 1, 1));
  w.store.markRead(cid, 40);
  w.receipt(30, { unread: 8, mentions: 3 });
  expect(w.state()).toEqual(counts(40));
  w.receipt(20, { manual: true });
  expect(w.state()).toEqual(counts(20, 1, 1, 1));
  w.receipt(10, { manual: true, unread: 5, mentions: 2, wildcards: 0 });
  expect(w.state()).toEqual(counts(10, 5, 2));
});

test('each account counts its own copies and mentions, excluding deleted and all self identities', () => {
  using w = world();
  const b = w.account('second');
  w.put('first-only', 20, { mentionsSelf: true });
  w.put('both', 30, all, b);
  w.put('both', 30);
  w.put('mine-too', 40, { author: 'second' });
  w.put('gone', 50, all);
  w.store.ingest(w.a, { t: 'delete', conversation: 'room', nativeId: 'gone' });
  w.receipt(10, { manual: true });
  w.receipt(10, { manual: true }, b);
  expect(w.state()).toEqual(counts(10, 2, 1));
  expect(w.state(b)).toEqual(counts(10, 1, 1, 1));
  const marks = w.store.markRead(cid, 20);
  expect(marks.find((m) => m.accountId === b.id)?.upTo).toBeNull();
  expect(marks.find((m) => m.accountId === w.a.id)?.upTo).toBe('first-only');
  expect(w.state()).toEqual(counts(20, 1));
  w.store.markRead(cid, 60);
  const sent: string[] = [];
  const link = { online: () => true, command: async (id: string) => { sent.push(id); } };
  markUnreadFrom(w.store, link, mid('first-only'));
  expect(sent).toEqual([w.a.id]);
  expect(w.state()).toEqual(counts(19, 2, 1));
  expect(w.state(b)).toEqual(counts(19, 1, 1, 1));
});

test('the network receives the latest message each account saw, breaking timestamp ties by ID', () => {
  using w = world();
  const b = w.account('second');
  w.put('shared', 10);
  w.put('shared', 10, {}, b);
  w.put('other', 20, {}, b);
  w.put('tied', 20, {}, b);
  const targets = new Map(w.store.markRead(cid, 20).map((m) => [m.accountId, m.upTo]));
  expect(targets.get(w.a.id)).toBe('shared');
  expect(targets.get(b.id)).toBe(mid('tied') > mid('other') ? 'tied' : 'other');
});

test('a backup cannot move an existing read point, even when it contains my own messages', () => {
  using w = world();
  w.store.markRead(cid, 10);
  w.put('new', 20, all);
  w.store.importBatch(w.a, { conversation: room, identities: [], messages: [
    { nativeId: 'sent', conversation: 'room', author: 'first', ts: 30, body: 'sent' },
    { nativeId: 'received', conversation: 'room', author: 'peer', ts: 40, body: 'received' },
  ] }, { dryRun: false, archiveNew: false, first: true, sourceSha: 'backup', runId: 'run' });
  expect(w.state()).toEqual(counts(10, 1, 1, 1));
  w.receipt(15);
  expect(w.state()).toEqual(counts(15, 1, 1, 1));
  w.put('received', 40);
  expect(w.state()).toEqual(counts(15, 2, 1, 1));
});

test('marking unread cancels a queued bulk read before it can undo the manual change', async () => {
  using w = world();
  const link = { online: () => true, command: async () => {} };
  const q = new ReadQueue(w.store, link);
  w.put('one', 10, all);
  q.add([cid], 20);
  expect(q.pending()).toBe(1);
  markUnreadFrom(w.store, link, mid('one'));
  expect(q.pending()).toBe(0);
  w.store.dirty.extra = [];
  await q.tick(30);
  expect(w.store.dirty.extra).toContainEqual({ t: 'readProgress', pending: 0, failed: 0 });
  expect(w.state()).toEqual(counts(9, 1, 1, 1));
});

for (const replacement of ['newer', 'same-target', 'same-tick']) {
  for (const batch of [false, true]) {
    for (const failure of [false, true]) {
      test(`a late ${batch ? 'batch' : 'single'} read ${failure ? 'failure' : 'success'} cannot change a ${replacement} replacement`, async () => {
        using w = world();
        if (batch) w.store.ingest(w.a, { t: 'hello', network: 'discord', version: 'test', capabilities: ['markReadMany'] });
        const started = Promise.withResolvers<string>();
        const finish = Promise.withResolvers<void>();
        const q = new ReadQueue(w.store, {
          online: () => true,
          command: async (_, c) => {
            started.resolve(c.t);
            await finish.promise;
            if (failure) throw new Error('offline');
          },
        });
        w.put('one', 10);
        q.add([cid], 10);
        const sending = q.tick(15);
        expect(await started.promise).toBe(batch ? 'markReadMany' : 'markRead');
        if (replacement === 'newer') w.put('two', 20);
        else if (replacement === 'same-target') w.receipt(0, { unread: 1 });
        else markUnreadFrom(w.store, { online: () => false, command: async () => {} }, mid('one'));
        expect(q.add([cid], replacement === 'same-tick' ? 10 : 20)).toBe(1);
        finish.resolve();
        await sending;
        expect(w.store.one('SELECT up_to, attempts, next_at FROM read_queue WHERE conversation_id = ?', cid))
          .toEqual({ up_to: replacement === 'newer' ? 'two' : 'one', attempts: 0, next_at: 0 });
      });
    }
  }
}

test('old database copies retain their shared flags and new copies keep the account flags', () => {
  using w = world();
  w.put('old', 40, all);
  w.store.db.query('UPDATE message_seen SET mention = NULL WHERE message_id = ?').run(mid('old'));
  w.put('new', 50, { mentionsSelf: true });
  w.store.markRead(cid, 20);
  expect(w.state()).toEqual(counts(20, 2, 2, 1));
});

for (const legacy of [false, true]) {
  test(`a network copy on a second account keeps ${legacy ? 'old' : 'new'} backups isolated on the first`, () => {
    using w = world();
    const b = w.account('second');
    w.store.importBatch(w.a, { conversation: room, identities: [], messages: [
      { nativeId: 'backup', conversation: 'room', author: 'peer', ts: 20, body: 'hi' },
    ] }, { dryRun: false, archiveNew: false, first: true, sourceSha: 'backup', runId: 'run' });
    if (legacy) w.store.db.query('UPDATE message_seen SET mention = NULL WHERE message_id = ?').run(mid('backup'));
    expect(w.store.markRead(cid, 5).every((m) => m.upTo === null)).toBe(true);
    w.put('backup', 20, all, b);
    w.store.markRead(cid, 10);
    expect(w.state()).toEqual(counts(10));
    expect(w.state(b)).toEqual(counts(10, 1, 1, 1));
    const targets = new Map(w.store.markRead(cid, 20).map((m) => [m.accountId, m.upTo]));
    expect(targets.get(w.a.id)).toBeNull();
    expect(targets.get(b.id)).toBe('backup');
    const sent: string[] = [];
    markUnreadFrom(w.store, { online: () => true, command: async (id) => { sent.push(id); } }, mid('backup'));
    expect(sent).toEqual([b.id]);
    expect(w.state()).toEqual(counts(19));
    w.put('backup', 20);
    w.put('backup', 20);
    expect(w.state()).toEqual(counts(19, 1));
    w.store.markRead(cid, 19);
    expect(w.state()).toEqual(counts(19, 1));
  });
}

test('older self messages moving forward through empty intervals preserve later counts until they cross a peer', () => {
  using w = world();
  w.put('middle', 20, { mentionsSelf: true });
  w.put('newest', 40, all);
  for (const ts of [5, 10, 15, 20, 25, 40]) {
    w.put('self-' + ts, ts, { author: 'first' }, w.a, false);
    expect(w.state()).toEqual(ts < 20 ? counts(ts, 2, 2, 1) : ts < 40 ? counts(ts, 1, 1, 1) : counts(ts));
  }
});

test('a failed write on one account rolls back the entire local read', () => {
  using w = world();
  const b = w.account('second');
  w.put('one', 20, all);
  w.put('one', 20, all, b);
  w.store.db.exec(`CREATE TEMP TRIGGER block_read BEFORE UPDATE OF last_read_ts ON vantage
    WHEN EXISTS(SELECT 1 FROM vantage WHERE last_read_ts = 20) BEGIN SELECT RAISE(ABORT, 'stop read'); END`);
  expect(() => w.store.markRead(cid, 20)).toThrow('stop read');
  for (const a of [w.a, b]) expect(w.state(a)).toMatchObject({ last_read_ts: null, unread: 1, mentions: 1, wildcards: 1 });
});

test('self history after a deletion uses the surviving newer messages', () => {
  using w = world();
  w.store.markRead(cid, 10);
  w.put('deleted', 20, all);
  w.put('stays', 30, { mentionsSelf: true });
  w.store.ingest(w.a, { t: 'delete', conversation: 'room', nativeId: 'deleted' });
  w.put('mine', 15, { author: 'first' }, w.a, false);
  expect(w.state()).toEqual(counts(15, 1, 1));
});

test('counts without a position leave an unknown position unset and end with the next read', () => {
  using w = world();
  w.put('later', 30, all);
  w.receipt(0, { unread: 8, mentions: 3 });
  expect(w.state()).toEqual(counts(null, 8, 3, 1));
  w.put('mine', 15, { author: 'first' }, w.a, false);
  expect(w.state()).toEqual(counts(15, 1, 1, 1));
  w.store.dirty.conversations.clear();
  w.receipt(0);
  expect(w.store.markRead(cid, 10)).toEqual([{ accountId: w.a.id, upTo: null }]);
  expect(w.store.dirty.conversations.has(cid)).toBe(false);
  expect(w.state()).toEqual(counts(15, 1, 1, 1));
});

test('a deleted message cannot be the target of a network read', () => {
  using w = world();
  w.put('one', 10);
  w.put('removed', 20);
  w.store.ingest(w.a, { t: 'delete', conversation: 'room', nativeId: 'removed' });
  expect(w.store.markRead(cid, 20)).toEqual([{ accountId: w.a.id, upTo: 'one' }]);
});

const backupRoom = { ...room, nativeId: 'backup-only' };
const backupId = hubId('cnv', 'discord', backupRoom.nativeId);
function slice(w: ReturnType<typeof world>, ts: number, first: boolean, gone = false, runId = 'run') {
  const message = { nativeId: 'new-' + ts, conversation: backupRoom.nativeId, author: 'peer', ts, body: 'hi' };
  w.store.importBatch(w.a, { conversation: backupRoom, identities: [], messages: ts ? [
    gone ? { ...message, gone: { how: 'deleted' } } : message,
  ] : [] }, { dryRun: false, archiveNew: false, first, sourceSha: 'backup', runId });
}

for (const initial of ['empty', 'deleted', 'ordinary']) {
  test(`a backup initializes the position through its last slice when the first is ${initial}`, () => {
    using w = world();
    slice(w, initial === 'empty' ? 0 : 10, true, initial === 'deleted');
    slice(w, 20, false);
    slice(w, 30, false);
    w.put('new-30', 30, { conversation: backupRoom.nativeId });
    expect(w.state(w.a, backupId)).toEqual(counts(30));
  });
}

test('another import, a read or incoming news between slices ends the initial backup read', () => {
  for (const event of ['other run', 'local', 'network', 'peer']) {
    using w = world();
    slice(w, 10, true);
    if (event === 'local') w.store.markRead(backupId, 15);
    if (event === 'network') w.store.ingest(w.a, { t: 'read', conversation: backupRoom.nativeId, upToTs: 10, unread: 3 });
    if (event === 'peer') w.put('peer', 15, { ...all, conversation: backupRoom.nativeId });
    const before = w.state(w.a, backupId);
    const runId = event === 'other run' ? 'other' : 'run';
    slice(w, 20, event === 'other run', false, runId);
    slice(w, 30, false, false, runId);
    expect(w.state(w.a, backupId), event).toEqual(before);
  }
});

test('a followed post counts and rewinds by discovery, including a reply dated in the future', () => {
  using w = world();
  w.store.db.query("UPDATE conversation SET variant = 'follow' WHERE id = ?").run(cid);
  for (const [id, ts, at] of [['one', 1000, 2000], ['two', 1500, 3000], ['three', 5005, 5000]] as const) {
    w.put(id, ts, all);
    w.store.db.query('INSERT INTO post_follow_found (message_id, conversation_id, at) VALUES (?, ?, ?)').run(mid(id), cid, at);
  }
  w.put('browsed', 6000, {}, w.a, false);
  w.store.markRead(cid, 2000);
  expect(w.state()).toEqual(counts(2000, 2, 2, 2));
  w.store.markRead(cid, 6000);
  const sent: string[] = [];
  const link = { online: () => true, command: async (id: string) => { sent.push(id); } };
  markUnreadFrom(w.store, link, mid('two'));
  expect(w.state()).toEqual(counts(2999, 2, 2, 2));
  markUnreadFrom(w.store, link, mid('three'));
  expect(w.state()).toEqual(counts(4999, 1, 1, 1));
  expect(sent).toEqual([]);
});

test('stored posts stay read across a manual rewind', () => {
  using w = world();
  w.store.db.query("UPDATE conversation SET variant = 'posts' WHERE id = ?").run(cid);
  w.put('one', 10, all);
  expect(w.state()).toEqual(counts(null));
  w.receipt(5, { manual: true });
  expect(w.state()).toEqual(counts(5));
  w.receipt(10, { unread: 4, mentions: 2 });
  expect(w.state()).toEqual(counts(10));
});

for (const kind of ['feed', 'request']) {
  test(`a ${kind} stays local at enqueue and on draining a previously queued batch`, async () => {
    using w = world();
    w.store.ingest(w.a, { t: 'hello', network: 'discord', version: 'test', capabilities: ['markReadMany', 'markUnread'] });
    const sent: string[] = [];
    const link = { online: () => true, command: async (id: string) => { sent.push(id); } };
    const q = new ReadQueue(w.store, link);
    w.put('one', 10);
    q.add([cid], 10);
    expect(q.pending()).toBe(1);
    if (kind === 'feed') w.store.db.query("UPDATE conversation SET variant = 'feed' WHERE id = ?").run(cid);
    else w.store.db.query(`INSERT INTO add_request (id, account_id, native_id, kind, target_kind, target_id, ts, answers)
      VALUES ('pending', ?, 'request', 'message', 'conversation', ?, 10, '[]')`).run(w.a.id, cid);
    await q.tick(15);
    expect(q.pending()).toBe(0);
    markUnreadFrom(w.store, link, mid('one'));
    expect(q.add([cid], 20)).toBe(1);
    expect(q.pending()).toBe(0);
    expect(sent).toEqual([]);
  });
}

test('a read queued by an older hub still settles', async () => {
  using w = world();
  w.put('one', 10);
  w.store.db.query("INSERT INTO read_queue (account_id, conversation_id, up_to, created_at) VALUES (?, ?, 'one', 10)").run(w.a.id, cid);
  const sent: string[] = [];
  const q = new ReadQueue(w.store, { online: () => true, command: async (id) => { sent.push(id); } });
  await q.tick(15);
  expect(sent).toEqual([w.a.id]);
  expect(q.pending()).toBe(0);
});

test('an older network copy keeps its mention flags when another account gets the message', () => {
  using w = world();
  const b = w.account('second');
  w.put('old', 40);
  w.store.db.query('UPDATE message_seen SET mention = NULL WHERE message_id = ?').run(mid('old'));
  w.put('old', 40, all, b);
  w.store.markRead(cid, 20);
  expect(w.state()).toEqual(counts(20, 1));
  expect(w.state(b)).toEqual(counts(20, 1, 1, 1));
});

test('a failed batch backs off only the original requests, even when replacing a legacy row', async () => {
  using w = world();
  w.store.ingest(w.a, { t: 'hello', network: 'discord', version: 'test', capabilities: ['markReadMany'] });
  w.store.ingest(w.a, { t: 'conversation', conversation: { ...room, nativeId: 'two' } });
  const other = hubId('cnv', 'discord', 'two');
  w.put('one', 10);
  w.put('second', 10, { conversation: 'two' });
  const entered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const q = new ReadQueue(w.store, {
    online: () => true,
    command: async (_, c) => {
      entered.resolve(c.t === 'markReadMany' ? c.items.length : 0);
      await release.promise;
      throw new Error('offline');
    },
  });
  expect(q.add([cid, other], 10)).toBe(2);
  w.store.db.query('UPDATE read_queue SET request_id = NULL WHERE conversation_id = ?').run(cid);
  const work = q.tick(10);
  expect(await entered.promise).toBe(2);
  w.receipt(0, { unread: 1 });
  expect(q.add([cid], 10)).toBe(1);
  release.resolve();
  await work;
  const row = (id: string) => w.store.one('SELECT attempts, next_at FROM read_queue WHERE conversation_id = ?', id);
  expect(row(cid)).toEqual({ attempts: 0, next_at: 0 });
  expect(row(other)).toEqual({ attempts: 1, next_at: 30_010 });
});

test('mark all clears future and count-only unreads without hiding the next normal arrival', () => {
  using w = world();
  const b = w.account('second');
  const q = new ReadQueue(w.store, { online: () => false, command: async () => {} });
  w.put('ahead', 12_000, all);
  w.receipt(13_000, { unread: 0 }, b);
  w.receipt(0, { unread: 1 }, b);
  expect(q.add([cid], 10_000)).toBe(1);
  expect(w.state()).toEqual(counts(10_000));
  expect(w.state(b)).toEqual(counts(13_000));
  expect(w.store.raw('SELECT account_id, up_to FROM read_queue')).toEqual([{ account_id: w.a.id, up_to: 'ahead' }]);
  expect(q.add([cid], 10_000)).toBe(0);
  w.put('next', 10_001, all);
  w.receipt(10_000);
  expect(w.state()).toEqual(counts(10_000, 1, 1, 1));
  w.receipt(9_999, { manual: true });
  expect(w.state()).toEqual(counts(9_999, 2, 2, 2));
});

test('a bad date in another account or a backup cannot cover a later network copy', () => {
  using w = world();
  const b = w.account('second');
  const future = Date.UTC(2099, 1);
  w.put('future', future, all, b);
  w.store.importBatch(w.a, { conversation: room, identities: [], messages: [
    { nativeId: 'archive', conversation: 'room', author: 'peer', ts: future, body: 'hi' },
  ] }, { dryRun: false, archiveNew: false, first: true, sourceSha: 'backup', runId: 'run' });
  const q = new ReadQueue(w.store, { online: () => false, command: async () => {} });
  q.add([cid], 10_000);
  w.put('future', future);
  w.put('archive', future);
  w.put('next', 10_001, all, b);
  w.store.markRead(cid, 10_000);
  expect(w.state()).toEqual(counts(10_000, 2));
  expect(w.state(b)).toEqual(counts(10_000, 1, 1, 1));
});

test('the HTTP routes distinguish an explicit through-time from reading the entire chat', async () => {
  using w = world();
  const clock = new FakeClock(10_000);
  const dir = mkdtempSync(join(tmpdir(), 'read-markers-'));
  const sent: string[] = [];
  const sup = {
    authorize: () => null, online: () => true,
    command: async (_: string, cmd: { t: string; upTo: string }) => { if (cmd.t === 'markRead') sent.push(cmd.upTo); },
  };
  const readQueue = new ReadQueue(w.store, sup as any);
  const hub = new HubServer(w.store, sup as any, new Triage(w.store), {
    port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 'test', clock, readQueue,
  });
  try {
    const url = 'http://127.0.0.1:' + hub.start().port;
    const post = async (path: string, body: object) => {
      const r = await fetch(url + path, { method: 'POST', body: JSON.stringify(body) });
      expect(r.status).toBe(200);
      return r.json();
    };
    w.put('ahead', 12_000, all);
    for (const path of [`/api/conversations/${cid}/read`, `/api/chats/${cid}/read`]) {
      w.receipt(9_000, { manual: true });
      await post(path, { upToTs: 10_000 });
      expect(w.state()).toEqual(counts(10_000, 1, 1, 1));
      expect(sent).toEqual([]);
      await post(path, {});
      expect(w.state()).toEqual(counts(10_000));
      expect(sent.splice(0)).toEqual(['ahead']);
    }
    w.receipt(9_000, { manual: true });
    expect(await post('/api/read-all', { conversations: [cid] })).toMatchObject({ marked: 1, pending: 1 });
    expect(w.state()).toEqual(counts(10_000));
    await readQueue.tick(clock.now());
    expect(sent).toEqual(['ahead']);
  } finally {
    hub.stop();
    hub.auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
