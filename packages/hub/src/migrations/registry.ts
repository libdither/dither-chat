import type { Database } from 'bun:sqlite';
import { canonicalReactionKey } from '@dither-chat/protocol';
import { syncSchemaColumns } from '../schemasync.ts';
import type { Store } from '../store.ts';
import type { TableRow } from '../store/rows.generated.ts';
import { query, isDeletedSql, json, refreshConversationLastMessage, shownName, writeTx, type Row } from '../store/shared.ts';

/** Bump together with the literal in store.ts when a data migration changes without a schema change. */
export const MIGRATION_VERSION = 13;

export type MigrationHost = Pick<Store, 'db' | 'refreshFace' | 'refreshSelf' | 'releaseGoneSelf'>;

/** Inspect old tables before additive columns and schema DDL erase the evidence of what needs adopting. */
export function prepareSchema(host: MigrationHost, schema: string) {
  const db = host.db;
  const reactionsBefore = oldReactions(db);
  const oldTriage = setAsideTriage(db);
  const oldLog = setAside(db, 'change_log', 'actor_id', ['change_log_target']);
  const hadAddRequestSeen = !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'add_request_seen'`).get();
  const added = syncSchemaColumns(db, schema);
  // Older hubs indexed only time within a chat. Rebuild once to seek across ties in either direction.
  if (db.query("PRAGMA index_info('message_conv_ts')").all().length === 2) db.exec('DROP INDEX message_conv_ts');
  // Each inbox pick now breaks ties by message id without sorting even a large batch of equal scores.
  if (db.query("PRAGMA index_info('triage_tier_score')").all().length === 2) db.exec('DROP INDEX triage_tier_score');
  if (db.query("PRAGMA index_info('triage_notified')").all().length === 1) db.exec('DROP INDEX triage_notified');
  // Two disjoint ranges replace the old (kind, seq) index without indexing each object twice.
  db.exec('DROP INDEX IF EXISTS sync_change_kind');
  db.exec(schema);
  return { db, host, reactionsBefore, oldTriage, oldLog, hadAddRequestSeen, added, repairedConvs: [] as string[] };
}

interface Migration {
  name: string;
  /** Original meta key, absent for steps guarded by schema shape or their own SQL predicates. */
  marker?: string;
  timestamp?: boolean;
  run(state: ReturnType<typeof prepareSchema>): void;
}

// Order matters, including on a fresh database. A signature match must never skip table or column checks.
export const migrations: readonly Migration[] = [
  { name: 'adopt triage', run: ({ db, oldTriage }) => { if (oldTriage) adoptOldTriage(db, oldTriage); } },
  { name: 'adopt change log', run: ({ db, oldLog }) => { if (oldLog) adoptOldChangeLog(db); } },
  { name: 'broadcast mentions', run: ({ db, added }) => { if (added.has('message.mentions_all')) markBroadcasts(db); } },
  { name: 'wildcard counts', run: ({ db, added }) => { if (added.has('vantage.wildcards')) countWildcards(db); } },
  { name: 'seen requests', run: ({ db, hadAddRequestSeen }) => {
    if (!hadAddRequestSeen) db.exec('INSERT OR IGNORE INTO add_request_seen (account_id, native_id, at) SELECT account_id, native_id, ts FROM add_request');
  } },
  { name: 'adopt reactions', run: ({ db, reactionsBefore }) => adoptOldReactions(db, reactionsBefore) },
  { name: 'clear stars', marker: 'stars_cleared', timestamp: true, run: ({ db }) => clearStars(db) },
  { name: 'to tiers', marker: 'tiers_at', timestamp: true, run: ({ db }) => toTiers(db) },
  { name: 'notified times', run: ({ db }) => notifiedTimes(db) },
  { name: 'list times', marker: 'list_times', timestamp: true, run: ({ db }) => {
    db.exec(`UPDATE triage SET message_ts = (SELECT ts FROM message WHERE id = triage.message_id)
             WHERE decision IN ('digest', 'drop') AND message_ts IS NULL`);
  } },
  { name: 'source names', marker: 'name_source_set', timestamp: true, run: ({ db }) => sourceNames(db) },
  { name: 'nicknames to accounts', marker: 'nicknames_by_account', timestamp: true, run: ({ host }) => nicknamesToAccounts(host) },
  { name: 'faces', marker: 'person_faces', timestamp: true, run: ({ host }) => facesOnce(host) },
  { name: 'self face', marker: 'self_person_face', timestamp: true, run: ({ host }) => selfFaceOnce(host) },
  { name: 'forget gone seen via', marker: 'seen_via_gone', run: ({ db }) => forgetGoneSeenVia(db) },
  { name: 'release gone self', marker: 'gone_self_released', run: ({ host }) => releaseGoneSelfOnce(host) },
  { name: 'bands without next look', marker: 'bands_without_next', run: ({ db }) => bandsWithoutNextLook(db) },
  { name: 'empty spans', marker: 'spans_without_messages', run: ({ db }) => emptySpansOnce(db) },
  { name: 'migrate active notifications', run: ({ db }) => migrateActiveNotifications(db) },
  { name: 'init message origin', marker: 'origin_tracked_since', timestamp: true, run: ({ db }) => initMessageOriginOnce(db) },
  { name: 'rewind deleted last messages', marker: 'last_message_non_deleted', timestamp: true, run: (state) => { state.repairedConvs = rewindDeletedLastMessageOnce(state.db); } },
];

function setAsideTriage(db: Database): 'v1' | 'v2' | null {
  const t = db.query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'triage'`).get() as Row | null;
  if (!t || t.sql.includes("'drop'")) return null;
  db.exec('DROP INDEX IF EXISTS triage_created; DROP INDEX IF EXISTS triage_feedback; ALTER TABLE triage RENAME TO triage_v1');
  return t.sql.includes("'quiet'") ? 'v2' : 'v1';
}

function adoptOldTriage(db: Database, from: 'v1' | 'v2'): void {
  if (from === 'v2') {
    db.exec(`INSERT OR IGNORE INTO triage (message_id, decision, score, reasons, decided_by, feedback, feedback_at, facts, created_at)
      SELECT message_id, decision, score, reasons, decided_by, feedback, feedback_at, facts, created_at FROM triage_v1;
      DROP TABLE triage_v1;`);
  } else {
    db.exec(`INSERT OR IGNORE INTO triage (message_id, decision, score, reasons, decided_by, feedback, feedback_at, created_at)
      SELECT message_id, decision, score, reasons, decided_by,
             CASE feedback WHEN 'should_push' THEN 'push' WHEN 'should_not_push' THEN 'digest' END,
             CASE WHEN feedback IS NOT NULL THEN created_at END, created_at
      FROM triage_v1;
      DROP TABLE triage_v1;`);
  }
}

function setAside(db: Database, table: string, marker: string, indexes: string[]): boolean {
  const t = db.query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as Row | null;
  if (!t || t.sql.includes(marker)) return false;
  for (const i of indexes) db.exec(`DROP INDEX IF EXISTS ${i}`);
  db.exec(`ALTER TABLE ${table} RENAME TO ${table}_v1`);
  return true;
}

function adoptOldChangeLog(db: Database): void {
  db.exec(`INSERT INTO change_log (target_kind, target_id, field, old, new, at, account_id)
    SELECT target_kind, target_id, field, json_quote(old), json_quote(new), at, account_id FROM change_log_v1 WHERE target_kind != 'message';
    INSERT INTO message_event (message_id, kind, data, at, account_id)
    SELECT target_id, 'edit', json_object('body', old), at, account_id FROM change_log_v1
    WHERE target_kind = 'message' AND field = 'body' AND target_id IN (SELECT id FROM message);
    DROP TABLE change_log_v1;`);
}

function countWildcards(db: Database): void {
  db.exec(`UPDATE vantage SET wildcards = MIN(mentions, (
      SELECT COUNT(*) FROM message m JOIN message_seen s ON s.message_id = m.id AND s.account_id = vantage.account_id
      WHERE m.conversation_id = vantage.target_id AND m.ts > COALESCE(vantage.last_read_ts, 0) AND m.deleted = 0 AND m.mentions_self = 1 AND m.mentions_all = 1))
    WHERE target_kind = 'conversation' AND mentions > 0`);
}

function markBroadcasts(db: Database): void {
  const selves = (db.query(`SELECT i.native_id FROM account a JOIN identity i ON i.id = a.self_identity WHERE a.network = 'discord'`).all() as Row[]).map((r) => `%<@${r.native_id}>%`);
  db.query(
    `UPDATE message SET mentions_all = 1 WHERE network = 'discord' AND mentions_self = 1 AND (body LIKE '%@everyone%' OR body LIKE '%@here%')${selves.map(() => ' AND body NOT LIKE ?').join('')}`,
  ).run(...selves);
}

function oldReactions(db: Database): Row[] {
  const cols = db.query('PRAGMA table_info(reaction)').all() as Row[];
  if (!cols.length || cols.some((c) => c.name === 'style')) return [];
  const rows = db.query('SELECT message_id, identity_id, key FROM reaction ORDER BY rowid').all() as Row[];
  db.exec('DROP TABLE reaction');
  return rows;
}

function adoptOldReactions(db: Database, rows: Row[]): void {
  for (const r of rows) {
    const key = canonicalReactionKey(r.key);
    db.query('INSERT OR IGNORE INTO reaction (message_id, identity_id, key) VALUES (?, ?, ?)').run(r.message_id, r.identity_id, key);
    db.query('INSERT OR IGNORE INTO reaction_tally (message_id, key) VALUES (?, ?)').run(r.message_id, key);
  }
}

function notifiedTimes(db: Database): void {
  db.exec(`UPDATE triage SET message_ts = (SELECT ts FROM message WHERE id = triage.message_id) WHERE decision IN ('push', 'quiet') AND message_ts IS NULL`);
}

function migrateActiveNotifications(db: Database): void {
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'push_shown'`).get()) return;
  db.exec(
    `INSERT OR IGNORE INTO active_notification (target_id, tag, ts, at)
     SELECT sub_id, tag, ts, at FROM push_shown`,
  );
  const cutoff = Date.now() - 3 * 24 * 3_600_000;
  db.query(
    `INSERT OR IGNORE INTO active_notification (target_id, tag, ts, at)
     SELECT d.device, n.conversation_id, MAX(m.ts), MAX(n.sent_at)
     FROM notification_device d
     JOIN notification n ON n.id = d.notification_id
     JOIN message m ON m.id = n.message_id
     WHERE d.android = 1 AND d.ok = 1 AND n.kind = 'message' AND n.conversation_id IS NOT NULL AND n.sent_at > ?
     GROUP BY d.device, n.conversation_id`,
  ).run(cutoff);
  db.exec('DROP TABLE push_shown');
}

function toTiers(db: Database): void {
  const n = db
    .query(
      `UPDATE triage SET was = decision, score = COALESCE(json_extract(probs, '$.active'), score), decision = CASE
         WHEN decision IN ('push', 'quiet') THEN CASE
           WHEN (SELECT c.shape FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE m.id = triage.message_id) IN ('direct', 'group') THEN 'quiet'
           ELSE 'digest' END
         ELSE 'drop' END
       WHERE was IS NULL AND decision != 'silent'`,
    )
    .run().changes;
  const rules = db.query(`DELETE FROM notify_rule WHERE level = 'smart'`).run().changes;
  db.exec(`DELETE FROM meta WHERE key IN ('daily_digest', 'daily_digest_state'); DROP INDEX IF EXISTS triage_level_score;`);
  if (n || rules) console.log(`three tiers: ${n} decision${n === 1 ? '' : 's'} moved from the four levels, ${rules} Smart rule${rules === 1 ? '' : 's'} now Automatic`);
}

function clearStars(db: Database): void {
  const n = db.query('UPDATE person SET starred = 0 WHERE starred != 0').run().changes;
  if (n) console.log(`stars left the app: cleared ${n} star${n === 1 ? '' : 's'}`);
}

function sourceNames(db: Database): void {
  const r = db
    .query(
      `UPDATE person SET name_source = CASE WHEN EXISTS (
         SELECT 1 FROM identity i WHERE i.person_id = person.id
           AND (lower(trim(person.name)) = lower(trim(i.display_name)) OR ltrim(lower(trim(person.name)), '@') = ltrim(lower(trim(i.handle)), '@'))
       ) THEN 'merge' ELSE 'user' END
       WHERE manual = 1 AND is_self = 0 AND name_source = 'network'`,
    )
    .run();
  if (r.changes) console.log(`names: where ${r.changes} merged or renamed ${r.changes === 1 ? 'name' : 'names'} came from`);
}

function facesOnce(host: MigrationHost): void {
  const db = host.db;
  const people = query<TableRow<'person', 'id' | 'name' | 'avatar_url'>>(db, `SELECT id, name, avatar_url FROM person WHERE is_self = 0 AND face_id IS NULL`).all();
  let renamed = 0;
  let repictured = 0;
  const norm = (x: unknown) => (typeof x === 'string' ? x.trim().toLowerCase().replace(/^@/, '') : null);
  for (const p of people) {
    const ids = query<TableRow<'identity'>>(db, 'SELECT * FROM identity WHERE person_id = ?').all(p.id);
    if (!ids.length) continue;
    const named = ids.find((i) => shownName(i) === p.name) ?? ids.find((i) => [i.display_name, i.handle].some((n) => norm(n) === norm(p.name)));
    if (named) db.query('UPDATE person SET face_id = ? WHERE id = ?').run(named.id, p.id);
    host.refreshFace(p.id as string);
    const now = query<TableRow<'person', 'name' | 'avatar_url'>>(db, 'SELECT name, avatar_url FROM person WHERE id = ?').get(p.id)!;
    if (now.name !== p.name) renamed++;
    if (now.avatar_url !== p.avatar_url) repictured++;
  }
  if (people.length) console.log(`faces: ${people.length} people shown by one of their accounts; ${renamed} renamed, ${repictured} with a new picture`);
}

function selfFaceOnce(host: MigrationHost): void {
  const db = host.db;
  const norm = (x: unknown) => (typeof x === 'string' ? x.trim().toLowerCase().replace(/^@/, '') : null);
  for (const p of query<TableRow<'person', 'id' | 'name'>>(db, `SELECT id, name FROM person WHERE is_self = 1 AND face_id IS NULL`).all()) {
    const ids = query<TableRow<'identity'>>(db, 'SELECT * FROM identity WHERE person_id = ?').all(p.id);
    if (!ids.length) continue;
    const named = ids.find((i) => shownName(i) === p.name) ?? ids.find((i) => [i.display_name, i.handle].some((n) => norm(n) === norm(p.name)));
    if (named) db.query('UPDATE person SET face_id = ? WHERE id = ?').run(named.id, p.id);
    host.refreshFace(p.id as string);
  }
}

function nicknamesToAccounts(host: MigrationHost): void {
  const db = host.db;
  const named = query<TableRow<'person', 'id' | 'name'>>(db, `SELECT id, name FROM person WHERE name_source = 'user'`).all();
  for (const p of named) {
    db.query(`UPDATE identity SET nickname = ? WHERE person_id = ? AND (nickname IS NULL OR nickname = '')`).run(p.name, p.id);
    const n = (db.query('SELECT COUNT(*) AS n FROM identity WHERE person_id = ?').get(p.id) as Row).n as number;
    if (n === 1) host.refreshFace(p.id as string);
    else db.query(`UPDATE person SET manual = 1, name_source = 'merge' WHERE id = ?`).run(p.id);
  }
  if (named.length) console.log(`names: ${named.length} nickname${named.length === 1 ? '' : 's'} moved onto the accounts of the person named`);
}

function emptySpansOnce(db: Database): void {
  db.exec(`DELETE FROM history_span WHERE NOT EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = history_span.conversation_id AND m.ts >= history_span.from_ts AND m.ts <= history_span.to_ts)`);
}

function bandsWithoutNextLook(db: Database): void {
  db.exec(`UPDATE triage SET loud_view = json_set(loud_view, '$.band', 'show') WHERE loud IS NOT NULL AND loud >= 30 AND loud < 55 AND json_extract(loud_view, '$.band') = 'next'`);
  for (const col of ['live_band', 'shadow_band']) db.exec(`UPDATE checkin SET ${col} = 'show' WHERE ${col} = 'next'`);
  db.exec(`UPDATE attn_answer SET band = 'show' WHERE band = 'next'`);
  db.exec('DROP TABLE IF EXISTS next_look');
  const prefs = query<TableRow<'meta', 'value'>>(db, `SELECT value FROM meta WHERE key = 'attention_prefs'`).get();
  if (prefs?.value) {
    const p = json<Record<string, unknown>>(prefs.value, {});
    delete p.nextLook;
    delete p.times;
    db.query(`UPDATE meta SET value = ? WHERE key = 'attention_prefs'`).run(JSON.stringify(p));
  }
}

function forgetGoneSeenVia(db: Database): void {
  db.exec('UPDATE identity SET seen_via = NULL WHERE seen_via IS NOT NULL AND seen_via NOT IN (SELECT id FROM account)');
}

function releaseGoneSelfOnce(host: MigrationHost): void {
  host.refreshSelf();
  host.releaseGoneSelf();
}

export function showResolvedTopics(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'zulip_resolved_shown'`).get()) return;
  writeTx(db, () => {
    if (db.query(`SELECT 1 FROM meta WHERE key = 'zulip_resolved_shown'`).get()) return;
    const n = db
      .query(`UPDATE place_pref SET hidden = 0 WHERE kind = 'conversation' AND hidden = 1 AND id IN (SELECT id FROM conversation WHERE network = 'zulip' AND shape = 'thread' AND archived = 1)`)
      .run().changes;
    if (n) console.log(`zulip: ${n} resolved topic${n === 1 ? '' : 's'} shown again`);
    db.query(`INSERT INTO meta (key, value) VALUES ('zulip_resolved_shown', ?)`).run(String(Date.now()));
  });
}

function initMessageOriginOnce(db: Database): void {
  db.exec(`INSERT OR IGNORE INTO message_sent_here (message_id, sent_at)
    SELECT message_id, COALESCE(updated_at, pressed_at) FROM send_queue WHERE state = 'sent' AND message_id IS NOT NULL;
    INSERT OR IGNORE INTO message_sent_here (message_id, sent_at)
    SELECT message_id, created_at FROM forward_sent;`);
}

function rewindDeletedLastMessageOnce(db: Database): string[] {
  const stale = db
    .query(
      `SELECT c.id FROM conversation c
       LEFT JOIN message m ON m.id = c.last_message_id
       WHERE (m.id IS NOT NULL AND ${isDeletedSql('m')})
          OR (c.last_message_at IS NOT NULL AND (m.id IS NULL OR m.ts < c.last_message_at)
              AND EXISTS (SELECT 1 FROM message d WHERE d.conversation_id = c.id AND d.ts >= c.last_message_at AND ${isDeletedSql('d')}))`,
    )
    .all() as Row[];
  const fixed: string[] = [];
  for (const r of stale) {
    refreshConversationLastMessage(db, r.id as string);
    fixed.push(r.id as string);
  }
  if (fixed.length) console.log(`conversations: rewound last message past deleted message on ${fixed.length} conversation${fixed.length === 1 ? '' : 's'}`);
  return fixed;
}
