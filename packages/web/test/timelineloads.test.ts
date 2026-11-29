/**
 * src/timelineloads.ts: opening a glance while a load of it is under way waits for that load's own promise, then opens
 * it. Opening a glance (one fetched ahead) right as the chat drew, while an older page of it was still loading, once
 * asked again in a microtask, and again, without end: the hub's answer never came in and the page froze.
 */
import { expect, test } from 'bun:test';
import { TimelineLoads, type LoadOpts } from '../src/timelineloads.ts';

interface Tl {
  loading: boolean;
  glance?: boolean;
}

/**
 * Lookups of a timeline past this many are a spin (an open asking again each microtask): it throws, so the test fails
 * rather than freezing the run as the page froze.
 */
function spinGuard(get: (k: string) => Tl | undefined) {
  let n = 0;
  return (k: string) => {
    if (++n > 1000) throw new Error('a load asked again without end');
    return get(k);
  };
}

/** A world of timelines whose loads finish only when a test lets them, as a hub's answer does: in a task of its own. */
function world() {
  const timelines = new Map<string, Tl>();
  const calls: { key: string; older: boolean; o: LoadOpts }[] = [];
  const pending: (() => void)[] = [];
  const fill = async (key: string, older: boolean, o: LoadOpts) => {
    calls.push({ key, older, o });
    const t = timelines.get(key);
    if (t?.loading) return;
    if (t && !older) {
      // An open of a glance: it is opened now.
      if (!o.glance) t.glance = false;
      return;
    }
    const tl = t ?? { loading: false, glance: o.glance };
    timelines.set(key, tl);
    tl.loading = true;
    // The page comes when the test answers, and in a task of its own, as a fetch's answer does: an open that asked
    // again in every microtask never let it in.
    await new Promise<void>((ok) => pending.push(ok));
    await new Promise((ok) => setImmediate(ok));
    tl.loading = false;
  };
  const loads = new TimelineLoads(spinGuard((k) => timelines.get(k)), fill);
  return { timelines, calls, pending, loads, answer: () => pending.shift()?.() };
}

test('opening a glance while an older page of it loads waits for that page, then opens it', async () => {
  const w = world();
  w.timelines.set('c:a', { loading: false, glance: true });
  const older = w.loads.load('c:a', true);
  expect(w.timelines.get('c:a')!.loading).toBe(true);
  let opened = false;
  const open = w.loads.load('c:a').then(() => (opened = true));
  // Many turns of the microtask queue: an open that asks again each turn would have called fill hundreds of times.
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(w.calls).toHaveLength(1);
  expect(opened).toBe(false);
  w.answer();
  await older;
  await open;
  expect(opened).toBe(true);
  expect(w.calls.map((c) => c.older)).toEqual([true, false]);
  expect(w.timelines.get('c:a')!.glance).toBe(false);
  expect(w.loads.size).toBe(0);
});

test('opening a glance still loading waits for it, then opens it', async () => {
  const w = world();
  const glance = w.loads.load('c:b', false, { glance: true });
  const open = w.loads.load('c:b');
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(w.calls).toHaveLength(1);
  w.answer();
  await Promise.all([glance, open]);
  expect(w.calls.map((c) => c.o.glance ?? false)).toEqual([true, false]);
  expect(w.timelines.get('c:b')!.glance).toBe(false);
  expect(w.loads.size).toBe(0);
});

test('a load that found one under way is not waited for in its place, and a failed load still lets the open go on', async () => {
  const timelines = new Map<string, Tl>([['c:c', { loading: false, glance: true }]]);
  let fail: (e: Error) => void = () => {};
  const calls: boolean[] = [];
  const loads = new TimelineLoads(
    spinGuard((k) => timelines.get(k)),
    async (key, older) => {
      calls.push(older);
      const t = timelines.get(key)!;
      if (t.loading) return;
      if (!older) {
        t.glance = false;
        return;
      }
      t.loading = true;
      try {
        await new Promise<void>((_, no) => (fail = no));
      } finally {
        t.loading = false;
      }
    },
  );
  const older = loads.load('c:c', true).catch(() => 'failed');
  // A second older load while the first is under way returns at once and is not kept.
  await loads.load('c:c', true);
  expect(loads.size).toBe(1);
  const open = loads.load('c:c');
  fail(new Error('hub gone'));
  expect(await older).toBe('failed');
  await open;
  expect(calls).toEqual([true, true, false]);
  expect(timelines.get('c:c')!.glance).toBe(false);
  expect(loads.size).toBe(0);
});
