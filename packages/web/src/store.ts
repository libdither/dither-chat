/**
 * The client's copy of the hub's data, and the hooks told of each event: its own module, importing nothing of
 * state.ts, so the snapshot (snapshot.ts) can read and fill it while state.ts calls the snapshot, with no import cycle
 * (docs/testing.md "Import cycles"). state.ts re-exports all of it; components keep importing from there.
 */
import { signal } from '@preact/signals';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { diffRules, emptyDb, identityShown, prefKey, putIdentity, type Db } from './syncmodel.ts';
import { changed, mailChanged, reactionUsageChanged, type ScopedChanges } from './versions.ts';

export const loaded = signal(false);

/** Shared retention settings signal (loaded/updated by history.ts, read by profilecache.ts without an import cycle). */
export const retention = signal<P.RetentionSettings>(DEFAULT_RETENTION);

/** The hub's state as this client knows it; syncmodel.ts says how bootstraps and events change it. */
export const db = emptyDb();

export interface Timeline {
  key: string;
  messages: P.MessageView[];
  hasMore: boolean;
  loading: boolean;
  /** The load under way is of older messages, above what is shown; otherwise it is the open, which the bar over the message box shows (waits.ts). */
  older?: boolean;
  /** The older-messages load under way is a silent background prefetch ahead of scroll: no top spinner unless the user reaches the top edge. */
  prefetch?: boolean;
  /** person timelines: the direct conversations merged into it */
  conversationIds?: string[];
  /** Jumped to an old message: this window does not reach the latest ones. */
  detached?: boolean;
  /** When its first page was asked of the hub. A reconnect catches up the ones that have it. */
  fetchedAt?: number;
  /** A copy kept on this device: the journal position it is current to, until the hub has caught it up. */
  from?: P.SyncPosition;
  /** Loaded for a glance (Catch up's cards) from what the hub stored: opening it asks the network, as a first open does. */
  glance?: boolean;
  /** Hydrated from the device's kept-page cache during a glance before its first real open (so open attribution stays `kept`). */
  kept?: boolean;
  /** A person's chat: what they wrote in threads with others, in the range held (mail/chats.ts, ElsewhereView). */
  elsewhere?: P.ElsewhereView[];
}
export const timelines = new Map<string, Timeline>();
/** Messages referenced by replies that are outside the loaded page. */
export const quoted = new Map<string, P.MessageView>();
export const inbox = signal<P.MessageView[]>([]);
/** How it sorts' mail (docs/mail.md): what triage decided on new mail this week, newest first. */
export const mailTriage = signal<P.MailTriageItem[]>([]);

/** Others react to events too (usage.ts: time spent in places, sort settings), without state.ts knowing them. */
export const eventHooks = new Set<(ev: P.ClientEvent) => void>();

// ------------------------------------------------------------------ encapsulated store mutators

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

/**
 * Absorb identities into `target`, keeping `identityByNative` consistent and skipping unchanged entries.
 * Fires only the narrow change signal needed (batched once for the whole list) when anything actually changed.
 * Returns true if at least one identity was inserted or updated.
 */
export function absorbIdentitiesInto(target: Db, list: readonly P.IdentityView[], opts: AbsorbIdentitiesOptions = {}): boolean {
  if (!list.length) return false;
  const overwrite = opts.overwrite !== false;
  let any = false;
  let anyShown = false;
  let anyUnasked = false;
  let changedIds: Set<string> | null = null;
  let changedPersons: Set<string> | null = null;
  for (const i of list) {
    if (!overwrite && target.identities.has(i.id)) continue;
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
export function absorbIdentities(list: readonly P.IdentityView[], opts?: AbsorbIdentitiesOptions): boolean {
  return absorbIdentitiesInto(db, list, opts);
}

/** Absorb mail thread summaries into `target.mail.threads`, firing `mailChanged()` only when data changed. */
export function absorbMailThreadsInto(target: Db, list: readonly P.MailThreadView[], opts: { notify?: boolean } = {}): boolean {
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
export function absorbMailThreads(list: readonly P.MailThreadView[], opts?: { notify?: boolean }): boolean {
  return absorbMailThreadsInto(db, list, opts);
}

/** Mark a mail thread read locally in `target.mail.threads` and notify mail subscribers if it had unread mail. */
export function markMailThreadReadInto(target: Db, id: string): boolean {
  const t = target.mail.threads.get(id);
  if (!t?.unread) return false;
  target.mail.threads.set(id, { ...t, unread: 0 });
  mailChanged();
  return true;
}

/** Mark a mail thread read locally. */
export function markMailThreadReadLocal(id: string): boolean {
  return markMailThreadReadInto(db, id);
}

type MailListEntry = NonNullable<ReturnType<Db['mail']['lists']['get']>>;

/** Patch a loaded mail list entry locally and notify mail subscribers. */
export function setMailListLocalInto(target: Db, key: string, patch: Partial<MailListEntry>): boolean {
  const cur = target.mail.lists.get(key);
  if (!cur) return false;
  target.mail.lists.set(key, { ...cur, ...patch });
  mailChanged();
  return true;
}

/** Patch a loaded mail list entry locally. */
export function setMailListLocal(key: string, patch: Partial<MailListEntry>): boolean {
  return setMailListLocalInto(db, key, patch);
}

/** Update or insert a single mail outbox item locally. */
export function putMailOutboxInto(target: Db, item: P.MailOutboxView, opts: { onlyExisting?: boolean } = {}): boolean {
  if (opts.onlyExisting && !target.mail.outbox.has(item.id)) return false;
  target.mail.outbox.set(item.id, item);
  mailChanged();
  return true;
}
export function putMailOutbox(item: P.MailOutboxView, opts?: { onlyExisting?: boolean }): boolean {
  return putMailOutboxInto(db, item, opts);
}

/** Remove a mail outbox item locally. */
export function removeMailOutboxInto(target: Db, id: string): boolean {
  const had = target.mail.outbox.delete(id);
  mailChanged();
  return had;
}
export function removeMailOutbox(id: string): boolean {
  return removeMailOutboxInto(db, id);
}

/** Replace the local mail outbox map from a hub refresh. */
export function replaceMailOutboxInto(target: Db, items: readonly P.MailOutboxView[]) {
  target.mail.outbox = new Map(items.map((o) => [o.id, o]));
  mailChanged();
}
export function replaceMailOutbox(items: readonly P.MailOutboxView[]) {
  replaceMailOutboxInto(db, items);
}

/** Increment local reaction usage and bump only `reactionUsageRev`. */
export function recordReactionUsageInto(target: Db, network: P.Network, key: string, emoji?: P.CustomEmojiView) {
  const u = target.reactionUsage.find((x) => x.key === key && x.network === network);
  if (u) u.count++;
  else target.reactionUsage.push({ key, network, count: 1, ...(emoji ? { emoji } : {}) });
  target.reactionUsage.sort((a, b) => b.count - a.count);
  reactionUsageChanged();
}
export function recordReactionUsage(network: P.Network, key: string, emoji?: P.CustomEmojiView) {
  recordReactionUsageInto(db, network, key, emoji);
}

/** Replace a conversation entry locally (used by arrived.ts overlay swap/restore). */
export function setConversationLocal(id: string, conv: P.ConversationView) {
  db.conversations.set(id, conv);
}

/** Optimistically update folders locally and notify spaces/lists. */
export function setFoldersLocal(folders: P.FolderView[]) {
  db.folders = folders;
  changed('meta', undefined, { spaces: true });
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

/** Authoritative rules generation (incremented on hub `rules` events and bootstraps, never on local optimistic edits). */
let rulesHubGen = 0;
export const rulesGeneration = () => rulesHubGen;
export function noteRulesFromHub() {
  rulesHubGen++;
}

/** Replace `target.rules` locally and emit only the `diffRules`-scoped change signals. */
export function setRulesLocalInto(target: Db, next: P.RuleView[]): boolean {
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
export function setRulesLocal(next: P.RuleView[]): boolean {
  return setRulesLocalInto(db, next);
}

/** Optimistically patch placePrefs locally and notify the narrowest affected scope. */
export function patchPlacePrefsLocal(items: P.PlacePrefPatch[]) {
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
export function advanceSyncSeq(seq: number) {
  if (db.sync && seq > db.sync.seq) db.sync = { ...db.sync, seq };
}
