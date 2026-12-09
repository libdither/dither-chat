/**
 * A server's page beyond its settings (ServerParts.tsx, docs/servers.md) is a chunk of its own, loaded the first time a
 * place page wants it (as the calendar's chip is, calendar/lazy.tsx).
 */
import { lazyChunk } from './lazy.ts';

type Parts = typeof import('./ServerParts.tsx');
const chunk = lazyChunk(() => import('./ServerParts.tsx'));

/** The parts once loaded; asked for only while `want`. */
export const useServerParts = (want: boolean): Parts | null => chunk.use(want).mod;
