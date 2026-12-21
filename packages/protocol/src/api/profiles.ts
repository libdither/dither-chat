/**
 * Hub <-> client API: unified hub-local profile bundles (GET /api/profiles/:key, POST /api/profiles/batch)
 * so profile pages render from local storage and revalidate with ETags without firing 8–11 waterfall requests
 * or blocking on external networks (docs/profile.md "Local cache and prefetching").
 */
import type { HubId } from '../brands.ts';
import type { MatchesView } from '../matches.ts';
import type { StoryView } from '../media.ts';
import type { IdentityView } from './accounts.ts';
import type { AboutView } from './conversations.ts';
import type { ChangeView } from './history.ts';
import type { ActivityChartView, CloseView, MessageCountEstimate, PersonVoiceView, ProfileView } from './people.ts';

/**
 * Key naming a cached profile bundle:
 * - `p:<personId>` — a person's profile
 * - `i:<identityId>` — a loose identity's profile (no person yet)
 * - `c:<conversationId>` — a conversation's place profile
 * - `s:<spaceId>` — a space's place profile
 */
export type ProfileBundleKey = `p:${string}` | `i:${string}` | `c:${string}` | `s:${string}`;

export interface ProfileChangesBundle {
  changes: ChangeView[];
  identities: IdentityView[];
}

export interface PersonProfileBundle {
  kind: 'person';
  key: ProfileBundleKey;
  etag: string;
  /** Hub wall-clock ms when this bundle was assembled. */
  fetchedAt: number;
  /** Hub journal sequence at assembly time, when available. */
  syncSeq?: number;
  /** True when only core profile data was bundled (background prefetch or stripped under storage pressure). */
  coreOnly?: true;
  profile: ProfileView;
  /** Per-server message counts, keyed by spaceId. */
  counts?: Record<string, MessageCountEstimate>;
  /** Activity chart for `chartKey` (`<days>:<zone>`). */
  chart?: ActivityChartView;
  chartKey?: string;
  /** People graph ties (up to 200), absent for self or coreOnly. */
  close?: { close: CloseView[]; identities: IdentityView[] };
  /** Voice time summary and sessions, absent for coreOnly. */
  voice?: { voice: PersonVoiceView | null; identities: IdentityView[] };
  /** Profile history (`except=status,presence,voice`), absent for coreOnly. */
  changes?: ProfileChangesBundle;
  /** Logged status history when adversarial features are shown, absent for coreOnly. */
  statusChanges?: ProfileChangesBundle;
  /** Logged presence history when adversarial features are shown, absent for coreOnly. */
  presenceChanges?: ProfileChangesBundle;
  /** Same-person suggestions for this person/identity, absent for self or coreOnly. */
  matches?: MatchesView;
  /** Active Signal stories keyed by identityId, absent for coreOnly. */
  stories?: Record<string, StoryView[]>;
}

export interface PlaceProfileBundle {
  kind: 'place';
  key: ProfileBundleKey;
  etag: string;
  fetchedAt: number;
  syncSeq?: number;
  coreOnly?: true;
  /** Account id whose kept About was bundled, if any. */
  accountId?: HubId | null;
  /** Last About kept on the hub (never blocks on live adapters); null when none kept yet. */
  about: AboutView | null;
  /** Place history, absent for coreOnly. */
  changes?: ProfileChangesBundle;
  /** Active group stories, absent for coreOnly. */
  stories?: StoryView[];
}

export type ProfileBundle = PersonProfileBundle | PlaceProfileBundle;

export interface ProfileBatchItemRequest {
  key: string;
  etag?: string;
}

export interface ProfileBatchRequest {
  items: ProfileBatchItemRequest[];
  tz?: string;
  offset?: number;
  days?: number;
  coreOnly?: boolean;
}

export type ProfileBatchItemResponse =
  | { key: string; notModified: true; etag: string }
  | { key: string; notFound: true }
  | { key: string; bundle: ProfileBundle };

export interface ProfileBatchResponse {
  items: ProfileBatchItemResponse[];
}
