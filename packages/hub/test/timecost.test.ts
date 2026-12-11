import { describe, expect, test } from 'bun:test';
import type { AttentionTimeRun } from '../src/attention-time.ts';
import { buildGraphPriors } from '../src/graph-priors.ts';
import { fitTimeCost, formatEstTime, logNormalNll, predictTimeCost, type VisitObs } from '../src/timecost.ts';

const NOW = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000;

function graphFixture(): AttentionTimeRun {
  const yr = (m: number) => [0, m * 10, 0, 0, 0, m * 10, 0, 0, 0, m * 10, 0, 0];
  return {
    pairs: {
      'fast1 fast2': { g1: yr(60) },
      'fast1 fast_new': { g1: yr(60) },
      'fast2 fast_new': { g1: yr(60) },
      'deep1 deep2': { g2: yr(60) },
      'deep1 deep_new': { g2: yr(60) },
      'deep2 deep_new': { g2: yr(60) },
    },
    dir: {
      'fast1 fast2': [600, 600],
      'fast1 fast_new': [600, 600],
      'fast2 fast_new': [600, 600],
      'deep1 deep2': [600, 600],
      'deep1 deep_new': [600, 600],
      'deep2 deep_new': [600, 600],
    },
    months: { 'fast1 fast2': 6, 'fast1 fast_new': 6, 'fast2 fast_new': 6, 'deep1 deep2': 6, 'deep1 deep_new': 6, 'deep2 deep_new': 6 },
    places: {
      g1: { id: 'g1', kind: 'group', name: 'Quick', network: 'signal' },
      g2: { id: 'g2', kind: 'group', name: 'Deep', network: 'discord' },
    },
    ms: 1,
  };
}

describe('timecost', () => {
  test('cold-start model returns positive bounded estimates with replyMin >= readMin', () => {
    const model = fitTimeCost([], null, { now: NOW });
    const dm = predictTimeCost(model, { conversationId: 'c1', shape: 'direct', pOpen: 1, pReply: 0.8 });
    const grp = predictTimeCost(model, { conversationId: 'c2', shape: 'group', pOpen: 1, pReply: 0.2 });
    expect(dm.readMin).toBeGreaterThan(0);
    expect(dm.replyMin).toBeGreaterThanOrEqual(dm.readMin);
    expect(dm.expectedMin).toBeGreaterThan(dm.readMin);
    expect(dm.readMin).toBeGreaterThan(grp.readMin);
  });

  test('Empirical-Bayes hierarchical model shrinks cold-start contacts toward their graph circle', () => {
    const priors = buildGraphPriors(graphFixture());
    const visits: VisitObs[] = [];
    // Fast circle: ~15s replies; Deep circle: ~4 min (240s) replies.
    for (let i = 0; i < 20; i++) {
      visits.push({ conversationId: 'c_fast1', personKey: 'fast1', shape: 'direct', activeSec: 15, replied: true, at: NOW - i * HOUR });
      visits.push({ conversationId: 'c_fast2', personKey: 'fast2', shape: 'direct', activeSec: 18, replied: true, at: NOW - i * HOUR });
      visits.push({ conversationId: 'c_deep1', personKey: 'deep1', shape: 'direct', activeSec: 240, replied: true, at: NOW - i * HOUR });
      visits.push({ conversationId: 'c_deep2', personKey: 'deep2', shape: 'direct', activeSec: 260, replied: true, at: NOW - i * HOUR });
    }
    const model = fitTimeCost(visits, priors, { now: NOW });
    // Brand-new contacts with zero visit history of their own inherit their circle's duration!
    const fastNew = predictTimeCost(model, { conversationId: 'c_fast_new', personKey: 'fast_new', shape: 'direct' }, priors);
    const deepNew = predictTimeCost(model, { conversationId: 'c_deep_new', personKey: 'deep_new', shape: 'direct' }, priors);
    expect(deepNew.replyMedianMin).toBeGreaterThan(fastNew.replyMedianMin * 3);
    // Well-observed conversation has tighter predictive uncertainty than a brand-new stranger.
    const known = predictTimeCost(model, { conversationId: 'c_deep1', personKey: 'deep1', shape: 'direct' }, priors);
    const stranger = predictTimeCost(model, { conversationId: 'c_stranger', personKey: 'stranger', shape: 'direct' }, priors);
    expect(known.replyLogSigma).toBeLessThan(stranger.replyLogSigma);
  });

  test('context features capture phone vs desktop differences without exploding', () => {
    const visits: VisitObs[] = [];
    for (let i = 0; i < 30; i++) {
      visits.push({ conversationId: `c${i % 5}`, personKey: `p${i % 5}`, shape: 'direct', activeSec: 12, replied: false, phone: true, at: NOW - i * HOUR });
      visits.push({ conversationId: `c${i % 5}`, personKey: `p${i % 5}`, shape: 'direct', activeSec: 60, replied: false, phone: false, at: NOW - i * HOUR });
    }
    const model = fitTimeCost(visits, null, { now: NOW });
    const onPhone = predictTimeCost(model, { conversationId: 'c0', personKey: 'p0', shape: 'direct', phone: true });
    const onDesk = predictTimeCost(model, { conversationId: 'c0', personKey: 'p0', shape: 'direct', phone: false });
    expect(onDesk.readMedianMin).toBeGreaterThan(onPhone.readMedianMin * 1.5);
  });

  test('formatEstTime and logNormalNll behave sensibly', () => {
    expect(formatEstTime(0.25)).toBe('~15s');
    expect(formatEstTime(1.5)).toBe('~1.5m');
    expect(formatEstTime(4.2)).toBe('~4m');
    // Exact mean has lower NLL than an off prediction.
    expect(logNormalNll(60, 0, 0.8)).toBeLessThan(logNormalNll(60, 2, 0.8));
  });
});
