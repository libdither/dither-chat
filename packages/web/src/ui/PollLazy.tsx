/**
 * Polls' card and maker (Poll.tsx, docs/polls.md) are a chunk of their own, loaded the first time a poll is shown or
 * made. Until then a poll shows as its text, as the message's body has it.
 */
import type { ComponentChildren } from 'preact';
import type * as P from '@dither-chat/protocol';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./Poll.tsx'));

/** A poll's card, or `fallback` (its body) while the chunk loads or if it will not. */
export function PollCardLazy({ m, fallback }: { m: P.MessageView; fallback: ComponentChildren }) {
  const { mod: p } = chunk.use();
  return p ? <p.PollCard m={m} /> : <>{fallback}</>;
}

export function PollMakerLazy(props: { conversationId: string; network: P.Network; accountId?: string; question?: string; onClose: () => void; onSent?: () => void; focus?: boolean }) {
  const { mod: p } = chunk.use();
  return p ? <p.PollMaker {...props} /> : null;
}
