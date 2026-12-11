/**
 * Soft person-graph priors and independence accounting derived from shared attention time (attention-time.ts).
 *
 * Replaces discrete, brittle cluster IDs with a continuous 1-2 hop reciprocal attention-time neighborhood kernel
 * K(u, v) over peers (excluding 'me' so two people are not linked merely because both talk to you). Supports:
 *  - hierarchical neighborhood smoothing (`smoothOverNeighbors`) for reply rates, visit durations, and value priors;
 *  - symmetric cluster affinity (`pairwiseTie`) for group explaining-away (`clusterAnswered`);
 *  - effective independence (`marginalNeff`, `effectiveIndependence`) to discount correlated bursts within one cluster;
 *  - soft primary place/circle summary (`topPlaceOf`) for human-readable UI context only (never a model feature).
 *
 * Pure and metadata-only: never reads message text.
 */
import type { Database } from 'bun:sqlite';
import type { AttentionTimePlaceMeta, AttentionTimeRun } from './attention-time.ts';

type Row = Record<string, any>;

const NK = 4; // direct, group co-presence, explicit responses, voice (attention-time.ts)
const RECIP_EPS = 1.0; // 1-minute floor for geometric mean reciprocity (matches web/src/graph/timeModel.ts)

export interface NeighborWeight {
  key: string;
  /** Normalized 1-2 hop transition probability K(u, v), summing to 1 over u's kept neighbors. */
  weight: number;
  /** Direct reciprocal mutual attention minutes (1-year half-life); 0 for pure 2-hop neighbors. */
  directMin: number;
}

export interface SoftPlace {
  id: string;
  name: string;
  kind: 'space' | 'group';
  /** Share of this person's non-DM attention time spent in this place (0..1). */
  share: number;
}

export interface GraphPriors {
  /** Sparse 1-2 hop peer neighborhood kernel K(u, v) per person key (excluding 'me'). */
  neighbors: Map<string, NeighborWeight[]>;
  /** Fast O(1) lookup for K(u, v) by person key. */
  neighborMap: Map<string, Map<string, number>>;
  /** Direct 1-hop row-normalized transition P(u, v) for cosine cluster-affinity calculations. */
  oneHop: Map<string, Map<string, number>>;
  /** Total reciprocal mutual attention minutes (1-year half-life) with peers (excluding 'me'). */
  peerMin: Map<string, number>;
  /** Reciprocal mutual attention minutes (1-year half-life) between you ('me') and each person key. */
  meMin: Map<string, number>;
  /** Top non-DM place per person (display context only). */
  topPlace: Map<string, SoftPlace>;
  /** Parameters used to construct this kernel. */
  alpha: number;
  maxNeighbors: number;
}

interface GraphPriorsOptions {
  /** 2-hop weight in K = (1 - alpha) * P + alpha * P^2. Default 0.35. */
  alpha?: number;
  /** Maximum neighbors retained per person. Default 20. */
  maxNeighbors?: number;
  /** Minimum reciprocal mutual minutes (1-year half-life) to keep a peer edge. Default 0.5. */
  minEdgeMin?: number;
  /** Optional identity_id -> person_id ?? identity_id map so merges apply without re-running attentionTime(). */
  keyOf?: ReadonlyMap<string, string>;
  /** Optional bot identity set to exclude. */
  bots?: ReadonlySet<string>;
}

/** Reciprocal mutual attention minutes: 2 * (sqrt((a + 1)(b + 1)) - 1), matching timeModel.ts. */
export function reciprocalMinutes(aMin: number, bMin: number): number {
  const a = Math.max(0, aMin);
  const b = Math.max(0, bMin);
  return Math.max(0, 2 * (Math.sqrt((a + RECIP_EPS) * (b + RECIP_EPS)) - RECIP_EPS));
}

/** Build the current identity -> person key map (and bot set) from SQLite. */
export function identityKeyMap(db: Database): { keyOf: Map<string, string>; bots: Set<string> } {
  const keyOf = new Map<string, string>();
  const bots = new Set<string>();
  for (const r of db.query('SELECT id, person_id, is_bot FROM identity').all() as Row[]) {
    keyOf.set(r.id as string, (r.person_id as string | null) ?? (r.id as string));
    if (r.is_bot) bots.add(r.id as string);
  }
  return { keyOf, bots };
}

/** Build the soft 1-2 hop person-graph kernel and independence lookup from an AttentionTimeRun. */
export function buildGraphPriors(run: AttentionTimeRun, opts: GraphPriorsOptions = {}): GraphPriors {
  const alpha = Math.max(0, Math.min(0.9, opts.alpha ?? 0.35));
  const maxNeighbors = Math.max(1, opts.maxNeighbors ?? 20);
  const minEdgeMin = Math.max(0, opts.minEdgeMin ?? 0.5);
  const mapKey = (k: string) => (k === 'me' ? 'me' : (opts.keyOf?.get(k) ?? k));

  // 1. Merge identity-level directed 1-year attention minutes into person-level pairs + per-person place minutes.
  const mergedDir = new Map<string, [number, number]>();
  const personPlaces = new Map<string, Map<string, number>>();
  const addPlace = (pk: string, pid: string, mins: number) => {
    if (pk === 'me' || !(mins > 0)) return;
    const meta: AttentionTimePlaceMeta | undefined = run.places[pid];
    if (!meta || meta.kind === 'dm' || !meta.name) return;
    let m = personPlaces.get(pk);
    if (!m) personPlaces.set(pk, (m = new Map()));
    m.set(pid, (m.get(pid) ?? 0) + mins);
  };

  for (const [rawPk, byPlace] of Object.entries(run.pairs)) {
    const [ra, rb] = rawPk.split(' ');
    if (opts.bots?.has(ra) || opts.bots?.has(rb)) continue;
    const ka = mapKey(ra);
    const kb = mapKey(rb);
    if (ka === kb) continue;
    const ordered = ka < kb;
    const pk = ordered ? `${ka} ${kb}` : `${kb} ${ka}`;
    const d = run.dir[rawPk];
    if (d) {
      let md = mergedDir.get(pk);
      if (!md) mergedDir.set(pk, (md = [0, 0]));
      md[0] += (ordered ? d[0] : d[1]) / 10;
      md[1] += (ordered ? d[1] : d[0]) / 10;
    }
    for (const [pid, arr] of Object.entries(byPlace)) {
      // 1-year half-life channels sit at indices NK..NK*2-1, stored in tenths of minutes.
      const yrMin = ((arr[NK] ?? 0) + (arr[NK + 1] ?? 0) + (arr[NK + 2] ?? 0) + (arr[NK + 3] ?? 0)) / 10;
      if (yrMin > 0) {
        addPlace(ka, pid, yrMin);
        addPlace(kb, pid, yrMin);
      }
    }
  }

  // 2. Build symmetric reciprocal attention adjacency (peer-to-peer separate from 'me').
  const meMin = new Map<string, number>();
  const peerAdj = new Map<string, Map<string, number>>();
  const peerMin = new Map<string, number>();

  for (const [pk, [ab, ba]] of mergedDir) {
    const rec = reciprocalMinutes(ab, ba);
    if (rec < minEdgeMin) continue;
    const [a, b] = pk.split(' ');
    if (a === 'me' || b === 'me') {
      const other = a === 'me' ? b : a;
      meMin.set(other, (meMin.get(other) ?? 0) + rec);
      continue;
    }
    let ma = peerAdj.get(a);
    if (!ma) peerAdj.set(a, (ma = new Map()));
    ma.set(b, (ma.get(b) ?? 0) + rec);
    let mb = peerAdj.get(b);
    if (!mb) peerAdj.set(b, (mb = new Map()));
    mb.set(a, (mb.get(a) ?? 0) + rec);
    peerMin.set(a, (peerMin.get(a) ?? 0) + rec);
    peerMin.set(b, (peerMin.get(b) ?? 0) + rec);
  }

  // 3. Row-normalize 1-hop transition matrix P(u, v).
  const oneHop = new Map<string, Map<string, number>>();
  for (const [u, adj] of peerAdj) {
    const tot = peerMin.get(u) ?? 0;
    if (!(tot > 0)) continue;
    const row = new Map<string, number>();
    for (const [v, w] of adj) row.set(v, w / tot);
    oneHop.set(u, row);
  }

  // 4. Compute 2-hop soft neighborhood K(u, v) = (1 - alpha) * P(u, v) + alpha * (P^2)(u, v), excluding self.
  const neighbors = new Map<string, NeighborWeight[]>();
  const neighborMap = new Map<string, Map<string, number>>();
  for (const [u, p1] of oneHop) {
    const acc = new Map<string, number>();
    for (const [v, puv] of p1) {
      acc.set(v, (acc.get(v) ?? 0) + (1 - alpha) * puv);
      if (alpha > 0) {
        const pv = oneHop.get(v);
        if (pv) {
          for (const [w, pvw] of pv) {
            if (w === u) continue;
            acc.set(w, (acc.get(w) ?? 0) + alpha * puv * pvw);
          }
        }
      }
    }
    const direct = peerAdj.get(u);
    const sorted = [...acc.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxNeighbors);
    const sum = sorted.reduce((s, [, w]) => s + w, 0);
    if (!(sum > 0)) continue;
    const list: NeighborWeight[] = [];
    const map = new Map<string, number>();
    for (const [v, rawW] of sorted) {
      const weight = rawW / sum;
      list.push({ key: v, weight, directMin: direct?.get(v) ?? 0 });
      map.set(v, weight);
    }
    neighbors.set(u, list);
    neighborMap.set(u, map);
  }

  // 5. Soft primary non-DM place per person (display only).
  const topPlace = new Map<string, SoftPlace>();
  for (const [u, pm] of personPlaces) {
    let total = 0;
    let bestId = '';
    let bestVal = 0;
    for (const [pid, val] of pm) {
      total += val;
      if (val > bestVal) {
        bestVal = val;
        bestId = pid;
      }
    }
    if (bestId && total > 0) {
      const meta = run.places[bestId];
      if (meta?.name && (meta.kind === 'space' || meta.kind === 'group')) {
        topPlace.set(u, { id: bestId, name: meta.name, kind: meta.kind, share: Math.min(1, bestVal / total) });
      }
    }
  }

  return { neighbors, neighborMap, oneHop, peerMin, meMin, topPlace, alpha, maxNeighbors };
}

export interface NeighborObservation {
  mean: number;
  /** Confidence / effective observation count of this neighbor (e.g. number of turns or visits). */
  weight: number;
}

/**
 * Smooth a per-person quantity over person `key`'s soft 1-2 hop neighborhood K(key, .), pulled toward `globalPrior`
 * with strength `priorWeight`. Each neighbor's contribution is weighted by K(key, v) * min(1, weight_v / capWeight)
 * so one noisy neighbor with 1 observation cannot dominate a circle.
 */
export function smoothOverNeighbors(
  priors: GraphPriors | null | undefined,
  key: string | null | undefined,
  values: ReadonlyMap<string, NeighborObservation>,
  globalPrior: number,
  priorWeight = 1.5,
  capWeight = 10,
): { value: number; effectiveN: number } {
  if (!priors || !key) return { value: globalPrior, effectiveN: 0 };
  const nbrs = priors.neighbors.get(key);
  if (!nbrs?.length) return { value: globalPrior, effectiveN: 0 };
  let num = 0;
  let den = 0;
  let eff = 0;
  for (const n of nbrs) {
    const obs = values.get(n.key);
    if (!obs || !(obs.weight > 0) || !Number.isFinite(obs.mean)) continue;
    const conf = Math.min(1, obs.weight / capWeight);
    const w = n.weight * conf;
    num += w * obs.mean;
    den += w;
    eff += n.weight * obs.weight;
  }
  if (!(den > 0)) return { value: globalPrior, effectiveN: 0 };
  // Scale neighborhood mass to [0, maxMass] proportional to observed coverage `den` and total peer attention.
  const peerConf = Math.min(1, (priors.peerMin.get(key) ?? 0) / 15);
  const nbrMass = den * peerConf * Math.min(10, Math.sqrt(eff));
  const value = (num / den * nbrMass + globalPrior * priorWeight) / (nbrMass + priorWeight);
  return { value, effectiveN: nbrMass };
}

/**
 * Symmetric cluster-affinity proxy rho(a, b) in [0, 0.9] between two people, measuring how tightly they sit in the
 * same neighborhood via cosine overlap of their 1-hop attention profiles (with a direct-tie self-anchor).
 * Returns 1 when a === b, 0 when disconnected.
 */
export function pairwiseTie(priors: GraphPriors | null | undefined, a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (!priors) return 0;
  const pa = priors.oneHop.get(a);
  const pb = priors.oneHop.get(b);
  if (!pa || !pb) return 0;
  // Self-anchor weight 0.5 lets direct peers have strong affinity even when their other circles differ.
  const selfW = 0.5;
  let dot = selfW * (pa.get(b) ?? 0) + selfW * (pb.get(a) ?? 0);
  let normA = selfW * selfW;
  let normB = selfW * selfW;
  for (const [k, va] of pa) {
    normA += va * va;
    const vb = pb.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of pb.values()) normB += vb * vb;
  if (!(dot > 0)) return 0;
  const cos = dot / Math.sqrt(normA * normB);
  // Damp lightly when either person has very little observed peer history (< 10 mutual min).
  const conf = Math.min(1, Math.min(priors.peerMin.get(a) ?? 0, priors.peerMin.get(b) ?? 0) / 10);
  return Math.max(0, Math.min(0.9, cos * conf));
}

/**
 * Cluster explaining-away for a group/thread turn: strongest cluster tie between the turn's asker and any distinct
 * peer who spoke after them (0..0.9). High values mean a tight peer of the asker already chimed in.
 */
export function clusterAnswered(priors: GraphPriors | null | undefined, asker: string | null | undefined, laterSpeakers: readonly (string | null | undefined)[]): number {
  if (!priors || !asker || !laterSpeakers.length) return 0;
  let best = 0;
  for (const s of laterSpeakers) {
    if (!s || s === asker) continue;
    const t = pairwiseTie(priors, asker, s);
    if (t > best) best = t;
  }
  return best;
}

/**
 * Marginal effective independence Delta n_eff in (0, 1] of `speaker` given `priorSpeakers` already seen in the same
 * burst/window. Same-place co-occurrence adds a small baseline correlation `samePlaceBonus` (default 0.15).
 */
export function marginalNeff(
  priors: GraphPriors | null | undefined,
  speaker: string | null | undefined,
  priorSpeakers: readonly (string | null | undefined)[],
  samePlaceBonus = 0.15,
): number {
  if (!priorSpeakers.length) return 1;
  let corrSum = 0;
  for (const p of priorSpeakers) {
    if (!p) continue;
    const rho = speaker === p ? 1 : Math.min(0.95, pairwiseTie(priors, speaker, p) + samePlaceBonus);
    corrSum += rho;
  }
  return 1 / (1 + corrSum);
}

/** Total effective independent speakers n_eff in [1, k] across an ordered burst of speakers. */
export function effectiveIndependence(priors: GraphPriors | null | undefined, speakers: readonly (string | null | undefined)[], samePlaceBonus = 0.15): number {
  if (!speakers.length) return 0;
  let sum = 0;
  const seen: (string | null | undefined)[] = [];
  for (const s of speakers) {
    sum += marginalNeff(priors, s, seen, samePlaceBonus);
    seen.push(s);
  }
  return sum;
}

/** Convenience: top non-DM place name for display context, or null. */
export const topPlaceOf = (priors: GraphPriors | null | undefined, key: string | null | undefined): SoftPlace | null =>
  (priors && key ? priors.topPlace.get(key) : undefined) ?? null;
