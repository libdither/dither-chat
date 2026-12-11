/** Pure helpers for the Forward dialog (ui/Forward.tsx): result summary and keyboard navigation. */
import type * as P from '@dither-chat/protocol';

/** Toast title, body, and failed destination ids for a batch forward response (including partial failure). */
export function forwardSummary(
  results: readonly P.ForwardResult[],
  nameOf: (conversationId: string) => string,
): { kind: 'info' | 'error'; title: string; body: string; failedIds: string[] } {
  const succeeded = results.filter((x) => x.ok);
  const failed = results.filter((x) => !x.ok);
  const skipped = [...new Set(results.flatMap((x) => x.skipped ?? []))];
  if (!failed.length) {
    return {
      kind: 'info',
      title: results.length === 1 ? `Forwarded to ${nameOf(results[0].conversationId)}` : `Forwarded to ${results.length} conversations`,
      body: skipped.length ? `Left out: ${skipped.join(', ')}` : '',
      failedIds: [],
    };
  }
  const failedNames = failed.map((x) => nameOf(x.conversationId)).join(', ');
  const errors = failed.map((x) => x.error).filter(Boolean).join('; ');
  const title = succeeded.length
    ? `Forwarded to ${succeeded.length} ${succeeded.length === 1 ? 'chat' : 'chats'}; could not forward to ${failedNames}`
    : `Could not forward to ${failedNames}`;
  const body = [errors, skipped.length ? `Left out: ${skipped.join(', ')}` : ''].filter(Boolean).join(' · ');
  return { kind: 'error', title, body, failedIds: failed.map((x) => x.conversationId) };
}

/** Pick a valid enabled row index for keyboard focus, falling back to the first enabled row (or -1 if none). */
export function resolveForwardIndex(rows: readonly { disabled: boolean }[], cur: number): number {
  if (cur >= 0 && cur < rows.length && !rows[cur].disabled) return cur;
  return rows.findIndex((r) => !r.disabled);
}

/** Step keyboard highlight across Forward rows, skipping disabled rows when any enabled row exists. */
export function nextForwardIndex(rows: readonly { disabled: boolean }[], cur: number, dir: 1 | -1): number {
  const n = rows.length;
  if (!n) return -1;
  const start = cur >= 0 && cur < n ? cur : dir === 1 ? -1 : 0;
  for (let step = 1; step <= n; step++) {
    const idx = (start + dir * step + n) % n;
    if (!rows[idx].disabled) return idx;
  }
  return (Math.max(0, start) + dir + n) % n;
}
