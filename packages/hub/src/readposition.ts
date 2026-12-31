import type { Store } from './store.ts';

/** A shared timeline is read anywhere. A slower account must not pin or re-send an alert another account read.
 * Keep the network's badge counts separate, since a network can report unread without a marker. */
export function readPosition(store: Pick<Store, 'one'>, cid: string) {
  return store.one<{ read: number; unread: number; mentions: number; direct: number }>(
    `SELECT COALESCE(MAX(last_read_ts), 0) AS read, COALESCE(MAX(unread), 0) AS unread,
            COALESCE(MAX(mentions), 0) AS mentions, COALESCE(MAX(mentions - wildcards), 0) AS direct
     FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`,
    cid,
  )!;
}
