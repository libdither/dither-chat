/**
 * Smooth-min (smin) SDF place blobs + smooth-max (smax) non-member carving + Chaikin quadratic Bezier contour loops.
 * Polynomial smin keeps a constant silhouette radius (zero metaball bloat in large servers) while forming organic
 * liquid fillets between nearby members and curving smoothly around people who do not talk in that place.
 */
import type { TNode, TPlace, TPlaceMember, TimeSettings } from './timeModel.ts';

const CS = 8;

export function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0);
  return Math.min(a, b) - (h * h) / (4 * k);
}

export function smax(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0);
  return Math.max(a, b) + (h * h) / (4 * k);
}

function sdSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

export function placeCenter(gr: TPlace) {
  if (gr.isDM) return;
  let x = 0;
  let y = 0;
  let t = 0;
  for (const m of gr.members) {
    x += m.n.x * m.w;
    y += m.n.y * m.w;
    t += m.w;
  }
  gr.cx = t ? x / t : 0;
  gr.cy = t ? y / t : 0;
}

const MS_EDGES: [number, number][][] = [
  [],
  [[3, 0]],
  [[0, 1]],
  [[3, 1]],
  [[1, 2]],
  [[3, 0], [1, 2]],
  [[0, 2]],
  [[3, 2]],
  [[2, 3]],
  [[2, 0]],
  [[0, 1], [2, 3]],
  [[2, 1]],
  [[1, 3]],
  [[1, 0]],
  [[0, 3]],
  [],
];

function traceSmoothLoops(
  F: { x0: number; y0: number; cols: number; rows: number; f: Float32Array },
  insideMembers: TPlaceMember[],
): { loops: [number, number][][]; path: Path2D | null } {
  const { x0, y0, cols, rows, f } = F;
  const nextMap = new Map<string, [number, number, number, number][]>();
  const qk = (x: number, y: number) => `${Math.round(x * 8)},${Math.round(y * 8)}`;
  const addSeg = (ax: number, ay: number, bx: number, by: number) => {
    if (Math.abs(ax - bx) < 0.05 && Math.abs(ay - by) < 0.05) return;
    const k = qk(ax, ay);
    let l = nextMap.get(k);
    if (!l) nextMap.set(k, (l = []));
    l.push([ax, ay, bx, by]);
  };
  const lerp = (a: number, b: number) => {
    const d = b - a;
    return Math.abs(d) < 1e-6 ? 0.5 : Math.max(0.02, Math.min(0.98, -a / d));
  };

  for (let j = 0; j < rows - 1; j++) {
    const y = y0 + j * CS;
    const r0 = j * cols;
    const r1 = r0 + cols;
    for (let i = 0; i < cols - 1; i++) {
      const v0 = f[r0 + i];
      const v1 = f[r0 + i + 1];
      const v2 = f[r1 + i + 1];
      const v3 = f[r1 + i];
      const mask = (v0 <= 0 ? 1 : 0) | (v1 <= 0 ? 2 : 0) | (v2 <= 0 ? 4 : 0) | (v3 <= 0 ? 8 : 0);
      if (mask === 0 || mask === 15) continue;
      const x = x0 + i * CS;
      let segs = MS_EDGES[mask];
      if (mask === 5 && (v0 + v1 + v2 + v3) * 0.25 <= 0) segs = [[3, 2], [1, 0]];
      else if (mask === 10 && (v0 + v1 + v2 + v3) * 0.25 <= 0) segs = [[0, 3], [2, 1]];
      const pt = (edge: number): [number, number] => {
        if (edge === 0) return [x + CS * lerp(v0, v1), y];
        if (edge === 1) return [x + CS, y + CS * lerp(v1, v2)];
        if (edge === 2) return [x + CS * lerp(v3, v2), y + CS];
        return [x, y + CS * lerp(v0, v3)];
      };
      for (const [a, b] of segs) {
        const p1 = pt(a);
        const p2 = pt(b);
        addSeg(p1[0], p1[1], p2[0], p2[1]);
      }
    }
  }

  const rawLoops: [number, number][][] = [];
  for (const [startKey, list] of nextMap) {
    while (list.length) {
      const first = list.pop()!;
      const pts: [number, number][] = [
        [first[0], first[1]],
        [first[2], first[3]],
      ];
      let curKey = qk(first[2], first[3]);
      let guard = 0;
      while (curKey !== startKey && guard++ < 8000) {
        const nxtList = nextMap.get(curKey);
        if (!nxtList || !nxtList.length) break;
        const seg = nxtList.pop()!;
        pts.push([seg[2], seg[3]]);
        curKey = qk(seg[2], seg[3]);
      }
      if (pts.length >= 4) {
        if (curKey === startKey) pts.pop();
        rawLoops.push(pts);
      }
    }
  }

  const hasPath2D = typeof Path2D !== 'undefined';
  const path = hasPath2D ? new Path2D() : null;
  const smoothLoops: [number, number][][] = [];

  for (let loop of rawLoops) {
    let area = 0;
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i];
      const q = loop[(i + 1) % loop.length];
      area += p[0] * q[1] - q[0] * p[1];
    }
    area *= 0.5;
    if (Math.abs(area) < 180) continue;
    if (area < 0) {
      let hasMember = false;
      for (let m = 0; m < insideMembers.length; m++) {
        const mx = insideMembers[m].n.x;
        const my = insideMembers[m].n.y;
        let inside = false;
        for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
          const xi = loop[i][0];
          const yi = loop[i][1];
          const xj = loop[j][0];
          const yj = loop[j][1];
          if (yi > my !== yj > my && mx < ((xj - xi) * (my - yi)) / (yj - yi + 1e-9) + xi) inside = !inside;
        }
        if (inside) {
          hasMember = true;
          break;
        }
      }
      if (!hasMember) continue;
    }
    // Two passes of Chaikin corner-cutting for liquid vector smoothness.
    for (let pass = 0; pass < 2; pass++) {
      const sm: [number, number][] = [];
      const L = loop.length;
      for (let i = 0; i < L; i++) {
        const p = loop[i];
        const q = loop[(i + 1) % L];
        sm.push([p[0] * 0.75 + q[0] * 0.25, p[1] * 0.75 + q[1] * 0.25]);
        sm.push([p[0] * 0.25 + q[0] * 0.75, p[1] * 0.25 + q[1] * 0.75]);
      }
      loop = sm;
    }
    smoothLoops.push(loop);
    if (path) {
      const L = loop.length;
      const m0x = (loop[L - 1][0] + loop[0][0]) * 0.5;
      const m0y = (loop[L - 1][1] + loop[0][1]) * 0.5;
      path.moveTo(m0x, m0y);
      for (let i = 0; i < L; i++) {
        const p = loop[i];
        const q = loop[(i + 1) % L];
        path.quadraticCurveTo(p[0], p[1], (p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5);
      }
      path.closePath();
    }
  }
  return { loops: smoothLoops, path };
}

export function buildPlaceBlob(gr: TPlace, nodes: TNode[], tw: Pick<TimeSettings, 'sminK' | 'carve'>, stamp: number): TPlace {
  if (gr.isDM) {
    gr.solid = false;
    gr.inside = [];
    gr.strays = [];
    return gr;
  }
  if (gr.stamp === stamp) return gr;
  gr.stamp = stamp;
  const K = tw.sminK;
  const padR = (m: TPlaceMember) => m.n.r + 11 + 6 * m.w;
  const far = (a: TPlaceMember, b: TPlaceMember) => Math.hypot(a.n.x - b.n.x, a.n.y - b.n.y);
  const mem = gr.members;
  gr.solid = false;
  gr.inside = [];
  gr.strays = mem;
  gr.path = null;
  gr.loops = [];
  gr.field = null;
  gr.lx = gr.cx;
  gr.ly = gr.cy;
  if (mem.length < 3) return gr;

  const up = new Map<TPlaceMember, TPlaceMember>(mem.map((m) => [m, m]));
  const root = (m: TPlaceMember) => {
    while (up.get(m) !== m) m = up.get(m)!;
    return m;
  };
  for (let i = 0; i < mem.length; i++) {
    for (let j = i + 1; j < mem.length; j++) {
      if (far(mem[i], mem[j]) < padR(mem[i]) + padR(mem[j]) + K * 0.72) up.set(root(mem[i]), root(mem[j]));
    }
  }
  const pieces = new Map<TPlaceMember, TPlaceMember[]>();
  for (const m of mem) {
    const r = root(m);
    let l = pieces.get(r);
    if (!l) pieces.set(r, (l = []));
    l.push(m);
  }
  const list = [...pieces.values()].sort((a, b) => b.length - a.length);
  const main = list[0];
  const keep = new Set<TPlaceMember>();
  const bridges: { a: TNode; b: TNode; d: number }[] = [];
  for (const ms of list) {
    if (ms === main || ms.length >= Math.max(4, main.length * 0.16)) {
      ms.forEach((m) => keep.add(m));
      continue;
    }
    let best: { a: TNode; b: TNode; d: number } | null = null;
    for (const a of ms) {
      for (const b of main) {
        const d = far(a, b);
        if (!best || d < best.d) best = { a: a.n, b: b.n, d };
      }
    }
    if (main.length >= 3 && best && best.d < 96) {
      ms.forEach((m) => keep.add(m));
      bridges.push(best);
    }
  }
  const inside = mem.filter((m) => keep.has(m));
  gr.inside = inside;
  gr.strays = mem.filter((m) => !keep.has(m));
  gr.solid = inside.length >= 3;
  if (!gr.solid) return gr;

  gr.lx = main.reduce((t, m) => t + m.n.x, 0) / main.length;
  gr.ly = main.reduce((t, m) => t + m.n.y, 0) / main.length;
  const span = Math.max(...main.map((m) => Math.abs(m.n.x - gr.lx))) * 0.45 + 30;
  const mid = main.filter((m) => Math.abs(m.n.x - gr.lx) < span);
  gr.top = Math.min(...mid.map((m) => m.n.y - padR(m)));
  gr.bot = Math.max(...mid.map((m) => m.n.y + padR(m)));
  gr.mainRad = Math.max(30, ...main.map((m) => Math.hypot(m.n.x - gr.lx, m.n.y - gr.ly) + padR(m)));

  let x0 = 1e9;
  let x1 = -1e9;
  let y0 = 1e9;
  let y1 = -1e9;
  for (const m of inside) {
    const r = padR(m) + K * 0.9 + CS * 2;
    x0 = Math.min(x0, m.n.x - r);
    x1 = Math.max(x1, m.n.x + r);
    y0 = Math.min(y0, m.n.y - r);
    y1 = Math.max(y1, m.n.y + r);
  }
  for (const { a, b } of bridges) {
    const r = K * 0.9 + CS * 2;
    x0 = Math.min(x0, a.x - r, b.x - r);
    x1 = Math.max(x1, a.x + r, b.x + r);
    y0 = Math.min(y0, a.y - r, b.y - r);
    y1 = Math.max(y1, a.y + r, b.y + r);
  }
  x0 -= CS * 2;
  y0 -= CS * 2;
  const cols = Math.ceil((x1 - x0) / CS) + 4;
  const rows = Math.ceil((y1 - y0) / CS) + 4;
  const f = new Float32Array(cols * rows);
  f.fill(1e4);
  const span2 = (bx0: number, bx1: number, by0: number, by1: number): [number, number, number, number] => [
    Math.max(0, Math.floor((bx0 - x0) / CS)),
    Math.min(cols - 1, Math.ceil((bx1 - x0) / CS)),
    Math.max(0, Math.floor((by0 - y0) / CS)),
    Math.min(rows - 1, Math.ceil((by1 - y0) / CS)),
  ];

  const reach = K + CS * 2;
  for (const m of inside) {
    const cx = m.n.x;
    const cy = m.n.y;
    const rad = padR(m);
    const Rmax = rad + reach;
    const [i0, i1, j0, j1] = span2(cx - Rmax, cx + Rmax, cy - Rmax, cy + Rmax);
    for (let j = j0; j <= j1; j++) {
      const dy = y0 + j * CS - cy;
      const rowOff = j * cols;
      for (let i = i0; i <= i1; i++) {
        const idx = rowOff + i;
        const d = Math.hypot(x0 + i * CS - cx, dy) - rad;
        if (d < f[idx] + K) f[idx] = smin(f[idx], d, K);
      }
    }
  }

  for (const { a, b } of bridges) {
    const rad = 6.5;
    const Rmax = rad + reach;
    const [i0, i1, j0, j1] = span2(Math.min(a.x, b.x) - Rmax, Math.max(a.x, b.x) + Rmax, Math.min(a.y, b.y) - Rmax, Math.max(a.y, b.y) + Rmax);
    for (let j = j0; j <= j1; j++) {
      const py = y0 + j * CS;
      const rowOff = j * cols;
      for (let i = i0; i <= i1; i++) {
        const idx = rowOff + i;
        const d = sdSeg(x0 + i * CS, py, a.x, a.y, b.x, b.y) - rad;
        if (d < f[idx] + K) f[idx] = smin(f[idx], d, K);
      }
    }
  }

  gr.wrapped = 0;
  if (tw.carve) {
    const kCut = 12;
    for (const n of nodes) {
      if (gr.allSet.has(n) || (n.isFocal && gr.focalAct > 0) || n.x < x0 || n.x > x1 + CS || n.y < y0 || n.y > y1 + CS) continue;
      const gi = Math.round((n.x - x0) / CS);
      const gj = Math.round((n.y - y0) / CS);
      if (gi >= 0 && gi < cols && gj >= 0 && gj < rows && f[gj * cols + gi] <= 0) gr.wrapped++;
      const rCut = Math.max(n.r, 5) + 7;
      const Rmax = rCut + kCut + CS;
      const [i0, i1, j0, j1] = span2(n.x - Rmax, n.x + Rmax, n.y - Rmax, n.y + Rmax);
      for (let j = j0; j <= j1; j++) {
        const dy = y0 + j * CS - n.y;
        const rowOff = j * cols;
        for (let i = i0; i <= i1; i++) {
          const idx = rowOff + i;
          if (f[idx] > kCut) continue;
          const dCut = -(Math.hypot(x0 + i * CS - n.x, dy) - rCut);
          if (dCut > f[idx] - kCut) f[idx] = smax(f[idx], dCut, kCut);
        }
      }
    }
  }

  for (let i = 0; i < cols; i++) {
    f[i] = Math.max(f[i], 1);
    f[(rows - 1) * cols + i] = Math.max(f[(rows - 1) * cols + i], 1);
  }
  for (let j = 0; j < rows; j++) {
    f[j * cols] = Math.max(f[j * cols], 1);
    f[j * cols + cols - 1] = Math.max(f[j * cols + cols - 1], 1);
  }

  gr.field = { x0, y0, x1: x0 + cols * CS, y1: y0 + rows * CS, cols, rows, f };
  const built = traceSmoothLoops(gr.field, inside);
  gr.loops = built.loops;
  gr.path = built.path;
  return gr;
}

export function inPlaceBlob(gr: TPlace, x: number, y: number): boolean {
  const F = gr.field;
  if (!F || x < F.x0 || y < F.y0 || x >= F.x1 || y >= F.y1) return false;
  const gi = Math.round((x - F.x0) / CS);
  const gj = Math.round((y - F.y0) / CS);
  if (gi < 0 || gi >= F.cols || gj < 0 || gj >= F.rows) return false;
  return F.f[gj * F.cols + gi] <= 0;
}
