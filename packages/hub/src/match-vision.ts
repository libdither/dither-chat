/**
 * Local multi-modal vision embeddings for Same person? (docs/same-person.md):
 *
 * Uses quantized CLIP-ViT-B/32 (85 MB ONNX, run locally in onnxruntime-web WASM with zero native binary dependencies
 * and zero GPU VRAM) to embed cached profile pictures into 512-d unit vectors stored as 512-byte int8 blobs in
 * `picture_embed`. Catches cropped, filtered, re-uploaded, or visually similar avatars that 64-bit grayscale dHash
 * misses, while taking max(dHash, CLIP) so the same picture is never double-counted.
 *
 * Pure vector math, mean-centering, generic/default-avatar detection, SimHash LSH blocking bands, and calibrated LLR
 * live here so `matches.ts` and unit tests never load ONNX.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mediaKey } from './mediainfo.ts';

export const VISION_MODEL = 'clip-vit-b32-q8';
export const VISION_DIMS = 512;
export const VISION_MODEL_FILE = 'clip-vit-b32-vision-q8.onnx';
export const VISION_MODEL_URL = 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx';
export const VISION_MODEL_SHA256 = '583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299';

const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073] as const;
const CLIP_STD = [0.26862954, 0.26130258, 0.27577711] as const;
const SIMHASH_BANDS = 6;
const SIMHASH_BITS = 16;

/** Unit-normalize a float vector in place or into a fresh Float32Array. */
export function l2Normalize(v: ArrayLike<number>): Float32Array {
  let normSq = 0;
  for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
  return out;
}

/** Quantize a unit float vector to int8 with one per-vector scale (512 bytes for 512 dims). */
export function quantizeVision(v: ArrayLike<number>): { blob: Uint8Array; scale: number } {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(v[i] / scale)));
  return { blob: new Uint8Array(q.buffer, q.byteOffset, q.byteLength), scale };
}

/** Dequantize an int8 blob back into a unit-normalized Float32Array. */
export function dequantizeVision(blob: Uint8Array, scale: number): Float32Array | null {
  if (!blob.byteLength || !Number.isFinite(scale) || scale <= 0) return null;
  const q = new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  const out = new Float32Array(q.length);
  let normSq = 0;
  for (let i = 0; i < q.length; i++) {
    const val = q[i] * scale;
    out[i] = val;
    normSq += val * val;
  }
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  if (!inv) return null;
  for (let i = 0; i < out.length; i++) out[i] *= inv;
  return out;
}

export function visionCosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** Deterministic xorshift32 PRNG for reproducible random-hyperplane SimHash projections. */
function makeHyperplanes(dims: number): Float32Array {
  const total = SIMHASH_BANDS * SIMHASH_BITS * dims;
  const out = new Float32Array(total);
  let state = 0x9e3779b9;
  for (let i = 0; i < total; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    // Signed uniform in [-1, 1] is sufficient for isotropic random-hyperplane LSH.
    out[i] = ((state >>> 0) / 0x7fffffff) - 1;
  }
  return out;
}

const hyperplaneCache = new Map<number, Float32Array>();
function hyperplanesFor(dims: number): Float32Array {
  let h = hyperplaneCache.get(dims);
  if (!h) {
    h = makeHyperplanes(dims);
    hyperplaneCache.set(dims, h);
  }
  return h;
}

/** Six 16-bit SimHash LSH band keys (`v0:xxxx` .. `v5:xxxx`) so high-cosine avatar pairs meet during blocking. */
export function visionSimHashBands(v: Float32Array): string[] {
  const dims = v.length;
  const planes = hyperplanesFor(dims);
  const out: string[] = [];
  let off = 0;
  for (let b = 0; b < SIMHASH_BANDS; b++) {
    let bits = 0;
    for (let k = 0; k < SIMHASH_BITS; k++) {
      let dot = 0;
      for (let i = 0; i < dims; i++) dot += v[i] * planes[off + i];
      off += dims;
      if (dot >= 0) bits |= 1 << k;
    }
    out.push(`v${b}:${bits.toString(16).padStart(4, '0')}`);
  }
  return out;
}

/**
 * Mean-center and L2-normalize all stored avatar embeddings (when corpus >= 20, cancelling CLIP's cone anisotropy),
 * and flag generic/default avatars that sit within cosine >= 0.96 of more than 4 other identities.
 */
export function centerVisionEmbeddings(raw: ReadonlyMap<string, Float32Array>): {
  centered: Map<string, Float32Array>;
  generic: Set<string>;
} {
  const centered = new Map<string, Float32Array>();
  const generic = new Set<string>();
  if (raw.size === 0) return { centered, generic };

  const first = raw.values().next().value!;
  const dims = first.length;
  const shouldCenter = raw.size >= 20;
  let mean: Float32Array | null = null;
  if (shouldCenter) {
    mean = new Float32Array(dims);
    for (const v of raw.values()) {
      if (v.length !== dims) continue;
      for (let i = 0; i < dims; i++) mean[i] += v[i] / raw.size;
    }
  }

  for (const [id, v] of raw) {
    if (v.length !== dims) continue;
    if (!mean) {
      centered.set(id, l2Normalize(v));
      continue;
    }
    const d = new Float32Array(dims);
    let normSq = 0;
    for (let i = 0; i < dims; i++) {
      const val = v[i] - mean[i];
      d[i] = val;
      normSq += val * val;
    }
    const inv = normSq > 1e-8 ? 1 / Math.sqrt(normSq) : 0;
    if (!inv) {
      generic.add(id);
      continue;
    }
    for (let i = 0; i < dims; i++) d[i] *= inv;
    centered.set(id, d);
  }

  // Detect default / generic avatars shared by > 4 identities using SimHash buckets (O(N) average).
  if (centered.size >= 8) {
    const buckets = new Map<string, string[]>();
    const bandsOf = new Map<string, string[]>();
    for (const [id, v] of centered) {
      const bands = visionSimHashBands(v);
      bandsOf.set(id, bands);
      for (const b of bands) {
        let list = buckets.get(b);
        if (!list) buckets.set(b, (list = []));
        list.push(id);
      }
    }
    for (const [id, v] of centered) {
      const seen = new Set<string>([id]);
      let nearCount = 0;
      for (const b of bandsOf.get(id) ?? []) {
        const list = buckets.get(b);
        if (!list || list.length < 2) continue;
        // A huge identical-bucket cluster is immediately generic.
        if (list.length > 24) {
          nearCount = 99;
          break;
        }
        for (const other of list) {
          if (seen.has(other)) continue;
          seen.add(other);
          const ov = centered.get(other);
          if (ov && visionCosine(v, ov) >= 0.96) {
            nearCount++;
            if (nearCount >= 4) break;
          }
        }
        if (nearCount >= 4) break;
      }
      if (nearCount >= 4) generic.add(id);
    }
  }

  return { centered, generic };
}

/**
 * Calibrated log-odds (nats) for mean-centered CLIP-ViT-B/32 cosine similarity.
 * Calibrated against real cross-network avatar pairs (neg p99 ~ 0.41, neg p99.9 ~ 0.58):
 *   - >= 0.78: visually identical / cropped version of the same picture (~3.8..4.3 nats)
 *   - 0.62..0.78: very similar picture / same subject or style (~2.4..3.8 nats)
 *   - 0.52..0.62 (only with another positive lead): mild visual corroboration (~1.1..2.1 nats)
 */
export function visionLLR(cos: number, hasOtherPositive: boolean): { weight: number; text: string } | null {
  if (!Number.isFinite(cos) || cos < 0.52) return null;
  if (cos >= 0.78) {
    const weight = Math.min(4.3, 3.8 + (cos - 0.78) * 2.3);
    return { weight, text: `Visually matching profile picture (${Math.round(cos * 100)}%)` };
  }
  if (cos >= 0.62) {
    const weight = 2.4 + ((cos - 0.62) / 0.16) * 1.4;
    return { weight, text: `Very similar profile picture (${Math.round(cos * 100)}%)` };
  }
  if (hasOtherPositive) {
    const weight = 1.1 + ((cos - 0.52) / 0.1) * 1.0;
    return { weight, text: `Similar profile picture (${Math.round(cos * 100)}%)` };
  }
  return null;
}

/** Resolve an identity's avatar URL to its locally cached file on disk (never fetches from the network). */
export function cachedAvatarPath(dataDir: string, url: string | null | undefined): string | null {
  if (!url || url.startsWith('data:')) return null;
  if (url.startsWith('file://')) {
    const p = decodeURIComponent(url.slice('file://'.length));
    return existsSync(p) ? p : null;
  }
  const base = join(dataDir, 'media-cache', mediaKey(url));
  if (existsSync(base)) return base;
  if (existsSync(`${base}.jxl`)) return `${base}.jxl`;
  return null;
}

/** Decode any cached image (JPEG/PNG/WebP/GIF/AVIF/JXL) into a CLIP-normalized 3×224×224 NCHW Float32Array via ffmpeg. */
export async function decodeRgb224(filePath: string): Promise<Float32Array | null> {
  const proc = Bun.spawn(
    ['ffmpeg', '-v', 'error', '-i', filePath, '-frames:v', '1', '-vf', 'scale=224:224:force_original_aspect_ratio=increase,crop=224:224', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { stdout: 'pipe', stderr: 'ignore' },
  );
  const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  const code = await proc.exited;
  if (code !== 0 || buf.length !== 224 * 224 * 3) return null;
  const out = new Float32Array(3 * 224 * 224);
  const plane = 224 * 224;
  for (let i = 0; i < plane; i++) {
    out[i] = (buf[i * 3] / 255 - CLIP_MEAN[0]) / CLIP_STD[0];
    out[plane + i] = (buf[i * 3 + 1] / 255 - CLIP_MEAN[1]) / CLIP_STD[1];
    out[2 * plane + i] = (buf[i * 3 + 2] / 255 - CLIP_MEAN[2]) / CLIP_STD[2];
  }
  return out;
}
