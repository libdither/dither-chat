/** Triage pending/pruning queue, bootstrap assembly and dirty flush. */
import type * as P from '@dither-chat/protocol';
import { addSystemIdentities, addOriginals } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { pendingLinks, requestViews } from '../add.ts';
import { postAuthors } from '../feed.ts';
import type { TableRow } from './rows.generated.ts';
import { query, edgeView } from './shared.ts';
import type { Store } from '../store.ts';

type SyncHost = Pick<Store,
  | 'account' | 'accountView' | 'accounts' | 'accountsManager' | 'allArchives' | 'assembleConversation'
  | 'bumpGraph' | 'categories' | 'categoryProvider' | 'conversationView' | 'conversationViews' | 'db'
  | 'dirty' | 'edgesOfSpace' | 'folders' | 'identitiesByIds' | 'identitiesOf' | 'identityView'
  | 'isSelf' | 'messageViews' | 'personView' | 'placeCategories' | 'placePrefs' | 'presenceNow'
  | 'quoteTargets' | 'reactionUsage' | 'rules' | 'selfIdentities' | 'spaceView' | 'threadPartsOf'
>;

// ------------------------------------------------------------ triage queue & pruning

export function pendTriage(host: SyncHost, id: string, at: number): void {
  host.db.query('INSERT INTO triage_pending (message_id, at) VALUES (?, ?)').run(id, at);
}

export function triageDone(host: SyncHost, id: string): void {
  host.db.query('DELETE FROM triage_pending WHERE message_id = ?').run(id);
}

export function takePendingTriage(host: SyncHost, since: number): string[] {
  return host.db
    .transaction(() => {
      const ids = query<TableRow<'triage_pending', 'message_id'>>(host.db, 'SELECT message_id FROM triage_pending WHERE at >= ? ORDER BY at, rowid').all(since).map((r) => r.message_id);
      host.db.query('DELETE FROM triage_pending WHERE at < ?').run(since);
      return ids;
    })
    .immediate();
}

export function pruneTriageSql(yours: string): string {
  return `DELETE FROM triage WHERE rowid IN (
         SELECT t.rowid FROM triage t JOIN message m ON m.id = t.message_id
         WHERE t.created_at < ? AND t.feedback IS NULL AND t.marked_at IS NULL AND t.explore IS NULL AND +t.decision IN ('drop', 'silent')
           AND NOT EXISTS (SELECT 1 FROM attn_answer a WHERE a.id = 'vote_' || t.message_id)
           AND m.conversation_id NOT IN (${yours})
         LIMIT ?)`;
}

export function pruneTriage(host: SyncHost, now = Date.now(), keepDays = Number(process.env.DITHER_TRIAGE_KEEP_DAYS) || 90, limit = 5000): number {
  const self = [...host.selfIdentities];
  if (!self.length) {
    return host.db.query(pruneTriageSql('SELECT NULL WHERE 0')).run(now - keepDays * 86_400_000, limit).changes;
  }
  const yours = 'SELECT DISTINCT conversation_id FROM message WHERE author_id IN (SELECT value FROM json_each(?))';
  const r = host.db.query(pruneTriageSql(yours)).run(now - keepDays * 86_400_000, JSON.stringify(self), limit);
  return r.changes;
}

// ------------------------------------------------------------ bootstrap & flush

export function bootstrap(host: SyncHost, opts: { edgesInConversations?: boolean; skipLiveOverlays?: boolean } = {}): P.Bootstrap {
  const db = host.db;
  const convRows = query<TableRow<'conversation'>>(db, 'SELECT * FROM conversation').all();
  const edges = query<TableRow<'space_edge'>>(db, 'SELECT * FROM space_edge').all().map(edgeView);
  const parts = query<TableRow<'participant'>>(db, 'SELECT * FROM participant ORDER BY conversation_id, identity_id').all();
  const vants = query<TableRow<'vantage'>>(db, 'SELECT * FROM vantage').all();
  const lastIds = convRows.map((c) => c.last_message_id).filter(Boolean);
  const lasts = new Map<string, TableRow<'message'>>();
  if (lastIds.length) {
    for (const m of query<TableRow<'message'>>(db, 'SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(lastIds))) lasts.set(m.id, m);
  }
  const P_ = new Map<string, TableRow<'participant'>[]>();
  for (const p of parts) (P_.get(p.conversation_id) ?? P_.set(p.conversation_id, []).get(p.conversation_id)!).push(p);
  const V = new Map<string, TableRow<'vantage'>[]>();
  const VS = new Map<string, TableRow<'vantage'>[]>();
  for (const v of vants) {
    const map = v.target_kind === 'conversation' ? V : v.target_kind === 'space' ? VS : null;
    if (map) (map.get(v.target_id) ?? map.set(v.target_id, []).get(v.target_id)!).push(v);
  }
  const E = new Map<string, P.SpaceEdgeView[]>();
  const spaceEdges: P.SpaceEdgeView[] = [];
  for (const e of edges) {
    if (e.childKind === 'conversation') (E.get(e.childId) ?? E.set(e.childId, []).get(e.childId)!).push(e);
    else if (e.childKind === 'space') spaceEdges.push(e);
  }

  const identityIds = new Set<string>();
  for (const p of parts) identityIds.add(p.identity_id);
  for (const m of lasts.values()) if (m.author_id) identityIds.add(m.author_id);
  for (const r of query<TableRow<'identity', 'id'>>(db, 'SELECT id FROM identity WHERE person_id IS NOT NULL').all()) identityIds.add(r.id);
  for (const r of query<TableRow<'add_request', 'from_id'>>(db, 'SELECT from_id FROM add_request WHERE from_id IS NOT NULL AND resolved_at IS NULL').all()) identityIds.add(r.from_id!);
  for (const s of host.selfIdentities) identityIds.add(s);

  // Single identity table read yields views, personOf, idsByPerson, and vias (eliminates a 2nd scan over identity).
  const validAccounts = new Set(query<TableRow<'account', 'id'>>(db, 'SELECT id FROM account').all().map((a) => a.id));
  const idList = [...identityIds].filter(Boolean);
  const idRows = idList.length ? query<TableRow<'identity'>>(db, 'SELECT * FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(idList)) : [];
  const identities: P.IdentityView[] = [];
  const personOf = new Map<string, string | null>();
  const idsByPerson = new Map<string, string[]>();
  const vias = new Map<string, { via: string; url: string | null }[]>();
  for (const r of idRows) {
    const view = host.identityView(r);
    identities.push(view);
    personOf.set(view.id, view.personId);
    if (view.personId) {
      (idsByPerson.get(view.personId) ?? idsByPerson.set(view.personId, []).get(view.personId)!).push(view.id);
      if (r.seen_via && validAccounts.has(r.seen_via)) {
        (vias.get(view.personId) ?? vias.set(view.personId, []).get(view.personId)!).push({ via: r.seen_via, url: r.avatar_url });
      }
    }
  }

  const links = pendingLinks(db);
  const threads = host.threadPartsOf(convRows);
  const convArchives = host.allArchives('conversation');
  const spaceArchives = host.allArchives('space');
  const conversationEdges: (string | null)[][] = [];
  const conversations = convRows.map((r) => {
    const ps = (P_.get(r.id) ?? []).map((p) => p.identity_id);
    const peer = r.shape === 'direct' ? (personOf.get(ps.find((p) => !host.isSelf(p)) ?? '') ?? null) : null;
    const es = E.get(r.id) ?? [];
    conversationEdges.push(es.map((e) => e.position));
    return host.assembleConversation(
      r,
      es.map((e) => e.parentId),
      ps,
      V.get(r.id) ?? [],
      r.last_message_id ? (lasts.get(r.last_message_id) ?? null) : null,
      peer,
      links,
      threads.get(r.id),
      convArchives.get(r.id) ?? null,
    );
  });

  const persons = query<TableRow<'person'>>(db, 'SELECT * FROM person').all().map((p) => host.personView(p, idsByPerson.get(p.id) ?? [], vias));
  const spaces = query<TableRow<'space'>>(db, 'SELECT * FROM space').all().map((s) => {
    const vs = VS.get(s.id) ?? [];
    return host.spaceView(s, vs.map((v) => v.account_id), vs.find((v) => v.native_mute)?.native_mute ?? null, spaceArchives.get(s.id) ?? null);
  });
  const self = query<TableRow<'person', 'id'>>(db, 'SELECT id FROM person WHERE is_self = 1').get();
  return {
    selfPersonId: self?.id ?? null,
    accounts: opts.skipLiveOverlays ? [] : host.accounts().map((a) => host.accountView(a)),
    persons,
    identities,
    spaces,
    ...(opts.edgesInConversations ? { edges: spaceEdges, conversationEdges } : { edges }),
    conversations,
    folders: host.folders(),
    placePrefs: host.placePrefs(),
    categories: host.categories(),
    placeCategories: host.placeCategories(),
    categoryProvider: host.categoryProvider,
    ...(host.accountsManager ? { accountsManager: host.accountsManager } : {}),
    rules: host.rules(),
    reactionUsage: host.reactionUsage(),
    presence: opts.skipLiveOverlays || !host.presenceNow ? [] : host.presenceNow.list(),
    now: Date.now(),
  };
}

/** Identity IDs referenced by one MessageView (matches store/messages.ts identitiesOf). */
function identityIdsInMessage(m: P.MessageView): Set<string> {
  const ids = new Set<string>();
  if (m.authorId) ids.add(m.authorId);
  addSystemIdentities(ids, m);
  for (const r of m.reactions) for (const i of r.identityIds) ids.add(i);
  for (const p of m.shared ?? []) for (const a of postAuthors(p)) ids.add(a);
  if (m.body.includes('<@')) {
    for (const mm of m.body.matchAll(/<@!?([^>\s]+)>/g)) ids.add(hubId('idn', m.network, mm[1]!));
  }
  return ids;
}

export function flush(host: SyncHost, all = false): P.ClientEvent[] {
  const d = host.dirty;
  const presence = host.presenceNow.take(all);
  if (!host.db.inTransaction) host.presenceNow.save();
  if (d.empty) return presence ? [presence] : [];
  if (d.accounts.size || d.identities.size || d.persons.size || d.spaces.size || d.removed.length) host.bumpGraph();
  // A removal and a new view of the same ID can share a flush. The view is the current one.
  const out = d.removed.slice();
  for (const id of d.accounts) {
    const a = host.account(id);
    if (a) out.push({ t: 'account', account: host.accountView(a) });
  }
  if (d.identities.size) {
    // Batch dirty identity lookups into one SQL query instead of N per-id queries during bursts/roster syncs.
    const byId = new Map(host.identitiesByIds(d.identities).map((i) => [i.id, i]));
    for (const id of d.identities) {
      const identity = byId.get(id);
      if (identity) out.push({ t: 'identity', identity });
    }
  }
  for (const id of d.persons) {
    const r = query<TableRow<'person'>>(host.db, 'SELECT * FROM person WHERE id = ?').get(id);
    if (r) out.push({ t: 'person', person: host.personView(r) });
  }
  for (const id of d.spaces) {
    const r = query<TableRow<'space'>>(host.db, 'SELECT * FROM space WHERE id = ?').get(id);
    if (r) out.push({ t: 'space', space: host.spaceView(r), edges: host.edgesOfSpace(id) });
  }
  function pushConversation(conversation: P.ConversationView) {
    // Only the simultaneous arrival of a live preview hides the backfill.
    const last = conversation.lastMessage;
    const backfilled = last && d.messages.has(last.id) && d.backfilled.has(conversation.id);
    out.push({ t: 'conversation', conversation, ...(backfilled ? { backfilled: true } : {}) });
  }
  if (d.conversations.size === 1) {
    for (const id of d.conversations) {
      const c = host.conversationView(id);
      if (c) pushConversation(c);
    }
  } else if (d.conversations.size > 1) {
    const byId = new Map(host.conversationViews([...d.conversations]).map((c) => [c.id, c]));
    for (const id of d.conversations) {
      const c = byId.get(id);
      if (c) pushConversation(c);
    }
  }
  if (d.messages.size) {
    const ids = [...d.messages.keys()];
    const rows = query<TableRow<'message'>>(host.db, `SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    const views = host.messageViews(rows);
    // Pages and resume already include these originals. A live pin or poll can point
    // outside every timeline on this device. Use one batched read for the whole flush.
    const targets = new Set<string>();
    for (const m of views) if (m.kind === 'system') addOriginals(targets, m);
    const originals = new Map(targets.size ? host.quoteTargets(targets).quoted.map(q => [q.id, q]) : []);
    function emit(m: P.MessageView, identities: P.IdentityView[]) {
      const noticeQuotes: P.MessageView[] = [];
      if (m.kind === 'system' && originals.size) {
        const ids = new Set<string>();
        // Only the observer that supplied this particular link can justify sending its target.
        addOriginals(ids, m, (id, account) => !!originals.get(id)?.seenVia.includes(account));
        for (const id of ids) {
          const original = originals.get(id);
          if (original && !original.deleted) noticeQuotes.push(original);
        }
      }
      out.push({ t: 'message', message: m, identities, live: d.messages.get(m.id) ?? false,
        ...(noticeQuotes.length ? { noticeQuotes } : {}) });
    }
    // Fetch all identities referenced across the flushed message batch in one SQL query instead of 1 query per message.
    if (views.length === 1) {
      const m = views[0]!;
      emit(m, host.identitiesOf([m]));
    } else if (views.length > 1) {
      const allIdns = new Map(host.identitiesOf(views).map((i) => [i.id, i]));
      for (const m of views) {
        const wanted = identityIdsInMessage(m);
        const idns: P.IdentityView[] = [];
        for (const iid of wanted) {
          const v = allIdns.get(iid);
          if (v) idns.push(v);
        }
        emit(m, idns);
      }
    }
  }
  out.push(...d.extra);
  // A roster chunk can roll back at commit. Derive approvers once from the rows that survived.
  if (d.requests) out.push({ t: 'requests', requests: requestViews(host) });
  if (presence) out.push(presence);
  host.dirty.accounts.clear();
  host.dirty.identities.clear();
  host.dirty.persons.clear();
  host.dirty.spaces.clear();
  host.dirty.conversations.clear();
  host.dirty.backfilled.clear();
  host.dirty.messages.clear();
  host.dirty.sends = false;
  host.dirty.requests = false;
  host.dirty.removed = [];
  host.dirty.extra = [];
  return out;
}
