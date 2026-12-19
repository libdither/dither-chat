/**
 * What a call shows about itself and its people (docs/calls.md "Who is speaking"), the same on every surface that shows
 * a call (the dock, the call bar, a room, the video window): who counts as speaking once the flicker between words is
 * held out, who to feature, when you are talking into a muted microphone, which one state a person's badge shows, which
 * buttons your role gets, and the call's status line. No app state here, and every clock can be a test's own.
 */
import type * as P from '@dither-chat/protocol';
import { stageRights } from '@dither-chat/protocol';

/** Now, later, and calling off later: the browser's own, or a test's hand-moved clock. */
export interface Clock {
  now(): number;
  after(fn: () => void, ms: number): unknown;
  cancel(handle: any): void;
}

const realClock: Clock = { now: () => Date.now(), after: (fn, ms) => setTimeout(fn, ms), cancel: (h) => clearTimeout(h) };

// ------------------------------------------------------------------ speaking, held

/** How long someone still counts as speaking after the network last said they were. The 180 ms fade after it is CSS's (.speak-ring). */
export const SPEAKING_HOLD_MS = 250;

interface SpeakingHold {
  /** Who the network says is speaking now. On at once; off only once someone has been quiet for the hold. */
  update(raw: Iterable<string>): void;
  /** Who counts as speaking now. */
  readonly on: ReadonlySet<string>;
  /** Everyone off at once (the call ended). */
  clear(): void;
}

/**
 * Voice activity switches off between words, so a mark that follows it blinks several times a second. This holds each
 * person on for `holdMs` after the last word; `onChange` gets a new set whenever who counts changes.
 */
export function speakingHold(onChange: (on: ReadonlySet<string>) => void, holdMs = SPEAKING_HOLD_MS, clock: Clock = realClock): SpeakingHold {
  let on = new Set<string>();
  const leaving = new Map<string, unknown>();
  const set = (next: Set<string>) => {
    on = next;
    onChange(on);
  };
  return {
    get on() {
      return on;
    },
    update(raw) {
      const now = new Set(raw);
      let added: Set<string> | null = null;
      for (const id of now) {
        const t = leaving.get(id);
        if (t !== undefined) {
          clock.cancel(t);
          leaving.delete(id);
        }
        if (!on.has(id)) (added ??= new Set(on)).add(id);
      }
      if (added) set(added);
      for (const id of on) {
        if (now.has(id) || leaving.has(id)) continue;
        leaving.set(
          id,
          clock.after(() => {
            leaving.delete(id);
            const next = new Set(on);
            next.delete(id);
            set(next);
          }, holdMs),
        );
      }
    },
    clear() {
      for (const t of leaving.values()) clock.cancel(t);
      leaving.clear();
      if (on.size) set(new Set());
    },
  };
}

// ------------------------------------------------------------------ who to feature

/** The least time one person stays featured before another takes their place. */
export const FEATURE_KEEP_MS = 1500;
/** How long someone else talks before they take the featured place from whoever has it. */
export const FEATURE_TAKE_MS = 1000;

interface FeaturedPicker {
  /** Who is speaking now (held), and you, who is never featured. */
  update(speaking: Iterable<string>, self?: string | null): void;
  /** Who is featured now: null when nobody else speaks. */
  readonly shown: string | null;
  clear(): void;
}

/**
 * Whose face to feature (the call bar's, the call window's Speaker): the latest person to start talking, never you.
 * While the featured one still talks, someone else takes over only after `takeMs` of talking, and never before the
 * featured one has had `keepMs`, so a quick "yeah" doesn't snatch it. While nobody is featured, or the featured one has
 * gone quiet, the latest to start takes it at once (after the keep). `onChange` gets each new pick.
 */
export function featuredPicker(onChange: (id: string | null) => void, keepMs = FEATURE_KEEP_MS, clock: Clock = realClock, takeMs = FEATURE_TAKE_MS): FeaturedPicker {
  let shown: string | null = null;
  let since = 0;
  let wait: unknown;
  let seq = 0;
  /** Who is speaking, with the order they started in and when. */
  const started = new Map<string, { n: number; at: number }>();
  const decide = () => {
    if (wait !== undefined) clock.cancel(wait);
    wait = undefined;
    const now = clock.now();
    const holding = shown !== null && started.has(shown);
    let want: string | null = null;
    let latest = -1;
    let soonest = Infinity;
    for (const [id, s] of started) {
      if (holding && id !== shown && now - s.at < takeMs) {
        soonest = Math.min(soonest, s.at + takeMs - now);
        continue;
      }
      if (s.n > latest) (want = id), (latest = s.n);
    }
    if (want !== shown) {
      const left = since + keepMs - now;
      if (shown !== null && left > 0) soonest = Math.min(soonest, left);
      else {
        shown = want;
        since = now;
        onChange(shown);
      }
    }
    if (soonest < Infinity) wait = clock.after(decide, soonest);
  };
  return {
    get shown() {
      return shown;
    },
    update(speaking, self) {
      const now = new Set(speaking);
      if (self) now.delete(self);
      for (const id of [...started.keys()]) if (!now.has(id)) started.delete(id);
      for (const id of now) if (!started.has(id)) started.set(id, { n: seq++, at: clock.now() });
      decide();
    },
    clear() {
      if (wait !== undefined) clock.cancel(wait);
      wait = undefined;
      started.clear();
      if (shown !== null) {
        shown = null;
        onChange(null);
      }
    },
  };
}

// ------------------------------------------------------------------ talking into a muted microphone

/** The automatic speaking gate, in dB (RMS, dBFS): direct mode's own level gate (voice/discord.ts, 0.015 RMS) is about this, and the muted-talking note uses it. */
export const AUTO_GATE_DB = -36;
/** Talking while muted shows after about this much speech, and clears after this much quiet. */
export const MUTED_TALK = { onMs: 500, offMs: 3000, gapMs: SPEAKING_HOLD_MS } as const;

interface TalkGate {
  /** One reading of the microphone: loud enough to count as talking or not. */
  update(loud: boolean): void;
  readonly on: boolean;
  clear(): void;
}

/**
 * "You're muted" only for real talk: on once you have talked for `onMs` (gaps between words shorter than `gapMs` don't
 * restart it), off once you have been quiet for `offMs`. Driven by the readings themselves, no timers of its own.
 */
export function talkGate(onChange: (on: boolean) => void, opts: { onMs: number; offMs: number; gapMs: number } = MUTED_TALK, clock: Pick<Clock, 'now'> = realClock): TalkGate {
  let on = false;
  let from: number | null = null;
  let last = -Infinity;
  const set = (v: boolean) => {
    if (v === on) return;
    on = v;
    onChange(on);
  };
  return {
    get on() {
      return on;
    },
    update(loud) {
      const now = clock.now();
      if (loud) {
        if (from === null || now - last > opts.gapMs) from = now;
        last = now;
        if (now - from >= opts.onMs) set(true);
      } else {
        if (from !== null && now - last > opts.gapMs) from = null;
        if (now - last >= opts.offMs) set(false);
      }
    },
    clear() {
      from = null;
      last = -Infinity;
      set(false);
    },
  };
}

// ------------------------------------------------------------------ the badge

/** The one state a person's badge shows. */
export type CallBadge = 'serverDeafened' | 'serverMuted' | 'deafened' | 'muted' | 'hand' | 'invited' | 'mutedForYou';

type BadgeOf = Pick<P.CallParticipant, 'muted' | 'deafened'> & Partial<Pick<P.CallParticipant, 'serverMuted' | 'serverDeafened' | 'stage' | 'localMute'>>;

/**
 * The most important way someone differs from what their role has by default. In a stage's audience muted is the
 * default, so only a hand up or an invitation shows; a speaker, or anyone in a call without an audience: muted or
 * deafened by a moderator, deafened, muted, a hand up, muted for you.
 */
export function callBadge(p: BadgeOf): CallBadge | null {
  if (p.stage && p.stage !== 'speaker') return p.stage === 'hand' ? 'hand' : p.stage === 'invited' ? 'invited' : null;
  if (p.serverDeafened) return 'serverDeafened';
  if (p.serverMuted) return 'serverMuted';
  if (p.deafened) return 'deafened';
  if (p.muted) return 'muted';
  if (p.localMute) return 'mutedForYou';
  return null;
}

export const BADGE_WORDS: Record<CallBadge, string> = {
  serverDeafened: 'deafened by a moderator',
  serverMuted: 'muted by a moderator',
  deafened: 'deafened',
  muted: 'muted',
  hand: 'asking to speak',
  invited: 'invited to speak',
  mutedForYou: 'muted for you',
};

/** The badge's size for a picture this big: about a third of it, readable on a 64–88 px face and not crowding an 18 px one. */
export function badgeSize(size: number): number {
  return Math.max(10, Math.min(28, Math.round(size * 0.36)));
}

// ------------------------------------------------------------------ levels

/** A level from the browser (linear audioLevel, 0 to 1) as the eye reads it: -60 dBFS to 0 as 0 to 1. */
export function levelShown(audioLevel: number): number {
  return Math.max(0, Math.min(1, (20 * Math.log10(audioLevel + 1e-9) + 60) / 60));
}

/** A level that jumps up and sinks back slowly, so a ring that follows it does not shimmer. */
export function smoothLevel(prev: number, next: number): number {
  return next >= prev ? next : prev * 0.6 + next * 0.4;
}

// ------------------------------------------------------------------ the status line and the buttons

/** How long a call has gone: 4:05, or 1:15:03 past the hour. */
export function callTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export interface CallProgress {
  step: 'opening' | 'hub' | Extract<P.CallServerMessage, { t: 'progress' }>['step'] | 'microphone' | 'voice' | 'audio' | 'network';
  since: number;
}

/** What the status line and the buttons read from a call (call.ts ActiveCall has all of it). */
interface CallLike {
  mode: P.CallMode;
  phase: 'connecting' | 'live' | 'ended';
  muted: boolean;
  deafened: boolean;
  since: number;
  progress?: CallProgress;
  note?: string;
  self?: Pick<P.CallSelf, 'connected' | 'muted' | 'outgoingState'>;
  stage?: Pick<P.CallStage, 'can' | 'canOn'>;
  camera: boolean;
  screen: boolean;
  listenOnly?: boolean;
}

export interface CallStatus {
  /** Connecting…, the time it has gone, or why it ended. */
  text: string;
  /** connecting; reaching: bridge mode is live but the account's own client isn't in yet; live; ended. */
  phase: 'connecting' | 'reaching' | 'live' | 'ended';
  /** A word on something wrong you can fix: the account's client is still muted after you unmuted. */
  hint?: string;
  /** Action triggered when tapping the hint (e.g. retrying unmute when the account client stayed muted). */
  hintAction?: 'retryUnmute';
}

export function statusFor(call: CallLike, now: number, networkName: string): CallStatus {
  if (call.phase === 'ended') return { text: call.note ?? 'Call ended', phase: 'ended' };
  const p = call.progress;
  const waiting = p && ({
    opening: 'Connecting to Dither',
    hub: 'Waiting for Dither',
    account: `Waiting for ${networkName}`,
    relay: 'Waiting for the audio relay',
    microphone: 'Waiting for the microphone',
    voice: `Connecting to ${networkName} voice`,
    audio: 'Connecting audio',
    network: `Connecting to ${networkName}`,
  })[p.step];
  const seconds = Math.floor((now - (p?.since ?? call.since)) / 1000);
  const elapsed = seconds >= 3 ? ` · ${seconds}s` : '';
  // The other device can already be ringing while our microphone or bridge is still starting.
  if (call.self?.outgoingState && !call.self.connected) {
    const hint = waiting && elapsed && p?.step !== 'network' ? waiting + elapsed : undefined;
    return { text: call.self.outgoingState === 'ringing' ? 'Ringing…' : 'Calling…', phase: 'reaching', ...(hint ? { hint } : {}) };
  }
  if (waiting) {
    const hint = p?.step === 'microphone' && elapsed ? 'Check microphone permission on this device.' : undefined;
    return { text: waiting + '…' + elapsed, phase: p?.step === 'network' ? 'reaching' : 'connecting', ...(hint ? { hint } : {}) };
  }
  if (call.phase === 'connecting') return { text: 'Connecting…', phase: 'connecting' };
  // Bridge mode: live once the bridge is, but people hear you only once the account's own client has connected.
  if (call.mode === 'bridge' && call.self && !call.self.connected) return { text: `Connecting to ${networkName}…`, phase: 'reaching' };
  const retryUnmute = !!(call.self?.muted && !call.muted && !call.listenOnly);
  const hint = retryUnmute ? 'The account is still muted: tap to try again' : undefined;
  return { text: callTime(now - call.since), phase: 'live', ...(hint ? { hint, hintAction: 'retryUnmute' as const } : {}) };
}

export type CallControlKind = 'mute' | 'deafen' | 'speaker' | 'camera' | 'share' | 'hand' | 'speak' | 'listen' | 'leave';

export interface CallControl {
  kind: CallControlKind;
  /** What it does now, said as a button says it ("Unmute", "Ask to speak"). */
  label: string;
  /** Its hover text, when it says more than the label. */
  title?: string;
  /** Something of yours is off: muted, deafened. */
  off?: boolean;
  /** Something of yours is on: camera, sharing, a hand up. */
  on?: boolean;
  /** Mute control only: the device is unmuted, but the account client is still muted; tapping retries unmute. */
  retryUnmute?: boolean;
  disabled?: boolean;
  /** The speaker button: the phone's sound outputs, the one in use, and the one a tap moves to (null: a tap asks which). */
  audio?: { routes: AudioRoute[]; current: AudioRoute | null; next: AudioRoute | null };
}

/** One of the phone's sound outputs (the Android app's `audio` report). */
export interface AudioRoute {
  id: number;
  /** speaker, earpiece, bluetooth, wired, usb, other */
  kind: string;
  name: string;
}

/**
 * The speaker button, in the Android app only (it reports the phone's sound outputs): between the earpiece and the
 * loudspeaker a tap switches, as a phone's call screen does; with a headset or Bluetooth as well, a tap asks which.
 * Lit while the loudspeaker plays. Null with fewer than two outputs, or after the call.
 */
export function audioControl(audio: { routes: AudioRoute[]; current: number | null } | null, ended: boolean): CallControl | null {
  const routes = audio?.routes ?? [];
  if (ended || routes.length < 2) return null;
  const current = routes.find((r) => r.id === audio!.current) ?? null;
  const next = routes.length === 2 ? (routes.find((r) => r.id !== current?.id) ?? null) : null;
  const now = current ? `Sound: ${current.name}` : 'Sound output';
  return { kind: 'speaker', label: next ? `Switch to ${next.name}` : 'Choose where the sound plays', title: next ? `${now}. Tap for ${next.name}` : now, on: current?.kind === 'speaker', audio: { routes, current, next } };
}

/** What the account can do here, beyond the call itself. */
interface CallAbilities {
  /** Your role on a stage, or null in a call without an audience. */
  role: P.StageRole | null;
  /** Your rank on a stage (host, co-host, moderator), when it has one for you. */
  rank?: P.StageRank;
  /** Video goes through this call (an account that sends it, in bridge mode or able to switch to it). */
  video: boolean;
  /** Turning video on moves the call to the account's connection first (a direct call: direct mode has no video). */
  videoSwitches?: boolean;
  /** This browser can share a screen. */
  share: boolean;
  /** The account can raise a hand, speak and invite (capability 'stage'). */
  stage: boolean;
}

/**
 * What you may do on this stage now (protocol stageRights): what the room says, else what your role and rank give.
 * Nothing without the capability 'stage' or outside a stage. The one rule every surface's buttons and menus read.
 */
export function stageCan(call: Pick<CallLike, 'stage'>, can: Pick<CallAbilities, 'role' | 'rank' | 'stage'>): { can: P.StageSelfAction[]; canOn: P.StageMove[] } {
  if (!can.stage || !can.role || !call.stage) return { can: [], canOn: [] };
  return stageRights(call.stage, can.role, can.rank);
}

/**
 * The buttons your role and the call's state give you, in order. A speaker (or anyone in a call without an audience)
 * gets mute, deafen, camera and share where video goes, and leave. On a stage the rest are what you may do there
 * (stageCan): a hand to raise or lower, Speak, Move to the audience (Stay in the audience, when invited). The audience
 * never gets the microphone, a camera or a screen, and leaves quietly.
 */
export function controlsFor(call: CallLike, can: CallAbilities): CallControl[] {
  const ended = call.phase === 'ended';
  const role = can.role;
  const may = new Set(stageCan(call, can).can);
  const speaking = role === null || role === 'speaker';
  const out: CallControl[] = [];
  if (speaking) {
    const retryUnmute = !call.listenOnly && !!(call.self?.muted && !call.muted);
    out.push({
      kind: 'mute',
      label: call.muted ? 'Unmute' : 'Mute',
      ...(call.listenOnly ? { title: 'No microphone: listening only' } : retryUnmute ? { title: 'The account is still muted: tap to try again', retryUnmute: true } : {}),
      off: call.muted,
      disabled: ended || !!call.listenOnly,
    });
  }
  out.push({ kind: 'deafen', label: call.deafened ? 'Undeafen' : 'Deafen', off: call.deafened, disabled: ended });
  const switches = can.videoSwitches ? { title: "Switches the call to the account's connection, which carries video" } : {};
  if (speaking && can.video) out.push({ kind: 'camera', label: call.camera ? 'Turn camera off' : 'Turn camera on', ...(call.camera ? {} : switches), on: call.camera, disabled: ended });
  if (speaking && can.video && can.share) out.push({ kind: 'share', label: call.screen ? 'Stop sharing' : 'Share your screen or a window', ...(call.screen ? {} : switches), on: call.screen, disabled: ended });
  if (may.has('lowerHand')) out.push({ kind: 'hand', label: 'Lower hand', on: true, disabled: ended });
  else if (may.has('raiseHand')) out.push({ kind: 'hand', label: 'Ask to speak', on: false, disabled: ended });
  if (may.has('speak')) out.push({ kind: 'speak', label: 'Speak', disabled: ended });
  if (may.has('listen')) out.push({ kind: 'listen', label: role === 'invited' ? 'Stay in the audience' : 'Move to the audience', disabled: ended });
  out.push({ kind: 'leave', label: speaking ? 'Leave' : 'Leave quietly', title: 'Leave the call', disabled: ended });
  return out;
}
