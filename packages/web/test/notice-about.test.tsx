import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { clearProfileCache, getProfileSync, putProfileCached, subscribeProfile } from '../src/profilecache.ts';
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
  pinned: { messages: [{ id: 'private', conversationId: 'chat', seenVia: ['one'], pinned: true } as P.MessageView], missing: 0, canEdit: true },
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
    live.resolve(about);
    await dom.flush();
    expect(dom.container.textContent).not.toContain('private');
    if (loss !== 'empty bundle') {
      await dom.mount(null);
      await dom.mount(<Pins account="one" />);
      expect(dom.container.textContent).not.toContain('private');
      expect(asked).toHaveLength(1);
    }
  } finally {
    await dom.cleanup();
  }
});

for (const loss of ['account', 'membership']) test('a default profile switches to a remaining account after losing ' + loss, async () => {
  const dom = createDom();
  try {
    for (const id of ['one', 'two']) db.accounts.set(id, { id, network: 'signal' } as P.AccountView);
    const chat = { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }, { accountId: 'two' }] } as P.ConversationView;
    db.conversations.set(chat.id, chat);
    const first = Promise.withResolvers<P.AboutView>();
    const second = Promise.withResolvers<P.AboutView>();
    const path = '/api/conversations/chat/about';
    answers.set(path, () => first.promise);
    await putProfileCached(bundle);
    await dom.mount(<Pins />);
    expect(dom.container.textContent).toBe('private');
    answers.set(path, () => second.promise);
    if (loss === 'account') db.accounts.delete('one');
    else db.conversations.set(chat.id, { ...chat, vantages: chat.vantages.slice(1) });
    stateMock().metaRev.value++;
    await dom.flush();
    first.resolve(about);
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    expect(asked).toEqual([path, path]);
    await dom.mount(null);
    await dom.mount(<Pins />);
    expect(dom.container.textContent).toBe('empty');
    second.resolve({ ...about, accountId: 'two', pinned: { ...about.pinned!, messages: [{ id: 'remaining', conversationId: 'chat', seenVia: ['two'] } as P.MessageView] } });
    await dom.flush();
    expect(dom.container.textContent).toBe('remaining');
  } finally {
    await dom.cleanup();
  }
});

for (const loss of ['expiry', 'deletion', 'visibility', 'move', 'unpin']) test('an open pin list retires the target on ' + loss + ' despite a late response', async () => {
  const dom = createDom();
  try {
    db.accounts.set('one', { id: 'one', network: 'signal' } as P.AccountView);
    db.conversations.set('chat', { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }] } as P.ConversationView);
    const live = Promise.withResolvers<P.AboutView>();
    answers.set('/api/conversations/chat/about?account=one', () => live.promise);
    await putProfileCached(bundle, { cacheKey });
    await dom.mount(<Pins account="one" />);
    expect(dom.container.textContent).toBe('private');
    const original = about.pinned!.messages[0]!;
    const message = { ...original, pinned: loss === 'unpin' ? undefined : true, deleted: loss === 'expiry', conversationId: loss === 'move' ? 'elsewhere' : 'chat',
      systemObservers: loss === 'visibility' ? [] : ['one'] };
    for (const hook of stateMock().eventHooks) hook(loss === 'deletion'
      ? { t: 'message.deleted', id: original.id, conversationId: 'chat' }
      : { t: 'message', live: true, message, identities: [] });
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    live.resolve(about);
    await dom.flush();
    await putProfileCached(bundle, { cacheKey });
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    expect(getProfileSync(cacheKey)).toMatchObject({ about: { pinned: { messages: [], missing: loss === 'unpin' ? 0 : 1 } } });
    answers.clear();
    await dom.mount(null);
    await dom.mount(<Pins account="one" />);
    expect(dom.container.textContent).toBe('empty');
  } finally {
    await dom.cleanup();
  }
});

for (const loss of ['expiry', 'deletion', 'unpin']) test('a cold profile remembers ' + loss + ' before the pin list arrives', async () => {
  const dom = createDom();
  const previous = globalThis.fetch;
  try {
    db.accounts.set('one', { id: 'one', network: 'signal' } as P.AccountView);
    db.conversations.set('chat', { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }] } as P.ConversationView);
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<string>();
    globalThis.fetch = ((input) => {
      started.resolve(String(input));
      return pending.promise;
    }) as typeof fetch;
    await dom.mount(<Pins account="one" />);
    expect(await started.promise).toContain('/api/profiles/c:chat?');
    expect(getProfileSync(cacheKey)).toBeUndefined();
    const original = about.pinned!.messages[0]!;
    const message = { ...original, deleted: loss === 'expiry', pinned: loss === 'unpin' ? undefined : true };
    for (const hook of stateMock().eventHooks) hook(loss === 'deletion'
      ? { t: 'message.deleted', id: original.id, conversationId: 'chat' }
      : { t: 'message', live: true, message, identities: [] });
    const late = { ...bundle, about: { ...about, fetchedAt: Date.now() } };
    const published = Promise.withResolvers<P.ProfileBundle>();
    const stop = subscribeProfile(cacheKey, b => published.resolve(b));
    pending.resolve(Response.json(late));
    const first = await published.promise;
    stop();
    await dom.flush();
    const expected = { etag: '', about: { pinned: { messages: [], missing: loss === 'unpin' ? 0 : 1 } } };
    expect(dom.container.textContent).toBe('empty');
    expect(first).toMatchObject(expected);
    expect(getProfileSync(cacheKey)).toMatchObject(expected);
    await putProfileCached(late, { cacheKey });
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    expect(getProfileSync(cacheKey)).toMatchObject(expected);
  } finally {
    globalThis.fetch = previous;
    await dom.cleanup();
  }
});

// Simulate a reconnect for this newly mounted profile only. Other modules
// also register startup hooks for independent endpoints, such as activities.
async function openForReconnect(dom: ReturnType<typeof createDom>) {
  const { freshHooks } = stateMock();
  const existing = new Set(freshHooks);
  await dom.mount(<Pins account="one" />);
  const added = [...freshHooks].filter(hook => !existing.has(hook));
  expect(added).toHaveLength(1);
  return added[0]!;
}

for (const edit of [false, true]) test('an explicit unpin wins until a confirmed re-pin after a Telegram ' + (edit ? 'edit' : 'read'), async () => {
  const dom = createDom();
  const previous = globalThis.fetch;
  try {
    db.accounts.set('one', { id: 'one', network: 'telegram' } as P.AccountView);
    db.conversations.set('chat', { id: 'chat', network: 'telegram', vantages: [{ accountId: 'one' }] } as P.ConversationView);
    const original = { ...about.pinned!.messages[0]!, pinned: undefined };
    const fetchedAt = Date.now();
    // A renamed profile keeps the earlier pin read time. A regular read uses fetchedAt.
    const pins = { ...about.pinned!, messages: [original] };
    const view: P.AboutView = { ...about, network: 'telegram', fetchedAt, pinned: edit ? { ...pins, observedAt: fetchedAt - 2 } : pins };
    await putProfileCached({ ...bundle, about: view }, { cacheKey });
    const reconnect = await openForReconnect(dom);
    const update = (message: P.MessageView) => {
      for (const hook of stateMock().eventHooks) hook({ t: 'message', live: true, message, identities: [] });
    };
    update(original);
    await dom.flush();
    expect(dom.container.textContent).toBe('private');
    const removed = { ...original, unpinnedAt: fetchedAt + (edit ? -1 : 1) };
    update(removed);
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    expect(getProfileSync(cacheKey)).toMatchObject({ about: { pinned: { messages: [], missing: 0 } } });
    const restored = { ...bundle, etag: 'restored', about: { ...view, fetchedAt: fetchedAt + 2, pinned: pins } };
    globalThis.fetch = (async (_input) => Response.json(restored)) as typeof fetch;
    reconnect();
    await dom.flush();
    expect(dom.container.textContent).toBe('private');
    // An edit can carry the old unpin even after a newer network list.
    update(removed);
    await dom.flush();
    expect(dom.container.textContent).toBe('private');
    expect(getProfileSync(cacheKey)).toMatchObject({ etag: 'restored', about: { pinned: { messages: [{ id: original.id }], missing: 0 } } });
  } finally {
    globalThis.fetch = previous;
    await dom.cleanup();
  }
});

test('reopening a locally filtered list requests the pins even when the hub returns to its old state', async () => {
  const dom = createDom();
  const previous = globalThis.fetch;
  try {
    db.accounts.set('one', { id: 'one', network: 'telegram' } as P.AccountView);
    db.conversations.set('chat', { id: 'chat', network: 'telegram', vantages: [{ accountId: 'one' }] } as P.ConversationView);
    const current = { ...bundle, about: { ...about, network: 'telegram' as const, fetchedAt: Date.now() } };
    await putProfileCached(current, { cacheKey });
    await dom.mount(<Pins account="one" />);
    expect(dom.container.textContent).toBe('private');
    const message = { ...about.pinned!.messages[0]!, pinned: undefined };
    for (const hook of stateMock().eventHooks) hook({ t: 'message', live: true, message, identities: [] });
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    await dom.mount(null);
    const validators: (string | null)[] = [];
    globalThis.fetch = (async (_, opts) => {
      const etag = new Headers(opts?.headers).get('if-none-match');
      validators.push(etag);
      return etag === current.etag ? new Response(null, { status: 304 }) : Response.json(current);
    }) as typeof fetch;
    await dom.mount(<Pins account="one" />);
    expect(validators).toEqual([null]);
    expect(dom.container.textContent).toBe('private');
  } finally {
    globalThis.fetch = previous;
    await dom.cleanup();
  }
});

for (const late of [true, false]) test('a reconnect replaces an in-flight pin list, older response arrives ' + (late ? 'last' : 'first'), async () => {
  const dom = createDom();
  const previous = globalThis.fetch;
  try {
    db.accounts.set('one', { id: 'one', network: 'signal' } as P.AccountView);
    db.conversations.set('chat', { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }] } as P.ConversationView);
    const old = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    const paths: string[] = [];
    globalThis.fetch = ((input) => {
      paths.push(String(input));
      return paths.length === 1 ? old.promise : current.promise;
    }) as typeof fetch;
    const reconnect = await openForReconnect(dom);
    expect(paths).toHaveLength(1);
    reconnect();
    await dom.flush();
    expect(paths).toHaveLength(2);
    const stale = { ...bundle, syncSeq: 10, about: { ...about, fetchedAt: Date.now() } };
    const fresh = { ...bundle, syncSeq: 11, etag: 'new', about: { ...about, fetchedAt: Date.now(), pinned: { ...about.pinned!, messages: [] } } };
    if (!late) {
      old.resolve(Response.json(stale));
      await dom.flush();
      expect(getProfileSync(cacheKey)).toBeUndefined();
      expect(dom.container.textContent).toBe('empty');
    }
    current.resolve(Response.json(fresh));
    await dom.flush();
    expect(getProfileSync(cacheKey)).toMatchObject(fresh);
    if (late) old.resolve(Response.json(stale));
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
    expect(getProfileSync(cacheKey)).toMatchObject(fresh);
    expect(paths).toHaveLength(2);
  } finally {
    globalThis.fetch = previous;
    await dom.cleanup();
  }
});

test('a profile cannot keep a pin into another topic after losing access there', async () => {
  const dom = createDom();
  try {
    db.accounts.set('one', { id: 'one', network: 'signal' } as P.AccountView);
    const chat = { id: 'chat', network: 'signal', vantages: [{ accountId: 'one' }] } as P.ConversationView;
    db.conversations.set('chat', chat);
    db.conversations.set('topic', { ...chat, id: 'topic' });
    const pin = { ...about.pinned!.messages[0]!, conversationId: 'topic' };
    await putProfileCached({ ...bundle, about: { ...about, fetchedAt: Date.now(), pinned: { ...about.pinned!, messages: [pin] } } }, { cacheKey });
    await dom.mount(<Pins account="one" />);
    expect(dom.container.textContent).toBe('private');
    db.conversations.delete('topic');
    stateMock().metaRev.value++;
    await dom.flush();
    expect(dom.container.textContent).toBe('empty');
  } finally {
    await dom.cleanup();
  }
});

test('a frozen archive retains its read-only pins without a live account', async () => {
  const dom = createDom();
  try {
    db.conversations.set('chat', { id: 'chat', network: 'signal', vantages: [] as P.VantageView[], frozen: { at: 1, accountId: null, reason: 'removed' } } as P.ConversationView);
    await putProfileCached({ ...bundle, about: { ...about, canConfigure: false, fetchedAt: Date.now(), pinned: { ...about.pinned!, canEdit: false } } });
    await dom.mount(<Pins />);
    expect(dom.container.textContent).toBe('private');
    expect(asked).toEqual([]);
  } finally {
    await dom.cleanup();
  }
});
