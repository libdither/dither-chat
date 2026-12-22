import { expect, test } from 'bun:test';
import { Delivery } from '../src/delivery.ts';
import type { Example } from '../src/learn.ts';
import { InboxSourceRegistry } from '../src/sources/registry.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

test('the first claim wins independently for each capability, even zero or an empty chain', () => {
  const registry = new InboxSourceRegistry();
  const group = { count: 1, conv: { title: 'Thread', shape: 'group' as const }, sender: { name: 'Sender', key: 'sender' }, lines: [], icons: {} };
  registry.register({ id: 'request', resolveChain: () => [] });
  registry.register({ id: 'mail', resolveChain: () => ['mail'], readTs: () => 0, gatherDelivery: () => null });
  registry.register({ id: 'notice', readTs: () => 10, gatherDelivery: (id, msg) => id === 'thread' && msg === 'message' ? group : null });
  expect(registry.resolveChain('thread')).toEqual([]);
  expect(registry.readTs('thread')).toBe(0);
  expect(registry.gatherDelivery('thread', 'message')).toBe(group);
  expect(registry.gatherDelivery('thread', 'other')).toBeNull();
  expect(registry.mark('message', {}, 0)).toBeUndefined();
  expect(() => registry.register({ id: 'mail' })).toThrow('Duplicate');
});

test('a declined lookup falls through to chat and unclaimed IDs stay absent', () => {
  const store = new Store(':memory:', (raw) => raw ?? null);
  try {
    const triage = new Triage(store);
    const delivery = new Delivery(store, triage);
    triage.inbox.register({ id: 'mail', readTs: () => null });
    const account = store.createAccount({ network: 'signal', label: 'Phone', color: '#000', adapter: 'signal' });
    store.ingest(account, { t: 'conversation', conversation: { nativeId: 'team', shape: 'group', name: 'Team' } });
    store.db.exec("UPDATE vantage SET last_read_ts = 42 WHERE target_kind = 'conversation'");
    const chat = store.one<{ id: string }>('SELECT id FROM conversation')!;
    expect(delivery.readTs(chat.id)).toBe(42);
    expect(delivery.readTs('unknown')).toBe(0);
    expect(delivery.gather('unknown', 'message')).toBeNull();
    expect(triage.inbox.resolveChain('unknown')).toBeNull();
  } finally {
    store.db.close();
  }
});

test('attention and training use every participating source in order, marks use the first match', () => {
  const registry = new InboxSourceRegistry();
  const rows = () => ({ rescore: () => ({ items: [], removed: [] }), view: () => undefined, list: () => [] });
  const example = (id: string, at: number): Example => ({
    id, at, weight: 1, vote: true, words: [],
    facts: { network: id, shape: 'group', conversation: id, spaces: [], author: null, bot: false, urgent: false, media: false, base: 'quiet' },
  });
  const mail = rows(), notices = rows();
  registry.register({ id: 'mail', attention: mail, voteExamples: (at) => [example('mail', at)], mark: () => ({ less: true }) });
  registry.register({ id: 'empty' });
  registry.register({ id: 'notices', attention: notices, voteExamples: (at) => [example('notice', at)], mark: () => ({}) });
  expect(registry.attention).toEqual([mail, notices]);
  expect(registry.voteExamples(7)).toEqual([example('mail', 7), example('notice', 7)]);
  expect(registry.mark('id', {}, 7)).toEqual({ less: true });
});

test('all sources are visible when delivery restores persisted notifications', () => {
  const registry = new InboxSourceRegistry();
  const restored: (number | null)[] = [];
  registry.start(['mail', 'notices'].map((id, i) => ({ id, readTs: (key: string) => key === id ? i : null })), {
    restore() { return restored.push(registry.readTs('mail'), registry.readTs('notices')); },
  });
  expect(restored).toEqual([0, 1]);
});
