import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, asked, db, navigated, resetStateMock, route, stateMock } from './fixtures/state.ts';
import type { Route } from '../src/routes.ts';

mock.module('../src/state.ts', stateMock);

const {
  browserNavigation,
  createNavigation,
  NavigationProvider,
  NavigationScope,
  scopedOpener,
  scopedTreeOpener,
  useNavigation,
} = await import('../src/ui/navigation.tsx');
const { InboxSidebar } = await import('../src/ui/Sidebar.tsx');
const { SpaceSidebar } = await import('../src/ui/Sidebars.tsx');
const { ContextMenuLayer } = await import('../src/ui/ContextMenu.tsx');
const { closeMenu, contextMenu, openMenu } = await import('../src/ui/menuState.tsx');
const { PaletteHost } = await import('../src/ui/paletteOpen.tsx');
const { closePalette } = await import('../src/ui/Palette.tsx');
await import('../src/ui/PalettePages.tsx');
await import('../src/ui/menus.tsx');
await import('../src/ui/NextUnread.tsx');
const { PlaceKeys } = await import('../src/ui/PlaceKeys.tsx');
const { FindShortcut } = await import('../src/ui/SearchLazy.tsx');
const { NextUnreadKey } = await import('../src/ui/NextUnreadLazy.tsx');
const { default: SearchPane, SearchSidebarPane } = await import('../src/ui/Search.tsx');
const { ConversationDetails, PersonDetails } = await import('../src/ui/Details.tsx');
const { ConvHeader } = await import('../src/ui/timeline/header.tsx');
const { MessageItem } = await import('../src/ui/timeline/message.tsx');
const { inboxSnap } = await import('../src/inbox.ts');
const { rev, placesRev, metaRev } = await import('../src/versions.ts');

let dom: DomEnv;
let savedInnerW: PropertyDescriptor | undefined;
let savedInnerH: PropertyDescriptor | undefined;

function seedWorld() {
  db.accounts.set('acc1', {
    id: 'acc1',
    label: 'Work',
    network: 'discord',
    color: '#5865F2',
    status: 'online',
    attention: null,
    selfIdentityId: 'id_self',
    capabilities: ['openDirect', 'search'],
    liveView: false,
    demo: true,
    createdAt: 1,
    managedBy: { url: null, origin: 'self' },
  });
  db.identities.set('id_self', {
    id: 'id_self',
    network: 'discord',
    nativeId: 'self',
    handle: 'me',
    displayName: 'Me',
    avatar: null,
    personId: null,
    isBot: false,
  });
  db.identities.set('id_alex', {
    id: 'id_alex',
    network: 'discord',
    nativeId: 'alex',
    handle: 'alex',
    displayName: 'Alex',
    avatar: null,
    personId: 'per_alex',
    isBot: false,
  });
  db.persons.set('per_alex', {
    id: 'per_alex',
    name: 'Alex',
    avatar: null,
    identityIds: ['id_alex'],
    starred: false,
    nameSource: 'network',
    isSelf: false,
  });
  db.spaces.set('sp1', {
    id: 'sp1',
    network: 'discord',
    nativeId: 'sp1',
    kind: 'community',
    name: 'Design Guild',
    icon: null,
    accountIds: ['acc1'],
    topic: null,
    nativeMute: null,
  });
  const dm: P.ConversationView = {
    id: 'conv_dm',
    network: 'discord',
    nativeId: 'dm1',
    shape: 'direct',
    variant: 'text',
    name: 'Alex',
    topic: null,
    avatar: null,
    spaceIds: [],
    parentId: null,
    peerPersonId: 'per_alex',
    participantIds: ['id_self', 'id_alex'],
    encrypted: false,
    archived: false,
    nativeMute: null,
    lastMessageAt: 1000,
    lastMessage: {
      id: 'm1',
      authorId: 'id_alex',
      text: 'Can you review the layout?',
      kind: 'text',
      ts: 1000,
    },
    vantages: [{ accountId: 'acc1', unread: 2, mentions: 0, lastReadTs: null }],
  };
  const ch: P.ConversationView = {
    id: 'conv_chan',
    network: 'discord',
    nativeId: 'ch1',
    shape: 'channel',
    variant: 'text',
    name: 'general',
    topic: null,
    avatar: null,
    spaceIds: ['sp1'],
    parentId: null,
    peerPersonId: null,
    participantIds: ['id_self', 'id_alex'],
    encrypted: false,
    archived: false,
    nativeMute: null,
    lastMessageAt: 900,
    lastMessage: { id: 'm2', authorId: 'id_alex', text: 'Channel update', kind: 'text', ts: 900 },
    vantages: [{ accountId: 'acc1', unread: 0, mentions: 0, lastReadTs: null }],
  };
  const th1: P.ConversationView = {
    id: 'conv_th1',
    network: 'discord',
    nativeId: 'th1',
    shape: 'thread',
    variant: 'text',
    name: 'First topic',
    topic: null,
    avatar: null,
    spaceIds: ['sp1'],
    parentId: 'conv_chan',
    peerPersonId: null,
    participantIds: ['id_self', 'id_alex'],
    encrypted: false,
    archived: false,
    nativeMute: null,
    lastMessageAt: 950,
    lastMessage: { id: 'm3', authorId: 'id_alex', text: 'Thread one', kind: 'text', ts: 950 },
    vantages: [{ accountId: 'acc1', unread: 1, mentions: 0, lastReadTs: null }],
  };
  const th2: P.ConversationView = {
    id: 'conv_th2',
    network: 'discord',
    nativeId: 'th2',
    shape: 'thread',
    variant: 'text',
    name: 'Second topic',
    topic: null,
    avatar: null,
    spaceIds: ['sp1'],
    parentId: 'conv_chan',
    peerPersonId: null,
    participantIds: ['id_self', 'id_alex'],
    encrypted: false,
    archived: false,
    nativeMute: null,
    lastMessageAt: 960,
    lastMessage: { id: 'm4', authorId: 'id_alex', text: 'Thread two', kind: 'text', ts: 960 },
    vantages: [{ accountId: 'acc1', unread: 3, mentions: 0, lastReadTs: null }],
  };
  db.conversations.set(dm.id, dm);
  db.conversations.set(ch.id, ch);
  db.conversations.set(th1.id, th1);
  db.conversations.set(th2.id, th2);
  db.children.set('sp1', [{ parentId: 'sp1', childKind: 'conversation', childId: 'conv_chan', position: '0' }]);
  db.threads.set('conv_chan', ['conv_th1', 'conv_th2']);
  inboxSnap.value = { v: inboxSnap.value.v + 1, at: null, snap: null };
  rev.value++;
  placesRev.value++;
  metaRev.value++;
}

function makeRecorder(initial: Route = { view: 'inbox' }) {
  let current: Route = initial;
  const calls: { route: Route; replace?: boolean }[] = [];
  const waiters: ((r: Route) => void)[] = [];
  const nav = createNavigation({
    go: (r, replace) => {
      current = r;
      calls.push({ route: r, replace });
      while (waiters.length) waiters.shift()!(r);
    },
    currentRoute: () => current,
  });
  const nextCall = () => new Promise<Route>((resolve) => waiters.push(resolve));
  return { nav, calls, nextCall, setCurrent: (r: Route) => { current = r; } };
}

beforeEach(() => {
  dom = createDom();
  savedInnerW = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth');
  savedInnerH = Object.getOwnPropertyDescriptor(globalThis, 'innerHeight');
  Object.defineProperty(globalThis, 'innerWidth', { value: 1200, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'innerHeight', { value: 800, configurable: true, writable: true });
  resetStateMock();
  closeMenu();
  closePalette();
  seedWorld();
});

afterEach(async () => {
  closeMenu();
  closePalette();
  await dom.cleanup();
  if (savedInnerW) Object.defineProperty(globalThis, 'innerWidth', savedInnerW);
  else delete (globalThis as Record<string, unknown>).innerWidth;
  if (savedInnerH) Object.defineProperty(globalThis, 'innerHeight', savedInnerH);
  else delete (globalThis as Record<string, unknown>).innerHeight;
});

test('createNavigation routes derived helpers through an overridden go() and composes partial overrides', () => {
  const { nav, calls } = makeRecorder({ view: 'inbox' });
  const dm = db.conversations.get('conv_dm')!;

  nav.openConv(dm);
  nav.openMessage('conv_dm', 'm1');
  nav.openProfile('id_alex');
  nav.openAbout('space', 'sp1');
  nav.back({ view: 'inbox' });

  expect(calls.map((c) => c.route)).toEqual([
    { view: 'inbox', conv: 'conv_dm' },
    { view: 'inbox', conv: 'conv_dm', msg: 'm1' },
    { view: 'profile', person: 'per_alex' },
    { view: 'profile', space: 'sp1' },
    { view: 'inbox' },
  ]);
  expect(navigated).toEqual([]);

  // Overriding only openConv delegates everything else to parent.
  const openedConvs: string[] = [];
  const child = createNavigation({ openConv: (c) => openedConvs.push(c.id) }, nav);
  child.openConv(dm);
  child.openAbout('conversation', 'conv_dm');
  expect(openedConvs).toEqual(['conv_dm']);
  expect(calls[calls.length - 1]?.route).toEqual({ view: 'profile', conv: 'conv_dm' });
});

test('scopedOpener and scopedTreeOpener keep references stable per scope without colliding across panes', () => {
  const left = makeRecorder();
  const right = makeRecorder();
  const l1 = scopedOpener(left.nav, 'inbox:conv_dm', () => left.nav.go({ view: 'inbox', conv: 'conv_dm' }));
  const l2 = scopedOpener(left.nav, 'inbox:conv_dm', () => left.nav.go({ view: 'inbox', conv: 'conv_dm' }));
  const r1 = scopedOpener(right.nav, 'inbox:conv_dm', () => right.nav.go({ view: 'inbox', conv: 'conv_dm' }));
  expect(l1).toBe(l2);
  expect(l1).not.toBe(r1);

  l1();
  r1();
  expect(left.calls.map((c) => c.route)).toEqual([{ view: 'inbox', conv: 'conv_dm' }]);
  expect(right.calls.map((c) => c.route)).toEqual([{ view: 'inbox', conv: 'conv_dm' }]);

  const tl1 = scopedTreeOpener(left.nav, 'space:sp1', (c) => left.nav.go({ view: 'space', space: 'sp1', conv: c.id }));
  const tl2 = scopedTreeOpener(left.nav, 'space:sp1', (c) => left.nav.go({ view: 'space', space: 'sp1', conv: c.id }));
  const tr1 = scopedTreeOpener(right.nav, 'space:sp1', (c) => right.nav.go({ view: 'space', space: 'sp1', conv: c.id }));
  expect(tl1).toBe(tl2);
  expect(tl1).not.toBe(tr1);
});

test('two side-by-side InboxSidebars route clicks, context menus, and preview reads independently', async () => {
  const left = makeRecorder({ view: 'inbox' });
  const right = makeRecorder({ view: 'inbox' });

  await dom.mount(
    <>
      <NavigationScope value={left.nav} class="pane-left">
        <InboxSidebar />
      </NavigationScope>
      <NavigationScope value={right.nav} class="pane-right">
        <InboxSidebar />
      </NavigationScope>
      <ContextMenuLayer />
    </>,
  );

  const leftRow = dom.container.querySelector<HTMLButtonElement>('.pane-left [data-row="conv_dm"]')!;
  const rightRow = dom.container.querySelector<HTMLButtonElement>('.pane-right [data-row="conv_dm"]')!;
  expect(leftRow).toBeTruthy();
  expect(rightRow).toBeTruthy();

  // Clicking the left row navigates the left pane; clicking the right row previews in the right pane.
  leftRow.click();
  expect(left.calls.map((c) => c.route)).toEqual([{ view: 'inbox', conv: 'conv_dm' }]);
  expect(right.calls).toEqual([]);
  expect(navigated).toEqual([]);

  rightRow.click();
  expect(right.calls.map((c) => c.route)).toEqual([{ view: 'inbox', conv: 'conv_dm' }]);
  expect(left.calls).toHaveLength(1);
  // Previewing does not trigger mark-read API calls or touch the global browser route.
  expect(asked).toEqual([]);
  expect(navigated).toEqual([]);

  // Context menu opened from the right pane routes its actions through right.nav.
  rightRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await dom.flush();
  // Lazy menus.tsx load resolves on microtask/promise; wait deterministically via flush.
  await dom.flush();
  expect(contextMenu.value).toBeTruthy();
  expect(contextMenu.value?.nav).toBe(right.nav);
  const profileItem = [...dom.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Profile'));
  expect(profileItem).toBeTruthy();
  profileItem!.click();
  await dom.flush();
  expect(right.calls.map((c) => c.route)).toEqual([
    { view: 'inbox', conv: 'conv_dm' },
    { view: 'profile', person: 'per_alex' },
  ]);
  expect(left.calls).toHaveLength(1);

  // Context menu opened from the left pane routes its actions through left.nav.
  leftRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  await dom.flush();
  const searchItem = [...dom.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Search in'));
  expect(searchItem).toBeTruthy();
  searchItem!.click();
  await dom.flush();
  expect(left.calls.map((c) => c.route)).toEqual([
    { view: 'inbox', conv: 'conv_dm' },
    { view: 'search', q: 'in:conv_dm' },
  ]);
  expect(right.calls).toHaveLength(2);
});

test('root-mounted ContextMenuLayer provides the originating pane Navigation to custom row renderers', async () => {
  const preview = makeRecorder();
  function CustomMenuRow() {
    const nav = useNavigation();
    return (
      <button class="custom-menu-nav" onClick={() => nav.go({ view: 'settings' })}>
        Go settings
      </button>
    );
  }
  await dom.mount(
    <>
      <NavigationScope value={preview.nav} class="pane-preview">
        <button
          class="trigger"
          onClick={(e) => openMenu({ x: 5, y: 5 }, { items: [{ kind: 'row', render: () => <CustomMenuRow /> }] }, e.currentTarget)}
        >
          Open
        </button>
      </NavigationScope>
      <ContextMenuLayer />
    </>,
  );

  dom.container.querySelector<HTMLButtonElement>('.trigger')!.click();
  await dom.flush();
  dom.container.querySelector<HTMLButtonElement>('.custom-menu-nav')!.click();
  expect(preview.calls.map((c) => c.route)).toEqual([{ view: 'settings' }]);
  expect(navigated).toEqual([]);
});

test('global keyboard shortcuts (Ctrl+F, Ctrl+Shift+2, N, Ctrl+K) follow the focused navigation scope', async () => {
  const left = makeRecorder({ view: 'inbox', conv: 'conv_dm' });
  const right = makeRecorder({ view: 'space', space: 'sp1', conv: 'conv_th1' });

  await dom.mount(
    <>
      <NavigationScope value={left.nav} class="pane-left">
        <button class="focus-left">Left</button>
      </NavigationScope>
      <NavigationScope value={right.nav} class="pane-right">
        <button class="focus-right">Right</button>
      </NavigationScope>
      <FindShortcut />
      <PlaceKeys />
      <NextUnreadKey />
      <PaletteHost />
    </>,
  );

  const leftBtn = dom.container.querySelector<HTMLButtonElement>('.focus-left')!;
  const rightBtn = dom.container.querySelector<HTMLButtonElement>('.focus-right')!;

  // Ctrl+F in left pane searches in left's active conversation while keeping it open on split desktop.
  leftBtn.focus();
  leftBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(left.calls.map((c) => c.route)).toEqual([{ view: 'search', q: 'in:conv_dm', conv: 'conv_dm' }]);
  expect(right.calls).toEqual([]);

  // Ctrl+Shift+2 in right pane navigates right pane to People.
  rightBtn.focus();
  rightBtn.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  expect(right.calls.map((c) => c.route)).toEqual([{ view: 'people' }]);

  // Restore right pane to thread 1 and press N: jumps to thread 2 in right pane.
  right.setCurrent({ view: 'space', space: 'sp1', conv: 'conv_th1' });
  const nextRoute = right.nextCall();
  rightBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }));
  expect(await nextRoute).toEqual({ view: 'space', space: 'sp1', conv: 'conv_th2' });

  // Ctrl+K while focused in left pane captures left.nav for the root-mounted Palette.
  leftBtn.focus();
  leftBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
  await dom.flush();
  await dom.flush();
  const settingsOpt = [...dom.container.querySelectorAll<HTMLButtonElement>('.palette button')].find((b) => b.textContent?.includes('Settings'));
  expect(settingsOpt).toBeTruthy();
  settingsOpt!.click();
  await dom.flush();
  expect(left.calls[left.calls.length - 1]?.route).toEqual({ view: 'settings' });
  expect(navigated).toEqual([]);
});

test('two side-by-side SpaceSidebars and SearchPane route clicks through their own Navigation scopes', async () => {
  const left = makeRecorder({ view: 'space', space: 'sp1' });
  const right = makeRecorder({ view: 'space', space: 'sp1' });
  answers.set('/api/search?q=layout&context=1', () => ({
    hits: [
      {
        message: {
          id: 'm1',
          conversationId: 'conv_dm',
          network: 'discord',
          nativeId: 'm1',
          authorId: 'id_alex',
          body: 'Can you review the layout?',
          kind: 'text',
          ts: 1000,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: 'Can you review the \u0001layout\u0002?',
      },
    ],
    top: [],
    people: [{ id: 'id_alex', match: 'Alex' }],
    identities: [],
    next: null,
  }));

  await dom.mount(
    <>
      <NavigationScope value={left.nav} class="space-left">
        <SpaceSidebar spaceId="sp1" />
      </NavigationScope>
      <NavigationScope value={right.nav} class="space-right">
        <SpaceSidebar spaceId="sp1" />
      </NavigationScope>
      <NavigationProvider value={right.nav}>
        <SearchPane q="layout" />
      </NavigationProvider>
    </>,
  );

  // SpaceSidebar channel clicks stay isolated per pane.
  dom.container.querySelector<HTMLButtonElement>('.space-left button.chan')!.click();
  dom.container.querySelector<HTMLButtonElement>('.space-right button.chan')!.click();
  expect(left.calls.map((c) => c.route)).toEqual([{ view: 'space', space: 'sp1', conv: 'conv_chan' }]);
  expect(right.calls.map((c) => c.route)).toEqual([{ view: 'space', space: 'sp1', conv: 'conv_chan' }]);

  // SearchPane hit, person hit, and back button route through right.nav.
  await dom.flush();
  const hit = dom.container.querySelector<HTMLButtonElement>('.search-hit');
  expect(hit).toBeTruthy();
  hit!.click();
  dom.container.querySelector<HTMLButtonElement>('.search-place')?.click();
  dom.container.querySelector<HTMLButtonElement>('.search-back')!.click();
  expect(right.calls.slice(1).map((c) => c.route)).toEqual([
    { view: 'inbox', conv: 'conv_dm', msg: 'm1' },
    { view: 'profile', person: 'per_alex' },
    { view: 'inbox' },
  ]);
  expect(navigated).toEqual([]);
});

test('switching NavigationProvider value above memoized rows routes subsequent clicks to the new scope', async () => {
  const first = makeRecorder();
  const second = makeRecorder();

  await dom.mount(
    <NavigationProvider value={first.nav}>
      <InboxSidebar />
    </NavigationProvider>,
  );
  dom.container.querySelector<HTMLButtonElement>('[data-row="conv_dm"]')!.click();
  expect(first.calls).toHaveLength(1);
  expect(second.calls).toHaveLength(0);

  await dom.rerender(
    <NavigationProvider value={second.nav}>
      <InboxSidebar />
    </NavigationProvider>,
  );
  dom.container.querySelector<HTMLButtonElement>('[data-row="conv_dm"]')!.click();
  expect(first.calls).toHaveLength(1);
  expect(second.calls).toHaveLength(1);
  expect(browserNavigation).not.toBe(second.nav);
});

test('split SearchPane highlights activeMsg, preserves focus on mount, and scopes Ctrl+F per pane', async () => {
  const split = makeRecorder({ view: 'search', q: 'layout', conv: 'conv_dm', msg: 'm1' });
  answers.set('/api/search?q=layout&context=1', () => ({
    hits: [
      {
        message: {
          id: 'm1',
          conversationId: 'conv_dm',
          network: 'discord',
          nativeId: 'm1',
          authorId: 'id_alex',
          body: 'Can you review the layout?',
          kind: 'text',
          ts: 1000,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: 'Can you review the \u0001layout\u0002?',
      },
      {
        message: {
          id: 'm2',
          conversationId: 'conv_chan',
          network: 'discord',
          nativeId: 'm2',
          authorId: 'id_alex',
          body: 'Layout notes in general',
          kind: 'text',
          ts: 900,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: '\u0001Layout\u0002 notes in general',
      },
    ],
    top: [],
    people: [],
    identities: [],
    next: null,
  }));

  // Render an existing center button outside the sidebar scope and focus it before mounting sidebar SearchPane.
  await dom.mount(
    <>
      <FindShortcut />
      <button class="center-focus">Center chat</button>
    </>,
  );
  const centerBtn = dom.container.querySelector<HTMLButtonElement>('.center-focus')!;
  centerBtn.focus();
  expect(document.activeElement).toBe(centerBtn);

  await dom.rerender(
    <>
      <FindShortcut />
      <NavigationScope value={split.nav} class="sidebar-inner">
        <SearchPane q="layout" sidebar activeMsg="m1" />
      </NavigationScope>
      <button class="center-focus">Center chat</button>
    </>,
  );
  await dom.flush();

  // Sidebar search does not steal focus from the center pane on mount.
  expect(dom.container.querySelector('.search-pane.search-sidebar')).toBeTruthy();
  const activeHit = dom.container.querySelector<HTMLButtonElement>('[data-hit="m1"]');
  const otherHit = dom.container.querySelector<HTMLButtonElement>('[data-hit="m2"]');
  expect(activeHit?.classList.contains('active')).toBe(true);
  expect(activeHit?.getAttribute('aria-current')).toBe('true');
  expect(otherHit?.classList.contains('active')).toBe(false);
  expect(otherHit?.getAttribute('aria-current')).toBeNull();
  expect(document.activeElement).not.toBe(dom.container.querySelector('.search-pane .search-main input'));

  // Clicking the second hit routes through the split scope.
  otherHit!.click();
  expect(split.calls.map((c) => c.route)).toEqual([{ view: 'search', q: 'layout', conv: 'conv_chan', msg: 'm2' }]);

  // Ctrl+F while focused inside the sidebar scope focuses the sidebar search input instead of navigating away.
  otherHit!.focus();
  otherHit!.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  const searchInput = dom.container.querySelector<HTMLInputElement>('.search-pane .search-main input')!;
  expect(document.activeElement).toBe(searchInput);
  expect(navigated).toEqual([]);

  // Interacting outside the NavigationScope resets the active scope so Ctrl+F falls back to browserNavigation.
  const center = dom.container.querySelector<HTMLButtonElement>('.center-focus')!;
  center.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  center.focus();
  center.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(navigated).toEqual([{ view: 'search', q: '' }]);
});

test('ConversationDetails, PersonDetails, ConvHeader, and MessageItem route clicks through NavigationProvider', async () => {
  const scoped = makeRecorder({ view: 'space', space: 'sp1', conv: 'conv_chan' });
  const ch = db.conversations.get('conv_chan')!;
  const th1 = db.conversations.get('conv_th1')!;
  const msg: P.MessageView = {
    id: 'm_tl',
    conversationId: 'conv_chan',
    network: 'discord',
    nativeId: 'm_tl',
    authorId: 'id_alex',
    body: 'See the thread below',
    kind: 'text',
    ts: 1000,
    editedTs: null,
    replyToId: null,
    threadId: null,
    mentionsSelf: false,
    deleted: false,
    triage: null,
    attachments: [],
    embeds: [],
    reactions: [],
    seenVia: ['acc1'],
  };

  await dom.mount(
    <NavigationProvider value={scoped.nav}>
      <ConvHeader c={ch} />
      <MessageItem
        m={msg}
        opened
        grouped={false}
        onReply={() => {}}
        onQuote={() => {}}
        highlight={false}
        target={null}
        thread={th1}
        pictures="mosaic"
      />
      <ConversationDetails convId="conv_chan" />
      <PersonDetails personId="per_alex" />
    </NavigationProvider>,
  );

  // Header name, search-here, and crumb.
  dom.container.querySelector<HTMLButtonElement>('.conv-head-name')!.click();
  dom.container.querySelector<HTMLButtonElement>('[data-track="search here"]')!.click();
  dom.container.querySelector<HTMLButtonElement>('[data-track="crumb (community)"]')!.click();

  // Timeline message author and thread chip.
  dom.container.querySelector<HTMLElement>('.msg-author')!.click();
  dom.container.querySelector<HTMLButtonElement>('.thread-chip')!.click();

  // Details about button and PersonDetails full profile + DM chat row.
  dom.container.querySelector<HTMLButtonElement>('.det-about')!.click();
  const fullProfile = [...dom.container.querySelectorAll<HTMLButtonElement>('.details button')].find((b) =>
    b.textContent?.includes('Full profile'),
  );
  expect(fullProfile).toBeTruthy();
  fullProfile!.click();

  expect(scoped.calls.map((c) => c.route)).toEqual([
    { view: 'profile', conv: 'conv_chan' },
    { view: 'search', q: 'in:conv_chan', conv: 'conv_chan' },
    { view: 'space', space: 'sp1' },
    { view: 'profile', person: 'per_alex' },
    { view: 'space', space: 'sp1', conv: 'conv_th1' },
    { view: 'profile', conv: 'conv_chan' },
    { view: 'profile', person: 'per_alex' },
  ]);
  expect(navigated).toEqual([]);
});

test('SearchSidebarPane focuses search on fresh open, switches hits in place, preserves open chat on filter edits, and leaves search on Back', async () => {
  route.value = { view: 'search', q: 'layout' };
  answers.set('/api/search?q=layout&context=1', () => ({
    hits: [
      {
        message: {
          id: 'm1',
          conversationId: 'conv_dm',
          network: 'discord',
          nativeId: 'm1',
          authorId: 'id_alex',
          body: 'Can you review the layout?',
          kind: 'text',
          ts: 1000,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: 'Can you review the \u0001layout\u0002?',
      },
      {
        message: {
          id: 'm2',
          conversationId: 'conv_chan',
          network: 'discord',
          nativeId: 'm2',
          authorId: 'id_alex',
          body: 'Layout notes in general',
          kind: 'text',
          ts: 900,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: '\u0001Layout\u0002 notes in general',
      },
    ],
    top: [],
    people: [],
    identities: [],
    next: null,
  }));

  await dom.mount(<SearchSidebarPane q="layout" />);
  await dom.flush();

  // Opening Search in the sidebar without a deep-linked activeMsg focuses the search box right away.
  expect(document.activeElement).toBe(dom.container.querySelector('.search-pane .search-main input'));

  // Clicking a hit opens it beside the search sidebar in place.
  dom.container.querySelector<HTMLButtonElement>('[data-hit="m2"]')!.click();
  expect(navigated[0]).toEqual({ view: 'search', q: 'layout', conv: 'conv_chan', msg: 'm2' });

  // Clearing the query keeps the currently opened conversation visible in the center pane.
  dom.container.querySelector<HTMLButtonElement>('.search-clear')!.click();
  expect(navigated[1]).toEqual({ view: 'search', q: '', conv: 'conv_chan', msg: 'm2' });

  // Back leaves Search, falling back to inbox beside the open conversation when opened directly.
  dom.container.querySelector<HTMLButtonElement>('.search-back')!.click();
  expect(navigated[2]).toEqual({ view: 'inbox', conv: 'conv_chan' });

  // Back with no open conversation falls back to inbox.
  route.value = { view: 'search', q: 'layout' };
  dom.container.querySelector<HTMLButtonElement>('.search-back')!.click();
  expect(navigated[3]).toEqual({ view: 'inbox' });
});

test('InboxSidebar renders unified Search results inline, upgrades in place on Enter, and routes hits via Navigation', async () => {
  const scoped = makeRecorder({ view: 'inbox' });
  const page = () => ({
    hits: [
      {
        message: {
          id: 'm1',
          conversationId: 'conv_dm',
          network: 'discord',
          nativeId: 'm1',
          authorId: 'id_alex',
          body: 'Can you review the layout?',
          kind: 'text',
          ts: 1000,
          attachments: [],
          embeds: [],
          reactions: [],
          seenVia: ['acc1'],
        },
        snippet: 'Can you review the \u0001layout\u0002?',
      },
    ],
    top: [],
    people: [],
    identities: [],
    next: null,
  });
  answers.set('/api/search?q=layout&context=1&typing=1', page);
  answers.set('/api/search?q=layout&context=1', page);

  await dom.mount(
    <NavigationProvider value={scoped.nav}>
      <InboxSidebar activeMsg="m1" />
    </NavigationProvider>,
  );

  // Typing mounts the compact search control bar (Kind, Sort, Filter) and hits right inside Inbox (no pills or empty-name spacer).
  const input = dom.container.querySelector<HTMLInputElement>('.inbox-search input')!;
  input.value = 'layout';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  await dom.flush();
  expect(dom.container.querySelector('.search-inline')).toBeTruthy();
  expect(dom.container.querySelector('.search-inline [data-ctl="kind"]')?.textContent?.trim()).toBe('All');
  expect(dom.container.querySelector('.search-inline [data-ctl="filters"]')).toBeTruthy();
  expect(dom.container.querySelector('.search-inline .search-active')).toBeNull();
  expect(dom.container.querySelector('.inbox-found-none')).toBeNull();
  const hit = dom.container.querySelector<HTMLButtonElement>('.search-inline [data-hit="m1"]');
  expect(hit?.classList.contains('active')).toBe(true);
  expect(hit?.getAttribute('aria-current')).toBe('true');

  // Clicking Filter opens the filter popover and toggling Mentions me reveals only that active filter tag.
  dom.container.querySelector<HTMLButtonElement>('.search-inline [data-ctl="filters"]')!.click();
  await dom.flush();
  expect(dom.container.querySelector('.search-chip-pop')).toBeTruthy();
  const mentionsBtn = [...dom.container.querySelectorAll<HTMLButtonElement>('.search-chip-pop .search-pick-row')].find((b) =>
    b.textContent?.includes('Mentions me'),
  );
  mentionsBtn!.click();
  await dom.flush();
  expect(dom.container.querySelector('.search-inline .search-tag')?.textContent).toContain('Mentions me');
  dom.container.querySelector<HTMLButtonElement>('.search-inline .search-tag-x')!.click();
  await dom.flush();
  expect(dom.container.querySelector('.search-inline .search-active')).toBeNull();

  // Pressing Enter upgrades to a full search (no typing=1) IN PLACE without navigating away from Inbox.
  input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await dom.flush();
  await dom.flush();
  expect(asked).toContain('/api/search?q=layout&context=1');
  expect(scoped.calls).toEqual([]);
  expect(navigated).toEqual([]);

  // Clicking a hit opens it via the scoped Navigation without leaving the inline search.
  dom.container.querySelector<HTMLButtonElement>('.search-inline [data-hit="m1"]')!.click();
  expect(scoped.calls.map((c) => c.route)).toEqual([{ view: 'inbox', conv: 'conv_dm', msg: 'm1' }]);
  expect(navigated).toEqual([]);

  // Clear inboxQuery so subsequent tests start with an empty inbox search box.
  dom.container.querySelector<HTMLButtonElement>('.inbox-search .search-clear')?.click();
  await dom.flush();
});
