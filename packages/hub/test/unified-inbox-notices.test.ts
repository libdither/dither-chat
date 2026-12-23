/**
 * Unified inbox tests for Phase 5:
 * - Triaged bulk mail (automated invites and regularly-read newsletters) enters MailAttention & Attention.list()
 *   with physical score and estMin, while low-value promotions stay out.
 * - Unread notices rated inbox/show/sound enter NoticeAttention & Attention.list() with kind: 'notice' and estMin,
 *   while drop/silent notices stay out, and reading a notice removes it immediately.
 * - valueEndorsed feature is populated on rankFeatures and floored in FLOORED without unpinning TRIAGE_FEATURES.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Attention, freshState, scoreConversation } from '../src/attention.ts';
import { MailHub } from '../src/mail/index.ts';
import { FakeMailBackend, type FakeInput } from '../src/mail/fake.ts';
import { mailAttention } from '../src/mail/attention.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailTriage } from '../src/mail/triage.ts';
import { FakeNoticeSource } from '../src/notices/fake.ts';
import { Notices } from '../src/notices/index.ts';
import { NoticeAttention } from '../src/notices/attention.ts';
import { FLOORED, LAMBDA, rankFeatures, TRIAGE_FEATURES } from '../src/rank.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { FakeClock } from './fixtures/clock.ts';

const ACC = 'acc_p5Mail';
const GH = 'acc_p5Gh';
const ME = { name: 'Me', email: 'me@example.com' };
const T0 = Date.UTC(2026, 10, 15, 15, 0);
const DAY = 86_400_000;

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

async function makeWorld(seed: (put: (i: FakeInput) => void) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dither-unify-p5-'));
  const clock = new FakeClock(T0);
  const now = () => clock.now();
  const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  store.db.exec('PRAGMA synchronous = OFF');
  const triage = new Triage(store);
  const attention = new Attention(store, triage, now);
  const fakeMail = new FakeMailBackend();
  fakeMail.addAccount(ACC, { email: ME.email, name: ME.name });
  seed((i) => void fakeMail.put(ACC, i));

  const mail = new MailHub({ db: store.db, backend: fakeMail, clock, log: () => {} });
  const ma = mailAttention(mail)!;
  const mt = mailTriage(mail)!;
  mt.bodyWaitMs = 0;
  mailPeople(mail)!.connect(store);
  ma.connect(store, attention, now);
  mt.connect({ store, triage, deliver: () => true }, now);

  const fakeNotices = new FakeNoticeSource();
  const notices = new Notices({ store, triage, link: fakeNotices, access: 'granted', clock });
  const na = new NoticeAttention(store, now);
  triage.inbox.register(mt.source());
  triage.inbox.register(notices.source(na));
  notices.onChange = () => na.touch();
  fakeNotices.addAccount(GH, 'github', 'Forge', 'write');
  fakeNotices.attach(notices);

  mail.start();
  await mail.sync(ACC)!.whenSynced();
  await notices.idle();

  cleanup = () => {
    mail.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, clock, now, store, triage, attention, fakeMail, mail, ma, mt, fakeNotices, notices, na };
}

describe('Phase 5: unified inbox for mail, notices, and ranker', () => {
  test('triaged bulk invite and regularly-read newsletter enter unified inbox while low-value promo stays out', async () => {
    const w = await makeWorld((put) => {
      // Seed 12 prior newsletter issues, 10 of them read (regularly opened).
      for (let i = 0; i < 12; i++) {
        put({
          mailboxId: 'INBOX',
          messageId: `<nl-old-${i}@digest.example>`,
          from: [{ name: 'Weekly Dispatch', email: 'dispatch@digest.example' }],
          to: [ME],
          subject: `Weekly Dispatch #${i + 1}`,
          text: `Issue ${i + 1} notes and highlights.`,
          bulk: { listId: '<weekly.digest.example>', unsubscribe: '<mailto:unsub@digest.example>', precedence: 'list', autoSubmitted: null },
          receivedAt: T0 - (14 - i) * DAY,
          flags: { seen: i < 10 },
        });
      }
      // Fresh unread newsletter issue + automated invite + promo.
      put({
        mailboxId: 'INBOX',
        messageId: '<nl-new@digest.example>',
        from: [{ name: 'Weekly Dispatch', email: 'dispatch@digest.example' }],
        to: [ME],
        subject: 'Weekly Dispatch #13',
        text: 'This week: new notes and highlights.',
        bulk: { listId: '<weekly.digest.example>', unsubscribe: '<mailto:unsub@digest.example>', precedence: 'list', autoSubmitted: null },
        receivedAt: T0 - 60_000,
        flags: { seen: false },
      });
      put({
        mailboxId: 'INBOX',
        messageId: '<inv-1@forge.example>',
        from: [{ name: 'CodeForge', email: 'noreply@forge.example' }],
        to: [ME],
        subject: '[CodeForge] A colleague invited you to join the @acme-tools organization',
        text: 'Accept invitation to join @acme-tools on CodeForge.',
        bulk: { listId: null, unsubscribe: null, precedence: null, autoSubmitted: 'auto-generated' },
        receivedAt: T0 - 30_000,
        flags: { seen: false },
      });
      put({
        mailboxId: 'INBOX',
        messageId: '<promo-1@deals.example>',
        from: [{ name: 'MegaDeals', email: 'offers@deals.example' }],
        to: [ME],
        subject: '50% OFF flash sale ends tonight',
        text: 'Shop now and save big on seasonal clearance!',
        bulk: { listId: '<deals.example>', unsubscribe: '<mailto:unsub@deals.example>', precedence: 'bulk', autoSubmitted: null },
        receivedAt: T0 - 20_000,
        flags: { seen: false },
      });
    });

    // Mark the 10 old newsletter threads as opened to establish regular reading history.
    for (let i = 0; i < 10; i++) {
      const th = w.mail.store.one<{ id: string }>(`SELECT thread_id AS id FROM mail_message WHERE message_id_hdr = ?`, `<nl-old-${i}@digest.example>`);
      if (th) w.mail.store.db.query('UPDATE mail_thread SET opened_at = ?, opened_ms = 90000 WHERE id = ?').run(T0 - (14 - i) * DAY, th.id);
    }

    const rowOf = (hdr: string) => w.mail.store.one<{ id: string; thread_id: string }>(`SELECT id, thread_id FROM mail_message WHERE message_id_hdr = ?`, hdr)!;
    const nl = rowOf('<nl-new@digest.example>');
    const inv = rowOf('<inv-1@forge.example>');
    const promo = rowOf('<promo-1@deals.example>');

    // Clear any initial arrival triage rows so we test explicit content scoring cleanly.
    w.mail.store.db.query('DELETE FROM mail_triage WHERE message_id IN (?, ?, ?)').run(nl.id, inv.id, promo.id);

    expect(w.mail.store.thread(nl.thread_id)?.class).toBe('bulk');
    expect(w.mail.store.thread(inv.thread_id)?.class).toBe('bulk');
    expect(w.mail.store.thread(promo.thread_id)?.class).toBe('bulk');

    const dNl = w.mt.decide(nl.id, T0, { content: { stopNow: 0.05, actionOrInvite: 0.05, interesting: 0.88 } });
    const dInv = w.mt.decide(inv.id, T0, { content: { stopNow: 0.55, actionOrInvite: 0.9, interesting: 0.7 } });
    const dPromo = w.mt.decide(promo.id, T0, { content: { stopNow: 0.01, actionOrInvite: 0.01, interesting: 0.02 } });

    expect(dNl?.decision).not.toBe('drop');
    expect(dInv?.decision).not.toBe('drop');
    expect(dPromo?.decision).toBe('drop');

    w.attention.rescoreAll();
    const views = new Map(w.attention.list().map((v) => [v.id, v]));

    const vNl = views.get(nl.thread_id);
    const vInv = views.get(inv.thread_id);
    const vPromo = views.get(promo.thread_id);

    expect(vNl).toBeDefined();
    expect(vNl?.kind).toBe('mail');
    expect(vNl?.needs).toBe(true);
    expect(vNl?.estMin).toBeGreaterThan(0);
    expect(w.mail.store.thread(nl.thread_id)?.listed).toBe(1);

    expect(vInv).toBeDefined();
    expect(vInv?.kind).toBe('mail');
    expect(vInv?.needs).toBe(true);
    expect(vInv?.estMin).toBeGreaterThan(0);
    expect(vInv!.score).toBeGreaterThan(vNl!.score);

    // Compare a silent notification with the same rating on sync, without a notification.
    const content = { stopNow: 0.01, actionOrInvite: 0.9, interesting: 0.7 };
    const clear = w.mail.store.db.query('DELETE FROM mail_triage WHERE message_id = ?');
    clear.run(inv.id);
    expect(w.mt.decide(inv.id, T0, { content })).toMatchObject({ decision: 'quiet', delivered: true });
    expect(w.ma.input(inv.thread_id, T0)?.importance).toBeGreaterThan(0);
    w.ma.rescore(T0, true);
    const sentScore = w.ma.view(inv.thread_id)!.score;
    clear.run(inv.id);
    const held = w.mt.decide(inv.id, T0, { quiet: true, content });
    expect(held).toMatchObject({ decision: 'quiet', delivered: false });
    expect(w.ma.input(inv.thread_id, T0)).toMatchObject({ importance: null, pinged: null, alerted: false });
    w.ma.rescore(T0, true);
    expect(w.ma.view(inv.thread_id)!.score).toBeLessThan(sentScore);
    w.ma.rescore(T0 + 5 * DAY, true);
    expect(w.ma.view(inv.thread_id)?.needs).toBe(true);

    expect(vPromo).toBeUndefined();
  });

  test('unread notices rated inbox/show/sound join unified inbox and disappear when read', async () => {
    const w = await makeWorld();
    w.notices.events(GH, [
      {
        t: 'notify.new',
        notification: {
          id: 'n_mention',
          source: 'github',
          context: 'org/repo',
          title: 'Review requested on PR #42',
          body: 'Could you review this change?',
          url: 'https://example.com/pr/42',
          reason: 'review_requested',
          urgency: 'high',
          actors: [{ name: 'Alex' }],
          at: T0 - 60_000,
          unread: true,
        },
      },
      {
        t: 'notify.new',
        notification: {
          id: 'n_low',
          source: 'github',
          context: 'org/repo',
          title: 'Nightly build succeeded',
          body: null,
          url: 'https://example.com/runs/1',
          reason: 'ci_activity',
          urgency: 'low',
          actors: [],
          at: T0 - 30_000,
          unread: true,
        },
      },
    ]);
    await w.notices.idle();

    const page = w.notices.page();
    const mention = page.items.find((n) => n.title.includes('Review requested'))!;
    const low = page.items.find((n) => n.title.includes('Nightly build'))!;
    expect(mention).toBeDefined();
    expect(low).toBeDefined();

    w.attention.rescoreAll();
    const listed = new Map(w.attention.list().map((v) => [v.id, v]));
    const vMention = listed.get(mention.id);
    expect(vMention).toBeDefined();
    expect(vMention?.kind).toBe('notice');
    expect(vMention?.needs).toBe(true);
    expect(vMention?.estMin).toBeGreaterThan(0);
    expect(vMention?.reasons.length).toBeGreaterThan(0);
    expect(w.attention.explain(mention.id, T0)).toBeTruthy();

    if (low.triage?.decision === 'drop') {
      expect(listed.get(low.id)).toBeUndefined();
    }

    // Marking the notice read removes it from the unified inbox immediately on next sync.
    expect(w.notices.markRead(mention.id)).toBe(true);
    const evs = w.attention.sync([]);
    const attnEv = evs.find((e) => e.t === 'attention');
    expect(attnEv && attnEv.t === 'attention' ? attnEv.removed : []).toContain(mention.id);
    expect(w.attention.view(mention.id)).toBeUndefined();
  });

  test('valueEndorsed is floored with finite lambda while TRIAGE_FEATURES stay pinned', () => {
    expect(FLOORED).toContain('valueEndorsed');
    expect(LAMBDA.valueEndorsed).toBe(30);
    expect(TRIAGE_FEATURES.every((f) => LAMBDA[f] === Infinity)).toBe(true);

    const base = {
      now: T0,
      shape: 'direct' as const,
      members: 2,
      lastMessageAt: T0 - 60_000,
      state: freshState(),
      author: null,
      authorName: 'Sam',
      unread: 1,
      mentions: 0,
      pinged: null,
      muted: null,
      usage: null,
    };
    const f0 = rankFeatures(base, scoreConversation(base));
    const f1 = rankFeatures({ ...base, valueEndorsed: 6 }, scoreConversation(base));
    expect(f0.valueEndorsed).toBe(0);
    expect(f1.valueEndorsed).toBeGreaterThan(0.5);
  });
});
