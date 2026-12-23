/**
 * Sorting mail that is not from a person (docs/mail.md "Sorting bulk mail"): each bulk message gets a bucket from
 * the local model's answers to a few questions about it and from how often you read its sender before.
 *
 *   alert   a sign-in code (codes.ts on the subject, or the model)
 *   act     asks you to do something soon, or warns of a problem with an account, a payment, an order or a delivery;
 *           or is about something you did (a reply, a mention)
 *   record  a receipt, a booking, a shipping update, a bill or a statement: kept, quietly
 *   read    a sender you read
 *   rest    the rest: a sender you rarely read
 *
 * Nothing moves on the server and nothing notifies that did not before: the bucket is how the Updates list groups its
 * threads, and which senders a thread's header (unsubscribe.ts) never calls rarely opened. The model reads
 * the sender's name, the subject and the start of the preview (`sortText`), on this machine only (docs/deploy.md,
 * "Categories and local models"). A message is sorted when it comes (from its subject, if its body is not here yet)
 * and again when its body comes; bulk mail of the last BACKLOG_DAYS days without a bucket is sorted in the
 * background, a batch at a time.
 * scripts/mail-sort-backtest.ts measures all of it against what you read.
 */
import type * as P from '@dither-chat/protocol';
import { jobFailed } from '../errors.ts';
import { bigOf } from './backfill.ts';
import { explicitSignIn, promotionalOffer, signInCode } from './codes.ts';
import type { MailHub } from './index.ts';
import type { MailRouter } from './routes.ts';

type Row = Record<string, any>;
const DAY = 86_400_000;

/** The text the local model reads: the sender's name, the subject and the start of the preview. */
export const sortText = (m: { fromName?: string | null; subject?: string | null; preview?: string | null }): string =>
  `From: ${m.fromName ?? ''}\nSubject: ${m.subject ?? ''}\n${(m.preview ?? '').slice(0, 300)}`;

export const SORT_INSTRUCT = 'Given an email (its sender, subject and opening), judge whether it fits the description';

/** In this order: `answers[i]` is the model's P(yes) for SORT_QUESTIONS[i]. */
export const SORT_QUESTIONS = [
  { key: 'code', question: 'It gives a sign-in or verification code, a login link, or a password reset that was just asked for.' },
  {
    key: 'act',
    question: 'It asks the reader to do something, invites them to join an organization, team, repository, event or document, or warns of a problem with their account, payment, order or delivery.',
  },
  { key: 'record', question: 'It is a receipt, an order or booking confirmation, a shipping update, a bill or a statement for the reader.' },
  {
    key: 'personal',
    question: 'It is about something the reader did or a specific person interacting with them (a reply, mention, comment, share, or invitation), not a mass newsletter or marketing announcement.',
  },
  { key: 'promo', question: 'It is marketing: a sale, an offer, a discount, a product announcement or a newsletter.' },
] as const;

/** Unified content questions for physical value-of-attention mail scoring (value.ts). */
const MAIL_VALUE_QUESTIONS = {
  stopNow: 'Does this email need the reader to stop what they are doing and act or reply within the next hour or two?',
  actionOrInvite: SORT_QUESTIONS[1].question,
  interesting:
    'It contains substantive discussion, specific useful information, or an unusual update worth reading, rather than a routine receipt, automated status log, or generic promotional marketing.',
} as const;

export interface MailContentScores {
  stopNow: number;
  actionOrInvite: number;
  interesting: number;
}

/** Run the three unified content questions on one or more emails through `jev` (or a test stand-in). */
export async function judgeMailContent(judge: SortJudge, texts: string[]): Promise<(MailContentScores | null)[]> {
  if (!texts.length) return [];
  const [stop, act, interesting] = await Promise.all([
    judge(MAIL_VALUE_QUESTIONS.stopNow, texts, SORT_INSTRUCT),
    judge(MAIL_VALUE_QUESTIONS.actionOrInvite, texts, SORT_INSTRUCT),
    judge(MAIL_VALUE_QUESTIONS.interesting, texts, SORT_INSTRUCT),
  ]);
  return texts.map((_, i) =>
    typeof stop[i] === 'number' && typeof act[i] === 'number' && typeof interesting[i] === 'number'
      ? { stopNow: stop[i] as number, actionOrInvite: act[i] as number, interesting: interesting[i] as number }
      : null,
  );
}

type SortBucket = P.MailSortBucket;

interface SortInput {
  /** codes.ts signInCode on the subject. */
  code: boolean;
  /** The model's answers in SORT_QUESTIONS order; null when it did not answer (off, or not running). */
  answers: readonly number[] | null;
  /** How likely you are to read it, from how you read its sender before (`readChance`). */
  pRead: number;
}

export const SORT_THRESHOLDS = { code: 0.7, act: 0.5, record: 0.5, personal: 0.5, read: 0.1 };

export function sortBucket(x: SortInput, t = SORT_THRESHOLDS): SortBucket {
  if (x.code) return 'alert';
  if (x.answers) {
    const [code, act, record, personal] = x.answers;
    if (code >= t.code) return 'alert';
    if (act >= t.act || personal >= t.personal) return 'act';
    if (record >= t.record) return 'record';
  }
  return x.pRead >= t.read ? 'read' : 'rest';
}

/**
 * How much a mail counts toward its sender's record, by its age: half every READ_HALF_LIFE, so what you read lately
 * counts most (the backtest: AUC 0.69 counting all of it alike, 0.78 at 30 days, about the same down to a week).
 */
const READ_HALF_LIFE = 30 * DAY;
export const readWeight = (age: number) => 0.5 ** (age / READ_HALF_LIFE);
/** Older mail counts for under 1/4000 of a new one: not read at all. */
const READ_LOOKBACK = 365 * DAY;

/** A sender's and its domain's mail before one, each weighted by readWeight; `n` and `read` are the sender's, counted. */
interface History {
  sn: number;
  sr: number;
  dn: number;
  dr: number;
  n: number;
  read: number;
}

/** Bulk mail you read, of all of it: where a sender nobody has history for starts. */
const BASE_READ = 0.17;

/**
 * How likely you are to read a sender's next mail: how much of their mail you read before (sn mails, sr read, each
 * weighted by readWeight), drawn toward their domain's (dn, dr) while they have sent little, and the domain's toward
 * BASE_READ.
 */
export function readChance(sn: number, sr: number, dn: number, dr: number, k = 4): number {
  const domain = (dr + k * BASE_READ) / (dn + k);
  return (sr + k * domain) / (sn + k);
}

/** A domain as its last two labels: mail.shop.example and news.shop.example are both shop.example. */
export const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).split('.').slice(-2).join('.');

/** Read: the server says seen, or you starred it, or you opened its thread here after it came. */
const READ_SQL = `(m.seen = 1 OR m.flagged = 1 OR m.seen_local = 1 OR EXISTS (SELECT 1 FROM mail_thread t WHERE t.id = m.thread_id AND t.opened_at >= m.received_at))`;

export const MAIL_SORT = {
  /** Bulk mail this recent without a bucket is sorted in the background. */
  backlogDays: 30,
  /** Messages a batch: one question to the model at a time, for all of them. */
  batch: 40,
  /** Between batches. */
  everyMs: 2_000,
};

export type SortJudge = (question: string, texts: string[], instruct: string) => Promise<(number | null)[]>;

/** A demo hub's stand-in for the model: words in the text. */
export const keywordSortJudge: SortJudge = async (question, texts) => {
  if (question === MAIL_VALUE_QUESTIONS.stopNow) {
    return texts.map((t) => (/\b(urgent|asap|emergency|right now|sign[- ]?in code|verification code)\b/i.test(t) ? 0.75 : 0.02));
  }
  if (question === MAIL_VALUE_QUESTIONS.interesting) {
    return texts.map((t) =>
      promotionalOffer(t) || /\b(sale|off|discount|receipt|order #\d+|shipped|unsubscribe)\b/i.test(t) ? 0.04 : t.length > 80 ? 0.55 : 0.25,
    );
  }
  const key = SORT_QUESTIONS.find((q) => q.question === question)?.key;
  const re: Record<string, RegExp> = {
    code: /\b(password reset|reset your password)\b/i,
    act: /\b(action required|due|overdue|failed|declined|problem|update your|renew|invited you|invitation|join the)\b/i,
    record: /\b(receipt|order|shipped|delivered|booking|confirmation|invoice|statement|bill)\b/i,
    personal: /\b(replied|mentioned|commented|wrote to you|your post|invited you|shared with you)\b/i,
    promo: /\b(sale|off|deal|offer|discount|new arrivals|newsletter|weekly|digest)\b/i,
  };
  return texts.map((t) => {
    if (key && re[key].test(t)) return 0.9;
    if (key === 'code') {
      // Only the subject gets the generic shortcuts. A preview may contain an unrelated coupon or footer.
      const [subject, ...preview] = t.replace(/^From: [^\n]*\nSubject: /, '').split('\n');
      if (signInCode(subject) || preview.some(explicitSignIn)) return 0.9;
    }
    if (key === 'promo' && promotionalOffer(t)) return 0.9;
    // A coupon expiry alone does not ask the reader to act on an account or payment.
    if (key === 'act' && /\bexpires?\b/i.test(t) && !promotionalOffer(t)) return 0.9;
    return 0.05;
  });
};

class MailSort {
  /** The model, from main.ts; null: buckets from the subject's code rule and your reading alone. */
  judge: SortJudge | null = null;
  private queue = new Set<string>();
  private timer: Timer | null = null;
  private busy = false;
  private stopped = false;
  private backlogAt = 0;
  private warned = false;
  /** main.ts set the model (or none): sorting before that would sort without it. */
  private started = false;
  private waiters: (() => void)[] = [];

  constructor(private hub: MailHub) {
    hub.on('ingested', (e) => this.add(e.messageIds, false, e.live));
    hub.on('body', (e) => {
      // Sorted from its subject alone: again, now that the model can read the start of it.
      const r = hub.store.one<{ n: number }>('SELECT 1 AS n FROM mail_sort WHERE message_id = ? AND with_body = 0', e.messageId);
      if (r) this.add([e.messageId], true);
    });
    hub.on('deleted', (e) => {
      for (const id of e.messageIds) this.queue.delete(id);
      hub.store.db.query('DELETE FROM mail_sort WHERE message_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(e.messageIds));
    });
    // The thread's newest bucket goes with its view: the Updates list groups by it.
    hub.store.threadExtras.push((r, v) => {
      if (r.class !== 'bulk') return;
      const s = this.ofThread(r.id);
      if (s) v.sort = s;
    });
  }

  /** Starts the background pass over the backlog (main.ts, once the model is set). */
  start() {
    this.started = true;
    this.backlog();
    this.soon(0);
  }

  /** Resolves once nothing waits to be sorted and no batch is under way (tests, and anything that needs the buckets). */
  settled(): Promise<void> {
    if (this.idle) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  private get idle(): boolean {
    return !this.queue.size && !this.busy && !this.timer;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Queues bulk mail of the last backlogDays; live mail's body is asked for too, so it is sorted again with it. */
  private add(ids: string[], again = false, live = false) {
    if (!ids.length) return;
    const rows = this.hub.store.all<{ id: string; bodied: number }>(
      `SELECT m.id, EXISTS (SELECT 1 FROM mail_body WHERE message_id = m.id) AS bodied FROM mail_message m
       WHERE m.id IN (SELECT value FROM json_each(?)) AND m.class = 'bulk' AND m.draft = 0 AND m.received_at >= ?
         ${again ? '' : 'AND NOT EXISTS (SELECT 1 FROM mail_sort WHERE message_id = m.id)'}`,
      JSON.stringify(ids),
      Date.now() - MAIL_SORT.backlogDays * DAY,
    );
    for (const r of rows) this.queue.add(r.id);
    if (live) {
      const want = rows.filter((r) => !r.bodied).map((r) => r.id);
      if (want.length) bigOf(this.hub)?.prefetch(want);
    }
    if (rows.length) this.soon();
  }

  /** Bulk mail of the last backlogDays without a bucket, or (with a model) sorted while it did not answer; newest first. */
  private backlog(now = Date.now()) {
    this.backlogAt = now;
    const rows = this.hub.store.all<{ id: string }>(
      `SELECT m.id FROM mail_message m WHERE m.class = 'bulk' AND m.draft = 0 AND m.received_at >= ?
         AND NOT EXISTS (SELECT 1 FROM mail_sort s WHERE s.message_id = m.id AND (s.answers IS NOT NULL OR ? = 0)) ORDER BY m.received_at DESC LIMIT 5000`,
      now - MAIL_SORT.backlogDays * DAY,
      this.judge ? 1 : 0,
    );
    for (const r of rows) this.queue.add(r.id);
  }

  private soon(ms = MAIL_SORT.everyMs) {
    if (this.timer || this.stopped || !this.started) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pump();
    }, ms);
    this.timer.unref?.();
  }

  /** One batch; the next one after everyMs while any are waiting. */
  async pump(): Promise<number> {
    if (this.busy || this.stopped) return 0;
    this.busy = true;
    try {
      const ids = [...this.queue].slice(0, MAIL_SORT.batch);
      for (const id of ids) this.queue.delete(id);
      return await this.sort(ids);
    } catch (e) {
      // A closed database (the hub stopping), or the model gone: those wait for the next pass over the backlog.
      console.warn(`mail sort: ${(e as Error)?.message ?? e}`);
      jobFailed('mail: sort', e);
      return 0;
    } finally {
      this.busy = false;
      if (this.queue.size) this.soon();
      // The backlog again once a day, for what a sync brought and the model missed.
      else if (Date.now() - this.backlogAt > DAY) {
        this.backlog();
        if (this.queue.size) this.soon();
      }
      if (this.idle) for (const w of this.waiters.splice(0)) w();
    }
  }

  /** Sorts these messages now; returns how many it sorted. */
  async sort(ids: string[], now = Date.now()): Promise<number> {
    const st = this.hub.store;
    const rows = st.all<Row>(
      `SELECT m.id, m.thread_id, m.from_addr, m.from_name, m.subject, m.preview, m.received_at,
              EXISTS (SELECT 1 FROM mail_body WHERE message_id = m.id) AS bodied
       FROM mail_message m WHERE m.id IN (SELECT value FROM json_each(?)) AND m.class = 'bulk'`,
      JSON.stringify(ids),
    );
    if (!rows.length) return 0;
    const texts = rows.map((r) => sortText({ fromName: r.from_name, subject: r.subject, preview: r.preview }));
    let answers: (number[] | null)[] = rows.map(() => null);
    if (this.judge) {
      try {
        const per: (number | null)[][] = [];
        for (const q of SORT_QUESTIONS) per.push(await this.judge(q.question, texts, SORT_INSTRUCT));
        answers = rows.map((_, i) => (per.every((p) => typeof p[i] === 'number') ? per.map((p) => p[i] as number) : null));
      } catch (e) {
        // The model away: sorted by codes and your reading for now, and asked again on the next pass (`backlog`).
        if (!this.warned) console.warn(`mail sort: the model did not answer (${(e as Error)?.message ?? e}); sorting by your reading until it does`);
        this.warned = true;
      }
    }
    const put = st.db.query(
      `INSERT INTO mail_sort (message_id, thread_id, address, bucket, answers, p_read, sender_n, sender_read, with_body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (message_id) DO UPDATE SET bucket = excluded.bucket, answers = excluded.answers, p_read = excluded.p_read, sender_n = excluded.sender_n,
         sender_read = excluded.sender_read, with_body = excluded.with_body, created_at = excluded.created_at`,
    );
    st.db.transaction(() => {
      rows.forEach((r, i) => {
        const addr: string = r.from_addr ?? '';
        const h = this.history(addr, r.received_at);
        const pRead = readChance(h.sn, h.sr, h.dn, h.dr);
        const bucket = sortBucket({ code: signInCode(r.subject), answers: answers[i], pRead });
        put.run(r.id, r.thread_id, addr || null, bucket, answers[i] ? JSON.stringify(answers[i]!.map((p) => Math.round(p * 1000) / 1000)) : null, pRead, h.n, h.read, r.bodied && r.preview ? 1 : 0, now);
        st.dirty.threads.add(r.thread_id);
      });
    })();
    return rows.length;
  }

  /** A sender's bulk mail before `at` and how much of it you read; the same for its domain. */
  history(address: string, at: number): History {
    const st = this.hub.store;
    const since = at - READ_LOOKBACK;
    const s = address ? st.all<Row>(`SELECT m.received_at AS at, ${READ_SQL} AS read FROM mail_message m WHERE m.from_addr = ? AND m.received_at < ? AND m.received_at >= ? AND m.class = 'bulk'`, address, at, since) : [];
    const d = address
      ? st.all<Row>(`SELECT m.received_at AS at, ${READ_SQL} AS read FROM mail_message m WHERE (m.from_addr LIKE ? OR m.from_addr LIKE ?) AND m.received_at < ? AND m.received_at >= ? AND m.class = 'bulk'`, `%@${domainOf(address)}`, `%.${domainOf(address)}`, at, since)
      : [];
    const sum = (rows: Row[], read: boolean) => rows.reduce((x, r) => x + (read && !r.read ? 0 : readWeight(at - r.at)), 0);
    return { sn: sum(s, false), sr: sum(s, true), dn: sum(d, false), dr: sum(d, true), n: s.length, read: s.filter((r) => r.read).length };
  }

  /** The bucket of a thread's newest sorted message, with why. */
  ofThread(threadId: string): P.MailSortView | null {
    const r = this.hub.store.one<Row>(
      `SELECT s.bucket, s.p_read, s.sender_n, s.sender_read FROM mail_sort s JOIN mail_message m ON m.id = s.message_id WHERE s.thread_id = ? ORDER BY m.received_at DESC LIMIT 1`,
      threadId,
    );
    if (!r) return null;
    return { bucket: r.bucket, why: sortWhy(r.bucket, r.sender_n, r.sender_read), often: r.p_read >= SORT_THRESHOLDS.read };
  }

}

/** Why a message is in its bucket, in a few words; the sender's counts are from when it came. */
function sortWhy(bucket: SortBucket, n: number, read: number): string {
  if (bucket === 'alert') return 'A sign-in code';
  if (bucket === 'act') return 'Asks you to do something, or is about something you did';
  if (bucket === 'record') return 'A receipt, booking, bill or shipping update';
  if (!n) return 'A new sender';
  if (!read) return `You opened none of ${n} from this sender`;
  return `You opened ${read} of ${n} from this sender`;
}

const SORTS = new WeakMap<MailHub, MailSort>();

/** The hub's mail sort; null on a hub made without this router. */
export function mailSort(hub: MailHub | null | undefined): MailSort | null {
  return (hub && SORTS.get(hub)) ?? null;
}

export const sortRoutes: MailRouter = (hub) => {
  const s = new MailSort(hub);
  SORTS.set(hub, s);
  hub.stopping.push(() => s.stop());
  return [];
};
