import { searchOp, setSearchOp, type SearchPage } from '@dither-chat/protocol';
import { absorbIdentities, api } from '../state.ts';

/** Only the current request can populate the shared identity cache. */
async function read(path: string, signal: AbortSignal) {
  const page = await api<SearchPage>(path, { signal });
  if (!signal.aborted) absorbIdentities(page.identities, { quietUnasked: true });
  return page;
}

export function inboxPage(q: string, signal: AbortSignal) {
  const asked = searchOp(q, 'sort') ? q : setSearchOp(q, 'sort', 'newest');
  return read(`/api/search?q=${encodeURIComponent(asked)}&limit=3&typing=1`, signal);
}

interface Search { query: string; typing: boolean }

export function firstPage({ query, typing }: Search, signal: AbortSignal) {
  return read(`/api/search?q=${encodeURIComponent(query)}&context=1${typing ? '&typing=1' : ''}`, signal);
}

export async function nextPage({ query }: Search, from: SearchPage, signal: AbortSignal) {
  if (!from.next) return from;
  const q = encodeURIComponent(from.corrected ?? query);
  const page = await read(`/api/search?q=${q}&context=1&cursor=${encodeURIComponent(from.next)}`, signal);
  return { ...page, corrected: from.corrected, top: from.top, hits: [...from.hits, ...page.hits] };
}
