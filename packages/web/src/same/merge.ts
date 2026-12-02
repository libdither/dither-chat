/** Merging several suggestions at once and ranking them (Same person?, docs/same-person.md). */
import type * as P from '@dither-chat/protocol';

export type SortBy = 'relevance' | 'closest' | 'odds';

/** Total closeness to you across a pair's two sides. */
export const pairCloseness = (s: P.MatchSuggestion): number => (s.a.closeness ?? 0) + (s.b.closeness ?? 0);

/** Relevance score combining match probability with closeness to you (log-scaled so sure matches for close people win). */
const relevanceScore = (p: number, closeness: number): number => p * (1 + Math.log1p(Math.max(0, closeness)));

/** Compare two ranked items (pair or group) descending under the active sort mode. */
export function compareRanked(sort: SortBy, a: { p: number; closeness: number }, b: { p: number; closeness: number }): number {
  if (sort === 'closest') return b.closeness - a.closeness || b.p - a.p;
  if (sort === 'relevance') return relevanceScore(b.p, b.closeness) - relevanceScore(a.p, a.closeness) || b.p - a.p;
  return b.p - a.p;
}

/** Pick the card that should take the clicked card's viewport spot (first remaining after it, else last remaining before it). */
export function nextCardAfterRemoval(ordered: readonly string[], clicked: string, removing: ReadonlySet<string>): string | null {
  const idx = ordered.indexOf(clicked);
  if (idx < 0) return ordered.find((k) => !removing.has(k)) ?? null;
  for (let i = idx + 1; i < ordered.length; i++) if (!removing.has(ordered[i])) return ordered[i];
  for (let i = idx - 1; i >= 0; i--) if (!removing.has(ordered[i])) return ordered[i];
  return null;
}

/** Ticked pairs joined by the sides they share: one merge each. */
export function components(pairs: P.MatchSuggestion[]): { sides: string[]; keys: string[] }[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    while (parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const p of pairs) {
    for (const id of [p.a.id, p.b.id]) if (!parent.has(id)) parent.set(id, id);
    parent.set(find(p.a.id), find(p.b.id));
  }
  const out = new Map<string, { sides: string[]; keys: string[] }>();
  for (const p of pairs) {
    const r = find(p.a.id);
    const c = out.get(r) ?? { sides: [], keys: [] };
    for (const id of [p.a.id, p.b.id]) if (!c.sides.includes(id)) c.sides.push(id);
    c.keys.push(p.key);
    out.set(r, c);
  }
  return [...out.values()];
}
