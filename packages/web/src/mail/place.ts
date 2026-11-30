/**
 * Where the mail composer opens on a computer (docs/mail.md "The full editor in a chat"): in a mail chat's box's place,
 * or in a window of its own.
 */
import type * as P from '@dither-chat/protocol';

/** The mail chat whose box is on screen, and whether it shows a thread. */
export interface MailSlot {
  place: string;
  has: (threadId: string) => boolean;
}

/**
 * The chat it opens in, or undefined for the window: where it was asked to (`inPlace`), else an answer on a thread
 * the chat on screen shows. A forward and a new email float (they go to other people), and so does anything asked
 * to (`floating`: popped out).
 */
export function composePlace(o: { kind: P.MailComposeKind; threadId?: string; inPlace?: string }, slot: MailSlot | null, floating = false): string | undefined {
  if (floating) return undefined;
  if (o.inPlace) return o.inPlace;
  const answer = o.kind === 'reply' || o.kind === 'replyAll';
  return slot && answer && o.threadId && slot.has(o.threadId) ? slot.place : undefined;
}
