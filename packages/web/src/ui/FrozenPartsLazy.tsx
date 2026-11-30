/**
 * Lazy loader for frozen archive UI: Leave & Freeze dialog, FrozenBar, FrozenSpaceCard, Edit Invite modal,
 * and rejoin / delete helpers (ui/FrozenParts.tsx). Loaded on demand so startup stays light.
 */
import { useEffect, useState } from 'preact/hooks';
import { editingInvite, leavingSpace } from '../servers.ts';

type Parts = typeof import('./FrozenParts.tsx');
let parts: Parts | null = null;
let loading: Promise<Parts> | null = null;

export function loadFrozenParts(): Promise<Parts> {
  return (loading ??= import('./FrozenParts.tsx').then(
    (m) => (parts = m),
    (e) => {
      loading = null;
      throw e;
    },
  ));
}

export function useFrozenParts(want: boolean): Parts | null {
  const [m, setM] = useState(parts);
  useEffect(() => {
    if (want && !m) loadFrozenParts().then(setM, () => {});
  }, [want]);
  return m;
}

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
