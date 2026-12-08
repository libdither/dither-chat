/**
 * Chat-history mining signals for Same person? (docs/same-person.md):
 *
 * Reads only local SQLite history (`message`) to extract three high-precision identity signals:
 *   1. Explicit self-claims in messages authored by a side ("my github is …", "add me on signal +1 …", "my email is …"),
 *      strictly requiring a first-person cue right before the handle/link/contact so third-party mentions are ignored.
 *   2. Cross-posted rare URLs shared by 2–3 sides across different networks within a 7-day window (ignoring viral links
 *      shared by 4+ sides and generic root URLs).
 *   3. Diurnal / timezone activity fingerprints (24-hour smoothed UTC histograms for active sides with >= 40 messages):
 *      mild corroboration for matching schedules and a clean negative penalty for inverted sleep schedules.
 */

import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { readRollup, tableWatermarks, type RollupSave } from './rollup-cache.ts';

export interface ChatClaim {
  /** Normalized key matching `ownKeys` / `claimsOf`: `site:handle`, `phone:<digits>`, `email:<addr>`, or `domain:<host>`. */
  key: string;
  /** Short plain-English explanation for the match card. */
  text: string;
}

export interface SharedUrlHit {
  /** Display-safe shortened URL (host + path prefix). */
  display: string;
  /** Number of distinct rare URLs cross-posted by this pair within the window. */
  count: number;
}

export interface DiurnalProfile {
  /** Total non-deleted messages counted for this side. */
  total: number;
  /** Circularly smoothed 24-bin L2-normalized UTC hour-of-day activity vector. */
  vec: Float64Array;
}

interface HistorySignals {
  /** Explicit self-claims extracted from messages authored by each side. */
  claimsBySide: Map<string, ChatClaim[]>;
  /** Pair key (`a+b`) -> rare URL(s) cross-posted across different networks within 7 days. */
  sharedUrls: Map<string, SharedUrlHit>;
  /** Diurnal 24-hour UTC activity profile per side (only populated for sides with >= 40 messages). */
  diurnal: Map<string, DiurnalProfile>;
}

const FIRST_PERSON = /\b(?:my|i'm|i am|im|find me|add me|reach me|dm me|hit me up|follow me|here's my|heres my|this is my|that's my)\b/i;

const SELF_HANDLE =
  /\b(?:my|i'm|im|find me on|add me on|reach me on|dm me on|follow me on)\s+(?:the\s+)?(github|gh|twitter|x|telegram|tg|discord|instagram|ig|insta|bluesky|bsky|reddit|substack|signal|matrix)\s*(?:is|:|handle(?:\s+is)?|username(?:\s+is)?|account(?:\s+is)?|@)?\s*@?([a-zA-Z0-9_][a-zA-Z0-9_.-]{2,31})\b/gi;

const SITE_MAP: Record<string, string> = {
  github: 'github',
  gh: 'github',
  twitter: 'x',
  x: 'x',
  telegram: 'telegram',
  tg: 'telegram',
  discord: 'discord',
  instagram: 'instagram',
  ig: 'instagram',
  insta: 'instagram',
  bluesky: 'bluesky',
  bsky: 'bluesky',
  reddit: 'reddit',
  substack: 'substack',
  signal: 'signal',
  matrix: 'matrix',
};

const SELF_URL_SITES: { re: RegExp; site: string; label: string }[] = [
  { re: /(?:https?:\/\/)?(?:www\.)?(?:twitter\.com|x\.com)\/([a-zA-Z0-9_]{3,20})(?:[/?#]|$)/gi, site: 'x', label: 'x.com/' },
  { re: /(?:https?:\/\/)?(?:www\.)?github\.com\/([a-zA-Z0-9-]{3,39})(?:[/?#]|$)/gi, site: 'github', label: 'github.com/' },
  { re: /(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]{4,32})(?:[/?#]|$)/gi, site: 'telegram', label: 't.me/' },
  { re: /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([a-zA-Z0-9_.]{3,30})(?:[/?#]|$)/gi, site: 'instagram', label: 'instagram.com/' },
  { re: /(?:https?:\/\/)?bsky\.app\/profile\/([a-zA-Z0-9.-]{3,60})(?:[/?#]|$)/gi, site: 'bluesky', label: 'Bluesky ' },
];

const SELF_EMAIL = /\b([a-zA-Z0-9._%+-]{2,}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g;
const SELF_PHONE = /(?:\+\d[\d\s().-]{7,18}\d|\(\d{3}\)\s*\d{3}[\s.-]?\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b)/g;
const SELF_SITE = /\b(?:my|here's my|heres my)\s+(?:site|website|blog|homepage|portfolio)\s*(?:is|:)?\s*(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=[\s/?#),.;"'<>]|$)/gi;

const GENERIC_HANDLE_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'here',
  'there',
  'same',
  'new',
  'old',
  'account',
  'profile',
  'handle',
  'username',
  'name',
  'link',
  'page',
  'post',
  'status',
  'home',
  'explore',
  'settings',
  'about',
  'help',
  'login',
  'signup',
  'intent',
  'share',
]);

const cleanHandle = (raw: string) => raw.trim().replace(/^@/, '').replace(/[.,;:!?)]+$/, '').toLowerCase();

/** Extract explicit first-person identity claims from one message authored by a side. */
export function extractSelfClaims(
  body: string,
  phoneKey: (s: string) => string | null,
  domainKey: (s: string) => string | null,
): ChatClaim[] {
  if (!body || body.length < 8 || !FIRST_PERSON.test(body)) return [];
  const out = new Map<string, ChatClaim>();
  const add = (key: string, text: string) => {
    if (!out.has(key)) out.set(key, { key, text });
  };

  // 1. Explicit "my <platform> is <handle>" statements.
  SELF_HANDLE.lastIndex = 0;
  for (let m = SELF_HANDLE.exec(body); m; m = SELF_HANDLE.exec(body)) {
    const site = SITE_MAP[m[1].toLowerCase()];
    const h = cleanHandle(m[2]);
    if (!site || h.length < 3 || GENERIC_HANDLE_WORDS.has(h) || /^\d+$/.test(h)) continue;
    add(`${site}:${h}`, `mentioned their ${site} handle ${h} in chat`);
  }

  // 2. Self-attributed URLs, emails, and phone numbers (require a first-person cue within 45 chars before the match).
  const hasCueBefore = (idx: number) => FIRST_PERSON.test(body.slice(Math.max(0, idx - 45), idx));

  for (const { re, site, label } of SELF_URL_SITES) {
    re.lastIndex = 0;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      if (!hasCueBefore(m.index)) continue;
      const h = cleanHandle(m[1]);
      if (h.length < 3 || GENERIC_HANDLE_WORDS.has(h)) continue;
      add(`${site}:${h}`, `shared ${label}${m[1]} as theirs in chat`);
    }
  }

  SELF_EMAIL.lastIndex = 0;
  for (let m = SELF_EMAIL.exec(body); m; m = SELF_EMAIL.exec(body)) {
    if (body[m.index - 1] === '@' || !hasCueBefore(m.index)) continue;
    const e = m[1].toLowerCase();
    add(`email:${e}`, `gave the address ${e} in chat`);
  }

  SELF_PHONE.lastIndex = 0;
  for (let m = SELF_PHONE.exec(body); m; m = SELF_PHONE.exec(body)) {
    if (!hasCueBefore(m.index)) continue;
    const p = phoneKey(m[0]);
    if (p) add(`phone:${p}`, `gave a phone number ending ${p.slice(-4)} in chat`);
  }

  SELF_SITE.lastIndex = 0;
  for (let m = SELF_SITE.exec(body); m; m = SELF_SITE.exec(body)) {
    const d = domainKey(m[1]);
    if (d) add(`domain:${d}`, `shared ${d} as their site in chat`);
  }

  return [...out.values()];
}

const HTTP_URL_RE = /https?:\/\/[^\s<>()[\]"']+/gi;
const TRACKING_PARAMS = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'si', 'ref', 'ref_src', 's', 't']);
const MEDIA_CDN_HOSTS = /(^|\.)(discordapp\.com|discordapp\.net|tenor\.com|giphy\.com|twimg\.com|fbcdn\.net|cdninstagram\.com|media\.tenor\.com)$/;

/** Normalize a URL for cross-post deduplication; returns null for root homepages or media CDNs. */
export function normalizeSharedUrl(raw: string): { key: string; display: string } | null {
  const trimmed = raw.replace(/[.,;:!?)]+$/, '');
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!host || MEDIA_CDN_HOSTS.test(host)) return null;
  const path = u.pathname.replace(/\/+$/, '');
  // Ignore bare homepages or single-char paths (too generic to indicate a cross-post).
  if (path.length < 4) return null;
  const keptParams: string[] = [];
  for (const [k, v] of u.searchParams) {
    if (!TRACKING_PARAMS.has(k.toLowerCase()) && v.length <= 80) keptParams.push(`${k}=${v}`);
  }
  keptParams.sort();
  const qs = keptParams.length ? `?${keptParams.join('&')}` : '';
  const key = `${host}${path}${qs}`.toLowerCase();
  const display = `${host}${path.length > 32 ? `${path.slice(0, 32)}…` : path}`;
  return { key, display };
}

const CROSSPOST_WINDOW_MS = 7 * 86_400_000;
const DIURNAL_MIN_MSGS = 40;
const pairKeyOf = (a: string, b: string) => (a < b ? `${a}+${b}` : `${b}+${a}`);

/** Build a circularly smoothed, L2-normalized 24-hour UTC histogram from raw hourly counts. */
export function buildDiurnalProfile(counts: ArrayLike<number>): DiurnalProfile | null {
  let total = 0;
  for (let h = 0; h < 24; h++) total += counts[h] ?? 0;
  if (total < DIURNAL_MIN_MSGS) return null;
  const vec = new Float64Array(24);
  let normSq = 0;
  for (let h = 0; h < 24; h++) {
    const sm = 0.25 * (counts[(h + 23) % 24] ?? 0) + 0.5 * (counts[h] ?? 0) + 0.25 * (counts[(h + 1) % 24] ?? 0);
    vec[h] = sm;
    normSq += sm * sm;
  }
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  for (let h = 0; h < 24; h++) vec[h] *= inv;
  return { total, vec };
}

/**
 * Compare two sides' 24-hour UTC activity fingerprints.
 * Returns a mild positive LLR (`+0.55`) when both sides are active (>= 60 msgs) with nearly identical hours,
 * a clean negative LLR (`-0.85`) when schedules are strongly inverted (cosine < 0.35), or `null` otherwise.
 */
export function diurnalLLR(
  a: DiurnalProfile | undefined,
  b: DiurnalProfile | undefined,
  hasHardLink: boolean,
  hasOtherPositive: boolean,
): { kind: 'handoff' | 'against'; text: string; weight: number } | null {
  if (!a || !b) return null;
  let dot = 0;
  for (let h = 0; h < 24; h++) dot += a.vec[h] * b.vec[h];
  if (!hasHardLink && dot < 0.35) {
    return { kind: 'against', text: 'Active at different hours of the day', weight: -0.85 };
  }
  if (hasOtherPositive && a.total >= 60 && b.total >= 60 && dot >= 0.88) {
    return { kind: 'handoff', text: 'Active during the same hours of the day', weight: 0.55 };
  }
  return null;
}

export const MATCH_HISTORY_KEY = 'match_history';
const MATCH_HISTORY_VER = 1;

interface MatchHistoryWatermark {
  maxMsgRowid: number;
  newestTs: number;
}

interface UrlPostState {
  display: string;
  /** Identity id -> latest post ts; `viral` is true once > 4 distinct identities have posted it. */
  posts: Record<string, number>;
  maxTs: number;
  viral?: true;
}

interface MatchHistorySnapshot {
  /** Identity id -> extracted self-claims (up to 12 per identity). */
  claimsByIdent: Record<string, ChatClaim[]>;
  /** Normalized URL -> posting identities and timestamps (pruned for old 1-poster URLs past the 7-day window). */
  urlPosts: Record<string, UrlPostState>;
  /** Identity id -> 24-element UTC hourly message counts. */
  hourCountsByIdent: Record<string, number[]>;
}

/** Single-pass scan over messages in `(fromRowid, toRowid]` updating identity-level claims, URLs, and diurnal counts. */
function scanMessagesInto(
  db: Database,
  fromRowid: number,
  toRowid: number,
  snap: MatchHistorySnapshot,
  phoneKey: (s: string) => string | null,
  domainKey: (s: string) => string | null,
): number {
  let newestTs = 0;
  if (toRowid <= fromRowid) return newestTs;

  const rows = db
    .query(`SELECT author_id, ts, kind, body FROM message WHERE rowid > ? AND rowid <= ? AND author_id IS NOT NULL AND deleted = 0`)
    .values(fromRowid, toRowid) as [string, number, string, string][];

  for (const [author, ts, kind, body] of rows) {
    if (ts > newestTs) newestTs = ts;

    // 1. Diurnal 24-hour UTC counts
    let bins = snap.hourCountsByIdent[author];
    if (!bins) snap.hourCountsByIdent[author] = bins = new Array<number>(24).fill(0);
    const h = Math.floor((((ts % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000);
    bins[h]++;

    // 2. Explicit self-claims (text messages with first-person cue)
    if (kind === 'text' && body.length >= 8 && body.length <= 1200 && FIRST_PERSON.test(body)) {
      const existing = snap.claimsByIdent[author];
      if (!existing || existing.length < 12) {
        const found = extractSelfClaims(body, phoneKey, domainKey);
        if (found.length) {
          const list = existing ?? (snap.claimsByIdent[author] = []);
          for (const c of found) {
            if (list.length < 12 && !list.some((x) => x.key === c.key)) list.push(c);
          }
        }
      }
    }

    // 3. Rare cross-posted URLs
    if (body.includes('http') || body.includes('HTTP')) {
      HTTP_URL_RE.lastIndex = 0;
      for (let m = HTTP_URL_RE.exec(body); m; m = HTTP_URL_RE.exec(body)) {
        const norm = normalizeSharedUrl(m[0]);
        if (!norm) continue;
        let entry = snap.urlPosts[norm.key];
        if (!entry) snap.urlPosts[norm.key] = entry = { display: norm.display, posts: {}, maxTs: ts };
        if (ts > entry.maxTs) entry.maxTs = ts;
        if (entry.viral) continue;
        const prevTs = entry.posts[author];
        if (prevTs === undefined) {
          if (Object.keys(entry.posts).length >= 5) {
            entry.viral = true;
            entry.posts = {};
          } else {
            entry.posts[author] = ts;
          }
        } else if (ts > prevTs) {
          entry.posts[author] = ts;
        }
      }
    }
  }
  return newestTs;
}

/** Drop single-poster URLs older than the 7-day cross-post window so the persisted snapshot stays compact. */
function pruneUrlPosts(urlPosts: Record<string, UrlPostState>, newestTs: number) {
  if (!newestTs) return;
  const cutoff = newestTs - CROSSPOST_WINDOW_MS * 2;
  for (const [k, entry] of Object.entries(urlPosts)) {
    if (entry.viral) {
      if (entry.maxTs < cutoff) delete urlPosts[k];
      continue;
    }
    const keys = Object.keys(entry.posts);
    if (keys.length <= 1 && entry.maxTs < cutoff) {
      delete urlPosts[k];
    }
  }
}

/** Project identity-level history cache onto the current person/side partition (`sideOf`). */
function projectHistory(
  snap: MatchHistorySnapshot,
  sideOf: ReadonlyMap<string, string>,
  sideNets: ReadonlyMap<string, ReadonlySet<P.Network>>,
  self: ReadonlySet<string>,
  bots: ReadonlySet<string>,
): HistorySignals {
  const claimsBySide = new Map<string, ChatClaim[]>();
  for (const [ident, claims] of Object.entries(snap.claimsByIdent)) {
    if (self.has(ident) || bots.has(ident)) continue;
    const sid = sideOf.get(ident);
    if (!sid) continue;
    let list = claimsBySide.get(sid);
    if (!list) claimsBySide.set(sid, (list = []));
    for (const c of claims) {
      if (list.length < 12 && !list.some((x) => x.key === c.key)) list.push(c);
    }
  }

  const sharedUrls = new Map<string, SharedUrlHit>();
  for (const entry of Object.values(snap.urlPosts)) {
    if (entry.viral) continue;
    const bySide = new Map<string, number>();
    let overflow = false;
    for (const [ident, ts] of Object.entries(entry.posts)) {
      if (self.has(ident) || bots.has(ident)) continue;
      const sid = sideOf.get(ident);
      if (!sid) continue;
      const prev = bySide.get(sid);
      if (prev === undefined) {
        if (bySide.size >= 4) {
          overflow = true;
          break;
        }
        bySide.set(sid, ts);
      } else if (ts > prev) {
        bySide.set(sid, ts);
      }
    }
    if (overflow || bySide.size < 2 || bySide.size > 3) continue;
    const arr = [...bySide.entries()];
    for (let i = 0; i < arr.length; i++) {
      const [sa, tsa] = arr[i];
      const na = sideNets.get(sa);
      for (let j = i + 1; j < arr.length; j++) {
        const [sb, tsb] = arr[j];
        if (Math.abs(tsa - tsb) > CROSSPOST_WINDOW_MS) continue;
        const nb = sideNets.get(sb);
        // Only cross-network URL cross-posts count (two people posting the same link on the same server channel is common).
        if (na && nb && [...na].some((net) => net !== 'email' && nb.has(net))) continue;
        const pk = pairKeyOf(sa, sb);
        const cur = sharedUrls.get(pk);
        if (!cur) sharedUrls.set(pk, { display: entry.display, count: 1 });
        else cur.count += 1;
      }
    }
  }

  const hourCounts = new Map<string, Int32Array>();
  for (const [ident, bins] of Object.entries(snap.hourCountsByIdent)) {
    if (self.has(ident) || bots.has(ident)) continue;
    const sid = sideOf.get(ident);
    if (!sid) continue;
    let dst = hourCounts.get(sid);
    if (!dst) hourCounts.set(sid, (dst = new Int32Array(24)));
    for (let h = 0; h < 24; h++) dst[h] += bins[h] ?? 0;
  }

  const diurnal = new Map<string, DiurnalProfile>();
  for (const [sid, bins] of hourCounts) {
    const prof = buildDiurnalProfile(bins);
    if (prof) diurnal.set(sid, prof);
  }

  return { claimsBySide, sharedUrls, diurnal };
}

/**
 * Incrementally update identity-level chat-history signals from `rollup_cache` past its rowid watermark,
 * then project onto the current `sideOf` partition. Returns an optional `save` payload for the main hub connection.
 */
export function mineHistoryIncremental(
  db: Database,
  sideOf: ReadonlyMap<string, string>,
  sideNets: ReadonlyMap<string, ReadonlySet<P.Network>>,
  self: ReadonlySet<string>,
  bots: ReadonlySet<string>,
  phoneKey: (s: string) => string | null,
  domainKey: (s: string) => string | null,
  opts: { useCache?: boolean } = {},
): { signals: HistorySignals; save: RollupSave<MatchHistoryWatermark, MatchHistorySnapshot> | null } {
  const { maxMsgRowid } = tableWatermarks(db);
  const cached = opts.useCache !== false ? readRollup<MatchHistoryWatermark, MatchHistorySnapshot>(db, MATCH_HISTORY_KEY, MATCH_HISTORY_VER) : null;

  let snap: MatchHistorySnapshot;
  let fromRowid = 0;
  let newestTs = 0;
  if (cached && maxMsgRowid >= cached.watermark.maxMsgRowid) {
    snap = cached.data;
    fromRowid = cached.watermark.maxMsgRowid;
    newestTs = cached.watermark.newestTs;
    if (maxMsgRowid === fromRowid) {
      return { signals: projectHistory(snap, sideOf, sideNets, self, bots), save: null };
    }
  } else {
    snap = { claimsByIdent: {}, urlPosts: {}, hourCountsByIdent: {} };
  }

  const seenMaxTs = scanMessagesInto(db, fromRowid, maxMsgRowid, snap, phoneKey, domainKey);
  newestTs = Math.max(newestTs, seenMaxTs);
  pruneUrlPosts(snap.urlPosts, newestTs);

  const signals = projectHistory(snap, sideOf, sideNets, self, bots);
  const save: RollupSave<MatchHistoryWatermark, MatchHistorySnapshot> | null =
    opts.useCache !== false
      ? { key: MATCH_HISTORY_KEY, version: MATCH_HISTORY_VER, watermark: { maxMsgRowid, newestTs }, data: snap }
      : null;
  return { signals, save };
}

/**
 * Scan local message history once per matching run (read-only) to extract self-claims, rare cross-posted URLs,
 * and 24-hour UTC activity profiles.
 */
export function mineHistory(
  db: Database,
  sideOf: ReadonlyMap<string, string>,
  sideNets: ReadonlyMap<string, ReadonlySet<P.Network>>,
  self: ReadonlySet<string>,
  bots: ReadonlySet<string>,
  phoneKey: (s: string) => string | null,
  domainKey: (s: string) => string | null,
): HistorySignals {
  return mineHistoryIncremental(db, sideOf, sideNets, self, bots, phoneKey, domainKey, { useCache: false }).signals;
}
