import { computed } from '@preact/signals';
import { inbox } from './store.ts';

/**
 * How loud each conversation's latest message on the inbox was (TriageView.loudness), for the inbox's loudness edge
 * (docs/inbox.md). Only messages the page holds with their triage: the rest draw no edge.
 */
export const loudByConv = computed(() => {
  const out = new Map<string, { ts: number; loud: number }>();
  for (const m of inbox.value) {
    const l = m.triage?.loudness;
    if (typeof l !== 'number') continue;
    const had = out.get(m.conversationId);
    if (!had || had.ts < m.ts) out.set(m.conversationId, { ts: m.ts, loud: l });
  }
  return out;
});

/** A row's loudness: the loudest of its conversations' latest. */
export function loudOf(louds: Map<string, { loud: number }>, ids: string[]): number | undefined {
  let best: number | undefined;
  for (const id of ids) {
    const l = louds.get(id)?.loud;
    if (l !== undefined && (best === undefined || l > best)) best = l;
  }
  return best;
}

/** The edge's attributes on a row: none below the inbox band (it would say nothing). */
export function loudEdge(loud: number | undefined): Record<string, unknown> {
  if (loud === undefined || loud < 30) return {};
  return { 'data-loud': Math.round(loud), style: `--loud-mix: ${Math.round(20 + loud * 0.8)}%` };
}
