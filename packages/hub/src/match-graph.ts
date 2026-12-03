/**
 * Stage 3 graph-structural signals, iterative cross-network belief propagation, and calibrated epistemic uncertainty
 * for Same person? (docs/same-person.md).
 *
 * 1. Cross-network rare place / community overlap (`placeOverlapLLR`): scores matching non-generic group/server names
 *    across different networks using empirical-Bayes IDF, damped when shared friends already explain the connection.
 * 2. Iterative soft-bridge propagation (`propagateBridges`): promotes Pass-1 high-confidence MAP-consistent matches
 *    into provisional cross-network bridges, discovering 2-hop mutual contacts (and new candidate pairs) even before
 *    the user manually merges the bridge people.
 * 3. Crowd-stranger isolation (`crowdStrangerPenalty`): reflects the lower base rate when a side is only passively
 *    observed in large public servers (>= 40 members) with no DMs, no small groups, no hard links, and zero shared
 *    social context with the other account.
 * 4. Calibrated uncertainty moderation (`moderateLogOdds`): applies David MacKay's logistic-normal integral
 *    approximation `1 / sqrt(1 + (pi / 8) * sigma^2)` to positive log-odds so single-modality matches with unfetched
 *    profiles stay humble instead of claiming 99%, while hard proofs and multi-signal matches stay sharp.
 */

import type * as P from '@dither-chat/protocol';
import { SOFT_TAU } from './match-info.ts';

export interface GraphSide {
  id: string;
  name: string;
  networks: Set<P.Network>;
  around: Map<string, number>;
  direct: boolean;
  /** Smallest group/server size this side shares with you (2 if direct DM or profile friend, Infinity if none). */
  minGroupSize: number;
  places: Set<string>;
}

export interface BridgeSeed {
  a: string;
  b: string;
  p: number;
}

export interface PropagatedFriends {
  /** Additional Adamic-Adar log-odds from provisional cross-network bridges. */
  weight: number;
  /** Display names of the provisional bridge contacts (deduplicated). */
  names: string[];
  /** Number of distinct provisional bridge clusters shared by this pair. */
  count: number;
}

/** Generic channel/group names that carry no cross-network identity signal. */
const GENERIC_PLACES = new Set([
  'general',
  'random',
  'announcements',
  'announcement',
  'welcome',
  'rules',
  'chat',
  'main',
  'lobby',
  'lounge',
  'offtopic',
  'memes',
  'music',
  'gaming',
  'games',
  'news',
  'help',
  'support',
  'home',
  'friends',
  'family',
  'work',
  'team',
  'office',
  'inbox',
  'direct',
  'group',
  'community',
  'social',
  'discussion',
  'questions',
  'feedback',
  'introductions',
  'intros',
  'events',
  'media',
  'links',
  'resources',
  'projects',
  'dev',
  'tech',
  'bot',
  'bots',
]);

/** Normalize a server/group name for cross-network place matching. */
export function normPlace(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, '')
    .trim();
}

/**
 * Score cross-network shared place/group names by empirical-Bayes IDF.
 * Only fires when `a` and `b` share no non-email network (same-network server overlap is not cross-network evidence)
 * and ignores generic or overly large (> 30 sides) places.
 */
export function placeOverlapLLR(
  a: Pick<GraphSide, 'networks' | 'places'>,
  b: Pick<GraphSide, 'networks' | 'places'>,
  placeDf: Map<string, number>,
  totalSides: number,
  alreadyHasFriends: boolean,
): { weight: number; names: string[] } | null {
  // Same-network groups are already represented by `around`; cross-network place names bridge distinct platforms.
  for (const net of a.networks) if (net !== 'email' && b.networks.has(net)) return null;
  if (!a.places.size || !b.places.size) return null;

  const aNorm = new Map<string, string>();
  for (const raw of a.places) {
    const k = normPlace(raw);
    if (k.length >= 4 && !GENERIC_PLACES.has(k) && !aNorm.has(k)) aNorm.set(k, raw);
  }
  if (!aNorm.size) return null;

  const shared: { raw: string; llr: number }[] = [];
  const seen = new Set<string>();
  for (const raw of b.places) {
    const k = normPlace(raw);
    if (!k || seen.has(k) || !aNorm.has(k)) continue;
    seen.add(k);
    const df = placeDf.get(k) ?? 2;
    if (df > 30) continue;
    const llr = Math.max(0, 0.42 * Math.log((totalSides + 20) / Math.max(2, df)) - 0.85);
    if (llr >= 0.35) shared.push({ raw: aNorm.get(k)!, llr });
  }
  if (!shared.length) return null;

  shared.sort((x, y) => y.llr - x.llr);
  let sum = 0;
  for (let i = 0; i < Math.min(3, shared.length); i++) sum += shared[i].llr / (1 + 0.6 * i);
  // Damp when shared friends already scored on this pair to avoid double-counting the same social circle.
  const damped = alreadyHasFriends ? sum * 0.5 : sum;
  const weight = Math.min(1.8, damped);
  if (weight < 0.4) return null;
  return { weight, names: shared.slice(0, 2).map((x) => x.raw) };
}

/** Minimum Pass-1 probability for a provisional pair to act as a soft cross-network graph bridge. */
const BRIDGE_MIN_P = 0.75;
/** Conservative discount on provisional (unmerged) bridges relative to confirmed merged friends. */
const BRIDGE_DISCOUNT = 0.72;
/** Maximum log-odds contributed by soft-bridge mutual contacts on a single pair. */
const MAX_SOFT_FRIENDS = 3.0;
/** Cap on neighbors scanned per bridge side so huge groups never blow up runtime. */
const MAX_BRIDGE_NEIGHBORS = 60;

const pairKeyOf = (a: string, b: string) => (a < b ? `${a}+${b}` : `${b}+${a}`);

/**
 * Iterative 2-hop belief propagation across high-confidence provisional matches:
 * If `a` hangs out with `u`, `b` hangs out with `v`, and `(u, v)` is a high-confidence Pass-1 match (in the same MAP
 * cluster), then `(u, v)` provides a soft Adamic-Adar mutual-contact signal between `a` and `b`.
 *
 * Also returns newly discovered cross-network candidate pair keys that share >= 2 strong provisional bridges.
 */
export function propagateBridges(
  sides: Map<string, GraphSide>,
  seedPairs: readonly BridgeSeed[],
  clusterIdOf: Map<string, number>,
  totalSides: number,
): { scores: Map<string, PropagatedFriends>; discovered: Set<string> } {
  // Keep only mutually consistent (same MAP cluster) high-confidence bridges.
  const bridges = seedPairs.filter((e) => {
    if (e.p < BRIDGE_MIN_P || e.a === e.b) return false;
    const ca = clusterIdOf.get(e.a);
    const cb = clusterIdOf.get(e.b);
    if (ca !== undefined && cb !== undefined && ca !== cb) return false;
    const sa = sides.get(e.a);
    const sb = sides.get(e.b);
    return !!(sa && sb && sa.around.size > 0 && sb.around.size > 0);
  });

  if (!bridges.length) return { scores: new Map(), discovered: new Set() };

  // Per candidate pair key: map from bridge-cluster tag -> strongest contribution & bridge name.
  const acc = new Map<string, Map<string, { contrib: number; name: string; strong: boolean }>>();

  for (const br of bridges) {
    const u = sides.get(br.a)!;
    const v = sides.get(br.b)!;
    const cid = clusterIdOf.get(br.a);
    const bridgeTag = cid !== undefined ? `c:${cid}` : pairKeyOf(br.a, br.b);
    const deg = Math.max(2, u.around.size + v.around.size + 1);
    const invDeg = Math.log((totalSides + 20) / deg);
    if (invDeg <= 0) continue;

    // Take the strongest local ties around each bridge side.
    const nearU = [...u.around.entries()].sort((x, y) => y[1] - x[1]).slice(0, MAX_BRIDGE_NEIGHBORS);
    const nearV = [...v.around.entries()].sort((x, y) => y[1] - x[1]).slice(0, MAX_BRIDGE_NEIGHBORS);
    const bName = u.name.length <= v.name.length ? u.name : v.name;

    for (const [aId, wa] of nearU) {
      if (aId === br.b) continue;
      const sa = sides.get(aId);
      if (!sa) continue;
      // If `a` is already directly linked to `v`, `v` is already counted as a confirmed friend or direct tie.
      if (sa.around.has(br.b)) continue;
      for (const [bId, wb] of nearV) {
        if (bId === aId || bId === br.a) continue;
        const sb = sides.get(bId);
        if (!sb || sb.around.has(br.a)) continue;
        // Never double-count if `a` and `b` already share `u` or `v` directly.
        if (sa.around.has(bId) && sb.around.has(aId)) continue;
        const k = pairKeyOf(aId, bId);
        const contrib = BRIDGE_DISCOUNT * br.p * Math.min(wa, wb) * invDeg;
        if (contrib <= 0.05) continue;
        let byBridge = acc.get(k);
        if (!byBridge) acc.set(k, (byBridge = new Map()));
        const prev = byBridge.get(bridgeTag);
        if (!prev || contrib > prev.contrib) {
          byBridge.set(bridgeTag, { contrib, name: bName, strong: br.p >= 0.8 });
        }
      }
    }
  }

  const scores = new Map<string, PropagatedFriends>();
  const discovered = new Set<string>();

  for (const [k, byBridge] of acc) {
    const items = [...byBridge.values()].sort((x, y) => y.contrib - x.contrib);
    let sum = 0;
    for (let i = 0; i < items.length; i++) sum += (SOFT_TAU * items[i].contrib) / (1 + 0.28 * i);
    const weight = Math.min(MAX_SOFT_FRIENDS, sum);
    if (weight < 0.45) continue;
    const names: string[] = [];
    for (const it of items) {
      if (names.length >= 3) break;
      if (!names.includes(it.name)) names.push(it.name);
    }
    scores.set(k, { weight, names, count: items.length });

    // Discover brand-new cross-network candidate pairs when >= 2 strong provisional bridges connect them.
    const strongCount = items.filter((it) => it.strong).length;
    if (strongCount >= 2 && weight >= 0.65) {
      const [x, y] = k.split('+');
      const sx = sides.get(x);
      const sy = sides.get(y);
      if (sx && sy && ![...sx.networks].some((net) => net !== 'email' && sy.networks.has(net))) {
        discovered.add(k);
      }
    }
  }

  return { scores, discovered };
}

/**
 * Passive public-server isolation penalty:
 * When a side is ONLY passively observed in large servers (>= 40 members, never DMed, no small-group ties) and a pair
 * rests purely on soft text/name clues with zero hard links, zero picture match, zero shared friends, and zero shared
 * places, reflect the much larger stranger pool (`-0.75 * ln(min(size, 600) / 30)`, capped at `-1.6` nats).
 */
export function crowdStrangerPenalty(
  a: Pick<GraphSide, 'direct' | 'around' | 'minGroupSize'>,
  b: Pick<GraphSide, 'direct' | 'around' | 'minGroupSize'>,
  hasCorroboration: boolean,
): { weight: number; text: string } | null {
  if (hasCorroboration) return null;
  const isCrowdOnly = (s: Pick<GraphSide, 'direct' | 'around' | 'minGroupSize'>) => !s.direct && s.around.size === 0 && Number.isFinite(s.minGroupSize) && s.minGroupSize >= 40;
  const sizeA = isCrowdOnly(a) ? a.minGroupSize : 0;
  const sizeB = isCrowdOnly(b) ? b.minGroupSize : 0;
  const worst = Math.max(sizeA, sizeB);
  if (worst < 40) return null;
  const weight = -Math.min(1.6, 0.75 * Math.log(Math.min(worst, 600) / 30));
  if (weight > -0.25) return null;
  return {
    weight,
    text: `Only seen in a large server (${worst}+ members) with no shared contacts`,
  };
}

/**
 * Epistemic uncertainty moderation (MacKay's logistic-normal approximation `kappa = 1 / sqrt(1 + (pi / 8) * sigma^2)`).
 *
 * Pulls overconfident positive log-odds back toward the middle when a pair relies on only a single soft modality
 * (e.g. name-only with unfetched profiles), while leaving hard proofs (`claims`, `contact`, `bridge`), multi-signal
 * corroboration, and negative log-odds untouched.
 */
export function moderateLogOdds(
  z: number,
  opts: {
    hasHardLink: boolean;
    positiveKinds: readonly P.MatchEvidenceKind[];
    hasStrongPicture: boolean;
    hasStrongFriends: boolean;
    missingProfiles: number;
    missingPictures: boolean;
  },
): { zMod: number; delta: number; reason?: string } {
  if (z <= 0 || opts.hasHardLink) return { zMod: z, delta: 0 };
  const distinct = new Set(opts.positiveKinds.filter((k) => k !== 'against'));
  let sigma2 = 0;
  if (distinct.size >= 3) {
    sigma2 = 0.08;
  } else if (distinct.size === 2) {
    sigma2 = 0.18;
  } else if (distinct.size === 1) {
    if (opts.hasStrongPicture || opts.hasStrongFriends) {
      sigma2 = 0.25;
    } else {
      sigma2 = 0.85 + Math.min(2, opts.missingProfiles) * 0.22 + (opts.missingPictures ? 0.18 : 0);
    }
  } else {
    return { zMod: z, delta: 0 };
  }

  const kappa = 1 / Math.sqrt(1 + (Math.PI / 8) * sigma2);
  const zMod = z * kappa;
  const delta = zMod - z;
  if (Math.abs(delta) < 0.2) return { zMod: z, delta: 0 };
  const reason =
    distinct.size === 1
      ? opts.missingProfiles > 0 || opts.missingPictures
        ? 'Single-signal match with missing profile or picture data — held back until corroborated'
        : 'Single-signal match — held back until another signal corroborates it'
      : 'Moderate uncertainty across soft signals';
  return { zMod, delta, reason };
}
