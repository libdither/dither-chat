/**
 * Chat triage decided end to end on a real store (triage.ts, loudness.ts, docs/notifications.md): every message gets
 * a loudness (0-100) and a band (sound -> push, show -> quiet, inbox -> digest, unread -> drop), by your rules first,
 * then social topology (DM, about you, group intimacy, first-contact novelty, smooth participation decay) and the
 * local model's answer to STOP_QUESTION.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ALERT_BAR, UNJUDGED } from '../src/learn.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { JUDGE_CHARS, MARKED_FOR, STOP_QUESTION, Triage, type Decision } from '../src/triage.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let store: Store;
let triage: Triage;
let loud: LoudLearner;
let d: AccountRow;
let sig: AccountRow;
let z: AccountRow;
/** The texts the local model was asked about, in order. */
let asked: string[] = [];
/** Midday local time so hour-of-day moment cost is deterministic across timezones. */
let clock = new Date(2026, 10, 5, 12, 0, 0, 0).getTime();
let n = 0;

/** The local model, stood in for: "now" cannot wait (0.3), "soon" hardly can (0.1), the rest can (0.01). */
const judge = async (text: string) => {
  asked.push(text);
  return /\bnow\b/.test(text) ? 0.3 : /\bsoon\b/.test(text) ? 0.1 : 0.01;
};
const conv = (nativeId: string) => store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', nativeId)!.id;
const person = (nativeId: string) => store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE native_id = ?', nativeId)!.person_id;

interface Extra {
  kind?: 'text' | 'call';
  mentionsSelf?: boolean;
  mentionsAll?: boolean;
  replyTo?: string;
  /** Jump the clock this far ahead before the message. */
  after?: number;
}
/** A live message; returns its id. */
function post(acc: AccountRow, conversation: string, author: string, body: string, x: Extra = {}): string {
  clock += x.after ?? MIN;
  const nativeId = `m${++n}`;
  const { after: _, ...rest } = x;
  store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts: clock, body, ...rest }, live: true });
  return store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!.id;
}
/** Decide on a message as of when it came, and keep the decision as main.ts does. */
async function decide(id: string): Promise<Decision> {
  const dec = (await triage.decide(id, clock))!;
  store.setTriage(id, dec, dec.facts);
  return dec;
}
const say = async (acc: AccountRow, conversation: string, author: string, body: string, x: Extra = {}) => decide(post(acc, conversation, author, body, x));

beforeAll(() => {
  store = new Store(':memory:', (raw) => raw ?? null);
  triage = new Triage(store);
  loud = new LoudLearner(store);
  triage.loud = loud;
  triage.momentOf = () => ({ desk: false, sinceSound: null });
  d = store.createAccount({ network: 'discord', label: 'd', color: '#000', adapter: 'discord' });
  sig = store.createAccount({ network: 'signal', label: 's', color: '#111', adapter: 'signal' });
  for (const [a, me] of [
    [d, 'me'],
    [sig, 'sigme'],
  ] as const)
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: me, isSelf: true, displayName: 'Me' } });
  d = store.account(d.id)!;
  sig = store.account(sig.id)!;
  store.ingest(d, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'bob', displayName: 'Bob' } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'helper', displayName: 'Helper', isBot: true } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann', 'me'] } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-bot', shape: 'direct', participants: ['helper', 'me'] } });
  // A server that notifies only mentions; one channel set to every message, one muted there.
  store.ingest(d, { t: 'space', space: { nativeId: 'guild', kind: 'community', name: 'Hub', mute: { level: 'mentions' } } });
  for (const [c, mute] of [
    ['general', undefined],
    ['alerts', { level: 'all' as const }],
    ['muted', { level: 'none' as const }],
    ['side', undefined],
    ['help', undefined],
    ['rules', undefined],
    ['marked', undefined],
  ] as const)
    store.ingest(d, { t: 'conversation', conversation: { nativeId: c, shape: 'channel', name: c, spaces: [{ nativeId: 'guild' }], ...(mute ? { mute } : {}) } });
  // Two timed mutes there: one that has run out, one that still runs.
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'was-muted', shape: 'channel', name: 'was-muted', spaces: [{ nativeId: 'guild' }], mute: { level: 'none', until: Date.now() - DAY } } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'snoozed', shape: 'channel', name: 'snoozed', spaces: [{ nativeId: 'guild' }], mute: { level: 'all', until: Date.now() + 365 * DAY } } });
  // A Zulip organization: Zulip says a mute as `muted: true` with no level.
  z = store.createAccount({ network: 'zulip', label: 'z', color: '#222', adapter: 'zulip' });
  store.ingest(z, { t: 'status', status: 'online', self: { nativeId: 'chat.example.org/u/1', isSelf: true, displayName: 'Me' } });
  z = store.account(z.id)!;
  store.ingest(z, { t: 'identity', identity: { nativeId: 'chat.example.org/u/2', displayName: 'Cy' } });
  store.ingest(z, { t: 'space', space: { nativeId: 'chat.example.org', kind: 'community', name: 'Org' } });
  for (const [c, mute] of [
    ['s/1', { muted: true }],
    ['s/2', undefined],
  ] as const)
    store.ingest(z, { t: 'conversation', conversation: { nativeId: `chat.example.org/${c}`, shape: 'channel', variant: 'forum', name: c, spaces: [{ nativeId: 'chat.example.org' }], ...(mute ? { mute } : {}) } });
  for (const [c, parent, mute] of [
    ['s/1/t/lunch', 's/1', undefined],
    ['s/1/t/open', 's/1', { level: 'all' }],
    ['s/2/t/noise', 's/2', { muted: true }],
    ['s/2/t/plans', 's/2', undefined],
  ] as const)
    store.ingest(z, { t: 'conversation', conversation: { nativeId: `chat.example.org/${c}`, shape: 'thread', name: c.split('/').pop(), parentConversation: `chat.example.org/${parent}`, spaces: [{ nativeId: 'chat.example.org' }], ...(mute ? { mute } : {}) } });
  // Small group (4 members), medium/small group (7 members), and large megagroup (100 members).
  store.ingest(sig, { t: 'conversation', conversation: { nativeId: 'group:newsmall', shape: 'group', name: 'newsmall', participants: ['x', 'y', 'z', 'sigme'] } });
  store.ingest(sig, { t: 'conversation', conversation: { nativeId: 'group:crew', shape: 'group', name: 'crew', participants: ['x', 'y', 'z', 'w', 'v', 'u', 'sigme'] } });
  store.ingest(sig, { t: 'conversation', conversation: { nativeId: 'group:mega', shape: 'group', name: 'mega', participants: ['sigme', ...Array.from({ length: 99 }, (_, i) => `m${i}`)] } });
});
afterAll(() => {
  loud.stop();
  store.db.close();
});
beforeEach(() => {
  triage.judge = judge;
  triage.judgeTimeoutMs = 3000;
  asked = [];
});

describe('DMs, mentions, groups and participation', () => {
  test('a DM that reads urgent sounds; one that does not shows silently', async () => {
    const id = post(d, 'dm', 'ann', 'the stove is on, come now');
    const a = await decide(id);
    expect(a.decision).toBe('push');
    expect(a.loud?.band).toBe('sound');
    expect(a.decidedBy).toBe('model');
    expect(a.facts).toMatchObject({ shape: 'direct', judge: 0.3, notify: true, native: 'all', base: 'drop' });
    expect(a.probs).toEqual({ alert: 0.891, important: 0.88 });
    expect(a.score).toBeGreaterThanOrEqual(0.8);
    expect(asked).toEqual(['the stove is on, come now']);
    expect(store.messageViews([store.one('SELECT * FROM message WHERE id = ?', id)!])[0].triage).toMatchObject({
      decision: 'push',
      decidedBy: 'model',
      feedback: null,
      probs: { alert: 0.891, important: 0.88 },
      judge: 0.3,
      bar: ALERT_BAR.direct,
      loudness: a.loud!.loudness,
    });

    const c = await say(d, 'dm', 'ann', 'see you tomorrow');
    expect(c.decision).toBe('quiet');
    expect(c.loud?.band).toBe('show');
    expect(c.facts).toMatchObject({ judge: 0.01 });
    expect(c.probs!.alert).toBeLessThan(0.5);
    expect(asked).toHaveLength(2);
  });

  test('the local model reads the start of the text, and is not asked about a message with none', async () => {
    const long = `${'word '.repeat(150)}now`;
    const far = await say(d, 'dm', 'ann', long);
    expect(asked).toEqual([long.slice(0, JUDGE_CHARS).trim()]);
    expect(asked[0].length).toBeLessThanOrEqual(JUDGE_CHARS);
    // "now" came after what it reads.
    expect(far.decision).toBe('quiet');
    const empty = await say(d, 'dm', 'ann', '   ');
    expect(asked).toHaveLength(1);
    expect(empty.decision).toBe('quiet');
    expect(empty.facts!.judge).toBeUndefined();
    expect(empty.unjudged).toBeUndefined();
    expect(empty.probs!.alert).toBe(UNJUDGED);
    expect(STOP_QUESTION).toBe('Does this message need the reader to stop what they are doing and act or reply within the next hour or two?');
  });

  test('about you in a channel: sounds when urgent, shows silently when calm; @everyone stays in the inbox', async () => {
    const mention = await say(d, 'general', 'bob', 'can you look at this soon', { mentionsSelf: true });
    // 0.1 is over the bar for messages to you (0.05).
    expect(mention.decision).toBe('push');
    expect(mention.loud?.band).toBe('sound');
    const calm = await say(d, 'general', 'bob', 'thanks for earlier', { mentionsSelf: true });
    expect(calm.decision).toBe('quiet');
    expect(calm.loud?.band).toBe('show');
    expect(calm.facts).toMatchObject({ mention: true, notify: true, native: 'mentions' });
    const mine = post(d, 'side', 'me', 'anyone seen the keys?');
    const reply = await say(d, 'rules', 'bob', 'on the shelf', { replyTo: store.one<{ native_id: string }>('SELECT native_id FROM message WHERE id = ?', mine)!.native_id });
    expect(reply.decision).toBe('quiet');
    expect(reply.loud?.band).toBe('show');
    asked = [];
    const everyone = await say(d, 'general', 'bob', 'meeting now', { mentionsSelf: true, mentionsAll: true });
    // @everyone is not addressed to you by name: stays in the inbox, never asks the local model.
    expect(everyone.decision).toBe('digest');
    expect(everyone.loud?.band).toBe('inbox');
    expect(everyone.facts).toMatchObject({ mention: false, everyone: true });
    expect(asked).toEqual([]);
  });

  test('brand-new small group surfaces on first contact; large megagroup stays quiet and decays quickly', async () => {
    // Brand-new 4-person group with zero prior visits or replies: novel -> shows silently!
    const first = await say(sig, 'group:newsmall', 'x', 'hey everyone, made a group for dinner');
    expect(first.facts?.novel).toBe(true);
    expect(first.decision).toBe('quiet');
    expect(first.loud?.band).toBe('show');
    // A 100-person megagroup you never wrote in: not novel, stays unread, never asks local model.
    asked = [];
    const megaIdle = await say(sig, 'group:mega', 'm1', 'meeting now everyone');
    expect(megaIdle.facts?.novel).toBeUndefined();
    expect(megaIdle.decision).toBe('drop');
    expect(megaIdle.loud?.band).toBe('unread');
    expect(asked).toEqual([]);
    // If you write in the megagroup, an immediate reply (5m) shows silently, but once the talk has moved on (a busy
    // stretch of others' messages, continuation.ts) it is back to unread.
    post(sig, 'group:mega', 'sigme', 'on my way');
    const megaSoon = await say(sig, 'group:mega', 'm1', 'sounds good', { after: 5 * MIN });
    expect(megaSoon.decision).toBe('quiet');
    for (let i = 0; i < 15; i++) post(sig, 'group:mega', `m${2 + (i % 5)}`, 'other talk', { after: 5 * MIN });
    const megaLater = await say(sig, 'group:mega', 'm1', 'random chatter', { after: 50 * MIN });
    expect(megaLater.decision).toBe('drop');
    // Small group where you actively participate: urgent sounds, calm shows, and decays once the group has talked on
    // without you (a day of others' messages; a day of silence alone keeps it your conversation, continuation.ts).
    post(sig, 'group:crew', 'sigme', 'who is in for Sunday?');
    const activeCalm = await say(sig, 'group:crew', 'y', 'tell me soon', { after: 10 * MIN });
    expect(activeCalm.decision).toBe('quiet');
    expect(activeCalm.facts?.judge).toBe(0.1);
    const activeUrg = await say(sig, 'group:crew', 'y', 'we leave now');
    expect(activeUrg.decision).toBe('push');
    expect(activeUrg.probs!.alert).toBeCloseTo(0.632, 3);
    for (let i = 0; i < 12; i++) post(sig, 'group:crew', ['x', 'z', 'w', 'v'][i % 4], 'other plans', { after: 2 * HOUR });
    asked = [];
    const later = await say(sig, 'group:crew', 'y', 'are you coming now', { after: HOUR });
    expect(later.decision).toBe('drop');
    expect(asked).toEqual([]);
  });

  test('a chat where you usually answer stays eligible for the local model days later', async () => {
    post(d, 'help', 'bob', 'how do I reset the router?');
    post(d, 'help', 'me', 'hold the button for ten seconds');
    const days = await say(d, 'help', 'bob', 'it worked, thanks', { after: 3 * DAY });
    expect(asked).toEqual(['it worked, thanks']);
    expect(days.facts?.judge).toBe(0.01);
    const urg = await say(d, 'help', 'bob', 'router is smoking now');
    expect(urg.facts?.judge).toBe(0.3);
    expect(urg.probs!.alert).toBeGreaterThan(0.5);
  });

  test('a bot never sounds or shows silently, in a DM either, and is never read for urgency', async () => {
    const b = await say(d, 'dm-bot', 'helper', 'your build is failing now');
    expect(b.decision).toBe('drop');
    expect(b.facts).toMatchObject({ bot: true });
    expect(asked).toEqual([]);
  });
});

describe('channels and inbox band', () => {
  test('a channel the network notifies every message of waits in the inbox; one that only notifies mentions stays unread', async () => {
    const listed = await say(d, 'alerts', 'bob', 'deploy 41 finished');
    expect(listed.decision).toBe('digest');
    expect(listed.loud?.band).toBe('inbox');
    expect(listed.facts).toMatchObject({ notify: true, native: 'all' });
    expect(listed.probs!.alert).toBe(UNJUDGED);
    const below = await say(d, 'general', 'bob', 'anyone watching the game');
    expect(below.decision).toBe('drop');
    expect(below.loud?.band).toBe('unread');
    expect(below.facts).toMatchObject({ notify: false, native: 'mentions', score: 0.15 });
    const asap = await say(d, 'general', 'bob', 'need this asap');
    expect(asap.decision).toBe('drop');
    expect(asked).toEqual([]);
  });
});

describe('your rules', () => {
  test('List only caps at Inbox (< 30): never shows or sounds, and does not lift unaddressed channels', async () => {
    store.setRule('conversation', conv('dm'), 'digest');
    const dm = await say(d, 'dm', 'ann', 'the stove is on, come now');
    expect(dm.decision).toBe('digest');
    expect(dm.loud?.band).toBe('inbox');
    expect(dm.loud!.loudness).toBeLessThan(30);
    expect(dm.facts).toMatchObject({ cap: true, explicit: true });
    expect(dm.facts!.judge).toBeUndefined();
    expect(asked).toEqual([]);
    store.setRule('conversation', conv('dm'), null);
    expect((await say(d, 'dm', 'ann', 'come now')).decision).toBe('push');

    const guild = store.one<{ id: string }>(`SELECT id FROM space WHERE native_id = 'guild'`)!.id;
    store.setRule('space', guild, 'digest');
    asked = [];
    const mention = await say(d, 'general', 'bob', 'look at this now', { mentionsSelf: true });
    expect(mention.decision).toBe('digest');
    expect(mention.loud?.band).toBe('inbox');
    const plain = await say(d, 'general', 'bob', 'anyone watching the game');
    expect(plain.decision).toBe('drop');
    expect(asked).toEqual([]);
    store.setRule('space', guild, null);
  });

  test('network mentions-only caps active group chatter but lets a direct mention through', async () => {
    const room = 'group:mentions';
    store.ingest(sig, { t: 'conversation', conversation: { nativeId: room, shape: 'group', participants: ['sigme', 'x', 'y'], mute: { level: 'mentions' } } });
    post(sig, room, 'sigme', 'Is the group ready?');
    const id = post(sig, room, 'x', 'we leave now');
    const ambient = await decide(id);
    expect(ambient.loud?.rule).toBe('Mentions only');
    expect(loud.loudNow(id)).toBeLessThan(30);
    expect(ambient.facts).toMatchObject({ native: 'mentions', notify: false, cap: true });
    expect(ambient.decision).toBe('digest');
    expect(asked).toEqual([]);
    const mention = await say(sig, room, 'x', 'we need you now', { mentionsSelf: true });
    expect(mention.facts?.notify).toBe(true);
    expect(mention.decision).toBe('push');
  });

  test('a place muted on its network is capped the same way', async () => {
    const m = await say(d, 'muted', 'bob', 'look at this now', { mentionsSelf: true });
    // Muted in Discord: capped at inbox, never asks local model.
    expect(['digest', 'drop']).toContain(m.decision);
    expect(m.facts).toMatchObject({ cap: true, native: 'none', notify: false, explicit: false });
    expect(m.reasons).toContain('Muted in Discord: kept in the inbox');
    expect(asked).toEqual([]);
  });

  test('a Zulip mute (muted: true, no level) on a channel or a topic keeps it capped, as a Discord mute does', async () => {
    const cy = 'chat.example.org/u/2';
    for (const topic of ['s/1/t/lunch', 's/2/t/noise']) {
      const id = conv(`chat.example.org/${topic}`);
      expect(triage.nativeLevel(store.one('SELECT * FROM conversation WHERE id = ?', id)!)).toBe('none');
      expect(triage.effectiveLevel(id)).toMatchObject({ level: 'digest', source: 'as in Zulip', explicit: false });
      const m = await say(z, `chat.example.org/${topic}`, cy, 'look at this now', { mentionsSelf: true });
      expect(['digest', 'drop']).toContain(m.decision);
      expect(m.reasons).toContain('Muted in Zulip: kept in the inbox');
      expect(m.facts).toMatchObject({ cap: true, native: 'none', notify: false, explicit: false });
    }
    const open = await say(z, 'chat.example.org/s/2/t/plans', cy, 'thanks for earlier', { mentionsSelf: true });
    expect(open.facts).toMatchObject({ native: 'mentions', notify: true });
    expect(open.decision).toBe('quiet');
    expect(asked).toEqual(['thanks for earlier']);
    const unmuted = conv('chat.example.org/s/1/t/open');
    expect(triage.effectiveLevel(unmuted)).toMatchObject({ level: 'all', source: 'as in Zulip' });
    store.setRule('network', 'zulip', 'all');
    try {
      expect(triage.effectiveLevel(unmuted).level).toBe('all');
      expect(triage.effectiveLevel(conv('chat.example.org/s/1/t/lunch'))).toMatchObject({ level: 'digest', source: 'muted in Zulip' });
    } finally {
      store.setRule('network', 'zulip', null);
    }
  });

  test('a Discord mute with a level read as muted; a timed one that ran out caps nothing under a rule', async () => {
    store.ingest(d, { t: 'conversation', conversation: { nativeId: 'muted-thread', shape: 'thread', name: 'muted-thread', parentConversation: 'general', mute: { level: 'all', muted: true } } });
    expect(triage.nativeLevel(store.one('SELECT * FROM conversation WHERE id = ?', conv('muted-thread'))!)).toBe('none');
    store.ingest(d, { t: 'conversation', conversation: { nativeId: 'ran-out', shape: 'channel', name: 'ran-out', spaces: [{ nativeId: 'guild' }], mute: { level: 'none', muted: true, until: Date.now() - DAY } } });
    store.setRule('network', 'discord', 'all');
    try {
      expect(triage.effectiveLevel(conv('ran-out')).level).toBe('mentions');
      expect(triage.effectiveLevel(conv('muted-thread'))).toMatchObject({ level: 'digest', source: 'muted in Discord' });
    } finally {
      store.setRule('network', 'discord', null);
    }
  });

  test('a mute on the network that has run out no longer counts; one still running does', async () => {
    const over = await say(d, 'was-muted', 'bob', 'back again', { mentionsSelf: true });
    expect(over.facts).toMatchObject({ native: 'mentions', notify: true });
    expect(over.facts!.cap).toBeUndefined();
    expect(over.decision).toBe('quiet');
    const running = await say(d, 'snoozed', 'bob', 'hello again', { mentionsSelf: true });
    expect(running.facts).toMatchObject({ native: 'none', notify: false, cap: true });
    expect(['digest', 'drop']).toContain(running.decision);
    expect(running.reasons).toContain('Muted in Discord: kept in the inbox');
  });

  test('a person set to always alert and a place set to always alert sound at 100, and nobody asks the local model', async () => {
    store.setRule('person', person('ann'), 'all');
    const p = await say(d, 'dm', 'ann', 'see you tomorrow');
    expect(p).toMatchObject({ decision: 'push', forced: true, alwaysNotify: true, decidedBy: 'rules' });
    expect(p.loud?.loudness).toBe(100);
    expect(p.reasons).toEqual(['From Ann, who is set to always alert']);
    expect(p.facts).toMatchObject({ base: 'push' });
    expect(p.facts!.judge).toBeUndefined();
    expect((await say(d, 'general', 'ann', 'hello all')).decision).toBe('push');
    store.setRule('person', person('ann'), null);

    store.setRule('conversation', conv('rules'), 'all');
    const place = await say(d, 'rules', 'bob', 'anyone watching the game');
    expect(place).toMatchObject({ decision: 'push', forced: true });
    expect(place.reasons).toEqual(['Always alert: this conversation']);
    store.setRule('conversation', conv('rules'), null);
    expect(asked).toEqual([]);
    expect((await say(d, 'general', 'bob', 'the deploy is done')).decision).toBe('drop');
  });

  test('a keyword shows silently and is read by the local model, never sounding by itself', async () => {
    store.setRule('keyword', 'deploy', 'all');
    const k = await say(d, 'general', 'bob', 'the Deploy is done');
    expect(k).toMatchObject({ decision: 'quiet', keyword: 'deploy' });
    expect(k.forced).toBeUndefined();
    expect(k.facts).toMatchObject({ keyword: true, base: 'drop' });
    expect(k.reasons).toContain('Says “deploy”, one of your keywords');
    expect(asked).toEqual(['the Deploy is done']);
    const urgent = await say(d, 'general', 'bob', 'the deploy broke, look now');
    expect(urgent.decision).toBe('push');
    expect((await say(d, 'general', 'bob', 'the deployment is done')).decision).toBe('drop');
    expect((await say(d, 'general', 'bob', 'ask <@deploy> about it')).decision).toBe('drop');
    // A place kept to the inbox caps it there.
    store.setRule('conversation', conv('side'), 'digest');
    const listed = await say(d, 'side', 'bob', 'deploy at five, look now');
    expect(listed.decision).toBe('digest');
    expect(listed.reasons).toContain('Says “deploy”, one of your keywords: kept in the inbox here');
    store.setRule('conversation', conv('side'), null);
    store.setRule('keyword', 'deploy', null);
  });

  test("a keyword matches what people typed, never a bot's message or an agent's turn in a T3 thread", async () => {
    const t3 = store.createAccount({ network: 't3', label: 't', color: '#222', adapter: 't3' });
    store.ingest(t3, { t: 'status', status: 'online', self: { nativeId: 't3me', isSelf: true, displayName: 'Me' } });
    store.ingest(t3, { t: 'identity', identity: { nativeId: 'agent', displayName: 'Agent' } });
    store.ingest(t3, { t: 'conversation', conversation: { nativeId: 'thread', shape: 'direct', participants: ['agent', 't3me'] } });
    store.setRule('keyword', 'deploy', 'all');
    const agent = await say(store.account(t3.id)!, 'thread', 'agent', 'the deploy script is fixed');
    expect(agent.keyword).toBeUndefined();
    expect(agent.facts!.keyword).toBeUndefined();
    const bot = await say(d, 'dm-bot', 'helper', 'deploy finished');
    expect(bot.keyword).toBeUndefined();
    expect(bot.facts!.keyword).toBeUndefined();
    expect(await say(d, 'general', 'bob', 'the deploy is done')).toMatchObject({ decision: 'quiet', keyword: 'deploy' });
    store.setRule('keyword', 'deploy', null);
  });

  test('Mute is absolute: silent, with nothing kept to mark or learn from', async () => {
    store.setRule('conversation', conv('dm'), 'none');
    const m = await say(d, 'dm', 'ann', 'the stove is on, come now');
    expect(m).toMatchObject({ decision: 'silent', score: null, decidedBy: 'rules' });
    expect(m.reasons).toEqual(['Silenced: this conversation']);
    expect(m.facts).toBeUndefined();
    expect(m.probs).toBeUndefined();
    expect(asked).toEqual([]);
    store.setRule('person', person('ann'), 'all');
    store.setRule('keyword', 'stove', 'all');
    expect((await say(d, 'dm', 'ann', 'the stove is on, come now')).decision).toBe('silent');
    store.setRule('person', person('ann'), null);
    store.setRule('keyword', 'stove', null);
    store.setRule('conversation', conv('dm'), null);
    const guild = store.one<{ id: string }>(`SELECT id FROM space WHERE native_id = 'guild'`)!.id;
    store.setRule('space', guild, 'none');
    const ch = await say(d, 'general', 'bob', 'look now', { mentionsSelf: true });
    expect(ch.decision).toBe('silent');
    expect(ch.reasons[0]).toMatch(/^Silenced: Hub/);
    store.setRule('space', guild, null);
    expect((await say(d, 'dm', 'ann', 'come now')).decision).toBe('push');
  });

  test('legacy rules: "mentions" still reads as mentions-only, "smart" as no rule', async () => {
    store.setRule('conversation', conv('alerts'), 'mentions');
    const plain = await say(d, 'alerts', 'bob', 'deploy 44 finished');
    expect(plain.decision).toBe('drop');
    expect(plain.facts).toMatchObject({ notify: false, explicit: true });
    expect(plain.facts!.cap).toBeUndefined();
    const mention = await say(d, 'alerts', 'bob', 'deploy 45 needs you', { mentionsSelf: true });
    expect(mention.decision).toBe('quiet');
    store.setRule('conversation', conv('alerts'), 'smart');
    const smart = await say(d, 'alerts', 'bob', 'deploy 46 finished');
    expect(smart.decision).toBe('digest');
    expect(triage.effectiveLevel(conv('alerts'))).toMatchObject({ level: 'all', explicit: false, native: true });
    store.setRule('conversation', conv('alerts'), null);
  });
});

describe('the local model, slow or missing', () => {
  test('too slow: the message goes out silently, and says the answer is still owed', async () => {
    triage.judge = () => new Promise<number | null>(() => {});
    triage.judgeTimeoutMs = 5;
    const slow = await say(d, 'dm', 'ann', 'the stove is on, come now');
    expect(slow.decision).toBe('quiet');
    expect(slow.unjudged).toBe(true);
    expect(slow.facts!.judge).toBeUndefined();
    expect(slow.probs!.alert).toBe(UNJUDGED);
    expect(slow.reasons).toContain('The local model did not answer: checking again');
    // Asked again once it answers (main.ts does, a little later): sounds after all.
    triage.judge = judge;
    const late = await triage.decide(store.one<{ id: string }>('SELECT id FROM message ORDER BY rowid DESC LIMIT 1')!.id, clock);
    expect(late).toMatchObject({ decision: 'push' });
    expect(late!.unjudged).toBeUndefined();
  });

  test('only a transport failure needs another judgment', async () => {
    triage.judge = async () => null;
    const none = await say(d, 'dm', 'ann', 'come now');
    expect(none.decision).toBe('quiet');
    expect(none.unjudged).toBeUndefined();
    expect(none.facts!.judge).toBeUndefined();
    triage.judge = async () => {
      throw new Error('the local model is down');
    };
    const down = await say(d, 'dm', 'ann', 'come now');
    expect(down.decision).toBe('quiet');
    expect(down.unjudged).toBe(true);
  });

  test('no local model at all: only your rules sound, and a keyword is not one', async () => {
    triage.judge = null;
    const dm = await say(d, 'dm', 'ann', 'urgent: the stove is on, come now');
    expect(dm.decision).toBe('quiet');
    expect(dm.probs!.alert).toBe(UNJUDGED);
    expect(dm.unjudged).toBeUndefined();
    store.setRule('keyword', 'stove', 'all');
    expect((await say(d, 'dm', 'ann', 'the stove is on')).decision).toBe('quiet');
    store.setRule('keyword', 'stove', null);
  });
});

describe('places and people you marked "should have alerted"', () => {
  test('they are read for urgency for ninety days, without exploding calm chatter', async () => {
    expect(MARKED_FOR).toBe(90 * DAY);
    const missed = post(d, 'marked', 'bob', 'the server room is flooding now');
    const missedDec = await decide(missed);
    expect(missedDec.decision).toBe('drop');
    expect(asked).toEqual([]);
    expect(triage.marked(clock)).toMatchObject({ convs: new Set(), authors: new Set() });
    // Mark it and teach the loudness learner.
    store.triageMark(missed, { alert: true }, clock);
    loud.fromMark(missed, { alert: true }, clock);
    triage.forgetMarked();
    const marks = triage.marked(clock);
    expect([...marks.convs]).toEqual([conv('marked')]);
    expect(marks.authors.size).toBe(1);
    const next = await say(d, 'marked', 'ann', 'it is flooding again now');
    expect(next.loud!.loudness).toBeGreaterThan(missedDec.loud!.loudness);
    expect(next.facts).toMatchObject({ judge: 0.3 });
    expect(asked).toEqual(['it is flooding again now']);
    // Calm message in the marked channel does not explode.
    const calm = await say(d, 'marked', 'ann', 'all dry, will mop soon');
    expect(calm.decision).toBe('drop');
    expect(calm.facts!.judge).toBe(0.1);
    // Bob, whose message you marked, is read for urgency in another channel too.
    asked = [];
    const bob = await say(d, 'side', 'bob', 'come to the server room now');
    expect(asked).toEqual(['come to the server room now']);
    expect(bob.facts).toMatchObject({ judge: 0.3 });
    // Someone else there: not read.
    asked = [];
    expect((await say(d, 'side', 'ann', 'come to the kitchen now')).decision).toBe('drop');
    expect(asked).toEqual([]);

    // Ninety days on, the mark no longer makes them eligible.
    const old = await say(d, 'marked', 'ann', 'flooding now, third time', { after: MARKED_FOR + DAY });
    expect(old.decision).toBe('drop');
    expect(asked).toEqual([]);
    expect(triage.marked(clock).convs.size).toBe(0);
    // Clean up the mark so later tests see an unmarked Bob.
    store.triageMark(missed, { alert: null }, clock);
    loud.fromMark(missed, { alert: null }, clock);
    triage.forgetMarked();
  });

  test('"the alert was wrong" and a mark taken back do not; List only still caps a marked place', async () => {
    const id = post(d, 'rules', 'bob', 'fire drill now');
    await decide(id);
    store.triageMark(id, { alert: false }, clock);
    triage.forgetMarked();
    expect(triage.marked(clock).convs.has(conv('rules'))).toBe(false);
    store.triageMark(id, { alert: true }, clock);
    triage.forgetMarked();
    expect(triage.marked(clock).convs.has(conv('rules'))).toBe(true);
    store.setRule('conversation', conv('rules'), 'digest');
    asked = [];
    const capped = await say(d, 'rules', 'ann', 'fire drill again now');
    expect(capped.decision).toBe('drop');
    expect(asked).toEqual([]);
    store.setRule('conversation', conv('rules'), null);
    store.triageMark(id, { alert: null }, clock);
    triage.forgetMarked();
    expect(triage.marked(clock).convs.has(conv('rules'))).toBe(false);
  });

  test('the marks are read at most once a minute, until told one was made', async () => {
    const id = post(d, 'general', 'bob', 'pipe burst now');
    await decide(id);
    triage.forgetMarked();
    expect(triage.marked(clock).convs.has(conv('general'))).toBe(false);
    store.triageMark(id, { alert: true }, clock);
    expect(triage.marked(clock + 30_000).convs.has(conv('general'))).toBe(false);
    expect(triage.marked(clock + 61_000).convs.has(conv('general'))).toBe(true);
    store.triageMark(id, { alert: null }, clock);
    triage.forgetMarked();
    expect(triage.marked(clock + 61_000).convs.has(conv('general'))).toBe(false);
  });
});

test('a message that is not there has no decision', async () => {
  expect(await triage.decide('msg_nothing')).toBeNull();
});

test('the inbox page holds every band but the silenced: sound, show, inbox, and the newest unread', async () => {
  const made: Record<string, string> = {};
  for (const [name, c, author, body] of [
    ['push', 'dm', 'ann', 'come now'],
    ['quiet', 'dm', 'ann', 'see you'],
    ['digest', 'alerts', 'bob', 'deploy 50 finished'],
    ['drop', 'general', 'bob', 'anyone watching the game'],
  ] as const) {
    const id = post(d, c, author, body);
    expect((await decide(id)).decision).toBe(name);
    made[name] = id;
  }
  store.setRule('conversation', conv('side'), 'none');
  const silent = post(d, 'side', 'bob', 'nobody hears this');
  expect((await decide(silent)).decision).toBe('silent');
  store.setRule('conversation', conv('side'), null);
  const page = store.inbox(clock - 7 * DAY, clock);
  const tiers = new Map<string, string>(page.items.map((i) => [i.message.id, i.message.triage!.decision]));
  for (const [name, id] of Object.entries(made)) expect(tiers.get(id)).toBe(name);
  expect(tiers.has(silent)).toBe(false);
  expect([...tiers.values()]).not.toContain('silent');
  expect(page.items.every((x, i) => i === 0 || page.items[i - 1].message.ts >= x.message.ts)).toBe(true);
  expect(page.items.find((i) => i.message.id === made.push)!.message.triage).toMatchObject({ decision: 'push', judge: 0.3, probs: { alert: 0.891, important: 0.88 } });
});

test('live incoming-call offer log messages stay silent while missed calls still triage normally', async () => {
  const voice = await say(d, 'dm', 'ann', '📞 Incoming voice call', { kind: 'call' });
  expect(voice.decision).toBe('silent');
  expect(voice.reasons).toContain('A live call: handled by the ring notification');
  const video = await say(d, 'dm', 'ann', '📹 Incoming video call', { kind: 'call' });
  expect(video.decision).toBe('silent');
  for (const body of ['📞 Incoming call', '📞 Call going on', '📞 Call going on with <@peer>', 'Someone started a call.']) {
    expect((await say(d, 'dm', 'ann', body, { kind: 'call' })).decision).toBe('silent');
  }
  expect((await say(d, 'dm', 'ann', '📞 Call going on')).decision).not.toBe('silent');
  expect((await say(d, 'dm', 'ann', '📞 Missed call', { kind: 'call' })).decision).not.toBe('silent');
  const missed = await say(d, 'dm', 'ann', '📞 Missed voice call', { kind: 'call' });
  expect(missed.decision).not.toBe('silent');
});

test('messages authored by self never get a triage decision', async () => {
  const selfMsg = post(d, 'dm', 'me', 'come now urgent');
  expect(await triage.decide(selfMsg, clock)).toBeNull();
  const aliasId = store.ensureIdentity(d, 'self-alias');
  const existingSelf = store.one<{ id: string }>('SELECT id FROM person WHERE is_self = 1')?.id;
  const selfPerson = existingSelf ?? 'per_self_test';
  if (!existingSelf) store.db.query(`INSERT INTO person (id, name, is_self, updated_at) VALUES (?, 'Me', 1, ?)`).run(selfPerson, clock);
  store.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(selfPerson, aliasId);
  const aliasMsg = post(d, 'dm', 'self-alias', 'come now urgent');
  expect(await triage.decide(aliasMsg, clock)).toBeNull();
});
