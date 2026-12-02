import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { compactSummary, partitionRuns, placeRuns, ROWS_SHOWN } from '../src/elsewhere.ts';

// Unified elsewhere UI helpers (docs/chats.md "Elsewhere").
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

test('partitionRuns promotes relevant runs up to ROWS_SHOWN and splits compacted runs into progressive peel layers', () => {
  const runs = placeRuns([
    item('awaiting', 1, { tier: 'relevant', relevance: 1, awaits: true }),
    item('rel1', 2, { tier: 'relevant', relevance: 0.8 }),
    item('rel2', 3, { tier: 'relevant', relevance: 0.7 }),
    item('rel3', 4, { tier: 'relevant', relevance: 0.6 }),
    item('rel4', 5, { tier: 'relevant', relevance: 0.5 }),
    item('act1', 6, { tier: 'active', relevance: 0.3 }),
    item('all1', 7, { tier: 'all', relevance: 0.1 }),
  ]);
  // Awaiting (open) + top 3 closed relevant show; 4th relevant + active form layer 0, broad 'all' forms layer 1.
  const part = partitionRuns(runs, (r) => r.row.waits);
  expect(part.shown.map((r) => r.place)).toEqual(['awaiting', 'rel1', 'rel2', 'rel3']);
  expect(part.shown.length - 1).toBe(ROWS_SHOWN);
  expect(part.layers.map((l) => l.map((r) => r.place))).toEqual([['rel4', 'act1'], ['all1']]);

  // When every compacted run is in the same tier, one single peel layer suffices.
  const sameTier = placeRuns([
    item('all1', 10, { tier: 'all', relevance: 0.12 }),
    item('all2', 11, { tier: 'all', relevance: 0.08 }),
  ]);
  expect(partitionRuns(sameTier, () => false).shown).toEqual([]);
  expect(partitionRuns(sameTier, () => false).layers.map((l) => l.map((r) => r.place))).toEqual([['all1', 'all2']]);

  // Manually pinned open ('Always') promotes a lower-tier place directly into shown.
  expect(partitionRuns(sameTier, (r) => r.place === 'all2').shown.map((r) => r.place)).toEqual(['all2']);
  expect(partitionRuns(sameTier, (r) => r.place === 'all2').layers.map((l) => l.map((r) => r.place))).toEqual([['all1']]);
});

test('compactSummary formats compact counts and place names', () => {
  const runs = placeRuns([
    item('gc1', 1, { title: 'GC 1' }),
    item('gc1', 2, { title: 'GC 1' }),
    item('gc2', 3, { title: 'GC 2' }),
    item('gc3', 4, { title: 'GC 3' }),
    item('gc4', 5, { title: 'GC 4' }),
  ]);
  expect(compactSummary(runs)).toBe('5 messages in GC 1, GC 2, GC 3, +1 more');

  const feeds = placeRuns([
    item('x1', 1, { placeKind: 'feed', title: 'X posts' }),
    item('x1', 2, { placeKind: 'feed', title: 'X posts' }),
  ]);
  expect(compactSummary(feeds)).toBe('2 posts in X posts');
});
