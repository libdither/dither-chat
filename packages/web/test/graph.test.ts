/**
 * Shared-attention-time people graph (src/graph/timeModel.ts, blobs.ts, force.ts):
 * reciprocal mutual minutes, Time vs % Share metric, switchable perspective (single & multi-POV),
 * multi-selection shared mutuals & bridges, platform filtering, smooth-min SDF blobs + non-member carving,
 * and spatial-hash force settling.
 */
import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { buildPlaceBlob, inPlaceBlob, smax, smin } from '../src/graph/blobs.ts';
import { ForceEngine } from '../src/graph/force.ts';
import {
  activePopoverFilterCount,
  applyPOV,
  buildTimeGraph,
  computeMultiWeb,
  computeSingleWeb,
  DEFAULT_GRAPH_FILTERS,
  DEFAULT_SETTINGS,
  finderKeyAction,
  hasActiveFilters,
  weighTimeGraph,
  widenFiltersForReveal,
  type TimeSettings,
} from '../src/graph/timeModel.ts';

function fixture(): { graph: P.PeopleGraph; time: P.GraphTime } {
  const graph: P.PeopleGraph = {
    accounts: [
      { id: 'acc-d', network: 'discord', label: 'd', color: '#5865F2' },
      { id: 'acc-s', network: 'signal', label: 's', color: '#3A76F0' },
    ],
    me: { name: 'You' },
    people: [
      { id: 'p-alice', name: 'Alice', networks: ['discord', 'signal'], dm: [0, 1], friend: [0], places: 2 },
      { id: 'p-bob', name: 'Bob', networks: ['discord'], dm: [0], friend: [], places: 1 },
      { id: 'p-cara', name: 'Cara', networks: ['discord'], dm: [], friend: [], places: 1 },
      { id: 'p-dan', name: 'Dan', networks: ['signal'], dm: [1], friend: [1], places: 1 },
      { id: 'p-erin', name: 'Erin', networks: ['discord'], dm: [], friend: [], places: 1 },
      { id: 'p-oneway', name: 'OneWay', networks: ['discord'], dm: [0], friend: [], places: 0 },
    ],
    places: [
      { id: 'pl-guild', kind: 'space', name: 'Guild', network: 'discord', accounts: [0], members: 4 },
      { id: 'pl-crew', kind: 'group', name: 'Crew', network: 'signal', accounts: [1], members: 3 },
    ],
    edges: [0, 0, 1, 0, 2, 0, 4, 0, 0, 1, 3, 1],
  };

  // Helper to pack 12 tenths-of-minutes: [direct, group, resp, voice] x 3 windows (all, 1yr, 2mo)
  const mins = (d: number, g: number, r: number, v: number, scale1y = 1, scale2m = 0.5) => [
    d * 10, g * 10, r * 10, v * 10,
    d * 10 * scale1y, g * 10 * scale1y, r * 10 * scale1y, v * 10 * scale1y,
    d * 10 * scale2m, g * 10 * scale2m, r * 10 * scale2m, v * 10 * scale2m,
  ];

  // people indices: 0=me, 1=p-alice, 2=p-bob, 3=p-cara, 4=p-dan, 5=p-erin, 6=p-oneway
  // places indices: 0=dm:discord, 1=dm:signal, 2=pl-guild, 3=pl-crew
  const time: P.GraphTime = {
    people: ['me', 'p-alice', 'p-bob', 'p-cara', 'p-dan', 'p-erin', 'p-oneway'],
    places: [
      { id: 'dm:discord', kind: 'dm', name: 'Discord direct', network: 'discord', total: 2 },
      { id: 'dm:signal', kind: 'dm', name: 'Signal direct', network: 'signal', total: 2 },
      { id: 'pl-guild', kind: 'space', name: 'Guild', network: 'discord', total: 12 },
      { id: 'pl-crew', kind: 'group', name: 'Crew', network: 'signal', total: 3 },
    ],
    pairs: [
      // me <-> alice: 120m DM on Discord (balanced 50/50) + 40m in Guild + 30m in Crew
      0, 1, 10, 50, 3,
      0, ...mins(120, 0, 0, 0),
      2, ...mins(0, 30, 10, 0),
      3, ...mins(0, 30, 0, 0),
      // me <-> bob: 40m DM + 20m voice in Guild (balanced 50/50)
      0, 2, 6, 50, 2,
      0, ...mins(40, 0, 0, 0),
      2, ...mins(0, 0, 0, 20),
      // me <-> dan: 60m Signal DM + 30m Crew
      0, 4, 8, 50, 2,
      1, ...mins(60, 0, 0, 0),
      3, ...mins(0, 30, 0, 0),
      // me <-> oneway: 120m raw, but 99% one-way (abPct=1) -> heavily discounted when mutual=true
      0, 6, 4, 1, 1,
      0, ...mins(120, 0, 0, 0),
      // alice <-> bob: 80m in Guild (strong mutual peer tie)
      1, 2, 6, 50, 1,
      2, ...mins(0, 50, 10, 20),
      // alice <-> cara: 70m in Guild (cara has NO direct tie to me -> 2-hop via Alice!)
      1, 3, 5, 50, 1,
      2, ...mins(0, 60, 10, 0),
      // bob <-> cara: 50m in Guild (cara is a shared bridge between Alice & Bob!)
      2, 3, 5, 50, 1,
      2, ...mins(0, 40, 10, 0),
      // alice <-> dan: 45m in Crew
      1, 4, 5, 50, 1,
      3, ...mins(0, 45, 0, 0),
      // bob <-> erin: 30m in Guild (erin only knows Bob)
      2, 5, 3, 50, 1,
      2, ...mins(0, 30, 0, 0),
    ],
  };

  return { graph, time };
}

const ALL_NETS = new Set<string>();

test('weighTimeGraph ranks by reciprocal mutual minutes and discounts one-way ties', () => {
  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  const tw: TimeSettings = { ...DEFAULT_SETTINGS, mutual: true, metric: 'time' };
  weighTimeGraph(state, tw, ALL_NETS, 'shared');

  const alice = state.nodes.find((n) => n.id === 'p-alice')!;
  const oneway = state.nodes.find((n) => n.id === 'p-oneway')!;
  const dan = state.nodes.find((n) => n.id === 'p-dan')!;
  const cara = state.nodes.find((n) => n.id === 'p-cara')!;

  // Alice has highest balanced attention with You -> rank 0
  expect(alice.rank).toBe(0);
  // OneWay has 120m raw but 1/99 split -> mutual minutes << Dan's balanced 90m
  expect(dan.rank).toBeLessThan(oneway.rank);

  // Turning mutual reciprocity off puts OneWay ahead of Dan (120m > 90m)
  const rawTw: TimeSettings = { ...tw, mutual: false };
  weighTimeGraph(state, rawTw, ALL_NETS, 'shared');
  expect(oneway.rank).toBeLessThan(dan.rank);

  // Cara has no direct link to You, so she appears in indirectRanked (2-hop via Alice & Bob)
  expect(cara.rank).toBe(-1);
  expect(cara.indirectRank).toBeGreaterThanOrEqual(0);
});

test('Time vs % Share metric and platform filter update pair weights cleanly', () => {
  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  const tw: TimeSettings = { ...DEFAULT_SETTINGS, metric: 'share' };
  weighTimeGraph(state, tw, ALL_NETS, 'shared');

  // Every active pair has a bounded symmetric share in (0, 1]
  for (const e of state.pairs) {
    if (e.mins > 0) {
      expect(e.share).toBeGreaterThan(0);
      expect(e.share).toBeLessThanOrEqual(1);
    }
  }

  // Filtering to Signal only drops Discord-only Bob & Cara from active direct ties with You
  weighTimeGraph(state, DEFAULT_SETTINGS, new Set(['signal']), 'shared');
  const bob = state.nodes.find((n) => n.id === 'p-bob')!;
  const dan = state.nodes.find((n) => n.id === 'p-dan')!;
  expect(bob.rank).toBe(-1);
  expect(dan.rank).toBeGreaterThanOrEqual(0);
});

test('switchable POV and multi-selection bridges work from any person perspective', () => {
  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  weighTimeGraph(state, DEFAULT_SETTINGS, ALL_NETS, 'shared');

  const alice = state.nodes.find((n) => n.id === 'p-alice')!;
  const bob = state.nodes.find((n) => n.id === 'p-bob')!;
  const cara = state.nodes.find((n) => n.id === 'p-cara')!;
  const erin = state.nodes.find((n) => n.id === 'p-erin')!;

  // Switch POV to Bob: Erin (who has zero time with You) becomes a direct rank for Bob
  state.povNodes = [bob];
  applyPOV(state, DEFAULT_SETTINGS, 'shared');
  expect(bob.isFocal).toBe(true);
  expect(state.nodes[0].isFocal).toBe(false); // You is now a regular ranked node!
  expect(state.nodes[0].rank).toBeGreaterThanOrEqual(0);
  expect(erin.rank).toBeGreaterThanOrEqual(0);

  // Single web for Bob includes Alice, Cara, Erin, You
  const web = computeSingleWeb(state, { kind: 'person', n: bob });
  expect(web.rel.has(alice)).toBe(true);
  expect(web.rel.has(cara)).toBe(true);
  expect(web.rel.has(erin)).toBe(true);

  // Multi-selection shared mutuals between Alice and Bob: Cara & You are direct mutuals, Erin is NOT
  const shared = computeMultiWeb(state, [{ kind: 'person', n: alice }, { kind: 'person', n: bob }], 'shared', 0.25);
  expect(shared.relOwner.get(cara)?.directAll).toBe(true);
  expect(shared.relOwner.get(state.nodes[0])?.directAll).toBe(true);
  expect(shared.relOwner.get(erin)?.directAll ?? false).toBe(false);
  expect(shared.bridgeEdges.some((b) => b.betweenSel)).toBe(true);

  // Union mode includes Erin too
  const union = computeMultiWeb(state, [{ kind: 'person', n: alice }, { kind: 'person', n: bob }], 'union', 0.25);
  expect(union.rel.has(erin)).toBe(true);
});

test('smooth-min SDF blobs wrap members smoothly and carve around non-members', () => {
  expect(smin(10, 10, 20)).toBeLessThan(10);
  expect(smax(10, 10, 20)).toBeGreaterThan(10);

  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  weighTimeGraph(state, DEFAULT_SETTINGS, ALL_NETS, 'shared');

  // Place Guild members (Alice, Bob, Cara, Erin) in a tight cluster and put non-member Dan right between them
  const guild = state.places.find((p) => p.id === 'pl-guild')!;
  const alice = state.nodes.find((n) => n.id === 'p-alice')!;
  const bob = state.nodes.find((n) => n.id === 'p-bob')!;
  const cara = state.nodes.find((n) => n.id === 'p-cara')!;
  const erin = state.nodes.find((n) => n.id === 'p-erin')!;
  const dan = state.nodes.find((n) => n.id === 'p-dan')!;

  alice.x = -50; alice.y = 0;
  bob.x = 50; bob.y = 0;
  cara.x = 0; cara.y = 55;
  erin.x = 0; erin.y = -55;
  dan.x = 0; dan.y = 0; // non-member sitting in the middle!

  buildPlaceBlob(guild, state.nodes, DEFAULT_SETTINGS, 1);
  expect(guild.field).not.toBeNull();
  expect(guild.loops.length).toBeGreaterThan(0);
  // Members are strictly inside the SDF contour
  expect(inPlaceBlob(guild, alice.x, alice.y)).toBe(true);
  expect(inPlaceBlob(guild, bob.x, bob.y)).toBe(true);
  // Non-member Dan is carved out when carve=true
  expect(inPlaceBlob(guild, dan.x, dan.y)).toBe(false);
});

test('ForceEngine settles with finite positions and keeps closer people nearer the focal center', () => {
  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  weighTimeGraph(state, DEFAULT_SETTINGS, ALL_NETS, 'shared');

  const force = new ForceEngine(state);
  force.seed(DEFAULT_SETTINGS.hops);
  force.heat(1);
  for (let i = 0; i < 120; i++) force.tick(DEFAULT_SETTINGS);

  const me = state.nodes[0];
  expect(me.x).toBe(0);
  expect(me.y).toBe(0);
  for (const n of state.nodes) {
    expect(Number.isFinite(n.x)).toBe(true);
    expect(Number.isFinite(n.y)).toBe(true);
  }
  const alice = state.nodes.find((n) => n.id === 'p-alice')!;
  const cara = state.nodes.find((n) => n.id === 'p-cara')!;
  // Direct closest person Alice settles nearer to You than indirect 2-hop Cara
  expect(Math.hypot(alice.x, alice.y)).toBeLessThan(Math.hypot(cara.x, cara.y));
});

test('filter counts, GraphFilters weighting, reveal widening, and Finder keyboard reducer', () => {
  expect(activePopoverFilterCount(DEFAULT_GRAPH_FILTERS)).toBe(0);
  expect(hasActiveFilters(ALL_NETS, DEFAULT_GRAPH_FILTERS)).toBe(false);

  // Platform chips live in the subbar, not in the Filters popover badge, but still trigger Reset filters.
  const discordOnly = new Set(['discord']);
  expect(activePopoverFilterCount(DEFAULT_GRAPH_FILTERS)).toBe(0);
  expect(hasActiveFilters(discordOnly, DEFAULT_GRAPH_FILTERS)).toBe(true);

  // Every secondary filter and excluded place increments the popover badge count.
  const allSecondary = { place: 2, groups: false, spaces: false };
  expect(activePopoverFilterCount(allSecondary, 2)).toBe(5);
  expect(hasActiveFilters(ALL_NETS, allSecondary, 2)).toBe(true);

  // GraphFilters restricts weighTimeGraph to a specific place or place kind.
  const { graph, time } = fixture();
  const state = buildTimeGraph(graph, time);
  const guild = state.places.find((p) => p.id === 'pl-guild')!;
  const crew = state.places.find((p) => p.id === 'pl-crew')!;
  weighTimeGraph(state, DEFAULT_SETTINGS, ALL_NETS, 'shared', { ...DEFAULT_GRAPH_FILTERS, place: guild.q });
  const dan = state.nodes.find((n) => n.id === 'p-dan')!;
  const bob = state.nodes.find((n) => n.id === 'p-bob')!;
  expect(dan.totMin).toBe(0);
  expect(bob.totMin).toBeGreaterThan(0);

  // widenFiltersForReveal clears restrictive filters to reveal a hidden person (Dan) or hidden place (Crew).
  const revealDan = widenFiltersForReveal(state, new Set(['discord']), { ...DEFAULT_GRAPH_FILTERS, place: guild.q }, { kind: 'person', n: dan });
  expect(revealDan.changed).toBe(true);
  expect(revealDan.nextNets.size).toBe(0);
  expect(revealDan.nextFilters).toEqual(DEFAULT_GRAPH_FILTERS);
  expect(revealDan.reason).toContain('cleared platform filter');
  expect(revealDan.reason).toContain('cleared restrictive filters');

  crew.on = false;
  const revealCrew = widenFiltersForReveal(state, new Set(['discord']), { ...DEFAULT_GRAPH_FILTERS, groups: false }, { kind: 'place', g: crew.q });
  expect(revealCrew.changed).toBe(true);
  expect(revealCrew.enablePlaces).toEqual([crew.q]);
  expect(revealCrew.nextNets.size).toBe(0);
  expect(revealCrew.nextFilters.groups).toBe(true);
  expect(revealCrew.reason).toContain(`re-enabled ${crew.name}`);

  // finderKeyAction handles ArrowDown, ArrowUp, Enter, and Escape.
  expect(finderKeyAction('ArrowDown', false, 0, 0, false)).toBeNull();
  expect(finderKeyAction('Enter', true, 0, 0, false)).toBeNull();
  expect(finderKeyAction('Escape', true, 0, 0, false)).toEqual({ type: 'close' });
  expect(finderKeyAction('Escape', false, 0, 0, true)).toBeNull();
  expect(finderKeyAction('ArrowDown', false, 0, 3, true)).toEqual({ type: 'open' });
  expect(finderKeyAction('ArrowUp', false, 0, 3, true)).toEqual({ type: 'open' });
  expect(finderKeyAction('ArrowDown', true, 0, 3, true)).toEqual({ type: 'move', index: 1 });
  expect(finderKeyAction('ArrowDown', true, 2, 3, true)).toEqual({ type: 'move', index: 0 });
  expect(finderKeyAction('ArrowUp', true, 0, 3, true)).toEqual({ type: 'move', index: 2 });
  expect(finderKeyAction('Enter', true, 1, 3, true)).toEqual({ type: 'pick', index: 1 });
  expect(finderKeyAction('Enter', true, 9, 3, true)).toEqual({ type: 'pick', index: 2 });
  expect(finderKeyAction('Enter', true, 0, 0, true)).toBeNull();
});
