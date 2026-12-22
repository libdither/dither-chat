import { afterEach, expect, mock, test } from 'bun:test';
import { clearAllDrafts, draftFilesRev, findDraftFile, setDraftFiles, type Attached } from '../src/composerDrafts.ts';
import { UploadJob } from '../src/upload.ts';

const uploaded: string[] = [];
const options: string[] = [];
mock.module('../src/state.ts', () => ({
  startUpload(file: File) {
    uploaded.push(file.name);
    const job = UploadJob.fromReady({ id: 'original', name: file.name, size: file.size, mime: file.type }, file);
    job.cancel = () => {};
    return job;
  },
}));
mock.module('../src/api.ts', () => ({
  async api(path: string, { body }: { body: { optionId: string } }) {
    if (path === '/api/uploads/original/options') return { canFit: true, options: [{ id: 'small' }, { id: 'medium', recommended: true }] };
    if (path !== '/api/uploads/original/transform') throw new Error(path);
    options.push(body.optionId);
    return { state: 'failed', jobId: 'fit', error: 'Could not fit' };
  },
}));

const { createTransforms } = await import('../src/ui/composer/transforms.ts');
const { PRE_PROBE_BYTES, transformJobs } = await import('../src/transforms.ts');
const limit = 1024 * 1024;

afterEach(() => {
  clearAllDrafts();
  transformJobs.value = new Map();
  uploaded.length = options.length = 0;
});

function batch() {
  const { prepareBatch, controls } = createTransforms('chat', 'discord', { current: { bytes: limit } }, { current: undefined }, { current: 1 }, { current: 1 });
  return { ...prepareBatch(limit), controls };
}

async function waitForPhase(key: number, phase: NonNullable<Attached['transform']>['phase']) {
  let stop: () => void;
  await new Promise<void>((resolve) => {
    stop = draftFilesRev.subscribe(() => {
      if (findDraftFile(key)?.transform?.phase === phase) resolve();
    });
  });
  stop!();
}

test('large files wait for confirmation before the original goes to the hub', async () => {
  const b = batch();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  Object.defineProperty(file, 'size', { value: PRE_PROBE_BYTES + 1 });
  setDraftFiles('chat', [b.prepare(1, file, null, 'zip', limit)]);
  b.start();
  await waitForPhase(1, 'confirm');
  expect(uploaded).toEqual([]);
  b.controls.uploadAndShrink(1);
  await waitForPhase(1, 'error');
  expect(uploaded).toEqual(['notes.txt']);
  expect(options).toEqual(['medium']);
});

test('auto-fit picks the recommendation and retry keeps the selected preset and original upload', async () => {
  const b = batch();
  const file = new File(['image'], 'photo.png', { type: 'image/png' });
  Object.defineProperty(file, 'size', { value: PRE_PROBE_BYTES });
  const item = b.prepare(2, file, 'blob:preview', 'image', limit, false);
  expect(item).toMatchObject({ url: 'blob:preview', stripExif: false, transform: { phase: 'uploading' } });
  setDraftFiles('chat', [item]);
  b.start();
  await waitForPhase(2, 'error');
  b.controls.runTransform(2, 'small');
  await waitForPhase(2, 'error');
  b.controls.retryTransform(2);
  await waitForPhase(2, 'error');
  expect(uploaded).toEqual(['photo.png']);
  expect(options).toEqual(['medium', 'small', 'small']);
});
