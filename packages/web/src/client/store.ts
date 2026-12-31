/** Client data and local edits. Creating a store requires no browser, socket or persistent storage. */
import { batch, signal } from '@preact/signals';
import { DEFAULT_RETENTION, noticeAccounts } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { diffRules, emptyDb, identityShown, prefKey, putIdentity, type Db, type TimelineCopy } from '../syncmodel.ts';
import { createVersions, type ScopedChanges } from '../versions.ts';
import type { TypingState } from '../typers.ts';
import type { Route } from '../routes.ts';
import type { Prefs } from '../prefs.ts';
import type { LinkPhase } from '../reconnect.ts';
import { ObservableTable } from './observable-table.ts';
import { createPreferences } from './prefs.ts';

export interface Timeline extends TimelineCopy {
  key: string;
  loading: boolean;
  /** Last message appended by a live event, so the phone can distinguish it from a page load. */
  liveTail?: string;
  /** The load under way is of older messages, above what is shown; otherwise it is the open, which the bar over the message box shows (waits.ts). */
  older?: boolean;
  /** The older-messages load under way is a silent background prefetch ahead of scroll: no top spinner unless the user reaches the top edge. */
  prefetch?: boolean;
  /** When the first page was requested. Reconnect needs it during the load. A failed preview clears it. */
  fetchedAt?: number;
  /** A full page may have seen a purge before the socket reports it. */
  pageSeq?: number;
  /** Last proven position of a saved or skipped page. Only a matching answer lets it follow db.sync again. */
  from?: P.SyncPosition;
  /** Settle provisional quotes against the surviving replies, or release all on discard. */
  withdrawQuotes?: (retained?: P.MessageView[]) => void;
  /** Loaded for a glance (Catch up's cards) from what the hub stored: opening it asks the network, as a first open does. */
  glance?: boolean;
  /** Hydrated from the device's kept-page cache during a glance before its first real open (so open attribution stays `kept`). */
  kept?: boolean;
  /** A person's chat: what they wrote in threads with others, in the range held (mail/chats.ts, ElsewhereView). */
  elsewhere?: P.ElsewhereView[];
}

/** A send this device keeps until the hub has it in its queue (outbox.ts); then the hub's row is shown (sendrows.ts). */
export interface PendingSend {
  tempId: string;
  conversationId: string;
  body: string;
  ts: number;
  accountId?: string;
  failed?: string;
  files?: string[];
  /** Waiting for the hub to be reachable again; it goes to the hub then, by itself. */
  queued?: boolean;
  /** Its files are still uploading (uploadsOf has their progress). */
  uploading?: boolean;
  editing?: boolean;
}

export interface AbsorbIdentitiesOptions {
  /** Replace an existing held identity when fields differ (default true). False inserts only absent identities. */
  overwrite?: boolean;
  /** Store without firing change signals (default false; e.g. hydrating a cached timeline that signals itself). */
  quiet?: boolean;
  /**
   * When true, only existing/changed identities signal (never unasked strangers): used for glances and older pages so
   * scrolling history does not trigger list redraws for strangers nobody asked for.
   */
  quietUnasked?: boolean;
}

/** Walk conversations and threads under a space up to `max`; returns null if the space holds more than `max`. */
export function spaceConvIdsInto(target: Pick<Db, 'children' | 'threads'>, spaceId: string, max: number): string[] | null {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (sid: string): boolean => {
    if (seen.has(sid)) return true;
    seen.add(sid);
    for (const e of target.children.get(sid) ?? []) {
      if (e.childKind === 'space') {
        if (!walk(e.childId)) return false;
      } else {
        out.push(e.childId);
        if (out.length > max) return false;
        for (const tid of target.threads.get(e.childId) ?? []) {
          out.push(tid);
          if (out.length > max) return false;
        }
      }
    }
    return true;
  };
  return walk(spaceId) ? out : null;
}

/** Quote positions belong to the ID, so a local edit keeps its position. A
 * missing row keeps just its position until it reappears or the store resets. */
class Quotes extends ObservableTable<string, P.MessageView> {
  private positions = new ObservableTable<string, Pick<P.SyncPosition, 'seq'>>();

  // Losing a notice shortcut must not advance the shared reply's content position. Another
  // page can still supply a newer edit, even if it predates this observer's loss of access.
  private limits = new ObservableTable<string, Map<string, number>>();

  // An empty map watches for a live notice's original without claiming
  // the missing message was deleted or restricting any of its observers.
  watchNotice(id: string) {
    if (!this.tracks(id)) this.limits.set(id, new Map());
  }

  tracks(id: string) {
    return this.known(id) || this.limits.peekHas(id);
  }

  private restrict(m: P.MessageView, hidden?: Map<string, number>, seq = -1) {
    if (!hidden?.size) return m;
    const via = noticeAccounts(m);
    const systemObservers = via.filter(a => seq > (hidden.get(a) ?? -Infinity));
    return systemObservers.length === via.length ? m : { ...m, systemObservers };
  }

  // Kept previews can carry a restricted observer list across a restart.
  needsNoticeRefresh(id: string, account: string) {
    const m = this.peek(id);
    // A purge records absence to block older copies. A fresh read after a
    // rejoin can still restore a backfilled original at a newer position.
    return !m || (!m.deleted && !noticeAccounts(m).includes(account));
  }

  hideNotice(id: string, accounts: string[], seq: number) {
    const hidden = new Map(this.limits.peek(id));
    for (const a of accounts) hidden.set(a, Math.max(seq, hidden.get(a) ?? -1));
    this.limits.set(id, hidden);
    const m = this.peek(id);
    if (m) this.set(id, this.restrict(m, hidden, this.sequence(id)));
  }

  noticeTarget(id: string, onPage?: (id: string) => P.MessageView | undefined) {
    const cached = this.get(id);
    if (cached || this.positions.has(id)) return cached;
    const m = onPage?.(id);
    return m && this.restrict(m, this.limits.get(id));
  }

  known(id: string) {
    return this.peekHas(id) || this.positions.peekHas(id);
  }

  sequence(id: string) {
    return this.positions.peek(id)?.seq;
  }

  apply(id: string, m: P.MessageView | undefined, at: Pick<P.SyncPosition, 'seq'>) {
    // Even a first report of absence must outrank a page we have yet to open.
    if ((this.sequence(id) ?? -1) > at.seq) return false;
    this.positions.set(id, at);
    if (!m) return super.delete(id);
    // A newer saved page can be withdrawn. Keep each observer's boundary for
    // any older copy that might then surface, even when this copy outranks it.
    this.set(id, this.restrict(m, this.limits.peek(id), at.seq));
    return true;
  }

  /** A page at this position already covers the entire commit. The live
   * frames in that commit share one object and still apply in order. */
  live(id: string, m: P.MessageView | undefined, at: Pick<P.SyncPosition, 'seq'>) {
    const previous = this.positions.peek(id);
    if (previous !== at && previous?.seq === at.seq) return false;
    return this.apply(id, m, at);
  }

  withdrawSaved(id: string) {
    this.positions.delete(id);
    return super.delete(id);
  }

  override delete(id: string) {
    this.limits.delete(id);
    return this.withdrawSaved(id);
  }

  override clear() {
    this.limits.clear();
    this.positions.clear();
    super.clear();
  }
}

interface ClientOptions {
  storage?: Storage;
  prefs?: Partial<Prefs>;
  route?: Route;
  versions?: ReturnType<typeof createVersions>;
}

export type ClientStore = ReturnType<typeof createClientStore>;

export function createClientStore(options: ClientOptions = {}) {
  const versions = options.versions ?? createVersions();
  const { changed, mailChanged, reactionUsageChanged } = versions;
  const { pref, setPrefs, resetPrefs } = createPreferences(options.storage, options.prefs);
  const initialRoute: Route = options.route ? { ...options.route } : { view: 'inbox' };
  const loaded = signal(false);

  /** Shared retention settings signal (loaded/updated by history.ts, read by profilecache.ts without an import cycle). */
  const retention = signal<P.RetentionSettings>(structuredClone(DEFAULT_RETENTION));

  /** The hub's state as this client knows it; syncmodel.ts says how bootstraps and events change it. */
  const db = emptyDb();

  const timelines = new Map<string, Timeline>();
  /** Messages referenced by replies that are outside the loaded page. */
  const quoted = new Quotes();
  const { accounts, identities, persons, spaces, conversations } = db;
  const tables = [accounts, identities, persons, spaces, conversations, quoted];
  const pruneTables = () => tables.forEach((table) => table.pruneSignals());
  versions.onBootstrapReset(pruneTables);
  const tableSignalCount = () => tables.reduce((n, table) => n + table.signalCount(), 0);
  const inbox = signal<P.MessageView[]>([]);
  /** How it sorts' mail (docs/mail.md): what triage decided on new mail this week, newest first. */
  const mailTriage = signal<P.MailTriageItem[]>([]);

  /** Others react to events too (usage.ts: time spent in places, sort settings), without state.ts knowing them. */
  const eventHooks = new Set<(ev: P.ClientEvent) => void>();

  const connected = signal(false);
  /** Notices on this hub (docs/notices.md): whether it may read them; null when it has none. */
  const noticesBoot = signal<P.NoticesBoot | null>(null);
  const pending = signal<PendingSend[]>([]);
  /**
   * The hub's send queue as it last said (docs/sync.md "The send queue"): every device's sends not yet in their chats.
   * `offset`: the hub's clock less this device's, for a countdown's seconds.
   */
  const hubSends = signal<{ rows: P.SendRow[]; offset: number }>({ rows: [], offset: 0 });
  /** The sends pressed on this device since the page loaded: only these take the view to the newest end (Timeline). */
  const sentHere = new Set<string>();
  /** Who is typing where, live only (typing.ts). */
  const typing = signal<TypingState>({});
  const route = signal<Route>({ ...initialRoute });
  /** Only the message whose notification opened this visit. A normal link, back or a new open clears it. */
  const notificationMessage = signal<string | null>(null);
  /** Monotonic counter bumped on each notification open so re-tapping the same message scrolls and flashes again. */
  const notificationTapSeq = signal(0);
  route.subscribe(() => { notificationMessage.value = null; });
  /** The message the composer is rewriting. */
  const editing = signal<P.MessageView | null>(null);
  /** Submitted edits awaiting the network version. These never enter the message store or snapshots. */
  const savingEdits = signal<ReadonlyMap<string, { original: P.MessageView; body: string }>>(new Map());
  const deletingIds = signal<ReadonlySet<string>>(new Set());
  /** What you wrote in an edit the hub refused, by message: editing it again starts from there, not from the old text. */
  const editDrafts = new Map<string, string>();
  const readProgress = signal<{ pending: number; failed: number }>({ pending: 0, failed: 0 });
  /** Gradual visual state while the hub is disconnected (reconnect.ts, ui/Offline.tsx, statusline.ts). */
  const linkPhase = signal<LinkPhase>('quiet');
  /** The hub has been out of reach long enough to be called offline (synced with `linkPhase === 'offline'`). */
  const unreachable = signal(false);
  /** Whether this page has reached the hub at least once ("Connecting…" before, "Reconnecting…" after). */
  const everLinked = signal(false);

  /**
   * The hub said it is stopping (a `stopping` frame, docs/sync.md "Restarts"): since when, how long its restarts usually
   * take, and the code it ran, to tell an update from the same code again once it is back. While set the app tries every
   * second and does not call it offline; it gives up on that after RESTART_LONGEST, or four usual restarts if longer.
   */
  const restarting = signal<{ at: number; usualMs?: number; build?: string } | null>(null);
  /** When the next try to reach the hub goes, while it is out of reach and waiting to try; null otherwise. */
  const nextTry = signal<number | null>(null);
  /** Since when a catch-up with the hub has been under way (the socket's, a sync, a bootstrap over a copy); null when none. */
  const catchingUp = signal<number | null>(null);
  /**
   * The last catch-up that finished: when, how long it took, how many new messages from others it brought, what it
   * followed, and whether a connecting/offline indicator had been shown before it (ui/InboxStatus.tsx).
   */
  const caught = signal<{ at: number; took: number; fresh: number; after?: 'updated' | 'restarted' | 'app'; shown?: boolean } | null>(null);
  /**
   * A start with nothing kept on this device, as its bootstrap comes (ui/Loader.tsx): reaching the hub, its bytes coming
   * (`total` as the hub says it, unpacked), then the page setting it up, which has no bytes to count.
   */
  const firstLoad = signal<{ phase: 'reach' | 'download' | 'draw'; got: number; total: number | null }>({ phase: 'reach', got: 0, total: null });
  /** The hub's translation settings and the networks that translate their own posts; null until first asked. */
  const translation = signal<{ settings: P.TranslateSettings; networks: P.Network[] } | null>(null);

  /**
   * Absorb identities into `target`, keeping `identityByNative` consistent and skipping unchanged entries.
   * Fires only the narrow change signal needed (batched once for the whole list) when anything actually changed.
   * Returns true if at least one identity was inserted or updated.
   */
  function absorbIdentitiesInto(target: Db, list: readonly P.IdentityView[], opts: AbsorbIdentitiesOptions = {}): boolean {
    if (!list.length) return false;
    const overwrite = opts.overwrite !== false;
    let any = false;
    let anyShown = false;
    let anyUnasked = false;
    let changedIds: Set<string> | null = null;
    let changedPersons: Set<string> | null = null;
    for (const i of list) {
      if (!overwrite && target.identities.peekHas(i.id)) continue;
      // Use `.peek()` so reading before `identityShown()` does not record unseen strangers as missed lookups.
      const prevPersonId = target.identities.peek(i.id)?.personId;
      const shown = identityShown(target, i);
      if (putIdentity(target, i)) {
        any = true;
        if (shown) {
          anyShown = true;
          (changedIds ??= new Set()).add(i.id);
          if (i.personId) (changedPersons ??= new Set()).add(i.personId);
          if (prevPersonId && prevPersonId !== i.personId) (changedPersons ??= new Set()).add(prevPersonId);
        } else anyUnasked = true;
      }
    }
    if (!any || opts.quiet) return any;
    if (anyShown) changed('identity', undefined, { identities: true, identityIds: changedIds ?? undefined, personIds: changedPersons ?? undefined });
    else if (anyUnasked && !opts.quietUnasked) changed('unasked', undefined, {});
    return true;
  }

  /** Absorb identities from an API response or page into the client store. */
  function absorbIdentities(list: readonly P.IdentityView[], opts?: AbsorbIdentitiesOptions): boolean {
    return absorbIdentitiesInto(db, list, opts);
  }

  /** Absorb mail thread summaries into `target.mail.threads`, firing `mailChanged()` only when data changed. */
  function absorbMailThreadsInto(target: Db, list: readonly P.MailThreadView[], opts: { notify?: boolean } = {}): boolean {
    if (!list.length) return false;
    let any = false;
    for (const t of list) {
      const prev = target.mail.threads.get(t.id);
      if (prev && (prev === t || JSON.stringify(prev) === JSON.stringify(t))) continue;
      target.mail.threads.set(t.id, t);
      any = true;
    }
    if (any && opts.notify !== false) mailChanged();
    return any;
  }

  /** Absorb mail thread summaries into the client store. */
  function absorbMailThreads(list: readonly P.MailThreadView[], opts?: { notify?: boolean }): boolean {
    return absorbMailThreadsInto(db, list, opts);
  }

  /** Mark a mail thread read locally in `target.mail.threads` and notify mail subscribers if it had unread mail. */
  function markMailThreadReadInto(target: Db, id: string): boolean {
    const t = target.mail.threads.get(id);
    if (!t?.unread) return false;
    target.mail.threads.set(id, { ...t, unread: 0 });
    mailChanged();
    return true;
  }

  /** Mark a mail thread read locally. */
  function markMailThreadReadLocal(id: string): boolean {
    return markMailThreadReadInto(db, id);
  }

  type MailListEntry = NonNullable<ReturnType<Db['mail']['lists']['get']>>;

  /** Patch a loaded mail list entry locally and notify mail subscribers. */
  function setMailListLocalInto(target: Db, key: string, patch: Partial<MailListEntry>): boolean {
    const cur = target.mail.lists.get(key);
    if (!cur) return false;
    target.mail.lists.set(key, { ...cur, ...patch });
    mailChanged();
    return true;
  }

  /** Patch a loaded mail list entry locally. */
  function setMailListLocal(key: string, patch: Partial<MailListEntry>): boolean {
    return setMailListLocalInto(db, key, patch);
  }

  /** Update or insert a single mail outbox item locally. */
  function putMailOutboxInto(target: Db, item: P.MailOutboxView, opts: { onlyExisting?: boolean } = {}): boolean {
    if (opts.onlyExisting && !target.mail.outbox.has(item.id)) return false;
    target.mail.outbox.set(item.id, item);
    mailChanged();
    return true;
  }
  function putMailOutbox(item: P.MailOutboxView, opts?: { onlyExisting?: boolean }): boolean {
    return putMailOutboxInto(db, item, opts);
  }

  /** Remove a mail outbox item locally. */
  function removeMailOutboxInto(target: Db, id: string): boolean {
    const had = target.mail.outbox.delete(id);
    mailChanged();
    return had;
  }
  function removeMailOutbox(id: string): boolean {
    return removeMailOutboxInto(db, id);
  }

  /** Replace the local mail outbox map from a hub refresh. */
  function replaceMailOutboxInto(target: Db, items: readonly P.MailOutboxView[]) {
    target.mail.outbox = new Map(items.map((o) => [o.id, o]));
    mailChanged();
  }
  function replaceMailOutbox(items: readonly P.MailOutboxView[]) {
    replaceMailOutboxInto(db, items);
  }

  /** Increment local reaction usage and bump only `reactionUsageRev`. */
  function recordReactionUsageInto(target: Db, network: P.Network, key: string, emoji?: P.CustomEmojiView) {
    const u = target.reactionUsage.find((x) => x.key === key && x.network === network);
    if (u) u.count++;
    else target.reactionUsage.push({ key, network, count: 1, ...(emoji ? { emoji } : {}) });
    target.reactionUsage.sort((a, b) => b.count - a.count);
    reactionUsageChanged();
  }
  function recordReactionUsage(network: P.Network, key: string, emoji?: P.CustomEmojiView) {
    recordReactionUsageInto(db, network, key, emoji);
  }

  /** Replace a conversation entry locally (used by arrived.ts overlay swap/restore). */
  function setConversationLocal(id: string, conv: P.ConversationView) {
    db.conversations.set(id, conv);
  }

  /** Optimistically update folders locally and notify spaces/lists. */
  function setFoldersLocal(folders: P.FolderView[]) {
    db.folders = folders;
    changed('meta', undefined, { spaces: true });
  }

  /** Authoritative rules generation (incremented on hub `rules` events and bootstraps, never on local optimistic edits). */
  let rulesHubGen = 0;
  const rulesGeneration = () => rulesHubGen;
  function noteRulesFromHub() {
    rulesHubGen++;
  }

  /** Replace `target.rules` locally and emit only the `diffRules`-scoped change signals. */
  function setRulesLocalInto(target: Db, next: P.RuleView[]): boolean {
    const diff = diffRules(target.rules, next);
    target.rules = next;
    if (!diff.any) return false;
    const convs = new Set<string>();
    const scope: ScopedChanges = { rules: true, convs };
    for (const cid of diff.convs) {
      convs.add(cid);
      for (const tid of target.threads.get(cid) ?? []) convs.add(tid);
    }
    for (const sid of diff.spaces) {
      const under = spaceConvIdsInto(target, sid, 256);
      if (under) for (const id of under) convs.add(id);
      else scope.globalRules = true;
    }
    if (diff.broad) scope.globalRules = true;
    changed('meta', undefined, scope);
    return true;
  }

  /** Replace `db.rules` locally with `diffRules`-scoped signaling. */
  function setRulesLocal(next: P.RuleView[]): boolean {
    return setRulesLocalInto(db, next);
  }

  /** Optimistically patch placePrefs locally and notify the narrowest affected scope. */
  function patchPlacePrefsLocal(items: P.PlacePrefPatch[]) {
    const convs = new Set<string>();
    let spaces = false;
    for (const i of items) {
      const k = prefKey(i.kind, i.id);
      const cur = db.placePrefs.get(k) ?? { kind: i.kind, id: i.id, position: null, pinned: false, hidden: false, open: false, railed: false };
      const next: P.PlacePrefView = { ...cur, ...(i as Partial<P.PlacePrefView>) };
      if (i.mentionScope === null) delete next.mentionScope;
      if (i.mentionSameNetwork === null) delete next.mentionSameNetwork;
      if (i.pictures === null) delete next.pictures;
      db.placePrefs.set(k, next);
      if (i.kind === 'conversation') convs.add(i.id);
      else spaces = true;
    }
    const onlyOpen = items.every((i) => Object.keys(i).every((k) => k === 'kind' || k === 'id' || k === 'open'));
    changed(onlyOpen ? 'open' : 'meta', undefined, onlyOpen ? {} : { ...(spaces ? { spaces: true } : {}), ...(convs.size ? { convs } : {}) });
  }

  /** Advance the local journal sync sequence after applying a live frame. */
  function advanceSyncSeq(seq: number) {
    if (db.sync && seq > db.sync.seq) db.sync = { ...db.sync, seq };
  }

  /** Reset in place so held references to the database, signals and collections stay valid. */
  function reset() {
    batch(() => {
      loaded.value = false;
      retention.value = structuredClone(DEFAULT_RETENTION);
      for (const table of tables) table.clear();
      identities.missed.clear();
      Object.assign(db, emptyDb(), { accounts, identities, persons, spaces, conversations });
      timelines.clear();
      inbox.value = [];
      mailTriage.value = [];
      eventHooks.clear();
      connected.value = false;
      noticesBoot.value = null;
      pending.value = [];
      hubSends.value = { rows: [], offset: 0 };
      sentHere.clear();
      typing.value = {};
      route.value = { ...initialRoute };
      notificationMessage.value = null;
      notificationTapSeq.value = 0;
      editing.value = null;
      savingEdits.value = new Map();
      deletingIds.value = new Set();
      editDrafts.clear();
      readProgress.value = { pending: 0, failed: 0 };
      linkPhase.value = 'quiet';
      unreachable.value = false;
      everLinked.value = false;
      restarting.value = null;
      nextTry.value = null;
      catchingUp.value = null;
      caught.value = null;
      firstLoad.value = { phase: 'reach', got: 0, total: null };
      translation.value = null;
      rulesHubGen = 0;
      resetPrefs();
      versions.reset();
      versions.onBootstrapReset(pruneTables);
    });
  }

  return {
    versions, reset, tableSignalCount, loaded, retention, db, timelines, quoted, inbox, mailTriage, eventHooks, connected,
    noticesBoot, pending, hubSends, sentHere, typing, route, notificationMessage, notificationTapSeq, editing, savingEdits, deletingIds,
    editDrafts, readProgress, linkPhase, unreachable, everLinked, restarting, nextTry, catchingUp, caught,
    firstLoad, translation, absorbIdentitiesInto, absorbIdentities, absorbMailThreadsInto, absorbMailThreads,
    markMailThreadReadInto, markMailThreadReadLocal, setMailListLocalInto, setMailListLocal, putMailOutboxInto,
    putMailOutbox, removeMailOutboxInto, removeMailOutbox, replaceMailOutboxInto, replaceMailOutbox,
    recordReactionUsageInto, recordReactionUsage, setConversationLocal, setFoldersLocal, rulesGeneration,
    noteRulesFromHub, setRulesLocalInto, setRulesLocal, patchPlacePrefsLocal, advanceSyncSeq, pref, setPrefs,
  };
}
