import { expect, test } from 'bun:test';
import { LoadsUnderWay } from '../src/underway.ts';

test('a load under way is waited on until it is over, and nothing to wait on is undefined, never a promise to spin on', async () => {
  const u = new LoadsUnderWay();
  // Nothing loading: the caller goes on at once (state.ts loadTimeline used to retry on Promise.resolve() here).
  expect(u.whenDone('c:a')).toBeUndefined();

  const over = u.begin('c:a');
  const waiting = u.whenDone('c:a');
  expect(waiting).toBeInstanceOf(Promise);
  let settled = false;
  void waiting!.then(() => (settled = true));
  // Turns of the microtask queue alone do not settle it: only the load's end does.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(settled).toBe(false);
  expect(u.size).toBe(1);

  over();
  await waiting;
  expect(settled).toBe(true);
  expect(u.whenDone('c:a')).toBeUndefined();
  expect(u.size).toBe(0);
});

test('the end of an earlier load of a key leaves a later one of it under way', async () => {
  const u = new LoadsUnderWay();
  const first = u.begin('c:a');
  const firstDone = u.whenDone('c:a')!;
  const second = u.begin('c:a');
  const secondDone = u.whenDone('c:a')!;
  expect(secondDone).not.toBe(firstDone);

  first();
  await firstDone;
  expect(u.whenDone('c:a')).toBe(secondDone);

  second();
  await secondDone;
  expect(u.whenDone('c:a')).toBeUndefined();
});

test('loads of different keys are apart', async () => {
  const u = new LoadsUnderWay();
  const a = u.begin('c:a');
  u.begin('p:b');
  a();
  expect(u.whenDone('c:a')).toBeUndefined();
  expect(u.whenDone('p:b')).toBeInstanceOf(Promise);
  expect(u.size).toBe(1);
});
