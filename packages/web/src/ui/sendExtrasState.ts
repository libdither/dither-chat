/** Open state & shared types for scheduled/saved send panels, kept in a leaf so SendExtras.tsx stays out of startup. */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';

/** Options chosen in the inline Send later / Auto-send shelf (SendLists.tsx). */
export type ScheduleOptions = Pick<P.ScheduleBody, 'dueAt' | 'trigger' | 'repeat' | 'conditions' | 'stopOn' | 'onMiss' | 'confirm' | 'expiresAt'>;

/** Primary composer action published by the open ScheduleShelf so Enter and Send schedule instead of sending now. */
export interface ShelfAction {
  icon: string;
  label: string;
  disabled: boolean;
  submit: () => void;
}

/** What the lists' layer shows: a simple time picker (Remind me), the list of what waits, or what you saved on the network. */
export type SendPanel =
  | { kind: 'later'; title: string; onPick: (dueAt: number) => void; initial?: number }
  | { kind: 'scheduled'; conversationId?: string }
  | { kind: 'saved' };

export const sendPanel = signal<SendPanel | null>(null);
