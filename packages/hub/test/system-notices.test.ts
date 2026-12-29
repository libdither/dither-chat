import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { noticeRefs } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Abouts } from '../src/about.ts';
import { People } from '../src/people.ts';
import { personPage, personPageAfter, personPageContext } from '../src/mail/chatpage.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailPlaces } from '../src/mail/places.ts';
import { Store } from '../src/store.ts';
import { syncResponse } from '../src/sync.ts';
import { UsageStore } from '../src/usage.ts';

let dir: string;
let store: Store;
const one = 'acc_one';
const two = 'acc_two';
const chat = hubId('cnv', 'signal', 'chat');
const peer = hubId('idn', 'signal', 'peer');
const id = hubId('msg', 'signal', 'notice');
const at = 1_000_000;
const fact: P.MessageFact = { nativeId: 'notice', kind: 'system', conversation: 'chat', author: 'peer', ts: at, body: 'Updated the group.' };
const change = { kind: 'setting', field: 'disappearing', seconds: 0 } as const;
const observe = (items?: unknown[], account = one, patch: Partial<P.MessageFact> = {}, live = false) =>
  store.ingest(store.account(account)!, { t: 'message', live, message: {
    ...fact, ...(items && { system: { v: 1, items: items as P.SystemItem[] } }), ...patch,
  } });
const view = () => store.messageView(id)!;
function setup(account: string, conversation = 'chat') {
  store.createAccount({ id: account, network: 'signal', label: account, color: '#abc', adapter: 'signal' });
  const ingest = (ev: P.AdapterEvent) => store.ingest(store.account(account)!, ev);
  ingest({ t: 'hello', version: 'test', network: 'signal', capabilities: ['safetyNumbers', 'profile', 'about'] });
  ingest({ t: 'status', status: 'online', self: { nativeId: account, isSelf: true } });
  ingest({ t: 'identity', identity: { nativeId: 'peer', displayName: 'Robin' } });
  ingest({ t: 'conversation', conversation: { nativeId: conversation, shape: 'direct', participants: [account, 'peer'] } });
  store.flush();
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notices-'));
  store = new Store(join(dir, 'hub.sqlite'), raw => raw ?? null);
  setup(one);
});
afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a live arrival survives enrichment in its batch, later enrichments replace quietly and never duplicate', () => {
  observe(undefined, one, {}, true);
  observe([{ kind: 'setting', field: 'disappearing' }]);
  expect(store.dirty.messages.get(id)).toBe(true);
  store.flush();
  const unread = () => store.one('SELECT unread FROM vantage WHERE target_id = ?', chat);
  const before = unread();
  observe([change]);
  expect(store.dirty.messages.get(id)).toBe(false);
  store.flush();
  observe(undefined);
  observe([change]);
  observe([{ kind: 'setting', field: 'disappearing' }]);
  expect(store.dirty.messages.has(id)).toBe(false);
  expect(view().system).toEqual([{ account: one, event: { v: 1, items: [change] } }]);
  expect(unread()).toEqual(before);
  expect(view().body).toBe(fact.body);
  expect(store.one('SELECT count(*) AS n FROM message')).toEqual({ n: 1 });
});

test('a partially understood observation copies only permitted fields and resolves native IDs', () => {
  observe([{ kind: 'safety', event: 'changed', peer: 'peer', actor: 'peer', digits: 'do not retain' },
    { kind: 'future', label: 'do not retain' }, { kind: 'membership', event: 'invited', subjects: 3 }]);
  expect(view().system).toEqual([{ account: one, partial: true, event: { v: 1, items: [
    { kind: 'safety', event: 'changed', peer, actor: peer }, { kind: 'membership', event: 'invited', subjects: 3 },
  ] } }]);
  expect(JSON.stringify(store.one('SELECT system_json FROM message_seen'))).not.toContain('do not retain');
});

test('invalid extensions leave the original sentence readable', () => {
  for (const items of [[{ ...change, seconds: -1 }], [{ kind: 'pin', message: {}, event: 'pinned' }],
    [{ kind: 'membership', event: 'left', subjects: Array(65).fill('peer') }],
    [null, 3, { kind: 'serverNotice' }], Array(25).fill(change), [{ ...change, ignored: 'x'.repeat(8192) }]]) {
    observe(items);
    expect(view().system).toBeUndefined();
  }
  observe(undefined, one, { system: { v: 2, items: [change] } as unknown as P.SystemFact });
  expect(view().system).toBeUndefined();
  expect(view().body).toBe(fact.body);
});

test('a typed original without a legacy reply is resolved by the usual page batch', () => {
  observe(undefined, one, { kind: 'text', nativeId: 'original', ts: at - 1 });
  observe([{ kind: 'pin', event: 'pinned', message: 'original' }]);
  expect(view().replyToId).toBeNull();
  expect(store.messages(chat, null, 1).quoted?.[0].id).toBe(hubId('msg', 'signal', 'original'));
});

test('conflicting targets stay inert even on replay, including the old reply shortcut', () => {
  for (const message of ['first', 'second', 'first']) observe([{ kind: 'pin', event: 'pinned', message }], one, { replyTo: message });
  expect(view().system).toBeUndefined();
  expect(view().systemConflicts).toEqual([one]);
  setup(two);
  observe(undefined, two, { kind: 'text', nativeId: 'first', ts: at - 2 });
  observe(undefined, two);
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
  expect(view().systemConflicts).toEqual([one]);
  observe([change], one, { conversation: 'elsewhere', body: 'Other room' });
  expect(view().conversationId).toBe(chat);
  expect(view().body).toBe(fact.body);
});

test('account observations stay separate and removal refreshes shared lines', () => {
  setup(two);
  observe([{ kind: 'membership', event: 'invited', subjects: 1 }], two);
  observe([{ kind: 'membership', event: 'invited', subjects: ['peer'] }]);
  store.flush();
  expect(view().system?.map(o => o.account)).toEqual([one, two]);
  expect(view().system?.[0].event.items[0]).toMatchObject({ subjects: [peer] });
  store.deleteAccount(one);
  expect(view().system).toEqual([{ account: two, event: { v: 1, items: [{ kind: 'membership', event: 'invited', subjects: 1 }] } }]);
  expect(store.dirty.messages.get(id)).toBe(false);
});

for (const network of ['luma', 'partiful'] as const) for (const legacy of [false, true]) {
  test(network + ' announcement links belong to the observer even after account removal · ' + (legacy ? 'legacy' : 'new'), () => {
    const mid = hubId('msg', network, 'blast');
    const send = (account: string, event?: string) => store.ingest(store.account(account)!, { t: 'message', live: false, message: {
      ...fact, nativeId: 'blast', conversation: 'event:demo', kind: 'text', extra: { blast: true, event },
    } });
    for (const account of ['reader', 'sender']) {
      store.createAccount({ id: account, network, label: account, color: '#abc', adapter: network });
      send(account, account === 'sender' ? 'demo' : undefined);
    }
    store.flush();
    if (legacy) store.db.query('UPDATE message_seen SET system_json = NULL WHERE message_id = ?').run(mid);
    else expect(noticeRefs(store.messageView(mid)!, 'sender').eventId).toBe('demo');
    expect(noticeRefs(store.messageView(mid)!, 'reader').eventId).toBeUndefined();
    store.deleteAccount('sender');
    expect(noticeRefs(store.messageView(mid)!, 'reader').eventId).toBeUndefined();
    expect(store.dirty.messages.get(mid)).toBe(false);
    send('reader', 'demo');
    expect(noticeRefs(store.messageView(mid)!, 'reader').eventId).toBe('demo');
    expect(store.messageView(mid)!.kind).toBe('text');
  });
}

test('a legacy announcement keeps its own link until the announcement moves or becomes ordinary text', () => {
  const network = 'luma';
  const mid = hubId('msg', network, 'blast');
  const send = (account: string, conversation: string, extra: P.MessageFact['extra'], moved = false) =>
    store.ingest(store.account(account)!, { t: 'message', live: false, message: {
      ...fact, nativeId: 'blast', kind: 'text', conversation, extra, moved,
    } });
  for (const id of ['reader', 'sender']) store.createAccount({ id, network, label: id, color: '#abc', adapter: network });
  send('sender', 'origin', { blast: true, event: 'demo' });
  store.db.query('UPDATE message_seen SET system_json = NULL WHERE message_id = ?').run(mid);
  send('reader', 'origin', { blast: true });
  expect(noticeRefs(store.messageView(mid)!, 'sender').eventId).toBe('demo');
  expect(noticeRefs(store.messageView(mid)!, 'reader').eventId).toBeUndefined();
  send('sender', 'destination', { blast: true, event: 'demo' }, true);
  expect(noticeRefs(store.messageView(mid)!, 'sender').eventId).toBeUndefined();
  send('sender', 'destination', { blast: true, event: 'next' });
  expect(noticeRefs(store.messageView(mid)!, 'sender').eventId).toBe('next');
  send('sender', 'destination', { blast: false });
  send('sender', 'destination', { blast: true });
  expect(noticeRefs(store.messageView(mid)!, 'sender').eventId).toBeUndefined();
});

test('history has its own account and nearest timestamp, removed messages stay inactive on replay', () => {
  setup(two);
  observe([change]); observe([change], two);
  observe(undefined, one, { nativeId: 'later', ts: at + 100 });
  const log = (ts: number, account: string) => store.db.query(
    "INSERT INTO change_log(target_kind,target_id,field,at,account_id) VALUES ('conversation',?,'name',?,?)",
  ).run(chat, ts, account);
  log(at + 51, two);
  log(at + 50, one);
  expect(view().nearbyChanges).toEqual([one]);
  expect(store.messageChanges(id, one)).toHaveLength(1);
  expect(store.messageChanges(id, two)).toEqual([]);
  store.ingest(store.account(one)!, { t: 'delete', conversation: 'chat', nativeId: 'notice', reason: 'expired' });
  observe([change]);
  expect(view().system).toBeUndefined();
  expect(view().nearbyChanges).toBeUndefined();
  expect(store.messageChanges(id)).toEqual([]);
  expect(store.one('SELECT count(*) AS n FROM message_seen WHERE system_json IS NOT NULL')).toEqual({ n: 0 });
});

test('Signal safety reads and verification bind the peer, account and direct chat on every request', async () => {
  setup(two, 'other');
  const sent: string[] = [];
  const people = new People({
    store, online: () => true,
    command: async <T>(account: string, cmd: { t: string }) => {
      sent.push(account + '/' + cmd.t);
      return { safety: { digits: '1'.repeat(60), trust: 'verified' } } as T;
    },
  });
  const scope = { accountId: one, conversationId: chat };
  const wrong = { ...scope, accountId: two };
  await people.readSafety(peer, scope);
  await expect(people.readSafety(peer, wrong)).rejects.toThrow();
  await expect(people.readSafety(hubId('idn', 'signal', one), scope)).rejects.toThrow();
  await expect(people.verify(peer, { clear: true }, wrong)).rejects.toThrow();
  expect(sent).toEqual([one + '/profile']);
  await people.verify(peer, { safetyNumber: '1'.repeat(60) }, scope);
  expect(sent).toEqual([one + '/profile', one + '/verify']);
  store.ingest(store.account(one)!, { t: 'conversation', conversation: {
    nativeId: 'own', shape: 'direct', participants: [one, two],
  } });
  const own = { ...scope, conversationId: hubId('cnv', 'signal', 'own') };
  const otherSelf = hubId('idn', 'signal', two);
  await expect(people.readSafety(otherSelf, own)).rejects.toThrow();
  await expect(people.verify(otherSelf, { clear: true }, own)).rejects.toThrow();
  expect(sent).toEqual([one + '/profile', one + '/verify']);
});

test('a slow group refresh reprojects its notice quietly, including coalesced reversals', () => {
  observe(undefined, one, {}, true);
  store.flush();
  expect(view().nearbyChanges).toBeUndefined();
  store.logChange('conversation', chat, 'name', 'Old', 'New', one, at + 1500);
  expect(store.flush()).toContainEqual(expect.objectContaining({
    t: 'message', live: false, message: expect.objectContaining({ id, nearbyChanges: [one] }),
  }));
  store.logChange('conversation', chat, 'name', 'New', 'Old', one, at + 1800);
  expect(store.dirty.messages.get(id)).toBe(false);
  expect(view().nearbyChanges).toBeUndefined();
});

test('a batch includes system subjects and an off-page original on the correct live message', () => {
  observe(undefined, one, { kind: 'text', nativeId: 'older', ts: at - 1 });
  store.flush();
  observe([{ kind: 'pin', event: 'pinned', message: 'older' }, change], one, {}, true);
  observe([{ kind: 'membership', event: 'added', subjects: ['peer'] }], one, { author: one, nativeId: 'members' }, true);
  const batch = store.flush().filter(e => e.t === 'message');
  const pin = batch.find(e => e.message.id === id);
  expect(pin?.noticeQuotes?.[0].id).toBe(hubId('msg', 'signal', 'older'));
  const member = batch.find(e => e.message.id === hubId('msg', 'signal', 'members'));
  expect(member?.identities.map(i => i.id)).toContain(peer);
  expect(member?.noticeQuotes).toBeUndefined();
});

test('an upgrade fills gaps in a partial observation without allowing reordered evidence', () => {
  const person = { kind: 'contact', person: 'peer' };
  observe([change, { kind: 'future' }, person]);
  expect(view().system?.[0].partial).toBe(true);
  observe([change, { kind: 'group', section: 'members' }, person]);
  expect(view().system?.[0].event.items).toHaveLength(3);
  expect(view().system?.[0].partial).toBeUndefined();
  observe([person, { kind: 'group', section: 'members' }, change]);
  expect(view().systemConflicts).toEqual([one]);
});

test('a second account backfilling the same line cannot cancel a pending arrival', () => {
  setup(two);
  observe([change], one, {}, true);
  observe([change], two);
  expect(store.dirty.messages.get(id)).toBe(true);
});

test('a later notice shifts history to the nearest line and removal restores it', () => {
  observe(undefined, one, {}, true);
  store.logChange('conversation', chat, 'name', 'Old', 'New', one, at + 10_000);
  store.flush();
  expect(view().nearbyChanges).toEqual([one]);
  const other = hubId('msg', 'signal', 'nearer');
  observe(undefined, one, { nativeId: 'nearer', ts: at + 9000 }, true);
  expect(store.dirty.messages.get(id)).toBe(false);
  expect(view().nearbyChanges).toBeUndefined();
  expect(store.messageView(other)?.nearbyChanges).toEqual([one]);
  store.flush();
  store.ingest(store.account(one)!, { t: 'delete', conversation: 'chat', nativeId: 'nearer' });
  expect(store.dirty.messages.get(id)).toBe(false);
  expect(view().nearbyChanges).toEqual([one]);
});

test('even a direct link cannot start a Signal safety read on imported SMS', async () => {
  const nativeId = 'sms:me:peer';
  store.ingest(store.account(one)!, { t: 'conversation', conversation: { nativeId, shape: 'direct', participants: [one, 'peer'] } });
  let commands = 0;
  const people = new People({ store, online: () => true, command: async <T>() => { commands++; return {} as T; } });
  const scope = { accountId: one, conversationId: hubId('cnv', 'signal', nativeId) };
  await expect(people.readSafety(peer, scope)).rejects.toThrow();
  await expect(people.verify(peer, { clear: true }, scope)).rejects.toThrow();
  expect(commands).toBe(0);
});

test('a closer timestamp can clip the old line even outside the new line’s five-second lead', () => {
  observe();
  store.logChange('conversation', chat, 'name', 'First', 'Second', one, at + 100_000);
  store.flush();
  expect(view().nearbyChanges).toEqual([one]);
  observe(undefined, one, { nativeId: 'next', ts: at + 160_000 });
  expect(store.dirty.messages.get(id)).toBe(false);
  expect(view().nearbyChanges).toBeUndefined();
  expect(store.messageChanges(id, one)).toEqual([]);
});

test('an independent reply on a structured notice is available in a live batch and on a page', () => {
  observe(undefined, one, { kind: 'text', nativeId: 'original', ts: at - 1 });
  store.flush();
  observe([change], one, { replyTo: 'original' }, true);
  const event = store.flush().find(e => e.t === 'message' && e.message.id === id);
  const original = hubId('msg', 'signal', 'original');
  expect(event?.t === 'message' && event.noticeQuotes?.[0].id).toBe(original);
  expect(store.messages(chat, null, 1).quoted?.[0].id).toBe(original);
});

test('a truncated replay cannot turn partial evidence into a single shortcut', () => {
  observe([change, { kind: 'future' }]);
  expect(view().system?.[0].partial).toBe(true);
  observe([change]);
  expect(view().system).toBeUndefined();
  expect(view().systemConflicts).toEqual([one]);
});

test('each observer keeps its own reply and thread across replay and account removal', () => {
  setup(two);
  for (const account of [one, two]) {
    observe(undefined, account, { kind: 'text', nativeId: account, ts: at - 1 });
    observe(undefined, account, { replyTo: account, threadRoot: account });
    observe(undefined, account);
  }
  const refs = (account: string) => ({ account, replyToId: hubId('msg', 'signal', account), threadId: hubId('cnv', 'signal', account) });
  expect(view().systemRefs).toEqual([refs(one), refs(two)]);
  expect(store.messages(chat, null, 1).quoted?.map(m => m.id).sort()).toEqual([refs(one).replyToId, refs(two).replyToId].sort());
  observe(undefined, one, { replyTo: two });
  expect(view().systemConflicts).toEqual([one]);
  expect(view().systemRefs).toEqual([refs(two)]);
  store.deleteAccount(two);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

test('neither partial nor complete replays may change the original number of items', () => {
  const unknown = { kind: 'future' };
  const topic = { kind: 'setting', field: 'topic' };
  observe([change, unknown, unknown, unknown]);
  observe([change, topic, unknown]);
  observe([change, topic, { kind: 'setting', field: 'name' }]);
  expect(view().systemConflicts).toEqual([one]);
  observe([change, unknown], one, { nativeId: 'larger' });
  observe([change, topic, { kind: 'setting', field: 'name' }], one, { nativeId: 'larger' });
  expect(store.messageView(hubId('msg', 'signal', 'larger'))?.systemConflicts).toEqual([one]);
});

test('an explicit account never falls back to another observer’s group settings', async () => {
  setup(two);
  let connected = false;
  const abouts = new Abouts({
    store, online: id => id === one || connected,
    pickAccount: (id, requested) => requested && store.vantageAccounts('conversation', id).includes(requested) ? requested : one,
    command: async <T>(id: string) => {
      if (id !== one) throw new Error('read failed');
      return { fields: { name: { value: 'First account', canEdit: true } } } as T;
    },
  });
  expect((await abouts.get('conversation', chat, one)).fields.name?.value).toBe('First account');
  expect(abouts.keptView('conversation', chat, two, { strictAccount: true })).toBeNull();
  const offline = await abouts.get('conversation', chat, two);
  expect(offline.accountId).toBe(two);
  expect(offline.fields.name?.value).not.toBe('First account');
  connected = true;
  const failed = await abouts.get('conversation', chat, two, { swr: true });
  expect(failed.accountId).toBe(two);
  expect(failed.stale).toContain('read failed');
  expect(failed.fields.name?.value).not.toBe('First account');
  store.deleteAccount(two);
  await expect(abouts.get('conversation', chat, two)).rejects.toThrow('no longer');
});

test('a default profile uses the remaining account or a read-only archive after the last departure', async () => {
  setup(two);
  observe([change]);
  const abouts = new Abouts({
    store, online: id => id === one, pickAccount: id => store.vantageAccounts('conversation', id)[0] ?? null,
    command: async () => { throw new Error('no network'); },
  });
  abouts.keep(chat, one, { fields: { name: { value: 'First account', canEdit: true } }, pinned: { messages: [], canEdit: true } });
  store.ingest(store.account(one)!, { t: 'leave', kind: 'conversation', nativeId: 'chat' });
  expect(abouts.keptView('conversation', chat)).toBeNull();
  const offline = await abouts.get('conversation', chat);
  expect(offline.accountId).toBe(two);
  expect(offline.pinned).toBeUndefined();
  store.ingest(store.account(two)!, { t: 'leave', kind: 'conversation', nativeId: 'chat' });
  expect(abouts.keptView('conversation', chat)).toMatchObject({
    canConfigure: false, fields: { name: { value: 'First account', canEdit: false } }, pinned: { canEdit: false },
  });
});

test('an earlier observer with no shortcuts cannot inherit the removed account’s reference', () => {
  setup(two);
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe();
  expect(store.one('SELECT system_json FROM message_seen WHERE message_id = ?', id)).toEqual({ system_json: null });
  observe(undefined, two, { replyTo: 'old' });
  expect(view().systemRefs).toEqual([{ account: two, replyToId: hubId('msg', 'signal', 'old') }]);
  store.deleteAccount(two);
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

for (const replay of [false, true]) test(`removal keeps legacy references unassigned after an upgrade (replay: ${replay})`, () => {
  setup(two);
  observe(undefined, two, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe(undefined, one, { replyTo: 'old', threadRoot: 'topic' });
  observe(undefined, two);
  // Before the upgrade only the shared message had a pointer.
  store.db.query('UPDATE message_seen SET system_json = NULL WHERE message_id = ?').run(id);
  if (replay) observe(undefined, one, { replyTo: 'old', threadRoot: 'topic' });
  expect(view().systemRefs).toHaveLength(replay ? 1 : 0);
  store.flush();
  store.deleteAccount(one);
  expect(view().seenVia).toEqual([two]);
  expect(view().systemRefs).toEqual([]);
  expect(store.dirty.messages.get(id)).toBe(false);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

function importNotices() {
  store.importBatch(store.account(one)!, {
    conversation: { nativeId: 'chat', shape: 'direct', participants: [one, 'peer'] }, identities: [],
    messages: [
      { ...fact, kind: 'text', nativeId: 'old', ts: at - 1 },
      { ...fact, replyTo: 'old', threadRoot: 'topic' },
    ],
  }, { sourceSha: 'backup', runId: 'run', dryRun: false, archiveNew: false, first: true });
}

test('an imported copy never acquires a shortcut from another account, even after that account is removed', () => {
  setup(two);
  importNotices();
  expect(view().seenVia).toEqual([one]);
  expect(view().systemObservers).toEqual([]);
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
  observe(undefined, two, { replyTo: 'old' });
  expect(view().systemObservers).toEqual([two]);
  expect(view().systemRefs).toEqual([{ account: two, replyToId: hubId('msg', 'signal', 'old') }]);
  store.deleteAccount(two);
  expect(view().systemObservers).toEqual([]);
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

test('a first network observation cannot adopt the reference from its own backup', () => {
  importNotices();
  observe();
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
  observe(undefined, one, { replyTo: 'old' });
  expect(view().systemRefs).toEqual([{ account: one, replyToId: hubId('msg', 'signal', 'old') }]);
});

for (const conflict of [false, true]) test(`moving a notice cannot revive old references (conflict: ${conflict})`, () => {
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe([change], one, { replyTo: 'old', threadRoot: 'topic' });
  if (conflict) observe([change], one, { replyTo: 'other' });
  observe(undefined, one, { conversation: 'moved', moved: true });
  expect(view().conversationId).toBe(hubId('cnv', 'signal', 'moved'));
  expect(view().system).toBeUndefined();
  if (conflict) expect(view().systemConflicts).toEqual([one]);
  else expect(view().systemRefs).toEqual([]);
  expect(store.messages(view().conversationId, null, 1).quoted ?? []).toEqual([]);
});

for (const moved of [false, true]) test('a new observer cannot inherit a removed account’s shortcuts, move = ' + moved, () => {
  setup(two);
  observe(undefined, two, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe(undefined, one, { replyTo: 'old', threadRoot: 'topic' });
  store.deleteAccount(one);
  observe(undefined, two, moved ? { moved, conversation: 'new' } : {});
  expect(view().seenVia).toEqual([two]);
  expect(view().systemRefs).toEqual([]);
  expect(store.messages(view().conversationId, null, 1).quoted ?? []).toEqual([]);
});

for (const first of [one, two]) test('capture a sole legacy reply before enrichment by ' + first, () => {
  setup(two);
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe(undefined, one, { replyTo: 'old', threadRoot: 'topic' });
  store.db.query('UPDATE message_seen SET system_json = NULL WHERE message_id = ?').run(id);
  observe([{ kind: 'pin', event: 'pinned' }], first);
  const original = hubId('msg', 'signal', 'old');
  expect(view().systemRefs).toEqual([{ account: one, replyToId: original, threadId: hubId('cnv', 'signal', 'topic') }]);
  expect(store.messages(chat, null, 1).quoted?.map(m => m.id)).toEqual([original]);
  observe(undefined, one, { replyTo: 'other' });
  expect(view().systemConflicts).toEqual([one]);
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

test('pinned lists require the original on the selected account, even for locally inferred pins', () => {
  setup(two);
  const original = { kind: 'text', nativeId: 'old', ts: at - 1 } as const;
  observe(undefined, one, original);
  store.ingest(store.account(one)!, { t: 'pin', conversation: 'chat', message: 'old', pinned: true, ts: at });
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], two);
  const abouts = new Abouts({ store, online: () => true, pickAccount: () => one, command: async () => { throw new Error('no network'); } });
  const pins = (account: string, complete: boolean) => abouts.view('conversation', chat, 'signal', account, {
    fields: {}, pinned: { messages: complete ? ['old'] : [], complete, canEdit: false },
  }, at, undefined, false).pinned!;
  expect(pins(one, false).messages).toHaveLength(1);
  expect(pins(two, false)).toMatchObject({ messages: [], missing: 0 });
  expect(pins(two, true)).toMatchObject({ messages: [], missing: 1 });
  observe(undefined, two, original);
  expect(pins(two, false).messages).toHaveLength(1);
  expect(pins(two, true).messages).toHaveLength(1);
});

test('retaining history after removal does not attribute the observation to the remaining account', () => {
  setup(two);
  observe();
  observe(undefined, two);
  store.logChange('conversation', chat, 'name', 'Before', 'After', one, at);
  expect(view().nearbyChanges).toEqual([one]);
  store.deleteAccount(one);
  expect(store.messageChanges(id)).toHaveLength(1);
  expect(store.messageChanges(id, two)).toEqual([]);
  expect(view().nearbyChanges).toBeUndefined();
  store.logChange('conversation', chat, 'topic', 'Before', 'After', two, at + 1);
  expect(view().nearbyChanges).toEqual([two]);
  expect(store.messageChanges(id, two)?.map(c => c.field)).toEqual(['topic']);
});

test('live quotes require the observer supplying the target to have seen the original', () => {
  setup(two);
  importNotices();
  store.flush();
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], two, {}, true);
  const event = store.flush().find(e => e.t === 'message' && e.message.id === id);
  expect(event?.t).toBe('message');
  expect(event?.t === 'message' && event.noticeQuotes).toBeUndefined();
});

test('a partial replay cannot shift an existing target into a previously unknown slot', () => {
  const pin = (message: string) => ({ kind: 'pin', event: 'pinned', message });
  observe([pin('first'), { kind: 'future' }]);
  observe([pin('second'), pin('first')]);
  expect(view().systemConflicts).toEqual([one]);
  expect(view().system).toBeUndefined();
  observe([pin('first'), pin('second')]);
  expect(view().systemConflicts).toEqual([one]);
});

test('live pins cannot use a backup-only original, even on the same account', () => {
  setup(two);
  importNotices();
  store.flush();
  const original = hubId('msg', 'signal', 'old');
  const livePin = (nativeId: string) => {
    observe([{ kind: 'pin', event: 'pinned', message: 'old' }], one, { nativeId }, true);
    const e = store.flush().find(e => e.t === 'message' && e.message.nativeId === nativeId);
    expect(e?.t).toBe('message');
    return e?.t === 'message' ? e.noticeQuotes : undefined;
  };
  expect(store.messageView(original)?.systemObservers).toEqual([]);
  expect(livePin('first')).toBeUndefined();
  const replay = { kind: 'text', nativeId: 'old', ts: at - 1 } as const;
  observe(undefined, two, replay);
  expect(store.messageView(original)?.systemObservers).toEqual([two]);
  expect(livePin('second')).toBeUndefined();
  observe(undefined, one, replay);
  expect(livePin('third')?.map(m => m.id)).toEqual([original]);
});

test('a kept archive still shows its own pinned originals without a live chat', () => {
  const original = { kind: 'text', nativeId: 'old', ts: at - 1 } as const;
  observe(undefined, one, original);
  store.ingest(store.account(one)!, { t: 'pin', conversation: 'chat', message: 'old', pinned: true, ts: at });
  store.ingest(store.account(one)!, { t: 'leave', kind: 'conversation', nativeId: 'chat' });
  expect(store.vantageAccounts('conversation', chat)).toEqual([]);
  const abouts = new Abouts({ store, online: () => false, pickAccount: () => null, command: async () => { throw new Error('no network'); } });
  for (const complete of [false, true]) {
    const kept = abouts.view('conversation', chat, 'signal', one, {
      fields: {}, pinned: { messages: complete ? ['old'] : [], complete, canEdit: false },
    }, at, 'Archived', false);
    expect(kept.pinned?.messages.map(m => m.nativeId)).toEqual(['old']);
  }
});

test('pages, context and reconnect require the observer that named the target to have seen it', () => {
  setup(two);
  const original = { kind: 'text', nativeId: 'old', ts: at - 1 } as const;
  observe(undefined, one, original);
  store.journal.recordFrame(store.flush());
  const pos = store.journal.position();
  const target = hubId('msg', 'signal', 'old');
  const sync = (held: boolean, seq: number) => {
    const result = syncResponse({ store, usage: new UsageStore(store.db), boot: 'test' }, {
      v: pos.v, epoch: pos.epoch, timelines: [{
        key: 'c:' + chat, seq, oldest: held ? at : at - 1, newest: held ? at : at - 1,
        ...(held ? { quoteIds: [target], noticeQuoteAccounts: { [target]: [two] } } : {}),
      }],
    });
    if ('full' in result) throw new Error('Unexpected reset');
    return result;
  };
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], two, {}, true);
  store.journal.recordFrame(store.flush());
  const check = (ids: string[]) => {
    for (const page of [store.messages(chat, null, 1), store.messagesAfter(chat, at - 1, 1), store.messageContext(id, 0)!]) {
      expect(page.messages.map(m => m.id)).toEqual([id]);
      expect((page.quoted ?? []).map(m => m.id)).toEqual(ids);
    }
  };
  check([]);
  const fresh = sync(false, pos.seq);
  expect(fresh.timelines[0]?.messages.map(m => m.id)).toEqual([id]);
  expect(fresh.quoted).toEqual([]);
  const held = store.journal.seq;
  observe(undefined, one, { ...original, body: 'Edited' });
  store.journal.recordFrame(store.flush());
  const hidden = sync(true, held);
  expect(hidden.quoted).toEqual([]);
  // Another page or the inbox may still use the original. An observer mismatch is local.
  expect(hidden.removedQuotes ?? []).toEqual([]);
  observe(undefined, two, original);
  store.journal.recordFrame(store.flush());
  check([target]);
  expect(sync(true, held).quoted.map(m => m.id)).toEqual([target]);
  store.ingest(store.account(two)!, { t: 'delete', conversation: 'chat', nativeId: 'old' });
  store.journal.recordFrame(store.flush());
  expect(sync(true, held).quoted).toMatchObject([{ id: target, deleted: true }]);
  for (const page of [store.messages(chat, null, 1), store.messagesAfter(chat, at - 1, 1), store.messageContext(id, 0)!])
    expect(page.quoted).toMatchObject([{ id: target, deleted: true }]);
  store.db.query('DELETE FROM message WHERE id = ?').run(target);
  expect(sync(true, held).removedQuotes).toEqual([target]);
  expect(store.messages(chat, null, 1).removedQuotes).toEqual([target]);
});

test('a late live pin carries an observed deletion ahead of older saved quotes', () => {
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 1 });
  store.ingest(store.account(one)!, { t: 'delete', conversation: 'chat', nativeId: 'old' });
  store.flush();
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], one, {}, true);
  const ev = store.flush().find(e => e.t === 'message' && e.message.id === id);
  expect(ev?.t === 'message' && ev.noticeQuotes).toMatchObject([{ id: hubId('msg', 'signal', 'old'), deleted: true }]);
});

test('losing the target chat removes the shortcut from a live notice in another chat', () => {
  observe(undefined, one, { kind: 'text', nativeId: 'old', conversation: 'other', ts: at - 1 });
  store.flush();
  store.ingest(store.account(one)!, { t: 'leave', kind: 'conversation', nativeId: 'other' });
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], one, {}, true);
  const event = store.flush().find(e => e.t === 'message' && e.message.id === id);
  expect(event?.t).toBe('message');
  expect(event?.t === 'message' && event.noticeQuotes).toBeUndefined();
  expect(store.messages(chat, null, 1).quoted ?? []).toEqual([]);
});

for (const notice of [false, true]) test('reconnect keeps the original of a held ' + (notice ? 'notice' : 'reply') + ' when another account pins it', () => {
  setup(two);
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 2 });
  const pin = [{ kind: 'pin', event: 'pinned', message: 'old' }];
  observe(notice ? pin : undefined, one, { kind: notice ? 'system' : 'text', nativeId: 'held', ts: at - 1, replyTo: 'old' });
  store.journal.recordFrame(store.flush());
  const pos = store.journal.position();
  const target = hubId('msg', 'signal', 'old');
  observe(pin, two, {}, true);
  store.journal.recordFrame(store.flush());
  const result = syncResponse({ store, usage: new UsageStore(store.db), boot: 'test' }, {
    v: pos.v, epoch: pos.epoch, timelines: [{
      key: 'c:' + chat, seq: pos.seq, oldest: at - 1, newest: at - 1, quoteIds: [target],
      ...(notice && { noticeQuoteAccounts: { [target]: [one] } }),
    }],
  });
  if ('full' in result) throw new Error('Unexpected reset');
  expect(result.timelines[0]?.messages.map(m => m.id)).toEqual([id]);
  expect(result.removedQuotes ?? []).toEqual([]);
  expect(result.quoted.map(m => m.id)).toEqual([target]);
});

test('unified mail and chat context uses the same off-page originals for its anchor as for adjacent notices', () => {
  setup(two);
  const person = store.identitiesByIds([peer])[0]!.personId!;
  const hub = { store } as unknown as Parameters<typeof personPageContext>[0];
  const places = { personPlaced: () => new Map() } as unknown as Parameters<typeof personPageContext>[1];
  const originals = (anchor: string) => {
    const page = personPageContext(hub, places, store, person, anchor, 0)!;
    expect(page.messages.map(m => m.id)).toEqual([anchor]);
    return (page.quoted ?? []).map(m => m.nativeId);
  };
  observe(undefined, one, { kind: 'text', nativeId: 'old', ts: at - 1 });
  observe(undefined, two, { replyTo: 'old' });
  expect(originals(id)).toEqual([]);
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }], one, { nativeId: 'typed' });
  const typed = hubId('msg', 'signal', 'typed');
  expect(store.messageView(typed)?.replyToId).toBeNull();
  expect(originals(typed)).toEqual(['old']);
});

test('mail can move a pin target outside the final page in either direction or around a jump', async () => {
  const time = Date.UTC(2026, 0, 5);
  const me = { email: 'me@example.com', name: 'Me' };
  const other = { email: 'peer@example.org', name: 'Robin' };
  const backend = new FakeMailBackend();
  backend.addAccount('mail', me);
  for (const offset of [-1, 1]) backend.put('mail', {
    mailboxId: 'Sent', from: [me], to: [other], subject: 'Note', receivedAt: time + offset,
  });
  const hub = new MailHub({ db: store.db, backend, log: () => {} });
  const people = mailPeople(hub)!;
  const places = mailPlaces(hub)!;
  people.connect(store);
  try {
    hub.start();
    await hub.sync('mail')!.whenSynced();
    people.settle();
    hub.flush();
    const person = store.identitiesByIds([peer])[0]!.personId!;
    store.mergePersons(person, store.identitiesByIds([hubId('idn', 'email', other.email)])[0]!.personId!);
    people.settle();
    hub.flush();
    observe(undefined, one, { kind: 'text', nativeId: 'old', ts: time });
    const pin = [{ kind: 'pin', event: 'pinned', message: 'old' }];
    observe(pin, one, { nativeId: 'earlier', ts: time - 2 });
    observe(pin, one, { nativeId: 'later', ts: time + 2 });
    observe(undefined, one, { kind: 'text', ts: time + 3 });
    const before = () => personPage(hub, places, store, person, { ts: time + 3, id: null }, 2);
    for (const page of [before(), personPageAfter(hub, places, store, person, { ts: time - 3, id: null }, 2),
      personPageContext(hub, places, store, person, id, 2)!]) {
      expect(page.messages.some(m => m.mail)).toBe(true);
      expect(page.messages.some(m => m.nativeId === 'old')).toBe(false);
      expect(page.quoted?.map(m => m.nativeId)).toEqual(['old']);
    }
    store.ingest(store.account(one)!, { t: 'delete', conversation: 'chat', nativeId: 'old' });
    expect(before().quoted).toMatchObject([{ nativeId: 'old', deleted: true }]);
  } finally {
    people.stop();
    hub.stop();
  }
});

test('moving an off-page original out of view invalidates only the requesting observer on a page and reconnect', () => {
  setup(two, 'destination');
  const target = hubId('msg', 'signal', 'old');
  const original = { kind: 'text', nativeId: 'old', ts: at - 1 } as const;
  observe(undefined, one, original);
  observe([{ kind: 'pin', event: 'pinned', message: 'old' }]);
  store.journal.recordFrame(store.flush());
  const pos = store.journal.position();
  expect(store.messages(chat, null, 1).quoted?.map(m => m.id)).toEqual([target]);
  observe(undefined, two, { ...original, moved: true, conversation: 'destination' });
  store.journal.recordFrame(store.flush());
  const result = syncResponse({ store, usage: new UsageStore(store.db), boot: 'test' }, {
    v: pos.v, epoch: pos.epoch, timelines: [{
      key: 'c:' + chat, seq: pos.seq, oldest: at, newest: at, quoteIds: [target], noticeQuoteAccounts: { [target]: [one] },
    }],
  });
  if ('full' in result) throw new Error('Unexpected reset');
  for (const page of [result, store.messages(chat, null, 1), store.messageContext(id, 0)!]) {
    expect(page.quoted ?? []).toEqual([]);
    expect(page.removedQuotes ?? []).toEqual([]);
    expect(page.hiddenNoticeQuotes).toEqual({ [target]: [one] });
  }

  // A new vantage can restore access without a second change to the original.
  store.ingest(store.account(one)!, { t: 'conversation', conversation: { nativeId: 'destination', shape: 'direct', participants: [one, 'peer'] } });
  store.journal.recordFrame(store.flush());
  const held = { key: 'c:' + chat, seq: result.sync.seq, oldest: at, newest: at, quoteIds: [target] };
  const pin = { ...held, noticeQuoteAccounts: { [target]: [one] } };
  const mixed = { ...held, noticeQuoteAccounts: { [target]: [] } };
  const reply = { ...held, key: 'k:' + chat, conversationIds: [chat] };
  for (const timelines of [[pin], [mixed], [reply, pin], [pin, reply], [reply]]) {
    const restored = syncResponse({ store, usage: new UsageStore(store.db), boot: 'test' }, { v: pos.v, epoch: pos.epoch, timelines });
    if ('full' in restored) throw new Error('Unexpected reset');
    // Only a notice depends on gaining access to the destination. Ordinary replies on their own stay quiet.
    expect(restored.quoted.map(m => m.conversationId)).toEqual(timelines.length === 1 && timelines[0] === reply ? [] : [hubId('cnv', 'signal', 'destination')]);
    expect(restored.hiddenNoticeQuotes).toBeUndefined();
  }
});
