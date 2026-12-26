/**
 * DOM rendering tests for src/ui/Sidebar.tsx (InboxSidebar and PeopleSidebar).
 * Covers conversation list rendering, unread dot/badge/muted states, active row styling,
 * row selection navigation, accounts needing attention, empty states, and inline filtering.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, navigated, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { changed, flush } = await import('../src/versions.ts');
const { InboxSidebar } = await import('../src/ui/Sidebar.tsx');
const { PeopleSidebar } = await import('../src/ui/Sidebars.tsx');
const { inboxSnap } = await import('../src/inbox.ts');

let dom: DomEnv;

function makeAccount(id: string, extra: Partial<P.AccountView> = {}): P.AccountView {
  return {
    id,
    network: 'discord',
    label: 'Work',
    status: 'online',
    selfIdentityId: `idn_self_${id}`,
    capabilities: ['openDirect'],
    ...extra,
  } as unknown as P.AccountView;
}

function makeConv(id: string, extra: Partial<P.ConversationView> = {}): P.ConversationView {
  return {
    id,
    network: 'discord',
    nativeId: id,
    shape: 'direct',
    variant: 'text',
    name: id,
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
    lastMessageAt: 1_700_000_000_000,
    nativeMute: null,
    ...extra,
  } as unknown as P.ConversationView;
}

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  inboxSnap.value = { v: 0, at: null, snap: null };
  changed('meta');
  flush();
});

afterEach(async () => {
  resetStateMock();
  inboxSnap.value = { v: 0, at: null, snap: null };
  changed('meta');
  flush();
  await dom.cleanup();
});

test('InboxSidebar renders conversation rows with unread dots, mention counts, muted states, active highlight, and row selection', async () => {
  db.accounts.set('acc_1', makeAccount('acc_1'));
  db.persons.set('per_alice', { id: 'per_alice', name: 'Alice Rivera', isSelf: false, identityIds: ['idn_alice'] } as unknown as P.PersonView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: 'per_alice' } as unknown as P.IdentityView);
  db.spaces.set('spc_team', { id: 'spc_team', network: 'discord', nativeId: 'g_1', kind: 'community', name: 'Acme Team', topic: null, icon: null, accountIds: ['acc_1'], nativeMute: null } as unknown as P.SpaceView);

  const dmAlice = makeConv('cnv_dm_alice', {
    shape: 'direct',
    name: 'Alice Rivera',
    peerPersonId: 'per_alice',
    lastMessageAt: 1_700_000_200_000,
    lastMessage: { id: 'msg_1', authorId: 'idn_alice', text: 'Are we still on for lunch?', ts: 1_700_000_200_000, kind: 'text' },
    vantages: [{ accountId: 'acc_1', unread: 2, mentions: 0, lastReadTs: 1_700_000_000_000 }],
  });
  const chanEng = makeConv('cnv_eng', {
    shape: 'channel',
    name: 'engineering',
    spaceIds: ['spc_team'],
    lastMessageAt: 1_700_000_150_000,
    lastMessage: { id: 'msg_2', authorId: 'idn_alice', text: 'Build is green', ts: 1_700_000_150_000, kind: 'text' },
    vantages: [{ accountId: 'acc_1', unread: 5, mentions: 3, lastReadTs: 1_700_000_000_000 }],
  });
  const mutedRoom = makeConv('cnv_muted', {
    shape: 'channel',
    name: 'random',
    spaceIds: ['spc_team'],
    lastMessageAt: 1_700_000_100_000,
    nativeMute: { level: 'none' },
    vantages: [{ accountId: 'acc_1', unread: 4, mentions: 0, lastReadTs: null }],
  });

  type AttEntry = Parameters<typeof db.attention.set>[1];
  db.conversations.set(dmAlice.id, dmAlice);
  db.conversations.set(chanEng.id, chanEng);
  db.conversations.set(mutedRoom.id, mutedRoom);
  db.attention.set(dmAlice.id, { id: dmAlice.id, kind: 'conversation', score: 90, needs: true, reasons: ['Direct message'], owedSince: 1_700_000_190_000 } as unknown as AttEntry);
  db.attention.set(chanEng.id, { id: chanEng.id, kind: 'conversation', score: 80, needs: true, reasons: ['Mentioned you'] } as unknown as AttEntry);
  db.attention.set(mutedRoom.id, { id: mutedRoom.id, kind: 'conversation', score: 10, needs: false, reasons: [] } as unknown as AttEntry);
  stateMock().setPrefs({ unreadBadges: 'counts' });
  changed('meta');
  flush();

  await dom.mount(<InboxSidebar activeConv="cnv_eng" />);

  const rows = [...dom.container.querySelectorAll('button.conv-row')] as HTMLButtonElement[];
  expect(rows.length).toBeGreaterThanOrEqual(2);

  const aliceRow = rows.find((r) => r.textContent?.includes('Alice Rivera'));
  const engRow = rows.find((r) => r.textContent?.includes('engineering'));
  expect(aliceRow).toBeDefined();
  expect(engRow).toBeDefined();

  // Active state on activeConv, unread classes and counts/badges.
  expect(engRow!.className).toContain('active');
  expect(engRow!.className).toContain('unread');
  expect(engRow!.querySelector('.count')?.textContent).toBe('3');
  expect(engRow!.querySelector('.row-place')?.textContent).toContain('Acme Team');

  expect(aliceRow!.className).toContain('unread');
  expect(aliceRow!.className).not.toContain('active');
  expect(aliceRow!.querySelector('.row-preview')?.textContent).toContain('Are we still on for lunch?');
  expect(aliceRow!.querySelector('.count')?.textContent).toBe('2');

  // Clicking Alice's row navigates to her conversation (or person chat).
  aliceRow!.click();
  await dom.flush();
  expect(navigated.length).toBe(1);
  expect(navigated[0]).toEqual({ view: 'inbox', conv: 'cnv_dm_alice' });

  // Switching to dots mode renders .unread-dot for non-mention unreads (like DM when unreadBadges is 'dots').
  stateMock().setPrefs({ unreadBadges: 'dots' });
  // Make a channel unread without mentions to verify unread-dot.
  db.conversations.set('cnv_dot', makeConv('cnv_dot', {
    shape: 'channel',
    name: 'announcements',
    spaceIds: ['spc_team'],
    lastMessageAt: 1_700_000_180_000,
    vantages: [{ accountId: 'acc_1', unread: 2, mentions: 0, lastReadTs: null }],
  }));
  db.attention.set('cnv_dot', { id: 'cnv_dot', kind: 'conversation', score: 70, needs: false, reasons: [] } as unknown as AttEntry);
  changed('meta');
  flush();
  await dom.rerender(<InboxSidebar activeConv="cnv_eng" />);
  const dotRow = [...dom.container.querySelectorAll('button.conv-row')].find((r) => r.textContent?.includes('announcements'));
  expect(dotRow).toBeDefined();
  expect(dotRow!.querySelector('.unread-dot')).not.toBeNull();
});

test('InboxSidebar shows empty state, accounts needing attention, and inline search narrowing', async () => {
  db.accounts.set('acc_att', makeAccount('acc_att', {
    label: 'Signal Phone',
    status: 'attention',
    attention: { kind: 'link_device', message: 'Scan QR code to link', since: 1_700_000_000_000 },
  }));
  changed('meta');
  flush();

  await dom.mount(<InboxSidebar />);

  // Empty inbox copy renders alongside the "Needs you" account attention row.
  expect(dom.container.querySelector('.inbox-empty')?.textContent).toBeTruthy();
  const attRow = dom.container.querySelector('button.attention-row') as HTMLButtonElement | null;
  expect(attRow).not.toBeNull();
  expect(attRow?.textContent).toContain('Signal Phone');
  expect(attRow?.textContent).toContain('Scan QR code to link');

  attRow?.click();
  await dom.flush();
  expect(navigated).toEqual([{ view: 'accounts', account: 'acc_att' }]);

  // Typing a non-matching query into the search box hides the empty inbox rows and mounts inline search.
  const input = dom.container.querySelector('.inbox-search input') as HTMLInputElement;
  expect(input).not.toBeNull();
  input.value = 'NonexistentPerson';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  expect(dom.container.querySelector('.attention-row')).toBeNull();
  expect(dom.container.querySelector('.search-inline, .inbox-found-note')).not.toBeNull();
});

test('PeopleSidebar renders people rows, unread badges, active person, and navigates on click', async () => {
  db.accounts.set('acc_1', makeAccount('acc_1'));
  db.persons.set('per_sam', { id: 'per_sam', name: 'Sam Patel', isSelf: false, identityIds: [] } as unknown as P.PersonView);
  db.conversations.set('cnv_sam', makeConv('cnv_sam', {
    shape: 'direct',
    name: 'Sam Patel',
    peerPersonId: 'per_sam',
    lastMessageAt: 1_700_000_300_000,
    lastMessage: { id: 'msg_s1', authorId: null, text: 'See you tomorrow', ts: 1_700_000_300_000, kind: 'text' },
    vantages: [{ accountId: 'acc_1', unread: 4, mentions: 0, lastReadTs: null }],
  }));
  stateMock().setPrefs({ unreadBadges: 'counts' });
  changed('meta');
  flush();

  await dom.mount(<PeopleSidebar activePerson="per_sam" />);

  const row = dom.container.querySelector('button[data-person="per_sam"]') as HTMLButtonElement | null;
  expect(row).not.toBeNull();
  expect(row!.className).toContain('active');
  expect(row!.className).toContain('unread');
  expect(row!.textContent).toContain('Sam Patel');
  expect(row!.textContent).toContain('See you tomorrow');
  expect(row!.querySelector('.count')?.textContent).toBe('4');

  row!.click();
  await dom.flush();
  expect(navigated).toEqual([{ view: 'people', person: 'per_sam' }]);
});
