/**
 * A reaction pill's tooltip (reactions.ts): who reacted and, where known, when (docs/reactions.md "When").
 */
import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { answers, db, resetStateMock, selfIds, stateMock, timelines, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { knownReactionContext, reactedAt, reactionContext, reactionTip, toggleReaction, whenTitle } = await import('../src/reactions.ts');
const { fullTime, stamp } = await import('../src/format.ts');

const now = new Date(2026, 10, 7, 15, 0).getTime();
const names: Record<string, string> = { ann: 'Ann', bo: 'Bo', cy: 'Cy', me: 'Me' };
const nameOf = (id: string) => names[id] ?? id;
const pill = (r: Partial<P.ReactionView>): P.ReactionView => ({ key: '👍', style: 'normal', count: r.identityIds?.length ?? 0, identityIds: [], ...r });

test('with no time known: who, in a line, and nothing under it', () => {
  expect(reactionTip(pill({ identityIds: ['ann', 'bo'] }), nameOf, now)).toEqual({ text: 'Ann and Bo', lines: [] });
  expect(reactionTip(pill({ count: 40, identityIds: ['ann'] }), nameOf, now).text).toBe('Ann and 39 others');
});

test('one person: their name, and when', () => {
  const a = new Date(2026, 10, 7, 9, 30).getTime();
  expect(reactionTip(pill({ identityIds: ['ann'], at: { ann: a } }), nameOf, now)).toEqual({ text: 'Ann', lines: [stamp(a, now)] });
});

test('the network’s own times: a line each, earliest first, those with none before them', () => {
  const a = new Date(2026, 10, 7, 9, 30).getTime();
  const b = new Date(2026, 10, 6, 20, 0).getTime();
  const r = pill({ identityIds: ['ann', 'bo', 'cy'], at: { ann: a, bo: b } });
  expect(reactionTip(r, nameOf, now)).toEqual({ text: 'Ann, Bo and Cy', lines: ['Cy', `Bo · ${stamp(b, now)}`, `Ann · ${stamp(a, now)}`] });
});

test('Discord’s are when the hub heard: "~", and nothing more', () => {
  const t = new Date(2026, 10, 7, 14, 1).getTime();
  selfIds.add('me');
  const r = pill({ count: 3, identityIds: ['me', 'ann'], seenAt: { me: t, ann: t - 60_000 } });
  expect(reactionTip(r, nameOf, now)).toEqual({
    text: 'You, Ann and 1 other',
    lines: [`Ann · ~${stamp(t - 60_000, now)}`, `You · ~${stamp(t, now)}`, 'and 1 other'],
  });
  selfIds.delete('me');
});

test('one person with a heard time: just "~" and the time; its title says what it is', () => {
  const t = new Date(2026, 10, 7, 14, 1).getTime();
  expect(reactionTip(pill({ count: 1, identityIds: ['ann'], seenAt: { ann: t } }), nameOf, now).lines).toEqual([`~${stamp(t, now)}`]);
  expect(whenTitle({ at: t, seen: true })).toBe(`About ${fullTime(t)}, when the hub heard of it`);
  expect(whenTitle({ at: t, seen: false })).toBe(fullTime(t));
});

test('at most eight people, then how many more', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const r = pill({ count: 20, identityIds: ids, at: Object.fromEntries(ids.map((id, i) => [id, now - (12 - i) * 60_000])) });
  const { lines } = reactionTip(r, nameOf, now);
  expect(lines).toHaveLength(9);
  expect(lines[0].startsWith('p0 · ')).toBe(true);
  expect(lines.at(-1)).toBe('and 12 others');
});

test('the network’s time wins over when the hub heard', () => {
  expect(reactedAt({ at: { ann: 5 }, seenAt: { ann: 9 } }, 'ann')).toEqual({ at: 5, seen: false });
  expect(reactedAt({ seenAt: { ann: 9 } }, 'ann')).toEqual({ at: 9, seen: true });
  expect(reactedAt({}, 'ann')).toBeNull();
});

// ------------------------------------------------------------------ optimistic rollback

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedMessage(network: P.Network, reactions: P.ReactionView[]): P.MessageView {
  resetStateMock();
  selfIds.add('idn_me');
  db.accounts.set('acct_1', {
    id: 'acct_1',
    network,
    label: 'test',
    status: 'online',
    color: '#5c7cfa',
    selfIdentityId: 'idn_me',
    capabilities: [],
  } as unknown as P.AccountView);
  db.conversations.set('conv_1', {
    id: 'conv_1',
    network,
    shape: 'direct',
    name: 'Test',
    spaceIds: [],
    vantages: [{ accountId: 'acct_1' }],
  } as unknown as P.ConversationView);
  const msg = {
    id: 'msg_1',
    conversationId: 'conv_1',
    network,
    ts: now,
    reactions,
  } as unknown as P.MessageView;
  timelines.set('conv_1', { key: 'conv_1', messages: [msg], hasMore: false, loading: false });
  return msg;
}

const currentMsg = () => timelines.get('conv_1')!.messages[0];

afterEach(() => {
  resetStateMock();
});

test('failed add rolls back only its own key and preserves concurrent reactions', async () => {
  seedMessage('discord', [pill({ key: '👍', count: 1, identityIds: ['ann'] })]);
  const first = deferred();
  const second = deferred();
  const calls: string[] = [];
  answers.set('/api/messages/msg_1/react', (opts: any) => {
    const k = opts?.body?.key;
    calls.push(k);
    return k === '👍' ? first.promise : second.promise;
  });

  const p1 = toggleReaction(currentMsg(), { key: '👍' });
  expect(currentMsg().reactions).toEqual([{ key: '👍', style: 'normal', count: 2, identityIds: ['ann', 'idn_me'] }]);

  const p2 = toggleReaction(currentMsg(), { key: '❤️' });
  expect(currentMsg().reactions).toEqual([
    { key: '👍', style: 'normal', count: 2, identityIds: ['ann', 'idn_me'] },
    { key: '❤️', style: 'normal', count: 1, identityIds: ['idn_me'] },
  ]);

  // Usage is not mutated before the network confirms.
  expect(db.reactionUsage).toEqual([]);

  second.resolve();
  await p2;
  expect(db.reactionUsage).toEqual([{ key: '❤️', network: 'discord', count: 1 }]);

  first.reject(new Error('rate limited'));
  await p1;

  // Rolling back 👍 must keep both Ann's 👍 and our concurrent ❤️, and must not record 👍 in reactionUsage.
  expect(calls).toEqual(['👍', '❤️']);
  expect(currentMsg().reactions).toEqual([
    { key: '👍', style: 'normal', count: 1, identityIds: ['ann'] },
    { key: '❤️', style: 'normal', count: 1, identityIds: ['idn_me'] },
  ]);
  expect(db.reactionUsage).toEqual([{ key: '❤️', network: 'discord', count: 1 }]);
  expect(toasted.length).toBe(1);
});

test('failed remove restores its reaction without clobbering concurrent additions', async () => {
  seedMessage('discord', [pill({ key: '👍', count: 1, identityIds: ['idn_me'] })]);
  const rem = deferred();
  const add = deferred();
  answers.set('/api/messages/msg_1/react', (opts: any) => (opts?.body?.remove ? rem.promise : add.promise));

  const pRem = toggleReaction(currentMsg(), { key: '👍' });
  expect(currentMsg().reactions).toEqual([]);

  const pAdd = toggleReaction(currentMsg(), { key: '🎉' });
  add.resolve();
  await pAdd;

  rem.reject(new Error('network error'));
  await pRem;

  expect(currentMsg().reactions).toEqual([
    { key: '🎉', style: 'normal', count: 1, identityIds: ['idn_me'] },
    { key: '👍', style: 'normal', count: 1, identityIds: ['idn_me'] },
  ]);
  expect(db.reactionUsage).toEqual([{ key: '🎉', network: 'discord', count: 1 }]);
});

test('exclusive network: failed replacement restores previous reaction only when no newer op superseded it', async () => {
  // Case 1: no concurrent reaction — previous 👍 is restored.
  seedMessage('signal', [pill({ key: '👍', count: 1, identityIds: ['idn_me'] })]);
  answers.set('/api/messages/msg_1/react', () => Promise.reject(new Error('failed')));
  await toggleReaction(currentMsg(), { key: '❤️' });
  expect(currentMsg().reactions).toEqual([{ key: '👍', style: 'normal', count: 1, identityIds: ['idn_me'] }]);
  expect(db.reactionUsage).toEqual([]);

  // Case 2: concurrent 😂 succeeds before ❤️ fails — keep 😂, do not revert to 👍.
  seedMessage('signal', [pill({ key: '👍', count: 1, identityIds: ['idn_me'] })]);
  const heart = deferred();
  const joy = deferred();
  answers.set('/api/messages/msg_1/react', (opts: any) => (opts?.body?.key === '❤️' ? heart.promise : joy.promise));

  const pHeart = toggleReaction(currentMsg(), { key: '❤️' });
  const pJoy = toggleReaction(currentMsg(), { key: '😂' });
  joy.resolve();
  await pJoy;
  heart.reject(new Error('stale'));
  await pHeart;

  expect(currentMsg().reactions).toEqual([{ key: '😂', style: 'normal', count: 1, identityIds: ['idn_me'] }]);
  expect(db.reactionUsage).toEqual([{ key: '😂', network: 'signal', count: 1 }]);

  // Case 3: user explicitly removes ❤️ while replacement (👍 -> ❤️) is in flight — stale ❤️ failure must NOT resurrect 👍.
  seedMessage('signal', [pill({ key: '👍', count: 1, identityIds: ['idn_me'] })]);
  const addHeart = deferred();
  const remHeart = deferred();
  answers.set('/api/messages/msg_1/react', (opts: any) => (opts?.body?.remove ? remHeart.promise : addHeart.promise));

  const pAdd = toggleReaction(currentMsg(), { key: '❤️' });
  expect(currentMsg().reactions).toEqual([{ key: '❤️', style: 'normal', count: 1, identityIds: ['idn_me'] }]);

  const pRem = toggleReaction(currentMsg(), { key: '❤️' });
  expect(currentMsg().reactions).toEqual([]);

  remHeart.resolve();
  await pRem;
  addHeart.reject(new Error('stale'));
  await pAdd;

  expect(currentMsg().reactions).toEqual([]);
  expect(db.reactionUsage).toEqual([]);

  // Case 4: same race, reverse settlement — stale ❤️ add fails while remove ❤️ is still in flight.
  seedMessage('signal', [pill({ key: '👍', count: 1, identityIds: ['idn_me'] })]);
  const addHeart2 = deferred();
  const remHeart2 = deferred();
  answers.set('/api/messages/msg_1/react', (opts: any) => (opts?.body?.remove ? remHeart2.promise : addHeart2.promise));

  const pAdd2 = toggleReaction(currentMsg(), { key: '❤️' });
  const pRem2 = toggleReaction(currentMsg(), { key: '❤️' });

  addHeart2.reject(new Error('stale'));
  await pAdd2;
  expect(currentMsg().reactions).toEqual([]);

  remHeart2.resolve();
  await pRem2;
  expect(currentMsg().reactions).toEqual([]);
  expect(db.reactionUsage).toEqual([]);
});

test('reactionContext preserves known custom emoji on offline failure and does not pin the failed fallback', async () => {
  const convId = `conv_ctx_${crypto.randomUUID()}`;
  resetStateMock();
  selfIds.add('idn_me');
  db.accounts.set('acct_1', {
    id: 'acct_1',
    network: 'discord',
    label: 'test',
    status: 'online',
    color: '#5c7cfa',
    selfIdentityId: 'idn_me',
    capabilities: [],
  } as unknown as P.AccountView);
  db.conversations.set(convId, {
    id: convId,
    network: 'discord',
    shape: 'direct',
    name: 'Test',
    spaceIds: [],
    vantages: [{ accountId: 'acct_1' }],
  } as unknown as P.ConversationView);

  let calls = 0;
  let online = true;
  const customA = [{ id: 'g1', name: 'Guild', icon: null, emoji: [{ key: 'wave:1', name: 'wave', url: '/emoji/1', animated: false }] }];
  const customB = [{ id: 'g1', name: 'Guild', icon: null, emoji: [{ key: 'party:2', name: 'party', url: '/emoji/2', animated: false }] }];
  answers.set(`/api/conversations/${convId}/reaction-context?account=acct_1`, () => {
    calls++;
    if (!online) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({ accountId: 'acct_1', canReact: true, custom: calls === 1 ? customA : customB });
  });

  // First load caches customA.
  const c1 = await reactionContext(convId);
  expect(c1.custom).toEqual(customA);
  expect(knownReactionContext(convId)?.custom).toEqual(customA);

  // Expire TTL by advancing Date.now() and simulate offline.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 200_000;
    online = false;
    const c2 = await reactionContext(convId);
    // Keeps previously known custom emoji instead of wiping them out.
    expect(c2.custom).toEqual(customA);
    expect(knownReactionContext(convId)?.custom).toEqual(customA);

    // Coming back online immediately re-fetches instead of waiting another 2 minutes.
    online = true;
    const c3 = await reactionContext(convId);
    expect(calls).toBe(3);
    expect(c3.custom).toEqual(customB);
    expect(knownReactionContext(convId)?.custom).toEqual(customB);
  } finally {
    Date.now = realNow;
  }
});
