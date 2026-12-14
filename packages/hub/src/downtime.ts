/**
 * Observation gaps (downtime tracking): persisted intervals where the hub itself was down (`scope = 'hub'`,
 * `cause = 'crash' | 'stop'`) or an individual account was offline for at least `GAP_MIN_MS` (`scope = 'account'`,
 * `cause = 'offline'`), plus pure interval math shared by presence charts and observational/uncertainty models.
 *
 * Leaf module: depends only on `bun:sqlite` and `@dither-chat/protocol` so any hub subsystem can read observation
 * gaps without introducing import cycles.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { randomId } from '@dither-chat/protocol/ids';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** Minimum offline/downtime duration recorded as an observation gap (matches CatchUp's OFFLINE_MIN_MS). */
const GAP_MIN_MS = 2 * MIN;
/** How long recorded observation gaps are retained (2 years, matching long-horizon models like theiranswer.ts). */
export const GAP_KEEP_MS = 730 * DAY;

/** A half-open time interval [from, to) in epoch milliseconds. */
export interface Interval {
  from: number;
  to: number;
}

// ------------------------------------------------------------------ pure interval math

/** Sort and coalesce overlapping or adjacent intervals; drops empty/non-finite entries. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const valid = intervals.filter((x) => Number.isFinite(x.from) && Number.isFinite(x.to) && x.to > x.from);
  if (valid.length <= 1) return valid.map((x) => ({ from: x.from, to: x.to }));
  const sorted = [...valid].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Interval[] = [{ from: sorted[0].from, to: sorted[0].to }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur.from <= last.to) last.to = Math.max(last.to, cur.to);
    else out.push({ from: cur.from, to: cur.to });
  }
  return out;
}

/** Clip intervals to [from, to] and coalesce overlaps. */
export function clipIntervals(intervals: readonly Interval[], from: number, to: number): Interval[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || !intervals.length) return [];
  const clipped: Interval[] = [];
  for (const x of intervals) {
    const a = Math.max(from, x.from);
    const b = Math.min(to, x.to);
    if (b > a) clipped.push({ from: a, to: b });
  }
  return mergeIntervals(clipped);
}

/** Intersect two merged/sorted interval lists. */
function intersectTwo(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i].from, b[j].from);
    const hi = Math.min(a[i].to, b[j].to);
    if (hi > lo) out.push({ from: lo, to: hi });
    if (a[i].to <= b[j].to) i++;
    else j++;
  }
  return out;
}

/** Intervals covered by EVERY list in `lists` (empty when `lists` is empty or any list is empty). */
export function intersectIntervals(lists: readonly (readonly Interval[])[]): Interval[] {
  if (!lists.length) return [];
  let acc = mergeIntervals(lists[0]);
  for (let i = 1; i < lists.length && acc.length; i++) {
    acc = intersectTwo(acc, mergeIntervals(lists[i]));
  }
  return acc;
}

/** Total milliseconds covered by `intervals` inside [from, to]. Safely handles unsorted/overlapping inputs. */
export function overlapMs(intervals: readonly Interval[], from: number, to: number): number {
  if (!intervals.length || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  const merged = clipIntervals(intervals, from, to);
  let sum = 0;
  for (const x of merged) sum += x.to - x.from;
  return sum;
}

/** Fraction of [from, to] that was NOT covered by `intervals` (1 when fully observed, 0 when completely obscured). */
export function observedFraction(intervals: readonly Interval[], from: number, to: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 1;
  if (!intervals.length) return 1;
  const gap = overlapMs(intervals, from, to);
  return Math.max(0, Math.min(1, 1 - gap / (to - from)));
}

/** Remove `gaps` from `span`, returning the remaining covered sub-intervals in order. */
export function subtractIntervals(span: Interval, gaps: readonly Interval[]): Interval[] {
  if (!Number.isFinite(span.from) || !Number.isFinite(span.to) || span.to <= span.from) return [];
  const cut = clipIntervals(gaps, span.from, span.to);
  if (!cut.length) return [{ from: span.from, to: span.to }];
  const out: Interval[] = [];
  let cur = span.from;
  for (const g of cut) {
    if (g.from > cur) out.push({ from: cur, to: g.from });
    cur = Math.max(cur, g.to);
  }
  if (cur < span.to) out.push({ from: cur, to: span.to });
  return out;
}

/** Whether timestamp `t` falls inside any interval [g.from, g.to). Expects merged/sorted or arbitrary intervals. */
export function inAnyInterval(intervals: readonly Interval[], t: number): boolean {
  for (const g of intervals) {
    if (t >= g.from && t < g.to) return true;
  }
  return false;
}

// ------------------------------------------------------------------ SQLite persistence & reads

/** True when `observation_gap` exists in this SQLite database (guards minimal/standalone unit test DBs). */
export function hasGapTable(db: Database): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observation_gap'`).get();
}

/** Persist one observation gap row. Returns the generated id, or null if invalid or table absent. */
export function recordGap(
  db: Database,
  gap: {
    scope: P.ObservationGapScope;
    accountId?: string | null;
    cause: P.ObservationGapCause;
    from: number;
    to: number;
    note?: string | null;
    now?: number;
  },
): string | null {
  if (!Number.isFinite(gap.from) || !Number.isFinite(gap.to) || gap.to <= gap.from) return null;
  if (!hasGapTable(db)) return null;
  const accountId = gap.scope === 'hub' ? null : (gap.accountId ?? null);
  if (gap.scope === 'account' && !accountId) return null;
  const id = randomId('gap');
  const createdAt = gap.now ?? gap.to;
  db.query(
    `INSERT INTO observation_gap (id, scope, account_id, cause, from_ts, to_ts, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, gap.scope, accountId, gap.cause, Math.round(gap.from), Math.round(gap.to), gap.note ?? null, Math.round(createdAt));
  return id;
}

/** Open ongoing per-account offline stretches persisted in `meta['catchup:offline']` that have reached `minMs`. */
export function ongoingAccountGaps(
  db: Database,
  now: number,
  accountIds?: ReadonlySet<string>,
  minMs = GAP_MIN_MS,
): { accountId: string; from: number; to: number }[] {
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).get()) return [];
  const row = db.query(`SELECT value FROM meta WHERE key = 'catchup:offline'`).get() as { value: string } | null;
  if (!row) return [];
  let raw: Record<string, number> | null = null;
  try {
    raw = JSON.parse(row.value) as Record<string, number>;
  } catch {
    return [];
  }
  if (!raw || typeof raw !== 'object') return [];
  const out: { accountId: string; from: number; to: number }[] = [];
  for (const [accountId, since] of Object.entries(raw)) {
    if (accountIds && !accountIds.has(accountId)) continue;
    if (typeof since !== 'number' || !Number.isFinite(since)) continue;
    if (now - since < minMs) continue;
    out.push({ accountId, from: since, to: now });
  }
  return out;
}

/** Hub-wide observation gaps overlapping [from, to], clipped and merged. Uses `observation_gap_scope_to`. */
export function readHubGaps(db: Database, from: number, to: number): Interval[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || !hasGapTable(db)) return [];
  const rows = db
    .query(`SELECT from_ts, to_ts FROM observation_gap WHERE scope = 'hub' AND to_ts >= ? AND from_ts <= ? ORDER BY to_ts`)
    .all(from, to) as { from_ts: number; to_ts: number }[];
  return clipIntervals(
    rows.map((r) => ({ from: r.from_ts, to: r.to_ts })),
    from,
    to,
  );
}

/**
 * Hub gaps and per-account gaps overlapping [from, to], keyed by account id.
 * Each per-account lookup uses covering index `observation_gap_account_to`.
 */
export function readGapsByAccount(
  db: Database,
  accountIds: readonly string[],
  from: number,
  to: number,
  opts: { includeOngoingAt?: number } = {},
): { hub: Interval[]; byAccount: Map<string, Interval[]> } {
  const hub = readHubGaps(db, from, to);
  const byAccount = new Map<string, Interval[]>();
  const unique = [...new Set(accountIds.filter(Boolean))];
  if (!unique.length || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { hub, byAccount };
  const hasTable = hasGapTable(db);
  const q = hasTable
    ? db.query(`SELECT from_ts, to_ts FROM observation_gap WHERE account_id IS NOT NULL AND account_id = ? AND to_ts >= ? AND from_ts <= ? ORDER BY to_ts`)
    : null;
  const ongoing = opts.includeOngoingAt !== undefined ? ongoingAccountGaps(db, opts.includeOngoingAt, new Set(unique)) : [];
  const ongoingBy = new Map<string, Interval[]>();
  for (const g of ongoing) {
    const list = ongoingBy.get(g.accountId) ?? [];
    list.push({ from: g.from, to: g.to });
    ongoingBy.set(g.accountId, list);
  }
  for (const id of unique) {
    const raw: Interval[] = [];
    if (q) {
      for (const r of q.all(id, from, to) as { from_ts: number; to_ts: number }[]) {
        raw.push({ from: r.from_ts, to: r.to_ts });
      }
    }
    const extra = ongoingBy.get(id);
    if (extra) raw.push(...extra);
    if (raw.length) byAccount.set(id, clipIntervals(raw, from, to));
  }
  return { hub, byAccount };
}

/**
 * Effective unmonitored intervals for an entity observed by `accountIds` over [from, to]:
 * always unmonitored during hub gaps, and unmonitored at the account level whenever ALL observing accounts
 * were offline simultaneously (for a single account, that account's offline intervals).
 */
export function readEffectiveGaps(
  db: Database,
  accountIds: readonly string[],
  from: number,
  to: number,
  opts: { includeOngoingAt?: number } = {},
): Interval[] {
  const { hub, byAccount } = readGapsByAccount(db, accountIds, from, to, opts);
  const unique = [...new Set(accountIds.filter(Boolean))];
  if (!unique.length) return hub;
  const allAccountsDown = intersectIntervals(unique.map((id) => byAccount.get(id) ?? []));
  return allAccountsDown.length ? mergeIntervals([...hub, ...allAccountsDown]) : hub;
}

/** Whether any hub gap (or account gap for `accountId`) ended strictly after `afterTs` and before or at `upToTs`. */
export function hasGapBetween(db: Database, accountId: string | null, afterTs: number, upToTs: number): boolean {
  if (upToTs <= afterTs || !hasGapTable(db)) return false;
  const hubHit = db
    .query(`SELECT 1 FROM observation_gap WHERE scope = 'hub' AND to_ts > ? AND to_ts <= ? AND from_ts >= ? LIMIT 1`)
    .get(afterTs, upToTs, afterTs);
  if (hubHit) return true;
  if (!accountId) return false;
  return !!db
    .query(`SELECT 1 FROM observation_gap WHERE account_id IS NOT NULL AND account_id = ? AND to_ts > ? AND to_ts <= ? AND from_ts >= ? LIMIT 1`)
    .get(accountId, afterTs, upToTs, afterTs);
}

/**
 * List recorded (and optionally ongoing) observation gaps newest first, for `/api/catch-up` and `/api/catch-up/gaps`.
 * Uses `observation_gap_to` (or `observation_gap_scope_to` / `observation_gap_account_to` when filtered).
 */
export function listGaps(
  db: Database,
  opts: {
    limit?: number;
    from?: number;
    to?: number;
    scope?: P.ObservationGapScope;
    accountId?: string;
    now?: number;
    includeOngoing?: boolean;
  } = {},
): P.ObservationGapView[] {
  const limit = Math.max(1, Math.min(500, Math.round(opts.limit ?? 50)));
  const from = opts.from ?? 0;
  const to = opts.to ?? Number.MAX_SAFE_INTEGER;
  const out: P.ObservationGapView[] = [];

  if (hasGapTable(db)) {
    let rows: Row[];
    if (opts.accountId) {
      rows = db
        .query(
          `SELECT g.id, g.scope, g.account_id, g.cause, g.from_ts, g.to_ts, g.note, a.label AS account_name, a.network
           FROM observation_gap g
           LEFT JOIN account a ON a.id = g.account_id
           WHERE g.account_id IS NOT NULL AND g.account_id = ? AND g.to_ts >= ? AND g.from_ts <= ?
           ORDER BY g.to_ts DESC, g.from_ts DESC
           LIMIT ?`,
        )
        .all(opts.accountId, from, to, limit) as Row[];
    } else if (opts.scope) {
      rows = db
        .query(
          `SELECT g.id, g.scope, g.account_id, g.cause, g.from_ts, g.to_ts, g.note, a.label AS account_name, a.network
           FROM observation_gap g
           LEFT JOIN account a ON a.id = g.account_id
           WHERE g.scope = ? AND g.to_ts >= ? AND g.from_ts <= ?
           ORDER BY g.to_ts DESC, g.from_ts DESC
           LIMIT ?`,
        )
        .all(opts.scope, from, to, limit) as Row[];
    } else {
      rows = db
        .query(
          `SELECT g.id, g.scope, g.account_id, g.cause, g.from_ts, g.to_ts, g.note, a.label AS account_name, a.network
           FROM observation_gap g
           LEFT JOIN account a ON a.id = g.account_id
           WHERE g.to_ts >= ? AND g.from_ts <= ?
           ORDER BY g.to_ts DESC, g.from_ts DESC
           LIMIT ?`,
        )
        .all(from, to, limit) as Row[];
    }
    for (const r of rows) {
      out.push({
        id: r.id as string,
        scope: r.scope as P.ObservationGapScope,
        accountId: (r.account_id as string | null) ?? null,
        accountName: r.scope === 'account' ? ((r.account_name as string | null) ?? '(removed)') : null,
        network: (r.network as P.Network | null) ?? null,
        cause: r.cause as P.ObservationGapCause,
        from: r.from_ts as number,
        to: r.to_ts as number,
        note: (r.note as string | null) ?? null,
      });
    }
  }

  if (opts.includeOngoing !== false && opts.scope !== 'hub') {
    const now = opts.now ?? Date.now();
    const filter = opts.accountId ? new Set([opts.accountId]) : undefined;
    const live = ongoingAccountGaps(db, now, filter);
    if (live.length) {
      const accQ = db.query(`SELECT label, network FROM account WHERE id = ?`);
      for (const g of live) {
        if (g.to < from || g.from > to) continue;
        const acc = accQ.get(g.accountId) as { label: string; network: P.Network } | null;
        if (!acc) continue;
        out.push({
          id: `ongoing:${g.accountId}:${Math.round(g.from)}`,
          scope: 'account',
          accountId: g.accountId,
          accountName: acc.label,
          network: acc.network,
          cause: 'offline',
          from: Math.round(g.from),
          to: Math.round(g.to),
          note: 'Account is currently offline',
          ongoing: true,
        });
      }
      out.sort((a, b) => b.to - a.to || b.from - a.from);
    }
  }

  return out.slice(0, limit);
}

/** Delete observation gaps older than `cutoff` (by `to_ts`). Uses `observation_gap_to`. */
export function pruneGaps(db: Database, cutoff: number): number {
  if (!hasGapTable(db)) return 0;
  return db.query(`DELETE FROM observation_gap WHERE to_ts < ?`).run(cutoff).changes;
}
