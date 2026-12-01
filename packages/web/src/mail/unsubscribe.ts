/**
 * Unsubscribe suggestions on the page (docs/mail.md "Unsubscribing"): senders you rarely open, from
 * GET /api/mail/unsubscribe, and what you chose for each. Nothing is done for a sender until you press its button.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { api } from '../state.ts';

export const unsubscribePage = signal<P.MailUnsubscribePage | null>(null);
/** Senders a choice is on its way for. */
export const unsubscribeBusy = signal<ReadonlySet<string>>(new Set());
/** What the last choice for a sender came to, shown on its row: "Unsubscribed", or what went wrong. */
export const unsubscribeNotes = signal<ReadonlyMap<string, { ok: boolean; text: string; url?: string }>>(new Map());
let loading: Promise<void> | null = null;

export function loadUnsubscribe(): Promise<void> {
  loading ??= api<P.MailUnsubscribePage>('/api/mail/unsubscribe')
    .then((p) => void (unsubscribePage.value = p))
    .catch(() => {})
    .finally(() => (loading = null));
  return loading;
}

const busy = (address: string, on: boolean) => {
  const s = new Set(unsubscribeBusy.value);
  if (on) s.add(address);
  else s.delete(address);
  unsubscribeBusy.value = s;
};
const note = (address: string, n: { ok: boolean; text: string; url?: string } | null) => {
  const m = new Map(unsubscribeNotes.value);
  if (n) m.set(address, n);
  else m.delete(address);
  unsubscribeNotes.value = m;
};

const DONE: Record<P.MailUnsubscribeMethod, string> = {
  'one-click': 'Unsubscribed',
  mailto: 'Unsubscribe mail sent',
  link: 'Opened their page: finish there',
};

/** Unsubscribe now, the way its mail gives; a page to finish yourself opens in a new tab. */
export async function unsubscribe(address: string): Promise<void> {
  busy(address, true);
  try {
    const r = await api<P.MailUnsubscribeResult>('/api/mail/unsubscribe', { body: { address } });
    if (r.state === 'opened' && r.url) window.open(r.url, '_blank', 'noopener,noreferrer');
    note(address, r.state === 'failed' ? { ok: false, text: r.error ?? 'It did not work', url: r.url } : { ok: true, text: r.method ? DONE[r.method] : 'Done' });
  } catch (e) {
    note(address, { ok: false, text: (e as Error).message });
  } finally {
    busy(address, false);
    void loadUnsubscribe();
  }
}

/** Keep a sender (no longer suggested), or take any choice for it back (`keep` false). */
export async function keepSender(address: string, keep: boolean): Promise<void> {
  busy(address, true);
  try {
    await api('/api/mail/unsubscribe/keep', { body: { address, keep } });
    note(address, null);
  } finally {
    busy(address, false);
    await loadUnsubscribe();
  }
}
