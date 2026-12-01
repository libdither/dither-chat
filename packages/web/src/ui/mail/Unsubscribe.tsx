/**
 * Unsubscribe suggestions at the top of Updates (docs/mail.md "Unsubscribing"): one line saying how many senders you
 * rarely open, which opens to a row each with how much they sent, how much of it you opened and how it can be done,
 * and two buttons: Keep (no longer suggested) and Unsubscribe. Nothing happens to a sender until its button is
 * pressed. What you chose stays listed under "Chosen", with Undo for a Keep.
 */
import { useEffect, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { keepSender, loadUnsubscribe, unsubscribe, unsubscribeBusy, unsubscribeNotes, unsubscribePage } from '../../mail/unsubscribe.ts';
import { go, route } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { listTime } from './listTime.ts';

const HOW: Record<P.MailUnsubscribeMethod, string> = {
  'one-click': 'with one click',
  mailto: 'by a short email from you',
  link: 'on their site',
};

const opened = (s: P.MailUnsubscribeSuggestion) => (s.opened ? `opened ${s.opened}` : 'none opened');

function SenderRow({ s }: { s: P.MailUnsubscribeSuggestion }) {
  const busy = unsubscribeBusy.value.has(s.address);
  const note = unsubscribeNotes.value.get(s.address);
  const list = route.value.view === 'inbox' ? route.value.mail : undefined;
  return (
    <li class="unsub-row">
      <button class="unsub-who link-btn" title="Its newest mail" onClick={() => go({ view: 'inbox', mail: list, conv: s.threadId })}>
        <span class="unsub-name">{s.name || s.address}</span>
        {s.name && <span class="unsub-address">{s.address}</span>}
      </button>
      <span class="unsub-facts">
        {s.count} in 6 months · {opened(s)} · last {listTime(s.lastAt)}
      </span>
      <span class="unsub-how">{s.method ? `Unsubscribes ${HOW[s.method]}` : 'Gives no way to unsubscribe'}</span>
      {note && (
        <span class={`unsub-note ${note.ok ? '' : 'bad'}`} role="status">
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
      )}
      <span class="unsub-buttons">
        <button class="btn ghost small" disabled={busy} onClick={() => void keepSender(s.address, true)}>
          Keep
        </button>
        {s.method && (
          <button class="btn small danger" disabled={busy} onClick={() => void unsubscribe(s.address)}>
            Unsubscribe
          </button>
        )}
      </span>
    </li>
  );
}

const CHOSE: Record<P.MailUnsubscribePage['chosen'][number]['state'], string> = {
  kept: 'Kept',
  done: 'Unsubscribed',
  failed: 'Did not work',
  opened: 'Opened their page',
};

/** `seen`: how many threads Updates shows and how many of them are sorted; asked again when that changes, or when opened. */
export function UnsubscribeCard({ seen }: { seen: number }) {
  const [open, setOpen] = useState(false);
  useEffect(() => void loadUnsubscribe(), [seen]);
  const page = unsubscribePage.value;
  if (!page || (!page.suggestions.length && !page.chosen.length)) return null;
  const n = page.suggestions.length;
  return (
    <section class={`unsub-card ${open ? 'open' : ''}`} aria-label="Unsubscribe suggestions">
      <button
        class="unsub-head"
        aria-expanded={open}
        onClick={() => {
          if (!open) void loadUnsubscribe();
          setOpen(!open);
        }}
      >
        <Icon name="mail" size={16} />
        <span class="unsub-title">{n ? `You rarely open mail from ${n} sender${n === 1 ? '' : 's'}` : 'Senders you chose for'}</span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
      </button>
      {open && (
        <>
          {n > 0 && (
            <ul class="unsub-list">
              {page.suggestions.map((s) => (
                <SenderRow key={s.address} s={s} />
              ))}
            </ul>
          )}
          {page.chosen.length > 0 && (
            <details class="unsub-chosen">
              <summary>Chosen ({page.chosen.length})</summary>
              <ul>
                {page.chosen.map((c) => (
                  <li key={c.address}>
                    <span class="unsub-name">{c.name || c.address}</span> <span class="unsub-facts">{CHOSE[c.state]}</span>
                    {c.state === 'kept' && (
                      <button class="link-btn" disabled={unsubscribeBusy.value.has(c.address)} onClick={() => void keepSender(c.address, false)}>
                        Undo
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p class="unsub-foot">
            From the last {Math.round(page.days / 30)} months: 3 or more mails, under 1 in 10 opened, and not receipts, codes or mail that asks something of you.
          </p>
        </>
      )}
    </section>
  );
}
