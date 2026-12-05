/**
 * Unit tests for client-side oversized-file classification, local pre-probe fit estimation,
 * UploadJob.fromReady derived upload handling, and live socket transform job state (transforms.ts, upload.ts).
 */
import { describe, expect, test } from 'bun:test';
import { MAX_RAW_UPLOAD } from '@dither-chat/protocol';
import {
  applyUploadTransform,
  bunchChoicesFor,
  estimateLocalFit,
  hasMessagePayloadCap,
  isPreviewableMime,
  predictImageBudget,
  targetBytesForBunch,
  transformJobs,
  transformKindOf,
  uploadFileUrl,
} from '../src/transforms.ts';
import { canShrinkSize, UploadJob } from '../src/upload.ts';

const MB = 1024 * 1024;

describe('transformKindOf', () => {
  const all = { image: true, video: true, audio: true, zip: true };

  test('classifies images, videos, animated GIFs, audio, and zippable files accurately', () => {
    expect(transformKindOf({ type: 'image/png', name: 'shot.png' }, all)).toBe('image');
    expect(transformKindOf({ type: 'image/heic', name: 'IMG_001.HEIC' }, all)).toBe('image');
    expect(transformKindOf({ type: 'image/gif', name: 'loop.gif' }, all)).toBe('video');
    expect(transformKindOf({ type: 'video/quicktime', name: 'clip.mov' }, all)).toBe('video');
    expect(transformKindOf({ type: 'audio/wav', name: 'memo.wav' }, all)).toBe('audio');
    expect(transformKindOf({ type: '', name: 'clip.mkv' }, all)).toBe('video');
    expect(transformKindOf({ type: 'application/octet-stream', name: 'photo.heic' }, all)).toBe('image');
    expect(transformKindOf({ type: 'text/csv', name: 'telemetry.csv' }, all)).toBe('zip');
    expect(transformKindOf({ type: 'application/pdf', name: 'report.pdf' }, all)).toBe('zip');
    expect(transformKindOf({ type: '', name: 'dump.json' }, all)).toBe('zip');
  });

  test('returns null for already-compressed, opaque binary, or tool-disabled files', () => {
    expect(transformKindOf({ type: 'application/zip', name: 'archive.zip' }, all)).toBeNull();
    expect(transformKindOf({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'doc.docx' }, all)).toBeNull();
    expect(transformKindOf({ type: 'application/octet-stream', name: 'too-big.bin' }, all)).toBeNull();
    expect(transformKindOf({ type: 'text/csv', name: 'telemetry.csv' }, { image: true, video: true, audio: true, zip: false })).toBeNull();
    expect(transformKindOf({ type: 'image/png', name: 'shot.png' }, { image: false, video: true, audio: true, zip: true })).toBeNull();
    expect(transformKindOf({ type: 'image/gif', name: 'loop.gif' }, { image: true, video: false, audio: true, zip: true })).toBeNull();
    expect(transformKindOf({ type: 'audio/wav', name: 'memo.wav' }, { image: true, video: true, audio: false, zip: true })).toBeNull();
  });
});

describe('bunchChoicesFor, targetBytesForBunch, and predictImageBudget', () => {
  test('offers message-bunching choices on splitting networks and distinguishes per-message payload caps', () => {
    expect(hasMessagePayloadCap('discord')).toBe(true);
    expect(hasMessagePayloadCap('signal')).toBe(false);
    expect(bunchChoicesFor('discord', 4)).toEqual([1, 2, 4]);
    expect(bunchChoicesFor('discord', 1)).toEqual([1]);
    expect(bunchChoicesFor('signal', 4)).toEqual([1, 2, 4]);
    expect(bunchChoicesFor('email', 4)).toEqual([1]);
    expect(bunchChoicesFor('x', 4)).toEqual([4]);
  });

  test('scales per-file target bytes cleanly with bunches and batch scale', () => {
    const oneMsg = targetBytesForBunch('discord', 10 * MB, 4, 1, 1);
    const twoMsgs = targetBytesForBunch('discord', 10 * MB, 4, 2, 1);
    const fourMsgs = targetBytesForBunch('discord', 10 * MB, 4, 4, 1);
    expect(oneMsg).toBeLessThan(twoMsgs);
    expect(twoMsgs).toBeLessThan(fourMsgs);
    expect(fourMsgs).toBeLessThanOrEqual(10 * MB);

    const medium = targetBytesForBunch('discord', 10 * MB, 1, 1, 0.5);
    expect(medium).toBeLessThan(6 * MB);
    expect(medium).toBeGreaterThan(4 * MB);
  });

  test('predictImageBudget maps tighter budgets to lower scale and JPEG quality monotonically', () => {
    const large = predictImageBudget(4000, 3000, 8 * MB);
    const med = predictImageBudget(4000, 3000, 1.5 * MB);
    const small = predictImageBudget(4000, 3000, 250 * 1024);
    expect(large.quality).toBeGreaterThanOrEqual(med.quality);
    expect(med.quality).toBeGreaterThan(small.quality);
    expect(large.width).toBeGreaterThanOrEqual(small.width);
  });
});

describe('estimateLocalFit (pre-probe for >50 MB files)', () => {
  test('estimates resolution for watchable videos and refuses videos below the quality floor or over 60 min', () => {
    const ok = estimateLocalFit('video', 120 * MB, 10 * MB, { duration: 45, width: 1920, height: 1080 });
    expect(ok.canFit).toBe(true);
    expect(ok.summary).toContain('720p');

    const portrait = estimateLocalFit('video', 120 * MB, 10 * MB, { duration: 45, width: 1080, height: 1920 });
    expect(portrait.canFit).toBe(true);
    expect(portrait.summary).toContain('720p');

    const tooLong = estimateLocalFit('video', 180 * MB, 10 * MB, { duration: 20 * 60, width: 1920, height: 1080 });
    expect(tooLong.canFit).toBe(false);
    expect(tooLong.reason).toContain('trim it first');

    const overHour = estimateLocalFit('video', 220 * MB, 25 * MB, { duration: 75 * 60, width: 1920, height: 1080 });
    expect(overHour.canFit).toBe(false);
    expect(overHour.reason).toContain('trim it first');
  });

  test('handles audio floors and missing metadata gracefully', () => {
    const okAudio = estimateLocalFit('audio', 80 * MB, 10 * MB, { duration: 300 });
    expect(okAudio.canFit).toBe(true);
    expect(okAudio.summary).toContain('kbps');

    const hugeAudio = estimateLocalFit('audio', 200 * MB, 10 * MB, { duration: 2 * 3600 });
    expect(hugeAudio.canFit).toBe(false);

    const noMeta = estimateLocalFit('video', 90 * MB, 10 * MB, {});
    expect(noMeta.canFit).toBe(true);
    expect(noMeta.summary).toContain('10 MB');
  });
});

describe('canShrinkSize, UploadJob.fromReady, preview helpers & socket job store', () => {
  test('canShrinkSize allows files above network limit up to MAX_RAW_UPLOAD only', () => {
    expect(canShrinkSize(9 * MB, 10 * MB)).toBe(false);
    expect(canShrinkSize(10 * MB, 10 * MB)).toBe(false);
    expect(canShrinkSize(12 * MB, 10 * MB)).toBe(true);
    expect(canShrinkSize(MAX_RAW_UPLOAD, 10 * MB)).toBe(true);
    expect(canShrinkSize(MAX_RAW_UPLOAD + 1, 10 * MB)).toBe(false);
  });

  test('UploadJob.fromReady wraps a hub derived upload as immediately done without uploading again', async () => {
    let called = 0;
    const transport = {
      start: async () => {
        called++;
        throw new Error('should not start');
      },
      state: async () => {
        called++;
        throw new Error('should not state');
      },
      put: async () => {
        called++;
        throw new Error('should not put');
      },
      cancel: async () => {
        called++;
      },
    };
    const orig = new Blob([new Uint8Array(100)], { type: 'image/png' });
    const view = { id: 'up_derived_1', name: 'shot.jpg', mime: 'image/jpeg', size: 42_000, from: 'up_orig_1' };
    const job = UploadJob.fromReady(view, orig, transport);
    expect(job.derived).toBe(true);
    expect(job.id).toBe('up_derived_1');
    expect(job.size).toBe(42_000);
    expect(job.status.value).toBe('done');
    expect(job.progress.value.sent).toBe(42_000);
    const settled = await job.settle();
    expect(settled.id).toBe('up_derived_1');
    expect(called).toBe(0);
    job.cancel();
    expect(called).toBe(1);
  });

  test('previewable MIME check, preview URL builder, and live job signal updates', () => {
    expect(isPreviewableMime('image/jpeg')).toBe('image');
    expect(isPreviewableMime('video/mp4')).toBe('video');
    expect(isPreviewableMime('audio/ogg')).toBeNull();
    expect(uploadFileUrl('up_abc')).toBe('/api/uploads/up_abc/file');

    applyUploadTransform({ jobId: 'tx_1', uploadId: 'up_1', optionId: 'img-jpeg-82', label: 'JPEG', state: 'running', progress: 0.4 });
    expect(transformJobs.value.get('tx_1')?.progress).toBe(0.4);
    applyUploadTransform({
      jobId: 'tx_1',
      uploadId: 'up_1',
      optionId: 'img-jpeg-82',
      label: 'JPEG',
      state: 'done',
      progress: 1,
      result: { id: 'up_2', name: 'shot.jpg', mime: 'image/jpeg', size: 120_000, from: 'up_1', fitsLimit: true },
    });
    expect(transformJobs.value.get('tx_1')?.result?.id).toBe('up_2');
  });
});
