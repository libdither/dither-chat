/** Minimal reactive state for reaction pickers/popovers so `App.tsx` does not pull `reactions.ts` into startup. */
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';

export const pickerFor = signal<{ message: P.MessageView; anchor: DOMRect | null; quick: string[] } | null>(null);
export const reactorsFor = signal<{ message: P.MessageView; key: string; style: P.ReactionStyle; anchor: DOMRect } | null>(null);
