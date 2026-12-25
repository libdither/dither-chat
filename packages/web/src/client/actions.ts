import { http } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { restoreRule, streamChannelOf, withRule } from '../syncmodel.ts';
import { convRevsSize, reactionScopeRevsSize } from '../versions.ts';
import { callEndpoint, api } from '../api.ts';
import { personChatOnRoute } from '../routes.ts';
import { heldRequest } from '../requestsSummary.ts';
import { logoutHooks } from '../login.ts';
import { defaultClient, db, eventHooks, timelines, patchPlacePrefsLocal, rulesGeneration, setFoldersLocal, setRulesLocal, route, editing, savingEdits, deletingIds, editDrafts, readProgress, translation } from '../store.ts';
import { convById, isMailPlace, isMailThread } from '../mail/chats.ts';
import { closeNotifications } from '../shade.ts';
import { sized } from '../perf.ts';
import { askConfirm, deleteMessageOptions, plainMessageBody } from '../confirm.ts';
import { toast } from '../toasts.ts';
import { go } from './navigation.ts';
import { selfAccountByIdentity, applyEvents } from './sync.ts';
import { requestBootstrap } from './connection.ts';

export async function openDirect(accountId: string, peer: string): Promise<P.OpenedDirect> {
  const r = await api<P.OpenedDirect>('/api/directs', { body: { accountId, peer } });
  if (r.conversation) applyEvents([{ t: 'conversation', conversation: r.conversation }]);
  return r;
}

/** Whoever this identity is, as far as the hub knows. */
export function openProfile(identityId: string | null | undefined) {
  if (!identityId) return;
  const personId = db.identities.get(identityId)?.personId;
  go(personId ? { view: 'profile', person: personId } : { view: 'profile', identity: identityId });
}

export function ownAccount(m: P.MessageView) {
  return m.authorId ? selfAccountByIdentity.get(m.authorId) : undefined;
}
export const canEdit = (m: P.MessageView) => !m.deleted && m.kind !== 'system' && !!ownAccount(m)?.capabilities.includes('edit');
export const canDelete = (m: P.MessageView) => !m.deleted && !!ownAccount(m)?.capabilities.includes('redact');
function markDeleting(id: string, busy: boolean) {
  const next = new Set(deletingIds.peek());
  if (busy) next.add(id);
  else next.delete(id);
  deletingIds.value = next;
}

function hasDraftFor(conversationId: string): boolean {
  try {
    if (localStorage.getItem(`dither-chat:draft:${conversationId}`)?.trim()) return true;
    const ch = streamChannelOf(db, conversationId);
    if (ch && localStorage.getItem(`dither-chat:draft:stream:${ch}`)?.trim()) return true;
  } catch {}
  return false;
}

// PersonPane already selects the original DM while editing, even when a different route was selected for sends.
function canEditHere(id: string) {
  const r = route.peek();
  if ('conv' in r && r.conv === id && r.view !== 'profile') return true;
  const person = personChatOnRoute(r);
  const c = db.conversations.get(id);
  return person && c?.shape === 'direct' && c.peerPersonId === person && !c.frozen && !heldRequest(db.requests, id) &&
    c.vantages.some((v) => db.accounts.has(v.accountId));
}

export function startEditing(m: P.MessageView) {
  if (m.deleted || savingEdits.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  if (!canEditHere(m.conversationId)) go({ view: 'inbox', conv: m.conversationId });
  editing.value = m;
}

function finishEdit(id: string) {
  const next = new Map(savingEdits.peek());
  next.delete(id);
  savingEdits.value = next;
}

// The hub's HTTP response acknowledges the command. Only sync supplies the actual (possibly normalized) words.
eventHooks.add((ev) => {
  if (ev.t !== 'message' && ev.t !== 'message.deleted') return;
  const id = ev.t === 'message' ? ev.message.id : ev.id;
  const original = savingEdits.peek().get(id)?.original;
  if (ev.t === 'message.deleted' || ev.message.deleted) {
    editDrafts.delete(id);
    if (original) finishEdit(id);
  } else if (original && (ev.message.body !== original.body || ev.message.editedTs !== original.editedTs)) {
    finishEdit(id);
  }
});
logoutHooks.add(() => {
  savingEdits.value = new Map();
  editDrafts.clear();
});

export async function editMessage(m: P.MessageView, body: string) {
  if (m.deleted || savingEdits.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  const pending = { original: m, body };
  savingEdits.value = new Map(savingEdits.peek()).set(m.id, pending);
  editDrafts.delete(m.id);
  const current = () => {
    if (savingEdits.peek().get(m.id) !== pending) return false;
    // After reconnect a page, rather than an event, may already have replaced this copy.
    for (const t of timelines.values()) {
      const row = t.messages.find((x) => x.id === m.id);
      if (row && (row.deleted || row.body !== m.body || row.editedTs !== m.editedTs)) {
        finishEdit(m.id);
        return false;
      }
    }
    return true;
  };
  try {
    await api(`/api/messages/${m.id}/edit`, { body: { body } });
    // A lost echo must not leave the message locked or present our copy as confirmed.
    if (current()) setTimeout(() => {
      if (!current()) return;
      finishEdit(m.id);
      editDrafts.set(m.id, body);
      toast({ kind: 'info', title: 'Edit not confirmed', body: 'Check the message before trying again. Your edit is kept.' });
    }, 30_000);
  } catch (e: any) {
    if (!current()) return;
    finishEdit(m.id);
    editDrafts.set(m.id, body);
    const reopen = !editing.value && !hasDraftFor(m.conversationId) && canEditHere(m.conversationId) && !deletingIds.peek().has(m.id);
    toast({
      kind: 'error',
      title: 'Could not edit',
      body: `${e.message}. What you wrote is kept: edit the message again to retry.`,
      ...(!reopen ? { action: () => editDrafts.has(m.id) && startEditing(m), actionLabel: 'Edit again' } : {}),
    });
    if (reopen) editing.value = m;
  }
}
export async function deleteMessage(m: P.MessageView, force = false, plain?: (body: string, network: P.Network) => string) {
  if (deletingIds.peek().has(m.id)) return;
  if (!force && !(await askConfirm(deleteMessageOptions(m, plain ?? plainMessageBody.of)))) return;
  if (deletingIds.peek().has(m.id)) return;
  markDeleting(m.id, true);
  try {
    await api(`/api/messages/${m.id}/delete`, { body: {} });
  } catch (e: any) {
    toast({ kind: 'error', title: 'Could not delete', body: e.message });
  } finally {
    markDeleting(m.id, false);
  }
}

/**
 * Clears here at once; the hub tells the networks at a pace they accept (readqueue.ts). `ask`: a confirm first, for a
 * server, a folder or everything; a channel and its threads go without one.
 */
export async function markAllRead(convs: P.ConversationView[], where: string, ask = true) {
  const ids = convs.filter((c) => c.vantages.some((v) => v.unread || v.mentions)).map((c) => c.id);
  if (!ids.length) return toast({ kind: 'info', title: 'Nothing unread', body: where });
  if (
    ask &&
    !(await askConfirm({
      title: `Mark ${ids.length} conversation${ids.length === 1 ? '' : 's'} read?`,
      body: `Mark ${ids.length} conversation${ids.length === 1 ? '' : 's'} read in ${where}? This also goes to the networks, and read state cannot be taken back.`,
      confirmLabel: 'Mark read',
    }))
  )
    return;
  // Their notifications on this device have done their job, as markRead's.
  void closeNotifications(ids);
  api<{ marked: number; pending: number }>('/api/read-all', { body: { conversations: ids } })
    .then((r) => (readProgress.value = { pending: r.pending, failed: 0 }))
    .catch((e) => toast({ kind: 'error', title: 'Could not mark read', body: e.message }));
}

const readTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** When markRead last closed each chat's notification: at the bottom of a chat, every scroll calls it. */
const closedAt = new Map<string, number>();
export function markRead(conversationId: string) {
  // Read here means the notification on this device has done its job, also when the page already held the chat as
  // read: read on another device first, its notification here stays until something closes it.
  const now = Date.now();
  if (now - (closedAt.get(conversationId) ?? 0) > 1000) {
    closedAt.set(conversationId, now);
    if (closedAt.size > 500) {
      const oldest = closedAt.keys().next().value;
      if (oldest !== undefined) closedAt.delete(oldest);
    }
    const closeIds = isMailPlace(conversationId)
      ? (isMailThread(conversationId) ? [conversationId] : (db.mail.chats.get(conversationId)?.threadIds ?? []))
      : [conversationId];
    void closeNotifications(closeIds);
  }
  const c = convById(conversationId);
  if (!c || !c.vantages.some((v) => v.unread || v.mentions)) return;
  clearTimeout(readTimers.get(conversationId));
  const t = setTimeout(() => {
    if (readTimers.get(conversationId) === t) readTimers.delete(conversationId);
    // Mail as chats: an email route reads its threads, a thread itself (mail/chats.ts).
    if (isMailPlace(conversationId)) {
      const threadIds = isMailThread(conversationId) ? [conversationId] : (db.mail.chats.get(conversationId)?.threadIds ?? []);
      if (threadIds.length) api('/api/mail/flag', { body: { threadIds, seen: true, clientId: `read-${conversationId}-${Date.now()}` } }).catch(() => {});
      return;
    }
    api(`/api/conversations/${conversationId}/read`, { body: {} }).catch(() => {});
  }, 600);
  readTimers.set(conversationId, t);
}

/** Latest in-flight setRule call per (scope, target), so an older failure cannot roll back a newer change. */
const ruleSeq = new Map<string, number>();
/** Pre-optimistic baseline per (scope, target) for overlapping local edits within the same hub rules generation. */
const ruleBaseline = new Map<string, { gen: number; prev: P.RuleView[] }>();
/** A rule on a place, a person or a keyword: Always alert, List only or Mute; null takes it away (Automatic). Shown at once; rolls back with a toast on failure unless a newer call or live hub rules event superseded it. */
export async function setRule(scope: P.NotifyScope, target: string | null, level: P.RuleLevel | null): Promise<boolean> {
  const norm = target ?? null;
  const key = `${scope}:${norm ?? ''}`;
  const gen = rulesGeneration();
  const seq = (ruleSeq.get(key) ?? 0) + 1;
  ruleSeq.set(key, seq);
  const { next, prev } = withRule(db.rules, scope, norm, level);
  const existing = ruleBaseline.get(key);
  const rollbackPrev = existing && existing.gen === gen ? existing.prev : prev;
  if (!existing || existing.gen !== gen) ruleBaseline.set(key, { gen, prev });
  setRulesLocal(next);
  try {
    await callEndpoint(http.rule, { body: { scope, target, level } });
    return true;
  } catch (e: any) {
    if (ruleSeq.get(key) === seq && rulesGeneration() === gen) {
      setRulesLocal(restoreRule(db.rules, scope, norm, rollbackPrev));
    }
    toast({ kind: 'error', title: 'Could not update notification setting', body: e?.message ?? String(e) });
    return false;
  } finally {
    if (ruleSeq.get(key) === seq) {
      ruleSeq.delete(key);
      ruleBaseline.delete(key);
    }
  }
}
/** Shown at once; the hub's event confirms it, and a failure resyncs. */
export function saveFolders(folders: P.FolderView[]) {
  setFoldersLocal(folders);
  return api('/api/folders', { method: 'PUT', body: { folders } }).catch(placeFailed);
}
export function patchPlaces(items: P.PlacePrefPatch[]) {
  patchPlacePrefsLocal(items);
  return api('/api/place-prefs', { method: 'PATCH', body: { items } }).catch(placeFailed);
}
function placeFailed(e: Error) {
  toast({ kind: 'error', title: 'Could not save that', body: e.message });
  requestBootstrap().catch(() => {});
}

// ------------------------------------------------------------------ translation (docs/translate.md)

let translationAsked: Promise<void> | null = null;
/** Asks the hub once (again when `fresh`): what a post's text needs to know to translate itself. */
export function loadTranslation(fresh = false): Promise<void> {
  if (!translationAsked || fresh)
    translationAsked = api<{ settings: P.TranslateSettings; networks: P.Network[] }>('/api/translate/settings').then(
      (v) => void (translation.value = v),
      () => void (translationAsked = null),
    );
  return translationAsked;
}
/** Changes some settings on the hub (Settings → Translation); the page follows at once. */
export async function setTranslation(patch: Partial<P.TranslateSettings>): Promise<void> {
  translation.value = await api<{ settings: P.TranslateSettings; networks: P.Network[] }>('/api/translate/settings', { method: 'PUT', body: patch });
}

// The maps above that live as long as the page, for verify-memory.ts (docs/perf.md "Memory"): read under ?perf=1 only.
sized('readTimers', () => readTimers.size);
sized('readClosedAt', () => closedAt.size);
sized('editDrafts', () => editDrafts.size);
sized('convRevs', convRevsSize);
sized('reactionScopeRevs', reactionScopeRevsSize);
sized('tableSignals', defaultClient.tableSignalCount);
