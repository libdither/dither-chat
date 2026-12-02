/**
 * Client-side state, local media pre-probe, and hub API helpers for shrinking oversized uploads
 * (docs/uploads.md "Shrinking files on the hub").
 *
 * Kept pure apart from the hub fetch calls and the DOM `<video>`/`<audio>` metadata probe so the
 * local estimator and transformable-file detection are unit-tested without a browser.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { formatLimitMb } from '@dither-chat/protocol';
import { api } from './api.ts';
import { eventHooks } from './store.ts';

/** Files over this size are probed locally first and wait for an explicit click before uploading raw bytes. */
export const PRE_PROBE_BYTES = 50 * 1024 * 1024;

const VIDEO_MIN_KBPS = 150;
const AUDIO_MIN_KBPS = 24;
const VIDEO_MAX_DURATION_S = 60 * 60;

export type TransformKind = 'image' | 'video' | 'audio';

/** Hub-reported tool availability, fetched lazily the first time an oversized file is attached. */
const transformTools = signal<P.UploadTransformTools | null>(null);
let toolsReq: Promise<P.UploadTransformTools> | null = null;

/** Live transform jobs keyed by jobId, updated from socket `{ t: 'uploadTransform', job }` events. */
export const transformJobs = signal<ReadonlyMap<string, P.UploadTransformJob>>(new Map());

/** Records a transform job update from the hub socket or HTTP response. */
export function applyUploadTransform(job: P.UploadTransformJob) {
  const next = new Map(transformJobs.value);
  next.set(job.jobId, job);
  transformJobs.value = next;
}

eventHooks.add((ev) => {
  if (ev.t === 'uploadTransform') applyUploadTransform(ev.job);
});

/** Fetches hub transform tool availability once per session (falls back to all-false on error). */
export function ensureTransformTools(): Promise<P.UploadTransformTools> {
  if (transformTools.value) return Promise.resolve(transformTools.value);
  if (!toolsReq) {
    toolsReq = api<P.UploadTransformTools>('/api/uploads/tools')
      .then((t) => {
        transformTools.value = t;
        return t;
      })
      .catch(() => {
        toolsReq = null;
        return { image: false, video: false, audio: false };
      });
  }
  return toolsReq;
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/avif', 'image/bmp', 'image/tiff', 'image/jxl']);
const IMAGE_EXT = /\.(jpe?g|png|webp|heic|heif|avif|bmp|tiff?|jxl)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi|3gp|ts|mts|gif)$/i;
const AUDIO_EXT = /\.(wav|flac|mp3|m4a|aac|ogg|opus|aiff?|wma)$/i;

/**
 * Classifies a file into a transformable media family, or null when the hub cannot shrink it
 * (e.g. archives, PDFs, or when the required hub tool is explicitly unavailable).
 */
export function transformKindOf(file: { type?: string; name?: string }, tools?: P.UploadTransformTools | null): TransformKind | null {
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const name = file.name || '';
  if (mime === 'image/gif' || /\.gif$/i.test(name)) {
    return tools && !tools.video ? null : 'video';
  }
  if (IMAGE_MIMES.has(mime) || (!mime && IMAGE_EXT.test(name)) || (mime === 'application/octet-stream' && IMAGE_EXT.test(name))) {
    return tools && !tools.image ? null : 'image';
  }
  if (mime.startsWith('video/') || VIDEO_EXT.test(name)) {
    return tools && !tools.video ? null : 'video';
  }
  if (mime.startsWith('audio/') || AUDIO_EXT.test(name)) {
    return tools && !tools.audio ? null : 'audio';
  }
  return null;
}

/** Whether the browser can display a hub-transformed upload directly as an inline image or video. */
export function isPreviewableMime(mime: string): 'image' | 'video' | null {
  const m = mime.toLowerCase().split(';')[0].trim();
  if (m === 'image/jpeg' || m === 'image/png' || m === 'image/webp' || m === 'image/gif' || m === 'image/avif') return 'image';
  if (m === 'video/mp4' || m === 'video/webm' || m === 'video/quicktime') return 'video';
  return null;
}

export const uploadFileUrl = (id: string) => `/api/uploads/${encodeURIComponent(id)}/file`;

interface LocalMediaMeta {
  duration?: number;
  width?: number;
  height?: number;
}

interface LocalFitEstimate {
  canFit: boolean;
  summary: string;
  reason?: string;
}

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : m > 0 ? `${m}m ${r}s` : `${s}s`;
}

/**
 * Pure local pre-check for large files (>50 MB) before uploading a single byte to the hub.
 * Mirrors the hub's honest quality floors so an impossibly long video is flagged immediately.
 */
export function estimateLocalFit(kind: TransformKind, _size: number, targetBytes: number, meta?: LocalMediaMeta): LocalFitEstimate {
  const lim = formatLimitMb(targetBytes);
  if (kind === 'image') {
    return { canFit: true, summary: `Shrink to fit ${lim}` };
  }
  const dur = meta?.duration;
  if (!dur || !Number.isFinite(dur) || dur <= 0) {
    return { canFit: true, summary: `Upload to check shrink options for ${lim}` };
  }
  if (kind === 'video') {
    if (dur > VIDEO_MAX_DURATION_S) {
      return {
        canFit: false,
        summary: `Too long (${fmtDuration(dur)})`,
        reason: `Too long (${fmtDuration(dur)}) to shrink on the hub — trim it first`,
      };
    }
    const budgetKbps = Math.floor((targetBytes * 0.92 * 8) / (dur * 1000));
    const audioKbps = budgetKbps >= 500 ? 64 : budgetKbps >= 250 ? 48 : 0;
    const videoKbps = budgetKbps - audioKbps;
    if (videoKbps < VIDEO_MIN_KBPS) {
      return {
        canFit: false,
        summary: `Too long for ${lim}`,
        reason: `Too long (${fmtDuration(dur)}) to fit in ${lim} without becoming unwatchable — trim it first`,
      };
    }
    const shortEdge = meta?.width && meta?.height ? Math.min(meta.width, meta.height) : 1080;
    const h = Math.min(shortEdge, videoKbps >= 2200 ? 1080 : videoKbps >= 900 ? 720 : videoKbps >= 400 ? 480 : 360);
    return { canFit: true, summary: `~${h}p (${fmtDuration(dur)}) to fit ${lim}` };
  }
  const budgetKbps = Math.floor((targetBytes * 0.92 * 8) / (dur * 1000));
  if (budgetKbps < AUDIO_MIN_KBPS) {
    return {
      canFit: false,
      summary: `Too long for ${lim}`,
      reason: `Audio is too long (${fmtDuration(dur)}) to fit in ${lim}`,
    };
  }
  const kbps = Math.min(128, Math.max(AUDIO_MIN_KBPS, budgetKbps));
  return { canFit: true, summary: `~${kbps} kbps (${fmtDuration(dur)}) to fit ${lim}` };
}

/** Reads duration & dimensions locally in the browser without uploading bytes (bounded to 3 s). */
export function probeLocalMedia(file: File, kind: 'video' | 'audio'): Promise<LocalMediaMeta> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return Promise.resolve({});
  return new Promise((resolve) => {
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (meta: LocalMediaMeta) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      el.removeAttribute('src');
      el.load();
      URL.revokeObjectURL(url);
      resolve(meta);
    };
    const timer = setTimeout(() => finish({}), 3000);
    el.preload = 'metadata';
    el.muted = true;
    el.onloadedmetadata = () => {
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
      const v = el as HTMLVideoElement;
      const width = kind === 'video' && v.videoWidth > 0 ? v.videoWidth : undefined;
      const height = kind === 'video' && v.videoHeight > 0 ? v.videoHeight : undefined;
      finish({ duration, width, height });
    };
    el.onerror = () => finish({});
    el.src = url;
  });
}

interface TargetParams {
  conversationId?: string;
  accountId?: string;
  targetBytes?: number;
}

export function fetchUploadOptions(uploadId: string, params: TargetParams): Promise<P.UploadOptionsView> {
  return api<P.UploadOptionsView>(`/api/uploads/${encodeURIComponent(uploadId)}/options`, { body: params });
}

export async function startUploadTransform(uploadId: string, optionId: string, params: TargetParams): Promise<P.UploadTransformJob> {
  const job = await api<P.UploadTransformJob>(`/api/uploads/${encodeURIComponent(uploadId)}/transform`, {
    body: { optionId, ...params },
  });
  applyUploadTransform(job);
  return job;
}

/** Checks a job's state on the hub (e.g. after reconnect); returns null when the job is gone (404 / hub restart). */
export async function pollUploadTransform(jobId: string): Promise<P.UploadTransformJob | null> {
  try {
    const job = await api<P.UploadTransformJob>(`/api/uploads/transforms/${encodeURIComponent(jobId)}`);
    applyUploadTransform(job);
    return job;
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

export function cancelUploadTransform(jobId: string): Promise<void> {
  return api(`/api/uploads/transforms/${encodeURIComponent(jobId)}`, { method: 'DELETE' }).then(
    () => {},
    () => {},
  );
}
