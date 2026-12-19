import type * as P from '@dither-chat/protocol';

/**
 * How your own message's send origin is marked in a chat timeline:
 * - `head-switch`: first official-app turn after dither-chat (or a new day / network) — quiet `· <Net> app`
 * - `head-whisper`: consecutive official-app turn on the same network — faint glyph alone
 * - `inline-platform`: mid-burst switch to the official app inside a single-avatar grouped run
 * - `inline-dither`: mid-burst switch back to dither-chat inside a single-avatar grouped run
 */
export type OriginCue = 'head-switch' | 'head-whisper' | 'inline-platform' | 'inline-dither';

interface OriginTracker {
  /** Last network on which your own message was sent from the platform's own app; null when back on dither-chat or reset. */
  lastAppNet: P.Network | null;
}

export function createOriginTracker(): OriginTracker {
  return { lastAppNet: null };
}

/** Reset between days or stream thread headers so a new section names the app again instead of whispering. */
export function resetOriginTracker(tr: OriginTracker): void {
  tr.lastAppNet = null;
}

/** Compute the origin cue for one rendered message and advance `tr`. */
export function nextOriginCue(
  tr: OriginTracker,
  m: Pick<P.MessageView, 'network' | 'kind' | 'sentFrom' | 'mail'>,
  opts: { self: boolean; grouped: boolean; prevInGroup?: Pick<P.MessageView, 'sentFrom'> | null },
): OriginCue | undefined {
  if (!opts.self || m.mail || m.kind === 'system' || m.kind === 'call') return undefined;
  const fromApp = m.sentFrom === 'platform';
  let cue: OriginCue | undefined;
  if (opts.grouped) {
    const prevFromApp = opts.prevInGroup?.sentFrom === 'platform';
    if (!prevFromApp && fromApp) cue = 'inline-platform';
    else if (prevFromApp && !fromApp) cue = 'inline-dither';
  } else if (fromApp) {
    cue = tr.lastAppNet === m.network ? 'head-whisper' : 'head-switch';
  }
  tr.lastAppNet = fromApp ? m.network : null;
  return cue;
}
