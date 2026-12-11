/** Pure helpers for the Directory pane (ui/Directory.tsx). */
import type * as P from '@dither-chat/protocol';
import { NETWORKS } from '@dither-chat/protocol';

/** Networks that have at least one place in the directory (plus any currently selected filter), in canonical order. */
export function directoryNetworks(places: readonly { network: P.Network | null }[], selected: P.Network | null): P.Network[] {
  const present = new Set<P.Network>();
  for (const p of places) if (p.network) present.add(p.network);
  if (selected) present.add(selected);
  return NETWORKS.filter((n) => present.has(n));
}
