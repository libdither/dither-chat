/** The reply arrow follows the surviving turn, even if a message went away after the hub counted it. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Attention, type ConvState } from '../src/attention.ts';
import { ReplyMarks } from '../src/replymarks.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const now = Date.UTC(2026, 9, 1, 9);
const first = now - 60_000;
const second = now - 30_000;
const cid = hubId('cnv', 'matrix', 'chat');
const mid = (id: string) => hubId('msg', 'matrix', id);
let store: Store;
let acc: AccountRow;
let att: Attention;

beforeEach(() => {
  store = new Store(':memory:', (url) => url ?? null);
  const a = store.createAccount({ network: 'matrix', label: 'a', color: '#000', adapter: 'matrix' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  acc = store.account(a.id)!;
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chat', shape: 'direct', participants: ['me', 'peer'] } });
  att = new Attention(store, new Triage(store), () => now);
  att.rescoreAll();
  store.flush();
});
afterEach(() => store.db.close());

function say(nativeId: string, ts: number, overrides: Partial<P.MessageFact> = {}) {
  store.ingest(acc, { t: 'message', live: true, message: { nativeId, conversation: 'chat', author: 'peer', ts, body: 'hi', ...overrides } });
}
function remove(nativeId: string, reason?: 'expired') {
  store.ingest(acc, { t: 'delete', conversation: 'chat', nativeId, reason });
}
function flush() {
  const changed = store.flush().flatMap((e) => (e.t === 'conversation' ? [e.conversation.id] : []));
  return att.sync(changed).flatMap((e) => (e.t === 'attention' ? e.items : [])).find((v) => v.id === cid);
}
const state = () => JSON.parse(store.one<{ state: string }>('SELECT state FROM conv_feature WHERE conversation_id = ?', cid)!.state) as ConvState;

test('deleting the only message clears the arrow and its hold in the next update, even with no last message left', () => {
  say('one', first);
  flush();
  new ReplyMarks(store).setMessage(mid('one'), 'needs', { now });
  expect(flush()).toMatchObject({ owedSince: first, replyMark: 'needs' });
  remove('one');
  const cleared = flush();
  expect(cleared?.owedSince).toBeNull();
  expect(cleared?.replyMark).toBeUndefined();
  expect(cleared?.needsReply).toBeUndefined();
  expect(att.owedTurns()).toEqual([]);
  expect(att.waiting).toBe(false);
});

test('deleting the last of several messages keeps the original age, deleting the first moves it forward', () => {
  say('one', first);
  say('two', second);
  say('three', now);
  expect(flush()?.owedSince).toBe(first);
  remove('three');
  flush();
  expect(att.view(cid)?.owedSince).toBe(first);
  expect(state().turn?.count).toBe(2);
  remove('one');
  expect(flush()?.owedSince).toBe(second);
  expect(state().turn?.count).toBe(1);
});

test('withdrawing your answer reopens the earlier turn and removes the recorded answer', () => {
  say('one', first);
  say('answer', second, { author: 'me' });
  flush();
  expect(att.owedTurns()).toMatchObject([{ addressed: first, answeredAt: second }]);
  remove('answer');
  expect(flush()?.owedSince).toBe(first);
  expect(state().tally.replied).toBe(0);
  expect(att.owedTurns()).toMatchObject([{ addressed: first, answeredAt: null }]);
});

test('a reaction and older history in the same batch do not delay a deletion', () => {
  say('one', second);
  say('two', second);
  expect(flush()?.owedSince).toBe(second);
  say('older', first);
  store.ingest(acc, { t: 'reaction', conversation: 'chat', message: 'one', author: 'me', key: '👍' });
  remove('two');
  expect(flush()?.owedSince).toBeNull();
  expect(att.owedTurns()).toMatchObject([{ addressed: first, answeredAt: second, timed: false }]);
  expect(att.waiting).toBe(false);
});

test('a group mention can go away under newer chatter, and late triage cannot bring it back', () => {
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chat', shape: 'group', participants: ['me', 'peer', 'other'] } });
  say('chatter', first);
  say('ping', second, { mentionsSelf: true });
  say('later', now, { author: 'other' });
  expect(flush()?.owedSince).toBe(second);
  remove('ping');
  expect(flush()?.owedSince).toBeNull();
  att.triaged(mid('ping'), { decision: 'push', reasons: [], facts: { question: true } });
  flush();
  expect(state().turn?.addressed).toBeNull();
  expect(state().lastPush).toBeNull();
});

test('expiry drops the obligation even though the disappearing message keeps its place in the preview', () => {
  say('one', first);
  expect(flush()?.owedSince).toBe(first);
  remove('one', 'expired');
  expect(flush()?.owedSince).toBeNull();
  expect(store.conversationView(cid)?.lastMessageAt).toBe(first);
});

test('a full page followed by a deletion at the same timestamp still sends the final score', () => {
  for (let i = 0; i < 500; i++) say('prior-' + i, second, { author: 'me' });
  say('latest', second);
  while (att.pump() > 0);
  expect(flush()?.owedSince).toBe(second);
  remove('latest');
  expect(flush()).toBeUndefined();
  while (att.pump() > 0);
  expect(flush()?.owedSince).toBeNull();
  expect(att.waiting).toBe(false);
});

test('a deletion learned from history and undoing an import both remove previously counted messages', () => {
  const opts = { sourceSha: 'history', runId: 'run', dryRun: false, archiveNew: false, first: true };
  const conversation = { nativeId: 'chat', shape: 'direct' as const, participants: ['me', 'peer'] };
  const base = { conversation: 'chat', author: 'peer', body: 'hi' };
  say('one', first);
  flush();
  store.importBatch(acc, {
    conversation,
    identities: [],
    messages: [
      { ...base, nativeId: 'one', ts: first, gone: { how: 'deleted' } },
      { ...base, nativeId: 'two', ts: second },
    ],
  }, opts);
  expect(flush()?.owedSince).toBe(second);
  expect(store.undoImport(opts.sourceSha)).toEqual({ removed: 1 });
  expect(flush()?.owedSince).toBeNull();
});

test('on upgrade an already stuck arrow is repaired without discarding other chats', () => {
  say('one', first);
  say('two', second);
  const other = hubId('cnv', 'matrix', 'other');
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'other', shape: 'direct', participants: ['me', 'else'] } });
  say('untouched', second, { conversation: 'other', author: 'else' });
  while (att.pump() > 0);
  flush();
  expect(att.view(cid)?.owedSince).toBe(first);
  // An older hub did not record the need to replay the conversation.
  store.db.query("UPDATE meta SET value = '4' WHERE key = 'attention_version'").run();
  store.db.query("UPDATE message SET deleted = 1, gone_how = 'deleted' WHERE id = ?").run(mid('one'));
  att = new Attention(store, new Triage(store), () => now);
  expect(att.view(other)?.owedSince).toBe(second);
  while (att.pump() > 0);
  flush();
  expect(att.view(cid)?.owedSince).toBe(second);
  expect(att.waiting).toBe(false);
});

test('deleting a message in the middle refreshes the model even when both ends stay the same', () => {
  const seen: number[] = [];
  att.needsModel = { fittedAt: now, features: [], shapes: {} };
  att.judge = {
    rank(_id, x) {
      seen.push(x.turnMessages!.length);
      return null;
    },
  };
  say('one', first);
  say('two', second);
  say('three', now);
  flush();
  remove('two');
  flush();
  expect(seen).toEqual([3, 2]);
});

test('a rescore partway through a long replay never shows an older message that already has an answer', () => {
  for (let i = 0; i < 500; i++) say('prior-' + i, first + i);
  say('answer', second, { author: 'me' });
  say('latest', now);
  while (att.pump() > 0);
  expect(flush()?.owedSince).toBe(now);
  remove('latest');
  att.rescoreAll();
  expect(att.view(cid)?.owedSince).toBe(now);
  expect(flush()).toBeUndefined();
  expect(att.waiting).toBe(true);
  att.rescoreAll();
  expect(att.view(cid)?.owedSince).toBe(now);
  while (att.pump() > 0);
  expect(flush()?.owedSince).toBeNull();
  expect(att.waiting).toBe(false);
});

test('a full rescore started before a deletion cannot send the old arrow after the live update', async () => {
  say('one', first);
  flush();
  const initial = att.view(cid);
  // An extra source gives the hub a chance to flush after it has scored the chat.
  att.inbox.register({ id: 'extra', attention: { rescore: () => ({ items: [], removed: [] }), view: () => undefined, list: () => [] } });
  let deleted = false;
  const events = await att.rescoreAllSliced(now + 6 * 3_600_000, {
    clock: () => 0,
    budgetMs: 0,
    pause: async () => {
      if (deleted || att.view(cid) === initial) return;
      deleted = true;
      remove('one');
      expect(flush()?.owedSince).toBeNull();
    },
  });
  expect(deleted).toBe(true);
  expect(events).toEqual([]);
});

for (const late of [false, true]) {
  test(`a bot question in a small group opens no owed reply when triage finishes ${late ? 'after' : 'before'} the fold`, () => {
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'helper', isBot: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chat', shape: 'group', participants: ['me', 'peer', 'helper'] } });
    say('chatter', first);
    say('prompt', second, { author: 'helper', body: 'Still there?' });
    if (late) flush();
    const d = { decision: 'digest' as const, score: 0.4, reasons: [], facts: { question: true }, decidedBy: 'model' as const };
    store.setTriage(mid('prompt'), d, d.facts);
    att.triaged(mid('prompt'), d);
    flush();
    expect(state().turn?.addressed).toBeNull();
    expect(att.view(cid)?.owedSince).toBeNull();
  });
}
