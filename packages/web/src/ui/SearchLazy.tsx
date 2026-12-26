/**
 * Search's page, loaded when first opened (docs/search.md, "In the app"): its tabs, chips, ranking reasons and Jump to
 * are a chunk of their own (Search.tsx), so the app's first load does not carry them. What must be there from the
 * start stays here: Ctrl+F. Full search results rendered inline under the inbox's box (`InboxSearch`) live in the same
 * chunk, which the box starts loading on focus.
 */
import { useEffect } from 'preact/hooks';
import { countKey } from '../clicklog.ts';
import { fitsSplit } from '../panes.ts';
import { phone } from '../phone.ts';
import { lazyChunk } from './lazy.ts';
import { LoadFailure } from './LoadFailure.view.tsx';
import { Loading } from './Loader.tsx';
import { resolveNavigation, resolveScopeRoot } from './navigation.tsx';

const chunk = lazyChunk(() =>
  // Named, so the check for unused exports sees all three used.
  import('./Search.tsx').then((m) => ({ default: m.default, InboxSearch: m.InboxSearch, SearchSidebarPane: m.SearchSidebarPane })),
);
/** Starts loading the page; the inbox's box calls it on focus, so the page is usually there by the first key. */
export const preloadSearch = () => chunk.load().catch(() => {});

/** `onBack` when searching is a page (one conversation's): App knows where that goes back to. */
export function SearchPane(props: { q: string; onBack?: () => void; sidebar?: boolean; activeMsg?: string }) {
  const { mod: m, failed, retry } = chunk.use();
  if (m) return <m.default {...props} />;
  return (
    <section class="pane search-pane">
      {failed ? <LoadFailure pane what="search" retry={retry} /> : <Loading fill label="Loading…" />}
    </section>
  );
}

/** Desktop split-search sidebar, kept in the lazy Search chunk so its scope code stays out of startup. */
export function SearchSidebarPane(props: { q: string; activeMsg?: string }) {
  const { mod: m, failed, retry } = chunk.use();
  if (m) return <m.SearchSidebarPane {...props} />;
  return (
    <div class="sidebar-inner">
      <section class="pane search-pane">
        {failed ? <LoadFailure pane what="search" retry={retry} /> : <Loading fill label="Loading…" />}
      </section>
    </div>
  );
}

/** Full search results rendered directly inside the Inbox list (`Search.tsx` `InboxSearch`). */
export function InboxSearchLazy(props: { q: string; setQ: (next: string) => void; submitSeq: number; skip: Set<string>; activeMsg?: string }) {
  const { mod: m, failed, retry } = chunk.use();
  if (m) return <m.InboxSearch {...props} />;
  if (failed) return <LoadFailure what="search" retry={retry} />;
  return <p class="inbox-found-note">Searching…</p>;
}

/** Ctrl+F: search the chat you are in, or with search open, go to its box. */
export function FindShortcut() {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return;
      e.preventDefault();
      countKey('keys: Ctrl+F (search)');
      const nav = resolveNavigation(e.target);
      const r = nav.currentRoute();
      const scopeRoot = resolveScopeRoot(e.target);
      const input = (scopeRoot ?? document).querySelector<HTMLInputElement>('.search-pane .search-main input');
      if (r.view === 'search' && input && (!r.conv || scopeRoot !== null)) return (input.focus(), input.select());
      const conv = r.view !== 'profile' && 'conv' in r ? r.conv : undefined;
      const keepConv = !!conv && !phone.value && fitsSplit();
      nav.go({ view: 'search', q: conv ? `in:${conv}` : '', ...(keepConv ? { conv } : {}) });
      if (keepConv && input) (input.focus(), input.select());
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  return null;
}
