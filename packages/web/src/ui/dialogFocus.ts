import { useEffect } from 'preact/hooks';

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Moves keyboard focus into a modal viewer on mount, wraps Tab while it is the top layer, and restores focus on close. */
export function useDialogFocus(root: { current: HTMLElement | null }, isTop: () => boolean) {
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.current?.focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !root.current || !isTop()) return;
      const list = [...root.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!list.length) {
        e.preventDefault();
        root.current.focus({ preventScroll: true });
        return;
      }
      const cur = document.activeElement as HTMLElement | null;
      const idx = cur ? list.indexOf(cur) : -1;
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          list[list.length - 1]!.focus();
        }
      } else if (idx === -1) {
        e.preventDefault();
        list[0]!.focus();
      } else if (idx === list.length - 1) {
        e.preventDefault();
        list[0]!.focus();
      }
    };
    window.addEventListener('keydown', onTab);
    return () => {
      window.removeEventListener('keydown', onTab);
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);
}
