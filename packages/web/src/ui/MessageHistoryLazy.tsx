/**
 * A message's history (MessageHistory.tsx, docs/history.md "A message's history") is a chunk of its own, loaded the
 * first time one opens: from "(edited)", the words an edit put in, the ticks, a reaction held on a phone, or the menu.
 */
import { historyOf } from '../messageHistory.ts';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./MessageHistory.tsx'));

export function MessageHistoryLayer() {
  const want = !!historyOf.value;
  const { mod: m } = chunk.use(want);
  return want && m ? <m.MessageHistoryLayer /> : null;
}
