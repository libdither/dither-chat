/** Pure helpers for the video player (VideoPlayer.tsx): keyboard seek targets, play() errors, and download names. */

export function seekKeyTarget(key: string, at: number, end: number, step = 5): number | null {
  if (!Number.isFinite(end) || end <= 0) return null;
  if (key === 'ArrowLeft') return Math.max(0, at - step);
  if (key === 'ArrowRight') return Math.min(end, at + step);
  if (key === 'Home') return 0;
  if (key === 'End') return end;
  return null;
}

interface PlayErrorInfo {
  message: string;
  fatal: boolean;
}

/** Classifies a `video.play()` rejection: AbortError is ignored, NotAllowedError is recoverable, codec/other errors fail. */
export function playError(err: unknown, autoPlay = false): PlayErrorInfo | null {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'AbortError') return null;
  if (name === 'NotAllowedError') {
    return {
      message: autoPlay ? 'Autoplay was blocked. Press play to start.' : 'Playback was blocked by the browser.',
      fatal: false,
    };
  }
  if (name === 'NotSupportedError') {
    return { message: "This video format isn't supported here.", fatal: true };
  }
  return { message: "This video can't be played here.", fatal: true };
}

export const downloadName = (name?: string | null) => name || 'video';
