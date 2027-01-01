/**
 * Mail in the one-list inbox (docs/mail.md, docs/mail-design.md §10): which threads it lists, and how much each needs
 * you, by the chat inbox's own formula (attention.ts), so "Sam wrote to you; not answered yet" and "you usually reply
 * to Sam within an hour" read the same for mail as for a chat.
 *
 * **Listed** (mail_thread.listed): a thread from a person (classify.ts), not muted, in Inbox, and unread, or you owe a
 * reply, or its last message is under a week old, or you opened it in the last two days (MAIL_INBOX). A thread from a
 * sender nobody knows (§4's rule 11) also needs triage to rate it Active or above (§14 Q4): `MailAttention.triage`,
 * which says no until slice 9 plugs its rating in (mail a sync found is rated too, quietly: triage.ts `sweep`).
 * Archiving it (it leaves Inbox) takes it out.
 *
 * **The score**: each listed thread's messages fold with attention.ts's `foldMessage` (you and one other is `direct`,
 * else a `group` of everyone on it; you in To is a mention; a reply to one of yours replies to you), and
 * `scoreConversation` scores it. How you answer the author is their mail and chat tallies summed. An email is answered
 * more slowly than a chat, so a turn by mail stays owed for two weeks (MAIL_WINDOW), not three days, and weighs what
 * mail's own owed table says (owed.ts DEFAULT_MAIL_OWED_TABLE, fitted on this hub's mail turns once a day). The views
 * go out as `AttentionView`s with `kind: 'mail'` in the same `attention` events as the chats', through
 * `Attention.inbox`. The learned order with mail (slice 10, ranker.ts) runs in shadow: each mail row gets its score
 * as the view's `shadow` and keeps its formula points, until DITHER_INBOX_MAIL=model sorts by it (docs/inbox.md, "Mail
 * in the learned order").
 *
 * Folding is from the start each time a thread changes: threads are short, and it keeps nothing to go stale.
 */
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { preferences } from '../preferences.ts';
import { inboxImportance, storedValue, type MessageValue } from '../value.ts';
import { decayed, EXPLORE_REASON } from '@dither-chat/protocol';
import type { InboxSource } from '../sources/types.ts';
import { ALERT_PIN, emptyTally, foldMessage, freshState, PIN_FOR, RESCORE_STEP, sameView, scoreConversation, sumTallies, type Attention, type AttentionSource, type ConvState, type FoldMessage, type Place, type ScoreInput, type Scored, type Settled, type Tally } from '../attention.ts';
import { whole } from '../slices.ts';
import type { Store } from '../store.ts';
import type { MailSide } from '../rank.ts';
import { foldMark } from '../replymarks.ts';
import { DEFAULT_MAIL_OWED_TABLE, fitOwedTable, MAIL_OWED_AGES, validTable, windowOf, type OwedTable, type OwedTurn } from '../owed.ts';
import { mailClassifier } from './classify.ts';
import { signInCode } from './codes.ts';
import type { MailHub } from './index.ts';
import type { MailRouter } from './routes.ts';
import { jobFailed } from '../errors.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * How long a turn by mail stays owed before it runs out unanswered: two weeks, not chat's three days (owed.ts
 * MAIL_OWED_AGES says why). Its own reply rates and its own owed table follow from it.
 */
export const MAIL_WINDOW = windowOf(DEFAULT_MAIL_OWED_TABLE);
/** In a group email, being in To counts as a direct mention only when at most this many people are in To (not a mass blast). */
export const MAIL_DIRECT_TO_MAX = 3;
/** Bumped when the fold changes meaning: every thread from a person folds again, in the background. 3: MAIL_DIRECT_TO_MAX. */
const FOLD_VERSION = 3;

/** When a thread from a person is in the one-list inbox (§10). */
export const MAIL_INBOX = {
  /** Its last message is newer than this. */
  recent: 7 * DAY,
  /** You opened it this recently. */
  opened: 2 * DAY,
  /** You owe a reply to a message no older than this (after that, owing weighs nothing: MAIL_WINDOW). */
  owed: MAIL_WINDOW,
  /** Unread, with its last message no older than this: a year of synced mail is not a year of inbox. */
  unread: 30 * DAY,
};
/** A send from here (the `sent` event) counts until Sent's copy, made about when it went, has come. */
const SENT_SLACK = 10 * MIN;
/** Time per flush for scoring what changed; the rest waits for the next. */
const BUDGET_MS = 15;

const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const has = (roles: string, role: string) => json<string[]>(roles, []).includes(role);

/** What triage (slice 9) knows of a message, for the fold: it notified about it, or its reasons say it asks a question. */
export interface MailTriageFacts {
  pushed: boolean;
  /** That notification was an alert. */
  alert?: boolean;
  /** Its importance, 0 to 1, when it notified. */
  importance?: number | null;
  value?: MessageValue | null;
  question: boolean;
  /** Its first reason, to say why it is where it is. */
  reason?: string | null;
}

class MailAttention implements AttentionSource {
  private views = new Map<string, P.AttentionView>();
  /** Threads whose messages changed: fold again, then score. */
  private refold = new Set<string>();
  /** Threads to score again. */
  private pending = new Set<string>();
  private chat: Store | null = null;
  /** The chat inbox's: its judge (ranker.ts) works out the learned order for mail rows too. */
  private attention: Attention | null = null;
  /** What an unanswered email weighs as it ages (owed.ts): fitted on this hub's mail turns once a day, else mail's default. */
  owedTable: OwedTable = DEFAULT_MAIL_OWED_TABLE;
  private now: () => number = Date.now;
  /** Whether any mail tally exists: chat's scoring asks nothing of mail until one does. */
  private tallies = false;
  /** The background fold's next step. */
  private timer: Timer | null = null;
  /** Cached check for whether mail_triage exists (only cached once true). */
  private hasTriage = false;
  /** The clock a flush's time budget is kept by, in ms (a test's stands in for it). */
  budgetClock: () => number = () => performance.now();

  /**
   * Slice 9's seam for §14 Q4: whether triage rates this thread (its latest message from someone else) Active or
   * above. A thread from a sender nobody knows reaches the one-list inbox only then. Until triage is built: no.
   */
  triage: (threadId: string) => boolean = () => false;
  /** Slice 9's seam for the fold: what triage decided on these messages (pushes, questions). */
  triageFacts: (messageIds: string[]) => Map<string, MailTriageFacts> = () => new Map();

  constructor(private hub: MailHub) {
    const s = hub.store;
    s.recomputed.push((id) => this.touch(id, true));
    hub.on('opened', (e) => this.touch(e.threadId, false));
    hub.on('read', (e) => e.threadIds.forEach((id) => this.touch(id, false)));
    // You answered from here: what you owed is paid now, before Sent's copy comes (a dry run reached nobody).
    hub.on('sent', (e) => {
      if (e.dryRun || !e.threadId || !s.thread(e.threadId)) return;
      s.db.query('INSERT INTO mail_feature (thread_id, sent_at) VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET sent_at = excluded.sent_at').run(e.threadId, this.now());
      this.touch(e.threadId, true);
    });
    hub.on('account', () => {
      for (const id of this.views.keys()) this.pending.add(id);
    });
    hub.on('override', (e) => e.threadId && this.touch(e.threadId, true));
    const version = s.one<{ value: string }>(`SELECT value FROM mail_setting WHERE key = 'attentionVersion'`)?.value;
    if (version !== String(FOLD_VERSION)) {
      // Folds from another version mean something else: each thread folds again (backfill), its tallies and turns with it.
      s.db.transaction(() => {
        s.db.exec('UPDATE mail_feature SET state = NULL, owed_since = NULL; DELETE FROM mail_author_feature; DELETE FROM mail_owed_turn;');
        s.db.query(`INSERT INTO mail_setting (key, value) VALUES ('attentionVersion', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(String(FOLD_VERSION));
        s.db.exec(`DELETE FROM mail_setting WHERE key = 'owedTable'`);
      })();
    }
    try {
      const t = JSON.parse(s.one<{ value: string }>(`SELECT value FROM mail_setting WHERE key = 'owedTable'`)?.value ?? 'null');
      if (validTable(t, MAIL_OWED_AGES) && t.rateEdges.join(',') === DEFAULT_MAIL_OWED_TABLE.rateEdges.join(',')) this.owedTable = t;
    } catch {
      // A table of another shape: the default until the next fit.
    }
    this.tallies = !!s.one('SELECT 1 FROM mail_author_feature LIMIT 1');
    s.threadExtras.push((r, v) => {
      if (r.class === 'personal') v.owedSince = s.one<{ o: number | null }>('SELECT owed_since AS o FROM mail_feature WHERE thread_id = ?', r.id)?.o ?? null;
    });
  }

  source(): InboxSource {
    return { id: 'mail', attention: this, tallies: (author) => this.mailTallies(author) };
  }

  /** Into the chat inbox: listed and sent with the conversations, author tallies summed both ways. */
  connect(chat: Store, attention: Attention, now: () => number = Date.now) {
    this.chat = chat;
    this.attention = attention;
    this.now = now;
    mailClassifier(this.hub)?.connect(chat);
    mailClassifier(this.hub)?.changed.push((c) => this.touch(c.threadId, true));
    this.later(1000);
  }

  private later(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.backfill();
    }, ms);
    this.timer.unref?.();
  }

  /** The hub stopped (MailHub.stopping). */
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Threads from a person folded before this existed (or never): in the background, so tallies cover all your mail. */
  private backfill() {
    let ids: string[];
    try {
      ids = this.hub.store.all<{ id: string }>(`SELECT t.id FROM mail_thread t LEFT JOIN mail_feature f ON f.thread_id = t.id WHERE t.class = 'personal' AND f.state IS NULL LIMIT 300`).map((r) => r.id);
      if (!ids.length) {
        // Every thread folded: the owed table, once a day, then a look again in an hour.
        if (this.owedDue(this.now())) {
          this.fitOwed();
          for (const id of this.views.keys()) this.pending.add(id);
        }
        this.later(HOUR);
        return;
      }
      this.hub.store.db.transaction(() => ids.forEach((id) => this.fold(id)))();
    } catch (e) {
      // A closed database (the hub stopping).
      console.warn(`mail attention: ${(e as Error)?.message ?? e}`);
      jobFailed('mail: attention', e);
      return;
    }
    // Their tallies may move what the listed rows say.
    for (const id of [...ids, ...this.views.keys()]) this.pending.add(id);
    if (ids.length === 300) this.later(20);
  }

  // ---------------------------------------------------------- the owed table (owed.ts)

  /** Every turn the folds closed, and those still open: what mail's owed table is fitted on. */
  owedTurns(): OwedTurn[] {
    const st = this.hub.store;
    const out = st
      .all<Row>('SELECT thread_id, shape, author_key, addressed, answered_at, timed, dismissed FROM mail_owed_turn')
      .map((r): OwedTurn => ({ conversationId: r.thread_id, shape: r.shape, authorKey: r.author_key, addressed: r.addressed, answeredAt: r.answered_at, timed: !!r.timed, ...(r.dismissed ? { dismissed: true } : {}) }));
    const open = st.all<Row>(
      `SELECT f.thread_id, json_extract(f.state, '$.turn.authorKey') AS author_key, json_extract(f.state, '$.turn.addressed') AS addressed, t.participants, t.account_id
       FROM mail_feature f JOIN mail_thread t ON t.id = f.thread_id WHERE t.class = 'personal' AND json_extract(f.state, '$.turn.addressed') IS NOT NULL`,
    );
    for (const r of open) out.push({ conversationId: r.thread_id, shape: this.place(r).shape, authorKey: r.author_key, addressed: r.addressed, answeredAt: null, timed: true });
    return out;
  }

  /** Fit mail's owed table on this hub's mail turns, keep it, and use it. */
  fitOwed(now = this.now()): OwedTable {
    const t = fitOwedTable(this.owedTurns(), { now, prior: DEFAULT_MAIL_OWED_TABLE });
    this.owedTable = t;
    this.hub.store.db.query(`INSERT INTO mail_setting (key, value) VALUES ('owedTable', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(t));
    return t;
  }

  private owedDue(now: number) {
    return this.owedTable.fittedAt === null || now - this.owedTable.fittedAt >= DAY;
  }

  /** A reply mark on this thread changed: fold it again at the next flush. */
  marked(threadId: string) {
    this.touch(threadId, true);
  }

  private touch(threadId: string, refold: boolean) {
    if (refold) this.refold.add(threadId);
    this.pending.add(threadId);
  }

  // ---------------------------------------------------------- the fold

  /** Who is on it besides you: you and one other is a direct conversation. */
  private place(t: Row): Place {
    const self = this.hub.store.selfAddresses(t.account_id);
    const others = json<{ e: string }[]>(t.participants, []).filter((p) => p.e && !self.has(p.e)).length;
    return others <= 1 ? { shape: 'direct', members: 2, window: MAIL_WINDOW } : { shape: 'group', members: others + 1, window: MAIL_WINDOW };
  }

  /** Fold a thread's messages from the start; only a thread from a person is folded. */
  fold(threadId: string): ConvState | null {
    const db = this.hub.store.db;
    const t = this.hub.store.thread(threadId);
    if (!t || t.class !== 'personal') {
      if (t) db.query('UPDATE mail_feature SET state = NULL, owed_since = NULL WHERE thread_id = ?').run(threadId);
      db.query('DELETE FROM mail_author_feature WHERE thread_id = ?').run(threadId);
      db.query('DELETE FROM mail_owed_turn WHERE thread_id = ?').run(threadId);
      return null;
    }
    const ms = this.hub.store.all(`SELECT id, received_at, from_addr, addressed, draft, in_reply_to, message_id_hdr, class, json_array_length(to_json) AS to_count FROM mail_message WHERE thread_id = ? ORDER BY received_at, id`, threadId);
    const feature = this.hub.store.one<{ sent_at: number | null }>('SELECT sent_at FROM mail_feature WHERE thread_id = ?', threadId);
    const mine = ms.filter((m) => m.addressed === 'self' && !m.draft);
    const mineIds = new Set(mine.map((m) => m.message_id_hdr).filter(Boolean));
    const facts = this.triageFacts(ms.map((m) => m.id));
    // Your reply marks (replymarks.ts): "No reply needed" settles, "Reply needed" holds, as in a chat.
    const marks = new Map(
      this.hub.store
        .all<{ message_id: string; v: string }>(`SELECT message_id, mark || ':' || at AS v FROM reply_mark WHERE target_kind = 'mail' AND conversation_id = ? AND undone_at IS NULL`, threadId)
        .map((r) => [r.message_id, r.v]),
    );
    const place = this.place(t);
    const list: FoldMessage[] = ms
      .filter((m) => !m.draft)
      .map((m) => ({
        id: m.id,
        ts: m.received_at,
        author: lc(m.from_addr) || null,
        authorKey: lc(m.from_addr) || null,
        mine: m.addressed === 'self',
        // Mail from a machine in a thread from a person (an auto-reply) owes nothing.
        bot: m.class === 'bulk',
        mentionsMe: m.addressed === 'to' && (place.shape === 'direct' || (m.to_count ?? 1) <= MAIL_DIRECT_TO_MAX),
        repliesToMe: !!m.in_reply_to && mineIds.has(m.in_reply_to),
        question: !!facts.get(m.id)?.question,
        pushed: !!facts.get(m.id)?.pushed,
        ignore: false,
        ...foldMark(marks.get(m.id)),
      }));
    const sentAt = feature?.sent_at ?? null;
    if (sentAt && !mine.some((m) => m.received_at >= sentAt - SENT_SLACK)) {
      list.push({ id: `sent:${threadId}`, ts: sentAt, author: null, authorKey: null, mine: true, bot: false, mentionsMe: false, repliesToMe: false, question: false, pushed: false, ignore: false });
      list.sort((a, b) => a.ts - b.ts);
    }
    const s = freshState();
    const authors = new Map<string, Tally>();
    const tallyOf = (key: string) => authors.get(key) ?? authors.set(key, emptyTally()).get(key)!;
    const turns: Settled[] = [];
    for (const m of list) foldMessage(s, tallyOf, m, place, (x) => turns.push(x));
    const owed = s.turn?.addressed ?? null;
    db.transaction(() => {
      db.query('INSERT INTO mail_feature (thread_id, state, owed_since) VALUES (?, ?, ?) ON CONFLICT (thread_id) DO UPDATE SET state = excluded.state, owed_since = excluded.owed_since').run(threadId, JSON.stringify(s), owed);
      db.query('DELETE FROM mail_author_feature WHERE thread_id = ?').run(threadId);
      const put = db.query('INSERT INTO mail_author_feature (thread_id, author_key, tally) VALUES (?, ?, ?)');
      for (const [key, tally] of authors) put.run(threadId, key, JSON.stringify(tally));
      db.query('DELETE FROM mail_owed_turn WHERE thread_id = ?').run(threadId);
      const turn = db.query('INSERT OR REPLACE INTO mail_owed_turn (thread_id, addressed, shape, author_key, answered_at, timed, dismissed) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const x of turns) turn.run(threadId, x.addressed, place.shape, x.authorKey, x.answeredAt, x.timed ? 1 : 0, x.dismissed ? 1 : 0);
    })();
    if (authors.size) this.tallies = true;
    return s;
  }

  // ---------------------------------------------------------- tallies, both ways

  /** The email identities of a person (or the address itself): whose mail tallies count for them. */
  private addressesOfPerson(personId: string): string[] {
    return this.hub.store.all<{ native_id: string }>(`SELECT native_id FROM identity WHERE person_id = ? AND network = 'email'`, personId).map((r) => r.native_id);
  }

  /** For chat's scoring: how you answer this person by mail (inbox sources). */
  private mailTallies(authorKey: string): Tally[] {
    if (!this.tallies || !authorKey.startsWith('per_')) return [];
    const addrs = this.addressesOfPerson(authorKey);
    if (!addrs.length) return [];
    return this.hub.store.all<{ tally: string }>('SELECT tally FROM mail_author_feature WHERE author_key IN (SELECT value FROM json_each(?))', JSON.stringify(addrs)).map((r) => JSON.parse(r.tally));
  }

  /** The person behind an address, if any, and their name. */
  private who(address: string): { personId: string | null; name: string | null } {
    if (!this.chat) return { personId: null, name: null };
    const r = this.hub.store.one<{ person_id: string | null; name: string | null }>(
      `SELECT i.person_id, COALESCE(p.name, i.display_name) AS name FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.network = 'email' AND i.native_id = ?`,
      address,
    );
    return { personId: r?.person_id ?? null, name: r?.name ?? null };
  }

  /** How you answer this correspondent: every thread of theirs by mail, and their chats once you merged them. */
  private authorTally(address: string, now: number): Tally {
    const { personId } = this.who(address);
    const addrs = personId ? [...new Set([address, ...this.addressesOfPerson(personId)])] : [address];
    const mail = this.hub.store.all<{ tally: string }>('SELECT tally FROM mail_author_feature WHERE author_key IN (SELECT value FROM json_each(?))', JSON.stringify(addrs)).map((r) => JSON.parse(r.tally) as Tally);
    let chat: Tally[] = [];
    if (personId && this.chat) {
      // Chat keys its tallies by the author's person, else the identity (attention.ts fold).
      const keys = [personId, ...this.hub.store.all<{ id: string }>(`SELECT id FROM identity WHERE person_id = ? AND network != 'email'`, personId).map((r) => r.id)];
      chat = this.hub.store.all<{ tally: string }>('SELECT tally FROM conv_author_feature WHERE author_key IN (SELECT value FROM json_each(?))', JSON.stringify(keys)).map((r) => JSON.parse(r.tally));
    }
    return sumTallies([...mail, ...chat], now);
  }

  private nameOf(address: string | null, t: Row): string | null {
    if (!address) return null;
    const w = this.who(address);
    if (w.name) return w.name;
    const p = json<{ e: string; n: string | null }[]>(t.participants, []).find((x) => x.e === address);
    return p?.n ?? address;
  }

  // ---------------------------------------------------------- listing and the score

  private hasTriageTable(): boolean {
    if (!this.hasTriage) {
      this.hasTriage = !!this.hub.store.one(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_triage'`);
    }
    return this.hasTriage;
  }

  private latestTriage(threadId: string): {
    messageId: string;
    delivered: boolean;
    decision: string;
    level: string | null;
    score: number | null;
    reasons: string[];
    receivedAt: number;
    loudView: { messageValue?: MessageValue; band?: string; reasons?: { text: string; by: number }[]; shadowVal?: { estMin?: number; endorsedMin?: number; band?: string } } | null;
  } | null {
    if (!this.hasTriageTable()) return null;
    const r = this.hub.store.one<Row>(
      `SELECT t.message_id, t.delivered, t.decision, t.level, t.score, t.reasons, t.loud_view, m.received_at, m.subject
       FROM mail_triage t
       JOIN mail_message m ON m.id = t.message_id
       WHERE t.thread_id = ?
       ORDER BY m.received_at DESC, m.id DESC LIMIT 1`,
      threadId,
    );
    // Withheld codes stay listed, but have no remaining time value or alert priority.
    if (!r || (!r.delivered && signInCode(r.subject))) return null;
    return {
      messageId: r.message_id,
      delivered: !!r.delivered,
      decision: r.decision,
      level: r.level ?? null,
      score: typeof r.score === 'number' ? r.score : null,
      reasons: json<string[]>(r.reasons, []),
      receivedAt: r.received_at,
      loudView: r.loud_view ? json(r.loud_view, null) : null,
    };
  }

  /** Whether the one-list inbox lists it (§10), as of `now`. */
  isListed(t: Row, owedSince: number | null, unknown: boolean, now: number): boolean {
    if (t.muted || !has(t.roles, 'inbox')) return false;
    const bulk = t.class === 'bulk';
    if (t.class === 'personal') {
      if (unknown && !this.triage(t.id)) return false;
    } else if (bulk) {
      // Automated invites and regularly-read newsletters join the unified inbox when the physical value engine
      // rates them inbox/show/sound (`this.triage(t.id)`). Low-value bulk stays in Mail -> Updates.
      if (!this.triage(t.id)) return false;
    } else {
      return false;
    }
    const acc = this.hub.store.account(t.account_id);
    if (!acc || acc.hidden) return false;
    const W = MAIL_INBOX;
    if (bulk) return (t.unread > 0 && now - t.last_at <= W.unread) || (!!t.opened_at && now - t.opened_at <= W.opened);
    return (t.unread > 0 && now - t.last_at <= W.unread) || (owedSince !== null && now - owedSince <= W.owed) || now - t.last_at <= W.recent || (!!t.opened_at && now - t.opened_at <= W.opened);
  }

  /** The formula's input for a thread, or null when it is not listed. */
  input(threadId: string, now: number): (ScoreInput & { listed: true; thread: Row; latest: ReturnType<MailAttention['latestTriage']> }) | null {
    const t = this.hub.store.thread(threadId);
    if (!t) return null;
    let f = this.hub.store.one<{ state: string | null; owed_since: number | null; unknown: number }>('SELECT state, owed_since, unknown FROM mail_feature WHERE thread_id = ?', threadId);
    if (t.class === 'personal' && !f?.state) {
      this.fold(threadId);
      f = this.hub.store.one('SELECT state, owed_since, unknown FROM mail_feature WHERE thread_id = ?', threadId);
    }
    if (!this.isListed(t, f?.owed_since ?? null, !!f?.unknown, now)) return null;
    const state: ConvState = f?.state ? JSON.parse(f.state) : freshState();
    const place = this.place(t);
    const unread = this.hub.store.all<{ addressed: string; id: string; to_count: number | null }>(`SELECT id, addressed, json_array_length(to_json) AS to_count FROM mail_message WHERE thread_id = ? AND seen = 0 AND seen_local = 0 AND draft = 0 AND addressed != 'self'`, threadId);
    const turn = state.turn?.addressed != null ? state.turn : null;
    const other = turn?.author ?? this.lastOther(threadId);
    const last = this.latestTriage(threadId);
    const latest = last && unread.some((m) => m.id === last.messageId) ? last : null;
    if (latest) latest.loudView = this.attention?.preferenceView(latest.messageId, now) ?? latest.loudView;
    const sv = latest?.loudView?.shadowVal;
    const valueEndorsed = typeof sv?.endorsedMin === 'number' && sv.endorsedMin > 0 ? sv.endorsedMin : null;
    // Triage notified you about a message you have not read (slice 9), and you have not swiped that away since.
    const told = state.lastPush && unread.some((m) => m.id === state.lastPush!.id) ? this.triageFacts([state.lastPush.id]).get(state.lastPush.id) : null;
    const dismissedAt = this.hub.store.one<{ at: number | null }>('SELECT MAX(dismissed_at) AS at FROM notification WHERE conversation_id = ?', threadId)?.at ?? 0;
    const seen = !!told?.pushed && dismissedAt >= state.lastPush!.ts;
    let push = seen ? null : told;
    if (push && state.lastPush) {
      const fresh = state.lastPush.id === latest?.messageId ? latest.loudView?.messageValue :
        this.attention?.preferenceView(state.lastPush.id, now)?.messageValue;
      if (fresh) push = { ...push, value: fresh };
    }
    let pushTs = state.lastPush?.ts ?? 0;
    // Bulk threads skip the fold. A rating alone does not mean the hub sent a notification.
    if (!push && t.class === 'bulk' && latest?.delivered && dismissedAt < latest.receivedAt) {
      push = {
        pushed: true,
        alert: latest.decision === 'push',
        value: storedValue(latest.loudView?.messageValue),
        importance: latest.score,
        question: false,
        reason: latest.loudView?.reasons?.[0]?.text ?? latest.reasons[0] ?? null,
      };
      pushTs = latest.receivedAt;
    }
    return {
      listed: true,
      thread: t,
      latest,
      now,
      shape: place.shape,
      members: place.members,
      lastMessageAt: t.last_at,
      state,
      author: (turn?.authorKey ?? other) ? this.authorTally((turn?.authorKey ?? other)!, now) : null,
      authorName: this.nameOf(other, t),
      unread: unread.length,
      mentions: unread.filter((m) => m.addressed === 'to' && (place.shape === 'direct' || (m.to_count ?? 1) <= MAIL_DIRECT_TO_MAX)).length,
      pinged: push?.pushed && push.alert ? (push.reason ?? 'a message you have not read') : null,
      alerted: !!push?.pushed && !!push.alert && now - pushTs <= PIN_FOR,
      affinity: latest?.loudView?.messageValue?.preference ?? Math.tanh(preferences(this.hub.store.db).estimate({
        chat: threadId, place: t.account_id, person: other ? this.who(lc(other)).personId ?? hubId('idn', 'email', lc(other)) : undefined,
        sender: other ? hubId('idn', 'email', lc(other)) : undefined,
      }, now).mean),
      importance: push?.pushed ? (push.value ? inboxImportance(push.value, now - pushTs) : push.importance ?? null) : null,
      muted: null,
      // You were here: opened_at (MailStore.opened), and the time spent there once something counts it.
      usage: t.opened_at ? { score: (t.opened_ms ?? 0) / 1000, visitScore: 1, at: t.opened_at, lastVisit: t.opened_at } : null,
      judged: null,
      // Mail's own: two weeks, its own reply rates (MAIL_WINDOW).
      owedTable: this.owedTable,
      ...(valueEndorsed !== null ? { valueEndorsed } : {}),
    };
  }

  private lastOther(threadId: string): string | null {
    return this.hub.store.one<{ a: string }>(`SELECT from_addr AS a FROM mail_message WHERE thread_id = ? AND addressed != 'self' AND from_addr IS NOT NULL ORDER BY received_at DESC, id DESC LIMIT 1`, threadId)?.a ?? null;
  }

  /** What the learned order reads of a thread besides the formula's input (rank.ts MailFacts): metadata only. */
  mailSide(t: Row): MailSide {
    const last = this.hub.store.one<{ addressed: string; a: string | null }>(
      `SELECT addressed, from_addr AS a FROM mail_message WHERE thread_id = ? AND addressed != 'self' AND draft = 0 ORDER BY received_at DESC, id DESC LIMIT 1`,
      t.id,
    );
    const unknown = !!this.hub.store.one<{ u: number }>('SELECT unknown AS u FROM mail_feature WHERE thread_id = ?', t.id)?.u;
    const addressed = last ? (last.addressed === 'to' || last.addressed === 'cc' ? last.addressed : 'hidden') : null;
    const persons = this.chat
      ? [
          ...new Set(
            this.hub.store
              .all<{ k: string }>(
                `SELECT COALESCE(i.person_id, i.id) AS k
                 FROM mail_party p
                 JOIN identity i ON i.network = 'email' AND i.native_id = p.address
                 WHERE p.thread_id = ? AND (i.person_id IS NOT NULL OR p.sent > 0)`,
                t.id,
              )
              .map((r) => r.k),
          ),
        ]
      : [];
    return {
      addressed,
      unknown,
      flagged: !!t.flagged,
      account: this.hub.store.account(t.account_id)?.kind ?? 'imap',
      person: last?.a ? this.who(lc(last.a)).personId : null,
      ...(persons.length ? { persons } : {}),
    };
  }

  private compute(threadId: string, now: number): P.AttentionView | null {
    const x = this.input(threadId, now);
    if (!x) return null;
    const s = scoreConversation(x);
    // The learned order: in shadow, its score beside the formula's; once it sorts (DITHER_INBOX_MAIL=model), the score.
    const judge = this.attention?.judge;
    const side = judge?.rank || judge?.shadow ? this.mailSide(x.thread) : null;
    const r = side ? (judge?.rank?.(threadId, x, s, side) ?? null) : null;
    const shadow = side ? (judge?.shadow?.(threadId, x, s, side) ?? null) : null;
    let baseScore = r ? r.score : s.score;
    let needs = s.needs;
    const reasons = r?.reason ? (r.reason === EXPLORE_REASON ? [r.reason, ...s.reasons.slice(0, 3)] : [...s.reasons.slice(0, 3), r.reason]) : [...s.reasons];
    const sv = x.latest?.loudView?.shadowVal;
    const rating = sv?.band ?? (x.latest?.decision === 'push' ? 'sound' : x.latest?.decision === 'quiet' ? 'show' : x.latest?.decision === 'digest' ? 'inbox' : null);
    // A withheld invitation still merits an inbox row, without the extra weight of a notification.
    const band = !x.latest?.delivered && (rating === 'sound' || rating === 'show') ? 'inbox' : rating;
    if (x.thread.class === 'bulk' && band && band !== 'unread') {
      const endorsed = Math.max(0, sv?.endorsedMin ?? 0);
      const decay = 2 ** (-Math.max(0, now - x.thread.last_at) / (5 * DAY));
      const value = storedValue(x.latest?.loudView?.messageValue);
      // A delivered invitation gets the same unread importance points as personal mail.
      const phys = value ? 18 + 35 * inboxImportance(value, now - x.latest!.receivedAt) + 25 * (x.importance ?? 0) :
        (band === 'sound' ? 75 + Math.min(20, endorsed * 3) : band === 'show' ? 42 + Math.min(24, endorsed * 6) : 18 + Math.min(24, endorsed * 8)) *
        (0.35 + 0.65 * decay);
      baseScore = Math.max(baseScore, Math.round(phys * 10) / 10);
      needs = true;
      const why = x.latest?.loudView?.reasons?.[0]?.text ?? x.latest?.reasons[0];
      if (why && !reasons.includes(why)) reasons.unshift(why);
    }
    let estMin: number | null = null;
    if (needs || x.unread > 0) {
      if (typeof sv?.estMin === 'number' && sv.estMin > 0) {
        estMin = Math.max(0.1, Math.round(sv.estMin * 10) / 10);
      } else if (this.attention?.hasScores) {
        const pReply = s.owed?.held ? 1 : s.needsReply !== null ? s.needsReply : s.owedSince !== null ? (s.owed?.chance ?? 0.5) : 0;
        const est = this.attention.estimateTime(threadId, 'mail', x.state.turn?.authorKey ?? null, { unread: x.unread, owed: s.owedSince !== null, pReply }, now);
        estMin = Math.max(0.1, Math.round(est.expectedMin * 10) / 10);
      }
    }
    // An alert you have not seen comes before everything (attention.ts).
    // Mail's chance is the owed table's alone: its turns are not in the chat model (needsreply.ts).
    return {
      id: threadId,
      kind: 'mail',
      score: baseScore + (x.alerted ? ALERT_PIN : 0),
      ...(shadow !== null ? { shadow: shadow + (x.alerted ? ALERT_PIN : 0) } : {}),
      needs,
      reasons: reasons.slice(0, 4),
      owedSince: s.owedSince,
      ...(s.owed?.held ? { replyMark: 'needs' as const } : {}),
      ...(s.needsReply !== null ? { needsReply: s.needsReply } : {}),
      ...(estMin !== null ? { estMin } : {}),
      at: now,
    };
  }

  /** Threads that may be listed now: the SQL side of isListed, so a year of mail is not read every few minutes. */
  candidates(now: number): string[] {
    const W = MAIL_INBOX;
    const minLast = Math.min(now - W.unread, now - W.recent);
    // UNION ALL + JS dedup lets SQLite use each arm's partial index instead of sort-merging full scans of mail_thread.
    const bulkArm = this.hasTriageTable()
      ? `UNION ALL
       SELECT t.id FROM mail_thread t
       WHERE t.class = 'bulk' AND t.muted = 0
         AND ((t.unread > 0 AND t.last_at >= ?2) OR t.opened_at >= ?4)
         AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')
         AND EXISTS (SELECT 1 FROM mail_triage mt WHERE mt.thread_id = t.id AND mt.decision IN ('push', 'quiet', 'digest'))`
      : '';
    const rows = this.hub.store.all<{ id: string }>(
      `SELECT t.id FROM mail_thread t
       WHERE t.class = 'personal' AND t.muted = 0 AND t.last_at >= ?1
         AND ((t.unread > 0 AND t.last_at >= ?2) OR t.last_at >= ?3)
         AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')
       UNION ALL
       SELECT t.id FROM mail_thread t
       WHERE t.class = 'personal' AND t.muted = 0 AND t.opened_at >= ?4
         AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')
       UNION ALL
       SELECT f.thread_id AS id FROM mail_feature f
       JOIN mail_thread t ON t.id = f.thread_id
       WHERE f.owed_since >= ?5 AND t.class = 'personal' AND t.muted = 0
         AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')
       ${bulkArm}`,
      minLast,
      now - W.unread,
      now - W.recent,
      now - W.opened,
      now - W.owed,
    );
    return [...new Set(rows.map((r) => r.id))];
  }

  // ---------------------------------------------------------- AttentionSource

  *rescoreSteps(now: number, all: boolean): Generator<number, { items: P.AttentionView[]; removed: string[] }> {
    const items: P.AttentionView[] = [];
    const removed: string[] = [];
    if (!all && !this.pending.size && !this.refold.size) return { items, removed };
    const ids = all ? new Set([...this.views.keys(), ...this.candidates(now), ...this.pending, ...this.refold]) : new Set([...this.pending, ...this.refold]);
    if (all) yield 1;
    const start = this.budgetClock();
    // Out of time: the rest waits for the next flush. At least one step each, however slow the machine is.
    let steps = 0;
    const outOfTime = () => !all && steps > 0 && this.budgetClock() - start > BUDGET_MS;
    const listed = new Map<string, boolean>();
    // Folded first: how you answer someone counts every thread of theirs, so none is scored on tallies not made yet.
    let refolded = false;
    for (const id of ids) {
      if (!this.refold.has(id)) continue;
      if (outOfTime()) break;
      this.refold.delete(id);
      this.fold(id);
      refolded = true;
      steps++;
      if (all && steps % RESCORE_STEP === 0) yield RESCORE_STEP;
    }
    for (const id of ids) {
      if (this.refold.has(id)) continue;
      if (outOfTime()) break;
      this.pending.delete(id);
      steps++;
      const v = this.compute(id, now);
      const prev = this.views.get(id);
      listed.set(id, !!v);
      if (!v) {
        if (prev) {
          this.views.delete(id);
          removed.push(id);
        }
      } else if (!prev || !sameView(prev, v)) {
        this.views.set(id, v);
        items.push(v);
      }
      if (all && steps % RESCORE_STEP === 0) yield RESCORE_STEP;
    }
    // A thread merged into another goes without a recompute of its own.
    if (refolded && this.views.size) {
      const gone = this.hub.store.all<{ id: string }>('SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM mail_thread)', JSON.stringify([...this.views.keys()]));
      for (const g of gone) if (this.views.delete(g.id)) removed.push(g.id);
    }
    this.keepListed(listed);
    return { items, removed };
  }

  rescore(now: number, all: boolean): { items: P.AttentionView[]; removed: string[] } {
    return whole(this.rescoreSteps(now, all));
  }

  /** mail_thread.listed follows, so the bootstrap's window carries every listed thread. */
  private keepListed(listed: Map<string, boolean>) {
    if (!listed.size) return;
    const st = this.hub.store;
    const was = new Map(st.all<{ id: string; listed: number }>('SELECT id, listed FROM mail_thread WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify([...listed.keys()])).map((r) => [r.id, !!r.listed]));
    const set = st.db.query('UPDATE mail_thread SET listed = ? WHERE id = ?');
    st.db.transaction(() => {
      for (const [id, on] of listed) {
        if (!was.has(id) || was.get(id) === on) continue;
        set.run(on ? 1 : 0, id);
        // Newly listed: its view goes out, in case the page's window does not hold it.
        if (on) st.dirty.threads.add(id);
      }
    })();
  }

  view(id: string): P.AttentionView | undefined {
    return this.views.get(id);
  }

  list(): P.AttentionView[] {
    return [...this.views.values()];
  }

  /** Whether threads wait to be folded or scored (the next flush has them). */
  get busy(): boolean {
    return this.pending.size > 0 || this.refold.size > 0;
  }

  /** GET /api/attention/:id for a mail thread. */
  explain(id: string, now: number) {
    if (!id.startsWith('mth_')) return null;
    const x = this.input(id, now);
    if (!x) return null;
    const s: Scored = scoreConversation(x);
    const f = x.state;
    return {
      ...s,
      kind: 'mail' as const,
      listed: true,
      features: { received: f.totalReceived, sent: f.totalSent, lastReceived: f.lastReceived, lastSent: f.lastSent, owedKind: f.turn?.kind ?? null, shape: x.shape, members: x.members, opened: x.thread.opened_at ?? null },
      visited: x.usage ? decayed(x.usage.visitScore, x.usage.at, now) : 0,
      learned: this.learned(id, x, s),
    };
  }

  /** What the learned order says of it now (ranker.ts `explain`), with mail's features. */
  private learned(id: string, x: ScoreInput & { thread: Row }, s: Scored): unknown {
    const judge = this.attention?.judge;
    if (!judge) return null;
    const side = this.mailSide(x.thread);
    judge.rank?.(id, x, s, side);
    judge.shadow?.(id, x, s, side);
    return { ...((judge.explain?.(id) as object | null) ?? {}), mail: side };
  }
}

const ATTENTION = new WeakMap<MailHub, MailAttention>();

/** The hub's mail rows of the inbox; null on a hub made without this router. */
export function mailAttention(hub: MailHub | null | undefined): MailAttention | null {
  return (hub && ATTENTION.get(hub)) ?? null;
}

/** Slice 8's inbox: no routes of its own (the inbox is GET /api/attention and the `attention` events). */
export const attentionRoutes: MailRouter = (hub) => {
  const a = new MailAttention(hub);
  ATTENTION.set(hub, a);
  hub.stopping.push(() => a.stop());
  return [];
};
