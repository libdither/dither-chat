/**
 * DOM rendering tests for src/ui/Timeline.tsx.
 * Covers empty state, message rendering, author grouping rules, reply quotes + onReply callback,
 * edited markers, day/unread separators, start-of-history banner, and detached jump-to-latest UI.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type * as P from '@dither-chat/protocol';
import { MAX_SYNC_TIMELINES } from '@dither-chat/protocol';
import { pushCopies } from '../src/syncmodel.ts';
import { dismissToastsWhere, toast, toasts } from '../src/toasts.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { connected, db, deletingIds, glances, loadedTimelines, notificationMessage, notificationTapSeq, pending, resetStateMock, savingEdits, selfIds, stateMock, timelines, toasted } from './fixtures/state.ts';

const marked: string[] = [];
const jumpedTo: [string, string][] = [];
let contextRequest: Promise<void> | undefined;
mock.module('../src/state.ts', () => ({
  ...stateMock(),
  markRead: (id: string) => marked.push(id),
  jumpTo: async (convId: string, msgId: string) => {
    jumpedTo.push([convId, msgId]);
    await contextRequest;
  },
}));
mock.module('../src/phone.ts', phoneMock);

const { changed, flush, timelineChanged } = await import('../src/versions.ts');
const { tapContext } = await import('../src/arrived.ts');
const { db: storeDb } = await import('../src/store.ts');
const { unreadOnOpen } = await import('../src/ui/timeline/window.tsx');
const { ElsewhereRows } = await import('../src/ui/Elsewhere.tsx');
const { Composer, Timeline } = await import('../src/ui/Timeline.tsx');
const { useSendExtras } = await import('../src/ui/SendExtras.tsx');

let dom: DomEnv;

function seedTimelineWorld() {
  db.accounts.set('acc_1', {
    id: 'acc_1',
    network: 'discord',
    label: 'Work',
    status: 'online',
    selfIdentityId: 'idn_self',
    capabilities: ['edit', 'redact'],
  } as unknown as P.AccountView);
  selfIds.add('idn_self');
  db.identities.set('idn_self', { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: 'u_self', displayName: 'Me', handle: 'me', avatar: null, personId: null } as unknown as P.IdentityView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: null } as unknown as P.IdentityView);
  db.identities.set('idn_bob', { id: 'idn_bob', accountId: 'acc_1', network: 'discord', nativeId: 'u_bob', displayName: 'Bob Chen', handle: 'bob', avatar: null, personId: null } as unknown as P.IdentityView);
  db.conversations.set('cnv_1', {
    id: 'cnv_1',
    network: 'discord',
    nativeId: 'ch_1',
    shape: 'channel',
    variant: 'text',
    name: 'general',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: [],
    participantIds: [],
    peerPersonId: null,
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
  } as unknown as P.ConversationView);
  changed('meta');
  flush();
}

function makeMsg(id: string, authorId: string, body: string, ts: number, extra: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id,
    conversationId: 'cnv_1',
    network: 'discord',
    nativeId: id,
    authorId,
    ts,
    body,
    kind: 'text',
    replyToId: null,
    editedTs: null,
    deleted: false,
    mentionsSelf: false,
    reactions: [],
    attachments: [],
    embeds: [],
    threadId: null,
    seenVia: ['acc_1'],
    triage: null,
    ...extra,
  };
}

beforeEach(() => {
  dom = createDom();
  marked.length = 0;
  jumpedTo.length = 0;
  resetStateMock();
  seedTimelineWorld();
});

afterEach(async () => {
  resetStateMock();
  storeDb.mail.threads.clear();
  storeDb.mail.chats.clear();
  storeDb.conversations.delete('cnv_2');
  storeDb.conversations.delete('cnv_1');
  changed('meta');
  flush();
  await dom.cleanup();
});

test('Timeline renders empty state and requests loadTimeline on mount', async () => {
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [], hasMore: false, loading: false });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

  expect(loadedTimelines).toEqual(['c:cnv_1']);
  expect(dom.container.textContent).toContain('No messages yet');
});

test('a phone shares the inline warning with New and keeps the tapped row when an earlier reply arrives', async () => {
  const { phone } = phoneMock();
  phone.value = true;
  try {
    const cached = makeMsg('cached', 'idn_alice', 'Saved here', 1000);
    const first = makeMsg('pushed', 'idn_bob', 'From the push', 3000);
    const second = makeMsg('second', 'idn_bob', 'Another push', 4000);
    pushCopies.add(first);
    pushCopies.add(second);
    const c = db.conversations.get('cnv_1')!;
    storeDb.conversations.set(c.id, { ...c, vantages: [{ ...c.vantages[0], unread: 3, lastReadTs: cached.ts }] });
    const draw = async (messages: P.MessageView[], loading: boolean) => {
      timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: false, loading });
      await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    };
    await draw([cached, first, second], true);
    const row = dom.container.querySelector('#m-pushed');
    const divider = dom.container.querySelector('#m-cached + .arrived-sep');
    expect(divider?.nextElementSibling).toBe(row);
    expect(row?.textContent).toContain(first.body);
    const { linkPhase } = stateMock();
    for (const phase of ['quiet', 'connecting', 'slow', 'offline', 'quiet'] as const) {
      linkPhase.value = phase;
      await dom.flush();
      expect(dom.container.querySelectorAll('.arrived-sep, .new-sep')).toHaveLength(1);
      expect(divider?.textContent).toBe(phase === 'offline' ? 'Offline · Earlier messages may be missing' : 'Earlier messages may be missing');
      expect(dom.container.querySelector('#m-pushed')).toBe(row);
    }
    await draw([cached, makeMsg('missed', 'idn_alice', 'Came earlier', 2000), { ...first }, { ...second }], false);
    expect(dom.container.querySelector('.arrived-sep')).toBeNull();
    expect(dom.container.querySelector('.new-sep')).toBe(divider);
    expect(divider?.nextElementSibling?.id).toBe('m-missed');
    expect(dom.container.querySelector('#m-missed + .msg')).toBe(row);
  } finally {
    phone.value = false;
  }
});

test('a phone keeps an earlier unread boundary and removes just the gap when the push was complete', async () => {
  const { phone } = phoneMock();
  phone.value = true;
  try {
    const cached = makeMsg('cached', 'idn_alice', 'Unread', 1000);
    const m = makeMsg('pushed', 'idn_bob', 'From the push', 2000);
    pushCopies.add(m);
    const c = db.conversations.get('cnv_1')!;
    storeDb.conversations.set(c.id, { ...c, vantages: [{ ...c.vantages[0], unread: 2, lastReadTs: 0 }] });
    const draw = async (last: P.MessageView) => {
      timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [cached, last], hasMore: false, loading: last === m });
      await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    };
    await draw(m);
    const row = dom.container.querySelector('#m-pushed');
    expect(dom.container.querySelector('.new-sep + #m-cached + .arrived-sep + .msg')).toBe(row);
    await draw({ ...m });
    expect(dom.container.querySelector('.new-sep + #m-cached + .msg')).toBe(row);
    expect(dom.container.querySelector('.arrived-sep')).toBeNull();
  } finally {
    phone.value = false;
  }
});

test('elsewhere rows across DM gaps share a single preview request for distinct uncached rooms', async () => {
  connected.value = true;
  timelines.set('c:held', { key: 'c:held', messages: [], hasMore: false, loading: false });
  const person = { id: 'peer', name: 'Peer' } as P.PersonView;
  const row = (place: string, ts: number, placeKind: P.ElsewhereView['placeKind'] = 'conversation'): P.ElsewhereView => ({
    place, placeKind, title: place, others: [], messageId: place + ts, ts, unread: false, awaits: false,
  });
  await dom.mount(<>
    <ElsewhereRows person={person} items={[row('one', 1), row('held', 2), row('posts', 3, 'feed'), row('vc_room', 3.5, 'voice')]} />
    <ElsewhereRows person={person} items={[row('two', 4), row('one', 5), row('mth_a', 6, 'mail-thread')]} />
  </>);
  expect(glances).toEqual([['c:one', 'c:two']]);
  expect(loadedTimelines).toEqual(['c:mth_a']);
});

test('Timeline hides cached voice elsewhere stretches when passive voice logging is off', async () => {
  const { retention } = await import('../src/store.ts');
  const prev = retention.value;
  db.persons.set('per_alice', { id: 'per_alice', name: 'Alice Rivera', isSelf: false } as P.PersonView);
  try {
    const now = Date.now();
    const MIN = 60_000;
    timelines.set('p:per_alice', {
      key: 'p:per_alice',
      messages: [makeMsg('m1', 'idn_alice', 'hi', now - 120 * MIN), makeMsg('m2', 'idn_self', 'yo', now - 10 * MIN)],
      elsewhere: [
        {
          place: 'cnv_hangout',
          placeKind: 'voice',
          title: '#hangout',
          space: 'Guild',
          network: 'discord',
          why: 'voice',
          others: ['You'],
          messageId: 'vc:cnv_hangout:1',
          ts: now - 30 * MIN,
          voiceFrom: now - 90 * MIN,
          voiceTo: now - 30 * MIN,
          unread: false,
          awaits: false,
          relevance: 0.65,
          tier: 'relevant',
        },
      ],
      hasMore: false,
      loading: false,
    });
    retention.value = { ...prev, adversarial: false, voice: false };
    await dom.mount(<Timeline tkey="p:per_alice" convIds={['cnv_1']} onReply={() => {}} />);
    expect(dom.container.textContent).not.toContain('hangout');

    retention.value = { ...prev, adversarial: true, voice: true };
    await dom.flush();
    expect(dom.container.textContent).toContain('hangout');
    expect(dom.container.textContent).toContain('1 h');

    retention.value = { ...prev, adversarial: true, voice: false };
    await dom.flush();
    expect(dom.container.textContent).not.toContain('hangout');
  } finally {
    retention.value = prev;
  }
});

test('a long DM splits room previews at the sync limit without dropping the last room', async () => {
  connected.value = true;
  const person = { id: 'peer', name: 'Peer' } as P.PersonView;
  const rows = Array.from({ length: MAX_SYNC_TIMELINES + 1 }, (_, i): P.ElsewhereView => ({
    place: 'room' + i, placeKind: 'conversation', title: 'Group', others: [], messageId: 'entry' + i,
    ts: i + 1, unread: false, awaits: false,
  }));
  await dom.mount(<>{rows.map((r) => <ElsewhereRows key={r.place} person={person} items={[r]} />)}</>);
  expect(glances.map((keys) => keys.length)).toEqual([MAX_SYNC_TIMELINES, 1]);
  expect(glances.flat()).toEqual(rows.map((r) => 'c:' + r.place));
});

test('only the tapped message has an inline bell, even beside other alerts and earlier votes', async () => {
  const messages = (['push', 'quiet', 'push'] as const).map((decision, i) =>
    makeMsg('msg_' + i, 'idn_alice', 'Message ' + i, Date.now() + i, {
      triage: { decision, score: 0.5, reasons: [], decidedBy: 'model', feedback: null, ...(i === 2 ? { rating: 'up' } : {}) },
    }),
  );
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: false, loading: false });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  const inline = () => [...dom.container.querySelectorAll('.msg-main > .msg-bell')].map((b) => b.closest('.msg')?.id);
  expect(inline()).toEqual([]);
  const row = dom.container.querySelector<HTMLElement>('#m-msg_1')!;
  row.focus();
  await dom.flush();
  expect(row.querySelector('.msg-actions .msg-bell')).not.toBeNull();
  notificationMessage.value = 'msg_1';
  await dom.flush();
  expect(inline()).toEqual(['m-msg_1']);
  expect(row.querySelector('.msg-actions .msg-bell')).toBeNull();
  notificationMessage.value = 'msg_0';
  await dom.flush();
  expect(inline()).toEqual(['m-msg_0']);
  notificationMessage.value = null;
  await dom.flush();
  expect(inline()).toEqual([]);
});

test('MessageBell renders bottom-right corner badges, zero tooltips, and opens anchored on current feedback', async () => {
  const { MessageBell } = await import('../src/ui/MessageBell.tsx');
  // Preload lazy kit chunk so Picker is active immediately without timing sleeps.
  await import('../src/ui/kit/index.ts');

  const pushMsg = makeMsg('msg_p', 'idn_alice', 'Urgent ping', Date.now(), {
    triage: { decision: 'push', answer: 'could_wait', marks: { alert: false }, score: 0.9, reasons: [], decidedBy: 'model', feedback: null },
  });
  await dom.mount(<MessageBell m={pushMsg} tier="push" />);
  await dom.flush();
  const pushWrap = dom.container.querySelector<HTMLElement>('.msg-bell')!;
  expect(pushWrap.dataset.feedback).toBe('no-sound');
  expect(pushWrap.hasAttribute('data-tip')).toBe(false);
  expect(pushWrap.hasAttribute('data-tip-sub')).toBe(false);
  expect(pushWrap.querySelector('.msg-bell-badge')).not.toBeNull();
  const pushTrigger = pushWrap.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  pushTrigger.click();
  await dom.flush();
  const pushOpts = [...document.body.querySelectorAll<HTMLElement>('.kit-icon-pop [role="option"]')];
  expect(pushOpts.map((el) => [el.getAttribute('aria-label'), el.getAttribute('aria-selected')])).toEqual([
    ['Good decision', 'false'],
    ['Clear No sound', 'true'],
    ['Quieter', 'false'],
  ]);
  // Close by clicking outside shade.
  document.body.querySelector<HTMLElement>('.kit-shade')?.click();
  await dom.flush();

  const quietMsg = makeMsg('msg_q', 'idn_alice', 'Silent update', Date.now() + 1, {
    triage: { decision: 'quiet', answer: 'sooner', marks: { alert: true }, score: 0.6, reasons: [], decidedBy: 'model', feedback: null },
  });
  await dom.mount(<MessageBell m={quietMsg} tier="quiet" />);
  await dom.flush();
  const quietWrap = dom.container.querySelector<HTMLElement>('.msg-bell')!;
  expect(quietWrap.dataset.feedback).toBe('sound');
  expect(quietWrap.querySelector('.msg-bell-badge')).not.toBeNull();
  quietWrap.querySelector<HTMLButtonElement>('[role="combobox"]')!.click();
  await dom.flush();
  const quietOpts = [...document.body.querySelectorAll<HTMLElement>('.kit-icon-pop [role="option"]')];
  expect(quietOpts.map((el) => [el.getAttribute('aria-label'), el.getAttribute('aria-selected')])).toEqual([
    ['Clear Sound', 'true'],
    ['Louder', 'false'],
    ['Good decision', 'false'],
    ['Quieter', 'false'],
  ]);
  document.body.querySelector<HTMLElement>('.kit-shade')?.click();
  await dom.flush();

  // Inside a message hover toolbar, the compact bell picker attaches flush to the toolbar with a seam bridge.
  await dom.mount(
    <div class="msg-actions" role="toolbar">
      <button type="button" class="icon-btn small">More</button>
      <MessageBell m={quietMsg} tier="quiet" compact />
    </div>,
  );
  await dom.flush();
  const bar = dom.container.querySelector<HTMLElement>('.msg-actions')!;
  const bellBtn = bar.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  bar.getBoundingClientRect = () => ({ left: 100, top: 200, right: 200, bottom: 234, width: 100, height: 34, x: 100, y: 200, toJSON: () => ({}) });
  bellBtn.getBoundingClientRect = () => ({ left: 169, top: 203, right: 197, bottom: 231, width: 28, height: 28, x: 169, y: 203, toJSON: () => ({}) });
  bellBtn.click();
  await dom.flush();
  expect(document.body.querySelector('.kit-icon-pop.kit-attached')).not.toBeNull();
  expect(document.body.querySelector('.kit-attach-seam')).not.toBeNull();
  document.body.querySelector<HTMLElement>('.kit-shade')?.click();
  await dom.flush();

  // Picking an option above the hover toolbar emits the menu's bounding rect on close so the toolbar stays visible.
  let closedRect: { left: number; top: number; right: number; bottom: number } | undefined;
  const freshQuiet = makeMsg('msg_q2', 'idn_alice', 'Fresh silent update', Date.now() + 2, {
    triage: { decision: 'quiet', score: 0.6, reasons: [], decidedBy: 'model', feedback: null },
  });
  await dom.mount(
    <div key="sticky" class="msg-actions" role="toolbar">
      <button type="button" class="icon-btn small">More</button>
      <MessageBell m={freshQuiet} tier="quiet" compact onOpenChange={(open, r) => { if (!open) closedRect = r; }} />
    </div>,
  );
  await dom.flush();
  const bar2 = dom.container.querySelector<HTMLElement>('.msg-actions')!;
  const bellBtn2 = bar2.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  bar2.getBoundingClientRect = () => ({ left: 100, top: 200, right: 200, bottom: 234, width: 100, height: 34, x: 100, y: 200, toJSON: () => ({}) });
  bellBtn2.getBoundingClientRect = () => ({ left: 169, top: 203, right: 197, bottom: 231, width: 28, height: 28, x: 169, y: 203, toJSON: () => ({}) });
  bellBtn2.click();
  await dom.flush();
  const soundOpt = document.body.querySelector<HTMLButtonElement>('.kit-icon-pop [role="option"][aria-label="Sound"]')!;
  const origRaf = globalThis.requestAnimationFrame;
  let rafNow = 0;
  globalThis.requestAnimationFrame = (cb) => origRaf(() => cb((rafNow += 250)));
  try {
    soundOpt.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 183, clientY: 160 }));
    await dom.flush();
  } finally {
    globalThis.requestAnimationFrame = origRaf;
  }
  expect(closedRect).toBeDefined();
  expect(closedRect!.top).toBeLessThan(200);
});

function mailRoute(unread: number, lastMessageAt: number): P.ConversationView {
  return { ...db.conversations.get('cnv_1')!, id: 'mth_1', network: 'email', lastMessageAt, vantages: [{ accountId: 'macc_1', unread, mentions: 0, lastReadTs: null }] };
}

function mail(id: string, ts: number, seen: boolean, author = 'idn_alice') {
  return makeMsg(id, author, id, ts, {
    conversationId: 'mth_1',
    network: 'email',
    mail: {
      threadId: 'mth_1', accountId: 'macc_1', place: 'mth_1', subject: 'Plans', messageId: null, inReplyTo: null,
      from: { name: null, email: 'sender@example.com' }, to: [], cc: [], date: ts, receivedAt: ts, seen, flagged: false,
      hasAttachments: false, bodyState: 'cached', rich: false, quoted: false, opens: false,
    },
  });
}

function seedThread(unread: number) {
  storeDb.mail.threads.set('mth_1', {
    id: 'mth_1', accountId: 'macc_1', subject: 'Plans', firstAt: 10, lastAt: 30, count: 3, unread, roles: ['inbox'],
    flagged: false, attachments: false, from: [], participants: 3, preview: null, mailboxIds: [], labels: [],
    class: 'personal', unknown: false, personIds: [], lastFromMe: false, owedSince: null, muted: false,
  });
}

test('a slow opening page cannot mark the thread read or pin New to a stale cached flag', async () => {
  const key = 'c:mth_1';
  seedThread(1);
  const draw = async (messages: P.MessageView[], loading: boolean) => {
    timelines.set(key, { key, messages, hasMore: false, loading });
    await dom.mount(<Timeline tkey={key} convIds={['mth_1']} onReply={() => {}} />);
    dom.container.querySelector('.timeline-scroll')!.dispatchEvent(new Event('scroll'));
  };
  await draw([], true);
  await draw([mail('old', 10, false)], true);
  expect(marked).toEqual([]);
  expect(dom.container.querySelector('.new-sep')).toBeNull();
  await draw([mail('old', 10, true), mail('latest', 30, false)], false);
  expect(dom.container.querySelector('.new-sep + .msg')?.id).toBe('m-latest');
  expect(marked).toContain('mth_1');
});

test('a refreshed unread email replaces stale flags even beyond the newest page', async () => {
  const key = 'c:mth_1';
  seedThread(1);
  const draw = async (messages: P.MessageView[]) => {
    timelines.set(key, { key, messages, hasMore: false, loading: false });
    await dom.mount(<Timeline tkey={key} convIds={['mth_1']} onReply={() => {}} />);
  };
  await draw([mail('old', 10, false)]);
  await draw([mail('old', 10, true), mail('latest', 30, false)]);
  expect(dom.container.querySelector('.new-sep + .msg')?.id).toBe('m-latest');
  await dom.mount(<div />);
  await draw([mail('old', 10, false), mail('latest', 30, false)]);
  expect(dom.container.querySelector('.new-sep + .msg')?.id).toBe('m-latest');
});

test('a thread can hold mail addressed by its person route, and a mixed chat uses only the routes shown', async () => {
  const route = 'email:macc_1:sender@example.com';
  seedThread(1);
  const incoming = { ...mail('new', 30, false), conversationId: route };
  const key = 'c:mth_1';
  timelines.set(key, { key, messages: [incoming], hasMore: false, loading: false });
  await dom.mount(<Timeline tkey={key} convIds={['mth_1']} onReply={() => {}} />);
  expect(dom.container.querySelector('.new-sep + .msg')?.id).toBe('m-new');
  storeDb.conversations.set('cnv_1', db.conversations.get('cnv_1')!);
  storeDb.mail.chats.set(route, {
    id: route, personId: 'one', identityId: 'idn_alice', accountId: 'macc_1', address: 'sender@example.com',
    threadIds: ['mth_1'], subject: 'Plans', lastAt: 40, preview: null, lastFromMe: false, unread: 1,
  });
  const next = { ...mail('next', 40, false), conversationId: route };
  const messages = [makeMsg('chat', 'idn_bob', 'Already read', 10), { ...mail('new', 30, true), conversationId: route }, next];
  timelines.set('p:one', { key: 'p:one', messages, hasMore: false, loading: false });
  await dom.mount(<Timeline tkey="p:one" convIds={['cnv_1', route]} onReply={() => {}} />);
  expect(dom.container.querySelector('.new-sep + .msg')?.id).toBe('m-next');
});

test('filtering to email keeps a direct-message banner until the combined timeline opens', async () => {
  const route = 'email:macc_1:peer';
  storeDb.mail.chats.set(route, { id: route, threadIds: ['mth_1', 'mth_2'] } as P.MailChatView);
  for (const key of ['c:' + route, 'p:one']) timelines.set(key, { key, messages: [], hasMore: false, loading: false });
  try {
    for (const id of ['mth_1', 'mth_2', 'cnv_1', 'cnv_other']) {
      toast({ kind: 'notify', title: 'New', body: id, conversationId: id,
        message: { conversationId: id, mailThreadId: id.startsWith('mth_') ? id : undefined } });
    }
    await dom.mount(<Timeline tkey={'c:' + route} convIds={[route]} onReply={() => {}} />);
    expect(toasts.value.map((t) => t.body)).toEqual(['cnv_1', 'cnv_other']);
    await dom.mount(<Timeline tkey="p:one" convIds={[route, 'cnv_1']} onReply={() => {}} />);
    expect(toasts.value.map((t) => t.body)).toEqual(['cnv_other']);
  } finally {
    dismissToastsWhere(() => true);
  }
});

test('a stream uses the read mark of each thread and breaks grouping at New', async () => {
  const chat = db.conversations.get('cnv_1')!;
  const route = (id: string, lastReadTs: number) => ({ ...chat, id, vantages: [{ ...chat.vantages[0], unread: 1, lastReadTs }] });
  storeDb.conversations.set('cnv_1', route('cnv_1', 30));
  storeDb.conversations.set('cnv_2', route('cnv_2', 10));
  const messages = [makeMsg('a', 'idn_alice', 'Read', 10, { conversationId: 'cnv_2' }), makeMsg('b', 'idn_bob', 'Read too', 20), makeMsg('c', 'idn_bob', 'New reply', 40)];
  timelines.set('k:one', { key: 'k:one', messages, hasMore: false, loading: false });
  await dom.mount(<Timeline tkey="k:one" convIds={['cnv_1', 'cnv_2']} onReply={() => {}} stream={{ channel: 'one', onOpen() {}, onPick() {}, onMissing() {} }} />);
  const row = dom.container.querySelector('.new-sep + .msg');
  expect(row?.id).toBe('m-c');
  expect(row?.classList.contains('grouped')).toBe(false);
});

test('New separates the first unseen email from a read message by the same sender, even after auto-read', async () => {
  const key = 'c:mth_1';
  seedThread(1);
  const draw = async (seen: boolean) => {
    const messages = [mail('self', 10, false, 'idn_self'), mail('old', 20, true), mail('new', 20, seen), mail('other', 30, true)];
    timelines.set(key, { key, messages, hasMore: false, loading: false });
    await dom.mount(<Timeline tkey={key} convIds={['mth_1']} onReply={() => {}} />);
    return dom.container.querySelector('.new-sep')?.nextElementSibling;
  };
  const row = await draw(false);
  expect(row?.id).toBe('m-new');
  expect(row?.classList.contains('grouped')).toBe(false);
  seedThread(0);
  expect((await draw(true))?.id).toBe('m-new');
  // An old cached page can still carry an unread flag on a fresh visit.
  await dom.mount(<div />);
  await draw(false);
  expect(dom.container.querySelector('.new-sep')).toBeNull();
});

test('each route uses its own read mark, including mail paged in earlier or ahead of the unread count', () => {
  const chat = db.conversations.get('cnv_1')!;
  const read = { ...chat.vantages[0], unread: 1, lastReadTs: 15 };
  const old = makeMsg('old', 'idn_bob', 'Read', 10);
  const next = makeMsg('next', 'idn_bob', 'Unread', 16);
  const earlier = mail('earlier', 12, false);
  const later = mail('later', 20, false);
  const unread = unreadOnOpen([{ ...chat, vantages: [{ ...read, lastReadTs: 25 }, read] }, mailRoute(2, 20)]);
  expect(unread([old, mail('seen', 11, true), next, later])).toBe(2);
  expect(unread([old, later])).toBe(1);
  expect(unread([old, earlier, later])).toBe(1);
  expect(unread([old, mail('earlier', 12, true), next])).toBe(1);
  expect(unreadOnOpen([chat, mailRoute(0, 12)])([later])).toBe(0);
  expect(unreadOnOpen([mailRoute(0, 12)])([mail('live', Date.now() + 60_000, false)])).toBe(-1);
  expect(unreadOnOpen([{ ...chat, vantages: [{ ...read, lastReadTs: null }] }])([old])).toBe(0);
});

test('Timeline groups consecutive same-author messages, breaks grouping on author change or reply, and renders edited/reply markers and separators', async () => {
  const baseTs = 1_700_000_000_000;
  const m1 = makeMsg('m1', 'idn_alice', 'First message from Alice', baseTs);
  const m2 = makeMsg('m2', 'idn_alice', 'Second quick follow-up', baseTs + 60_000, { editedTs: baseTs + 90_000 });
  const m3 = makeMsg('m3', 'idn_bob', 'Bob replying to Alice', baseTs + 120_000, { replyToId: 'm1', editedTs: baseTs + 130_000 });
  const m4 = makeMsg('m4', 'idn_bob', 'Bob replying again breaks grouping', baseTs + 150_000, { replyToId: 'm2' });

  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1, m2, m3, m4], hasMore: false, loading: false });

  const replied: P.MessageView[] = [];
  const chat = db.conversations.get('cnv_1')!;
  storeDb.conversations.set(chat.id, { ...chat, vantages: [{ ...chat.vantages[0], unread: 2, lastReadTs: baseTs + 100_000 }] });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={(m) => replied.push(m)} />);

  // Start-of-history banner and day separator render.
  expect(dom.container.querySelector('.timeline-start')?.textContent).toContain('start of what dither-chat has stored');
  expect(dom.container.querySelectorAll('.day-sep').length).toBe(1);
  // Unread "New" divider appears before m3 (first unread message after the read mark).
  expect(dom.container.querySelector('.new-sep')?.textContent).toBe('New');
  expect(dom.container.querySelector('.new-sep')?.nextElementSibling?.id).toBe('m-m3');

  const el1 = dom.container.querySelector('#m-m1')!;
  const el2 = dom.container.querySelector('#m-m2')!;
  const el3 = dom.container.querySelector('#m-m3')!;
  const el4 = dom.container.querySelector('#m-m4')!;
  expect(el1).not.toBeNull();
  expect(el2).not.toBeNull();
  expect(el3).not.toBeNull();
  expect(el4).not.toBeNull();

  // m1 is a head message with Alice's author header; m2 is grouped under m1 without a repeated header.
  expect(el1.className).toContain('head');
  expect(el1.querySelector('.msg-author')?.textContent).toBe('Alice Rivera');
  expect(el1.textContent).toContain('First message from Alice');

  expect(el2.className).toContain('grouped');
  expect(el2.querySelector('.msg-head')).toBeNull();
  expect(el2.textContent).toContain('Second quick follow-up');
  // Edited marker renders on grouped edited messages as well as head edited messages.
  expect(el2.textContent).toContain('edited');

  // m3 switches author to Bob, renders reply quote referencing m1, and shows edited marker.
  expect(el3.className).not.toContain('grouped');
  expect(el3.querySelector('.msg-author')?.textContent).toBe('Bob Chen');
  expect(el3.querySelector('.reply-quote')?.textContent).toContain('First message from Alice');
  expect(el3.textContent).toContain('edited');

  // m4 is same author within 7 min, but replyToId prevents grouping.
  expect(el4.className).not.toContain('grouped');
  expect(el4.querySelector('.reply-quote')?.textContent).toContain('Second quick follow-up');

  // Hovering mounts the action toolbar, and clicking Reply calls onReply with that message.
  el1.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await dom.flush();
  const replyBtn = el1.querySelector('button[title="Reply"]') as HTMLButtonElement | null;
  expect(replyBtn).not.toBeNull();
  replyBtn!.click();
  await dom.flush();
  expect(replied.map((m) => m.id)).toEqual(['m1']);
});

test('Timeline shows detached jump-to-latest banner when viewing older context', async () => {
  const m1 = makeMsg('m_old', 'idn_alice', 'Older message', 1_700_000_000_000);
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1], hasMore: true, loading: false, detached: true });

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

  const jumpBtn = dom.container.querySelector('button.jump-latest') as HTMLButtonElement | null;
  expect(jumpBtn).not.toBeNull();
  expect(jumpBtn?.getAttribute('data-detached')).toBe('1');
  expect(jumpBtn?.textContent).toContain('Older messages · Jump to latest');
});

test('PendingBody renders Markdown and mentions, and file-only pending sends offer a caption editor', async () => {
  db.identityByNative.set('discord:u_alice', 'idn_alice');
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [], hasMore: false, loading: false });
  pending.value = [
    { tempId: 'p_md', conversationId: 'cnv_1', body: 'Hello **world** <@u_alice>', ts: 1_700_000_001_000, queued: true },
    { tempId: 'p_file', conversationId: 'cnv_1', body: '', files: ['photo.png'], ts: 1_700_000_002_000, queued: true },
  ];

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

  const mdRow = dom.container.querySelector('[data-temp-id="p_md"]')!;
  expect(mdRow.querySelector('.msg-body strong')?.textContent).toBe('world');
  expect(mdRow.querySelector('.msg-body .mention')?.textContent).toBe('@Alice Rivera');
  expect([...mdRow.querySelectorAll('.pending-actions button')].map((b) => b.textContent)).toEqual(['Edit', 'Cancel']);

  const fileRow = dom.container.querySelector('[data-temp-id="p_file"]')!;
  expect(fileRow.querySelector('.msg-body')).toBeNull();
  expect([...fileRow.querySelectorAll('.pending-actions button')].map((b) => b.textContent)).toEqual(['Edit', 'Cancel']);
});

test('Timeline displays Saving/Deleting inline indicators and disables actions across regular, system, and call messages', async () => {
  const baseTs = 1_700_000_000_000;
  const mText = makeMsg('m_save', 'idn_self', 'Editing this', baseTs);
  const mSys = makeMsg('m_sys', 'idn_self', 'Channel updated', baseTs + 10_000, { kind: 'system' });
  const mCall = makeMsg('m_call', 'idn_self', 'Call · 2m', baseTs + 20_000, { kind: 'call' });
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [mText, mSys, mCall], hasMore: false, loading: false });

  savingEdits.value = new Map([[mText.id, { original: mText, body: 'Submitted words' }]]);
  deletingIds.value = new Set(['m_sys', 'm_call']);

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

  const elText = dom.container.querySelector('#m-m_save')!;
  expect(elText.querySelector('.msg-body')?.textContent).toBe('Submitted words');
  expect(mText.body).toBe('Editing this');
  expect(elText.querySelector('.msg-inflight')?.textContent).toBe('Saving…');
  elText.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await dom.flush();
  expect((elText.querySelector('button[title="Edit"]') as HTMLButtonElement).disabled).toBe(true);
  expect((elText.querySelector('button[title^="Delete"]') as HTMLButtonElement).disabled).toBe(false);

  const elSys = dom.container.querySelector('#m-m_sys')!;
  expect(elSys.className).toContain('deleting');
  expect(elSys.querySelector('.msg-inflight')?.textContent).toBe('Deleting…');

  const elCall = dom.container.querySelector('#m-m_call')!;
  expect(elCall.className).toContain('deleting');
  expect(elCall.querySelector('.msg-inflight')?.textContent).toBe('Deleting…');
});

test('Composer posting guard prevents duplicate submits and clears original draft (not new conversation draft) on mid-send switch', async () => {
  db.conversations.set('cnv_2', {
    ...db.conversations.get('cnv_1')!,
    id: 'cnv_2',
    name: 'random',
  });
  changed('meta');
  flush();

  localStorage.setItem('dither-chat:draft:cnv_1', 'Draft in A');
  localStorage.setItem('dither-chat:draft:cnv_2', 'Draft in B');

  let resolvePost!: (ok: boolean) => void;
  const calls: string[] = [];
  const post = (body: string) => {
    calls.push(body);
    return new Promise<boolean>((r) => {
      resolvePost = r;
    });
  };

  await dom.mount(
    <Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} post={post} />,
  );

  const ta = dom.container.querySelector('textarea') as HTMLTextAreaElement;
  expect(ta.value).toBe('Draft in A');

  // Press Enter twice quickly: only one post() call should fire, and Send button enters posting state.
  ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await dom.flush();
  expect(calls).toEqual(['Draft in A']);
  const sendBtn = dom.container.querySelector('button.send-btn') as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
  expect(sendBtn.getAttribute('aria-busy')).toBe('true');
  expect(dom.container.querySelector('.composer-posting')?.textContent).toContain('Sending…');

  ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await dom.flush();
  expect(calls).toEqual(['Draft in A']);

  // Switch conversation mid-send to cnv_2 on the same mounted Composer before post() resolves.
  await dom.rerender(
    <Composer targets={{ convId: 'cnv_2' }} placeholder="Message" reply={null} clearReply={() => {}} post={post} />,
  );
  const ta2 = dom.container.querySelector('textarea') as HTMLTextAreaElement;
  expect(ta2.value).toBe('Draft in B');

  // Resolve the original post() from cnv_1.
  resolvePost(true);
  await dom.flush();

  // Original conversation draft is cleared; newly opened conversation's draft and box stay untouched.
  expect(localStorage.getItem('dither-chat:draft:cnv_1')).toBeNull();
  expect(localStorage.getItem('dither-chat:draft:cnv_2')).toBe('Draft in B');
  expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Draft in B');
});

test('SendExtras surfaces o.draft() upload errors via toast without closing or clearing composer', async () => {
  // Ensure lazy SendLists module is already compiled before measuring shelf mount.
  await import('../src/ui/SendLists.tsx');
  let cleared = false;
  let submitShelf: (() => void) | null = null;
  let shelfReady!: () => void;
  const ready = new Promise<void>((r) => (shelfReady = r));
  function Harness() {
    const conv = db.conversations.get('cnv_1');
    const sender = db.accounts.get('acc_1');
    const extras = useSendExtras({
      conv,
      sender,
      reply: null,
      canSend: true,
      blocked: false,
      draft: async () => {
        throw new Error('upload timed out');
      },
      done: () => {
        cleared = true;
      },
    });
    submitShelf = extras.submitShelf;
    if (extras.shelfAction) shelfReady();
    return (
      <div>
        {extras.button}
        {extras.shelf}
      </div>
    );
  }
  await dom.mount(<Harness />);
  const moreBtn = dom.container.querySelector('button[data-track="send options"]') as HTMLButtonElement | null;
  expect(moreBtn).not.toBeNull();
  moreBtn!.click();
  await dom.flush();
  const laterItem = dom.container.querySelector('button[data-track="send later"]') as HTMLButtonElement | null;
  expect(laterItem).not.toBeNull();
  laterItem!.click();
  await dom.flush();
  await ready;
  await dom.flush();

  submitShelf!();
  await dom.flush();
  await Promise.resolve();
  await dom.flush();
  expect(toasted.some((t) => t.title === 'A file did not upload' && t.body.includes('upload timed out'))).toBe(true);
  expect(cleared).toBe(false);
});

test('Timeline keeps message actions keyboard-accessible with roving tabindex and accessible labels without Tab-order bloat', async () => {
  const baseTs = 1_700_000_000_000;
  const m1 = makeMsg('m1', 'idn_self', 'First own message', baseTs);
  const m2 = makeMsg('m2', 'idn_self', 'Grouped follow-up without author header', baseTs + 30_000);
  const m3 = makeMsg('m3', 'idn_alice', 'Alice replies', baseTs + 60_000);
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1, m2, m3], hasMore: false, loading: false });

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

  const rows = [...dom.container.querySelectorAll<HTMLElement>('.msg[id^="m-"]')];
  expect(rows.length).toBe(3);

  // Only one message row is in Tab order at a time (roving tabindex defaults to the newest message),
  // and unfocused messages do not mount .msg-actions until hovered or focused.
  expect(rows.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '-1', '0']);
  expect(dom.container.querySelectorAll('.msg-actions').length).toBe(0);

  // Focusing m1 mounts its .msg-actions toolbar with accessible labels for Edit, Delete, Reply, Forward, and More.
  rows[0].focus();
  await dom.flush();
  const ownBar = dom.container.querySelector('#m-m1 > .msg-actions') as HTMLElement;
  expect(ownBar.getAttribute('role')).toBe('toolbar');
  expect(ownBar.getAttribute('aria-label')).toBe('Message actions');
  expect(ownBar.querySelector('[data-track="edit"]')?.getAttribute('aria-label')).toBe('Edit');
  expect(ownBar.querySelector('[data-track="delete"]')?.getAttribute('aria-label')).toBe('Delete');
  expect(ownBar.querySelector('[data-track="reply"]')?.getAttribute('aria-label')).toBe('Reply');
  expect(ownBar.querySelector('[data-track="forward"]')?.getAttribute('aria-label')).toBe('Forward');
  expect(ownBar.querySelector('[data-track="more"]')?.getAttribute('aria-label')).toBe('More');

  // ArrowUp from the active message moves focus and roving tabindex to the grouped message (m2) and then m1.
  rows[2].focus();
  rows[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  await dom.flush();
  expect(dom.document.activeElement).toBe(rows[1]);
  expect(rows.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);

  // Focusing m2 sets data-msg-focus (keeping .msg-actions mounted across Tab transitions), initializes its
  // .msg-actions toolbar to a single Tab stop, and supports ArrowRight/ArrowLeft/Home/End.
  expect(rows[1].hasAttribute('data-msg-focus')).toBe(true);
  expect(rows[2].hasAttribute('data-msg-focus')).toBe(false);
  const m2Bar = dom.container.querySelector('#m-m2 > .msg-actions') as HTMLElement;
  const m2Btns = [...m2Bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  expect(m2Btns.length).toBeGreaterThanOrEqual(4);
  expect(m2Btns.filter((b) => b.getAttribute('tabindex') === '0')).toHaveLength(1);
  expect(m2Btns[0].getAttribute('tabindex')).toBe('0');

  m2Btns[0].focus();
  expect(rows[1].hasAttribute('data-msg-focus')).toBe(true);
  m2Btns[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  expect(dom.document.activeElement).toBe(m2Btns[1]);
  expect(m2Btns.filter((b) => b.getAttribute('tabindex') === '0')).toEqual([m2Btns[1]]);

  const lastBtn = m2Btns.at(-1)!;
  m2Btns[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  expect(dom.document.activeElement).toBe(lastBtn);
  lastBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  expect(dom.document.activeElement).toBe(m2Btns[0]);
  m2Btns[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  expect(dom.document.activeElement).toBe(lastBtn);

  // Leaving the message clears data-msg-focus so .msg-actions returns to display: none.
  const outside = dom.document.createElement('button');
  dom.document.body.append(outside);
  outside.focus();
  expect(rows[1].hasAttribute('data-msg-focus')).toBe(false);

  // Stylesheet keeps .msg-actions display: none when unfocused (0 Tab stops across 300+ messages), preserves z-index token,
  // and reveals on hover, keyboard focus-visible, or focus-within.
  const css = readFileSync(new URL('../src/ui/ChatTimeline.css', import.meta.url), 'utf8');
  const globalCss = readFileSync(new URL('../src/styles/menus.css', import.meta.url), 'utf8');
  const baseRule = css.match(/^\s*\.msg-actions\s*\{([^}]*)\}/m)?.[1] ?? '';
  expect(baseRule).toContain('display: none');
  expect(baseRule).toContain('z-index: calc(var(--z-base) + 1)');
  expect(css).toContain('.msg[data-msg-focus] > .msg-actions');
  expect(css).toContain('.msg:focus-visible > .msg-actions');
  expect(css).toContain('.msg:has(:focus-visible) > .msg-actions');
  expect(globalCss).toContain('.menu-item:focus-visible');
});

test('ElsewhereRows defaults to By time and groups messages from the same group around the same time', async () => {
  const MIN = 60_000;
  const H = 60 * MIN;
  const DAY = 24 * H;
  // Keep the three recent messages on the same day even just after midnight.
  const now = new Date().setHours(12, 0, 0, 0);
  const runId = crypto.randomUUID().slice(0, 8);
  const person = { id: `peer_ew_${runId}`, name: 'Maren Lind' } as P.PersonView;
  const mk = (place: string, title: string, ts: number, id: string, excerpt: string): P.ElsewhereView => ({
    place,
    placeKind: 'conversation',
    title,
    others: [],
    messageId: id,
    ts,
    excerpt,
    unread: false,
    awaits: false,
    relevance: 0.3,
    tier: 'active',
  });

  // 1. Single-chapter multi-place gap (all within Yesterday, immune to local clock hour): defaults to By time and
  // renders grouped PlaceRows directly without a redundant chapter wrapper.
  const d0 = new Date(now);
  const todayStart = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
  const yStart = todayStart - DAY;
  const sameDayItems = [
    mk('g_alpha', 'Alpha crew', yStart + 9 * H, 'ew_a1', 'alpha morning 1'),
    mk('g_beta', 'Beta club', yStart + 9 * H + 2 * MIN, 'ew_b1', 'beta morning'),
    mk('g_alpha', 'Alpha crew', yStart + 9 * H + 5 * MIN, 'ew_a2', 'alpha morning 2'),
    mk('g_alpha', 'Alpha crew', yStart + 15 * H, 'ew_a3', 'alpha afternoon'),
  ];
  await dom.mount(<ElsewhereRows person={person} items={sameDayItems} />);
  const rollupBtn = dom.container.querySelector<HTMLButtonElement>('[data-track="elsewhere rollup"]')!;
  rollupBtn.click();
  await dom.flush();

  const tabs = [...dom.container.querySelectorAll<HTMLButtonElement>('.ew-switch [role="tab"]')];
  expect(tabs.map((t) => [t.textContent?.trim(), t.getAttribute('aria-selected')])).toEqual([
    ['By time', 'true'],
    ['By group', 'false'],
  ]);
  expect(dom.container.querySelectorAll('[data-track="elsewhere bucket"]').length).toBe(0);
  const placeRows = [...dom.container.querySelectorAll<HTMLElement>('.ew-place-row')];
  // Ordered oldest first by each cluster's newest message: Beta club (9:02), Alpha crew (9:00–9:05), Alpha crew (15:00).
  expect(placeRows.map((r) => [r.querySelector('.ew-place')?.textContent, r.querySelector('.ew-line-count')?.textContent?.trim()])).toEqual([
    ['Beta club', '· 1 message'],
    ['Alpha crew', '· 2 messages'],
    ['Alpha crew', '· 1 message'],
  ]);

  // Expanding the first Alpha crew cluster only unfolds its 2 messages, leaving the later cluster collapsed.
  placeRows[1].querySelector<HTMLButtonElement>('.ew-place-toggle')!.click();
  await dom.flush();
  expect(placeRows[1].querySelector('.ew-place-toggle')?.getAttribute('aria-expanded')).toBe('true');
  expect(placeRows[2].querySelector('.ew-place-toggle')?.getAttribute('aria-expanded')).toBe('false');
  expect(dom.container.textContent).toContain('alpha morning 1');
  expect(dom.container.textContent).toContain('alpha morning 2');

  // Switching to By group merges all 3 Alpha crew messages into one place row.
  tabs[1].click();
  await dom.flush();
  const groupRows = [...dom.container.querySelectorAll<HTMLElement>('.ew-place-row')];
  expect(groupRows.map((r) => [r.querySelector('.ew-place')?.textContent, r.querySelector('.ew-line-count')?.textContent?.trim()])).toEqual([
    ['Alpha crew', '· 3 messages'],
    ['Beta club', '· 1 message'],
  ]);

  // 2. Multi-day gap: expands chronological time chapters containing grouped PlaceRows (not flat ungrouped rows).
  const multiDayItems = [
    mk('g_alpha', 'Alpha crew', now - 2 * DAY, 'ew_old1', 'earlier day'),
    mk('g_alpha', 'Alpha crew', now - 15 * MIN, 'ew_new1', 'today one'),
    mk('g_alpha', 'Alpha crew', now - 10 * MIN, 'ew_new2', 'today two'),
    mk('g_beta', 'Beta club', now - 5 * MIN, 'ew_new3', 'today beta'),
  ];
  await dom.mount(<ElsewhereRows person={{ id: `peer_ew2_${runId}`, name: 'Devon Park' } as P.PersonView} items={multiDayItems} />);
  dom.container.querySelector<HTMLButtonElement>('[data-track="elsewhere rollup"]')!.click();
  await dom.flush();
  const bucketBtns = [...dom.container.querySelectorAll<HTMLButtonElement>('[data-track="elsewhere bucket"]')];
  expect(bucketBtns.length).toBeGreaterThanOrEqual(2);
  bucketBtns[bucketBtns.length - 1].click();
  await dom.flush();
  const todayRows = [...dom.container.querySelectorAll<HTMLElement>('.ew-place-row')];
  expect(todayRows.map((r) => [r.querySelector('.ew-place')?.textContent, r.querySelector('.ew-line-count')?.textContent?.trim()])).toEqual([
    ['Alpha crew', '· 2 messages'],
    ['Beta club', '· 1 message'],
  ]);
});

test('tapping a notification scrolls to and flashes the notified message, including re-taps, quiet folds, and off-page fallback', async () => {
  const scrolled: { id: string; opts: unknown }[] = [];
  const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
  dom.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, opts?: unknown) {
    scrolled.push({ id: this.id, opts });
  };
  const rafs: FrameRequestCallback[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafs.push(cb);
    return rafs.length;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  const drainRaf = async () => {
    while (rafs.length) rafs.shift()!(0);
    await dom.flush();
  };

  try {
    const t0 = Date.now() - 60_000;
    const messages = [
      makeMsg('msg_0', 'idn_alice', 'First message', t0),
      makeMsg('msg_1', 'idn_alice', 'Second message', t0 + 1000),
      makeMsg('msg_2', 'idn_bob', 'Third message', t0 + 2000),
    ];
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: false, loading: false, fetchedAt: Date.now() });
    notificationMessage.value = 'msg_1';
    notificationTapSeq.value = 1;
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    await drainRaf();

    expect(scrolled).toEqual([{ id: 'm-msg_1', opts: { block: 'center' } }]);
    expect(dom.container.querySelector('#m-msg_1')?.classList.contains('flash')).toBe(true);
    expect(dom.container.querySelector('#m-msg_2')?.classList.contains('flash')).toBe(false);

    // Re-tapping a notification for the same message bumps notificationTapSeq and scrolls/flashes again.
    scrolled.length = 0;
    notificationTapSeq.value = 2;
    await dom.flush();
    await drainRaf();
    expect(scrolled).toEqual([{ id: 'm-msg_1', opts: { block: 'center' } }]);
    expect(dom.container.querySelector('#m-msg_1')?.classList.contains('flash')).toBe(true);

    // A notified message is not hidden inside a collapsed QuietRunFold when collapseQuiet is enabled.
    const quietMsgs = [
      makeMsg('msg_q0', 'idn_alice', 'ok', t0),
      makeMsg('msg_q1', 'idn_alice', 'lol', t0 + 1000),
      makeMsg('msg_q2', 'idn_bob', 'nice', t0 + 2000),
    ];
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: quietMsgs, hasMore: false, loading: false, fetchedAt: Date.now() });
    const { setPrefs } = await import('../src/state.ts');
    setPrefs({ collapseQuiet: { cnv_1: true } });
    scrolled.length = 0;
    notificationMessage.value = 'msg_q1';
    notificationTapSeq.value = 3;
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    await drainRaf();
    expect(dom.container.querySelector('#m-msg_q1')).not.toBeNull();
    expect(scrolled).toEqual([{ id: 'm-msg_q1', opts: { block: 'center' } }]);
    expect(dom.container.querySelector('#m-msg_q1')?.classList.contains('flash')).toBe(true);

    // A notified message not in the loaded newest page falls back to jumpTo after loadTimeline finishes.
    notificationMessage.value = 'msg_older';
    notificationTapSeq.value = 4;
    await dom.flush();
    await Promise.resolve();
    await dom.flush();
    expect(jumpedTo).toEqual([['cnv_1', 'msg_older']]);
  } finally {
    dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test('a notification waits for older context before showing rows and restores the chat on a miss', async () => {
  const messages = [makeMsg('msg_latest', 'idn_alice', 'Newer reply', 2000)];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: true, loading: false, fetchedAt: Date.now() });
  const lookup = Promise.withResolvers<void>();
  contextRequest = lookup.promise;
  try {
    notificationMessage.value = 'msg_older';
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    expect(jumpedTo).toEqual([['cnv_1', 'msg_older']]);
    expect(dom.container.querySelector('.msg')).toBeNull();
    expect(dom.container.textContent).not.toContain('No messages yet');
    lookup.resolve();
    await dom.flush();
    expect(dom.container.querySelector('#m-msg_latest')).not.toBeNull();
  } finally {
    contextRequest = undefined;
  }
});

test('Android can show replies before sync and only the real page can mark the chat read', async () => {
  const target = makeMsg('msg_tap', 'idn_alice', 'Tapped', 2000);
  notificationMessage.value = target.id;
  const page = { key: 'c:cnv_1', messages: [makeMsg('saved', 'idn_bob', 'Old', 1000)], hasMore: true, loading: true, fetchedAt: 1 };
  timelines.set(page.key, page);
  const draw = () => dom.mount(<Timeline tkey={page.key} convIds={['cnv_1']} onReply={() => {}} />);
  const { promise, resolve } = Promise.withResolvers<void>();
  contextRequest = promise;
  try {
    tapContext.value = { messages: [target, makeMsg('reply', 'idn_bob', 'New reply', 3000)], hasNewer: true };
    await draw();
    expect(dom.container.querySelector('#m-msg_tap')).toBeTruthy();
    expect(dom.container.querySelector('#m-reply')).toBeTruthy();
    expect(dom.container.querySelector('.tap-below')).toBeTruthy();
    expect(page.messages.map(m => m.id)).toEqual(['saved']);
    const scroller = dom.container.querySelector<HTMLElement>('.timeline-scroll')!;
    Object.defineProperty(scroller, 'scrollTop', { value: -120, writable: true });
    scroller.dispatchEvent(new Event('scroll'));
    await draw();
    expect(dom.container.querySelector('#m-reply')).toBeTruthy();
    expect(marked).toEqual([]);
    page.messages = [{ ...target, body: 'Edited' }];
    page.loading = false;
    resolve();
    await draw();
    expect(dom.container.querySelector('#m-msg_tap')?.textContent).toContain('Edited');
    expect(dom.container.querySelector('#m-reply')).toBeNull();
    expect(dom.container.querySelector('.tap-below')).toBeNull();
  } finally {
    resolve();
    contextRequest = undefined;
    tapContext.value = null;
  }
});

test('a later reply moves the tapped row into view before the page finishes loading', async () => {
  const copy = makeMsg('msg_copy', 'idn_alice', 'From the push', 1000);
  pushCopies.add(copy);
  notificationMessage.value = copy.id;
  const page = { key: 'c:cnv_1', messages: [copy], hasMore: false, loading: true };
  timelines.set(page.key, page);
  const draw = () => dom.mount(<Timeline tkey={page.key} convIds={['cnv_1']} onReply={() => {}} />);
  await draw();
  const row = dom.container.querySelector<HTMLElement>('#m-msg_copy')!;
  const scroll = mock(() => {});
  row.scrollIntoView = scroll;

  // The sync delta can render before the request settles and clears loading.
  page.messages = [{ ...copy }, makeMsg('reply', 'idn_bob', 'Newer reply', 2000)];
  await draw();
  expect(scroll).toHaveBeenCalledTimes(1);
  await draw();
  expect(scroll).toHaveBeenCalledTimes(1);

  page.loading = false;
  await draw();
  scroll.mockClear();
  page.messages.push(makeMsg('live', 'idn_bob', 'Live reply', 3000));
  await draw();
  expect(scroll).not.toHaveBeenCalled();
});

test('scrolling away from a pushed copy cancels the second placement on sync', async () => {
  const copy = makeMsg('msg_copy', 'idn_alice', 'From the push', 1000);
  pushCopies.add(copy);
  notificationMessage.value = copy.id;
  const draw = async (messages: P.MessageView[]) => {
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: false, loading: false, fetchedAt: Date.now() });
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  };
  await draw([copy]);
  const el = dom.container.querySelector<HTMLElement>('.timeline-scroll')!;
  const row = dom.container.querySelector<HTMLElement>('#m-msg_copy')!;
  const scroll = mock(() => {});
  row.scrollIntoView = scroll;
  Object.defineProperty(el, 'scrollTop', { value: -300, writable: true });
  el.dispatchEvent(new Event('scroll'));
  await draw([{ ...copy }, makeMsg('msg_newer', 'idn_bob', 'A later reply', 2000)]);
  expect(dom.container.querySelector('#m-msg_copy')).toBe(row);
  expect(scroll).not.toHaveBeenCalled();
  notificationTapSeq.value++;
  await dom.flush();
  expect(scroll).toHaveBeenCalledTimes(1);
});

test('a notification for a photo in a run has its own visible row', async () => {
  const messages = ['one', 'two', 'three'].map((id, i) => makeMsg(id, 'idn_alice', '', 1000 + i, {
    triage: { decision: 'push', score: 0.9, reasons: [], decidedBy: 'model', feedback: null },
    attachments: [{ id, kind: 'image', mime: 'image/png', name: null, size: null, width: 80, height: 60, url: '/picture/' + id }],
  }));
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: false, loading: false, fetchedAt: Date.now() });
  notificationMessage.value = 'two';
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  expect(dom.container.querySelector('#m-two.flash .msg-bell')).not.toBeNull();
  notificationMessage.value = null;
  await dom.flush();
  expect(dom.container.querySelector('#m-two.pic-anchor')).not.toBeNull();
  expect(dom.container.querySelector('#m-three')).not.toBeNull();
});

test('the room for the older-messages spinner stays from before a page is asked for until the oldest message is drawn', async () => {
  const draw = async (messages: P.MessageView[], hasMore: boolean, loading: boolean) => {
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore, loading, older: loading, fetchedAt: Date.now() });
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  };
  const room = () => dom.container.querySelector('.older-room');
  const msgs = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => makeMsg(`m${from + i}`, 'idn_alice', `line ${from + i}`, (from + i + 1) * 1000));
  await draw(msgs(35, 40), true, false);
  const el = room();
  expect(el?.childElementCount).toBe(0);
  await draw(msgs(35, 40), true, true);
  expect(room()).toBe(el);
  expect(el!.childElementCount).toBe(1);
  // The last page has landed, and is not all drawn yet.
  await draw(msgs(0, 40), false, false);
  expect(dom.container.querySelectorAll('.msg').length).toBeLessThan(40);
  expect(room()).toBe(el);
  // Nothing older at all: no room.
  await draw(msgs(0, 5), false, false);
  expect(room()).toBeNull();
});

test('jump placement centers normal rows, top-aligns tall rows, resolves pic-anchor tiles, and holds against media shifts until user input', async () => {
  const { holdJumpTarget, jumpDelta, placeMessage, resolveJumpTarget } = await import('../src/ui/timeline/anchors.ts');

  const scroller = dom.document.createElement('div');
  scroller.className = 'timeline-scroll';
  let scrollTop = -1200;
  let scrollHeight = 3000;
  const clientHeight = 400;
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(-(scrollHeight - clientHeight), Math.min(0, v));
    },
    configurable: true,
  });
  Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 500, left: 0, right: 600, width: 600, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

  // Normal row (40px tall): centers vertically in 400px viewport (target topRel = 180).
  const normal = dom.document.createElement('div');
  normal.id = 'm-normal';
  let normalBaseY = 700; // relative to scroller top when scrollTop = -1200 -> off below bottom
  const topFor = (baseY: number) => 100 + baseY - (scrollTop - -1200);
  normal.getBoundingClientRect = () => {
    const top = topFor(normalBaseY);
    return { top, bottom: top + 40, left: 0, right: 600, width: 600, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
  scroller.append(normal);

  // Tall row (520px tall > 400 - 24): aligns top to scroller.top + 16 instead of centering its middle.
  const tall = dom.document.createElement('div');
  tall.id = 'm-tall';
  const tallBaseY = -300;
  tall.getBoundingClientRect = () => {
    const top = topFor(tallBaseY);
    return { top, bottom: top + 520, left: 0, right: 600, width: 600, height: 520, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
  scroller.append(tall);

  // Absorbed picture anchor (0px tall) resolves to its actual tile inside .pics.
  const pics = dom.document.createElement('div');
  pics.className = 'pics';
  const anchor = dom.document.createElement('span');
  anchor.className = 'pic-anchor';
  anchor.id = 'm-pic1';
  const tile = dom.document.createElement('a');
  tile.className = 'pic';
  tile.dataset.msg = 'pic1';
  pics.append(anchor, tile);
  scroller.append(pics);
  dom.container.append(scroller);

  expect(resolveJumpTarget(anchor)).toBe(tile);
  expect(resolveJumpTarget(normal)).toBe(normal);

  // Tall message aligns near top (topRel = 16).
  expect(jumpDelta(scroller, tall)).toBe(-316);
  placeMessage(scroller, tall);
  expect(Math.round(tall.getBoundingClientRect().top - 100)).toBe(16);

  // Normal message centers (topRel = 180) and holdJumpTarget keeps it centered when media above grows.
  scrollTop = -1200;
  placeMessage(scroller, normal);
  expect(Math.round(normal.getBoundingClientRect().top - 100)).toBe(180);

  const hold = holdJumpTarget(scroller, 'normal');
  expect(hold?.active).toBe(true);
  // Simulate 320px embed image loading above normal (pushes normal down below the 400px bottom!).
  scrollHeight = 3320;
  normalBaseY += 320;
  hold!.adjust();
  expect(Math.round(normal.getBoundingClientRect().top - 100)).toBe(180);

  // User wheel cancels the hold immediately so subsequent layout shifts never fight the reader.
  scroller.dispatchEvent(new Event('wheel', { bubbles: true }));
  expect(hold!.active).toBe(false);
  const beforeAfterWheel = scrollTop;
  normalBaseY += 200;
  hold!.adjust();
  expect(scrollTop).toBe(beforeAfterWheel);
});

test('detached context timeline never trims the jumped-to target when loadNewer appends past WINDOW', async () => {
  const baseTs = 1_700_000_000_000;
  const initial = Array.from({ length: 61 }, (_, i) => makeMsg(`d_${i}`, 'idn_alice', `msg ${i}`, baseTs + i * 1000));
  const target = initial[30];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: initial, hasMore: true, loading: false, detached: true, fetchedAt: Date.now() });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} focus={target.id} />);
  expect(dom.container.querySelector(`#m-${target.id}`)).not.toBeNull();

  // Simulate multiple loadNewer appends pushing total length past WINDOW + WINDOW_TRIM_SLACK (182).
  const expanded = [
    ...initial,
    ...Array.from({ length: 180 }, (_, i) => makeMsg(`d_${61 + i}`, 'idn_alice', `newer ${i}`, baseTs + (61 + i) * 1000)),
  ];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: expanded, hasMore: true, loading: false, detached: true, fetchedAt: Date.now() });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} focus={target.id} />);
  expect(dom.container.querySelector(`#m-${target.id}`)).not.toBeNull();
});

test('bringToCenter pre-jumps far targets, tracks live mid-glide shifts, and cancels on user input or supersede', async () => {
  const { bringToCenter } = await import('../src/ui/timeline/anchors.ts');

  const rafs: FrameRequestCallback[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  let fakeNow = 1000;
  const origPerfNow = globalThis.performance.now.bind(globalThis.performance);
  globalThis.performance.now = () => fakeNow;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafs.push(cb);
    return rafs.length;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafs[id - 1] = () => {};
  }) as typeof cancelAnimationFrame;

  try {
    const scroller = dom.document.createElement('div');
    scroller.className = 'timeline-scroll';
    let scrollTop = 0;
    const scrollHeight = 6000;
    const clientHeight = 400;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(-(scrollHeight - clientHeight), Math.min(0, v));
      },
      configurable: true,
    });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 500, left: 0, right: 600, width: 600, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

    const target = dom.document.createElement('div');
    target.id = 'm-far';
    // At scrollTop = 0, target is 2000px above the viewport center -> |delta| > 1.5 * 400 (600) triggers pre-jump!
    let targetBaseY = -1820;
    target.getBoundingClientRect = () => {
      const top = 100 + targetBaseY - scrollTop;
      return { top, bottom: top + 40, left: 0, right: 600, width: 600, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    scroller.append(target);
    dom.container.append(scroller);

    // 1. Far upward glide pre-jumps to ~0.75 * boxH away, absorbs a 160px mid-glide shift, and lands centered.
    let doneCount = 0;
    let interruptCount = 0;
    bringToCenter(scroller, target, () => doneCount++, () => interruptCount++);
    expect(scrollTop).toBeLessThan(-1500); // pre-jumped most of the 2000px
    expect(doneCount).toBe(0);

    // Step halfway through the glide, inject a 160px layout shift above target, then finish.
    fakeNow += 120;
    rafs.shift()!(fakeNow);
    targetBaseY += 160;
    fakeNow += 260;
    rafs.shift()!(fakeNow);
    expect(doneCount).toBe(1);
    expect(interruptCount).toBe(0);
    expect(Math.round(target.getBoundingClientRect().top - 100)).toBe(180);

    // 2. Far downward glide pre-jumps downward and cancels immediately on user wheel (calls onInterrupt, not then).
    scrollTop = -3500;
    targetBaseY = -500; // far below current view
    doneCount = 0;
    interruptCount = 0;
    rafs.length = 0;
    bringToCenter(scroller, target, () => doneCount++, () => interruptCount++);
    expect(scrollTop).toBeGreaterThan(-1500);
    scroller.dispatchEvent(new Event('wheel', { bubbles: true }));
    expect(interruptCount).toBe(1);
    expect(doneCount).toBe(0);
    const frozenTop = scrollTop;
    fakeNow += 400;
    while (rafs.length) rafs.shift()!(fakeNow);
    expect(scrollTop).toBe(frozenTop);
    expect(doneCount).toBe(0);

    // 3. Explicit cancel handle (second jump superseding first) aborts without calling then or onInterrupt.
    scrollTop = 0;
    targetBaseY = -800;
    doneCount = 0;
    interruptCount = 0;
    rafs.length = 0;
    const cancel = bringToCenter(scroller, target, () => doneCount++, () => interruptCount++);
    cancel();
    fakeNow += 400;
    while (rafs.length) rafs.shift()!(fakeNow);
    expect(doneCount).toBe(0);
    expect(interruptCount).toBe(0);
  } finally {
    globalThis.performance.now = origPerfNow;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test('holdJumpTarget distinguishes browser scroll-anchoring from manual scroll and filters scroll keys', async () => {
  const { holdJumpTarget, placeMessage } = await import('../src/ui/timeline/anchors.ts');

  const scroller = dom.document.createElement('div');
  scroller.className = 'timeline-scroll';
  let scrollTop = -1200;
  let scrollHeight = 3000;
  const clientHeight = 400;
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(-(scrollHeight - clientHeight), Math.min(0, v));
    },
    configurable: true,
  });
  Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 500, left: 0, right: 600, width: 600, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

  const row = dom.document.createElement('div');
  row.id = 'm-hold';
  let baseY = 700;
  row.getBoundingClientRect = () => {
    const top = 100 + baseY - (scrollTop - -1200);
    return { top, bottom: top + 40, left: 0, right: 600, width: 600, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
  scroller.append(row);
  dom.container.append(scroller);

  placeMessage(scroller, row);
  const hold = holdJumpTarget(scroller, 'hold')!;
  expect(hold.active).toBe(true);

  // Non-scroll key does not cancel hold.
  scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  expect(hold.active).toBe(true);

  // Browser scroll-anchoring shift alongside scrollHeight growth re-centers synchronously and stays active.
  scrollHeight = 3260;
  baseY += 260;
  scrollTop -= 20;
  scroller.dispatchEvent(new Event('scroll'));
  expect(hold.active).toBe(true);
  expect(Math.round(row.getBoundingClientRect().top - 100)).toBe(180);

  // Manual scroll with unchanged geometry cancels hold immediately.
  scrollTop -= 150;
  scroller.dispatchEvent(new Event('scroll'));
  expect(hold.active).toBe(false);

  // Scroll key (PageDown) also cancels a fresh hold.
  const hold2 = holdJumpTarget(scroller, 'hold')!;
  expect(hold2.active).toBe(true);
  scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
  expect(hold2.active).toBe(false);
});

test('in-memory route focus preserves the Jump to latest pill and expands top-edge context', async () => {
  const baseTs = 1_700_000_000_000;
  // 200 messages in memory (> WINDOW = 150), target at index 55 (near the top edge of the newest-150 window [50..200]).
  const messages = Array.from({ length: 200 }, (_, i) => makeMsg(`w_${i}`, 'idn_alice', `msg ${i}`, baseTs + i * 1000));
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages, hasMore: true, loading: false, fetchedAt: Date.now() });

  // Mount at newest end first so Timeline is warm.
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  const scroller = dom.container.querySelector<HTMLElement>('.timeline-scroll')!;
  let top = 0;
  Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 8000, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

  // Give target w_55 a rect far above so placeMessage scrolls scrollTop well past JUMP_SHOW_PX (200).
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} focus="w_55" />);
  // Top-edge focus (55 - 50 < 20 with start > 0) draws context above w_55 (down to index 5).
  expect(dom.container.querySelector('#m-w_55')).not.toBeNull();
  expect(dom.container.querySelector('#m-w_20')).not.toBeNull();
  // Because drawn.to is non-null (around(55) ends at 105 < 199), Jump to latest stays visible after useEffect runs.
  expect(dom.container.querySelector('.jump-latest')).not.toBeNull();
});

test('clicking an in-DOM quote clears any pending off-page reveal so the earlier jump cannot hijack it', async () => {
  const baseTs = 1_700_000_000_000;
  const targetInDom = makeMsg('in_dom', 'idn_alice', 'Target already in DOM', baseTs);
  const offPageRef = makeMsg('off_page', 'idn_alice', 'Old off-page target', baseTs - 600_000);
  const { quoted } = stateMock();
  quoted.set(offPageRef.id, offPageRef);
  const replyOff = makeMsg('r_off', 'idn_bob', 'reply to off-page', baseTs + 1000, { replyToId: offPageRef.id });
  const replyIn = makeMsg('r_in', 'idn_bob', 'reply to in-dom', baseTs + 2000, { replyToId: targetInDom.id });

  const lookup = Promise.withResolvers<void>();
  contextRequest = lookup.promise;
  const scrolledIds: string[] = [];
  const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
  dom.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolledIds.push(this.id);
  };

  try {
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [targetInDom, replyOff, replyIn], hasMore: true, loading: false, fetchedAt: Date.now() });
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);

    // Click 1: quote pointing to off-page message (starts async jumpTo, sets revealing = 'off_page').
    dom.container.querySelector<HTMLButtonElement>('#m-r_off .reply-quote')!.click();
    await dom.flush();
    expect(jumpedTo).toEqual([['cnv_1', 'off_page']]);

    // Click 2: quote pointing to in-DOM message (must clear revealing = 'off_page').
    scrolledIds.length = 0;
    dom.container.querySelector<HTMLButtonElement>('#m-r_in .reply-quote')!.click();
    await dom.flush();
    expect(scrolledIds).toEqual(['m-in_dom']);

    // Now the earlier jumpTo resolves and mounts off_page: it must NOT scroll back to m-off_page!
    scrolledIds.length = 0;
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [offPageRef, targetInDom, replyOff, replyIn], hasMore: false, loading: false, fetchedAt: Date.now() });
    lookup.resolve();
    await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
    expect(scrolledIds).toEqual([]);
  } finally {
    contextRequest = undefined;
    dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
  }
});

test('Timeline does not show a new-message alert pill for messages sent by self while scrolled up', async () => {
  const baseTs = 1_700_000_000_000;
  const initial = [
    makeMsg('m1', 'idn_alice', 'Earlier message', baseTs),
    makeMsg('m2', 'idn_alice', 'Latest before scroll', baseTs + 1000),
  ];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: initial, hasMore: false, loading: false, fetchedAt: Date.now() });

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />);
  const scroller = dom.container.querySelector<HTMLElement>('.timeline-scroll')!;
  let top = 0;
  Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 2000, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });

  // Scroll up 80px (past the 40px bottom band, under JUMP_SHOW_PX = 200).
  top = -80;
  scroller.dispatchEvent(new Event('scroll'));
  await dom.flush();
  expect(dom.container.querySelector('.jump-latest')).toBeNull();

  // A message from self arrives (e.g. sent from another device or echoed after scrolling up): no new-message alert pill.
  const withSelf = [...initial, makeMsg('m3', 'idn_self', 'Sent by me', baseTs + 2000)];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: withSelf, hasMore: false, loading: false, fetchedAt: Date.now() });
  timelineChanged('c:cnv_1');
  flush();
  await dom.flush();
  expect(dom.container.querySelector('.jump-latest')).toBeNull();

  // A mixed batch of self + peer messages counts only the peer's message.
  const withMixed = [
    ...withSelf,
    makeMsg('m4', 'idn_self', 'Another self message', baseTs + 3000),
    makeMsg('m5', 'idn_alice', 'Reply from Alice', baseTs + 4000),
  ];
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: withMixed, hasMore: false, loading: false, fetchedAt: Date.now() });
  timelineChanged('c:cnv_1');
  flush();
  await dom.flush();
  const pill = dom.container.querySelector('.jump-latest.has-new');
  expect(pill?.textContent).toBe('1 new message');
});
