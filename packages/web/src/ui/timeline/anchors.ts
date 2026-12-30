import { reducedMotion } from '../../phone.ts';

/** Resolve a jump target element: for a 0px `.pic-anchor` inside a picture run, target its actual tile or `.pics` block. */
export function resolveJumpTarget(el: HTMLElement): HTMLElement {
  if (!el.classList.contains('pic-anchor')) return el;
  const id = el.id.startsWith('m-') ? el.id.slice(2) : '';
  const tiles = id ? el.parentElement?.querySelectorAll<HTMLElement>('[data-msg]') : null;
  let tile: HTMLElement | null = null;
  if (tiles) {
    for (let i = 0; i < tiles.length; i++) {
      if (tiles[i].dataset.msg === id) {
        tile = tiles[i];
        break;
      }
    }
  }
  return tile ?? el.closest<HTMLElement>('.pics') ?? el.closest<HTMLElement>('.msg') ?? el;
}

/**
 * Signed vertical scroll delta (px) to bring `target` into the ideal position within `scroller`.
 * Normal messages are vertically centered; messages taller than the viewport align near the top
 * so the author header and opening lines stay visible on short/wide and landscape viewports.
 */
export function jumpDelta(scroller: HTMLElement, target: HTMLElement): number {
  const box = scroller.getBoundingClientRect();
  if (box.height <= 0) return 0;
  const r = target.getBoundingClientRect();
  if (r.height > box.height - 24) {
    const pad = Math.min(16, Math.round(box.height * 0.1));
    return r.top - (box.top + pad);
  }
  return r.top + r.height / 2 - (box.top + box.height / 2);
}

/** A partial notification window may end right at the target. Fill only the missing space on either side. */
export function sizeTapGaps(scroller: HTMLElement, el: HTMLElement) {
  const above = scroller.querySelector<HTMLElement>('.tap-above');
  const below = scroller.querySelector<HTMLElement>('.tap-below');
  if (!above || !below) return;
  const row = resolveJumpTarget(el).getBoundingClientRect();
  const need = Math.max(0, (scroller.clientHeight - row.height) / 2);
  const top = need - (row.top - above.getBoundingClientRect().bottom);
  const bottom = need - (below.getBoundingClientRect().top - row.bottom);
  above.style.height = Math.max(0, Math.ceil(top)) + 'px';
  below.style.height = Math.max(0, Math.ceil(bottom)) + 'px';
}

/** Whether `scroller` (column-reverse: scrollTop in [-maxScroll, 0]) can still move in `delta`'s direction. */
function canScrollBy(scroller: HTMLElement, delta: number): boolean {
  if (Math.abs(delta) < 1) return false;
  const maxNeg = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxNeg <= 1) return false;
  return delta > 0 ? scroller.scrollTop < -0.5 : scroller.scrollTop > -maxNeg + 0.5;
}

/**
 * Instantly position `el` inside `scroller` without scrolling ancestor containers.
 * Falls back to `el.scrollIntoView({ block: 'center' })` when layout metrics are unavailable (e.g. unit-test DOM).
 */
export function placeMessage(scroller: HTMLElement | null, el: HTMLElement): boolean {
  if (!scroller || scroller.getBoundingClientRect().height <= 0) {
    el.scrollIntoView({ block: 'center' });
    return true;
  }
  const target = resolveJumpTarget(el);
  const delta = jumpDelta(scroller, target);
  if (!canScrollBy(scroller, delta)) return false;
  scroller.scrollTop += delta;
  return true;
}

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export interface JumpHold {
  id: string;
  readonly active: boolean;
  adjust: () => void;
  stop: () => void;
}

/**
 * Keep a jumped-to message in place while async media (`loading="lazy"` images, embeds, lazy cards),
 * detached page loads (`loadNewer`/`loadTimeline`), or container resizes settle. Releases immediately on
 * any user scroll/gesture or after `durationMs`.
 */
export function holdJumpTarget(
  scroller: HTMLElement | null,
  id: string,
  onMove?: (scrollTop: number) => void,
  durationMs = 4000,
): JumpHold | null {
  if (!scroller || scroller.getBoundingClientRect().height <= 0) return null;
  let stopped = false;
  let lastTop = scroller.scrollTop;
  let lastH = scroller.scrollHeight;
  let lastC = scroller.clientHeight;
  const input = new AbortController();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    input.abort();
  };

  const adjust = () => {
    if (stopped) return;
    const raw = document.getElementById(`m-${id}`);
    if (!raw || !scroller.contains(raw)) return;
    const target = resolveJumpTarget(raw);
    const delta = jumpDelta(scroller, target);
    if (canScrollBy(scroller, delta)) {
      scroller.scrollTop += delta;
    }
    lastTop = scroller.scrollTop;
    lastH = scroller.scrollHeight;
    lastC = scroller.clientHeight;
    onMove?.(lastTop);
  };

  const onScroll = () => {
    if (stopped) return;
    const curTop = scroller.scrollTop;
    if (Math.abs(curTop - lastTop) <= 1) return;
    const curH = scroller.scrollHeight;
    const curC = scroller.clientHeight;
    // Unchanged geometry means the user (scrollbar drag or programmatic scroll) moved the view.
    if (curH === lastH && curC === lastC) return stop();
    // Geometry changed (e.g. browser scroll anchoring shifted scrollTop when an image loaded above):
    // re-center on the jumped-to target instead of letting it drift off the bottom.
    adjust();
  };

  const onKey = (e: KeyboardEvent) => {
    if (SCROLL_KEYS.has(e.key)) stop();
  };

  const timer = setTimeout(stop, durationMs);
  for (const ev of ['wheel', 'touchstart', 'pointerdown'] as const) {
    scroller.addEventListener(ev, stop, { passive: true, capture: true, signal: input.signal });
  }
  scroller.addEventListener('keydown', onKey, { passive: true, capture: true, signal: input.signal });
  scroller.addEventListener('scroll', onScroll, { passive: true, capture: true, signal: input.signal });

  return {
    id,
    get active() {
      return !stopped;
    },
    adjust,
    stop,
  };
}

/**
 * Brings a message to its ideal position in `scroller`, as Discord does: one more than a screen and a half away
 * is jumped to most of the way at once, and the rest glides smoothly via rAF tracking `el`'s live position even
 * if rows change height mid-glide. Returns a cancel handle.
 */
export function bringToCenter(
  scroller: HTMLElement | null,
  el: HTMLElement,
  then: () => void,
  onInterrupt?: () => void,
): () => void {
  const id = el.id.startsWith('m-') ? el.id.slice(2) : '';
  if (!scroller || reducedMotion() || scroller.getBoundingClientRect().height <= 0) {
    placeMessage(scroller, el);
    then();
    return () => {};
  }
  const liveTarget = () => {
    const raw = (el.isConnected ? el : id ? document.getElementById(`m-${id}`) : null);
    return raw && scroller.contains(raw) ? resolveJumpTarget(raw) : null;
  };
  const first = liveTarget();
  if (!first) {
    then();
    return () => {};
  }
  const initialDelta = jumpDelta(scroller, first);
  if (!canScrollBy(scroller, initialDelta)) {
    then();
    return () => {};
  }
  const boxH = scroller.getBoundingClientRect().height;
  if (Math.abs(initialDelta) > boxH * 1.5) {
    scroller.scrollTop += initialDelta - Math.sign(initialDelta) * boxH * 0.75;
  }
  const afterSnap = jumpDelta(scroller, first);
  if (!canScrollBy(scroller, afterSnap)) {
    then();
    return () => {};
  }

  const duration = Math.min(300, Math.max(160, Math.round(140 + (Math.abs(afterSnap) / Math.max(1, boxH)) * 180)));
  const started = performance.now();
  const input = new AbortController();
  let frame = 0;
  let prevEase = 0;
  let done = false;

  const cleanup = () => {
    if (done) return false;
    done = true;
    cancelAnimationFrame(frame);
    input.abort();
    return true;
  };

  const interrupt = () => {
    if (!cleanup()) return;
    onInterrupt?.();
  };

  const onKey = (e: KeyboardEvent) => {
    if (SCROLL_KEYS.has(e.key)) interrupt();
  };

  for (const ev of ['wheel', 'touchstart', 'pointerdown'] as const) {
    scroller.addEventListener(ev, interrupt, { passive: true, capture: true, signal: input.signal });
  }
  scroller.addEventListener('keydown', onKey, { passive: true, capture: true, signal: input.signal });

  const step = (now: number) => {
    if (done) return;
    const t = Math.max(0, Math.min(1, (now - started) / duration));
    const ease = 1 - (1 - t) * (1 - t) * (1 - t);
    const target = liveTarget();
    if (!target) {
      cleanup();
      then();
      return;
    }
    const rem = jumpDelta(scroller, target);
    if (t >= 1 || !canScrollBy(scroller, rem)) {
      if (canScrollBy(scroller, rem)) scroller.scrollTop += rem;
      cleanup();
      then();
      return;
    }
    const left = 1 - prevEase;
    const frac = left > 1e-4 ? (ease - prevEase) / left : 1;
    prevEase = ease;
    scroller.scrollTop += rem * frac;
    frame = requestAnimationFrame(step);
  };

  frame = requestAnimationFrame(step);
  return () => {
    cleanup();
  };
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
