import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { db, timelines } from '../store.ts';
import { isEmailRoute, isMailPlace, isMailThread } from './chats.ts';

/** Reply all is relative to a particular mail. A missing reference needs an explicit choice. */
interface ThreadReply {
  messageId: string | null;
  only: P.MailAddressView | null;
}

/** A person's email route can hold several unrelated threads. A string subject starts a new one. */
interface Subject {
  threadId: string | null;
  subject: string | null;
  messageId?: string;
}

type Target = ThreadReply | Subject;
const targets = signal<Record<string, Target>>({});
export const targetOf = (place: string): Target | undefined => targets.value[place];

export function setTarget(place: string, target?: Target) {
  if (targets.peek()[place] === target) return;
  const next = { ...targets.peek() };
  if (target) next[place] = target;
  else delete next[place];
  targets.value = next;
}

export function replyOf(place: string) {
  const t = targetOf(place);
  return t && 'only' in t ? t : undefined;
}

export function subjectOf(place: string): Subject {
  const t = targetOf(place);
  return t && 'threadId' in t ? t : { threadId: db.mail.chats.get(place)?.threadIds[0] ?? null, subject: null };
}

export function threadMessage(place: string, reply?: P.MessageView | null) {
  if (reply?.mail?.threadId === place) return reply;
  return [...(timelines.get(`c:${place}`)?.messages ?? [])].reverse().find((m) => m.mail?.threadId === place);
}

export function needsRecipients(place: string, answer?: P.MessageView | null) {
  const target = replyOf(place);
  return !!target && !target.only && (!target.messageId || target.messageId !== answer?.id);
}

const review = (place: string): Target => isMailThread(place) ? { messageId: null, only: null } : { threadId: null, subject: null };

// Keep words and addressees in one write, including when a pending keystroke is flushed on pagehide.
const prefix = '\0mail:';
export function packDraft(place: string, text: string, target = targetOf(place), reply?: P.MessageView | null) {
  if (!text || !isMailPlace(place)) return text;
  // The reply banner overrides the subject while visible. Keep both so cancelling it restores the previous choice.
  const answer = isEmailRoute(place) && reply?.mail ? { threadId: reply.mail.threadId, messageId: reply.id, subject: null } : undefined;
  return prefix + JSON.stringify({ text, target: target ?? review(place), answer });
}

function validTarget(place: string, t?: Target) {
  if (!t || typeof t !== 'object') return false;
  if (isEmailRoute(place)) {
    if (!('threadId' in t) || (t.messageId !== undefined && typeof t.messageId !== 'string')) return false;
    return t.threadId === null ? typeof t.subject === 'string' : isMailThread(t.threadId) && t.subject === null;
  }
  if (!('only' in t) || !(t.messageId === null || typeof t.messageId === 'string')) return false;
  const a = t.only;
  return a === null || (typeof a?.email === 'string' && !!a.email.trim() && (a.name === null || typeof a.name === 'string'));
}

export function readBox(place: string, replying = false) {
  const raw = localStorage.getItem(`dither-chat:draft:${place}`) ?? '';
  if (!isMailPlace(place) || !raw) return { text: raw };
  if (raw.startsWith(prefix)) {
    try {
      const { text, target, answer } = JSON.parse(raw.slice(prefix.length)) as { text: string; target?: Target; answer?: Subject };
      const saved = replying ? target : answer ?? target;
      if (typeof text === 'string') return { text, target: validTarget(place, saved) ? saved : review(place) };
    } catch {}
  }
  // Older or damaged drafts may have been private. Preserve the words and ask again.
  return { text: raw, target: review(place) };
}

/** A send or Undo may finish after its composer has been replaced or closed. */
export const mailBoxes = new Map<string, { text: () => string; replace: (text: string) => void }>();

// Empty boxes follow new mail unless this visit explicitly selected an older thread.
export function chooseThread(place: string, id?: string) {
  const writing = mailBoxes.get(place)?.text() ?? readBox(place).text;
  setTarget(place, id && (writing || id !== db.mail.chats.get(place)?.threadIds[0]) ? { threadId: id, subject: null } : undefined);
}

export function openSubject(place: string, id?: string) {
  if (!isEmailRoute(place) || (mailBoxes.get(place)?.text() ?? readBox(place).text)) return;
  setTarget(place, id ? { threadId: id, subject: null } : undefined);
}

export function restoreMailReply(place: string, text: string, draft: P.MailDraft, privateReply: boolean, threadId?: string | null) {
  const box = mailBoxes.get(place);
  const target: Target = isMailThread(place)
    ? { messageId: draft.replyTo, only: privateReply ? draft.to[0] : null }
    : draft.replyTo ? { threadId: threadId ?? null, messageId: draft.replyTo, subject: null } : { threadId: null, subject: draft.subject };
  const restored = validTarget(place, target) ? target : review(place);
  try {
    if ((box?.text() ?? readBox(place).text).trim()) return false;
    localStorage.setItem(`dither-chat:draft:${place}`, packDraft(place, text, restored));
  } catch {
    return false;
  }
  if (box) {
    setTarget(place, restored);
    box.replace(text);
  }
  return true;
}
