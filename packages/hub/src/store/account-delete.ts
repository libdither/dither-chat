/**
 * Transactional account deletion across every account-scoped table in both `schema.sql` and `mail/schema*.sql`.
 *
 * Guarantees that deleting an account leaves zero rows referencing that account in any table (FK-cascaded or not),
 * cleans up orphan conversations/spaces/persons, preserves frozen `place_archive` rows with `last_account_id = NULL`,
 * and keeps in-memory state (`selfIdentities`, `presenceNow`, `dirty`) consistent even if the transaction rolls back.
 */
import type { Database } from 'bun:sqlite';
import type { Row, StoreHost } from './shared.ts';

function existingTables(db: Database): Set<string> {
  return new Set(
    (db.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name),
  );
}

/**
 * Delete all mail rows belonging to `accountId` inside the caller's active transaction.
 * Shared by both `Store.deleteAccount` (when mail tables exist in the DB) and `MailStore.deleteAccount`.
 */
export function deleteMailAccountRows(db: Database, accountId: string): void {
  const tables = existingTables(db);
  if (!tables.has('mail_account')) return;

  // Non-FK tables referencing mail messages or threads must be cleaned before mail_message/mail_thread go.
  if (tables.has('mail_sort')) {
    db.query(
      `DELETE FROM mail_sort
        WHERE message_id IN (SELECT id FROM mail_message WHERE account_id = ?)
           OR thread_id IN (SELECT id FROM mail_thread WHERE account_id = ?)`,
    ).run(accountId, accountId);
  }
  if (tables.has('mail_override')) {
    db.query(`DELETE FROM mail_override WHERE scope = 'thread' AND key IN (SELECT id FROM mail_thread WHERE account_id = ?)`).run(accountId);
  }
  if (tables.has('reply_mark')) {
    db.query(
      `DELETE FROM reply_mark
        WHERE target_kind = 'mail'
          AND (conversation_id IN (SELECT id FROM mail_thread WHERE account_id = ?)
            OR message_id IN (SELECT id FROM mail_message WHERE account_id = ?))`,
    ).run(accountId, accountId);
  }

  // Delete message children & mail_message BEFORE mail_thread (mail_message.thread_id FK is NO ACTION).
  if (tables.has('mail_body')) db.query('DELETE FROM mail_body WHERE message_id IN (SELECT id FROM mail_message WHERE account_id = ?)').run(accountId);
  if (tables.has('mail_location')) db.query('DELETE FROM mail_location WHERE message_id IN (SELECT id FROM mail_message WHERE account_id = ?)').run(accountId);
  if (tables.has('mail_text')) db.query('DELETE FROM mail_text WHERE message_id IN (SELECT id FROM mail_message WHERE account_id = ?)').run(accountId);
  if (tables.has('mail_recipients_read')) db.query('DELETE FROM mail_recipients_read WHERE message_id IN (SELECT id FROM mail_message WHERE account_id = ?)').run(accountId);
  if (tables.has('mail_message')) db.query('DELETE FROM mail_message WHERE account_id = ?').run(accountId);

  // Explicit cleanup of every mail_* table carrying account_id (including non-FK tables mail_draft, mail_outbox, mail_search, mail_triage).
  for (const t of [
    'mail_party',
    'mail_ref',
    'mail_draft',
    'mail_outbox',
    'mail_search',
    'mail_triage',
    'mail_keep',
    'mail_search_measure',
    'mail_audit',
    'mail_op',
    'mail_unsupported',
    'mail_thread',
    'mailbox',
  ]) {
    if (tables.has(t)) db.query(`DELETE FROM ${t} WHERE account_id = ?`).run(accountId);
  }
  db.query('DELETE FROM mail_account WHERE id = ?').run(accountId);
}

/**
 * Clean all non-FK tables scoped to an account in `schema.sql` (`account_id` tables without FK cascade, plus
 * account-referencing columns/rules).
 */
function deleteNonFkAccountRows(db: Database, id: string): void {
  // Tables with `account_id` that do not carry ON DELETE CASCADE from `account`:
  // catchup_task precedes catchup_hole; job_task is independent of job deletion.
  for (const t of [
    'about',
    'catchup_task',
    'catchup_hole',
    'change_log',
    'chat_route',
    'gap_fill',
    'import_run',
    'job_task',
    'membership',
    'message_event',
    'post_group',
    'profile_version',
    'send_queue',
  ]) {
    db.query(`DELETE FROM ${t} WHERE account_id = ?`).run(id);
  }
  // Clear secondary account references on rows kept by other accounts.
  db.query('UPDATE send_queue SET sent_by = NULL WHERE sent_by = ?').run(id);
  db.query('UPDATE identity SET seen_via = NULL WHERE seen_via = ?').run(id);

  // Account-scoped tables using other column names.
  db.query('DELETE FROM notice WHERE account = ?').run(id);
  db.query(`DELETE FROM notify_rule WHERE scope = 'account' AND target = ?`).run(id);
  db.query(`DELETE FROM device_rule WHERE scope = 'account' AND target = ?`).run(id);
  db.query(`DELETE FROM job WHERE target_kind = 'account' AND target_id = ?`).run(id);

  // Remove this account from `presence_now.accounts` CSV lists (delete row if no account remains).
  const presenceRows = db.query('SELECT identity_id, accounts FROM presence_now WHERE accounts IS NOT NULL').all() as { identity_id: string; accounts: string }[];
  for (const r of presenceRows) {
    const list = r.accounts.split(',').filter(Boolean);
    if (!list.includes(id)) continue;
    const rest = list.filter((a) => a !== id);
    if (rest.length) db.query('UPDATE presence_now SET accounts = ? WHERE identity_id = ?').run(rest.join(','), r.identity_id);
    else db.query('DELETE FROM presence_now WHERE identity_id = ?').run(r.identity_id);
  }
}

/** Clean non-FK tables pointing at an orphaned conversation before and after deleting it. */
function deleteOrphanConversation(db: Database, cid: string): void {
  // Message-scoped non-FK tables must be removed before deleting conversation cascades `message`.
  db.query('DELETE FROM forward_sent WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
  db.query('DELETE FROM triage_input WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
  db.query(`DELETE FROM reply_mark WHERE target_kind = 'message' AND conversation_id = ?`).run(cid);
  db.query('DELETE FROM session_feedback WHERE conversation_id = ?').run(cid);

  db.query('DELETE FROM conversation WHERE id = ?').run(cid);
  db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(cid);
  db.query(`DELETE FROM folder_item WHERE item_kind = 'conversation' AND item_id = ?`).run(cid);
  db.query('DELETE FROM conv_feature WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM conv_author_feature WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM owed_turn WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM needs_prediction WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM history_span WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM catchup_claim WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM forum_info WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM voice_channel WHERE conversation_id = ?').run(cid);
  db.query('DELETE FROM chat_route WHERE conversation_id = ? OR chat_id = ?').run(cid, `conv:${cid}`);
  db.query(`DELETE FROM place_pref WHERE kind = 'conversation' AND id = ?`).run(cid);
  db.query(`DELETE FROM place_usage WHERE kind = 'conversation' AND id = ?`).run(cid);
  db.query(`DELETE FROM category_score WHERE kind = 'conversation' AND place_id = ?`).run(cid);
  db.query(`DELETE FROM category_override WHERE kind = 'conversation' AND place_id = ?`).run(cid);
  db.query(`DELETE FROM notify_rule WHERE scope = 'conversation' AND target = ?`).run(cid);
  db.query(`DELETE FROM device_rule WHERE scope = 'conversation' AND target = ?`).run(cid);
  db.query('DELETE FROM about WHERE target_id = ?').run(cid);
  db.query(`DELETE FROM change_log WHERE target_kind = 'conversation' AND target_id = ?`).run(cid);
  db.query(`DELETE FROM job WHERE target_kind = 'conversation' AND target_id = ?`).run(cid);
  db.query('DELETE FROM job_task WHERE target_id = ?').run(cid);
}

/** Clean non-FK tables pointing at an orphaned space. */
function deleteOrphanSpace(db: Database, sid: string): void {
  db.query('DELETE FROM space WHERE id = ?').run(sid);
  db.query('DELETE FROM membership WHERE space_id = ?').run(sid);
  db.query('DELETE FROM member_coverage WHERE space_id = ?').run(sid);
  db.query(`DELETE FROM space_edge WHERE parent_id = ? OR (child_kind = 'space' AND child_id = ?)`).run(sid, sid);
  db.query(`DELETE FROM folder_item WHERE item_kind = 'space' AND item_id = ?`).run(sid);
  db.query(`DELETE FROM place_pref WHERE kind = 'space' AND id = ?`).run(sid);
  db.query(`DELETE FROM place_usage WHERE kind = 'space' AND id = ?`).run(sid);
  db.query(`DELETE FROM category_score WHERE kind = 'space' AND place_id = ?`).run(sid);
  db.query(`DELETE FROM category_override WHERE kind = 'space' AND place_id = ?`).run(sid);
  db.query(`DELETE FROM notify_rule WHERE scope = 'space' AND target = ?`).run(sid);
  db.query(`DELETE FROM device_rule WHERE scope = 'space' AND target = ?`).run(sid);
  db.query('DELETE FROM about WHERE target_id = ?').run(sid);
  db.query(`DELETE FROM change_log WHERE target_kind = 'space' AND target_id = ?`).run(sid);
  db.query(`DELETE FROM job WHERE target_kind = 'space' AND target_id = ?`).run(sid);
  db.query('DELETE FROM job_task WHERE target_id = ?').run(sid);
}

/** Clean non-FK tables pointing at an orphaned person. */
function deleteOrphanPerson(db: Database, pid: string): string[] {
  const attached = (db.query('SELECT id FROM identity WHERE person_id = ?').all(pid) as Row[]).map((r) => r.id as string);
  db.query('UPDATE identity SET person_id = NULL WHERE person_id = ?').run(pid);
  db.query('DELETE FROM person WHERE id = ?').run(pid);
  db.query(`DELETE FROM folder_item WHERE item_kind = 'person' AND item_id = ?`).run(pid);
  db.query('DELETE FROM chat_route WHERE chat_id = ?').run(`person:${pid}`);
  db.query(`DELETE FROM notify_rule WHERE scope = 'person' AND target = ?`).run(pid);
  db.query(`DELETE FROM place_usage WHERE kind = 'person' AND id = ?`).run(pid);
  return attached;
}

/** Remove an account and everything that only it could see, inside a single immediate transaction. */
export function deleteAccountImpl(host: StoreHost, id: string): void {
  const db = host.db;
  const prevSelf = new Set(host.selfIdentities);
  const seen: Row[] = [];
  const thawedHint: Row[] = [];
  const removedConvs: string[] = [];
  const removedSpaces: string[] = [];
  const removedPersons: string[] = [];
  const touchedIdentities: string[] = [];

  try {
    db.transaction(() => {
      // Places another account still sees lose this one's vantage: they change rather than go.
      seen.push(...(db.query('SELECT target_kind, target_id FROM vantage WHERE account_id = ?').all(id) as Row[]));

      // Delete account row first (cascades all 22 FK-cascading account_id tables under PRAGMA foreign_keys = ON).
      db.query('DELETE FROM account WHERE id = ?').run(id);
      // Clean every non-FK account_id table and secondary account references in schema.sql.
      deleteNonFkAccountRows(db, id);
      // Clean every mail_* table referencing this account if mail tables exist in the same database.
      deleteMailAccountRows(db, id);

      // Frozen archives survive account removal; drop the removed account as their rejoin hint and notify clients.
      thawedHint.push(...(db.query('SELECT kind, id FROM place_archive WHERE last_account_id = ?').all(id) as Row[]));
      db.query('UPDATE place_archive SET last_account_id = NULL WHERE last_account_id = ?').run(id);

      const orphanConvs = db
        .query(
          `SELECT id FROM conversation c
            WHERE NOT EXISTS (SELECT 1 FROM vantage v WHERE v.target_kind = 'conversation' AND v.target_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM place_archive pa WHERE pa.kind = 'conversation' AND pa.id = c.id)`,
        )
        .all() as Row[];
      for (const c of orphanConvs) {
        deleteOrphanConversation(db, c.id as string);
        removedConvs.push(c.id as string);
      }

      const orphanSpaces = db
        .query(
          `SELECT id FROM space s
            WHERE NOT EXISTS (SELECT 1 FROM vantage v WHERE v.target_kind = 'space' AND v.target_id = s.id)
              AND NOT EXISTS (SELECT 1 FROM place_archive pa WHERE pa.kind = 'space' AND pa.id = s.id)`,
        )
        .all() as Row[];
      for (const s of orphanSpaces) {
        deleteOrphanSpace(db, s.id as string);
        removedSpaces.push(s.id as string);
      }

      // People known by their mail have no chat to keep them: mail/people.ts lets them go with their mail.
      const orphanPersons = db
        .query(
          `SELECT id FROM person p WHERE is_self = 0 AND NOT EXISTS (SELECT 1 FROM identity i WHERE i.person_id = p.id
             AND (i.network = 'email' OR EXISTS (SELECT 1 FROM participant pa WHERE pa.identity_id = i.id) OR EXISTS (SELECT 1 FROM message m WHERE m.author_id = i.id)))`,
        )
        .all() as Row[];
      for (const p of orphanPersons) {
        touchedIdentities.push(...deleteOrphanPerson(db, p.id as string));
        removedPersons.push(p.id as string);
      }

      host.refreshSelf();
      // Its own identity is you no longer, unless another account of yours is the same one (or identity_same).
      host.releaseGoneSelf();
    }).immediate();
  } catch (e) {
    host.selfIdentities.clear();
    for (const s of prevSelf) host.selfIdentities.add(s);
    throw e;
  }

  // Only mutate in-memory presence/dirty caches after the transaction commits.
  host.presenceNow.forgetAccount(id);
  for (const h of thawedHint) (h.kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(h.id as string);
  for (const cid of removedConvs) host.dirty.removed.push({ t: 'conversation.removed', id: cid });
  for (const sid of removedSpaces) host.dirty.removed.push({ t: 'space.removed', id: sid });
  for (const iid of touchedIdentities) host.dirty.identities.add(iid);
  for (const pid of removedPersons) host.dirty.removed.push({ t: 'person.removed', id: pid });
  for (const v of seen) {
    const exists = db.query(`SELECT 1 FROM ${v.target_kind === 'space' ? 'space' : 'conversation'} WHERE id = ?`).get(v.target_id);
    if (exists) (v.target_kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(v.target_id as string);
  }
  for (const i of host.dirty.identities) if (!db.query('SELECT 1 FROM identity WHERE id = ?').get(i)) host.dirty.identities.delete(i);
  host.dirty.removed.push({ t: 'account.removed', id });
}
