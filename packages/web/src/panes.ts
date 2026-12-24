/**
 * How wide the list and the details panel are on a computer: dragged by their edges (ui/PaneEdge.tsx), kept per
 * device. Absent: the stylesheet's width (--sidebar-w, --details-w). docs/desktop.md "Panel widths".
 */
import { signal } from '@preact/signals';

export type Pane = 'sidebar' | 'details';
type PaneWidths = Partial<Record<Pane, number>>;

/** The stylesheet's widths, which a double-click on an edge goes back to. */
const PANE_DEFAULT: Record<Pane, number> = { sidebar: 332, details: 320 };
const PANE_MIN: Record<Pane, number> = { sidebar: 220, details: 260 };
const PANE_MAX: Record<Pane, number> = { sidebar: 640, details: 640 };
/** Room reserved for a conversation before the sidebar hits its own minimum. */
export const CENTER_MIN = 380;
const RAIL = 72;
/** Half of a 1280px screen still fits two panes, with a 348px conversation and the list at minimum. */
const SPLIT_MIN = 640;
/** At or below this the details slide over the page (layout.css), so they take no room from the list. */
const OVERLAY_AT = 1100;
export const windowWidth = signal(typeof innerWidth === 'number' ? innerWidth : 1280);
if (typeof addEventListener === 'function') addEventListener('resize', () => (windowWidth.value = innerWidth));
export const fitsSplit = () => windowWidth.value >= SPLIT_MIN;

/**
 * The width a pane may have in a window `windowW` wide, beside `other` (the other pane's width, 0 when it is not open).
 * The pane's own bounds win over the conversation's room, so a narrow window keeps a usable list.
 */
export function clampPane(pane: Pane, w: number, windowW: number, other: number): number {
  const overlay = windowW <= OVERLAY_AT;
  const room = windowW - RAIL - CENTER_MIN - (overlay ? 0 : other);
  const bounded = Math.max(PANE_MIN[pane], Math.min(PANE_MAX[pane], w));
  if (overlay && pane === 'details') return Math.round(Math.min(bounded, Math.floor(windowW * 0.9)));
  return Math.round(Math.min(bounded, Math.max(PANE_MIN[pane], room)));
}

/** Resolve stored and default widths together. A temporary squeeze never changes the user's choices. */
export function fitPanes(width: number, kept: PaneWidths, detailsOpen: boolean) {
  const details = kept.details ?? PANE_DEFAULT.details;
  const sidebar = clampPane('sidebar', kept.sidebar ?? PANE_DEFAULT.sidebar, width, detailsOpen ? details : 0);
  return {
    sidebar,
    details: clampPane('details', details, width, sidebar),
  };
}

const KEY = 'dither-chat:panes';
function stored(): PaneWidths {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    const out: PaneWidths = {};
    for (const p of ['sidebar', 'details'] as Pane[]) if (typeof v?.[p] === 'number' && v[p] > 0) out[p] = v[p];
    return out;
  } catch {
    return {};
  }
}
export const paneWidths = signal<PaneWidths>(typeof localStorage === 'undefined' ? {} : stored());

/** Keep a width, or forget it (null) to go back to the stylesheet's. */
export function setPaneWidth(pane: Pane, w: number | null) {
  const next = { ...paneWidths.value };
  if (w == null) delete next[pane];
  else next[pane] = w;
  paneWidths.value = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
}
