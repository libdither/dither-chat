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
  const claimsBySide = new Map<string, ChatClaim[]>();
  const urlPosts = new Map<string, { display: string; posts: Map<string, number> }>();

  // 1. Self-claims: pre-filter in SQL to messages containing a first-person cue or contact/URL token so we skip most rows.
  const claimRows = db
    .query(
      `SELECT author_id, body FROM message
       WHERE author_id IS NOT NULL AND deleted = 0 AND kind = 'text' AND length(body) BETWEEN 8 AND 1200
         AND (body LIKE '%my %' OR body LIKE '%me %' OR body LIKE '%i''m %' OR body LIKE '%im %' OR body LIKE '%i am %')
         AND (body LIKE '%http%' OR body LIKE '%@%' OR body LIKE '%github%' OR body LIKE '%twitter%'
              OR body LIKE '% x %' OR body LIKE '% tg %' OR body LIKE '% ig %' OR body LIKE '% gh %'
              OR body LIKE '%signal%' OR body LIKE '%telegram%' OR body LIKE '%discord%' OR body LIKE '%instagram%'
              OR body LIKE '%bluesky%' OR body LIKE '%bsky%' OR body LIKE '%reddit%' OR body LIKE '%substack%'
              OR body LIKE '%matrix%' OR body LIKE '%email%' OR body LIKE '%site%' OR body LIKE '%blog%'
              OR body LIKE '%+%' OR body LIKE '%-%')`,
    )
    .values() as [string, string][];

  for (const [author, body] of claimRows) {
    if (self.has(author) || bots.has(author)) continue;
    const sid = sideOf.get(author);
    if (!sid) continue;
    const found = extractSelfClaims(body, phoneKey, domainKey);
    if (!found.length) continue;
    let list = claimsBySide.get(sid);
    if (!list) claimsBySide.set(sid, (list = []));
    for (const c of found) {
      if (list.length < 12 && !list.some((x) => x.key === c.key)) list.push(c);
    }
  }

  // 2. Cross-posted rare URLs: scan messages with http(s)://, keep URLs shared by 2–3 distinct sides within 7 days.
  const urlRows = db
    .query(`SELECT author_id, ts, body FROM message WHERE author_id IS NOT NULL AND deleted = 0 AND body LIKE '%http%'`)
    .values() as [string, number, string][];

  for (const [author, ts, body] of urlRows) {
    if (self.has(author) || bots.has(author)) continue;
    const sid = sideOf.get(author);
    if (!sid) continue;
    HTTP_URL_RE.lastIndex = 0;
    for (let m = HTTP_URL_RE.exec(body); m; m = HTTP_URL_RE.exec(body)) {
      const norm = normalizeSharedUrl(m[0]);
      if (!norm) continue;
      let entry = urlPosts.get(norm.key);
      if (!entry) urlPosts.set(norm.key, (entry = { display: norm.display, posts: new Map() }));
      if (entry.posts.size > 4) continue;
      const prevTs = entry.posts.get(sid);
      if (prevTs === undefined || ts > prevTs) entry.posts.set(sid, ts);
    }
  }

  const sharedUrls = new Map<string, SharedUrlHit>();
  for (const { display, posts } of urlPosts.values()) {
    if (posts.size < 2 || posts.size > 3) continue;
    const arr = [...posts.entries()];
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
        if (!cur) sharedUrls.set(pk, { display, count: 1 });
        else cur.count += 1;
      }
    }
  }

  // 3. Diurnal 24-hour UTC activity histograms (numeric-only scan, fast even on large hubs).
  const hourCounts = new Map<string, Int32Array>();
  for (const [author, ts] of db.query(`SELECT author_id, ts FROM message WHERE author_id IS NOT NULL AND deleted = 0`).values() as [string, number][]) {
    if (self.has(author) || bots.has(author)) continue;
    const sid = sideOf.get(author);
    if (!sid) continue;
    let bins = hourCounts.get(sid);
    if (!bins) hourCounts.set(sid, (bins = new Int32Array(24)));
    const h = Math.floor((((ts % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000);
    bins[h]++;
  }

  const diurnal = new Map<string, DiurnalProfile>();
  for (const [sid, bins] of hourCounts) {
    const prof = buildDiurnalProfile(bins);
    if (prof) diurnal.set(sid, prof);
  }

  return { claimsBySide, sharedUrls, diurnal };
}
