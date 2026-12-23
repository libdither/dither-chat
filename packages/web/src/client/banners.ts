import { db } from '../store.ts';
import { dismissToastsWhere, type Toast } from '../toasts.ts';

// A person's chat may be opened by a thread ID and filtered to one route. A channel might show only
// its own messages or a stream of threads. Use the routes each mounted timeline actually displays.
const showing = new Set<{ ids: readonly string[]; key?: string }>();

/** Ask for the pages on screen first when a reconnect needs several batches. */
export function visibleTimelines() {
  const keys = new Set<string>();
  for (const { key } of showing) if (key) keys.add(key);
  return keys;
}

/** Before the timeline mounts, the caller can only check the address. */
export function inTimeline({ conversationId, mailThreadId }: NonNullable<Toast['message']>): boolean | undefined {
  if (!showing.size) return;
  for (const { ids } of showing) {
    for (const id of ids) {
      if (id === conversationId || (mailThreadId && db.mail.chats.get(id)?.threadIds.includes(mailThreadId))) return true;
    }
  }
  return false;
}

export function showTimeline(ids: readonly string[], key?: string) {
  const view = { ids, key };
  showing.add(view);
  dismissToastsWhere((t) => !!t.message && inTimeline(t.message) === true);
  return () => { showing.delete(view); };
}
