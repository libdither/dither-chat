/**
 * Unified elsewhere logic (docs/chats.md "Elsewhere", ui/Elsewhere.tsx): groups multi-party activity (chat groups,
 * channels, multi-person email threads and public feed posts) by place in each gap of a DM, promotes the most relevant
 * places up to `ROWS_SHOWN`, and folds the rest into progressive peel layers right on the timeline. Pure, so tests can
 * import it.
 */
import type * as P from '@dither-chat/protocol';
import { bareSubject } from '@dither-chat/protocol';
import type { ElsewhereRow } from './mail/elsewhere.ts';

/** Maximum closed promoted rows in one gap before lower-priority ones join the progressive accordion layers. */
export const ROWS_SHOWN = 3;

const TIER_RANK: Record<P.ElsewhereTier, number> = { relevant: 1, active: 2, all: 3 };

/** One place's messages of theirs in one gap of the DM timeline. */
export interface PlaceRun {
  place: string;
  placeKind: P.ElsewhereView['placeKind'];
  items: P.ElsewhereView[];
  /** Newest message in this gap, plus whether any message in the gap awaits you (for rung rules). */
  row: ElsewhereRow;
  /** Highest relevance score in this run (0..1). */
  relevance: number;
  /** Best (lowest) relevance tier in this run ('relevant' | 'active' | 'all'). */
  tier: P.ElsewhereTier;
  /** Any item directly replied to / mentioned you, or continued your exchange. */
  toYou: boolean;
}

/** Display title for an elsewhere item: strips Re:/Fwd: from email subjects. */
export function elsewhereTitle(e: Pick<P.ElsewhereView, 'placeKind' | 'title'>): string {
  if (e.placeKind === 'mail-thread') return bareSubject(e.title) || '(no subject)';
  return e.title || 'Group';
}

/** Gather one gap's items by place, oldest first by each place's newest message. */
export function placeRuns(items: P.ElsewhereView[]): PlaceRun[] {
  const by = new Map<string, P.ElsewhereView[]>();
  for (const e of items) {
    const list = by.get(e.place);
    if (list) list.push(e);
    else by.set(e.place, [e]);
  }
  return [...by.entries()]
    .map(([place, xs]): PlaceRun => {
      xs.sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
      const latest = xs[xs.length - 1];
      let relevance = 0;
      let tier: P.ElsewhereTier = 'all';
      for (const x of xs) {
        const r = x.relevance ?? (x.awaits ? 1 : 0.5);
        if (r > relevance) relevance = r;
        const t = x.tier ?? 'relevant';
        if (TIER_RANK[t] < TIER_RANK[tier]) tier = t;
      }
      return {
        place,
        placeKind: latest.placeKind,
        items: xs,
        row: { place, e: latest, ts: latest.ts, waits: xs.some((x) => x.awaits) },
        relevance,
        tier,
        toYou: xs.some((x) => x.why === 'reply' || x.why === 'mention' || x.why === 'continuation'),
      };
    })
    .sort((a, b) => a.row.ts - b.row.ts || (a.row.e.messageId < b.row.e.messageId ? -1 : 1));
}

/**
 * Split visible runs in a gap into `shown` (open rows + top `ROWS_SHOWN` relevant rows) and progressive `layers`
 * underneath: when a gap holds both closer/active places and quieter broad/public places, layer 0 peels open the closer
 * places first and layer 1 peels open the rest, so one click never dumps every noisy channel at once.
 */
export function partitionRuns(runs: PlaceRun[], isOpen: (r: PlaceRun) => boolean): { shown: PlaceRun[]; layers: PlaceRun[][] } {
  const openSet = new Set<PlaceRun>();
  const eligible: PlaceRun[] = [];
  const below: PlaceRun[] = [];
  for (const r of runs) {
    if (isOpen(r)) openSet.add(r);
    else if (r.tier === 'relevant') eligible.push(r);
    else below.push(r);
  }
  // Keep top ROWS_SHOWN relevant closed rows by relevance -> recency; overflow joins the first peel layer.
  let kept = eligible;
  let overflow: PlaceRun[] = [];
  if (eligible.length > ROWS_SHOWN) {
    const ranked = [...eligible].sort((a, b) => b.relevance - a.relevance || b.row.ts - a.row.ts);
    const keepSet = new Set(ranked.slice(0, ROWS_SHOWN));
    kept = eligible.filter((r) => keepSet.has(r));
    overflow = eligible.filter((r) => !keepSet.has(r));
  }
  const shownSet = new Set([...openSet, ...kept]);
  const shown = runs.filter((r) => shownSet.has(r));
  const rest = [...overflow, ...below].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.relevance - a.relevance || b.row.ts - a.row.ts);
  if (!rest.length) return { shown, layers: [] };
  const closer = rest.filter((r) => r.tier !== 'all');
  const quieter = rest.filter((r) => r.tier === 'all');
  const layers = closer.length && quieter.length ? [closer, quieter] : [rest];
  return { shown, layers };
}

/** Compact summary text for folded places in a gap, e.g. "5 messages in #general, Crew, X posts, +2 more". */
export function compactSummary(compacted: PlaceRun[]): string {
  const count = compacted.reduce((n, r) => n + r.items.length, 0);
  const allFeed = compacted.length > 0 && compacted.every((r) => r.placeKind === 'feed');
  const noun = allFeed ? (count === 1 ? 'post' : 'posts') : count === 1 ? 'message' : 'messages';
  const names = compacted.slice(0, 3).map((r) => elsewhereTitle(r.row.e));
  const extra = compacted.length > 3 ? `, +${compacted.length - 3} more` : '';
  return `${count} ${noun} in ${names.join(', ')}${extra}`;
}
