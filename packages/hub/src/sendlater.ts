/**
 * Send later, repeating, and conditional/auto sends (docs/sending.md): a message you wrote now, sent by the hub at a
 * time, on a repeating calendar/interval schedule, or automatically when a condition or trigger fires (someone comes
 * online, messages in the chat, or the chat goes quiet), on any network, through the ordinary send path with all of
 * its refusals.
 *
 * It waits in `send_later` with its files (uploads the sweep leaves alone while it is active). Every send goes out
 * under a deterministic per-occurrence `clientId` (`id` for one-shot, `id@n` for repeating, `#k` for split file
 * batches), so a retry never sends the same occurrence twice. Repeating sends keep their uploads until finished or
 * cancelled and never burst-fire missed slots after downtime. Auto-replies ignore your own messages and bots, never
 * fire on historical backfill, and enforce a cooldown. Any rule can set `confirm: true` to hold and notify you when
 * ready instead of sending automatically.
 *
 * A network's own scheduled messages (Discord's, capability 'nativeScheduled') are read beside these when the list is
 * opened, as `where: 'network'`, and can be cancelled; they are the network's to send, not the hub's.
 */
import type * as P from '@dither-chat/protocol';
import {
  ATTACHMENT_LIMITS,
  fileBatches,
  NETWORK_META,
  PRESENCE_NETWORKS,
  SEND_LATER_COOLDOWN_DEFAULT_MS,
  SEND_LATER_LATE_MS,
  SEND_LATER_MAX,
  sendLaterProblem,
  splitsFiles,
} from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { defaultOnMiss, durationWords, inTimeWindow, nextOccurrence, safeRegex, validateScheduleSpec } from '@dither-chat/protocol/schedule';
import { type Clock, realClock } from './clock.ts';
import { jobFailed } from './errors.ts';
import { isFreshLive } from './latenews.ts';
import type { Store } from './store.ts';
import type { TableRow } from './store/rows.generated.ts';
import { scanRows } from './store/shared.ts';

type Row = Record<string, any>;
type RuleMessage = Pick<P.MessageView, 'authorId' | 'body'> & { personId: string | null; isBot: number | null };

/** How often waiting messages are looked at. */
const TICK_MS = 10_000;
const UNSURE = 'It may have been sent. Check the chat, then cancel this schedule and create a new one if needed.';
const RESUME = 'Use Send now to finish without resending completed batches.';
/** How long a sent one-shot stays on the list. */
const SENT_KEEP_MS = 10 * 60_000;
/** How long a finished/auto-stopped repeating or conditional send stays on the list (so you can see why it stopped). */
const DONE_KEEP_MS = 24 * 3_600_000;
/** The longest a message may be. Matches what a send takes in practice; the network still has its own limit. */
const BODY_MAX = 20_000;
const PRESENCE_SET = new Set<string>(PRESENCE_NETWORKS);

/** What the hub's send takes (server.ts SendBody), as Send later fills it. */
export interface LaterSend {
  body: string;
  accountId: string;
  replyTo?: string;
  attachments?: string[];
  clientId: string;
  silent?: boolean;
  mentionReplied?: boolean;
  /** Send the link as text, even if the account allows previews. */
  noPreview?: boolean;
  /** Keep upload files on disk after this send (repeating sends that have more runs ahead). */
  keepUploads?: boolean;
}

interface SendLaterDeps {
  /** The hub's own send (server.ts sendNow): its answer as the app would get it. */
  send: (conversationId: string, b: LaterSend) => Promise<Response>;
  online: (accountId: string) => boolean;
  /** Upload ids to file names, or null when any is gone or not all there (uploads.ts). */
  files: (ids: string[]) => string[] | null;
  dropFiles: (ids: string[]) => void;
  /** Checks declared attachment sizes against the destination's limit before scheduling. */
  checkAttachments?: (conversationId: string, accountId: string, ids: string[]) => { error: string; status: number } | null;
  /** To open pages. */
  broadcast: (events: P.ClientEvent[]) => void;
  /** A confirm-before-sending rule became ready and moved to 'held': notify devices. */
  onReady?: (v: P.ScheduledSendView, triggerMessageId?: string) => void;
  clock?: Clock;
}

/** Where it goes and what it says, once the app's route is resolved (server.ts). */
interface LaterInput {
  conversationId: string;
  accountId: string;
  body: string;
  replyTo?: string | null;
  attachments?: string[];
  silent?: boolean;
  mentionReplied?: boolean;
  /** Send the link as text, even if the account allows previews. */
  noPreview?: boolean;
  dueAt?: number;
  trigger?: P.ScheduledTrigger;
  repeat?: P.ScheduledRepeat | null;
  conditions?: P.ScheduledCondition[];
  stopOn?: P.ScheduledStop[];
  onMiss?: P.ConditionMiss;
  confirm?: boolean;
  expiresAt?: number | null;
}

const refuse = (message: string, status = 400) => Object.assign(new Error(message), { status });

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const triggerOf = (r: Row): P.ScheduledTrigger => parseJson<P.ScheduledTrigger>(r.trigger_json) ?? { kind: 'time' };
const repeatOf = (r: Row): P.ScheduledRepeat | null => parseJson<P.ScheduledRepeat>(r.repeat_json);
const conditionsOf = (r: Row): P.ScheduledCondition[] => parseJson<P.ScheduledCondition[]>(r.conditions_json) ?? [];
const stopOnOf = (r: Row): P.ScheduledStop[] => parseJson<P.ScheduledStop[]>(r.stop_on_json) ?? [];
const armedOf = (r: Row): number => (typeof r.armed_at === 'number' ? r.armed_at : r.created_at);
const normEmoji = (s: string) => s.replace(/\ufe0f/g, '').trim();

export class SendLater {
  private clock: Clock;
  private timer: Timer | null = null;
  private stopped = false;
  private readonly draining = new Map<string, { ids: Set<string>; done: Promise<void> }>();

  constructor(
    private store: Store,
    private d: SendLaterDeps,
  ) {
    this.clock = d.clock ?? realClock;
    // Arrivals committed before a restart can still stop a rule. Ask before sending a delayed reply.
    store.db.query('UPDATE send_later_arrival SET recovered = 1').run();
    store.onLiveMessage = (id, conversationId, ts, recovered) => {
      const now = this.clock.now();
      if (!isFreshLive(ts, now)) return;
      store.db
        .query(`INSERT INTO send_later_arrival (message_id, schedule_id, received_at, recovered)
                SELECT ?, id, ?, ? FROM send_later WHERE state = 'waiting' AND conversation_id = ?
                  AND COALESCE(armed_at, created_at) < ?
                  AND (trigger_json IS NOT NULL OR conditions_json IS NOT NULL OR stop_on_json IS NOT NULL)`)
        .run(id, now, recovered ? 1 : 0, conversationId, ts);
    };
    // Cut off mid-send by a restart: whether it went out is unknown, so it is not sent again by itself.
    store.db.transaction(() => {
      // A previous hub version could be interrupted without leaving a batch record.
      store.db.query(`INSERT OR IGNORE INTO send_later_progress (schedule_id, batch_size, in_flight)
                      SELECT id, 0, 1 FROM send_later WHERE state = 'sending'`).run();
      store.db.query(`UPDATE send_later SET state = 'failed', note = CASE WHEN EXISTS (
                        SELECT 1 FROM send_later_progress p WHERE p.schedule_id = send_later.id AND p.in_flight = 1
                      ) THEN ? ELSE ? END WHERE state = 'sending'`)
        .run(`The hub restarted while sending it. ${UNSURE}`, `The hub restarted between batches. ${RESUME}`);
    })();
  }

  start() {
    this.stopped = false;
    this.timer ??= setInterval(() => void this.tick().catch((e) => jobFailed('sendlater: tick', e)), TICK_MS);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Upload ids still waiting to go (including paused, held, failed, and active repeats): the upload sweep keeps them. */
  heldUploads(): Set<string> {
    const out = new Set<string>();
    for (const r of this.store.db.query(`SELECT attachments FROM send_later WHERE state NOT IN ('sent', 'done')`).all() as Row[]) {
      for (const id of JSON.parse(r.attachments) as string[]) out.add(id);
    }
    return out;
  }

  /** The hub's list: everything active, plus what was sent or finished lately. */
  list(): P.ScheduledSendView[] {
    const now = this.clock.now();
    this.store.db.query(`DELETE FROM send_later WHERE state = 'sent' AND done_at < ?`).run(now - SENT_KEEP_MS);
    this.store.db.query(`DELETE FROM send_later WHERE state = 'done' AND done_at < ?`).run(now - DONE_KEEP_MS);
    return (this.store.db.query('SELECT * FROM send_later ORDER BY due_at, created_at').all() as Row[]).map(view);
  }

  get(id: string): P.ScheduledSendView | null {
    const r = this.row(id);
    return r ? view(r) : null;
  }

  create(x: LaterInput): P.ScheduledSendView {
    const now = this.clock.now();
    const trigger: P.ScheduledTrigger = x.trigger ?? { kind: 'time' };
    const repeat = x.repeat ?? null;
    const conditions = Array.isArray(x.conditions) ? x.conditions : [];
    const stopOn = Array.isArray(x.stopOn) ? x.stopOn : [];
    const expiresAt = x.expiresAt ?? null;
    const why = validateScheduleSpec({ trigger, repeat, conditions, stopOn, onMiss: x.onMiss, dueAt: x.dueAt, expiresAt }, now);
    if (why) throw refuse(why);

    const body = typeof x.body === 'string' ? x.body : '';
    const ids = Array.isArray(x.attachments) ? x.attachments.filter((a) => typeof a === 'string') : [];
    if (!body.trim() && !ids.length) throw refuse('empty message');
    if (body.length > BODY_MAX) throw refuse('That is too long to send');
    const waiting = (this.store.db.query(`SELECT COUNT(*) AS n FROM send_later WHERE state NOT IN ('sent', 'done')`).get() as Row).n as number;
    if (waiting >= SEND_LATER_MAX) throw refuse(`At most ${SEND_LATER_MAX} messages can wait to be sent`, 409);

    this.checkPresenceSupport(x.conversationId, trigger, conditions, stopOn);

    const names = ids.length ? this.d.files(ids) : [];
    if (!names) throw refuse('that upload has expired, attach the file again', 410);
    if (ids.length && this.d.checkAttachments) {
      const problem = this.d.checkAttachments(x.conversationId, x.accountId, ids);
      if (problem) throw refuse(problem.error, problem.status);
    }

    let dueAt: number;
    if (trigger.kind === 'time') {
      dueAt = x.dueAt ?? nextOccurrence(repeat!, now)!;
    } else {
      dueAt = x.dueAt ?? now;
    }

    const id = `sch_${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url')}`;
    this.store.db
      .query(
        `INSERT INTO send_later (
           id, conversation_id, account_id, body, reply_to, attachments, files, silent, no_preview, mention,
           due_at, state, note, created_at, trigger_json, repeat_json, conditions_json, stop_on_json, on_miss,
           confirm, expires_at, armed_at, sent_count, last_sent_at, trigger_msg_id
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`,
      )
      .run(
        id,
        x.conversationId,
        x.accountId,
        body,
        x.replyTo ?? null,
        JSON.stringify(ids),
        JSON.stringify(names),
        x.silent ? 1 : 0,
        x.noPreview ? 1 : 0,
        typeof x.mentionReplied === 'boolean' ? (x.mentionReplied ? 1 : 0) : null,
        dueAt,
        now,
        trigger.kind === 'time' ? null : JSON.stringify(trigger),
        repeat ? JSON.stringify(repeat) : null,
        conditions.length ? JSON.stringify(conditions) : null,
        stopOn.length ? JSON.stringify(stopOn) : null,
        x.onMiss ?? null,
        x.confirm ? 1 : 0,
        expiresAt,
        now,
      );
    this.changed();
    return this.get(id)!;
  }

  /** Edit text, schedule, trigger, repeat, conditions, or pause/resume. */
  edit(id: string, patch: P.ScheduleEditBody & { body?: unknown; dueAt?: unknown }): P.ScheduledSendView {
    const r = this.row(id);
    if (!r) throw refuse('no such message', 404);
    if (r.state === 'sent' || r.state === 'done') throw refuse('That was finished already', 409);
    if (r.state === 'sending') throw refuse('It is being sent now', 409);
    const progress = this.progress(id);
    if (progress?.in_flight) throw refuse(UNSURE, 409);
    if (progress?.next_batch) throw refuse('Already sent part of this message. Use Send now to finish it, or cancel.', 409);
    const now = this.clock.now();

    const body = patch.body === undefined ? r.body : String(patch.body);
    if (!body.trim() && JSON.parse(r.attachments).length === 0) throw refuse('empty message');
    if (body.length > BODY_MAX) throw refuse('That is too long to send');

    const trigger: P.ScheduledTrigger = patch.trigger !== undefined ? patch.trigger : triggerOf(r);
    const repeat: P.ScheduledRepeat | null = patch.repeat !== undefined ? patch.repeat : repeatOf(r);
    const conditions: P.ScheduledCondition[] = patch.conditions !== undefined ? patch.conditions : conditionsOf(r);
    const stopOn: P.ScheduledStop[] = patch.stopOn !== undefined ? patch.stopOn : stopOnOf(r);
    const onMiss: P.ConditionMiss | null = patch.onMiss !== undefined ? patch.onMiss : (r.on_miss ?? null);
    const confirm: boolean = patch.confirm !== undefined ? !!patch.confirm : r.confirm === 1;
    const expiresAt: number | null = patch.expiresAt !== undefined ? patch.expiresAt : (r.expires_at ?? null);

    // Pause-only toggle: no need to re-validate a dueAt that may already be imminent.
    const onlyPause =
      patch.paused === true &&
      patch.body === undefined &&
      patch.dueAt === undefined &&
      patch.trigger === undefined &&
      patch.repeat === undefined &&
      patch.conditions === undefined &&
      patch.stopOn === undefined &&
      patch.onMiss === undefined &&
      patch.confirm === undefined &&
      patch.expiresAt === undefined;
    if (onlyPause) {
      this.store.db.query(`UPDATE send_later SET state = 'paused', note = 'Paused', trigger_msg_id = NULL WHERE id = ?`).run(id);
      this.changed();
      return this.get(id)!;
    }

    let due = r.due_at as number;
    if (patch.dueAt !== undefined) {
      if (trigger.kind === 'time') {
        const why = sendLaterProblem(patch.dueAt, now);
        if (why) throw refuse(why);
      } else if (typeof patch.dueAt !== 'number' || !Number.isFinite(patch.dueAt)) {
        throw refuse('Pick a valid start time');
      }
      due = patch.dueAt as number;
    } else if (trigger.kind === 'time') {
      if (repeat && repeat.unit !== 'each') {
        if (due < now + 60_000 || patch.repeat !== undefined) {
          const next = nextOccurrence(repeat, now, due);
          if (next === null) throw refuse('No upcoming time fits that repeat schedule', 409);
          due = next;
        }
      } else if (due < now + 60_000) {
        // Its time passed (held, failed, paused): a new text alone does not send it at once; pick a time or Send now.
        throw refuse('Its time has passed: pick a new time, or send it now', 409);
      }
    }

    const why = validateScheduleSpec(
      { trigger, repeat, conditions, stopOn, onMiss, dueAt: trigger.kind === 'time' ? due : patch.dueAt !== undefined ? due : undefined, expiresAt },
      now,
      {
        checkEndDates: patch.repeat !== undefined,
        checkCalendarStops: patch.stopOn !== undefined,
        checkExpiry: patch.expiresAt !== undefined,
      },
    );
    if (why) throw refuse(why);
    this.checkPresenceSupport(r.conversation_id, trigger, conditions, stopOn);

    const nextState: P.ScheduledState = patch.paused === true ? 'paused' : patch.paused === false ? 'waiting' : r.state === 'paused' ? 'paused' : 'waiting';
    const nextNote = nextState === 'paused' ? 'Paused' : null;
    const rearm = patch.paused === false || patch.trigger !== undefined || patch.conditions !== undefined || patch.stopOn !== undefined || r.state === 'failed' || r.state === 'held';
    const armedAt = rearm ? now : armedOf(r);

    this.store.db
      .query(
        `UPDATE send_later
         SET body = ?, due_at = ?, state = ?, note = ?, trigger_json = ?, repeat_json = ?,
             conditions_json = ?, stop_on_json = ?, on_miss = ?, confirm = ?, expires_at = ?, armed_at = ?, trigger_msg_id = NULL
         WHERE id = ?`,
      )
      .run(
        body,
        due,
        nextState,
        nextNote,
        trigger.kind === 'time' ? null : JSON.stringify(trigger),
        repeat ? JSON.stringify(repeat) : null,
        conditions.length ? JSON.stringify(conditions) : null,
        stopOn.length ? JSON.stringify(stopOn) : null,
        onMiss,
        confirm ? 1 : 0,
        expiresAt,
        armedAt,
        id,
      );
    this.changed();
    return this.get(id)!;
  }

  cancel(id: string) {
    const r = this.row(id);
    if (!r) throw refuse('no such message', 404);
    if (r.state === 'sending') throw refuse('It is being sent now', 409);
    this.store.db.query('DELETE FROM send_later WHERE id = ?').run(id);
    if (r.state !== 'sent' && r.state !== 'done') this.dropFilesIfUnused(JSON.parse(r.attachments));
    this.changed();
  }

  /** Send it now, whatever its time/conditions and however late: you said so. */
  async sendNow(id: string): Promise<P.ScheduledSendView> {
    const r = this.row(id);
    if (!r) throw refuse('no such message', 404);
    if (r.state === 'sent' || r.state === 'done') throw refuse('That was sent already', 409);
    if (r.state === 'sending') throw refuse('It is being sent now', 409);
    const trigger = triggerOf(r);
    const replyOverride = trigger.kind === 'message' && trigger.replyToTrigger && r.trigger_msg_id ? (r.trigger_msg_id as string) : undefined;
    await this.fire(r, { manual: true, replyToOverride: replyOverride });
    return this.get(id)!;
  }

  /** A previous send can yield to edits, cancellation or another worker. Only carry IDs across that wait. */
  private *waiting(candidates: { id: string }[]) {
    for (const { id } of candidates) {
      const r = this.row(id);
      if (r?.state === 'waiting') yield r;
    }
  }

  /** Consult committed arrivals independently of what the UI needs to redraw. Never dispatch inside a write. */
  async drainArrivals() {
    if (this.stopped || this.store.db.inTransaction) return;
    const pending = this.store.raw<{ id: string; conversation: string }>(
      `SELECT a.message_id AS id, m.conversation_id AS conversation FROM send_later_arrival a
       JOIN message m ON m.id = a.message_id GROUP BY a.message_id ORDER BY MIN(a.rowid)`,
    );
    // A slow send must not let later messages overtake it in this chat. Other chats can proceed independently.
    const drains = new Set<Promise<void>>();
    for (const { id, conversation } of pending) {
      const active = this.draining.get(conversation);
      if (active) {
        active.ids.add(id);
        drains.add(active.done);
        continue;
      }
      const ids = new Set([id]);
      const done = Promise.withResolvers<void>();
      this.draining.set(conversation, { ids, done: done.promise });
      drains.add(done.promise);
      this.drainConversation(conversation, ids).then(done.resolve, done.reject);
    }
    await Promise.all(drains);
  }

  private async drainConversation(conversation: string, ids: Set<string>) {
    try {
      // Overlapping flushes append to the same Set while this loop is waiting on the network.
      for (const id of ids) {
        if (this.stopped) break;
        await this.onMessage(id);
        ids.delete(id);
      }
    } finally {
      this.draining.delete(conversation);
    }
  }

  private async onMessage(id: string) {
    const candidates = this.store.db
      .query(`SELECT s.id FROM send_later_arrival a JOIN send_later s ON s.id = a.schedule_id
              WHERE a.message_id = ? ORDER BY s.created_at`)
      .all(id) as { id: string }[];
    let changed = false;

    for (const r of this.waiting(candidates)) {
      if (this.stopped) break;
      // An earlier dispatch may have yielded to a rearm or a message edit.
      const arrival = this.store.one<{ received_at: number; recovered: number }>(
        'DELETE FROM send_later_arrival WHERE message_id = ? AND schedule_id = ? RETURNING received_at, recovered',
        id,
        r.id,
      );
      if (!arrival) continue;
      const msg = this.store.one<RuleMessage & { id: string; ts: number }>(
        `SELECT m.id, m.ts, m.author_id AS authorId, m.body, i.person_id AS personId, i.is_bot AS isBot
         FROM message m LEFT JOIN identity i ON i.id = m.author_id WHERE m.id = ?`,
        id,
      );
      if (!msg) continue;
      const fromSelf = this.store.isSelf(msg.authorId);
      const isBot = msg.isBot === 1;
      const receivedAt = arrival.received_at;
      const now = this.clock.now();
      if (this.expireIfPast(r, now)) {
        changed = true;
        continue;
      }
      const armedAt = armedOf(r);
      // A remote timestamp ahead of our clock must not trigger a rule rearmed during a previous send.
      if (msg.ts <= armedAt || armedAt > receivedAt) continue;
      if (r.message_id && msg.id === r.message_id) continue;
      const trigger = triggerOf(r);
      const conditions = conditionsOf(r);
      const stopOn = stopOnOf(r);

      // Custom message-based endings (`stopOn`: keyword, reply, selfMessage) take priority.
      const stopReason = this.matchMessageStop(stopOn, msg, fromSelf);
      if (stopReason) {
        this.finishDone(r, `Stopped: ${stopReason}`, now);
        changed = true;
        continue;
      }

      if (trigger.kind === 'message') {
        if (fromSelf || isBot) continue;
        if (receivedAt < r.due_at) continue;
        if (!this.matchesMessageTrigger(trigger, msg)) continue;
        const cooldown = trigger.cooldownMs ?? SEND_LATER_COOLDOWN_DEFAULT_MS;
        if (r.last_sent_at && receivedAt - r.last_sent_at < cooldown) continue;
        const missedStop = this.checkMessageStopsFallback(r);
        if (missedStop) {
          this.finishDone(r, `Stopped: ${missedStop}`, now);
          changed = true;
          continue;
        }
        const cond = this.checkConditions(r, conditions, now);
        if (!cond.ok) {
          if (this.handleConditionMiss(r, conditions, cond, now)) changed = true;
          continue;
        }
        if (r.confirm === 1 || arrival.recovered) {
          const snippet = msg.body.trim().slice(0, 60);
          const who = this.authorLabel(msg.authorId);
          const note = `Ready: ${who} wrote ${snippet ? `“${snippet}”` : 'a message'} — send now or cancel`;
          this.holdReady(r.id, note, msg.id);
          changed = true;
          continue;
        }
        if (!this.d.online(r.account_id)) {
          const note = `Waiting for ${this.label(r.account_id)} to connect`;
          if (r.note !== note) {
            this.setState(r.id, 'waiting', note);
            changed = true;
          }
          continue;
        }
        if (await this.fire(r, { replyToOverride: trigger.replyToTrigger ? msg.id : undefined })) changed = true;
        continue;
      }

      // Immediately stop `onMiss === 'stop'` guards when their monotonic condition is permanently tripped.
      const onMiss: P.ConditionMiss = r.on_miss ?? defaultOnMiss(conditions);
      if (onMiss === 'stop') {
        if (!fromSelf && !isBot && conditions.some((c) => c.kind === 'noReply')) {
          this.finishDone(r, `Stopped: ${this.authorLabel(msg.authorId)} replied`, now);
          changed = true;
        } else if (fromSelf && conditions.some((c) => c.kind === 'noSelfMessage')) {
          this.finishDone(r, 'Stopped: You already messaged here', now);
          changed = true;
        }
      }
    }
    if (changed) this.changed();
  }

  /** Reaction added hook (called from Store.onReactionAdded): evaluates custom `reaction` stop rules immediately. */
  async onReaction(ev: { conversationId: string; messageId: string; authorId: string; key: string; ts: number }) {
    const rows = this.store.db
      .query(`SELECT * FROM send_later WHERE state = 'waiting' AND conversation_id = ? AND stop_on_json LIKE '%"reaction"%'`)
      .all(ev.conversationId) as Row[];
    if (!rows.length) return;
    const now = this.clock.now();
    const fromSelf = this.store.isSelf(ev.authorId);
    const isBot = ev.authorId ? this.isBot(ev.authorId) : false;
    let changed = false;
    for (const r of rows) {
      if (this.expireIfPast(r, now)) {
        changed = true;
        continue;
      }
      if (ev.ts <= armedOf(r)) continue;
      for (const s of stopOnOf(r)) {
        if (s.kind !== 'reaction') continue;
        const who = s.who ?? 'others';
        if (who === 'others' && fromSelf) continue;
        if (who === 'self' && !fromSelf) continue;
        if (who !== 'self' && isBot) continue;
        const target = s.on ?? 'lastSent';
        if (target === 'lastSent' && (!r.message_id || r.message_id !== ev.messageId)) continue;
        if (s.emoji && normEmoji(s.emoji) !== normEmoji(ev.key)) continue;
        this.finishDone(r, `Stopped: ${this.authorLabel(ev.authorId)} reacted ${ev.key}`, now);
        changed = true;
        break;
      }
    }
    if (changed) this.changed();
  }

  /** Presence update hook (called when presence changes): evaluates online triggers/conditions and presence stop rules. */
  async onPresence(updates: readonly P.PresenceNowView[]) {
    if (!updates.length) return;
    const updatedOnline = new Set<string>();
    const updatedOffline = new Set<string>();
    for (const u of updates) {
      if (u.state === 'online') updatedOnline.add(u.identityId);
      else if (u.state === 'offline') updatedOffline.add(u.identityId);
    }
    const anyOnline = updatedOnline.size > 0;
    if (!anyOnline && updatedOffline.size === 0) return;
    const candidates = this.store.db
      .query(
        anyOnline
          ? `SELECT id FROM send_later WHERE state = 'waiting' AND (trigger_json LIKE '%"online"%' OR conditions_json LIKE '%"online"%' OR stop_on_json LIKE '%"presence"%') ORDER BY due_at`
          : `SELECT id FROM send_later WHERE state = 'waiting' AND stop_on_json LIKE '%"presence"%' ORDER BY due_at`,
      )
      .all() as { id: string }[];
    if (!candidates.length) return;
    const receivedAt = this.clock.now();
    let changed = false;
    for (const r of this.waiting(candidates)) {
      if (armedOf(r) > receivedAt) continue;
      const now = this.clock.now();
      if (this.expireIfPast(r, now)) {
        changed = true;
        continue;
      }
      const stopReason = this.checkPresenceStop(r, updatedOnline, updatedOffline);
      if (stopReason) {
        this.finishDone(r, `Stopped: ${stopReason}`, now);
        changed = true;
        continue;
      }
      if (anyOnline && r.due_at <= receivedAt && (await this.evaluateRow(r, now))) changed = true;
    }
    if (changed) this.changed();
  }

  /** Periodic tick: sends what is due, checks triggers/conditions/calendar endings/expiry, holds one-shots that are too late. */
  async tick() {
    // A failed flush can leave arrivals pending. A slow reply must not delay unrelated timers.
    await Promise.all([this.drainArrivals(), this.checkDue()]);
  }

  private async checkDue() {
    const now = this.clock.now();
    const due = this.store.db
      .query(`SELECT id FROM send_later WHERE state = 'waiting' AND (due_at <= ? OR (expires_at IS NOT NULL AND expires_at <= ?) OR stop_on_json LIKE '%"calendar"%') ORDER BY due_at`)
      .all(now, now) as { id: string }[];
    let changed = false;
    for (const r of this.waiting(due)) {
      if (await this.evaluateRow(r, this.clock.now())) changed = true;
    }
    if (changed) this.changed();
  }

  /** Evaluate one waiting row at `now`. Returns true if any persisted state/note changed. */
  private async evaluateRow(r: Row, now: number): Promise<boolean> {
    if (this.expireIfPast(r, now)) return true;
    const calStop = this.checkCalendarStop(r, now);
    if (calStop) {
      this.finishDone(r, `Stopped: ${calStop}`, now);
      return true;
    }
    if (r.due_at > now) return false;
    const msgStop = this.checkMessageStopsFallback(r);
    if (msgStop) {
      this.finishDone(r, `Stopped: ${msgStop}`, now);
      return true;
    }

    const trigger = triggerOf(r);
    const repeat = repeatOf(r);
    const conditions = conditionsOf(r);

    // Message triggers only fire via `onMessage` (and expire above).
    if (trigger.kind === 'message') return false;

    if (trigger.kind === 'time') {
      const deferringWithExpiry = (r.on_miss ?? defaultOnMiss(conditions)) === 'defer' && conditions.length > 0 && r.expires_at !== null;
      if (!deferringWithExpiry && now - r.due_at > SEND_LATER_LATE_MS) {
        if (repeat && repeat.unit !== 'each') {
          return this.advanceMissedRepeat(r, repeat, now, this.d.online(r.account_id) ? 'missed its window' : `${this.label(r.account_id)} was not connected`);
        }
        this.setState(
          r.id,
          'held',
          `It was due ${late(now - r.due_at)} ago and did not go out${this.d.online(r.account_id) ? '' : ` (${this.label(r.account_id)} was not connected)`}. Send it now, or cancel it.`,
        );
        return true;
      }
    } else if (trigger.kind === 'online') {
      if (!this.isTargetOnline(r.conversation_id, trigger.identityId, trigger.personId)) {
        const note = 'Waiting for them to come online';
        if (r.note !== note) {
          this.setState(r.id, 'waiting', note);
          return true;
        }
        return false;
      }
    } else if (trigger.kind === 'quiet') {
      if (!this.isChatQuiet(r.conversation_id, trigger.quietMs, now)) {
        const note = `Waiting for ${durationWords(trigger.quietMs)} quiet`;
        if (r.note !== note) {
          this.setState(r.id, 'waiting', note);
          return true;
        }
        return false;
      }
    }

    const cond = this.checkConditions(r, conditions, now);
    if (!cond.ok) return this.handleConditionMiss(r, conditions, cond, now);

    if (r.confirm === 1) {
      const why =
        trigger.kind === 'online'
          ? 'Ready: they are online — send now or cancel'
          : trigger.kind === 'quiet'
            ? `Ready: chat has been quiet for ${durationWords(trigger.quietMs)} — send now or cancel`
            : 'Ready to send — send now or cancel';
      this.holdReady(r.id, why);
      return true;
    }

    if (!this.d.online(r.account_id)) {
      const note = `Waiting for ${this.label(r.account_id)} to connect`;
      if (r.note !== note) {
        this.setState(r.id, 'waiting', note);
        return true;
      }
      return false;
    }

    return this.fire(r);
  }

  private expireIfPast(r: Row, now: number): boolean {
    const repeat = repeatOf(r);
    const deadline = Math.min(r.expires_at ?? Infinity, repeat?.unit === 'each' ? repeat.until ?? Infinity : Infinity);
    if (now > deadline) {
      this.finishDone(r, r.sent_count > 0 ? `Finished (${r.sent_count} sent)` : 'Expired before sending', now);
      return true;
    }
    return false;
  }

  private checkConditions(r: Row, conditions: P.ScheduledCondition[], now: number): { ok: true } | { ok: false; reason: string; permanent: boolean } {
    if (!conditions.length) return { ok: true };
    const armedAt = armedOf(r);
    for (const c of conditions) {
      if (c.kind === 'noReply') {
        const other = this.store.one<{ author_id: string | null }>(
          `SELECT m.author_id FROM message m LEFT JOIN identity i ON i.id = m.author_id
           WHERE m.conversation_id = ? AND m.ts > ? AND m.id IS NOT ? AND i.is_bot IS NOT 1
             AND (m.author_id IS NULL OR m.author_id NOT IN (SELECT value FROM json_each(?)))
           ORDER BY m.ts DESC LIMIT 1`,
          r.conversation_id,
          armedAt,
          r.message_id,
          JSON.stringify([...this.store.selfIdentities]),
        );
        if (other) return { ok: false, permanent: true, reason: `${this.authorLabel(other.author_id)} replied` };
      } else if (c.kind === 'noSelfMessage') {
        const own = this.store.one(
          `SELECT 1 FROM message WHERE conversation_id = ? AND ts > ? AND id IS NOT ?
             AND author_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
          r.conversation_id,
          armedAt,
          r.message_id,
          JSON.stringify([...this.store.selfIdentities]),
        );
        if (own) return { ok: false, permanent: true, reason: 'You already messaged here' };
      } else if (c.kind === 'quiet') {
        if (!this.isChatQuiet(r.conversation_id, c.quietMs, now)) return { ok: false, permanent: false, reason: `Waiting for ${durationWords(c.quietMs)} quiet` };
      } else if (c.kind === 'online') {
        if (!this.isTargetOnline(r.conversation_id, c.identityId, c.personId)) return { ok: false, permanent: false, reason: 'Waiting for them to come online' };
      } else if (c.kind === 'window') {
        if (!inTimeWindow(now, c)) return { ok: false, permanent: false, reason: `Waiting for ${c.start}–${c.end}` };
      }
    }
    return { ok: true };
  }

  private handleConditionMiss(r: Row, conditions: P.ScheduledCondition[], miss: { reason: string; permanent: boolean }, now: number): boolean {
    const repeat = repeatOf(r);
    let onMiss: P.ConditionMiss = r.on_miss ?? defaultOnMiss(conditions);
    if (miss.permanent && onMiss === 'defer') onMiss = repeat && repeat.unit !== 'each' ? 'skip' : 'stop';

    if (onMiss === 'stop' || (!repeat && onMiss === 'skip')) {
      this.finishDone(r, `Stopped: ${miss.reason}`, now);
      return true;
    }
    if (onMiss === 'skip' && repeat && repeat.unit !== 'each') {
      const next = nextOccurrence(repeat, Math.max(now, r.due_at), r.due_at);
      if (next === null) {
        this.finishDone(r, `Finished: ${miss.reason}`, now);
        return true;
      }
      this.store.db.query(`UPDATE send_later SET due_at = ?, armed_at = ?, state = 'waiting', note = ? WHERE id = ?`).run(next, now, `Skipped: ${miss.reason}`, r.id);
      return true;
    }
    // Defer: keep waiting with a clear note (until expiry or late window).
    if (r.note !== miss.reason) {
      this.setState(r.id, 'waiting', miss.reason);
      return true;
    }
    return false;
  }

  private advanceMissedRepeat(r: Row, repeat: P.ScheduledRepeat, now: number, reason: string): boolean {
    const next = nextOccurrence(repeat, now, r.due_at);
    if (next === null) {
      this.finishDone(r, `Ended (${reason})`, now);
      return true;
    }
    this.store.db.query(`UPDATE send_later SET due_at = ?, armed_at = ?, state = 'waiting', note = ? WHERE id = ?`).run(next, now, `Skipped missed slot (${reason})`, r.id);
    return true;
  }

  private holdReady(id: string, note: string, triggerMsgId?: string) {
    this.store.db.query(`UPDATE send_later SET state = 'held', note = ?, trigger_msg_id = ? WHERE id = ?`).run(note, triggerMsgId ?? null, id);
    const v = this.get(id);
    if (v) this.d.onReady?.(v, triggerMsgId);
  }

  private finishDone(r: Row, note: string, now: number) {
    this.store.db.query(`UPDATE send_later SET state = 'done', note = ?, done_at = ?, trigger_msg_id = NULL WHERE id = ?`).run(note, now, r.id);
    this.dropFilesIfUnused(JSON.parse(r.attachments));
  }

  private progress(id: string) {
    return this.store.one<TableRow<'send_later_progress'>>('SELECT * FROM send_later_progress WHERE schedule_id = ?', id);
  }

  private async fire(r: Row, opts: { manual?: boolean; replyToOverride?: string } = {}): Promise<boolean> {
    const progress = this.progress(r.id);
    if (progress?.in_flight) {
      if (opts.manual) throw refuse(UNSURE, 409);
      this.setState(r.id, 'failed', UNSURE);
      return true;
    }
    // The hub is the single writer. From reading this row through evaluation and claim there is no await.
    // All paths, including Send now on a held or paused row, must claim the same occurrence before dispatch.
    const claimed = this.store.db
      .query(`UPDATE send_later SET state = 'sending', note = NULL
              WHERE id = ? AND state = ? AND sent_count = ? AND due_at = ? AND armed_at IS ?`)
      .run(r.id, opts.manual ? r.state : 'waiting', r.sent_count, r.due_at, r.armed_at).changes;
    if (!claimed) {
      if (opts.manual) throw refuse('This schedule changed before it could be sent', 409);
      return false;
    }
    if (opts.manual) this.changed();
    const repeat = repeatOf(r);
    const prevCount = (r.sent_count as number) ?? 0;
    const willContinue = !!repeat && !(repeat.maxSends && prevCount + 1 >= repeat.maxSends);
    const baseClientId = repeat ? `${r.id}@${prevCount}` : r.id;
    let partial = '';
    try {
      const mention = r.mention === null ? undefined : r.mention === 1;
      const files = JSON.parse(r.attachments) as string[];
      const network = this.store.nativeOf('conversation', r.conversation_id)?.network;
      // Keep the original split even if the network's limit changes across a restart.
      const size = progress?.batch_size ?? (network && splitsFiles(network) ? ATTACHMENT_LIMITS[network].files : files.length);
      const runs = fileBatches(files, size);
      const replyTo = opts.replyToOverride ?? r.reply_to;
      let first = progress?.message_id ?? null;
      for (let k = progress?.next_batch ?? 0; k < runs.length; k++) {
        // Reserve before handing off. Only a definite answer can clear this marker, even across restart.
        const reserved = this.store.db.query(`INSERT INTO send_later_progress (schedule_id, batch_size, in_flight)
          VALUES (?, ?, 1) ON CONFLICT(schedule_id) DO UPDATE SET in_flight = 1 WHERE next_batch = ? AND in_flight = 0`)
          .run(r.id, size, k).changes;
        partial = k ? `${k} of ${runs.length} messages went. ` : '';
        if (!reserved) {
          this.setState(r.id, 'failed', partial + UNSURE);
          return true;
        }
        const res = await this.d.send(r.conversation_id, {
          body: k ? '' : r.body,
          accountId: r.account_id,
          clientId: k ? `${baseClientId}#${k}` : baseClientId,
          ...(replyTo && !k ? { replyTo } : {}),
          ...(runs[k].length ? { attachments: runs[k] } : {}),
          ...(r.silent ? { silent: true } : {}),
          ...(r.no_preview ? { noPreview: true } : {}),
          ...(mention !== undefined && !k ? { mentionReplied: mention } : {}),
          ...(willContinue ? { keepUploads: true } : {}),
        });
        const answer = (await res.json()) as { error?: string; messageId?: string; unknown?: boolean };
        if (answer.unknown || res.status === 504) {
          this.setState(r.id, 'failed', partial + UNSURE);
          return true;
        }
        if (!res.ok) {
          if (k) this.store.db.query('UPDATE send_later_progress SET in_flight = 0 WHERE schedule_id = ?').run(r.id);
          else this.store.db.query('DELETE FROM send_later_progress WHERE schedule_id = ?').run(r.id);
          if (!k && res.status === 409 && /no connected account/.test(answer.error ?? '')) {
            this.setState(r.id, 'waiting', `Waiting for ${this.label(r.account_id)} to connect`);
          } else {
            const error = answer.error || `The send failed (${res.status})`;
            this.setState(r.id, 'failed', k ? `${k} of ${runs.length} messages went; the rest did not: ${error}` : error);
          }
          return true;
        }
        first ??= answer.messageId ?? null;
        this.store.db.query('UPDATE send_later_progress SET next_batch = ?, message_id = ?, in_flight = 0 WHERE schedule_id = ?')
          .run(k + 1, first, r.id);
      }
      this.complete(r, repeat, first, files, opts.manual);
    } catch (e) {
      // A failure after the last batch was recorded can still be finished without another network call.
      // Never undo a completed occurrence if upload cleanup throws.
      const saved = this.progress(r.id);
      const note = saved && !saved.in_flight ? RESUME : partial + UNSURE;
      this.store.db.query(`UPDATE send_later SET state = 'failed', note = ? WHERE id = ? AND state = 'sending' AND sent_count = ?`)
        .run(`The send failed: ${(e as Error)?.message || String(e)}. ${note}`, r.id, prevCount);
    } finally {
      this.changed();
    }
    return true;
  }

  /** Advancing sent_count clears this occurrence's checkpoint in the same write (send_later_advance). */
  private complete(r: Row, repeat: P.ScheduledRepeat | null, first: string | null, files: string[], manual?: boolean) {
    const now = this.clock.now();
    const sentCount = r.sent_count + 1;
    if (!repeat) {
      this.store.db
        .query(`UPDATE send_later SET state = 'sent', note = NULL, message_id = ?, done_at = ?, sent_count = ?, last_sent_at = ?, trigger_msg_id = NULL WHERE id = ?`)
        .run(first, now, sentCount, now, r.id);
      return;
    }
    const atLimit = !!repeat.maxSends && sentCount >= repeat.maxSends;
    // An early manual send keeps the next scheduled time. Event repeats keep their start time.
    const nextDue = atLimit || (repeat.unit === 'each' && repeat.until && now >= repeat.until)
      ? null
      : repeat.unit === 'each' || (manual && r.due_at > now)
        ? r.due_at
        : nextOccurrence(repeat, Math.max(now, r.due_at), r.due_at);
    if (nextDue === null) {
      this.store.db
        .query(`UPDATE send_later SET state = 'done', note = ?, message_id = ?, done_at = ?, sent_count = ?, last_sent_at = ?, trigger_msg_id = NULL WHERE id = ?`)
        .run(`Finished (${sentCount} sent)`, first, now, sentCount, now, r.id);
      if (!atLimit) this.dropFilesIfUnused(files);
    } else {
      this.store.db
        .query(`UPDATE send_later SET due_at = ?, state = 'waiting', note = NULL, message_id = ?, armed_at = ?, sent_count = ?, last_sent_at = ?, trigger_msg_id = NULL WHERE id = ?`)
        .run(nextDue, first, now, sentCount, now, r.id);
    }
  }

  // ------------------------------------------------------------------ condition & trigger helpers

  private matchesMessageTrigger(t: Extract<P.ScheduledTrigger, { kind: 'message' }>, msg: RuleMessage): boolean {
    if (t.fromIdentityId && msg.authorId !== t.fromIdentityId) return false;
    if (t.fromPersonId && msg.personId !== t.fromPersonId) return false;
    if (t.match) {
      const text = (msg.body ?? '').slice(0, 4000);
      if (t.matchMode === 'regex') {
        const compiled = safeRegex(t.match);
        if ('error' in compiled) return false;
        if (!compiled.re.test(text)) return false;
      } else if (!text.toLowerCase().includes(t.match.toLowerCase())) {
        return false;
      }
    }
    return true;
  }

  private isChatQuiet(conversationId: string, quietMs: number, now: number): boolean {
    const row = this.store.one<{ last_ts: number | null }>('SELECT MAX(ts) AS last_ts FROM message WHERE conversation_id = ?', conversationId);
    if (!row?.last_ts) return true;
    return now - row.last_ts >= quietMs;
  }

  /** Identity ids to check for presence: named person/identity, else non-self participants of the conversation (merged across their person). */
  private presenceIdentities(conversationId: string, identityId?: string, personId?: string): string[] {
    const out = new Set<string>();
    const addPerson = (pid: string) => {
      for (const r of this.store.db.query('SELECT id FROM identity WHERE person_id = ?').all(pid) as { id: string }[]) out.add(r.id);
    };
    if (personId) {
      addPerson(personId);
    } else if (identityId) {
      out.add(identityId);
      const p = this.store.one<{ person_id: string | null }>('SELECT person_id FROM identity WHERE id = ?', identityId)?.person_id;
      if (p) addPerson(p);
    } else {
      // Single joined lookup for all non-self participants and any identities merged under the same person.
      const rows = this.store.db
        .query(
          `SELECT DISTINCT COALESCE(peer.id, p.identity_id) AS id
           FROM participant p
           LEFT JOIN identity i ON i.id = p.identity_id
           LEFT JOIN identity peer ON i.person_id IS NOT NULL AND peer.person_id = i.person_id
           WHERE p.conversation_id = ?`,
        )
        .all(conversationId) as { id: string }[];
      for (const row of rows) {
        if (!this.store.isSelf(row.id)) out.add(row.id);
      }
    }
    return [...out];
  }

  private isTargetOnline(conversationId: string, identityId?: string, personId?: string): boolean {
    for (const iid of this.presenceIdentities(conversationId, identityId, personId)) {
      if (this.store.presenceNow?.get(iid)?.state === 'online') return true;
    }
    return false;
  }

  private checkPresenceSupport(conversationId: string, trigger: P.ScheduledTrigger, conditions: P.ScheduledCondition[], stopOn: P.ScheduledStop[] = []) {
    const needsOnline =
      trigger.kind === 'online'
        ? { identityId: trigger.identityId, personId: trigger.personId }
        : (conditions.find((c): c is Extract<P.ScheduledCondition, { kind: 'online' }> => c.kind === 'online') ??
          stopOn.find((s): s is Extract<P.ScheduledStop, { kind: 'presence' }> => s.kind === 'presence') ??
          null);
    if (!needsOnline) return;
    const convNet = this.store.nativeOf('conversation', conversationId)?.network;
    if (convNet && PRESENCE_SET.has(convNet)) return;
    // Allow Signal/WhatsApp DMs if the merged person has an identity on a presence-capable network.
    const iids = this.presenceIdentities(conversationId, needsOnline.identityId, needsOnline.personId);
    for (const iid of iids) {
      const net = this.store.one<{ network: string }>('SELECT network FROM identity WHERE id = ?', iid)?.network;
      if (net && PRESENCE_SET.has(net)) return;
    }
    const name = convNet ? (NETWORK_META[convNet]?.name ?? convNet) : 'This network';
    throw refuse(`${name} does not report online status`, 409);
  }

  private matchMessageStop(stops: P.ScheduledStop[], msg: RuleMessage, fromSelf: boolean, patterns = new Map<string, RegExp>()): string | null {
    const isBot = msg.isBot === 1;
    for (const s of stops) {
      if (s.kind === 'reply') {
        if (fromSelf || isBot) continue;
        if (s.fromIdentityId && msg.authorId !== s.fromIdentityId) continue;
        if (s.fromPersonId && msg.personId !== s.fromPersonId) continue;
        return `${this.authorLabel(msg.authorId)} replied`;
      }
      if (s.kind === 'selfMessage' && fromSelf) return 'You already messaged here';
      if (s.kind === 'keyword') {
        const who = s.who ?? 'others';
        if (who === 'others' && fromSelf) continue;
        if (who === 'self' && !fromSelf) continue;
        if (who !== 'self' && isBot) continue;
        const text = (msg.body ?? '').slice(0, 4000);
        if (s.matchMode === 'regex') {
          if (!patterns.has(s.match)) {
            const c = safeRegex(s.match);
            if ('error' in c) continue;
            patterns.set(s.match, c.re);
          }
          if (!patterns.get(s.match)!.test(text)) continue;
        } else if (!text.toLowerCase().includes(s.match.toLowerCase())) continue;
        return `${this.authorLabel(msg.authorId)} matched “${s.match}”`;
      }
    }
    return null;
  }

  /** Only fires on a live presence transition into `s.state`, never on pre-existing static state at creation time. */
  private checkPresenceStop(r: Row, updatedOnline: ReadonlySet<string>, updatedOffline: ReadonlySet<string>): string | null {
    for (const s of stopOnOf(r)) {
      if (s.kind !== 'presence') continue;
      const iids = this.presenceIdentities(r.conversation_id, s.identityId, s.personId);
      if (s.state === 'online') {
        if (iids.some((iid) => updatedOnline.has(iid))) return 'They came online';
      } else if (iids.length && iids.some((iid) => updatedOffline.has(iid)) && iids.every((iid) => this.store.presenceNow?.get(iid)?.state === 'offline')) {
        return 'They went offline';
      }
    }
    return null;
  }

  private checkCalendarStop(r: Row, now: number): string | null {
    for (const s of stopOnOf(r)) {
      if (s.kind === 'calendar' && now >= s.at) {
        return s.title ? `${s.title} ${s.when === 'end' ? 'ended' : 'started'}` : `Event ${s.when === 'end' ? 'ended' : 'started'}`;
      }
    }
    return null;
  }

  /** DB fallback for missed message-based `stopOn` rules (evaluated right before a due send). */
  private checkMessageStopsFallback(r: Row): string | null {
    const msgStops = stopOnOf(r).filter((s) => s.kind === 'reply' || s.kind === 'selfMessage' || s.kind === 'keyword');
    if (!msgStops.length) return null;
    // Walk the conversation/time index until the first match. Keep one row at a time and compile each regex once.
    const patterns = new Map<string, RegExp>();
    const body = msgStops.some((s) => s.kind === 'keyword') ? 'm.body' : "''";
    const messages = scanRows<RuleMessage>(
      this.store.db,
      `SELECT m.author_id AS authorId, i.person_id AS personId, i.is_bot AS isBot, ${body} AS body
       FROM message m LEFT JOIN identity i ON i.id = m.author_id
       WHERE m.conversation_id = ? AND m.ts > ? AND m.id IS NOT ? ORDER BY m.ts DESC`,
      r.conversation_id, armedOf(r), r.message_id,
    );
    for (const m of messages) {
      const hit = this.matchMessageStop(msgStops, m, this.store.isSelf(m.authorId), patterns);
      if (hit) return hit;
    }
    return null;
  }

  private isBot(identityId: string): boolean {
    return this.store.one<{ is_bot: number }>('SELECT is_bot FROM identity WHERE id = ?', identityId)?.is_bot === 1;
  }

  private authorLabel(identityId: string | null): string {
    if (!identityId) return 'Someone';
    const r = this.store.one<{ nickname: string | null; display_name: string | null; handle: string | null; person_id: string | null }>(
      'SELECT nickname, display_name, handle, person_id FROM identity WHERE id = ?',
      identityId,
    );
    if (!r) return 'Someone';
    if (r.person_id) {
      const p = this.store.one<{ name: string; nickname: string | null }>('SELECT name, nickname FROM person WHERE id = ?', r.person_id);
      if (p?.nickname || p?.name) return p.nickname || p.name;
    }
    return r.nickname || r.display_name || r.handle || 'Someone';
  }

  private dropFilesIfUnused(ids: string[]) {
    if (!ids.length) return;
    const held = this.heldUploads();
    const unused = ids.filter((id) => !held.has(id));
    if (unused.length) this.d.dropFiles(unused);
  }

  private row(id: string): Row | null {
    return this.store.db.query('SELECT * FROM send_later WHERE id = ?').get(id) as Row | null;
  }

  private setState(id: string, state: P.ScheduledState, note: string | null) {
    this.store.db.query('UPDATE send_later SET state = ?, note = ? WHERE id = ?').run(state, note, id);
  }

  private label(accountId: string): string {
    const a = this.store.account(accountId);
    return a ? `${NETWORK_META[a.network as P.Network]?.name ?? a.network} · ${a.label}` : 'its account';
  }

  private changed() {
    this.d.broadcast([{ t: 'scheduled', items: this.list() }]);
  }
}

function view(r: Row): P.ScheduledSendView {
  const trigger = parseJson<P.ScheduledTrigger>(r.trigger_json);
  const repeat = parseJson<P.ScheduledRepeat>(r.repeat_json);
  const conditions = parseJson<P.ScheduledCondition[]>(r.conditions_json);
  const stopOn = parseJson<P.ScheduledStop[]>(r.stop_on_json);
  const out: P.ScheduledSendView = {
    id: r.id,
    where: 'hub',
    conversationId: r.conversation_id,
    accountId: r.account_id,
    body: r.body,
    dueAt: r.due_at,
    state: r.state,
    note: r.note ?? null,
    replyTo: r.reply_to ?? null,
    files: JSON.parse(r.files),
    silent: r.silent === 1,
    mentionReplied: r.mention === null ? null : r.mention === 1,
    createdAt: r.created_at,
    messageId: r.message_id ?? null,
  };
  if (trigger && trigger.kind !== 'time') out.trigger = trigger;
  if (repeat) out.repeat = repeat;
  if (conditions?.length) out.conditions = conditions;
  if (stopOn?.length) out.stopOn = stopOn;
  if (r.on_miss) out.onMiss = r.on_miss;
  if (r.confirm === 1) out.confirm = true;
  if (r.expires_at !== null && r.expires_at !== undefined) out.expiresAt = r.expires_at;
  if (r.sent_count > 0) out.sentCount = r.sent_count;
  if (r.last_sent_at !== null && r.last_sent_at !== undefined) out.lastSentAt = r.last_sent_at;
  return out;
}

/** "40 minutes", "3 hours", "2 days". */
function late(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours`;
  return `${Math.round(h / 24)} days`;
}

/** A network's own scheduled message, in hub ids, beside the hub's. */
export function nativeView(accountId: string, network: P.Network, f: P.NativeScheduledFact): P.ScheduledSendView {
  return {
    id: `nsch_${accountId}_${f.nativeId}`,
    where: 'network',
    conversationId: hubId('cnv', network, f.conversation),
    accountId,
    body: f.body,
    dueAt: f.dueAt,
    state: 'waiting',
    note: `Scheduled on ${NETWORK_META[network]?.name ?? network}: it sends it, even with the hub down`,
    replyTo: f.replyTo ? hubId('msg', network, f.replyTo) : null,
    files: [],
    silent: !!f.silent,
    mentionReplied: null,
    createdAt: 0,
    messageId: null,
    nativeId: f.nativeId,
  };
}
