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
import type { TransformKind } from './transforms.ts';
import { refusalOf, type UploadJob } from './upload.ts';

interface AttachedTransform {
  /** Effective target limit in bytes this item is being fitted to (bunch/batch/custom aware). */
  targetBytes: number;
  /** Network/account per-file ceiling in bytes (for slider max & honest error messages). */
  limitBytes: number;
  /** Local family ('image' | 'video' | 'audio' | 'zip'). */
  kind: TransformKind;
  phase: 'probe' | 'confirm' | 'uploading' | 'inspecting' | 'options' | 'running' | 'ready' | 'unfit' | 'error';
  /** Short local pre-probe summary shown for >50 MB files before uploading bytes. */
  localSummary?: string;
  /** Auto-start the recommended option right after hub inspection finishes. */
  autoStart?: boolean;
  /** Explicit per-file byte budget chosen via Peek/SendScreen loupe slider (null/undefined = automatic). */
  customBudget?: number | null;
  /** Hub inspection result once raw upload completed. */
  options?: P.UploadOptionsView;
  /** Active or last hub transform job id. */
  jobId?: string;
  /** Selected option id. */
  optionId?: string;
  /** Verified derived upload produced by the hub transform. */
  result?: P.UploadTransformResult;
  /** Error text when inspection or transform failed, or hub restarted mid-job. */
  error?: string;
  /** Original raw upload kept so the user can change preset, re-budget, or revert without re-uploading. */
  origJob?: UploadJob;
}

export interface Attached {
  key: number;
  file: File;
  /** Display URL: derived hub preview URL once shrunk, else local object URL for media. */
  url: string | null;
  /** Owned local object URL (revoked on remove/clear); kept so Peek's loupe can compare Original vs Compressed. */
  localUrl?: string | null;
  /** Active upload job that will be sent: original when it fits, or ready derived job once shrunk. */
  job?: UploadJob;
  /** Hard refusal when the file cannot be sent or shrunk. */
  refused?: string;
  /** Present when the file exceeds the target budget and is handled by hub-side shrinking/zipping. */
  transform?: AttachedTransform;
}

// ------------------------------------------------------------------ draft attachments

/** Bumps whenever any place's draft attachment list changes. */
export const draftFilesRev = signal(0);
const draftFiles = new Map<string, Attached[]>();
const draftBatch = new Map<string, { bunches: number; batchScale: number }>();

export function getDraftFiles(place: string): Attached[] {
  return draftFiles.get(place) ?? [];
}

export function setDraftFiles(place: string, next: Attached[]) {
  if (next.length) draftFiles.set(place, next);
  else {
    draftFiles.delete(place);
    draftBatch.delete(place);
  }
  draftFilesRev.value++;
}

export function getDraftBatch(place: string): { bunches: number; batchScale: number } {
  return draftBatch.get(place) ?? { bunches: 1, batchScale: 1 };
}

export function setDraftBatch(place: string, bunches: number, batchScale: number) {
  if (bunches === 1 && batchScale === 1) draftBatch.delete(place);
  else draftBatch.set(place, { bunches, batchScale });
  draftFilesRev.value++;
}

export function findDraftFile(key: number): Attached | undefined {
  for (const list of draftFiles.values()) {
    const hit = list.find((f) => f.key === key);
    if (hit) return hit;
  }
  return undefined;
}

/** Updates one draft attachment by key wherever it currently lives (even after navigation or route migration). */
export function updateDraftFile(key: number, fn: (f: Attached) => Attached): boolean {
  for (const [place, list] of draftFiles) {
    if (!list.some((f) => f.key === key)) continue;
    draftFiles.set(
      place,
      list.map((f) => (f.key === key ? fn(f) : f)),
    );
    draftFilesRev.value++;
    return true;
  }
  return false;
}

/** Moves draft attachments from `from` to `to` on a route switch unless `to` already holds its own. */
export function migrateDraftFiles(from: string, to: string): boolean {
  if (!from || from === to) return false;
  const src = draftFiles.get(from);
  if (!src?.length || draftFiles.get(to)?.length) return false;
  draftFiles.set(to, src);
  draftFiles.delete(from);
  const batch = draftBatch.get(from);
  if (batch) {
    draftBatch.set(to, batch);
    draftBatch.delete(from);
  }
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
  /** Optional hub-transform hooks so oversized transformable files auto-fit instead of refusing. */
  onTransform?: (f: Attached, accepted: number) => { item: Attached; changed: boolean; accepted: boolean; newlyRefused?: boolean };
  tryTransformJob?: (f: Attached, accepted: number) => Attached | null;
  tryTransformRefused?: (f: Attached, accepted: number) => Attached | null;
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
    if (f.transform) {
      if (opts.onTransform) {
        const res = opts.onTransform(f, accepted);
        if (res.accepted) accepted++;
        next.push(res.item);
        if (res.newlyRefused) newlyRefused.push(res.item);
        if (res.changed) changed = true;
        continue;
      }
      if (opts.unsupported) {
        f.job?.cancel();
        f.transform.origJob?.cancel();
        const local = f.localUrl ?? f.url;
        if (local) opts.revokeUrl(local);
        const item: Attached = { key: f.key, file: f.file, url: null, refused: opts.unsupported };
        next.push(item);
        newlyRefused.push(item);
        changed = true;
        continue;
      }
      accepted++;
      next.push(f);
      continue;
    }
    if (f.job) {
      const refused = opts.unsupported ?? refusalOf({ size: f.file.size, readable: true }, splits ? 0 : accepted, net);
      if (refused) {
        const txItem = !opts.unsupported && opts.tryTransformJob ? opts.tryTransformJob(f, accepted) : null;
        if (txItem) {
          accepted++;
          next.push(txItem);
          changed = true;
          continue;
        }
        f.job.cancel();
        const local = f.localUrl ?? f.url;
        if (local) opts.revokeUrl(local);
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
        const localUrl = opts.makeUrl(f.file);
        next.push({ key: f.key, file: f.file, url: localUrl, localUrl, job: opts.startUpload(f.file) });
        changed = true;
      } else {
        const txItem = !opts.unsupported && isReadable && opts.tryTransformRefused ? opts.tryTransformRefused(f, accepted) : null;
        if (txItem) {
          accepted++;
          next.push(txItem);
          changed = true;
        } else if (refused !== f.refused) {
          next.push({ ...f, refused });
          changed = true;
        } else {
          next.push(f);
        }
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
  draftBatch.clear();
  draftReplyIds.clear();
  draftReplySnapshots.clear();
  draftFilesRev.value++;
  draftRepliesRev.value++;
}
