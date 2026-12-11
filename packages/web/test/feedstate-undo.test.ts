/**
 * Tests for feedstate delayed-delete Undo & concurrent refetch/double-count race guards (ui/feed/feedstate.ts).
 */
import type * as P from '@dither-chat/protocol';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { hub, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);

const { drafts, loadDrafts, loadSources, scheduleDropDraft, scheduleDropMix, sources } = await import('../src/ui/feed/feedstate.ts');

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mix = (id: string, name: string, custom = true): P.FeedMixView => ({
  id,
  name,
  order: 'turns',
  custom,
  sources: [],
});

const draft = (id: string, text: string): P.DraftView => ({
  id,
  text,
  accounts: [],
  updatedAt: 1000,
});

describe('feedstate delayed-delete race guards', () => {
  let dom: DomEnv;
  let realSetTimeout: typeof setTimeout;
  let realClearTimeout: typeof clearTimeout;
  let realFetch: typeof globalThis.fetch;
  let timerSeq = 1;
  const timers = new Map<number, () => void>();
  const fetchCalls: { url: string; init?: RequestInit }[] = [];

  function fireTimers() {
    const batch = [...timers.entries()];
    timers.clear();
    for (const [, fn] of batch) fn();
  }

  beforeEach(() => {
    resetStateMock();
    dom = createDom('http://localhost/#/feed');
    timers.clear();
    fetchCalls.length = 0;
    sources.value = null;
    drafts.value = null;
    realSetTimeout = globalThis.setTimeout;
    realClearTimeout = globalThis.clearTimeout;
    realFetch = globalThis.fetch;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => {
      const id = timerSeq++;
      timers.set(id, () => fn());
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    timers.clear();
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.fetch = realFetch;
    await dom.cleanup();
  });

  test('concurrent loadSources(true) during custom feed Undo window keeps deleted mix hidden and preserves new mixes', async () => {
    const mFollowing = mix('following', 'Following', false);
    const m1 = mix('m-1', 'Tech');
    const m2 = mix('m-2', 'News');
    const m3 = mix('m-3', 'Art');

    let serverMixes: P.FeedMixView[] = [mFollowing, m1, m2];
    const deletes: string[] = [];
    hub.answer = async (path, opts) => {
      if (path === '/api/feed/sources') return { accounts: [], mixes: [...serverMixes], drafts: 0 } satisfies P.FeedSourcesView;
      if (opts?.method === 'DELETE') {
        deletes.push(path);
        return {};
      }
      return {};
    };

    await loadSources(true);
    expect(sources.value?.mixes.map((m) => m.id)).toEqual(['following', 'm-1', 'm-2']);

    let restored = 0;
    const undo = scheduleDropMix(m1, () => {}, () => restored++);
    expect(sources.value?.mixes.map((m) => m.id)).toEqual(['following', 'm-2']);

    // Concurrent refetch while m-1 is still in Undo window (hub still has m-1, plus a new m-3).
    serverMixes = [mFollowing, m1, m2, m3];
    await loadSources(true);
    expect(sources.value?.mixes.map((m) => m.id)).toEqual(['following', 'm-2', 'm-3']);

    // Undo restores m-1 without clobbering m-3 and sends no DELETE.
    undo();
    expect(restored).toBe(1);
    expect(sources.value?.mixes.map((m) => m.id)).toEqual(['following', 'm-1', 'm-2', 'm-3']);
    fireTimers();
    await Promise.resolve();
    expect(deletes).toEqual([]);
  });

  test('concurrent loadSources(true) and loadDrafts() during draft Undo window never resurrect drafts or double-count', async () => {
    const d1 = draft('d1', 'first');
    const d2 = draft('d2', 'second');
    const d3 = draft('d3', 'third');

    let serverDrafts: P.DraftView[] = [d1, d2, d3];
    hub.answer = async (path) => {
      if (path === '/api/feed/sources') return { accounts: [], mixes: [], drafts: serverDrafts.length } satisfies P.FeedSourcesView;
      if (path === '/api/feed/drafts') return { drafts: [...serverDrafts] };
      return {};
    };

    await loadSources(true);
    await loadDrafts();
    expect(sources.value?.drafts).toBe(3);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);

    const undo1 = scheduleDropDraft(d1, () => {});
    expect(sources.value?.drafts).toBe(2);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d2', 'd3']);

    // Refetch BOTH sources and drafts while d1 is still pending delete on the hub!
    await Promise.all([loadSources(true), loadDrafts()]);
    expect(sources.value?.drafts).toBe(2);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d2', 'd3']);

    // Undo d1: count returns to 3 (NEVER 4!), list returns to [d1, d2, d3].
    undo1();
    expect(sources.value?.drafts).toBe(3);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);
  });

  test('in-flight draft DELETE stays guarded against refetches and handles overlapping pending deletes accurately', async () => {
    const d1 = draft('d1', 'one');
    const d2 = draft('d2', 'two');
    const d3 = draft('d3', 'three');

    let serverDrafts: P.DraftView[] = [d1, d2, d3];
    const del1 = deferred<unknown>();
    hub.answer = async (path, opts) => {
      if (path === '/api/feed/sources') return { accounts: [], mixes: [], drafts: serverDrafts.length } satisfies P.FeedSourcesView;
      if (path === '/api/feed/drafts') return { drafts: [...serverDrafts] };
      if (path === '/api/feed/drafts/d1' && opts?.method === 'DELETE') {
        await del1.promise;
        serverDrafts = serverDrafts.filter((x) => x.id !== 'd1');
        return {};
      }
      return {};
    };

    await loadSources(true);
    await loadDrafts();

    // Schedule delete for d1, capture its timer, then schedule delete for d2.
    const undo1 = scheduleDropDraft(d1, () => {});
    const [d1TimerId, d1TimerFn] = [...timers.entries()][0]!;
    timers.delete(d1TimerId);
    const undo2 = scheduleDropDraft(d2, () => {});

    expect(sources.value?.drafts).toBe(1);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d3']);

    // d1's Undo window expires and DELETE /api/feed/drafts/d1 is now in flight.
    d1TimerFn();
    await Promise.resolve();

    // Stale undo1 during committing is a no-op; concurrent refetches keep both d1 and d2 hidden.
    undo1();
    await Promise.all([loadSources(true), loadDrafts()]);
    expect(sources.value?.drafts).toBe(1);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d3']);

    // d1's DELETE succeeds -> hub now has 2 drafts (d2, d3); d2 is still pending -> count stays 1.
    del1.resolve({});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(sources.value?.drafts).toBe(1);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d3']);

    // Undo d2 -> count becomes 2 (d2 + d3), never double-counted.
    undo2();
    expect(sources.value?.drafts).toBe(2);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d2', 'd3']);
  });

  test('failed delayed DELETE restores draft cleanly without double-counting', async () => {
    const d1 = draft('d1', 'one');
    const d2 = draft('d2', 'two');
    hub.answer = async (path, opts) => {
      if (path === '/api/feed/sources') return { accounts: [], mixes: [], drafts: 2 } satisfies P.FeedSourcesView;
      if (path === '/api/feed/drafts') return { drafts: [d1, d2] };
      if (opts?.method === 'DELETE') throw new Error('network down');
      return {};
    };

    await loadSources(true);
    await loadDrafts();

    const gotErr = deferred<unknown>();
    scheduleDropDraft(d1, (e) => gotErr.resolve(e));
    expect(sources.value?.drafts).toBe(1);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d2']);

    fireTimers();
    const err = await gotErr.promise;

    expect((err as Error).message).toBe('network down');
    expect(sources.value?.drafts).toBe(2);
    expect(drafts.value?.map((d) => d.id)).toEqual(['d1', 'd2']);
  });

  test('beforeunload and pagehide flush pending deletes once with keepalive', async () => {
    const m1 = mix('m-1', 'Tech');
    const d1 = draft('d1', 'hello');
    sources.value = { accounts: [], mixes: [m1], drafts: 1 };
    drafts.value = [d1];

    scheduleDropMix(m1, () => {}, () => {});
    scheduleDropDraft(d1, () => {});

    window.dispatchEvent(new Event('beforeunload'));
    window.dispatchEvent(new Event('pagehide'));

    expect(fetchCalls.map((c) => [c.url, c.init?.method, c.init?.keepalive])).toEqual([
      ['/api/feed/mixes/m-1', 'DELETE', true],
      ['/api/feed/drafts/d1', 'DELETE', true],
    ]);
  });
});
