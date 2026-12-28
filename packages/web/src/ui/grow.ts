/**
 * A text box that grows with what is in it, up to the cap its CSS sets (max-height), and scrolls inside past that,
 * as Discord's does. The cap is in CSS, so it follows the keyboard and the window by itself: about five lines on a
 * phone, never more than 40% of what is visible (ChatTimeline.css, "composer").
 *
 * Avoids `field-sizing: content` (which triggers a full layout pass on every keystroke in Chromium even on a single
 * line). Text typed at the end can only make the box taller, so it is checked once per frame, right after the paint,
 * when reading `scrollHeight` costs no layout. Hard breaks, deletions, replacements and text set by the app are
 * measured at once. No guess is made from the number of characters: wide ones (CJK, W) wrap a phone's box after ten.
 */
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

interface GrowState {
  grown: boolean;
  /** What the box held at the last sync: it tells a typed character from other changes when a render brings the text. */
  text: string;
  raf: number;
  queued: (() => void) | null;
}

let postPaintPort: MessagePort | null = null;
const postPaintQueue = new Set<() => void>();

function enqueuePostPaint(fn: () => void) {
  if (!postPaintPort) {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      const fns = [...postPaintQueue];
      postPaintQueue.clear();
      for (const f of fns) f();
    };
    postPaintPort = ch.port2;
  }
  const empty = postPaintQueue.size === 0;
  postPaintQueue.add(fn);
  if (empty) postPaintPort.postMessage(null);
}

function cancelGrow(st: GrowState) {
  if (st.raf) {
    cancelAnimationFrame(st.raf);
    st.raf = 0;
  }
  if (st.queued) {
    postPaintQueue.delete(st.queued);
    st.queued = null;
  }
}

function growIfOverflowing(el: HTMLTextAreaElement, st: GrowState) {
  if (!el.isConnected) return;
  const sh = el.scrollHeight;
  if (sh <= el.clientHeight + 1) return;
  el.style.height = `${sh}px`;
  st.grown = true;
}

export function createGrowState(): GrowState {
  return { grown: false, text: '', raf: 0, queued: null };
}

/**
 * Fit the box to its text. `previousInput` is what it held before a live `input` event. Without it (a render), one
 * character more at the end counts as typed too, since drafts with an @ or a / are drawn again on every key.
 */
export function syncGrow(el: HTMLTextAreaElement | null, text: string, st: GrowState, previousInput?: string) {
  if (!el) return;
  const prev = previousInput ?? (text.length === st.text.length + 1 ? st.text : undefined);
  st.text = text;
  if (!text) {
    cancelGrow(st);
    if (st.grown) {
      el.style.height = '';
      st.grown = false;
    }
    return;
  }
  const hasNewline = text.includes('\n');
  const appended = prev !== undefined && text.startsWith(prev) && !text.includes('\n', prev.length);
  // Text that only got longer, or a box still one line high, can only need more room: no reset to auto, which costs
  // two extra layouts.
  if (appended || (!hasNewline && !st.grown)) {
    if (prev !== undefined && typeof requestAnimationFrame === 'function' && typeof MessageChannel === 'function') {
      if (!st.raf && !st.queued) {
        st.raf = requestAnimationFrame(() => {
          st.raf = 0;
          const run = () => {
            st.queued = null;
            growIfOverflowing(el, st);
          };
          st.queued = run;
          enqueuePostPaint(run);
        });
      }
      return;
    }
    cancelGrow(st);
    growIfOverflowing(el, st);
    return;
  }
  cancelGrow(st);
  el.style.height = 'auto';
  const h = el.scrollHeight;
  if (!hasNewline && h <= 40) {
    el.style.height = '';
    st.grown = false;
  } else {
    el.style.height = `${h}px`;
    st.grown = true;
  }
}

export function useGrow(ta: { current: HTMLTextAreaElement | null }, text: string, state?: { current: GrowState }) {
  const own = useRef<GrowState | null>(null);
  if (!own.current && !state) own.current = createGrowState();
  const ref = state ?? own;
  useLayoutEffect(() => {
    syncGrow(ta.current, text, ref.current!);
  }, [text]);
  useEffect(() => () => cancelGrow(ref.current!), []);
}
