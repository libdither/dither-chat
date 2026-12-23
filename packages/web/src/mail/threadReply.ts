import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { timelines } from '../store.ts';
import { isMailThread } from './chats.ts';

/** Reply all is relative to a particular mail. A missing reference needs an explicit choice. */
export interface ThreadReply {
  messageId: string | null;
  only: P.MailAddressView | null;
}

const replies = signal<Record<string, ThreadReply>>({});
export const replyOf = (place: string): ThreadReply | undefined => replies.value[place];

export function setThreadReply(place: string, target?: ThreadReply) {
  if (replies.peek()[place] === target) return;
  const next = { ...replies.peek() };
  if (target) next[place] = target;
  else delete next[place];
  replies.value = next;
}

export function threadMessage(place: string, reply?: P.MessageView | null) {
  if (reply?.mail?.threadId === place) return reply;
  return [...(timelines.get(`c:${place}`)?.messages ?? [])].reverse().find((m) => m.mail?.threadId === place);
}

export function needsRecipients(place: string, answer?: P.MessageView | null) {
  const target = replyOf(place);
  return !!target && !target.only && (!target.messageId || target.messageId !== answer?.id);
}

const review: ThreadReply = { messageId: null, only: null };

// Keep words and addressees in one write, including when a pending keystroke is flushed on pagehide.
const prefix = '\0mail:';
export function packDraft(place: string, text: string, target = replyOf(place)) {
  return text && isMailThread(place) ? prefix + JSON.stringify({ text, target: target ?? review }) : text;
}

function validTarget(t: ThreadReply | undefined) {
  if (!t || !(t.messageId === null || typeof t.messageId === 'string')) return false;
  const a = t.only;
  return a === null || (typeof a?.email === 'string' && !!a.email.trim() && (a.name === null || typeof a.name === 'string'));
}

export function readBox(place: string) {
  const raw = localStorage.getItem(`dither-chat:draft:${place}`) ?? '';
  if (!isMailThread(place) || !raw) return { text: raw };
  if (raw.startsWith(prefix)) {
    try {
      const { text, target } = JSON.parse(raw.slice(prefix.length)) as { text: string; target?: ThreadReply };
      if (typeof text === 'string') return { text, target: validTarget(target) ? target : review };
    } catch {}
  }
  // Older or damaged drafts may have been private. Preserve the words and ask again.
  return { text: raw, target: review };
}

/** A send or Undo may finish after its composer has been replaced or closed. */
export const threadBoxes = new Map<string, { text: () => string; replace: (text: string) => void }>();

export function restoreThreadReply(place: string, text: string, draft: P.MailDraft, privateReply: boolean) {
  const box = threadBoxes.get(place);
  const target = { messageId: draft.replyTo, only: privateReply ? draft.to[0] : null };
  const recipients = validTarget(target) ? target : review;
  try {
    if ((box?.text() ?? readBox(place).text).trim()) return false;
    localStorage.setItem(`dither-chat:draft:${place}`, packDraft(place, text, recipients));
  } catch {
    return false;
  }
  if (box) {
    setThreadReply(place, recipients);
    box.replace(text);
  }
  return true;
}
