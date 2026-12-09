/**
 * Atomic, owner-only (0600) persistence helpers for the Matrix adapter's sensitive state
 * (SQLite databases, WAL/SHM companions, lock file, and the sync/Olm `since` token file).
 */

import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Atomic file write with restricted permissions (0600 by default): write to a sibling
 * temp file, fsync it, enforce mode, rename into place, and fsync the directory.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  const fd = openSync(tmp, 'w', mode);
  try {
    if (typeof data === 'string') writeSync(fd, data);
    else writeSync(fd, data);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const dfd = openSync(dirname(path), 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {}
}

/** Enforce owner-only permissions (0600) on a sensitive file and any SQLite WAL/SHM companions. */
export function enforcePrivatePermissions(path: string) {
  for (const p of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(p)) chmodSync(p, 0o600);
  }
}

export type SinceReadResult = { ok: true; token: string | null } | { ok: false; token: null; error: string };

/**
 * Read an atomically persisted sync/Olm `since` token file (0600).
 * Handles missing files cleanly and reports truncated/corrupt JSON with explicit diagnostics.
 */
export function readSinceToken(path: string): SinceReadResult {
  if (!existsSync(path)) return { ok: true, token: null };
  enforcePrivatePermissions(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    return { ok: false, token: null, error: `since token file ${basename(path)} could not be read: ${(e as Error).message}` };
  }
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (!raw.trim()) {
    return { ok: false, token: null, error: `since token file ${basename(path)} is empty/truncated (${bytes} bytes)` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, token: null, error: `since token file ${basename(path)} contains corrupt JSON (${bytes} bytes): ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, token: null, error: `since token file ${basename(path)} is not a JSON object (${bytes} bytes)` };
  }
  const since = (parsed as Record<string, unknown>).since;
  if (since === null) return { ok: true, token: null };
  if (typeof since !== 'string' || !since) {
    return { ok: false, token: null, error: `since token file ${basename(path)} has an invalid "since" field (${bytes} bytes)` };
  }
  return { ok: true, token: since };
}

/** Atomically persist (temp file + fsync + rename, 0600) or clear the sync/Olm `since` token file. */
export function writeSinceToken(path: string, token: string | null) {
  if (token === null) {
    rmSync(path, { force: true });
    return;
  }
  writeFileAtomic(path, JSON.stringify({ since: token }), 0o600);
}
