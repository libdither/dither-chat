import type * as P from '@dither-chat/protocol';
import type { Store } from '../store.ts';
import { sameView, type AttentionSource } from '../attention.ts';

interface Summary {
  id: string;
  waiting: number;
  unread: number;
  spam?: number;
  name?: string;
  lastAt: number;
  owedSince?: number | null;
}

/** Closed requests still have a history row. Spam and moderator-only requests never count as waiting. */
export function requestSummary(store: Store): Summary[] {
  const row = store.one<Summary>(
    `SELECT 'requests' AS id, 0 AS unread, MAX(COALESCE(resolved_at, ts)) AS lastAt,
       COUNT(*) FILTER (WHERE resolved_at IS NULL AND spam AND NOT for_others) AS spam,
       COUNT(*) FILTER (WHERE resolved_at IS NULL AND NOT spam AND NOT for_others) AS waiting,
       MAX(ts) FILTER (WHERE resolved_at IS NULL AND NOT spam AND NOT for_others) AS owedSince
     FROM add_request HAVING COUNT(*) > 0`,
  );
  return row ? [row] : [];
}

/** Small, independently refreshed sources. Their details still come from the existing chat feeds. */
export class ActionAttention implements AttentionSource {
  private views = new Map<string, P.AttentionView>();
  busy = true;

  constructor(private kind: 'approval' | 'requests', private summaries: () => Summary[]) {}

  touch() { this.busy = true; }
  view(id: string) { return this.views.get(id); }
  list() { return [...this.views.values()]; }

  rescore(now: number, all: boolean) {
    const items: P.AttentionView[] = [];
    const removed: string[] = [];
    if (!this.busy && !all) return { items, removed };
    const unseen = new Set(this.views.keys());
    for (const { id, waiting, unread, lastAt, owedSince, spam, name } of this.summaries()) {
      unseen.delete(id);
      const decay = 2 ** (-Math.max(0, now - lastAt) / (3 * 86_400_000));
      const points = waiting ? (this.kind === 'approval' ? 72 : 68) + Math.min(8, waiting * 2)
        : unread ? 38 * (0.4 + 0.6 * decay) : 14 * decay;
      const noun = this.kind === 'approval' ? 'approval' : 'request';
      const reason = waiting ? `${waiting} ${noun}${waiting === 1 ? '' : 's'} waiting` : unread ? `${unread} unread`
        : spam ? `${spam} filed as spam` : `Recent ${name?.toLowerCase() ?? 'requests'}`;
      const view: P.AttentionView = {
        id, kind: this.kind, score: Math.round(points * 10) / 10, needs: !!(waiting || unread),
        reasons: [reason], owedSince: waiting ? owedSince ?? lastAt : null, at: now,
      };
      const prev = this.views.get(id);
      if (prev && sameView(prev, view)) continue;
      this.views.set(id, view);
      items.push(view);
    }
    for (const id of unseen) {
      this.views.delete(id);
      removed.push(id);
    }
    this.busy = false;
    return { items, removed };
  }
}
