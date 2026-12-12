import type { Database } from 'bun:sqlite';

export interface RecordedQuery {
  sql: string;
  plan: string[];
  sorts: boolean;
}

/** Record the store's actual SQL. Call the returned function in finally, after any async handler or transaction. */
export function recordPlans(db: Database): () => RecordedQuery[] {
  const seen = new Set<string>();
  const original = { query: db.query, prepare: db.prepare, run: db.run, exec: db.exec };
  for (const key of Object.keys(original) as (keyof typeof original)[]) {
    Object.assign(db, {
      [key](sql: string, ...args: unknown[]) {
        seen.add(sql.trim());
        return Reflect.apply(original[key], db, [sql, ...args]);
      },
    });
  }
  return () => {
    Object.assign(db, original);
    return [...seen].map((sql) => {
      const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string; parent: number }[];
      // A sort of timestamp ties or an unrelated subquery isn't a sort of the whole result.
      const sorts = rows.some((r) => r.parent === 0 && r.detail === 'USE TEMP B-TREE FOR ORDER BY');
      return { sql, plan: rows.map((r) => r.detail), sorts };
    });
  };
}
