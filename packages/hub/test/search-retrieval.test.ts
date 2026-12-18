import { afterEach, beforeEach, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { Store, type AccountRow } from '../src/store.ts';

let store: Store;
let account: AccountRow;
const now = Date.now();
let seq = 0;
beforeEach(() => {
  store = new Store(':memory:', (raw) => raw ?? null);
  const a = store.createAccount({ network: 'discord', label: 'Blue', color: '#330', adapter: 'discord' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'owner', displayName: 'River', isSelf: true } });
  account = store.account(a.id)!;
  for (const [nativeId, displayName] of [['peer', 'Zoë'], ['other', 'Clement'], ['sky', 'Sky'], ['long', 'Skyler']]) {
    store.ingest(account, { t: 'identity', identity: { nativeId, displayName, contact: true } });
  }
  store.ingest(account, { t: 'conversation', conversation: { nativeId: 'one', shape: 'direct', participants: ['peer'] } });
  store.ingest(account, { t: 'conversation', conversation: { nativeId: 'many', shape: 'channel', name: 'updates' } });
  seq = 0;
});
afterEach(() => store.db.close());

const say = (nativeId: string, body: string, extra: Partial<P.MessageFact> = {}, a = account) =>
  store.ingest(a, { t: 'message', message: { nativeId, body, conversation: 'one', author: 'peer', ts: now + seq++, ...extra } });
const ids = (hits: P.SearchHit[]) => hits.map((h) => h.message.nativeId);
const find = (q: string) => ids(store.search(q).hits);
const person = (id: string) => store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE native_id = ?', id)!.person_id;

test('me resolves to self, a choice follows linked identities, and typed names still find aliases', () => {
  say('mine', 'invoice', { author: 'owner' });
  say('theirs', 'invoice', { author: 'other' });
  expect(find('from:me invoice')).toEqual(['mine']);
  say('first', 'station', { author: 'sky' });
  say('second', 'station', { author: 'long' });
  const chosen = person('sky');
  expect(find('from:' + chosen)).toEqual(['first']);
  const linked = store.createAccount({ network: 'signal', label: 'Green', color: '#030', adapter: 'signal' });
  store.ingest(linked, { t: 'identity', identity: { nativeId: 'friend', displayName: 'Robin', contact: true } });
  store.ingest(linked, { t: 'conversation', conversation: { nativeId: 'one', shape: 'direct', participants: ['friend'] } });
  say('third', 'station', { author: 'friend' }, linked);
  store.mergePersons(chosen, person('friend'));
  expect(find('from:' + chosen)).toEqual(['third', 'first']);
  say('ping', 'look <@sky>');
  say('near', 'look <@long>');
  expect(find('mentions:' + chosen)).toEqual(['ping']);
  say('coffee', 'Café tomorrow');
  expect(store.search('cafe from:zoe').hits[0].snippet).toBe('\u0001Café\u0002 tomorrow');
  store.ingest(account, { t: 'identity', identity: { nativeId: 'peer', displayName: 'Leaf' } });
  expect(find('from:zoe')).toContain('coffee');
});

test('from:me with an account selected checks who sent a message seen on both accounts', () => {
  const a = store.createAccount({ network: 'discord', label: 'Red', color: '#300', adapter: 'discord' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'second', displayName: 'Forest', isSelf: true } });
  say('shared', 'invoice', { author: 'second' });
  say('shared', 'invoice', { author: 'second' }, store.account(a.id)!);
  expect(find('from:me account:Red')).toEqual(['shared']);
  expect(find('account:Blue')).toEqual(['shared']);
  expect(find('from:me account:Blue')).toEqual([]);
  const hit = store.one<{ id: string }>('SELECT id FROM message')!.id;
  expect(store.filterNetworkHits('from:me account:Blue', [hit]).size).toBe(0);
});

test('file, description and preview matches coexist with body matches, through pages and edits', () => {
  say('file', 'latest version', { attachments: [{ kind: 'file', name: 'lighthouse-final.pdf', url: 'doc' }] });
  say('photo', 'blue water', { attachments: [{ kind: 'image', alt: 'lighthouse at dusk', url: 'pic' }] });
  const embeds = [{ title: 'Lighthouse', description: 'Overnight ferries', url: 'https://example.org/voyage' }];
  say('card', 'lighthouse', { extra: { embeds } });
  say('hidden', 'link', { extra: { embeds, marks: { suppressEmbeds: true } } });
  say('plain', 'lighthouse', { author: 'other' });
  const first = store.search('lighthouse', 2, null, 0, { typing: true });
  expect(ids(first.hits)).toEqual(['plain', 'card']);
  const next = store.search('lighthouse', 2, first.next);
  expect(ids(next.hits)).toEqual(['photo', 'file']);
  expect(next.next).toBeNull();
  expect(next.hits[0].snippet).toContain('Image description · \u0001lighthouse');
  expect(next.hits[1].snippet).toContain('File · \u0001lighthouse');
  expect(find('lighthouse sort:oldest')).toEqual(['file', 'photo', 'card', 'plain']);
  expect(find('lighthouse -ferries')).toEqual(['plain', 'photo', 'file']);
  expect(find('latest filename:lighthouse')).toEqual(['file']);
  expect(find('filename:ighthou')).toEqual(['file']);
  expect(find('ighthou in:updates')).toEqual([]);
  expect(find('ighthou from:zoe')).toEqual(['card', 'photo', 'file']);
  expect(find('blue lighthouse has:image')).toEqual(['photo']);
  expect(find('voyage')).toEqual(['card']);
  expect(store.search('ferries').hits[0].snippet).toContain('Preview · Overnight \u0001ferries');
  store.db.exec("UPDATE attachment SET name = 'tower.pdf' WHERE kind = 'file'");
  expect(find('filename:lighthouse')).toEqual([]);
  expect(find('filename:tower')).toEqual(['file']);
  store.db.exec("UPDATE message SET body = 'revised' WHERE native_id = 'file'");
  expect(find('latest tower')).toEqual([]);
  store.db.exec("DELETE FROM attachment WHERE kind = 'file'");
  expect(find('tower')).toEqual([]);
  store.db.exec("DELETE FROM message WHERE native_id = 'card'");
  expect(find('ferries')).toEqual([]);
});

test('literal symbols survive quoted searches, and hidden descriptions stay out of snippets', () => {
  say('code', 'C++');
  say('train', 'routes', { attachments: [{ kind: 'file', name: '東京都内.pdf', url: 'rail' }] });
  expect(ids(store.search('京都', 10, null, 0, { typing: true }).hits)).toEqual(['train']);
  say('other', 'C and Rust');
  say('hidden', 'photo', { attachments: [{ kind: 'image', alt: 'heron in reeds', spoiler: true, url: 'pic' }] });
  expect(find('C++')).toEqual(['code']);
  expect(ids(store.search('C++', 10, null, 0, { typing: true }).hits)).toEqual(['code']);
  expect(find('"C++"')).toEqual(['code']);
  expect(store.search('heron').hits[0].snippet).toBe('photo');
});

test('attachment indexing resumes while the time index stays usable', () => {
  say('early', 'first', { attachments: [{ kind: 'file', name: 'atlas.pdf', url: 'a' }] });
  store.db.transaction(() => {
    for (let i = 0; i < 256; i++) say('body-' + i, 'body');
  })();
  say('late', 'last', { attachments: [{ kind: 'file', name: 'atlas.pdf', url: 'b' }] });
  store.db.exec("DELETE FROM search_detail; DELETE FROM meta WHERE key LIKE 'search_detail%'");
  expect(store.searchIndexReady).toBe(false);
  expect(store.fillSearchIndexSteps().next().done).toBe(false);
  expect(find('filename:atlas')).toEqual(['late']);
  expect(store.search('body', 1).next).toStartWith('t');
  expect([...store.fillSearchIndexSteps()]).toEqual([2]);
  expect(store.searchIndexReady).toBe(true);
  expect(find('filename:atlas')).toEqual(['late', 'early']);
});

test('top matches keep the strongest hit and make room for another exchange', () => {
  say('elsewhere', 'station opens tomorrow', { conversation: 'many' });
  for (let i = 0; i < 4; i++) say('reply-' + i, 'station');
  const top = ids(store.search('station').top!);
  expect(top[0]).toBe('reply-3');
  expect(top).toContain('elsewhere');
  expect(new Set(top).size).toBe(3);
});

test('an older exact phrase can win outside both recent windows without bypassing filters or changing date order', () => {
  say('wanted', 'harbor map', { ts: now - 180 * 86_400_000 });
  const weak = 'The harbor office just sent us a new report on the wind and tides, please check the updated weather map for this afternoon';
  store.db.transaction(() => {
    for (let i = 0; i < 2100; i++) say('post-' + i, weak, { conversation: 'many', author: 'other' });
  })();
  const query = 'harbor map';
  expect(ids(store.search(query).top!)[0]).toBe('wanted');
  const best = store.search(query + ' sort:relevance');
  expect(best.limited).toBe(true);
  expect(ids(best.hits)[0]).toBe('wanted');
  expect(ids(store.search(query + ' in:updates').top!)).not.toContain('wanted');
  expect(find(query + ' sort:oldest')[0]).toBe('wanted');
  expect(find(query + ' sort:newest')[0]).toBe('post-2099');
});
