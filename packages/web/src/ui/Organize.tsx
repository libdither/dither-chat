/** Arranging the sidebar: what a drop saves, and the menu entries for everything that is not a drag. */
import type * as P from '@dither-chat/protocol';
import { applyDrop, mayHold, moveStep, type DropTarget, type Layout } from '../layout.ts';
import { convsUnder, convTitle, directsOf, folderConvs, placePref, railEntries, sumUnread } from '../model.ts';
import { askConfirm, askPrompt } from '../confirm.ts';
import { db, go, markAllRead, patchPlaces, route, saveFolders } from '../state.ts';
import { type MenuEntry } from './ContextMenu.tsx';
import { arrangedRail, freezeOrder, organizing, sortOf } from '../arrange.ts';
import { canIndex, startIndexing } from '../indexjobs.ts';
import { FINDS_LABEL } from './MentionFinds.tsx';

const randomId = () => 'fld_' + Math.random().toString(36).slice(2, 12);
const splitKey = (key: string) => {
  const i = key.indexOf(':');
  return { kind: key.slice(0, i), id: key.slice(i + 1) };
};
const toKey = (it: P.FolderView['items'][number]) => `${it.kind}:${it.id}`;

function currentLayout(): Layout {
  return { order: railEntries().map((e) => e.key), folders: db.folders.map((f) => ({ id: f.id, items: f.items.map(toKey) })) };
}

function save(next: Layout, pinned?: { key: string; pinned: boolean }) {
  const had = new Map(db.folders.map((f) => [f.id, f]));
  const changed = next.folders.length !== db.folders.length || next.folders.some((f) => had.get(f.id)?.items.map(toKey).join() !== f.items.join());
  if (changed) {
    saveFolders(
      next.folders.map((f) => ({
        id: f.id,
        name: had.get(f.id)?.name ?? 'New folder',
        icon: had.get(f.id)?.icon ?? null,
        color: had.get(f.id)?.color ?? null,
        items: f.items.map((k) => {
          const { kind, id } = splitKey(k);
          return { kind: kind as P.FolderItemKind, id };
        }),
      })),
    );
  }
  const items: P.PlacePrefPatch[] = next.order.map((k, i) => {
    const { kind, id } = splitKey(k);
    return { kind: kind as P.PlaceKind, id, position: i, ...(k === pinned?.key ? { pinned: pinned.pinned } : {}) };
  });
  return patchPlaces(items);
}

/** Drops anywhere in the sidebar end here. Dropped next to a pinned entry, it becomes pinned too. */
export function dropPlace(key: string, target: DropTarget) {
  const next = applyDrop(currentLayout(), key, target, randomId);
  const anchor = target.folder ? null : splitKey(target.key);
  const pinned = anchor && target.where !== 'into' ? { key, pinned: placePref(anchor.kind as P.PlaceKind, anchor.id).pinned } : undefined;
  save(next, pinned);
}

function moveToFolder(key: string, folderId: string | null) {
  const l = currentLayout();
  const folders = l.folders.map((f) => ({ ...f, items: f.items.filter((k) => k !== key) }));
  if (folderId) folders.find((f) => f.id === folderId)?.items.push(key);
  // Out of a folder that sits in a folder: into the outer one, as a step up.
  const outer = !folderId && db.folders.find((f) => f.items.some((i) => toKey(i) === key));
  const up = outer ? db.folders.find((f) => f.items.some((i) => i.kind === 'folder' && i.id === outer.id)) : undefined;
  if (up && mayHold(folders, up.id, key)) folders.find((f) => f.id === up.id)?.items.push(key);
  const order = l.order.filter((k) => k !== key);
  save({ order: folderId || up ? order : [...order, key], folders });
}

async function newFolderWith(key: string) {
  const { kind, id } = splitKey(key);
  const name = (await askPrompt({ title: 'New folder', initial: 'New folder', placeholder: 'Folder name', confirmLabel: 'Create folder' }))?.trim();
  if (!name) return;
  saveFolders([...db.folders, { id: randomId(), name, icon: null, color: null, items: [{ kind: kind as P.FolderItemKind, id }] }]);
}

/** Where a place sits in the sidebar: pin, order, folders, hide. Every place's menu ends with these. */
export function arrangeEntries(key: string): MenuEntry[] {
  const { kind, id } = splitKey(key);
  const placeKind = kind as P.PlaceKind;
  const pref = kind === 'person' ? null : placePref(placeKind, id);
  const inFolder = db.folders.find((f) => f.items.some((i) => toKey(i) === key));
  // In an automatic order, moving by hand first makes the order on screen yours (arrange.ts).
  const auto = sortOf('rail') !== 'manual' && !inFolder;
  const order = auto ? arrangedRail().map((e) => e.key) : currentLayout().order;
  const pos = order.indexOf(key);
  const step = (d: -1 | 1) => {
    if (auto) freezeOrder(true);
    save({ ...currentLayout(), order: moveStep(currentLayout().order, key, d) });
  };
  const layout = currentLayout();
  const others = db.folders.filter((f) => f.id !== inFolder?.id && mayHold(layout.folders, f.id, key));
  return [
    pref && pos >= 0 && { label: pref.pinned ? 'Unpin' : 'Pin to Top', icon: 'star', run: () => patchPlaces([{ kind: placeKind, id, pinned: !pref.pinned }]) },
    kind === 'conversation' && !inFolder && { label: pref?.railed ? 'Remove from Sidebar' : 'Add to Sidebar', icon: 'plus', run: () => patchPlaces([{ kind: 'conversation', id, railed: !pref?.railed }]) },
    pos >= 0 && { label: 'Move Up', icon: 'chevronUp', disabled: pos === 0, run: () => step(-1) },
    pos >= 0 && { label: 'Move Down', icon: 'chevronDown', disabled: pos === order.length - 1, run: () => step(1) },
    (kind !== 'folder' || others.length > 0) && {
      label: 'Move to Folder',
      icon: 'folder',
      hint: 'F',
      sub: [
        ...others.map((f): MenuEntry => ({ label: f.name, icon: 'folder', run: () => moveToFolder(key, f.id) })),
        ...(others.length ? [{ kind: 'sep' } as MenuEntry] : []),
        ...(kind !== 'folder' ? [{ label: 'New Folder…', icon: 'plus', run: () => newFolderWith(key) } as MenuEntry] : []),
      ],
    },
    inFolder && { label: `Take Out of ${inFolder.name}`, icon: 'unlink', run: () => moveToFolder(key, null) },
    pref && kind !== 'folder' && { label: pref.hidden ? 'Show in Sidebar' : 'Hide', icon: 'eye', run: () => patchPlaces([{ kind: placeKind, id, hidden: !pref.hidden }]) },
    { label: 'Organize Servers…', icon: 'layers', run: () => (organizing.value = true) },
  ].filter(Boolean) as MenuEntry[];
}

/** A folder's own menu: quick-jump to its items, read, open, rename, delete. */
export function folderEntries(id: string): MenuEntry[][] {
  const folder = db.folders.find((f) => f.id === id);
  if (!folder) return [];
  const open = placePref('folder', id).open;
  const quick: MenuEntry[] = folder.items
    .map((it): { label: string; icon: string; unread: number; run: () => void } | null => {
      if (it.kind === 'space') {
        const s = db.spaces.get(it.id);
        return s ? { label: s.name, icon: 'hash', unread: sumUnread(convsUnder(s.id)).unread, run: () => go({ view: 'space', space: s.id }) } : null;
      }
      if (it.kind === 'conversation') {
        const c = db.conversations.get(it.id);
        return c ? { label: convTitle(c), icon: 'groups', unread: sumUnread([c]).unread, run: () => go({ view: 'folder', folder: id, conv: c.id }) } : null;
      }
      if (it.kind === 'person') {
        const p = db.persons.get(it.id);
        return p ? { label: p.name, icon: 'user', unread: sumUnread(directsOf(p.id)).unread, run: () => go({ view: 'folder', folder: id, person: p.id }) } : null;
      }
      const sub = db.folders.find((f) => f.id === it.id);
      return sub ? { label: sub.name, icon: 'folder', unread: sumUnread(folderConvs(sub)).unread, run: () => go({ view: 'folder', folder: sub.id }) } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .slice(0, 5)
    .map((x, i): MenuEntry => ({ label: x.label, icon: x.icon, hint: String(i + 1), count: x.unread || undefined, track: 'folder quick jump', run: x.run }));
  return [
    quick,
    [{ label: 'Mark Folder As Read', icon: 'check', hint: 'R', disabled: !sumUnread(folderConvs(folder)).unread, run: () => markAllRead(folderConvs(folder), folder.name) }],
    [
      { label: open ? 'Close in Sidebar' : 'Open in Sidebar', icon: 'folder', hint: 'O', run: () => patchPlaces([{ kind: 'folder', id, open: !open }]) },
      { label: 'Open as List', icon: 'groups', hint: 'L', run: () => go({ view: 'folder', folder: id }) },
      // Whom the @ list offers in the folder's chats that do not say (docs/mentions.md).
      {
        label: '@ Finds',
        icon: 'at',
        sub: ([null, 'here', 'friends', 'everyone'] as const).map((s): MenuEntry => ({ label: s ? FINDS_LABEL[s] : 'Default', radio: true, checked: (placePref('folder', id).mentionScope ?? null) === s, run: () => patchPlaces([{ kind: 'folder', id, mentionScope: s }]) })),
      },
      ...(canIndex('folder', id) ? [{ label: 'Index Servers in This Folder…', icon: 'archive', run: () => startIndexing('folder', id) }] : []),
      {
        label: 'Rename Folder…',
        icon: 'pencil',
        run: () =>
          void askPrompt({ title: 'Rename folder', initial: folder.name, placeholder: 'Folder name', confirmLabel: 'Rename' }).then((v) => {
            const name = v?.trim();
            if (name) saveFolders(db.folders.map((f) => (f.id === id ? { ...f, name } : f)));
          }),
      },
    ],
    arrangeEntries(`folder:${id}`),
    [
      {
        label: 'Delete Folder',
        icon: 'trash',
        danger: true,
        run: () => {
          const outer = db.folders.find((f) => f.items.some((i) => i.kind === 'folder' && i.id === id));
          void askConfirm({
            title: `Delete folder “${folder.name}”?`,
            body: `What is in it stays ${outer ? `in ${outer.name}` : 'in the sidebar'}.`,
            confirmLabel: 'Delete folder',
            danger: true,
          }).then((ok) => {
            if (!ok) return;
            const cur = db.folders.find((f) => f.id === id);
            if (!cur) return;
            const curOuter = db.folders.find((f) => f.items.some((i) => i.kind === 'folder' && i.id === id));
            // Inside another folder, what it held moves up into that one, where it was.
            saveFolders(
              db.folders
                .filter((f) => f.id !== id)
                .map((f) => (f.id === curOuter?.id ? { ...f, items: f.items.flatMap((i) => (i.kind === 'folder' && i.id === id ? cur.items : [i])) } : f)),
            );
            const r = route.value;
            if (r.view === 'folder' && r.folder === id) go({ view: 'inbox' });
          });
        },
      },
    ],
  ];
}

export function placeConvs(kind: string, id: string): P.ConversationView[] {
  if (kind === 'folder') {
    const f = db.folders.find((f) => f.id === id);
    return f ? folderConvs(f) : [];
  }
  if (kind === 'space') return convsUnder(id);
  if (kind === 'person') return directsOf(id);
  const c = db.conversations.get(id);
  return c ? [c] : [];
}

export function placeLabel(key: string): string {
  const { kind, id } = splitKey(key);
  if (kind === 'folder') return db.folders.find((f) => f.id === id)?.name ?? 'Folder';
  if (kind === 'space') return db.spaces.get(id)?.name ?? 'Space';
  if (kind === 'person') return db.persons.get(id)?.name ?? 'Person';
  return convTitle(db.conversations.get(id));
}
