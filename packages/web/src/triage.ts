/**
 * Marking triage's decisions (docs/notifications.md, marks.ts): "Should have alerted", "Alert was wrong" and "Less
 * like this", on a chat message or a mail message. The hub's models learn from the marks; this keeps what it says it
 * learned, the bars alerts start at, and the level of the phone's list.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { isMailId, type Markable } from './marks.ts';
import { api, inbox, mailTriage, patchMessage } from './state.ts';
import { eventHooks } from './store.ts';
import { details } from './mail/held.ts';
import { changed, mailChanged } from './versions.ts';

export type { Markable };

/** What the hub learned, as of the last mark or look. */
export const triagePolicy = signal<P.TriagePolicyView | null>(null);

eventHooks.add((ev) => {
  if (ev.t === 'triagePolicy') triagePolicy.value = ev.policy;
});

/** The marks on every copy of a message the page holds: the inbox's, the timelines', mail's board and reader. */
export function setMarks(id: string, marks: P.TriageMarks, rating?: P.TriageView['rating'] | null, answer?: P.BellAnswer | null) {
  const put = (t: P.TriageView): P.TriageView => ({
    ...t,
    marks,
    rating: rating === undefined ? t.rating : rating ?? undefined,
    answer: answer === undefined ? t.answer : answer ?? undefined,
  });
  if (isMailId(id)) {
    mailTriage.value = mailTriage.value.map((m) => (m.id === id ? { ...m, triage: put(m.triage) } : m));
    // The reader's copy of the message too.
    for (const d of details.values()) {
      const i = d.messages.findIndex((m) => m.id === id);
      if (i >= 0 && d.messages[i].triage) d.messages[i] = { ...d.messages[i], triage: put(d.messages[i].triage!) };
    }
    changed('inbox');
    mailChanged();
    return;
  }
  const patch = (m: P.MessageView): P.MessageView => (m.triage ? { ...m, triage: put(m.triage) } : m);
  inbox.value = inbox.value.map((m) => (m.id === id ? patch(m) : m));
  patchMessage(id, patch);
}

export async function loadPolicy() {
  try {
    triagePolicy.value = await api<P.TriagePolicyView>('/api/triage/policy');
  } catch {}
}

/** Forget something it learned, for good; or let it be learned again. */
export async function forgetFactor(key: string, rejected: boolean) {
  triagePolicy.value = await api<P.TriagePolicyView>(`/api/triage/factors/${encodeURIComponent(key)}`, { body: { rejected } });
}

/** How well "needs a reply" chances matched what you did (docs/inbox.md, "Needs a reply"): How it sorts shows it. */
export const needsCalibration = signal<P.NeedsReplyCalibration | null>(null);

export async function loadNeedsCalibration() {
  try {
    needsCalibration.value = await api<P.NeedsReplyCalibration>('/api/attention/needs-reply');
  } catch {}
}

export async function relearn() {
  triagePolicy.value = await api<P.TriagePolicyView>('/api/triage/policy/relearn', { body: {} });
}
