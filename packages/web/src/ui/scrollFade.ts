import { useCallback, useEffect, useRef } from 'preact/hooks';

const toggle = (el: HTMLElement, attr: string, on: boolean) => {
  if (el.hasAttribute(attr) !== on) el.toggleAttribute(attr, on);
};

/**
 * Marks a scrollable container with `data-fade-start` / `data-fade-end` when it overflows along `axis`, so CSS can
 * mask overflowing edges when scrollbars are hidden. Mutates only DOM attributes, so scrolling triggers no redraws.
 */
function attachScrollFade(el: HTMLElement, axis: 'x' | 'y'): () => void {
  let raf = 0;
  const sync = () => {
    raf = 0;
    const pos = axis === 'y' ? el.scrollTop : el.scrollLeft;
    const size = axis === 'y' ? el.clientHeight : el.clientWidth;
    const total = axis === 'y' ? el.scrollHeight : el.scrollWidth;
    toggle(el, 'data-fade-start', pos > 1);
    toggle(el, 'data-fade-end', total - size - pos > 1);
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(sync);
  };
  el.addEventListener('scroll', schedule, { passive: true });
  // An observer first reports once the element is laid out and before it is painted. Reading its size here, as it is
  // put on the page, laid out the whole app an extra time on a cold start.
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
    if (raf) cancelAnimationFrame(raf);
    sync();
  }) : null;
  if (ro) ro.observe(el);
  else sync();
  const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null;
  // Direct childList only: text/badge mutations inside items never change container overflow.
  mo?.observe(el, { childList: true });
  return () => {
    if (raf) cancelAnimationFrame(raf);
    el.removeEventListener('scroll', schedule);
    ro?.disconnect();
    mo?.disconnect();
  };
}

/** Stable ref callback that tracks overflow fade edges on `axis` (and forwards to `ref` when given). */
export function useScrollFade<T extends HTMLElement = HTMLElement>(axis: 'x' | 'y' = 'y', ref?: { current: T | null }) {
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  return useCallback(
    (el: T | null) => {
      if (ref) ref.current = el;
      stop.current?.();
      stop.current = el ? attachScrollFade(el, axis) : null;
    },
    [axis, ref],
  );
}
