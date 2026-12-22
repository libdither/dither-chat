/**
 * Sidebar drag-and-drop placement helpers kept in a leaf so `Rail.tsx` does not pull `Organize.tsx`
 * (menu entries, folder undo, indexing, `MentionFinds`, `ProfileShell`) into the startup bundle.
 */
import type * as P from '@dither-chat/protocol';
import { applyDrop, type DropTarget, type Layout } from '../layout.ts';
import { convTitle } from '../model/conversation.ts';
import { placePref, railEntries } from '../model/places.ts';
import { db, patchPlaces, saveFolders } from '../state.ts';

export const randomFolderId = () => 'fld_' + Math.random().toString(36).slice(2, 12);

export const splitPlaceKey = (key: string) => {
  const i = key.indexOf(':');
  return { kind: key.slice(0, i), id: key.slice(i + 1) };
};

export const folderItemKey = (it: P.FolderView['items'][number]) => `${it.kind}:${it.id}`;

export function currentPlaceLayout(): Layout {
  return { order: railEntries().map((e) => e.key), folders: db.folders.map((f) => ({ id: f.id, items: f.items.map(folderItemKey) })) };
}

export function savePlaceLayout(next: Layout, pinned?: { key: string; pinned: boolean }) {
  const had = new Map(db.folders.map((f) => [f.id, f]));
  const changed = next.folders.length !== db.folders.length || next.folders.some((f) => had.get(f.id)?.items.map(folderItemKey).join() !== f.items.join());
  if (changed) {
    saveFolders(
      next.folders.map((f) => ({
        id: f.id,
        name: had.get(f.id)?.name ?? 'New folder',
        icon: had.get(f.id)?.icon ?? null,
        color: had.get(f.id)?.color ?? null,
        items: f.items.map((k) => {
          const { kind, id } = splitPlaceKey(k);
          return { kind: kind as P.FolderItemKind, id };
        }),
      })),
    );
  }
  const items: P.PlacePrefPatch[] = next.order.map((k, i) => {
    const { kind, id } = splitPlaceKey(k);
    return { kind: kind as P.PlaceKind, id, position: i, ...(k === pinned?.key ? { pinned: pinned.pinned } : {}) };
  });
  return patchPlaces(items);
}

/** Drops anywhere in the sidebar end here. Dropped next to a pinned entry, it becomes pinned too. */
export function dropPlace(key: string, target: DropTarget) {
  const next = applyDrop(currentPlaceLayout(), key, target, randomFolderId);
  const anchor = target.folder ? null : splitPlaceKey(target.key);
  const pinned = anchor && target.where !== 'into' ? { key, pinned: placePref(anchor.kind as P.PlaceKind, anchor.id).pinned } : undefined;
  savePlaceLayout(next, pinned);
}

export function placeLabel(key: string): string {
  const { kind, id } = splitPlaceKey(key);
  if (kind === 'folder') return db.folders.find((f) => f.id === id)?.name ?? 'Folder';
  if (kind === 'space') return db.spaces.get(id)?.name ?? 'Space';
  if (kind === 'person') return db.persons.get(id)?.name ?? 'Person';
  return convTitle(db.conversations.get(id));
}
