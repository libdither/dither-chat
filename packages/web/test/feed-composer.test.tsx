/**
 * Feed composer "Posting as" chip and summary (ui/feed/look.ts, ui/feed/Composer.tsx):
 * formatting, useFeedNav().account scoping, and accountsRev reactivity.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { changed, flush } = await import('../src/versions.ts');
const { postingAsSummary } = await import('../src/ui/feed/look.ts');
const { PostComposer } = await import('../src/ui/feed/Composer.tsx');
const { FeedNavContext } = await import('../src/ui/feed/nav.ts');

let dom: DomEnv;

function addAccount(id: string, handle: string, status: P.AccountView['status'] = 'online', publish = true) {
  const selfIdentityId = `idn_${id}`;
  db.identities.set(selfIdentityId, {
    id: selfIdentityId,
    network: 'x',
    nativeId: `u_${id}`,
    name: handle,
    handle,
    avatarUrl: null,
  } as unknown as P.IdentityView);
  db.accounts.set(id, {
    id,
    network: 'x',
    label: handle,
    status,
    selfIdentityId,
    capabilities: publish ? ['publish'] : [],
  } as unknown as P.AccountView);
}

beforeEach(() => {
  resetStateMock();
  dom = createDom('http://localhost/');
});

afterEach(async () => {
  await dom.cleanup();
  resetStateMock();
});

test('postingAsSummary formats zero, one, and multiple posting accounts cleanly', () => {
  expect(postingAsSummary([])).toBeNull();
  expect(postingAsSummary(['', ''])).toBeNull();
  expect(postingAsSummary(['@alice'])).toEqual({ short: '@alice', full: '@alice' });
  expect(postingAsSummary(['@alice', '@work'])).toEqual({ short: '@alice +1', full: '@alice, @work' });
  expect(postingAsSummary(['@alice', '@work', '@news'])).toEqual({ short: '@alice +2', full: '@alice, @work, @news' });
});

test('PostComposer shows posting-as chip, respects useFeedNav().account, and reacts to accountsRev', async () => {
  const replyPost = { id: 'p_1', ts: 1_700_000_000_000, text: 'hello', author: 'idn_other' } as unknown as P.PostFact<P.HubId>;
  db.identities.set('idn_other', { id: 'idn_other', network: 'x', nativeId: 'u_other', name: 'Other', handle: 'other', avatarUrl: null } as unknown as P.IdentityView);

  // Start with no online publishable account.
  await dom.mount(<PostComposer network="x" target={{ replyTo: replyPost }} collapsed onPosted={() => {}} />);
  expect(dom.container.querySelector('.feed-compose-as')).toBeNull();

  // An account connects and fires accountsRev (without metaRev) -> chip appears reactively.
  addAccount('acc_main', 'alice', 'online', true);
  changed('list', undefined, { accounts: true });
  flush();
  await dom.flush();

  const btn = dom.container.querySelector('button.compose-closed') as HTMLButtonElement | null;
  expect(btn).not.toBeNull();
  expect(btn!.title).toBe('Posting as @alice on X');
  expect(dom.container.querySelector('.feed-compose-as')?.textContent).toBe('as @alice');

  // When FeedNavContext scopes a second account, PostComposer uses nav.account.
  addAccount('acc_work', 'workacct', 'online', true);
  changed('list', undefined, { accounts: true });
  flush();
  await dom.rerender(
    <FeedNavContext.Provider value={{ account: 'acc_work', openPost: () => {}, backToPost: () => {}, postHref: () => '#' }}>
      <PostComposer network="x" target={{ replyTo: replyPost }} collapsed onPosted={() => {}} />
    </FeedNavContext.Provider>,
  );
  expect(dom.container.querySelector('.feed-compose-as')?.textContent).toBe('as @workacct');

  // Expanded reply header shows both target and acting handle.
  await dom.rerender(
    <FeedNavContext.Provider value={{ account: 'acc_work', openPost: () => {}, backToPost: () => {}, postHref: () => '#' }}>
      <PostComposer network="x" target={{ replyTo: replyPost }} onPosted={() => {}} />
    </FeedNavContext.Provider>,
  );
  expect(dom.container.querySelector('.compose-to')?.textContent).toBe('Replying to @other as @workacct');
});
