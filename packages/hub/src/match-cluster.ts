/**
 * Bayesian cluster-level MAP partitioning and marginal co-clustering inference for Same person? (docs/same-person.md).
 *
 * Instead of scoring pairs independently and gluing them with naive union-find, each connected component of candidate
 * sides is solved jointly as a partition over entities:
 *   - Every cluster C of size |C| pays the prior `base` exactly |C| - 1 times via its maximum spanning tree T(C).
 *   - Non-tree (chord) edges inside C contribute damped positive triadic confirmation (`TRI_DAMP * pos`) and FULL
 *     negative contradiction penalties (`neg`: same network, conflicting verified accounts, incompatible full names,
 *     or user "Not the same" vetoes). Neutral pairs (no evidence either way) contribute 0 on chords.
 *
 * For components up to 7 sides (Bell(7) = 877 partitions), the Boltzmann partition function Z = sum exp(E(pi)) is
 * computed exactly. For larger components, greedy + local-search MAP is paired with deterministic Rao-Blackwellized
 * Gibbs sweeps so marginal probabilities remain fast, calibrated, and reproducible.
 */

export interface ClusterEdge {
  a: string;
  b: string;
  /** Sum of positive log-odds evidence on this pair (excluding base). */
  pos: number;
  /** Sum of negative log-odds evidence on this pair (<= 0; user 'no' vetoes use a strong negative penalty). */
  neg: number;
}

interface ClusterSolution {
  /** Maximum a posteriori partition: each inner array is one inferred entity's side ids. */
  mapClusters: string[][];
  /** Marginal probability P(u and v belong to the same entity | component), keyed by sorted `u+v`. */
  marginals: Map<string, number>;
}

/** Damping factor on positive chord edges in triangles/cliques so shared names do not inflate quadratically. */
const TRI_DAMP = 0.3;
/** Components up to this size are solved by exact enumeration over all set partitions (Bell(7) = 877). */
const EXACT_MAX = 7;

const edgeKey = (a: string, b: string) => (a < b ? `${a}+${b}` : `${b}+${a}`);

/** Energy of a single cluster of node indices using Prim's MST + damped positive chords + full negative chords. */
function clusterEnergy(nodes: readonly number[], n: number, base: number, pos: Float64Array, neg: Float64Array): number {
  const k = nodes.length;
  if (k <= 1) return 0;
  if (k === 2) {
    const idx = nodes[0] * n + nodes[1];
    return base + pos[idx] + neg[idx];
  }
  const inTree = new Uint8Array(k);
  const treeMark = new Uint8Array(k * k);
  inTree[0] = 1;
  let energy = 0;
  for (let step = 1; step < k; step++) {
    let bestZ = -Infinity;
    let bestI = -1;
    let bestJ = -1;
    for (let i = 0; i < k; i++) {
      if (!inTree[i]) continue;
      const u = nodes[i];
      for (let j = 0; j < k; j++) {
        if (inTree[j]) continue;
        const idx = u * n + nodes[j];
        const z = base + pos[idx] + neg[idx];
        if (z > bestZ) {
          bestZ = z;
          bestI = i;
          bestJ = j;
        }
      }
    }
    inTree[bestJ] = 1;
    treeMark[bestI * k + bestJ] = 1;
    treeMark[bestJ * k + bestI] = 1;
    energy += bestZ;
  }
  // Chord edges: mild positive triadic confirmation, full contradiction penalty, 0 when neutral.
  for (let i = 0; i < k; i++) {
    const u = nodes[i];
    for (let j = i + 1; j < k; j++) {
      if (treeMark[i * k + j]) continue;
      const idx = u * n + nodes[j];
      const p = pos[idx];
      const g = neg[idx];
      if (p > 0) energy += TRI_DAMP * p;
      if (g < 0) energy += g;
    }
  }
  return energy;
}

/** Generate all set partitions of 0..n-1 (Bell(n) partitions; used only for n <= EXACT_MAX). */
function allPartitions(n: number): number[][][] {
  let parts: number[][][] = [[]];
  for (let v = 0; v < n; v++) {
    const next: number[][][] = [];
    for (const p of parts) {
      for (let i = 0; i < p.length; i++) {
        const copy = p.slice();
        copy[i] = [...p[i], v];
        next.push(copy);
      }
      next.push([...p, [v]]);
    }
    parts = next;
  }
  return parts;
}

/** Solve a connected component of sides into its MAP partition and exact/Rao-Blackwellized pairwise marginals. */
export function solveComponent(sides: readonly string[], base: number, edges: readonly ClusterEdge[]): ClusterSolution {
  const n = sides.length;
  const marginals = new Map<string, number>();
  if (n <= 1) return { mapClusters: sides.length ? [[sides[0]]] : [], marginals };

  const indexOf = new Map<string, number>();
  for (let i = 0; i < n; i++) indexOf.set(sides[i], i);
  const pos = new Float64Array(n * n);
  const neg = new Float64Array(n * n);
  for (const e of edges) {
    const u = indexOf.get(e.a);
    const v = indexOf.get(e.b);
    if (u === undefined || v === undefined || u === v) continue;
    pos[u * n + v] = pos[v * n + u] = e.pos;
    neg[u * n + v] = neg[v * n + u] = e.neg;
  }

  if (n === 2) {
    const z = base + pos[1] + neg[1];
    const p = 1 / (1 + Math.exp(-z));
    marginals.set(edgeKey(sides[0], sides[1]), p);
    return { mapClusters: z > 0 ? [[sides[0], sides[1]]] : [[sides[0]], [sides[1]]], marginals };
  }

  if (n <= EXACT_MAX) {
    return solveExact(sides, base, pos, neg);
  }
  return solveApprox(sides, base, pos, neg);
}

function solveExact(sides: readonly string[], base: number, pos: Float64Array, neg: Float64Array): ClusterSolution {
  const n = sides.length;
  const parts = allPartitions(n);
  const cache = new Map<number, number>();
  const energyOfMask = (cluster: number[]): number => {
    let mask = 0;
    for (const v of cluster) mask |= 1 << v;
    const hit = cache.get(mask);
    if (hit !== undefined) return hit;
    const e = clusterEnergy(cluster, n, base, pos, neg);
    cache.set(mask, e);
    return e;
  };

  const scores = new Float64Array(parts.length);
  let maxScore = -Infinity;
  let mapIdx = 0;
  for (let i = 0; i < parts.length; i++) {
    let s = 0;
    for (const c of parts[i]) s += energyOfMask(c);
    scores[i] = s;
    if (s > maxScore) {
      maxScore = s;
      mapIdx = i;
    }
  }

  const coWeight = new Float64Array(n * n);
  let Z = 0;
  for (let i = 0; i < parts.length; i++) {
    const w = Math.exp(scores[i] - maxScore);
    Z += w;
    for (const c of parts[i]) {
      for (let a = 0; a < c.length; a++) {
        const u = c[a];
        for (let b = a + 1; b < c.length; b++) {
          coWeight[u * n + c[b]] += w;
        }
      }
    }
  }

  const marginals = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      marginals.set(edgeKey(sides[i], sides[j]), Math.min(1, Math.max(0, coWeight[i * n + j] / Z)));
    }
  }
  const mapClusters = parts[mapIdx].map((c) => c.map((i) => sides[i]));
  return { mapClusters, marginals };
}

/**
 * Larger components (n > EXACT_MAX): greedy agglomerative + single-node hill-climbing for MAP, followed by
 * deterministic Rao-Blackwellized Gibbs sweeps from MAP to estimate co-clustering marginals without randomness drift.
 */
function solveApprox(sides: readonly string[], base: number, pos: Float64Array, neg: Float64Array): ClusterSolution {
  const n = sides.length;
  // 1. Greedy agglomerative MAP initialization: repeatedly merge the pair of clusters with max delta E > 0.
  let clusters: number[][] = Array.from({ length: n }, (_, i) => [i]);
  let energies: number[] = new Array<number>(n).fill(0);
  while (clusters.length > 1) {
    let bestDelta = 0;
    let bestA = -1;
    let bestB = -1;
    let bestMergedE = 0;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const merged = [...clusters[i], ...clusters[j]];
        const e = clusterEnergy(merged, n, base, pos, neg);
        const delta = e - energies[i] - energies[j];
        if (delta > bestDelta) {
          bestDelta = delta;
          bestA = i;
          bestB = j;
          bestMergedE = e;
        }
      }
    }
    if (bestA < 0) break;
    clusters[bestA] = [...clusters[bestA], ...clusters[bestB]];
    energies[bestA] = bestMergedE;
    clusters.splice(bestB, 1);
    energies.splice(bestB, 1);
  }

  // 2. Single-node reassignment hill-climbing until convergence.
  const assign = new Int32Array(n);
  const rebuildAssign = () => {
    for (let c = 0; c < clusters.length; c++) for (const v of clusters[c]) assign[v] = c;
  };
  rebuildAssign();
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let v = 0; v < n; v++) {
      const curC = assign[v];
      const without = clusters[curC].filter((x) => x !== v);
      const curE = energies[curC];
      const withoutE = clusterEnergy(without, n, base, pos, neg);
      let bestDelta = 0;
      let bestTarget = curC; // -1 means new singleton
      let bestTargetE = curE;

      // Option: move to own singleton (if not already a singleton).
      if (without.length > 0) {
        const dSingle = withoutE - curE;
        if (dSingle > bestDelta) {
          bestDelta = dSingle;
          bestTarget = -1;
          bestTargetE = 0;
        }
      }
      // Option: move to another existing cluster.
      for (let c = 0; c < clusters.length; c++) {
        if (c === curC) continue;
        const withV = [...clusters[c], v];
        const withE = clusterEnergy(withV, n, base, pos, neg);
        const delta = withoutE + withE - curE - energies[c];
        if (delta > bestDelta) {
          bestDelta = delta;
          bestTarget = c;
          bestTargetE = withE;
        }
      }
      if (bestTarget !== curC) {
        moved = true;
        clusters[curC] = without;
        energies[curC] = withoutE;
        if (bestTarget === -1) {
          clusters.push([v]);
          energies.push(0);
        } else {
          clusters[bestTarget] = [...clusters[bestTarget], v];
          energies[bestTarget] = bestTargetE;
        }
        if (clusters[curC].length === 0) {
          clusters.splice(curC, 1);
          energies.splice(curC, 1);
        }
        rebuildAssign();
      }
    }
    if (!moved) break;
  }

  let bestMapScore = energies.reduce((a, b) => a + b, 0);
  let bestMap = clusters.map((c) => c.slice());

  // 3. Deterministic Rao-Blackwellized Gibbs sweeps for co-clustering marginals.
  let rng = 0x9e3779b9 ^ (n * 2654435761);
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };
  const coSum = new Float64Array(n * n);
  const sweeps = 24;
  for (let sweep = 0; sweep < sweeps; sweep++) {
    for (let v = 0; v < n; v++) {
      const curC = assign[v];
      const without = clusters[curC].filter((x) => x !== v);
      const withoutE = clusterEnergy(without, n, base, pos, neg);
      // Candidate targets: every remaining non-empty cluster plus a fresh singleton.
      const candClusters: number[][] = [];
      const candIdx: number[] = [];
      const candDelta: number[] = [];
      const candNewE: number[] = [];
      for (let c = 0; c < clusters.length; c++) {
        const mem = c === curC ? without : clusters[c];
        if (!mem.length) continue;
        const baseE = c === curC ? withoutE : energies[c];
        const withV = [...mem, v];
        const withE = clusterEnergy(withV, n, base, pos, neg);
        candClusters.push(mem);
        candIdx.push(c);
        candDelta.push(withE - baseE);
        candNewE.push(withE);
      }
      // Fresh singleton option has delta = 0.
      candClusters.push([]);
      candIdx.push(-1);
      candDelta.push(0);
      candNewE.push(0);

      let maxD = -Infinity;
      for (const d of candDelta) if (d > maxD) maxD = d;
      const probs = new Float64Array(candDelta.length);
      let Z = 0;
      for (let i = 0; i < candDelta.length; i++) {
        const w = Math.exp(candDelta[i] - maxD);
        probs[i] = w;
        Z += w;
      }
      for (let i = 0; i < probs.length; i++) probs[i] /= Z;

      // Accumulate exact Rao-Blackwellized co-clustering expectation for node v against every other node.
      for (let i = 0; i < candClusters.length; i++) {
        const pr = probs[i];
        if (pr <= 0) continue;
        for (const u of candClusters[i]) {
          const a = u < v ? u : v;
          const b = u < v ? v : u;
          coSum[a * n + b] += pr;
        }
      }

      // Sample next assignment for v.
      let r = rand();
      let pick = probs.length - 1;
      for (let i = 0; i < probs.length; i++) {
        r -= probs[i];
        if (r <= 0) {
          pick = i;
          break;
        }
      }
      const target = candIdx[pick];
      if (target !== curC) {
        clusters[curC] = without;
        energies[curC] = withoutE;
        if (target === -1) {
          clusters.push([v]);
          energies.push(0);
        } else {
          clusters[target] = [...clusters[target], v];
          energies[target] = candNewE[pick];
        }
        if (clusters[curC].length === 0) {
          clusters.splice(curC, 1);
          energies.splice(curC, 1);
        }
        rebuildAssign();
        const totalE = energies.reduce((a, b) => a + b, 0);
        if (totalE > bestMapScore) {
          bestMapScore = totalE;
          bestMap = clusters.map((c) => c.slice());
        }
      }
    }
  }

  const marginals = new Map<string, number>();
  // Each unordered pair (i, j) was updated twice per sweep (once when visiting i, once when visiting j).
  const denom = 2 * sweeps;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      marginals.set(edgeKey(sides[i], sides[j]), Math.min(1, Math.max(0, coSum[i * n + j] / denom)));
    }
  }
  return { mapClusters: bestMap.map((c) => c.map((i) => sides[i])), marginals };
}
