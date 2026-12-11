/** Pure helpers for the image viewer (Viewer.tsx): retry URLs, zoom state, and backdrop tap dismiss rules. */

/** Returns the image URL for a given load attempt, adding a cache-busting parameter on retries (never on data/blob URLs). */
export function retryImageUrl(url: string, attempt: number): string {
  if (attempt <= 0 || /^(data|blob):/i.test(url)) return url;
  const hashAt = url.indexOf('#');
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt) : '';
  const cleaned = base.replace(/([?&])_retry=\d+(&?)/g, (_, pre: string, post: string) => (pre === '?' && post ? '?' : post ? pre : ''));
  const sep = cleaned.includes('?') ? '&' : '?';
  return `${cleaned}${sep}_retry=${attempt}${hash}`;
}

interface BackdropTap {
  moved: boolean;
  pinched: boolean;
  canceled: boolean;
  onImage: boolean;
  pointerType: string;
  scale: number;
  isDoubleTap: boolean;
}

/**
 * Whether lifting a pointer on the viewer should dismiss it: never after a move, pinch, cancel, double-tap, or a tap
 * on the image itself. On touch/pen, only when unzoomed so tapping near the edge while zoomed never closes by mistake.
 */
export function shouldDismissBackdrop(t: BackdropTap): boolean {
  if (t.moved || t.pinched || t.canceled || t.onImage || t.isDoubleTap) return false;
  return t.pointerType === 'mouse' || t.scale <= 1.01;
}

export const zoomPercent = (scale: number) => Math.round(scale * 100);
export const canZoomOut = (scale: number) => scale > 1.01;
export const canZoomIn = (scale: number, maxScale: number) => scale < maxScale - 0.01;
