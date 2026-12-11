/**
 * Photos made progressive on the device (progressive/): the WASI jpegtran writes exactly what the native one does,
 * and pack() keeps what is already progressive, reorders a baseline JPEG, and leaves anything else alone. On an
 * invented picture (gradients and two shapes).
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jpegLayers } from '@dither-chat/protocol';
import { hasJpegExif, jpegExifOrientation, jpegtranTransformArgs } from '../src/progressive/exif.ts';
import { pack, type PackOpts } from '../src/progressive/pack.ts';
import { runWasi } from '../src/progressive/wasi.ts';

const fixture = (f: string) => new Uint8Array(readFileSync(join(import.meta.dir, '../../protocol/test/fixtures', f)));
const baseline = fixture('baseline.jpg');
/** What native jpegtran -progressive -copy all (libjpeg-turbo 3.1.4.1) wrote from it. */
const progressive = fixture('progressive.jpg');
const mod = new WebAssembly.Module(readFileSync(join(import.meta.dir, '../src/progressive/jpegtran.wasm')));
const jpegtran = async (b: Uint8Array, opts?: PackOpts) => {
  const args = opts?.stripExif
    ? ['jpegtran', '-progressive', '-copy', 'icc', ...jpegtranTransformArgs(jpegExifOrientation(b))]
    : ['jpegtran', '-progressive', '-copy', 'all'];
  const r = runWasi(mod, args, b);
  if (r.code) throw new Error(r.stderr);
  return r.stdout;
};

/** Inserts a minimal APP1 EXIF segment with the given Orientation (1..8) right after SOI. */
function withExif(jpg: Uint8Array, orientation: number, bigEndian = false): Uint8Array<ArrayBuffer> {
  const tiff = new Uint8Array(26);
  const view = new DataView(tiff.buffer);
  tiff[0] = bigEndian ? 0x4d : 0x49;
  tiff[1] = bigEndian ? 0x4d : 0x49;
  view.setUint16(2, 42, !bigEndian);
  view.setUint32(4, 8, !bigEndian); // IFD0 offset
  view.setUint16(8, 1, !bigEndian); // 1 entry
  view.setUint16(10, 0x0112, !bigEndian); // Orientation tag
  view.setUint16(12, 3, !bigEndian); // SHORT
  view.setUint32(14, 1, !bigEndian); // count = 1
  view.setUint16(18, orientation, !bigEndian);
  const segLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(2 + segLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segLen >> 8) & 0xff;
  app1[3] = segLen & 0xff;
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  app1.set(tiff, 10);
  const out = new Uint8Array(jpg.length + app1.length);
  out.set(jpg.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(jpg.subarray(2), 2 + app1.length);
  return out;
}

/** Reads width/height from a JPEG's SOF0/SOF2 marker. */
function jpegSize(b: Uint8Array): [number, number] {
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) break;
    while (b[i] === 0xff) i++;
    const m = b[i++];
    if (m === 0xd9 || m === 0xda) break;
    const len = (b[i] << 8) | b[i + 1];
    if (m === 0xc0 || m === 0xc2) return [(b[i + 5] << 8) | b[i + 6], (b[i + 3] << 8) | b[i + 4]];
    i += len;
  }
  throw new Error('no SOF');
}

test('the WASI jpegtran writes what the native one does, byte for byte', async () => {
  expect(Buffer.compare(await jpegtran(baseline), progressive)).toBe(0);
});

test('a broken file: jpegtran says why and exits, nothing written', () => {
  const r = runWasi(mod, ['jpegtran', '-progressive'], new TextEncoder().encode('not a picture'));
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('Not a JPEG file');
  expect(r.stdout.length).toBe(0);
});

test('pack: a baseline JPEG is reordered, with its layers and stops', async () => {
  const p = (await pack(new Blob([baseline]), jpegtran))!;
  expect(p.blob.type).toBe('image/jpeg');
  expect(Buffer.compare(new Uint8Array(await p.blob.arrayBuffer()), progressive)).toBe(0);
  expect(p.layers).toEqual(jpegLayers(progressive)!);
  // Just past the marker after the first picture, so the hub sees it whole (qualityStops).
  expect(p.stops[0]).toBe(p.layers.preview! + 2);
  expect(p.stops.at(-1)).toBe(progressive.length);
});

test('pack: a progressive JPEG stays as it is; a PNG, or a JPEG the packer fails on, goes as it was', async () => {
  const already = new Blob([progressive]);
  let ran = 0;
  const counting = async (b: Uint8Array) => (ran++, jpegtran(b));
  expect((await pack(already, counting))!.blob).toBe(already);
  expect(ran).toBe(0);
  expect(await pack(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])]), counting)).toBeNull();
  expect(await pack(new Blob([baseline]), () => Promise.reject(new Error('no')))).toBeNull();
  // What comes back must be a whole progressive JPEG.
  expect(await pack(new Blob([baseline]), async () => baseline)).toBeNull();
});

test('exif: parses orientation in both endiannesses, strips APP1, and rotates pixels losslessly', async () => {
  const le6 = withExif(baseline, 6, false);
  const be8 = withExif(progressive, 8, true);
  expect(hasJpegExif(le6)).toBe(true);
  expect(jpegExifOrientation(le6)).toBe(6);
  expect(jpegExifOrientation(be8)).toBe(8);
  expect(jpegExifOrientation(baseline)).toBe(1);

  const [w0, h0] = jpegSize(baseline);
  // Stripping EXIF drops APP1 and swaps w/h for Orientation 6 (-rotate 90).
  const stripped = (await pack(new Blob([le6]), jpegtran, { stripExif: true }))!;
  const outBytes = new Uint8Array(await stripped.blob.arrayBuffer());
  expect(hasJpegExif(outBytes)).toBe(false);
  expect(jpegSize(outBytes)).toEqual([h0, w0]);

  // Already-progressive JPEG still gets stripped when stripExif is true.
  const progStripped = (await pack(new Blob([be8]), jpegtran, { stripExif: true }))!;
  const progOut = new Uint8Array(await progStripped.blob.arrayBuffer());
  expect(hasJpegExif(progOut)).toBe(false);
  expect(jpegSize(progOut)).toEqual([h0, w0]);

  // Keeping EXIF preserves APP1 and dimensions.
  const kept = (await pack(new Blob([le6]), jpegtran, { stripExif: false }))!;
  const keptBytes = new Uint8Array(await kept.blob.arrayBuffer());
  expect(hasJpegExif(keptBytes)).toBe(true);
  expect(jpegExifOrientation(keptBytes)).toBe(6);
  expect(jpegSize(keptBytes)).toEqual([w0, h0]);
});
