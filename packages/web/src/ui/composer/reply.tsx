import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { draftRepliesRev, getDraftReply, pruneExpiredDrafts, touchDraftReply } from '../../composerDrafts.ts';
import { authorName, plainBody } from '../../model.ts';
import { accountsRev, convNamesRev, identitiesRev, isSelfIdentity, quoted, timelineRev, timelines } from '../../state.ts';
import { Icon } from '../icons.tsx';

/**
 * Reads a place's persisted draft reply anchor without subscribing parent panes to `timelineRev`.
 * Live edits to the replied-to message are observed narrowly inside `ReplyBanner`.
 */
export function useDraftReply(place: string): P.MessageView | null {
  draftRepliesRev.value;
  useEffect(() => {
    pruneExpiredDrafts();
    touchDraftReply(place);
  }, [place]);
  return getDraftReply(place);
}

/** Scoped leaf for the composer's reply bar so only this row observes live timeline updates to the replied message. */
export function ReplyBanner({
  reply,
  tkey,
  replyToggle,
  clearReply,
}: {
  reply: P.MessageView;
  tkey: string;
  replyToggle: ComponentChildren;
  clearReply: () => void;
}) {
  identitiesRev.value;
  accountsRev.value;
  convNamesRev.value;
  timelineRev(tkey).value;
  const live = timelines.get(tkey)?.messages.find((m) => m.id === reply.id) ?? quoted.get(reply.id) ?? reply;
  return (
    <div class="composer-reply">
      <Icon name="reply" size={13} /> Replying to <b>{isSelfIdentity(live.authorId) ? 'yourself' : authorName(live.authorId)}</b>
      <span>{plainBody(live.body, live.network).slice(0, 80)}</span>
      {replyToggle}
      <button class="icon-btn small" data-track="cancel reply" onClick={clearReply} aria-label="Cancel reply">
        <Icon name="x" size={13} />
      </button>
    </div>
  );
}
