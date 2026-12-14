/**
 * Comprehensive tests for hub/account downtime tracking, host-crash catch-up, presence-gap breaks,
 * SQLite EXPLAIN QUERY PLAN index usage, forward/rollback compatibility, and observational/uncertainty models.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { activityChart, mergePresence } from '../src/activitychart.ts';
import { Attention, emptyTally, foldMessage, freshState, scoreConversation } from '../src/attention.ts';
import { CatchUp } from '../src/catchup.ts';
import {
  clipIntervals,
  hasGapBetween,
  hasGapTable,
  inAnyInterval,
  intersectIntervals,
  listGaps,
  mergeIntervals,
  observedFraction,
  overlapMs,
  pruneGaps,
  readEffectiveGaps,
  readGapsByAccount,
  readHubGaps,
  recordGap,
  subtractIntervals,
} from '../src/downtime.ts';
import { Hindsight } from '../src/hindsight.ts';
import { needsExamplesSteps } from '../src/needsreply.ts';
import { DEFAULT_OWED_TABLE, fitOwedTable, obscuredUnanswered, openFor, settled, type OwedTurn } from '../src/owed.ts';
import { FIT, fitRank, rankFeatures, spread, type Moment } from '../src/rank.ts';
import type { Facts } from '../src/learn.ts';
import { loadWorld, momentOf, Rebuild, seenAt } from '../src/rankhistory.ts';
import { BRISK, ReadingPace } from '../src/readingpace.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Answers, estimate, rates, unansweredWeight } from '../src/theiranswer.ts';
import { Clocks, usualDay } from '../src/theirclock.ts';
import { Triage } from '../src/triage.ts';
import { endorsedMultiplier, scoreValue } from '../src/value.ts';
import { FakeClock } from './fixtures/clock.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 4, 15, 12, 0, 0);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {}
  }
});

function makeStore(): Store {
  const store = new Store(':memory:', mediaSigner('s'));
  cleanups.push(() => store.db.close());
  return store;
}

describe('downtime.ts interval algebra', () => {
  test('merges, clips, intersects, subtracts, and measures overlap accurately', () => {
    expect(mergeIntervals([{ from: 30, to: 50 }, { from: 10, to: 30 }, { from: 20, to: 40 }, { from: 60, to: 50 }])).toEqual([
      { from: 10, to: 50 },
    ]);
    expect(clipIntervals([{ from: 0, to: 100 }, { from: 120, to: 200 }], 50, 150)).toEqual([
      { from: 50, to: 100 },
      { from: 120, to: 150 },
    ]);
    expect(
      intersectIntervals([
        [{ from: 0, to: 50 }, { from: 70, to: 100 }],
        [{ from: 20, to: 80 }],
      ]),
    ).toEqual([
      { from: 20, to: 50 },
      { from: 70, to: 80 },
    ]);
    expect(overlapMs([{ from: 10, to: 40 }, { from: 30, to: 60 }], 20, 50)).toBe(30);
    expect(observedFraction([{ from: 0, to: 25 }], 0, 100)).toBeCloseTo(0.75, 5);
    expect(subtractIntervals({ from: 0, to: 100 }, [{ from: 20, to: 40 }, { from: 70, to: 120 }])).toEqual([
      { from: 0, to: 20 },
      { from: 40, to: 70 },
    ]);
    expect(inAnyInterval([{ from: 10, to: 20 }], 10)).toBe(true);
    expect(inAnyInterval([{ from: 10, to: 20 }], 20)).toBe(false);
  });
});

describe('observation_gap persistence, EXPLAIN QUERY PLAN, and schema compatibility', () => {
  const explain = (db: Database, sql: string, ...args: any[]) =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);

  test('uses covering and ordered indexes without TEMP B-TREE', () => {
    const store = makeStore();
    const db = store.db;

    const hubPlan = explain(db, `SELECT from_ts, to_ts FROM observation_gap WHERE scope = 'hub' AND to_ts >= ? AND from_ts <= ? ORDER BY to_ts`, 0, NOW);
    expect(hubPlan.some((d) => d.includes('observation_gap_scope_to'))).toBe(true);
    expect(hubPlan.some((d) => d.includes('TEMP B-TREE'))).toBe(false);

    const accPlan = explain(
      db,
      `SELECT from_ts, to_ts FROM observation_gap WHERE account_id IS NOT NULL AND account_id = ? AND to_ts >= ? AND from_ts <= ? ORDER BY to_ts`,
      'acc_1',
      0,
      NOW,
    );
    expect(accPlan.some((d) => d.includes('observation_gap_account_to'))).toBe(true);
    expect(accPlan.some((d) => d.includes('TEMP B-TREE'))).toBe(false);

    const listPlan = explain(
      db,
      `SELECT g.id, g.scope, g.account_id, g.cause, g.from_ts, g.to_ts, g.note, a.label AS account_name, a.network
       FROM observation_gap g LEFT JOIN account a ON a.id = g.account_id
       WHERE g.to_ts >= ? AND g.from_ts <= ?
       ORDER BY g.to_ts DESC, g.from_ts DESC LIMIT 50`,
      0,
      NOW,
    );
    expect(listPlan.some((d) => d.includes('observation_gap_to'))).toBe(true);
    expect(listPlan.some((d) => d.includes('TEMP B-TREE'))).toBe(false);
  });

  test('persists, filters, includes ongoing catchup:offline intervals, prunes, and degrades cleanly without the table', () => {
    const store = makeStore();
    const a1 = store.createAccount({ id: 'acc_a1', network: 'discord', label: 'Main', color: '#111', adapter: 'discord' });
    const a2 = store.createAccount({ id: 'acc_a2', network: 'signal', label: 'Phone', color: '#222', adapter: 'signal' });

    expect(recordGap(store.db, { scope: 'hub', cause: 'crash', from: NOW - 5 * HOUR, to: NOW - 3 * HOUR, note: 'Hub crash', now: NOW - 3 * HOUR })).toBeTruthy();
    expect(recordGap(store.db, { scope: 'account', accountId: a1.id, cause: 'offline', from: NOW - 2 * HOUR, to: NOW - HOUR, note: 'Account offline', now: NOW - HOUR })).toBeTruthy();
    // Invalid ranges and missing accountId are rejected cleanly.
    expect(recordGap(store.db, { scope: 'hub', cause: 'stop', from: NOW, to: NOW })).toBeNull();
    expect(recordGap(store.db, { scope: 'account', cause: 'offline', from: NOW - HOUR, to: NOW })).toBeNull();

    // Ongoing offline stretch for a2 in meta['catchup:offline'].
    store.db.query(`INSERT INTO meta (key, value) VALUES ('catchup:offline', ?)`).run(JSON.stringify({ [a2.id]: NOW - 20 * MIN }));

    expect(readHubGaps(store.db, NOW - 6 * HOUR, NOW)).toEqual([{ from: NOW - 5 * HOUR, to: NOW - 3 * HOUR }]);
    const byAcc = readGapsByAccount(store.db, [a1.id, a2.id], NOW - 6 * HOUR, NOW, { includeOngoingAt: NOW });
    expect(byAcc.byAccount.get(a1.id)).toEqual([{ from: NOW - 2 * HOUR, to: NOW - HOUR }]);
    expect(byAcc.byAccount.get(a2.id)).toEqual([{ from: NOW - 20 * MIN, to: NOW }]);
    expect(readEffectiveGaps(store.db, [a1.id, a2.id], NOW - 6 * HOUR, NOW, { includeOngoingAt: NOW })).toEqual([
      { from: NOW - 5 * HOUR, to: NOW - 3 * HOUR },
    ]);
    expect(readEffectiveGaps(store.db, [a1.id], NOW - 6 * HOUR, NOW, { includeOngoingAt: NOW })).toEqual([
      { from: NOW - 5 * HOUR, to: NOW - 3 * HOUR },
      { from: NOW - 2 * HOUR, to: NOW - HOUR },
    ]);

    const all = listGaps(store.db, { now: NOW });
    expect(all.map((g) => [g.scope, g.cause, !!g.ongoing])).toEqual([
      ['account', 'offline', true],
      ['account', 'offline', false],
      ['hub', 'crash', false],
    ]);
    expect(listGaps(store.db, { scope: 'hub', now: NOW })).toHaveLength(1);
    expect(listGaps(store.db, { accountId: a1.id, includeOngoing: false, now: NOW })).toHaveLength(1);
    expect(hasGapBetween(store.db, a1.id, NOW - 6 * HOUR, NOW - 2.5 * HOUR)).toBe(true);
    expect(hasGapBetween(store.db, a1.id, NOW - 2.5 * HOUR, NOW - 2.1 * HOUR)).toBe(false);

    // Pruning removes old rows while keeping recent ones.
    expect(pruneGaps(store.db, NOW - 2.5 * HOUR)).toBe(1);
    expect(readHubGaps(store.db, 0, NOW)).toEqual([]);

    // Standalone DB without observation_gap table returns empty without throwing.
    const bare = new Database(':memory:');
    cleanups.push(() => bare.close());
    expect(hasGapTable(bare)).toBe(false);
    expect(readHubGaps(bare, 0, NOW)).toEqual([]);
    expect(listGaps(bare, { now: NOW })).toEqual([]);
  });

  test('Store.deleteAccount removes deleted account gaps while preserving hub-wide gaps', () => {
    const store = makeStore();
    const a1 = store.createAccount({ id: 'acc_del', network: 'discord', label: 'Del', color: '#111', adapter: 'discord' });
    const a2 = store.createAccount({ id: 'acc_stay', network: 'signal', label: 'Stay', color: '#222', adapter: 'signal' });
    recordGap(store.db, { scope: 'hub', cause: 'crash', from: NOW - 4 * HOUR, to: NOW - 2 * HOUR, now: NOW - 2 * HOUR });
    recordGap(store.db, { scope: 'account', accountId: a1.id, cause: 'offline', from: NOW - HOUR, to: NOW - 30 * MIN, now: NOW - 30 * MIN });
    recordGap(store.db, { scope: 'account', accountId: a2.id, cause: 'offline', from: NOW - HOUR, to: NOW - 30 * MIN, now: NOW - 30 * MIN });

    store.deleteAccount(a1.id);
    const remaining = listGaps(store.db, { includeOngoing: false, now: NOW });
    expect(remaining.map((g) => [g.scope, g.accountId])).toEqual([
      ['account', a2.id],
      ['hub', null],
    ]);
  });
});

describe('host-crash and prolonged-stop catch-up coverage', () => {
  function setupHubCatchUp(store: Store, clock: FakeClock, online: (id: string) => boolean) {
    const c = new CatchUp(store, {
      command: async () => ({ count: 0, end: true }),
      settled: async () => true,
      online,
      pace: new ReadingPace(store, BRISK, clock),
      clock,
    });
    cleanups.push(() => c.stop());
    return c;
  }

  test('unclean host crash covers full outage window for previously active accounts, preserves earlier offline timestamps, and skips disabled/calendar/new accounts', async () => {
    const store = makeStore();
    const active = store.createAccount({ id: 'acc_active', network: 'discord', label: 'Active', color: '#111', adapter: 'discord' });
    const preOff = store.createAccount({ id: 'acc_preoff', network: 'signal', label: 'PreOff', color: '#222', adapter: 'signal' });
    const disabled = store.createAccount({ id: 'acc_dis', network: 'discord', label: 'Disabled', color: '#333', adapter: 'discord' });
    const cal = store.createAccount({ id: 'acc_cal', network: 'calendar', label: 'Cal', color: '#444', adapter: 'calendar' });

    for (const a of [active, preOff, disabled, cal]) {
      store.ingest(a, { t: 'hello', network: a.network as P.Network, version: 'test', capabilities: ['history'] });
      store.ingest(a, { t: 'status', status: 'online', self: { nativeId: `me-${a.id}`, isSelf: true } });
    }
    store.db.query('UPDATE account SET enabled = 0 WHERE id = ?').run(disabled.id);

    const clock = new FakeClock(NOW);
    const up = new Set<string>([active.id, preOff.id, cal.id]);

    // First run: active & preOff are online; heartbeat records catchup:alive.
    const first = setupHubCatchUp(store, clock, (id) => up.has(id));
    first.start();
    // preOff goes offline 1 hour before the crash.
    await clock.advance(10 * MIN);
    up.delete(preOff.id);
    await clock.advance(10 * MIN);
    const preOffSince = (JSON.parse((store.one<{ value: string }>(`SELECT value FROM meta WHERE key = 'catchup:offline'`)!).value) as Record<string, number>)[preOff.id];
    expect(preOffSince).toBeDefined();

    // Advance 50 min (keeping heartbeat fresh), then simulate abrupt host crash (stop timer without calling stopping()).
    await clock.advance(50 * MIN);
    const lastHeartbeat = (JSON.parse((store.one<{ value: string }>(`SELECT value FROM meta WHERE key = 'catchup:alive'`)!).value) as { at: number }).at;
    first.stop();

    // Host stays dead for 3 hours.
    const crashDuration = 3 * HOUR;
    clock.now = () => NOW + 70 * MIN + crashDuration;

    // A brand-new account is added right after boot (was not active before the crash) and connects 1 min after boot.
    const added = store.createAccount({ id: 'acc_new', network: 'discord', label: 'New', color: '#555', adapter: 'discord' });
    store.ingest(added, { t: 'hello', network: 'discord', version: 'test', capabilities: ['history'] });
    store.ingest(added, { t: 'status', status: 'online', self: { nativeId: 'me-new', isSelf: true } });

    // Start after crash: no accounts online yet at T_boot.
    up.clear();
    const secondClock = new FakeClock(NOW + 70 * MIN + crashDuration);
    const second = setupHubCatchUp(store, secondClock, (id) => up.has(id));
    second.start({ unclean: true });

    // Hub crash observation_gap recorded immediately at boot.
    const hubGaps = readHubGaps(store.db, 0, secondClock.now() + HOUR);
    expect(hubGaps).toHaveLength(1);
    expect(hubGaps[0]).toEqual({ from: lastHeartbeat, to: NOW + 70 * MIN + crashDuration });
    expect(second.gaps({ scope: 'hub' })[0]).toMatchObject({ scope: 'hub', cause: 'crash' });

    // Newly added account and calendar connect within 1 min (< OFFLINE_MIN_MS): neither should get a crash hole.
    await secondClock.advance(MIN);
    up.add(added.id);
    up.add(cal.id);
    second.tick();

    // Previously active & pre-offline accounts reconnect 3 min after boot (>= OFFLINE_MIN_MS post-boot delay).
    await secondClock.advance(2 * MIN);
    up.add(active.id);
    up.add(preOff.id);
    second.tick();

    const holes = second.list();
    expect(holes.map((h) => h.accountId).sort()).toEqual([active.id, preOff.id]);

    const activeHole = holes.find((h) => h.accountId === active.id)!;
    expect(activeHole.causes).toEqual(['offline']);
    expect(activeHole.from).toBe(lastHeartbeat - MIN);
    expect(activeHole.to).toBe(secondClock.now());

    const preOffHole = holes.find((h) => h.accountId === preOff.id)!;
    expect(preOffHole.causes).toEqual(['offline']);
    // Preserved its earlier pre-crash offline timestamp (~50 min earlier than crash).
    expect(preOffHole.from).toBe(preOffSince - MIN);
    expect(preOffHole.from).toBeLessThan(activeHole.from);

    // Post-boot reconnect >= OFFLINE_MIN_MS recorded an extra account gap starting at boot (not duplicating the hub gap).
    const activeAccGaps = listGaps(store.db, { accountId: active.id, includeOngoing: false, now: secondClock.now() });
    expect(activeAccGaps).toHaveLength(1);
    expect(activeAccGaps[0].from).toBe(NOW + 70 * MIN + crashDuration);
    expect(activeAccGaps[0].to).toBe(secondClock.now());

    // Disabled, calendar, and newly added accounts got zero holes.
    expect(holes.some((h) => h.accountId === disabled.id || h.accountId === cal.id || h.accountId === added.id)).toBe(false);
  });

  test('prolonged clean stop opens hub stop gap and outage holes; brief clean restart (< OFFLINE_MIN_MS) stays noise-free', async () => {
    const store = makeStore();
    const acc = store.createAccount({ id: 'acc_dc', network: 'discord', label: 'Main', color: '#111', adapter: 'discord' });
    store.ingest(acc, { t: 'hello', network: 'discord', version: 'test', capabilities: ['history'] });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });

    const clock1 = new FakeClock(NOW);
    const c1 = setupHubCatchUp(store, clock1, () => true);
    c1.start();
    await clock1.advance(10 * MIN);
    c1.stop();
    c1.stopping(0);

    // Brief clean restart (30s < OFFLINE_MIN_MS): completely noise-free.
    const clock2 = new FakeClock(clock1.now() + 30_000);
    const c2 = setupHubCatchUp(store, clock2, () => true);
    c2.start({ unclean: false });
    expect(c2.list()).toEqual([]);
    expect(c2.gaps({ includeOngoing: false })).toEqual([]);
    c2.stop();
    c2.stopping(0);

    // Prolonged clean stop (20 days -> hole bounded to MAX_STRETCH_MS = 14d, observation_gap keeps full 20d).
    const stopAt = clock2.now();
    const clock3 = new FakeClock(stopAt + 20 * DAY);
    const c3 = setupHubCatchUp(store, clock3, () => true);
    c3.start({ unclean: false });
    const hubGaps = c3.gaps({ scope: 'hub', includeOngoing: false });
    expect(hubGaps).toHaveLength(1);
    expect(hubGaps[0]).toMatchObject({ scope: 'hub', cause: 'stop', from: stopAt, to: clock3.now() });
    const holes = c3.list();
    expect(holes).toHaveLength(1);
    expect(holes[0].causes).toEqual(['offline']);
    expect(holes[0].to - holes[0].from).toBe(14 * DAY);
    // Immediate reconnect at boot does not write a duplicate account observation_gap row.
    expect(c3.gaps({ scope: 'account', includeOngoing: false })).toEqual([]);
  });

  test('double crash right after reboot does not double-record the first outage and preserves original offline timestamp', async () => {
    const store = makeStore();
    const acc = store.createAccount({ id: 'acc_dbl', network: 'discord', label: 'Main', color: '#111', adapter: 'discord' });
    store.ingest(acc, { t: 'hello', network: 'discord', version: 'test', capabilities: ['history'] });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });

    const clock1 = new FakeClock(NOW);
    const c1 = setupHubCatchUp(store, clock1, () => true);
    c1.start();
    await clock1.advance(5 * MIN);
    const firstHb = (JSON.parse((store.one<{ value: string }>(`SELECT value FROM meta WHERE key = 'catchup:alive'`)!).value) as { at: number }).at;
    c1.stop();

    // First crash lasts 2h; reboot at T1 with account still offline, then crash again 10s later!
    const t1 = NOW + 5 * MIN + 2 * HOUR;
    const clock2 = new FakeClock(t1);
    const c2 = setupHubCatchUp(store, clock2, () => false);
    c2.start({ unclean: true });
    await clock2.advance(10_000);
    c2.stop();

    // Second crash lasts 1h; reboot at T2 and account finally comes online.
    const t2 = t1 + 10_000 + HOUR;
    const clock3 = new FakeClock(t2);
    const c3 = setupHubCatchUp(store, clock3, () => true);
    c3.start({ unclean: true });

    const rawHubGaps = listGaps(store.db, { scope: 'hub', includeOngoing: false, now: t2 });
    expect(rawHubGaps.map((g) => ({ from: g.from, to: g.to }))).toEqual([
      { from: t1, to: t2 },
      { from: firstHb, to: t1 },
    ]);
    // Adjacent hub gaps coalesce cleanly when read as intervals.
    expect(readHubGaps(store.db, 0, t2 + HOUR)).toEqual([{ from: firstHb, to: t2 }]);
    const holes = c3.list();
    expect(holes).toHaveLength(1);
    expect(holes[0].from).toBe(firstHb - MIN);
    expect(holes[0].to).toBe(t2);
  });

  test('GET /api/catch-up and GET /api/catch-up/gaps expose gaps cleanly with filtering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-catchup-gaps-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    const acc = store.createAccount({ id: 'acc_api', network: 'discord', label: 'Discord', color: '#5865f2', adapter: 'discord' });
    recordGap(store.db, { scope: 'hub', cause: 'crash', from: NOW - 4 * HOUR, to: NOW - 2 * HOUR, note: 'Host crash', now: NOW - 2 * HOUR });
    recordGap(store.db, { scope: 'account', accountId: acc.id, cause: 'offline', from: NOW - HOUR, to: NOW - 30 * MIN, note: 'Dropped', now: NOW - 30 * MIN });

    const hub = new HubServer(store, { authorize: () => null, online: () => false } as any, new Triage(store), {
      port: 0,
      hostname: '127.0.0.1',
      dataDir: dir,
      webDist: dir,
      open: true,
      secret: 's',
    });
    const port = hub.start().port!;
    cleanups.push(() => {
      hub.stop();
      store.db.close();
    });

    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { origin: `http://127.0.0.1:${port}` } });
    const main = (await (await get('/api/catch-up')).json()) as P.CatchUpView;
    expect(Array.isArray(main.holes)).toBe(true);
    expect(main.gaps?.length).toBeGreaterThanOrEqual(2);

    const onlyHub = (await (await get('/api/catch-up/gaps?scope=hub&ongoing=0')).json()) as P.ObservationGapsView;
    expect(onlyHub.gaps).toHaveLength(1);
    expect(onlyHub.gaps[0]).toMatchObject({ scope: 'hub', cause: 'crash', accountId: null });

    const onlyAcc = (await (await get(`/api/catch-up/gaps?accountId=${acc.id}&ongoing=0`)).json()) as P.ObservationGapsView;
    expect(onlyAcc.gaps).toHaveLength(1);
    expect(onlyAcc.gaps[0]).toMatchObject({ scope: 'account', accountId: acc.id, accountName: 'Discord', network: 'discord' });

    expect((await get('/api/catch-up/gaps?scope=bogus')).status).toBe(400);
    expect((await get('/api/catch-up/gaps?limit=abc')).status).toBe(400);
  });
});

describe('presence charts breaking across observation gaps', () => {
  test('mergePresence breaks carried-forward state at gaps and resumes on fresh post-gap change', () => {
    const stretches = mergePresence(
      [
        {
          before: 'online',
          beforeAt: 0,
          changes: [{ at: 45, state: 'idle' }],
          gaps: [{ from: 20, to: 35 }],
        },
      ],
      10,
      60,
    );
    expect(stretches).toEqual([
      { from: 10, to: 20, state: 'online' },
      { from: 45, to: 60, state: 'idle' },
    ]);

    // A gap between beforeAt and range start clears the stale pre-range state.
    const clearedBefore = mergePresence(
      [
        {
          before: 'online',
          beforeAt: 0,
          changes: [{ at: 40, state: 'online' }],
          gaps: [{ from: 5, to: 8 }],
        },
      ],
      10,
      60,
    );
    expect(clearedBefore).toEqual([{ from: 40, to: 60, state: 'online' }]);
  });

  test('activityChart breaks presence on hub crash and solo account gap, logs post-gap same-state re-confirmation, and preserves presence when a second observing account stayed online', () => {
    const store = makeStore();
    store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, presence: true, statuses: true });
    const dc1 = store.createAccount({ id: 'acc_dc1', network: 'discord', label: 'DC 1', color: '#111', adapter: 'discord' });
    const dc2 = store.createAccount({ id: 'acc_dc2', network: 'discord', label: 'DC 2', color: '#222', adapter: 'discord' });
    store.ingest(dc1, { t: 'status', status: 'online', self: { nativeId: 'me1', isSelf: true } });
    store.ingest(dc2, { t: 'status', status: 'online', self: { nativeId: 'me2', isSelf: true } });
    store.ingest(dc1, { t: 'identity', identity: { nativeId: 'solo', displayName: 'Solo' } });
    store.ingest(dc1, { t: 'identity', identity: { nativeId: 'shared', displayName: 'Shared' } });
    store.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'dm-solo', shape: 'direct', participants: ['me1', 'solo'] } });
    store.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'grp-shared', shape: 'group', name: 'Shared', participants: ['me1', 'me2', 'shared'] } });
    store.ingest(dc2, { t: 'conversation', conversation: { nativeId: 'grp-shared', shape: 'group', name: 'Shared', participants: ['me1', 'me2', 'shared'] } });

    const day0 = Date.UTC(2026, 4, 15, 0, 0, 0);
    const chartNow = day0 + 12 * HOUR;
    const soloId = hubId('idn', 'discord', 'solo');
    const sharedId = hubId('idn', 'discord', 'shared');

    // Both online at 02:00 UTC.
    store.ingest(dc1, { t: 'presence', who: 'solo', state: 'online', ts: day0 + 2 * HOUR });
    store.ingest(dc1, { t: 'presence', who: 'shared', state: 'online', ts: day0 + 2 * HOUR });

    // dc1 alone goes offline 04:00..06:00 (dc2 stays online!).
    recordGap(store.db, { scope: 'account', accountId: dc1.id, cause: 'offline', from: day0 + 4 * HOUR, to: day0 + 6 * HOUR, now: day0 + 6 * HOUR });
    // After dc1 recovers at 06:00, solo is re-confirmed online at 06:30 (same state!).
    store.ingest(dc1, { t: 'presence', who: 'solo', state: 'online', ts: day0 + 6.5 * HOUR });

    // Hub crashes 08:00..10:00 (affects everyone!).
    recordGap(store.db, { scope: 'hub', cause: 'crash', from: day0 + 8 * HOUR, to: day0 + 10 * HOUR, now: day0 + 10 * HOUR });
    // At 10:30, shared is confirmed online again; solo receives no post-crash update.
    store.ingest(dc1, { t: 'presence', who: 'shared', state: 'online', ts: day0 + 10.5 * HOUR });

    const soloView = activityChart(store.db, { ids: [soloId], selfIds: [], days: 1, zone: { offset: 0 }, now: chartNow, presence: true, statuses: false });
    // Solo broke at 04:00 (dc1 offline), resumed at 06:30 via re-confirmation row, then broke at 08:00 (hub crash) and stayed unknown.
    expect(soloView.presence!.stretches).toEqual([
      [2, 4, 'online'],
      [6.5, 8, 'online'],
    ]);

    const sharedView = activityChart(store.db, { ids: [sharedId], selfIds: [], days: 1, zone: { offset: 0 }, now: chartNow, presence: true, statuses: false });
    // Shared stayed known straight through dc1's solo outage (04:00..06:00) because dc2 stayed online, broke at hub crash (08:00), and resumed at 10:30.
    expect(sharedView.presence!.stretches).toEqual([
      [2, 8, 'online'],
      [10.5, 12, 'online'],
    ]);

    // Ongoing catchup:offline for dc1 breaks solo's live carried-forward presence even before reconnect.
    store.ingest(dc1, { t: 'presence', who: 'solo', state: 'idle', ts: day0 + 10.5 * HOUR });
    store.db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('catchup:offline', ?)`).run(JSON.stringify({ [dc1.id]: day0 + 11 * HOUR }));
    const liveView = activityChart(store.db, { ids: [soloId], selfIds: [], days: 1, zone: { offset: 0 }, now: chartNow, presence: true, statuses: false });
    expect(liveView.presence!.stretches).toEqual([
      [2, 4, 'online'],
      [6.5, 8, 'online'],
      [10.5, 11, 'idle'],
    ]);
  });
});

describe('uncertainty and behavioral models across downtime', () => {
  test('rankhistory + rank: hub downtime down-weights negative open rows and preserves wider Laplace uncertainty', () => {
    const buildFitted = (withOutage: boolean) => {
      const store = makeStore();
      const acc = store.createAccount({ id: 'acc_r', network: 'discord', label: 'DC', color: '#111', adapter: 'discord' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
      store.ingest(acc, { t: 'identity', identity: { nativeId: 'a', displayName: 'A' } });
      store.ingest(acc, { t: 'identity', identity: { nativeId: 'b', displayName: 'B' } });
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-a', shape: 'direct', participants: ['me', 'a'] } });
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-b', shape: 'direct', participants: ['me', 'b'] } });
      const cidA = hubId('cnv', 'discord', 'dm-a');

      const base = NOW - 10 * DAY;
      const insVisit = store.db.query(
        `INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, active, source, rank, sent, updated_at)
         VALUES (?, 'dev', 'conversation', ?, ?, ?, 60, 'inbox', 0, 0, ?)`,
      );
      for (let i = 0; i < 12; i++) {
        const t = base + i * 12 * HOUR;
        store.ingest(acc, { t: 'message', message: { nativeId: `ma_${i}`, conversation: 'dm-a', author: 'a', ts: t - 5 * MIN, body: 'hi' } });
        store.ingest(acc, { t: 'message', message: { nativeId: `mb_${i}`, conversation: 'dm-b', author: 'b', ts: t - 5 * MIN, body: 'hi' } });
        insVisit.run(`va_${i}`, cidA, t, t + MIN, t + MIN);
        if (withOutage) {
          // Hub crashed 15 min after each open for 2h 30m of the 3h horizon.
          recordGap(store.db, { scope: 'hub', cause: 'crash', from: t + 15 * MIN, to: t + 165 * MIN, now: t + 165 * MIN });
        }
      }

      const w = loadWorld(store.db, () => null, base - DAY);
      const moments: Moment[] = [];
      let idx = 0;
      const opens = w.stays;
      const rb = new Rebuild(store.db, w, opens.map((s) => s.start), (t, world) => {
        const stay = opens[idx++];
        const m = momentOf(world, stay, t, seenAt(world, t));
        if (m) moments.push(m);
      });
      rb.run();
      return { moments, model: fitRank(moments, NOW, FIT) };
    };

    const clean = buildFitted(false);
    const gapped = buildFitted(true);

    // Un-opened rows in gapped moments carry ~1/6 weight instead of 1.
    const negCleanW = clean.moments[0].rows.find((r) => !r.open)!.weight;
    const negGappedW = gapped.moments[0].rows.find((r) => !r.open)!.weight;
    expect(negCleanW).toBe(1);
    expect(negGappedW).toBeCloseTo(1 / 6, 2);

    // Laplace posterior spread stays wider when negative observations were obscured by hub downtime.
    const probe = rankFeatures(
      { now: NOW, shape: 'direct', members: 2, lastMessageAt: NOW - 5 * MIN, state: freshState(), author: null, authorName: null, unread: 1, mentions: 0, pinged: null, muted: null, usage: null },
      scoreConversation({ now: NOW, shape: 'direct', members: 2, lastMessageAt: NOW - 5 * MIN, state: freshState(), author: null, authorName: null, unread: 1, mentions: 0, pinged: null, muted: null, usage: null }),
    );
    const spreadClean = spread(clean.model.cov!.features, clean.model.cov!.open, probe);
    const spreadGapped = spread(gapped.model.cov!.features, gapped.model.cov!.open, probe);
    expect(spreadGapped).toBeGreaterThan(spreadClean);
  });

  test('hindsight: observation gaps widen posterior variance, add Monitoring gap factor, and prevent confident Unengaged chatter labeling', () => {
    const setupChat = (gapHours: number) => {
      const store = makeStore();
      const acc = store.createAccount({ id: 'acc_h', network: 'discord', label: 'DC', color: '#111', adapter: 'discord' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
      store.ingest(acc, { t: 'identity', identity: { nativeId: 'peer', displayName: 'Peer' } });
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-busy', shape: 'channel', name: 'updates' } });
      const cid = hubId('cnv', 'discord', 'chan-busy');
      for (let i = 0; i < 30; i++) {
        store.ingest(acc, { t: 'message', message: { nativeId: `mh_${i}`, conversation: 'chan-busy', author: 'peer', ts: NOW - 24 * HOUR + i * 20 * MIN, body: 'msg' } });
      }
      if (gapHours > 0) {
        recordGap(store.db, { scope: 'hub', cause: 'crash', from: NOW - gapHours * HOUR, to: NOW, now: NOW });
      }
      const h = new Hindsight(store.db);
      return h.worthDetail(cid, null, NOW);
    };

    const monitored = setupChat(0);
    const halfOutage = setupChat(12);
    const mostlyOutage = setupChat(18);

    expect(monitored.factors.some((f) => f.label === 'Unengaged chatter')).toBe(true);
    expect(halfOutage.uncertaintyPct).toBeGreaterThan(monitored.uncertaintyPct);
    expect(halfOutage.factors.some((f) => f.label === 'Monitoring gap')).toBe(true);
    // 75% unmonitored -> obsCov = 0.25 < 0.35 -> refuses to stamp as "Unengaged chatter".
    expect(mostlyOutage.factors.some((f) => f.label === 'Unengaged chatter')).toBe(false);
    expect(mostlyOutage.multiplier).toBeGreaterThan(monitored.multiplier);
  });

  test('value.ts: observationGapFrac dampens chatter-noise penalty and negative explicit suppression without altering gap-free behavior', () => {
    const facts: Facts = {
      conversation: 'cnv_grp',
      spaces: [],
      shape: 'group',
      network: 'discord',
      author: 'peer',
      bot: false,
      urgent: false,
      media: false,
      mention: false,
      reply: false,
      followed: false,
      group: false,
      keyword: false,
      known: true,
      chatter: 0.9,
      base: 'quiet',
    };
    const part = { recent: 0, habit: 0, intimacy: 0.3, chatter: 0.9, share: 0, read: 0 };
    const baseMult = endorsedMultiplier(facts, part, { explicitLogMult: -0.6 });
    const zeroGapMult = endorsedMultiplier(facts, part, { explicitLogMult: -0.6, observationGapFrac: 0 });
    const gappedMult = endorsedMultiplier(facts, part, { explicitLogMult: -0.6, observationGapFrac: 0.6 });

    expect(zeroGapMult).toBe(baseMult);
    expect(gappedMult).toBeGreaterThan(baseMult);

    const baseVal = scoreValue({
      facts,
      part,
      wait: [0.05, 0.2, 0.5, 0.25],
      readMin: 0.5,
      replyMin: 1.5,
      pReply: 0.2,
      priceCtx: { desk: false, hour: 14, sinceSoundMs: null },
      explicitLogMult: -0.5,
    });
    const gappedVal = scoreValue({
      facts,
      part,
      wait: [0.05, 0.2, 0.5, 0.25],
      readMin: 0.5,
      replyMin: 1.5,
      pReply: 0.2,
      priceCtx: { desk: false, hour: 14, sinceSoundMs: null },
      explicitLogMult: -0.5,
      observationGapFrac: 0.6,
    });
    expect(gappedVal.endorsedMin).toBeGreaterThan(baseVal.endorsedMin);
  });

  test('owed.ts, attention.ts, and needsreply.ts adjust effective reply age and censor heavily obscured unanswered turns', () => {
    // 1. Live open turn scoring preserves wall-clock age for display while evaluating owedChance at effective observed age.
    const s = freshState();
    foldMessage(
      s,
      () => emptyTally(),
      { id: 'm1', ts: NOW - 24 * HOUR, author: 'sam', authorKey: 'per_sam', mine: false, bot: false, mentionsMe: false, repliesToMe: false, question: false, pushed: false, ignore: false },
      { shape: 'direct', members: 2 },
    );
    const author = emptyTally();
    author.addressed = 20;
    author.replied = 19;
    author.at = NOW;
    const baseInput = {
      now: NOW,
      shape: 'direct' as const,
      members: 2,
      lastMessageAt: NOW - 24 * HOUR,
      state: s,
      author,
      authorName: 'Sam',
      unread: 1,
      mentions: 0,
      pinged: null,
      muted: null,
      usage: null,
    };
    const withoutGap = scoreConversation(baseInput);
    const withGap = scoreConversation({ ...baseInput, downtimeMs: 22 * HOUR });
    expect(withGap.owed!.age).toBe(24 * HOUR);
    expect(withGap.owed!.chance).toBeGreaterThan(withoutGap.owed!.chance);

    // 2. Live Attention.explain reads persisted observation_gap automatically.
    const store = makeStore();
    const acc = store.createAccount({ id: 'acc_att', network: 'discord', label: 'DC', color: '#111', adapter: 'discord' });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'sam', displayName: 'Sam' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-sam', shape: 'direct', participants: ['me', 'sam'] } });
    store.ingest(acc, { t: 'message', message: { nativeId: 'm-att', conversation: 'dm-sam', author: 'sam', ts: NOW - 24 * HOUR, body: 'still around?' } });
    const cid = hubId('cnv', 'discord', 'dm-sam');
    const att = new Attention(store, new Triage(store), () => NOW);
    att.pump();
    const beforeGap = att.explain(cid, NOW)! as { owed: { chance: number } };
    recordGap(store.db, { scope: 'hub', cause: 'crash', from: NOW - 23 * HOUR, to: NOW - HOUR, now: NOW - HOUR });
    const afterGap = att.explain(cid, NOW)! as { owed: { chance: number } };
    expect(afterGap.owed.chance).toBeGreaterThan(beforeGap.owed.chance);

    // 3. fitOwedTable subtracts hub downtime from answered durations and censors heavily gapped unanswered turns.
    const turns: OwedTurn[] = [];
    const gaps = [{ from: NOW - 40 * DAY, to: NOW - 35 * DAY }];
    for (let i = 0; i < 220; i++) {
      const t0 = NOW - (60 + i * 0.2) * DAY;
      turns.push({ conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: t0, answeredAt: t0 + 10 * MIN, timed: true });
    }
    // 100 unanswered turns that fell right into the 5-day hub outage -> censored when gaps are provided.
    for (let i = 0; i < 100; i++) {
      const t0 = NOW - 40 * DAY + i * 20 * MIN;
      turns.push({ conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: t0, answeredAt: null, timed: true });
    }
    expect(obscuredUnanswered(turns[turns.length - 1], 3 * DAY, gaps)).toBe(true);
    expect(openFor({ conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: NOW - 40 * DAY - 10 * MIN, answeredAt: NOW - 35 * DAY + 10 * MIN, timed: true }, gaps)).toBe(20 * MIN);
    expect(settled({ conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: NOW - 4 * DAY, answeredAt: null, timed: true }, NOW, 3 * DAY, [{ from: NOW - 3 * DAY, to: NOW - DAY }])).toBe(false);

    const tableNoGap = fitOwedTable(turns, { now: NOW });
    const tableWithGap = fitOwedTable(turns, { now: NOW, gaps });
    const sumTurns = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    expect(sumTurns(tableWithGap.turns.direct)).toBe(220);
    expect(sumTurns(tableNoGap.turns.direct)).toBe(320);

    // 4. needsExamplesSteps skips snapshot ages inside a hub outage and censors obscured unanswered turns.
    const tAns: OwedTurn = { conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: NOW - 10 * DAY, answeredAt: NOW - 10 * DAY + 4 * HOUR, timed: true };
    const tGapUnans: OwedTurn = { conversationId: 'c1', shape: 'direct', authorKey: 'p1', addressed: NOW - 40 * DAY, answeredAt: null, timed: true };
    const snapGap = [{ from: NOW - 10 * DAY + 25 * MIN, to: NOW - 10 * DAY + 90 * MIN }, ...gaps];
    const exs = [
      ...needsExamplesSteps([tAns, tGapUnans], {
        now: NOW,
        table: DEFAULT_OWED_TABLE,
        pick: () => true,
        messages: () => ({ kind: 'direct', messages: [{ ts: NOW - 10 * DAY, len: 10, q: true, link: false, media: false, closer: false, atMe: true }] }),
        gaps: snapGap,
      }),
    ];
    void exs;
    const g = needsExamplesSteps([tAns, tGapUnans], {
      now: NOW,
      table: DEFAULT_OWED_TABLE,
      pick: () => true,
      messages: () => ({ kind: 'direct', messages: [{ ts: NOW - 10 * DAY, len: 10, q: true, link: false, media: false, closer: false, atMe: true }] }),
      gaps: snapGap,
    });
    let res = g.next();
    while (!res.done) res = g.next();
    // Unanswered gapped turn censored completely; 30m and 1h snapshots inside snapGap skipped.
    expect(res.value.every((e) => e.turn === tAns)).toBe(true);
    expect(res.value.some((e) => e.at === tAns.addressed + 30 * MIN || e.at === tAns.addressed + HOUR)).toBe(false);
  });

  test('theirclock and theiranswer account for hub/account observation gaps', () => {
    // 1. usualDay skips quiet stretches overlapped by hub downtime and adjusts per-hour denominator.
    const baseDay = Date.UTC(2026, 3, 1, 0, 0, 0);
    const ts: number[] = [];
    const gaps: { from: number; to: number }[] = [];
    for (let d = 0; d < 20; d++) {
      const day = baseDay + d * DAY;
      // Active at 10:00 and 22:00 UTC every day, except hub was down 09:30..11:30 on half the days.
      if (d % 2 === 0) ts.push(day + 10 * HOUR);
      else gaps.push({ from: day + 9.5 * HOUR, to: day + 11.5 * HOUR });
      ts.push(day + 22 * HOUR);
    }
    const dayNoGap = usualDay(ts, { offset: 0 }, baseDay + 20 * DAY, 30);
    const dayWithGap = usualDay(ts, { offset: 0 }, baseDay + 20 * DAY, 30, ts, gaps);
    // Hour 10 observed share rises from ~50% (10/20) to ~100% (10/10) once hub-down hours are excluded!
    expect(dayWithGap.hours[10][0]).toBeGreaterThan(dayNoGap.hours[10][0]);

    // 2. theiranswer: rates excludes hub-down hours; unansweredWeight strongly discounts first-day gap on unfetchable network.
    const hourSet = new Set(ts.map((t) => Math.floor(t / HOUR)));
    const rNoGap = rates(hourSet, baseDay + 20 * DAY);
    const rWithGap = rates(hourSet, baseDay + 20 * DAY, gaps);
    expect(rWithGap[10]).toBeGreaterThan(rNoGap[10]);

    const t0 = NOW - 14 * DAY;
    const oneDayGap = [{ from: t0, to: t0 + 18 * HOUR }];
    expect(unansweredWeight(t0, oneDayGap, false)).toBeCloseTo(1 - 18 / (7 * 24), 2);
    expect(unansweredWeight(t0, oneDayGap, true)).toBeCloseTo(0.25, 2);

    // 3. estimate with downtimeMs does not over-age a waiting message across unmonitored downtime.
    const flat = new Array(24).fill(1);
    const hist = Array.from({ length: 10 }, (_, i) => ({ gap: HOUR, v: (i < 5 ? 45 * MIN : 4 * HOUR), w: 1 }));
    const estNoGap = estimate(hist, hist, flat, NOW - 6 * HOUR, HOUR, NOW, 0);
    const estWithGap = estimate(hist, hist, flat, NOW - 6 * HOUR, HOUR, NOW, 5.5 * HOUR);
    // Without gap, elapsed = 6h is past all historical answers (by[0] = 0); with 5.5h gap, effective elapsed = 30m so the 45m replies fall in by[0].
    expect(estWithGap.by[0]).toBeGreaterThan(estNoGap.by[0]);
    expect(estWithGap.week).toBeGreaterThan(estNoGap.week);

    // 4. Full Answers.answer on an unfetchable Signal account discounts gapped unanswered turns and reduces ownShare.
    const store = makeStore();
    const sig = store.createAccount({ id: 'acc_sig', network: 'signal', label: 'Signal', color: '#333', adapter: 'signal' });
    store.ingest(sig, { t: 'hello', network: 'signal', version: 'test', capabilities: [] });
    store.ingest(sig, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
    store.ingest(sig, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann' } });
    store.ingest(sig, { t: 'conversation', conversation: { nativeId: 'dm-ann', shape: 'direct', participants: ['me', 'ann'] } });
    const annId = hubId('idn', 'signal', 'ann');
    for (let i = 0; i < 6; i++) {
      const t = NOW - (30 - i * 3) * DAY;
      store.ingest(sig, { t: 'message', message: { nativeId: `me_${i}`, conversation: 'dm-ann', author: 'me', ts: t, body: 'hey' } });
      if (i < 2) {
        store.ingest(sig, { t: 'message', message: { nativeId: `ann_${i}`, conversation: 'dm-ann', author: 'ann', ts: t + 20 * MIN, body: 'hi' } });
      }
    }
    const clocks = new Clocks({ db: store.db, now: () => NOW });
    const before = new Answers({ db: store.db, clocks, now: () => NOW }).answer(annId)!;
    // Record hub outages covering the first day of each of the 4 unanswered turns (i = 2..5).
    for (let i = 2; i < 6; i++) {
      const t = NOW - (30 - i * 3) * DAY;
      recordGap(store.db, { scope: 'hub', cause: 'crash', from: t, to: t + 24 * HOUR, now: t + 24 * HOUR });
    }
    const after = new Answers({ db: store.db, clocks, now: () => NOW }).answer(annId)!;
    expect(after.own).toBeLessThan(before.own);
    expect(after.week).toBeGreaterThan(before.week);
  });
});
