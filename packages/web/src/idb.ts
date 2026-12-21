/**
 * Shared IndexedDB opener for the app's local cache database (`dither-chat`).
 *
 * Kept in its own leaf module so `snapshot.ts` and `profilecache.ts` share one connection without an import cycle.
 * Version 3 adds the `profiles` store beside `snapshot` and `pages`; signing out or a 401 deletes the whole database
 * in `login.ts`.
 */
const APP_DB_NAME = 'dither-chat';
const APP_DB_VERSION = 3;
export const SNAPSHOT_STORE = 'snapshot';
export const PAGES_STORE = 'pages';
export const PROFILES_STORE = 'profiles';

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(APP_DB_NAME, APP_DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(SNAPSHOT_STORE)) d.createObjectStore(SNAPSHOT_STORE);
      if (!d.objectStoreNames.contains(PAGES_STORE)) d.createObjectStore(PAGES_STORE);
      if (!d.objectStoreNames.contains(PROFILES_STORE)) d.createObjectStore(PROFILES_STORE);
    };
    req.onsuccess = () => {
      // A newer build's tab upgrading the database waits for this one to let go.
      req.result.onversionchange = () => {
        req.result.close();
        dbp = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

export function openAppDb(): Promise<IDBDatabase> {
  return (dbp ??= open().catch((e) => ((dbp = null), Promise.reject(e))));
}

/** Close and clear the cached IDB handle (used by snapshot/profile tests). */
export async function resetAppDbForTest(): Promise<void> {
  const cur = dbp;
  dbp = null;
  if (cur) {
    try {
      (await cur).close();
    } catch {}
  }
}
