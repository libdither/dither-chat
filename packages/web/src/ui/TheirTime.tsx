/**
 * A message's times (docs/profile.md "Their time"): yours, and beside it the author's own when their clock is known
 * and differs from yours (theirclock.ts), "~" before a guessed one and a moon while it is night for them. Pointing at
 * either shows its full date and time; a click on either (on a phone, a tap on theirs) opens their usual day
 * (TheirDay.tsx, a chunk of its own loaded the first time), in that time, until a click elsewhere, back or Escape.
 */
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { clock, fullTime } from '../format.ts';
import { clockOf, clockRev, fullWallClock, theirTimeAt } from '../theirclock.ts';
import { Icon } from './icons.tsx';
import { lazyChunk } from './lazy.ts';

export interface DayCard {
  el: HTMLElement;
  identityId: string;
  name: string;
  ts: number;
  frame: 'theirs' | 'yours';
  /** Opened from your message waiting on their answer (ui/Typing.tsx): the card leads with when it is likely to come. */
  answer?: boolean;
}

const dayCard = signal<DayCard | null>(null);
const dayChunk = lazyChunk(() => import('./TheirDay.tsx'));

/** Opens the card for a time, or closes it when it is already open for that time. */
function open(e: MouseEvent, card: Omit<DayCard, 'el'>) {
  e.stopPropagation();
  const el = e.currentTarget as HTMLElement;
  if (dayCard.value?.el === el) return void (dayCard.value = null);
  void dayChunk
    .load()
    .then(() => (dayCard.value = { ...card, el }))
    .catch(() => {});
}

/** Click handlers that show the author's day for a message's time (none for your own messages). */
export function dayClick(m: P.MessageView, name: string, frame: DayCard['frame']) {
  const id = m.authorId;
  if (!id) return {};
  return { onClick: (e: MouseEvent) => open(e, { identityId: id, name, ts: m.ts, frame }) };
}

/** Something that shows someone's day for a time when clicked, as their times do. */
export function dayCardProps(card: Omit<DayCard, 'el'>) {
  return { onClick: (e: MouseEvent) => open(e, card) };
}

/**
 * A message head's times: yours, then theirs where it differs (showing a credible interval for guesses, and turning
 * orange when there is shift or zone-mismatch feedback to review). `hover`: a pointer, so each has its full date and
 * time as a tooltip and yours opens the card too; on a touch screen theirs does (and yours too when orange).
 */
export function TimeStamps({ m, name, hover }: { m: P.MessageView; name: string; hover: boolean }) {
  const id = m.authorId!;
  clockRev(id).value;
  const c = clockOf(id);
  const t = c ? theirTimeAt(c, m.ts) : null;
  const fb = c?.feedback;
  const fbNote = fb ? (fb.kind === 'shift' ? ' · recent schedule shift' : ' · activity clashes with set zone') : '';
  const ownFb = !t && !!fb;
  const theirTitle = t
    ? t.low != null && t.high != null && t.low < t.high
      ? `${fullWallClock(m.ts, t.low)} – ${fullWallClock(m.ts, t.high)} for ${name}, a guess${fbNote}`
      : `${fullWallClock(m.ts, t.offset)} for ${name}${t.guessed ? ', a guess' : ''}${fbNote}`
    : undefined;
  return (
    <>
      {hover || ownFb ? (
        <button
          type="button"
          class={`msg-time msg-time-btn${ownFb ? ' feedback' : ''}`}
          title={hover ? `${fullTime(m.ts)}${ownFb ? fbNote : ''}` : undefined}
          aria-label={`${fullTime(m.ts)}: when ${name} is usually around${ownFb ? fbNote : ''}`}
          {...dayClick(m, name, 'yours')}
        >
          {clock(m.ts)}
        </button>
      ) : (
        <span class="msg-time">{clock(m.ts)}</span>
      )}
      {t && (
        <button
          type="button"
          class={`msg-their-time${t.guessed ? ' guessed' : ''}${fb ? ' feedback' : ''}`}
          title={hover ? theirTitle : undefined}
          aria-label={`${t.text} for ${name}${t.guessed ? ', a guess' : ''}${fbNote}: when they are usually around`}
          {...dayClick(m, name, 'theirs')}
        >
          {t.night && <Icon name="moon" size={10} />}
          {t.guessed ? '~' : ''}
          {t.text}
        </button>
      )}
    </>
  );
}

/** Which of the timelines' hosts draws the card: the first mounted, while it is. */
let owner: object | null = null;

/** The card's mount, in each timeline; only one of them draws it. Nothing until a card is asked for. */
export function TheirDayHost() {
  const [me] = useState(() => ({}));
  useEffect(
    () => () => {
      if (owner === me) owner = null;
    },
    [],
  );
  // Read always, so a host left after the drawing one goes takes over at the next card.
  const card = dayCard.value;
  const c = (owner ??= me) === me ? card : null;
  const { mod: m } = dayChunk.use(!!c);
  // A card whose time scrolled away or left the page goes with it.
  useEffect(() => {
    if (!c) return;
    const gone = (e: Event) => {
      const t = e.target as Node | null;
      if (t instanceof Element && t.closest('.their-day')) return;
      dayCard.value = null;
    };
    document.addEventListener('scroll', gone, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', gone, { capture: true });
  }, [c]);
  return c && m ? <m.TheirDay key={c.identityId} card={c} onClose={() => (dayCard.value = null)} /> : null;
}
