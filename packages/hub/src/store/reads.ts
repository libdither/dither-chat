/** An account's read point and its three counters move together in the caller's write transaction. */
import type { AdapterEvent } from '@dither-chat/protocol';
import type { Store } from '../store.ts';
import { query } from './shared.ts';

type Host = Pick<Store, 'db' | 'selfIdentities'>;
type Counts = { unread: number; mentions: number; wildcards: number };
type Read = Pick<Extract<AdapterEvent, { t: 'read' }>, 'upToTs' | 'manual' | 'unread' | 'mentions' | 'wildcards'>;

// Keep the range scan on this conversation. Looking up all message_seen rows for an account first would
// make even reading the newest message proportional to the size of the account. Old copies lack mention.
function seenAfter(variant: string | null): string {
  // A followed post gets news when a check finds a reply, even if it was written before the last read.
  const range = variant === 'follow'
    ? 'post_follow_found f CROSS JOIN message m ON m.id = f.message_id AND m.conversation_id = f.conversation_id'
    : 'message m';
  const position = variant === 'follow' ? 'f.conversation_id = ? AND f.at > ?' : 'm.conversation_id = ? AND m.ts > ?';
  return `FROM ${range} CROSS JOIN message_seen s ON s.message_id = m.id AND s.account_id = ?
    WHERE ${position} AND m.deleted = 0 AND m.imported = 0 AND s.mention IS NOT -1`;
}

function countAfter(host: Host, cid: string, accountId: string, after: number, variant: string | null): Counts {
  return query<Counts>(host.db, `SELECT COUNT(*) AS unread,
      COALESCE(SUM(COALESCE(s.mention > 0, m.mentions_self)), 0) AS mentions,
      COALESCE(SUM(COALESCE(s.mention = 2, m.mentions_self * m.mentions_all)), 0) AS wildcards
    ${seenAfter(variant)} AND s.read_ahead IS NULL
      AND (m.author_id IS NULL OR m.author_id NOT IN (SELECT value FROM json_each(?)))`)
    .get(accountId, cid, after, JSON.stringify([...host.selfIdentities]))!;
}

// A network total may include more history than we have. Older adapters can omit the wildcard split.
function networkCounts(host: Host, cid: string, accountId: string, at: number, variant: string | null, unread: number, mentions = 0, wildcards?: number): Counts {
  mentions = Math.max(0, mentions);
  const all = wildcards ?? (mentions ? countAfter(host, cid, accountId, at, variant).wildcards : 0);
  return { unread: Math.max(0, unread), mentions, wildcards: Math.max(0, Math.min(mentions, all)) };
}

/** False for a superseded position. A stale read must neither replace newer counts nor send an old receipt. */
export function applyRead(
  host: Host, cid: string, accountId: string, read: Read,
  { own = false, full = false, importRun = null }: { own?: boolean; full?: boolean; importRun?: string | null } = {},
): boolean {
  const { db } = host;
  const v = query<{ last_read_ts: number | null; variant: string | null }>(db,
    `SELECT v.last_read_ts, c.variant FROM vantage v JOIN conversation c ON c.id = v.target_id
     WHERE v.account_id = ? AND v.target_kind = 'conversation' AND v.target_id = ?`).get(accountId, cid);
  if (!v) return false;
  // Matrix and WhatsApp use zero for a count without a position. Only an explicit rewind can move back.
  const manual = read.manual === true;
  const countOnly = !manual && read.upToTs === 0 && read.unread !== undefined;
  const previous = v.last_read_ts ?? 0;
  const at = countOnly ? previous : full ? Math.max(previous, read.upToTs) : read.upToTs;
  // Self history only implies an advance. A tie preserves a network total at that position.
  if (!manual && v.last_read_ts !== null && (at < v.last_read_ts || (own && at === v.last_read_ts))) return false;
  // Mark the future-dated copies already here without advancing the clock past the next live reply.
  // A manual rewind makes those copies count again. The subquery seeks only this chat's later rows.
  if (full || manual) {
    db.query(`UPDATE message_seen SET read_ahead = ? WHERE rowid IN (
      SELECT s.rowid ${seenAfter(v.variant)} AND s.read_ahead IS ?)`)
      .run(full ? 1 : null, accountId, cid, at, full ? null : 1);
  }
  // Even an empty interval can follow a remote count or a deletion. The gap alone cannot tell us
  // which later messages remain unread. Count the surviving messages after the new position.
  let counts: Counts;
  if (full || v.variant === 'posts') counts = { unread: 0, mentions: 0, wildcards: 0 };
  else if (read.unread === undefined) counts = countAfter(host, cid, accountId, at, v.variant);
  else counts = networkCounts(host, cid, accountId, at, v.variant, read.unread, read.mentions, read.wildcards);
  db.query(`UPDATE vantage SET last_read_ts = ?, unread = ?, mentions = ?, wildcards = ?, import_read_run = ?
            WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`)
    .run(countOnly ? v.last_read_ts : at, counts.unread, counts.mentions, counts.wildcards, importRun, accountId, cid);
  if (manual) db.query('DELETE FROM read_queue WHERE account_id = ? AND conversation_id = ?').run(accountId, cid);
  return true;
}
