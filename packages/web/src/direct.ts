/** Which accounts can start a direct conversation. No browser needed, so it can be tested alone. */
import type * as P from '@dither-chat/protocol';
import { directTarget } from '@dither-chat/protocol';
import { heldRequest } from './requestsSummary.ts';

/** Require the exact identity, not a person's other identity or a changeable handle. */
export function knownDirect(account: P.AccountView | undefined, identityId: string | undefined, conversations: Iterable<P.ConversationView>, requests: P.RequestView[]) {
  if (!identityId || !account?.selfIdentityId || identityId === account.selfIdentityId || account.status !== 'online' || !account.capabilities.includes('openDirect')) return;
  let match: P.ConversationView | undefined;
  for (const c of conversations) {
    if (c.network !== account.network || c.shape !== 'direct' || !c.participantIds.includes(identityId) || !c.vantages.some((v) => v.accountId === account.id)) continue;
    if (match || c.frozen || c.pending || c.archived || heldRequest(requests, c.id)) return;
    match = c;
  }
  return match;
}

/** Accounts on this network that can open a DM right now. Empty means no button, not a dead one. */
export function openers(accounts: Iterable<P.AccountView>, network: P.Network): P.AccountView[] {
  return [...accounts].filter((a) => a.network === network && a.status === 'online' && a.capabilities.includes('openDirect'));
}

/** What opening does on this network, said before it happens. */
export function directNote(network: P.Network, name: string): string {
  if (network === 'signal') return `Signal has no step for starting a conversation. This opens one here, and ${name} sees nothing until you send your first message.`;
  if (network === 'whatsapp') return `WhatsApp has no step for starting a chat either. This checks that the number is on WhatsApp and opens the chat here; ${name} sees nothing until you send your first message.`;
  if (network === 'matrix') return `This creates a room and invites ${name} now, or reuses a DM you already have. New rooms are not end-to-end encrypted, because dither-chat cannot encrypt on Matrix yet.`;
  if (network === 'telegram') return `This finds ${name} on Telegram and opens your chat with them, or the one you have. Nothing is sent until you write something.`;
  if (network === 'gmessages') return `This opens a conversation with that number through your phone. Your phone sends it as RCS where they have it, otherwise as SMS, and ${name} sees nothing until you send your first message.`;
  return `This opens a DM with ${name} through the Discord client, or finds the one you have. Nothing is sent until you write something.`;
}

/** The address openDirect takes for someone the hub knows: their native id, else their handle. */
export function identityPeer(i: Pick<P.IdentityView, 'network' | 'nativeId' | 'handle'>): string | null {
  for (const s of [i.nativeId, i.handle]) {
    const t = s ? directTarget(i.network, s) : null;
    if (t && 'peer' in t) return t.peer;
  }
  return null;
}

/**
 * Accounts on this network that can open a DM with `peer` (as typed, or an identity's native id), never the account
 * that is `peer` itself: one of your accounts can message another of yours, as the hub allows (POST /api/directs
 * refuses only an account messaging itself). `selfOf` gives an account's own identity, where known.
 */
export function openersTo(
  accounts: Iterable<P.AccountView>,
  network: P.Network,
  peer: string,
  selfOf: (a: P.AccountView) => Pick<P.IdentityView, 'nativeId'> | undefined,
): P.AccountView[] {
  const t = directTarget(network, peer);
  const want = 'peer' in t ? t.peer : peer;
  return openers(accounts, network).filter((a) => {
    const own = selfOf(a)?.nativeId;
    return own !== want && own !== peer;
  });
}

/** Identities of a person that a connected account can start a direct chat with, at most one per network. */
export function startableIdentities(
  identities: readonly P.IdentityView[],
  accounts: Iterable<P.AccountView>,
  selfOf: (a: P.AccountView) => Pick<P.IdentityView, 'nativeId'> | undefined,
  excludeNetworks?: ReadonlySet<P.Network>,
): P.IdentityView[] {
  const seen = new Set<P.Network>(excludeNetworks);
  const out: P.IdentityView[] = [];
  for (const i of identities) {
    if (seen.has(i.network)) continue;
    const peer = identityPeer(i);
    if (!peer) continue;
    if (openersTo(accounts, i.network, peer, selfOf).length > 0) {
      seen.add(i.network);
      out.push(i);
    }
  }
  return out;
}
