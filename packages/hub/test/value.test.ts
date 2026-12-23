import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraphPriors } from '../src/graph-priors.ts';
import type { AttentionTimeRun } from '../src/attention-time.ts';
import type { Facts } from '../src/learn.ts';
import type { Participation } from '../src/loudness.ts';
import { loudViewOf, Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { endorsedMultiplier, inferAttentionPrice, scoreValue, valueReasons } from '../src/value.ts';

function samplePriors() {
  const run: AttentionTimeRun = {
    pairs: {
      'alice bob': { p1: [0, 0, 0, 0, 1200, 1200, 0, 0, 0, 0, 0, 0] },
      'alice carol': { p1: [0, 0, 0, 0, 1200, 1200, 0, 0, 0, 0, 0, 0] },
      'bob carol': { p1: [0, 0, 0, 0, 1200, 1200, 0, 0, 0, 0, 0, 0] },
      'dave eve': { p2: [0, 0, 0, 0, 1000, 1000, 0, 0, 0, 0, 0, 0] },
    },
    dir: {
      'alice bob': [600, 600],
      'alice carol': [600, 600],
      'bob carol': [600, 600],
      'dave eve': [500, 500],
    },
    months: { 'alice bob': 6, 'alice carol': 6, 'bob carol': 6, 'dave eve': 6 },
    places: {
      p1: { id: 'p1', kind: 'group', name: 'Core', network: 'discord' },
      p2: { id: 'p2', kind: 'group', name: 'Other', network: 'discord' },
    },
    ms: 1,
  };
  return buildGraphPriors(run);
}

const baseFacts = (overrides: Partial<Facts> = {}): Facts => ({
  conversation: 'c1',
  spaces: [],
  shape: 'direct',
  network: 'signal',
  author: 'alice',
  bot: false,
  urgent: false,
  media: false,
  base: 'quiet',
  known: true,
  authorBond: 0.7,
  ...overrides,
});

const basePart = (overrides: Partial<Participation> = {}): Participation => ({
  intimacy: 1,
  recent: 0.1,
  habit: 0.6,
  ...overrides,
});

describe('value.ts physical interruption engine', () => {
  test('inferred attention pricing is strictly positive even under extreme negative params', () => {
    const p1 = inferAttentionPrice({ desk: true, hour: 14, weekend: false, sinceSoundMs: null }, { deskLambdaLog: -99, switchLog: -99, deskSwitchLog: -99 });
    expect(p1.lambda).toBeGreaterThanOrEqual(1);
    expect(p1.switchMin).toBeGreaterThanOrEqual(0.1);

    const desk = inferAttentionPrice({ desk: true, hour: 14, weekend: false, deskStreakMin: 40, sinceSoundMs: null });
    const away = inferAttentionPrice({ desk: false, hour: 14, weekend: false, sinceSoundMs: null });
    const burst = inferAttentionPrice({ desk: false, hour: 14, weekend: false, sinceSoundMs: 2 * 60_000 });
    expect(desk.lambda).toBeGreaterThan(away.lambda);
    expect(desk.switchMin).toBeGreaterThan(away.switchMin);
    expect(burst.switchMin).toBeGreaterThan(away.switchMin);
  });

  test('urgent direct ping breaks through away/desk, while casual or long non-urgent DM stays silent', () => {
    const urgentAway = scoreValue({
      facts: baseFacts(),
      part: basePart(),
      wait: [0.85, 0.12, 0.02, 0.01],
      readMin: 0.3,
      replyMin: 1.0,
      pReply: 0.85,
      priceCtx: { desk: false, inChat: false, hour: 14, weekend: false, sinceSoundMs: null },
    });
    expect(urgentAway.band).toBe('sound');

    const casualDesk = scoreValue({
      facts: baseFacts(),
      part: basePart(),
      wait: [0.03, 0.12, 0.35, 0.5],
      readMin: 0.5,
      replyMin: 4.5,
      pReply: 0.7,
      priceCtx: { desk: true, inChat: false, hour: 14, weekend: false, sinceSoundMs: null },
    });
    expect(casualDesk.band).not.toBe('sound');
    expect(casualDesk.interruptCostMin).toBeGreaterThan(casualDesk.spoilageSoundMin);
  });

  test('active in-chat state lowers show delay so phone sound does not fire unnecessarily', () => {
    const common = {
      facts: baseFacts(),
      part: basePart(),
      wait: [0.35, 0.4, 0.15, 0.1] as const,
      readMin: 0.4,
      replyMin: 1.5,
      pReply: 0.7,
    };
    const away = scoreValue({ ...common, priceCtx: { desk: false, inChat: false, hour: 14, weekend: false, sinceSoundMs: null } });
    const inChat = scoreValue({ ...common, priceCtx: { desk: false, inChat: true, hour: 14, weekend: false, sinceSoundMs: null } });
    expect(inChat.spoilageSoundMin).toBeLessThan(away.spoilageSoundMin);
  });

  test('effective independence discounts tight-circle group pile-ons but keeps weak-tie bridges intact', () => {
    const priors = samplePriors();
    const grpFacts = baseFacts({ shape: 'group', author: 'carol', members: 12 });
    const grpPart = basePart({ intimacy: 0.35, habit: 0.2 });

    const first = scoreValue({
      facts: grpFacts,
      part: grpPart,
      wait: [0.05, 0.2, 0.4, 0.35],
      readMin: 0.4,
      replyMin: 1.5,
      pReply: 0.1,
      priceCtx: { desk: false, hour: 15, sinceSoundMs: null },
      priors,
      authorKey: 'carol',
      recentSpeakers: [],
    });
    const pileOn = scoreValue({
      facts: grpFacts,
      part: grpPart,
      wait: [0.05, 0.2, 0.4, 0.35],
      readMin: 0.4,
      replyMin: 1.5,
      pReply: 0.1,
      priceCtx: { desk: false, hour: 15, sinceSoundMs: null },
      priors,
      authorKey: 'carol',
      recentSpeakers: ['alice', 'bob'],
    });
    const bridge = scoreValue({
      facts: baseFacts({ shape: 'group', author: 'dave', members: 12 }),
      part: grpPart,
      wait: [0.05, 0.2, 0.4, 0.35],
      readMin: 0.4,
      replyMin: 1.5,
      pReply: 0.1,
      priceCtx: { desk: false, hour: 15, sinceSoundMs: null },
      priors,
      authorKey: 'dave',
      recentSpeakers: ['alice', 'bob'],
    });

    expect(first.neff).toBe(1);
    expect(pileOn.neff).toBeLessThan(0.6);
    expect(pileOn.endorsedMin).toBeLessThan(first.endorsedMin);
    expect(bridge.neff).toBeGreaterThan(pileOn.neff + 0.2);
  });

  test('anti-Goodhart safeguard: passive reading never pushes group multiplier above 1.0', () => {
    const m = endorsedMultiplier(
      baseFacts({ shape: 'group', members: 8, authorBond: 0.8, chatBond: 0.8 }),
      basePart({ intimacy: 0.5, read: 1.0, share: 0.0, chatter: 0.2 }),
    );
    expect(m).toBeLessThanOrEqual(1.0);
  });

  test('absolute user rules and quiet hours / @silent are always respected', () => {
    const base = {
      facts: baseFacts(),
      part: basePart(),
      wait: [0.9, 0.08, 0.01, 0.01] as const,
      readMin: 0.3,
      replyMin: 1.0,
      pReply: 0.9,
      priceCtx: { desk: false, hour: 14, sinceSoundMs: null },
    };
    expect(scoreValue({ ...base, rule: 'list' }).band).toBe('inbox');
    expect(scoreValue({ ...base, silently: true }).band).toBe('show');
    expect(scoreValue({ ...base, priceCtx: { ...base.priceCtx, quietHours: true } }).band).toBe('show');
    const forced = scoreValue({ ...base, rule: 'always', priceCtx: { ...base.priceCtx, quietHours: true, desk: true } });
    expect(forced.band).toBe('sound');
    expect(valueReasons({ ...forced, spoilageSoundMin: 0.5, interruptCostMin: 14.4 })[1]?.text).toMatch(/0\.5m vs .* cost ~14\.4m/);
    expect(valueReasons({ ...forced, band: 'show', spoilageSoundMin: 3, interruptCostMin: 1 })[1]?.text).toMatch(/3\.0m vs .* cost ~1\.0m/);
  });

  test('triage records shadowVal in loud_view without altering client loudViewOf output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-value-shadow-'));
    const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
      const liveAcc = store.account(acc.id)!;
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'sam', displayName: 'Sam', contact: true } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['me', 'sam'] } });
      const now = 1_760_000_000_000;
      store.ingest(liveAcc, { t: 'message', message: { nativeId: 'm1', conversation: 'dm1', author: 'sam', ts: now, kind: 'text', body: 'hey quick question?' } });
      const msgRow = store.one<{ id: string }>('SELECT id FROM message LIMIT 1')!;
      const triage = new Triage(store);
      const dec = await triage.decide(msgRow.id, now + 1000);
      expect(dec).not.toBeNull();
      expect(dec!.loud?.shadowVal).toBeDefined();
      expect(dec!.loud?.shadowVal?.estMin).toBeGreaterThan(0);
      expect(dec!.loud?.shadowVal?.lambda).toBeGreaterThanOrEqual(1);
      // Client loudViewOf strips raw shadowVal and exposes structured `value` balance sheet for the Why sheet.
      const raw = JSON.stringify(dec!.loud);
      const clientView = loudViewOf(raw) as unknown as Record<string, unknown>;
      expect(clientView.shadowVal).toBeUndefined();
      expect((clientView.value as { estMin?: number })?.estMin).toBeGreaterThan(0);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
