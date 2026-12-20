/**
 * A long-press for touch, on its own (not in ui/Reactions.tsx), so the context menu and the feed can use it without
 * importing the reactions (docs/testing.md "Import cycles").
 */
import { useRef } from 'preact/hooks';
import { haptic } from '../phone.ts';

/** A sheet can replace the pressed node before pointerup, so catch the lift on the window.
 * A slow lift must still be guarded, and the next tap may be in exactly the same place. */
function guardLift({ pointerId, clientX, clientY }: PointerEvent) {
  const guard = new AbortController();
  const options = { capture: true, signal: guard.signal };
  const clear = () => guard.abort();
  window.addEventListener('pointerdown', clear, options);
  window.addEventListener('pointercancel', clear, options);
  window.addEventListener('pointerup', (e) => {
    // Some browsers send no click after a long press.
    if (e.pointerId === pointerId) setTimeout(clear, 400);
  }, options);
  window.addEventListener('click', (e) => {
    if (!e.detail || (e.pointerType && e.pointerType !== 'touch')) return;
    // Older browsers send a MouseEvent with no pointer ID.
    if (e.pointerId !== undefined ? e.pointerId !== pointerId : Math.hypot(e.clientX - clientX, e.clientY - clientY) > 10) return;
    clear();
    e.stopPropagation();
    e.preventDefault();
  }, options);
}

/** Long-press, for touch. Scrolling or lifting the finger cancels it; once it fires, the click that lifting makes does not count. */
export function useLongPress(onPress: (e: PointerEvent) => void, ms = 420) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const cancel = () => {
    clearTimeout(timer.current);
    start.current = null;
  };
  return {
    onPointerDown: (e: PointerEvent & { longPressTaken?: boolean }) => {
      // A reaction pill sits inside a message: the innermost long-press is the one meant.
      if (e.pointerType !== 'touch' || e.longPressTaken) return;
      e.longPressTaken = true;
      // A second finger while the first is still held: a pinch (ui/PictureSwitch.tsx), not a long press.
      if (start.current) return cancel();
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => {
        start.current = null;
        guardLift(e);
        haptic(10);
        onPress(e);
      }, ms);
    },
    onPointerMove: (e: PointerEvent) => {
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (e: Event) => {
      if (matchMedia('(pointer: coarse)').matches) e.preventDefault();
    },
  };
}
