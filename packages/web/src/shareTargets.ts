/** The same destinations and inbox order for Android's share sheet and the in-app picker. */
import { sendBlocker, type ConversationView } from '@dither-chat/protocol';
import { effect } from '@preact/signals';
import type { android } from './android.ts';
import type { AndroidCommand } from './android-bridge.generated.ts';
import { isQuietConv } from './feedKeys.ts';
import { shownInbox } from './inbox.ts';
import { login, logoutHooks } from './login.ts';
import { chatPersonOf, composerSender, convTitle, frozenPlaceOf, rowConvs, sendingAccounts } from './model.ts';
import { heldRequest } from './requestsSummary.ts';
import { db, identitiesRev, placesRev, pref } from './state.ts';
import { takesOwn } from './stream.ts';

export function destination(c: ConversationView, files: boolean) {
  if (isQuietConv(c) || c.variant === 'follow' || !takesOwn(c) || frozenPlaceOf(c) || heldRequest(db.requests, c.id)) return null;
  const from = composerSender(sendingAccounts(c), chatPersonOf(c) ? undefined : pref('sendAs')[c.id]);
  if (!from || sendBlocker(c, from) || !from.capabilities.includes(files ? 'sendMedia' : 'send')) return null;
  return from;
}

// rowConvs lists a person's routes or a channel's threads newest first. Take one per row so a
// single contact can't fill the first screen. The native share sheet only gets recent, visible chats.
function* inboxDestinations(files: boolean, recentOnly: boolean) {
  const since = Date.now() - 30 * 86_400_000;
  for (const row of shownInbox('all')) {
    if (row.kind !== 'conv') continue;
    for (const c of rowConvs(row)) {
      if (recentOnly && ((c.lastMessageAt ?? 0) < since || db.placePrefs.get(`conversation:${c.id}`)?.hidden)) continue;
      const from = destination(c, files);
      if (!from) continue;
      yield { c, from };
      break;
    }
  }
}

export function rankedDestinations(files: boolean) {
  const ranked = [...inboxDestinations(files, false)];
  const listed = new Set(ranked.map(({ c }) => c.id));
  const rest = [...db.conversations.values()].flatMap((c) => {
    const from = !listed.has(c.id) && destination(c, files);
    return from ? [{ c, from }] : [];
  });
  return ranked.concat(rest.sort((a, b) => (b.c.lastMessageAt ?? 0) - (a.c.lastMessageAt ?? 0)));
}

type Targets = Extract<AndroidCommand, { t: 'share.targets' }>['items'];

function recommendations(): Targets {
  const items: Targets = [];
  for (const { c, from } of inboxDestinations(false, true)) {
    const avatar = (c.peerPersonId && db.persons.peek(c.peerPersonId)?.avatar) || c.avatar;
    items.push({ conversationId: c.id, title: convTitle(c), avatar: avatar?.startsWith('/') ? avatar : undefined, files: from.capabilities.includes('sendMedia') });
    if (items.length === 8) break;
  }
  return items;
}

export function watchShareTargets(bridge: NonNullable<typeof android>) {
  let last: string | undefined;
  const publish = (items: Targets) => {
    const key = JSON.stringify(items);
    if (key === last) return;
    last = key;
    bridge.send({ t: 'share.targets', items });
  };
  const clear = () => publish([]);
  logoutHooks.add(clear);
  const stop = effect(() => {
    if (!bridge.info.value?.opens.includes('share.targets')) return;
    if (login.value) return clear();
    // Don't replace Android's shortcuts with a saved snapshot, or erase them during a reconnect.
    if (!bridge.fresh.value) return;
    void [placesRev.value, identitiesRev.value];
    publish(recommendations());
  });
  return () => { stop(); logoutHooks.delete(clear); };
}
