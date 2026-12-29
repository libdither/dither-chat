import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { clearProfileCache, putProfileCached } from '../src/profilecache.ts';
import { createDom } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, db, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
const { useAbout } = await import('../src/ui/About.tsx');

afterEach(async () => {
  resetStateMock();
  await clearProfileCache();
});

const target = { kind: 'conversation', id: 'chat' } as const;
const about: P.AboutView = {
  target, network: 'signal', canConfigure: true, accountId: 'one', fields: {}, fetchedAt: 1, identities: [],
  pinned: { messages: [{ id: 'private' } as P.MessageView], missing: 0, canEdit: true },
};
const bundle: P.PlaceProfileBundle = { kind: 'place', key: 'c:chat', accountId: 'one', about, fetchedAt: 1, etag: 'test' };
const cacheKey = 'c:chat@one';
function Pins({ account }: { account?: string }) {
  const { view, error } = useAbout(target, account);
  return <div>{view?.pinned?.messages[0]?.id ?? error ?? 'empty'}</div>;
}

for (const loss of ['account', 'membership', 'empty bundle']) test('a scoped profile retires old pins after losing ' + loss, async () => {
  const dom = createDom();
  try {
    for (const id of ['one', 'two']) db.accounts.set(id, { id, network: 'signal' } as P.AccountView);
    const chat = { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }, { accountId: 'two' }] } as P.ConversationView;
    db.conversations.set(chat.id, chat);
    const live = Promise.withResolvers<P.AboutView>();
    answers.set('/api/conversations/chat/about?account=one', () => live.promise);
    await putProfileCached(bundle, { cacheKey });
    await dom.mount(<Pins account="one" />);
    expect(dom.container.textContent).toBe('private');
    expect(asked).toEqual(['/api/conversations/chat/about?account=one']);
    if (loss === 'account') db.accounts.delete('one');
    if (loss === 'membership') db.conversations.set(chat.id, { ...chat, vantages: chat.vantages.slice(1) });
    if (loss === 'empty bundle') await putProfileCached({ ...bundle, about: null }, { cacheKey });
    stateMock().metaRev.value++;
    await dom.flush();
    expect(dom.container.textContent).not.toContain('private');
    if (loss !== 'empty bundle') {
      live.resolve(about);
      await dom.flush();
      expect(dom.container.textContent).not.toContain('private');
      await dom.mount(null);
      await dom.mount(<Pins account="one" />);
      expect(dom.container.textContent).not.toContain('private');
      expect(asked).toHaveLength(1);
    }
  } finally {
    await dom.cleanup();
  }
});

test('a frozen archive retains its read-only pins without a live account', async () => {
  const dom = createDom();
  try {
    db.conversations.set('chat', { id: 'chat', network: 'signal', vantages: [] as P.VantageView[], frozen: { at: 1, accountId: null, reason: 'removed' } } as P.ConversationView);
    await putProfileCached({ ...bundle, about: { ...about, fetchedAt: Date.now(), pinned: { ...about.pinned!, canEdit: false } } });
    await dom.mount(<Pins />);
    expect(dom.container.textContent).toBe('private');
    expect(asked).toEqual([]);
  } finally {
    await dom.cleanup();
  }
});
