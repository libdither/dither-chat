/**
 * Mark Unread from a message on (a message's menu): the read point moves back to just before it on every account
 * that sees its conversation, the unread and mentions after it are counted again, and each network that can is told
 * the same way its own client says it (capability 'markUnread': Discord's manual ack). A network marked unread in its
 * own app comes the other way, as a `read` event with `manual` (store.ts).
 */
import type * as P from '@dither-chat/protocol';
import { isFeed } from './feed.ts';
import { requestHeld } from './add.ts';
import { applyRead } from './store/reads.ts';
import { writeTx } from './store/shared.ts';
import type { Store } from './store.ts';

type Row = Record<string, any>;

interface Link {
  online(accountId: string): boolean;
  command(accountId: string, cmd: { t: 'markUnread'; conversation: string; from: string }, timeoutMs?: number): Promise<unknown>;
}

/** Unread from this message on, here at once and on the networks soon. Null: no such message. */
export function markUnreadFrom(store: Store, link: Link, messageId: string): { conversationId: string; told: string[] } | null {
  const db = store.db;
  const result = writeTx(db, () => {
    const m = db.query(`SELECT m.conversation_id, m.native_id, m.imported, m.deleted,
      CASE WHEN c.variant = 'follow' THEN COALESCE(f.at, m.ts) ELSE m.ts END AS position
      FROM message m JOIN conversation c ON c.id = m.conversation_id
      LEFT JOIN post_follow_found f ON f.message_id = m.id AND f.conversation_id = c.id WHERE m.id = ?`).get(messageId) as Row | null;
    if (!m) return null;
    const vs = db.query(`SELECT v.account_id, a.capabilities, s.message_id AS seen FROM vantage v JOIN account a ON a.id = v.account_id
      LEFT JOIN message_seen s ON s.account_id = v.account_id AND s.message_id = ? AND s.mention IS NOT -1
      WHERE v.target_kind = 'conversation' AND v.target_id = ?`).all(messageId, m.conversation_id) as Row[];
    for (const v of vs) applyRead(store, m.conversation_id, v.account_id, { upToTs: m.position - 1, manual: true });
    return { m, vs };
  });
  if (!result) return null;
  const { m, vs } = result;
  if (vs.length) store.dirty.conversations.add(m.conversation_id);
  const conv = store.nativeOf('conversation', m.conversation_id);
  const told: string[] = [];
  // An open message request tells the sender nothing until it is accepted (add.ts).
  if (conv && !m.deleted && !m.imported && !isFeed(db, m.conversation_id) && !requestHeld(db, m.conversation_id))
    for (const v of vs) {
      if (!v.seen) continue;
      let caps: P.Capability[] = [];
      try {
        caps = JSON.parse(v.capabilities ?? '[]');
      } catch {}
      if (!caps.includes('markUnread') || !link.online(v.account_id)) continue;
      told.push(v.account_id);
      link.command(v.account_id, { t: 'markUnread', conversation: conv.nativeId, from: m.native_id }).catch(() => {});
    }
  return { conversationId: m.conversation_id, told };
}
