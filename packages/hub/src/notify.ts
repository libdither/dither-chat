/**
 * Sending a decided message to the devices (docs/notifications.md, "One notification per conversation"): chat's,
 * mail's and notices'. main.ts makes one Notifier and hands it what it sends through.
 */
import type { ActivityStore } from './activity.ts';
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
  delivery: Pick<Delivery, 'listDue' | 'conversationDue' | 'plan'> & Partial<Pick<Delivery, 'inUse' | 'readTs' | 'gather' | 'refreshed'>>;
  server: Pick<HubServer, 'notify' | 'warm' | 'watched'> & Partial<Pick<HubServer, 'watchedOnPhone'>>;
  /** The computer comes first (Settings): a chat being read on a computer gets no push. Absent: it does. */
  computerFirst?: () => boolean;
  /** Skip live notifications for messages older than this (ms) when their timestamp is a real epoch time. */
  maxAgeMs?: number;
  /** Downgrade non-rule Sound ('push') alerts older than this (ms) to silent Show ('quiet') so reconnect catch-ups never buzz. */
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
function pictures(look: { icon?: string } | undefined, g: { conv?: { icon?: string }; sender?: { icon?: string }; icons?: Record<string, string> } | null): (string | undefined)[] {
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
function lookOf(extra: Record<string, unknown>, tier: Tier): ComposedLook {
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

  // One pending update per conversation. Collect follow-ups for the first five
  // seconds, then send at most twice a minute, independently of the alert clocks.
  private refreshes = new Map<string, { id: string; ts: number; due: number; next: number }>();

  private queueRefresh(chat: string, id: string, ts: number, now: number) {
    const prev = this.refreshes.get(chat);
    if (prev && prev.ts >= ts) return;
    const next = prev?.next ?? 0;
    this.refreshes.set(chat, { id, ts, due: Math.max(next, prev?.due || now + 5_000), next });
  }

  /** Driven by the hub's read sweep. Only otherwise eligible, capped Show messages get here. */
  async flushRefreshes(now = Date.now()) {
    const { push, delivery, devices, store, server } = this.d;
    const sent: Promise<void>[] = [];
    for (const [chat, row] of this.refreshes) {
      if (!row.due && now >= row.next) this.refreshes.delete(chat);
      if (!row.due || now < row.due) continue;
      row.due = 0;
      row.next = now + 30_000;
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
      sent.push(push.refresh(chat, row.ts, { ...payload, arrived: arrived ?? undefined }, quiet, now, read).then(async accepted => {
        if (!accepted) return;
        delivery.refreshed?.(chat, row.ts);
        if ((delivery.readTs?.(chat) ?? 0) >= row.ts) await push.clear?.(chat, row.ts);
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

  /**
   * A sound ('push') goes everywhere and sounds. A silent show ('quiet') and a list row ('digest', for mail and
   * notices) go only to phones, silently, and to open pages as an entry in the list rather than a notification
   * (docs/notifications.md). A message's push carries its tier, its score and its id, so the row can be sorted and
   * marked from where it shows. Each one gets an id the devices see (`nid`), so what they say happened to it lands in
   * the activity log.
   *
   * A held one (a reminder you set on a network, the summary when quiet hours end) carries `keep`: it shows no
   * message's time, and no read closes it, only a tap or a swipe (docs/notifications.md, "Read elsewhere, gone here").
   *
   * A message's push is not sent at all, and the skip is logged (`push_skip`), when its chat is open at its newest
   * message on a computer in use (server.ts `watched`), unless a rule of yours made it an alert; or when it is a
   * capped silent show (`hold.capped`) and its chat had a push in the last ten minutes. Its line goes with the chat's
   * next push.
   */
  message(title: string, body: string, conversationId: string, messageId: string, reasons: string[], pushExtra: Record<string, unknown> = {}, kind: 'message' | 'held' = 'held', tier: Tier = 'push', importance: number | null = null, hold: Hold = {}): boolean {
    const { store, activity, devices, push, delivery, server } = this.d;
    // A chat's row in the list is brought up to date now and then, not with every message.
    if (tier === 'digest' && !delivery.listDue(conversationId)) return false;
    const now = (this.d.now ?? Date.now)();
    let msgTs: number | undefined;
    let staleSound = false;
    let downgraded = false;
    if (kind === 'message') {
      msgTs = store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ?', messageId)?.ts;
      const alreadyRead = typeof msgTs === 'number' && delivery.readTs ? delivery.readTs(conversationId) >= msgTs : false;
      const stale = this.d.maxAgeMs != null && this.d.maxAgeMs > 0 && typeof msgTs === 'number' && !isFreshLive(msgTs, now, this.d.maxAgeMs);
      const watchedHere = ((this.d.computerFirst?.() ?? true) && server.watched(conversationId)) || !!server.watchedOnPhone?.(conversationId);
      const skip = alreadyRead ? 'read' : stale ? 'stale' : !hold.rule && watchedHere ? 'watched' : hold.capped && !delivery.conversationDue(conversationId) ? 'capped' : null;
      if (skip) {
        if (skip === 'capped' && tier === 'quiet' && msgTs !== undefined) this.queueRefresh(conversationId, messageId, msgTs, now);
        activity.skipped({ messageId, conversationId, why: skip });
        return false;
      }
      staleSound = !hold.rule && this.d.maxSoundAgeMs != null && this.d.maxSoundAgeMs > 0 && typeof msgTs === 'number' && !isFreshLive(msgTs, now, this.d.maxSoundAgeMs);
      if (staleSound && tier === 'push') {
        tier = 'quiet';
        downgraded = true;
      }
    }
    this.refreshes.delete(conversationId);
    const nid = activity.notification({ kind, messageId, conversationId });
    // Devices whose own rules keep this off them: their push is not sent, and their open pages show no toast.
    const addressed = kind === 'message' && devices.addressed(messageId);
    const quiet = devices.quietOn(conversationId, addressed);
    const level = tier === 'push' ? 'push' : 'quiet';
    const look = store.notifyLook(conversationId, kind === 'message' ? messageId : undefined);
    const keep = kind === 'held' ? { keep: true as const } : {};
    const pageShow = tier === 'push' || (!staleSound && !!hold.deskToast);
    const planned = kind === 'message' ? delivery.plan(conversationId, messageId, tier, addressed, now, !!hold.rule, downgraded) : null;
    const desktopAlert = planned?.desktopAlert;
    const grouped = planned ? (({ desktopAlert: _, ...rest }) => rest)(planned) : null;
    const ts = grouped?.lines.at(-1)?.ts;
    const pageAlert = grouped ? desktopAlert ?? grouped.alert : undefined;
    server.notify({
      t: 'notify',
      messageId,
      conversationId,
      title,
      body,
      reasons,
      ...look,
      ...keep,
      ...(nid ? { nid } : {}),
      ...(quiet.length ? { quiet } : {}),
      ...(pageShow ? {} : { level: tier }),
      ...(ts !== undefined ? { ts } : {}),
      ...(pageAlert === false ? { alert: false } : {}),
    });
    const vote = kind === 'message' ? { messageId, level, tier, ...(importance !== null ? { importance } : {}) } : {};
    // The row keeps the highest tier of what it shows (delivery.ts `Grouped.tier`); only this message's own tier sounds.
    if (grouped?.tier && kind === 'message') Object.assign(vote, { tier: grouped.tier, level: grouped.tier === 'push' ? 'push' : 'quiet' });
    const extra: Record<string, unknown> = { ...pushExtra, ...look, ...grouped, ...vote, ...keep, ...(nid ? { nid } : {}) };
    // A copy of the message, so the device shows it before it reaches the hub, where it fits (arrived.ts).
    const copy = kind === 'message' && store.messageView && store.conversationView ? arrivedCopy(store as Required<NotifierDeps['store']>, conversationId, messageId) : null;
    const arrived = copy && fitArrived(pushPayload(title, body, conversationId, { ...extra, device: DEVICE_ROOM }), copy, PUSH_BYTES,
      () => store.messages?.(conversationId, { ts: copy.message.ts, id: messageId }, 3).messages ?? []);
    if (arrived) extra.arrived = arrived;
    const sounds = sounded(level, extra);
    const didSound = sounds || !!desktopAlert;
    if (nid) this.compose(nid, title, body, lookOf(extra, tier));
    const quietPhones = !planned && level === 'push' && (this.d.computerFirst?.() ?? true) && !!delivery.inUse?.();
    const pushOpts = desktopAlert !== undefined ? { desktopAlert } : quietPhones ? { quietPhones: true } : undefined;
    const notifyTs = kind === 'message' ? (typeof ts === 'number' ? ts : msgTs) : undefined;
    // A read through the trigger cancels its late alert even if the row also shows newer messages.
    const triggerTs = msgTs ?? notifyTs;
    const isReadNow = () => typeof triggerTs === 'number' && !!delivery.readTs && delivery.readTs(conversationId) >= triggerTs;
    const send = server
      .warm(pictures(look, grouped))
      .then(async () => {
        // Re-check after warming avatars: a chat read while warm() waited needs no push at all.
        if (isReadNow()) {
          activity.skipped({ messageId, conversationId, why: 'read' });
          return null;
        }
        // A subscription or its rules may have changed while pictures loaded.
        const muted = devices.quietOn(conversationId, addressed);
        const skip = tier === 'push' ? muted : [...muted, ...push.desktops()];
        return pushOpts ? push.notify(title, body, conversationId, extra, skip, level, pushOpts) : push.notify(title, body, conversationId, extra, skip, level);
      });
    this.track(send, nid, now, didSound, conversationId, notifyTs);
    return true;
  }

  /**
   * Mail's notifications (mail/triage.ts), as chat's: an alert for mail from someone set to always alert, else a row
   * on the list (through the phone's list, as chat's); one notification per thread (delivery.ts), the devices whose
   * rules keep Email or that account off left out (devices.ts), marks from the notification itself. The push's
   * conversation is the thread, which the app and the worker open beside the inbox.
   */
  mail(n: MailNotice): boolean {
    const { activity, devices, push, delivery, server } = this.d;
    const now = (this.d.now ?? Date.now)();
    let tier: Tier = n.level;
    if (tier === 'digest' && !delivery.listDue(n.threadId)) return false;
    if (typeof n.ts === 'number' && delivery.readTs && delivery.readTs(n.threadId) >= n.ts) {
      activity.skipped({ messageId: n.messageId, conversationId: n.threadId, why: 'read' });
      return false;
    }
    if (this.d.maxAgeMs != null && this.d.maxAgeMs > 0 && typeof n.ts === 'number' && !isFreshLive(n.ts, now, this.d.maxAgeMs)) {
      activity.skipped({ messageId: n.messageId, conversationId: n.threadId, why: 'stale' });
      return false;
    }
    const watchedHere = ((this.d.computerFirst?.() ?? true) && server.watched(n.threadId)) || !!server.watchedOnPhone?.(n.threadId);
    if (!n.rule && watchedHere) {
      activity.skipped({ messageId: n.messageId, conversationId: n.threadId, why: 'watched' });
      return false;
    }
    const staleSound = !n.rule && this.d.maxSoundAgeMs != null && this.d.maxSoundAgeMs > 0 && typeof n.ts === 'number' && !isFreshLive(n.ts, now, this.d.maxSoundAgeMs);
    const downgraded = staleSound && tier === 'push';
    if (downgraded) tier = 'quiet';
    const nid = activity.notification({ kind: 'message', messageId: n.messageId, conversationId: n.threadId });
    const quiet = devices.quietOn(n.threadId, n.addressed);
    const level = tier === 'push' ? 'push' : 'quiet';
    const mail = { mailThreadId: n.threadId };
    const planned = delivery.plan(n.threadId, n.messageId, tier, n.addressed, now, !!n.rule, downgraded);
    const desktopAlert = planned?.desktopAlert;
    const grouped = planned ? (({ desktopAlert: _, ...rest }) => rest)(planned) : null;
    const ts = grouped?.lines.at(-1)?.ts;
    const pageAlert = grouped ? desktopAlert ?? grouped.alert : undefined;
    server.notify({
      t: 'notify',
      messageId: n.messageId,
      conversationId: n.threadId,
      title: n.title,
      body: n.body,
      reasons: n.reasons,
      ...n.look,
      ...mail,
      ...(nid ? { nid } : {}),
      ...(quiet.length ? { quiet } : {}),
      ...(tier !== 'push' ? { level: tier } : {}),
      ...(ts !== undefined ? { ts } : {}),
      ...(pageAlert === false ? { alert: false } : {}),
    });
    const rowTier = grouped?.tier ?? tier;
    const rowLevel = rowTier === 'push' ? 'push' : 'quiet';
    const extra = { ...n.look, ...mail, ...grouped, messageId: n.messageId, level: rowLevel, tier: rowTier, ...(n.importance !== null ? { importance: n.importance } : {}), ...(nid ? { nid } : {}) };
    const sounds = sounded(level, extra);
    const didSound = sounds || !!desktopAlert;
    if (nid) this.compose(nid, n.title, n.body, lookOf(extra, tier));
    const mailQuietPhones = !planned && level === 'push' && (this.d.computerFirst?.() ?? true) && !!delivery.inUse?.();
    const mailPushOpts = desktopAlert !== undefined ? { desktopAlert } : mailQuietPhones ? { quietPhones: true } : undefined;
    const mailTs = typeof ts === 'number' ? ts : n.ts;
    const mailReadNow = () => typeof mailTs === 'number' && !!delivery.readTs && delivery.readTs(n.threadId) >= mailTs;
    const send = server
      .warm(pictures(n.look, grouped))
      .then(async () => {
        if (mailReadNow()) {
          activity.skipped({ messageId: n.messageId, conversationId: n.threadId, why: 'read' });
          return null;
        }
        const muted = devices.quietOn(n.threadId, n.addressed);
        const skip = tier === 'push' ? muted : [...muted, ...push.desktops()];
        return mailPushOpts ? push.notify(n.title, n.body, n.threadId, extra, skip, level, mailPushOpts) : push.notify(n.title, n.body, n.threadId, extra, skip, level);
      });
    this.track(send, nid, now, didSound, n.threadId, mailTs);
    return true;
  }

  /**
   * A notice's notification (notices/, docs/notices.md), as mail's: an alert, or a row on the list through the
   * phone's list; one notification per group (its repository, its app: the push's conversation), the devices whose
   * rules keep Notices, that account or that group off left out, the marks from the notification itself. The push
   * carries `noticeId`, which the worker and the app open under Notices. Returns whether it went out.
   */
  notice(n: NoticeDelivery): boolean {
    const { store, activity, devices, push, delivery, server } = this.d;
    const now = (this.d.now ?? Date.now)();
    let tier: Tier = n.level;
    if (tier === 'digest' && !delivery.listDue(n.group)) return false;
    // Check the notice's own unread flag (not delivery.readTs(group), which tracks already-shown rows via shown_ts).
    let alreadyRead = false;
    try {
      alreadyRead = store.one<{ unread?: number }>('SELECT unread FROM notice WHERE id = ?', n.id)?.unread === 0;
    } catch {}
    if (alreadyRead) {
      activity.skipped({ messageId: n.id, conversationId: n.group, why: 'read' });
      return false;
    }
    if (this.d.maxAgeMs != null && this.d.maxAgeMs > 0 && typeof n.ts === 'number' && !isFreshLive(n.ts, now, this.d.maxAgeMs)) {
      activity.skipped({ messageId: n.id, conversationId: n.group, why: 'stale' });
      return false;
    }
    const watchedHere = ((this.d.computerFirst?.() ?? true) && server.watched(n.group)) || !!server.watchedOnPhone?.(n.group);
    if (!n.rule && watchedHere) {
      activity.skipped({ messageId: n.id, conversationId: n.group, why: 'watched' });
      return false;
    }
    const staleSound = !n.rule && this.d.maxSoundAgeMs != null && this.d.maxSoundAgeMs > 0 && typeof n.ts === 'number' && !isFreshLive(n.ts, now, this.d.maxSoundAgeMs);
    const downgraded = staleSound && tier === 'push';
    if (downgraded) tier = 'quiet';
    const nid = activity.notification({ kind: 'message', messageId: n.id, conversationId: n.group });
    const quiet = devices.quietOn(n.group, n.addressed);
    const level = tier === 'push' ? 'push' : 'quiet';
    const planned = delivery.plan(n.group, n.id, tier, n.addressed, now, !!n.rule, downgraded);
    const desktopAlert = planned?.desktopAlert;
    const grouped = planned ? (({ desktopAlert: _, ...rest }) => rest)(planned) : null;
    const ts = grouped?.lines.at(-1)?.ts;
    const pageAlert = grouped ? desktopAlert ?? grouped.alert : undefined;
    server.notify({
      t: 'notify',
      messageId: n.id,
      conversationId: n.group,
      noticeId: n.id,
      ...(n.approvalChat ? { approvalChat: n.approvalChat } : {}),
      title: n.title,
      body: n.body,
      reasons: n.reasons,
      ...(nid ? { nid } : {}),
      ...(quiet.length ? { quiet } : {}),
      ...(tier !== 'push' ? { level: tier } : {}),
      ...(ts !== undefined ? { ts } : {}),
      ...(pageAlert === false ? { alert: false } : {}),
    });
    const skip = tier === 'push' ? quiet : [...quiet, ...push.desktops()];
    const rowTier = grouped?.tier ?? tier;
    const rowLevel = rowTier === 'push' ? 'push' : 'quiet';
    const extra = { ...n.look, noticeId: n.id, ...(n.approvalChat ? { approvalChat: n.approvalChat } : {}), ...grouped, messageId: n.id, level: rowLevel, tier: rowTier, ...(n.importance !== null ? { importance: n.importance } : {}), ...(nid ? { nid } : {}) };
    const sounds = sounded(level, extra);
    const didSound = sounds || !!desktopAlert;
    if (nid) this.compose(nid, n.title, n.body, lookOf(extra, tier));
    const noticeQuietPhones = !planned && level === 'push' && (this.d.computerFirst?.() ?? true) && !!delivery.inUse?.();
    const noticePushOpts = desktopAlert !== undefined ? { desktopAlert } : noticeQuietPhones ? { quietPhones: true } : undefined;
    const send = noticePushOpts ? push.notify(n.title, n.body, n.group, extra, skip, level, noticePushOpts) : push.notify(n.title, n.body, n.group, extra, skip, level);
    // By the time the relay answers, shown_ts is populated. Only clear when the whole displayed group is read.
    this.track(send, nid, now, didSound, n.group, ts ?? n.ts);
    return true;
  }
}
