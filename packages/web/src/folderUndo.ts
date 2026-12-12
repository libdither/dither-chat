/**
 * Inverse-patch Undo helpers for folder mutations (ui/Organize.tsx, ui/OrganizeServers.tsx).
 * Reversing only the specific action against current `db.folders` preserves concurrent folder edits made during
 * the Undo window instead of clobbering them with a stale full snapshot.
 */
import type * as P from '@dither-chat/protocol';

const itemKey = (it: { kind: string; id: string }) => `${it.kind}:${it.id}`;
const cloneFolder = (f: P.FolderView): P.FolderView => ({ ...f, items: f.items.map((it) => ({ ...it })) });

interface DeletedFolderPatch {
  folder: P.FolderView;
  folderIndex: number;
  outerId: string | null;
  outerItemIndex: number;
}

/** Delete folder `id`, lifting its items into its outer folder (when nested) and returning an inverse patch. */
export function deleteFolder(
  folders: readonly P.FolderView[],
  id: string,
): { next: P.FolderView[]; patch: DeletedFolderPatch } | null {
  const folderIndex = folders.findIndex((f) => f.id === id);
  if (folderIndex < 0) return null;
  const target = folders[folderIndex]!;
  const outer = folders.find((f) => f.items.some((i) => i.kind === 'folder' && i.id === id)) ?? null;
  const outerItemIndex = outer ? outer.items.findIndex((i) => i.kind === 'folder' && i.id === id) : -1;
  const next = folders
    .filter((f) => f.id !== id)
    .map((f) =>
      f.id === outer?.id
        ? { ...f, items: f.items.flatMap((i) => (i.kind === 'folder' && i.id === id ? target.items.map((x) => ({ ...x })) : [{ ...i }])) }
        : cloneFolder(f),
    );
  return {
    next,
    patch: {
      folder: cloneFolder(target),
      folderIndex,
      outerId: outer?.id ?? null,
      outerItemIndex,
    },
  };
}

/**
 * Inverse patch for `deleteFolder`: restores the deleted folder onto `current` without clobbering newer edits
 * (newly created/renamed/deleted folders, newly added items, or items moved elsewhere since deletion).
 */
export function undoDeleteFolder(current: readonly P.FolderView[], patch: DeletedFolderPatch): P.FolderView[] {
  if (current.some((f) => f.id === patch.folder.id)) return current.map(cloneFolder);
  const next = current.map(cloneFolder);
  const existingIds = new Set(next.map((f) => f.id));
  const outer = patch.outerId ? (next.find((f) => f.id === patch.outerId) ?? null) : null;

  const holderOf = new Map<string, string>();
  for (const f of next) for (const it of f.items) holderOf.set(itemKey(it), f.id);

  // Only reclaim items that are still where deletion left them (in `outer` if nested and still present, else loose).
  const restoredItems = patch.folder.items.filter((it) => {
    if (it.kind === 'folder' && !existingIds.has(it.id)) return false;
    const holder = holderOf.get(itemKey(it));
    return outer ? holder === outer.id : holder === undefined;
  });
  const restoredKeys = new Set(restoredItems.map(itemKey));

  if (outer) {
    const firstMovedPos = outer.items.findIndex((it) => restoredKeys.has(itemKey(it)));
    const kept = outer.items.filter((it) => !restoredKeys.has(itemKey(it)));
    const insertAt = firstMovedPos >= 0 ? Math.min(firstMovedPos, kept.length) : Math.min(Math.max(0, patch.outerItemIndex), kept.length);
    kept.splice(insertAt, 0, { kind: 'folder', id: patch.folder.id });
    outer.items = kept;
  }

  const restored: P.FolderView = { ...patch.folder, items: restoredItems.map((it) => ({ ...it })) };
  const idx = Math.min(Math.max(0, patch.folderIndex), next.length);
  next.splice(idx, 0, restored);
  return next;
}

interface MovedItemPatch {
  key: string;
  toFolderId: string;
  fromFolderId: string | null;
  fromItemIndex: number;
  /** Captured when moving `key` out of `fromFolder` emptied it and caused commit() to auto-delete it. */
  emptiedFolder: {
    folder: P.FolderView;
    folderIndex: number;
    outerId: string | null;
    outerItemIndex: number;
  } | null;
}

/** Capture the minimal patch needed to undo moving a single `key` into `toFolderId`. */
export function captureMoveItemPatch(folders: readonly P.FolderView[], key: string, toFolderId: string): MovedItemPatch {
  const fromFolderIndex = folders.findIndex((f) => f.items.some((it) => itemKey(it) === key));
  const fromFolder = fromFolderIndex >= 0 ? folders[fromFolderIndex]! : null;
  const fromItemIndex = fromFolder ? fromFolder.items.findIndex((it) => itemKey(it) === key) : -1;
  let emptiedFolder: MovedItemPatch['emptiedFolder'] = null;
  if (fromFolder && fromFolder.id !== toFolderId && fromFolder.items.length === 1) {
    const outer = folders.find((f) => f.items.some((i) => i.kind === 'folder' && i.id === fromFolder.id)) ?? null;
    const outerItemIndex = outer ? outer.items.findIndex((i) => i.kind === 'folder' && i.id === fromFolder.id) : -1;
    emptiedFolder = {
      folder: cloneFolder(fromFolder),
      folderIndex: fromFolderIndex,
      outerId: outer?.id ?? null,
      outerItemIndex,
    };
  }
  return {
    key,
    toFolderId,
    fromFolderId: fromFolder?.id ?? null,
    fromItemIndex,
    emptiedFolder,
  };
}

/**
 * Inverse patch for a one-item folder move: moves only `patch.key` back out of `patch.toFolderId` to its prior
 * location, preserving all other edits made during the Undo window. Returns null if `patch.key` is no longer in
 * `patch.toFolderId` (a newer edit already moved or removed it).
 */
export function undoMoveItem(current: readonly P.FolderView[], patch: MovedItemPatch): P.FolderView[] | null {
  const toIdx = current.findIndex((f) => f.id === patch.toFolderId);
  if (toIdx < 0) return null;
  const toFolder = current[toIdx]!;
  if (!toFolder.items.some((it) => itemKey(it) === patch.key)) return null;

  const sep = patch.key.indexOf(':');
  const item = { kind: patch.key.slice(0, sep) as P.FolderItemKind, id: patch.key.slice(sep + 1) };
  const next = current.map(cloneFolder);
  next[toIdx]!.items = next[toIdx]!.items.filter((it) => itemKey(it) !== patch.key);

  if (patch.fromFolderId && patch.fromFolderId !== patch.toFolderId) {
    const from = next.find((f) => f.id === patch.fromFolderId);
    if (from) {
      if (!from.items.some((it) => itemKey(it) === patch.key)) {
        const at = Math.min(Math.max(0, patch.fromItemIndex), from.items.length);
        from.items.splice(at, 0, item);
      }
    } else if (patch.emptiedFolder) {
      const restored: P.FolderView = { ...patch.emptiedFolder.folder, items: [item] };
      const fIdx = Math.min(Math.max(0, patch.emptiedFolder.folderIndex), next.length);
      next.splice(fIdx, 0, restored);
      if (patch.emptiedFolder.outerId) {
        const outer = next.find((f) => f.id === patch.emptiedFolder!.outerId);
        if (outer && !outer.items.some((it) => it.kind === 'folder' && it.id === restored.id)) {
          const oIdx = Math.min(Math.max(0, patch.emptiedFolder.outerItemIndex), outer.items.length);
          outer.items.splice(oIdx, 0, { kind: 'folder', id: restored.id });
        }
      }
    }
  }
  return next;
}
