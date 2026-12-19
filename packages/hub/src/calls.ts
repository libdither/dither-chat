/**
 * Voice calls between a device and an account's adapter (see protocol/src/call.ts).
 *
 * A device opens /api/call and sends `join`. The hub asks the adapter to join; from then on it only
 * passes messages between that one socket and the adapter. Both modes get short-lived TURN credentials
 * when configured. In direct mode the hub also forwards the device's voice socket (/api/call/<id>/voice)
 * to the voice server the adapter named.
 *
 * The hub never lets a device pick where a socket goes: the voice endpoint comes from the adapter,
 * and only the network's own voice hosts are accepted.
 */

import type { ServerWebSocket } from 'bun';
import { createHmac } from 'node:crypto';
import type * as P from '@dither-chat/protocol';
import { callInput, NETWORK_META, STAGE_ACTIONS, VOLUME_MAX } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { answerRing } from './callstate.ts';
import type { Store } from './store.ts';
import type { AdapterSupervisor } from './supervisor.ts';

/** An adapter command as the hub sends it, before the supervisor gives it an id. */
type CommandIn = P.AdapterCommand extends infer C ? (C extends { id: string } ? Omit<C, 'id'> : C) : never;

/** Pre-open voice proxy message queue caps so a stalled voice server cannot grow memory unboundedly. */
export const VOICE_QUEUE_MAX_MSGS = 128;
export const VOICE_QUEUE_MAX_BYTES = 1024 * 1024;

export type CallSocketData = { kind: 'call'; call?: string; progress?: boolean };
export type VoiceSocketData = { kind: 'voice'; call: string; upstreamUrl: string; ua?: string; upstream?: WebSocket; queue: (string | Uint8Array)[]; queuedBytes: number };

export interface CloudflareTurnConfig {
  keyId: string;
  apiToken: string;
  ttlSeconds?: number;
  /** Override base URL (tests). */
  endpoint?: string;
  /** Override fetch implementation (tests). */
  fetch?: typeof fetch;
}

export interface TurnConfig {
  /** e.g. ['turn:100.64.0.10:3478?transport=udp', 'turn:100.64.0.10:3478?transport=tcp'] */
  urls?: string[];
  /** coturn's static-auth-secret. */
  secret?: string;
  ttlSeconds?: number;
  /** Cloudflare Realtime TURN (public anycast relay for devices off the tailnet). */
  cloudflare?: CloudflareTurnConfig;
}

/** Only the network's own voice hosts. */
const VOICE_HOSTS: Record<string, RegExp> = {
  discord: /^[a-z0-9-]+(\.[a-z0-9-]+)*\.discord\.media(:\d{1,5})?$/i,
};

interface Live {
  id: string;
  ws: ServerWebSocket<CallSocketData>;
  accountId: string;
  network: P.Network;
  conversation: string;
  /** The conversation's own id on the network, as the adapter joins it. */
  nativeConversation: string;
  mode: P.CallMode;
  /** A `switch` is under way: the account is leaving, or joining again in the other mode. */
  switching?: boolean;
  key?: string;
  muted: boolean;
  deafened: boolean;
  unmuteOnListen?: boolean;
  video?: boolean;
  state?: P.CallState;
  /** Discord DMs end with the peer. Other rooms can stay open with one person. */
  dm?: { self: string; together: boolean; invitation?: string };
  moved?: boolean;
  direct?: P.DirectVoiceSession;
  voice: Set<ServerWebSocket<VoiceSocketData>>;
  started: number;
  bytes: { up: number; down: number };
}

interface CallStats {
  id: string;
  accountId: string;
  conversation: string;
  mode: P.CallMode;
  seconds: number;
  /** Voice-socket bytes this hub forwarded (direct mode); media goes through TURN and is not counted here. */
  socketBytes: { up: number; down: number };
}

/** How the account joins: the device's mute, deafen and microphone handling, and whether to ring the others. */
interface JoinOptions {
  muted?: boolean;
  deafened?: boolean;
  ring?: boolean;
  input?: P.CallInput;
}

export class Calls {
  private live = new Map<string, Live>();
  private byAccount = new Map<string, string>();

  constructor(
    private store: Store,
    private sup: AdapterSupervisor,
    private opts: {
      turn?: TurnConfig;
      answered?: () => void;
      changed?: (active: P.DeviceCall[]) => void;
      /** The account to use for a conversation: the requested one if it can see it. */
      pickAccount: (conversationId: string, requested?: string) => string | null;
    },
  ) {}

  /** A complete snapshot, including on reconnect. Never broadcast the media connection details. */
  active(): P.DeviceCall[] {
    return [...this.live.values()].flatMap((c) => c.key ? [{ key: c.key, accountId: c.accountId, conversationId: c.conversation, mode: c.mode }] : []);
  }

  /** Android can hang up while its WebView is suspended. A move rotates the key
   * even in bridge mode where the adapter's call id stays the same. */
  leaveOwned(key: string): boolean {
    for (const call of this.live.values()) {
      if (key && call.key === key) {
        this.end(call, 'You left', true);
        return true;
      }
    }
    return false;
  }

  stats(): CallStats[] {
    return [...this.live.values()].map((c) => ({
      id: c.id,
      accountId: c.accountId,
      conversation: c.conversation,
      mode: c.mode,
      seconds: Math.round((Date.now() - c.started) / 1000),
      socketBytes: { ...c.bytes },
    }));
  }

  // ------------------------------------------------------------ device socket

  message(ws: ServerWebSocket<CallSocketData>, raw: string | Buffer) {
    let msg: P.CallClientMessage;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    const call = ws.data.call ? this.live.get(ws.data.call) : undefined;
    if (msg.op === 'join') {
      if (ws.data.call) return send(ws, { t: 'error', message: 'This socket already has a call.' });
      ws.data.progress = msg.progress === true;
      this.store.callSetup.hold(ws.data, 45_000);
      this.join(ws, msg).catch((e) => {
        this.store.callSetup.release(ws.data);
        send(ws, { t: 'error', message: String(e?.message ?? e) });
        ws.close(1000, 'join failed');
      });
      return;
    }
    if (!call || call.ws !== ws) return;
    if (msg.op === 'ready') {
      if (call.key && msg.key === call.key) this.store.callSetup.release(ws.data);
      return;
    }
    if (msg.op === 'leave') {
      this.end(call, 'left', true);
      return;
    }
    if (msg.op === 'switch') {
      this.switchMode(call, msg).catch((e) => {
        send(ws, { t: 'error', message: String(e?.message ?? e) });
        // A refused switch leaves the call as it was; one whose join failed has ended it (connect), and the socket goes.
        if (!this.live.has(call.id)) ws.close(1000, 'switch failed');
      });
      return;
    }
    // While the account leaves and joins again, nothing reaches it: the device says its mute again once it is back in.
    if (call.switching) return;
    // Before the adapter finishes joining (`call.key` unset), remember mute/deafen on the call without racing the join.
    if (!call.key && msg.op === 'mute') {
      if (!call.deafened) call.unmuteOnListen = !!msg.deafened && !call.muted;
      if (!msg.deafened) call.unmuteOnListen = false;
      call.muted = !!msg.muted;
      call.deafened = !!msg.deafened;
      return;
    }
    this.forward(call, msg);
  }

  private forward(call: Live, msg: P.CallClientMessage) {
    const { ws } = call;
    let cmd: CommandIn | null;
    try {
      cmd = this.inCall(call, msg);
    } catch (e) {
      return send(ws, { t: 'error', message: String((e as Error).message) });
    }
    if (!cmd) return;
    const pending = this.sup.command<{ sounds?: P.CallSound[]; reason?: string }>(call.accountId, cmd, 15_000);
    pending
      .then((r) => {
        if (msg.op === 'sounds') send(ws, { t: 'sounds', sounds: Array.isArray(r?.sounds) ? r.sounds : [], ...(r?.reason ? { reason: r.reason } : {}) });
      })
      .catch((e) => (msg.op === 'sounds' ? send(ws, { t: 'sounds', sounds: [], reason: String(e?.message ?? e) }) : send(ws, { t: 'error', message: String(e?.message ?? e) })));
  }

  /** What a device's message in a call asks of the adapter, checked and in native ids; null for nothing. Throws a refusal in words. */
  private inCall(call: Live, msg: P.CallClientMessage): CommandIn | null {
    const base = { t: 'call' as const, call: call.id };
    const need = (cap: P.Capability, what: string) => {
      if (!this.caps(call.accountId).includes(cap)) throw new Error(`${what} isn't available for this account.`);
    };
    const native = (identityId: unknown) => {
      const n = typeof identityId === 'string' ? this.store.nativeOf('identity', identityId) : null;
      if (!n || n.network !== call.network) throw new Error('Nobody by that id in this call.');
      return n.nativeId;
    };
    switch (msg.op) {
      case 'mute':
        if (!call.deafened) call.unmuteOnListen = !!msg.deafened && !call.muted;
        if (!msg.deafened) call.unmuteOnListen = false;
        call.muted = !!msg.muted;
        call.deafened = !!msg.deafened;
        return { ...base, op: 'mute', muted: !!msg.muted, deafened: !!msg.deafened };
      case 'signal':
      case 'note':
        return { ...base, op: msg.op, data: msg.data };
      case 'local': {
        need('callVolume', 'Changing one person\'s volume');
        const volume = typeof msg.volume === 'number' && Number.isFinite(msg.volume) ? Math.max(0, Math.min(VOLUME_MAX, Math.round(msg.volume))) : undefined;
        if (volume === undefined && typeof msg.muted !== 'boolean') throw new Error('A volume or a mute.');
        return { ...base, op: 'local', user: native(msg.user), ...(volume !== undefined ? { volume } : {}), ...(typeof msg.muted === 'boolean' ? { muted: msg.muted } : {}) };
      }
      case 'input':
        // Direct mode applies these on the device; the account's client only sends in bridge mode, but keeps them for it.
        if (!this.caps(call.accountId).includes('callInput')) return null;
        return { ...base, op: 'input', input: callInput(msg.input) };
      case 'stage':
        need('stage', 'Stages');
        if (!STAGE_ACTIONS.includes(msg.action)) throw new Error('Not a stage action.');
        if ((msg.action === 'invite' || msg.action === 'audience') !== (msg.user !== undefined)) throw new Error(msg.user === undefined ? 'Whom?' : 'That is about yourself.');
        return { ...base, op: 'stage', action: msg.action, ...(msg.user !== undefined ? { user: native(msg.user) } : {}) };
      case 'sounds':
        need('soundboard', 'The soundboard');
        return { ...base, op: 'sounds' };
      case 'sound':
        need('soundboard', 'The soundboard');
        if (typeof msg.sound !== 'string' || !/^\d{1,20}$/.test(msg.sound) || typeof msg.guild !== 'string' || !/^\d{1,20}$/.test(msg.guild)) throw new Error('Which sound?');
        return { ...base, op: 'sound', sound: msg.sound, guild: msg.guild };
      case 'video':
        need('callVideo', 'Video');
        if (call.mode !== 'bridge') throw new Error("Video goes through the account's connection: switch the call to it first.");
        call.video = !!(msg.camera || msg.screen);
        return { ...base, op: 'video', camera: !!msg.camera, screen: !!msg.screen, ...(msg.screenAudio ? { screenAudio: true } : {}) };
      case 'watch':
        need('watchStreams', 'Watching a stream');
        if (call.mode !== 'bridge') throw new Error("Watching a stream goes through the account's connection: switch the call to it first.");
        return { ...base, op: 'watch', user: native(msg.user), on: !!msg.on };
      default:
        return null;
    }
  }

  private caps(accountId: string): P.Capability[] {
    return JSON.parse(this.store.account(accountId)?.capabilities || '[]');
  }

  close(ws: ServerWebSocket<CallSocketData>) {
    this.store.callSetup.release(ws.data);
    const call = ws.data.call ? this.live.get(ws.data.call) : undefined;
    if (call && call.ws === ws) this.end(call, 'device left', true);
  }

  private async join(ws: ServerWebSocket<CallSocketData>, msg: Extract<P.CallClientMessage, { op: 'join' }>) {
    if (msg.mode !== 'bridge' && msg.mode !== 'direct') throw new Error('mode must be bridge or direct');
    const accountId = this.opts.pickAccount(msg.conversation, msg.account);
    if (!accountId || accountId !== msg.account) throw new Error('That account cannot see this conversation.');
    const acc = this.store.account(accountId);
    if (!acc || !this.sup.online(accountId)) throw new Error('That account is not connected.');
    if (!JSON.parse(acc.capabilities || '[]').includes('calls')) throw new Error('This account cannot join calls.');
    const native = this.store.one<{ nativeId: string; shape: string }>('SELECT native_id AS nativeId, shape FROM conversation WHERE id = ?', msg.conversation);
    if (!native) throw new Error('No such conversation.');
    // Direct mode is the device speaking the network's own voice protocol: only Discord's is built. Elsewhere the call
    // goes through the account's own client (bridge mode), and `joined` tells the device which mode it got.
    const mode: P.CallMode = msg.mode === 'direct' && !VOICE_HOSTS[acc.network] ? 'bridge' : msg.mode;

    // One call per account: the network itself allows no more.
    const prev = this.live.get(this.byAccount.get(accountId) ?? '');
    if (msg.move !== undefined) {
      if (!prev || !msg.move || msg.move !== prev.key || prev.conversation !== msg.conversation || msg.ring || msg.answer !== undefined)
        throw new Error('This call has ended or moved.');
      return this.move(prev, ws, msg.move, msg.input);
    }
    if (prev?.conversation === msg.conversation) throw new Error('Already on another device. Use Move here to take the call.');
    let restore: (() => void) | null = null;
    if (msg.answer !== undefined) {
      if (!msg.ring && typeof msg.answer === 'string') restore = answerRing(this.store, msg.answer, accountId, msg.conversation);
      if (!restore) throw new Error('That call is no longer ringing.');
    }
    if (prev) this.end(prev, 'replaced by a call from another device', false);

    const id = crypto.randomUUID();
    const call: Live = { id, ws, accountId, network: acc.network as P.Network, conversation: msg.conversation, nativeConversation: native.nativeId, mode, muted: !!msg.muted, deafened: !!msg.deafened, voice: new Set(), started: Date.now(), bytes: { up: 0, down: 0 } };
    if (acc.network === 'discord' && acc.self_identity && native.shape === 'direct') {
      call.dm = { self: acc.self_identity, together: false, invitation: msg.answer };
    }
    this.live.set(id, call);
    this.byAccount.set(accountId, id);
    ws.data.call = id;
    // Ringing the others only where the adapter can, and only in a direct or group conversation.
    const ring = !!msg.ring && JSON.parse(acc.capabilities || '[]').includes('ringCalls') && (native.shape === 'direct' || native.shape === 'group');
    try {
      // The invitation is already claimed. Dispatch the join before flushing unrelated pending changes to disk.
      const joining = this.connect(call, { muted: msg.muted, deafened: msg.deafened, ring, input: msg.input });
      if (restore) this.opts.answered?.();
      await joining;
    } catch (error) {
      restore?.();
      throw error;
    }
  }

  /**
   * Ask the adapter to join as `call.id` in `call.mode`, then tell the device it is in (`joined`). A direct join that
   * fails (the adapter refused it, or gave no usable voice server) is tried once more through the account (bridge),
   * and `joined` says why. Throws a refusal in words.
   */
  private async connect(call: Live, o: JoinOptions, note?: string): Promise<void> {
    const { id, mode } = call;
    if (call.ws.data.progress) send(call.ws, { t: 'progress', step: 'account' });
    // Fetch the bridge's relay credentials while the account answers. A direct join may fall back to
    // a new call id, so wait for its voice server before requesting credentials for that id.
    const bridgeIce = mode === 'bridge' ? this.iceServers(id) : null;
    let result: { direct?: P.DirectVoiceSession } | undefined;
    let failed: string | null = null;
    try {
      const input = o.input !== undefined && this.caps(call.accountId).includes('callInput') ? { input: callInput(o.input) } : {};
      result = await this.sup.command(call.accountId, { t: 'call', call: id, op: 'join', conversation: call.nativeConversation, mode, muted: o.muted, deafened: o.deafened, ...(o.ring ? { ring: true } : {}), ...input }, 45_000);
    } catch (e) {
      if (mode !== 'direct') {
        this.end(call, String((e as Error)?.message || 'Could not join the call.'), false);
        throw e;
      }
      failed = String((e as Error)?.message ?? e);
    }
    if (this.live.get(id) !== call) return; // ended (or switched again) while joining
    if (mode === 'direct') {
      const s = result?.direct;
      if (failed === null && (!s || !VOICE_HOSTS[call.network]!.test(s.endpoint))) failed = 'no usable voice server';
      if (failed !== null) return this.rejoin(call, 'bridge', o, `Couldn't connect from this device (${failed}), so the account's connection carries the call.`);
      call.direct = s;
    }
    if (call.ws.data.progress) send(call.ws, { t: 'progress', step: 'relay' });
    const iceServers = await (bridgeIce ?? this.iceServers(id));
    if (this.live.get(id) !== call) return; // ended while fetching TURN credentials
    this.joined(call, iceServers, note);
    // If the device changed mute/deafen while the adapter was still joining, sync it now that the join settled.
    if (call.muted !== !!o.muted || call.deafened !== !!o.deafened) {
      this.forward(call, { op: 'mute', muted: call.muted, deafened: call.deafened });
    }
  }

  private joined(call: Live, iceServers: P.IceServer[], note?: string) {
    const { id, mode } = call;
    if (!call.ws.data.progress) this.store.callSetup.release(call.ws.data);
    call.switching = false;
    call.key = crypto.randomUUID();
    send(call.ws, {
      t: 'joined',
      call: id,
      key: call.key,
      mode,
      ...(call.moved ? { moved: { since: call.started, muted: call.muted, deafened: call.deafened, unmuteOnListen: call.unmuteOnListen } } : {}),
      iceServers,
      ...(call.direct ? { direct: { session: call.direct, socket: `/api/call/${id}/voice`, relayOnly: iceServers.length > 0 } } : {}),
      ...(note ? { note } : {}),
    });
    if (call.moved && call.state) send(call.ws, { t: 'state', state: this.hubState(call, call.state) });
    call.moved = false;
    this.opts.changed?.(this.active());
  }

  /** A new bridge offer replaces the peer inside the account's existing call. A direct connection
   * belongs to its device, so get a fresh one through the same non-ringing path as switching modes. */
  private async move(call: Live, ws: ServerWebSocket<CallSocketData>, key: string, input?: P.CallInput) {
    if (ws.data.progress) send(ws, { t: 'progress', step: 'relay' });
    const ice = call.mode === 'bridge' ? await this.iceServers(call.id) : [];
    if (this.live.get(call.id) !== call || call.key !== key || ws.data.call || ws.readyState !== WebSocket.OPEN) throw new Error('This call has ended or moved.');
    const old = call.ws;
    call.ws = ws;
    ws.data.call = call.id;
    call.moved = true;
    send(old, { t: 'ended', reason: 'Call moved to another device', moved: true });
    old.close(1000, 'moved');
    if (call.mode === 'direct') return this.rejoin(call, call.mode, { muted: call.muted, deafened: call.deafened, input });
    if (call.video) this.forward(call, { op: 'video', camera: false, screen: false });
    if (input) this.forward(call, { op: 'input', input });
    this.joined(call, ice);
  }

  /**
   * The device asks to carry its call the other way (`switch`): the account leaves and joins again in that mode
   * (rejoin). Never rings. The same socket gets a new `joined`; a join that fails ends the call, in words.
   */
  private async switchMode(call: Live, msg: Extract<P.CallClientMessage, { op: 'switch' }>) {
    if (msg.mode !== 'bridge' && msg.mode !== 'direct') throw new Error('mode must be bridge or direct');
    if (msg.mode === 'direct' && !VOICE_HOSTS[call.network]) throw new Error(`${NETWORK_META[call.network].name} calls can't connect from this device.`);
    if (msg.mode === call.mode || call.switching) return;
    call.switching = true;
    try {
      await this.rejoin(call, msg.mode, { muted: msg.muted, deafened: msg.deafened, input: msg.input });
    } finally {
      call.switching = false;
    }
  }

  /**
   * Leave, then join again in `mode` under a new call id. The call takes its new id before the leave, so nothing the
   * adapter says about the old one reaches the device: the leave itself can end the old call from the client's side
   * ("disconnected"), and that must not end this one. The leave is awaited: the account is in the channel until it is
   * done.
   */
  private async rejoin(call: Live, mode: P.CallMode, o: JoinOptions, note?: string) {
    for (const v of call.voice) {
      try {
        v.close(1000, 'switching');
      } catch {}
    }
    call.voice.clear();
    call.switching = true;
    call.state = undefined;
    if (call.dm) {
      // An explicit move or mode change leaves the original invitation behind.
      if (call.key) call.dm.invitation = undefined;
      call.dm.together = false;
    }
    call.muted = !!o.muted;
    call.deafened = !!o.deafened;
    call.key = undefined;
    this.opts.changed?.(this.active());
    const old = call.id;
    this.live.delete(old);
    const id = crypto.randomUUID();
    call.id = id;
    call.mode = mode;
    call.direct = undefined;
    this.live.set(id, call);
    this.byAccount.set(call.accountId, id);
    call.ws.data.call = id;
    await this.sup.command(call.accountId, { t: 'call', call: old, op: 'leave' }, 15_000).catch(() => {});
    if (this.live.get(id) !== call) return; // the device left meanwhile
    await this.connect(call, o, note);
  }

  /** Short-lived TURN credentials: Cloudflare Realtime TURN when configured, plus coturn static-auth-secret if set. */
  private async iceServers(callId: string): Promise<P.IceServer[]> {
    const t = this.opts.turn;
    const out: P.IceServer[] = [];
    if (t?.cloudflare?.keyId && t.cloudflare.apiToken) {
      const cf = t.cloudflare;
      const base = (cf.endpoint ?? 'https://rtc.live.cloudflare.com').replace(/\/+$/, '');
      const ttl = cf.ttlSeconds ?? t.ttlSeconds ?? 12 * 3600;
      const doFetch = cf.fetch ?? fetch;
      try {
        const res = await doFetch(`${base}/v1/turn/keys/${encodeURIComponent(cf.keyId)}/credentials/generate-ice-servers`, {
          method: 'POST',
          headers: { authorization: `Bearer ${cf.apiToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ttl }),
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { iceServers?: P.IceServer | P.IceServer[] };
        const list = Array.isArray(data.iceServers) ? data.iceServers : data.iceServers ? [data.iceServers] : [];
        for (const s of list) {
          const urls = Array.isArray(s.urls) ? s.urls.filter((u): u is string => typeof u === 'string' && u.length > 0) : typeof s.urls === 'string' && s.urls ? [s.urls] : [];
          if (!urls.length) continue;
          out.push({
            urls,
            ...(typeof s.username === 'string' ? { username: s.username } : {}),
            ...(typeof s.credential === 'string' ? { credential: s.credential } : {}),
          });
        }
      } catch (e) {
        console.warn(`calls: Cloudflare TURN credential fetch failed; falling back to local TURN if configured: ${(e as Error)?.message ?? e}`);
      }
    }
    if (t?.urls?.length && t.secret) {
      const username = `${Math.floor(Date.now() / 1000) + (t.ttlSeconds ?? 12 * 3600)}:${callId}`;
      const credential = createHmac('sha1', t.secret).update(username).digest('base64');
      out.push({ urls: t.urls, username, credential });
    }
    return out;
  }

  private end(call: Live, reason: string, tellAdapter: boolean) {
    if (!this.live.delete(call.id)) return;
    this.store.callSetup.release(call.ws.data);
    if (this.byAccount.get(call.accountId) === call.id) this.byAccount.delete(call.accountId);
    if (call.key) this.opts.changed?.(this.active());
    if (tellAdapter) this.sup.command(call.accountId, { t: 'call', call: call.id, op: 'leave' }, 15_000).catch(() => {});
    for (const v of call.voice) {
      try {
        v.close(1000, reason);
      } catch {}
    }
    send(call.ws, { t: 'ended', reason });
    try {
      call.ws.close(1000, reason.slice(0, 100));
    } catch {}
  }

  // ------------------------------------------------------------ adapter side

  /** A caller may hang up before the first complete roster, or Discord may end the
   * invitation without a last voice update. Only honor the invitation we answered. */
  onInvitationEnded(accountId: string, id: string) {
    const call = this.live.get(this.byAccount.get(accountId) ?? '');
    if (call?.dm?.invitation === id) this.end(call, 'Call ended', true);
  }

  onAdapterEvent(accountId: string, ev: Extract<P.AdapterEvent, { t: 'call' }>) {
    const call = this.live.get(ev.call);
    if (!call || call.accountId !== accountId) return;
    if (ev.ended) return this.end(call, ev.ended, false);
    // The voice server moved: the device may now open its socket to the new endpoint.
    const moved = ev.signal as { kind?: string; endpoint?: string; token?: string } | undefined;
    if (moved?.kind === 'voice-server' && call.direct) {
      if (!moved.endpoint || !VOICE_HOSTS[call.network]?.test(moved.endpoint) || !moved.token) return;
      call.direct = { ...call.direct, endpoint: moved.endpoint, token: moved.token };
    }
    if (ev.signal !== undefined) send(call.ws, { t: 'signal', data: ev.signal });
    if (ev.state) {
      const state = this.hubState(call, ev.state);
      if (call.dm && !state.stage) {
        // Never hang up on an initial self-only snapshot while the other end rings.
        // End in place of forwarding the final departure (one sound and one end).
        const { self, together } = call.dm;
        // A missing voice roster can look empty during a reconnect. Only a
        // roster that still includes us can confirm we are alone.
        if (together && !state.participants.length) return;
        if (state.participants.some((p) => p.id === self)) {
          if (state.participants.some((p) => p.id !== self)) call.dm.together = true;
          else if (together) return this.end(call, 'Call ended', true);
        }
      }
      call.state = ev.state;
      send(call.ws, { t: 'state', state });
    }
    if (ev.effect && typeof ev.effect.who === 'string') {
      const who = hubId('idn', call.network, ev.effect.who);
      send(call.ws, { t: 'effect', effect: { ...ev.effect, who } });
    }
  }

  /** The adapter disconnected: its calls are gone. */
  onAdapterGone(accountId: string) {
    const id = this.byAccount.get(accountId);
    if (id) this.end(this.live.get(id)!, 'the account disconnected', false);
  }

  /** Native user ids become hub identity ids, with the identities alongside so the device can draw them. */
  private hubState(call: Live, st: P.CallState): P.CallState<P.HubId> & { identities: P.IdentityView[] } {
    const idn = (native: P.NativeId) => hubId('idn', call.network, native);
    const participants = st.participants.map((p) => ({ ...p, id: idn(p.id) }));
    const video = Array.isArray(st.video) ? st.video.filter((v) => typeof v?.who === 'string' && typeof v.slot === 'string').map((v) => ({ slot: v.slot, who: idn(v.who), source: v.source === 'stream' ? ('stream' as const) : ('camera' as const) })) : undefined;
    const self = st.self
      ? (() => {
          const { watching, ...selfRest } = st.self;
          return { ...selfRest, ...(Array.isArray(watching) ? { watching: watching.filter((w) => typeof w === 'string').map(idn) } : {}) };
        })()
      : undefined;
    return {
      conversation: call.conversation,
      participants,
      ...(st.stage ? { stage: hubStage(st.stage) } : {}),
      ...(video ? { video } : {}),
      ...(self ? { self } : {}),
      identities: this.store.identitiesByIds([...new Set([...participants.map((p) => p.id), ...(video ?? []).map((v) => v.who)])]),
    };
  }

  // ------------------------------------------------------------ voice socket (direct mode)

  /** Upgrade /api/call/<id>/voice. The query carries only the protocol version. */
  upgradeVoice(req: Request, server: { upgrade(req: Request, o: { data: VoiceSocketData }): boolean }, callId: string, url: URL): Response | undefined {
    const call = this.live.get(callId);
    if (!call?.direct) return new Response('no such direct call', { status: 404 });
    const v = url.searchParams.get('v') ?? '8';
    if (!/^\d{1,2}$/.test(v)) return new Response('bad version', { status: 400 });
    const upstreamUrl = `wss://${call.direct.endpoint.replace(/:443$/, '')}/?v=${v}`;
    // The upstream opens in voiceOpen, once the device's socket exists.
    const data: VoiceSocketData = { kind: 'voice', call: callId, upstreamUrl, ua: req.headers.get('user-agent') ?? undefined, queue: [], queuedBytes: 0 };
    if (!server.upgrade(req, { data })) return new Response('upgrade failed', { status: 400 });
    return undefined;
  }

  voiceOpen(ws: ServerWebSocket<VoiceSocketData>) {
    const call = this.live.get(ws.data.call);
    if (!call) return ws.close(1000, 'call ended');
    call.voice.add(ws);
    const { upstreamUrl, ua } = ws.data;
    // Bun's WebSocket takes headers; the device's own browser is the client, so it is named as such.
    const up = new WebSocket(upstreamUrl, { headers: ua ? { 'User-Agent': ua } : {} } as any);
    up.binaryType = 'arraybuffer';
    ws.data.upstream = up;
    up.onopen = () => {
      if (!call.voice.has(ws)) {
        try {
          up.close(1000);
        } catch {}
        return;
      }
      for (const m of ws.data.queue) up.send(m);
      ws.data.queue = [];
      ws.data.queuedBytes = 0;
    };
    up.onmessage = (e) => {
      const d = typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer);
      call.bytes.down += typeof d === 'string' ? Buffer.byteLength(d) : d.byteLength;
      try {
        ws.send(d);
      } catch {}
    };
    up.onclose = (e) => {
      try {
        ws.close(e.code >= 4000 && e.code < 5000 ? e.code : 1000, (e.reason || 'voice server closed').slice(0, 100));
      } catch {}
    };
    up.onerror = () => {
      try {
        ws.close(1011, 'voice server unreachable');
      } catch {}
    };
  }

  voiceMessage(ws: ServerWebSocket<VoiceSocketData>, msg: string | Buffer) {
    const call = this.live.get(ws.data.call);
    if (!call) return;
    const d = typeof msg === 'string' ? msg : new Uint8Array(msg);
    const bytes = typeof d === 'string' ? Buffer.byteLength(d) : d.byteLength;
    call.bytes.up += bytes;
    const up = ws.data.upstream;
    if (up && up.readyState === WebSocket.OPEN) {
      up.send(d);
      return;
    }
    if (ws.data.queue.length >= VOICE_QUEUE_MAX_MSGS || ws.data.queuedBytes + bytes > VOICE_QUEUE_MAX_BYTES) {
      ws.data.queue = [];
      ws.data.queuedBytes = 0;
      call.voice.delete(ws);
      try {
        up?.close(1008, 'voice proxy queue full');
      } catch {}
      try {
        ws.close(1008, 'voice proxy queue full');
      } catch {}
      return;
    }
    ws.data.queue.push(d);
    ws.data.queuedBytes += bytes;
  }

  voiceClose(ws: ServerWebSocket<VoiceSocketData>) {
    this.live.get(ws.data.call)?.voice.delete(ws);
    ws.data.queue = [];
    ws.data.queuedBytes = 0;
    try {
      ws.data.upstream?.close(1000);
    } catch {}
  }
}

function send(ws: ServerWebSocket<CallSocketData>, m: P.CallServerMessage | (Omit<Extract<P.CallServerMessage, { t: 'state' }>, 'state'> & { state: unknown })) {
  try {
    ws.send(JSON.stringify(m));
  } catch {}
}

const SELF_ACTIONS: readonly P.StageSelfAction[] = ['raiseHand', 'lowerHand', 'speak', 'listen'];
const MOVES: readonly P.StageMove[] = ['invite', 'audience'];

/**
 * A stage's facts as the device gets them: only what the protocol has, each checked. An adapter from before `can`
 * sent `moderator: boolean`; that becomes `canOn` (both moves, or none), so its stages keep their moderator's buttons.
 */
export function hubStage(st: P.CallStage & { moderator?: unknown }): P.CallStage {
  const list = <T extends string>(x: unknown, ok: readonly T[]): T[] | undefined => (Array.isArray(x) ? x.filter((a): a is T => ok.includes(a)) : undefined);
  const can = list(st.can, SELF_ACTIONS);
  const canOn = list(st.canOn, MOVES) ?? (typeof st.moderator === 'boolean' ? (st.moderator ? [...MOVES] : []) : undefined);
  return {
    topic: typeof st.topic === 'string' ? st.topic : null,
    ...(can ? { can } : {}),
    ...(canOn ? { canOn } : {}),
    ...(typeof st.listeners === 'number' && Number.isFinite(st.listeners) && st.listeners >= 0 ? { listeners: Math.round(st.listeners) } : {}),
  };
}
