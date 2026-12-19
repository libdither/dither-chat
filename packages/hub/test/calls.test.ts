/**
 * The hub's side of calls: what it asks the adapter, what it tells the device, and what it refuses.
 */
import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { hubId } from '@dither-chat/protocol/ids';
import { Calls, hubStage } from '../src/calls.ts';
import { CallSetup } from '../src/callsetup.ts';
import { FakeClock } from './fixtures/clock.ts';

type Sent = any[];

function setup(reply: (cmd: any) => unknown = () => ({}), caps: string[] = ['calls'], network = 'discord', shape = 'channel') {
  const commands: any[] = [];
  const store = {
    callSetup: new CallSetup(),
    account: (id: string) => ({ id, network, capabilities: JSON.stringify(caps), self_identity: hubId('idn', 'discord', 'self') }),
    one: () => ({ shape, nativeId: direct.channelId }),
    nativeOf: (kind: string, id: string) => ({ network: id.startsWith('idn_signal_') ? 'signal' : 'discord', nativeId: kind === 'identity' ? id.replace(/^idn_[a-z]+_/, '') : '1100000000000000001' }),
    identitiesByIds: () => [],
  } as any;
  const sup = {
    online: () => true,
    command: async (_acc: string, cmd: any) => {
      commands.push(cmd);
      const r = reply(cmd);
      if (r instanceof Error) throw r;
      return r;
    },
  } as any;
  const calls = new Calls(store, sup, { turn: { urls: ['turn:100.64.0.10:3478?transport=udp'], secret: 'shh' }, pickAccount: (_c, a) => a ?? 'acc_a' });
  const socket = () => {
    const sent: Sent = [];
    const ws = { data: { kind: 'call' } as any, sent, readyState: WebSocket.OPEN, closed: false, send: (m: string) => sent.push(JSON.parse(m)), close() { this.closed = true; } };
    return ws;
  };
  return { calls, commands, socket };
}

const join = (mode: 'bridge' | 'direct', account = 'acc_a') => JSON.stringify({ op: 'join', account, conversation: 'cnv_x', mode });
const tick = () => Bun.sleep(5);

const direct = { network: 'discord', endpoint: 'c-iad20-1234.discord.media:2087', token: 't0k', serverId: 'g', channelId: '1100000000000000001', userId: 'u', sessionId: 's' };

describe('calls', () => {
  test('overlapping invites and an abandoned socket release queued work only when all are done', async () => {
    const clock = new FakeClock();
    const setup = new CallSetup(clock);
    const socket = {};
    setup.hold('first', 100);
    setup.hold('second', 100);
    setup.hold(socket, 10);
    let ran = false;
    const pending = setup.wait().then(() => { ran = true; });
    setup.release('first');
    setup.hold(socket, 30);
    await clock.advance(10);
    setup.release('second');
    await clock.settle();
    expect(ran).toBe(false);
    await clock.advance(20);
    await pending;
    expect(clock.pending).toBe(0);
  });

  test('a direct join asks the adapter with the native conversation and hands out TURN credentials', async () => {
    const { calls, commands, socket } = setup((c) => (c.op === 'join' ? { direct } : {}));
    const ws = socket();
    calls.message(ws as any, join('direct'));
    await tick();
    expect(commands[0]).toMatchObject({ t: 'call', op: 'join', conversation: '1100000000000000001', mode: 'direct' });
    const joined = ws.sent.find((m) => m.t === 'joined');
    expect(joined.direct.session.endpoint).toBe(direct.endpoint);
    expect(joined.direct.relayOnly).toBe(true);
    expect(joined.direct.socket).toBe(`/api/call/${joined.call}/voice`);
    const ice = joined.iceServers[0];
    expect(ice.credential).toBe(createHmac('sha1', 'shh').update(ice.username).digest('base64'));
    expect(Number(ice.username.split(':')[0])).toBeGreaterThan(Date.now() / 1000);
  });

  test('direct mode where the network has none: the call goes through the account (bridge), and the device is told', async () => {
    const { calls, commands, socket } = setup((c) => (c.op === 'join' ? { direct } : {}), ['calls'], 'signal');
    const ws = socket();
    calls.message(ws as any, join('direct'));
    await tick();
    expect(commands[0]).toMatchObject({ t: 'call', op: 'join', mode: 'bridge' });
    const joined = ws.sent.find((m) => m.t === 'joined');
    expect(joined.mode).toBe('bridge');
    expect(joined.direct).toBeUndefined();
    expect(calls.stats()[0]!.mode).toBe('bridge');
  });

  test('a voice endpoint outside the network is never handed out: the call goes through the account instead', async () => {
    const { calls, socket } = setup((c) => (c.op === 'join' ? { direct: { ...direct, endpoint: 'evil.example.com:443' } } : {}));
    const ws = socket();
    calls.message(ws as any, join('direct'));
    await tick();
    expect(JSON.stringify(ws.sent)).not.toContain('evil.example.com');
    const joined = ws.sent.find((m) => m.t === 'joined');
    expect(joined.mode).toBe('bridge');
    expect(joined.note).toContain('no usable voice server');
    expect(calls.stats()).toEqual([expect.objectContaining({ mode: 'bridge' })]);
  });

  test('a moved voice server is followed only to the network own hosts', async () => {
    const { calls, socket } = setup((c) => (c.op === 'join' ? { direct } : {}));
    const ws = socket();
    calls.message(ws as any, join('direct'));
    await tick();
    const id = ws.sent.find((m) => m.t === 'joined').call;
    calls.onAdapterEvent('acc_a', { t: 'call', call: id, signal: { kind: 'voice-server', endpoint: 'evil.example.com', token: 'x' } });
    expect(ws.sent.filter((m) => m.t === 'signal')).toHaveLength(0);
    calls.onAdapterEvent('acc_a', { t: 'call', call: id, signal: { kind: 'voice-server', endpoint: 'c-ord1-9.discord.media', token: 'y' } });
    expect(ws.sent.filter((m) => m.t === 'signal')).toHaveLength(1);
  });

  test('only an explicit move takes over a bridge, preserving the account connection and mute', async () => {
    const { calls, commands, socket } = setup(undefined, ['calls', 'callVideo']);
    const a = socket();
    const b = socket();
    calls.message(a as any, join('bridge'));
    const { call } = await waiting(a)('joined');
    calls.message(a as any, JSON.stringify({ op: 'mute', muted: true, deafened: true }));
    calls.message(a as any, JSON.stringify({ op: 'video', camera: true, screen: true }));
    const { key } = calls.active()[0];
    expect(a.sent.find((m) => m.t === 'joined').key).toBe(key);
    const duplicate = socket();
    calls.message(duplicate as any, join('bridge'));
    expect((await waiting(duplicate)('error')).t).toBe('error');
    expect(a.closed).toBe(false);
    const move = JSON.stringify({ ...JSON.parse(join('bridge')), move: key });
    calls.message(b as any, move);
    expect(await waiting(b)('joined')).toMatchObject({ t: 'joined', call, moved: { muted: true, deafened: true, unmuteOnListen: true } });
    expect(a.sent.find((m) => m.t === 'ended')?.reason).toContain('another device');
    expect(a.closed).toBe(true);
    expect(calls.active()[0].key).not.toBe(key);
    expect(calls.leaveOwned(key)).toBe(false);
    const stale = socket();
    calls.message(stale as any, move);
    expect((await waiting(stale)('error')).t).toBe('error');
    calls.message(a as any, JSON.stringify({ op: 'leave' }));
    calls.close(a as any);
    expect(commands.map((c) => c.op)).toEqual(['join', 'mute', 'video', 'video']);
    expect(commands.at(-1)).toMatchObject({ camera: false, screen: false });
    expect(calls.stats()).toHaveLength(1);
    calls.close(b as any);
    expect(commands.at(-1)).toMatchObject({ op: 'leave', call });
    expect(calls.active()).toEqual([]);
    const after = socket();
    calls.message(after as any, move);
    expect((await waiting(after)('error')).t).toBe('error');
    expect(commands.at(-1).op).toBe('leave');
  });

  test('a direct move negotiates a new connection without ringing anyone', async () => {
    const { calls, commands, socket } = setup(() => ({ direct }));
    const a = socket();
    const b = socket();
    calls.message(a as any, join('direct'));
    const first = await waiting(a)('joined');
    calls.message(b as any, JSON.stringify({ ...JSON.parse(join('direct')), move: calls.active()[0].key }));
    const next = await waiting(b)('joined');
    expect(next).toMatchObject({ t: 'joined', mode: 'direct', moved: { muted: false } });
    expect(next.call).not.toBe(first.call);
    expect(commands.map((c) => c.op)).toEqual(['join', 'leave', 'join']);
    expect(commands.at(-1).ring).toBeUndefined();
  });

  test('events from another account do not reach this call', async () => {
    const { calls, socket } = setup();
    const ws = socket();
    calls.message(ws as any, join('bridge'));
    await tick();
    const id = ws.sent.find((m) => m.t === 'joined').call;
    calls.onAdapterEvent('acc_b', { t: 'call', call: id, ended: 'nope' });
    expect(ws.sent.some((m) => m.t === 'ended')).toBe(false);
    calls.onAdapterEvent('acc_a', { t: 'call', call: id, state: { conversation: 'x', participants: [{ id: '42', muted: true, deafened: false, speaking: false }] } });
    const st = ws.sent.find((m) => m.t === 'state').state;
    expect(st.conversation).toBe('cnv_x');
    expect(st.participants[0].id).toStartWith('idn_');
  });

  test('in a call: one person\'s volume and mute, the microphone, a stage, the soundboard, each only where the account can', async () => {
    const all = ['calls', 'callVolume', 'callInput', 'stage', 'soundboard'];
    const { calls, commands, socket } = setup((c) => (c.op === 'sounds' ? { sounds: [{ id: '5', name: 'airhorn', guild: '0' }] } : {}), all);
    const ws = socket();
    calls.message(ws as any, JSON.stringify({ op: 'join', account: 'acc_a', conversation: 'cnv_x', mode: 'bridge', input: { noiseSuppression: false, sensitivity: -50.4 } }));
    await tick();
    expect(commands[0]).toMatchObject({ op: 'join', input: { noiseSuppression: false, sensitivity: -50 } });
    const send = (m: unknown) => calls.message(ws as any, JSON.stringify(m));
    send({ op: 'local', user: 'idn_discord_42', volume: 350 });
    send({ op: 'local', user: 'idn_discord_42', muted: true });
    send({ op: 'input', input: { noiseSuppression: true, sensitivity: 7 } });
    send({ op: 'stage', action: 'raiseHand' });
    send({ op: 'stage', action: 'invite', user: 'idn_discord_43' });
    send({ op: 'sounds' });
    send({ op: 'sound', sound: '5', guild: '0' });
    await tick();
    expect(commands.slice(1).map(({ call: _c, t: _t, ...rest }) => rest)).toEqual([
      { op: 'local', user: '42', volume: 200 },
      { op: 'local', user: '42', muted: true },
      { op: 'input', input: { noiseSuppression: true, sensitivity: 'auto' } },
      { op: 'stage', action: 'raiseHand' },
      { op: 'stage', action: 'invite', user: '43' },
      { op: 'sounds' },
      { op: 'sound', sound: '5', guild: '0' },
    ]);
    expect(ws.sent.find((m) => m.t === 'sounds')).toEqual({ t: 'sounds', sounds: [{ id: '5', name: 'airhorn', guild: '0' }] });
    // Out of shape: refused here, nothing asked.
    const before = commands.length;
    send({ op: 'stage', action: 'invite' });
    send({ op: 'stage', action: 'raiseHand', user: 'idn_discord_43' });
    send({ op: 'stage', action: 'dance' });
    send({ op: 'sound', sound: '../x', guild: '0' });
    send({ op: 'local', user: 'idn_signal_42', volume: 50 });
    await tick();
    expect(commands.length).toBe(before);
    expect(ws.sent.filter((m) => m.t === 'error').map((m) => m.message)).toEqual(['Whom?', 'That is about yourself.', 'Not a stage action.', 'Which sound?', 'Nobody by that id in this call.']);
  });

  test("an old adapter: volume, stages and sounds are refused in words; the microphone's handling is kept on the device", async () => {
    const { calls, commands, socket } = setup();
    const ws = socket();
    calls.message(ws as any, JSON.stringify({ op: 'join', account: 'acc_a', conversation: 'cnv_x', mode: 'bridge', input: { noiseSuppression: false, sensitivity: 'auto' } }));
    await tick();
    expect(commands[0].input).toBeUndefined();
    for (const m of [{ op: 'local', user: 'idn_discord_42', volume: 50 }, { op: 'input', input: {} }, { op: 'stage', action: 'raiseHand' }, { op: 'sounds' }]) calls.message(ws as any, JSON.stringify(m));
    await tick();
    expect(commands.length).toBe(1);
    expect(ws.sent.filter((m) => m.t === 'error').map((m) => m.message)).toEqual(["Changing one person's volume isn't available for this account.", "Stages isn't available for this account.", "The soundboard isn't available for this account."]);
  });

  test("the adapter's effects and stage reach the device in hub ids", async () => {
    const { calls, socket } = setup();
    const ws = socket();
    calls.message(ws as any, join('bridge'));
    await tick();
    const id = ws.sent.find((m) => m.t === 'joined').call;
    calls.onAdapterEvent('acc_a', { t: 'call', call: id, effect: { who: '42', emoji: '🎉' } });
    calls.onAdapterEvent('acc_a', { t: 'call', call: id, state: { conversation: 'c', participants: [{ id: '42', muted: false, deafened: false, speaking: false, stage: 'hand', volume: 50 }], stage: { topic: 'Town hall', moderator: true } as any } });
    expect(ws.sent.find((m) => m.t === 'effect')).toEqual({ t: 'effect', effect: { who: hubId('idn', 'discord', '42'), emoji: '🎉' } });
    const st = ws.sent.find((m) => m.t === 'state').state;
    // An adapter from before `can` says `moderator`: the device gets it as what this account may do to others.
    expect(st.stage).toEqual({ topic: 'Town hall', canOn: ['invite', 'audience'] });
    expect(st.participants[0]).toMatchObject({ id: hubId('idn', 'discord', '42'), stage: 'hand', volume: 50 });
  });

  test("a stage's facts reach the device checked: what you may do, the listeners' count", () => {
    expect(hubStage({ topic: 'T', can: ['speak', 'fly' as any], canOn: ['invite'], listeners: 4210.4 })).toEqual({ topic: 'T', can: ['speak'], canOn: ['invite'], listeners: 4210 });
    expect(hubStage({ topic: null, moderator: false } as any)).toEqual({ topic: null, canOn: [] });
    expect(hubStage({ topic: 3 as any, listeners: -1 })).toEqual({ topic: null });
  });

  test('video and watching go to the adapter only in bridge mode, only where it can, with native ids', async () => {
    const { calls, commands, socket } = setup((c) => (c.op === 'join' ? { direct } : {}), ['calls', 'callVideo', 'watchStreams']);
    const ws = socket();
    calls.message(ws as any, join('bridge'));
    await tick();
    calls.message(ws as any, JSON.stringify({ op: 'video', camera: true, screen: false }));
    calls.message(ws as any, JSON.stringify({ op: 'watch', user: 'idn_discord_42', on: true }));
    await tick();
    expect(commands.find((c) => c.op === 'video')).toMatchObject({ t: 'call', op: 'video', camera: true, screen: false });
    expect(commands.find((c) => c.op === 'watch')).toMatchObject({ op: 'watch', user: '42', on: true });

    // Direct mode carries no video: the device is told why.
    const d = socket();
    calls.message(d as any, join('direct', 'acc_b'));
    await tick();
    calls.message(d as any, JSON.stringify({ op: 'video', camera: true, screen: false }));
    await tick();
    expect(d.sent.find((m) => m.t === 'error')?.message).toContain("account's connection");

    // An adapter without the capability: refused in words, nothing asked.
    const old = setup(() => ({}), ['calls']);
    const o = old.socket();
    old.calls.message(o as any, join('bridge'));
    await tick();
    old.calls.message(o as any, JSON.stringify({ op: 'watch', user: 'idn_discord_42', on: true }));
    await tick();
    expect(o.sent.find((m) => m.t === 'error')?.message).toContain("isn't available");
    expect(old.commands.some((c) => c.op === 'watch')).toBe(false);
  });

  /** A socket that can wait for its n-th message of a kind: the exact thing a step checks. */
  const waiting = (ws: { sent: Sent; send: (m: string) => void }) => {
    const waits: { t: string; n: number; resolve: (m: any) => void }[] = [];
    const push = ws.send;
    ws.send = (m: string) => {
      push(m);
      for (const w of [...waits]) if (ws.sent.filter((x) => x.t === w.t).length >= w.n) {
        waits.splice(waits.indexOf(w), 1);
        w.resolve(ws.sent.filter((x) => x.t === w.t)[w.n - 1]);
      }
    };
    return (t: string, n = 1): Promise<any> => {
      const have = ws.sent.filter((x) => x.t === t);
      return have.length >= n ? Promise.resolve(have[n - 1]) : new Promise((resolve) => waits.push({ t, n, resolve }));
    };
  };

  test('the notification and socket can both hang up, but only once and only for that owner', async () => {
    const { calls, commands, socket } = setup();
    const ws = socket();
    calls.message(ws as any, join('bridge'));
    const { key } = await waiting(ws)('joined');
    expect(calls.leaveOwned(key)).toBe(true);
    calls.message(ws as any, JSON.stringify({ op: 'leave' }));
    calls.close(ws as any);
    expect(ws.sent.filter((m) => m.t === 'ended')).toEqual([{ t: 'ended', reason: 'You left' }]);
    const next = socket();
    calls.message(next as any, join('bridge'));
    const joined = await waiting(next)('joined');
    expect(calls.leaveOwned(key)).toBe(false);
    expect(calls.active().map((c) => c.key)).toEqual([joined.key]);
    expect(commands.map((c) => c.op)).toEqual(['join', 'leave', 'join']);
  });

  for (const mode of ['bridge', 'direct'] as const) {
    test(`Discord DM in ${mode} mode leaves once when the other participant departs`, async () => {
      const { calls, commands, socket } = setup(() => ({ direct }), ['calls'], 'discord', 'direct');
      const ws = socket();
      calls.message(ws as any, join(mode));
      const { call } = await waiting(ws)('joined');
      const roster = (...ids: string[]) => calls.onAdapterEvent('acc_a', {
        t: 'call', call, state: { conversation: 'dm', participants: ids.map((id) => ({ id, speaking: false, muted: false, deafened: false })) },
      });
      roster();
      roster('self');
      roster('self', 'peer');
      roster(); // temporarily missing roster
      roster('peer', 'self');
      expect(ws.closed).toBe(false);
      roster('self');
      roster();
      calls.onAdapterEvent('acc_a', { t: 'call', call, ended: 'disconnected' });
      expect(ws.sent.map((m) => m.t)).toEqual(['joined', 'state', 'state', 'state', 'state', 'ended']);
      expect(ws.closed).toBe(true);
      expect(calls.active()).toEqual([]);
      expect(commands.map((c) => c.op)).toEqual(['join', 'leave']);
    });
  }

  test('groups, channels and other networks keep their own last-participant policy', async () => {
    for (const [network, shape] of [['discord', 'group'], ['discord', 'channel'], ['signal', 'direct']]) {
      const { calls, socket } = setup(undefined, ['calls'], network, shape);
      const ws = socket();
      calls.message(ws as any, join('bridge'));
      const { call } = await waiting(ws)('joined');
      for (const ids of [['self', 'peer'], ['self']]) {
        calls.onAdapterEvent('acc_a', { t: 'call', call, state: { conversation: 'room', participants: ids.map((id) => ({ id, speaking: false, muted: false, deafened: false })) } });
      }
      expect(calls.active()).toHaveLength(1);
      expect(ws.closed).toBe(false);
    }
  });

  test('a switch: the account leaves, and only then joins again the other way under a new id, never ringing; the same socket is told', async () => {
    let leaveDone!: () => void;
    const left = new Promise<void>((r) => (leaveDone = r));
    const { calls, commands, socket } = setup(async (c: any) => (c.op === 'join' && c.mode === 'direct' ? { direct } : c.op === 'leave' ? left : {}), ['calls', 'callVideo', 'callInput']);
    const ws = socket();
    const next = waiting(ws);
    calls.message(ws as any, JSON.stringify({ op: 'join', account: 'acc_a', conversation: 'cnv_x', mode: 'direct', ring: true }));
    const first = await next('joined');
    expect(first.mode).toBe('direct');
    calls.message(ws as any, JSON.stringify({ op: 'switch', mode: 'bridge', muted: true, deafened: false, input: { noiseSuppression: true, sensitivity: 'auto' } }));
    // Nothing reaches the account while it moves: a mute now waits for the device to say it again.
    calls.message(ws as any, JSON.stringify({ op: 'mute', muted: false, deafened: false }));
    expect(commands.map((c) => c.op)).toEqual(['join', 'leave']);
    expect(commands[1].call).toBe(first.call);
    // The leave itself ends the old call from the client's side (Discord drops it out of the channel): this call goes on.
    calls.onAdapterEvent('acc_a', { t: 'call', call: first.call, ended: 'disconnected' });
    expect(ws.sent.some((m) => m.t === 'ended')).toBe(false);
    leaveDone();
    const again = await next('joined', 2);
    expect(again.mode).toBe('bridge');
    expect(again.direct).toBeUndefined();
    expect(again.call).not.toBe(first.call);
    expect(commands[2]).toMatchObject({ op: 'join', mode: 'bridge', call: again.call, muted: true, deafened: false, input: { noiseSuppression: true } });
    expect(commands[2].ring).toBeUndefined();
    expect(calls.stats()).toEqual([expect.objectContaining({ id: again.call, mode: 'bridge' })]);
    // What the adapter still says about the old call is not this call's any more; the new one's is.
    calls.onAdapterEvent('acc_a', { t: 'call', call: first.call, ended: 'left' });
    expect(ws.sent.some((m) => m.t === 'ended')).toBe(false);
    calls.message(ws as any, JSON.stringify({ op: 'video', camera: true, screen: false }));
    expect(commands.at(-1)).toMatchObject({ op: 'video', call: again.call, camera: true });
  });

  test('a switch to direct where the network has none is refused, and the call goes on', async () => {
    const { calls, commands, socket } = setup(() => ({}), ['calls'], 'signal');
    const ws = socket();
    const next = waiting(ws);
    calls.message(ws as any, join('bridge'));
    await next('joined');
    calls.message(ws as any, JSON.stringify({ op: 'switch', mode: 'direct' }));
    expect((await next('error')).message).toContain("can't connect from this device");
    expect(commands.map((c) => c.op)).toEqual(['join']);
    expect(calls.stats()).toHaveLength(1);
    expect(ws.closed).toBe(false);
  });

  test('a direct join that fails goes through the account instead, once, and the device is told why', async () => {
    // The adapter gives no voice server (its hook missed it), then refuses outright: both fall back to bridge.
    for (const answer of [() => ({}), () => new Error('timed out waiting for the voice server')]) {
      const { calls, commands, socket } = setup((c: any) => (c.op === 'join' && c.mode === 'direct' ? answer() : {}));
      const ws = socket();
      const next = waiting(ws);
      calls.message(ws as any, join('direct'));
      const joined = await next('joined');
      expect(joined.mode).toBe('bridge');
      expect(joined.note).toContain("account's connection carries the call");
      expect(commands.map((c) => `${c.op}${c.mode ? ':' + c.mode : ''}`)).toEqual(['join:direct', 'leave', 'join:bridge']);
      expect(commands[1].call).toBe(commands[0].call);
      expect(commands[2].call).toBe(joined.call);
    }
    // A bridge join that fails is not tried again: the call ends, in words.
    const { calls, commands, socket } = setup((c: any) => (c.op === 'join' ? new Error('no client') : {}));
    const ws = socket();
    const next = waiting(ws);
    calls.message(ws as any, join('direct'));
    expect((await next('error')).message).toBe('no client');
    expect(commands.map((c) => `${c.op}${c.mode ? ':' + c.mode : ''}`)).toEqual(['join:direct', 'leave', 'join:bridge']);
    expect(calls.stats()).toHaveLength(0);
  });

  test('the device leaving while the account moves: nothing is joined after', async () => {
    let leaveDone!: () => void;
    const left = new Promise<void>((r) => (leaveDone = r));
    const { calls, commands, socket } = setup(async (c: any) => (c.op === 'leave' ? left : {}));
    const ws = socket();
    const next = waiting(ws);
    calls.message(ws as any, join('bridge'));
    await next('joined');
    calls.message(ws as any, JSON.stringify({ op: 'switch', mode: 'direct' }));
    calls.message(ws as any, JSON.stringify({ op: 'leave' }));
    expect((await next('ended')).reason).toBe('left');
    leaveDone();
    // Every promise the hub chained on that leave settles before the next turn of the event loop.
    await new Promise<void>((r) => setImmediate(r));
    expect(commands.filter((c) => c.op === 'join')).toHaveLength(1);
  });

  test("the account's own state and the video slots reach the device in hub ids", async () => {
    const { calls, socket } = setup();
    const ws = socket();
    calls.message(ws as any, join('bridge'));
    await tick();
    const id = ws.sent.find((m) => m.t === 'joined').call;
    calls.onAdapterEvent('acc_a', {
      t: 'call',
      call: id,
      state: {
        conversation: 'c',
        participants: [{ id: '42', muted: false, deafened: false, speaking: true, video: true, streaming: true }],
        self: { connected: true, muted: false, deafened: false, camera: true, watching: ['42'] },
        video: [
          { slot: '4', who: '42', source: 'camera' },
          { slot: '5', who: '42', source: 'stream' },
        ],
      },
    });
    const st = ws.sent.find((m) => m.t === 'state').state;
    const who = hubId('idn', 'discord', '42');
    expect(st.self).toEqual({ connected: true, muted: false, deafened: false, camera: true, watching: [who] });
    expect(st.video).toEqual([
      { slot: '4', who, source: 'camera' },
      { slot: '5', who, source: 'stream' },
    ]);
  });

  test('a bridge fetches TURN credentials while the account joins and puts them ahead of coturn fallback', async () => {
    const reqs: { url: string; auth: string | null; ttl: number }[] = [];
    const release = Promise.withResolvers<void>();
    const joining = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    const cfFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}'));
      reqs.push({ url: String(input), auth: h.get('authorization'), ttl: body.ttl });
      requested.resolve();
      await release.promise;
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'cf-user',
            credential: 'cf-pass',
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const store = {
      callSetup: new CallSetup(),
      account: (id: string) => ({ id, network: 'signal', capabilities: JSON.stringify(['calls']) }),
      one: (_sql: string, id: string) => ({ shape: 'direct', nativeId: id }),
      identitiesByIds: () => [],
    } as any;
    const sup = {
      online: () => true,
      command: () => {
        joining.resolve();
        return release.promise;
      },
    } as any;
    const calls = new Calls(store, sup, {
      turn: {
        urls: ['turn:100.64.0.10:3478?transport=udp'],
        secret: 'shh',
        cloudflare: { keyId: 'key-123', apiToken: 'tok-abc', ttlSeconds: 3600, endpoint: 'https://turn.example.test', fetch: cfFetch },
      },
      pickAccount: (_c, a) => a ?? 'acc_a',
    });
    const sent: Sent = [];
    const ws = { data: { kind: 'call' } as any, sent, send: (m: string) => sent.push(JSON.parse(m)), close() {} };
    const next = waiting(ws);
    calls.message(ws as any, join('bridge'));
    // Neither operation can finish until both have started.
    await Promise.all([requested.promise, joining.promise]);
    expect(sent).toHaveLength(0);
    release.resolve();
    expect(reqs).toEqual([{ url: 'https://turn.example.test/v1/turn/keys/key-123/credentials/generate-ice-servers', auth: 'Bearer tok-abc', ttl: 3600 }]);
    const joined = await next('joined');
    expect(joined.iceServers).toHaveLength(2);
    expect(joined.iceServers[0]).toEqual({
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
      username: 'cf-user',
      credential: 'cf-pass',
    });
    expect(joined.iceServers[1].urls).toEqual(['turn:100.64.0.10:3478?transport=udp']);
  });

  test('Cloudflare TURN failure falls back cleanly to coturn without failing the call', async () => {
    const cfFetch = (async () => new Response('upstream error', { status: 502 })) as unknown as typeof fetch;
    const store = {
      callSetup: new CallSetup(),
      account: (id: string) => ({ id, network: 'signal', capabilities: JSON.stringify(['calls']) }),
      one: (_sql: string, id: string) => ({ shape: 'direct', nativeId: id }),
      identitiesByIds: () => [],
    } as any;
    const sup = { online: () => true, command: async () => ({}) } as any;
    const calls = new Calls(store, sup, {
      turn: {
        urls: ['turn:100.64.0.10:3478?transport=udp'],
        secret: 'shh',
        cloudflare: { keyId: 'key-123', apiToken: 'tok-abc', endpoint: 'https://turn.example.test', fetch: cfFetch },
      },
      pickAccount: (_c, a) => a ?? 'acc_a',
    });
    const sent: Sent = [];
    const ws = { data: { kind: 'call' } as any, sent, send: (m: string) => sent.push(JSON.parse(m)), close() {} };
    const next = waiting(ws);
    calls.message(ws as any, join('bridge'));
    const joined = await next('joined');
    expect(joined.iceServers).toHaveLength(1);
    expect(joined.iceServers[0].urls).toEqual(['turn:100.64.0.10:3478?transport=udp']);
  });

  test('mute sent while join is still in flight is held until the adapter joins, then forwarded', async () => {
    const release = Promise.withResolvers<void>();
    const joinSent = Promise.withResolvers<void>();
    const { calls, commands, socket } = setup((cmd) => {
      if (cmd.op === 'join') {
        joinSent.resolve();
        return release.promise.then(() => ({}));
      }
      return {};
    });
    const ws = socket();
    const next = waiting(ws);
    calls.message(ws as any, join('bridge'));
    await joinSent.promise;
    // Device mutes before the adapter finishes joining: must not race ahead of join.
    calls.message(ws as any, JSON.stringify({ op: 'mute', muted: true, deafened: false }));
    expect(commands.filter((c) => c.op === 'mute')).toHaveLength(0);
    release.resolve();
    await next('joined');
    expect(commands.map((c) => c.op)).toEqual(['join', 'mute']);
    expect(commands[1]).toMatchObject({ op: 'mute', muted: true, deafened: false });
  });
});
