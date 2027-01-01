/** Forget must outlast devices, backup imports and queueing a second account's copy. */
import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_RETENTION, type ForwardView, type MessageFact } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { ActivityStore } from '../src/activity.ts';
import { preferences } from '../src/preferences.ts';
import { savedViews } from '../src/saved.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { memTempDir } from './fixtures/memdir.ts';

const keep = { ...DEFAULT_RETENTION, adversarial: true, edits: true, deleted: true, disappearing: true };
const chat = { nativeId: 'room', shape: 'group' } as const;
const mid = (nativeId: string) => hubId('msg', 'signal', nativeId);
const msg = (nativeId: string, body = 'orchard'): MessageFact => ({
  nativeId, body, conversation: chat.nativeId, author: 'peer', ts: 3000,
  attachments: [{ kind: 'file', url: 'https://example.org/document', name: 'cobblestone.txt', alt: 'lantern' }],
  extra: { embeds: [{ title: 'marzipan' }], poll: { question: 'Day?', options: [{ id: 'a', text: 'Monday' }, { id: 'b', text: 'Friday' }] } },
});
const forward: ForwardView = { messageId: null, conversationId: null, authorId: null, authorName: null, network: null, source: null, ts: null, text: 'forwarded words' };

function world() {
  const dir = memTempDir('dither-forget-');
  const open = () => new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  let store = open();
  store.setRetention(keep);
  function account(label: string) {
    const a = store.createAccount({ network: 'signal', label, color: '#000', adapter: 'signal' });
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: label, displayName: label } });
    store.ingest(a, { t: 'conversation', conversation: chat });
    return a;
  }
  const first = account('first');
  const other = account('second');
  return {
    first, other,
    get s() { return store; },
    restart() {
      store.db.close();
      store = open();
    },
    put: (message: MessageFact, acc: AccountRow = first, live = true) => store.ingest(acc, { t: 'message', message, live }),
    gone: (nativeId: string, expired = false) => store.ingest(first, { t: 'delete', nativeId, conversation: chat.nativeId, ...(expired ? { reason: 'expired' as const } : {}) }),
    load: (message: MessageFact & { gone?: { how: 'deleted' | 'disappeared' } }, dryRun = false, sourceSha = 'backup') => store.importBatch(other,
      { conversation: chat, identities: [], messages: [message] }, { dryRun, sourceSha, runId: 'run', first: true, archiveNew: false }),
    [Symbol.dispose]() {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const kind of ['deleted', 'disappeared'] as const) {
  test(`forgetting ${kind} survives a restart, second account, retention changes and imports`, () => {
    using w = world();
    const m = msg('original');
    const id = mid(m.nativeId);
    w.put(m);
    w.gone(m.nativeId, kind === 'disappeared');
    w.put({ ...m, body: '', attachments: [], extra: undefined }, w.first, false);
    expect(w.s.messageView(id)).toMatchObject({ body: m.body, gone: { how: kind, kept: true } });
    expect(w.s.messageView(id)?.attachments).toHaveLength(1);
    expect(w.s.eraseKept(kind)).toBe(1);
    expect(w.s.eraseKept(kind)).toBe(0);
    w.restart();
    w.s.setRetention(DEFAULT_RETENTION);
    const tap = w.s.tap(w.other.id, chat.nativeId);
    expect(w.put(m, w.other, false)).toEqual([]);
    expect(tap.seen.get(m.nativeId)).toEqual({ ts: m.ts, fresh: false });
    w.s.untap(tap);
    w.s.setRetention(keep);
    expect(w.s.messageView(id)).toMatchObject({ body: '', attachments: [], gone: { how: kind, kept: false } });
    expect(w.put({ ...m, editedTs: 5000, body: 'new words' }, w.other)).toEqual([]);
    for (const dry of [true, false]) {
      expect(w.load(m, dry)).toMatchObject({ new: 0, same: 1, filled: 0, kept: 0 });
      expect(w.load({ ...m, gone: { how: kind } }, dry)).toMatchObject({ same: 1, filled: 0, kept: 0 });
    }
    expect(w.s.messageView(id)).toMatchObject({ body: '', attachments: [], gone: { how: kind, kept: false } });
    expect(w.s.keptKinds()[kind]).toBe(false);
    expect(w.s.raw('PRAGMA foreign_key_check')).toEqual([]);
  });
}

test('a backup may fill an unretained shell, but cannot refill it after Forget', () => {
  using w = world();
  const m = msg('unkept');
  w.s.setRetention(DEFAULT_RETENTION);
  w.put(m);
  w.gone(m.nativeId);
  w.s.setRetention(keep);
  w.put(m, w.other, false);
  expect(w.s.messageView(mid(m.nativeId))).toMatchObject({ body: '', attachments: [], embeds: [] });
  expect(w.load(m)).toMatchObject({ filled: 1, kept: 1 });
  expect(w.s.eraseKept('deleted')).toBe(1);
  expect(w.load(m)).toMatchObject({ filled: 0, kept: 0, same: 1 });
  expect(w.s.messageView(mid(m.nativeId))?.body).toBe('');
});

test('erasure drops the message’s versions, conflicts, forwarded text, rich fields and search entries', () => {
  using w = world();
  const s = w.s;
  const id = mid('rich');
  w.put(msg('rich', 'early draft'));
  w.put({ ...msg('rich'), editedTs: 4000 });
  w.put(msg('other', 'unrelated'));
  w.put({ ...msg('other', 'replacement'), editedTs: 4500 });
  expect(w.load(msg('rich', 'different'))).toMatchObject({ conflicts: 1 });
  s.recordForward(id, forward);
  const vote = () => s.ingest(w.first, { t: 'pollUpdate', conversation: chat.nativeId, message: 'rich', vote: { voter: 'peer', options: ['a'], seq: 1, ts: 4200 } });
  vote();
  w.gone('rich');
  const indexed = () => [
    s.one("SELECT 1 FROM message_fts WHERE message_fts MATCH 'orchard'"),
    s.one("SELECT 1 FROM search_time WHERE search_time MATCH 'orchard'"),
    s.one("SELECT 1 FROM search_detail WHERE search_detail MATCH 'cobblestone OR lantern OR marzipan' AND rowid = (SELECT key FROM search_key WHERE msg = ?)", id),
  ].map(Boolean);
  expect(indexed()).toEqual([true, true, true]);
  expect(s.messageView(id)?.poll?.question).toBe('Day?');
  expect(s.messageHistory(id)?.versions).toHaveLength(2);
  expect(s.eraseKept('deleted')).toBe(1);
  expect(indexed()).toEqual([false, false, false]);
  expect(s.importConflicts('backup')).toEqual([]);
  expect(() => s.decideImportConflict(id, 'body', 'backup', 'take-source')).toThrow('no such conflict');
  s.recordForward(id, forward);
  vote();
  const view = s.messageView(id)!;
  expect(view).toMatchObject({ body: '', embeds: [], attachments: [], gone: { kept: false } });
  expect(view.forward).toBeUndefined();
  expect(view.poll).toBeUndefined();
  expect(s.messageHistory(id)?.versions).toEqual([{ body: '', at: 4000 }]);
  expect(s.messageHistory(mid('other'))?.versions).toHaveLength(2);
  for (const table of ['poll_vote', 'poll_state', 'forward_sent']) expect(s.one(`SELECT 1 FROM ${table} WHERE message_id = ?`, id)).toBeNull();
});

test('undoing an import cannot discard the decision to forget, even after the message row goes away', () => {
  using w = world();
  const m = { ...msg('archived'), gone: { how: 'deleted' as const } };
  expect(w.load(m)).toMatchObject({ new: 1, kept: 1 });
  expect(w.s.eraseKept('deleted')).toBe(1);
  expect(w.s.undoImport('backup')).toEqual({ removed: 1 });
  w.restart();
  for (const dryRun of [true, false]) expect(w.load(m, dryRun)).toMatchObject({ new: 0, same: 1 });
  const tap = w.s.tap(w.other.id, chat.nativeId);
  expect(w.put(m, w.other, false)).toEqual([]);
  expect(tap.seen.get(m.nativeId)).toEqual({ ts: m.ts, fresh: false });
  w.s.untap(tap);
  expect(w.put(m, w.other)).toEqual([]);
  expect(w.s.messageView(mid('archived'))).toBeNull();
  w.s.db.query('DELETE FROM conversation WHERE id = ?').run(hubId('cnv', 'signal', chat.nativeId));
  expect(w.s.one('SELECT 1 FROM message_forget')).toBeNull();
});

test('the last preview alone makes a message forgettable, and other kinds stay untouched', () => {
  using w = world();
  w.put({ ...msg('preview', ''), attachments: [], extra: { embeds: [{ title: 'orchard' }] } });
  w.gone('preview');
  w.put(msg('expired'));
  w.gone('expired', true);
  expect(w.s.keptKinds()).toMatchObject({ deleted: true, disappeared: true });
  expect(w.s.messageView(mid('preview'))?.gone?.kept).toBe(true);
  w.s.setRetention({ ...keep, adversarial: false });
  expect(w.s.messageView(mid('preview'))).toMatchObject({ gone: { kept: false }, embeds: [] });
  w.s.setRetention(keep);
  expect(w.s.eraseKept('deleted')).toBe(1);
  expect(w.s.keptKinds()).toMatchObject({ deleted: false, disappeared: true });
  expect(w.s.messageView(mid('preview'))?.embeds).toEqual([]);
  expect(w.s.messageView(mid('expired'))?.body).toBe('orchard');
});

test('a rejected removal rolls back the marker, text, files and search changes together', () => {
  using w = world();
  w.put(msg('abort'));
  w.gone('abort');
  w.s.db.exec(`CREATE TEMP TRIGGER reject_removal BEFORE DELETE ON attachment
    BEGIN SELECT RAISE(ABORT, 'removal refused'); END`);
  expect(() => w.s.eraseKept('deleted')).toThrow('removal refused');
  expect(w.s.one('SELECT 1 FROM message_forget')).toBeNull();
  expect(w.s.messageView(mid('abort'))?.body).toBe('orchard');
  expect(w.s.messageView(mid('abort'))?.attachments).toHaveLength(1);
  expect(w.s.one("SELECT 1 FROM message_fts WHERE message_fts MATCH 'orchard'")).toBeTruthy();
});

test('Forget clears words from linked notifications even when composition finishes late', () => {
  using w = world();
  w.put(msg('notice'));
  const activity = new ActivityStore(w.s);
  activity.setSettings({ enabled: true });
  const id = activity.notification({ kind: 'message', messageId: mid('notice') })!;
  const compose = () => activity.composed(id, { title: 'new words', body: 'orchard', look: { tier: 'push' }, computerInUse: null });
  const words = () => w.s.one('SELECT title, body, look FROM notification WHERE id = ?', id);
  compose();
  expect(words()).toMatchObject({ body: 'orchard' });
  w.gone('notice');
  expect(w.s.eraseKept('deleted')).toBe(1);
  expect(words()).toEqual({ title: null, body: null, look: null });
  compose();
  expect(words()).toEqual({ title: null, body: null, look: null });
});

test('unretained deletion removes earlier edits, conflicts and notification text without preventing a later backup import', () => {
  using w = world();
  w.s.setRetention(DEFAULT_RETENTION);
  const id = mid('ordinary');
  w.put(msg('ordinary', 'initial'));
  w.put({ ...msg('ordinary'), editedTs: 4000 });
  expect(w.load(msg('ordinary', 'conflicting'))).toMatchObject({ conflicts: 1 });
  expect(w.s.messageHistory(id)?.versions).toHaveLength(2);
  const activity = new ActivityStore(w.s);
  activity.setSettings({ enabled: true });
  const notification = activity.notification({ kind: 'message', messageId: id })!;
  const compose = () => activity.composed(notification, { title: 'title', body: 'orchard', look: { tier: 'push' }, computerInUse: null });
  compose();
  w.gone('ordinary');
  expect(w.s.keptKinds()).toMatchObject({ deleted: false, edits: false });
  expect(w.s.messageHistory(id)?.versions).toEqual([{ body: '', at: 4000 }]);
  expect(w.s.importConflicts('backup')).toEqual([]);
  compose();
  expect(w.s.one('SELECT title, body, look FROM notification WHERE id = ?', notification)).toEqual({ title: null, body: null, look: null });
  expect(w.s.eraseKept('deleted')).toBe(0);
  expect(w.s.one('SELECT 1 FROM message_forget')).toBeNull();
  expect(w.load(msg('ordinary'))).toMatchObject({ filled: 1, kept: 1 });
});

test('a deleted replay can introduce a new account to a chat without restoring the text', () => {
  using w = world();
  const acc = w.s.createAccount({ network: 'signal', label: 'later', color: '#000', adapter: 'signal' });
  const cid = hubId('cnv', 'signal', chat.nativeId);
  w.put(msg('shared'));
  w.gone('shared');
  w.s.eraseKept('deleted');
  w.s.flush();
  w.put(msg('shared'), acc, false);
  expect(w.s.dirty.conversations.has(cid)).toBe(true);
  expect(w.s.messageView(mid('shared'))?.seenVia).toContain(acc.id);
  expect(w.s.messageView(mid('shared'))?.body).toBe('');
});

test('a saved reminder keeps its note and loses its preview even after the network refreshes it', () => {
  using w = world();
  w.put(msg('saved'));
  const saved = { message: 'saved', conversation: chat.nativeId, savedAt: 1, dueAt: 2, note: 'my note', summary: { author: 'peer', text: 'orchard' } };
  const refresh = () => w.s.ingest(w.first, { t: 'saved', complete: true, saved: [saved] });
  refresh();
  expect(savedViews(w.s.db)[0]?.summary?.text).toBe('orchard');
  w.gone('saved');
  w.s.eraseKept('deleted');
  expect(savedViews(w.s.db)[0]).toMatchObject({ note: 'my note', summary: null });
  refresh();
  const due: unknown[] = [];
  w.s.reminderDue = (r) => due.push(r);
  w.s.ingest(w.first, { t: 'reminderDue', saved });
  expect(due).toMatchObject([{ messageId: mid('saved'), dueAt: 2, summary: null }]);
  expect(savedViews(w.s.db)[0]).toMatchObject({ note: 'my note', dueAt: 2, summary: null });
});

test('erasure removes active, revoked and withdrawn topic words, even with pending projections and backfill', async () => {
  using w = world();
  w.put(msg('topic'));
  const id = mid('topic');
  const model = preferences(w.s.db);
  const put = w.s.db.query(`INSERT INTO attn_answer (id, message_id, answer, source, reason, at)
    VALUES (?, ?, 'louder', 'sheet', 'topic_matters', 3000)`);
  for (const key of ['withdrawn', 'revoked', 'active']) put.run(key, id);
  model.sync(3000);
  model.forget('answer:revoked', true, 3000);
  w.s.db.exec("DELETE FROM attn_answer WHERE id = 'withdrawn'");
  const worth = () => model.estimate({ topics: ['orchard'] }, 3000).mean;
  expect(worth()).toBeGreaterThan(0);
  w.gone('topic');
  put.run('pending', id);
  expect(w.s.eraseKept('deleted')).toBe(1);
  const topics = () => w.s.raw("SELECT * FROM evidence WHERE subject_kind = 'topic'");
  expect(topics()).toEqual([]);
  expect(worth()).toBe(0);
  w.restart();
  await preferences(w.s.db).start(3000);
  expect(topics()).toEqual([]);
});
