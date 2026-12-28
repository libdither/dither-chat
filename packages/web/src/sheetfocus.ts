/**
 * Whose the focus is while a sheet is up, and after it (ui/Sheet.tsx, docs/phone.md "The keyboard and sheets"). On a phone
 * focus is the keyboard: moving it off a field puts the keyboard away, and giving it back brings the keyboard up again.
 * So a sheet of quick actions leaves the field alone while the keyboard is up, and any other sheet gives the focus back
 * only when the keyboard was up as it opened and nobody has put it away since.
 */
import { coarsePointer, keyboardPutAway, keyboardShown, roomOverKeyboard, typesIn } from './phone.ts';

export interface FocusClaim {
  /** The field keeps the focus, and its keyboard, under the sheet. */
  keeping: boolean;
  /** The keyboard went while the field kept the focus: the sheet has it from here, for good. */
  take(panel: HTMLElement): void;
  /** The sheet closed. */
  release(panel: HTMLElement | null): void;
}

/** What had the focus, handed from a sheet that closes to the one it opens (passFocusOn). */
type Origin = { el: HTMLElement | null; keyboard: boolean; putAway: number };
let passing = false;
let handed: Origin | null = null;
/** Origins the next sheet already has. */
const passed = new WeakSet<Origin>();
/** Each open sheet's origin, so one opened from another that is gone when it closes goes back past it. */
const origins = new WeakMap<Element, Origin>();

/**
 * Said just before a sheet closes to open another in its place: the focus goes to that one, not to the field and off it
 * again, which would send the keyboard up and down in between.
 */
export function passFocusOn() {
  passing = true;
}

/** Called as a sheet is first drawn, before anything in it takes the focus. `keep`: quick actions, which can sit over the keyboard. */
export function claimFocus(keep: boolean): FocusClaim {
  const active = document.activeElement as HTMLElement | null;
  const here = active && active !== document.body ? active : null;
  const from = here?.closest('.sheet');
  // From a sheet on its way out (either may be drawn first), that sheet's origin; else what has the focus now.
  const leaving = passing && from ? origins.get(from) : undefined;
  if (leaving) passed.add(leaving);
  const origin: Origin = leaving ?? (!here && handed ? handed : { el: here, keyboard: keyboardShown(), putAway: keyboardPutAway.peek() });
  handed = null;
  let mine: HTMLElement | null = null;
  const claim: FocusClaim = {
    keeping: keep && typesIn(origin.el) && origin.el === here && roomOverKeyboard(),
    take(panel) {
      claim.keeping = false;
      mine = panel;
      origins.set(panel, origin);
      if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    },
    release(panel) {
      const pass = passing;
      passing = false;
      if (claim.keeping || !mine) return;
      const now = document.activeElement;
      if (now && now !== document.body && !panel?.contains(now)) return;
      if (pass) {
        if (passed.has(origin)) return;
        handed = origin;
        // Whatever was to open did not, by the next tap.
        document.addEventListener('pointerdown', () => (handed = null), { capture: true, once: true });
        return;
      }
      const el = origin.el;
      if (!el?.isConnected) return;
      if (typesIn(el) && coarsePointer.peek() && (!origin.keyboard || keyboardPutAway.peek() !== origin.putAway)) return;
      el.focus({ preventScroll: true });
    },
  };
  return claim;
}
