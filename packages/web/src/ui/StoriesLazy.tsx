/**
 * Stories on a person's or a group's page (docs/media-kinds.md): asked for only where an account has them (capability
 * 'stories', Signal with its stories setting on), and drawn by Stories.tsx, in the chunk MediaParts.tsx.
 */
import { db, metaRev } from '../state.ts';
import { lazyChunk } from './lazy.ts';

const chunk = lazyChunk(() => import('./MediaParts.tsx'));

/** Some account has stories, on this network. */
const storiesHere = (network: string | undefined) => !!network && [...db.accounts.values()].some((a) => a.network === network && a.capabilities.includes('stories'));

export function Stories({ identityId, conversationId, network }: { identityId?: string; conversationId?: string; network?: string }) {
  metaRev.value; // accounts and what they can do
  const want = storiesHere(network);
  const { mod: m } = chunk.use(want);
  return want && m ? <m.StoriesCard identityId={identityId} conversationId={conversationId} /> : null;
}
