import type * as P from '@dither-chat/protocol';
import { NETWORK_META, previewsRemovable } from '@dither-chat/protocol';
import { askConfirm } from '../confirm.ts';
import { moderatorRemoveEmbeds, modOf } from '../moderate.ts';
import { touchOnly } from '../phone.ts';
import { canRemovePreviews, removePreviews } from '../sending.ts';
import { accountsRev, db, identitiesRev, isSelfIdentity, ownAccount, reactionScopeRev, readMinute } from '../state.ts';
import { Icon } from './icons.tsx';
import { tipProps } from './Tooltip.tsx';

/** The message menu and the button on each preview offer the same operation on the whole message. */
export function previewEntry(m: P.MessageView) {
  if (m.deleted || m.kind === 'system' || !m.embeds.length) return false;
  if (!isSelfIdentity(m.authorId)) {
    if (!modOf(m)?.embeds) return false;
    return { label: 'Remove Embeds (Moderator)', icon: 'eyeOff', danger: true, track: 'mod embeds', run: () => moderatorRemoveEmbeds(m) };
  }
  if (!canRemovePreviews(ownAccount(m))) return false;
  if (m.network === 'discord') return { label: 'Remove Embeds', icon: 'eyeOff', track: 'remove embeds', run: () => removePreviews(m) };
  const c = db.conversations.get(m.conversationId);
  if (c && !previewsRemovable(m.network, m.ts, c)) return false;
  const plural = m.embeds.length > 1 ? 's' : '';
  return {
    label: `Remove Link Preview${plural}`,
    icon: 'eyeOff',
    track: 'remove previews',
    run: async () => {
      const ok = await askConfirm({
        title: `Remove link preview${plural}?`,
        body: `${NETWORK_META[m.network].name} sends your message again as an edit, so it shows as edited.`,
        confirmLabel: `Remove preview${plural}`,
      });
      if (ok) await removePreviews(m);
    },
  };
}

export function RemovePreview({ m }: { m: P.MessageView }) {
  if (touchOnly.value) return null;
  accountsRev.value;
  identitiesRev.value;
  if (!isSelfIdentity(m.authorId)) reactionScopeRev(m.conversationId).value;
  const action = previewEntry(m);
  if (!action) return null;
  if (m.network !== 'discord') readMinute(); // The edit window can expire with the chat open.
  const label = m.embeds.length > 1 ? 'Remove all previews from this message' : 'Remove link preview';
  return (
    <button
      type="button"
      class="icon-btn small embed-remove"
      data-track={action.track}
      {...tipProps(label, action.danger ? 'As moderator' : null, 'top')}
      onClick={(e) => {
        e.stopPropagation();
        void action.run();
      }}
    >
      <Icon name="trash" size={15} />
    </button>
  );
}
