/**
 * Hub-side upload inspection and media transformation (docs/uploads.md "Shrinking files on the hub"): when an uploaded
 * file is over a network's limit, the hub inspects its bytes and offers concrete compression / transcoding options,
 * running them asynchronously as tracked jobs whose outputs are first-class uploads.
 */
import type { AttachmentKind } from './ontology.ts';

/** Which media/file transformation backends are available on this hub. */
export interface UploadTransformTools {
  image: boolean;
  video: boolean;
  audio: boolean;
  /** Built-in lossless ZIP fallback for non-media files (always true on hubs supporting zip). */
  zip?: boolean;
}

/** One concrete transformation option the hub can run on an upload. */
export interface TransformOption {
  id: string;
  /** Short button label ("Convert to JPEG", "720p MP4", "Opus 96k"). */
  label: string;
  /** Plain description of what changes ("2048×1536 · JPEG q82 · metadata stripped"). */
  detail: string;
  /** Output MIME type. */
  mime: string;
  /** Resulting file name ("clip.mov" -> "clip.mp4"). */
  name: string;
  /** Rough estimated output size in bytes (verified by stat after running). */
  estimatedBytes: number;
  /** Whether the estimate is expected to fit under targetBytes. */
  fitsLimit: boolean;
  /** Highlighted default option. */
  recommended?: boolean;
  /** Plain quality warning when the bitrate or scale is tight. */
  warning?: string;
  /** Planned output dimensions when known. */
  width?: number;
  height?: number;
}

/** Answer to POST /api/uploads/:id/options. */
export interface UploadOptionsView {
  uploadId: string;
  size: number;
  targetBytes: number;
  /** True when the upload already fits within targetBytes. */
  fits: boolean;
  /** True when at least one available option is expected to fit within targetBytes. */
  canFit: boolean;
  /** Media properties sniffed from the file's bytes (never trusting client MIME). */
  detected: {
    mime: string;
    kind: AttachmentKind;
    width?: number;
    height?: number;
    duration?: number;
    animated?: boolean;
  };
  tools: UploadTransformTools;
  /** Plain explanation when the file does not fit and cannot be cleanly compressed to fit. */
  reason?: string;
  /** Up to 3 options, best quality first. */
  options: TransformOption[];
}

/** Resulting first-class upload produced by a finished transform job. */
export interface UploadTransformResult {
  id: string;
  name: string;
  mime: string;
  size: number;
  from: string;
  /** True when the verified output file size is at or under the requested targetBytes. */
  fitsLimit: boolean;
  width?: number;
  height?: number;
  duration?: number;
}

/** State of an async hub transform job (POST /api/uploads/:id/transform, GET /api/uploads/transforms/:jobId, live event). */
export interface UploadTransformJob {
  jobId: string;
  uploadId: string;
  optionId: string;
  label: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  /** 0..1 when known (e.g. ffmpeg progress), else null. */
  progress: number | null;
  result?: UploadTransformResult;
  error?: string;
}
