/**
 * Navigation and acting-account context for Feed, Thread, and Event views, plus small identity lookups.
 *
 * Defaults to inbox thread routing (`#/c/pst_...`). `FeedPane` provides a context that opens posts beside
 * the active Feed source, and `ThreadView` wraps `openPost` to record the breadcrumb trail.
 */
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { postHref as defaultPostHref, postKey } from '../../feed.ts';
import { faceOf } from '../../model.ts';
import { db, isSelfIdentity, metaRev } from '../../state.ts';
import { browserNavigation } from '../navigation.tsx';

export interface FeedNav {
  /** Acting account for replies, likes, reposts, and events when the page scopes one; else the hub picks. */
  account?: string;
  /** Open a post's thread (beside the inbox by default, or beside the active Feed source). */
  openPost: (network: P.Network, post: string) => void;
  /** Back to the post this thread was opened from: history.back() when it is the prior entry, else navigate. */
  backToPost: (network: P.Network, post: string) => void;
  /** Href for a post link (middle-click / Cmd-click / anchor href). */
  postHref: (network: P.Network, post: string) => string;
}

const defaultFeedNav: FeedNav = {
  openPost: (network, post) => browserNavigation.go({ view: 'inbox', conv: postKey(network, post) }),
  backToPost: (network, post) => {
    const conv = postKey(network, post);
    const prev = browserNavigation.previousRoute();
    if (prev?.view === 'inbox' && prev.conv === conv) history.back();
    else browserNavigation.go({ view: 'inbox', conv });
  },
  postHref: defaultPostHref,
};

export const FeedNavContext = createContext<FeedNav>(defaultFeedNav);

export const useFeedNav = (): FeedNav => useContext(FeedNavContext);

/** A person's handle without a leading `@`, or null when unknown. */
export const identityHandle = (identityId: string | null | undefined): string | null => {
  metaRev.value;
  return identityId ? (db.identities.get(identityId)?.handle?.replace(/^@/, '') ?? null) : null;
};

/** A person's avatar URL, or null when none. */
export const identityAvatar = (identityId: string | null | undefined): string | null => {
  metaRev.value;
  return faceOf(identityId).url;
};

/** Whether an identity belongs to one of the user's own accounts. */
export const isSelfId = (identityId: string | null | undefined): boolean => {
  metaRev.value;
  return !!identityId && isSelfIdentity(identityId);
};
