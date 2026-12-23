/**
 * Spaces, conversations, vantages, archives/invites/leave, folders, place prefs, categories, and rules
 * domain module extracted from `Store`.
 */
import type * as P from '@dither-chat/protocol';
import { effectiveAttachmentLimit as resolveAttachmentLimit, isPictureLayout, MENTION_SCOPES, normalizeUploadLimits } from '@dither-chat/protocol';
import { hubId, randomId } from '@dither-chat/protocol/ids';
import { pendingLinks } from '../add.ts';
import { threadParts, type ThreadParts } from '../threads.ts';
import { applyRead } from './reads.ts';
import { deletePlaceMembers } from './members.ts';
import type { TableRow } from './rows.generated.ts';
import { query, writeTx, edgeView, json, likeEscape, previewOfRow, shownName, type AccountRow, type Row } from './shared.ts';
import type { Store } from '../store.ts';

type ConversationsHost = Pick<Store,
  | 'account' | 'db' | 'dirty' | 'ensureIdentity' | 'ensurePerson' | 'forgetMembers'
  | 'selfIdentities' | 'isSelf' | 'leavePolicies' | 'logChange' | 'logChanges' | 'media' | 'one'
  | 'patchPlacePrefs' | 'personPicture' | 'retention'
>;

const INVITE_RANK: Record<P.PlaceInviteSource, number> = {
  joined: 1,
  existing: 2,
  created: 3,
  manual: 4,
  vanity: 5,
};

export function ensureVantage(host: ConversationsHost, accountId: string, kind: 'space' | 'conversation', id: string, nativeMute?: P.NativeMute): boolean {
  const nextMute = nativeMute ? JSON.stringify(nativeMute) : null;
  const prev = query<TableRow<'vantage', 'native_mute'>>(host.db, 'SELECT native_mute FROM vantage WHERE account_id = ? AND target_kind = ? AND target_id = ?').get(accountId, kind, id);
  let changed = false;
  if (!prev) {
    host.db
      .query(`INSERT INTO vantage (account_id, target_kind, target_id, native_mute) VALUES (?, ?, ?, ?)`)
      .run(accountId, kind, id, nextMute);
    changed = true;
  } else if (nextMute !== null && prev.native_mute !== nextMute) {
    host.db
      .query(`UPDATE vantage SET native_mute = ? WHERE account_id = ? AND target_kind = ? AND target_id = ?`)
      .run(nextMute, accountId, kind, id);
    changed = true;
  }
  if (host.db.query('DELETE FROM place_archive WHERE kind = ? AND id = ?').run(kind, id).changes) {
    (kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(id);
    changed = true;
  }
  return changed;
}

function parentsOf(host: ConversationsHost, kind: 'space' | 'conversation', id: string): string[] {
  return query<TableRow<'space_edge', 'parent_id'>>(host.db, 'SELECT parent_id FROM space_edge WHERE child_kind = ? AND child_id = ?').all(kind, id).map((r) => r.parent_id);
}

export function ingestSpace(host: ConversationsHost, acc: AccountRow, f: P.SpaceFact): void {
  const id = hubId('spc', acc.network, f.nativeId);
  const was = query<TableRow<'space', 'kind' | 'name' | 'topic' | 'icon_url' | 'upload_limits'>>(host.db, 'SELECT kind, name, topic, icon_url, upload_limits FROM space WHERE id = ?').get(id);
  const name: string = typeof f.name === 'string' ? f.name : (was?.name ?? '');
  if (was) {
    host.logChanges('space', id, acc.id, [
      ['name', was.name, name],
      ['topic', was.topic, f.topic],
      ['avatar', was.icon_url, f.iconUrl],
    ]);
  }
  const uploadLimits =
    f.uploadLimits === undefined ? (was?.upload_limits ?? null) : f.uploadLimits === null ? null : ((n) => (n ? JSON.stringify(n) : null))(normalizeUploadLimits(f.uploadLimits));
  const nextTopic = f.topic ?? was?.topic ?? null;
  const nextIcon = f.iconUrl ?? was?.icon_url ?? null;
  const rowChanged =
    !was ||
    was.kind !== f.kind ||
    was.name !== name ||
    was.topic !== nextTopic ||
    was.icon_url !== nextIcon ||
    was.upload_limits !== uploadLimits;
  if (rowChanged) {
    host.db
      .query(
        `INSERT INTO space (id, network, native_id, kind, name, topic, icon_url, upload_limits, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (network, native_id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
           topic = COALESCE(excluded.topic, topic), icon_url = COALESCE(excluded.icon_url, icon_url),
           upload_limits = excluded.upload_limits, updated_at = excluded.updated_at`,
      )
      .run(id, acc.network, f.nativeId, f.kind, name, f.topic ?? null, f.iconUrl ?? null, uploadLimits, Date.now());
  }
  const vantageChanged = ensureVantage(host, acc.id, 'space', id, f.mute);
  let edgesChanged = false;
  let parentsBefore: string[] = [];
  let parentsAfter: string[] = [];
  if (f.parents) {
    const prevEdges = query<TableRow<'space_edge', 'parent_id' | 'position'>>(host.db, `SELECT parent_id, position FROM space_edge WHERE child_kind = 'space' AND child_id = ? ORDER BY parent_id`).all(id);
    const nextMap = new Map<string, string | null>();
    for (const p of f.parents) nextMap.set(hubId('spc', acc.network, p.nativeId), p.position ?? null);
    const sameEdges =
      prevEdges.length === nextMap.size && prevEdges.every((e) => nextMap.has(e.parent_id) && nextMap.get(e.parent_id) === e.position);
    if (!sameEdges) {
      edgesChanged = true;
      parentsBefore = prevEdges.map((e) => e.parent_id);
      parentsAfter = [...nextMap.keys()];
      host.db.query(`DELETE FROM space_edge WHERE child_kind = 'space' AND child_id = ?`).run(id);
      const ins = host.db.query(`INSERT OR REPLACE INTO space_edge (parent_id, child_kind, child_id, position) VALUES (?, 'space', ?, ?)`);
      for (const [pid, pos] of nextMap) ins.run(pid, id, pos);
    }
  }
  if (!rowChanged && !vantageChanged && !edgesChanged) return;
  host.dirty.spaces.add(id);
  const allParents = edgesChanged ? new Set([...parentsBefore, ...parentsAfter]) : new Set(parentsOf(host, 'space', id));
  for (const pid of allParents) host.dirty.spaces.add(pid);
}

export function ensureConversation(host: ConversationsHost, acc: AccountRow, nativeId: string): string {
  const id = hubId('cnv', acc.network, nativeId);
  host.db.query(`INSERT OR IGNORE INTO conversation (id, network, native_id, shape, updated_at) VALUES (?, ?, ?, 'group', ?)`).run(id, acc.network, nativeId, Date.now());
  ensureVantage(host, acc.id, 'conversation', id);
  return id;
}

function selfNative(host: ConversationsHost, acc: AccountRow): string | null {
  if (!acc.self_identity) return null;
  return query<TableRow<'identity', 'native_id'>>(host.db, 'SELECT native_id FROM identity WHERE id = ?').get(acc.self_identity)?.native_id ?? null;
}

export function ingestConversation(host: ConversationsHost, acc: AccountRow, f: P.ConversationFact): void {
  const id = hubId('cnv', acc.network, f.nativeId);
  const parent = f.parentConversation ? hubId('cnv', acc.network, f.parentConversation) : null;
  const was = query<TableRow<'conversation', 'shape' | 'variant' | 'parent_id' | 'name' | 'topic' | 'avatar_url' | 'encrypted' | 'archived' | 'last_message_at'>>(host.db, 'SELECT shape, variant, parent_id, name, topic, avatar_url, encrypted, archived, last_message_at FROM conversation WHERE id = ?').get(id);
  if (was && (was.name || was.shape === 'direct')) {
    host.logChanges('conversation', id, acc.id, [
      ['name', was.name, f.name],
      ['topic', was.topic, f.topic],
      ['avatar', was.avatar_url, f.avatarUrl],
    ]);
  }
  const variant = f.variant ?? 'text';
  const nextParent = f.shape === 'thread' ? (parent ?? was?.parent_id ?? null) : parent;
  const nextName = f.name ?? was?.name ?? null;
  const nextTopic = f.topic ?? was?.topic ?? null;
  const nextAvatar = f.avatarUrl ?? was?.avatar_url ?? null;
  const nextEncrypted = f.encrypted ? 1 : 0;
  const nextArchived = f.archived === undefined ? (was?.archived ?? 0) : f.archived ? 1 : 0;
  const mayUpdateLast =
    f.lastMessageAt != null && (was?.last_message_at == null || f.lastMessageAt > was.last_message_at);
  let rowChanged =
    !was ||
    was.shape !== f.shape ||
    was.variant !== variant ||
    was.parent_id !== nextParent ||
    was.name !== nextName ||
    was.topic !== nextTopic ||
    was.avatar_url !== nextAvatar ||
    was.encrypted !== nextEncrypted ||
    was.archived !== nextArchived ||
    mayUpdateLast;
  if (rowChanged) {
    host.db
      .query(
        `INSERT INTO conversation (id, network, native_id, shape, variant, parent_id, name, topic, avatar_url, encrypted, archived, last_message_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
         ON CONFLICT (network, native_id) DO UPDATE SET
           shape = excluded.shape, variant = excluded.variant,
           parent_id = CASE WHEN excluded.shape = 'thread' THEN COALESCE(excluded.parent_id, parent_id) ELSE excluded.parent_id END,
           name = COALESCE(excluded.name, name), topic = COALESCE(excluded.topic, topic),
           avatar_url = COALESCE(excluded.avatar_url, avatar_url), encrypted = excluded.encrypted,
           archived = CASE WHEN ? IS NULL THEN archived ELSE excluded.archived END,
           last_message_at = CASE
             WHEN excluded.last_message_at IS NULL THEN last_message_at
             WHEN EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = conversation.id AND m.ts >= excluded.last_message_at) THEN last_message_at
             ELSE MAX(COALESCE(last_message_at, 0), excluded.last_message_at)
           END,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        acc.network,
        f.nativeId,
        f.shape,
        variant,
        parent,
        f.name ?? null,
        f.topic ?? null,
        f.avatarUrl ?? null,
        nextEncrypted,
        f.archived === undefined ? null : f.archived ? 1 : 0,
        f.lastMessageAt ?? null,
        Date.now(),
        f.archived === undefined ? null : 1,
      );
    // If only last_message_at triggered the write, verify whether the EXISTS guard actually let it move.
    if (was && mayUpdateLast && was.shape === f.shape && was.variant === variant && was.parent_id === nextParent && was.name === nextName && was.topic === nextTopic && was.avatar_url === nextAvatar && was.encrypted === nextEncrypted && was.archived === nextArchived) {
      const afterLast = query<TableRow<'conversation', 'last_message_at'>>(host.db, 'SELECT last_message_at FROM conversation WHERE id = ?').get(id)?.last_message_at ?? null;
      rowChanged = afterLast !== was.last_message_at;
    }
  }
  const vantageChanged = ensureVantage(host, acc.id, 'conversation', id, f.mute);
  const resolving = acc.network === 'zulip' && f.shape === 'thread';
  if (f.archived !== undefined && !!was?.archived !== f.archived && !resolving && followArchive(host)) {
    host.patchPlacePrefs([{ kind: 'conversation', id, hidden: f.archived }]);
  }
  let edgesChanged = false;
  let spacesBefore: string[] = [];
  let spacesAfter: string[] = [];
  if (f.spaces) {
    const prevEdges = query<TableRow<'space_edge', 'parent_id' | 'position'>>(host.db, `SELECT parent_id, position FROM space_edge WHERE child_kind = 'conversation' AND child_id = ? ORDER BY parent_id`).all(id);
    const nextMap = new Map<string, string | null>();
    for (const s of f.spaces) nextMap.set(hubId('spc', acc.network, s.nativeId), s.position ?? null);
    const sameEdges =
      prevEdges.length === nextMap.size && prevEdges.every((e) => nextMap.has(e.parent_id) && nextMap.get(e.parent_id) === e.position);
    if (!sameEdges) {
      edgesChanged = true;
      spacesBefore = prevEdges.map((e) => e.parent_id);
      spacesAfter = [...nextMap.keys()];
      host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(id);
      const ins = host.db.query(`INSERT OR REPLACE INTO space_edge (parent_id, child_kind, child_id, position) VALUES (?, 'conversation', ?, ?)`);
      for (const [sid, pos] of nextMap) ins.run(sid, id, pos);
    }
  }
  let partsChanged = false;
  if (f.participants) {
    const members = new Set(query<TableRow<'participant', 'identity_id'>>(host.db, 'SELECT identity_id FROM participant WHERE conversation_id = ?').all(id).map((r) => r.identity_id));
    const selfNat = f.shape === 'direct' ? selfNative(host, acc) : null;
    const now = new Set<string>();
    for (const n of f.participants) {
      const iid = host.ensureIdentity(acc, n);
      now.add(iid);
      if (!members.has(iid)) host.dirty.identities.add(iid);
      if (f.shape === 'direct' && !host.isSelf(iid) && n !== selfNat) host.ensurePerson(iid);
    }
    const sameMembers = members.size === now.size && [...now].every((iid) => members.has(iid));
    if (!sameMembers) {
      partsChanged = true;
      host.db.query('DELETE FROM participant WHERE conversation_id = ?').run(id);
      const ins = host.db.query('INSERT OR IGNORE INTO participant (conversation_id, identity_id) VALUES (?, ?)');
      for (const iid of now) ins.run(id, iid);
      if (members.size && f.shape === 'group' && host.retention().changes) {
        for (const iid of now) if (!members.has(iid)) host.logChange('conversation', id, 'member', null, iid, acc.id);
        for (const iid of members) if (!now.has(iid)) host.logChange('conversation', id, 'member', iid, null, acc.id);
      }
    }
  }
  if (!rowChanged && !vantageChanged && !edgesChanged && !partsChanged) return;
  host.dirty.conversations.add(id);
  const allSpaces = edgesChanged ? new Set([...spacesBefore, ...spacesAfter]) : new Set(parentsOf(host, 'conversation', id));
  for (const sid of allSpaces) host.dirty.spaces.add(sid);
}

export function touchConversation(host: ConversationsHost, id: string, now = Date.now()): void {
  host.db.query('UPDATE conversation SET last_message_at = COALESCE(last_message_at, ?) WHERE id = ?').run(now, id);
  host.dirty.conversations.add(id);
}

// ------------------------------------------------------------ invites, archives, leave, purge

export function placeInvite(host: ConversationsHost, kind: 'space' | 'conversation', id: string): P.PlaceInviteView | null {
  const r = query<TableRow<'place_invite', 'url' | 'source' | 'expires_at' | 'saved_at'>>(host.db, 'SELECT url, source, expires_at, saved_at FROM place_invite WHERE kind = ? AND id = ?').get(kind, id);
  if (!r) return null;
  return { url: r.url, source: r.source as P.PlaceInviteSource, ...(r.expires_at != null ? { expiresAt: r.expires_at } : {}), savedAt: r.saved_at };
}

export function savePlaceInvite(
  host: ConversationsHost,
  kind: 'space' | 'conversation',
  id: string,
  inv: { url: string; source: P.PlaceInviteSource; expiresAt?: number | null; savedAt?: number },
): P.PlaceInviteView {
  const savedAt = inv.savedAt ?? Date.now();
  host.db
    .query(
      `INSERT INTO place_invite (kind, id, url, source, expires_at, saved_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, id) DO UPDATE SET url = excluded.url, source = excluded.source, expires_at = excluded.expires_at, saved_at = excluded.saved_at`,
    )
    .run(kind, id, inv.url, inv.source, inv.expiresAt ?? null, savedAt);
  if (host.db.query('SELECT 1 FROM place_archive WHERE kind = ? AND id = ?').get(kind, id)) {
    (kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(id);
  }
  return { url: inv.url, source: inv.source, ...(inv.expiresAt != null ? { expiresAt: inv.expiresAt } : {}), savedAt };
}

export function maybeRecordInvite(
  host: ConversationsHost,
  kind: 'space' | 'conversation',
  id: string,
  inv: { url: string; source: P.PlaceInviteSource; expiresAt?: number | null; savedAt?: number },
): P.PlaceInviteView | null {
  const cur = placeInvite(host, kind, id);
  if (cur && INVITE_RANK[cur.source] > INVITE_RANK[inv.source]) return cur;
  if (cur && INVITE_RANK[cur.source] === INVITE_RANK[inv.source] && cur.expiresAt == null && inv.expiresAt != null) return cur;
  if (cur && cur.url === inv.url && cur.source === inv.source && (cur.expiresAt ?? null) === (inv.expiresAt ?? null)) return cur;
  return savePlaceInvite(host, kind, id, inv);
}

export function clearPlaceInvite(host: ConversationsHost, kind: 'space' | 'conversation', id: string): void {
  const changes = host.db.query('DELETE FROM place_invite WHERE kind = ? AND id = ?').run(kind, id).changes;
  if (changes && host.db.query('SELECT 1 FROM place_archive WHERE kind = ? AND id = ?').get(kind, id)) {
    (kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(id);
  }
}

export function placeArchive(host: ConversationsHost, kind: 'space' | 'conversation', id: string): P.FrozenPlaceView | null {
  const r = host.db
    .query(
      `SELECT a.archived_at, a.last_account_id, a.reason, i.url, i.source, i.expires_at, i.saved_at
         FROM place_archive a
         LEFT JOIN place_invite i ON i.kind = a.kind AND i.id = a.id
        WHERE a.kind = ? AND a.id = ?`,
    )
    .get(kind, id) as Row | null;
  if (!r) return null;
  const invite: P.PlaceInviteView | undefined = r.url ? { url: r.url, source: r.source as P.PlaceInviteSource, ...(r.expires_at != null ? { expiresAt: r.expires_at } : {}), savedAt: r.saved_at } : undefined;
  return { at: r.archived_at, accountId: r.last_account_id ?? null, reason: r.reason as P.FrozenPlaceView['reason'], ...(invite ? { invite } : {}) };
}

export function allArchives(host: ConversationsHost, kind: 'space' | 'conversation'): Map<string, P.FrozenPlaceView> {
  const rows = host.db
    .query(
      `SELECT a.id, a.archived_at, a.last_account_id, a.reason, i.url, i.source, i.expires_at, i.saved_at
         FROM place_archive a
         LEFT JOIN place_invite i ON i.kind = a.kind AND i.id = a.id
        WHERE a.kind = ?`,
    )
    .all(kind) as Row[];
  const out = new Map<string, P.FrozenPlaceView>();
  for (const r of rows) {
    const invite: P.PlaceInviteView | undefined = r.url ? { url: r.url, source: r.source as P.PlaceInviteSource, ...(r.expires_at != null ? { expiresAt: r.expires_at } : {}), savedAt: r.saved_at } : undefined;
    out.set(r.id as string, { at: r.archived_at, accountId: r.last_account_id ?? null, reason: r.reason as P.FrozenPlaceView['reason'], ...(invite ? { invite } : {}) });
  }
  return out;
}

export function spaceDescendants(host: ConversationsHost, spaceId: string): { spaces: string[]; convs: string[] } {
  const spaces: string[] = [];
  const convSet = new Set<string>();
  const seen = new Set<string>([spaceId]);
  const walk = (sid: string) => {
    for (const e of query<TableRow<'space_edge', 'child_kind' | 'child_id'>>(host.db, 'SELECT child_kind, child_id FROM space_edge WHERE parent_id = ?').all(sid)) {
      if (e.child_kind === 'space') {
        if (!seen.has(e.child_id as string)) {
          seen.add(e.child_id as string);
          spaces.push(e.child_id as string);
          walk(e.child_id as string);
        }
      } else convSet.add(e.child_id as string);
    }
  };
  walk(spaceId);
  if (convSet.size) {
    const list = JSON.stringify([...convSet]);
    for (const t of query<TableRow<'conversation', 'id'>>(host.db, 'SELECT id FROM conversation WHERE parent_id IN (SELECT value FROM json_each(?))').all(list)) convSet.add(t.id);
  }
  return { spaces, convs: [...convSet] };
}

export function spaceStoredStats(host: ConversationsHost, spaceId: string): { messages: number; channels: number } {
  const { convs } = spaceDescendants(host, spaceId);
  if (!convs.length) return { messages: 0, channels: 0 };
  const list = JSON.stringify(convs);
  const messages = (host.db.query('SELECT COUNT(*) AS n FROM message WHERE conversation_id IN (SELECT value FROM json_each(?))').get(list) as Row)?.n ?? 0;
  const channels = (host.db.query(`SELECT COUNT(*) AS n FROM conversation WHERE shape = 'channel' AND id IN (SELECT value FROM json_each(?))`).get(list) as Row)?.n ?? 0;
  return { messages, channels };
}

export function spacesArchiveInfo(host: ConversationsHost): P.SpacesArchiveInfoView {
  const communities = query<TableRow<'space', 'id'>>(host.db, `SELECT id FROM space WHERE kind = 'community'`).all();
  const messages: Record<string, number> = {};
  for (const c of communities) {
    const n = spaceStoredStats(host, c.id as string).messages;
    if (n > 0) messages[c.id as string] = n;
  }
  const invites: Record<string, P.PlaceInviteView> = {};
  for (const r of query<TableRow<'place_invite', 'id' | 'url' | 'source' | 'expires_at' | 'saved_at'>>(host.db, `SELECT id, url, source, expires_at, saved_at FROM place_invite WHERE kind = 'space'`).all()) {
    invites[r.id as string] = { url: r.url, source: r.source as P.PlaceInviteSource, ...(r.expires_at != null ? { expiresAt: r.expires_at } : {}), savedAt: r.saved_at };
  }
  const accountSpaces: Record<string, number> = {};
  for (const r of host.db
    .query(`SELECT v.account_id, COUNT(*) AS n FROM vantage v JOIN space s ON s.id = v.target_id WHERE v.target_kind = 'space' AND s.kind = 'community' GROUP BY v.account_id`)
    .all() as Row[]) {
    accountSpaces[r.account_id as string] = r.n;
  }
  return { messages, invites, accountSpaces };
}

function conversationHasMessages(host: ConversationsHost, id: string): boolean {
  if (host.db.query('SELECT 1 FROM message WHERE conversation_id = ? LIMIT 1').get(id)) return true;
  return !!host.db.query('SELECT 1 FROM conversation t JOIN message m ON m.conversation_id = t.id WHERE t.parent_id = ? LIMIT 1').get(id);
}

function spaceHasMessagesOrArchive(host: ConversationsHost, spaceId: string): boolean {
  const { spaces, convs } = spaceDescendants(host, spaceId);
  for (const c of convs) {
    if (host.db.query(`SELECT 1 FROM place_archive WHERE kind = 'conversation' AND id = ?`).get(c)) return true;
    if (host.db.query('SELECT 1 FROM message WHERE conversation_id = ? LIMIT 1').get(c)) return true;
  }
  for (const s of spaces) {
    if (host.db.query(`SELECT 1 FROM place_archive WHERE kind = 'space' AND id = ?`).get(s)) return true;
  }
  return false;
}

function leavePolicyOf(host: ConversationsHost, kind: 'space' | 'conversation', id: string): boolean | undefined {
  const own = host.leavePolicies.get(`${kind}:${id}`);
  if (own !== undefined) return own;
  const seen = new Set<string>();
  const queue = parentsOf(host, kind, id);
  if (kind === 'conversation') {
    const parent = query<TableRow<'conversation', 'parent_id'>>(host.db, 'SELECT parent_id FROM conversation WHERE id = ?').get(id)?.parent_id;
    if (parent) {
      const pPol = host.leavePolicies.get(`conversation:${parent}`);
      if (pPol !== undefined) return pPol;
      queue.push(...parentsOf(host, 'conversation', parent));
    }
  }
  while (queue.length) {
    const sid = queue.shift()!;
    if (seen.has(sid)) continue;
    seen.add(sid);
    const sp = host.leavePolicies.get(`space:${sid}`);
    if (sp !== undefined) return sp;
    queue.push(...parentsOf(host, 'space', sid));
  }
  return undefined;
}

function freezePlace(host: ConversationsHost, kind: 'space' | 'conversation', id: string, accountId: string | null, reason: P.FrozenPlaceView['reason'] = 'left', at = Date.now()): void {
  host.db
    .query(
      `INSERT INTO place_archive (kind, id, archived_at, last_account_id, reason) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (kind, id) DO UPDATE SET archived_at = excluded.archived_at, last_account_id = COALESCE(excluded.last_account_id, last_account_id), reason = excluded.reason`,
    )
    .run(kind, id, at, accountId, reason);
  (kind === 'space' ? host.dirty.spaces : host.dirty.conversations).add(id);
}

export function purgeArchive(host: ConversationsHost, kind: 'space' | 'conversation', id: string): boolean {
  if (host.db.query('SELECT 1 FROM vantage WHERE target_kind = ? AND target_id = ?').get(kind, id)) return false;
  const exists = host.db.query(`SELECT 1 FROM ${kind === 'space' ? 'space' : 'conversation'} WHERE id = ?`).get(id);
  if (!exists) return false;
  const removed: P.ClientEvent[] = [];
  host.db
    .transaction(() => {
      if (kind === 'space') {
        const { spaces, convs } = spaceDescendants(host, id);
        for (const cid of convs) {
          if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).get(cid)) continue;
          host.db.query(`DELETE FROM place_archive WHERE kind = 'conversation' AND id = ?`).run(cid);
          host.db.query(`DELETE FROM place_invite WHERE kind = 'conversation' AND id = ?`).run(cid);
          host.db.query('DELETE FROM conversation WHERE id = ?').run(cid);
          deletePlaceMembers(host.db, 'conversation', cid);
          host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(cid);
          host.db.query(`DELETE FROM folder_item WHERE item_kind = 'conversation' AND item_id = ?`).run(cid);
          removed.push({ t: 'conversation.removed', id: cid });
        }
        for (const sid of [...spaces, id]) {
          if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'space' AND target_id = ?`).get(sid)) continue;
          host.db.query(`DELETE FROM place_archive WHERE kind = 'space' AND id = ?`).run(sid);
          host.db.query(`DELETE FROM place_invite WHERE kind = 'space' AND id = ?`).run(sid);
          host.db.query('DELETE FROM space WHERE id = ?').run(sid);
          host.forgetMembers(sid);
          host.db.query(`DELETE FROM space_edge WHERE parent_id = ? OR (child_kind = 'space' AND child_id = ?)`).run(sid, sid);
          host.db.query(`DELETE FROM folder_item WHERE item_kind = 'space' AND item_id = ?`).run(sid);
          removed.push({ t: 'space.removed', id: sid });
        }
      } else {
        const threads = query<TableRow<'conversation', 'id'>>(host.db, 'SELECT id FROM conversation WHERE parent_id = ?').all(id).map((r) => r.id);
        for (const cid of [...threads, id]) {
          if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).get(cid)) continue;
          host.db.query(`DELETE FROM place_archive WHERE kind = 'conversation' AND id = ?`).run(cid);
          host.db.query(`DELETE FROM place_invite WHERE kind = 'conversation' AND id = ?`).run(cid);
          host.db.query('DELETE FROM conversation WHERE id = ?').run(cid);
          deletePlaceMembers(host.db, 'conversation', cid);
          host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(cid);
          host.db.query(`DELETE FROM folder_item WHERE item_kind = 'conversation' AND item_id = ?`).run(cid);
          removed.push({ t: 'conversation.removed', id: cid });
        }
      }
    })
    .immediate();
  host.dirty.removed.push(...removed);
  return true;
}

export function ingestLeave(host: ConversationsHost, acc: AccountRow, kind: 'space' | 'conversation', nativeId: string): void {
  const id = hubId(kind === 'space' ? 'spc' : 'cnv', acc.network, nativeId);
  host.db.query('DELETE FROM vantage WHERE account_id = ? AND target_kind = ? AND target_id = ?').run(acc.id, kind, id);
  const policy = leavePolicyOf(host, kind, id);
  const still = host.db.query('SELECT 1 FROM vantage WHERE target_kind = ? AND target_id = ?').get(kind, id);
  if (kind === 'space') {
    const { spaces, convs } = spaceDescendants(host, id);
    const keepTree = policy === true || (policy !== false && spaceHasMessagesOrArchive(host, id));
    for (const cid of convs) {
      const had = host.db.query(`DELETE FROM vantage WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`).run(acc.id, cid).changes;
      if (!had) continue;
      if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).get(cid)) {
        host.dirty.conversations.add(cid);
      } else if (keepTree || (policy !== false && conversationHasMessages(host, cid))) {
        freezePlace(host, 'conversation', cid, acc.id, 'left');
      } else {
        host.db.query('DELETE FROM conversation WHERE id = ?').run(cid);
        deletePlaceMembers(host.db, 'conversation', cid);
        host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(cid);
        host.dirty.removed.push({ t: 'conversation.removed', id: cid });
      }
    }
    for (const sid of spaces) {
      const had = host.db.query(`DELETE FROM vantage WHERE account_id = ? AND target_kind = 'space' AND target_id = ?`).run(acc.id, sid).changes;
      if (!had) continue;
      if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'space' AND target_id = ?`).get(sid)) {
        host.dirty.spaces.add(sid);
      } else if (keepTree || (policy !== false && spaceHasMessagesOrArchive(host, sid))) {
        freezePlace(host, 'space', sid, acc.id, 'left');
      } else {
        host.db.query('DELETE FROM space WHERE id = ?').run(sid);
        host.forgetMembers(sid);
        host.db.query(`DELETE FROM space_edge WHERE parent_id = ? OR (child_kind = 'space' AND child_id = ?)`).run(sid, sid);
        host.dirty.removed.push({ t: 'space.removed', id: sid });
      }
    }
    if (still) {
      host.dirty.spaces.add(id);
      return;
    }
    if (host.db.query('SELECT 1 FROM space WHERE id = ?').get(id) && keepTree) {
      freezePlace(host, 'space', id, acc.id, 'left');
      return;
    }
    host.db.query(`DELETE FROM place_archive WHERE kind = 'space' AND id = ?`).run(id);
    host.db.query('DELETE FROM space WHERE id = ?').run(id);
    host.forgetMembers(id);
    host.db.query(`DELETE FROM space_edge WHERE parent_id = ? OR (child_kind = 'space' AND child_id = ?)`).run(id, id);
    host.dirty.removed.push({ t: 'space.removed', id });
  } else {
    const replacedBySpace =
      policy === undefined &&
      !host.db.query('SELECT 1 FROM message WHERE conversation_id = ? LIMIT 1').get(id) &&
      !!host.db.query(`SELECT 1 FROM vantage WHERE account_id = ? AND target_kind = 'space' AND target_id = ?`).get(acc.id, hubId('spc', acc.network, nativeId));
    const threads = replacedBySpace ? [] : query<TableRow<'conversation', 'id'>>(host.db, 'SELECT id FROM conversation WHERE parent_id = ?').all(id).map((r) => r.id);
    const keep = !replacedBySpace && (policy === true || (policy !== false && conversationHasMessages(host, id)));
    for (const tid of threads) {
      const had = host.db.query(`DELETE FROM vantage WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`).run(acc.id, tid).changes;
      if (!had) continue;
      if (host.db.query(`SELECT 1 FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).get(tid)) {
        host.dirty.conversations.add(tid);
      } else if (keep && (policy === true || conversationHasMessages(host, tid))) {
        freezePlace(host, 'conversation', tid, acc.id, 'left');
      } else {
        host.db.query(`DELETE FROM place_archive WHERE kind = 'conversation' AND id = ?`).run(tid);
        host.db.query('DELETE FROM conversation WHERE id = ?').run(tid);
        deletePlaceMembers(host.db, 'conversation', tid);
        host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(tid);
        host.dirty.removed.push({ t: 'conversation.removed', id: tid });
      }
    }
    if (still) {
      host.dirty.conversations.add(id);
      return;
    }
    if (host.db.query('SELECT 1 FROM conversation WHERE id = ?').get(id) && keep) {
      freezePlace(host, 'conversation', id, acc.id, 'left');
      return;
    }
    host.db.query(`DELETE FROM place_archive WHERE kind = 'conversation' AND id = ?`).run(id);
    host.db.query('DELETE FROM conversation WHERE id = ?').run(id);
    deletePlaceMembers(host.db, 'conversation', id);
    host.db.query(`DELETE FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).run(id);
    host.dirty.removed.push({ t: 'conversation.removed', id });
  }
}

// ------------------------------------------------------------ read state, folders, prefs, categories, rules

/** A numeric position is inclusive. A whole-chat read also covers messages already here from fast clocks. */
export type LocalRead = number | { allAt: number };

export function markRead(host: ConversationsHost, conversationId: string, through: LocalRead): { accountId: string; upTo: string | null }[] {
  const full = typeof through !== 'number';
  const upToTs = full ? through.allAt : through;
  let changed = false;
  const targets = writeTx(host.db, () => {
    const vs = query<TableRow<'vantage', 'account_id'>>(host.db, `SELECT account_id FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).all(conversationId);
    const last = query<TableRow<'message', 'native_id'>>(host.db,
      `SELECT m.native_id FROM message m CROSS JOIN message_seen s ON s.message_id = m.id AND s.account_id = ?
       WHERE m.conversation_id = ? AND m.ts <= ? AND m.imported = 0 AND s.mention IS NOT -1 AND m.deleted = 0 ORDER BY m.ts DESC, m.id DESC LIMIT 1`);
    return vs.map(({ account_id: accountId }) => {
      const accepted = applyRead(host, conversationId, accountId, { upToTs }, { full });
      if (accepted) changed = true;
      const upTo = accepted ? last.get(accountId, conversationId, full ? Number.MAX_SAFE_INTEGER : upToTs)?.native_id ?? null : null;
      return { accountId, upTo };
    });
  });
  if (changed) host.dirty.conversations.add(conversationId);
  return full && !changed ? [] : targets;
}

export function folders(host: ConversationsHost): P.FolderView[] {
  const fs = query<TableRow<'folder'>>(host.db, 'SELECT * FROM folder ORDER BY position').all();
  const items = query<TableRow<'folder_item'>>(host.db, 'SELECT * FROM folder_item ORDER BY position').all();
  return fs.map((f) => ({
    id: f.id,
    name: f.name,
    icon: f.icon,
    color: f.color,
    items: [
      ...items.filter((i) => i.folder_id === f.id).map((i) => ({ kind: i.item_kind as P.FolderItemKind, id: i.item_id as string, pos: i.position as number })),
      ...fs.filter((c) => c.parent_id === f.id).map((c) => ({ kind: 'folder' as const, id: c.id as string, pos: (c.parent_pos ?? -1) as number })),
    ]
      .sort((a, b) => a.pos - b.pos)
      .map(({ kind, id }) => ({ kind, id })),
  }));
}

export function setFolders(host: ConversationsHost, list: P.FolderView[]): void {
  host.db
    .transaction(() => {
      const kept = new Set(list.map((f) => f.id));
      for (const r of query<TableRow<'folder', 'id'>>(host.db, 'SELECT id FROM folder').all()) {
        if (!kept.has(r.id as string)) host.db.query(`DELETE FROM place_pref WHERE kind = 'folder' AND id = ?`).run(r.id);
      }
      host.db.query('DELETE FROM folder').run();
      const ids = list.map((f) => f.id || randomId('fld'));
      const known = new Set(ids);
      const parent = new Map<string, { id: string; pos: number }>();
      list.forEach((f, i) =>
        f.items.forEach((it, j) => {
          if (it.kind !== 'folder' || !known.has(it.id) || it.id === ids[i] || parent.has(it.id) || parent.has(ids[i]!)) return;
          if ([...parent.values()].some((p) => p.id === it.id)) return;
          parent.set(it.id, { id: ids[i]!, pos: j });
        }),
      );
      list.forEach((f, i) => {
        const id = ids[i]!;
        const p = parent.get(id);
        host.db.query('INSERT INTO folder (id, name, icon, color, position, parent_id, parent_pos) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, f.name, f.icon, f.color, i, p?.id ?? null, p?.pos ?? null);
        f.items.forEach((it, j) => {
          if (it.kind === 'folder') return;
          host.db.query('INSERT OR IGNORE INTO folder_item (folder_id, item_kind, item_id, position) VALUES (?, ?, ?, ?)').run(id, it.kind, it.id, j);
        });
      });
    })
    .immediate();
  host.dirty.extra.push({ t: 'folders', folders: folders(host) });
}

export function followArchive(host: ConversationsHost): boolean {
  const r = query<TableRow<'arrange_setting', 'value'>>(host.db, `SELECT value FROM arrange_setting WHERE key = 'followArchive'`).get();
  return r?.value !== 'false';
}

export function placePrefs(host: ConversationsHost): P.PlacePrefView[] {
  return query<TableRow<'place_pref'> & { kind: P.PlaceKind }>(host.db, 'SELECT * FROM place_pref').all().map((r) => ({
    kind: r.kind,
    id: r.id,
    position: r.position,
    pinned: !!r.pinned,
    hidden: !!r.hidden,
    open: !!r.open,
    railed: !!r.railed,
    ...(MENTION_SCOPES.includes(r.mention_scope as P.MentionScope) ? { mentionScope: r.mention_scope as P.MentionScope } : {}),
    ...(r.mention_same !== null && r.mention_same !== undefined ? { mentionSameNetwork: !!r.mention_same } : {}),
    ...(isPictureLayout(r.pictures) ? { pictures: r.pictures } : {}),
  }));
}

export function patchPlacePrefs(host: ConversationsHost, items: P.PlacePrefPatch[]): void {
  const bit = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  host.db
    .transaction(() => {
      for (const i of items) {
        if (!['folder', 'space', 'conversation'].includes(i.kind) || !i.id) continue;
        host.db.query('INSERT OR IGNORE INTO place_pref (kind, id) VALUES (?, ?)').run(i.kind, i.id);
        host.db
          .query(
            `UPDATE place_pref SET position = CASE WHEN ? THEN ? ELSE position END, pinned = COALESCE(?, pinned), hidden = COALESCE(?, hidden),
               open = COALESCE(?, open), railed = COALESCE(?, railed) WHERE kind = ? AND id = ?`,
          )
          .run(i.position !== undefined ? 1 : 0, i.position ?? null, bit(i.pinned), bit(i.hidden), bit(i.open), bit(i.railed), i.kind, i.id);
        if (i.mentionScope === null || MENTION_SCOPES.includes(i.mentionScope!)) host.db.query('UPDATE place_pref SET mention_scope = ? WHERE kind = ? AND id = ?').run(i.mentionScope ?? null, i.kind, i.id);
        if (i.mentionSameNetwork === null || typeof i.mentionSameNetwork === 'boolean') {
          host.db.query('UPDATE place_pref SET mention_same = ? WHERE kind = ? AND id = ?').run(i.mentionSameNetwork === null ? null : i.mentionSameNetwork ? 1 : 0, i.kind, i.id);
        }
        if (i.pictures === null || isPictureLayout(i.pictures)) host.db.query('UPDATE place_pref SET pictures = ? WHERE kind = ? AND id = ?').run(i.pictures ?? null, i.kind, i.id);
      }
    })
    .immediate();
  host.dirty.extra.push({ t: 'placePrefs', prefs: placePrefs(host) });
}

export function categories(host: ConversationsHost): P.CategoryView[] {
  return query<TableRow<'category'>>(host.db, 'SELECT * FROM category ORDER BY position, name').all().map((c) => ({
    id: c.id,
    name: c.name,
    question: c.question,
    keywords: json(c.keywords, []),
    color: c.color,
    threshold: c.threshold ?? null,
  }));
}

export function placeCategories(host: ConversationsHost): P.PlaceCategoryView[] {
  const rows = host.db
    .query(
      `SELECT category_id, kind, place_id, p, provider, NULL AS assigned FROM category_score WHERE NOT EXISTS (
         SELECT 1 FROM category_override o WHERE o.category_id = category_score.category_id AND o.kind = category_score.kind AND o.place_id = category_score.place_id)
       UNION ALL
       SELECT o.category_id, o.kind, o.place_id, s.p, s.provider, o.assigned FROM category_override o
         LEFT JOIN category_score s ON s.category_id = o.category_id AND s.kind = o.kind AND s.place_id = o.place_id`,
    )
    .all() as Row[];
  return rows.map((r) => ({ categoryId: r.category_id, kind: r.kind, id: r.place_id, p: r.p, provider: r.provider, override: r.assigned === null ? null : !!r.assigned }));
}

export function categoriesChanged(host: ConversationsHost): void {
  host.dirty.extra = host.dirty.extra.filter((e) => e.t !== 'categories');
  host.dirty.extra.push({ t: 'categories', categories: categories(host), placeCategories: placeCategories(host) });
}

export function putCategory(host: ConversationsHost, c: Omit<P.CategoryView, 'id'> & { id?: string }, position?: number): string {
  const id = c.id ?? randomId('cat');
  const pos = position ?? (host.db.query('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM category').get() as Row).p;
  host.db
    .query(
      `INSERT INTO category (id, name, question, keywords, color, position, threshold) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, question = excluded.question, keywords = excluded.keywords, color = excluded.color, threshold = excluded.threshold`,
    )
    .run(id, c.name, c.question, JSON.stringify(c.keywords ?? []), c.color ?? null, pos, c.threshold ?? null);
  categoriesChanged(host);
  return id;
}

export function deleteCategory(host: ConversationsHost, id: string): void {
  host.db.query('DELETE FROM category WHERE id = ?').run(id);
  categoriesChanged(host);
}

export function setCategoryOverride(host: ConversationsHost, categoryId: string, kind: 'space' | 'conversation', placeId: string, assigned: boolean | null): void {
  if (assigned === null) host.db.query('DELETE FROM category_override WHERE category_id = ? AND kind = ? AND place_id = ?').run(categoryId, kind, placeId);
  else host.db.query('INSERT OR REPLACE INTO category_override (category_id, kind, place_id, assigned) VALUES (?, ?, ?, ?)').run(categoryId, kind, placeId, assigned ? 1 : 0);
  categoriesChanged(host);
}

export function putScores(host: ConversationsHost, kind: 'space' | 'conversation', placeId: string, scores: Record<string, number>, provider: string, hash: string): void {
  host.db
    .transaction(() => {
      host.db.query('DELETE FROM category_score WHERE kind = ? AND place_id = ?').run(kind, placeId);
      for (const [cat, p] of Object.entries(scores)) {
        host.db
          .query('INSERT OR IGNORE INTO category_score (category_id, kind, place_id, p, provider, input_hash) SELECT id, ?, ?, ?, ?, ? FROM category WHERE id = ?')
          .run(kind, placeId, p, provider, hash, cat);
      }
    })
    .immediate();
}

export function placeStats(host: ConversationsHost, sinceTs: number): P.PlaceStats {
  const week: Record<string, number> = {};
  const mine: Record<string, number> = {};
  for (const r of host.db.query('SELECT conversation_id AS id, COUNT(*) AS n FROM message WHERE ts >= ? AND deleted = 0 GROUP BY conversation_id').all(sinceTs) as Row[]) week[r.id as string] = r.n;
  for (const r of host.db.query(`SELECT conversation_id AS id, MAX(ts) AS ts FROM message WHERE author_id IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL) GROUP BY conversation_id`).all() as Row[]) {
    mine[r.id as string] = r.ts;
  }
  return { week, mine };
}

export function rules(host: ConversationsHost): P.RuleView[] {
  return query<TableRow<'notify_rule'> & { scope: P.NotifyScope; level: P.RuleView['level'] }>(host.db, 'SELECT * FROM notify_rule ORDER BY created_at').all().map((r) => ({
    id: r.id,
    scope: r.scope,
    target: r.target,
    level: r.level,
    createdAt: r.created_at,
  }));
}

export function setRule(host: ConversationsHost, scope: P.NotifyScope, target: string | null, level: P.NotifyLevel | null): void {
  host.db
    .transaction(() => {
      host.db.query('DELETE FROM notify_rule WHERE scope = ? AND target IS ?').run(scope, target);
      if (level !== null) {
        host.db.query('INSERT INTO notify_rule (id, scope, target, level, created_at) VALUES (?, ?, ?, ?, ?)').run(randomId('rul'), scope, target, level, Date.now());
      }
    })
    .immediate();
  host.dirty.extra.push({ t: 'rules', rules: rules(host) });
}

// ------------------------------------------------------------ views & lookups

export function effectiveAttachmentLimit(host: ConversationsHost, conversationId: string, accountId: string | null, transportCap?: number): P.ResolvedAttachmentLimit | null {
  const conv = query<TableRow<'conversation', 'network' | 'parent_id'> & { network: P.Network }>(host.db, 'SELECT network, parent_id FROM conversation WHERE id = ?').get(conversationId);
  if (!conv) return null;
  const baseId = conv.parent_id ?? conversationId;
  const queue = query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).all(baseId).map((r) => r.parent_id);
  const seen = new Set<string>();
  const spaceLimits: P.UploadLimits[] = [];
  for (let i = 0; i < queue.length; i++) {
    const sid = queue[i]!;
    if (seen.has(sid)) continue;
    seen.add(sid);
    const sp = query<TableRow<'space', 'upload_limits'>>(host.db, 'SELECT upload_limits FROM space WHERE id = ?').get(sid);
    const ul = normalizeUploadLimits(json(sp?.upload_limits, null));
    if (ul) spaceLimits.push(ul);
    for (const p of query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'space' AND child_id = ?`).all(sid)) queue.push(p.parent_id);
  }
  const acc = accountId ? host.account(accountId) : null;
  const accLimits = normalizeUploadLimits(json(acc?.upload_limits, null));
  return resolveAttachmentLimit(conv.network, { account: accLimits, spaces: spaceLimits, ...(transportCap !== undefined ? { transportCap } : {}) });
}

export function spaceView(host: ConversationsHost, r: Row, accountIds?: string[], mute?: string | null, frozen?: P.FrozenPlaceView | null): P.SpaceView {
  let acc = accountIds;
  let nm = mute;
  if (!acc) {
    const vs = query<TableRow<'vantage', 'account_id' | 'native_mute'>>(host.db, `SELECT account_id, native_mute FROM vantage WHERE target_kind = 'space' AND target_id = ?`).all(r.id);
    acc = vs.map((v) => v.account_id as string);
    nm = vs.find((v) => v.native_mute)?.native_mute ?? null;
  }
  const fr = !acc.length ? (frozen !== undefined ? frozen : placeArchive(host, 'space', r.id as string)) : null;
  const via = acc[0] ?? (fr?.accountId && host.account(fr.accountId) ? fr.accountId : null);
  return {
    id: r.id,
    network: r.network,
    nativeId: r.native_id,
    kind: r.kind,
    name: r.name,
    topic: r.topic,
    icon: host.media(r.icon_url, via),
    accountIds: acc,
    nativeMute: json(nm, null),
    ...(fr ? { frozen: fr } : {}),
    ...((u) => (u ? { uploadLimits: u } : {}))(normalizeUploadLimits(json(r.upload_limits, null))),
  };
}

export function edgesOfSpace(host: ConversationsHost, id: string): P.SpaceEdgeView[] {
  return query<TableRow<'space_edge'>>(host.db, 'SELECT * FROM space_edge WHERE parent_id = ? OR (child_kind = ? AND child_id = ?)').all(id, 'space', id).map(edgeView);
}

function preview(m: Row | null | undefined): P.MessagePreview | null {
  if (!m) return null;
  return {
    id: m.id,
    authorId: m.author_id,
    ts: m.ts,
    kind: m.kind,
    text: m.deleted ? (m.gone_how === 'disappeared' ? 'Message disappeared' : 'Message deleted') : previewOfRow(m as TableRow<'message', 'body' | 'kind' | 'extra'>),
  };
}

export function threadPartsOf(host: ConversationsHost, rows: Row[]): Map<string, ThreadParts & { firstRow?: Row | null; coverUrl?: string | null }> {
  const parts = threadParts(host as never, rows as never) as Map<string, ThreadParts & { firstRow?: Row | null; coverUrl?: string | null }>;
  const firsts = [...parts.values()].map((p) => p.firstId).filter((x): x is string => !!x);
  if (!firsts.length) return parts;
  const found = new Map(query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?)) AND deleted = 0').all(JSON.stringify(firsts)).map((m) => [m.id, m]));
  // Batch cover image lookups in one query instead of N+1 attachment queries per thread inside bootstrap().
  const firstRowIds: string[] = [];
  for (const [cid, p] of parts) {
    const m = p.firstId ? found.get(p.firstId) : undefined;
    if (m && m.conversation_id === cid) {
      p.firstRow = m;
      firstRowIds.push(m.id as string);
    }
  }
  const covers = new Map<string, string>();
  if (firstRowIds.length) {
    for (const a of query<TableRow<'attachment', 'message_id' | 'url'>>(host.db, `SELECT message_id, url FROM attachment WHERE message_id IN (SELECT value FROM json_each(?)) AND kind = 'image' ORDER BY message_id, position`).all(JSON.stringify(firstRowIds))) {
      if (!covers.has(a.message_id as string)) covers.set(a.message_id as string, a.url as string);
    }
  }
  for (const p of parts.values()) {
    if (p.firstRow) p.coverUrl = covers.get(p.firstRow.id as string) ?? null;
  }
  return parts;
}

function peerOf(host: ConversationsHost, r: Row, parts: string[]): string | null {
  if (r.shape !== 'direct') return null;
  const peer = parts.find((p) => !host.isSelf(p));
  if (!peer) return null;
  return query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(peer)?.person_id ?? null;
}

export function postFollow(host: ConversationsHost, conversationId: string): P.PostFollow | null {
  const f = query<TableRow<'post_follow'>>(host.db, 'SELECT * FROM post_follow WHERE conversation_id = ?').get(conversationId);
  if (!f) return null;
  return {
    conversationId: f.conversation_id,
    accountId: f.account_id,
    since: f.since,
    stopped: f.stopped ?? null,
    ...(f.why ? { why: f.why as P.PostFollow['why'] } : {}),
    next: f.next_at ?? null,
    checked: f.checked_at ?? null,
    lastNew: f.last_new,
  };
}

function threadView(host: ConversationsHost, th: ThreadParts & { firstRow?: Row | null; coverUrl?: string | null }, via: string | null): P.ThreadView {
  const base = th.thread ?? {
    following: [],
    notFollowing: [],
    notify: null,
    muted: false,
    mutedUntil: null,
    locked: false,
    tags: [],
    pinned: false,
    private: false,
    ownerId: null,
    createdAt: null,
    messageCount: null,
  };
  let cover: string | null = null;
  if (th.firstRow) {
    if (th.coverUrl !== undefined) {
      cover = th.coverUrl ? host.media(th.coverUrl, via) : null;
    } else {
      const a = query<TableRow<'attachment', 'url'>>(host.db, `SELECT url FROM attachment WHERE message_id = ? AND kind = 'image' ORDER BY position LIMIT 1`).get(th.firstRow.id);
      cover = a ? host.media(a.url, via) : null;
    }
  }
  return { ...base, first: preview(th.firstRow ?? null), cover };
}

export function assembleConversation(
  host: ConversationsHost,
  r: Row,
  spaceIds: string[],
  parts: string[],
  vs: Row[],
  last: Row | null,
  peer: string | null,
  links?: Map<string, P.PendingLinkView>,
  th?: ThreadParts & { firstRow?: Row | null },
  frozen?: P.FrozenPlaceView | null,
): P.ConversationView {
  const fr = !vs.length ? (frozen !== undefined ? frozen : placeArchive(host, 'conversation', r.id as string)) : null;
  const via = (vs[0]?.account_id as string | undefined) ?? (fr?.accountId && host.account(fr.accountId) ? fr.accountId : null);
  const other = r.shape === 'direct' && links?.size ? parts.find((p) => !host.isSelf(p)) : undefined;
  const pending = other ? vs.map((v) => links!.get(`${v.account_id}\0${other}`)).find((x) => !!x) : undefined;
  const follow = r.variant === 'follow' ? postFollow(host, r.id as string) : null;
  return {
    id: r.id,
    network: r.network,
    nativeId: r.native_id,
    shape: r.shape,
    variant: r.variant,
    name: r.name,
    topic: r.topic,
    avatar: host.media(r.avatar_url, via),
    encrypted: !!r.encrypted,
    archived: !!r.archived,
    parentId: r.parent_id,
    spaceIds,
    participantIds: parts,
    peerPersonId: peer,
    vantages: vs.map((v) => ({ accountId: v.account_id, unread: v.unread, mentions: v.mentions, lastReadTs: v.last_read_ts })),
    lastMessage: preview(last),
    lastMessageAt: r.last_message_at,
    nativeMute: json(vs.find((v) => v.native_mute)?.native_mute ?? null, null),
    ...(pending ? { pending } : {}),
    ...(th?.thread || th?.firstRow ? { thread: threadView(host, th, via) } : {}),
    ...(th?.forum ? { forum: th.forum } : {}),
    ...(follow ? { follow } : {}),
    ...(fr ? { frozen: fr } : {}),
  };
}

export function conversationView(host: ConversationsHost, id: string): P.ConversationView | null {
  const r = query<TableRow<'conversation'>>(host.db, 'SELECT * FROM conversation WHERE id = ?').get(id);
  if (!r) return null;
  const spaceIds = query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).all(id).map((x) => x.parent_id);
  const parts = query<TableRow<'participant', 'identity_id'>>(host.db, 'SELECT identity_id FROM participant WHERE conversation_id = ? ORDER BY identity_id').all(id).map((x) => x.identity_id);
  const vs = query<TableRow<'vantage'>>(host.db, `SELECT * FROM vantage WHERE target_kind = 'conversation' AND target_id = ?`).all(id);
  const last = r.last_message_id ? query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id = ?').get(r.last_message_id)! : null;
  const other = r.shape === 'direct' ? parts.find((p) => !host.isSelf(p)) : undefined;
  return assembleConversation(host, r, spaceIds, parts, vs, last, peerOf(host, r, parts), other ? pendingLinks(host.db, [other]) : undefined, threadPartsOf(host, [r]).get(id));
}

export function conversationViews(host: ConversationsHost, ids: string[]): P.ConversationView[] {
  if (!ids.length) return [];
  const list = JSON.stringify(ids);
  const q = <T = Row>(sql: string) => host.db.query(sql).all(list) as T[];
  const rows = q(`SELECT * FROM conversation WHERE id IN (SELECT value FROM json_each(?))`);
  const group = (xs: Row[], key: string) => {
    const m = new Map<string, Row[]>();
    for (const x of xs) (m.get(x[key]) ?? m.set(x[key], []).get(x[key])!).push(x);
    return m;
  };
  const edges = group(q(`SELECT parent_id, child_id FROM space_edge WHERE child_kind = 'conversation' AND child_id IN (SELECT value FROM json_each(?))`), 'child_id');
  const parts = group(q(`SELECT conversation_id, identity_id FROM participant WHERE conversation_id IN (SELECT value FROM json_each(?)) ORDER BY conversation_id, identity_id`), 'conversation_id');
  const vants = group(q(`SELECT * FROM vantage WHERE target_kind = 'conversation' AND target_id IN (SELECT value FROM json_each(?))`), 'target_id');
  const lasts = new Map(q(`SELECT m.* FROM message m WHERE m.id IN (SELECT last_message_id FROM conversation WHERE id IN (SELECT value FROM json_each(?)))`).map((m) => [m.id as string, m]));
  const pending = rows.some((r) => r.shape === 'direct') ? pendingLinks(host.db) : undefined;
  const threads = threadPartsOf(host, rows);
  const archives = allArchives(host, 'conversation');
  return rows.map((r) => {
    const ps = (parts.get(r.id) ?? []).map((p) => p.identity_id as string);
    return assembleConversation(
      host,
      r,
      (edges.get(r.id) ?? []).map((e) => e.parent_id as string),
      ps,
      vants.get(r.id) ?? [],
      lasts.get(r.last_message_id) ?? null,
      peerOf(host, r, ps),
      pending,
      threads.get(r.id),
      archives.get(r.id) ?? null,
    );
  });
}

function communityName(host: ConversationsHost, spaceId: string | undefined, depth = 0): string | null {
  if (!spaceId || depth > 6) return null;
  const s = query<TableRow<'space', 'name' | 'kind'>>(host.db, 'SELECT name, kind FROM space WHERE id = ?').get(spaceId);
  if (!s) return null;
  if (s.kind !== 'section') return s.name as string;
  const up = query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'space' AND child_id = ? LIMIT 1`).get(spaceId);
  return communityName(host, up?.parent_id as string | undefined, depth + 1) ?? (s.name as string);
}

export function placeLabel(host: ConversationsHost, conversationId: string): string | null {
  const c = conversationView(host, conversationId);
  if (!c) return null;
  if (c.shape === 'direct') {
    const peer = c.participantIds.find((p) => !host.isSelf(p));
    const r = peer ? query<TableRow<'identity', 'nickname' | 'display_name' | 'handle' | 'native_id'>>(host.db, 'SELECT nickname, display_name, handle, native_id FROM identity WHERE id = ?').get(peer) : null;
    const person = c.peerPersonId ? query<TableRow<'person', 'name'>>(host.db, 'SELECT name FROM person WHERE id = ?').get(c.peerPersonId) : null;
    return (person?.name as string | undefined) ?? (r ? shownName(r) : 'a direct message');
  }
  if (c.shape === 'self') return 'Notes to self';
  const name = c.name ?? 'a conversation';
  const top = communityName(host, c.spaceIds[0] ?? (c.parentId ? conversationView(host, c.parentId)?.spaceIds[0] : undefined));
  const label = c.network === 'discord' && (c.shape === 'channel' || c.shape === 'thread') ? `#${name}` : name;
  return top ? `${label} · ${top}` : label;
}

export function personDirects(host: ConversationsHost, personId: string): string[] {
  return (
    host.db
      .query(
        `SELECT DISTINCT c.id FROM conversation c JOIN participant p ON p.conversation_id = c.id JOIN identity i ON i.id = p.identity_id
         WHERE c.shape = 'direct' AND i.person_id = ?`,
      )
      .all(personId) as Row[]
  ).map((r) => r.id as string);
}

export function channelStream(host: ConversationsHost, channelId: string): string[] {
  return query<TableRow<'conversation', 'id'>>(host.db, `SELECT id FROM conversation WHERE id = ? OR (parent_id = ? AND shape = 'thread') ORDER BY id`).all(channelId, channelId).map((r) => r.id);
}

export function conversationsUnder(host: ConversationsHost, spaceIds: string[]): string[] {
  const out = new Set<string>();
  let frontier = spaceIds;
  const seen = new Set(frontier);
  while (frontier.length) {
    const next: string[] = [];
    for (const sid of frontier) {
      for (const e of query<TableRow<'space_edge', 'child_kind' | 'child_id'>>(host.db, 'SELECT child_kind, child_id FROM space_edge WHERE parent_id = ?').all(sid)) {
        if (e.child_kind === 'conversation') out.add(e.child_id as string);
        else if (!seen.has(e.child_id as string)) {
          seen.add(e.child_id as string);
          next.push(e.child_id as string);
        }
      }
    }
    frontier = next;
  }
  for (const id of [...out]) {
    for (const t of query<TableRow<'conversation', 'id'>>(host.db, 'SELECT id FROM conversation WHERE parent_id = ?').all(id)) out.add(t.id);
  }
  return [...out];
}

export function conversationsNamed(host: ConversationsHost, name: string): string[] {
  if (/^cnv_/.test(name)) return [name];
  if (/^per_/.test(name)) {
    const directs = personDirects(host, name);
    if (directs.length) return directs;
  }
  const like = `%${likeEscape(name)}%`;
  const out = new Set(query<TableRow<'conversation', 'id'>>(host.db, `SELECT id FROM conversation WHERE name LIKE ? ESCAPE '\\' OR id = ?`).all(like, name).map((r) => r.id));
  const spaces = query<TableRow<'space', 'id'>>(host.db, `SELECT id FROM space WHERE name LIKE ? ESCAPE '\\' OR id = ?`).all(like, name).map((r) => r.id);
  for (const id of conversationsUnder(host, spaces)) out.add(id);
  for (const id of [...out]) {
    for (const t of query<TableRow<'conversation', 'id'>>(host.db, 'SELECT id FROM conversation WHERE parent_id = ?').all(id)) out.add(t.id);
  }
  return [...out];
}

export function vantageAccounts(host: ConversationsHost, kind: 'space' | 'conversation', id: string): string[] {
  return query<TableRow<'vantage', 'account_id'>>(host.db, 'SELECT account_id FROM vantage WHERE target_kind = ? AND target_id = ?').all(kind, id).map((r) => r.account_id);
}

export function notifyLook(host: ConversationsHost, conversationId: string | undefined, messageId: string | undefined): { icon?: string; network?: P.Network } {
  const c = conversationId ? host.one<Row>('SELECT id, network, shape, avatar_url FROM conversation WHERE id = ?', conversationId) : null;
  if (!c) return {};
  const via = vantageAccounts(host, 'conversation', c.id as string)[0] ?? null;
  const sender = messageId
    ? host.one<Row>('SELECT i.avatar_url, i.seen_via, p.id AS person_id, p.avatar_url AS person_avatar FROM message m JOIN identity i ON i.id = m.author_id LEFT JOIN person p ON p.id = i.person_id WHERE m.id = ?', messageId)
    : null;
  const icon = sender?.avatar_url
    ? host.media(sender.avatar_url, sender.seen_via ?? via)
    : sender?.person_avatar
      ? host.personPicture(sender.person_id as string, sender.person_avatar as string)
      : host.media(c.avatar_url, via);
  return { network: c.network, ...(icon && (!icon.startsWith('data:') || icon.length < 1500) ? { icon } : {}) };
}
