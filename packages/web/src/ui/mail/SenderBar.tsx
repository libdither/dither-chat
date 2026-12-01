/**
 * Over a mail thread's box (docs/mail.md "Unsubscribing"), when its sender is a no-reply address or a list you can
 * leave: "No-reply address: answers are not read", how much of its other mail you open ("You rarely open their
 * mail: none of 5 others in 6 months"), and Unsubscribe, the way its mail gives. Nothing happens until the button is pressed; then the bar
 * says what came of it.
 */
import { useEffect } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { loadSender, senderKey, senders, unsubscribe, unsubscribeBusy, unsubscribeNotes } from '../../mail/unsubscribe.ts';
import { mailThread } from '../../mail/chats.ts';
import { mailRev } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { listTime } from './listTime.ts';

const HOW: Record<P.MailUnsubscribeMethod, string> = {
  'one-click': 'Unsubscribes with one click, from the hub',
  mailto: 'Unsubscribes by a short email from you',
  link: 'Opens their page to unsubscribe',
};

/** How much of its other mail you opened (this thread left out: opening it reads it). */
function opened(s: P.MailSenderView): string {
  const months = `${Math.round(s.days / 30)} months`;
  const of = `${s.opened ? `${s.opened} of` : 'none of'} ${s.count} other${s.count === 1 ? '' : 's'}`;
  return s.rarely ? `You rarely open their mail: ${of} in ${months}` : `You opened ${of} in ${months}`;
}

function chosen(s: P.MailSenderView): string | null {
  const c = s.chosen;
  if (!c) return null;
  if (c.state === 'done') return `Unsubscribed ${listTime(c.at)}`;
  if (c.state === 'opened') return `You opened their unsubscribe page ${listTime(c.at)}`;
  return `Unsubscribing did not work${c.detail ? `: ${c.detail}` : ''}`;
}

/** The thread's sender: the newest mail's from, not you. */
const senderOf = (t: P.MailThreadView | undefined) => t?.from.find((f) => !f.self)?.email.toLowerCase() ?? null;

export function MailSenderBar({ threadId }: { threadId: string }) {
  // Its thread's newest mail, which says who sent it.
  mailRev.value;
  const address = senderOf(mailThread(threadId));
  useEffect(() => void (address && loadSender(address, threadId)), [address, threadId]);
  const s = address ? senders.value.get(senderKey(address, threadId)) : undefined;
  if (!address || !s) return null;
  const done = s.chosen?.state === 'done';
  const facts = s.count > 0 && !done ? opened(s) : null;
  const was = chosen(s);
  const note = unsubscribeNotes.value.get(address);
  const button = !!s.method && !done;
  if (!s.noReply && !button && !was) return null;
  const busy = unsubscribeBusy.value.has(address);
  return (
    <div class="sender-bar" role="note" aria-label="About this sender">
      <Icon name={s.noReply ? 'info' : 'mail'} size={14} />
      <span class="sender-bar-text">
        {s.noReply && <b>No-reply address: answers are not read</b>}
        {facts && <span>{facts}</span>}
        {note ? (
          <span class={`sender-bar-note ${note.ok ? '' : 'bad'}`} role="status">
            {note.text}
            {note.url && (
              <>
                {' '}
                <a href={note.url} target="_blank" rel="noopener noreferrer">
                  Open their page
                </a>
              </>
            )}
          </span>
        ) : (
          was && <span class={`sender-bar-note ${s.chosen?.state === 'failed' ? 'bad' : ''}`}>{was}</span>
        )}
      </span>
      {button && (
        <button class={`btn small ${s.rarely ? 'danger' : 'ghost'}`} title={HOW[s.method!]} disabled={busy} data-track="unsubscribe" onClick={() => void unsubscribe(address, threadId)}>
          {s.chosen?.state === 'failed' ? 'Try again' : 'Unsubscribe'}
        </button>
      )}
    </div>
  );
}
