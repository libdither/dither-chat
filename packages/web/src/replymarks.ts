/**
 * Your marks on whether a message needs a reply (docs/inbox.md, "Marks"): "No reply needed" settles what you owed up to
 * the message, "Reply needed" holds the chat near the top until you answer (it never notifies). Made on an inbox row,
 * by its ↩ (ui/ReplyMark.tsx). The ↩ goes, or comes, at once, and the hub updates the fold on the same request. A toast
 * offers Undo.
 */
import type * as P from '@dither-chat/protocol';
import { deviceId } from './activity.ts';
import { api, applyEvents, db, toast } from './state.ts';

export const REPLY_MARK_LABEL: Record<P.ReplyMark, string> = { none: 'No reply needed', needs: 'Reply needed' };

/** "Likely needs a reply: 70%", or "May need a reply: 30%" below even odds: as the hub words it in a row's reasons. */
export const needsReplyLabel = (p: number) => `${p >= 0.5 ? 'Likely needs a reply' : 'May need a reply'}: ${Math.round(p * 100)}%`;

/** The chance the reply owed on these rows (a chat's routes) is needed: the highest the hub gives, or null. */
export function needsReplyOf(ids: readonly string[]): number | null {
  let p: number | null = null;
  for (const id of ids) {
    const x = db.attention.get(id)?.needsReply;
    if (typeof x === 'number') p = Math.max(p ?? 0, x);
  }
  return p;
}

/** Expected attention minutes across these rows (routes that need you), or null when none have an estimate. */
export function estMinOf(ids: readonly string[]): number | null {
  let sum = 0;
  let any = false;
  for (const id of ids) {
    const a = db.attention.get(id);
    if (a?.needs && typeof a.estMin === 'number' && a.estMin > 0) {
      sum += a.estMin;
      any = true;
    }
  }
  return any ? Math.round(sum * 10) / 10 : null;
}

/**
 * The ↩ off these rows now, as the hub will have it once it has folded the mark. Returns the views as they were, to
 * put back on Undo or a failure: undone within seconds, the hub's view never changed, so no event would restore it.
 */
function hideOwed(ids: string[]): P.AttentionView[] {
  const items = ids.map((id) => db.attention.get(id)).filter((a): a is P.AttentionView => !!a && (a.owedSince !== null || !!a.replyMark));
  if (items.length) applyEvents([{ t: 'attention', items: items.map(({ replyMark: _, ...a }) => ({ ...a, owedSince: null })), removed: [] }]);
  return items;
}

/**
 * The ↩ on these rows now, held, as the hub will have it once it has folded a "Reply needed": so a second click
 * takes it off rather than marking it again. Returns the views as they were, as hideOwed does.
 */
function showHeld(ids: string[]): P.AttentionView[] {
  const items = ids.map((id) => db.attention.get(id)).filter((a): a is P.AttentionView => !!a && a.owedSince === null);
  if (items.length) applyEvents([{ t: 'attention', items: items.map((a) => ({ ...a, needs: true, owedSince: Date.now(), replyMark: 'needs' as const })), removed: [] }]);
  return items;
}

/** Put back views hidden here, unless the hub has sent newer ones since (or, on Undo, unless another turn changed them). */
function restore(was: P.AttentionView[], undoing?: P.ReplyMark) {
  const items = was.filter((a) => {
    const cur = db.attention.get(a.id);
    if (!cur || cur.at <= a.at) return true;
    if (undoing === 'none') return cur.owedSince === null;
    if (undoing === 'needs') return cur.replyMark === 'needs';
    return false;
  });
  if (items.length) applyEvents([{ t: 'attention', items, removed: [] }]);
}

const path = (kind: 'message' | 'mail', id: string) => `/api/${kind === 'mail' ? 'mail/' : ''}messages/${encodeURIComponent(id)}/reply-mark`;

function failed(e: unknown, was: P.AttentionView[] = []) {
  restore(was);
  toast({ kind: 'error', title: 'Could not mark it', body: (e as Error)?.message ?? String(e) });
}

/** A message a mark went on: a chat's, or a mail's (its twin route on the hub). */
type Marked = { kind: 'message' | 'mail'; id: string };

/** Take marks back, by the messages they are on, and the ↩ they hid. */
async function undo(mark: P.ReplyMark, marked: Marked[], was: P.AttentionView[]) {
  restore(was, mark);
  try {
    await Promise.all(marked.map((m) => api(path(m.kind, m.id), { body: { mark: null, device: deviceId() } })));
  } catch (e) {
    failed(e);
  }
}

function undoToast(mark: P.ReplyMark, marked: Marked[], was: P.AttentionView[]) {
  if (!marked.length) return;
  toast({
    kind: 'info',
    title: REPLY_MARK_LABEL[mark],
    body: mark === 'none' ? 'It no longer waits on you.' : 'It stays near the top until you answer, for a week at most.',
    actionLabel: 'Undo',
    action: () => void undo(mark, marked, was),
  }, 10_000);
}

/**
 * Mark an inbox row: a conversation, each route of a chat of several, or a mail thread (a person's row holds both:
 * its chats' routes in `convs`, the mail threads folded into it in `mail`). "No reply needed" marks the newest message
 * from them in each route's open turn (on a held row that lets the hold go too); "Reply needed" the newest of them all.
 * A row whose open turn was not meant for you (a group's chatter) has none to mark: "Reply needed" then goes on
 * `latest`, the row's newest chat message from someone else, which makes a turn of its own; a mail thread's the hub
 * finds itself.
 */
export async function markRow(target: { convs: string[]; mail: string[] }, mark: P.ReplyMark, latest?: string) {
  const { convs, mail } = target;
  const was = mark === 'none' ? hideOwed([...convs, ...mail]) : showHeld([...convs, ...mail]);
  try {
    const marked: Marked[] = [];
    const row = async (kind: 'conversation' | 'mail', ids: string[]) => {
      if (!ids.length) return;
      const r = await api<{ marked: string[] }>('/api/reply-mark', { body: { targetKind: kind, ids, mark, device: deviceId() } });
      marked.push(...r.marked.map((id) => ({ kind: kind === 'mail' ? ('mail' as const) : ('message' as const), id })));
    };
    if (mark === 'none') {
      await Promise.all([row('conversation', convs), row('mail', mail)]);
    } else {
      await row('conversation', convs);
      // "Reply needed" holds one place: the chats' turn if one was marked, else the mail's.
      if (!marked.length) await row('mail', mail);
    }
    if (!marked.length && mark === 'needs' && latest) {
      const r = await api<{ marked: string[] }>(path('message', latest), { body: { mark, surface: 'row', device: deviceId() } });
      marked.push(...r.marked.map((id) => ({ kind: 'message' as const, id })));
    }
    if (!marked.length) {
      restore(was);
      return toast({ kind: 'info', title: 'Nothing to mark', body: 'No message from them waits on you here.' });
    }
    undoToast(mark, marked, was);
  } catch (e) {
    failed(e, was);
  }
}
