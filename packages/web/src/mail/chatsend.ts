/**
 * What a chat box sends as mail (docs/mail.md "Mail as chats", "Writing from a chat"): in the mail chunk with the rest
 * of sending, loaded when a chat with mail opens its box.
 */
import type * as P from '@dither-chat/protocol';
import { api } from '../api.ts';
import { db } from '../state.ts';
import { mailChanged } from '../versions.ts';
import { details } from './held.ts';
import { chatSends, isEmailRoute, loadMailThread, mailThread } from './chats.ts';
import { draftPreview, readDraft, saveDraft, send as sendDraft, timeZone } from './drafts.ts';
import { openCompose } from '../ui/mail/lazy.tsx';

/**
 * What a chat box sends as mail. In a person's chat, an email route goes to that person only: in the thread
 * `threadId` (the subject chip's pick) as a reply to its newest message, or, with `subject`, as a new thread. In a
 * thread's own chat, everyone on it (reply all). `replyTo`: a message picked with Reply, answered in its thread.
 */
interface ChatMail {
  place: string;
  text: string;
  /** A new thread's subject (an email route only). */
  subject?: string | null;
  /** The thread an email route's message goes into; the latest when not said. */
  threadId?: string | null;
  /** An exact reference restored by Undo or reload. */
  reference?: string;
  replyTo?: P.MessageView | null;
  /** The newest message of the thread it goes into, from the timeline. */
  latest?: P.MessageView | null;
  /** A thread's own chat: only these of it (the box's "Only Alice"), not everyone. */
  only?: P.MailAddressView[] | null;
}

/** The mail a chat box's words make: who it goes to and what it answers, nothing sent. `key`: its thread's draft, when it answers one. */
async function draftFromChat(o: ChatMail, editor = false): Promise<{ draft: P.MailDraft; threadId: string | null; key: string | null } | { error: string }> {
  const answer = o.replyTo?.mail ? o.replyTo : o.latest?.mail ? o.latest : null;
  const start = (kind: P.MailComposeKind, of: { message: string } | { account: string }) =>
    api<P.MailComposeStart>(`/api/mail/compose?${new URLSearchParams({ kind, ...of, ...(timeZone() ? { tz: timeZone()! } : {}) })}`).catch((e) => e as Error);
  if (isEmailRoute(o.place)) {
    const ch = db.mail.chats.get(o.place);
    if (!ch) return { error: 'This email route is gone.' };
    const to = [{ name: db.persons.get(ch.personId)?.name ?? null, email: ch.address }];
    if (o.subject != null) {
      // The box sends a mail with no subject as "(no subject)"; the editor leaves its subject line to be filled in.
      const draft = blank(ch.accountId, 'new', null, to, o.subject?.trim() || (editor ? '' : '(no subject)'), o.text);
      if (!editor) return { draft, threadId: null, key: null };
      // A new mail's draft has a key of its own, which the hub gives.
      const s = await start('new', { account: ch.accountId });
      return s instanceof Error ? { error: s.message } : { draft, threadId: null, key: s.draftKey };
    }
    if (!o.threadId) return { error: 'Choose a thread or start a new subject.' };
    // A person's timeline may not reach this thread. A missing exact reference must never become a different reply.
    let message = answer?.id;
    if (!message) {
      const id = o.threadId;
      const find = () => details.get(id)?.messages?.filter((m) => m.threadId === id && m.accountId === ch.accountId && (!o.reference || m.id === o.reference)).at(-1);
      if (!find()) await loadMailThread(id, { quiet: true });
      message = find()?.id;
    }
    if (!message) return { error: 'Could not load the selected message. Choose a thread or try again.' };
    const s = await start('reply', { message });
    if (s instanceof Error) return { error: s.message };
    // Only them: the box's audience is the place it is in.
    return { draft: { ...s.draft, to, cc: [], bcc: [], text: o.text, quote: false, html: null, files: [], forwardParts: [] }, threadId: o.threadId, key: s.draftKey };
  }
  if (!mailThread(o.place) && !answer) return { error: 'This thread is not loaded yet.' };
  if (!answer) return { error: 'Open the thread once its messages have loaded.' };
  const s = await start('replyAll', { message: answer.id });
  if (s instanceof Error) return { error: s.message };
  let draft: P.MailDraft = { ...s.draft, text: o.text, quote: false, html: null, files: [], forwardParts: [] };
  // "Only Alice": the reply all, to her alone; the thread then marks it "to Alice only" (the hub's MessageMailView.only).
  if (o.only?.length) draft = { ...draft, to: o.only.map((a) => ({ name: a.name, email: a.email })), cc: [], bcc: [] };
  return { draft, threadId: answer.mail!.threadId, key: s.draftKey };
}

/**
 * The box's words opened in the full editor, in the box's place (docs/mail.md "The full editor in a chat"): the mail
 * the box would have sent (the same people, the same thread), with no quote, since the thread is right above. Kept as
 * a draft at once, so the words are safe whatever closes the editor. A thread that has a draft already opens that
 * draft as it is, and the box keeps its words: `moved` says whether the box's words went into the editor.
 */
export async function editFromChat(o: ChatMail): Promise<{ ok: true; moved: boolean } | { ok: false; error: string }> {
  if (o.threadId && o.subject == null) {
    const threadId = o.threadId;
    const preview = draftPreview(`t:${threadId}`);
    if (preview) {
      openCompose({ kind: preview.draft.kind, draftKey: preview.key, threadId, inPlace: o.place });
      return { ok: true, moved: false };
    }
    const had = await readDraft(`t:${threadId}`);
    if (had) {
      openCompose({ kind: had.draft.kind, draftKey: `t:${threadId}`, draft: had.draft, threadId, inPlace: o.place });
      return { ok: true, moved: false };
    }
  }
  const made = await draftFromChat(o, true);
  if ('error' in made) return { ok: false, error: made.error };
  if (!made.key) return { ok: false, error: 'This mail has nowhere to be kept as a draft.' };
  if (o.text.trim()) saveDraft(made.key, made.draft);
  openCompose({ kind: made.draft.kind, draftKey: made.key, draft: made.draft, threadId: made.threadId ?? undefined, messageId: made.draft.replyTo ?? undefined, accountId: made.draft.accountId, inPlace: o.place });
  return { ok: true, moved: true };
}

export async function sendFromChat(o: ChatMail): Promise<{ ok: true } | { ok: false; error: string }> {
  const clientId = 'chat-' + Math.random().toString(36).slice(2);
  const made = await draftFromChat(o);
  if ('error' in made) return { ok: false, error: made.error };
  const draft = made.draft;
  const first = (a: P.MailAddressView) => (a.name || a.email.split('@')[0]).split(/\s+/)[0];
  chatSends.set(clientId, { place: o.place, text: o.text, subject: draft.subject, newSubject: o.subject ?? undefined, ts: Date.now(), ...(o.only?.length ? { only: o.only.map(first) } : {}) });
  mailChanged();
  const r = await sendDraft(`chat:${clientId}`, draft, clientId);
  if (!r.ok) {
    chatSends.delete(clientId);
    mailChanged();
    return { ok: false, error: r.error };
  }
  return { ok: true };
}

function blank(accountId: string, kind: P.MailComposeKind, replyTo: string | null, to: P.MailAddressView[], subject: string, text: string): P.MailDraft {
  return { accountId, kind, replyTo, from: null, to, cc: [], bcc: [], subject, text, quote: false, files: [], forwardParts: [], html: null };
}
