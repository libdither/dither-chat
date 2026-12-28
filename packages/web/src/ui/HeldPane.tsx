/**
 * The page on a phone's card. Coming back to the lists from a tab brings the page that was open back too, peeking at
 * the edge: drawn in the same task it held up the list you asked for (docs/perf.md "The page behind the lists"). So a
 * page that is not up yet waits, as an empty card, until the lists have been drawn and the browser is idle. One already
 * up stays as it is, and one that is opened is drawn at once.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { pageBehind, whenIdle } from '../slices.ts';

/** The page is drawn by then, however busy the browser stays. */
const HELD_MS = 500;

/** `mount`: there is a page to draw at all; without one the card stays empty. */
export function HeldPane({ id, mount, behind, children }: { id: string; mount: boolean; behind: boolean; children: ComponentChildren }) {
  const up = useRef<string | null>(null);
  const [, redraw] = useState(0);
  const held = !mount || (behind && up.current !== id);
  up.current = held ? null : id;
  useLayoutEffect(() => void (pageBehind.value = behind), [behind]);
  useEffect(() => {
    if (!held || !mount) return;
    return whenIdle(() => {
      up.current = id;
      redraw((n) => n + 1);
    }, HELD_MS);
  }, [held, mount, id]);
  return held ? <section class="pane" aria-hidden="true" /> : <>{children}</>;
}
