import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, db, navigated, resetStateMock, stateMock } from './fixtures/state.ts';

const openDirect = mock(async () => ({ conversation: null }));
mock.module('../src/state.ts', () => ({ ...stateMock(), openDirect }));
mock.module('../src/phone.ts', phoneMock);
const { eventHooks, pref } = stateMock();
const { logoutHooks } = await import('../src/login.ts');
const { recentReads } = await import('../src/recentReads.ts');
const { useTimer, noteTimer } = await import('../src/ui/Disappearing.tsx');
const { StickerPicker, GifPicker, installPack } = await import('../src/ui/ComposerMediaParts.tsx');
const { historyOf, openHistory } = await import('../src/messageHistory.ts');
const { MessageHistoryLayer } = await import('../src/ui/MessageHistory.tsx');
const { IndexingSettings } = await import('../src/ui/Indexing.tsx');
const { openChat } = await import('../src/ui/NewMessage.tsx');

let dom: DomEnv;
const emit = (ev: P.ClientEvent) => { for (const hook of eventHooks) hook(ev); };
const clear = () => { for (const hook of logoutHooks) hook(); };
beforeEach(() => {
  dom = createDom();
  phoneMock().phone.value = true;
  resetStateMock();
  openDirect.mockClear();
});
afterEach(async () => {
  clear();
  await dom.cleanup();
});

test('one kept and one fresh timer read per account, even with two consumers and out-of-order answers', async () => {
  const conv = { id: 'room', network: 'signal' } as P.ConversationView;
  const about = (accountId: string, value: number) => ({
    target: { kind: 'conversation', id: conv.id }, accountId, fetchedAt: value, fields: { disappearing: { value } },
  }) as P.AboutView;
  function Timer({ account }: { account: string }) {
    return <span>{useTimer(conv, account)?.value}</span>;
  }
  const path = '/api/conversations/room/about?account=';
  const kept = Promise.withResolvers<P.AboutView>();
  answers.set(path + 'a&kept=1', () => kept.promise);
  answers.set(path + 'a', () => about('a', 60));
  answers.set(path + 'b&kept=1', () => about('a', 120));
  answers.set(path + 'b', () => about('b', 30));
  await dom.mount(<><Timer account="a" /><Timer account="a" /><Timer account="b" /></>);
  expect(asked).toEqual([path + 'a&kept=1', path + 'a', path + 'b&kept=1', path + 'b']);
  expect(dom.container.textContent).toBe('606030');
  kept.resolve(about('a', 20));
  noteTimer(about('b', 10));
  await dom.flush();
  expect(dom.container.textContent).toBe('606030');
});

test('a short-lived read shares the promise, retires failures and evicts old entries', async () => {
  const cache = recentReads<string, number>(1);
  const first = Promise.withResolvers<number>();
  const load = mock(() => first.promise);
  const pending = cache.read('a', load);
  expect(cache.read('a', load)).toBe(pending);
  expect(load).toHaveBeenCalledTimes(1);
  first.reject(new Error('offline'));
  await expect(pending).rejects.toThrow('offline');
  expect(await cache.read('a', async () => 2)).toBe(2);
  await cache.read('b', async () => 3);
  expect(await cache.read('a', async () => 4)).toBe(4);
  clear();
  expect(await cache.read('a', async () => 5)).toBe(5);
  const expired = recentReads<string, number>(1, 0);
  await expired.read('key', async () => 1);
  expect(await expired.read('key', async () => 2)).toBe(2);
});

test('reopening pickers reuses metadata until installation, deletion or a change of sender', async () => {
  const path = '/api/conversations/room/stickers?account=';
  const gif = '/api/gifs/yours';
  answers.set(path + 'a', () => ({ packs: [], accountId: 'a' }));
  answers.set(path + 'b', () => ({ packs: [], accountId: 'b' }));
  answers.set('/api/accounts/a/stickers', () => ({ pack: { id: 'new' } }));
  answers.set(gif, () => ({ gifs: [{ messageId: 'm', src: '/demo', mime: 'image/gif' }], next: null }));
  const show = async (accountId: string) => {
    const props = { accountId, conversationId: 'room', inline: true, onPick: () => {}, onClose: () => {} };
    await dom.mount(<><StickerPicker {...props} draw={() => null} /><GifPicker {...props} /></>);
    expect(dom.container.querySelectorAll('.gif-choice')).toHaveLength(1);
    await dom.mount(null);
  };
  for (let i = 0; i < 3; i++) await show('a');
  expect(asked.filter((p) => p === gif)).toHaveLength(1);
  expect(asked.filter((p) => p === path + 'a')).toHaveLength(1);
  await installPack('a', 'pack');
  emit({ t: 'message.deleted', id: 'm', conversationId: 'room' });
  await show('a');
  await show('b');
  expect(asked.filter((p) => p === path + 'a')).toHaveLength(2);
  expect(asked.filter((p) => p === path + 'b')).toHaveLength(1);
  expect(asked.filter((p) => p === gif)).toHaveLength(3);
});

const edited = {
  id: 'edited', authorId: 'peer', conversationId: 'room', network: 'signal', ts: 1, editedTs: 4, edits: 3,
  prevBody: 'Meet at three', body: 'Meet at four', reactions: [],
} as unknown as P.MessageView;
const historyPath = '/api/messages/edited/history';
const fullHistory: P.MessageHistoryView = {
  versions: ['one', 'two', 'three', 'four'].map((word, i) => ({ body: 'Meet at ' + word, at: i + 1 })),
  events: [], reactions: [], receipts: [], identities: [],
};
const changes = (tag: 'ins' | 'del') => [...dom.document.querySelectorAll('.mh-text ' + tag)].map((node) => node.textContent);

test('opening edits shows known changes immediately, then replaces them with the complete history', async () => {
  const read = Promise.withResolvers<P.MessageHistoryView>();
  answers.set(historyPath, () => read.promise);
  await dom.mount(<MessageHistoryLayer />);
  openHistory({ ...edited, prevBodies: ['Meet at two', 'Meet at three'] }, 'edits');
  await dom.flush();
  expect(changes('del')).toEqual(['two', 'three']);
  expect(changes('ins')).toEqual(['three', 'four']);
  expect(dom.document.querySelectorAll('.mh-row time')).toHaveLength(1);
  expect(dom.document.querySelector('.mh-list [role=status]')).toBeTruthy();
  read.resolve(fullHistory);
  await dom.flush();
  expect(changes('ins')).toEqual(['two', 'three', 'four']);
  expect(dom.document.querySelectorAll('.mh-row time')).toHaveLength(4);
  expect(dom.document.querySelector('.mh-list [role=status]')).toBeNull();
  expect(asked).toEqual([historyPath]);
});

test('a failed history read keeps the last change and a late retry cannot replace a newer edit', async () => {
  const read = Promise.withResolvers<P.MessageHistoryView>();
  const retry = Promise.withResolvers<P.MessageHistoryView>();
  const latest = Promise.withResolvers<P.MessageHistoryView>();
  answers.set(historyPath, () => read.promise);
  await dom.mount(<MessageHistoryLayer />);
  openHistory(edited, 'edits');
  await dom.flush();
  read.reject(new Error('offline'));
  await dom.flush();
  expect(changes('ins')).toEqual(['four']);
  answers.set(historyPath, () => retry.promise);
  dom.document.querySelector<HTMLButtonElement>('.mh-list [role=alert] button')!.click();
  await dom.flush();
  expect(asked).toEqual([historyPath, historyPath]);
  answers.set(historyPath, () => latest.promise);
  emit({ t: 'message', message: { ...edited, prevBody: edited.body, body: 'Meet at five', editedTs: 5, edits: 4 }, identities: [], live: true });
  await dom.flush();
  retry.resolve(fullHistory);
  await dom.flush();
  expect(changes('ins')).toEqual(['five']);
  emit({ t: 'message.deleted', id: edited.id, conversationId: 'room' });
  await dom.flush();
  latest.resolve(fullHistory);
  await dom.flush();
  expect(dom.document.querySelector('.mh-list')).toBeNull();
  expect(asked).toEqual([historyPath, historyPath, historyPath]);
});

test('message history follows edits, closes on deletion and never reuses disappearing history', async () => {
  const m = { id: 'm', conversationId: 'room', network: 'signal', ts: 1, body: 'first', reactions: [] } as unknown as P.MessageView;
  const path = '/api/messages/m/history';
  answers.set(path, () => ({ versions: [{ body: 'first', at: 1 }], events: [], reactions: [], receipts: [], identities: [] }));
  await dom.mount(<MessageHistoryLayer />);
  const show = async (message: P.MessageView) => {
    historyOf.value = null;
    await dom.flush();
    openHistory(message);
    await dom.flush();
  };
  for (let i = 0; i < 3; i++) await show(m);
  expect(asked.filter((p) => p === path)).toHaveLength(1);
  emit({ t: 'message', message: { ...m, body: 'next', editedTs: 2 }, identities: [], live: true });
  await dom.flush();
  expect(asked.filter((p) => p === path)).toHaveLength(2);
  emit({ t: 'message.deleted', id: 'm', conversationId: 'room' });
  expect(historyOf.peek()).toBeNull();
  const temporary = { ...m, disappears: 30 };
  await show(temporary);
  await show(temporary);
  expect(asked.filter((p) => p === path)).toHaveLength(4);
});

test('Indexing keeps its navigation target but waits for visibility and refreshes on reentry', async () => {
  let notify!: (visible: boolean) => void;
  globalThis.IntersectionObserver = class {
    constructor(cb: (es: { isIntersecting: boolean }[]) => void) {
      notify = (isIntersecting) => cb([{ isIntersecting }]);
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  answers.set('/api/jobs', () => ({ jobs: [] }));
  await dom.mount(<IndexingSettings />);
  expect(dom.container.querySelector('#set-indexing')).toBeTruthy();
  expect(asked).not.toContain('/api/jobs');
  notify(true);
  await dom.flush();
  expect(asked).toEqual(['/api/jobs']);
  notify(false);
  await dom.flush();
  notify(true);
  await dom.flush();
  expect(asked).toEqual(['/api/jobs', '/api/jobs']);
});

test('New Message reuses one accessible DM, keeps Send As and asks the hub for ambiguous or unknown targets', async () => {
  const account = { id: 'mine', network: 'matrix', selfIdentityId: 'self', status: 'online', capabilities: ['openDirect'] } as P.AccountView;
  db.accounts.set(account.id, account);
  const peer = '@peer:example.org';
  db.identities.set('peer', { id: 'peer', network: 'matrix', nativeId: peer } as P.IdentityView);
  db.identityByNative.set('matrix:' + peer, 'peer');
  const dm = { id: 'one', shape: 'direct', network: 'matrix', participantIds: ['peer'], vantages: [{ accountId: 'mine' }, { accountId: 'other' }] } as P.ConversationView;
  db.conversations.set(dm.id, dm);
  const start = () => openChat('mine', 'matrix', peer, () => {});
  await start();
  expect(openDirect).not.toHaveBeenCalled();
  expect(navigated).toEqual([{ view: 'inbox', conv: dm.id }]);
  expect(pref('sendAs')[dm.id]).toBe('mine');
  db.conversations.set('two', { ...dm, id: 'two' });
  await expect(start()).rejects.toThrow();
  db.conversations.delete('two');
  db.conversations.set(dm.id, { ...dm, vantages: [dm.vantages[1]] });
  await expect(start()).rejects.toThrow();
  db.conversations.set(dm.id, { ...dm, frozen: {} as P.FrozenPlaceView });
  await expect(start()).rejects.toThrow();
  expect(openDirect).toHaveBeenCalledTimes(3);
  expect(navigated).toHaveLength(1);
});
