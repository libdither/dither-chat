/**
 * Read anywhere, gone everywhere (docs/notifications.md, "Read elsewhere, gone here"). Every few seconds the hub takes
 * the chats, mail threads and groups of notices read since it notified about them (delivery.ts `read`) off every
 * device: open pages hear it at once (`cleared`, which closes their notifications), the Android app gets a `{ clear }`
 * push for each, and a desktop browser gets one push for all it was alerted about, as its browser allows.
 *
 * A browser must show something for every push (`userVisibleOnly`), and a push that only closes a notification
 * shows nothing. While another of the app's notifications is still showing there, that costs nothing; otherwise:
 * - Chrome (an FCM endpoint) spends 2 points of a budget that earns 12/24 × engagement/100 an hour, at most 12 a day
 *   on a site used all the time. Spent, it shows its own "updated in the background" notification. So at most
 *   CHROME_COSTLY_PER_DAY of those in 24 hours (4 points: a site of engagement 33 earns that), and CHROME_PER_DAY
 *   clears in all, since "another is still showing" is the hub's guess (`active_notification` rows younger than SHOWING_MS).
 * - Firefox (Mozilla's push service) takes 1 from the subscription's quota; at 0 it drops the subscription without
 *   telling the site. A push that arrives while a tab of the site is open sets the quota to 16; the first push after a
 *   visit in its history sets it to min(16, round(8 * days since that visit ^ -0.8)). The hub cannot see a
 *   notification swiped away, nor which of its visits Firefox's history holds (a tab restored with the session is
 *   none), so every clear counts, and only a refill it is sure of resets the count: a push that reached the
 *   subscription while its page was in use (`refilled_at`). At most `firefoxAllowance` (8, fewer as that gets older)
 *   since then, and none before the first: the first push after the subscription is made sets the quota by its last
 *   visit in history, which may be days older than the page that made it (a tab restored with the session).
 * - Safari drops every subscription of a site after 3 pushes that show nothing, so it never gets one. Nor does any
 *   other push service, nor a phone's browser: only the Android app (`clears = 1`) clears a phone.
 *
 * Only what the hub sent there is cleared: what each clear-capable registration (Android or desktop browser) was sent
 * is kept in `active_notification` until it is cleared, tapped, swiped or three days old, and each browser clear in
 * `push_clear` for the caps.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { FORGET_MS, type Delivery, type Read } from './delivery.ts';
import type { PushService } from './push.ts';
import type { DeviceWord } from './activity.ts';

type Row = Record<string, any>;

/** A clear waits this long (seconds) at the push server for a browser that is away; after that a page start tidies up. */
export const CLEAR_TTL = 600;
/**
 * Desktop browser alerts expire at the push server after the same window as their clears: a laptop asleep for hours
 * does not wake up to a flood of stale alerts whose clears already expired. Phones keep the default 24-hour TTL.
 */
export const DESKTOP_ALERT_TTL = 600;
/**
 * One topic for every clear to a registration (topics are per subscription): a clear waiting at the push server is
 * replaced by the next, which carries everything the replaced one did (`carried`), so a browser that comes back gets
 * one push, not one per chat, and at most one of them costs anything.
 */
export const CLEAR_TOPIC = 'clear';
/** Clears to one Chrome in 24 hours, free or not. */
export const CHROME_PER_DAY = 6;
/** Of those, clears that close the last notification there, which spend Chrome's budget. */
export const CHROME_COSTLY_PER_DAY = 2;
/**
 * A notification sent longer ago than this no longer counts as still showing, for whether a clear is free: the system
 * may have let it go, or "clear all" closed it, and neither tells the hub. A clear can still close it for three days.
 */
export const SHOWING_MS = 4 * 3_600_000;
/** A clear carries at most this many notifications, its own first: well inside a push's 4 KB. */
const MAX_TAGS = 40;
/** Clears are kept this long for the caps: past it Firefox's allowance is 0 anyway. */
const KEEP_MS = 14 * 86_400_000;
const DAY = 86_400_000;
/** A page whose last stay ended this recently, and is not over, is open there (delivery.ts ACTIVE_MS). */
const IN_USE_MS = 2 * 60_000;
const PHONE = /android|iphone|ipad|\bios\b/i;
/** Activity events that mean a notification no longer shows on the device that sent them (sw.js `outcome`). */
const GONE = new Set(['tapped', 'dismissed', 'suppressed', 'replied', 'blocked']);

type Report = Pick<DeviceWord, 'event' | 'conversationId' | 'device' | 'messageId' | 'notificationId'>;

/** A late alert may show lines newer than its triggering message. Prefer what actually went to the device. */
function displayedTs(w: Report, one: (sql: string, id: string) => Row | null): number | 'keep' | undefined {
  if (w.notificationId) {
    const look = one('SELECT look FROM notification WHERE id = ?', w.notificationId)?.look;
    if (look) {
      try {
        const parsed = JSON.parse(look);
        if (parsed.keep === true) return 'keep';
        const ts = parsed.lines?.at(-1)?.ts;
        if (typeof ts === 'number') return ts;
      } catch {}
    }
  }
  if (w.messageId) return one('SELECT ts FROM message WHERE id = ?', w.messageId)?.ts;
}

type ClearRelay = 'chrome' | 'firefox';

/**
 * Chrome's push servers: FCM's own host, or the hosts Chrome now hands out (`jmt<N>.google.com`), which serve FCM's
 * legacy send path. Only that path on those: anything else under google.com is not a push endpoint.
 */
const CHROME_PUSH = (u: URL) => u.hostname === 'fcm.googleapis.com' || (/^[a-z0-9-]+\.google\.com$/.test(u.hostname) && u.pathname.startsWith('/fcm/send/') && u.port === '');

/** Which browser's rules a registration's clears follow; null: it never gets one. */
export function clearRelay(endpoint: string, label: string | null | undefined): ClearRelay | null {
  if (PHONE.test(label ?? '') || /safari/i.test(label ?? '')) return null;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (CHROME_PUSH(u)) return 'chrome';
  if (/(^|\.)push\.services\.mozilla\.com$/.test(u.hostname)) return 'firefox';
  return null;
}

/** Clears Firefox may take since a visit this many days ago: at least one point of its quota is always left. */
export function firefoxAllowance(days: number): number {
  const quota = Math.min(16, Math.round(8 * Math.pow(Math.max(days, 1e-3), -0.8)));
  return Math.max(0, Math.min(8, quota - 1));
}

interface ClearPlan {
  /** What this clear closes: the reads it is for first, then what earlier clears within CLEAR_TTL carried. */
  tags: Read[];
  /** Another notification will still be showing there, as far as the hub knows. */
  free: boolean;
}

/** What each clear-capable registration (desktop browser or Android app) was sent, and browser clear caps (`active_notification`, `push_clear`). */
export class BrowserClears {
  /** Live connected-device check from open sockets (server.ts `hasDevice`): works even when the activity log is off. */
  liveDevice?: (device: string) => boolean;

  constructor(private db: Database) {}

  /** A push went to this registration (desktop browser or Android app): what it shows now, under this tag, up to `ts`. */
  shown(r: Row, tag: string, ts: number, now = Date.now(), revision?: number, pending = false) {
    if (r.clears !== 1 && !clearRelay(r.endpoint, r.label)) return;
    this.db.query(`INSERT INTO active_notification (target_id, tag, ts, at, revision, dispatching) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (target_id, tag) DO UPDATE SET ts = excluded.ts, at = excluded.at,
      revision = excluded.revision, dispatching = excluded.dispatching
      WHERE excluded.ts >= active_notification.ts AND COALESCE(excluded.revision >= active_notification.revision, 1)`)
      .run(r.id, tag, ts, now, revision ?? null, pending ? 1 : null);
  }

  /** Record a possible delivery before handing it to the relay. A crash may leave the answer unknown.
   * A definite refusal restores the preceding preview only if this request still owns the row. */
  dispatch(r: Row, tag: string, ts: number, now: number, revision: number) {
    if (r.clears !== 1 && !clearRelay(r.endpoint, r.label)) return;
    const old = this.db.query('SELECT ts, at, revision, dispatching FROM active_notification WHERE target_id = ? AND tag = ?')
      .get(r.id, tag) as Row | null;
    this.shown(r, tag, ts, now, revision, true);
    return (device: string) => {
      const match = 'WHERE target_id = ? AND tag = ? AND revision = ? AND dispatching = 1';
      if (old) this.db.query('UPDATE active_notification SET ts = ?, at = ?, revision = ?, dispatching = ? ' + match)
        .run(old.ts, old.at, old.revision, old.dispatching, device, tag, revision);
      else this.db.query('DELETE FROM active_notification ' + match).run(device, tag, revision);
    };
  }

  /** A kept notification (a reminder) took the place of what showed under this tag there: no read closes it. */
  replaced(r: Row, tag: string) {
    this.db.query('DELETE FROM active_notification WHERE target_id = ? AND tag = ?').run(r.id, tag);
  }

  /**
   * What a device said happened to a notification (activity.ts `noted`): tapped, swiped, replied to, or closed at once
   * because the app was in sight, it no longer shows there. `device` is the registration's id, or its page's.
   */
  noted(w: Report) {
    if (!GONE.has(w.event) || !w.conversationId || !w.device) return;
    // Delayed activity for an old row cannot retire its replacement. Legacy devices may send no timestamp.
    const shown = displayedTs(w, (sql, id) => this.db.query(sql).get(id) as Row | null);
    if (shown === 'keep') return;
    let through = shown ?? Number.MAX_SAFE_INTEGER;
    // A delayed disappearance of a silent row (e.g. Show B) must not retire an equal-timestamp Sound escalation.
    if (w.notificationId && typeof shown === 'number') {
      const n = this.db.query('SELECT rowid AS rid, sent_at, alert FROM notification WHERE id = ?').get(w.notificationId) as Row | null;
      if (n && n.alert !== 1) {
        const newerSound = this.db
          .query('SELECT 1 FROM notification WHERE conversation_id = ? AND id != ? AND alert = 1 AND (sent_at > ? OR (sent_at = ? AND rowid > ?)) LIMIT 1')
          .get(w.conversationId, w.notificationId, n.sent_at, n.sent_at, n.rid);
        if (newerSound) through -= 1;
      }
    }
    this.db
      .query(`DELETE FROM active_notification WHERE tag = ? AND ts <= ? AND target_id != '' AND (target_id = ? OR target_id IN (SELECT id FROM push_subscription WHERE device = ?))`)
      .run(w.conversationId, through, w.device, w.device);
  }

  /**
   * The clear this registration should get for these reads, or null: nothing of them shows there, its cap is spent, or
   * its page is open (`inUse`). An open page closes them itself, on the hub's `cleared` or on its own read, so they are
   * no longer counted as showing there: most reads at a computer are made in its open page, and would otherwise spend
   * the cap that is there for reads on another device.
   */
  plan(r: Row, reads: Read[], now = Date.now()): ClearPlan | null {
    if (r.clears === 1) return null;
    const relay = clearRelay(r.endpoint, r.label);
    if (!relay) return null;
    const shown = this.db.query('SELECT tag, ts, at, revision, dispatching FROM active_notification WHERE target_id = ? AND at > ?').all(r.id, now - FORGET_MS) as { tag: string; ts: number; at: number; revision: number | null; dispatching: number | null }[];
    const own = reads.filter((x) => shown.some((s) => s.tag === x.id && s.ts <= x.upTo && (!x.revision || !s.revision || s.revision <= x.revision)));
    if (!own.length) return null;
    if (this.inUse(r, now)) {
      this.forget(r.id, own);
      return null;
    }
    const latest = new Map<string, Read>();
    for (const read of [...own, ...this.carried(r.id, now)]) {
      const prior = latest.get(read.id);
      if (!prior) {
        if (latest.size < MAX_TAGS) latest.set(read.id, read);
      } else if (read.revision && prior.revision && read.revision !== prior.revision) {
        // A newly unread mail or notice may move the timestamp backwards.
        if (read.revision > prior.revision) latest.set(read.id, read);
      } else if (read.upTo > prior.upTo || (read.upTo === prior.upTo && read.revision)) latest.set(read.id, read);
    }
    const tags = [...latest.values()];
    // A pending send might never arrive. It cannot make another browser clear free.
    const free = shown.some((s) => !s.dispatching && s.at > now - SHOWING_MS && s.ts > (latest.get(s.tag)?.upTo ?? -Infinity));
    return this.allowed(r, relay, free, now) ? { tags, free } : null;
  }

  /**
   * A push reached this registration (push.ts `deliver`). With its page in use, Firefox's tab is open, so Firefox has
   * just set the subscription's quota back to 16: the count of its clears starts again from here (`allowed`).
   */
  reached(r: Row, now = Date.now()) {
    if (r.clears === 1 || clearRelay(r.endpoint, r.label) !== 'firefox' || !this.inUse(r, now)) return;
    this.db.query('UPDATE push_subscription SET refilled_at = ? WHERE id = ?').run(now, r.id);
  }

  /** Clears to this registration that may still be waiting at the push server: the next one takes their place. */
  private carried(sub: string, now: number): Read[] {
    const rows = this.db.query('SELECT tags FROM push_clear WHERE sub_id = ? AND at > ? ORDER BY at DESC').all(sub, now - CLEAR_TTL * 1000) as Row[];
    return rows.flatMap((x) => JSON.parse(x.tags) as Read[]);
  }

  /** The device's latest stay in the app (activity.ts visits), along the index visit_device. */
  private lastVisit(r: Row): { start: number; end: number; closed: number; exit: string | null } | null {
    if (!r.device) return null;
    return this.db.query('SELECT start_at AS start, end_at AS end, closed, exit FROM visit WHERE device = ? ORDER BY start_at DESC LIMIT 1').get(r.device) as { start: number; end: number; closed: number; exit: string | null } | null;
  }

  /** Its page is open (live socket, or an unclosed/non-exited visit in the last two minutes). */
  private inUse(r: Row, now: number): boolean {
    if (r.device && this.liveDevice?.(r.device)) return true;
    const v = this.lastVisit(r);
    return !!v && !v.closed && !v.exit && v.end >= now - IN_USE_MS;
  }

  forget(sub: string, reads: Read[]) {
    for (const t of reads) this.db.query(`DELETE FROM active_notification WHERE target_id = ? AND tag = ? AND ts <= ?
      AND COALESCE(revision <= ?, 1)`).run(sub, t.id, t.upTo, t.revision ?? null);
  }

  forgetSub(sub: string) {
    this.db.query('DELETE FROM active_notification WHERE target_id = ?').run(sub);
  }

  /**
   * Chrome: CHROME_PER_DAY in 24 hours, of them CHROME_COSTLY_PER_DAY that close the last notification there.
   * Firefox: every clear since the last refill the hub is sure of, within `firefoxAllowance` of its age; none until
   * the first. Not since the device's last visit, nor since the subscription was made: a visit Firefox's history does
   * not hold (a tab restored with the session) sets nothing back, and one it does hold sets the quota by days since
   * that visit, which only lowers the allowance of an older refill.
   */
  private allowed(r: Row, relay: ClearRelay, free: boolean, now: number): boolean {
    const count = (since: number, costly: boolean) => (this.db.query(`SELECT COUNT(*) AS n FROM push_clear WHERE sub_id = ? AND at > ?${costly ? ' AND free = 0' : ''}`).get(r.id, since) as Row).n as number;
    if (relay === 'chrome') return count(now - DAY, false) < CHROME_PER_DAY && (free || count(now - DAY, true) < CHROME_COSTLY_PER_DAY);
    const since = r.refilled_at as number | null;
    return !!since && count(since, false) < firefoxAllowance((now - since) / DAY);
  }

  /** Counted before it goes, so a slow push server cannot let two clears past one cap; `undo` if it was not taken. */
  sending(sub: string, plan: ClearPlan, now = Date.now()): { done(): void; undo(): void } {
    const id = this.db.query('INSERT INTO push_clear (sub_id, at, free, tags) VALUES (?, ?, ?, ?)').run(sub, now, plan.free ? 1 : 0, JSON.stringify(plan.tags)).lastInsertRowid;
    return {
      done: () => {
        // The reservation moves with the subscription even while this clear is in flight.
        const current = this.db.query('SELECT sub_id FROM push_clear WHERE rowid = ?').get(id) as Row | null;
        if (current) this.forget(current.sub_id, plan.tags);
      },
      undo: () => void this.db.query('DELETE FROM push_clear WHERE rowid = ?').run(id),
    };
  }

  prune(now = Date.now()) {
    this.db.query(`DELETE FROM active_notification WHERE at <= ? OR (target_id != '' AND target_id NOT IN (SELECT id FROM push_subscription))`).run(now - FORGET_MS);
    this.db.query('DELETE FROM push_clear WHERE at <= ?').run(now - KEEP_MS);
  }
}

/**
 * One round (main.ts, every five seconds): open pages, the Android app and desktop browsers lose the notifications of
 * what was read. Resolves once every push has been answered; a failed one goes to `failed`.
 */
export function clearRead(
  d: {
    delivery: Pick<Delivery, 'read'>;
    push: Pick<PushService, 'clear' | 'clearBrowsers'>;
    /** To open pages, with the next flush (store.ts `dirty.extra`). */
    live: (ev: P.ClientEvent) => void;
    failed: (e: unknown) => void;
  },
  now = Date.now(),
): Promise<unknown> {
  const reads = d.delivery.read(now);
  if (!reads.length) return Promise.resolve();
  // Of the moment, like typing: a page that was away tidies up when it comes back (web state.ts). `upTo`, as in a
  // clear push: an alert that reached the device after the read stays.
  d.live({ t: 'cleared', reads: reads.map((r) => ({ id: r.id, upTo: r.upTo })) });
  return Promise.all([...reads.map((r) => d.push.clear(r.id, r.upTo, now).catch(d.failed)), d.push.clearBrowsers(reads, now).catch(d.failed)]);
}

/**
 * A clear-capable device just reported `shown` for a notification whose conversation is already read past that message
 * (for example, an earlier clear push arrived before the message push on a sleeping phone, or an older APK lacked
 * client-side clear ordering). Re-send a targeted clear to that device so the stale notification leaves its shade.
 */
export function clearLateShown(
  d: {
    store: { one: <T = Record<string, any>>(sql: string, ...args: any[]) => T | null };
    delivery: Pick<Delivery, 'readTs'>;
    push: Pick<PushService, 'clearDevice'>;
    failed: (e: unknown) => void;
  },
  w: Pick<DeviceWord, 'event' | 'notificationId' | 'conversationId' | 'messageId' | 'kind' | 'device'>,
): Promise<boolean> {
  if (w.event !== 'shown' || w.kind !== 'message' || !w.conversationId || !w.device) return Promise.resolve(false);
  const msgTs = displayedTs(w, (sql, id) => d.store.one<Row>(sql, id));
  if (typeof msgTs !== 'number') return Promise.resolve(false);
  if (d.delivery.readTs(w.conversationId) < msgTs) return Promise.resolve(false);
  return d.push.clearDevice(w.device, w.conversationId, msgTs).catch((e) => (d.failed(e), false));
}
