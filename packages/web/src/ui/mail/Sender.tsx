/**
 * A mail thread's sender in its header (docs/mail.md "Unsubscribing"). Under the subject (`part: 'tag'`), "No-reply"
 * when answers to it are not read; with the header's buttons (`part: 'button'`; under the subject on a phone),
 * Unsubscribe, the way its mail gives, red when you rarely open its mail, its hover saying how much of its other mail
 * you open ("You rarely open their mail: none of 5 others in 6 months"). Nothing happens until it is pressed; then a
 * toast says what came of it, and the button gives way to "Unsubscribed".
 */
import { useEffect } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { loadSender, senderKey, senders, unsubscribe, unsubscribeBusy } from '../../mail/unsubscribe.ts';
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
function opened(s: P.MailSenderView): string | null {
  if (!s.count) return null;
  const months = `${Math.round(s.days / 30)} months`;
  const of = `${s.opened ? `${s.opened} of` : 'none of'} ${s.count} other${s.count === 1 ? '' : 's'}`;
  return s.rarely ? `You rarely open their mail: ${of} in ${months}.` : `You opened ${of} in ${months}.`;
}

function chosen(s: P.MailSenderView): string | null {
  const c = s.chosen;
  if (!c) return null;
  if (c.state === 'done') return `Unsubscribed ${listTime(c.at)}.`;
  if (c.state === 'opened') return `You opened their unsubscribe page ${listTime(c.at)}.`;
  return `Unsubscribing did not work${c.detail ? `: ${c.detail}` : ''}.`;
}

/** The thread's sender: the newest mail's from, not you. */
const senderOf = (t: P.MailThreadView | undefined) => t?.from.find((f) => !f.self)?.email.toLowerCase() ?? null;

export function MailSender({ threadId, part }: { threadId: string; part: 'tag' | 'button' }) {
  // Its thread's newest mail, which says who sent it.
  mailRev.value;
  const address = senderOf(mailThread(threadId));
  useEffect(() => void (address && loadSender(address, threadId)), [address, threadId]);
  const s = address ? senders.value.get(senderKey(address, threadId)) : undefined;
  if (!address || !s) return null;
  const noReply = part === 'tag' && s.noReply && (
    <span class="mail-noreply" title="Answers to this address are not read">
      · No-reply address
    </span>
  );
  // On a phone the header's buttons leave the subject no room: Unsubscribe goes under it, by the sender, instead.
  const where = part === 'tag' ? 'mail-sender-sub' : 'mail-sender-head';
  let action = null;
  if (s.chosen?.state === 'done')
    action = (
      <span class={`mail-unsubscribed ${where}`} title={chosen(s)!}>
        <Icon name="check" size={13} />
        Unsubscribed
      </span>
    );
  else if (s.method) {
    const title = [opened(s), chosen(s), `${HOW[s.method]}.`].filter(Boolean).join(' ');
    action = (
      <button
        class={`${part === 'tag' ? 'mail-unsub-link' : 'btn small mail-unsub'} ${s.rarely ? 'danger' : 'ghost'} ${where}`}
        title={title}
        disabled={unsubscribeBusy.value.has(address)}
        data-track="unsubscribe"
        onClick={() => void unsubscribe(address, threadId)}
      >
        {s.chosen?.state === 'failed' ? 'Try again' : 'Unsubscribe'}
      </button>
    );
  }
  return noReply || action ? (
    <>
      {noReply}
      {action}
    </>
  ) : null;
}
