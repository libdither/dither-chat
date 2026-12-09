/**
 * Atomic, owner-only (0600) persistence helpers for the Matrix adapter's sensitive state
 * (SQLite databases, WAL/SHM companions, and the adapter PID lock file).
 */

import { chmodSync, closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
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
