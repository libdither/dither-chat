/**
 * Lazy loader for confirmation and text-prompt modals (ui/Confirm.tsx).
 * Loaded on demand the first time any dialog opens so startup stays light.
 */
import { toast } from '../toasts.ts';
import { activeDialog, settleDialog } from '../confirm.ts';
import { lazyChunk } from './lazy.ts';

export function lazyConfirmLayer(load: () => Promise<typeof import('./Confirm.tsx')>) {
  const chunk = lazyChunk(() => load().catch((error) => {
    // No dialog can be answered. Release all commands waiting on the same download.
    if (activeDialog.peek()) {
      while (activeDialog.peek()) settleDialog(null);
      toast({ kind: 'error', title: 'Could not open the dialog', body: 'Check your connection and try again.' });
    }
    throw error;
  }));
  return function ConfirmLayerLazy() {
    const want = !!activeDialog.value;
    const { mod: m } = chunk.use(want);
    return want && m ? <m.ConfirmLayer /> : null;
  };
}

export const ConfirmLayerLazy = lazyConfirmLayer(() => import('./Confirm.tsx'));
