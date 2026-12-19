/**
 * Unit tests for src/call.ts (call lifecycle state machine).
 * Covers capability checks (canCall/canRing/callOffline), bridge join handshake against a local
 * port-0 WebSocket server, peer join/leave/speaking updates, mute/deafen/local-volume transitions,
 * listen-only mic fallback, error/ended/connection-failure teardown, and peerStats/audio-level helpers.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { effect } from '@preact/signals';
import { phoneMock } from './fixtures/phone.ts';
import { db, resetStateMock, selfIds, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const {
  activeCall,
  answerNotification,
  callStatus,
  callOffline,
  canCall,
  canRing,
  featuredSpeaker,
  leaveCall,
  peerStats,
  receiverLevel,
  sentAudioLevel,
  setDeafened,
  setMuted,
  setPersonVolume,
  startCall,
} = await import('../src/call.ts');

class FakeTrack {
  enabled = true;
  stopped = false;
  kind: string;
  constructor(kind = 'audio') {
    this.kind = kind;
  }
  stop() {
    this.stopped = true;
  }
  addEventListener() {}
  getConstraints() {
    return {};
  }
  applyConstraints() {
    return Promise.resolve();
  }
  clone() {
    return new FakeTrack(this.kind);
  }
}

class FakeMediaStream {
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = []) {
    this.tracks = tracks;
  }
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class FakeAudio {
  autoplay = false;
  muted = false;
  srcObject: unknown = null;
  play() {
    return Promise.resolve();
  }
}

class FakeSender {
  enabledAtReplace?: boolean;
  constructor(public track: FakeTrack | null) {}
  async replaceTrack(track: FakeTrack | null) {
    this.enabledAtReplace = track?.enabled;
    this.track = track;
  }
}

const peers: FakeRTCPeerConnection[] = [];
class FakeRTCPeerConnection {
  offers = 0;
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  closed = false;
  onicecandidate: ((e: { candidate: null }) => void) | null = null;
  ontrack: ((e: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  transceivers: { mid: string; sender: FakeSender }[] = [];
  iceCandidates: unknown[] = [];

  constructor(readonly config: RTCConfiguration = {}) {
    peers.push(this);
  }
  addTransceiver(kindOrTrack: string | FakeTrack, _init?: unknown) {
    const sender = new FakeSender(typeof kindOrTrack === 'string' ? null : kindOrTrack);
    const t = { mid: String(this.transceivers.length), sender };
    this.transceivers.push(t);
    return t;
  }
  async createOffer() {
    this.offers++;
    return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
  }
  async setLocalDescription(desc: { type: string; sdp: string }) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc: { type: string; sdp: string }) {
    this.remoteDescription = desc;
  }
  async addIceCandidate(c: unknown) {
    this.iceCandidates.push(c);
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.closed = true;
  }
}

/** Await a signal predicate without real-time sleeps. */
function waitUntil(predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let stop: (() => void) | undefined;
    stop = effect(() => {
      if (!predicate()) return;
      queueMicrotask(() => stop?.());
      resolve();
    });
  });
}

type SavedDesc = { existed: boolean; desc: PropertyDescriptor | undefined };
const savedGlobals = new Map<string, SavedDesc>();

function setGlobal(key: string, value: unknown) {
  if (!savedGlobals.has(key)) {
    const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
    savedGlobals.set(key, { existed, desc: existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined });
  }
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
}

function restoreGlobals() {
  const g = globalThis as Record<string, unknown>;
  for (const [key, { existed, desc }] of savedGlobals) {
    if (existed && desc) Object.defineProperty(globalThis, key, desc);
    else delete g[key];
  }
  savedGlobals.clear();
}

interface CallServer {
  port: number;
  received: P.CallClientMessage[];
  waitMsg: (pred: (m: P.CallClientMessage) => boolean) => Promise<P.CallClientMessage>;
  send: (m: P.CallServerMessage) => void;
  closeSocket: () => void;
  stop: () => void;
}

function startCallServer(): CallServer {
  const received: P.CallClientMessage[] = [];
  const waiters: { pred: (m: P.CallClientMessage) => boolean; resolve: (m: P.CallClientMessage) => void }[] = [];
  let peer: Bun.ServerWebSocket<unknown> | null = null;

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/api/call' && srv.upgrade(req)) return;
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        peer = ws;
      },
      message(_ws, raw) {
        const msg = JSON.parse(String(raw)) as P.CallClientMessage;
        received.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.pred(msg)) {
            const w = waiters.splice(i, 1)[0]!;
            w.resolve(msg);
          }
        }
      },
      close(ws) {
        if (peer === ws) peer = null;
      },
    },
  });

  return {
    port: server.port!,
    received,
    waitMsg(pred) {
      const hit = received.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    send(m) {
      peer?.send(JSON.stringify(m));
    },
    closeSocket() {
      peer?.close();
    },
    stop() {
      server.stop(true);
    },
  };
}

let server: CallServer | null = null;
let micTrack: FakeTrack;
let realConsoleWarn: typeof console.warn;

function seedAccounts() {
  db.accounts.set('acc_1', {
    id: 'acc_1',
    network: 'discord',
    label: 'Primary',
    status: 'online',
    selfIdentityId: 'idn_self',
    capabilities: ['calls', 'ringCalls', 'stage', 'callVolume', 'callVideo'],
  } as unknown as P.AccountView);
  db.accounts.set('acc_off', {
    id: 'acc_off',
    network: 'discord',
    label: 'Offline One',
    status: 'offline',
    selfIdentityId: 'idn_off',
    capabilities: ['calls', 'ringCalls'],
  } as unknown as P.AccountView);
  selfIds.add('idn_self');
  db.identities.set('idn_self', { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: 'u_self', displayName: 'Me', handle: 'me', avatar: null, personId: null } as unknown as P.IdentityView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice', handle: 'alice', avatar: null, personId: null } as unknown as P.IdentityView);
  db.conversations.set('cnv_voice', {
    id: 'cnv_voice',
    network: 'discord',
    shape: 'channel',
    variant: 'voice',
    name: 'Voice',
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
  } as unknown as P.ConversationView);
  stateMock().setPrefs({ callSounds: false });
}

beforeEach(() => {
  resetStateMock();
  activeCall.value = null;
  peers.length = 0;
  micTrack = new FakeTrack('audio');
  realConsoleWarn = console.warn;
  console.warn = () => {};
  seedAccounts();
  server = startCallServer();
  setGlobal('location', { protocol: 'http:', host: `127.0.0.1:${server.port}` });
  setGlobal('Audio', FakeAudio);
  setGlobal('MediaStream', FakeMediaStream);
  setGlobal('RTCPeerConnection', FakeRTCPeerConnection);
  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => new FakeMediaStream([micTrack]),
    },
  });
});

afterEach(() => {
  phoneMock().phone.value = false;
  if (activeCall.value && activeCall.value.phase !== 'ended') leaveCall();
  activeCall.value = null;
  server?.stop();
  server = null;
  console.warn = realConsoleWarn;
  restoreGlobals();
  resetStateMock();
});

test('canCall, canRing, and callOffline enforce conversation variant, capabilities, sendAs preference, and online status', () => {
  const voice = db.conversations.get('cnv_voice')!;
  expect(canCall(voice)).toBe('acc_1');
  expect(canRing(voice)).toBeNull();
  expect(callOffline(voice)).toBeNull();

  const dm = {
    id: 'cnv_dm',
    shape: 'direct',
    variant: 'text',
    vantages: [{ accountId: 'acc_off' }],
  } as unknown as P.ConversationView;
  expect(canCall(dm)).toBeNull();
  expect(canRing(dm)).toBeNull();
  expect(callOffline(dm)).toEqual(['Offline One']);

  const dmOnline = {
    id: 'cnv_dm2',
    shape: 'direct',
    variant: 'text',
    vantages: [{ accountId: 'acc_off' }, { accountId: 'acc_1' }],
  } as unknown as P.ConversationView;
  expect(canRing(dmOnline)).toBe('acc_1');
  expect(callOffline(dmOnline)).toBeNull();
});

test('a moved call takes its mute, clock and deafen before the new bridge offers audio', async () => {
  void startCall('cnv_voice', 'acc_1', 'bridge', { move: 'owner' });
  const join = await server!.waitMsg((m) => m.op === 'join');
  expect(join).toMatchObject({ move: 'owner', conversation: 'cnv_voice' });
  expect(join).not.toHaveProperty('ring');
  server!.send({ t: 'joined', call: 'call_1', mode: 'bridge', iceServers: [], moved: { muted: true, deafened: true, since: 42, unmuteOnListen: true } });
  await server!.waitMsg((m) => m.op === 'signal' && (m.data as RTCSessionDescriptionInit).type === 'offer');
  expect(micTrack.enabled).toBe(false);
  await waitUntil(() => activeCall.value?.phase === 'live');
  expect(activeCall.value).toMatchObject({ since: 42, muted: true, deafened: true, camera: false, screen: false });
  setDeafened(false);
  expect(micTrack.enabled).toBe(true);
  server!.send({ t: 'ended', moved: true, reason: 'Call moved' });
  await waitUntil(() => !activeCall.value);
  expect(micTrack.stopped).toBe(true);
  expect(server!.received.some((m) => m.op === 'leave')).toBe(false);
});

test('turning Deafen off restores the microphone only when Deafen muted it', async () => {
  void startCall('cnv_voice', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join');
  server!.send({ t: 'joined', call: 'call_1', mode: 'bridge', iceServers: [] });
  await waitUntil(() => activeCall.value?.phase === 'live');
  setDeafened(true);
  expect(micTrack.enabled).toBe(false);
  setDeafened(true);
  setDeafened(false);
  await server!.waitMsg((m) => m.op === 'mute' && !m.muted && !m.deafened);
  expect(micTrack.enabled).toBe(true);
  expect(activeCall.value).toMatchObject({ muted: false, deafened: false });
  setMuted(true);
  setDeafened(true);
  setDeafened(false);
  expect(micTrack.enabled).toBe(false);
  expect(activeCall.value).toMatchObject({ muted: true, deafened: false });
});

test('an expired notification explains why Answer did nothing and never starts another call', async () => {
  setGlobal('fetch', async () => Response.json({ calls: [] }));
  await answerNotification({ call: 'expired', accountId: 'acc_1', conversationId: 'cnv_voice' });
  expect(activeCall.value).toBeNull();
  expect(toasted.map((t) => t.body)).toEqual(['That call is no longer ringing.']);
});

test('opening a socket does not imply the hub processed the join or the audio is up', async () => {
  void startCall('cnv_voice', 'acc_1', 'bridge');
  const status = () => callStatus(activeCall.value!, activeCall.value!.progress?.since ?? 0);
  expect(status().text).toBe('Connecting to Dither…');
  expect(await server!.waitMsg((m) => m.op === 'join')).toMatchObject({ progress: true });
  expect(status().text).toBe('Waiting for Dither…');
  server!.send({ t: 'progress', step: 'account' });
  await waitUntil(() => activeCall.value?.progress?.step === 'account');
  expect(status().text).toBe('Waiting for Discord…');
  server!.send({ t: 'progress', step: 'relay' });
  await waitUntil(() => activeCall.value?.progress?.step === 'relay');
  expect(status().text).toBe('Waiting for the audio relay…');
  server!.send({ t: 'joined', call: 'test-call', key: 'mine', mode: 'bridge', iceServers: [] });
  server!.send({ t: 'state', state: { conversation: 'cnv_voice', participants: [], self: { connected: false, muted: false, deafened: false } } });
  await waitUntil(() => activeCall.value?.phase === 'live' && activeCall.value.self?.connected === false);
  expect(status().text).toBe('Connecting audio…');
  expect(server!.received.some((m) => m.op === 'ready')).toBe(false);
  const [pc] = peers;
  pc.connectionState = 'connected';
  pc.onconnectionstatechange?.();
  await server!.waitMsg((m) => m.op === 'ready' && m.key === 'mine');
  expect(status().text).toBe('Connecting to Discord…');
  server!.send({ t: 'state', state: { conversation: 'cnv_voice', participants: [], self: { connected: true, muted: false, deafened: false } } });
  await waitUntil(() => activeCall.value?.self?.connected === true);
  expect(status().phase).toBe('live');
});

test('a dropped join socket tells the phone what was lost', async () => {
  phoneMock().phone.value = true;
  void startCall('cnv_voice', 'acc_1', 'bridge', { answer: 'invitation' });
  await server!.waitMsg((m) => m.op === 'join');
  const answering = activeCall.value;
  await startCall('cnv_voice', 'acc_1', 'bridge', { answer: 'invitation' });
  expect(activeCall.value).toBe(answering);
  server!.closeSocket();
  await waitUntil(() => activeCall.value?.phase === 'ended');
  expect(toasted.map((t) => t.body)).toEqual(['Lost the call connection to Dither.']);
});

test('a remote hang-up closes the call on a phone without a toast', async () => {
  phoneMock().phone.value = true;
  void startCall('cnv_voice', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join');
  server!.send({ t: 'joined', call: 'call_1', mode: 'bridge', iceServers: [] });
  await waitUntil(() => activeCall.value?.phase === 'live');
  server!.send({ t: 'ended', reason: 'Call ended' });
  server!.closeSocket();
  await waitUntil(() => activeCall.value?.phase === 'ended');
  expect(toasted).toHaveLength(0);
  expect(micTrack.stopped).toBe(true);
});

test('a phone shows a join error only once when the socket closes', async () => {
  phoneMock().phone.value = true;
  void startCall('cnv_voice', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join');
  const message = 'This account cannot join calls.';
  server!.send({ t: 'error', message });
  server!.closeSocket();
  await waitUntil(() => activeCall.value?.phase === 'ended');
  expect(toasted).toEqual([{ kind: 'error', title: 'Call', body: message }]);
});

test('full bridge call lifecycle: join, offer/answer, peer join/leave/speaking, mute/deafen, local volume, and hangup', async () => {
  void startCall('cnv_voice', 'acc_1', 'bridge');
  expect(activeCall.value?.phase).toBe('connecting');

  const joinMsg = await server!.waitMsg((m) => m.op === 'join');
  expect(joinMsg).toMatchObject({ op: 'join', account: 'acc_1', conversation: 'cnv_voice', mode: 'bridge' });

  // Hub confirms joined -> client creates RTCPeerConnection and sends SDP offer.
  const iceServers = [{ urls: ['turn:relay.example.test'], username: 'user', credential: 'pass' }];
  server!.send({ t: 'joined', call: 'call_1', mode: 'bridge', iceServers });
  const offerMsg = await server!.waitMsg((m) => m.op === 'signal' && (m.data as RTCSessionDescriptionInit).type === 'offer');
  expect(offerMsg).toMatchObject({ op: 'signal', data: { iceServers } });
  await waitUntil(() => activeCall.value?.phase === 'live');
  const [pc] = peers;
  expect(pc.localDescription?.type).toBe('offer');
  // Gathering candidates for every open media slot can exhaust the account's write limit during setup.
  expect(pc.config).toMatchObject({ bundlePolicy: 'max-bundle', iceServers });
  expect(pc.transceivers).toHaveLength(8);

  // Hub delivers SDP answer and initial state with Alice speaking.
  server!.send({ t: 'signal', data: { type: 'answer', sdp: 'v=0\r\n' } });
  server!.send({
    t: 'state',
    state: {
      conversation: 'cnv_voice',
      participants: [
        { id: 'idn_self', speaking: false, muted: false, deafened: false },
        { id: 'idn_alice', speaking: true, muted: false, deafened: false },
      ],
      self: { connected: true, muted: false, deafened: false },
    },
  });
  await waitUntil(() => activeCall.value?.participants.length === 2);
  expect(activeCall.value?.timing.connected).toBeDefined();
  expect(featuredSpeaker.value).toBe('idn_alice');

  // Peer leaves in a subsequent state frame.
  server!.send({
    t: 'state',
    state: {
      conversation: 'cnv_voice',
      participants: [{ id: 'idn_self', speaking: false, muted: false, deafened: false }],
      self: { connected: true, muted: false, deafened: false },
    },
  });
  await waitUntil(() => activeCall.value?.participants.length === 1);

  // Mute -> disables mic track and notifies hub.
  setMuted(true);
  expect(activeCall.value?.muted).toBe(true);
  expect(micTrack.enabled).toBe(false);
  const muteMsg = await server!.waitMsg((m) => m.op === 'mute' && m.muted === true && m.deafened === false);
  expect(muteMsg).toEqual({ op: 'mute', muted: true, deafened: false });

  // Deafen -> forces muted + deafened.
  setDeafened(true);
  expect(activeCall.value?.deafened).toBe(true);
  expect(activeCall.value?.muted).toBe(true);
  await server!.waitMsg((m) => m.op === 'mute' && m.deafened === true);

  // Unmuting while deafened undeafens too.
  setMuted(false);
  expect(activeCall.value?.muted).toBe(false);
  expect(activeCall.value?.deafened).toBe(false);
  expect(micTrack.enabled).toBe(true);
  await server!.waitMsg((m) => m.op === 'mute' && !m.muted && !m.deafened);

  // Local volume update sends { op: 'local' }.
  server!.send({
    t: 'state',
    state: {
      conversation: 'cnv_voice',
      participants: [
        { id: 'idn_self', speaking: false, muted: false, deafened: false },
        { id: 'idn_alice', speaking: false, muted: false, deafened: false },
      ],
    },
  });
  await waitUntil(() => activeCall.value?.participants.length === 2);
  setPersonVolume('idn_alice', { volume: 140, muted: true });
  expect(activeCall.value?.participants.find((p) => p.id === 'idn_alice')).toMatchObject({ volume: 140, localMute: true });
  const localMsg = await server!.waitMsg((m) => m.op === 'local');
  expect(localMsg).toEqual({ op: 'local', user: 'idn_alice', volume: 140, muted: true });

  // Hangup sends leave, closes RTCPeerConnection, stops mic track, and marks call ended.
  leaveCall();
  await server!.waitMsg((m) => m.op === 'leave');
  expect(activeCall.value?.phase).toBe('ended');
  expect(pc.closed).toBe(true);
  expect(micTrack.stopped).toBe(true);
});

/** Wait for this call's offer with microphone permission still pending. */
async function offerWhileOpeningMic() {
  const permission = Promise.withResolvers<FakeMediaStream>();
  setGlobal('navigator', { mediaDevices: { getUserMedia: () => permission.promise } });
  void startCall('cnv_voice', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join');
  server!.send({ t: 'joined', call: 'call_pending', mode: 'bridge', iceServers: [] });
  await server!.waitMsg((m) => m.op === 'signal' && (m.data as RTCSessionDescriptionInit).type === 'offer');
  return permission;
}

test('the bridge offers while the microphone opens and attaches it already muted without a second offer', async () => {
  const permission = await offerWhileOpeningMic();
  const sender = peers[0].transceivers[0].sender;
  expect(sender.track).toBeNull();
  // Android can ask for notifications once live, so stay connecting during the microphone prompt.
  expect(activeCall.value?.phase).toBe('connecting');
  expect(activeCall.value?.progress?.step).toBe('microphone');
  setMuted(true);
  permission.resolve(new FakeMediaStream([micTrack]));
  await waitUntil(() => activeCall.value?.phase === 'live');
  expect(sender.track).toBe(micTrack);
  expect(sender.enabledAtReplace).toBe(false);
  expect(peers).toHaveLength(1);
  expect(peers[0].offers).toBe(1);
});

test('refusing the microphone after the offer keeps the same bridge open for listening', async () => {
  const permission = await offerWhileOpeningMic();
  permission.reject(new Error('Permission denied'));
  await waitUntil(() => activeCall.value?.phase === 'live');
  expect(activeCall.value).toMatchObject({ muted: true, listenOnly: true });
  expect(peers).toHaveLength(1);
  expect(peers[0].closed).toBe(false);
  expect(peers[0].offers).toBe(1);
  expect(toasted.filter((t) => t.title === 'No microphone')).toHaveLength(1);
});

test('a microphone granted after hanging up is stopped and cannot enter the next call', async () => {
  const permission = await offerWhileOpeningMic();
  const late = new FakeTrack();
  leaveCall();
  await server!.waitMsg((m) => m.op === 'leave');
  setGlobal('navigator', { mediaDevices: { getUserMedia: async () => new FakeMediaStream([micTrack]) } });
  void startCall('cnv_next', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join' && m.conversation === 'cnv_next');
  permission.resolve(new FakeMediaStream([late]));
  server!.send({ t: 'joined', call: 'call_next', mode: 'bridge', iceServers: [] });
  await waitUntil(() => activeCall.value?.phase === 'live');
  expect(late.stopped).toBe(true);
  expect(peers).toHaveLength(2);
  expect(peers[0].closed).toBe(true);
  expect(peers[0].transceivers[0].sender.track).toBeNull();
  expect(peers[1].transceivers[0].sender.track).toBe(micTrack);
});

test('microphone refusal falls back to listen-only, error frames raise toast, and remote ended / PC failure tear down cleanly', async () => {
  phoneMock().phone.value = true;
  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        throw new Error('Permission denied');
      },
    },
  });

  void startCall('cnv_voice', 'acc_1', 'bridge');
  await server!.waitMsg((m) => m.op === 'join');
  await waitUntil(() => activeCall.value?.listenOnly === true);
  expect(activeCall.value?.muted).toBe(true);
  expect(toasted.some((t) => t.title === 'No microphone')).toBe(true);
  setDeafened(true);
  setDeafened(false);
  expect(activeCall.value).toMatchObject({ muted: true, deafened: false });

  server!.send({ t: 'joined', call: 'call_2', mode: 'bridge', iceServers: [] });
  await waitUntil(() => activeCall.value?.phase === 'live');

  // Server error frame sets note and raises toast without ending the call.
  server!.send({ t: 'error', message: 'Stage request denied' });
  await waitUntil(() => activeCall.value?.note === 'Stage request denied');
  expect(activeCall.value?.phase).toBe('live');
  expect(toasted.some((t) => t.body === 'Stage request denied')).toBe(true);

  // Peer connection failing tears down the call cleanly.
  const [pc] = peers;
  pc.connectionState = 'failed';
  pc.onconnectionstatechange?.();
  expect(activeCall.value?.phase).toBe('ended');
  expect(activeCall.value?.note).toBe('The audio link to the account dropped.');
  expect(toasted.filter((t) => t.body === 'The audio link to the account dropped.')).toHaveLength(1);
  expect(pc.closed).toBe(true);
});

test('peerStats, sentAudioLevel, and receiverLevel extract WebRTC metrics cleanly', async () => {
  const report = new Map<string, unknown>([
    ['t1', { id: 't1', type: 'transport', bytesSent: 1000, bytesReceived: 2500, selectedCandidatePairId: 'cp1' }],
    ['cp1', { id: 'cp1', type: 'candidate-pair', currentRoundTripTime: 0.042, localCandidateId: 'lc1', remoteCandidateId: 'rc1' }],
    ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: 'relay', relayProtocol: 'udp', address: '192.0.2.1' }],
    ['rc1', { id: 'rc1', type: 'remote-candidate', address: '198.51.100.2', port: 443 }],
    ['c1', { id: 'c1', type: 'codec', mimeType: 'audio/opus' }],
    ['in_a', { id: 'in_a', type: 'inbound-rtp', kind: 'audio', jitter: 0.005, packetsLost: 2, codecId: 'c1', audioLevel: 0.4 }],
    ['in_v', { id: 'in_v', type: 'inbound-rtp', kind: 'video', framesPerSecond: 29.6, frameWidth: 1280, frameHeight: 720 }],
    ['ms', { id: 'ms', type: 'media-source', kind: 'audio', audioLevel: 0.75 }],
  ]);
  const fakePc = { getStats: async () => report } as unknown as RTCPeerConnection;

  const stats = await peerStats(fakePc);
  expect(stats).toMatchObject({
    sent: 1000,
    received: 2500,
    rttMs: 42,
    jitterMs: 5,
    packetsLost: 2,
    codec: 'audio/opus',
    path: 'relay/udp 192.0.2.1→198.51.100.2:443',
    videoIn: { fps: 30, width: 1280, height: 720 },
    inLevel: 0.4,
  });

  expect(await sentAudioLevel(fakePc, new FakeTrack('audio') as unknown as MediaStreamTrack)).toBe(0.75);
  expect(await sentAudioLevel(fakePc, undefined)).toBeNull();
  expect(receiverLevel({ getSynchronizationSources: () => [{ audioLevel: 0.2 }, { audioLevel: 0.8 }] } as unknown as RTCRtpReceiver)).toBe(0.8);
});
