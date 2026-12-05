/** A bottom sheet with a grabber: drag it down, tap outside it, press Escape or back, and it goes. */
import { createPortal, type ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { slideAway, useLayer, useSheetDrag } from '../phone.ts';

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

export function Sheet({ onClose, label, class: cls, tall, children }: { onClose: () => void; label: string; class?: string; tall?: boolean; children: ComponentChildren }) {
  const panel = useRef<HTMLDivElement>(null);
  const gone = useRef(false);
  const mounted = useRef(true);
  const before = useRef<HTMLElement | null>(typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null);
  useLayoutEffect(() => {
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
      const prev = before.current;
      if (prev && prev !== document.body && prev.isConnected && (!document.activeElement || document.activeElement === document.body || el?.contains(document.activeElement))) {
        prev.focus({ preventScroll: true });
      }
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
  useLayer(dismiss);
  useSheetDrag(panel, () => {
    gone.current = true;
    onClose();
  });
  useLayoutEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), dismissRef.current());
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  // On the body, so nothing it sits in (a message, a sliding card) can clip it or pin it.
  return createPortal(
    <div class="sheet-layer" onPointerDown={guard.current.onPointerDown} onPointerCancel={guard.current.onPointerCancel} onClick={guard.current.onClick}>
      <div class={`sheet ${tall ? 'tall' : ''} ${cls ?? ''}`} ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <div class="sheet-grip" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body,
  );
}
