/**
 * Files attached in the composer (docs/uploads.md). Each starts uploading as it is attached and shows how far it got,
 * with a cancel; one that failed can be tried again. A file that cannot be sent stays in the row, saying why (too
 * large for the network or the hub, empty, unreadable), rather than being left out without a word. Oversized media
 * within MAX_RAW_UPLOAD can be shrunk on the hub right from the tile/row, Peek, or phone SendScreen.
 *
 * Photos and videos show as tiles at their own shape, and a click on one opens it in a box over the chat (Peek.tsx,
 * a chunk of its own). On a phone a tap opens the send screen at that one instead (Attach.tsx).
 */
import type * as P from '@dither-chat/protocol';
import { ATTACHMENT_LIMITS, formatLimitMb, MAX_RAW_UPLOAD, splitsFiles } from '@dither-chat/protocol';
import { createPortal } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bytes } from '../format.ts';
import { netName } from '../model.ts';
import { phone } from '../phone.ts';
import { connected, filesOf, startUpload, uploadsOf } from '../state.ts';
import { canShrinkSize, readable, refusalOf, UploadJob } from '../upload.ts';
import {
  cancelUploadTransform,
  ensureTransformTools,
  estimateLocalFit,
  fetchUploadOptions,
  isPreviewableMime,
  pollUploadTransform,
  PRE_PROBE_BYTES,
  probeLocalMedia,
  startUploadTransform,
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
  /** Target limit in bytes this item is being shrunk to fit. */
  targetBytes: number;
  /** Local media family ('image' | 'video' | 'audio'). */
  kind: TransformKind;
  phase: 'probe' | 'confirm' | 'uploading' | 'inspecting' | 'options' | 'running' | 'ready' | 'unfit' | 'error';
  /** Short local pre-probe summary shown for >50 MB files before uploading bytes. */
  localSummary?: string;
  /** Auto-start the recommended option right after hub inspection finishes (used after clicking "Upload & shrink"). */
  autoStart?: boolean;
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
  /** Original raw upload kept so the user can change preset or revert without re-uploading. */
  origJob?: UploadJob;
}

export interface Attached {
  key: number;
  file: File;
  /** Display URL: derived hub preview URL once shrunk, else local object URL for media. */
  url: string | null;
  /** Owned local object URL (revoked on remove/clear). */
  localUrl?: string | null;
  /** Active upload job that will be sent: original when it fits, or ready derived job once shrunk. */
  job?: UploadJob;
  /** Hard refusal when the file cannot be sent or shrunk. */
  refused?: string;
  /** Present when the file exceeds the current limit and can be shrunk on the hub. */
  transform?: AttachedTransform;
}

export interface TransformActions {
  uploadAndShrink(key: number): void;
  runTransform(key: number, optionId?: string): void;
  cancelTransform(key: number): void;
  revertTransform(key: number): void;
  retryTransform(key: number): void;
}

let keys = 0;

/** Compact megabyte formatter for inline badges ("18.4 MB", "920 KB"). */
const compactBytes = (n: number) => bytes(n);

/** Display filename: transformed output name when shrunk, else original name. */
export function displayNameOf(f: Attached): string {
  return f.transform?.result?.name || f.file.name || 'file';
}

/** Display MIME type: transformed output MIME when shrunk, else original file type. */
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
  const cur = useRef(files);
  cur.current = files;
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

  const runTransform = (key: number, optionId?: string) => {
    const f = cur.current.find((x) => x.key === key);
    const tx = f?.transform;
    const origId = tx?.origJob?.id;
    if (!f || !tx || !origId) return;
    const chosenId = optionId ?? tx.options?.options.find((o) => o.recommended)?.id ?? tx.options?.options[0]?.id;
    if (!chosenId) return;
    // Cancel any prior running job on this attachment.
    if (tx.jobId && tx.phase === 'running') void cancelUploadTransform(tx.jobId);
    const g = bumpGen(key);
    updateItem(key, (item) => {
      if (!item.transform) return item;
      return {
        ...item,
        job: undefined,
        transform: { ...item.transform, phase: 'running', optionId: chosenId, jobId: undefined, error: undefined, autoStart: false },
      };
    });
    void startUploadTransform(origId, chosenId, targetParams(tx.targetBytes)).then(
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

  const inspectUploaded = (key: number, origJob: UploadJob, targetBytes: number, autoStart = false) => {
    const g = bumpGen(key);
    updateItem(key, (item) =>
      item.transform ? { ...item, transform: { ...item.transform, phase: 'inspecting', error: undefined, autoStart } } : item,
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
          if (autoStart) runTransform(key, rec.id);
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
    // Skip jpegtran.wasm packing on oversized JPEGs: the hub will re-encode them anyway.
    const origJob = startUpload(file, { packer: null });
    updateItem(key, (item) =>
      item.transform
        ? { ...item, transform: { ...item.transform, phase: 'uploading', origJob, error: undefined, autoStart } }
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
        transform: { ...item.transform, phase: hasOpts ? 'options' : 'confirm', jobId: undefined, error: undefined },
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
      inspectUploaded(key, tx.origJob, tx.targetBytes, !!tx.autoStart);
      return;
    }
    if (tx.origJob && tx.options?.options.length && tx.optionId) {
      runTransform(key, tx.optionId);
      return;
    }
    if (tx.origJob) {
      inspectUploaded(key, tx.origJob, tx.targetBytes, !!tx.autoStart);
      return;
    }
    beginRawUpload(key, f.file, tx.targetBytes, true);
  };

  /** Returns what was added, refused ones too (the panel numbers and takes back its picks by key). */
  const add = async (list: File[]): Promise<Attached[]> => {
    if (!network || !list.length) return [];
    const net = { name: netName(network), ...netRef.current };
    const checked = await Promise.all(list.map(async (file) => ({ file, readable: file.size === 0 || (await readable(file)) })));
    // Fetch hub tool availability lazily only if at least one file exceeds the network limit.
    const anyOver = checked.some(({ file }) => canShrinkSize(file.size, net.bytes));
    const tools = anyOver ? await ensureTransformTools() : null;
    const splits = splitsFiles(network);
    let n = cur.current.filter((f) => !f.refused).length;
    const toProbe: { key: number; file: File; kind: TransformKind }[] = [];
    const toUpload: { key: number; file: File; origJob: UploadJob }[] = [];
    const added = checked.map(({ file, readable: ok }): Attached => {
      const key = keys++;
      const localUrl = isMedia(file) ? URL.createObjectURL(file) : null;
      // Oversized but within MAX_RAW_UPLOAD and transformable on the hub?
      if (ok && file.size > 0 && canShrinkSize(file.size, net.bytes) && (splits || n < net.files)) {
        const kind = transformKindOf(file, tools);
        if (kind) {
          n++;
          if (file.size > PRE_PROBE_BYTES) {
            toProbe.push({ key, file, kind });
            return {
              key,
              file,
              url: localUrl,
              localUrl,
              transform: { targetBytes: net.bytes, kind, phase: 'probe' },
            };
          }
          const origJob = startUpload(file, { packer: null });
          toUpload.push({ key, file, origJob });
          return {
            key,
            file,
            url: localUrl,
            localUrl,
            transform: { targetBytes: net.bytes, kind, phase: 'uploading', origJob },
          };
        }
        // Not transformable (or tool missing on hub): refuse cleanly.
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
      return { key, file, url: localUrl, localUrl, job: startUpload(file) };
    });
    setFiles((c) => [...c, ...added]);
    cur.current = [...cur.current, ...added];
    for (const p of toProbe) runLocalProbe(p.key, p.file, p.kind, net.bytes);
    for (const u of toUpload) inspectUploaded(u.key, u.origJob, net.bytes, false);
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
        return { ...f, transform: { ...tx, phase: tx.options?.options.length ? ('options' as const) : ('confirm' as const), jobId: undefined } };
      }
      return f;
    });
    if (changed) {
      cur.current = next;
      setFiles(next);
    }
  }, [jobsMap]);

  // Recover from hub restart / reconnect while a transform is running: poll each running job once online.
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
      const toInspect: { key: number; origJob: UploadJob }[] = [];
      const toProbe: { key: number; file: File; kind: TransformKind }[] = [];
      const next: Attached[] = [];
      for (const f of cur.current) {
        // Already in transform mode
        if (f.transform) {
          if (f.file.size <= net.bytes) {
            // Original now fits! Restore original job or start uploading it.
            bumpGen(f.key);
            if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
            if (f.job?.derived) f.job.cancel();
            const job = f.transform.origJob ?? startUpload(f.file);
            accepted++;
            next.push({ key: f.key, file: f.file, url: f.localUrl ?? null, localUrl: f.localUrl, job });
            changed = true;
            continue;
          }
          if (f.transform.targetBytes !== net.bytes) {
            // Limit changed while oversized: keep ready derived copy if it already fits the new limit, else re-plan.
            if (f.transform.phase === 'ready' && f.transform.result && f.transform.result.size <= net.bytes) {
              accepted++;
              next.push({
                ...f,
                transform: { ...f.transform, targetBytes: net.bytes, result: { ...f.transform.result, fitsLimit: true } },
              });
              changed = true;
              continue;
            }
            bumpGen(f.key);
            if (f.transform.jobId && f.transform.phase === 'running') void cancelUploadTransform(f.transform.jobId);
            if (f.job?.derived) f.job.cancel();
            if (f.transform.origJob) {
              toInspect.push({ key: f.key, origJob: f.transform.origJob });
              accepted++;
              next.push({
                ...f,
                url: f.localUrl ?? null,
                job: undefined,
                transform: { ...f.transform, targetBytes: net.bytes, phase: 'inspecting', options: undefined, result: undefined, jobId: undefined, error: undefined },
              });
            } else {
              toProbe.push({ key: f.key, file: f.file, kind: f.transform.kind });
              accepted++;
              next.push({
                ...f,
                url: f.localUrl ?? null,
                job: undefined,
                transform: { ...f.transform, targetBytes: net.bytes, phase: 'probe', options: undefined, result: undefined, jobId: undefined, error: undefined },
              });
            }
            changed = true;
            continue;
          }
          accepted++;
          next.push(f);
          continue;
        }

        // Normal upload
        if (f.job) {
          const refused = refusalOf({ size: f.file.size, readable: true }, splits ? 0 : accepted, net);
          if (refused) {
            const kind = canShrinkSize(f.file.size, net.bytes) ? transformKindOf(f.file, tools) : null;
            if (kind && (splits || accepted < net.files)) {
              // Reuse the existing upload job as origJob and inspect immediately!
              toInspect.push({ key: f.key, origJob: f.job });
              accepted++;
              next.push({
                key: f.key,
                file: f.file,
                url: f.localUrl ?? f.url,
                localUrl: f.localUrl ?? f.url,
                transform: { targetBytes: net.bytes, kind, phase: 'inspecting', origJob: f.job },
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
          // Previously refused file
          const isReadable = f.file.size === 0 || (await readable(f.file));
          if (cancelled) return;
          const refused = refusalOf({ size: f.file.size, readable: isReadable }, splits ? 0 : accepted, net);
          if (!refused) {
            accepted++;
            const localUrl = isMedia(f.file) ? URL.createObjectURL(f.file) : null;
            next.push({ key: f.key, file: f.file, url: localUrl, localUrl, job: startUpload(f.file) });
            changed = true;
          } else if (isReadable && canShrinkSize(f.file.size, net.bytes) && (splits || accepted < net.files) && transformKindOf(f.file, tools)) {
            const kind = transformKindOf(f.file, tools)!;
            const localUrl = isMedia(f.file) ? URL.createObjectURL(f.file) : null;
            accepted++;
            if (f.file.size > PRE_PROBE_BYTES) {
              toProbe.push({ key: f.key, file: f.file, kind });
              next.push({ key: f.key, file: f.file, url: localUrl, localUrl, transform: { targetBytes: net.bytes, kind, phase: 'probe' } });
            } else {
              const origJob = startUpload(f.file, { packer: null });
              toInspect.push({ key: f.key, origJob });
              next.push({ key: f.key, file: f.file, url: localUrl, localUrl, transform: { targetBytes: net.bytes, kind, phase: 'uploading', origJob } });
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
        for (const p of toProbe) runLocalProbe(p.key, p.file, p.kind, net.bytes);
        for (const u of toInspect) inspectUploaded(u.key, u.origJob, net.bytes, false);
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
    setFiles((c) => c.filter((x) => x.key !== key));
  };

  /** `sent`: they went with a send, which has their uploads now. Otherwise the uploads are cancelled. */
  const clear = (sent: boolean) => {
    for (const f of cur.current) dispose(f, sent);
    setFiles([]);
  };

  useEffect(() => () => clear(false), [convId]);

  const sendable = files.filter((f) => f.job && (!f.transform || f.transform.result?.fitsLimit));
  const failed = sendable.some((f) => f.job!.status.value === 'failed' && !f.job!.progress.peek().offline);
  const blocker = sendBlockerOf(files, network, limBytes, failed);
  const actions: TransformActions = { uploadAndShrink, runTransform, cancelTransform, revertTransform, retryTransform };
  return { files, add, remove, clear, sendable, failed, blocker, actions };
}

function applyDone(f: Attached, result: P.UploadTransformResult, optionId: string, jobId: string): Attached {
  if (!f.transform) return f;
  if (f.job?.derived && f.job.id !== result.id) f.job.cancel();
  const readyJob = UploadJob.fromReady({ id: result.id, name: result.name, mime: result.mime, size: result.size, from: result.from }, f.file);
  const preview = isPreviewableMime(result.mime) ? uploadFileUrl(result.id) : (f.localUrl ?? null);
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
      error: result.fitsLimit ? undefined : `Still ${bytes(result.size)} (over ${formatLimitMb(f.transform.targetBytes)})`,
    },
  };
}

/** Why Send is blocked by current attachments, or null when ready to send. */
function sendBlockerOf(files: Attached[], network: P.Network | undefined, limBytes: number, failed: boolean): string | null {
  if (failed) return 'A file did not upload: try it again or remove it';
  const running = files.filter((f) => f.transform?.phase === 'running');
  if (running.length) {
    const first = running[0];
    const live = first.transform?.jobId ? transformJobs.value.get(first.transform.jobId) : null;
    const pct = live && typeof live.progress === 'number' ? ` (${Math.round(live.progress * 100)}%)` : '';
    return running.length === 1 ? `Shrinking ${first.transform!.kind}${pct}…` : `Shrinking ${running.length} files…`;
  }
  const prep = files.filter((f) => f.transform?.phase === 'probe' || f.transform?.phase === 'uploading' || f.transform?.phase === 'inspecting');
  if (prep.length) return prep.length === 1 ? 'Preparing oversized file to shrink…' : `Preparing ${prep.length} oversized files…`;
  const waiting = files.filter((f) => f.transform?.phase === 'confirm' || f.transform?.phase === 'options');
  if (waiting.length) {
    const label = network ? `${netName(network)}’s ${formatLimitMb(limBytes)}` : formatLimitMb(limBytes);
    return waiting.length === 1 ? `1 file is over ${label} limit — shrink or remove it` : `${waiting.length} files are over ${label} limit — shrink or remove them`;
  }
  const stuck = files.filter((f) => f.transform && (f.transform.phase === 'unfit' || f.transform.phase === 'error' || (f.transform.phase === 'ready' && !f.transform.result?.fitsLimit)));
  if (stuck.length) {
    return stuck.length === 1 ? (stuck[0].transform!.error ?? 'File cannot fit — pick a smaller option or remove it') : `${stuck.length} files won’t fit — pick a smaller option or remove them`;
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
}: {
  files: Attached[];
  remove: (key: number) => void;
  network?: P.Network;
  open?: (f: Attached) => void;
  actions?: TransformActions;
}) {
  const [peek, setPeek] = useState<number | null>(null);
  const [Peek, setBox] = useState(() => peekBox);
  if (!files.length) return null;
  const split = splitNote(files, network);
  const show =
    open ??
    ((f: Attached) => {
      setPeek(f.key);
      // The box is a chunk of its own, loaded the first time.
      if (!Peek) import('./Peek.tsx').then((m) => setBox(() => (peekBox = m.Peek)), () => setPeek(null));
    });
  return (
    <div class="composer-files">
      {/* One line that scrolls sideways, so many photos never push the chat up out of sight. */}
      <div class="composer-files-row">
        {files.map((f) =>
          f.url ? (
            <AttachedMedia key={f.key} f={f} remove={() => remove(f.key)} open={() => show(f)} actions={actions} />
          ) : (
            <AttachedFile key={f.key} f={f} remove={() => remove(f.key)} actions={actions} />
          ),
        )}
      </div>
      {split && <div class="composer-files-split">{split}</div>}
      {peek !== null && Peek && <Peek files={files} start={peek} remove={remove} actions={actions} onClose={() => setPeek(null)} />}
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
          {bytes(f.file.size)} · limit {formatLimitMb(tx.targetBytes)}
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

/** Shared transform bar rendered in Peek and phone SendScreen so users can preview and tweak quality in place. */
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
              : `Uploading original (${uploadPct}%) to shrink for ${formatLimitMb(tx.targetBytes)}…`}
          </span>
        )}
        {tx.phase === 'inspecting' && <span>Checking shrink options for {formatLimitMb(tx.targetBytes)}…</span>}
        {tx.phase === 'options' && (
          <span>
            Over {formatLimitMb(tx.targetBytes)} ({bytes(f.file.size)})
            {rec ? ` · ${rec.label} (~${compactBytes(rec.estimatedBytes)})` : ''}
          </span>
        )}
        {tx.phase === 'running' && <span>Shrinking{pct !== null ? ` ${pct}%` : '…'}</span>}
        {tx.phase === 'ready' && tx.result && (
          <span>
            <b>{tx.result.fitsLimit ? 'Previewing shrunk copy' : 'Still over limit'}</b> · {bytes(f.file.size)} → {bytes(tx.result.size)}
            {tx.result.width && tx.result.height ? ` · ${tx.result.width}×${tx.result.height}` : ''}
            {renamed ? ` · ${tx.result.name}` : ''}
          </span>
        )}
        {(tx.phase === 'unfit' || tx.phase === 'error') && <span>{tx.error || `Cannot fit in ${formatLimitMb(tx.targetBytes)}`}</span>}
      </div>
      <div class="tx-bar-acts">
        {tx.phase === 'confirm' && (
          <button class="tx-btn primary" data-track="upload and shrink" onClick={() => actions.uploadAndShrink(f.key)}>
            Upload &amp; shrink
          </button>
        )}
        {tx.phase === 'uploading' && tx.origJob?.progress.value.status === 'failed' && (
          <button class="tx-btn primary" onClick={() => actions.retryTransform(f.key)}>
            Retry
          </button>
        )}
        {tx.phase === 'options' && rec && (
          <button class="tx-btn primary" data-track="shrink recommended" onClick={() => actions.runTransform(f.key, rec.id)}>
            Shrink (~{compactBytes(rec.estimatedBytes)})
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
            {tx.phase === 'ready' ? 'Change' : 'Options'} <Icon name="chevronDown" size={11} />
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

/** Compact overlay/inline transform strip for composer tiles and file rows. */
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
      ? 'ready'
      : tx.phase === 'unfit' || tx.phase === 'error' || uploadFailed || (tx.phase === 'ready' && !tx.result?.fitsLimit)
        ? 'danger'
        : tx.phase === 'running'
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
              Upload &amp; shrink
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
      {tx.phase === 'inspecting' && <span class="tx-label">Checking options…</span>}
      {tx.phase === 'options' && (
        <>
          {actions && rec && (
            <button
              class="tx-btn primary"
              data-track="shrink recommended"
              title={`${rec.label} — ${rec.detail}`}
              onClick={() => actions.runTransform(f.key, rec.id)}
            >
              <Icon name="shrink" size={11} /> Shrink ~{compactBytes(rec.estimatedBytes)}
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
          <span class="tx-label">Shrinking{pct !== null ? ` ${pct}%` : '…'}</span>
          {actions && (
            <button class="tx-btn" data-track="cancel shrink" onClick={() => actions.cancelTransform(f.key)}>
              Cancel
            </button>
          )}
          {pct !== null && (
            <span class="tx-prog" role="progressbar" aria-label={`Shrinking ${displayNameOf(f)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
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
                ? `✓ ${compactBytes(tx.result.size)}`
                : `${compactBytes(f.file.size)} → ${compactBytes(tx.result.size)}`
              : `Still ${compactBytes(tx.result.size)}`}
          </span>
          {actions && hasOpts && (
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
  // Of what goes up: a photo made progressive is smaller than the file attached.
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
    // One URL per photo, shared with the message it becomes (sentcopies.ts): that one draws it under its own at once.
    const shown = files.filter((f) => /^(image|video)\//.test(f.type));
    setUrls(files.map((f) => (shown.includes(f) ? urlOf(f.blob) : null)));
    return () => shown.forEach((f) => release(f.blob));
  }, [files.length, tempId]);
  const states = jobs.map(fileState);
  const online = connected.value;
  // Read while the hub can still be asked: the line needs the setting once the link is gone.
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
