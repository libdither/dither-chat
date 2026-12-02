/**
 * A bulk sender as its thread's header shows it (docs/mail.md "Unsubscribing"), from
 * GET /api/mail/unsubscribe?address=&thread=: how much of its mail you open, whether answers to it go anywhere, and how to
 * unsubscribe. Nothing is done for a sender until you press Unsubscribe.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { api, toast } from '../state.ts';

/** By `senderKey`: a sender as seen from one thread (its counts leave that thread out). */
export const senders = signal<ReadonlyMap<string, P.MailSenderView>>(new Map());
/** Senders an unsubscribe is on its way for. */
export const unsubscribeBusy = signal<ReadonlySet<string>>(new Set());
const loading = new Map<string, Promise<void>>();

export const senderKey = (address: string, threadId: string) => `${address.toLowerCase()} ${threadId}`;

export function loadSender(address: string, threadId: string): Promise<void> {
  const a = address.toLowerCase();
  const key = senderKey(a, threadId);
  let p = loading.get(key);
  if (!p) {
    p = api<P.MailSenderView>(`/api/mail/unsubscribe?address=${encodeURIComponent(a)}&thread=${encodeURIComponent(threadId)}`)
      .then((v) => void (senders.value = new Map(senders.value).set(key, v)))
      .catch(() => {})
      .finally(() => loading.delete(key));
    loading.set(key, p);
  }
  return p;
}

const busy = (address: string, on: boolean) => {
  const s = new Set(unsubscribeBusy.value);
  if (on) s.add(address);
  else s.delete(address);
  unsubscribeBusy.value = s;
};

const DONE: Record<P.MailUnsubscribeMethod, string> = {
  'one-click': 'Unsubscribed',
  mailto: 'Unsubscribe mail sent',
  link: 'Opened their page: finish there',
};

const open = (url: string) => window.open(url, '_blank', 'noopener,noreferrer');

/** Unsubscribe now, the way its mail gives; a page to finish yourself opens in a new tab. A toast says how it went. */
export async function unsubscribe(address: string, threadId: string): Promise<void> {
  const a = address.toLowerCase();
  busy(a, true);
  try {
    const r = await api<P.MailUnsubscribeResult>('/api/mail/unsubscribe', { body: { address: a } });
    if (r.state === 'opened' && r.url) open(r.url);
    if (r.state === 'failed') toast({ kind: 'error', title: 'Unsubscribing did not work', body: r.error ?? '', ...(r.url ? { action: () => open(r.url!), actionLabel: 'Open their page' } : {}) });
    else toast({ kind: 'info', title: r.method ? DONE[r.method] : 'Done', body: a });
  } catch (e) {
    toast({ kind: 'error', title: 'Unsubscribing did not work', body: (e as Error).message });
  } finally {
    busy(a, false);
    await loadSender(a, threadId);
  }
}
