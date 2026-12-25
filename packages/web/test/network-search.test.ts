import { expect, test } from 'bun:test';
import type { NetSearchView } from '@dither-chat/protocol';
import { followNetworkSearch } from '../src/ui/networkSearch.ts';

const finished: NetSearchView = {
  id: 'job', query: 'blue', running: false, ranked: 'keyword',
  places: [], note: null, left: 0, hits: [], identities: [],
};

test('explicit network search, more places and resume each use the intended operation', async () => {
  const seen: unknown[] = [];
  const publish = (view: NetSearchView) => seen.push(view.id);
  for (const command of [{ kind: 'start', q: 'blue' }, { kind: 'more', id: 'job' }, { kind: 'follow', id: 'job' }] as const) {
    const result = await followNetworkSearch(command, async (path, init) => {
      seen.push([path, init.body]);
      return finished;
    }, publish, new AbortController().signal);
    expect(result._tag).toBe('Success');
  }
  expect(seen).toEqual([
    ['/api/search/network', { q: 'blue' }], 'job',
    ['/api/search/network/job/more', {}], 'job',
    ['/api/search/network/job', undefined], 'job',
  ]);
});

test('interruption stops the actual HTTP read, including when it ignores cancellation', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const answer = Promise.withResolvers<NetSearchView>();
  const seen: string[] = [];
  const job = followNetworkSearch({ kind: 'follow', id: 'job' }, (_path, { signal }) => {
    started.resolve(signal);
    return answer.promise;
  }, (v) => seen.push(v.id), controller.signal);
  const read = await started.promise;
  controller.abort();
  await expect(job).rejects.toBeDefined();
  expect(read.aborted).toBe(true);
  answer.resolve(finished);
  await answer.promise;
  expect(seen).toEqual([]);
});

test('leaving during the poll delay interrupts the wait before the next request', async () => {
  const controller = new AbortController();
  const received = Promise.withResolvers<void>();
  let asks = 0;
  const job = followNetworkSearch({ kind: 'start', q: 'blue' }, async () => {
    asks++;
    return { ...finished, running: true };
  }, () => received.resolve(), controller.signal);
  await received.promise;
  controller.abort();
  await expect(job).rejects.toBeDefined();
  expect(asks).toBe(1);
});

test('an expired job is distinguishable from an unavailable hub, with no automatic repeat', async () => {
  for (const status of [404, 500]) {
    let requests = 0;
    const result = await followNetworkSearch({ kind: 'more', id: 'job' }, async () => {
      requests++;
      throw Object.assign(new Error('unavailable'), { status });
    }, () => { throw new Error('unexpected snapshot'); }, new AbortController().signal);
    expect(result._tag === 'Failure' && result.failure.kind).toBe(status === 404 ? 'expired' : 'failed');
    expect(requests).toBe(1);
  }
});
