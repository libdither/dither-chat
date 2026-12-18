/**
 * Your marks on triage's decisions, and the model learned from them (learn.ts, docs/notifications.md). A mark says a
 * message should have alerted, that an alert was wrong, or "less like this"; after each one the model is fitted
 * again to everything it learns from (it takes well under a second) and backtested. Once a day too, as marks age,
 * decisions stand and what you did is read again.
 *
 * What each chance learns from:
 *  - alert: your marks; alerts you left unmarked for half a day (a little, as "that was right"); messages the local
 *    model read that did not alert and were not marked (a little, as "that was right too").
 *  - important: "less like this"; what you did after a message (labels.ts: answered, opened, swiped away); and the
 *    votes from before the tiers, at half weight.
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { ALERT_BAR, backtest, describe, emptyModel, isTier, OLD_VOTE, STOOD, STOOD_PER_PLACE, topWeights, train, validModel, voteWeight, words, features, type Example, type Facts, type Model, type Namer } from './learn.ts';
import { SHOWN, type Store } from './store.ts';
import type { Triage } from './triage.ts';
import { gatherOutcomes, type Outcome } from './labels.ts';
import { jobFailed } from './errors.ts';
import { buildImplicitFromOutcomes } from './retrain-core.ts';
import { acquireRetrainThread, isClosedDbError, releaseRetrainThread, RetrainStopped, type RetrainThread } from './retrain.ts';

type Row = Record<string, any>;
const HOUR = 3_600_000;
const DAY = 86_400_000;

interface State {
  model: Model;
  /** Features you told it to forget. */
  rejected: string[];
  learnedAt: number | null;
  lastReason: string | null;
}

/** What you did is learned from over this long. */
const IMPLICIT_WINDOW = 14 * DAY;
/** What you did is read again at the daily refit, or after this long: a pass over two weeks of messages, a few seconds on a busy hub. */
const IMPLICIT_TTL = DAY;
/** Of what you did, the live model takes this many per conversation, the newest: one busy chat must not outweigh the rest. */
export const IMPLICIT_PER_PLACE = 10;
/** An alert left unmarked this long stood; so did a Conversation message that did not alert. */
export const STOOD_AFTER = 12 * HOUR;
/** How long a worked-out preview stands. */
const PREVIEW_EVERY = HOUR;
/** The levels the list can be set to, for the preview. */
export const LIST_LEVELS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];

/**
 * What else triage decides on with the same model (mail/triage.ts): its marks are kept there, join these examples,
 * and teach the same weights, so "less like this" on Sam's mail moves Sam's chats too.
 */
export interface OtherVotes {
  examples(now: number): Example[];
  /** A mark on one of its messages; undefined when the message is not one of its own. */
  mark(messageId: string, marks: P.TriageMarks, now: number): P.TriageMarks | undefined;
  /** Names for its conversations and spaces, in what was learned; null when the id is not its own. */
  names?: { conversation?(id: string): string | null; space?(id: string): string | null };
}

export class TriageVotes {
  readonly retrain: RetrainThread;
  /** Debounce window for per-click feedback retrains (coalesces rapid clicks before fitting off-main-thread). */
  debounceMs = 250;
  private state: State;
  private implicitCache: { at: number; examples: Example[] } | null = null;
  private previewCache: { at: number; rows: P.TriagePolicyView['preview'] } | null = null;
  private debounceTimer: Timer | null = null;
  private pendingLearn: { reason: string; now: number } | null = null;
  private learnRunning: Promise<void> | null = null;
  private learnWaiters: (() => void)[] = [];
  private stopped = false;
  /** Mail's marks (mail/triage.ts). */
  readonly others: OtherVotes[] = [];
  /** Told of a mark taken by a route of its own (mail's vote), so the loudness scale learns it too (main.ts). */
  onMark: ((messageId: string, marks: P.TriageMarks) => void) | null = null;
  /** Called after an off-main-thread retrain saves a new model, so listeners (e.g. HubServer) can push the fresh policy. */
  onLearned: ((policy: P.TriagePolicyView) => void) | null = null;

  constructor(
    private store: Store,
    private triage: Triage,
  ) {
    this.retrain = acquireRetrainThread(store);
    const saved = store.triagePolicy<Partial<State>>() ?? {};
    // A model from before the tiers predicted other chances: it starts over from the marks and the old votes.
    const ok = validModel(saved.model);
    this.state = {
      model: ok ? saved.model! : emptyModel(),
      rejected: saved.rejected ?? [],
      learnedAt: ok ? (saved.learnedAt ?? null) : null,
      lastReason: ok ? (saved.lastReason ?? null) : null,
    };
    if (!ok && saved.model) {
      // Start over at once from the marks and the old votes, which is quick. What you did is two weeks of messages
      // to read, seconds on a busy hub: the first tick does that (`daily`, which finds nothing learned yet).
      const ex = [...this.marked(Date.now()), ...this.stood(Date.now())];
      const model = train(ex, new Set(this.state.rejected));
      this.state = { ...this.state, model, lastReason: 'the tiers replaced the levels' };
      this.store.setTriagePolicy(this.state);
    }
    this.publish();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    const dirty = !!(this.debounceTimer || this.pendingLearn || this.learnRunning);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingLearn = null;
    this.resolveLearnWaiters();
    if (dirty) {
      // Clear `learnedAt` before stopping so pending/in-flight marks trigger an immediate refit on the next startup.
      this.state = { ...this.state, learnedAt: null };
      try {
        this.store.setTriagePolicy(this.state);
      } catch (e) {
        if (!isClosedDbError(e)) throw e;
      }
    }
    releaseRetrainThread(this.store, this.retrain);
  }

  /** Everything the live model learns from: marks, old votes, what stood, and the newest of what you did in each place. */
  examples(now = Date.now(), outcomes?: Map<string, Outcome>): Example[] {
    return this.examplesFrom(now, this.implicit(now, false, outcomes));
  }

  private examplesFrom(now: number, implicit: Example[]): Example[] {
    const out = this.marked(now);
    out.push(...this.stood(now));
    const per = new Map<string, number>();
    for (const e of [...implicit].sort((a, b) => b.at - a.at)) {
      const n = per.get(e.facts.conversation) ?? 0;
      if (n >= IMPLICIT_PER_PLACE) continue;
      per.set(e.facts.conversation, n + 1);
      out.push(e);
    }
    for (const o of this.others) out.push(...o.examples(now));
    return out;
  }

  /** Marks and older votes only (what `view()` backtests against, avoiding an unnecessary 14-day implicit scan). */
  private votedExamples(now: number): Example[] {
    const out = this.marked(now);
    for (const o of this.others) out.push(...o.examples(now));
    return out;
  }

  /** Your marks, and the votes from before the tiers. Facts missing on older votes are filled in. */
  private marked(now: number): Example[] {
    const s = this.store;
    const out: Example[] = [];
    // Each half walks its own index (triage_marked, triage_feedback): asked for together, every decision is read.
    const cols = `t.message_id, t.decision, t.was, t.feedback, t.feedback_at, t.alert_mark, t.less_mark, t.marked_at, t.facts, m.body`;
    const rows = new Map<string, Row>();
    for (const r of s.raw<Row>(`SELECT ${cols} FROM triage t LEFT JOIN message m ON m.id = t.message_id WHERE t.marked_at IS NOT NULL ORDER BY t.marked_at DESC LIMIT 5000`)) rows.set(r.message_id, r);
    for (const r of s.raw<Row>(`SELECT ${cols} FROM triage t LEFT JOIN message m ON m.id = t.message_id WHERE t.feedback IS NOT NULL ORDER BY t.feedback_at DESC LIMIT 5000`)) rows.set(r.message_id, r);
    for (const r of rows.values()) {
      let facts = r.facts ? (JSON.parse(r.facts) as Facts) : null;
      const base = r.was ?? r.decision;
      if (!facts && isTier(base)) {
        facts = this.triage.factsFor(r.message_id, base);
        if (facts) s.setTriageFacts(r.message_id, facts);
      }
      if (!facts) continue;
      const ws = words(r.body ?? '');
      // The shared classifier cannot constrain a label to a single feature. Leave scoped corrections to loudness.
      const scoped = r.marked_at != null && s.one(`SELECT 1 FROM attn_answer WHERE message_id = ?
        AND (scope IS NOT NULL OR reason IS NOT NULL OR parts IS NOT NULL OR until IS NOT NULL) LIMIT 1`, r.message_id);
      if (r.marked_at != null && !scoped) {
        const y: Example['y'] = {};
        if (r.alert_mark != null) y.alert = r.alert_mark ? 1 : 0;
        if (r.less_mark) y.important = 0;
        if (Object.keys(y).length) out.push({ id: r.message_id, facts, words: ws, y, weight: voteWeight(r.marked_at, now), vote: true, at: r.marked_at });
      }
      // "Less like this" says more than the vote it replaces.
      if (r.feedback && !r.less_mark) out.push({ id: r.message_id, facts, words: ws, label: r.feedback, weight: OLD_VOTE * voteWeight(r.feedback_at ?? now, now), vote: true, at: r.feedback_at ?? 0 });
    }
    return out;
  }

  /**
   * What stood since the tiers: alerts the model made that you left unmarked say "that was right" (a rule's alerts
   * say nothing of the model); Conversation messages it read and did not raise say the same of not alerting.
   */
  private stood(now: number): Example[] {
    const since = Math.max(this.store.tiersAt(), now - 30 * DAY);
    const rows = this.store.raw<Row>(
      `SELECT decision, facts, created_at FROM (
         SELECT t.decision, t.facts, t.created_at, ROW_NUMBER() OVER (PARTITION BY m.conversation_id, t.decision ORDER BY t.created_at DESC) AS n
         FROM triage t INDEXED BY triage_tier_score JOIN message m ON m.id = t.message_id
         WHERE t.marked_at IS NULL AND t.facts IS NOT NULL AND t.decision IN ('push', 'quiet') AND t.created_at > ? AND t.created_at < ?
           AND NOT EXISTS (SELECT 1 FROM attn_answer WHERE id = 'vote_' || t.message_id)
           AND json_extract(t.facts, '$.judge') IS NOT NULL AND json_extract(t.facts, '$.base') != 'push')
       WHERE n <= ?`,
      since,
      now - STOOD_AFTER,
      STOOD_PER_PLACE,
    );
    return rows.map((r) => ({ facts: JSON.parse(r.facts), words: [], y: { alert: r.decision === 'push' ? 1 : 0 }, weight: STOOD, vote: false, at: r.created_at }) as Example);
  }

  /** What you did after the messages of the last two weeks (labels.ts), as examples of importance; marked ones left out. */
  private implicit(now: number, fresh = false, outcomes?: Map<string, Outcome>): Example[] {
    if (!fresh && !outcomes && this.implicitCache && now - this.implicitCache.at <= IMPLICIT_TTL && now >= this.implicitCache.at) return this.implicitCache.examples;
    const s = this.store;
    const map = outcomes ?? gatherOutcomes(s.db, now - IMPLICIT_WINDOW, now, { now });
    const out = buildImplicitFromOutcomes(s.db, map, now, { votes: true, loud: false }).votesImplicit;
    this.implicitCache = { at: now, examples: out };
    return out;
  }

  /** Populates the implicit-outcomes cache from a shared off-main-thread `gatherOutcomes` pass. */
  setImplicitCache(at: number, examples: Example[]) {
    this.implicitCache = { at, examples };
  }

  /** Whether the daily retrain is due. */
  dailyDue(now = Date.now()): boolean {
    return !this.state.learnedAt || now - this.state.learnedAt > DAY;
  }

  /** Mark a decision (null takes a mark back), then learn again (or schedule a debounced off-main-thread fit when `defer` is set). */
  mark(messageId: string, marks: P.TriageMarks, now = Date.now(), o?: { defer?: boolean }): { marks: P.TriageMarks; policy: P.TriagePolicyView } {
    for (const other of this.others) {
      const made = other.mark(messageId, marks, now);
      if (made === undefined) continue;
      if (o?.defer) {
        void this.scheduleLearn('a mark', now);
        return { marks: made, policy: this.view(now, this.votedExamples(now)) };
      }
      const ex = this.examples(now);
      this.learn('a mark', now, ex);
      return { marks: made, policy: this.view(now, ex) };
    }
    const s = this.store;
    const t = s.one<Row>('SELECT decision, was, facts FROM triage WHERE message_id = ?', messageId);
    if (!t) throw new Error('Triage never decided on this message');
    if (!isTier(t.decision)) throw new Error('This place is silenced: change its notification setting instead');
    if (!t.facts) {
      const f = this.triage.factsFor(messageId, t.was ?? t.decision);
      if (f) s.setTriageFacts(messageId, f);
    }
    s.triageMark(messageId, marks, now);
    this.triage.forgetMarked();
    const r = s.one<Row>('SELECT alert_mark, less_mark FROM triage WHERE message_id = ?', messageId)!;
    const outMarks: P.TriageMarks = { ...(r.alert_mark != null ? { alert: !!r.alert_mark } : {}), ...(r.less_mark ? { less: true } : {}) };
    if (o?.defer) {
      void this.scheduleLearn('a mark', now);
      return { marks: outMarks, policy: this.view(now, this.votedExamples(now)) };
    }
    const ex = this.examples(now);
    this.learn('a mark', now, ex);
    return { marks: outMarks, policy: this.view(now, ex) };
  }

  /** Once a day: marks age, decisions stand and what you did joins in. */
  daily(now = Date.now(), outcomes?: Map<string, Outcome>) {
    if (this.dailyDue(now)) this.learn('daily', now, undefined, outcomes);
  }

  learn(reason: string, now = Date.now(), ex?: Example[], outcomes?: Map<string, Outcome>) {
    // The daily refit reads what you did again; a mark refits on it as last read.
    if (reason === 'daily') this.implicit(now, true, outcomes);
    ex ??= this.examples(now, outcomes);
    const model = train(ex, new Set(this.state.rejected));
    this.state = { ...this.state, model, learnedAt: now, lastReason: reason };
    this.save();
  }

  /** Debounces and coalesces feedback retrains off the main thread so rapid clicks never stall HTTP responses. */
  scheduleLearn(reason: string, now = Date.now(), o?: { debounceMs?: number }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pendingLearn = { reason, now };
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
  async learnAsync(reason: string, now = Date.now(), o: { freshImplicit?: boolean; skipImplicitGather?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    // Wait for any in-flight fit so models never commit out of order.
    while (this.learnRunning) await this.learnRunning;
    if (this.stopped) return;
    const run = this.runLearnOnce(reason, now, o).finally(() => {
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
    const run = this.runLearnOnce(next.reason, next.now, {}).finally(() => {
      if (this.learnRunning === run) this.learnRunning = null;
      if (!this.stopped && this.pendingLearn && !this.debounceTimer) this.pumpLearn();
      else if (!this.learnRunning && !this.pendingLearn) this.resolveLearnWaiters();
    });
    this.learnRunning = run;
  }

  private async runLearnOnce(reason: string, now: number, o: { freshImplicit?: boolean; skipImplicitGather?: boolean }): Promise<void> {
    try {
      const stale = !this.implicitCache || now - this.implicitCache.at > IMPLICIT_TTL || now < this.implicitCache.at;
      if (!o.skipImplicitGather && (o.freshImplicit || reason === 'daily' || stale)) {
        const gathered = await this.retrain.gatherImplicit(now, { votes: true, loud: false });
        if (this.stopped) return;
        this.implicitCache = { at: now, examples: gathered.votesImplicit };
      }
      const ex = this.examplesFrom(now, this.implicitCache?.examples ?? []);
      const model = await this.retrain.trainVotes(ex, this.state.rejected);
      if (this.stopped) return;
      this.state = { ...this.state, model, learnedAt: now, lastReason: reason };
      this.save();
      if (this.onLearned) this.onLearned(this.view(now, ex));
    } catch (e) {
      if (e instanceof RetrainStopped || this.stopped || isClosedDbError(e)) return;
      console.error('triage: could not learn', e);
      jobFailed('triage: learn', e);
    }
  }

  private resolveLearnWaiters() {
    const waiters = this.learnWaiters;
    this.learnWaiters = [];
    for (const r of waiters) r();
  }

  /**
   * Chats a day the list would have held over the last week at each level: a chat counts once a day, when a message
   * outside the Conversation tier reached that importance. A week of decisions is a second or more to read on a busy
   * hub, so it is read in the background, a few hours of them at a time (`refreshPreview`), at most once an hour:
   * this answers with what was last worked out, and with nothing until the first time.
   */
  preview(now = Date.now()): P.TriagePolicyView['preview'] {
    if (this.stopped) return this.previewCache?.rows ?? [];
    if (!this.previewBusy && (!this.previewCache || now - this.previewCache.at >= PREVIEW_EVERY || now < this.previewCache.at)) {
      this.previewBusy = this.refreshPreview(now)
        // The hub stopping while it reads is not worth a line.
        .catch((e) => this.stopped || isClosedDbError(e) || (console.error('triage: the list preview could not be worked out', e), jobFailed('triage: list preview', e)))
        .finally(() => (this.previewBusy = null));
    }
    return this.previewCache?.rows ?? [];
  }
  private previewBusy: Promise<unknown> | null = null;

  /** Resolves once there is a preview to show: at once when one was worked out before, else when the first is. */
  async previewReady(now = Date.now()): Promise<void> {
    if (this.previewCache) return;
    this.preview(now);
    await this.previewBusy;
  }

  /** Work the preview out now, `stepHours` of decisions at a time with room for everything else between. */
  async refreshPreview(now = Date.now(), days = 7, stepHours = 6, pause: () => Promise<unknown> = () => new Promise((r) => setTimeout(r, 5))): Promise<P.TriagePolicyView['preview']> {
    if (this.stopped) return [];
    const q = this.store.db.query(
      `SELECT m.conversation_id AS conv, CAST(t.created_at / ${DAY} AS INTEGER) AS day, MAX(t.score) AS score
       FROM triage t INDEXED BY triage_created JOIN message m ON m.id = t.message_id
       WHERE t.created_at > ? AND t.created_at <= ? AND t.decision IN ('digest', 'drop') AND t.score >= ?
       GROUP BY m.conversation_id, day`,
    );
    const best = new Map<string, number>();
    const step = stepHours * HOUR;
    for (let from = now - days * DAY; from < now; from += step) {
      if (this.stopped) return [];
      for (const r of q.all(from, Math.min(now, from + step), LIST_LEVELS[0]) as Row[]) {
        const k = `${r.conv}|${r.day}`;
        if ((best.get(k) ?? 0) < r.score) best.set(k, r.score);
      }
      await pause();
    }
    if (this.stopped) return [];
    const scores = [...best.values()];
    const rows = LIST_LEVELS.map((level) => ({ level, perDay: Math.round((scores.filter((s) => s >= level).length / days) * 10) / 10 }));
    this.previewCache = { at: now, rows };
    return rows;
  }

  /** Forget a feature for good (it is never learned again), or let it be learned again. */
  forget(key: string, rejected: boolean, now = Date.now()) {
    const st = this.state;
    st.rejected = rejected ? [...new Set([...st.rejected, key])] : st.rejected.filter((k) => k !== key);
    this.learn(rejected ? 'you had it forget something' : 'you let something be learned again', now);
  }

  /** Async off-main-thread variant of `forget()` for HTTP handlers. */
  async forgetAsync(key: string, rejected: boolean, now = Date.now()): Promise<void> {
    const st = this.state;
    st.rejected = rejected ? [...new Set([...st.rejected, key])] : st.rejected.filter((k) => k !== key);
    await this.learnAsync(rejected ? 'you had it forget something' : 'you let something be learned again', now);
  }

  view(now = Date.now(), ex?: Example[]): P.TriagePolicyView {
    const all = ex ?? this.votedExamples(now);
    const n = this.namer();
    const m = this.state.model;
    const t = this.triage.thresholds();
    const bt = backtest(m, all, t);
    const voted = all.filter((e) => e.vote).map((e) => new Set(features(e.facts, e.words).map(([k]) => k)));
    return {
      factors: topWeights(m).map((w) => ({ key: w.feature, text: describe(w.feature, n), head: w.head, weight: w.weight, votes: voted.filter((s) => s.has(w.feature)).length })),
      rejected: this.state.rejected.map((key) => ({ key, text: describe(key, n) })),
      votes: bt.votes,
      errors: bt.errors,
      baseline: bt.baseline,
      thresholds: t,
      bars: { ...ALERT_BAR },
      preview: this.preview(now),
      learnedAt: this.state.learnedAt,
      lastReason: this.state.lastReason,
    };
  }

  private save() {
    this.store.setTriagePolicy(this.state);
    this.publish();
  }

  private publish() {
    this.triage.learned = this.state.model;
    this.triage.namer ??= this.namer();
  }

  private otherName(kind: 'conversation' | 'space', id: string): string | null {
    for (const o of this.others) {
      const n = o.names?.[kind]?.(id);
      if (n) return n;
    }
    return null;
  }

  namer(): Namer {
    const s = this.store;
    return {
      conversation: (id) => {
        const c = s.one<Row>('SELECT * FROM conversation WHERE id = ?', id);
        if (!c) return this.otherName('conversation', id) ?? 'a conversation';
        return c.shape === 'direct' ? `your DM with ${this.triage.placeName(c)}` : this.triage.placeName(c);
      },
      space: (id) => s.one<Row>('SELECT name FROM space WHERE id = ?', id)?.name ?? this.otherName('space', id) ?? 'a server',
      person: (id) =>
        s.one<Row>('SELECT name FROM person WHERE id = ?', id)?.name ??
        s.one<Row>(`SELECT ${SHOWN} AS n FROM identity i WHERE id = ?`, id)?.n ??
        'someone',
      network: (id) => NETWORK_META[id as P.Network]?.name ?? id,
    };
  }
}
