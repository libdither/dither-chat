import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { elsewhereNoun, placeRuns, rollupSummary, spanLabel, splitWhisper, timeBuckets } from '../src/elsewhere.ts';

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
  // Only the single newest awaiting relevant place ('crew') becomes a whisper hairline quote.
  expect(s.whispers.map((r) => r.place)).toEqual(['crew']);
  // The whispered focus message is excluded from the rollup, while crew's earlier message + other places stay in the rollup.
  expect(s.rollupItems.length).toBe(4);
  expect(s.primaryRuns.map((r) => r.place)).toEqual(['old-wait', 'crew', 'cabin']);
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
