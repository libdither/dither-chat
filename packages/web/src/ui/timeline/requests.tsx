import type * as P from '@dither-chat/protocol';
import { lazyChunk } from '../lazy.ts';

const requestsChunk = lazyChunk(() => import('../Requests.tsx'));
export function LinkBannerLazy({ c }: { c: P.ConversationView }) {
  const C = requestsChunk.use(!!c.pending).mod?.LinkBanner;
  return C ? <C c={c} /> : null;
}
export function RequestBarLazy({ r }: { r: P.RequestView }) {
  const C = requestsChunk.use(true).mod?.RequestBar;
  return C ? <C r={r} /> : null;
}
export function RequestSentMarkLazy({ convs }: { convs: P.ConversationView[] }) {
  const need = convs.some((c) => !!c.pending && !c.pending.incoming);
  const C = requestsChunk.use(need).mod?.RequestSentMark;
  return C ? <C convs={convs} /> : null;
}
export function RequestSentNoteLazy({ c }: { c: P.ConversationView | undefined }) {
  const need = !!c?.pending && !c.pending.incoming;
  const C = requestsChunk.use(need).mod?.RequestSentNote;
  return C ? <C c={c} /> : null;
}
