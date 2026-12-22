import { untracked } from '@preact/signals';
import { convsChangedSince, metaDataVersion, onBootstrapReset, placesDataVersion } from '../versions.ts';
import { routesVersion } from '../mail/chats.ts';

/**
 * The memos below are kept by what is worked out (`kind`, a literal) and then by the place it is for (`id`, '' for one of
 * a kind), two maps: a key made of the two (`'lvl:' + id`) was a new string to build and hash in each of the tens of
 * thousands of lookups of a first draw (docs/perf.md "Memo keys").
 */
export function entries<E>(all: Map<string, Map<string, E>>, kind: string): Map<string, E> {
  let m = all.get(kind);
  if (!m) all.set(kind, (m = new Map()));
  return m;
}

const placesMemos = new Map<string, Map<string, { rev: number; value: unknown; at: number; routes?: number }>>();
/**
 * The same, for what reads no identity and not the inbox's messages (versions.ts `placesDataVersion`): the rail's
 * places, their counts and order, the badge, people's directs and the inbox's rows. Identities that come with a page or
 * the inbox, and the inbox itself, do not work these out again.
 *
 * When all that changed since were some conversations' last messages and counts (a message, a read: versions.ts
 * `convsChangedSince`), `update` brings the value up to date from those alone, or says it cannot (undefined): a
 * server's count is kept when none of them is under it, where every server's was worked out again from all ~5,600
 * conversations (docs/perf.md "One conversation at a time"). With none changed (reactions' usage), the value holds.
 * It must give what `fn` would; test/model-incremental.test.ts checks that it does.
 *
 * `routes`: the value reads people's email routes too (mail/chats.ts), which a mail change moves and
 * `placesDataVersion` does not: a change to the routes works it out again whole.
 */
export function placesMemo<T>(kind: string, id: string, fn: () => T, update?: (prev: T, ids: ReadonlySet<string>) => T | undefined, routes = false): T {
  const byId = entries(placesMemos, kind);
  const m = byId.get(id);
  const v = placesDataVersion();
  const mv = routes ? untracked(routesVersion) : undefined;
  if (m && m.routes === mv && m.rev === v) return m.value as T;
  const now = Date.now();
  if (m && m.routes === mv) {
    const ids = convsChangedSince(m.rev);
    if (ids && levelsHeld(m.at, now)) {
      const value = ids.size ? untracked(() => update?.(m.value as T, ids)) : (m.value as T);
      if (value !== undefined) {
        m.rev = v;
        m.value = value;
        m.at = now;
        return value;
      }
    }
  }
  const value = untracked(fn);
  byId.set(id, { rev: v, value, at: now, routes: mv });
  return value;
}

/** Whether any of these conversations is in `set`. */
export function touches(ids: ReadonlySet<string>, set: ReadonlySet<string>): boolean {
  for (const id of ids) if (set.has(id)) return true;
  return false;
}
/** An update that keeps the value unless one of the conversations it was worked out from changed. */
export const keepUnless = (set: () => ReadonlySet<string>) => <T>(prev: T, ids: ReadonlySet<string>) => (touches(ids, set()) ? undefined : prev);
/** An update for what no conversation's last message or counts change. */
export const keep = <T>(prev: T) => prev;

const metaMemos = new Map<string, Map<string, { rev: number; value: unknown; until: number }>>();

/** Drop derived memos after a full bootstrap replaces `db` so evicted conversations/spaces do not linger. */
function resetModelCaches() {
  placesMemos.clear();
  metaMemos.clear();
  untils.length = 0;
  untilsOf = -1;
}
onBootstrapReset(resetModelCaches);
/** The soonest a native mute looked at while working something out runs out (nativeLevel): no later than that is it kept. */
let expires = Infinity;
export function expireAt(until: number) {
  expires = Math.min(expires, until);
}

/**
 * The same, for what depends only on names, settings and what is where (versions.ts `metaDataVersion`): a message
 * arriving or a conversation read does not work it out again, where it did for every conversation under every server
 * the rail shows (docs/perf.md). It holds conversations' ids, never the objects, which a message replaces.
 */
export function metaMemo<T>(kind: string, id: string, fn: () => T): T {
  const byId = entries(metaMemos, kind);
  const m = byId.get(id);
  const v = metaDataVersion();
  if (m && m.rev === v && (m.until === Infinity || Date.now() < m.until)) return m.value as T;
  const outer = expires;
  expires = Infinity;
  const value = untracked(fn);
  byId.set(id, { rev: v, value, until: expires });
  if (expires !== Infinity) {
    if (untilsOf !== v) (untilsOf = v), (untils.length = 0);
    untils.push(expires);
  }
  expires = Math.min(outer, expires);
  return value;
}

/** When a native mute looked at since names and settings last changed runs out (`metaDataVersion` `untilsOf`). */
const untils: number[] = [];
let untilsOf = -1;
/**
 * Whether every notification level read at `at` still holds at `now`: no native mute ran out between. One that did
 * changes a level with nothing changed in `db`, so what `placesMemo` keeps from then is worked out again whole.
 */
function levelsHeld(at: number, now: number): boolean {
  if (untilsOf !== metaDataVersion()) return true;
  for (const u of untils) if (u > at && u <= now) return false;
  return true;
}
