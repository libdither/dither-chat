/**
 * Hub-side upload inspection and media transformation (docs/uploads.md "Shrinking files on the hub").
 *
 * When a file exceeds a network's limit, the hub sniffs its bytes (fileinfo.ts) and probes media streams (ffprobe),
 * plans up to 3 concrete compression/transcoding options with honest quality floors, and runs chosen transforms
 * asynchronously with concurrency caps, nice priority, progress broadcasts, and process-group cancellation. Outputs
 * are adopted as first-class uploads (uploads.ts adoptFile) linked to the original via `from`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createDeflateRaw } from 'node:zlib';
import type * as P from '@dither-chat/protocol';
import { attachmentKind, formatLimitMb } from '@dither-chat/protocol';
import { analyze, fileSource } from './fileinfo.ts';
import type { Uploads } from './uploads.ts';

// ------------------------------------------------------------------ tool discovery

interface MediaTools {
  ffmpeg: string | null;
  ffprobe: string | null;
  magick: string | null;
}

const FALLBACK_BINS = ['/run/current-system/sw/bin', '/usr/bin', '/usr/local/bin'];

function findBin(name: string, envVar: string): string | null {
  const fromEnv = process.env[envVar];
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const onPath = Bun.which(name);
  if (onPath) return onPath;
  for (const dir of FALLBACK_BINS) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Discovers ffmpeg, ffprobe and ImageMagick (magick). DITHER_TRANSFORMS=0 disables all tools. */
export function findMediaTools(): MediaTools {
  if (process.env.DITHER_TRANSFORMS === '0') return { ffmpeg: null, ffprobe: null, magick: null };
  return {
    ffmpeg: findBin('ffmpeg', 'DITHER_FFMPEG'),
    ffprobe: findBin('ffprobe', 'DITHER_FFPROBE'),
    magick: findBin('magick', 'DITHER_MAGICK'),
  };
}

function toolAvailability(t: MediaTools): P.UploadTransformTools {
  return {
    image: !!t.magick,
    video: !!(t.ffmpeg && t.ffprobe),
    audio: !!(t.ffmpeg && t.ffprobe),
    zip: true,
  };
}

// ------------------------------------------------------------------ pure planning

interface MediaProbe {
  name: string;
  size: number;
  mime: string;
  kind: P.AttachmentKind;
  width?: number;
  height?: number;
  duration?: number;
  fps?: number;
  hasAudio?: boolean;
  audioBitrate?: number;
  hasAlpha?: boolean;
  animated?: boolean;
}

type TransformRecipe =
  | { kind: 'image'; inputMime: string; format: 'jpeg' | 'webp'; quality: number; maxDim?: number; flattenAlpha?: boolean; outName: string; outMime: string }
  | { kind: 'video'; maxHeight: number; maxFps: number; videoKbps: number; audioKbps: number; dropAudio: boolean; fromGif?: boolean; outName: string; outMime: string }
  | { kind: 'audio'; codec: 'opus' | 'aac'; bitrateKbps: number; outName: string; outMime: string }
  | { kind: 'zip'; entryName: string; outName: string; outMime: 'application/zip' };

interface PlannedOption {
  option: P.TransformOption;
  recipe: TransformRecipe;
}

interface TransformPlan {
  fits: boolean;
  canFit: boolean;
  reason?: string;
  items: PlannedOption[];
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/avif', 'image/bmp', 'image/tiff', 'image/jxl']);
const ALREADY_COMPRESSED_MIMES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/zstd',
  'application/x-xz',
  'application/x-bzip2',
  'application/epub+zip',
  'application/java-archive',
  'application/vnd.android.package-archive',
  'font/woff2',
]);
const ALREADY_COMPRESSED_EXT = /\.(zip|gz|tgz|7z|rar|zst|xz|bz2|br|lz4|docx|xlsx|pptx|odt|ods|odp|epub|jar|apk|ipa|dmg|woff2)$/i;
const VIDEO_MIN_KBPS = 150;
const AUDIO_MIN_KBPS = 24;
/** Refuse video transcodes longer than 60 minutes to protect hub CPU/disk. */
const VIDEO_MAX_DURATION_S = 60 * 60;

/** Replaces the file extension cleanly ("clip.mov" -> "clip.mp4", "photo" -> "photo.jpg"). */
export function replaceExt(name: string, ext: string): string {
  const clean = name.trim() || 'file';
  const stripped = clean.replace(/\.[a-z0-9]{1,8}$/i, '');
  return `${stripped || 'file'}.${ext}`;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}` : `${m}:${String(rem).padStart(2, '0')}`;
}

function scaledDims(w: number | undefined, h: number | undefined, maxDim?: number): { width?: number; height?: number } {
  if (!w || !h) return {};
  if (!maxDim || Math.max(w, h) <= maxDim) return { width: w, height: h };
  const s = maxDim / Math.max(w, h);
  return { width: Math.max(2, Math.round((w * s) / 2) * 2), height: Math.max(2, Math.round((h * s) / 2) * 2) };
}

function videoScaledDims(w: number | undefined, h: number | undefined, maxShort: number): { width?: number; height?: number } {
  if (!w || !h) return {};
  const short = Math.min(w, h);
  if (short <= maxShort) return { width: Math.max(2, Math.floor(w / 2) * 2), height: Math.max(2, Math.floor(h / 2) * 2) };
  const s = maxShort / short;
  return { width: Math.max(2, Math.round((w * s) / 2) * 2), height: Math.max(2, Math.round((h * s) / 2) * 2) };
}

/** Rough estimated bytes for a re-encoded image, bounded below original size. */
function estimateImageBytes(probe: MediaProbe, format: 'jpeg' | 'webp', quality: number, maxDim?: number): number {
  const dims = scaledDims(probe.width, probe.height, maxDim);
  const px = dims.width && dims.height ? dims.width * dims.height : null;
  if (px) {
    // Typical photographic bits-per-pixel: JPEG q85 ~1.8 bpp, q75 ~1.1 bpp; WebP ~25% smaller.
    const qFactor = Math.pow(Math.max(40, quality) / 85, 2.2);
    const baseBpp = format === 'webp' ? 1.35 : 1.85;
    const est = Math.round((px * baseBpp * qFactor) / 8);
    return Math.max(16 * 1024, Math.min(probe.size, est));
  }
  const ratio = format === 'webp' ? 0.3 : probe.mime === 'image/jpeg' ? (quality / 100) * 0.65 : 0.25;
  return Math.max(16 * 1024, Math.round(probe.size * ratio));
}

function planImages(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (!tools.image) {
    return { fits: false, canFit: false, reason: 'Image compression tools (ImageMagick) are not installed on this hub', items: [] };
  }
  const items: PlannedOption[] = [];
  const longEdge = probe.width && probe.height ? Math.max(probe.width, probe.height) : 0;
  const isJpeg = probe.mime === 'image/jpeg';
  const keepAlpha = !!probe.hasAlpha;

  const push = (id: string, label: string, format: 'jpeg' | 'webp', quality: number, maxDim?: number, flattenAlpha?: boolean) => {
    const dims = scaledDims(probe.width, probe.height, maxDim);
    const estimatedBytes = estimateImageBytes(probe, format, quality, maxDim);
    const ext = format === 'webp' ? 'webp' : 'jpg';
    const outMime = format === 'webp' ? 'image/webp' : 'image/jpeg';
    const outName = replaceExt(probe.name, ext);
    const parts = [
      dims.width && dims.height ? `${dims.width}×${dims.height}` : maxDim ? `≤${maxDim}px` : 'full size',
      `${format === 'webp' ? 'WebP' : 'JPEG'} q${quality}`,
      ...(flattenAlpha ? ['white background'] : []),
      'metadata stripped',
    ];
    items.push({
      option: {
        id,
        label,
        detail: parts.join(' · '),
        mime: outMime,
        name: outName,
        estimatedBytes,
        fitsLimit: estimatedBytes <= targetBytes,
        ...(dims.width ? { width: dims.width, height: dims.height } : {}),
      },
      recipe: { kind: 'image', inputMime: probe.mime, format, quality, maxDim, flattenAlpha, outName, outMime },
    });
  };

  if (keepAlpha) {
    push('img-webp-full', 'Convert to WebP', 'webp', 84);
    if (!longEdge || longEdge > 2048) push('img-webp-2048', 'Resize to 2048px (WebP)', 'webp', 80, 2048);
    else if (longEdge > 1440) push('img-webp-1440', 'Resize to 1440px (WebP)', 'webp', 78, 1440);
    push('img-jpg-compact', 'Compact JPEG', 'jpeg', 78, longEdge && longEdge < 1600 ? undefined : 1600, true);
  } else if (!isJpeg) {
    push('img-jpg-full', 'Convert to JPEG', 'jpeg', 85);
    if (!longEdge || longEdge > 2048) push('img-jpg-2048', 'Resize to 2048px', 'jpeg', 82, 2048);
    else if (longEdge > 1600) push('img-jpg-1600', 'Resize to 1600px', 'jpeg', 80, 1600);
    push('img-jpg-1280', 'Compact (1280px)', 'jpeg', 75, 1280);
  } else {
    push('img-jpg-recompress', 'Recompress JPEG', 'jpeg', 78);
    if (!longEdge || longEdge > 2048) push('img-jpg-2048', 'Resize to 2048px', 'jpeg', 80, 2048);
    else if (longEdge > 1600) push('img-jpg-1600', 'Resize to 1600px', 'jpeg', 78, 1600);
    push('img-jpg-1280', 'Compact (1280px)', 'jpeg', 74, 1280);
  }

  const trimmed = items.slice(0, 3);
  // If none of the standard presets is estimated to fit a tight custom targetBytes, tailor the 3rd option to targetBytes.
  if (!trimmed.some((x) => x.option.fitsLimit) && targetBytes >= 100 * 1024 && trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    const ratio = targetBytes / Math.max(1, last.option.estimatedBytes);
    const baseDim = last.recipe.kind === 'image' ? (last.recipe.maxDim ?? (longEdge || 1600)) : 1280;
    const fitDim = Math.max(480, Math.round(baseDim * Math.min(0.9, Math.max(0.35, Math.sqrt(ratio) * 0.94))));
    const fitQ = Math.max(52, Math.min(78, Math.round(62 + ratio * 18)));
    const fmt = keepAlpha ? 'webp' : 'jpeg';
    items.length = 0;
    push('img-fit', `Fit ${formatLimitMb(targetBytes)}`, fmt, fitQ, fitDim, false);
    if (items[0]) {
      items[0].option.fitsLimit = true;
      trimmed[trimmed.length - 1] = items[0];
    }
  }
  const rec = trimmed.find((x) => x.option.fitsLimit) ?? trimmed[trimmed.length - 1];
  if (rec) rec.option.recommended = true;
  const canFit = trimmed.some((x) => x.option.fitsLimit) || targetBytes >= 100 * 1024;
  return { fits: false, canFit, items: trimmed };
}

function planGifToMp4(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (!tools.video) {
    return { fits: false, canFit: false, reason: 'Video tools (ffmpeg) are not installed on this hub', items: [] };
  }
  const dur = Math.max(1, probe.duration ?? 5);
  const totalKbps = Math.floor((targetBytes * 0.9 * 8) / dur / 1000);
  const videoKbps = Math.min(2500, Math.max(VIDEO_MIN_KBPS, totalKbps));
  if (totalKbps < VIDEO_MIN_KBPS) {
    return { fits: false, canFit: false, reason: `At ${formatDuration(dur)}, this animation is too long to fit cleanly in ${formatLimitMb(targetBytes)}`, items: [] };
  }
  const maxHeight = Math.min(probe.height ?? 720, videoKbps >= 900 ? 720 : 480);
  const dims = videoScaledDims(probe.width, probe.height, maxHeight);
  const outName = replaceExt(probe.name, 'mp4');
  const est = Math.min(probe.size, Math.round((videoKbps * 1000 * dur) / 8 / 0.92));
  return {
    fits: false,
    canFit: true,
    items: [
      {
        option: {
          id: 'gif-mp4',
          label: 'Convert GIF to MP4',
          detail: `${dims.width && dims.height ? `${dims.width}×${dims.height} · ` : ''}H.264 MP4`,
          mime: 'video/mp4',
          name: outName,
          estimatedBytes: est,
          fitsLimit: est <= targetBytes,
          recommended: true,
          ...(dims.width ? { width: dims.width, height: dims.height } : {}),
        },
        recipe: { kind: 'video', maxHeight, maxFps: 30, videoKbps, audioKbps: 0, dropAudio: true, fromGif: true, outName, outMime: 'video/mp4' },
      },
    ],
  };
}

function pickVideoProfile(videoKbps: number, srcHeight?: number, srcFps?: number): { maxHeight: number; maxFps: number; warning?: string } {
  const capH = (h: number) => (srcHeight && srcHeight > 0 ? Math.min(srcHeight, h) : h);
  const capFps = (f: number) => (srcFps && srcFps > 0 ? Math.min(Math.round(srcFps), f) : f);
  if (videoKbps >= 4500) return { maxHeight: capH(1080), maxFps: capFps(60) };
  if (videoKbps >= 2200) return { maxHeight: capH(1080), maxFps: capFps(30) };
  if (videoKbps >= 850) return { maxHeight: capH(720), maxFps: capFps(30) };
  if (videoKbps >= 350) return { maxHeight: capH(480), maxFps: capFps(30) };
  return { maxHeight: capH(360), maxFps: capFps(24), warning: 'Low bitrate — video may look soft' };
}

function planVideo(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (!tools.video) {
    return { fits: false, canFit: false, reason: 'Video compression tools (ffmpeg) are not installed on this hub', items: [] };
  }
  const dur = probe.duration;
  if (!dur || !Number.isFinite(dur) || dur <= 0) {
    return { fits: false, canFit: false, reason: 'Could not read video duration to plan compression', items: [] };
  }
  if (dur > VIDEO_MAX_DURATION_S) {
    return { fits: false, canFit: false, reason: `Videos longer than ${VIDEO_MAX_DURATION_S / 60} minutes cannot be compressed on the hub`, items: [] };
  }
  const hasAudio = probe.hasAudio !== false;
  // 10% headroom for MP4 muxing overhead + rate-control variance.
  const totalKbps = Math.floor((targetBytes * 0.9 * 8) / dur / 1000);
  const audioKbps = !hasAudio ? 0 : totalKbps >= 1200 ? 128 : totalKbps >= 600 ? 96 : 64;
  const videoKbps = totalKbps - audioKbps;
  if (videoKbps < VIDEO_MIN_KBPS) {
    return {
      fits: false,
      canFit: false,
      reason: `At ${formatDuration(dur)}, this video is too long to fit cleanly in ${formatLimitMb(targetBytes)}`,
      items: [],
    };
  }
  const outName = replaceExt(probe.name, 'mp4');
  const items: PlannedOption[] = [];

  const srcShort = probe.width && probe.height ? Math.min(probe.width, probe.height) : probe.height;
  const addOption = (id: string, label: string, vKbps: number, aKbps: number, dropAudio: boolean, recommended?: boolean) => {
    const prof = pickVideoProfile(vKbps, srcShort, probe.fps);
    const dims = videoScaledDims(probe.width, probe.height, prof.maxHeight);
    const est = Math.min(probe.size, Math.round(((vKbps + aKbps) * 1000 * dur) / 8 / 0.92));
    const outShort = dims.width && dims.height ? Math.min(dims.width, dims.height) : prof.maxHeight;
    const detailParts = [
      `${outShort}p`,
      `${prof.maxFps}fps`,
      'H.264 MP4',
      dropAudio ? 'no audio' : hasAudio ? `${aKbps}k audio` : 'no audio',
    ];
    items.push({
      option: {
        id,
        label,
        detail: detailParts.join(' · '),
        mime: 'video/mp4',
        name: outName,
        estimatedBytes: est,
        fitsLimit: est <= targetBytes,
        ...(recommended ? { recommended: true } : {}),
        ...(prof.warning ? { warning: prof.warning } : {}),
        ...(dims.width ? { width: dims.width, height: dims.height } : {}),
      },
      recipe: { kind: 'video', maxHeight: prof.maxHeight, maxFps: prof.maxFps, videoKbps: vKbps, audioKbps: dropAudio ? 0 : aKbps, dropAudio, outName, outMime: 'video/mp4' },
    });
  };

  const mainProf = pickVideoProfile(videoKbps, srcShort, probe.fps);
  addOption('vid-fit', `Fit ${formatLimitMb(targetBytes)} (${mainProf.maxHeight}p)`, videoKbps, audioKbps, !hasAudio, true);

  // Offer a smaller/faster preset one notch down when headroom exists.
  const smallerKbps = Math.floor(videoKbps * 0.55);
  if (smallerKbps >= VIDEO_MIN_KBPS && mainProf.maxHeight > 360) {
    const smProf = pickVideoProfile(smallerKbps, Math.min(srcShort ?? mainProf.maxHeight, mainProf.maxHeight > 720 ? 720 : 480), probe.fps);
    const smAudio = !hasAudio ? 0 : Math.min(audioKbps, 96);
    addOption('vid-smaller', `Smaller (${smProf.maxHeight}p)`, smallerKbps, smAudio, !hasAudio);
  }

  // When bitrate is tight and audio eats a meaningful slice, offer a mute option.
  if (hasAudio && videoKbps < 600 && items.length < 3) {
    const muteKbps = totalKbps;
    const muteProf = pickVideoProfile(muteKbps, srcShort, probe.fps);
    addOption('vid-mute', `Fit without audio (${muteProf.maxHeight}p)`, muteKbps, 0, true);
  }

  return { fits: false, canFit: true, items: items.slice(0, 3) };
}

function planAudio(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (!tools.audio) {
    return { fits: false, canFit: false, reason: 'Audio compression tools (ffmpeg) are not installed on this hub', items: [] };
  }
  const dur = probe.duration;
  if (!dur || !Number.isFinite(dur) || dur <= 0) {
    return { fits: false, canFit: false, reason: 'Could not read audio duration to plan compression', items: [] };
  }
  const maxKbps = Math.floor((targetBytes * 0.92 * 8) / dur / 1000);
  if (maxKbps < AUDIO_MIN_KBPS) {
    return {
      fits: false,
      canFit: false,
      reason: `At ${formatDuration(dur)}, this audio is too long to fit cleanly in ${formatLimitMb(targetBytes)}`,
      items: [],
    };
  }
  const items: PlannedOption[] = [];
  const push = (id: string, label: string, codec: 'opus' | 'aac', kbps: number, recommended?: boolean) => {
    const ext = codec === 'opus' ? 'ogg' : 'm4a';
    const outMime = codec === 'opus' ? 'audio/ogg' : 'audio/mp4';
    const outName = replaceExt(probe.name, ext);
    const est = Math.min(probe.size, Math.round((kbps * 1000 * dur) / 8 / 0.94));
    items.push({
      option: {
        id,
        label,
        detail: `${codec === 'opus' ? 'Opus' : 'AAC'} · ${kbps} kbps`,
        mime: outMime,
        name: outName,
        estimatedBytes: est,
        fitsLimit: est <= targetBytes,
        ...(recommended ? { recommended: true } : {}),
        ...(kbps < 48 ? { warning: 'Low bitrate — audio may sound thin' } : {}),
      },
      recipe: { kind: 'audio', codec, bitrateKbps: kbps, outName, outMime },
    });
  };
  const topOpus = Math.min(128, maxKbps);
  push('aud-opus', `Opus (${topOpus}k)`, 'opus', topOpus, true);
  const topAac = Math.min(128, maxKbps);
  push('aud-aac', `AAC (${topAac}k)`, 'aac', topAac);
  if (maxKbps >= 80) push('aud-opus-compact', 'Compact Opus (64k)', 'opus', 64);
  return { fits: false, canFit: true, items: items.slice(0, 3) };
}

function planZip(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (tools.zip === false) {
    return { fits: false, canFit: false, reason: `This file type (${probe.mime}) cannot be automatically compressed on the hub`, items: [] };
  }
  if (ALREADY_COMPRESSED_MIMES.has(probe.mime) || ALREADY_COMPRESSED_EXT.test(probe.name)) {
    return {
      fits: false,
      canFit: false,
      reason: `This file is already compressed (${probe.mime}) and cannot be shrunk further`,
      items: [],
    };
  }
  const entryName = (probe.name.trim() || 'file').replace(/[\\/]/g, '_');
  const outName = `${entryName}.zip`;
  // Lossless deflate ratio varies wildly by file contents; verify exact size after zipping.
  const texty = /^text\/|json|xml|csv|svg|javascript|sql|yaml|toml/i.test(probe.mime) || /\.(csv|json|txt|log|xml|svg|sql|md|html|css|js|ts|yaml|yml|tar)$/i.test(entryName);
  const est = Math.max(256, Math.round(probe.size * (texty ? 0.25 : 0.72)));
  return {
    fits: false,
    canFit: true,
    items: [
      {
        option: {
          id: 'zip-lossless',
          label: 'Compress to ZIP',
          detail: `Lossless deflate · ${outName}`,
          mime: 'application/zip',
          name: outName,
          estimatedBytes: est,
          fitsLimit: est <= targetBytes,
          recommended: true,
        },
        recipe: { kind: 'zip', entryName, outName, outMime: 'application/zip' },
      },
    ],
  };
}

/** Pure planner: turns a probed media file + target byte limit into concrete transform options. */
export function planTransformOptions(probe: MediaProbe, targetBytes: number, tools: P.UploadTransformTools): TransformPlan {
  if (probe.size <= targetBytes) {
    return { fits: true, canFit: true, items: [] };
  }
  if (probe.mime === 'image/gif') {
    if (probe.animated) return planGifToMp4(probe, targetBytes, tools);
    return planImages({ ...probe, mime: 'image/png' }, targetBytes, tools);
  }
  if (IMAGE_MIMES.has(probe.mime)) return planImages(probe, targetBytes, tools);
  if (probe.kind === 'video' || probe.mime.startsWith('video/')) return planVideo(probe, targetBytes, tools);
  if (probe.kind === 'audio' || probe.mime.startsWith('audio/')) return planAudio(probe, targetBytes, tools);
  return planZip(probe, targetBytes, tools);
}

// ------------------------------------------------------------------ probing

interface RunningProc {
  child: ChildProcess;
  kill: () => void;
}

function spawnDetached(argv: string[], opts: { nice?: boolean; onStdout?: (chunk: string) => void } = {}): { proc: RunningProc; done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
  const nice = opts.nice ? Bun.which('nice') : null;
  const cmd = nice ? nice : argv[0];
  const args = nice ? ['-n', '15', ...argv] : argv.slice(1);
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (s: string) => {
    stdout += s;
    opts.onStdout?.(s);
  });
  child.stderr?.on('data', (s: string) => {
    if (stderr.length < 16_384) stderr += s;
  });
  const kill = () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }
  };
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr || err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { proc: { child, kill }, done };
}

function parseFps(rate: unknown): number | undefined {
  if (typeof rate !== 'string' || !rate.includes('/')) return undefined;
  const [n, d] = rate.split('/').map(Number);
  if (!n || !d || !Number.isFinite(n / d)) return undefined;
  return n / d;
}

/** Sniffs bytes with fileinfo and enriches video/audio/GIF/alpha metadata via ffprobe/magick when available. */
export async function probeUploadFile(path: string, name: string, claimedMime: string, tools: MediaTools): Promise<MediaProbe> {
  const info = await analyze(fileSource(path), { name, mime: claimedMime });
  const mime = info.mime;
  const kind = attachmentKind(mime);
  const probe: MediaProbe = {
    name,
    size: info.size,
    mime,
    kind,
    ...(info.width ? { width: info.width } : {}),
    ...(info.height ? { height: info.height } : {}),
    ...(info.duration ? { duration: info.duration } : {}),
  };

  // Detect alpha on PNG/WebP or animation on GIF quickly via ffprobe/magick if needed.
  if (tools.ffprobe && (kind === 'video' || kind === 'audio' || mime === 'image/gif')) {
    const { proc, done } = spawnDetached([
      tools.ffprobe,
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      '-protocol_whitelist',
      'file',
      path,
    ]);
    const timer = setTimeout(() => proc.kill(), 15_000);
    const res = await done.finally(() => clearTimeout(timer));
    if (res.code === 0) {
      try {
        const j = JSON.parse(res.stdout) as { format?: { duration?: string }; streams?: any[] };
        const streams = Array.isArray(j.streams) ? j.streams : [];
        const v = streams.find((s) => s.codec_type === 'video');
        const a = streams.find((s) => s.codec_type === 'audio');
        const dur = Number(j.format?.duration ?? v?.duration ?? a?.duration);
        if (Number.isFinite(dur) && dur > 0) probe.duration = dur;
        if (v) {
          const w = Number(v.width);
          const h = Number(v.height);
          // Account for 90/270-degree rotation metadata so planned output dimensions match visual orientation.
          const rot = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180;
          if (w > 0 && h > 0) {
            probe.width = rot === 90 ? h : w;
            probe.height = rot === 90 ? w : h;
          }
          const fps = parseFps(v.avg_frame_rate) ?? parseFps(v.r_frame_rate);
          if (fps && fps > 0 && fps < 240) probe.fps = fps;
          if (mime === 'image/gif') {
            const frames = Number(v.nb_frames);
            probe.animated = (Number.isFinite(frames) && frames > 1) || (probe.duration !== undefined && probe.duration > 0.1);
          }
        }
        probe.hasAudio = !!a;
        const abr = Number(a?.bit_rate);
        if (Number.isFinite(abr) && abr > 0) probe.audioBitrate = abr;
      } catch {}
    }
  }

  if (tools.magick && (mime === 'image/png' || mime === 'image/webp')) {
    const coder = magickCoder(mime);
    if (coder) {
      const { proc, done } = spawnDetached([tools.magick, 'identify', '-limit', 'memory', '256MiB', '-limit', 'map', '512MiB', '-format', '%w %h %A\n', `${coder}:${path}[0]`]);
      const timer = setTimeout(() => proc.kill(), 10_000);
      const res = await done.finally(() => clearTimeout(timer));
      if (res.code === 0) {
        const [w, h, alpha] = res.stdout.trim().split(/\s+/);
        if (Number(w) > 0 && Number(h) > 0) {
          probe.width = Number(w);
          probe.height = Number(h);
        }
        probe.hasAlpha = alpha === 'Blend' || alpha === 'True';
      }
    }
  }

  return probe;
}

function magickCoder(mime: string): string | null {
  switch (mime) {
    case 'image/jpeg':
      return 'jpeg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/heic':
      return 'heic';
    case 'image/avif':
      return 'avif';
    case 'image/bmp':
      return 'bmp';
    case 'image/tiff':
      return 'tiff';
    case 'image/jxl':
      return 'jxl';
    default:
      return null;
  }
}

// ------------------------------------------------------------------ concurrency gate

class Gate {
  private active = 0;
  private wait: (() => void)[] = [];
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.max) await new Promise<void>((r) => this.wait.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.wait.shift()?.();
    }
  }
}

// ------------------------------------------------------------------ job manager

interface JobRecord {
  job: P.UploadTransformJob;
  key: string;
  cancelled: boolean;
  activeProc: RunningProc | null;
  createdAt: number;
}

const JOB_KEEP_MS = 30 * 60_000;
const IMAGE_TIMEOUT_MS = 60_000;
const AUDIO_TIMEOUT_MS = 180_000;
const VIDEO_TIMEOUT_MS = 10 * 60_000;

export class TransformManager {
  private jobs = new Map<string, JobRecord>();
  private byKey = new Map<string, string>();
  /** One video encode at a time so x264 never stalls the hub; two image/audio jobs at once. */
  private videoGate = new Gate(1);
  private fastGate = new Gate(2);
  private toolsCache: MediaTools | null = null;
  private workDir: string;

  constructor(
    private uploads: Uploads,
    dataDir: string,
    private opts: {
      tools?: () => MediaTools;
      onUpdate?: (job: P.UploadTransformJob) => void;
      now?: () => number;
    } = {},
  ) {
    this.workDir = join(dataDir, 'uploads-work');
    mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  tools(): MediaTools {
    if (this.opts.tools) return this.opts.tools();
    return (this.toolsCache ??= findMediaTools());
  }

  availability(): P.UploadTransformTools {
    return toolAvailability(this.tools());
  }

  /** Upload ids currently referenced by an active transform job so the upload sweep never deletes them. */
  heldUploads(): Set<string> {
    const out = new Set<string>();
    for (const r of this.jobs.values()) {
      if (r.job.state === 'queued' || r.job.state === 'running') out.add(r.job.uploadId);
    }
    return out;
  }

  private prune() {
    const cutoff = this.now() - JOB_KEEP_MS;
    for (const [id, r] of this.jobs) {
      if (r.job.state !== 'queued' && r.job.state !== 'running' && r.createdAt < cutoff) {
        this.jobs.delete(id);
        if (this.byKey.get(r.key) === id) this.byKey.delete(r.key);
      }
    }
  }

  get(jobId: string): P.UploadTransformJob | null {
    return this.jobs.get(jobId)?.job ?? null;
  }

  cancel(jobId: string): P.UploadTransformJob | null {
    const rec = this.jobs.get(jobId);
    if (!rec) return null;
    if (rec.job.state === 'queued' || rec.job.state === 'running') {
      rec.cancelled = true;
      rec.activeProc?.kill();
      rec.job = { ...rec.job, state: 'cancelled' };
      if (this.byKey.get(rec.key) === jobId) this.byKey.delete(rec.key);
      this.opts.onUpdate?.(rec.job);
    }
    return rec.job;
  }

  stop() {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }

  /** Inspects a completed upload and returns concrete transform options for targetBytes. */
  async options(uploadId: string, targetBytes: number): Promise<{ view: P.UploadOptionsView; plan: TransformPlan; probe: MediaProbe }> {
    const f = this.uploads.file(uploadId);
    if (!f) throw Object.assign(new Error('upload not found or still uploading'), { status: 404 });
    if (!Number.isFinite(targetBytes) || targetBytes <= 0) throw Object.assign(new Error('invalid targetBytes'), { status: 400 });
    const tools = this.tools();
    const avail = toolAvailability(tools);
    const probe = await probeUploadFile(f.path, f.name, f.mime, tools);
    const plan = planTransformOptions(probe, targetBytes, avail);
    const view: P.UploadOptionsView = {
      uploadId,
      size: f.size,
      targetBytes,
      fits: plan.fits,
      canFit: plan.canFit,
      detected: {
        mime: probe.mime,
        kind: probe.kind,
        ...(probe.width ? { width: probe.width } : {}),
        ...(probe.height ? { height: probe.height } : {}),
        ...(probe.duration ? { duration: probe.duration } : {}),
        ...(probe.animated ? { animated: true } : {}),
      },
      tools: avail,
      ...(plan.reason ? { reason: plan.reason } : {}),
      options: plan.items.map((x) => x.option),
    };
    return { view, plan, probe };
  }

  /** Starts (or returns existing deduplicated) async transform job for (uploadId, optionId, targetBytes). */
  async start(uploadId: string, optionId: string, targetBytes: number): Promise<P.UploadTransformJob> {
    this.prune();
    const key = `${uploadId}:${optionId}:${targetBytes}`;
    const existingId = this.byKey.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing && (existing.job.state === 'queued' || existing.job.state === 'running' || existing.job.state === 'done')) {
        // Verify a completed derived upload still exists in the spool.
        if (existing.job.state !== 'done' || (existing.job.result && this.uploads.file(existing.job.result.id))) {
          return existing.job;
        }
      }
    }

    const { plan, probe } = await this.options(uploadId, targetBytes);
    const chosen = plan.items.find((x) => x.option.id === optionId);
    if (!chosen) throw Object.assign(new Error(`unknown transform option: ${optionId}`), { status: 400 });

    const jobId = `tx_${randomBytes(10).toString('hex')}`;
    const rec: JobRecord = {
      job: { jobId, uploadId, optionId, label: chosen.option.label, state: 'queued', progress: null },
      key,
      cancelled: false,
      activeProc: null,
      createdAt: this.now(),
    };
    this.jobs.set(jobId, rec);
    this.byKey.set(key, jobId);
    this.opts.onUpdate?.(rec.job);

    const gate = chosen.recipe.kind === 'video' ? this.videoGate : this.fastGate;
    void gate.run(() => this.execute(rec, probe, chosen.recipe, targetBytes));
    return rec.job;
  }

  private emit(rec: JobRecord, patch: Partial<P.UploadTransformJob>) {
    rec.job = { ...rec.job, ...patch };
    this.opts.onUpdate?.(rec.job);
  }

  private async execute(rec: JobRecord, probe: MediaProbe, recipe: TransformRecipe, targetBytes: number) {
    if (rec.cancelled) return;
    const src = this.uploads.file(rec.job.uploadId);
    if (!src) {
      this.emit(rec, { state: 'failed', error: 'Source upload expired before transform started' });
      return;
    }
    this.uploads.touch([rec.job.uploadId], this.now());
    this.emit(rec, { state: 'running', progress: recipe.kind === 'video' ? 0 : null });

    const scratchDir = join(this.workDir, rec.job.jobId);
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    const touchTimer = setInterval(() => this.uploads.touch([rec.job.uploadId], this.now()), 60_000);

    try {
      let outPath: string;
      if (recipe.kind === 'image') outPath = await this.runImage(rec, src.path, probe, recipe, targetBytes, scratchDir);
      else if (recipe.kind === 'video') outPath = await this.runVideo(rec, src.path, probe, recipe, targetBytes, scratchDir);
      else if (recipe.kind === 'audio') outPath = await this.runAudio(rec, src.path, probe, recipe, targetBytes, scratchDir);
      else outPath = await this.runZip(rec, src.path, recipe, scratchDir);

      if (rec.cancelled) return;
      const outSize = statSync(outPath).size;
      const outProbe = await probeUploadFile(outPath, recipe.outName, recipe.outMime, this.tools()).catch(() => null);
      const adopted = this.uploads.adoptFile(outPath, recipe.outName, recipe.outMime, { from: rec.job.uploadId, now: this.now() });
      this.uploads.touch([rec.job.uploadId, adopted.id], this.now());
      this.emit(rec, {
        state: 'done',
        progress: 1,
        result: {
          id: adopted.id,
          name: adopted.name,
          mime: adopted.mime,
          size: outSize,
          from: rec.job.uploadId,
          fitsLimit: outSize <= targetBytes,
          ...(outProbe?.width ? { width: outProbe.width } : {}),
          ...(outProbe?.height ? { height: outProbe.height } : {}),
          ...(outProbe?.duration ? { duration: outProbe.duration } : {}),
        },
      });
    } catch (e: any) {
      if (rec.cancelled) return;
      if (this.byKey.get(rec.key) === rec.job.jobId) this.byKey.delete(rec.key);
      this.emit(rec, { state: 'failed', error: String(e?.message ?? e) });
    } finally {
      clearInterval(touchTimer);
      rec.activeProc = null;
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  private async runProc(rec: JobRecord, argv: string[], timeoutMs: number, onStdout?: (chunk: string) => void): Promise<{ code: number | null; stderr: string }> {
    if (rec.cancelled) throw new Error('cancelled');
    const { proc, done } = spawnDetached(argv, { nice: true, onStdout });
    rec.activeProc = proc;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const res = await done.finally(() => {
      clearTimeout(timer);
      if (rec.activeProc === proc) rec.activeProc = null;
    });
    if (timedOut) throw new Error('Transform timed out');
    return { code: res.code, stderr: res.stderr };
  }

  private async runImage(
    rec: JobRecord,
    srcPath: string,
    probe: MediaProbe,
    recipe: Extract<TransformRecipe, { kind: 'image' }>,
    targetBytes: number,
    scratchDir: string,
  ): Promise<string> {
    const magick = this.tools().magick;
    if (!magick) throw new Error('ImageMagick is not installed on this hub');
    const coder = magickCoder(recipe.inputMime);
    if (!coder) throw new Error(`Unsupported image format: ${recipe.inputMime}`);
    const ext = recipe.format === 'webp' ? 'webp' : 'jpg';

    const attempt = async (quality: number, maxDim: number | undefined, idx: number) => {
      const outPath = join(scratchDir, `out-${idx}.${ext}`);
      const args = [
        magick,
        '-limit',
        'memory',
        '512MiB',
        '-limit',
        'map',
        '1GiB',
        '-limit',
        'disk',
        '2GiB',
        `${coder}:${srcPath}[0]`,
        '-auto-orient',
      ];
      if (maxDim) args.push('-resize', `${maxDim}x${maxDim}>`);
      if (recipe.flattenAlpha) args.push('-background', 'white', '-alpha', 'remove', '-alpha', 'off');
      args.push('-strip', '-quality', String(quality));
      if (recipe.format === 'jpeg') args.push('-interlace', 'Plane');
      args.push(`${recipe.format}:${outPath}`);
      const r = await this.runProc(rec, args, IMAGE_TIMEOUT_MS);
      if (r.code !== 0 || !existsSync(outPath)) throw new Error(r.stderr.trim().split('\n').pop() || 'Image compression failed');
      return outPath;
    };

    const srcLong = Math.max(probe.width ?? 0, probe.height ?? 0);
    let curQ = recipe.quality;
    let curDim = recipe.maxDim && srcLong > 0 ? Math.min(recipe.maxDim, srcLong) : recipe.maxDim;
    let bestPath = await attempt(curQ, curDim, 1);
    let bestSize = statSync(bestPath).size;
    if (rec.cancelled || bestSize <= targetBytes) return bestPath;

    // Up to two bounded overshoot retries guided by actual output bytes vs targetBytes.
    for (let step = 2; step <= 3 && !rec.cancelled && bestSize > targetBytes; step++) {
      const ratio = targetBytes / bestSize;
      const baseDim = curDim ?? (srcLong > 0 ? srcLong : 2048);
      const nextQ = Math.max(step === 2 ? 55 : 42, curQ - (ratio < 0.5 ? 16 : 10));
      const scale = Math.min(0.88, Math.max(0.35, Math.sqrt(ratio) * 0.94));
      const nextDim = Math.max(320, Math.round(baseDim * scale));
      const nextPath = await attempt(nextQ, nextDim, step);
      const nextSize = statSync(nextPath).size;
      if (nextSize < bestSize) {
        bestPath = nextPath;
        bestSize = nextSize;
      }
      curQ = nextQ;
      curDim = nextDim;
    }
    return bestPath;
  }

  private async runVideo(
    rec: JobRecord,
    srcPath: string,
    probe: MediaProbe,
    recipe: Extract<TransformRecipe, { kind: 'video' }>,
    targetBytes: number,
    scratchDir: string,
  ): Promise<string> {
    const ffmpeg = this.tools().ffmpeg;
    if (!ffmpeg) throw new Error('ffmpeg is not installed on this hub');
    const durUs = Math.max(1, (probe.duration ?? 1) * 1_000_000);
    // Cap the short edge (handles both landscape 16:9 and portrait 9:16) and guarantee even dimensions for yuv420p.
    const filters = [
      `scale='if(gte(iw,ih),-2,min(iw,${recipe.maxHeight}))':'if(gte(iw,ih),min(ih,${recipe.maxHeight}),-2)'`,
      `scale='trunc(iw/2)*2':'trunc(ih/2)*2'`,
    ];
    if (recipe.fromGif || !probe.fps || probe.fps > recipe.maxFps + 0.5) filters.push(`fps=${recipe.maxFps}`);
    filters.push('format=yuv420p');
    const vf = filters.join(',');
    const baseIn = [ffmpeg, '-nostdin', '-protocol_whitelist', 'file', '-y', '-i', srcPath];
    const audioArgs = recipe.dropAudio ? ['-an'] : ['-c:a', 'aac', '-b:a', `${recipe.audioKbps}k`, ...(recipe.audioKbps <= 64 ? ['-ac', '1'] : [])];

    let lastBroadcast = 0;
    const onProgress = (passWeight: number, passOffset: number) => (chunk: string) => {
      const m = chunk.match(/out_time_us=(\d+)/);
      if (!m) return;
      const frac = Math.min(0.99, Number(m[1]) / durUs);
      const total = Math.min(0.99, passOffset + frac * passWeight);
      const now = this.now();
      if (now - lastBroadcast >= 250) {
        lastBroadcast = now;
        this.emit(rec, { progress: Math.round(total * 100) / 100 });
      }
    };

    // Attempt 1: fast capped CRF (avoids bloating compressible clips while keeping peak bitrate bounded).
    const firstOut = join(scratchDir, 'pass-crf.mp4');
    const crfArgs = [
      ...baseIn,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-maxrate',
      `${recipe.videoKbps}k`,
      '-bufsize',
      `${recipe.videoKbps * 2}k`,
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      ...audioArgs,
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      firstOut,
    ];
    const r1 = await this.runProc(rec, crfArgs, VIDEO_TIMEOUT_MS, onProgress(1, 0));
    if (r1.code !== 0 || !existsSync(firstOut)) throw new Error(r1.stderr.trim().split('\n').pop() || 'Video compression failed');
    if (rec.cancelled || statSync(firstOut).size <= targetBytes) return firstOut;

    // Attempt 2: 2-pass average bitrate at 90% of target to hit the cap accurately without truncating.
    const passLog = join(scratchDir, 'ffmpeg2pass');
    const secondOut = join(scratchDir, 'pass-2p.mp4');
    const targetV = Math.max(VIDEO_MIN_KBPS, Math.floor(recipe.videoKbps * 0.9));
    const p1Args = [
      ...baseIn,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${targetV}k`,
      '-maxrate',
      `${Math.round(targetV * 1.15)}k`,
      '-bufsize',
      `${targetV * 2}k`,
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-pass',
      '1',
      '-passlogfile',
      passLog,
      '-an',
      '-f',
      'null',
      '/dev/null',
    ];
    const rp1 = await this.runProc(rec, p1Args, VIDEO_TIMEOUT_MS);
    if (rp1.code !== 0) return firstOut;
    const p2Args = [
      ...baseIn,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${targetV}k`,
      '-maxrate',
      `${Math.round(targetV * 1.15)}k`,
      '-bufsize',
      `${targetV * 2}k`,
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-pass',
      '2',
      '-passlogfile',
      passLog,
      ...audioArgs,
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      secondOut,
    ];
    const rp2 = await this.runProc(rec, p2Args, VIDEO_TIMEOUT_MS, onProgress(0.5, 0.5));
    if (rp2.code !== 0 || !existsSync(secondOut)) return firstOut;
    return statSync(secondOut).size < statSync(firstOut).size ? secondOut : firstOut;
  }

  private async runAudio(
    rec: JobRecord,
    srcPath: string,
    _probe: MediaProbe,
    recipe: Extract<TransformRecipe, { kind: 'audio' }>,
    targetBytes: number,
    scratchDir: string,
  ): Promise<string> {
    const ffmpeg = this.tools().ffmpeg;
    if (!ffmpeg) throw new Error('ffmpeg is not installed on this hub');
    const ext = recipe.codec === 'opus' ? 'ogg' : 'm4a';
    const attempt = async (kbps: number, idx: number) => {
      const outPath = join(scratchDir, `out-${idx}.${ext}`);
      const codecArgs = recipe.codec === 'opus' ? ['-c:a', 'libopus', '-b:a', `${kbps}k`] : ['-c:a', 'aac', '-b:a', `${kbps}k`];
      const args = [ffmpeg, '-nostdin', '-protocol_whitelist', 'file', '-y', '-i', srcPath, '-vn', ...codecArgs, ...(kbps <= 48 ? ['-ac', '1'] : []), outPath];
      const r = await this.runProc(rec, args, AUDIO_TIMEOUT_MS);
      if (r.code !== 0 || !existsSync(outPath)) throw new Error(r.stderr.trim().split('\n').pop() || 'Audio compression failed');
      return outPath;
    };

    const first = await attempt(recipe.bitrateKbps, 1);
    if (rec.cancelled || statSync(first).size <= targetBytes) return first;
    const nextKbps = Math.max(AUDIO_MIN_KBPS, Math.floor(recipe.bitrateKbps * 0.8));
    const second = await attempt(nextKbps, 2);
    return statSync(second).size < statSync(first).size ? second : first;
  }

  /** Streams a single file into a standard PKWARE deflate ZIP archive with zero external binaries. */
  private async runZip(
    rec: JobRecord,
    srcPath: string,
    recipe: Extract<TransformRecipe, { kind: 'zip' }>,
    scratchDir: string,
  ): Promise<string> {
    const outPath = join(scratchDir, 'out.zip');
    const nameBuf = Buffer.from(recipe.entryName, 'utf8');
    // General purpose bit flags: bit 3 (data descriptor follows compressed data) + bit 11 (UTF-8 filename).
    const flags = 0x0808;
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // fixed DOS date (2022-01-01)
    localHeader.writeUInt32LE(0, 14); // crc32 (in data descriptor)
    localHeader.writeUInt32LE(0, 18); // compressed size (in data descriptor)
    localHeader.writeUInt32LE(0, 22); // uncompressed size (in data descriptor)
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const totalSize = Math.max(1, statSync(srcPath).size);
    let crc = 0xffffffff;
    let rawBytes = 0;
    let compBytes = 0;
    let lastEmit = 0;

    await new Promise<void>((resolve, reject) => {
      const inp = createReadStream(srcPath);
      const def = createDeflateRaw({ level: 6 });
      const out = createWriteStream(outPath, { mode: 0o600 });
      let finished = false;
      const fail = (err: Error) => {
        if (finished) return;
        finished = true;
        inp.destroy();
        def.destroy();
        out.destroy();
        reject(err);
      };
      // Register cancel handle so DELETE /api/uploads/transforms/:jobId aborts streaming zip immediately.
      rec.activeProc = {
        child: null as unknown as ChildProcess,
        kill: () => fail(new Error('cancelled')),
      };

      out.on('error', fail);
      inp.on('error', fail);
      def.on('error', fail);

      out.write(localHeader);
      inp.on('data', (chunk: string | Buffer) => {
        if (rec.cancelled) return fail(new Error('cancelled'));
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        crc = crc32Update(crc, buf);
        rawBytes += buf.length;
        const now = this.now();
        if (now - lastEmit >= 200) {
          lastEmit = now;
          this.emit(rec, { progress: Math.min(0.95, Math.round((rawBytes / totalSize) * 100) / 100) });
        }
      });
      def.on('data', (chunk: Buffer) => {
        compBytes += chunk.length;
        if (!out.write(chunk)) {
          def.pause();
          out.once('drain', () => !finished && def.resume());
        }
      });
      def.on('end', () => {
        if (finished) return;
        const finalCrc = (crc ^ 0xffffffff) >>> 0;
        const dd = Buffer.alloc(16);
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(finalCrc, 4);
        dd.writeUInt32LE(compBytes >>> 0, 8);
        dd.writeUInt32LE(rawBytes >>> 0, 12);

        const cdOffset = localHeader.length + compBytes + dd.length;
        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4); // version made by
        cd.writeUInt16LE(20, 6); // version needed
        cd.writeUInt16LE(flags, 8);
        cd.writeUInt16LE(8, 10); // deflate
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0x5421, 14);
        cd.writeUInt32LE(finalCrc, 16);
        cd.writeUInt32LE(compBytes >>> 0, 20);
        cd.writeUInt32LE(rawBytes >>> 0, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(0, 38);
        cd.writeUInt32LE(0, 42); // local header offset
        nameBuf.copy(cd, 46);

        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0, 4);
        eocd.writeUInt16LE(0, 6);
        eocd.writeUInt16LE(1, 8);
        eocd.writeUInt16LE(1, 10);
        eocd.writeUInt32LE(cd.length, 12);
        eocd.writeUInt32LE(cdOffset >>> 0, 16);
        eocd.writeUInt16LE(0, 20);

        out.write(dd);
        out.write(cd);
        out.end(eocd);
      });
      out.on('finish', () => {
        if (finished) return;
        finished = true;
        rec.activeProc = null;
        resolve();
      });
      inp.pipe(def);
    });
    return outPath;
  }
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[i] = c >>> 0;
}
function crc32Update(crc: number, buf: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
}
