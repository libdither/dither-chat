/**
 * Triage of mail (docs/mail.md "Triage and notifications", docs/mail-design.md §10): each new message from a person
 * gets a tier from chat's own decision model (learn.ts), and what reaches a tier notifies through the same push path,
 * one notification per thread (delivery.ts). Mail has two of chat's tiers: an alert, only from someone you set to
 * always alert or for a sign-in code, and the list, by importance; there is no Conversation tier, and the local model does not read mail.
 *
 * **What is triaged**: mail that arrives live (`ingested` with `live`; never backfill or search hits), classed
 * personal (classify.ts), not yours and not a draft. Bulk is never triaged: no notification, no list. Except a
 * sign-in code (codes.ts, read from the subject), from anyone and of either class: someone is waiting for it, so it
 * is an alert, never held by quiet hours, and notifies nobody past MAIL_TRIAGE.codeFreshMs. Its body is waited for
 * (it is fetched on arrival, bodies.ts) at most MAIL_TRIAGE.bodyWaitMs; then the model reads the subject and the
 * start of the text.
 *
 * **Quietly, what a sync found** (`sweep`): a thread from a sender nobody knows that the one-list inbox could list
 * (MailAttention.candidates: its window, never a year of mail) but whose newest message was never rated, because it
 * came by a sync (it was there when the account was added). Its body first (fetched ahead, waited for at most
 * MAIL_TRIAGE.quietWaitMs), then the same facts and model as live mail, at most MAIL_TRIAGE.quietPerPass an account a
 * pass. Such a decision is `quiet`: it never notifies, is never held for quiet hours, and is never a line of another
 * notification; it only decides the listing (§14 Q4), and the board shows it with why. On an account whose summaries
 * carry no headers it waits for headerless.ts (`settled`), so a newsletter is not rated as a person.
 *
 * **The facts** are learn.ts's, from mail: network `email`, shape `mail`, the thread as the conversation, the mail
 * account as the space, the author (their person, else identity: the same feature chat uses, so "less like this" on
 * Sam's mail moves Sam on Signal too once you merged them), you in To as a mention, Cc or a list as `everyone`, a
 * reply to one of yours, a question or urgency in the subject or text, a link, an attachment, long. Importance
 * starts where chat's does: as "the network would have notified you" (`notify`) for someone you correspond with who
 * wrote to you or copied you in, and by how much it is about you for a list or a sender nobody knows.
 *
 * **Not an alert**: a message whose body warns of spoofing (a name that is another address, Reply-To elsewhere, a
 * link that says one site and goes to another: parts.ts) never alerts, whoever it claims to be from. Late mail (a
 * catch-up after the manager was away), mail already read, mail not in Inbox and muted threads notify nobody; quiet
 * hours hold an alert as they hold chat's (it stays a silent row on the list).
 *
 * **Marks** (`POST /api/messages/:id/feedback` with a mail message id, or `POST /api/mail/triage/:id/vote`, from the
 * board, a notification or the reader): "less like this" is the one mark mail has. It is kept here (as the feedback
 * 'drop') and joins chat's in training (inbox sources), with the votes from before the tiers. "Not a person"
 * (classify.ts's `override` event) is "less like this".
 *
 * The rating lets a sender nobody knows into the one-list inbox when it is on the list or above (§14 Q4,
 * mail/attention.ts `triage`), and tells the fold what was notified (`triageFacts`).
 */
import type * as P from '@dither-chat/protocol';
import { DEFAULT_ATTENTION_PREFS } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { bondAt, bondScale, groupBondAt } from '../bonds.ts';
import { fit, type Grouped, type Line } from '../delivery.ts';
import { describeWeight, importance, learnedFrom, isTier, OLD_VOTE, predict, prior, TIER_NAME, voteWeight, wordDelta, words as wordsOf, type Example, type Facts, type Level } from '../learn.ts';
import { BAND_DECISION, readAffinityOf, type Participation } from '../loudness.ts';
import { storedReason } from '../store/shared.ts';
import { loudViewOf, type Store, type StoredLoud } from '../store.ts';
import { URGENT, type Triage } from '../triage.ts';
import { mailWaitVector, computeMessageValue, decideInterrupt, scoreValue, storedValue, valueLoudness, valueReasons, type MailKind } from '../value.ts';
import type { InboxSource } from '../sources/types.ts';
import type { TriageVotes } from '../votes.ts';
import { mailAttention, type MailTriageFacts } from './attention.ts';
import { bigOf } from './backfill.ts';
import { signInCode } from './codes.ts';
import { settled } from './headerless.ts';
import type { MailHub } from './index.ts';
import { mailPeople, type MailSender } from './people.ts';
import { P1 } from './queue.ts';
import type { MailRouter } from './routes.ts';
import { judgeMailContent, mailSort, readChance, sortText, type MailContentScores } from './sort.ts';
import { jobFailed } from '../errors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export const MAIL_TRIAGE = {
  /** A new message's body is waited for this long (§3.4); then it is decided on what is there. */
  bodyWaitMs: 5_000,
  /** Mail that reached the server longer ago than this when it comes here (a catch-up) notifies nobody. */
  freshMs: 60 * MIN,
  /** A sign-in code (codes.ts) this old is no use any more: it notifies nobody. */
  codeFreshMs: 15 * MIN,
  /** The model reads the subject and this much of the text above any quote. */
  textChars: 2_048,
  /** Longer than this, above the quote, is `long`. */
  longChars: 1_500,
  /** What the board lists: the last week; what fell below the digest, the last two days. */
  boardDays: 7,
  belowDays: 2,
  /** Lines in a notification, as chat's. */
  lines: 6,
  /** Mail a sync found, rated quietly: at most this many an account a pass, its body waited for at most this long. */
  quietPerPass: 30,
  quietWaitMs: 60_000,
  /** How often the quiet pass looks again, besides after a sync brought mail. */
  quietEveryMs: 5 * MIN,
};

const canNotify = (decision: P.TriageDecision, live: boolean) => decision === 'push' || decision === (live ? 'quiet' : 'digest');

/** The reason a quiet decision gives. */
export const QUIET_REASON = 'Rated after a sync found it: no notification';

/** A notification main.ts sends (`deliverMail`). */
export interface MailNotice {
  messageId: string;
  threadId: string;
  accountId: string;
  /** The sender. */
  title: string;
  /** Subject — preview. */
  body: string;
  reasons: string[];
  /** An alert ('push'), silent shade show ('quiet'), or legacy list row ('digest'). */
  level: 'push' | 'quiet' | 'digest';
  /** Its importance, 0 to 1: where its row sorts on the list. */
  importance: number | null;
  /** You in To, or a reply to you: what a device set to "Mentions only" still shows. */
  addressed: boolean;
  /** The mail message's received_at timestamp (ms), so delivery can skip if the thread was already read past it. */
  ts?: number;
  /** True when an Always-alert rule or sign-in code forced the alert, bypassing watched suppression. */
  rule?: boolean;
  look: { network: 'email'; icon?: string };
}

interface MailTriageDeps {
  /** The chat store: people, rules, quiet hours. */
  store: Store;
  /** The live model (votes.ts keeps it there) and its names. */
  triage: Triage;
  votes?: TriageVotes | null;
  deliver?: (n: MailNotice) => boolean;
}

interface Decided {
  decision: P.TriageDecision;
  level: Level | null;
  score: number | null;
  reasons: string[];
  decidedBy: 'rules' | 'model' | 'learned';
  facts: Facts | null;
  words: string[];
  probs: P.TriageProbs | null;
  /** Why it must not notify at all, though rated to. */
  hold: string | null;
  /** Physical value breakdown for the Why sheet (loud_view). */
  loud?: StoredLoud;
  /** True when an Always-alert rule or sign-in code forced the alert. */
  forced?: boolean;
}

/** Options when deciding on a mail message. */
interface DecideOpts {
  /** Mail rated after a sync found it (`sweep`): never notifies. */
  quiet?: boolean;
  /** Unified content scores from jev (judgeMailContent), when already evaluated. */
  content?: MailContentScores | null;
}

const logit = (p: number) => {
  const c = Math.max(0.001, Math.min(0.999, p));
  return Math.log(c / (1 - c));
};

const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const round = (x: number) => Math.round(x * 1000) / 1000;
const rounded = (p: P.TriageProbs): P.TriageProbs => ({ alert: round(p.alert), important: round(p.important) });
/** The subject without Re:, Fwd: and the like, for showing. */
export const bareSubject = (s: string | null | undefined) => (s ?? '').replace(/^(?:\s*(?:re|fwd?|aw|wg|sv|tr)\s*(?:\[\d+\])?\s*:\s*)+/i, '').trim() || '(no subject)';
/** An inline picture goes only when small (delivery.ts). */
const small = (icon: string | null | undefined) => !!icon && (!icon.startsWith('data:') || icon.length < 1500);

class MailTriage {
  private deps: MailTriageDeps | null = null;
  /** New messages waiting for their body, at most bodyWaitMs. */
  private waiting = new Map<string, Timer>();
  private now: () => number = Date.now;
  /** How long a new message waits for its body (tests shorten it). */
  bodyWaitMs = MAIL_TRIAGE.bodyWaitMs;
  /** The quiet pass (`sweep`): messages whose body it asked for, and when. */
  private asked = new Map<string, number>();
  /** Live messages currently awaiting jev content scoring. */
  private judging = new Set<string>();
  private sweepTimer: Timer | null = null;
  private sweepEvery: Timer | null = null;
  /** How long the quiet pass waits for a body (tests shorten it). */
  quietWaitMs = MAIL_TRIAGE.quietWaitMs;

  constructor(private hub: MailHub) {
    // Its columns from after mail_triage was first made are synced from schema-triage.sql by MailStore.
    hub.on('ingested', (e) => {
      if (e.live) this.arrived(e.messageIds);
      else this.sweepSoon();
    });
    hub.on('body', (e) => this.bodyCame(e.messageId));
    hub.on('deleted', (e) => this.forget(e.messageIds));
    hub.on('account', (e) => {
      if (e.state === 'deleted') this.forgetAccount(e.accountId);
    });
    // "Not a person" is "less like this", on the newest decision in that thread.
    hub.on('override', (e) => {
      if (e.class !== 'bulk' || !e.threadId || !this.deps?.votes) return;
      const r = hub.store.one<{ id: string }>(
        `SELECT t.message_id AS id FROM mail_triage t JOIN mail_message m ON m.id = t.message_id WHERE m.thread_id = ? AND t.decision != 'silent' ORDER BY m.received_at DESC LIMIT 1`,
        e.threadId,
      );
      if (r) this.deps.votes.mark(r.id, { less: true }, undefined, { defer: true });
    });
    this.seams();
    // The thread's newest decision goes with its view (the board's mail rows), and each message's with its own.
    hub.store.threadExtras.push((r, v) => {
      const item = this.latest(r.id);
      if (item) v.triage = item;
    });
    hub.store.messageExtras.push((r, v) => {
      const t = hub.store.one<Row>('SELECT * FROM mail_triage WHERE message_id = ?', r.id);
      if (t) v.triage = view(t, this.deps?.store.tiersAt() ?? 0);
    });
  }

  /** Slice 8's seams: the rating lets a sender nobody knows into the inbox, and the fold hears what was pushed. */
  private seams() {
    const a = mailAttention(this.hub);
    if (!a) return;
    a.triage = (id) => this.rated(id);
    a.triageFacts = (ids) => this.factsOf(ids);
  }

  source(): InboxSource {
    const attention = mailAttention(this.hub);
    return {
      id: 'mail',
      ...attention?.source(),
      resolveChain: (id) => this.chain(id),
      readTs: (id) => this.readTs(id),
      gatherDelivery: (id, messageId) => this.gather(id, messageId),
      voteExamples: (now) => this.examples(now),
      mark: (id, marks, now) => this.mark(id, marks, now),
      names: { conversation: (id) => this.threadName(id), space: (id) => this.accountName(id) },
    };
  }

  /** The chat side: its model, its votes, and how a notification goes out (main.ts). */
  connect(deps: MailTriageDeps, now: () => number = Date.now) {
    this.deps = deps;
    this.now = now;
    this.toTiers(deps.store.tiersAt());
    this.seams();
    this.sweepSoon(5_000);
    if (!this.sweepEvery) {
      this.sweepEvery = setInterval(() => this.sweepSoon(0), MAIL_TRIAGE.quietEveryMs);
      this.sweepEvery.unref?.();
    }
  }

  /**
   * Decisions from before the tiers (store.ts `toTiers`), once: mail rated Important or Active becomes a row on the
   * list (also what quiet hours had held), Digest and below go below it, each keeping what it was. Mail has no
   * Conversation tier.
   */
  private toTiers(tiersAt: number) {
    if (!tiersAt) return;
    this.hub.store.db
      .query(
        `UPDATE mail_triage SET was = COALESCE(level, decision),
           decision = CASE WHEN COALESCE(level, decision) IN ('push', 'quiet') THEN 'digest' ELSE 'drop' END,
           level = CASE WHEN level IN ('push', 'quiet') THEN 'digest' WHEN level = 'digest' THEN 'drop' ELSE level END
         WHERE was IS NULL AND created_at < ? AND decision != 'silent'`,
      )
      .run(tiersAt);
  }

  /** The chat votes it learns with, once connected. */
  get votes(): TriageVotes | null {
    return this.deps?.votes ?? null;
  }

  stop() {
    for (const t of this.waiting.values()) clearTimeout(t);
    this.waiting.clear();
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    if (this.sweepEvery) clearInterval(this.sweepEvery);
    this.sweepTimer = this.sweepEvery = null;
  }

  // ---------------------------------------------------------- arrival

  private arrived(ids: string[]) {
    if (!this.deps || !ids.length) return;
    const rows = this.hub.store.all<{ id: string; account_id: string; received_at: number; cached: number; class: string; class_why: string | null; subject: string }>(
      `SELECT m.id, m.account_id, m.received_at, m.class, m.class_why, m.subject, EXISTS (SELECT 1 FROM mail_body WHERE message_id = m.id) AS cached FROM mail_message m
       WHERE m.id IN (SELECT value FROM json_each(?)) AND m.class IN ('personal', 'bulk') AND m.addressed != 'self' AND m.draft = 0
         AND NOT EXISTS (SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = m.id AND b.role IN ('junk', 'trash'))
         AND NOT EXISTS (SELECT 1 FROM mail_triage WHERE message_id = m.id)`,
      JSON.stringify(ids),
    );
    const now = this.now();
    const liveVal = this.deps.triage.valueLive;
    for (const r of rows) {
      if (r.class_why === 'junk' && !signInCode(r.subject)) continue;
      // Legacy opt-out (DITHER_VALUE_LIVE=0): keep the old personal-only + sign-in-code gate.
      if (!liveVal && r.class !== 'personal' && !signInCode(r.subject)) continue;
      if (r.cached) {
        this.run(r.id);
        continue;
      }
      if (this.waiting.has(r.id)) continue;
      const t = setTimeout(() => {
        this.waiting.delete(r.id);
        this.run(r.id);
      }, this.bodyWaitMs);
      t.unref?.();
      this.waiting.set(r.id, t);
      // What may notify is fetched ahead of the background's budget (bodies.ts queued it already: this moves it up).
      if (now - r.received_at <= MAIL_TRIAGE.freshMs) {
        this.hub
          .sync(r.account_id)
          ?.fetchBody(r.id, P1)
          .then(
            () => this.bodyCame(r.id),
            () => {},
          );
      }
    }
  }

  private bodyCame(id: string) {
    if (this.asked.delete(id)) return this.run(id, { quiet: true });
    const t = this.waiting.get(id);
    if (!t) return;
    clearTimeout(t);
    this.waiting.delete(id);
    this.run(id);
  }

  private run(id: string, o: DecideOpts = {}) {
    const d = this.deps;
    const judge = !o.quiet && d?.triage.valueLive ? mailSort(this.hub)?.judge ?? null : null;
    if (judge && !this.judging.has(id)) {
      this.judging.add(id);
      void this.askContent(id, judge, Math.max(d!.triage.judgeTimeoutMs, 3_000))
        .then((content) => {
          this.judging.delete(id);
          try {
            this.decide(id, this.now(), { ...o, content });
          } catch (e) {
            console.warn(`mail triage: ${(e as Error)?.message ?? e}`);
            jobFailed('mail: triage', e);
          }
        })
        .catch(() => {
          this.judging.delete(id);
        });
      return;
    }
    try {
      this.decide(id, this.now(), o);
    } catch (e) {
      // A closed database (the hub stopping), or a message gone meanwhile.
      console.warn(`mail triage: ${(e as Error)?.message ?? e}`);
      jobFailed('mail: triage', e);
    }
  }

  private async askContent(id: string, judge: NonNullable<ReturnType<typeof mailSort>>['judge'], timeoutMs: number): Promise<MailContentScores | null> {
    if (!judge) return null;
    const m = this.hub.store.one<Row>('SELECT from_name, subject, preview FROM mail_message WHERE id = ?', id);
    if (!m) return null;
    const body = this.bodyOf(id);
    const text = sortText({ fromName: m.from_name, subject: m.subject, preview: body.text || m.preview });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        judgeMailContent(judge, [text]).then((r) => r[0] ?? null).catch(() => null),
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), timeoutMs);
        }),
      ]);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------- what a sync found, quietly

  /** The quiet pass, soon (once for a run of syncs). */
  sweepSoon(ms = 3_000) {
    if (this.sweepTimer || !this.deps) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      try {
        this.sweep();
      } catch (e) {
        // A closed database (the hub stopping).
        console.warn(`mail triage: ${(e as Error)?.message ?? e}`);
        jobFailed('mail: triage sweep', e);
      }
    }, ms);
    this.sweepTimer.unref?.();
  }

  /**
   * Threads the one-list inbox could list, from a sender nobody knows, whose newest message (from someone else) was
   * never rated: rated now, quietly, once its body is here (asked for, and waited for at most quietWaitMs). At most
   * quietPerPass an account; the rest wait for the next pass. Returns how many it rated.
   */
  sweep(now = this.now()): number {
    const st = this.hub.store;
    const a = mailAttention(this.hub);
    if (!this.deps || !a) return 0;
    const threads = a.candidates(now);
    if (!threads.length) return 0;
    const liveVal = this.deps.triage.valueLive;
    const rows = st.all<{ account_id: string; mid: string | null; cached: number }>(
      `SELECT x.account_id, x.mid, EXISTS (SELECT 1 FROM mail_body WHERE message_id = x.mid) AS cached FROM (
         SELECT t.account_id, t.last_at, (SELECT m.id FROM mail_message m WHERE m.thread_id = t.id AND m.class IN ('personal', ?) AND COALESCE(m.class_why, '') != 'junk' AND m.addressed != 'self' AND m.draft = 0
                                          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS mid
         FROM mail_thread t JOIN mail_feature f ON f.thread_id = t.id
         WHERE t.id IN (SELECT value FROM json_each(?)) AND (f.unknown = 1 OR (? = 1 AND t.class = 'bulk'))) x
       WHERE x.mid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mail_triage WHERE message_id = x.mid)
       ORDER BY x.last_at DESC`,
      liveVal ? 'bulk' : 'personal',
      JSON.stringify(threads),
      liveVal ? 1 : 0,
    );
    const per = new Map<string, number>();
    const want: string[] = [];
    let rated = 0;
    let more = false;
    for (const r of rows) {
      if (!r.mid || this.waiting.has(r.mid)) continue;
      // Not before its labels and headers are in, and not on a subject alone while its body cannot come.
      if (!settled(st, r.account_id) || (!r.cached && !this.hub.sync(r.account_id)?.workable)) continue;
      const n = per.get(r.account_id) ?? 0;
      if (n >= MAIL_TRIAGE.quietPerPass) {
        more = true;
        continue;
      }
      per.set(r.account_id, n + 1);
      const asked = this.asked.get(r.mid);
      if (r.cached || (asked !== undefined && now - asked >= this.quietWaitMs)) {
        this.asked.delete(r.mid);
        if (this.decide(r.mid, now, { quiet: true })) rated++;
      } else if (asked === undefined) {
        this.asked.set(r.mid, now);
        want.push(r.mid);
        more = true;
      } else more = true;
    }
    if (want.length) bigOf(this.hub)?.prefetch(want);
    // What waits for its body (or a pass's cap) is looked at again a little after its wait.
    if (more) this.sweepSoon(Math.min(this.quietWaitMs, 30_000) + 100);
    return rated;
  }

  /** Decide on one message, keep it, and notify. Returns what was decided; null when it is not one to triage. */
  decide(id: string, now = this.now(), o: DecideOpts = {}): (Decided & { delivered: boolean }) | null {
    const d = this.deps;
    const st = this.hub.store;
    if (!d) return null;
    const m = st.one<Row>('SELECT * FROM mail_message WHERE id = ?', id);
    if (!m || m.addressed === 'self' || m.draft) return null;
    const isCode = signInCode(m.subject);
    if (d.triage.valueLive) {
      if ((m.class !== 'personal' && m.class !== 'bulk') || (m.class_why === 'junk' && !isCode)) return null;
    } else if (m.class !== 'personal' && !(m.class === 'bulk' && isCode)) {
      return null;
    }
    if (st.one('SELECT 1 FROM mail_triage WHERE message_id = ?', id)) return null;
    const t = st.thread(m.thread_id);
    if (!t) return null;
    const quiet = !!o.quiet;
    const x = this.judge(m, t, now, quiet, o.content ?? null);
    const eligible = !quiet && x.hold === null && canNotify(x.decision, d.triage.valueLive);
    return st.db.transaction(() => {
      st.db
        .query(
          `INSERT INTO mail_triage (message_id, thread_id, account_id, address, decision, level, score, reasons, decided_by, facts, words, probs, loud_view, delivered, quiet, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          m.thread_id,
          m.account_id,
          lc(m.from_addr) || null,
          x.decision,
          x.level,
          x.score,
          JSON.stringify(x.reasons),
          x.decidedBy,
          x.facts ? JSON.stringify(x.facts) : null,
          JSON.stringify(x.words),
          x.probs ? JSON.stringify(x.probs) : null,
          x.loud ? JSON.stringify(x.loud) : null,
          0,
          quiet ? 1 : 0,
          now,
        );
      // Grouping reads the decision above. The notifier can still skip a watched or already read thread.
      try {
        const delivered = eligible && !!d.deliver?.(this.notice(m, x));
        if (delivered) st.db.query('UPDATE mail_triage SET delivered = 1 WHERE message_id = ?').run(id);
        return { ...x, delivered };
      } finally {
        st.recompute(m.thread_id);
      }
    })();
  }

  /** The decision, from the facts and the live model, then what keeps it from notifying (`quiet`: everything). */
  private judge(m: Row, t: Row, now: number, quiet = false, content: MailContentScores | null = null): Decided {
    const d = this.deps!;
    const st = this.hub.store;
    const from = lc(m.from_addr);
    const people = mailPeople(this.hub);
    const sender = from ? (people?.sender(from) ?? null) : null;
    const person = sender?.personId ? d.store.one<Row>('SELECT * FROM person WHERE id = ?', sender.personId) : null;
    const name = person?.name ?? m.from_name ?? from ?? 'Someone';
    const reasons: string[] = [];
    if (t.muted) {
      reasons.push('Silenced: you muted this thread');
      return {
        decision: 'silent',
        level: null,
        score: null,
        reasons,
        decidedBy: 'rules',
        facts: null,
        words: [],
        probs: null,
        hold: null,
        loud: { loudness: 0, band: 'unread', live: true, rule: 'Silenced', reasons: [{ text: 'Silenced: you muted this thread', by: 0 }] },
      };
    }
    const body = this.bodyOf(m.id);
    const text = body.text;
    const subject = bareSubject(m.subject);
    const all = `${subject}\n${text}`;
    const mine = st.all<{ received_at: number }>(`SELECT received_at FROM mail_message WHERE thread_id = ? AND addressed = 'self' AND draft = 0 AND received_at < ? ORDER BY received_at DESC`, m.thread_id, m.received_at);
    const reply = !!m.in_reply_to && !!st.one(
      `SELECT 1 FROM mail_message WHERE account_id = ? AND message_id_hdr = ? AND addressed = 'self' AND thread_id IN (SELECT thread_id FROM mail_ref WHERE account_id = ? AND ref = ?)`,
      m.account_id,
      m.in_reply_to,
      m.account_id,
      m.in_reply_to,
    );
    const known = !!sender?.known;
    const self = st.selfAddresses(m.account_id);
    const mailKind = mailKindOf(m, t, self);
    const bot = mailKind === 'automated' || mailKind === 'newsletter';
    const authorKey = authorOf(sender, from);

    // Author bond and thread-level participant bond across To/Cc/thread members (solves large reply-all threads).
    const bonds = d.triage.bonds?.() ?? null;
    const authorBond = bonds && authorKey && !bot ? Math.round(bondScale(bondAt(bonds.get(authorKey), m.received_at)) * 1000) / 1000 : undefined;
    const threadAddrs = new Set<string>();
    for (const r of st.all<{ address: string }>('SELECT address FROM mail_party WHERE thread_id = ?', m.thread_id)) {
      const a = lc(r.address);
      if (a && !self.has(a)) threadAddrs.add(a);
    }
    for (const p of json<{ e?: string }[]>(t.participants, [])) {
      const a = lc(p.e);
      if (a && !self.has(a)) threadAddrs.add(a);
    }
    const others = Math.max(1, threadAddrs.size);
    let chatBond: number | undefined;
    if (mailKind === 'group' && threadAddrs.size > 0) {
      const peerKeys: string[] = [];
      let knownCount = 0;
      for (const addr of threadAddrs) {
        const s = people?.sender(addr) ?? null;
        if (s?.known) knownCount++;
        const k = authorOf(s, addr);
        if (k) peerKeys.push(k);
      }
      const fromGraph = bonds && peerKeys.length ? groupBondAt(peerKeys, bonds, m.received_at) : undefined;
      const fromKnown = knownCount > 0 ? Math.min(0.75, 0.35 + 0.1 * (knownCount - 1)) : undefined;
      if (fromGraph !== undefined || fromKnown !== undefined) {
        chatBond = Math.round(Math.max(fromGraph ?? 0, fromKnown ?? 0) * 1000) / 1000;
      }
    }

    // Keyword rule matching (same semantics as chat and notices, skipped on spoofed mail).
    const keywordMatch = !body.spoof
      ? d.store
          .rules()
          .find((r) => r.scope === 'keyword' && r.target && r.level === 'all' && new RegExp(`\\b${r.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(all))
      : undefined;

    const f: Omit<Facts, 'base'> = {
      network: 'email',
      shape: 'mail',
      conversation: m.thread_id,
      spaces: [m.account_id],
      author: authorKey,
      bot,
      mention: m.addressed === 'to',
      everyone: m.addressed === 'cc' || m.addressed === 'hidden',
      reply,
      question: /\?\s*$|\?\s/.test(all),
      urgent: URGENT.test(all),
      active: mine.some((r) => r.received_at >= m.received_at - 30 * MIN),
      media: !!m.has_attachments,
      link: /https?:\/\//.test(text),
      long: text.length > MAIL_TRIAGE.longChars,
      known,
      ...(keywordMatch ? { keyword: true } : {}),
      ...(authorBond !== undefined ? { authorBond } : {}),
      ...(chatBond !== undefined ? { chatBond } : {}),
      ...(others > 1 ? { members: others + 1 } : {}),
    };
    // How addressed to you it is: what decides whether a stranger's mail is worth the digest.
    let score = 0.15;
    const why: string[] = [];
    if (f.mention) (score += 0.2), why.push('to you');
    if (known) (score += 0.2), why.push('from someone you know');
    if (f.reply) (score += 0.4), why.push('replies to you');
    if (f.question) (score += 0.15), why.push('asks a question');
    if (f.urgent) (score += 0.15), why.push('sounds time-sensitive');
    if (body.spoof) (score -= 0.3), why.push('looks spoofed');
    score = Math.round(Math.max(0, Math.min(1, score)) * 100) / 100;

    const personRule = person ? d.store.rules().find((r) => r.scope === 'person' && r.target === person.id) : null;
    // Always alert is a person rule; stars left the app (store.ts clearStars).
    const starred = personRule?.level === 'all';
    const listOnly = personRule?.level === 'digest';
    // A sign-in code you are waiting for (codes.ts): an alert, whoever sent it and whatever its class.
    const code = signInCode(m.subject);
    // Where the sender and the address lines put it, which is what a mail client would have notified you about.
    let base: Level;
    if (starred) (base = 'push'), reasons.push(`From ${name}, who is set to always alert`);
    else if (code) (base = 'push'), reasons.push('A sign-in code: you are waiting for it');
    else if (known && f.mention) (base = 'quiet'), reasons.push(`${name} wrote to you`);
    else if (known && m.addressed === 'cc') (base = 'quiet'), reasons.push(`${name} copied you in`);
    else {
      // A list (or Bcc) from someone you know, or anything from someone nobody knows: the list, if it says enough.
      base = 'digest';
      reasons.push(known ? `${name} wrote to a list you are on` : 'From someone you have not written to');
      if (why.length) reasons.push(`About you: ${why.join(', ')}`);
    }
    const facts: Facts = { ...f, base, score, notify: base !== 'digest' };
    const ws = wordsOf(all);
    const p = predict(d.triage.learned, facts, ws);
    const p0 = prior(facts);

    // Physical value-of-attention scoring (value.ts).
    const sorter = mailSort(this.hub);
    let senderOpenRate = 0;
    if (from && sorter) {
      const h = sorter.history(from, m.received_at);
      if (h.n > 0 || h.dn > 0) senderOpenRate = readChance(h.sn, h.sr, h.dn, h.dr);
    }
    let contentScores: MailContentScores | null = content;
    if (!contentScores) {
      const sortRow = st.one<{ answers: string | null }>('SELECT answers FROM mail_sort WHERE message_id = ?', m.id);
      if (sortRow?.answers) contentScores = scoresFromSortAnswers(json<number[] | null>(sortRow.answers, null));
    }
    const heuristicStop = code ? 0.95 : f.urgent && !bot ? 0.12 : 0;
    const heuristicAct = code ? 0.9 : !bot ? (f.reply ? 0.45 : f.question && f.mention ? 0.35 : 0) : 0;
    const heuristicInteresting = !bot && f.question ? 0.3 : 0;
    const stopNow = contentScores ? contentScores.stopNow : heuristicStop;
    const actionOrInvite = contentScores ? contentScores.actionOrInvite : heuristicAct;
    const contentLift = contentScores
      ? Math.max(contentScores.actionOrInvite, contentScores.interesting * 0.85, contentScores.stopNow)
      : Math.max(heuristicAct, heuristicInteresting);

    const lastOwnAt = mine[0]?.received_at ?? null;
    const sinceOwn = lastOwnAt !== null && lastOwnAt <= m.received_at ? m.received_at - lastOwnAt : null;
    const usageRow =
      (mailKind === 'direct' && known && authorKey ? d.store.one<Row>('SELECT score, visit_score, score_at FROM place_usage WHERE kind = ? AND id = ?', 'person', authorKey) : null) ??
      d.store.one<Row>('SELECT score, visit_score, score_at FROM place_usage WHERE kind = ? AND id = ?', 'conversation', m.thread_id);
    const readAffinity = readAffinityOf(usageRow ? { score: usageRow.score, visitScore: usageRow.visit_score, at: usageRow.score_at } : null, now);
    const part: Participation = {
      intimacy: mailKind === 'direct' ? 1 : 1 / Math.max(2, others),
      recent: sinceOwn !== null ? Math.exp(-sinceOwn / DAY) : 0,
      habit: mine.length > 0 ? Math.min(1, mine.length / 4) : 0,
      ...(Math.max(readAffinity, senderOpenRate) > 0 ? { read: Math.max(readAffinity, senderOpenRate) } : {}),
    };
    if (
      mailKind === 'group' &&
      !bot &&
      mine.length === 0 &&
      others <= 10 &&
      Math.max(authorBond ?? 0, chatBond ?? 0) >= 0.3 &&
      !st.one(`SELECT 1 FROM mail_triage WHERE thread_id = ? AND decision != 'silent' LIMIT 1`, m.thread_id)
    ) {
      facts.novel = true;
    }

    let pReply: number;
    if (code && !body.spoof) {
      pReply = 0.9;
    } else if (mailKind === 'newsletter') {
      pReply = 0;
    } else if (mailKind === 'automated') {
      pReply = Math.max(0, Math.min(0.8, actionOrInvite * 0.65));
    } else {
      const owed = d.triage.owedOf?.(m.thread_id, now)?.chance ?? null;
      const baseP =
        mailKind === 'direct'
          ? (known ? 0.35 : 0.03) + (f.reply ? 0.25 : 0) + (f.question ? 0.15 : 0) + actionOrInvite * 0.25
          : (f.reply ? 0.3 : f.mention ? 0.15 : 0.03) + (f.question ? 0.08 : 0) + actionOrInvite * 0.2;
      pReply = Math.max(0, Math.min(0.85, owed !== null ? Math.max(owed, baseP) : baseP));
    }
    if (body.spoof) pReply = Math.min(pReply, 0.1);

    const wait = mailWaitVector({ code, spoofed: !!body.spoof, stopNow, actionOrInvite, urgent: f.urgent && !bot, reply: f.reply, mailKind });
    const tEst = d.triage.estimateTimeOf?.(m.thread_id, 'mail', authorKey, pReply, now) ?? { readMin: 0.65, replyMin: 2.5 };
    const prefs = d.triage.loud?.prefs() ?? DEFAULT_ATTENTION_PREFS;
    const mo = d.triage.momentOf?.(now) ?? { desk: false, sinceSound: null };
    const dNow = new Date(now);
    const inChat = !!d.store.one<Row>('SELECT 1 AS ok FROM visit WHERE end_at >= ? LIMIT 1', now - 5 * MIN);
    const readilyAdj = prefs.readily === 'less' ? 0.45 : prefs.readily === 'more' ? -0.45 : 0;
    const hp = d.triage.hindsight?.priceParams;
    const priors = d.triage.priorsOf?.() ?? null;
    let recentSpeakers: string[] | undefined;
    if (mailKind === 'group' && priors) {
      const sp = st.all<{ from_addr: string }>(
        `SELECT DISTINCT from_addr FROM mail_message WHERE thread_id = ? AND addressed != 'self' AND received_at >= ? AND received_at < ? AND from_addr IS NOT NULL LIMIT 10`,
        m.thread_id,
        m.received_at - DAY,
        m.received_at,
      );
      const keys = sp
        .map((r) => {
          const a = lc(r.from_addr);
          return a ? authorOf(people?.sender(a) ?? null, a) : null;
        })
        .filter((k): k is string => !!k);
      if (keys.length) recentSpeakers = keys;
    }
    const post = d.triage.hindsight?.posteriorFor(m.thread_id, authorKey, now);
    const learnedImpDelta = logit(p.probs.important) - logit(p0.important);
    // When Hindsight is active it already folds sender/thread marks and behavior; only layer word-only (`w:*`)
    // residual weights from `learn.ts` (in both positive and negative directions) to avoid double-counting entities.
    const combinedExplicitLog = d.triage.hindsight
      ? (post && post.n > 0 ? post.mean : 0) + Math.max(-1.0, Math.min(0.8, wordDelta(d.triage.learned, 'important', ws) * 0.75))
      : Math.max(-2.5, Math.min(1.5, learnedImpDelta * 0.75));
    const rule = starred || code ? ('always' as const) : listOnly ? ('list' as const) : undefined;
    const valInput = {
      facts,
      part,
      wait,
      readMin: tEst.readMin,
      replyMin: tEst.replyMin,
      pReply,
      priceCtx: {
        desk: prefs.computerFirst && mo.desk,
        inChat,
        hour: dNow.getHours() + dNow.getMinutes() / 60,
        weekend: dNow.getDay() === 0 || dNow.getDay() === 6,
        sinceSoundMs: mo.sinceSound,
      },
      priceParams: {
        switchLog: (hp?.switchLog ?? 0) + readilyAdj,
        deskSwitchLog: hp?.deskSwitchLog ?? 0,
      },
      priors,
      authorKey,
      recentSpeakers,
      ...(d.triage.hindsight ? { neighborLogMult: d.triage.hindsight.neighborLogMult } : {}),
      ...(Math.abs(combinedExplicitLog) >= 1e-4 ? { explicitLogMult: combinedExplicitLog } : {}),
      mailKind,
      contentLift,
      senderOpenRate,
      spoofed: !!body.spoof,
      ...(rule ? { rule } : {}),
    };
    const messageValue = computeMessageValue({ ...valInput, confidence: contentScores ? 0.9 : 0.5 });
    const shadowVal = decideInterrupt(messageValue, undefined, valInput.priceCtx, valInput);
    const finalLoudness = rule === 'always' ? (body.spoof ? 79 : 100) : valueLoudness(shadowVal);
    const ruleLabel = starred ? `From ${name}, who is set to always alert` : code ? 'A sign-in code: you are waiting for it' : listOnly ? 'List only' : undefined;
    const valReasons = valueReasons(shadowVal, { rule: ruleLabel, part });
    const loud: StoredLoud = {
      loudness: finalLoudness,
      band: shadowVal.band,
      live: d.triage.valueLive,
      reasons: valReasons,
      part,
      messageValue,
      shadowVal,
      ...(ruleLabel ? { rule: ruleLabel } : {}),
    };

    const holdFor = (level: Level) => {
      if (!canNotify(level, d.triage.valueLive)) return null;
      if (quiet) return QUIET_REASON;
      if (m.seen || m.seen_local) return 'Already read: no notification';
      if (now - m.received_at > MAIL_TRIAGE.freshMs) return 'Came in late: no notification';
      if (code && now - m.received_at > MAIL_TRIAGE.codeFreshMs) return 'A sign-in code that came in late: no notification';
      if (!st.one(`SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = ? AND b.role = 'inbox'`, m.id)) return 'Not in Inbox: no notification';
      if (d.triage.valueLive && !code && this.notifiedByNotices(m, subject, text, now)) return 'Already notified via Notices';
      return null;
    };

    if (d.triage.valueLive) {
      const level = BAND_DECISION[shadowVal.band];
      let decidedBy: Decided['decidedBy'] = rule ? 'rules' : 'model';
      const outReasons: string[] = [];
      const hindsightOn = !!d.triage.hindsight;
      if (!rule && (Math.abs(hindsightOn ? combinedExplicitLog : learnedImpDelta) > 0.2 || Math.abs(post?.mean ?? 0) > 0.1)) {
        const baseVal = scoreValue({ ...valInput, explicitLogMult: undefined, neighborLogMult: undefined });
        const before = BAND_DECISION[baseVal.band];
        if (level !== before) {
          const n = d.triage.namer;
          const whyWords = n
            ? p.why
                .filter((w) => w.head === 'important' && (!hindsightOn || w.feature.startsWith('w:')))
                .slice(0, 2)
                .map((w) => describeWeight(w.feature, w.head, w.by, n))
            : [];
          outReasons.push(`${TIER_NAME[level]}, ${learnedFrom(level, before)} (was ${TIER_NAME[before]})`, ...whyWords);
          decidedBy = 'learned';
        }
      }
      if ((starred || code) && body.spoof) outReasons.unshift(`No alert: ${body.spoof}`);
      if (keywordMatch) outReasons.push(`Says “${keywordMatch.target}”, one of your keywords`);
      outReasons.push(...valReasons.map((r) => r.text));
      for (const r of reasons) if (!outReasons.includes(r)) outReasons.push(r);
      const hold = holdFor(level);
      if (hold) outReasons.unshift(hold);
      return {
        decision: level,
        level,
        score: Math.round(finalLoudness) / 100,
        reasons: outReasons,
        decidedBy,
        facts,
        words: ws,
        probs: rounded(p.probs),
        hold,
        loud,
        ...(rule === 'always' && !body.spoof ? { forced: true } : {}),
      };
    }

    const th = d.triage.thresholds();
    // Legacy opt-out (DITHER_VALUE_LIVE=0): alert only for always-alert / sign-in code; rest on/below list by importance.
    const alert = (starred || code) && !body.spoof;
    const tierOf = (important: number): Level => (alert ? 'push' : important >= th.important ? 'digest' : 'drop');
    const level = tierOf(p.probs.important);
    let decidedBy: Decided['decidedBy'] = 'rules';
    const before = tierOf(p0.important);
    if (level !== before) {
      const n = d.triage.namer;
      const words = n
        ? p.why
            .filter((w) => w.head === 'important')
            .slice(0, 2)
            .map((w) => describeWeight(w.feature, w.head, w.by, n))
        : [];
      reasons.unshift(`${TIER_NAME[level]}, ${learnedFrom(level, before)} (was ${TIER_NAME[before]})`, ...words);
      decidedBy = 'learned';
    } else if (level === 'drop') reasons.unshift(`Below the list: importance ${Math.round(p.probs.important * 100)}%`);
    if ((starred || code) && body.spoof) reasons.unshift(`No alert: ${body.spoof}`);
    const decision: P.TriageDecision = level;
    const hold = holdFor(level);
    if (hold) reasons.unshift(hold);
    return { decision, level, score: importance(p.probs), reasons, decidedBy, facts, words: ws, probs: rounded(p.probs), hold, loud, ...(alert ? { forced: true } : {}) };
  }

  /** Cross-source dedup: avoid double-notifying when Notices already delivered the same event within 10 minutes. */
  private notifiedByNotices(m: Row, subject: string, text: string, now: number): boolean {
    const store = this.deps?.store;
    if (!store) return false;
    try {
      const recent = store.raw<{ source: string; title: string; url: string | null }>(
        `SELECT source, title, url FROM notice WHERE delivered = 1 AND unread = 1 AND decided_at >= ? LIMIT 40`,
        now - 10 * MIN,
      );
      if (!recent.length) return false;
      const urls = new Set((text.match(/https?:\/\/[^\s<>)"']+/g) ?? []).slice(0, 8).map(normalizeUrl));
      const cleanSubj = normalizeTitle(subject);
      const from = lc(m.from_addr);
      for (const n of recent) {
        if (n.url && urls.has(normalizeUrl(n.url))) return true;
        const cleanTitle = normalizeTitle(n.title);
        if (cleanTitle.length >= 12 && cleanSubj.length >= 12) {
          const sameSource = (n.source && from.includes(lc(n.source))) || lc(m.subject).includes(`[${lc(n.source)}]`);
          if (sameSource && (cleanSubj.includes(cleanTitle) || cleanTitle.includes(cleanSubj))) return true;
        }
      }
    } catch {}
    return false;
  }

  /** The text the model reads, above any quote, and what the body warns of (slice 3's warnings). */
  private bodyOf(id: string): { text: string; spoof: string | null } {
    let v: P.MailBodyView | null = null;
    try {
      v = this.hub.store.bodyView(id);
    } catch {}
    const raw = v?.text ?? '';
    const text = raw.slice(0, v?.quoteAt ?? raw.length).slice(0, MAIL_TRIAGE.textChars).trim();
    const spoof = v?.warnings.find((w) => /^(The name says|Replies go to|A link that shows)/.test(w)) ?? null;
    return { text, spoof };
  }

  /** What the notification says and shows. */
  private notice(m: Row, x: Decided): MailNotice {
    const from = lc(m.from_addr);
    const w = this.who(from);
    const subject = bareSubject(m.subject);
    const preview = (m.preview ?? '').trim();
    return {
      messageId: m.id,
      threadId: m.thread_id,
      accountId: m.account_id,
      title: w.name ?? m.from_name ?? from ?? 'Someone',
      body: preview ? `${subject} — ${preview}` : subject,
      reasons: x.reasons,
      level: x.decision as 'push' | 'quiet' | 'digest',
      importance: x.score,
      addressed: !!x.facts?.mention || !!x.facts?.reply,
      ...(typeof m.received_at === 'number' ? { ts: m.received_at } : {}),
      ...(x.forced ? { rule: true } : {}),
      look: { network: 'email', ...(w.icon ? { icon: w.icon } : {}) },
    };
  }

  /** The name and picture of an address's person (a picture only from a chat identity or one you set). */
  private who(address: string): { key: string; name: string | null; icon: string | null } {
    const chat = this.deps?.store;
    const r = this.hub.store.one<Row>(
      `SELECT i.id, i.person_id, i.display_name, p.name, p.avatar_url FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.network = 'email' AND i.native_id = ?`,
      address,
    );
    let icon: string | null = null;
    if (chat && r?.avatar_url) icon = chat.media(r.avatar_url, null);
    if (chat && !icon && r?.person_id) {
      const a = this.hub.store.one<Row>(`SELECT avatar_url, seen_via FROM identity WHERE person_id = ? AND avatar_url IS NOT NULL AND network != 'email' LIMIT 1`, r.person_id);
      if (a) icon = chat.media(a.avatar_url, a.seen_via ?? null);
    }
    return { key: r?.person_id ?? r?.id ?? address, name: r?.name ?? r?.display_name ?? null, icon: small(icon) ? icon : null };
  }

  // ---------------------------------------------------------- what the rest of mail asks

  /** §14 Q4: the thread's newest decision (from someone else) is on the list or above, and not marked "less like this". */
  rated(threadId: string): boolean {
    const r = this.hub.store.one<Row>(
      `SELECT t.feedback, t.alert_mark, t.level, t.decision FROM mail_triage t JOIN mail_message m ON m.id = t.message_id WHERE m.thread_id = ? ORDER BY m.received_at DESC, m.id DESC LIMIT 1`,
      threadId,
    );
    if (!r) return false;
    // A mark, or a vote from before the tiers: up to Important or Active (or an explicit louder/alert mark) lets it in, down keeps it out.
    if (r.feedback) return r.feedback === 'push' || r.feedback === 'quiet';
    if (r.alert_mark === 1) return true;
    const at = r.level ?? r.decision;
    return at === 'push' || at === 'quiet' || at === 'digest';
  }

  /** For the fold (mail/attention.ts): pushed means a notification went out. */
  factsOf(ids: string[]): Map<string, MailTriageFacts> {
    const out = new Map<string, MailTriageFacts>();
    if (!ids.length) return out;
    for (const r of this.hub.store.all<Row>(`SELECT message_id, delivered, decision, score, facts, reasons, json_extract(loud_view, '$.messageValue') AS value_json FROM mail_triage WHERE message_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))) {
      out.set(r.message_id, { value: storedValue(r.value_json), pushed: !!r.delivered, alert: !!r.delivered && r.decision === 'push', importance: r.delivered ? (r.score ?? null) : null, question: !!json<Partial<Facts>>(r.facts, {}).question, reason: json<string[]>(r.reasons, [])[0] ?? null });
    }
    return out;
  }

  /** A device rule's chain for a mail thread (devices.ts): the thread, its mail account, Email. Null: not a thread. */
  chain(threadId: string): string[] | null {
    if (!threadId.startsWith('mth_')) return null;
    const t = this.hub.store.one<{ account_id: string }>('SELECT account_id FROM mail_thread WHERE id = ?', threadId);
    return [`conversation:${threadId}`, ...(t ? [`account:${t.account_id}`] : []), 'network:email'];
  }

  // ---------------------------------------------------------- one notification per thread (delivery.ts)

  /**
   * Read since its notification: the first unread message from someone else came after `ts`, or you answered after
   * it. Returned as the time up to which it is read (delivery.ts compares it with the newest shown); null: not mail.
   */
  readTs(threadId: string): number | null {
    if (!threadId.startsWith('mth_')) return null;
    const st = this.hub.store;
    if (!st.thread(threadId)) return Number.MAX_SAFE_INTEGER;
    const r = st.one<{ unread: number | null; mine: number | null }>(
      `SELECT MIN(CASE WHEN addressed != 'self' AND seen = 0 AND seen_local = 0 THEN received_at END) AS unread,
              MAX(CASE WHEN addressed = 'self' THEN received_at END) AS mine
       FROM mail_message WHERE thread_id = ? AND draft = 0`,
      threadId,
    );
    const sent = st.one<{ s: number | null }>('SELECT sent_at AS s FROM mail_feature WHERE thread_id = ?', threadId)?.s ?? 0;
    return Math.max(r?.unread == null ? Number.MAX_SAFE_INTEGER : r.unread - 1, r?.mine ?? 0, sent);
  }

  /** The thread's unread lines from others, oldest first and ending with this one, as chat's (delivery.ts gather). */
  gather(threadId: string, messageId: string): Omit<Grouped, 'alert'> | null {
    if (!threadId.startsWith('mth_')) return null;
    const st = this.hub.store;
    const t = st.thread(threadId);
    const m = st.one<Row>('SELECT id, received_at, from_addr, from_name, subject, preview FROM mail_message WHERE id = ? AND thread_id = ? AND draft = 0', messageId, threadId);
    if (!t || !m) return null;
    // A replacement supersedes earlier codes, even when they arrived minutes apart and are all unread.
    const currentSubject = bareSubject(m.subject);
    const code = signInCode(currentSubject);
    const rows = [m];
    if (!code) {
      const older = st.all<Row>(
        `SELECT m.id, m.received_at, m.from_addr, m.from_name, m.subject, m.preview, m.addressed, m.seen, m.seen_local, tr.decision, tr.quiet
         FROM mail_message m LEFT JOIN mail_triage tr ON tr.message_id = m.id
         WHERE m.thread_id = ? AND m.draft = 0 AND m.received_at <= ? AND m.id != ? ORDER BY m.received_at DESC, m.id DESC LIMIT 39`,
        threadId,
        m.received_at,
        messageId,
      );
      rows.push(...older);
    }
    const lines: (Line & { subject: string })[] = [];
    const icons: Record<string, string> = {};
    let sender: Grouped['sender'] | null = null;
    let others = 0;
    for (const r of rows) {
      const own = r.id === messageId;
      if (!own && (r.addressed === 'self' || r.seen || r.seen_local)) break;
      others++;
      // What was rated quietly (a sync found it) is never a line.
      if (!own && (r.quiet || !['push', 'quiet', 'digest'].includes(r.decision))) continue;
      if (lines.length >= MAIL_TRIAGE.lines && !own) continue;
      const subject = bareSubject(r.subject);
      if (!own && signInCode(subject)) continue;
      const w = this.who(lc(r.from_addr));
      const author = w.name ?? r.from_name ?? r.from_addr ?? 'Someone';
      lines.push({ author, key: w.key, body: (r.preview ?? '').trim().slice(0, 200) || subject, ts: r.received_at, subject });
      if (w.icon) icons[w.key] ??= w.icon;
      if (own) sender = { name: author, key: w.key, ...(icons[w.key] ? { icon: icons[w.key] } : {}) };
    }
    if (!sender) return null;
    lines.reverse();
    // The subject goes before the first line, and before any whose subject changed.
    const out: Line[] = lines.map((l, i) => ({ author: l.author, key: l.key, ts: l.ts, body: (i === 0 || l.subject !== lines[i - 1].subject) && l.body !== l.subject ? `${l.subject.slice(0, 80)} — ${l.body}` : l.body }));
    const self = st.selfAddresses(t.account_id);
    const people = json<{ e: string }[]>(t.participants, []).filter((p) => p.e && !self.has(p.e)).length;
    const shape = people <= 1 ? 'direct' : 'group';
    // A thread can inherit an older code in its title when the new mail has no subject.
    const threadSubject = bareSubject(t.subject);
    const groupTitle = code || signInCode(threadSubject) ? currentSubject : threadSubject;
    const g: Omit<Grouped, 'alert'> = {
      count: Math.max(t.unread ?? 0, others),
      conv: { title: shape === 'direct' ? sender.name : groupTitle, shape, ...(shape === 'direct' && sender.icon ? { icon: sender.icon } : {}) },
      sender,
      lines: out,
      icons,
    };
    return fit(g);
  }

  // ---------------------------------------------------------- votes

  /**
   * Two-way marks on a mail message: `alert` (true: louder / should alert, false: quieter / alert wrong, null: clear)
   * and `less` (true: less like this / drop, false or null: clear). Undefined: not a mail message.
   */
  mark(id: string, marks: P.TriageMarks, now = this.now()): P.TriageMarks | undefined {
    if (!id.startsWith('mml_')) return undefined;
    const st = this.hub.store;
    const t = st.one<Row>('SELECT t.decision, t.feedback, t.alert_mark, m.thread_id FROM mail_triage t LEFT JOIN mail_message m ON m.id = t.message_id WHERE t.message_id = ?', id);
    if (!t) throw new Error('Triage never decided on this message');
    if (!isTier(t.decision)) throw new Error('This thread is muted: unmute it instead');
    let feedback: string | null = t.feedback ?? null;
    let alert: number | null = t.alert_mark ?? null;
    if (marks.less !== undefined) feedback = marks.less ? 'drop' : null;
    if (marks.alert !== undefined) alert = marks.alert === null ? null : marks.alert ? 1 : 0;
    const any = feedback !== null || alert !== null;
    st.db.query('UPDATE mail_triage SET feedback = ?, alert_mark = ?, feedback_at = ? WHERE message_id = ?').run(feedback, alert, any ? now : null, id);
    if (t.thread_id) st.recompute(t.thread_id);
    this.deps?.triage.hindsight?.refit(now);
    return { ...(alert !== null ? { alert: !!alert } : {}), ...(feedback === 'drop' ? { less: true } : {}) };
  }

  /** Every mark and older vote on mail (votes.ts examples). A notification left alone says nothing: only what you did counts. */
  examples(now = this.now()): Example[] {
    const st = this.hub.store;
    const out: Example[] = [];
    const authors = new Map<string, string | null>();
    const tiersAt = this.deps?.store.tiersAt() ?? 0;
    // The author as they are now: a merge since the vote counts (Sam's mail and Sam's chats are one person).
    const author = (address: string | null, f: Facts): Facts => {
      if (!address) return f;
      if (!authors.has(address)) authors.set(address, authorOf(mailPeople(this.hub)?.sender(address) ?? null, address));
      const a = authors.get(address);
      return a && a !== f.author ? { ...f, author: a } : f;
    };
    for (const r of st.all<Row>(
      `SELECT message_id, address, facts, words, feedback, alert_mark, feedback_at FROM mail_triage WHERE (feedback IS NOT NULL OR alert_mark IS NOT NULL) AND facts IS NOT NULL ORDER BY feedback_at DESC LIMIT 5000`,
    )) {
      const at = r.feedback_at ?? 0;
      const isOldVote = r.feedback != null && at < tiersAt && r.alert_mark == null;
      const w = (isOldVote ? OLD_VOTE : 1) * voteWeight(at || now, now);
      if (isOldVote) {
        out.push({ id: r.message_id, facts: author(r.address, JSON.parse(r.facts)), words: json<string[]>(r.words, []), label: r.feedback, weight: w, vote: true, at });
      } else {
        const y: Example['y'] = {};
        if (r.alert_mark != null) y.alert = r.alert_mark ? 1 : 0;
        if (r.feedback === 'drop') y.important = 0;
        if (!Object.keys(y).length) continue;
        out.push({
          id: r.message_id,
          facts: author(r.address, JSON.parse(r.facts)),
          words: json<string[]>(r.words, []),
          ...(r.feedback === 'drop' && r.alert_mark == null ? { label: 'drop' as Level } : { y }),
          weight: w,
          vote: true,
          at,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------- the board

  /** The board's mail: what was decided in the last week (what fell below the list, two days), newest first. */
  items(since: number, now = this.now()): P.MailTriageItem[] {
    const below = Math.max(since, now - MAIL_TRIAGE.belowDays * DAY);
    const rows = this.hub.store.all<Row>(
      `SELECT t.*, m.thread_id AS tid, m.from_addr, m.from_name, m.subject, m.preview, m.received_at, m.seen, m.seen_local
       FROM mail_triage t JOIN mail_message m ON m.id = t.message_id
       WHERE t.decision != 'silent' AND t.created_at >= ? AND (t.decision != 'drop' OR t.created_at >= ?)
       ORDER BY t.created_at DESC LIMIT 500`,
      since,
      below,
    );
    const who = this.hub.store.whoIs([...new Set(rows.map((r) => lc(r.from_addr)).filter(Boolean))]);
    const tiersAt = this.deps?.store.tiersAt() ?? 0;
    return rows.map((r) => itemOf(r, who.get(lc(r.from_addr)), tiersAt));
  }

  /** A thread's newest decision, for its view. */
  private latest(threadId: string): P.MailTriageItem | null {
    const r = this.hub.store.one<Row>(
      `SELECT t.*, m.thread_id AS tid, m.from_addr, m.from_name, m.subject, m.preview, m.received_at, m.seen, m.seen_local
       FROM mail_triage t JOIN mail_message m ON m.id = t.message_id WHERE m.thread_id = ? AND t.decision != 'silent' ORDER BY m.received_at DESC, m.id DESC LIMIT 1`,
      threadId,
    );
    if (!r) return null;
    return itemOf(r, this.hub.store.whoIs([lc(r.from_addr)]).get(lc(r.from_addr)), this.deps?.store.tiersAt() ?? 0);
  }

  // ---------------------------------------------------------- names, for what was learned in words (votes.ts namer)

  private threadName(id: string): string | null {
    if (!id.startsWith('mth_')) return null;
    const t = this.hub.store.one<{ subject: string }>('SELECT subject FROM mail_thread WHERE id = ?', id);
    return t ? `the mail “${bareSubject(t.subject)}”` : 'a mail thread';
  }

  private accountName(id: string): string | null {
    const a = this.hub.store.account(id);
    return a ? `your mail at ${a.address ?? a.label}` : null;
  }

  // ---------------------------------------------------------- gone

  /** Messages the server no longer has: their decisions go, unless you voted on one (it is still learned from). */
  private forget(ids: string[]) {
    if (!ids.length) return;
    for (const id of ids) {
      const t = this.waiting.get(id);
      if (t) clearTimeout(t), this.waiting.delete(id);
    }
    this.hub.store.db.query('DELETE FROM mail_triage WHERE feedback IS NULL AND alert_mark IS NULL AND message_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
  }

  /** An account's mail went (§14 Q6): its decisions too; a vote keeps its facts, not its words. */
  private forgetAccount(accountId: string) {
    const db = this.hub.store.db;
    db.query('DELETE FROM mail_triage WHERE account_id = ? AND feedback IS NULL AND alert_mark IS NULL').run(accountId);
    db.query('UPDATE mail_triage SET words = NULL WHERE account_id = ?').run(accountId);
  }
}

/** Soft format prior for email in the physical value engine (direct | group | automated | newsletter). */
function mailKindOf(m: Row, t: Row, self: Set<string>): MailKind {
  const labels = json<string[]>(m.labels, []);
  const bulk = json<{ listId?: string | null; unsubscribe?: string | null; precedence?: string | null; autoSubmitted?: string | null } | null>(m.bulk, null);
  const isNewsletterLabel = labels.some((l) => /newsletter|promotions/i.test(l));
  const local = lc(m.from_addr).split('@')[0] ?? '';
  const isAutoAddr = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|notify|alerts?|security|billing|support|accounts?|mailer-daemon|postmaster|bounces?)(?:$|[-_.+])/i.test(local);
  if (m.class === 'bulk') {
    if (isNewsletterLabel) return 'newsletter';
    if (isAutoAddr || (bulk?.autoSubmitted && bulk.autoSubmitted.toLowerCase() !== 'no') || m.class_why === 'automated') {
      return 'automated';
    }
    if (bulk?.unsubscribe || bulk?.listId || m.class_why === 'list' || m.class_why === 'category') {
      return 'newsletter';
    }
    return 'automated';
  }
  const others = json<{ e?: string }[]>(t.participants, []).filter((p) => p.e && !self.has(lc(p.e))).length;
  const toCount = json<{ email?: string }[]>(m.to_json, []).length;
  const ccCount = json<{ email?: string }[]>(m.cc_json, []).length;
  if (m.addressed === 'to' && others <= 1 && ccCount === 0) return 'direct';
  if (m.addressed === 'to' && toCount <= 2 && ccCount <= 1 && others <= 3) return 'direct';
  return 'group';
}

/** Approximate unified content scores from cached mail_sort.answers ([code, act, record, personal, promo]). */
function scoresFromSortAnswers(answers: number[] | null): MailContentScores | null {
  if (!answers || answers.length < 5) return null;
  const [code, act, record, personal, promo] = answers;
  if ([code, act, record, personal, promo].some((x) => typeof x !== 'number')) return null;
  return {
    stopNow: code >= 0.7 ? 0.9 : 0.02,
    actionOrInvite: Math.max(act, personal * 0.9),
    interesting: Math.max(personal, act * 0.75) * (1 - 0.5 * promo) * (1 - 0.6 * record),
  };
}

const normalizeUrl = (u: string) => u.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
const normalizeTitle = (s: string) =>
  s
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\(#\d+\)/g, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .toLowerCase();

/** Their person, else their identity, else the identity their address would have: as chat keys an author. */
function authorOf(s: Pick<MailSender, 'personId' | 'identityId'> | null, address: string | null): string | null {
  return s?.personId ?? s?.identityId ?? (address ? hubId('idn', 'email', address) : null);
}

/** A decision as the app sees it. A 'drop' given since the tiers is the mark "less like this"; an older feedback is a vote from before them. */
function view(t: Row, tiersAt: number): P.TriageView {
  const probs = json<Partial<P.TriageProbs> | null>(t.probs, null);
  const less = t.feedback === 'drop' && (t.feedback_at ?? 0) >= tiersAt;
  const alert = t.alert_mark != null ? !!t.alert_mark : undefined;
  const marks: P.TriageMarks = { ...(alert !== undefined ? { alert } : {}), ...(less ? { less: true } : {}) };
  const loud = t.loud_view ? loudViewOf(t.loud_view) : null;
  const reasons = json<string[]>(t.reasons, []).map(storedReason);
  // Older decisions appended the hold reason, even for tiers that never notify.
  const last = reasons.at(-1);
  if (!t.delivered && last && (last.endsWith(': no notification') || last === 'Already notified via Notices')) {
    reasons.pop();
    if (canNotify(t.decision, loud?.live ?? t.decision === 'quiet')) reasons.unshift(last);
  }
  return {
    decision: t.decision,
    delivered: !!t.delivered,
    score: t.score ?? null,
    reasons,
    decidedBy: t.decided_by,
    feedback: less ? null : (t.feedback ?? null),
    // Chances from before the tiers were three others.
    probs: probs && typeof probs.important === 'number' && typeof probs.alert === 'number' ? { alert: probs.alert, important: probs.important } : null,
    ...(loud ? { loudness: loud.loudness } : {}),
    ...(Object.keys(marks).length ? { marks } : {}),
  };
}

function itemOf(r: Row, who: { identityId: string; personId: string | null } | undefined, tiersAt: number): P.MailTriageItem {
  return {
    kind: 'mail',
    id: r.message_id,
    threadId: r.tid,
    accountId: r.account_id,
    from: { name: r.from_name ?? null, email: r.from_addr ?? '', ...(who ? { identityId: who.identityId, ...(who.personId ? { personId: who.personId } : {}) } : {}) },
    subject: r.subject ?? '',
    preview: r.preview ?? null,
    ts: r.received_at,
    unread: !r.seen && !r.seen_local,
    triage: view(r, tiersAt),
  };
}

const TRIAGES = new WeakMap<MailHub, MailTriage>();

/** The hub's mail triage; null on a hub made without this router. */
export function mailTriage(hub: MailHub | null | undefined): MailTriage | null {
  return (hub && TRIAGES.get(hub)) ?? null;
}

const ok = (x: unknown = { ok: true }) => Response.json(x);
const bad = (error: string, status = 400) => Response.json({ error }, { status });

/** Slice 9: triage and notifications. */
export const triageRoutes: MailRouter = (hub) => {
  const t = new MailTriage(hub);
  TRIAGES.set(hub, t);
  hub.stopping.push(() => t.stop());
  return [
    {
      // The Triage board's mail (?since=<ms>, else the last week).
      method: 'GET',
      path: /^\/api\/mail\/triage$/,
      handle: ({ url }) => {
        const since = Number(url.searchParams.get('since')) || Date.now() - MAIL_TRIAGE.boardDays * DAY;
        return ok({ items: t.items(since) } satisfies P.MailTriagePage);
      },
    },
    {
      // { alert: true | false | null, less: true | false | null }, as /api/messages/:id/feedback takes; { vote: 'down' | 'up' } legacy.
      method: 'POST',
      path: /^\/api\/mail\/triage\/([\w-]+)\/vote$/,
      handle: async ({ params, body }) => {
        const b = await body<{ alert?: unknown; less?: unknown; vote?: unknown }>();
        const marks: P.TriageMarks = {};
        if (typeof b.alert === 'boolean' || b.alert === null) marks.alert = b.alert;
        if (typeof b.less === 'boolean' || b.less === null) marks.less = b.less === null ? false : b.less;
        if (marks.alert === undefined && marks.less === undefined) {
          if (b.vote === 'down') marks.less = true;
          else if (b.vote === 'up') marks.alert = true;
        }
        if (marks.alert === undefined && marks.less === undefined) return bad('Say alert: true, false or null, or less: true or false');
        const votes = t.votes;
        try {
          if (votes) {
            const r = votes.mark(params[0], marks, undefined, { defer: true });
            votes.onMark?.(params[0], marks);
            return ok(r);
          }
          return ok({ marks: t.mark(params[0], marks) ?? {} });
        } catch (e) {
          return bad((e as Error).message, 409);
        }
      },
    },
  ];
};
