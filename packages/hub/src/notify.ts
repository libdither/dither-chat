/**
 * Sending a decided message to the devices (docs/notifications.md, "One notification per conversation"): chat's,
 * mail's and notices'. main.ts makes one Notifier and hands it what it sends through.
 */
import type { ActivityStore } from './activity.ts';
import type { NotifyQueue } from './notify-queue.ts';
import type { Delivery } from './delivery.ts';
import type { Devices } from './devices.ts';
import type { MailNotice } from './mail/triage.ts';
import type { NoticeDelivery } from './notices/index.ts';
import type { PushService } from './push.ts';
import type { HubServer } from './server.ts';
import type { Store } from './store.ts';
import { arrivedCopy, fitArrived, PUSH_BYTES } from './arrived.ts';
import { jobFailed } from './errors.ts';
import { isFreshLive } from './latenews.ts';
import { pushPayload } from './webpush.ts';
import type { ComposedLook } from './activity.ts';

interface NotifierDeps {
  /** With messageView and conversationView, a message's push carries a copy of it (arrived.ts). */
  store: Pick<Store, 'notifyLook' | 'one'> & Partial<Pick<Store, 'messageView' | 'conversationView' | 'messages'>>;
  activity: Pick<ActivityStore, 'notification' | 'sent' | 'skipped'> & Partial<Pick<ActivityStore, 'composed'>>;
  devices: Pick<Devices, 'addressed' | 'quietOn'>;
  push: Pick<PushService, 'desktops' | 'notify'> & Partial<Pick<PushService, 'clear' | 'clearBrowsers' | 'refresh'>>;
  delivery: Pick<Delivery, 'listDue' | 'conversationDue' | 'plan'> & Partial<Pick<Delivery, 'inUse' | 'readTs' | 'gather' | 'refreshed' | 'defer' | 'refreshes'>>;
  server: Pick<HubServer, 'notify' | 'warm' | 'watched'> & Partial<Pick<HubServer, 'watchedOnPhone'>>;
  jobs?: Pick<NotifyQueue, 'enqueue' | 'wake' | 'read' | 'clearDevice'>;
  /** The computer comes first (Settings): a chat being read on a computer gets no push. Absent: it does. */
  computerFirst?: () => boolean;
  /** Skip live notifications for messages older than this (ms) when their timestamp is a real epoch time. */
  maxAgeMs?: number;
  /** Downgrade Sound ('push') alerts older than this (ms) to silent Show ('quiet') so reconnect catch-ups never buzz. */
  maxSoundAgeMs?: number;
  /** Reserve the interruption cost immediately. Release it on completion, cancellation or failure. */
  reserveSound?: (at: number) => () => void;
  /** A relay accepted a sounding push for at least one device (including desktop-only alerts). */
  onSound?: (at: number) => void;
  /** Clock for `maxAgeMs`; defaults to `Date.now`. */
  now?: () => number;
}

export type Tier = 'push' | 'quiet' | 'digest';

/** What the decision says about how a message's push may be held (notify.ts `Notifier.message`). */
export interface Hold {
  /** A rule of yours made it an alert (Always alert): it goes even to a chat being read on a computer. */
  rule?: boolean;
  /** A silent Conversation not in a DM and not about you (delivery.ts `capped`): at most one push per chat per ten minutes. */
  capped?: boolean;
  /** Softened from Sound to Show only because a computer is in use: keep phones silent, still show a toast on active desktops. */
  deskToast?: boolean;
}

/** The pictures a push names: the phone fetches each from the hub while it draws the notification. */
export function pictures(look: { icon?: string } | undefined, g: { conv?: { icon?: string }; sender?: { icon?: string }; icons?: Record<string, string> } | null): (string | undefined)[] {
  return [look?.icon, g?.conv?.icon, g?.sender?.icon, ...Object.values(g?.icons ?? {})];
}

/**
 * Whether a push sounds where it goes, as the devices read it (sw.js, the Android app): an alert's row, unless the hub
 * said this update is silent (delivery.ts `alert`). Kept with the notification for the scorecard's sounds a day.
 */
export function sounded(level: 'push' | 'quiet', extra: { tier?: unknown; alert?: unknown }): boolean {
  return level === 'push' && (extra.tier ?? 'push') === 'push' && extra.alert !== false;
}

/** What a notification looked like beside its title and body, kept for the Notification calibration page (activity.ts `composed`). */
export function lookOf(extra: Record<string, unknown>, tier: Tier): ComposedLook {
  const g = extra as { network?: unknown; icon?: unknown; count?: unknown; conv?: { title?: unknown; shape?: unknown }; lines?: { author?: unknown; body?: unknown; ts?: unknown }[]; keep?: unknown };
  const conv = g.conv && typeof g.conv.title === 'string' && (g.conv.shape === 'direct' || g.conv.shape === 'group' || g.conv.shape === 'channel') ? { title: g.conv.title, shape: g.conv.shape as 'direct' | 'group' | 'channel' } : undefined;
  const lines = Array.isArray(g.lines) ? g.lines.slice(-8).map((l) => ({ author: String(l.author ?? ''), body: String(l.body ?? '').slice(0, 300), ...(typeof l.ts === 'number' ? { ts: l.ts } : {}) })) : undefined;
  return {
    tier: ((extra.tier as Tier | undefined) ?? tier) as Tier,
    ...(typeof g.network === 'string' ? { network: g.network } : {}),
    // A picture inlined as data is left out: the page fetches the chat's picture itself.
    ...(typeof g.icon === 'string' && !g.icon.startsWith('data:') ? { icon: g.icon } : {}),
    ...(typeof g.count === 'number' ? { count: g.count } : {}),
    ...(conv ? { conv } : {}),
    ...(lines?.length ? { lines } : {}),
    ...(g.keep === true ? { keep: true } : {}),
  };
}

/** Room for the device id push.ts adds to each device's payload, when measuring what fits. */
const DEVICE_ROOM = 'x'.repeat(40);

/** Whether a delivered push actually sounded on at least one device (prefers per-device `to` results when present). */
function soundedDelivery(r: { accepted: number; to?: { ok?: boolean; sounds?: boolean }[] }, didSound: boolean): boolean {
  return r.to ? r.to.some((d) => d.ok && d.sounds) : r.accepted > 0 && didSound;
}

export class Notifier {
  /** Each push, once sent: for tests, which wait for it. */
  last: Promise<unknown> = Promise.resolve();

  constructor(private d: NotifierDeps) {}

  /** Read state can advance while the relay is accepting a push, before its per-device row is recorded. */
  private track(
    send: Promise<Awaited<ReturnType<PushService['notify']>> | null>,
    nid: string | null, at: number, sounds: boolean, id: string, ts: number | undefined,
  ) {
    const { activity, delivery, push } = this.d;
    const release = sounds ? this.d.reserveSound?.(at) : undefined;
    this.last = send.then(async (r) => {
      if (!r) return;
      if (nid) activity.sent(nid, r, sounds);
      if (soundedDelivery(r, sounds)) this.d.onSound?.(at);
      if (r.accepted > 0 && ts !== undefined && delivery.readTs && delivery.readTs(id) >= ts) {
        await Promise.all([push.clear?.(id, ts), push.clearBrowsers?.([{ id, upTo: ts }])]);
      }
    }).catch((e) => (console.error('push failed', e), jobFailed('push: request', e))).finally(release);
  }

  /** Driven by the hub's read sweep. Only otherwise eligible, capped Show messages get here. */
  async flushRefreshes(now = Date.now()) {
    const { push, delivery, devices, store, server } = this.d;
    const sent: Promise<void>[] = [];
    for (const row of delivery.refreshes?.(now) ?? []) {
      const { chat } = row;
      const read = delivery.readTs?.(chat) ?? 0;
      if (read >= row.ts || server.watchedOnPhone?.(chat) || ((this.d.computerFirst?.() ?? true) && server.watched(chat))) continue;
      if (!push.refresh || !store.messageView || !store.conversationView) continue;
      const copy = arrivedCopy(store as Required<NotifierDeps['store']>, chat, row.id);
      if (!copy || copy.message.triage?.decision !== 'quiet') continue;
      const group = delivery.gather?.(chat, row.id, 'quiet');
      if (!group?.lines.length || group.lines.at(-1)?.ts !== row.ts) continue;
      const payload = { conversationId: chat, messageId: row.id, seenMessageId: group.seenMessageId, ts: row.ts, alert: false, lines: group.lines };
      const arrived = fitArrived({ ...payload, refreshOf: Number.MAX_SAFE_INTEGER }, copy, PUSH_BYTES,
        () => store.messages?.(chat, { ts: row.ts, id: row.id }, 3).messages ?? []);
      const quiet = devices.quietOn(chat, devices.addressed(row.id));
      const refreshed = (device: string) => {
        // The original row may have been cleared with an older watermark while this update was in flight.
        if (this.d.jobs && (delivery.readTs?.(chat) ?? 0) >= row.ts)
          void this.d.jobs.clearDevice(device, chat, row.ts).catch(e => jobFailed('push: refresh clear', e));
      };
      sent.push(push.refresh(chat, row.ts, { ...payload, arrived: arrived ?? undefined }, quiet, now, read, refreshed).then(async accepted => {
        if (!accepted) return;
        delivery.refreshed?.(chat, row.ts);
        if ((delivery.readTs?.(chat) ?? 0) >= row.ts) {
          if (this.d.jobs) this.d.jobs.read(chat);
          else await push.clear?.(chat, row.ts);
        }
      }));
    }
    await Promise.all(sent);
  }

  /** The words and the moment it went out with, for where you saw it (docs/notifications.md). */
  private compose(nid: string, title: string, body: string, look: ComposedLook) {
    try {
      this.d.activity.composed?.(nid, { title, body, look, computerInUse: this.d.delivery.inUse ? this.d.delivery.inUse() : null });
    } catch (e) {
      jobFailed('push: compose', e);
    }
  }

  message(title: string, body: string, conversationId: string, messageId: string, reasons: string[], pushExtra: Record<string, unknown> = {}, kind: 'message' | 'held' = 'held', tier: Tier = 'push', importance: number | null = null, hold: Hold = {}): boolean {
    const ts = kind === 'message' ? this.d.store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ?', messageId)?.ts : undefined;
    return this.issue({ title, body, conversationId, messageId, reasons, pushExtra, kind, tier, importance, hold, ts });
  }

  mail(n: MailNotice): boolean {
    return this.issue({ ...n, conversationId: n.threadId, kind: 'mail', tier: n.level, hold: { rule: n.rule }, pushExtra: { mailThreadId: n.threadId } });
  }

  notice(n: NoticeDelivery): boolean {
    const ref = { noticeId: n.id, ...(n.approvalChat ? { approvalChat: n.approvalChat } : {}) };
    return this.issue({ ...n, conversationId: n.group, messageId: n.id, kind: 'notice', tier: n.level, hold: { rule: n.rule }, pushExtra: ref });
  }

  /** Plan the row before publishing the live event. Held reminders have no read watermark or delivery job. */
  private issue(n: {
    title: string; body: string; conversationId: string; messageId: string; reasons: string[]; pushExtra: Record<string, unknown>;
    kind: 'message' | 'held' | 'mail' | 'notice'; tier: Tier; importance: number | null; hold: Hold;
    ts?: number; addressed?: boolean; look?: MailNotice['look'] | NoticeDelivery['look'];
  }): boolean {
    const { store, activity, devices, push, delivery, server, jobs } = this.d;
    const { title, body, conversationId, messageId, reasons, pushExtra, kind, importance, hold, ts } = n;
    const now = (this.d.now ?? Date.now)();
    const held = kind === 'held';
    if (n.tier === 'digest' && !delivery.listDue(conversationId, now)) return false;
    const computerFirst = this.d.computerFirst?.() ?? true;
    if (!held) {
      // A notice gets its shown_ts only after planning. Check its own unread flag here.
      const read = kind === 'notice' ? store.one<{ unread: number }>('SELECT unread FROM notice WHERE id = ?', messageId)?.unread === 0
        : ts !== undefined && delivery.readTs && delivery.readTs(conversationId) >= ts;
      const stale = !!this.d.maxAgeMs && !isFreshLive(ts, now, this.d.maxAgeMs);
      const watched = !hold.rule && ((computerFirst && server.watched(conversationId)) || server.watchedOnPhone?.(conversationId));
      const why = read ? 'read' : stale ? 'stale' : watched ? 'watched' : hold.capped && !delivery.conversationDue(conversationId, now) ? 'capped' : null;
      if (why) {
        if (why === 'capped' && ts !== undefined) {
          delivery.defer?.(conversationId, messageId, ts, now);
          jobs?.wake();
        }
        activity.skipped({ messageId, conversationId, why });
        return false;
      }
    }
    const staleSound = !!this.d.maxSoundAgeMs && !isFreshLive(ts, now, this.d.maxSoundAgeMs);
    const downgraded = staleSound && n.tier === 'push';
    const tier = downgraded ? 'quiet' : n.tier;
    const addressed = n.addressed ?? (!held && devices.addressed(messageId));
    const quiet = devices.quietOn(conversationId, addressed);
    const planned = held ? null : delivery.plan(conversationId, messageId, tier, addressed, now, !!hold.rule, downgraded, !!jobs);
    if (!held && jobs && !planned) return false;
    const nid = activity.notification({ kind: held ? 'held' : 'message', messageId, conversationId, tier });
    const look = n.look ?? store.notifyLook(conversationId, held ? undefined : messageId);
    const pageLook = look.network === 'notice' ? {} : look;
    const keep = held ? { keep: true as const } : {};
    const desktopAlert = planned?.desktopAlert;
    const grouped = planned ? (({ desktopAlert: _, ...rest }) => rest)(planned) : null;
    const newest = grouped?.lines.at(-1)?.ts ?? ts;
    const pageShow = tier === 'push' || (!staleSound && !!hold.deskToast);
    const rowTier = grouped?.tier ?? tier;
    const level = tier === 'push' ? 'push' : 'quiet';
    const vote = held ? {} : { messageId, level: rowTier === 'push' ? 'push' : 'quiet', tier: rowTier, ...(importance !== null ? { importance } : {}) };
    const extra: Record<string, unknown> = { ...pushExtra, ...look, ...grouped, ...vote, ...keep, ...(nid ? { nid } : {}) };
    if (nid) this.compose(nid, title, body, lookOf(extra, tier));
    const live = () => server.notify({
      t: 'notify', messageId, conversationId, title, body, reasons, ...pageLook, ...keep,
      ...(kind === 'mail' || kind === 'notice' ? pushExtra : {}),
      ...(nid ? { nid } : {}), ...(quiet.length ? { quiet } : {}), ...(pageShow ? {} : { level: tier }),
      ...(newest !== undefined ? { ts: newest } : {}), ...((desktopAlert ?? grouped?.alert) === false ? { alert: false } : {}),
    });
    if (jobs && planned) {
      jobs.enqueue(conversationId, planned, quiet, nid, importance, pushExtra, title, body, live);
      return true;
    }
    live();

    // Direct dispatch for held reminders and standalone callers without a queue.
    if (kind === 'message') addCopy(store, title, body, conversationId, messageId, extra);
    const quietPhones = !planned && level === 'push' && computerFirst && !!delivery.inUse?.();
    const opts = desktopAlert !== undefined ? { desktopAlert } : quietPhones ? { quietPhones: true } : undefined;
    const send = server.warm(pictures(pageLook, grouped)).then(() => {
      const trigger = ts ?? newest;
      if (kind !== 'notice' && trigger !== undefined && delivery.readTs && delivery.readTs(conversationId) >= trigger) {
        activity.skipped({ messageId, conversationId, why: 'read' });
        return null;
      }
      const muted = devices.quietOn(conversationId, addressed);
      const skip = tier === 'push' ? muted : [...muted, ...push.desktops()];
      return push.notify(title, body, conversationId, extra, skip, level, opts);
    });
    this.track(send, nid, now, sounded(level, extra) || !!desktopAlert, conversationId, newest);
    return true;
  }
}

export function addCopy(store: NotifierDeps['store'], title: string, body: string, tag: string, id: string, extra: Record<string, unknown>) {
  if (!store.messageView || !store.conversationView) return;
  const copy = arrivedCopy(store as Required<NotifierDeps['store']>, tag, id);
  const arrived = copy && fitArrived(pushPayload(title, body, tag, { ...extra, device: DEVICE_ROOM }), copy, PUSH_BYTES,
    () => store.messages?.(tag, { ts: copy.message.ts, id }, 3).messages ?? []);
  if (arrived) extra.arrived = arrived;
}
