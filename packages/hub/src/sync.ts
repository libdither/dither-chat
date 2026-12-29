/**
 * POST /api/sync: what a client that comes back needs, from its position in the journal (journal.ts, docs/sync.md).
 *
 * Everything but messages comes back as the live socket's own events, read as things are now: one per object that
 * changed since, removals included. Messages only for what the client holds: for each timeline it names, the messages
 * after the newest it has, and the ones it has that changed (edits, deletions, reactions, triage). A timeline too far
 * behind (more new messages than a page, or older than the journal) gets the newest page to replace what it holds.
 */
import { addOriginal, originalSources } from '@dither-chat/protocol';
import { resolveOriginals } from './store/system.ts';
import type * as P from '@dither-chat/protocol';
import { INBOX_DAYS, INBOX_LIMITS, MAX_SYNC_TIMELINES } from '@dither-chat/protocol';
import type { Attention } from './attention.ts';
import type { ChangeRow } from './journal.ts';
import type { Store } from './store.ts';
import type { Span } from './trace.ts';
import type { UsageStore } from './usage.ts';
import type { Devices } from './devices.ts';
import type { MailHub } from './mail/index.ts';
import type { SendQueue } from './sendqueue.ts';
import { rungChanges } from './rungs.ts';
import { requestViews } from './add.ts';
import { newestMessages } from './store/shared.ts';

type Row = Record<string, any>;

const PAGE = 60;
const INBOX_SCAN_LIMIT = 4096;
const INBOX_MAX = INBOX_LIMITS.notified + INBOX_LIMITS.digest + INBOX_LIMITS.drop;

interface SyncContext {
  store: Store;
  attention?: Attention;
  usage: UsageStore;
  devices?: Devices;
  mail?: MailHub;
  boot: string;
  sends?: SendQueue;
  build?: string;
  trace?: Span;
}

export function syncResponse(ctx: SyncContext, req: P.SyncRequest, now = Date.now()): P.SyncResponse {
  const { store } = ctx;
  const j = store.journal;
  const refused = j.refuse(req.v, req.epoch, req.since ?? j.seq);
  if (refused) return { full: true, reason: refused };
  const msgs: P.MessageView[] = [];
  const out: Extract<P.SyncResponse, { sync: unknown }> = { sync: j.position(), boot: ctx.boot, ...(ctx.build ? { build: ctx.build } : {}), events: [], timelines: [], identities: [], quoted: [] };

  if (req.since !== undefined) {
    out.events = changedSince(ctx, j.since(req.since));
    ctx.trace?.event('events', { count: out.events.length });
    out.selfPersonId = (store.one<Row>('SELECT id FROM person WHERE is_self = 1')?.id as string | undefined) ?? null;
    out.categoryProvider = store.categoryProvider;
    out.accountsManager = store.accountsManager;
    // History imports can change thousands of messages without a single inbox candidate.
    // Count a bounded prefix in the covering index before doing any message or triage lookups.
    const { n } = store.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM sync_change INDEXED BY sync_change_message
       WHERE kind = 'message' AND seq > ? LIMIT ?)`,
      req.since, INBOX_SCAN_LIMIT + 1,
    )!;
    if (n) out.reactionUsage = store.reactionUsage();
    ctx.trace?.event('reaction usage', { changes: n });
    const changed = inboxChanges(store, req.since, n);
    out.inbox = store.inboxMessages(now - INBOX_DAYS * 86_400_000, now, changed);
    if (!changed) out.inboxReplace = true;
    else {
      for (const m of out.inbox) changed.delete(m.id);
      if (changed.size) out.inboxRemoved = [...changed.keys()];
    }
    ctx.trace?.event('inbox', { count: out.inbox.length, replace: !changed });
    msgs.push(...out.inbox);
  }

  const held = new Map<string, number>();
  const sources: P.OriginalSources = new Map();
  const noticeTargets = new Set<string>();
  for (const t of (Array.isArray(req.timelines) ? req.timelines : []).slice(0, MAX_SYNC_TIMELINES)) {
    if (typeof t?.key !== 'string' || !/^[cpk]:[\w-]+$/.test(t.key)) continue;
    const tl = timeline(store, t);
    out.timelines.push(tl);
    msgs.push(...tl.messages);
    // A replacement supplies its own replies below. Shared targets need just the oldest cursor.
    if (!tl.replace && Array.isArray(t.quoteIds)) for (const id of t.quoteIds) {
      if (typeof id !== 'string') continue;
      held.set(id, Math.min(t.seq, held.get(id) ?? t.seq));
      const accounts = t.noticeQuoteAccounts?.[id];
      // A shared preview is unscoped, but its notice still needs access changes.
      if (Array.isArray(accounts)) noticeTargets.add(id);
      if (!Array.isArray(accounts) || !accounts.length) addOriginal(sources, id);
      else for (const a of accounts) if (typeof a === 'string' && a) addOriginal(sources, id, a);
    }
  }

  const have = new Set(msgs.map((m) => m.id));
  const want = originalSources(msgs);
  for (const id of have) want.delete(id);
  // The reply itself need not have changed. Probe the target and its journal row by ID,
  // including messages physically removed since the page was saved.
  if (held.size) {
    // Gaining access to a moved original changes its conversation, even if
    // the message itself is untouched. Only notice links depend on that access.
    const targets = store.raw<{ id: string; changed: number | null }>(
      `SELECT q.key AS id, (c.seq > q.value OR m.id IS NULL) AS changed FROM json_each(?) q
       LEFT JOIN sync_change c ON c.kind = 'message' AND c.id = q.key
       LEFT JOIN message m ON m.id = q.key
       LEFT JOIN sync_change v ON v.kind = 'conversation' AND v.id = m.conversation_id
       WHERE changed OR v.seq > q.value`, JSON.stringify(Object.fromEntries(held)),
    );
    // A new reference may share an unchanged original with an older reply or a different
    // observer's notice. Consider all those sources before invalidating the shared preview.
    const refresh = new Set(want.keys());
    for (const { id, changed } of targets) if (changed || noticeTargets.has(id)) refresh.add(id);
    for (const id of refresh) if (!have.has(id)) {
      const accounts = sources.get(id);
      if (accounts === null) addOriginal(want, id);
      else if (accounts) for (const a of accounts) addOriginal(want, id, a);
    }
  }
  if (want.size) {
    const { ids, hiddenNoticeQuotes } = resolveOriginals(store.db, want, { refresh: true });
    if (hiddenNoticeQuotes) out.hiddenNoticeQuotes = hiddenNoticeQuotes;
    if (ids.size) Object.assign(out, store.quoteTargets(ids));
  }
  out.identities = store.identitiesOf([...msgs, ...out.quoted]);
  return out;
}

/** Both limits fall back to the complete inbox. Truncating a patch could lose a removal or a higher ranked item. */
function inboxChanges(store: Store, since: number, count: number) {
  if (count > INBOX_SCAN_LIMIT) return undefined;
  if (!count) return new Map<string, P.TriageDecision | null>();
  const changes = store.raw<{ id: string; decision: P.TriageDecision | null }>(
    `SELECT c.id, t.decision FROM sync_change c INDEXED BY sync_change_message
     LEFT JOIN message m ON m.id = c.id LEFT JOIN triage t ON t.message_id = c.id
     WHERE c.kind = 'message' AND c.seq > ? AND (t.message_id IS NOT NULL OR m.id IS NULL OR m.deleted = 1)
     LIMIT ?`, since, INBOX_MAX + 1,
  );
  return changes.length <= INBOX_MAX ? new Map(changes.map((c) => [c.id, c.decision])) : undefined;
}

/** The events that bring a client from a position to now, in the order the live socket would send them. */
function changedSince(ctx: SyncContext, rows: ChangeRow[]): P.ClientEvent[] {
  const { store, attention, usage } = ctx;
  const ids = new Map<string, string[]>();
  for (const r of rows) (ids.get(r.kind) ?? ids.set(r.kind, []).get(r.kind)!).push(r.id);
  const of = (kind: string) => ids.get(kind) ?? [];
  const list = (kind: string) => ids.has(kind);
  const inList = (table: string, xs: string[]) => (xs.length ? store.raw(`SELECT * FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(xs)) : []);
  // Retire the old history before publishing a new conversation with the same ID.
  const purged = new Set(of('purged'));
  const out: P.ClientEvent[] = Array.from(purged, (id) => ({ t: 'conversation.removed', id }));
  const removed: P.ClientEvent[] = [];

  const accounts = new Map(inList('account', of('account')).map((r) => [r.id, r]));
  for (const id of of('account')) {
    const a = accounts.get(id);
    if (a) out.push({ t: 'account', account: store.accountView(a as any) });
    else removed.push({ t: 'account.removed', id });
  }
  // Identities are never taken back from a client: it keeps the ones its messages name.
  for (const i of store.identitiesByIds(of('identity'))) out.push({ t: 'identity', identity: i });
  const persons = new Map(inList('person', of('person')).map((r) => [r.id, r]));
  for (const id of of('person')) {
    const p = persons.get(id);
    if (p) out.push({ t: 'person', person: store.personView(p) });
    else removed.push({ t: 'person.removed', id });
  }
  const spaces = new Map(inList('space', of('space')).map((r) => [r.id, r]));
  for (const id of of('space')) {
    const s = spaces.get(id);
    if (s) out.push({ t: 'space', space: store.spaceView(s), edges: store.edgesOfSpace(id) });
    else removed.push({ t: 'space.removed', id });
  }
  const convs = new Map(store.conversationViews(of('conversation')).map((c) => [c.id, c]));
  for (const id of of('conversation')) {
    const c = convs.get(id);
    if (c) out.push({ t: 'conversation', conversation: c });
    else if (!purged.has(id)) removed.push({ t: 'conversation.removed', id });
  }
  out.push(...removed);

  if (list('folders')) out.push({ t: 'folders', folders: store.folders() });
  if (list('placePrefs')) out.push({ t: 'placePrefs', prefs: store.placePrefs() });
  if (list('categories')) out.push({ t: 'categories', categories: store.categories(), placeCategories: store.placeCategories() });
  if (list('rules')) out.push({ t: 'rules', rules: store.rules() });
  if (list('devices') && ctx.devices) out.push({ t: 'devices', devices: ctx.devices.list() });
  if (list('requests')) out.push({ t: 'requests', requests: requestViews(store) });
  // Whenever there are any, changed or not: a page back after a restart (whose rows left mid-send are now in doubt), or
  // opened from its kept copy, has the hub's sends as they are now, though nothing journaled a change since its
  // position. With none and no change, nothing: an empty catch-up stays empty.
  const sends = ctx.sends?.event();
  if (sends && (list('sends') || sends.rows.length)) out.push(sends);

  if (attention && list('attention')) {
    const xs = of('attention');
    if (xs.includes('*')) out.push({ t: 'attention', items: attention.list(), removed: [], replace: true });
    else {
      const items: P.AttentionView[] = [];
      const gone: string[] = [];
      for (const id of xs) {
        const v = attention.view(id);
        if (v) items.push(v);
        else gone.push(id);
      }
      out.push({ t: 'attention', items, removed: gone });
    }
  }
  if (list('presence')) {
    const xs = of('presence');
    if (xs.includes('*')) out.push({ t: 'presence', items: store.presenceNow.list(), removed: [], replace: true });
    else {
      const items: P.PresenceNowView[] = [];
      const gone: string[] = [];
      for (const id of xs) {
        const v = store.presenceNow.get(id);
        if (v) items.push(v);
        else gone.push(id);
      }
      out.push({ t: 'presence', items, removed: gone });
    }
  }
  if (list('about')) {
    const pairs = of('about')
      .map((raw) => {
        const i = raw.indexOf(':');
        if (i <= 0) return null;
        const kind = raw.slice(0, i);
        const id = raw.slice(i + 1);
        return kind === 'identity' || kind === 'conversation' || kind === 'space' ? { kind, id } : null;
      })
      .filter((x): x is { kind: 'identity' | 'conversation' | 'space'; id: string } => !!x);
    if (pairs.length) {
      const atByTarget = new Map(
        (
          store.raw(
            `SELECT target_id, MAX(fetched_at) AS at FROM about WHERE target_id IN (SELECT value FROM json_each(?)) GROUP BY target_id`,
            JSON.stringify(pairs.map((p) => p.id)),
          ) as { target_id: string; at: number }[]
        ).map((r) => [r.target_id, r.at]),
      );
      for (const p of pairs) {
        const at = atByTarget.get(p.id);
        if (at !== undefined) out.push({ t: 'about', targetKind: p.kind, targetId: p.id, at });
      }
    }
  }
  if (list('usage')) {
    const xs = of('usage');
    if (xs.includes('*')) out.push({ t: 'usage', places: usage.list(), removed: [], replace: true });
    else {
      const places = xs.map((k) => ({ kind: k.slice(0, k.indexOf(':')) as P.UsageKind, id: k.slice(k.indexOf(':') + 1) }));
      const kept = usage.get(places);
      const have = new Set(kept.map((u) => `${u.kind}:${u.id}`));
      out.push({ t: 'usage', places: kept, removed: places.filter((p) => !have.has(`${p.kind}:${p.id}`)) });
    }
  }
  if (list('arrange')) out.push({ t: 'arrange', arrange: usage.arrange() });
  if (list('rung')) for (const e of rungChanges(store.db, of('rung'))) out.push(e);
  if (ctx.mail) out.push(...mailSince(ctx.mail, of, list));
  return out;
}

/** Mail's part (docs/mail.md): access, accounts, mailboxes, threads and routes, read as they are now. */
function mailSince(mail: MailHub, of: (kind: string) => string[], list: (kind: string) => boolean): P.ClientEvent[] {
  const out: P.ClientEvent[] = [];
  const st = mail.store;
  if (list('mailAccess')) out.push({ t: 'mail.access', access: mail.access() });
  const gone: P.ClientEvent[] = [];
  for (const id of of('mailAccount')) {
    const a = st.account(id);
    if (a && !a.hidden) out.push({ t: 'mail.account', account: st.accountView(a) });
    else gone.push({ t: 'mail.account.removed', id });
  }
  for (const id of of('mailboxes')) if (st.account(id)) out.push({ t: 'mail.mailboxes', accountId: id, mailboxes: st.mailboxes(id).map((b) => st.mailboxView(b)) });
  // The outbox is not journaled: its whole list, as it is now (slice 5).
  if (mail.backend) out.push({ t: 'mail.outbox', items: mail.outbox.views() });
  const ids = of('mailThread');
  if (ids.length) {
    const threads = st.threadViews(ids);
    const have = new Set(threads.map((t) => t.id));
    out.push({ t: 'mail.threads', threads, removed: ids.filter((id) => !have.has(id)) });
  }
  if (mail.chats && list('mailChat')) out.push(mail.chats.changed(of('mailChat')));
  const stale = of('mailList');
  if (stale.length) out.push({ t: 'mail.lists', stale });
  out.push(...gone);
  return out;
}

function timeline(store: Store, t: P.SyncTimelineRequest): P.SyncTimeline {
  const j = store.journal;
  const person = t.key.startsWith('p:');
  // A channel's stream (`k:<channel>`): the channel and its threads. A thread new since keeps the copy: its messages
  // are newer than what is held, or come as changes; one moved out of a thread asks for a fresh page (lostHistory below).
  const stream = t.key.startsWith('k:');
  const id = t.key.slice(2);
  const convs = person ? store.personDirects(id) : stream ? store.channelStream(id) : [id];
  const list = JSON.stringify(convs);
  const extra = person || stream ? { conversationIds: convs } : {};
  const newest = Number(t.newest) || 0;
  const oldest = Number(t.oldest) || 0;
  const hi = typeof t.newestId === 'string' && t.newestId;
  const lo = typeof t.oldestId === 'string' && t.oldestId;
  // Walk message_conv_ts per conversation. The delta and the fresh page use the same order.
  const latest = (n: number, all = false) => {
    const range = all ? '' : hi ? 'AND (ts, id) > (?, ?)' : 'AND ts > ?';
    const args = all ? [] : hi ? [newest, hi] : [newest];
    const q = store.db.query(`SELECT * FROM message WHERE conversation_id = ? ${range} ORDER BY ts DESC, id DESC LIMIT ?`);
    return newestMessages(convs, n, (cid) => q.all(cid, ...args, n) as Row[]);
  };

  let newer: Row[] = [];
  const regrouped =
    (person && (!Array.isArray(t.conversationIds) || [...t.conversationIds].sort().join() !== [...convs].sort().join())) ||
    // A stream whose copy spans a thread no longer under the channel (gone, or moved to another): a fresh page.
    (stream && Array.isArray(t.conversationIds) && ((under) => t.conversationIds!.some((c) => !under.has(c)))(new Set(convs)));
  // A delta cannot take away a message that moved out or a room's purged history. A fresh page does.
  // Drive both journal reads from these distinct conversation IDs. With an IN subquery SQLite
  // can walk every change of that kind since the cursor once for each held timeline.
  const lostHistory = () => !!store.one(
    `SELECT 1 FROM json_each(?) AS rooms CROSS JOIN sync_change c ON c.id = rooms.value
     WHERE c.kind IN ('movedOut', 'purged') AND c.seq > ? LIMIT 1`,
    list, t.seq,
  );
  let behind = typeof t.seq !== 'number' || t.seq < j.floor || t.seq > j.seq || regrouped || lostHistory();
  if (!behind && t.newer !== false) {
    newer = latest(PAGE + 1);
    behind = newer.length > PAGE;
  }
  if (behind) {
    const rows = latest(PAGE + 1, true);
    return { key: t.key, messages: store.messageViews(rows.slice(0, PAGE).reverse()), replace: true, hasMore: rows.length > PAGE, ...extra };
  }
  // A detached window must not expand at either edge. In a live chat, a new arrival can tie
  // the earliest visible time but sort before its ID. The client keeps its paging cursor.
  const fixed = t.newer === false && lo;
  const changed = store.raw(
    `SELECT m.* FROM json_each(?) AS rooms CROSS JOIN sync_change c ON c.conv = rooms.value
     JOIN message m ON m.id = c.id
     WHERE c.kind = 'message' AND c.seq > ?
       AND ${fixed ? '(m.ts, m.id) >= (?, ?)' : 'm.ts >= ?'} AND ${hi ? '(m.ts, m.id) <= (?, ?)' : 'm.ts <= ?'}`,
    list, t.seq, oldest, ...(fixed ? [lo] : []), newest, ...(hi ? [hi] : []),
  );
  const rows = [...changed, ...newer].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { key: t.key, messages: store.messageViews(rows), replace: false, ...extra };
}
