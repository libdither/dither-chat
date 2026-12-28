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
  /**
   * True when the burst itself wanted to sound, and `alert` was forced false solely because a computer is in use:
   * stripped before serializing to phones, and used to keep desktop push registrations sounding (push.ts).
   */
  desktopAlert?: boolean;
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

interface Showing {
  /** When the last push about it went out, and the newest message it showed. */
  at: number;
  ts: number;
  /** The highest tier in this burst: a rise to an alert sounds again. */
  top: Level;
  /** The most recent addressed alert, independent of silent row refreshes. */
  addressed?: { sender: string; at: number };
}

/**
 * Delivery is per conversation, while triage stays per message: each conversation has one notification on a device,
 * updated as messages come. Only an alert sounds: on the first one after a quiet spell, when the tier rises to an
 * alert, or for one to you; every other update changes the row silently. Reading the conversation anywhere takes it
 * off the phones.
 */
export class Delivery {
  private showing = new Map<string, Showing>();
  /** Message IDs whose Sound ('push') decision was downgraded to silent Show (e.g. stale reconnect) so later gathers never resurrect 'push'. */
  private downgraded = new Set<string>();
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

  private persist(cid: string, s: Showing) {
    this.store.db
      .query(
        `INSERT INTO active_notification (target_id, tag, ts, at, top) VALUES ('', ?, ?, ?, ?)
         ON CONFLICT (target_id, tag) DO UPDATE SET ts = excluded.ts, at = excluded.at, top = excluded.top`,
      )
      .run(cid, s.ts, s.at, s.top);
  }

  private forget(cid: string) {
    this.store.db.query(`DELETE FROM active_notification WHERE target_id = '' AND tag = ?`).run(cid);
  }

  /**
   * After a restart: what went out lately and may still be showing, from `active_notification` (chats, mail threads
   * and notice groups, whether the activity log is on or off). Falls back to unread legacy `notification` rows from
   * before `active_notification` existed so upgrading mid-burst keeps working.
   */
  restore(now = Date.now()): number {
    const cutoff = now - FORGET_MS;
    this.store.db.query(`DELETE FROM active_notification WHERE target_id = '' AND at <= ?`).run(cutoff);
    const active = this.store.raw<Row>(`SELECT tag AS cid, at, ts, top FROM active_notification WHERE target_id = '' AND at > ?`, cutoff);
    let restored = 0;
    for (const r of active) {
      if (this.showing.has(r.cid)) continue;
      const top: Level = r.top === 'push' || r.top === 'quiet' || r.top === 'digest' ? r.top : 'digest';
      this.showing.set(r.cid, { at: r.at, ts: r.ts, top });
      restored++;
    }
    const rows = this.store.raw<Row>(
      `SELECT n.conversation_id AS cid, MAX(n.sent_at) AS at, MAX(m.ts) AS ts, MAX(CASE t.decision WHEN 'push' THEN 2 WHEN 'quiet' THEN 1 ELSE 0 END) AS top
       FROM notification n JOIN message m ON m.id = n.message_id LEFT JOIN triage t ON t.message_id = n.message_id
       WHERE n.kind = 'message' AND n.conversation_id IS NOT NULL AND n.sent_at > ? GROUP BY n.conversation_id`,
      cutoff,
    );
    const tops: Level[] = ['digest', 'quiet', 'push'];
    for (const r of rows) {
      if (this.showing.has(r.cid) || this.readTs(r.cid) >= r.ts) continue;
      const s: Showing = { at: r.at, ts: r.ts, top: tops[r.top ?? 0] };
      this.showing.set(r.cid, s);
      this.persist(r.cid, s);
      restored++;
    }
    return restored;
  }

  /** The rule alone, for one message in one conversation. */
  static alert(prev: Showing | undefined, level: Level, addressed: boolean, now: number): boolean {
    if (level !== 'push') return false;
    if (!prev || now - prev.at >= BURST_MS) return true;
    return prev.top !== 'push' || addressed;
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
    const prev = this.showing.get(conversationId);
    return !prev || now - prev.at >= every;
  }

  /** Decide whether this push sounds, note it as showing, and gather what the devices draw. */
  plan(conversationId: string, messageId: string, level: Level, addressed: boolean, now = Date.now(), forced = false, capTier = false): Grouped | null {
    if (capTier && level !== 'push') {
      this.downgraded.add(messageId);
      if (this.downgraded.size > 500) {
        const oldest = this.downgraded.values().next().value;
        if (oldest !== undefined) this.downgraded.delete(oldest);
      }
    }
    const prev = this.showing.get(conversationId);
    const fresh = prev && now - prev.at < BURST_MS ? prev : undefined;
    const g = this.gather(conversationId, messageId, level, capTier);
    if (!g) return null;
    // The first directed ping still breaks through. Group successive pings from the same sender for 45 seconds.
    const previous = fresh?.addressed;
    const repeat = addressed && previous?.sender === g.sender.key && now - previous.at < 45_000;
    const rawAlert = Delivery.alert(fresh, level, addressed, now) && (forced || !repeat);
    const quietPhones = (this.computerFirst?.() ?? true) && this.elsewhere(now);
    const alert = rawAlert && !quietPhones;
    const ts = g.lines.at(-1)?.ts ?? now;
    const kept = prev && now - prev.at < Math.max(BURST_MS, this.keepTop) ? prev : undefined;
    // Always preserve an active fresh burst's `kept.top` so a late/downgraded message never resets burst suppression
    // or demotes an active fresh alert row.
    const top = kept && ORDER[kept.top] > ORDER[level] ? kept.top : level;
    const next: Showing = { at: now, ts: Math.max(ts, prev?.ts ?? 0), top };
    if (addressed && rawAlert) next.addressed = { sender: g.sender.key, at: now };
    else if (previous) next.addressed = previous;
    this.showing.set(conversationId, next);
    this.persist(conversationId, next);
    const rowTier = capTier ? top : this.keepTop && (!g.tier || ORDER[top] > ORDER[g.tier]) ? top : g.tier;
    return { ...g, ...(rowTier ? { tier: rowTier } : {}), alert, ...(rawAlert && quietPhones ? { desktopAlert: true } : {}) };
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
    const rows = this.store.raw<Row>('SELECT device_label FROM visit WHERE end_at >= ? AND active > 0 AND closed = 0 AND exit IS NULL', now - ACTIVE_MS);
    return rows.some((r) => !PHONE.test(r.device_label ?? ''));
  }

  /**
   * Conversations read since their notification went out: on any device, in the app or in the network's own client
   * (its read receipt for you), or by writing there. Each is returned once and forgotten, with `upTo`, the newest
   * message any of its notifications showed: a device closes a notification only up to it, so a clear that arrives
   * late never closes an alert that came after the read.
   */
  read(now = Date.now()): Read[] {
    const out: Read[] = [];
    for (const [cid, s] of this.showing) {
      if (this.readTs(cid) >= s.ts) out.push({ id: cid, upTo: s.ts });
      else if (now - s.at > FORGET_MS) {
        this.showing.delete(cid);
        this.forget(cid);
      }
    }
    for (const r of out) {
      this.showing.delete(r.id);
      this.forget(r.id);
    }
    return out;
  }

  /** Read up to this time anywhere: a chat's read marker, or a mail thread's own. */
  readTs(conversationId: string): number {
    return this.triage.inbox.readTs(conversationId) ?? this.store.one<Row>(`SELECT MAX(last_read_ts) AS ts FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`, conversationId)?.ts ?? 0;
  }

  /** The conversation's unread lines from others, oldest first and ending with this message, within the push's budget. */
  gather(conversationId: string, messageId: string, ownLevel?: Level, capTier = false): Omit<Grouped, 'alert'> | null {
    const s = this.store;
    const c = s.one<Row>('SELECT * FROM conversation WHERE id = ?', conversationId);
    if (!c) return this.triage.inbox.gatherDelivery(conversationId, messageId);
    const m = s.one<Row>('SELECT ts FROM message WHERE id = ?', messageId);
    if (!m) return null;
    const via = s.vantageAccounts('conversation', c.id)[0] ?? null;
    const readTs = s.one<Row>(`SELECT MAX(last_read_ts) AS ts, MAX(unread) AS unread FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`, c.id);
    const rows = s.raw<Row>(
      `SELECT m.id, m.ts, m.body, m.kind, m.extra, m.deleted, m.author_id, i.display_name, i.handle, i.avatar_url, i.seen_via, i.person_id,
              p.name AS person_name, p.avatar_url AS person_avatar, t.decision
       FROM message m LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN person p ON p.id = i.person_id LEFT JOIN triage t ON t.message_id = m.id
       WHERE m.conversation_id = ? AND m.ts <= ? ORDER BY m.ts DESC, m.id DESC LIMIT 40`,
      c.id,
      m.ts,
    );
    const lines: Line[] = [];
    const icons: Record<string, string> = {};
    let sender: Grouped['sender'] | null = null;
    let others = 0;
    let top: Level | null = null;
    for (const r of rows) {
      const own = r.id === messageId;
      if (!own && r.ts <= (readTs?.ts ?? 0)) break;
      if (!own && s.isSelf(r.author_id)) {
        // Signal sends and self-attributed system events leave earlier messages unread.
        if (c.network === 'signal') continue;
        break;
      }
      if (r.deleted) continue;
      others++;
      if (!own && !['push', 'quiet', 'digest'].includes(r.decision)) continue;
      const rawDec = own && ownLevel ? ownLevel : r.decision;
      const dec = rawDec === 'push' && this.downgraded.has(r.id) ? 'quiet' : rawDec;
      if (dec in ORDER) {
        const eff = capTier && ownLevel && ORDER[dec as Level] > ORDER[ownLevel] ? ownLevel : (dec as Level);
        if (!top || ORDER[eff] > ORDER[top]) top = eff;
      }
      if (lines.length >= LINES && !own) continue;
      const key = r.person_id ?? r.author_id ?? 'someone';
      const author = r.person_name ?? r.display_name ?? r.handle ?? 'Someone';
      const body = (previewText(namedTokens(s, c.network, r.body), r.kind) || (r.extra?.includes('"shared"') ? sharedLine(JSON.parse(r.extra)) : null) || (r.kind === 'media' ? 'Sent an attachment' : '')).slice(0, BODY);
      lines.push({ author, key, body, ts: r.ts });
      const icon = r.avatar_url ? s.media(r.avatar_url, r.seen_via ?? via) : r.person_avatar ? s.personPicture(r.person_id, r.person_avatar) : null;
      if (icon && small(icon)) icons[key] ??= icon;
      if (own) sender = { name: author, key, ...(icons[key] ? { icon: icons[key] } : {}) };
    }
    if (!sender) return null;
    lines.reverse();
    const shape = c.shape === 'direct' ? 'direct' : c.shape === 'channel' || c.shape === 'thread' ? 'channel' : 'group';
    const convIcon = shape === 'direct' ? sender.icon : this.groupIcon(c, via);
    const g: Omit<Grouped, 'alert'> = {
      count: Math.max(readTs?.unread ?? 0, others),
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
