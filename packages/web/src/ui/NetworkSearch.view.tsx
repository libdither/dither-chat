import type * as P from '@dither-chat/protocol';
import type { NetworkState } from './useNetworkSearch.ts';
import type { ComponentChildren } from 'preact';
import { Icon } from './icons.tsx';
import { SearchError } from './SearchError.view.tsx';

const RANKED: Record<P.NetSearchView['ranked'], string> = { jev: 'Ordered by jev', keyword: 'Ordered by keywords', local: 'Ordered by your own messages' };

interface Props {
  names: string;
  few: boolean;
  hasHits: boolean;
  state: NetworkState;
  retry: () => void;
  start: () => void;
  more: () => void;
  loading: ComponentChildren;
  places: ComponentChildren;
  children: ComponentChildren;
}

export function NetworkSearchView({ names, few, hasHits, state, retry, start, more, loading, places, children }: Props) {
  const { view } = state;
  const busy = state.tag === 'asking';
  const failed = state.tag === 'failed';
  const finished = !failed && view && !view.running && view.places.length > 0;
  return (
    <section class={`net-search ${few && !view ? 'offer' : ''}`} aria-label="On the networks">
      <h3 class="net-search-head">
        <Icon name="globe" size={14} /> On the networks
        {view && view.places.length > 0 && <small>{RANKED[view.ranked]}</small>}
      </h3>
      {!view && !failed && (
        <>
          {few && <p class="set-help net-search-why">Only what your accounts have fetched is stored here. {names} can search their own servers for the rest.</p>}
          <button class={`btn small ${few ? 'primary' : 'ghost'} net-search-go`} disabled={busy} onClick={start}>
            <Icon name="search" size={13} /> Search {names} too
          </button>
        </>
      )}
      {!failed && ((busy && !view) || (view?.running && !view.places.length)) && loading}
      {view && view.places.length > 0 && (
        <ul class="ns-places" aria-live="polite">
          {places}
        </ul>
      )}
      {view?.note && <p class="set-help net-search-note">{view.note}</p>}
      {failed && (
        <SearchError class="set-help net-search-note net-search-error" message={state.error} retry={retry} />
      )}
      {children}
      {finished && !hasHits && <p class="set-help net-search-note">{view.hits.length ? 'Nothing new: what they found is already above.' : 'Nothing found there.'}</p>}
      {!failed && view && view.left > 0 && view.places.length > 0 && (
        <button class="btn ghost small search-more" disabled={busy} onClick={more}>
          Search {view.left} more place{view.left === 1 ? '' : 's'}
        </button>
      )}
    </section>
  );
}
