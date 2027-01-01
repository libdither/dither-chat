/**
 * Shared types, pure helpers, dirty-tracking, and transaction wrapper for `Store` domain modules.
 *
 * Leaf module under `store/`: never imports `../store.ts` or any sibling `store/*` module at runtime.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { foldSearch as fold } from '@dither-chat/protocol';
import { sharedLine } from '../feed.ts';
import { alertBar, type Facts } from '../learn.ts';
import type { Replay } from '../preference-score.ts';
import type { MessageValue, ValueDecision } from '../value.ts';
import type { TableRow } from './rows.generated.ts';

/** Use TableRow for tables and projections. Dynamic joins and computed expressions have their own result shapes. */
export function query<R>(db: Database, sql: string) {
  return db.query<R, SQLQueryBindings[]>(sql);
}

/**
 * A history check can stop at a match or its count limit. Leaving a cached Bun SQLite
 * iterator early can keep it busy for the next chat, so own and close the statement.
 */
export function* scanRows<R>(db: Database, sql: string, ...args: SQLQueryBindings[]): Generator<R> {
  const stmt = db.prepare<R, SQLQueryBindings[]>(sql);
  try {
    yield* stmt.iterate(...args);
  } finally {
    stmt.finalize();
  }
}

export type Row = Record<string, any>;

/** A late acknowledgement or a saved-list refresh must not add a new copy after deletion or import undo. */
export function messageGone(db: Database, messageId: string): boolean {
  return !!db.query(`SELECT 1 FROM message WHERE id = ?1 AND deleted = 1
                     UNION ALL SELECT 1 FROM message_forget WHERE message_id = ?1`).get(messageId);
}

/**
 * Message predicates for conversation recency and default route selection:
 * explicitly deleted messages (including legacy rows with NULL gone_how) do not count,
 * while expired disappearing messages keep their place. Uses `IS` / `IS NOT` to stay two-valued when `gone_how` is NULL.
 */
export const notDeletedSql = (alias = ''): string => {
  const p = alias ? `${alias}.` : '';
  return `(${p}deleted = 0 OR ${p}gone_how IS 'disappeared')`;
};
export const isDeletedSql = (alias = ''): string => {
  const p = alias ? `${alias}.` : '';
  return `(${p}deleted = 1 AND ${p}gone_how IS NOT 'disappeared')`;
};

/** Recompute a conversation's latest message, ignoring explicitly deleted messages. */
export function refreshConversationLastMessage(db: Database, conversationId: string): void {
  const last = query<TableRow<'message', 'id' | 'ts'>>(db, `SELECT id, ts FROM message WHERE conversation_id = ? AND ${notDeletedSql()} ORDER BY ts DESC, id DESC LIMIT 1`).get(conversationId);
  db.query('UPDATE conversation SET last_message_id = ?, last_message_at = ? WHERE id = ?').run(last?.id ?? null, last?.ts ?? null, conversationId);
}

/** Merge the head of each ordered index range, keeping at most one page between ranges.
 * An IN over the same keys makes SQLite sort their entire history before the LIMIT. */
export function newestMessages(keys: string[], limit: number, read: (key: string) => Row[]): Row[] {
  let page: Row[] = [];
  for (const key of new Set(keys)) {
    const rows = read(key);
    if (!rows.length) continue;
    if (!page.length) page = rows;
    else page = page.concat(rows).sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, limit);
  }
  return page;
}

/** Ascending mirror of `newestMessages` for forward paging (`?after=`) and newer context halves. */
export function oldestMessages(keys: string[], limit: number, read: (key: string) => Row[]): Row[] {
  let page: Row[] = [];
  for (const key of new Set(keys)) {
    const rows = read(key);
    if (!rows.length) continue;
    if (!page.length) page = rows;
    else page = page.concat(rows).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
  }
  return page;
}

/** The colours accounts take in turn: a new account gets the first no other account has. */
export const ACCOUNT_COLORS = ['#F2A541', '#E86A92', '#B794F6', '#FF8C61', '#9BE15D', '#5CC8FF', '#F7D154', '#FF6B6B'];

export type AccountRow = TableRow<'account'> & { network: P.Network; status: P.AccountStatus };

export type MediaSigner = (raw: string | null | undefined, accountId: string | null | undefined) => string | null;

/** How a search is asked (Store.search): `typing`, as you type, skips the slow fallbacks; `people: false`, no people. */
export interface SearchOptions {
  typing?: boolean;
  people?: boolean;
}

/** Pre-merge rows captured so Same person? merges can be undone cleanly. */
export interface MergeSnapshot {
  persons: TableRow<'person'>[];
  identities: TableRow<'identity', 'id' | 'person_id'>[];
  chatRoutes: TableRow<'chat_route'>[];
  folderItems: TableRow<'folder_item'>[];
  notifyRules: TableRow<'notify_rule'>[];
}

/** Objects touched since the last flush; the server turns these into ClientEvents. */
export class Dirty {
  accounts = new Set<string>();
  identities = new Set<string>();
  persons = new Set<string>();
  spaces = new Set<string>();
  conversations = new Set<string>();
  /** Rooms with history inserted without a corresponding message event this turn. */
  backfilled = new Set<string>();
  /** live message id -> true; backfill only dirties the conversation */
  messages = new Map<string, boolean>();
  sends = false;
  requests = false;
  removed: P.ClientEvent[] = [];
  extra: P.ClientEvent[] = [];
  get empty() {
    return (
      !this.accounts.size &&
      !this.identities.size &&
      !this.persons.size &&
      !this.spaces.size &&
      !this.conversations.size &&
      !this.messages.size &&
      !this.sends &&
      !this.requests &&
      !this.removed.length &&
      !this.extra.length
    );
  }
}

export const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

const PREVIEW_LEN = 140;

/** Old reasons inferred a comparison from the rating, even when a rule overrode it. */
export function storedReason(text: string): string {
  return text.replace(/^((?:Urgent spoilage|Spoilage) ~[\d.]+m) (?:>|held under) /, '$1 vs ');
}

/** A stored decision as the app sees it. Chances from before the tiers (three of them) are not the two it reads. */
export function triageView(t: Row): P.TriageView {
  const probs = json<Partial<P.TriageProbs> | null>(t.probs, null);
  const marks: P.TriageMarks = { ...(t.alert_mark != null ? { alert: !!t.alert_mark } : {}), ...(t.less_mark ? { less: true } : {}) };
  const facts = typeof t.facts === 'string' && t.facts.includes('"judge"') ? json<Partial<Facts>>(t.facts, {}) : null;
  const judge = facts?.judge;
  return {
    decision: t.decision,
    ...(t.rating ? { rating: t.rating } : {}),
    ...(t.bell_answer ? { answer: t.bell_answer } : {}),
    score: t.score,
    reasons: json<string[]>(t.reasons, []).map(storedReason),
    decidedBy: t.decided_by,
    feedback: t.feedback,
    probs: probs && typeof probs.important === 'number' && typeof probs.alert === 'number' ? { alert: probs.alert, important: probs.important } : null,
    ...(Object.keys(marks).length ? { marks } : {}),
    ...(judge !== undefined ? { judge, bar: alertBar({ shape: facts!.shape ?? '', mention: !!facts!.mention, reply: !!facts!.reply }) } : {}),
    ...(typeof t.loud === 'number' ? { loudness: t.loud } : {}),
  };
}

/** What triage keeps of a message's loudness (loudness.ts). */
export interface StoredLoud extends P.LoudView {
  replay?: Replay;
  part?: { intimacy: number; recent: number; habit: number };
  why?: string[];
  moment?: string[];
  shadowVal?: ValueDecision;
  /** Mail and notices store their value alongside their existing breakdown. */
  messageValue?: MessageValue;
  legacyBand?: P.LoudBand;
}

/** A stored loudness as the Why sheet shows it. */
export function loudViewOf(raw: string | StoredLoud): P.LoudView | null {
  const v = typeof raw === 'string' ? json<StoredLoud | null>(raw, null) : raw;
  if (!v || typeof v.loudness !== 'number') return null;
  return {
    loudness: v.loudness,
    band: v.band,
    live: !!v.live,
    ...(v.rule ? { rule: v.rule } : {}),
    ...(v.parts ? { parts: v.parts } : {}),
    ...(v.shadowVal ? { value: v.shadowVal } : {}),
    reasons: (v.reasons ?? []).map((r) => ({ ...r, text: storedReason(r.text) })),
  };
}

export function previewOfRow(m: { body: string; kind: string; extra?: string | null }): string {
  const t = previewText(m.body, m.kind);
  if (t || !m.extra || !m.extra.includes('"shared"')) return t;
  return sharedLine(json<Record<string, unknown> | null>(m.extra, null)) ?? t;
}

export function previewText(body: string, kind: string): string {
  if (kind === 'encrypted') return 'Encrypted message';
  if (kind === 'sticker' && !body.trim()) return 'Sticker';
  const t = body
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\|\|([\s\S]*?)\|\|/g, '[spoiler]')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > PREVIEW_LEN ? t.slice(0, PREVIEW_LEN - 1) + '…' : t;
}

export const shownName = (r: Row): string => r.nickname || r.display_name || r.handle || r.native_id;
export const SHOWN = `COALESCE(NULLIF(i.nickname, ''), i.display_name, i.handle, i.native_id)`;

export const nameIn = (r: Row, field: unknown): string | null =>
  ((field === 'nickname' ? r.nickname : field === 'display' ? r.display_name : field === 'handle' ? r.handle : null) as string | null) || null;

export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);

export const searchKey = (ts: number, rowid: number) => Math.floor(ts) * 1024 + (rowid % 1024);

export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function normalizeForCompare(s: string): string {
  return s
    .replace(/<a?:(\w+):\d+>/g, '$1')
    .replace(/<@[!&]?\d+>|<#\d+>|@\S+|#\S+/g, '')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1$2')
    .replace(/[*_~|`>#\s\\]/g, '')
    .toLowerCase();
}

export function markSnippet(body: string, terms: string[], before = 60, len = 200): string {
  const words = terms.map(fold).filter(Boolean).sort((a, b) => b.length - a.length);
  const plain = () => body.slice(0, len) + (body.length > len ? '…' : '');
  if (!words.length) return plain();
  const lower = fold(body);
  const first = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0));
  if (!Number.isFinite(first)) return plain();
  // Map folded offsets back to the original spelling, including decomposed accents and ligatures.
  const offsets = [0];
  if (lower.length !== body.length) {
    let pos = 0;
    for (const ch of body) {
      pos += ch.length;
      for (let i = fold(ch).length; i > 0; i--) offsets.push(pos);
      offsets[offsets.length - 1] = pos;
      if (offsets.length > first + len + 1) break;
    }
  }
  const at = (i: number) => offsets[i] ?? i;
  const start = Math.max(0, first - before);
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gu');
  let pos = at(start);
  let out = start ? '…' : '';
  for (const m of lower.slice(start, start + len).matchAll(pattern)) {
    const i = start + m.index;
    out += body.slice(pos, at(i)) + '\u0001' + body.slice(at(i), at(i + m[0].length)) + '\u0002';
    pos = at(i + m[0].length);
  }
  return out + body.slice(pos, at(Math.min(lower.length, start + len))) + (lower.length > start + len ? '…' : '');
}

export { fold };

export function nameScore(name: string | null | undefined, word: string): number {
  if (!name) return 0;
  const n = fold(name);
  if (n === word) return 1;
  if (n.startsWith(word)) return 0.8;
  const at = n.indexOf(word);
  if (at < 0) return 0;
  return /[\p{L}\p{N}]/u.test(n[at - 1]!) ? 0.4 : 0.6;
}

export const statusText = (raw: string | null): string | null => {
  try {
    return (raw && (JSON.parse(raw) as { text?: string }).text) || null;
  } catch {
    return null;
  }
};

export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let pp: number[] = [];
  let p = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      c[j] = Math.min(p[j]! + 1, c[j - 1]! + 1, p[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) c[j] = Math.min(c[j]!, pp[j - 2]! + 1);
      low = Math.min(low, c[j]!);
    }
    if (low > max) return max + 1;
    [pp, p] = [p, c];
  }
  return Math.min(p[b.length]!, max + 1);
}

export function pickVia(rows: { via: string; url: string | null }[] | undefined, url: string): string | null {
  return rows?.find((r) => r.url === url)?.via ?? rows?.[0]?.via ?? null;
}

export const SYSTEM_LEAD = 5_000;
export const SYSTEM_TAIL = 120_000;
export const SETTABLE = new Set(['topic', 'bio', 'status', 'pronouns']);
export const PRESENCE_STATES = new Set<string>(['online', 'idle', 'dnd', 'offline']);
export const PRESENCE_DEVICES = new Set<string>(['desktop', 'mobile', 'web']);
export const BUSY_MS = 2000;

export function dbFilePath(db: Database): string | null {
  const f = db.filename;
  if (!f || f === ':memory:' || f.startsWith('file::memory:')) return null;
  return f;
}

export const sizeless = (atts: P.AttachmentFact[]) => atts.some((a) => a.kind === 'image' && (!a.width || !a.height));

export function reactionTs(ts: unknown, now = Date.now()): number | null {
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= 946_684_800_000 && ts <= now + 86_400_000 ? Math.round(ts) : null;
}

export function unreactView(raw: string | null): { data: P.UnreactData; seen?: true } {
  const d = json<{ key?: string; style?: P.ReactionStyle; cleared?: boolean; exact?: boolean; added?: number; addedExact?: boolean }>(raw, {});
  const data: P.UnreactData = {
    key: d.key ?? '',
    style: d.style ?? 'normal',
    ...(d.cleared ? { cleared: true as const } : {}),
    ...(typeof d.added === 'number' ? { added: d.added, ...(d.addedExact ? {} : { addedSeen: true as const }) } : {}),
  };
  return { data, ...(d.exact ? {} : { seen: true as const }) };
}

export function edgeView(e: Row): P.SpaceEdgeView {
  return { parentId: e.parent_id, childKind: e.child_kind, childId: e.child_id, position: e.position };
}

/** A history page's messages as they are stored: by native id, its time and whether it was new to the hub. */
export interface PageTap {
  accountId: string;
  conversation: string;
  seen: Map<string, { ts: number; fresh: boolean }>;
}

/**
 * Run a write callback atomically inside `BEGIN IMMEDIATE`, or inline when already inside an active transaction.
 * For top-level operations needing nested savepoint rollback, call `db.transaction(fn).immediate()` directly.
 */
export function writeTx<T>(db: Database, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn).immediate();
}
