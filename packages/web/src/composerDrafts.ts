/**
 * Per-place composer draft state kept outside component unmount lifecycles:
 * - attached files and their in-flight uploads (`draftFiles`), preserved across navigation and migrated across
 *   `focusPair` route switches (re-checked against the new route's limits), bounded by LRU + TTL so abandoned drafts
 *   never leak blob URLs, upload jobs, or generation tokens;
 * - reply-to message anchors (`draftReplies`), keyed by place and bounded by LRU + TTL, keeping parent panes off
 *   `timelineRev`;
 * - pure helpers for edit-mode `ArrowUp` selection, route-aware edit Undo restoration, and route-switch limit notices.
 */
import type * as P from '@dither-chat/protocol';
import { splitsFiles } from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { personChatOnRoute, type Route } from './routes.ts';
import type { TransformKind } from './transforms.ts';
import { refusalOf, type UploadJob } from './upload.ts';

// Keep a preview dismissal beside the draft without changing the plain text that other readers expect.
export const dismissedPreviewKey = (place: string) => `dither-chat:no-preview:${place}`;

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
  /** Owned local object URL (revoked on remove/clear/evict); kept so Peek's loupe can compare Original vs Compressed. */
  localUrl?: string | null;
  /** Active upload job that will be sent: original when it fits, or ready derived job once shrunk. */
  job?: UploadJob;
  /** Hard refusal when the file cannot be sent or shrunk. */
  refused?: string;
  /** Present when the file exceeds the target budget and is handled by hub-side shrinking/zipping. */
  transform?: AttachedTransform;
  /** For JPEGs: whether EXIF metadata is stripped before upload (initialized from Settings → Sending, toggleable per image). */
  stripExif?: boolean;
}

// ------------------------------------------------------------------ bounds & lifecycle

const DEFAULT_MAX_DRAFT_FILE_PLACES = 12;
const DEFAULT_DRAFT_FILE_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_DRAFT_REPLIES = 32;
const DEFAULT_DRAFT_REPLY_TTL_MS = 2 * 60 * 60_000;

const defaultRevokeUrl = (url: string) => {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
};

interface DraftRuntime {
  maxFilePlaces: number;
  fileTtlMs: number;
  maxReplies: number;
  replyTtlMs: number;
  now: () => number;
  revokeUrl: (url: string) => void;
  cancelTransform?: (jobId: string) => void;
}

const runtime: DraftRuntime = {
  maxFilePlaces: DEFAULT_MAX_DRAFT_FILE_PLACES,
  fileTtlMs: DEFAULT_DRAFT_FILE_TTL_MS,
  maxReplies: DEFAULT_MAX_DRAFT_REPLIES,
  replyTtlMs: DEFAULT_DRAFT_REPLY_TTL_MS,
  now: () => Date.now(),
  revokeUrl: defaultRevokeUrl,
};

/** Registers runtime hooks (transform cancellation, custom clock/limits for tests). */
export function configureDraftRuntime(patch: Partial<DraftRuntime>) {
  Object.assign(runtime, patch);
}

/** Resets runtime hooks and limits to defaults (for tests). */
export function resetDraftRuntime() {
  runtime.maxFilePlaces = DEFAULT_MAX_DRAFT_FILE_PLACES;
  runtime.fileTtlMs = DEFAULT_DRAFT_FILE_TTL_MS;
  runtime.maxReplies = DEFAULT_MAX_DRAFT_REPLIES;
  runtime.replyTtlMs = DEFAULT_DRAFT_REPLY_TTL_MS;
  runtime.now = () => Date.now();
  runtime.revokeUrl = defaultRevokeUrl;
  runtime.cancelTransform = undefined;
}

// ------------------------------------------------------------------ per-file async generation tokens

// Module-level generation map so in-flight probes/transforms survive navigation and ignore stale completions
// after remove, clear, revalidation, or LRU/TTL eviction. Deleting on dispose keeps the map bounded.
const fileGens = new Map<number, number>();

export function bumpFileGen(key: number): number {
  const g = (fileGens.get(key) ?? 0) + 1;
  fileGens.set(key, g);
  return g;
}

export function isFileGen(key: number, g: number): boolean {
  return fileGens.get(key) === g;
}

export function clearFileGen(key: number) {
  fileGens.delete(key);
}

export function fileGenCount(): number {
  return fileGens.size;
}

/** Revokes any owned `blob:` URLs held by `f` without double-revoking identical URLs. */
export function revokeAttachedBlob(f: Attached, revokeUrl: (url: string) => void = runtime.revokeUrl) {
  const local = f.localUrl && f.localUrl.startsWith('blob:') ? f.localUrl : null;
  const display = f.url && f.url.startsWith('blob:') ? f.url : null;
  if (local) revokeUrl(local);
  if (display && display !== local) revokeUrl(display);
}

/** Releases an attachment's generation token, blob URLs, and (unless handed off on send) active upload/transform jobs. */
export function disposeAttached(f: Attached, sent: boolean) {
  clearFileGen(f.key);
  if (!sent) {
    if (f.transform?.jobId && f.transform.phase === 'running') runtime.cancelTransform?.(f.transform.jobId);
    f.job?.cancel();
    f.transform?.origJob?.cancel();
  }
  revokeAttachedBlob(f);
}

// ------------------------------------------------------------------ draft attachments

interface DraftFilesEntry {
  files: Attached[];
  touchedAt: number;
}

/** Bumps whenever any place's draft attachment list changes. */
export const draftFilesRev = signal(0);
const draftFiles = new Map<string, DraftFilesEntry>();
const draftBatch = new Map<string, { bunches: number; batchScale: number }>();
const placeRevs = new Map<string, number>();

function bumpPlaceRev(place: string) {
  placeRevs.set(place, (placeRevs.get(place) ?? 0) + 1);
}

function isFileEntryExpired(entry: DraftFilesEntry, at: number): boolean {
  return at - entry.touchedAt > runtime.fileTtlMs;
}

function evictFilePlace(place: string, entry: DraftFilesEntry) {
  draftFiles.delete(place);
  draftBatch.delete(place);
  bumpPlaceRev(place);
  for (const f of entry.files) disposeAttached(f, false);
}

function pruneDraftFilesLocked(at: number, keepPlace?: string): boolean {
  let evicted = false;
  for (const [place, entry] of [...draftFiles]) {
    if (place === keepPlace) continue;
    if (isFileEntryExpired(entry, at)) {
      evictFilePlace(place, entry);
      evicted = true;
    }
  }
  while (draftFiles.size > runtime.maxFilePlaces) {
    let victim: [string, DraftFilesEntry] | undefined;
    for (const pair of draftFiles) {
      if (pair[0] !== keepPlace) {
        victim = pair;
        break;
      }
    }
    if (!victim) break;
    evictFilePlace(victim[0], victim[1]);
    evicted = true;
  }
  return evicted;
}

/** Monotonic per-place mutation counter used to guard async revalidation against stale overwrites. */
export function getDraftPlaceRev(place: string): number {
  return placeRevs.get(place) ?? 0;
}

export function getDraftFiles(place: string): Attached[] {
  const entry = draftFiles.get(place);
  if (!entry || isFileEntryExpired(entry, runtime.now())) return [];
  return entry.files;
}

export function setDraftFiles(place: string, next: Attached[]) {
  const at = runtime.now();
  if (next.length) {
    // Re-insert so Map iteration order reflects recency (oldest first = LRU eviction order).
    draftFiles.delete(place);
    draftFiles.set(place, { files: next, touchedAt: at });
    pruneDraftFilesLocked(at, place);
  } else {
    draftFiles.delete(place);
    draftBatch.delete(place);
    pruneDraftFilesLocked(at);
  }
  bumpPlaceRev(place);
  draftFilesRev.value++;
}

/**
 * Commits `next` to `place` only if `place` has not been modified since `expectedRev`.
 * Returns true if committed, false if stale (no mutation performed).
 */
export function commitDraftFiles(place: string, expectedRev: number, next: Attached[]): boolean {
  if (getDraftPlaceRev(place) !== expectedRev) return false;
  setDraftFiles(place, next);
  return true;
}

/** Marks `place`'s draft attachments as recently active without triggering a redraw. */
export function touchDraftFiles(place: string) {
  const entry = draftFiles.get(place);
  if (!entry) return;
  const at = runtime.now();
  if (isFileEntryExpired(entry, at)) {
    evictFilePlace(place, entry);
    draftFilesRev.value++;
    return;
  }
  draftFiles.delete(place);
  draftFiles.set(place, { files: entry.files, touchedAt: at });
}

export function getDraftBatch(place: string): { bunches: number; batchScale: number } {
  const entry = draftFiles.get(place);
  if (entry && isFileEntryExpired(entry, runtime.now())) return { bunches: 1, batchScale: 1 };
  return draftBatch.get(place) ?? { bunches: 1, batchScale: 1 };
}

export function setDraftBatch(place: string, bunches: number, batchScale: number) {
  if (bunches === 1 && batchScale === 1) draftBatch.delete(place);
  else draftBatch.set(place, { bunches, batchScale });
  bumpPlaceRev(place);
  draftFilesRev.value++;
}

export function findDraftFile(key: number): Attached | undefined {
  const at = runtime.now();
  for (const entry of draftFiles.values()) {
    if (isFileEntryExpired(entry, at)) continue;
    const hit = entry.files.find((f) => f.key === key);
    if (hit) return hit;
  }
  return undefined;
}

/** Updates one draft attachment by key wherever it currently lives (even after navigation or route migration). */
export function updateDraftFile(key: number, fn: (f: Attached) => Attached): boolean {
  const at = runtime.now();
  for (const [place, entry] of draftFiles) {
    if (!entry.files.some((f) => f.key === key)) continue;
    const next = entry.files.map((f) => (f.key === key ? fn(f) : f));
    draftFiles.delete(place);
    draftFiles.set(place, { files: next, touchedAt: at });
    bumpPlaceRev(place);
    draftFilesRev.value++;
    return true;
  }
  return false;
}

/** Moves draft attachments from `from` to `to` on a route switch unless `to` already holds its own. */
export function migrateDraftFiles(from: string, to: string): boolean {
  if (!from || from === to) return false;
  const at = runtime.now();
  const src = draftFiles.get(from);
  if (!src?.files.length || isFileEntryExpired(src, at)) return false;
  const dst = draftFiles.get(to);
  if (dst?.files.length && !isFileEntryExpired(dst, at)) return false;
  if (dst && isFileEntryExpired(dst, at)) evictFilePlace(to, dst);
  draftFiles.delete(from);
  draftFiles.delete(to);
  draftFiles.set(to, { files: src.files, touchedAt: at });
  const batch = draftBatch.get(from);
  if (batch) {
    draftBatch.set(to, batch);
    draftBatch.delete(from);
  }
  bumpPlaceRev(from);
  bumpPlaceRev(to);
  pruneDraftFilesLocked(at, to);
  draftFilesRev.value++;
  return true;
}

export function allDraftFiles(): Attached[] {
  const at = runtime.now();
  const out: Attached[] = [];
  for (const entry of draftFiles.values()) {
    if (!isFileEntryExpired(entry, at)) out.push(...entry.files);
  }
  return out;
}

export function draftFilePlaceCount(): number {
  return draftFiles.size;
}

interface RevalidateOpts {
  network: P.Network;
  netName: string;
  bytes: number;
  files: number;
  /** Set when the target route cannot send files from the chat composer at all. */
  unsupported?: string | null;
  readable: (f: Blob) => Promise<boolean>;
  startUpload: (f: File, stripExif?: boolean) => UploadJob;
  /** Optional resolver for per-file JPEG EXIF stripping when a previously refused file becomes accepted. */
  resolveStripExif?: (f: Attached) => boolean | undefined;
  makeUrl: (f: File) => string | null;
  revokeUrl: (url: string) => void;
  /** Checked after all async readability checks and before any side effects commit. */
  isCancelled?: () => boolean;
  /** Optional hub-transform hooks (invoked only in the synchronous commit phase, never before `await`). */
  onTransform?: (f: Attached, accepted: number) => { item: Attached; changed: boolean; accepted: boolean; newlyRefused?: boolean };
  tryTransformJob?: (f: Attached, accepted: number) => Attached | null;
  tryTransformRefused?: (f: Attached, accepted: number) => Attached | null;
}

/**
 * Re-checks attached files against a network's current upload limits (e.g. after switching send routes or accounts).
 *
 * Pure until commit: all async `readable()` probes run first with zero side effects. If `isCancelled()` is true
 * when they finish, returns `null` without cancelling uploads, revoking blob URLs, or starting new uploads.
 * Only once committed synchronously does it cancel newly refused uploads or start uploads for newly allowed files.
 */
export async function revalidateDraftFiles(
  files: readonly Attached[],
  opts: RevalidateOpts,
): Promise<{ changed: boolean; next: Attached[]; newlyRefused: Attached[] } | null> {
  // Phase 1: Pure async readability probes — ZERO side effects before all awaits finish.
  const readableByKey = new Map<number, boolean>();
  const toCheck = files.filter((f) => !f.transform && !f.job);
  if (toCheck.length) {
    await Promise.all(
      toCheck.map(async (f) => {
        const ok = opts.unsupported ? true : f.file.size === 0 || (await opts.readable(f.file));
        readableByKey.set(f.key, ok);
      }),
    );
  }
  if (opts.isCancelled?.()) return null;

  // Phase 2: Synchronous atomic commit — no awaits past this point, so nothing can interleave or half-apply.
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
        clearFileGen(f.key);
        f.job?.cancel();
        f.transform.origJob?.cancel();
        revokeAttachedBlob(f, opts.revokeUrl);
        const item: Attached = {
          key: f.key,
          file: f.file,
          url: null,
          ...(f.stripExif !== undefined ? { stripExif: f.stripExif } : {}),
          refused: opts.unsupported,
        };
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
        clearFileGen(f.key);
        f.job.cancel();
        revokeAttachedBlob(f, opts.revokeUrl);
        const item: Attached = {
          key: f.key,
          file: f.file,
          url: null,
          ...(f.stripExif !== undefined ? { stripExif: f.stripExif } : {}),
          refused,
        };
        next.push(item);
        newlyRefused.push(item);
        changed = true;
      } else {
        accepted++;
        next.push(f);
      }
    } else {
      const isReadable = readableByKey.get(f.key) ?? true;
      const refused = opts.unsupported ?? refusalOf({ size: f.file.size, readable: isReadable }, splits ? 0 : accepted, net);
      if (!refused) {
        accepted++;
        const localUrl = opts.makeUrl(f.file);
        const stripExif = opts.resolveStripExif ? opts.resolveStripExif(f) : f.stripExif;
        next.push({
          key: f.key,
          file: f.file,
          url: localUrl,
          localUrl,
          ...(stripExif !== undefined ? { stripExif } : {}),
          job: opts.startUpload(f.file, stripExif),
        });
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

interface DraftReplyEntry {
  id: string;
  touchedAt: number;
}

/** Bumps whenever any place's draft reply anchor changes. */
export const draftRepliesRev = signal(0);
const draftReplies = new Map<string, DraftReplyEntry>();
const draftReplySnapshots = new Map<string, P.MessageView>();

function isReplyEntryExpired(entry: DraftReplyEntry, at: number): boolean {
  return at - entry.touchedAt > runtime.replyTtlMs;
}

function gcReplySnapshot(msgId: string) {
  for (const entry of draftReplies.values()) if (entry.id === msgId) return;
  draftReplySnapshots.delete(msgId);
}

function pruneDraftRepliesLocked(at: number, keepPlace?: string): boolean {
  let evicted = false;
  for (const [place, entry] of [...draftReplies]) {
    if (place === keepPlace) continue;
    if (isReplyEntryExpired(entry, at)) {
      draftReplies.delete(place);
      gcReplySnapshot(entry.id);
      evicted = true;
    }
  }
  while (draftReplies.size > runtime.maxReplies) {
    let victim: [string, DraftReplyEntry] | undefined;
    for (const pair of draftReplies) {
      if (pair[0] !== keepPlace) {
        victim = pair;
        break;
      }
    }
    if (!victim) break;
    draftReplies.delete(victim[0]);
    gcReplySnapshot(victim[1].id);
    evicted = true;
  }
  return evicted;
}

export function getDraftReplyId(place: string): string | null {
  const entry = draftReplies.get(place);
  if (!entry || isReplyEntryExpired(entry, runtime.now())) return null;
  return entry.id;
}

/** Returns the persisted draft reply snapshot for `place` (pure read, does not subscribe to `timelineRev`). */
export function getDraftReply(place: string): P.MessageView | null {
  const id = getDraftReplyId(place);
  return id ? (draftReplySnapshots.get(id) ?? null) : null;
}

export function setDraftReply(place: string, m: P.MessageView | null) {
  const at = runtime.now();
  const prev = draftReplies.get(place);
  if (m) {
    if (prev?.id === m.id && draftReplySnapshots.get(m.id) === m && !isReplyEntryExpired(prev, at)) {
      draftReplies.delete(place);
      draftReplies.set(place, { id: m.id, touchedAt: at });
      return;
    }
    draftReplies.delete(place);
    draftReplies.set(place, { id: m.id, touchedAt: at });
    draftReplySnapshots.set(m.id, m);
    if (prev && prev.id !== m.id) gcReplySnapshot(prev.id);
    pruneDraftRepliesLocked(at, place);
  } else {
    if (!prev) return;
    draftReplies.delete(place);
    gcReplySnapshot(prev.id);
    pruneDraftRepliesLocked(at);
  }
  draftRepliesRev.value++;
}

/** Marks `place`'s draft reply as recently active without triggering a redraw unless it expired. */
export function touchDraftReply(place: string) {
  const entry = draftReplies.get(place);
  if (!entry) return;
  const at = runtime.now();
  if (isReplyEntryExpired(entry, at)) {
    draftReplies.delete(place);
    gcReplySnapshot(entry.id);
    draftRepliesRev.value++;
    return;
  }
  draftReplies.delete(place);
  draftReplies.set(place, { id: entry.id, touchedAt: at });
}

export function resolveDraftReply(place: string, lookup: (id: string) => P.MessageView | undefined): P.MessageView | null {
  const id = getDraftReplyId(place);
  if (!id) return null;
  return lookup(id) ?? draftReplySnapshots.get(id) ?? null;
}

export function draftReplyCount(): number {
  return draftReplies.size;
}

export function draftReplySnapshotCount(): number {
  return draftReplySnapshots.size;
}

/** Prunes TTL-expired draft files and draft replies, disposing any evicted attachments. */
export function pruneExpiredDrafts(at = runtime.now()): { filesEvicted: boolean; repliesEvicted: boolean } {
  const filesEvicted = pruneDraftFilesLocked(at);
  const repliesEvicted = pruneDraftRepliesLocked(at);
  if (filesEvicted) draftFilesRev.value++;
  if (repliesEvicted) draftRepliesRev.value++;
  return { filesEvicted, repliesEvicted };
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

/**
 * Whether live `route` currently displays a composer for `convId` (directly, as a route of an open person chat,
 * or as a thread inside an open channel stream), so dirty-edit Undo can restore in place instead of navigating away.
 */
export function routeShowsConversation(
  r: Route,
  convId: string,
  lookup: {
    convById?: (id: string) => P.ConversationView | undefined;
    directsOfPerson?: (personId: string) => readonly P.ConversationView[];
    personOfConv?: (conv: P.ConversationView) => string | undefined;
    isStream?: (conv: P.ConversationView) => boolean;
  } = {},
): boolean {
  if (r.view === 'inbox' || r.view === 'space' || r.view === 'search' || (r.view === 'folder' && r.conv)) {
    const openId = r.conv;
    if (!openId) return false;
    if (openId === convId) return true;
    const target = lookup.convById?.(convId);
    const open = lookup.convById?.(openId);
    if (open && target?.parentId === open.id && lookup.isStream?.(open)) return true;
    if (open && target && lookup.personOfConv) {
      const p1 = lookup.personOfConv(open);
      if (p1 && p1 === lookup.personOfConv(target)) return true;
    }
    return false;
  }
  const person = personChatOnRoute(r);
  if (person) {
    const directs = lookup.directsOfPerson?.(person) ?? [];
    return directs.some((d) => d.id === convId);
  }
  return false;
}

/** Disposes and clears all draft attachments, replies, and generation tokens (for tests). */
export function clearAllDrafts() {
  for (const [place, entry] of [...draftFiles]) evictFilePlace(place, entry);
  draftFiles.clear();
  draftBatch.clear();
  placeRevs.clear();
  fileGens.clear();
  draftReplies.clear();
  draftReplySnapshots.clear();
  draftFilesRev.value++;
  draftRepliesRev.value++;
}
