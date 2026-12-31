/**
 * A copy of the message a push is about, carried in the push itself (docs/notifications.md, "A copy in the push"), so a
 * device that opens from the notification shows it at once, before it reaches the hub, offline too. Only what fits:
 * a push's encrypted record is at most 4096 bytes, and the notification's own fields come first.
 */
import type * as P from '@dither-chat/protocol';

/**
 * The payload's JSON, in bytes, that a push may carry with its copy: 4096 less the encryption's header (86) and tag
 * (16) and padding delimiter (1) is 3993; the rest leaves room for the device id each push names.
 */
export const PUSH_BYTES = 3900;
/** A cut body keeps at least this many characters, or no copy goes. */
const MIN_BODY = 40;

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** The copy for a message, from the store: the message without what a push has no room for. */
export function arrivedCopy(store: { messageView(id: string): P.MessageView | null; conversationView(id: string): P.ConversationView | null }, conversationId: string, messageId: string): P.PushArrived | null {
  const m = store.messageView(messageId);
  const c = store.conversationView(conversationId);
  if (!m || !c || m.conversationId !== conversationId || m.deleted || m.disappears) return null;
  const message = pushMessage(m);
  // The list's preview of this same message says what its body says: sent once (the device fills it in).
  const lastMessage = c.lastMessage && c.lastMessage.id === m.id && c.lastMessage.text === m.body ? { ...c.lastMessage, text: '' } : c.lastMessage;
  return { message, lastMessage, lastMessageAt: c.lastMessageAt, vantages: c.vantages };
}

// The phone can fetch a short window before a tap. Only cache contiguous, durable
// plain texts, never deleted content, edit history, media or disappearing messages.
export function previewWindow(page: P.MessageContext, id: string) {
  const safe = (m: P.MessageView) => !m.deleted && !m.disappears && m.kind === 'text' && !m.attachments.length;
  const i = page.messages.findIndex(m => m.id === id);
  if (i < 0 || !safe(page.messages[i])) return null;
  let a = i, b = i + 1;
  while (a && safe(page.messages[a - 1])) a--;
  while (b < page.messages.length && safe(page.messages[b])) b++;
  return { preview: true, messages: page.messages.slice(a, b).map(pushMessage), hasNewer: page.hasNewer || b < page.messages.length };
}

function pushMessage(m: P.MessageView): P.MessageView {
  return {
    id: m.id,
    conversationId: m.conversationId,
    network: m.network,
    nativeId: m.nativeId,
    authorId: m.authorId,
    ts: m.ts,
    ...(m.liveSeq !== undefined ? { liveSeq: m.liveSeq } : {}),
    editedTs: m.editedTs,
    kind: m.kind,
    body: m.body,
    replyToId: m.replyToId,
    threadId: m.threadId,
    mentionsSelf: m.mentionsSelf,
    deleted: false,
    attachments: m.attachments,
    embeds: [],
    reactions: [],
    seenVia: m.seenVia,
    triage: m.triage,
  };
}

/**
 * The copy that fits beside `payload` (everything else the push carries) within PUSH_BYTES: whole, else without its
 * attachments (marked `cut`), else with its body and the preview's text cut to fit; null when even that does not fit,
 * or when nothing but an empty body would be left.
 */
export function fitArrived(payload: object, copy: P.PushArrived, limit = PUSH_BYTES, previous?: () => P.MessageView[]): P.PushArrived | null {
  const size = (a: P.PushArrived) => bytes({ ...payload, arrived: a });
  if (size(copy) <= limit) {
    if (!previous) return copy;
    // Spend only spare bytes on contiguous text leading up to the alert. Never cut the target to make room.
    const page = previous();
    let result = copy;
    for (let i = page.length - 1; i >= 0; i--) {
      const m = page[i];
      if (m.conversationId !== copy.message.conversationId || m.deleted || m.disappears || m.kind !== 'text' || m.attachments.length || !m.body.trim()) break;
      const next = { ...copy, before: [pushMessage(m), ...(result.before ?? [])] };
      if (size(next) > limit) break;
      result = next;
    }
    return result;
  }
  if (!copy.message.body.trim()) return null;
  const a: P.PushArrived = { ...copy, ...(copy.message.attachments.length ? { cut: true } : {}), message: { ...copy.message, attachments: [] } };
  if (size(a) <= limit) return a;
  // The longest body that fits, found by halving.
  const body = copy.message.body;
  const preview = copy.lastMessage?.id === copy.message.id ? copy.lastMessage : null;
  const cutTo = (n: number): P.PushArrived => {
    const text = cutAt(body, n);
    return {
      ...a,
      cut: true,
      message: { ...a.message, body: text },
      // The list's preview is the same message: no longer than its body.
      ...(preview && preview.text && preview.text.length > text.length ? { lastMessage: { ...preview, text: cutAt(preview.text, text.length) } } : {}),
    };
  };
  let lo = MIN_BODY;
  let hi = body.length - 1;
  if (hi < lo || size(cutTo(lo)) > limit) return null;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(cutTo(mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return cutTo(lo);
}

/** The first `n` characters, not splitting a surrogate pair. */
function cutAt(s: string, n: number): string {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}
