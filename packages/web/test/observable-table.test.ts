import { expect, test } from 'bun:test';
import { batch, computed, effect, signal, untracked } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { ObservableTable } from '../src/client/observable-table.ts';
import { createClientStore } from '../src/client/store.ts';
import { applyBootstrapTo, emptyDb, identityShown } from '../src/syncmodel.ts';

test('get and has follow just one key through absence, deletion and reinsertion', () => {
  const t = new ObservableTable<string, number | undefined>();
  const seen: unknown[] = [];
  const stop = effect(() => { seen.push([t.get('a'), t.has('a')]); });
  expect(t.signalCount()).toBe(1);
  t.set('b', 1).set('b', 2);
  t.delete('b');
  t.set('a', undefined);
  t.set('a', 1);
  expect(t.delete('a')).toBe(true);
  expect(t.delete('a')).toBe(false);
  t.set('a', 2);
  expect(seen).toEqual([[undefined, false], [undefined, true], [1, true], [undefined, false], [2, true]]);
  stop();
  expect(t.signalCount()).toBe(0);
});

test('peek reads never allocate a key signal or subscribe to changes', () => {
  const t = new ObservableTable([['a', 1]]);
  let runs = 0;
  const stop = effect(() => {
    runs++;
    expect(t.peek('a')).toBe(1);
    expect(t.peekHas('b')).toBe(false);
    expect(t.peekSize).toBe(1);
    expect([...t.peekValues()]).toEqual([1]);
    expect([...t.peekEntries()]).toEqual([['a', 1]]);
  });
  t.set('a', 2).set('b', 3);
  expect(runs).toBe(1);
  expect(t.signalCount()).toBe(0);
  stop();
});

test('key order and size follow structure, iteration follows every real change', () => {
  const t = new ObservableTable([['a', 1], ['b', 2]]);
  const runs = [0, 0, 0, 0, 0, 0];
  const stops = [
    () => t.size, () => [...t.keys()], () => [...t.values()], () => [...t.entries()], () => [...t],
    () => t.forEach((value, key, table) => {
      expect(table).toBe(t);
      expect(t.peek(key)).toBe(value);
    }),
  ].map((read, i) => effect(() => { read(); runs[i]++; }));
  t.set('a', 2).set('a', 2);
  t.replace([['a', 2], ['b', 4]]);
  t.replace([['a', 2], ['b', 4]]);
  expect(runs).toEqual([1, 1, 3, 3, 3, 3]);
  t.replace([['b', 4], ['a', 2]]);
  expect([...t.keys()]).toEqual(['b', 'a']);
  t.delete('b');
  t.set('b', 2);
  t.clear();
  t.clear();
  expect(runs).toEqual([5, 5, 7, 7, 7, 7]);
  expect(t.signalCount()).toBe(0);
  stops.forEach((stop) => stop());
});

test('writes are synchronous in a batch, same values are silent and effects see one consistent result', () => {
  const t = new ObservableTable<string, number>();
  const seen: number[][] = [];
  const stop = effect(() => { seen.push([t.size, t.get('a') ?? -1, ...t.values()]); });
  batch(() => {
    t.set('a', 2);
    expect(t.has('a')).toBe(true);
    expect(t.get('a')).toBe(2);
    t.set('a', NaN);
    expect(t.peek('a')).toBeNaN();
    t.set('b', 3);
    expect(seen).toHaveLength(1);
  });
  t.set('a', NaN);
  t.set('a', 0).set('a', -0);
  expect(seen).toEqual([[0, -1], [2, NaN, NaN, 3], [2, 0, 0, 3], [2, -0, -0, 3]]);
  stop();
});

test('replace preserves unchanged watches and clear keeps absent keys observable', () => {
  const t = new ObservableTable([['a', 1], ['b', 2]]);
  const a: unknown[] = [], both: unknown[] = [];
  const stopA = effect(() => { a.push(t.get('a')); });
  const stopBoth = effect(() => { both.push([t.get('b'), t.get('c')]); });
  t.replace([['a', 1], ['c', 4]]);
  t.clear();
  t.replace([['a', 5], ['b', 6]]);
  expect(a).toEqual([1, undefined, 5]);
  expect(both).toEqual([[2, undefined], [undefined, 4], [undefined, undefined], [6, undefined]]);
  expect(t.signalCount()).toBe(3);
  stopA();
  stopBoth();
  expect(t.signalCount()).toBe(0);
});

test('ephemeral reads are bounded and pruning leaves live effects and dormant computeds correct', async () => {
  const t = new ObservableTable<number, number>();
  const key = signal(0);
  const seen: unknown[] = [];
  const stop = effect(() => { seen.push(t.get(key.value)); });
  for (let i = 1; i <= 1000; i++) key.value = i;
  expect(t.signalCount()).toBe(1);
  const cached = computed(() => t.get(-1));
  expect(cached.value).toBeUndefined();
  for (let i = 1; i <= 1000; i++) untracked(() => t.has(-i));
  expect(t.signalCount()).toBeLessThanOrEqual(65);
  await Promise.resolve();
  expect(t.signalCount()).toBe(1);
  t.pruneSignals();
  t.set(1000, 7).set(-1, 9);
  expect(seen.at(-1)).toBe(7);
  expect(cached.value).toBe(9);
  stop();
  t.clear();
  expect(t.signalCount()).toBe(0);
});

test('identity misses count for display lookups only, including untracked model lookups', () => {
  const db = emptyDb();
  const id = { id: 'i' } as P.IdentityView;
  db.identities.peek(id.id);
  db.identities.has(id.id);
  expect(identityShown(db, id)).toBe(false);
  db.identities.get(id.id);
  expect(identityShown(db, id)).toBe(true);
  expect(identityShown(db, id)).toBe(false);
  db.identities.lookup(id.id);
  expect(identityShown(db, id)).toBe(true);
});

test('bootstrap updates held tables atomically and a client reset retains subscriptions', () => {
  const client = createClientStore();
  const { db, quoted } = client;
  const { accounts, persons } = db;
  const seen: unknown[] = [];
  const stop = effect(() => { seen.push([accounts.has('a'), persons.has('p'), quoted.has('q')]); });
  applyBootstrapTo(db, {
    accounts: [{ id: 'a' }], persons: [{ id: 'p' }], identities: [], spaces: [], conversations: [],
    edges: [], folders: [], rules: [], selfPersonId: null,
  } as unknown as P.Bootstrap);
  quoted.set('q', { id: 'q' } as P.MessageView);
  db.identities.has('missing');
  client.versions.notifyBootstrapReset();
  expect(client.tableSignalCount()).toBe(3);
  client.reset();
  expect(db.accounts).toBe(accounts);
  expect(seen).toEqual([[false, false, false], [true, true, false], [true, true, true], [false, false, false]]);
  stop();
  expect(client.tableSignalCount()).toBe(0);
});
