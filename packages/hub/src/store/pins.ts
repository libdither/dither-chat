import type { Store } from '../store.ts';

/** Pin state for a batch of originals, including cross-topic pins. The insertion
 * order breaks ties between events sharing a timestamp, as in pinnedSeen. */
export function latestPins(db: Store['db'], ids: string[]) {
  const result = new Map<string, { kind: 'pin' | 'unpin'; at: number }>();
  if (ids.length) {
    const events = db.query(`SELECT e.message_id, e.kind, e.at FROM json_each(?) AS original
      JOIN message_event e ON e.id = (SELECT id FROM message_event WHERE message_id = original.value
        AND kind IN ('pin', 'unpin') ORDER BY at DESC, id DESC LIMIT 1)`)
      .all(JSON.stringify(ids)) as { message_id: string; kind: 'pin' | 'unpin'; at: number }[];
    for (const e of events) result.set(e.message_id, e);
  }
  return result;
}
