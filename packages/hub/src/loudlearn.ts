/**
 * Answer, calibration and settings API. Live decisions and previews read preferences.ts immediately.
 * The older training worker is only needed when the value scorer is disabled.
 */
import { isValueLive } from './value.ts';
import { isLevel, isNegativeAnswer, markRouted, MIRRORS_MARK, routed } from './answer-targets.ts';
export { isNegativeAnswer, markRouted, routed, feedRouted } from './answer-targets.ts';
import { preferences } from './preferences.ts';
import { preview } from './preference-score.ts';
import type * as P from '@dither-chat/protocol';
import { bandOf, DEFAULT_ATTENTION_PREFS, CAL_ANSWERS, LOUDER_WHY, QUIETER_WHY, NOTIFICATION_LEVELS } from '@dither-chat/protocol';
import type { InboxSourceRegistry } from './sources/registry.ts';
import { OLD_VOTE, type Namer } from './learn.ts';
import { answerWeight, ATTN_WEIGHTS, emptyAttnModel, negativeAnswerWeight, trainAttn, validAttnModel, WAIT_POLICY_VERSION, type AttnExample, type AttnModel } from './loudness.ts';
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
  /** Rollback and DITHER_VALUE_LIVE=0 only. Never consulted by live value scoring or previews. */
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
  mark: ((messageId: string, marks: P.TriageMarks, now: number) => void) | null = null;
  namer: Namer | null = null;
  /** Called after the model refits so the inbox can rescore conversations whose affinity moved. */
  onLearn?: () => void;
  private otherCache: { at: number; examples: AttnExample[] } | null = null;
  /** Model missing, upgraded (v1 → v2), or new marks at start: the first round refits. */
  private stale = false;

  constructor(private store: Store, private inbox?: InboxSourceRegistry, private fitLegacy = !isValueLive()) {
    this.retrain = acquireRetrainThread(store);
    const saved = store.metaValue<Saved>('attn_model');
    if (saved && validAttnModel(saved.model)) {
      this.model = saved.model;
      this.rejected = saved.rejected ?? [];
    } else if (saved?.rejected) {
      this.rejected = saved.rejected;
    }
    const model = preferences(store.db);
    this.feed = new CalibrationFeed(store.db, (id) => this.describe(id), {
      preview: (id, now) => this.preview(id, now), signals: (now) => this.signals(now),
    });
    this.stale = this.fitLegacy && (this.syncMarks() > 0 || !saved || !validAttnModel(saved.model) || !saved.marks || saved.policy !== WAIT_POLICY_VERSION || !!saved.stale);
    void model.start().catch((e) => {
      if (!this.stopped && !isClosedDbError(e)) jobFailed('preferences: backfill', e);
    });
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
           EXISTS (SELECT 1 FROM attn_answer a WHERE a.message_id = t.message_id AND ${MIRRORS_MARK}) AS mirrored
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
    if (this.fitLegacy) {
      const n = this.store.one<Row>(`SELECT COUNT(*) AS n FROM attn_answer WHERE ${IN_PLACE} AND (until IS NULL OR until > ?)`, now)?.n ?? 0;
      return n + this.otherExamples(now).length;
    }
    const model = preferences(this.store.db);
    model.sync(now);
    return this.store.one<Row>(`SELECT COUNT(DISTINCT source_key) AS n FROM evidence
      WHERE revoked_at IS NULL AND at <= ? AND source IN ('notification','sheet','mark','vote','checkin','session','delay')
        AND (expires_at IS NULL OR expires_at > ?)`, now, now)!.n;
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
         OR (source = 'notification' AND answer IN ('louder', 'quieter', 'worth', 'could_wait', 'sooner', 'sound', 'regular', 'silent', 'inbox')))`,
    ).run(messageId).changes;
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
    const correction = quick && !b.scope;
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
        this.mark(b.messageId, correction ? { alert: null, less: false, ...(asMark ?? {}) } : asMark!, now);
        if (mail) this.otherCache = null;
      } catch (e) {
        console.error('attention: the mark could not be kept', e);
      }
    }
    if (correction && b.messageId.startsWith('msg_')) s.dirty.messages.set(b.messageId, true);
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
    if (marks.alert !== undefined || marks.less) this.clearDirection(messageId);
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
    // Keep the original delivered prediction for regret. Freeze what the user actually saw separately.
    it.p = JSON.stringify(this.feed.afterOf(it, now) ?? JSON.parse(it.p));
    const base = typeof it.loud_base === 'number' ? it.loud_base : this.loudNow(it.message_id, now);
    const t = s.one<Row>(`SELECT t.decision, m.conversation_id, COALESCE(i.person_id, m.author_id) AS author FROM message m LEFT JOIN triage t ON t.message_id = m.id LEFT JOIN identity i ON i.id = m.author_id WHERE m.id = ?`, it.message_id);
    const answerId = newId('ans');
    s.db
      .query(`INSERT INTO attn_answer (id, message_id, conversation_id, author, answer, source, checkin_id, band, sounded, chance, at) VALUES (?, ?, ?, ?, ?, 'feed', ?, ?, ?, ?, ?)`)
      .run(answerId, it.message_id, t?.conversation_id ?? it.conversation_id, t?.author ?? it.author, answer, id, it.did, it.did === 'sound' ? 1 : 0, it.chance, now);
    this.feed.answered(id, answer, answerId, base, now, it.p);
    const mark = feedMark(it.did, answer);
    if (mark && this.mark && t?.decision && t.decision !== 'silent') this.tryMark(it.message_id, mark, now);
    return { it, answerId };
  }

  /** Sound / Show / Inbox on a feed item: kept as an answer, learned at once. Says the chances before and after. */
  feedAnswer(id: string, answer: P.CalAnswer, now = Date.now()): P.CalAnswerResult {
    const { it, answerId } = this.recordFeedAnswer(id, answer, now);
    this.learn(now);
    const after = this.feed.afterOf(this.feed.get(id)!, now) ?? (JSON.parse(it.p) as P.Trio);
    this.feed.settleAfter(id, after, now);
    return { ok: true, answerId, before: JSON.parse(it.p), after };
  }

  /** Off-main-thread variant of `feedAnswer` for HTTP handlers: writes immediately, fits off-main-thread, then settles `after`. */
  async feedAnswerAsync(id: string, answer: P.CalAnswer, now = Date.now()): Promise<P.CalAnswerResult> {
    const { it, answerId } = this.recordFeedAnswer(id, answer, now);
    await this.learnAsync(now);
    const row = this.feed.get(id);
    const after = (row && this.feed.afterOf(row, now)) ?? (JSON.parse(it.p) as P.Trio);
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
    const after = this.feed.afterOf(this.feed.get(id)!, now) ?? (JSON.parse(it.p) as P.Trio);
    this.store.db.query('UPDATE cal_item SET after = ? WHERE id = ?').run(JSON.stringify(after), id);
    return { ok: true, after };
  }

  /** Off-main-thread variant of `feedParts` for HTTP handlers. */
  async feedPartsAsync(id: string, parts: P.CalPart[], now = Date.now()): Promise<P.CalPartsResult> {
    const it = this.recordFeedParts(id, parts);
    await this.learnAsync(now);
    const row = this.feed.get(id);
    const after = (row && this.feed.afterOf(row, now)) ?? (JSON.parse(it.p) as P.Trio);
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

  private tryMark(messageId: string, marks: P.TriageMarks, now = Date.now()) {
    try {
      this.mark?.(messageId, marks, now);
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
      if (this.clearDirection(messageId)) this.mark?.(messageId, { alert: null, less: false }, now);
      const repeats = s.one<Row>(
        `SELECT COUNT(*) AS n FROM attn_answer WHERE conversation_id = ? AND band = ? AND vote = 'down' AND id != ? AND at >= ?`,
        row.cid, band, id, now - 90 * DAY,
      )?.n ?? 0;
      const effect = { score: row.score, loudness: row.loud, rule: rule ?? null, priorDownvotes: repeats, before: this.points(messageId, now) };
      s.db.query(`INSERT OR REPLACE INTO attn_answer (id, message_id, conversation_id, author, answer, source, band, sounded, at, vote, effect)
                  VALUES (?, ?, ?, ?, ?, 'vote', ?, ?, ?, ?, ?)`)
        .run(id, messageId, row.cid, row.author, answer, band, row.sounded ?? 0, now, vote, JSON.stringify(effect));
      // Record the actual change in learned components, even if an explicit rule still fixes the delivered level.
      void this.scheduleLearn(now).then(() => {
        if (this.stopped) return;
        const after = this.points(messageId, now);
        s.db.query('UPDATE attn_answer SET effect = ? WHERE id = ? AND at = ? AND vote = ?')
          .run(JSON.stringify({ ...effect, after }), id, now, vote);
      });
    }
    s.dirty.messages.set(messageId, true);
    return { vote, conflict };
  }

  preview(messageId: string, now = Date.now()) {
    return preview(this.store.db, messageId, now, this.prefs().readily);
  }

  loudNow(messageId: string, now = Date.now()): number | null {
    return this.preview(messageId, now)?.loud.loudness ?? null;
  }

  points(messageId: string, now = Date.now()) {
    return this.preview(messageId, now)?.points() ?? null;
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
    return this.fitLegacy && (this.stale || !this.model.learnedAt || now - this.model.learnedAt > DAY || now < this.model.learnedAt);
  }

  /** Fit again: after each answer (what you did as last read), and daily (read again). */
  learn(now = Date.now(), daily = false, outcomes?: Map<string, Outcome>) {
    preferences(this.store.db).sync(now);
    if (!this.fitLegacy) return this.onLearn?.();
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
    preferences(this.store.db).sync(now);
    if (this.stopped) return Promise.resolve();
    if (!this.fitLegacy) {
      this.onLearn?.();
      return Promise.resolve();
    }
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
    preferences(this.store.db).sync(now);
    if (this.stopped) return;
    if (!this.fitLegacy) return this.onLearn?.();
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
    preferences(this.store.db).forget(key, rejected, now);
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

  worth(c: { conv: string; author: string | null }) {
    return 1 + this.affinity(c);
  }

  affinity(c: { conv: string; author?: string | null }, now = Date.now()) {
    return Math.tanh(preferences(this.store.db).estimate({ chat: c.conv, person: c.author ?? undefined, ambient: true }, now).mean);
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
      learned: preferences(this.store.db).learned(this.namer, now),
    };
  }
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
