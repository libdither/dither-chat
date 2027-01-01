import { readPosition } from './readposition.ts';
import { isFreshLive, STALE_SOUND_MS } from './latenews.ts';
import type { TableRow } from './store/rows.generated.ts';
import type { Store } from './store.ts';
import { previewText } from './store.ts';
import { sharedLine } from './feed.ts';
import { namedTokens } from './mentionrefs.ts';
import type { Facts } from './learn.ts';
import type { Triage } from './triage.ts';

type Row = Record<string, any>;
/** The tiers that reach a device: an alert, a Conversation, the list. */
type Level = 'push' | 'quiet' | 'digest';
const ORDER: Record<Level, number> = { digest: 0, quiet: 1, push: 2 };

/** A burst: messages less than this apart make one notification that buzzes once. */
export const BURST_MS = 5 * 60_000;
/** A chat's row in the phone's list is brought up to date at most this often: a busy channel is one row, not a stream of pushes. */
export const LIST_EVERY = 10 * 60_000;
/**
 * A chat's silent Conversation push that is not a DM and not about you goes at most this often: a busy channel you
 * wrote in is one row brought up to date now and then. Chosen by a replay of two weeks (docs/notifications.md).
 */
export const CONVERSATION_EVERY = 10 * 60_000;
/** Someone using a page on a computer this recently: a phone buzz adds nothing. */
export const ACTIVE_MS = 2 * 60_000;
/** How long the answer of `inUse` is kept. */
const IN_USE_FOR = 5_000;
const LINES = 6;
const BODY = 200;
/** A push carries about 4 KB, encrypted; what goes in stays under this. */
const BUDGET = 3500;
/**
 * A notification nobody read for this long is not followed any more. Rows stay in the phone's shade for days, and
 * reading one then still takes it away.
 */
export const FORGET_MS = 3 * 24 * 3_600_000;
/** A device label that says phone (push registrations, visits, a page's `watching`). */
export const PHONE = /android|iphone|ipad|\bios\b/i;

/**
 * Is this message's push held to its chat's ten minutes (`CONVERSATION_EVERY`)? A silent Conversation that is not in a
 * DM and not about you: not a mention of you, a reply to you, one of your keywords or a reply to a post you follow.
 * Alerts and the list are not (the list has its own ten minutes); a message without facts is not either.
 */
export function capped(tier: Level, f: Partial<Pick<Facts, 'shape' | 'mention' | 'reply' | 'keyword' | 'followed'>> | null | undefined): boolean {
  if (tier !== 'quiet' || !f?.shape) return false;
  return f.shape !== 'direct' && !f.mention && !f.reply && !f.keyword && !f.followed;
}

/** A conversation read since it was notified, and the newest message its notifications showed (Delivery.read). */
export interface Read {
  id: string;
  upTo: number;
  revision?: number;
}

export interface Line {
  author: string;
  key: string;
  body: string;
  ts: number;
}

/** What a push about a message carries besides its title and body (docs/notifications.md, "One per conversation"). */
export interface Grouped {
  alert: boolean;
  /** Desktop override when its burst differs from the phone's. Stripped before serialization. */
  desktopAlert?: boolean;
  /** Inline reply watermark when the newest displayed line differs from the message being answered. */
  seenMessageId?: string;
  /**
   * The highest tier among the lines it shows: the row's tier. A list message in a chat whose unread alert or
   * Conversation message is still showing updates that row, it does not turn it into a list row.
   */
  tier?: Level;
  count: number;
  conv: { title: string; shape: 'direct' | 'group' | 'channel'; icon?: string };
  sender: { name: string; key: string; icon?: string };
  lines: Line[];
  icons: Record<string, string>;
}

export type NotifyState = TableRow<'notify_state'> & { band: Level };

/**
 * Delivery is per conversation, while triage stays per message: each conversation has one notification on a device,
 * updated as messages come. Phones and desktops have separate sound bursts. Addressed messages and explicit
 * rules can break through. Reading the conversation anywhere takes the row off the devices.
 */
export class Delivery {
  /**
   * How long a chat's row keeps its loudest tier (docs/notifications.md: an hour once the loudness decides), so one
   * chat does not flicker between bands message to message. 0: a burst's five minutes, as before.
   */
  keepTop = 0;
  /** Live desktop presence from connected sockets (server.ts `presence`): instant, and works with activity log off. */
  liveDesktop?: (now: number) => boolean;
  /** The computer comes first (Settings): silence phone buzzes while a computer is in use. Absent: true. */
  computerFirst?: () => boolean;

  constructor(
    private store: Store,
    private triage: Triage,
  ) {}

  /** A request currently at the relay can coalesce a burst. A refusal must leave no durable clock. */
  private phones = new Set<{ tag: string; at: number; sender: string | null }>();

  reservePhone(tag: string, at: number, sender: string | null) {
    const entry = { tag, at, sender };
    this.phones.add(entry);
    return () => this.phones.delete(entry);
  }

  chatLevel(tag: string): string {
    return this.triage.effectiveLevel(tag).level;
  }

  chatForced(tag: string, messageId: string, level: string): boolean {
    if (level === 'all') return true;
    if (level === 'none') return false;
    const author = this.store.one<{ person_id: string | null }>('SELECT i.person_id FROM message m JOIN identity i ON i.id = m.author_id WHERE m.id = ?', messageId);
    return !!author?.person_id && this.store.rules().some((r) => r.scope === 'person' && r.target === author.person_id && r.level === 'all');
  }

  state(tag: string) {
    return this.store.one<NotifyState>('SELECT * FROM notify_state WHERE tag = ?', tag);
  }

  /** Adopt rows created before upgrade or during rollback. A newer legacy row supersedes queued work. */
  restore(now = Date.now()): number {
    const cutoff = now - FORGET_MS;
    const db = this.store.db;
    return db.transaction(() => {
      db.query("DELETE FROM active_notification WHERE target_id = '' AND at <= ?").run(cutoff);
      const legacy = this.store.raw<Row>(
        `SELECT n.conversation_id AS cid, MAX(n.sent_at) AS at, MAX(m.ts) AS ts, MAX(CASE t.decision WHEN 'push' THEN 2 WHEN 'quiet' THEN 1 ELSE 0 END) AS top
         FROM notification n JOIN message m ON m.id = n.message_id LEFT JOIN triage t ON t.message_id = n.message_id
         WHERE n.kind = 'message' AND n.conversation_id IS NOT NULL AND n.sent_at > ?
           AND NOT EXISTS (SELECT 1 FROM notify_state WHERE tag = n.conversation_id) GROUP BY n.conversation_id`, cutoff,
      );
      for (const r of legacy) {
        if (this.readTs(r.cid) >= r.ts) continue;
        db.query("INSERT OR IGNORE INTO active_notification(target_id,tag,ts,at,top) VALUES ('',?,?,?,?)")
          .run(r.cid, r.ts, r.at, ['digest', 'quiet', 'push'][r.top]);
      }
      db.exec(`DELETE FROM notify_job WHERE action = 'send' AND tag IN (
        SELECT a.tag FROM active_notification a JOIN notify_state s ON a.tag = s.tag WHERE a.target_id = '' AND a.at > s.updated_at);
        INSERT INTO notify_state(tag,revision,newest_ts,trigger_ts,band,updated_at,phone_sound_at,desk_sound_at)
        SELECT tag,1,ts,ts,CASE WHEN top IN ('push','quiet','digest') THEN top ELSE 'digest' END,at,phone_sound_at,desk_sound_at FROM active_notification WHERE target_id = ''
        ON CONFLICT(tag) DO UPDATE SET revision = revision + 1, newest_ts = excluded.newest_ts, trigger_ts = excluded.trigger_ts,
          band = excluded.band, updated_at = excluded.updated_at, phone_sound_at = excluded.phone_sound_at,
          desk_sound_at = excluded.desk_sound_at, message_id = NULL, alert_id = NULL, desk_muted_ts = NULL, desk_muted_revision = NULL, desk_muted_id = NULL,
          desk_muted_addressed = NULL, desk_muted_forced = NULL, desk_muted_nid = NULL, handoff_retry_at = NULL,
          flush_at = NULL, refresh_at = NULL, flush_id = NULL, flush_ts = NULL
        WHERE excluded.updated_at > notify_state.updated_at`);
      return this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM active_notification WHERE target_id = ''")!.n;
    })();
  }

  /** One device class. Only a Sound starts or extends its five-minute lull. */
  static alert(last: number | undefined, level: Level, addressed: boolean, now: number): boolean {
    return level === 'push' && (last === undefined || now - last >= BURST_MS || addressed);
  }

  /** May a list row for this conversation go out now? Not when one went out in the last `LIST_EVERY`. */
  listDue(conversationId: string, now = Date.now()): boolean {
    return this.due(conversationId, LIST_EVERY, now);
  }

  /** May a capped Conversation push (`capped`) go out now? Not when any push about its chat went out in the last `CONVERSATION_EVERY`. */
  conversationDue(conversationId: string, now = Date.now()): boolean {
    return this.due(conversationId, CONVERSATION_EVERY, now);
  }

  /** No push about it in the last `every`; reading the chat anywhere forgets its pushes (`read`), so the next one goes. */
  private due(conversationId: string, every: number, now: number): boolean {
    const prev = this.store.one<{ at: number }>("SELECT at FROM active_notification WHERE target_id = '' AND tag = ?", conversationId);
    return !prev || now - prev.at >= every;
  }

  /** Keep just the newest capped message. A short Android refresh does not move the full update deadline. */
  defer(tag: string, id: string, ts: number, now: number) {
    this.store.db.query(`UPDATE notify_state SET flush_id = ?, flush_ts = ?, flush_at = updated_at + ?,
      revision = revision + 1, refresh_at = COALESCE(refresh_at, MAX(?, COALESCE(refresh_next, 0)))
      WHERE tag = ? AND ? > COALESCE(flush_ts, newest_ts)`).run(id, ts, CONVERSATION_EVERY, now + 5000, tag, ts);
  }

  refreshes(now: number) {
    return this.store.raw<{ chat: string; id: string; ts: number }>(
      `UPDATE notify_state SET refresh_at = NULL, refresh_next = ? WHERE refresh_at <= ? AND flush_at > ?
       RETURNING tag AS chat, flush_id AS id, flush_ts AS ts`, now + 30_000, now, now);
  }

  /** Decide whether this push sounds, note it as showing, and gather what the devices draw. */
  plan(conversationId: string, messageId: string, level: Level, addressed: boolean, now = Date.now(), forced = false, capTier = false, queued = false): Grouped | null {
    const prev = this.store.one<NotifyState & { top: Level; ts: number }>(
      `SELECT s.*, a.top, a.ts FROM notify_state s JOIN active_notification a ON a.target_id = '' AND a.tag = s.tag
       WHERE s.tag = ? AND s.updated_at <= ?`, conversationId, now);
    const g = this.gather(conversationId, messageId, level, prev ? Math.max(prev.ts, prev.flush_ts ?? 0) : undefined);
    if (!g) return null;
    const eligible = (last?: number | null, sender?: string | null, at?: number | null) =>
      Delivery.alert(last ?? undefined, level, forced || (addressed && (sender !== g.sender.key || now - (at ?? 0) >= 45_000)), now);
    const muted = level === 'push' && (this.computerFirst?.() ?? true) && this.elsewhere(now);
    let reserved = prev?.phone_sound_at ?? undefined;
    let ping = prev?.phone_ping_at ?? undefined;
    let who = prev?.phone_sender ?? undefined;
    if (prev) for (const p of this.phones) if (p.tag === conversationId) {
      if (reserved === undefined || p.at >= reserved) reserved = p.at;
      if (p.sender && (ping === undefined || p.at >= ping)) { who = p.sender; ping = p.at; }
    }
    const phone = eligible(reserved, who, ping);
    const alert = !muted && phone;
    const desktopAlert = eligible(prev?.desk_sound_at, prev?.desk_sender, prev?.desk_ping_at);
    const ts = g.lines.at(-1)?.ts ?? now;
    const trigger = this.store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ?', messageId)?.ts ?? ts;
    const hold = capTier ? BURST_MS : Math.max(BURST_MS, this.keepTop);
    const top = prev && now - prev.updated_at < hold && ORDER[prev.top] > ORDER[level] ? prev.top : level;
    // Each Sound extends its burst even when coalesced. A desk-muted phone has its own pending alert.
    // The worker checks desktop presence again after warming. Reserve a queued buzz only at dispatch.
    const phoneAt = !queued && level === 'push' && !muted ? now : prev?.phone_sound_at ?? null;
    const deskAt = level === 'push' ? now : prev?.desk_sound_at ?? null;
    const newest = Math.max(ts, prev?.ts ?? 0);
    const prior = prev ?? this.state(conversationId);
    const revision = (prior?.revision ?? 0) + 1;
    // Mail and notice watermarks follow the earliest unread item and can move backwards. In particular
    // a new notice gets its shown_ts only after planning, so the old group may look fully read right now.
    const read = Math.max(0, Math.min(this.readTs(conversationId), trigger - 1));
    const priorFresh = prev?.desk_muted_ts && prev.desk_muted_ts > read && now - prev.desk_muted_ts < STALE_SOUND_MS;
    const stronger = priorFresh && ((prev.desk_muted_addressed && !addressed) || (prev.desk_muted_forced && !forced));
    const pending = muted && phone && !stronger ? [trigger, revision, messageId, +addressed, +forced, null]
      : (!alert || stronger) && priorFresh
        ? [prev.desk_muted_ts, prev.desk_muted_revision, prev.desk_muted_id, prev.desk_muted_addressed, prev.desk_muted_forced, prev.desk_muted_nid]
        : [null, null, null, null, null, null];
    // The current preview can be quieter, or an older message can escalate after a newer Sound.
    // A Sound downgraded only for age (capTier) still earned its inbox pin while within PIN_FOR.
    let alertId = prior?.alert_id ?? (prior?.band === 'push' ? prior.message_id : null);
    if (level === 'push' || capTier) {
      const current = alertId && this.store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ? AND deleted = 0', alertId);
      if (!current && alertId) {
        // The latest trigger was deleted. An older upgrade must not displace a surviving newer Sound.
        alertId = this.store.one<{ id: string }>(
          `SELECT m.id FROM message m CROSS JOIN triage t ON t.message_id = m.id
           WHERE m.conversation_id = ? AND m.ts > ? AND m.deleted = 0 AND m.kind != 'system'
             AND t.decision = 'push' AND (t.alert_at IS NOT NULL OR t.value_json IS NULL)
           ORDER BY m.ts DESC, m.id DESC LIMIT 1`, conversationId, trigger,
        )?.id ?? messageId;
      } else if (!current || current.ts <= trigger) alertId = messageId;
    }
    const db = this.store.db;
    // Once another alert replaces the trigger, replay still needs to distinguish Sound from a skipped rating.
    if (level === 'push' || capTier) db.query('UPDATE triage SET alert_at = ? WHERE message_id = ? AND alert_at IS NULL').run(now, messageId);
    db.query(`INSERT OR REPLACE INTO notify_state
      (tag, revision, newest_ts, trigger_ts, band, message_id, alert_id, read_ts, forced, addressed, updated_at,
       phone_sound_at, desk_sound_at, desk_muted_ts, desk_muted_revision, desk_muted_id, desk_muted_addressed, desk_muted_forced, desk_muted_nid,
       phone_sender, phone_ping_at, desk_sender, desk_ping_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(conversationId, revision, newest, trigger, level, messageId, alertId,
      read, +forced, +addressed, now, phoneAt, deskAt, ...pending,
      !queued && addressed && alert ? g.sender.key : prev?.phone_sender ?? null, !queued && addressed && alert ? now : prev?.phone_ping_at ?? null,
      addressed && desktopAlert ? g.sender.key : prev?.desk_sender ?? null, addressed && desktopAlert ? now : prev?.desk_ping_at ?? null);
    db.query(`INSERT OR REPLACE INTO active_notification (target_id, tag, ts, at, top, phone_sound_at, desk_sound_at)
              VALUES ('', ?, ?, ?, ?, ?, ?)`).run(conversationId, newest, now, top, phoneAt, deskAt);
    const rowTier = this.keepTop && (!g.tier || ORDER[top] > ORDER[g.tier]) ? top : g.tier;
    return { ...g, ...(rowTier ? { tier: rowTier } : {}), alert, ...(desktopAlert !== alert ? { desktopAlert } : {}) };
  }

  refreshed(id: string, ts: number) {
    this.store.db.query("UPDATE active_notification SET ts = MAX(ts, ?) WHERE target_id = '' AND tag = ?").run(ts, id);
  }

  /** Rendering uses current text and the same author and group as gather(). */
  words(tag: string, id: string, group: Omit<Grouped, 'alert'>) {
    const c = this.store.one<Row>('SELECT * FROM conversation WHERE id = ?', tag);
    if (!c) return { title: tag.startsWith('mth_') ? group.sender.name : group.conv.title, body: group.lines.at(-1)?.body ?? '' };
    const m = this.store.one<Row>('SELECT * FROM message WHERE id = ? AND deleted = 0', id);
    return m && this.triage.notificationText(c, m, group.sender.name);
  }

  /** A new presence report invalidates the short cache of recorded visits. */
  presenceChanged() {
    this.inUseAt = null;
  }

  /** A computer is in use (the loudness's moment, loudness.ts). */
  inUse(now = Date.now()): boolean {
    if (this.liveDesktop?.(now)) return true;
    // Asked for every message (not only when a push is planned), and visit has no index on end_at: keep the answer a
    // few seconds. Visits reach the hub in batches anyway, so this is no staler than what it reads.
    const c = this.inUseAt;
    if (c && now >= c.at && now - c.at < IN_USE_FOR) return c.yes;
    const yes = this.elsewhere(now);
    this.inUseAt = { at: now, yes };
    return yes;
  }
  private inUseAt: { at: number; yes: boolean } | null = null;

  /** Someone is at a computer with the app in use. Phones pass this way only while their app is open, which suppresses anyway. */
  private elsewhere(now: number): boolean {
    if (this.liveDesktop?.(now)) return true;
    return this.visitIdleAt(now) > now;
  }

  visitIdleAt(now: number) {
    const rows = this.store.raw<Row>('SELECT device_label, end_at FROM visit WHERE end_at >= ? AND active > 0 AND closed = 0 AND exit IS NULL', now - ACTIVE_MS);
    return rows.reduce((at, r) => PHONE.test(r.device_label ?? '') ? at : Math.max(at, r.end_at + ACTIVE_MS + 1), now);
  }

  /**
   * Conversations read since their notification went out: on any device, in the app or in the network's own client
   * (its read receipt for you), or by writing there. Each is returned once and forgotten, with `upTo`, the newest
   * message any of its notifications showed: a device closes a notification only up to it, so a clear that arrives
   * late never closes an alert that came after the read.
   */
  read(now = Date.now(), tag?: string, cancelled?: (device: string, tag: string) => void): Read[] {
    const out: Read[] = [];
    const db = this.store.db;
    const rows = this.store.raw<{ tag: string; ts: number; at: number }>(
      "SELECT tag, ts, at FROM active_notification WHERE target_id = ''" + (tag ? ' AND tag = ?' : ''), ...(tag ? [tag] : []));
    for (const row of rows) {
      const id = row.tag;
      const position = this.readTs(id);
      const s = this.state(id);
      // Preserve the visible timestamp through a deletion, then clear through it when the last remaining line is read.
      const read = this.readThrough(id, row.ts, position);
      if (s && Math.min(read, s.flush_ts ?? s.newest_ts) > s.read_ts) {
        db.query(`UPDATE notify_state SET revision = revision + 1, read_ts = MIN(?, COALESCE(flush_ts,newest_ts)),
          flush_at = CASE WHEN flush_ts > ? THEN flush_at END, refresh_at = CASE WHEN flush_ts > ? THEN refresh_at END,
          flush_id = CASE WHEN flush_ts > ? THEN flush_id END, flush_ts = CASE WHEN flush_ts > ? THEN flush_ts END
          WHERE tag = ?`).run(read, read, read, read, read, id);
        if (s.desk_muted_ts !== null && read >= s.desk_muted_ts) this.forgetHandoff(id);
        const removed = this.store.raw<{ device: string }>(`DELETE FROM notify_job WHERE tag = ? AND action = 'send'
          AND ? >= MAX(?, COALESCE(sound_ts, 0)) RETURNING device`, id, read, s.trigger_ts);
        for (const row of removed) cancelled?.(row.device, id);
      }
      if (read >= row.ts) out.push({ id, upTo: row.ts });
      else if (now - row.at <= FORGET_MS) continue;
      db.query("DELETE FROM active_notification WHERE target_id = '' AND tag = ?").run(id);
    }
    return out;
  }

  readThrough(tag: string, ts: number, read = this.readTs(tag)) {
    if (read >= ts || !read || tag.startsWith('mth_') || tag.startsWith('ntg_')) return read;
    // Only extend across a known deleted preview, never across an unobserved gap in the history.
    return this.store.one(`SELECT 1 FROM message WHERE conversation_id = ? AND ts = ? AND deleted = 1
      AND NOT EXISTS (SELECT 1 FROM message WHERE conversation_id = ? AND ts > ? AND ts <= ? AND deleted = 0)`,
      tag, ts, tag, read, ts) ? ts : read;
  }

  forgetHandoff(tag: string) {
    this.store.db.query(`UPDATE notify_state SET desk_muted_ts = NULL, desk_muted_revision = NULL,
      desk_muted_id = NULL, desk_muted_addressed = NULL, desk_muted_forced = NULL, desk_muted_nid = NULL, handoff_retry_at = NULL WHERE tag = ?`).run(tag);
  }

  /** Read up to this time anywhere: a chat's read marker, or a mail thread's own. */
  readTs(conversationId: string): number {
    return this.triage.inbox.readTs(conversationId) ?? readPosition(this.store, conversationId).read;
  }

  /** Unread lines through the trigger or a newer displayed message, within the push budget. */
  gather(conversationId: string, messageId: string, ownLevel?: Level, displayedThrough?: number): Omit<Grouped, 'alert'> | null {
    const s = this.store;
    const c = s.one<Row>('SELECT * FROM conversation WHERE id = ?', conversationId);
    if (!c) return this.triage.inbox.gatherDelivery(conversationId, messageId);
    const m = s.one<Row>('SELECT ts FROM message WHERE id = ?', messageId);
    if (!m) return null;
    const via = s.vantageAccounts('conversation', c.id)[0] ?? null;
    const position = readPosition(s, c.id);
    const rows = s.raw<Row>(
      `SELECT m.id, m.ts, m.rowid AS rid, m.arrival_seq, m.arrived_live, m.body, m.kind, m.extra, m.deleted, m.author_id, i.display_name, i.handle, i.avatar_url, i.seen_via, i.person_id,
              p.name AS person_name, p.avatar_url AS person_avatar, t.decision, t.created_at
       FROM message m LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN person p ON p.id = i.person_id LEFT JOIN triage t ON t.message_id = m.id
       WHERE m.conversation_id = ? AND m.ts <= ? ORDER BY m.ts DESC, m.id DESC LIMIT 40`,
      c.id,
      Math.max(m.ts, displayedThrough ?? m.ts),
    );
    const lines: Line[] = [];
    let newest: { id: string; ts: number; rid: number; seq: number | null } | undefined;
    const icons: Record<string, string> = {};
    let sender: Grouped['sender'] | null = null;
    let others = 0;
    let top: Level | null = null;
    for (const r of rows) {
      const own = r.id === messageId;
      if (!own && r.ts <= position.read) break;
      if (!own && s.isSelf(r.author_id)) {
        // Signal sends and self-attributed system events leave earlier messages unread.
        if (c.network === 'signal') continue;
        break;
      }
      if (r.deleted) continue;
      others++;
      if (!own && !['push', 'quiet', 'digest'].includes(r.decision)) continue;
      const rawDec = own && ownLevel ? ownLevel : r.decision;
      const dec = rawDec === 'push' && !own && !isFreshLive(r.ts, r.created_at, STALE_SOUND_MS) ? 'quiet' : rawDec;
      if (dec in ORDER && (!top || ORDER[dec as Level] > ORDER[top])) top = dec as Level;
      if (lines.length >= LINES && !own) continue;
      const key = r.person_id ?? r.author_id ?? 'someone';
      const author = r.person_name ?? r.display_name ?? r.handle ?? 'Someone';
      const body = (previewText(namedTokens(s, c.network, r.body), r.kind) || (r.extra?.includes('"shared"') ? sharedLine(JSON.parse(r.extra)) : null) || (r.kind === 'media' ? 'Sent an attachment' : '')).slice(0, BODY);
      if (lines.length < LINES) {
        lines.push({ author, key, body, ts: r.ts });
        // SendQueue checks live arrival order (arrival_seq, then rowid), not message ID order.
        const seq = r.arrived_live === 1 && typeof r.arrival_seq === 'number' ? r.arrival_seq : null;
        if (
          !newest ||
          (seq !== null && (newest.seq === null || seq > newest.seq || (seq === newest.seq && r.rid > newest.rid))) ||
          (seq === null && newest.seq === null && (r.ts > newest.ts || (r.ts === newest.ts && r.rid > newest.rid)))
        ) {
          newest = { id: r.id, ts: r.ts, rid: r.rid, seq };
        }
      }
      const icon = r.avatar_url ? s.media(r.avatar_url, r.seen_via ?? via) : r.person_avatar ? s.personPicture(r.person_id, r.person_avatar) : null;
      if (icon && small(icon)) icons[key] ??= icon;
      if (own) sender = { name: author, key, ...(icons[key] ? { icon: icons[key] } : {}) };
    }
    const newestId = newest?.id;
    if (!sender && displayedThrough !== undefined && displayedThrough > m.ts) {
      // More than a page of messages may have arrived during an outage. Keep the trigger's sender and marks.
      const trigger = this.gather(conversationId, messageId, ownLevel);
      if (!trigger || !lines.length) return trigger;
      sender = trigger.sender;
      if (trigger.tier && (!top || ORDER[trigger.tier] > ORDER[top])) top = trigger.tier;
    }
    if (!sender) return null;
    lines.reverse();
    const shape = c.shape === 'direct' ? 'direct' : c.shape === 'channel' || c.shape === 'thread' ? 'channel' : 'group';
    const convIcon = shape === 'direct' ? sender.icon : this.groupIcon(c, via);
    const g: Omit<Grouped, 'alert'> = {
      count: Math.max(position.unread, others),
      ...(newestId && newestId !== messageId ? { seenMessageId: newestId } : {}),
      conv: { title: this.triage.placeName(c), shape, ...(convIcon ? { icon: convIcon } : {}) },
      sender,
      lines,
      icons,
      ...(top ? { tier: top } : {}),
    };
    return fit(g);
  }

  /** A group's own picture; a channel's is its server's. */
  private groupIcon(c: Row, via: string | null): string | undefined {
    const s = this.store;
    let raw: string | null = c.avatar_url;
    if (!raw && (c.shape === 'channel' || c.shape === 'thread')) {
      const parent = c.shape === 'thread' && c.parent_id ? c.parent_id : c.id;
      const sp = this.triage.ancestors(parent)[0];
      raw = (sp ? this.triage.communityOf(sp.id) : null)?.icon_url ?? null;
    }
    const icon = raw ? s.media(raw, via) : null;
    return icon && small(icon) ? icon : undefined;
  }
}

/** An inline picture only goes when it is small; links always do. */
const small = (icon: string) => !icon.startsWith('data:') || icon.length < 1500;

/** Under the budget: first the oldest lines go, then the pictures. */
export function fit<T extends Omit<Grouped, 'alert'>>(g: T): T {
  const size = () => JSON.stringify(g).length;
  while (size() > BUDGET && g.lines.length > 1) {
    const gone = g.lines.shift()!;
    if (!g.lines.some((l) => l.key === gone.key)) delete g.icons[gone.key];
  }
  if (size() > BUDGET) g.icons = {};
  if (size() > BUDGET) delete g.conv.icon;
  return g;
}
