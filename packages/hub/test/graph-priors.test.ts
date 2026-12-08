import { describe, expect, test } from 'bun:test';
import type { AttentionTimeRun } from '../src/attention-time.ts';
import { buildGraphPriors, clusterAnswered, effectiveIndependence, marginalNeff, pairwiseTie, reciprocalMinutes, smoothOverNeighbors, topPlaceOf } from '../src/graph-priors.ts';

function makeRun(): AttentionTimeRun {
  // Two disjoint circles:
  //   Circle A (work): alice, bob, carol tightly connected (60m mutual each) + you talk to alice & bob
  //   Circle B (hobby): dave, eve tightly connected (60m mutual) + weak bridge bob-dave (2m)
  const yr = (m: number) => [0, m * 10, 0, 0, 0, m * 10, 0, 0, 0, m * 10, 0, 0];
  return {
    pairs: {
      'alice bob': { 'plc_work': yr(60) },
      'alice carol': { 'plc_work': yr(60) },
      'bob carol': { 'plc_work': yr(60) },
      'dave eve': { 'plc_hobby': yr(60) },
      'bob dave': { 'plc_bridge': yr(2) },
      'alice me': { 'dm:discord': [600, 0, 0, 0, 600, 0, 0, 0, 600, 0, 0, 0] },
      'dave me': { 'dm:signal': [600, 0, 0, 0, 600, 0, 0, 0, 600, 0, 0, 0] },
    },
    dir: {
      'alice bob': [600, 600],
      'alice carol': [600, 600],
      'bob carol': [600, 600],
      'dave eve': [600, 600],
      'bob dave': [20, 20],
      'alice me': [600, 600],
      'dave me': [600, 600],
    },
    months: {
      'alice bob': 6,
      'alice carol': 6,
      'bob carol': 6,
      'dave eve': 6,
      'bob dave': 1,
      'alice me': 6,
      'dave me': 6,
    },
    places: {
      plc_work: { id: 'plc_work', kind: 'space', name: 'Work', network: 'discord' },
      plc_hobby: { id: 'plc_hobby', kind: 'group', name: 'Knitting', network: 'signal' },
      plc_bridge: { id: 'plc_bridge', kind: 'group', name: 'Mixer', network: 'discord' },
      'dm:discord': { id: 'dm:discord', kind: 'dm', name: 'Discord direct', network: 'discord' },
      'dm:signal': { id: 'dm:signal', kind: 'dm', name: 'Signal direct', network: 'signal' },
    },
    ms: 1,
  };
}

describe('graph-priors', () => {
  test('reciprocalMinutes rewards balanced attention and discounts one-way broadcasts', () => {
    expect(reciprocalMinutes(60, 60)).toBeCloseTo(120, 5);
    expect(reciprocalMinutes(120, 0)).toBeLessThan(25);
    expect(reciprocalMinutes(0, 0)).toBe(0);
  });

  test('neighborhood kernel normalizes to 1, excludes me, and preserves circle separation', () => {
    const p = buildGraphPriors(makeRun());
    for (const [, nbrs] of p.neighbors) {
      const sum = nbrs.reduce((s, n) => s + n.weight, 0);
      expect(sum).toBeCloseTo(1, 6);
      expect(nbrs.some((n) => n.key === 'me')).toBe(false);
    }
    // alice and dave both talk to me, yet should NOT be linked via me.
    expect(pairwiseTie(p, 'alice', 'dave')).toBeLessThan(0.1);
    // alice and bob sit in the same tight work clique.
    expect(pairwiseTie(p, 'alice', 'bob')).toBeGreaterThan(0.6);
    // symmetry
    expect(pairwiseTie(p, 'alice', 'bob')).toBeCloseTo(pairwiseTie(p, 'bob', 'alice'), 6);
    // top place excludes DMs
    expect(topPlaceOf(p, 'alice')?.name).toBe('Work');
    expect(topPlaceOf(p, 'dave')?.name).toBe('Knitting');
  });

  test('smoothOverNeighbors pulls a cold-start contact toward their circle', () => {
    const p = buildGraphPriors(makeRun());
    // Work peers have high value (0.95), hobby peers have low value (0.2).
    const obs = new Map([
      ['alice', { mean: 0.95, weight: 20 }],
      ['bob', { mean: 0.9, weight: 20 }],
      ['dave', { mean: 0.2, weight: 20 }],
    ]);
    // carol (in work circle) gets pulled high; eve (in hobby circle) gets pulled low.
    const carol = smoothOverNeighbors(p, 'carol', obs, 0.5);
    const eve = smoothOverNeighbors(p, 'eve', obs, 0.5);
    expect(carol.value).toBeGreaterThan(0.8);
    expect(eve.value).toBeLessThan(0.3);
    expect(carol.effectiveN).toBeGreaterThan(0);
    // unknown person falls back cleanly to global prior.
    expect(smoothOverNeighbors(p, 'stranger', obs, 0.5)).toEqual({ value: 0.5, effectiveN: 0 });
  });

  test('clusterAnswered detects tight-peer explaining away vs unrelated speaker', () => {
    const p = buildGraphPriors(makeRun());
    expect(clusterAnswered(p, 'alice', ['bob'])).toBeGreaterThan(0.6);
    expect(clusterAnswered(p, 'alice', ['eve'])).toBe(0);
    expect(clusterAnswered(p, 'alice', ['alice'])).toBe(0);
  });

  test('effectiveIndependence discounts intra-cluster pile-ons more than cross-circle bridges', () => {
    const p = buildGraphPriors(makeRun());
    const sameCluster = effectiveIndependence(p, ['alice', 'bob', 'carol'], 0.15);
    const crossCircle = effectiveIndependence(p, ['alice', 'dave', 'eve'], 0.15);
    expect(sameCluster).toBeGreaterThanOrEqual(1);
    expect(sameCluster).toBeLessThan(2.0);
    expect(crossCircle).toBeGreaterThan(sameCluster);
    // First speaker always has marginal n_eff = 1.
    expect(marginalNeff(p, 'alice', [])).toBe(1);
    // Repeating the same speaker adds <= 0.5.
    expect(marginalNeff(p, 'alice', ['alice'])).toBeCloseTo(0.5, 6);
  });
});
