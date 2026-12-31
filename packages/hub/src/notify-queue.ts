import type { ActivityStore } from './activity.ts';
import { CLEAR_TTL, DESKTOP_ALERT_TTL } from './clears.ts';
import { ACTIVE_MS, FORGET_MS, type Delivery, type Grouped, type NotifyState, type Read } from './delivery.ts';
import type { Devices } from './devices.ts';
import { jobFailed } from './errors.ts';
import { isFreshLive, STALE_LIVE_MS, STALE_SOUND_MS } from './latenews.ts';
import { addCopy, lookOf, pictures } from './notify.ts';
import { phone, type PushService, type RelayResult } from './push.ts';
import type { HubServer } from './server.ts';
import type { Store } from './store.ts';
import type { TableRow } from './store/rows.generated.ts';

type Job = TableRow<'notify_job'>;
type Registration = TableRow<'push_subscription'>;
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
  now?: () => number;
}

/** Only SQLite owns outstanding work. The timer and running promise belong to this hub instance. */
export class NotifyQueue {
  private running = false;
  private timer?: Timer;
  private draining?: Promise<void>;
  private requested = false;
  private readonly now: () => number;

  constructor(private d: Dependencies) {
    this.now = d.now ?? Date.now;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.read();
    this.wake();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Called synchronously in the decision transaction. Only wake the relay loop after the writer returns. */
  enqueue(tag: string, group: Grouped, quiet: string[], nid: string | null, importance: number | null,
    extra: Record<string, unknown>, title: string, body: string) {
    const { store, delivery, push } = this.d;
    store.db.query('UPDATE notify_state SET nid = ?, importance = ?, approval_chat = ? WHERE tag = ?')
      .run(nid, importance, typeof extra.approvalChat === 'string' ? extra.approvalChat : null, tag);
    const s = delivery.state(tag)!;
    this.plan(s, quiet, group.alert, group.desktopAlert ?? group.alert, s.updated_at);
    if (push.topic) queueMicrotask(() => {
      if (!this.running || delivery.state(tag)?.revision !== s.revision || delivery.readTs(tag) >= s.trigger_ts) return;
      void push.toTopic(title, body, tag, group.alert ? 'push' : 'quiet', extra.noticeId ? '#/notices/' + extra.noticeId : undefined);
    });
    this.wake();
  }

  private plan(s: NotifyState, quiet: string[], phoneAlert: boolean, desktopAlert: boolean, now: number, handoff?: { ts: number; revision: number }) {
    const { store } = this.d;
    for (const r of store.raw<Registration>('SELECT * FROM push_subscription')) {
      const mobile = phone(r);
      if (handoff && (!mobile || store.one(
        'SELECT 1 FROM active_notification WHERE target_id = ? AND tag = ? AND phone_sound_at >= ?', r.id, s.tag, handoff.ts))) continue;
      const prev = store.one<Job>('SELECT * FROM notify_job WHERE device = ? AND tag = ?', r.id, s.tag);
      const carry = prev?.action === 'send' && prev.sound && prev.expires_at > now && prev.sound_ts !== null &&
        prev.sound_ts > s.read_ts && now - prev.sound_ts < STALE_SOUND_MS;
      if (quiet.includes(r.device || r.id) || (!mobile && s.band !== 'push' && !carry)) {
        if (prev?.action === 'send') this.drop(prev);
        continue;
      }
      const alert = mobile ? phoneAlert : desktopAlert;
      const soundTs = alert ? handoff?.ts ?? s.trigger_ts : carry ? prev.sound_ts : null;
      const soundRevision = alert ? handoff?.revision ?? s.revision : carry ? prev.sound_revision : null;
      const expires = now + (mobile ? STALE_LIVE_MS : DESKTOP_ALERT_TTL * 1000);
      store.db.query(`INSERT OR REPLACE INTO notify_job
        (device, tag, revision, action, sound, sound_ts, sound_revision, up_to, not_before, expires_at, created_at)
        VALUES (?, ?, ?, 'send', ?, ?, ?, ?, ?, ?, ?)`)
        .run(r.id, s.tag, s.revision, +(soundTs !== null), soundTs, soundRevision, s.newest_ts, now, expires, now);
    }
  }

  /** Mark the read, cancel outstanding sends and queue targeted clears in the same transaction. */
  read(tag?: string) {
    const { store, delivery } = this.d;
    const now = this.now();
    const reads = store.db.transaction(() => {
      const reads = delivery.read(now, tag);
      for (const read of reads) this.clear(read, now);
      if (reads.length) this.d.push.browsers.prune(now);
      return reads;
    })();
    if (reads.length) {
      store.dirty.extra.push({ t: 'cleared', reads });
      this.wake();
    }
  }

  /** Android can report a stale row even after its original clear was accepted. */
  async clearDevice(device: string, tag: string, upTo: number) {
    const { store, push } = this.d;
    const now = this.now();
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

  private clear({ id, upTo }: Read, now: number, device: string | null = null) {
    const { store } = this.d;
    store.db.query(`INSERT INTO notify_job (device, tag, revision, action, sound, up_to, not_before, expires_at, created_at)
      SELECT p.id, a.tag, COALESCE(s.revision, 0), 'clear', 0, ?, ?, ? + CASE WHEN p.clears = 1 THEN ? ELSE ? END, ?
      FROM active_notification a JOIN push_subscription p ON p.id = a.target_id LEFT JOIN notify_state s ON s.tag = a.tag
      WHERE a.tag = ? AND a.ts <= ? AND a.at > ? AND (? IS NULL OR p.id = ?)
      ON CONFLICT(device, tag) DO UPDATE SET revision = excluded.revision, action = 'clear', sound = 0, sound_ts = NULL,
        sound_revision = NULL, up_to = excluded.up_to, not_before = excluded.not_before, attempts = 0,
        expires_at = excluded.expires_at, created_at = excluded.created_at, last_error = NULL
      WHERE notify_job.up_to <= excluded.up_to AND (notify_job.action != 'clear' OR notify_job.up_to < excluded.up_to)`)
      .run(upTo, now, now, STALE_LIVE_MS, CLEAR_TTL * 1000, now, id, upTo, now - FORGET_MS, device, device);
  }

  /** A single trailing full update, even for phones without support for Android preview refreshes. */
  private flush(s: NotifyState, now: number) {
    const { delivery, store, devices, activity } = this.d;
    store.db.query('UPDATE notify_state SET flush_at = NULL, refresh_at = NULL WHERE tag = ?').run(s.tag);
    const id = s.flush_id;
    if (!id || !s.flush_ts || s.flush_ts <= Math.max(s.newest_ts, delivery.readTs(s.tag)) || this.watched(s.tag)) return;
    const m = store.one<{ score: number | null }>(
      "SELECT score FROM triage JOIN message ON message.id = message_id WHERE message_id = ? AND deleted = 0 AND decision = 'quiet'", id);
    if (!m || !isFreshLive(s.flush_ts, now)) return;
    const addressed = devices.addressed(id);
    const group = delivery.plan(s.tag, id, 'quiet', addressed, now);
    if (!group) return;
    const words = delivery.words(s.tag, id, group)!;
    const nid = activity.notification({ kind: 'message', messageId: id, conversationId: s.tag }, now);
    const look = store.notifyLook(s.tag, id);
    if (nid) activity.composed(nid, { title: words.title, body: words.body, look: lookOf({ ...group, ...look }, 'quiet'), computerInUse: delivery.inUse(now) });
    this.enqueue(s.tag, group, devices.quietOn(s.tag, addressed), nid, m.score, {}, words.title, words.body);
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
    db.query('DELETE FROM notify_job WHERE expires_at <= ?').run(now);
    for (const s of store.raw<NotifyState>('SELECT * FROM notify_state WHERE flush_at <= ?', now)) this.flush(s, now);
    for (const s of store.raw<NotifyState>('SELECT * FROM notify_state WHERE desk_muted_ts IS NOT NULL')) {
      const ts = s.desk_muted_ts!;
      const fresh = now - ts < STALE_SOUND_MS && delivery.readTs(s.tag) < ts;
      if (fresh && this.atDesk(now)) continue;
      db.query('UPDATE notify_state SET desk_muted_ts = NULL, desk_muted_revision = NULL WHERE tag = ?').run(s.tag);
      if (!fresh || !s.message_id) continue;
      db.query('UPDATE notify_state SET revision = revision + 1, phone_sound_at = ? WHERE tag = ?').run(now, s.tag);
      db.query("UPDATE active_notification SET phone_sound_at = ? WHERE target_id = '' AND tag = ?").run(now, s.tag);
      // Presence can change between two phones' attempts. Keep the original Sound identity across handoff.
      this.plan(delivery.state(s.tag)!, devices.quietOn(s.tag, !!s.addressed), true, false, now, { ts, revision: s.desk_muted_revision! });
    }
  }

  /** Microtasks coalesce enqueues from one write. There is no polling when the queue is empty. */
  wake(): Promise<void> | undefined {
    if (!this.running) return;
    this.requested = true;
    if (this.draining) return this.draining;
    clearTimeout(this.timer);
    this.draining = Promise.resolve().then(() => this.drain()).catch(e => {
      jobFailed('notification queue', e);
      if (this.running) this.timer = setTimeout(() => this.wake(), 5000);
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
      const now = this.now();
      store.db.transaction(() => this.reconcile(now))();
      const due = store.raw<Job>('SELECT * FROM notify_job WHERE not_before <= ? ORDER BY not_before LIMIT ?', now, PARALLEL);
      if (!due.length) {
        const { at, muted } = store.one<{ at: number | null; muted: number | null }>(`
          SELECT MIN(at) AS at, (SELECT MIN(desk_muted_ts) FROM notify_state WHERE desk_muted_ts IS NOT NULL) AS muted
          FROM (SELECT MIN(not_before) AS at FROM notify_job UNION ALL SELECT MIN(flush_at) FROM notify_state WHERE flush_at IS NOT NULL)`)!;
        let next = at ?? Infinity;
        if (muted !== null) {
          const idle = Math.max(this.d.server.desktopIdleAt?.(now) ?? now, this.d.delivery.visitIdleAt(now));
          next = Math.min(next, muted + STALE_SOUND_MS, idle > now ? idle : now + ACTIVE_MS);
        }
        if (Number.isFinite(next)) this.timer = setTimeout(() => {
          this.d.delivery.presenceChanged();
          this.wake();
        }, Math.max(1, next - this.now()));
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

  private drop(job: Job) {
    this.d.store.db.query('DELETE FROM notify_job WHERE device = ? AND tag = ? AND revision = ? AND action = ? AND up_to = ?')
      .run(job.device, job.tag, job.revision, job.action, job.up_to);
  }

  private finish(job: Job, result: RelayResult) {
    const now = this.now();
    if (result.ok || result.permanent || now >= job.expires_at) return this.drop(job);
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
    const reads = jobs.map(j => ({ id: j.tag, upTo: j.up_to }));
    const batch = await push.clearBatch(r, reads, now, ttl(job, now));
    if (batch && batch.result.device !== job.device && !batch.result.ok) return;
    if (!this.running) return;
    for (const j of jobs) {
      if (!batch) this.drop(j);
      else if (batch.tags.some(t => t.id === j.tag && t.upTo >= j.up_to)) {
        this.finish({ ...j, device: batch.result.device }, batch.result);
      }
    }
  }

  private async send(job: Job) {
    const { delivery, store, devices, server, push, activity } = this.d;
    const { tag } = job;
    const s = delivery.state(tag);
    if (!s?.message_id) return this.drop(job);
    const id = s.message_id;
    const mail = tag.startsWith('mth_');
    const notice = tag.startsWith('ntg_');
    const chat = !mail && !notice;
    const initial = delivery.gather(tag, id, s.band, s.newest_ts);
    if (!initial) return this.drop(job);
    const look = chat ? store.notifyLook(tag, id) : { network: mail ? 'email' : 'notice', icon: initial.sender.icon };
    await server.warm(pictures(look, initial));
    if (!this.running) return;
    const now = this.now();
    if (!store.one("SELECT 1 FROM notify_job WHERE device = ? AND tag = ? AND revision = ? AND action = 'send'", job.device, tag, job.revision)) return;
    const r = store.one<Registration>('SELECT * FROM push_subscription WHERE id = ?', job.device);
    const read = Math.max(s.read_ts, delivery.readTs(tag));
    if (read >= s.trigger_ts) {
      this.read(tag);
      return this.drop(job);
    }
    if (!r || now >= job.expires_at || (!s.forced && this.watched(tag)) || devices.quietOn(tag, !!s.addressed).includes(r.device || r.id)) return this.drop(job);
    if (notice && !store.one('SELECT 1 FROM notice WHERE id = ? AND unread = 1', id)) return this.drop(job);
    const group = delivery.gather(tag, id, s.band, s.newest_ts);
    const words = group && delivery.words(tag, id, group);
    if (!group || !words) return this.drop(job);
    let sound = !!job.sound && job.sound_ts !== null && job.sound_ts > read && now - job.sound_ts < STALE_SOUND_MS;
    if (sound && phone(r) && this.atDesk(now)) {
      store.db.query(`UPDATE notify_state SET desk_muted_ts = ?, desk_muted_revision = ?
        WHERE tag = ? AND (desk_muted_ts IS NULL OR desk_muted_ts <= ?)`).run(job.sound_ts, job.sound_revision, tag, job.sound_ts);
      sound = false;
    }
    if (job.sound && !sound) store.db.query('UPDATE notify_job SET sound = 0, sound_ts = NULL, sound_revision = NULL WHERE device = ? AND tag = ?').run(r.id, tag);
    const top = store.one<{ top: string }>("SELECT top FROM active_notification WHERE target_id = '' AND tag = ?", tag)?.top;
    const tier = sound || top === 'push' ? 'push' : top === 'quiet' && group.tier !== 'push' ? 'quiet' : group.tier ?? s.band;
    const ref = chat ? server.replyFields(tag, id) : mail ? { mailThreadId: tag } : { noticeId: id, approvalChat: s.approval_chat ?? undefined };
    const extra = { ...ref, ...look, ...group, messageId: id, tier, level: tier === 'push' ? 'push' : 'quiet', alert: sound,
      ts: s.newest_ts, revision: job.revision, soundRevision: sound ? job.sound_revision : undefined,
      soundUntil: sound ? job.sound_ts! + STALE_SOUND_MS : undefined,
      nid: s.nid ?? undefined, importance: s.importance ?? undefined };
    if (chat) addCopy(store, words.title, words.body, tag, id, extra);
    const result = await push.sendOne(r, words.title, words.body, tag, extra, s.newest_ts, sound, ttl(job, now));
    if (!this.running) return;
    store.db.transaction(() => {
      // A renewal can move this row while the old endpoint is answering. A refusal there says nothing about its replacement.
      if (result.device !== job.device && !result.ok) return;
      this.finish({ ...job, device: result.device }, result);
      if (result.ok && sound) {
        if (phone(r)) store.db.query(`UPDATE active_notification SET phone_sound_at = MAX(COALESCE(phone_sound_at, 0), ?)
          WHERE target_id = ? AND tag = ?`).run(job.sound_ts, result.device, tag);
        store.db.query(`UPDATE notify_job SET sound = 0, sound_ts = NULL, sound_revision = NULL
          WHERE device = ? AND tag = ? AND sound_revision = ?`).run(result.device, tag, job.sound_revision);
        this.d.onSound(now);
      }
      if (s.nid) activity.sentOne(s.nid, { id: result.device, label: r.label, android: r.clears === 1, sounds: sound, ok: result.ok });
      // The read may have won the race with relay acceptance, before BrowserClears knew about this registration.
      if (result.ok && delivery.readTs(tag) >= s.newest_ts) {
        this.read(tag);
        this.clear({ id: tag, upTo: s.newest_ts }, this.now(), result.device);
      }
    })();
  }
}
