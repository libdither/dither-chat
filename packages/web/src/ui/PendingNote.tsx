/**
 * The line under a send not yet in its chat (docs/sync.md "The send queue"): its mark (a clock while only this device
 * has it, one tick once the hub has it, two once the network named the message), what it is doing, and what you can
 * do about it. Queued or uploading sends show Edit and Cancel; a held send (the chat moved on while it waited) shows
 * Send, Edit and Cancel, and its countdown while a device shows the chat; one in doubt shows Send again, Edit and
 * Discard; one refused shows Try again, Edit and Discard. File-only sends omit Edit.
 */
import { useEffect, useState } from 'preact/hooks';
import { refill } from '../mail/chats.ts';
import { pendingActions, sendNote, type PendingAction, type ShownSend } from '../sendrows.ts';
import { discardSend, hubSends, retrySend, sendAction } from '../state.ts';
import { Icon } from './icons.tsx';

const hubNow = () => Date.now() + hubSends.value.offset;
let refills = 0;

/** The mark itself, with what it means as its title. */
function Mark({ s }: { s: ShownSend }) {
  const [icon, title] =
    s.mark === 'device'
      ? (['clock', 'Only on this device so far'] as const)
      : s.mark === 'hub'
        ? (['check', 'The hub has it'] as const)
        : s.mark === 'network'
          ? (['checks', 'Sent: the network has it'] as const)
          : s.mark === 'held'
            ? (['pause', 'Held for you'] as const)
            : s.mark === 'unsure'
              ? (['alert', 'May have been sent'] as const)
              : (['alert', 'Not sent'] as const);
  return (
    <span class={`send-mark ${s.mark}`} title={title} aria-label={title}>
      <Icon name={icon} size={12} />
    </span>
  );
}

const refillBody = (place: string, text: string) => {
  if (text) refill.value = { place, text, seq: ++refills, append: true };
};

export function PendingNote({ s }: { s: ShownSend }) {
  // A countdown redraws every second while it runs.
  const [, tick] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (s.holdUntil === undefined) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [s.holdUntil]);
  const now = hubNow();
  const act = async (a: 'send' | 'cancel' | 'edit') => {
    if (busy) return;
    setBusy(true);
    try {
      await sendAction(s.key, a, (row) => refillBody(row.conversationId, row.body));
    } finally {
      setBusy(false);
    }
  };
  const run = (a: PendingAction) => {
    if (busy) return;
    if (a === 'send') {
      if (s.from === 'device') retrySend(s.key);
      else void act('send');
      return;
    }
    if (a === 'edit') {
      if (!s.body.trim()) return;
      if (s.from === 'device') {
        discardSend(s.key);
        refillBody(s.conversationId, s.body);
      } else void act('edit');
      return;
    }
    if (s.from === 'device') discardSend(s.key);
    else void act('cancel');
  };
  const label = (a: PendingAction) =>
    a === 'send'
      ? s.mark === 'held'
        ? 'Send'
        : s.mark === 'unsure'
          ? 'Send again'
          : 'Try again'
      : a === 'edit'
        ? 'Edit'
        : a === 'discard'
          ? 'Discard'
          : 'Cancel';
  const actions = pendingActions(s);
  return (
    <span class="pending-line">
      <Mark s={s} />
      <span class="pending-note">{sendNote(s, now)}</span>
      {actions.length > 0 && (
        <span class="pending-actions">
          {actions.map((a) => (
            <button
              key={a}
              class="btn ghost small"
              disabled={busy}
              onClick={() => run(a)}
              title={a === 'edit' && s.files.length ? 'Its files are not put back: attach them again' : undefined}
            >
              {label(a)}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
