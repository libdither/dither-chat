/**
 * Incremental rollup persistence (rollup-cache.ts) for attention-time, closeness, and Same person? history/ties:
 * verifies incremental updates match full scans across appended DMs, mid-slot group bursts, replies, reactions,
 * third-party mentions, self-claims, cross-posted URLs, historical backfill fallback, restart hydration, and
 * EXPLAIN QUERY PLAN usage of the partial `message_reply_to` index.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { attentionTime, attentionTimeIncremental, hydrateAttentionTime } from '../src/attention-time.ts';
import { Closeness, closeness, closenessIncremental, hydrateCloseness, personInteractionTies, personInteractionTiesIncremental } from '../src/closeness.ts';
import { mineHistory, mineHistoryIncremental } from '../src/match-history.ts';
import { domainKey, phoneKey } from '../src/matches.ts';
import { writeRollup, writeRollups } from '../src/rollup-cache.ts';
import { SameMatches } from '../src/samepeople.ts';
import { Store } from '../src/store.ts';

const dirs: string[] = [];
function makeStore(): { store: Store; file: string } {
  const d = mkdtempSync(join(tmpdir(), 'dither-rollup-test-'));
  dirs.push(d);
  const file = join(d, 'hub.sqlite');
  return { store: new Store(file, (raw) => raw ?? null), file };
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const did = (n: string) => hubId('idn', 'discord', n);
const sid = (n: string) => hubId('idn', 'signal', n);
const NOW = new Date(Date.UTC(2025, 4, 15, 12, 0, 0));
const NOW_MS = NOW.getTime();

function seedBase(store: Store) {
  const d = store.createAccount({ network: 'discord', label: 'main', color: '#111', adapter: 'discord' });
  const s = store.createAccount({ network: 'signal', label: 'sig', color: '#333', adapter: 'signal' });
  store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
  store.ingest(s, { t: 'status', status: 'online', self: { nativeId: 'mes', displayName: 'Me', isSelf: true } });

  for (const a of ['ann', 'bob', 'dee', 'eve']) {
    store.ingest(d, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase(), handle: a } });
  }
  for (const a of ['ann-s', 'fay']) {
    store.ingest(s, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase(), handle: a } });
  }
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-ann', shape: 'direct', participants: ['me', 'ann'] } });
  store.ingest(s, { t: 'conversation', conversation: { nativeId: 'grp', shape: 'group', name: 'Three', participants: ['mes', 'ann-s', 'fay'] } });
  store.ingest(d, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild' } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'ch', shape: 'channel', name: 'general', spaces: [{ nativeId: 'g1' }], participants: ['me', 'dee', 'eve'] } });

  let seq = 0;
  const msg = (acc: typeof d, conversation: string, author: string, ts: number, body = 'hello', extra: Record<string, unknown> = {}) => {
    const nativeId = `m${++seq}`;
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts, body, ...extra } });
    return nativeId;
  };
  return { d, s, msg };
}

describe('incremental rollups', () => {
  test('attention-time incremental matches full compute across mid-slot appends, reactions, and backfill fallback', () => {
    const { store } = makeStore();
    const { d, s, msg } = seedBase(store);
    const slotBase = Math.floor(NOW_MS / 300_000) * 300_000 + 10_000;

    const m1 = msg(d, 'dm-ann', 'ann', slotBase);
    msg(d, 'dm-ann', 'me', slotBase + 60_000);
    msg(s, 'grp', 'mes', slotBase);
    msg(s, 'grp', 'ann-s', slotBase + 30_000);
    const ch1 = msg(d, 'ch', 'dee', slotBase);

    // Seed initial snapshot
    const r1 = attentionTimeIncremental(store.db, NOW);
    expect(r1.save).not.toBeNull();
    writeRollup(store.db, r1.save!.key, r1.save!.version, r1.save!.watermark, r1.save!.data);

    // No-op refresh returns identical results with no rewrite needed
    const rNoop = attentionTimeIncremental(store.db, NOW);
    expect(rNoop.save).toBeNull();
    expect(rNoop.run.pairs).toEqual(r1.run.pairs);

    // Append within the SAME 5-min group slot + DM follow-up + reply + reaction + mention
    msg(d, 'dm-ann', 'ann', slotBase + 150_000);
    msg(s, 'grp', 'fay', slotBase + 120_000); // 3rd speaker in same slot!
    msg(s, 'grp', 'ann-s', slotBase + 600_000); // new slot
    msg(s, 'grp', 'fay', slotBase + 660_000);
    msg(d, 'ch', 'eve', slotBase + 5_000, 'replying', { replyTo: ch1 });
    msg(d, 'ch', 'dee', slotBase + 15_000, 'hey', { mentionsSelf: true });
    store.ingest(d, { t: 'reaction', conversation: 'dm-ann', message: m1, author: 'me', key: '👍' });

    const rInc = attentionTimeIncremental(store.db, NOW);
    expect(rInc.save).not.toBeNull();
    writeRollup(store.db, rInc.save!.key, rInc.save!.version, rInc.save!.watermark, rInc.save!.data);

    const rFull = attentionTime(store.db, NOW);
    expect(rInc.run.pairs).toEqual(rFull.pairs);
    expect(rInc.run.dir).toEqual(rFull.dir);
    expect(rInc.run.months).toEqual(rFull.months);

    // Hydrate from disk (simulating restart) matches identically
    const hydrated = hydrateAttentionTime(store.db, NOW);
    expect(hydrated).not.toBeNull();
    expect(hydrated!.run.pairs).toEqual(rFull.pairs);

    // Historical backfill (timestamp older than DM tail) stays incremental (no full message table scan) and exact.
    msg(d, 'dm-ann', 'ann', slotBase - 600_000);
    msg(s, 'grp', 'ann-s', slotBase - 900_000);
    msg(s, 'grp', 'fay', slotBase - 840_000);
    const sqls: string[] = [];
    const origQ = store.db.query.bind(store.db);
    (store.db as any).query = (sql: string) => {
      sqls.push(sql);
      return origQ(sql);
    };
    let rBackfill: ReturnType<typeof attentionTimeIncremental>;
    try {
      rBackfill = attentionTimeIncremental(store.db, NOW);
    } finally {
      (store.db as any).query = origQ;
    }
    const rFull2 = attentionTime(store.db, NOW);
    expect(rBackfill.run.pairs).toEqual(rFull2.pairs);
    expect(rBackfill.run.dir).toEqual(rFull2.dir);
    // Must not have executed a full-history DM scan (which queries message without rowid > ?).
    expect(sqls.some((q) => /FROM message m\s+JOIN conversation c ON c\.id = m\.conversation_id AND c\.shape = 'direct'/i.test(q))).toBe(false);
  });

  test('closeness incremental matches full compute across appends, turns, mentions, and restart hydration', () => {
    const { store } = makeStore();
    const { d, s, msg } = seedBase(store);
    const t0 = NOW_MS - 3_600_000;

    msg(d, 'dm-ann', 'ann', t0);
    msg(s, 'grp', 'ann-s', t0);
    const ch1 = msg(d, 'ch', 'dee', t0, 'hi');

    const c1 = closenessIncremental(store.db);
    expect(c1.save).not.toBeNull();
    writeRollup(store.db, c1.save!.key, c1.save!.version, c1.save!.watermark, c1.save!.data);

    // Append new DM, group turn within 5m, reply, reaction, and third-party @mention
    msg(d, 'dm-ann', 'me', t0 + 60_000);
    msg(s, 'grp', 'fay', t0 + 90_000);
    msg(d, 'ch', 'eve', t0 + 120_000, 'reply <@dee>', { replyTo: ch1 });
    store.ingest(d, { t: 'reaction', conversation: 'ch', message: ch1, author: 'eve', key: '🔥' });

    const cInc = closenessIncremental(store.db);
    expect(cInc.save).not.toBeNull();
    writeRollup(store.db, cInc.save!.key, cInc.save!.version, cInc.save!.watermark, cInc.save!.data);

    const cFull = closeness(store.db);
    expect(cInc.run.byIdentity).toEqual(cFull.byIdentity);
    expect(cInc.run.byPlace).toEqual(cFull.byPlace);
    expect(cInc.run.ties).toEqual(cFull.ties);
    expect(cInc.run.tieCounts).toEqual(cFull.tieCounts);
    expect(cInc.run.tieDir).toEqual(cFull.tieDir);

    // Hydrate on fresh Closeness instance serves cached data without recomputing
    const hydrated = hydrateCloseness(store.db);
    expect(hydrated).not.toBeNull();
    expect(hydrated!.run.ties).toEqual(cFull.ties);
  });

  test('match history & interaction ties incremental match full scans even after person merges', () => {
    const { store } = makeStore();
    const { d, s, msg } = seedBase(store);
    const t0 = NOW_MS - 86_400_000;

    const ch1 = msg(d, 'ch', 'dee', t0, 'my github is dee_dev and check https://example.org/articles/incremental-rollups');
    msg(s, 'grp', 'ann-s', t0 + 10_000, 'cool link https://example.org/articles/incremental-rollups');

    const sideOf = new Map<string, string>([
      [did('ann'), did('ann')],
      [did('bob'), did('bob')],
      [did('dee'), did('dee')],
      [did('eve'), did('eve')],
      [sid('ann-s'), sid('ann-s')],
      [sid('fay'), sid('fay')],
    ]);
    const sideNets = new Map<string, Set<any>>([
      [did('ann'), new Set(['discord'])],
      [did('bob'), new Set(['discord'])],
      [did('dee'), new Set(['discord'])],
      [did('eve'), new Set(['discord'])],
      [sid('ann-s'), new Set(['signal'])],
      [sid('fay'), new Set(['signal'])],
    ]);
    const self = new Set([did('me'), sid('mes')]);
    const bots = new Set<string>();

    // First run persists rollups
    const h1 = mineHistoryIncremental(store.db, sideOf, sideNets, self, bots, phoneKey, domainKey);
    const t1 = personInteractionTiesIncremental(store.db, sideOf, self, bots);
    writeRollups(store.db, [h1.save, t1.save].filter((x): x is NonNullable<typeof x> => !!x));

    // Append replies, mentions, reactions, and another self-claim
    for (let i = 0; i < 4; i++) {
      msg(d, 'ch', 'eve', t0 + 60_000 + i * 1000, `hey <@dee> #${i}`, { replyTo: ch1 });
    }
    msg(d, 'ch', 'dee', t0 + 70_000, 'thanks <@eve>');
    msg(s, 'grp', 'fay', t0 + 80_000, 'find me on telegram @fay_chat');
    store.ingest(d, { t: 'reaction', conversation: 'ch', message: ch1, author: 'eve', key: '🎉' });

    const h2 = mineHistoryIncremental(store.db, sideOf, sideNets, self, bots, phoneKey, domainKey);
    const t2 = personInteractionTiesIncremental(store.db, sideOf, self, bots);
    writeRollups(store.db, [h2.save, t2.save].filter((x): x is NonNullable<typeof x> => !!x));

    const hFull = mineHistory(store.db, sideOf, sideNets, self, bots, phoneKey, domainKey);
    const tFull = personInteractionTies(store.db, sideOf, self, bots);

    expect(h2.signals.claimsBySide).toEqual(hFull.claimsBySide);
    expect(h2.signals.sharedUrls).toEqual(hFull.sharedUrls);
    expect(t2.ties).toEqual(tFull);

    // Changing sideOf (a person merge) projects immediately from cached identity-level rollup with zero rescan
    const mergedSideOf = new Map(sideOf);
    mergedSideOf.set(did('ann'), 'per_ann');
    mergedSideOf.set(sid('ann-s'), 'per_ann');
    const mergedNets = new Map(sideNets);
    mergedNets.delete(did('ann'));
    mergedNets.delete(sid('ann-s'));
    mergedNets.set('per_ann', new Set(['discord', 'signal']));

    const hMerged = mineHistoryIncremental(store.db, mergedSideOf, mergedNets, self, bots, phoneKey, domainKey);
    expect(hMerged.save).toBeNull(); // zero new rows -> cache hit!
    const hMergedFull = mineHistory(store.db, mergedSideOf, mergedNets, self, bots, phoneKey, domainKey);
    expect(hMerged.signals.sharedUrls).toEqual(hMergedFull.sharedUrls);
  });

  test('Closeness and SameMatches hydrate persisted runs across restarts', async () => {
    const { store, file } = makeStore();
    const { d, msg } = seedBase(store);
    msg(d, 'dm-ann', 'ann', NOW_MS);
    msg(d, 'dm-ann', 'me', NOW_MS + 60_000);

    // Run once and persist (in-process mode with file: null)
    const c1 = new Closeness({ store, file: null });
    const time1 = await c1.getTime();
    const close1 = await c1.get();
    expect(Object.keys(time1.pairs).length).toBeGreaterThan(0);
    expect(Object.keys(close1.byIdentity).length).toBeGreaterThan(0);

    const m1 = new SameMatches({ store, file: null, jevUrl: null });
    await m1.refresh();

    // Reopen database on a fresh Store -> Closeness & SameMatches hydrate immediately
    const store2 = new Store(file, (raw) => raw ?? null);
    const c2 = new Closeness({ store: store2, file: null });
    expect(c2.peek()).not.toBeNull();
    const time2 = await c2.getTime();
    expect(time2.pairs).toEqual(time1.pairs);

    const m2 = new SameMatches({ store: store2, file: null, jevUrl: null });
    const v2 = m2.view();
    expect(v2.at).not.toBeNull();
    expect(v2.running).toBe(false);
    m1.stop();
    m2.stop();
  });

  test('message_reply_to partial index avoids full message table scans on reply self-joins', () => {
    const { store } = makeStore();
    const { d, msg } = seedBase(store);
    const m1 = msg(d, 'ch', 'dee', NOW_MS);
    msg(d, 'ch', 'eve', NOW_MS + 1000, 'reply', { replyTo: m1 });

    const plan = store.db
      .query(
        `EXPLAIN QUERY PLAN
         SELECT m.author_id, r.author_id, m.ts, m.conversation_id
         FROM message m JOIN message r ON r.id = m.reply_to_id
         WHERE m.reply_to_id IS NOT NULL AND m.author_id IS NOT NULL`,
      )
      .all() as { detail: string }[];
    const text = plan.map((p) => p.detail).join('\n');
    expect(text).toContain('message_reply_to');
    expect(text).not.toContain('SCAN m\n');
  });
});
