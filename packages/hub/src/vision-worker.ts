/**
 * On-demand background worker for local CLIP-ViT-B/32 avatar embeddings (match-vision.ts).
 *
 * Runs onnxruntime-web WASM (4 threads, zero native binaries, zero GPU VRAM) to embed cached profile pictures
 * one batch at a time. Downloads the 85 MB quantized ONNX model once into `<dataDir>/models/` with SHA-256
 * verification. Terminated by SameMatches after 2 minutes of idle so steady-state RAM overhead is 0 MB.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-web';
import {
  decodeRgb224,
  l2Normalize,
  quantizeVision,
  VISION_DIMS,
  VISION_MODEL,
  VISION_MODEL_FILE,
  VISION_MODEL_SHA256,
  VISION_MODEL_URL,
} from './match-vision.ts';

declare const self: Worker;

export interface VisionWorkerReq {
  dataDir: string;
  items: { identityId: string; url: string; filePath: string }[];
}

export interface VisionWorkerRes {
  t: 'done' | 'failed';
  results?: { identityId: string; url: string; model: string; vec: Uint8Array | null; scale: number | null }[];
  error?: string;
}

let session: ort.InferenceSession | null = null;
let sessionPath = '';

async function ensureModel(dataDir: string): Promise<string> {
  const dir = join(dataDir, 'models');
  const dest = join(dir, VISION_MODEL_FILE);
  if (existsSync(dest)) return dest;
  mkdirSync(dir, { recursive: true });
  const tmp = `${dest}.part-${process.pid}`;
  try {
    const res = await fetch(VISION_MODEL_URL, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    if (sha !== VISION_MODEL_SHA256) throw new Error(`model checksum mismatch (${sha})`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, dest);
    return dest;
  } catch (err) {
    try {
      if (existsSync(tmp)) rmSync(tmp);
    } catch {}
    throw err;
  }
}

async function getSession(dataDir: string): Promise<ort.InferenceSession> {
  const modelPath = await ensureModel(dataDir);
  if (session && sessionPath === modelPath) return session;
  ort.env.wasm.numThreads = 4;
  session = await ort.InferenceSession.create(modelPath, { executionProviders: ['wasm'], intraOpNumThreads: 4 });
  sessionPath = modelPath;
  return session;
}

self.onmessage = async (e: MessageEvent<VisionWorkerReq>) => {
  try {
    const { dataDir, items } = e.data;
    if (!items.length) {
      postMessage({ t: 'done', results: [] } satisfies VisionWorkerRes);
      return;
    }
    const sess = await getSession(dataDir);
    const inputName = sess.inputNames[0] ?? 'pixel_values';
    const outputName = sess.outputNames[0] ?? 'image_embeds';
    const results: NonNullable<VisionWorkerRes['results']> = [];
    for (const item of items) {
      try {
        const pix = await decodeRgb224(item.filePath);
        if (!pix) {
          results.push({ identityId: item.identityId, url: item.url, model: VISION_MODEL, vec: null, scale: null });
          continue;
        }
        const out = await sess.run({ [inputName]: new ort.Tensor('float32', pix, [1, 3, 224, 224]) });
        const raw = out[outputName]?.data as Float32Array | undefined;
        if (!raw || raw.length !== VISION_DIMS || !Number.isFinite(raw[0])) {
          results.push({ identityId: item.identityId, url: item.url, model: VISION_MODEL, vec: null, scale: null });
          continue;
        }
        const unit = l2Normalize(raw);
        const { blob, scale } = quantizeVision(unit);
        results.push({ identityId: item.identityId, url: item.url, model: VISION_MODEL, vec: blob, scale });
      } catch {
        results.push({ identityId: item.identityId, url: item.url, model: VISION_MODEL, vec: null, scale: null });
      }
    }
    postMessage({ t: 'done', results } satisfies VisionWorkerRes);
  } catch (err) {
    postMessage({ t: 'failed', error: String((err as Error)?.message ?? err) } satisfies VisionWorkerRes);
  }
};
