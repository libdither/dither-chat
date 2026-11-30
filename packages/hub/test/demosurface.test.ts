/**
 * The demo world's stand-in for an account's own client (demosurface.ts, docs/surfaces.md "The demo"): its screen
 * speaks enough VNC for the page's viewer, draws what it was told to show, and keeps the presses it was sent; the
 * account's side says which apps run where, joins and leaves one, and asks first where showing a chat does more.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import type * as P from '@dither-chat/protocol';
import { DEMO_ALLOW, DEMO_APP_RECT, DEMO_DIALOG, DEMO_SCREEN, DemoScreen, DemoSurface, type DemoActivitySeed } from '../src/demosurface.ts';

const dirs: string[] = [];
const stops: (() => void)[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dither-demosurface-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A VNC viewer as small as the server: it reads exactly the bytes it asks for. */
class Viewer {
  private buf = new Uint8Array(0);
  private waiting: { n: number; resolve: (b: Uint8Array) => void } | null = null;
  private sock!: Socket<undefined>;

  static async open(path: string): Promise<Viewer> {
    const v = new Viewer();
    v.sock = await Bun.connect<undefined>({
      unix: path,
      socket: {
        data(_s, d) {
          const joined = new Uint8Array(v.buf.length + d.length);
          joined.set(v.buf);
          joined.set(d, v.buf.length);
          v.buf = joined;
          v.pump();
        },
      },
    });
    stops.push(() => v.sock.end());
    return v;
  }

  private pump() {
    const w = this.waiting;
    if (!w || this.buf.length < w.n) return;
    this.waiting = null;
    const out = this.buf.slice(0, w.n);
    this.buf = this.buf.subarray(w.n);
    w.resolve(out);
  }

  read(n: number): Promise<Uint8Array> {
    return new Promise((resolve) => {
      this.waiting = { n, resolve };
      this.pump();
    });
  }

  send(bytes: number[]) {
    this.sock.write(new Uint8Array(bytes));
  }

  /** The handshake, to the server's own description of its screen. */
  async hello(): Promise<{ width: number; height: number; name: string }> {
    expect(new TextDecoder().decode(await this.read(12))).toBe('RFB 003.008\n');
    this.sock.write('RFB 003.008\n');
    expect([...(await this.read(2))]).toEqual([1, 1]);
    this.send([1]);
    expect([...(await this.read(4))]).toEqual([0, 0, 0, 0]);
    this.send([1]);
    const init = await this.read(24);
    const d = new DataView(init.buffer);
    const name = new TextDecoder().decode(await this.read(d.getUint32(20)));
    return { width: d.getUint16(0), height: d.getUint16(2), name };
  }

  /** Ask for an update and read it: the rectangle, and a way to look at a pixel of it by its place on the screen. */
  async update(incremental = false) {
    this.send([3, incremental ? 1 : 0, 0, 0, 0, 0, DEMO_SCREEN.width >> 8, DEMO_SCREEN.width & 255, DEMO_SCREEN.height >> 8, DEMO_SCREEN.height & 255]);
    const head = new DataView((await this.read(16)).buffer);
    expect([head.getUint8(0), head.getUint16(2), head.getInt32(12)]).toEqual([0, 1, 0]);
    const rect = { x: head.getUint16(4), y: head.getUint16(6), width: head.getUint16(8), height: head.getUint16(10) };
    const px = await this.read(rect.width * rect.height * 4);
    const at = (x: number, y: number) => [...px.subarray(((y - rect.y) * rect.width + (x - rect.x)) * 4, ((y - rect.y) * rect.width + (x - rect.x)) * 4 + 4)];
    return { rect, at };
  }

  pointer(x: number, y: number, buttons: number) {
    this.send([5, buttons, x >> 8, x & 255, y >> 8, y & 255]);
  }

  click(x: number, y: number) {
    this.pointer(x, y, 1);
    this.pointer(x, y, 0);
  }

  key(sym: number, down = true) {
    this.send([4, down ? 1 : 0, 0, 0, (sym >>> 24) & 255, (sym >> 16) & 255, (sym >> 8) & 255, sym & 255]);
  }
}

function screen() {
  const s = new DemoScreen(tmp(), 'Demo one');
  s.start();
  stops.push(() => s.stop());
  return s;
}

const APP = { conversation: 'c1', app: 'checkers', name: 'Checkers Club', rect: { ...DEMO_APP_RECT } };
const LIGHT = [226, 214, 190, 0];
const DARK = [118, 86, 62, 0];
const PIECE = [200, 60, 60, 0];

describe('the screen', () => {
  test('a viewer gets the screen it describes, whole, in raw pixels', async () => {
    const s = screen();
    const v = await Viewer.open(s.socket);
    expect(await v.hello()).toEqual({ ...DEMO_SCREEN, name: 'demo: Demo one' });
    const u = await v.update();
    expect(u.rect).toEqual({ x: 0, y: 0, ...DEMO_SCREEN });
    // The rail, the list and the main part are told apart.
    expect(u.at(4, 400)).toEqual([24, 25, 32, 0]);
    expect(u.at(300, 700)).toEqual([36, 38, 48, 0]);
    expect(u.at(1270, 790)).toEqual([48, 50, 62, 0]);
    expect(s.state().viewers).toBe(1);
  });

  test('the pixel format the viewer asks for is the one it gets', async () => {
    const s = screen();
    const v = await Viewer.open(s.socket);
    await v.hello();
    // 32 bits, big end first, red in the high byte: red, green, blue land in bytes 0, 1, 2 the other way round from the default's 0, 1, 2.
    v.send([0, 0, 0, 0, 32, 24, 1, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]);
    expect((await v.update()).at(4, 400)).toEqual([0, 24, 25, 32]);
    v.send([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]);
    expect((await v.update()).at(4, 400)).toEqual([32, 25, 24, 0]);
  });

  test('an app is a board; a press on it turns that square over, and the viewer is sent only the square', async () => {
    const s = screen();
    s.show('c1', 'general');
    s.app(APP);
    const v = await Viewer.open(s.socket);
    await v.hello();
    const whole = await v.update();
    const { x, y } = DEMO_APP_RECT;
    // Squares of 120 by 120, light where column plus row is even.
    expect(whole.at(x + 10, y + 10)).toEqual(LIGHT);
    expect(whole.at(x + 130, y + 10)).toEqual(DARK);
    expect(whole.at(x + 959, y + 599)).toEqual(DARK);

    v.click(x + 2 * 120 + 60, y + 3 * 120 + 60);
    const u = await v.update(true);
    expect(u.rect).toEqual({ x: x + 240, y: y + 360, width: 120, height: 120 });
    expect(u.at(x + 300, y + 420)).toEqual(PIECE);
    expect(u.at(x + 245, y + 365)).toEqual(DARK);
    expect(s.state().app?.marked).toEqual(['2,3']);
    expect(s.state().presses).toEqual([{ x: x + 300, y: y + 420, cell: '2,3' }]);

    // Again: turned back.
    v.click(x + 300, y + 420);
    expect((await v.update(true)).at(x + 300, y + 420)).toEqual(DARK);
    expect(s.state().app?.marked).toEqual([]);
  });

  test('the corners of the board are its first and last squares; a press beside it is kept without one', async () => {
    const s = screen();
    s.app(APP);
    const v = await Viewer.open(s.socket);
    await v.hello();
    await v.update();
    const { x, y, width, height } = DEMO_APP_RECT;
    v.click(x, y);
    await v.update(true);
    v.click(x + width - 1, y + height - 1);
    await v.update(true);
    v.click(x - 1, y);
    v.click(x + width, y + height - 1);
    v.click(100, 100);
    await v.update();
    expect(s.state().presses).toEqual([{ x, y, cell: '0,0' }, { x: x + width - 1, y: y + height - 1, cell: '7,4' }, { x: x - 1, y }, { x: x + width, y: y + height - 1 }, { x: 100, y: 100 }]);
    expect(s.state().app?.marked).toEqual(['0,0', '7,4']);
  });

  test('a button held and moved is one press; keys are kept as they were pressed', async () => {
    const s = screen();
    const v = await Viewer.open(s.socket);
    await v.hello();
    v.pointer(50, 60, 1);
    v.pointer(55, 66, 1);
    v.pointer(70, 80, 0);
    v.pointer(70, 80, 4);
    v.key(0x61);
    v.key(0x61, false);
    v.key(0xff0d);
    await v.update();
    expect(s.state().presses).toEqual([{ x: 50, y: 60 }]);
    expect(s.state().keys).toEqual([0x61, 0xff0d]);
  });

  test('what it shows changes the picture: the conversation, the message picked out, the app moved', async () => {
    const s = screen();
    const v = await Viewer.open(s.socket);
    await v.hello();
    const bare = await v.update();
    expect(bare.at(312, 400)).toEqual([48, 50, 62, 0]);
    s.show('c1', 'general', '900000000000000123');
    const picked = await v.update(true);
    expect(picked.rect).toEqual({ x: 0, y: 0, ...DEMO_SCREEN });
    // The picked message's row has its mark at the left edge.
    expect(picked.at(313, 400)).toEqual([250, 190, 60, 0]);
    expect(s.state().shown).toEqual({ conversation: 'c1', message: '900000000000000123' });
    s.app({ ...APP, rect: { x: 400, y: 200, width: 800, height: 500 } });
    const moved = await v.update(true);
    expect(moved.at(405, 205)).toEqual(LIGHT);
    expect(moved.at(320, 205)).toEqual([48, 50, 62, 0]);
    s.app(null);
    expect((await v.update(true)).at(405, 205)).not.toEqual(LIGHT);
  });

  test("the client's own dialog over the app: drawn over it, takes every press, and only its button answers", async () => {
    const s = screen();
    let allowed = 0;
    s.onAllow = () => {
      allowed++;
      s.cover(false);
    };
    s.app(APP);
    const v = await Viewer.open(s.socket);
    await v.hello();
    // A square of the board that the dialog will be over, and one it will not.
    const under = { x: DEMO_DIALOG.x + 10, y: DEMO_DIALOG.y + 300 };
    expect((await v.update()).at(under.x, under.y)).toEqual(LIGHT);
    s.cover(true);
    const covered = await v.update(true);
    expect(covered.rect).toEqual({ x: 0, y: 0, ...DEMO_SCREEN });
    expect(covered.at(under.x, under.y)).toEqual([36, 38, 48, 0]);
    expect(covered.at(DEMO_APP_RECT.x + 5, DEMO_APP_RECT.y + 5)).toEqual(LIGHT);
    expect(s.state().covered).toBe(true);
    // A press on the board does nothing while the dialog is up: no square turns.
    v.click(DEMO_APP_RECT.x + 5, DEMO_APP_RECT.y + 5);
    v.click(under.x, under.y);
    await v.update();
    expect(s.state().presses).toEqual([{ x: DEMO_APP_RECT.x + 5, y: DEMO_APP_RECT.y + 5 }, under]);
    expect(s.state().app?.marked).toEqual([]);
    expect(allowed).toBe(0);
    v.click(DEMO_ALLOW.x + DEMO_ALLOW.width / 2, DEMO_ALLOW.y + DEMO_ALLOW.height / 2);
    const after = await v.update(true);
    expect(allowed).toBe(1);
    expect(s.state().covered).toBe(false);
    expect(after.at(under.x, under.y)).toEqual(LIGHT);
    // And the board takes presses again.
    v.click(DEMO_APP_RECT.x + 5, DEMO_APP_RECT.y + 5);
    await v.update(true);
    expect(s.state().app?.marked).toEqual(['0,0']);
    // Out of the app, nothing is covered.
    s.cover(true);
    s.app(null);
    expect(s.state().covered).toBe(false);
  });

  test('two viewers each get what changed; one that leaves is not counted', async () => {
    const s = screen();
    s.app(APP);
    const a = await Viewer.open(s.socket);
    const b = await Viewer.open(s.socket);
    await a.hello();
    await b.hello();
    await a.update();
    await b.update();
    expect(s.state().viewers).toBe(2);
    a.click(DEMO_APP_RECT.x + 5, DEMO_APP_RECT.y + 5);
    expect((await a.update(true)).rect).toEqual({ x: DEMO_APP_RECT.x, y: DEMO_APP_RECT.y, width: 120, height: 120 });
    expect((await b.update(true)).rect).toEqual({ x: DEMO_APP_RECT.x, y: DEMO_APP_RECT.y, width: 120, height: 120 });
  });

  test('a message it does not know ends that viewer, not the screen', async () => {
    const s = screen();
    const bad = await Viewer.open(s.socket);
    await bad.hello();
    bad.send([99, 0, 0, 0]);
    const v = await Viewer.open(s.socket);
    expect((await v.hello()).width).toBe(DEMO_SCREEN.width);
  });
});

describe("the account's side", () => {
  const SEEDS: DemoActivitySeed[] = [
    { conversation: 'c1', app: 'checkers', name: 'Checkers Club', people: ['lev'] },
    { conversation: 'voice1', app: 'sketch', name: 'Sketch Along', people: ['lev'], voice: true },
  ];
  function surface(over: { confirm?: string; seeds?: DemoActivitySeed[] } = {}) {
    const events: P.AdapterEvent[] = [];
    const timers: (() => void)[] = [];
    const s = new DemoSurface({
      dir: tmp(),
      label: 'Demo one',
      self: 'me',
      emit: (ev) => events.push(ev),
      later: (_ms, fn) => timers.push(fn),
      title: (c) => (['c1', 'c2', 'voice1'].includes(c) ? `title of ${c}` : null),
      seeds: SEEDS,
      ...over,
    });
    expect(s.start()).toEqual({ vncSocket: s.screen.socket, ...DEMO_SCREEN });
    stops.push(() => s.stop());
    const take = () => events.splice(0);
    return { s, take, run: () => timers.splice(0).forEach((fn) => fn()) };
  }
  const cmd = (c: Record<string, unknown>) => ({ id: 'r1', ...c }) as P.AdapterCommand;

  test('says every app as all there are, and that its client is in none', () => {
    const { s, take } = surface();
    s.sayAll();
    expect(take()).toEqual([
      {
        t: 'activities',
        whole: true,
        channels: [
          { conversation: 'c1', activities: [{ app: 'checkers', name: 'Checkers Club', participants: ['lev'] }] },
          { conversation: 'voice1', activities: [{ app: 'sketch', name: 'Sketch Along', participants: ['lev'] }] },
        ],
      },
      { t: 'activitySurface', surface: null },
    ]);
  });

  test('join: you are in it at once, drawn a moment later; leave takes both back', () => {
    const { s, take, run } = surface();
    expect(s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }))).toEqual({ result: {} });
    expect(take()).toEqual([
      { t: 'activities', channels: [{ conversation: 'c1', activities: [{ app: 'checkers', name: 'Checkers Club', participants: ['lev', 'me'] }] }] },
      { t: 'activitySurface', surface: { conversation: 'c1', app: 'checkers', name: 'Checkers Club' } },
    ]);
    expect(s.screen.state().app).toBeNull();
    run();
    expect(take()).toEqual([{ t: 'activitySurface', surface: { conversation: 'c1', app: 'checkers', name: 'Checkers Club', rect: DEMO_APP_RECT, screen: { ...DEMO_SCREEN } } }]);
    expect(s.screen.state().app).toEqual({ conversation: 'c1', app: 'checkers', rect: DEMO_APP_RECT, marked: [] });
    expect(s.screen.state().shown).toEqual({ conversation: 'c1' });
    // Again: nothing more.
    expect(s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }))).toEqual({ result: {} });
    expect(take()).toEqual([]);

    expect(s.command(cmd({ t: 'activity', op: 'leave' }))).toEqual({ result: {} });
    expect(take()).toEqual([
      { t: 'activities', channels: [{ conversation: 'c1', activities: [{ app: 'checkers', name: 'Checkers Club', participants: ['lev'] }] }] },
      { t: 'activitySurface', surface: null },
    ]);
    expect(s.screen.state().app).toBeNull();
    expect(s.command(cmd({ t: 'activity', op: 'leave' }))).toEqual({ result: {} });
    expect(take()).toEqual([]);
  });

  test('left before it was drawn: it is not drawn afterwards', () => {
    const { s, take, run } = surface();
    s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }));
    s.command(cmd({ t: 'activity', op: 'leave' }));
    take();
    run();
    expect(take()).toEqual([]);
    expect(s.screen.state().app).toBeNull();
  });

  test('an app the client asks about first: covered until Allow, and not asked again', () => {
    const { s, take, run } = surface({ seeds: [{ ...SEEDS[0], asks: true }] });
    const drawn = { conversation: 'c1', app: 'checkers', name: 'Checkers Club', rect: DEMO_APP_RECT, screen: { ...DEMO_SCREEN } };
    s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }));
    take();
    run();
    expect(take()).toEqual([{ t: 'activitySurface', surface: { ...drawn, covered: true } }]);
    expect(s.screen.state().covered).toBe(true);
    s.screen.onAllow!();
    expect(take()).toEqual([{ t: 'activitySurface', surface: drawn }]);
    expect(s.screen.state().covered).toBe(false);
    s.command(cmd({ t: 'activity', op: 'leave' }));
    s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }));
    take();
    run();
    expect(take()).toEqual([{ t: 'activitySurface', surface: drawn }]);

    // A script can put the dialog up and take it down.
    expect(s.action('activityCover', {})).toEqual({ result: { ok: true } });
    expect(take()).toEqual([{ t: 'activitySurface', surface: { ...drawn, covered: true } }]);
    expect(s.action('activityCover', { covered: true })).toEqual({ result: { ok: true } });
    expect(take()).toEqual([]);
    expect(s.action('activityCover', { covered: false })).toEqual({ result: { ok: true } });
    expect(take()).toEqual([{ t: 'activitySurface', surface: drawn }]);
    s.command(cmd({ t: 'activity', op: 'leave' }));
    expect(s.action('activityCover', {})).toEqual({ error: 'activityCover: the client is in no app' });
  });

  test('join refused: one in a voice channel you are not in, one that is not running', () => {
    const { s, take } = surface();
    expect(s.command(cmd({ t: 'activity', op: 'join', conversation: 'voice1', app: 'sketch' }))).toEqual({ error: 'join the call there first' });
    expect(s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'sketch' }))).toEqual({ error: 'that activity is not running there any more' });
    expect(take()).toEqual([]);
  });

  test('reveal: the conversation and the message on the screen; one it does not see is refused', () => {
    const { s } = surface();
    expect(s.command(cmd({ t: 'reveal', conversation: 'c2', message: 'm9' }))).toEqual({ result: {} });
    expect(s.screen.state().shown).toEqual({ conversation: 'c2', message: 'm9' });
    expect(s.screen.state().reveals).toBe(1);
    expect(s.command(cmd({ t: 'reveal', conversation: 'elsewhere' }))).toEqual({ error: 'the client has not loaded this channel' });
    expect(s.screen.state().reveals).toBe(1);
  });

  test('reveal where showing does more: asked first, nothing shown until agreed', () => {
    const { s } = surface({ confirm: 'They will see you read it.' });
    expect(s.command(cmd({ t: 'reveal', conversation: 'c1' }))).toEqual({ result: { confirm: 'They will see you read it.' } });
    expect(s.screen.state().shown).toBeNull();
    expect(s.command(cmd({ t: 'reveal', conversation: 'c1', confirm: true }))).toEqual({ result: {} });
    expect(s.screen.state().shown).toEqual({ conversation: 'c1' });
  });

  test('other commands are not its own', () => {
    const { s } = surface();
    expect(s.command(cmd({ t: 'markRead', conversation: 'c1', upTo: 'm1' }))).toBeNull();
    expect(s.action('say', {})).toBeNull();
  });

  test('actions for scripts: the app moved, one started and ended by someone else', () => {
    const { s, take, run } = surface();
    expect(s.action('activityMove', { rect: { x: 0, y: 0, width: 100, height: 100 } })).toEqual({ error: 'activityMove: the client is in no app' });
    s.command(cmd({ t: 'activity', op: 'join', conversation: 'c1', app: 'checkers' }));
    run();
    take();
    const rect = { x: 400, y: 200, width: 800, height: 500 };
    expect(s.action('activityMove', { rect })).toEqual({ result: { ok: true } });
    expect(take()).toEqual([{ t: 'activitySurface', surface: { conversation: 'c1', app: 'checkers', name: 'Checkers Club', rect, screen: { ...DEMO_SCREEN } } }]);
    expect(s.action('activityMove', { rect: { x: 900, y: 0, width: 800, height: 500 } })).toEqual({ error: 'activityMove: { rect } inside the screen' });

    expect(s.action('activityStart', { conversation: 'c2', app: 'golf', name: 'Mini Golf' })).toEqual({ result: { ok: true } });
    expect(take()).toEqual([{ t: 'activities', channels: [{ conversation: 'c2', activities: [{ app: 'golf', name: 'Mini Golf', participants: [] }] }] }]);
    expect(s.action('activityStart', { conversation: 'elsewhere', app: 'golf' })).toEqual({ error: 'activityStart: { conversation, app, name? }' });

    // The one you are in ends: you are out of it too.
    expect(s.action('activityEnd', { conversation: 'c1', app: 'checkers' })).toEqual({ result: { ok: true } });
    const evs = take();
    expect(evs).toContainEqual({ t: 'activitySurface', surface: null });
    expect(evs.at(-1)).toEqual({ t: 'activities', channels: [{ conversation: 'c1', activities: [] }] });
    expect((s.action('surfaceLog', null) as { result: { app: unknown } }).result.app).toBeNull();
  });
});
