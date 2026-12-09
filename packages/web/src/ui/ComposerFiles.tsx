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
import type * as P from '@dither-chat/protocol';
import { ATTACHMENT_LIMITS, formatLimitMb, MAX_RAW_UPLOAD, splitsFiles } from '@dither-chat/protocol';
import { createPortal } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bytes } from '../format.ts';
import { netName } from '../model.ts';
import { phone } from '../phone.ts';
import { connected, filesOf, pref, startUpload, uploadsOf } from '../state.ts';
import { canShrinkSize, isJpegFile, packerFor, readable, refusalOf, UploadJob } from '../upload.ts';
import {
  bunchChoicesFor,
  cancelUploadTransform,
  ensureTransformTools,
  estimateLocalFit,
  fetchUploadOptions,
  hasMessagePayloadCap,
  isPreviewableMime,
  pollUploadTransform,
  PRE_PROBE_BYTES,
  probeLocalMedia,
  startUploadTransform,
  targetBytesForBunch,
  transformJobs,
  transformKindOf,
  uploadFileUrl,
  type TransformKind,
} from '../transforms.ts';
import { cutSettings, loadCutSettings } from '../cutsettings.ts';
import { sendLine } from '../sendline.ts';
import { release, urlOf } from '../sentcopies.ts';
import { isMedia } from '../camera.ts';
import { viewer } from '../viewer.ts';
import { Icon } from './icons.tsx';
import { Sheet } from './Sheet.tsx';
import { fileState, UploadSize, UploadTile } from './UploadTile.tsx';
import './uploads.css';

type PeekBox = typeof import('./Peek.tsx').Peek;
let peekBox: PeekBox | null = null;

export interface AttachedTransform {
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
  /** For JPEGs: whether EXIF metadata is stripped before upload (initialized from Settings → Sending, toggleable per image). */
  stripExif?: boolean;
}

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

let keys = 0;

const compactBytes = (n: number) => bytes(n);

/** Display filename: transformed output name when shrunk/zipped, else original name. */
export function displayNameOf(f: Attached): string {
  return f.transform?.result?.name || f.file.name || 'file';
}

/** Display MIME type: transformed output MIME when shrunk/zipped, else original file type. */
export function displayMimeOf(f: Attached): string {
  return f.transform?.result?.mime || f.file.type || 'application/octet-stream';
}

/** Whether the attachment's preview URL should render as a video element. */
export function isAttachedVideo(f: Attached): boolean {
  return displayMimeOf(f).startsWith('video/');
}

/** File object with the display name/mime for pending bubble copies when sending. */
export function sendFileOf(f: Attached): File {
  const res = f.transform?.result;
  if (!res) return f.file;
  if (res.name === f.file.name && res.mime === f.file.type) return f.file;
  return new File([f.file], res.name, { type: res.mime });
}

/** The composer's files for one conversation: cancelled when you leave it, handed to the send when you send. */
export function useAttached(
  network: P.Network | undefined,
  convId: string,
  limit?: P.ResolvedAttachmentLimit | null,
  target?: { conversationId?: string; accountId?: string },
) {
  const [files, setFiles] = useState<Attached[]>([]);
  const [bunches, setBunchesState] = useState<number>(1);
  const [batchScale, setBatchScaleState] = useState<number>(1);
  const cur = useRef(files);
  cur.current = files;
  const bunchesRef = useRef(bunches);
  bunchesRef.current = bunches;
  const scaleRef = useRef(batchScale);
  scaleRef.current = batchScale;

  const limBytes = limit?.bytes ?? (network ? ATTACHMENT_LIMITS[network].bytes : 0);
  const limFiles = limit?.files ?? (network ? ATTACHMENT_LIMITS[network].files : 0);
  const netRef = useRef({ bytes: limBytes, files: limFiles });
  netRef.current = { bytes: limBytes, files: limFiles };
  const targetRef = useRef(target);
  targetRef.current = target;
  // Track in-flight inspect/probe promises so stale results after remove or limit change are ignored.
  const genRef = useRef(new Map<number, number>());

  const bumpGen = (key: number) => {
    const g = (genRef.current.get(key) ?? 0) + 1;
    genRef.current.set(key, g);
    return g;
  };
  const isGen = (key: number, g: number) => genRef.current.get(key) === g;

  const updateItem = (key: number, fn: (f: Attached) => Attached) => {
    setFiles((list) => {
      const next = list.map((f) => (f.key === key ? fn(f) : f));
      cur.current = next;
      return next;
    });
  };

  const targetParams = (targetBytes: number) => ({
    ...(targetRef.current?.conversationId ? { conversationId: targetRef.current.conversationId } : {}),
    ...(targetRef.current?.accountId ? { accountId: targetRef.current.accountId } : {}),
    targetBytes,
  });

  const runTransform = (key: number, optionId?: string, overrideTarget?: number) => {
    const f = cur.current.find((x) => x.key === key);
    const tx = f?.transform;
    const origId = tx?.origJob?.id;
    if (!f || !tx || !origId) return;
    const chosenId = optionId ?? tx.options?.options.find((o) => o.recommended)?.id ?? tx.options?.options[0]?.id;
    if (!chosenId) return;
    const targetB = overrideTarget ?? tx.targetBytes;
    if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
    const g = bumpGen(key);
    updateItem(key, (item) => {
      if (!item.transform) return item;
      return {
        ...item,
        job: undefined,
        transform: { ...item.transform, targetBytes: targetB, phase: 'running', optionId: chosenId, jobId: undefined, error: undefined, autoStart: false },
      };
    });
    void startUploadTransform(origId, chosenId, targetParams(targetB)).then(
      (job) => {
        if (!isGen(key, g)) return;
        updateItem(key, (item) => {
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
        if (!isGen(key, g)) return;
        updateItem(key, (item) =>
          item.transform ? { ...item, transform: { ...item.transform, phase: 'error', error: String(e?.message ?? e) } } : item,
        );
      },
    );
  };

  const inspectUploaded = (key: number, origJob: UploadJob, targetBytes: number, autoStart = true) => {
    const g = bumpGen(key);
    updateItem(key, (item) =>
      item.transform ? { ...item, transform: { ...item.transform, targetBytes, phase: 'inspecting', error: undefined, autoStart } } : item,
    );
    void origJob.settle().then(
      async (uploaded) => {
        if (!isGen(key, g)) return;
        try {
          const view = await fetchUploadOptions(uploaded.id, targetParams(targetBytes));
          if (!isGen(key, g)) return;
          if (view.fits) {
            updateItem(key, (item) => ({
              ...item,
              url: item.localUrl ?? item.url,
              job: origJob,
              transform: undefined,
            }));
            return;
          }
          if (!view.canFit || !view.options.length) {
            updateItem(key, (item) =>
              item.transform
                ? { ...item, transform: { ...item.transform, phase: 'unfit', options: view, error: view.reason ?? `Cannot fit in ${formatLimitMb(targetBytes)}` } }
                : item,
            );
            return;
          }
          const rec = view.options.find((o) => o.recommended) ?? view.options[0];
          updateItem(key, (item) =>
            item.transform
              ? { ...item, transform: { ...item.transform, phase: 'options', options: view, optionId: rec.id, error: undefined } }
              : item,
          );
          if (autoStart) runTransform(key, rec.id, targetBytes);
        } catch (e: any) {
          if (!isGen(key, g)) return;
          updateItem(key, (item) =>
            item.transform ? { ...item, transform: { ...item.transform, phase: 'error', error: String(e?.message ?? e) } } : item,
          );
        }
      },
      (e: any) => {
        if (!isGen(key, g)) return;
        if (e?.name === 'AbortError') return;
        updateItem(key, (item) =>
          item.transform ? { ...item, transform: { ...item.transform, phase: 'uploading', error: String(e?.message ?? e) } } : item,
        );
      },
    );
  };

  const beginRawUpload = (key: number, file: File, targetBytes: number, autoStart: boolean) => {
    const origJob = startUpload(file, { packer: null });
    updateItem(key, (item) =>
      item.transform
        ? { ...item, transform: { ...item.transform, targetBytes, phase: 'uploading', origJob, error: undefined, autoStart } }
        : item,
    );
    inspectUploaded(key, origJob, targetBytes, autoStart);
  };

  const runLocalProbe = (key: number, file: File, kind: TransformKind, targetBytes: number) => {
    const g = bumpGen(key);
    const probeP = kind === 'video' || kind === 'audio' ? probeLocalMedia(file, kind) : Promise.resolve({});
    void probeP.then((meta) => {
      if (!isGen(key, g)) return;
      const est = estimateLocalFit(kind, file.size, targetBytes, meta);
      updateItem(key, (item) => {
        if (!item.transform) return item;
        if (!est.canFit) {
          return { ...item, transform: { ...item.transform, phase: 'unfit', localSummary: est.summary, error: est.reason ?? est.summary } };
        }
        return { ...item, transform: { ...item.transform, phase: 'confirm', localSummary: est.summary, error: undefined } };
      });
    });
  };

  const uploadAndShrink = (key: number) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f?.transform) return;
    if (f.transform.origJob) {
      if (f.transform.origJob.progress.value.status === 'failed') {
        f.transform.origJob.retry();
        inspectUploaded(key, f.transform.origJob, f.transform.targetBytes, true);
      } else if (f.transform.options?.options.length) {
        runTransform(key);
      } else {
        inspectUploaded(key, f.transform.origJob, f.transform.targetBytes, true);
      }
      return;
    }
    beginRawUpload(key, f.file, f.transform.targetBytes, true);
  };

  const cancelTransform = (key: number) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f?.transform) return;
    bumpGen(key);
    if (f.transform.jobId) void cancelUploadTransform(f.transform.jobId);
    updateItem(key, (item) => {
      if (!item.transform) return item;
      const hasOpts = !!item.transform.options?.options.length;
      return {
        ...item,
        transform: { ...item.transform, phase: hasOpts ? 'options' : 'confirm', autoStart: false, jobId: undefined, error: undefined },
      };
    });
  };

  const revertTransform = (key: number) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f?.transform) return;
    bumpGen(key);
    if (f.job?.derived) f.job.cancel();
    updateItem(key, (item) => {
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

  const retryTransform = (key: number) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f?.transform) return;
    const tx = f.transform;
    if (tx.origJob && tx.origJob.progress.value.status === 'failed') {
      tx.origJob.retry();
      inspectUploaded(key, tx.origJob, tx.targetBytes, true);
      return;
    }
    if (tx.origJob && tx.options?.options.length && tx.optionId) {
      runTransform(key, tx.optionId);
      return;
    }
    if (tx.origJob) {
      inspectUploaded(key, tx.origJob, tx.targetBytes, true);
      return;
    }
    beginRawUpload(key, f.file, tx.targetBytes, true);
  };

  const computeAutoTarget = (kind: TransformKind, count: number, b: number, scale: number) => {
    const lim = netRef.current.bytes;
    if (kind === 'zip') return lim;
    return targetBytesForBunch(network, lim, count, b, scale);
  };

  /** Applies a custom per-file byte budget chosen in Peek/SendScreen loupe (or null to return to auto-fit). */
  const setCustomBudget = (key: number, customBytes: number | null) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f) return;
    const lim = netRef.current.bytes;
    const nonRefusedCount = cur.current.filter((x) => !x.refused).length;
    const kind = f.transform?.kind ?? transformKindOf(f.file, null) ?? 'image';
    const nextTarget = customBytes !== null ? Math.max(150 * 1024, Math.min(lim, Math.round(customBytes))) : computeAutoTarget(kind, nonRefusedCount, bunchesRef.current, scaleRef.current);

    if (!f.transform) {
      // File originally fit under limit, user opted to shrink it lighter from Peek!
      if (customBytes === null || nextTarget >= f.file.size) return;
      const origJob = f.job ?? startUpload(f.file, { packer: null });
      updateItem(key, (item) => ({
        ...item,
        job: undefined,
        transform: { targetBytes: nextTarget, limitBytes: lim, kind, phase: 'inspecting', customBudget: nextTarget, origJob, autoStart: true },
      }));
      inspectUploaded(key, origJob, nextTarget, true);
      return;
    }

    if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
    if (f.job?.derived) f.job.cancel();
    updateItem(key, (item) =>
      item.transform
        ? { ...item, job: undefined, transform: { ...item.transform, customBudget: customBytes !== null ? nextTarget : null, targetBytes: nextTarget, result: undefined, error: undefined } }
        : item,
    );
    if (f.transform.origJob) {
      inspectUploaded(key, f.transform.origJob, nextTarget, true);
    } else if (f.file.size <= PRE_PROBE_BYTES) {
      beginRawUpload(key, f.file, nextTarget, true);
    } else {
      runLocalProbe(key, f.file, f.transform.kind, nextTarget);
    }
  };

  /** Re-applies bunch count or batch scale across all non-custom oversized images. */
  const applyBatchBudget = (nextBunches: number, nextScale: number) => {
    bunchesRef.current = nextBunches;
    scaleRef.current = nextScale;
    setBunchesState(nextBunches);
    setBatchScaleState(nextScale);
    const lim = netRef.current.bytes;
    const count = cur.current.filter((x) => !x.refused).length;
    const imgTarget = targetBytesForBunch(network, lim, count, nextBunches, nextScale);
    for (const f of cur.current) {
      if (f.refused) continue;
      if (f.transform) {
        if (f.transform.kind === 'zip' || f.transform.customBudget != null) continue;
        if (Math.abs(f.transform.targetBytes - imgTarget) < 64 * 1024) continue;
        if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
        if (f.job?.derived) f.job.cancel();
        if (f.transform.origJob) {
          inspectUploaded(f.key, f.transform.origJob, imgTarget, true);
        } else {
          runLocalProbe(f.key, f.file, f.transform.kind, imgTarget);
        }
      } else if (f.job && nextScale < 1 && f.file.size > imgTarget && transformKindOf(f.file, null) === 'image') {
        // User opted into Medium/Small batch scale for an image that previously fit under max!
        const origJob = f.job;
        updateItem(f.key, (item) => ({
          ...item,
          job: undefined,
          transform: { targetBytes: imgTarget, limitBytes: lim, kind: 'image', phase: 'inspecting', origJob, autoStart: true },
        }));
        inspectUploaded(f.key, origJob, imgTarget, true);
      }
    }
  };

  const setBunches = (b: number) => applyBatchBudget(Math.max(1, b), scaleRef.current);
  const setBatchScale = (s: number) => applyBatchBudget(bunchesRef.current, s);

  const startFileUpload = (file: File, strip?: boolean) =>
    isJpegFile(file) ? startUpload(file, { packer: packerFor(!!strip) }) : startUpload(file);

  const setStripExif = (key: number, next: boolean) => {
    const f = cur.current.find((x) => x.key === key);
    if (!f || !isJpegFile(f.file) || f.refused || f.transform || f.stripExif === next) return;
    f.job?.cancel();
    const job = startFileUpload(f.file, next);
    updateItem(key, (item) => ({ ...item, stripExif: next, job }));
  };

  /** Returns what was added, refused ones too (the panel numbers and takes back its picks by key). */
  const add = async (list: File[]): Promise<Attached[]> => {
    if (!network || !list.length) return [];
    const net = { name: netName(network), ...netRef.current };
    const checked = await Promise.all(list.map(async (file) => ({ file, readable: file.size === 0 || (await readable(file)) })));
    const anyOver = checked.some(({ file }) => canShrinkSize(file.size, net.bytes));
    const tools = anyOver ? await ensureTransformTools() : null;
    const splits = splitsFiles(network);
    const existingCount = cur.current.filter((f) => !f.refused).length;
    const totalAfter = existingCount + checked.length;
    // Keep bunches valid for the new file count (default to min messages needed).
    const minMsgs = splits && net.files > 0 ? Math.max(1, Math.ceil(totalAfter / net.files)) : 1;
    const effBunches = Math.max(minMsgs, Math.min(totalAfter, bunchesRef.current));
    if (effBunches !== bunchesRef.current) {
      bunchesRef.current = effBunches;
      setBunchesState(effBunches);
    }

    let n = existingCount;
    const toProbe: { key: number; file: File; kind: TransformKind; targetBytes: number }[] = [];
    const toUpload: { key: number; file: File; origJob: UploadJob; targetBytes: number }[] = [];
    const added = checked.map(({ file, readable: ok }): Attached => {
      const key = keys++;
      const localUrl = isMedia(file) ? URL.createObjectURL(file) : null;
      if (ok && file.size > 0 && canShrinkSize(file.size, net.bytes) && (splits || n < net.files)) {
        const kind = transformKindOf(file, tools);
        if (kind) {
          n++;
          const targetBytes = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, totalAfter, effBunches, scaleRef.current);
          if (file.size > PRE_PROBE_BYTES) {
            toProbe.push({ key, file, kind, targetBytes });
            return {
              key,
              file,
              url: localUrl,
              localUrl,
              transform: { targetBytes, limitBytes: net.bytes, kind, phase: 'probe' },
            };
          }
          const origJob = startUpload(file, { packer: null });
          toUpload.push({ key, file, origJob, targetBytes });
          return {
            key,
            file,
            url: localUrl,
            localUrl,
            transform: { targetBytes, limitBytes: net.bytes, kind, phase: 'uploading', origJob, autoStart: true },
          };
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
    setFiles((c) => [...c, ...added]);
    cur.current = [...cur.current, ...added];
    for (const p of toProbe) runLocalProbe(p.key, p.file, p.kind, p.targetBytes);
    // Auto-start recommended transform for ≤50 MiB oversized files!
    for (const u of toUpload) inspectUploaded(u.key, u.origJob, u.targetBytes, true);
    return added;
  };

  // Subscribe to live transform job socket updates for any running transform items.
  const jobsMap = transformJobs.value;
  useEffect(() => {
    const running = cur.current.filter((f) => f.transform?.phase === 'running' && f.transform.jobId);
    if (!running.length) return;
    let changed = false;
    const next = cur.current.map((f) => {
      const tx = f.transform;
      if (!tx || tx.phase !== 'running' || !tx.jobId) return f;
      const live = jobsMap.get(tx.jobId);
      if (!live) return f;
      if (live.state === 'done' && live.result) {
        changed = true;
        return applyDone(f, live.result, tx.optionId ?? live.optionId, live.jobId);
      }
      if (live.state === 'failed') {
        changed = true;
        return { ...f, transform: { ...tx, phase: 'error' as const, error: live.error || 'Shrink failed' } };
      }
      if (live.state === 'cancelled') {
        changed = true;
        return { ...f, transform: { ...tx, phase: tx.options?.options.length ? ('options' as const) : ('confirm' as const), autoStart: false, jobId: undefined } };
      }
      return f;
    });
    if (changed) {
      cur.current = next;
      setFiles(next);
    }
  }, [jobsMap]);

  // Recover from hub restart / reconnect while a transform is running.
  const online = connected.value;
  useEffect(() => {
    if (!online) return;
    for (const f of cur.current) {
      if (f.job?.progress.value.offline) f.job.retry();
      if (f.transform?.origJob?.progress.value.offline) f.transform.origJob.retry();
      const tx = f.transform;
      if (tx?.phase === 'running' && tx.jobId) {
        const jobId = tx.jobId;
        const key = f.key;
        void pollUploadTransform(jobId).then(
          (job) => {
            if (!job) {
              updateItem(key, (item) =>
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

  // Re-check attached files when the sending account or space upload limit changes.
  useEffect(() => {
    if (!network || !cur.current.length) return;
    const net = { name: netName(network), bytes: limBytes, files: limFiles };
    const splits = splitsFiles(network);
    let cancelled = false;
    void (async () => {
      const anyOver = cur.current.some((f) => canShrinkSize(f.file.size, net.bytes));
      const tools = anyOver ? await ensureTransformTools() : null;
      if (cancelled) return;
      let changed = false;
      let accepted = 0;
      const toInspect: { key: number; origJob: UploadJob; targetBytes: number }[] = [];
      const toProbe: { key: number; file: File; kind: TransformKind; targetBytes: number }[] = [];
      const count = cur.current.filter((x) => !x.refused).length;
      const next: Attached[] = [];
      for (const f of cur.current) {
        if (f.transform) {
          if (f.file.size <= net.bytes && f.transform.customBudget == null && scaleRef.current >= 1) {
            bumpGen(f.key);
            if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
            if (f.job?.derived) f.job.cancel();
            const job = f.transform.origJob ?? startUpload(f.file);
            accepted++;
            next.push({ key: f.key, file: f.file, url: f.localUrl ?? null, localUrl: f.localUrl, job });
            changed = true;
            continue;
          }
          const newTarget = f.transform.customBudget != null
            ? Math.min(net.bytes, f.transform.customBudget)
            : f.transform.kind === 'zip'
              ? net.bytes
              : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
          if (f.transform.limitBytes !== net.bytes || Math.abs(f.transform.targetBytes - newTarget) >= 64 * 1024) {
            if (f.transform.phase === 'ready' && f.transform.result && f.transform.result.size <= newTarget) {
              accepted++;
              next.push({
                ...f,
                transform: { ...f.transform, limitBytes: net.bytes, targetBytes: newTarget, result: { ...f.transform.result, fitsLimit: true } },
              });
              changed = true;
              continue;
            }
            bumpGen(f.key);
            if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
            if (f.job?.derived) f.job.cancel();
            if (f.transform.origJob) {
              toInspect.push({ key: f.key, origJob: f.transform.origJob, targetBytes: newTarget });
              accepted++;
              next.push({
                ...f,
                url: f.localUrl ?? null,
                job: undefined,
                transform: { ...f.transform, limitBytes: net.bytes, targetBytes: newTarget, phase: 'inspecting', options: undefined, result: undefined, jobId: undefined, error: undefined, autoStart: true },
              });
            } else {
              toProbe.push({ key: f.key, file: f.file, kind: f.transform.kind, targetBytes: newTarget });
              accepted++;
              next.push({
                ...f,
                url: f.localUrl ?? null,
                job: undefined,
                transform: { ...f.transform, limitBytes: net.bytes, targetBytes: newTarget, phase: 'probe', options: undefined, result: undefined, jobId: undefined, error: undefined },
              });
            }
            changed = true;
            continue;
          }
          accepted++;
          next.push(f);
          continue;
        }

        if (f.job) {
          const refused = refusalOf({ size: f.file.size, readable: true }, splits ? 0 : accepted, net);
          if (refused) {
            const kind = canShrinkSize(f.file.size, net.bytes) ? transformKindOf(f.file, tools) : null;
            if (kind && (splits || accepted < net.files)) {
              const newTarget = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
              toInspect.push({ key: f.key, origJob: f.job, targetBytes: newTarget });
              accepted++;
              next.push({
                key: f.key,
                file: f.file,
                url: f.localUrl ?? f.url,
                localUrl: f.localUrl ?? f.url,
                transform: { targetBytes: newTarget, limitBytes: net.bytes, kind, phase: 'inspecting', origJob: f.job, autoStart: true },
              });
              changed = true;
              continue;
            }
            f.job.cancel();
            if (f.localUrl) URL.revokeObjectURL(f.localUrl);
            else if (f.url) URL.revokeObjectURL(f.url);
            next.push({ key: f.key, file: f.file, url: null, refused });
            changed = true;
          } else {
            accepted++;
            next.push(f);
          }
        } else {
          const isReadable = f.file.size === 0 || (await readable(f.file));
          if (cancelled) return;
          const refused = refusalOf({ size: f.file.size, readable: isReadable }, splits ? 0 : accepted, net);
          if (!refused) {
            accepted++;
            const localUrl = isMedia(f.file) ? URL.createObjectURL(f.file) : null;
            const stripExif = isJpegFile(f.file) ? (f.stripExif ?? pref('stripExif')) : undefined;
            next.push({ key: f.key, file: f.file, url: localUrl, localUrl, stripExif, job: startFileUpload(f.file, stripExif) });
            changed = true;
          } else if (isReadable && canShrinkSize(f.file.size, net.bytes) && (splits || accepted < net.files) && transformKindOf(f.file, tools)) {
            const kind = transformKindOf(f.file, tools)!;
            const localUrl = isMedia(f.file) ? URL.createObjectURL(f.file) : null;
            const newTarget = kind === 'zip' ? net.bytes : targetBytesForBunch(network, net.bytes, count, bunchesRef.current, scaleRef.current);
            accepted++;
            if (f.file.size > PRE_PROBE_BYTES) {
              toProbe.push({ key: f.key, file: f.file, kind, targetBytes: newTarget });
              next.push({ key: f.key, file: f.file, url: localUrl, localUrl, transform: { targetBytes: newTarget, limitBytes: net.bytes, kind, phase: 'probe' } });
            } else {
              const origJob = startUpload(f.file, { packer: null });
              toInspect.push({ key: f.key, origJob, targetBytes: newTarget });
              next.push({ key: f.key, file: f.file, url: localUrl, localUrl, transform: { targetBytes: newTarget, limitBytes: net.bytes, kind, phase: 'uploading', origJob, autoStart: true } });
            }
            changed = true;
          } else if (refused !== f.refused) {
            next.push({ ...f, refused });
            changed = true;
          } else {
            next.push(f);
          }
        }
      }
      if (changed && !cancelled) {
        cur.current = next;
        setFiles(next);
        for (const p of toProbe) runLocalProbe(p.key, p.file, p.kind, p.targetBytes);
        for (const u of toInspect) inspectUploaded(u.key, u.origJob, u.targetBytes, true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network, limBytes, limFiles]);

  const dispose = (f: Attached, sent: boolean) => {
    bumpGen(f.key);
    if (!sent) {
      if (f.transform?.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
      f.job?.cancel();
      f.transform?.origJob?.cancel();
    }
    const local = f.localUrl ?? (f.url?.startsWith('blob:') ? f.url : null);
    if (local) URL.revokeObjectURL(local);
  };

  const remove = (key: number) => {
    const f = cur.current.find((x) => x.key === key);
    if (f) dispose(f, false);
    const next = cur.current.filter((x) => x.key !== key);
    cur.current = next;
    setFiles(next);
    const remaining = next.filter((x) => !x.refused).length;
    const clamped = Math.max(1, Math.min(bunchesRef.current, remaining || 1));
    if (clamped !== bunchesRef.current) {
      bunchesRef.current = clamped;
      setBunchesState(clamped);
    }
  };

  const clear = (sent: boolean) => {
    for (const f of cur.current) dispose(f, sent);
    setFiles([]);
    bunchesRef.current = 1;
    scaleRef.current = 1;
    setBunchesState(1);
    setBatchScaleState(1);
  };

  useEffect(() => () => clear(false), [convId]);

  const sendable = files.filter((f) => f.job && (!f.transform || f.transform.result?.fitsLimit));
  const failed = sendable.some((f) => f.job!.status.value === 'failed' && !f.job!.progress.peek().offline);
  const blocker = sendBlockerOf(files, network, limBytes, failed);
  const preparing = !blocker && files.some((f) => f.transform && (f.transform.phase === 'probe' || f.transform.phase === 'uploading' || f.transform.phase === 'inspecting' || f.transform.phase === 'running'));
  const nonRefusedCount = files.filter((f) => !f.refused).length;
  const filesPerMessage = network && splitsFiles(network) && bunches > 1 && nonRefusedCount > 1 ? Math.ceil(nonRefusedCount / bunches) : undefined;
  const actions: TransformActions = {
    uploadAndShrink,
    runTransform,
    cancelTransform,
    revertTransform,
    retryTransform,
    setCustomBudget,
    setBunches,
    setBatchScale,
    bunches,
    batchScale,
    limitBytes: limBytes,
  };
  return { files, add, remove, clear, setStripExif, sendable, failed, blocker, preparing, filesPerMessage, actions };
}

function applyDone(f: Attached, result: P.UploadTransformResult, optionId: string, jobId: string): Attached {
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

/** `open`: a photo or video's tile clicked; the box over the chat unless the composer has its own (the phone's send screen). */
export function AttachedFiles({
  files,
  remove,
  network,
  open,
  actions,
  queuedSend,
  onCancelQueuedSend,
}: {
  files: Attached[];
  remove: (key: number) => void;
  network?: P.Network;
  open?: (f: Attached) => void;
  actions?: TransformActions;
  queuedSend?: boolean;
  onCancelQueuedSend?: () => void;
}) {
  const [peek, setPeek] = useState<number | null>(null);
  const [Peek, setBox] = useState(() => peekBox);
  const [adjustOpen, setAdjustOpen] = useState(false);
  if (!files.length) return null;

  const show =
    open ??
    ((f: Attached) => {
      setPeek(f.key);
      if (!Peek) import('./Peek.tsx').then((m) => setBox(() => (peekBox = m.Peek)), () => setPeek(null));
    });

  const nonRefused = files.filter((f) => !f.refused);
  const anyTransform = files.some((f) => f.transform);
  const bunchChoices = actions ? bunchChoicesFor(network, nonRefused.length) : [1];
  const canAdjust = !!actions && (anyTransform || (hasMessagePayloadCap(network) && nonRefused.length > 1));
  const bunches = actions?.bunches ?? 1;
  const showGroups = !!actions && bunches > 1 && nonRefused.length > 1;
  const perBunch = showGroups ? Math.ceil(nonRefused.length / bunches) : nonRefused.length;
  const split = showGroups
    ? `Goes as ${bunches} messages (${perBunch} ${perBunch === 1 ? 'file' : 'files'} per message)`
    : splitNote(files, network);

  const renderItem = (f: Attached) =>
    f.url ? (
      <AttachedMedia key={f.key} f={f} remove={() => remove(f.key)} open={() => show(f)} actions={actions} />
    ) : (
      <AttachedFile key={f.key} f={f} remove={() => remove(f.key)} actions={actions} />
    );

  const adjustBody = actions ? (
    <BunchesBody
      files={files}
      network={network}
      bunchChoices={bunchChoices}
      actions={actions}
      onClose={() => setAdjustOpen(false)}
    />
  ) : null;

  const busyCount = files.filter((f) => f.transform && (f.transform.phase === 'uploading' || f.transform.phase === 'inspecting' || f.transform.phase === 'running')).length;
  const readyCount = files.filter((f) => f.transform?.phase === 'ready' && f.transform.result?.fitsLimit).length;
  const zippedCount = files.filter((f) => f.transform?.kind === 'zip' && f.transform.phase === 'ready' && f.transform.result?.fitsLimit).length;
  const summaryText = busyCount > 0
    ? `Auto-fitting ${busyCount} ${busyCount === 1 ? 'file' : 'files'} for ${network ? netName(network) : 'limit'} (${formatLimitMb(actions?.limitBytes ?? 0)})`
    : readyCount > 0
      ? `Fitted ${readyCount} ${readyCount === 1 ? 'file' : 'files'}${zippedCount ? ` (${zippedCount} zipped)` : ''} · click any photo to compare`
      : null;

  return (
    <div class="composer-files">
      <div class="composer-files-row">
        {showGroups ? (
          <>
            {Array.from({ length: bunches }, (_, b) => {
              const slice = nonRefused.slice(b * perBunch, (b + 1) * perBunch);
              if (!slice.length) return null;
              const tot = slice.reduce((acc, x) => acc + (x.transform?.result?.size ?? x.transform?.targetBytes ?? x.file.size), 0);
              return (
                <div key={b} class="tx-bunch-group">
                  <div class="tx-bunch-head">
                    <b>Msg {b + 1}</b>
                    <span>~{bytes(tot)}</span>
                  </div>
                  <div class="tx-bunch-tiles">{slice.map(renderItem)}</div>
                </div>
              );
            })}
            {files.filter((f) => f.refused).map(renderItem)}
          </>
        ) : (
          files.map(renderItem)
        )}
      </div>

      {adjustOpen && adjustBody && (
        phone.value ? (
          <Sheet onClose={() => setAdjustOpen(false)} label="Bunches & quality">
            {adjustBody}
          </Sheet>
        ) : (
          <div class="tx-adjust">{adjustBody}</div>
        )
      )}

      {queuedSend && (
        <div class="tx-queued-bar" role="status">
          <span>Sending automatically once files finish fitting…</span>
          {onCancelQueuedSend && (
            <button class="tx-chip" data-track="cancel queued send" onClick={onCancelQueuedSend}>
              Cancel
            </button>
          )}
        </div>
      )}

      {(split || canAdjust || summaryText) && (
        <div class="tx-status-line">
          <span class="tx-status-text">{summaryText ?? split}</span>
          {canAdjust && (
            <button
              class={`tx-adjust-btn${adjustOpen ? ' on' : ''}`}
              data-track="bunches and quality"
              onClick={() => setAdjustOpen(!adjustOpen)}
            >
              {adjustOpen ? 'Done' : 'Bunches & quality'} <Icon name={adjustOpen ? 'chevronUp' : 'chevronDown'} size={11} />
            </button>
          )}
        </div>
      )}

      {peek !== null && Peek && <Peek files={files} start={peek} remove={remove} actions={actions} onClose={() => setPeek(null)} />}
    </div>
  );
}

function BunchesBody({
  files,
  network,
  bunchChoices,
  actions,
  onClose,
}: {
  files: Attached[];
  network?: P.Network;
  bunchChoices: number[];
  actions: TransformActions;
  onClose: () => void;
}) {
  const count = files.filter((f) => !f.refused).length;
  const hasMsgCap = hasMessagePayloadCap(network);
  return (
    <div class="tx-adjust-inner">
      <div class="tx-adjust-head">
        <b>{bunchChoices.length > 1 ? `Spread ${count} files across messages` : 'Batch quality'}</b>
        <button class="tx-chip" onClick={onClose}>
          Hide
        </button>
      </div>
      {bunchChoices.length > 1 && (
        <div class="tx-bunch-choices">
          {bunchChoices.map((n) => {
            const per = Math.ceil(count / n);
            const ea = targetBytesForBunch(network, actions.limitBytes, count, n, actions.batchScale);
            return (
              <button
                key={n}
                class={`tx-bunch-btn${actions.bunches === n ? ' on' : ''}`}
                data-track="pick bunch count"
                onClick={() => actions.setBunches(n)}
              >
                <strong>{n === 1 ? '1 message' : n === count ? `${n} messages (1 each)` : `${n} messages (${per} each)`}</strong>
                <span>{hasMsgCap ? `~${formatLimitMb(ea)}/file` : `${per} ${per === 1 ? 'file' : 'files'}/msg`}</span>
              </button>
            );
          })}
        </div>
      )}
      <div class="tx-quick-row">
        <span>Target size:</span>
        {[
          { label: 'Max (auto)', scale: 1 },
          { label: 'Medium (~50%)', scale: 0.5 },
          { label: 'Small (fast)', scale: 0.22 },
        ].map((opt) => (
          <button
            key={opt.label}
            class={`tx-chip${Math.abs(actions.batchScale - opt.scale) < 0.05 ? ' on' : ''}`}
            data-track="pick batch scale"
            onClick={() => actions.setBatchScale(opt.scale)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** "Goes as 3 messages: Discord takes 10 files in one", when the files that can go are more than one message takes. */
export function splitNote(files: Attached[], network?: P.Network): string | null {
  if (!network || !splitsFiles(network)) return null;
  const per = ATTACHMENT_LIMITS[network].files;
  const n = files.filter((f) => !f.refused).length;
  if (n <= per) return null;
  return `Goes as ${Math.ceil(n / per)} messages: ${netName(network)} takes ${per} ${per === 1 ? 'file' : 'files'} in one`;
}

// ------------------------------------------------------------------ transform controls & options popover

function TransformOptionsPopover({
  f,
  anchor,
  actions,
  onClose,
}: {
  f: Attached;
  anchor: DOMRect;
  actions: TransformActions;
  onClose: () => void;
}) {
  const tx = f.transform!;
  const opts = tx.options?.options ?? [];
  const popRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (phone.value) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  const content = (
    <div class="tx-pop-body">
      <div class="tx-pop-head">
        <b title={f.file.name}>{f.file.name || 'file'}</b>
        <small>
          {bytes(f.file.size)} · target {formatLimitMb(tx.targetBytes)}
        </small>
      </div>
      <div class="tx-opt-list">
        {opts.map((opt) => {
          const active = tx.phase === 'ready' && tx.optionId === opt.id;
          return (
            <button
              key={opt.id}
              class={`tx-opt${active ? ' active' : ''}`}
              data-track="pick shrink option"
              onClick={() => {
                onClose();
                if (!active) actions.runTransform(f.key, opt.id);
              }}
            >
              <span class="tx-opt-top">
                <span class="tx-opt-label">
                  {active && <Icon name="check" size={12} />}
                  {opt.label}
                  {opt.recommended && !active && <span class="tx-opt-rec">Recommended</span>}
                </span>
                <span class="tx-opt-est">~{compactBytes(opt.estimatedBytes)}</span>
              </span>
              <span class="tx-opt-note">{opt.detail}</span>
              {opt.warning && <span class="tx-opt-warn">{opt.warning}</span>}
            </button>
          );
        })}
      </div>
      {tx.phase === 'ready' && (
        <button
          class="tx-revert"
          data-track="revert shrink"
          onClick={() => {
            onClose();
            actions.revertTransform(f.key);
          }}
        >
          Revert to original ({bytes(f.file.size)})
        </button>
      )}
    </div>
  );

  if (phone.value) {
    return (
      <Sheet onClose={onClose} label="Shrink options">
        {content}
      </Sheet>
    );
  }

  const width = 312;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left));
  const bottom = Math.max(8, window.innerHeight - anchor.top + 6);
  return createPortal(
    <div ref={popRef} class="tx-pop" role="dialog" aria-label="Shrink options" style={{ left: `${left}px`, bottom: `${bottom}px`, width: `${width}px` }}>
      {content}
    </div>,
    document.body,
  );
}

/** Shared transform bar rendered in Peek and phone SendScreen. */
export function TransformBar({ f, actions }: { f: Attached; actions?: TransformActions }) {
  const tx = f.transform;
  const [popAnchor, setPopAnchor] = useState<DOMRect | null>(null);
  if (!tx || !actions) return null;
  const live = tx.jobId ? transformJobs.value.get(tx.jobId) : null;
  const rec = tx.options?.options.find((o) => o.recommended) ?? tx.options?.options[0];
  const hasOpts = !!tx.options?.options.length;
  const pct = live && typeof live.progress === 'number' ? Math.round(live.progress * 100) : null;
  const uploadPct = tx.origJob ? Math.min(100, Math.floor((tx.origJob.progress.value.sent / (tx.origJob.size || 1)) * 100)) : 0;
  const renamed = tx.result && tx.result.name !== f.file.name;
  const tone =
    tx.phase === 'ready' && tx.result?.fitsLimit
      ? 'ready'
      : tx.phase === 'unfit' || tx.phase === 'error' || (tx.phase === 'ready' && !tx.result?.fitsLimit)
        ? 'danger'
        : tx.phase === 'running'
          ? 'running'
          : 'warn';

  return (
    <div class={`tx-bar ${tone}`} data-tx-phase={tx.phase}>
      <div class="tx-bar-info">
        <Icon name={tone === 'ready' ? 'check' : tone === 'danger' ? 'alert' : 'shrink'} size={14} />
        {tx.phase === 'probe' && <span>Checking file…</span>}
        {tx.phase === 'confirm' && (
          <span>
            <b>{bytes(f.file.size)}</b> · {tx.localSummary ?? `Over ${formatLimitMb(tx.targetBytes)}`}
          </span>
        )}
        {tx.phase === 'uploading' && (
          <span>
            {tx.origJob?.progress.value.status === 'failed'
              ? `Upload failed: ${tx.origJob.progress.value.error}`
              : `Uploading (${uploadPct}%) to fit ${formatLimitMb(tx.targetBytes)}…`}
          </span>
        )}
        {tx.phase === 'inspecting' && <span>Preparing for {formatLimitMb(tx.targetBytes)}…</span>}
        {tx.phase === 'options' && (
          <span>
            Over {formatLimitMb(tx.targetBytes)} ({bytes(f.file.size)})
            {rec ? ` · ${rec.label} (~${compactBytes(rec.estimatedBytes)})` : ''}
          </span>
        )}
        {tx.phase === 'running' && <span>{tx.kind === 'zip' ? 'Zipping' : 'Fitting'}{pct !== null ? ` ${pct}%` : '…'}</span>}
        {tx.phase === 'ready' && tx.result && (
          <span>
            <b>{tx.result.fitsLimit ? (tx.customBudget ? 'Custom budget' : 'Previewing fitted copy') : 'Still over limit'}</b> · {bytes(f.file.size)} → {bytes(tx.result.size)}
            {tx.result.width && tx.result.height ? ` · ${tx.result.width}×${tx.result.height}` : ''}
            {renamed ? ` · ${tx.result.name}` : ''}
          </span>
        )}
        {(tx.phase === 'unfit' || tx.phase === 'error') && <span>{tx.error || `Cannot fit in ${formatLimitMb(tx.targetBytes)}`}</span>}
      </div>
      <div class="tx-bar-acts">
        {tx.phase === 'confirm' && (
          <button class="tx-btn primary" data-track="upload and shrink" onClick={() => actions.uploadAndShrink(f.key)}>
            Upload &amp; fit
          </button>
        )}
        {tx.phase === 'uploading' && tx.origJob?.progress.value.status === 'failed' && (
          <button class="tx-btn primary" onClick={() => actions.retryTransform(f.key)}>
            Retry
          </button>
        )}
        {tx.phase === 'options' && rec && (
          <button class="tx-btn primary" data-track="shrink recommended" onClick={() => actions.runTransform(f.key, rec.id)}>
            Fit (~{compactBytes(rec.estimatedBytes)})
          </button>
        )}
        {tx.phase === 'running' && (
          <button class="tx-btn" data-track="cancel shrink" onClick={() => actions.cancelTransform(f.key)}>
            Cancel
          </button>
        )}
        {(tx.phase === 'options' || tx.phase === 'ready') && hasOpts && (
          <button
            class="tx-btn"
            data-track="change shrink option"
            onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
          >
            Presets <Icon name="chevronDown" size={11} />
          </button>
        )}
        {tx.phase === 'error' && (
          <button class="tx-btn primary" data-track="retry shrink" onClick={() => actions.retryTransform(f.key)}>
            Retry
          </button>
        )}
      </div>
      {popAnchor && <TransformOptionsPopover f={f} anchor={popAnchor} actions={actions} onClose={() => setPopAnchor(null)} />}
    </div>
  );
}

/** Calm, compact overlay/inline transform strip on composer tiles and file rows. */
function TransformStrip({ f, actions, tile }: { f: Attached; actions?: TransformActions; tile: boolean }) {
  const tx = f.transform!;
  const [popAnchor, setPopAnchor] = useState<DOMRect | null>(null);
  const live = tx.jobId ? transformJobs.value.get(tx.jobId) : null;
  const rec = tx.options?.options.find((o) => o.recommended) ?? tx.options?.options[0];
  const hasOpts = !!tx.options?.options.length;
  const pct = live && typeof live.progress === 'number' ? Math.round(live.progress * 100) : null;
  const uploadPct = tx.origJob ? Math.min(100, Math.floor((tx.origJob.progress.value.sent / (tx.origJob.size || 1)) * 100)) : 0;
  const uploadFailed = tx.phase === 'uploading' && tx.origJob?.progress.value.status === 'failed';
  const tone =
    tx.phase === 'ready' && tx.result?.fitsLimit
      ? tx.customBudget
        ? 'running'
        : 'ready'
      : tx.phase === 'unfit' || tx.phase === 'error' || uploadFailed || (tx.phase === 'ready' && !tx.result?.fitsLimit)
        ? 'danger'
        : tx.phase === 'running' || tx.phase === 'uploading' || tx.phase === 'inspecting'
          ? 'running'
          : 'warn';

  const stop = (e: Event) => e.stopPropagation();

  return (
    <div class={`${tile ? 'tx-overlay' : 'tx-inline'} ${tone}`} data-tx-phase={tx.phase} onClick={stop}>
      {tx.phase === 'probe' && <span class="tx-label">Checking…</span>}
      {tx.phase === 'confirm' && (
        <>
          <span class="tx-label" title={`${bytes(f.file.size)} · ${tx.localSummary ?? ''}`}>
            {tx.localSummary ?? `Over ${formatLimitMb(tx.targetBytes)}`}
          </span>
          {actions && (
            <button class="tx-btn primary" data-track="upload and shrink" onClick={() => actions.uploadAndShrink(f.key)}>
              Upload &amp; fit
            </button>
          )}
        </>
      )}
      {tx.phase === 'uploading' && (
        <>
          <span class="tx-label">{uploadFailed ? 'Upload failed' : `Uploading ${uploadPct}%`}</span>
          {uploadFailed && actions && (
            <button class="tx-btn primary" onClick={() => actions.retryTransform(f.key)}>
              Retry
            </button>
          )}
        </>
      )}
      {tx.phase === 'inspecting' && <span class="tx-label">{tx.kind === 'zip' ? 'Trying zip…' : 'Auto-fitting…'}</span>}
      {tx.phase === 'options' && (
        <>
          {actions && rec && (
            <button
              class="tx-btn primary"
              data-track="shrink recommended"
              title={`${rec.label} — ${rec.detail}`}
              onClick={() => actions.runTransform(f.key, rec.id)}
            >
              <Icon name="shrink" size={11} /> Fit ~{compactBytes(rec.estimatedBytes)}
            </button>
          )}
          {actions && hasOpts && (
            <button
              class="tx-btn"
              data-track="shrink options"
              aria-label="Shrink options"
              title="Choose shrink option"
              onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
            >
              <Icon name="chevronDown" size={11} />
            </button>
          )}
        </>
      )}
      {tx.phase === 'running' && (
        <>
          <span class="tx-label">{tx.kind === 'zip' ? 'Zipping' : 'Fitting'}{pct !== null ? ` ${pct}%` : '…'}</span>
          {actions && (
            <button class="tx-btn" data-track="cancel shrink" onClick={() => actions.cancelTransform(f.key)}>
              Cancel
            </button>
          )}
          {pct !== null && (
            <span class="tx-prog" role="progressbar" aria-label={`Fitting ${displayNameOf(f)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <span style={{ width: `${pct}%` }} />
            </span>
          )}
        </>
      )}
      {tx.phase === 'ready' && tx.result && (
        <>
          <span class="tx-label" title={`${bytes(f.file.size)} → ${bytes(tx.result.size)}${tx.result.name !== f.file.name ? ` (${tx.result.name})` : ''}`}>
            {tx.result.fitsLimit
              ? tile
                ? `${tx.customBudget ? 'Custom' : '✓'} ${compactBytes(tx.result.size)}`
                : `${tx.kind === 'zip' ? 'Zipped · ' : ''}${compactBytes(f.file.size)} → ${compactBytes(tx.result.size)}`
              : tx.error ?? `Still ${compactBytes(tx.result.size)}`}
          </span>
          {!tile && actions && hasOpts && tx.kind !== 'zip' && (
            <button
              class="tx-btn"
              data-track="change shrink option"
              onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
            >
              Change
            </button>
          )}
        </>
      )}
      {tx.phase === 'unfit' && (
        <span class="tx-label" role="alert" title={tx.error}>
          {tx.error || `Too large for ${formatLimitMb(tx.targetBytes)}`}
        </span>
      )}
      {tx.phase === 'error' && (
        <>
          <span class="tx-label" role="alert" title={tx.error}>
            {tx.error || 'Shrink failed'}
          </span>
          {actions && (
            <button class="tx-btn primary" data-track="retry shrink" onClick={() => actions.retryTransform(f.key)}>
              Retry
            </button>
          )}
        </>
      )}
      {popAnchor && actions && <TransformOptionsPopover f={f} anchor={popAnchor} actions={actions} onClose={() => setPopAnchor(null)} />}
    </div>
  );
}

function AttachedFile({ f, remove, actions }: { f: Attached; remove: () => void; actions?: TransformActions }) {
  const { status, why, pct } = statusOf(f);
  const name = displayNameOf(f);
  return (
    <div class={`composer-file ${status}`} data-status={status} title={why ? `${name}: ${why}` : name}>
      <Thumb f={f} />
      <div class="composer-file-text">
        <span class="composer-file-name">{name}</span>
        {f.transform ? (
          <TransformStrip f={f} actions={actions} tile={false} />
        ) : why ? (
          <span class="composer-file-why" role="alert">
            {why}
          </span>
        ) : f.job && status !== 'refused' ? (
          <span class="composer-file-size" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <UploadSize job={f.job} />
          </span>
        ) : (
          <span class="composer-file-size">{bytes(f.file.size)}</span>
        )}
      </div>
      {status === 'failed' && !f.transform && (
        <button class="btn ghost small" onClick={() => f.job!.retry()}>
          Retry
        </button>
      )}
      <button class="icon-btn small" onClick={remove} title={status === 'uploading' ? 'Cancel the upload' : 'Remove'} aria-label={status === 'uploading' ? `Cancel uploading ${name}` : `Remove ${name}`}>
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

/** A photo attached, full screen in the picture viewer to pinch and zoom, with the other photos attached (the phone's send screen). */
export function inspect(files: Attached[], f: Attached) {
  if (!f.url) return;
  const photos = files.filter((x) => x.url && !isAttachedVideo(x));
  viewer.value = { images: photos.map((x) => ({ url: x.url!, name: displayNameOf(x) || null })), index: Math.max(0, photos.indexOf(f)) };
}

/** A photo or video attached: a tile at its own shape that opens it large, its name and size showing on a hover. */
function AttachedMedia({ f, remove, open, actions }: { f: Attached; remove: () => void; open: () => void; actions?: TransformActions }) {
  const { status, why, pct } = statusOf(f);
  const name = displayNameOf(f);
  const video = isAttachedVideo(f);
  const sizeLabel = f.transform?.result ? `${bytes(f.transform.result.size)} (from ${bytes(f.file.size)})` : bytes(f.file.size);
  return (
    <div class={`composer-media ${status}`} data-status={status}>
      <button class="composer-media-open" data-track="look at attached" onClick={open} title={why ? `${name}: ${why}` : `${name}, ${sizeLabel}`} aria-label={`Look at ${name}`}>
        <UploadTile job={f.refused || f.transform ? undefined : f.job} url={f.url} video={video}>
          {video ? (
            <span class="composer-media-play" aria-hidden="true">
              <Icon name="play" size={14} />
            </span>
          ) : null}
        </UploadTile>
        <span class="composer-media-cap" aria-hidden="true">
          <span>{name}</span>
          <small>{f.transform?.result ? bytes(f.transform.result.size) : bytes(f.file.size)}</small>
        </span>
      </button>
      {f.transform ? (
        <TransformStrip f={f} actions={actions} tile={true} />
      ) : why ? (
        <span class="composer-media-why" role="alert">
          {why}
          {status === 'failed' && (
            <button class="btn small" onClick={() => f.job!.retry()}>
              Retry
            </button>
          )}
        </span>
      ) : (
        (status === 'uploading' || status === 'packing') && <span class="up-sr" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} />
      )}
      <button class="composer-media-remove" data-track="remove" onClick={remove} title={status === 'uploading' || status === 'packing' ? 'Cancel the upload' : 'Remove'} aria-label={status === 'uploading' || status === 'packing' ? `Cancel uploading ${name}` : `Remove ${name}`}>
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

/** A photo or a video's first frame where there is one, else the file's icon. */
export function Thumb({ f, size = 22 }: { f: Attached; size?: number }) {
  if (!f.url) return <Icon name="file" size={size} />;
  return isAttachedVideo(f) ? <video src={f.url} muted playsInline preload="metadata" aria-hidden="true" /> : <img src={f.url} alt="" />;
}

/** Where an attached file has got, in words: why it cannot go, that it failed, or how far it is. */
export function statusOf(f: Attached): { status: string; why: string | null; pct: number } {
  if (f.transform) {
    const tx = f.transform;
    if (tx.phase === 'ready' && tx.result?.fitsLimit) return { status: 'done', why: null, pct: 100 };
    if (tx.phase === 'running') {
      const live = tx.jobId ? transformJobs.value.get(tx.jobId) : null;
      const pct = live && typeof live.progress === 'number' ? Math.round(live.progress * 100) : 0;
      return { status: 'transforming', why: null, pct };
    }
    if (tx.phase === 'uploading' && tx.origJob) {
      const p = tx.origJob.progress.value;
      const pct = tx.origJob.size ? Math.min(100, Math.floor((p.sent / tx.origJob.size) * 100)) : 0;
      return {
        status: p.status === 'failed' ? 'failed' : 'uploading',
        why: p.status === 'failed' ? (p.offline ? 'Waiting for the hub' : `Upload failed: ${p.error}`) : null,
        pct,
      };
    }
    if (tx.phase === 'unfit' || tx.phase === 'error' || (tx.phase === 'ready' && !tx.result?.fitsLimit)) {
      return { status: 'refused', why: tx.error ?? `Over ${formatLimitMb(tx.targetBytes)} limit`, pct: 0 };
    }
    return { status: 'oversized', why: null, pct: 0 };
  }
  const p = f.job?.progress.value;
  const status = f.refused ? 'refused' : (p?.status ?? 'done');
  const size = f.job?.size ?? f.file.size;
  const pct = p && size ? Math.min(100, Math.floor((p.sent / size) * 100)) : 0;
  const why = f.refused ?? (p?.status === 'failed' ? (p.offline ? 'Waiting for the hub' : `Upload failed: ${p.error}`) : null);
  return { status, why, pct };
}

/** When each send began uploading, and how much the hub had then: how long is left is worked out from it. */
const began = new Map<string, { at: number; sent: number }>();

/** A clock that ticks each second while `on`: for a countdown or how long is left. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return on ? now : Date.now();
}

/**
 * A sent message's files on its pending copy (docs/uploads.md "How it looks"): photos and videos as tiles at their own
 * shape, showing what the hub has of each, other files by name with a ring; and a line for all of them: sending, how
 * much and how long, or with the link lost, what the hub has and when it sends them as they are.
 */
export function PendingFiles({ tempId, names, held }: { tempId: string; names: string[]; held?: boolean }) {
  const files = filesOf(tempId);
  const jobs = uploadsOf(tempId);
  const [urls, setUrls] = useState<(string | null)[]>([]);
  useEffect(() => {
    const shown = files.filter((f) => /^(image|video)\//.test(f.type));
    setUrls(files.map((f) => (shown.includes(f) ? urlOf(f.blob) : null)));
    return () => shown.forEach((f) => release(f.blob));
  }, [files.length, tempId]);
  const states = jobs.map(fileState);
  const online = connected.value;
  useEffect(() => void (held && loadCutSettings(true)), [held]);
  const going = states.some((s) => s.status !== 'done' && s.status !== 'cancelled');
  const now = useNow(going);
  const sent = states.reduce((n, s) => n + s.sent, 0);
  if (going && sent > 0 && !began.has(tempId)) began.set(tempId, { at: now, sent });
  if (!going) began.delete(tempId);
  const line = sendLine({ files: states, online, held: !!held, cut: cutSettings.value, now, began: began.get(tempId) });
  return (
    <div class="pend-files">
      <div class="pend-tiles">
        {names.map((name, i) =>
          urls[i] ? (
            <span key={i} class="pend-tile" title={name}>
              <UploadTile job={jobs[i]} url={urls[i]} video={files[i]?.type.startsWith('video/')} />
            </span>
          ) : (
            <div key={i} class="pending-file">
              <Icon name="paperclip" size={12} /> {name}
              {jobs[i] && jobs[i].progress.value.status !== 'done' && (
                <>
                  {' · '}
                  <UploadSize job={jobs[i]} />
                </>
              )}
            </div>
          ),
        )}
      </div>
      {line && <span class={`pend-line${line.amber ? ' amber' : ''}`}>{line.text}</span>}
    </div>
  );
}
