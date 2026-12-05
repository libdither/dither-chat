/** Add-account placeholders, form validation, tile grouping, and accounts-empty add availability. */
import { expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { NETWORKS } from '@dither-chat/protocol';
import { groupAddTiles, labelPlaceholder, validateChatAdd } from '../src/addaccount.ts';
import { stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { canAddAccount } = await import('../src/accountrows.ts');

test('labelPlaceholder uses matrix.org only for Matrix and sensible defaults elsewhere', () => {
  expect(labelPlaceholder('matrix')).toBe('matrix.org');
  expect(labelPlaceholder('discord')).toBe('main / alt');
  expect(labelPlaceholder('zulip')).toBe('work / community');
  expect(labelPlaceholder('mastodon')).toBe('mastodon.social');
  expect(labelPlaceholder('lemmy')).toBe('lemmy.world');
  for (const n of ['telegram', 'x', 'reddit', 'bluesky', 'substack', 'luma', 'partiful', 'patreon', 'signal', 'whatsapp'] as const) {
    expect(labelPlaceholder(n)).toBe('Personal');
  }
  for (const n of NETWORKS) {
    if (n !== 'matrix') expect(labelPlaceholder(n)).not.toBe('matrix.org');
  }
});

test('validateChatAdd enforces required fields and inline errors for Matrix, Zulip, and Calendar', () => {
  // Matrix: requires homeserver, userId (@user:server), and password.
  expect(validateChatAdd('matrix', { homeserver: 'https://matrix.org', fields: {} })).toEqual({ wrong: null, missing: true });
  expect(validateChatAdd('matrix', { homeserver: 'not-a-url', fields: { userId: '@ann:matrix.org', password: 'secret' } }).wrong).toMatch(/Homeserver/);
  expect(validateChatAdd('matrix', { homeserver: 'https://matrix.org', fields: { userId: 'ann', password: 'secret' } }).wrong).toMatch(/User ID/);
  expect(validateChatAdd('matrix', { homeserver: 'https://matrix.org', fields: { userId: '@ann:matrix.org', password: '' } })).toEqual({ wrong: null, missing: true });
  expect(validateChatAdd('matrix', { homeserver: 'https://matrix.org', fields: { userId: '@ann:matrix.org', password: 'secret' } })).toEqual({ wrong: null, missing: false });

  // Zulip: requires organization URL, email, and either an API key or password.
  expect(validateChatAdd('zulip', { fields: {} })).toEqual({ wrong: null, missing: true });
  expect(validateChatAdd('zulip', { fields: { server: 'chat.example.org', email: 'ann@example.org', apiKey: 'k123' } }).wrong).toMatch(/Organization URL/);
  expect(validateChatAdd('zulip', { fields: { server: 'https://chat.example.org', email: 'not-an-email', apiKey: 'k123' } }).wrong).toMatch(/Email/);
  expect(validateChatAdd('zulip', { fields: { server: 'https://chat.example.org', email: 'ann@example.org' } })).toEqual({ wrong: null, missing: true });
  expect(validateChatAdd('zulip', { fields: { server: 'https://chat.example.org', email: 'ann@example.org', apiKey: 'k123' } })).toEqual({ wrong: null, missing: false });
  expect(validateChatAdd('zulip', { fields: { server: 'https://chat.example.org', email: 'ann@example.org', password: 'pw' } })).toEqual({ wrong: null, missing: false });

  // Calendar: empty falls back to default, malformed URL reports inline error.
  expect(validateChatAdd('calendar', { calendarUrl: 'http://127.0.0.1:8470', fields: {} })).toEqual({ wrong: null, missing: false });
  expect(validateChatAdd('calendar', { calendarUrl: '', fields: {} })).toEqual({ wrong: null, missing: false });
  expect(validateChatAdd('calendar', { calendarUrl: 'ftp://example.org', fields: {} }).wrong).toMatch(/Address/);

  // Fieldless or optional-only networks pass without extra input.
  expect(validateChatAdd('discord', { fields: {} })).toEqual({ wrong: null, missing: false });
  expect(validateChatAdd('telegram', { fields: {} })).toEqual({ wrong: null, missing: false });
});

test('groupAddTiles categorizes every network and managed kind without dropping or duplicating any', () => {
  const managed: P.ManagedKindView[] = [
    { kind: 'proton', name: 'Proton Mail', interfaces: ['mail'], add: { blurb: '' }, manages: true },
    { kind: 'imap', name: 'Email (IMAP)', interfaces: ['mail'], add: { blurb: '' }, manages: false },
    { kind: 'github', name: 'GitHub', interfaces: ['notifications'], add: { blurb: '' }, manages: false },
  ];
  const groups = groupAddTiles(NETWORKS, managed);
  expect(groups.map((g) => g.label)).toEqual(['Chat', 'Email', 'Feeds & Social', 'Events & Tools']);

  const byGroup = Object.fromEntries(groups.map((g) => [g.label, g.tiles.map((t) => (t.kind === 'network' ? t.network : t.managed.kind))]));
  expect(byGroup['Chat']).toContain('discord');
  expect(byGroup['Chat']).toContain('zulip');
  expect(byGroup['Email']).toEqual(['proton', 'imap']);
  expect(byGroup['Feeds & Social']).toContain('x');
  expect(byGroup['Feeds & Social']).toContain('mastodon');
  expect(byGroup['Events & Tools']).toContain('luma');
  expect(byGroup['Events & Tools']).toContain('calendar');
  expect(byGroup['Events & Tools']).toContain('t3');
  expect(byGroup['Events & Tools']).toContain('github');

  const seenNetworks = groups.flatMap((g) => g.tiles).filter((t) => t.kind === 'network').map((t) => t.network);
  expect(seenNetworks.sort()).toEqual([...NETWORKS].sort());

  // Without mail kinds, the Email category is omitted.
  expect(groupAddTiles(NETWORKS, []).map((g) => g.label)).toEqual(['Chat', 'Feeds & Social', 'Events & Tools']);
});

test('canAddAccount reflects whether adding accounts is currently available', () => {
  expect(canAddAccount(null)).toBe(true);
  expect(canAddAccount(undefined)).toBe(true);
  expect(canAddAccount({ url: null, reachable: true })).toBe(true);
  expect(canAddAccount({ url: 'https://accounts.example.org' })).toBe(true);
  expect(canAddAccount({ url: 'https://accounts.example.org', reachable: false })).toBe(false);
});
