/** A saved inbox is just a preview. Once loaded, a complete window can usually follow the socket alone. */
import type * as P from '@dither-chat/protocol';
import { api } from '../api.ts';
import { expiresAt } from '../board.ts';
import { afterContent } from '../boot.ts';
import { absorbIdentities, db, inbox } from '../store.ts';
import { inboxWindow } from '../syncmodel.ts';
import { changed, onBootstrapReset } from '../versions.ts';

class Patch {
  messages = new Map<string, P.MessageView | null>();
  gone = new Set<string>();

  // A rejoined room reuses its ID. Discard its earlier messages but accept later arrivals.
  removeRoom(id: string) {
    this.gone.add(id);
    for (const [key, m] of this.messages) if (m?.conversationId === id) this.messages.set(key, null);
  }
}

let phase: 'snapshot' | 'partial' | 'complete' = 'partial';
let queued = false;
let fetching: Patch | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

onBootstrapReset(() => {
  phase = 'partial';
  fetching = undefined;
  // A same-epoch bootstrap keeps the old page while fetching a new one. It must keep expiring too.
  if (!inbox.peek().length) clearTimeout(expiry);
});

/** Expire a saved preview locally, even before the first connection. */
export function restoreInbox(items: P.MessageView[]) {
  phase = 'snapshot';
  apply(items, new Patch());
}

function apply(list: P.MessageView[], changes: Patch, now = Date.now()) {
  const ms: P.MessageView[] = [];
  const removed: string[] = [];
  for (const [id, m] of changes.messages) {
    if (m) ms.push(m);
    else removed.push(id);
  }
  if (changes.gone.size) {
    for (const m of list) if (changes.gone.has(m.conversationId) && !changes.messages.has(m.id)) removed.push(m.id);
  }
  const { items, refill } = inboxWindow(list, ms, now, removed);
  if (items.length !== inbox.value.length || items.some((m, i) => m !== inbox.value[i])) {
    inbox.value = items;
    changed('inbox');
  }
  clearTimeout(expiry);
  // Even on a quiet socket, an important older item can age out and let a newer one into the list.
  if (items.length) {
    const next = Math.min(...items.map(expiresAt));
    expiry = setTimeout(() => apply(inbox.value, new Patch()), Math.min(next - now, 2_147_483_647));
  }
  if (refill && phase === 'complete') phase = 'partial';
  if (phase === 'partial' && !fetching && !queued) {
    queued = true;
    // Let the resume finish and the initial screen paint before repairing a saved preview.
    afterContent(() => queueMicrotask(() => {
      queued = false;
      if (phase === 'partial') void loadChatInbox();
    }));
  }
}

export async function loadChatInbox() {
  if (fetching) return;
  const epoch = db.sync?.epoch;
  const asked = Date.now();
  const pending = new Patch();
  fetching = pending;
  const page = await api<P.InboxPage>('/api/inbox', { quiet: 20_000 }).catch(() => null);
  if (fetching !== pending) return;
  fetching = undefined;
  if (!page || epoch !== db.sync?.epoch) return;
  absorbIdentities(page.identities);
  phase = 'complete';
  // Replay changes received while the page was in flight, including explicit withdrawals.
  // If the device clock is ahead, entries already expired here when we asked cannot trigger a refill loop.
  apply(page.items.map((i) => i.message).filter((m) => expiresAt(m) > asked), pending);
}

function update(delta: Patch) {
  if (phase === 'snapshot') phase = 'partial';
  if (fetching) {
    for (const id of delta.gone) fetching.removeRoom(id);
    for (const [id, m] of delta.messages) fetching.messages.set(id, m);
  }
  apply(inbox.value, delta);
}

function fromEvents(events: P.ClientEvent[]) {
  const delta = new Patch();
  for (const e of events) {
    if (e.t === 'message') {
      const m = e.message;
      // The initial ingest frame can arrive before the decision already in a pending page.
      if (m.deleted) delta.messages.set(m.id, null);
      else if (m.triage) delta.messages.set(m.id, m);
    } else if (e.t === 'message.deleted') delta.messages.set(e.id, null);
    else if (e.t === 'conversation.removed') delta.removeRoom(e.id);
  }
  return delta;
}

export function liveInbox(events: P.ClientEvent[]) {
  const delta = fromEvents(events);
  if (delta.messages.size || delta.gone.size) update(delta);
}

export function resumeInbox(r: Extract<P.SyncResponse, { sync: unknown }>) {
  if (r.inboxReplace && r.inbox) {
    fetching = undefined;
    phase = 'complete';
    const now = Date.now();
    apply(r.inbox.filter((m) => expiresAt(m) > now), new Patch(), now);
    return;
  }
  // Apply room removals and the new ranked items together before deciding if a refill is necessary.
  const delta = fromEvents(r.events);
  for (const m of r.inbox ?? []) delta.messages.set(m.id, m);
  for (const id of r.inboxRemoved ?? []) delta.messages.set(id, null);
  update(delta);
}
