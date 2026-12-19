/**
 * The device's side of a call (see protocol/src/call.ts for the two modes).
 *
 * One /api/call socket per call. Bridge mode is one peer connection to the account's sandbox:
 * this device's microphone goes up, the call's mixed audio comes down. Direct mode hands the
 * voice session to the network's own voice client (voice/*.ts), which runs here. The hub forwards
 * its voice socket and supplies TURN credentials when configured.
 */

import { api } from './api.ts';
import { type ActiveCall, type CallStats, activeCall, callPageOpen, openCallPageFor } from './callState.ts';
import { phone } from './phone.ts';
import { answerable } from './ringing.ts';
import { onceListed } from './versions.ts';
import { pauseNowPlaying } from './nowplaying.ts';
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { BRIDGE_MIDS, CALL_INPUT_DEFAULT, callInput, NETWORK_META } from '@dither-chat/protocol';
import { AUTO_GATE_DB, type CallControl, type CallStatus, controlsFor, featuredPicker, levelShown, smoothLevel, speakingHold, stageCan, statusFor, talkGate } from './callmarks.ts';
import { type Cam, nextCamera } from './camera.ts';
import { requestsOf } from './room.ts';
import { playCallSound, preloadCallSounds, soundLog } from './callsounds.ts';
import { selfName } from './model.ts';
import { dismissToast } from './toasts.ts';
import { absorbIdentities, db, isSelfIdentity, pref, toast } from './state.ts';

/** The media that goes with the call: this device's own camera and screen, and the bridge's video slots (mid -> stream). */
export const callMedia = signal<{ camera: MediaStream | null; screen: MediaStream | null; slots: Map<string, MediaStream> }>({ camera: null, screen: null, slots: new Map() });
/** True while this device's camera is on and another camera exists to switch to (front/rear on a phone, or a second webcam). */
export const canFlipCamera = signal(false);
/** This device's microphone loudness, 0 to 1, about ten times a second while a call is on. */
export const micLevel = signal(0);
/**
 * Direct mode only: how loud each person speaking is, 0 to 1, by identity id (their own receive slot's level). Bridge
 * mode gets one mixed stream, so it has no level per person and this stays empty.
 */
export const callLevels = signal<ReadonlyMap<string, number>>(new Map());
/** You are muted and your microphone hears you talking: on after half a second of talk, off after three of quiet. */
export const mutedTalking = signal(false);
/**
 * Whom to feature (the call bar's face, the video window's Speaker): the latest to start talking, never you, kept
 * 1.5 s at least (callmarks.ts featuredPicker). Null when nobody else talks.
 */
export const featuredSpeaker = signal<string | null>(null);
/**
 * The conversation whose room is on screen now (ui/CallRoom.tsx says, as its box comes and goes; a narrow pane's Chat
 * hides it): the call's other surfaces leave out the buttons the room has, so one Leave shows.
 */
export const roomOnPage = signal<string | null>(null);

/**
 * Speaking, held (callmarks.ts speakingHold): every participant's `speaking` in activeCall is the held value, so each
 * mark that reads it (rings, the status line, video tiles, the featured face) is steady through the gaps between words.
 * What the network said last, before the hold, is `rawSpeaking`.
 */
let rawSpeaking = new Set<string>();
let patching = false;
const speakingHeld = speakingHold(() => {
  const a = activeCall.value;
  if (a && !patching) activeCall.value = { ...a, participants: withHeld(a.participants) };
  feature();
});
const picker = featuredPicker((id) => (featuredSpeaker.value = id));
const mutedGate = talkGate((on) => (mutedTalking.value = on));

function withHeld(list: P.CallParticipant<P.HubId>[]): P.CallParticipant<P.HubId>[] {
  const on = speakingHeld.on;
  return list.map((p) => (p.speaking === on.has(p.id) ? p : { ...p, speaking: on.has(p.id) }));
}

function feature() {
  const a = activeCall.value;
  if (!a || a.phase === 'ended') picker.clear();
  else picker.update(speakingHeld.on, db.accounts.get(a.accountId)?.selfIdentityId);
}

/** What the network says now about who speaks (identity ids), before the hold. */
function heard(ids: Set<string>) {
  rawSpeaking = ids;
  patching = true;
  try {
    speakingHeld.update(ids);
  } finally {
    patching = false;
  }
}

/** How long a sound or an emoji someone sent stays on the call's bar. */
const EFFECT_MS = 6000;

// `activeCall` lives in callState.ts so startup never pulls call.ts in.
export { type ActiveCall, type CallStats, activeCall };

/** What a mode needs to provide. */
export interface Transport {
  start(joined: Extract<P.CallServerMessage, { t: 'joined' }>): Promise<void>;
  signal(data: unknown): void;
  setMuted(muted: boolean): void;
  setDeafened(deafened: boolean): void;
  /** Direct mode: the people's volumes and mutes for this account, by native user id, as the call's state says them. */
  setVolumes?(byUser: Map<string, { volume: number; muted: boolean }>): void;
  /** Direct mode: when the microphone counts as speaking. */
  setInput?(input: P.CallInput): void;
  /** Bridge mode: this device's camera, screen and the screen's sound, sent on their own m-lines (null: off). */
  setCamera?(track: MediaStreamTrack | null): Promise<void>;
  setScreen?(video: MediaStreamTrack | null, audio: MediaStreamTrack | null): Promise<void>;
  /**
   * Bridge mode: settles once the link to the account is connected (so the account has this device's offer, and a
   * camera or screen asked for now has its m-line there), or the transport stopped.
   */
  ready?(): Promise<void>;
  stats(): Promise<CallStats | null>;
  /** The microphone's level as the browser measures what it sends, 0 to 1 (no audio graph of its own). */
  micLevel?(): Promise<number | null>;
  /** Direct mode: how loud each person is now, 0 to 1, by native user id (each has a receive slot of their own). */
  peerLevels?(): Map<string, number>;
  /** The microphone opened or a stage listener changed roles. Send the new track. */
  setMic?(): Promise<void>;
  stop(): void;
}

export interface TransportHost {
  /** Empty while the bridge waits for the microphone, silent while listening on a stage. */
  readonly mic: MediaStream;
  speaker: HTMLAudioElement;
  /** Started with the click that started the call, so it may play: where a person at another volume plays from. */
  ctx: AudioContext | null;
  input: P.CallInput;
  sendSignal(data: unknown): void;
  /** Direct mode: news the account's sandbox should mirror (e.g. speaking). */
  note(data: unknown): void;
  /** Direct mode reports speaking itself; bridge mode gets it from the account's client. */
  setSpeaking(userId: string, speaking: boolean): void;
  /** Bridge mode: the track on one of the receive slots (BRIDGE_MIDS.video). */
  setSlot?(mid: string, track: MediaStreamTrack): void;
  /** The first audio from the call arrived. */
  heard?(): void;
  /** Actual peer connection state, independent of the account joining the call. */
  audioConnected?(): void;
  /**
   * The media failed. `retry`: the account's own connection may still carry the call (direct mode's socket or media
   * link failed, not Discord putting this account out of the channel), so the call switches to it once.
   */
  fail(message: string, opts?: { retry?: boolean }): void;
}

let ws: WebSocket | null = null;
let transport: Transport | null = null;
let mic: MediaStream | null = null;
/**
 * The microphone is a real one, from the browser. On a stage you join listening with a silent one instead, and the
 * browser's microphone opens only when you speak (takeMic) and closes when you go back to listening (releaseMic).
 */
let micOpen = false;
let speaker: HTMLAudioElement | null = null;
let ctx: AudioContext | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;
let meterTimer: ReturnType<typeof setInterval> | null = null;
let clickAt = 0;
/** Counts calls started here, so media requested in one call never lands in the next. */
let callSeq = 0;
/** A switch to the other mode is under way (switchCall): settles once the call is live again that way, or ended. */
let switching: Promise<boolean> | null = null;
let switchDone: ((ok: boolean) => void) | null = null;
/** This call already moved over to bridge mode once by itself (a failed direct join, someone's camera). */
let autoSwitched = false;
/** Direct mode's own speaking news, laid over the sandbox's participant list. */
const speakingLocal = new Map<string, boolean>();

/** Change the call. Participants always carry the held speaking value; what the network said goes through heard(). */
const patch = (p: Partial<ActiveCall>) => {
  if (!activeCall.value) return;
  activeCall.value = { ...activeCall.value, ...p, ...(p.participants ? { participants: withHeld(p.participants) } : {}) };
  if (p.participants || p.phase) feature();
};

function progress(step?: NonNullable<ActiveCall['progress']>['step']) {
  if (activeCall.value?.progress?.step !== step) patch({ progress: step && { step, since: Date.now() } });
}

/** Once this device's audio is up, a bridge may still be joining the network. */
function networkProgress() {
  const a = activeCall.value;
  progress(a?.mode === 'bridge' && a.self && !a.self.connected ? 'network' : undefined);
}

/** The network a call goes over, from its account. */
export function callNetwork(call: Pick<ActiveCall, 'accountId'>): P.Network {
  return db.accounts.get(call.accountId)?.network ?? 'discord';
}

/**
 * A voice or stage channel's account to call from: the one chosen to send as in this chat, else the first online one
 * that can (on a stage, one with the capability 'stage', so it can take part beyond listening).
 */
export function canCall(c: P.ConversationView): string | null {
  if (c.variant !== 'voice' && c.variant !== 'stage') return null;
  const accounts = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a && a.capabilities.includes('calls') && (c.variant !== 'stage' || a.capabilities.includes('stage')) && a.status === 'online');
  return (accounts.find((a) => a.id === pref('sendAs')[c.id]) ?? accounts[0])?.id ?? null;
}

/**
 * A direct or group conversation an online account can start a call in, ringing the others (capability 'ringCalls').
 */
export function canRing(c: P.ConversationView): string | null {
  if (c.shape !== 'direct' && c.shape !== 'group') return null;
  const able = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a && a.capabilities.includes('calls') && a.capabilities.includes('ringCalls') && a.status === 'online');
  return (able.find((a) => a.id === pref('sendAs')[c.id]) ?? able[0])?.id ?? null;
}

/**
 * Why there is no call button where an account could have one: the accounts that could call or ring here but are not
 * online (their labels), or null when none could. The header shows the button greyed with this as its reason.
 */
export function callOffline(c: P.ConversationView): string[] | null {
  const voice = c.variant === 'voice' || c.variant === 'stage';
  if (!voice && c.shape !== 'direct' && c.shape !== 'group') return null;
  const could = c.vantages
    .map((v) => db.accounts.get(v.accountId))
    .filter((a): a is P.AccountView => !!a && a.capabilities.includes('calls') && (voice ? c.variant !== 'stage' || a.capabilities.includes('stage') : a.capabilities.includes('ringCalls')));
  return could.length && could.every((a) => a.status !== 'online') ? could.map((a) => a.label) : null;
}

/** The microphone this device uses in calls (Settings → Calls), and its handling. */
function micConstraints(input: P.CallInput): MediaTrackConstraints {
  const id = pref('callMicId');
  return { echoCancellation: true, noiseSuppression: input.noiseSuppression, autoGainControl: true, ...(id ? { deviceId: { ideal: id } } : {}) };
}

/** A silent microphone, for listening without one. */
function silentMic(): MediaStream {
  if (ctx) return ctx.createMediaStreamDestination().stream;
  return new MediaStream();
}

/** Only an explicit notification action can answer. The chat link itself is safe to open or reload.
 * A cold start may still be loading the account. The hub checks the invitation again on join. */
export async function answerNotification(d: { call?: string; conversationId?: string; accountId?: string }) {
  const conv = d.conversationId;
  if (!conv || !d.call || !callOver()) return;
  const seq = callSeq;
  let waiting: number | undefined;
  const timer = setTimeout(() => {
    if (seq === callSeq) waiting = toast({ kind: 'info', title: 'Answering', body: 'Waiting for Dither to check the incoming call…' });
  }, 3000);
  const r = await api<{ calls: P.CallView[] }>(`/api/calls/ringing?conversation=${encodeURIComponent(conv)}`, { quiet: 15_000 }).catch(() => null);
  clearTimeout(timer);
  if (waiting !== undefined) dismissToast(waiting);
  if (seq !== callSeq) return;
  const call = answerable(r?.calls ?? [], d.call);
  if (!call || call.conversationId !== conv || (d.accountId && d.accountId !== call.accountId)) {
    toast({ kind: 'info', title: 'Could not answer', body: r ? 'That call is no longer ringing.' : 'Could not reach Dither to check the call.' });
    return;
  }
  onceListed(() => db.accounts.has(call.accountId), () => {
    if (seq === callSeq && callOver()) void startCall(conv, call.accountId, pref('callMode'), { answer: call.id });
  }, 60_000);
}

/**
 * Start from a click: the microphone prompt and audio playback both need the gesture. `ring`: ring the others (a DM or
 * group). The call's socket opens while the browser asks for the microphone, so the account starts joining at once.
 */
export async function startCall(conversationId: string, accountId: string, mode: P.CallMode, intent: { ring?: boolean; answer?: string; move?: string } = {}) {
  if (intent.answer && activeCall.value?.answer === intent.answer && !callOver()) return;
  if (activeCall.value && activeCall.value.phase !== 'ended') leaveCall();
  // A voice message or video playing stops for the call (nowplaying.ts).
  pauseNowPlaying();
  clickAt = performance.now();
  const seq = ++callSeq;
  autoSwitched = false;
  speaker = new Audio();
  speaker.autoplay = true;
  // Unlocks playback on iOS while the click still counts.
  speaker.play().catch(() => {});
  try {
    ctx = new AudioContext();
    void ctx.resume().catch(() => {});
    preloadCallSounds(ctx, callNetwork({ accountId }));
  } catch {
    ctx = null;
  }
  const since = Date.now();
  activeCall.value = {
    conversationId, accountId, mode, answer: intent.answer, phase: 'connecting', muted: false, deafened: false,
    participants: [], since, effects: [], video: [], camera: false, screen: false, timing: {},
    progress: { step: intent.move ? 'microphone' : 'opening', since },
  };
  openCallPageFor(conversationId);
  callMedia.value = { camera: null, screen: null, slots: new Map() };
  stageWas = null;
  speakAsked = false;
  const input = myInput();
  // A stage is joined listening: no microphone until you speak (takeMic), so nothing is open that nobody hears.
  const listening = db.conversations.get(conversationId)?.variant === 'stage';
  if (listening) mic = silentMic();
  const micReady = (listening ? Promise.resolve(null) : navigator.mediaDevices.getUserMedia({ audio: micConstraints(input), video: false }))
    .then((m) => {
      if (!m) return;
      if (seq !== callSeq || callOver()) {
        m.getTracks().forEach((t) => t.stop());
        return;
      }
      mic = m;
      micOpen = true;
      mark('mic');
    })
    .catch((e: any) => {
      if (seq !== callSeq || callOver()) return;
      // Listening still works: a silent microphone, muted, and a word on why.
      mic = silentMic();
      patch({ listenOnly: true, muted: true, note: `No microphone (${e?.message ?? e}): listening only` });
      toast({ kind: 'error', title: 'No microphone', body: `${e?.message ?? e}. You can still listen.` });
    });
  // Keep the other device on the call while this one waits for microphone permission.
  if (intent.move) {
    await micReady;
    if (seq !== callSeq || callOver()) return;
    progress('opening');
  }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/call`);
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    mark('socket');
    progress('hub');
    sock.send(JSON.stringify({ op: 'join', account: accountId, conversation: conversationId, mode, ...intent, input, progress: true } satisfies P.CallClientMessage));
  };
  sock.onmessage = (e) => {
    if (ws === sock) void onServer(JSON.parse(e.data) as P.CallServerMessage, micReady);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    const a = activeCall.value;
    end(a?.note ? undefined : a?.timing.socket === undefined ? 'Could not reach Dither.' : 'Lost the call connection to Dither.');
  };
}

/** When a step of joining happened, ms after the click. */
function mark(step: keyof ActiveCall['timing']) {
  const a = activeCall.value;
  if (a && a.timing[step] === undefined) patch({ timing: { ...a.timing, [step]: Math.round(performance.now() - clickAt) } });
}

/** A call sound, if this device plays them (Settings → Calls). */
function sound(name: P.CallSoundName) {
  if (pref('callSounds') === false) return;
  const net = activeCall.value ? callNetwork(activeCall.value) : 'discord';
  void playCallSound(ctx, name, 0.6, net).then((as) => {
    if (as !== 'skipped') soundLog.push({ name, as, at: Date.now() });
  });
}
// For the call lab and the integration tests: the call as it stands, and the sounds it played.
Object.assign(globalThis, { __callSounds: soundLog, __activeCall: activeCall });

async function onServer(m: P.CallServerMessage, micReady: Promise<void>) {
  const cur = activeCall.value;
  if (!cur) return;
  switch (m.t) {
    case 'progress':
      mark('accepted');
      progress(m.step);
      return;
    case 'joined': {
      const seq = callSeq;
      const again = cur.timing.live !== undefined;
      mark('joined');
      // A second `joined` follows a switch (switchCall, or the hub's own fallback): the old media goes first.
      dropTransport();
      // The hub carries a call in bridge mode where the network has no direct mode (every network but Discord), and
      // where a direct join failed (its note says why).
      patch({ mode: m.mode, key: m.key });
      if (m.moved) patch({ muted: cur.muted || m.moved.muted, deafened: cur.deafened || m.moved.deafened, unmuteOnListen: !cur.muted && m.moved.unmuteOnListen });
      if (m.note) {
        patch({ note: m.note });
        toast({ kind: 'info', title: 'Call', body: m.note });
      }
      // The bridge can offer its audio slot and start receiving while Android opens the microphone.
      // Direct mode needs the track itself to start.
      const openingMic = m.mode === 'bridge' && !mic;
      const mediaStep = m.mode === 'direct' ? 'voice' : 'audio';
      progress(mic ? mediaStep : 'microphone');
      if (openingMic) mic = new MediaStream();
      else await micReady;
      if (seq !== callSeq || callOver()) return;
      if (!openingMic) progress(mediaStep);
      let audioUp = false;
      const host: TransportHost = {
        get mic() {
          return mic!;
        },
        speaker: speaker!,
        ctx,
        input: myInput(),
        sendSignal: (data) => send({ op: 'signal', data }),
        note: (data) => send({ op: 'note', data }),
        setSlot: (mid, track) => {
          const slots = new Map(callMedia.value.slots);
          slots.set(mid, new MediaStream([track]));
          callMedia.value = { ...callMedia.value, slots };
        },
        heard: () => mark('firstAudio'),
        audioConnected: () => {
          if (transport !== mine || audioUp) return;
          audioUp = true;
          mark('audio');
          if (m.key) send({ op: 'ready', key: m.key });
          if (m.mode === 'direct') connected();
          if (activeCall.value?.progress?.step !== 'microphone') networkProgress();
        },
        setSpeaking: (id, on) => {
          speakingLocal.set(id, on);
          const a = activeCall.value;
          if (!a) return;
          const next = new Set(rawSpeaking);
          for (const p of a.participants) if (p.id === id || db.identities.get(p.id)?.nativeId === id) on ? next.add(p.id) : next.delete(p.id);
          heard(next);
          patch({ participants: a.participants });
        },
        fail: (message, opts) => {
          if (transport !== mine) return; // an old transport's last words, after a switch
          // Direct mode failed where the account's own connection may not: the call goes on through it, once.
          if (opts?.retry && m.mode === 'direct' && !autoSwitched && activeCall.value?.phase !== 'ended') {
            autoSwitched = true;
            void switchCall('bridge', `Couldn't connect from this device (${message.replace(/\.$/, '')}), so the account's connection carries the call.`);
            return;
          }
          leaveCall(message);
        },
      };
      const mine = m.mode === 'direct' ? await directTransport(host) : bridgeTransport(host);
      // The call ended, or another began, while the direct client loaded.
      if (seq !== callSeq || callOver()) return mine.stop();
      transport = mine;
      try {
        // Honour controls pressed during setup before the first audio can flow in either direction.
        if (activeCall.value?.deafened) mine.setDeafened(true);
        if (activeCall.value?.muted) mine.setMuted(true);
        await mine.start(m);
        if (openingMic) {
          // Stay connecting until permission settles. Android asks for notifications once live.
          await micReady;
          if (transport !== mine) return;
          if (activeCall.value?.muted) mine.setMuted(true);
          await mine.setMic?.();
          if (transport === mine) {
            if (audioUp) networkProgress();
            else progress(mediaStep);
          }
        }
      } catch (e: any) {
        host.fail(String(e?.message ?? e), { retry: true });
        return;
      }
      if (transport !== mine) return;
      // A switch keeps the call's clock: it is the same call.
      patch({ phase: 'live', ...(activeCall.value?.timing.live === undefined ? { since: m.moved?.since ?? Date.now() } : {}) });
      mark('live');
      startMeter();
      watchMutedMic();
      transport.setVolumes?.(volumesOf(activeCall.value?.participants ?? []));
      statsTimer = setInterval(async () => {
        const s = await transport?.stats().catch(() => null);
        if (s) patch({ stats: s });
      }, 2000);
      // Sync mute/deafen after joining if toggled during setup, moved, listen-only, or after a mode switch.
      if (activeCall.value && (again || m.moved || activeCall.value.listenOnly || activeCall.value.muted || activeCall.value.deafened)) {
        send({ op: 'mute', muted: activeCall.value.muted, deafened: activeCall.value.deafened });
      }
      // If a bridge state with self.connected arrived before `joined`, mark connected now that audio setup has started.
      if (activeCall.value?.mode === 'bridge' && activeCall.value.self?.connected) connected();
      // If a remote peer already had their camera on in an early state before `joined`, switch direct -> bridge now.
      maybeSwitchForCamera(activeCall.value);
      await resendVideo(mine);
      switchDone?.(true);
      return;
    }
    case 'signal':
      transport?.signal(m.data);
      return;
    case 'state': {
      const st = m.state as P.CallState<P.HubId> & { identities?: P.IdentityView[] };
      if (st.identities?.length) absorbIdentities(st.identities, { quietUnasked: true });
      const participants = st.participants.map((p) => {
        const native = db.identities.get(p.id)?.nativeId;
        const local = native ? speakingLocal.get(native) : undefined;
        return cur.mode === 'direct' && local !== undefined ? { ...p, speaking: local } : p;
      });
      const before = cur.participants;
      heard(new Set(participants.filter((p) => p.speaking).map((p) => p.id)));
      patch({ participants, stage: st.stage, video: st.video ?? [], ...(st.self ? { self: st.self } : {}) });
      if (st.self && (!cur.progress || cur.progress.step === 'network')) networkProgress();
      followStageRole();
      // Direct mode carries no video: someone's camera coming on moves the call to the account's connection, which
      // shows it (once a call; never back by itself). Only once this device carries the call: a state before `joined`
      // may be from the account's connection already (the hub moved a failed direct join to it).
      maybeSwitchForCamera(activeCall.value);
      transport?.setVolumes?.(volumesOf(participants));
      if (cur.mode === 'bridge' && st.self?.connected && activeCall.value?.timing.joined !== undefined) connected();
      // Others coming and going, once this account is in (the list it finds on joining plays nothing).
      if (activeCall.value?.timing.connected !== undefined && before.length) {
        const was = new Set(before.map((p) => p.id));
        const now = new Set(participants.map((p) => p.id));
        if (participants.some((p) => !was.has(p.id) && !isCallSelf(cur, p.id))) sound('user_join');
        else if (before.some((p) => !now.has(p.id) && !isCallSelf(cur, p.id))) sound('user_leave');
        const live = (list: P.CallParticipant<P.HubId>[]) => new Set(list.filter((p) => p.streaming && !isCallSelf(cur, p.id)).map((p) => p.id));
        const liveBefore = live(before);
        if ([...live(participants)].some((id) => !liveBefore.has(id))) sound('stream_started');
      }
      return;
    }
    case 'effect': {
      const now = Date.now();
      patch({ effects: [...cur.effects.filter((e) => now - e.at < EFFECT_MS), { at: now, effect: m.effect }].slice(-5) });
      setTimeout(() => {
        const a = activeCall.value;
        if (a) patch({ effects: a.effects.filter((e) => Date.now() - e.at < EFFECT_MS) });
      }, EFFECT_MS + 50);
      return;
    }
    case 'sounds':
      patch({ sounds: { list: m.sounds, ...(m.reason ? { reason: m.reason } : {}) } });
      return;
    case 'ended':
      end(m.reason, m.moved);
      // The other device's bar replaces the ended dock, with no misleading hang-up notice.
      if (m.moved) activeCall.value = null;
      return;
    case 'error':
      // A Speak the network refused: back to listening, microphone closed.
      if (speakAsked) {
        speakAsked = false;
        if (activeCall.value && callRole(activeCall.value) !== 'speaker') releaseMic();
      }
      toast({ kind: 'error', title: 'Call', body: m.message });
      patch({ note: m.message });
      return;
  }
}

function send(m: P.CallClientMessage) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

export function leaveCall(reason = 'You left') {
  if (callOver()) return;
  send({ op: 'leave' });
  end(reason);
}

/** No call going on here (none, or the last one ended). Read afresh after an await, which the type checker can't see change it. */
const callOver = (): boolean => (activeCall.value?.phase ?? 'ended') === 'ended';

/** Lets go of the call's media (the transport, its timers, the video slots), keeping the call, its socket and its microphone. */
function dropTransport() {
  const t = transport;
  transport = null;
  t?.stop();
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
  if (meterTimer) clearInterval(meterTimer);
  meterTimer = null;
  speakingLocal.clear();
  if (callLevels.value.size) callLevels.value = new Map();
  if (callMedia.value.slots.size) callMedia.value = { ...callMedia.value, slots: new Map() };
}

/**
 * Carry this call the other way from now on (docs/calls.md "Switching mid-call"): the media here stops, the hub has the
 * account leave and join again that way, and a new `joined` starts it again. `why` is said in a toast and kept as the
 * call's note. True once the call is live again that way; false when it ended instead.
 */
function switchCall(mode: P.CallMode, why: string): Promise<boolean> {
  const a = activeCall.value;
  if (!a || a.phase === 'ended') return Promise.resolve(false);
  if (switching) return switching;
  if (a.mode === mode) return Promise.resolve(true);
  dropTransport();
  progress('hub');
  // Bridge mode says "Connecting to Discord…" until the account's own client is in again.
  patch({ mode, video: [], note: why, ...(mode === 'bridge' ? { self: { connected: false, muted: a.muted, deafened: a.deafened } } : {}) });
  toast({ kind: 'info', title: 'Call', body: why });
  const p = new Promise<boolean>((resolve) => (switchDone = resolve));
  switching = p.finally(() => {
    switching = null;
    switchDone = null;
  });
  send({ op: 'switch', mode, muted: a.muted, deafened: a.deafened, input: myInput() });
  return switching;
}

/** Direct mode has no video: switch once to bridge mode when a remote peer has their camera on. */
function maybeSwitchForCamera(a: ActiveCall | null) {
  if (!a || a.mode !== 'direct' || a.phase !== 'live' || !transport || switching || autoSwitched || !callCan('callVideo')) return;
  const camera = a.participants.find((p) => p.video && !isCallSelf(a, p.id));
  if (!camera) return;
  autoSwitched = true;
  void switchCall('bridge', `${callName(camera.id)} turned their camera on: switched to the account's connection for video.`);
}

/** Turning video on in a direct call moves it to bridge mode first (direct mode has no video). */
const VIDEO_NOTE = "Switched to the account's connection for video.";

/** The transport video goes on: this one in bridge mode, or the one a switch to bridge mode brings. Null when the call ended. */
async function videoTransport(seq: number): Promise<Transport | null> {
  const a = activeCall.value;
  if (!a || a.phase === 'ended') return null;
  if (a.mode === 'direct' || switching) {
    if (!(await switchCall('bridge', VIDEO_NOTE))) return null;
  }
  // The account refuses a camera its bridge link has not brought yet: a link a switch just opened is waited for.
  await transport?.ready?.();
  return seq === callSeq && activeCall.value?.phase === 'live' ? transport : null;
}

/** After a switch: this device's camera and screen, if on, go on the new transport (and the account is told). */
async function resendVideo(t: Transport) {
  if (!callMedia.value.camera && !callMedia.value.screen) return;
  await t.ready?.();
  if (transport !== t) return;
  const { camera, screen } = callMedia.value;
  if (camera) await t.setCamera?.(camera.getVideoTracks()[0] ?? null);
  if (screen) await t.setScreen?.(screen.getVideoTracks()[0] ?? null, screen.getAudioTracks()[0] ?? null);
  sendVideo();
}

/** This account is in: its client's voice connection is up (bridge), or this device's own is (direct). Once a call. */
function connected() {
  const a = activeCall.value;
  if (!a || a.timing.connected !== undefined) return;
  mark('connected');
  sound('user_join');
}

export function setMuted(muted: boolean) {
  const a = activeCall.value;
  if (!a || a.phase === 'ended' || a.listenOnly) return;
  // Undeafening by unmuting, as Discord does.
  const deafened = muted ? a.deafened : false;
  transport?.setMuted(muted);
  transport?.setDeafened(deafened);
  if (a.deafened && !deafened) sound('undeafen');
  else sound(muted ? 'mute' : 'unmute');
  patch({ muted, deafened, unmuteOnListen: false });
  send({ op: 'mute', muted, deafened });
  watchMutedMic();
}

export function setDeafened(deafened: boolean) {
  const a = activeCall.value;
  if (!a || a.phase === 'ended' || deafened === a.deafened) return;
  // Only undo the mute introduced by this press. A previous mute or a refused
  // microphone must survive turning the sound back on.
  const muted = deafened || !!a.listenOnly || !a.unmuteOnListen;
  transport?.setMuted(muted);
  transport?.setDeafened(deafened);
  sound(deafened ? 'deafen' : 'undeafen');
  patch({ muted, deafened, unmuteOnListen: deafened && !a.muted });
  send({ op: 'mute', muted, deafened });
  watchMutedMic();
}

/** This device's microphone choices (Settings → Calls). */
export function myInput(): P.CallInput {
  return callInput(pref('callInput') ?? CALL_INPUT_DEFAULT);
}

/** The people's volumes and mutes for this account, by native user id (what the direct transport plays by). */
function volumesOf(participants: P.CallParticipant<P.HubId>[]): Map<string, { volume: number; muted: boolean }> {
  const out = new Map<string, { volume: number; muted: boolean }>();
  for (const p of participants) {
    const native = db.identities.get(p.id)?.nativeId;
    if (native && (p.volume !== undefined || p.localMute)) out.set(native, { volume: p.volume ?? 100, muted: !!p.localMute });
  }
  return out;
}

/**
 * Is this participant the account in the call itself? Not "any of the owner's identities": a call between two of the
 * owner's own accounts has the other one in it as anybody else.
 */
export function isCallSelf(call: Pick<ActiveCall, 'accountId'>, identityId: string): boolean {
  return db.accounts.get(call.accountId)?.selfIdentityId === identityId;
}

/** A person in a call, by name: your own accounts follow your self name mode. */
export function callName(identityId: string): string {
  if (isSelfIdentity(identityId)) return selfName(identityId);
  const i = db.identities.get(identityId);
  const person = i?.personId ? db.persons.get(i.personId) : null;
  return person?.name ?? i?.displayName ?? i?.handle ?? 'Someone';
}

/** Your role in the call: a stage role, or null in a call without an audience. */
export function callRole(call: ActiveCall): P.StageRole | null {
  if (!call.stage) return null;
  return call.participants.find((p) => isCallSelf(call, p.id))?.stage ?? 'audience';
}

/** What you may do on this stage now, for yourself and to others (callmarks.ts stageCan): nothing outside a stage. */
export function callStageCan(call: ActiveCall): { can: P.StageSelfAction[]; canOn: P.StageMove[] } {
  return stageCan(call, { role: callRole(call), rank: call.participants.find((p) => isCallSelf(call, p.id))?.stageRank, stage: !!db.accounts.get(call.accountId)?.capabilities.includes('stage') });
}

/**
 * Who asks to speak, oldest first, when you may invite them (an empty list otherwise): what a room's Room tab counts
 * and a call bar can show to a moderator who isn't looking at the room.
 */
export function roomRequests(call: ActiveCall | null): P.CallParticipant<P.HubId>[] {
  if (!call?.stage || call.phase === 'ended' || !callStageCan(call).canOn.includes('invite')) return [];
  return requestsOf(call.participants, (id) => isCallSelf(call, id));
}

/** The call's status line (callmarks.ts statusFor): Connecting…, Connecting to Discord…, 1:15:03, why it ended; and a hint. */
export function callStatus(call: ActiveCall, now: number): CallStatus {
  return statusFor(call, now, NETWORK_META[callNetwork(call)].name);
}

/** The buttons your role and the call's state give you (callmarks.ts controlsFor); ui/CallControls.tsx draws them. */
export function callControls(call: ActiveCall): CallControl[] {
  const rank = call.participants.find((p) => isCallSelf(call, p.id))?.stageRank;
  return controlsFor(call, { role: callRole(call), ...(rank ? { rank } : {}), video: activeCall.value === call && canVideo(), videoSwitches: call.mode === 'direct', share: canShareScreen(), stage: !!db.accounts.get(call.accountId)?.capabilities.includes('stage') });
}

/** Can the account in this call do it? */
export function callCan(cap: P.Capability): boolean {
  const a = activeCall.value;
  return !!a && !!db.accounts.get(a.accountId)?.capabilities.includes(cap);
}

/** One person's volume (0 to VOLUME_MAX) or mute in this call, for this account only. Shown at once; the state confirms. */
export function setPersonVolume(identityId: string, change: { volume?: number; muted?: boolean }) {
  const a = activeCall.value;
  if (!a) return;
  const participants = a.participants.map((p) => (p.id === identityId ? { ...p, ...(change.volume !== undefined ? { volume: change.volume } : {}), ...(change.muted !== undefined ? { localMute: change.muted } : {}) } : p));
  patch({ participants });
  transport?.setVolumes?.(volumesOf(participants));
  send({ op: 'local', user: identityId, ...change });
}

/** The microphone's handling changed in Settings: the live call follows. */
export function applyCallInput(input: P.CallInput) {
  if (!activeCall.value || activeCall.value.phase === 'ended') return;
  mic?.getAudioTracks().forEach((t) => void t.applyConstraints({ ...t.getConstraints(), noiseSuppression: input.noiseSuppression }).catch(() => {}));
  transport?.setInput?.(input);
  send({ op: 'input', input });
}

/**
 * A stage action; `user` (an identity id) for a moderator's invite or move to the audience. Speak opens the
 * microphone first (from the click, so the browser may ask), and goes ahead only once it is open; going back to
 * listening closes it.
 */
export async function stageAction(action: P.StageAction, user?: string) {
  if (action === 'speak') {
    if (!(await takeMic())) return;
    speakAsked = true;
  }
  send({ op: 'stage', action, ...(user ? { user } : {}) });
  if (action === 'listen') releaseMic();
}

/** Your stage role as the last state said it, to see it change. */
let stageWas: P.StageRole | null = null;
/** A Speak went out and the stage has not made you a speaker yet. */
let speakAsked = false;

/** Your role changed on the stage: made a speaker, the microphone opens; moved back to the audience, it closes. */
function followStageRole() {
  const a = activeCall.value;
  const role = a && a.phase !== 'ended' ? callRole(a) : null;
  const was = stageWas;
  stageWas = role;
  if (!role || role === was) return;
  if (role === 'speaker') {
    speakAsked = false;
    if (!micOpen) void takeMic();
  } else if (was === 'speaker') releaseMic();
}

let micTaking: Promise<boolean> | null = null;

/** The browser's microphone into the call, in place of the silent one. False when there is none (said in a toast). */
function takeMic(): Promise<boolean> {
  if (micOpen) return Promise.resolve(true);
  return (micTaking ??= (async () => {
    const t = transport;
    let m: MediaStream;
    try {
      m = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(myInput()), video: false });
    } catch (e: any) {
      toast({ kind: 'error', title: 'No microphone', body: `${e?.message ?? e}. You can still listen.` });
      return false;
    }
    // The call ended (or another began) while the browser asked.
    if (!t || !sameCall(t)) {
      m.getTracks().forEach((x) => x.stop());
      return false;
    }
    const silent = mic;
    mic = m;
    micOpen = true;
    const muted = !!activeCall.value?.muted;
    m.getAudioTracks().forEach((x) => (x.enabled = !muted));
    await t.setMic?.();
    silent?.getTracks().forEach((x) => x.stop());
    if (activeCall.value?.listenOnly) patch({ listenOnly: false, note: undefined });
    watchMutedMic();
    return true;
  })().finally(() => (micTaking = null)));
}

/** Back to the silent microphone: the browser's closes, so nothing listens while you only listen. */
function releaseMic() {
  if (!micOpen) return;
  const real = mic;
  mic = silentMic();
  micOpen = false;
  void transport?.setMic?.();
  real?.getTracks().forEach((x) => x.stop());
  watchMutedMic();
}

/** Ask once for the sounds this account may play here. */
export function askSounds() {
  const a = activeCall.value;
  if (!a || a.sounds !== undefined) return;
  patch({ sounds: null });
  send({ op: 'sounds' });
}

export function playSound(s: P.CallSound) {
  send({ op: 'sound', sound: s.id, guild: s.guild });
}

/**
 * Video goes through bridge mode, from an account whose adapter can send it. A direct call shows the buttons too: one
 * moves the call to bridge mode first (switchCall).
 */
function canVideo(): boolean {
  const a = activeCall.value;
  return !!a && a.phase === 'live' && callCan('callVideo') && (a.mode === 'direct' || !!switching || !!transport?.setCamera);
}

/** The call a microphone was asked for is still the one going on, after waiting on the browser's prompt. */
function sameCall(t: Transport): boolean {
  return transport === t && activeCall.value?.phase !== 'ended';
}

const VIDEO_BASE: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
let cameraSwitching = false;

async function listCameras(current?: MediaStreamTrack): Promise<Cam[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const curSettings = current?.getSettings?.() ?? {};
  const devs = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === 'videoinput' && d.deviceId);
  return devs.map((d) => {
    const caps = ((d as any).getCapabilities?.()?.facingMode as string[] | undefined) ?? [];
    const facing = caps.length ? caps : curSettings.deviceId === d.deviceId && curSettings.facingMode ? [curSettings.facingMode] : [];
    return { id: d.deviceId, facing };
  });
}

async function refreshFlip(cam: MediaStream, seq: number) {
  const track = cam.getVideoTracks()[0];
  const cams = await listCameras(track);
  if (seq === callSeq && callMedia.value.camera === cam) canFlipCamera.value = !!nextCamera(cams, track?.getSettings?.().deviceId);
}

/** This device's camera into the call, as the account's camera; or off. In a direct call, turning it on switches to bridge mode. */
export async function setCamera(on: boolean) {
  const a = activeCall.value;
  const seq = callSeq;
  if (!a || (!canVideo() && on)) return;
  if (on) {
    let cam: MediaStream;
    try {
      const id = pref('callCameraId');
      cam = await navigator.mediaDevices.getUserMedia({ video: { ...VIDEO_BASE, ...(id ? { deviceId: { ideal: id } } : { facingMode: { ideal: 'user' } }) }, audio: false });
    } catch (e: any) {
      toast({ kind: 'error', title: 'No camera', body: String(e?.message ?? e) });
      return;
    }
    // The call ended (or another began) while the browser asked for the camera, or while it moved to bridge mode.
    const t = await videoTransport(seq);
    if (!t?.setCamera) return cam.getTracks().forEach((x) => x.stop());
    const track = cam.getVideoTracks()[0]!;
    track.contentHint = 'motion';
    track.addEventListener('ended', () => {
      if (callMedia.value.camera === cam) void setCamera(false);
    });
    await t.setCamera(track);
    callMedia.value = { ...callMedia.value, camera: cam };
    patch({ camera: true });
    sound('camera_on');
    void refreshFlip(cam, seq);
  } else {
    callMedia.value.camera?.getTracks().forEach((x) => x.stop());
    await transport?.setCamera?.(null);
    callMedia.value = { ...callMedia.value, camera: null };
    canFlipCamera.value = false;
    if (a.camera) sound('camera_off');
    patch({ camera: false });
  }
  sendVideo();
}

/** Swap the live call's camera to `deviceId` (or the default front camera when undefined). */
async function switchCameraTo(target: { deviceId?: string; facingMode?: string }) {
  const a = activeCall.value;
  const old = callMedia.value.camera;
  const seq = callSeq;
  if (!a?.camera || !old || !transport?.setCamera || cameraSwitching) return;
  cameraSwitching = true;
  try {
    const prevTrack = old.getVideoTracks()[0];
    const prevSettings = prevTrack?.getSettings?.() ?? {};
    // Stop the old camera first: mobile hardware often refuses a second camera while the first is still open.
    callMedia.value = { ...callMedia.value, camera: null };
    old.getTracks().forEach((x) => x.stop());
    const open = (video: MediaTrackConstraints) => navigator.mediaDevices.getUserMedia({ video: { ...VIDEO_BASE, ...video }, audio: false });
    let cam: MediaStream;
    try {
      if (target.deviceId) {
        cam = await open({ deviceId: { exact: target.deviceId } }).catch(() => (target.facingMode ? open({ facingMode: { ideal: target.facingMode } }) : Promise.reject(new Error('Could not switch camera'))));
      } else {
        cam = await open({ facingMode: { ideal: target.facingMode ?? 'user' } });
      }
    } catch (e: any) {
      // Reopen the previous camera if the new one failed, else turn the camera off honestly.
      const prev = prevSettings.deviceId ? await open({ deviceId: { ideal: prevSettings.deviceId } }).catch(() => null) : null;
      if (!prev) {
        toast({ kind: 'error', title: 'Could not switch camera', body: String(e?.message ?? e) });
        if (seq === callSeq && activeCall.value?.camera) {
          await transport?.setCamera?.(null);
          canFlipCamera.value = false;
          patch({ camera: false });
          sendVideo();
        }
        return;
      }
      cam = prev;
    }
    if (seq !== callSeq || !activeCall.value?.camera || !transport?.setCamera) {
      cam.getTracks().forEach((x) => x.stop());
      return;
    }
    const track = cam.getVideoTracks()[0]!;
    track.contentHint = 'motion';
    track.addEventListener('ended', () => {
      if (callMedia.value.camera === cam) void setCamera(false);
    });
    await transport.setCamera(track);
    callMedia.value = { ...callMedia.value, camera: cam };
    void refreshFlip(cam, seq);
  } finally {
    cameraSwitching = false;
  }
}

/** Flip to the other camera (front ↔ rear on a phone, or the next camera on a computer). */
export async function flipCamera() {
  const old = callMedia.value.camera;
  if (!activeCall.value?.camera || !old || cameraSwitching) return;
  const track = old.getVideoTracks()[0];
  const settings = track?.getSettings?.() ?? {};
  const cams = await listCameras(track);
  const nextId = nextCamera(cams, settings.deviceId);
  if (!nextId) {
    canFlipCamera.value = false;
    return;
  }
  const wantFacing = settings.facingMode === 'environment' ? 'user' : settings.facingMode === 'user' ? 'environment' : undefined;
  await switchCameraTo({ deviceId: nextId, facingMode: wantFacing });
}

/** The camera choice changed in Settings: if a call's camera is on, swap it live. */
export function applyCallCamera(deviceId: string | undefined) {
  if (!activeCall.value?.camera || activeCall.value.phase === 'ended') return;
  void switchCameraTo(deviceId ? { deviceId } : { facingMode: 'user' });
}

/** Can this browser share a screen or a window at all (phones' browsers cannot). */
const canShareScreen = () => typeof navigator.mediaDevices?.getDisplayMedia === 'function';

/** This device's screen, a window or a tab into the call, as the account's Go Live; or off. */
export async function setScreen(on: boolean) {
  const a = activeCall.value;
  const seq = callSeq;
  if (!a || (!canVideo() && on)) return;
  if (on) {
    // Asked for first, while the click still counts (the browser's picker needs it); a direct call switches after.
    let scr: MediaStream;
    try {
      scr = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
    } catch (e: any) {
      if (e?.name !== 'NotAllowedError') toast({ kind: 'error', title: 'Could not share', body: String(e?.message ?? e) });
      return;
    }
    // The call ended (or another began) while the browser asked what to share, or while it moved to bridge mode.
    const t = await videoTransport(seq);
    if (!t?.setScreen) return scr.getTracks().forEach((x) => x.stop());
    const video = scr.getVideoTracks()[0]!;
    video.contentHint = 'detail';
    // The browser's own Stop sharing ends it here too.
    video.addEventListener('ended', () => void setScreen(false));
    await t.setScreen(video, scr.getAudioTracks()[0] ?? null);
    callMedia.value = { ...callMedia.value, screen: scr };
    patch({ screen: true });
    sound('stream_started');
  } else {
    callMedia.value.screen?.getTracks().forEach((x) => x.stop());
    await transport?.setScreen?.(null, null);
    callMedia.value = { ...callMedia.value, screen: null };
    if (a.screen) sound('stream_ended');
    patch({ screen: false });
  }
  sendVideo();
}

function sendVideo() {
  const a = activeCall.value;
  if (!a) return;
  send({ op: 'video', camera: a.camera, screen: a.screen, ...(callMedia.value.screen?.getAudioTracks().length ? { screenAudio: true } : {}) });
}

/** Watch someone's Go Live (their screen comes on a video slot), or stop. In a direct call, watching switches to bridge mode first. */
export async function watchStream(identityId: string, on: boolean) {
  const seq = callSeq;
  if (on && activeCall.value?.mode === 'direct' && !(await videoTransport(seq))) return;
  send({ op: 'watch', user: identityId, on });
}

/**
 * The microphone's loudness for the dock's meter, four times a second, from what the browser says it sends (its stats'
 * audioLevel): no Web Audio graph of its own, which would keep the audio thread busy for the whole call.
 */
function startMeter() {
  meterTimer = setInterval(async () => {
    const level = await transport?.micLevel?.().catch(() => null);
    if (level !== null && level !== undefined) {
      // audioLevel is linear 0 to 1: shown as -60 dBFS to 0, in steps the eye can tell.
      const shown = Math.round(levelShown(level) * 20) / 20;
      if (shown !== micLevel.value) micLevel.value = shown;
    }
    readLevels();
  }, 250);
}

/**
 * Direct mode, on the meter's own tick and only while someone speaks: each speaking person's loudness, so their ring's
 * strength follows it; yours is the microphone's. Bridge mode has one mixed stream, so no level per person.
 */
function readLevels() {
  const a = activeCall.value;
  const speaking = a?.participants.filter((p) => p.speaking) ?? [];
  if (!a || a.mode !== 'direct' || !transport?.peerLevels || !speaking.length) {
    if (callLevels.value.size) callLevels.value = new Map();
    return;
  }
  const got = transport.peerLevels();
  const next = new Map<string, number>();
  for (const p of speaking) {
    const native = db.identities.get(p.id)?.nativeId;
    const raw = isCallSelf(a, p.id) ? micLevel.value : native !== undefined && got.has(native) ? levelShown(got.get(native)!) : null;
    if (raw !== null) next.set(p.id, Math.round(smoothLevel(callLevels.value.get(p.id) ?? 0, raw) * 20) / 20);
  }
  callLevels.value = next;
}

/**
 * The microphone while muted: off to the call, but listened to here (a clone of it, through a Web Audio analyser only
 * while muted), against your sensitivity or the automatic gate's level, so you can be told you are talking into a muted
 * microphone (callmarks.ts talkGate: after half a second of talk, until three seconds of quiet).
 */
let mutedWatch: (() => void) | null = null;
function watchMutedMic() {
  const a = activeCall.value;
  const track = mic?.getAudioTracks()[0];
  if (!a || !a.muted || a.phase !== 'live' || a.listenOnly || !micOpen || !track || !ctx) {
    mutedWatch?.();
    mutedWatch = null;
    mutedGate.clear();
    return;
  }
  if (mutedWatch) return;
  const copy = track.clone();
  copy.enabled = true;
  const src = ctx.createMediaStreamSource(new MediaStream([copy]));
  const meter = ctx.createAnalyser();
  meter.fftSize = 1024;
  src.connect(meter);
  const buf = new Float32Array(meter.fftSize);
  const timer = setInterval(() => {
    meter.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    const db = 10 * Math.log10(sum / buf.length + 1e-12);
    const s = myInput().sensitivity;
    mutedGate.update(db > (s === 'auto' ? AUTO_GATE_DB : s));
  }, 100);
  mutedWatch = () => {
    clearInterval(timer);
    src.disconnect();
    copy.stop();
  };
}

/** The level of what a peer connection sends from the microphone, from its stats. */
export async function sentAudioLevel(pc: RTCPeerConnection, track: MediaStreamTrack | undefined): Promise<number | null> {
  if (!track) return null;
  let level: number | null = null;
  (await pc.getStats(track)).forEach((r: any) => {
    if (r.type === 'media-source' && r.kind === 'audio' && typeof r.audioLevel === 'number') level = r.audioLevel;
  });
  return level;
}

function end(reason?: string, moved = false) {
  if (callOver()) return;
  const note = reason ?? activeCall.value?.note ?? 'Call ended';
  console.warn('call ended:', note);
  if (!moved) sound('disconnect');
  switchDone?.(false);
  const sock = ws;
  ws = null;
  try {
    sock?.close();
  } catch {}
  transport?.stop();
  transport = null;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
  mic?.getTracks().forEach((t) => t.stop());
  mic = null;
  micOpen = false;
  stageWas = null;
  speakAsked = false;
  if (meterTimer) clearInterval(meterTimer);
  meterTimer = null;
  micLevel.value = 0;
  watchMutedMic();
  rawSpeaking = new Set();
  speakingHeld.clear();
  picker.clear();
  callLevels.value = new Map();
  callMedia.value.camera?.getTracks().forEach((t) => t.stop());
  callMedia.value.screen?.getTracks().forEach((t) => t.stop());
  callMedia.value = { camera: null, screen: null, slots: new Map() };
  canFlipCamera.value = false;
  if (speaker) speaker.srcObject = null;
  speaker = null;
  // A moment for the hang-up sound to finish.
  const closing = ctx;
  setTimeout(() => void closing?.close().catch(() => {}), 1500);
  ctx = null;
  speakingLocal.clear();
  callPageOpen.value = false;
  if (activeCall.value && activeCall.value.phase !== 'ended') {
    patch({ phase: 'ended', note, progress: undefined });
    // Phones lose the dock at hang-up. Only show a new explanation, never replay a note on socket close.
    if (phone.peek() && !moved && reason && reason !== 'You left' && reason !== 'Call ended') toast({ kind: 'info', title: 'Call', body: reason });
    const ended = activeCall.value;
    setTimeout(() => {
      if (activeCall.value === ended) activeCall.value = null;
    }, 4000);
  }
}

// ------------------------------------------------------------------ bridge

function bridgeTransport(host: TransportHost): Transport {
  let pc: RTCPeerConnection | null = null;
  const t: Record<string, RTCRtpTransceiver> = {};
  let up!: () => void;
  const isUp = new Promise<void>((resolve) => (up = resolve));
  return {
    async start(joined) {
      // Both bridge peers support BUNDLE. Gathering ICE candidates separately for every slot
      // can exhaust the account's write limit before pickup.
      pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: joined.iceServers });
      // Fixed m-lines (protocol BRIDGE_MIDS), in this order: nothing renegotiates when a camera or a stream starts.
      const track = host.mic.getAudioTracks()[0];
      t.audio = pc.addTransceiver(track ?? 'audio', { direction: 'sendrecv', streams: [host.mic] });
      t.camera = pc.addTransceiver('video', { direction: 'sendonly', sendEncodings: [{ maxBitrate: 1_500_000, maxFramerate: 30 }] });
      t.screen = pc.addTransceiver('video', { direction: 'sendonly', sendEncodings: [{ maxBitrate: 2_500_000, maxFramerate: 30 }] });
      t.screenAudio = pc.addTransceiver('audio', { direction: 'sendonly' });
      for (const _ of BRIDGE_MIDS.video) pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (e) => {
        const mid = e.transceiver?.mid;
        if (e.track.kind === 'video') {
          if (mid && (BRIDGE_MIDS.video as readonly string[]).includes(mid)) host.setSlot?.(mid, e.track);
          return;
        }
        if (mid !== BRIDGE_MIDS.audio) return;
        host.speaker.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        host.speaker.play().catch(() => {});
        e.track.addEventListener('unmute', () => host.heard?.(), { once: true });
      };
      pc.onicecandidate = (e) => host.sendSignal({ candidate: e.candidate ? e.candidate.toJSON() : null });
      pc.onconnectionstatechange = () => {
        if (pc?.connectionState === 'connected') {
          up();
          host.audioConnected?.();
        }
        if (pc?.connectionState === 'failed') host.fail('The audio link to the account dropped.');
      };
      await pc.setLocalDescription(await pc.createOffer());
      host.sendSignal({ type: 'offer', sdp: pc.localDescription!.sdp, iceServers: joined.iceServers });
    },
    signal(data: any) {
      if (!pc) return;
      if (data?.type === 'answer') void pc.setRemoteDescription({ type: 'answer', sdp: data.sdp }).catch((e) => host.fail(`Could not start call audio (${String(e?.message ?? e)}).`));
      else if (data && 'candidate' in data && data.candidate) void pc.addIceCandidate(data.candidate).catch(() => {});
    },
    setMuted(muted) {
      host.mic.getAudioTracks().forEach((t) => (t.enabled = !muted));
    },
    setDeafened(deafened) {
      host.speaker.muted = deafened;
    },
    async setCamera(track) {
      await t.camera?.sender.replaceTrack(track);
    },
    async setScreen(video, audio) {
      await t.screen?.sender.replaceTrack(video);
      await t.screenAudio?.sender.replaceTrack(audio);
    },
    async setMic() {
      await t.audio?.sender.replaceTrack(host.mic.getAudioTracks()[0] ?? null);
    },
    ready: () => isUp,
    stats: () => (pc ? peerStats(pc) : Promise.resolve(null)),
    micLevel: () => (pc ? sentAudioLevel(pc, host.mic.getAudioTracks()[0]) : Promise.resolve(null)),
    stop() {
      pc?.close();
      pc = null;
      up();
    },
  };
}

/** The loudest of what a receiver gets now, 0 to 1 (its RTP level header; no stats, no audio graph). */
export function receiverLevel(r: RTCRtpReceiver): number {
  let level = 0;
  for (const s of r.getSynchronizationSources?.() ?? []) level = Math.max(level, s.audioLevel ?? 0);
  return level;
}

/** Lazy: the direct client and its crypto load only when a direct call starts. */
async function directTransport(host: TransportHost): Promise<Transport> {
  const { discordTransport } = await import('./voice/discord.ts');
  return discordTransport(host);
}

export async function peerStats(pc: RTCPeerConnection): Promise<CallStats> {
  const report = await pc.getStats();
  let sent = 0;
  let received = 0;
  let rttMs: number | null = null;
  let jitterMs: number | null = null;
  let packetsLost = 0;
  let codec: string | null = null;
  let path: string | null = null;
  let videoIn: CallStats['videoIn'] = null;
  let videoOut: CallStats['videoOut'] = null;
  let inLevel: number | null = null;
  const byId = new Map<string, any>();
  report.forEach((r: any) => byId.set(r.id, r));
  report.forEach((r: any) => {
    if (r.type === 'transport') {
      sent += r.bytesSent ?? 0;
      received += r.bytesReceived ?? 0;
      const pair = byId.get(r.selectedCandidatePairId);
      if (pair) {
        rttMs = pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : rttMs;
        const l = byId.get(pair.localCandidateId);
        const r = byId.get(pair.remoteCandidateId);
        // A relayed path names its relay protocol; otherwise the candidate type says how direct it is.
        path = l ? `${l.relayProtocol ? `relay/${l.relayProtocol}` : l.candidateType} ${l.address ?? ''}→${r?.address ?? ''}:${r?.port ?? ''}` : null;
      }
    }
    if (r.type === 'inbound-rtp' && r.kind === 'video' && (r.framesPerSecond ?? 0) > (videoIn?.fps ?? -1)) videoIn = { fps: Math.round(r.framesPerSecond ?? 0), width: r.frameWidth ?? 0, height: r.frameHeight ?? 0 };
    if (r.type === 'outbound-rtp' && r.kind === 'video' && (r.framesPerSecond ?? 0) > (videoOut?.fps ?? -1)) videoOut = { fps: Math.round(r.framesPerSecond ?? 0), width: r.frameWidth ?? 0, height: r.frameHeight ?? 0 };
    if (r.type === 'inbound-rtp' && r.kind === 'audio' && typeof r.audioLevel === 'number') inLevel = Math.max(inLevel ?? 0, r.audioLevel);
    if (r.type === 'inbound-rtp' && r.kind === 'audio') {
      jitterMs = r.jitter != null ? Math.round(r.jitter * 1000) : jitterMs;
      packetsLost += r.packetsLost ?? 0;
      codec = byId.get(r.codecId)?.mimeType ?? codec;
    }
  });
  return { sent, received, rttMs, jitterMs, packetsLost, codec, path, videoIn, videoOut, inLevel };
}
