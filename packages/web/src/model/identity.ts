import type * as P from '@dither-chat/protocol';
import { untracked } from '@preact/signals';
import { NETWORK_META } from '@dither-chat/protocol';
import { db, isSelfIdentity } from '../state.ts';
import { mailNames, scopeAccounts } from '../mail/model.ts';
import { accountName } from '../chatroutes.ts';
import { selfNameMode, selfPictureMode } from '../selfdisplay.ts';

export const netName = (n: P.Network) => NETWORK_META[n].name;

/** "Open in …": the app a network's links open, for the button that does. */
export const linkOpensIn = (n: P.Network) => (n === 'matrix' ? 'Element (matrix.to)' : netName(n));
export const netColor = (n: P.Network) => NETWORK_META[n].color;

// For a component that already read the identity, reuse that exact row.
export const identityLabel = (i: P.IdentityView | undefined) => i ? accountName(i) : 'Unknown';

export function identityName(id: string | null | undefined): string {
  if (!id) return 'Unknown';
  return identityLabel(db.identities.lookup(id));
}

// A `w:` mail list's heading names the person (mail/model.ts).
scopeAccounts.of = (id) => db.mail.accounts.get(id) ?? null;
mailNames.of = (who) => db.persons.peek(who)?.name ?? (db.identities.peekHas(who) ? identityName(who) : null);

export function personOf(identityId: string | null | undefined): P.PersonView | null {
  if (!identityId) return null;
  const i = db.identities.lookup(identityId);
  return i?.personId ? (db.persons.peek(i.personId) ?? null) : null;
}

/** Your own person (per_self), when loaded. */
function selfPerson(identityId?: string | null): P.PersonView | null {
  if (db.selfPersonId) {
    const p = db.persons.peek(db.selfPersonId);
    if (p) return p;
  }
  const p = identityId ? personOf(identityId) : null;
  return p?.isSelf ? p : null;
}

/**
 * How one of your own accounts is named across the app (docs/profile.md "How you appear"):
 * `default` shows your default profile name; `both` adds the account's platform name as `sub` when they differ;
 * `multi` shows your default name in single chats and platform names in multi-route chats (`multi = true`);
 * `platform` shows each account's own name on its network.
 */
export function selfNameParts(identityId: string | null | undefined, multi = false): { name: string; sub?: string } {
  const mode = untracked(selfNameMode);
  const acct = identityId && db.identities.peekHas(identityId) ? identityName(identityId) : null;
  const def = selfPerson(identityId)?.name?.trim() || null;
  if (mode === 'platform' || (mode === 'multi' && multi)) return { name: acct ?? def ?? 'You' };
  if (!def) return { name: acct ?? 'You' };
  if (mode === 'both' && acct && acct.toLowerCase() !== def.toLowerCase()) return { name: def, sub: acct };
  return { name: def };
}

/** One-line label for one of your own accounts. */
export function selfName(identityId: string | null | undefined, multi = false): string {
  const { name, sub } = selfNameParts(identityId, multi);
  return sub ? `${name} (${sub})` : name;
}

/** Author label: your self display name for your own accounts, the person's name when known, else the network display name. */
export function authorName(identityId: string | null | undefined): string {
  if (isSelfIdentity(identityId)) return selfName(identityId);
  const p = personOf(identityId);
  return p && !p.isSelf ? p.name : identityName(identityId);
}

/**
 * The face an account's author is shown by (docs/chats.md, Names): their person's picture, else the account's own,
 * with `id` for the initials' colour (the person's, so every account of theirs has one) and the network the picture
 * came from. Your own accounts follow your selfPicture setting (default profile picture, or each account's own).
 */
export function faceOf(identityId: string | null | undefined): { id: string; url: string | null; network: P.Network | null } {
  const i = identityId ? db.identities.lookup(identityId) : undefined;
  const p = personOf(identityId) ?? (isSelfIdentity(identityId) ? selfPerson() : null);
  const usePerson = !!p && (!p.isSelf || untracked(selfPictureMode) === 'default');
  if (!usePerson || !p.avatar) return { id: usePerson ? p.id : (identityId ?? ''), url: i?.avatar ?? null, network: i?.avatar ? i.network : null };
  const theirs = p.identityIds.map((x) => db.identities.lookup(x));
  const from = theirs.find((x) => x?.avatar === p.avatar) ?? db.identities.lookup(p.faceId ?? p.identityIds[0]);
  return { id: p.id, url: p.avatar, network: from?.network ?? null };
}
