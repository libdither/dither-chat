import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { NetSearchView } from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { holdTimers } from './fixtures/pollTimers.ts';
import { answers, asked, db, resetStateMock, stateMock } from './fixtures/state.ts';
import { NetworkSearchView } from '../src/ui/NetworkSearch.view.tsx';

mock.module('../src/state.ts', stateMock);
const { useNetworkSearch } = await import('../src/ui/useNetworkSearch.ts');
const base = '/api/search/network';
const poll = base + '/job';
const more = poll + '/more';
const first: NetSearchView = {
  id: 'job', query: 'blue', running: false, ranked: 'keyword', note: null, left: 1, hits: [], identities: [],
  places: [{ kind: 'all', id: 'all', name: 'Chat', network: 'matrix', accountId: 'source', score: null, state: 'done', total: 0, fresh: 0, found: 0, error: null }],
};
let dom: DomEnv;
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  answers.set(base, () => first);
});
afterEach(async () => { await dom.cleanup(); });

function Search() {
  const { state, send } = useNetworkSearch('blue');
  return <NetworkSearchView state={state} names="Chat" few hasHits={false} loading="Loading" places={null}
    start={() => send({ kind: 'start', q: 'blue' })}
    more={() => send({ kind: 'more', id: state.view!.id })}
    retry={() => state.tag === 'failed' && send(state.retry)}
  >{null}</NetworkSearchView>;
}
async function click(selector: string) {
  dom.container.querySelector<HTMLButtonElement>(selector)!.click();
  await dom.flush();
}

test('a failed request for more places retries the same POST only on click', async () => {
  await dom.mount(<Search />);
  expect(asked).toEqual([]);
  await click('.net-search-go');
  answers.set(more, () => { throw null; });
  await click('.search-more');
  expect(dom.container.querySelector('[role=alert]')?.textContent).toBe('Search failed Retry');
  expect(asked).toEqual([base, more]);
  answers.set(more, (o) => {
    expect(o?.body).toEqual({});
    return { ...first, left: 0, note: 'Done' };
  });
  await click('.link-btn');
  expect(asked).toEqual([base, more, more]);
  expect(dom.container.textContent).toContain('Done');
  expect(dom.container.querySelector('.search-more')).toBeNull();
});

test('a failed poll retries the read, then an expired job offers a fresh search', async () => {
  using timers = holdTimers(1000);
  answers.set(base, () => ({ ...first, running: true }));
  await dom.mount(<Search />);
  await click('.net-search-go');
  timers.fire(1000);
  await dom.flush();
  expect(asked).toEqual([base, poll]);
  answers.set(poll, () => { throw Object.assign(new Error('expired'), { status: 404 }); });
  await click('.link-btn');
  expect(asked).toEqual([base, poll, poll]);
  expect(dom.container.textContent).toContain('That search is over.');
  await click('.link-btn');
  expect(asked).toEqual([base, poll, poll, base]);
  expect(timers.pending()).toEqual([1000]);
  await dom.rerender(null);
  expect(timers.pending()).toEqual([]);
});

test('more supersedes the poll and an ignored abort cannot populate the identity cache', async () => {
  using timers = holdTimers(1000);
  const late = Promise.withResolvers<NetSearchView>();
  let signal!: AbortSignal;
  answers.set(base, () => ({ ...first, running: true }));
  answers.set(poll, (o) => { signal = o?.signal as AbortSignal; return late.promise; });
  answers.set(more, () => ({ ...first, left: 0, note: 'New batch' }));
  await dom.mount(<Search />);
  await click('.net-search-go');
  timers.fire(1000);
  expect(signal.aborted).toBe(false);
  expect(timers.pending()).toEqual([]);
  await click('.search-more');
  expect(signal.aborted).toBe(true);
  late.resolve({ ...first, identities: [{ id: 'stale' } as NetSearchView['identities'][number]] });
  await dom.flush();
  expect(db.identities.has('stale')).toBe(false);
  expect(dom.container.textContent).toContain('New batch');
});

test('Enter upgrades an in-flight typing request to a full local search', async () => {
  using timers = holdTimers(150);
  const { default: SearchPane } = await import('../src/ui/Search.tsx');
  const full = '/api/search?q=blue&context=1';
  const typing = full + '&typing=1';
  let signal!: AbortSignal;
  const late = Promise.withResolvers<never>();
  answers.set(typing, (o) => { signal = o?.signal as AbortSignal; return late.promise; });
  await dom.mount(<SearchPane q="" />);
  const field = dom.container.querySelector<HTMLInputElement>('.search-main input')!;
  field.value = 'blue';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  timers.fire(150);
  await dom.rerender(<SearchPane q="blue" />);
  expect(signal.aborted).toBe(false);
  field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await dom.flush();
  expect(signal.aborted).toBe(true);
  expect(asked.filter((p) => p.startsWith('/api/search'))).toEqual([typing, full]);
  late.reject(new Error('late'));
});
