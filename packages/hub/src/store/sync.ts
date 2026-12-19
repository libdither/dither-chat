/**
 * Startup migrations, triage pending/pruning queue, bootstrap assembly, and dirty flush
 * domain module extracted from `Store`.
 */
import type { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { canonicalReactionKey } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { pendingLinks } from '../add.ts';
import { postAuthors } from '../feed.ts';
import { syncSchemaColumns } from '../schemasync.ts';
import { edgeView, isDeletedSql, json, refreshConversationLastMessage, shownName, writeTx, type Row, type StoreHost } from './shared.ts';

const PRE_DEPLOY_FRESH_MS = 15 * 60_000;

function schemaSig(db: Database): string | null {
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message'`).get()) return null;
  try {
    return ((db.query(`SELECT value FROM meta WHERE key = 'schema_sig'`).get() as Row | null)?.value as string) ?? '';
  } catch {
    return '';
  }
}

function snapshotBeforeMigrating(db: Database, path: string): void {
  if (path === ':memory:' || path === '') return;
  const dir = join(dirname(path), 'backups');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const preDeploy = join(dir, 'pre-deploy.sqlite');
  if (existsSync(preDeploy) && Date.now() - statSync(preDeploy).mtimeMs < PRE_DEPLOY_FRESH_MS) {
    console.log(`schema changed: ${preDeploy} was copied just before this start, so no second copy before migrating`);
    return;
  }
  const file = join(dir, `pre-migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  chmodSync(file, 0o600);
  console.log(`schema changed: copied the database to ${file} before migrating`);
  const old = readdirSync(dir).filter((f) => /^pre-migrate-.*\.sqlite$/.test(f)).sort();
  const keep = Number(process.env.DITHER_PRE_MIGRATE_KEEP) || 2;
  for (const f of old.slice(0, Math.max(0, old.length - keep))) rmSync(join(dir, f), { force: true });
}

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
  if (db.query(`SELECT 1 FROM meta WHERE key = 'tiers_at'`).get()) return;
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
  db.query(`INSERT INTO meta (key, value) VALUES ('tiers_at', ?)`).run(String(Date.now()));
}

function clearStars(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'stars_cleared'`).get()) return;
  const n = db.query('UPDATE person SET starred = 0 WHERE starred != 0').run().changes;
  if (n) console.log(`stars left the app: cleared ${n} star${n === 1 ? '' : 's'}`);
  db.query(`INSERT INTO meta (key, value) VALUES ('stars_cleared', ?)`).run(String(Date.now()));
}

function sourceNames(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'name_source_set'`).get()) return;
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
  db.query(`INSERT INTO meta (key, value) VALUES ('name_source_set', ?)`).run(String(Date.now()));
}

function facesOnce(host: StoreHost): void {
  const db = host.db;
  if (db.query(`SELECT 1 FROM meta WHERE key = 'person_faces'`).get()) return;
  const people = db.query(`SELECT id, name, avatar_url FROM person WHERE is_self = 0 AND face_id IS NULL`).all() as Row[];
  let renamed = 0;
  let repictured = 0;
  const norm = (x: unknown) => (typeof x === 'string' ? x.trim().toLowerCase().replace(/^@/, '') : null);
  for (const p of people) {
    const ids = db.query('SELECT * FROM identity WHERE person_id = ?').all(p.id) as Row[];
    if (!ids.length) continue;
    const named = ids.find((i) => shownName(i) === p.name) ?? ids.find((i) => [i.display_name, i.handle].some((n) => norm(n) === norm(p.name)));
    if (named) db.query('UPDATE person SET face_id = ? WHERE id = ?').run(named.id, p.id);
    host.refreshFace(p.id as string);
    const now = db.query('SELECT name, avatar_url FROM person WHERE id = ?').get(p.id) as Row;
    if (now.name !== p.name) renamed++;
    if (now.avatar_url !== p.avatar_url) repictured++;
  }
  if (people.length) console.log(`faces: ${people.length} people shown by one of their accounts; ${renamed} renamed, ${repictured} with a new picture`);
  db.query(`INSERT INTO meta (key, value) VALUES ('person_faces', ?)`).run(String(Date.now()));
}

function selfFaceOnce(host: StoreHost): void {
  const db = host.db;
  if (db.query(`SELECT 1 FROM meta WHERE key = 'self_person_face'`).get()) return;
  const norm = (x: unknown) => (typeof x === 'string' ? x.trim().toLowerCase().replace(/^@/, '') : null);
  for (const p of db.query(`SELECT id, name FROM person WHERE is_self = 1 AND face_id IS NULL`).all() as Row[]) {
    const ids = db.query('SELECT * FROM identity WHERE person_id = ?').all(p.id) as Row[];
    if (!ids.length) continue;
    const named = ids.find((i) => shownName(i) === p.name) ?? ids.find((i) => [i.display_name, i.handle].some((n) => norm(n) === norm(p.name)));
    if (named) db.query('UPDATE person SET face_id = ? WHERE id = ?').run(named.id, p.id);
    host.refreshFace(p.id as string);
  }
  db.query(`INSERT INTO meta (key, value) VALUES ('self_person_face', ?)`).run(String(Date.now()));
}

function nicknamesToAccounts(host: StoreHost): void {
  const db = host.db;
  if (db.query(`SELECT 1 FROM meta WHERE key = 'nicknames_by_account'`).get()) return;
  const named = db.query(`SELECT id, name FROM person WHERE name_source = 'user'`).all() as Row[];
  for (const p of named) {
    db.query(`UPDATE identity SET nickname = ? WHERE person_id = ? AND (nickname IS NULL OR nickname = '')`).run(p.name, p.id);
    const n = (db.query('SELECT COUNT(*) AS n FROM identity WHERE person_id = ?').get(p.id) as Row).n as number;
    if (n === 1) host.refreshFace(p.id as string);
    else db.query(`UPDATE person SET manual = 1, name_source = 'merge' WHERE id = ?`).run(p.id);
  }
  if (named.length) console.log(`names: ${named.length} nickname${named.length === 1 ? '' : 's'} moved onto the accounts of the person named`);
  db.query(`INSERT INTO meta (key, value) VALUES ('nicknames_by_account', ?)`).run(String(Date.now()));
}

function emptySpansOnce(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'spans_without_messages'`).get()) return;
  db.exec(`DELETE FROM history_span WHERE NOT EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = history_span.conversation_id AND m.ts >= history_span.from_ts AND m.ts <= history_span.to_ts)`);
  db.exec(`INSERT INTO meta (key, value) VALUES ('spans_without_messages', '1')`);
}

function bandsWithoutNextLook(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'bands_without_next'`).get()) return;
  db.exec(`UPDATE triage SET loud_view = json_set(loud_view, '$.band', 'show') WHERE loud IS NOT NULL AND loud >= 30 AND loud < 55 AND json_extract(loud_view, '$.band') = 'next'`);
  for (const col of ['live_band', 'shadow_band']) db.exec(`UPDATE checkin SET ${col} = 'show' WHERE ${col} = 'next'`);
  db.exec(`UPDATE attn_answer SET band = 'show' WHERE band = 'next'`);
  db.exec('DROP TABLE IF EXISTS next_look');
  const prefs = db.query(`SELECT value FROM meta WHERE key = 'attention_prefs'`).get() as Row | null;
  if (prefs?.value) {
    const p = json<Record<string, unknown>>(prefs.value, {});
    delete p.nextLook;
    delete p.times;
    db.query(`UPDATE meta SET value = ? WHERE key = 'attention_prefs'`).run(JSON.stringify(p));
  }
  db.exec(`INSERT INTO meta (key, value) VALUES ('bands_without_next', '1')`);
}

function forgetGoneSeenVia(db: Database): void {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'seen_via_gone'`).get()) return;
  db.exec('UPDATE identity SET seen_via = NULL WHERE seen_via IS NOT NULL AND seen_via NOT IN (SELECT id FROM account)');
  db.exec(`INSERT INTO meta (key, value) VALUES ('seen_via_gone', '1')`);
}

function releaseGoneSelfOnce(host: StoreHost): void {
  if (host.db.query(`SELECT 1 FROM meta WHERE key = 'gone_self_released'`).get()) return;
  host.refreshSelf();
  host.releaseGoneSelf();
  host.db.exec(`INSERT INTO meta (key, value) VALUES ('gone_self_released', '1')`);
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
  if (db.query(`SELECT 1 FROM meta WHERE key = 'origin_tracked_since'`).get()) return;
  db.exec(`INSERT OR IGNORE INTO message_sent_here (message_id, sent_at)
    SELECT message_id, COALESCE(updated_at, pressed_at) FROM send_queue WHERE state = 'sent' AND message_id IS NOT NULL;
    INSERT OR IGNORE INTO message_sent_here (message_id, sent_at)
    SELECT message_id, created_at FROM forward_sent;`);
  db.query(`INSERT INTO meta (key, value) VALUES ('origin_tracked_since', ?)`).run(String(Date.now()));
}

function rewindDeletedLastMessageOnce(db: Database): string[] {
  if (db.query(`SELECT 1 FROM meta WHERE key = 'last_message_non_deleted'`).get()) return [];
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
  db.query(`INSERT INTO meta (key, value) VALUES ('last_message_non_deleted', ?)`).run(String(Date.now()));
  return fixed;
}

export function runStartupMigrations(host: StoreHost, path: string, schema: string, sig: string, step: (name: string) => void): string[] {
  const db = host.db;
  const known = schemaSig(db);
  if (known !== null && known !== sig) {
    snapshotBeforeMigrating(db, path);
    step('pre-migrate copy');
  }
  let repairedConvs: string[] = [];
  db.transaction(() => {
    const reactionsBefore = oldReactions(db);
    const oldTriage = setAsideTriage(db);
    const oldLog = setAside(db, 'change_log', 'actor_id', ['change_log_target']);
    const hadAddRequestSeen = !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'add_request_seen'`).get();
    const added = syncSchemaColumns(db, schema);
    db.exec(schema);
    if (oldTriage) adoptOldTriage(db, oldTriage);
    if (oldLog) adoptOldChangeLog(db);
    if (added.has('message.mentions_all')) markBroadcasts(db);
    if (added.has('vantage.wildcards')) countWildcards(db);
    if (!hadAddRequestSeen) db.exec('INSERT OR IGNORE INTO add_request_seen (account_id, native_id, at) SELECT account_id, native_id, ts FROM add_request');
    adoptOldReactions(db, reactionsBefore);
    clearStars(db);
    toTiers(db);
    notifiedTimes(db);
    sourceNames(db);
    nicknamesToAccounts(host);
    facesOnce(host);
    selfFaceOnce(host);
    forgetGoneSeenVia(db);
    releaseGoneSelfOnce(host);
    bandsWithoutNextLook(db);
    emptySpansOnce(db);
    migrateActiveNotifications(db);
    initMessageOriginOnce(db);
    repairedConvs = rewindDeletedLastMessageOnce(db);
    db.query(`INSERT INTO meta (key, value) VALUES ('schema_sig', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(sig);
  }).immediate();
  step('migrations');
  return repairedConvs;
}

// ------------------------------------------------------------ triage queue & pruning

export function pendTriage(host: StoreHost, ids: readonly string[], at = Date.now()): void {
  const q = host.db.query('INSERT OR IGNORE INTO triage_pending (message_id, at) VALUES (?, ?)');
  host.db
    .transaction(() => {
      for (const id of ids) q.run(id, at);
    })
    .immediate();
}

export function triageDone(host: StoreHost, id: string): void {
  host.db.query('DELETE FROM triage_pending WHERE message_id = ?').run(id);
}

export function takePendingTriage(host: StoreHost, since: number): string[] {
  return host.db
    .transaction(() => {
      const ids = (host.db.query('SELECT message_id FROM triage_pending WHERE at >= ? ORDER BY at, rowid').all(since) as Row[]).map((r) => r.message_id as string);
      host.db.query('DELETE FROM triage_pending WHERE at < ?').run(since);
      return ids;
    })
    .immediate();
}

export function pruneTriageSql(yours: string): string {
  return `DELETE FROM triage WHERE rowid IN (
         SELECT t.rowid FROM triage t JOIN message m ON m.id = t.message_id
         WHERE t.created_at < ? AND t.feedback IS NULL AND t.marked_at IS NULL AND t.explore IS NULL AND +t.decision IN ('drop', 'silent')
           AND NOT EXISTS (SELECT 1 FROM attn_answer a WHERE a.id = 'vote_' || t.message_id)
           AND m.conversation_id NOT IN (${yours})
         LIMIT ?)`;
}

export function pruneTriage(host: StoreHost, now = Date.now(), keepDays = Number(process.env.DITHER_TRIAGE_KEEP_DAYS) || 90, limit = 5000): number {
  const self = [...host.selfIdentities];
  if (!self.length) {
    return host.db.query(pruneTriageSql('SELECT NULL WHERE 0')).run(now - keepDays * 86_400_000, limit).changes;
  }
  const yours = 'SELECT DISTINCT conversation_id FROM message WHERE author_id IN (SELECT value FROM json_each(?))';
  const r = host.db.query(pruneTriageSql(yours)).run(now - keepDays * 86_400_000, JSON.stringify(self), limit);
  return r.changes;
}

// ------------------------------------------------------------ bootstrap & flush

export function bootstrap(host: StoreHost, opts: { edgesInConversations?: boolean; skipLiveOverlays?: boolean } = {}): P.Bootstrap {
  const db = host.db;
  const convRows = db.query('SELECT * FROM conversation').all() as Row[];
  const edges = (db.query('SELECT * FROM space_edge').all() as Row[]).map(edgeView);
  const parts = db.query('SELECT * FROM participant ORDER BY conversation_id, identity_id').all() as Row[];
  const vants = db.query('SELECT * FROM vantage').all() as Row[];
  const lastIds = convRows.map((c) => c.last_message_id).filter(Boolean);
  const lasts = new Map<string, Row>();
  if (lastIds.length) {
    for (const m of db.query('SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(lastIds)) as Row[]) lasts.set(m.id as string, m);
  }
  const P_ = new Map<string, Row[]>();
  for (const p of parts) (P_.get(p.conversation_id) ?? P_.set(p.conversation_id, []).get(p.conversation_id)!).push(p);
  const V = new Map<string, Row[]>();
  const VS = new Map<string, Row[]>();
  for (const v of vants) {
    const map = v.target_kind === 'conversation' ? V : v.target_kind === 'space' ? VS : null;
    if (map) (map.get(v.target_id) ?? map.set(v.target_id, []).get(v.target_id)!).push(v);
  }
  const E = new Map<string, P.SpaceEdgeView[]>();
  const spaceEdges: P.SpaceEdgeView[] = [];
  for (const e of edges) {
    if (e.childKind === 'conversation') (E.get(e.childId) ?? E.set(e.childId, []).get(e.childId)!).push(e);
    else if (e.childKind === 'space') spaceEdges.push(e);
  }

  const identityIds = new Set<string>();
  for (const p of parts) identityIds.add(p.identity_id);
  for (const m of lasts.values()) if (m.author_id) identityIds.add(m.author_id);
  for (const r of db.query('SELECT id FROM identity WHERE person_id IS NOT NULL').all() as Row[]) identityIds.add(r.id);
  for (const r of db.query('SELECT from_id FROM add_request WHERE from_id IS NOT NULL AND resolved_at IS NULL').all() as Row[]) identityIds.add(r.from_id);
  for (const s of host.selfIdentities) identityIds.add(s);

  // Single identity table read yields views, personOf, idsByPerson, and vias (eliminates a 2nd scan over identity).
  const validAccounts = new Set((db.query('SELECT id FROM account').all() as Row[]).map((a) => a.id as string));
  const idList = [...identityIds].filter(Boolean);
  const idRows = idList.length ? (db.query('SELECT * FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(idList)) as Row[]) : [];
  const identities: P.IdentityView[] = [];
  const personOf = new Map<string, string | null>();
  const idsByPerson = new Map<string, string[]>();
  const vias = new Map<string, { via: string; url: string | null }[]>();
  for (const r of idRows) {
    const view = host.identityView(r);
    identities.push(view);
    personOf.set(view.id, view.personId);
    if (view.personId) {
      (idsByPerson.get(view.personId) ?? idsByPerson.set(view.personId, []).get(view.personId)!).push(view.id);
      if (r.seen_via && validAccounts.has(r.seen_via as string)) {
        (vias.get(view.personId) ?? vias.set(view.personId, []).get(view.personId)!).push({ via: r.seen_via as string, url: (r.avatar_url as string | null) ?? null });
      }
    }
  }

  const links = pendingLinks(db);
  const threads = host.threadPartsOf(convRows);
  const convArchives = host.allArchives('conversation');
  const spaceArchives = host.allArchives('space');
  const conversationEdges: (string | null)[][] = [];
  const conversations = convRows.map((r) => {
    const ps = (P_.get(r.id) ?? []).map((p) => p.identity_id as string);
    const peer = r.shape === 'direct' ? (personOf.get(ps.find((p) => !host.isSelf(p)) ?? '') ?? null) : null;
    const es = E.get(r.id) ?? [];
    conversationEdges.push(es.map((e) => e.position));
    return host.assembleConversation(
      r,
      es.map((e) => e.parentId),
      ps,
      V.get(r.id) ?? [],
      r.last_message_id ? (lasts.get(r.last_message_id) ?? null) : null,
      peer,
      links,
      threads.get(r.id),
      convArchives.get(r.id) ?? null,
    );
  });

  const persons = (db.query('SELECT * FROM person').all() as Row[]).map((p) => host.personView(p, idsByPerson.get(p.id) ?? [], vias));
  const spaces = (db.query('SELECT * FROM space').all() as Row[]).map((s) => {
    const vs = VS.get(s.id) ?? [];
    return host.spaceView(s, vs.map((v) => v.account_id as string), vs.find((v) => v.native_mute)?.native_mute ?? null, spaceArchives.get(s.id) ?? null);
  });
  const self = db.query('SELECT id FROM person WHERE is_self = 1').get() as Row | null;
  return {
    selfPersonId: self?.id ?? null,
    accounts: opts.skipLiveOverlays ? [] : host.accounts().map((a) => host.accountView(a)),
    persons,
    identities,
    spaces,
    ...(opts.edgesInConversations ? { edges: spaceEdges, conversationEdges } : { edges }),
    conversations,
    folders: host.folders(),
    placePrefs: host.placePrefs(),
    categories: host.categories(),
    placeCategories: host.placeCategories(),
    categoryProvider: host.categoryProvider,
    ...(host.accountsManager ? { accountsManager: host.accountsManager } : {}),
    rules: host.rules(),
    reactionUsage: host.reactionUsage(),
    presence: opts.skipLiveOverlays || !host.presenceNow ? [] : host.presenceNow.list(),
    now: Date.now(),
  };
}

/** Identity IDs referenced by one MessageView (matches store/messages.ts identitiesOf). */
function identityIdsInMessage(m: P.MessageView): Set<string> {
  const ids = new Set<string>();
  if (m.authorId) ids.add(m.authorId);
  for (const r of m.reactions) for (const i of r.identityIds) ids.add(i);
  for (const p of m.shared ?? []) for (const a of postAuthors(p)) ids.add(a);
  if (m.body.includes('<@')) {
    for (const mm of m.body.matchAll(/<@!?([^>\s]+)>/g)) ids.add(hubId('idn', m.network, mm[1]!));
  }
  return ids;
}

export function flush(host: StoreHost, all = false): P.ClientEvent[] {
  const d = host.dirty;
  const presence = host.presenceNow.take(all);
  if (!host.db.inTransaction) host.presenceNow.save();
  if (d.empty) return presence ? [presence] : [];
  if (d.accounts.size || d.identities.size || d.persons.size || d.spaces.size || d.removed.length) host.bumpGraph();
  const out: P.ClientEvent[] = [];
  for (const id of d.accounts) {
    const a = host.account(id);
    if (a) out.push({ t: 'account', account: host.accountView(a) });
  }
  if (d.identities.size) {
    // Batch dirty identity lookups into one SQL query instead of N per-id queries during bursts/roster syncs.
    const byId = new Map(host.identitiesByIds(d.identities).map((i) => [i.id, i]));
    for (const id of d.identities) {
      const identity = byId.get(id);
      if (identity) out.push({ t: 'identity', identity });
    }
  }
  for (const id of d.persons) {
    const r = host.db.query('SELECT * FROM person WHERE id = ?').get(id) as Row | null;
    if (r) out.push({ t: 'person', person: host.personView(r) });
  }
  for (const id of d.spaces) {
    const r = host.db.query('SELECT * FROM space WHERE id = ?').get(id) as Row | null;
    if (r) out.push({ t: 'space', space: host.spaceView(r), edges: host.edgesOfSpace(id) });
  }
  if (d.conversations.size === 1) {
    for (const id of d.conversations) {
      const c = host.conversationView(id);
      if (c) out.push({ t: 'conversation', conversation: c });
    }
  } else if (d.conversations.size > 1) {
    const byId = new Map(host.conversationViews([...d.conversations]).map((c) => [c.id, c]));
    for (const id of d.conversations) {
      const c = byId.get(id);
      if (c) out.push({ t: 'conversation', conversation: c });
    }
  }
  if (d.messages.size) {
    const ids = [...d.messages.keys()];
    const rows = host.db.query(`SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Row[];
    const views = host.messageViews(rows);
    // Fetch all identities referenced across the flushed message batch in one SQL query instead of 1 query per message.
    if (views.length === 1) {
      const m = views[0]!;
      out.push({ t: 'message', message: m, identities: host.identitiesOf([m]), live: d.messages.get(m.id) ?? false });
    } else if (views.length > 1) {
      const allIdns = new Map(host.identitiesOf(views).map((i) => [i.id, i]));
      for (const m of views) {
        const wanted = identityIdsInMessage(m);
        const idns: P.IdentityView[] = [];
        for (const iid of wanted) {
          const v = allIdns.get(iid);
          if (v) idns.push(v);
        }
        out.push({ t: 'message', message: m, identities: idns, live: d.messages.get(m.id) ?? false });
      }
    }
  }
  out.push(...d.removed, ...d.extra);
  if (presence) out.push(presence);
  host.dirty.accounts.clear();
  host.dirty.identities.clear();
  host.dirty.persons.clear();
  host.dirty.spaces.clear();
  host.dirty.conversations.clear();
  host.dirty.messages.clear();
  host.dirty.removed = [];
  host.dirty.extra = [];
  return out;
}
