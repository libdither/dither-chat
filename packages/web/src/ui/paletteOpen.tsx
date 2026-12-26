/**
 * Tiny startup launcher & Ctrl+K shortcut for the command palette (`Palette.tsx`).
 * Keeps `Palette.tsx`, `palette.ts`, `add.ts`, and `direct.ts` out of the initial startup bundle until opened or idle.
 */
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import type { PageRef } from '../palette.ts';
import { afterContent } from '../boot.ts';
import { countKey } from '../clicklog.ts';
import { schedulePreload } from '../link.ts';
import { updateReady } from '../pwa.ts';
import { lazyChunk } from './lazy.ts';
import { resolveNavigation, type Navigation } from './navigation.tsx';

const paletteChunk = lazyChunk(() => import('./Palette.tsx'));
const paletteActive = signal(false);

/** Open the palette lazily at `at` (defaults to Jump to root). */
export function openPaletteLazy(at?: PageRef, q = '', nav?: Navigation) {
  const scope = nav ?? resolveNavigation();
  paletteActive.value = true;
  void paletteChunk.load().then((m) => m.openPalette(at, q, scope));
}

/** Mounted once at the app root (App.tsx): listens for Ctrl+K and mounts Palette.tsx on first open. */
export function PaletteHost() {
  const active = paletteActive.value;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const scope = resolveNavigation(e.target);
        paletteActive.value = true;
        void paletteChunk.load().then((m) => m.toggleRootPalette(scope));
        countKey('keys: Ctrl+K (switcher)');
      }
    };
    window.addEventListener('keydown', k);
    let stopPreload: (() => void) | undefined;
    const cancelContent = afterContent(() => {
      stopPreload = schedulePreload(() => void paletteChunk.load().catch(() => {}), 3500, () => !updateReady.value);
    });
    return () => {
      window.removeEventListener('keydown', k);
      cancelContent();
      stopPreload?.();
    };
  }, []);
  const { mod } = paletteChunk.use(active);
  return active && mod ? <mod.Palette /> : null;
}
