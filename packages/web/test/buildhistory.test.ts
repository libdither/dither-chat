/** src/buildhistory.ts: the versions this device ran, newest first, loaded from /build.json. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { buildMeta, currentBuildSha, loadBuildMeta, noteVersion, resetBuildMetaForTest, type Version, versionsRun, withBuild } from '../src/buildhistory.ts';

const build = (sha: string) => ({ sha, subject: `title ${sha}`, committed: 1 });

let origFetch: typeof globalThis.fetch;
let origStorageDesc: PropertyDescriptor | undefined;
let store: Map<string, string>;

beforeEach(() => {
  resetBuildMetaForTest();
  origFetch = globalThis.fetch;
  origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    },
  });
});

afterEach(() => {
  globalThis.fetch = origFetch;
  if (origStorageDesc) Object.defineProperty(globalThis, 'localStorage', origStorageDesc);
  else delete (globalThis as any).localStorage;
  resetBuildMetaForTest();
});

test('a new build goes at the head, with when this device started it', () => {
  const list = withBuild([], build('aaaa'), 10);
  expect(list).toEqual([{ ...build('aaaa'), at: 10 }]);
  const next = withBuild(list, build('bbbb'), 20);
  expect(next.map((v) => [v.sha, v.at])).toEqual([
    ['bbbb', 20],
    ['aaaa', 10],
  ]);
});

test('the same build again changes nothing', () => {
  const list = withBuild([], build('aaaa'), 10);
  expect(withBuild(list, build('aaaa'), 99)).toBe(list);
});

test('going back to an older build moves it to the head, once', () => {
  let list: Version[] = [];
  for (const [sha, at] of [['aaaa', 1], ['bbbb', 2], ['aaaa', 3]] as const) list = withBuild(list, build(sha), at);
  expect(list.map((v) => [v.sha, v.at])).toEqual([
    ['aaaa', 3],
    ['bbbb', 2],
  ]);
});

test('it keeps the last 50', () => {
  let list: Version[] = [];
  for (let i = 0; i < 60; i++) list = withBuild(list, build(`s${i}`), i);
  expect(list).toHaveLength(50);
  expect(list[0].sha).toBe('s59');
});

test('loadBuildMeta fetches /build.json once, updates buildMeta and currentBuildSha, and persists via noteVersion', async () => {
  let calls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls++;
    expect(String(input)).toBe('/build.json');
    return new Response(JSON.stringify({ sha: 'deadbeef', subject: 'Deterministic build meta', committed: 1_700_000_000_000 }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  expect(currentBuildSha()).toBeUndefined();
  const [a, b] = await Promise.all([loadBuildMeta(), loadBuildMeta()]);
  expect(calls).toBe(1);
  expect(a).toEqual({ sha: 'deadbeef', subject: 'Deterministic build meta', committed: 1_700_000_000_000 });
  expect(b).toEqual(a);
  expect(buildMeta.value).toEqual(a);
  expect(currentBuildSha()).toBe('deadbeef');

  await noteVersion(1_700_000_123_000);
  expect(calls).toBe(1);
  expect(versionsRun()).toEqual([{ ...a, at: 1_700_000_123_000 }]);
});

test('loadBuildMeta and noteVersion handle fetch failure gracefully without recording dev', async () => {
  globalThis.fetch = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;

  const meta = await loadBuildMeta();
  expect(meta).toEqual({ sha: 'dev', subject: '', committed: 0 });
  expect(currentBuildSha()).toBeUndefined();
  await noteVersion(123);
  expect(store.get('dither-chat:versions')).toBeUndefined();
});
