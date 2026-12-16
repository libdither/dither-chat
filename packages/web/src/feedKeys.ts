/**
 * Minimal pure helpers for feed/post conversation keys, kept in a leaf so startup code does not pull `feed.ts`
 * (and `@dither-chat/protocol`'s compose rules) into the initial bundle.
 */
import type * as P from '@dither-chat/protocol';

/**
 * A feed, or the posts the hub logged (variant 'posts', docs/feed.md "Threads"): neither is a chat. Out of the inbox's
 * rows, every unread total and a profile's In common.
 */
export const isQuietConv = (c: Pick<P.ConversationView, 'variant'> | null | undefined) => c?.variant === 'feed' || c?.variant === 'posts';

/** Whether a conversation key names a post thread (`pst_...`). */
export const isPostKey = (key: string | null | undefined) => !!key?.startsWith('pst_');
