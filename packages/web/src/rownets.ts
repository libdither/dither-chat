/**
 * The network badges on a person's row in the People list (ui/Sidebar.tsx `PersonRow`, docs/chats.md "A person's
 * row"): one badge for each network the person has direct chats on, with how many beside it, not one for each chat. A
 * person with twenty mail addresses shows one envelope and "20"; twenty envelopes took the name's room and pushed the
 * time off the row. Pure, so tests can import it.
 */
import type * as P from '@dither-chat/protocol';

/** The most networks a row draws badges for; the ones past them are a "+N". */
export const ROW_NETS = 4;

interface RowNet {
  network: P.Network;
  /** How many of the person's direct chats are on it. */
  chats: number;
  /** Your accounts that see those chats, each once, in the order found: the badge's account dots. */
  accountIds: string[];
}

type Direct = Pick<P.ConversationView, 'network'> & { vantages: readonly { accountId: string }[] };

/**
 * A row's badges, in the order its chats come (the People list hands them latest first, so the network last talked on
 * leads): the first `ROW_NETS` networks as `shown`, the others as `more`.
 */
export function rowNets(directs: readonly Direct[]): { shown: RowNet[]; more: RowNet[] } {
  const by = new Map<P.Network, RowNet>();
  for (const d of directs) {
    let n = by.get(d.network);
    if (!n) by.set(d.network, (n = { network: d.network, chats: 0, accountIds: [] }));
    n.chats++;
    for (const v of d.vantages) if (!n.accountIds.includes(v.accountId)) n.accountIds.push(v.accountId);
  }
  const all = [...by.values()];
  return { shown: all.slice(0, ROW_NETS), more: all.slice(ROW_NETS) };
}

/** A badge's tooltip: the network, how many chats where there are several, and the accounts' names where given. */
export function rowNetTitle(net: RowNet, name: string, labels: readonly string[]): string {
  return [name, ...(net.chats > 1 ? [`${net.chats} chats`] : []), ...(labels.length ? [labels.join(', ')] : [])].join(' · ');
}
