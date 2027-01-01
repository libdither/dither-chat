import type { Database } from 'bun:sqlite';
import { hasColumn } from './store/columns.ts';

type Row = Record<string, any>;

/** Alias the notification table as n. A modern job still warming has no acceptance yet. */
export function attemptSql(db: Database) {
  const recorded = hasColumn(db, 'notification', 'tier') ? 'n.tier' : 'NULL';
  const look = hasColumn(db, 'notification', 'look') ? "CASE WHEN json_valid(n.look) THEN json_extract(n.look, '$.tier') END" : 'NULL';
  return {
    tier: `COALESCE(${recorded}, ${look})`,
    accepted: `(n.accepted > 0 OR (n.accepted IS NULL AND ${recorded} IS NULL))`,
  };
}

// An explicit silent result wins over a Sound plan coalesced on every device.
export function attemptSounded(n: Row): boolean {
  return n.alert === 1 || (n.alert == null && n.attempt === 'push' && n.accepted > 0);
}

function priority(n: Row) {
  const reached = n.accepted > 0 || n.delivered_at != null || n.shown_at != null || n.tapped_at != null || n.dismissed_at != null;
  return (reached ? 4 : 0) + (attemptSounded(n) ? 2 : 0) + (n.attempt === 'push' ? 1 : 0);
}

/** Prefer a reached Sound, then the later attempt (including a desktop toast at the same tier). */
export function preferredAttempt(a: Row | undefined, b: Row): Row {
  if (!a) return b;
  const diff = priority(b) - priority(a) || b.sent_at - a.sent_at || b.rid - a.rid;
  return diff > 0 ? b : a;
}

/** Training has one row per message. Keep the winning attempt and observations from either delivery. */
export function messageOutcome(a: Row | undefined, b: Row): Row {
  if (!a) return b;
  const best = preferredAttempt(a, b);
  const other = best === a ? b : a;
  if (best.tapped_at == null && other.tapped_at != null) best.tapSentAt = other.tapSentAt ?? other.sent_at;
  for (const key of ['delivered_at', 'shown_at', 'suppressed_at', 'visible_at', 'dismissed_at', 'tapped_at', 'replied_at', 'visit_id']) {
    best[key] ??= other[key];
  }
  return best;
}
