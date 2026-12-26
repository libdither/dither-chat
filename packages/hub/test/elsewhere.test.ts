import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { chatElsewhere, scoreElsewhere } from '../src/elsewhere.ts';
import { Store, type AccountRow } from '../src/store.ts';

// Unified elsewhere (docs/chats.md "Elsewhere"): scoring groups, channels, multi-person email threads and public posts.
let dir: string;
let store: Store;
let d: AccountRow;
let x: AccountRow;
let alice: string;
const NOW = 1_000 * 86_400_000;
const H = 3_600_000;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dither-elsewhere-'));
  store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  d = store.createAccount({ network: 'discord', label: 'd', color: '#000', adapter: 'discord' });
  x = store.createAccount({ network: 'x', label: 'x', color: '#111', adapter: 'x' });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'me', displayName: 'Me', isSelf: true } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'al', displayName: 'Alice', contact: true } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'bob', displayName: 'Bob' } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'carol', displayName: 'Carol' } });
  store.ingest(x, { t: 'identity', identity: { nativeId: 'xme', displayName: 'Me', isSelf: true } });
  store.ingest(x, { t: 'identity', identity: { nativeId: 'xal', displayName: 'Alice' } });
  const dAlice = store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', hubId('idn', 'discord', 'al'))!.person_id;
  const xAlice = store.ensurePerson(hubId('idn', 'x', 'xal'));
  store.mergePersons(dAlice, xAlice);
  alice = dAlice;

  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['al', 'me'] } });
  // Small 3-person group
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'crew', shape: 'group', name: 'Crew', participants: ['al', 'bob', 'me'] } });
  // Big channel
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'big', shape: 'channel', name: 'general' } });
  // Public posts on X
  store.ingest(x, { t: 'conversation', conversation: { nativeId: 'posts:xme', shape: 'channel', variant: 'posts', name: 'Posts' } });
  store.ingest(x, { t: 'conversation', conversation: { nativeId: 'feed', shape: 'channel', variant: 'feed', name: 'Notifications' } });

  const msg = (acc: AccountRow, nativeId: string, conversation: string, author: string, ts: number, body: string, extra = {}) =>
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts, body, ...extra } });

  msg(d, 'd1', 'dm', 'al', NOW - 10 * H, 'hey');
  // You and Alice are talking in Crew: you answer her with a question, and she replies right after (high continuation -> awaits).
  msg(d, 'c_pre', 'crew', 'al', NOW - 9.2 * H, 'weekend plans?');
  msg(d, 'c0', 'crew', 'me', NOW - 9 * H, 'anyone up for climbing?');
  msg(d, 'c1', 'crew', 'al', NOW - 8 * H, 'me! bringing ropes');
  // In #general: an unrelated broadcast and a direct mention.
  msg(d, 'g1', 'big', 'al', NOW - 6 * H, 'release notes are up');
  msg(d, 'g2', 'big', 'al', NOW - 5 * H, 'ping @me', { mentionsSelf: true });
  // In X posts: a public post (compacted) and a reply notification to you (relevant).
  msg(x, 'xp1', 'posts:xme', 'xal', NOW - 4 * H, 'shipping the new build tonight');
  msg(x, 'xf1', 'feed', 'xal', NOW - 3 * H, '', { extra: { feed: { type: 'reply', post: { id: 'p1', text: 'totally agree with this!' } } } });
  msg(d, 'd2', 'dm', 'me', NOW - 2 * H, 'nice');
});

afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('scoreElsewhere separates small groups, large channels, continuations, email size and feeds', () => {
  // Small 3-person group you engage with -> relevant
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'group', members: 3, readAffinity: 0.4 }).tier).toBe('relevant');
  // Big busy channel where you rarely engage -> all (compacted)
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'channel', msgsPerDay: 80, wroteRecently: true }).tier).toBe('all');
  // Channel you read daily -> active
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'channel', readAffinity: 0.75, msgsPerDay: 10 }).tier).toBe('active');
  // Channel where you were just talking (high continuationScore) -> relevant
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'channel', continuation: 0.65 }).tier).toBe('relevant');
  // Explicit reply to someone else in a channel stays low
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'channel', continuation: 0.04, replyElsewhere: true }).tier).toBe('all');
  // 3-person email thread (To:) -> relevant; 25-person Cc: blast -> all
  expect(scoreElsewhere({ placeKind: 'mail-thread', shape: 'thread', members: 3, emailTo: true, emailToCount: 2 }).tier).toBe('relevant');
  expect(scoreElsewhere({ placeKind: 'mail-thread', shape: 'thread', members: 25, emailTo: false }).tier).toBe('all');
  // Public feed post -> all (compacted); reply to your post -> relevant
  expect(scoreElsewhere({ placeKind: 'feed', shape: 'posts' }).tier).toBe('all');
  expect(scoreElsewhere({ placeKind: 'feed', shape: 'feed', feedType: 'reply' }).tier).toBe('relevant');
  expect(scoreElsewhere({ placeKind: 'feed', shape: 'follow', followedPost: true }).tier).toBe('relevant');
  // Muted small group stays compacted unless directly mentioning/replying to you
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'group', members: 3, rule: 'mute' }).tier).toBe('all');
  expect(scoreElsewhere({ placeKind: 'conversation', shape: 'group', members: 3, rule: 'mute', mentionsMe: true }).tier).toBe('relevant');
});

test('chatElsewhere scores groups, channels, continuations and public feed posts together', () => {
  const items = chatElsewhere(store, alice, 0, Number.MAX_SAFE_INTEGER, { now: NOW });
  const byNative = new Map(items.map((e) => [store.one<{ native_id: string }>('SELECT native_id FROM message WHERE id = ?', e.messageId)!.native_id, e]));
  // Never the DM itself, never your own messages
  expect(byNative.has('d1')).toBe(false);
  expect(byNative.has('c0')).toBe(false);
  // Crew continuation right after your question -> relevant & awaits
  expect(byNative.get('c1')).toMatchObject({ placeKind: 'conversation', tier: 'relevant', awaits: true });
  // Unrelated broadcast in #general -> all (compacted), not awaiting
  expect(byNative.get('g1')).toMatchObject({ placeKind: 'conversation', tier: 'all', awaits: false });
  // Direct mention in #general -> relevant & awaits
  expect(byNative.get('g2')).toMatchObject({ placeKind: 'conversation', tier: 'relevant', awaits: true, why: 'mention' });
  // X public post -> feed, all (compacted), excerpt present
  expect(byNative.get('xp1')).toMatchObject({ placeKind: 'feed', network: 'x', title: 'X posts', tier: 'all', awaits: false });
  // X reply notification -> feed, relevant & awaits, excerpt synthesized from feed item
  expect(byNative.get('xf1')).toMatchObject({ placeKind: 'feed', network: 'x', tier: 'relevant', awaits: true });
  expect(byNative.get('xf1')!.excerpt).toContain('totally agree');

  // Answering in Crew clears its awaits
  store.ingest(d, { t: 'message', message: { nativeId: 'c2', conversation: 'crew', author: 'me', ts: NOW - H, body: 'sweet' } });
  const after = chatElsewhere(store, alice, 0, Number.MAX_SAFE_INTEGER, { now: NOW });
  const c1After = after.find((e) => e.messageId === byNative.get('c1')!.messageId)!;
  expect(c1After.awaits).toBe(false);
});

test('chatElsewhere includes completed voice stretches when adversarial voice logging is on', () => {
  const MIN = 60_000;
  store.ingest(d, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild' } });
  store.ingest(d, {
    t: 'conversation',
    conversation: { nativeId: 'hangout', shape: 'channel', variant: 'voice', name: 'hangout', spaces: [{ nativeId: 'g1' }] },
  });
  const vcId = hubId('cnv', 'discord', 'hangout');
  const voice = (who: string[], at: number) =>
    store.ingest(d, { t: 'voice', conversation: 'hangout', space: 'g1', members: who.map((w) => ({ who: w })), ts: at });

  // Off by default: nothing logged or returned.
  store.setRetention(DEFAULT_RETENTION);
  voice(['al', 'bob'], NOW - 7 * H);
  voice([], NOW - 6 * H);
  expect(chatElsewhere(store, alice, 0, Number.MAX_SAFE_INTEGER, { now: NOW }).filter((e) => e.placeKind === 'voice')).toEqual([]);

  // Turn passive voice logging on.
  store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, voice: true });
  // 1) 45 min with You and Bob (between NOW - 7.5h and NOW - 6.75h) -> relevant, 'You' first in others.
  voice(['al', 'me', 'bob'], NOW - 450 * MIN);
  voice(['me', 'bob'], NOW - 405 * MIN);
  voice([], NOW - 400 * MIN);
  // 2) 30-second accidental join -> filtered out (< 1 min).
  voice(['al'], NOW - 350 * MIN);
  voice([], NOW - 350 * MIN + 30_000);
  // 3) 20 min with Carol only (in a window with zero group/feed messages) -> active, others ['Carol'].
  voice(['al', 'carol'], NOW - 160 * MIN);
  voice([], NOW - 140 * MIN);
  // 4) Live ongoing stretch (still in channel) -> excluded from history (handled by ElsewhereVoice).
  voice(['al', 'bob'], NOW - 15 * MIN);

  const items = chatElsewhere(store, alice, 0, Number.MAX_SAFE_INTEGER, { now: NOW }).filter((e) => e.placeKind === 'voice');
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject({
    place: vcId,
    placeKind: 'voice',
    title: '#hangout',
    space: 'Guild',
    network: 'discord',
    why: 'voice',
    others: ['You', 'Bob'],
    voiceFrom: NOW - 450 * MIN,
    voiceTo: NOW - 405 * MIN,
    ts: NOW - 405 * MIN,
    awaits: false,
    tier: 'relevant',
  });
  expect(items[1]).toMatchObject({
    place: vcId,
    placeKind: 'voice',
    others: ['Carol'],
    voiceFrom: NOW - 160 * MIN,
    voiceTo: NOW - 140 * MIN,
    ts: NOW - 140 * MIN,
    tier: 'active',
  });

  // Works even in a window with zero group messages (voice-only gap).
  const voiceOnly = chatElsewhere(store, alice, NOW - 170 * MIN, NOW - 130 * MIN, { now: NOW });
  expect(voiceOnly.map((e) => [e.placeKind, e.voiceFrom, e.voiceTo])).toEqual([['voice', NOW - 160 * MIN, NOW - 140 * MIN]]);

  // Turning adversarial voice off hides them immediately.
  store.setRetention(DEFAULT_RETENTION);
  expect(chatElsewhere(store, alice, 0, Number.MAX_SAFE_INTEGER, { now: NOW }).filter((e) => e.placeKind === 'voice')).toEqual([]);
});
