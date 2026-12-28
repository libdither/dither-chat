/**
 * The parts of a long page below its first screen, drawn once the page is idle after it shows, one part per idle
 * moment (slices.ts). Settings drew its 1,600 DOM nodes in one task and laid them out in the next, where a phone shows
 * the first 800 pixels of them (docs/perf.md).
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { inTurn } from '../slices.ts';

const waiting = new Set<() => void>();

/**
 * Draws every part still waiting, now: before going to a section, which may be in one, and which needs the page's
 * whole height below it to come to the top (showSection). Whether any was waiting.
 */
export function drawLater(): boolean {
  const any = waiting.size > 0;
  for (const show of [...waiting]) show();
  return any;
}

/** `show` is called with the parts still waiting when all of them are to be drawn. Returns a way to leave. */
export function onDrawLater(show: () => void): () => void {
  waiting.add(show);
  return () => void waiting.delete(show);
}

export function Later({ children }: { children: ComponentChildren }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown) return;
    const show = () => setShown(true);
    const leave = onDrawLater(show);
    const cancel = inTurn(show);
    return () => {
      leave();
      cancel();
    };
  }, [shown]);
  return shown ? <>{children}</> : null;
}
