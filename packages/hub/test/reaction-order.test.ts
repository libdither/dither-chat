import { afterEach, beforeEach, expect, test } from 'bun:test';
import { hubId } from '@dither-chat/protocol/ids';
import { EmbeddingStore } from '../src/embeddings.ts';
import { reactionOrder } from '../src/reaction-order.ts';
import { buildApiRouter } from '../src/server.ts';
import type { HubRouteContext } from '../src/routes/context.ts';
import { Store, type AccountRow } from '../src/store.ts';

let store: Store;
let account: AccountRow;
let vectors: EmbeddingStore;
const now = Date.UTC(2026, 1, 1);
const hour = 3_600_000;

beforeEach(() => {
  store = new Store(':memory:', () => null);
  const a = store.createAccount({ network: 'discord', label: 'Test', color: '#abc', adapter: 'discord' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  account = store.account(a.id)!;
  for (const nativeId of ['one', 'two']) store.ingest(account, { t: 'conversation', conversation: { nativeId, shape: 'group', name: nativeId } });
  vectors = new EmbeddingStore(':memory:');
  vectors.setMean(new Float32Array(2));
});
afterEach(() => {
  vectors.close();
  store.db.close();
});

function message(nativeId: string, author: string, conversation: string, key?: string, age = hour, who = 'me') {
  const ts = now - age;
  store.ingest(account, { t: 'message', live: false, message: { nativeId, conversation, author, ts, body: 'example' } });
  if (key) store.ingest(account, { t: 'reaction', conversation, message: nativeId, author: who, key, ts });
  return hubId('msg', 'discord', nativeId);
}

test('only earlier choices by this user on other, undeleted messages get votes', () => {
  const id = message('target', 'ann', 'one', '🎉');
  message('peer', 'ann', 'one', '👀', hour, 'someone');
  message('later', 'ann', 'one', '👀', -hour);
  const gone = message('gone', 'ann', 'one', '👀');
  store.db.run('UPDATE message SET deleted = 1 WHERE id = ?', [gone]);
  message('other', 'ann', 'one', '👍');
  message('recent', 'bo', 'two', '😂');
  const keys = ['🎉', '👀', '😂'];
  expect(reactionOrder(store, undefined, id, keys, now)).toEqual(['😂', '🎉', '👀']);
  expect(reactionOrder(store, vectors, 'absent', keys, now)).toEqual(keys);
});

test('same author and chat, recency and cached text each affect the ordering, with frequency breaking ties', () => {
  const id = message('target', 'ann', 'one');
  const match = message('match', 'bo', 'two', '👋');
  message('older', 'ann', 'one', '😢', 30 * 24 * hour);
  message('closer', 'ann', 'one', '🔥');
  message('tie', 'ann', 'one', '🌟');
  const keys = ['👋', '😢', '🌟', '🔥'];
  const order = () => reactionOrder(store, vectors, id, keys, now);
  expect(order()).toEqual(['🌟', '🔥', '👋', '😢']);
  const put = (id: string) => vectors.put([{ id, conversation: 'one', author: null, ts: now, raw: [1, 0] }]);
  put(id);
  expect(order()).toEqual(['🌟', '🔥', '👋', '😢']);
  put(match);
  expect(order()).toEqual(['👋', '🌟', '🔥', '😢']);
});

test('the local route accepts only a bounded candidate list and returns just its keys', async () => {
  const id = message('target', 'ann', 'one');
  message('match', 'ann', 'one', '🎉');
  const router = buildApiRouter();
  const ctx = { store, opts: {} } as HubRouteContext;
  const url = new URL('/api/messages/' + id + '/reaction-order', 'https://hub.example');
  const send = (keys: unknown) => router.dispatch(new Request(url, { method: 'POST', body: JSON.stringify({ keys }) }), url, ctx);
  expect(await (await send(['😂', '🎉']))?.json()).toEqual(['🎉', '😂']);
  for (const bad of [null, '🎉', [42], [''], ['x'.repeat(65)], Array(21).fill('🎉')]) expect((await send(bad))?.status).toBe(400);
});
