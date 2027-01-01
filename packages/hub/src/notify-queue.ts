import type { ActivityStore } from './activity.ts';
import { realClock, type Clock } from './clock.ts';
import { CLEAR_TTL, DESKTOP_ALERT_TTL } from './clears.ts';
import { ACTIVE_MS, FORGET_MS, type Delivery, type Grouped, type NotifyState, type Read } from './delivery.ts';
import type { Devices } from './devices.ts';
import { jobFailed } from './errors.ts';
import { isFreshLive, STALE_LIVE_MS, STALE_SOUND_MS } from './latenews.ts';
import { signInCode } from './mail/codes.ts';
import { bareSubject, MAIL_TRIAGE } from './mail/triage.ts';
import { NOTICE_TRIAGE } from './notices/triage.ts';
import { addCopy, lookOf, pictures } from './notify.ts';
import { phone, type PushService, type RelayResult } from './push.ts';
import type { HubServer } from './server.ts';
import type { Store } from './store.ts';
import type { TableRow } from './store/rows.generated.ts';

type Job = TableRow<'notify_job'>;
type Registration = TableRow<'push_subscription'>;
interface Sound {
  nid: string | null;
  id: string;
  ts: number;
  revision: number;
  addressed: boolean;
  forced: boolean;
}

function pending(job: Job): Sound | undefined {
  if (!job.sound || !job.sound_message_id || job.sound_ts === null || job.sound_revision === null) return;
  return { nid: job.sound_nid, id: job.sound_message_id, ts: job.sound_ts, revision: job.sound_revision,
    addressed: !!job.sound_addressed, forced: !!job.sound_forced };
}

const PARALLEL = 6;
const MAX_BACKOFF = 5 * 60_000;
const ttl = (job: Job, now: number) => Math.max(0, Math.floor((job.expires_at - now) / 1000));

interface Dependencies {
  store: Store;
  delivery: Delivery;
  devices: Devices;
  activity: ActivityStore;
  push: PushService;
  server: Pick<HubServer, 'warm' | 'replyFields' | 'watched' | 'watchedOnPhone'> & Partial<Pick<HubServer, 'desktopIdleAt'>>;
  onSound: (at: number) => void;
  clock?: Clock;
}

/** Only SQLite owns outstanding work. The timer and running promise belong to this hub instance. */
export class NotifyQueue {
  private running = false;
  private timer?: unknown;
  private draining?: Promise<void>;
  private requested = false;
  private readonly clock: Clock;

  constructor(private d: Dependencies) {
    this.clock = d.clock ?? realClock;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.read();
    // The relay may have accepted between a read and shutdown, after the global row disappeared.
    const { store } = this.d;
    const now = this.clock.now();
    store.db.transaction(() => {
      for (const row of store.raw<{ target_id: string; tag: string }>(`SELECT a.target_id, a.tag FROM active_notification a
          JOIN notify_state s ON s.tag = a.tag WHERE a.target_id != '' AND a.at > ?
          AND NOT EXISTS (SELECT 1 FROM notify_job j WHERE j.device = a.target_id AND j.tag = a.tag)`, now - FORGET_MS))
        this.recoverClear(row.target_id, row.tag, now);
    }).immediate();
    this.wake();
  }

  stop() {
    this.running = false;
    this.clock.clearTimeout(this.timer);
    return this.draining;
  }

  /** Called synchronously in the decision transaction. Only wake the relay loop after the writer returns. */
  enqueue(tag: string, group: Grouped, quiet: string[], nid: string | null, importance: number | null,
    extra: Record<string, unknown>, title: string, body: string, live?: () => void) {
    this.stage(tag, group, quiet, nid, importance, extra, title, body, live);
    this.wake();
  }

  /** Reconciliation is already draining. Staging a trailing update must never request another drain. */
  private stage(tag: string, group: Grouped, quiet: string[], nid: string | null, importance: number | null,
    extra: Record<string, unknown>, title: string, body: string, live?: () => void) {
    const { store, delivery, push } = this.d;
    store.db.query(`UPDATE notify_state SET nid = ?, desk_muted_nid = CASE WHEN desk_muted_revision = revision THEN ?
      ELSE desk_muted_nid END, importance = ?, approval_chat = ? WHERE tag = ?`)
      .run(nid, nid, importance, typeof extra.approvalChat === 'string' ? extra.approvalChat : null, tag);
    const s = delivery.state(tag)!;
    this.plan(s, quiet, group.alert, group.desktopAlert ?? group.alert, s.updated_at);
    // SQLite transactions here are synchronous. Publish only if the planned revision actually committed.
    if (live || push.topic) queueMicrotask(() => {
      if (!this.running) return;
      try {
        const current = delivery.state(tag);
        if (current?.revision !== s.revision || current.message_id !== s.message_id || delivery.readTs(tag) >= s.trigger_ts) return;
        live?.();
        if (push.topic) void push.toTopic(title, body, tag, group.alert ? 'push' : 'quiet', extra.noticeId ? '#/notices/' + extra.noticeId : undefined);
      } catch (e) { jobFailed('notification event', e); }
    });
  }

  /** Source freshness and restrictions are checked again after warming, including on retries. */
  private source(tag: string, id: string): { until: number; quiet?: boolean; list?: boolean } {
    const { store } = this.d;
    if (tag.startsWith('mth_')) {
      const m = store.one<{ received_at: number; subject: string }>(`SELECT m.received_at, m.subject FROM mail_message m
        JOIN mail_thread t ON t.id = m.thread_id WHERE m.id = ? AND t.id = ? AND t.muted = 0
        AND m.draft = 0 AND m.seen = 0 AND m.seen_local = 0`, id, tag);
      return { until: m ? m.received_at + (signInCode(bareSubject(m.subject)) ? MAIL_TRIAGE.codeFreshMs : MAIL_TRIAGE.freshMs) : 0 };
    }
    if (tag.startsWith('ntg_')) {
      const n = store.one<{ at: number; account: string; decision: string }>(`SELECT at, account, decision FROM notice
        WHERE id = ? AND grp = ? AND unread = 1 AND decision IN ('push','quiet','digest')`, id, tag);
      if (!n) return { until: 0 };
      const rule = store.one<{ level: string }>(`SELECT level FROM notify_rule WHERE level IN ('all','none','digest','quiet')
        AND ((scope = 'conversation' AND target = ?) OR (scope = 'account' AND target = ?))
        ORDER BY scope = 'conversation' DESC LIMIT 1`, tag, n.account);
      return { until: rule?.level === 'none' ? 0 : n.at + NOTICE_TRIAGE.freshMs,
        quiet: rule?.level === 'quiet' || n.decision === 'quiet', list: rule?.level === 'digest' || n.decision === 'digest' };
    }
    const m = store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ? AND conversation_id = ? AND deleted = 0', id, tag);
    return { until: m ? m.ts + STALE_LIVE_MS : 0 };
  }

  private through(tag: string, ts: number) {
    return Math.max(ts, this.d.store.one<{ ts: number }>(
      "SELECT ts FROM active_notification WHERE target_id = '' AND tag = ?", tag)?.ts ?? 0);
  }

  private plan(s: NotifyState, quiet: string[], phoneAlert: boolean, desktopAlert: boolean, now: number, handoff?: Sound) {
    const { store, delivery, devices } = this.d;
    const read = delivery.readTs(s.tag);
    const previewUntil = this.source(s.tag, s.message_id!).until;
    const through = this.through(s.tag, Math.max(s.newest_ts, handoff?.ts ?? 0));
    for (const r of store.raw<Registration>('SELECT * FROM push_subscription')) {
      const mobile = phone(r);
      if (handoff && (!mobile || store.one(
        'SELECT 1 FROM active_notification WHERE target_id = ? AND tag = ? AND phone_sound_revision >= ?', r.id, s.tag, handoff.revision))) continue;
      const prev = store.one<Job>('SELECT * FROM notify_job WHERE device = ? AND tag = ?', r.id, s.tag);
      const device = r.device || r.id;
      const show = !quiet.includes(device) && (mobile || s.band === 'push');
      let sound = handoff;
      if (!sound && show && (mobile ? phoneAlert : desktopAlert)) {
        sound = { nid: s.nid, id: s.message_id!, ts: s.trigger_ts, revision: s.revision, addressed: !!s.addressed, forced: !!s.forced };
      } else if (!sound && prev?.action === 'send' && prev.expires_at > now) {
        const old = pending(prev);
        if (old && old.ts > read && now - old.ts < STALE_SOUND_MS) sound = old;
      }
      if (sound && devices.quietOn(s.tag, sound.addressed).includes(device)) sound = undefined;
      if (handoff && !sound) continue;
      if (!show && !sound) {
        if (prev?.action === 'send') this.drop(prev);
        continue;
      }
      const soundUntil = sound && sound.id !== s.message_id ? this.source(s.tag, sound.id).until : 0;
      const expires = Math.min(now + (mobile ? STALE_LIVE_MS : DESKTOP_ALERT_TTL * 1000), Math.max(previewUntil, soundUntil));
      if (expires <= now) continue;
      store.db.query(`INSERT OR REPLACE INTO notify_job
        (device, tag, revision, action, sound, sound_ts, sound_revision, sound_message_id, sound_addressed, sound_forced, sound_nid,
         up_to, not_before, expires_at, created_at)
        VALUES (?, ?, ?, 'send', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(r.id, s.tag, s.revision, +!!sound, sound?.ts ?? null, sound?.revision ?? null, sound?.id ?? null,
          +!!sound?.addressed, +!!sound?.forced, sound?.nid ?? null, through, now, expires, now);
    }
  }

  /** Mark the read, cancel outstanding sends and queue targeted clears in the same transaction. */
  read(tag?: string) {
    const { store, delivery } = this.d;
    const now = this.clock.now();
    let cancelled = false;
    const reads = store.db.transaction(() => {
      const reads = delivery.read(now, tag, (device, id) => {
        cancelled = true;
        this.recoverClear(device, id, now);
      });
      for (const read of reads) this.clear(read, now);
      if (reads.length) this.d.push.browsers.prune(now);
      return reads;
    }).immediate();
    if (reads.length) store.dirty.extra.push({ t: 'cleared', reads });
    if (reads.length || cancelled) this.wake();
  }

  /** Android can report a stale row even after its original clear was accepted. */
  async clearDevice(device: string, tag: string, upTo: number) {
    const { store, push } = this.d;
    const now = this.clock.now();
    const rows = store.raw<Registration>('SELECT * FROM push_subscription WHERE clears = 1 AND (id = ? OR device = ?)', device, device);
    store.db.transaction(() => {
      for (const r of rows) {
        push.browsers.shown(r, tag, upTo, now);
        this.clear({ id: tag, upTo }, now, r.id);
      }
    })();
    this.wake();
    return rows.length > 0;
  }

  /** A newer send owns the one queue slot until it succeeds or is discarded. Recheck any older visible row. */
  private recoverClear(device: string, tag: string, now: number) {
    const row = this.d.store.one<{ ts: number }>('SELECT ts FROM active_notification WHERE target_id = ? AND tag = ?', device, tag);
    if (!row) return;
    const read = this.d.delivery.readThrough(tag, row.ts);
    if (read >= row.ts) {
      const upTo = Math.max(row.ts, Math.min(read, this.d.delivery.state(tag)?.read_ts ?? 0));
      this.clear({ id: tag, upTo }, now, device);
    }
  }

  private clear({ id, upTo }: Read, now: number, device: string | null = null) {
    const { store } = this.d;
    store.db.query(`INSERT INTO notify_job (device, tag, revision, action, sound, up_to, not_before, expires_at, created_at)
      SELECT p.id, a.tag, COALESCE(s.revision, 0), 'clear', 0, ?, ?, ? + CASE WHEN p.clears = 1 THEN ? ELSE ? END, ?
      FROM active_notification a JOIN push_subscription p ON p.id = a.target_id LEFT JOIN notify_state s ON s.tag = a.tag
      WHERE a.tag = ? AND a.ts <= ? AND a.at > ? AND (? IS NULL OR p.id = ?)
        AND (p.clears = 1 OR a.phone_sound_at IS NULL)
      ON CONFLICT(device, tag) DO UPDATE SET revision = excluded.revision, action = 'clear', sound = 0, sound_ts = NULL,
        sound_revision = NULL, sound_message_id = NULL, sound_addressed = NULL, sound_forced = NULL, sound_nid = NULL, quiet_only = 0,
        up_to = excluded.up_to, not_before = excluded.not_before, attempts = 0,
        expires_at = excluded.expires_at, created_at = excluded.created_at, last_error = NULL
      WHERE notify_job.up_to <= excluded.up_to AND (notify_job.action != 'clear' OR notify_job.up_to < excluded.up_to)`)
      .run(upTo, now, now, STALE_LIVE_MS, CLEAR_TTL * 1000, now, id, upTo, now - FORGET_MS, device, device);
  }

  /** A single trailing full update, even for phones without support for Android preview refreshes. */
  private flush(s: NotifyState, now: number) {
    const { delivery, store, devices, activity } = this.d;
    store.db.query('UPDATE notify_state SET flush_at = NULL, refresh_at = NULL, flush_id = NULL, flush_ts = NULL WHERE tag = ?').run(s.tag);
    const id = s.flush_id;
    if (!id || !s.flush_ts || s.flush_ts <= Math.max(s.newest_ts, delivery.readTs(s.tag)) || this.watched(s.tag)) return;
    const m = store.one<{ score: number | null }>(
      "SELECT score FROM triage JOIN message ON message.id = message_id WHERE message_id = ? AND deleted = 0 AND decision = 'quiet'", id);
    if (!m || !isFreshLive(s.flush_ts, now)) return;
    const addressed = devices.addressed(id);
    const group = delivery.plan(s.tag, id, 'quiet', addressed, now);
    if (!group) return;
    const words = delivery.words(s.tag, id, group)!;
    const nid = activity.notification({ kind: 'message', messageId: id, conversationId: s.tag, tier: 'quiet' }, now);
    const look = store.notifyLook(s.tag, id);
    if (nid) activity.composed(nid, { title: words.title, body: words.body, look: lookOf({ ...group, ...look }, 'quiet'), computerInUse: delivery.inUse(now) });
    this.stage(s.tag, group, devices.quietOn(s.tag, addressed), nid, m.score, {}, words.title, words.body);
  }

  private watched(tag: string) {
    const { delivery, server } = this.d;
    return server.watchedOnPhone?.(tag) || ((delivery.computerFirst?.() ?? true) && server.watched(tag));
  }

  private atDesk(now: number) {
    const { delivery } = this.d;
    return (delivery.computerFirst?.() ?? true) && delivery.inUse(now);
  }

  private reconcile(now: number) {
    const { store, delivery, devices } = this.d;
    const db = store.db;
    for (const j of store.raw<Job>('SELECT * FROM notify_job WHERE expires_at <= ?', now)) this.drop(j);
    // A bad source item rolls back just its own work. Persist its next attempt so it cannot spin or
    // keep other tags and already-due deliveries from making progress.
    for (const s of store.raw<NotifyState>('SELECT * FROM notify_state WHERE flush_at <= ?', now)) {
      try { db.transaction(() => this.flush(s, now))(); }
      catch (e) {
        jobFailed('notification flush', e);
        db.query('UPDATE notify_state SET flush_at = ? WHERE tag = ?').run(now + 5000, s.tag);
      }
    }
    const muted = store.raw<NotifyState>(`SELECT * FROM notify_state WHERE desk_muted_ts IS NOT NULL
      AND (handoff_retry_at IS NULL OR handoff_retry_at <= ?)`, now);
    if (muted.length) delivery.presenceChanged();
    for (const s of muted) {
      try {
        db.transaction(() => {
          const ts = s.desk_muted_ts!;
          const id = s.desk_muted_id;
          const fresh = id && now - ts < STALE_SOUND_MS && delivery.readTs(s.tag) < ts && this.source(s.tag, id).until > now;
          if (fresh && this.atDesk(now)) {
            if (s.handoff_retry_at) db.query('UPDATE notify_state SET handoff_retry_at = NULL WHERE tag = ?').run(s.tag);
            return;
          }
          delivery.forgetHandoff(s.tag);
          if (!fresh || !s.message_id) return;
          db.query('UPDATE notify_state SET revision = revision + 1 WHERE tag = ?').run(s.tag);
          this.plan(delivery.state(s.tag)!, devices.quietOn(s.tag, !!s.addressed), true, false, now,
            { id, ts, nid: s.desk_muted_nid, revision: s.desk_muted_revision!, addressed: !!s.desk_muted_addressed, forced: !!s.desk_muted_forced });
        })();
      } catch (e) {
        jobFailed('notification handoff', e);
        db.query('UPDATE notify_state SET handoff_retry_at = ? WHERE tag = ?').run(now + 5000, s.tag);
      }
    }
  }

  /** Microtasks coalesce enqueues from one write. There is no polling when the queue is empty. */
  wake(): Promise<void> | undefined {
    if (!this.running) return;
    this.requested = true;
    if (this.draining) return this.draining;
    this.clock.clearTimeout(this.timer);
    this.draining = Promise.resolve().then(() => this.drain()).catch(e => {
      this.requested = false;
      jobFailed('notification queue', e);
      if (this.running) this.timer = this.clock.setTimeout(() => this.wake(), 5000);
    }).finally(() => {
      this.draining = undefined;
      if (this.requested) return this.wake();
    });
    return this.draining;
  }

  private async drain() {
    const { store } = this.d;
    while (this.running) {
      this.requested = false;
      const now = this.clock.now();
      store.db.transaction(() => this.reconcile(now))();
      const due = store.raw<Job>('SELECT * FROM notify_job WHERE not_before <= ? ORDER BY not_before LIMIT ?', now, PARALLEL);
      if (!due.length) {
        const { at, muted } = store.one<{ at: number | null; muted: number | null }>(`
          SELECT MIN(at) AS at, (SELECT MIN(desk_muted_ts) FROM notify_state WHERE desk_muted_ts IS NOT NULL AND handoff_retry_at IS NULL) AS muted
          FROM (SELECT MIN(not_before) AS at FROM notify_job UNION ALL SELECT MIN(flush_at) FROM notify_state WHERE flush_at IS NOT NULL
            UNION ALL SELECT MIN(handoff_retry_at) FROM notify_state WHERE desk_muted_ts IS NOT NULL)`)!;
        let next = at ?? Infinity;
        if (muted !== null) {
          const idle = Math.max(this.d.server.desktopIdleAt?.(now) ?? now, this.d.delivery.visitIdleAt(now));
          next = Math.min(next, muted + STALE_SOUND_MS, idle > now ? idle : now + ACTIVE_MS);
        }
        if (Number.isFinite(next)) this.timer = this.clock.setTimeout(() => {
          this.d.delivery.presenceChanged();
          this.wake();
        }, Math.max(1, next - this.clock.now()));
        return;
      }
      const clearing = new Set<string>();
      await Promise.all(due.map(async job => {
        if (job.action === 'clear') {
          if (clearing.has(job.device)) return;
          clearing.add(job.device);
        }
        try {
          if (job.action === 'clear') await this.sendClears(job, now);
          else await this.send(job);
        } catch (e) {
          if (!this.running) return;
          jobFailed('notification delivery', e);
          this.finish(job, { ok: false, error: 'Delivery failed' });
        }
      }));
    }
  }

  private drop(job: Job, accepted = false) {
    const removed = this.d.store.db.query('DELETE FROM notify_job WHERE device = ? AND tag = ? AND revision = ? AND action = ? AND up_to = ?')
      .run(job.device, job.tag, job.revision, job.action, job.up_to);
    if (removed.changes && !accepted && job.action === 'send') this.recoverClear(job.device, job.tag, this.clock.now());
  }

  private finish(job: Job, result: RelayResult) {
    const now = this.clock.now();
    if (result.replaced) return;
    if (result.ok || result.permanent || now >= job.expires_at) return this.drop(job, result.ok);
    const delay = Math.min(MAX_BACKOFF, 1000 * 2 ** Math.min(job.attempts, 9));
    this.d.store.db.query(`UPDATE notify_job SET attempts = attempts + 1, last_error = ?, not_before = MIN(expires_at, ?)
      WHERE device = ? AND tag = ? AND revision = ? AND action = ? AND up_to = ?`)
      .run(result.error?.slice(0, 256) ?? 'Relay unavailable', now + delay, job.device, job.tag, job.revision, job.action, job.up_to);
  }

  private async sendClears(job: Job, now: number) {
    const { store, push } = this.d;
    const r = store.one<Registration>('SELECT * FROM push_subscription WHERE id = ?', job.device);
    if (!r) return this.drop(job);
    if (r.clears === 1 && !store.one('SELECT 1 FROM active_notification WHERE target_id = ? AND tag = ? AND ts <= ?', r.id, job.tag, job.up_to)) return this.drop(job);
    const jobs = r.clears === 1 ? [job] : store.raw<Job>(
      "SELECT * FROM notify_job WHERE device = ? AND action = 'clear' AND not_before <= ? ORDER BY not_before", r.id, now);
    const reads = jobs.map(j => ({ id: j.tag, upTo: j.up_to, revision: j.revision || undefined }));
    const batch = await push.clearBatch(r, reads, now, jobs.reduce((max, j) => Math.max(max, ttl(j, now)), 0));
    if (batch && batch.result.device !== job.device && !batch.result.ok) return;
    if (!this.running) return;
    for (const j of jobs) {
      if (!batch) this.drop(j);
      else if (batch.tags.some(t => t.id === j.tag && t.upTo >= j.up_to)) {
        this.finish({ ...j, device: batch.result.device }, batch.result);
      }
    }
  }

  private silence(device: string, tag: string, revision: number | null, quiet = false) {
    this.d.store.db.query(`UPDATE notify_job SET sound = 0, sound_ts = NULL, sound_revision = NULL,
      sound_message_id = NULL, sound_addressed = NULL, sound_forced = NULL, sound_nid = NULL, quiet_only = ?
      WHERE device = ? AND tag = ? AND sound_revision = ?`).run(+quiet, device, tag, revision);
  }

  private async send(job: Job) {
    const { delivery, store, devices, server, push, activity } = this.d;
    const { tag } = job;
    const s = delivery.state(tag);
    if (!s?.message_id) return this.drop(job);
    const original = pending(job);
    const mail = tag.startsWith('mth_');
    const notice = tag.startsWith('ntg_');
    const chat = !mail && !notice;
    const initialId = this.source(tag, s.message_id).until > this.clock.now() ? s.message_id : original?.id;
    if (!initialId) return this.drop(job);
    const initial = delivery.gather(tag, initialId, s.band, job.up_to);
    if (!initial) return this.drop(job);
    await server.warm(pictures(chat ? store.notifyLook(tag, initialId) : { icon: initial.sender.icon }, initial));
    if (!this.running) return;
    const now = this.clock.now();
    if (!store.one("SELECT 1 FROM notify_job WHERE device = ? AND tag = ? AND revision = ? AND action = 'send'", job.device, tag, job.revision)) return;
    const r = store.one<Registration>('SELECT * FROM push_subscription WHERE id = ?', job.device);
    if (!r || now >= job.expires_at) return this.drop(job);

    // Check the individual items as well as the read watermark. Mail and notice groups may still have
    // older unread items, and a silent preview may have been read or deleted before its carried Sound.
    const read = delivery.readTs(tag);
    if (read >= Math.max(s.trigger_ts, original?.ts ?? 0)) {
      this.read(tag);
      return this.drop(job);
    }
    const allowed = (addressed: boolean) => !devices.quietOn(tag, addressed).includes(r.device || r.id);
    const watched = this.watched(tag);
    const level = chat ? delivery.chatLevel(tag) : undefined;
    if (level === 'none') return this.drop(job);
    const previewSource = this.source(tag, s.message_id);
    const trigger = original && original.id !== s.message_id ? this.source(tag, original.id) : previewSource;
    const soundUntil = original ? Math.min(original.ts + STALE_SOUND_MS, trigger.until) : 0;
    const owedForced = !!original?.forced && (!chat || level !== 'digest' || delivery.chatForced(tag, original.id, level));
    // A swipe can arrive while warming, backing off, or waiting to leave the desk.
    // Scope dismissal to notifications that actually carried or could have included the item,
    // so swiping an old notification during transit/polling lag never drops a brand-new message.
    const wasDismissed = (msgId: string, msgTs: number, itemNid: string | null, fallbackAt: number) => {
      const knownAt = store.one<{ at: number | null }>(
        `SELECT COALESCE(
           (SELECT created_at FROM triage WHERE message_id = ?),
           (SELECT sent_at FROM notification WHERE id = ?),
           ?
         ) AS at`, msgId, itemNid, fallbackAt,
      )?.at ?? fallbackAt;
      const floor = Math.max(msgTs, knownAt);
      return !!store.one(
        `SELECT 1 FROM notification WHERE conversation_id = ? AND dismissed_at IS NOT NULL
         AND (message_id = ? OR (sent_at >= ? AND dismissed_at >= ?)) LIMIT 1`,
        tag, msgId, floor, floor,
      );
    };
    const owedDismissed = original ? wasDismissed(original.id, original.ts, original.nid, original.ts) : false;
    const previewDismissed = s.message_id === original?.id
      ? owedDismissed
      : wasDismissed(s.message_id, s.trigger_ts, s.nid, s.updated_at);
    const owed = original && original.ts > read && !owedDismissed && now < soundUntil && allowed(original.addressed) &&
      !trigger.list && !trigger.quiet && level !== 'quiet' && (level !== 'digest' || owedForced) &&
      (!watched || owedForced) ? original : undefined;
    const previewForced = !!s.forced && (!chat || level !== 'digest' || delivery.chatForced(tag, s.message_id, level));
    const preview = (phone(r) || s.band === 'push') && s.trigger_ts > read && !previewDismissed && now < previewSource.until &&
      (s.band === 'digest' || (!previewSource.list && (level !== 'digest' || previewForced))) &&
      allowed(!!s.addressed) && (!watched || previewForced);
    const id = preview ? s.message_id : owed?.id;
    if (!id) return this.drop(job);
    const nid = preview ? s.nid : owed!.nid;
    const through = this.through(tag, job.up_to);
    const group = delivery.gather(tag, id, preview ? s.band : 'push', through);
    const words = group && delivery.words(tag, id, group);
    if (!group || !words) return this.drop(job);
    const look = chat ? store.notifyLook(tag, id) : { network: mail ? 'email' : 'notice', icon: group.sender.icon };
    const desk = phone(r) && this.atDesk(now);
    if (owed && desk) {
      store.db.query(`UPDATE notify_state SET desk_muted_ts = ?, desk_muted_revision = ?, desk_muted_id = ?,
        desk_muted_addressed = ?, desk_muted_forced = ?, desk_muted_nid = ?, handoff_retry_at = NULL WHERE tag = ?
        AND (desk_muted_ts IS NULL OR desk_muted_ts <= ? OR
          (desk_muted_revision <= ? AND desk_muted_addressed <= ? AND desk_muted_forced <= ?))`)
        .run(owed.ts, owed.revision, owed.id, +owed.addressed, +owed.forced, owed.nid, tag,
          Math.max(read, now - STALE_SOUND_MS), owed.revision, +owed.addressed, +owed.forced);
    }
    const sound = !!owed && !desk;
    const aged = (original || s.band === 'push') && now >= (original?.ts ?? s.trigger_ts) + STALE_SOUND_MS;
    const quiet = !!job.quiet_only || !!aged || level === 'quiet' || !!previewSource.quiet;
    if (job.sound && !sound) this.silence(r.id, tag, job.sound_revision, quiet);
    const top = store.one<{ top: string }>("SELECT top FROM active_notification WHERE target_id = '' AND tag = ?", tag)?.top;
    const list = s.band === 'digest' && (previewSource.list || level === 'digest');
    const tier = sound ? 'push' : list ? 'digest' : quiet ? 'quiet' : top === 'push' ? 'push'
      : top === 'quiet' && group.tier !== 'push' ? 'quiet' : group.tier ?? s.band;
    const ts = Math.max(group.lines.at(-1)?.ts ?? 0, through);
    const ref = chat ? server.replyFields(tag, id) : mail ? { mailThreadId: tag } : { noticeId: id, approvalChat: s.approval_chat ?? undefined };
    const extra = { ...ref, ...look, ...group, messageId: id, tier, level: tier === 'push' ? 'push' : 'quiet', alert: sound,
      ts, revision: job.revision, soundRevision: sound ? owed.revision : undefined,
      soundUntil: sound ? soundUntil : undefined,
      nid: nid ?? undefined, importance: s.importance ?? undefined };
    if (chat) addCopy(store, words.title, words.body, tag, id, extra);
    const until = preview ? previewSource.until : trigger.until;
    const reserve = phone(r) && !desk && (sound || (s.band === 'push' && !quiet && !!s.phone_sound_at));
    const sender = sound && owed.addressed
      ? (owed.id === id ? group.sender.key : delivery.gather(tag, owed.id)?.sender.key ?? null) : null;
    const undo = push.browsers.dispatch(r, tag, ts, now, job.revision);
    const release = reserve ? delivery.reservePhone(tag, now, sender) : undefined;
    let result: RelayResult & { device: string };
    try {
      result = await push.sendOne(r, words.title, words.body, tag, extra, ts, sound,
        ttl({ ...job, expires_at: Math.min(job.expires_at, until) }, now));
    } finally {
      release?.();
    }
    store.db.transaction(() => {
      // A renewal can move this row while the old endpoint is answering. A refusal there says nothing about its replacement.
      if (!result.ok && !result.uncertain) {
        undo?.(result.device);
        // A partial read may have cancelled this job while the optimistic row hid an older visible notification.
        if (!store.one('SELECT 1 FROM notify_job WHERE device = ? AND tag = ?', result.device, tag)) {
          this.recoverClear(result.device, tag, this.clock.now());
        }
      }
      if (result.replaced || (result.device !== job.device && !result.ok)) return;
      if (result.ok && reserve) {
        const updated = store.db.query(`UPDATE notify_state SET phone_sound_at = ?, phone_sender = COALESCE(?, phone_sender),
          phone_ping_at = CASE WHEN ? IS NULL THEN phone_ping_at ELSE ? END WHERE tag = ? AND read_ts < ?`)
          .run(now, sender, sender, now, tag, owed?.ts ?? s.trigger_ts);
        if (updated.changes) store.db.query("UPDATE active_notification SET phone_sound_at = ? WHERE target_id = '' AND tag = ?").run(now, tag);
      }
      this.finish({ ...job, device: result.device }, result);
      // Mobile browsers have no BrowserClears row. Record their accepted Sound for handoff too.
      if (result.ok && sound && phone(r) && store.one('SELECT 1 FROM push_subscription WHERE id = ?', result.device)) {
        store.db.query(`INSERT INTO active_notification (target_id, tag, ts, at, phone_sound_at, phone_sound_revision, revision)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(target_id, tag) DO UPDATE SET ts = MAX(ts, excluded.ts), at = MAX(at, excluded.at),
          revision = MAX(COALESCE(revision, 0), excluded.revision), phone_sound_at = MAX(COALESCE(phone_sound_at, 0), excluded.phone_sound_at),
          phone_sound_revision = MAX(COALESCE(phone_sound_revision, 0), excluded.phone_sound_revision)`)
          .run(result.device, tag, ts, now, owed.ts, owed.revision, job.revision);
      }
      if (result.ok && sound) {
        this.silence(result.device, tag, owed.revision);
        this.d.onSound(now);
      }
      if (nid) activity.sentOne(nid, { id: result.device, label: r.label, android: r.clears === 1, sounds: sound, ok: result.ok });
      // The read may have won the race with relay acceptance, before BrowserClears knew about this registration.
      if (result.ok && delivery.readThrough(tag, ts) >= ts) {
        this.read(tag);
        this.clear({ id: tag, upTo: ts }, this.clock.now(), result.device);
      }
    })();
  }
}
