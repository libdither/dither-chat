import { http } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { restoreRule, streamChannelOf, withRule } from '../syncmodel.ts';
import { convRevsSize, reactionScopeRevsSize } from '../versions.ts';
import { callEndpoint, api } from '../api.ts';
import { defaultClient, db, patchPlacePrefsLocal, rulesGeneration, setFoldersLocal, setRulesLocal, route, editing, savingIds, deletingIds, editDrafts, readProgress, translation } from '../store.ts';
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
const savingCount = new Map<string, number>();
const deletingCount = new Map<string, number>();
function bumpInFlight(sig: typeof savingIds, counts: Map<string, number>, id: string, delta: 1 | -1) {
  const next = (counts.get(id) ?? 0) + delta;
  if (next > 0) {
    counts.set(id, next);
    if (!sig.peek().has(id)) sig.value = new Set([...sig.peek(), id]);
  } else {
    counts.delete(id);
    if (sig.peek().has(id)) {
      const s = new Set(sig.peek());
      s.delete(id);
      sig.value = s;
    }
  }
}

function hasDraftFor(conversationId: string): boolean {
  try {
    if (localStorage.getItem(`dither-chat:draft:${conversationId}`)?.trim()) return true;
    const ch = streamChannelOf(db, conversationId);
    if (ch && localStorage.getItem(`dither-chat:draft:stream:${ch}`)?.trim()) return true;
  } catch {}
  return false;
}

function viewingConv(conversationId: string): boolean {
  const r = route.value;
  if ('conv' in r && r.conv) {
    if (r.conv === conversationId) return true;
    if (db.conversations.get(conversationId)?.parentId === r.conv) return true;
    const open = db.conversations.get(r.conv);
    const target = db.conversations.get(conversationId);
    if (open?.shape === 'direct' && target?.shape === 'direct' && open.peerPersonId && open.peerPersonId === target.peerPersonId) return true;
  }
  if ('person' in r && r.person) {
    const target = db.conversations.get(conversationId);
    if (target?.shape === 'direct' && target.peerPersonId === r.person) return true;
  }
  return false;
}

export function startEditing(m: P.MessageView) {
  if (savingIds.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  const r = route.value;
  if (!('conv' in r) || r.conv !== m.conversationId) go({ view: 'inbox', conv: m.conversationId });
  editing.value = m;
}
export async function editMessage(m: P.MessageView, body: string) {
  if (savingIds.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  bumpInFlight(savingIds, savingCount, m.id, 1);
  try {
    await api(`/api/messages/${m.id}/edit`, { body: { body } });
    editDrafts.delete(m.id);
  } catch (e: any) {
    editDrafts.set(m.id, body);
    const reopen = !editing.value && !hasDraftFor(m.conversationId) && viewingConv(m.conversationId) && !deletingIds.peek().has(m.id);
    toast({
      kind: 'error',
      title: 'Could not edit',
      body: `${e.message}. What you wrote is kept: edit the message again to retry.`,
      ...(!reopen ? { action: () => startEditing(m), actionLabel: 'Edit again' } : {}),
    });
    // Back to the edit, with your text, unless you are editing something else, started a new draft, or left the chat.
    if (reopen) editing.value = m;
  } finally {
    bumpInFlight(savingIds, savingCount, m.id, -1);
  }
}
export async function deleteMessage(m: P.MessageView, force = false, plain?: (body: string, network: P.Network) => string) {
  if (deletingIds.peek().has(m.id)) return;
  if (!force && !(await askConfirm(deleteMessageOptions(m, plain ?? plainMessageBody.of)))) return;
  if (deletingIds.peek().has(m.id)) return;
  bumpInFlight(deletingIds, deletingCount, m.id, 1);
  try {
    await api(`/api/messages/${m.id}/delete`, { body: {} });
  } catch (e: any) {
    toast({ kind: 'error', title: 'Could not delete', body: e.message });
  } finally {
    bumpInFlight(deletingIds, deletingCount, m.id, -1);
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
