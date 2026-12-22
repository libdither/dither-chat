import type * as P from '@dither-chat/protocol';
import { db, inbox, mailTriage } from '../state.ts';
import { accountsDataVersion, mailDataVersion, onBootstrapReset, placesDataVersion } from '../versions.ts';
import { isMailItem, triageBoard, type Board, type BoardItem } from '../board.ts';
import { mailInboxRows } from '../mail/model.ts';
import { chatKey, groupChats } from '../chatroutes.ts';
import { channelKey, groupChannels } from '../channelrows.ts';
import { isQuietConv } from '../feedKeys.ts';
import { approvalChats, type ApprovalChatSummary } from '../approvals.ts';
import { requestSummary } from '../requestfeed.ts';
import { requestsChatSummary, type RequestsChatSummary } from '../requestsSummary.ts';
import { loadNotices, noticesPage } from '../notices.ts';
import { afterContent } from '../boot.ts';
import { placesMemo } from './cache.ts';
import { chatPersonOf, directsOf, heldByRequest, visibleAccount, visibleConv } from './conversation.ts';
import { identityName } from './identity.ts';
import { unreadOf } from './unread.ts';

let mailMemo: { places: number; mail: number; rows: InboxRow[]; waiting: boolean } | null = null;
let inboxAllMemo: {
  places: number;
  mail: number;
  notices: unknown;
  approvals: unknown;
  reqSummary: unknown;
  reqs: unknown;
  rows: InboxRow[];
} | null = null;

onBootstrapReset(() => {
  mailMemo = null;
  inboxAllMemo = null;
  attentionAccounts = null;
  boardCache = null;
  lastMissingNotices = '';
});

/** What the hub says about how much a row of the inbox needs you (docs/inbox.md). */
interface InboxScore {
  /** The conversation's id, or the mail thread's. */
  key: string;
  score: number;
  /** It needs you: an answer, something to read, a conversation going on. Shows the ↩ of a turn you owe. */
  needs: boolean;
  reasons: string[];
  owedSince: number | null;
}
/** One row of the inbox: a conversation, a thread of mail, an unread notice, an approval chat, or Requests. */
export type InboxRow = ConvInboxRow | MailInboxRow | NoticeInboxRow | ApprovalInboxRow | RequestsInboxRow;
export interface ConvInboxRow extends InboxScore {
  kind: 'conv';
  /** The conversation; for a chat of several routes, the one with the latest message (what a click opens). */
  conv: P.ConversationView;
  /**
   * A person reached by several routes is one row (docs/inbox.md, chatroutes.ts): every route of theirs in the inbox,
   * newest first, and the person. Its key is `person:<id>`.
   */
  chat?: { person: P.PersonView; routes: P.ConversationView[] };
  /**
   * A channel's threads as one row (docs/inbox.md "One row per channel", channelrows.ts): the channel (`conv` too, what
   * a click opens), every conversation of the row (its threads in the inbox, and the channel where it had a row of its
   * own), newest first, the threads alone, and the part whose message the row shows. Its key is `channel:<id>`.
   */
  channel?: { parent: P.ConversationView; parts: P.ConversationView[]; threads: P.ConversationView[]; latest: P.ConversationView; last: number };
  /** The mail threads folded into a person's row (foldMailIntoChats): what its ↩ marks as mail (ui/ReplyMark.tsx). */
  mailThreads?: string[];
}
export interface MailInboxRow extends InboxScore {
  kind: 'mail';
  thread: P.MailThreadView;
}
export interface NoticeInboxRow extends InboxScore {
  kind: 'notice';
  notice: P.NoticeView;
}
export interface ApprovalInboxRow extends InboxScore {
  kind: 'approval';
  approvalChat: ApprovalChatSummary;
}
export interface RequestsInboxRow extends InboxScore {
  kind: 'requests';
  summary: RequestsChatSummary;
}

/** A conversation row's conversations: its one, every route of a chat, or a channel's and its threads'. */
export const rowConvs = (r: ConvInboxRow) => r.chat?.routes ?? r.channel?.parts ?? [r.conv];
/** The latest message of a row, anyone's (a channel's row: of its threads that are not muted, while there are some). */
export const rowLast = (r: InboxRow) =>
  r.kind === 'conv'
    ? (r.channel?.last ?? r.conv.lastMessageAt ?? 0)
    : r.kind === 'mail'
      ? r.thread.lastAt
      : r.kind === 'approval'
        ? r.approvalChat.lastAt
        : r.kind === 'requests'
          ? r.summary.lastAt
          : r.notice.at;
/** One other person: a DM, a mail thread between you and one other, an approval chat (Alerts, Accounts), or Requests. */
export const rowDirect = (r: InboxRow) =>
  r.kind === 'conv' ? r.conv.shape === 'direct' : r.kind === 'mail' ? r.thread.participants <= 2 : r.kind === 'approval' || r.kind === 'requests';
/** Muted here or on its network: below everything else. Notes to self notify nobody, which is not the same. */
export const rowMuted = (r: InboxRow) => (r.kind === 'conv' ? r.conv.shape !== 'self' && rowConvs(r).every((c) => unreadOf(c).muted) : r.kind === 'mail' ? r.thread.muted : false);

/** DMs, group chats, notes to self and rooms outside a space are always in the inbox; anything else only while the hub lists it. */
const inboxShape = (c: P.ConversationView) => c.shape === 'direct' || c.shape === 'group' || c.shape === 'self' || (c.shape === 'channel' && !c.spaceIds.length);

/**
 * Before the hub has scored a conversation (a fresh one, or a hub that predates scores): unread first, then the
 * latest, much as the inbox used to be.
 */
function unscored(c: P.ConversationView): ConvInboxRow {
  const u = unreadOf(c);
  const needs = !u.muted && u.badge > 0;
  const age = Math.max(0, Date.now() - (c.lastMessageAt ?? 0));
  return { kind: 'conv', key: c.id, conv: c, score: (needs ? 30 : 0) + 10 * 2 ** (-age / 86_400_000) - (u.muted ? 50 : 0), needs, reasons: [], owedSince: null };
}

/**
 * The channel whose inbox row a thread folds into (docs/inbox.md "One row per channel"): its parent, a Zulip channel,
 * a Discord channel or forum, a Matrix room. Null for anything else, for a thread whose parent this page does not hold
 * (it keeps a row of its own), and for a thread of a DM (a DM's row is the person's).
 */
function threadParentOf(c: P.ConversationView | null | undefined): P.ConversationView | null {
  if (c?.shape !== 'thread' || !c.parentId) return null;
  const parent = db.conversations.peek(c.parentId);
  return parent && hasThreads(parent) ? parent : null;
}

/**
 * A place whose inbox row is a channel's row (`channel:<id>`), whether or not a thread of it is listed now: one with
 * threads, not a DM. So its key holds while its threads are read or come unread, and the hold on the open row with it.
 */
const hasThreads = (c: P.ConversationView) => c.shape !== 'direct' && c.shape !== 'thread' && !!db.threads.get(c.id)?.length;

/**
 * A channel's threads with something unread (or a mention), whether or not the hub lists them: what its inbox row
 * counts and opens on (docs/inbox.md "One row per channel"). Unsorted; a busy Zulip channel has a thousand topics, so
 * this is one pass, once per change.
 */
export function unreadThreadsOf(channelId: string): P.ConversationView[] {
  return placesMemo(
    'ut',
    channelId,
    () => {
      const out: P.ConversationView[] = [];
      for (const id of db.threads.get(channelId) ?? []) {
        const t = db.conversations.peek(id);
        if (t && t.vantages.some((v) => v.unread || v.mentions) && visibleConv(t)) out.push(t);
      }
      return out;
    },
    (prev, ids) => {
      for (const id of ids) if (db.conversations.peek(id)?.parentId === channelId) return undefined;
      return prev;
    },
  );
}

/**
 * A conversation's row in the inbox: its own id, `person:<id>` for a route of a chat of several, or `channel:<id>` for
 * a thread and for a place with threads.
 */
export function inboxKeyOf(convId: string): string {
  const c = db.conversations.peek(convId);
  const parent = threadParentOf(c);
  if (parent) return channelKey(parent.id);
  if (c && hasThreads(c)) return channelKey(c.id);
  const p = chatPersonOf(c);
  return p ? chatKey(p.id) : convId;
}

type BaseRow = ConvInboxRow & { last: number; unread: number; badge: number; muted: boolean };

/** A conversation's own row before grouping, or null where it has none. */
function baseRow(c: P.ConversationView, held: Set<string>): BaseRow | null {
  if (c.frozen) return null;
  const a = db.attention.get(c.id);
  // A network's notifications are the Feed page's Activity (docs/feed.md "The Feed page"); logged posts none.
  if ((!a && !inboxShape(c)) || !visibleConv(c) || held.has(c.id) || isQuietConv(c)) return null;
  const row: ConvInboxRow = a ? { kind: 'conv', key: c.id, conv: c, score: a.score, needs: a.needs, reasons: a.reasons, owedSince: a.owedSince } : unscored(c);
  if (!row.needs && c.shape !== 'self' && db.placePrefs.get(`conversation:${c.id}`)?.hidden) return null;
  const u = unreadOf(c);
  return { ...row, last: c.lastMessageAt ?? 0, unread: u.unread, badge: u.badge, muted: u.muted };
}

function convRows(): ConvInboxRow[] {
  return placesMemo('inboxConvRows', '',
    () => {
      const base = new Map<string, BaseRow>();
      const unscored = new Set<string>();
      const held = heldByRequest();
      for (const c of db.conversations.peekValues()) {
        const row = baseRow(c, held);
        if (row) {
          base.set(c.id, row);
          if (!db.attention.has(c.id)) unscored.add(c.id);
        }
      }
      return { base, unscored, out: groupRows([...base.values()]) };
    },
    // A message, a read or a new score: those conversations' rows made again in their places, and only the rows not yet
    // scored by the hub (`unscored`, typically small), whose order moves with the time.
    (prev, ids) => {
      const held = heldByRequest();
      const base = new Map(prev.base);
      const unscored = new Set(prev.unscored);
      for (const id of ids) {
        const c = db.conversations.peek(id);
        const row = c ? baseRow(c, held) : null;
        if (!row !== !base.has(id)) return undefined;
        if (row) {
          base.set(id, row);
          if (db.attention.has(id)) unscored.delete(id);
          else unscored.add(id);
        }
      }
      for (const id of unscored) {
        if (ids.has(id)) continue;
        if (db.attention.has(id)) {
          unscored.delete(id);
          continue;
        }
        const row = base.get(id);
        if (!row) {
          unscored.delete(id);
          continue;
        }
        const again = baseRow(row.conv, held);
        if (!again) return undefined;
        base.set(id, again);
      }
      return { base, unscored, out: groupRows([...base.values()]) };
    },
    true, // a person's first email route makes their DM a chat, grouped with the rest (groupRows)
  ).out;
}

/** Rows grouped: a person's routes as one, a channel's threads as one. */
function groupRows(rows: BaseRow[]): ConvInboxRow[] {
  // A person's routes as one row: ranked, kept and drawn as one (chatroutes.ts).
  const g = groupChats(rows, (r) => chatPersonOf(r.conv)?.id ?? null);
  // A channel's threads as one row, with the channel's own where it has one (channelrows.ts).
  const f = groupChannels(
    g.rows,
    (r) => threadParentOf(r.conv)?.id ?? null,
    (r) => r.conv.id,
    (r) => hasThreads(r.conv),
  );
  const out: ConvInboxRow[] = f.rows;
  for (const ch of g.chats)
    out.push({ kind: 'conv', key: ch.key, conv: ch.latest.conv, score: ch.score, needs: ch.needs, reasons: ch.reasons, owedSince: ch.owedSince, chat: { person: db.persons.peek(ch.personId)!, routes: ch.parts.map((r) => r.conv) } });
  for (const ch of f.channels) {
    const parent = db.conversations.peek(ch.channelId)!;
    const parts = ch.parts.map((r) => r.conv);
    const channel = { parent, parts, threads: parts.filter((c) => c !== parent), latest: ch.latest.conv, last: ch.last };
    out.push({ kind: 'conv', key: ch.key, conv: parent, score: ch.score, needs: ch.needs, reasons: ch.reasons, owedSince: ch.owedSince, channel });
  }
  return out;
}

/** Mail threads the hub lists in the inbox (`AttentionView.kind` 'mail'), with the thread the page holds. */
const mailRows = (): MailInboxRow[] => mailInboxRows(db.attention.values(), db.mail).map((r) => ({ kind: 'mail', ...r }));

let lastMissingNotices = '';
/** Unread notices the hub lists in the unified inbox (`AttentionView.kind` 'notice'), matched against `noticesPage`. */
function noticeRows(): NoticeInboxRow[] {
  const page = noticesPage.peek();
  const byId = page ? new Map(page.items.map((n) => [n.id, n])) : null;
  const out: NoticeInboxRow[] = [];
  const missing: string[] = [];
  for (const a of db.attention.values()) {
    if (a.kind !== 'notice') continue;
    const n = byId?.get(a.id);
    if (n && n.unread) out.push({ kind: 'notice', key: n.id, notice: n, score: a.score, needs: a.needs, reasons: a.reasons, owedSince: null });
    else if (!n) missing.push(a.id);
  }
  if (missing.length && typeof window !== 'undefined') {
    const key = missing.sort().join(',');
    if (key !== lastMissingNotices) {
      lastMissingNotices = key;
      afterContent(() => void loadNotices());
    }
  } else if (!missing.length) {
    lastMissingNotices = '';
  }
  return out;
}

function approvalRows(): ApprovalInboxRow[] {
  const list = approvalChats.peek();
  if (!list.length) return [];
  const now = Date.now();
  return list.map((c) => {
    const ageDays = Math.max(0, (now - c.lastAt) / 86_400_000);
    const decay = 2 ** (-ageDays / 3);
    const score = c.waiting > 0 ? 72 + Math.min(8, c.waiting * 2) : c.unread > 0 ? 38 * (0.4 + 0.6 * decay) : 14 * decay;
    const reasons = c.waiting > 0 ? [`${c.waiting} approval${c.waiting === 1 ? '' : 's'} waiting`] : c.unread > 0 ? [`${c.unread} unread`] : [`Recent ${c.name.toLowerCase()}`];
    return {
      kind: 'approval',
      key: c.id,
      approvalChat: c,
      score: Math.round(score * 10) / 10,
      needs: c.waiting > 0 || c.unread > 0,
      reasons,
      owedSince: c.waiting > 0 ? c.lastAt : null,
    };
  });
}

function requestsInboxRows(): RequestsInboxRow[] {
  const summary = requestsChatSummary(db.requests, requestSummary.peek(), (id) => (id ? identityName(id) : 'Someone'));
  if (!summary) return [];
  const ageDays = Math.max(0, (Date.now() - summary.lastAt) / 86_400_000);
  const decay = 2 ** (-ageDays / 3);
  const score = summary.waiting > 0 ? 68 + Math.min(8, summary.waiting * 2) : 14 * decay;
  const reasons =
    summary.waiting > 0
      ? [`${summary.waiting} request${summary.waiting === 1 ? '' : 's'} waiting`]
      : [summary.spam > 0 ? `${summary.spam} filed as spam` : 'Recent requests'];
  return [
    {
      kind: 'requests',
      key: 'requests',
      summary,
      score: Math.round(score * 10) / 10,
      needs: summary.waiting > 0,
      reasons,
      owedSince: summary.lastWaitingAt,
    },
  ];
}

/** Every inbox row, in no particular order: arrange it with inbox.ts. A hidden group only shows while it needs you. */
export function inboxRows(): InboxRow[] {
  const places = placesDataVersion();
  const mail = db.mail.accounts.size ? mailDataVersion() : 0;
  const noticesVal = noticesPage.peek();
  const approvalsVal = approvalChats.peek();
  const reqSummaryVal = requestSummary.peek();
  if (
    inboxAllMemo &&
    inboxAllMemo.places === places &&
    inboxAllMemo.mail === mail &&
    inboxAllMemo.notices === noticesVal &&
    inboxAllMemo.approvals === approvalsVal &&
    inboxAllMemo.reqSummary === reqSummaryVal &&
    inboxAllMemo.reqs === db.requests
  ) {
    return inboxAllMemo.rows;
  }
  const convs = convRows();
  let base: InboxRow[] = convs;
  if (db.mail.accounts.size) {
    // Mail moves on its own version (versions.ts): the rows are made again when either places or mail moved.
    if (mailMemo?.places !== places || mailMemo.mail !== mail) {
      const rows = mailRows();
      let scored = 0;
      for (const a of db.attention.values()) if (a.kind === 'mail') scored++;
      mailMemo = { places, mail, rows: foldMailIntoChats(convs, rows), waiting: scored > rows.length };
    }
    base = mailMemo.rows;
  }
  const notices = noticeRows();
  const approvals = approvalRows();
  const reqs = requestsInboxRows();
  const rows = !notices.length && !approvals.length && !reqs.length ? base : [...base, ...notices, ...approvals, ...reqs];
  inboxAllMemo = { places, mail, notices: noticesVal, approvals: approvalsVal, reqSummary: reqSummaryVal, reqs: db.requests, rows };
  return rows;
}

/**
 * Mail as chats (docs/mail.md "Mail as chats"): a thread between you and one person is part of their chat, so its row
 * is theirs. It joins the person's row (ranked by the best of the two, needing you if either does), or, where they
 * have none yet, becomes the row of its email route. A thread with others stays a row of its own, which opens as a
 * chat of its own.
 */
function foldMailIntoChats(convs: InboxRow[], mails: MailInboxRow[]): InboxRow[] {
  const out = [...convs];
  const byPerson = new Map<string, number>();
  out.forEach((r, i) => {
    if (r.kind !== 'conv') return;
    const pid = r.chat?.person.id ?? (r.conv.shape === 'direct' ? r.conv.peerPersonId : null);
    if (pid) byPerson.set(pid, i);
  });
  for (const m of mails) {
    const route = personRouteOf(m.thread);
    if (!route) {
      out.push(m);
      continue;
    }
    const pid = route.peerPersonId!;
    const at = byPerson.get(pid);
    const person = db.persons.peek(pid);
    if (at === undefined) {
      byPerson.set(pid, out.length);
      out.push({ kind: 'conv', key: chatKey(pid), conv: route, score: m.score, needs: m.needs, reasons: m.reasons, owedSince: m.owedSince, mailThreads: [m.thread.id], ...(person ? { chat: { person, routes: [route] } } : {}) });
      continue;
    }
    const r = out[at] as ConvInboxRow;
    const routes = r.chat?.routes ?? [r.conv];
    const later = (m.thread.lastAt ?? 0) > (r.conv.lastMessageAt ?? 0);
    out[at] = {
      ...r,
      key: chatKey(pid),
      conv: later ? route : r.conv,
      score: Math.max(r.score, m.score),
      needs: r.needs || m.needs,
      reasons: [...new Set([...r.reasons, ...m.reasons])],
      owedSince: r.owedSince === null ? m.owedSince : m.owedSince === null ? r.owedSince : Math.min(r.owedSince, m.owedSince),
      chat: { person: r.chat?.person ?? person!, routes: routes.includes(route) ? routes : later ? [route, ...routes] : [...routes, route] },
      mailThreads: [...(r.mailThreads ?? []), m.thread.id],
    };
  }
  return out;
}

/** The email route a mail thread is part of, when it is between you and one person (the hub's place for it). */
export function personRouteOf(t: P.MailThreadView): P.ConversationView | null {
  if (t.class === 'bulk' || t.personIds.length !== 1 || t.participants > 2) return null;
  const pid = t.personIds[0];
  if (!db.persons.peekHas(pid)) return null;
  const theirs = t.from.find((f) => !f.self && f.personId === pid)?.email.toLowerCase();
  for (const c of directsOf(pid)) {
    if (c.network !== 'email' || c.vantages[0]?.accountId !== t.accountId) continue;
    if (!theirs || c.nativeId === theirs) return c;
  }
  return null;
}

/**
 * The hub listed a mail thread the page does not hold yet: its view comes with a mail event, which the inbox then
 * waits for. Otherwise mail events leave the list alone (each mail row follows its own thread).
 */
export function mailRowsWaiting(): boolean {
  inboxRows();
  return !!db.mail.accounts.size && !!mailMemo?.waiting;
}

let attentionAccounts: { v: number; list: P.AccountView[] } | null = null;
/** Accounts that need you to act (a QR to scan, a login): the rows above the conversations. */
export function accountsNeedingYou(): P.AccountView[] {
  const v = accountsDataVersion();
  if (attentionAccounts?.v !== v) attentionAccounts = { v, list: [...db.accounts.peekValues()].filter((a) => a.attention && visibleAccount(a.id)) };
  return attentionAccounts.list;
}

/** A triaged message you have not read: its conversation has unread messages, and you last read it before this one. */
function messageUnread(m: P.MessageView): boolean {
  const c = db.conversations.peek(m.conversationId);
  return !!c && c.vantages.some((v) => (v.lastReadTs ?? 0) < m.ts) && unreadOf(c).unread > 0;
}

/** A mail message on How it sorts you have not read: as its thread says, if held, else as the hub said. */
function mailUnread(m: P.MailTriageItem): boolean {
  const t = db.mail.threads.get(m.threadId);
  return t ? t.unread > 0 && m.unread : m.unread;
}

/** A board card you have not read, chat or mail. */
export const boardUnread = (m: BoardItem) => (isMailItem(m) ? mailUnread(m) : messageUnread(m));

let boardCache: { inbox: P.MessageView[]; mailTriage: P.MailTriageItem[]; places: number; mail: number; value: Board } | null = null;
/** How it sorts' lists and counts (board.ts), for what is shown here: chat's messages and mail's. */
export function board(): Board {
  const inb = inbox.value;
  const mt = mailTriage.value;
  const pv = placesDataVersion();
  const mv = mailDataVersion();
  if (boardCache && boardCache.inbox === inb && boardCache.mailTriage === mt && boardCache.places === pv && boardCache.mail === mv) return boardCache.value;
  const value = triageBoard<BoardItem>([...inb, ...mt], {
    now: Date.now(),
    shown: (m) => {
      if (isMailItem(m)) return db.mail.accounts.has(m.accountId);
      const c = db.conversations.peek(m.conversationId);
      return !!c && visibleConv(c);
    },
    unread: boardUnread,
  });
  boardCache = { inbox: inb, mailTriage: mt, places: pv, mail: mv, value };
  return value;
}

/** Alerts and Conversation messages of the last week you have not read yet: the inbox button's count. The list does not count. */
export function inboxBadge(): number {
  const b = board();
  return b.alertsUnread + b.conversationsUnread;
}
