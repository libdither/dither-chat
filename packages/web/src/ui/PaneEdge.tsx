/**
 * The edge between the list and the conversation, and between the conversation and the details panel: drag it to
 * make the panel wider or narrower, double-click it to go back to the usual width; arrow keys move it when focused.
 * Widths are kept per device (panes.ts). docs/desktop.md "Panel widths".
 */
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { clampPane, fitPanes, paneWidths, setPaneWidth, windowWidth, type Pane } from '../panes.ts';

const VAR: Record<Pane, string> = { sidebar: '--sidebar-w', details: '--details-w' };

/** Install the same widths the handles and call dock see, before the browser paints. */
export function usePaneWidths(on: boolean, detailsOpen: boolean) {
  const widths = fitPanes(windowWidth.value, paneWidths.value, detailsOpen);
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    for (const pane of ['sidebar', 'details'] as const) {
      if (on) root.setProperty(VAR[pane], `${widths[pane]}px`);
      else root.removeProperty(VAR[pane]);
    }
  }, [on, widths.sidebar, widths.details]);
  return widths;
}

export function PaneEdge({ pane, width, other }: { pane: Pane; width: number; other: number }) {
  const drag = useRef<{ x: number; w: number; id: number; last: number } | null>(null);
  const fit = (w: number) => clampPane(pane, w, windowWidth.value, other);
  const sign = pane === 'sidebar' ? 1 : -1;

  // Gone mid-drag (the panel closed under it): keep where it got to.
  useEffect(
    () => () => {
      if (!drag.current) return;
      document.documentElement.classList.remove('pane-dragging');
      setPaneWidth(pane, drag.current.last);
    },
    [],
  );

  return (
    <div
      class={`pane-edge pane-edge-${pane}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={pane === 'sidebar' ? 'Width of the list' : 'Width of the details'}
      aria-valuenow={width}
      aria-valuemin={fit(0)}
      aria-valuemax={fit(Infinity)}
      tabIndex={0}
      title="Drag to resize · double-click for the usual width"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const w = width;
        drag.current = { x: e.clientX, w, id: e.pointerId, last: w };
        e.currentTarget.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('pane-dragging');
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || e.pointerId !== d.id) return;
        // Straight onto the root while dragging; the signal (and every reader of it) hears once, at the end.
        d.last = fit(d.w + sign * (e.clientX - d.x));
        document.documentElement.style.setProperty(VAR[pane], `${d.last}px`);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || e.pointerId !== d.id) return;
        drag.current = null;
        document.documentElement.classList.remove('pane-dragging');
        if (d.last !== d.w) setPaneWidth(pane, d.last);
      }}
      onPointerCancel={() => {
        const d = drag.current;
        drag.current = null;
        document.documentElement.classList.remove('pane-dragging');
        if (d && d.last !== d.w) setPaneWidth(pane, d.last);
      }}
      onDblClick={() => setPaneWidth(pane, null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const by = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
        if (by) {
          e.preventDefault();
          setPaneWidth(pane, fit(width + sign * by));
        } else if (e.key === 'Home') {
          e.preventDefault();
          setPaneWidth(pane, null);
        }
      }}
    />
  );
}
