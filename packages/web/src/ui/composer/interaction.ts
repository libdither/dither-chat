import { signal } from '@preact/signals';
import { useMemo } from 'preact/hooks';
import type { AccountId, ConversationId, MessageId } from '../ids.ts';
import { useLifetime } from '../lifetime.ts';

type Surface =
  | { kind: 'closed' | 'camera' | 'poll' }
  | { kind: 'review'; start?: number }
  | { kind: 'emoji' | 'sticker' | 'gif'; anchor: DOMRect };

type Change = Surface | { kind: 'dismiss'; which: Surface['kind'] };

/** Dismissals can arrive after a different picker opened. */
export function transition(current: Surface, change: Change): Surface {
  if (change.kind !== 'dismiss') return change;
  return change.which === current.kind ? { kind: 'closed' } : current;
}

/** Keep the text area mounted and focused. Transient controls and in-flight callbacks
 * belong to the draft place, including a stream's shared draft across reply routes. */
export function useInteraction(place: string) {
  const life = useLifetime(place);
  const current = useMemo(() => signal<Surface>({ kind: 'closed' }), [life]);
  const show = (change: Change) => {
    if (!life.aborted) current.value = transition(current.peek(), change);
  };
  return { life, surface: current.value, show };
}

export interface Destination {
  convId: ConversationId;
  accountId?: AccountId;
  replyTo?: MessageId;
  newTopic?: string;
}

export function queuedAction(queued: Destination, target: Destination, blocked: boolean, preparing: boolean) {
  if (blocked || queued.convId !== target.convId || queued.accountId !== target.accountId || queued.replyTo !== target.replyTo || queued.newTopic !== target.newTopic) return 'cancel';
  return preparing ? 'wait' : 'send';
}
