import { sendBlocker } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { useLayoutEffect } from 'preact/hooks';
import { isMailPlace, isMailThread } from '../../mail/chats.ts';
import { needsRecipients, replyOf } from '../../mail/threadReply.ts';
import { composerSender, sendingAccounts } from '../../model.ts';
import { phone } from '../../phone.ts';
import { heldRequest } from '../../requestsSummary.ts';
import { db, mailRev, timelines, toast } from '../../state.ts';
import { editMailFromChat, InPlaceComposerLazy, mailCompose, mailSlot, sendMailFromChat } from '../mail/lazy.tsx';
import { onlyOf, pickSubject, subjectOf } from '../MailChat.tsx';
import { Composer } from './Composer.tsx';

/** Why the composer cannot send here, or null. */
export function composerBlocker(c: P.ConversationView, accountId?: string): string | null {
  // An open message request is read-only until accepted (docs/add.md).
  if (heldRequest(db.requests, c.id)) return 'Accept the message request first, under Requests';
  // Mail (mail/chats.ts): the mail account's own say on sending.
  if (isMailPlace(c.id)) return mailBlocker(c.vantages[0]?.accountId);
  return sendBlocker(c, composerSender(sendingAccounts(c), accountId));
}

/** Why a mail account cannot send from a chat now, or null. */
function mailBlocker(accountId: string | undefined): string | null {
  mailRev.value;
  const a = accountId ? db.mail.accounts.get(accountId) : undefined;
  if (!a) return 'This mail account is gone';
  if (a.level !== 'write') return `${a.address ?? a.label} is read-only here: dither-accounts did not grant sending`;
  if (a.send.ok === false) return `Sending from ${a.address ?? a.label} is off${a.send.why ? `: ${a.send.why}` : ''}`;
  return null;
}

/** Where a mail chat's box sends: the thread its pill says (or the one replied to), that thread's newest message here, and who. */
function mailFrom(place: string, tkey: string, reply: P.MessageView | null) {
  const held = timelines.get(tkey)?.messages ?? [];
  const pick = isMailThread(place) ? { threadId: place, subject: null } : subjectOf(place);
  const threadId = reply?.mail?.threadId ?? pick.threadId;
  const latest = [...held].reverse().find((m) => m.mail && m.mail.threadId === threadId) ?? null;
  // A thread's box: everyone on it, or the one person its pill picked (MailChat.tsx MailThreadLead).
  const one = isMailThread(place) ? onlyOf(place) : null;
  return { pick, threadId, latest, one };
}

/**
 * A chat box's mail send (mail/chatsend.ts): into the thread the subject chip says (or the one replied to), the newest
 * message of it as the timeline holds it answered. False when it did not go: the text stays in the box.
 */
export function mailPost(place: string, tkey: string, reply: P.MessageView | null) {
  return async (body: string) => {
    const { pick, threadId, latest, one } = mailFrom(place, tkey, reply);
    if (isMailThread(place) && (!replyOf(place) || needsRecipients(place, reply?.mail ? reply : latest))) {
      toast({ kind: 'error', title: 'Review recipients', body: 'Choose who should receive this draft before sending.' });
      return false;
    }
    const r = await sendMailFromChat({ place, text: body, subject: reply ? null : pick.subject, threadId, replyTo: reply?.mail ? reply : null, latest, only: one ? [one] : null });
    if (!r.ok) toast({ kind: 'error', title: 'The mail did not go', body: r.error });
    else {
      // A new subject is one mail's: the next goes on with the thread it starts, which the pill then follows.
      if (pick.subject !== null && !reply) pickSubject(place, null);
    }
    return r.ok;
  };
}

/**
 * A mail chat's box (docs/mail.md "The full editor in a chat"): the chat box, with a button that opens the full mail
 * editor on what it holds; on a computer the editor then takes the box's place, the thread right above it, until it
 * is sent, closed (the draft is kept, and the line over the box says "Draft") or popped out into a window of its own.
 * Leaving the chat closes it the same way. An answer started elsewhere on a thread this chat shows (a message's menu,
 * the `r` and `a` keys, an Undo) opens here too.
 */
export function MailBox({ tkey, ...p }: Parameters<typeof Composer>[0] & { /** The chat's timeline; null while the box is not a mail chat's (a person's other routes): then it is the chat box as it is. */ tkey: string | null }) {
  const place = p.targets.convId;
  const onPhone = phone.value;
  const open = mailCompose.value;
  // Set as the box is drawn, not a frame later: an answer in that frame (`r` typed ahead on a busy page) found the chat
  // before's slot, or none, and opened in a window of its own.
  useLayoutEffect(() => {
    if (onPhone || !tkey) return;
    const has = (threadId: string) => (isMailThread(place) ? threadId === place : !!timelines.get(tkey)?.messages.some((m) => m.mail?.threadId === threadId));
    mailSlot.value = { place, has };
    return () => {
      if (mailSlot.peek()?.place === place) mailSlot.value = null;
    };
  }, [place, tkey, onPhone]);
  if (!tkey) return <Composer {...p} />;
  if (!onPhone && open?.inPlace === place) return <InPlaceComposerLazy open={open} />;
  const reply = p.reply;
  return (
    <Composer
      {...p}
      full={async (text) => {
        const o = mailFrom(place, tkey, reply);
        const r = await editMailFromChat({ place, text, subject: reply ? null : o.pick.subject, threadId: o.threadId, replyTo: reply?.mail ? reply : null, latest: o.latest, only: o.one ? [o.one] : null });
        if (!r.ok) toast({ kind: 'error', title: 'The editor did not open', body: r.error });
        return r.ok && r.moved;
      }}
    />
  );
}

/** The mail editor has this chat's box's place now (MailBox): the line over the box gives way to the editor's own. */
export const editorIn = (place: string) => !phone.value && mailCompose.value?.inPlace === place;

/** The subjects of the mail threads a timeline holds, newest first: what the subject chip offers. */
export function heldSubjects(tkey: string): { threadId: string; subject: string }[] {
  const out = new Map<string, string>();
  const ms = timelines.get(tkey)?.messages ?? [];
  for (let i = ms.length - 1; i >= 0; i--) {
    const x = ms[i].mail;
    if (x && !out.has(x.threadId)) out.set(x.threadId, x.subject);
  }
  return [...out].map(([threadId, subject]) => ({ threadId, subject }));
}
