import type { SearchHit } from '@dither-chat/protocol';

export type SearchGroup = { conversationId: string; hits: SearchHit[] };

/** Keep ranked hits from an overlapping exchange under the first hit's heading. Chronological lists
 * keep their exact order. A line shown as a hit anywhere on the page never doubles as context. */
export function searchGroups(top: SearchHit[], rest: SearchHit[], ranked: boolean) {
  const seen = new Set([...top, ...rest].map((h) => h.message.id));
  const context = (lines: SearchHit['before']) => lines?.filter((m) => !seen.has(m.id) && seen.add(m.id));
  function group(hits: SearchHit[], merge: boolean) {
    const groups: SearchGroup[] = [];
    const byLine = new Map<string, SearchGroup>();
    for (const hit of hits) {
      const { conversationId } = hit.message;
      const lines = [hit.message, ...(hit.before ?? []), ...(hit.after ?? [])];
      const overlap = merge && lines.map((m) => byLine.get(m.id)).find(Boolean);
      let target = overlap || groups.at(-1);
      if (target?.conversationId !== conversationId) {
        target = { conversationId, hits: [] };
        groups.push(target);
      }
      if (merge) for (const m of lines) byLine.set(m.id, target);
      target.hits.push(hit);
    }
    for (const g of groups) {
      g.hits = g.hits.map((h) => ({ ...h, before: context(h.before), after: context(h.after) }));
    }
    return groups;
  }
  return { best: group(top, true), groups: group(rest, ranked) };
}
