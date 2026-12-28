/**
 * A chat's message box and history riding on the Android keyboard through a whole slide, moved by the compositor
 * (docs/phone.md "Keyboard"). The app says once, as the slide starts, where the keyboard will be and when
 * (apps/android ImeSlide.kt); a page busy with the tap that opened it then holds up nothing but that one start.
 */

/** The rest of a keyboard's slide: its heights (CSS px) at even steps over `ms`, from `at` on the wall clock. */
export interface KeyboardSlide {
  at: number;
  ms: number;
  path: number[];
}

/**
 * The box's way up at each step. The space under the closed box is part of the keyboard's room: `pad` of it is free.
 * `translate` adds to an element's own transform, which centers the Jump to latest button.
 */
export const rideFrames = (path: number[], pad: number): Keyframe[] => path.map((h) => ({ translate: `0 ${-Math.max(0, h - pad)}px` }));

/** When the slide began on the page's clock. A message that took a while starts the ride where the keyboard is by now. */
export const rideStart = (at: number, wall: number, page: number) => page - Math.max(0, wall - at);

/** Whether the chat with its history at the full height (`wrap`) can stand in for the one above the keyboard, moved by `up`. */
// Further than the history is tall, the box would go over the header. And near the oldest message the full height has less
// to scroll, and would move what is read.
export const canRide = (up: number, wrap: number, content: number, scrolled: number) => up <= wrap && scrolled <= Math.max(0, content - wrap) + 1;

/**
 * Start the ride in `card`, which `fullHeight` lays out without the keyboard's room. Returns its end; nothing where the chat
 * is not the plain kind: the page then follows the keyboard's reports, as with an app that says no slide.
 */
export function rideKeyboard(card: HTMLElement, slide: KeyboardSlide, fullHeight: () => void): (() => void) | undefined {
  const box = card.querySelector<HTMLElement>('.timeline-wrap ~ .composer');
  // A WebView before 104 has no `translate`.
  if (!box || !('translate' in box.style)) return;
  const wrap = card.querySelector<HTMLElement>('.timeline-wrap')!;
  const scroller = wrap.querySelector('.timeline-scroll')!;
  // The keyboard's room is the card's border now, and the history's once it is gone. All of this is asked before that:
  // the full height can already have moved the scroll.
  const room = Number.parseFloat(getComputedStyle(card).borderBottomWidth);
  // The keyboard's height is counted from the screen's bottom, so the box has to be the last thing there.
  if (Math.abs(box.getBoundingClientRect().bottom + room - innerHeight) > 1) return;
  if (!canRide(Math.max(...slide.path), wrap.clientHeight + room, scroller.scrollHeight, -scroller.scrollTop)) return;
  fullHeight();
  const frames = rideFrames(slide.path, Number.parseFloat(getComputedStyle(box).paddingBottom));
  const start = rideStart(slide.at, Date.now(), performance.now());
  // The history moves inside its own frame, so it goes under the header's edge and the header stays put.
  wrap.style.overflow = 'clip';
  const rides = [...card.querySelectorAll('.timeline-wrap > *, .timeline-wrap ~ *')].map((el) => {
    const a = el.animate(frames, { duration: slide.ms, fill: 'both' });
    a.startTime = start;
    return a;
  });
  return () => {
    for (const a of rides) a.cancel();
    wrap.style.overflow = '';
  };
}
