/**
 * The demo world's stand-in for an account's own client (docs/surfaces.md "The demo"). A real account's client runs in
 * a sandbox and its screen is the account's live view; a demo hub has none, so each demo account that plays one gets a
 * screen of its own here: a small VNC server on a Unix socket in the account's folder, drawing what a client would
 * show (the conversation it was told to show, the message picked out in it, the app it has open as a board you can
 * click). It keeps what was shown and every click and key it was sent, so a script can check that the page's crop of
 * the screen sends a click where it was made (action 'surfaceLog').
 *
 * Only on demo hubs. Nothing here speaks to a network.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket, UnixSocketListener } from 'bun';
import type * as P from '@dither-chat/protocol';

type Emit = (ev: P.AdapterEvent) => void;

export const DEMO_SCREEN = { width: 1280, height: 800 } as const;
/** Where the demo client draws an app: beside its lists and under its bar, as a real client's panel is. */
export const DEMO_APP_RECT: P.ScreenRect = { x: 312, y: 135, width: 960, height: 600 };
/** The board: squares a click turns over. */
const COLS = 8;
const ROWS = 5;
/**
 * The client's own dialog over an app it has not opened before ("let this app see your account?"), as a real client
 * draws it: in the middle of its window, not of the app. Its Allow button closes it.
 */
export const DEMO_DIALOG: P.ScreenRect = { x: 400, y: 120, width: 480, height: 600 };
export const DEMO_ALLOW: P.ScreenRect = { x: 660, y: 640, width: 200, height: 56 };

// ---------------------------------------------------------------- drawing

type Rgb = readonly [number, number, number];
const C = {
  rail: [24, 25, 32],
  list: [36, 38, 48],
  main: [48, 50, 62],
  bar: [40, 42, 52],
  line: [70, 73, 90],
  text: [222, 224, 232],
  dim: [130, 134, 150],
  mark: [250, 190, 60],
  light: [226, 214, 190],
  dark: [118, 86, 62],
  piece: [200, 60, 60],
  click: [80, 220, 140],
} satisfies Record<string, Rgb>;

/** A 5 by 7 face, a row a number, its high bit the left dot: enough to name what is shown. */
const FONT: Record<string, number[]> = {
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
  ':': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ',': [0x00, 0x00, 0x00, 0x00, 0x0c, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '?': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
};

/** What the demo client was told to show, and what it was sent. */
export interface DemoSurfaceLog {
  /** The conversation open in the client (native id), and the message picked out in it. */
  shown: { conversation: string; message?: string } | null;
  /** How many times it was told to show something. */
  reveals: number;
  /** The app it is in, with the squares turned over, as "column,row". */
  app: { conversation: string; app: string; rect: P.ScreenRect; marked: string[] } | null;
  /** The client's own dialog is over the app, and takes every press. */
  covered: boolean;
  /** Every press of a pointer button, in the screen's own pixels; `cell` when it landed on the app's board. */
  presses: { x: number; y: number; cell?: string }[];
  /** Every key pressed, as its X keysym. */
  keys: number[];
  /** Viewers connected now. */
  viewers: number;
}

interface Viewer {
  sock: Socket<undefined>;
  stage: 'version' | 'security' | 'init' | 'run';
  buf: Uint8Array;
  /** The pixel format it asked for: 32 bits a pixel, the three shifts, and which end first. */
  fmt: { big: boolean; r: number; g: number; b: number };
  /** It asked for an update and has had none since. */
  wants: boolean;
  /** What changed since its last update (null: nothing). */
  dirty: P.ScreenRect | null;
  buttons: number;
  /** Bytes the socket has not taken yet: a whole screen is more than it takes at once. */
  out: Uint8Array[];
}

const union = (a: P.ScreenRect | null, b: P.ScreenRect): P.ScreenRect => {
  if (!a) return b;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};
const WHOLE: P.ScreenRect = { x: 0, y: 0, ...DEMO_SCREEN };

/** One demo account's screen: a framebuffer, and a VNC (RFB 3.8, no password, raw pixels) server on a Unix socket for it. */
export class DemoScreen {
  readonly socket: string;
  private server: UnixSocketListener<undefined> | null = null;
  private viewers = new Map<Socket<undefined>, Viewer>();
  /** Red, green, blue, nothing: four bytes a pixel, rows from the top. Made when the first viewer comes: most demo hubs have none. */
  private px: Uint8Array | null = null;
  private log: DemoSurfaceLog = { shown: null, reveals: 0, app: null, covered: false, presses: [], keys: [], viewers: 0 };
  /** The dialog's Allow was pressed. */
  onAllow: (() => void) | null = null;
  private title = '';
  private appName = '';

  constructor(
    dir: string,
    private label: string,
  ) {
    this.socket = join(dir, 'screen.sock');
  }

  start() {
    if (this.server) return;
    rmSync(this.socket, { force: true });
    const self = this;
    this.server = Bun.listen<undefined>({
      unix: this.socket,
      socket: {
        open(sock) {
          if (!self.px) {
            self.px = new Uint8Array(DEMO_SCREEN.width * DEMO_SCREEN.height * 4);
            self.draw();
          }
          self.viewers.set(sock, { sock, stage: 'version', buf: new Uint8Array(0), fmt: { big: false, r: 0, g: 8, b: 16 }, wants: false, dirty: WHOLE, buttons: 0, out: [] });
          self.write(sock, new TextEncoder().encode('RFB 003.008\n'));
        },
        data(sock, data) {
          const v = self.viewers.get(sock);
          if (!v) return;
          const joined = new Uint8Array(v.buf.length + data.length);
          joined.set(v.buf);
          joined.set(data, v.buf.length);
          v.buf = joined;
          try {
            self.read(v);
          } catch {
            sock.end();
          }
        },
        drain(sock) {
          self.write(sock);
        },
        close(sock) {
          self.viewers.delete(sock);
        },
        error(sock) {
          self.viewers.delete(sock);
        },
      },
    });
  }

  stop() {
    for (const v of this.viewers.values()) v.sock.end();
    this.viewers.clear();
    this.server?.stop(true);
    this.server = null;
    rmSync(this.socket, { force: true });
  }

  state(): DemoSurfaceLog {
    return { ...this.log, app: this.log.app ? { ...this.log.app, marked: [...this.log.app.marked] } : null, presses: [...this.log.presses], keys: [...this.log.keys], viewers: [...this.viewers.values()].filter((v) => v.stage === 'run').length };
  }

  /** The conversation open in the client, and the message picked out in it. */
  show(conversation: string, title: string, message?: string) {
    this.log.shown = { conversation, ...(message ? { message } : {}) };
    this.log.reveals++;
    this.title = title;
    this.changed(WHOLE);
  }

  /** The app the client is in, or none. */
  app(app: { conversation: string; app: string; name: string; rect: P.ScreenRect } | null) {
    this.log.app = app ? { conversation: app.conversation, app: app.app, rect: app.rect, marked: this.log.app?.app === app.app ? this.log.app.marked : [] } : null;
    this.appName = app?.name ?? '';
    if (!app) this.log.covered = false;
    this.changed(WHOLE);
  }

  /** The client's own dialog over the app, or gone. */
  cover(on: boolean) {
    if (this.log.covered === on) return;
    this.log.covered = on;
    this.changed(WHOLE);
  }

  // -------------------------------------------------------------- the picture

  private fill(r: P.ScreenRect, [red, green, blue]: Rgb) {
    const px = this.px;
    if (!px) return;
    const x0 = Math.max(0, r.x);
    const y0 = Math.max(0, r.y);
    const x1 = Math.min(DEMO_SCREEN.width, r.x + r.width);
    const y1 = Math.min(DEMO_SCREEN.height, r.y + r.height);
    for (let y = y0; y < y1; y++) {
      let o = (y * DEMO_SCREEN.width + x0) * 4;
      for (let x = x0; x < x1; x++, o += 4) {
        px[o] = red;
        px[o + 1] = green;
        px[o + 2] = blue;
      }
    }
  }

  private text(x: number, y: number, words: string, color: Rgb, size = 2) {
    let at = x;
    for (const c of words.toUpperCase()) {
      const g = FONT[c];
      if (g) for (let row = 0; row < 7; row++) for (let col = 0; col < 5; col++) if (g[row] & (0x10 >> col)) this.fill({ x: at + col * size, y: y + row * size, width: size, height: size }, color);
      at += 6 * size;
      if (at > DEMO_SCREEN.width - 6 * size) break;
    }
  }

  private cell(col: number, row: number, rect: P.ScreenRect): P.ScreenRect {
    const w = rect.width / COLS;
    const h = rect.height / ROWS;
    const x = Math.round(rect.x + col * w);
    const y = Math.round(rect.y + row * h);
    return { x, y, width: Math.round(rect.x + (col + 1) * w) - x, height: Math.round(rect.y + (row + 1) * h) - y };
  }

  private drawCell(col: number, row: number) {
    const a = this.log.app;
    if (!a) return;
    const c = this.cell(col, row, a.rect);
    this.fill(c, (col + row) % 2 ? C.dark : C.light);
    if (a.marked.includes(`${col},${row}`)) {
      const pad = Math.round(Math.min(c.width, c.height) / 4);
      this.fill({ x: c.x + pad, y: c.y + pad, width: c.width - 2 * pad, height: c.height - 2 * pad }, C.piece);
    }
  }

  private draw() {
    const { width, height } = DEMO_SCREEN;
    this.fill({ x: 0, y: 0, width: 72, height }, C.rail);
    this.fill({ x: 72, y: 0, width: 240, height }, C.list);
    this.fill({ x: 312, y: 0, width: width - 312, height }, C.main);
    this.fill({ x: 312, y: 0, width: width - 312, height: 48 }, C.bar);
    for (let i = 0; i < 8; i++) this.fill({ x: 16, y: 16 + i * 56, width: 40, height: 40 }, C.line);
    this.text(84, 18, this.label, C.dim);
    for (let i = 0; i < 9; i++) this.fill({ x: 88, y: 64 + i * 36, width: 120 + ((i * 53) % 80), height: 12 }, C.line);
    const shown = this.log.shown;
    this.text(328, 17, shown ? `# ${this.title}` : 'NOTHING OPEN', C.text);
    const a = this.log.app;
    if (a) {
      this.text(328, 78, this.appName || 'APP', C.text, 3);
      for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) this.drawCell(col, row);
      if (this.log.covered) {
        this.fill(DEMO_DIALOG, C.list);
        this.fill({ ...DEMO_DIALOG, height: 4 }, C.mark);
        this.text(DEMO_DIALOG.x + 32, DEMO_DIALOG.y + 48, this.appName || 'APP', C.text, 4);
        this.text(DEMO_DIALOG.x + 32, DEMO_DIALOG.y + 120, 'WANTS TO SEE YOUR ACCOUNT', C.dim);
        for (let i = 0; i < 4; i++) this.fill({ x: DEMO_DIALOG.x + 32, y: DEMO_DIALOG.y + 200 + i * 56, width: 300 + ((i * 61) % 100), height: 14 }, C.line);
        this.fill(DEMO_ALLOW, C.click);
        this.text(DEMO_ALLOW.x + 56, DEMO_ALLOW.y + 18, 'ALLOW', C.rail, 3);
      }
      return;
    }
    // A chat's messages as bars; the one picked out is marked and named.
    for (let i = 0; i < 9; i++) {
      const y = 96 + i * 72;
      const picked = !!shown?.message && i === 4;
      if (picked) this.fill({ x: 312, y: y - 12, width: width - 312, height: 64 }, [74, 68, 44]);
      if (picked) this.fill({ x: 312, y: y - 12, width: 4, height: 64 }, C.mark);
      this.fill({ x: 328, y, width: 40, height: 40 }, C.line);
      if (picked) this.text(384, y + 4, `MESSAGE ${shown!.message!.slice(-8)}`, C.mark, 3);
      else {
        this.fill({ x: 384, y: y + 2, width: 140, height: 10 }, C.dim);
        this.fill({ x: 384, y: y + 22, width: 260 + ((i * 97) % 420), height: 10 }, C.line);
      }
    }
  }

  private changed(r: P.ScreenRect) {
    if (r === WHOLE) this.draw();
    for (const v of this.viewers.values()) {
      v.dirty = union(v.dirty, r);
      this.send(v);
    }
  }

  // -------------------------------------------------------------- the protocol

  /** Send, in order, what the socket will take now; the rest when it drains. */
  private write(sock: Socket<undefined>, bytes?: Uint8Array) {
    const v = this.viewers.get(sock);
    if (!v) return;
    if (bytes) v.out.push(bytes);
    while (v.out.length) {
      const next = v.out[0];
      const n = sock.write(next);
      if (n < 0) return;
      if (n < next.length) {
        v.out[0] = next.subarray(n);
        return;
      }
      v.out.shift();
    }
  }

  private send(v: Viewer) {
    const px = this.px;
    if (v.stage !== 'run' || !v.wants || !v.dirty || !px) return;
    const r = v.dirty;
    v.dirty = null;
    v.wants = false;
    const out = new Uint8Array(16 + r.width * r.height * 4);
    const head = new DataView(out.buffer);
    head.setUint16(2, 1); // one rectangle
    head.setUint16(4, r.x);
    head.setUint16(6, r.y);
    head.setUint16(8, r.width);
    head.setUint16(10, r.height);
    head.setInt32(12, 0); // raw
    const [rs, gs, bs] = [v.fmt.r, v.fmt.g, v.fmt.b].map((shift) => (v.fmt.big ? 3 - shift / 8 : shift / 8));
    let o = 16;
    for (let y = r.y; y < r.y + r.height; y++) {
      let i = (y * DEMO_SCREEN.width + r.x) * 4;
      for (let x = 0; x < r.width; x++, i += 4, o += 4) {
        out[o + rs] = px[i];
        out[o + gs] = px[i + 1];
        out[o + bs] = px[i + 2];
      }
    }
    this.write(v.sock, out);
  }

  private press(x: number, y: number) {
    const a = this.log.app;
    const within = (r: P.ScreenRect) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
    const inside = a && within(a.rect);
    if (this.log.covered) {
      // The dialog takes every press; only its button does anything.
      this.log.presses.push({ x, y });
      if (within(DEMO_ALLOW)) this.onAllow?.();
    } else if (!a || !inside) {
      this.log.presses.push({ x, y });
    } else {
      const col = Math.min(COLS - 1, Math.floor(((x - a.rect.x) / a.rect.width) * COLS));
      const row = Math.min(ROWS - 1, Math.floor(((y - a.rect.y) / a.rect.height) * ROWS));
      const cell = `${col},${row}`;
      this.log.presses.push({ x, y, cell });
      a.marked = a.marked.includes(cell) ? a.marked.filter((c) => c !== cell) : [...a.marked, cell];
      this.drawCell(col, row);
      this.changed(this.cell(col, row, a.rect));
    }
    if (this.log.presses.length > 500) this.log.presses.shift();
  }

  /** Everything whole in the viewer's buffer, taken off it. */
  private read(v: Viewer) {
    for (;;) {
      const b = v.buf;
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let used = 0;
      if (v.stage === 'version') {
        if (b.length < 12) return;
        used = 12;
        this.write(v.sock, new Uint8Array([1, 1])); // one way in: none
        v.stage = 'security';
      } else if (v.stage === 'security') {
        if (b.length < 1) return;
        used = 1;
        if (b[0] !== 1) throw new Error('not a security type offered');
        this.write(v.sock, new Uint8Array(4)); // ok
        v.stage = 'init';
      } else if (v.stage === 'init') {
        if (b.length < 1) return;
        used = 1;
        const name = new TextEncoder().encode(`demo: ${this.label}`);
        const init = new Uint8Array(24 + name.length);
        const d = new DataView(init.buffer);
        d.setUint16(0, DEMO_SCREEN.width);
        d.setUint16(2, DEMO_SCREEN.height);
        init.set([32, 24, 0, 1], 4); // 32 bits a pixel, 24 of them colour, little end first, true colour
        d.setUint16(8, 255);
        d.setUint16(10, 255);
        d.setUint16(12, 255);
        init.set([0, 8, 16], 14); // red, green, blue shifts
        d.setUint32(20, name.length);
        init.set(name, 24);
        this.write(v.sock, init);
        v.stage = 'run';
      } else {
        if (b.length < 1) return;
        const t = b[0];
        if (t === 0) {
          // SetPixelFormat
          if (b.length < 20) return;
          used = 20;
          if (b[4] !== 32 || !b[7] || [b[14], b[15], b[16]].some((s) => s % 8 || s > 24)) throw new Error('only 32 bit true colour');
          v.fmt = { big: !!b[6], r: b[14], g: b[15], b: b[16] };
          v.dirty = WHOLE;
        } else if (t === 2) {
          // SetEncodings: raw is all there is
          if (b.length < 4) return;
          used = 4 + view.getUint16(2) * 4;
          if (b.length < used) return;
        } else if (t === 3) {
          // FramebufferUpdateRequest
          if (b.length < 10) return;
          used = 10;
          if (!b[1]) v.dirty = WHOLE;
          v.wants = true;
          this.send(v);
        } else if (t === 4) {
          // KeyEvent
          if (b.length < 8) return;
          used = 8;
          if (b[1]) {
            this.log.keys.push(view.getUint32(4));
            if (this.log.keys.length > 500) this.log.keys.shift();
          }
        } else if (t === 5) {
          // PointerEvent
          if (b.length < 6) return;
          used = 6;
          const left = b[1] & 1;
          if (left && !(v.buttons & 1)) this.press(view.getUint16(2), view.getUint16(4));
          v.buttons = b[1];
        } else if (t === 6) {
          // ClientCutText
          if (b.length < 8) return;
          used = 8 + view.getUint32(4);
          if (b.length < used) return;
        } else throw new Error(`unknown message ${t}`);
      }
      v.buf = b.subarray(used);
    }
  }
}

// ---------------------------------------------------------------- the account's side

export const DEMO_SURFACE_CAPS: P.Capability[] = ['reveal', 'activities', 'liveView'];
/** A demo account whose client only shows things. */
export const DEMO_REVEAL_CAPS: P.Capability[] = ['reveal', 'liveView'];

/** An app the demo world runs in a channel. */
export interface DemoActivitySeed {
  conversation: string;
  app: string;
  name: string;
  /** The client asks before it opens this app the first time: its own dialog, over the app, until Allow is pressed. */
  asks?: boolean;
  /** Who is in it besides you (native ids). */
  people: string[];
  /** A voice channel's: the client joins it only from inside that call, and the demo account is in none. */
  voice?: boolean;
}

interface SurfaceDeps {
  dir: string;
  label: string;
  self: string;
  emit: Emit;
  later: (ms: number, fn: () => void) => void;
  /** A conversation this account sees, by native id: its title, or null when it sees none such. */
  title: (conversation: string) => string | null;
  seeds: DemoActivitySeed[];
  /** What showing a chat does besides, asked first (a network whose client marks it seen); none: shown at once. */
  confirm?: string;
}

/** A demo account's own client: the conversation it shows, the apps running in its channels, the one it is in. */
export class DemoSurface {
  readonly screen: DemoScreen;
  private running: DemoActivitySeed[];
  private mine: { conversation: string; app: string; name: string; rect: P.ScreenRect; covered: boolean } | null = null;
  /** Apps this account has allowed. */
  private allowed = new Set<string>();

  constructor(private d: SurfaceDeps) {
    this.screen = new DemoScreen(d.dir, d.label);
    this.running = d.seeds.map((s) => ({ ...s, people: [...s.people] }));
    this.screen.onAllow = () => {
      if (this.mine) this.allowed.add(this.mine.app);
      this.cover(false);
    };
  }

  private cover(on: boolean) {
    if (!this.mine || this.mine.covered === on) return;
    this.mine = { ...this.mine, covered: on };
    this.screen.cover(on);
    this.d.emit({ t: 'activitySurface', surface: this.surfaceFact() });
  }

  /** The screen is up: what the `status` event says of it. Null where it could not be (a folder too deep for a socket's path). */
  start(): { vncSocket: string; width: number; height: number } | null {
    try {
      this.screen.start();
    } catch {
      return null;
    }
    return { vncSocket: this.screen.socket, ...DEMO_SCREEN };
  }

  /** What runs where, all of it (after the account's conversations are known). */
  sayAll() {
    this.d.emit({ t: 'activities', channels: this.channels(), whole: true });
    this.d.emit({ t: 'activitySurface', surface: this.surfaceFact() });
  }

  stop() {
    this.screen.stop();
  }

  private channels(only?: string) {
    const by = new Map<string, P.ActivityFact[]>();
    for (const s of this.running) {
      const mine = this.mine?.conversation === s.conversation && this.mine.app === s.app;
      by.set(s.conversation, [...(by.get(s.conversation) ?? []), { app: s.app, name: s.name, participants: [...s.people, ...(mine ? [this.d.self] : [])] }]);
    }
    if (only !== undefined) return [{ conversation: only, activities: by.get(only) ?? [] }];
    return [...by].map(([conversation, activities]) => ({ conversation, activities }));
  }

  private surfaceFact(rect = true): P.ActivitySurface | null {
    const m = this.mine;
    return m ? { conversation: m.conversation, app: m.app, name: m.name, ...(rect ? { rect: m.rect, screen: { ...DEMO_SCREEN } } : {}), ...(rect && m.covered ? { covered: true as const } : {}) } : null;
  }

  private leave() {
    const was = this.mine;
    if (!was) return false;
    this.mine = null;
    this.screen.app(null);
    this.d.emit({ t: 'activities', channels: this.channels(was.conversation) });
    this.d.emit({ t: 'activitySurface', surface: null });
    return true;
  }

  /** The `reveal` and `activity` commands: what to reply, or why not. Null when the command is not one of them. */
  command(cmd: P.AdapterCommand): { result: unknown } | { error: string } | null {
    if (cmd.t === 'reveal') {
      const title = this.d.title(cmd.conversation);
      if (title === null) return { error: 'the client has not loaded this channel' };
      if (this.d.confirm && cmd.confirm !== true) return { result: { confirm: this.d.confirm } satisfies P.RevealResult };
      this.screen.show(cmd.conversation, title, cmd.message);
      return { result: {} satisfies P.RevealResult };
    }
    if (cmd.t !== 'activity') return null;
    if (cmd.op === 'leave') {
      this.leave();
      return { result: {} };
    }
    const seed = this.running.find((s) => s.conversation === cmd.conversation && s.app === cmd.app);
    if (!seed) return { error: 'that activity is not running there any more' };
    if (seed.voice) return { error: 'join the call there first' };
    if (this.mine?.conversation === seed.conversation && this.mine.app === seed.app) return { result: {} };
    if (this.mine) this.leave();
    this.mine = { conversation: seed.conversation, app: seed.app, name: seed.name, rect: { ...DEMO_APP_RECT }, covered: !!seed.asks && !this.allowed.has(seed.app) };
    this.screen.show(seed.conversation, this.d.title(seed.conversation) ?? '', undefined);
    this.d.emit({ t: 'activities', channels: this.channels(seed.conversation) });
    // As a real client: in the app at once, drawn a moment later.
    this.d.emit({ t: 'activitySurface', surface: this.surfaceFact(false) });
    const opened = this.mine;
    this.d.later(150, () => {
      if (this.mine !== opened) return;
      this.screen.app(opened);
      this.screen.cover(opened.covered);
      this.d.emit({ t: 'activitySurface', surface: this.surfaceFact() });
    });
    return { result: {} };
  }

  /**
   * Actions for scripts: `surfaceLog` (what the screen shows and was sent), `activityMove { rect }` (the client drew
   * the app elsewhere), `activityCover { covered }` (the client's own dialog over the app, or gone), `activityStart { conversation, app, name }` and `activityEnd { conversation, app }` (someone
   * else started or ended one). Null when the action is not one of them.
   */
  action(action: string, args: unknown): { result: unknown } | { error: string } | null {
    const a = (args ?? {}) as { rect?: P.ScreenRect; conversation?: string; app?: string; name?: string; voice?: boolean; covered?: boolean };
    if (action === 'surfaceLog') return { result: this.screen.state() };
    if (action === 'activityCover') {
      if (!this.mine) return { error: 'activityCover: the client is in no app' };
      this.cover(a.covered !== false);
      return { result: { ok: true } };
    }
    if (action === 'activityMove') {
      const r = a.rect;
      if (!this.mine) return { error: 'activityMove: the client is in no app' };
      if (!r || [r.x, r.y, r.width, r.height].some((n) => !Number.isInteger(n) || n < 0) || r.width < 16 || r.height < 16 || r.x + r.width > DEMO_SCREEN.width || r.y + r.height > DEMO_SCREEN.height) return { error: 'activityMove: { rect } inside the screen' };
      this.mine = { ...this.mine, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
      this.screen.app(this.mine);
      this.d.emit({ t: 'activitySurface', surface: this.surfaceFact() });
      return { result: { ok: true } };
    }
    if (action === 'activityStart') {
      if (typeof a.conversation !== 'string' || typeof a.app !== 'string' || this.d.title(a.conversation) === null) return { error: 'activityStart: { conversation, app, name? }' };
      if (!this.running.some((s) => s.conversation === a.conversation && s.app === a.app)) this.running.push({ conversation: a.conversation, app: a.app, name: a.name ?? a.app, people: [], ...(a.voice ? { voice: true } : {}) });
      this.d.emit({ t: 'activities', channels: this.channels(a.conversation) });
      return { result: { ok: true } };
    }
    if (action === 'activityEnd') {
      if (typeof a.conversation !== 'string' || typeof a.app !== 'string') return { error: 'activityEnd: { conversation, app }' };
      if (this.mine?.conversation === a.conversation && this.mine.app === a.app) this.leave();
      this.running = this.running.filter((s) => !(s.conversation === a.conversation && s.app === a.app));
      this.d.emit({ t: 'activities', channels: this.channels(a.conversation) });
      return { result: { ok: true } };
    }
    return null;
  }
}
