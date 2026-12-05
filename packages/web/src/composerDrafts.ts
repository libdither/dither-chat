/**
 * Per-place composer draft state kept outside component unmount lifecycles:
 * - attached files and their in-flight uploads (`draftFiles`), preserved across navigation and migrated across
 *   `focusPair` route switches (re-checked against the new route's limits);
 * - reply-to message anchors (`draftReplies`), keyed by place and resolved against the live timeline;
 * - pure helpers for edit-mode `ArrowUp` selection and route-switch limit notices.
 */
import type * as P from '@dither-chat/protocol';
import { splitsFiles } from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { refusalOf, type UploadJob } from './upload.ts';

export interface Attached {
  key: number;
  file: File;
  url: string | null;
  /** Its upload; none for a file refused before it began. */
  job?: UploadJob;
  refused?: string;
}

// ------------------------------------------------------------------ draft attachments

/** Bumps whenever any place's draft attachment list changes. */
export const draftFilesRev = signal(0);
const draftFiles = new Map<string, Attached[]>();

export function getDraftFiles(place: string): Attached[] {
  return draftFiles.get(place) ?? [];
}

export function setDraftFiles(place: string, next: Attached[]) {
  if (next.length) draftFiles.set(place, next);
  else draftFiles.delete(place);
  draftFilesRev.value++;
}

/** Moves draft attachments from `from` to `to` on a route switch unless `to` already holds its own. */
export function migrateDraftFiles(from: string, to: string): boolean {
  if (!from || from === to) return false;
  const src = draftFiles.get(from);
  if (!src?.length || draftFiles.get(to)?.length) return false;
  draftFiles.set(to, src);
  draftFiles.delete(from);
  draftFilesRev.value++;
  return true;
}

export function allDraftFiles(): Attached[] {
  return [...draftFiles.values()].flat();
}

interface RevalidateOpts {
  network: P.Network;
  netName: string;
  bytes: number;
  files: number;
  /** Set when the target route cannot send files from the chat composer at all. */
  unsupported?: string | null;
  readable: (f: Blob) => Promise<boolean>;
  startUpload: (f: File) => UploadJob;
  makeUrl: (f: File) => string | null;
  revokeUrl: (url: string) => void;
  isCancelled?: () => boolean;
}

/**
 * Re-checks attached files against a network's current upload limits (e.g. after switching send routes or accounts).
 * Cancels uploads for newly refused files and starts uploads for previously refused files that are now allowed.
 */
export async function revalidateDraftFiles(
  files: readonly Attached[],
  opts: RevalidateOpts,
): Promise<{ changed: boolean; next: Attached[]; newlyRefused: Attached[] } | null> {
  const net = { name: opts.netName, bytes: opts.bytes, files: opts.files };
  const splits = splitsFiles(opts.network);
  let changed = false;
  let accepted = 0;
  const next: Attached[] = [];
  const newlyRefused: Attached[] = [];
  for (const f of files) {
    if (f.job) {
      const refused = opts.unsupported ?? refusalOf({ size: f.file.size, readable: true }, splits ? 0 : accepted, net);
      if (refused) {
        f.job.cancel();
        if (f.url) opts.revokeUrl(f.url);
        const item: Attached = { key: f.key, file: f.file, url: null, refused };
        next.push(item);
        newlyRefused.push(item);
        changed = true;
      } else {
        accepted++;
        next.push(f);
      }
    } else {
      const isReadable = opts.unsupported ? true : f.file.size === 0 || (await opts.readable(f.file));
      if (opts.isCancelled?.()) return null;
      const refused = opts.unsupported ?? refusalOf({ size: f.file.size, readable: isReadable }, splits ? 0 : accepted, net);
      if (!refused) {
        accepted++;
        next.push({ key: f.key, file: f.file, url: opts.makeUrl(f.file), job: opts.startUpload(f.file) });
        changed = true;
      } else if (refused !== f.refused) {
        next.push({ ...f, refused });
        changed = true;
      } else {
        next.push(f);
      }
    }
  }
  return { changed, next, newlyRefused };
}

/** Notice shown when switching routes or limits causes attached files to exceed the new route's limit. */
export function refusedNotice(newlyRefused: readonly Attached[], netLabel: string): { title: string; body: string } | null {
  if (!newlyRefused.length) return null;
  if (newlyRefused.length === 1) {
    const f = newlyRefused[0];
    return { title: `Cannot send on ${netLabel}`, body: `${f.file.name || 'File'}: ${f.refused}` };
  }
  const names = newlyRefused
    .slice(0, 3)
    .map((f) => f.file.name || 'File')
    .join(', ');
  const more = newlyRefused.length > 3 ? ` and ${newlyRefused.length - 3} more` : '';
  return {
    title: `${newlyRefused.length} files cannot be sent on ${netLabel}`,
    body: `${names}${more}: ${newlyRefused[0].refused}`,
  };
}

// ------------------------------------------------------------------ draft replies

/** Bumps whenever any place's draft reply anchor changes. */
export const draftRepliesRev = signal(0);
const draftReplyIds = new Map<string, string>();
const draftReplySnapshots = new Map<string, P.MessageView>();

export function getDraftReplyId(place: string): string | null {
  return draftReplyIds.get(place) ?? null;
}

export function setDraftReply(place: string, m: P.MessageView | null) {
  const prev = draftReplyIds.get(place);
  if (m) {
    if (prev === m.id && draftReplySnapshots.get(m.id) === m) return;
    draftReplyIds.set(place, m.id);
    draftReplySnapshots.set(m.id, m);
  } else {
    if (!prev) return;
    draftReplyIds.delete(place);
  }
  if (prev && prev !== m?.id) {
    let used = false;
    for (const id of draftReplyIds.values()) if (id === prev) used = true;
    if (!used) draftReplySnapshots.delete(prev);
  }
  draftRepliesRev.value++;
}

export function resolveDraftReply(place: string, lookup: (id: string) => P.MessageView | undefined): P.MessageView | null {
  const id = draftReplyIds.get(place);
  if (!id) return null;
  return lookup(id) ?? draftReplySnapshots.get(id) ?? null;
}

// ------------------------------------------------------------------ edit helpers

/** Latest editable message in `messages` (optionally limited to `convIds`), for ArrowUp in an empty composer. */
export function latestEditableMessage(
  messages: readonly P.MessageView[],
  canEditMsg: (m: P.MessageView) => boolean,
  convIds?: ReadonlySet<string>,
): P.MessageView | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (convIds && !convIds.has(m.conversationId)) continue;
    if (m.kind === 'encrypted') continue;
    if (canEditMsg(m)) return m;
  }
  return null;
}

/** Clears all draft attachments and replies (for tests). */
export function clearAllDrafts() {
  draftFiles.clear();
  draftReplyIds.clear();
  draftReplySnapshots.clear();
  draftFilesRev.value++;
  draftRepliesRev.value++;
}
