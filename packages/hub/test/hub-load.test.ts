/**
 * Deterministic hub load & SQLite query-plan regression gate (docs/perf.md "Hub load gate").
 *
 * Replicates the live-hub load hazards that caused multi-second stalls and high CPU:
 * - A high-churn edited message (10,000 edit events in `message_event`) read through `Store.message()` / `messages()`
 * - Repeated `MailPlaces.touched()` flushes over 1,500 mail threads after priming
 * - `Journal.prune()` over 20,000 `sync_change` rows and timeline deltas amid unrelated traffic
 * - `MailAttention.candidates()` over 10,000 mostly-bulk `mail_thread` rows
 * - SQLite `PRAGMA cache_size` on read-write and read-only `Store` handles
 * - `ActivityStore` 30-minute TTL, oldest-entry LRU eviction, person-visit scoped invalidation, and `featuresSliced()`
 *   in-flight deduplication under concurrent triage bursts
 *
 * Gates strictly on query plans (`EXPLAIN QUERY PLAN`) and exact work counts — never wall-clock times — so it runs in
 * CI on every push and in nightly stress runs with zero timing flakes. Invented data only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decayed, SYNC_VERSION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { ActivityStore } from '../src/activity.ts';
import { Attention } from '../src/attention.ts';
import { BootstrapThread } from '../src/bootstrap-thread.ts';
import { chatElsewhere } from '../src/elsewhere.ts';
import { changesOf, Journal } from '../src/journal.ts';
import { mailAttention } from '../src/mail/attention.ts';
import { mailElsewhere, personPage } from '../src/mail/chatpage.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailPlaces } from '../src/mail/places.ts';
import { createUsageTracker, type Stay } from '../src/rankhistory.ts';
import { Store } from '../src/store.ts';
import { syncResponse } from '../src/sync.ts';
import { Triage } from '../src/triage.ts';
import { UsageStore } from '../src/usage.ts';
import { recordPlans, type RecordedQuery } from './fixtures/query-plans.ts';

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const NOW = Date.UTC(2026, 11, 1, 12);

const dirs: string[] = [];
const stores: Store[] = [];
const hubs: MailHub[] = [];

function makeDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `dither-hub-load-${tag}-`));
  dirs.push(d);
  return d;
}

function makeStore(tag: string, reader = false, existingPath?: string): { dir: string; path: string; store: Store } {
  const dir = existingPath ? '' : makeDir(tag);
  const path = existingPath ?? join(dir, 'hub.sqlite');
  const store = new Store(path, (raw) => raw ?? null, { reader });
  stores.push(store);
  return { dir, path, store };
}

afterEach(() => {
  for (const h of hubs.splice(0)) h.stop();
  for (const s of stores.splice(0)) s.db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function capturePlans<T>(db: Database, fn: () => T): { result: T; queries: RecordedQuery[] } {
  const finish = recordPlans(db);
  let result: T;
  let queries: RecordedQuery[];
  try {
    result = fn();
  } finally {
    queries = finish();
  }
  return { result, queries };
}

function captureSql<T>(db: Database, fn: () => T): { result: T; sqls: string[] } {
  const sqls: string[] = [];
  const origQuery = db.query;
  const origRun = db.run;
  db.query = ((sql: string, ...args: unknown[]) => {
    sqls.push(sql.trim());
    return Reflect.apply(origQuery, db, [sql, ...args]);
  }) as typeof db.query;
  db.run = ((sql: string, ...args: unknown[]) => {
    sqls.push(sql.trim());
    return Reflect.apply(origRun, db, [sql, ...args]);
  }) as typeof db.run;
  try {
    return { result: fn(), sqls };
  } finally {
    db.query = origQuery;
    db.run = origRun;
  }
}

describe('hub load & query-plan gate', () => {
  test('edited message with 10,000 edit events reads O(1) edits via message_event_msg index', () => {
    const { store } = makeStore('edits');
    const acc = store.createAccount({ network: 'discord', label: 'Load Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'bot-1', handle: 'status-bot', displayName: 'Status Bot', isBot: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-ops', shape: 'channel', name: 'ops-status' } });

    const msgTs = NOW - 7 * DAY;
    store.ingest(acc, { t: 'message', message: { nativeId: 'msg-bot-1', conversation: 'chan-ops', author: 'bot-1', ts: msgTs, body: 'status v10000', editedTs: NOW - MIN }, live: true });
    const convId = hubId('cnv', acc.network, 'chan-ops');
    const msgId = hubId('msg', acc.network, 'msg-bot-1');
    const actorId = hubId('idn', acc.network, 'bot-1');

    // Seed 10,000 historical edit events (mirroring a bot editing one status message every minute for weeks).
    const EDITS = 10_000;
    const insertEdit = store.db.query(`INSERT INTO message_event (message_id, kind, data, actor_id, at, account_id) VALUES (?, 'edit', ?, ?, ?, ?)`);
    store.db.transaction(() => {
      for (let i = 1; i <= EDITS; i++) {
        insertEdit.run(msgId, JSON.stringify({ body: `status v${i - 1} ${'x'.repeat(80)}` }), actorId, msgTs + i * 1000, acc.id);
      }
    })();

    // Capture the exact SQL plans and count JSON.parse calls while loading the message and its page.
    let parseCalls = 0;
    const origParse = JSON.parse;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++;
      return origParse(...args);
    }) as typeof JSON.parse;

    try {
      const { result: single, queries: singleQueries } = capturePlans(store.db, () => store.messageView(msgId));
      expect(single).not.toBeNull();
      expect(single!.prevBody).toStartWith(`status v${EDITS - 1} `);
      // O(1) edit lookup: must NOT parse all 10,000 historical edit JSON rows.
      expect(parseCalls).toBeLessThanOrEqual(15);

      const editQueries = singleQueries.filter((q) => /\bmessage_event\b/i.test(q.sql));
      expect(editQueries.length).toBeGreaterThan(0);
      for (const q of editQueries) {
        expect(q.plan.some((line) => /SCAN\s+message_event\b/i.test(line))).toBe(false);
        expect(q.plan.some((line) => /USING\s+(?:COVERING\s+)?INDEX\s+message_event_msg\b/i.test(line))).toBe(true);
      }

      parseCalls = 0;
      const page = store.messages(convId, null, 20);
      expect(page.messages).toHaveLength(1);
      expect(page.messages[0]!.prevBody).toStartWith(`status v${EDITS - 1} `);
      expect(parseCalls).toBeLessThanOrEqual(15);

      // 20 back-to-back live edits must also remain O(1) per read.
      parseCalls = 0;
      for (let k = 1; k <= 20; k++) {
        store.ingest(acc, { t: 'message', message: { nativeId: 'msg-bot-1', conversation: 'chan-ops', author: 'bot-1', ts: msgTs, body: `status v${EDITS + k}`, editedTs: NOW + k * 1000 }, live: true });
        const updated = store.messageView(msgId);
        expect(updated!.body).toBe(`status v${EDITS + k}`);
      }
      expect(parseCalls).toBeLessThanOrEqual(20 * 15);
    } finally {
      JSON.parse = origParse;
    }
  });

  test('mail flush and reconnect use only the affected routes after priming', async () => {
    const { store } = makeStore('mail-places');
    const fake = new FakeMailBackend();
    const accId = 'acc_loadMail01';
    fake.addAccount(accId, { email: 'me@example.com', name: 'Robin Vale' });
    // Seed a two-way exchange so mailPeople recognises Alice as a person with a chat route, then bulk-add 1,500 threads.
    fake.put(accId, {
      mailboxId: 'Sent',
      messageId: '<seed-sent@example.com>',
      from: [{ name: 'Robin Vale', email: 'me@example.com' }],
      to: [{ name: 'Alice Chen', email: 'alice@example.org' }],
      subject: 'Hello Alice',
      receivedAt: NOW - 2 * DAY,
      flags: { seen: true },
    });
    fake.put(accId, {
      mailboxId: 'INBOX',
      messageId: '<seed-0@example.org>',
      from: [{ name: 'Alice Chen', email: 'alice@example.org' }],
      to: [{ name: 'Robin Vale', email: 'me@example.com' }],
      subject: 'Project note',
      receivedAt: NOW - H,
      flags: { seen: false },
    });
    const hub = new MailHub({ db: store.db, backend: fake, log: () => {}, now: () => NOW });
    hubs.push(hub);
    const people = mailPeople(hub)!;
    const places = mailPlaces(hub)!;
    people.connect(store);
    hub.start();
    await hub.sync(accId)!.whenSynced();
    people.settle();

    // Bulk-insert 1,500 additional mail threads + parties to make full-table allChats() expensive if ever called.
    const insertThread = store.db.query(
      `INSERT INTO mail_thread (id, account_id, subject_key, subject, first_at, last_at, count, unread, participants, roles, mailboxes, class, muted)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, '["inbox"]', '[]', 'personal', 0)`,
    );
    const insertParty = store.db.query(`INSERT INTO mail_party (address, thread_id, account_id, sent, got, mine, name, name_from, name_at, last_at) VALUES (?, ?, ?, 1, 0, 0, ?, 1, ?, ?)`);
    store.db.transaction(() => {
      for (let i = 0; i < 1_500; i++) {
        const tid = `mth_bulk_${i}`;
        const addr = `sender${i}@example.net`;
        insertThread.run(tid, accId, `bulk ${i}`, `Bulk ${i}`, NOW - DAY, NOW - DAY + i, JSON.stringify([{ e: addr, n: `Sender ${i}`, f: 1, l: NOW - DAY + i }]));
        insertParty.run(addr, tid, accId, `Sender ${i}`, NOW - DAY + i, NOW - DAY + i);
      }
    })();

    const seededTid = store.one<{ id: string }>(`SELECT id FROM mail_thread WHERE subject = 'Project note'`)!.id;

    // A bootstrap returns every route. Subsequent flushes and a resume must stay scoped.
    expect(places.boot().chats!.length).toBeGreaterThanOrEqual(1);
    let allChatsCalls = 0;
    const origAllChats = places.allChats.bind(places);
    places.allChats = () => {
      allChatsCalls++;
      return origAllChats();
    };

    for (let i = 0; i < 100; i++) {
      const evs = places.touched([seededTid]);
      expect(evs.length).toBeGreaterThanOrEqual(1);
    }
    const pos = store.journal.position();
    const live = places.touched([seededTid]);
    store.journal.record(changesOf(live));
    const { result, queries } = capturePlans(store.db, () =>
      syncResponse({ store, mail: hub, usage: new UsageStore(store.db), boot: 'test' }, { ...pos, since: pos.seq }),
    );
    if (result.full) throw new Error(result.reason);
    expect(result.events.filter((e) => e.t === 'mail.chats')).toEqual(live);
    const route = queries.find((q) => q.sql.includes('JOIN mail_party q'))!;
    expect(route).toBeDefined();
    expect(route.plan).toContainEqual(expect.stringMatching(/SEARCH q USING INDEX .*\(address=\?\)/));
    expect(route.plan).toContainEqual(expect.stringMatching(/SEARCH p USING INDEX mail_party_thread/));
    expect(allChatsCalls).toBe(0);
    people.stop();
  });

  test('socket resume seeks metadata separately and bounds the inbox work before joining messages', () => {
    const { store } = makeStore('resume');
    const j = store.journal;
    j.record([{ kind: 'account', id: 'before' }], NOW);
    const pos = j.position();
    j.record([
      ...Array.from({ length: 10_000 }, (_, i) => ({ kind: 'message', id: 'm-' + i, conv: 'room' })),
      { kind: 'movedOut', id: 'room', conv: 'room' },
      { kind: 'purged', id: 'old', removed: true },
      { kind: 'conversation', id: 'old' },
    ], NOW);
    j.record([{ kind: 'person', id: 'gone', removed: true }], NOW);
    const ctx = { store, usage: new UsageStore(store.db), boot: 'test' };
    const { result, queries } = capturePlans(store.db, () => syncResponse(ctx, { ...pos, since: pos.seq }, NOW));
    if (result.full) throw new Error(result.reason);
    expect(result.events).toEqual([{ t: 'conversation.removed', id: 'old' }, { t: 'person.removed', id: 'gone' }]);
    expect(result.inboxReplace).toBe(true);
    expect(result.reactionUsage).toBeDefined();
    const journal = queries.filter((q) => /\bsync_change\b/.test(q.sql));
    const metadata = journal.find((q) => q.sql.includes("'movedOut'"))!;
    expect(metadata.plan.join(' ')).toContain('COVERING INDEX sync_change_meta (seq>?)');
    expect(metadata.sorts).toBe(false);
    const messages = journal.find((q) => q.sql.includes('LIMIT'))!;
    expect(messages.plan.join(' ')).toContain('COVERING INDEX sync_change_message (seq>?)');
    expect(journal.some((q) => /JOIN (message|triage)\b/.test(q.sql))).toBe(false);

    // Count pruning must include message and move rows even when they share one position.
    const { queries: pruning } = capturePlans(store.db, () => j.prune(NOW, 7 * DAY, 1));
    expect(pruning.find((q) => q.sql.includes('OFFSET'))!.plan.join(' ')).toContain('COVERING INDEX sync_change_seq');
    expect(j.floor).toBe(j.seq - 1);
    expect(j.since(j.floor).map((r) => r.id)).toEqual(['gone']);
  });

  test('Journal.prune() uses sync_change_at index over 20,000 sync_change rows', () => {
    const { store } = makeStore('journal');
    const journal = new Journal(store.db);

    const TOTAL = 20_000;
    const EXPIRED = 50;
    const keepMs = 7 * DAY;
    const insert = store.db.query(`INSERT INTO sync_change (kind, id, seq, conv, removed, at) VALUES ('message', ?, ?, 'cnv_1', 0, ?)`);
    store.db.transaction(() => {
      for (let i = 1; i <= TOTAL; i++) {
        const at = i <= EXPIRED ? NOW - keepMs - (EXPIRED - i + 1) * 1000 : NOW - H + i;
        insert.run(`msg_${i}`, i, at);
      }
    })();

    const { queries } = capturePlans(store.db, () => journal.prune(NOW, keepMs, 100_000));
    const ageQueries = queries.filter((q) => /\bWHERE\s+at\s*</i.test(q.sql));
    expect(ageQueries.length).toBeGreaterThan(0);
    for (const q of ageQueries) {
      expect(q.plan.some((line) => /SCAN\s+sync_change\b/i.test(line))).toBe(false);
      expect(q.plan.some((line) => /USING\s+(?:COVERING\s+)?INDEX\s+sync_change_at\b/i.test(line))).toBe(true);
    }

    const remaining = store.one<{ n: number }>('SELECT COUNT(*) AS n FROM sync_change')!.n;
    expect(remaining).toBe(TOTAL - EXPIRED);
  });

  test('MailAttention.candidates() uses partial indexes with zero full mail_thread scans over 10,000 threads', async () => {
    const { store } = makeStore('mail-attention');
    const fake = new FakeMailBackend();
    const accId = 'acc_loadAttn01';
    fake.addAccount(accId, { email: 'me@example.com', name: 'Robin Vale' });
    const hub = new MailHub({ db: store.db, backend: fake, log: () => {}, now: () => NOW });
    hubs.push(hub);
    hub.start();
    await hub.sync(accId)!.whenSynced();

    const attn = mailAttention(hub)!;

    // Seed 10,000 mail threads: 9,950 bulk/old/muted + 25 recent unread personal + 15 recently opened personal + 10 owed personal.
    const insertThread = store.db.query(
      `INSERT INTO mail_thread (id, account_id, subject_key, subject, first_at, last_at, count, unread, participants, roles, mailboxes, class, muted, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, '[]', '["inbox"]', '[]', ?, ?, ?)`,
    );
    const insertFeature = store.db.query(`INSERT INTO mail_feature (thread_id, owed_since) VALUES (?, ?)`);

    const expected = new Set<string>();
    store.db.transaction(() => {
      for (let i = 0; i < 9_950; i++) {
        const cls = i % 5 === 0 ? 'personal' : 'bulk';
        const muted = cls === 'personal' && i % 2 === 0 ? 1 : 0;
        const oldAt = NOW - 120 * DAY + i;
        insertThread.run(`mth_noise_${i}`, accId, `n${i}`, `Noise ${i}`, oldAt, oldAt, 0, cls, muted, null);
      }
      for (let i = 0; i < 25; i++) {
        const id = `mth_unread_${i}`;
        expected.add(id);
        insertThread.run(id, accId, `u${i}`, `Unread ${i}`, NOW - H, NOW - H + i, 1, 'personal', 0, null);
      }
      for (let i = 0; i < 15; i++) {
        const id = `mth_opened_${i}`;
        expected.add(id);
        insertThread.run(id, accId, `o${i}`, `Opened ${i}`, NOW - 60 * DAY, NOW - 60 * DAY, 0, 'personal', 0, NOW - H + i);
      }
      for (let i = 0; i < 10; i++) {
        const id = `mth_owed_${i}`;
        expected.add(id);
        insertThread.run(id, accId, `w${i}`, `Owed ${i}`, NOW - 60 * DAY, NOW - 60 * DAY, 0, 'personal', 0, null);
        insertFeature.run(id, NOW - DAY + i);
      }
    })();

    const { result: got, queries } = capturePlans(store.db, () => attn.candidates(NOW));
    expect(new Set(got)).toEqual(expected);

    const candQuery = queries.find((q) => /\bmail_thread\b/i.test(q.sql) && /\bUNION\b/i.test(q.sql));
    expect(candQuery).toBeDefined();
    const joined = candQuery!.plan.join('\n');
    expect(joined).not.toMatch(/SCAN\s+mail_thread\b/i);
    expect(joined).not.toMatch(/SCAN\s+mail_feature\b/i);
    expect(joined).toMatch(/mail_thread_personal_last\b/);
    expect(joined).toMatch(/mail_thread_personal_opened\b/);
    expect(joined).toMatch(/mail_feature_owed\b/);
  });

  test('Store configures 64 MiB main and 16 MiB readonly SQLite page caches', () => {
    const { path, store } = makeStore('cache-size');
    const mainCache = (store.db.query('PRAGMA cache_size').get() as { cache_size: number }).cache_size;
    expect(mainCache).toBe(-65536);

    const { store: ro } = makeStore('cache-size-ro', true, path);
    const roCache = (ro.db.query('PRAGMA cache_size').get() as { cache_size: number }).cache_size;
    expect(roCache).toBe(-16384);
  });

  test('ActivityStore keeps 30m TTL, LRU eviction, scoped person-visit invalidation, and coalesces concurrent featuresSliced()', async () => {
    const { store } = makeStore('activity');
    const acc = store.createAccount({ network: 'discord', label: 'Act Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'alice-1', handle: 'alice', displayName: 'Alice Chen' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'bob-1', handle: 'bob', displayName: 'Bob Patel' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-busy', shape: 'channel', name: 'general' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-alice', shape: 'direct', name: 'Alice Chen', participants: ['alice-1'] } });

    store.ingest(acc, { t: 'message', message: { nativeId: 'm1', conversation: 'chan-busy', author: 'bob-1', ts: NOW - H, body: 'hello channel' }, live: true });
    store.ingest(acc, { t: 'message', message: { nativeId: 'm2', conversation: 'dm-alice', author: 'alice-1', ts: NOW - H, body: 'hello dm' }, live: true });
    const busyId = hubId('cnv', acc.network, 'chan-busy');
    const dmId = hubId('cnv', acc.network, 'dm-alice');
    const aliceIdentity = hubId('idn', acc.network, 'alice-1');
    const personId = store.ensurePerson(aliceIdentity);

    const activity = new ActivityStore(store);
    activity.featurePage = 1;
    activity.slices = { budgetMs: 0, pause: () => Promise.resolve() };

    // 1. In-flight deduplication: 10 concurrent featuresSliced() calls on the same uncached channel run 1 scan, not 10.
    let messageScans = 0;
    const origQuery = store.db.query.bind(store.db);
    (store.db as any).query = (sql: string) => {
      if (sql.includes('FROM message m LEFT JOIN triage')) messageScans++;
      return origQuery(sql);
    };
    try {
      const results = await Promise.all(Array.from({ length: 10 }, () => activity.featuresSliced(busyId, NOW)));
      expect(results.every((r) => r !== null)).toBe(true);
      expect(messageScans).toBe(1);

      // 2. 30-minute TTL: still cached at +20 minutes (catches regressions back to 5-minute TTL).
      messageScans = 0;
      expect(activity.features(busyId, NOW + 20 * MIN)).not.toBeNull();
      expect(messageScans).toBe(0);

      // 3. Person visit invalidates only that person's DM, NOT unrelated cached channels.
      expect(activity.features(dmId, NOW)).not.toBeNull();
      messageScans = 0;
      activity.visits([{ id: 'v-person-1', device: 'dev-1', view: 'person', personId, start: NOW, end: NOW + 5000, active: 5000, source: 'list', closed: true }], NOW);
      // Unrelated busy channel remains cached (0 scans).
      expect(activity.features(busyId, NOW + 1000)).not.toBeNull();
      expect(messageScans).toBe(0);
      // Alice's DM was evicted (recomputed -> scans).
      expect(activity.features(dmId, NOW + 1000)).not.toBeNull();
      expect(messageScans).toBeGreaterThan(0);

      // 4. Oldest-entry eviction at 2,000 cap: adding a 2,001st entry does not wipe cached hot channels.
      const cache = (activity as any).cache as Map<string, { at: number; v: unknown }>;
      // Refresh busyId so it is newest, then fill 2,000 synthetic entries.
      activity.features(busyId, NOW + 2000);
      for (let i = 0; i < 2005; i++) {
        (activity as any).keepFeatures(`cnv_synth_${i}`, NOW + 2000, null);
      }
      expect(cache.size).toBe(2000);
      // Re-insert busyId and add one more: busyId stays cached (evicts oldest synthetic entry, not cache.clear()).
      (activity as any).keepFeatures(busyId, NOW + 2000, activity.features(busyId, NOW + 2000));
      (activity as any).keepFeatures('cnv_one_more', NOW + 2000, null);
      expect(cache.size).toBe(2000);
      expect(cache.has(busyId)).toBe(true);
    } finally {
      (store.db as any).query = origQuery;
    }
  });

  test('chatElsewhere caches 90-day self-authored conversations incrementally and batches per-conversation metadata', () => {
    const { store } = makeStore('elsewhere-batch');
    const acc = store.createAccount({ network: 'discord', label: 'Els Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'me', displayName: 'Me', isSelf: true } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'al', displayName: 'Alice' } });
    const alicePerson = store.ensurePerson(hubId('idn', 'discord', 'al'));

    // Seed 20 groups where Alice wrote and you wrote in half of them.
    store.db.transaction(() => {
      for (let i = 0; i < 20; i++) {
        store.ingest(acc, { t: 'conversation', conversation: { nativeId: `g${i}`, shape: 'group', name: `Group ${i}`, participants: ['me', 'al'] } });
        store.ingest(acc, { t: 'message', message: { nativeId: `m_al_${i}`, conversation: `g${i}`, author: 'al', ts: NOW - H + i * 1000, body: `hey ${i}`, mentionsSelf: true } });
        if (i % 2 === 0) {
          store.ingest(acc, { t: 'message', message: { nativeId: `m_me_${i}`, conversation: `g${i}`, author: 'me', ts: NOW - 2 * H + i * 1000, body: 'hi' } });
        }
      }
    })();

    // First call warms the 90-day self-authored cache.
    const first = chatElsewhere(store, alicePerson, 0, NOW + DAY, { now: NOW });
    expect(first.length).toBe(20);
    expect(first.every((e) => e.awaits)).toBe(true);

    // Warm second call: zero 90-day full author scans, and bounded total queries regardless of the 20 groups.
    const { queries: warmQ } = capturePlans(store.db, () => chatElsewhere(store, alicePerson, 0, NOW + DAY, { now: NOW }));
    expect(warmQ.some((q) => /FROM message WHERE author_id IN/i.test(q.sql))).toBe(false);
    expect(warmQ.length).toBeLessThan(15);

    // Answering in g0 updates the cache incrementally past maxRowid and immediately clears awaits for g0.
    store.ingest(acc, { t: 'message', message: { nativeId: 'm_me_reply_0', conversation: 'g0', author: 'me', ts: NOW, body: 'got it' } });
    const after = chatElsewhere(store, alicePerson, 0, NOW + DAY, { now: NOW });
    const g0Id = hubId('cnv', 'discord', 'g0');
    expect(after.find((e) => e.place === g0Id)?.awaits).toBe(false);
    expect(after.find((e) => e.place === hubId('cnv', 'discord', 'g1'))?.awaits).toBe(true);
  });

  test('ActivityStore.pruneSliced() uses indexes and slices across batches; triage_notified_created covers rescore lookup', async () => {
    const { store } = makeStore('prune-and-triage-idx');
    const act = new ActivityStore(store);

    // Seed 1,200 expired visits + 200 fresh visits + expired notifications & triage_input.
    const insVisit = store.db.query(
      `INSERT INTO visit (id, device, view, start_at, end_at, active, source, sent, reactions, history, threads, attachments, closed, updated_at)
       VALUES (?, 'dev1', 'inbox', ?, ?, 1, 'list', 0, 0, 0, 0, 0, 1, ?)`,
    );
    const insNotif = store.db.query(`INSERT INTO notification (id, kind, sent_at, title, body, look) VALUES (?, 'message', ?, 'T', 'B', '{}')`);
    const insTriageIn = store.db.query(`INSERT INTO triage_input (message_id, features, at) VALUES (?, '{}', ?)`);
    const oldAt = NOW - 400 * DAY;
    store.db.transaction(() => {
      for (let i = 0; i < 1200; i++) insVisit.run(`v_old_${i}`, oldAt + i, oldAt + i + 100, oldAt);
      for (let i = 0; i < 200; i++) insVisit.run(`v_new_${i}`, NOW - H + i, NOW - H + i + 100, NOW);
      for (let i = 0; i < 60; i++) insNotif.run(`n_old_look_${i}`, NOW - 20 * DAY + i);
      for (let i = 0; i < 60; i++) insTriageIn.run(`ti_old_${i}`, oldAt + i);
    })();

    // Verify query plans for new indexes (zero full table scans).
    const planVisitEnd = (store.db.query('EXPLAIN QUERY PLAN SELECT id FROM visit WHERE end_at < ? LIMIT 500').all(NOW - 365 * DAY) as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(planVisitEnd).toMatch(/visit_end\b/);
    const planNotifLook = (store.db.query('EXPLAIN QUERY PLAN SELECT id FROM notification WHERE sent_at < ? AND look IS NOT NULL LIMIT 500').all(NOW - 14 * DAY) as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(planNotifLook).toMatch(/notification_look_sent\b/);
    const planTriageIn = (store.db.query('EXPLAIN QUERY PLAN SELECT rowid FROM triage_input WHERE at < ? LIMIT 500').all(NOW - 365 * DAY) as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(planTriageIn).toMatch(/triage_input_at\b/);
    const planTriageNotif = (
      store.db
        .query(`EXPLAIN QUERY PLAN SELECT DISTINCT m.conversation_id AS id FROM triage t JOIN message m ON m.id = t.message_id WHERE t.decision IN ('push', 'quiet', 'digest') AND t.created_at > ?`)
        .all(NOW - 14 * DAY) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join('\n');
    expect(planTriageNotif).toMatch(/triage_notified_created\b/);

    // Prune sliced: yields multiple times across the 1,200 expired visits (batch 500).
    const slices: number[] = [];
    const removed = await act.pruneSliced(NOW, true, undefined, { clock: () => 0, budgetMs: 0, pause: async () => {}, onSlice: (n) => slices.push(n) });
    expect(removed).toBe(1200);
    expect(slices.length).toBeGreaterThanOrEqual(4);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM visit')!.n).toBe(200);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM notification WHERE look IS NOT NULL')!.n).toBe(0);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM triage_input')!.n).toBe(0);
  });

  test('Attention.rescoreAllSliced() slices through MailAttention.rescoreSteps() across many threads', async () => {
    const { store } = makeStore('attn-mail-sliced');
    const fake = new FakeMailBackend();
    const accId = 'acc_sliceMail1';
    fake.addAccount(accId, { email: 'me@example.com', name: 'Robin Vale' });
    const hub = new MailHub({ db: store.db, backend: fake, log: () => {}, now: () => NOW });
    hubs.push(hub);
    hub.start();
    await hub.sync(accId)!.whenSynced();

    const mAttn = mailAttention(hub)!;
    const attn = new Attention(store, new Triage(store), () => NOW);
    mAttn.connect(store, attn, () => NOW);
    attn.inbox.register(mAttn.source());

    // Seed 150 personal inbox threads so rescoreSteps yields multiple RESCORE_STEP (64) slices.
    const insThread = store.db.query(
      `INSERT INTO mail_thread (id, account_id, subject_key, subject, first_at, last_at, count, unread, participants, roles, mailboxes, class, muted)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, '["inbox"]', '[]', 'personal', 0)`,
    );
    store.db.transaction(() => {
      for (let i = 0; i < 150; i++) {
        insThread.run(`mth_sl_${i}`, accId, `subj ${i}`, `Subj ${i}`, NOW - H, NOW - H + i, JSON.stringify([{ e: `p${i}@example.org`, n: `Person ${i}`, f: 1, l: NOW - H + i }]));
      }
    })();

    const slices: number[] = [];
    await attn.rescoreAllSliced(NOW, { clock: () => 0, budgetMs: 0, pause: async () => {}, onSlice: (n) => slices.push(n) });
    // 150 threads with RESCORE_STEP=32 yields multiple slices beyond the 3 initial chat queries.
    expect(slices.length).toBeGreaterThanOrEqual(7);
    mAttn.stop();
  });

  test('syncResponse() walks message_conv_ts without temp B-trees across single and merged multi-conversation timelines', () => {
    const { store } = makeStore('sync-timelines');
    const usage = new UsageStore(store.db);
    const acc = store.createAccount({ network: 'discord', label: 'Sync Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'peer-1', handle: 'peer1', displayName: 'Peer One' } });
    const peerId = hubId('idn', acc.network, 'peer-1');
    const personId = store.ensurePerson(peerId);

    const convIds: string[] = [];
    store.db.transaction(() => {
      for (let c = 0; c < 5; c++) {
        const native = `dm-multi-${c}`;
        store.ingest(acc, { t: 'conversation', conversation: { nativeId: native, shape: 'direct', name: `DM ${c}`, participants: ['peer-1'] } });
        convIds.push(hubId('cnv', acc.network, native));
        for (let i = 0; i < 200; i++) {
          // Interleave timestamps across all 5 conversations.
          const ts = NOW - 10_000_000 + (i * 5 + c) * 1000;
          store.ingest(acc, { t: 'message', message: { nativeId: `m-${c}-${i}`, conversation: native, author: 'peer-1', ts, body: `msg ${c}:${i}` }, live: false });
        }
      }
    })();

    const pos = store.journal.position();
    const { result: fullRes, queries: fullQueries } = capturePlans(store.db, () =>
      syncResponse(
        { store, usage, boot: 'test-boot' },
        {
          v: SYNC_VERSION,
          epoch: pos.epoch,
          since: pos.seq,
          timelines: [
            { key: `c:${convIds[0]}`, seq: -1, oldest: 0, newest: 0 },
            { key: `p:${personId}`, seq: -1, oldest: 0, newest: 0 },
          ],
        },
        NOW,
      ),
    );
    expect('sync' in fullRes).toBe(true);
    if (!('sync' in fullRes)) return;
    expect(fullRes.timelines).toHaveLength(2);
    const singleTl = fullRes.timelines[0]!;
    const personTl = fullRes.timelines[1]!;
    expect(singleTl.replace).toBe(true);
    expect(singleTl.hasMore).toBe(true);
    expect(singleTl.messages).toHaveLength(60);
    expect(personTl.replace).toBe(true);
    expect(personTl.hasMore).toBe(true);
    expect(personTl.messages).toHaveLength(60);
    // Ascending order within page, ending at the global newest timestamp across all 5 conversations.
    for (let i = 1; i < personTl.messages.length; i++) {
      expect(personTl.messages[i]!.ts).toBeGreaterThanOrEqual(personTl.messages[i - 1]!.ts);
    }
    expect(personTl.messages[personTl.messages.length - 1]!.ts).toBe(NOW - 10_000_000 + (199 * 5 + 4) * 1000);

    // All the delta work must be scoped to the requested conversations, even across a long gap.
    const changed = hubId('msg', acc.network, 'm-2-194');
    store.journal.record([
      ...Array.from({ length: 10_000 }, (_, i) => ({ kind: 'message', id: 'other-' + i, conv: 'elsewhere' })),
      ...Array.from({ length: 1000 }, (_, i) => ({ kind: 'movedOut', id: 'other-' + i, conv: 'other-' + i })),
      { kind: 'message', id: changed, conv: convIds[2] },
    ]);
    const cutoff = NOW - 10_000_000 + (195 * 5) * 1000;
    const target = hubId('msg', acc.network, 'm-2-100');
    store.journal.record([{ kind: 'message', id: target, conv: convIds[2] }]);
    const held = { seq: pos.seq, oldest: cutoff - 10_000, newest: cutoff, quoteIds: [target] };
    const { result: incRes, queries: incQueries } = capturePlans(store.db, () =>
      syncResponse(
        { store, usage, boot: 'test-boot' },
        {
          v: SYNC_VERSION,
          epoch: pos.epoch,
          timelines: [
            { ...held, key: `c:${convIds[0]}`, newer: false },
            { ...held, key: `c:${convIds[2]}`, newer: false },
            { ...held, key: `p:${personId}`, conversationIds: convIds },
          ],
        },
        NOW,
      ),
    );
    if (incRes.full) throw new Error(incRes.reason);
    expect(incRes.quoted.map((m) => m.id)).toEqual([target]);
    expect(incRes.timelines.map((tl) => tl.replace)).toEqual([false, false, false]);
    expect(incRes.timelines.map((tl) => tl.messages.filter((m) => m.ts <= cutoff).map((m) => m.id))).toEqual([[], [changed], [changed]]);
    expect(incRes.timelines[2]!.messages.filter((m) => m.ts > cutoff)).toHaveLength(24);
    // recordPlans keeps one copy of each SQL statement. Cover room changes, losses and quote checks.
    const changes = incQueries.filter((q) => /\bsync_change\b/.test(q.sql));
    expect(changes.some((q) => q.sql.includes("'movedOut'"))).toBe(true);
    expect(changes.some((q) => q.sql.includes('c.conv = rooms.value'))).toBe(true);
    expect(changes.some((q) => q.sql.includes('c.id = q.key'))).toBe(true);
    for (const q of changes) {
      const plan = q.plan.join('\n');
      if (q.sql.includes("'movedOut'") || q.sql.includes('c.id = q.key')) expect(plan).toMatch(/PRIMARY KEY \(kind=\? AND id=\?\)/);
      else expect(plan).toMatch(/sync_change_conv \(conv=\? AND seq>\?\)/);
    }

    const msgQueries = [...fullQueries, ...incQueries].filter((q) => /\bFROM\s+message\b/i.test(q.sql));
    expect(msgQueries.length).toBeGreaterThan(0);
    for (const q of msgQueries) {
      const joined = q.plan.join('\n');
      expect(joined).not.toMatch(/USE\s+TEMP\s+B-TREE/i);
      expect(joined).not.toMatch(/\bSCAN\s+message\b/i);
    }
  });

  test('Store.ingest() diffs unchanged and body-edited messages in O(1) without deleting attachments or reactions', () => {
    const { store } = makeStore('ingest-diff');
    const acc = store.createAccount({ network: 'discord', label: 'Diff Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', handle: 'u1', displayName: 'User 1' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u2', handle: 'u2', displayName: 'User 2' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-diff', shape: 'channel', name: 'diff' } });

    const baseFact = {
      nativeId: 'msg-rich-1',
      conversation: 'chan-diff',
      author: 'u1',
      ts: NOW - MIN,
      body: 'original body',
      attachments: [
        { nativeId: 'a1', kind: 'image' as const, url: 'https://example.invalid/1.png', name: '1.png', width: 100, height: 100 },
        { nativeId: 'a2', kind: 'file' as const, url: 'https://example.invalid/2.txt', name: '2.txt', size: 42 },
      ],
      reactions: [
        { key: '🔥', authors: ['u1'] },
        { key: '👍', authors: ['u2'] },
      ],
    };
    store.ingest(acc, { t: 'message', message: baseFact, live: true });
    store.flush();

    // 1. Re-ingest identical message (history replay): zero message writes, zero attachment/reaction deletes, zero dirty flush.
    const { sqls: sameQ } = captureSql(store.db, () => store.ingest(acc, { t: 'message', message: baseFact, live: false }));
    expect(sameQ.some((sql) => /INSERT\s+INTO\s+message\b/i.test(sql))).toBe(false);
    expect(sameQ.some((sql) => /DELETE\s+FROM\s+attachment\b/i.test(sql))).toBe(false);
    expect(sameQ.some((sql) => /DELETE\s+FROM\s+reaction\b/i.test(sql))).toBe(false);
    expect(store.flush().filter((e) => e.t === 'message')).toHaveLength(0);

    // 2. Re-ingest with body edit only: updates message row once, skips attachment & reaction deletes.
    const editedFact = { ...baseFact, body: 'edited body', editedTs: NOW };
    const { sqls: editQ } = captureSql(store.db, () => store.ingest(acc, { t: 'message', message: editedFact, live: true }));
    expect(editQ.filter((sql) => /INSERT\s+INTO\s+message\b/i.test(sql))).toHaveLength(1);
    expect(editQ.some((sql) => /DELETE\s+FROM\s+attachment\b/i.test(sql))).toBe(false);
    expect(editQ.some((sql) => /DELETE\s+FROM\s+reaction\b/i.test(sql))).toBe(false);

    const flushed = store.flush().filter((e): e is Extract<typeof e, { t: 'message' }> => e.t === 'message');
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.message.body).toBe('edited body');
    expect(flushed[0]!.message.attachments).toHaveLength(2);
    expect(flushed[0]!.message.reactions).toHaveLength(2);
  });

  test('Triage.isNovelGroup() stops at LIMIT 3 via message_conv_ts index over 500 triaged messages', async () => {
    const { store } = makeStore('novel-group');
    const acc = store.createAccount({ network: 'discord', label: 'Group Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'me', handle: 'me', displayName: 'Me', isSelf: true } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'author-1', handle: 'a1', displayName: 'Author 1' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'grp-500', shape: 'group', name: 'Small Group', participants: ['me', 'author-1'] } });

    const convId = hubId('cnv', acc.network, 'grp-500');
    const authorId = hubId('idn', acc.network, 'author-1');
    const insMsg = store.db.query(`INSERT INTO message (id, conversation_id, network, native_id, author_id, ts, kind, body) VALUES (?, ?, ?, ?, ?, ?, 'text', ?)`);
    const insTriage = store.db.query(`INSERT INTO triage (message_id, decision, score, reasons, decided_by, created_at, message_ts) VALUES (?, 'digest', 0.4, '[]', 'rules', ?, ?)`);
    store.db.transaction(() => {
      for (let i = 0; i < 500; i++) {
        const nid = `gm-${i}`;
        const mid = hubId('msg', acc.network, nid);
        const ts = NOW - 500_000 + i * 1000;
        insMsg.run(mid, convId, acc.network, nid, authorId, ts, `hi ${i}`);
        insTriage.run(mid, ts, ts);
      }
      store.ingest(acc, { t: 'message', message: { nativeId: 'gm-probe', conversation: 'grp-500', author: 'author-1', ts: NOW, body: 'probe' }, live: true });
    })();

    const triage = new Triage(store);
    const probeId = hubId('msg', acc.network, 'gm-probe');
    const finish = recordPlans(store.db);
    let dec;
    let queries: RecordedQuery[];
    try {
      dec = await triage.decide(probeId, NOW);
    } finally {
      queries = finish();
    }
    expect(dec).not.toBeNull();
    expect(dec!.facts?.novel).toBeUndefined();

    const novelQ = queries.find((q) => /FROM\s+triage\s+t\s+JOIN\s+message\s+m/i.test(q.sql) && /LIMIT\s+3/i.test(q.sql));
    expect(novelQ).toBeDefined();
    const joined = novelQ!.plan.join('\n');
    expect(joined).not.toMatch(/\bSCAN\s+message\b/i);
    expect(joined).toMatch(/message_conv_ts\b/);
  });

  test('createUsageTracker() matches linear recomputation bit-for-bit across 200 stays and 100 timestamps including out-of-order fallback', () => {
    const stays: Stay[] = [];
    for (let i = 0; i < 200; i++) {
      const start = NOW - 20 * DAY + i * 2 * H;
      // Mix short completed stays, long overlapping stays, and brief <3s glances.
      const durMs = i % 7 === 0 ? 6 * H : i % 5 === 0 ? 2_000 : 120_000;
      const active = i % 5 === 0 ? 2 : 30 + (i % 90);
      stays.push({
        id: `stay_${i}`,
        start,
        end: start + durMs,
        active,
        source: 'list',
        rank: i % 10,
        sent: i % 4 === 0 ? 1 : 0,
        key: `k_${i % 15}`,
        targets: [`cnv_${i % 15}`],
      });
    }

    // Independent reference linear implementation matching rankhistory.ts usageAt().
    const refUsageAt = (t: number) => {
      const out = new Map<string, { score: number; visitScore: number; at: number; lastVisit: number | null }>();
      for (const s of stays) {
        if (s.start >= t) break;
        const end = Math.min(s.end, t);
        const seconds = Math.min(s.active, (end - s.start) / 1000 + 60);
        const counted = s.active >= 3;
        const u = out.get(s.key) ?? { score: 0, visitScore: 0, at: end, lastVisit: null };
        const at = Math.max(u.at, end);
        out.set(s.key, {
          score: decayed(u.score, u.at, at) + decayed(seconds, end, at),
          visitScore: decayed(u.visitScore, u.at, at) + (counted ? decayed(1, end, at) : 0),
          at,
          lastVisit: counted ? Math.max(u.lastVisit ?? 0, s.start + 3000) : u.lastVisit,
        });
      }
      return out;
    };

    const tracker = createUsageTracker(stays);
    const spanStart = NOW - 21 * DAY;
    const spanEnd = NOW + DAY;
    const timestamps = Array.from({ length: 100 }, (_, i) => Math.round(spanStart + ((spanEnd - spanStart) * i) / 99));

    for (const t of timestamps) {
      const got = tracker(t);
      const want = refUsageAt(t);
      expect(got.size).toBe(want.size);
      for (const [k, w] of want) {
        const g = got.get(k);
        expect(g).toBeDefined();
        expect(g!.score).toBe(w.score);
        expect(g!.visitScore).toBe(w.visitScore);
        expect(g!.at).toBe(w.at);
        expect(g!.lastVisit).toBe(w.lastVisit);
      }
    }

    // Out-of-order timestamp fallback returns the exact reference snapshot.
    const rewindT = timestamps[25]!;
    const gotRewind = tracker(rewindT);
    const wantRewind = refUsageAt(rewindT);
    expect(gotRewind.size).toBe(wantRewind.size);
    for (const [k, w] of wantRewind) {
      expect(gotRewind.get(k)).toEqual(w);
    }
  });

  test('partial indexes cover feed post activity, unscored triage check, open add_request, and requested person_link', () => {
    const { store } = makeStore('partial-indexes');
    const acc = store.createAccount({ network: 'x', label: 'X Feed', color: '#000000', adapter: 'x' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'poster-1', handle: 'poster1', displayName: 'Poster' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'feed-1', shape: 'channel', variant: 'feed', name: 'Feed' } });
    store.ingest(acc, {
      t: 'message',
      message: {
        nativeId: 'post-item-1',
        conversation: 'feed-1',
        author: 'poster-1',
        ts: NOW - MIN,
        body: 'hello post',
        extra: { feed: { post: { id: 'p-12345' } } } as any,
      },
      live: false,
    });

    // 1. message_feed_post via Store.postActivity()
    const { result: actPage, queries: postQ } = capturePlans(store.db, () => store.postActivity('x', 'p-12345', 10));
    expect(actPage.messages).toHaveLength(1);
    const feedPlan = postQ.find((q) => /feed\.post\.id/.test(q.sql))!.plan.join('\n');
    expect(feedPlan).toMatch(/message_feed_post\b/);
    expect(feedPlan).not.toMatch(/\bSCAN\s+message\b/i);

    // 2. triage_tier_score covers unscored triage short-circuit in O(log N)
    const planUnscored = (
      store.db
        .query(`EXPLAIN QUERY PLAN SELECT 1 FROM triage WHERE decision = ? AND score IS NULL AND (message_ts IS NULL OR message_ts >= ?) LIMIT 1`)
        .all('push', NOW - 7 * DAY) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join('\n');
    expect(planUnscored).toMatch(/triage_tier_score\b/);
    expect(planUnscored).not.toMatch(/\bSCAN\s+triage\b/i);

    // 3. add_request_open
    const planAddOpen = (store.db.query(`EXPLAIN QUERY PLAN SELECT from_id FROM add_request WHERE from_id IS NOT NULL AND resolved_at IS NULL`).all() as { detail: string }[])
      .map((r) => r.detail)
      .join('\n');
    expect(planAddOpen).toMatch(/add_request_open\b/);
    expect(planAddOpen).not.toMatch(/\bSCAN\s+add_request\b/i);

    // 4. person_link_requested
    const planLinkReq = (store.db.query(`EXPLAIN QUERY PLAN SELECT account_id, identity_id FROM person_link WHERE relationship = 'requested'`).all() as { detail: string }[])
      .map((r) => r.detail)
      .join('\n');
    expect(planLinkReq).toMatch(/person_link_requested\b/);
    expect(planLinkReq).not.toMatch(/\bSCAN\s+person_link\b/i);
  });

  test('BootstrapThread coalesces concurrent runs, serves warm prefix cache hits, and invalidates on writes', async () => {
    const dir = makeDir('bootstrap-cache');
    const path = join(dir, 'hub.sqlite');
    const store = new Store(path, () => null);
    stores.push(store);

    const acc = store.createAccount({ network: 'discord', label: 'Boot Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-boot-1', shape: 'channel', name: 'boot-1' } });
    store.flush();

    const bt = new BootstrapThread({ store, file: path });
    expect(bt.usingWorker).toBe(true);
    try {
      // 1. 5 concurrent identical requests coalesce into a single worker execution.
      const batch = await Promise.all(Array.from({ length: 5 }, () => bt.run({ edgesInConversations: false })));
      expect(bt.ran).toHaveLength(1);
      for (const r of batch) expect(r.prefix).toBe(batch[0]!.prefix);

      // 2. Subsequent warm request hits the in-memory prefix cache with zero worker runs.
      const warm = await bt.run({ edgesInConversations: false });
      expect(bt.ran).toHaveLength(1);
      expect(warm.prefix).toBe(batch[0]!.prefix);

      // 3. Any DB write bumps total_changes/journal and invalidates the cache immediately.
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-boot-2', shape: 'channel', name: 'boot-2' } });
      store.flush();
      const fresh = await bt.run({ edgesInConversations: false });
      expect(bt.ran).toHaveLength(2);
      expect(fresh.prefix).not.toBe(batch[0]!.prefix);
      expect(fresh.boot.conversations.some((c) => c.name === 'boot-2')).toBe(true);
    } finally {
      bt.stop();
    }
  });

  test('personPage and mailElsewhere seek identity_person (never full network=email scans) and avoid multi-key temp B-tree sorts', async () => {
    const { store } = makeStore('person-mail-page');
    const fake = new FakeMailBackend();
    const accId = 'acc_mailFast01';
    fake.addAccount(accId, { email: 'me@example.com', name: 'Robin Vale' });
    // Seed a direct email exchange with Alice and a multi-person thread (elsewhere) with Alice + Bob.
    for (let i = 0; i < 6; i++) {
      fake.put(accId, {
        mailboxId: 'Sent',
        messageId: `<sent-alice-${i}@example.com>`,
        from: [{ name: 'Robin Vale', email: 'me@example.com' }],
        to: [{ name: 'Alice Chen', email: 'alice@example.org' }],
        subject: `Topic ${i}`,
        receivedAt: NOW - (10 - i) * DAY,
        flags: { seen: true },
      });
      fake.put(accId, {
        mailboxId: 'INBOX',
        messageId: `<got-alice-${i}@example.org>`,
        inReplyTo: `<sent-alice-${i}@example.com>`,
        from: [{ name: 'Alice Chen', email: 'alice@example.org' }],
        to: [{ name: 'Robin Vale', email: 'me@example.com' }],
        subject: `Re: Topic ${i}`,
        receivedAt: NOW - (10 - i) * DAY + H,
        flags: { seen: true },
      });
    }
    fake.put(accId, {
      mailboxId: 'INBOX',
      messageId: '<group-mail-1@example.org>',
      from: [{ name: 'Alice Chen', email: 'alice@example.org' }],
      to: [
        { name: 'Robin Vale', email: 'me@example.com' },
        { name: 'Bob Patel', email: 'bob@example.org' },
      ],
      subject: 'Group note',
      receivedAt: NOW - H,
      flags: { seen: false },
    });

    const hub = new MailHub({ db: store.db, backend: fake, log: () => {}, now: () => NOW });
    hubs.push(hub);
    const people = mailPeople(hub)!;
    const places = mailPlaces(hub)!;
    people.connect(store);
    hub.start();
    await hub.sync(accId)!.whenSynced();
    people.settle();

    // Add 1,000 unrelated email identities plus a chat-only person with no email identities.
    const insIdent = store.db.query(`INSERT INTO identity (id, network, native_id, handle, display_name, updated_at) VALUES (?, 'email', ?, ?, ?, ?)`);
    store.db.transaction(() => {
      for (let i = 0; i < 1000; i++) insIdent.run(`idn_noise_${i}`, `noise${i}@example.net`, `noise${i}@example.net`, `Noise ${i}`, NOW);
    })();
    const chatAcc = store.createAccount({ network: 'discord', label: 'Chat Discord', color: '#5865f2', adapter: 'discord' });
    store.ingest(chatAcc, { t: 'identity', identity: { nativeId: 'chatonly-1', handle: 'chatonly', displayName: 'Chat Only' } });
    const chatOnlyPerson = store.ensurePerson(hubId('idn', 'discord', 'chatonly-1'));
    const alicePerson = (store.db.query(`SELECT person_id FROM identity WHERE network = 'email' AND native_id = 'alice@example.org'`).get() as { person_id: string }).person_id;

    // 1. Chat-only person with no email identities: mailElsewhere short-circuits without touching mail_party/mail_message.
    const { result: emptyEls, queries: chatOnlyQ } = capturePlans(store.db, () => mailElsewhere(hub, places, store, chatOnlyPerson, 0, NOW + DAY, NOW));
    expect(emptyEls).toEqual([]);
    expect(chatOnlyQ.some((q) => /\bmail_party\b|\bmail_message\b/i.test(q.sql))).toBe(false);
    expect(chatOnlyQ.some((q) => q.plan.some((line) => /USING\s+(?:COVERING\s+)?INDEX\s+identity_person\b/i.test(line)))).toBe(true);

    // 2. personPage for Alice: calls placed() once, uses identity_person (never network='email' scan), and avoids full ORDER BY temp B-trees on mail_message.
    let placedCalls = 0;
    const origPlaced = places.placed.bind(places);
    places.placed = ((among: Parameters<typeof places.placed>[0]) => {
      placedCalls++;
      return origPlaced(among);
    }) as typeof places.placed;
    const { result: page, queries: pageQ } = capturePlans(store.db, () => personPage(hub, places, store, alicePerson, null, 6, NOW));
    expect(placedCalls).toBe(1);
    expect(page.messages).toHaveLength(6);
    expect(page.hasMore).toBe(true);
    expect(page.elsewhere?.length).toBe(1);

    for (const q of pageQ) {
      const joined = q.plan.join('\n');
      // Never scan all network='email' identities when looking up one person.
      expect(joined).not.toMatch(/sqlite_autoindex_identity_2\s*\(network=\?\)/i);
      // Never build a full-history temp B-tree ORDER BY on mail_message (only LAST TERM OF ORDER BY for ts ties is allowed).
      if (/\bFROM\s+mail_message\b/i.test(q.sql)) {
        expect(joined).not.toMatch(/USE TEMP B-TREE FOR ORDER BY\b/i);
      }
    }
    people.stop();
  });
});
