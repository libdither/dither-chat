/**
 * Lazy loader for frozen archive UI: Leave & Freeze dialog, FrozenBar, FrozenSpaceCard, Edit Invite modal,
 * and rejoin / delete helpers (ui/FrozenParts.tsx). Loaded on demand so startup stays light.
 */
import { editingInvite, leavingSpace } from '../servers.ts';
import { lazyChunk } from './lazy.ts';

type Parts = typeof import('./FrozenParts.tsx');
const chunk = lazyChunk(() => import('./FrozenParts.tsx'));

export const loadFrozenParts = (): Promise<Parts> => chunk.load();

export const useFrozenParts = (want: boolean): Parts | null => chunk.use(want).mod;

/** Mounted in App.tsx: loads FrozenParts only when a Leave & Freeze or Edit Invite modal opens. */
export function FrozenLayerLazy() {
  const leave = leavingSpace.value;
  const invite = editingInvite.value;
  const m = useFrozenParts(!!leave || !!invite);
  if (!m) return null;
  return (
    <>
      {leave && <m.LeaveSpaceModal spaceId={leave.spaceId} accountId={leave.accountId} onClose={() => (leavingSpace.value = null)} />}
      {invite && <m.EditInviteModal {...invite} onClose={() => (editingInvite.value = null)} />}
    </>
  );
}
