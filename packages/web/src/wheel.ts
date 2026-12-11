/**
 * Pure detent math and frozen-geometry layout for the unified rolling-drum / stationary-expanded-popup selector
 * (`ui/kit/Picker.tsx` and `pictures.ts`). Framework-free leaf module so startup and lazy chunks can share it cleanly.
 */

/** How far past either end a non-wrapping drag/wheel can be pulled before stopping. */
export const SLIDE_GIVE = 0.35;

/** Edge padding inside the clamping viewport or container. */
export const WHEEL_PAD_EDGE = 6;

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/**
 * Sticky detent curve for a continuous scrub position `raw` across indices `0..last`.
 * Near each integer index it resists small jitter; past halfway it releases toward the next index.
 * Past either end it yields up to `SLIDE_GIVE` and springs back on release.
 */
export function slidePosition(raw: number, last: number): number {
  if (last <= 0) return clamp(raw, -SLIDE_GIVE, SLIDE_GIVE);
  const r = clamp(raw, -SLIDE_GIVE, last + SLIDE_GIVE);
  if (r <= 0 || r >= last) return r;
  const n = Math.floor(r);
  const x = r - n;
  return n + x - (0.85 * Math.sin(2 * Math.PI * x)) / (2 * Math.PI);
}

/** Sticky detent curve without end-stops, for cyclically wrapping wheels (e.g. hours 23 -> 00). */
export function slidePositionWrapped(raw: number): number {
  const n = Math.floor(raw);
  const x = raw - n;
  return n + x - (0.85 * Math.sin(2 * Math.PI * x)) / (2 * Math.PI);
}

/** Nearest clamped integer index in `0..last` when a scrub is released. */
export function settleIndex(g: number, last: number): number {
  if (last <= 0) return 0;
  return clamp(Math.round(g), 0, last);
}

/** Nearest settled index plus cyclic wrap delta when `wrap` is true. */
export function settleIndexWithWrap(g: number, count: number, wrap: boolean): { index: number; wraps: number } {
  if (count <= 0) return { index: -1, wraps: 0 };
  const rounded = Math.round(g);
  if (wrap) return { index: ((rounded % count) + count) % count, wraps: Math.floor(rounded / count) };
  return { index: clamp(rounded, 0, count - 1), wraps: 0 };
}

export interface WheelAnchor {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WheelBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface DrumGeo {
  rowsUp: number;
  rowsDown: number;
  availUp: number;
  availDown: number;
  innerPadY: number;
  left: number;
  width: number;
}

/**
 * Frozen drum capacity computed once on scrub start:
 * allocates up to 1 row above + 1 row below (3 rows total), borrowing up to 2 rows on the free side
 * when pinned against a top or bottom edge so the drum never clips outside `bounds`.
 */
export function computeDrumGeo(anchor: WheelAnchor, rowH: number, bounds: WheelBounds, padEdge = WHEEL_PAD_EDGE): DrumGeo {
  const safeRowH = Math.max(1, rowH);
  const availUp = Math.max(0, Math.floor(anchor.top - (bounds.top + padEdge)));
  const availDown = Math.max(0, Math.floor(bounds.bottom - padEdge - (anchor.top + anchor.height)));
  const capUp = Math.floor(availUp / safeRowH);
  const capDown = Math.floor(availDown / safeRowH);
  let rowsUp = Math.min(1, capUp);
  let rowsDown = Math.min(1, capDown);
  if (rowsUp === 0) rowsDown = Math.min(2, capDown);
  else if (rowsDown === 0) rowsUp = Math.min(2, capUp);
  const maxW = Math.max(40, bounds.right - bounds.left - padEdge * 2);
  const width = Math.min(anchor.width, maxW);
  const left = clamp(anchor.left, bounds.left + padEdge, Math.max(bounds.left + padEdge, bounds.right - padEdge - width));
  const innerPadY = Math.max(0, (anchor.height - 2 - safeRowH) / 2);
  return { rowsUp, rowsDown, availUp, availDown, innerPadY, left, width };
}

interface DrumFrame {
  top: number;
  height: number;
  reelTop: number;
  slotTop: number;
  gVis: number;
}

/**
 * Computes the rolling-drum box and reel offset for continuous position `g` and open progress `openK` in `[0, 1]`.
 * Never reveals blank rows past `0` or `last` (when `!wrap`), and keeps the active row locked at the chip's exact Y.
 */
export function computeDrumFrame(
  anchor: WheelAnchor,
  geo: DrumGeo,
  g: number,
  last: number,
  rowH: number,
  openK: number,
  wrap = false,
): DrumFrame {
  const k = clamp(openK, 0, 1);
  const upRows = wrap ? geo.rowsUp : clamp(g, 0, geo.rowsUp);
  const downRows = wrap ? geo.rowsDown : clamp(last - g, 0, geo.rowsDown);
  const uPx = k * upRows * rowH;
  const dPx = k * downRows * rowH;
  // Keep elastic end-stop tug subtle (~28%) so the label stays cleanly inside the active slot pill.
  const gVis = wrap ? g : g < 0 ? g * 0.28 : g > last ? last + (g - last) * 0.28 : g;
  return {
    top: anchor.top - uPx,
    height: anchor.height + uPx + dPx,
    slotTop: geo.innerPadY + uPx,
    reelTop: geo.innerPadY + uPx - gVis * rowH,
    gVis,
  };
}

export interface StationaryMenuGeo {
  left: number;
  width: number;
  targetTop: number;
  targetH: number;
  fullH: number;
  innerPadY: number;
  scrollable: boolean;
  initScroll: number;
}

/**
 * Frozen stationary-popup geometry computed once when the chip is clicked open:
 * prefers aligning `openRowTop` directly over the chip, clamps cleanly into `bounds`
 * (opening purely downward/upward when edge-pinned), and enables internal scrolling when taller than available space.
 */
export function computeStationaryMenuGeo(
  anchor: WheelAnchor,
  openRowTop: number,
  rowH: number,
  totalContentH: number,
  bounds: WheelBounds,
  padEdge = WHEEL_PAD_EDGE,
  minWidth = 0,
): StationaryMenuGeo {
  const innerPadY = Math.max(0, (anchor.height - 2 - rowH) / 2);
  const fullH = Math.max(anchor.height, totalContentH + innerPadY * 2 + 2);
  const maxAvailH = Math.max(anchor.height, bounds.bottom - bounds.top - padEdge * 2);
  const targetH = Math.min(fullH, maxAvailH);
  const scrollable = targetH < fullH - 1;
  const idealTop = anchor.top - openRowTop;
  const minTop = bounds.top + padEdge;
  const maxTop = Math.max(minTop, bounds.bottom - padEdge - targetH);
  const targetTop = clamp(idealTop, minTop, maxTop);
  const initScroll = scrollable ? clamp(targetTop + openRowTop - anchor.top, 0, Math.max(0, fullH - targetH)) : 0;
  const maxW = Math.max(40, bounds.right - bounds.left - padEdge * 2);
  const width = Math.min(Math.max(anchor.width, minWidth), maxW);
  const left = clamp(anchor.left, bounds.left + padEdge, Math.max(bounds.left + padEdge, bounds.right - padEdge - width));
  return { left, width, targetTop, targetH, fullH, innerPadY, scrollable, initScroll };
}
