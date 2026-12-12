/**
 * Hub-side upload spool budget, preview route, and media transforms (transform.ts, uploads.ts, docs/uploads.md).
 * Pure planning and spool tests always run; binary tool tests run where magick / ffmpeg+ffprobe are installed.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type * as P from '@dither-chat/protocol';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { findMediaTools, planTransformOptions, probeUploadFile, replaceExt, TransformManager } from '../src/transform.ts';
import { Triage } from '../src/triage.ts';
import { Uploads } from '../src/uploads.ts';

const MB = 1024 * 1024;
const KB = 1024;
const dirs: string[] = [];
const fresh = (prefix = 'dither-tx-') => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ALL_TOOLS: P.UploadTransformTools = { image: true, video: true, audio: true, zip: true };
const NO_TOOLS: P.UploadTransformTools = { image: false, video: false, audio: false, zip: false };

describe('planTransformOptions (pure)', () => {
  test('replaceExt cleanly swaps or appends extensions', () => {
    expect(replaceExt('clip.MOV', 'mp4')).toBe('clip.mp4');
    expect(replaceExt('photo', 'jpg')).toBe('photo.jpg');
    expect(replaceExt('my.vacation.png', 'webp')).toBe('my.vacation.webp');
  });

  test('returns fits=true and no options when upload already fits', () => {
    const plan = planTransformOptions({ name: 'a.jpg', size: 2 * MB, mime: 'image/jpeg', kind: 'image', width: 1200, height: 800 }, 10 * MB, ALL_TOOLS);
    expect(plan).toEqual({ fits: true, canFit: true, items: [] });
  });

  test('plans opaque PNG -> JPEG options and transparent PNG -> WebP preserving alpha', () => {
    const opaque = planTransformOptions({ name: 'shot.png', size: 15 * MB, mime: 'image/png', kind: 'image', width: 4000, height: 3000, hasAlpha: false }, 10 * MB, ALL_TOOLS);
    expect(opaque.canFit).toBe(true);
    expect(opaque.items.length).toBeGreaterThanOrEqual(2);
    expect(opaque.items[0].option.mime).toBe('image/jpeg');
    expect(opaque.items[0].option.name).toBe('shot.jpg');
    expect(opaque.items.some((x) => x.option.recommended)).toBe(true);

    const alpha = planTransformOptions({ name: 'logo.png', size: 14 * MB, mime: 'image/png', kind: 'image', width: 3000, height: 3000, hasAlpha: true }, 10 * MB, ALL_TOOLS);
    expect(alpha.canFit).toBe(true);
    expect(alpha.items[0].option.mime).toBe('image/webp');
    expect(alpha.items[0].option.name).toBe('logo.webp');
  });

  test('plans video bitrate/resolution ladder, portrait short-edge scaling, and honest quality floor', () => {
    // 30s portrait 1080x1920 video into 10 MB -> ~2.4 Mbps total -> 1080p fits comfortably.
    const good = planTransformOptions({ name: 'clip.mov', size: 45 * MB, mime: 'video/quicktime', kind: 'video', width: 1080, height: 1920, duration: 30, fps: 60, hasAudio: true }, 10 * MB, ALL_TOOLS);
    expect(good.canFit).toBe(true);
    expect(good.items[0].option.name).toBe('clip.mp4');
    expect(good.items[0].option.recommended).toBe(true);
    expect(good.items[0].option.detail).toContain('1080p');
    expect(good.items.some((x) => x.option.id === 'vid-smaller')).toBe(true);

    // 25 min video into 10 MB -> ~48 kbps -> refuses honestly instead of producing mush.
    const tooLong = planTransformOptions({ name: 'talk.mp4', size: 200 * MB, mime: 'video/mp4', kind: 'video', width: 1920, height: 1080, duration: 25 * 60, hasAudio: true }, 10 * MB, ALL_TOOLS);
    expect(tooLong.canFit).toBe(false);
    expect(tooLong.items).toEqual([]);
    expect(tooLong.reason).toContain('too long');

    // Tight 2.5 min video into 10 MB -> offers mute option to reclaim audio bitrate.
    const tight = planTransformOptions({ name: 'demo.mp4', size: 40 * MB, mime: 'video/mp4', kind: 'video', width: 1280, height: 720, duration: 150, hasAudio: true }, 10 * MB, ALL_TOOLS);
    expect(tight.canFit).toBe(true);
    expect(tight.items.some((x) => x.option.id === 'vid-mute')).toBe(true);
  });

  test('plans audio Opus/AAC options and GIF -> MP4, and refuses missing tools or unknown binary', () => {
    const wav = planTransformOptions({ name: 'track.wav', size: 30 * MB, mime: 'audio/wav', kind: 'audio', duration: 180 }, 10 * MB, ALL_TOOLS);
    expect(wav.canFit).toBe(true);
    expect(wav.items[0].option.mime).toBe('audio/ogg');
    expect(wav.items[1].option.mime).toBe('audio/mp4');

    const gif = planTransformOptions({ name: 'anim.gif', size: 15 * MB, mime: 'image/gif', kind: 'image', width: 800, height: 600, duration: 4, animated: true }, 10 * MB, ALL_TOOLS);
    expect(gif.canFit).toBe(true);
    expect(gif.items[0].option.mime).toBe('video/mp4');

    const noTools = planTransformOptions({ name: 'a.png', size: 15 * MB, mime: 'image/png', kind: 'image', width: 2000, height: 2000 }, 10 * MB, NO_TOOLS);
    expect(noTools.canFit).toBe(false);
    expect(noTools.reason).toContain('ImageMagick');

    const csv = planTransformOptions({ name: 'telemetry.csv', size: 15 * MB, mime: 'text/csv', kind: 'file' }, 10 * MB, ALL_TOOLS);
    expect(csv.canFit).toBe(true);
    expect(csv.items[0].option.id).toBe('zip-lossless');
    expect(csv.items[0].option.name).toBe('telemetry.csv.zip');
    expect(csv.items[0].option.mime).toBe('application/zip');

    const alreadyZip = planTransformOptions({ name: 'archive.zip', size: 15 * MB, mime: 'application/zip', kind: 'file' }, 10 * MB, ALL_TOOLS);
    expect(alreadyZip.canFit).toBe(false);
    expect(alreadyZip.reason).toContain('already compressed');

    const docx = planTransformOptions({ name: 'slides.pptx', size: 15 * MB, mime: 'application/octet-stream', kind: 'file' }, 10 * MB, ALL_TOOLS);
    expect(docx.canFit).toBe(false);
    expect(docx.reason).toContain('already compressed');

    const tightImg = planTransformOptions({ name: 'big.png', size: 20 * MB, mime: 'image/png', kind: 'image', width: 4000, height: 3000 }, 250 * KB, ALL_TOOLS);
    expect(tightImg.canFit).toBe(true);
    expect(tightImg.items.some((x) => x.option.recommended && x.option.fitsLimit)).toBe(true);
  });
});

describe('Lossless ZIP transforms (built-in deflate)', () => {
  test('compresses a compressible CSV into a valid ZIP archive under targetBytes and reports fitsLimit=false for incompressible bytes', async () => {
    const dir = fresh('dither-zip-');
    const uploads = new Uploads(join(dir, 'uploads'));
    const listeners: ((job: P.UploadTransformJob) => void)[] = [];
    const mgr = new TransformManager(uploads, dir, { tools: () => ({ ffmpeg: null, ffprobe: null, magick: null }), onUpdate: (j) => listeners.forEach((fn) => fn(j)) });
    try {
      const csvText = 'id,label,value\n' + '1001,sensor-alpha,42.75\n'.repeat(12_000);
      const csvBytes = new TextEncoder().encode(csvText);
      expect(csvBytes.length).toBeGreaterThan(250 * KB);
      const orig = uploads.put(csvBytes, 'telemetry.csv', 'text/csv');

      const target = 40 * KB;
      const { view } = await mgr.options(orig.id, target);
      expect(view.canFit).toBe(true);
      expect(view.options[0].id).toBe('zip-lossless');

      const done = await runJob(mgr, listeners, orig.id, 'zip-lossless', target);
      expect(done.state).toBe('done');
      expect(done.result?.fitsLimit).toBe(true);
      expect(done.result?.name).toBe('telemetry.csv.zip');
      expect(done.result?.mime).toBe('application/zip');
      expect(done.result!.size).toBeLessThanOrEqual(target);

      // Verify PKWARE ZIP structure (EOCD, Central Directory, Local Header, Data Descriptor) and inflate byte-for-byte.
      const zipPath = uploads.file(done.result!.id)!.path;
      const zb = readFileSync(zipPath);
      const eocdOff = zb.length - 22;
      expect(zb.readUInt32LE(eocdOff)).toBe(0x06054b50);
      expect(zb.readUInt16LE(eocdOff + 10)).toBe(1);
      const cdOff = zb.readUInt32LE(eocdOff + 16);
      expect(zb.readUInt32LE(cdOff)).toBe(0x02014b50);
      expect(zb.readUInt16LE(cdOff + 10)).toBe(8); // deflate
      const crc = zb.readUInt32LE(cdOff + 16);
      const compSize = zb.readUInt32LE(cdOff + 20);
      const uncompSize = zb.readUInt32LE(cdOff + 24);
      const cdNameLen = zb.readUInt16LE(cdOff + 28);
      expect(zb.subarray(cdOff + 46, cdOff + 46 + cdNameLen).toString('utf8')).toBe('telemetry.csv');
      expect(uncompSize).toBe(csvBytes.length);

      expect(zb.readUInt32LE(0)).toBe(0x04034b50);
      const lhNameLen = zb.readUInt16LE(26);
      expect(zb.subarray(30, 30 + lhNameLen).toString('utf8')).toBe('telemetry.csv');
      const dataStart = 30 + lhNameLen;
      const inflated = inflateRawSync(zb.subarray(dataStart, dataStart + compSize));
      expect(inflated.toString('utf8')).toBe(csvText);
      expect(Bun.hash.crc32(inflated) >>> 0).toBe(crc);
      const ddOff = dataStart + compSize;
      expect(zb.readUInt32LE(ddOff)).toBe(0x08074b50);
      expect(zb.readUInt32LE(ddOff + 4)).toBe(crc);
      expect(zb.readUInt32LE(ddOff + 8)).toBe(compSize);
      expect(zb.readUInt32LE(ddOff + 12)).toBe(uncompSize);

      // Incompressible random data: zip runs honestly and reports fitsLimit: false.
      const rand = new Uint8Array(120 * KB);
      for (let i = 0; i < rand.length; i += 65536) crypto.getRandomValues(rand.subarray(i, Math.min(rand.length, i + 65536)));
      const origRand = uploads.put(rand, 'opaque.bin', 'application/octet-stream');
      const doneRand = await runJob(mgr, listeners, origRand.id, 'zip-lossless', 60 * KB);
      expect(doneRand.state).toBe('done');
      expect(doneRand.result?.fitsLimit).toBe(false);
      expect(doneRand.result!.size).toBeGreaterThan(60 * KB);
    } finally {
      mgr.stop();
    }
  });
});

describe('Uploads spool budget and derived upload lifecycle', () => {
  test('enforces total spool budget with 507 and cascades removal to unheld derived uploads', async () => {
    const dir = fresh();
    const u = new Uploads(dir, 1000, 1000);
    const a = u.start('a.bin', 'application/octet-stream', 600, 1000);
    await u.write(a.id, 0, new Response(new Uint8Array(600)).body, 1000);
    expect(() => u.start('b.bin', 'application/octet-stream', 500, 1000)).toThrow(/spool is full/);

    // Adopt two derived uploads from `a`, hold one of them, then delete `a`.
    const f1 = join(dir, 'tmp1');
    const f2 = join(dir, 'tmp2');
    writeFileSync(f1, new Uint8Array(100));
    writeFileSync(f2, new Uint8Array(100));
    const d1 = u.adoptFile(f1, 'a.jpg', 'image/jpeg', { from: a.id, now: 1000 });
    const d2 = u.adoptFile(f2, 'a2.jpg', 'image/jpeg', { from: a.id, now: 1000 });
    expect(d1.from).toBe(a.id);

    // Restart preserves derived uploads and their `from` link.
    const u2 = new Uploads(dir, 1000, 1000);
    expect(u2.state(d1.id)?.from).toBe(a.id);
    u2.held = () => new Set([d2.id]);
    u2.remove([a.id]);
    expect(u2.state(a.id)).toBeNull();
    expect(u2.state(d1.id)).toBeNull();
    expect(u2.state(d2.id)).not.toBeNull();
  });
});

describe('Upload preview route (/api/uploads/:id/file) & /api/uploads/tools', () => {
  test('serves Range requests, sandboxes inline media, and forces attachment disposition for HTML', async () => {
    const dir = fresh();
    const store = new Store(join(dir, 'hub.sqlite'), mediaSigner('secret'));
    const sup = { authorize: () => null, online: () => false } as any;
    const srv = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 'secret' });
    const base = `http://127.0.0.1:${srv.start().port}`;
    try {
      const toolsRes = await fetch(`${base}/api/uploads/tools`);
      expect(toolsRes.status).toBe(200);
      const avail = (await toolsRes.json()) as P.UploadTransformTools;
      expect(typeof avail.image).toBe('boolean');

      // Upload a plain text file and fetch full + Range.
      const payload = '0123456789abcdefghijklmnopqrstuvwxyz';
      const up = (await (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'x-file-name': 'note.txt', 'content-type': 'text/plain' }, body: payload })).json()) as P.UploadView;
      const full = await fetch(`${base}/api/uploads/${up.id}/file`);
      expect(full.status).toBe(200);
      expect(full.headers.get('x-content-type-options')).toBe('nosniff');
      expect(full.headers.get('accept-ranges')).toBe('bytes');
      expect(await full.text()).toBe(payload);

      const partial = await fetch(`${base}/api/uploads/${up.id}/file`, { headers: { range: 'bytes=10-15' } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-range')).toBe(`bytes 10-15/${payload.length}`);
      expect(await partial.text()).toBe('abcdef');

      const badRange = await fetch(`${base}/api/uploads/${up.id}/file`, { headers: { range: 'bytes=999-1000' } });
      expect(badRange.status).toBe(416);

      // HTML upload must never be served inline on hub origin.
      const htmlUp = (await (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'x-file-name': 'x.html', 'content-type': 'text/html' }, body: '<html><script>alert(1)</script></html>' })).json()) as P.UploadView;
      const htmlRes = await fetch(`${base}/api/uploads/${htmlUp.id}/file`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-disposition')).toContain('attachment');
      expect(htmlRes.headers.get('content-security-policy')).toContain('sandbox');
    } finally {
      srv.stop();
      store.db.close();
    }
  });
});

const liveTools = findMediaTools();

function runJob(mgr: TransformManager, updates: ((job: P.UploadTransformJob) => void)[], uploadId: string, optionId: string, targetBytes: number): Promise<P.UploadTransformJob> {
  return new Promise((resolve, reject) => {
    let wantId: string | null = null;
    const listener = (job: P.UploadTransformJob) => {
      if (wantId && job.jobId !== wantId) return;
      if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') {
        const i = updates.indexOf(listener);
        if (i >= 0) updates.splice(i, 1);
        resolve(job);
      }
    };
    updates.push(listener);
    mgr.start(uploadId, optionId, targetBytes).then((j) => {
      wantId = j.jobId;
      if (j.state === 'done' || j.state === 'failed' || j.state === 'cancelled') listener(j);
    }, reject);
  });
}

describe.skipIf(!liveTools.magick)('Image transforms (ImageMagick)', () => {
  test('compresses an oversized noisy PNG under targetBytes into a valid JPEG derived upload', async () => {
    const dir = fresh('dither-img-');
    const srcPng = join(dir, 'noisy.png');
    // Fixed 8-bit noise exercises the same size limit without encoding a multi-megabyte 16-bit source.
    const gen = Bun.spawnSync([liveTools.magick!, '-limit', 'thread', '1', '-seed', '42', '-size', '960x720', 'xc:gray', '+noise', 'Random', '-depth', '8', srcPng]);
    expect(gen.exitCode).toBe(0);
    const bytes = new Uint8Array(readFileSync(srcPng));
    expect(bytes.length).toBeGreaterThan(500 * KB);

    const uploads = new Uploads(join(dir, 'uploads'));
    const orig = uploads.put(bytes, 'noisy.png', 'image/png');
    const listeners: ((job: P.UploadTransformJob) => void)[] = [];
    const mgr = new TransformManager(uploads, dir, { tools: () => liveTools, onUpdate: (j) => listeners.forEach((fn) => fn(j)) });
    try {
      const target = 200 * KB;
      const { view } = await mgr.options(orig.id, target);
      expect(view.fits).toBe(false);
      expect(view.canFit).toBe(true);
      const rec = view.options.find((o) => o.recommended) ?? view.options[0];
      expect(rec).toBeDefined();

      const done = await runJob(mgr, listeners, orig.id, rec.id, target);
      expect(done.state).toBe('done');
      expect(done.result).toBeDefined();
      expect(done.result!.fitsLimit).toBe(true);
      expect(done.result!.size).toBeLessThanOrEqual(target);
      expect(done.result!.from).toBe(orig.id);
      expect(done.result!.mime).toBe('image/jpeg');
      expect(existsSync(uploads.file(done.result!.id)!.path)).toBe(true);

      // Deduplication returns the same finished job.
      const again = await mgr.start(orig.id, rec.id, target);
      expect(again.jobId).toBe(done.jobId);
    } finally {
      mgr.stop();
    }
  });
});

describe.skipIf(!liveTools.ffmpeg || !liveTools.ffprobe)('Video and audio transforms (ffmpeg)', () => {
  test('compresses an odd-dimension video with audio under targetBytes into a valid MP4', async () => {
    const dir = fresh('dither-vid-');
    const srcVid = join(dir, 'src.mkv');
    const gen = Bun.spawnSync([
      liveTools.ffmpeg!,
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=481x361:rate=24:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '8',
      '-pix_fmt',
      'yuv444p',
      '-c:a',
      'pcm_s16le',
      srcVid,
    ]);
    expect(gen.exitCode).toBe(0);
    const bytes = new Uint8Array(readFileSync(srcVid));
    expect(bytes.length).toBeGreaterThan(250 * KB);

    const uploads = new Uploads(join(dir, 'uploads'));
    const orig = uploads.put(bytes, 'clip.mkv', 'video/x-matroska');
    const listeners: ((job: P.UploadTransformJob) => void)[] = [];
    const mgr = new TransformManager(uploads, dir, { tools: () => liveTools, onUpdate: (j) => listeners.forEach((fn) => fn(j)) });
    try {
      const target = 160 * KB;
      const { view } = await mgr.options(orig.id, target);
      expect(view.canFit).toBe(true);
      expect(view.detected.kind).toBe('video');
      const rec = view.options.find((o) => o.recommended)!;

      const done = await runJob(mgr, listeners, orig.id, rec.id, target);
      expect(done.state).toBe('done');
      expect(done.result).toBeDefined();
      expect(done.result!.fitsLimit).toBe(true);
      expect(done.result!.size).toBeLessThanOrEqual(target);
      expect(done.result!.mime).toBe('video/mp4');
      expect(done.result!.name).toBe('clip.mp4');

      const outProbe = await probeUploadFile(uploads.file(done.result!.id)!.path, done.result!.name, done.result!.mime, liveTools);
      expect(outProbe.mime).toBe('video/mp4');
      expect((outProbe.width ?? 0) % 2).toBe(0);
      expect((outProbe.height ?? 0) % 2).toBe(0);
    } finally {
      mgr.stop();
    }
  }, 15_000);

  test('compresses an uncompressed WAV into Opus under targetBytes', async () => {
    const dir = fresh('dither-aud-');
    const srcWav = join(dir, 'clip.wav');
    const gen = Bun.spawnSync([liveTools.ffmpeg!, '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:a', 'pcm_s16le', srcWav]);
    expect(gen.exitCode).toBe(0);
    const bytes = new Uint8Array(readFileSync(srcWav));
    expect(bytes.length).toBeGreaterThan(200 * KB);

    const uploads = new Uploads(join(dir, 'uploads'));
    const orig = uploads.put(bytes, 'clip.wav', 'audio/wav');
    const listeners: ((job: P.UploadTransformJob) => void)[] = [];
    const mgr = new TransformManager(uploads, dir, { tools: () => liveTools, onUpdate: (j) => listeners.forEach((fn) => fn(j)) });
    try {
      const target = 100 * KB;
      const { view } = await mgr.options(orig.id, target);
      expect(view.canFit).toBe(true);
      const rec = view.options.find((o) => o.recommended)!;
      const done = await runJob(mgr, listeners, orig.id, rec.id, target);
      expect(done.state).toBe('done');
      expect(done.result!.fitsLimit).toBe(true);
      expect(done.result!.size).toBeLessThanOrEqual(target);
      expect(done.result!.mime).toBe('audio/ogg');
    } finally {
      mgr.stop();
    }
  });
});
