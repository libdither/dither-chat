import type { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { migrations, prepareSchema, type MigrationHost } from './registry.ts';
import type { TableRow } from '../store/rows.generated.ts';

const PRE_DEPLOY_FRESH_MS = 15 * 60_000;

function schemaSig(db: Database): string | null {
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message'`).get()) return null;
  try {
    return db.query<TableRow<'meta', 'value'>, []>(`SELECT value FROM meta WHERE key = 'schema_sig'`).get()?.value ?? '';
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

export function runStartupMigrations(host: MigrationHost, path: string, schema: string, sig: string, step: (name: string) => void): string[] {
  const db = host.db;
  const known = schemaSig(db);
  if (known !== null && known !== sig) {
    snapshotBeforeMigrating(db, path);
    step('pre-migrate copy');
  }
  const repairedConvs = db.transaction(() => {
    const state = prepareSchema(host, schema);
    for (const migration of migrations) {
      if (migration.marker && db.query('SELECT 1 FROM meta WHERE key = ?').get(migration.marker)) continue;
      migration.run(state);
      if (migration.marker) {
        const value = migration.timestamp ? String(Date.now()) : '1';
        db.query('INSERT INTO meta (key, value) VALUES (?, ?)').run(migration.marker, value);
      }
    }
    db.query(`INSERT INTO meta (key, value) VALUES ('schema_sig', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(sig);
    return state.repairedConvs;
  }).immediate();
  step('migrations');
  return repairedConvs;
}
