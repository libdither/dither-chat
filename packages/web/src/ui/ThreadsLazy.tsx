/**
 * Threads, forums and group DMs (Threads.tsx, docs/threads.md) are a chunk of their own, loaded the first time a forum
 * opens, a thread menu opens its browser or form, or a thread's or group's About wants its card (as ServerPartsLazy.tsx).
 */
import type * as P from '@dither-chat/protocol';
import { threadDialog } from '../threads.ts';
import { LoadFailure } from './LoadFailure.view.tsx';
import { lazyChunk } from './lazy.ts';

type Parts = typeof import('./Threads.tsx');
const chunk = lazyChunk(() => import('./Threads.tsx'));

/** The parts once loaded; asked for only while `want`. */
export const useThreadParts = (want: boolean): Parts | null => chunk.use(want).mod;

/** The thread browser and forms over the page, once a menu asked for one. */
export function ThreadsLayerLazy() {
  const m = useThreadParts(!!threadDialog.value);
  return m ? <m.ThreadsLayer /> : null;
}

/** A forum's or media channel's posts. */
export function ForumLazy({ c }: { c: P.ConversationView }) {
  const { mod: m, failed, retry } = chunk.use();
  if (failed) return <LoadFailure pane what="the forum" retry={retry} />;
  return m ? <m.ForumView key={c.id} c={c} /> : null;
}
