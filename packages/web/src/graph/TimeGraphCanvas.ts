/**
 * 2D canvas renderer and interaction controller for the shared-attention-time people graph:
 * draws smooth-min SDF place blobs, curved strength-scaled links, on-canvas edge strength badges,
 * circular avatars (or colored initials), place label pills, offscreen directional markers, and a minimap.
 */
import { buildPlaceBlob, inPlaceBlob, placeCenter } from './blobs.ts';
import { ForceEngine } from './force.ts';
import {
  byRank,
  computeMultiWeb,
  computeSingleWeb,
  fmtMin,
  fmtPct,
  SEL_COLORS,
  SHARE_PRIOR,
  shortText,
  type BridgeEdge,
  type SelItem,
  type TAdj,
  type TimeGraphState,
  type TimeSettings,
  type TNode,
  type TPlace,
  type TPair,
} from './timeModel.ts';

const TAU = Math.PI * 2;

interface CanvasCallbacks {
  onHover: (person: TNode | null, place: number) => void;
  onClickItem: (item: SelItem | null, additive: boolean) => void;
  onDoubleClickPerson: (n: TNode) => void;
  onOpenProfile?: (n: TNode) => void;
  onToggleAside?: () => void;
}

export interface CanvasViewState {
  cam: { x: number; y: number; k: number };
  wide: boolean;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  soft?: boolean;
  face?: boolean;
}

interface LabelHit {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  g: number;
}

interface EdgeMarker {
  x: number;
  y: number;
  n: TNode;
  more: TNode[];
  ang: number;
}

interface EdgeBadge {
  g: { x1: number; y1: number; cpx: number; cpy: number; x2: number; y2: number };
  txt: string;
  col: string;
  force?: boolean;
}

interface ThemeColors {
  bg: string;
  raised: string;
  raised2: string;
  line: string;
  text: string;
  dim: string;
  faint: string;
  accent: string;
  gold: string;
  dark: boolean;
}

export class TimeGraphCanvas {
  readonly force: ForceEngine;
  private ctx: CanvasRenderingContext2D;
  private ro: ResizeObserver;
  private raf = 0;
  private destroyed = false;

  private W = 0;
  private H = 0;
  private dpr = 1;
  private cam = { x: 0, y: 0, k: 0.5 };
  private camT = { x: 0, y: 0, k: 0.5 };
  private camAnim = false;
  private fitK = 0.5;
  private fitted = false;
  private wide = false;
  private dirty = true;
  private stale = true;
  private stamp = 0;
  private box = { x0: -400, x1: 400, y0: -400, y1: 400 };

  private hover: TNode | null = null;
  private hoverG = -1;
  private sel: SelItem[] = [];
  private selMode: 'shared' | 'union' = 'shared';
  private rel = new Map<TNode, number>();
  private relOwner = new Map<TNode, { owners: number[]; directAll: boolean }>();
  private strong = new Set<TNode>();
  private nameSet = new Set<TNode>();
  private cross: { e: TPair; x: number }[] = [];
  private bridgeEdges: BridgeEdge[] = [];

  private vis = new Set<TPlace>();
  private labelsHidden = false;
  private labelled = new Set<TPlace>();
  private labelsHit: LabelHit[] = [];
  private markers: EdgeMarker[] = [];
  private boxes: Box[] = [];
  private edgeBadges: EdgeBadge[] = [];

  private pts = new Map<number, { x: number; y: number }>();
  private moved = 0;
  private pinch = 0;
  private mid: { x: number; y: number } | null = null;
  private onMini = false;
  private held: TNode | null = null;

  private pics = new Map<string, HTMLImageElement | 'loading' | 'failed'>();
  private T: ThemeColors = {
    bg: '#0f1015',
    raised: '#171820',
    raised2: '#21232d',
    line: '#2a2c38',
    text: '#ececf2',
    dim: '#9c9eae',
    faint: '#6b6d7e',
    accent: '#b79cf6',
    gold: '#f5c563',
    dark: true,
  };

  constructor(
    private host: HTMLElement,
    private cv: HTMLCanvasElement,
    private state: TimeGraphState,
    private tw: TimeSettings,
    private cb: CanvasCallbacks,
    private getCover: () => number,
    opts?: { skipSettle?: boolean; view?: CanvasViewState },
  ) {
    const c = cv.getContext('2d');
    if (!c) throw new Error('2d canvas unavailable');
    this.ctx = c;
    this.force = new ForceEngine(state);
    this.refreshTheme();
    this.resize();
    if (this.W > 0 && this.H > 0) this.force.ay = Math.max(0.72, Math.min(2.1, Math.pow(this.H / this.W, 1.3)));
    if (!opts?.skipSettle) {
      this.force.startSettle(this.tw, false);
      this.force.stepSettle(this.tw, 12, 24);
    }
    this.rebuild();
    if (opts?.view) {
      this.cam = { ...opts.view.cam };
      this.camT = { ...opts.view.cam };
      this.wide = opts.view.wide;
      this.fitted = false;
      this.camAnim = false;
    } else {
      this.fitAll(false);
      this.cam.x = this.camT.x;
      this.cam.y = this.camT.y;
      this.cam.k = this.camT.k;
      this.camAnim = false;
    }

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.bindEvents();
    this.raf = requestAnimationFrame(this.frame);
  }

  getViewState(): CanvasViewState {
    return { cam: { ...this.cam }, wide: this.wide };
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.unbindEvents();
  }

  refreshTheme() {
    const cs = getComputedStyle(document.documentElement);
    const read = (vars: string[], fallback: string) => {
      for (const v of vars) {
        const val = cs.getPropertyValue(v).trim();
        if (val) return val;
      }
      return fallback;
    };
    const dark = document.documentElement.dataset.theme !== 'light' && !matchMedia('(prefers-color-scheme: light)').matches;
    this.T = {
      bg: read(['--bg-center', '--bg'], dark ? '#0f1015' : '#fbfbfd'),
      raised: read(['--bg-raised'], dark ? '#171820' : '#f4f4f8'),
      raised2: read(['--bg-hover', '--bg-raised'], dark ? '#21232d' : '#e9e9f0'),
      line: read(['--border'], dark ? '#2a2c38' : '#dcdce5'),
      text: read(['--text'], dark ? '#ececf2' : '#17181d'),
      dim: read(['--text-dim'], dark ? '#9c9eae' : '#5d5f6e'),
      faint: read(['--text-faint'], dark ? '#6b6d7e' : '#8c8e9e'),
      accent: read(['--accent'], dark ? '#b79cf6' : '#6a48d8'),
      gold: dark ? '#f5c563' : '#b47808',
      dark,
    };
    this.dirty = true;
  }

  setSettings(tw: TimeSettings, opts?: { heat?: number; reweigh?: boolean }) {
    this.tw = tw;
    if (opts?.heat) this.force.heat(opts.heat);
    if (opts?.reweigh) this.force.heat(0.6);
    this.stale = true;
    this.dirty = true;
    this.recomputeSelection();
  }

  setLabelsHidden(hidden: boolean) {
    if (this.labelsHidden === hidden) return;
    this.labelsHidden = hidden;
    this.labelsHit = [];
    this.labelled.clear();
    // Paint the new view before the browser can show a frame with the old labels.
    this.resize();
    if (this.W && this.H) this.draw();
  }

  onPOVChanged() {
    this.force.startSettle(this.tw, true);
    this.force.stepSettle(this.tw, 12, 24);
    this.rebuild();
    this.recomputeSelection();
    this.fitAll(false);
    this.dirty = true;
  }

  setSelection(sel: SelItem[], selMode: 'shared' | 'union', opts?: { fly?: boolean }) {
    this.sel = sel;
    this.selMode = selMode;
    this.recomputeSelection();
    if (opts?.fly && sel.length) {
      this.fitted = false;
      if (sel.length === 1) {
        const s1 = sel[0];
        if (s1.kind === 'person') {
          this.fly(s1.n.x, s1.n.y + this.getCover() / 2 / Math.max(this.camT.k, 1), Math.max(this.camT.k, 1));
        } else {
          const gr = buildPlaceBlob(this.state.places[s1.g], this.state.nodes, this.tw, this.stamp);
          this.fitTo((gr.inside.length ? gr.inside : gr.all).map((m) => m.n), Math.min(this.W, this.H) * (this.W < 500 ? 0.12 : 0.22));
        }
      } else {
        this.fitTies();
      }
    }
    this.dirty = true;
  }

  setExternalHoverPlace(g: number) {
    if (!this.hover && this.hoverG !== g) {
      this.hoverG = g;
      this.dirty = true;
    }
  }

  zoom(factor: number) {
    this.zoomAt(factor, this.W / 2, this.H / 2, true);
  }

  fitToggle() {
    this.fitAll(this.fitted ? !this.wide : this.wide);
  }

  fitTies() {
    if (!this.sel.length) return this.fitAll(false);
    const list: TNode[] = [];
    for (const s of this.sel) {
      if (s.kind === 'person') list.push(s.n);
      else list.push(...(this.state.places[s.g]?.all.slice(0, 30).map((m) => m.n) ?? []));
    }
    for (const n of this.rel.keys()) list.push(n);
    this.fitTo(list, 64);
  }

  /** Expose layout & hit info for E2E verification (`scripts/manual/verify-graph.ts`). */
  screenOf(n: TNode): [number, number] {
    return [this.sx(n.x), this.sy(n.y)];
  }

  isSettled(): boolean {
    return !this.camAnim && !this.force.settling && this.force.alpha <= 0.006;
  }

  private recomputeSelection() {
    this.rel = new Map();
    this.relOwner = new Map();
    this.strong = new Set();
    this.nameSet = new Set();
    this.cross = [];
    this.bridgeEdges = [];
    if (this.sel.length === 1) {
      const w = computeSingleWeb(this.state, this.sel[0]);
      this.rel = w.rel;
      this.strong = w.strong;
      this.nameSet = w.nameSet;
      this.cross = w.cross;
    } else if (this.sel.length >= 2) {
      const w = computeMultiWeb(this.state, this.sel, this.selMode, this.tw.hops, this.T.gold);
      this.rel = w.rel;
      this.relOwner = w.relOwner;
      this.strong = w.strong;
      this.nameSet = w.nameSet;
      this.bridgeEdges = w.bridgeEdges;
    }
  }

  private home(n: TNode): TPlace | null {
    return n.mem.length ? this.state.places[n.mem[0].q] : null;
  }

  private nodeColor(n: TNode): string {
    const pl = this.home(n);
    return pl ? `hsl(${pl.hue} ${this.T.dark ? '32% 35%' : '36% 52%'})` : `hsl(240 ${this.T.dark ? '8% 34%' : '8% 58%'})`;
  }

  private pc(pl: TPlace, a = 1): string {
    return `hsl(${pl.hue} ${this.T.dark ? '54% 64%' : '56% 42%'} / ${a})`;
  }

  private pcText(pl: TPlace): string {
    return `hsl(${pl.hue} ${this.T.dark ? '66% 82%' : '56% 30%'})`;
  }

  private sx = (x: number) => (x - this.cam.x) * this.cam.k + this.W / 2;
  private sy = (y: number) => (y - this.cam.y) * this.cam.k + this.H / 2;
  private wx = (px: number) => (px - this.W / 2) / this.cam.k + this.cam.x;
  private wy = (py: number) => (py - this.H / 2) / this.cam.k + this.cam.y;
  private inWorld() {
    this.ctx.setTransform(this.dpr * this.cam.k, 0, 0, this.dpr * this.cam.k, this.dpr * (this.W / 2 - this.cam.x * this.cam.k), this.dpr * (this.H / 2 - this.cam.y * this.cam.k));
  }
  private inScreen() {
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  private rs(n: TNode): number {
    const r = n.r * (this.cam.k < 1 ? Math.pow(this.cam.k, 0.72) : this.cam.k);
    const small = this.W < 500;
    return n.isFocal ? Math.max(r, small ? 13 : 16) : n.rank >= 0 && n.rank < 10 ? Math.max(r, small ? 6.5 : 8.5) : n.rank >= 0 && n.rank < 30 ? Math.max(r, small ? 4.2 : 5.5) : Math.max(1.5, r);
  }

  private fly(x: number, y: number, k?: number) {
    this.camT.x = x;
    this.camT.y = y;
    if (k) this.camT.k = k;
    this.camAnim = true;
    this.dirty = true;
  }

  private fitTo(list: TNode[], pad = 70) {
    if (!list.length || !this.W || !this.H) return;
    let x0 = 1e9;
    let x1 = -1e9;
    let y0 = 1e9;
    let y1 = -1e9;
    for (const n of list) {
      x0 = Math.min(x0, n.x - n.r);
      x1 = Math.max(x1, n.x + n.r);
      y0 = Math.min(y0, n.y - n.r);
      y1 = Math.max(y1, n.y + n.r);
    }
    const c = this.getCover();
    const k = Math.min(2.5, (this.W - pad * 2) / Math.max(1, x1 - x0), (this.H - c - pad * 2) / Math.max(1, y1 - y0));
    this.fly((x0 + x1) / 2, (y0 + y1) / 2 + c / 2 / k, k);
  }

  private homeSet(): TNode[] {
    const d = (n: TNode) => Math.hypot(n.x, n.y);
    const pool = this.state.ranked.length >= 8 ? this.state.ranked : [...this.state.ranked, ...this.state.indirectRanked.slice(0, 30)];
    if (!pool.length) return this.state.nodes;
    const far = pool.map(d).sort((a, b) => a - b)[Math.min(pool.length - 1, Math.floor(pool.length * 0.85))];
    return [...this.state.povNodes, ...pool.filter((n) => d(n) <= far)];
  }

  private fitAll(all = this.wide) {
    this.wide = all && this.state.ranked.length > 10;
    this.fitTo(this.wide || this.state.ranked.length <= 10 ? this.state.nodes : this.homeSet(), this.W < 500 ? 18 : 44);
    if (!this.wide) this.fitK = this.camT.k;
    this.fitted = true;
  }

  private zoomAt(f: number, px = this.W / 2, py = this.H / 2, smooth = true) {
    this.fitted = false;
    const c = smooth ? this.camT : this.cam;
    const k = Math.max(0.08, Math.min(6, c.k * f));
    const ax = (px - this.W / 2) / c.k + c.x;
    const ay = (py - this.H / 2) / c.k + c.y;
    c.x = ax - (px - this.W / 2) / k;
    c.y = ay - (py - this.H / 2) / k;
    c.k = k;
    if (smooth) this.camAnim = true;
    else {
      this.camT.x = this.cam.x;
      this.camT.y = this.cam.y;
      this.camT.k = this.cam.k;
    }
    this.dirty = true;
  }

  private panBy(dx: number, dy: number) {
    this.fitted = false;
    this.cam.x -= dx / this.cam.k;
    this.cam.y -= dy / this.cam.k;
    this.camT.x = this.cam.x;
    this.camT.y = this.cam.y;
    this.camT.k = this.cam.k;
    this.camAnim = false;
    this.dirty = true;
  }

  private rebuild() {
    this.stale = false;
    this.stamp++;
    this.state.places.forEach(placeCenter);
    let x0 = 1e9;
    let x1 = -1e9;
    let y0 = 1e9;
    let y1 = -1e9;
    for (const n of this.state.nodes) {
      x0 = Math.min(x0, n.x - n.kr);
      x1 = Math.max(x1, n.x + n.kr);
      y0 = Math.min(y0, n.y - n.kr);
      y1 = Math.max(y1, n.y + n.kr);
    }
    this.box = { x0, x1, y0, y1 };
  }

  private resize() {
    const b = this.host.getBoundingClientRect();
    if (!b.width || !b.height) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (this.W === b.width && this.H === b.height && this.dpr === dpr) return;
    this.W = b.width;
    this.H = b.height;
    this.dpr = dpr;
    this.cv.width = Math.round(this.W * this.dpr);
    this.cv.height = Math.round(this.H * this.dpr);
    this.dirty = true;
    if (this.fitted) {
      this.fitAll(this.wide);
      this.cam.x = this.camT.x;
      this.cam.y = this.camT.y;
      this.cam.k = this.camT.k;
      this.camAnim = false;
    }
  }

  private frame = () => {
    if (this.destroyed) return;
    if (this.force.settling) {
      const done = this.force.stepSettle(this.tw, 8, 36);
      this.stale = true;
      this.dirty = true;
      if (done && this.fitted) this.fitAll(this.wide);
    } else if (this.force.alpha > 0.005) {
      this.force.tick(this.tw);
      this.force.tick(this.tw);
      this.force.alpha *= 0.968;
      this.stale = true;
      this.dirty = true;
      if (this.force.alpha <= 0.005 && this.fitted) this.fitAll(this.wide);
    }
    if (this.camAnim) {
      this.cam.x += (this.camT.x - this.cam.x) * 0.22;
      this.cam.y += (this.camT.y - this.cam.y) * 0.22;
      this.cam.k *= Math.pow(this.camT.k / this.cam.k, 0.22);
      if (Math.abs(this.camT.x - this.cam.x) * this.cam.k < 0.3 && Math.abs(this.camT.y - this.cam.y) * this.cam.k < 0.3 && Math.abs(this.camT.k / this.cam.k - 1) < 0.002) {
        this.cam.x = this.camT.x;
        this.cam.y = this.camT.y;
        this.cam.k = this.camT.k;
        this.camAnim = false;
      }
      this.dirty = true;
    }
    if (this.dirty && this.W > 0 && this.H > 0) {
      this.dirty = false;
      this.draw();
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private isSelectedNode(n: TNode) {
    return this.sel.some((s) => s.kind === 'person' && s.n === n);
  }
  private isSelectedPlace(g: number) {
    return this.sel.some((s) => s.kind === 'place' && s.g === g);
  }

  private activeTarget(): { kind: 'sel' } | { kind: 'hoverPerson'; n: TNode } | { kind: 'hoverPlace'; g: number } | null {
    if (this.sel.length) return { kind: 'sel' };
    if (this.hover) return { kind: 'hoverPerson', n: this.hover };
    if (this.hoverG >= 0) return { kind: 'hoverPlace', g: this.hoverG };
    return null;
  }

  private pickPlaces(act: ReturnType<TimeGraphCanvas['activeTarget']>) {
    this.vis = new Set();
    const add = (gr: TPlace | undefined) => {
      if (gr && !gr.isDM && buildPlaceBlob(gr, this.state.nodes, this.tw, this.stamp).solid) this.vis.add(gr);
    };
    if (this.hoverG >= 0) add(this.state.places[this.hoverG]?.twinOf ?? this.state.places[this.hoverG]);
    if (act?.kind === 'hoverPerson') {
      act.n.mem.slice(0, 4).forEach((m) => add(this.state.places[m.q]));
      return;
    }
    if (act?.kind === 'hoverPlace') {
      add(this.state.places[act.g]);
      return;
    }
    for (const s of this.sel) {
      if (s.kind === 'place') add(this.state.places[s.g]);
      else if (this.sel.length === 1) s.n.mem.slice(0, 4).forEach((m) => add(this.state.places[m.q]));
    }
    if (this.sel.length >= 2) {
      const selPeople = this.sel.filter((s): s is { kind: 'person'; n: TNode } => s.kind === 'person').map((s) => s.n);
      if (selPeople.length >= 2) for (const pl of this.state.byMass) if (pl.on && selPeople.every((n) => n.mem.some((m) => m.q === pl.q))) add(pl);
    }
    if (this.sel.length === 0) {
      const many = Math.min(this.tw.many, this.W < 500 ? 10 : 99) + this.vis.size;
      const under = new Map<TNode, number>();
      for (const gr of this.vis) for (const m of gr.inside) under.set(m.n, 1);
      const lead = (gr: TPlace) => gr.rad * (0.3 + gr.close + (gr.focalAct > 0 ? 0.35 : 0));
      const cands = this.state.byMass
        .filter(
          (gr) =>
            !gr.twinOf &&
            gr.on &&
            gr.members.length >= 3 &&
            gr.rad * this.cam.k >= 10 &&
            Math.abs(this.sx(gr.cx) - this.W / 2) < this.W / 2 + gr.rad * this.cam.k * 0.6 &&
            Math.abs(this.sy(gr.cy) - this.H / 2) < this.H / 2 + gr.rad * this.cam.k * 0.6,
        )
        .sort((a, b) => lead(b) - lead(a));
      for (const gr of cands) {
        if (this.vis.size >= many) break;
        let deep = 0;
        for (const m of gr.members) if ((under.get(m.n) ?? 0) >= 2) deep++;
        if (deep > gr.members.length * 0.45) continue;
        if (buildPlaceBlob(gr, this.state.nodes, this.tw, this.stamp).solid) {
          this.vis.add(gr);
          for (const m of gr.inside) under.set(m.n, (under.get(m.n) ?? 0) + 1);
        }
      }
    }
  }

  private placeStrength(gr: TPlace, act: ReturnType<TimeGraphCanvas['activeTarget']>): number {
    if (act) return this.isSelectedPlace(gr.q) || this.hoverG === gr.q || act.kind === 'hoverPerson' || this.sel.some((s) => s.kind === 'person') ? 1.38 : 0.35;
    return this.hoverG === gr.q || (this.hoverG >= 0 && this.state.places[this.hoverG]?.twinOf === gr) ? 1.45 : 1;
  }

  private drawShapes(ls: number, mini: boolean, act: ReturnType<TimeGraphCanvas['activeTarget']>) {
    const ctx = this.ctx;
    const list = mini
      ? this.state.byMass
          .filter((gr) => !gr.twinOf && gr.on && gr.members.length >= 3)
          .slice(0, 12)
          .filter((gr) => buildPlaceBlob(gr, this.state.nodes, this.tw, this.stamp).solid)
      : [...this.vis];
    if (mini) {
      for (const s of this.sel) {
        if (s.kind === 'place') {
          const pl = this.state.places[s.g];
          if (pl && buildPlaceBlob(pl, this.state.nodes, this.tw, this.stamp).solid && !list.includes(pl)) list.push(pl);
        }
      }
    }
    let idx = 0;
    for (const gr of list.sort((a, b) => b.members.length - a.members.length)) {
      if (!gr.path) continue;
      const em = this.placeStrength(gr, act);
      const hot = this.isSelectedPlace(gr.q) || this.hoverG === gr.q || act?.kind === 'hoverPerson';
      const quiet = !this.labelsHidden && !mini && !act && !hot && !this.labelled.has(gr) ? 0.45 : 1;
      ctx.fillStyle = this.pc(gr, Math.min(0.45, (hot ? 0.16 : 0.09) * em * (mini ? 3.5 : 1) * (quiet < 1 ? 0.65 : 1)));
      ctx.fill(gr.path, 'evenodd');
      if (!mini) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.setLineDash(!hot && idx % 3 === 2 ? [6 * ls, 4 * ls] : []);
        ctx.strokeStyle = this.pc(gr, Math.min(1, 0.85 * em * quiet));
        ctx.lineWidth = (hot ? 2.2 : 1.35) * ls;
        ctx.stroke(gr.path);
        ctx.setLineDash([]);
      }
      idx++;
    }
  }

  private drawLink(a: TNode, b: TNode, width: number, color: string, al: number, curve = 0) {
    const ctx = this.ctx;
    const x1 = this.sx(a.x);
    const y1 = this.sy(a.y);
    const x2 = this.sx(b.x);
    const y2 = this.sy(b.y);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    let cpx = (x1 + x2) / 2;
    let cpy = (y1 + y2) / 2;
    if (curve) {
      const dx = x2 - x1;
      const dy = y2 - y1;
      cpx -= dy * curve;
      cpy += dx * curve;
      ctx.quadraticCurveTo(cpx, cpy, x2, y2);
    } else ctx.lineTo(x2, y2);
    ctx.globalAlpha = al;
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.globalAlpha = 1;
    return { x1, y1, cpx, cpy, x2, y2 };
  }

  private edgeBadgeText(tie: TAdj, fromNode: TNode): string {
    if (this.tw.metric === 'share') return fmtPct(tie.e.mins / ((fromNode.totMin || 1) + SHARE_PRIOR));
    return fmtMin(tie.e.mins);
  }

  private drawLines(overview: boolean, act: ReturnType<TimeGraphCanvas['activeTarget']>, activeRel: Map<TNode, number>, activeCross: { e: TPair; x: number }[]) {
    const ctx = this.ctx;
    this.edgeBadges = [];
    const seen = (n: TNode) => {
      const x = this.sx(n.x);
      const y = this.sy(n.y);
      return x > -40 && x < this.W + 40 && y > -40 && y < this.H + 40;
    };
    const reachMax = Math.min(this.W, this.H) * 0.34;
    if (this.tw.lines !== 'picked') {
      ctx.beginPath();
      for (const e of this.tw.lines === 'all' ? this.state.pairs : this.state.backbone) {
        if ((this.tw.lines !== 'all' || (e.lay && !e.a.isFocal && !e.b.isFocal)) && (seen(e.a) || seen(e.b)) && Math.hypot(e.a.x - e.b.x, e.a.y - e.b.y) * this.cam.k < reachMax) {
          ctx.moveTo(this.sx(e.a.x), this.sy(e.a.y));
          ctx.lineTo(this.sx(e.b.x), this.sy(e.b.y));
        }
      }
      ctx.lineWidth = overview ? 0.7 : 1;
      ctx.strokeStyle = this.T.dim;
      ctx.globalAlpha = (act ? 0.05 : overview ? 0.16 : 0.28) * (this.tw.lines === 'all' ? 0.55 : 1);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    const s1 = this.sel.length === 1 ? this.sel[0] : null;
    const focusPerson = s1?.kind === 'person' ? s1.n : act?.kind === 'hoverPerson' ? act.n : null;
    const focusPlace = s1?.kind === 'place' ? s1.g : act?.kind === 'hoverPlace' ? act.g : -1;

    if (focusPerson) {
      let badgeCnt = 0;
      for (let k = 0; k < focusPerson.adj.length; k++) {
        const x = focusPerson.adj[k];
        if (!activeRel.has(x.n)) continue;
        const t = activeRel.get(x.n)!;
        const isLead = k < 12;
        const isHotPair = s1?.kind === 'person' && this.hover === x.n;
        const bend = ((x.n.i % 5) - 2) * 0.04;
        const colEdge = isHotPair ? this.T.gold : this.T.accent;
        const g = this.drawLink(focusPerson, x.n, isHotPair ? 4.4 : isLead ? 0.9 + 3.9 * Math.pow(t, 1.4) : 0.7, colEdge, isHotPair ? 0.98 : isLead ? 0.34 + 0.62 * t : 0.16, bend);
        const distPx = Math.hypot(g.x1 - g.x2, g.y1 - g.y2);
        if (isHotPair || (badgeCnt < 6 && k < 8 && distPx > 44)) {
          this.edgeBadges.push({ g, txt: this.edgeBadgeText(x, focusPerson), col: isHotPair ? this.T.gold : this.T.text, force: isHotPair || k === 0 });
          badgeCnt++;
        }
      }
    } else if (focusPlace >= 0) {
      const c = this.pc(this.state.places[focusPlace]);
      activeCross.forEach(({ e, x }, k) => {
        const t = byRank(k);
        const g = this.drawLink(e.a, e.b, 0.7 + 3.4 * Math.pow(t, 1.5), k < 10 ? this.T.text : c, k < 10 ? 0.28 + 0.58 * t : 0.28, 0.04);
        if (k < 5 && Math.hypot(g.x1 - g.x2, g.y1 - g.y2) > 54) this.edgeBadges.push({ g, txt: fmtMin(x), col: this.T.text });
      });
    } else if (this.sel.length >= 2) {
      let badgeCnt = 0;
      for (const be of this.bridgeEdges) {
        const w = be.betweenSel ? 4.2 : be.shared ? 1.1 + 3.0 * Math.pow(be.t, 1.4) : 0.8 + 1.8 * be.t;
        const al = be.betweenSel ? 0.95 : be.shared ? 0.42 + 0.5 * be.t : 0.28 + 0.35 * be.t;
        const bend = be.betweenSel ? 0 : (((be.a.i + be.b.i) % 5) - 2) * 0.04;
        const g = this.drawLink(be.a, be.b, w, be.col, al, bend);
        if ((be.betweenSel || (be.shared && badgeCnt < 6)) && be.tie && Math.hypot(g.x1 - g.x2, g.y1 - g.y2) > 48) {
          this.edgeBadges.push({ g, txt: fmtMin(be.tie.e.mins), col: be.col, force: be.betweenSel });
          badgeCnt++;
        }
      }
    }
  }

  private getPic(url: string): HTMLImageElement | null {
    const cur = this.pics.get(url);
    if (cur instanceof HTMLImageElement) return cur;
    if (cur === 'loading' || cur === 'failed') return null;
    this.pics.set(url, 'loading');
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      this.pics.set(url, img);
      this.dirty = true;
    };
    img.onerror = () => this.pics.set(url, 'failed');
    img.src = url;
    return null;
  }

  private drawFace(n: TNode, x: number, y: number, r: number, al: number, ring: string | null, activePlaceG: number) {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    if (al < 1 && r > 3) {
      ctx.fillStyle = this.T.bg;
      ctx.fill();
    }
    const hollow = n.rank < 0 && !n.isFocal;
    ctx.globalAlpha = al;
    const img = !this.labelsHidden && !hollow && r > 8.5 && n.pic ? this.getPic(n.pic) : null;
    if (img) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.clip();
      ctx.drawImage(img, x - r, y - r, r * 2, r * 2);
      ctx.restore();
    } else {
      ctx.fillStyle = hollow ? this.T.bg : n.isFocal ? this.T.accent : this.nodeColor(n);
      ctx.fill();
    }
    if (hollow && r <= 3.6) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = n.indirectRank >= 0 ? this.T.accent : this.nodeColor(n);
      ctx.stroke();
    }
    if (r > 3.6) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.lineWidth = Math.max(1.3, r * 0.16);
      const pl = this.home(n);
      ctx.strokeStyle = ring ?? (n.isFocal ? this.T.text : hollow && n.indirectRank >= 0 ? this.T.accent : pl ? this.pc(pl) : this.T.faint);
      ctx.stroke();
      if (n.you && !n.isFocal) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(x, y, r + 3.5, 0, TAU);
        ctx.strokeStyle = this.T.gold;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }
      const ro = this.sel.length >= 2 ? this.relOwner.get(n) : null;
      if (ro?.directAll && r > 4) {
        ctx.beginPath();
        ctx.arc(x, y, r + 2.8, 0, TAU);
        ctx.strokeStyle = this.T.gold;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (!ring && r > 6.5 && activePlaceG >= 0 && n.mem.length > 1) {
        const m = n.mem.find((o) => o.q === activePlaceG);
        if (m && m.w < 0.9) {
          ctx.beginPath();
          ctx.arc(x, y, r + Math.max(2, r * 0.22), -Math.PI / 2, -Math.PI / 2 + TAU * m.w);
          ctx.strokeStyle = this.pc(this.state.places[activePlaceG]);
          ctx.lineWidth = Math.max(1.5, r * 0.14);
          ctx.stroke();
        }
      }
    }
    if (!this.labelsHidden && !img && r > 9.5) {
      ctx.fillStyle = hollow ? this.T.dim : '#fff';
      ctx.font = `700 ${Math.round(r * (n.you ? 0.62 : 0.78))}px system-ui,sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(n.you ? 'You' : n.ini, x, y + 0.5);
    }
    ctx.globalAlpha = 1;
  }

  private halo(s: string, x: number, y: number, color: string, al = 1) {
    const ctx = this.ctx;
    ctx.globalAlpha = al * 0.88;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = this.T.bg;
    ctx.strokeText(s, x, y);
    ctx.globalAlpha = al;
    ctx.fillStyle = color;
    ctx.fillText(s, x, y);
    ctx.globalAlpha = 1;
  }

  private clash(x: number, y: number, w: number, h: number, hardOnly: boolean): boolean {
    return this.boxes.some((b) => !(hardOnly && b.soft) && Math.abs(b.x - x) < (b.w + w) / 2 + 7 && Math.abs(b.y - y) < (b.h + h) / 2 + 3);
  }

  private draw() {
    if (this.stale) this.rebuild();
    const act = this.activeTarget();
    let activeRel = this.rel;
    let activeStrong = this.strong;
    let activeNameSet = this.nameSet;
    let activeCross = this.cross;
    if (act?.kind === 'hoverPerson') {
      const w = computeSingleWeb(this.state, { kind: 'person', n: act.n });
      activeRel = w.rel;
      activeStrong = w.strong;
      activeNameSet = w.nameSet;
    } else if (act?.kind === 'hoverPlace') {
      const w = computeSingleWeb(this.state, { kind: 'place', g: act.g });
      activeRel = w.rel;
      activeStrong = w.strong;
      activeNameSet = w.nameSet;
      activeCross = w.cross;
    }

    if (!this.force.settling) this.pickPlaces(act);
    else this.vis = new Set();
    const overview = this.cam.k < this.fitK * 1.7;
    this.inScreen();
    this.ctx.clearRect(0, 0, this.W, this.H);
    if (!this.force.settling) {
      this.inWorld();
      this.drawShapes(1 / this.cam.k, false, act);
      this.inScreen();
    }
    this.drawLines(overview, act, activeRel, activeCross);

    const activePlaceG = this.sel.length === 1 && this.sel[0].kind === 'place' ? this.sel[0].g : this.hoverG;
    if (activePlaceG >= 0) {
      const gr = this.state.places[activePlaceG];
      if (gr?.solid) {
        for (const m of gr.strays) {
          let best: { n: TNode; d: number } | null = null;
          for (const o of gr.inside) {
            const d = Math.hypot(o.n.x - m.n.x, o.n.y - m.n.y);
            if (!best || d < best.d) best = { n: o.n, d };
          }
          if (best) {
            this.ctx.setLineDash([3, 4]);
            this.drawLink(m.n, best.n, 1.2, this.pc(gr), 0.55);
            this.ctx.setLineDash([]);
          }
        }
      }
    }

    const lit = (n: TNode) => !act || this.isSelectedNode(n) || n === this.hover || activeRel.has(n);
    this.boxes = [];
    const named: { n: TNode; x: number; y: number; r: number; on: boolean; must: boolean; key: boolean }[] = [];
    if (this.tw.mini) {
      const b = this.mm();
      this.boxes.push({ x: b.x + b.w / 2, y: b.y + b.h / 2, w: b.w + 8, h: b.h + 8 });
    }
    if (this.W >= 620) this.boxes.push({ x: this.W - 28, y: this.H - 78, w: 44, h: 146 });
    if (this.sel.length >= 2) this.boxes.push({ x: this.W / 2, y: 20, w: this.W, h: 36 });

    for (const n of this.state.byDraw) {
      const x = this.sx(n.x);
      const y = this.sy(n.y);
      const r = this.rs(n);
      if (x < -r - 60 || x > this.W + r + 60 || y < -r - 20 || y > this.H + r + 20) continue;
      const selIdx = this.sel.findIndex((s) => s.kind === 'person' && s.n === n);
      const on = lit(n) || n.isFocal;
      const must = n === this.hover || selIdx >= 0 || (n.isFocal && !n.you);
      const ring = selIdx >= 0 ? (this.sel.length >= 2 ? SEL_COLORS[selIdx % SEL_COLORS.length] : this.T.text) : n === this.hover ? this.T.text : null;
      const al = on
        ? n.isFocal || must
          ? 1
          : this.sel.length >= 2 && this.selMode === 'shared' && !this.relOwner.get(n)?.directAll
            ? 0.55
            : act
              ? 1
              : n.rank < 0
                ? n.indirectRank >= 0
                  ? 0.85
                  : 0.65
                : n.rank > 120 && !n.mem.length
                  ? 0.62
                  : 1
        : 0.14;
      this.drawFace(n, x, y, r, al, ring, activePlaceG);
      if (this.labelsHidden) continue;
      if (r > 4.5) this.boxes.push({ x, y, w: r * 2 + 3, h: r * 2 + 3, soft: r < (overview ? 11.5 : 8) && !n.isFocal, face: !n.isFocal });
      const show =
        must ||
        (n.you && !n.isFocal) ||
        (act
          ? act.kind === 'hoverPerson' || this.sel.some((s) => s.kind === 'person')
            ? on && (activeStrong.has(n) || r > 8)
            : activeNameSet.has(n)
          : overview
            ? r > 11 || (n.rank >= 0 && n.rank < 10)
            : r > 8.5 || (n.rank >= 0 && n.rank < 8));
      if (show && (must || (x > 10 && x < this.W - 10 && y > 26 && y < this.H - 26))) {
        named.push({ n, x, y, r, on, must, key: !!act && activeStrong.has(n) });
      }
    }
    this.drawEdgeMarkers(activeRel);
    if (!this.labelsHidden) {
      named.sort((a, b) => (b.must ? 9 : b.key ? 2 + (activeRel.get(b.n) ?? 0) : b.n.s) - (a.must ? 9 : a.key ? 2 + (activeRel.get(a.n) ?? 0) : a.n.s));
      if (overview && !act) {
        this.drawPlaceNames(overview, act);
        this.drawPeopleNames(named, overview);
      } else {
        this.drawPeopleNames(named, overview);
        this.drawPlaceNames(overview, act);
      }
      this.drawEdgeBadges();
    }
    if (this.tw.mini) this.drawMiniMap(activeRel);
  }

  private drawPeopleNames(named: { n: TNode; x: number; y: number; r: number; on: boolean; must: boolean; key: boolean }[], overview: boolean) {
    const ctx = this.ctx;
    ctx.font = '600 11.5px system-ui,sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const cx = this.sx(0);
    const cy = this.sy(0);
    for (const { n, x, y, r, on, must, key } of named) {
      if (n.you && n.isFocal) continue;
      const s = shortText(n.label, must ? 38 : overview ? 16 : 24);
      const w = ctx.measureText(s).width;
      const d = r * 0.75;
      const inView = ([a, b]: [number, number]) => a - w / 2 > 4 && a + w / 2 < this.W - 4 && b > 10 && b < this.H - 10;
      const rx = x - cx;
      const ry = y - cy;
      const rd = Math.hypot(rx, ry);
      const baseSpots: [number, number][] = [
        [x, y + r + 10],
        [x, y - r - 9],
        [x + r + w / 2 + 7, y],
        [x - r - w / 2 - 7, y],
        [x + d + w / 2 + 5, y + d + 6],
        [x - d - w / 2 - 5, y + d + 6],
        [x + d + w / 2 + 5, y - d - 6],
        [x - d - w / 2 - 5, y - d - 6],
      ];
      if (rd > 12 && rd < 220) {
        const ux = rx / rd;
        const uy = ry / rd;
        baseSpots.unshift([x + ux * (r + (Math.abs(ux) * w) / 2 + 8), y + uy * (r + 10)]);
      }
      const spots = baseSpots.filter(inView);
      let at = spots.find(([a, b]) => !this.clash(a, b, w, 13, overview)) ?? null;
      let over = false;
      if (!at && (must || key || (!this.sel.length && !this.hover && n.rank >= 0 && n.rank < 18 && r > 9.5))) {
        const free = spots.filter(([a, b]) => !this.boxes.some((o) => !o.face && Math.abs(o.x - a) < (o.w + w + 12) / 2 + 3 && Math.abs(o.y - b) < (o.h + 18) / 2 + 1));
        const cost = ([a, b]: [number, number]) =>
          this.boxes.reduce((t, o) => t + (o.face && !o.soft ? Math.max(0, (o.w + w) / 2 - Math.abs(o.x - a)) * Math.max(0, (o.h + 12) / 2 - Math.abs(o.y - b)) : 0), 0);
        at = free.sort((p, q) => cost(p) - cost(q))[0] ?? null;
        if (at && !must && !key && cost(at) > w * 12 * 0.4) at = null;
        at ??= must ? (spots[0] ?? null) : null;
        over = !!at;
      }
      if (!at) continue;
      const backed = must || key || over || n.isFocal || (n.you && !n.isFocal);
      if (backed) {
        ctx.beginPath();
        ctx.roundRect(at[0] - w / 2 - 6, at[1] - 9, w + 12, 18, 9);
        ctx.fillStyle = this.T.bg;
        ctx.globalAlpha = 0.86;
        ctx.fill();
        if (n.isFocal) {
          ctx.strokeStyle = this.T.accent;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      this.boxes.push({ x: at[0], y: at[1], w: backed ? w + 12 : w, h: backed ? 18 : 14 });
      this.halo(s, at[0], at[1], n.you && !n.isFocal ? this.T.gold : this.T.text, on ? 1 : 0.3);
    }
  }

  private drawPlaceNames(overview: boolean, act: ReturnType<TimeGraphCanvas['activeTarget']>) {
    const ctx = this.ctx;
    this.labelsHit = [];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const got = new Set<TPlace>();
    let left = 13 * (this.W < 500 ? 0.6 : 1);
    const first = (gr: TPlace) => gr.mainRad * (0.7 + 0.45 * gr.close + (gr.focalAct > 0 ? 0.3 : 0));
    const ordered = [...this.vis].sort((a, b) => Number(this.isSelectedPlace(b.q)) - Number(this.isSelectedPlace(a.q)) || first(b) - first(a));
    for (const gr of ordered) {
      const picked = this.isSelectedPlace(gr.q);
      const big = picked || this.hoverG === gr.q;
      if (gr.mainRad * this.cam.k < (overview ? 30 : 24) && !big && !act) continue;
      const size = big ? 14 : Math.max(11, Math.min(13.5, 9.5 + Math.sqrt(gr.members.length) * 0.48));
      const al = this.placeStrength(gr, act) < 1 ? 0.45 : 1;
      ctx.font = `${big ? 700 : 650} ${size}px system-ui,sans-serif`;
      const s = shortText(gr.label, big ? 38 : this.W < 500 ? 20 : 26) + (gr.twins.length ? ' +' + gr.twins.length : '');
      const w = ctx.measureText(s).width + 12;
      const h = size * 1.25;
      const X = (v: number) => Math.max(w / 2 + 12, Math.min(this.W - w / 2 - 12, v));
      const Y = (v: number) => Math.max(h / 2 + 8, Math.min(this.H - h / 2 - 8, v));
      const x0 = this.sx(gr.lx);
      const top = this.sy(gr.top);
      const bot = this.sy(gr.bot);
      const r = gr.mainRad * this.cam.k;
      if (x0 < -r * 0.6 || x0 > this.W + r * 0.6 || bot < -20 || top > this.H + 20) continue;
      const forced = big || !!act;
      if (!forced && left-- <= 0) continue;
      const d0 = Math.hypot(gr.lx, gr.ly);
      const ux = d0 > 30 ? gr.lx / d0 : 0;
      const uy = d0 > 30 ? gr.ly / d0 : -1;
      let reach = gr.mainRad + 36;
      while (reach > 0 && !inPlaceBlob(gr, gr.lx + ux * reach, gr.ly + uy * reach)) reach -= 6;
      const ox = this.sx(gr.lx + ux * reach);
      const oy = this.sy(gr.ly + uy * reach);
      const spots: [number, number][] = [
        [X(ox + ux * (w / 2 + 10)), Y(oy + uy * (h / 2 + 8))],
        [X(x0), Y(top - h / 2 - 3)],
        [X(x0), Y(bot + h / 2 + 3)],
        [X(x0 - r * 0.5), Y(top - h / 2 - 3)],
        [X(x0 + r * 0.5), Y(top - h / 2 - 3)],
        [X(x0), Y(this.sy(gr.ly))],
      ];
      const inWay = ([a, b]: [number, number]) =>
        this.boxes.filter((o) => !o.soft && Math.abs(o.x - a) < (o.w + w + 14) / 2 + 5 && Math.abs(o.y - b) < (o.h + h + 6) / 2 + 1).length;
      const at = spots.find(([a, b]) => !this.clash(a, b, w + 14, h + 6, true)) ?? (forced ? [...spots].sort((p, q) => inWay(p) - inWay(q))[0] : null);
      if (!at) continue;
      const [x, y] = at;
      ctx.beginPath();
      ctx.roundRect(x - w / 2 - 7, y - h / 2 - 3, w + 14, h + 6, 8);
      ctx.fillStyle = this.T.bg;
      ctx.globalAlpha = 0.9;
      ctx.fill();
      ctx.strokeStyle = this.pc(gr);
      ctx.globalAlpha = (big ? 1 : 0.65) * al;
      ctx.lineWidth = big ? 1.8 : 1.1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x - w / 2 + 1, y, 3.2, 0, TAU);
      ctx.fillStyle = this.pc(gr, al);
      ctx.fill();
      ctx.globalAlpha = al;
      ctx.fillStyle = this.pcText(gr);
      ctx.fillText(s, x + 5, y + 0.5);
      ctx.globalAlpha = 1;
      this.boxes.push({ x, y, w: w + 14, h: h + 8 });
      this.labelsHit.push({ x0: x - w / 2 - 7, x1: x + w / 2 + 7, y0: y - h / 2 - 3, y1: y + h / 2 + 3, g: gr.q });
      got.add(gr);
    }
    if (got.size !== this.labelled.size || [...got].some((gr) => !this.labelled.has(gr))) {
      this.labelled = got;
      this.dirty = true;
    }
  }

  private drawEdgeBadges() {
    if (!this.edgeBadges.length) return;
    const ctx = this.ctx;
    ctx.font = '600 9.5px system-ui,sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const evalPt = (g: EdgeBadge['g'], t: number): [number, number] => {
      const u = 1 - t;
      return [u * u * g.x1 + 2 * u * t * g.cpx + t * t * g.x2, u * u * g.y1 + 2 * u * t * g.cpy + t * t * g.y2];
    };
    for (const b of this.edgeBadges) {
      const w = ctx.measureText(b.txt).width + 8;
      const h = 13.5;
      let placed: [number, number] | null = null;
      for (const t of [0.5, 0.36, 0.64]) {
        const [px, py] = evalPt(b.g, t);
        if (px - w / 2 < 4 || px + w / 2 > this.W - 4 || py < 8 || py > this.H - 8) continue;
        if (!this.boxes.some((o) => !o.face && Math.abs(o.x - px) < (o.w + w) / 2 + 2 && Math.abs(o.y - py) < (o.h + h) / 2 + 1)) {
          placed = [px, py];
          break;
        }
      }
      if (!placed && b.force) placed = evalPt(b.g, 0.5);
      if (!placed) continue;
      const [bx, by] = placed;
      ctx.beginPath();
      ctx.roundRect(bx - w / 2, by - h / 2, w, h, 6.5);
      ctx.fillStyle = this.T.bg;
      ctx.globalAlpha = 0.92;
      ctx.fill();
      ctx.strokeStyle = b.col;
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = b.col;
      ctx.fillText(b.txt, bx, by + 0.5);
      this.boxes.push({ x: bx, y: by, w, h });
    }
  }

  private drawEdgeMarkers(activeRel: Map<TNode, number>) {
    this.markers = [];
    if (!this.tw.edge || (!this.sel.length && !this.hover && this.hoverG < 0)) return;
    const m = 34;
    let ax = this.W / 2;
    let ay = this.H / 2;
    const s1 = this.sel.length === 1 ? this.sel[0] : null;
    const fo = s1?.kind === 'person' ? s1.n : this.hover ? this.hover : s1?.kind === 'place' ? { x: this.state.places[s1.g].lx, y: this.state.places[s1.g].ly } : null;
    if (fo) {
      ax = Math.max(m, Math.min(this.W - m, this.sx(fo.x)));
      ay = Math.max(m, Math.min(this.H - m, this.sy(fo.y)));
    }
    [...activeRel]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24)
      .forEach(([n]) => {
        const x = this.sx(n.x);
        const y = this.sy(n.y);
        if (x >= 0 && x <= this.W && y >= 0 && y <= this.H) return;
        const dx = x - ax;
        const dy = y - ay;
        const tx = dx > 0 ? (this.W - m - ax) / dx : dx < 0 ? (m - ax) / dx : 9;
        const ty = dy > 0 ? (this.H - m - ay) / dy : dy < 0 ? (m - ay) / dy : 9;
        const tt = Math.min(tx, ty, 1);
        const px = ax + dx * tt;
        const py = ay + dy * tt;
        const near = this.markers.find((k) => Math.hypot(k.x - px, k.y - py) < 70);
        if (near) near.more.push(n);
        else this.markers.push({ x: px, y: py, n, more: [], ang: Math.atan2(dy, dx) });
      });
    const ctx = this.ctx;
    for (const k of this.markers) {
      ctx.beginPath();
      ctx.moveTo(k.x + Math.cos(k.ang) * 28, k.y + Math.sin(k.ang) * 28);
      ctx.lineTo(k.x + Math.cos(k.ang + 0.4) * 18, k.y + Math.sin(k.ang + 0.4) * 18);
      ctx.lineTo(k.x + Math.cos(k.ang - 0.4) * 18, k.y + Math.sin(k.ang - 0.4) * 18);
      ctx.closePath();
      ctx.fillStyle = this.T.accent;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(k.x, k.y, 19, 0, TAU);
      ctx.fillStyle = this.T.bg;
      ctx.fill();
      ctx.strokeStyle = this.T.accent;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
      this.drawFace(k.n, k.x, k.y, 12, 1, this.T.accent, -1);
      if (this.labelsHidden) continue;
      this.boxes.push({ x: k.x, y: k.y, w: 40, h: 40 });
      const s = shortText(k.n.label, 12) + (k.more.length ? ' +' + k.more.length : '');
      ctx.font = '600 10.5px system-ui,sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const w = ctx.measureText(s).width;
      const side: [number, number] =
        k.y <= m + 1 ? [k.x, k.y + 29] : k.y >= this.H - m - 1 ? [k.x, k.y - 29] : k.x <= m + 1 ? [k.x + 25 + w / 2, k.y] : [k.x - 25 - w / 2, k.y];
      if (side[0] - w / 2 > 4 && side[0] + w / 2 < this.W - 4 && !this.clash(side[0], side[1], w, 12, true)) {
        this.boxes.push({ x: side[0], y: side[1], w, h: 13 });
        this.halo(s, side[0], side[1], this.T.text, 0.9);
      }
    }
  }

  private mm() {
    const small = this.W < 500;
    const ar = (this.box.x1 - this.box.x0) / Math.max(1, this.box.y1 - this.box.y0);
    const w = small ? Math.round(90 * Math.min(1, ar)) : 164;
    const h = small ? Math.round(90 * Math.min(1, 1 / ar)) : 116;
    const k = Math.min((w - 10) / Math.max(1, this.box.x1 - this.box.x0), (h - 10) / Math.max(1, this.box.y1 - this.box.y0));
    return { x: 10, y: this.H - h - 10 - this.getCover(), w, h, k, cx: (this.box.x0 + this.box.x1) / 2, cy: (this.box.y0 + this.box.y1) / 2 };
  }

  private drawMiniMap(activeRel: Map<TNode, number>) {
    const ctx = this.ctx;
    const b = this.mm();
    const X = (x: number) => b.x + b.w / 2 + (x - b.cx) * b.k;
    const Y = (y: number) => b.y + b.h / 2 + (y - b.cy) * b.k;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(b.x, b.y, b.w, b.h, 9);
    ctx.fillStyle = this.T.bg;
    ctx.fill();
    ctx.strokeStyle = this.T.faint;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.clip();
    if (!this.force.settling) {
      ctx.setTransform(this.dpr * b.k, 0, 0, this.dpr * b.k, this.dpr * (b.x + b.w / 2 - b.cx * b.k), this.dpr * (b.y + b.h / 2 - b.cy * b.k));
      this.drawShapes(0, true, null);
      this.inScreen();
    }
    const anyAct = this.sel.length > 0 || !!this.hover || this.hoverG >= 0;
    for (const n of this.state.nodes) {
      const on = anyAct && (activeRel.has(n) || this.isSelectedNode(n) || n === this.hover);
      if (!on && n.s < 0.25 && !n.isFocal) continue;
      ctx.fillStyle = n.isFocal ? this.T.text : on ? this.T.accent : this.T.dim;
      ctx.globalAlpha = on || n.isFocal ? 1 : anyAct ? 0.25 : 0.72;
      const s = this.isSelectedNode(n) || n === this.hover || n.isFocal ? 4 : on ? 2.6 : 1.6;
      ctx.fillRect(X(n.x) - s / 2, Y(n.y) - s / 2, s, s);
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = this.T.text;
    ctx.lineWidth = 1.3;
    const x0 = Math.max(b.x + 1.5, X(this.wx(0)));
    const y0 = Math.max(b.y + 1.5, Y(this.wy(0)));
    const x1 = Math.min(b.x + b.w - 1.5, X(this.wx(this.W)));
    const y1 = Math.min(b.y + b.h - 1.5, Y(this.wy(this.H)));
    ctx.strokeRect(x0, y0, Math.max(3, x1 - x0), Math.max(3, y1 - y0));
    ctx.restore();
  }

  private hit(px: number, py: number): { marker?: EdgeMarker; mini?: true; n?: TNode; gs?: TPlace[] } | null {
    for (const k of this.markers) if (Math.hypot(k.x - px, k.y - py) < 17) return { marker: k };
    if (this.tw.mini) {
      const b = this.mm();
      if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return { mini: true };
    }
    let best: TNode | null = null;
    for (const n of this.state.nodes) {
      const d = Math.hypot(this.sx(n.x) - px, this.sy(n.y) - py);
      const r = Math.max(6, this.rs(n)) + 3;
      if (d < r && (!best || n.s > best.s)) best = n;
    }
    if (best) return { n: best };
    for (const l of this.labelsHit) if (px >= l.x0 && px <= l.x1 && py >= l.y0 && py <= l.y1) return { gs: [this.state.places[l.g]] };
    const x = this.wx(px);
    const y = this.wy(py);
    const gs = [...this.vis].filter((gr) => inPlaceBlob(gr, x, y)).sort((a, b) => a.members.length - b.members.length);
    return gs.length ? { gs } : null;
  }

  private miniGo(px: number, py: number) {
    const b = this.mm();
    this.fly(b.cx + (px - b.x - b.w / 2) / b.k, b.cy + (py - b.y - b.h / 2) / b.k);
  }

  private local(e: MouseEvent | PointerEvent | WheelEvent) {
    const b = this.cv.getBoundingClientRect();
    return { x: e.clientX - b.left, y: e.clientY - b.top };
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button === 1) {
      // Middle-click opens a person's profile without triggering browser autoscroll.
      e.preventDefault();
      const p = this.local(e);
      const h = this.hit(p.x, p.y);
      if (h?.n && !h.n.you) this.cb.onOpenProfile?.(h.n);
      return;
    }
    this.cv.setPointerCapture(e.pointerId);
    const p = this.local(e);
    this.pts.set(e.pointerId, p);
    this.moved = 0;
    const h = this.hit(p.x, p.y);
    this.onMini = !!h?.mini;
    if (this.onMini) this.miniGo(p.x, p.y);
    this.held = this.pts.size === 1 && h?.n && !h.n.isFocal ? h.n : null;
    if (this.pts.size === 2) {
      const [a, b] = [...this.pts.values()];
      this.pinch = Math.hypot(a.x - b.x, a.y - b.y);
      this.mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.held = null;
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    const p = this.local(e);
    const was = this.pts.get(e.pointerId);
    if (!was) {
      const h = this.hit(p.x, p.y);
      const n = h?.n ?? h?.marker?.n ?? null;
      const g = h?.gs ? h.gs[0].q : -1;
      if (n !== this.hover || g !== this.hoverG) {
        this.hover = n;
        this.hoverG = g;
        this.dirty = true;
        this.cb.onHover(n, g);
      }
      this.cv.style.cursor = h ? 'pointer' : 'grab';
      return;
    }
    if (this.onMini) return this.miniGo(p.x, p.y);
    if (this.pts.size === 2) {
      this.pts.set(e.pointerId, p);
      const [a, b] = [...this.pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (this.mid) this.panBy(m.x - this.mid.x, m.y - this.mid.y);
      if (this.pinch) this.zoomAt(d / this.pinch, m.x, m.y, false);
      this.pinch = d;
      this.mid = m;
      this.moved = 99;
      return;
    }
    this.moved += Math.abs(p.x - was.x) + Math.abs(p.y - was.y);
    this.pts.set(e.pointerId, p);
    if (this.moved <= 4) return;
    this.cv.style.cursor = 'grabbing';
    if (this.held) {
      this.held.held = true;
      this.held.x = this.wx(p.x);
      this.held.y = this.wy(p.y);
      this.force.heat(0.28);
      this.stale = true;
      this.dirty = true;
      return;
    }
    this.panBy(p.x - was.x, p.y - was.y);
  };

  private onPointerUp = (e: PointerEvent) => {
    if (!this.pts.has(e.pointerId)) return;
    this.pts.delete(e.pointerId);
    this.pinch = 0;
    this.mid = null;
    this.cv.style.cursor = 'grab';
    if (this.held) {
      this.held.held = false;
      this.held = null;
    }
    if (this.onMini) {
      this.onMini = false;
      return;
    }
    if (this.moved > 4 || e.type !== 'pointerup') return;
    const p = this.local(e);
    const h = this.hit(p.x, p.y);
    if ((e.metaKey || e.ctrlKey) && h?.n && !h.n.you && this.cb.onOpenProfile) {
      this.cb.onOpenProfile(h.n);
      return;
    }
    const add = e.shiftKey || e.ctrlKey || e.metaKey;
    if (h?.marker) {
      const k = h.marker;
      if (k.more.length) this.fitTo([k.n, ...k.more], 80);
      else this.fly(k.n.x, k.n.y, Math.max(this.camT.k, 0.9));
    } else if (h?.n) {
      this.cb.onClickItem({ kind: 'person', n: h.n }, add);
    } else if (h?.gs) {
      const s1 = this.sel.length === 1 ? this.sel[0] : null;
      const at = s1?.kind === 'place' ? h.gs.findIndex((x) => x.q === s1.g) : -1;
      const nextG = h.gs[(at + 1) % h.gs.length].q;
      if (!add && at === h.gs.length - 1 && h.gs.length === 1) this.cb.onClickItem(null, false);
      else this.cb.onClickItem({ kind: 'place', g: nextG }, add);
    } else {
      this.cb.onClickItem(null, add);
    }
  };

  private onPointerLeave = () => {
    if (this.hover || this.hoverG >= 0) {
      this.hover = null;
      this.hoverG = -1;
      this.dirty = true;
      this.cb.onHover(null, -1);
    }
  };

  private onDblClick = (e: MouseEvent) => {
    const p = this.local(e);
    const h = this.hit(p.x, p.y);
    if (h?.n) this.cb.onDoubleClickPerson(h.n);
    else if (h?.gs) this.fitTo(h.gs[0].inside.map((m) => m.n), 100);
    else if (!h) this.zoomAt(1.8, p.x, p.y);
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const p = this.local(e);
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.H : 1;
    const dy = e.deltaY * unit;
    const dx = e.deltaX * unit;
    if (e.ctrlKey) return this.zoomAt(Math.exp(-dy / 100), p.x, p.y, false);
    const touchpad = e.deltaMode === 0 && (dx !== 0 || Math.abs(dy) < 40 || !Number.isInteger(dy));
    if (this.tw.wheel === 'pan' || (this.tw.wheel === 'auto' && touchpad)) this.panBy(-dx, -dy);
    else this.zoomAt(Math.exp(-dy * 0.0015), p.x, p.y, !touchpad);
  };

  private onKeyDown = (e: KeyboardEvent) => {
    const step = 80;
    if (e.key === '+' || e.key === '=') this.zoomAt(1.3);
    else if (e.key === '-') this.zoomAt(1 / 1.3);
    else if (e.key === '0') this.fitToggle();
    else if (e.key === 'f') this.fitTies();
    else if (e.key === 'v') {
      const ps = this.sel.filter((s): s is { kind: 'person'; n: TNode } => s.kind === 'person').map((s) => s.n);
      if (ps.length) this.cb.onDoubleClickPerson(ps[0]);
      else if (this.hover) this.cb.onDoubleClickPerson(this.hover);
    } else if (e.key === 'p' || e.key === 'P') {
      const target =
        (this.sel.length === 1 && this.sel[0].kind === 'person' ? this.sel[0].n : null) ?? this.hover;
      if (target && !target.you) this.cb.onOpenProfile?.(target);
    } else if (e.key === 'i' || e.key === 'I') {
      this.cb.onToggleAside?.();
    } else if (e.key === 'y') this.cb.onDoubleClickPerson(this.state.nodes[0]);
    else if (e.key === 'Escape' && !this.labelsHidden) this.cb.onClickItem(null, false);
    else if (e.key === 'ArrowLeft') this.fly(this.camT.x - step / this.cam.k, this.camT.y);
    else if (e.key === 'ArrowRight') this.fly(this.camT.x + step / this.cam.k, this.camT.y);
    else if (e.key === 'ArrowUp') this.fly(this.camT.x, this.camT.y - step / this.cam.k);
    else if (e.key === 'ArrowDown') this.fly(this.camT.x, this.camT.y + step / this.cam.k);
    else return;
    e.preventDefault();
  };

  private bindEvents() {
    this.cv.addEventListener('pointerdown', this.onPointerDown);
    this.cv.addEventListener('pointermove', this.onPointerMove);
    this.cv.addEventListener('pointerup', this.onPointerUp);
    this.cv.addEventListener('pointercancel', this.onPointerUp);
    this.cv.addEventListener('pointerleave', this.onPointerLeave);
    this.cv.addEventListener('dblclick', this.onDblClick);
    this.cv.addEventListener('wheel', this.onWheel, { passive: false });
    this.cv.addEventListener('keydown', this.onKeyDown);
  }

  private unbindEvents() {
    this.cv.removeEventListener('pointerdown', this.onPointerDown);
    this.cv.removeEventListener('pointermove', this.onPointerMove);
    this.cv.removeEventListener('pointerup', this.onPointerUp);
    this.cv.removeEventListener('pointercancel', this.onPointerUp);
    this.cv.removeEventListener('pointerleave', this.onPointerLeave);
    this.cv.removeEventListener('dblclick', this.onDblClick);
    this.cv.removeEventListener('wheel', this.onWheel);
    this.cv.removeEventListener('keydown', this.onKeyDown);
  }
}
