import type { ConversationView } from '@dither-chat/protocol';
import { ObservableTable } from '../client/observable-table.ts';
import { convTitle, peerIdentity } from './conversation.ts';

// The PATCH confirms a save. The independent live update supplies the name to keep in the device snapshot.
export const nicknamePreviews = new ObservableTable<string, { name: string; nickname: string | null }>();
export const nicknameSaves = new ObservableTable<string, { request: Promise<unknown>; saved: boolean }>();

// Only the header and inbox follow edits. Search, sorting and snapshots still see the synced name.
export function chatTitle(c: ConversationView) {
  if (c.shape === 'direct') {
    const preview = nicknamePreviews.get(c.peerPersonId ?? peerIdentity(c) ?? '');
    if (preview) return preview.name;
  }
  return convTitle(c);
}
