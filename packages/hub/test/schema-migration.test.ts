/**
 * Schema migration, convergence, rollback safety, and failure-atomicity invariants across the hub database:
 *
 *   1. Every old-db fixture opened by Store + MailStore + Devices + PushService converges to the full set of tables,
 *      columns, indexes, and triggers of a fresh database, and passes PRAGMA integrity_check and foreign_key_check.
 *   2. Reopening a migrated database is idempotent and does not write a second pre-migrate backup.
 *   3. Code-only rollback tolerance (deployer.ts rolls back code, not hub.sqlite): a database migrated forward with
 *      additive columns, a new table/index, and a bumped schema_sig still opens cleanly on current Store + MailStore,
 *      skips a second copy when pre-deploy.sqlite is fresh, preserves existing AND future data untouched, and handles
 *      normal reads/writes/search.
 *   4. Atomic failure: if a migration aborts mid-transaction, Store leaves the database untouched at its previous
 *      schema_sig while keeping the pre-migrate backup intact on disk.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Devices } from '../src/devices.ts';
import { MailStore } from '../src/mail/store.ts';
import { migrations } from '../src/migrations/registry.ts';
import { PushService } from '../src/push.ts';
import { syncSchemaColumns } from '../src/schemasync.ts';
import { mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const fixturesDir = join(import.meta.dir, 'fixtures/old-db');

const cols = (db: Database, table: string) =>
  (db.query(`SELECT name FROM pragma_table_info(?) ORDER BY name`).all(table) as { name: string }[]).map((r) => r.name);

const objects = (db: Database, type: 'table' | 'index' | 'trigger') =>
  (
    db
      .query(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts_%' ORDER BY name`)
      .all(type) as { name: string }[]
  ).map((r) => r.name);

function openAll(path: string): { store: Store; mail: MailStore } {
  const store = new Store(path, mediaSigner('s'));
  const mail = new MailStore(store.db);
  return { store, mail };
}

function assertHealthy(db: Database) {
  expect(db.query('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
}

describe('hub schema migration convergence and integrity', () => {
  const fresh = openAll(':memory:');
  const freshTables = objects(fresh.store.db, 'table');
  const freshIndexes = objects(fresh.store.db, 'index');
  const freshTriggers = objects(fresh.store.db, 'trigger');
  const freshCols = new Map(freshTables.map((t) => [t, cols(fresh.store.db, t)]));

  const fixtureFiles = readdirSync(fixturesDir)
    .filter((f) => f.endsWith('.sqlite.gz'))
    .sort();

  test('splitting the journal index preserves saved positions, removals and message changes', () => {
    const work = mkdtempSync(join(tmpdir(), 'dither-schema-journal-'));
    try {
      const path = join(work, 'hub.sqlite');
      const first = openAll(path).store;
      first.journal.record([{ kind: 'purged', id: 'old', removed: true }, { kind: 'message', id: 'next', conv: 'room' }]);
      const pos = first.journal.position();
      first.journal.close();
      first.db.close();

      const old = new Database(path);
      old.exec(`DROP INDEX sync_change_meta;
        DROP INDEX sync_change_message;
        CREATE INDEX sync_change_kind ON sync_change(kind, seq);
        UPDATE meta SET value = 'before-split' WHERE key = 'schema_sig'`);
      old.close();

      const next = openAll(path).store;
      try {
        expect(objects(next.db, 'index')).toEqual(freshIndexes);
        expect(next.journal.position()).toEqual(pos);
        expect(next.journal.since(pos.seq - 1)).toEqual([{ kind: 'purged', id: 'old', seq: pos.seq }]);
        expect(next.raw("SELECT id, conv FROM sync_change WHERE kind = 'message'")).toEqual([{ id: 'next', conv: 'room' }]);
        assertHealthy(next.db);
      } finally {
        next.db.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('fresh database itself passes integrity and foreign-key checks and is idempotent on reopen', () => {
    const work = mkdtempSync(join(tmpdir(), 'dither-schema-fresh-'));
    try {
      const p = join(work, 'hub.sqlite');
      const first = openAll(p);
      assertHealthy(first.store.db);
      const snap = {
        tables: objects(first.store.db, 'table'),
        indexes: objects(first.store.db, 'index'),
        triggers: objects(first.store.db, 'trigger'),
      };
      first.store.db.close();

      const second = openAll(p);
      assertHealthy(second.store.db);
      expect(objects(second.store.db, 'table')).toEqual(snap.tables);
      expect(objects(second.store.db, 'index')).toEqual(snap.indexes);
      expect(objects(second.store.db, 'trigger')).toEqual(snap.triggers);
      second.store.db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const file of fixtureFiles) {
    test(`old fixture ${file} converges to every fresh table, column, index, and trigger and passes integrity checks`, () => {
      const work = mkdtempSync(join(tmpdir(), 'dither-schema-conv-'));
      try {
        const p = join(work, 'hub.sqlite');
        writeFileSync(p, Bun.gunzipSync(readFileSync(join(fixturesDir, file))));

        const { store } = openAll(p);
        assertHealthy(store.db);

        const tables = objects(store.db, 'table');
        const indexes = objects(store.db, 'index');
        const triggers = objects(store.db, 'trigger');

        // Every table, column, index, and trigger a fresh hub creates must exist after migrating an older hub's DB.
        const missingTables = freshTables.filter((t) => !tables.includes(t));
        expect(missingTables).toEqual([]);
        const missingIndexes = freshIndexes.filter((i) => !indexes.includes(i));
        expect(missingIndexes).toEqual([]);
        expect(store.raw<{ name: string }>("PRAGMA index_info('message_conv_ts')").map((c) => c.name)).toEqual(['conversation_id', 'ts', 'id']);
        const missingTriggers = freshTriggers.filter((tr) => !triggers.includes(tr));
        expect(missingTriggers).toEqual([]);

        for (const t of freshTables) {
          const have = cols(store.db, t);
          const missing = freshCols.get(t)!.filter((c) => !have.includes(c));
          expect({ table: t, missing }).toEqual({ table: t, missing: [] });
        }

        const backupsAfterFirst = readdirSync(join(work, 'backups')).filter((f) => /^pre-migrate-.*\.sqlite$/.test(f));
        expect(backupsAfterFirst).toHaveLength(1);
        store.db.close();

        // Reopening is idempotent: no second backup and identical schema objects.
        const again = openAll(p);
        assertHealthy(again.store.db);
        expect(objects(again.store.db, 'table')).toEqual(tables);
        expect(objects(again.store.db, 'index')).toEqual(indexes);
        expect(objects(again.store.db, 'trigger')).toEqual(triggers);
        expect(readdirSync(join(work, 'backups')).filter((f) => /^pre-migrate-.*\.sqlite$/.test(f))).toHaveLength(1);
        again.store.db.close();
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
});

describe('code-only rollback and atomic migration failure', () => {
  test('rolling back onto a forward-migrated DB (extra additive columns, table, index, new schema_sig) preserves all data and works', () => {
    const work = mkdtempSync(join(tmpdir(), 'dither-schema-rollback-'));
    try {
      const p = join(work, 'hub.sqlite');
      const init = openAll(p);
      const acc = init.store.createAccount({ network: 'signal', label: 'Demo', color: '#5CC8FF', adapter: 'signal' });
      init.store.ingest(acc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann Lee' } });
      init.store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chat1', shape: 'direct', name: 'Ann Lee' } });
      init.store.ingest(acc, {
        t: 'message',
        message: { nativeId: 'm1', conversation: 'chat1', author: 'ann', body: 'rollbackcheckalpha', ts: 1_700_000_000_000 },
      });
      init.store.db.close();

      // Simulate a newer release migrating the DB forward with expand-only changes, plus a fresh pre-deploy backup.
      mkdirSync(join(work, 'backups'), { recursive: true, mode: 0o700 });
      writeFileSync(join(work, 'backups', 'pre-deploy.sqlite'), 'online-backup');
      const fwd = new Database(p);
      fwd.exec(`
        ALTER TABLE message ADD COLUMN future_note TEXT;
        ALTER TABLE conversation ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE person ADD COLUMN future_tag TEXT;
        ALTER TABLE mail_message ADD COLUMN future_rank REAL;
        CREATE TABLE future_rollup (id TEXT PRIMARY KEY, score REAL NOT NULL, updated_at INTEGER NOT NULL);
        CREATE INDEX future_rollup_updated ON future_rollup(updated_at);
        UPDATE message SET future_note = 'kept-across-rollback' WHERE body = 'rollbackcheckalpha';
        INSERT INTO future_rollup (id, score, updated_at) VALUES ('r1', 0.95, 1700000001000);
        UPDATE meta SET value = 'future9999999999' WHERE key = 'schema_sig';
      `);
      fwd.close();

      // Now simulate deployer rolling back code to the current release without touching hub.sqlite.
      const rolled = openAll(p);
      assertHealthy(rolled.store.db);

      // Fresh pre-deploy.sqlite meant rollback did not take a blocking pre-migrate copy.
      expect(readdirSync(join(work, 'backups'))).toEqual(['pre-deploy.sqlite']);

      // Existing rows and full-text search still work.
      const res1 = rolled.store.search('rollbackcheckalpha');
      expect(res1.hits.length).toBe(1);
      expect(res1.hits[0].message.body).toBe('rollbackcheckalpha');

      // New writes succeed on the rolled-back code.
      const accNow = rolled.store.account(acc.id)!;
      rolled.store.ingest(accNow, {
        t: 'message',
        message: { nativeId: 'm2', conversation: 'chat1', author: 'ann', body: 'written-after-rollback', ts: 1_700_000_002_000 },
      });
      expect(rolled.store.search('written-after-rollback').hits.length).toBe(1);

      // Forward release's extra columns, values, and tables survive rollback intact.
      const note = rolled.store.db.query(`SELECT future_note FROM message WHERE body = 'rollbackcheckalpha'`).get() as { future_note: string };
      expect(note.future_note).toBe('kept-across-rollback');
      const rollup = rolled.store.db.query(`SELECT id, score FROM future_rollup WHERE id = 'r1'`).get() as { id: string; score: number };
      expect(rollup).toEqual({ id: 'r1', score: 0.95 });
      assertHealthy(rolled.store.db);
      rolled.store.db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('a migration failure rolls back the transaction atomically and leaves the pre-migrate backup intact', () => {
    const work = mkdtempSync(join(tmpdir(), 'dither-schema-abort-'));
    try {
      const p = join(work, 'hub.sqlite');
      const init = openAll(p);
      const acc = init.store.createAccount({ network: 'signal', label: 'Demo', color: '#5CC8FF', adapter: 'signal' });
      init.store.ingest(acc, { t: 'identity', identity: { nativeId: 'bob', displayName: 'Bob' } });
      init.store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'chat2', shape: 'direct', name: 'Bob' } });
      init.store.ingest(acc, {
        t: 'message',
        message: { nativeId: 'm1', conversation: 'chat2', author: 'bob', body: 'must-survive-abort', ts: 1_700_000_000_000 },
      });
      init.store.db.close();

      // Mark schema_sig old AND inject a trigger that aborts right as the migration transaction writes the new sig.
      const raw = new Database(p);
      raw.exec(`
        UPDATE meta SET value = 'before_abort' WHERE key = 'schema_sig';
        DELETE FROM meta WHERE key = 'stars_cleared';
        CREATE TRIGGER fail_schema_sig BEFORE UPDATE OF value ON meta WHEN NEW.key = 'schema_sig'
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-migration failure');
        END;
      `);
      raw.close();

      expect(() => new Store(p, mediaSigner('s'))).toThrow(/simulated mid-migration failure/);

      // Transaction rolled back atomically: neither schema_sig nor stars_cleared persisted.
      const after = new Database(p, { readonly: true });
      assertHealthy(after);
      expect((after.query(`SELECT value FROM meta WHERE key = 'schema_sig'`).get() as { value: string }).value).toBe('before_abort');
      expect(after.query(`SELECT value FROM meta WHERE key = 'stars_cleared'`).get()).toBeNull();
      expect((after.query(`SELECT body FROM message LIMIT 1`).get() as { body: string }).body).toBe('must-survive-abort');
      after.close();

      // And the pre-migrate backup was written before the failed migration and contains the original data.
      const backups = readdirSync(join(work, 'backups')).filter((f) => /^pre-migrate-.*\.sqlite$/.test(f));
      expect(backups).toHaveLength(1);
      const bak = new Database(join(work, 'backups', backups[0]), { readonly: true });
      assertHealthy(bak);
      expect((bak.query(`SELECT body FROM message LIMIT 1`).get() as { body: string }).body).toBe('must-survive-abort');
      bak.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('syncSchemaColumns and centralized hub.sqlite DDL', () => {
  test('Store + MailStore alone create the complete schema; Devices and PushService perform no DDL', () => {
    const store = new Store(':memory:', mediaSigner('s'));
    new MailStore(store.db);
    const snap = {
      tables: objects(store.db, 'table'),
      indexes: objects(store.db, 'index'),
      triggers: objects(store.db, 'trigger'),
      pushCols: cols(store.db, 'push_subscription'),
    };
    new Devices(store, new Triage(store));
    new PushService(store, { publicKey: 'pub', privateKey: 'priv' }, 'mailto:test@example.com', {});
    expect(objects(store.db, 'table')).toEqual(snap.tables);
    expect(objects(store.db, 'index')).toEqual(snap.indexes);
    expect(objects(store.db, 'trigger')).toEqual(snap.triggers);
    expect(cols(store.db, 'push_subscription')).toEqual(snap.pushCols);
  });

  test('syncSchemaColumns adds missing additive columns, ignores absent/virtual tables, and is idempotent', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE item (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO item (id, name) VALUES ('i1', 'alpha');
      CREATE VIRTUAL TABLE item_fts USING fts5(name);
    `);

    const desired = `
      CREATE TABLE IF NOT EXISTS item (
        id    TEXT PRIMARY KEY,
        name  TEXT NOT NULL,
        note  TEXT,
        flags INTEGER NOT NULL DEFAULT 0,
        kind  TEXT NOT NULL DEFAULT 'plain'
      );
      CREATE TABLE IF NOT EXISTS brand_new (
        id TEXT PRIMARY KEY,
        v  INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS item_fts USING fts5(name);
    `;

    const added = syncSchemaColumns(db, desired);
    expect([...added].sort()).toEqual(['item.flags', 'item.kind', 'item.note']);
    expect(cols(db, 'item')).toEqual(['flags', 'id', 'kind', 'name', 'note']);
    // Absent tables are left for db.exec(schema) rather than created by syncSchemaColumns.
    expect(objects(db, 'table')).not.toContain('brand_new');
    // Existing row received defaults for the new columns.
    expect(db.query(`SELECT id, name, note, flags, kind FROM item WHERE id = 'i1'`).get()).toEqual({
      id: 'i1',
      name: 'alpha',
      note: null,
      flags: 0,
      kind: 'plain',
    });

    // Running again is a no-op.
    expect([...syncSchemaColumns(db, desired)]).toEqual([]);
    db.close();
  });

  test('syncSchemaColumns fails loudly when a new NOT NULL column lacks a DEFAULT', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE item (id TEXT PRIMARY KEY);
      INSERT INTO item (id) VALUES ('i1');
    `);
    const bad = `CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, required_no_default TEXT NOT NULL);`;
    expect(() => syncSchemaColumns(db, bad)).toThrow(/NOT NULL/i);
    db.close();
  });

  test('no hub.sqlite module executes DDL outside schema.sql and mail/schema*.sql', () => {
    const srcRoot = join(import.meta.dir, '../src');
    // Separate SQLite files (not hub.sqlite) and the column-sync helper itself.
    const separateDbs = new Set(['auth.ts', 'approvals.ts', 'embeddings.ts', 'schemasync.ts']);
    const ddlPattern = /\b(?:CREATE\s+(?:TEMP\s+|TEMPORARY\s+|VIRTUAL\s+)?TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|CREATE\s+TRIGGER|ALTER\s+TABLE)\b/i;
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');

    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (entry.name.endsWith('.ts')) out.push(full);
      }
      return out;
    };

    const offenders: string[] = [];
    for (const file of walk(srcRoot)) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/');
      if (separateDbs.has(rel) || rel.startsWith('imports/')) continue;
      const code = stripComments(readFileSync(file, 'utf8'));
      // Legacy migrations may only run legacy table-rebuild renames (ALTER TABLE ... RENAME TO), never CREATE/ADD COLUMN DDL.
      if (rel === 'migrations/registry.ts') {
        const forbiddenInStore = /\b(?:CREATE\s+(?:TEMP\s+|TEMPORARY\s+|VIRTUAL\s+)?TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|CREATE\s+TRIGGER|ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN)\b/i;
        if (forbiddenInStore.test(code)) offenders.push(rel);
        continue;
      }
      if (ddlPattern.test(code)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});

test('historical markers retain their order, values and one-time effects across a reopen', () => {
  const keys = migrations.flatMap((step) => step.marker ? [step.marker] : []);
  expect(keys).toEqual([
    'stars_cleared', 'tiers_at', 'list_times', 'name_source_set', 'nicknames_by_account', 'person_faces', 'self_person_face',
    'seen_via_gone', 'gone_self_released', 'bands_without_next', 'spans_without_messages', 'origin_tracked_since', 'last_message_non_deleted',
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'migration-markers-'));
  const path = join(dir, 'hub.sqlite');
  try {
    const first = new Store(path, () => null);
    try {
      for (const key of keys) {
        const row = first.one<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
        expect(row?.value).toMatch(['seen_via_gone', 'gone_self_released', 'bands_without_next', 'spans_without_messages'].includes(key) ? /^1$/ : /^\d{13}$/);
        first.db.query("UPDATE meta SET value = '42' WHERE key = ?").run(key);
      }
      first.db.exec("INSERT INTO person (id, name, starred, created_at) VALUES ('example', 'Example', 1, 1); PRAGMA user_version = 7");
      first.journal.close();
    } finally {
      first.db.close();
    }
    const next = new Store(path, () => null);
    try {
      for (const key of keys) expect(next.one('SELECT value FROM meta WHERE key = ?', key)).toEqual({ value: '42' });
      expect(next.one("SELECT starred FROM person WHERE id = 'example'")).toEqual({ starred: 1 });
      expect(next.one('PRAGMA user_version')).toEqual({ user_version: 7 });
      expect(next.journal.started).toBe('continued');
    } finally {
      next.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
