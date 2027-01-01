/**
 * The loudness scale's learning and its settings (docs/notifications.md): what your answers say, routed to the one
 * part of the model each is about, and the models fitted again after each answer (loudness.ts trainAttn) and once a
 * day, when what you did (replied, tapped, swiped away, or ignored a notified burst) joins in at low weight.
 *
 * Where each answer goes:
 *  - The calibration feed's Sound / Show / Inbox (calfeed.ts): what it should have been. With no part named, want and
 *    can-wait move toward it for this kind of message, and a sound's cost at that moment a little. With parts named
 *    ("What was it wrong about?"), only those move: the person (want and owed), the chat, the topic (its words), how
 *    long it can wait, the moment (a sound's cost then); delivery teaches nothing.
 *  - Worth it: want and can't-wait up. Shouldn't have reached me: want down. Could have waited: can-wait longer (want
 *    unchanged), and a sound at that moment a little dearer. Wish I'd known sooner: can't-wait up, want up, a sound a
 *    little cheaper. Fine where it was: nothing moves.
 *  - Louder / Quieter for a person or a chat: that person's or chat's weight only, on both chances.
 *  - The why, when given, replaces what its answer taught with what it names.
 *  - Your own words are read by the local model only, turned into one of the reasons, and never kept.
 *  - Marks given in place (syncMarks, kept as answers of source 'mark'): Should have alerted, Alert was wrong, Less
 *    like this, and older votes at half weight. Notices' and mail's marks join too (inbox sources).
 *
 * Label weights: answers and marks 1 (old votes 0.5); replied/reacted 0.3; tapped notification 0.15; long unprompted
 * open (>=15 s) 0.05; swiped away unopened 0.10 (want=0); notified burst ignored for 24 h 0.08 (want=0); unengaged
 * burst 0.03 (want=0); open right after a sound 0.
 */
import type * as P from '@dither-chat/protocol';
import { bandOf, DEFAULT_ATTENTION_PREFS, CAL_ANSWERS, LOUDER_WHY, QUIETER_WHY, NOTIFICATION_LEVELS } from '@dither-chat/protocol';
import type { InboxSourceRegistry } from './sources/registry.ts';
import { OLD_VOTE, type Namer } from './learn.ts';
import { answerWeight, ATTN_WEIGHTS, emptyAttnModel, learnedList, loudness, negativeAnswerWeight, partPoints, trainAttn, validAttnModel, WAIT_POLICY_VERSION, type AttnExample, type AttnModel, type LoudInput } from './loudness.ts';
import { CalibrationFeed, IN_PLACE, ipsWeight, lateWeight, newId } from './calfeed.ts';
import { gatherOutcomes, type Outcome } from './labels.ts';
import { hubId } from '@dither-chat/protocol/ids';
import { previewText, loudViewOf, type Store } from './store.ts';
import { jobFailed } from './errors.ts';
import { attnBaseOf, behaviourLabel, buildImplicitFromOutcomes, RETRAIN_IMPLICIT_WINDOW } from './retrain-core.ts';
import { acquireRetrainThread, isClosedDbError, releaseRetrainThread, RetrainStopped, type RetrainThread } from './retrain.ts';

export { behaviourLabel };

type Row = Record<string, any>;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Target log-cost offsets for L2-shrunk moment fitting (loudness.ts MOMENT_LAMBDA = 1.5). */
const MOMENT_NUDGE = 0.45;
const MOMENT_STEP = 1.0;

/** Answers that may be followed by "why", and which side's reasons it offers. */
const WHY_SIDE: Partial<Record<P.AttnAnswer, 'quieter' | 'louder'>> = { quieter: 'quieter', could_wait: 'quieter', shouldnt: 'quieter', louder: 'louder', sooner: 'louder' };

/** What each reason means, as the local model is asked about your words. Fixed strings: jev caches by them. */
const REASON_QUESTION: Record<P.WhyReason, string> = {
  could_wait: 'Does this say the message could have waited until later?',
  not_chat: 'Does this say the reader does not care about this chat or channel?',
  not_person: 'Does this say the reader does not care about messages from this person?',
  not_topic: 'Does this say the reader does not care about this topic?',
  bad_moment: 'Does this say it was a bad time to be interrupted?',
  seen: 'Does this say the reader had already seen it?',
  time_sensitive: 'Does this say the message was time-sensitive or urgent?',
  person_matters: 'Does this say this person matters to the reader?',
  chat_matters: 'Does this say this chat or channel matters to the reader?',
  topic_matters: 'Does this say this topic matters to the reader?',
  was_free: 'Does this say the reader was free and could have been interrupted?',
};

/** Asks the local model one yes/no question about a text: the chance of yes, or null. */
type Ask = (question: string, text: string) => Promise<number | null>;

interface Saved {
  model: AttnModel;
  rejected: string[];
  marks?: boolean;
  /** Feature-policy version (`WAIT_POLICY_VERSION`); a mismatch schedules a startup refit. */
  policy?: number;
  /** Set when shutdown cancelled a pending/in-flight refit so the next startup refits on its first tick. */
  stale?: boolean;
}

export class LoudLearner {
  readonly retrain: RetrainThread;
  /** Debounce window for per-click feedback retrains (coalesces rapid clicks before fitting off-main-thread). */
  debounceMs = 250;
  readonly feed: CalibrationFeed;
  /** Loudness is always the sole decision model. Kept as 'on' for API compatibility. */
  readonly mode: P.AttentionMode = 'on';
  /** What it learned (loudness.ts), read by triage at each decision. */
  model: AttnModel = emptyAttnModel();
  private rejected: string[] = [];
  private implicitCache: { at: number; examples: AttnExample[] } | null = null;
  private debounceTimer: Timer | null = null;
  private pendingLearn: { now: number } | null = null;
  private learnRunning: Promise<void> | null = null;
  private learnWaiters: (() => void)[] = [];
  private stopped = false;
  /** The local model, for your words (main.ts: jev; a demo hub: keywords). */
  ask: Ask | null = null;
  /** Mirrors Louder / Quieter onto triage marks (and votes.ts for mail/notices). */
  mark: ((messageId: string, marks: P.TriageMarks) => void) | null = null;
  namer: Namer | null = null;
  /** Called after the model refits so the inbox can rescore conversations whose affinity moved. */
  onLearn?: () => void;
  private otherCache: { at: number; examples: AttnExample[] } | null = null;
  /** Model missing, upgraded (v1 → v2), or new marks at start: the first round refits. */
  private stale = false;

  constructor(private store: Store, private inbox?: InboxSourceRegistry) {
    this.retrain = acquireRetrainThread(store);
    const saved = store.metaValue<Saved>('attn_model');
    if (saved && validAttnModel(saved.model)) {
      this.model = saved.model;
      this.rejected = saved.rejected ?? [];
    } else if (saved?.rejected) {
      this.rejected = saved.rejected;
    }
    this.feed = new CalibrationFeed(store.db, (id) => this.describe(id), { loudNow: (id) => this.loudNow(id), points: (id) => this.points(id), signals: (now) => this.signals(now) });
    this.stale = this.syncMarks() > 0 || !saved || !validAttnModel(saved.model) || !saved.marks || saved.policy !== WAIT_POLICY_VERSION || !!saved.stale;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    const dirty = !!(this.debounceTimer || this.pendingLearn || this.learnRunning || (this.stale && this.model.learnedAt != null));
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingLearn = null;
    this.resolveLearnWaiters();
    if (dirty) {
      // Persist stale state + cleared `learnedAt` before stopping so pending/in-flight feedback refits on next startup.
      this.stale = true;
      this.model = { ...this.model, learnedAt: null };
      try {
        this.store.setMetaValue('attn_model', { model: this.model, rejected: this.rejected, marks: true, stale: true } satisfies Saved);
      } catch (e) {
        if (!isClosedDbError(e)) throw e;
      }
    }
    releaseRetrainThread(this.store, this.retrain);
  }

  /**
   * The marks on chat messages (triage.alert_mark, less_mark, and older votes) kept as answers of source 'mark',
   * one per mark with an id of its own, so this is safe to run again. Returns how many answers changed.
   */
  syncMarks(messageId?: string): number {
    const db = this.store.db;
    const one = messageId ? ' AND t.message_id = ?' : '';
    const args = messageId ? [messageId] : [];
    const rows = db
      .query(
        `SELECT t.message_id, t.alert_mark, t.less_mark, t.marked_at, t.feedback, t.feedback_at, t.loud, m.conversation_id, COALESCE(i.person_id, m.author_id) AS author,
           EXISTS (SELECT 1 FROM notification n WHERE n.message_id = t.message_id AND n.alert = 1) AS sounded,
           EXISTS (SELECT 1 FROM attn_answer a WHERE a.message_id = t.message_id AND a.source != 'mark'
             AND (a.answer IN ('louder', 'quieter', 'sooner', 'could_wait', 'shouldnt')
               OR (a.source = 'notification' AND a.answer IN ('sound', 'regular', 'silent', 'inbox'))
               OR (a.source = 'feed' AND ((a.sounded = 1 AND a.answer != 'sound') OR (a.sounded = 0 AND a.answer = 'sound'))))) AS mirrored
         FROM triage t JOIN message m ON m.id = t.message_id LEFT JOIN identity i ON i.id = m.author_id
         WHERE (t.marked_at IS NOT NULL OR t.feedback IS NOT NULL) AND t.facts IS NOT NULL${one}`,
      )
      .all(...args) as Row[];
    const want = new Map<string, { r: Row; answer: P.AttnAnswer | P.CalAnswer; at: number }>();
    for (const r of rows) {
      if (r.mirrored) continue;
      if (r.marked_at != null && r.alert_mark != null) want.set(`mk_a_${r.message_id}`, { r, answer: r.alert_mark ? 'should_alert' : 'alert_wrong', at: r.marked_at });
      if (r.marked_at != null && r.less_mark) want.set(`mk_l_${r.message_id}`, { r, answer: 'less', at: r.marked_at });
      const vote = r.feedback === 'push' ? 'sound' : r.feedback === 'quiet' ? 'show' : r.feedback === 'digest' ? 'inbox' : r.feedback === 'drop' ? 'less' : null;
      if (vote && r.marked_at == null) want.set(`mk_v_${r.message_id}`, { r, answer: vote, at: r.feedback_at ?? 0 });
    }
    const had = db.query(`SELECT id, answer, at FROM attn_answer WHERE source = 'mark'${messageId ? ' AND message_id = ?' : ''}`).all(...args) as Row[];
    let changed = 0;
    db.transaction(() => {
      for (const h of had) {
        const w = want.get(h.id);
        if (w && w.answer === h.answer && w.at === h.at) want.delete(h.id);
        else if (!w) {
          db.query('DELETE FROM attn_answer WHERE id = ?').run(h.id);
          changed++;
        }
      }
      const put = db.query(
        `INSERT INTO attn_answer (id, message_id, conversation_id, author, answer, source, band, sounded, at) VALUES (?, ?, ?, ?, ?, 'mark', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET answer = excluded.answer, band = excluded.band, sounded = excluded.sounded, at = excluded.at`,
      );
      for (const [id, w] of want) {
        put.run(id, w.r.message_id, w.r.conversation_id, w.r.author, w.answer, w.r.loud != null ? bandOf(w.r.loud) : null, w.r.sounded ? 1 : 0, w.at);
        changed++;
      }
    })();
    return changed;
  }

  /** Answers and marks given in place, the feed's own aside: what the feed waits for before it asks (calfeed.ts FITTED_AT). */
  signals(now = Date.now()): number {
    const n = this.store.one<Row>(`SELECT COUNT(*) AS n FROM attn_answer WHERE ${IN_PLACE} AND (until IS NULL OR until > ?)`, now)?.n ?? 0;
    return n + this.otherExamples(now).length;
  }

  /** Notices' and mail's marks as what they teach (markRouted), read again at most every ten minutes. */
  otherExamples(now = Date.now(), fresh = false): AttnExample[] {
    if (!this.inbox) return [];
    if (!fresh && this.otherCache && now - this.otherCache.at < 10 * MIN && now >= this.otherCache.at) return this.otherCache.examples;
    const out: AttnExample[] = [];
    for (const x of this.inbox.voteExamples(now)) {
      const base: AttnExample = { facts: x.facts, words: x.words, weight: 0, at: x.at };
      const e = (y: Partial<AttnExample>): AttnExample => ({ ...base, ...y, weight: x.weight, at: x.at });
      const marks: string[] = [];
      if (x.y?.alert === 1) marks.push('should_alert');
      if (x.y?.alert === 0) marks.push('alert_wrong');
      if (x.y?.important === 0) marks.push('less');
      if (!x.y && x.label) marks.push(x.label === 'push' ? 'sound' : x.label === 'quiet' ? 'show' : x.label === 'digest' ? 'inbox' : 'less');
      for (const m of marks) out.push(...markRouted(m, e));
    }
    this.otherCache = { at: now, examples: out };
    return out;
  }

  prefs(): P.AttentionPrefs {
    const s = this.store.metaValue<Partial<P.AttentionPrefs>>('attention_prefs') ?? {};
    const d = DEFAULT_ATTENTION_PREFS;
    return { readily: s.readily ?? d.readily, computerFirst: s.computerFirst ?? d.computerFirst, ask: s.ask ?? d.ask, drifting: s.drifting ?? d.drifting };
  }

  setPrefs(p: Partial<P.AttentionPrefs>): P.AttentionPrefs {
    const next = { ...this.prefs() };
    if (p.readily === 'less' || p.readily === 'learned' || p.readily === 'more') next.readily = p.readily;
    if (typeof p.computerFirst === 'boolean') next.computerFirst = p.computerFirst;
    if (p.ask === 'never' || p.ask === 'rarely' || p.ask === 'often') next.ask = p.ask;
    if (typeof p.drifting === 'boolean') next.drifting = p.drifting;
    this.store.setMetaValue('attention_prefs', next);
    return next;
  }

  /** A message's title and one line, who wrote it and where, for the calibration feed. */
  private describe(messageId: string): { title: string; preview: string; conversationId: string | null; network: string | null; shape: string | null; author: string | null; chat: string | null } | null {
    const s = this.store;
    if (messageId.startsWith('mml_')) {
      try {
        const m = s.one<Row>(`SELECT thread_id, from_name, from_addr, subject, preview FROM mail_message WHERE id = ?`, messageId);
        if (!m) return null;
        const author = m.from_name ?? m.from_addr ?? 'Someone';
        return { title: `${author} · ${m.subject ?? '(no subject)'}`, preview: (m.preview ?? m.subject ?? '').slice(0, 160), conversationId: m.thread_id, network: 'email', shape: 'mail', author, chat: m.subject ?? null };
      } catch {
        return null;
      }
    }
    if (messageId.startsWith('ntc_')) {
      const n = s.one<Row>(`SELECT grp, source, context, title, body FROM notice WHERE id = ?`, messageId);
      if (!n) return null;
      const where = n.context ? `${n.source} · ${n.context}` : n.source;
      return { title: where, preview: `${n.title}${n.body ? ` — ${n.body}` : ''}`.slice(0, 160), conversationId: n.grp, network: `notice:${n.source}`, shape: 'notice', author: n.source, chat: where };
    }
    const m = s.one<Row>(
      `SELECT m.body, m.kind, m.conversation_id, c.name, c.shape, c.network, COALESCE(p.name, i.display_name, i.handle) AS author
       FROM message m JOIN conversation c ON c.id = m.conversation_id LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN person p ON p.id = i.person_id WHERE m.id = ?`,
      messageId,
    );
    if (!m) return null;
    const where = m.shape === 'direct' ? (m.author ?? 'Direct message') : `${m.name ?? 'A chat'}${m.author ? ` · ${m.author}` : ''}`;
    return { title: where, preview: previewText(m.body ?? '', m.kind).slice(0, 160), conversationId: m.conversation_id, network: m.network ?? null, shape: m.shape ?? null, author: m.author ?? null, chat: m.name ?? null };
  }

  // ------------------------------------------------------------ answers

  /** Replace the plain message answer, including a prior tap on its notification. Keep scoped and explained answers. */
  private clearDirection(messageId: string) {
    return this.store.db.query(
      `DELETE FROM attn_answer WHERE message_id = ? AND scope IS NULL AND reason IS NULL
       AND ((source = 'sheet' AND answer IN ('louder', 'quieter', 'sooner', 'could_wait'))
         OR (? AND source = 'notification' AND answer IN ('louder', 'quieter', 'worth', 'could_wait', 'sooner', 'sound', 'regular', 'silent', 'inbox')))`,
    ).run(messageId, Number(messageId.startsWith('msg_') || messageId.startsWith('mml_'))).changes;
  }

  /**
   * An answer about a message (the Why sheet, a notification's action) across chat, mail (`mml_`) and notices (`ntc_`).
   * Saves the answer without requesting a follow-up.
   */
  answer(b: P.AttnAnswerBody, now = Date.now(), o?: { defer?: boolean }): P.AttnAnswerResult {
    const s = this.store;
    let t: Row | null = null;
    const mail = b.messageId.startsWith('mml_');
    if (mail) {
      try {
        const r = s.one<Row>(
          `SELECT mt.decision, mt.loud_view, m.thread_id AS conversation_id, lower(m.from_addr) AS from_addr,
             COALESCE(i.person_id, i.id) AS author,
             EXISTS (SELECT 1 FROM notification n WHERE n.message_id = m.id AND n.alert = 1) AS sounded
           FROM mail_message m LEFT JOIN mail_triage mt ON mt.message_id = m.id
           LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(m.from_addr)
           WHERE m.id = ?`,
          b.messageId,
        );
        if (r) {
          const lv = r.loud_view ? loudViewOf(r.loud_view) : null;
          t = {
            decision: r.decision,
            loud: lv?.loudness ?? null,
            conversation_id: r.conversation_id,
            author: r.author ?? (r.from_addr ? hubId('idn', 'email', r.from_addr) : null),
            sounded: r.sounded,
          };
        }
      } catch {}
    } else if (b.messageId.startsWith('ntc_')) {
      const r = s.one<Row>(
        `SELECT decision, loud_view, grp AS conversation_id, source, actors,
           EXISTS (SELECT 1 FROM notification n WHERE n.message_id = notice.id AND n.alert = 1) AS sounded
         FROM notice WHERE id = ?`,
        b.messageId,
      );
      if (r) {
        const lv = r.loud_view ? loudViewOf(r.loud_view) : null;
        let actorKey: string | null = null;
        try {
          const actors = JSON.parse(r.actors ?? '[]') as { name?: string; url?: string | null }[];
          if (actors[0]) actorKey = actors[0].url ?? actors[0].name ?? null;
        } catch {}
        t = {
          decision: r.decision,
          loud: lv?.loudness ?? null,
          conversation_id: r.conversation_id,
          author: actorKey ?? `notice:${r.source}`,
          sounded: r.sounded,
        };
      }
    } else {
      t = s.one<Row>(
        `SELECT t.decision, t.loud, m.conversation_id, COALESCE(i.person_id, m.author_id) AS author,
           EXISTS (SELECT 1 FROM notification n WHERE n.message_id = m.id AND n.alert = 1) AS sounded
         FROM message m LEFT JOIN triage t ON t.message_id = m.id LEFT JOIN identity i ON i.id = m.author_id WHERE m.id = ?`,
        b.messageId,
      );
    }
    if (!t) throw new Error('No such message');
    if (b.original && isLevel(b.answer)) {
      const prior = b.previous ? s.one<{ answer: P.NotificationLevel }>(
        `SELECT answer FROM attn_answer WHERE id = ? AND message_id = ? AND source = 'notification'
         AND band = ? AND answer IN ('sound', 'regular', 'silent')`, b.previous, b.messageId, b.original,
      ) : null;
      if (b.previous && !prior) throw new Error('Notification feedback has changed');
      const current = prior?.answer ?? b.original;
      if (Math.abs(NOTIFICATION_LEVELS.indexOf(current) - NOTIFICATION_LEVELS.indexOf(b.answer)) !== 1) {
        throw new Error('Move one notification level at a time');
      }
      if (b.original === b.answer) {
        s.db.query('DELETE FROM attn_answer WHERE id = ?').run(b.previous!);
        this.syncMarks(b.messageId);
        s.dirty.messages.set(b.messageId, true);
        if (o?.defer) void this.scheduleLearn(now);
        else this.learn(now);
        return { ok: true, answerId: b.previous! };
      }
    }
    const direction = b.answer === 'louder' || b.answer === 'quieter' || b.answer === 'sooner' || b.answer === 'could_wait';
    const quick = b.source === 'sheet' ? direction : b.source === 'notification' && (!!b.original || b.answer === 'louder' || b.answer === 'quieter');
    const correction = quick && !b.scope && (mail || b.messageId.startsWith('msg_'));
    if (correction) this.clearDirection(b.messageId);
    const id = newId('ans');
    s.db
      .query(
        `INSERT INTO attn_answer (id, message_id, conversation_id, author, answer, source, scope, band, sounded, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, b.messageId, t.conversation_id, t.author, b.answer, b.source, b.scope ?? null, b.original ?? (t.loud != null ? bandOf(t.loud) : null), t.sounded ? 1 : 0, now);
    // A precise adjustment supersedes the inferred thumb direction.
    if (direction || b.original) s.db.query('DELETE FROM attn_answer WHERE id = ?').run(`vote_${b.messageId}`);
    const push = t.decision === 'push';
    const asMark: P.TriageMarks | null =
      b.answer === 'louder' || b.answer === 'sooner' ? { alert: true }
      : b.answer === 'quieter' ? (push ? { alert: false, less: true } : { less: true })
      : b.answer === 'could_wait' ? (push ? { alert: false } : null)
      : b.answer === 'shouldnt' ? (push ? { alert: false, less: true } : { less: true })
      : null;
    // A scoped mail answer trains the person or chat separately from the selected email's own mark.
    if (this.mark && !(mail && b.scope) && t.decision && t.decision !== 'silent' && (asMark || correction)) {
      try {
        // Switching sides must clear the previous mark even when the new direction uses the other field.
        this.mark(b.messageId, correction ? { alert: null, less: false, ...(asMark ?? {}) } : asMark!);
        if (mail) this.otherCache = null;
      } catch (e) {
        console.error('attention: the mark could not be kept', e);
      }
    }
    if (correction && !mail) s.dirty.messages.set(b.messageId, true);
    if (b.original) this.syncMarks(b.messageId);
    if (o?.defer) void this.scheduleLearn(now);
    else this.learn(now);
    return { ok: true, answerId: id };
  }

  /**
   * A mark from POST /api/messages/:id/feedback (on a chat message, a notice or mail): kept as the answer it is and
   * learned at once (or debounced off-main-thread when `defer` is set).
   */
  fromMark(messageId: string, marks: P.TriageMarks, now = Date.now(), o?: { defer?: boolean }) {
    if (marks.alert === null) this.clearDirection(messageId);
    else if (marks.less === false) {
      this.store.db.query(`DELETE FROM attn_answer WHERE message_id = ? AND source = 'sheet' AND scope IS NULL AND reason IS NULL AND answer = 'quieter'`).run(messageId);
    }
    this.syncMarks(messageId);
    this.otherCache = null;
    if (o?.defer) void this.scheduleLearn(now);
    else this.learn(now);
  }

  /** The why after an answer: a chip, or your words mapped to one by the local model; an optional end date. */
  async why(b: P.WhyBody, now = Date.now(), o?: { defer?: boolean }): Promise<P.WhyResult> {
    const s = this.store;
    const a = s.one<Row>('SELECT * FROM attn_answer WHERE id = ?', b.answerId);
    if (!a) throw new Error('No such answer');
    const side = WHY_SIDE[a.answer as P.AttnAnswer] ?? 'quieter';
    const allowed = side === 'quieter' ? QUIETER_WHY : LOUDER_WHY;
    let reason: P.WhyReason | null = b.reason && allowed.includes(b.reason) ? b.reason : null;
    let texted = false;
    if (!reason && b.text?.trim()) {
      reason = await this.readWords(b.text.trim().slice(0, 500), allowed);
      texted = !!reason;
    }
    const waits = side === 'quieter' ? ['10min', 'hour', 'tonight', 'never'] : ['now', 'within_hour', 'today'];
    const wait = b.wait && waits.includes(b.wait) ? b.wait : null;
    if (!reason && wait) reason = side === 'quieter' ? 'could_wait' : 'time_sensitive';
    const until = typeof b.until === 'number' && b.until > now ? Math.round(b.until) : null;
    s.db.query('UPDATE attn_answer SET reason = ?, wait = ?, texted = ?, until = ?, why_at = ? WHERE id = ?').run(reason, wait, texted ? 1 : 0, until, now, a.id);
    if (o?.defer) void this.scheduleLearn(now);
    else this.learn(now);
    return { ok: true, reason };
  }

  /** Your words, as the reason the local model finds most likely (above even odds), else a few plain keywords. */
  private async readWords(text: string, allowed: readonly P.WhyReason[]): Promise<P.WhyReason | null> {
    if (this.ask) {
      let best: { r: P.WhyReason; p: number } | null = null;
      for (const r of allowed) {
        const p = await this.ask(REASON_QUESTION[r], text).catch(() => null);
        if (p !== null && (!best || p > best.p)) best = { r, p };
      }
      if (best && best.p >= 0.5) return best.r;
      if (best) return null;
    }
    const t = text.toLowerCase();
    const hit = (re: RegExp, r: P.WhyReason) => (allowed.includes(r) && re.test(t) ? r : null);
    return (
      hit(/\b(later|wait|tonight|tomorrow|not urgent)\b/, 'could_wait') ??
      hit(/\b(seen|already|read it)\b/, 'seen') ??
      hit(/\b(busy|meeting|asleep|sleeping|driving|bad time)\b/, 'bad_moment') ??
      hit(/\b(free|bored|wasn't busy)\b/, 'was_free') ??
      hit(/\b(urgent|asap|deadline|soon|now)\b/, 'time_sensitive') ??
      hit(/\b(channel|chat|group|server)\b/, allowed.includes('not_chat') ? 'not_chat' : 'chat_matters') ??
      hit(/\b(he|she|they|person|friend|boss)\b/, allowed.includes('not_person') ? 'not_person' : 'person_matters') ??
      hit(/\b(about|topic|anything)\b/, allowed.includes('not_topic') ? 'not_topic' : 'topic_matters')
    );
  }

  // ------------------------------------------------------------ the calibration feed

  private recordFeedAnswer(id: string, answer: P.CalAnswer, now: number): { it: Row; answerId: string } {
    if (!CAL_ANSWERS.includes(answer)) throw new Error(`Say one of ${CAL_ANSWERS.join(', ')}`);
    const it = this.feed.get(id);
    if (!it) throw new Error('No such item');
    const s = this.store;
    if (it.answer_id) this.takeBack(it);
    const base = typeof it.loud_base === 'number' ? it.loud_base : this.loudNow(it.message_id);
    const t = s.one<Row>(`SELECT t.decision, m.conversation_id, COALESCE(i.person_id, m.author_id) AS author FROM message m LEFT JOIN triage t ON t.message_id = m.id LEFT JOIN identity i ON i.id = m.author_id WHERE m.id = ?`, it.message_id);
    const answerId = newId('ans');
    s.db
      .query(`INSERT INTO attn_answer (id, message_id, conversation_id, author, answer, source, checkin_id, band, sounded, chance, at) VALUES (?, ?, ?, ?, ?, 'feed', ?, ?, ?, ?, ?)`)
      .run(answerId, it.message_id, t?.conversation_id ?? it.conversation_id, t?.author ?? it.author, answer, id, bandOf(it.loud), it.did === 'sound' ? 1 : 0, it.chance, now);
    this.feed.answered(id, answer, answerId, base, now);
    const mark = feedMark(it.did, answer);
    if (mark && this.mark && t?.decision && t.decision !== 'silent') this.tryMark(it.message_id, mark);
    return { it, answerId };
  }

  /** Sound / Show / Inbox on a feed item: kept as an answer, learned at once. Says the chances before and after. */
  feedAnswer(id: string, answer: P.CalAnswer, now = Date.now()): P.CalAnswerResult {
    const { it, answerId } = this.recordFeedAnswer(id, answer, now);
    this.learn(now);
    const after = this.feed.afterOf(this.feed.get(id)!) ?? (JSON.parse(it.p) as P.Trio);
    this.feed.settleAfter(id, after, now);
    return { ok: true, answerId, before: JSON.parse(it.p), after };
  }

  /** Off-main-thread variant of `feedAnswer` for HTTP handlers: writes immediately, fits off-main-thread, then settles `after`. */
  async feedAnswerAsync(id: string, answer: P.CalAnswer, now = Date.now()): Promise<P.CalAnswerResult> {
    const { it, answerId } = this.recordFeedAnswer(id, answer, now);
    await this.learnAsync(now);
    const row = this.feed.get(id);
    const after = (row && this.feed.afterOf(row)) ?? (JSON.parse(it.p) as P.Trio);
    if (row) this.feed.settleAfter(id, after, now);
    return { ok: true, answerId, before: JSON.parse(it.p), after };
  }

  private recordFeedParts(id: string, parts: P.CalPart[]): Row {
    const it = this.feed.get(id);
    if (!it?.answer_id) throw new Error('Answer it first');
    const ok = parts.filter((p, i) => (['person', 'chat', 'topic', 'wait', 'moment', 'delivery'] as const).includes(p) && parts.indexOf(p) === i);
    this.store.db.query('UPDATE attn_answer SET parts = ? WHERE id = ?').run(ok.length ? JSON.stringify(ok) : null, it.answer_id);
    this.feed.setParts(id, ok);
    return it;
  }

  /** "What was it wrong about?": the answer moves only these parts from now on. */
  feedParts(id: string, parts: P.CalPart[], now = Date.now()): P.CalPartsResult {
    const it = this.recordFeedParts(id, parts);
    this.learn(now);
    const after = this.feed.afterOf(this.feed.get(id)!) ?? (JSON.parse(it.p) as P.Trio);
    this.store.db.query('UPDATE cal_item SET after = ? WHERE id = ?').run(JSON.stringify(after), id);
    return { ok: true, after };
  }

  /** Off-main-thread variant of `feedParts` for HTTP handlers. */
  async feedPartsAsync(id: string, parts: P.CalPart[], now = Date.now()): Promise<P.CalPartsResult> {
    const it = this.recordFeedParts(id, parts);
    await this.learnAsync(now);
    const row = this.feed.get(id);
    const after = (row && this.feed.afterOf(row)) ?? (JSON.parse(it.p) as P.Trio);
    if (row) this.store.db.query('UPDATE cal_item SET after = ? WHERE id = ?').run(JSON.stringify(after), id);
    return { ok: true, after };
  }

  /** A past answer come back: Keep it; Only that once (kept, but it teaches nothing from now); Undo (taken back). */
  feedSettle(id: string, how: P.CalSettle, now = Date.now(), o?: { defer?: boolean }) {
    const it = this.feed.get(id);
    if (!it?.answer_id) throw new Error('Nothing answered');
    if (how === 'once') this.store.db.query('UPDATE attn_answer SET until = ? WHERE id = ?').run(now, it.answer_id);
    if (how === 'undo') this.takeBack(it);
    this.feed.settle(id, how);
    if (how !== 'keep') {
      if (o?.defer) void this.scheduleLearn(now);
      else this.learn(now);
    }
  }

  private takeBack(it: Row) {
    this.store.db.query('DELETE FROM attn_answer WHERE id = ?').run(it.answer_id);
    if (it.answer && feedMark(it.did, it.answer)) this.tryMark(it.message_id, { alert: null });
  }

  private tryMark(messageId: string, marks: P.TriageMarks) {
    try {
      this.mark?.(messageId, marks);
    } catch (e) {
      console.error('attention: the mark could not be kept', e);
    }
  }

  /** One reversible rating per chat message. A correction moves toward the other side of the notification boundary. */
  vote(messageId: string, vote: 'up' | 'down' | null, now = Date.now()) {
    const s = this.store;
    const row = s.one<Row>(
      `SELECT t.decision, t.loud, t.score, t.loud_view, m.conversation_id AS cid, m.author_id, COALESCE(i.person_id, m.author_id) AS author,
              (SELECT MAX(n.alert) FROM notification n WHERE n.message_id = m.id) AS sounded
       FROM triage t JOIN message m ON m.id = t.message_id LEFT JOIN identity i ON i.id = m.author_id
       WHERE t.message_id = ?`, messageId,
    );
    if (!row || row.decision === 'silent' || s.isSelf(row.author_id)) throw new Error('No notification decision for this message');
    const id = `vote_${messageId}`;
    const band = row.decision === 'push' ? 'sound' : row.decision === 'quiet' ? 'show' : row.decision === 'digest' ? 'inbox' : 'unread';
    const answer = vote === 'up' ? (band === 'unread' ? 'less' : band) : band === 'show' ? 'inbox' : 'show';
    const rule = row.loud_view ? JSON.parse(row.loud_view).rule : null;
    const conflict = vote === 'down' && (rule === 'List only' || rule === 'Always alert') ? rule : null;
    if (vote === null) {
      s.db.query('DELETE FROM attn_answer WHERE id = ?').run(id);
      void this.scheduleLearn(now);
    } else {
      if (this.clearDirection(messageId)) this.mark?.(messageId, { alert: null, less: false });
      const repeats = s.one<Row>(
        `SELECT COUNT(*) AS n FROM attn_answer WHERE conversation_id = ? AND band = ? AND vote = 'down' AND id != ? AND at >= ?`,
        row.cid, band, id, now - 90 * DAY,
      )?.n ?? 0;
      const effect = { score: row.score, loudness: row.loud, rule: rule ?? null, priorDownvotes: repeats, before: this.points(messageId) };
      s.db.query(`INSERT OR REPLACE INTO attn_answer (id, message_id, conversation_id, author, answer, source, band, sounded, at, vote, effect)
                  VALUES (?, ?, ?, ?, ?, 'vote', ?, ?, ?, ?, ?)`)
        .run(id, messageId, row.cid, row.author, answer, band, row.sounded ?? 0, now, vote, JSON.stringify(effect));
      // Record the actual change in learned components, even if an explicit rule still fixes the delivered level.
      void this.scheduleLearn(now).then(() => {
        if (this.stopped) return;
        const after = this.points(messageId);
        s.db.query('UPDATE attn_answer SET effect = ? WHERE id = ? AND at = ? AND vote = ?')
          .run(JSON.stringify({ ...effect, after }), id, now, vote);
      });
    }
    s.dirty.messages.set(messageId, true);
    return { vote, conflict };
  }

  /** A message's loudness with what is learned now (or `model`), as triage would work it out again. */
  loudNow(messageId: string, model: AttnModel = this.model): number | null {
    const i = this.inputOf(messageId);
    return i ? loudness(i, model, this.prefs().readily).loudness : null;
  }

  /** How many points each part of the model gives it now. */
  points(messageId: string) {
    const i = this.inputOf(messageId);
    return i ? partPoints(i, this.model, this.prefs().readily) : null;
  }

  /** What triage worked its loudness out from, as it kept it: the moment from its kinds, the rule from its words. */
  private inputOf(messageId: string): LoudInput | null {
    const r = this.store.one<Row>(`SELECT t.facts, t.loud_view, m.body FROM triage t JOIN message m ON m.id = t.message_id WHERE t.message_id = ? AND t.facts IS NOT NULL AND t.loud_view IS NOT NULL`, messageId);
    const base = r && attnBaseOf(r);
    if (!base) return null;
    const lv = JSON.parse(r!.loud_view) as { moment?: string[]; parts?: P.LoudParts; rule?: string };
    const keys = lv.moment ?? [];
    const hour = keys.includes('hour:night') ? 2 : keys.includes('hour:morning') ? 9 : keys.includes('hour:evening') ? 20 : 14;
    return {
      facts: base.facts,
      words: base.words,
      ...(base.alert !== undefined ? { alert: base.alert } : {}),
      ...(base.part ? { part: base.part } : {}),
      owed: null,
      moment: { desk: keys.includes('desk'), hour, sinceSound: keys.includes('burst5') ? MIN : keys.includes('burst30') ? 10 * MIN : null },
      ...(lv.rule === 'Always alert' ? { rule: 'always' as const } : lv.rule === 'List only' || lv.rule === 'Mentions only' ? { rule: 'list' as const } : {}),
    };
  }

  // ------------------------------------------------------------ learning

  /** Every answer, as examples routed to the part each names. */
  answerExamples(now = Date.now()): AttnExample[] {
    const s = this.store;
    const out: AttnExample[] = [];
    const rows = s.raw<Row>(
      `SELECT a.*, t.facts, t.loud_view, m.body, m.ts AS message_ts FROM attn_answer a JOIN triage t ON t.message_id = a.message_id JOIN message m ON m.id = a.message_id
       WHERE t.facts IS NOT NULL ORDER BY a.at DESC LIMIT 5000`,
    );
    const active = rows.filter((r) => r.until == null || r.until > now);
    const trackedConvs = new Set<string>();
    let minNegAt = Infinity;
    for (const r of active) {
      if (!tracksConvReengagement(r)) continue;
      trackedConvs.add(r.conversation_id);
      if (typeof r.at === 'number' && r.at < minNegAt) minNegAt = r.at;
    }
    const selfWrites = new Map<string, number[]>();
    if (trackedConvs.size && Number.isFinite(minNegAt) && minNegAt + HOUR <= now) {
      for (const m of s.raw<{ conversation_id: string; ts: number }>(
        `SELECT conversation_id, ts FROM message
         WHERE author_id IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)
           AND ts >= ? AND ts <= ? AND deleted = 0
         ORDER BY ts ASC`,
        minNegAt + HOUR,
        now,
      )) {
        if (!trackedConvs.has(m.conversation_id)) continue;
        let list = selfWrites.get(m.conversation_id);
        if (!list) selfWrites.set(m.conversation_id, (list = []));
        list.push(m.ts);
      }
    }
    for (const r of active) {
      const base = attnBaseOf(r);
      if (!base) continue;
      const neg = isNegativeAnswer(r);
      const turns = neg && tracksConvReengagement(r) ? reengagementTurns(selfWrites.get(r.conversation_id) ?? [], r.at) : 0;
      const decay = neg ? negativeAnswerWeight(r.at, now, turns) : answerWeight(r.at, now);
      if (decay <= 0) continue;
      const late = (r.source === 'checkin' || r.source === 'feed') && typeof r.message_ts === 'number' ? lateWeight(r.at - r.message_ts) : 1;
      const drawn = r.source === 'feed' ? ipsWeight(r.chance) : 1;
      const kind = r.source !== 'mark' ? ATTN_WEIGHTS.answer : String(r.id).startsWith('mk_v_') ? ATTN_WEIGHTS.mark * OLD_VOTE : ATTN_WEIGHTS.mark;
      out.push(...routed(r, base, decay * kind * late * drawn));
    }
    out.push(...this.otherExamples(now));
    for (const r of s.raw<Row>(
      `SELECT c.answer, c.answered_at, t.facts, t.loud_view, m.body, m.ts AS message_ts FROM checkin c JOIN triage t ON t.message_id = c.message_id JOIN message m ON m.id = c.message_id
       WHERE c.side = 'foryou' AND c.answer IS NOT NULL AND t.facts IS NOT NULL ORDER BY c.answered_at DESC LIMIT 2000`,
    )) {
      const base = attnBaseOf(r);
      if (!base) continue;
      const decay = r.answer === 'glad' ? answerWeight(r.answered_at, now) : negativeAnswerWeight(r.answered_at, now);
      if (decay > 0) out.push({ ...base, want: r.answer === 'glad' ? 1 : 0, weight: decay * lateWeight(r.answered_at - r.message_ts) });
    }
    return out;
  }

  /** What you did after the last two weeks' messages, at the low weights of the table. */
  implicitExamples(now = Date.now(), fresh = false, outcomes?: Map<string, Outcome>): AttnExample[] {
    if (!fresh && !outcomes && this.implicitCache && now - this.implicitCache.at <= DAY && now >= this.implicitCache.at) return this.implicitCache.examples;
    const s = this.store;
    const map = outcomes ?? gatherOutcomes(s.db, now - RETRAIN_IMPLICIT_WINDOW, now, { now });
    const out = buildImplicitFromOutcomes(s.db, map, now, { votes: false, loud: true }).loudImplicit;
    this.implicitCache = { at: now, examples: out };
    return out;
  }

  /** Populates the implicit-outcomes cache from a shared off-main-thread `gatherOutcomes` pass. */
  setImplicitCache(at: number, examples: AttnExample[]) {
    this.implicitCache = { at, examples };
  }

  /** Whether the daily retrain is due. */
  dailyDue(now = Date.now()): boolean {
    return this.stale || !this.model.learnedAt || now - this.model.learnedAt > DAY || now < this.model.learnedAt;
  }

  /** Fit again: after each answer (what you did as last read), and daily (read again). */
  learn(now = Date.now(), daily = false, outcomes?: Map<string, Outcome>) {
    try {
      const ex = [...this.answerExamples(now), ...this.implicitExamples(now, daily, outcomes)];
      this.model = trainAttn(ex, new Set(this.rejected), now);
      this.stale = false;
      this.store.setMetaValue('attn_model', { model: this.model, rejected: this.rejected, marks: true, policy: WAIT_POLICY_VERSION } satisfies Saved);
      this.onLearn?.();
    } catch (e) {
      console.error('attention: could not learn', e);
      jobFailed('attention: learn', e);
    }
  }

  /** Debounces and coalesces feedback retrains off the main thread so rapid clicks never stall HTTP responses. */
  scheduleLearn(now = Date.now(), o?: { debounceMs?: number }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pendingLearn = { now };
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const wait = new Promise<void>((resolve) => this.learnWaiters.push(resolve));
    if (!this.learnRunning) {
      const delay = Math.max(0, o?.debounceMs ?? this.debounceMs);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        this.pumpLearn();
      }, delay);
      (this.debounceTimer as { unref?: () => void }).unref?.();
    }
    return wait;
  }

  /** Immediately fires any debounced retrain and waits until all pending off-main-thread fits finish. */
  async flushLearn(): Promise<void> {
    if (this.stopped) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      this.pumpLearn();
    }
    while (this.learnRunning || this.pendingLearn) {
      if (this.learnRunning) await this.learnRunning;
      else if (this.pendingLearn) this.pumpLearn();
    }
  }

  /** Runs a single off-main-thread retrain immediately (serialized with any in-flight fit). */
  async learnAsync(now = Date.now(), o: { daily?: boolean; skipImplicitGather?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    while (this.learnRunning) await this.learnRunning;
    if (this.stopped) return;
    const run = this.runLearnOnce(now, o).finally(() => {
      if (this.learnRunning === run) this.learnRunning = null;
      if (!this.stopped && this.pendingLearn && !this.debounceTimer) this.pumpLearn();
      else if (!this.learnRunning && !this.pendingLearn) this.resolveLearnWaiters();
    });
    this.learnRunning = run;
    await run;
  }

  private pumpLearn() {
    if (this.stopped || this.learnRunning || !this.pendingLearn) {
      if (!this.learnRunning && !this.pendingLearn) this.resolveLearnWaiters();
      return;
    }
    const next = this.pendingLearn;
    this.pendingLearn = null;
    const run = this.runLearnOnce(next.now, {}).finally(() => {
      if (this.learnRunning === run) this.learnRunning = null;
      if (!this.stopped && this.pendingLearn && !this.debounceTimer) this.pumpLearn();
      else if (!this.learnRunning && !this.pendingLearn) this.resolveLearnWaiters();
    });
    this.learnRunning = run;
  }

  private async runLearnOnce(now: number, o: { daily?: boolean; skipImplicitGather?: boolean }): Promise<void> {
    try {
      const staleImplicit = !this.implicitCache || now - this.implicitCache.at > DAY || now < this.implicitCache.at;
      if (!o.skipImplicitGather && (o.daily || staleImplicit)) {
        const gathered = await this.retrain.gatherImplicit(now, { votes: false, loud: true });
        if (this.stopped) return;
        this.implicitCache = { at: now, examples: gathered.loudImplicit };
      }
      const ex = [...this.answerExamples(now), ...(this.implicitCache?.examples ?? [])];
      const rejected = this.rejected;
      const model = await this.retrain.trainLoud(ex, rejected, now);
      if (this.stopped || this.rejected !== rejected) return;
      this.model = model;
      this.stale = false;
      this.store.setMetaValue('attn_model', { model: this.model, rejected: this.rejected, marks: true, policy: WAIT_POLICY_VERSION } satisfies Saved);
      this.onLearn?.();
    } catch (e) {
      if (e instanceof RetrainStopped || this.stopped || isClosedDbError(e)) return;
      console.error('attention: could not learn', e);
      jobFailed('attention: learn', e);
    }
  }

  private resolveLearnWaiters() {
    const waiters = this.learnWaiters;
    this.learnWaiters = [];
    for (const r of waiters) r();
  }

  daily(now = Date.now(), outcomes?: Map<string, Outcome>) {
    if (this.dailyDue(now)) this.learn(now, true, outcomes);
  }

  get rejectedKeys(): readonly string[] {
    return this.rejected;
  }

  onForget?: (keys: readonly string[], now: number) => void;

  private setRejected(key: string, rejected: boolean, now: number) {
    const keys = rejected ? [...new Set([...this.rejected, key])] : this.rejected.filter((k) => k !== key);
    // A worker failure or restart must not undo Forget. The next successful fit clears stale.
    this.store.setMetaValue('attn_model', { model: this.model, rejected: keys, marks: true, stale: true } satisfies Saved);
    this.stale = true;
    this.rejected = keys;
    this.onForget?.(keys, now);
  }

  /** Forget something learned, for good, or let it be learned again (keys as learnedList gives them). */
  forget(key: string, rejected: boolean, now = Date.now()) {
    this.setRejected(key, rejected, now);
    this.learn(now);
  }

  /** Off-main-thread variant of `forget` for HTTP handlers. */
  async forgetAsync(key: string, rejected: boolean, now = Date.now()): Promise<void> {
    this.setRejected(key, rejected, now);
    await this.learnAsync(now);
  }

  /** For you's factor from what you said was worth seeing: the chat's and the author's want, 0 to 2, 1 knowing nothing. */
  worth(c: { conv: string; author: string | null }): number {
    const z = (this.model.want[`conv:${c.conv}`] ?? 0) + (this.model.want[`conv:${c.conv}&!you`] ?? 0) + (c.author ? (this.model.want[`author:${c.author}`] ?? 0) : 0);
    return 2 / (1 + Math.exp(-z));
  }

  /**
   * Learned preference for a conversation (and for a DM, its peer) from your loudness answers and marks:
   * -1 (quieter / less like this) to +1 (louder / this chat matters), 0 when neutral or unlearned.
   */
  affinity(c: { conv: string; author?: string | null }): number {
    const z = (this.model.want[`conv:${c.conv}`] ?? 0) + (this.model.want[`conv:${c.conv}&!you`] ?? 0) + (c.author ? (this.model.want[`author:${c.author}`] ?? 0) : 0);
    if (Math.abs(z) < 0.05) return 0;
    return Math.round(Math.tanh(z / 2) * 1000) / 1000;
  }

  view(now = Date.now()): P.AttentionStateView {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    const sounds = this.store.one<Row>(`SELECT COUNT(*) AS n FROM notification n INDEXED BY notification_sent
      WHERE n.sent_at BETWEEN ? AND ? AND n.accepted > 0 AND n.alert = 1
        AND (NOT EXISTS (SELECT 1 FROM notification_device d WHERE d.notification_id = n.id)
             OR EXISTS (SELECT 1 FROM notification_device d WHERE d.notification_id = n.id AND d.ok = 1 AND d.sounds = 1))`, day.getTime(), now)?.n ?? 0;
    return {
      mode: this.mode,
      prefs: this.prefs(),
      soundsToday: sounds,
      asked: this.feed.cardsToday(now),
      answered: this.feed.answeredToday(now),
      pending: this.feed.pendingCount(now),
      learned: learnedList(this.model, this.namer),
    };
  }
}

const QUIETER_WAIT: Record<string, AttnExample['wait']> = { '10min': [0, 1, undefined], hour: [0, 0, 1], tonight: [0, 0, 0], never: [0, 0, 0] };
const LOUDER_WAIT: Record<string, AttnExample['wait']> = { now: [1, 1, 1], within_hour: [0, 1, 1], today: [0, 0, 1] };

/** One answer (and its why) as what it teaches, each part at the scope it names. */
export function routed(a: Row, base: AttnExample, weight: number): AttnExample[] {
  const keys = base.moment?.keys ?? [];
  const e = (x: Partial<AttnExample>): AttnExample => ({ ...base, moment: undefined, ...x, weight, at: a.at });
  const scope = a.scope === 'chat' ? 'conv' : a.scope === 'person' ? 'author' : undefined;
  if (a.source === 'feed' && (CAL_ANSWERS as readonly string[]).includes(a.answer)) return feedRouted(a, base, e, keys);
  if (a.source === 'notification' && isLevel(a.answer)) {
    // Moving a row down teaches timing only. Inbox still means it was worth listing.
    const down = levelDown(a);
    const ambient = base.facts.shape !== 'direct' && !base.facts.mention && !base.facts.reply;
    return [e({ wait: LEVEL_WAIT[a.answer], ...(!down ? { want: 1 } : ambient ? { only: 'conv_ambient' } : {}) })];
  }
  if (a.source === 'vote') {
    // A wrong sound is a timing correction. A quiet group post shouldn't suppress direct replies by its author.
    if (a.band === 'sound' && a.answer === 'show') return [e({ wait: FEED_WAIT.show })];
    if ((a.answer === 'inbox' || a.answer === 'less') && base.facts.shape !== 'direct' && !base.facts.mention && !base.facts.reply) {
      return [e({ wait: FEED_WAIT.inbox, only: 'conv_ambient', ...(a.answer === 'less' ? { want: 0 } : {}) })];
    }
    return markRouted(a.answer, e);
  }
  if (a.source === 'mark') return markRouted(a.answer, e);
  const reason = a.reason as P.WhyReason | null;
  if (reason) {
    switch (reason) {
      case 'could_wait':
        return [e({ wait: QUIETER_WAIT[a.wait] ?? [undefined, 0, undefined], ...(a.wait === 'never' ? { want: 0 } : {}), moment: { keys, by: MOMENT_NUDGE } })];
      case 'time_sensitive':
        return [e({ wait: LOUDER_WAIT[a.wait] ?? [undefined, 1, 1] })];
      case 'not_chat':
      case 'chat_matters':
        return [e({ want: reason === 'chat_matters' ? 1 : 0, only: 'conv' })];
      case 'not_person':
      case 'person_matters':
        return [e({ want: reason === 'person_matters' ? 1 : 0, owed: reason === 'person_matters' ? 1 : 0, only: 'author' })];
      case 'not_topic':
      case 'topic_matters':
        return base.words.length ? [e({ want: reason === 'topic_matters' ? 1 : 0, only: 'words' })] : [];
      case 'bad_moment':
      case 'was_free':
        return keys.length ? [e({ moment: { keys, by: reason === 'bad_moment' ? MOMENT_STEP : -MOMENT_STEP } })] : [];
      case 'seen':
        return [];
    }
  }
  switch (a.answer as P.AttnAnswer) {
    case 'worth':
      return [e({ want: 1, wait: [undefined, 1, 1] })];
    case 'could_wait':
      return [e({ wait: [undefined, 0, undefined], moment: { keys, by: MOMENT_NUDGE } })];
    case 'shouldnt':
      return [e({ want: 0 })];
    case 'sooner':
      return [e({ want: 1, wait: [1, 1, 1], moment: { keys, by: -MOMENT_NUDGE } })];
    case 'louder':
      return [e({ want: 1, wait: [undefined, 1, 1], ...(scope ? { only: scope } : {}), ...(scope === 'author' ? { owed: 1 } : {}) })];
    case 'quieter': {
      // Unaddressed group/channel chatter scopes to conv:<id>&!you so mentions, replies, and sender DMs stay untouched,
      // and on silent Show pushes lowers the 6-hour wait cut rather than crushing urgent breakthroughs.
      const ambientGroup = base.facts.shape !== 'direct' && !base.facts.mention && !base.facts.reply;
      if (ambientGroup && !scope) {
        const sounded = !!a.sounded || a.band === 'sound';
        return [e({ want: 0, wait: sounded ? [undefined, 0, undefined] : [undefined, undefined, 0], only: 'conv_ambient' })];
      }
      return [e({ want: 0, wait: [undefined, 0, undefined], ...(scope ? { only: scope } : {}), ...(scope === 'author' ? { owed: 0 } : {}) })];
    }
    default:
      return [];
  }
}

/** The answers' order, quietest first: which way a feed answer said it should have gone. */
const RANK: Record<P.CalAnswer, number> = { inbox: 0, show: 1, sound: 2 };
const LEVEL_WAIT: Record<P.NotificationLevel, AttnExample['wait']> = {
  sound: [1, 1, 1], regular: [0, 1, 1], silent: [0, 0, 1], inbox: [0, 0, undefined],
};
const isLevel = (v: string): v is P.NotificationLevel => Object.hasOwn(LEVEL_WAIT, v);
const levelDown = (a: Row) => NOTIFICATION_LEVELS.indexOf(a.answer) > NOTIFICATION_LEVELS.indexOf(a.band);
const asAnswer = (band: unknown): P.CalAnswer => (band === 'sound' ? 'sound' : band === 'show' || band === 'next' ? 'show' : 'inbox');

const NEGATIVE_ANSWERS = new Set(['quieter', 'shouldnt', 'could_wait', 'less', 'alert_wrong']);
const NEGATIVE_REASONS = new Set(['could_wait', 'not_chat', 'not_person', 'not_topic', 'bad_moment']);
const POSITIVE_REASONS = new Set(['time_sensitive', 'person_matters', 'chat_matters', 'topic_matters', 'was_free']);

/** Whether an answer pushes notifications quieter (decays smoothly to 0 with no permanent floor). */
export function isNegativeAnswer(r: Row): boolean {
  if (r.source === 'notification' && isLevel(r.answer)) return levelDown(r);
  if (r.reason === 'seen') return false;
  if (r.reason && POSITIVE_REASONS.has(r.reason)) return false;
  if (r.reason && NEGATIVE_REASONS.has(r.reason)) return true;
  if (r.source === 'feed' && (CAL_ANSWERS as readonly string[]).includes(r.answer)) {
    const ans = r.answer as P.CalAnswer;
    return ans === 'inbox' || RANK[ans] < RANK[asAnswer(r.band)];
  }
  if (r.source === 'vote') return r.answer === 'less' || r.answer === 'inbox' || (r.band === 'sound' && r.answer === 'show');
  if (r.source === 'mark' && r.answer === 'inbox') return true;
  return NEGATIVE_ANSWERS.has(r.answer);
}

/** Whether writing in the conversation later should damp this negative answer (not person-, topic-, or moment-only). */
function tracksConvReengagement(r: Row): boolean {
  if (!r.conversation_id || !isNegativeAnswer(r)) return false;
  if (r.scope === 'person') return false;
  if (r.reason === 'not_person' || r.reason === 'not_topic' || r.reason === 'bad_moment') return false;
  if (r.source === 'feed' && r.parts) {
    try {
      const parts = JSON.parse(r.parts) as P.CalPart[];
      if (parts.length && !parts.includes('chat') && !parts.includes('wait')) return false;
    } catch {}
  }
  return true;
}

/** Distinct sessions (at least an hour apart, starting at least an hour after `since`) where you wrote in a chat. */
export function reengagementTurns(times: readonly number[], since: number): number {
  let turns = 0;
  let last = since;
  for (const ts of times) {
    if (ts < last + HOUR) continue;
    turns++;
    last = ts;
  }
  return turns;
}

/** A feed answer as the mark it stands for: it should have sounded, or the sound was wrong. */
function feedMark(did: P.CalAnswer, answer: P.CalAnswer): P.TriageMarks | null {
  if (did === 'sound' && answer !== 'sound') return { alert: false };
  if (did !== 'sound' && answer === 'sound') return { alert: true };
  return null;
}

/** What each answer says of how long it can wait: needed within 10 minutes, an hour, the day. */
const FEED_WAIT: Record<P.CalAnswer, AttnExample['wait']> = { sound: [1, 1, 1], show: [0, undefined, 1], inbox: [0, 0, undefined] };

/**
 * A feed answer (Sound / Show / Inbox) as what it teaches: with no parts named, want and can-wait toward it and a
 * sound's cost at that moment a little; with parts named, only those parts.
 */
export function feedRouted(a: Row, base: AttnExample, e: (x: Partial<AttnExample>) => AttnExample, keys: string[]): AttnExample[] {
  const ans = a.answer as P.CalAnswer;
  const gave = asAnswer(a.band);
  const dir = Math.sign(RANK[ans] - RANK[gave]);
  const y: 0 | 1 = dir > 0 ? 1 : dir < 0 ? 0 : ans === 'inbox' ? 0 : 1;
  let parts: P.CalPart[] = [];
  try {
    parts = a.parts ? (JSON.parse(a.parts) as P.CalPart[]) : [];
  } catch {}
  const nudge = dir && (ans === 'sound' || gave === 'sound') ? { moment: { keys, by: dir > 0 ? -MOMENT_NUDGE : MOMENT_NUDGE } } : {};
  if (!parts.length) return [e({ ...(ans === 'inbox' ? {} : { want: 1 as const }), wait: FEED_WAIT[ans], ...nudge })];
  const out: AttnExample[] = [];
  for (const p of parts) {
    if (p === 'person') out.push(e({ want: y, owed: y, only: 'author' }));
    if (p === 'chat') out.push(e({ want: y, only: 'conv' }));
    if (p === 'topic' && base.words.length) out.push(e({ want: y, only: 'words' }));
    if (p === 'wait') out.push(e({ wait: FEED_WAIT[ans] }));
    if (p === 'moment' && keys.length && dir) out.push(e({ moment: { keys, by: dir > 0 ? -MOMENT_STEP : MOMENT_STEP } }));
  }
  return out;
}

/**
 * A mark given in place as what it teaches: Should have alerted, a sound (wanted, needed within minutes); Alert was
 * wrong, not a sound (not needed within minutes; want unchanged); Less like this, toward the inbox and unread.
 */
export function markRouted(answer: string, e: (x: Partial<AttnExample>) => AttnExample): AttnExample[] {
  switch (answer) {
    case 'should_alert':
      return [e({ want: 1, wait: [1, 1, 1] })];
    case 'alert_wrong':
      return [e({ wait: [0, undefined, undefined] })];
    case 'less':
      return [e({ want: 0, wait: [0, 0, undefined] })];
    case 'sound':
    case 'show':
      return [e({ want: 1, wait: FEED_WAIT[answer] })];
    case 'inbox':
      return [e({ wait: FEED_WAIT.inbox })];
    default:
      return [];
  }
}
