/**
 * DOM rendering tests for src/ui/Timeline.tsx.
 * Covers empty state, message rendering, author grouping rules, reply quotes + onReply callback,
 * edited markers, day/unread separators, start-of-history banner, and detached jump-to-latest UI.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, loadedTimelines, resetStateMock, selfIds, stateMock, timelines } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { changed, flush } = await import('../src/versions.ts');
const { Timeline } = await import('../src/ui/Timeline.tsx');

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
    ...extra,
  } as unknown as P.MessageView;
}

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  seedTimelineWorld();
});

afterEach(async () => {
  resetStateMock();
  changed('meta');
  flush();
  await dom.cleanup();
});

test('Timeline renders empty state and requests loadTimeline on mount', async () => {
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [], hasMore: false, loading: false });
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} firstUnreadTs={null} />);

  expect(loadedTimelines).toEqual(['c:cnv_1']);
  expect(dom.container.textContent).toContain('No messages yet');
});

test('Timeline groups consecutive same-author messages, breaks grouping on author change or reply, and renders edited/reply markers and separators', async () => {
  const baseTs = 1_700_000_000_000;
  const m1 = makeMsg('m1', 'idn_alice', 'First message from Alice', baseTs);
  const m2 = makeMsg('m2', 'idn_alice', 'Second quick follow-up', baseTs + 60_000, { editedTs: baseTs + 90_000 });
  const m3 = makeMsg('m3', 'idn_bob', 'Bob replying to Alice', baseTs + 120_000, { replyToId: 'm1', editedTs: baseTs + 130_000 });
  const m4 = makeMsg('m4', 'idn_bob', 'Bob replying again breaks grouping', baseTs + 150_000, { replyToId: 'm2' });

  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1, m2, m3, m4], hasMore: false, loading: false });

  const replied: P.MessageView[] = [];
  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={(m) => replied.push(m)} firstUnreadTs={baseTs + 100_000} />);

  // Start-of-history banner and day separator render.
  expect(dom.container.querySelector('.timeline-start')?.textContent).toContain('start of what dither-chat has stored');
  expect(dom.container.querySelectorAll('.day-sep').length).toBe(1);
  // Unread "New" divider appears before m3 (first unread message after firstUnreadTs).
  expect(dom.container.querySelector('.new-sep')?.textContent).toBe('New');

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

  // Clicking the hover Reply button calls onReply with that message.
  const replyBtn = el1.querySelector('button[title="Reply"]') as HTMLButtonElement | null;
  expect(replyBtn).not.toBeNull();
  replyBtn!.click();
  await dom.flush();
  expect(replied.map((m) => m.id)).toEqual(['m1']);
});

test('Timeline shows detached jump-to-latest banner when viewing older context', async () => {
  const m1 = makeMsg('m_old', 'idn_alice', 'Older message', 1_700_000_000_000);
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1], hasMore: true, loading: false, detached: true });

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} firstUnreadTs={null} />);

  const jumpBtn = dom.container.querySelector('button.jump-latest') as HTMLButtonElement | null;
  expect(jumpBtn).not.toBeNull();
  expect(jumpBtn?.getAttribute('data-detached')).toBe('1');
  expect(jumpBtn?.textContent).toContain('Older messages · Jump to latest');
});

test('Timeline keeps message actions keyboard-accessible with roving tabindex and accessible labels without Tab-order bloat', async () => {
  const baseTs = 1_700_000_000_000;
  const m1 = makeMsg('m1', 'idn_self', 'First own message', baseTs);
  const m2 = makeMsg('m2', 'idn_self', 'Grouped follow-up without author header', baseTs + 30_000);
  const m3 = makeMsg('m3', 'idn_alice', 'Alice replies', baseTs + 60_000);
  timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [m1, m2, m3], hasMore: false, loading: false });

  await dom.mount(<Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} firstUnreadTs={null} />);

  const rows = [...dom.container.querySelectorAll<HTMLElement>('.msg[id^="m-"]')];
  expect(rows.length).toBe(3);

  // Only one message row is in Tab order at a time (roving tabindex defaults to the newest message).
  expect(rows.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '-1', '0']);

  // Edit, Delete, Reply, Forward, and More expose accessible labels inside role="toolbar".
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
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const baseRule = css.match(/^\s*\.msg-actions\s*\{([^}]*)\}/m)?.[1] ?? '';
  expect(baseRule).toContain('display: none');
  expect(baseRule).toContain('z-index: calc(var(--z-base) + 1)');
  expect(css).toContain('.msg[data-msg-focus] > .msg-actions');
  expect(css).toContain('.msg:focus-visible > .msg-actions');
  expect(css).toContain('.msg:has(:focus-visible) > .msg-actions');
  expect(css).toContain('.menu-item:focus-visible');
});
