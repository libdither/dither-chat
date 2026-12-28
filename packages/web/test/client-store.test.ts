import { expect, test } from 'bun:test';
import { h } from 'preact';
import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { ClientProvider, useClient } from '../src/client/context.tsx';
import { createClientStore } from '../src/client/store.ts';
import { createTestClient } from './fixtures/client.ts';
import { createDom } from './fixtures/dom.ts';
import { defaultClient } from '../src/store.ts';
import { pageText, type KeptPage } from '../src/keptpages.ts';
import { noteDestination, readMessages } from '../src/client/history.ts';
import { absorbQuotes, showKept } from '../src/client/quotes.ts';
import * as state from '../src/state.ts';

test('clients own their data, collections, drafts, connection status and preferences', () => {
  const a = createClientStore();
  const b = createClientStore();
  const msg = { id: 'message' } as P.MessageView;
  a.setConversationLocal('room', { id: 'room' } as P.ConversationView);
  a.timelines.set('c:room', { key: 'c:room', loading: false, messages: [msg], hasMore: false });
  a.quoted.set(msg.id, msg);
  a.inbox.value.push(msg);
  a.setPrefs({ details: true });
  a.pref('collapsed').group = true;
  a.retention.value.sources.room = { edits: false };
  a.editDrafts.set(msg.id, 'rewrite');
  a.sentHere.add(msg.id);
  a.pending.value.push({ tempId: 'temp', conversationId: 'room', body: '', ts: 1 });
  a.hubSends.value.offset = 10;
  a.eventHooks.add(() => {});
  a.connected.value = true;
  a.linkPhase.value = 'offline';
  a.notificationMessage.value = msg.id;
  a.route.value = { view: 'settings' };
  expect(a.notificationMessage.value).toBeNull();
  expect(a.db.mail.access).not.toBe(b.db.mail.access);
  expect(b.db.conversations.size).toBe(0);
  expect(b.timelines.size).toBe(0);
  expect(b.quoted.size).toBe(0);
  expect(b.inbox.value).toEqual([]);
  expect(b.pref('details')).toBe(false);
  expect(b.pref('collapsed')).toEqual({});
  expect(b.retention.value.sources).toEqual({});
  expect(b.editDrafts.size).toBe(0);
  expect(b.sentHere.size).toBe(0);
  expect(b.pending.value).toEqual([]);
  expect(b.hubSends.value.offset).toBe(0);
  expect(b.eventHooks.size).toBe(0);
  expect(b.connected.value).toBe(false);
  expect(b.linkPhase.value).toBe('quiet');
  expect(b.route.value).toEqual({ view: 'inbox' });
});

test('withdrawing a quote remembers its position only in the current store until reset', () => {
  const a = createClientStore();
  const b = createClientStore();
  const m = { id: 'target' } as P.MessageView;
  a.quoted.apply(m.id, m, { seq: 10 });
  a.quoted.apply(m.id, undefined, { seq: 11 });
  expect(a.quoted.has(m.id)).toBe(false);
  expect(a.quoted.apply(m.id, m, { seq: 10 })).toBe(false);
  expect(b.quoted.known(m.id)).toBe(false);
  a.reset();
  expect(a.quoted.known(m.id)).toBe(false);
  expect(a.quoted.apply(m.id, m, { seq: 1 })).toBe(true);
});

test('bound mutations update only their own indexes, mail, rules and redraw counters', () => {
  const a = createClientStore();
  const b = createClientStore();
  const before = defaultClient.versions.dataVersion();
  const { absorbIdentities, absorbMailThreads, markMailThreadReadLocal, putMailOutbox, recordReactionUsage } = a;
  absorbIdentities([{ id: 'peer', nativeId: 'native', network: 'matrix' } as P.IdentityView]);
  absorbMailThreads([{ id: 'thread', unread: 2 } as P.MailThreadView]);
  expect(markMailThreadReadLocal('thread')).toBe(true);
  putMailOutbox({ id: 'mail' } as P.MailOutboxView);
  recordReactionUsage('matrix', 'star');
  a.noteRulesFromHub();
  a.versions.flush();
  expect(a.db.identityByNative.size).toBe(1);
  expect(a.db.mail.threads.get('thread')?.unread).toBe(0);
  expect(a.db.mail.outbox.size).toBe(1);
  expect(a.versions.mailRev.value).toBe(1);
  expect(a.versions.reactionUsageRev.value).toBe(1);
  expect(a.versions.dataVersion()).toBeGreaterThan(0);
  expect(a.rulesGeneration()).toBe(1);
  expect(b.db.identityByNative.size).toBe(0);
  expect(b.db.mail.threads.size).toBe(0);
  expect(b.db.mail.outbox.size).toBe(0);
  expect(b.db.reactionUsage).toEqual([]);
  expect(b.versions.mailRev.value).toBe(0);
  expect(b.versions.reactionUsageRev.value).toBe(0);
  expect(b.versions.dataVersion()).toBe(0);
  expect(b.rulesGeneration()).toBe(0);
  expect(defaultClient.versions.dataVersion()).toBe(before);
});

test('preferences persist per device and only notify readers of the changed setting', () => {
  const a = createTestClient();
  const b = createTestClient();
  const seen: boolean[] = [];
  const stop = effect(() => { seen.push(a.pref('details')); });
  try {
    a.setPrefs({ theme: 'system' });
    a.setPrefs({ details: true });
    expect(seen).toEqual([false, true]);
    expect(createClientStore({ storage: a.storage }).pref('theme')).toBe('system');
    expect(b.storage.length).toBe(0);
    expect(b.pref('details')).toBe(false);
  } finally {
    stop();
  }
});

test('fixture responses and request logs are local, and reset keeps existing references usable', async () => {
  const client = createTestClient({ prefs: { details: true }, route: { view: 'settings' } });
  const other = createTestClient();
  client.answers.set('/one', (init) => init?.body);
  expect(await client.api('/one', { body: 'ok' })).toBe('ok');
  expect(other.asked).toEqual([]);
  await expect(other.api('/one')).rejects.toThrow(TypeError);
  const { db, route, timelines, versions } = client;
  client.setPrefs({ details: false });
  client.setFoldersLocal([{ id: 'box' } as P.FolderView]);
  client.noteRulesFromHub();
  client.eventHooks.add(() => {});
  route.value = { view: 'inbox' };
  timelines.set('c:test', { key: 'c:test', messages: [], loading: true, hasMore: false });
  client.reset();
  expect(client.asked).toEqual([]);
  expect(client.storage.length).toBe(0);
  expect(client.answers.size).toBe(0);
  expect(client.eventHooks.size).toBe(0);
  expect(client.rulesGeneration()).toBe(0);
  expect(client.pref('details')).toBe(true);
  expect(route.peek()).toEqual({ view: 'settings' });
  expect(db.folders).toEqual([]);
  expect(timelines.size).toBe(0);
  expect(versions.dataVersion()).toBe(0);
  expect(versions.spacesRev.value).toBe(0);
});

test('the compatibility facade shares the browser store and revision signals', () => {
  expect(state.defaultClient).toBe(defaultClient);
  for (const key of ['db', 'timelines', 'quoted', 'eventHooks', 'inbox', 'connected', 'route', 'pref', 'setPrefs', 'absorbIdentities', 'recordReactionUsage'] as const)
    expect(state[key]).toBe(defaultClient[key]);
  expect(state.rev).toBe(defaultClient.versions.rev);
  expect(state.changed).toBe(defaultClient.versions.changed);
});

test('useClient follows the nearest provider and falls back to the browser store', async () => {
  const dom = createDom();
  const a = createTestClient({ route: { view: 'settings' } });
  const b = createTestClient({ route: { view: 'directory' } });
  function Page() {
    const client = useClient();
    return h('span', null, client === defaultClient ? 'default' : client.route.value.view);
  }
  try {
    await dom.mount(h('main', null, h(Page, null),
      h(ClientProvider, { client: a }, h(Page, null), h(ClientProvider, { client: b }, h(Page, null)))));
    expect(dom.container.textContent).toBe('defaultsettingsdirectory');
    a.route.value = { view: 'accounts' };
    await dom.flush();
    expect(dom.container.textContent).toBe('defaultaccountsdirectory');
  } finally {
    await dom.cleanup();
  }
});

test('a notice losing sight of an original preserves ordinary replies, other observers and newer data', () => {
  const { quoted } = defaultClient;
  const m = { id: 'moved', body: 'Old', seenVia: ['one', 'two'] } as P.MessageView;
  const page = { messages: [], identities: [], hasMore: false };
  const hide = (seq: number) => absorbQuotes([{ ...page, seq, hiddenNoticeQuotes: { [m.id]: ['one'] } }]);
  try {
    quoted.apply(m.id, m, { seq: 1 });
    hide(4);
    expect(quoted.get(m.id)).toMatchObject({ body: 'Old', systemObservers: ['two'] });
    // An intermediate update from another page still refreshes the shared reply.
    absorbQuotes([{ ...page, seq: 3, quoted: [{ ...m, body: 'Edited' }] }]);
    expect(quoted.get(m.id)).toMatchObject({ body: 'Edited', systemObservers: ['two'] });
    quoted.live(m.id, m, { seq: 5 });
    hide(4);
    expect(quoted.get(m.id)).toEqual(m);
    absorbQuotes([{ ...page, seq: 6, removedQuotes: [m.id] }]);
    hide(7);
    expect(quoted.get(m.id)).toBeUndefined();
    expect(quoted.known(m.id)).toBe(true);
  } finally {
    quoted.delete(m.id);
  }
});

test('a late saved page cannot restore a denied notice observer, even after the provisional copy is withdrawn', () => {
  const { quoted } = defaultClient;
  const m = { id: 'late', seenVia: ['one', 'two'] } as P.MessageView;
  const hide = (seq: number) => absorbQuotes([{ messages: [], identities: [], hasMore: false, seq, hiddenNoticeQuotes: { [m.id]: ['one'] } }]);
  const saved = { key: 'c:old', messages: [], identities: [], quoted: [m], sync: { v: 1, epoch: 'e', seq: 3 } };
  try {
    hide(4);
    expect(quoted.noticeTarget(m.id, () => m)?.systemObservers).toEqual(['two']);
    const withdraw = showKept(saved);
    expect(quoted.get(m.id)?.systemObservers).toEqual(['two']);
    hide(5);
    withdraw();
    expect(quoted.get(m.id)).toBeUndefined();
    const again = showKept(saved);
    expect(quoted.get(m.id)?.systemObservers).toEqual(['two']);
    again();
    const fresh = showKept({ ...saved, sync: { ...saved.sync, seq: 6 } });
    expect(quoted.get(m.id)).toEqual(m);
    fresh();
    expect(quoted.noticeTarget(m.id, () => m)?.systemObservers).toEqual(['two']);
    const previous = showKept(saved);
    expect(quoted.get(m.id)?.systemObservers).toEqual(['two']);
    previous();
    const latest = showKept({ ...saved, sync: { ...saved.sync, seq: 6 } });
    hide(7);
    latest();
    expect(quoted.get(m.id)).toBeUndefined();
  } finally {
    quoted.delete(m.id);
  }
});

for (const source of ['page', 'sync', 'saved', 'live']) test('an older saved quote cannot revive an inline deleted pin target from ' + source, async () => {
  const { quoted } = defaultClient;
  const original: P.MessageView = {
    id: 'inline', nativeId: 'inline', conversationId: 'chat', network: 'signal', kind: 'text', body: 'Original',
    ts: 1, authorId: null, seenVia: ['one'], deleted: false, editedTs: null, replyToId: null, threadId: null,
    mentionsSelf: false, triage: null, reactions: [], attachments: [], embeds: [],
  };
  const pin: P.MessageView = { ...original, id: 'pin', ts: 2, kind: 'system',
    system: [{ account: 'one', event: { v: 1, items: [{ kind: 'pin', event: 'pinned', message: original.id }] } }],
  };
  const deleted = { ...original, deleted: true };
  const sync = { v: 1, epoch: 'e', seq: 12 };
  const page = { key: 'c:chat', messages: [deleted, pin], identities: [], hasMore: false, seq: sync.seq };
  try {
    if (source === 'sync') {
      absorbQuotes([{ sync, boot: 'test', events: [], identities: [], quoted: [], timelines: [{ ...page, replace: true }] }]);
    } else if (source === 'saved') {
      const confirm = showKept({ ...page, sync, quoted: [] });
      confirm(page.messages);
    } else if (source === 'live') {
      const request = Promise.withResolvers<P.MessagePage>();
      const reading = readMessages(request.promise);
      const other = { ...pin, id: 'other' };
      noteDestination(deleted, sync);
      noteDestination({ ...other, deleted: true }, sync);
      request.resolve({ ...page, seq: 11, messages: [original, pin, other] });
      const read = await reading;
      absorbQuotes([read.page], { read });
      // A restart can receive an empty delta for the position we saved.
      const text = pageText(page.key, { messages: read.page.messages, sync }, new Map(), quoted);
      quoted.delete(original.id);
      const kept: KeptPage = JSON.parse(text);
      showKept(kept)(kept.messages);
      expect(kept.messages.find(m => m.id === other.id)?.deleted).toBe(true);
    } else absorbQuotes([page]);
    const release = showKept({ key: 'p:person', messages: [pin], identities: [], quoted: [original], sync: { ...sync, seq: 10 } });
    expect(quoted.noticeTarget(original.id, () => deleted)?.deleted).toBe(true);
    expect(quoted.sequence(original.id)).toBe(12);
    release();
    quoted.live(original.id, undefined, { seq: 13 });
    absorbQuotes([page]);
    expect(quoted.noticeTarget(original.id, () => original)).toBeUndefined();
  } finally {
    quoted.delete(original.id);
  }
});

test('a quiet removal notifies readers using an original on the page', () => {
  const { quoted } = defaultClient;
  const m = { id: 'on-page', seenVia: ['one'] } as P.MessageView;
  let visible: P.MessageView | undefined;
  const stop = effect(() => { visible = quoted.noticeTarget(m.id, () => m); });
  try {
    expect(visible).toBe(m);
    absorbQuotes([{ messages: [], identities: [], hasMore: false, seq: 5, removedQuotes: [m.id] }], { quiet: true });
    expect(visible).toBeUndefined();
  } finally {
    stop();
    quoted.delete(m.id);
  }
});
