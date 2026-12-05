import { expect, test } from 'bun:test';
import { canZoomIn, canZoomOut, retryImageUrl, shouldDismissBackdrop, zoomPercent } from '../src/ui/viewer-helpers.ts';
import { downloadName, playError, seekKeyTarget } from '../src/ui/video-helpers.ts';

test('retryImageUrl leaves initial load, data, and blob URLs intact and cache-busts retries cleanly', () => {
  expect(retryImageUrl('/media/sig/abc', 0)).toBe('/media/sig/abc');
  expect(retryImageUrl('/media/sig/abc', 1)).toBe('/media/sig/abc?_retry=1');
  expect(retryImageUrl('/media/sig/abc?a=1', 2)).toBe('/media/sig/abc?a=1&_retry=2');
  expect(retryImageUrl('/media/sig/abc?_retry=1&a=1#top', 3)).toBe('/media/sig/abc?a=1&_retry=3#top');
  expect(retryImageUrl('data:image/png;base64,AAAA', 2)).toBe('data:image/png;base64,AAAA');
  expect(retryImageUrl('blob:https://example.org/123', 2)).toBe('blob:https://example.org/123');
});

test('shouldDismissBackdrop allows unzoomed touch/pen backdrop taps and blocks pinch, pan, double-tap, and zoomed taps', () => {
  const base = { moved: false, pinched: false, canceled: false, onImage: false, pointerType: 'touch', scale: 1, isDoubleTap: false };
  expect(shouldDismissBackdrop(base)).toBe(true);
  expect(shouldDismissBackdrop({ ...base, pointerType: 'pen' })).toBe(true);
  expect(shouldDismissBackdrop({ ...base, pointerType: 'mouse' })).toBe(true);
  // Touch/pen while zoomed in should not dismiss on accidental edge taps.
  expect(shouldDismissBackdrop({ ...base, scale: 1.5 })).toBe(false);
  expect(shouldDismissBackdrop({ ...base, pointerType: 'pen', scale: 2 })).toBe(false);
  // Mouse backdrop clicks still dismiss outside the image.
  expect(shouldDismissBackdrop({ ...base, pointerType: 'mouse', scale: 2 })).toBe(true);
  // Never dismiss during drag, pinch, cancel, double-tap, or taps on the image itself.
  expect(shouldDismissBackdrop({ ...base, moved: true })).toBe(false);
  expect(shouldDismissBackdrop({ ...base, pinched: true })).toBe(false);
  expect(shouldDismissBackdrop({ ...base, canceled: true })).toBe(false);
  expect(shouldDismissBackdrop({ ...base, onImage: true })).toBe(false);
  expect(shouldDismissBackdrop({ ...base, isDoubleTap: true })).toBe(false);
});

test('zoomPercent and zoom bounds helpers report accurate button states', () => {
  expect(zoomPercent(1)).toBe(100);
  expect(zoomPercent(1.5)).toBe(150);
  expect(zoomPercent(2.25)).toBe(225);
  expect(canZoomOut(1)).toBe(false);
  expect(canZoomOut(1.01)).toBe(false);
  expect(canZoomOut(1.5)).toBe(true);
  expect(canZoomIn(1, 5)).toBe(true);
  expect(canZoomIn(4.995, 5)).toBe(false);
  expect(canZoomIn(5, 5)).toBe(false);
});

test('seekKeyTarget handles ArrowLeft, ArrowRight, Home, and End with clamping', () => {
  expect(seekKeyTarget('ArrowLeft', 12, 60)).toBe(7);
  expect(seekKeyTarget('ArrowLeft', 2, 60)).toBe(0);
  expect(seekKeyTarget('ArrowRight', 12, 60)).toBe(17);
  expect(seekKeyTarget('ArrowRight', 58, 60)).toBe(60);
  expect(seekKeyTarget('Home', 25, 60)).toBe(0);
  expect(seekKeyTarget('End', 25, 60)).toBe(60);
  expect(seekKeyTarget('ArrowUp', 25, 60)).toBeNull();
  expect(seekKeyTarget('ArrowRight', 0, 0)).toBeNull();
  expect(seekKeyTarget('End', 0, Number.NaN)).toBeNull();
});

test('playError classifies AbortError, NotAllowedError, NotSupportedError, and generic failures', () => {
  expect(playError({ name: 'AbortError' })).toBeNull();
  expect(playError({ name: 'NotAllowedError' }, true)).toEqual({
    message: 'Autoplay was blocked. Press play to start.',
    fatal: false,
  });
  expect(playError({ name: 'NotAllowedError' }, false)).toEqual({
    message: 'Playback was blocked by the browser.',
    fatal: false,
  });
  expect(playError({ name: 'NotSupportedError' })).toEqual({
    message: "This video format isn't supported here.",
    fatal: true,
  });
  expect(playError(new Error('decode failed'))).toEqual({
    message: "This video can't be played here.",
    fatal: true,
  });
});

test('downloadName falls back to video when name is missing', () => {
  expect(downloadName('clip.webm')).toBe('clip.webm');
  expect(downloadName('')).toBe('video');
  expect(downloadName(null)).toBe('video');
  expect(downloadName(undefined)).toBe('video');
});
