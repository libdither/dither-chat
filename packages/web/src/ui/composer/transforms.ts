import { formatLimitMb } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { bumpFileGen, findDraftFile, getDraftFiles, isFileGen, setDraftBatch, type Attached, updateDraftFile } from '../../composerDrafts.ts';
import { bytes } from '../../format.ts';
import { startUpload } from '../../state.ts';
import {
  cancelUploadTransform,
  estimateLocalFit,
  fetchUploadOptions,
  isPreviewableMime,
  PRE_PROBE_BYTES,
  probeLocalMedia,
  startUploadTransform,
  targetBytesForBunch,
  transformKindOf,
  type TransformKind,
  uploadFileUrl,
} from '../../transforms.ts';
import { UploadJob } from '../../upload.ts';

export interface TransformActions {
  uploadAndShrink(key: number): void;
  runTransform(key: number, optionId?: string): void;
  cancelTransform(key: number): void;
  revertTransform(key: number): void;
  retryTransform(key: number): void;
  setCustomBudget(key: number, targetBytes: number | null): void;
  setBunches(bunches: number): void;
  setBatchScale(scale: number): void;
  bunches: number;
  batchScale: number;
  limitBytes: number;
}

function updateTransform(key: number, patch: Partial<NonNullable<Attached['transform']>>) {
  updateDraftFile(key, (item) => item.transform ? { ...item, transform: { ...item.transform, ...patch } } : item);
}

/** All operations on a draft's original upload and its fitted or zipped copies. */
export function createTransforms(
  convId: string,
  network: P.Network | undefined,
  netRef: { current: { bytes: number } },
  targetRef: { current: { conversationId?: string; accountId?: string } | undefined },
  bunchesRef: { current: number },
  scaleRef: { current: number },
) {
  const targetParams = (targetBytes: number, tp = targetRef.current) => ({
    ...(tp?.conversationId ? { conversationId: tp.conversationId } : {}),
    ...(tp?.accountId ? { accountId: tp.accountId } : {}),
    targetBytes,
  });

  const runTransform = (key: number, optionId?: string, overrideTarget?: number, tp = targetRef.current) => {
    const f = findDraftFile(key);
    const tx = f?.transform;
    const origId = tx?.origJob?.id;
    if (!f || !tx || !origId) return;
    const chosenId = optionId ?? tx.options?.options.find((o) => o.recommended)?.id ?? tx.options?.options[0]?.id;
    if (!chosenId) return;
    const targetB = overrideTarget ?? tx.targetBytes;
    if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
    const g = bumpFileGen(key);
    updateDraftFile(key, (item) => {
      if (!item.transform) return item;
      return {
        ...item,
        job: undefined,
        transform: { ...item.transform, targetBytes: targetB, phase: 'running', optionId: chosenId, jobId: undefined, error: undefined, autoStart: false },
      };
    });
    void startUploadTransform(origId, chosenId, targetParams(targetB, tp)).then(
      (job) => {
        if (!isFileGen(key, g)) return;
        updateDraftFile(key, (item) => {
          if (!item.transform) return item;
          if (job.state === 'done' && job.result) return applyDone(item, job.result, chosenId, job.jobId);
          if (job.state === 'failed') {
            return { ...item, transform: { ...item.transform, phase: 'error', jobId: job.jobId, error: job.error || 'Shrink failed' } };
          }
          if (job.state === 'cancelled') {
            return { ...item, transform: { ...item.transform, phase: 'options', jobId: undefined } };
          }
          return { ...item, transform: { ...item.transform, phase: 'running', jobId: job.jobId, optionId: chosenId } };
        });
      },
      (e: any) => {
        if (!isFileGen(key, g)) return;
        updateTransform(key, { phase: 'error', error: String(e?.message ?? e) });
      },
    );
  };

  const inspectUploaded = (key: number, origJob: UploadJob, targetBytes: number) => {
    const g = bumpFileGen(key);
    const tp = targetRef.current;
    updateTransform(key, { targetBytes, phase: 'inspecting', error: undefined, autoStart: true });
    void origJob.settle().then(
      async (uploaded) => {
        if (!isFileGen(key, g)) return;
        try {
          const view = await fetchUploadOptions(uploaded.id, targetParams(targetBytes, tp));
          if (!isFileGen(key, g)) return;
          if (view.fits) {
            updateDraftFile(key, (item) => ({
              ...item,
              url: item.localUrl ?? item.url,
              job: origJob,
              transform: undefined,
            }));
            return;
          }
          if (!view.canFit || !view.options.length) {
            updateTransform(key, { phase: 'unfit', options: view, error: view.reason ?? `Cannot fit in ${formatLimitMb(targetBytes)}` });
            return;
          }
          const rec = view.options.find((o) => o.recommended) ?? view.options[0];
          updateTransform(key, { phase: 'options', options: view, optionId: rec.id, error: undefined });
          runTransform(key, rec.id, targetBytes, tp);
        } catch (e: any) {
          if (!isFileGen(key, g)) return;
          updateTransform(key, { phase: 'error', error: String(e?.message ?? e) });
        }
      },
      (e: any) => {
        if (!isFileGen(key, g)) return;
        if (e?.name === 'AbortError') return;
        updateTransform(key, { phase: 'uploading', error: String(e?.message ?? e) });
      },
    );
  };

  const beginRawUpload = (key: number, file: File, targetBytes: number) => {
    const origJob = startUpload(file, { packer: null });
    updateTransform(key, { targetBytes, phase: 'uploading', origJob, error: undefined, autoStart: true });
    inspectUploaded(key, origJob, targetBytes);
  };

  const runLocalProbe = (key: number, file: File, kind: TransformKind, targetBytes: number) => {
    const g = bumpFileGen(key);
    const probeP = kind === 'video' || kind === 'audio' ? probeLocalMedia(file, kind) : Promise.resolve({});
    void probeP.then((meta) => {
      if (!isFileGen(key, g)) return;
      const est = estimateLocalFit(kind, file.size, targetBytes, meta);
      updateDraftFile(key, (item) => {
        if (!item.transform) return item;
        if (!est.canFit) {
          return { ...item, transform: { ...item.transform, phase: 'unfit', localSummary: est.summary, error: est.reason ?? est.summary } };
        }
        return { ...item, transform: { ...item.transform, phase: 'confirm', localSummary: est.summary, error: undefined } };
      });
    });
  };

  // A retry uses the selected preset if there is one. A first fit uses the recommended preset.
  const fit = (key: number, retry: boolean) => {
    const f = findDraftFile(key);
    const tx = f?.transform;
    if (!f || !tx) return;
    if (!tx.origJob) return beginRawUpload(key, f.file, tx.targetBytes);
    if (tx.origJob.progress.value.status === 'failed') tx.origJob.retry();
    else if (tx.options?.options.length && (!retry || tx.optionId)) return runTransform(key, retry ? tx.optionId : undefined);
    inspectUploaded(key, tx.origJob, tx.targetBytes);
  };
  const uploadAndShrink = (key: number) => fit(key, false);
  const retryTransform = (key: number) => fit(key, true);

  const cancelTransform = (key: number) => {
    const f = findDraftFile(key);
    if (!f?.transform) return;
    bumpFileGen(key);
    if (f.transform.jobId) void cancelUploadTransform(f.transform.jobId);
    updateDraftFile(key, (item) => {
      if (!item.transform) return item;
      const hasOpts = !!item.transform.options?.options.length;
      return {
        ...item,
        transform: { ...item.transform, phase: hasOpts ? 'options' : 'confirm', autoStart: false, jobId: undefined, error: undefined },
      };
    });
  };

  const revertTransform = (key: number) => {
    const f = findDraftFile(key);
    if (!f?.transform) return;
    bumpFileGen(key);
    if (f.job?.derived) f.job.cancel();
    updateDraftFile(key, (item) => {
      if (!item.transform) return item;
      return {
        ...item,
        url: item.localUrl ?? null,
        job: undefined,
        transform: {
          ...item.transform,
          phase: item.transform.options?.options.length ? 'options' : 'confirm',
          autoStart: false,
          customBudget: null,
          result: undefined,
          jobId: undefined,
          error: undefined,
        },
      };
    });
  };

  const computeAutoTarget = (kind: TransformKind, count: number, b: number, scale: number) => {
    const lim = netRef.current.bytes;
    if (kind === 'zip') return lim;
    return targetBytesForBunch(network, lim, count, b, scale);
  };

  /** Applies a custom per-file byte budget chosen in Peek/SendScreen loupe (or null to return to auto-fit). */
  const setCustomBudget = (key: number, customBytes: number | null) => {
    const list = getDraftFiles(convId);
    const f = list.find((x) => x.key === key) ?? findDraftFile(key);
    if (!f) return;
    const lim = netRef.current.bytes;
    const nonRefusedCount = list.filter((x) => !x.refused).length;
    const kind = f.transform?.kind ?? transformKindOf(f.file, null) ?? 'image';
    const nextTarget = customBytes !== null ? Math.max(150 * 1024, Math.min(lim, Math.round(customBytes))) : computeAutoTarget(kind, nonRefusedCount, bunchesRef.current, scaleRef.current);

    if (!f.transform) {
      // File originally fit under limit, user opted to shrink it lighter from Peek!
      if (customBytes === null || nextTarget >= f.file.size) return;
      const origJob = f.job ?? startUpload(f.file, { packer: null });
      updateDraftFile(key, (item) => ({
        ...item,
        job: undefined,
        transform: { targetBytes: nextTarget, limitBytes: lim, kind, phase: 'inspecting', customBudget: nextTarget, origJob, autoStart: true },
      }));
      inspectUploaded(key, origJob, nextTarget);
      return;
    }

    if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
    if (f.job?.derived) f.job.cancel();
    updateDraftFile(key, (item) =>
      item.transform
        ? { ...item, job: undefined, transform: { ...item.transform, customBudget: customBytes !== null ? nextTarget : null, targetBytes: nextTarget, result: undefined, error: undefined } }
        : item,
    );
    if (f.transform.origJob) {
      inspectUploaded(key, f.transform.origJob, nextTarget);
    } else if (f.file.size <= PRE_PROBE_BYTES) {
      beginRawUpload(key, f.file, nextTarget);
    } else {
      runLocalProbe(key, f.file, f.transform.kind, nextTarget);
    }
  };

  /** Re-applies bunch count or batch scale across all non-custom oversized images. */
  const applyBatchBudget = (nextBunches: number, nextScale: number) => {
    bunchesRef.current = nextBunches;
    scaleRef.current = nextScale;
    setDraftBatch(convId, nextBunches, nextScale);
    const lim = netRef.current.bytes;
    const list = getDraftFiles(convId);
    const count = list.filter((x) => !x.refused).length;
    const imgTarget = targetBytesForBunch(network, lim, count, nextBunches, nextScale);
    for (const f of list) {
      if (f.refused) continue;
      if (f.transform) {
        if (f.transform.kind === 'zip' || f.transform.customBudget != null) continue;
        if (Math.abs(f.transform.targetBytes - imgTarget) < 64 * 1024) continue;
        if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
        if (f.job?.derived) f.job.cancel();
        if (f.transform.origJob) {
          inspectUploaded(f.key, f.transform.origJob, imgTarget);
        } else {
          runLocalProbe(f.key, f.file, f.transform.kind, imgTarget);
        }
      } else if (f.job && nextScale < 1 && f.file.size > imgTarget && transformKindOf(f.file, null) === 'image') {
        // User opted into Medium/Small batch scale for an image that previously fit under max!
        const origJob = f.job;
        updateDraftFile(f.key, (item) => ({
          ...item,
          job: undefined,
          transform: { targetBytes: imgTarget, limitBytes: lim, kind: 'image', phase: 'inspecting', origJob, autoStart: true },
        }));
        inspectUploaded(f.key, origJob, imgTarget);
      }
    }
  };

  const setBunches = (b: number) => applyBatchBudget(Math.max(1, b), scaleRef.current);
  const setBatchScale = (s: number) => applyBatchBudget(bunchesRef.current, s);

  // Wait for the new draft to commit before probing or inspecting any of its files.
  const prepareBatch = (limitBytes: number) => {
    const probes: { key: number; file: File; kind: TransformKind; targetBytes: number }[] = [];
    const uploads: { key: number; origJob: UploadJob; targetBytes: number }[] = [];
    const prepare = (key: number, file: File, localUrl: string | null, kind: TransformKind, targetBytes: number, stripExif?: boolean): Attached => {
      const item = { key, file, url: localUrl, localUrl, ...(stripExif !== undefined ? { stripExif } : {}) };
      if (file.size > PRE_PROBE_BYTES) {
        probes.push({ key, file, kind, targetBytes });
        return { ...item, transform: { targetBytes, limitBytes, kind, phase: 'probe' } };
      }
      const origJob = startUpload(file, { packer: null });
      uploads.push({ key, origJob, targetBytes });
      return { ...item, transform: { targetBytes, limitBytes, kind, phase: 'uploading', origJob, autoStart: true } };
    };
    const start = () => {
      for (const p of probes) runLocalProbe(p.key, p.file, p.kind, p.targetBytes);
      for (const u of uploads) inspectUploaded(u.key, u.origJob, u.targetBytes);
    };
    return { prepare, probes, uploads, start };
  };

  return {
    prepareBatch,
    controls: { uploadAndShrink, runTransform, cancelTransform, revertTransform, retryTransform, setCustomBudget, setBunches, setBatchScale },
  };
}

export function applyDone(f: Attached, result: P.UploadTransformResult, optionId: string, jobId: string): Attached {
  if (!f.transform) return f;
  if (f.job?.derived && f.job.id !== result.id) f.job.cancel();
  const readyJob = UploadJob.fromReady({ id: result.id, name: result.name, mime: result.mime, size: result.size, from: result.from }, f.file);
  const preview = isPreviewableMime(result.mime) ? uploadFileUrl(result.id) : (f.localUrl ?? null);
  const overMsg = f.transform.kind === 'zip'
    ? `Zip reached ${bytes(result.size)} (still over ${formatLimitMb(f.transform.limitBytes)})`
    : `Still ${bytes(result.size)} (over ${formatLimitMb(f.transform.targetBytes)})`;
  return {
    ...f,
    url: preview,
    job: result.fitsLimit ? readyJob : undefined,
    transform: {
      ...f.transform,
      phase: 'ready',
      jobId,
      optionId,
      result,
      error: result.fitsLimit ? undefined : overMsg,
    },
  };
}
