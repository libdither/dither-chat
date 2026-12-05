/**
 * Offline held-out evaluation for Same person? (docs/same-person.md).
 *
 * Splits already-merged multi-network people back into their separate per-network sides (via `matches.ts`
 * `MatchEvalOpts.splitPeople`, with zero leakage from merged person names, prior decisions, or cached model scores),
 * runs the full production matcher against the entire hub database, and computes:
 *   - Blocking recall (Pass 1 vs Pass 2 graph propagation)
 *   - Threshold recalls (>= 15% faint, >= 35% shown, >= 60% likely, >= 90% auto-merge band)
 *   - Full-hub ranking metrics (Recall@1, Recall@3, MRR across every side in the hub)
 *   - Provable open-world precision at 35% / 60% / 90% (false positives where a split side is paired with a wrong
 *     account on a network where its true twin exists, or with another distinct ground-truth person)
 *   - Closed-world exact PR-AUC, ROC-AUC, Recall@95%P, Recall@98%P, Brier score, and 10-bin ECE across all
 *     cross-network pairs among held-out split sides
 *
 * Emits aggregate counts and scores only — never message text, names, handles, or identity ids.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { MATCH_FAINT, MATCH_SHOWN } from '@dither-chat/protocol';
import { auc, brier, reliability, type Pred } from './calibration.ts';
import { pairKey, preloadEval, run as runMatches, type EvalSnapshot } from './matches.ts';

type Row = Record<string, any>;

interface EvalGroundTruth {
  /** Multi-network non-self people (each with >= 2 distinct networks). */
  people: { personId: string; networks: P.Network[]; identIdsByNet: Map<P.Network, string[]> }[];
  /** Cross-network true pairs: `eval:<person>:<netA>` + `eval:<person>:<netB>`. */
  totalTruePairs: number;
}

export interface EvalSummary {
  label: string;
  folds: number;
  peopleCount: number;
  truePairs: number;
  /** Number of split sides across all folds. */
  splitSides: number;
  /** Average total sides in the hub per fold. */
  hubSides: number;
  /** Average Pass-1 candidate pairs per fold. */
  candidates: number;
  blockingRecall: number;
  pass1BlockingRecall: number;
  pass2OnlyRecovered: number;
  recallAt15: number;
  recallAt35: number;
  recallAt60: number;
  recallAt90: number;
  /** Full-hub per-side top-1 / top-3 / MRR (averaged over 2 * truePairs directed queries). */
  recallAt1: number;
  recallAt3: number;
  mrr: number;
  /** Provable open-world precision at 35%, 60%, 90% (true positives vs provably-wrong suggestions on split sides). */
  openPrecisionAt35: number;
  openPrecisionAt60: number;
  openPrecisionAt90: number;
  openProvableFpAt35: number;
  openProvableFpAt60: number;
  openProvableFpAt90: number;
  /** Closed-world exact metrics across all cross-network pairs among held-out split sides within each fold. */
  closedNegatives: number;
  prAuc: number;
  rocAuc: number;
  recallAtP95: number;
  recallAtP98: number;
  brierScore: number;
  ece: number;
  /** Mean wall-clock runtime per fold (ms). */
  meanMs: number;
  timingsMs: { load: number; stats: number; candidates: number; score: number; cluster: number; propagate: number };
}

export interface MissedDiagnosis {
  missedAt35: number;
  missedBlocking: number;
  blockedButBelow15: number;
  between15And35: number;
  missedWithBothAvatars: number;
  missedWithBothHashes: number;
  missedWithBothText500: number;
  missedWithBothText2k: number;
  missedWithBothAbout: number;
  topMissedNetPairs: { pair: string; missed: number; total: number }[];
}

interface HoldoutResult {
  summary: EvalSummary;
  /** Per true pair outcome (keyed only by opaque index/network pair — no names or IDs exposed in summary). */
  pairOutcomes: {
    personId: string;
    netA: P.Network;
    netB: P.Network;
    idA: string[];
    idB: string[];
    blocked: boolean;
    p: number;
    rawP: number;
    kinds: P.MatchEvidenceKind[];
  }[];
}

/** Average precision (area under precision-recall curve, exact step integral). */
export function averagePrecision(xs: readonly Pred[]): number {
  const totalPos = xs.reduce((a, x) => a + (x.y ? 1 : 0), 0);
  if (!totalPos) return NaN;
  const sorted = [...xs].sort((a, b) => b.p - a.p || Number(a.y) - Number(b.y));
  let tp = 0;
  let sumP = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].y) {
      tp++;
      sumP += tp / (i + 1);
    }
  }
  return sumP / totalPos;
}

/** Maximum recall achieved while maintaining precision >= `targetPrecision` (0 if unattainable). */
export function recallAtPrecision(xs: readonly Pred[], targetPrecision: number): number {
  const totalPos = xs.reduce((a, x) => a + (x.y ? 1 : 0), 0);
  if (!totalPos) return NaN;
  // Sort descending by p; put negatives before positives on ties for conservative (pessimistic) tie breaking.
  const sorted = [...xs].sort((a, b) => b.p - a.p || Number(a.y) - Number(b.y));
  let tp = 0;
  let best = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].y) tp++;
    // Only evaluate threshold boundaries where p changes.
    if (i + 1 < sorted.length && sorted[i + 1].p === sorted[i].p) continue;
    if (tp / (i + 1) >= targetPrecision) best = tp / totalPos;
  }
  return best;
}

/** Expected Calibration Error (weighted average |predicted - actual| across 10 bins). */
export function expectedCalibrationError(xs: readonly Pred[], bins = 10): number {
  if (!xs.length) return NaN;
  let sum = 0;
  for (const b of reliability(xs, bins)) {
    if (b.n) sum += (b.n / xs.length) * Math.abs(b.predicted - b.actual);
  }
  return sum;
}

/** Deterministic 32-bit FNV-1a hash for reproducible fold assignment independent of SQLite row order. */
function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Load all non-self merged multi-network people as ground-truth clusters. */
function loadGroundTruth(db: Database): EvalGroundTruth {
  const selfIds = new Set<string>();
  for (const r of db.query('SELECT self_identity FROM account WHERE self_identity IS NOT NULL').all() as Row[]) selfIds.add(r.self_identity);
  for (const r of db.query('SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1').all() as Row[]) selfIds.add(r.id);

  const rows = db
    .query(
      `SELECT i.id, i.network, i.person_id, i.is_bot
       FROM identity i
       JOIN person p ON p.id = i.person_id
       WHERE p.is_self = 0 AND i.network NOT IN ('t3', 'calendar')`,
    )
    .all() as { id: string; network: P.Network; person_id: string; is_bot: number }[];

  const selfPersons = new Set<string>();
  for (const r of rows) if (selfIds.has(r.id)) selfPersons.add(r.person_id);

  const byPerson = new Map<string, Map<P.Network, string[]>>();
  for (const r of rows) {
    if (r.is_bot || selfIds.has(r.id) || selfPersons.has(r.person_id)) continue;
    let m = byPerson.get(r.person_id);
    if (!m) byPerson.set(r.person_id, (m = new Map()));
    let l = m.get(r.network);
    if (!l) m.set(r.network, (l = []));
    l.push(r.id);
  }

  const people: EvalGroundTruth['people'] = [];
  let totalTruePairs = 0;
  for (const [personId, netMap] of byPerson) {
    if (netMap.size < 2) continue;
    const networks = [...netMap.keys()].sort();
    people.push({ personId, networks, identIdsByNet: netMap });
    totalTruePairs += (networks.length * (networks.length - 1)) / 2;
  }
  people.sort((a, b) => hashStr(a.personId) - hashStr(b.personId) || a.personId.localeCompare(b.personId));
  return { people, totalTruePairs };
}

interface RunHoldoutOpts {
  label?: string;
  /** Number of CV folds (1 = split all merged people at once for cold-start evaluation). */
  folds?: number;
  disableKinds?: ReadonlySet<P.MatchEvidenceKind>;
  /** Include cached `match_model` (jev) answers for non-split pairs (default false). */
  useModel?: boolean;
  /** Include `match_decision` rows for non-split pairs and learned scale fitting (default false). */
  useDecisions?: boolean;
  /** Optional shared per-fold preloaded snapshot cache so multi-ablation sweeps only scan SQLite once per fold. */
  snapshotCache?: Map<string, EvalSnapshot>;
  now?: number;
}

/** Run K-fold (or cold-start all-split) held-out evaluation against `db` (read-only). */
export function evaluateHoldout(db: Database, opts: RunHoldoutOpts = {}): HoldoutResult {
  const gt = loadGroundTruth(db);
  const foldCount = Math.max(1, Math.min(opts.folds ?? 5, gt.people.length || 1));
  const folds: EvalGroundTruth['people'][] = Array.from({ length: foldCount }, () => []);
  for (let i = 0; i < gt.people.length; i++) folds[i % foldCount].push(gt.people[i]);

  // Map every identity id to its true person_id (for provable open-world false-positive detection).
  const truePersonOfSide = new Map<string, string>();
  const networksOfSide = new Map<string, Set<P.Network>>();
  for (const r of db
    .query(`SELECT id, network, person_id FROM identity WHERE network NOT IN ('t3', 'calendar')`)
    .all() as { id: string; network: P.Network; person_id: string | null }[]) {
    const sid = r.person_id ?? r.id;
    if (r.person_id) truePersonOfSide.set(r.person_id, r.person_id);
    let nets = networksOfSide.get(sid);
    if (!nets) networksOfSide.set(sid, (nets = new Set()));
    nets.add(r.network);
  }
  const allGtPersonIds = new Set(gt.people.map((p) => p.personId));

  let blockedTotal = 0;
  let pass1BlockedTotal = 0;
  let pass2Only = 0;
  let at15 = 0;
  let at35 = 0;
  let at60 = 0;
  let at90 = 0;

  let queryCount = 0;
  let hitAt1 = 0;
  let hitAt3 = 0;
  let mrrSum = 0;

  let openTp35 = 0;
  let openFp35 = 0;
  let openTp60 = 0;
  let openFp60 = 0;
  let openTp90 = 0;
  let openFp90 = 0;

  const closedPreds: Pred[] = [];
  const pairOutcomes: HoldoutResult['pairOutcomes'] = [];
  let splitSidesTotal = 0;
  let hubSidesSum = 0;
  let candidatesSum = 0;
  let totalMs = 0;
  const timingsSum = { load: 0, stats: 0, candidates: 0, score: 0, cluster: 0, propagate: 0 };

  for (let fi = 0; fi < folds.length; fi++) {
    const foldPeople = folds[fi];
    if (!foldPeople.length) continue;
    const splitSet = new Set(foldPeople.map((p) => p.personId));
    const snapKey = `${foldCount}:${fi}:${opts.useDecisions ? 1 : 0}:${opts.useModel ? 1 : 0}`;
    let snap = opts.snapshotCache?.get(snapKey);
    if (!snap && opts.snapshotCache) {
      snap = preloadEval(db, {
        now: opts.now,
        splitPeople: splitSet,
        ignoreDecisions: !opts.useDecisions,
        ignoreModel: !opts.useModel,
      });
      opts.snapshotCache.set(snapKey, snap);
    }
    const res = runMatches(db, {
      now: opts.now,
      eval: {
        splitPeople: splitSet,
        ignoreDecisions: !opts.useDecisions,
        ignoreModel: !opts.useModel,
        disableKinds: opts.disableKinds,
        returnAllScores: true,
        ...(snap ? { preloaded: snap } : {}),
      },
    });
    const ev = res.evalScores!;
    totalMs += res.ms;
    hubSidesSum += ev.sideCount;
    candidatesSum += ev.candidateCount;
    timingsSum.load += ev.timings.load;
    timingsSum.stats += ev.timings.stats;
    timingsSum.candidates += ev.timings.candidates;
    timingsSum.score += ev.timings.score;
    timingsSum.cluster += ev.timings.cluster;
    timingsSum.propagate += ev.timings.propagate;

    const foldSides: { sid: string; personId: string; net: P.Network; personNets: Set<P.Network> }[] = [];
    const splitInfo = new Map<string, { personId: string; net: P.Network; personNets: Set<P.Network> }>();
    for (const p of foldPeople) {
      const personNets = new Set(p.networks);
      for (const net of p.networks) {
        const sid = `eval:${p.personId}:${net}`;
        const info = { personId: p.personId, net, personNets };
        foldSides.push({ sid, ...info });
        splitInfo.set(sid, info);
      }
    }
    splitSidesTotal += foldSides.length;

    // Index all scored pairs touching any split side in this fold for full-hub ranking & open-world FP analysis.
    const rankedBySide = new Map<string, { other: string; p: number }[]>();
    const addAdj = (u: string, v: string, p: number) => {
      let l = rankedBySide.get(u);
      if (!l) rankedBySide.set(u, (l = []));
      l.push({ other: v, p });
    };

    const provableFpSeen = new Set<string>();
    for (const [k, sc] of ev.scores) {
      const [u, v] = k.split('+');
      const iu = splitInfo.get(u);
      const iv = splitInfo.get(v);
      if (!iu && !iv) continue;
      if (iu) addAdj(u, v, sc.p);
      if (iv) addAdj(v, u, sc.p);

      // Check provable open-world false positives (only when the pair is NOT a true positive).
      const samePerson = iu && iv && iu.personId === iv.personId;
      if (!samePerson && sc.p >= MATCH_SHOWN && !provableFpSeen.has(k)) {
        const isProvablyWrong = (splitSide: { personId: string; net: P.Network; personNets: Set<P.Network> }, otherId: string) => {
          const otherSplit = splitInfo.get(otherId);
          if (otherSplit) return otherSplit.personId !== splitSide.personId;
          // Other side is another known ground-truth person.
          if (allGtPersonIds.has(otherId) && otherId !== splitSide.personId) return true;
          // Other side is on a network where this person already has a different ground-truth account.
          const otherNets = networksOfSide.get(otherId);
          if (otherNets) {
            for (const onet of otherNets) {
              if (onet !== splitSide.net && splitSide.personNets.has(onet)) return true;
            }
          }
          return false;
        };
        if ((iu && isProvablyWrong(iu, v)) || (iv && isProvablyWrong(iv, u))) {
          provableFpSeen.add(k);
          if (sc.p >= MATCH_SHOWN) openFp35++;
          if (sc.p >= 0.6) openFp60++;
          if (sc.p >= 0.9) openFp90++;
        }
      }
    }
    for (const l of rankedBySide.values()) l.sort((a, b) => b.p - a.p);

    // Evaluate every true cross-network pair in this fold.
    for (const p of foldPeople) {
      for (let i = 0; i < p.networks.length; i++) {
        for (let j = i + 1; j < p.networks.length; j++) {
          const netA = p.networks[i];
          const netB = p.networks[j];
          const sidA = `eval:${p.personId}:${netA}`;
          const sidB = `eval:${p.personId}:${netB}`;
          const k = pairKey(sidA, sidB);
          const inP1 = ev.pass1Candidates.has(k);
          const inP2 = ev.pass2Candidates.has(k);
          const blocked = inP1 || inP2;
          const sc = ev.scores.get(k);
          const prob = sc?.p ?? 0;

          if (inP1) pass1BlockedTotal++;
          if (blocked) blockedTotal++;
          if (!inP1 && inP2) pass2Only++;
          if (prob >= MATCH_FAINT) at15++;
          if (prob >= MATCH_SHOWN) {
            at35++;
            openTp35++;
          }
          if (prob >= 0.6) {
            at60++;
            openTp60++;
          }
          if (prob >= 0.9) {
            at90++;
            openTp90++;
          }

          closedPreds.push({ p: prob, y: true });
          pairOutcomes.push({
            personId: p.personId,
            netA,
            netB,
            idA: p.identIdsByNet.get(netA) ?? [],
            idB: p.identIdsByNet.get(netB) ?? [],
            blocked,
            p: prob,
            rawP: sc?.rawP ?? 0,
            kinds: sc?.kinds ?? [],
          });

          // Directed ranking queries across the ENTIRE hub (ignoring same-person siblings on other networks).
          for (const [src, dst] of [
            [sidA, sidB],
            [sidB, sidA],
          ]) {
            queryCount++;
            const list = rankedBySide.get(src) ?? [];
            let rank = 0;
            let found = false;
            for (const item of list) {
              const otherInfo = splitInfo.get(item.other);
              if (item.other === dst) {
                rank++;
                found = true;
                break;
              }
              // Skip other true siblings of the same person so 3-network people aren't penalized for ranking sibling #1 ahead of sibling #2.
              if (otherInfo && otherInfo.personId === p.personId) continue;
              rank++;
            }
            if (found && prob >= MATCH_FAINT) {
              if (rank === 1) hitAt1++;
              if (rank <= 3) hitAt3++;
              mrrSum += 1 / rank;
            }
          }
        }
      }
    }

    // Closed-world known negatives: all cross-network pairs between two DIFFERENT held-out people in this fold.
    for (let i = 0; i < foldSides.length; i++) {
      const a = foldSides[i];
      for (let j = i + 1; j < foldSides.length; j++) {
        const b = foldSides[j];
        if (a.personId === b.personId || a.net === b.net) continue;
        const sc = ev.scores.get(pairKey(a.sid, b.sid));
        closedPreds.push({ p: sc?.p ?? 0, y: false });
      }
    }
  }

  const nPos = gt.totalTruePairs;
  const nFoldsUsed = folds.filter((f) => f.length > 0).length || 1;
  const closedNegatives = closedPreds.length - nPos;

  return {
    summary: {
      label: opts.label ?? 'baseline',
      folds: nFoldsUsed,
      peopleCount: gt.people.length,
      truePairs: nPos,
      splitSides: splitSidesTotal,
      hubSides: Math.round(hubSidesSum / nFoldsUsed),
      candidates: Math.round(candidatesSum / nFoldsUsed),
      blockingRecall: nPos ? blockedTotal / nPos : NaN,
      pass1BlockingRecall: nPos ? pass1BlockedTotal / nPos : NaN,
      pass2OnlyRecovered: pass2Only,
      recallAt15: nPos ? at15 / nPos : NaN,
      recallAt35: nPos ? at35 / nPos : NaN,
      recallAt60: nPos ? at60 / nPos : NaN,
      recallAt90: nPos ? at90 / nPos : NaN,
      recallAt1: queryCount ? hitAt1 / queryCount : NaN,
      recallAt3: queryCount ? hitAt3 / queryCount : NaN,
      mrr: queryCount ? mrrSum / queryCount : NaN,
      openPrecisionAt35: openTp35 + openFp35 ? openTp35 / (openTp35 + openFp35) : 1,
      openPrecisionAt60: openTp60 + openFp60 ? openTp60 / (openTp60 + openFp60) : 1,
      openPrecisionAt90: openTp90 + openFp90 ? openTp90 / (openTp90 + openFp90) : 1,
      openProvableFpAt35: openFp35,
      openProvableFpAt60: openFp60,
      openProvableFpAt90: openFp90,
      closedNegatives,
      prAuc: averagePrecision(closedPreds),
      rocAuc: auc(closedPreds),
      recallAtP95: recallAtPrecision(closedPreds, 0.95),
      recallAtP98: recallAtPrecision(closedPreds, 0.98),
      brierScore: brier(closedPreds),
      ece: expectedCalibrationError(closedPreds),
      meanMs: Math.round(totalMs / nFoldsUsed),
      timingsMs: {
        load: Math.round(timingsSum.load / nFoldsUsed),
        stats: Math.round(timingsSum.stats / nFoldsUsed),
        candidates: Math.round(timingsSum.candidates / nFoldsUsed),
        score: Math.round(timingsSum.score / nFoldsUsed),
        cluster: Math.round(timingsSum.cluster / nFoldsUsed),
        propagate: Math.round(timingsSum.propagate / nFoldsUsed),
      },
    },
    pairOutcomes,
  };
}

/** Aggregate diagnosis of missed true pairs (< 35%) to measure headroom for new signals (avatars, text, profiles). */
export function diagnoseMissed(db: Database, outcomes: HoldoutResult['pairOutcomes']): MissedDiagnosis {
  const wantedIds = new Set<string>();
  for (const o of outcomes) {
    for (const id of o.idA) wantedIds.add(id);
    for (const id of o.idB) wantedIds.add(id);
  }
  const idList = [...wantedIds];
  const jsonIds = JSON.stringify(idList);

  const hasAvatar = new Set<string>();
  for (const r of db
    .query(`SELECT id FROM identity WHERE id IN (SELECT value FROM json_each(?)) AND avatar_url IS NOT NULL AND avatar_url != ''`)
    .all(jsonIds) as { id: string }[]) {
    hasAvatar.add(r.id);
  }
  const hasHash = new Set<string>();
  for (const r of db
    .query(`SELECT identity_id AS id FROM picture_hash WHERE identity_id IN (SELECT value FROM json_each(?)) AND hash IS NOT NULL`)
    .all(jsonIds) as { id: string }[]) {
    hasHash.add(r.id);
  }
  const hasAbout = new Set<string>();
  for (const r of db
    .query(`SELECT target_id AS id FROM about WHERE target_id IN (SELECT value FROM json_each(?))`)
    .all(jsonIds) as { id: string }[]) {
    hasAbout.add(r.id);
  }
  const charsById = new Map<string, number>();
  for (const r of db
    .query(
      `SELECT author_id AS id, SUM(length(body)) AS chars
       FROM message
       WHERE author_id IN (SELECT value FROM json_each(?)) AND deleted = 0 AND body IS NOT NULL AND length(body) > 0
       GROUP BY author_id`,
    )
    .all(jsonIds) as { id: string; chars: number }[]) {
    charsById.set(r.id, r.chars ?? 0);
  }

  const sideChars = (ids: string[]) => ids.reduce((a, id) => a + (charsById.get(id) ?? 0), 0);
  const netCounts = new Map<string, { missed: number; total: number }>();

  let missedAt35 = 0;
  let missedBlocking = 0;
  let blockedButBelow15 = 0;
  let between15And35 = 0;
  let missedWithBothAvatars = 0;
  let missedWithBothHashes = 0;
  let missedWithBothText500 = 0;
  let missedWithBothText2k = 0;
  let missedWithBothAbout = 0;

  for (const o of outcomes) {
    const np = o.netA < o.netB ? `${o.netA}↔${o.netB}` : `${o.netB}↔${o.netA}`;
    let nc = netCounts.get(np);
    if (!nc) netCounts.set(np, (nc = { missed: 0, total: 0 }));
    nc.total++;
    if (o.p >= MATCH_SHOWN) continue;
    missedAt35++;
    nc.missed++;
    if (!o.blocked) missedBlocking++;
    else if (o.p < MATCH_FAINT) blockedButBelow15++;
    else between15And35++;

    if (o.idA.some((id) => hasAvatar.has(id)) && o.idB.some((id) => hasAvatar.has(id))) missedWithBothAvatars++;
    if (o.idA.some((id) => hasHash.has(id)) && o.idB.some((id) => hasHash.has(id))) missedWithBothHashes++;
    if (o.idA.some((id) => hasAbout.has(id)) && o.idB.some((id) => hasAbout.has(id))) missedWithBothAbout++;
    const ca = sideChars(o.idA);
    const cb = sideChars(o.idB);
    if (ca >= 500 && cb >= 500) missedWithBothText500++;
    if (ca >= 2000 && cb >= 2000) missedWithBothText2k++;
  }

  const topMissedNetPairs = [...netCounts.entries()]
    .filter(([, v]) => v.missed > 0)
    .map(([pair, v]) => ({ pair, ...v }))
    .sort((a, b) => b.missed - a.missed || b.total - a.total)
    .slice(0, 12);

  return {
    missedAt35,
    missedBlocking,
    blockedButBelow15,
    between15And35,
    missedWithBothAvatars,
    missedWithBothHashes,
    missedWithBothText500,
    missedWithBothText2k,
    missedWithBothAbout,
    topMissedNetPairs,
  };
}
