/**
 * Unified elsewhere logic (docs/chats.md "Elsewhere", ui/Elsewhere.tsx): groups multi-party activity (chat groups,
 * channels, multi-person email threads and public feed posts) by place in each gap of a DM, promotes what matches the
 * widen level up to `ROWS_SHOWN`, and compacts the rest into a clickable summary line. Pure, so tests can import it.
 */
import type * as P from '@dither-chat/protocol';
import { bareSubject } from '@dither-chat/protocol';
import type { ElsewhereRow } from './mail/elsewhere.ts';

/** Maximum closed promoted rows in one gap before lower-priority ones join the compacted line. */
export const ROWS_SHOWN = 3;

const TIER_RANK: Record<Exclude<P.Widen, 'off'>, number> = { relevant: 1, active: 2, all: 3 };
const WIDEN_RANK: Record<P.Widen, number> = { off: 0, relevant: 1, active: 2, all: 3 };

/** One place's messages of theirs in one gap of the DM timeline. */
export interface PlaceRun {
  place: string;
  placeKind: P.ElsewhereView['placeKind'];
  items: P.ElsewhereView[];
  /** Newest message in this gap, plus whether any message in the gap awaits you (for rung rules). */
  row: ElsewhereRow;
  /** Highest relevance score in this run (0..1). */
  relevance: number;
  /** Best (lowest) widen tier in this run ('relevant' | 'active' | 'all'). */
  tier: Exclude<P.Widen, 'off'>;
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
      let tier: Exclude<P.Widen, 'off'> = 'all';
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
 * Split visible runs in a gap into `shown` (open rows + promoted closed rows up to `ROWS_SHOWN`) and `compacted`
 * (everything below the current `widen` threshold plus overflow past `ROWS_SHOWN`).
 */
export function partitionRuns(runs: PlaceRun[], widen: P.Widen, isOpen: (r: PlaceRun) => boolean): { shown: PlaceRun[]; compacted: PlaceRun[] } {
  if (widen === 'off') return { shown: [], compacted: [] };
  const cap = WIDEN_RANK[widen];
  const openSet = new Set<PlaceRun>();
  const eligible: PlaceRun[] = [];
  const below: PlaceRun[] = [];
  for (const r of runs) {
    if (isOpen(r)) openSet.add(r);
    else if (TIER_RANK[r.tier] <= cap) eligible.push(r);
    else below.push(r);
  }
  // Keep top ROWS_SHOWN eligible closed rows by tier -> relevance -> recency; overflow joins `compacted`.
  let kept = eligible;
  let overflow: PlaceRun[] = [];
  if (eligible.length > ROWS_SHOWN) {
    const ranked = [...eligible].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.relevance - a.relevance || b.row.ts - a.row.ts);
    const keepSet = new Set(ranked.slice(0, ROWS_SHOWN));
    kept = eligible.filter((r) => keepSet.has(r));
    overflow = eligible.filter((r) => !keepSet.has(r));
  }
  const shownSet = new Set([...openSet, ...kept]);
  const shown = runs.filter((r) => shownSet.has(r));
  const compacted = [...overflow, ...below].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.row.ts - a.row.ts);
  return { shown, compacted };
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

/** Initial places shown in the header glance card before clicking "Show more places". */
export const GLANCE_INITIAL = 5;

/** Split glance places into initial visible list and expandable remainder ("Show more places"). */
export function glanceSlice(places: P.ElsewherePlaceSummary[], widen: P.Widen): { initial: P.ElsewherePlaceSummary[]; more: P.ElsewherePlaceSummary[] } {
  const cap = WIDEN_RANK[widen === 'off' ? 'relevant' : widen];
  const matching = places.filter((p) => p.awaits || TIER_RANK[p.tier] <= cap);
  // If nothing matches `relevant` yet, still show up to 3 most recent places so the glance card is immediately useful.
  const base = matching.length ? matching : places.slice(0, 3);
  const initial = base.slice(0, GLANCE_INITIAL);
  const initialSet = new Set(initial);
  const more = places.filter((p) => !initialSet.has(p));
  return { initial, more };
}
