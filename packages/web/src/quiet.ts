/**
 * Quiet servers (docs/organize.md, "Quiet shelf"): never opened here, nothing unread, nothing new in half a year. The
 * rail and the Spaces list keep them on a shelf at the end of each list, closed, so a folder shows what is alive.
 * Display only: nothing moves out of your folders, and a quiet server you open comes off the shelf by itself.
 */
import { signal } from '@preact/signals';
import { arrange } from './arrange.ts';
import { placesDataVersion } from './versions.ts';
import { activityOfSpace } from './model/places.ts';
import { spaceUnread } from './model/unread.ts';
import { db, route } from './state.ts';
import { hasVisitedSpace } from './usage.ts';

const QUIET_AFTER = 180 * 86_400_000;
/** Fewer than this many quiet places in a list are shown where they are: a shelf of one hides more than it saves. */
const SHELF_MIN = 2;

export const quietShelfOn = () => arrange.value.quietShelf !== false;

/** Whether a place key ("space:…" or "conversation:…") is a frozen archive. */
function isFrozenKey(key: string): boolean {
  // The shelf follows placesDataVersion. A cache miss must not give the caller extra per-key subscriptions.
  if (key.startsWith('space:')) return !!db.spaces.peek(key.slice('space:'.length))?.frozen;
  if (key.startsWith('conversation:')) return !!db.conversations.peek(key.slice('conversation:'.length))?.frozen;
  return false;
}

/** A place key ("space:…") is quiet now. Only active servers are: frozen places have their own shelf. */
function isQuiet(key: string, now = Date.now()): boolean {
  if (!key.startsWith('space:') || isFrozenKey(key)) return false;
  const id = key.slice('space:'.length);
  const r = route.value;
  if (r.view === 'space' && r.space === id) return false;
  if (db.placePrefs.get(`space:${id}`)?.pinned) return false;
  const u = spaceUnread(id);
  if (u.unread || u.badge) return false;
  if (hasVisitedSpace(id)) return false;
  return activityOfSpace(id) < now - QUIET_AFTER;
}

/** Shelves opened this session, by list ("rail", "folder:<id>", "frozen:rail", "frozen:folder:<id>"). */
export const openShelves = signal<ReadonlySet<string>>(new Set());
export function toggleShelf(list: string) {
  const next = new Set(openShelves.value);
  next.has(list) ? next.delete(list) : next.add(list);
  openShelves.value = next;
}

type ShelveResult<T> = { shown: T[]; quiet: T[]; frozen: T[]; dim: ReadonlySet<T> };
const shelveCache = new WeakMap<object, { key: string; out: ShelveResult<unknown> }>();

/**
 * A list split into active shown items, quiet shelf items, frozen archive items (even a single one sits on the ❄ shelf
 * unless every item in the list is frozen), and `dim` (every quiet item, on the shelf or left in the list).
 */
export function shelve<T>(items: T[], keyOf: (x: T) => string): ShelveResult<T> {
  const quietOn = quietShelfOn();
  const r = route.value;
  const routeSpace = r.view === 'space' ? r.space : '';
  const bucket = Math.floor(Date.now() / 60_000);
  const cacheKey = `${placesDataVersion()}|${quietOn ? 1 : 0}|${routeSpace}|${bucket}`;
  const hit = shelveCache.get(items);
  if (hit && hit.key === cacheKey) return hit.out as ShelveResult<T>;

  const allFrozen = items.filter((x) => isFrozenKey(keyOf(x)));
  const frozenSet = new Set(allFrozen);
  const shelfFrozen = allFrozen.length > 0 && allFrozen.length < items.length ? allFrozen : [];
  const active = shelfFrozen.length ? items.filter((x) => !frozenSet.has(x)) : items;
  let out: ShelveResult<T>;
  if (!quietOn) {
    out = { shown: active, quiet: [], frozen: shelfFrozen, dim: new Set() };
  } else {
    const now = Date.now();
    const quiet = active.filter((x) => isQuiet(keyOf(x), now));
    const dim = new Set(quiet);
    // Too few to be worth a shelf, or all of them: a list that is only a shelf hides everything it holds.
    out = quiet.length < SHELF_MIN || quiet.length === active.length
      ? { shown: active, quiet: [], frozen: shelfFrozen, dim }
      : { shown: active.filter((x) => !dim.has(x)), quiet, frozen: shelfFrozen, dim };
  }
  shelveCache.set(items, { key: cacheKey, out });
  return out;
}
