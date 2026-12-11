/**
 * Events (docs/events.md) on the Feed page: their card and page are a chunk of their own, loaded the first time a feed
 * holds an event, so the Feed page's chunk carries none of it for people with no event site.
 */
import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { Empty } from '../bits.tsx';
import { lazyChunk } from '../lazy.ts';
import { Loading } from '../Loader.tsx';

const chunk = lazyChunk(() => import('./Event.tsx'));

/** An event in a feed; until its chunk comes, a plain row with its title, so the list keeps its place. */
export function EventCardLazy(props: { e: P.FeedEntryView; reason?: ComponentChildren; onOpen: () => void }) {
  const { mod } = chunk.use();
  if (mod) return <mod.EventCard {...props} />;
  return <Loading inline label={props.e.post.title || 'An event'} />;
}

/** An event's page, opened from its card. */
export function EventViewLazy(props: { network: P.Network; event: string; onBack: () => void }) {
  const { mod, failed, retry } = chunk.use();
  if (mod) return <mod.EventView {...props} />;
  return (
    <section class="pane">
      {failed ? (
        <Empty icon="alert" title="Could not load the event">
          Check the connection to the hub, then try again.
          <div style="margin-top: 12px">
            <button class="btn" onClick={retry}>
              Try again
            </button>
          </div>
        </Empty>
      ) : (
        <Loading fill />
      )}
    </section>
  );
}
