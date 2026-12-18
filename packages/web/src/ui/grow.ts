/**
 * A text box that grows with what is in it, up to the cap its CSS sets (max-height), and scrolls inside past that,
 * as Discord's does. The cap is in CSS, so it follows the keyboard and the window by itself: about five lines on a
 * phone, never more than 40% of what is visible (ChatTimeline.css, "composer").
 *
 * Avoids `field-sizing: content` (which triggers a full layout pass on every keystroke in Chromium even on a single
 * line): single-line input below the cached character threshold does zero DOM reads and zero style writes, and only
 * measures `scrollHeight` on newlines, long wrapped lines, or shrinking back from multi-line.
 */
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

interface GrowState {
  grown: boolean;
  /** Conservative char count guaranteed to fit on one line without measuring. */
  singleChars: number;
  lastWidth: number;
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
  if (st.lastWidth === 0) {
    const w = el.clientWidth;
    if (w > 0) {
      st.lastWidth = w;
      // Conservative 10px per char (wide glyphs / CJK fall back cleanly once length reaches threshold).
      st.singleChars = Math.max(18, Math.floor(w / 10));
      if (el.value.length < st.singleChars) return;
    }
  }
  const sh = el.scrollHeight;
  if (sh <= el.clientHeight + 1) return;
  el.style.height = `${sh}px`;
  st.grown = true;
}

export function createGrowState(): GrowState {
  return { grown: false, singleChars: 18, lastWidth: 0, raf: 0, queued: null };
}

/**
 * Adjust textarea height only when text may wrap or span multiple lines.
 * When `previousInput` is supplied (live typing), overflow checks run right after Blink's paint
 * via `rAF` + `MessageChannel` while layout is clean, avoiding forced synchronous reflows inside the `input` handler.
 */
export function syncGrow(el: HTMLTextAreaElement | null, text: string, st: GrowState, previousInput?: string) {
  if (!el) return;
  if (!text) {
    cancelGrow(st);
    if (st.grown) {
      el.style.height = '';
      st.grown = false;
    }
    return;
  }
  const hasNewline = text.includes('\n');
  // Appending to a wrapped line can use the same overflow check as the first line. Resetting height to auto
  // and back on every key costs two extra layouts. Deletions and replacements still need to measure for shrink.
  if (!hasNewline && (!st.grown || (previousInput && text.startsWith(previousInput)))) {
    if (text.length < st.singleChars) return;
    if (previousInput !== undefined && typeof requestAnimationFrame === 'function' && typeof MessageChannel === 'function') {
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
