/**
 * Phase 1 foundation tests: email in shared attention time and closeness bonds, mail/notice shapes in timecost,
 * thread-level known participants in mailRankFeatures, and Sent-first priority in mail/keep.ts nextRecipients.
 */
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { attentionTime, attentionTimeIncremental } from '../src/attention-time.ts';
import { closeness, closenessIncremental } from '../src/closeness.ts';
import { buildGraphPriors } from '../src/graph-priors.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { keepOf } from '../src/mail/keep.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailAttention } from '../src/mail/attention.ts';
import { mailRankFeatures } from '../src/rank.ts';
import { freshState, scoreConversation } from '../src/attention.ts';
import { Store } from '../src/store.ts';
import { fitTimeCost, loadVisitObs, predictTimeCost } from '../src/timecost.ts';

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const ME = { email: 'me@example.com', name: 'Me' };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

async function makeHub(seed: (f: FakeMailBackend) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'dither-p1-'));
  const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  const fake = new FakeMailBackend();
  fake.addAccount('acc_mail1', { email: ME.email, name: ME.name, opts: { ids: 'imap' } });
  seed(fake);
  const mail = new MailHub({ db: store.db, backend: fake, log: () => {}, keepAll: true });
  const people = mailPeople(mail)!;
  people.connect(store);
  mail.start();
  await mail.sync('acc_mail1')!.whenSynced();
  people.settle();
  cleanup.push(() => {
    people.stop();
    mail.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, mail, fake, people };
}

describe('Phase 1: mail graph, thread people, timecost, and Sent backfill priority', () => {
  test('attentionTime and closeness fold non-bulk email correspondence and ignore bulk', async () => {
    const { store } = await makeHub((fake) => {
      fake.put('acc_mail1', {
        mailboxId: 'Sent',
        messageId: '<s1@example.com>',
        subject: 'Project kickoff',
        from: [ME],
        to: [{ email: 'alice@example.com', name: 'Alice' }],
        receivedAt: NOW - 3_600_000,
        text: 'Hi Alice',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<r1@example.com>',
        inReplyTo: '<s1@example.com>',
        subject: 'Re: Project kickoff',
        from: [{ email: 'alice@example.com', name: 'Alice' }],
        to: [ME],
        receivedAt: NOW - 1_800_000,
        text: 'Sounds good',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<g1@example.com>',
        subject: 'Design review',
        from: [{ email: 'alice@example.com', name: 'Alice' }],
        to: [ME, { email: 'bob@example.com', name: 'Bob' }],
        receivedAt: NOW - 1_200_000,
        text: 'Thoughts?',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<g2@example.com>',
        inReplyTo: '<g1@example.com>',
        subject: 'Re: Design review',
        from: [{ email: 'bob@example.com', name: 'Bob' }],
        to: [ME, { email: 'alice@example.com', name: 'Alice' }],
        receivedAt: NOW - 600_000,
        text: 'Looks solid',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<b1@example.com>',
        subject: 'Weekly deals',
        from: [{ email: 'noreply@shop.example', name: 'Shop' }],
        to: [ME],
        receivedAt: NOW - 300_000,
        text: 'Sale',
        bulk: { listId: null, unsubscribe: 'https://shop.example/unsub', precedence: null, autoSubmitted: null },
      });
    });

    const aliceId = hubId('idn', 'email', 'alice@example.com');
    const bobId = hubId('idn', 'email', 'bob@example.com');
    const shopId = hubId('idn', 'email', 'noreply@shop.example');

    const run = attentionTime(store.db, new Date(NOW));
    const inc = attentionTimeIncremental(store.db, new Date(NOW)).run;
    expect(inc.pairs).toEqual(run.pairs);
    expect(run.places['dm:email']).toBeDefined();
    expect(run.places['group:email']).toBeDefined();

    // Direct email with Alice produces reciprocal attention with 'me'
    const priors = buildGraphPriors(run);
    expect(priors.meMin.get(aliceId) ?? 0).toBeGreaterThan(0);
    // Alice & Bob co-participated in Design review thread -> peer edge in GraphPriors
    expect(priors.peerMin.get(aliceId) ?? 0).toBeGreaterThan(0);
    expect(priors.peerMin.get(bobId) ?? 0).toBeGreaterThan(0);
    // Bulk sender is excluded
    expect(priors.meMin.get(shopId)).toBeUndefined();

    // Closeness full and incremental both include Alice & Bob and match
    const cl = closeness(store.db);
    const clInc = closenessIncremental(store.db).run;
    expect(clInc.byIdentity).toEqual(cl.byIdentity);
    expect(cl.byIdentity[aliceId]?.length).toBeGreaterThan(0);
    expect(cl.byIdentity[shopId]).toBeUndefined();
    const pairKey = aliceId < bobId ? `${aliceId} ${bobId}` : `${bobId} ${aliceId}`;
    expect(cl.ties[pairKey]?.length).toBeGreaterThan(0);
  });

  test('mailSide includes thread-level known participants even when the latest replier is unknown', async () => {
    const { store, mail } = await makeHub((fake) => {
      fake.put('acc_mail1', {
        mailboxId: 'Sent',
        messageId: '<sent-known@example.com>',
        subject: 'Coffee',
        from: [ME],
        to: [{ email: 'prof@example.com', name: 'Prof' }],
        receivedAt: NOW - 86_400_000,
        text: 'See you',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<grp-start@example.com>',
        subject: 'Final project',
        from: [{ email: 'prof@example.com', name: 'Prof' }],
        to: [ME, { email: 'classmate@example.com', name: 'Classmate' }],
        receivedAt: NOW - 7_200_000,
        text: 'Instructions',
      });
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<grp-reply@example.com>',
        inReplyTo: '<grp-start@example.com>',
        subject: 'Re: Final project',
        from: [{ email: 'classmate@example.com', name: 'Classmate' }],
        to: [{ email: 'prof@example.com', name: 'Prof' }],
        cc: [ME],
        receivedAt: NOW - 600_000,
        text: 'Quick question',
      });
    });

    const att = mailAttention(mail)!;
    att.connect(store, { sources: [] } as any, () => NOW);
    const thread = store.db.query(`SELECT * FROM mail_thread WHERE subject LIKE '%Final project%'`).get() as any;
    expect(thread).toBeTruthy();

    const side = att.mailSide(thread);
    // Latest sender is classmate (no person), but thread participants include Prof's personId!
    expect(side.person).toBeNull();
    expect(side.persons?.some((p) => p.startsWith('per_'))).toBe(true);

    const x = {
      now: NOW,
      shape: 'group' as const,
      members: 3,
      lastMessageAt: NOW - 600_000,
      state: freshState(),
      author: null,
      authorName: null,
      unread: 1,
      mentions: 0,
      pinged: null,
      muted: null,
      usage: null,
    };
    const sc = scoreConversation(x);
    const feats = mailRankFeatures(x, sc, { addressed: 'cc', unknown: false, flagged: false, account: 'imap', known: true, bond: 0, threadBond: 0.7 });
    expect(feats.bond).toBeCloseTo(0.7, 5);
    expect(feats.mailBond).toBeGreaterThan(0);
    expect(feats.mailKnown).toBe(1);
  });

  test('timecost supports mail and notice shapes and loadVisitObs reads mail/notice visits', () => {
    const model = fitTimeCost([], null, { now: NOW });
    const mailEst = predictTimeCost(model, { conversationId: 'mth_1', shape: 'mail', pOpen: 1, pReply: 0.3 });
    const noticeEst = predictTimeCost(model, { conversationId: 'ntg_1', shape: 'notice', pOpen: 1, pReply: 0.1 });
    expect(mailEst.readMin).toBeGreaterThan(noticeEst.readMin);
    expect(mailEst.replyMin).toBeGreaterThan(mailEst.readMin);

    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, self_identity TEXT);
      CREATE TABLE person (id TEXT PRIMARY KEY, is_self INTEGER);
      CREATE TABLE identity (id TEXT PRIMARY KEY, network TEXT, native_id TEXT, person_id TEXT);
      CREATE TABLE conversation (id TEXT PRIMARY KEY, shape TEXT);
      CREATE TABLE participant (conversation_id TEXT, identity_id TEXT);
      CREATE TABLE visit (id TEXT PRIMARY KEY, view TEXT, conversation_id TEXT, person_id TEXT, active REAL, sent INTEGER, start_at INTEGER, device_label TEXT, owed_shown INTEGER);
    `);
    db.query(`INSERT INTO visit VALUES ('v1', 'mail', 'mth_abc', NULL, 45, 1, ?, 'desktop', 0)`).run(NOW - 60_000);
    db.query(`INSERT INTO visit VALUES ('v2', 'notices', 'ntg_gh', NULL, 12, 0, ?, 'phone', 0)`).run(NOW - 30_000);
    const obs = loadVisitObs(db);
    expect(obs).toHaveLength(2);
    expect(obs[0].shape).toBe('mail');
    expect(obs[0].replied).toBe(true);
    expect(obs[1].shape).toBe('notice');
    expect(obs[1].phone).toBe(true);
    db.close();
  });

  test('mail/keep.ts nextRecipients prioritizes Sent (self) messages ahead of incoming mail', async () => {
    const { store, mail } = await makeHub((fake) => {
      fake.put('acc_mail1', {
        mailboxId: 'INBOX',
        messageId: '<in1@example.com>',
        subject: 'Hello',
        from: [{ email: 'friend@example.com', name: 'Friend' }],
        to: [ME],
        receivedAt: NOW - 1_000,
        text: 'Hi',
      });
      fake.put('acc_mail1', {
        mailboxId: 'Sent',
        messageId: '<sent1@example.com>',
        subject: 'Outbound',
        from: [ME],
        to: [{ email: 'colleague@example.com', name: 'Colleague' }],
        receivedAt: NOW - 500_000,
        text: 'Note',
      });
    });

    // Simulate Gmail web rows cached before To/Cc were saved
    store.db.exec(`UPDATE mail_message SET to_json = '[]', cc_json = '[]'`);
    for (const r of store.db.query('SELECT id FROM mail_message').all() as { id: string }[]) {
      store.db.query(`INSERT OR IGNORE INTO mail_body (message_id, text, bytes, fetched_at, used_at, keep) VALUES (?, 'body', 4, ?, ?, 1)`).run(r.id, NOW, NOW);
    }
    const order = keepOf(mail)!.nextRecipients('acc_mail1', 10);
    expect(order.length).toBe(2);
    const first = store.db.query('SELECT addressed FROM mail_message WHERE id = ?').get(order[0]) as { addressed: string };
    expect(first.addressed).toBe('self');
  });
});
