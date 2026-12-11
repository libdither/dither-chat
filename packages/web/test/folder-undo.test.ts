/**
 * Tests for inverse-patch folder Undo (folderUndo.ts & Organize.tsx Delete Folder):
 * verifies Undo reverses only the targeted action and preserves concurrent folder edits made during the Undo window.
 */
import type * as P from '@dither-chat/protocol';
import { describe, expect, test } from 'bun:test';
import { captureMoveItemPatch, deleteFolder, undoDeleteFolder, undoMoveItem } from '../src/folderUndo.ts';

const folder = (id: string, name: string, items: { kind: P.FolderItemKind; id: string }[]): P.FolderView => ({
  id,
  name,
  icon: null,
  color: null,
  items,
});

describe('deleteFolder / undoDeleteFolder inverse patch', () => {
  test('restores a deleted top-level folder while preserving newly created, renamed, and concurrently edited folders', () => {
    const initial: P.FolderView[] = [
      folder('fld_work', 'Work', [
        { kind: 'space', id: 's1' },
        { kind: 'space', id: 's2' },
      ]),
      folder('fld_fun', 'Fun', [{ kind: 'space', id: 's3' }]),
    ];

    const res = deleteFolder(initial, 'fld_work')!;
    expect(res.next.map((f) => f.id)).toEqual(['fld_fun']);

    // Concurrent edits during the 8s Undo window:
    // 1. User renames Fun -> Games
    // 2. User creates a brand-new folder Music and moves s2 into it
    const afterConcurrent: P.FolderView[] = [
      folder('fld_fun', 'Games', [{ kind: 'space', id: 's3' }]),
      folder('fld_music', 'Music', [
        { kind: 'space', id: 's2' },
        { kind: 'space', id: 's4' },
      ]),
    ];

    const restored = undoDeleteFolder(afterConcurrent, res.patch);
    expect(restored.map((f) => f.id)).toEqual(['fld_work', 'fld_fun', 'fld_music']);
    // Only s1 (still loose) returns to Work; s2 stays in Music where the newer edit placed it.
    expect(restored[0]!.items).toEqual([{ kind: 'space', id: 's1' }]);
    // Renamed folder and newly created folder are completely preserved.
    expect(restored[1]!.name).toBe('Games');
    expect(restored[2]!.items).toEqual([
      { kind: 'space', id: 's2' },
      { kind: 'space', id: 's4' },
    ]);
  });

  test('restores a deleted nested folder inside its outer folder while preserving concurrent outer edits', () => {
    const initial: P.FolderView[] = [
      folder('fld_outer', 'Outer', [
        { kind: 'space', id: 's0' },
        { kind: 'folder', id: 'fld_sub' },
        { kind: 'space', id: 's3' },
      ]),
      folder('fld_sub', 'Sub', [
        { kind: 'space', id: 's1' },
        { kind: 'space', id: 's2' },
      ]),
      folder('fld_other', 'Other', []),
    ];

    const res = deleteFolder(initial, 'fld_sub')!;
    expect(res.next.find((f) => f.id === 'fld_outer')!.items).toEqual([
      { kind: 'space', id: 's0' },
      { kind: 'space', id: 's1' },
      { kind: 'space', id: 's2' },
      { kind: 'space', id: 's3' },
    ]);

    // Concurrent edits: user adds s4 to Outer, and moves s2 from Outer into Other.
    const afterConcurrent: P.FolderView[] = [
      folder('fld_outer', 'Outer', [
        { kind: 'space', id: 's0' },
        { kind: 'space', id: 's1' },
        { kind: 'space', id: 's3' },
        { kind: 'space', id: 's4' },
      ]),
      folder('fld_other', 'Other', [{ kind: 'space', id: 's2' }]),
    ];

    const restored = undoDeleteFolder(afterConcurrent, res.patch);
    const outer = restored.find((f) => f.id === 'fld_outer')!;
    const sub = restored.find((f) => f.id === 'fld_sub')!;
    const other = restored.find((f) => f.id === 'fld_other')!;
    expect(outer.items).toEqual([
      { kind: 'space', id: 's0' },
      { kind: 'folder', id: 'fld_sub' },
      { kind: 'space', id: 's3' },
      { kind: 'space', id: 's4' },
    ]);
    expect(sub.items).toEqual([{ kind: 'space', id: 's1' }]);
    expect(other.items).toEqual([{ kind: 'space', id: 's2' }]);
  });

  test('is idempotent if called twice', () => {
    const initial = [folder('fld_a', 'Alpha', [{ kind: 'space', id: 's1' }])];
    const res = deleteFolder(initial, 'fld_a')!;
    const once = undoDeleteFolder(res.next, res.patch);
    const twice = undoDeleteFolder(once, res.patch);
    expect(twice).toEqual(once);
  });
});

describe('captureMoveItemPatch / undoMoveItem inverse patch', () => {
  test('undoes one server move without clobbering subsequent moves or renames in OrganizeServers', () => {
    const initial: P.FolderView[] = [
      folder('fld_1', 'One', [{ kind: 'space', id: 's0' }]),
      folder('fld_2', 'Two', []),
    ];

    // Move 1: loose space:sA -> fld_1
    const patchA = captureMoveItemPatch(initial, 'space:sA', 'fld_1');

    // After Move 1 + Move 2 (space:sB -> fld_2) + Move 3 (space:sC -> fld_1) + Rename fld_1 -> "Primary"
    const afterConcurrent: P.FolderView[] = [
      folder('fld_1', 'Primary', [
        { kind: 'space', id: 's0' },
        { kind: 'space', id: 'sA' },
        { kind: 'space', id: 'sC' },
      ]),
      folder('fld_2', 'Two', [{ kind: 'space', id: 'sB' }]),
    ];

    // Undo Move 1 ONLY:
    const next = undoMoveItem(afterConcurrent, patchA)!;
    expect(next).not.toBeNull();
    expect(next.find((f) => f.id === 'fld_1')).toEqual(
      folder('fld_1', 'Primary', [
        { kind: 'space', id: 's0' },
        { kind: 'space', id: 'sC' },
      ]),
    );
    expect(next.find((f) => f.id === 'fld_2')!.items).toEqual([{ kind: 'space', id: 'sB' }]);
  });

  test('restores an auto-deleted emptied source folder while preserving concurrent moves', () => {
    const initial: P.FolderView[] = [
      folder('fld_src', 'Solo', [{ kind: 'space', id: 'sA' }]),
      folder('fld_dst', 'Dest', [{ kind: 'space', id: 's0' }]),
      folder('fld_other', 'Other', []),
    ];

    const patch = captureMoveItemPatch(initial, 'space:sA', 'fld_dst');
    expect(patch.emptiedFolder?.folder.id).toBe('fld_src');

    // commit() dropped fld_src when it emptied, and user also moved space:sB into fld_other.
    const afterConcurrent: P.FolderView[] = [
      folder('fld_dst', 'Dest', [
        { kind: 'space', id: 's0' },
        { kind: 'space', id: 'sA' },
      ]),
      folder('fld_other', 'Other', [{ kind: 'space', id: 'sB' }]),
    ];

    const next = undoMoveItem(afterConcurrent, patch)!;
    expect(next.map((f) => f.id)).toEqual(['fld_src', 'fld_dst', 'fld_other']);
    expect(next[0]!.items).toEqual([{ kind: 'space', id: 'sA' }]);
    expect(next[1]!.items).toEqual([{ kind: 'space', id: 's0' }]);
    expect(next[2]!.items).toEqual([{ kind: 'space', id: 'sB' }]);
  });

  test('returns null without clobbering when a newer move already relocated the item', () => {
    const initial: P.FolderView[] = [folder('fld_1', 'One', []), folder('fld_2', 'Two', [])];
    const patchA = captureMoveItemPatch(initial, 'space:sA', 'fld_1');

    // User moved space:sA to fld_1, then later moved space:sA to fld_2.
    const afterRelocated: P.FolderView[] = [
      folder('fld_1', 'One', []),
      folder('fld_2', 'Two', [{ kind: 'space', id: 'sA' }]),
    ];

    expect(undoMoveItem(afterRelocated, patchA)).toBeNull();
  });
});
