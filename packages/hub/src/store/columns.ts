import type { Database } from 'bun:sqlite';

/** Offline readers also run on snapshots taken before the current migrations. */
export function hasColumn(db: Database, table: string, column: string): boolean {
  return !!db.query('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column);
}
