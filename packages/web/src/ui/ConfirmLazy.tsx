/**
 * Lazy loader for confirmation and text-prompt modals (ui/Confirm.tsx).
 * Loaded on demand the first time any dialog opens so startup stays light.
 */
import { activeDialog } from '../confirm.ts';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./Confirm.tsx'));

export function ConfirmLayerLazy() {
  const want = !!activeDialog.value;
  const { mod: m } = chunk.use(want);
  return want && m ? <m.ConfirmLayer /> : null;
}
