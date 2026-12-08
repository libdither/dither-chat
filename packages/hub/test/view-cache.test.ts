/**
 * Deterministic caching and bounded-query-count gates for heavy hub view builders:
 * - `peopleGraph(s)` memoization + instant invalidation on person merges, retention, and `about` changes;
 * - `attentionTimeView(s, run)` memoization + instant invalidation on identity/person merges;
 * - `SameMatches.view()` batched `side()` lookups (O(1) queries regardless of suggestion count), `?side=` fast path,
 *   full-view cache, and `onDone` live event delivery.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { attentionTime, attentionTimeView } from '../src/attention-time.ts';
import { peopleGraph } from '../src/graph.ts';
import { SameMatches } from '../src/samepeople.ts';
import { Store } from '../src/store.ts';

const dirs: string[] = [];
const stores: Store[] = [];

function makeStore(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `dither-viewcache-${tag}-`));
  dirs.push(dir);
  const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  stores.push(store);
  return { dir, store };
}

function countQueries<T>(store: Store, fn: () => T): { result: T; count: number; sqls: string[] } {
  const sqls: string[] = [];
  const orig = store.db.query.bind(store.db);
  (store.db as any).query = (sql: string) => {
    sqls.push(sql);
    return orig(sql);
  };
  try {
    const result = fn();
    return { result, count: sqls.length, sqls };
  } finally {
    (store.db as any).query = orig;
  }
}

afterAll(() => {
  for (const s of stores) s.db.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('graph and matches view caches', () => {
  test('peopleGraph and attentionTimeView memoize warm hits and invalidate immediately on merges and retention', () => {
    const { store } = makeStore('graph');
    const d = store.createAccount({ network: 'discord', label: 'd', color: '#111', adapter: 'discord' });
    const s = store.createAccount({ network: 'signal', label: 's', color: '#222', adapter: 'signal' });
    store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'me_d', displayName: 'Me', isSelf: true } });
    store.ingest(s, { t: 'status', status: 'online', self: { nativeId: 'me_s', displayName: 'Me', isSelf: true } });
    store.ingest(d, { t: 'identity', identity: { nativeId: 'a_d', displayName: 'Alice D' } });
    store.ingest(s, { t: 'identity', identity: { nativeId: 'a_s', displayName: 'Alice S' } });
    store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['me_d', 'a_d'] } });
    store.ingest(s, { t: 'conversation', conversation: { nativeId: 'dm2', shape: 'direct', participants: ['me_s', 'a_s'] } });
    const now = Date.UTC(2026, 6, 15, 12, 0);
    store.ingest(d, { t: 'message', message: { nativeId: 'm1', conversation: 'dm1', author: 'a_d', ts: now - 60_000, body: 'hi' } });
    store.ingest(d, { t: 'message', message: { nativeId: 'm2', conversation: 'dm1', author: 'me_d', ts: now - 30_000, body: 'hey' } });
    store.ingest(s, { t: 'message', message: { nativeId: 'm3', conversation: 'dm2', author: 'a_s', ts: now - 60_000, body: 'yo' } });
    store.ingest(s, { t: 'message', message: { nativeId: 'm4', conversation: 'dm2', author: 'me_s', ts: now - 30_000, body: 'sup' } });
    store.flush();

    // Warm peopleGraph: second call hits cache with a single fingerprint query.
    const g1 = peopleGraph(store);
    const { result: g2, count: graphWarmQ } = countQueries(store, () => peopleGraph(store));
    expect(g2).toBe(g1);
    expect(graphWarmQ).toBeLessThanOrEqual(4);

    // Warm attentionTimeView: returns inline metadata (me, members, peopleMeta, at) and hits warm cache with 0 SQL queries.
    const run = attentionTime(store.db, new Date(now));
    const t1 = attentionTimeView(store, run, 1500, now);
    const { result: t2, count: timeWarmQ } = countQueries(store, () => attentionTimeView(store, run, 1500, now));
    expect(t2).toBe(t1);
    expect(timeWarmQ).toBe(0);
    expect(t1.people.length).toBe(3); // me + a_d + a_s
    expect(t1.at).toBe(now);
    expect(t1.me?.name).toBe('Me');
    expect(t1.members).toBe(false);
    expect(t1.peopleMeta?.length).toBe(2);
    expect(t1.peopleMeta?.map((p) => p.name).sort()).toEqual(['Alice D', 'Alice S']);

    // Background sync churn (unrelated identity insert, about refresh, voice change_log) must NOT thrash warm caches.
    store.ingest(d, { t: 'identity', identity: { nativeId: 'bg_user', displayName: 'Background User' } });
    store.db.query(`INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, '{}', ?)`).run(hubId('idn', 'discord', 'a_d'), d.id, now + 1000);
    store.db.query(`INSERT INTO change_log (at, target_kind, target_id, field, old, new) VALUES (?, 'identity', ?, 'voice', NULL, NULL)`).run(now + 1000, hubId('idn', 'discord', 'a_d'));
    expect(peopleGraph(store)).toBe(g1);
    expect(attentionTimeView(store, run, 1500, now)).toBe(t1);

    // Merging the two Alice identities invalidates both caches immediately.
    const p1 = store.ensurePerson(hubId('idn', 'discord', 'a_d'));
    const p2 = store.ensurePerson(hubId('idn', 'signal', 'a_s'));
    store.mergePersons(p1, p2);
    const g3 = peopleGraph(store);
    expect(g3).not.toBe(g1);
    expect(g3.people.length).toBe(1);

    const t3 = attentionTimeView(store, run, 1500, now);
    expect(t3).not.toBe(t1);
    expect(t3.people.length).toBe(2); // me + merged Alice
    expect(t3.peopleMeta?.length).toBe(1);
    expect(t3.peopleMeta?.[0].networks.sort()).toEqual(['discord', 'signal']);

    // Toggling retention invalidates both peopleGraph and attentionTimeView immediately.
    store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, members: true });
    const g4 = peopleGraph(store);
    expect(g4).not.toBe(g3);
    expect(g4.members).toBe(true);
    const t4 = attentionTimeView(store, run, 1500, now);
    expect(t4).not.toBe(t3);
    expect(t4.members).toBe(true);
  });

  test('SameMatches.view batches side lookups in O(1) queries, skips heavy counts on ?side=, caches full view, and emits onDone', async () => {
    const { store } = makeStore('matches');
    const d = store.createAccount({ network: 'discord', label: 'd', color: '#111', adapter: 'discord' });
    const s = store.createAccount({ network: 'signal', label: 's', color: '#222', adapter: 'signal' });
    store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'me_d', displayName: 'Me', isSelf: true } });
    store.ingest(s, { t: 'status', status: 'online', self: { nativeId: 'me_s', displayName: 'Me', isSelf: true } });

    // Seed 25 matching cross-network pairs (50 sides) with avatars and person rows.
    store.db.transaction(() => {
      for (let i = 0; i < 25; i++) {
        const handle = `uniquehandle_${i}_xyz`;
        store.ingest(d, { t: 'identity', identity: { nativeId: `du_${i}`, displayName: `Person ${i}`, handle, avatarUrl: `https://example.invalid/d${i}.png` } });
        store.ingest(s, { t: 'identity', identity: { nativeId: `su_${i}`, displayName: `Person ${i}`, handle, avatarUrl: `https://example.invalid/s${i}.png` } });
        store.ensurePerson(hubId('idn', 'discord', `du_${i}`));
        store.ensurePerson(hubId('idn', 'signal', `su_${i}`));
      }
    })();
    store.flush();

    const events: { at: number | null; running: boolean }[] = [];
    const matches = new SameMatches({
      store,
      file: null,
      jevUrl: null,
      onDone: (at, running) => events.push({ at, running }),
    });
    await matches.refresh();
    expect(events.length).toBe(1);
    expect(events[0].running).toBe(false);
    expect(events[0].at).not.toBeNull();

    // First full view(): builds all 25 pairs (50 sides) in a small fixed number of batched queries (never 50+ N+1 queries!).
    const { result: full1, count: coldQ } = countQueries(store, () => matches.view());
    expect(full1.suggestions.length).toBe(25);
    expect(full1.suggestions.every((x) => x.a.avatar && x.b.avatar)).toBe(true);
    expect(coldQ).toBeLessThan(15);

    // Second full view(): returns cached MatchesView with only stamp check queries.
    const { result: full2, count: warmQ } = countQueries(store, () => matches.view());
    expect(full2).toBe(full1);
    expect(warmQ).toBeLessThanOrEqual(4);

    // ?side= view skips picturesWaiting & about count and runs bounded queries.
    const targetSide = full1.suggestions[0].a.id;
    const { result: sideView, count: sideQ, sqls: sideSqls } = countQueries(store, () => matches.view({ side: targetSide }));
    expect(sideView.suggestions.length).toBe(1);
    expect(sideView.picturesWaiting).toBe(0);
    expect(sideView.profiles.kept).toBe(0);
    expect(sideSqls.some((q) => /FROM picture_hash|FROM about/i.test(q))).toBe(false);
    expect(sideQ).toBeLessThan(10);

    // Deciding a pair invalidates the full view cache immediately.
    matches.decide(full1.suggestions[0].key, 'no');
    const full3 = matches.view();
    expect(full3).not.toBe(full1);
    expect(full3.suggestions.length).toBe(24);
    matches.stop();
  });
});
