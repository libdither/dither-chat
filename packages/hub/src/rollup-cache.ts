/**
 * Persisted compressed rollup snapshots for background analytics (closeness, attention-time, same-person history/ties).
 *
 * Workers run on read-only SQLite connections, read the prior snapshot from `rollup_cache`, apply incremental deltas
 * past its watermark (`rowid > last_rowid`), and pass the updated snapshot back to the hub's main connection to save.
 */
import type { Database } from 'bun:sqlite';

interface RollupEnvelope<W, T> {
  watermark: W;
  data: T;
  updatedAt: number;
}

export interface RollupSave<W = unknown, T = unknown> {
  key: string;
  version: number;
  watermark: W;
  data: T;
}

/** Pre-serialized and zstd-compressed rollup built inside a worker thread for zero-copy transfer to the hub thread. */
export interface PackedRollup {
  key: string;
  version: number;
  watermarkJson: string;
  blob: Uint8Array<ArrayBuffer>;
}

/** Serialize and zstd-compress a rollup snapshot off the main thread so postMessage transfers only a compact buffer. */
export function packRollup<W, T>(key: string, version: number, watermark: W, data: T): PackedRollup {
  const raw = new TextEncoder().encode(JSON.stringify(data));
  const compressed = Bun.zstdCompressSync(raw);
  // Copy into a standalone ArrayBuffer if backed by a shared slab so transfer list detaches only this buffer.
  let blob: Uint8Array<ArrayBuffer>;
  if (compressed.byteOffset === 0 && compressed.byteLength === compressed.buffer.byteLength && compressed.buffer instanceof ArrayBuffer) {
    blob = new Uint8Array(compressed.buffer);
  } else {
    blob = new Uint8Array(new ArrayBuffer(compressed.byteLength));
    blob.set(compressed);
  }
  return { key, version, watermarkJson: JSON.stringify(watermark), blob };
}

/** Persist a pre-compressed rollup snapshot without blocking the main thread on JSON.stringify or zstd. */
export function writePackedRollup(db: Database, packed: PackedRollup, now = Date.now()): void {
  try {
    db.query(
      `INSERT INTO rollup_cache (key, version, watermark, data, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET version = excluded.version, watermark = excluded.watermark, data = excluded.data, updated_at = excluded.updated_at`,
    ).run(packed.key, packed.version, packed.watermarkJson, packed.blob, now);
  } catch {
    // Read-only DB or in-memory test without rollup_cache
  }
}

/** Persist multiple pre-compressed rollup snapshots in one transaction. */
export function writePackedRollups(db: Database, saves: PackedRollup[], now = Date.now()): void {
  if (!saves.length) return;
  try {
    db.transaction(() => {
      for (const s of saves) writePackedRollup(db, s, now);
    })();
  } catch {}
}

/** Current max rowids for message and reaction tables (O(log N) B-tree tail lookups). */
export function tableWatermarks(db: Database): { maxMsgRowid: number; maxRxnRowid: number } {
  const maxMsgRowid = Number((db.query('SELECT COALESCE(MAX(rowid), 0) AS n FROM message').get() as { n: number } | null)?.n ?? 0);
  const maxRxnRowid = Number((db.query('SELECT COALESCE(MAX(rowid), 0) AS n FROM reaction').get() as { n: number } | null)?.n ?? 0);
  return { maxMsgRowid, maxRxnRowid };
}

/** Max rowid of voice events in change_log (0 if none). */
export function voiceWatermark(db: Database): number {
  return Number((db.query(`SELECT COALESCE(MAX(rowid), 0) AS n FROM change_log WHERE target_kind = 'identity' AND field = 'voice'`).get() as { n: number } | null)?.n ?? 0);
}

/** Read a persisted rollup snapshot if present and matching `version`; returns null on miss or schema mismatch. */
export function readRollup<W, T>(db: Database, key: string, version: number): RollupEnvelope<W, T> | null {
  try {
    const row = db
      .query('SELECT version, watermark, data, updated_at FROM rollup_cache WHERE key = ?')
      .get(key) as { version: number; watermark: string; data: Uint8Array; updated_at: number } | null;
    if (!row || row.version !== version) return null;
    const raw = Bun.zstdDecompressSync(row.data);
    const data = JSON.parse(new TextDecoder().decode(raw)) as T;
    const watermark = JSON.parse(row.watermark) as W;
    return { watermark, data, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

/** Persist a rollup snapshot compressed with zstd. Silently no-ops on read-only or schema-less test databases. */
export function writeRollup<W, T>(db: Database, key: string, version: number, watermark: W, data: T, now = Date.now()): void {
  try {
    const json = JSON.stringify(data);
    const blob = Bun.zstdCompressSync(new TextEncoder().encode(json));
    db.query(
      `INSERT INTO rollup_cache (key, version, watermark, data, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET version = excluded.version, watermark = excluded.watermark, data = excluded.data, updated_at = excluded.updated_at`,
    ).run(key, version, JSON.stringify(watermark), blob, now);
  } catch {
    // Read-only DB or in-memory test without rollup_cache
  }
}

/** Persist multiple rollup snapshots in one transaction. */
export function writeRollups(db: Database, saves: RollupSave[], now = Date.now()): void {
  if (!saves.length) return;
  try {
    db.transaction(() => {
      for (const s of saves) writeRollup(db, s.key, s.version, s.watermark, s.data, now);
    })();
  } catch {}
}

/** Delete specific cached rollups (e.g. on demo reset). */
export function deleteRollups(db: Database, keys: string[]): void {
  if (!keys.length) return;
  try {
    db.transaction(() => {
      const q = db.query('DELETE FROM rollup_cache WHERE key = ?');
      for (const k of keys) q.run(k);
    })();
  } catch {}
}
