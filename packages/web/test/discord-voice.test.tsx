/**
 * End-to-end integration tests for Discord voice channels and calls in packages/web:
 * - Account-still-muted retry across CallControls, CallDock, and CallPage (tapping hint or mute retries unmute instead of muting or toggling panels)
 * - Sidebar VoicePeople (names, badges, LIVE tag, activeCall fallback when adversarial voice presence is off)
 * - VoiceLobby (members, status, Join voice/stage, Connected -> Open call, Move here, Offline, no-calls note)
 * - Voice channel effects (soundboard & emoji bursts rendered in CallPage and CallDock)
 * - Direct-mode Discord transport against a port-0 WebSocket server: HELLO/Identify/READY/SelectProtocol/SessionDescription/Speaking/Disconnect,
 *   listen-only direct mode with no mic, stop during worker load, automatic direct->bridge fallback on voice gateway drop and remote camera,
 *   and mute toggled during connecting.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { connected, db, resetStateMock, selfIds, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const {
  activeCall,
  applyCallInput,
  leaveCall,
  roomOnPage,
  setMuted,
  setPersonVolume,
  startCall,
} = await import('../src/call.ts');
const { callOpen, callPageOpen } = await import('../src/callState.ts');
const { deviceCalls, voice } = await import('../src/ringing.ts');
const { CallDock } = await import('../src/ui/Call.tsx');
const { CallPage } = await import('../src/ui/CallPage.tsx');
const { VoicePeople } = await import('../src/ui/Ringing.tsx');
const { VoiceLobby } = await import('../src/ui/VoiceLobby.tsx');

// ------------------------------------------------------------------ deterministic WebRTC / Media stand-ins

class FakeTrack {
  enabled = true;
  stopped = false;
  readyState: MediaStreamTrackState = 'live';
  constructor(public kind = 'audio') {}
  stop() {
    this.stopped = true;
    this.readyState = 'ended';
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
  constructor(private tracks: FakeTrack[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  addTrack(t: FakeTrack) {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }
  removeTrack(t: FakeTrack) {
    this.tracks = this.tracks.filter((x) => x !== t);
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

const peers: FakePC[] = [];
class FakePC {
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  closed = false;
  onicecandidate: ((e: { candidate: null }) => void) | null = null;
  ontrack: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  transceivers: { mid: string; direction: string; sender: { track: FakeTrack | null; replaceTrack: (t: FakeTrack | null) => Promise<void> }; receiver: { track: FakeTrack; getSynchronizationSources: () => [] } }[] = [];

  constructor(readonly config: RTCConfiguration = {}) {
    peers.push(this);
  }
  addTransceiver(kindOrTrack: string | FakeTrack, init?: { direction?: string }) {
    const mid = String(this.transceivers.length);
    const kind = typeof kindOrTrack === 'string' ? kindOrTrack : kindOrTrack.kind;
    const sender = {
      track: typeof kindOrTrack === 'string' ? null : kindOrTrack,
      replaceTrack: async (t: FakeTrack | null) => {
        sender.track = t;
      },
    };
    const t = { mid, direction: init?.direction ?? 'sendrecv', sender, receiver: { track: new FakeTrack(kind), getSynchronizationSources: () => [] as [] } };
    this.transceivers.push(t);
    return t;
  }
  getTransceivers() {
    return this.transceivers;
  }
  async createOffer() {
    const sections = this.transceivers
      .map((t) =>
        [
          `m=${t.receiver.track.kind} 9 UDP/TLS/RTP/SAVPF 111`,
          `a=mid:${t.mid}`,
          `a=${t.direction}`,
          'a=ice-ufrag:u1',
          'a=ice-pwd:p1',
          'a=fingerprint:sha-256 AA:BB',
          'a=rtpmap:111 opus/48000/2',
          ...(t.direction === 'sendrecv' ? ['a=ssrc:424242 cname:me'] : []),
        ].join('\r\n'),
      )
      .join('\r\n');
    return { type: 'offer', sdp: `v=0\r\n${sections}\r\n` };
  }
  async setLocalDescription(desc: { type: string; sdp: string }) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc: { type: string; sdp: string }) {
    this.remoteDescription = desc;
  }
  async addIceCandidate() {}
  async getStats() {
    return new Map();
  }
  close() {
    this.closed = true;
  }
  connect() {
    this.connectionState = 'connected';
    this.onconnectionstatechange?.();
  }
}

const SERVER_SDP = [
  'm=audio 50000 ICE/SDP',
  'c=IN IP4 203.0.113.10',
  'a=rtcp:50000',
  'a=ice-ufrag:srvu',
  'a=ice-pwd:srvp',
  'a=fingerprint:sha-256 CC:DD',
  'a=candidate:1 1 UDP 2130706431 203.0.113.10 50000 typ host',
  'a=ice-lite',
].join('\n');

function waitUntil(fn: () => boolean, label: string): Promise<void> {
  if (fn()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let stop: (() => void) | null = null;
    const check = () => {
      if (!fn()) return false;
      stop?.();
      clearInterval(poll);
      clearTimeout(limit);
      resolve();
      return true;
    };
    stop = effect(() => {
      check();
    });
    const poll = setInterval(check, 2);
    const limit = setTimeout(() => {
      stop?.();
      clearInterval(poll);
      reject(new Error(`timed out waiting for ${label}`));
    }, 3000);
  });
}

let dom: DomEnv;
let server: ReturnType<typeof Bun.serve> | null = null;
let origFetch: typeof fetch;
let origLocation: Location;
let origAudio: unknown;
let origRTCPC: unknown;
let origMediaStream: unknown;
let origAudioContext: unknown;
let origMediaDevices: unknown;
let gumImpl: () => Promise<FakeMediaStream>;

function seedDiscordWorld() {
  db.spaces.set('spc_srv', {
    id: 'spc_srv',
    network: 'discord',
    nativeId: '200000000000000001',
    kind: 'community',
    name: 'Test Server',
    icon: null,
    accountIds: ['acc_1'],
  } as unknown as P.SpaceView);
  db.accounts.set('acc_1', {
    id: 'acc_1',
    network: 'discord',
    label: 'Main',
    status: 'online',
    selfIdentityId: 'idn_self',
    capabilities: ['calls', 'callVideo', 'watchStreams', 'callVolume', 'callInput', 'soundboard', 'stage'],
  } as unknown as P.AccountView);
  db.accounts.set('acc_off', {
    id: 'acc_off',
    network: 'discord',
    label: 'Offline Alt',
    status: 'offline',
    selfIdentityId: 'idn_off',
    capabilities: ['calls'],
  } as unknown as P.AccountView);
  selfIds.add('idn_self');
  db.identities.set('idn_self', { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: '100000000000000001', displayName: 'Me', handle: 'me', avatar: null, personId: 'per_self' } as unknown as P.IdentityView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: '100000000000000004', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: 'per_alice' } as unknown as P.IdentityView);
  db.identities.set('idn_bob', { id: 'idn_bob', accountId: 'acc_1', network: 'discord', nativeId: '100000000000000005', displayName: 'Bob Chen', handle: 'bob', avatar: null, personId: 'per_bob' } as unknown as P.IdentityView);
  db.persons.set('per_self', { id: 'per_self', name: 'Me', isSelf: true } as unknown as P.PersonView);
  db.persons.set('per_alice', { id: 'per_alice', name: 'Alice Rivera', isSelf: false } as unknown as P.PersonView);
  db.persons.set('per_bob', { id: 'per_bob', name: 'Bob Chen', isSelf: false } as unknown as P.PersonView);
  db.conversations.set('cnv_voice', {
    id: 'cnv_voice',
    network: 'discord',
    nativeId: '300000000000000201',
    shape: 'channel',
    variant: 'voice',
    name: 'General',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: ['spc_srv'],
    participantIds: [],
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
  } as unknown as P.ConversationView);
  db.conversations.set('cnv_stage', {
    id: 'cnv_stage',
    network: 'discord',
    nativeId: '300000000000000203',
    shape: 'channel',
    variant: 'stage',
    name: 'Town Hall',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: ['spc_srv'],
    participantIds: [],
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
  } as unknown as P.ConversationView);
  stateMock().setPrefs({ callSounds: false });
}

interface CallServerHarness {
  port: number;
  callMsgs: any[];
  voiceMsgs: any[];
  sendCall: (msg: unknown) => void;
  sendVoice: (msg: unknown) => void;
  closeVoice: (code?: number, reason?: string) => void;
  hasVoiceSocket: () => boolean;
}

function startCallServer(): CallServerHarness {
  const callMsgs: any[] = [];
  const voiceMsgs: any[] = [];
  let callWs: any = null;
  let voiceWs: any = null;

  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/api/call') {
        return srv.upgrade(req, { data: { kind: 'call' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      }
      if (/^\/api\/call\/[^/]+\/voice$/.test(url.pathname)) {
        return srv.upgrade(req, { data: { kind: 'voice' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/voice/dave') {
        return Response.json({});
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws: any) {
        if (ws.data.kind === 'call') callWs = ws;
        else voiceWs = ws;
      },
      message(_ws: any, raw) {
        const msg = JSON.parse(String(raw));
        if (_ws.data.kind === 'call') callMsgs.push(msg);
        else voiceMsgs.push(msg);
      },
      close(ws: any) {
        if (ws === callWs) callWs = null;
        if (ws === voiceWs) voiceWs = null;
      },
    },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', host: `127.0.0.1:${server.port}`, href: `http://127.0.0.1:${server.port}/` },
  });
  return {
    port: server.port!,
    callMsgs,
    voiceMsgs,
    sendCall: (m) => callWs?.send(JSON.stringify(m)),
    sendVoice: (m) => voiceWs?.send(JSON.stringify(m)),
    closeVoice: (code = 1006, reason = 'dropped') => voiceWs?.close(code, reason),
    hasVoiceSocket: () => !!voiceWs,
  };
}

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  activeCall.value = null;
  callOpen.value = false;
  callPageOpen.value = false;
  roomOnPage.value = null;
  deviceCalls.value = [];
  voice.value = new Map();
  peers.length = 0;
  seedDiscordWorld();

  origFetch = globalThis.fetch;
  origLocation = globalThis.location;
  origAudio = (globalThis as any).Audio;
  origRTCPC = (globalThis as any).RTCPeerConnection;
  origMediaStream = (globalThis as any).MediaStream;
  origAudioContext = (globalThis as any).AudioContext;
  origMediaDevices = navigator.mediaDevices;

  gumImpl = async () => new FakeMediaStream([new FakeTrack('audio')]);
  (globalThis as any).Audio = FakeAudio;
  (globalThis as any).RTCPeerConnection = FakePC;
  (globalThis as any).MediaStream = FakeMediaStream;
  (globalThis as any).AudioContext = undefined;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: () => gumImpl() },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/voice/dave') return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    return origFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  leaveCall('test cleanup');
  activeCall.value = null;
  callOpen.value = false;
  callPageOpen.value = false;
  roomOnPage.value = null;
  deviceCalls.value = [];
  voice.value = new Map();
  server?.stop(true);
  server = null;
  globalThis.fetch = origFetch;
  Object.defineProperty(globalThis, 'location', { configurable: true, value: origLocation });
  (globalThis as any).Audio = origAudio;
  (globalThis as any).RTCPeerConnection = origRTCPC;
  (globalThis as any).MediaStream = origMediaStream;
  (globalThis as any).AudioContext = origAudioContext;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMediaDevices });
  resetStateMock();
  await dom.cleanup();
});

describe('account still muted retry across Dock, CallPage, and CallControls', () => {
  test('tapping the still-muted hint or Mute button retries unmute instead of muting or toggling panels', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'bridge');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    srv.sendCall({ t: 'joined', call: 'c1', key: 'k1', mode: 'bridge', iceServers: [] });
    await waitUntil(() => activeCall.value?.phase === 'live', 'live');
    peers.at(-1)!.connect();
    // Simulate Discord sandbox staying muted while device is unmuted (the exact screenshot state).
    srv.sendCall({
      t: 'state',
      state: {
        conversation: 'cnv_voice',
        participants: [{ id: 'idn_self', muted: true, deafened: false, speaking: false }],
        self: { connected: true, muted: true, deafened: false },
      },
    });
    await waitUntil(() => activeCall.value?.self?.muted === true, 'self muted state');

    // 1) In CallDock (while CallPage is open, buttons hidden): tapping the hint button retries unmute and does NOT toggle callOpen!
    callOpen.value = false;
    await dom.mount(<CallDock bar={false} />);
    const dockHint = dom.container.querySelector('button.call-dock-hint-btn') as HTMLButtonElement;
    expect(dockHint).not.toBeNull();
    expect(dockHint.textContent).toBe('The account is still muted: tap to try again');
    const mutesBefore = srv.callMsgs.filter((m) => m.op === 'mute').length;
    dockHint.click();
    await waitUntil(() => srv.callMsgs.filter((m) => m.op === 'mute').length > mutesBefore, 'dock hint retry sent');
    expect(srv.callMsgs.filter((m) => m.op === 'mute').at(-1)).toEqual({ op: 'mute', muted: false, deafened: false });
    expect(activeCall.value?.muted).toBe(false);
    expect(callOpen.value).toBe(false);

    // 2) In CallPage: tapping the hint button retries unmute.
    const pageHint = dom.container.querySelector('button.call-page-hint-btn') as HTMLButtonElement;
    expect(pageHint).not.toBeNull();
    const mutesBeforePage = srv.callMsgs.filter((m) => m.op === 'mute').length;
    pageHint.click();
    await waitUntil(() => srv.callMsgs.filter((m) => m.op === 'mute').length > mutesBeforePage, 'page hint retry sent');
    expect(srv.callMsgs.filter((m) => m.op === 'mute').at(-1)).toEqual({ op: 'mute', muted: false, deafened: false });
    expect(activeCall.value?.muted).toBe(false);

    // 3) In CallControls: Mute button shows warn state + "Retry unmute", and clicking it retries setMuted(false) instead of muting!
    const micBtn = dom.container.querySelector('button.call-btn.mic') as HTMLButtonElement;
    expect(micBtn).not.toBeNull();
    expect(micBtn.className).toContain('warn');
    expect(micBtn.getAttribute('aria-label')).toBe('Retry unmute');
    const mutesBeforeMic = srv.callMsgs.filter((m) => m.op === 'mute').length;
    micBtn.click();
    await waitUntil(() => srv.callMsgs.filter((m) => m.op === 'mute').length > mutesBeforeMic, 'mic retry sent');
    expect(srv.callMsgs.filter((m) => m.op === 'mute').at(-1)).toEqual({ op: 'mute', muted: false, deafened: false });
    expect(activeCall.value?.muted).toBe(false);

    // 4) Once account confirms unmuted, hint disappears and Mute button returns to normal toggle.
    srv.sendCall({
      t: 'state',
      state: {
        conversation: 'cnv_voice',
        participants: [{ id: 'idn_self', muted: false, deafened: false, speaking: false }],
        self: { connected: true, muted: false, deafened: false },
      },
    });
    await waitUntil(() => activeCall.value?.self?.muted === false, 'self unmuted confirmed');
    await dom.rerender(<CallDock bar={false} />);
    expect(dom.container.querySelector('.call-dock-hint-btn')).toBeNull();
    expect(dom.container.querySelector('.call-page-hint-btn')).toBeNull();
    const normalMic = dom.container.querySelector('button.call-btn.mic') as HTMLButtonElement;
    expect(normalMic.getAttribute('aria-label')).toBe('Mute');
    expect(normalMic.className).not.toContain('warn');
    normalMic.click();
    await waitUntil(() => activeCall.value?.muted === true, 'normal mute toggle');
  });
});

describe('sidebar VoicePeople, VoiceLobby, and CallEffects', () => {
  test('DM voice rows follow the peer across channels, show elapsed duration, and hide stale or empty membership', async () => {
    const { ElsewhereVoice } = await import('../src/ui/Elsewhere.tsx');
    const { applyVoice } = await import('../src/ringing.ts');
    const channel = (conversationId: string, since: number | undefined, ...ids: string[]) => ({
      conversationId, status: 'Playing chess', at: Date.now(),
      members: ids.map((identityId) => ({ identityId, muted: false, deafened: false, video: false, streaming: false, ...(since ? { since } : {}) })),
    });
    connected.value = true;
    await dom.mount(<ElsewhereVoice person={db.persons.get('per_alice')!} />);
    const row = () => dom.container.querySelector('.ew-voice');
    applyVoice([channel('cnv_voice', undefined, 'idn_bob')]);
    await dom.flush();
    expect(row()).toBeNull();
    applyVoice([channel('cnv_voice', Date.now() - 12 * 60_000, 'idn_alice')]);
    await dom.flush();
    expect(row()?.textContent).toContain('General');
    expect(row()?.textContent).toContain('In voice · 12 min');
    applyVoice([channel('cnv_voice', undefined), channel('cnv_stage', undefined, 'idn_alice')]);
    await dom.flush();
    expect(row()?.textContent).toContain('Town Hall');
    expect(row()?.textContent).toContain('In voice now');
    expect(dom.container.querySelectorAll('.ew-voice')).toHaveLength(1);
    connected.value = false;
    await dom.flush();
    expect(row()).toBeNull();
    connected.value = true;
    applyVoice([channel('cnv_stage', undefined)]);
    await dom.flush();
    expect(row()).toBeNull();
  });

  test('DM elsewhere rows show completed voice stretches with duration and expand to session breakdown', async () => {
    const { ElsewhereRows } = await import('../src/ui/Elsewhere.tsx');
    const now = Date.now();
    const MIN = 60_000;
    const items: P.ElsewhereView[] = [
      {
        place: 'cnv_voice',
        placeKind: 'voice',
        title: '#General',
        space: 'Test Server',
        network: 'discord',
        why: 'voice',
        others: ['You', 'Bob'],
        messageId: 'vc:cnv_voice:1',
        ts: now - 60 * MIN,
        voiceFrom: now - 130 * MIN,
        voiceTo: now - 60 * MIN,
        unread: false,
        awaits: false,
        relevance: 0.65,
        tier: 'relevant',
      },
    ];
    await dom.mount(<ElsewhereRows person={db.persons.get('per_alice')!} items={items} />);
    const toggle = dom.container.querySelector<HTMLButtonElement>('.ew-place-toggle')!;
    expect(toggle.textContent).toContain('General');
    expect(toggle.textContent).toContain('1 h 10 min');
    expect(toggle.textContent).toContain('with You, Bob');
    toggle.click();
    await dom.flush();
    const body = dom.container.querySelector('.ew-body')!;
    expect(body.textContent).toContain('1 h 10 min');
    expect(body.textContent).toContain('with You, Bob');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // Collapse back so heldState stays clean across repeated test runs.
    toggle.click();
    await dom.flush();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  test('VoicePeople shows names, badges, LIVE tag, and falls back to activeCall when adversarial voice presence is off', async () => {
    // Adversarial voice presence off: voice.value is empty, but user is in cnv_voice.
    activeCall.value = {
      conversationId: 'cnv_voice',
      accountId: 'acc_1',
      mode: 'direct',
      phase: 'live',
      muted: false,
      deafened: false,
      participants: [
        { id: 'idn_self', muted: false, deafened: false, speaking: false },
        { id: 'idn_alice', muted: false, deafened: false, speaking: true, streaming: true },
      ],
      since: Date.now(),
      effects: [],
      video: [],
      camera: false,
      screen: false,
      timing: { connected: 120 },
    };
    await dom.mount(<VoicePeople conversationId="cnv_voice" names class="chan-voice" />);
    const names = [...dom.container.querySelectorAll('.voice-name')].map((el) => el.textContent);
    expect(names).toEqual(['Me', 'Alice Rivera']);
    expect(dom.container.querySelector('.live-tag')?.textContent).toBe('LIVE');

    // When voice presence also lists Bob and a channel status, both merge without duplicating Alice.
    voice.value = new Map([
      [
        'cnv_voice',
        {
          conversationId: 'cnv_voice',
          status: 'playing chess',
          at: Date.now(),
          members: [
            { identityId: 'idn_alice', muted: false, deafened: false, video: false, streaming: true },
            { identityId: 'idn_bob', muted: true, deafened: false, video: false, streaming: false },
          ],
        },
      ],
    ]);
    await dom.rerender(<VoicePeople conversationId="cnv_voice" names class="chan-voice" />);
    expect(dom.container.querySelector('.voice-status')?.textContent).toBe('playing chess');
    const mergedNames = [...dom.container.querySelectorAll('.voice-name')].map((el) => el.textContent);
    expect(mergedNames).toEqual(['Alice Rivera', 'Bob Chen', 'Me']);
  });

  test('VoiceLobby covers member preview, Join voice, Connected -> Open call, Move here, and Offline', async () => {
    const conv = db.conversations.get('cnv_voice')!;
    voice.value = new Map([
      [
        'cnv_voice',
        {
          conversationId: 'cnv_voice',
          status: 'standup',
          at: Date.now(),
          members: [{ identityId: 'idn_alice', muted: false, deafened: false, video: false, streaming: true }],
        },
      ],
    ]);
    await dom.mount(<VoiceLobby c={conv} />);
    expect(dom.container.querySelector('.voice-lobby-title')?.textContent).toContain('1 in voice');
    expect(dom.container.querySelector('.voice-lobby-status')?.textContent).toBe('standup');
    expect(dom.container.querySelector('.voice-lobby-name')?.textContent).toBe('Alice Rivera');
    expect(dom.container.querySelector('.voice-lobby-btn.join')?.textContent).toContain('Join voice');

    // Another device holds the call -> Move here button appears.
    deviceCalls.value = [{ key: 'remote-key', accountId: 'acc_1', conversationId: 'cnv_voice', mode: 'bridge' }];
    await dom.rerender(<VoiceLobby c={conv} />);
    expect(dom.container.querySelector('.voice-lobby-btn')?.textContent).toContain('Move here');

    // Already connected on this device -> Connected banner with Open call button.
    deviceCalls.value = [];
    activeCall.value = {
      conversationId: 'cnv_voice',
      accountId: 'acc_1',
      mode: 'bridge',
      phase: 'live',
      muted: false,
      deafened: false,
      participants: [],
      since: Date.now(),
      effects: [],
      video: [],
      camera: false,
      screen: false,
      timing: {},
    };
    callPageOpen.value = false;
    await dom.rerender(<VoiceLobby c={conv} />);
    const openBtn = dom.container.querySelector('.voice-lobby-live .voice-lobby-btn') as HTMLButtonElement;
    expect(openBtn.textContent).toContain('Open call');
    openBtn.click();
    expect(callPageOpen.value).toBe(true);

    // Offline account -> disabled Offline button.
    activeCall.value = null;
    const offlineConv = { ...conv, id: 'cnv_off', vantages: [{ accountId: 'acc_off', unread: 0, mentions: 0, lastReadTs: null }] };
    await dom.rerender(<VoiceLobby c={offlineConv} />);
    const offBtn = dom.container.querySelector('.voice-lobby-btn.unable') as HTMLButtonElement;
    expect(offBtn.getAttribute('aria-disabled')).toBe('true');
    expect(offBtn.textContent).toContain('Offline');
  });

  test('voice channel effects render in CallPage and in CallDock when minimized', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'bridge');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join');
    srv.sendCall({ t: 'joined', call: 'c2', key: 'k2', mode: 'bridge', iceServers: [] });
    await waitUntil(() => activeCall.value?.phase === 'live', 'live');
    srv.sendCall({
      t: 'effect',
      effect: { who: 'idn_alice', emoji: '📣', sound: { id: '7001', name: 'Airhorn' } },
    });
    await waitUntil(() => (activeCall.value?.effects.length ?? 0) === 1, 'effect stored');

    // Visible on CallPage while open.
    await dom.mount(<CallPage call={activeCall.value!} now={Date.now()} />);
    expect(dom.container.querySelector('.call-effects')?.textContent).toContain('Alice Rivera played Airhorn');

    // Visible on CallDock when CallPage is minimized.
    callPageOpen.value = false;
    await dom.rerender(<CallDock bar={false} />);
    expect(dom.container.querySelector('.call-dock .call-effects')?.textContent).toContain('Alice Rivera played Airhorn');
  });
});

describe('direct-mode Discord voice transport and automatic bridge fallback', () => {
  test('full direct-mode lifecycle: HELLO -> Identify -> READY -> SelectProtocol -> SessionDescription -> Speaking -> Disconnect -> mute/volume/input', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'direct');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'direct join sent');
    expect(srv.callMsgs[0]).toMatchObject({ op: 'join', mode: 'direct', conversation: 'cnv_voice' });

    srv.sendCall({
      t: 'joined',
      call: 'd1',
      key: 'kd1',
      mode: 'direct',
      iceServers: [],
      direct: {
        session: {
          network: 'discord',
          endpoint: 'c-1.discord.media',
          token: 'voice-tok',
          serverId: '200000000000000001',
          channelId: '300000000000000201',
          userId: '100000000000000001',
          sessionId: 'sess-1',
        },
        socket: '/api/call/d1/voice',
        relayOnly: false,
      },
    });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 0), 'voice IDENTIFY sent');
    expect(srv.voiceMsgs.find((m) => m.op === 0)?.d).toMatchObject({
      server_id: '200000000000000001',
      channel_id: '300000000000000201',
      user_id: '100000000000000001',
      token: 'voice-tok',
    });

    // Server sends HELLO and READY -> client opens PC and sends SELECT_PROTOCOL (op 1).
    srv.sendVoice({ op: 8, d: { heartbeat_interval: 5000 } });
    srv.sendVoice({ op: 2, d: { ssrc: 1111 } });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 1), 'SELECT_PROTOCOL sent');
    expect(srv.voiceMsgs.find((m) => m.op === 1)?.d).toMatchObject({ protocol: 'webrtc' });

    // Server sends SESSION_DESCRIPTION -> client installs answer and connects.
    srv.sendVoice({ op: 4, seq: 0, d: { sdp: SERVER_SDP, audio_codec: 'opus', dave_protocol_version: 0 } });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 15), 'MEDIA_SINK_WANTS sent');
    peers.at(-1)!.connect();
    await waitUntil(() => activeCall.value?.timing.connected !== undefined, 'direct connected');

    // Roster arrives with Alice -> voice gateway SPEAKING lights up Alice; CLIENT_DISCONNECT turns her off.
    srv.sendCall({
      t: 'state',
      state: {
        conversation: 'cnv_voice',
        participants: [
          { id: 'idn_self', muted: false, deafened: false, speaking: false },
          { id: 'idn_alice', muted: false, deafened: false, speaking: false },
        ],
        self: { connected: true, muted: false, deafened: false },
      },
    });
    await waitUntil(() => activeCall.value?.participants.length === 2, 'participants received');
    srv.sendVoice({ op: 5, d: { user_id: '100000000000000004', ssrc: 9901, speaking: 1 } });
    await waitUntil(() => activeCall.value?.participants.find((p) => p.id === 'idn_alice')?.speaking === true, 'Alice speaking');

    // Per-user volume & input settings forward cleanly.
    setPersonVolume('idn_alice', { volume: 150, muted: false });
    applyCallInput({ noiseSuppression: false, sensitivity: -45 });
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'local') && srv.callMsgs.some((m) => m.op === 'input'), 'local & input sent');
    expect(srv.callMsgs.find((m) => m.op === 'local')).toEqual({ op: 'local', user: 'idn_alice', volume: 150, muted: false });
    expect(srv.callMsgs.find((m) => m.op === 'input')).toEqual({ op: 'input', input: { noiseSuppression: false, sensitivity: -45 } });

    srv.sendVoice({ op: 13, d: { user_id: '100000000000000004' } });
    await waitUntil(() => !peers.at(-1)!.closed, 'still alive after peer disconnect');
  });

  test('direct mode with no microphone (listen-only) connects without crashing on empty MediaStream', async () => {
    gumImpl = () => Promise.reject(new Error('NotFoundError'));
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'direct');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    srv.sendCall({
      t: 'joined',
      call: 'd_nomic',
      key: 'kd_nomic',
      mode: 'direct',
      iceServers: [],
      direct: {
        session: {
          network: 'discord',
          endpoint: 'c-1.discord.media',
          token: 'voice-tok',
          serverId: '200000000000000001',
          channelId: '300000000000000201',
          userId: '100000000000000001',
          sessionId: 'sess-1',
        },
        socket: '/api/call/d_nomic/voice',
        relayOnly: false,
      },
    });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 0), 'IDENTIFY sent');
    srv.sendVoice({ op: 2, d: { ssrc: 1111 } });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 1), 'SELECT_PROTOCOL sent without mic');
    srv.sendVoice({ op: 4, d: { sdp: SERVER_SDP, audio_codec: 'opus', dave_protocol_version: 0 } });
    await waitUntil(() => srv.voiceMsgs.some((m) => m.op === 15), 'SESSION_DESCRIPTION settled without mic');
    expect(activeCall.value?.listenOnly).toBe(true);
    expect(activeCall.value?.muted).toBe(true);
  });

  test('direct mode voice gateway failure automatically switches to bridge mode', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'direct');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    srv.sendCall({
      t: 'joined',
      call: 'd_drop',
      key: 'kd_drop',
      mode: 'direct',
      iceServers: [],
      direct: {
        session: {
          network: 'discord',
          endpoint: 'c-1.discord.media',
          token: 'voice-tok',
          serverId: '200000000000000001',
          channelId: '300000000000000201',
          userId: '100000000000000001',
          sessionId: 'sess-1',
        },
        socket: '/api/call/d_drop/voice',
        relayOnly: false,
      },
    });
    await waitUntil(() => srv.hasVoiceSocket(), 'voice socket connected');
    // Close with a non-OUT error code (4006 invalid session) -> auto-switch to bridge!
    srv.closeVoice(4006, 'session invalid');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'switch'), 'switch sent');
    expect(srv.callMsgs.find((m) => m.op === 'switch')).toMatchObject({ op: 'switch', mode: 'bridge' });
    expect(toasted.some((t) => /account's connection carries the call/.test(t.body))).toBe(true);
  });

  test('early remote camera before joined triggers automatic direct->bridge switch once live', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'direct');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    // State arrives before `joined`, with Alice already streaming her camera.
    srv.sendCall({
      t: 'state',
      state: {
        conversation: 'cnv_voice',
        participants: [
          { id: 'idn_self', muted: false, deafened: false, speaking: false },
          { id: 'idn_alice', muted: false, deafened: false, speaking: false, video: true },
        ],
        self: { connected: true, muted: false, deafened: false },
      },
    });
    srv.sendCall({
      t: 'joined',
      call: 'd_cam',
      key: 'kd_cam',
      mode: 'direct',
      iceServers: [],
      direct: {
        session: {
          network: 'discord',
          endpoint: 'c-1.discord.media',
          token: 'voice-tok',
          serverId: '200000000000000001',
          channelId: '300000000000000201',
          userId: '100000000000000001',
          sessionId: 'sess-1',
        },
        socket: '/api/call/d_cam/voice',
        relayOnly: false,
      },
    });
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'switch' && m.mode === 'bridge'), 'auto-switch to bridge for early camera');
    expect(activeCall.value?.mode).toBe('bridge');
  });

  test('muting during connecting syncs to the hub once joined settles', async () => {
    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'bridge');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    // User presses mute while still connecting, before `joined` arrives.
    setMuted(true);
    expect(activeCall.value?.muted).toBe(true);
    srv.sendCall({ t: 'joined', call: 'c_pre', key: 'k_pre', mode: 'bridge', iceServers: [] });
    await waitUntil(() => activeCall.value?.phase === 'live', 'live');
    await waitUntil(() => srv.callMsgs.filter((m) => m.op === 'mute').length >= 2, 'post-join mute sync sent');
    expect(srv.callMsgs.filter((m) => m.op === 'mute').at(-1)).toEqual({ op: 'mute', muted: true, deafened: false });
  });

  test('stopping a direct call while DAVE worker info is still loading does not leak a voice socket', async () => {
    const release = Promise.withResolvers<Response>();
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/voice/dave') return release.promise;
      return origFetch(input, init);
    }) as typeof fetch;

    const srv = startCallServer();
    void startCall('cnv_voice', 'acc_1', 'direct');
    await waitUntil(() => srv.callMsgs.some((m) => m.op === 'join'), 'join sent');
    srv.sendCall({
      t: 'joined',
      call: 'd_abort',
      key: 'kd_abort',
      mode: 'direct',
      iceServers: [],
      direct: {
        session: {
          network: 'discord',
          endpoint: 'c-1.discord.media',
          token: 'voice-tok',
          serverId: '200000000000000001',
          channelId: '300000000000000201',
          userId: '100000000000000001',
          sessionId: 'sess-1',
        },
        socket: '/api/call/d_abort/voice',
        relayOnly: false,
      },
    });
    await waitUntil(() => activeCall.value?.key === 'kd_abort', 'joined handled');
    // Hang up while fetch('/api/voice/dave') is still pending.
    leaveCall('cancelled');
    release.resolve(new Response(JSON.stringify({}), { status: 200 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(srv.hasVoiceSocket()).toBe(false);
    expect(srv.voiceMsgs).toHaveLength(0);
  });
});
