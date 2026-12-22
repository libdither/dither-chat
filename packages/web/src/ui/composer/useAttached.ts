import { ATTACHMENT_LIMITS, formatLimitMb, MAX_RAW_UPLOAD, splitsFiles } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { useEffect, useRef } from 'preact/hooks';
import { isMedia } from '../../camera.ts';
import {
  allDraftFiles,
  bumpFileGen,
  clearFileGen,
  commitDraftFiles,
  configureDraftRuntime,
  disposeAttached,
  draftFilesRev,
  findDraftFile,
  getDraftBatch,
  getDraftFiles,
  getDraftPlaceRev,
  pruneExpiredDrafts,
  refusedNotice,
  revalidateDraftFiles,
  revokeAttachedBlob,
  setDraftBatch,
  setDraftFiles,
  touchDraftFiles,
  type Attached,
  updateDraftFile,
} from '../../composerDrafts.ts';
import { bytes } from '../../format.ts';
import { netName } from '../../model.ts';
import { connected, pref, startUpload, toast } from '../../state.ts';
import {
  cancelUploadTransform,
  ensureTransformTools,
  pollUploadTransform,
  targetBytesForBunch,
  transformJobs,
  transformKindOf,
} from '../../transforms.ts';
import { canShrinkSize, isJpegFile, packerFor, readable, refusalOf } from '../../upload.ts';
import { applyDone, createTransforms, type TransformActions } from './transforms.ts';

/**
 * Files attached in the composer (docs/uploads.md). Each starts uploading as it is attached and shows how far it got,
 * with a cancel; one that failed can be tried again. Oversized transformable files (≤50 MiB media and zippable
 * documents/text/data) auto-fit to max quality under the network's limit on the hub so you can press Send right away
 * ("Send when ready"). Huge files (>50 MiB) probe locally first and ask before uploading raw bytes.
 *
 * Progressive controls stay out of the way by default:
 *   1. Auto-fit to max (0 clicks) + lossless .zip fallback for compressible non-media files
 *   2. Opt-in "Bunches & quality" panel (inline on desktop, bottom Sheet on phone) to split images across messages
 *      on networks with per-message payload caps (Discord) or choose Medium/Small
 *   3. Click any photo -> regular Peek / SendScreen viewer -> opt-in "Compare / Tune" loupe & continuous budget slider
 */
configureDraftRuntime({ cancelTransform: (jobId) => void cancelUploadTransform(jobId) });

let keys = 0;

/**
 * The composer's files for one place: kept across navigation and route switches in composerDrafts.ts, cancelled only
 * when removed, discarded, or evicted by LRU/TTL, and handed to the send when sent.
 */
export function useAttached(
  network: P.Network | undefined,
  convId: string,
  limit?: P.ResolvedAttachmentLimit | null,
  target?: { conversationId?: string; accountId?: string },
  unsupported?: string | null,
) {
  draftFilesRev.value;
  const files = getDraftFiles(convId);
  const { bunches, batchScale } = getDraftBatch(convId);
  const bunchesRef = useRef(bunches);
  bunchesRef.current = bunches;
  const scaleRef = useRef(batchScale);
  scaleRef.current = batchScale;

  useEffect(() => {
    pruneExpiredDrafts();
    touchDraftFiles(convId);
  }, [convId]);

  const limBytes = limit?.bytes ?? (network ? ATTACHMENT_LIMITS[network].bytes : 0);
  const limFiles = limit?.files ?? (network ? ATTACHMENT_LIMITS[network].files : 0);
  const netRef = useRef({ bytes: limBytes, files: limFiles });
  netRef.current = { bytes: limBytes, files: limFiles };
  const targetRef = useRef(target);
  targetRef.current = target;

  const { prepareBatch, controls } = createTransforms(convId, network, netRef, targetRef, bunchesRef, scaleRef);

  const startFileUpload = (file: File, strip?: boolean) =>
    isJpegFile(file) ? startUpload(file, { packer: packerFor(!!strip) }) : startUpload(file);

  const setStripExif = (key: number, next: boolean) => {
    const f = findDraftFile(key);
    if (!f || !isJpegFile(f.file) || f.refused || f.transform || f.stripExif === next) return;
    f.job?.cancel();
    const job = startFileUpload(f.file, next);
    updateDraftFile(key, (item) => ({ ...item, stripExif: next, job }));
  };

  /** Returns what was added, refused ones too (the panel numbers and takes back its picks by key). */
  const add = async (list: File[]): Promise<Attached[]> => {
    if (!network || !list.length) return [];
    const place = convId;
    const net = { name: netName(network), ...netRef.current };
    const checked = await Promise.all(list.map(async (file) => ({ file, readable: file.size === 0 || (await readable(file)) })));
    const anyOver = checked.some(({ file }) => canShrinkSize(file.size, net.bytes));
    const tools = anyOver ? await ensureTransformTools() : null;
    const splits = splitsFiles(network);
    const cur = getDraftFiles(place);
    const curBatch = getDraftBatch(place);
    const existingCount = cur.filter((f) => !f.refused).length;
    const totalAfter = existingCount + checked.length;
    // Keep bunches valid for the new file count (default to min messages needed).
    const minMsgs = splits && net.files > 0 ? Math.max(1, Math.ceil(totalAfter / net.files)) : 1;
    const effBunches = Math.max(minMsgs, Math.min(totalAfter, curBatch.bunches));
    if (effBunches !== curBatch.bunches) {
      if (place === convId) bunchesRef.current = effBunches;
      setDraftBatch(place, effBunches, curBatch.batchScale);
    }

    let n = existingCount;
    const batch = prepareBatch(net.bytes);
    const added = checked.map(({ file, readable: ok }): Attached => {
      const key = keys++;
      const localUrl = isMedia(file) ? URL.createObjectURL(file) : null;
      if (ok && file.size > 0 && canShrinkSize(file.size, net.bytes) && (splits || n < net.files)) {
        const kind = transformKindOf(file, tools);
        if (kind) {
          n++;
          const targetBytes = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, totalAfter, effBunches, curBatch.batchScale);
          return batch.prepare(key, file, localUrl, kind, targetBytes);
        }
        if (localUrl) URL.revokeObjectURL(localUrl);
        const toolMissing = transformKindOf(file, null) !== null && tools !== null;
        const why = toolMissing
          ? `Over ${net.name}’s ${formatLimitMb(net.bytes)} limit (hub shrinking unavailable)`
          : refusalOf({ size: file.size, readable: ok }, splits ? 0 : n, net) ?? `Over ${net.name}’s ${formatLimitMb(net.bytes)} limit`;
        return { key, file, url: null, refused: why };
      }
      const refused = refusalOf({ size: file.size, readable: ok }, splits ? 0 : n, net);
      if (refused) {
        if (localUrl) URL.revokeObjectURL(localUrl);
        const overRaw = file.size > MAX_RAW_UPLOAD ? `Over the ${formatLimitMb(MAX_RAW_UPLOAD)} shrink limit (this is ${bytes(file.size)})` : refused;
        return { key, file, url: null, refused: overRaw };
      }
      n++;
      const stripExif = isJpegFile(file) ? pref('stripExif') : undefined;
      return { key, file, url: localUrl, localUrl, stripExif, job: startFileUpload(file, stripExif) };
    });
    setDraftFiles(place, [...cur, ...added]);
    batch.start();
    return added;
  };

  // Subscribe to live transform job socket updates for any running transform items across drafts.
  const jobsMap = transformJobs.value;
  useEffect(() => {
    for (const f of allDraftFiles()) {
      const tx = f.transform;
      if (!tx || tx.phase !== 'running' || !tx.jobId) continue;
      const live = jobsMap.get(tx.jobId);
      if (!live) continue;
      if (live.state === 'done' && live.result) {
        updateDraftFile(f.key, (item) => applyDone(item, live.result!, item.transform?.optionId ?? live.optionId, live.jobId));
      } else if (live.state === 'failed') {
        updateDraftFile(f.key, (item) =>
          item.transform ? { ...item, transform: { ...item.transform, phase: 'error', error: live.error || 'Shrink failed' } } : item,
        );
      } else if (live.state === 'cancelled') {
        updateDraftFile(f.key, (item) =>
          item.transform
            ? { ...item, transform: { ...item.transform, phase: item.transform.options?.options.length ? 'options' : 'confirm', autoStart: false, jobId: undefined } }
            : item,
        );
      }
    }
  }, [convId, jobsMap]);

  // Recover from hub restart / reconnect while uploads or transforms are active across drafts.
  const online = connected.value;
  useEffect(() => {
    if (!online) return;
    for (const f of allDraftFiles()) {
      if (f.job?.progress.value.offline) f.job.retry();
      if (f.transform?.origJob?.progress.value.offline) f.transform.origJob.retry();
      const tx = f.transform;
      if (tx?.phase === 'running' && tx.jobId) {
        const jobId = tx.jobId;
        const key = f.key;
        void pollUploadTransform(jobId).then(
          (job) => {
            if (!job) {
              updateDraftFile(key, (item) =>
                item.transform?.jobId === jobId && item.transform.phase === 'running'
                  ? { ...item, transform: { ...item.transform, phase: 'error', jobId: undefined, error: 'Hub restarted — try again' } }
                  : item,
              );
            }
          },
          () => {},
        );
      }
    }
  }, [online]);

  // Re-check attached files when switching places/routes or when the sending account or space upload limit changes.
  useEffect(() => {
    if (!network || !getDraftFiles(convId).length) return;
    let cancelled = false;
    const net = { name: netName(network), bytes: limBytes, files: limFiles };
    const splits = splitsFiles(network);
    void (async () => {
      for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
        const current = getDraftFiles(convId);
        if (!current.length) return;
        const startRev = getDraftPlaceRev(convId);
        const anyOver = !unsupported && current.some((f) => canShrinkSize(f.file.size, net.bytes));
        const tools = anyOver ? await ensureTransformTools() : null;
        if (cancelled) return;
        if (getDraftPlaceRev(convId) !== startRev) continue;
        const batch = prepareBatch(net.bytes);
        const count = current.filter((x) => !x.refused).length;
        const res = await revalidateDraftFiles(current, {
          network,
          netName: net.name,
          bytes: limBytes,
          files: limFiles,
          unsupported,
          readable,
          resolveStripExif: (f) => (isJpegFile(f.file) ? (f.stripExif ?? pref('stripExif')) : undefined),
          startUpload: (file, strip) => startFileUpload(file, strip),
          makeUrl: (file) => (isMedia(file) ? URL.createObjectURL(file) : null),
          revokeUrl: (url) => {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          },
          isCancelled: () => cancelled || getDraftPlaceRev(convId) !== startRev,
          onTransform: (f, accepted) => {
            const tx = f.transform!;
            const hardRefused = unsupported ?? (!splits && accepted >= limFiles ? refusalOf({ size: f.file.size, readable: true }, accepted, net) : null);
            if (hardRefused) {
              clearFileGen(f.key);
              if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
              f.job?.cancel();
              tx.origJob?.cancel();
              revokeAttachedBlob(f);
              return {
                item: {
                  key: f.key,
                  file: f.file,
                  url: null,
                  ...(f.stripExif !== undefined ? { stripExif: f.stripExif } : {}),
                  refused: hardRefused,
                },
                changed: true,
                accepted: false,
                newlyRefused: true,
              };
            }
            if (f.file.size <= net.bytes && tx.customBudget == null && scaleRef.current >= 1) {
              bumpFileGen(f.key);
              if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
              if (f.job?.derived) f.job.cancel();
              const stripExif = isJpegFile(f.file) ? (f.stripExif ?? pref('stripExif')) : undefined;
              const job = tx.origJob ?? startFileUpload(f.file, stripExif);
              return {
                item: {
                  key: f.key,
                  file: f.file,
                  url: f.localUrl ?? null,
                  localUrl: f.localUrl,
                  ...(stripExif !== undefined ? { stripExif } : {}),
                  job,
                },
                changed: true,
                accepted: true,
              };
            }
            const newTarget =
              tx.customBudget != null
                ? Math.min(net.bytes, tx.customBudget)
                : tx.kind === 'zip'
                  ? net.bytes
                  : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
            if (tx.limitBytes !== net.bytes || Math.abs(tx.targetBytes - newTarget) >= 64 * 1024) {
              if (tx.phase === 'ready' && tx.result && tx.result.size <= newTarget) {
                return {
                  item: { ...f, transform: { ...tx, limitBytes: net.bytes, targetBytes: newTarget, result: { ...tx.result, fitsLimit: true } } },
                  changed: true,
                  accepted: true,
                };
              }
              bumpFileGen(f.key);
              if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
              if (f.job?.derived) f.job.cancel();
              if (tx.origJob) {
                batch.uploads.push({ key: f.key, origJob: tx.origJob, targetBytes: newTarget });
                return {
                  item: {
                    ...f,
                    url: f.localUrl ?? null,
                    job: undefined,
                    transform: { ...tx, limitBytes: net.bytes, targetBytes: newTarget, phase: 'inspecting', options: undefined, result: undefined, jobId: undefined, error: undefined, autoStart: true },
                  },
                  changed: true,
                  accepted: true,
                };
              }
              batch.probes.push({ key: f.key, file: f.file, kind: tx.kind, targetBytes: newTarget });
              return {
                item: {
                  ...f,
                  url: f.localUrl ?? null,
                  job: undefined,
                  transform: { ...tx, limitBytes: net.bytes, targetBytes: newTarget, phase: 'probe', options: undefined, result: undefined, jobId: undefined, error: undefined },
                },
                changed: true,
                accepted: true,
              };
            }
            return { item: f, changed: false, accepted: true };
          },
          tryTransformJob: (f, accepted) => {
            const kind = canShrinkSize(f.file.size, net.bytes) ? transformKindOf(f.file, tools) : null;
            if (!kind || (!splits && accepted >= net.files)) return null;
            const newTarget = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
            batch.uploads.push({ key: f.key, origJob: f.job!, targetBytes: newTarget });
            return {
              key: f.key,
              file: f.file,
              url: f.localUrl ?? f.url,
              localUrl: f.localUrl ?? f.url,
              ...(f.stripExif !== undefined ? { stripExif: f.stripExif } : {}),
              transform: { targetBytes: newTarget, limitBytes: net.bytes, kind, phase: 'inspecting', origJob: f.job, autoStart: true },
            };
          },
          tryTransformRefused: (f, accepted) => {
            const kind = canShrinkSize(f.file.size, net.bytes) ? transformKindOf(f.file, tools) : null;
            if (!kind || (!splits && accepted >= net.files)) return null;
            const localUrl = isMedia(f.file) ? URL.createObjectURL(f.file) : null;
            const newTarget = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
            return batch.prepare(f.key, f.file, localUrl, kind, newTarget, f.stripExif);
          },
        });
        if (cancelled) return;
        if (!res) {
          if (getDraftPlaceRev(convId) !== startRev) continue;
          return;
        }
        if (!res.changed) return;
        if (!commitDraftFiles(convId, startRev, res.next)) continue;
        const notice = refusedNotice(res.newlyRefused, net.name);
        if (notice) toast({ kind: 'info', ...notice });
        batch.start();
        return;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [convId, network, limBytes, limFiles, unsupported]);

  const remove = (key: number) => {
    const cur = getDraftFiles(convId);
    const f = cur.find((x) => x.key === key);
    if (f) disposeAttached(f, false);
    const next = cur.filter((x) => x.key !== key);
    setDraftFiles(convId, next);
    const remaining = next.filter((x) => !x.refused).length;
    const clamped = Math.max(1, Math.min(bunchesRef.current, remaining || 1));
    if (clamped !== bunchesRef.current) {
      bunchesRef.current = clamped;
      setDraftBatch(convId, clamped, scaleRef.current);
    }
  };

  /** `sent`: they went with a send, which has their uploads now. Otherwise the uploads are cancelled. */
  const clear = (sent: boolean) => {
    for (const f of getDraftFiles(convId)) disposeAttached(f, sent);
    setDraftFiles(convId, []);
    bunchesRef.current = 1;
    scaleRef.current = 1;
  };

  const sendable = files.filter((f) => f.job && (!f.transform || f.transform.result?.fitsLimit));
  const failed = sendable.some((f) => f.job!.status.value === 'failed' && !f.job!.progress.peek().offline);
  const blocker = sendBlockerOf(files, network, limBytes, failed);
  const preparing = !blocker && files.some((f) => f.transform && (f.transform.phase === 'probe' || f.transform.phase === 'uploading' || f.transform.phase === 'inspecting' || f.transform.phase === 'running'));
  const nonRefusedCount = files.filter((f) => !f.refused).length;
  const filesPerMessage = network && splitsFiles(network) && bunches > 1 && nonRefusedCount > 1 ? Math.ceil(nonRefusedCount / bunches) : undefined;
  const actions: TransformActions = {
    ...controls,
    bunches,
    batchScale,
    limitBytes: limBytes,
  };
  return { files, add, remove, clear, setStripExif, sendable, failed, blocker, preparing, filesPerMessage, actions };
}

/**
 * Why Send is blocked (requiring user action), or null when either ready to send immediately or
 * auto-converting smoothly ("Send when ready").
 */
function sendBlockerOf(files: Attached[], network: P.Network | undefined, limBytes: number, failed: boolean): string | null {
  if (failed) return 'A file did not upload: try it again or remove it';
  const uploadFailed = files.find((f) => f.transform?.phase === 'uploading' && f.transform.origJob?.progress.value.status === 'failed' && !f.transform.origJob.progress.peek().offline);
  if (uploadFailed) return 'A file did not upload: try it again or remove it';
  const confirm = files.filter((f) => f.transform?.phase === 'confirm');
  if (confirm.length) {
    return confirm.length === 1 ? `${confirm[0].file.name} (${bytes(confirm[0].file.size)}) awaits confirmation before uploading` : `${confirm.length} large files await confirmation before uploading`;
  }
  const waiting = files.filter((f) => f.transform?.phase === 'options');
  if (waiting.length) {
    const label = network ? `${netName(network)}’s ${formatLimitMb(limBytes)}` : formatLimitMb(limBytes);
    return waiting.length === 1 ? `1 file is over ${label} limit — shrink or remove it` : `${waiting.length} files are over ${label} limit — shrink or remove them`;
  }
  const stuck = files.filter((f) => f.transform && (f.transform.phase === 'unfit' || f.transform.phase === 'error' || (f.transform.phase === 'ready' && !f.transform.result?.fitsLimit)));
  if (stuck.length) {
    return stuck.length === 1 ? (stuck[0].transform!.error ?? 'File cannot fit — pick a smaller size or remove it') : `${stuck.length} files won’t fit — pick a smaller size or remove them`;
  }
  return null;
}
