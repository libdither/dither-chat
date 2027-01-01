/**
 * Phase 4 tests: unified hindsight & two-way feedback loop across chat, mail (`mth_*`/`mml_*`), and notices (`ntg_*`/`ntc_*`).
 * Verifies two-way marks, `LoudLearner.answer()` on mail & notices, cross-network person transfer, newsletter sender learning
 * across thread IDs, archive-without-reading, notice dismissals, and the anti-Goodhart passive reading cap (<= 1.0x).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId, mailId } from '@dither-chat/protocol/ids';
import { Attention } from '../src/attention.ts';
import { Hindsight } from '../src/hindsight.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { mailAttention } from '../src/mail/attention.ts';
import { mailClassifier } from '../src/mail/classify.ts';
import { FakeMailBackend, type FakeInput } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailTriage } from '../src/mail/triage.ts';
import { FakeNoticeSource } from '../src/notices/fake.ts';
import { groupId, noticeId, Notices } from '../src/notices/index.ts';
import { preferences } from '../src/preferences.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { TriageVotes } from '../src/votes.ts';
import { FakeClock } from './fixtures/clock.ts';

const ACC = 'acc_hindsightMail';
const GH = 'acc_hindsightGh';
const ME = { name: 'Me', email: 'me@example.com' };
const SAM = { name: 'Sam Rivera', email: 'sam@rivera.example' };
const NEWS = { name: 'Systems Weekly', email: 'digest@systems-weekly.example' };
const PROMO = { name: 'Promo Shop', email: 'deals@promo-shop.example' };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 12, 15, 0);

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

async function setup(seed: (put: (i: FakeInput) => void) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dither-hindsight-unify-'));
  const chat = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  chat.db.exec('PRAGMA synchronous = OFF');
  let sg: AccountRow = chat.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
  chat.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  sg = chat.accounts().find((a) => a.id === sg.id)!;
  chat.ingest(sg, { t: 'identity', identity: { nativeId: '+15550101', displayName: 'Sam Rivera', contact: true } });
  chat.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm-sam', shape: 'direct', participants: ['+15550101'] } });

  const clock = new FakeClock(T0);
  const fakeMail = new FakeMailBackend();
  fakeMail.addAccount(ACC, { email: ME.email, name: ME.name });
  fakeMail.put(ACC, { mailboxId: 'Sent', messageId: '<sent-sam@x>', from: [ME], to: [SAM], subject: 'Hello', receivedAt: T0 - 20 * DAY, flags: { seen: true } });
  seed((i) => void fakeMail.put(ACC, i));

  const hub = new MailHub({ db: chat.db, backend: fakeMail, clock, log: () => {} });
  const triage = new Triage(chat);
  const hindsight = new Hindsight(chat.db, [], () => clock.now());
  triage.hindsight = hindsight;
  const votes = new TriageVotes(chat, triage);
  const loud = new LoudLearner(chat, triage.inbox);
  triage.loud = loud;
  loud.mark = (id, marks) => {
    votes.mark(id, marks, clock.now(), { defer: true });
  };
  votes.onMark = (id, marks) => {
    loud.fromMark(id, marks, clock.now(), { defer: true });
    hindsight.refit(clock.now());
  };

  const attention = new Attention(chat, triage);
  const mt = mailTriage(hub)!;
  mt.bodyWaitMs = 0;
  mailPeople(hub)!.connect(chat);
  mailAttention(hub)!.connect(chat, attention, () => clock.now());
  mt.connect({ store: chat, triage, votes }, () => clock.now());

  const fakeNotices = new FakeNoticeSource();
  const notices = new Notices({ store: chat, triage, link: fakeNotices, clock });
  triage.inbox.register(mt.source());
  triage.inbox.register(notices.source());
  fakeNotices.addAccount(GH, 'github', 'GitHub', 'write');
  fakeNotices.attach(notices);

  hub.start();
  await hub.sync(ACC)!.whenSynced();
  await notices.idle();
  await clock.advance(100);
  // Ensure people and classifier finish synchronously on our fake clock.
  for (let i = 0; i < 20 && (!mailPeople(hub)!.idle || !mailClassifier(hub)!.idle); i++) await clock.advance(50);

  cleanup = () => {
    votes.stop();
    loud.stop();
    mailPeople(hub)?.stop();
    hub.stop();
    chat.db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  const mid = (messageId: string) => mailId('mml', ACC, `m:${messageId}`);
  const tid = (messageId: string) => chat.one<{ thread_id: string }>('SELECT thread_id FROM mail_message WHERE id = ?', mid(messageId))!.thread_id;
  const arrive = async (i: FakeInput & { messageId: string }) => {
    const targetId = mid(i.messageId);
    const ingested = new Promise<void>((resolve) => {
      const off = hub.on('ingested', (e) => {
        if (e.messageIds.includes(targetId)) {
          off();
          resolve();
        }
      });
    });
    fakeMail.deliver(ACC, { from: [SAM], to: [ME], subject: 'Hi', text: 'Checking in.', receivedAt: clock.now(), ...i });
    await ingested;
    await clock.advance(10);
    if (!chat.one('SELECT 1 FROM mail_triage WHERE message_id = ?', targetId)) mt.decide(targetId, clock.now());
    return chat.one<Record<string, any>>('SELECT * FROM mail_triage WHERE message_id = ?', targetId)!;
  };
  const dm = chat.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'dm-sam'`)!.id;
  const samSignal = hubId('idn', 'signal', '+15550101');
  return { chat, fakeMail, hub, triage, hindsight, votes, loud, mt, notices, fakeNotices, clock, mid, tid, arrive, dm, samSignal };
}

describe('Phase 4: unified hindsight & two-way learning across chat, mail, and notices', () => {
  test('two-way LoudLearner.answer() works on mail and notices and feeds hindsight posteriors + pricing', async () => {
    const w = await setup();
    await w.arrive({ messageId: '<sam-1@x>', subject: 'Quick sync' });
    const mailMsgId = w.mid('<sam-1@x>');
    const mailThreadId = w.tid('<sam-1@x>');

    const ansMail = w.loud.answer({ messageId: mailMsgId, answer: 'louder', source: 'sheet' }, w.clock.now(), { defer: true });
    expect(ansMail.ok).toBe(true);
    expect(w.chat.one<{ alert_mark: number | null }>('SELECT alert_mark FROM mail_triage WHERE message_id = ?', mailMsgId)?.alert_mark).toBe(1);
    w.hindsight.refit(w.clock.now());
    const mailPost = w.hindsight.posteriorFor(mailThreadId, null, w.clock.now());
    expect(mailPost.mean).toBeGreaterThan(0);

    // Notice two-way answer ('could_wait') updates notice marks, notice group posterior, and switchLog pricing.
    w.fakeNotices.emit(GH, {
      id: 'n1',
      source: 'github',
      title: 'Security alert',
      body: 'Check token',
      url: 'https://github.com/acme/repo/security/1',
      reason: 'security_alert',
      context: 'acme/repo',
      subject: null,
      actors: [{ name: 'alice', url: 'https://github.com/alice', avatar: null }],
      at: w.clock.now(),
      unread: true,
      urgency: 'high',
    });
    await w.notices.idle();
    const ntcId = noticeId(GH, 'n1');
    const ntgId = groupId(GH, 'acme/repo');
    const swBefore = w.hindsight.priceParams.switchLog;
    const ansNotice = w.loud.answer({ messageId: ntcId, answer: 'could_wait', source: 'notification' }, w.clock.now(), { defer: true });
    expect(ansNotice.ok).toBe(true);
    expect(w.chat.one<{ alert_mark: number | null }>('SELECT alert_mark FROM notice WHERE id = ?', ntcId)?.alert_mark).toBe(0);
    w.hindsight.refit(w.clock.now());
    expect(w.hindsight.posteriorFor(ntgId, null, w.clock.now()).mean).toBeLessThan(0);
    expect(w.hindsight.priceParams.switchLog).toBeGreaterThan(swBefore);

    // Backfill both the raw marks and their answer mirrors. Each observation counts only once.
    const db = w.chat.db;
    const model = preferences(db);
    const at = w.clock.now();
    db.exec("DELETE FROM meta WHERE key LIKE 'evidence:%'; DELETE FROM evidence");
    await model.start(at);
    const mail = () => w.loud.preview(mailMsgId, at)!;
    const notice = () => w.loud.preview(ntcId, at)!;
    expect(mail().pref.worth.effectiveN).toBeCloseTo(1);
    expect(notice().pref.urgency.effectiveN).toBeCloseTo(1);
    const sender = hubId('idn', 'email', SAM.email);
    const mailWorth = mail().loud.messageValue!.worth;
    const noticeUrgency = notice().loud.messageValue!.urgency[0];
    w.loud.forget('sender:' + sender, true, at);
    expect(mail().loud.messageValue!.worth).toBeLessThan(mailWorth);
    w.loud.forget('place:' + ntgId, true, at);
    expect(notice().loud.messageValue!.urgency[0]).toBeGreaterThan(noticeUrgency);
    expect(w.hindsight.posteriorFor(ntgId, null, at).mean).toBe(0);
    w.loud.forget('answer:' + ansNotice.answerId, true, at);
    w.loud.forget('answer:' + ansMail.answerId, true, at);
    expect(mail().pref.worth.effectiveN).toBe(0);
    expect(notice().pref.urgency.effectiveN).toBe(0);
    expect(notice().loud.reasons.some((r) => r.text.startsWith('Learned'))).toBe(false);
    expect(w.hindsight.priceParams.switchLog).toBe(swBefore);
  });

  test('changing email feedback replaces both marks and the previous answer, keeping person preferences separate', async () => {
    const w = await setup();
    const hdr = '<choices@x>';
    const row = await w.arrive({ messageId: hdr, subject: 'Plans' });
    expect(row.decision).toBe('quiet');
    const messageId = w.mid(hdr);
    const say = (answer: 'louder' | 'quieter', source: 'sheet' | 'notification' = 'sheet', scope?: 'person') =>
      w.loud.answer({ messageId, answer, source, scope }, w.clock.now(), { defer: true });
    const marks = () => w.chat.one('SELECT feedback, alert_mark FROM mail_triage WHERE message_id = ?', messageId);
    const choices = () => w.chat.raw('SELECT answer, scope FROM attn_answer WHERE message_id = ? ORDER BY scope', messageId);

    say('louder');
    expect(marks()).toEqual({ alert_mark: 1, feedback: null });
    say('quieter');
    expect(marks()).toEqual({ alert_mark: null, feedback: 'drop' });
    expect(w.mt.rated(w.tid(hdr))).toBe(false);
    expect(choices()).toEqual([{ answer: 'quieter', scope: null }]);
    say('louder');
    expect(marks()).toEqual({ alert_mark: 1, feedback: null });
    expect(w.mt.rated(w.tid(hdr))).toBe(true);
    say('quieter', 'sheet', 'person');
    expect(marks()).toEqual({ alert_mark: 1, feedback: null });
    say('quieter', 'notification');
    expect(marks()).toEqual({ alert_mark: null, feedback: 'drop' });
    say('louder');
    expect(choices()).toEqual([{ answer: 'louder', scope: null }, { answer: 'quieter', scope: 'person' }]);
    expect(marks()).toEqual({ alert_mark: 1, feedback: null });
  });

  test('cross-network person transfer: rating Sam in mail moves Sam in Signal, and vice versa', async () => {
    const w = await setup();
    await w.arrive({ messageId: '<sam-x@x>', subject: 'Trip plan' });
    const samMail = w.chat.emailIdentity(SAM.email, SAM.name);
    const pOf = (id: string) => w.chat.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id)!.person_id;
    w.chat.mergePersons(w.chat.ensurePerson(w.samSignal), pOf(samMail));
    const samPerson = pOf(w.samSignal);

    const dmBefore = w.hindsight.posteriorFor(w.dm, samPerson, T0).mean;
    w.hindsight.rateConversation(w.tid('<sam-x@x>'), samPerson, 'more', T0);
    const dmAfterMore = w.hindsight.posteriorFor(w.dm, samPerson, T0).mean;
    expect(dmAfterMore).toBeGreaterThan(dmBefore);

    // And rating Sam's Signal DM 'waste' lowers the posterior seen by Sam's next mail thread.
    const nextMail = await w.arrive({ messageId: '<sam-x2@x>', subject: 'Another topic' });
    const mailBefore = w.hindsight.posteriorFor(nextMail.thread_id, samPerson, T0).mean;
    w.hindsight.rateConversation(w.dm, samPerson, 'waste', T0);
    w.hindsight.rateConversation(w.dm, samPerson, 'waste', T0);
    const mailAfterWaste = w.hindsight.posteriorFor(nextMail.thread_id, samPerson, T0).mean;
    expect(mailAfterWaste).toBeLessThan(mailBefore);
  });

  test('newsletter rating transfers across brand-new thread IDs via sender key', async () => {
    const w = await setup();
    const issue1 = await w.arrive({
      messageId: '<news-1@x>',
      from: [NEWS],
      subject: 'Issue 1: Kernel tracing',
      text: 'Deep dive into tracing overhead.',
      bulk: { listId: '<digest.systems-weekly.example>', unsubscribe: '<mailto:unsub@systems-weekly.example>', precedence: 'list', autoSubmitted: null },
    });
    const senderKey = hubId('idn', 'email', NEWS.email);
    const issue2 = await w.arrive({
      messageId: '<news-2@x>',
      from: [NEWS],
      subject: 'Issue 2: Memory allocators',
      text: 'Comparing slab and arena allocators.',
      bulk: { listId: '<digest.systems-weekly.example>', unsubscribe: '<mailto:unsub@systems-weekly.example>', precedence: 'list', autoSubmitted: null },
    });
    expect(issue2.thread_id).not.toBe(issue1.thread_id);

    const before = w.hindsight.posteriorFor(issue2.thread_id, senderKey, T0).mean;
    w.hindsight.rateConversation(issue1.thread_id, senderKey, 'more', T0);
    const after = w.hindsight.posteriorFor(issue2.thread_id, senderKey, T0).mean;
    expect(after).toBeGreaterThan(before);
  });

  test('passive behavioral signals: archive-unread lowers mail worth, passive opens stay <= 1.0x, ignored notices lower worth', async () => {
    const now = T0;
    const w = await setup((put) => {
      // 6 promos from Promo Shop that will be archived unread (no inbox location, seen=false)
      for (let i = 1; i <= 6; i++) {
        put({
          messageId: `<promo-${i}@x>`,
          mailboxId: 'INBOX',
          from: [PROMO],
          to: [ME],
          subject: `Deal ${i}`,
          text: 'Limited time offer.',
          receivedAt: now - i * 2 * DAY,
          flags: { seen: false },
          bulk: { listId: '<deals.promo-shop.example>', unsubscribe: '<mailto:unsub@promo-shop.example>', precedence: 'bulk', autoSubmitted: null },
        });
      }
      // 6 proactively opened issues of Systems Weekly (no replies -> anti-Goodhart cap <= 1.0x)
      for (let i = 1; i <= 6; i++) {
        put({
          messageId: `<read-news-${i}@x>`,
          mailboxId: 'INBOX',
          from: [NEWS],
          to: [ME],
          subject: `Edition ${i}`,
          text: 'Detailed engineering essay.',
          receivedAt: now - i * 3 * DAY,
          flags: { seen: true },
          bulk: { listId: '<digest.systems-weekly.example>', unsubscribe: '<mailto:unsub@systems-weekly.example>', precedence: 'list', autoSubmitted: null },
        });
      }
    });

    // Archive all 6 Promo Shop messages without opening/reading them
    for (let i = 1; i <= 6; i++) {
      w.chat.db.query('DELETE FROM mail_location WHERE message_id = ?').run(w.mid(`<promo-${i}@x>`));
    }

    const promoWorth = w.hindsight.worthDetail(w.tid('<promo-1@x>'), null, now);
    expect(promoWorth.multiplier).toBeLessThan(0.5);
    expect(promoWorth.factors.some((f) => f.label === 'Archived unread')).toBe(true);

    const newsWorth = w.hindsight.worthDetail(w.tid('<read-news-1@x>'), null, now);
    expect(newsWorth.factors.some((f) => f.label === 'Regularly read sender')).toBe(true);
    expect(newsWorth.multiplier).toBeGreaterThan(promoWorth.multiplier);
    // Anti-Goodhart safeguard: passive reading alone never inflates multiplier above 1.0x
    expect(newsWorth.multiplier).toBeLessThanOrEqual(1.0);

    // Ignored notices lower a notice group's worth passively
    const noisyGrp = groupId(GH, 'acme/noisy');
    for (let i = 1; i <= 8; i++) {
      w.chat.db
        .query(
          `INSERT INTO notice (id, account, native_id, grp, source, title, urgency, at, unread, created_at)
           VALUES (?, ?, ?, ?, 'github', ?, 'normal', ?, 1, ?)`,
        )
        .run(noticeId(GH, `ign-${i}`), GH, `ign-${i}`, noisyGrp, `CI status ${i}`, now - i * DAY, now - i * DAY);
    }
    const noticeWorth = w.hindsight.worthDetail(noisyGrp, null, now);
    expect(noticeWorth.multiplier).toBeLessThan(0.55);
    expect(noticeWorth.factors.some((f) => f.label === 'Ignored notices')).toBe(true);
  });
});

test('mail session evidence stays with the original sender, including a legacy rating without a message id', async () => {
  const w = await setup();
  const first = await w.arrive({ messageId: '<first@x>', subject: 'Outing' });
  const cid = first.thread_id;
  const ratedAt = w.clock.now();
  w.hindsight.rateConversation(cid, null, 'more', ratedAt);
  expect(w.chat.one('SELECT message_id FROM session_feedback WHERE conversation_id = ?', cid)).toEqual({ message_id: first.message_id });
  const next = await w.arrive({ messageId: '<next@x>', subject: 'Changed plans', from: [NEWS] });
  const { db } = w.chat;
  db.query('UPDATE mail_message SET thread_id = ?, received_at = ? WHERE id = ?').run(cid, ratedAt + 1, next.message_id);
  db.query('UPDATE mail_triage SET thread_id = ?, created_at = ? WHERE message_id = ?').run(cid, ratedAt + 1, next.message_id);
  db.exec("UPDATE session_feedback SET message_id = NULL; DELETE FROM meta WHERE key LIKE 'evidence:session_feedback:%'; DELETE FROM evidence");
  const model = preferences(db);
  await model.start(w.clock.now());
  const sender = (address: string) => model.estimate({ sender: hubId('idn', 'email', address) }, w.clock.now());
  expect(sender(SAM.email).mean).toBeGreaterThan(0);
  expect(sender(NEWS.email).effectiveN).toBe(0);
  expect(model.active(w.clock.now()).every((r) => r.message_id === first.message_id)).toBe(true);
});

test('an answer before mail triage uses the mail sender, account and full Less penalty', async () => {
  const w = await setup();
  const r = await w.arrive({ messageId: '<unrated@x>' });
  w.chat.db.query('DELETE FROM mail_triage WHERE message_id = ?').run(r.message_id);
  w.chat.db.query(`INSERT INTO attn_answer(id, message_id, answer, source, at)
    VALUES ('answer', ?, 'less', 'mark', ?)`).run(r.message_id, w.clock.now());
  const rows = preferences(w.chat.db).active(w.clock.now()).filter((x) => x.aspect === 'worth');
  expect(rows).toContainEqual(expect.objectContaining({ subject_kind: 'sender', subject_id: hubId('idn', 'email', SAM.email), value: -3.2 }));
  expect(rows).toContainEqual(expect.objectContaining({ subject_kind: 'place', subject_id: r.account_id, value: -3.2 }));
});

test('Not a person after Louder withdraws the plain answer and teaches the new mail mark', async () => {
  const w = await setup();
  const r = await w.arrive({ messageId: '<override@x>' });
  const id = r.message_id;
  w.loud.answer({ messageId: id, answer: 'louder', source: 'sheet' }, w.clock.now());
  const post = () => w.loud.preview(id, w.clock.now())!.pref.worth;
  expect(post().mean).toBeGreaterThan(0);
  mailClassifier(w.hub)!.person(r.thread_id, false);
  expect(post().mean).toBeLessThan(0);
  expect(post().top[0].source).toBe('mark');
  expect(w.chat.one('SELECT alert_mark, feedback FROM mail_triage WHERE message_id = ?', id)).toEqual({ alert_mark: null, feedback: 'drop' });
  expect(w.loud.preview(id, w.clock.now())!.pref.urgency.mean).toBeLessThanOrEqual(0);
  expect(w.mt.mark(id, { less: false }, w.clock.now())).toEqual({});
  expect(post().effectiveN).toBe(0);
  expect(w.chat.one("SELECT id FROM attn_answer WHERE source = 'sheet' AND message_id = ?", id)).toBeNull();
});

test('identity-less mail ratings use both generations of sender keys, with readable sender labels', async () => {
  const w = await setup();
  const r = await w.arrive({ messageId: '<bulletin@x>', from: [NEWS] });
  const { db } = w.chat;
  const now = w.clock.now();
  const sender = hubId('idn', 'email', NEWS.email);
  expect(w.chat.one('SELECT id FROM identity WHERE id = ?', sender)).toBeNull();
  for (const key of [sender, 'mail_sender:' + NEWS.email]) {
    w.hindsight.rateConversation(r.thread_id, key, 'more', now);
    expect(w.chat.one('SELECT message_id FROM session_feedback WHERE person_key = ?', key)).toEqual({ message_id: r.message_id });
  }
  db.exec("UPDATE session_feedback SET message_id = NULL; DELETE FROM meta WHERE key LIKE 'evidence:session_feedback:%'; DELETE FROM evidence");
  const model = preferences(db);
  await model.start(now);
  expect(model.active(now).filter((x) => x.subject_kind === 'sender' && x.subject_id === sender)).toHaveLength(2);
  expect(model.learned(null, now).some((v) => v.text.startsWith(NEWS.email))).toBe(true);
});

test('legacy mail marks without a feedback timestamp backfill once at decision time', async () => {
  const w = await setup();
  const r = await w.arrive({ messageId: '<legacy@x>' });
  const { db } = w.chat;
  db.query("UPDATE mail_triage SET feedback = 'drop', feedback_at = NULL WHERE message_id = ?").run(r.message_id);
  db.exec("DELETE FROM evidence_pending; DELETE FROM meta WHERE key LIKE 'evidence:mail_triage:%'");
  const model = preferences(db);
  await model.start(w.clock.now());
  await model.start(w.clock.now());
  const rows = model.active(w.clock.now()).filter((x) => x.source === 'mark' && x.aspect === 'worth');
  expect(rows.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(4);
  expect(rows.every((x) => x.at === r.created_at && x.value < 0)).toBe(true);
});

test('removing a mail account erases topic evidence even for a retained mark', async () => {
  const w = await setup();
  const r = await w.arrive({ messageId: '<topic@x>', subject: 'Hiking plans' });
  const now = w.clock.now();
  const { answerId } = w.loud.answer({ messageId: r.message_id, answer: 'louder', source: 'sheet' }, now);
  await w.loud.why({ answerId, reason: 'topic_matters' }, now);
  const model = preferences(w.chat.db);
  expect(model.active(now).some((x) => x.subject_kind === 'topic')).toBe(true);
  w.hub.emit('account', { accountId: ACC, state: 'deleted' });
  expect(w.chat.one("SELECT 1 FROM evidence WHERE subject_kind = 'topic' AND message_id = ?", r.message_id)).toBeNull();
  expect(w.chat.one('SELECT words FROM mail_triage WHERE message_id = ?', r.message_id)).toEqual({ words: null });
});
