/**
 * Zero-allocation flat typed-array spatial-hash force layout for the shared-attention-time people graph.
 * Pulls each person radially toward their closeness rank from the active perspective center(s), pulls strongly
 * tied peers together via scale-free time-share springs, keeps primary place crowds cohesive, and resolves overlaps.
 */
import type { TNode, TimeGraphState, TimeSettings } from './timeModel.ts';

const TAU = Math.PI * 2;
const R0 = 84;
const HASH = 4096;
const MASK = HASH - 1;
const hashCell = (gx: number, gy: number) => (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) & MASK;

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class ForceEngine {
  alpha = 0;
  ay = 1;
  private settlePhase: 0 | 1 | 2 = 0;
  private settleDecay1 = 0.978;
  private settleDecay2 = 0.972;
  private rng = mulberry32(11);
  private cHead = new Int32Array(HASH);
  private cNext: Int32Array;
  private cGx: Int32Array;
  private cGy: Int32Array;
  private hX = new Float32Array(HASH);
  private hY = new Float32Array(HASH);
  private hM = new Float32Array(HASH);
  private hN = new Int32Array(HASH);
  private hKeyX = new Int32Array(HASH);
  private hKeyY = new Int32Array(HASH);

  constructor(private state: TimeGraphState) {
    const N = Math.max(1, state.nodes.length);
    this.cNext = new Int32Array(N);
    this.cGx = new Int32Array(N);
    this.cGy = new Int32Array(N);
  }

  private want(n: TNode, hops: number): number {
    if (n.isFocal) return this.state.povNodes.length > 1 ? 58 : 0;
    if (n.rank >= 0) return R0 + (this.state.RIN - R0) * Math.pow((n.rank + 0.5) / this.state.nFocal, 0.56);
    if (n.indirectRank >= 0 && hops > 0) {
      return this.state.RIN * (1.05 + 0.28 * Math.sqrt((n.indirectRank + 0.5) / Math.max(1, this.state.indirectRanked.length)));
    }
    return this.state.RIN * 1.42;
  }

  private focalPos(idx: number): [number, number] {
    const count = this.state.povNodes.length;
    if (count <= 1) return [0, 0];
    const ang = (idx / count) * TAU - Math.PI / 2;
    return [Math.cos(ang) * 58, Math.sin(ang) * 58 * this.ay];
  }

  seed(hops: number, preserveAngles = false) {
    const { nodes, places, byMass, povNodes } = this.state;
    const R = this.rng;
    byMass.forEach((pl, k) => (pl.ang = k * 2.39996));
    const multi = povNodes.length > 1;
    const ox = povNodes.reduce((t, n) => t + n.x, 0) / Math.max(1, povNodes.length);
    const oy = povNodes.reduce((t, n) => t + n.y, 0) / Math.max(1, povNodes.length);
    povNodes.forEach((n, idx) => {
      const [fx, fy] = this.focalPos(idx);
      n.x = fx;
      n.y = fy;
      n.vx = n.vy = 0;
    });
    for (const n of nodes) {
      if (n.isFocal) continue;
      n.vx = n.vy = 0;
      const d = this.want(n, hops) * (0.9 + R() * 0.2);
      let a: number;
      if (preserveAngles && Math.hypot(n.x - ox, n.y - oy) > 2) {
        a = Math.atan2((n.y - oy) / this.ay, n.x - ox);
      } else if (multi && n.rank >= 0) {
        let vx = 0;
        let vy = 0;
        let sw = 0;
        povNodes.forEach((fn, idx) => {
          const e = fn.adj.find((x) => x.n === n);
          if (e) {
            const [fx, fy] = this.focalPos(idx);
            vx += fx * e.w;
            vy += fy * e.w;
            sw += e.w;
          }
        });
        a = sw > 0 && Math.hypot(vx, vy) > 1 ? Math.atan2(vy, vx) + (R() - 0.5) * 0.7 : R() * TAU;
      } else {
        const pl = n.mem.length ? places[n.mem[0].q] : null;
        a = pl ? pl.ang + (R() - 0.5) * 0.45 : R() * TAU;
      }
      n.x = Math.cos(a) * d;
      n.y = Math.sin(a) * d * this.ay;
    }
  }

  heat(v: number) {
    this.alpha = Math.max(this.alpha, v);
  }

  tick(tw: Pick<TimeSettings, 'pull' | 'you' | 'hops'>) {
    const { nodes, pairs, places, byMass, povNodes, nFocal } = this.state;
    const N = nodes.length;
    if (N <= 1) return;
    if (this.cNext.length < N) {
      this.cNext = new Int32Array(N);
      this.cGx = new Int32Array(N);
      this.cGy = new Int32Array(N);
    }
    const a = this.alpha;
    const hard = Math.max(0.04, Math.min(1, (0.8 - a) / 0.5));

    // 1. Peer-to-peer springs
    for (let i = 0; i < pairs.length; i++) {
      const e = pairs[i];
      if (!e.lay) continue;
      const A = e.a;
      const B = e.b;
      const dx = B.x - A.x;
      const dy = B.y - A.y;
      const d = Math.hypot(dx, dy) || 1;
      const L = A.r + B.r + 13 + 42 * (1 - e.k);
      if (d <= L) continue;
      const f = ((d - L) / d) * a * tw.pull * 0.055;
      const fa = (f * (0.06 + e.ka)) / Math.max(1, A.deg / 8);
      const fb = (f * (0.06 + e.kb)) / Math.max(1, B.deg / 8);
      A.vx += dx * fa;
      A.vy += dy * fa;
      B.vx -= dx * fb;
      B.vy -= dy * fb;
    }

    // 2. Gentle home-place cohesion
    for (let i = 0; i < byMass.length; i++) {
      const pl = byMass[i];
      if (pl.members.length < 3 || pl.members.length > 90) continue;
      let cx = 0;
      let cy = 0;
      let twt = 0;
      for (let j = 0; j < pl.members.length; j++) {
        const m = pl.members[j];
        cx += m.n.x * m.w;
        cy += m.n.y * m.w;
        twt += m.w;
      }
      if (!(twt > 0)) continue;
      cx /= twt;
      cy /= twt;
      const k = a * 0.009;
      for (let j = 0; j < pl.members.length; j++) {
        const n = pl.members[j].n;
        if (n.isFocal || n.held || (n.mem.length ? places[n.mem[0].q] : null) !== pl) continue;
        n.vx += (cx - n.x) * k;
        n.vy += (cy - n.y) * k;
      }
    }

    // 3. Spatial-hash repulsion (near cells + 256px coarse cells)
    const { cHead, cNext, cGx, cGy, hX, hY, hM, hN, hKeyX, hKeyY } = this;
    cHead.fill(-1);
    hN.fill(0);
    for (let i = 0; i < N; i++) {
      const n = nodes[i];
      const gx = Math.floor(n.x / 96);
      const gy = Math.floor(n.y / 96);
      cGx[i] = gx;
      cGy[i] = gy;
      const hc = hashCell(gx, gy);
      cNext[i] = cHead[hc];
      cHead[hc] = i;
      const hx = Math.floor(n.x / 256);
      const hy = Math.floor(n.y / 256);
      const hh = hashCell(hx, hy);
      if (hN[hh] === 0) {
        hKeyX[hh] = hx;
        hKeyY[hh] = hy;
        hX[hh] = 0;
        hY[hh] = 0;
        hM[hh] = 0;
      }
      if (hKeyX[hh] === hx && hKeyY[hh] === hy) {
        hX[hh] += n.x;
        hY[hh] += n.y;
        hN[hh]++;
        hM[hh] += n.rank < 0 && !n.isFocal ? 0.35 : 1;
      }
    }
    for (let i = 0; i < N; i++) {
      const p = nodes[i];
      const hx = Math.floor(p.x / 256);
      const hy = Math.floor(p.y / 256);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          if (!ox && !oy) continue;
          const hh = hashCell(hx + ox, hy + oy);
          if (hN[hh] === 0 || hKeyX[hh] !== hx + ox || hKeyY[hh] !== hy + oy) continue;
          const inv = 1 / hN[hh];
          const dx = p.x - hX[hh] * inv;
          const dy = p.y - hY[hh] * inv;
          const f = (a * 28 * hM[hh]) / (dx * dx + dy * dy + 120);
          p.vx += dx * f;
          p.vy += dy * f;
        }
      }
    }
    for (let i = 0; i < N; i++) {
      const p = nodes[i];
      const gx = cGx[i];
      const gy = cGy[i];
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          let j = cHead[hashCell(gx + ox, gy + oy)];
          while (j !== -1) {
            if (j > i && cGx[j] === gx + ox && cGy[j] === gy + oy) {
              const q = nodes[j];
              const dx = q.x - p.x;
              const dy = q.y - p.y;
              const d2 = dx * dx + dy * dy;
              if (d2 < 9216) {
                const d = Math.sqrt(d2) || 0.01;
                const bothOut = p.rank < 0 && q.rank < 0 && !p.isFocal && !q.isFocal;
                const min = (p.r + q.r) * 1.32 + (bothOut ? 2.5 : 6.5);
                let f = (a * (bothOut ? 9 : 26)) / (d2 + 80);
                if (d < min) f += ((min - d) / d) * 0.32 * hard;
                p.vx -= dx * f;
                p.vy -= dy * f;
                q.vx += dx * f;
                q.vy += dy * f;
              }
            }
            j = cNext[j];
          }
        }
      }
    }

    // 4. Radial closeness pull toward active POV center(s)
    const multi = povNodes.length > 1;
    const smallBoost = nFocal < 140 ? 1.55 : 1;
    for (let i = 0; i < N; i++) {
      const n = nodes[i];
      if (n.isFocal || n.held) {
        n.vx = n.vy = 0;
        continue;
      }
      const d = Math.hypot(n.x, n.y / this.ay) || 1;
      const target = this.want(n, tw.hops);
      const strength =
        n.rank >= 0
          ? tw.you * smallBoost * ((nFocal < 140 ? 0.022 : 0.006) + 0.052 * n.kme) * (1 + 2.8 * Math.exp(-n.rank / 15))
          : n.indirectRank >= 0
            ? 0.015
            : 0.008;
      const f = ((target - d) / d) * a * strength;
      n.vx += n.x * f;
      n.vy += n.y * f;
      if (multi && n.rank >= 0 && n.povSharedCount === povNodes.length) {
        n.vx -= n.x * a * 0.02;
        n.vy -= n.y * a * 0.02;
      }
      n.vx *= 0.62;
      n.vy *= 0.62;
      const v = Math.hypot(n.vx, n.vy);
      if (v > 40) {
        n.vx *= 40 / v;
        n.vy *= 40 / v;
      }
      n.x += n.vx;
      n.y += n.vy;
    }
  }

  get settling(): boolean {
    return this.settlePhase !== 0;
  }

  /** Begin a two-phase settle that can be stepped incrementally across animation frames. */
  startSettle(tw: Pick<TimeSettings, 'pull' | 'you' | 'hops'>, fast = false) {
    this.seed(tw.hops, fast);
    this.alpha = fast ? 0.8 : 1;
    this.settleDecay1 = fast ? 0.968 : 0.978;
    this.settleDecay2 = fast ? 0.96 : 0.972;
    this.settlePhase = 1;
  }

  /** Advance an active settle up to a wall-clock and tick budget; returns true once settled. */
  stepSettle(tw: Pick<TimeSettings, 'pull' | 'you' | 'hops'>, budgetMs = 8, maxTicks = 40): boolean {
    if (this.settlePhase === 0) return true;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    let ticks = 0;
    while (this.settlePhase !== 0 && ticks < maxTicks) {
      if (ticks > 0 && budgetMs > 0 && typeof performance !== 'undefined' && performance.now() - t0 >= budgetMs) break;
      this.tick(tw);
      ticks++;
      if (this.settlePhase === 1) {
        this.alpha *= this.settleDecay1;
        if (this.alpha <= 0.008) {
          this.alpha = 0.32;
          this.settlePhase = 2;
        }
      } else {
        this.alpha *= this.settleDecay2;
        if (this.alpha <= 0.006) {
          this.alpha = 0;
          this.settlePhase = 0;
        }
      }
    }
    return this.settlePhase === 0;
  }

  settle(tw: Pick<TimeSettings, 'pull' | 'you' | 'hops'>, fast = false) {
    this.startSettle(tw, fast);
    while (!this.stepSettle(tw, 0, 1000)) {}
  }
}
