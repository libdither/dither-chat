/**
 * Which rows of the emoji picker's grid are drawn (ui/Reactions.tsx EmojiGrid, docs/reactions.md "Only the rows near
 * view"). Pure arithmetic: every cell is the same size, so a category's height, and where each row is, are known
 * without drawing it.
 */

/** The narrowest a cell gets, as in the search results' grid (.ep-grid). */
const CELL = 42;
/** Drawn beyond each edge of what is in view, in px: what a fling can cross before the page answers it. */
const OVERSCAN = 400;
/** Rows come and go this many at a time, so most scroll events change nothing. */
const STEP = 4;

export interface GridShape {
  cols: number;
  /** A row's height, whole px, so that rows never drift from where they are worked out to be. */
  size: number;
}

/** Rows `from` up to, not including, `to`. */
export type Run = [from: number, to: number];

export interface GridPart {
  /** Its heading's height. */
  head: number;
  /** How many emoji it shows: none when folded. */
  count: number;
}

/** Where the keyboard is: an emoji's place in its part, or -1 on the part's heading. */
interface GridFocus {
  part: number;
  item: number;
}

export function gridShape(width: number): GridShape {
  const cols = Math.max(1, Math.floor(width / CELL));
  return { cols, size: Math.max(1, Math.round(width / cols)) };
}

export const rowsOf = (count: number, cols: number) => Math.ceil(count / cols);

/** In order, with those that touch or overlap made one. */
function joined(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const [from, to] of runs.sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/**
 * Where each part starts, and the rows of it to draw: those in view and near it, and those Tab can go to next from
 * outside it. That is the row with the focus and its neighbours, however far it was scrolled away, and the very last
 * row, which Shift+Tab comes back into from after the grid. (Tab comes in by the first heading, always drawn.)
 */
export function gridWindow(parts: GridPart[], { cols, size }: GridShape, scrollTop: number, view: number, focus: GridFocus | null = null): { tops: number[]; runs: Run[][] } {
  const tops: number[] = [];
  const runs: Run[][] = [];
  let y = 0;
  for (const { head, count } of parts) {
    tops.push(y);
    y += head;
    const rows = rowsOf(count, cols);
    const from = Math.max(0, Math.floor((scrollTop - OVERSCAN - y) / size / STEP) * STEP);
    const to = Math.min(rows, Math.ceil((scrollTop + view + OVERSCAN - y) / size / STEP) * STEP);
    runs.push(from < to ? [[from, to]] : []);
    y += rows * size;
  }
  const keep = (part: number, from: number, to: number) => {
    const rows = rowsOf(parts[part].count, cols);
    from = Math.max(0, from);
    to = Math.min(rows, to);
    if (from < to) runs[part] = joined([...runs[part], [from, to]]);
  };
  const lastRow = (before: number) => {
    let p = before - 1;
    while (p >= 0 && !parts[p].count) p--;
    if (p >= 0) keep(p, rowsOf(parts[p].count, cols) - 1, Infinity);
  };
  lastRow(parts.length);
  if (focus && parts[focus.part]) {
    if (focus.item < 0) {
      keep(focus.part, 0, 1);
      lastRow(focus.part);
    } else {
      const row = Math.floor(focus.item / cols);
      keep(focus.part, row - 1, row + 2);
    }
  }
  return { tops, runs };
}
