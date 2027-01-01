/**
 * Notification triage: message value and interruption cost (docs/notifications.md).
 *
 * Every new message from someone else gets a delivery loudness from 0 to 100, which puts it in one of four
 * bands: Sound ('push': sounds on phone, notifies on desktop), Show ('quiet': silent row in the phone's shade),
 * Inbox ('digest': ranked in the inbox, nothing pushed), or Unread ('drop': unread in its chat only).
 *
 * For each message, in order:
 *   1. A place you muted, a held message request, a blocked/ignored author, or quiet feed noise: silent.
 *   2. A person or place you set to Always alert, or a calendar reminder: loudness 100 (Sound).
 *   3. Smooth participation (recency decaying with group intimacy, long-term reply habit) and first-contact novelty
 *      for brand-new small groups (<= 10 members).
 *   4. Compute value, then price an interruption separately. List-only and natively muted places cap at Inbox.
 *      Messages sent silently never sound.
 *   5. After live delivery, the local model can refine eligible messages and escalate them once.
 *
 * A place's rule, most specific first:
 *   conversation > thread parent > containing spaces (nearest first) > account > network > global
 * With none set it is Automatic, and the network's own mutes still keep muted places to Inbox. 'none' is absolute.
 */

import { InboxSourceRegistry } from './sources/registry.ts';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_ATTENTION_PREFS, mutedNow, NETWORK_META, reminderOf } from '@dither-chat/protocol';
import { previewText, type Store } from './store.ts';
import { namedTokens } from './mentionrefs.ts';
import { describeActivity, type ActivityStore, type Features } from './activity.ts';
import { alertBar, emptyModel, judgedAlert, THRESHOLDS, UNJUDGED, words, type Facts, type Level, type Model, type Namer } from './learn.ts';
import { InteractionLog } from './interact.ts';
import { BAND_DECISION, chatterScale, emptyAttnModel, loudness, momentKeys, participationOf, readAffinityOf, residualWantDelta, wantPrior, type Participation } from './loudness.ts';
import { computeMessageValue, decideInterrupt, storedValue, groupInboxOnly, isValueLive, valueLoudness, valueReasons, type MessageValue } from './value.ts';
import { observedFraction, readEffectiveGaps } from './downtime.ts';
import type { GraphPriors } from './graph-priors.ts';
import type { Hindsight } from './hindsight.ts';
import { bondAt, bondScale, groupBondAt } from './bonds.ts';
import type { LoudLearner } from './loudlearn.ts';
import type { StoredLoud } from './store.ts';
import { blockedByYou, requestHeld } from './add.ts';
import { quietAuthor } from './accountself.ts';
import { FEED_REASON, feedItemOf, QUIET_FEED, sharedLine } from './feed.ts';

type Row = Record<string, any>;

export interface OpenReply {
  chance: number;
  openAuthor: string | null;
  openTs: number;
  openRid: number | null;
  messageId: string | null;
}

export interface Decision {
  value?: MessageValue;
  /** Eligible for background judgment after the fast decision commits. */
  pendingJudge?: boolean;
  decision: P.TriageDecision;
  /** Loudness scaled 0 to 1 (or null for silenced). */
  score: number | null;
  reasons: string[];
  decidedBy: 'rules' | 'model' | 'learned';
  title: string;
  /** What it was decided from; absent for silenced places, which are not marked. */
  facts?: Facts;
  /** The calibrated alert chance and want probability, kept for telemetry and older views. */
  probs?: P.TriageProbs;
  body: string;
  /** From a person set to always alert. */
  alwaysNotify?: boolean;
  /** What the activity log said about this place when deciding (DITHER_ACTIVITY_FEATURES), kept for training. */
  features?: Features;
  /** The keyword of yours it says: counts as about you, never an alert by itself. */
  keyword?: string;
  /** A rule of yours made it sound: the model does not decide. */
  forced?: boolean;
  /** The local model timed out or could not be reached. A late check may still escalate the decision. */
  unjudged?: boolean;
  /** Softened from Sound to Show only because a computer is in use: keep phone silent, still toast an active desktop. */
  deskToast?: boolean;
  /** Its loudness on the one scale (loudness.ts). */
  loud?: StoredLoud;
}

/** The local model's reading of a message: its chance, 0 to 1, that it cannot wait an hour or two; null when it did not answer. */
export type Judge = (text: string, signal?: AbortSignal) => Promise<number | null>;
/** The one question the local model is asked. A fixed string: jev caches by it. */
export const STOP_QUESTION = 'Does this message need the reader to stop what they are doing and act or reply within the next hour or two?';
/** At most this much of a message is read. */
export const JUDGE_CHARS = 500;
/** A place or person you marked "should have alerted" may be read by the local model for this long. */
export const MARKED_FOR = 90 * 86_400_000;
/** Brand-new groups get a first-contact novelty boost on their initial burst when intimacy or closeness >= NOVEL_FLOOR. */
const NOVEL_FLOOR = 0.3;
const NOVEL_BURST_MS = 10 * 60_000;
/**
 * Networks whose messages a machine writes: T3 Code's coding threads and calendars. Your keywords never match there,
 * nor in a bot's message or a feed's.
 */
const MACHINE_WRITTEN: ReadonlySet<string> = new Set<P.Network>(['t3', 'calendar']);

/** What the networks do where nothing is set: DMs and group chats notify on every message, channels on mentions. */
const NATIVE_DEFAULT: Record<P.Shape, 'all' | 'mentions' | 'none'> = { direct: 'all', group: 'all', channel: 'mentions', thread: 'mentions', self: 'none' };

export const URGENT = /\b(urgent|asap|emergency|right now|call me|help!|deadline|today|tonight|are you (around|there|free))\b/i;

export class Triage {
  readonly inbox = new InboxSourceRegistry();
  /** Shared importance/alert model for mail and notices (votes.ts keeps it). Chat uses `loud`. */
  learned: Model = emptyModel();
  /** Names places and people, for reasons in words (votes.ts). */
  namer: Namer | null = null;
  /** The local model (main.ts: jev). Without one nothing sounds by chance: only your rules do. */
  judge: Judge | null = null;
  /** Maximum duration of a single background model attempt. */
  judgeTimeoutMs = 3000;
  /** How long a decision waits on cold activity features before letting them warm in the background. */
  activityTimeoutMs: number | null = null;
  /** Content features of a message (embeddings.ts), kept with activity features when DITHER_EMBEDDINGS is on. */
  content: ((messageId: string) => Record<string, number>) | null = null;
  /** The loudness scale's learning and settings (loudlearn.ts). */
  loud: LoudLearner | null = null;
  /** The moment a message arrives in: a computer in use, and how long since the last sound (main.ts). */
  momentOf: ((now: number) => { desk: boolean; sinceSound: number | null }) | null = null;
  /** The inbox's needs-reply chance for a chat (attention.ts), where it has one. */
  owedOf: ((conversationId: string, now: number) => OpenReply | null) | null = null;
  /** Non-blocking people-graph closeness map (`person_id` and `identity_id` → monthly pairs, bonds.ts). */
  bonds: (() => ReadonlyMap<string, number[]> | null) | null = null;
  /** Non-blocking soft person-graph priors (closeness.ts `peekPriors`), for value.ts n_eff & smoothing. */
  priorsOf: (() => GraphPriors | null) | null = null;
  /** Expected visit duration estimator (attention.ts `estimateTime`), for value.ts. */
  estimateTimeOf: ((conversationId: string, shape: string, personKey: string | null, pReply: number, now: number) => { readMin: number; replyMin: number } | null) | null = null;
  /** Bayesian hindsight learner (hindsight.ts) supplying learned multipliers and pricing adjustments. */
  hindsight: Hindsight | null = null;
  /** Whether the physical value engine decides live (default true unless DITHER_VALUE_LIVE=0). */
  valueLive = isValueLive();
  private delays = new Map<boolean, { at: number; times: number[] }>();

  /** Silent sightings by app state. A swipe counts as seeing it. Unobserved clears count as 45-minute misses. */
  silentDelays(now: number, active: boolean): readonly number[] | undefined {
    if (!this.activity?.enabled) return undefined;
    const hit = this.delays.get(active);
    if (hit && now >= hit.at && now - hit.at < 5 * 60_000) return hit.times;
    const minute = 60_000;
    const rows = this.store.raw<Row>(
      `SELECT sent_at, shown_at, visible_at, tapped_at, replied_at, dismissed_at FROM notification INDEXED BY notification_sent
       WHERE sent_at BETWEEN ? AND ? AND alert = 0 AND (shown_at IS NOT NULL OR app_active = 1) AND message_id IS NOT NULL
         AND app_active = ? ORDER BY sent_at DESC LIMIT 100`,
      now - 28 * 24 * 60 * minute, now - 120 * minute, +active,
    );
    const missCap = 45;
    const times = rows.map((r) => {
      const base = r.shown_at ?? r.sent_at;
      return Math.min(missCap, ...[r.visible_at, r.tapped_at, r.replied_at, r.dismissed_at]
        .filter((at) => at != null && at >= base)
        .map((at) => (at - base) / minute));
    });
    this.delays.set(active, { at: now, times });
    return times;
  }

  private interactions: InteractionLog | null = null;
  private markedCache: { at: number; convs: Set<string>; authors: Set<string> } | null = null;

  constructor(
    private store: Store,
    private activity?: ActivityStore,
  ) {}

  /** Thresholds used by mail and notices triage. */
  thresholds(): P.TriageProbs {
    return { alert: THRESHOLDS.alert, important: this.store.listLevel() ?? THRESHOLDS.important };
  }

  /** Fold the last two months of who wrote when now (interact.ts), so the first message does not wait for it. */
  warm() {
    this.interact();
  }

  /** The live interaction + continuation fold (interact.ts), shared with elsewhere relevance scoring. */
  interactionLog(): InteractionLog {
    return this.interact();
  }

  private interact(): InteractionLog {
    this.interactions ??= new InteractionLog(this.store.db);
    this.interactions.catchUp();
    return this.interactions;
  }

  /** Places and people you marked "should have alerted" in the last `MARKED_FOR`. */
  marked(now = Date.now()): { convs: Set<string>; authors: Set<string> } {
    const c = this.markedCache;
    if (c && now - c.at < 60_000 && now >= c.at) return c;
    const convs = new Set<string>();
    const authors = new Set<string>();
    for (const r of this.store.raw<Row>(
      `SELECT m.conversation_id AS conv, COALESCE(i.person_id, m.author_id) AS author, a.scope, a.reason, a.parts, a.until
       FROM triage t JOIN message m ON m.id = t.message_id LEFT JOIN identity i ON i.id = m.author_id
       LEFT JOIN attn_answer a ON a.id = (SELECT id FROM attn_answer WHERE message_id = t.message_id ORDER BY at DESC LIMIT 1)
       WHERE t.alert_mark = 1 AND t.marked_at > ?`,
      now - MARKED_FOR,
    )) {
      if (r.until != null && r.until <= now) continue;
      const targets = r.parts ? JSON.parse(r.parts) : [];
      if (r.reason && !['person_matters', 'chat_matters'].includes(r.reason)) continue;
      const scope = r.reason === 'person_matters' ? 'person' : r.reason === 'chat_matters' ? 'chat' : r.scope;
      if (scope !== 'person' && (!targets.length || targets.includes('chat'))) convs.add(r.conv);
      if (r.author && scope !== 'chat' && (!targets.length || targets.includes('person'))) authors.add(r.author);
    }
    // A missed message opens the local urgency check here, without enrolling its sender's other chats.
    for (const r of this.store.raw<Row>(`SELECT conversation_id FROM attn_answer WHERE at > ? AND vote = 'down' AND band IN ('inbox', 'unread')`, now - MARKED_FOR)) {
      if (r.conversation_id) convs.add(r.conversation_id);
    }
    this.markedCache = { at: now, convs, authors };
    return this.markedCache;
  }

  forgetMarked() {
    this.markedCache = null;
  }

  /** Human-readable name of where a conversation lives, for titles and reasons. */
  placeName(c: Row): string {
    const s = this.store;
    if (c.shape === 'direct') {
      const peer = s.one<Row>(
        `SELECT COALESCE(p.name, i.display_name, i.handle, i.native_id) AS n FROM participant pa JOIN identity i ON i.id = pa.identity_id
         LEFT JOIN person p ON p.id = i.person_id WHERE pa.conversation_id = ? AND (p.is_self IS NULL OR p.is_self = 0) LIMIT 1`,
        c.id,
      );
      return peer?.n ?? 'Direct message';
    }
    if (c.shape === 'thread' && c.parent_id) {
      const parent = s.one<Row>('SELECT * FROM conversation WHERE id = ?', c.parent_id);
      return `${c.name ?? 'Thread'} in ${parent ? this.placeName(parent) : 'a channel'}`;
    }
    if (c.shape === 'channel') {
      const sp = this.ancestors(c.id)[0];
      const top = sp ? this.communityOf(sp.id) : null;
      return `${c.network === 'discord' ? '#' : ''}${c.name ?? 'channel'}${top ? ` · ${top.name}` : ''}`;
    }
    return c.name ?? 'Group';
  }

  communityOf(spaceId: string): Row | null {
    let cur = this.store.one<Row>('SELECT * FROM space WHERE id = ?', spaceId);
    const seen = new Set<string>();
    while (cur && cur.kind === 'section' && !seen.has(cur.id)) {
      seen.add(cur.id);
      const up = this.store.one<Row>(`SELECT s.* FROM space_edge e JOIN space s ON s.id = e.parent_id WHERE e.child_kind = 'space' AND e.child_id = ? LIMIT 1`, cur.id);
      if (!up) break;
      cur = up;
    }
    return cur;
  }

  /** Spaces containing a conversation, breadth-first (nearest first). Cycles in Matrix space graphs are tolerated. */
  ancestors(conversationId: string): Row[] {
    const out: Row[] = [];
    const seen = new Set<string>();
    let frontier = this.store.raw<Row>(
      `SELECT s.* FROM space_edge e JOIN space s ON s.id = e.parent_id WHERE e.child_kind = 'conversation' AND e.child_id = ?`,
      conversationId,
    );
    while (frontier.length) {
      const next: Row[] = [];
      for (const sp of frontier) {
        if (seen.has(sp.id)) continue;
        seen.add(sp.id);
        out.push(sp);
        next.push(...this.store.raw<Row>(`SELECT s.* FROM space_edge e JOIN space s ON s.id = e.parent_id WHERE e.child_kind = 'space' AND e.child_id = ?`, sp.id));
      }
      frontier = next;
    }
    return out;
  }

  /** The effective level for a conversation and where it came from. Also used by the UI's "why" panel. */
  effectiveLevel(
    conversationId: string,
    pre?: { rules?: Map<string, P.NotifyLevel>; conv?: Row | null },
  ): { level: P.NotifyLevel; source: string; explicit: boolean; native?: boolean } {
    const s = this.store;
    const c = pre?.conv !== undefined ? pre.conv : s.one<Row>('SELECT * FROM conversation WHERE id = ?', conversationId);
    if (!c) return { level: 'mentions', source: 'default', explicit: false };
    const rules =
      pre?.rules ??
      new Map(
        s
          .rules()
          .filter((r) => r.level !== 'smart')
          .map((r) => [`${r.scope}:${r.target ?? ''}`, r.level]),
      );
    const hit = (scope: string, target: string | null) => rules.get(`${scope}:${target ?? ''}`);
    const label = (x: Row) => `${x.name}${x.kind === 'section' ? '' : ` (${NETWORK_META[x.network as P.Network].spaceNoun})`}`;

    let l = hit('conversation', c.id);
    if (l) return { level: l, source: 'this conversation', explicit: true };
    const parent = c.shape === 'thread' && c.parent_id ? s.one<Row>('SELECT * FROM conversation WHERE id = ?', c.parent_id) : null;
    if (parent && (l = hit('conversation', parent.id))) return { level: l, source: `#${parent.name ?? 'parent'}`, explicit: true };
    // Compute ancestors once and share them with nativeLevel() so we never walk space_edge + space twice.
    let anc: Row[] | null = null;
    const getAnc = () => (anc ??= this.ancestors(parent?.id ?? c.id));
    if (rules.size > 0) {
      for (const sp of getAnc()) {
        if ((l = hit('space', sp.id))) return { level: l, source: label(sp), explicit: true };
      }
    }
    const accounts = s.vantageAccounts('conversation', c.id);
    const base = (() => {
      for (const a of accounts) {
        const r = hit('account', a);
        if (r) return { level: r, source: `account ${s.account(a)?.label ?? a}` };
      }
      if ((l = hit('network', c.network))) return { level: l, source: `all of ${NETWORK_META[c.network as P.Network].name}` };
      if ((l = hit('global', null))) return { level: l, source: 'global default' };
      const n = this.nativeLevel(c, Date.now(), getAnc());
      return { level: (n === 'none' ? 'digest' : n) as P.NotifyLevel, source: `as in ${NETWORK_META[c.network as P.Network].name}`, native: true };
    })();
    if ('native' in base) return { ...base, explicit: false };
    const mute = this.nativeMute(c.id, parent?.id);
    if (mute && rank(base.level) > rank(mute.level)) {
      return { level: mute.level, source: `muted in ${NETWORK_META[c.network as P.Network].name}`, explicit: false };
    }
    return { ...base, explicit: false };
  }

  private nativeMute(cid: string, parentId?: string): { level: P.NotifyLevel } | null {
    const now = Date.now();
    const read = (sql: string, ...args: string[]) => this.store.raw<Row>(sql, ...args).map((r) => JSON.parse(r.native_mute) as P.NativeMute);
    const conv = (id: string) => read(`SELECT native_mute FROM vantage WHERE native_mute IS NOT NULL AND target_kind = 'conversation' AND target_id = ?`, id);
    const own = conv(cid);
    const says = (m: P.NativeMute) => mutedNow(m, now) || (m.level !== undefined && !(m.until !== undefined && m.until <= now));
    const parent = parentId && parentId !== cid && !own.some(says) ? conv(parentId) : [];
    const spaces = read(
      `SELECT native_mute FROM vantage WHERE native_mute IS NOT NULL AND target_kind = 'space' AND target_id IN (SELECT parent_id FROM space_edge WHERE child_kind = 'conversation' AND child_id IN (?, ?))`,
      cid,
      parentId ?? cid,
    );
    let best: P.NotifyLevel | null = null;
    for (const m of [...own, ...parent, ...spaces]) {
      const lv: P.NotifyLevel | null = mutedNow(m, now) ? 'digest' : m.level === 'mentions' ? 'mentions' : null;
      if (lv && (!best || rank(lv) < rank(best))) best = lv;
    }
    return best ? { level: best } : null;
  }

  /** What the network itself does with a conversation's messages: notify on every one, only on mentions, or not at all. */
  nativeLevel(c: Row, now = Date.now(), preAncestors?: Row[]): 'all' | 'mentions' | 'none' {
    const loud = { none: 0, mentions: 1, all: 2 } as const;
    const at = (kind: 'conversation' | 'space', id: string): 'all' | 'mentions' | 'none' | null => {
      let best: 'all' | 'mentions' | 'none' | null = null;
      for (const r of this.store.raw<Row>(`SELECT native_mute FROM vantage WHERE target_kind = ? AND target_id = ? AND native_mute IS NOT NULL`, kind, id)) {
        const m = JSON.parse(r.native_mute) as P.NativeMute;
        if (m.until !== undefined && m.until <= now) continue;
        const lv = mutedNow(m, now) ? 'none' : m.level;
        if (lv && (!best || loud[lv] > loud[best])) best = lv;
      }
      return best;
    };
    const parent = c.shape === 'thread' && c.parent_id ? (c.parent_id as string) : null;
    const anc = preAncestors ?? this.ancestors(parent ?? c.id);
    const chain: ['conversation' | 'space', string][] = [['conversation', c.id], ...(parent ? [['conversation', parent] as ['conversation', string]] : []), ...anc.map((sp) => ['space', sp.id] as ['space', string])];
    for (const [kind, id] of chain) {
      const lv = at(kind, id);
      if (lv) return lv;
    }
    return NATIVE_DEFAULT[c.shape as P.Shape] ?? 'mentions';
  }

  suppressesEveryone(c: Row): boolean {
    return this.suppresses(c, 'suppressEveryone');
  }

  suppressesRoles(c: Row): boolean {
    return this.suppresses(c, 'suppressRoles');
  }

  private suppresses(c: Row, key: 'suppressEveryone' | 'suppressRoles'): boolean {
    const parent = c.shape === 'thread' && c.parent_id ? (c.parent_id as string) : null;
    const chain: ['conversation' | 'space', string][] = [['conversation', c.id], ...(parent ? [['conversation', parent] as ['conversation', string]] : []), ...this.ancestors(parent ?? c.id).map((sp) => ['space', sp.id] as ['space', string])];
    for (const [kind, id] of chain) {
      let said: boolean | null = null;
      for (const r of this.store.raw<Row>(`SELECT native_mute FROM vantage WHERE target_kind = ? AND target_id = ? AND native_mute IS NOT NULL`, kind, id)) {
        const v = (JSON.parse(r.native_mute) as P.NativeMute)[key];
        if (v === false) said = false;
        else if (v === true && said === null) said = true;
      }
      if (said !== null) return said;
    }
    return false;
  }

  /** Live delivery always chooses fast. A standalone evaluation can still request a complete decision. */
  async decide(
    messageId: string,
    now?: number,
    pass: 'fast' | 'complete' | { refine: AbortSignal; serialize?: <T>(fn: () => Promise<T>) => Promise<T>; onDecided?: (d: Decision) => void } = 'complete',
  ): Promise<Decision | null> {
    let d = this.decideByRules(messageId);
    if (!d) return null;
    let arrival: { owed: number; resolved: number } | undefined;
    if (typeof pass === 'object') {
      // Eligibility was established on arrival. Counting the rest of the burst now could erase first contact.
      if (pass.refine.aborted || !d.facts || d.forced || d.facts.cap || groupInboxOnly(d.facts)) return null;
      const original = this.store.one<{ body: string; novel: number | null; value_json: string | null; resolved: number | null }>(
        `SELECT m.body, t.value_json, json_extract(t.loud_view, '$.parts.owed') AS resolved, json_extract(t.facts, '$.novel') AS novel FROM message m JOIN triage t ON t.message_id = m.id WHERE m.id = ?`, messageId,
      );
      if (!original) return null;
      const j = await this.ask(original.body, pass.refine);
      if (pass.refine.aborted || j === null) return null;
      if (j === undefined) return { ...d, unjudged: true };
      await this.store.callSetup.wait();
      const finish = async (): Promise<Decision | null> => {
        if (pass.refine.aborted || !this.store.one('SELECT 1 FROM message WHERE id = ? AND body = ? AND deleted = 0', messageId, original.body)) return null;
        // Re-read rules after inference. A mute, block or edit during the call must win.
        d = this.decideByRules(messageId);
        if (!d?.facts || d.forced || d.facts.cap || groupInboxOnly(d.facts)) return null;
        d.facts.judge = round(j);
        if (original.novel) d.facts.novel = true;
        // A later turn cannot retroactively make an earlier message addressed.
        const value = storedValue(original.value_json);
        if (value) arrival = { owed: value.owed, resolved: original.resolved ?? value.owed };
        const silently = d.decision !== 'silent' && this.sentSilently(messageId);
        // The model can take seconds. Price against desk presence and accepted sounds as of its answer.
        const evalNow = now ?? Date.now();
        await this.withLoudness(d, messageId, evalNow, silently, false, arrival);
        pass.onDecided?.(d);
        return d;
      };
      return pass.serialize ? pass.serialize(finish) : finish();
    } else {
      if (d.decision !== 'silent') await this.withActivity(d, messageId, now ?? Date.now(), pass === 'fast' ? 0 : this.activityTimeoutMs);
      await this.store.callSetup.wait();
    }
    const silently = d.decision !== 'silent' && this.sentSilently(messageId);
    // The model can take seconds. Price against desk presence and accepted sounds as of its answer.
    const evalNow = now ?? Date.now();
    await this.withLoudness(d, messageId, evalNow, silently, pass === 'fast', arrival);
    return d;
  }

  private sentSilently(messageId: string): boolean {
    const x = this.store.one<Row>('SELECT extra FROM message WHERE id = ?', messageId)?.extra;
    if (!x || !x.includes('"silent"')) return false;
    try {
      return JSON.parse(x).silent === true;
    } catch {
      return false;
    }
  }

  /**
   * True for the first burst in a brand-new small group you have never visited or spoken in: surfaces once so a new
   * group DM is never silently dropped, then stops being novel if ignored.
   */
  private isNovelGroup(conversationId: string, ts: number): boolean {
    if (this.store.one('SELECT 1 FROM visit WHERE conversation_id = ? AND active >= 3 LIMIT 1', conversationId)) return false;
    // Stop after 3 rows instead of counting every triaged message in a 50k-message group.
    const prior =
      this.store.one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM triage t JOIN message m ON m.id = t.message_id WHERE m.conversation_id = ? AND t.decision != 'silent' LIMIT 3)`,
        conversationId,
      )?.n ?? 0;
    if (prior === 0) return true;
    if (prior >= 3) return false;
    const first = this.store.one<{ ts: number }>(`SELECT MIN(ts) AS ts FROM message WHERE conversation_id = ? AND deleted = 0`, conversationId)?.ts;
    return first != null && ts - first <= NOVEL_BURST_MS;
  }

  /**
   * Decide loudness (loudness.ts), asking the local model where eligible, applying @silent and quiet hours.
   * Your rules stay absolute: Always alert is 100, Mute is 0, List only / natively muted caps at Inbox.
   */
  private async withLoudness(d: Decision, messageId: string, now: number, silently: boolean, fast: boolean, arrival?: { owed: number; resolved: number }) {
    if (d.decision === 'silent' || !d.facts) {
      d.loud = { loudness: 0, band: 'unread', live: true, rule: 'Silenced', reasons: [{ text: d.reasons[0] ?? 'Silenced', by: 0 }] };
      return;
    }
    const f = d.facts;
    const mentionsOnly = !d.forced && !f.cap && groupInboxOnly(f);
    if (mentionsOnly) f.cap = true;
    const m = this.store.one<Row>('SELECT rowid AS rid, conversation_id, ts, body, reply_to_id FROM message WHERE id = ?', messageId);
    if (!m) return;
    const log = this.interact();
    const fold = log.fold;
    const lastOwn = fold.lastOwn(m.conversation_id);
    const sinceOwn = lastOwn !== null && lastOwn <= m.ts ? m.ts - lastOwn : null;
    const answerRate = fold.answerRate(m.conversation_id, m.ts);
    const chatter = fold.chatter(m.conversation_id, m.ts);
    const chatterVal = Math.round(chatterScale(chatter.msgsPerDay) * 1000) / 1000;
    if (chatterVal > 0) f.chatter = chatterVal;
    const usageRow =
      (f.shape === 'direct' && f.known && f.author ? this.store.one<Row>('SELECT score, visit_score, score_at FROM place_usage WHERE kind = ? AND id = ?', 'person', f.author) : null) ??
      this.store.one<Row>('SELECT score, visit_score, score_at FROM place_usage WHERE kind = ? AND id = ?', 'conversation', m.conversation_id);
    const read = readAffinityOf(usageRow ? { score: usageRow.score, visitScore: usageRow.visit_score, at: usageRow.score_at } : null, now);
    const part: Participation = participationOf(f.shape, f.members, sinceOwn, answerRate, chatter, read, log.continuation(messageId));
    if (
      f.judge === undefined &&
      f.shape === 'group' &&
      !f.cap &&
      !f.bot &&
      lastOwn === null &&
      Math.max(part.intimacy, f.chatBond ?? 0, f.authorBond ?? 0) >= NOVEL_FLOOR &&
      this.isNovelGroup(m.conversation_id, m.ts)
    ) {
      f.novel = true;
    }
    const marked = this.marked(now);
    const eligible =
      !f.cap &&
      !f.bot &&
      f.shape !== 'self' &&
      !d.forced &&
      (f.shape === 'direct' ||
        !!f.followed ||
        !!f.mention ||
        !!f.group ||
        !!f.reply ||
        !!f.keyword ||
        !!f.novel ||
        part.recent >= 0.25 ||
        (f.shape === 'group' && (part.read ?? 0) >= 0.6) ||
        (f.shape === 'group' && ((part.intimacy >= 0.35 && (part.habit >= 0.1 || (part.read ?? 0) >= 0.5)) || ((f.authorBond ?? 0) >= 0.55 && part.intimacy >= 0.22))) ||
        (f.shape !== 'group' && part.habit >= 0.1) ||
        marked.convs.has(m.conversation_id) ||
        (!!f.author && marked.authors.has(f.author)));
    if (fast) {
      if (eligible && this.judge && m.body?.slice(0, JUDGE_CHARS).trim()) d.pendingJudge = true;
    } else if (eligible && f.judge === undefined) {
      const j = await this.ask(m.body ?? '');
      await this.store.callSetup.wait();
      if (j === undefined) d.unjudged = true;
      else if (j !== null) f.judge = round(j);
    }
    const alert = f.judge !== undefined ? judgedAlert(f.judge, alertBar(f)) : undefined;
    const content = this.content?.(messageId);
    if (content && Object.keys(content).length && d.features) d.features.x = { ...d.features.x, ...content };

    const prefs = this.loud?.prefs() ?? DEFAULT_ATTENTION_PREFS;
    const model = this.loud?.model ?? emptyAttnModel();
    const mo = this.momentOf?.(now) ?? { desk: false, sinceSound: null };
    const moment = { desk: prefs.computerFirst && mo.desk, hour: new Date(now).getHours(), sinceSound: mo.sinceSound };
    const ws = words(m.body ?? '');
    const loudInput = {
      facts: f,
      words: ws,
      ...(alert !== undefined ? { alert } : {}),
      part,
      owed: arrival?.owed ?? this.messageOwed(f, m.reply_to_id, m.ts, m.rid, now),
      resolvedOwed: arrival?.resolved,
      moment,
      ...(d.forced ? { rule: 'always' as const } : f.cap ? { rule: 'list' as const } : {}),
    };
    const out = loudness(loudInput, model, prefs.readily, this.namer);

    let wasSilenced = false;
    if (silently && out.band === 'sound') {
      out.band = 'show';
      out.loudness = 79;
      out.reasons.unshift({ text: 'Sent silently: it never alerts', by: 0 });
      wasSilenced = true;
    }
    if (!d.forced && !silently && moment.desk && out.band === 'show' && loudness({ ...loudInput, moment: { ...moment, desk: false } }, model, prefs.readily).band === 'sound') {
      d.deskToast = true;
    }

    // Physical value-of-attention engine (value.ts): decides live when valueLive is on, else shadows loudness.ts.
    const dNow = new Date(now);
    const inChat = this.activity?.usingChat?.(now) ?? false;
    const priors = this.priorsOf?.() ?? null;
    const pReplyEst = Math.max(0, Math.min(1, loudInput.owed ?? out.parts.owed));
    const tEst = this.estimateTimeOf?.(m.conversation_id, f.shape, f.author ?? null, pReplyEst, now) ?? {
      readMin: f.shape === 'direct' ? 0.35 : 0.3,
      replyMin: f.shape === 'direct' ? 1.8 : 1.5,
    };
    let recentSpeakers: string[] | undefined;
    if (f.shape !== 'direct' && !f.mention && !f.reply && priors) {
      const sp = this.store.raw<Row>(
        `SELECT DISTINCT COALESCE(i.person_id, m.author_id) AS k
         FROM message m LEFT JOIN identity i ON i.id = m.author_id
         WHERE m.conversation_id = ? AND m.ts >= ? AND m.ts < ? AND m.author_id IS NOT NULL
         LIMIT 10`,
        m.conversation_id,
        m.ts - 10 * 60_000,
        m.ts,
      );
      if (sp.length) recentSpeakers = sp.map((r) => r.k as string);
    }
    const readilyAdj = prefs.readily === 'less' ? 0.45 : prefs.readily === 'more' ? -0.45 : 0;
    const hp = this.hindsight?.priceParams;
    const post = this.hindsight?.posteriorFor(m.conversation_id, f.author ?? null, now);
    let combinedExplicitLog: number;
    if (this.hindsight) {
      // Hindsight already folds `attn_answer` and passive behavior for this chat/author; only layer residual
      // topic (`w:*`) and ambient group quieting (`conv:*&!you`) deltas from `attn_model.want` to avoid double-counting.
      const residual = Math.max(-1.0, Math.min(0.6, residualWantDelta(f, ws, part, model) * 0.45));
      combinedExplicitLog = (post && post.n > 0 ? post.mean : 0) + residual;
    } else {
      const baseWant = Math.max(0.001, Math.min(0.999, wantPrior(f, part)));
      const wantZ0 = Math.log(baseWant / (1 - baseWant)) + 1.2 * part.recent + 1.0 * part.habit;
      const outWant = Math.max(0.001, Math.min(0.999, out.parts.want));
      const wantZ = Math.log(outWant / (1 - outWant));
      combinedExplicitLog = Math.max(-1.0, Math.min(0.8, (wantZ - wantZ0) * 0.45));
    }
    const gapWindow = 7 * 86_400_000;
    const vantageAccs = this.store.vantageAccounts('conversation', m.conversation_id);
    const recentGaps = readEffectiveGaps(this.store.db, vantageAccs, now - gapWindow, now, { includeOngoingAt: now });
    const observationGapFrac = recentGaps.length ? 1 - observedFraction(recentGaps, now - gapWindow, now) : 0;
    const valInput = {
      facts: f,
      part,
      wait: out.parts.wait,
      readMin: tEst.readMin,
      replyMin: tEst.replyMin,
      pReply: pReplyEst,
      priceCtx: {
        desk: moment.desk,
        inChat,
        silentDelaysMin: this.silentDelays(now, inChat),
        hour: dNow.getHours() + dNow.getMinutes() / 60,
        weekend: dNow.getDay() === 0 || dNow.getDay() === 6,
        sinceSoundMs: moment.sinceSound,
        quietHours: !!out.parts.quiet,
      },
      priceParams: {
        switchLog: (hp?.switchLog ?? 0) + readilyAdj,
        deskSwitchLog: hp?.deskSwitchLog ?? 0,
      },
      priors,
      authorKey: f.author ?? null,
      recentSpeakers,
      ...(this.hindsight ? { neighborLogMult: this.hindsight.neighborLogMult } : {}),
      ...(Math.abs(combinedExplicitLog) >= 1e-4 ? { explicitLogMult: combinedExplicitLog } : {}),
      ...(observationGapFrac >= 0.05 ? { observationGapFrac } : {}),
      ...(d.forced ? { rule: 'always' as const } : f.cap ? { rule: 'list' as const } : {}),
      silently,
    };
    const value = d.value = computeMessageValue(valInput);
    const interrupt = (desk: boolean) => decideInterrupt(value, valInput.priceCtx.silentDelaysMin, { ...valInput.priceCtx, desk }, valInput);
    const shadowVal = interrupt(moment.desk);

    const useVal = this.valueLive;
    if (useVal && silently && (d.forced || (shadowVal.band === 'show' && shadowVal.spoilageSoundMin > shadowVal.interruptCostMin && !valInput.priceCtx.quietHours))) {
      wasSilenced = true;
    }
    const finalBand = useVal ? shadowVal.band : out.band;
    const finalLoudness = useVal ? (d.forced ? (silently ? 79 : 100) : valueLoudness(shadowVal)) : out.loudness;
    const ruleLabel = d.forced ? 'Always alert' : mentionsOnly ? 'Mentions only' : f.cap ? 'List only' : undefined;
    const finalReasons = useVal ? valueReasons(shadowVal, { rule: ruleLabel, silently: wasSilenced, part }) : out.reasons.slice(0, 10);

    if (useVal) {
      delete d.deskToast;
      if (
        !d.forced &&
        !silently &&
        moment.desk &&
        shadowVal.band === 'show' &&
        interrupt(false).band === 'sound'
      ) {
        d.deskToast = true;
      }
    }

    d.loud = {
      loudness: finalLoudness,
      band: finalBand,
      live: true,
      parts: out.parts,
      reasons: finalReasons,
      part,
      moment: momentKeys(moment),
      shadowVal,
      legacyBand: out.band,
      ...(ruleLabel ? { rule: ruleLabel } : {}),
    };
    d.decision = BAND_DECISION[finalBand];
    d.score = Math.round(finalLoudness) / 100;
    d.probs = { alert: round(alert ?? UNJUDGED), important: round(out.parts.want) };
    d.decidedBy = d.forced ? 'rules' : 'model';
    if (!d.forced) {
      if (d.unjudged) d.reasons.push('The local model did not answer: checking again');
      if (d.keyword && !f.cap) d.reasons.unshift(`Says “${d.keyword}”, one of your keywords`);
      else if (d.keyword && f.cap) d.reasons.push(`Says “${d.keyword}”, one of your keywords: kept in the inbox here`);
      const loudLines = finalReasons
        .filter((r) => (r.by !== 0 || r === finalReasons[0]) && !r.text.startsWith('Sent silently:'))
        .slice(0, 3)
        .map((r) => (r.by ? `${r.text} (${r.by > 0 ? '+' : ''}${r.by})` : r.text));
      d.reasons.unshift(...loudLines);
    }
    if (wasSilenced) d.reasons.unshift('Sent silently: it never alerts');
  }

  private messageOwed(f: Facts, replyTo: string | null, ts: number, rid: number, now: number): number | null {
    if (!this.owedOf) return null;
    const open = this.owedOf(f.conversation, now);
    if (f.shape === 'direct') return open?.chance ?? null;
    // A whole batch may already be folded, even lines sharing this timestamp.
    const started = (turn: OpenReply) => ts > turn.openTs || (ts === turn.openTs && turn.openRid != null && rid >= turn.openRid);
    if (open && started(open) && f.author && f.author === open.openAuthor) return open.chance;
    if (open?.messageId && started(open) && replyTo && this.store.one(
      `WITH RECURSIVE replies(id) AS (
         SELECT ? UNION SELECT m.reply_to_id FROM message m JOIN replies r ON m.id = r.id
         WHERE m.reply_to_id IS NOT NULL AND m.conversation_id = ? LIMIT 32
       ) SELECT 1 FROM replies WHERE id = ?`, replyTo, f.conversation, open.messageId,
    )) return open.chance;
    if (f.shape === 'thread') {
      const parent = this.store.one<{ parent_id: string }>('SELECT parent_id FROM conversation WHERE id = ?', f.conversation)?.parent_id;
      const root = parent && this.owedOf(parent, now);
      if (root && root.messageId && started(root) && (root.messageId === replyTo ||
          this.store.one('SELECT 1 FROM message WHERE id = ? AND thread_id = ?', root.messageId, f.conversation))) return root.chance;
    }
    // Keep this message's own prior, including a direct question from a different sender.
    return null;
  }

  /** Timeout and shutdown both release the worker, even if a judge ignores its signal. */
  private async ask(body: string, stop?: AbortSignal): Promise<number | null | undefined> {
    const text = body.slice(0, JUDGE_CHARS).trim();
    if (!this.judge || !text) return null;
    const ac = new AbortController();
    const cancelled = Promise.withResolvers<undefined>();
    const abort = () => {
      cancelled.resolve(undefined);
      ac.abort();
    };
    const timer = setTimeout(abort, this.judgeTimeoutMs);
    stop?.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([this.judge(text, ac.signal), cancelled.promise]);
    } catch {
      return undefined;
    } finally {
      stop?.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  }

  /** Where the rules put a stored message, with its facts, before loudness: for replays and tests. */
  rulesFor(messageId: string): Decision | null {
    return this.decideByRules(messageId);
  }

  /** The facts for a stored message, for a mark on one decided before facts were kept. */
  factsFor(messageId: string, base: Level): Facts | null {
    const s = this.store;
    const m = s.one<Row>('SELECT * FROM message WHERE id = ?', messageId);
    if (!m) return null;
    const c = s.one<Row>('SELECT * FROM conversation WHERE id = ?', m.conversation_id);
    if (!c) return null;
    const author = m.author_id ? s.one<Row>('SELECT * FROM identity WHERE id = ?', m.author_id) : null;
    return { ...this.facts(m, c, author), base };
  }

  /** Everything a decision is made from, as flags. Read from the message's text: a question, urgency. */
  private facts(m: Row, c: Row, author: Row | null): Omit<Facts, 'base'> {
    const s = this.store;
    const repliedTo = m.reply_to_id ? s.one<Row>('SELECT author_id FROM message WHERE id = ?', m.reply_to_id) : null;
    const parent = c.shape === 'thread' && c.parent_id ? c.parent_id : null;
    const recentSelf = s.one<Row>(
      `SELECT 1 FROM message WHERE conversation_id = ? AND ts > ? AND ts < ? AND author_id IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL) LIMIT 1`,
      c.id,
      m.ts - 30 * 60_000,
      m.ts,
    );
    const members = c.shape === 'group' ? (s.one<Row>('SELECT COUNT(*) AS n FROM participant WHERE conversation_id = ?', c.id)?.n ?? 0) : 0;
    const authorKey: string | null = author?.person_id ?? author?.id ?? null;
    const bonds = this.bonds?.() ?? null;
    const authorBond = bonds && authorKey && !author?.is_bot ? Math.round(bondScale(bondAt(bonds.get(authorKey), m.ts)) * 1000) / 1000 : undefined;
    let chatBond: number | undefined;
    if (bonds && c.shape === 'group') {
      const peers = s
        .raw<{ k: string }>(
          `SELECT COALESCE(i.person_id, pa.identity_id) AS k FROM participant pa JOIN identity i ON i.id = pa.identity_id
           LEFT JOIN person p ON p.id = i.person_id
           WHERE pa.conversation_id = ? AND i.is_bot = 0 AND (p.is_self IS NULL OR p.is_self = 0)
             AND pa.identity_id NOT IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)`,
          c.id,
        )
        .map((r) => r.k);
      chatBond = groupBondAt(peers, bonds, m.ts);
    }
    return {
      network: c.network,
      shape: c.shape,
      conversation: c.id,
      spaces: this.ancestors(parent ?? c.id).map((x) => x.id as string),
      author: authorKey,
      bot: !!author?.is_bot,
      mention: !!m.mentions_self && !m.mentions_all && !m.mentions_group,
      everyone: !!m.mentions_self && !!m.mentions_all,
      ...(m.mentions_self && !m.mentions_all && m.mentions_group ? { group: true } : {}),
      reply: !!repliedTo && s.isSelf(repliedTo.author_id),
      question: /\?\s*$|\?\s/.test(m.body),
      urgent: URGENT.test(m.body),
      active: !!recentSelf,
      media: m.kind === 'media' || m.kind === 'sticker',
      link: /https?:\/\//.test(m.body),
      long: m.body.length > 280,
      known: !!author?.person_id,
      ...(members > 0 ? { members } : {}),
      ...(authorBond !== undefined ? { authorBond } : {}),
      ...(chatBond !== undefined ? { chatBond } : {}),
      ...(c.variant === 'follow' ? { followed: true } : {}),
    };
  }

  /** Triage's own sense of how addressed to you a message is, 0 to 1, and why. */
  private addressed(f: Omit<Facts, 'base'>, c: Row): { score: number; why: string[] } {
    let score = 0.15;
    const why: string[] = [];
    if (f.mention) (score += 0.5), why.push('mentions you');
    else if (f.group) (score += 0.35), why.push('mentions a group you are in');
    else if (f.everyone) (score += 0.2), why.push('pings @everyone');
    if (f.reply) (score += 0.4), why.push('replies to you');
    const addressed = f.mention || f.reply || c.shape === 'direct';
    if (f.question && (addressed || c.shape === 'group')) (score += 0.15), why.push('asks a question');
    if (f.urgent) (score += 0.3), why.push('sounds time-sensitive');
    if (f.members && f.members <= 6) (score += 0.1), why.push(`small group (${f.members})`);
    if (f.active) (score += 0.25), why.push("you're active here");
    if (c.variant === 'announcement') (score -= 0.1), why.push('announcement channel');
    return { score: Math.round(Math.max(0, Math.min(1, score)) * 100) / 100, why };
  }

  private async withActivity(d: Decision, messageId: string, now: number, timeout: number | null) {
    const a = this.activity;
    if (!a?.featuresInTriage || !a.enabled) return;
    const cid = this.store.one<Row>('SELECT conversation_id FROM message WHERE id = ?', messageId)?.conversation_id;
    const f = cid ? await a.featuresInBudget(cid, now, timeout) : null;
    if (!f) return;
    await this.store.callSetup.wait();
    const m = this.store.one<Row>('SELECT m.ts, COALESCE(i.person_id, m.author_id) AS author FROM message m LEFT JOIN identity i ON i.id = m.author_id WHERE m.id = ?', messageId);
    this.interactions ??= new InteractionLog(this.store.db);
    d.features = m ? { ...f, x: this.interactions.features(cid!, m.author, m.ts) } : f;
    const said = describeActivity(f.person ?? f.conversation);
    if (said) d.reasons.push(said);
  }

  /** Rebuild a queued preview without making a second triage decision. */
  notificationText(c: Row, m: Row, authorName: string) {
    const s = this.store;
    const where = this.placeName(c);
    const feedType: P.FeedItemType | null = c.variant === 'feed' ? (feedItemOf(m.extra ? JSON.parse(m.extra) : null)?.type ?? 'other') : null;
    const title = c.shape === 'direct' || feedType ? `${where} · ${NETWORK_META[c.network as P.Network].name}` : where;
    const body = `${c.shape === 'direct' ? '' : authorName + (feedType && feedType !== 'other' ? ` (${FEED_REASON[feedType]})` : '') + ': '}${previewText(namedTokens(s, c.network, m.body), m.kind) || (m.extra?.includes('"shared"') ? sharedLine(JSON.parse(m.extra)) : null) || (m.kind === 'media' ? 'Sent an attachment' : '')}`;
    return { title, body, feedType };
  }

  private decideByRules(messageId: string): Decision | null {
    const s = this.store;
    const m = s.one<Row>('SELECT * FROM message WHERE id = ?', messageId);
    if (!m || s.isSelf(m.author_id)) return null;
    const c = s.one<Row>('SELECT * FROM conversation WHERE id = ?', m.conversation_id)!;
    const author = m.author_id ? s.one<Row>('SELECT * FROM identity WHERE id = ?', m.author_id) : null;
    const person = author?.person_id ? s.one<Row>('SELECT * FROM person WHERE id = ?', author.person_id) : null;
    if (person?.is_self) return null;
    const authorName = person?.name ?? author?.display_name ?? author?.handle ?? 'Someone';
    const reasons: string[] = [];

    const eff = this.effectiveLevel(c.id);
    const { title, body, feedType } = this.notificationText(c, m, authorName);

    if (eff.level === 'none') {
      reasons.push(`Silenced: ${eff.source}`);
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }
    if (requestHeld(s.db, c.id)) {
      reasons.push('A message request: it waits under Requests until you accept it');
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }
    if (author && blockedByYou(s.db, author.id)) {
      reasons.push('From someone you blocked');
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }
    const shut = quietAuthor(s.db, m.author_id);
    if (shut) {
      reasons.push(`${shut} on ${NETWORK_META[c.network as P.Network].name}`);
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }
    if (feedType && QUIET_FEED.has(feedType)) {
      reasons.push(`${NETWORK_META[c.network as P.Network].name} notifications: ${feedType === 'other' ? FEED_REASON.other : `${authorName} ${FEED_REASON[feedType]}`}. Likes, reposts and follows wait in the feed and never notify`);
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }
    // Live incoming-call offers already trigger a dedicated ring notification (callstate.ts), so do not also send a
    // lingering chat-message alert for the call-log line. Missed calls still go through normal triage.
    // Discord's "Call going on" line can arrive before the ring itself.
    if (
      m.kind === 'call' &&
      (/incoming\s+((voice|video)\s+)?call\b/i.test(m.body) ||
        (c.network === 'discord' && /^(?:📞 )?(?:video )?call going on\b| started a call\.$/i.test(m.body)))
    ) {
      reasons.push('A live call: handled by the ring notification');
      return { decision: 'silent', score: null, reasons, decidedBy: 'rules', title, body };
    }

    const f = this.facts(m, c, author);
    const how = this.addressed(f, c);
    const native = this.nativeLevel(c);
    const net = NETWORK_META[c.network as P.Network].name;
    const about = f.mention || f.reply || (!!f.group && !this.suppressesRoles(c)) || (!!f.everyone && !this.suppressesEveryone(c));
    const mentionsOnly = eff.level === 'mentions' && !eff.native;
    const notify = feedType ? true : mentionsOnly ? about : native === 'all' || (native === 'mentions' && about);
    const cap = eff.level === 'digest' || !!feedType;
    const plain = m.body.replace(/<[@#][^>]+>/g, ' ');
    const typed = !author?.is_bot && !MACHINE_WRITTEN.has(c.network) && !feedType;
    const keyword = typed
      ? s
          .rules()
          .filter((r) => r.scope === 'keyword' && r.target && r.level === 'all')
          .find((r) => new RegExp(`\\b${r.target!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(plain))
      : undefined;
    const personRule = person && !feedType ? s.rules().find((r) => r.scope === 'person' && r.target === person.id) : null;
    const always = eff.level === 'all' && !eff.native && !feedType;
    const forced = !feedType && (personRule?.level === 'all' || always);
    const facts: Facts = {
      ...f,
      ...(feedType === 'mention' ? { mention: true } : feedType === 'reply' || feedType === 'quote' ? { reply: true } : {}),
      base: forced ? 'push' : 'drop',
      score: how.score,
      explicit: eff.explicit,
      native,
      notify,
      ...(cap ? { cap } : {}),
      ...(keyword ? { keyword: true } : {}),
    };
    const done = (decision: Level, extra: Partial<Decision> = {}): Decision => ({ decision, score: null, reasons, decidedBy: 'rules', title, body, facts, ...extra });

    if (personRule?.level === 'all') {
      reasons.push(`From ${authorName}, who is set to always alert`);
      return done('push', { alwaysNotify: true, forced: true });
    }
    const reminder = !feedType && !cap ? reminderOf(m.extra) : null;
    if (reminder) {
      reasons.push(reminder.late ? `A reminder from ${net}, sent late` : `A reminder from ${net}`);
      return done('push', { forced: true });
    }
    if (always) {
      reasons.push(`Always alert: ${eff.source}`);
      return done('push', { forced: true });
    }
    if (author?.is_bot) reasons.push('From a bot');
    if (feedType) reasons.push(`${NETWORK_META[c.network as P.Network].name} notifications: ${FEED_REASON[feedType]}, kept in the inbox`);
    else if (cap) reasons.push(eff.native ? `Muted in ${net}: kept in the inbox` : `List only: ${eff.source}`);
    else if (notify) reasons.push(mentionsOnly || native !== 'all' ? (f.mention ? 'Mentions you' : f.reply ? 'Replies to your message' : f.group ? 'Mentions a group you are in' : 'Pings @everyone') : `${net} notifies every message here`);
    else {
      reasons.push(mentionsOnly ? `Mentions only: ${eff.source}` : native === 'none' ? `Muted in ${net}` : `${net} notifies only mentions here`);
      if (how.why.length) reasons.push(`About you: ${how.why.join(', ')}`);
    }
    return done('drop', keyword ? { keyword: keyword.target! } : {});
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;

function rank(l: P.NotifyLevel): number {
  return { none: 0, digest: 1, mentions: 2, smart: 3, all: 4 }[l];
}
