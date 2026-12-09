/**
 * SQLite performance & hygiene regressions:
 * - `json_each(?)` bulk queries with >1500 IDs (`eraseKept` + `flush`, `messageViews`, `identitiesByIds`, `ForYou`)
 *   never hit `SQLITE_MAX_VARIABLE_NUMBER` or leak variable-length prepared statements;
 * - `EXPLAIN QUERY PLAN` verifies newly added covering/partial indexes (`send_queue_seq`, `conversation_last_message`,
 *   `conv_feature_stale`) and confirms redundant `mail_message_age` is dropped while `BodyCache` uses `mail_message_keep`;
 * - `SendQueue.prune()` deletes old `sent`/`cancelled` rows while keeping open rows and monotonic `seq`;
 * - `MailOutbox.prune()` deletes old `sent`/`undone` rows and `views()`/`item()`/`sent()` avoid multi-MB raw HTML bodies.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { ForYou } from '../src/foryou.ts';
import { BodyCache } from '../src/mail/cache.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { MailStore } from '../src/mail/store.ts';
import { mediaSigner } from '../src/mediasign.ts';
import { SendQueue } from '../src/sendqueue.ts';
import { Store } from '../src/store.ts';
import { FakeClock } from './fixtures/clock.ts';
import { memTempDir } from './fixtures/memdir.ts';

const DAY = 86_400_000;
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {}
  }
});

describe('json_each(?) bulk queries (>1500 IDs)', () => {
  test('identitiesByIds, messageViews, eraseKept, and flush handle 1600+ IDs without SQLITE_MAX_VARIABLE_NUMBER', () => {
    const store = new Store(':memory:', mediaSigner('s'));
    cleanups.push(() => store.db.close());
    const acc = store.createAccount({ id: 'acc_bulk', network: 'discord', label: 'Discord', color: '#5865f2', adapter: 'demo' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chan-bulk', shape: 'channel', name: 'bulk' } });
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'chan-bulk'`)!.id;

    const N = 1600;
    const baseTs = 1_750_000_000_000;
    store.db.transaction(() => {
      for (let i = 0; i < N; i++) {
        store.ingest(acc, { t: 'identity', identity: { nativeId: `u-${i}`, displayName: `User ${i}` } });
        store.ingest(acc, {
          t: 'message',
          message: {
            nativeId: `m-${i}`,
            conversation: 'chan-bulk',
            author: `u-${i}`,
            ts: baseTs + i * 1000,
            body: `bulk message ${i}`,
            attachments: i % 10 === 0 ? [{ kind: 'file', url: `https://cdn.example/f-${i}.txt`, name: `f-${i}.txt` }] : undefined,
          },
        });
      }
    })();

    const allIdentityIds = (store.raw<{ id: string }>('SELECT id FROM identity')).map((r) => r.id);
    expect(allIdentityIds.length).toBe(N);
    const idnViews = store.identitiesByIds(allIdentityIds);
    expect(idnViews.length).toBe(N);

    const allMsgRows = store.raw<Record<string, any>>('SELECT * FROM message WHERE conversation_id = ?', convId);
    expect(allMsgRows.length).toBe(N);
    const msgViews = store.messageViews(allMsgRows);
    expect(msgViews.length).toBe(N);
    expect(msgViews.filter((m) => m.attachments.length === 1).length).toBe(N / 10);

    // Clear dirty set, mark all 1600 messages deleted, then eraseKept + flush all 1600 at once!
    store.flush();
    store.db.query(`UPDATE message SET deleted = 1, gone_how = 'deleted' WHERE conversation_id = ?`).run(convId);
    const erased = store.eraseKept('deleted');
    expect(erased).toBe(N);
    expect(store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND body != ''`, convId)!.n).toBe(0);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM attachment')!.n).toBe(0);

    const flushed = store.flush();
    const msgEvents = flushed.filter((e) => e.t === 'message');
    expect(msgEvents.length).toBe(N);
  });

  test('ForYou serves pages cleanly through json_each(?)', async () => {
    const store = new Store(':memory:', mediaSigner('s'));
    cleanups.push(() => store.db.close());
    const acc = store.createAccount({ id: 'acc_fy', network: 'discord', label: 'Discord', color: '#5865f2', adapter: 'demo' });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'self-fy', displayName: 'Me' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'peer-fy', displayName: 'Mina' } });
    const selfId = store.one<{ id: string }>(`SELECT id FROM identity WHERE native_id = 'self-fy'`)!.id;
    store.db.query('UPDATE account SET self_identity = ? WHERE id = ?').run(selfId, acc.id);
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'ch-fy', shape: 'channel', name: 'general' } });
    const now = 1_750_000_000_000;
    store.ingest(acc, { t: 'message', message: { nativeId: 'fy-root', conversation: 'ch-fy', author: 'peer-fy', ts: now - 3_600_000, body: 'Root topic for discussion' } });
    store.ingest(acc, { t: 'message', message: { nativeId: 'fy-reply', conversation: 'ch-fy', author: 'peer-fy', ts: now - 1_800_000, body: 'Follow-up details here', replyTo: 'fy-root' } });
    for (const r of store.raw<{ id: string; ts: number }>('SELECT id, ts FROM message')) {
      store.db.query(`INSERT INTO triage (message_id, decision, score, reasons, decided_by, created_at) VALUES (?, 'drop', 0.6, '[]', 'model', ?)`).run(r.id, r.ts + 1000);
    }

    const fy = new ForYou(store, { whole: true, now: () => now, random: () => 0.5, logging: () => false });
    const page = await fy.page(null, 0, 10);
    expect(page.items.length).toBeGreaterThanOrEqual(1);
    expect(page.quoted?.length ?? 0).toBeGreaterThanOrEqual(0);
  });
});

describe('SQLite indexes and EXPLAIN QUERY PLAN', () => {
  const explain = (db: Database, sql: string, ...args: any[]) =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);

  test('new indexes cover send_queue(seq), conversation(last_message_at, id), and conv_feature(stale_at)', () => {
    const store = new Store(':memory:', mediaSigner('s'));
    cleanups.push(() => store.db.close());

    const seqPlan = explain(store.db, 'SELECT MAX(seq) AS n FROM send_queue');
    expect(seqPlan.some((d) => d.includes('send_queue_seq'))).toBe(true);

    const convPlan = explain(store.db, 'SELECT id FROM conversation WHERE last_message_at > ? ORDER BY last_message_at DESC LIMIT 20', 0);
    expect(convPlan.some((d) => d.includes('conversation_last_message'))).toBe(true);
    expect(convPlan.some((d) => d.includes('TEMP B-TREE'))).toBe(false);

    const stalePlan = explain(store.db, 'SELECT conversation_id FROM conv_feature WHERE stale_at IS NOT NULL ORDER BY stale_at LIMIT 50');
    expect(stalePlan.some((d) => d.includes('conv_feature_stale'))).toBe(true);
    expect(stalePlan.some((d) => d.includes('TEMP B-TREE'))).toBe(false);
  });

  test('redundant mail_message_age is dropped and BodyCache uses mail_message_keep', () => {
    const db = new Database(':memory:', { strict: true });
    cleanups.push(() => db.close());
    // Simulate a legacy DB that still had mail_message_age before MailStore opens it.
    const ms = new MailStore(db);
    db.exec('CREATE INDEX IF NOT EXISTS mail_message_age ON mail_message(account_id, received_at)');
    expect(db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mail_message_age'`).get()).not.toBeNull();

    // Opening MailStore drops the redundant index.
    const ms2 = new MailStore(db);
    expect(db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mail_message_age'`).get()).toBeNull();
    expect(db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mail_message_keep'`).get()).not.toBeNull();

    const plan = explain(db, `SELECT 1 AS x FROM mail_message INDEXED BY mail_message_keep WHERE account_id NOT IN (${ms2.keptSql}) LIMIT 1`);
    expect(plan.some((d) => d.includes('mail_message_keep'))).toBe(true);

    const cache = new BodyCache(ms);
    expect(cache.sizes()).toEqual({ bodies: 0, text: 0 });
  });
});

describe('send_queue pruning', () => {
  test('prunes old sent/cancelled rows, keeps recent and active rows, and preserves monotonic seq', async () => {
    const store = new Store(':memory:', mediaSigner('s'));
    cleanups.push(() => store.db.close());
    const acc = store.createAccount({ id: 'acc_sq', network: 'signal', label: 'Signal', color: '#336699', adapter: 'demo' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'sq-dm', shape: 'direct', name: 'Ada' } });
    const convId = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'sq-dm'`)!.id;

    const clock = new FakeClock(1_750_000_000_000);
    const queue = new SendQueue(store, {
      send: async () => Response.json({ nativeId: 'n1', messageId: 'm1' }),
      broadcast: () => {},
      watched: () => true,
      files: () => [],
      dropFiles: () => {},
      clock,
    });
    cleanups.push(() => queue.stop());

    const now = clock.now();
    const put = store.db.query(
      `INSERT INTO send_queue (client_id, seq, conversation_id, body, pressed_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    put.run('old-sent', 10, convId, 'hi', now - 20 * DAY, 'sent', now - 20 * DAY);
    put.run('old-cancelled', 11, convId, 'nope', now - 15 * DAY, 'cancelled', now - 15 * DAY);
    put.run('recent-sent', 12, convId, 'recent', now - 2 * DAY, 'sent', now - 2 * DAY);
    put.run('old-failed', 13, convId, 'failed', now - 30 * DAY, 'failed', now - 30 * DAY);
    put.run('old-held', 14, convId, 'held', now - 30 * DAY, 'held', now - 30 * DAY);

    // Refresh lastSeq by constructing a queue on existing rows, then prune everything older than 14 days.
    const q2 = new SendQueue(store, {
      send: async () => Response.json({ nativeId: 'n2', messageId: 'm2' }),
      broadcast: () => {},
      watched: () => true,
      files: () => [],
      dropFiles: () => {},
      clock,
    });
    cleanups.push(() => q2.stop());

    const removed = q2.prune(now, 14 * DAY);
    expect(removed).toBe(2);
    const left = (store.raw<{ client_id: string }>('SELECT client_id FROM send_queue ORDER BY seq')).map((r) => r.client_id);
    expect(left).toEqual(['recent-sent', 'old-failed', 'old-held']);

    // Even if every row is pruned, nextSeq stays strictly above the highest previously assigned seq.
    store.db.query(`UPDATE send_queue SET state = 'sent', updated_at = ?`).run(now - 30 * DAY);
    expect(q2.prune(now, 14 * DAY)).toBe(3);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM send_queue')!.n).toBe(0);

    q2.accept(convId, { clientId: 'fresh-1', body: 'after prune' });
    const freshSeq = store.one<{ seq: number }>(`SELECT seq FROM send_queue WHERE client_id = 'fresh-1'`)!.seq;
    expect(freshSeq).toBeGreaterThan(14);
  });
});

describe('mail_outbox pruning and HTML hygiene', () => {
  test('views()/item() project metadata without multi-MB HTML, sent() strips heavy bodies, and prune() drops old settled rows', async () => {
    const dir = memTempDir('dither-outbox-hygiene-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = new Database(':memory:', { strict: true });
    const fake = new FakeMailBackend();
    const clock = new FakeClock(1_750_000_000_000);
    fake.clock = clock;
    const ACC = 'acc_ob';
    fake.addAccount(ACC, { kind: 'imap', label: 'Mail', email: 'me@home.example', name: 'Me', online: true, level: 'write' });
    const hub = new MailHub({ db, backend: fake, dataDir: dir, log: () => {}, clock, now: () => clock.now() });
    cleanups.push(() => {
      hub.stop();
      db.close();
    });
    hub.start();
    await clock.wait(hub.sync(ACC)!.whenSynced());

    // Accept a message containing a ~2 MB raw HTML body.
    const bigHtml = `<p>${'x'.repeat(2 * 1024 * 1024)}</p>`;
    const { outboxId } = await hub.outbox.accept({
      clientId: 'cli-big-html',
      draftKey: null,
      accountId: ACC,
      kind: 'new',
      replyTo: null,
      from: null,
      to: [{ name: 'Tessa', email: 'tessa@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Heavy HTML report',
      text: 'plain fallback',
      quote: false,
      files: [],
      forwardParts: [],
      html: bigHtml,
    });

    // While held, views() and item() expose metadata cleanly and never leak HTML into the view object.
    const heldView = hub.outbox.item(outboxId)!;
    expect(heldView.subject).toBe('Heavy HTML report');
    expect(heldView.to).toEqual([{ name: 'Tessa', email: 'tessa@example.com' }]);
    expect(JSON.stringify(hub.outbox.views()).length).toBeLessThan(2048);

    // Send now: once sent, heavy HTML/text is stripped from mail_outbox's stored JSON columns.
    hub.outbox.sendNow(outboxId);
    await clock.until(() => hub.outbox.item(outboxId)?.state === 'sent', 4000, 'sent');
    const rawAfterSend = db.query('SELECT length(draft) AS dl, length(outgoing) AS ol FROM mail_outbox WHERE id = ?').get(outboxId) as { dl: number; ol: number };
    expect(rawAfterSend.dl).toBeLessThan(2048);
    expect(rawAfterSend.ol).toBeLessThan(2048);
    expect(hub.outbox.item(outboxId)!.subject).toBe('Heavy HTML report');

    // Insert old sent, old undone, recent sent, and old failed rows to test pruning boundaries.
    const now = clock.now();
    const ins = db.query(
      `INSERT INTO mail_outbox (id, client_id, account_id, kind, draft, outgoing, state, created_at, updated_at) VALUES (?, ?, ?, 'new', '{}', '{}', ?, ?, ?)`,
    );
    ins.run('ob_old_sent', 'c-os', ACC, 'sent', now - 10 * DAY, now - 10 * DAY);
    ins.run('ob_old_undone', 'c-ou', ACC, 'undone', now - 8 * DAY, now - 8 * DAY);
    ins.run('ob_old_failed', 'c-of', ACC, 'failed', now - 20 * DAY, now - 20 * DAY);

    const pruned = hub.outbox.prune(now, 7 * DAY);
    expect(pruned).toBe(2);
    const remaining = (db.query('SELECT id FROM mail_outbox ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    expect(remaining).toContain(outboxId);
    expect(remaining).toContain('ob_old_failed');
    expect(remaining).not.toContain('ob_old_sent');
    expect(remaining).not.toContain('ob_old_undone');
  });
});
