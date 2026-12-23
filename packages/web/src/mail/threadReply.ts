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

// Keep words and addressees in one write, including when a pending keystroke is flushed on pagehide.
const prefix = '\0mail:';
export function packDraft(place: string, text: string) {
  return text && isMailThread(place) ? prefix + JSON.stringify({ text, target: replyOf(place) }) : text;
}

export function readBox(place: string) {
  const raw = localStorage.getItem(`dither-chat:draft:${place}`) ?? '';
  if (!isMailThread(place) || !raw) return { text: raw };
  if (raw.startsWith(prefix)) {
    const { text, target } = JSON.parse(raw.slice(prefix.length)) as { text: string; target: ThreadReply };
    return { text, target };
  }
  // Older drafts kept only the text. It could have been private.
  return { text: raw, target: { messageId: null, only: null } };
}
