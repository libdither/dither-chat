/**
 * Information-theoretic scoring primitives for Same person? (docs/same-person.md):
 *
 * Every signal is scored as a tempered log-likelihood ratio (natural log-odds, nats) against an empirical-Bayes null:
 *   q(x) = max(k / (N + 2), 1 / (N + exp(s0(x))))
 * where `k` is how many *other* sides in the hub share `x`, `N` is the hub's side count, and `s0(x)` is the intrinsic
 * surprisal from a smoothed character-bigram language model trained on the hub's own vocabulary.
 *
 * The base prior scales with hub size `N`, so common names fade out automatically as a hub grows while genuinely rare
 * names, handles, bio words, low-degree shared friends, and explicit links stay well-calibrated across hub sizes.
 */

/** Generalized-Bayes tempering factor for soft signals (names, handles, bios, friends) to guard against feature correlation. */
export const SOFT_TAU = 0.65;

/** Baseline English letter percentages for smoothing the character-bigram LM on small hubs. */
const ENG_FREQ: Record<string, number> = {
  e: 12.0,
  t: 9.1,
  a: 8.2,
  o: 7.5,
  i: 7.0,
  n: 6.7,
  s: 6.3,
  r: 6.0,
  h: 6.1,
  l: 4.0,
  d: 4.3,
  c: 2.8,
  u: 2.8,
  m: 2.4,
  f: 2.2,
  p: 1.9,
  g: 2.0,
  w: 2.4,
  y: 2.0,
  b: 1.5,
  v: 1.0,
  k: 0.8,
  x: 0.15,
  j: 0.15,
  q: 0.1,
  z: 0.07,
};

function charPrior(ch: string): number {
  if (ch === '$') return 0.14;
  const f = ENG_FREQ[ch];
  if (f !== undefined) return 0.82 * (f / 100);
  if (ch >= '0' && ch <= '9') return 0.004;
  return 0.002;
}

/**
 * Population-scaled prior log-odds before seeing any evidence.
 * Scales smoothly from ~-3.1 nats on a tiny 10-person hub to ~-6.5 nats on a 10,000-side hub.
 */
export function priorLogOdds(sideCount: number): number {
  return -SOFT_TAU * Math.log((Math.max(0, sideCount) + 40) / 0.42);
}

/**
 * Empirical-Bayes null frequency of a value observed on two candidate sides in a population of size `total`:
 * `kOther` is the estimated count of *distinct third-party people* who also have the value, and `s0` is its intrinsic
 * surprisal `ln(1 / q0)` in nats from the character model (or domain/contact prior).
 */
export function nullFreq(kOther: number, total: number, s0: number): number {
  const k = Math.max(0, kOther);
  const n = Math.max(0, total);
  return Math.max(k / (n + 40), 1 / (n + Math.exp(s0)));
}

/** Tempered log-likelihood ratio (in nats) for a soft match signal with optional noisy-channel edit cost. */
export function softMatchLLR(kOther: number, total: number, s0: number, reuseProb: number, editCostNats = 0): number {
  const q = nullFreq(kOther, total, s0);
  return Math.max(0, SOFT_TAU * (-Math.log(q) - editCostNats) + Math.log(reuseProb));
}

/**
 * Character-bigram language model trained on normalized tokens in the hub, smoothed toward English letter frequencies.
 * Lets the matcher distinguish intrinsically common short strings (`alex`, `john`) from rare ones (`mothlight`,
 * `delphine quarry`) even on small hubs where both have `df = 2`.
 */
export class CharLM {
  private bi = new Map<string, number>();
  private tot = new Map<string, number>();
  /** Strong smoothing keeps tiny hubs anchored to the baseline letter distribution instead of overfitting to one pair. */
  private readonly smooth = 80;

  constructor(tokens: Iterable<string>) {
    const uniq = new Set<string>();
    for (const raw of tokens) if (raw) uniq.add(raw);
    for (const raw of uniq) {
      let prev = '^';
      for (let i = 0; i <= raw.length; i++) {
        const ch = i < raw.length ? raw[i] : '$';
        const key = prev + ch;
        this.bi.set(key, (this.bi.get(key) ?? 0) + 1);
        this.tot.set(prev, (this.tot.get(prev) ?? 0) + 1);
        prev = ch;
      }
    }
  }

  /** Raw self-information `-ln P(word)` in nats under the smoothed character-bigram model. */
  entropy(word: string): number {
    if (!word) return 0;
    let h = 0;
    let prev = '^';
    for (let i = 0; i <= word.length; i++) {
      const ch = i < word.length ? word[i] : '$';
      const c = this.bi.get(prev + ch) ?? 0;
      const t = this.tot.get(prev) ?? 0;
      const p = (c + this.smooth * charPrior(ch)) / (t + this.smooth);
      h -= Math.log(p);
      prev = ch;
    }
    return h;
  }

  /**
   * Intrinsic surprisal `s0 = ln(1 / q0)` of a single normalized token (name word or handle).
   * Human names/handles are Zipfian rather than uniform random strings, so effective surprisal scales sublinearly
   * with raw character entropy (`0.36 * H`, capped at `9.0` nats so a single name token alone cannot claim 99.9%).
   */
  tokenSurprisal(token: string, cap = 9.0): number {
    if (!token) return 2.5;
    return Math.min(cap, Math.max(2.5, 0.36 * this.entropy(token)));
  }

  /**
   * Intrinsic surprisal of a full name or multi-token string: combines its tokens with a mild correlation discount
   * (`0.78` for additional tokens, since first/last names correlate culturally), capped at `9.2` nats.
   */
  phraseSurprisal(parts: readonly string[], cap = 9.2): number {
    const scores = parts
      .filter((t) => t.length > 0)
      .map((t) => this.tokenSurprisal(t, cap))
      .sort((a, b) => b - a);
    if (!scores.length) return 3.0;
    let sum = scores[0];
    for (let i = 1; i < Math.min(3, scores.length); i++) sum += 0.78 * scores[i];
    return Math.min(cap, sum);
  }
}

/** Optimal string alignment (Damerau-Levenshtein) edit distance, early-exiting once distance exceeds `max`. */
export function editDistance(a: string, b: string, max = 4): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  if (!la) return lb;
  if (!lb) return la;
  let prev2 = new Int16Array(lb + 1);
  let prev1 = new Int16Array(lb + 1);
  let cur = new Int16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev1[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let v = Math.min(prev1[j] + 1, cur[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = cur;
    cur = tmp;
  }
  return prev1[lb];
}

/**
 * Noisy-channel edit cost (in nats) to transform one normalized name/handle into another.
 * Trailing-digit differences (`pippa22` ↔ `pippa`) are much cheaper than arbitrary character edits.
 * Returns `null` when the strings are too far apart to treat as noisy copies.
 */
export function channelEditCost(a: string, b: string): { core: string; cost: number; kind: 'exact' | 'digits' | 'edit'; dist: number } | null {
  if (a === b) return { core: a, cost: 0, kind: 'exact', dist: 0 };
  const bareA = a.replace(/\d+$/, '');
  const bareB = b.replace(/\d+$/, '');
  if (bareA.length >= 4 && bareA === bareB) {
    // Both have digits stripped to the same non-trivial stem (`ravi22` vs `ravi99` or `pippa22` vs `pippa`).
    const bothHadDigits = bareA !== a && bareB !== b;
    return { core: bareA, cost: bothHadDigits ? 1.8 : 1.0, kind: 'digits', dist: Math.abs(a.length - b.length) || 1 };
  }
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen < 5) return null;
  const maxEdits = maxLen >= 10 ? 2 : 1;
  const dist = editDistance(a, b, maxEdits);
  if (dist > maxEdits || dist / maxLen > 0.22) return null;
  const core = a.length <= b.length ? a : b;
  // Each arbitrary character edit costs ~3.4 nats of channel uncertainty.
  return { core, cost: dist * 3.4, kind: 'edit', dist };
}
