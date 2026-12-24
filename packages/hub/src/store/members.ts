/**
 * Place-level role catalogs (`place_role`) and unified per-place member metadata (`place_member`, `place_member_state`)
 * across both spaces (Discord servers, Zulip orgs, Matrix spaces, WhatsApp communities) and group conversations
 * (Signal/WhatsApp/Telegram groups, Matrix rooms).
 *
 * Privacy boundary (docs/history.md):
 * - `roles` events and `members` events with `source: 'roster'` or `'about'` represent current place state already
 *   shown by native apps and are always stored.
 * - Passive big-space tracking (`source: 'seen'`) stays gated behind `recordsMembers()` (adversarial + members),
 *   continuing to mirror space rows into `membership` / `member_coverage` for existing queries and rollback safety.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { MEMBER_CAPABILITIES } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import type { TableRow } from './rows.generated.ts';
import { query, json, type AccountRow } from './shared.ts';
import type { Store } from '../store.ts';

type MembersHost = Pick<Store,
  | 'db' | 'ensureIdentity' | 'recordsMembers' | 'memberScans'
>;

const VALID_CAPS = new Set<string>(MEMBER_CAPABILITIES);
const ADMIN_CAPS = new Set<string>(['owner', 'admin', 'approveJoins']);
const MAX_ROLES = 500;
const MAX_SEEN_BATCH = 500;
const MAX_ABOUT_MEMBERS = 2000;
const MAX_OTHER_APPROVERS = 20;
export const ROSTER_STEP = 2000;

/** One member event, across commits. Input lists first, then a primary-key walk of the place. */
export interface RosterProgress {
  at: number;
  offset: number;
  work: number;
  after?: string;
  present: Set<string>;
}

type PlaceKind = 'space' | 'conversation';
interface PlaceTarget {
  kind: PlaceKind;
  id: string;
}

const cleanCaps = (caps: unknown): P.MemberCapability[] | null => {
  if (!Array.isArray(caps)) return null;
  const out = [...new Set(caps.filter((c): c is P.MemberCapability => typeof c === 'string' && VALID_CAPS.has(c)))];
  return out;
};

const cleanStrings = (xs: unknown): string[] | null => {
  if (!Array.isArray(xs)) return null;
  return [...new Set(xs.filter((x): x is string => typeof x === 'string' && !!x))];
};

const cleanLabel = (l: unknown): { text?: string; emoji?: string } | null => {
  if (!l || typeof l !== 'object') return null;
  const obj = l as { text?: unknown; emoji?: unknown };
  const text = typeof obj.text === 'string' && obj.text.trim() ? obj.text.trim().slice(0, 120) : undefined;
  const emoji = typeof obj.emoji === 'string' && obj.emoji.trim() ? obj.emoji.trim().slice(0, 32) : undefined;
  return text || emoji ? { ...(text ? { text } : {}), ...(emoji ? { emoji } : {}) } : null;
};

const finiteInt = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : null);
const nonNegInt = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null);

function resolveTarget(host: MembersHost, acc: AccountRow, target?: { kind: PlaceKind; nativeId: string }, legacySpace?: string): PlaceTarget | null {
  const kind: PlaceKind | null = target ? (target.kind === 'space' || target.kind === 'conversation' ? target.kind : null) : legacySpace ? 'space' : null;
  const nativeId = target ? target.nativeId : legacySpace;
  if (!kind || typeof nativeId !== 'string' || !nativeId) return null;
  const id = hubId(kind === 'space' ? 'spc' : 'cnv', acc.network, nativeId);
  const exists = host.db.query(`SELECT 1 FROM ${kind === 'space' ? 'space' : 'conversation'} WHERE id = ?`).get(id);
  return exists ? { kind, id } : null;
}

/** Replace a place's role catalog (`{ t: 'roles' }`). Always kept. */
export function ingestRoles(host: MembersHost, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'roles' }>): PlaceTarget | null {
  const t = resolveTarget(host, acc, ev.target);
  if (!t || !Array.isArray(ev.roles)) return null;
  const at = finiteInt(ev.ts) ?? Date.now();
  const seen = new Set<string>();
  const put = host.db.query(
    `INSERT INTO place_role (place_kind, place_id, role_id, name, color, position, icon_url, emoji, hoist, managed, capabilities, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (place_kind, place_id, role_id) DO UPDATE SET
       name = excluded.name, color = excluded.color, position = excluded.position,
       icon_url = excluded.icon_url, emoji = excluded.emoji, hoist = excluded.hoist,
       managed = excluded.managed, capabilities = excluded.capabilities, updated_at = excluded.updated_at`,
  );
  for (const r of ev.roles.slice(0, MAX_ROLES)) {
    if (!r || typeof r.id !== 'string' || !r.id || typeof r.name !== 'string') continue;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const caps = cleanCaps(r.capabilities);
    put.run(
      t.kind,
      t.id,
      r.id,
      r.name.slice(0, 200),
      typeof r.color === 'string' && r.color ? r.color.slice(0, 32) : null,
      finiteInt(r.position) ?? 0,
      typeof r.iconUrl === 'string' && r.iconUrl ? r.iconUrl : null,
      typeof r.emoji === 'string' && r.emoji ? r.emoji.slice(0, 32) : null,
      r.hoist ? 1 : 0,
      r.managed ? 1 : 0,
      caps ? JSON.stringify(caps) : null,
      at,
    );
  }
  const existing = query<TableRow<'place_role', 'role_id'>>(host.db, 'SELECT role_id FROM place_role WHERE place_kind = ? AND place_id = ?').all(t.kind, t.id);
  const del = host.db.query('DELETE FROM place_role WHERE place_kind = ? AND place_id = ? AND role_id = ?');
  for (const row of existing) if (!seen.has(row.role_id)) del.run(t.kind, t.id, row.role_id);
  return t;
}

/**
 * Ingest a `members` event.
 * - `source === 'roster'`: always kept in `place_member` + `place_member_state`.
 * - `source === 'seen' | 'walk'`: gated by `recordsMembers()` (except `'walk'`), written to both `place_member`
 *   and legacy `membership` / `member_coverage` for spaces.
 */
export function ingestMembers(host: MembersHost, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'members' }>, progress?: RosterProgress): PlaceTarget | null {
  const isRoster = ev.source === 'roster';
  if (!isRoster && !host.recordsMembers() && ev.source !== 'walk') return null;
  const t = resolveTarget(host, acc, ev.target, ev.space);
  if (!t) return null;
  const at = finiteInt(ev.ts) ?? progress?.at ?? Date.now();
  const members = Array.isArray(ev.members) ? ev.members : [];
  const count = isRoster ? members.length : Math.min(MAX_SEEN_BATCH, members.length);
  const removed = Array.isArray(ev.removed) ? ev.removed : [];
  const inputs = count + removed.length;
  const start = Math.min(progress?.offset ?? 0, inputs);
  // Direct Store callers finish in one transaction. Adapter turns share one row budget
  // across upserts, explicit removals, and reconciliation, including rows we keep.
  const end = progress ? Math.min(inputs, start + ROSTER_STEP) : inputs;

  const putPlace = host.db.query(
    `INSERT INTO place_member (
       place_kind, place_id, identity_id, nick, avatar_url, role_ids, roles, rank, capabilities,
       label, joined_at, timed_out_until, boosting_since, flags, extra, source, first_seen, last_seen, account_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (place_kind, place_id, identity_id) DO UPDATE SET
       nick            = CASE WHEN ?20 THEN excluded.nick            ELSE nick END,
       avatar_url      = CASE WHEN ?21 THEN excluded.avatar_url      ELSE avatar_url END,
       role_ids        = CASE WHEN ?22 THEN excluded.role_ids        ELSE role_ids END,
       roles           = CASE WHEN ?23 THEN excluded.roles           ELSE roles END,
       rank            = CASE WHEN ?24 THEN excluded.rank            ELSE rank END,
       capabilities    = CASE WHEN ?25 THEN excluded.capabilities    ELSE capabilities END,
       label           = CASE WHEN ?26 THEN excluded.label           ELSE label END,
       joined_at       = COALESCE(excluded.joined_at, joined_at),
       timed_out_until = CASE WHEN ?27 THEN excluded.timed_out_until ELSE timed_out_until END,
       boosting_since  = CASE WHEN ?28 THEN excluded.boosting_since  ELSE boosting_since END,
       flags           = CASE WHEN ?29 THEN excluded.flags           ELSE flags END,
       extra           = CASE WHEN ?30 THEN excluded.extra           ELSE extra END,
       source          = CASE WHEN excluded.source = 'roster' OR source != 'roster' THEN excluded.source ELSE source END,
       first_seen      = MIN(first_seen, excluded.first_seen),
       last_seen       = MAX(last_seen, excluded.last_seen),
       account_id      = excluded.account_id`,
  );

  const mirrorLegacy = !isRoster && t.kind === 'space';
  const putLegacy = mirrorLegacy
    ? host.db.query(
        `INSERT INTO membership (space_id, identity_id, joined_at, roles, nick, source, first_seen, last_seen, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (space_id, identity_id) DO UPDATE SET
           joined_at = COALESCE(excluded.joined_at, joined_at),
           roles = COALESCE(excluded.roles, roles),
           nick = CASE WHEN ?10 THEN excluded.nick ELSE nick END,
           source = excluded.source, first_seen = MIN(first_seen, excluded.first_seen), last_seen = MAX(last_seen, excluded.last_seen),
           account_id = excluded.account_id`,
      )
    : null;

  const presentIds = progress?.present ?? new Set<string>();
  const source: 'roster' | 'seen' | 'walk' = isRoster ? 'roster' : ev.source === 'walk' ? 'walk' : 'seen';
  for (let i = start; i < Math.min(count, end); i++) {
    const m = members[i];
    if (!m || typeof m.who !== 'string' || !m.who) continue;
    const iid = host.ensureIdentity(acc, m.who);
    presentIds.add(iid);

    const hasNick = m.nick !== undefined;
    const nick = typeof m.nick === 'string' && m.nick ? m.nick : null;
    const hasAvatar = m.avatarUrl !== undefined;
    const avatarUrl = typeof m.avatarUrl === 'string' && m.avatarUrl ? m.avatarUrl : null;
    const hasRoleIds = m.roleIds !== undefined;
    const roleIds = hasRoleIds ? JSON.stringify(cleanStrings(m.roleIds) ?? []) : null;
    const hasRoles = m.roles !== undefined;
    const roles = hasRoles ? JSON.stringify(Array.isArray(m.roles) ? m.roles.filter((r) => typeof r === 'string') : []) : null;
    const hasRank = m.rank !== undefined;
    const rank = finiteInt(m.rank);
    const hasCaps = m.capabilities !== undefined;
    const caps = hasCaps ? JSON.stringify(cleanCaps(m.capabilities) ?? []) : null;
    const hasLabel = m.label !== undefined;
    const labelObj = m.label === null ? null : cleanLabel(m.label);
    const label = labelObj ? JSON.stringify(labelObj) : null;
    const joinedAt = finiteInt(m.joinedAt);
    const hasTimeout = m.timedOutUntil !== undefined;
    const timedOutUntil = m.timedOutUntil === null ? null : nonNegInt(m.timedOutUntil);
    const hasBoost = m.boostingSince !== undefined;
    const boostingSince = m.boostingSince === null ? null : nonNegInt(m.boostingSince);
    const hasFlags = typeof m.flags === 'number' && Number.isFinite(m.flags);
    const flags = hasFlags ? Math.floor(m.flags!) : 0;
    const hasExtra = m.extra !== undefined;
    const extra = m.extra && typeof m.extra === 'object' ? JSON.stringify(m.extra) : null;

    putPlace.run(
      t.kind,
      t.id,
      iid,
      nick,
      avatarUrl,
      roleIds,
      roles,
      rank,
      caps,
      label,
      joinedAt,
      timedOutUntil,
      boostingSince,
      flags,
      extra,
      source,
      at,
      at,
      acc.id,
      hasNick ? 1 : 0,
      hasAvatar ? 1 : 0,
      hasRoleIds ? 1 : 0,
      hasRoles ? 1 : 0,
      hasRank ? 1 : 0,
      hasCaps ? 1 : 0,
      hasLabel ? 1 : 0,
      hasTimeout ? 1 : 0,
      hasBoost ? 1 : 0,
      hasFlags ? 1 : 0,
      hasExtra ? 1 : 0,
    );

    if (putLegacy) {
      putLegacy.run(t.id, iid, joinedAt, roles, nick, source, at, at, acc.id, hasNick ? 1 : 0);
    }
  }

  // Explicit removals do not depend on coverage. They follow all upserts.
  if (end > count && end > start) {
    const del = host.db.query('DELETE FROM place_member WHERE place_kind = ? AND place_id = ? AND identity_id = ?');
    const delLegacy = mirrorLegacy ? host.db.query('DELETE FROM membership WHERE space_id = ? AND identity_id = ?') : null;
    for (let i = Math.max(0, start - count); i < end - count; i++) {
      const nativeId = removed[i];
      if (typeof nativeId !== 'string' || !nativeId) continue;
      const iid = hubId('idn', acc.network, nativeId);
      presentIds.delete(iid);
      del.run(t.kind, t.id, iid);
      delLegacy?.run(t.id, iid);
    }
  }
  let work = end - start;
  let more = end < inputs;

  // A roster with skipped, duplicate or contradictory entries cannot establish absence. An admins-only
  // list may legitimately be shorter than the network total. Ordinary deltas leave prior coverage alone.
  const total = isRoster && !Number.isSafeInteger(ev.total) ? null : nonNegInt(ev.total);
  let complete: number | null = null;
  let adminsKnown: number | null = null;
  if (isRoster) {
    const full = ev.complete === true;
    const badTotal = ev.total !== undefined && (total === null || (full ? total !== presentIds.size : total < presentIds.size));
    const invalid = more || !Array.isArray(ev.members) || presentIds.size !== members.length || badTotal ||
      (ev.complete !== undefined && typeof ev.complete !== 'boolean') ||
      (ev.adminsComplete !== undefined && typeof ev.adminsComplete !== 'boolean') ||
      (full && ev.adminsComplete === false);
    if (invalid || ev.complete !== undefined || ev.adminsComplete !== undefined) {
      complete = !invalid && full ? 1 : 0;
      adminsKnown = !invalid && (full || ev.adminsComplete === true) ? 1 : 0;
    }
  }

  // Only a validated list may establish absence. Keep coverage unknown until the last
  // commit so join requests never see a partially reconciled set of approvers.
  // Only the same event can resume, and only if no other writer touched this place.
  const after = host.memberScans.delete(t.id) ? progress?.after : undefined;
  if (adminsKnown) {
    const limit = progress ? ROSTER_STEP - work : -1;
    const rows = query<TableRow<'place_member', 'identity_id' | 'capabilities'>>(host.db,
      `SELECT identity_id, capabilities FROM place_member
       WHERE place_kind = ? AND place_id = ? AND identity_id > ? ORDER BY identity_id LIMIT ?`,
    ).all(t.kind, t.id, after ?? '', limit);
    const del = host.db.query('DELETE FROM place_member WHERE place_kind = ? AND place_id = ? AND identity_id = ?');
    const upd = host.db.query('UPDATE place_member SET capabilities = ? WHERE place_kind = ? AND place_id = ? AND identity_id = ?');
    for (const row of rows) {
      if (presentIds.has(row.identity_id)) continue;
      if (complete) del.run(t.kind, t.id, row.identity_id);
      else if (row.capabilities) {
        // An admins-only list can clear stale admin capabilities, never membership.
        const caps = json<string[]>(row.capabilities, []);
        const next = caps.filter((c) => !ADMIN_CAPS.has(c));
        if (next.length !== caps.length) upd.run(JSON.stringify(next), t.kind, t.id, row.identity_id);
      }
    }
    work += rows.length;
    if (progress && rows.length === limit) {
      progress.after = rows.at(-1)?.identity_id;
      if (progress.after) host.memberScans.add(t.id);
      more = true;
      complete = adminsKnown = 0;
    }
  }

  const online = nonNegInt(ev.online);
  if (total !== null || online !== null || complete !== null || adminsKnown !== null) {
    host.db
      .query(
        `INSERT INTO place_member_state (place_kind, place_id, total, online, complete, admins_known, reported_at)
         VALUES (?, ?, ?, ?, COALESCE(?, 0), COALESCE(?, 0), ?)
         ON CONFLICT (place_kind, place_id) DO UPDATE SET
           total        = COALESCE(excluded.total, total),
           online       = COALESCE(excluded.online, online),
           complete     = CASE WHEN ?8 THEN excluded.complete ELSE complete END,
           admins_known = CASE WHEN ?9 THEN excluded.admins_known ELSE admins_known END,
           reported_at  = MAX(reported_at, excluded.reported_at)`,
      )
      .run(t.kind, t.id, total, online, complete, adminsKnown, at, complete !== null ? 1 : 0, adminsKnown !== null ? 1 : 0);
  }
  if (mirrorLegacy && (total !== null || online !== null)) {
    host.db
      .query(
        `INSERT INTO member_coverage (space_id, total, online, reported_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (space_id) DO UPDATE SET total = COALESCE(excluded.total, total), online = COALESCE(excluded.online, online), reported_at = MAX(reported_at, excluded.reported_at)`,
      )
      .run(t.id, total, online, at);
  }
  if (progress) {
    progress.work = work;
    // Advancing the offset signals another turn, even after the scan has passed the last input.
    if (more) progress.offset += work;
  }
  return t;
}

/**
 * Enrich `place_role` and `place_member` from an `About` answer whenever `Abouts.keep()` saves one.
 * Preserves richer capabilities/fields already written by `roles` / `roster` events.
 */
export function ingestAboutMembers(host: MembersHost, acc: AccountRow, placeKind: PlaceKind, placeId: string, about: P.About, at = Date.now()): void {
  if (Array.isArray(about.roles) && about.roles.length) {
    const putRole = host.db.query(
      `INSERT INTO place_role (place_kind, place_id, role_id, name, color, position, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (place_kind, place_id, role_id) DO UPDATE SET
         name = excluded.name, color = COALESCE(excluded.color, color),
         position = excluded.position, updated_at = MAX(updated_at, excluded.updated_at)`,
    );
    for (const r of about.roles.slice(0, MAX_ROLES)) {
      if (!r || typeof r.id !== 'string' || !r.id || typeof r.name !== 'string') continue;
      putRole.run(placeKind, placeId, r.id, r.name.slice(0, 200), r.color ?? null, finiteInt(r.rank) ?? 0, at);
    }
  }
  const members = about.members;
  if (!members || !Array.isArray(members.list)) return;
  // About writes bypass the adapter queue. They can insert behind a scan's cursor.
  if (members.list.length) host.memberScans.delete(placeId);
  const putMember = host.db.query(
    `INSERT INTO place_member (
       place_kind, place_id, identity_id, role_ids, rank, label, timed_out_until, source, first_seen, last_seen, account_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'about', ?, ?, ?)
     ON CONFLICT (place_kind, place_id, identity_id) DO UPDATE SET
       role_ids        = COALESCE(excluded.role_ids, role_ids),
       rank            = COALESCE(excluded.rank, rank),
       label           = COALESCE(excluded.label, label),
       timed_out_until = COALESCE(excluded.timed_out_until, timed_out_until),
       first_seen      = MIN(first_seen, excluded.first_seen),
       last_seen       = MAX(last_seen, excluded.last_seen),
       account_id      = excluded.account_id`,
  );
  for (const m of members.list.slice(0, MAX_ABOUT_MEMBERS)) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    const iid = host.ensureIdentity(acc, m.id);
    const roleIds = Array.isArray(m.mod?.roles) ? JSON.stringify(cleanStrings(m.mod.roles) ?? []) : null;
    const rank = finiteInt(m.rank);
    const labelObj = cleanLabel(m.label);
    const label = labelObj ? JSON.stringify(labelObj) : null;
    const timedOutUntil = nonNegInt(m.mod?.timedOutUntil);
    putMember.run(placeKind, placeId, iid, roleIds, rank, label, timedOutUntil, at, at, acc.id);
  }
  const total = nonNegInt(members.total);
  if (total !== null) {
    host.db
      .query(
        `INSERT INTO place_member_state (place_kind, place_id, total, reported_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (place_kind, place_id) DO UPDATE SET total = COALESCE(excluded.total, total), reported_at = MAX(reported_at, excluded.reported_at)`,
      )
      .run(placeKind, placeId, total, at);
  }
}

/**
 * Other people besides `selfIdentityId` who can approve join requests in `(placeKind, placeId)`, from
 * `place_member` + `place_role` when `place_member_state.admins_known = 1`. Returns `null` when unknown.
 */
export function placeOtherApprovers(
  db: Database,
  placeKind: PlaceKind,
  placeId: string,
  selfIdentityId: string | null,
): { otherApprovers: string[]; otherApproverCount?: number } | null {
  const st = query<TableRow<'place_member_state', 'admins_known'>>(db, 'SELECT admins_known FROM place_member_state WHERE place_kind = ? AND place_id = ?').get(placeKind, placeId);
  if (!st?.admins_known) return null;

  const approverRoles = new Set<string>();
  for (const r of query<TableRow<'place_role', 'role_id' | 'capabilities'>>(db, 'SELECT role_id, capabilities FROM place_role WHERE place_kind = ? AND place_id = ? AND capabilities IS NOT NULL').all(placeKind, placeId)) {
    const caps = json<string[]>(r.capabilities, []);
    if (caps.includes('approveJoins')) approverRoles.add(r.role_id);
  }

  const rows = query<TableRow<'place_member', 'identity_id' | 'capabilities' | 'role_ids'>>(db, `SELECT identity_id, capabilities, role_ids FROM place_member
       WHERE place_kind = ? AND place_id = ?
       ORDER BY COALESCE(rank, 0) DESC, identity_id ASC`).all(placeKind, placeId);

  const matched: string[] = [];
  for (const r of rows) {
    if (selfIdentityId && r.identity_id === selfIdentityId) continue;
    const caps = json<string[]>(r.capabilities, []);
    let can = caps.includes('approveJoins');
    if (!can && approverRoles.size && r.role_ids) {
      const rids = json<string[]>(r.role_ids, []);
      can = rids.some((id) => approverRoles.has(id));
    }
    if (can) matched.push(r.identity_id);
  }
  return {
    otherApprovers: matched.slice(0, MAX_OTHER_APPROVERS),
    ...(matched.length > MAX_OTHER_APPROVERS ? { otherApproverCount: matched.length } : {}),
  };
}

/** True when any open `join` request targets `(placeKind, placeId)` — used to push a fresh `requests` event on roster/role updates. */
export function hasOpenJoinRequests(db: Database, placeKind: PlaceKind, placeId: string): boolean {
  return !!db.query(`SELECT 1 FROM add_request WHERE kind = 'join' AND target_kind = ? AND target_id = ? AND resolved_at IS NULL LIMIT 1`).get(placeKind, placeId);
}

/** Remove all role and member metadata for a place (when orphaned or forgotten). */
export function deletePlaceMembers(db: Database, placeKind: PlaceKind, placeId: string): void {
  db.query('DELETE FROM place_role WHERE place_kind = ? AND place_id = ?').run(placeKind, placeId);
  db.query('DELETE FROM place_member WHERE place_kind = ? AND place_id = ?').run(placeKind, placeId);
  db.query('DELETE FROM place_member_state WHERE place_kind = ? AND place_id = ?').run(placeKind, placeId);
}

/** Reconcile `place_member.account_id` after deleting an account (orphaned spaces/conversations already removed). */
export function reconcilePlaceMembers(db: Database, deletedAccountId: string): void {
  db.query(
    `DELETE FROM place_member
      WHERE account_id = ?
        AND ((place_kind = 'space' AND NOT EXISTS (SELECT 1 FROM space s WHERE s.id = place_member.place_id))
          OR (place_kind = 'conversation' AND NOT EXISTS (SELECT 1 FROM conversation c WHERE c.id = place_member.place_id)))`,
  ).run(deletedAccountId);
  db.query(
    `UPDATE place_member
        SET account_id = (
          SELECT v.account_id FROM vantage v
           WHERE v.target_kind = place_member.place_kind AND v.target_id = place_member.place_id
           ORDER BY v.account_id LIMIT 1
        )
      WHERE account_id = ?`,
  ).run(deletedAccountId);
}
