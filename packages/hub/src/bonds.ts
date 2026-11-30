/**
 * People-graph closeness helpers shared across triage (loudness.ts) and inbox ranking (rank.ts / rankhistory.ts).
 *
 * Closeness (closeness.ts) stores monthly weights per identity as flat `[month, weight × 10]` pairs
 * (`month = year × 12 + month`, UTC). `bondAt` folds strictly past months so replays and live decisions never peek
 * into the current month.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';

const MONTH_DECAY = 3;

/**
 * How close you were to someone at `t`: their monthly closeness pairs summed over the months strictly before `t`'s,
 * each halved every MONTH_DECAY months back. The month `t` is in is left out: it was not over yet.
 */
export function bondAt(months: readonly number[] | undefined, t: number): number {
  if (!months?.length) return 0;
  const d = new Date(t);
  const now = d.getUTCFullYear() * 12 + d.getUTCMonth();
  let sum = 0;
  for (let i = 0; i + 1 < months.length; i += 2) {
    const m = months[i];
    if (m >= now) continue;
    sum += (months[i + 1] / 10) * 2 ** (-(now - 1 - m) / MONTH_DECAY);
  }
  return sum;
}

/** Log-compressed closeness, 0 (stranger / unknown) to 1 (close friend, ~150+ decayed monthly weight). */
export function bondScale(bond: number): number {
  return Math.min(1, Math.log1p(Math.max(0, bond)) / 5);
}

/**
 * Group-level closeness from its non-self participants' keys (`person_id ?? identity_id`): blends the closest member
 * (60%) with the mean of the top three closest members (40%), so a 20-person group containing 3 close friends still
 * registers warm without being diluted by lurkers.
 */
export function groupBondAt(keys: readonly string[], bonds: ReadonlyMap<string, number[]> | null | undefined, t: number): number {
  if (!keys.length || !bonds?.size) return 0;
  const top: number[] = [];
  for (const k of keys) {
    const s = bondScale(bondAt(bonds.get(k), t));
    if (s <= 0) continue;
    top.push(s);
  }
  if (!top.length) return 0;
  top.sort((a, b) => b - a);
  const k = Math.min(3, top.length);
  let mean = 0;
  for (let i = 0; i < k; i++) mean += top[i];
  mean /= k;
  return Math.round((0.6 * top[0] + 0.4 * mean) * 1000) / 1000;
}

/** Closeness (0..1) for a chat DM or group given its non-self participant keys (`person_id ?? identity_id`). */
export function chatBondAt(shape: P.Shape, peers: readonly string[] | undefined, bonds: ReadonlyMap<string, number[]> | null | undefined, t: number): number {
  if (!bonds?.size || !peers?.length) return 0;
  if (shape === 'direct') return bondScale(bondAt(bonds.get(peers[0]), t));
  if (shape === 'group') return groupBondAt(peers, bonds, t);
  return 0;
}

/**
 * Fold identity-keyed closeness (`closeness.ts` `byIdentity`) into a lookup map keyed by both `person_id` (merging
 * all identities of that person) and raw `identity_id` (so unmerged identities still resolve).
 */
export function mergeBonds(db: Database, byIdentity: Record<string, number[]> | null | undefined): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (!byIdentity) return out;
  const ids = Object.keys(byIdentity);
  if (!ids.length) return out;
  for (const id of ids) out.set(id, byIdentity[id]);
  const q = db.query(`SELECT id, person_id FROM identity WHERE person_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))`);
  for (let i = 0; i < ids.length; i += 5000) {
    for (const r of q.all(JSON.stringify(ids.slice(i, i + 5000))) as { id: string; person_id: string }[]) {
      const months = out.get(r.person_id);
      if (months) months.push(...byIdentity[r.id]);
      else out.set(r.person_id, [...byIdentity[r.id]]);
    }
  }
  return out;
}
