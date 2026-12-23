/**
 * Louder and Quieter on a message and in How it sorts. Notification details (TriageWhy) show the reasons,
 * importance, the local model's answer and the loudness scale (Loudness.tsx). See docs/notifications.md.
 */
import type * as P from '@dither-chat/protocol';
import { TIER_LABEL } from '@dither-chat/protocol';
import { isTier, oldVote } from '../marks.ts';
import { answer, rateDecision, saidOf } from '../loudness.ts';
import { WhyLoudLazy } from './LoudnessLazy.tsx';
import type { Markable } from '../triage.ts';
import type { MenuSpec } from './menuState.tsx';
import { Icon } from './icons.tsx';

export const TIER_ICON: Record<P.NotifyTier, string> = { push: 'bell', quiet: 'groups', digest: 'layers', drop: 'chevronDown' };
export const DECISION_LEVEL = { push: 'Sound', quiet: 'Show silently', digest: 'Inbox', drop: 'Unread only' };
export const tierIcon = (d: P.TriageDecision) => (d === 'silent' ? 'bellOff' : TIER_ICON[d]);
export const tierName = (d: P.TriageDecision) => (d === 'silent' ? 'Silent' : TIER_LABEL[d]);

/** A notification rating cannot tell us whether a device made a sound. */
export function tierHeading({ decision: d, delivered, loudness }: Pick<P.TriageView, 'decision' | 'delivered' | 'loudness'>): string {
  if (delivered !== undefined && (d === 'push' || d === 'quiet' || d === 'digest')) {
    const status = !delivered ? 'No notification sent' : d === 'push' ? 'Alert sent' : 'Silent notification sent';
    return loudness === undefined ? `${status} · Rating · ${DECISION_LEVEL[d]}` : status;
  }
  return d === 'push'
    ? 'Alert: rated for sound because'
    : d === 'quiet'
      ? 'Conversation: a silent row of its own on your phone because'
      : d === 'digest'
        ? "List: a silent row in your phone's list because"
        : d === 'drop'
          ? 'Below the list: unread in its chat only, because'
          : 'This was silent because';
}

export const percent = (x: number) => `${Math.round(x * 100)}%`;

/** Judge the decision even after a push has gone away. These are separate from message reactions. */
export function DecisionVotes({ m, onDone }: { m: Markable; onDone?: () => void }) {
  const t = m.triage;
  if (!t || !isTier(t.decision) || /^(mml|ntc)_/.test(m.id)) return null;
  const level = DECISION_LEVEL[t.decision];
  const button = (dir: 'up' | 'down') => {
    const on = t.rating === dir;
    const label = `${level} · ${on ? 'Undo' : dir === 'up' ? 'Good decision' : 'Wrong decision'}`;
    return (
      <button type="button" class={`icon-btn${on ? ' on' : ''}`} data-vote={dir} aria-label={label} aria-pressed={on} title={label}
        onClick={(e) => {
          e.stopPropagation();
          void rateDecision(m, on ? null : dir);
          onDone?.();
        }}>
        <Icon name={dir === 'up' ? 'thumbUp' : 'thumbDown'} size={18} />
      </button>
    );
  };
  return <span class="decision-votes" role="group" aria-label="Rate notification">{level}{button('up')}{button('down')}</span>;
}

/**
 * Your say on a decision: Louder and Quieter on chat, mail, and notices (they stand as alert/less marks too:
 * loudness.ts `answer`). `small`: icons alone, their words in the tooltip. `onDone` closes the menu or sheet they sit
 * in. Louder / Quieter here are about this message's kind; its Why sheet has them for the person and the chat.
 */
export function MarkToggles({ m, small, onDone }: { m: Markable; small?: boolean; onDone?: () => void }) {
  const t = m.triage;
  if (!t || !isTier(t.decision)) return null;
  const cls = (on: boolean) => `${small ? 'icon-btn small' : 'chip-btn'} ${on ? 'on' : ''}`;
  const said = saidOf(t);
  const say = (a: 'louder' | 'quieter') => (e: Event) => {
    e.stopPropagation();
    void answer(m, a);
    onDone?.();
  };
  const tip = (a: 'louder' | 'quieter', label: string) => `${tierName(t.decision)} · ${label}${said === a ? m.id.startsWith('msg_') ? ' · Undo' : ' (selected)' : ''}`;
  return (
    <span class={`mark-toggles ${small ? 'small' : ''}`} role="group" aria-label="Louder or quieter">
      <button type="button" class={cls(said === 'louder')} data-mark="louder" data-track="mark louder" aria-pressed={said === 'louder'} aria-label="Louder" title={tip('louder', 'Louder: like this should reach you sooner')} onClick={say('louder')}>
        <Icon name="chevronUp" size={small ? 15 : 13} />
        {!small && ' Louder'}
      </button>
      <button type="button" class={cls(said === 'quieter')} data-mark="quieter" data-track="mark quieter" aria-pressed={said === 'quieter'} aria-label="Quieter" title={tip('quieter', 'Quieter: like this could wait')} onClick={say('quieter')}>
        <Icon name="chevronDown" size={small ? 15 : 13} />
        {!small && ' Quieter'}
      </button>
    </span>
  );
}

export function notificationMenu(m: Markable, marks = true): MenuSpec {
  return { label: 'Notification', items: [{ kind: 'row', render: (close) => <TriageWhy m={m} marks={marks} onDone={close} /> }] };
}

/**
 * Why a message landed where it did, and the toggles. The local model's answer comes with the bar it was set against
 * (lower in a DM and for a message about you). `marks` false leaves the toggles out (your own message).
 */
export function TriageWhy({ m, marks = true, onDone }: { m: Markable; marks?: boolean; onDone?: () => void }) {
  const t = m.triage;
  const judged = typeof t?.judge === 'number';
  if (!t) return null;
  const old = oldVote(t);
  return (
    <div class="triage-pop">
      <div class="menu-title">{tierHeading(t)}</div>
      <ul>
        {t.reasons.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ul>
      {(t.score !== null || judged || old) && (
        <div class="triage-score">
          {t.score !== null && (
            <div data-importance>
              Importance {percent(t.score)}
              {t.decidedBy === 'learned' ? ' · moved by your marks' : ''}
            </div>
          )}
          {judged && (
            <div data-judge>
              The local model's answer: {t.judge}
              {typeof t.bar === 'number' ? ` (the bar here is ${t.bar})` : ''}
            </div>
          )}
          {old && <div data-old-vote>{old}</div>}
        </div>
      )}
      {marks && isTier(t.decision) && (
        <div class="triage-fb">
          <DecisionVotes m={m} onDone={onDone} />
          <MarkToggles m={m} onDone={onDone} />
        </div>
      )}
      <WhyLoudLazy m={m} marks={marks && isTier(t.decision)} onDone={onDone} />
    </div>
  );
}
