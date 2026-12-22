/**
 * Minimal reactive call state shared by startup layout, PWA update checks, voice indicators, and call surfaces.
 * Keeps WebRTC, call audio/video, and transport engines (`call.ts`) out of the startup chunk until a call starts.
 */
import { computed, signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { barShows } from './callbar.ts';
import type { CallProgress } from './callmarks.ts';
import { inboxKeyOf } from './model/inbox.ts';
import { convById } from './mail/chats.ts';
import { PANE_DEFAULT, paneWidths } from './panes.ts';
import { phone } from './phone.ts';
import { deviceCalls } from './ringing.ts';
import { db } from './state.ts';

export interface CallStats {
  /** Media bytes this device sent and received so far. */
  sent: number;
  received: number;
  /** Round trip to whatever this device's media talks to (the sandbox, or the TURN relay). */
  rttMs: number | null;
  jitterMs: number | null;
  packetsLost: number;
  codec: string | null;
  /** Which way the media actually goes: host, srflx, relay. */
  path: string | null;
  /** Video this device receives and sends: frames a second and size, the best of each. */
  videoIn?: { fps: number; width: number; height: number; kbps?: number } | null;
  videoOut?: { fps: number; width: number; height: number; kbps?: number } | null;
  /** The loudest incoming audio's level now, 0 to 1 (what the call sounds like here). */
  inLevel?: number | null;
}

export interface ActiveCall {
  conversationId: string;
  /** This device's current ownership of the call. Changes on a move or rejoin. */
  key?: string;
  /** Hide only this invitation while our answer travels to the hub. */
  answer?: string;
  /** Deafen muted a microphone that was on. */
  unmuteOnListen?: boolean;
  accountId: string;
  mode: P.CallMode;
  phase: 'connecting' | 'live' | 'ended';
  muted: boolean;
  deafened: boolean;
  participants: P.CallParticipant<P.HubId>[];
  since: number;
  /** Current setup step, timed independently of the duration of the call. */
  progress?: CallProgress;
  note?: string;
  stats?: CallStats;
  /** Present when the call is a stage. */
  stage?: P.CallStage;
  /** Sounds and emoji others sent in the last few seconds, newest last. */
  effects: { at: number; effect: P.CallEffect<P.HubId> }[];
  /** The soundboard's sounds, once asked for (null while asking). */
  sounds?: { list: P.CallSound[]; reason?: string } | null;
  /** The account's own client in the call, as it last said (CallState.self). */
  self?: P.CallSelf<P.HubId>;
  /** Bridge mode: others' video on the bridge's slots (hub identity ids). */
  video: P.CallVideo<P.HubId>[];
  /** This device sends its camera, its screen. */
  camera: boolean;
  screen: boolean;
  /** No microphone: the call goes on listening only. */
  listenOnly?: boolean;
  /** How long joining took, ms from the click (for the call lab and the perf checks). */
  timing: { socket?: number; accepted?: number; mic?: number; joined?: number; live?: number; audio?: number; connected?: number; firstAudio?: number };
}

export const activeCall = signal<ActiveCall | null>(null);
/** The main call page is open in the foreground (full screen on phone, center pane on desktop); Back minimizes it. */
export const callPageOpen = signal(false);
/** The call expanded: the dock open, or (from the bar on desktop) the dock over the bar. */
export const callOpen = signal(false);
/** While the lists are up, a chat peeking beside them must not open the video window. */
export const callAway = signal(false);
/** Dock visibility for `.app` layout classes without a root `:has(.call-dock)` selector. */
export const callDockState = signal<'none' | 'shown'>('none');

type CallKind = 'dm' | 'group' | 'voice' | 'stage';

/** What kind of call this is, driving the Main Call Page layout and controls. */
export function callKindOf(call: Pick<ActiveCall, 'conversationId' | 'stage'>, conv = db.conversations.get(call.conversationId)): CallKind {
  if (call.stage || conv?.variant === 'stage') return 'stage';
  if (conv?.variant === 'voice') return 'voice';
  if (conv?.shape === 'group') return 'group';
  return 'dm';
}

/** Opens the Main Call Page when starting or answering a call (desktop stages open beside their chat in CallRoom). */
export function openCallPageFor(conversationId: string) {
  const c = db.conversations.get(conversationId);
  if (phone.value || c?.variant !== 'stage') callPageOpen.value = true;
}

/** The call's conversation, while you're in one: what the layout reads, so a word or a mute does not draw it again. */
const callConv = computed(() => {
  const call = activeCall.value;
  return phone.value && call?.phase === 'ended' ? null : (call?.conversationId ?? null);
});
const listWidth = computed(() => paneWidths.value.sidebar ?? PANE_DEFAULT.sidebar);

/** A call elsewhere uses one row, including on a desktop with its list open. */
export const remoteCall = computed(() => {
  const call = activeCall.value;
  return !call || call.phase === 'ended' ? deviceCalls.value[0] : undefined;
});

/** Your role in the call: a stage role, or null in a call without an audience. */
export function callRole(call: ActiveCall): P.StageRole | null {
  if (!call.stage) return null;
  const selfId = db.accounts.get(call.accountId)?.selfIdentityId;
  return call.participants.find((p) => p.id === selfId)?.stage ?? 'audience';
}

/** Is `personId` (a person's page on screen, e.g. #/people/<id>) the person this call is with? */
export function isCallPerson(personId: string | null | undefined, conv: string): boolean {
  if (!personId) return false;
  const c = db.conversations.get(conv);
  return c?.shape === 'direct' && c.peerPersonId === personId;
}

/** Is `shown` (the conversation on screen) the call's chat? Any route of the same chat counts (docs/chats.md). */
export function isCallChat(shown: string | null, conv: string): boolean {
  return !!shown && (shown === conv || inboxKeyOf(shown) === inboxKeyOf(conv) || isCallPerson(convById(shown)?.peerPersonId, conv));
}

/** Does the bar show (callbar.ts barShows)? App.tsx gives it a row of the layout when it does. */
export function barShown(listHidden: boolean): boolean {
  return !!remoteCall.value || barShows({ inCall: !!callConv.value, phone: phone.value, callPage: callPageOpen.value, listHidden, listWidth: listWidth.value });
}

export function awayFromCall(shown: string | null, shownPerson: string | null): boolean {
  const conv = callConv.value;
  return !!conv && !isCallChat(shown, conv) && !isCallPerson(shownPerson, conv);
}
