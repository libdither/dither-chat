/**
 * Shared attention time graph model (docs/people-graph.md "Shared attention time"):
 * builds a perspective-independent weighted graph from GET /api/graph + GET /api/graph/time where every channel
 * shares one physical unit (minutes of shared attention), computes reciprocal mutual minutes and symmetric time-share
 * overlap, runs time-budget Personalized PageRank from any person or multi-selection, and ranks direct + 2-hop ties.
 */
import type * as P from '@dither-chat/protocol';

const NK = 4; // 0 direct sessions, 1 group co-presence, 2 explicit responses, 3 voice calls
export const SHARE_PRIOR = 10; // 10-minute Laplace prior for time-share percentages
const MAX_IN = 3; // a person shapes at most this many place contours (their top places)
const RECIP_EPS = 1.0; // 1-minute floor for geometric mean reciprocity

export const TIME_CHANNELS = [
  { label: 'Direct chat sessions', short: 'direct' },
  { label: 'Group/thread co-presence', short: 'group chat' },
  { label: 'Replies, reactions & mentions', short: 'responses' },
  { label: 'Voice calls together', short: 'voice' },
] as const;

export const SEL_COLORS = ['#b79cf6', '#38bdf8', '#fb923c', '#34d399', '#f472b6', '#facc15'] as const;

export interface TimeSettings {
  metric: 'time' | 'share';
  mutual: boolean;
  hops: number;
  w: [number, number, number, number];
  when: 0 | 1 | 2; // 0 all time, 1 1-year half-life, 2 2-month half-life
  sminK: number;
  lines: 'strong' | 'picked' | 'all';
  many: number;
  carve: boolean;
  edge: boolean;
  mini: boolean;
  wheel: 'auto' | 'zoom' | 'pan';
  pull: number;
  you: number;
}

export const DEFAULT_SETTINGS: TimeSettings = {
  metric: 'time',
  mutual: true,
  hops: 0.25,
  w: [1, 1, 1, 1],
  when: 1,
  sminK: 28,
  lines: 'strong',
  many: 20,
  carve: true,
  edge: true,
  mini: true,
  wheel: 'auto',
  pull: 2.35,
  you: 1.75,
};

export interface GraphFilters {
  place: number | null;
  groups: boolean;
  spaces: boolean;
}

export const DEFAULT_GRAPH_FILTERS: GraphFilters = { place: null, groups: true, spaces: true };

/** Apply a partial GraphFilters update, clearing any selected `place` that is no longer compatible with `groups`/`spaces`. */
export function patchGraphFilters(
  current: GraphFilters,
  patch: Partial<GraphFilters>,
  places: readonly Pick<TPlace, 'kind'>[],
): GraphFilters {
  const next: GraphFilters = { ...current, ...patch };
  if (next.place !== null) {
    const pl = places[next.place];
    if (!pl || pl.kind === 'dm' || (pl.kind === 'group' && !next.groups) || (pl.kind === 'space' && !next.spaces)) {
      next.place = null;
    }
  }
  return next;
}

/** How many secondary filters (inside the Filters popover) differ from the defaults. */
export function activePopoverFilterCount(f: GraphFilters, offPlaceCount = 0): number {
  let n = offPlaceCount;
  if (f.place !== null) n++;
  if (!f.groups) n++;
  if (!f.spaces) n++;
  return n;
}

/** Whether any filter (platform or popover) differs from the defaults. */
export function hasActiveFilters(filterNets: ReadonlySet<string>, f: GraphFilters, offPlaceCount = 0): boolean {
  return filterNets.size > 0 || activePopoverFilterCount(f, offPlaceCount) > 0;
}

function isByFiltered(state: TimeGraphState, q: number, filterNets: ReadonlySet<string>, f: GraphFilters): boolean {
  if (q < 0) return f.place !== null || filterNets.size > 0;
  const pl = state.places[q];
  if (!pl || !pl.on) return true;
  if (f.place !== null && q !== f.place) return true;
  if (!f.groups && pl.kind === 'group') return true;
  if (!f.spaces && pl.kind === 'space') return true;
  if (filterNets.size > 0 && (!pl.net || !filterNets.has(pl.net))) return true;
  return false;
}

/**
 * Compute widened filters so a hidden or POV-disconnected person/place becomes active, plus a plain summary of what changed.
 */
export function widenFiltersForReveal(
  state: TimeGraphState,
  filterNets: ReadonlySet<string>,
  f: GraphFilters,
  item: SelItem,
): { changed: boolean; nextNets: Set<string>; nextFilters: GraphFilters; enablePlaces: number[]; reason: string } {
  const nextNets = new Set(filterNets);
  const nextFilters: GraphFilters = { ...f };
  const enablePlaces: number[] = [];
  const changes: string[] = [];

  if (item.kind === 'place') {
    const pl = state.places[item.g];
    if (!pl) return { changed: false, nextNets, nextFilters, enablePlaces, reason: '' };
    if (!pl.on) {
      enablePlaces.push(pl.q);
      changes.push(`re-enabled ${pl.name}`);
    }
    if (filterNets.size > 0 && (!pl.net || !filterNets.has(pl.net))) {
      nextNets.clear();
      changes.push('cleared platform filter');
    }
    if (f.place !== null && f.place !== pl.q) {
      nextFilters.place = null;
      changes.push('cleared server/group filter');
    }
    if (!f.groups && pl.kind === 'group') {
      nextFilters.groups = true;
      changes.push('enabled groups');
    }
    if (!f.spaces && pl.kind === 'space') {
      nextFilters.spaces = true;
      changes.push('enabled servers');
    }
    const reason = changes.length ? `Adjusted filters (${changes.join(', ')}) to show this place.` : '';
    return { changed: changes.length > 0, nextNets, nextFilters, enablePlaces, reason };
  }

  const n = item.n;
  const offCount = state.places.reduce((c, pl) => c + (!pl.on && !pl.isDM ? 1 : 0), 0);
  const visibleFromPov = n.isFocal || (n.totMin > 0 && (n.rank >= 0 || n.indirectRank >= 0));
  if (visibleFromPov || !hasActiveFilters(filterNets, f, offCount)) {
    return { changed: false, nextNets, nextFilters, enablePlaces, reason: '' };
  }

  // Check if any active filter hides pairs involving this person or the active perspective center(s).
  const disabledPlaces = new Set<number>();
  let hasPair = false;
  let hasFiltered = false;
  for (const e of state.pairs) {
    const touchesPerson = e.a === n || e.b === n;
    const touchesPov = state.povSet.has(e.a) || state.povSet.has(e.b);
    if (touchesPerson) hasPair = true;
    if (!touchesPerson && !touchesPov) continue;
    for (const b of e.by) {
      if (b.q >= 0 && state.places[b.q] && !state.places[b.q].on) disabledPlaces.add(b.q);
      if (!hasFiltered && isByFiltered(state, b.q, filterNets, f)) hasFiltered = true;
    }
  }
  if (!hasPair || !hasFiltered) return { changed: false, nextNets, nextFilters, enablePlaces, reason: '' };

  if (filterNets.size > 0) {
    nextNets.clear();
    changes.push('cleared platform filter');
  }
  if (f.place !== null || !f.groups || !f.spaces) {
    nextFilters.place = null;
    nextFilters.groups = true;
    nextFilters.spaces = true;
    changes.push('cleared restrictive filters');
  }
  if (disabledPlaces.size > 0) {
    for (const q of disabledPlaces) enablePlaces.push(q);
    changes.push(`re-enabled ${disabledPlaces.size} excluded ${disabledPlaces.size === 1 ? 'place' : 'places'}`);
  }
  const reason = changes.length ? `Adjusted filters (${changes.join(', ')}) to show this person.` : '';
  return { changed: changes.length > 0, nextNets, nextFilters, enablePlaces, reason };
}

type FinderAction =
  | { type: 'move'; index: number }
  | { type: 'pick'; index: number }
  | { type: 'close' }
  | { type: 'open' }
  | null;

/** Combobox keyboard reducer for the People Graph Finder. */
export function finderKeyAction(key: string, open: boolean, active: number, count: number, hasQuery: boolean): FinderAction {
  // escape: pure reducer returning an action; Finder's onKeyDown in GraphView.tsx calls e.preventDefault().
  if (key === 'Escape') return open ? { type: 'close' } : null;
  if (!hasQuery) return null;
  if (key === 'ArrowDown') {
    if (!open) return { type: 'open' };
    return count > 0 ? { type: 'move', index: (active + 1) % count } : null;
  }
  if (key === 'ArrowUp') {
    if (!open) return { type: 'open' };
    return count > 0 ? { type: 'move', index: (active - 1 + count) % count } : null;
  }
  if (key === 'Enter' && open && count > 0) {
    return { type: 'pick', index: Math.min(Math.max(active, 0), count - 1) };
  }
  return null;
}

export interface TPlaceMem {
  q: number;
  x: number;
  w: number;
}

export interface TAdj {
  n: TNode;
  e: TPair;
  w: number;
  mins: number;
  share: number;
  myShare: number;
}

export interface TNode {
  i: number;
  id: string;
  identity?: true;
  you?: true;
  name: string;
  label: string;
  ini: string;
  net: string;
  nets: string[];
  pic?: string;
  dm: number[];
  // layout & force state
  x: number;
  y: number;
  vx: number;
  vy: number;
  held?: boolean;
  // computed closeness state
  adj: TAdj[];
  totMin: number;
  rawTotMin: number;
  pw: Map<number, number>;
  netW: Map<string, number>;
  mem: TPlaceMem[];
  gs: Set<number>;
  deg: number;
  top: number;
  kme: number;
  // active perspective state
  isFocal: boolean;
  povDirect: number;
  povPPR: number;
  povScore: number;
  povSharedCount: number;
  rank: number;
  indirectRank: number;
  s: number;
  r: number;
  kr: number;
}

export interface TPlaceMember {
  n: TNode;
  x: number;
  w: number;
}

export interface TPlace {
  q: number;
  id: string;
  name: string;
  label: string;
  kind: 'space' | 'group' | 'dm';
  isDM: boolean;
  unnamed?: boolean;
  net: string;
  total?: number;
  pic?: string;
  on: boolean;
  hue: number;
  rank: number;
  ang: number;
  mass: number;
  totMin: number;
  you: number;
  focalAct: number;
  close: number;
  rad: number;
  members: TPlaceMember[];
  all: { n: TNode; x: number }[];
  set: Set<TNode>;
  allSet: Set<TNode>;
  twins: TPlace[];
  twinOf: TPlace | null;
  // cached blob geometry
  cx: number;
  cy: number;
  lx: number;
  ly: number;
  top: number;
  bot: number;
  mainRad: number;
  solid: boolean;
  inside: TPlaceMember[];
  strays: TPlaceMember[];
  wrapped: number;
  stamp: number;
  field: { x0: number; y0: number; x1: number; y1: number; cols: number; rows: number; f: Float32Array } | null;
  path: Path2D | null;
  loops: [number, number][][];
}

export interface TPair {
  a: TNode;
  b: TNode;
  by: { q: number; c: Float32Array }[];
  mo: number;
  ab: number;
  rawMin: number;
  mins: number;
  bal: number;
  fa: number;
  fb: number;
  share: number;
  w: number;
  pw: [number, number][];
  nets: Set<string>;
  lay: boolean;
  ka: number;
  kb: number;
  k: number;
}

export type SelItem = { kind: 'person'; n: TNode } | { kind: 'place'; g: number };

export interface BridgeEdge {
  a: TNode;
  b: TNode;
  col: string;
  t: number;
  shared: boolean;
  betweenSel?: boolean;
  tie?: TAdj;
}

interface SingleWeb {
  rel: Map<TNode, number>;
  strong: Set<TNode>;
  nameSet: Set<TNode>;
  cross: { e: TPair; x: number }[];
}

interface MultiWeb {
  rel: Map<TNode, number>;
  relOwner: Map<TNode, { owners: number[]; directAll: boolean }>;
  strong: Set<TNode>;
  nameSet: Set<TNode>;
  bridgeEdges: BridgeEdge[];
}

export interface TimeGraphState {
  nodes: TNode[];
  places: TPlace[];
  pairs: TPair[];
  allNets: string[];
  povNodes: TNode[];
  povSet: Set<TNode>;
  ranked: TNode[];
  indirectRanked: TNode[];
  nFocal: number;
  RIN: number;
  backbone: TPair[];
  byMass: TPlace[];
  byDraw: TNode[];
  pprCache: Map<string, Float64Array>;
}

const HUES = [205, 268, 165, 322, 38, 140, 292, 186, 14, 232, 345, 88, 55, 250];
const isIdish = (s: string | null | undefined) => !s || s === 'Unnamed group' || /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(s) || /^\d{12,}$/.test(s);
const firstAlnum = (w: string) => Array.from(w).find((c) => /[\p{L}\p{N}]/u.test(c)) ?? '';
const initials = (s: string) => {
  const w = s.trim().split(/\s+/).filter(firstAlnum);
  return ((w.length ? firstAlnum(w[0]) : '•') + (w.length > 1 ? firstAlnum(w[w.length - 1]) : '')).toUpperCase();
};
const plainName = (s: string) => {
  const t = String(s || '')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length < 4 || /\p{Extended_Pictographic}\uFE0F?[\p{L}\p{N}]/u.test(String(s || '')) ? String(s || '') : t;
};
export const shortText = (s: string, n = 28) => {
  const c = Array.from(String(s ?? ''));
  return c.length > n ? c.slice(0, n - 2).join('').trimEnd() + '…' : String(s ?? '');
};
export const fmtMin = (m: number) => {
  if (!(m > 0.05)) return '<1m';
  if (m < 1) return Math.round(m * 60) + 's';
  if (m < 60) return (m < 10 ? m.toFixed(1).replace(/\.0$/, '') : Math.round(m)) + 'm';
  const h = m / 60;
  return (h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h).toLocaleString('en')) + 'h';
};
export const fmtPct = (p: number) => {
  const v = p * 100;
  if (v < 0.05) return '<0.1%';
  if (v < 1) return v.toFixed(1) + '%';
  if (v < 10) return v.toFixed(1).replace(/\.0$/, '') + '%';
  return Math.round(v) + '%';
};
export const byRank = (k: number) => Math.max(0.14, 1 / Math.sqrt(k + 1));

function makeNode(i: number, init: { id: string; name: string; ini: string; you?: true; identity?: true; net: string; nets: string[]; pic?: string; dm: number[] }): TNode {
  return {
    i,
    ...init,
    label: plainName(init.name),
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    adj: [],
    totMin: 0,
    rawTotMin: 0,
    pw: new Map(),
    netW: new Map(),
    mem: [],
    gs: new Set(),
    deg: 0,
    top: 0,
    kme: 0,
    isFocal: !!init.you,
    povDirect: 0,
    povPPR: 0,
    povScore: 0,
    povSharedCount: 0,
    rank: -1,
    indirectRank: -1,
    s: init.you ? 1 : 0,
    r: init.you ? 26 : 2.2,
    kr: init.you ? 68 : 22,
  };
}

function makePlace(q: number, p: P.GraphTimePlace, graphPlace?: P.GraphPlace): TPlace {
  const rawName = p.kind === 'dm' ? p.name || 'Direct chat' : isIdish(p.name) ? '' : p.name!;
  return {
    q,
    id: p.id,
    name: rawName,
    label: plainName(rawName),
    kind: p.kind,
    isDM: p.kind === 'dm',
    net: String(p.network || '').toLowerCase(),
    total: p.total ?? graphPlace?.total,
    pic: p.pic ?? graphPlace?.pic,
    on: true,
    hue: 210,
    rank: q,
    ang: 0,
    mass: 0,
    totMin: 0,
    you: 0,
    focalAct: 0,
    close: 0,
    rad: 30,
    members: [],
    all: [],
    set: new Set(),
    allSet: new Set(),
    twins: [],
    twinOf: null,
    cx: 0,
    cy: 0,
    lx: 0,
    ly: 0,
    top: 0,
    bot: 0,
    mainRad: 30,
    solid: false,
    inside: [],
    strays: [],
    wrapped: 0,
    stamp: -1,
    field: null,
    path: null,
    loops: [],
  };
}

/**
 * Build the graph state from `/api/graph/time` (using its inline `me` / `peopleMeta` / place icons when present,
 * or falling back to a separate `/api/graph` payload for older responses and unit tests).
 */
export function buildTimeGraph(graph: P.PeopleGraph | null, time: P.GraphTime): TimeGraphState {
  const gPerson = new Map((time.peopleMeta ?? graph?.people ?? []).map((p) => [p.id, p]));
  const gPlace = new Map((graph?.places ?? []).map((p) => [p.id, p]));
  const me = time.me ?? graph?.me;
  const allMeNets = new Set<string>();

  const nodes: TNode[] = [
    makeNode(0, {
      id: 'me',
      name: me?.name || 'You',
      ini: 'You',
      you: true,
      net: '',
      nets: [],
      pic: me?.pic,
      dm: [],
    }),
  ];

  // Index 0 in time.people is 'me'; indices 1..N are graph person/identity keys.
  for (let i = 1; i < time.people.length; i++) {
    const id = time.people[i];
    const gp = gPerson.get(id);
    const nets = (gp?.networks ?? []).map((n) => String(n).toLowerCase());
    const name = gp?.name && !isIdish(gp.name) ? gp.name : gp ? `Someone on ${gp.networks[0] ?? 'chat'}` : 'Someone';
    nodes.push(
      makeNode(i, {
        id,
        identity: gp?.identity,
        name,
        ini: initials(name),
        net: nets[0] ?? '',
        nets,
        pic: gp?.pic,
        dm: gp?.dm ?? [],
      }),
    );
  }

  const places: TPlace[] = time.places.map((p, q) => {
    const net = String(p.network || '').toLowerCase();
    if (net) allMeNets.add(net);
    return makePlace(q, p, gPlace.get(p.id));
  });
  nodes[0].nets = [...allMeNets];

  const pairs: TPair[] = [];
  const P = time.pairs;
  const stride = 1 + NK * 3;
  for (let k = 0; k < P.length; ) {
    const a = nodes[P[k]];
    const b = nodes[P[k + 1]];
    const mo = P[k + 2];
    const ab = P[k + 3];
    const n = P[k + 4];
    k += 5;
    const by: { q: number; c: Float32Array }[] = [];
    for (let j = 0; j < n; j++, k += stride) {
      const c = new Float32Array(NK * 3);
      for (let x = 0; x < NK * 3; x++) c[x] = P[k + 1 + x] / 10;
      by.push({ q: P[k], c });
    }
    if (a && b && a !== b) {
      pairs.push({ a, b, by, mo, ab, rawMin: 0, mins: 0, bal: 1, fa: 0, fb: 0, share: 0, w: 0, pw: [], nets: new Set(), lay: false, ka: 0, kb: 0, k: 0 });
    }
  }

  // Platform list ordered by place count + people presence
  const netCount = new Map<string, number>();
  for (const pl of places) if (pl.net) netCount.set(pl.net, (netCount.get(pl.net) ?? 0) + 1);
  for (const n of nodes) for (const net of n.nets) if (net) netCount.set(net, (netCount.get(net) ?? 0) + 0.01);
  const allNets = [...netCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .slice(0, 7);

  return {
    nodes,
    places,
    pairs,
    allNets,
    povNodes: [nodes[0]],
    povSet: new Set([nodes[0]]),
    ranked: [],
    indirectRanked: [],
    nFocal: 1,
    RIN: 520,
    backbone: [],
    byMass: [],
    byDraw: [],
    pprCache: new Map(),
  };
}

function pprFor(state: TimeGraphState, seedMap: Map<number, number>, beta: number): Float64Array {
  const N = state.nodes.length;
  const s = new Float64Array(N);
  let sum = 0;
  for (const [idx, val] of seedMap) {
    s[idx] += val;
    sum += val;
  }
  if (!(sum > 0)) return s;
  for (let i = 0; i < N; i++) s[i] /= sum;
  if (!(beta > 0.001)) {
    const out = new Float64Array(N);
    for (let u = 0; u < N; u++) {
      if (!(s[u] > 0)) continue;
      out[u] += s[u];
      const denom = state.nodes[u].totMin + SHARE_PRIOR;
      for (const x of state.nodes[u].adj) out[x.n.i] += s[u] * (x.mins / denom);
    }
    return out;
  }
  const pi = new Float64Array(s);
  const nxt = new Float64Array(N);
  for (let it = 0; it < 14; it++) {
    for (let i = 0; i < N; i++) nxt[i] = (1 - beta) * s[i];
    for (let u = 0; u < N; u++) {
      const pu = pi[u];
      if (pu < 1e-11) continue;
      const denom = state.nodes[u].totMin + SHARE_PRIOR;
      const list = state.nodes[u].adj;
      for (let j = 0; j < list.length; j++) {
        const x = list[j];
        nxt[x.n.i] += beta * pu * (x.mins / denom);
      }
    }
    pi.set(nxt);
  }
  return pi;
}

function pprItem(state: TimeGraphState, item: SelItem, hops: number): Float64Array {
  const key = (item.kind === 'person' ? 'p:' + item.n.i : 'g:' + item.g) + ':' + hops;
  const hit = state.pprCache.get(key);
  if (hit) return hit;
  const seeds = new Map<number, number>();
  if (item.kind === 'person') seeds.set(item.n.i, 1);
  else {
    const gr = state.places[item.g];
    if (gr) for (const m of gr.all) seeds.set(m.n.i, m.x);
  }
  const v = pprFor(state, seeds, Math.max(0.2, hops));
  state.pprCache.set(key, v);
  return v;
}

export function assignPlaceColors(state: TimeGraphState) {
  const done: TPlace[] = [];
  for (const pl of state.byMass) {
    if (pl.members.length < 3) {
      pl.hue = HUES[pl.rank % HUES.length];
      continue;
    }
    let best = HUES[0];
    let bd = -1e9;
    for (let k = 0; k < HUES.length; k++) {
      const h = HUES[(k + pl.rank) % HUES.length];
      let d = 0;
      for (const o of done) {
        let both = 0;
        if (o.set.size < 400) for (const n of pl.set) if (o.set.has(n)) both++;
        if (!both) continue;
        const far = Math.abs(((h - o.hue + 540) % 360) - 180);
        d += Math.min(70, far) - (o.hue === h ? 120 : 0);
      }
      if (d > bd) {
        bd = d;
        best = h;
      }
    }
    pl.hue = best;
    done.push(pl);
  }
}

export function weighTimeGraph(
  state: TimeGraphState,
  tw: TimeSettings,
  filterNets: ReadonlySet<string>,
  selMode: 'shared' | 'union' = 'shared',
  graphFilters: GraphFilters = DEFAULT_GRAPH_FILTERS,
) {
  const off = tw.when * NK;
  state.pprCache.clear();
  for (const n of state.nodes) {
    n.adj = [];
    n.totMin = 0;
    n.rawTotMin = 0;
    n.pw = new Map();
    n.netW = new Map();
    n.deg = 0;
  }

  for (const e of state.pairs) {
    let rawMin = 0;
    e.pw = [];
    e.lay = false;
    e.k = 0;
    e.nets = new Set();
    for (const b of e.by) {
      if (b.q >= 0) {
        const pl = state.places[b.q];
        if (!pl?.on) continue;
        if (graphFilters.place !== null && b.q !== graphFilters.place) continue;
        if (!graphFilters.groups && pl.kind === 'group') continue;
        if (!graphFilters.spaces && pl.kind === 'space') continue;
        if (filterNets.size && (!pl.net || !filterNets.has(pl.net))) continue;
      } else if (graphFilters.place !== null || filterNets.size) continue;
      let m = 0;
      for (let k = 0; k < NK; k++) m += tw.w[k] * b.c[off + k];
      if (!(m > 0)) continue;
      rawMin += m;
      e.pw.push([b.q, m]);
      if (b.q >= 0 && state.places[b.q]?.net) e.nets.add(state.places[b.q].net);
    }
    e.rawMin = rawMin;
    if (!(rawMin > 0)) {
      e.mins = 0;
      e.w = 0;
      continue;
    }
    e.pw.sort((p, q) => q[1] - p[1]);
    const p = Math.max(0, Math.min(1, e.ab / 100));
    const tab = rawMin * p;
    const tba = rawMin * (1 - p);
    e.bal = 2 * Math.sqrt(p * (1 - p));
    e.mins = tw.mutual ? Math.max(0.05, 2 * (Math.sqrt((tab + RECIP_EPS) * (tba + RECIP_EPS)) - RECIP_EPS)) : rawMin;
    e.a.totMin += e.mins;
    e.b.totMin += e.mins;
    e.a.rawTotMin += rawMin;
    e.b.rawTotMin += rawMin;
    for (const [q, m] of e.pw) {
      if (q >= 0 && !state.places[q].isDM) {
        e.a.pw.set(q, (e.a.pw.get(q) ?? 0) + m);
        e.b.pw.set(q, (e.b.pw.get(q) ?? 0) + m);
      }
      const net = q >= 0 ? state.places[q].net : '';
      if (net) {
        e.a.netW.set(net, (e.a.netW.get(net) ?? 0) + m);
        e.b.netW.set(net, (e.b.netW.get(net) ?? 0) + m);
      }
    }
  }

  for (const e of state.pairs) {
    if (!(e.mins > 0)) continue;
    e.fa = e.mins / (e.a.totMin + SHARE_PRIOR);
    e.fb = e.mins / (e.b.totMin + SHARE_PRIOR);
    e.share = Math.sqrt(e.fa * e.fb);
    e.w = tw.metric === 'share' ? e.share : e.mins;
    e.a.adj.push({ n: e.b, e, w: e.w, mins: e.mins, share: e.share, myShare: e.fa });
    e.b.adj.push({ n: e.a, e, w: e.w, mins: e.mins, share: e.share, myShare: e.fb });
  }
  for (const n of state.nodes) n.adj.sort((a, b) => b.w - a.w);

  for (const n of state.nodes) {
    const all = [...n.pw.values()].reduce((t, x) => t + x, 0);
    n.mem =
      all > 0
        ? [...n.pw]
            .map(([q, x]) => ({ q, x, w: x / all }))
            .filter((m) => m.x >= 0.5 && m.w >= 0.08)
            .sort((a, b) => b.x - a.x)
        : [];
    n.gs = new Set(n.mem.slice(0, MAX_IN).map((m) => m.q));
  }

  for (const pl of state.places) {
    pl.members = [];
    pl.all = [];
    pl.you = 0;
    pl.focalAct = 0;
    pl.totMin = 0;
  }
  for (const e of state.pairs) if (e.mins > 0) for (const [q, m] of e.pw) if (q >= 0) state.places[q].totMin += m;
  for (const n of state.nodes) {
    n.mem.forEach((m, k) => {
      const pl = state.places[m.q];
      if (!pl) return;
      if (n.you) pl.you = m.x;
      if (state.povSet.has(n)) pl.focalAct += m.x;
      if (n.you && state.povNodes.length === 1 && state.povNodes[0].you) return;
      pl.all.push({ n, x: m.x });
      if (k < MAX_IN) pl.members.push({ n, x: m.x, w: 1 });
    });
  }
  for (const pl of state.places) {
    pl.members.sort((a, b) => b.x - a.x);
    pl.all.sort((a, b) => b.x - a.x);
    const top = pl.members[0]?.x ?? 1;
    pl.members.forEach((m) => (m.w = Math.min(1, 0.15 + 0.85 * Math.sqrt(m.x / top))));
    pl.mass = pl.all.reduce((t, m) => t + m.x, 0);
    pl.set = new Set(pl.members.map((m) => m.n));
    pl.allSet = new Set(pl.all.map((m) => m.n));
    pl.twins = [];
    pl.twinOf = null;
    pl.stamp = -1;
    if (!pl.name) {
      pl.name = pl.all.length ? pl.all.slice(0, 2).map((m) => m.n.name).join(', ') + ' & co' : 'A quiet group';
      pl.unnamed = true;
      pl.label = plainName(pl.name);
    }
  }
  state.byMass = state.places.filter((pl) => !pl.isDM).sort((a, b) => b.mass - a.mass);
  state.byMass.forEach((pl, r) => (pl.rank = r));
  for (const pl of state.byMass) {
    if (pl.members.length < 3) continue;
    const twin = state.byMass.find(
      (o) =>
        o.rank < pl.rank &&
        !o.twinOf &&
        o.members.length >= 3 &&
        (() => {
          let both = 0;
          for (const n of pl.set) if (o.set.has(n)) both++;
          return both / (pl.set.size + o.set.size - both) > 0.62;
        })(),
    );
    if (twin) {
      pl.twinOf = twin;
      twin.twins.push(pl);
    }
  }
  applyPOV(state, tw, selMode);
}

export function applyPOV(state: TimeGraphState, tw: TimeSettings, selMode: 'shared' | 'union' = 'shared') {
  state.povSet = new Set(state.povNodes);
  const pprs = state.povNodes.map((n) => pprItem(state, { kind: 'person', n }, tw.hops));
  const multiPOV = state.povNodes.length > 1;
  const dirMaps = state.povNodes.map((fn) => {
    const m = new Map<TNode, number>();
    for (const x of fn.adj) m.set(x.n, x.w);
    return m;
  });

  let maxDirect = 1e-9;
  let maxPPR = 1e-9;
  for (const n of state.nodes) {
    n.isFocal = state.povSet.has(n);
    if (n.isFocal) {
      n.povDirect = 0;
      n.povPPR = 1;
      n.povSharedCount = state.povNodes.length;
      continue;
    }
    let dSum = 0;
    let dGeo = 1;
    let hitCnt = 0;
    for (const m of dirMaps) {
      const w = m.get(n) ?? 0;
      dSum += w;
      if (w > 0) {
        hitCnt++;
        dGeo *= w;
      } else dGeo = 0;
    }
    n.povSharedCount = hitCnt;
    n.povDirect = multiPOV
      ? hitCnt === state.povNodes.length
        ? Math.pow(dGeo, 1 / state.povNodes.length) * 1.8 + dSum / state.povNodes.length
        : dSum / state.povNodes.length
      : dSum;
    if (multiPOV) {
      let g = 1;
      let s = 0;
      for (const pi of pprs) {
        const v = pi[n.i];
        s += v;
        g *= v;
      }
      const geo = Math.pow(g, 1 / pprs.length);
      n.povPPR = selMode === 'shared' ? geo * 2.5 + 0.12 * (s / pprs.length) : s / pprs.length;
    } else n.povPPR = pprs[0][n.i];
    if (n.povDirect > maxDirect) maxDirect = n.povDirect;
    if (n.povPPR > maxPPR) maxPPR = n.povPPR;
  }

  for (const n of state.nodes) {
    if (n.isFocal) {
      n.povScore = 2;
      continue;
    }
    const dn = n.povDirect > 0 ? Math.log1p(n.povDirect / (maxDirect * 0.002)) / Math.log1p(500) : 0;
    const pn = n.povPPR > 0 ? Math.log1p(n.povPPR / (maxPPR * 0.002)) / Math.log1p(500) : 0;
    n.povScore = n.povDirect > 0 ? (1 - 0.25 * tw.hops) * dn + 0.25 * tw.hops * pn : 0;
  }

  state.ranked = state.nodes.filter((n) => !n.isFocal && n.povDirect > 0).sort((a, b) => b.povScore - a.povScore);
  state.indirectRanked = state.nodes.filter((n) => !n.isFocal && n.povDirect === 0 && n.povPPR > 2e-5).sort((a, b) => b.povPPR - a.povPPR);
  state.nFocal = Math.max(1, state.ranked.length);
  for (const n of state.nodes) {
    n.rank = -1;
    n.indirectRank = -1;
  }
  state.ranked.forEach((n, r) => (n.rank = r));
  state.indirectRanked.forEach((n, r) => (n.indirectRank = r));

  const kScale = Math.max(5, Math.min(12, state.nFocal * 0.28));
  const bb = new Set<TPair>();
  for (const e of state.pairs) {
    e.lay = false;
    e.k = 0;
  }
  for (const n of state.nodes) n.deg = 0;
  for (const n of state.nodes) {
    const others = n.adj.filter((x) => !x.n.isFocal);
    n.top = others[0]?.w ?? 0;
    if (n.isFocal) {
      n.s = 1;
      n.r = multiPOV ? 21 : 26;
      n.kr = 34 + n.r * 1.3;
    } else if (n.rank >= 0) {
      n.s = Math.pow(1 + n.rank / kScale, -0.74);
      n.r = 3.8 + 19.2 * n.s;
      n.kr = 30 + n.r * 1.35;
    } else if (n.indirectRank >= 0 && n.indirectRank < 120 && tw.hops > 0) {
      const si = Math.pow(1 + n.indirectRank / 18, -0.8);
      n.s = 0.08 * si;
      n.r = 2.4 + 3.8 * si;
      n.kr = 24 + n.r;
    } else {
      n.s = 0;
      n.r = 2.2;
      n.kr = 22;
    }
    if (!n.isFocal) {
      others.slice(0, 10).forEach((x) => (x.e.lay = true));
      if (others[0]) bb.add(others[0].e);
    }
  }
  state.backbone = [...bb];
  state.byDraw = [...state.nodes].sort((a, b) => a.s - b.s || (a.you ? 1 : 0) - (b.you ? 1 : 0));

  const maxShare = Math.max(1e-6, ...state.pairs.map((e) => (e.lay ? e.share : 0)));
  for (const e of state.pairs) {
    if (!e.lay) continue;
    e.ka = Math.sqrt(Math.min(1, e.fa / Math.max(1e-4, e.a.adj[0]?.myShare ?? 0.1)));
    e.kb = Math.sqrt(Math.min(1, e.fb / Math.max(1e-4, e.b.adj[0]?.myShare ?? 0.1)));
    e.k = Math.max(0.15, Math.min(1, (e.ka + e.kb) * 0.4 + 0.35 * Math.sqrt(e.share / maxShare)));
    e.a.deg++;
    e.b.deg++;
  }
  for (const n of state.nodes) {
    const topM = n.adj[0]?.mins || 1;
    const directM = state.povNodes.length === 1 ? (n.adj.find((x) => x.n === state.povNodes[0])?.mins ?? 0) : n.povDirect;
    n.kme = directM > 0 ? Math.sqrt(Math.min(1, directM / topM)) : 0;
  }

  for (const pl of state.places) {
    if (pl.isDM) continue;
    pl.focalAct = 0;
    for (const fn of state.povNodes) pl.focalAct += fn.pw.get(pl.q) ?? 0;
    pl.close = pl.members.slice(0, 5).reduce((t, m) => t + m.n.s, 0) / Math.max(1, Math.min(5, pl.members.length));
    pl.rad = Math.sqrt(pl.members.reduce((t, m) => t + (m.n.r + (m.n.rank < 0 ? 4 : 11)) ** 2, 0)) * 1.12 + 18;
    pl.stamp = -1;
  }
  const areaSum = state.ranked.reduce((t, n) => t + (2 * n.r + 15) ** 2, 0);
  state.RIN = Math.max(220, 1.28 * Math.sqrt(Math.max(10000, areaSum) / Math.PI));
}

function inPlaceW(e: TPair, q: number): number {
  for (const row of e.pw) if (row[0] === q) return row[1];
  return 0;
}

export function computeSingleWeb(state: TimeGraphState, item: SelItem): SingleWeb {
  const rel = new Map<TNode, number>();
  const strong = new Set<TNode>();
  const nameSet = new Set<TNode>();
  let cross: { e: TPair; x: number }[] = [];
  if (item.kind === 'person') {
    item.n.adj.slice(0, 36).forEach((x, k) => {
      rel.set(x.n, byRank(k));
      if (k < 10) {
        strong.add(x.n);
        nameSet.add(x.n);
      }
    });
  } else {
    const gr = state.places[item.g];
    if (gr) {
      gr.all.forEach((m) => rel.set(m.n, 1));
      gr.all.slice(0, 12).forEach((m, k) => {
        nameSet.add(m.n);
        if (k < 8) strong.add(m.n);
      });
      cross = state.pairs
        .filter((e) => e.mins > 0 && !e.a.isFocal && !e.b.isFocal && inPlaceW(e, gr.q) > 0)
        .map((e) => ({ e, x: inPlaceW(e, gr.q) }))
        .sort((a, b) => b.x - a.x)
        .slice(0, 70);
    }
  }
  return { rel, strong, nameSet, cross };
}

export function computeMultiWeb(state: TimeGraphState, sel: SelItem[], selMode: 'shared' | 'union', hops: number, goldColor = '#f5c563'): MultiWeb {
  const rel = new Map<TNode, number>();
  const relOwner = new Map<TNode, { owners: number[]; directAll: boolean }>();
  const strong = new Set<TNode>();
  const nameSet = new Set<TNode>();
  const bridgeEdges: BridgeEdge[] = [];
  const pprs = sel.map((s) => pprItem(state, s, hops));
  const directSets = sel.map((s) => {
    const m = new Map<TNode, number>();
    if (s.kind === 'person') {
      const top = s.n.adj[0]?.w || 1;
      s.n.adj.forEach((x) => m.set(x.n, x.w / top));
    } else {
      const gr = state.places[s.g];
      if (gr) {
        const top = gr.all[0]?.x || 1;
        gr.all.forEach((x) => m.set(x.n, x.x / top));
      }
    }
    return m;
  });

  const selPeople = sel.filter((s): s is { kind: 'person'; n: TNode } => s.kind === 'person').map((s) => s.n);
  const selSet = new Set(selPeople);
  const scores: { n: TNode; sc: number; directAll: boolean; owners: number[] }[] = [];

  for (const n of state.nodes) {
    if (selSet.has(n)) continue;
    let hit = 0;
    let dirProd = 1;
    let dirSum = 0;
    let pprProd = 1;
    const owners: number[] = [];
    for (let i = 0; i < sel.length; i++) {
      const dw = directSets[i].get(n) ?? 0;
      const pv = pprs[i][n.i];
      if (dw > 0) {
        hit++;
        dirProd *= dw;
        dirSum += dw;
        owners.push(i);
      }
      pprProd *= pv;
    }
    const pprGeo = Math.pow(pprProd, 1 / sel.length);
    if (selMode === 'shared') {
      if (hit === sel.length) scores.push({ n, sc: 10 + Math.pow(dirProd, 1 / sel.length), directAll: true, owners });
      else if (pprGeo > 5e-5) scores.push({ n, sc: pprGeo * 50, directAll: false, owners });
    } else if (hit > 0) {
      scores.push({ n, sc: (hit >= 2 ? 2 : 0) + dirSum / sel.length, directAll: hit >= 2, owners });
    }
  }
  scores.sort((a, b) => b.sc - a.sc);
  const directAllCount = scores.filter((r) => r.directAll).length;
  const cap = selMode === 'shared' ? (directAllCount >= 4 ? Math.min(32, directAllCount + 6) : 28) : 55;
  scores.slice(0, cap).forEach((row, k) => {
    const w = byRank(k);
    rel.set(row.n, w);
    relOwner.set(row.n, { owners: row.owners, directAll: row.directAll });
    if ((row.directAll && k < 18) || (!directAllCount && k < 10) || (selMode === 'union' && k < 14)) {
      strong.add(row.n);
      nameSet.add(row.n);
    }
    if (selMode === 'union' || row.directAll || (directAllCount < 3 && k < 6)) {
      sel.forEach((s, idx) => {
        if (s.kind !== 'person') return;
        const tie = s.n.adj.find((x) => x.n === row.n);
        if (tie) bridgeEdges.push({ a: s.n, b: row.n, col: SEL_COLORS[idx % SEL_COLORS.length], t: w, shared: row.directAll, tie });
      });
    }
  });
  for (let i = 0; i < sel.length; i++) {
    for (let j = i + 1; j < sel.length; j++) {
      if (sel[i].kind === 'person' && sel[j].kind === 'person') {
        const a = (sel[i] as { kind: 'person'; n: TNode }).n;
        const b = (sel[j] as { kind: 'person'; n: TNode }).n;
        const tie = a.adj.find((x) => x.n === b);
        if (tie) bridgeEdges.push({ a, b, col: goldColor, t: 1.25, shared: true, betweenSel: true, tie });
      }
    }
  }
  return { rel, relOwner, strong, nameSet, bridgeEdges };
}

export function channelBreakdown(e: TPair, tw: TimeSettings, q?: number): { m: number; k: number }[] {
  const off = tw.when * NK;
  const t = new Float32Array(NK);
  for (const b of e.by) if (q === undefined || b.q === q) for (let k = 0; k < NK; k++) t[k] += tw.w[k] * b.c[off + k];
  return [...t]
    .map((m, k) => ({ m, k }))
    .filter((x) => x.m >= 0.1)
    .sort((a, b) => b.m - a.m);
}

export function recipText(e: TPair, fromNode: TNode): string {
  const pct = fromNode === e.a ? e.ab : 100 - e.ab;
  if (e.bal >= 0.92) return `Balanced (${pct}/${100 - pct})`;
  if (e.bal >= 0.65) return `${pct}% ${fromNode.you ? 'you' : shortText(fromNode.label, 10)}`;
  return `Mostly one-way (${pct}/${100 - pct})`;
}
