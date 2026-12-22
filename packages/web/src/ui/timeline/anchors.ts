import { reducedMotion } from '../../phone.ts';

/**
 * Brings a message to the middle of the view, as Discord does: one more than a screen and a half away is jumped to most
 * of the way at once, and the rest glides, so a far one takes no longer than a near one. `then` runs once it is there.
 */
export function bringToCenter(scroller: HTMLElement | null, el: HTMLElement, then: () => void) {
  if (!scroller || reducedMotion()) {
    el.scrollIntoView({ block: 'center' });
    return then();
  }
  const box = scroller.getBoundingClientRect();
  /** How far the message's middle is below the view's (above: negative). */
  const offset = () => {
    const r = el.getBoundingClientRect();
    return r.top + r.height / 2 - (box.top + box.height / 2);
  };
  /** In the middle, or as near it as the view goes (column-reverse: scrollTop 0 at the newest end). */
  const there = () => {
    const o = offset();
    const top = Math.abs(scroller.scrollTop);
    return Math.abs(o) < 2 || (o > 0 && top < 1) || (o < 0 && top > scroller.scrollHeight - scroller.clientHeight - 1);
  };
  if (there()) return then();
  const off = offset();
  if (Math.abs(off) > box.height * 1.5) scroller.scrollTop += off - Math.sign(off) * box.height * 0.75;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    scroller.removeEventListener('scrollend', onEnd);
    then();
  };
  // The jump most of the way ends a scroll of its own before the glide: only the one that ends there counts.
  const onEnd = () => there() && finish();
  scroller.addEventListener('scrollend', onEnd);
  timer = setTimeout(finish, 1200);
}

/**
 * Binary-search live `.msg` children of `.timeline-inner` for a visible message inside `scroller`,
 * preferring one other than `avoidId` (the previous top edge can lose its header when grouped).
 * Anchors on `bottom` so a collapsing header leaves the message body and everything below it still.
 */
export function findAnchorMsg(scroller: HTMLElement, avoidId: string | null): { id: string; bottom: number; boxTop: number; boxBottom: number } | null {
  const inner = scroller.firstElementChild;
  if (!inner) return null;
  const msgs = inner.getElementsByClassName('msg');
  const n = msgs.length;
  if (!n) return null;
  const box = scroller.getBoundingClientRect();
  let lo = 0;
  let hi = n - 1;
  let firstVis = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (msgs[mid].getBoundingClientRect().bottom > box.top) {
      firstVis = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (firstVis >= n) return null;
  const avoid = avoidId ? `m-${avoidId}` : '';
  let fallback: { id: string; bottom: number; boxTop: number; boxBottom: number } | null = null;
  for (let i = firstVis; i < Math.min(n, firstVis + 4); i++) {
    const el = msgs[i];
    if (!el.id) continue;
    const r = el.getBoundingClientRect();
    if (r.top >= box.bottom) break;
    if (el.id !== avoid) return { id: el.id, bottom: r.bottom, boxTop: box.top, boxBottom: box.bottom };
    fallback ??= { id: el.id, bottom: r.bottom, boxTop: box.top, boxBottom: box.bottom };
  }
  return fallback;
}
