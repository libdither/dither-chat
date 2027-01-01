/**
 * One loudness scale (loudness.ts, loudlearn.ts, docs/notifications.md): the bands from want (social topology,
 * intimacy, novelty, smooth participation), can-wait, owed and the moment; your rules on top; each answer moving only
 * the part it names; single-mark calibration without explosion; negative implicit outcomes; and the hub deciding by it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { asBand, bandOf, LOUD_BANDS } from '@dither-chat/protocol';
import { judgedAlert, type Example, type Facts } from '../src/learn.ts';
import { BAND_DECISION, emptyAttnModel, intimacyOf, loudness, momentKeys, NEGATIVE_HALF_LIFE, negativeAnswerWeight, participationOf, readAffinityOf, trainAttn, wantPrior, type AttnExample, type LoudInput, type Moment } from '../src/loudness.ts';
import { InboxSourceRegistry } from '../src/sources/registry.ts';
import { behaviourLabel, isNegativeAnswer, LoudLearner, markRouted, reengagementTurns, routed } from '../src/loudlearn.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { dayBounds, dayOf, loudnessScores } from '../src/scorecard.ts';
import { Hindsight } from '../src/hindsight.ts';
import { saidOf } from '../src/calfeed.ts';
import { Triage } from '../src/triage.ts';
import { TriageVotes } from '../src/votes.ts';
import { memTempDir } from './fixtures/memdir.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const facts = (f: Partial<Facts> = {}): Facts => ({ network: 'signal', shape: 'direct', conversation: 'c1', spaces: [], author: 'p1', bot: false, mention: false, reply: false, question: false, urgent: false, active: false, media: false, base: 'drop', known: true, ...f });
const free: Moment = { desk: false, hour: 14, sinceSound: null };
const input = (x: Partial<LoudInput> = {}): LoudInput => ({ facts: facts(), words: ['coming', 'leave'], alert: 0.9, part: participationOf('direct', 2, null, 0), moment: free, ...x });

describe('the scale', () => {
  const m = emptyAttnModel();

  test('a DM that cannot wait sounds; at a desk it shows silently', () => {
    const now = loudness(input(), m);
    expect(now.band).toBe('sound');
    expect(now.loudness).toBeGreaterThanOrEqual(80);
    expect(bandOf(now.loudness)).toBe(now.band);
    const maybe = loudness(input({ alert: 0.5 }), m);
    expect(maybe.band).toBe('sound');
    const desk = loudness(input({ alert: 0.5, moment: { ...free, desk: true } }), m);
    expect(desk.loudness).toBeLessThan(maybe.loudness);
    expect(desk.band).not.toBe('sound');
    expect(desk.reasons.some((r) => r.text === 'A computer is in use' && r.by < 0)).toBe(true);
  });

  test('a busy channel or idle group stays out of the way; a friend DM still shows silently', () => {
    const channel = loudness(input({ facts: facts({ shape: 'channel', author: 'p9', known: false, native: 'mentions', notify: false }), alert: undefined, part: participationOf('channel', 0, null, 0) }), m);
    expect(channel.band).toBe('unread');
    // A small idle group you have not participated in waits in the inbox, not the shade.
    const smallIdle = loudness(input({ facts: facts({ shape: 'group', members: 4 }), alert: undefined, part: participationOf('group', 4, null, 0) }), m);
    expect(smallIdle.band).toBe('inbox');
    // A large megagroup (100+ members) stays quiet in unread.
    const mega = loudness(input({ facts: facts({ shape: 'group', members: 120 }), alert: undefined, part: participationOf('group', 120, null, 0) }), m);
    expect(mega.band).toBe('unread');
    // A friend's "ok" in a DM shows now, silently.
    expect(loudness(input({ alert: 0.01 }), m).band).toBe('show');
  });

  test('social topology: group intimacy, smooth participation decay, and first-contact novelty', () => {
    expect(intimacyOf('direct')).toBe(1);
    expect(intimacyOf('group', 4)).toBeCloseTo(0.5, 4);
    expect(intimacyOf('group', 100)).toBeLessThan(0.16);
    expect(intimacyOf('channel')).toBe(0.1);
    // Brand-new small group (<=10 members, novel=true) surfaces at show even with zero prior self messages.
    const novelSmall = loudness(input({ facts: facts({ shape: 'group', members: 4, novel: true }), alert: undefined, part: participationOf('group', 4, null, 0) }), m);
    expect(novelSmall.band).toBe('show');
    expect(wantPrior(facts({ shape: 'group', members: 4, novel: true }), participationOf('group', 4, null, 0))).toBeGreaterThanOrEqual(0.8);
    // Smooth participation decay: in a 118-person group, active 5m ago shows silently, but 2h later decays back to unread (no 24h cliff).
    const activeMega = loudness(input({ facts: facts({ shape: 'group', members: 118 }), alert: 0.01, part: participationOf('group', 118, 5 * MIN, 0) }), m);
    const laterMega = loudness(input({ facts: facts({ shape: 'group', members: 118 }), alert: 0.01, part: participationOf('group', 118, 2 * HOUR, 0) }), m);
    expect(activeMega.band).toBe('show');
    expect(laterMega.band).toBe('unread');
    // In a small 4-person group where you regularly answer (habit), calm messages show silently.
    const regularSmall = loudness(input({ facts: facts({ shape: 'group', members: 4 }), alert: 0.01, part: participationOf('group', 4, 3 * DAY, 0.5) }), m);
    expect(regularSmall.band).toBe('show');
    expect(regularSmall.loudness).toBeGreaterThan(loudness(input({ facts: facts({ shape: 'group', members: 4 }), alert: 0.01, part: participationOf('group', 4, null, 0) }), m).loudness);
  });

  test('closeness bonds, active speakers, and trailing chatter velocity shape group want smoothly', () => {
    // Active speakers vs lurkers: a 40-member group with only 4 active speakers is warmer than one with 35 active speakers.
    expect(intimacyOf('group', 40, 4, 30)).toBeGreaterThan(intimacyOf('group', 40, 35, 30));
    // People-graph closeness boosts a close friend in a group over a stranger in the same group.
    const basePart = participationOf('group', 12, null, 0);
    const stranger = loudness(input({ facts: facts({ shape: 'group', members: 12, known: false, authorBond: 0, chatBond: 0 }), alert: undefined, part: basePart }), m);
    const closeFriend = loudness(input({ facts: facts({ shape: 'group', members: 12, known: true, authorBond: 0.9, chatBond: 0.8 }), alert: undefined, part: basePart }), m);
    expect(closeFriend.loudness).toBeGreaterThan(stranger.loudness);
    // Trailing chatter velocity damps a noisy 6-person group where you never speak, but spares one where you actively participate.
    const quietSmall = participationOf('group', 6, null, 0, { msgsPerDay: 1, activeSpeakers: 3, share: 0, total: 10 });
    const noisyLurk = participationOf('group', 6, null, 0, { msgsPerDay: 100, activeSpeakers: 5, share: 0, total: 100 });
    const noisyMine = participationOf('group', 6, null, 0, { msgsPerDay: 100, activeSpeakers: 5, share: 0.35, total: 100 });
    expect(wantPrior(facts({ shape: 'group', members: 6 }), noisyLurk)).toBeLessThan(wantPrior(facts({ shape: 'group', members: 6 }), quietSmall));
    expect(wantPrior(facts({ shape: 'group', members: 6 }), noisyMine)).toBeGreaterThan(wantPrior(facts({ shape: 'group', members: 6 }), noisyLurk));
  });

  test('a second sound within minutes costs more than the first', () => {
    const first = loudness(input({ alert: 0.6 }), m);
    const burst = loudness(input({ alert: 0.6, moment: { ...free, sinceSound: 2 * MIN } }), m);
    expect(burst.loudness).toBeLessThan(first.loudness);
    expect(momentKeys({ ...free, sinceSound: 2 * MIN })).toContain('burst5');
    expect(momentKeys({ ...free, sinceSound: 20 * MIN })).toContain('burst30');
    expect(momentKeys({ ...free, hour: 2 })).toContain('hour:night');
  });

  test('your rules stay absolute: Always alert is 100, List only caps strictly at Inbox (< 30)', () => {
    expect(loudness(input({ rule: 'always', alert: 0.01 }), m)).toMatchObject({ loudness: 100, band: 'sound' });
    const listed = loudness(input({ rule: 'list' }), m);
    expect(listed.band).toBe('inbox');
    expect(listed.loudness).toBeLessThan(30);
  });

  test('the nudge: less readily sounds less, more readily more; nothing caps it', () => {
    const base = loudness(input({ alert: 0.5 }), m).loudness;
    expect(loudness(input({ alert: 0.5 }), m, 'less').loudness).toBeLessThan(base);
    expect(loudness(input({ alert: 0.5 }), m, 'more').loudness).toBeGreaterThan(base);
  });

  test('every band is stored as a code older apps know', () => {
    expect(BAND_DECISION).toEqual({ sound: 'push', show: 'quiet', inbox: 'digest', unread: 'drop' });
    // Four bands, no next look: what was 30 to 55 is the bottom of Show.
    expect(LOUD_BANDS).toEqual(['unread', 'inbox', 'show', 'sound']);
    expect([bandOf(5), bandOf(29.9), bandOf(30), bandOf(54), bandOf(79.9), bandOf(80)]).toEqual(['unread', 'inbox', 'show', 'show', 'show', 'sound']);
    expect(asBand('next')).toBe('show');
  });

  test('the reasons say how far each part moved it', () => {
    const r = loudness(input({ owed: 0.6 }), m).reasons;
    expect(r[0].by).toBe(0);
    const urgent = r.find((x) => x.text.startsWith("Can't wait an hour"));
    expect(urgent?.by).toBeGreaterThan(0);
    expect(r.some((x) => x.text === 'A direct message' && x.by > 0)).toBe(true);
    // A person waiting on you adds, most where it decides between a quiet row and the inbox.
    const later = (owed: number) => loudness(input({ facts: facts({ shape: 'group', members: 4 }), alert: 0.01, part: participationOf('group', 4, null, 0), owed }), m).loudness;
    expect(later(0.9)).toBeGreaterThan(later(0));
  });
});

describe('each answer moves only the part it names', () => {
  const base: AttnExample = { facts: facts({ shape: 'group', members: 4, conversation: 'g1', author: 'ann', spaces: ['s1'] }), words: ['deploy', 'failed'], part: participationOf('group', 4, 10 * MIN, 0), alert: 0.3, moment: { keys: ['all', 'hour:day', 'desk'], by: 0 }, weight: 0, at: 0 };
  const ans = (x: Record<string, unknown>) => ({ at: 0, scope: null, reason: null, wait: null, ...x });
  const fit = (rows: AttnExample[]) => trainAttn(rows, new Set(), 0);

  test('"not this chat" moves the chat alone', () => {
    const mm = fit(routed(ans({ answer: 'quieter', reason: 'not_chat' }), base, 1));
    expect(Object.keys(mm.want)).toEqual(['conv:g1']);
    expect(mm.want['conv:g1']).toBeLessThan(0);
    expect(mm.wait).toEqual({});
    expect(mm.moment).toEqual({});
  });

  test('"this person matters" moves the person, on want and owed', () => {
    const mm = fit(routed(ans({ answer: 'louder', reason: 'person_matters' }), base, 1));
    expect(Object.keys(mm.want)).toEqual(['author:ann']);
    expect(mm.owed['author:ann']).toBeGreaterThan(0);
  });

  test('"not this topic" moves the words alone', () => {
    const mm = fit(routed(ans({ answer: 'quieter', reason: 'not_topic' }), base, 1));
    expect(Object.keys(mm.want).every((k) => k.startsWith('w:'))).toBe(true);
  });

  test('"bad moment" moves the cost of that moment, not the message', () => {
    const mm = fit(routed(ans({ answer: 'quieter', reason: 'bad_moment' }), base, 1));
    expect(mm.want).toEqual({});
    expect(mm.wait).toEqual({});
    expect(mm.moment.desk).toBeGreaterThan(0);
    const free = fit(routed(ans({ answer: 'louder', reason: 'was_free' }), base, 1));
    expect(free.moment.desk).toBeLessThan(0);
  });

  test('"could have waited an hour" is a label for the can-wait buckets, want unchanged', () => {
    const mm = fit(routed(ans({ answer: 'could_wait', reason: 'could_wait', wait: 'hour' }), base, 1));
    expect(mm.want).toEqual({});
    expect(Object.values(mm.wait).every((w) => w < 0)).toBe(true);
    expect(mm.moment.all).toBeGreaterThan(0);
  });

  test('"I had already seen it" teaches nothing', () => {
    expect(routed(ans({ answer: 'quieter', reason: 'seen' }), base, 1)).toEqual([]);
  });

  test('Louder for the chat, with no why, moves the chat on both chances', () => {
    const mm = fit(routed(ans({ answer: 'louder', scope: 'chat' }), base, 1));
    expect(Object.keys(mm.want)).toEqual(['conv:g1']);
    expect(Object.keys(mm.wait)).toEqual(['conv:g1']);
  });

  test('Quieter on unaddressed group chatter scopes to conv&!you, sparing mentions, sender DMs, and urgent breakthroughs', () => {
    const groupF = facts({ shape: 'group', members: 4, conversation: 'g2', author: 'ann', native: 'all', notify: true, authorBond: 0.5, chatBond: 0.5 });
    const groupPart = participationOf('group', 4, null, 0.4, { msgsPerDay: 5, activeSpeakers: 4, share: 0.2, total: 80 }, 0.5);
    const groupBase: AttnExample = { facts: groupF, words: ['memes'], part: groupPart, weight: 0, at: 0 };
    const one = routed(ans({ answer: 'quieter', source: 'notification', band: 'show', sounded: 0 }), groupBase, 1);
    expect(one[0]).toMatchObject({ only: 'conv_ambient', want: 0, wait: [undefined, undefined, 0] });
    const m1 = fit(one);
    expect(Object.keys(m1.want)).toEqual(['conv:g2&!you']);
    expect(Object.keys(m1.wait)).toEqual(['conv:g2&!you']);

    // Sounded Quieter on an unaddressed group message still trains the 1-hour cut.
    const soundedOne = routed(ans({ answer: 'quieter', source: 'notification', band: 'sound', sounded: 1 }), groupBase, 1);
    expect(soundedOne[0]).toMatchObject({ only: 'conv_ambient', want: 0, wait: [undefined, 0, undefined] });

    // After repeated Quieter taps: calm group chatter drops below Inbox, while mentions, sender DMs, and urgent messages still come through.
    const dmIn: LoudInput = { facts: facts({ shape: 'direct', conversation: 'dm_ann', author: 'ann' }), words: ['hi'], alert: 0.01, part: participationOf('direct', 2, null, 0), moment: free };
    const dmBefore = loudness(dmIn, emptyAttnModel()).loudness;
    const mentionBefore = loudness({ facts: { ...groupF, mention: true }, words: ['ping'], part: groupPart, moment: free }, emptyAttnModel()).loudness;
    const m4 = fit(Array.from({ length: 4 }, (_, i) => routed(ans({ answer: 'quieter', source: 'notification', band: 'show', sounded: 0, at: i }), groupBase, 1)).flat());
    expect(loudness({ facts: groupF, words: ['memes'], part: groupPart, moment: free }, m4).band).toBe('unread');
    expect(loudness({ facts: { ...groupF, mention: true }, words: ['ping'], part: groupPart, moment: free }, m4).loudness).toBe(mentionBefore);
    expect(loudness(dmIn, m4).loudness).toBe(dmBefore);
    expect(loudness({ facts: groupF, words: ['fire'], part: groupPart, alert: 0.85, moment: free }, m4).band).toMatch(/^(show|sound)$/);
  });

  test('negative answers decay to zero with no floor and damp on later self-writing sessions', () => {
    const T = Date.UTC(2026, 11, 1, 12, 0);
    expect(negativeAnswerWeight(T, T)).toBe(1);
    expect(negativeAnswerWeight(T - NEGATIVE_HALF_LIFE, T)).toBeCloseTo(0.5, 6);
    expect(negativeAnswerWeight(T - 2 * NEGATIVE_HALF_LIFE, T)).toBeCloseTo(0.25, 6);
    // Unlike positive voteWeight (0.25 floor), old negative answers fade all the way to 0.
    expect(negativeAnswerWeight(T - 8 * NEGATIVE_HALF_LIFE, T)).toBe(0);
    // Each re-engagement session halves the weight again.
    expect(negativeAnswerWeight(T, T, 1)).toBeCloseTo(0.5, 6);
    expect(negativeAnswerWeight(T, T, 2)).toBeCloseTo(0.25, 6);
    expect(negativeAnswerWeight(T, T, 7)).toBe(0);

    // Messages right after clicking Quieter (< 1h) do not undo it; bursts within 1h count as one session.
    expect(reengagementTurns([T + 5 * MIN, T + 30 * MIN], T)).toBe(0);
    expect(reengagementTurns([T + 2 * HOUR, T + 2 * HOUR + 5 * MIN, T + 2 * HOUR + 20 * MIN], T)).toBe(1);
    expect(reengagementTurns([T + 2 * HOUR, T + 2 * HOUR + 10 * MIN, T + 5 * HOUR, T + DAY], T)).toBe(3);

    expect(isNegativeAnswer({ answer: 'quieter', source: 'notification', band: 'show', reason: null })).toBe(true);
    expect(isNegativeAnswer({ answer: 'louder', source: 'notification', band: 'show', reason: null })).toBe(false);
    expect(isNegativeAnswer({ answer: 'inbox', source: 'feed', band: 'show', reason: null })).toBe(true);
    expect(isNegativeAnswer({ answer: 'show', source: 'feed', band: 'show', reason: null })).toBe(false);
    expect(isNegativeAnswer({ answer: 'quieter', source: 'sheet', band: 'show', reason: 'seen' })).toBe(false);
  });

  test('single-mark calibration: one should_alert in a 101-member group does not explode calm messages, and moment updates shrink toward prior', () => {
    const megaF = facts({ shape: 'group', members: 101, conversation: 'mega', author: 'ann', known: false, notify: true, native: 'all' });
    const megaPart = participationOf('group', 101, null, 0);
    const marked = markRouted('should_alert', (x) => ({ facts: megaF, words: ['urgent'], part: megaPart, alert: judgedAlert(0.3, 0.2), weight: 1, at: 0, ...x }));
    const fitted = trainAttn(marked, new Set(), 0);
    const calm = loudness({ facts: { ...megaF, author: 'bob' }, words: ['hello'], part: megaPart, alert: 0.01, moment: free }, fitted);
    expect(calm.band).toBe('unread');
    expect(calm.loudness).toBeLessThan(15);
    // Repeated moment nudges stay bounded via L2 shrinkage instead of growing linearly.
    const manyBad = Array.from({ length: 20 }, (_, i) => routed(ans({ answer: 'quieter', reason: 'bad_moment', at: i }), base, 1)).flat();
    const mBad = trainAttn(manyBad, new Set(), 0);
    expect(mBad.moment.desk).toBeGreaterThan(0);
    expect(mBad.moment.desk).toBeLessThanOrEqual(1.5);
    const oneBad = trainAttn(routed(ans({ answer: 'quieter', reason: 'bad_moment' }), base, 1), new Set(), 0);
    expect(oneBad.moment.desk).toBeCloseTo(0.4, 2);
  });

  test('what you did: direct engagement positives and real negative burst outcomes', () => {
    const o = { id: 'm', conv: 'c', ts: 0, engaged: false, seenLive: false, nextOwn: null, answered: false, reacted: false, decision: 'quiet', notified: true, shown: true, suppressed: false, dismissed: false, tapped: null, tapDwell: null, opened: null, openDwell: null, burstFirst: true, lullFirst: true, unprompted: false, addressed: false, observed: 2 * DAY };
    expect(behaviourLabel({ ...o, answered: true, nextOwn: 10 * MIN })).toEqual({ want: 1, weight: 0.3 });
    expect(behaviourLabel({ ...o, reacted: true })).toEqual({ want: 1, weight: 0.3 });
    expect(behaviourLabel({ ...o, tapped: 10 * MIN, tapDwell: 20 })).toEqual({ want: 1, weight: 0.15 });
    // Quick reflex tap right after a sound is not a positive label.
    expect(behaviourLabel({ ...o, decision: 'push', tapped: 30_000, tapDwell: 20 })).toBeNull();
    expect(behaviourLabel({ ...o, decision: 'push', tapped: 30 * MIN, tapDwell: 20 })).toEqual({ want: 1, weight: 0.15 });
    // Neither a short nor a long read establishes worth.
    expect(behaviourLabel({ ...o, notified: false, shown: false, unprompted: true, opened: 30 * MIN, openDwell: 8 })).toBeNull();
    expect(behaviourLabel({ ...o, notified: false, shown: false, unprompted: true, opened: 30 * MIN, openDwell: 20 })).toBeNull();
    // Negative implicit labels: dismissed, ignored notified burst after 24h, unengaged unaddressed burst.
    expect(behaviourLabel({ ...o, dismissed: true })).toEqual({ want: 0, weight: 0.1 });
    expect(behaviourLabel({ ...o, notified: true, shown: true, opened: null, observed: 2 * DAY })).toEqual({ want: 0, weight: 0.08 });
    expect(behaviourLabel({ ...o, notified: false, shown: false, opened: null, observed: 2 * DAY })).toEqual({ want: 0, weight: 0.03 });
  });
});

describe('through the hub', () => {
  let dir: string;
  let store: Store;
  let acc: AccountRow;
  let triage: Triage;
  let votes: TriageVotes;
  let loud: LoudLearner;
  let n = 0;
  const conv = (nativeId: string) => store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', nativeId)!.id;
  const post = (conversation: string, author: string, ts: number, body = 'are you still coming? we leave soon') => {
    const nativeId = `m${++n}`;
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts, body }, live: true });
    return store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!.id;
  };
  const decide = async (id: string, now: number) => {
    const d = (await triage.decide(id, now))!;
    store.setTriage(id, d, d.facts);
    return d;
  };

  beforeAll(() => {
    dir = memTempDir('dither-loud-');
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true, displayName: 'Me' } });
    acc = store.accounts().find((x) => x.id === acc.id)!;
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann', 'me'] } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'g', shape: 'group', name: 'Club', participants: ['ann', 'bo', 'cy', 'me'] } });
    triage = new Triage(store);
    triage.judge = async (text) => (/coming|leave/.test(text) ? 0.6 : 0.01);
    votes = new TriageVotes(store, triage);
    loud = new LoudLearner(store);
    loud.mark = (id, marks) => void votes.mark(id, marks);
    triage.loud = loud;
    triage.momentOf = () => ({ desk: false, sinceSound: null });
  });
  afterAll(() => {
    votes.stop();
    loud.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the scale decides directly and stores loudness beside the decision', async () => {
    const T = Date.UTC(2026, 10, 5, 14, 0);
    const id = post('dm', 'ann', T - 40 * MIN);
    const d = await decide(id, T - 40 * MIN);
    expect(d.decision).toBe('push');
    expect(d.loud?.live).toBe(true);
    expect(d.loud?.band).toBe('sound');
    const row = store.one<{ loud: number }>('SELECT loud FROM triage WHERE message_id = ?', id)!;
    expect(row.loud).toBe(d.loud!.loudness);
    const view = store.messageView(id)!;
    // Only the number rides with the message; the Why sheet asks for the rest.
    expect(view.triage?.loudness).toBe(d.loud!.loudness);
  });

  test('the band decides for groups too, including first-contact novelty for brand-new small groups', async () => {
    const T = Date.UTC(2026, 10, 5, 15, 0);
    const id = post('g', 'bo', T - 30 * MIN, 'lunch pics from saturday');
    const d = await decide(id, T - 30 * MIN);
    expect(d.loud?.live).toBe(true);
    expect(d.facts?.novel).toBe(true);
    expect(d.loud?.band).toBe('show');
    expect(d.decision).toBe(BAND_DECISION[d.loud!.band]);
  });

  test('answers teach without prompting for an explanation', async () => {
    const T = Date.now();
    const a = post('dm', 'ann', T - 50 * MIN);
    await decide(a, T - 50 * MIN);
    const first = loud.answer({ messageId: a, answer: 'quieter', source: 'sheet' });
    expect(first.why).toBeUndefined();
    // Quieter also stands as today's mark on the alert.
    expect(store.one<{ alert_mark: number }>('SELECT alert_mark FROM triage WHERE message_id = ?', a)!.alert_mark).toBe(0);
    expect(loud.answer({ messageId: a, answer: 'louder', source: 'sheet' }).why).toBeUndefined();
    const b = post('g', 'ann', T - 45 * MIN, 'build failed again');
    await decide(b, T - 45 * MIN);
    expect(loud.answer({ messageId: b, answer: 'quieter', source: 'sheet' }).why).toBeUndefined();
    expect(loud.answer({ messageId: b, answer: 'could_wait', source: 'sheet' }).why).toBeUndefined();
    expect(loud.answer({ messageId: b, answer: 'louder', source: 'sheet' }).why).toBeUndefined();
  });

  test('a vote follows the message, replaces the previous example and undoes cleanly', async () => {
    const T = Date.now();
    const id = post('dm', 'ann', T - 42 * MIN);
    await decide(id, T - 42 * MIN);
    const vote = () => store.one<{ answer: string; effect: string }>(`SELECT answer, effect FROM attn_answer WHERE message_id = ? AND source = 'vote'`, id);
    loud.vote(id, 'down', T);
    expect(store.messageView(id)!.triage?.rating).toBe('down');
    const prior = JSON.parse(vote()!.effect);
    expect(prior.priorDownvotes).toBe(0);
    expect(prior.before).toBeTruthy();
    loud.vote(id, 'up', T + 1);
    expect(store.messageView(id)!.triage?.rating).toBe('up');
    expect(store.raw('SELECT id FROM attn_answer WHERE message_id = ?', id)).toHaveLength(1);
    loud.vote(id, null, T + 2);
    expect(store.messageView(id)!.triage?.rating).toBeUndefined();
    expect(vote()).toBeFalsy();
  });

  test('a read-mostly group qualifies for the urgency check, and a vote reports a rule ceiling', async () => {
    const now = Date.now();
    const participants = ['me', 'ann', ...Array.from({ length: 96 }, (_, i) => `reader${i}`)];
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'notes', shape: 'group', name: 'Notes', participants } });
    const cid = conv('notes');
    store.db.query(`INSERT INTO place_usage (kind, id, score, visit_score, score_at) VALUES ('conversation', ?, 3600, 8, ?)`).run(cid, now);
    const rated = await decide(post('notes', 'ann', now, 'an update'), now);
    expect(rated.facts?.judge).toBe(0.01);
    store.setRule('conversation', cid, 'digest');
    const mid = post('notes', 'ann', now + 1);
    const capped = await decide(mid, now + 1);
    expect(capped.facts?.judge).toBeUndefined();
    expect(loud.vote(mid, 'down', now + 2).conflict).toBe('List only');
    expect(store.messageView(mid)!.triage?.decision).toBe(capped.decision);
    loud.vote(mid, null, now + 3);
  });

  test('a correction about a chat, topic or moment never becomes a correction about its sender', () => {
    const now = Date.now();
    const h = new Hindsight(store.db);
    const elsewhere = () => h.posteriorFor('other-chat', 'peer', now).mean;
    const before = elsewhere();
    const chatBefore = h.posteriorFor('one-chat', null, now).mean;
    const put = store.db.query(`INSERT INTO attn_answer (id, author, conversation_id, at, answer, source, reason)
      VALUES (?, 'peer', 'one-chat', ?, 'quieter', 'sheet', ?)`);
    for (const reason of ['not_chat', 'not_topic', 'could_wait', 'seen', 'bad_moment']) put.run(reason, now, reason);
    h.refit(now);
    expect(elsewhere()).toBe(before);
    expect(h.posteriorFor('one-chat', null, now).mean).toBeLessThan(chatBefore);
    put.run('not_person', now, 'not_person');
    h.refit(now);
    expect(elsewhere()).toBeLessThan(before);
    store.db.query("DELETE FROM attn_answer WHERE author = 'peer'").run();
  });

  test('your words become a reason through the local model, and are not kept', async () => {
    const T = Date.now();
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'g-why', shape: 'group', name: 'Standup', participants: ['ann', 'bo', 'cy', 'me'] } });
    const id = post('g-why', 'ann', T - 44 * MIN, 'standup notes');
    await decide(id, T - 44 * MIN);
    const r = loud.answer({ messageId: id, answer: 'shouldnt', source: 'checkin' });
    loud.ask = async (q) => (q.includes('chat or channel') && q.includes('not care') ? 0.9 : 0.1);
    const w = await loud.why({ answerId: r.answerId, text: 'this group is just noise to me', until: T + 30 * DAY });
    expect(w.reason).toBe('not_chat');
    const row = store.one<Record<string, unknown>>('SELECT * FROM attn_answer WHERE id = ?', r.answerId)!;
    expect(row).toMatchObject({ reason: 'not_chat', texted: 1, until: T + 30 * DAY });
    expect(JSON.stringify(row)).not.toContain('noise');
    expect(loud.affinity({ conv: conv('g-why') })).toBeLessThan(0);
    // Forget it: gone from what was learned, and never learned again.
    loud.forget(`want|conv:${conv('g-why')}`, true);
    expect(loud.affinity({ conv: conv('g-why') })).toBe(0);
    loud.ask = null;
  });

  test('"could have waited" and "shouldn\'t have reached me" also record legacy triage marks for mail/notices', async () => {
    const T = Date.UTC(2026, 10, 5, 16, 0);
    const a = post('dm', 'ann', T - 20 * MIN);
    expect((await decide(a, T - 20 * MIN)).decision).toBe('push');
    loud.answer({ messageId: a, answer: 'could_wait', source: 'notification' });
    expect(store.one<{ alert_mark: number }>('SELECT alert_mark FROM triage WHERE message_id = ?', a)!.alert_mark).toBe(0);
    const b = post('g', 'cy', T - 19 * MIN, 'lunch pics from saturday');
    expect((await decide(b, T - 19 * MIN)).decision).not.toBe('push');
    loud.answer({ messageId: b, answer: 'shouldnt', source: 'checkin' });
    expect(store.one<{ less_mark: number }>('SELECT less_mark FROM triage WHERE message_id = ?', b)!.less_mark).toBe(1);
  });

  /** A mark as the route keeps it: on the tiers (votes.ts), then on the scale. */
  const mark = (id: string, marks: P.TriageMarks) => {
    votes.mark(id, marks);
    loud.fromMark(id, marks);
  };
  const marksOn = (id: string) => store.raw<{ id: string; answer: string; source: string }>('SELECT id, answer, source FROM attn_answer WHERE message_id = ? ORDER BY id', id);

  test('moving a notification replaces one correction, returning undoes it and stale undo leaves a newer vote alone', async () => {
    const now = Date.now();
    const messageId = post('dm', 'ann', now);
    await decide(messageId, now);
    const move = (answer: P.NotificationLevel, previous?: string) =>
      loud.answer({ messageId, source: 'notification', original: 'sound', answer, previous }, now).answerId;
    const view = () => store.messageView(messageId)!.triage!;
    loud.vote(messageId, 'up', now);
    expect(() => move('inbox')).toThrow('one notification level');
    expect(view().rating).toBe('up');
    const first = move('regular');
    expect(view().rating).toBeUndefined();
    expect(view().answer).toBe('could_wait');
    const next = move('silent', first);
    expect(marksOn(messageId).map(a => a.answer)).toEqual(['silent']);
    expect(() => move('sound', first)).toThrow('changed');
    expect(view().answer).toBe('quieter');
    move('sound', move('regular', next));
    expect(marksOn(messageId)).toEqual([]);
    expect(view().answer).toBeUndefined();
    const last = move('regular');
    loud.vote(messageId, 'up', now);
    expect(() => move('sound', last)).toThrow('changed');
    expect(view().rating).toBe('up');
  });

  test('Quieter on Silent teaches Inbox without a less-like-this mark or a read', async () => {
    const now = Date.now();
    const messageId = post('g', 'ann', now);
    await decide(messageId, now);
    const before = store.conversationView(conv('g'))!.vantages;
    loud.answer({ messageId, source: 'notification', original: 'silent', answer: 'inbox' }, now);
    const row = store.one<Record<string, unknown>>('SELECT * FROM attn_answer WHERE message_id = ?', messageId)!;
    expect(row).toMatchObject({ source: 'notification', answer: 'inbox', band: 'silent' });
    expect(saidOf('inbox', 'show')).toBe('inbox');
    expect(store.messageView(messageId)!.triage?.marks ?? {}).toEqual({});
    expect(store.conversationView(conv('g'))!.vantages).toEqual(before);
    const base = { facts: facts({ shape: 'group' }), words: [], weight: 1, at: now };
    const example = routed(row, base, 1)[0];
    expect(example).toMatchObject({ only: 'conv_ambient', wait: [0, 0, undefined] });
    expect(example.want).toBeUndefined();
    expect(isNegativeAnswer(row)).toBe(true);
    for (const [answer, wait] of [['sound', [1, 1, 1]], ['regular', [0, 1, 1]], ['silent', [0, 0, 1]]] as const) {
      const down = { ...row, band: 'sound', answer };
      expect(routed(down, base, 1)[0].wait).toEqual([...wait]);
      expect(saidOf(answer, 'sound')).toBe(answer === 'sound' ? 'sound' : 'show');
    }
    const up = { ...row, answer: 'regular' };
    expect(routed(up, base, 1)[0].want).toBe(1);
    expect(isNegativeAnswer(up)).toBe(false);
    mark(messageId, { alert: null, less: false });
    expect(marksOn(messageId)).toEqual([]);
  });

  test('a chat correction switches direction, replaces a thumb and undoes without losing a person preference', async () => {
    const now = Date.now();
    const id = post('g', 'ann', now, 'club schedule');
    await decide(id, now);
    store.db.query("UPDATE triage SET decision = 'quiet' WHERE message_id = ?").run(id);
    const say = (answer: 'louder' | 'quieter') => loud.answer({ messageId: id, answer, source: 'sheet' });
    const answers = () => marksOn(id).map((x) => x.answer);
    const view = () => store.messageView(id)!.triage!;
    say('louder');
    expect(view().marks).toEqual({ alert: true });
    say('quieter');
    expect(view().marks).toEqual({ less: true });
    expect(answers()).toEqual(['quieter']);
    say('louder');
    expect(view().marks).toEqual({ alert: true });
    expect(answers()).toEqual(['louder']);
    loud.vote(id, 'up');
    expect(answers()).toEqual(['show']);
    expect(view().marks ?? {}).toEqual({});
    say('quieter');
    expect(view().rating).toBeUndefined();
    expect(answers()).toEqual(['quieter']);
    loud.answer({ messageId: id, answer: 'louder', source: 'sheet', scope: 'person' });
    say('quieter');
    mark(id, { alert: null, less: false });
    expect(view().marks ?? {}).toEqual({});
    expect(view().answer).toBeUndefined();
    expect(answers()).toEqual(['louder']);
  });

  test('bell sound and no-sound answers persist on triage.answer and stay distinct from louder and quieter', async () => {
    const now = Date.now();
    const quietId = post('g', 'ann', now, 'team standup');
    await decide(quietId, now);
    store.db.query("UPDATE triage SET decision = 'quiet' WHERE message_id = ?").run(quietId);
    loud.answer({ messageId: quietId, answer: 'sooner', source: 'sheet' });
    expect(store.messageView(quietId)!.triage).toMatchObject({ answer: 'sooner', marks: { alert: true } });
    expect(loud.syncMarks()).toBe(0);
    loud.answer({ messageId: quietId, answer: 'louder', source: 'sheet' });
    expect(store.messageView(quietId)!.triage).toMatchObject({ answer: 'louder', marks: { alert: true } });
    expect(marksOn(quietId).map((x) => x.answer)).toEqual(['louder']);
    loud.vote(quietId, 'up');
    expect(store.messageView(quietId)!.triage?.answer).toBeUndefined();
    expect(store.messageView(quietId)!.triage?.rating).toBe('up');
    loud.vote(quietId, null);

    const pushId = post('dm', 'ann', now + 1, 'quick question');
    await decide(pushId, now + 1);
    store.db.query("UPDATE triage SET decision = 'push' WHERE message_id = ?").run(pushId);
    loud.answer({ messageId: pushId, answer: 'could_wait', source: 'sheet' });
    expect(store.messageView(pushId)!.triage).toMatchObject({ answer: 'could_wait', marks: { alert: false } });
    expect(store.messageView(pushId)!.triage?.marks?.less).toBeUndefined();
    loud.answer({ messageId: pushId, answer: 'quieter', source: 'sheet' });
    expect(store.messageView(pushId)!.triage).toMatchObject({ answer: 'quieter', marks: { alert: false, less: true } });
    expect(marksOn(pushId).map((x) => x.answer)).toEqual(['quieter']);
    mark(pushId, { alert: null, less: false });
    expect(store.messageView(pushId)!.triage?.answer).toBeUndefined();
    expect(marksOn(pushId)).toEqual([]);

    const base = { facts: { network: 'discord', shape: 'direct', conversation: 'c', spaces: [], author: 'a', bot: false, urgent: false, media: false, base: 'quiet' } as never, words: [], weight: 1, at: now, moment: { keys: ['desk'], by: 0 } };
    const noSoundEx = routed({ answer: 'could_wait', source: 'sheet', scope: null, reason: null, at: now }, base, 1)[0];
    const quieterEx = routed({ answer: 'quieter', source: 'sheet', scope: null, reason: null, at: now }, base, 1)[0];
    const soundEx = routed({ answer: 'sooner', source: 'sheet', scope: null, reason: null, at: now }, base, 1)[0];
    const louderEx = routed({ answer: 'louder', source: 'sheet', scope: null, reason: null, at: now }, base, 1)[0];
    expect(noSoundEx.want).toBeUndefined();
    expect(noSoundEx.moment?.by).toBeGreaterThan(0);
    expect(quieterEx.want).toBe(0);
    expect(soundEx.wait?.[0]).toBe(1);
    expect(soundEx.moment?.by).toBeLessThan(0);
    expect(louderEx.wait?.[0]).toBeUndefined();
  });

  test('a good decision on a message replaces its notification correction and reinforces the actual tier', async () => {
    const now = Date.now();
    const id = post('dm', 'ann', now);
    await decide(id, now);
    for (const [decision, expected] of [['push', 'sound'], ['quiet', 'show'], ['digest', 'inbox'], ['drop', 'less']]) {
      store.db.query('UPDATE triage SET decision = ? WHERE message_id = ?').run(decision, id);
      loud.answer({ messageId: id, answer: decision === 'push' ? 'could_wait' : 'louder', source: 'notification' });
      loud.vote(id, 'up');
      expect(marksOn(id).map((x) => x.answer)).toEqual([expected]);
      expect(store.messageView(id)!.triage?.marks ?? {}).toEqual({});
      loud.vote(id, null);
      expect(marksOn(id)).toEqual([]);
    }
  });

  test('each old mark is kept as the answer it is; a mark taken back takes it back', async () => {
    const T = Date.now();
    const a = post('dm', 'ann', T - 18 * MIN);
    await decide(a, T - 18 * MIN);
    mark(a, { alert: true });
    expect(marksOn(a)).toEqual([{ id: `mk_a_${a}`, answer: 'should_alert', source: 'mark' }]);
    mark(a, { alert: false, less: true });
    expect(marksOn(a).map((x) => x.answer)).toEqual(['alert_wrong', 'less']);
    mark(a, { alert: null, less: false });
    expect(marksOn(a)).toEqual([]);
  });

  test('a mark an answer stands for is not kept twice', async () => {
    const T = Date.now();
    const a = post('dm', 'ann', T - 17 * MIN);
    await decide(a, T - 17 * MIN);
    // Louder from a notification sets the mark itself; reading the marks again adds nothing.
    loud.answer({ messageId: a, answer: 'louder', source: 'notification' });
    expect(store.one<{ alert_mark: number }>('SELECT alert_mark FROM triage WHERE message_id = ?', a)!.alert_mark).toBe(1);
    expect(loud.syncMarks()).toBe(0);
    expect(marksOn(a).map((x) => x.source)).toEqual(['notification']);
  });


  test('the scorecard weighs the random half back by each question\'s chance, and leaves the least-sure half out', () => {
    const day = dayOf(new Date(2031, 2, 3, 12).getTime());
    const [from, to] = dayBounds(day);
    const put = store.db.query(`INSERT INTO checkin (id, side, message_id, arm, propensity, pool, shadow_band, created_at, answer) VALUES (?, ?, 'x', ?, ?, 1, ?, ?, ?)`);
    put.run('s1', 'sounded', 'random', 0.5 / 2, 'sound', from + HOUR, 'worth');
    put.run('s2', 'sounded', 'random', 0.5 / 8, 'show', from + HOUR, 'could_wait');
    put.run('s3', 'sounded', 'unsure', 0.5, 'sound', from + HOUR, 'shouldnt');
    put.run('q1', 'quiet', 'random', 0.5 / 100, 'next', from + HOUR, 'sooner');
    const gen = loudnessScores({ db: store.db, day, from, to, self: [], opens: null } as never);
    let r = gen.next();
    while (!r.done) r = gen.next();
    const by = Object.fromEntries(r.value.map((x) => [x.metric, x]));
    // 1/0.25 = 4 worth against 1/0.0625 = 16 could wait: 4 of 20.
    expect(by['attn.worth']).toMatchObject({ value: 0.2, n: 2 });
    expect(by['attn.could_wait'].value).toBe(0.8);
    expect(by['attn.shouldnt'].value).toBe(0);
    expect(by['attn.worth_shadow']).toMatchObject({ value: 1, n: 1 });
    expect(by['attn.missed']).toMatchObject({ value: 1, n: 1 });
    expect(by['attn.asked']).toMatchObject({ value: 4, extra: { answered: 4, skipped: 0 } });
    expect(by['foryou.worth'].value).toBeNull();
  });
});

describe('what you said in place teaches the scale', () => {
  let dir: string;
  let store: Store;
  let acc: AccountRow;
  let triage: Triage;
  let votes: TriageVotes;
  let n = 0;
  const post = (conversation: string, author: string, ts: number, body: string) => {
    const nativeId = `w${++n}`;
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts, body }, live: true });
    return store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!.id;
  };
  const decide = async (id: string, now: number) => {
    const d = (await triage.decide(id, now))!;
    store.setTriage(id, d, d.facts);
    return d;
  };
  const learners: LoudLearner[] = [];
  const fresh = (l: LoudLearner) => {
    learners.push(l);
    l.mark = (id, marks) => void votes.mark(id, marks);
    return l;
  };

  beforeAll(() => {
    dir = memTempDir('dither-loud-marks-');
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true, displayName: 'Me' } });
    acc = store.accounts().find((x) => x.id === acc.id)!;
    for (const who of ['ann', 'bo', 'cy']) store.ingest(acc, { t: 'identity', identity: { nativeId: who, displayName: who, contact: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'g', shape: 'group', name: 'Club', participants: ['ann', 'bo', 'cy', 'me'] } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'h', shape: 'group', name: 'Photos', participants: ['ann', 'bo', 'cy', 'me'] } });
    triage = new Triage(store);
    triage.judge = async () => 0.05;
    votes = new TriageVotes(store, triage);
    // Decisions keep their loudness and what it was worked out from (a learner of its own, as main.ts has).
    triage.loud = new LoudLearner(store);
    learners.push(triage.loud);
    triage.momentOf = () => ({ desk: false, sinceSound: null });
  });
  afterAll(() => {
    votes.stop();
    for (const l of learners) l.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('legacy fallback marks from before the scale are read at start, once, and learned at the first round', async () => {
    const T = Date.now();
    // Marks kept before the scale learned from them: a hub that has them and a model that never saw them.
    const loudish = [] as string[];
    const quiet = [] as string[];
    for (let i = 0; i < 6; i++) {
      const a = post('g', 'bo', T - (60 - i) * MIN, 'the server is down again');
      await decide(a, T - (60 - i) * MIN);
      loudish.push(a);
      const b = post('h', 'cy', T - (40 - i) * MIN, 'weekly photo dump');
      await decide(b, T - (40 - i) * MIN);
      quiet.push(b);
    }
    const probe = fresh(new LoudLearner(store));
    const was = { up: probe.loudNow(loudish[0])!, down: probe.loudNow(quiet[0])! };
    for (const a of loudish) store.triageMark(a, { alert: true }, T - 50 * MIN);
    for (const b of quiet) store.triageMark(b, { less: true }, T - 30 * MIN);
    // An old vote from before the tiers, at half weight.
    store.db.query(`UPDATE triage SET feedback = 'digest', feedback_at = ? WHERE message_id = ?`).run(T - 20 * DAY, quiet[0]);
    store.db.exec(`DELETE FROM attn_answer`);
    store.db.exec(`DELETE FROM meta WHERE key = 'attn_model'`);
    const l = fresh(new LoudLearner(store, undefined, true));
    const kept = store.raw<{ answer: string; n: number }>(`SELECT answer, COUNT(*) AS n FROM attn_answer WHERE source = 'mark' GROUP BY answer ORDER BY answer`);
    expect(kept).toEqual([
      { answer: 'less', n: 6 },
      { answer: 'should_alert', n: 6 },
    ]);
    // Again: nothing changes (each mark has its own answer id).
    expect(l.syncMarks()).toBe(0);
    expect(fresh(new LoudLearner(store, undefined, true)).syncMarks()).toBe(0);
    // The first round learns them: the marked server issues louder, the photo dumps quieter.
    l.daily(T);
    expect(l.loudNow(loudish[0])!).toBeGreaterThan(was.up);
    expect(l.loudNow(quiet[0])!).toBeLessThan(was.down);
    expect(l.signals(T)).toBe(12);
    // A model that has learned the marks does not need a round of its own after the next start.
    l.daily(T + MIN);
    const learnedAt = l.model.learnedAt;
    const again = fresh(new LoudLearner(store, undefined, true));
    again.daily(T + 2 * MIN);
    expect(again.model.learnedAt).toBe(learnedAt);
  });

  test('each mark moves the scale its own way, at full weight; an old vote at half', () => {
    const facts = { network: 'signal', shape: 'group', members: 4, conversation: 'c1', spaces: [], author: 'p1', bot: false, urgent: false, media: false, base: 'drop' } as never;
    const part = participationOf('group', 4, null, 0);
    const base: AttnExample = { facts, words: ['lunch'], part, alert: 0.1, weight: 0, at: 0 };
    const e = (x: Partial<AttnExample>): AttnExample => ({ ...base, ...x, weight: 1, at: 0 });
    const m0 = emptyAttnModel();
    const at = (rows: AttnExample[]) => loudness({ facts, words: ['lunch'], part, alert: 0.1, moment: free }, trainAttn(rows, new Set(), 0)).loudness;
    const start = loudness({ facts, words: ['lunch'], part, alert: 0.1, moment: free }, m0).loudness;
    const times = (k: number, x: AttnExample[]) => Array.from({ length: k }, () => x).flat();
    expect(at(times(5, markRouted('should_alert', e)))).toBeGreaterThan(start);
    expect(at(times(5, markRouted('less', e)))).toBeLessThan(start);
    // Alert was wrong says it could wait minutes, not that it was unwanted.
    const wrong = markRouted('alert_wrong', e);
    expect(wrong).toHaveLength(1);
    expect(wrong[0].want).toBeUndefined();
    expect(wrong[0].wait?.[0]).toBe(0);
    expect(markRouted('sound', e)[0]).toMatchObject({ want: 1, wait: [1, 1, 1] });
    expect(markRouted('nonsense', e)).toEqual([]);
  });

  test("a notification's buttons reach the scale, and count as signals given in place", async () => {
    const T = Date.now();
    const l = fresh(new LoudLearner(store));
    const a = post('g', 'ann', T - 9 * MIN, 'are we still on for tonight?');
    await decide(a, T - 9 * MIN);
    const signals = l.signals(T);
    const was = l.loudNow(a)!;
    for (const source of ['notification', 'notification', 'notification'] as const) l.answer({ messageId: a, answer: 'sooner', source }, T);
    expect(l.signals(T)).toBe(signals + 3);
    expect(l.loudNow(a)!).toBeGreaterThan(was);
    expect(l.answerExamples(T).filter((x) => x.at === T).length).toBe(3);
  });

  test("notices' and mail's marks teach it too, from where they are kept, and the old route takes them", async () => {
    const T = Date.now();
    const inbox = new InboxSourceRegistry();
    const l = fresh(new LoudLearner(store, inbox, true));
    const facts = { network: 'email', shape: 'direct', conversation: 'mail-thread', spaces: [], author: 'sender', bot: false, urgent: false, media: false, base: 'drop' } as never;
    const others: Example[] = [
      { facts, words: ['newsletter'], y: { important: 0 }, weight: 1, vote: true, at: T - HOUR },
      { facts, words: ['newsletter'], y: { alert: 0 }, weight: 1, vote: true, at: T - HOUR },
      { facts, words: ['newsletter'], label: 'drop', weight: 0.5, vote: true, at: T - DAY },
    ];
    inbox.register({ id: 'mail', voteExamples: () => others });
    const before = l.signals(T);
    const ex = l.otherExamples(T, true);
    expect(ex.map((x) => [x.want, x.wait?.[0], x.weight])).toEqual([
      [0, 0, 1],
      [undefined, 0, 1],
      [0, 0, 0.5],
    ]);
    expect(l.answerExamples(T).filter((x) => x.facts.conversation === 'mail-thread')).toHaveLength(3);
    expect(before).toBeGreaterThanOrEqual(3);
    // A notice's or mail's id on the old route: nothing of a chat message to keep, and no error.
    expect(() => l.fromMark('ntc_none', { less: true }, T)).not.toThrow();
    expect(l.model.want['conv:mail-thread'] ?? 0).toBeLessThan(0);
  });

  test('reading engagement decays but never increases worth', () => {
    const T = Date.UTC(2026, 10, 10, 12, 0);
    expect(readAffinityOf(null, T)).toBe(0);
    const active = readAffinityOf({ score: 3600, visitScore: 8, at: T }, T);
    const stale = readAffinityOf({ score: 3600, visitScore: 8, at: T - 14 * DAY }, T);
    expect(active).toBeGreaterThan(0.75);
    expect(stale).toBeLessThan(active);
    const f = facts({ shape: 'group', members: 18, known: false, author: 'p2', chatter: 0.7 });
    const noisy = { msgsPerDay: 40, share: 0, activeSpeakers: 12, total: 0 };
    const lurking = participationOf('group', 18, null, 0, noisy, active);
    const ignored = participationOf('group', 18, null, 0, noisy, 0);
    expect(wantPrior(f, lurking)).toBe(wantPrior(f, ignored));
  });

  test('LoudLearner.affinity reflects learned want and fires onLearn; desk-softened urgent DMs set deskToast', async () => {
    const T = new Date(2026, 10, 10, 14, 0).getTime();
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'aff', shape: 'group', name: 'AffinityChat', participants: ['ann', 'bo', 'cy', 'me'] } });
    const l = fresh(new LoudLearner(store));
    let learned = 0;
    l.onLearn = () => learned++;
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE name = 'AffinityChat'`)!.id;
    expect(l.affinity({ conv: convId })).toBe(0);
    const id = post('aff', 'ann', T - 5 * MIN, 'quick sync?');
    await decide(id, T - 5 * MIN);
    const r = l.answer({ messageId: id, answer: 'shouldnt', source: 'sheet' }, T);
    await l.why({ answerId: r.answerId, reason: 'not_chat' }, T);
    expect(learned).toBeGreaterThanOrEqual(2);
    expect(l.affinity({ conv: convId })).toBeLessThan(-0.1);

    // Desk-softened urgent DM: Show band with deskToast=true when desk=true alone kept it from Sound.
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-desk', shape: 'direct', participants: ['desk-peer', 'me'] } });
    const prevMoment = triage.momentOf;
    const prevJudge = triage.judge;
    triage.judge = async () => 0.06;
    const dm1 = post('dm-desk', 'desk-peer', T, 'can you check this soon?');
    triage.momentOf = () => ({ desk: false, sinceSound: null });
    const away = await decide(dm1, T);
    expect(away.loud?.band).toBe('sound');
    expect(away.deskToast).toBeUndefined();
    const dm2 = post('dm-desk', 'desk-peer', T + 1000, 'can you check this soon?');
    triage.momentOf = () => ({ desk: true, sinceSound: null });
    const atDesk = await decide(dm2, T + 1000);
    expect(atDesk.loud?.band).toBe('show');
    expect(atDesk.deskToast).toBe(true);
    triage.momentOf = prevMoment;
    triage.judge = prevJudge;
  });

  test('legacy fallback group Quieter fades over time and yields when you start writing in the group again', async () => {
    const T = Date.UTC(2026, 10, 15, 12, 0);
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'reeng', shape: 'group', name: 'ReengageGroup', participants: ['ann', 'bo', 'cy', 'me'] } });
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE name = 'ReengageGroup'`)!.id;
    const l = fresh(new LoudLearner(store, undefined, true));
    const msgId = post('reeng', 'ann', T - 5 * MIN, 'random chat');
    await decide(msgId, T - 5 * MIN);
    l.answer({ messageId: msgId, answer: 'quieter', source: 'notification' }, T);
    const wInitial = l.model.want[`conv:${convId}&!you`] ?? 0;
    expect(wInitial).toBeLessThan(0);
    expect(l.affinity({ conv: convId })).toBeLessThan(0);

    // A parting reply 10 minutes later does not erase the Quieter mark.
    post('reeng', 'me', T + 10 * MIN, 'heading out');
    l.learn(T + 30 * MIN);
    expect(l.model.want[`conv:${convId}&!you`] ?? 0).toBeCloseTo(wInitial, 3);

    // Returning in later sessions (>= 1h apart) damps the old negative answer so the group recovers.
    post('reeng', 'me', T + 2 * HOUR, 'actually back now');
    post('reeng', 'me', T + 2 * HOUR + 5 * MIN, 'good point');
    post('reeng', 'me', T + 5 * HOUR, 'count me in');
    l.learn(T + 6 * HOUR);
    const wAfter = l.model.want[`conv:${convId}&!you`] ?? 0;
    expect(wAfter).toBeGreaterThan(wInitial);

    // Long after with no fresh negative marks, the old negative answer decays completely to zero.
    l.learn(T + 250 * DAY);
    expect(l.model.want[`conv:${convId}&!you`]).toBeUndefined();
  });

  test('wait head pins global/negated/participation flags at 0 so explicit marks cannot inflate unrelated DMs', () => {
    const marked = Array.from({ length: 12 }, (_, i) =>
      markRouted('should_alert', (x) => ({
        facts: facts({ shape: 'direct', conversation: `dm_${i}`, author: `u_${i}`, native: 'all', notify: true, authorBond: 0.7 }),
        words: [`token${i}`],
        part: participationOf('direct', 2, 10 * MIN, 0.6, { msgsPerDay: 20, activeSpeakers: 2, share: 0.5, total: 50 }, 0.8),
        alert: 0.05,
        weight: 1,
        at: i,
        ...x,
      })),
    ).flat();
    const fitted = trainAttn(marked, new Set(), 100);
    // Entity/topic/space weights still learn, while non-entity flags stay strictly 0 (never emitted into wait).
    expect(Object.keys(fitted.wait).length).toBeGreaterThan(0);
    expect(Object.keys(fitted.wait).every((k) => /^(conv|author|space|w):/.test(k))).toBe(true);
    // An unrelated DM gets zero learned wait drift from those marks.
    const unrelated: LoudInput = {
      facts: facts({ shape: 'direct', conversation: 'dm_other', author: 'stranger', native: 'all', notify: true, authorBond: 0.7 }),
      words: ['calm'],
      part: participationOf('direct', 2, 10 * MIN, 0.6, { msgsPerDay: 20, activeSpeakers: 2, share: 0.5, total: 50 }, 0.8),
      alert: 0.05,
      moment: free,
    };
    expect(loudness(unrelated, fitted).parts.wait).toEqual(loudness(unrelated, emptyAttnModel()).parts.wait);
  });

  test('triage.ask aborts the judge AbortSignal when judgeTimeoutMs expires', async () => {
    const prevJudge = triage.judge;
    const prevTimeout = triage.judgeTimeoutMs;
    let aborted = false;
    try {
      triage.judgeTimeoutMs = 20;
      triage.judge = (_text, signal) =>
        new Promise<number | null>((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            resolve(null);
          });
        });
      const id = post('dm', 'ann', Date.now(), 'slow check');
      const d = await decide(id, Date.now());
      expect(d.unjudged).toBe(true);
      expect(aborted).toBe(true);
    } finally {
      triage.judge = prevJudge;
      triage.judgeTimeoutMs = prevTimeout;
    }
  });
});
