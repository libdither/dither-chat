/** A bottom sheet with a grabber: drag it down, tap outside it, press Escape or back, and it goes. */
import { createPortal, type ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { keyboardPutAway, slideAway, useLayer, useSheetDrag } from '../phone.ts';
import { claimFocus, type FocusClaim } from '../sheetfocus.ts';

/**
 * Tracks whether a pointer press started on the sheet's backdrop after the sheet mounted.
 * A lingering long-press release over the backdrop has no post-mount pointerdown there and is ignored,
 * while a fresh tap on the backdrop dismisses immediately.
 */
export function backdropGuard(onDismiss: () => void) {
  let armed = false;
  return {
    onPointerDown(e: { target: EventTarget | null; currentTarget: EventTarget | null }) {
      armed = e.target === e.currentTarget;
    },
    onPointerCancel() {
      armed = false;
    },
    onClick(e: { target: EventTarget | null; currentTarget: EventTarget | null }) {
      const ok = armed;
      armed = false;
      if (ok && e.target === e.currentTarget) onDismiss();
    },
  };
}

/**
 * `keepKeyboard`: quick actions. While the keyboard is up they sit over it and the field keeps the focus, so nothing
 * moves; Tab or an arrow goes into the sheet, typing on closes it, and once the keyboard is put away it is a sheet
 * like any other.
 */
export function Sheet({ onClose, label, class: cls, tall, keepKeyboard = false, children }: { onClose: () => void; label: string; class?: string; tall?: boolean; keepKeyboard?: boolean; children: ComponentChildren }) {
  const panel = useRef<HTMLDivElement>(null);
  const gone = useRef(false);
  const mounted = useRef(true);
  // As it is first drawn: a field inside may take the focus before the sheet's own effect runs.
  const claim = useRef<FocusClaim | null>(null);
  if (!claim.current) claim.current = claimFocus(keepKeyboard);
  const [keeping, setKeeping] = useState(claim.current.keeping);
  const take = () => {
    claim.current!.take(panel.current!);
    setKeeping(false);
  };
  useLayoutEffect(() => {
    const el = panel.current!;
    if (!claim.current!.keeping) claim.current!.take(el);
    return () => {
      mounted.current = false;
      claim.current!.release(el);
    };
  }, []);
  const dismiss = () => {
    if (gone.current) return;
    gone.current = true;
    // Taken away before the slide ends (an item picked: it closes the sheet and goes somewhere, which closes every
    // layer, this one again): nothing is left to close, and the close would land on the sheet opened since. A menu
    // opened within 200 ms of a pick in the one before closed itself.
    slideAway(panel.current, () => mounted.current && onClose());
  };
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const guard = useRef<ReturnType<typeof backdropGuard> | null>(null);
  if (!guard.current) guard.current = backdropGuard(() => dismissRef.current());
  useLayer(dismiss, panel);
  useLayoutEffect(() => {
    if (!keeping) return;
    const field = document.activeElement;
    // Android WebView blurs the field just before it sends the held finger's native contextmenu to the
    // newly drawn layer. Return focus in that event, before the keyboard starts to close. A transfer to a
    // real control or an explicit Back still wins.
    const layer = panel.current?.parentElement;
    const nativeMenu = (e: Event) => {
      e.preventDefault();
      if (claim.current?.keeping && document.activeElement === document.body && field instanceof HTMLElement && field.isConnected) field.focus({ preventScroll: true });
    };
    layer?.addEventListener('contextmenu', nativeMenu);
    const start = keyboardPutAway.peek();
    const stop = keyboardPutAway.subscribe((n) => n !== start && take());
    const key = (e: KeyboardEvent) => {
      if (!['Tab', 'ArrowUp', 'ArrowDown'].includes(e.key) || e.isComposing || panel.current?.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      panel.current?.querySelector<HTMLElement>('button:not(:disabled), a[href], input, textarea')?.focus();
    };
    const typed = () => dismissRef.current();
    document.addEventListener('keydown', key, true);
    field?.addEventListener('input', typed);
    return () => {
      stop();
      layer?.removeEventListener('contextmenu', nativeMenu);
      document.removeEventListener('keydown', key, true);
      field?.removeEventListener('input', typed);
    };
  }, [keeping]);
  /**
   * A tap on a button would take the focus off the field, and the keyboard with it; and one on the shade, which the
   * finger of the long press that opened the sheet makes as it lifts, would take it off the sheet.
   */
  const holdFocus = (e: MouseEvent) => {
    if (e.target === e.currentTarget) e.preventDefault();
    if (keeping && !(e.target as Element).closest?.('input, textarea, select, [contenteditable]')) e.preventDefault();
  };
  useSheetDrag(panel, () => {
    gone.current = true;
    onClose();
  });
  // On the body, so nothing it sits in (a message, a sliding card) can clip it or pin it.
  return createPortal(
    <div class="sheet-layer" data-overlay="" onMouseDown={holdFocus} onFocusIn={() => keeping && take()} onPointerDown={guard.current.onPointerDown} onPointerCancel={guard.current.onPointerCancel} onClick={guard.current.onClick}>
      <div class={`sheet ${tall ? 'tall' : ''} ${cls ?? ''}`} ref={panel} role="dialog" aria-modal={!keeping} aria-label={label} tabIndex={-1}>
        <div class="sheet-grip" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body,
  );
}
