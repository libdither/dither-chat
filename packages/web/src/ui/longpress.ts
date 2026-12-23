/**
 * A long-press for touch, on its own (not in ui/Reactions.tsx), so the context menu and the feed can use it without
 * importing the reactions (docs/testing.md "Import cycles").
 */
import { useRef } from 'preact/hooks';
import { haptic } from '../phone.ts';

/** A sheet can replace the pressed node before pointerup, so catch the lift on the window.
 * A slow lift must still be guarded, and the next tap may be in exactly the same place. */
function guardLift({ pointerId, clientX, clientY, view }: PointerEvent) {
  // A press in a framed email releases in that frame's window.
  const win = view ?? window;
  const guard = new AbortController();
  const options = { capture: true, signal: guard.signal };
  const clear = () => guard.abort();
  win.addEventListener('pointerdown', clear, options);
  win.addEventListener('pointercancel', clear, options);
  win.addEventListener('pointerup', (e) => {
    // Some browsers send no click after a long press.
    if (e.pointerId === pointerId) setTimeout(clear, 400);
  }, options);
  win.addEventListener('click', (e) => {
    if (!e.detail || (e.pointerType && e.pointerType !== 'touch')) return;
    // Older browsers send a MouseEvent with no pointer ID.
    if (e.pointerId !== undefined ? e.pointerId !== pointerId : Math.hypot(e.clientX - clientX, e.clientY - clientY) > 10) return;
    clear();
    e.stopPropagation();
    e.preventDefault();
  }, options);
}

/** Long-press, for touch. Scrolling or lifting the finger cancels it; once it fires, the click that lifting makes does not count. */
export function useLongPress(onPress: (e: PointerEvent) => void, ms?: number) {
  return longPress(onPress, ms, useRef<PressState>({}).current);
}

interface PressState {
  timer?: ReturnType<typeof setTimeout>;
  start?: { x: number; y: number };
}

/** The same gesture on a document hosted outside the component tree. */
export function longPress(onPress: (e: PointerEvent) => void, ms = 420, state: PressState = {}) {
  const cancel = () => {
    clearTimeout(state.timer);
    state.start = undefined;
  };
  return {
    onPointerDown: (e: PointerEvent & { longPressTaken?: boolean }) => {
      // A reaction pill sits inside a message: the innermost long-press is the one meant.
      if (e.pointerType !== 'touch' || e.longPressTaken) return;
      e.longPressTaken = true;
      // A second finger while the first is still held: a pinch (ui/PictureSwitch.tsx), not a long press.
      if (state.start) return cancel();
      state.start = { x: e.clientX, y: e.clientY };
      state.timer = setTimeout(() => {
        state.start = undefined;
        guardLift(e);
        haptic(10);
        onPress(e);
      }, ms);
    },
    onPointerMove: (e: PointerEvent) => {
      if (state.start && Math.hypot(e.clientX - state.start.x, e.clientY - state.start.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (e: Event) => {
      if (matchMedia('(pointer: coarse)').matches) e.preventDefault();
    },
  };
}
