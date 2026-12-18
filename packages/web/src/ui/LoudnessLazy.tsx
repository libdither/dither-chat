/**
 * The loudness scale's parts (Loudness.tsx) are a chunk of their own, loaded the first time one is shown: a bell
 * opened, or Settings.
 */
import type * as P from '@dither-chat/protocol';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./Loudness.tsx'));

export function WhyLoudLazy(props: { m: { id: string; triage?: P.TriageView | null }; marks?: boolean; onDone?: () => void }) {
  const { mod: p } = chunk.use();
  return p ? <p.WhyLoud {...props} /> : <div class="loud-why loading" aria-busy="true" />;
}

export function LoudnessSettingsLazy() {
  const { mod: p } = chunk.use();
  return p ? <p.LoudnessSettings /> : null;
}
