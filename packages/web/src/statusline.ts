/**
 * The words beside "Inbox" (ui/InboxStatus.tsx, docs/sync.md "What the inbox says"), worked out from the connection
 * and update state at one moment: pure, for statusline.test.ts.
 */
import { clock } from './format.ts';
import type { LinkPhase } from './reconnect.ts';
import { formatSwitchEta, formatSwitchTook, switchProgress, UPDATE_DONE_MS, type UpdatePhase } from './update.ts';

/** A wait shorter than this shows nothing (as Loader.tsx's LOADING_DELAY_MS). */
const QUIET_MS = 180;
/** How long a finished catch-up's line stays; longer after a restart or a new version, which the user may be waiting on. */
const DONE_MS = 1600;
const DONE_AFTER_MS = 3200;

export interface StatusLine {
  icon: 'turn' | 'offline' | 'done' | 'update';
  /** Present for gradual hub-link phases so InboxStatus keeps one orb mounted as color warms. */
  linkPhase?: Exclude<LinkPhase, 'quiet'>;
  title: string;
  more?: string;
  /** Said before `more` where there is room: since when (styles.css drops it in a narrow header). */
  aside?: string;
  /** A tap acts on this line (tries the hub while offline/connecting, or opens the update popover). */
  tap?: boolean;
  /** Which action a tap runs; defaults to trying the hub when `tap` is true. */
  action?: 'offline' | 'update';
  amber?: boolean;
  accent?: boolean;
  /** 0..1 progress bar along the bottom edge while switching versions. */
  progress?: number;
}

export interface UpdateStatusInput {
  phase: UpdatePhase;
  usualMs: number | null;
  startedAt: number | null;
  stalled: boolean;
  waitingBusy: boolean;
  lastDurationMs: number | null;
  doneAt: number | null;
}

export interface StatusInput {
  now: number;
  connected: boolean;
  offline: boolean;
  /** Gradual link phase (reconnect.ts); falls back to `offline` when omitted. */
  linkPhase?: LinkPhase;
  /** Whether this page has connected to the hub before ("Connecting…" vs "Reconnecting…"). */
  everConnected?: boolean;
  catching: number | null;
  caught: { at: number; took: number; fresh: number; after?: 'updated' | 'restarted' | 'app'; shown?: boolean } | null;
  restarting: { at: number; usualMs?: number } | null;
  nextTry: number | null;
  from: { at: number; saved: boolean } | null;
  update?: UpdateStatusInput | null;
}

const secs = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;
const isSwitching = (u: UpdateStatusInput | null | undefined): boolean =>
  !!u && (u.phase === 'activating' || u.phase === 'reloading' || u.phase === 'finishing');
const phaseOf = (s: Pick<StatusInput, 'linkPhase' | 'offline'>): LinkPhase => s.linkPhase ?? (s.offline ? 'offline' : 'quiet');

/** The line for this moment, or null for none. */
export function statusLine(s: StatusInput): StatusLine | null {
  const r = s.restarting;
  if (r) {
    if (s.connected && s.catching !== null) return { icon: 'turn', title: 'Catching up…', more: 'hub restarted' };
    const gone = s.now - r.at;
    const left = r.usualMs !== undefined ? r.usualMs - gone : null;
    const more = left === null ? secs(gone) : left >= 1000 ? `back in about ${secs(left)}` : `${secs(gone)} · longer than usual`;
    return { icon: 'turn', title: 'Hub restarting', more };
  }
  const phase = phaseOf(s);
  if (phase === 'offline') {
    const aside = s.from ? `${s.from.saved ? 'saved' : 'since'} ${clock(s.from.at)}` : undefined;
    const more = s.nextTry !== null ? `next try ${secs(s.nextTry - s.now)}` : 'trying…';
    return { icon: 'offline', linkPhase: 'offline', title: 'Offline', aside, more, tap: true, action: 'offline', amber: true };
  }
  if (phase === 'slow') {
    const aside = s.from ? `${s.from.saved ? 'saved' : 'since'} ${clock(s.from.at)}` : undefined;
    const more = s.nextTry !== null ? `next try ${secs(s.nextTry - s.now)}` : 'trying…';
    return { icon: 'turn', linkPhase: 'slow', title: 'Still connecting…', aside, more, tap: true, action: 'offline', amber: true };
  }
  if (phase === 'connecting') {
    const title = s.everConnected === false || s.from?.saved ? 'Connecting…' : 'Reconnecting…';
    const more = s.nextTry !== null ? `next try ${secs(s.nextTry - s.now)}` : undefined;
    return { icon: 'turn', linkPhase: 'connecting', title, ...(more ? { more } : {}), tap: true, action: 'offline', accent: true };
  }
  const u = s.update;
  if (u && isSwitching(u)) {
    const elapsed = u.startedAt !== null ? Math.max(0, s.now - u.startedAt) : 0;
    const eta = formatSwitchEta(u.usualMs);
    const title =
      u.phase === 'reloading'
        ? 'Reloading…'
        : u.phase === 'finishing'
          ? 'Finishing update…'
          : u.stalled
            ? 'Update taking longer'
            : 'Switching version…';
    let more: string | undefined;
    if (u.stalled) more = `${secs(elapsed)} · tap to reload`;
    else if (u.usualMs !== null && elapsed > u.usualMs + 1000) more = `${secs(elapsed)} · usually ${eta}`;
    else if (eta) more = eta;
    else if (elapsed >= 1000) more = secs(elapsed);
    return {
      icon: 'turn',
      title,
      more,
      tap: true,
      action: 'update',
      accent: !u.stalled,
      amber: u.stalled,
      progress: switchProgress(elapsed, u.usualMs, u.phase),
    };
  }
  if (s.catching !== null && s.now - s.catching >= QUIET_MS) return { icon: 'turn', title: 'Catching up…' };
  if (u?.phase === 'ready') {
    const eta = formatSwitchEta(u.usualMs);
    const more = eta ? (u.waitingBusy ? `${eta} · waiting` : eta) : u.waitingBusy ? 'waiting' : 'ready';
    return { icon: 'update', title: 'New version', more, tap: true, action: 'update', accent: true };
  }
  if (u?.phase === 'done' && u.doneAt !== null && s.now - u.doneAt < UPDATE_DONE_MS) {
    const took = u.lastDurationMs !== null ? formatSwitchTook(u.lastDurationMs) : null;
    const more = took ? (s.catching === null ? `${took} · up to date` : took) : 'up to date';
    return { icon: 'done', title: 'New version', more };
  }
  const c = s.caught;
  if (c && (c.took >= QUIET_MS || c.after || c.shown) && s.now - c.at < (c.after ? DONE_AFTER_MS : DONE_MS)) {
    if (c.after === 'updated') return { icon: 'done', title: 'Hub updated', more: 'up to date' };
    if (c.after === 'restarted') return { icon: 'done', title: 'Hub restarted', more: 'up to date' };
    if (c.after === 'app') return { icon: 'done', title: 'New version', more: 'up to date' };
    return c.fresh ? { icon: 'done', title: `${c.fresh} new`, more: 'up to date' } : { icon: 'done', title: 'Up to date' };
  }
  return null;
}

/** Whether a line can show now or soon, so the clock keeps ticking: no timer at all while all is well. */
export const statusLive = (s: StatusInput) =>
  s.restarting !== null ||
  phaseOf(s) !== 'quiet' ||
  isSwitching(s.update) ||
  (s.update?.phase === 'done' && s.update.doneAt !== null && s.now - s.update.doneAt < UPDATE_DONE_MS) ||
  s.catching !== null ||
  (s.caught !== null && s.now - s.caught.at < DONE_AFTER_MS);
