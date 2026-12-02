import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { compactSummary, GLANCE_INITIAL, glanceSlice, partitionRuns, placeRuns, ROWS_SHOWN } from '../src/elsewhere.ts';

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

test('partitionRuns promotes matching tiers up to ROWS_SHOWN and compacts everything else', () => {
  const runs = placeRuns([
    item('awaiting', 1, { tier: 'relevant', relevance: 1, awaits: true }),
    item('rel1', 2, { tier: 'relevant', relevance: 0.8 }),
    item('rel2', 3, { tier: 'relevant', relevance: 0.7 }),
    item('rel3', 4, { tier: 'relevant', relevance: 0.6 }),
    item('rel4', 5, { tier: 'relevant', relevance: 0.5 }),
    item('act1', 6, { tier: 'active', relevance: 0.3 }),
    item('all1', 7, { tier: 'all', relevance: 0.1 }),
  ]);
  // At 'relevant': awaiting (open) + top 3 closed relevant show; 4th relevant + active + all compact.
  const rel = partitionRuns(runs, 'relevant', (r) => r.row.waits);
  expect(rel.shown.map((r) => r.place)).toEqual(['awaiting', 'rel1', 'rel2', 'rel3']);
  expect(rel.shown.length - 1).toBe(ROWS_SHOWN);
  expect(rel.compacted.map((r) => r.place)).toEqual(['rel4', 'act1', 'all1']);

  // At 'off': nothing shows or compacts.
  expect(partitionRuns(runs, 'off', () => false)).toEqual({ shown: [], compacted: [] });

  // With only active + all places: at 'relevant' all compact, at 'active' active promotes.
  const quiet = placeRuns([
    item('act1', 10, { tier: 'active', relevance: 0.35 }),
    item('all1', 11, { tier: 'all', relevance: 0.1 }),
  ]);
  expect(partitionRuns(quiet, 'relevant', () => false).shown).toEqual([]);
  expect(partitionRuns(quiet, 'relevant', () => false).compacted.map((r) => r.place)).toEqual(['act1', 'all1']);
  expect(partitionRuns(quiet, 'active', () => false).shown.map((r) => r.place)).toEqual(['act1']);
  expect(partitionRuns(quiet, 'all', () => false).shown.map((r) => r.place)).toEqual(['act1', 'all1']);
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

test('glanceSlice picks initial matching places and puts the rest behind Show more places', () => {
  const p = (id: string, tier: Exclude<P.Widen, 'off'>, awaits = false): P.ElsewherePlaceSummary => ({
    place: id,
    placeKind: 'conversation',
    title: id,
    others: [],
    messageId: `m-${id}`,
    ts: 100,
    count: 1,
    unread: false,
    awaits,
    relevance: tier === 'relevant' ? 0.8 : tier === 'active' ? 0.3 : 0.1,
    tier,
  });
  const list = [p('r1', 'relevant', true), p('r2', 'relevant'), p('a1', 'active'), p('x1', 'all')];
  const s = glanceSlice(list, 'relevant');
  expect(s.initial.map((x) => x.place)).toEqual(['r1', 'r2']);
  expect(s.more.map((x) => x.place)).toEqual(['a1', 'x1']);

  // Many relevant places still cap at GLANCE_INITIAL
  const many = Array.from({ length: GLANCE_INITIAL + 3 }, (_, i) => p(`r${i}`, 'relevant'));
  const sMany = glanceSlice(many, 'relevant');
  expect(sMany.initial).toHaveLength(GLANCE_INITIAL);
  expect(sMany.more).toHaveLength(3);

  // If nothing matches relevant, still show up to 3 most recent places
  const onlyAll = [p('x1', 'all'), p('x2', 'all'), p('x3', 'all'), p('x4', 'all')];
  const sAll = glanceSlice(onlyAll, 'relevant');
  expect(sAll.initial).toHaveLength(3);
  expect(sAll.more).toHaveLength(1);
});
