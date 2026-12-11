/**
 * Hub <-> client API: accounts and identities.
 */

import type { Capability } from '../adapter.ts';
import type { HubId, NativeId } from '../brands.ts';
import type { AccountStatus, Attention, Network, UploadLimits } from '../ontology.ts';
import type { AccountSelfView } from '../self.ts';

export interface AccountView {
  id: HubId;
  network: Network;
  label: string;
  color: string;
  status: AccountStatus;
  attention: Attention | null;
  selfIdentityId: HubId | null;
  capabilities: Capability[];
  liveView: boolean;
  demo: boolean;
  createdAt: number;
  /** Set when dither-accounts runs it rather than this hub (docs/accounts.md). Absent from older hubs. */
  managedBy?: AccountManaged;
  /** What its network says of the account itself: notices, presence, folders (self.ts). Absent until it says any. */
  self?: AccountSelfView;
  /** A calendar account's service address (docs/calendar.md); null when its config has none that works. */
  url?: string | null;
  /** Dynamic per-file upload limit reported by the adapter (e.g. Discord Nitro, Matrix homeserver config). */
  uploadLimits?: UploadLimits;
}

/** How an account that dither-accounts runs came to be there, and where its page is. */
export interface AccountManaged {
  /** The account on the manager's page, when the hub knows the page's address (DITHER_ACCOUNTS_PUBLIC_URL). */
  url: string | null;
  /**
   * Who made it: this hub, another app, the manager's page, or an import of a session this hub kept (`import`: its
   * session is in the hub's data, so deleting it there would not delete it). Null until the manager has said.
   */
  origin: 'self' | 'app' | 'page' | 'import' | null;
}

export interface IdentityView {
  id: HubId;
  network: Network;
  nativeId: NativeId;
  handle: string | null;
  displayName: string | null;
  avatar: string | null;
  isBot: boolean;
  personId: HubId | null;
  /**
   * Your own name for this account (docs/chats.md, Names): only you see it, it stands for the account's name wherever
   * that shows, and a network never sets it. Absent when you gave none.
   */
  nickname?: string;
  /** Their custom status or About as last heard (docs/history.md). */
  status?: { text?: string; emoji?: string; at: number };
}
