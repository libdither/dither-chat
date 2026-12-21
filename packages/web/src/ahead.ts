/**
 * Fetching ahead (prefetch.ts) with the app's own state. prefetch.ts is a chunk of its own, loaded once the first screen
 * is up; it imports none of the app, so the startup set's chunks stay as they were.
 */
import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import type { Deps } from './prefetch.ts';
import type { ProfilePrefetchDeps } from './profileprefetch.ts';
import { inboxSnap, shownInbox } from './inbox.ts';
import { chatPersonOf, directsOf, inboxRows } from './model.ts';
import { channelKey } from './channelrows.ts';
import { fromSnapshot, pages } from './snapshot.ts';
import { channelView } from './stream.ts';
import { updateReady } from './pwa.ts';
import { connected, db, dropGlanceTimeline, glanceBatch, loaded, loadTimeline, openHooks, timelines } from './state.ts';

/** The timeline a person's page opens: their one DM, or their chat of several routes (ui/Timeline.tsx PersonPane). */
const personKey = (id: string) => {
  const ds = directsOf(id);
  return ds.length === 1 ? `c:${ds[0].id}` : ds.length ? `p:${id}` : null;
};
/** The timeline a conversation's page opens: a DM of someone reached by several routes is their chat (ConversationPane). */
const convKey = (id: string) => {
  const c = db.conversations.get(id);
  if (!c) return null;
  const p = chatPersonOf(c);
  // A channel that opens on its stream (stream.ts), its stream; one on its thread cards has no timeline to fetch.
  return p ? `p:${p.id}` : channelView(c) === 'stream' ? `k:${c.id}` : `c:${c.id}`;
};

/**
 * The timeline a channel's inbox row leads to (docs/inbox.md "One row per channel"): the channel's, or for a forum,
 * which opens on its cards and takes no messages of its own, the row's latest listed thread's, the likeliest next.
 */
const channelRowKey = (channelId: string) => {
  const c = db.conversations.get(channelId);
  if (!c) return null;
  if (c.variant !== 'forum' && c.variant !== 'media') return `c:${c.id}`;
  const row = inboxRows().find((r) => r.key === channelKey(channelId));
  const t = row?.kind === 'conv' ? row.channel?.latest : undefined;
  return t && t !== c ? `c:${t.id}` : null;
};

const deps: Deps = {
  loaded: () => loaded.value,
  connected: () => connected.value,
  fresh: () => !fromSnapshot && performance.getEntriesByName('dither:fresh').length > 0,
  busy: () => updateReady.value || [...timelines.values()].some((t) => t.loading && !t.glance),
  // A chat of several routes is one row (docs/inbox.md), and opens the person's chat.
  rows: () => {
    const out: string[] = [];
    for (const r of shownInbox('all')) {
      if (r.kind !== 'conv') continue;
      if (r.chat) out.push(`p:${r.chat.person.id}`);
      else if (r.channel) {
        const c = r.conv;
        if (c.variant !== 'forum' && c.variant !== 'media') out.push(`c:${c.id}`);
        else {
          const t = r.channel.latest;
          out.push(t && t !== c ? `c:${t.id}` : `c:${r.channel.latest.id}`);
        }
      } else out.push(convKey(r.conv.id) ?? `c:${r.conv.id}`);
      if (out.length >= 24) break;
    }
    return out;
  },
  // A row's `data-row` (a conversation, `person:<id>` for a chat, `channel:<id>` for a channel's threads) or a person row's `data-person`.
  rowKey: (row) => (row.startsWith('person:') ? personKey(row.slice('person:'.length)) : row.startsWith('channel:') ? channelRowKey(row.slice('channel:'.length)) : convKey(row)),
  personKey,
  inMemory: (key) => timelines.has(key),
  drop: dropGlanceTimeline,
  keep: (key) => pages.touch(key),
  glance: (key) => loadTimeline(key, false, { glance: true }),
  glanceBatch,
  messages: (key) => timelines.get(key)?.messages ?? [],
  avatar: (id) => {
    const i = db.identities.get(id);
    return (i?.personId ? db.persons.get(i.personId)?.avatar : null) ?? i?.avatar;
  },
  onRows: (fn) => void effect(() => void (inboxSnap.value, fn())),
  onOpen: (fn) => void openHooks.add(fn),
};

const profileDeps: ProfilePrefetchDeps = {
  loaded: () => loaded.value,
  connected: () => connected.value,
  fresh: () => !fromSnapshot && performance.getEntriesByName('dither:fresh').length > 0,
  busy: () => updateReady.value || [...timelines.values()].some((t) => t.loading && !t.glance),
  selfPersonId: () => db.selfPersonId,
  inboxProfiles: () => {
    const out: P.ProfileBundleKey[] = [];
    for (const r of shownInbox('all')) {
      if (r.kind !== 'conv') continue;
      if (r.chat) out.push(`p:${r.chat.person.id}`);
      else if (r.conv.shape === 'direct' && r.conv.peerPersonId) out.push(`p:${r.conv.peerPersonId}`);
      else out.push(`c:${r.conv.id}`);
      if (out.length >= 24) break;
    }
    return out;
  },
  allProfiles: () => {
    const out: P.ProfileBundleKey[] = [];
    // Sort persons by most recent direct conversation activity so close contacts fill first.
    const recency = new Map<string, number>();
    for (const c of db.conversations.values()) {
      if (c.shape === 'direct' && c.peerPersonId && c.lastMessageAt) {
        const prev = recency.get(c.peerPersonId) ?? 0;
        if (c.lastMessageAt > prev) recency.set(c.peerPersonId, c.lastMessageAt);
      }
    }
    const persons = [...db.persons.values()]
      .filter((p) => !p.isSelf)
      .sort((a, b) => (recency.get(b.id) ?? 0) - (recency.get(a.id) ?? 0) || b.identityIds.length - a.identityIds.length);
    for (const p of persons) out.push(`p:${p.id}`);
    for (const s of db.spaces.values()) if (s.kind === 'community') out.push(`s:${s.id}`);
    return out;
  },
  identityProfileKey: (identityId) => {
    const pid = db.identities.get(identityId)?.personId;
    return pid ? `p:${pid}` : `i:${identityId}`;
  },
  openedProfileKey: (timelineKey) => {
    if (timelineKey.startsWith('p:')) return { key: timelineKey as P.ProfileBundleKey, coreOnly: false };
    if (timelineKey.startsWith('c:')) {
      const c = db.conversations.get(timelineKey.slice(2));
      if (!c) return null;
      if (c.shape === 'direct' && c.peerPersonId) return { key: `p:${c.peerPersonId}`, coreOnly: false };
      return { key: `c:${c.id}`, coreOnly: true };
    }
    return null;
  },
  onOpen: (fn) => void openHooks.add(fn),
};

export function startAhead() {
  void import('./prefetch.ts').then((m) => m.startPrefetch(deps));
  void import('./profileprefetch.ts').then((m) => m.startProfilePrefetch(profileDeps));
}
