import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { hubId, randomId } from '@dither-chat/protocol/ids';
import type * as P from '@dither-chat/protocol';
import {
  calendarAccountUrl,
  canonicalReactionKey,
  CUT_SETTINGS_DEFAULT,
  DEFAULT_RETENTION,
  normalizeUploadLimits,
  PROTOCOL_VERSION,
} from '@dither-chat/protocol';
import type { Zone } from './activitychart.ts';
import { Journal } from './journal.ts';
import { TypingRelay, typingTtl } from './typing.ts';
import { PresenceNow } from './presence.ts';
import { stepTimer } from './startup.ts';
import { ingestRelationships, ingestRequests, requestViews } from './add.ts';
import { accountSelfView, ingestSelf } from './accountself.ts';
import { lateNews } from './latenews.ts';
import { ingestCallEvent } from './callstate.ts';
import { CallSetup } from './callsetup.ts';
import { ingestSurfaceEvent, surfaceAccountChanged } from './surfaces.ts';
import { ingestStories } from './media.ts';
import { applyPollUpdate } from './polls.ts';
import { ingestServers } from './servers.ts';
import { ingestApps } from './apps.ts';
import { ingestThreadFacts } from './threads.ts';
import { type DueReminder, ingestSaved } from './saved.ts';
import { keepAbout } from './people.ts';
import { DroppedTargets, type DroppedKind } from './dropped.ts';
import {
  ACCOUNT_COLORS,
  BUSY_MS,
  Dirty,
  dbFilePath,
  editDistance,
  json,
  loudViewOf,
  markSnippet,
  previewOfRow,
  previewText,
  searchKey,
  SHOWN,
  type AccountRow,
  type MediaSigner,
  type MergeSnapshot,
  type PageTap,
  type Row,
  type SearchOptions,
  type StoredLoud,
  type StoreHost,
} from './store/shared.ts';
import { deleteAccountImpl } from './store/account-delete.ts';
import * as peopleMod from './store/people.ts';
import * as convsMod from './store/conversations.ts';
import * as msgsMod from './store/messages.ts';
import * as membersMod from './store/members.ts';
import * as searchMod from './store/search.ts';
import * as syncMod from './store/sync.ts';

export {
  ACCOUNT_COLORS,
  BUSY_MS,
  dbFilePath,
  editDistance,
  loudViewOf,
  markSnippet,
  previewOfRow,
  previewText,
  searchKey,
  SHOWN,
  type AccountRow,
  type MergeSnapshot,
  type SearchOptions,
  type StoredLoud,
};

/**
 * Bump when a migration step changes without schema.sql changing, so the database is copied before it runs. Mail's
 * migration steps (mail/store.ts) count here too, when no mail schema file changes with them.
 * Kept here with `mailSchemaText()` so `packages/deploy`'s `hubSchemaSig` stays in sync with `Store`.
 */
const MIGRATIONS = 13;

/** mail/schema*.sql as MailStore runs them (mail/store.ts mailSchemas), read here without importing mail's store. */
function mailSchemaText(): string {
  const dir = new URL('./mail/', import.meta.url);
  return readdirSync(dir)
    .filter((f) => /^schema(?:-[\w-]+)?\.sql$/.test(f))
    .sort()
    .map((f) => readFileSync(new URL(f, dir), 'utf8'))
    .join('\n');
}

/** A reply mark change on one message, passed from ReplyMarks to Attention for in-place folding. */
export interface ReplyMarkChange {
  messageId: string;
  mark: P.ReplyMark | null;
  prevMark: P.ReplyMark | null;
  at: number;
}

export class Store {
  readonly db: Database;
  readonly dirty = new Dirty();
  readonly callSetup = new CallSetup();
  private graphSeq = 0;
  private personMergeSeq = 0;
  private _originTrackedSince = Number.MAX_SAFE_INTEGER;
  private sendingConvs = new Map<string, number>();
  private pendingSelfMsgs = new Map<string, Set<string>>();
  private pendingSelfIndex = new Set<string>();

  /** Monotonic token bumped whenever accounts, identities, persons, spaces, or retention change. */
  get graphRev(): string {
    const d = this.dirty;
    return `${this.graphSeq}:${d.accounts.size}:${d.identities.size}:${d.persons.size}:${d.spaces.size}:${d.removed.length}`;
  }

  /** Monotonic counter bumped only on person merges/splits/renames and retention toggles (not background identity noise). */
  get personMergeRev(): number {
    return this.personMergeSeq;
  }

  /** Conversation -> the oldest new message stored since attention.ts last looked, so it can tell appends from backfill. */
  readonly ingested = new Map<string, number>();
  /** Conversations where your own reactions changed since attention.ts last looked. */
  readonly selfReacted = new Set<string>();
  /** Reply marks changed since attention.ts last looked, by conversation: applied in place where possible, else refolded at once. */
  readonly replyMarked = new Map<string, ReplyMarkChange[]>();
  /** History pages being read (historypage.ts). */
  private readonly taps = new Set<PageTap>();
  /** What changed at which position, for clients that come back (journal.ts, docs/sync.md). */
  readonly journal: Journal;
  private readonly selfIdentities = new Set<string>();
  /** search_time holds every message (fillSearchIndexSteps has run, or the database began with it). */
  private searchTimeReady = false;
  /** Accounts whose adapter speaks another protocol version, and what to tell you about it. */
  private readonly protocolWarnings = new Map<string, string>();
  /** A channel's bin counts for msgcount.ts, by channel, count and newest message. */
  private readonly binCache = new Map<string, number[]>();
  /** Who is typing where: in memory only (typing.ts). */
  readonly typers = new TypingRelay();
  /** How each person is on their network now, for status dots (presence.ts). */
  readonly presenceNow: PresenceNow;
  /** People a merge, a split or a new person changed: mail/people.ts sends their mail threads again. */
  personsChanged: ((personIds: string[]) => void) | null = null;
  /** A person's chat routes by email (mail/places.ts, docs/mail.md "Mail as chats"): set once mail is connected. */
  mailRoutes: ((personId: string) => P.ChatRoute[]) | null = null;
  /** A reminder set on a network came due (saved.ts): the server notifies. Called inside ingest's transaction. */
  reminderDue: ((r: DueReminder) => void) | null = null;
  /** A reaction was added to a message (sendlater.ts custom stop rules). Called inside ingest's transaction. */
  onReactionAdded: ((r: { conversationId: string; messageId: string; authorId: string; key: string; ts: number }) => void) | null = null;
  /** Contact nickname/note changes that should be pushed back out to the network. */
  contactNotesOut?: (identityId: string, change: { nickname?: string; note?: string }) => void;
  /** How long each step of opening the database took (startup.ts). */
  readonly opening: [string, number][];
  /** Events whose message the hub does not hold, by network and kind (dropped.ts). */
  readonly dropped = new DroppedTargets();
  /** While an explicit leave command is in flight: whether the owner chose to keep stored messages frozen or delete them. */
  private readonly leavePolicies = new Map<string, boolean>();
  /** Whether any newly imported/ingested picture lacked dimensions and needs mediainfo sizing. */
  sizelessPictures = false;
  categoryProvider = 'keyword';
  accountsManager: P.AccountsManagerView | null = null;
  accountManaged: (id: string) => P.AccountManaged | undefined = () => undefined;
  readonly reader: boolean;

  private retentionCache: P.RetentionSettings | null = null;
  private readonly host: StoreHost;
  private readonly peopleIndex: peopleMod.PeopleIndex;

  constructor(path: string, readonly media: MediaSigner, opts: { reader?: boolean } = {}) {
    const timer = stepTimer();
    this.opening = timer.out;
    this.reader = !!opts.reader;
    this.host = this.makeHost();
    this.peopleIndex = new peopleMod.PeopleIndex(this.host);

    if (this.reader) {
      this.db = new Database(path, { readonly: true, strict: true });
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA cache_size = -16384;`);
      this.journal = null!;
      this.presenceNow = null!;
      this.beforeRead();
      this.loadOriginTrackedSince();
      return;
    }

    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA cache_size = -65536');
    timer.step('db open');

    const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
    const sig = createHash('sha256').update(`${MIGRATIONS}\n${schema}\n${mailSchemaText()}`).digest('hex').slice(0, 16);
    const repairedConvs = syncMod.runStartupMigrations(this.host, path, schema, sig, (name) => timer.step(name));

    this.journal = new Journal(this.db);
    if (repairedConvs.length) this.journal.record(repairedConvs.map((id) => ({ kind: 'conversation', id })));
    timer.step('journal');
    this.presenceNow = new PresenceNow(this.db, (this.db.query(`SELECT id FROM account WHERE status != 'online' OR enabled = 0`).all() as Row[]).map((r) => r.id));
    syncMod.showResolvedTopics(this.db);

    if (!this.db.query(`SELECT 1 FROM meta WHERE key = 'fts_backfilled'`).get()) {
      this.db
        .transaction(() => {
          this.db.exec(`INSERT INTO message_fts (message_fts) VALUES ('rebuild'); INSERT INTO meta (key, value) VALUES ('fts_backfilled', '1');`);
        })
        .immediate();
      timer.step('search backfill');
    }
    this.refreshSelf();
    this.loadOriginTrackedSince();
    if (!this.db.query('SELECT 1 FROM message LIMIT 1').get())
      this.db.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('search_time_ready', '1'), ('search_detail_ready', '1')`);
    this.searchTimeReady = !!this.db.query(`SELECT 1 FROM meta WHERE key = 'search_time_ready'`).get();
  }

  private makeHost(): StoreHost {
    const self = this;
    return {
      get db() { return self.db; },
      get media() { return self.media; },
      mediaUrl: (raw, accountId) => self.mediaUrl(raw, accountId),
      get dirty() { return self.dirty; },
      get journal() { return self.journal; },
      get presenceNow() { return self.presenceNow; },
      get typers() { return self.typers; },
      get dropped() { return self.dropped; },
      get ingested() { return self.ingested; },
      get selfReacted() { return self.selfReacted; },
      get selfIdentities() { return self.selfIdentities; },
      get taps() { return self.taps; },
      get leavePolicies() { return self.leavePolicies; },
      get binCache() { return self.binCache; },
      get reader() { return self.reader; },
      get originTrackedSince() { return self._originTrackedSince; },
      isSending: (cid) => (self.sendingConvs.get(cid) ?? 0) > 0,
      notePendingSend: (cid, mid) => {
        let set = self.pendingSelfMsgs.get(cid);
        if (!set) self.pendingSelfMsgs.set(cid, (set = new Set()));
        set.add(mid);
        self.pendingSelfIndex.add(mid);
      },
      isPendingSend: (mid) => self.pendingSelfIndex.has(mid),
      get sizelessPictures() { return self.sizelessPictures; },
      set sizelessPictures(v) { self.sizelessPictures = v; },
      get searchTimeReady() { return self.searchTimeReady; },
      set searchTimeReady(v) { self.searchTimeReady = v; },
      get categoryProvider() { return self.categoryProvider; },
      set categoryProvider(v) { self.categoryProvider = v; },
      get accountsManager() { return self.accountsManager; },
      set accountsManager(v) { self.accountsManager = v; },
      get accountManaged() { return self.accountManaged; },
      set accountManaged(v) { self.accountManaged = v; },
      get personsChanged() { return self.personsChanged; },
      set personsChanged(v) { self.personsChanged = v; },
      get contactNotesOut() { return self.contactNotesOut; },
      set contactNotesOut(v) { self.contactNotesOut = v; },
      get reminderDue() { return self.reminderDue; },
      set reminderDue(v) { self.reminderDue = v; },
      get onReactionAdded() { return self.onReactionAdded; },
      set onReactionAdded(v) { self.onReactionAdded = v; },
      bumpGraph: () => { self.graphSeq++; },
      bumpPersonMerge: () => { self.personMergeSeq++; },
      accounts: () => self.accounts(),
      account: (id) => self.account(id),
      accountView: (r) => self.accountView(r),
      updateAccount: (id, patch) => self.updateAccount(id, patch),
      refreshSelf: () => self.refreshSelf(),
      releaseGoneSelf: () => peopleMod.releaseGoneSelf(self.host),
      isSelf: (id) => self.isSelf(id),
      isYou: (id) => self.isYou(id),
      held: (acc, mid, kind) => self.held(acc, mid, kind),
      retention: () => self.retention(),
      keeps: (what, acc) => self.keeps(what, acc),
      logsPresence: () => self.logsPresence(),
      logsStatuses: () => self.logsStatuses(),
      recordsMembers: () => self.recordsMembers(),
      metaJson: <T>(key: string) => self.metaJson<T>(key),
      setMetaJson: (key, value) => self.setMetaJson(key, value),
      ensureIdentity: (acc, nativeId) => self.ensureIdentity(acc, nativeId),
      ensurePerson: (identityId) => self.ensurePerson(identityId),
      refreshFace: (pid, rechoose) => peopleMod.refreshFace(self.host, pid, rechoose),
      setIdentityNickname: (iid, nick) => self.setIdentityNickname(iid, nick),
      updatePerson: (id, patch) => self.updatePerson(id, patch),
      touchDirectsOf: (pid) => peopleMod.touchDirectsOf(self.host, pid),
      identityView: (r) => self.identityView(r),
      identitiesByIds: (ids) => self.identitiesByIds(ids),
      identitiesNamed: (name) => self.identitiesNamed(name),
      personView: (r, iids, vias) => self.personView(r, iids, vias),
      personPicture: (pid, url) => self.personPicture(pid, url),
      identityLabel: (iid) => self.identityLabel(iid),
      findPeople: (needle, limit) => self.findPeople(needle, limit),
      ensureVantage: (aid, kind, id, nm) => convsMod.ensureVantage(self.host, aid, kind, id, nm),
      ensureConversation: (acc, nid) => convsMod.ensureConversation(self.host, acc, nid),
      ingestConversation: (acc, f) => convsMod.ingestConversation(self.host, acc, f),
      placeSig: (kind, id) => convsMod.placeSig(self.host, kind, id),
      parentsOf: (kind, id) => convsMod.parentsOf(self.host, kind, id),
      spaceView: (r, aids, mute, frozen) => self.spaceView(r, aids, mute, frozen),
      edgesOfSpace: (id) => self.edgesOfSpace(id),
      conversationView: (id) => self.conversationView(id),
      conversationViews: (ids) => self.conversationViews(ids),
      threadPartsOf: (rows) => convsMod.threadPartsOf(self.host, rows),
      allArchives: (kind) => convsMod.allArchives(self.host, kind),
      assembleConversation: (r, sids, parts, vs, last, peer, links, th, frozen) =>
        convsMod.assembleConversation(self.host, r, sids, parts, vs, last, peer, links, th, frozen),
      patchPlacePrefs: (items) => self.patchPlacePrefs(items),
      folders: () => self.folders(),
      placePrefs: () => self.placePrefs(),
      categories: () => self.categories(),
      placeCategories: () => self.placeCategories(),
      rules: () => self.rules(),
      conversationsNamed: (name) => self.conversationsNamed(name),
      conversationsUnder: (sids) => convsMod.conversationsUnder(self.host, sids),
      personDirects: (pid) => self.personDirects(pid),
      placeLabel: (cid) => self.placeLabel(cid),
      vantageAccounts: (kind, id) => self.vantageAccounts(kind, id),
      ingestMessage: (acc, f, live, late) => msgsMod.ingestMessage(self.host, acc, f, live, late),
      messageEvent: (mid, kind, data, actorId, accountId, at) => self.messageEvent(mid, kind, data, actorId, accountId, at),
      logChange: (kind, id, field, old, now, aid, at, actorId) => self.logChange(kind, id, field, old, now, aid, at, actorId),
      logChanges: (kind, id, aid, fields) => self.logChanges(kind, id, aid, fields),
      forgetMembers: (sid) => msgsMod.forgetMembers(self.host, sid),
      memberOf: (iids) => self.memberOf(iids),
      messageViews: (rows) => self.messageViews(rows),
      identitiesOf: (msgs) => self.identitiesOf(msgs),
      reactionUsage: () => self.reactionUsage(),
      nativeOf: (table, id) => self.nativeOf(table, id),
      accountsNamed: (name) => self.accountsNamed(name),
      one: <T = Row>(sql: string, ...args: any[]) => self.one<T>(sql, ...args),
    };
  }

  // ------------------------------------------------------------ triage queue & lifecycle

  tiersAt(): number {
    return Number((this.db.query(`SELECT value FROM meta WHERE key = 'tiers_at'`).get() as Row | null)?.value ?? 0);
  }

  pendTriage(ids: readonly string[], at = Date.now()) {
    syncMod.pendTriage(this.host, ids, at);
  }

  triageDone(id: string) {
    syncMod.triageDone(this.host, id);
  }

  takePendingTriage(since: number): string[] {
    return syncMod.takePendingTriage(this.host, since);
  }

  pruneTriage(now = Date.now(), keepDays = Number(process.env.DITHER_TRIAGE_KEEP_DAYS) || 90, limit = 5000): number {
    return syncMod.pruneTriage(this.host, now, keepDays, limit);
  }

  static pruneTriageSql(yours: string): string {
    return syncMod.pruneTriageSql(yours);
  }

  // ------------------------------------------------------------ accounts

  accounts(): AccountRow[] {
    return this.db.query('SELECT * FROM account ORDER BY position, created_at').all() as AccountRow[];
  }

  account(id: string): AccountRow | null {
    return (this.db.query('SELECT * FROM account WHERE id = ?').get(id) as AccountRow) ?? null;
  }

  createAccount(a: { network: P.Network; label: string; color: string; adapter: string; config?: unknown; demo?: boolean; id?: string }): AccountRow {
    const id = a.id ?? randomId('acc');
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
    const row = this.db
      .transaction(() => {
        const pos = (this.db.query('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM account').get() as Row).p;
        this.db
          .query(
            `INSERT INTO account (id, network, label, color, adapter, config, token, demo, position, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, a.network, a.label, a.color, a.adapter, JSON.stringify(a.config ?? {}), token, a.demo ? 1 : 0, pos, Date.now());
        return this.account(id)!;
      })
      .immediate();
    this.dirty.accounts.add(id);
    return row;
  }

  updateAccount(id: string, patch: Partial<Pick<AccountRow, 'label' | 'color' | 'config' | 'enabled' | 'status' | 'attention' | 'live_view' | 'capabilities' | 'self_identity' | 'upload_limits'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.query(`UPDATE account SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k] as any), id);
    this.dirty.accounts.add(id);
    if (patch.status !== undefined || patch.enabled !== undefined) {
      const a = this.account(id);
      if (a) this.presenceNow.accountUp(id, a.status === 'online' && !!a.enabled);
      surfaceAccountChanged(this, id);
    }
  }

  /** Remove an account and everything that only it could see. */
  deleteAccount(id: string) {
    deleteAccountImpl(this.host, id);
  }

  accountView(r: AccountRow): P.AccountView {
    return {
      id: r.id,
      network: r.network,
      label: r.label,
      color: r.color,
      status: r.status,
      attention: json(r.attention, null),
      selfIdentityId: r.self_identity,
      capabilities: json(r.capabilities, []),
      liveView: !!r.live_view,
      demo: !!r.demo,
      createdAt: r.created_at,
      ...((m) => (m ? { managedBy: m } : {}))(this.accountManaged(r.id)),
      ...accountSelfView(this, r.id),
      ...(r.network === 'calendar' ? { url: calendarAccountUrl(json(r.config, {})) } : {}),
      ...((u) => (u ? { uploadLimits: u } : {}))(normalizeUploadLimits(json(r.upload_limits, null))),
    };
  }

  accountChanged(id: string) {
    if (this.account(id)) this.dirty.accounts.add(id);
  }

  accountsNamed(name: string): string[] {
    return (this.db.query(`SELECT id FROM account WHERE id = ?1 OR label = ?1 COLLATE NOCASE`).all(name) as Row[]).map((r) => r.id);
  }

  beforeRead() {
    this.refreshSelf();
    this.retentionCache = null;
    if (!this.searchTimeReady) this.searchTimeReady = !!this.db.query(`SELECT 1 FROM meta WHERE key = 'search_time_ready'`).get();
  }

  private refreshSelf() {
    this.selfIdentities.clear();
    for (const r of this.db.query('SELECT self_identity FROM account WHERE self_identity IS NOT NULL').all() as Row[]) {
      this.selfIdentities.add(r.self_identity);
    }
    for (const r of this.db.query('SELECT s.identity_id FROM identity_same s JOIN account a ON a.self_identity = s.same_as').all() as Row[]) {
      this.selfIdentities.add(r.identity_id);
    }
  }

  isSelf(identityId: string | null) {
    return !!identityId && this.selfIdentities.has(identityId);
  }

  private isYou(identityId: string): boolean {
    if (this.selfIdentities.has(identityId)) return true;
    return !!this.db.query('SELECT 1 FROM identity i JOIN person p ON p.id = i.person_id WHERE i.id = ? AND p.is_self = 1').get(identityId);
  }

  tap(accountId: string, conversation: string): PageTap {
    const t: PageTap = { accountId, conversation, seen: new Map() };
    this.taps.add(t);
    return t;
  }

  untap(t: PageTap) {
    this.taps.delete(t);
  }

  // ------------------------------------------------------------ ingest

  /** Apply one adapter event. Returns ids of new live messages that need triage. */
  ingest(acc: AccountRow, ev: P.AdapterEvent): string[] {
    const fresh: string[] = [];
    this.db
      .transaction(() => {
        switch (ev.t) {
          case 'hello': {
            this.updateAccount(acc.id, { capabilities: JSON.stringify(ev.capabilities) });
            const other = typeof ev.protocol === 'number' && ev.protocol !== PROTOCOL_VERSION;
            if (other) {
              const message = `This adapter speaks protocol ${ev.protocol} and the hub ${PROTOCOL_VERSION}: update ${(ev.protocol ?? 0) > PROTOCOL_VERSION ? 'this hub' : 'the adapter (dither-accounts)'} so they match`;
              this.protocolWarnings.set(acc.id, message);
              this.updateAccount(acc.id, { attention: JSON.stringify({ kind: 'unknown', message, since: Date.now() }) });
            } else if (this.protocolWarnings.delete(acc.id)) this.updateAccount(acc.id, { attention: null });
            break;
          }
          case 'status': {
            const patch: Parameters<Store['updateAccount']>[1] = { status: ev.status };
            if (ev.attention !== undefined) {
              const prev = json<P.Attention | null>(acc.attention, null);
              patch.attention = ev.attention
                ? JSON.stringify({ ...ev.attention, since: prev && prev.kind === ev.attention.kind ? prev.since : Date.now() })
                : null;
            } else if (ev.status === 'online') {
              const warning = this.protocolWarnings.get(acc.id);
              patch.attention = warning ? JSON.stringify({ kind: 'unknown', message: warning, since: Date.now() }) : null;
            }
            if (ev.liveView !== undefined) patch.live_view = ev.liveView ? JSON.stringify(ev.liveView) : null;
            if (ev.self) {
              const sid = peopleMod.ingestIdentity(this.host, acc, { ...ev.self, isSelf: true });
              patch.self_identity = sid;
            }
            this.updateAccount(acc.id, patch);
            break;
          }
          case 'identity':
            peopleMod.ingestIdentity(this.host, acc, ev.identity);
            break;
          case 'space':
            convsMod.ingestSpace(this.host, acc, ev.space);
            break;
          case 'conversation':
            convsMod.ingestConversation(this.host, acc, ev.conversation);
            ingestThreadFacts(this, acc, ev.conversation);
            break;
          case 'uploadLimits': {
            const clean = ev.limits ? normalizeUploadLimits(ev.limits) : null;
            const next = clean ? JSON.stringify(clean) : null;
            const cur = (this.db.query('SELECT upload_limits FROM account WHERE id = ?').get(acc.id) as { upload_limits: string | null } | null)?.upload_limits ?? null;
            if (cur !== next) this.updateAccount(acc.id, { upload_limits: next });
            break;
          }
          case 'leave':
            convsMod.ingestLeave(this.host, acc, ev.kind, ev.nativeId);
            break;
          case 'message': {
            const id = msgsMod.ingestMessage(this.host, acc, ev.message, !!ev.live, lateNews(ev));
            if (id) fresh.push(id);
            if (ev.live) this.typingStopped(hubId('cnv', acc.network, ev.message.conversation), hubId('idn', acc.network, ev.message.author));
            break;
          }
          case 'delete': {
            const mid = hubId('msg', acc.network, ev.nativeId);
            if (!this.held(acc, mid, 'delete')) break;
            msgsMod.goneMessage(this.host, acc, mid, ev.reason === 'expired' ? 'disappeared' : 'deleted');
            break;
          }
          case 'reaction': {
            const mid = hubId('msg', acc.network, ev.message);
            if (!this.held(acc, mid, 'reaction')) break;
            msgsMod.applyReaction(this.host, acc, mid, ev);
            msgsMod.markReacted(this.host, mid);
            break;
          }
          case 'pin': {
            const mid = hubId('msg', acc.network, ev.message);
            if (!this.held(acc, mid, 'pin') || !this.retention().changes) break;
            this.messageEvent(mid, ev.pinned ? 'pin' : 'unpin', null, ev.by ? this.ensureIdentity(acc, ev.by) : null, acc.id, ev.ts ?? Date.now());
            break;
          }
          case 'pollUpdate': {
            const { t: _t, ...u } = ev;
            if (!this.held(acc, hubId('msg', acc.network, ev.message), 'pollUpdate')) break;
            if (applyPollUpdate(this.db, acc.network, (n) => this.ensureIdentity(acc, n), u)) msgsMod.markReacted(this.host, hubId('msg', acc.network, ev.message));
            break;
          }
          case 'role': {
            const kind = ev.target.kind;
            const tid = hubId(kind === 'space' ? 'spc' : 'cnv', acc.network, ev.target.nativeId);
            const who = this.ensureIdentity(acc, ev.member);
            const role = { identityId: who, role: ev.role, ...(ev.color ? { color: ev.color } : {}) };
            this.logChange(kind, tid, 'role', ev.given ? null : role, ev.given ? role : null, acc.id, ev.ts ?? Date.now(), ev.by ? this.ensureIdentity(acc, ev.by) : null);
            break;
          }
          case 'customStatus':
            this.setStatus(this.ensureIdentity(acc, ev.who), ev.text || ev.emoji ? { text: ev.text, emoji: ev.emoji } : null, acc.id, ev.ts);
            break;
          case 'presence': {
            const logs = this.logsPresence();
            const known = hubId('idn', acc.network, ev.who);
            const iid = logs ? this.ensureIdentity(acc, ev.who) : this.db.query('SELECT 1 FROM identity WHERE id = ?').get(known) ? known : null;
            if (!iid || this.isSelf(iid)) break;
            this.presenceNow.set(iid, ev.state, ev.devices, acc.id, ev.ts);
            if (logs) this.setPresence(iid, ev.state, ev.devices, acc.id, ev.ts);
            break;
          }
          case 'receipt':
            msgsMod.ingestReceipt(this.host, acc, ev);
            break;
          case 'roles': {
            const target = membersMod.ingestRoles(this.host, acc, ev);
            if (target && membersMod.hasOpenJoinRequests(this.db, target.kind, target.id)) {
              this.dirty.extra = this.dirty.extra.filter((e) => e.t !== 'requests');
              this.dirty.extra.push({ t: 'requests', requests: requestViews(this) });
            }
            break;
          }
          case 'members': {
            const target = membersMod.ingestMembers(this.host, acc, ev);
            this.graphSeq++;
            if (target && membersMod.hasOpenJoinRequests(this.db, target.kind, target.id)) {
              this.dirty.extra = this.dirty.extra.filter((e) => e.t !== 'requests');
              this.dirty.extra.push({ t: 'requests', requests: requestViews(this) });
            }
            break;
          }
          case 'reactionsCleared': {
            const mid = hubId('msg', acc.network, ev.message);
            if (!this.held(acc, mid, 'reactionsCleared')) break;
            const key = ev.key === undefined ? null : canonicalReactionKey(ev.key);
            const now = { at: Date.now(), exact: false };
            for (const r of this.db.query('SELECT identity_id, key, style, at, at_exact FROM reaction WHERE message_id = ? AND (? IS NULL OR key = ?)').all(mid, key, key) as Row[])
              msgsMod.takenBack(this.host, acc, mid, r.identity_id, r.key, r.style, r, now, true);
            this.db.query('DELETE FROM reaction WHERE message_id = ? AND (? IS NULL OR key = ?)').run(mid, key, key);
            this.db.query('DELETE FROM reaction_tally WHERE message_id = ? AND (? IS NULL OR key = ?)').run(mid, key, key);
            msgsMod.markReacted(this.host, mid);
            break;
          }
          case 'read': {
            const cid = hubId('cnv', acc.network, ev.conversation);
            if (!this.db.query('SELECT 1 FROM conversation WHERE id = ?').get(cid)) break;
            convsMod.ensureVantage(this.host, acc.id, 'conversation', cid);
            const v = this.db.query(`SELECT last_read_ts FROM vantage WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`).get(acc.id, cid) as Row;
            const upTo = ev.manual === true ? ev.upToTs : Math.max(v?.last_read_ts ?? 0, ev.upToTs);
            const counts = ev.unread !== undefined ? this.networkCounts(acc, cid, upTo, ev) : this.countUnread(acc, cid, upTo);
            this.db
              .query(`UPDATE vantage SET last_read_ts = ?, unread = ?, mentions = ?, wildcards = ? WHERE account_id = ? AND target_kind = 'conversation' AND target_id = ?`)
              .run(upTo, counts.unread, counts.mentions, counts.wildcards, acc.id, cid);
            this.dirty.conversations.add(cid);
            break;
          }
          case 'typing': {
            const cid = hubId('cnv', acc.network, ev.conversation);
            const iid = hubId('idn', acc.network, ev.author);
            if (this.isYou(iid)) break;
            if (ev.stop) {
              this.typingStopped(cid, iid);
              break;
            }
            const ttl = typingTtl(ev.ttl);
            this.typers.start(cid, iid, ttl);
            const name = ev.name && !(this.db.query('SELECT display_name FROM identity WHERE id = ?').get(iid) as Row | null)?.display_name ? ev.name : undefined;
            this.dirty.extra.push({ t: 'typing', conversationId: cid, identityId: iid, ttl, ...(name ? { name } : {}) });
            break;
          }
          case 'requests':
          case 'request':
          case 'requestGone':
            ingestRequests(this, acc, ev);
            break;
          case 'relationships':
          case 'relationship':
            ingestRelationships(this, acc, ev);
            break;
          case 'notices':
          case 'selfState':
          case 'ignored':
            ingestSelf(this, acc, ev);
            break;
          case 'callState':
          case 'voice':
          case 'voiceStatus':
            ingestCallEvent(this, acc, ev);
            break;
          case 'activities':
          case 'activitySurface':
            ingestSurfaceEvent(this, acc, ev);
            break;
          case 'scheduledEvents':
          case 'scheduledEvent':
          case 'scheduledEventGone':
          case 'gate':
            ingestServers(this, acc, ev);
            break;
          case 'interaction':
          case 'appModal':
            ingestApps(this, acc, ev);
            break;
          case 'story':
          case 'storyGone':
            ingestStories(this, acc, ev);
            break;
          case 'saved':
          case 'unsaved':
          case 'reminderDue':
            ingestSaved(this, acc, ev, (r) => this.reminderDue?.(r));
            break;
          case 'personAbout':
            keepAbout(this, this.ensureIdentity(acc, ev.who), acc.id, acc.network, ev.about, ev.ts, true);
            break;
          case 'reply':
          case 'log':
            break;
        }
      })
      .immediate();
    return fresh;
  }

  private held(acc: AccountRow, messageId: string, kind: DroppedKind): boolean {
    if (this.db.query('SELECT 1 FROM message WHERE id = ?').get(messageId)) return true;
    this.dropped.note(acc, kind);
    return false;
  }

  droppedTargets() {
    return this.dropped.list();
  }

  private networkCounts(acc: AccountRow, cid: string, afterTs: number, ev: { unread?: number; mentions?: number; wildcards?: number }) {
    const mentions = Math.max(0, ev.mentions ?? 0);
    const wildcards = ev.wildcards ?? (mentions ? this.countUnread(acc, cid, afterTs).wildcards : 0);
    return { unread: ev.unread ?? 0, mentions, wildcards: Math.max(0, Math.min(mentions, wildcards)) };
  }

  private countUnread(acc: AccountRow, cid: string, afterTs: number) {
    const r = this.db
      .query(
        `SELECT COUNT(*) AS unread, COALESCE(SUM(m.mentions_self), 0) AS mentions, COALESCE(SUM(m.mentions_self * m.mentions_all), 0) AS wildcards FROM message m
         JOIN message_seen s ON s.message_id = m.id AND s.account_id = ?
         WHERE m.conversation_id = ? AND m.ts > ? AND m.deleted = 0 AND (m.author_id IS NULL OR m.author_id != ?)`,
      )
      .get(acc.id, cid, afterTs, acc.self_identity ?? '') as Row;
    return { unread: r.unread as number, mentions: r.mentions as number, wildcards: r.wildcards as number };
  }

  private typingStopped(conversationId: string, identityId: string) {
    if (this.typers.stop(conversationId, identityId)) this.dirty.extra.push({ t: 'typing', conversationId, identityId, stop: true });
  }

  // ------------------------------------------------------------ retention & meta settings

  private normalizeRetention(raw: Partial<P.RetentionSettings> | null): P.RetentionSettings {
    const r = { ...DEFAULT_RETENTION, ...(raw ?? {}) };
    if (r.show !== 'hidden') r.show = 'shown';
    r.showIn ??= {};
    return r;
  }

  retention(): P.RetentionSettings {
    if (this.retentionCache) return this.retentionCache;
    return (this.retentionCache = this.normalizeRetention(this.metaJson<Partial<P.RetentionSettings>>('retention')));
  }

  setRetention(r: P.RetentionSettings, by?: string) {
    const before = this.retention();
    let changed: Record<string, [unknown, unknown]> = {};
    this.db
      .transaction(() => {
        this.setMetaJson('retention', r);
        const after = this.normalizeRetention(this.metaJson<Partial<P.RetentionSettings>>('retention'));
        changed = {};
        for (const k of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof P.RetentionSettings>)
          if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed[k] = [before[k], after[k]];
        if (Object.keys(changed).length) {
          const log = [...(this.metaJson<P.RetentionChange[]>('retention_log') ?? []), { at: Date.now(), by: by ?? null, changed }].slice(-200);
          this.setMetaJson('retention_log', log);
        }
      })
      .immediate();
    this.retentionCache = null;
    this.graphSeq++;
    this.personMergeSeq++;
    if (Object.keys(changed).length && by) console.log(`retention: ${by} changed ${Object.keys(changed).join(', ')}`);
  }

  retentionLog = (): P.RetentionChange[] => this.metaJson<P.RetentionChange[]>('retention_log') ?? [];

  keeps(what: keyof P.KeepSettings, acc: { id: string; network: string }): boolean {
    const r = this.retention();
    return r.sources[acc.id]?.[what] ?? r.sources[acc.network]?.[what] ?? r[what];
  }

  logsPresence(): boolean {
    const r = this.retention();
    return r.adversarial && r.presence && r.changes;
  }

  logsStatuses(): boolean {
    const r = this.retention();
    return r.adversarial && r.statuses && r.changes;
  }

  recordsMembers(): boolean {
    const r = this.retention();
    return r.adversarial && r.members;
  }

  private metaJson<T>(key: string): T | null {
    const r = this.db.query('SELECT value FROM meta WHERE key = ?').get(key) as Row | null;
    return r ? (JSON.parse(r.value) as T) : null;
  }

  private setMetaJson(key: string, value: unknown) {
    if (value === null) this.db.query('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  metaValue = <T>(key: string) => this.metaJson<T>(key);
  setMetaValue = (key: string, value: unknown) => this.setMetaJson(key, value);
  zonePins = () => this.metaJson<Record<string, string>>('zone_pins') ?? {};
  setZonePins = (m: Record<string, string>) => this.setMetaJson('zone_pins', m);
  zoneAck = () => this.metaJson<Record<string, { kind: 'confirm' | 'travel'; at: number; until?: number; zone?: string; quietMidUtc?: number }>>('zone_ack') ?? {};
  setZoneAck = (m: Record<string, { kind: 'confirm' | 'travel'; at: number; until?: number; zone?: string; quietMidUtc?: number }>) => this.setMetaJson('zone_ack', m);
  privacy = (): P.PrivacySettings => ({ shareTyping: this.metaJson<P.PrivacySettings>('privacy')?.shareTyping ?? true });
  setPrivacy = (p: P.PrivacySettings) => this.setMetaJson('privacy', p);
  cutSettings = (): P.CutSettings => ({ ...CUT_SETTINGS_DEFAULT, ...this.metaJson<P.CutSettings>('cutUploads') });
  setCutSettings = (c: P.CutSettings) => this.setMetaJson('cutUploads', c);
  triagePolicy = <T>() => this.metaJson<T>('triage_policy');
  setTriagePolicy = (p: unknown) => this.setMetaJson('triage_policy', p);
  listLevel = (): number | null => this.metaJson<number>('list_level');
  setListLevel = (level: number) => this.setMetaJson('list_level', level);

  // ------------------------------------------------------------ people & identities

  ensureIdentity(acc: AccountRow, nativeId: string): string {
    return peopleMod.ensureIdentity(this.host, acc, nativeId);
  }
  emailIdentity(address: string, name: string | null): string {
    return peopleMod.emailIdentity(this.host, address, name);
  }
  ownEmailIdentity(address: string, name: string | null): string {
    return peopleMod.ownEmailIdentity(this.host, address, name);
  }
  dropEmailIdentities(ids: string[]) {
    peopleMod.dropEmailIdentities(this.host, ids);
  }
  ensurePerson(identityId: string): string {
    return peopleMod.ensurePerson(this.host, identityId);
  }
  setPersonFace(pid: string, identityId: string | null): boolean {
    return peopleMod.setPersonFace(this.host, pid, identityId);
  }
  setPersonPicture(pid: string, identityId: string | null): boolean {
    return peopleMod.setPersonPicture(this.host, pid, identityId);
  }
  setPersonName(pid: string, from: P.NameFrom | null): boolean {
    return peopleMod.setPersonName(this.host, pid, from);
  }
  setPersonNickname(pid: string, nickname: string | null): boolean {
    return peopleMod.setPersonNickname(this.host, pid, nickname);
  }
  setIdentityNickname(identityId: string, nickname: string | null): boolean {
    return peopleMod.setIdentityNickname(this.host, identityId, nickname);
  }
  mergePersons(intoId: string, fromId: string) {
    peopleMod.mergePersons(this.host, intoId, fromId);
  }
  snapshotPersonsForMerge(sideIds: readonly string[]): MergeSnapshot {
    return peopleMod.snapshotPersonsForMerge(this.host, sideIds);
  }
  restoreMergeSnapshot(snap: MergeSnapshot, createdPersonIds: readonly string[], mergedIntoIds: readonly string[]) {
    peopleMod.restoreMergeSnapshot(this.host, snap, createdPersonIds, mergedIntoIds);
  }
  splitIdentity(identityId: string) {
    return peopleMod.splitIdentity(this.host, identityId);
  }
  updatePerson(id: string, patch: { name?: string; note?: string }) {
    peopleMod.updatePerson(this.host, id, patch);
  }
  identityView(r: Row): P.IdentityView {
    return peopleMod.identityView(this.host, r);
  }
  identitiesByIds(ids: Iterable<string>): P.IdentityView[] {
    return peopleMod.identitiesByIds(this.host, ids);
  }
  personView(r: Row, identityIds?: string[], vias?: Map<string, { via: string; url: string | null }[]>): P.PersonView {
    return peopleMod.personView(this.host, r, identityIds, vias);
  }
  personPicture(personId: string, url: string | null | undefined): string | null {
    return peopleMod.personPicture(this.host, personId, url);
  }
  identityLabel(identityId: string | null): string | null {
    return peopleMod.identityLabel(this.host, identityId);
  }
  profile(ref: { personId?: string; identityId?: string }): P.ProfileView | null {
    return peopleMod.profile(this.host, ref);
  }
  identitiesNamed(name: string): string[] {
    return this.peopleIndex.identitiesNamed(name);
  }
  mergeCandidates(q: string, exceptId: string | null, limit = 12): { persons: P.PersonView[]; identities: P.IdentityView[] } {
    return peopleMod.mergeCandidates(this.host, q, exceptId, limit);
  }
  messageActivity(ref: { personId?: string; identityId?: string }, onlySpace?: string, now = Date.now()): P.ActivityView | null {
    return peopleMod.messageActivity(this.host, ref, onlySpace, now);
  }
  activityChart(ref: { personId?: string; identityId?: string }, days: number, zone: Zone, now = Date.now()): P.ActivityChartView | null {
    return peopleMod.activityChart(this.host, ref, days, zone, now);
  }
  peopleChanges(): string[] {
    return this.peopleIndex.changes();
  }
  peopleChanged(ids: string[]) {
    this.peopleIndex.changed(ids);
  }
  loadPeopleSteps(): Generator<number, void> {
    return this.peopleIndex.loadSteps();
  }
  findPeople(needle: string, limit = 12): P.PersonHit[] {
    return this.peopleIndex.find(needle, limit);
  }

  // ------------------------------------------------------------ spaces, conversations, folders, categories & rules

  touchConversation(id: string, now = Date.now()) {
    convsMod.touchConversation(this.host, id, now);
  }
  setLeavePolicy(kind: 'space' | 'conversation', id: string, keep: boolean) {
    this.leavePolicies.set(`${kind}:${id}`, keep);
  }
  clearLeavePolicy(kind: 'space' | 'conversation', id: string) {
    this.leavePolicies.delete(`${kind}:${id}`);
  }
  placeInvite(kind: 'space' | 'conversation', id: string): P.PlaceInviteView | null {
    return convsMod.placeInvite(this.host, kind, id);
  }
  savePlaceInvite(kind: 'space' | 'conversation', id: string, inv: { url: string; source: P.PlaceInviteSource; expiresAt?: number | null; savedAt?: number }): P.PlaceInviteView {
    return convsMod.savePlaceInvite(this.host, kind, id, inv);
  }
  maybeRecordInvite(kind: 'space' | 'conversation', id: string, inv: { url: string; source: P.PlaceInviteSource; expiresAt?: number | null; savedAt?: number }): P.PlaceInviteView | null {
    return convsMod.maybeRecordInvite(this.host, kind, id, inv);
  }
  clearPlaceInvite(kind: 'space' | 'conversation', id: string) {
    convsMod.clearPlaceInvite(this.host, kind, id);
  }
  placeArchive(kind: 'space' | 'conversation', id: string): P.FrozenPlaceView | null {
    return convsMod.placeArchive(this.host, kind, id);
  }
  spaceDescendants(spaceId: string): { spaces: string[]; convs: string[] } {
    return convsMod.spaceDescendants(this.host, spaceId);
  }
  spaceStoredStats(spaceId: string): { messages: number; channels: number } {
    return convsMod.spaceStoredStats(this.host, spaceId);
  }
  spacesArchiveInfo(): P.SpacesArchiveInfoView {
    return convsMod.spacesArchiveInfo(this.host);
  }
  purgeArchive(kind: 'space' | 'conversation', id: string): boolean {
    return convsMod.purgeArchive(this.host, kind, id);
  }
  markRead(conversationId: string, upToTs: number): { accountId: string; upTo: string | null }[] {
    return convsMod.markRead(this.host, conversationId, upToTs);
  }
  folders(): P.FolderView[] {
    return convsMod.folders(this.host);
  }
  setFolders(folders: P.FolderView[]) {
    convsMod.setFolders(this.host, folders);
  }
  followArchive(): boolean {
    return convsMod.followArchive(this.host);
  }
  placePrefs(): P.PlacePrefView[] {
    return convsMod.placePrefs(this.host);
  }
  patchPlacePrefs(items: P.PlacePrefPatch[]) {
    convsMod.patchPlacePrefs(this.host, items);
  }
  categories(): P.CategoryView[] {
    return convsMod.categories(this.host);
  }
  placeCategories(): P.PlaceCategoryView[] {
    return convsMod.placeCategories(this.host);
  }
  putCategory(c: Omit<P.CategoryView, 'id'> & { id?: string }, position?: number): string {
    return convsMod.putCategory(this.host, c, position);
  }
  deleteCategory(id: string) {
    convsMod.deleteCategory(this.host, id);
  }
  setCategoryOverride(categoryId: string, kind: 'space' | 'conversation', placeId: string, assigned: boolean | null) {
    convsMod.setCategoryOverride(this.host, categoryId, kind, placeId, assigned);
  }
  putScores(kind: 'space' | 'conversation', placeId: string, scores: Record<string, number>, provider: string, hash: string) {
    convsMod.putScores(this.host, kind, placeId, scores, provider, hash);
  }
  categoriesChanged() {
    convsMod.categoriesChanged(this.host);
  }
  placeStats(sinceTs: number): P.PlaceStats {
    return convsMod.placeStats(this.host, sinceTs);
  }
  rules(): P.RuleView[] {
    return convsMod.rules(this.host);
  }
  setRule(scope: P.NotifyScope, target: string | null, level: P.NotifyLevel | null) {
    convsMod.setRule(this.host, scope, target, level);
  }
  effectiveAttachmentLimit(conversationId: string, accountId: string | null, transportCap?: number): P.ResolvedAttachmentLimit | null {
    return convsMod.effectiveAttachmentLimit(this.host, conversationId, accountId, transportCap);
  }
  spaceView(r: Row, accountIds?: string[], mute?: string | null, frozen?: P.FrozenPlaceView | null): P.SpaceView {
    return convsMod.spaceView(this.host, r, accountIds, mute, frozen);
  }
  edgesOfSpace(id: string): P.SpaceEdgeView[] {
    return convsMod.edgesOfSpace(this.host, id);
  }
  conversationView(id: string): P.ConversationView | null {
    return convsMod.conversationView(this.host, id);
  }
  conversationViews(ids: string[]): P.ConversationView[] {
    return convsMod.conversationViews(this.host, ids);
  }
  postFollow(conversationId: string): P.PostFollow | null {
    return convsMod.postFollow(this.host, conversationId);
  }
  placeLabel(conversationId: string): string | null {
    return convsMod.placeLabel(this.host, conversationId);
  }
  personDirects(personId: string): string[] {
    return convsMod.personDirects(this.host, personId);
  }
  channelStream(channelId: string): string[] {
    return convsMod.channelStream(this.host, channelId);
  }
  conversationsNamed(name: string): string[] {
    return convsMod.conversationsNamed(this.host, name);
  }
  notifyLook(conversationId: string | undefined, messageId: string | undefined): { icon?: string; network?: P.Network } {
    return convsMod.notifyLook(this.host, conversationId, messageId);
  }
  vantageAccounts(kind: 'space' | 'conversation', id: string): string[] {
    return convsMod.vantageAccounts(this.host, kind, id);
  }

  // ------------------------------------------------------------ messages, imports, history, reactions & triage

  importBatch(
    acc: AccountRow,
    b: { conversation: P.ConversationFact; identities: P.IdentityFact[]; messages: (P.MessageFact & { gone?: { how: 'deleted' | 'disappeared'; at?: number } })[] },
    o: { sourceSha: string; runId: string; dryRun: boolean; archiveNew: boolean; first: boolean },
  ): P.ImportCounts {
    return msgsMod.importBatch(this.host, acc, b, o);
  }
  importConflicts(sourceSha: string, limit = 100, offset = 0): P.ImportConflictView[] {
    return msgsMod.importConflicts(this.host, sourceSha, limit, offset);
  }
  importConflictCounts(sourceSha: string): Record<string, number> {
    return msgsMod.importConflictCounts(this.host, sourceSha);
  }
  decideImportConflict(messageId: string, kind: string, sourceSha: string, decision: 'take-source' | 'ignore' | null) {
    msgsMod.decideImportConflict(this.host, messageId, kind, sourceSha, decision);
  }
  undoImport(sourceSha: string): { removed: number } {
    return msgsMod.undoImport(this.host, sourceSha);
  }
  logChange(kind: P.ChangeView['target']['kind'], id: string, field: string, old: unknown, now: unknown, accountId: string | null, at = Date.now(), actorId?: string | null) {
    msgsMod.logChange(this.host, kind, id, field, old, now, accountId, at, actorId);
  }
  logChanges(kind: P.ChangeView['target']['kind'], id: string, accountId: string, fields: [string, string | null | undefined, string | null | undefined][]) {
    msgsMod.logChanges(this.host, kind, id, accountId, fields);
  }
  setStatus(iid: string, status: { text?: string; emoji?: string } | null, accountId: string | null, ts?: number) {
    msgsMod.setStatus(this.host, iid, status, accountId, ts);
  }
  setPresence(iid: string, state: P.PresenceView['state'], devices: P.PresenceView['devices'], accountId: string | null, ts?: number) {
    msgsMod.setPresence(this.host, iid, state, devices, accountId, ts);
  }
  memberCoverage(spaceId: string): P.MemberCoverageView | undefined {
    return msgsMod.memberCoverage(this.host, spaceId);
  }
  memberOf(identityIds: string[]): NonNullable<P.ProfileView['memberOf']> {
    return msgsMod.memberOf(this.host, identityIds);
  }
  ingestAboutMembers(placeKind: 'space' | 'conversation', placeId: string, accountId: string, about: P.About) {
    const acc = this.account(accountId);
    if (!acc) return;
    membersMod.ingestAboutMembers(this.host, acc, placeKind, placeId, about);
  }
  messageEvent(messageId: string, kind: P.MessageEventView['kind'], data: unknown, actorId: string | null, accountId: string | null, at = Date.now()) {
    msgsMod.messageEvent(this.host, messageId, kind, data, actorId, accountId, at);
  }
  changes(targets: { kind: P.ChangeView['target']['kind']; id: string }[], limit = 100, pick: { fields?: string[]; except?: string[]; rolesOf?: string[]; from?: number; to?: number } = {}): P.ChangeView[] {
    return msgsMod.changes(this.host, targets, limit, pick);
  }
  messageChanges(id: string): P.ChangeView[] | null {
    return msgsMod.messageChanges(this.host, id);
  }
  messageHistory(id: string): P.MessageHistoryView | null {
    return msgsMod.messageHistory(this.host, id);
  }
  reactorsView(messageId: string, key: string, style: P.ReactionStyle): P.MessageReactorsView {
    return msgsMod.reactorsView(this.host, messageId, key, style);
  }
  keptKinds(): Record<P.KeptKind, boolean> {
    return msgsMod.keptKinds(this.host);
  }
  eraseKept(what: P.KeptKind): number {
    return msgsMod.eraseKept(this.host, what);
  }
  setTriage(messageId: string, t: Pick<P.TriageView, 'decision' | 'score' | 'reasons' | 'decidedBy' | 'probs'> & { shadow?: P.TriageProbs; loud?: StoredLoud }, facts?: unknown) {
    msgsMod.setTriage(this.host, messageId, t, facts);
  }
  triageMark(messageId: string, marks: P.TriageMarks, now = Date.now()) {
    msgsMod.triageMark(this.host, messageId, marks, now);
  }
  setTriageFacts(messageId: string, facts: unknown) {
    msgsMod.setTriageFacts(this.host, messageId, facts);
  }
  customEmoji(network: P.Network, key: string): P.CustomEmojiFact | undefined {
    return msgsMod.customEmoji(this.host, network, key);
  }
  mediaUrl(raw: string | null | undefined, accountId: string | null | undefined): string | null {
    return this.media(raw, accountId);
  }
  reactionContextView(accountId: string, network: P.Network, ctx: P.ReactionContext): P.ReactionContextView {
    return msgsMod.reactionContextView(this.host, accountId, network, ctx);
  }
  reactionAccount(messageId: string, key: string, style: P.ReactionStyle): string | null {
    return msgsMod.reactionAccount(this.host, messageId, key, style);
  }
  addKnownReactors(acc: AccountRow, messageId: string, key: string, style: P.ReactionStyle, authors: string[], at?: Record<string, number>) {
    msgsMod.addKnownReactors(this.host, acc, messageId, key, style, authors, at);
  }
  reactionUsage(): P.ReactionUsage[] {
    return msgsMod.reactionUsage(this.host);
  }
  messageViews(rows: Row[]): P.MessageView[] {
    return msgsMod.messageViews(this.host, rows);
  }
  recordForward(messageId: string, view: P.ForwardView, now = Date.now()) {
    msgsMod.recordForward(this.host, messageId, view, now);
  }
  /** Mark a conversation as having an outgoing hub send in flight so echoes do not flash as external sends. */
  beginSend(conversationId: string) {
    this.sendingConvs.set(conversationId, (this.sendingConvs.get(conversationId) ?? 0) + 1);
  }
  /** Finish an in-flight outgoing send; any self echo ingested during it that wasn't ours is dirtied to flush its origin. */
  endSend(conversationId: string) {
    const next = (this.sendingConvs.get(conversationId) ?? 0) - 1;
    if (next > 0) {
      this.sendingConvs.set(conversationId, next);
      return;
    }
    this.sendingConvs.delete(conversationId);
    const pending = this.pendingSelfMsgs.get(conversationId);
    if (!pending) return;
    this.pendingSelfMsgs.delete(conversationId);
    for (const mid of pending) {
      this.pendingSelfIndex.delete(mid);
      if (!this.db.query('SELECT 1 FROM message_sent_here WHERE message_id = ?').get(mid)) this.dirty.messages.set(mid, false);
    }
  }
  /** Record that `messageId` was sent through this hub (dither-chat), whether or not its echo has landed yet. */
  recordSentHere(messageId: string, now = Date.now()) {
    const wasPending = this.pendingSelfIndex.delete(messageId);
    for (const set of this.pendingSelfMsgs.values()) set.delete(messageId);
    msgsMod.recordSentHere(this.host, messageId, now, wasPending);
  }
  /** Override when origin tracking began (demo world and tests). */
  setOriginTrackedSince(ts: number) {
    this._originTrackedSince = ts;
    this.db.query(`INSERT INTO meta (key, value) VALUES ('origin_tracked_since', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(String(ts));
  }
  private loadOriginTrackedSince() {
    const r = this.db.query(`SELECT value FROM meta WHERE key = 'origin_tracked_since'`).get() as Row | null;
    const n = r ? Number(r.value) : NaN;
    this._originTrackedSince = Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
  }
  forwardSource(messageId: string) {
    return msgsMod.forwardSource(this.host, messageId);
  }
  messageView(id: string): P.MessageView | null {
    return msgsMod.messageView(this.host, id);
  }
  identitiesOf(msgs: P.MessageView[]): P.IdentityView[] {
    return msgsMod.identitiesOf(this.host, msgs);
  }
  messages(conversationId: string, beforeTs: number | null, limit: number): P.MessagePage {
    return msgsMod.messages(this.host, conversationId, beforeTs, limit);
  }
  postActivity(network: P.Network, postId: string, limit = 1000): P.MessagePage {
    return msgsMod.postActivity(this.host, network, postId, limit);
  }
  personTimeline(personId: string, before: number | { ts: number; id: string | null } | null, limit: number): P.MessagePage & { conversationIds: string[] } {
    return this.mergedTimeline(this.personDirects(personId), typeof before === 'number' ? { ts: before, id: null } : before, limit);
  }
  mergedTimeline(convs: string[], before: { ts: number; id: string | null } | null, limit: number): P.MessagePage & { conversationIds: string[] } {
    return msgsMod.mergedTimeline(this.host, convs, before, limit);
  }
  inbox(sinceTs: number, now = Date.now()): P.InboxPage {
    return msgsMod.inbox(this.host, sinceTs, now);
  }
  static inboxQueries(sinceTs: number, now = Date.now()) {
    return msgsMod.inboxQueries(sinceTs, now);
  }
  messageContext(messageId: string, around: number): P.MessageContext | null {
    return msgsMod.messageContext(this.host, messageId, around);
  }
  messagesAfter(conversationId: string, afterTs: number, limit: number): P.MessagePage {
    return msgsMod.messagesAfter(this.host, conversationId, afterTs, limit);
  }

  // ------------------------------------------------------------ search

  filterNetworkHits(input: string, ids: string[]): Set<string> {
    return searchMod.filterNetworkHits(this.host, input, ids);
  }
  get searchIndexReady(): boolean {
    return this.searchTimeReady && !!this.db.query(`SELECT 1 FROM meta WHERE key = 'search_detail_ready'`).get();
  }
  search(input: string, limit = 50, cursor: string | null = null, context = 0, opts: SearchOptions = {}): P.SearchPage {
    return searchMod.search(this.host, input, limit, cursor, context, opts);
  }
  rankMatches(rows: Row[], q: P.SearchQuery, now = Date.now()): { r: Row; score: number; why: string }[] {
    return searchMod.rankMatches(this.host, rows, q, now);
  }
  fillSearchIndexSteps(): Generator<number, void> {
    return searchMod.fillSearchIndexSteps(this.host);
  }

  // ------------------------------------------------------------ bootstrap, flush & raw helpers

  bootstrap(opts: { edgesInConversations?: boolean; skipLiveOverlays?: boolean } = {}): P.Bootstrap {
    return syncMod.bootstrap(this.host, opts);
  }
  flush(all = false): P.ClientEvent[] {
    return syncMod.flush(this.host, all);
  }
  nativeOf(table: 'conversation' | 'message' | 'identity' | 'space', id: string): { network: P.Network; nativeId: string } | null {
    const r = this.db.query(`SELECT network, native_id FROM ${table} WHERE id = ?`).get(id) as Row | null;
    return r ? { network: r.network, nativeId: r.native_id } : null;
  }
  raw<T = Row>(sql: string, ...args: any[]): T[] {
    return this.db.query(sql).all(...args) as T[];
  }
  one<T = Row>(sql: string, ...args: any[]): T | null {
    return (this.db.query(sql).get(...args) as T) ?? null;
  }
}
