/**
 * People and identities domain module extracted from `Store`:
 * identity/person ingestion, faces/nicknames, merge/split/undo-snapshot, profiles, activity charts, and `PeopleIndex`.
 */
import { preferences } from '../preferences.ts';
import type * as P from '@dither-chat/protocol';
import { hubId, randomId } from '@dither-chat/protocol/ids';
import { activityChart as buildActivityChart, type Zone } from '../activitychart.ts';
import { binsFor, estimateMessages, snowflakeTime, type ChannelInput } from '../msgcount.ts';
import { whole } from '../slices.ts';
import type { TableRow } from './rows.generated.ts';
import {
  query,
  fold,
  json,
  likeEscape,
  markSnippet,
  nameIn,
  nameScore,
  newestMessages,
  pickVia,
  shownName,
  statusText,
  writeTx,
  type AccountRow,
  type MergeSnapshot,
  type Row,
} from './shared.ts';
import type { Store } from '../store.ts';

type PeopleHost = Pick<Store,
  | 'conversationsUnder'
  | 'binCache' | 'bumpGraph' | 'bumpPersonMerge' | 'contactNotesOut' | 'db' | 'dirty'
  | 'identitiesOf' | 'isSelf' | 'logChanges' | 'logsPresence' | 'logsStatuses' | 'media'
  | 'memberOf' | 'messageViews' | 'personsChanged' | 'presenceNow' | 'reader' | 'recordsMembers'
  | 'selfIdentities' | 'updateAccount'
>;

export function ensureIdentity(host: PeopleHost, acc: AccountRow, nativeId: string): string {
  const id = hubId('idn', acc.network, nativeId);
  const added = host.db
    .query('INSERT OR IGNORE INTO identity (id, network, native_id, seen_via, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, acc.network, nativeId, acc.id, Date.now()).changes;
  if (added) host.dirty.identities.add(id);
  return id;
}

export function emailIdentity(host: PeopleHost, address: string, name: string | null): string {
  const e = address.trim().toLowerCase();
  const id = hubId('idn', 'email', e);
  let dirty = false;
  writeTx(host.db, () => {
    const before = query<TableRow<'identity', 'display_name' | 'person_id'>>(host.db, 'SELECT display_name, person_id FROM identity WHERE id = ?').get(id);
    if (!before) {
      host.db.query('INSERT INTO identity (id, network, native_id, handle, display_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, 'email', e, e, name, Date.now());
      dirty = true;
    } else if (name && name !== before.display_name) {
      host.db.query('UPDATE identity SET display_name = ?, updated_at = ? WHERE id = ?').run(name, Date.now(), id);
      dirty = true;
      if (before.person_id) refreshFace(host, before.person_id as string);
    }
  });
  if (dirty) host.dirty.identities.add(id);
  return id;
}

export function ownEmailIdentity(host: PeopleHost, address: string, name: string | null): string {
  return writeTx(host.db, () => {
    const id = emailIdentity(host, address, name);
    const r = query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(id);
    if (r && !r.person_id) linkSelf(host, id, { nativeId: address, handle: address, ...(name ? { displayName: name } : {}) });
    return id;
  });
}

export function dropEmailIdentities(host: PeopleHost, ids: string[]): void {
  const droppedIdentities: string[] = [];
  const droppedPersons: string[] = [];
  host.db
    .transaction(() => {
      for (const id of ids) {
        const r = host.db
          .query(
            `SELECT i.person_id, p.manual, p.is_self, (SELECT COUNT(*) FROM identity o WHERE o.person_id = i.person_id AND o.id != i.id) AS others
             FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.id = ? AND i.network = 'email'`,
          )
          .get(id) as Row | null;
        if (!r || (r.person_id && (r.manual || r.others || r.is_self))) continue;
        host.db.query('DELETE FROM identity WHERE id = ?').run(id);
        host.db.query('DELETE FROM about WHERE target_id = ?').run(id);
        droppedIdentities.push(id);
        if (r.person_id) {
          host.db.query('DELETE FROM person WHERE id = ?').run(r.person_id);
          host.db.query(`DELETE FROM folder_item WHERE item_kind = 'person' AND item_id = ?`).run(r.person_id);
          droppedPersons.push(r.person_id as string);
        }
      }
    })
    .immediate();
  for (const id of droppedIdentities) host.dirty.identities.delete(id);
  for (const pid of droppedPersons) {
    host.dirty.persons.delete(pid);
    host.dirty.removed.push({ t: 'person.removed', id: pid });
  }
}

export function ingestIdentity(host: PeopleHost, acc: AccountRow, f: P.IdentityFact): string {
  const id = hubId('idn', acc.network, f.nativeId);
  const before = query<TableRow<'identity', 'handle' | 'display_name' | 'avatar_url' | 'is_bot'>>(host.db, 'SELECT handle, display_name, avatar_url, is_bot FROM identity WHERE id = ?').get(id);
  if (before && (before.display_name || before.handle)) {
    host.logChanges('identity', id, acc.id, [
      ['displayName', before.display_name, f.displayName],
      ['handle', before.handle, f.handle],
      ['avatar', before.avatar_url, f.avatarUrl],
    ]);
  }
  host.db
    .query(
      `INSERT INTO identity (id, network, native_id, handle, display_name, avatar_url, is_bot, seen_via, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (network, native_id) DO UPDATE SET
         handle = COALESCE(excluded.handle, handle),
         display_name = COALESCE(excluded.display_name, display_name),
         avatar_url = COALESCE(excluded.avatar_url, avatar_url),
         is_bot = MAX(is_bot, excluded.is_bot),
         seen_via = COALESCE(seen_via, excluded.seen_via),
         updated_at = excluded.updated_at`,
    )
    .run(id, acc.network, f.nativeId, f.handle ?? null, f.displayName ?? null, f.avatarUrl ?? null, f.isBot ? 1 : 0, acc.id, Date.now());
  const after = query<TableRow<'identity', 'handle' | 'display_name' | 'avatar_url' | 'is_bot' | 'person_id'>>(host.db, 'SELECT handle, display_name, avatar_url, is_bot, person_id FROM identity WHERE id = ?').get(id)!;
  const changed = !before || before.handle !== after.handle || before.display_name !== after.display_name || before.avatar_url !== after.avatar_url || before.is_bot !== after.is_bot;
  if (changed) host.dirty.identities.add(id);

  if (!f.isSelf && (f.nickname !== undefined || f.note !== undefined)) networkNotes(host, id, f);
  if (f.isSelf) {
    linkSelf(host, id, f);
    if (acc.self_identity !== id) {
      host.updateAccount(acc.id, { self_identity: id });
      acc.self_identity = id;
    }
    host.selfIdentities.add(id);
    host.presenceNow.forget(id);
  } else if (f.contact) {
    const pid = ensurePerson(host, id);
    if (changed && after.person_id) refreshFace(host, pid);
  } else if (changed && after.person_id) {
    refreshFace(host, after.person_id as string);
  }
  if (typeof f.sameAs === 'string' && f.sameAs && f.sameAs !== f.nativeId && !f.isSelf) sameAccount(host, acc, id, f.sameAs);
  return id;
}

function sameAccount(host: PeopleHost, acc: AccountRow, id: string, nativeId: string): void {
  const other = hubId('idn', acc.network, nativeId);
  if (host.db.query('SELECT 1 FROM identity_same WHERE identity_id = ? AND same_as = ?').get(id, other)) return;
  host.db
    .query('INSERT INTO identity (id, network, native_id, seen_via, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (network, native_id) DO NOTHING')
    .run(other, acc.network, nativeId, acc.id, Date.now());
  host.db
    .query('INSERT INTO identity_same (identity_id, same_as, at) VALUES (?, ?, ?) ON CONFLICT (identity_id) DO UPDATE SET same_as = excluded.same_as, at = excluded.at')
    .run(id, other, Date.now());
  const of = (i: string) => query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(i)?.person_id;
  if (host.isSelf(id)) return;
  if (host.isSelf(other)) {
    host.selfIdentities.add(id);
    host.presenceNow.forget(id);
    host.dirty.identities.add(id);
    const pid = of(other);
    const was = of(id);
    if (pid && was && was !== pid) mergePersons(host, pid, was);
    else if (pid && !was) {
      host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(pid, id);
      preferences(host.db).movePerson(id, pid);
      host.dirty.persons.add(pid);
    }
    return;
  }
  const into = of(other) ?? ensurePerson(host, other);
  const from = of(id);
  if (from === into) return;
  if (from) return mergePersons(host, into, from);
  host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(into, id);
  preferences(host.db).movePerson(id, into);
  refreshFace(host, into);
  host.dirty.persons.add(into);
  host.dirty.identities.add(id);
  touchDirectsOf(host, into);
  host.personsChanged?.([into]);
}

function networkNotes(host: PeopleHost, id: string, f: P.IdentityFact): void {
  const r = query<TableRow<'identity', 'nickname' | 'net_nickname' | 'net_note' | 'person_id'>>(host.db, 'SELECT nickname, net_nickname, net_note, person_id FROM identity WHERE id = ?').get(id)!;
  if (typeof f.nickname === 'string' && f.nickname !== r.net_nickname) {
    const mine = r.nickname ?? '';
    host.db.query('UPDATE identity SET net_nickname = ? WHERE id = ?').run(f.nickname, id);
    if (mine !== f.nickname && (!mine || mine === (r.net_nickname ?? ''))) setIdentityNickname(host, id, f.nickname || null);
  }
  if (typeof f.note === 'string' && f.note !== r.net_note) {
    host.db.query('UPDATE identity SET net_note = ? WHERE id = ?').run(f.note, id);
    const pid = r.person_id ?? (f.note ? ensurePerson(host, id) : null);
    if (!pid) return;
    const mine = (query<TableRow<'person', 'note'>>(host.db, 'SELECT note FROM person WHERE id = ?').get(pid)?.note) ?? '';
    const theirs = f.note;
    if (mine === theirs) return;
    if (!mine || mine === (r.net_note ?? '') || (theirs && theirs.includes(mine))) updatePerson(host, pid as string, { note: theirs });
    else if (!theirs || mine.includes(theirs)) host.contactNotesOut?.(id, { note: mine });
    else {
      const joined = `${mine}\n\n${theirs}`;
      updatePerson(host, pid as string, { note: joined });
      host.contactNotesOut?.(id, { note: joined });
    }
  }
}

function linkSelf(host: PeopleHost, identityId: string, f: P.IdentityFact): void {
  let pid!: string;
  writeTx(host.db, () => {
    const self = query<TableRow<'person', 'id'>>(host.db, 'SELECT id FROM person WHERE is_self = 1').get();
    pid = self?.id as string;
    if (!pid) {
      pid = 'per_self';
      host.db.query('INSERT OR IGNORE INTO person (id, name, is_self, created_at) VALUES (?, ?, 1, ?)').run(pid, f.displayName ?? f.handle ?? 'You', Date.now());
    }
    host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(pid, identityId);
    preferences(host.db).movePerson(identityId, pid);
    refreshFace(host, pid);
  });
  host.dirty.persons.add(pid);
  host.dirty.identities.add(identityId);
}

export function ensurePerson(host: PeopleHost, identityId: string): string {
  const existing = query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(identityId)!.person_id;
  if (existing) return existing;
  const pid = 'per_' + identityId.slice(4);
  writeTx(host.db, () => {
    const r = query<TableRow<'identity', 'person_id' | 'nickname' | 'display_name' | 'handle' | 'native_id' | 'avatar_url'>>(host.db, 'SELECT person_id, nickname, display_name, handle, native_id, avatar_url FROM identity WHERE id = ?').get(identityId)!;
    if (r.person_id) return;
    host.db.query('INSERT OR IGNORE INTO person (id, name, avatar_url, created_at) VALUES (?, ?, ?, ?)').run(pid, shownName(r), r.avatar_url, Date.now());
    host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(pid, identityId);
    preferences(host.db).movePerson(identityId, pid);
    refreshFace(host, pid);
  });
  host.dirty.persons.add(pid);
  host.dirty.identities.add(identityId);
  touchDirectsOf(host, pid);
  host.personsChanged?.([pid]);
  return pid;
}

function lastTalked(host: PeopleHost, ids: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of ids) {
    const said = (host.db.query('SELECT MAX(ts) AS t FROM message WHERE author_id = ?').get(id) as Row | null)?.t ?? 0;
    const dm =
      (
        host.db
          .query(`SELECT MAX(c.last_message_at) AS t FROM participant p JOIN conversation c ON c.id = p.conversation_id WHERE p.identity_id = ? AND c.shape = 'direct'`)
          .get(id) as Row | null
      )?.t ?? 0;
    out.set(id, Math.max(said, dm));
  }
  return out;
}

function chooseFace(host: PeopleHost, ids: Row[]): Row {
  const talked = lastTalked(host, ids.map((i) => i.id as string));
  return [...ids].sort(
    (a, b) =>
      (talked.get(b.id as string) ?? 0) - (talked.get(a.id as string) ?? 0) ||
      Number(!a.avatar_url) - Number(!b.avatar_url) ||
      (b.updated_at ?? 0) - (a.updated_at ?? 0),
  )[0]!;
}

export function refreshFace(host: PeopleHost, pid: string, rechoose = false): void {
  const p = query<TableRow<'person', 'name' | 'avatar_url' | 'face_id' | 'face_pinned' | 'picture_identity_id' | 'name_identity_id' | 'name_field' | 'nickname' | 'manual' | 'name_source' | 'is_self'>>(host.db, 'SELECT name, avatar_url, face_id, face_pinned, picture_identity_id, name_identity_id, name_field, nickname, manual, name_source, is_self FROM person WHERE id = ?').get(pid);
  if (!p) return;
  const ids = query<TableRow<'identity', 'id' | 'nickname' | 'display_name' | 'handle' | 'native_id' | 'avatar_url' | 'updated_at'>>(host.db, 'SELECT id, nickname, display_name, handle, native_id, avatar_url, updated_at FROM identity WHERE person_id = ?').all(pid);
  if (!ids.length) return;
  const kept = ids.find((i) => i.id === p.face_id);
  const pinned = !!kept && !!p.face_pinned;
  const face = kept && (pinned || !rechoose) ? kept : chooseFace(host, ids);
  let avatar = (ids.find((i) => i.id === p.picture_identity_id)?.avatar_url ?? face.avatar_url) as string | null;
  if (!avatar) {
    const others = ids.filter((i) => i.avatar_url && i.id !== face.id);
    const talked = lastTalked(host, others.map((i) => i.id as string));
    avatar = others.sort((a, b) => (talked.get(b.id as string) ?? 0) - (talked.get(a.id as string) ?? 0))[0]?.avatar_url ?? null;
  }
  const several = ids.length > 1;
  const chosen = ids.find((i) => i.id === p.name_identity_id);
  const next = {
    name: (p.nickname as string | null) || (chosen && nameIn(chosen, p.name_field)) || shownName(face),
    avatar_url: avatar,
    face_id: face.id,
    face_pinned: pinned ? 1 : 0,
    manual: p.is_self ? p.manual : several ? 1 : 0,
    name_source: several ? 'merge' : 'network',
  };
  if ((Object.keys(next) as (keyof typeof next)[]).every((k) => p[k] === next[k])) return;
  host.db
    .query('UPDATE person SET name = ?, avatar_url = ?, face_id = ?, face_pinned = ?, manual = ?, name_source = ? WHERE id = ?')
    .run(next.name, next.avatar_url, next.face_id, next.face_pinned, next.manual, next.name_source, pid);
  host.dirty.persons.add(pid);
  if (!p.is_self && p.name !== next.name) touchDirectsOf(host, pid);
}

export function setPersonFace(host: PeopleHost, pid: string, identityId: string | null): boolean {
  const ok = writeTx(host.db, () => {
    if (identityId !== null && !host.db.query('SELECT 1 FROM identity WHERE id = ? AND person_id = ?').get(identityId, pid)) return false;
    host.db.query('UPDATE person SET face_id = COALESCE(?, face_id), face_pinned = ? WHERE id = ?').run(identityId, identityId ? 1 : 0, pid);
    if (identityId) host.db.query('UPDATE person SET picture_identity_id = NULL WHERE id = ? AND picture_identity_id = ?').run(pid, identityId);
    refreshFace(host, pid, identityId === null);
    return true;
  });
  if (!ok) return false;
  host.bumpPersonMerge();
  host.dirty.persons.add(pid);
  host.personsChanged?.([pid]);
  return true;
}

export function setPersonPicture(host: PeopleHost, pid: string, identityId: string | null): boolean {
  const ok = writeTx(host.db, () => {
    if (identityId !== null && !host.db.query('SELECT 1 FROM identity WHERE id = ? AND person_id = ?').get(identityId, pid)) return false;
    host.db.query('UPDATE person SET picture_identity_id = ? WHERE id = ?').run(identityId, pid);
    refreshFace(host, pid);
    return true;
  });
  if (!ok) return false;
  host.bumpPersonMerge();
  host.dirty.persons.add(pid);
  host.personsChanged?.([pid]);
  return true;
}

export function setPersonName(host: PeopleHost, pid: string, from: P.NameFrom | null): boolean {
  const ok = writeTx(host.db, () => {
    if (from) {
      const i = query<TableRow<'identity'>>(host.db, 'SELECT * FROM identity WHERE id = ? AND person_id = ?').get(from.identityId, pid);
      if (!i || !nameIn(i, from.field)) return false;
    }
    host.db.query('UPDATE person SET name_identity_id = ?, name_field = ?, nickname = NULL WHERE id = ?').run(from?.identityId ?? null, from?.field ?? null, pid);
    refreshFace(host, pid);
    return true;
  });
  if (!ok) return false;
  host.bumpPersonMerge();
  host.dirty.persons.add(pid);
  host.personsChanged?.([pid]);
  return true;
}

export function setPersonNickname(host: PeopleHost, pid: string, nickname: string | null): boolean {
  const ok = writeTx(host.db, () => {
    if (!host.db.query('SELECT 1 FROM person WHERE id = ?').get(pid)) return false;
    const text = nickname?.trim().slice(0, 200) || null;
    if (text) host.db.query('UPDATE person SET nickname = ?, name_identity_id = NULL, name_field = NULL WHERE id = ?').run(text, pid);
    else host.db.query('UPDATE person SET nickname = NULL WHERE id = ?').run(pid);
    refreshFace(host, pid);
    return true;
  });
  if (!ok) return false;
  host.bumpPersonMerge();
  host.dirty.persons.add(pid);
  host.personsChanged?.([pid]);
  return true;
}

export function setIdentityNickname(host: PeopleHost, identityId: string, nickname: string | null): boolean {
  const ok = writeTx(host.db, () => {
    const r = query<TableRow<'identity'>>(host.db, 'SELECT * FROM identity WHERE id = ?').get(identityId);
    if (!r) return false;
    const nick = nickname?.trim() || null;
    host.db.query('UPDATE identity SET nickname = ? WHERE id = ?').run(nick, identityId);
    if (r.person_id) refreshFace(host, r.person_id as string);
    return true;
  });
  if (!ok) return false;
  host.dirty.identities.add(identityId);
  return true;
}

export function releaseGoneSelf(host: PeopleHost): void {
  const self = query<TableRow<'person', 'id'>>(host.db, 'SELECT id FROM person WHERE is_self = 1').get()?.id;
  if (!self) return;
  const gone = (query<TableRow<'identity', 'id'>>(host.db, `SELECT id FROM identity WHERE person_id = ? AND network != 'email'`).all(self))
    .map((r) => r.id as string)
    .filter((id) => !host.selfIdentities.has(id));
  if (!gone.length) return;
  const seen = (id: string) =>
    !!host.db
      .query(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM participant WHERE identity_id = ?1) OR EXISTS (SELECT 1 FROM membership WHERE identity_id = ?1)
           OR EXISTS (SELECT 1 FROM message WHERE author_id = ?1)`,
      )
      .get(id);
  writeTx(host.db, () => {
    for (const id of gone) {
      host.db.query('UPDATE identity SET person_id = NULL WHERE id = ?').run(id);
      host.db.query('UPDATE person SET face_id = NULL, face_pinned = 0 WHERE id = ? AND face_id = ?').run(self, id);
      host.db.query('UPDATE person SET picture_identity_id = NULL WHERE id = ? AND picture_identity_id = ?').run(self, id);
      host.db.query('UPDATE person SET name_identity_id = NULL, name_field = NULL WHERE id = ? AND name_identity_id = ?').run(self, id);
      host.dirty.identities.add(id);
      if (seen(id)) ensurePerson(host, id);
    }
    refreshFace(host, self);
  });
  host.dirty.persons.add(self);
  touchDirectsOf(host, self);
  host.personsChanged?.([self]);
}

export function mergePersons(host: PeopleHost, intoId: string, fromId: string): void {
  if (intoId === fromId) return;
  const from = query<TableRow<'person', 'is_self'>>(host.db, 'SELECT is_self FROM person WHERE id = ?').get(fromId);
  if (from?.is_self) throw Object.assign(new Error('Cannot merge your own self person into another person'), { status: 409 });
  const into = query<TableRow<'person', 'id'>>(host.db, 'SELECT id FROM person WHERE id = ?').get(intoId);
  if (!into || !from) throw Object.assign(new Error('No such person'), { status: 404 });
  host.db
    .transaction(() => {
      host.db.query('UPDATE identity SET person_id = ? WHERE person_id = ?').run(intoId, fromId);
      preferences(host.db).movePerson(fromId, intoId);
      host.db.query(`UPDATE person SET manual = 1, name_source = 'merge', nickname = COALESCE(nickname, (SELECT nickname FROM person WHERE id = ?)) WHERE id = ?`).run(fromId, intoId);
      host.db.query(`UPDATE OR IGNORE chat_route SET chat_id = ? WHERE chat_id = ?`).run(`person:${intoId}`, `person:${fromId}`);
      host.db.query(`DELETE FROM chat_route WHERE chat_id = ?`).run(`person:${fromId}`);
      host.db.query(`UPDATE OR IGNORE folder_item SET item_id = ? WHERE item_kind = 'person' AND item_id = ?`).run(intoId, fromId);
      host.db.query(`DELETE FROM folder_item WHERE item_kind = 'person' AND item_id = ?`).run(fromId);
      host.db.query(`UPDATE OR IGNORE notify_rule SET target = ? WHERE scope = 'person' AND target = ?`).run(intoId, fromId);
      host.db.query(`DELETE FROM notify_rule WHERE scope = 'person' AND target = ?`).run(fromId);
      // Migrate manual time-zone pin and feedback ack if the merged-away person had one and the target does not.
      for (const metaKey of ['zone_pins', 'zone_ack'] as const) {
        const row = host.db.query('SELECT value FROM meta WHERE key = ?').get(metaKey) as { value: string } | null;
        if (!row) continue;
        try {
          const map = JSON.parse(row.value) as Record<string, unknown>;
          if (fromId in map) {
            if (!(intoId in map)) map[intoId] = map[fromId];
            delete map[fromId];
            host.db.query('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(map), metaKey);
          }
        } catch {
          // ignore malformed meta JSON
        }
      }
      host.db.query('DELETE FROM person WHERE id = ?').run(fromId);
      refreshFace(host, intoId);
    })
    .immediate();
  host.dirty.persons.add(intoId);
  host.bumpGraph();
  host.bumpPersonMerge();
  host.dirty.removed.push({ t: 'person.removed', id: fromId });
  for (const r of query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id = ?').all(intoId)) host.dirty.identities.add(r.id);
  touchDirectsOf(host, intoId);
  host.personsChanged?.([intoId]);
}

export function snapshotPersonsForMerge(host: PeopleHost, sideIds: readonly string[]): MergeSnapshot {
  const personIds = new Set<string>();
  const identIds = new Set<string>();
  for (const id of sideIds) {
    if (id.startsWith('per_')) personIds.add(id);
    else identIds.add(id);
  }
  if (identIds.size) {
    const rows = query<TableRow<'identity', 'id' | 'person_id'>>(host.db, 'SELECT id, person_id FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...identIds]));
    for (const r of rows) if (r.person_id) personIds.add(r.person_id as string);
  }
  const pList = [...personIds];
  const pJson = JSON.stringify(pList);
  const iJson = JSON.stringify([...identIds]);
  const identities = (
    pList.length && identIds.size
      ? query<TableRow<'identity', 'id' | 'person_id'>>(host.db, 'SELECT id, person_id FROM identity WHERE person_id IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))').all(pJson, iJson)
      : pList.length
        ? query<TableRow<'identity', 'id' | 'person_id'>>(host.db, 'SELECT id, person_id FROM identity WHERE person_id IN (SELECT value FROM json_each(?))').all(pJson)
        : identIds.size
          ? query<TableRow<'identity', 'id' | 'person_id'>>(host.db, 'SELECT id, person_id FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(iJson)
          : []
  );
  const persons = pList.length ? query<TableRow<'person'>>(host.db, 'SELECT * FROM person WHERE id IN (SELECT value FROM json_each(?))').all(pJson) : [];
  const chatIds = JSON.stringify(pList.map((id) => `person:${id}`));
  const chatRoutes = pList.length ? query<TableRow<'chat_route'>>(host.db, 'SELECT * FROM chat_route WHERE chat_id IN (SELECT value FROM json_each(?))').all(chatIds) : [];
  const folderItems = pList.length ? query<TableRow<'folder_item'>>(host.db, `SELECT * FROM folder_item WHERE item_kind = 'person' AND item_id IN (SELECT value FROM json_each(?))`).all(pJson) : [];
  const notifyRules = pList.length ? query<TableRow<'notify_rule'>>(host.db, `SELECT * FROM notify_rule WHERE scope = 'person' AND target IN (SELECT value FROM json_each(?))`).all(pJson) : [];
  return { persons, identities, chatRoutes, folderItems, notifyRules };
}

export function restoreMergeSnapshot(host: PeopleHost, snap: MergeSnapshot, createdPersonIds: readonly string[], mergedIntoIds: readonly string[]): void {
  const existingPersonIds = new Set(snap.persons.map((p) => p.id as string));
  const snapIdentIds = new Set(snap.identities.map((i) => i.id));
  const toDelete = [...new Set(createdPersonIds.filter((id) => !existingPersonIds.has(id)))];
  const allowed = new Set([...existingPersonIds, ...toDelete, ...mergedIntoIds]);
  if (snap.identities.length) {
    const cur = query<TableRow<'identity', 'id' | 'person_id'>>(host.db, 'SELECT id, person_id FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...snapIdentIds]));
    for (const r of cur) {
      if (r.person_id && !allowed.has(r.person_id)) {
        throw Object.assign(new Error('Undo the later merge involving this person first'), { status: 409 });
      }
    }
  }
  if (toDelete.length) {
    const strangers = query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(toDelete));
    if (strangers.some((r) => !snapIdentIds.has(r.id))) {
      throw Object.assign(new Error('Undo the later merge involving this person first'), { status: 409 });
    }
  }
  const allPersonIds = [...new Set([...existingPersonIds, ...toDelete])];
  const removedNow: string[] = [];
  host.db
    .transaction(() => {
      for (const id of toDelete) {
        if (host.db.query('SELECT 1 FROM person WHERE id = ?').get(id)) removedNow.push(id);
      }
      const previous = new Map(query<TableRow<'identity', 'id' | 'person_id'>>(host.db,
        'SELECT id, person_id FROM identity WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify([...snapIdentIds])).map((r) => [r.id, r.person_id]));
      const detach = host.db.query('UPDATE identity SET person_id = NULL WHERE id = ?');
      for (const i of snap.identities) detach.run(i.id);
      if (allPersonIds.length) {
        const allJson = JSON.stringify(allPersonIds);
        const chatJson = JSON.stringify(allPersonIds.map((id) => `person:${id}`));
        host.db.query('DELETE FROM chat_route WHERE chat_id IN (SELECT value FROM json_each(?))').run(chatJson);
        host.db.query(`DELETE FROM folder_item WHERE item_kind = 'person' AND item_id IN (SELECT value FROM json_each(?))`).run(allJson);
        host.db.query(`DELETE FROM notify_rule WHERE scope = 'person' AND target IN (SELECT value FROM json_each(?))`).run(allJson);
      }
      const delPerson = host.db.query('DELETE FROM person WHERE id = ?');
      for (const id of toDelete) delPerson.run(id);
      for (const p of snap.persons) {
        const cols = Object.keys(p) as (keyof typeof p)[];
        host.db.query(`INSERT OR REPLACE INTO person (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => p[c]));
      }
      const attach = host.db.query('UPDATE identity SET person_id = ? WHERE id = ?');
      for (const i of snap.identities) attach.run(i.person_id, i.id);
      // One temporary person may split back into several people, including unlinked identities.
      // Route each observation by its author before discarding the temporary person's exclusions.
      const moves = new Map<string, Set<string>>();
      for (const i of snap.identities) {
        const old = previous.get(i.id) ?? i.id;
        const target = i.person_id ?? i.id;
        if (old === target) continue;
        if (!moves.has(old)) moves.set(old, new Set());
        moves.get(old)!.add(target);
      }
      const model = preferences(host.db);
      for (const [old, targets] of moves) for (const target of targets) model.movePerson(old, target, true);
      for (const id of toDelete) model.removePersonExclusions(id);
      for (const r of snap.chatRoutes) {
        host.db.query('INSERT OR REPLACE INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, ?)').run(r.chat_id, r.conversation_id, r.account_id, r.set_at);
      }
      for (const f of snap.folderItems) {
        if (host.db.query('SELECT 1 FROM folder WHERE id = ?').get(f.folder_id)) {
          host.db.query('INSERT OR REPLACE INTO folder_item (folder_id, item_kind, item_id, position) VALUES (?, ?, ?, ?)').run(f.folder_id, f.item_kind, f.item_id, f.position);
        }
      }
      for (const n of snap.notifyRules) {
        host.db.query('INSERT OR REPLACE INTO notify_rule (id, scope, target, level, created_at) VALUES (?, ?, ?, ?, ?)').run(n.id, n.scope, n.target, n.level, n.created_at);
      }
    })
    .immediate();
  for (const id of removedNow) host.dirty.removed.push({ t: 'person.removed', id });
  for (const p of snap.persons) {
    host.dirty.persons.add(p.id as string);
    touchDirectsOf(host, p.id as string);
  }
  for (const i of snap.identities) host.dirty.identities.add(i.id);
  host.bumpPersonMerge();
  if (allPersonIds.length) host.personsChanged?.(allPersonIds);
}

/** Detach an identity into its own person again inside an atomic immediate transaction. */
export function splitIdentity(host: PeopleHost, identityId: string): string | undefined {
  let oldId: string | null = null;
  let newPid: string | undefined;
  let removedOld = false;
  let keptOld = false;

  host.db
    .transaction(() => {
      const r = query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(identityId);
      if (!r?.person_id) return;
      const old = r.person_id as string;
      oldId = old;
      host.db.query('UPDATE identity SET person_id = NULL WHERE id = ?').run(identityId);
      host.db.query('UPDATE person SET picture_identity_id = NULL WHERE id = ? AND picture_identity_id = ?').run(old, identityId);
      host.db.query('UPDATE person SET name_identity_id = NULL, name_field = NULL WHERE id = ? AND name_identity_id = ?').run(old, identityId);
      const left = (host.db.query('SELECT COUNT(*) AS n FROM identity WHERE person_id = ?').get(old) as Row).n as number;
      const natural = 'per_' + identityId.slice(4);
      let pid: string;
      if (natural === old && left) {
        const i = query<TableRow<'identity', 'nickname' | 'display_name' | 'handle' | 'native_id' | 'avatar_url'>>(host.db, 'SELECT nickname, display_name, handle, native_id, avatar_url FROM identity WHERE id = ?').get(identityId)!;
        pid = randomId('per');
        host.db.query('INSERT INTO person (id, name, avatar_url, created_at) VALUES (?, ?, ?, ?)').run(pid, shownName(i), i.avatar_url, Date.now());
        host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(pid, identityId);
        refreshFace(host, pid);
      } else {
        if (natural === old) host.db.query('DELETE FROM person WHERE id = ?').run(old);
        const i = query<TableRow<'identity', 'nickname' | 'display_name' | 'handle' | 'native_id' | 'avatar_url'>>(host.db, 'SELECT nickname, display_name, handle, native_id, avatar_url FROM identity WHERE id = ?').get(identityId)!;
        pid = natural;
        host.db.query('INSERT OR IGNORE INTO person (id, name, avatar_url, created_at) VALUES (?, ?, ?, ?)').run(pid, shownName(i), i.avatar_url, Date.now());
        host.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(pid, identityId);
        refreshFace(host, pid);
      }
      if (!left && natural !== old) {
        host.db.query('DELETE FROM person WHERE id = ?').run(old);
        removedOld = true;
      } else if (left) {
        refreshFace(host, old);
        keptOld = true;
      }
      preferences(host.db).movePerson(old, pid, !!left);
      newPid = pid;
    })
    .immediate();

  if (!newPid || !oldId) return undefined;
  host.dirty.identities.add(identityId);
  if (removedOld) host.dirty.removed.push({ t: 'person.removed', id: oldId });
  else if (keptOld) host.dirty.persons.add(oldId);
  host.dirty.persons.add(newPid);
  host.bumpPersonMerge();
  touchDirectsOf(host, newPid);
  touchDirectsOf(host, oldId);
  host.personsChanged?.([newPid, oldId]);
  return newPid;
}

export function updatePerson(host: PeopleHost, id: string, patch: { name?: string; note?: string }): void {
  writeTx(host.db, () => {
    if (patch.name !== undefined) {
      const face = query<TableRow<'identity'>>(host.db, 'SELECT * FROM identity WHERE person_id = ?').all(id).find((i) => shownName(i) === patch.name);
      if (face) {
        host.db.query('UPDATE person SET face_id = ? WHERE id = ?').run(face.id, id);
        refreshFace(host, id);
      } else {
        host.db.query(`UPDATE person SET name = ?, manual = 1, name_source = 'merge' WHERE id = ?`).run(patch.name, id);
      }
    }
    if (patch.note !== undefined) host.db.query('UPDATE person SET note = ? WHERE id = ?').run(patch.note, id);
  });
  if (patch.name !== undefined) host.bumpPersonMerge();
  host.dirty.persons.add(id);
}

function touchDirectsOf(host: PeopleHost, personId: string): void {
  const rows = host.db
    .query(`SELECT DISTINCT p.conversation_id AS id FROM participant p JOIN identity i ON i.id = p.identity_id JOIN conversation c ON c.id = p.conversation_id WHERE i.person_id = ? AND c.shape = 'direct'`)
    .all(personId) as Row[];
  for (const r of rows) host.dirty.conversations.add(r.id as string);
}

// ------------------------------------------------------------ views & profiles

export function identityView(host: PeopleHost, r: Row): P.IdentityView {
  return {
    id: r.id,
    network: r.network,
    nativeId: r.native_id,
    handle: r.handle,
    displayName: r.display_name,
    avatar: host.media(r.avatar_url, r.seen_via),
    isBot: !!r.is_bot,
    personId: r.person_id,
    ...(r.nickname ? { nickname: r.nickname } : {}),
    ...(r.status ? { status: json<NonNullable<P.IdentityView['status']>>(r.status, { at: 0 }) } : {}),
  };
}

export function identitiesByIds(host: PeopleHost, ids: Iterable<string>): P.IdentityView[] {
  const list = [...new Set(ids)].filter(Boolean);
  if (!list.length) return [];
  const rows = query<TableRow<'identity'>>(host.db, `SELECT * FROM identity WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(list));
  return rows.map((r) => identityView(host, r));
}

export function personPicture(host: PeopleHost, personId: string, url: string | null | undefined): string | null {
  if (!url) return null;
  const rows = query<{ via: string; url: TableRow<'identity'>['avatar_url'] }>(host.db,
    `SELECT i.seen_via AS via, i.avatar_url AS url FROM identity i JOIN account a ON a.id = i.seen_via WHERE i.person_id = ?`,
  ).all(personId);
  return host.media(url, pickVia(rows, url));
}

export function personView(host: PeopleHost, r: Row, identityIds?: string[], vias?: Map<string, { via: string; url: string | null }[]>): P.PersonView {
  const ids = identityIds ?? query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id = ?').all(r.id).map((x) => x.id);
  const avatar = !r.avatar_url ? null : vias ? host.media(r.avatar_url, pickVia(vias.get(r.id as string), r.avatar_url as string)) : personPicture(host, r.id as string, r.avatar_url as string);
  return {
    id: r.id,
    name: r.name,
    avatar,
    starred: false,
    isSelf: !!r.is_self,
    identityIds: ids,
    nameSource: (r.name_source ?? 'network') as P.NameSource,
    ...(ids.length > 1 && r.face_id ? { faceId: r.face_id } : {}),
    ...(ids.length > 1 && r.face_pinned ? { facePinned: true } : {}),
    ...(ids.length > 1 && r.picture_identity_id ? { pictureIdentityId: r.picture_identity_id } : {}),
    ...(r.name_identity_id && r.name_field ? { nameFrom: { identityId: r.name_identity_id, field: r.name_field } } : {}),
    ...(r.nickname ? { nickname: r.nickname } : {}),
  };
}

export function identityLabel(host: PeopleHost, identityId: string | null): string | null {
  if (!identityId) return null;
  const r = host.db
    .query('SELECT i.nickname, i.display_name, i.handle, p.name AS person FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.id = ?')
    .get(identityId) as Row | null;
  return r ? (r.person ?? (r.nickname || r.display_name || r.handle) ?? null) : null;
}

export function profile(host: PeopleHost, ref: { personId?: string; identityId?: string }): P.ProfileView | null {
  const person = ref.personId ? query<TableRow<'person'>>(host.db, 'SELECT * FROM person WHERE id = ?').get(ref.personId) : null;
  const ids = person
    ? query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id = ?').all(person.id).map((r) => r.id)
    : ref.identityId && host.db.query('SELECT 1 FROM identity WHERE id = ?').get(ref.identityId)
      ? [ref.identityId]
      : [];
  if (!ids.length && !person) return null;
  const idsJson = JSON.stringify(ids);
  // Start with their authorship and memberships, not the whole conversation directory. Count the
  // full span before taking the top 100, including messages from chats they have since left.
  const convs = new Map<string, { id: string; messages: number; lastTs: number | null }>();
  let totalMessages = 0;
  let firstSeenTs: number | null = null;
  const authored = host.db.query(
    `SELECT conversation_id AS id, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
     FROM message WHERE author_id IN (SELECT value FROM json_each(?)) AND deleted = 0 GROUP BY conversation_id`,
  ).all(idsJson) as Row[];
  for (const r of authored) {
    totalMessages += r.n;
    firstSeenTs = Math.min(firstSeenTs ?? r.first, r.first);
    convs.set(r.id, { id: r.id, messages: r.n, lastTs: r.last });
  }
  const memberships = host.db.query(
    `SELECT DISTINCT c.id, c.shape FROM participant p JOIN conversation c ON c.id = p.conversation_id
     WHERE p.identity_id IN (SELECT value FROM json_each(?))`,
  ).all(idsJson) as Row[];
  for (const { id } of memberships) if (!convs.has(id)) convs.set(id, { id, messages: 0, lastTs: null });

  // One ordered index range per author or DM. With IN, SQLite sorts all of an author's history for
  // each LIMIT. Keep separate allowances for DMs, group messages and calls.
  const newest = (direct: boolean) => {
    const q = host.db.query(
      `SELECT m.* FROM message m CROSS JOIN conversation c ON c.id = m.conversation_id
       WHERE m.author_id = ? AND m.deleted = 0 AND m.kind != 'call' AND c.shape ${direct ? '=' : '!='} 'direct' ORDER BY m.ts DESC, m.id DESC LIMIT 15`,
    );
    return newestMessages(ids, 15, (id) => q.all(id) as Row[]);
  };
  // Their calls anywhere, plus incoming calls in their DMs. A call can be in both sets.
  const byAuthor = host.db.query("SELECT * FROM message WHERE author_id = ? AND kind = 'call' AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT 15");
  // The general timeline index also matches this order, but would scan every message in a DM without calls.
  const byChat = host.db.query("SELECT * FROM message INDEXED BY message_call_conv WHERE conversation_id = ? AND kind = 'call' AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT 15");
  const directs = memberships.filter((c) => c.shape === 'direct').map((c) => c.id);
  const calls = [
    ...newestMessages(ids, 15, (id) => byAuthor.all(id) as Row[]),
    ...newestMessages(directs, 15, (id) => byChat.all(id) as Row[]),
  ];
  const latestCalls = [...new Map(calls.map((m) => [m.id, m])).values()].sort((a, b) => b.ts - a.ts).slice(0, 15);
  const recent = host.messageViews([...newest(true), ...newest(false), ...latestCalls].sort((a, b) => b.ts - a.ts));
  return {
    personId: person?.id ?? (query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(ids[0] ?? '')?.person_id ?? null),
    note: person?.note ?? null,
    identityIds: ids,
    identities: identitiesByIds(host, ids),
    conversations: [...convs.values()].sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0)).slice(0, 100),
    recent,
    mentioned: host.identitiesOf(recent),
    totalMessages,
    firstSeenTs,
    abouts: [],
    ...(host.recordsMembers() ? { memberOf: host.memberOf(ids) } : {}),
  };
}

export function mergeCandidates(host: PeopleHost, q: string, exceptId: string | null, limit = 12): { persons: P.PersonView[]; identities: P.IdentityView[] } {
  const needle = q.trim();
  if (!needle) return { persons: [], identities: [] };
  const like = `%${likeEscape(needle)}%`;
  const persons = host.db
    .query(
      `SELECT p.* FROM person p WHERE p.is_self = 0 AND p.id != ?2 AND (p.name LIKE ?1 ESCAPE '\\' OR EXISTS (SELECT 1 FROM identity i WHERE i.person_id = p.id
         AND (i.nickname LIKE ?1 ESCAPE '\\' OR i.display_name LIKE ?1 ESCAPE '\\' OR i.handle LIKE ?1 ESCAPE '\\' OR i.native_id LIKE ?1 ESCAPE '\\')))
       ORDER BY p.name LIMIT ?3`,
    )
    .all(like, exceptId ?? '', limit) as Row[];
  const loose = host.db
    .query(
      `SELECT i.* FROM identity i WHERE i.person_id IS NULL AND i.is_bot = 0 AND i.network NOT IN ('t3', 'calendar')
         AND i.id != ?2 AND NOT EXISTS (SELECT 1 FROM account a WHERE a.self_identity = i.id)
         AND (i.nickname LIKE ?1 ESCAPE '\\' OR i.display_name LIKE ?1 ESCAPE '\\' OR i.handle LIKE ?1 ESCAPE '\\' OR i.native_id LIKE ?1 ESCAPE '\\')
       ORDER BY COALESCE(i.nickname, i.display_name, i.handle, i.native_id) LIMIT ?3`,
    )
    .all(like, exceptId ?? '', limit) as Row[];
  const views = persons.map((p) => personView(host, p));
  return { persons: views, identities: [...identitiesByIds(host, views.flatMap((p) => p.identityIds)), ...loose.map((r) => identityView(host, r))] };
}

function communityOf(host: PeopleHost, convId: string, memo: Map<string, string | null>): string | null {
  if (memo.has(convId)) return memo.get(convId)!;
  memo.set(convId, null);
  const c = query<TableRow<'conversation', 'parent_id'>>(host.db, 'SELECT parent_id FROM conversation WHERE id = ?').get(convId);
  let out: string | null = null;
  if (c?.parent_id) out = communityOf(host, c.parent_id as string, memo);
  else {
    let frontier = query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'conversation' AND child_id = ?`).all(convId).map((r) => r.parent_id);
    for (let depth = 0; frontier.length && !out && depth < 6; depth++) {
      const next: string[] = [];
      for (const sid of frontier) {
        const sp = query<TableRow<'space', 'kind'>>(host.db, 'SELECT kind FROM space WHERE id = ?').get(sid);
        if (sp?.kind === 'community') {
          out = sid;
          break;
        }
        next.push(...(query<TableRow<'space_edge', 'parent_id'>>(host.db, `SELECT parent_id FROM space_edge WHERE child_kind = 'space' AND child_id = ?`).all(sid)).map((r) => r.parent_id));
      }
      frontier = next;
    }
  }
  memo.set(convId, out);
  return out;
}

function channelInput(host: PeopleHost, convId: string, authored: number): ChannelInput | null {
  const c = query<TableRow<'conversation', 'network' | 'native_id'>>(host.db, 'SELECT network, native_id FROM conversation WHERE id = ?').get(convId);
  if (!c) return null;
  const s = host.db.query('SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM message WHERE conversation_id = ?').get(convId) as Row;
  let bins: number[] = [];
  if (c.network === 'discord' && s.n > 0) {
    const key = `${convId}:${s.n}:${s.hi}`;
    bins = host.binCache.get(key) ?? [];
    if (!bins.length) {
      const { count, width } = binsFor(s.lo, s.hi);
      bins = new Array(count).fill(0);
      for (const r of host.db.query('SELECT MIN(?, CAST((ts - ?) / ? AS INTEGER)) AS b, COUNT(*) AS n FROM message WHERE conversation_id = ? GROUP BY b').all(count - 1, s.lo, width, convId) as Row[]) {
        bins[r.b] = r.n;
      }
      if (host.binCache.size > 5000) host.binCache.clear();
      host.binCache.set(key, bins);
    }
  }
  return { network: c.network as P.Network, nativeId: c.native_id, captured: s.n, oldest: s.lo ?? null, newest: s.hi ?? null, bins, authored };
}

export function messageActivity(host: PeopleHost, ref: { personId?: string; identityId?: string }, onlySpace?: string, now = Date.now()): P.ActivityView | null {
  const ids = ref.personId
    ? query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id = ?').all(ref.personId).map((r) => r.id)
    : ref.identityId && host.db.query('SELECT 1 FROM identity WHERE id = ?').get(ref.identityId)
      ? [ref.identityId]
      : [];
  if (!ids.length) return ref.personId && host.db.query('SELECT 1 FROM person WHERE id = ?').get(ref.personId) ? { spaces: [] } : null;
  const idsJson = JSON.stringify(ids);
  const roots = new Map<string, string | null>();
  const bySpace = new Map<string, Map<string, number>>();
  for (const r of host.db.query(`SELECT conversation_id AS c, COUNT(*) AS n, MIN(ts) AS first FROM message WHERE author_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`).all(idsJson) as Row[]) {
    const sid = communityOf(host, r.c as string, roots);
    if (!sid || (onlySpace && sid !== onlySpace)) continue;
    const m = bySpace.get(sid) ?? new Map<string, number>();
    m.set(r.c as string, r.n as number);
    bySpace.set(sid, m);
  }
  if (onlySpace && !bySpace.has(onlySpace) && host.db.query(`SELECT 1 FROM space WHERE id = ? AND kind = 'community'`).get(onlySpace)) bySpace.set(onlySpace, new Map());
  const made = (query<TableRow<'identity', 'native_id'>>(host.db, `SELECT native_id FROM identity WHERE id IN (SELECT value FROM json_each(?)) AND network = 'discord'`).all(idsJson))
    .map((r) => snowflakeTime(r.native_id, now))
    .filter((t): t is number => t !== null);
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const spaces: P.MessageCountEstimate[] = [];
  for (const [sid, authored] of [...bySpace].sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, 20)) {
    const network = query<TableRow<'space', 'network'>>(host.db, 'SELECT network FROM space WHERE id = ?').get(sid)!.network as P.Network;
    const channels = host
      .conversationsUnder([sid])
      .slice(0, 2000)
      .map((cid) => channelInput(host, cid, authored.get(cid) ?? 0))
      .filter((c): c is ChannelInput => !!c);
    let from = made.length ? Math.min(...made) : null;
    if (host.recordsMembers()) {
      const j = host.db.query(`SELECT MIN(joined_at) AS at FROM membership WHERE space_id = ? AND identity_id IN (SELECT value FROM json_each(?))`).get(sid, idsJson) as Row;
      const first = Math.min(...channels.filter((c) => c.authored && c.oldest !== null).map((c) => c.oldest!));
      if (j.at != null && j.at <= first) from = Math.max(from ?? j.at, j.at);
    }
    const newest = channels.reduce((t, c) => Math.max(t, c.newest ?? 0), 0);
    spaces.push({ spaceId: sid, ...estimateMessages(channels, { from, now }), asOf: newest || null, networks: [network] });
  }
  return { spaces };
}

export function activityChart(host: PeopleHost, ref: { personId?: string; identityId?: string }, days: number, zone: Zone, now = Date.now()): P.ActivityChartView | null {
  const person = ref.personId ? query<TableRow<'person', 'id' | 'is_self'>>(host.db, 'SELECT id, is_self FROM person WHERE id = ?').get(ref.personId) : null;
  if (ref.personId && !person) return null;
  const ids = person
    ? query<TableRow<'identity', 'id'>>(host.db, 'SELECT id FROM identity WHERE person_id = ?').all(person.id).map((r) => r.id)
    : ref.identityId && host.db.query('SELECT 1 FROM identity WHERE id = ?').get(ref.identityId)
      ? [ref.identityId]
      : [];
  if (!person && !ids.length) return null;
  const own = (host.db.query('SELECT i.id FROM person p CROSS JOIN identity i ON i.person_id = p.id WHERE p.is_self = 1 ORDER BY i.id').all() as Row[]).map((r) => r.id as string);
  const selves = [...new Set([...host.selfIdentities, ...own])];
  const self = !!person?.is_self || ids.some((id) => selves.includes(id));
  return buildActivityChart(host.db, { ids, selfIds: self ? [] : selves, days, zone, now, presence: host.logsPresence(), statuses: host.logsStatuses() });
}

// ------------------------------------------------------------ People search index

const PEOPLE_SQL = `SELECT i.*, p.name AS person_name, p.note, p.starred, p.is_self,
  (SELECT group_concat(json_extract(c.old, '$'), char(31)) FROM change_log c WHERE c.target_kind = 'identity' AND c.target_id = i.id AND c.field IN ('displayName', 'handle')) AS past,
  (SELECT group_concat(json_extract(a.data, '$.bio'), char(31)) FROM about a WHERE a.target_id = i.id) AS bio
FROM identity i LEFT JOIN person p ON p.id = i.person_id`;

/** Incremental in-memory index for people search (`findPeople`, `loadPeopleSteps`, `peopleChanges`). */
export class PeopleIndex {
  private people: Map<string, { r: Row; hay: string; names: string }> | null = null;
  private postedCache = new Map<string, { n: number; at: number }>();
  private peopleForReader: Set<string> | null = null;
  private peopleHanded = new Set<string>();

  constructor(private readonly host: PeopleHost) {}

  private entry(r: Row) {
    const names = fold([r.display_name, r.handle, r.nickname, r.net_nickname, r.person_name, r.past].filter(Boolean).join('\u001f'));
    const hay = [r.net_note, statusText(r.status), r.note, r.bio]
      .filter(Boolean)
      .map((x) => fold(String(x)))
      .join('\u001f');
    return { r, names, hay: names + '\u001f' + hay };
  }

  private takeDirty(): string[] {
    if (this.host.reader) {
      const ids = [...this.peopleHanded];
      this.peopleHanded.clear();
      return ids;
    }
    const dirty = query<TableRow<'people_dirty', 'id'>>(this.host.db, 'SELECT id FROM people_dirty').all().map((r) => r.id);
    if (!dirty.length) return dirty;
    this.host.db.query('DELETE FROM people_dirty WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(dirty));
    if (this.peopleForReader) for (const id of dirty) this.peopleForReader.add(id);
    return dirty;
  }

  private list(): Map<string, { r: Row; hay: string; names: string }> {
    if (!this.people) whole(this.loadSteps());
    const dirty = this.takeDirty();
    if (dirty.length) {
      const one = this.host.db.query(`${PEOPLE_SQL} WHERE i.id = ?`);
      for (const id of dirty) {
        const r = one.get(id) as Row | null;
        if (r) this.people!.set(id, this.entry(r));
        else this.people!.delete(id);
      }
    }
    return this.people!;
  }

  changes(): string[] {
    this.peopleForReader ??= new Set();
    if (this.people) this.list();
    else this.takeDirty();
    const out = [...this.peopleForReader];
    this.peopleForReader.clear();
    return out;
  }

  changed(ids: string[]): void {
    for (const id of ids) this.peopleHanded.add(id);
  }

  *loadSteps(): Generator<number, void> {
    if (this.people) return;
    this.takeDirty();
    const list = new Map<string, { r: Row; hay: string; names: string }>();
    const page = this.host.db.query(`${PEOPLE_SQL} WHERE i.rowid > ? ORDER BY i.rowid LIMIT 2000`.replace('SELECT i.*', 'SELECT i.rowid AS rid, i.*'));
    for (let after = 0; ; ) {
      const rows = page.all(after) as Row[];
      for (const r of rows) list.set(r.id as string, this.entry(r));
      if (rows.length < 2000) break;
      after = rows[rows.length - 1]!.rid;
      yield rows.length;
    }
    this.people ??= list;
  }

  /** A picker binds a person across networks. Free text matches names and aliases, never bios or notes. */
  identitiesNamed(name: string): string[] {
    if (name.toLowerCase() === 'me') return [...this.host.selfIdentities];
    if (name.startsWith('idn_')) return [name];
    if (name.startsWith('per_')) return query<TableRow<'identity', 'id'>>(this.host.db, 'SELECT id FROM identity WHERE person_id = ?').all(name).map((r) => r.id);
    const needle = fold(name).trim();
    if (!needle) return [];
    const ids: string[] = [];
    for (const { r, names } of this.list().values()) if (names.includes(needle) || r.native_id === name) ids.push(r.id);
    return ids;
  }

  find(needle: string, limit = 12): P.PersonHit[] {
    const words = [...new Set(fold(needle).split(/\s+/).filter(Boolean))];
    if (!words.length) return [];
    const list = this.list();
    const rows: Row[] = [];
    for (const e of list.values()) if (!e.r.is_self && words.every((w) => e.hay.includes(w))) rows.push(e.r);
    if (!rows.length) return [];
    rows.sort((a, b) => Number(!a.person_id) - Number(!b.person_id));
    rows.length = Math.min(rows.length, 2000);

    const scored: { r: Row; score: number; match: string | null }[] = [];
    for (const r of rows) {
      if (this.host.isSelf(r.id as string)) continue;
      const shown: string = r.person_name ?? shownName(r);
      const splitList = (s: string | null) => (s ? s.split('\u001f').filter(Boolean) : []);
      const fields: [string | null, number, string | null][] = [
        [shown, 100, null],
        [r.display_name, 90, r.display_name],
        [r.handle, 85, r.handle],
        [r.nickname, 80, r.nickname],
        [r.net_nickname, 80, r.net_nickname],
        ...splitList(r.past).map((n): [string, number, string] => [n, 60, `was ${n}`]),
        [r.note, 45, r.note && `Note: ${r.note}`],
        [r.net_note, 45, r.net_note && `Note: ${r.net_note}`],
        [statusText(r.status), 30, statusText(r.status)],
        ...splitList(r.bio).map((b): [string, number, string] => [b, 30, b]),
      ];
      let score = 0;
      let match: [number, string] | null = null;
      let every = true;
      for (const w of words) {
        let best = 0;
        for (const [text, weight, label] of fields) {
          const s = weight * nameScore(text, w);
          if (s > best) best = s;
          if (s > 0 && label && label !== shown && !nameScore(shown, w) && (!match || s > match[0])) match = [s, label];
        }
        if (!best) {
          every = false;
          break;
        }
        score += best;
      }
      const wholeScore = words.length > 1 ? 50 * nameScore(shown, words.join(' ')) : 0;
      if (every) scored.push({ r, score: score + wholeScore, match: match && markSnippet(match[1].replace(/\s+/g, ' '), words, 20, 80) });
    }
    scored.sort((a, b) => b.score - a.score);

    const top = scored.slice(0, limit * 4);
    const posted = this.host.db.query('SELECT COUNT(*) AS n FROM (SELECT 1 FROM message WHERE author_id = ? LIMIT 1000)');
    const now = Date.now();
    for (const s of top) {
      let c = this.postedCache.get(s.r.id as string);
      if (!c || now - c.at > 3_600_000) {
        if (this.postedCache.size >= 4000) {
          let drop = 1000;
          for (const pk of this.postedCache.keys()) {
            this.postedCache.delete(pk);
            if (--drop <= 0) break;
          }
        }
        this.postedCache.set(s.r.id as string, (c = { n: (posted.get(s.r.id) as Row).n as number, at: now }));
      }
      const n = c.n;
      s.score += (s.r.person_id ? 40 : 0) + (s.r.starred ? 30 : 0) + 6 * Math.log10(1 + n);
    }
    top.sort((a, b) => b.score - a.score);
    const seen = new Set<string>();
    const out: P.PersonHit[] = [];
    for (const s of top) {
      const key = (s.r.person_id ?? s.r.id) as string;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: s.r.id as string, match: s.match });
      if (out.length === limit) break;
    }
    return out;
  }
}
