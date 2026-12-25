/**
 * Lazy loader for confirmation and text-prompt modals (ui/Confirm.tsx).
 * Loaded on demand the first time any dialog opens so startup stays light.
 */
import { toast } from '../toasts.ts';
import { activeDialog, settleDialog } from '../confirm.ts';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./Confirm.tsx').catch((error) => {
  // No dialog can be answered. Release commands waiting on it and let the next
  // attempt reload the chunk. Never treat a failed load as confirmation.
  if (activeDialog.peek()) {
    while (activeDialog.peek()) settleDialog(null);
    toast({ kind: 'error', title: 'Could not open the dialog', body: 'Check your connection and try again.' });
  }
  throw error;
}));

export function ConfirmLayerLazy() {
  const want = !!activeDialog.value;
  const { mod: m } = chunk.use(want);
  return want && m ? <m.ConfirmLayer /> : null;
}
