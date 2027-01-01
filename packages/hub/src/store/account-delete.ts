/**
 * Transactional account deletion for chat (`Store.deleteAccount`) and mail (`MailStore.deleteAccount`).
 *
 * Keeps chat and mail account deletion cleanly separated:
 * - `Store.deleteAccount` cleans every chat account-owned table in `schema.sql` (FK-cascaded or not), deletes
 *   orphaned spaces/conversations/persons, reconciles shared observation tables (`membership`, `message_event`,
 *   `change_log`, `profile_version`, `post_group`) by reassigning surviving rows to another surviving vantage
 *   (or `NULL` where nullable on frozen archives) and removing only orphaned rows, preserves frozen `place_archive`
 *   rows with `last_account_id = NULL`, and keeps in-memory state consistent if the transaction rolls back.
 * - `MailStore.deleteAccount` cleans every mail table via `deleteMailAccountRows`.
 */
import type { Database } from 'bun:sqlite';
import { preferences } from '../preferences.ts';
import { deletePlaceMembers, reconcilePlaceMembers } from './members.ts';
import type { TableRow } from './rows.generated.ts';
import { query, type Row } from './shared.ts';
import type { Store } from '../store.ts';

type AccountDeleteHost = Pick<Store,
  | 'db' | 'dirty' | 'presenceNow' | 'refreshSelf' | 'releaseGoneSelf' | 'selfIdentities'
>;

function existingTables(db: Database): Set<string> {
  return new Set(
    query<{ name: string }>(db, `SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name),
  );
}

/**
 * Delete all mail rows belonging to `accountId` inside the caller's active transaction.
 * Used by `MailStore.deleteAccount` so mail lifecycle stays owned by `MailHub` / `MailStore`.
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

  // Erase message-linked topic words from preference evidence before deleting mail messages/triage.
  if (tables.has('evidence')) {
    if (tables.has('mail_message')) {
      db.query(`DELETE FROM evidence WHERE subject_kind = 'topic' AND message_id IN (SELECT id FROM mail_message WHERE account_id = ?)`).run(accountId);
    }
    if (tables.has('mail_triage')) {
      db.query(`DELETE FROM evidence WHERE subject_kind = 'topic' AND message_id IN (SELECT message_id FROM mail_triage WHERE account_id = ?)`).run(accountId);
    }
    preferences(db).invalidate();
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
 * Clean all non-FK account-owned tables in `schema.sql` (`account_id` tables without FK cascade, plus
 * account-referencing columns/rules). Shared observation tables (`membership`, `message_event`, `change_log`,
 * `profile_version`, `post_group`) are intentionally NOT deleted here; they are reconciled after orphan cleanup.
 */
function deleteNonFkAccountRows(db: Database, id: string): void {
  // An in-flight call still owns its queue entry until the answer arrives (or a restart puts it in
  // doubt). Neither it nor an uncertain send can be reassigned on replay. A deleted chat cascades both.
  db.query(`UPDATE send_queue SET account_id = NULL, sent_by = NULL
            WHERE account_id = ? AND state IN ('sending', 'unsure')`).run(id);
  // Removing an account cancels its remaining unsent messages. Deletion leaves receipts in surviving chats.
  db.query(`UPDATE send_queue SET state = 'cancelled'
            WHERE account_id = ? AND state IN ('queued', 'held', 'failed')`).run(id);
  // Account-owned tables with `account_id` that do not carry ON DELETE CASCADE from `account`:
  // catchup_task precedes catchup_hole; job_task is independent of job deletion.
  for (const t of [
    'about',
    'catchup_task',
    'catchup_hole',
    'chat_route',
    'gap_fill',
    'import_run',
    'job_task',
    'observation_gap',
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
  const presenceRows = query<TableRow<'presence_now', 'identity_id' | 'accounts'>>(db, 'SELECT identity_id, accounts FROM presence_now WHERE accounts IS NOT NULL').all();
  for (const r of presenceRows) {
    const list = r.accounts!.split(',').filter(Boolean);
    if (!list.includes(id)) continue;
    const rest = list.filter((a) => a !== id);
    if (rest.length) db.query('UPDATE presence_now SET accounts = ? WHERE identity_id = ?').run(rest.join(','), r.identity_id);
    else db.query('DELETE FROM presence_now WHERE identity_id = ?').run(r.identity_id);
  }
}

/** Clean non-FK tables pointing at an orphaned conversation before and after deleting it. */
function deleteOrphanConversation(db: Database, cid: string): void {
  // Message-scoped non-FK tables must be removed before deleting conversation cascades `message`.
  if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence'").get()) {
    db.query(`DELETE FROM evidence WHERE subject_kind = 'topic' AND message_id IN (SELECT id FROM message WHERE conversation_id = ?)`).run(cid);
    preferences(db).invalidate();
  }
  db.query('DELETE FROM forward_sent WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
  db.query('DELETE FROM message_sent_here WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
  db.query('DELETE FROM triage_input WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
  db.query('DELETE FROM post_group WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?)').run(cid);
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
  deletePlaceMembers(db, 'conversation', cid);
  db.query(`DELETE FROM change_log WHERE target_kind = 'conversation' AND target_id = ?`).run(cid);
  db.query(`DELETE FROM job WHERE target_kind = 'conversation' AND target_id = ?`).run(cid);
  db.query('DELETE FROM job_task WHERE target_id = ?').run(cid);
}

/** Clean non-FK tables pointing at an orphaned space. */
function deleteOrphanSpace(db: Database, sid: string): void {
  db.query('DELETE FROM space WHERE id = ?').run(sid);
  db.query('DELETE FROM membership WHERE space_id = ?').run(sid);
  db.query('DELETE FROM member_coverage WHERE space_id = ?').run(sid);
  deletePlaceMembers(db, 'space', sid);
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
  const attached = query<TableRow<'identity', 'id'>>(db, 'SELECT id FROM identity WHERE person_id = ?').all(pid).map((r) => r.id);
  db.query('UPDATE identity SET person_id = NULL WHERE person_id = ?').run(pid);
  db.query('DELETE FROM person WHERE id = ?').run(pid);
  db.query(`DELETE FROM folder_item WHERE item_kind = 'person' AND item_id = ?`).run(pid);
  db.query('DELETE FROM chat_route WHERE chat_id = ?').run(`person:${pid}`);
  db.query(`DELETE FROM notify_rule WHERE scope = 'person' AND target = ?`).run(pid);
  db.query(`DELETE FROM place_usage WHERE kind = 'person' AND id = ?`).run(pid);
  return attached;
}

/**
 * Reconcile shared observation tables (`membership`, `message_event`, `change_log`, `profile_version`, `post_group`)
 * after orphaned conversations and spaces have been removed.
 *
 * In these tables `account_id` records which account observed a shared space, conversation, message, or identity.
 * Surviving rows are reassigned to another surviving account that still holds a vantage (or `NULL` on nullable
 * columns when only a frozen `place_archive` remains); rows are deleted only when their target no longer has
 * any surviving vantage (or parent).
 */
function reconcileSharedObservations(db: Database, id: string): void {
  // 1. membership + place_member (account_id TEXT, nullable): orphan spaces/conversations were already deleted above.
  db.query('DELETE FROM membership WHERE account_id = ? AND NOT EXISTS (SELECT 1 FROM space s WHERE s.id = membership.space_id)').run(id);
  db.query(
    `UPDATE membership
        SET account_id = (
          SELECT v.account_id FROM vantage v
           WHERE v.target_kind = 'space' AND v.target_id = membership.space_id
           ORDER BY v.account_id LIMIT 1
        )
      WHERE account_id = ?`,
  ).run(id);
  reconcilePlaceMembers(db, id);

  // 2. message_event (account_id TEXT, nullable; FK ON DELETE CASCADE from message): orphan conversations cascaded above.
  db.query(
    `UPDATE message_event
        SET account_id = COALESCE(
          (SELECT ms.account_id FROM message_seen ms WHERE ms.message_id = message_event.message_id ORDER BY ms.account_id LIMIT 1),
          (SELECT v.account_id FROM message m
             JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = m.conversation_id
            WHERE m.id = message_event.message_id ORDER BY v.account_id LIMIT 1)
        )
      WHERE account_id = ?`,
  ).run(id);

  // 3. post_group (account_id TEXT NOT NULL): reassign to a surviving account seeing the post/message, else delete.
  const postRows = query<TableRow<'post_group', 'message_id'>>(db, 'SELECT message_id FROM post_group WHERE account_id = ?').all(id);
  if (postRows.length) {
    const findPostAccount = query<{ account_id: string | null }>(db,
      `SELECT COALESCE(
         (SELECT ms.account_id FROM message_seen ms WHERE ms.message_id = ?1 ORDER BY ms.account_id LIMIT 1),
         (SELECT v.account_id FROM message m
            JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = m.conversation_id
           WHERE m.id = ?1 ORDER BY v.account_id LIMIT 1),
         (SELECT fi.account_id FROM feed_item fi WHERE fi.message_id = ?1 ORDER BY fi.account_id LIMIT 1)
       ) AS account_id`,
    );
    const updatePostGroup = db.query('UPDATE post_group SET account_id = ? WHERE message_id = ?');
    const deletePostGroup = db.query('DELETE FROM post_group WHERE message_id = ?');
    for (const { message_id } of postRows) {
      const alt = findPostAccount.get(message_id)?.account_id ?? null;
      if (alt) updatePostGroup.run(alt, message_id);
      else deletePostGroup.run(message_id);
    }
  }

  // 4. change_log (account_id TEXT, nullable): conversation & space rows first, then identity rows.
  db.query(
    `DELETE FROM change_log
      WHERE target_kind = 'conversation' AND account_id = ?
        AND NOT EXISTS (SELECT 1 FROM conversation c WHERE c.id = change_log.target_id)`,
  ).run(id);
  db.query(
    `UPDATE change_log
        SET account_id = (
          SELECT v.account_id FROM vantage v
           WHERE v.target_kind = 'conversation' AND v.target_id = change_log.target_id
           ORDER BY v.account_id LIMIT 1
        )
      WHERE target_kind = 'conversation' AND account_id = ?`,
  ).run(id);

  db.query(
    `DELETE FROM change_log
      WHERE target_kind = 'space' AND account_id = ?
        AND NOT EXISTS (SELECT 1 FROM space s WHERE s.id = change_log.target_id)`,
  ).run(id);
  db.query(
    `UPDATE change_log
        SET account_id = (
          SELECT v.account_id FROM vantage v
           WHERE v.target_kind = 'space' AND v.target_id = change_log.target_id
           ORDER BY v.account_id LIMIT 1
        )
      WHERE target_kind = 'space' AND account_id = ?`,
  ).run(id);

  const changeIdentities = query<TableRow<'change_log', 'target_id'>>(db, `SELECT DISTINCT target_id FROM change_log WHERE target_kind = 'identity' AND account_id = ?`).all(id);
  const profileIdentities = query<TableRow<'profile_version', 'identity_id'>>(db, 'SELECT DISTINCT identity_id FROM profile_version WHERE account_id = ?').all(id);

  if (changeIdentities.length || profileIdentities.length) {
    const findIdentityAccount = query<{ account_id: string | null }>(db,
      `SELECT COALESCE(
         (SELECT a.account_id FROM about a JOIN account acc ON acc.id = a.account_id WHERE a.target_id = ?1 ORDER BY a.account_id LIMIT 1),
         (SELECT i.seen_via FROM identity i JOIN account acc ON acc.id = i.seen_via WHERE i.id = ?1 LIMIT 1),
         (SELECT v.account_id FROM participant p
            JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = p.conversation_id
           WHERE p.identity_id = ?1 ORDER BY v.account_id LIMIT 1),
         (SELECT v.account_id FROM membership m
            JOIN vantage v ON v.target_kind = 'space' AND v.target_id = m.space_id
           WHERE m.identity_id = ?1 ORDER BY v.account_id LIMIT 1),
         (SELECT ms.account_id FROM message m
            JOIN message_seen ms ON ms.message_id = m.id
           WHERE m.author_id = ?1 ORDER BY ms.account_id LIMIT 1),
         (SELECT v.account_id FROM message m
            JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = m.conversation_id
           WHERE m.author_id = ?1 ORDER BY v.account_id LIMIT 1),
         (SELECT pl.account_id FROM person_link pl WHERE pl.identity_id = ?1 ORDER BY pl.account_id LIMIT 1),
         (SELECT pi.account_id FROM person_ignore pi WHERE pi.identity_id = ?1 ORDER BY pi.account_id LIMIT 1),
         (SELECT vm.account_id FROM voice_member vm WHERE vm.identity_id = ?1 ORDER BY vm.account_id LIMIT 1),
         (SELECT a.id FROM account a WHERE a.self_identity = ?1 ORDER BY a.id LIMIT 1)
       ) AS account_id`,
    );
    const hasSurvivingIdentityPlace = db.query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM participant WHERE identity_id = ?1)
          OR EXISTS (SELECT 1 FROM membership WHERE identity_id = ?1)
          OR EXISTS (SELECT 1 FROM message WHERE author_id = ?1)`,
    );

    const updateIdentityChange = db.query(`UPDATE change_log SET account_id = ? WHERE target_kind = 'identity' AND target_id = ? AND account_id = ?`);
    const deleteIdentityChange = db.query(`DELETE FROM change_log WHERE target_kind = 'identity' AND target_id = ? AND account_id = ?`);
    for (const { target_id } of changeIdentities) {
      const alt = findIdentityAccount.get(target_id)?.account_id ?? null;
      if (alt) updateIdentityChange.run(alt, target_id, id);
      else if (hasSurvivingIdentityPlace.get(target_id)) updateIdentityChange.run(null, target_id, id);
      else deleteIdentityChange.run(target_id, id);
    }

    // 5. profile_version (account_id TEXT NOT NULL): reassign to a surviving vantage on the identity, else delete.
    const updateProfileVersion = db.query('UPDATE profile_version SET account_id = ? WHERE identity_id = ? AND account_id = ?');
    const deleteProfileVersion = db.query('DELETE FROM profile_version WHERE identity_id = ? AND account_id = ?');
    for (const { identity_id } of profileIdentities) {
      const alt = findIdentityAccount.get(identity_id)?.account_id ?? null;
      if (alt) updateProfileVersion.run(alt, identity_id, id);
      else deleteProfileVersion.run(identity_id, id);
    }
  }
}

/** Remove an account and everything that only it could see, inside a single immediate transaction. */
export function deleteAccountImpl(host: AccountDeleteHost, id: string): void {
  const db = host.db;
  const prevSelf = new Set(host.selfIdentities);
  const seen: Row[] = [];
  let notices: { message_id: string }[] = [];
  const thawedHint: Row[] = [];
  const removedConvs: string[] = [];
  const removedSpaces: string[] = [];
  const removedPersons: string[] = [];
  const touchedIdentities: string[] = [];

  try {
    db.transaction(() => {
      // Places another account still sees lose this one's vantage: they change rather than go.
      seen.push(...(query<TableRow<'vantage', 'target_kind' | 'target_id'>>(db, 'SELECT target_kind, target_id FROM vantage WHERE account_id = ?').all(id)));

      // Include old shared notices that predate per-account evidence, even if no one has replayed them.
      notices = query<{ message_id: string }>(db, `SELECT s.message_id FROM message_seen s
        JOIN message m ON m.id = s.message_id
        WHERE s.account_id = ? AND m.deleted = 0
          AND (m.kind = 'system' OR (m.network IN ('luma', 'partiful') AND json_extract(m.extra, '$.blast') = 1))
          AND (s.system_json IS NOT NULL OR EXISTS (SELECT 1 FROM message_seen other
            WHERE other.message_id = s.message_id AND other.account_id <> s.account_id))`).all(id);
      // After the cascade, a sole remaining observer would appear to own the shared legacy
      // reply, thread or event. Preserve its lack of evidence without overwriting known targets.
      if (notices.length) db.query(`UPDATE message_seen SET system_json = '{"refs":{}}'
        WHERE message_id IN (SELECT value FROM json_each(?)) AND account_id <> ? AND system_json IS NULL`)
        .run(JSON.stringify(notices.map(n => n.message_id)), id);

      // Delete account row first (cascades all 22 FK-cascading account_id tables under PRAGMA foreign_keys = ON).
      db.query('DELETE FROM account WHERE id = ?').run(id);
      // Clean every non-FK account-owned table and secondary account reference in schema.sql (leaving mail tables to MailStore).
      deleteNonFkAccountRows(db, id);

      // Frozen archives survive account removal; drop the removed account as their rejoin hint and notify clients.
      thawedHint.push(...(query<TableRow<'place_archive', 'kind' | 'id'>>(db, 'SELECT kind, id FROM place_archive WHERE last_account_id = ?').all(id)));
      db.query('UPDATE place_archive SET last_account_id = NULL WHERE last_account_id = ?').run(id);

      const orphanConvs = query<TableRow<'conversation', 'id'>>(db, `SELECT id FROM conversation c
            WHERE NOT EXISTS (SELECT 1 FROM vantage v WHERE v.target_kind = 'conversation' AND v.target_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM place_archive pa WHERE pa.kind = 'conversation' AND pa.id = c.id)`).all();
      for (const c of orphanConvs) {
        deleteOrphanConversation(db, c.id as string);
        removedConvs.push(c.id as string);
      }

      const orphanSpaces = query<TableRow<'space', 'id'>>(db, `SELECT id FROM space s
            WHERE NOT EXISTS (SELECT 1 FROM vantage v WHERE v.target_kind = 'space' AND v.target_id = s.id)
              AND NOT EXISTS (SELECT 1 FROM place_archive pa WHERE pa.kind = 'space' AND pa.id = s.id)`).all();
      for (const s of orphanSpaces) {
        deleteOrphanSpace(db, s.id as string);
        removedSpaces.push(s.id as string);
      }

      // Reconcile shared observation tables after orphan places are gone so shared history survives with a live vantage.
      reconcileSharedObservations(db, id);

      // People known by their mail have no chat to keep them: mail/people.ts lets them go with their mail.
      const orphanPersons = query<TableRow<'person', 'id'>>(db, `SELECT id FROM person p WHERE is_self = 0 AND NOT EXISTS (SELECT 1 FROM identity i WHERE i.person_id = p.id
             AND (i.network = 'email' OR EXISTS (SELECT 1 FROM participant pa WHERE pa.identity_id = i.id) OR EXISTS (SELECT 1 FROM message m WHERE m.author_id = i.id)))`).all();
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
  for (const { message_id } of notices) if (!host.dirty.messages.has(message_id)) host.dirty.messages.set(message_id, false);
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
