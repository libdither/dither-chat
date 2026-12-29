import { batch } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { afterContent } from '../boot.ts';
import { dropPages, pages, persistSoon } from '../snapshot.ts';
import { applyBootstrapTo, applyEventTo, applySyncTo, conversationMetaChanged, diffRules, identityShown, indexThreads, onlyOpens, leaveOtherTimelines, pageCovers, NOT_DB, sameJson, streamChannelOf, prefKey } from '../syncmodel.ts';
import { applyPresence } from '../presence.ts';
import { changed, evictConv, mailChanged, notifyBootstrapReset, presenceRev, pruneConvRevs, pruneIdentityRevs, pruneTimelineRevs, reactionUsageChanged, timelineChanged, type ScopedChanges } from '../versions.ts';
import { applyTyping } from '../typers.ts';
import { applyPlanEvent, calendarFromBootstrap, loadPlans } from '../plans.ts';
import { api } from '../api.ts';
import { liveInbox, loadChatInbox, resumeInbox } from './inbox.ts';
import { absorbIdentities, db, eventHooks, inbox, loaded, mailTriage, noteRulesFromHub, quoted, spaceConvIdsInto, timelines, noticesBoot, typing, readProgress } from '../store.ts';
import { applyCalls, applyVoice } from '../ringing.ts';
import { closeCleared } from '../shade.ts';
import { readHere, onNotify } from './navigation.ts';
import { noteDestination, retireRooms, sharedTimeline, type FramePosition } from './history.ts';
import { visibleTimelines } from './banners.ts';
import { mailMoved, catchUp, loadTimeline, liveMessage, refreshHiddenTargets, type ConfirmedNotices, type timelineResume } from './timelines.ts';
import { setHubSends } from './sends.ts';
import { requestBootstrap, ws, hubStopping } from './connection.ts';

/** The week's mail decisions afresh (asked when Catch up or How it sorts opens: a page resumed from its snapshot holds an older list). */
export async function loadMailTriage() {
  if (db.mail.access.state === 'off') return;
  const page = await api<P.MailTriagePage>('/api/mail/triage').catch(() => null);
  if (!page) return;
  mailTriage.value = page.items;
  changed('inbox');
}

/** Thread views carry their newest decision: the week's mail decisions follow them (new mail, a read, a mark elsewhere). */
function mergeMailTriage(threads: P.MailThreadView[]) {
  const fresh = threads.map((t) => t.triage).filter((x): x is P.MailTriageItem => !!x);
  if (!fresh.length) return;
  const by = new Map(mailTriage.value.map((x) => [x.id, x]));
  let moved = false;
  for (const x of fresh) {
    const was = by.get(x.id);
    if (was && was.unread === x.unread && !!was.triage.marks?.less === !!x.triage.marks?.less && was.triage.decision === x.triage.decision) continue;
    by.set(x.id, x);
    moved = true;
  }
  if (!moved) return;
  mailTriage.value = [...by.values()].sort((a, b) => b.ts - a.ts);
  changed('inbox');
}

/** O(1) index from selfIdentityId -> AccountView, rebuilt whenever db.accounts changes. */
export let selfAccountByIdentity = new Map<string, P.AccountView>();
function rebuildSelfAccounts() {
  const m = new Map<string, P.AccountView>();
  for (const a of db.accounts.values()) if (a.selfIdentityId) m.set(a.selfIdentityId, a);
  selfAccountByIdentity = m;
}

let unnumbered: FramePosition | undefined;

/** A refused resume or a new journal invalidates the device's older timeline pages. */
export function applyBootstrap(b: P.Bootstrap, refused = false) {
  return batch(() => applyBootstrapBatch(b, refused || (!!db.sync && !!b.sync && db.sync.epoch !== b.sync.epoch)));
}

function applyBootstrapBatch(b: P.Bootstrap, reset: boolean) {
  if (reset) {
    unnumbered = undefined;
    for (const t of timelines.values()) t.pageSeq = undefined;
    void dropPages();
    quoted.clear();
    inbox.value = [];
    timelineChanged();
  }
  applyBootstrapTo(db, b);
  rebuildSelfAccounts();
  noteRulesFromHub();
  pruneConvRevs(db.conversations);
  pruneIdentityRevs(db.identities, db.persons);
  pruneTimelineRevs(timelines);
  notifyBootstrapReset();
  presenceRev.value++;
  // A calendar account on the hub (plans.ts, docs/calendar.md): its plans once the socket is up (now, if it is).
  if (calendarFromBootstrap(b) && ws?.readyState === WebSocket.OPEN) afterContent(() => void loadPlans());
  noticesBoot.value = b.notices ?? null;
  if (b.sends) setHubSends(b.sends.rows, b.sends.now);
  loaded.value = true;
  changed('meta');
  mailChanged();
  return reset;
}

/** Walk conversations and threads under a space up to `max`; returns null if the space holds more than `max`. */
const spaceConvIds = (spaceId: string, max: number) => spaceConvIdsInto(db, spaceId, max);

/** Message-request target conversation ids, for diffing which conversations gained or lost a held request. */
function requestConvIds(list: readonly P.RequestView[]): Set<string> {
  const out = new Set<string>();
  for (const r of list) if (r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id) out.add(r.target.id);
  return out;
}

/** Direct conversations belonging to a peer person, for notifying sibling directs when a route is added/removed. */
function touchPeerDirects(personId: string | null | undefined, into: Set<string>) {
  if (!personId) return;
  for (const c of db.conversations.values()) if (c.shape === 'direct' && c.peerPersonId === personId) into.add(c.id);
}

/** Classify identities about to be stored via `applyEventTo`: skips unchanged ones and checks `identityShown`. */
function classifyIdentities(list: readonly P.IdentityView[]): { shown: boolean; unasked: boolean } {
  let shown = false;
  let unasked = false;
  for (const i of list) {
    const old = db.identities.peek(i.id);
    if (old && sameJson(old, i)) continue;
    if (identityShown(db, i)) shown = true;
    else unasked = true;
  }
  return { shown, unasked };
}

// Pending frames share the position of the next successful write. Older
// hubs leave it unknown until the numbered frame actually reaches us.
function framePosition(position?: FramePosition, committedAt?: number): FramePosition {
  if (!position) {
    const pending = unnumbered ??= { seq: Infinity };
    if (committedAt !== undefined) pending.seq = committedAt;
    return pending;
  }
  if (!unnumbered) return position;
  const held = unnumbered;
  unnumbered = undefined;
  held.seq = position.seq;
  return held;
}

export function applyEvents(events: P.ClientEvent[], committedAt?: number) {
  batch(() => {
    const end = events.at(-1);
    const at = framePosition(end?.t === 'sync' ? end : undefined, end?.t === 'sync.pending' ? end.seq : committedAt);
    const affected = retireRooms(events, at);
    applyEventsBatch(events, at, affected);
    liveInbox(events);
  });
}

function applyEventsBatch(
  events: P.ClientEvent[], at: FramePosition, affected?: ReturnType<typeof retireRooms>,
  replay?: { from: P.SyncPosition; confirmed?: ConfirmedNotices },
) {
  const from = replay?.from ?? db.sync;
  let threadsDirty = false;
  let accountsDirty = false;
  let presenceChanged = false;
  /** Timelines a newer message may be missing from, and that message's id. */
  const behind = new Map<string, string>();
  // A returning route can have older history missing from the live frame.
  // A full-page check takes precedence over a last-message hint for the same key.
  const regrouped = new Map<string, boolean>();
  let delivered: Set<string> | undefined;
  let joined = false;
  let gained: Set<string> | undefined;
  let list = false;
  let attention = false;
  let meta = false;
  let shown = false;
  let unaskedId = false;
  let mail = false;
  let opened = false;
  let devices = false;
  const touchedConvs = new Set<string>();
  const scope: ScopedChanges = { convs: touchedConvs };
  const touchSpace = (spaceId: string) => {
    const under = spaceConvIds(spaceId, 256);
    if (under) for (const id of under) touchedConvs.add(id);
    else scope.globalRules = true;
  };
  /**
   * The conversations whose last message, counts or inbox score changed, while that is all that changed (versions.ts
   * `convsChangedSince`); null once anything else did.
   */
  let scoped: Set<string> | null = new Set();
  for (const ev of events) {
    let spaceCheck: { id: string; prevParents: string[]; prevChildSpaces: string[]; muteChanged: boolean } | null = null;
    // Mail has its own signal: chat's lists do not draw again for it.
    if (ev.t.startsWith('mail.') || ev.t === 'rung') {
      mail = true;
    } else if (ev.t === 'devices') {
      // The hub's list of devices, sent at every start: Settings shows it, and nothing a place, a count or a name reads.
      devices = true;
    } else if (!NOT_DB.has(ev.t)) {
      switch (ev.t) {
        case 'conversation': {
          const c = ev.conversation;
          const prev = db.conversations.peek(c.id);
          if (!prev) joined = true;
          if (!c.frozen && from && at.seq > from.seq) {
            // The journal keeps the changed room, not the live backfill flag.
            // A page opened during replay may still need its missing targets.
            const history = replay || ev.backfilled || (!prev?.lastMessage && c.lastMessage);
            for (const v of c.vantages) if (history || prev?.frozen || !prev?.vantages.some(p => p.accountId === v.accountId))
              (gained ??= new Set()).add(v.accountId);
          }
          // A newly joined room may first arrive empty, then get its history in a later frame.
          if (!prev?.lastMessage && c.lastMessage) {
            const t = sharedTimeline(c);
            if (t && !t.detached && !regrouped.get(t.key) && !pageCovers(t, at.seq)) {
              // A reconnect delta delivers its messages on the page, outside this event list.
              const id = c.lastMessage.id;
              delivered ??= new Set(events.flatMap((e) => e.t === 'message' ? [e.message.id] : []));
              if (affected?.has(t) || ev.backfilled || (!delivered.has(id) && !t.messages.some((m) => m.id === id))) {
                regrouped.set(t.key, true);
              }
            }
          }
          if (!prev || !sameJson(prev, c)) {
            list = true;
            if (conversationMetaChanged(prev, c)) meta = true;
            if (scoped) scoped.add(c.id);
            touchedConvs.add(c.id);
            if (!prev || prev.name !== c.name || prev.vantages.length !== c.vantages.length || prev.vantages.some((v, idx) => v.accountId !== c.vantages[idx]?.accountId))
              scope.convNames = true;
            if (c.shape === 'thread' && c.parentId && (!prev || prev.parentId !== c.parentId || prev.archived !== c.archived)) {
              touchedConvs.add(c.parentId);
              if (prev?.parentId && prev.parentId !== c.parentId) touchedConvs.add(prev.parentId);
            }
            if (c.shape === 'direct' && (!prev || prev.peerPersonId !== c.peerPersonId)) {
              scope.convNames = true;
              touchPeerDirects(c.peerPersonId, touchedConvs);
              if (prev?.peerPersonId && prev.peerPersonId !== c.peerPersonId) touchPeerDirects(prev.peerPersonId, touchedConvs);
            }
          }
          break;
        }
        case 'conversation.removed': {
          const prev = db.conversations.peek(ev.id);
          list = true;
          meta = true;
          scoped = null;
          scope.convNames = true;
          touchedConvs.add(ev.id);
          evictConv(ev.id);
          if (prev?.parentId) touchedConvs.add(prev.parentId);
          if (prev?.shape === 'direct') touchPeerDirects(prev.peerPersonId, touchedConvs);
          break;
        }
        case 'account': {
          const prev = db.accounts.peek(ev.account.id);
          if (!prev || !sameJson(prev, ev.account)) {
            accountsDirty = true;
            list = true;
            scoped = null;
            scope.accounts = true;
            if (prev) shown = true;
            else meta = true;
          }
          break;
        }
        case 'account.removed':
          accountsDirty = true;
          list = true;
          meta = true;
          scoped = null;
          scope.accounts = true;
          if (db.requests.some((r) => r.accountId === ev.id)) scope.requests = true;
          break;
        case 'accountsManager':
          if (!sameJson(db.accountsManager ?? null, ev.manager ?? null)) {
            list = true;
            scoped = null;
            scope.accounts = true;
          }
          break;
        case 'person':
        case 'person.removed':
          list = true;
          shown = true;
          scoped = null;
          scope.identities = true;
          break;
        case 'identity': {
          const r = classifyIdentities([ev.identity]);
          if (r.shown) {
            list = true;
            shown = true;
            scoped = null;
            scope.identities = true;
          } else if (r.unasked) {
            unaskedId = true;
          }
          break;
        }
        case 'message': {
          list = true;
          if (ev.identities.length) {
            const r = classifyIdentities(ev.identities);
            if (r.shown) {
              shown = true;
              scope.identities = true;
            } else if (r.unasked) {
              unaskedId = true;
            }
          }
          break;
        }
        case 'message.deleted':
          list = true;
          scoped?.add(ev.conversationId);
          touchedConvs.add(ev.conversationId);
          break;
        case 'space': {
          const prev = db.spaces.peek(ev.space.id);
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          const prevParents = (db.parents.get(ev.space.id) ?? []).map((e) => e.parentId);
          const prevChildSpaces = (db.children.get(ev.space.id) ?? []).filter((e) => e.childKind === 'space').map((e) => e.childId);
          const muteChanged = !prev || JSON.stringify(prev.nativeMute ?? null) !== JSON.stringify(ev.space.nativeMute ?? null);
          spaceCheck = { id: ev.space.id, prevParents, prevChildSpaces, muteChanged };
          if (muteChanged) touchSpace(ev.space.id);
          break;
        }
        case 'space.removed':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          scope.globalRules = true;
          break;
        case 'folders':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          break;
        case 'placePrefs': {
          list = true;
          scoped = null;
          if (onlyOpens(db, ev.prefs)) {
            opened = true;
          } else {
            meta = true;
            const nextKeys = new Set<string>();
            for (const p of ev.prefs) {
              const k = prefKey(p.kind, p.id);
              nextKeys.add(k);
              const prev = db.placePrefs.get(k);
              if (!prev || JSON.stringify(prev) !== JSON.stringify(p)) {
                if (p.kind === 'conversation') touchedConvs.add(p.id);
                else scope.spaces = true;
              }
            }
            for (const [k, prev] of db.placePrefs) {
              if (!nextKeys.has(k)) {
                if (prev.kind === 'conversation') touchedConvs.add(prev.id);
                else scope.spaces = true;
              }
            }
          }
          break;
        }
        case 'categories':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          break;
        case 'rules': {
          noteRulesFromHub();
          const diff = diffRules(db.rules, ev.rules);
          if (diff.any) {
            list = true;
            meta = true;
            scoped = null;
            scope.rules = true;
            for (const cid of diff.convs) {
              touchedConvs.add(cid);
              for (const tid of db.threads.get(cid) ?? []) touchedConvs.add(tid);
            }
            for (const sid of diff.spaces) touchSpace(sid);
            if (diff.broad) scope.globalRules = true;
          }
          break;
        }
        case 'requests': {
          list = true;
          scoped = null;
          scope.requests = true;
          const prevReqs = requestConvIds(db.requests);
          const nextReqs = requestConvIds(ev.requests);
          for (const id of prevReqs) if (!nextReqs.has(id)) touchedConvs.add(id);
          for (const id of nextReqs) if (!prevReqs.has(id)) touchedConvs.add(id);
          break;
        }
        case 'attention':
          attention = true;
          if (!ev.replace) {
            for (const a of ev.items) scoped?.add(a.id);
            for (const id of ev.removed) scoped?.add(id);
          } else {
            scoped = null;
          }
          break;
        default:
          list = true;
          meta = true;
          scoped = null;
          scope.allConvs = true;
          scope.identities = true;
          scope.accounts = true;
          scope.spaces = true;
          scope.rules = true;
          scope.globalRules = true;
          scope.requests = true;
          scope.convNames = true;
          scope.reactionUsage = true;
          break;
      }
    }
    if (ev.t === 'presence') {
      if (applyPresence(db.presence, ev)) presenceChanged = true;
    } else {
      threadsDirty = applyEventTo(db, ev) || threadsDirty;
    }
    if (spaceCheck) {
      const nextParents = (db.parents.get(spaceCheck.id) ?? []).map((e) => e.parentId);
      const parentsChanged =
        spaceCheck.prevParents.length !== nextParents.length ||
        nextParents.some((id, i) => spaceCheck!.prevParents[i] !== id);
      if (parentsChanged || spaceCheck.muteChanged) touchSpace(spaceCheck.id);
      const nextChildSpaces = (db.children.get(spaceCheck.id) ?? []).filter((e) => e.childKind === 'space').map((e) => e.childId);
      for (const cid of spaceCheck.prevChildSpaces) if (!nextChildSpaces.includes(cid)) touchSpace(cid);
      for (const cid of nextChildSpaces) if (!spaceCheck.prevChildSpaces.includes(cid)) touchSpace(cid);
    }
    switch (ev.t) {
      case 'person':
      case 'person.removed': {
        if (ev.t === 'person.removed') {
          pages.forget('p:' + ev.id);
          persistSoon();
        }
        // People merged or split: a person timeline may now span other conversations.
        const key = 'p:' + (ev.t === 'person' ? ev.person.id : ev.id);
        if (timelines.has(key) && !regrouped.has(key)) regrouped.set(key, false);
        break;
      }
      case 'conversation': {
        // A newer message this timeline has not seen: once the frame is applied, it may still be missing.
        const last = ev.conversation.lastMessage;
        const t = timelines.get('c:' + ev.conversation.id);
        if (t && !t.detached && last) behind.set(t.key, last.id);
        // And the stream of its channel (a thread new since too: it is in `db` now).
        const ch = streamChannelOf(db, ev.conversation.id);
        const kt = ch && timelines.get('k:' + ch);
        // Only a message newer than the stream holds: a thread's older last message is simply further back.
        if (kt && !kt.detached && last && last.ts >= (kt.messages[kt.messages.length - 1]?.ts ?? 0)) behind.set(kt.key, last.id);
        break;
      }
      case 'readProgress':
        readProgress.value = ev;
        break;
      case 'presence':
        break;
      case 'message': {
        const m = ev.message;
        for (const q of ev.noticeQuotes ?? []) if (quoted.live(q.id, q, at)) timelineChanged();
        noteDestination(m, at);
        const t = timelines.get('c:' + m.conversationId);
        const held = !!t && t.messages.some((x) => x.id === m.id);
        // Moved here from another conversation (MessageFact.moved, a Zulip topic renamed or messages moved to another
        // topic): whatever timeline still holds it from before lets it go, even where a page loaded since holds it here.
        const ch = streamChannelOf(db, m.conversationId);
        for (const k of leaveOtherTimelines(timelines.values(), m, ch, at.seq)) liveMessage(timelines.get(k)!, m, at, true);
        // A detached window only takes updates to what it holds: a new message would leave a silent gap.
        if (t && (!t.detached || held)) liveMessage(t, m, at);
        // Its channel's stream, every thread's messages together (docs/threads.md "The channel stream").
        const kt = ch && timelines.get('k:' + ch);
        if (kt && (!kt.detached || kt.messages.some((x) => x.id === m.id))) liveMessage(kt, m, at);
        const conv = db.conversations.peek(m.conversationId);
        if (conv?.shape === 'direct' && conv.peerPersonId) {
          const pt = timelines.get('p:' + conv.peerPersonId);
          if (pt) liveMessage(pt, m, at);
        }
        if (quoted.tracks(m.id) && quoted.live(m.id, m, at)) timelineChanged();
        break;
      }
      case 'notify':
        onNotify(ev);
        break;
      // Read on some device since the hub notified about it: its notification here goes, unless it shows something
      // newer than the read (docs/notifications.md, "Read elsewhere, gone here").
      case 'cleared':
        void closeCleared(ev.reads, readHere);
        break;
      case 'mail.threads':
        mergeMailTriage(ev.threads);
        // Mail as chats: a thread's own chat, and the people on it, whose chats show it (mail/chats.ts).
        mailMoved(ev.threads.flatMap((x) => [`c:${x.id}`, ...x.personIds.map((p) => `p:${p}`)]));
        break;
      case 'mail.chats':
        // Who has an email route moves people's directs and the inbox's rows (model.ts), as a conversation does.
        list = true;
        scoped = null;
        for (const c of ev.chats) {
          touchedConvs.add(c.id);
          touchPeerDirects(c.personId, touchedConvs);
        }
        for (const id of ev.removed) touchedConvs.add(id);
        mailMoved(ev.chats.flatMap((c) => [`c:${c.id}`, `p:${c.personId}`]));
        break;
      case 'typing':
        typing.value = applyTyping(typing.value, ev, Date.now(), isSelfIdentity);
        break;
      // Calls ringing you and voice channels (ringing.ts).
      case 'calls':
        applyCalls(ev.calls, ev.active);
        break;
      case 'voice':
        applyVoice(ev.channels);
        break;
      case 'sends':
        setHubSends(ev.rows, ev.now);
        break;
      case 'resync':
        void requestBootstrap();
        void loadPlans();
        break;
      case 'stopping':
        hubStopping(ev.usualMs);
        break;
      // A new web build without a restart (docs/deploy.md "The web app alone"): pwa.ts checks for it now.
      case 'webBuild':
        window.dispatchEvent(new Event('dither:webbuild'));
        break;
      // The calendar's plans and whether it answers (plans.ts): signals of their own, nothing in `db`.
      case 'plans':
      case 'calendar':
        // A calendar account that came (back): its plans too.
        if (applyPlanEvent(ev)) void loadPlans();
        break;
    }
    if (eventHooks.size) for (const h of eventHooks) h(ev);
  }
  if (accountsDirty) rebuildSelfAccounts();
  if (presenceChanged) presenceRev.value++;
  if (threadsDirty) indexThreads(db);
  // A purge in an earlier frame discarded the page. A mounted view with
  // the same key will not issue another open when the room comes back.
  if (joined) for (const key of visibleTimelines()) {
    const id = key.slice(2);
    if (!timelines.has(key) && touchedConvs.has(id) && db.conversations.peekHas(id)) void loadTimeline(key);
  }
  if (gained && from) refreshHiddenTargets(gained, from, replay?.confirmed);
  for (const [key, last] of behind) {
    const t = timelines.get(key);
    if (t && !t.loading && !pageCovers(t, at.seq) && !regrouped.has(key) && !t.messages.some((m) => m.id === last)) void catchUp(key);
  }
  for (const [key, firstPage] of regrouped) if (firstPage || !timelines.get(key)?.loading) void catchUp(key, firstPage);
  if (meta) changed('meta', undefined, scope);
  else {
    if (opened) changed('open', undefined, {});
    if (shown) changed('shown', undefined, scope);
    else if (list) changed('list', scoped ?? undefined, scope);
    else if (attention) changed('list', scoped ?? undefined, { ...scope, attentionOnly: true });
    else if (unaskedId) changed('unasked', undefined, {});
    else if (devices) changed('devices', undefined, {});
  }
  if (mail) mailChanged();
}

export function isSelfIdentity(id: string | null | undefined): boolean {
  if (!id) return false;
  if (selfAccountByIdentity.has(id)) return true;
  const i = db.identities.lookup(id);
  return !!i?.personId && i.personId === db.selfPersonId;
}

export async function loadInbox() {
  await Promise.all([loadChatInbox(), loadMailTriage()]);
}

/** Retire purged history before installing the current pages, then reconcile the inbox and metadata. */
export function applySync(r: Extract<P.SyncResponse, { sync: unknown }>, resume?: ReturnType<typeof timelineResume>) {
  batch(() => {
    const at = framePosition(r.sync);
    const affected = retireRooms(r.events, at);
    const confirmed = resume?.apply(r, affected);
    const was = { self: db.selfPersonId, provider: db.categoryProvider, manager: JSON.stringify(db.accountsManager ?? null), usage: JSON.stringify(db.reactionUsage) };
    // A context or page opened during reconnect can still predate a join.
    const from = db.sync;
    applySyncTo(db, { ...r, events: [], identities: [] });
    // Only what the sync's own fields changed (its identities via absorbIdentities, its events below): most change
    // nothing, and a 'meta' for every sync walked every server and worked out every level again (docs/perf.md).
    if (db.selfPersonId !== was.self || db.categoryProvider !== was.provider)
      changed('meta', undefined, { identities: db.selfPersonId !== was.self });
    if (JSON.stringify(db.reactionUsage) !== was.usage) reactionUsageChanged();
    if (JSON.stringify(db.accountsManager ?? null) !== was.manager) changed('list', new Set(), { accounts: true });
    absorbIdentities(r.identities);
    if (resume) for (const batch of resume.batches) absorbIdentities(batch.identities);
    applyEventsBatch(r.events, at, undefined, from ? { from, confirmed } : undefined);
    resumeInbox(r);
  });
}
