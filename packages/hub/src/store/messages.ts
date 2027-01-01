/**
 * Messages, reactions, receipts, members, change history, forwards, triage writes, and history imports
 * domain module extracted from `Store`.
 */
import { replaceDirection } from '../answer-targets.ts';
import { preferences } from '../preferences.ts';
import type * as P from '@dither-chat/protocol';
import { addSystemIdentities, originalSources } from '@dither-chat/protocol';
import { BELOW_DAYS, canonicalReactionKey, inboxGroup, INBOX_LIMITS, REACTION_RULES, withoutHiddenGuests } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { eraseVoice, voiceKept } from '../callstate.ts';
import { hasGapBetween } from '../downtime.ts';
import { feedItemOf, feedView, postAuthors, postView, scrubEventGuests, sharedOf } from '../feed.ts';
import { infoFor } from '../mediainfo.ts';
import { extraView, withNote } from '../msgextra.ts';
import { pollSeen, pollViews } from '../polls.ts';
import { attachmentExtra, attachmentRich, embedViews, richView, type StoredExtra } from '../rich.ts';
import { activityPeopleKept, eraseActivityPeople } from '../surfaces.ts';
import { noticeEvent, observeSystem, preserveNoticeRefs, resolveOriginals, systemView } from './system.ts';
import { applyRead } from './reads.ts';
import { latestPins } from './pins.ts';
import { deletePlaceMembers } from './members.ts';
import type { TableRow } from './rows.generated.ts';
import {
  query,
  isDeletedSql,
  json,
  newestMessages,
  oldestMessages,
  normalizeForCompare,
  PRESENCE_DEVICES,
  PRESENCE_STATES,
  reactionTs,
  refreshConversationLastMessage,
  SETTABLE,
  sizeless,
  SYSTEM_LEAD,
  SYSTEM_TAIL,
  messageGone,
  triageView,
  unreactView,
  writeTx,
  type AccountRow,
  type Row,
  type StoredLoud,
} from './shared.ts';
import type { Store } from '../store.ts';
import type { MessageValue } from '../value.ts';

type MessagesHost = Pick<Store,
  | 'db' | 'dirty' | 'dropped' | 'ensureConversation' | 'ensureIdentity' | 'ensurePerson'
  | 'identitiesByIds' | 'identityLabel' | 'ingestConversation' | 'ingested' | 'isPendingSend' | 'isSelf'
  | 'isSending' | 'journal' | 'keeps' | 'logsPresence' | 'media' | 'nativeOf'
  | 'notePendingSend' | 'onLiveMessage' | 'onReactionAdded' | 'originTrackedSince' | 'placeLabel' | 'recordsMembers' | 'retention'
  | 'selfIdentities' | 'selfReacted' | 'sizelessPictures' | 'taps'
>;

// ------------------------------------------------------------ message ingest

function forgotten(host: MessagesHost, id: string): boolean {
  return !!host.db.query('SELECT 1 FROM message_forget WHERE message_id = ?').get(id);
}

// Only the first network delivery to an account can add to its unread count.
function recordSeen(host: MessagesHost, id: string, accountId: string, mention: number, existingNotice = false): boolean {
  // After an account is removed, the shared message may outlive every previous observer.
  // Give each new observer its own empty references, even if the delivery is a move.
  return host.db.query(`INSERT INTO message_seen (message_id, account_id, mention, system_json) VALUES (?, ?, ?, ?)
    ON CONFLICT (message_id, account_id) DO UPDATE SET mention = excluded.mention, system_json = excluded.system_json
    WHERE message_seen.mention = -1`)
    .run(id, accountId, mention, existingNotice ? '{"refs":{}}' : null).changes > 0;
}

export function ingestMessage(
  host: MessagesHost, acc: AccountRow, f: P.MessageFact, live: boolean,
  { late = false, recovered = false, importing = false }: { late?: boolean; recovered?: boolean; importing?: boolean } = {},
): string | null {
  const id = hubId('msg', acc.network, f.nativeId);
  const old = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id = ?').get(id);
  // Undo can remove an imported row. Its forgotten ID still counts as seen for history pagination.
  const erased = !old && forgotten(host, id);
  const existed = !!old || erased;
  if (host.taps.size && !live) {
    for (const t of host.taps) if (t.accountId === acc.id && t.conversation === f.conversation) t.seen.set(f.nativeId, { ts: f.ts, fresh: !existed });
  }
  if (erased) return null;
  // Event announcements stay ordinary text, but their destination belongs to the observer.
  const eventNetwork = acc.network === 'luma' || acc.network === 'partiful';
  const previous = old && eventNetwork ? json<{ blast?: boolean; event?: unknown }>(old.extra, {}) : undefined;
  const wasBlast = previous?.blast === true && old?.kind !== 'system';
  const isBlast = eventNetwork && f.kind !== 'system' && f.extra?.blast === true;
  if (old && !f.moved && (old.kind === 'system' || f.kind === 'system' || wasBlast || isBlast)
    && old.conversation_id !== hubId('cnv', acc.network, f.conversation)) return null;
  const cid = host.ensureConversation(acc, f.conversation);
  // Upgrade old backup copies lazily, before the first network delivery clears the shared imported
  // flag. This also covers imports made during a code rollback, without a scan at every startup.
  if (old?.imported) host.db.query('UPDATE message_seen SET mention = -1 WHERE message_id = ? AND mention IS NULL').run(id);
  // A replay can add a second account to the list of accounts that saw the original.
  // Keep a retained copy intact even if a network now supplies only an empty redaction.
  if (old?.deleted) {
    const seen = recordSeen(host, id, acc.id, 0);
    if (seen) host.dirty.conversations.add(cid);
    if (old.imported) host.db.query('UPDATE message SET imported = 0 WHERE id = ?').run(id);
    if ((seen || old.imported) && !host.dirty.messages.has(id)) host.dirty.messages.set(id, false);
    return null;
  }
  const author = host.ensureIdentity(acc, f.author);
  const replyTo = f.replyTo ? hubId('msg', acc.network, f.replyTo) : null;
  const thread = f.threadRoot ? hubId('cnv', acc.network, f.threadRoot) : null;
  const reworded = old && [old.kind, f.kind].some((k) => k === 'system' || k === 'sticker' || k === 'call');
  let editsAdded = false;
  if (old?.body && f.body !== old.body && !reworded && host.keeps('edits', acc)) {
    messageEvent(host, id, 'edit', { body: old.body }, author, acc.id, f.editedTs ?? Date.now());
    editsAdded = true;
  }
  const kind = f.kind ?? 'text';
  const mentionsSelf = f.mentionsSelf ? 1 : 0;
  const mentionsAll = f.mentionsSelf && f.mentionsAll ? 1 : 0;
  const mentionsGroup = f.mentionsSelf && !f.mentionsAll && f.mentionsGroup ? 1 : 0;
  const nextExtra = f.extra || f.forward || f.silent ? JSON.stringify({ ...scrubEventGuests(f.extra), ...(f.forward ? { forward: f.forward } : {}), ...(f.silent ? { silent: true } : {}) }) : null;
  // Compute post-conflict columns directly so we detect changes in O(1) without materializing 2x messageViews() (~24 SQL queries).
  const nextEditedTs = f.editedTs ?? old?.edited_ts ?? null;
  const nextReplyTo = replyTo ?? old?.reply_to_id ?? null;
  const nextThread = thread ?? old?.thread_id ?? null;
  const nextMentionsSelf = old ? Math.max(old.mentions_self, mentionsSelf) : mentionsSelf;
  const nextMentionsAll = mentionsSelf === 1 ? mentionsAll : (old?.mentions_all ?? 0);
  const nextMentionsGroup = mentionsSelf === 1 ? mentionsGroup : (old?.mentions_group ?? 0);
  // Preserve old accounts' fallback before another delivery changes the shared flags.
  if (old && (old.mentions_self !== nextMentionsSelf || old.mentions_all !== nextMentionsAll)) {
    host.db.query('UPDATE message_seen SET mention = ? WHERE message_id = ? AND mention IS NULL')
      .run(old.mentions_self ? (old.mentions_all ? 2 : 1) : 0, id);
  }
  const resolvedExtra = nextExtra ?? old?.extra ?? null;
  const rowChanged =
    !old ||
    old.edited_ts !== nextEditedTs ||
    old.kind !== kind ||
    old.imported !== 0 ||
    old.body !== f.body ||
    old.reply_to_id !== nextReplyTo ||
    old.thread_id !== nextThread ||
    old.mentions_self !== nextMentionsSelf ||
    old.mentions_all !== nextMentionsAll ||
    old.mentions_group !== nextMentionsGroup ||
    old.extra !== resolvedExtra;

  // In the ingest transaction only a first live delivery advances the chat. Backfill can be
  // the only message a device saw, so keep its position too, without treating it as news.
  const conv = query<TableRow<'conversation', 'last_message_at' | 'last_message_id' | 'variant' | 'live_seq'>>(host.db, 'SELECT last_message_at, last_message_id, variant, live_seq FROM conversation WHERE id = ?').get(cid)!;
  const arrival = !existed && live && !f.moved && f.editedTs == null;
  if (arrival) host.db.query('UPDATE conversation SET live_seq = live_seq + 1 WHERE id = ?').run(cid);
  if (rowChanged) {
    host.db
      .query(
        `INSERT INTO message (id, conversation_id, network, native_id, author_id, ts, edited_ts, kind, body, reply_to_id, thread_id, mentions_self, mentions_all, mentions_group, extra, arrival_seq, arrived_live)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (network, native_id) DO UPDATE SET
           edited_ts = COALESCE(excluded.edited_ts, edited_ts), kind = excluded.kind, imported = 0,
           body = excluded.body,
           reply_to_id = COALESCE(excluded.reply_to_id, reply_to_id), thread_id = COALESCE(excluded.thread_id, thread_id),
           mentions_self = MAX(mentions_self, excluded.mentions_self),
           mentions_all = CASE WHEN excluded.mentions_self = 1 THEN excluded.mentions_all ELSE mentions_all END,
           mentions_group = CASE WHEN excluded.mentions_self = 1 THEN excluded.mentions_group ELSE mentions_group END, extra = COALESCE(excluded.extra, extra)`,
      )
      .run(id, cid, acc.network, f.nativeId, author, f.ts, f.editedTs ?? null, kind, f.body, replyTo, thread, mentionsSelf, mentionsAll, mentionsGroup, nextExtra, conv.live_seq + Number(arrival), Number(arrival));
  }
  if (replyTo && old?.reply_to_id !== replyTo && !host.db.query('SELECT 1 FROM message WHERE id = ?').get(replyTo)) host.dropped.note(acc, 'replyTo');
  let moved = false;
  if (f.moved && old && old.conversation_id !== cid) {
    moved = true;
    host.db.query('UPDATE message SET conversation_id = ?, arrival_seq = ?, arrived_live = 0 WHERE id = ?').run(cid, conv.live_seq, id);
    host.db.query('UPDATE reply_mark SET conversation_id = ? WHERE message_id = ?').run(cid, id);
    host.db.query('UPDATE saved_message SET conversation_id = ? WHERE message_id = ?').run(cid, id);
    refreshConversationLastMessage(host.db, old.conversation_id as string);
    host.dirty.conversations.add(old.conversation_id as string);
    host.journal.movedOut(old.conversation_id as string);
  }
  if (old?.kind === 'system' && (moved || kind !== 'system')) refreshNeighbours(host, old.conversation_id, old.ts, id);
  if (!importing && kind === 'system' && (moved || old?.kind !== 'system' || old.imported)) refreshNeighbours(host, cid, old?.ts ?? f.ts, id);
  let attsChanged = false;
  if (f.attachments) {
    const incoming = f.attachments.map((a, i) => ({
      id: hubId('att', acc.network, `${f.nativeId}#${a.nativeId ?? i}`),
      kind: a.kind as P.AttachmentKind,
      mime: a.mime ?? null,
      name: a.name ?? null,
      size: a.size ?? null,
      width: a.width ?? null,
      height: a.height ?? null,
      url: a.url,
      position: i,
      alt: a.alt?.slice(0, 2000) || null,
      extra: attachmentExtra(a),
    }));
    const prevAtts = existed
      ? (query<TableRow<'attachment', 'id' | 'kind' | 'mime' | 'name' | 'size' | 'width' | 'height' | 'url' | 'position' | 'alt' | 'extra'>>(host.db, 'SELECT id, kind, mime, name, size, width, height, url, position, alt, extra FROM attachment WHERE message_id = ? ORDER BY position').all(id))
      : [];
    const sameAtts =
      existed &&
      prevAtts.length === incoming.length &&
      prevAtts.every(
        (p, i) =>
          p.id === incoming[i]!.id &&
          p.kind === incoming[i]!.kind &&
          p.mime === incoming[i]!.mime &&
          p.name === incoming[i]!.name &&
          p.size === incoming[i]!.size &&
          p.width === incoming[i]!.width &&
          p.height === incoming[i]!.height &&
          p.url === incoming[i]!.url &&
          p.position === incoming[i]!.position &&
          p.alt === incoming[i]!.alt &&
          p.extra === incoming[i]!.extra,
      );
    if (!sameAtts) {
      attsChanged = true;
      host.db.query('DELETE FROM attachment WHERE message_id = ?').run(id);
      if (sizeless(f.attachments)) host.sizelessPictures = true;
      const ins = host.db.query(`INSERT INTO attachment (id, message_id, kind, mime, name, size, width, height, url, position, alt, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const a of incoming) ins.run(a.id, id, a.kind, a.mime, a.name, a.size, a.width, a.height, a.url, a.position, a.alt, a.extra);
    }
  }
  let rxnChanged = false;
  if (f.reactions) {
    const rxSig = () =>
      JSON.stringify([
        host.db.query('SELECT key, style, count, colors FROM reaction_tally WHERE message_id = ? ORDER BY seq').all(id),
        host.db.query('SELECT identity_id, key, style, at, at_exact FROM reaction WHERE message_id = ? ORDER BY key, style, identity_id').all(id),
      ]);
    const beforeRx = existed ? rxSig() : null;
    reactionSnapshot(host, acc, id, f.reactions, existed);
    rxnChanged = !existed || rxSig() !== beforeRx;
  }
  let pollChanged = false;
  if (existed && f.extra?.poll) {
    pollSeen(host.db, id, f.extra);
    pollChanged = rowChanged;
  }
  if (!existed) host.ingested.set(cid, Math.min(host.ingested.get(cid) ?? Infinity, f.ts));
  const blast = isBlast || (wasBlast && !nextExtra && kind !== 'system');
  const notice = kind === 'system' || blast;
  if (old && !moved && !old.imported && notice && (blast ? wasBlast : old.kind === 'system')) {
    preserveNoticeRefs(host.db, old, noticeEvent(old.network, previous?.event));
  }
  // The shared message combines all accounts' mentions. Keep the original contribution for each account.
  const newForAccount = recordSeen(host, id, acc.id, importing ? -1 : mentionsSelf + mentionsAll, !!old && notice);

  // Imports have no authority over live actions. A backfill can quietly enrich an existing line.
  const replacing = old && !newForAccount && (old.imported || old.kind !== 'system');
  const evidence = blast || replacing || f.system || f.replyTo || f.threadRoot || f.extra?.event;
  const enriched = !importing && !moved && notice && !!evidence
    && observeSystem(host.db, id, acc.id, acc.network, f, newForAccount);
  let convChanged = !existed || moved;
  let newLastId = conv.last_message_id as string | null;
  if (conv.last_message_at == null || f.ts > conv.last_message_at || (f.ts === conv.last_message_at && id > (conv.last_message_id ?? ''))) {
    host.db.query('UPDATE conversation SET last_message_id = ?, last_message_at = ? WHERE id = ?').run(id, f.ts, cid);
    convChanged = true;
    newLastId = id;
    if (!live && conv.last_message_id !== id) host.dirty.identities.add(author);
  }
  const fromSelf = author === acc.self_identity || host.isSelf(author);
  if (fromSelf && !existed && host.isSending(cid)) host.notePendingSend(cid, id);
  if (!fromSelf && !existed && conv.variant === 'feed') host.ensurePerson(author);
  if (!importing && newForAccount && !fromSelf && conv.variant !== 'posts' && (live || conv.variant !== 'follow')) {
    const u = host.db
      .query(
        `UPDATE vantage SET unread = unread + 1, mentions = mentions + ?, wildcards = wildcards + ?, import_read_run = NULL
         WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?
           AND (last_read_ts IS NULL OR last_read_ts < ? OR ?)`,
      )
      .run(f.mentionsSelf ? 1 : 0, f.mentionsSelf && f.mentionsAll ? 1 : 0, acc.id, cid, f.ts, conv.variant === 'follow' ? 1 : 0);
    if (u.changes > 0) convChanged = true;
  }
  // Signal can attribute automatic group updates to us. Even a sent message does not start
  // incoming expiry timers. Only a local read or linked-device read sync does that.
  if (!importing && fromSelf && newForAccount && acc.network !== 'signal') applyRead(host, cid, acc.id, { upToTs: f.ts }, { own: true });
  const changed = !existed || rowChanged || editsAdded || moved || attsChanged || rxnChanged || pollChanged || newForAccount;
  if (changed && newLastId === id) convChanged = true;
  if (changed || convChanged) host.dirty.conversations.add(cid);
  if (live || late || (existed && (changed || enriched))) {
    const replay = existed && kind === 'system' && !newForAccount;
    const notify = (live && !replay) || (late && !existed);
    host.dirty.messages.set(id, notify || !!host.dirty.messages.get(id));
  }
  else if (!existed) host.dirty.backfilled.add(cid);
  if (arrival) host.onLiveMessage?.(id, cid, f.ts, recovered);
  return !existed && (live || late) && !fromSelf ? id : null;
}

// ------------------------------------------------------------ history imports

function fillReactionTimes(host: MessagesHost, acc: AccountRow, mid: string, facts: P.ReactionFact[], dryRun: boolean): number {
  let n = 0;
  for (const r of facts) {
    for (const a of r.authors) {
      const ts = reactionTs(r.at?.[a]);
      if (ts === null) continue;
      const where = 'message_id = ? AND identity_id = ? AND key = ? AND style = ? AND (at IS NULL OR at_exact = 0)';
      const args = [mid, hubId('idn', acc.network, a), canonicalReactionKey(r.key), r.style ?? 'normal'];
      if (dryRun) n += host.db.query(`SELECT 1 FROM reaction WHERE ${where}`).get(...args) ? 1 : 0;
      else n += host.db.query(`UPDATE reaction SET at = ?, at_exact = 1 WHERE ${where}`).run(ts, ...args).changes;
    }
  }
  return n;
}

function insertAttachments(host: MessagesHost, acc: AccountRow, mid: string, nativeId: string, atts: P.AttachmentFact[]): void {
  if (sizeless(atts)) host.sizelessPictures = true;
  atts.forEach((a, i) => {
    host.db
      .query(`INSERT OR REPLACE INTO attachment (id, message_id, kind, mime, name, size, width, height, url, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(hubId('att', acc.network, `${nativeId}#${a.nativeId ?? i}`), mid, a.kind, a.mime ?? null, a.name ?? null, a.size ?? null, a.width ?? null, a.height ?? null, a.url, i);
  });
}

export function importBatch(
  host: MessagesHost,
  acc: AccountRow,
  b: { conversation: P.ConversationFact; identities: P.IdentityFact[]; messages: (P.MessageFact & { gone?: { how: 'deleted' | 'disappeared'; at?: number } })[] },
  o: { sourceSha: string; runId: string; dryRun: boolean; archiveNew: boolean; first: boolean },
): P.ImportCounts {
  const counts: P.ImportCounts = { conversations: o.first ? 1 : 0, conversationsNew: 0, messages: b.messages.length, new: 0, same: 0, filled: 0, conflicts: 0, duplicates: 0, kept: 0 };
  const cid = hubId('cnv', acc.network, b.conversation.nativeId);
  const convExisted = !!host.db.query('SELECT 1 FROM conversation WHERE id = ?').get(cid);
  if (o.first && !convExisted) counts.conversationsNew = 1;
  host.db
    .transaction(() => {
      const existing = convExisted && query<TableRow<'vantage', 'import_read_run'>>(host.db,
        `SELECT import_read_run FROM vantage WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`).get(acc.id, cid);
      if (!convExisted && !o.dryRun) host.ingestConversation(acc, { ...b.conversation, ...(o.archiveNew ? { archived: true } : {}) });
      if (!o.dryRun) {
        for (const f of b.identities) {
          const iid = hubId('idn', acc.network, f.nativeId);
          const added = host.db
            .query(
              `INSERT INTO identity (id, network, native_id, handle, display_name, avatar_url, seen_via, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (network, native_id) DO UPDATE SET handle = COALESCE(handle, excluded.handle), display_name = COALESCE(display_name, excluded.display_name),
                 avatar_url = COALESCE(avatar_url, excluded.avatar_url), seen_via = COALESCE(seen_via, excluded.seen_via)
               WHERE handle IS NULL OR display_name IS NULL OR avatar_url IS NULL`,
            )
            .run(iid, acc.network, f.nativeId, f.handle ?? null, f.displayName ?? null, f.avatarUrl ?? null, acc.id, Date.now()).changes;
          if (added) host.dirty.identities.add(iid);
        }
      }
      let newest = 0;
      let needRefreshLast = false;
      for (const f of b.messages) {
        const mid = hubId('msg', acc.network, f.nativeId);
        // A backup can fill a shell left by a retention setting, but never undo an explicit Forget.
        if (forgotten(host, mid)) {
          counts.same++;
          continue;
        }
        const row = host.db
          .query('SELECT body, kind, deleted, gone_how, author_id, edited_ts, reply_to_id, (SELECT COUNT(*) FROM attachment WHERE message_id = m.id) AS atts FROM message m WHERE id = ?')
          .get(mid) as Row | null;
        const g = f.gone;
        const mine = host.isSelf(hubId('idn', acc.network, f.author));
        const hasContent = !!f.body || !!f.attachments?.length;
        if (!row) {
          if (g && (!hasContent || (g.how === 'deleted' && mine))) {
            counts.same++;
            continue;
          }
          counts.new++;
          if (g) counts.kept!++;
          else newest = Math.max(newest, f.ts);
          if (o.dryRun) continue;
          ingestMessage(host, acc, f, false, { importing: true });
          host.db.query('UPDATE message SET imported = 1 WHERE id = ?').run(mid);
          if (g) {
            host.db.query('UPDATE message SET deleted = 1, gone_how = ?, gone_at = ? WHERE id = ?').run(g.how, g.at ?? null, mid);
            if (g.how === 'deleted') needRefreshLast = true;
          }
          host.db.query('INSERT OR IGNORE INTO import_origin (message_id, source_sha, run_id) VALUES (?, ?, ?)').run(mid, o.sourceSha, o.runId);
          continue;
        }
        if (!o.dryRun) host.db.query('INSERT OR IGNORE INTO import_origin (message_id, source_sha, run_id) VALUES (?, ?, ?)').run(mid, o.sourceSha, o.runId);
        const conflict = (kind: 'body' | 'deleted') => {
          counts.conflicts++;
          if (o.dryRun) return;
          const value = { body: f.body, ...(f.editedTs ? { editedTs: f.editedTs } : {}), ...(f.attachments?.length ? { attachments: f.attachments.map((a) => a.name ?? a.kind) } : {}) };
          host.db
            .query('INSERT OR IGNORE INTO import_conflict (message_id, kind, source_sha, run_id, source_value, detected_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(mid, kind, o.sourceSha, o.runId, JSON.stringify(value), Date.now());
        };
        const ownDisappeared = host.isSelf(row.author_id) && g?.how === 'disappeared';
        if ((row.deleted || g) && hasContent && (!host.isSelf(row.author_id) || ownDisappeared)) {
          const empty = !row.body && !row.atts;
          if (row.deleted && !empty) {
            counts.same++;
            continue;
          }
          counts.filled++;
          counts.kept!++;
          if (o.dryRun) continue;
          const how = ownDisappeared ? 'disappeared' : (row.gone_how ?? g?.how ?? 'deleted');
          host.db.query('UPDATE message SET deleted = 1, gone_how = ?, gone_at = COALESCE(gone_at, ?) WHERE id = ?').run(how, g?.at ?? null, mid);
          if (!row.deleted) {
            invalidateRemovedMessage(host, cid, mid);
            if (how === 'deleted') needRefreshLast = true;
          }
          if (!row.body && f.body) host.db.query('UPDATE message SET body = ? WHERE id = ?').run(f.body, mid);
          if (!row.atts && f.attachments?.length) insertAttachments(host, acc, mid, f.nativeId, f.attachments);
          host.dirty.messages.set(mid, false);
          continue;
        }
        if (row.deleted) {
          counts.same++;
          continue;
        }
        if (row.kind === 'system' || f.kind === 'system' || row.kind === 'call' || f.kind === 'call') {
          counts.same++;
          continue;
        }
        if (!row.body && row.atts && !f.attachments?.length) {
          counts.same++;
          continue;
        }
        let filled = false;
        if (!row.body && f.body) {
          if (!o.dryRun) host.db.query('UPDATE message SET body = ? WHERE id = ?').run(f.body, mid);
          filled = true;
        } else if (f.body && normalizeForCompare(row.body) !== normalizeForCompare(f.body)) {
          if (!f.editedTs || (row.edited_ts && f.editedTs <= row.edited_ts)) {
            conflict('body');
            continue;
          }
          if (!o.dryRun) {
            if (row.body && host.keeps('edits', acc)) messageEvent(host, mid, 'edit', { body: row.body }, row.author_id, acc.id, f.editedTs);
            host.db.query('UPDATE message SET body = ?, edited_ts = ? WHERE id = ?').run(f.body, f.editedTs, mid);
          }
          filled = true;
        }
        if (!row.reply_to_id && f.replyTo) {
          if (!o.dryRun) host.db.query('UPDATE message SET reply_to_id = ? WHERE id = ?').run(hubId('msg', acc.network, f.replyTo), mid);
          filled = true;
        }
        if (!row.atts && f.attachments?.length) {
          if (!o.dryRun) {
            insertAttachments(host, acc, mid, f.nativeId, f.attachments);
            if (row.kind === 'text') host.db.query(`UPDATE message SET kind = 'media' WHERE id = ?`).run(mid);
          }
          filled = true;
        }
        if (f.reactions && fillReactionTimes(host, acc, mid, f.reactions, o.dryRun)) filled = true;
        if (filled) {
          counts.filled++;
          if (!o.dryRun) host.dirty.messages.set(mid, false);
        } else counts.same++;
      }
      if (o.dryRun) return;
      // Only advance a position created by this import. A normal read or unread arrival between
      // slices releases it. Even an empty first slice can create the account's vantage.
      if (newest && (!existing || (!o.first && existing.import_read_run === o.runId))) {
        applyRead(host, cid, acc.id, { upToTs: newest }, { importRun: o.runId });
      } else if (!existing) {
        host.db.query(`UPDATE vantage SET import_read_run = ? WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`).run(o.runId, acc.id, cid);
      }
      if (needRefreshLast) {
        const conv = query<TableRow<'conversation', 'last_message_id'>>(host.db, 'SELECT last_message_id FROM conversation WHERE id = ?').get(cid);
        if (conv?.last_message_id && host.db.query(`SELECT 1 FROM message WHERE id = ? AND ${isDeletedSql()}`).get(conv.last_message_id)) {
          refreshConversationLastMessage(host.db, cid);
        }
      }
      host.dirty.conversations.add(cid);
    })
    .immediate();
  return counts;
}

export function importConflicts(host: MessagesHost, sourceSha: string, limit = 100, offset = 0): P.ImportConflictView[] {
  const rows = host.db
    .query(
      `SELECT c.*, m.conversation_id, m.body, m.deleted, m.edited_ts, m.ts FROM import_conflict c JOIN message m ON m.id = c.message_id
       WHERE c.source_sha = ? ORDER BY m.ts DESC LIMIT ? OFFSET ?`,
    )
    .all(sourceSha, limit, offset) as Row[];
  return rows.map((r) => ({
    messageId: r.message_id,
    conversationId: r.conversation_id,
    kind: r.kind,
    hub: { body: r.body, deleted: !!r.deleted, editedTs: r.edited_ts ?? null },
    source: JSON.parse(r.source_value),
    ts: r.ts,
    decision: r.decision ?? null,
  }));
}

export function importConflictCounts(host: MessagesHost, sourceSha: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of host.db.query('SELECT kind, COUNT(*) AS n FROM import_conflict WHERE source_sha = ? GROUP BY kind').all(sourceSha) as Row[]) out[r.kind as string] = r.n;
  return out;
}

export function decideImportConflict(host: MessagesHost, messageId: string, kind: string, sourceSha: string, decision: 'take-source' | 'ignore' | null): void {
  const c = query<TableRow<'import_conflict'>>(host.db, 'SELECT * FROM import_conflict WHERE message_id = ? AND kind = ? AND source_sha = ?').get(messageId, kind, sourceSha);
  if (!c) throw new Error('no such conflict');
  let dirtied = false;
  host.db
    .transaction(() => {
      if (decision === 'take-source' && c.decision !== 'take-source') {
        const m = query<TableRow<'message', 'body' | 'author_id'>>(host.db, 'SELECT body, author_id FROM message WHERE id = ?').get(messageId)!;
        const v = JSON.parse(c.source_value) as { body: string };
        if (m.body) messageEvent(host, messageId, 'edit', { body: m.body }, m.author_id, null, Date.now());
        host.db.query('UPDATE message SET body = ? WHERE id = ?').run(v.body, messageId);
        dirtied = true;
      }
      host.db.query('UPDATE import_conflict SET decision = ?, decided_at = ? WHERE message_id = ? AND kind = ? AND source_sha = ?').run(decision, Date.now(), messageId, kind, sourceSha);
    })
    .immediate();
  if (dirtied) host.dirty.messages.set(messageId, false);
}

export function undoImport(host: MessagesHost, sourceSha: string): { removed: number } {
  const touchedConvs: string[] = [];
  let removed = 0;
  host.db
    .transaction(() => {
      const only = host.db
        .query(
          `SELECT o.message_id, m.conversation_id FROM import_origin o JOIN message m ON m.id = o.message_id
           WHERE o.source_sha = ? AND m.imported = 1 AND NOT EXISTS (SELECT 1 FROM import_origin x WHERE x.message_id = o.message_id AND x.source_sha != o.source_sha)`,
        )
        .all(sourceSha) as Row[];
      for (const r of only) {
        invalidateRemovedMessage(host, r.conversation_id, r.message_id);
        host.db.query('DELETE FROM message WHERE id = ?').run(r.message_id);
        touchedConvs.push(r.conversation_id as string);
        removed++;
      }
      for (const cid of new Set(touchedConvs)) {
        const conv = query<TableRow<'conversation', 'last_message_id'>>(host.db, 'SELECT last_message_id FROM conversation WHERE id = ?').get(cid);
        if (conv?.last_message_id && !host.db.query('SELECT 1 FROM message WHERE id = ?').get(conv.last_message_id)) {
          refreshConversationLastMessage(host.db, cid);
        }
      }
      host.db.query('DELETE FROM import_origin WHERE source_sha = ?').run(sourceSha);
      host.db.query('DELETE FROM import_conflict WHERE source_sha = ?').run(sourceSha);
    })
    .immediate();
  for (const cid of touchedConvs) host.dirty.conversations.add(cid);
  return { removed };
}

// ------------------------------------------------------------ history, receipts, status, presence, members

// Inserting a nearer line or losing the previous one changes which notice can display a
// retained change. The window is asymmetric. A closer line can cut off a change even
// when the change falls just outside that line's own window.
function refreshNeighbours(host: MessagesHost, chat: string, ts: number, except: string) {
  const span = 2 * Math.max(SYSTEM_LEAD, SYSTEM_TAIL);
  const rows = query<{ id: string }>(host.db, `SELECT m.id FROM message m
    WHERE m.conversation_id = ? AND m.ts BETWEEN ? AND ? AND m.id <> ?
      AND m.kind = 'system' AND m.deleted = 0 AND m.imported = 0
      AND EXISTS (SELECT 1 FROM change_log c WHERE c.target_kind = 'conversation' AND c.target_id = m.conversation_id
        AND c.at BETWEEN m.ts - ? AND m.ts + ? AND c.field NOT IN ('status','voice','presence')
        AND abs(c.at - ?) <= abs(c.at - m.ts))`)
    .all(chat, ts - span, ts + span, except, SYSTEM_LEAD, SYSTEM_TAIL, ts);
  for (const row of rows) if (!host.dirty.messages.has(row.id)) host.dirty.messages.set(row.id, false);
}

export function logChange(
  host: MessagesHost,
  kind: P.ChangeView['target']['kind'],
  id: string,
  field: string,
  old: unknown,
  now: unknown,
  accountId: string | null,
  at = Date.now(),
  actorId?: string | null,
): void {
  if (!host.retention().changes) return;
  const o = old === undefined || old === null ? null : JSON.stringify(old);
  const n = now === undefined || now === null ? null : JSON.stringify(now);
  if (o === n) return;
  writeTx(host.db, () => {
    const refresh = (time: number) => {
      if (kind !== 'conversation' || ['status', 'presence', 'voice'].includes(field)) return;
      // A group refresh can follow its notice. Reproject nearby lines without changing live arrivals.
      const rows = query<{ id: string }>(host.db, `SELECT id FROM message WHERE conversation_id = ?
        AND ts BETWEEN ? AND ? AND kind = 'system' AND deleted = 0 AND imported = 0`).all(id, time - SYSTEM_TAIL, time + SYSTEM_LEAD);
      for (const row of rows) if (!host.dirty.messages.has(row.id)) host.dirty.messages.set(row.id, false);
    };
    const recent = (oo: string | null, nn: string | null, within: number) =>
      query<TableRow<'change_log', 'id' | 'at'>>(host.db, 'SELECT id, at FROM change_log WHERE target_kind = ? AND target_id = ? AND field = ? AND old IS ? AND new IS ? AND at > ? ORDER BY at DESC LIMIT 1').get(kind, id, field, oo, nn, at - within);
    if (recent(o, n, 10 * 60_000)) return;
    const back = field === 'status' || field === 'member' || field === 'role' ? null : recent(n, o, 86_400_000);
    if (back) {
      host.db.query('DELETE FROM change_log WHERE id = ?').run(back.id);
      refresh(back.at);
      return;
    }
    refresh(at);
    host.db.query('INSERT INTO change_log (target_kind, target_id, field, old, new, actor_id, at, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(kind, id, field, o, n, actorId ?? null, at, accountId);
    let cap: number | null = null;
    if (kind === 'identity') cap = field === 'status' ? 100 : query<TableRow<'identity', 'person_id'>>(host.db, 'SELECT person_id FROM identity WHERE id = ?').get(id)?.person_id ? null : 20;
    if (cap) host.db.query(`DELETE FROM change_log WHERE id IN (SELECT id FROM change_log WHERE target_kind = ? AND target_id = ? AND field = ? ORDER BY at DESC LIMIT -1 OFFSET ?)`).run(kind, id, field, cap);
  });
}

export function logChanges(host: MessagesHost, kind: P.ChangeView['target']['kind'], id: string, accountId: string, fields: [string, string | null | undefined, string | null | undefined][]): void {
  for (const [field, was, now] of fields) {
    if (now == null || (was ?? '') === now) continue;
    if (!SETTABLE.has(field) && (was == null || now === '')) continue;
    logChange(host, kind, id, field, was || null, now || null, accountId);
  }
}

export function ingestReceipt(host: MessagesHost, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'receipt' }>): void {
  if (!host.keeps('receipts', acc)) return;
  const who = host.ensureIdentity(acc, ev.who);
  if (host.isSelf(who)) return;
  const put = host.db.query('INSERT OR IGNORE INTO receipt (message_id, identity_id, state, at) VALUES (?, ?, ?, ?)');
  for (const native of ev.messages) {
    const id = hubId('msg', acc.network, native);
    const m = query<TableRow<'message', 'conversation_id' | 'author_id' | 'ts'>>(host.db, 'SELECT conversation_id, author_id, ts FROM message WHERE id = ?').get(id);
    if (!m) continue;
    const mine = host.isSelf(m.author_id);
    if (mine && put.run(id, who, ev.state, ev.ts).changes) host.dirty.messages.set(id, true);
    if (acc.network === 'matrix' && ev.state === 'read') {
      const earlier = query<TableRow<'message', 'id'>>(host.db, `SELECT id FROM message WHERE conversation_id = ? AND ts <= ? AND id != ? AND author_id IN (SELECT self_identity FROM account WHERE self_identity IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM receipt r WHERE r.message_id = message.id AND r.identity_id = ? AND r.state = 'read') ORDER BY ts DESC LIMIT 50`).all(m.conversation_id, m.ts, id, who);
      for (const e of earlier) if (put.run(e.id, who, 'read', ev.ts).changes) host.dirty.messages.set(e.id as string, true);
    }
  }
}

export function setStatus(host: MessagesHost, iid: string, status: { text?: string; emoji?: string } | null, accountId: string | null, ts?: number): void {
  const clean = (x: { text?: string; emoji?: string } | null | undefined) =>
    x && (x.text || x.emoji) ? { ...(x.text ? { text: x.text } : {}), ...(x.emoji ? { emoji: x.emoji } : {}) } : null;
  const now = clean(status);
  let dirtied = false;
  writeTx(host.db, () => {
    const row = query<TableRow<'identity', 'status'>>(host.db, 'SELECT status FROM identity WHERE id = ?').get(iid);
    if (!row) return;
    const heard = row.status != null;
    const was = clean(json<{ text?: string; emoji?: string } | null>(row.status, null));
    if (heard && JSON.stringify(was) === JSON.stringify(now)) return;
    const at = ts ?? Date.now();
    host.db.query('UPDATE identity SET status = ? WHERE id = ?').run(JSON.stringify({ ...now, at }), iid);
    dirtied = true;
    const r = host.retention();
    if (heard && r.adversarial && r.statuses) logChange(host, 'identity', iid, 'status', was, now, accountId, at);
  });
  if (dirtied) host.dirty.identities.add(iid);
}

export function setPresence(host: MessagesHost, iid: string, state: P.PresenceView['state'], devices: P.PresenceView['devices'], accountId: string | null, ts?: number): void {
  if (!host.logsPresence() || !PRESENCE_STATES.has(state)) return;
  const on = [...new Set((devices ?? []).filter((d) => PRESENCE_DEVICES.has(d)))].sort();
  const now = JSON.stringify({ state, ...(on.length && state !== 'offline' ? { devices: on } : {}) });
  const at = ts ?? Date.now();
  writeTx(host.db, () => {
    const last = query<TableRow<'change_log', 'new' | 'at'>>(host.db, `SELECT new, at FROM change_log WHERE target_kind = 'identity' AND target_id = ? AND field = 'presence' ORDER BY at DESC, id DESC LIMIT 1`).get(iid);
    // If an observation gap occurred after the last logged state, write a fresh confirmation so presence history
    // knows monitoring resumed even when the identity came back in the same state.
    if (last?.new === now && !hasGapBetween(host.db, accountId, last.at as number, at)) return;
    host.db
      .query(`INSERT INTO change_log (target_kind, target_id, field, old, new, at, account_id) VALUES ('identity', ?, 'presence', ?, ?, ?, ?)`)
      .run(iid, last?.new ?? null, now, at, accountId);
    host.db.query(`DELETE FROM change_log WHERE id IN (SELECT id FROM change_log WHERE target_kind = 'identity' AND target_id = ? AND field = 'presence' ORDER BY at DESC, id DESC LIMIT -1 OFFSET 1000)`).run(iid);
  });
}

export function memberCoverage(host: MessagesHost, spaceId: string): P.MemberCoverageView | undefined {
  if (!host.recordsMembers()) return undefined;
  const seen = host.db.query('SELECT COUNT(*) AS n, MAX(last_seen) AS last FROM membership WHERE space_id = ?').get(spaceId) as Row;
  const cov = query<TableRow<'member_coverage', 'total' | 'online' | 'reported_at'>>(host.db, 'SELECT total, online, reported_at FROM member_coverage WHERE space_id = ?').get(spaceId);
  const total = cov?.total ?? undefined;
  return {
    seen: seen.n,
    ...(total !== undefined ? { total } : {}),
    ...(cov?.online != null ? { online: cov.online } : {}),
    ...(total ? { fraction: Math.min(1, seen.n / total) } : {}),
    ...(seen.last != null ? { lastSeenAt: seen.last } : {}),
    ...(cov ? { reportedAt: cov.reported_at } : {}),
  };
}

export function memberOf(host: MessagesHost, identityIds: string[]): NonNullable<P.ProfileView['memberOf']> {
  if (!host.recordsMembers() || !identityIds.length) return [];
  const rows = query<TableRow<'membership', 'space_id' | 'nick' | 'roles' | 'joined_at' | 'last_seen'>>(host.db, `SELECT space_id, nick, roles, joined_at, last_seen FROM membership WHERE identity_id IN (SELECT value FROM json_each(?)) ORDER BY last_seen DESC LIMIT 200`).all(JSON.stringify(identityIds));
  const out = new Map<string, NonNullable<P.ProfileView['memberOf']>[number]>();
  for (const r of rows) {
    if (out.has(r.space_id as string)) continue;
    const roles = json<string[] | null>(r.roles, null);
    out.set(r.space_id as string, {
      spaceId: r.space_id,
      ...(r.nick ? { nick: r.nick } : {}),
      ...(roles?.length ? { roles } : {}),
      ...(r.joined_at != null ? { joinedAt: r.joined_at } : {}),
      lastSeenAt: r.last_seen,
    });
  }
  return [...out.values()];
}

export function forgetMembers(host: MessagesHost, spaceId: string): void {
  host.db.query('DELETE FROM membership WHERE space_id = ?').run(spaceId);
  host.db.query('DELETE FROM member_coverage WHERE space_id = ?').run(spaceId);
  deletePlaceMembers(host.db, 'space', spaceId);
}

export function messageEvent(host: MessagesHost, messageId: string, kind: P.MessageEventView['kind'], data: unknown, actorId: string | null, accountId: string | null, at = Date.now()): void {
  const d = data === undefined ? null : JSON.stringify(data);
  if (kind === 'pin' || kind === 'unpin') {
    // Compare with the preceding transition at the event's own time. This
    // catches historical replays without losing rapid pin/unpin sequences.
    const last = query<TableRow<'message_event', 'id' | 'at' | 'kind' | 'data' | 'actor_id'>>(host.db,
      `SELECT id, CASE WHEN confirmed_at <= ? THEN confirmed_at ELSE at END AS at, kind, data, actor_id
       FROM message_event WHERE message_id = ? AND kind IN ('pin', 'unpin')
       AND at <= ? ORDER BY at DESC, id DESC LIMIT 1`).get(at, messageId, at);
    if (last?.kind === kind && last.data === d && last.actor_id === actorId && last.at > at - 10 * 60_000) {
      // A new network list can confirm a re-pin between two unpins even
      // when the network never emitted the corresponding pin event.
      if (last.at === at) return;
      if (kind === 'pin' || !host.db.query(
        `SELECT 1 FROM message m JOIN conversation c ON c.id = m.conversation_id
         JOIN (SELECT target_id, data, COALESCE(json_extract(data, '$.pinned.observedAt'), fetched_at) AS pins_at FROM about) a
           ON a.target_id IN (c.id, c.parent_id) OR a.target_id IN (
           SELECT parent_id FROM space_edge WHERE child_kind = 'conversation' AND child_id IN (c.id, c.parent_id)
         )
         JOIN json_each(a.data, '$.pinned.messages') p
         WHERE m.id = ? AND a.pins_at > ? AND a.pins_at <= ? AND p.value = m.native_id LIMIT 1`
      ).get(messageId, last.at, at)) {
        // Keep a single history entry, but do not let a late snapshot undo
        // this observation or a historical replay move it backwards.
        const updated = host.db.query('UPDATE message_event SET confirmed_at = ? WHERE id = ? AND (confirmed_at IS NULL OR confirmed_at < ?)').run(at, last.id, at);
        if (updated.changes) host.dirty.messages.set(messageId, true);
        return;
      }
    }
  } else {
    const dup = host.db
      .query('SELECT 1 FROM message_event WHERE message_id = ? AND kind = ? AND data IS ? AND actor_id IS ? AND at > ?')
      .get(messageId, kind, d, actorId, at - 10 * 60_000);
    if (dup) return;
  }
  host.db.query('INSERT INTO message_event (message_id, kind, data, actor_id, at, account_id) VALUES (?, ?, ?, ?, ?, ?)').run(messageId, kind, d, actorId, at, accountId);
  host.dirty.messages.set(messageId, true);
}

/**
 * A message already counted by attention.ts can have started, held or answered a turn. Mark the fold for
 * immediate replay in the same transaction as the deletion, even if the hub stops before the next flush.
 * A message beyond the cursor will already be gone when the fold reaches it.
 */
function invalidateRemovedMessage(host: MessagesHost, cid: string, id: string) {
  host.db.query(`UPDATE conv_feature SET stale_at = 0 WHERE conversation_id = ? AND stale_at IS NOT 0
    AND (cursor_ts, cursor_rid) >= (SELECT ts, rowid FROM message WHERE id = ? AND kind != 'system')`).run(cid, id);
}

// Deleting without retention and explicitly forgetting a retained message remove the same related
// content. Only Forget records a decision that also blocks an intentional backup import.
function clearMessageCopies(host: MessagesHost, idsJson: string) {
  preferences(host.db).eraseTopics(idsJson);
  for (const table of ['attachment', 'forward_sent', 'poll_state', 'poll_vote', 'import_conflict']) {
    host.db.query(`DELETE FROM ${table} WHERE message_id IN (SELECT value FROM json_each(?))`).run(idsJson);
  }
  host.db.query(`DELETE FROM message_event WHERE kind = 'edit' AND message_id IN (SELECT value FROM json_each(?))`).run(idsJson);
  host.db.query('UPDATE notification SET title = NULL, body = NULL, look = NULL WHERE message_id IN (SELECT value FROM json_each(?))').run(idsJson);
  // Keep the retry outcome without the sent payload (send_queue_settled).
  const removed = host.db.query(`DELETE FROM send_queue WHERE state = 'sent' AND message_id IN (SELECT value FROM json_each(?))`).run(idsJson);
  if (removed.changes) host.dirty.sends = true;
  host.db.query('UPDATE saved_message SET summary = NULL WHERE message_id IN (SELECT value FROM json_each(?))').run(idsJson);
}

export function goneMessage(host: MessagesHost, acc: AccountRow, id: string, how: 'deleted' | 'disappeared'): void {
  const m = query<TableRow<'message', 'conversation_id' | 'author_id' | 'deleted' | 'ts' | 'kind'>>(host.db, 'SELECT conversation_id, author_id, deleted, ts, kind FROM message WHERE id = ?').get(id);
  if (!m || m.deleted) return;
  if (m.kind === 'system') refreshNeighbours(host, m.conversation_id, m.ts, id);
  invalidateRemovedMessage(host, m.conversation_id, id);
  const keep = host.keeps(how === 'disappeared' ? 'disappearing' : 'deleted', acc) && !(how === 'deleted' && host.isSelf(m.author_id));
  if (keep) host.db.query('UPDATE message SET deleted = 1, gone_how = ?, gone_at = ? WHERE id = ?').run(how, Date.now(), id);
  else {
    host.db.query(`UPDATE message SET deleted = 1, body = '', extra = NULL, gone_how = ?, gone_at = ? WHERE id = ?`).run(how, Date.now(), id);
    clearMessageCopies(host, JSON.stringify([id]));
  }
  if (how === 'deleted') {
    const conv = query<TableRow<'conversation', 'last_message_id' | 'last_message_at'>>(host.db, 'SELECT last_message_id, last_message_at FROM conversation WHERE id = ?').get(m.conversation_id);
    if (conv && (conv.last_message_id === id || (conv.last_message_id == null && conv.last_message_at === m.ts))) {
      refreshConversationLastMessage(host.db, m.conversation_id as string);
    }
  }
  host.dirty.messages.set(id, true);
  host.dirty.conversations.add(m.conversation_id as string);
}

export function changes(
  host: MessagesHost,
  targets: { kind: P.ChangeView['target']['kind']; id: string }[],
  limit = 100,
  pick: { fields?: string[]; except?: string[]; rolesOf?: string[]; account?: string; from?: number; to?: number } = {},
): P.ChangeView[] {
  if (!targets.length) return [];
  const args: (string | number)[] = [];
  const watched = host.retention().adversarial ? '' : ` AND NOT (target_kind = 'identity' AND field IN ('status', 'presence', 'voice'))`;
  const fields = pick.fields ?? [];
  const only = fields.length === 1 ? ' AND field = ?' : fields.length ? ` AND field IN (SELECT value FROM json_each(?))` : '';
  if (fields.length) args.push(fields.length === 1 ? fields[0] : JSON.stringify(fields));
  const not = pick.except?.length ? ` AND field NOT IN (SELECT value FROM json_each(?))` : '';
  if (pick.except?.length) args.push(JSON.stringify(pick.except));
  const scope = pick.account ? ' AND account_id = ? AND reassigned = 0' : '';
  if (pick.account) args.push(pick.account);
  const spanClause = `${pick.from !== undefined ? ' AND at >= ?' : ''}${pick.to !== undefined ? ' AND at <= ?' : ''}`;
  if (pick.from !== undefined) args.push(pick.from);
  if (pick.to !== undefined) args.push(pick.to);
  args.push(limit);
  // One ordered range per target, plus the roles they were given in groups if requested.
  const tail = `${watched}${only}${not}${scope}${spanClause} ORDER BY at DESC, id DESC LIMIT ?`;
  const byTarget = host.db.query(`SELECT * FROM change_log WHERE target_kind = ? AND target_id = ?${tail}`);
  const found = new Map<number, Row>();
  for (const t of targets) {
    for (const r of byTarget.all(t.kind, t.id, ...args) as Row[]) found.set(r.id, r);
  }
  if (pick.rolesOf?.length && host.retention().changes && (!fields.length || fields.includes('role')) && !pick.except?.includes('role')) {
    const roles = host.db.query(
      `SELECT * FROM change_log WHERE field = 'role' AND target_kind IN ('space', 'conversation')
       AND json_extract(coalesce(new, old), '$.identityId') IN (SELECT value FROM json_each(?))${tail}`,
    );
    for (const r of roles.all(JSON.stringify(pick.rolesOf), ...args) as Row[]) found.set(r.id, r);
  }
  const rows = [...found.values()].sort((a, b) => b.at - a.at || b.id - a.id).slice(0, limit < 0 ? undefined : limit);
  const val = (r: Row, v: string | null): unknown => {
    const x = json<unknown>(v, null);
    return (r.field === 'avatar' || r.field === 'banner') && typeof x === 'string' ? host.media(x, r.account_id) : x;
  };
  return rows.map((r) => {
    const o = val(r, r.old);
    const n = val(r, r.new);
    const whose = r.field === 'member' ? (n ?? o) : r.field === 'role' ? ((n ?? o) as { identityId?: string } | null)?.identityId : undefined;
    return {
      id: r.id,
      target: { kind: r.target_kind, id: r.target_id },
      field: r.field,
      old: o,
      new: n,
      at: r.at,
      ...(r.actor_id ? { actorId: r.actor_id } : {}),
      ...(typeof whose === 'string' ? { identityId: whose } : {}),
    };
  });
}

export function messageChanges(host: MessagesHost, id: string, account?: string): P.ChangeView[] | null {
  const m = query<TableRow<'message', 'conversation_id' | 'ts' | 'kind' | 'deleted' | 'imported'>>(host.db, 'SELECT conversation_id, ts, kind, deleted, imported FROM message WHERE id = ?').get(id);
  if (!m) return null;
  if (m.kind !== 'system' || m.deleted || m.imported) return [];
  if (account && !host.db.query('SELECT 1 FROM message_seen WHERE message_id = ? AND account_id = ? AND mention IS NOT -1').get(id, account)) return [];
  const near = (op: '<' | '>') =>
    (host.db.query(`SELECT ${op === '<' ? 'MAX' : 'MIN'}(ts) AS ts FROM message WHERE conversation_id = ? AND kind = 'system' AND deleted = 0 AND imported = 0 AND ts ${op} ?`).get(m.conversation_id, m.ts) as Row | null)?.ts as number | null;
  const prev = near('<');
  const next = near('>');
  const from = Math.max(m.ts - SYSTEM_LEAD, prev !== null ? Math.floor((prev + m.ts) / 2) + 1 : -Infinity);
  const to = Math.min(m.ts + SYSTEM_TAIL, next !== null ? Math.floor((m.ts + next) / 2) : Infinity);
  return changes(host, [{ kind: 'conversation', id: m.conversation_id }], 50, { account, from, to, except: ['status', 'presence', 'voice'] });
}

function isTrackableSelf(host: MessagesHost, r: Row, extra: Record<string, unknown>): boolean {
  return (
    !!r.author_id &&
    host.isSelf(r.author_id as string) &&
    r.kind !== 'system' &&
    r.kind !== 'call' &&
    !r.imported &&
    !extra.feed &&
    !extra.post &&
    !extra.sms
  );
}

export function messageHistory(host: MessagesHost, id: string): P.MessageHistoryView | null {
  const m = query<TableRow<'message', 'body' | 'ts' | 'edited_ts' | 'author_id' | 'kind' | 'imported' | 'extra'>>(host.db, 'SELECT body, ts, edited_ts, author_id, kind, imported, extra FROM message WHERE id = ?').get(id);
  if (!m) return null;
  const evs = query<TableRow<'message_event'>>(host.db, 'SELECT * FROM message_event WHERE message_id = ? ORDER BY at, id').all(id);
  const edits = evs.filter((e) => e.kind === 'edit');
  const versions = edits.map((e, i) => ({ body: json<{ body?: string }>(e.data, {}).body ?? '', at: i === 0 ? (m.ts as number) : (edits[i - 1]!.at as number) }));
  versions.push({ body: m.body, at: edits.at(-1)?.at ?? m.edited_ts ?? m.ts });
  const events = evs.filter((e) => e.kind !== 'edit').map((e): P.MessageEventView => {
    const base = { kind: e.kind as P.MessageEventView['kind'], at: e.at, ...(e.actor_id ? { actorId: e.actor_id } : {}) };
    return e.kind === 'unreact' ? { ...base, ...unreactView(e.data) } : { ...base, data: json(e.data, null) };
  });
  const reactions = query<TableRow<'reaction', 'identity_id' | 'key' | 'style' | 'at' | 'at_exact'>>(host.db, 'SELECT identity_id, key, style, at, at_exact FROM reaction WHERE message_id = ? AND at IS NOT NULL ORDER BY at').all(id).map((r) => ({
    identityId: r.identity_id,
    key: r.key,
    style: r.style as P.ReactionStyle,
    at: r.at!,
    ...(r.at_exact ? {} : { seen: true as const }),
  }));
  const receipts = query<TableRow<'receipt', 'identity_id' | 'state' | 'at'>>(host.db, 'SELECT identity_id, state, at FROM receipt WHERE message_id = ? ORDER BY at').all(id).map((r) => ({ identityId: r.identity_id, state: r.state as P.ReceiptState, at: r.at }));
  const extra = json<Record<string, unknown>>(m.extra, {});
  let sentFrom: 'dither' | 'platform' | undefined;
  if (isTrackableSelf(host, m, extra)) {
    if (host.db.query('SELECT 1 FROM message_sent_here WHERE message_id = ?').get(id)) sentFrom = 'dither';
    else if ((m.ts as number) >= host.originTrackedSince && !host.isPendingSend(id)) sentFrom = 'platform';
  }
  const ids = [...new Set([...events.flatMap((e) => (e.actorId ? [e.actorId] : [])), ...reactions.map((r) => r.identityId), ...receipts.map((r) => r.identityId)])];
  return { versions, events, reactions, receipts, ...(sentFrom ? { sentFrom } : {}), identities: host.identitiesByIds(ids) };
}

export function reactorsView(host: MessagesHost, messageId: string, key: string, style: P.ReactionStyle): P.MessageReactorsView {
  const r = messageView(host, messageId)?.reactions.find((x) => x.key === key && x.style === style);
  const takenBack = (query<TableRow<'message_event', 'actor_id' | 'data' | 'at'>>(host.db, `SELECT actor_id, data, at FROM message_event WHERE message_id = ? AND kind = 'unreact' AND actor_id IS NOT NULL ORDER BY at, id`).all(messageId))
    .map((e) => ({ actorId: e.actor_id as string, at: e.at as number, ...unreactView(e.data) }))
    .filter((e) => e.data.key === key && e.data.style === style)
    .map(({ actorId, at, seen, data: d }): P.ReactionTakenBack => ({
      identityId: actorId,
      at,
      ...(seen ? { seen } : {}),
      ...(d.added != null ? { added: d.added, ...(d.addedSeen ? { addedSeen: true as const } : {}) } : {}),
      ...(d.cleared ? { cleared: true as const } : {}),
    }));
  const ids = [...new Set([...(r?.identityIds ?? []), ...takenBack.map((t) => t.identityId)])];
  return {
    count: r?.count ?? 0,
    identityIds: r?.identityIds ?? [],
    ...(r?.at ? { at: r.at } : {}),
    ...(r?.seenAt ? { seenAt: r.seenAt } : {}),
    takenBack,
    identities: host.identitiesByIds(ids),
  };
}

// The settings indicator and the action must find exactly the same messages, including preview-only rows.
const KEPT_GONE = `deleted = 1 AND gone_how = ? AND (body != '' OR extra IS NOT NULL
  OR EXISTS (SELECT 1 FROM attachment WHERE message_id = message.id)
  OR EXISTS (SELECT 1 FROM forward_sent WHERE message_id = message.id)
  OR EXISTS (SELECT 1 FROM import_conflict WHERE message_id = message.id)
  OR EXISTS (SELECT 1 FROM notification WHERE message_id = message.id AND (title IS NOT NULL OR body IS NOT NULL OR look IS NOT NULL))
  OR EXISTS (SELECT 1 FROM send_queue WHERE message_id = message.id AND state = 'sent')
  OR EXISTS (SELECT 1 FROM saved_message WHERE message_id = message.id AND summary IS NOT NULL)
  OR EXISTS (SELECT 1 FROM message_event WHERE message_id = message.id AND kind = 'edit'))`;

export function keptKinds(host: MessagesHost): Record<P.KeptKind, boolean> {
  const any = (sql: string, ...args: string[]) => (host.db.query(`SELECT EXISTS (${sql}) AS hit`).get(...args) as Row).hit === 1;
  const gone = `SELECT 1 FROM message WHERE ${KEPT_GONE}`;
  const logged = `SELECT 1 FROM change_log WHERE target_kind = 'identity' AND field = ?`;
  return {
    deleted: any(gone, 'deleted'),
    disappeared: any(gone, 'disappeared'),
    edits: any(`SELECT 1 FROM message_event WHERE kind = 'edit'`),
    reactions: any(`SELECT 1 FROM message_event WHERE kind = 'unreact'`),
    receipts: any('SELECT 1 FROM receipt'),
    changes: any('SELECT 1 FROM change_log') || any(`SELECT 1 FROM message_event WHERE kind IN ('pin', 'unpin')`),
    statuses: any(logged, 'status'),
    presence: any(logged, 'presence'),
    members: any('SELECT 1 FROM membership'),
    voice: voiceKept(host as never) || activityPeopleKept(host as never),
    profiles: any('SELECT 1 FROM profile_version'),
  };
}

export function eraseKept(host: MessagesHost, what: P.KeptKind): number {
  const dirtyMsgs: string[] = [];
  const count = host.db
    .transaction(() => {
      if (what === 'members') {
        host.db.query('DELETE FROM member_coverage').run();
        host.db.query(`DELETE FROM place_member WHERE source IN ('seen', 'walk')`).run();
        return host.db.query('DELETE FROM membership').run().changes;
      }
      if (what === 'voice') return eraseVoice(host as never) + eraseActivityPeople(host as never);
      if (what === 'profiles') return host.db.query('DELETE FROM profile_version').run().changes;
      if (what === 'statuses' || what === 'presence') {
        return host.db.query(`DELETE FROM change_log WHERE target_kind = 'identity' AND field = ?`).run(what === 'statuses' ? 'status' : 'presence').changes;
      }
      const collect = (sql: string) => {
        for (const r of host.db.query(sql).all() as Row[]) dirtyMsgs.push(r.message_id as string);
      };
      if (what === 'edits' || what === 'reactions') {
        const kind = what === 'edits' ? 'edit' : 'unreact';
        collect(`SELECT DISTINCT message_id FROM message_event WHERE kind = '${kind}'`);
        return host.db.query('DELETE FROM message_event WHERE kind = ?').run(kind).changes;
      }
      if (what === 'receipts') {
        collect('SELECT DISTINCT message_id FROM receipt');
        return host.db.query('DELETE FROM receipt').run().changes;
      }
      if (what === 'changes') {
        collect(`SELECT DISTINCT message_id FROM message_event WHERE kind IN ('pin', 'unpin')`);
        const pins = host.db.query(`DELETE FROM message_event WHERE kind IN ('pin', 'unpin')`).run().changes;
        host.db.query('UPDATE identity SET status = NULL WHERE status IS NOT NULL').run();
        return pins + host.db.query('DELETE FROM change_log').run().changes;
      }
      const ids = query<TableRow<'message', 'id'>>(host.db, `SELECT id FROM message WHERE ${KEPT_GONE}`).all(what).map((r) => r.id);
      if (ids.length) {
        const idsJson = JSON.stringify(ids);
        // Commit the decision with the payload removal. Updating body and extra and deleting attachments
        // also refreshes all three full-text indexes through the normal search triggers.
        host.db.query(`INSERT OR IGNORE INTO message_forget (message_id, conversation_id)
                       SELECT id, conversation_id FROM message WHERE id IN (SELECT value FROM json_each(?))`).run(idsJson);
        host.db.query(`UPDATE message SET body = '', extra = NULL WHERE id IN (SELECT value FROM json_each(?))`).run(idsJson);
        clearMessageCopies(host, idsJson);
        for (const id of ids) dirtyMsgs.push(id);
      }
      return ids.length;
    })
    .immediate();
  for (const id of dirtyMsgs) host.dirty.messages.set(id, true);
  return count;
}

// ------------------------------------------------------------ triage writes

export function setTriage(
  host: MessagesHost,
  messageId: string,
  t: Pick<P.TriageView, 'decision' | 'score' | 'reasons' | 'decidedBy' | 'probs'> & { shadow?: P.TriageProbs; loud?: StoredLoud; value?: MessageValue },
  facts?: unknown,
): void {
  host.db
    .query(
      `INSERT INTO triage (message_id, decision, score, reasons, decided_by, facts, probs, shadow, loud, loud_view, value_json, created_at, message_ts)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, (SELECT ts FROM message WHERE id = ?1))
       ON CONFLICT (message_id) DO UPDATE SET decision = excluded.decision, score = excluded.score, reasons = excluded.reasons,
         decided_by = excluded.decided_by, facts = COALESCE(excluded.facts, facts), probs = excluded.probs, shadow = excluded.shadow,
         loud = excluded.loud, loud_view = excluded.loud_view, value_json = excluded.value_json, created_at = COALESCE(triage.created_at, excluded.created_at), message_ts = excluded.message_ts`,
    )
    .run(
      messageId,
      t.decision,
      t.score,
      JSON.stringify(t.reasons),
      t.decidedBy,
      facts ? JSON.stringify(facts) : null,
      t.probs ? JSON.stringify(t.probs) : null,
      t.shadow ? JSON.stringify(t.shadow) : null,
      t.loud ? t.loud.loudness : null,
      t.loud ? JSON.stringify(t.loud) : null,
      t.value ? JSON.stringify(t.value) : null,
      Date.now(),
    );
}

export function triageMark(host: MessagesHost, messageId: string, marks: P.TriageMarks, now = Date.now()): void {
  const t = query<TableRow<'triage', 'alert_mark' | 'less_mark'>>(host.db, 'SELECT alert_mark, less_mark FROM triage WHERE message_id = ?').get(messageId);
  if (!t) return;
  marks = replaceDirection(host.db, messageId, marks);
  const flag = (v: boolean | null | undefined, was: number | null) => (v === undefined ? was : v === null ? null : v ? 1 : 0);
  const alert = flag(marks.alert, t.alert_mark);
  const less = marks.less === undefined ? t.less_mark : marks.less ? 1 : null;
  host.db.query('UPDATE triage SET alert_mark = ?, less_mark = ?, marked_at = ? WHERE message_id = ?').run(alert, less, alert === null && less === null ? null : now, messageId);
  host.dirty.messages.set(messageId, true);
}

export function setTriageFacts(host: MessagesHost, messageId: string, facts: unknown): void {
  host.db.query('UPDATE triage SET facts = ? WHERE message_id = ?').run(JSON.stringify(facts), messageId);
}

// ------------------------------------------------------------ reactions

export function markReacted(host: MessagesHost, mid: string): void {
  host.dirty.messages.set(mid, host.dirty.messages.get(mid) ?? false);
}

function putEmoji(host: MessagesHost, network: P.Network, e: P.CustomEmojiFact): void {
  host.db
    .query(
      `INSERT INTO custom_emoji (network, key, name, url, animated) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (network, key) DO UPDATE SET name = excluded.name, url = excluded.url, animated = excluded.animated`,
    )
    .run(network, e.key, e.name, e.url, e.animated ? 1 : 0);
}

function selfReactions(host: MessagesHost, mid: string): string {
  return (query<TableRow<'reaction', 'identity_id' | 'key' | 'style'>>(host.db, 'SELECT identity_id, key, style FROM reaction WHERE message_id = ? ORDER BY identity_id, key, style').all(mid))
    .filter((r) => host.isSelf(r.identity_id))
    .map((r) => `${r.key}|${r.style}`)
    .join('\n');
}

function noteSelfReactions(host: MessagesHost, mid: string, before: string): void {
  if (selfReactions(host, mid) === before) return;
  const m = query<TableRow<'message', 'conversation_id'>>(host.db, 'SELECT conversation_id FROM message WHERE id = ?').get(mid);
  if (m) host.selfReacted.add(m.conversation_id as string);
}

export function takenBack(host: MessagesHost, acc: AccountRow, mid: string, iid: string, key: string, style: string, was: Row, when: { at: number; exact: boolean }, cleared = false): void {
  if ((!cleared && host.isSelf(iid)) || !host.keeps('reactions', acc)) return;
  const data = {
    key,
    style,
    ...(cleared ? { cleared: true } : {}),
    ...(when.exact ? { exact: true } : {}),
    ...(was.at != null ? { added: was.at, ...(was.at_exact ? { addedExact: true } : {}) } : {}),
  };
  messageEvent(host, mid, 'unreact', data, iid, acc.id, when.at);
}

function dropEmptyTallies(host: MessagesHost, mid: string): void {
  host.db
    .query(
      `DELETE FROM reaction_tally WHERE message_id = ? AND COALESCE(count, 0) <= 0 AND NOT EXISTS (
         SELECT 1 FROM reaction r WHERE r.message_id = reaction_tally.message_id AND r.key = reaction_tally.key AND r.style = reaction_tally.style)`,
    )
    .run(mid);
}

function putReactor(host: MessagesHost, mid: string, iid: string, key: string, style: string, ts: number | null, heard: number | null): boolean {
  const added = host.db.query('INSERT OR IGNORE INTO reaction (message_id, identity_id, key, style, at, at_exact) VALUES (?, ?, ?, ?, ?, ?)').run(mid, iid, key, style, ts ?? heard, ts !== null ? 1 : 0).changes > 0;
  if (!added && ts !== null) {
    host.db.query('UPDATE reaction SET at = ?, at_exact = 1 WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ? AND (at IS NULL OR at_exact = 0)').run(ts, mid, iid, key, style);
  }
  return added;
}

function applyReactionAs(host: MessagesHost, acc: AccountRow, mid: string, ev: Extract<P.AdapterEvent, { t: 'reaction' }>, iid: string): void {
  const key = canonicalReactionKey(ev.key);
  const style = ev.style ?? 'normal';
  const ts = reactionTs(ev.ts);
  const when = { at: ts ?? Date.now(), exact: ts !== null };
  if (ev.emoji) putEmoji(host, acc.network, ev.emoji);
  if (ev.remove) {
    const was = query<TableRow<'reaction', 'at' | 'at_exact'>>(host.db, 'SELECT at, at_exact FROM reaction WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ?').get(mid, iid, key, style);
    if (was) {
      host.db.query('DELETE FROM reaction WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ?').run(mid, iid, key, style);
      takenBack(host, acc, mid, iid, key, style, was, when);
    }
    if (was || !host.isSelf(iid)) host.db.query('UPDATE reaction_tally SET count = count - 1 WHERE message_id = ? AND key = ? AND style = ? AND count IS NOT NULL').run(mid, key, style);
    dropEmptyTallies(host, mid);
    return;
  }
  if (REACTION_RULES[acc.network].exclusive) {
    const others = query<TableRow<'reaction', 'key' | 'style' | 'at' | 'at_exact'>>(host.db, 'SELECT key, style, at, at_exact FROM reaction WHERE message_id = ? AND identity_id = ? AND NOT (key = ? AND style = ?)').all(mid, iid, key, style);
    for (const o of others) {
      host.db.query('DELETE FROM reaction WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ?').run(mid, iid, o.key, o.style);
      host.db.query('UPDATE reaction_tally SET count = count - 1 WHERE message_id = ? AND key = ? AND style = ? AND count IS NOT NULL').run(mid, o.key, o.style);
      takenBack(host, acc, mid, iid, o.key, o.style, o, when);
    }
    dropEmptyTallies(host, mid);
  }
  const added = putReactor(host, mid, iid, key, style, ts, when.at);
  host.db.query('INSERT OR IGNORE INTO reaction_tally (message_id, key, style) VALUES (?, ?, ?)').run(mid, key, style);
  if (added) {
    host.db.query('UPDATE reaction_tally SET count = count + 1 WHERE message_id = ? AND key = ? AND style = ? AND count IS NOT NULL').run(mid, key, style);
    if (host.onReactionAdded) {
      const msg = query<TableRow<'message', 'conversation_id'>>(host.db, 'SELECT conversation_id FROM message WHERE id = ?').get(mid);
      if (msg) host.onReactionAdded({ conversationId: msg.conversation_id, messageId: mid, authorId: iid, key, ts: when.at });
    }
  }
  if (ev.colors?.length) host.db.query('UPDATE reaction_tally SET colors = ? WHERE message_id = ? AND key = ? AND style = ?').run(JSON.stringify(ev.colors), mid, key, style);
}

export function applyReaction(host: MessagesHost, acc: AccountRow, mid: string, ev: Extract<P.AdapterEvent, { t: 'reaction' }>): void {
  const iid = host.ensureIdentity(acc, ev.author);
  if (host.isSelf(iid)) {
    const before = selfReactions(host, mid);
    applyReactionAs(host, acc, mid, ev, iid);
    noteSelfReactions(host, mid, before);
  } else applyReactionAs(host, acc, mid, ev, iid);
}

function applySnapshot(host: MessagesHost, acc: AccountRow, mid: string, facts: P.ReactionFact[], existed: boolean): void {
  const now = Date.now();
  const present = new Set(facts.map((r) => `${r.style ?? 'normal'}|${canonicalReactionKey(r.key)}`));
  for (const t of query<TableRow<'reaction_tally', 'key' | 'style'>>(host.db, 'SELECT key, style FROM reaction_tally WHERE message_id = ?').all(mid)) {
    if (present.has(`${t.style}|${t.key}`)) continue;
    host.db.query('DELETE FROM reaction WHERE message_id = ? AND key = ? AND style = ?').run(mid, t.key, t.style);
    host.db.query('DELETE FROM reaction_tally WHERE message_id = ? AND key = ? AND style = ?').run(mid, t.key, t.style);
  }
  for (const r of facts) {
    const key = canonicalReactionKey(r.key);
    const style = r.style ?? 'normal';
    if (r.emoji) putEmoji(host, acc.network, r.emoji);
    const authors = r.authors.map((a) => host.ensureIdentity(acc, a));
    if (r.count === undefined) {
      for (const x of query<TableRow<'reaction', 'identity_id'>>(host.db, 'SELECT identity_id FROM reaction WHERE message_id = ? AND key = ? AND style = ?').all(mid, key, style)) {
        if (!authors.includes(x.identity_id as string)) host.db.query('DELETE FROM reaction WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ?').run(mid, x.identity_id, key, style);
      }
    } else if (acc.self_identity && !authors.includes(acc.self_identity)) {
      host.db.query('DELETE FROM reaction WHERE message_id = ? AND identity_id = ? AND key = ? AND style = ?').run(mid, acc.self_identity, key, style);
    }
    r.authors.forEach((native, i) => putReactor(host, mid, authors[i]!, key, style, reactionTs(r.at?.[native]), existed ? now : null));
    host.db
      .query(
        `INSERT INTO reaction_tally (message_id, key, style, count, colors) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (message_id, key, style) DO UPDATE SET count = excluded.count, colors = COALESCE(excluded.colors, colors)`,
      )
      .run(mid, key, style, r.count ?? null, r.colors?.length ? JSON.stringify(r.colors) : null);
  }
  dropEmptyTallies(host, mid);
}

function reactionSnapshot(host: MessagesHost, acc: AccountRow, mid: string, facts: P.ReactionFact[], existed = true): void {
  if (!existed) return applySnapshot(host, acc, mid, facts, false);
  const before = selfReactions(host, mid);
  applySnapshot(host, acc, mid, facts, true);
  noteSelfReactions(host, mid, before);
}

function emojiView(host: MessagesHost, row: Row | undefined, accountId: string | null | undefined): P.CustomEmojiView | undefined {
  return row && { key: row.key, name: row.name, url: host.media(row.url, accountId) ?? '', animated: !!row.animated };
}

export function customEmoji(host: MessagesHost, network: P.Network, key: string): P.CustomEmojiFact | undefined {
  const r = query<TableRow<'custom_emoji'>>(host.db, 'SELECT * FROM custom_emoji WHERE network = ? AND key = ?').get(network, key);
  return r ? { key: r.key, name: r.name, url: r.url, animated: !!r.animated } : undefined;
}

export function reactionContextView(host: MessagesHost, accountId: string, network: P.Network, ctx: P.ReactionContext): P.ReactionContextView {
  host.db
    .transaction(() => {
      for (const g of ctx.custom) for (const e of g.emoji) putEmoji(host, network, e);
    })
    .immediate();
  return {
    ...ctx,
    accountId,
    custom: ctx.custom.map((g) => ({
      id: g.id,
      name: g.name,
      icon: host.media(g.icon, accountId),
      emoji: g.emoji.map((e) => ({ key: e.key, name: e.name, url: host.media(e.url, accountId) ?? '', animated: !!e.animated })),
    })),
  };
}

export function reactionAccount(host: MessagesHost, messageId: string, key: string, style: P.ReactionStyle): string | null {
  const r = host.db
    .query(
      `SELECT a.id FROM reaction r JOIN account a ON a.self_identity = r.identity_id
       WHERE r.message_id = ? AND r.key = ? AND r.style = ? LIMIT 1`,
    )
    .get(messageId, canonicalReactionKey(key), style) as Row | null;
  return (r?.id as string | undefined) ?? null;
}

export function addKnownReactors(host: MessagesHost, acc: AccountRow, messageId: string, key: string, style: P.ReactionStyle, authors: string[], at?: Record<string, number>): void {
  const k = canonicalReactionKey(key);
  host.db
    .transaction(() => {
      for (const a of authors) putReactor(host, messageId, host.ensureIdentity(acc, a), k, style, reactionTs(at?.[a]), null);
    })
    .immediate();
  markReacted(host, messageId);
}

export function reactionUsage(host: MessagesHost): P.ReactionUsage[] {
  // Preload one non-demo account per network instead of issuing an N+1 query per custom-emoji row.
  const accountByNet = new Map<P.Network, string>();
  for (const a of query<TableRow<'account', 'id' | 'network'>>(host.db, 'SELECT id, network FROM account WHERE demo = 0').all()) {
    if (!accountByNet.has(a.network as P.Network)) accountByNet.set(a.network as P.Network, a.id as string);
  }
  const rows = host.db
    .query(
      `SELECT r.key, i.network, COUNT(*) AS n, e.key AS emoji_key, e.name, e.url, e.animated
       FROM reaction r
       JOIN account a ON a.self_identity = r.identity_id
       JOIN identity i ON i.id = r.identity_id
       LEFT JOIN custom_emoji e ON e.network = i.network AND e.key = r.key
       WHERE a.demo = 0 OR NOT EXISTS (SELECT 1 FROM account WHERE demo = 0)
       GROUP BY r.key, i.network ORDER BY n DESC LIMIT 120`,
    )
    .all() as Row[];
  return rows.map((r) => ({
    key: r.key,
    network: r.network,
    count: r.n,
    emoji: r.emoji_key ? emojiView(host, { key: r.emoji_key, name: r.name, url: r.url, animated: r.animated }, accountByNet.get(r.network as P.Network) ?? null) : undefined,
  }));
}

// ------------------------------------------------------------ message views, timelines, forwards, inbox

function forwardView(host: MessagesHost, network: P.Network, f: P.ForwardFact): P.ForwardView {
  const known = (table: string, id: string) => !!host.db.query(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
  const messageId = f.message && known('message', hubId('msg', network, f.message)) ? hubId('msg', network, f.message) : null;
  const original = messageId ? query<TableRow<'message', 'conversation_id' | 'author_id' | 'ts'>>(host.db, 'SELECT conversation_id, author_id, ts FROM message WHERE id = ?').get(messageId)! : null;
  const conversationId = original?.conversation_id ?? (f.conversation && known('conversation', hubId('cnv', network, f.conversation)) ? hubId('cnv', network, f.conversation) : null);
  const authorId = original?.author_id ?? (f.author && known('identity', hubId('idn', network, f.author)) ? hubId('idn', network, f.author) : null);
  const space = !conversationId && f.space ? query<TableRow<'space', 'name'>>(host.db, 'SELECT name FROM space WHERE id = ?').get(hubId('spc', network, f.space))?.name : null;
  return {
    messageId,
    conversationId,
    authorId,
    authorName: f.authorName ?? null,
    network,
    source: conversationId ? host.placeLabel(conversationId) : (space ?? null),
    ts: f.ts ?? original?.ts ?? null,
  };
}

function messageExtraView(host: MessagesHost, r: Row, extra: Record<string, unknown>, via: string | undefined) {
  return extraView(extra, r.reply_to_id, {
    identity: (native) => {
      const row = (/^\+\d+$/.test(native)
        ? host.db.query('SELECT id FROM identity WHERE network = ? AND handle = ? LIMIT 1').get(r.network, native)
        : host.db.query('SELECT id FROM identity WHERE id = ?').get(hubId('idn', r.network, native))) as Row | null;
      return (row?.id as string | undefined) ?? null;
    },
    isSelf: (native) => host.isSelf(hubId('idn', r.network, native)),
    media: (url) => host.media(url, via),
    stored: (id) => !!host.db.query('SELECT 1 FROM message WHERE id = ?').get(id),
  });
}

export function messageViews(host: MessagesHost, rows: Row[]): P.MessageView[] {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const idsJson = JSON.stringify(ids);
  const atts = query<TableRow<'attachment'>>(host.db, `SELECT * FROM attachment WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY position`).all(idsJson);
  const infos = atts.length ? infoFor(host.db, atts.map((a) => a.url as string)) : null;
  const reacts = query<TableRow<'reaction'>>(host.db, `SELECT * FROM reaction WHERE message_id IN (SELECT value FROM json_each(?))`).all(idsJson);
  const tallies = query<TableRow<'reaction_tally'>>(host.db, `SELECT * FROM reaction_tally WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY seq`).all(idsJson);
  const emoji = new Map(
    (
      host.db
        .query(`SELECT * FROM custom_emoji WHERE (network, key) IN (SELECT m.network, t.key FROM reaction_tally t JOIN message m ON m.id = t.message_id WHERE t.message_id IN (SELECT value FROM json_each(?)))`)
        .all(idsJson) as Row[]
    ).map((e) => [`${e.network}|${e.key}`, e]),
  );
  const seen = query<TableRow<'message_seen'>>(host.db, `SELECT * FROM message_seen WHERE message_id IN (SELECT value FROM json_each(?))`).all(idsJson);
  const tri = host.db
    .query(
      `SELECT t.*,
         (SELECT vote FROM attn_answer WHERE id = 'vote_' || t.message_id) AS rating,
         (SELECT CASE answer
            WHEN 'sound' THEN 'sooner'
            WHEN 'regular' THEN CASE band WHEN 'sound' THEN 'could_wait' ELSE 'louder' END
            WHEN 'silent' THEN 'quieter'
            WHEN 'inbox' THEN 'quieter'
            ELSE answer END
          FROM attn_answer WHERE message_id = t.message_id AND scope IS NULL AND reason IS NULL
            AND source IN ('sheet', 'notification')
            AND answer IN ('louder', 'quieter', 'sooner', 'could_wait', 'sound', 'regular', 'silent', 'inbox')
          ORDER BY at DESC LIMIT 1) AS bell_answer
       FROM triage t WHERE message_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idsJson) as Row[];
  const marks = new Map(
    query<TableRow<'reply_mark', 'message_id' | 'mark'>>(host.db, `SELECT message_id, mark FROM reply_mark WHERE message_id IN (SELECT value FROM json_each(?)) AND undone_at IS NULL`).all(idsJson).map((r) => [r.message_id, r.mark as P.ReplyMark]),
  );
  const sentForwards = new Map(
    query<TableRow<'forward_sent'>>(host.db, `SELECT * FROM forward_sent WHERE message_id IN (SELECT value FROM json_each(?))`).all(idsJson).map((f) => [f.message_id, json<P.ForwardView | null>(f.data, null)]),
  );
  const originSince = host.originTrackedSince;
  const needOriginCheck = rows.some((r) => !!r.author_id && host.isSelf(r.author_id as string) && (r.ts as number) >= originSince && !r.imported);
  const sentHere = needOriginCheck
    ? new Set(query<TableRow<'message_sent_here', 'message_id'>>(host.db, `SELECT message_id FROM message_sent_here WHERE message_id IN (SELECT value FROM json_each(?))`).all(idsJson).map((s) => s.message_id))
    : null;
  const by = <T extends Row>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) (m.get(x.message_id) ?? m.set(x.message_id, []).get(x.message_id)!).push(x);
    return m;
  };
  const A = by(atts);
  const R = by(reacts);
  const S = by(seen);
  // One indexed existence check in the page query batch, never a request per mounted line.
  const nearby = new Map<string, string[]>();
  const eligible = rows.filter(r => r.kind === 'system' && !r.deleted && !r.imported);
  if (eligible.length) {
    const matches = query<{ id: string; account_id: string }>(host.db, `SELECT m.id, s.account_id FROM message m
      JOIN message_seen s ON s.message_id = m.id WHERE m.id IN (SELECT value FROM json_each(?))
      AND s.mention IS NOT -1
      AND EXISTS (SELECT 1 FROM change_log c WHERE c.target_kind = 'conversation' AND c.target_id = m.conversation_id
        AND c.at BETWEEN m.ts - ? AND m.ts + ? AND c.field NOT IN ('status','voice','presence')
        AND c.account_id = s.account_id AND c.reassigned = 0
        -- Same nearest-line midpoint as messageChanges. Ties go to the earlier timestamp.
        AND NOT EXISTS (SELECT 1 FROM message n WHERE n.conversation_id = m.conversation_id AND n.kind = 'system' AND n.deleted = 0 AND n.imported = 0
          AND n.ts BETWEEN min(m.ts, 2*c.at - m.ts) AND max(m.ts, 2*c.at - m.ts - 1) AND n.ts <> m.ts)
      ) ORDER BY s.account_id`)
      .all(JSON.stringify(eligible.map(r => r.id)), SYSTEM_LEAD, SYSTEM_TAIL);
    for (const row of matches) {
      const accounts = nearby.get(row.id) ?? [];
      accounts.push(row.account_id);
      nearby.set(row.id, accounts);
    }
  }
  const RT = by(tallies);
  const evRows = host.db.query(`SELECT message_id, kind, COUNT(*) AS n FROM message_event WHERE message_id IN (SELECT value FROM json_each(?)) GROUP BY message_id, kind`).all(idsJson) as Row[];
  const E = new Map<string, number>();
  const EV = new Map<string, number>();
  const pinIds = new Set<string>();
  for (const e of evRows) {
    if (e.kind === 'edit') E.set(e.message_id, e.n);
    else EV.set(e.message_id, (EV.get(e.message_id) ?? 0) + e.n);
    if (e.kind === 'pin' || e.kind === 'unpin') pinIds.add(e.message_id);
  }
  const pins = latestPins(host.db, [...pinIds]);
  const MAX_PREV_BODIES = 4;
  const PREV = new Map<string, string>();
  const PREVS = new Map<string, string[]>();
  const edited = [...E.keys()];
  if (edited.length) {
    const recentEdits = host.db.query(`SELECT data FROM message_event WHERE message_id = ? AND kind = 'edit' ORDER BY at DESC, id DESC LIMIT ?`);
    for (const mid of edited) {
      const editRows = recentEdits.all(mid, MAX_PREV_BODIES) as Row[];
      const bodies: string[] = [];
      for (const e of editRows) {
        const body = json<{ body?: string }>(e.data, {}).body;
        if (typeof body === 'string') bodies.push(body);
      }
      if (bodies.length) {
        PREV.set(mid, bodies[0]);
        if (bodies.length > 1) PREVS.set(mid, bodies.reverse());
      }
    }
  }
  const RC = new Map<string, NonNullable<P.MessageView['receipts']>>();
  for (const r of query<TableRow<'receipt', 'message_id' | 'identity_id' | 'state' | 'at'>>(host.db, `SELECT message_id, identity_id, state, at FROM receipt WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY at`).all(idsJson)) {
    const cur = RC.get(r.message_id) ?? { delivered: 0, read: 0, played: 0, latest: { identityId: r.identity_id, state: r.state as P.ReceiptState, at: r.at } };
    cur[r.state as P.ReceiptState]++;
    cur.latest = { identityId: r.identity_id, state: r.state as P.ReceiptState, at: r.at };
    RC.set(r.message_id, cur);
  }
  const T = new Map(tri.map((t) => [t.message_id as string, t]));
  const POLL = pollViews(host.db, rows, (id) => host.isSelf(id));
  const unseal = host.retention().adversarial;
  const linkedMessage = (network: P.Network, nativeId: string): Row | null =>
    host.db
      .query('SELECT id, conversation_id, author_id, ts, body, deleted, (SELECT COUNT(*) FROM attachment a WHERE a.message_id = message.id) AS attachments FROM message WHERE id = ?')
      .get(hubId('msg', network, nativeId)) as Row | null;

  return rows.map((r) => {
    const sealed = !!r.deleted && !unseal;
    const copies = S.get(r.id) ?? [];
    const seenVia = copies.map(s => s.account_id);
    // Backup copies are part of history, but cannot authorize either end of a notice link.
    const observers = r.imported ? [] : copies.some(s => s.mention === -1) ? copies.filter(s => s.mention !== -1) : copies;
    const rx = new Map<string, { ids: string[]; at?: Record<string, number>; seenAt?: Record<string, number> }>();
    for (const x of R.get(r.id) ?? []) {
      const k = `${x.style}|${x.key}`;
      const e = rx.get(k) ?? rx.set(k, { ids: [] }).get(k)!;
      e.ids.push(x.identity_id);
      if (x.at != null) (x.at_exact ? (e.at ??= {}) : (e.seenAt ??= {}))[x.identity_id] = x.at;
    }
    const t = T.get(r.id);
    const extra = json<StoredExtra & { event?: unknown; encryptionWarning?: string; forward?: P.ForwardFact; feed?: unknown; post?: P.PostFact }>(sealed ? null : r.extra, {});
    const encryptionWarning = extra.encryptionWarning;
    const forward = sealed ? null : sentForwards.get(r.id) ?? (extra.forward ? forwardView(host, r.network, extra.forward) : null);
    const rich = sealed ? undefined : richView(extra, r.network, r.body, linkedMessage);
    const { notes, ...extras } = r.extra && !sealed ? messageExtraView(host, r, extra as Record<string, unknown>, seenVia[0]) : {};
    const notice = r.kind === 'system' || (extras.blast && (r.network === 'luma' || r.network === 'partiful'));
    const facts = notice && !r.deleted ? systemView(observers, copies.length) : undefined;
    const fi = extra.feed ? feedItemOf(extra) : null;
    const feed = fi ? feedView(fi, r.network, (u) => host.media(u, seenVia[0])) : null;
    const post = extra.post && typeof extra.post === 'object' && typeof extra.post.id === 'string' ? postView({ ...extra.post, text: r.body }, r.network, (u) => host.media(u, seenVia[0])) : null;
    const shared = sealed ? [] : sharedOf(extra).map((p) => postView(withoutHiddenGuests(p), r.network, (u) => host.media(u, seenVia[0])));
    const sentFromPlatform =
      sentHere !== null &&
      (r.ts as number) >= originSince &&
      isTrackableSelf(host, r, extra as Record<string, unknown>) &&
      !sentHere.has(r.id as string) &&
      !host.isPendingSend(r.id as string);
    const pin = pins.get(r.id);
    // Only a sole legacy observer can rely on the shared event column.
    const eventId = facts && !facts.systemRefs && !facts.systemConflicts && noticeEvent(r.network, extra.event);
    return {
      ...(encryptionWarning ? { encryptionWarning } : {}),
      ...(forward ? { forward } : {}),
      ...(feed ? { feed } : {}),
      ...(post ? { post } : {}),
      ...(shared.length ? { shared } : {}),
      ...(sentFromPlatform ? { sentFrom: 'platform' as const } : {}),
      ...extras,
      id: r.id,
      conversationId: r.conversation_id,
      network: r.network,
      nativeId: r.native_id,
      authorId: r.author_id,
      ts: r.ts,
      ...(r.arrived_live ? { liveSeq: r.arrival_seq } : {}),
      editedTs: r.edited_ts,
      kind: r.kind,
      ...facts,
      ...(eventId ? { eventId } : {}),
      ...(nearby.has(r.id) ? { nearbyChanges: nearby.get(r.id) } : {}),
      body: sealed ? '' : r.body,
      replyToId: r.reply_to_id,
      threadId: r.thread_id,
      mentionsSelf: !!r.mentions_self,
      deleted: !!r.deleted,
      ...(r.deleted && r.gone_how ? { gone: { how: r.gone_how, at: r.gone_at, kept: !sealed && (!!r.body || !!r.extra || !!forward || !!A.get(r.id)?.length) } } : {}),
      ...(E.get(r.id) ? { edits: E.get(r.id) } : {}),
      ...(!sealed && PREV.has(r.id) ? { prevBody: PREV.get(r.id) } : {}),
      ...(!sealed && PREVS.has(r.id) ? { prevBodies: PREVS.get(r.id) } : {}),
      ...(EV.get(r.id) ? { events: EV.get(r.id) } : {}),
      ...(pin?.kind === 'pin' ? { pinned: true } : pin ? { unpinnedAt: pin.at } : {}),
      ...(RC.get(r.id) ? { receipts: RC.get(r.id) } : {}),
      attachments: (sealed ? [] : (A.get(r.id) ?? [])).map((a) =>
        withNote(
          {
            id: a.id,
            kind: a.kind as P.AttachmentKind,
            mime: a.mime,
            name: a.name,
            size: a.size,
            width: a.width,
            height: a.height,
            url: host.media(a.url, seenVia[0]) ?? '',
            ...(infos?.get(a.url) ? { info: infos.get(a.url) } : {}),
            ...attachmentRich(a),
          },
          notes?.[a.position],
        ),
      ),
      embeds: embedViews(extra, (u) => host.media(u, seenVia[0])),
      ...(rich ? { rich } : {}),
      ...(POLL.has(r.id) && !sealed ? { poll: POLL.get(r.id) } : {}),
      reactions: (RT.get(r.id) ?? [])
        .map((tally): P.ReactionView => {
          const who = rx.get(`${tally.style}|${tally.key}`);
          const identityIds = who?.ids ?? [];
          const e = emojiView(host, emoji.get(`${r.network}|${tally.key}`), seenVia[0]);
          const colors = json<string[] | null>(tally.colors, null);
          return {
            key: tally.key,
            style: tally.style as P.ReactionStyle,
            count: Math.max(tally.count ?? 0, identityIds.length),
            identityIds,
            ...(who?.at ? { at: who.at } : {}),
            ...(who?.seenAt ? { seenAt: who.seenAt } : {}),
            ...(e ? { emoji: e } : {}),
            ...(colors ? { colors } : {}),
          };
        })
        .filter((x) => x.count > 0),
      seenVia,
      ...(r.imported || observers.length !== copies.length ? { systemObservers: observers.map(s => s.account_id).sort() } : {}),
      triage: t ? triageView(t) : null,
      ...(marks.has(r.id) ? { replyMark: marks.get(r.id) } : {}),
    };
  });
}

export function recordForward(host: MessagesHost, messageId: string, view: P.ForwardView, now = Date.now()): void {
  // A forward acknowledgement can arrive after its echo was deleted or forgotten.
  if (messageGone(host.db, messageId)) return;
  host.db.query('INSERT OR REPLACE INTO forward_sent (message_id, data, created_at) VALUES (?, ?, ?)').run(messageId, JSON.stringify(view), now);
  if (host.db.query('SELECT 1 FROM message WHERE id = ?').get(messageId)) host.dirty.messages.set(messageId, false);
}

export function recordSentHere(host: MessagesHost, messageId: string, now = Date.now(), skipDirty = false): void {
  host.db.query('INSERT OR IGNORE INTO message_sent_here (message_id, sent_at) VALUES (?, ?)').run(messageId, now);
  if (!skipDirty && host.db.query('SELECT 1 FROM message WHERE id = ?').get(messageId)) host.dirty.messages.set(messageId, false);
}

export function forwardSource(host: MessagesHost, messageId: string): {
  view: P.MessageView;
  conversationNative: string;
  authorName: string | null;
  files: { url: string; name: string | null; mime: string | null; kind: P.AttachmentKind; size: number | null }[];
} | null {
  const r = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id = ?').get(messageId);
  if (!r || r.deleted) return null;
  const view = messageViews(host, [r])[0]!;
  const conv = host.nativeOf('conversation', r.conversation_id);
  if (!conv) return null;
  const files = query<TableRow<'attachment', 'url' | 'name' | 'mime' | 'kind' | 'size'>>(host.db, 'SELECT url, name, mime, kind, size FROM attachment WHERE message_id = ? ORDER BY position').all(messageId).map((a) => ({
    url: a.url,
    name: a.name,
    mime: a.mime,
    kind: a.kind as P.AttachmentKind,
    size: a.size,
  }));
  return { view, conversationNative: conv.nativeId, authorName: host.identityLabel(r.author_id), files };
}

export function messageView(host: MessagesHost, id: string): P.MessageView | null {
  const r = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id = ?').get(id);
  return r ? messageViews(host, [r])[0]! : null;
}

export function identitiesOf(host: MessagesHost, msgs: P.MessageView[]): P.IdentityView[] {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.authorId) ids.add(m.authorId);
    addSystemIdentities(ids, m);
    for (const r of m.reactions) for (const i of r.identityIds) ids.add(i);
    for (const p of m.shared ?? []) for (const a of postAuthors(p)) ids.add(a);
  }
  const natives = new Map<string, Set<string>>();
  for (const m of msgs) {
    for (const mm of m.body.matchAll(/<@!?([^>\s]+)>/g)) (natives.get(m.network) ?? natives.set(m.network, new Set()).get(m.network)!).add(mm[1]!);
  }
  for (const [net, set] of natives) for (const n of set) ids.add(hubId('idn', net as P.Network, n));
  return host.identitiesByIds(ids);
}

export type MessageCursor = { ts: number; id: string | null };

// Resolve against the final window. Merging another source (mail) can push a target
// off the page, or trim the referring line itself.
export function pageReferences(host: MessagesHost, msgs: P.MessageView[]) {
  const refs = originalSources(msgs);
  for (const m of msgs) refs.delete(m.id);
  const { ids, hiddenNoticeQuotes } = resolveOriginals(host.db, refs, { refresh: true });
  const targets = ids.size ? quoteTargets(host, ids) : undefined;
  const identities = identitiesOf(host, targets ? [...msgs, ...targets.quoted] : msgs);
  return { identities, ...targets, ...(hiddenNoticeQuotes && { hiddenNoticeQuotes }) };
}

/** Read the targets once and report any that disappeared, including undone imports. */
export function quoteTargets(host: MessagesHost, ids: ReadonlySet<string>) {
  const rows = query<TableRow<'message'>>(host.db, `SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...ids]));
  const quoted = messageViews(host, rows);
  if (quoted.length === ids.size) return { quoted };
  const found = new Set(quoted.map((m) => m.id));
  return { quoted, removedQuotes: [...ids].filter((id) => !found.has(id)) };
}

export function windowBefore(host: MessagesHost, convs: string[], before: MessageCursor | null, limit: number) {
  if (!convs.length) return { messages: [], hasMore: false };
  const ts = before?.ts ?? Number.MAX_SAFE_INTEGER;
  const range = before?.id ? '(ts, id) < (?, ?)' : 'ts < ?';
  const q = host.db.query(`SELECT * FROM message WHERE conversation_id = ? AND ${range} ORDER BY ts DESC, id DESC LIMIT ?`);
  const rows = newestMessages(convs, limit + 1, (id) => q.all(id, ts, ...(before?.id ? [before.id] : []), limit + 1) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse();
  return { messages: messageViews(host, page), hasMore, seq: host.journal?.seq };
}

export function messages(host: MessagesHost, convs: string[], before: MessageCursor | null, limit: number): P.MessagePage {
  const page = windowBefore(host, convs, before, limit);
  return { ...page, ...pageReferences(host, page.messages) };
}

export function postActivity(host: MessagesHost, network: P.Network, postId: string, limit = 1000): P.MessagePage {
  const rows = host.db
    .query(
      `SELECT m.* FROM message m JOIN conversation c ON c.id = m.conversation_id
       WHERE c.variant = 'feed' AND c.network = ? AND m.network = ? AND m.deleted = 0
         AND json_extract(m.extra, '$.feed.post.id') IS NOT NULL AND json_extract(m.extra, '$.feed.post.id') = ?
       ORDER BY m.ts DESC LIMIT ?`,
    )
    .all(network, network, postId, limit + 1) as Row[];
  const msgs = messageViews(host, rows.slice(0, limit));
  return { messages: msgs, identities: identitiesOf(host, msgs), hasMore: rows.length > limit } as P.MessagePage;
}

export function inboxQueries(sinceTs: number, now = Date.now()) {
  // Split the unscored tail so SQLite can seek straight to the time cutoff after the scored rows.
  const select = 'SELECT m.id FROM triage t CROSS JOIN message m ON m.id = t.message_id';
  const recent = 't.message_ts >= ? AND m.deleted = 0';
  const newest = 't.message_ts DESC, t.message_id';
  const ranked = (pick: 'digest' | 'drop', since: number) => [true, false].map((scored) => ({
    pick, limit: INBOX_LIMITS[pick], since,
    sql: `${select} WHERE t.decision = '${pick}' AND t.score IS ${scored ? 'NOT ' : ''}NULL AND ${recent}
          ORDER BY ${scored ? 't.score DESC, ' : ''}${newest} LIMIT ?`,
  }));
  return [
    {
      pick: 'notified' as const,
      limit: INBOX_LIMITS.notified,
      since: sinceTs,
      sql: `SELECT m.id FROM triage t INDEXED BY triage_notified CROSS JOIN message m ON m.id = t.message_id
            WHERE t.decision IN ('push', 'quiet') AND ${recent} ORDER BY ${newest} LIMIT ?`,
    },
    ...ranked('digest', sinceTs),
    ...ranked('drop', Math.max(sinceTs, now - BELOW_DAYS * 86_400_000)),
  ];
}

/** The page and journal use the same selection. A delta only needs to test groups with changes,
 * and only loads the bodies and related rows of messages the client will actually keep. */
export function inboxMessages(host: MessagesHost, sinceTs: number, now: number, changed?: ReadonlyMap<string, P.TriageDecision | null>): P.MessageView[] {
  const ids: string[] = [];
  const groups = changed && new Set([...changed.values()].map(inboxGroup));
  groups?.delete(null);
  if (groups?.size === 0) return [];
  const got = new Map<string, number>();
  for (const q of inboxQueries(sinceTs, now)) {
    if (groups && !groups.has(q.pick)) continue;
    const left = q.limit - (got.get(q.pick) ?? 0);
    if (left <= 0) continue;
    const rows = query<{ id: string }>(host.db, q.sql).all(q.since, left);
    got.set(q.pick, (got.get(q.pick) ?? 0) + rows.length);
    for (const { id } of rows) if (!changed || changed.has(id)) ids.push(id);
  }
  if (!ids.length) return [];
  const rows = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?)) ORDER BY ts DESC, id').all(JSON.stringify(ids));
  return messageViews(host, rows);
}

export function inbox(host: MessagesHost, sinceTs: number, now = Date.now()): P.InboxPage {
  const msgs = inboxMessages(host, sinceTs, now);
  return { items: msgs.map((m) => ({ message: m, conversationId: m.conversationId })), identities: identitiesOf(host, msgs) };
}

export function messageContext(host: MessagesHost, messageId: string, around: number, convs?: string[]): (P.MessageContext & { conversationIds?: string[] }) | null {
  const t = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE id = ?').get(messageId);
  if (!t) return null;
  if (convs && !convs.includes(t.conversation_id)) return null;
  const scope = convs ?? [t.conversation_id];
  const olderQ = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE conversation_id = ? AND (ts, id) < (?, ?) ORDER BY ts DESC, id DESC LIMIT ?');
  const newerQ = query<TableRow<'message'>>(host.db, 'SELECT * FROM message WHERE conversation_id = ? AND (ts, id) > (?, ?) ORDER BY ts, id LIMIT ?');
  const older = newestMessages(scope, around + 1, (id) => olderQ.all(id, t.ts, t.id, around + 1) as Row[]);
  const newer = oldestMessages(scope, around + 1, (id) => newerQ.all(id, t.ts, t.id, around + 1) as Row[]);
  const rows = [...older.slice(0, around).reverse(), t, ...newer.slice(0, around)];
  const msgs = messageViews(host, rows);
  return {
    messages: msgs,
    ...pageReferences(host, msgs),
    hasMore: older.length > around,
    hasNewer: newer.length > around,
    seq: host.journal?.seq,
    ...(convs ? { conversationIds: convs } : {}),
  };
}

export function windowAfter(host: MessagesHost, convs: string[], after: MessageCursor, limit: number) {
  if (!convs.length) return { messages: [], hasMore: false };
  const range = after.id ? '(ts, id) > (?, ?)' : 'ts > ?';
  const q = host.db.query(`SELECT * FROM message WHERE conversation_id = ? AND ${range} ORDER BY ts, id LIMIT ?`);
  const rows = oldestMessages(convs, limit + 1, (id) => q.all(id, after.ts, ...(after.id ? [after.id] : []), limit + 1) as Row[]);
  const page = rows.slice(0, limit);
  return { messages: messageViews(host, page), hasMore: rows.length > limit, seq: host.journal?.seq };
}

export function messagesAfter(host: MessagesHost, convs: string[], after: MessageCursor, limit: number): P.MessagePage {
  const page = windowAfter(host, convs, after, limit);
  return { ...page, ...pageReferences(host, page.messages) };
}
