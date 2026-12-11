import { Database } from 'bun:sqlite';

interface ColInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

const schemaCache = new Map<string, Map<string, ColInfo[]>>();

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function regularTableNames(db: Database): string[] {
  const virtuals = (
    db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'`).all() as { name: string }[]
  ).map((r) => r.name);
  const all = (
    db
      .query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'`)
      .all() as { name: string }[]
  ).map((r) => r.name);
  if (!virtuals.length) return all;
  return all.filter((name) => !virtuals.some((v) => name === v || name.startsWith(`${v}_`)));
}

function desiredColumns(parts: readonly string[]): Map<string, ColInfo[]> {
  const key = parts.join('\n-- ---\n');
  const hit = schemaCache.get(key);
  if (hit) return hit;

  const ref = new Database(':memory:');
  const map = new Map<string, ColInfo[]>();
  try {
    for (const s of parts) ref.exec(s);
    for (const table of regularTableNames(ref)) {
      map.set(table, ref.query(`PRAGMA table_info(${quoteIdent(table)})`).all() as ColInfo[]);
    }
  } finally {
    ref.close();
  }
  if (schemaCache.size >= 32) schemaCache.clear();
  schemaCache.set(key, map);
  return map;
}

/**
 * Adds any column declared in `sql` that is missing from an existing regular table in `db`, before `sql` itself runs
 * (its indexes and triggers may reference newly added columns).
 *
 * Parses the desired schema via an ephemeral in-memory SQLite database so SQLite itself handles quoting, defaults and
 * comments, and caches the parsed column table per schema text. Tables that do not yet exist in `db` are left for
 * `db.exec(sql)` to create fresh.
 *
 * Returns the set of `"table.column"` keys added so callers can run one-time backfills for newly added columns.
 */
export function syncSchemaColumns(db: Database, sql: string | readonly string[]): Set<string> {
  const added = new Set<string>();
  const existingTables = new Set(regularTableNames(db));
  if (!existingTables.size) return added;

  const parts = typeof sql === 'string' ? [sql] : sql;
  const desired = desiredColumns(parts);

  for (const [table, want] of desired) {
    if (!existingTables.has(table)) continue;
    const qt = quoteIdent(table);
    const have = new Set((db.query(`PRAGMA table_info(${qt})`).all() as ColInfo[]).map((c) => c.name));
    for (const col of want) {
      if (have.has(col.name)) continue;
      const type = col.type ? ` ${col.type}` : '';
      const notNull = col.notnull ? ' NOT NULL' : '';
      const dflt = col.dflt_value !== null ? ` DEFAULT ${col.dflt_value}` : '';
      db.exec(`ALTER TABLE ${qt} ADD COLUMN ${quoteIdent(col.name)}${type}${notNull}${dflt}`);
      added.add(`${table}.${col.name}`);
    }
  }
  return added;
}
