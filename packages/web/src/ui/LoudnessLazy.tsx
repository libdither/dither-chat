/**
 * The loudness scale's parts (Loudness.tsx) are a chunk of their own, loaded the first time one is shown: a bell
 * opened, a why to ask, Settings. Nothing of it is drawn at start-up unless there is something to ask.
 */
import type * as P from '@dither-chat/protocol';
import { whyAsk } from '../loudness.ts';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./Loudness.tsx'));

export function WhyLoudLazy(props: { m: { id: string; triage?: P.TriageView | null }; marks?: boolean; onDone?: () => void }) {
  const { mod: p } = chunk.use();
  return p ? <p.WhyLoud {...props} /> : <div class="loud-why loading" aria-busy="true" />;
}

/** The why after an answer: mounted once in the app, loaded only when there is one to ask. */
export function WhyFollowUpLazy() {
  const asking = !!whyAsk.value;
  const { mod: p } = chunk.use(asking);
  return p && asking ? <p.WhyFollowUp /> : null;
}

export function LoudnessSettingsLazy() {
  const { mod: p } = chunk.use();
  return p ? <p.LoudnessSettings /> : null;
}
