/**
 * Moderating from a place's page (Moderation.tsx, docs/moderation.md) is a chunk of its own, loaded the first time a
 * page's About says this account may moderate there, set a label or must name who takes over.
 */
import { lazyChunk } from './lazy.ts';

type Parts = typeof import('./Moderation.tsx');
const chunk = lazyChunk(() => import('./Moderation.tsx'));

/** The parts once loaded; asked for only while `want`. */
export const useModeration = (want: boolean): Parts | null => chunk.use(want).mod;
