import type * as P from '@dither-chat/protocol';
import { isArrivedCopy, preceding, type TapContext } from '../../arrived.ts';
import { messageOrder } from '../../syncmodel.ts';

/** Merge overlapping windows by id, keeping real rows over secondary copies.
 * A fresh tap response owns its interval. Keep pushes that raced the GET. */
export function previewMessages(held: P.MessageView[], saved?: P.MessageView, context?: TapContext | null) {
  const pushed = saved && isArrivedCopy(saved);
  if (!pushed && !context) return held;
  const out = new Map<string, P.MessageView>();
  const end = context?.messages.at(-1);
  for (const m of held) {
    if (end && (m.conversationId !== end.conversationId || (!context?.cached && messageOrder(m, end) <= 0))) continue;
    if (pushed && (!end || context?.cached) && m.conversationId === saved.conversationId)
      for (const x of preceding.get(m) ?? []) if (!out.has(x.id)) out.set(x.id, x);
    out.set(m.id, m);
  }
  for (const m of context?.messages ?? []) out.set(m.id, m);
  return [...out.values()].sort(messageOrder);
}

/** Reserve space only for missing replies. The estimate affects placement alone,
 * never the read marker, the watch state or the cursor. hasNewer describes the
 * end of the returned page, not the position of the tapped row inside it. */
export function tapLayout(messages: P.MessageView[], chat: P.ConversationView | undefined, context?: TapContext | null, now = Date.now()) {
  const tail = messages.at(-1);
  if (!tail) return 'end';
  if (context?.hasNewer) return 'more';
  if (context?.hasNewer === false && !context.cached) return 'end';
  if (chat?.lastMessage && messageOrder(chat.lastMessage, tail) > 0) return 'more';
  // A long quiet DM usually still ends here. For a recent burst, uncertainty
  // builds faster than for a quiet chat. Stop counting after two nearby rows.
  const burst = messages.slice(-3).filter(m => m.conversationId === tail.conversationId && tail.ts - m.ts <= 120_000);
  const horizon = chat?.shape === 'direct' ? 60 * 60_000 : chat?.shape === 'channel' ? 30_000 : 120_000;
  return now - tail.ts >= horizon / burst.length ? 'check' : 'end';
}
