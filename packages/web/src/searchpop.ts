/**
 * Horizontal placement for a search filter chip's popover inside `.search-chips`: left-aligned to the clicked chip (or
 * right-aligned for Sort), clamped within the bar's horizontal padding so it never overflows.
 */
export function chipPopLeft(o: {
  chipLeft: number;
  chipRight: number;
  barWidth: number;
  popWidth: number;
  pad?: number;
  alignRight?: boolean;
}): number {
  const pad = o.pad ?? 16;
  const max = Math.max(pad, o.barWidth - pad - o.popWidth);
  const want = o.alignRight ? o.chipRight - o.popWidth : o.chipLeft;
  return Math.round(Math.max(pad, Math.min(want, max)));
}
