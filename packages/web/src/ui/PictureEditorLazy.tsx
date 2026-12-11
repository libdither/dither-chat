/**
 * Changing a picture (PictureEditor.tsx, docs/profile.md) is a chunk of its own, loaded the first time a page shows a
 * picture you may change.
 */
import { lazyChunk } from './lazy.ts';

type Parts = typeof import('./PictureEditor.tsx');
const chunk = lazyChunk(() => import('./PictureEditor.tsx'));

/** The parts once loaded; asked for only while `want`. */
export const usePictureEditor = (want: boolean): Parts | null => chunk.use(want).mod;
