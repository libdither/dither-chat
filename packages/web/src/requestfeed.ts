/**
 * Request feed state & history loader (docs/add.md "Requests"): backs the ranked Requests inbox row (matching
 * approval chats like Alerts / Accounts) and the paginated chronological Requests chat pane.
 */
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import type { RequestHistorySummary } from './requests.ts';
import { absorbIdentities, api, eventHooks, freshHooks } from './state.ts';

export const requestSummary = signal<RequestHistorySummary | null>(null);
export const requestFeedRev = signal(0);

let inflight: Promise<void> | null = null;

/** Lightweight summary load (limit=1) so the Requests inbox row stays ranked even when 0 requests are open. */
export function loadRequestSummary(): Promise<void> {
  if (inflight) return inflight;
  inflight = api<P.RequestHistoryView>('/api/requests/history?limit=1')
    .then((r) => {
      if (r.identities.length) absorbIdentities(r.identities);
      requestSummary.value = { lastAt: r.lastAt, total: r.total, latest: r.requests[0] ?? null };
      requestFeedRev.value++;
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Fetch one page of request history (open + closed), newest first within the page. */
export async function fetchRequestHistory(before?: number | null, limit = 50): Promise<P.RequestHistoryView> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (typeof before === 'number' && Number.isFinite(before)) qs.set('before', String(before));
  const r = await api<P.RequestHistoryView>(`/api/requests/history?${qs}`);
  if (r.identities.length) absorbIdentities(r.identities);
  if (before == null) {
    requestSummary.value = { lastAt: r.lastAt, total: r.total, latest: r.requests[0] ?? null };
    requestFeedRev.value++;
  }
  return r;
}

/** Optimistically reflect an answered request in the inbox row summary while the hub refresh lands. */
export function noteRequestResolved(r: P.RequestView, resolution: P.RequestResolution, at = Date.now()) {
  const prev = requestSummary.peek();
  const closed: P.RequestView = { ...r, resolution, resolvedAt: at, answers: [] };
  requestSummary.value = {
    lastAt: Math.max(prev?.lastAt ?? 0, at),
    total: Math.max(prev?.total ?? 0, 1),
    latest: closed,
  };
  requestFeedRev.value++;
}

eventHooks.add((ev) => {
  if (ev.t === 'requests') void loadRequestSummary();
});
freshHooks.add(() => void loadRequestSummary());
