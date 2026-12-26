import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { elsewhereNoun, placeRunKey, placeRuns, rollupSummary, spanLabel, splitWhisper, TIME_CLUSTER_GAP_MS, timeBuckets, timePlaceRuns, voiceDuration, voiceTotalMs } from '../src/elsewhere.ts';

// Whisper + switchable elsewhere helpers (docs/chats.md "Elsewhere").
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 2, 15, 0).getTime(); // Dec 2, 2026 3:00 PM local

const item = (place: string, ts: number, o: Partial<P.ElsewhereView> = {}): P.ElsewhereView => ({
  place,
  placeKind: 'conversation',
  title: place,
  others: [],
  messageId: `${place}-${ts}`,
  ts,
  unread: false,
  awaits: false,
  relevance: 0.1,
  tier: 'all',
  ...o,
});

test('placeRuns gathers groups, mail threads and feed posts by place at newest message', () => {
  const runs = placeRuns([
    item('crew', 1, { tier: 'relevant', relevance: 0.6 }),
    item('mth_a', 2, { placeKind: 'mail-thread', title: 'Re: Dinner', tier: 'relevant', relevance: 0.7, awaits: true }),
    item('crew', 3, { tier: 'active', relevance: 0.3 }),
    item('posts:x', 4, { placeKind: 'feed', title: 'X posts', tier: 'all', relevance: 0.08 }),
  ]);
  expect(runs.map((r) => [r.place, r.items.length, r.tier, r.row.waits])).toEqual([
    ['mth_a', 1, 'relevant', true],
    ['crew', 2, 'relevant', false],
    ['posts:x', 1, 'all', false],
  ]);
});

test('splitWhisper picks at most one newest awaiting relevant place plus pinned places, rolling up everything else', () => {
  const runs = placeRuns([
    item('old-wait', NOW - 3 * DAY, { tier: 'relevant', relevance: 0.9, awaits: true }),
    item('crew', NOW - 2 * DAY, { tier: 'relevant', relevance: 0.7 }),
    item('crew', NOW - 1_000, { tier: 'relevant', relevance: 1, awaits: true }),
    item('cabin', NOW - DAY, { placeKind: 'mail-thread', title: 'Re: Cabin', tier: 'active', relevance: 0.35 }),
    item('big', NOW - 5_000, { tier: 'all', relevance: 0.1 }),
  ]);

  const s = splitWhisper(runs, () => undefined);
  // Only the single newest awaiting relevant place ('crew') becomes a whisper row.
  expect(s.whispers.map((r) => r.place)).toEqual(['crew']);
  // The whispered place unfolds into all of its own messages, so it is not duplicated in the rollup.
  expect(s.rollupItems.length).toBe(3);
  expect(s.primaryRuns.map((r) => r.place)).toEqual(['old-wait', 'cabin']);
  expect(s.quieterRuns.map((r) => r.place)).toEqual(['big']);

  // Pinned ('open') places join whispers too; 'closed' demotes an awaiting place back into the rollup.
  const pinned = splitWhisper(runs, (r) => (r.place === 'cabin' ? 'open' : r.place === 'crew' ? 'closed' : undefined));
  expect(pinned.whispers.map((r) => r.place)).toEqual(['old-wait', 'cabin']);
});

test('rollupSummary, elsewhereNoun, and spanLabel handle single-day, multi-week, mail, and feed sets', () => {
  const sameDayItems = [
    item('gc1', NOW - 20_000, { title: 'GC 1' }),
    item('gc2', NOW - 10_000, { title: 'GC 2' }),
  ];
  expect(spanLabel(sameDayItems, NOW)).toBe('');
  expect(rollupSummary(sameDayItems, placeRuns(sameDayItems), NOW)).toBe('2 messages in GC 1, GC 2');

  const emails = [
    item('mth_1', NOW - 30_000, { placeKind: 'mail-thread', title: 'Re: Q4 budget' }),
    item('mth_2', NOW - 10_000, { placeKind: 'mail-thread', title: 'Fwd: Offsite' }),
  ];
  expect(elsewhereNoun(emails)).toBe('emails');
  expect(rollupSummary(emails, placeRuns(emails), NOW)).toBe('2 emails in Q4 budget, Offsite');

  const multiWeek = [
    item('g1', NOW - 18 * DAY),
    item('g2', NOW - 10 * DAY),
    item('g3', NOW - 3 * DAY),
    item('g4', NOW - 1_000),
  ];
  expect(spanLabel(multiWeek, NOW)).toContain('– Today');
  expect(rollupSummary(multiWeek, placeRuns(multiWeek), NOW)).toContain('4 messages across 4 places');
});

test('timeBuckets groups multi-week inter-DM gaps into chronological human chapters', () => {
  const items = [
    item('g1', NOW - 16 * DAY),
    item('g2', NOW - 10 * DAY),
    item('g3', NOW - 3 * DAY),
    item('g4', NOW - DAY),
    item('g5', NOW - 1_000),
  ];
  const buckets = timeBuckets(items, NOW);
  expect(buckets.map((b) => b.key)).toEqual(['week-2', 'last-week', 'this-week', 'yesterday', 'today']);
  expect(buckets.at(-2)!.label).toBe('Yesterday');
  expect(buckets.at(-1)!.label).toBe('Today');
});

test('timePlaceRuns groups messages in the same place around the same time while preserving chronological splits', () => {
  const MIN = 60_000;
  const H = 60 * MIN;
  const t0 = NOW - 6 * H;
  const items = [
    // Morning burst: g1 and g2 interleaved within minutes -> grouped into one run per place
    item('g1', t0, { messageId: 'm1' }),
    item('g2', t0 + 2 * MIN, { messageId: 'm2' }),
    item('g1', t0 + 5 * MIN, { messageId: 'm3' }),
    item('g2', t0 + 6 * MIN, { messageId: 'm4' }),
    // Later burst in g1 past TIME_CLUSTER_GAP_MS -> separate chronological cluster
    item('g1', t0 + 5 * MIN + TIME_CLUSTER_GAP_MS + MIN, { messageId: 'm5' }),
    item('g1', t0 + 5 * MIN + TIME_CLUSTER_GAP_MS + 10 * MIN, { messageId: 'm6' }),
  ];

  const clusters = timePlaceRuns(items);
  expect(clusters.map((c) => [c.place, c.items.map((x) => x.messageId)])).toEqual([
    ['g1', ['m1', 'm3']],
    ['g2', ['m2', 'm4']],
    ['g1', ['m5', 'm6']],
  ]);

  const buckets = timeBuckets(items, NOW);
  expect(buckets).toHaveLength(1);
  expect(buckets[0].clusters.map((c) => [c.place, c.items.length])).toEqual([
    ['g1', 2],
    ['g2', 2],
    ['g1', 2],
  ]);
});

test('voice stretches keep separate runs from text in the same channel and format durations cleanly', () => {
  const MIN = 60_000;
  const H = 60 * MIN;
  expect(voiceDuration(45 * MIN)).toBe('45 min');
  expect(voiceDuration(90 * MIN)).toBe('1 h 30 min');
  expect(voiceDuration(120 * MIN)).toBe('2 h');
  expect(voiceDuration(11 * H + 25 * MIN)).toBe('11 h');

  const v1 = item('cnv_hangout', NOW - 3 * H, {
    placeKind: 'voice',
    title: '#hangout',
    messageId: 'vc:cnv_hangout:1',
    voiceFrom: NOW - 4 * H,
    voiceTo: NOW - 3 * H,
    others: ['You', 'Mara'],
    tier: 'relevant',
  });
  const v2 = item('cnv_hangout', NOW - 1 * H, {
    placeKind: 'voice',
    title: '#hangout',
    messageId: 'vc:cnv_hangout:2',
    voiceFrom: NOW - 2 * H - 30 * MIN,
    voiceTo: NOW - 1 * H,
    others: ['Mara'],
    tier: 'active',
  });
  const txt = item('cnv_hangout', NOW - 2 * H, {
    placeKind: 'conversation',
    title: '#hangout',
    messageId: 'msg_1',
    tier: 'active',
  });

  // Same conversationId produces two distinct runs (voice vs text).
  const runs = placeRuns([v1, txt, v2]);
  expect(runs.map((r) => [placeRunKey(r.row.e), r.placeKind, r.items.length])).toEqual([
    ['cnv_hangout', 'conversation', 1],
    ['voice:cnv_hangout', 'voice', 2],
  ]);
  expect(voiceTotalMs([v1, v2])).toBe(150 * MIN);
  expect(elsewhereNoun([v1, v2])).toBe('sessions');
  expect(rollupSummary([v1, v2], placeRuns([v1, v2]), NOW)).toBe('2 h 30 min in voice (hangout)');
  expect(rollupSummary([v1, txt, v2], runs, NOW)).toBe('1 message & 2 h 30 min in voice in #hangout, hangout');

  // timePlaceRuns measures gap from voiceFrom to previous session's end (30 min <= 2h -> clustered together even though v2 lasted 1.5h).
  const clusters = timePlaceRuns([v1, v2]);
  expect(clusters).toHaveLength(1);
  expect(clusters[0].items).toHaveLength(2);
});
