/**
 * Same person? (docs/same-person.md): which people in the hub may be one person with accounts on several networks.
 *
 * It reads only what the hub has: identities and their persons, the profiles kept in `about` and `profile_version`,
 * picture hashes the browser made (`picture_hash`), who is in which group chat, direct chats' first and last
 * messages, jev's answers kept in `match_model`, and your own decisions in `match_decision`. It runs on a connection of
 * its own in a worker (matches-worker.ts), so the hub's thread never waits for it, and writes nothing.
 *
 * A side is a row of the people list: a person, or an identity no person holds. Pairs of sides are found by keys they
 * share (blocking), so not every pair is compared:
 *   - claims and contacts: a profile's connected accounts and bio links, phone numbers and email addresses, bridge
 *     puppets (a Matrix `@discord_…` user) - near certain;
 *   - names and handles, rarer ones counting more;
 *   - picture hashes in four bands of 16 bits;
 *   - people already merged across networks around both (friends, group mates).
 * Each pair's evidence is a log-odds weight per kind; the sum, through a logistic, is the chance they are one person.
 * Once you have decided enough pairs, a weight per kind is fitted to your decisions (merges are yes, Not the same is
 * no), pulled toward the hand-set ones.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { isEventNetwork, MATCH_FAINT, MATCH_SHOWN, NETWORK_META } from '@dither-chat/protocol';
import { personInteractionTiesIncremental } from './closeness.ts';
import { type ClusterEdge, solveComponent } from './match-cluster.ts';
import { type BridgeSeed, crowdStrangerPenalty, type GraphSide, moderateLogOdds, normPlace, placeOverlapLLR, type PropagatedFriends, propagateBridges } from './match-graph.ts';
import { type ChatClaim, type DiurnalProfile, diurnalLLR, mineHistoryIncremental, type SharedUrlHit } from './match-history.ts';
import { CharLM, channelEditCost, nullFreq, priorLogOdds, SOFT_TAU, softMatchLLR } from './match-info.ts';
import { centerVisionEmbeddings, dequantizeVision, VISION_MODEL, visionCosine, visionLLR, visionSimHashBands } from './match-vision.ts';
import type { RollupSave } from './rollup-cache.ts';

type Row = Record<string, any>;
type Network = P.Network;

interface MatchEvalOpts {
  /**
   * Person ids to split back into their separate per-network sides for leak-free offline evaluation.
   * Split sides receive ids `eval:<person_id>:<network>` and never inherit the merged person's name,
   * prior decisions, or cached model scores.
   */
  splitPeople?: ReadonlySet<string>;
  /** Ignore all `match_decision` rows (and learned scale fitting) for zero-shot evaluation. */
  ignoreDecisions?: boolean;
  /** Ignore cached `match_model` (jev) judgments. */
  ignoreModel?: boolean;
  /** Disable specific evidence kinds in both blocking and scoring for ablation or hard-mode evaluation. */
  disableKinds?: ReadonlySet<P.MatchEvidenceKind>;
  /** Return full evaluated candidate scores and timings in `MatchRun.evalScores`. */
  returnAllScores?: boolean;
  /** Reuse a preloaded snapshot from `preloadEval()` across ablations on the same fold. */
  preloaded?: EvalSnapshot;
}

/** Opaque preloaded hub snapshot for fast multi-ablation evaluation on identical split folds. */
export interface EvalSnapshot {
  readonly _L: Loaded;
  readonly _stats: CorpusStats;
  readonly loadMs: number;
  readonly statsMs: number;
}

/** Preload sides and corpus stats once for a fold so ablations avoid repeating full message-table scans. */
export function preloadEval(db: Database, opts: { now?: number; splitPeople?: ReadonlySet<string>; ignoreDecisions?: boolean; ignoreModel?: boolean } = {}): EvalSnapshot {
  const t0 = performance.now();
  const L = load(db, opts.now ?? Date.now(), opts);
  const t1 = performance.now();
  const stats = buildStats(L);
  const t2 = performance.now();
  return { _L: L, _stats: stats, loadMs: Math.round(t1 - t0), statsMs: Math.round(t2 - t1) };
}

export interface MatchEvalData {
  sideCount: number;
  candidateCount: number;
  pass1Candidates: Set<string>;
  pass2Candidates: Set<string>;
  scores: Map<string, { p: number; rawP: number; kinds: P.MatchEvidenceKind[] }>;
  timings: { load: number; stats: number; candidates: number; score: number; cluster: number; propagate: number };
}

export interface MatchRun {
  suggestions: P.MatchSuggestion[];
  /** Under MATCH_SHOWN, at least MATCH_FAINT: shown when asked. */
  faint: P.MatchSuggestion[];
  groups: P.MatchGroup[];
  learned: P.MatchesView['learned'];
  /** Pairs worth asking jev about: cards for both sides. */
  ask: { key: string; card: string; hash: string }[];
  /** Identities whose picture to hash next (sides of pairs, people you talk to). */
  pictures: { identityId: string; url: string; via: string | null }[];
  /** Prioritized identities whose cached avatar should be embedded with CLIP next. */
  embedPictures: { identityId: string; url: string }[];
  ms: number;
  /** Populated only when `opts.eval?.returnAllScores` is set. */
  evalScores?: MatchEvalData;
}

/** Event hosts' and guests' pictures hashed in one run, after everyone else's: a party's list can be hundreds long. */
const EVENT_PICTURES = 300;

// ------------------------------------------------------------------ reading names

/** Lower case, no accents, letters and digits only. */
export function norm(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Words of a name: lower case, accents off, at least two letters. */
function tokens(s: string | null | undefined): string[] {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
}

/** Jaro-Winkler similarity, 0..1. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array<boolean>(a.length).fill(false);
  const bm = new Array<boolean>(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++)
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++)
      if (!bm[j] && a[i] === b[j]) {
        am[i] = bm[j] = true;
        m++;
        break;
      }
  if (!m) return 0;
  let t = 0;
  for (let i = 0, k = 0; i < a.length; i++)
    if (am[i]) {
      while (!bm[k]) k++;
      if (a[i] !== b[k]) t++;
      k++;
    }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let l = 0;
  while (l < 4 && a[l] === b[l]) l++;
  return jaro + l * 0.1 * (1 - jaro);
}

// ------------------------------------------------------------------ reading contacts and claims

/** A phone number as its digits, when it looks like one (8 to 15 digits). */
export function phoneKey(s: string): string | null {
  const d = s.replace(/[^\d+]/g, '').replace(/^\+/, '');
  return /^\d{8,15}$/.test(d) ? d.slice(-10) : null;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi;
const PHONE = /(?:\+\d[\d\s().-]{7,18}\d)/g;

/** Sites whose profile links name an account: the key is `<site>:<handle>`; a site a network of ours is on says which. */
const SITES: { re: RegExp; site: string; network?: Network }[] = [
  { re: /(?:^|[\s/(])(?:www\.)?(?:x|twitter)\.com\/(?!i\/|intent|home|search|share)@?([A-Za-z0-9_]{1,15})\b/g, site: 'x', network: 'x' },
  { re: /(?:^|[\s/(])t\.me\/([A-Za-z0-9_]{4,32})\b/g, site: 'telegram', network: 'telegram' },
  { re: /(?:^|[\s/(])github\.com\/([A-Za-z0-9-]{1,39})\b/g, site: 'github' },
  { re: /(?:^|[\s/(])(?:www\.)?instagram\.com\/([A-Za-z0-9_.]{1,30})\b/g, site: 'instagram' },
  { re: /(?:^|[\s/(])bsky\.app\/profile\/([A-Za-z0-9.:-]{3,64})\b/g, site: 'bluesky', network: 'bluesky' },
  { re: /(?:^|[\s/(])(?:www\.)?reddit\.com\/u(?:ser)?\/([A-Za-z0-9_-]{3,20})\b/g, site: 'reddit', network: 'reddit' },
  { re: /(?:^|[\s(])\/?u\/([A-Za-z0-9_-]{3,20})\b/g, site: 'reddit', network: 'reddit' },
  { re: /(?:^|[\s/(])substack\.com\/@([A-Za-z0-9_-]{2,40})\b/g, site: 'substack', network: 'substack' },
  { re: /(?:^|[\s/(])(?:www\.)?lesswrong\.com\/users\/([A-Za-z0-9_-]{1,64})\b/g, site: 'lesswrong', network: 'lesswrong' },
  { re: /(?:^|[\s/(])(?:www\.)?(?:luma\.com|lu\.ma)\/(?:user|u)\/([A-Za-z0-9_.-]{2,64})\b/g, site: 'luma', network: 'luma' },
  { re: /(?:^|[\s/(])(?:www\.)?partiful\.com\/u\/([A-Za-z0-9_-]{2,64})\b/g, site: 'partiful', network: 'partiful' },
  // Patreon: a creator's page is patreon.com/<vanity> (or /c/<vanity>); the site's own paths are not names.
  { re: /(?:^|[\s/(])(?:www\.)?patreon\.com\/(?:c\/)?(?!(?:posts|home|messages|notifications|user|login|signup|search|settings|join|checkout|collection|api|c|explore|about|policy|portal|product|pricing|apps|create)\b)([A-Za-z0-9_]{2,64})\b/g, site: 'patreon', network: 'patreon' },
  { re: /(?:^|[\s/(])(?:www\.)?linkedin\.com\/in\/([A-Za-z0-9_-]{3,100})\b/g, site: 'linkedin' },
  { re: /(?:^|[\s/(])(?:www\.)?tiktok\.com\/@([A-Za-z0-9_.]{2,24})\b/g, site: 'tiktok' },
  { re: /(?:^|[\s/(])(?:www\.)?twitch\.tv\/([A-Za-z0-9_]{3,25})\b/g, site: 'twitch' },
  { re: /(?:^|[\s/(])(?:www\.)?youtube\.com\/@([A-Za-z0-9_.-]{3,30})\b/g, site: 'youtube' },
  { re: /(?:^|[\s/(])steamcommunity\.com\/(?:id|profiles)\/([A-Za-z0-9_-]{2,32})\b/g, site: 'steam' },
  { re: /(?:^|[\s/(])matrix\.to\/#\/(@[\w.=/-]+:[\w.-]+)/g, site: 'matrix', network: 'matrix' },
];

/** "@name@server", or "https://server/@name" (not a site that puts @names in its paths for itself). */
const FEDI = /(?:^|[\s(])@([A-Za-z0-9_]{1,30})@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})\b|(?:^|[\s(])(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})\/@([A-Za-z0-9_]{1,30})\b/g;
const NOT_FEDI = /(^|\.)(youtube\.com|medium\.com|tiktok\.com|x\.com|twitter\.com|threads\.net|substack\.com|bsky\.app)$/;

/** A connected account's label as a site, and the network of ours it is. */
const LABEL_SITES: Record<string, { site: string; network?: Network }> = {
  x: { site: 'x', network: 'x' },
  twitter: { site: 'x', network: 'x' },
  telegram: { site: 'telegram', network: 'telegram' },
  github: { site: 'github' },
  instagram: { site: 'instagram' },
  bluesky: { site: 'bluesky', network: 'bluesky' },
  reddit: { site: 'reddit', network: 'reddit' },
  substack: { site: 'substack', network: 'substack' },
  lesswrong: { site: 'lesswrong', network: 'lesswrong' },
  lemmy: { site: 'lemmy', network: 'lemmy' },
  twitch: { site: 'twitch' },
  youtube: { site: 'youtube' },
  steam: { site: 'steam' },
  spotify: { site: 'spotify' },
  tiktok: { site: 'tiktok' },
  linkedin: { site: 'linkedin' },
  luma: { site: 'luma', network: 'luma' },
  partiful: { site: 'partiful', network: 'partiful' },
  patreon: { site: 'patreon', network: 'patreon' },
  mastodon: { site: 'mastodon', network: 'mastodon' },
  domain: { site: 'domain' },
  website: { site: 'domain' },
  'battle.net': { site: 'battlenet' },
  'epic games': { site: 'epic' },
  'riot games': { site: 'riot' },
  'league of legends': { site: 'riot' },
  'playstation network': { site: 'psn' },
  xbox: { site: 'xbox' },
  roblox: { site: 'roblox' },
  matrix: { site: 'matrix', network: 'matrix' },
  discord: { site: 'discord', network: 'discord' },
  email: { site: 'email', network: 'email' },
};

/**
 * A handle as a name compares it: Zulip's, Mastodon's and Lemmy's handles include a server domain everyone on that
 * instance shares (`sam.lee@example.org` → `sam.lee`). Mail's is no name at all.
 */
export function nameHandle(network: Network, handle: string | null | undefined): string | null {
  if (!handle || network === 'email') return null;
  if ((network === 'zulip' || network === 'mastodon' || network === 'lemmy') && handle.includes('@')) {
    const clean = handle.replace(/^@/, '');
    return clean.slice(0, clean.lastIndexOf('@')) || null;
  }
  return handle;
}

/** A handle as a key compares it: lower case, no leading @. */
const handleKey = (s: string) => s.trim().replace(/^@/, '').toLowerCase();

/** Shared platforms and utility hosts that say nothing about who owns a domain. */
const COMMON_DOMAINS = new Set([
  'x.com', 'twitter.com', 't.me', 'telegram.me', 'github.com', 'instagram.com', 'bsky.app', 'bsky.social',
  'reddit.com', 'substack.com', 'lesswrong.com', 'luma.com', 'lu.ma', 'partiful.com', 'linkedin.com',
  'tiktok.com', 'twitch.tv', 'youtube.com', 'youtu.be', 'steamcommunity.com', 'matrix.to', 'discord.com',
  'discord.gg', 'signal.org', 'signal.me', 'wa.me', 'whatsapp.com', 'facebook.com', 'fb.com', 'messenger.com',
  'threads.net', 'mastodon.social', 'hachyderm.io', 'medium.com', 'notion.so', 'notion.site', 'linktr.ee',
  'carrd.co', 'spotify.com', 'open.spotify.com', 'soundcloud.com', 'bandcamp.com', 'patreon.com', 'ko-fi.com',
  'buymeacoffee.com', 'paypal.me', 'venmo.com', 'cash.app', 'google.com', 'cal.com', 'calendly.com', 'zoom.us',
  'wikipedia.org', 'amazon.com', 'amzn.to', 'apple.com', 'bit.ly', 'tinyurl.com', 't.co', 'gmail.com',
  'proton.me', 'protonmail.com', 'outlook.com', 'icloud.com', 'yahoo.com',
]);
const COMMON_DOMAIN_SUFFIX = /(^|\.)(bsky\.social|google\.com|wikipedia\.org|amazon\.com|apple\.com)$/;
const URL_DOMAIN = /https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=[\s/?#),.;"'<>]|$)/gi;
const BARE_DOMAIN = /(?<![@/\w.-])(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|me|co|ai|xyz|site|page|app|blog|tech|studio|design|edu|gov|uk|ca|de|fr|nl|se|ch|eu|au|jp|example))\b/gi;

/** A personal website's host as a key, lower case without www; null for generic platforms. */
export function domainKey(raw: string): string | null {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^www\./, '')
    .replace(/\.$/, '');
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || !/\.[a-z]{2,}$/.test(host)) return null;
  if (COMMON_DOMAINS.has(host) || COMMON_DOMAIN_SUFFIX.test(host)) return null;
  return host;
}

interface Claim {
  /** `site:handle`, or `phone:<digits>` / `email:<address>`. */
  key: string;
  /** Words for the card: "links x.com/annlee". */
  text: string;
  /** The network of ours an account with this key would be on, and its handle there. */
  network?: Network;
  handle?: string;
  /** The network itself vouched for it (a verified connected account). */
  verified?: boolean;
  /** The network whose profile said it. */
  from?: Network;
}

/** What a profile says about other accounts of theirs: connected accounts, links and contacts in the bio, facts. */
export function claimsOf(about: P.PersonAbout): Claim[] {
  const out = new Map<string, Claim>();
  const add = (c: Claim) => {
    if (!out.has(c.key) || (c.verified && !out.get(c.key)!.verified)) out.set(c.key, c);
  };
  for (const l of about.links ?? []) {
    const s = LABEL_SITES[l.label.toLowerCase()];
    const v = l.value?.trim();
    if (!v) continue;
    if (s) {
      if (s.site === 'domain') {
        const d = domainKey(v);
        if (d) add({ key: `domain:${d}`, text: `links ${d}`, ...(l.verified ? { verified: true } : {}) });
      } else {
        const h = handleKey(v);
        add({ key: `${s.site}:${h}`, text: `links ${l.label} ${v}`, ...(s.network ? { network: s.network, handle: h } : {}), ...(l.verified ? { verified: true } : {}) });
      }
    }
    // A link's address can name a site the label does not (a website that is someone's GitHub).
    if (l.url) for (const c of claimsInText(l.url)) add({ ...c, ...(l.verified ? { verified: true } : {}) });
  }
  const text = [about.bio, ...(about.facts ?? []).map((f) => f.value)].filter(Boolean).join('\n');
  for (const c of claimsInText(text)) add(c);
  return [...out.values()];
}

/** Links, email addresses and phone numbers written in text. */
function claimsInText(text: string): Claim[] {
  const out: Claim[] = [];
  if (!text) return out;
  for (const { re, site, network } of SITES)
    for (const m of text.matchAll(re)) {
      const h = handleKey(m[1]);
      out.push({ key: `${site}:${h}`, text: `links ${site === 'x' ? 'x.com/' : site === 'telegram' ? 't.me/' : `${site} `}${m[1]}`, ...(network ? { network, handle: h } : {}) });
    }
  // A fediverse handle (@name@server) or a profile link (server/@name): Mastodon's, as Mastodon writes them.
  const fediHosts = new Set<string>();
  for (const m of text.matchAll(FEDI)) {
    const host = (m[2] ?? m[3] ?? '').toLowerCase();
    const h = `${m[1] ?? m[4]}@${host}`.toLowerCase();
    if (NOT_FEDI.test(m[3] ?? '')) continue;
    fediHosts.add(host.replace(/^www\./, ''));
    out.push({ key: `mastodon:${h}`, text: `links Mastodon @${h}`, network: 'mastodon', handle: h });
  }
  for (const m of text.matchAll(EMAIL)) {
    // "@name@server" is a fediverse handle, not an address.
    if (text[m.index! - 1] === '@') continue;
    const e = m[0].toLowerCase();
    out.push({ key: `email:${e}`, text: `gives the address ${e}`, network: 'email', handle: e });
  }
  for (const m of text.matchAll(PHONE)) {
    const p = phoneKey(m[0]);
    if (p) out.push({ key: `phone:${p}`, text: `gives a phone number ending ${p.slice(-4)}` });
  }
  // Personal websites in bios or link URLs (generic platforms and fediverse instance hosts are filtered out).
  for (const re of [URL_DOMAIN, BARE_DOMAIN])
    for (const m of text.matchAll(re)) {
      const d = domainKey(m[1]);
      if (d && !fediHosts.has(d)) out.push({ key: `domain:${d}`, text: `links ${d}` });
    }
  return out;
}

const OWN_SITE: Partial<Record<Network, string>> = {
  x: 'x',
  telegram: 'telegram',
  discord: 'discord',
  matrix: 'matrix',
  instagram: 'instagram',
  bluesky: 'bluesky',
  mastodon: 'mastodon',
  reddit: 'reddit',
  substack: 'substack',
  lesswrong: 'lesswrong',
  lemmy: 'lemmy',
  // Patreon: the handle is the vanity in patreon.com/<vanity>.
  patreon: 'patreon',
};

/** The keys an identity itself is known by: its handle on its network, its phone number or address. */
export function ownKeys(i: { network: Network; native_id: string; handle?: string | null }): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = [];
  const net = NETWORK_META[i.network]?.name ?? i.network;
  const h = i.handle ? handleKey(i.handle) : null;
  const site = OWN_SITE[i.network];
  if (site && h) out.push({ key: `${site}:${h}`, text: `${net} ${i.handle}` });
  // A Bluesky custom-domain handle (not *.bsky.social) is a DNS-verified domain they own.
  if (i.network === 'bluesky' && h) {
    const d = domainKey(h);
    if (d) out.push({ key: `domain:${d}`, text: `Bluesky ${i.handle}` });
  }
  if (i.network === 'matrix') out.push({ key: `matrix:${i.native_id.toLowerCase()}`, text: `Matrix ${i.native_id}` });
  if (i.network === 'email') {
    const addr = i.native_id.toLowerCase();
    out.push({ key: `email:${addr}`, text: addr });
    const at = addr.indexOf('@');
    if (at > 0) {
      const d = domainKey(addr.slice(at + 1));
      if (d) out.push({ key: `domain:${d}`, text: d });
    }
  }
  // Event sites (docs/events.md): Luma's profile link is its username, Partiful's the user id itself.
  if (i.network === 'luma' && h) out.push({ key: `luma:${h}`, text: `Luma ${i.handle}` });
  if (i.network === 'partiful') out.push({ key: `partiful:${i.native_id.toLowerCase()}`, text: `Partiful ${i.handle ?? i.native_id}` });
  // Zulip's handle is an address (none where the organization keeps addresses from members: the extractor sends none).
  if (i.network === 'zulip' && i.handle && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(i.handle.trim())) out.push({ key: `email:${i.handle.trim().toLowerCase()}`, text: i.handle.trim().toLowerCase() });
  const phone =
    i.network === 'whatsapp'
      ? phoneKey(i.native_id.split('@')[0])
      : i.network === 'signal' && i.native_id.startsWith('tel:')
        ? phoneKey(i.native_id.slice(4))
        : i.network === 'gmessages'
          ? (phoneKey(i.native_id) ?? (i.handle ? phoneKey(i.handle) : null))
          : (i.network === 'telegram' || i.network === 'signal') && i.handle && /^\+?\d[\d\s().-]{7,}$/.test(i.handle)
            ? phoneKey(i.handle)
            : null;
  if (phone) out.push({ key: `phone:${phone}`, text: `the phone number ending ${phone.slice(-4)}` });
  return out;
}

/**
 * A bridge's stand-in on Matrix for an account on another network (mautrix and the like name them `@discord_<id>`,
 * `@telegram_<id>`, `@signal_<uuid>`, `@whatsapp_<number>`): the network and native id it stands for.
 */
export function puppetOf(matrixId: string): { network: Network; native: string } | null {
  const m = /^@(discord|telegram|signal|whatsapp|instagram|facebook|twitter)_([^:]+):/.exec(matrixId);
  if (!m) return null;
  const n = m[1];
  const id = m[2].replace(/=([0-9a-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (n === 'discord' && /^\d{15,21}$/.test(id)) return { network: 'discord', native: id };
  if (n === 'telegram' && /^\d+$/.test(id)) return { network: 'telegram', native: id };
  if (n === 'signal' && /^[0-9a-f-]{36}$/.test(id)) return { network: 'signal', native: id };
  if (n === 'whatsapp' && /^\d{8,15}$/.test(id)) return { network: 'whatsapp', native: `${id}@s.whatsapp.net` };
  if (n === 'twitter' && /^\d+$/.test(id)) return { network: 'x', native: id };
  if ((n === 'facebook' || n === 'instagram') && /^\d+$/.test(id)) return { network: 'messenger', native: id };
  return null;
}

// ------------------------------------------------------------------ the weights

/**
 * Calibration constants for fixed-channel signals (temporal handoff, jev reranker cap, negative penalties) and the
 * default baseline for standalone `fitScales` calls; soft signals (names, handles, bios, friends, domains, pictures)
 * derive their log-likelihood ratios directly from empirical-Bayes surprisal in `match-info.ts`.
 */
const W = {
  base: -3.1,
  handoff: 1.2,
  model: 2.2,
  sameNetwork: -2.6,
  overlap: -1.6,
  diffVerified: -3.0,
  diffFullName: -1.6,
  diffHandle: -0.75,
} as const;

const KINDS: P.MatchEvidenceKind[] = ['claims', 'contact', 'bridge', 'picture', 'name', 'friends', 'bio', 'handoff', 'model', 'against'];

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

// ------------------------------------------------------------------ the sides

interface Ident {
  id: string;
  network: Network;
  native_id: string;
  handle: string | null;
  display_name: string | null;
  nickname: string | null;
  avatar_url: string | null;
  seen_via: string | null;
  is_bot: number;
  person_id: string | null;
}

interface Side {
  id: string;
  name: string;
  idents: Ident[];
  networks: Set<Network>;
  /** Every name and handle they went by, normalised, with the identity's network. */
  names: Set<string>;
  handles: Set<string>;
  words: Set<string>;
  keys: Map<string, string>;
  claims: Claim[];
  /** Explicit first-person identity claims mined from messages authored by this side. */
  chatClaims: ChatClaim[];
  bio: Set<string>;
  bioText: string;
  pronouns?: string;
  links: { label: string; value: string; verified?: boolean }[];
  places: Set<string>;
  hasProfile: boolean;
  hashes: bigint[];
  /** Mean-centered CLIP avatar embeddings for this side's identities (generic/default avatars omitted). */
  embeds: Float32Array[];
  /** Sides around them: group mates, profile friends; weights by how small the group was. */
  around: Map<string, number>;
  /** Smallest group/server size this side shares with you (2 if direct DM or profile friend, Infinity if none). */
  minGroupSize: number;
  direct: { first: number; last: number; n: number } | null;
  directNets: Set<Network>;
}

const STOP = new Set('the and for you are with this that from your have just like what about they them their there here when were been will would could should into than then also only more most some such very much'.split(' '));

/** Bio words for comparing bios: at least four letters, no URLs or common words. */
const bioWords = (s: string) => new Set(tokens(s.replace(/https?:\/\/\S+/gi, ' ')).filter((t) => t.length >= 4 && !STOP.has(t) && !/^\d+$/.test(t)));

interface Loaded {
  sides: Map<string, Side>;
  /** Side id of each identity. */
  sideOf: Map<string, string>;
  self: Set<string>;
  decisions: Map<string, { decision: 'no' | 'later' | 'yes'; until: number | null; features: Record<string, number> | null }>;
  model: Map<string, { card: string; p: number }>;
  /** How many sides have each picture hash. */
  hashCount: Map<bigint, number>;
  /** Non-flat picture hash per identity id (preserves hashes when splitting merged sides for learning). */
  hashByIdent: Map<string, bigint>;
  /** Mean-centered CLIP avatar embedding per identity id (preserves embeddings when splitting merged sides). */
  embedByIdent: Map<string, Float32Array>;
  /** Rare URLs cross-posted by 2–3 sides across different networks within 7 days. */
  sharedUrls: Map<string, SharedUrlHit>;
  /** 24-hour UTC activity fingerprints per side (sides with >= 40 messages). */
  diurnal: Map<string, DiurnalProfile>;
}

/** Everything the run needs, read in a few queries. */
function load(db: Database, now = Date.now(), evalOpts?: MatchEvalOpts, saves?: RollupSave[]): Loaded {
  const self = new Set<string>();
  for (const r of db.query('SELECT self_identity FROM account WHERE self_identity IS NOT NULL').all() as Row[]) self.add(r.self_identity);
  for (const r of db.query('SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1').all() as Row[]) self.add(r.id);
  const persons = new Map<string, string>((db.query('SELECT id, name FROM person').all() as Row[]).map((r) => [r.id, r.name]));
  const split = evalOpts?.splitPeople;

  const sides = new Map<string, Side>();
  const sideOf = new Map<string, string>();
  const splitIdentIds = new Set<string>();
  const idents = db
    .query(`SELECT id, network, native_id, handle, display_name, nickname, avatar_url, seen_via, is_bot, person_id FROM identity WHERE network NOT IN ('t3', 'calendar')`)
    .all() as Ident[];
  // A side with you in it is left out whole: merging into yourself is not offered.
  const selfPersons = new Set(idents.filter((i) => self.has(i.id) && i.person_id).map((i) => i.person_id));
  for (const i of idents) {
    if (self.has(i.id) || (i.person_id && selfPersons.has(i.person_id))) continue;
    const isSplit = !!(i.person_id && split?.has(i.person_id));
    if (isSplit) splitIdentIds.add(i.id);
    const sid = isSplit ? `eval:${i.person_id}:${i.network}` : (i.person_id ?? i.id);
    let s = sides.get(sid);
    if (!s) {
      s = {
        id: sid,
        name: (!isSplit && i.person_id && persons.get(i.person_id)) || i.nickname || i.display_name || i.handle || 'Someone',
        idents: [],
        networks: new Set(),
        names: new Set(),
        handles: new Set(),
        words: new Set(),
        keys: new Map(),
        claims: [],
        chatClaims: [],
        bio: new Set(),
        bioText: '',
        links: [],
        places: new Set(),
        hasProfile: false,
        hashes: [],
        embeds: [],
        around: new Map(),
        minGroupSize: Infinity,
        direct: null,
        directNets: new Set(),
      };
      sides.set(sid, s);
    }
    s.idents.push(i);
    s.networks.add(i.network);
    sideOf.set(i.id, sid);
    const handle = nameHandle(i.network, i.handle);
    for (const n of [i.display_name, i.nickname, handle]) addName(s, n);
    if (handle) s.handles.add(norm(handle));
    // A Matrix id's own part is the handle people pick (@mothlight:matrix.org is mothlight); a bridge's stand-in is not.
    const local = i.network === 'matrix' && !puppetOf(i.native_id) ? /^@([^:]+):/.exec(i.native_id)?.[1] : undefined;
    if (local) s.handles.add(norm(local));
    for (const k of ownKeys(i)) s.keys.set(k.key, k.text);
    if (i.network === 'matrix') {
      const p = puppetOf(i.native_id);
      if (p) s.keys.set(`native:${p.network}:${p.native}`, `a bridge's stand-in for their ${NETWORK_META[p.network].name} account`);
    }
    s.keys.set(`native:${i.network}:${i.native_id}`, `${NETWORK_META[i.network]?.name ?? i.network} ${i.handle ?? ''}`.trim());
  }
  // Bots stay out: a bot is no one's other account here.
  const bots = new Set<string>();
  for (const i of idents) if (i.is_bot) bots.add(i.id);
  for (const [id, s] of sides) if (s.idents.every((i) => i.is_bot)) sides.delete(id);

  const spaceNames = new Map<string, string>();
  for (const r of db.query(`SELECT id, network, native_id, name FROM space WHERE name IS NOT NULL AND name != ''`).all() as Row[]) {
    const nm = String(r.name).trim();
    spaceNames.set(r.id, nm);
    spaceNames.set(`${r.network}\0${r.native_id}`, nm);
  }
  // Profiles: the last answer, and earlier versions' names and handles (what they went by before).
  for (const r of db.query('SELECT target_id, data FROM about').all() as Row[]) {
    const s = sides.get(sideOf.get(r.target_id) ?? '');
    if (!s) continue;
    let a: P.PersonAbout;
    try {
      a = JSON.parse(r.data);
    } catch {
      continue;
    }
    addProfile(s, a, r.target_id, sideOf, spaceNames);
  }
  for (const r of db.query('SELECT identity_id, data FROM profile_version').all() as Row[]) {
    const s = sides.get(sideOf.get(r.identity_id) ?? '');
    if (!s) continue;
    try {
      const a = JSON.parse(r.data) as P.PersonAbout;
      addName(s, a.displayName);
      const net = s.idents.find((i) => i.id === r.identity_id)?.network;
      const h = net ? nameHandle(net, a.handle) : a.handle;
      if (h) s.handles.add(norm(h));
      for (const c of claimsOf(a)) if (!s.claims.some((x) => x.key === c.key)) s.claims.push(c);
    } catch {}
  }

  const hashCount = new Map<bigint, number>();
  const hashByIdent = new Map<string, bigint>();
  for (const r of db.query('SELECT identity_id, url, hash FROM picture_hash WHERE hash IS NOT NULL').all() as Row[]) {
    const s = sides.get(sideOf.get(r.identity_id) ?? '');
    if (!s || !/^[0-9a-f]{16}$/.test(r.hash)) continue;
    const h = BigInt('0x' + r.hash);
    if (flat(h)) continue;
    hashByIdent.set(r.identity_id, h);
    if (!s.hashes.includes(h)) {
      s.hashes.push(h);
      hashCount.set(h, (hashCount.get(h) ?? 0) + 1);
    }
  }

  // Local CLIP avatar embeddings (picture_embed): mean-centered, default/generic avatars filtered out.
  const rawEmbeds = new Map<string, Float32Array>();
  try {
    for (const r of db.query('SELECT identity_id, vec, scale FROM picture_embed WHERE model = ? AND vec IS NOT NULL').all(VISION_MODEL) as Row[]) {
      if (!sides.has(sideOf.get(r.identity_id) ?? '')) continue;
      const bytes = r.vec instanceof Uint8Array ? r.vec : new Uint8Array(r.vec);
      const v = dequantizeVision(bytes, Number(r.scale));
      if (v) rawEmbeds.set(r.identity_id, v);
    }
  } catch {
    // Table may not exist on older read-only database backups.
  }
  const embedByIdent = new Map<string, Float32Array>();
  if (rawEmbeds.size > 0) {
    const { centered, generic } = centerVisionEmbeddings(rawEmbeds);
    for (const [iid, v] of centered) {
      if (generic.has(iid)) continue;
      const s = sides.get(sideOf.get(iid) ?? '');
      if (!s) continue;
      embedByIdent.set(iid, v);
      s.embeds.push(v);
    }
  }

  // Group mates: the smaller the group, the more it says. Server channels say little, and are left out of scoring,
  // though server and group names (and their sizes) are kept on each side for place overlap and crowd-pool estimation.
  const groups = new Map<string, string[]>();
  for (const r of db.query(`SELECT p.conversation_id AS c, p.identity_id AS i, c.name AS cname FROM participant p JOIN conversation c ON c.id = p.conversation_id WHERE c.shape = 'group'`).all() as Row[]) {
    const sid = sideOf.get(r.i);
    if (!sid || !sides.has(sid)) continue;
    if (r.cname) sides.get(sid)!.places.add(String(r.cname).trim());
    const l = groups.get(r.c);
    if (l) l.push(sid);
    else groups.set(r.c, [sid]);
  }
  const spaceMembers = new Map<string, Set<string>>();
  for (const r of db.query(`SELECT m.space_id AS spid, m.identity_id AS i, sp.name AS sname FROM membership m JOIN space sp ON sp.id = m.space_id WHERE sp.name IS NOT NULL AND sp.name != ''`).all() as Row[]) {
    const sid = sideOf.get(r.i);
    if (!sid || !sides.has(sid)) continue;
    sides.get(sid)!.places.add(String(r.sname).trim());
    let set = spaceMembers.get(r.spid);
    if (!set) spaceMembers.set(r.spid, (set = new Set()));
    set.add(sid);
  }
  for (const members of spaceMembers.values()) {
    const sz = members.size;
    for (const a of members) {
      const s = sides.get(a)!;
      if (sz < s.minGroupSize) s.minGroupSize = sz;
    }
  }
  for (const members of groups.values()) {
    const sz = members.length;
    for (const a of members) {
      const s = sides.get(a)!;
      if (sz < s.minGroupSize) s.minGroupSize = sz;
    }
    if (sz < 2 || sz > 60) continue;
    const w = 1 / Math.log2(1 + sz);
    for (const a of members) {
      const s = sides.get(a)!;
      for (const b of members) if (a !== b) s.around.set(b, Math.max(s.around.get(b) ?? 0, w));
    }
  }

  // Real interaction ties between other people (replies, reactions, third-party @mentions, voice time, small events):
  // uncovers actual friendships even inside large servers that static group-size caps skip.
  const tiesRes = personInteractionTiesIncremental(db, sideOf, self, bots, { useCache: !!saves && !evalOpts });
  if (saves && tiesRes.save) saves.push(tiesRes.save);
  for (const [sa, neighbors] of tiesRes.ties) {
    const s = sides.get(sa);
    if (!s) continue;
    for (const [sb, w] of neighbors) {
      if (!sides.has(sb)) continue;
      s.around.set(sb, Math.max(s.around.get(sb) ?? 0, w));
    }
  }

  // Your direct chats with each side: when they began and when they went quiet, on which networks.
  for (const r of db
    .query(
      `SELECT p.identity_id AS i, c.network AS network, MIN(m.ts) AS first, MAX(m.ts) AS last, COUNT(*) AS n
       FROM conversation c JOIN participant p ON p.conversation_id = c.id JOIN message m ON m.conversation_id = c.id
       WHERE c.shape = 'direct' GROUP BY p.identity_id, c.network`,
    )
    .all() as Row[]) {
    const s = sides.get(sideOf.get(r.i) ?? '');
    if (!s || !r.first) continue;
    s.direct = s.direct ? { first: Math.min(s.direct.first, r.first), last: Math.max(s.direct.last, r.last), n: s.direct.n + r.n } : { first: r.first, last: r.last, n: r.n };
    s.directNets.add(r.network);
    s.minGroupSize = 2;
  }

  // Chat-history mining: explicit first-person self-claims in messages, cross-posted rare URLs, and 24h UTC profiles.
  const sideNets = new Map<string, ReadonlySet<Network>>();
  for (const [id, s] of sides) sideNets.set(id, s.networks);
  const histRes = mineHistoryIncremental(db, sideOf, sideNets, self, bots, phoneKey, domainKey, { useCache: !!saves && !evalOpts });
  if (saves && histRes.save) saves.push(histRes.save);
  const history = histRes.signals;
  for (const [sid, list] of history.claimsBySide) {
    const s = sides.get(sid);
    if (s) s.chatClaims = list;
  }

  const decisions = new Map<string, { decision: 'no' | 'later' | 'yes'; until: number | null; features: Record<string, number> | null }>();
  if (!evalOpts?.ignoreDecisions) {
    for (const r of db.query('SELECT key, decision, until, features FROM match_decision').all() as Row[]) {
      if (r.decision === 'later' && r.until && r.until < now) continue;
      if (split?.size) {
        const [kx, ky] = String(r.key).split('+');
        if (split.has(kx) || split.has(ky) || splitIdentIds.has(kx) || splitIdentIds.has(ky)) continue;
      }
      decisions.set(r.key, { decision: r.decision, until: r.until ?? null, features: r.features ? JSON.parse(r.features) : null });
    }
  }
  const model = new Map<string, { card: string; p: number }>();
  if (!evalOpts?.ignoreModel) {
    for (const r of db.query('SELECT key, card, p FROM match_model').all() as Row[]) {
      if (split?.size) {
        const [kx, ky] = String(r.key).split('+');
        if (split.has(kx) || split.has(ky) || splitIdentIds.has(kx) || splitIdentIds.has(ky)) continue;
      }
      model.set(r.key, { card: r.card, p: r.p });
    }
  }
  return { sides, sideOf, self, decisions, model, hashCount, hashByIdent, embedByIdent, sharedUrls: history.sharedUrls, diurnal: history.diurnal };
}

function addName(s: Side, n: string | null | undefined) {
  const k = norm(n);
  // A phone number for a name (Signal and WhatsApp show the number) is a contact, not a name: keys compare those.
  if (/^\d+$/.test(k)) return;
  if (k.length >= 3) s.names.add(k);
  for (const t of tokens(n)) if (t.length >= 3 && !/^\d+$/.test(t)) s.words.add(t);
}

function addProfile(s: Side, a: P.PersonAbout, identityId: string, sideOf: Map<string, string>, spaceNames: Map<string, string>) {
  s.hasProfile = true;
  const from = s.idents.find((i) => i.id === identityId)?.network;
  addName(s, a.displayName);
  const h = from === 'zulip' || from === 'mastodon' || from === 'lemmy' ? nameHandle(from, a.handle) : a.handle;
  if (h) s.handles.add(norm(h));
  if (a.username?.name) s.handles.add(norm(a.username.name));
  if (a.pronouns?.trim() && !s.pronouns) s.pronouns = a.pronouns.trim();
  for (const l of a.links ?? []) {
    if (!l.value?.trim() || l.label.toLowerCase() === 'phone') continue;
    const val = l.value.trim();
    if (s.links.length < 4 && !s.links.some((x) => x.label.toLowerCase() === l.label.toLowerCase() && x.value.toLowerCase() === val.toLowerCase()))
      s.links.push({ label: l.label, value: val, ...(l.verified ? { verified: true } : {}) });
  }
  for (const f of a.facts ?? []) if (/originally known as/i.test(f.label)) addName(s, f.value.replace(/#\d{4}$/, ''));
  for (const c of claimsOf(a)) if (!s.claims.some((x) => x.key === c.key)) s.claims.push({ ...c, ...(from ? { from } : {}) });
  if (a.bio) {
    if (!s.bioText || a.bio.length > s.bioText.length) s.bioText = a.bio;
    for (const w of bioWords(a.bio)) s.bio.add(w);
  }
  for (const m of a.mutualSpaces ?? []) {
    const nm = spaceNames.get(m.id) ?? (from ? spaceNames.get(`${from}\0${m.id}`) : undefined);
    if (nm) s.places.add(nm);
  }
  // A profile's friends are people around them, as much as a small group's members.
  const net = identityId.split('_')[1];
  for (const f of [...(a.mutualFriends ?? []), ...(a.friends ?? [])]) {
    const other = sideOf.get(`idn_${net}_${f}`) ?? sideOf.get(f);
    if (other && other !== s.id) {
      s.around.set(other, Math.max(s.around.get(other) ?? 0, 0.5));
      if (2 < s.minGroupSize) s.minGroupSize = 2;
    }
  }
}

// ------------------------------------------------------------------ finding pairs

export const pairKey = (a: string, b: string) => (a < b ? `${a}+${b}` : `${b}+${a}`);

const popcount = (x: bigint) => {
  let n = 0;
  while (x) {
    x &= x - 1n;
    n++;
  }
  return n;
};

/**
 * A difference hash with few cells brighter than the next: a mostly flat picture, one colour with initials or a small
 * mark (a network's letter picture). Every such picture hashes within a few bits of every other, so it tells nobody
 * apart: unrelated people's letter pictures came out "Nearly the same profile picture".
 */
const FLAT_BITS = 12;
const flat = (h: bigint) => popcount(h) < FLAT_BITS;

/** Pairs worth comparing, from keys they share. */
function candidates(L: Loaded, disable?: ReadonlySet<P.MatchEvidenceKind>): Set<string> {
  const pairs = new Set<string>();
  const index = new Map<string, string[]>();
  const put = (k: string, sid: string) => {
    const l = index.get(k);
    if (!l) index.set(k, [sid]);
    else if (l[l.length - 1] !== sid) l.push(sid);
  };
  const keyAllowed = (k: string): boolean => {
    if (!disable?.size) return true;
    if (k.startsWith('native:')) return !disable.has('bridge');
    if (k.startsWith('phone:') || k.startsWith('email:')) return !disable.has('contact');
    return !disable.has('claims');
  };
  for (const s of L.sides.values()) {
    for (const k of s.keys.keys()) if (keyAllowed(k)) put(`${k.startsWith('domain:') ? 'd' : 'k'}:${k}`, s.id);
    for (const c of s.claims) if (keyAllowed(c.key)) put(`${c.key.startsWith('domain:') ? 'd' : 'k'}:${c.key}`, s.id);
    for (const c of s.chatClaims) if (keyAllowed(c.key)) put(`${c.key.startsWith('domain:') ? 'd' : 'k'}:${c.key}`, s.id);
    if (!disable?.has('name')) {
      for (const n of s.names) {
        if (n.length >= 4) put(`n:${n}`, s.id);
        if (n.length >= 6 && !/^\d+$/.test(n)) put(`q:${n.slice(0, 5)}`, s.id);
      }
      for (const h of s.handles) {
        if (h.length >= 4 && !/^\d+$/.test(h)) {
          put(`n:${h}`, s.id);
          put(`w:${h}`, s.id);
        }
        if (h.length >= 6 && !/^\d+$/.test(h)) put(`q:${h.slice(0, 5)}`, s.id);
        const bare = h.replace(/\d+$/, '');
        if (bare.length >= 4 && bare !== h) {
          put(`n:${bare}`, s.id);
          put(`w:${bare}`, s.id);
        }
      }
      for (const w of s.words) if (w.length >= 4) put(`w:${w}`, s.id);
    }
    if (!disable?.has('picture')) {
      for (const h of s.hashes) for (let b = 0; b < 4; b++) put(`p${b}:${(h >> BigInt(b * 16)) & 0xffffn}`, s.id);
      for (const v of s.embeds) for (const band of visionSimHashBands(v)) put(band, s.id);
    }
  }
  // Common keys say nothing and cost much: a name forty people share is no lead, a word a dozen share no lead.
  const LIMIT: Record<string, number> = { k: 8, d: 3, n: 40, w: 12, p: 6, v: 8, q: 15 };
  for (const [k, l] of index) {
    if (l.length < 2 || l.length > (LIMIT[k[0]] ?? 6)) continue;
    for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) if (l[i] !== l[j]) pairs.add(pairKey(l[i], l[j]));
  }
  // People already known to be one person on several networks tie together those around them on each.
  if (!disable?.has('friends')) {
    const bridges = [...L.sides.values()].filter((s) => s.networks.size > 1 && s.around.size);
    const co = new Map<string, number>();
    for (const b of bridges) {
      const near = [...b.around.keys()].map((id) => L.sides.get(id)).filter((x): x is Side => !!x).slice(0, 80);
      for (let i = 0; i < near.length; i++)
        for (let j = i + 1; j < near.length; j++) {
          const x = near[i];
          const y = near[j];
          if ([...x.networks].some((n) => y.networks.has(n))) continue;
          const k = pairKey(x.id, y.id);
          co.set(k, (co.get(k) ?? 0) + 1);
        }
    }
    for (const [k, n] of co) if (n >= 2) pairs.add(k);
  }
  if (!disable?.has('handoff')) {
    for (const k of L.sharedUrls.keys()) pairs.add(k);
  }
  return pairs;
}

// ------------------------------------------------------------------ comparing two sides

interface Scored {
  key: string;
  a: Side;
  b: Side;
  evidence: P.MatchEvidence[];
  /** Weight per kind, before any fitted scale. */
  byKind: Record<string, number>;
}

/** Per-key side count plus worst-case same-network count (one person rarely has two accounts on one network). */
interface KeyFreq {
  total: number;
  maxPerNet: number;
}

/** Estimated distinct third-party people sharing a key (a 3-network unmerged person has maxPerNet=1, total=3 -> 0). */
function distinctOthers(freq: Map<string, KeyFreq>, key: string): number {
  const f = freq.get(key);
  if (!f) return 0;
  return Math.max(0, f.maxPerNet - 1, f.total - 3);
}

/** Corpus-wide frequency tables and character LM built once per run for empirical-Bayes surprisal scoring. */
interface CorpusStats {
  n: number;
  base: number;
  lm: CharLM;
  nameDf: Map<string, KeyFreq>;
  wordDf: Map<string, KeyFreq>;
  domainDf: Map<string, number>;
  placeDf: Map<string, number>;
  bioDf: Map<string, KeyFreq>;
  bioSides: number;
  fullNameTokens: Map<string, string[][]>;
}

function buildStats(L: Loaded): CorpusStats {
  const n = L.sides.size;
  const nameNet = new Map<string, Map<Network, number>>();
  const wordNet = new Map<string, Map<Network, number>>();
  const bioNet = new Map<string, Map<Network, number>>();
  const nameTot = new Map<string, number>();
  const wordTot = new Map<string, number>();
  const bioTot = new Map<string, number>();
  const domainDf = new Map<string, number>();
  const placeDf = new Map<string, number>();
  const lmTokens: string[] = [];
  const fullNameTokens = new Map<string, string[][]>();
  let bioSides = 0;

  const bump = (tot: Map<string, number>, byNet: Map<string, Map<Network, number>>, key: string, nets: Set<Network>) => {
    tot.set(key, (tot.get(key) ?? 0) + 1);
    let m = byNet.get(key);
    if (!m) byNet.set(key, (m = new Map()));
    for (const net of nets) if (net !== 'email') m.set(net, (m.get(net) ?? 0) + 1);
  };
  const freeze = (tot: Map<string, number>, byNet: Map<string, Map<Network, number>>): Map<string, KeyFreq> => {
    const out = new Map<string, KeyFreq>();
    for (const [k, total] of tot) {
      let maxPerNet = 1;
      const m = byNet.get(k);
      if (m) for (const c of m.values()) if (c > maxPerNet) maxPerNet = c;
      out.set(k, { total, maxPerNet });
    }
    return out;
  };

  for (const s of L.sides.values()) {
    const seenNames = new Set<string>();
    for (const x of s.names) seenNames.add(x);
    for (const h of s.handles) {
      seenNames.add(h);
      const bare = h.replace(/\d+$/, '');
      if (bare.length >= 4) seenNames.add(bare);
      if (h.length >= 3 && !/^\d+$/.test(h)) lmTokens.push(h);
    }
    for (const x of seenNames) bump(nameTot, nameNet, x, s.networks);

    for (const w of s.words) {
      bump(wordTot, wordNet, w, s.networks);
      lmTokens.push(w);
    }

    const seenDomains = new Set<string>();
    for (const c of s.claims) if (c.key.startsWith('domain:')) seenDomains.add(c.key);
    for (const c of s.chatClaims) if (c.key.startsWith('domain:')) seenDomains.add(c.key);
    for (const k of s.keys.keys()) if (k.startsWith('domain:')) seenDomains.add(k);
    for (const d of seenDomains) domainDf.set(d, (domainDf.get(d) ?? 0) + 1);

    const seenPlaces = new Set<string>();
    for (const p of s.places) {
      const np = normPlace(p);
      if (np.length >= 4) seenPlaces.add(np);
    }
    for (const p of seenPlaces) placeDf.set(p, (placeDf.get(p) ?? 0) + 1);

    if (s.bio.size > 0) {
      bioSides++;
      for (const w of s.bio) {
        bump(bioTot, bioNet, w, s.networks);
        lmTokens.push(w);
      }
    }

    // Collect multi-word real names (2+ alpha tokens of >= 3 chars, ignoring bridge "(Discord)" suffixes).
    const fulls: string[][] = [];
    for (const i of s.idents) {
      for (const raw of [i.display_name, i.nickname]) {
        if (!raw) continue;
        const cleaned = raw.replace(/\s*\([^)]+\)\s*$/, '').trim();
        const toks = tokens(cleaned).filter((t) => t.length >= 3 && /^[a-z]+$/.test(t));
        if (toks.length >= 2) fulls.push(toks);
      }
    }
    if (fulls.length) fullNameTokens.set(s.id, fulls);
  }

  return {
    n,
    base: priorLogOdds(n),
    lm: new CharLM(lmTokens),
    nameDf: freeze(nameTot, nameNet),
    wordDf: freeze(wordTot, wordNet),
    domainDf,
    placeDf,
    bioDf: freeze(bioTot, bioNet),
    bioSides,
    fullNameTokens,
  };
}

/** Tokenize a raw handle/name into meaningful pieces so compound handles (`ravi_routes`) score their parts cleanly. */
function rawTokensFor(s: Side, normalized: string): string[] {
  for (const i of s.idents) {
    for (const raw of [i.display_name, i.nickname, nameHandle(i.network, i.handle)]) {
      if (raw && norm(raw) === normalized) {
        const toks = tokens(raw).filter((t) => !/^\d+$/.test(t));
        if (toks.length) return toks;
      }
    }
  }
  return [normalized];
}

const netName = (n: Network) => NETWORK_META[n]?.name ?? n;
const on = (s: Side) => [...s.networks].map(netName).join(' and ');
/** Concise, unambiguous label for a side inside cluster explanations (`Sam Rivera (Signal)`, `Moth (Telegram · mothlight)`). */
function sideTag(s: Side): string {
  const net = on(s);
  const h = s.idents.map((i) => nameHandle(i.network, i.handle)).find((x): x is string => !!x && x.toLowerCase() !== s.name.toLowerCase());
  return h ? `${s.name} (${net} · ${h})` : `${s.name} (${net})`;
}

/** Verified external accounts a side holds (verified profile links + verified-equivalent own network accounts). */
function verifiedByService(s: Side): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const put = (svc: string, val: string) => {
    let set = out.get(svc);
    if (!set) out.set(svc, (set = new Set()));
    set.add(val);
  };
  for (const c of s.claims) {
    if (!c.verified) continue;
    const idx = c.key.indexOf(':');
    if (idx > 0) {
      const svc = c.key.slice(0, idx);
      if (svc !== 'phone' && svc !== 'email' && svc !== 'domain') put(svc, c.key.slice(idx + 1));
    }
  }
  for (const k of s.keys.keys()) {
    const idx = k.indexOf(':');
    if (idx > 0) {
      const svc = k.slice(0, idx);
      if (svc !== 'native' && svc !== 'phone' && svc !== 'email' && svc !== 'domain') put(svc, k.slice(idx + 1));
    }
  }
  return out;
}

function compare(L: Loaded, a: Side, b: Side, stats: CorpusStats, propFriends?: PropagatedFriends, disable?: ReadonlySet<P.MatchEvidenceKind>): Scored {
  const ev: P.MatchEvidence[] = [];
  const add = (kind: P.MatchEvidenceKind, text: string, weight: number, detail?: string) => {
    if (disable?.has(kind)) return;
    ev.push({ kind, text, weight, ...(detail ? { detail } : {}) });
  };
  const { n, lm, nameDf, wordDf, domainDf, placeDf, bioDf, bioSides } = stats;

  // Claims: what one side's profile says another account of theirs is, and the other side is.
  const claimOne = (x: Side, y: Side): { text: string; verified: boolean } | null => {
    for (const c of x.claims) {
      if (!y.keys.has(c.key)) continue;
      if (c.key.startsWith('domain:') && (domainDf.get(c.key) ?? 2) > 3) continue;
      const to = y.idents.find((i) => ownKeys(i).some((k) => k.key === c.key))?.network;
      const what = c.key.startsWith('phone:') ? 'number' : c.key.startsWith('email:') ? 'address' : c.key.startsWith('domain:') ? 'domain' : 'account';
      return {
        text: `${x.name}'s ${c.from ? netName(c.from) : on(x)} profile ${c.text}${c.verified ? ' (verified)' : ''}: ${y.name}'s ${to ? `${netName(to)} ` : ''}${what}`,
        verified: !!c.verified,
      };
    }
    return null;
  };
  const ab = claimOne(a, b);
  const ba = claimOne(b, a);
  const claimed = ab || ba;
  if (ab && ba) add('claims', `${ab.text}; and the other way round`, softMatchLLR(0, n, 16.5, 0.7));
  else if (claimed) add('claims', claimed.text, softMatchLLR(0, n, claimed.verified ? 15.0 : 13.5, claimed.verified ? 0.6 : 0.55));
  if (!claimed) {
    const shared = a.claims.find((c) => !c.key.startsWith('domain:') && b.claims.some((d) => d.key === c.key));
    if (shared) add('claims', `Both profiles ${shared.text}`, softMatchLLR(0, n, 13.0, 0.5));
    else {
      const dom = a.claims.find((c) => c.key.startsWith('domain:') && (domainDf.get(c.key) ?? 2) <= 3 && b.claims.some((d) => d.key === c.key));
      if (dom) {
        const kOther = Math.max(0, (domainDf.get(dom.key) ?? 2) - 2);
        const w = softMatchLLR(kOther, n, 11.0, 0.5);
        if (w >= 0.5) add('claims', `Both profiles ${dom.text}`, w);
      }
    }
  }
  // Self-claims mined from messages authored by a side ("my github is …", "add me on signal …").
  if (!ev.some((e) => e.kind === 'claims')) {
    const chatClaimOne = (x: Side, y: Side) => {
      for (const c of x.chatClaims) {
        if (!y.keys.has(c.key)) continue;
        if (c.key.startsWith('domain:') && (domainDf.get(c.key) ?? 2) > 3) continue;
        const kind: P.MatchEvidenceKind = c.key.startsWith('phone:') || c.key.startsWith('email:') ? 'contact' : 'claims';
        return { kind, text: `${x.name} ${c.text}: matches ${y.name}` };
      }
      return null;
    };
    const cc = chatClaimOne(a, b) ?? chatClaimOne(b, a);
    if (cc) {
      add(cc.kind, cc.text, softMatchLLR(0, n, 12.0, 0.48));
    } else {
      const sharedChat = a.chatClaims.find(
        (c) => (!c.key.startsWith('domain:') || (domainDf.get(c.key) ?? 2) <= 3) && (b.chatClaims.some((d) => d.key === c.key) || b.claims.some((d) => d.key === c.key)),
      );
      if (sharedChat) add('claims', `Both linked the same account (${sharedChat.text})`, softMatchLLR(0, n, 11.5, 0.45));
    }
  }
  // Contacts, bridges, and rare cross-network personal domains (e.g. Bluesky custom domain <-> custom email domain).
  for (const [k, t] of a.keys) {
    if (!b.keys.has(k)) continue;
    if (k.startsWith('native:')) add('bridge', `${t}: the same account through a bridge`, softMatchLLR(0, n, 18.0, 0.9));
    else if (k.startsWith('phone:') || k.startsWith('email:'))
      add('contact', `The same ${k.startsWith('phone:') ? 'phone number' : 'email address'} on both (${t})`, softMatchLLR(0, n, 16.0, 0.7));
    else if (k.startsWith('domain:') && (domainDf.get(k) ?? 2) <= 3 && !(a.networks.has('email') && b.networks.has('email'))) {
      const kOther = Math.max(0, (domainDf.get(k) ?? 2) - 2);
      const w = softMatchLLR(kOther, n, 11.0, 0.5);
      if (w >= 0.5) add('claims', `Both use the personal domain ${k.slice('domain:'.length)}`, w);
    } else continue;
    break;
  }
  if (!ev.some((e) => e.kind === 'contact'))
    for (const c of a.claims)
      if ((c.key.startsWith('phone:') || c.key.startsWith('email:')) && b.claims.some((d) => d.key === c.key)) {
        add('contact', `Both profiles ${c.text}`, softMatchLLR(0, n, 14.5, 0.6));
        break;
      }

  // Pictures: closest pair of hashes, weighted by hash distance and rarity (leaving out default pictures).
  let best = 65;
  let bestCount = 2;
  for (const x of a.hashes)
    for (const y of b.hashes) {
      const c = Math.max(L.hashCount.get(x) ?? 0, L.hashCount.get(y) ?? 0);
      if (c > 3) continue;
      const d = popcount(x ^ y);
      if (d < best) {
        best = d;
        bestCount = Math.max(2, c);
      }
    }
  if (best <= 4) {
    const s0 = best === 0 ? 9.5 : 8.8 - 0.25 * best;
    const w = softMatchLLR(Math.max(0, bestCount - 2), n, s0, 0.16);
    if (w >= 0.5) add('picture', best === 0 ? 'The same profile picture' : `Nearly the same profile picture (${best}/64 bits apart)`, w);
  } else if (best <= 9) {
    const s0 = 7.2 - 0.25 * (best - 5);
    const w = softMatchLLR(Math.max(0, bestCount - 2), n, s0, 0.12);
    if (w >= 0.4) add('picture', `A similar profile picture (${best}/64 bits apart)`, w);
  }

  // Names & handles: scored by empirical-Bayes surprisal + noisy-channel edit cost (strictly deduplicated across
  // handle, bare handle, handle-less-number, and display name so the same token is never credited twice).
  const matchedNameCore = new Set<string>();
  const handle = [...a.handles]
    .filter((h) => h.length >= 4 && !/^\d+$/.test(h) && (b.handles.has(h) || b.names.has(h)))
    .sort((x, y) => distinctOthers(nameDf, x) - distinctOthers(nameDf, y) || y.length - x.length)[0];
  const bareA = new Set([...a.handles].map((h) => h.replace(/\d+$/, '')).filter((h) => h.length >= 4 && !/^\d+$/.test(h)));
  const name = [...a.names]
    .filter((nm) => b.names.has(nm))
    .sort((x, y) => distinctOthers(nameDf, x) - distinctOthers(nameDf, y) || y.length - x.length)[0];
  const bare = handle
    ? undefined
    : [...b.handles]
        .map((h) => h.replace(/\d+$/, ''))
        .filter((h) => bareA.has(h) && h !== name)
        .sort((x, y) => distinctOthers(nameDf, x) - distinctOthers(nameDf, y) || y.length - x.length)[0];
  let named: string | undefined;

  if (handle) {
    const both = b.handles.has(handle);
    const where = `${netName(whereNamed(a, handle, true))} and ${netName(whereNamed(b, handle, both))}`;
    const kOther = distinctOthers(nameDf, handle);
    const s0 = lm.phraseSurprisal(rawTokensFor(a, handle), 9.0);
    const w = softMatchLLR(kOther, n, s0, both ? 0.35 : 0.25);
    if (w >= 0.3) {
      const dfN = nameDf.get(handle)?.total ?? 2;
      add(
        'name',
        `${both ? `The same handle, ${handle}, on ${where}` : `A handle on one is the name on the other: ${handle} (${where})`}${dfN > 2 ? ` (${dfN} people share it)` : ''}`,
        w,
      );
      matchedNameCore.add(handle);
      for (const t of rawTokensFor(a, handle)) matchedNameCore.add(t);
    }
  } else if (bare) {
    const kOther = distinctOthers(nameDf, bare);
    const s0 = lm.tokenSurprisal(bare, 8.8);
    const w = softMatchLLR(kOther, n, s0, 0.28, 1.8);
    if (w >= 0.3) {
      add('name', `Handles alike: ${bare}…`, w);
      matchedNameCore.add(bare);
    }
  } else {
    // A handle with a number on the end, the name on the other: pippa22 and Pippa (skip when both already share that
    // exact display name, so `alex` + `alex42` vs `alex` is never double-counted).
    named =
      [...bareA].find((h) => h !== name && !a.handles.has(h) && b.names.has(h)) ??
      [...b.handles]
        .map((h) => h.replace(/\d+$/, ''))
        .find((h) => h.length >= 4 && !/^\d+$/.test(h) && h !== name && !b.handles.has(h) && a.names.has(h));
    if (named) {
      const kOther = distinctOthers(nameDf, named);
      const s0 = lm.tokenSurprisal(named, 8.8);
      const w = softMatchLLR(kOther, n, s0, 0.3, 0.6);
      if (w >= 0.3) {
        add('name', `A handle on one, less its number, is the name on the other: ${named}`, w);
        matchedNameCore.add(named);
      }
    }
  }

  const subsumedByMatch = (tok: string) =>
    matchedNameCore.has(tok) ||
    (!!handle && (handle === tok || handle.includes(tok))) ||
    (!!bare && (bare === tok || bare.includes(tok))) ||
    (!!named && (named === tok || named.includes(tok)));

  if (name && name !== handle) {
    // Avoid double-counting when any matched handle / bare handle / handle-less-number already covered this name.
    if (!subsumedByMatch(name)) {
      const toks = rawTokensFor(a, name);
      const novelToks = toks.filter((t) => !subsumedByMatch(t));
      if (novelToks.length) {
        const kOther = distinctOthers(nameDf, name);
        const s0 = lm.phraseSurprisal(novelToks, 9.0);
        const w = softMatchLLR(kOther, n, s0, 0.35);
        if (w >= 0.3) {
          const dfN = nameDf.get(name)?.total ?? 2;
          add('name', `The same name, ${shown(a, name)}${dfN > 2 ? `, which ${dfN} people share` : ''}`, w);
          for (const t of novelToks) matchedNameCore.add(t);
        }
      }
    }
  } else if (!handle && !bare && !named) {
    // Noisy-channel approximate matching: pick the pair with the highest (core surprisal - edit cost) LLR.
    let bestW = 0;
    let bestPair: [string, string] | null = null;
    const aAll = new Set([...a.names, ...a.handles]);
    const bAll = new Set([...b.names, ...b.handles]);
    for (const x of aAll) {
      if (x.length < 5 || /^\d+$/.test(x)) continue;
      for (const y of bAll) {
        if (y.length < 5 || /^\d+$/.test(y) || x === y) continue;
        const ch = channelEditCost(x, y);
        let core: string;
        let editCost: number;
        if (ch) {
          core = ch.core;
          editCost = ch.cost;
        } else {
          if (x.length < 6 || y.length < 6) continue;
          const jw = jaroWinkler(x, y);
          if (jw < 0.92) continue;
          core = x.length <= y.length ? x : y;
          editCost = Math.max(2.8, (1 - jw) * 42);
        }
        const kOther = distinctOthers(nameDf, core);
        const s0 = lm.tokenSurprisal(core, 8.8);
        const w = softMatchLLR(kOther, n, s0, 0.3, editCost);
        if (w > bestW) {
          bestW = w;
          bestPair = [x, y];
        }
      }
    }
    if (bestW >= 0.45 && bestPair) {
      add('name', `Names alike: ${bestPair[0]} and ${bestPair[1]}`, bestW);
      matchedNameCore.add(bestPair[0]);
      matchedNameCore.add(bestPair[1]);
    } else {
      // Shared individual name words, weighted by each word's rarity (rare surnames beat common first names).
      const sharedWords = [...a.words]
        .filter((x) => x.length >= 4 && b.words.has(x))
        .map((w) => {
          const kOther = distinctOthers(wordDf, w);
          const s0 = lm.tokenSurprisal(w, 8.2);
          return { w, llr: softMatchLLR(kOther, n, s0, 0.2, 1.5) };
        })
        .filter((x) => x.llr > 0)
        .sort((x, y) => y.llr - x.llr);
      if (sharedWords.length) {
        let sum = 0;
        for (let i = 0; i < Math.min(3, sharedWords.length); i++) sum += sharedWords[i].llr / (1 + 0.5 * i);
        const w = Math.min(3.2, sum);
        if (w >= 0.4) {
          const top = sharedWords[0].w;
          const dfW = wordDf.get(top)?.total ?? 2;
          add('name', `A word of their names in common: ${top}${dfW > 2 ? ` (${dfW} people share it)` : ''}`, w);
          for (const sw of sharedWords) matchedNameCore.add(sw.w);
        }
      }
    }
  }

  // Friends: Adamic-Adar / inverse-degree surprisal over shared people around both (rare low-degree friends in small
  // groups count much more than high-degree connectors in big groups, with correlation damping across multiple people),
  // plus Stage 3 provisional cross-network bridge contacts when Pass-2 propagation ran.
  const sharedFriends: { name: string; contrib: number }[] = [];
  for (const [id, wa] of a.around) {
    const wb = b.around.get(id);
    if (wb === undefined) continue;
    const friend = L.sides.get(id);
    const deg = friend?.around.size ?? 1;
    const contrib = Math.min(wa, wb) * Math.log((n + 20) / Math.max(2, deg + 1));
    if (contrib > 0) sharedFriends.push({ name: friend?.name ?? 'someone', contrib });
  }
  let directFriendW = 0;
  if (sharedFriends.length) {
    sharedFriends.sort((x, y) => y.contrib - x.contrib);
    let friendLLR = 0;
    for (let i = 0; i < sharedFriends.length; i++) friendLLR += (SOFT_TAU * sharedFriends[i].contrib) / (1 + 0.22 * i);
    directFriendW = Math.min(4.2, friendLLR);
    if (directFriendW >= 0.45) {
      const names = sharedFriends.slice(0, 3).map((x) => x.name);
      add('friends', `${sharedFriends.length} ${sharedFriends.length === 1 ? 'person' : 'people'} around both: ${names.join(', ')}${sharedFriends.length > 3 ? '…' : ''}`, directFriendW);
    } else {
      directFriendW = 0;
    }
  }
  if (propFriends && propFriends.weight >= 0.45) {
    const room = Math.max(0, 4.2 - directFriendW);
    const pw = Math.min(room, propFriends.weight);
    if (pw >= 0.45) {
      add(
        'friends',
        `${propFriends.count} likely-shared ${propFriends.count === 1 ? 'contact' : 'contacts'}: ${propFriends.names.join(', ')}${propFriends.count > 3 ? '…' : ''}`,
        pw,
      );
    }
  }
  const hasFriends = ev.some((e) => e.kind === 'friends');
  const placeOverlap = placeOverlapLLR(a, b, placeDf, n, hasFriends);
  if (placeOverlap) {
    add('friends', `Both in ${placeOverlap.names.join(' and ')}`, placeOverlap.weight);
  }

  // Bios: IDF + character-LM surprisal over shared rare words (skipping words already matched in names/handles).
  if (a.bio.size >= 2 && b.bio.size >= 2) {
    const sharedBio: { w: string; llr: number }[] = [];
    for (const w of a.bio) {
      if (!b.bio.has(w) || matchedNameCore.has(w)) continue;
      const kOther = distinctOthers(bioDf, w);
      const s0 = lm.tokenSurprisal(w, 7.5);
      const q = nullFreq(kOther, bioSides, s0);
      const llr = Math.max(0, 0.35 * -Math.log(q) - 0.95);
      if (llr > 0) sharedBio.push({ w, llr });
    }
    if (sharedBio.length >= 2) {
      sharedBio.sort((x, y) => y.llr - x.llr);
      let bioSum = 0;
      for (let i = 0; i < Math.min(6, sharedBio.length); i++) bioSum += sharedBio[i].llr / (1 + 0.55 * i);
      const w = Math.min(2.6, bioSum);
      if (w >= 0.45) {
        const shownWords = sharedBio.slice(0, 4).map((x) => x.w);
        add('bio', `Bios share rare words: ${shownWords.join(', ')}${sharedBio.length > 4 ? '…' : ''}`, w);
      }
    }
  }

  // Direct chats with you: one went quiet as the other began (within three weeks), or both going on at once.
  if (a.direct && b.direct) {
    const [x, y] = a.direct.first <= b.direct.first ? [a.direct, b.direct] : [b.direct, a.direct];
    const gap = y.first - x.last;
    const DAY = 86_400_000;
    if (gap >= -3 * DAY && gap <= 21 * DAY && x.n >= 3) add('handoff', `Your chat on ${x === a.direct ? on(a) : on(b)} went quiet as the one on ${x === a.direct ? on(b) : on(a)} began`, W.handoff);
    else if (gap < -30 * DAY && [...a.directNets].some((net) => b.directNets.has(net)))
      add('against', `You talk to both at once on ${[...a.directNets].filter((net) => b.directNets.has(net)).map(netName).join(', ')}`, W.overlap);
  }

  // Cross-posted rare URLs shared by 2–3 sides across different networks within 7 days.
  const key = pairKey(a.id, b.id);
  const urlHit = L.sharedUrls.get(key);
  if (urlHit) {
    const w = Math.min(2.6, 1.8 + 0.6 * (urlHit.count - 1));
    add('handoff', urlHit.count > 1 ? `Both shared ${urlHit.count} of the same links in chat (including ${urlHit.display})` : `Both shared the same link in chat (${urlHit.display})`, w);
  }

  // Negative evidence: same network, conflicting verified external accounts, or incompatible full real names.
  const same = [...a.networks].filter((net) => b.networks.has(net) && net !== 'email');
  if (same.length) add('against', `Both are on ${same.map(netName).join(' and ')}`, W.sameNetwork);

  const hasHardLink = ev.some((e) => e.kind === 'claims' || e.kind === 'contact' || e.kind === 'bridge');

  // Diurnal / timezone activity fingerprint (only for active sides with >= 40 messages).
  const diurnalHit = diurnalLLR(L.diurnal.get(a.id), L.diurnal.get(b.id), hasHardLink, ev.some((e) => e.weight > 0));
  if (diurnalHit) add(diurnalHit.kind, diurnalHit.text, diurnalHit.weight);

  // Vision embeddings (CLIP-ViT-B/32): catches cropped, filtered, re-uploaded, or visually matching avatars that
  // 64-bit grayscale dHash misses. Takes max(dHash, CLIP) so the same picture is never double-counted.
  if (!disable?.has('picture') && a.embeds.length && b.embeds.length) {
    let bestCos = -1;
    for (const va of a.embeds) {
      for (const vb of b.embeds) {
        const c = visionCosine(va, vb);
        if (c > bestCos) bestCos = c;
      }
    }
    const hasOtherNonPic = ev.some((e) => e.weight > 0 && e.kind !== 'picture');
    const vis = visionLLR(bestCos, hasOtherNonPic);
    if (vis) {
      const picIdx = ev.findIndex((e) => e.kind === 'picture');
      if (picIdx < 0) {
        add('picture', vis.text, vis.weight);
      } else if (vis.weight > ev[picIdx].weight) {
        ev[picIdx] = { kind: 'picture', text: vis.text, weight: vis.weight };
      }
    }
  }
  if (!hasHardLink) {
    const verA = verifiedByService(a);
    const verB = verifiedByService(b);
    for (const [svc, valsA] of verA) {
      const valsB = verB.get(svc);
      if (!valsB || [...valsA].some((v) => valsB.has(v))) continue;
      add('against', `Different verified ${svc} accounts (${[...valsA][0]} vs ${[...valsB][0]})`, W.diffVerified);
      break;
    }
  }

  if (!hasHardLink && !ev.some((e) => e.kind === 'name')) {
    const fullA = stats.fullNameTokens.get(a.id);
    const fullB = stats.fullNameTokens.get(b.id);
    if (fullA && fullB) {
      const anyWordOverlap = [...a.words].some((w) => b.words.has(w)) || [...a.handles].some((h) => [...b.words].some((w) => w.length >= 4 && h.includes(w))) || [...b.handles].some((h) => [...a.words].some((w) => w.length >= 4 && h.includes(w)));
      let bestJW = 0;
      if (!anyWordOverlap) {
        for (const x of a.names)
          for (const y of b.names) {
            const jw = jaroWinkler(x, y);
            if (jw > bestJW) bestJW = jw;
          }
      }
      if (!anyWordOverlap && bestJW < 0.8) {
        add('against', `Different full names (${a.name} vs ${b.name})`, W.diffFullName);
      }
    }
  }

  // When a match rests purely on a shared name (no hard link, picture, friends, bio, or handoff), two completely
  // unrelated explicit handles (`alex42` vs `bramble`) are mild evidence against being the same person.
  const hasNonNamePositive = ev.some((e) => e.weight > 0 && e.kind !== 'name');
  if (!hasHardLink && !hasNonNamePositive && ev.some((e) => e.kind === 'name')) {
    const expA = [...a.handles].filter((h) => h.length >= 4 && !/^\d+$/.test(h));
    const expB = [...b.handles].filter((h) => h.length >= 4 && !/^\d+$/.test(h));
    if (expA.length && expB.length) {
      const anyRelated = expA.some((ha) =>
        expB.some((hb) => {
          const ba = ha.replace(/\d+$/, '');
          const bb = hb.replace(/\d+$/, '');
          return (
            ha === hb ||
            ha.includes(hb) ||
            hb.includes(ha) ||
            (ba.length >= 3 && bb.length >= 3 && (ba.includes(bb) || bb.includes(ba))) ||
            jaroWinkler(ha, hb) >= 0.72
          );
        }),
      );
      if (!anyRelated) {
        add('against', `Different handles (${shown(a, expA[0])} vs ${shown(b, expB[0])})`, W.diffHandle);
      }
    }
  }

  // Passive large-server isolation: a side only ever seen in large public servers (>= 40 members) with no DMs, no
  // small groups, no hard links, no picture, and no shared social context comes from a much wider stranger pool.
  const hasCorroboration = hasHardLink || ev.some((e) => e.weight > 0 && (e.kind === 'picture' || e.kind === 'friends'));
  const stranger = crowdStrangerPenalty({ direct: !!a.direct, around: a.around, minGroupSize: a.minGroupSize }, { direct: !!b.direct, around: b.around, minGroupSize: b.minGroupSize }, hasCorroboration);
  if (stranger) add('against', stranger.text, stranger.weight);

  const m = L.model.get(key);
  if (m) {
    const cards = `Account 1 - ${card(a)}\nAccount 2 - ${card(b)}`;
    add('model', `jev read both profiles: ${Math.round(m.p * 100)}% one person`, Math.max(-W.model, Math.min(W.model, Math.log(m.p / (1 - m.p + 1e-6)) * 0.6)), cards);
  }

  const byKind: Record<string, number> = {};
  for (const e of ev) byKind[e.kind] = (byKind[e.kind] ?? 0) + e.weight;
  return { key, a, b, evidence: ev.sort((x, y) => Math.abs(y.weight) - Math.abs(x.weight)), byKind };
}

/** The network of a side's account with this handle (or name). */
function whereNamed(s: Side, n: string, handle: boolean): Network {
  for (const i of s.idents) {
    const h = nameHandle(i.network, i.handle);
    if (handle ? norm(h) === n : [i.display_name, i.nickname, h].some((x) => norm(x) === n)) return i.network;
  }
  return s.idents[0].network;
}

/** The name as they wrote it, for the card, rather than squashed. */
function shown(s: Side, n: string): string {
  for (const i of s.idents) for (const x of [i.display_name, i.nickname, nameHandle(i.network, i.handle)]) if (x && norm(x) === n) return x;
  return n;
}

// ------------------------------------------------------------------ learning from decisions

/**
 * Scales per evidence kind fitted to your decisions: class-balanced, prior-preserving logistic regression on the kinds'
 * summed weights. Balancing positives and negatives prevents automatic merges from drowning out "Not the same" clicks,
 * and capping `name <= 1.05` and `bias <= 0.5` preserves the exact `ln(N)` cancellation with the hub-size prior so
 * common first names never get amplified on large hubs.
 */
export function fitScales(rows: { x: Record<string, number>; y: 0 | 1 }[], base: number = W.base): { scales: Record<string, number>; bias: number } | null {
  const yes = rows.filter((r) => r.y === 1).length;
  const no = rows.length - yes;
  if (yes < 4 || no < 4) return null;
  const scales: Record<string, number> = Object.fromEntries(KINDS.map((k) => [k, 1]));
  let bias = 0;
  const lr = 0.05;
  const nEff = 2 * Math.min(yes, no);
  const pull = Math.max(0.35, 4 / nEff);
  const pullBias = pull * 2.0;
  const wPos = 0.5 / yes;
  const wNeg = 0.5 / no;
  for (let step = 0; step < 400; step++) {
    const g: Record<string, number> = Object.fromEntries(KINDS.map((k) => [k, 0]));
    let gb = 0;
    for (const r of rows) {
      let z = base + bias;
      for (const k of KINDS) z += (r.x[k] ?? 0) * scales[k];
      const w = r.y === 1 ? wPos : wNeg;
      const d = (sigmoid(z) - r.y) * w;
      gb += d;
      for (const k of KINDS) g[k] += d * (r.x[k] ?? 0);
    }
    for (const k of KINDS) scales[k] -= lr * (g[k] + pull * (scales[k] - 1));
    bias -= lr * (gb + pullBias * bias);
    for (const k of KINDS) {
      const hi = k === 'name' ? 1.05 : 1.15;
      scales[k] = Math.max(0.35, Math.min(hi, scales[k]));
    }
    bias = Math.max(-1.5, Math.min(0.5, bias));
  }
  return { scales, bias };
}

/** Each person you merged on several networks, compared as its networks' parts: what a yes looks like. */
function mergedExamples(L: Loaded, stats: CorpusStats): Record<string, number>[] {
  const out: Record<string, number>[] = [];
  for (const s of L.sides.values()) {
    if (s.networks.size < 2) continue;
    const parts = [...s.networks].map((net) => partOf(L, s, net));
    for (let i = 1; i < parts.length; i++) {
      const byKind = compare(L, parts[0], parts[i], stats).byKind;
      // Skip merges with zero observable cross-network signal so manual merges never push bias upward.
      if (Object.values(byKind).some((v) => v > 0)) out.push(byKind);
    }
    if (out.length > 200) break;
  }
  return out;
}

/** A side's identities on one network, as a side of its own (for learning from merges already made). */
function partOf(L: Loaded, s: Side, n: Network): Side {
  const idents = s.idents.filter((i) => i.network === n);
  const hashes: bigint[] = [];
  const embeds: Float32Array[] = [];
  for (const i of idents) {
    const h = L.hashByIdent.get(i.id);
    if (h !== undefined && !hashes.includes(h)) hashes.push(h);
    const emb = L.embedByIdent.get(i.id);
    if (emb) embeds.push(emb);
  }
  const p: Side = { ...s, id: `${s.id}#${n}`, idents, networks: new Set([n]), names: new Set(), handles: new Set(), words: new Set(), keys: new Map(), claims: [], chatClaims: [], bio: new Set(), links: [], places: new Set(), hashes, embeds };
  for (const i of idents) {
    const h = nameHandle(i.network, i.handle);
    for (const x of [i.display_name, i.nickname, h]) addName(p, x);
    if (h) p.handles.add(norm(h));
    for (const k of ownKeys(i)) p.keys.set(k.key, k.text);
  }
  // Claims and bios are the side's as a whole; kept only on the part whose network made them would need the source.
  p.claims = n === [...s.networks][0] ? s.claims : [];
  return p;
}

// ------------------------------------------------------------------ the run

/** A short text card of a side for jev: names, handles, networks, bio, links, places. No message text. */
function card(s: Side): string {
  const ids = s.idents.map((i) => `${netName(i.network)}${i.handle ? ` ${i.handle}` : ''}${i.display_name && i.display_name !== i.handle ? ` (${i.display_name})` : ''}`).slice(0, 4);
  const bio = s.bioText ? ` Bio: ${s.bioText.replace(/\s+/g, ' ').slice(0, 200)}` : '';
  const links = s.links.length ? ` Links: ${s.links.slice(0, 3).map((l) => `${l.label} ${l.value}`).join(', ')}.` : '';
  const places = s.places.size ? ` Places: ${[...s.places].slice(0, 3).join(', ')}.` : '';
  return `${s.name}${s.pronouns ? ` (${s.pronouns})` : ''}: ${ids.join('; ')}.${bio}${links}${places}`;
}

const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
};

function sideView(s: Side, sharedPlaces?: Set<string>): P.MatchSide {
  const avatar = s.idents.find((i) => i.avatar_url)?.avatar_url ?? null;
  const bio = s.bioText ? s.bioText.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  const places = [...s.places].sort((x, y) => Number(!!sharedPlaces?.has(y)) - Number(!!sharedPlaces?.has(x)) || x.localeCompare(y)).slice(0, 4);
  return {
    id: s.id,
    name: s.name,
    avatar,
    identities: s.idents.slice(0, 8).map((i) => ({ id: i.id, network: i.network, handle: i.handle, name: i.nickname ?? i.display_name })),
    ...(s.direct ? { direct: true, directMessages: s.direct.n, lastDirectAt: s.direct.last } : {}),
    ...(bio ? { bio } : {}),
    ...(s.pronouns ? { pronouns: s.pronouns } : {}),
    ...(s.links.length ? { links: s.links.slice(0, 3) } : {}),
    ...(places.length ? { places } : {}),
    hasProfile: s.hasProfile,
  };
}

/** A side seen only on Luma or Partiful, with no chat or group of yours around them: a guest at someone's party. */
const eventStranger = (s: Side) => !s.direct && !s.around.size && s.idents.every((i) => isEventNetwork(i.network));

export function runWithRollups(db: Database, opts: { now?: number; limit?: number } = {}): { run: MatchRun; saves: RollupSave[] } {
  const saves: RollupSave[] = [];
  const res = runInternal(db, opts, saves);
  return { run: res, saves };
}

export function run(db: Database, opts: { now?: number; limit?: number; eval?: MatchEvalOpts } = {}): MatchRun {
  return runInternal(db, opts);
}

function runInternal(db: Database, opts: { now?: number; limit?: number; eval?: MatchEvalOpts } = {}, saves?: RollupSave[]): MatchRun {
  const t0 = performance.now();
  const now = opts.now ?? Date.now();
  const evalOpts = opts.eval;
  const disable = evalOpts?.disableKinds;
  const snap = evalOpts?.preloaded;
  const L = snap ? snap._L : load(db, now, evalOpts, saves);
  const tLoad = performance.now();
  const stats = snap ? snap._stats : buildStats(L);
  const tStats = performance.now();
  const pairs = candidates(L, disable);
  const tCand = performance.now();

  // Learn from decisions: recompute 'no' pairs fresh against the current Stage 1-3 scoring whenever both sides still
  // exist (eliminating stale pre-Stage-1 weight drift), and keep fresh per-network merged examples for 'yes'.
  const rows: { x: Record<string, number>; y: 0 | 1 }[] = [];
  for (const [k, d] of L.decisions) {
    if (d.decision === 'later') continue;
    if (d.decision === 'no') {
      const [x, y] = k.split('+');
      const a = L.sides.get(x);
      const b = L.sides.get(y);
      if (a && b) {
        const fresh = compare(L, a, b, stats, undefined, disable).byKind;
        if (Object.values(fresh).some((v) => v > 0)) rows.push({ x: fresh, y: 0 });
      } else if (d.features && d.features._v === 3) {
        rows.push({ x: d.features, y: 0 });
      }
    } else if (d.decision === 'yes' && d.features && d.features._v === 3) {
      rows.push({ x: d.features, y: 1 });
    }
  }
  const yesBefore = evalOpts?.ignoreDecisions ? [] : mergedExamples(L, stats);
  for (const x of yesBefore) rows.push({ x, y: 1 });
  const fit = evalOpts?.ignoreDecisions ? null : fitScales(rows, stats.base);

  const effBase = stats.base + (fit?.bias ?? 0);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const evalPair = (a: Side, b: Side, decision?: 'no' | 'later' | 'yes', propFriends?: PropagatedFriends) => {
    const s = compare(L, a, b, stats, propFriends, disable);
    let pos = 0;
    let neg = 0;
    for (const e of s.evidence) {
      const w = e.weight * (fit?.scales[e.kind] ?? 1);
      if (w > 0) pos += w;
      else if (w < 0) neg += w;
    }
    if (decision === 'no') neg = Math.min(neg, -20);
    const z = effBase + pos + neg;
    return {
      s,
      pos,
      neg,
      z,
      p: sigmoid(z),
      clusterDelta: undefined as number | undefined,
      clusterReason: undefined as string | undefined,
      uncertaintyDelta: undefined as number | undefined,
      uncertaintyReason: undefined as string | undefined,
    };
  };

  type PairEntry = ReturnType<typeof evalPair>;
  const evaluated = new Map<string, PairEntry>();
  const active: PairEntry[] = [];
  for (const k of pairs) {
    const [x, y] = k.split('+');
    const a = L.sides.get(x);
    const b = L.sides.get(y);
    if (!a || !b) continue;
    // Two people met only on event sites' guest lists: strangers to you both, no one to merge (docs/events.md).
    if (eventStranger(a) && eventStranger(b)) continue;
    const d = L.decisions.get(k);
    if (d && d.decision !== 'yes') continue;
    const entry = evalPair(a, b, d?.decision);
    evaluated.set(k, entry);
    if (entry.p >= MATCH_FAINT) active.push(entry);
  }

  // Stage 2: solve each connected component of active pairs jointly as a Bayesian partition over entities so competing
  // matches explain each other away, triangles reinforce cleanly, and contradictions split bogus multi-way groups.
  const buildComponents = (edges: PairEntry[]): string[][] => {
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      const la = adj.get(e.s.a.id);
      if (la) la.push(e.s.b.id);
      else adj.set(e.s.a.id, [e.s.b.id]);
      const lb = adj.get(e.s.b.id);
      if (lb) lb.push(e.s.a.id);
      else adj.set(e.s.b.id, [e.s.a.id]);
    }
    const seen = new Set<string>();
    const comps: string[][] = [];
    for (const id of adj.keys()) {
      if (seen.has(id)) continue;
      const comp: string[] = [];
      const stack = [id];
      seen.add(id);
      while (stack.length) {
        const cur = stack.pop()!;
        comp.push(cur);
        for (const nxt of adj.get(cur) ?? []) {
          if (seen.has(nxt)) continue;
          seen.add(nxt);
          stack.push(nxt);
        }
      }
      comps.push(comp);
    }
    return comps;
  };

  const solvePass = (edges: PairEntry[], propScores?: Map<string, PropagatedFriends>) => {
    const activeByKey = new Map<string, PairEntry>(edges.map((e) => [e.s.key, e]));
    const clusters: string[][] = [];
    const clusterIdOf = new Map<string, number>();
    let nextCid = 0;

    // Reset previous pass's cluster deltas before solving.
    for (const e of edges) {
      e.p = sigmoid(e.z);
      e.clusterDelta = undefined;
      e.clusterReason = undefined;
    }

    const solveSet = (comp: string[], depth = 0) => {
      if (comp.length < 3) {
        if (comp.length === 2) {
          const entry = activeByKey.get(pairKey(comp[0], comp[1]));
          if (entry && entry.p >= 0.5) {
            const cid = nextCid++;
            clusterIdOf.set(comp[0], cid);
            clusterIdOf.set(comp[1], cid);
          }
        }
        return;
      }
      // Split abnormally huge weak components by raising the edge floor so inference stays sub-millisecond.
      if (comp.length > 28 && depth < 2) {
        const floor = depth === 0 ? MATCH_SHOWN : 0.5;
        const inComp = new Set(comp);
        const subEdges = edges.filter((e) => e.p >= floor && inComp.has(e.s.a.id) && inComp.has(e.s.b.id));
        for (const sub of buildComponents(subEdges)) solveSet(sub, depth + 1);
        return;
      }
      const compEdges: ClusterEdge[] = [];
      for (let i = 0; i < comp.length; i++) {
        const u = L.sides.get(comp[i])!;
        for (let j = i + 1; j < comp.length; j++) {
          const v = L.sides.get(comp[j])!;
          const k = pairKey(u.id, v.id);
          const d = L.decisions.get(k);
          let entry = evaluated.get(k);
          if (!entry) {
            entry = evalPair(u, v, d?.decision, propScores?.get(k));
            evaluated.set(k, entry);
          } else if (d?.decision === 'no') {
            entry = { ...entry, neg: Math.min(entry.neg, -20) };
          }
          if (entry.pos !== 0 || entry.neg !== 0) {
            compEdges.push({ a: u.id, b: v.id, pos: entry.pos, neg: entry.neg });
          }
        }
      }
      const sol = solveComponent(comp, effBase, compEdges);
      for (const c of sol.mapClusters) {
        const cid = nextCid++;
        for (const id of c) clusterIdOf.set(id, cid);
        if (c.length >= 3 && c.length <= 8) clusters.push(c);
      }

      // Map each node to its MAP cluster for clear reinforcement explanations.
      const clusterOf = new Map<string, string[]>();
      for (const c of sol.mapClusters) for (const id of c) clusterOf.set(id, c);

      // Update active pairs in this component with their marginal co-clustering probabilities and explanations.
      for (let i = 0; i < comp.length; i++) {
        for (let j = i + 1; j < comp.length; j++) {
          const aId = comp[i];
          const bId = comp[j];
          const k = pairKey(aId, bId);
          const entry = activeByKey.get(k);
          if (!entry) continue;
          const marg = sol.marginals.get(k);
          if (marg === undefined) continue;
          const clamped = Math.min(0.9999, Math.max(0.0001, marg));
          const zMarg = Math.log(clamped / (1 - clamped));
          const delta = round2(zMarg - entry.z);
          entry.p = marg;
          if (Math.abs(delta) >= 0.25) {
            entry.clusterDelta = delta;
            if (delta < 0) {
              // Find the strongest rival claiming either side.
              let bestRivalP = 0;
              let bestOwner = '';
              let bestRival: Side | undefined;
              for (const other of comp) {
                if (other === aId || other === bId) continue;
                const pa = sol.marginals.get(pairKey(aId, other)) ?? 0;
                const pb = sol.marginals.get(pairKey(bId, other)) ?? 0;
                if (pa > bestRivalP) {
                  bestRivalP = pa;
                  bestOwner = L.sides.get(aId)?.name ?? 'One account';
                  bestRival = L.sides.get(other);
                }
                if (pb > bestRivalP) {
                  bestRivalP = pb;
                  bestOwner = L.sides.get(bId)?.name ?? 'One account';
                  bestRival = L.sides.get(other);
                }
              }
              const rivalLabel = bestRival ? sideTag(bestRival) : '';
              if (rivalLabel && bestRivalP >= marg + 0.12) entry.clusterReason = `Explained away: ${bestOwner} matches ${rivalLabel} (${Math.round(bestRivalP * 100)}%) more strongly`;
              else if (rivalLabel && bestRivalP >= 0.25) entry.clusterReason = `Split between competing matches (including ${rivalLabel}, ${Math.round(bestRivalP * 100)}%)`;
              else entry.clusterReason = `Held back by a conflict elsewhere in this ${comp.length}-account group`;
            } else {
              // Prefer a 3rd bridging account that connects strongly to BOTH a and b (naming its network so identical
              // display names stay distinguishable); otherwise explain which rival was pulled away.
              const inSameCluster = new Set((clusterOf.get(aId) ?? []).filter((id) => id !== aId && id !== bId));
              let bestBridge: Side | undefined;
              let bestBridgeP = 0;
              let bestInMap = false;
              for (const other of comp) {
                if (other === aId || other === bId) continue;
                const pa = sol.marginals.get(pairKey(aId, other)) ?? 0;
                const pb = sol.marginals.get(pairKey(bId, other)) ?? 0;
                const mp = Math.min(pa, pb);
                const inMap = inSameCluster.has(other);
                if (mp >= 0.2 && (inMap && !bestInMap ? true : inMap === bestInMap && mp > bestBridgeP)) {
                  bestBridgeP = mp;
                  bestBridge = L.sides.get(other);
                  bestInMap = inMap;
                }
              }
              if (bestBridge) {
                entry.clusterReason = `Both also match ${sideTag(bestBridge)} (${Math.round(bestBridgeP * 100)}%)`;
              } else {
                // Boosted via explaining-away of a rival elsewhere in the component.
                let rivalWinner: Side | undefined;
                let rivalWinP = 0;
                for (const other of comp) {
                  if (other === aId || other === bId) continue;
                  for (const partner of comp) {
                    if (partner === other || partner === aId || partner === bId) continue;
                    const pp = sol.marginals.get(pairKey(other, partner)) ?? 0;
                    if (pp > rivalWinP) {
                      rivalWinP = pp;
                      rivalWinner = L.sides.get(partner);
                    }
                  }
                }
                entry.clusterReason =
                  rivalWinner && rivalWinP >= 0.5
                    ? `Stronger because a competing account paired with ${sideTag(rivalWinner)} (${Math.round(rivalWinP * 100)}%) instead`
                    : `Boosted by joint scoring across this ${comp.length}-account group`;
              }
            }
          }
        }
      }
    };
    for (const comp of buildComponents(edges)) solveSet(comp);
    return { clusters, clusterIdOf };
  };

  // Pass 1: direct evidence + Stage 2 MAP partitioning.
  const tScore = performance.now();
  let { clusters: mapClusters, clusterIdOf } = solvePass(active);
  const tCluster = performance.now();

  // Pass 2 (Stage 3): promote Pass-1 high-confidence MAP-consistent matches into provisional cross-network bridges,
  // discovering 2-hop mutual contacts (and new candidate pairs) before re-solving affected components.
  const pass2Candidates = new Set<string>();
  if (!disable?.has('friends')) {
    const graphSides = new Map<string, GraphSide>();
    for (const [id, s] of L.sides) {
      graphSides.set(id, { id, name: s.name, networks: s.networks, around: s.around, direct: !!s.direct, minGroupSize: s.minGroupSize, places: s.places });
    }
    const seeds: BridgeSeed[] = active.filter((e) => e.p >= 0.75).map((e) => ({ a: e.s.a.id, b: e.s.b.id, p: e.p }));
    const prop = propagateBridges(graphSides, seeds, clusterIdOf, stats.n);
    if (prop.scores.size > 0) {
      let changed = false;
      const activeSet = new Set(active.map((e) => e.s.key));
      for (let i = 0; i < active.length; i++) {
        const k = active[i].s.key;
        const pf = prop.scores.get(k);
        if (!pf) continue;
        const d = L.decisions.get(k);
        const updated = evalPair(active[i].s.a, active[i].s.b, d?.decision, pf);
        active[i] = updated;
        evaluated.set(k, updated);
        changed = true;
      }
      for (const k of prop.discovered) {
        pass2Candidates.add(k);
        if (activeSet.has(k)) continue;
        const [x, y] = k.split('+');
        const a = L.sides.get(x);
        const b = L.sides.get(y);
        if (!a || !b || (eventStranger(a) && eventStranger(b))) continue;
        const d = L.decisions.get(k);
        if (d && d.decision !== 'yes') continue;
        const entry = evalPair(a, b, d?.decision, prop.scores.get(k));
        evaluated.set(k, entry);
        if (entry.p >= MATCH_FAINT) {
          active.push(entry);
          activeSet.add(k);
          changed = true;
        }
      }
      if (changed) {
        ({ clusters: mapClusters, clusterIdOf } = solvePass(active, prop.scores));
      }
    }
  }
  const tProp = performance.now();

  // Stage 3 epistemic uncertainty moderation: apply MacKay's logistic-normal factor to single-modality positive scores
  // so an uncorroborated name match with unfetched profiles stays humble instead of claiming 99%.
  for (const entry of active) {
    const clamped = Math.min(0.9999, Math.max(0.0001, entry.p));
    const zCur = Math.log(clamped / (1 - clamped));
    const ev = entry.s.evidence;
    const hasHardLink = ev.some((e) => e.kind === 'claims' || e.kind === 'contact' || e.kind === 'bridge');
    const positiveKinds = ev.filter((e) => e.weight * (fit?.scales[e.kind] ?? 1) >= 0.45).map((e) => e.kind);
    const hasStrongPicture = ev.some((e) => e.kind === 'picture' && e.weight >= 2.2);
    const hasStrongFriends = ev.some((e) => e.kind === 'friends' && e.weight >= 2.5);
    const missingProfiles = Number(!entry.s.a.hasProfile) + Number(!entry.s.b.hasProfile);
    const missingPictures =
      (entry.s.a.idents.some((i) => i.avatar_url) && !entry.s.a.hashes.length && !entry.s.a.embeds.length) ||
      (entry.s.b.idents.some((i) => i.avatar_url) && !entry.s.b.hashes.length && !entry.s.b.embeds.length);
    const mod = moderateLogOdds(zCur, { hasHardLink, positiveKinds, hasStrongPicture, hasStrongFriends, missingProfiles, missingPictures });
    if (mod.delta !== 0) {
      entry.p = sigmoid(mod.zMod);
      entry.uncertaintyDelta = round2(mod.delta);
      entry.uncertaintyReason = mod.reason;
    }
  }

  const scored = active.filter((e) => e.p >= MATCH_FAINT);
  scored.sort((x, y) => y.p - x.p);
  const limit = opts.limit ?? 400;
  const shownPairs = scored.filter((s) => s.p >= MATCH_SHOWN).slice(0, limit);

  const base = round2(effBase);
  const view = (entry: PairEntry): P.MatchSuggestion => {
    const s = entry.s;
    const sharedPlaces = [...s.a.places].filter((p) => s.b.places.has(p)).slice(0, 4);
    const sharedSet = sharedPlaces.length ? new Set(sharedPlaces) : undefined;
    const evidence = s.evidence
      .map((e): P.MatchEvidence => {
        const sc = fit?.scales[e.kind] ?? 1;
        const eff = round2(e.weight * sc);
        const scaled = !!fit && Math.abs(sc - 1) >= 0.05;
        return { ...e, weight: eff, ...(scaled ? { rawWeight: round2(e.weight), scale: round2(sc) } : {}) };
      })
      .sort((x, y) => Math.abs(y.weight) - Math.abs(x.weight));
    const missing: string[] = [];
    if (!s.a.hasProfile && !s.b.hasProfile) missing.push('Neither profile has been fetched yet');
    else if (!s.a.hasProfile) missing.push(`${s.a.name}'s profile has not been fetched yet`);
    else if (!s.b.hasProfile) missing.push(`${s.b.name}'s profile has not been fetched yet`);
    if ((s.a.idents.some((i) => i.avatar_url) && !s.a.hashes.length && !s.a.embeds.length) || (s.b.idents.some((i) => i.avatar_url) && !s.b.hashes.length && !s.b.embeds.length)) missing.push('Profile pictures have not been compared yet');
    if (entry.p >= 0.25 && entry.p <= 0.9 && !L.model.has(s.key)) missing.push('Local model (jev) has not judged this pair yet');
    return {
      key: s.key,
      a: sideView(s.a, sharedSet),
      b: sideView(s.b, sharedSet),
      p: Math.round(entry.p * 1000) / 1000,
      evidence,
      base,
      ...(entry.clusterDelta !== undefined ? { clusterDelta: entry.clusterDelta, clusterReason: entry.clusterReason } : {}),
      ...(entry.uncertaintyDelta !== undefined ? { uncertaintyDelta: entry.uncertaintyDelta, uncertaintyReason: entry.uncertaintyReason } : {}),
      ...(sharedPlaces.length ? { sharedPlaces } : {}),
      ...(missing.length ? { missing } : {}),
    };
  };
  const suggestions = shownPairs.map(view);
  const faint = scored.filter((s) => s.p < MATCH_SHOWN).slice(0, limit).map(view);

  // Groups: inferred directly from the MAP partition (3 to 8 sides), keeping only coherent multi-account entities
  // rather than blind connected components that could glue conflicting pairs together.
  const sugByKey = new Map<string, P.MatchSuggestion>(suggestions.map((s) => [s.key, s]));
  const groups: P.MatchGroup[] = [];
  for (const cluster of mapClusters) {
    const inC = new Set(cluster);
    const keys: string[] = [];
    const covered = new Set<string>();
    let minP = 1;
    for (const s of suggestions) {
      if (inC.has(s.a.id) && inC.has(s.b.id) && s.p >= 0.5) {
        keys.push(s.key);
        covered.add(s.a.id);
        covered.add(s.b.id);
        minP = Math.min(minP, s.p);
      }
    }
    const sides = cluster.filter((id) => covered.has(id));
    if (sides.length >= 3 && keys.length >= 2 && keys.every((k) => sugByKey.has(k))) {
      groups.push({ sides, keys, p: minP });
    }
  }
  groups.sort((a, b) => b.p - a.p);

  // jev: pairs in the uncertain middle whose cards it has not read as they are now.
  const ask: MatchRun['ask'] = [];
  for (const entry of scored) {
    if (ask.length >= 40) break;
    if (entry.p < 0.25 || entry.p > 0.9) continue;
    const c = `Account 1 - ${card(entry.s.a)}\nAccount 2 - ${card(entry.s.b)}`;
    const h = hash(c);
    if (L.model.get(entry.s.key)?.card === h) continue;
    ask.push({ key: entry.s.key, card: c, hash: h });
  }

  // Pictures to hash: the sides of pairs first, then people you have direct chats or groups with, then event hosts and
  // guests (docs/events.md), the latest seen first and EVENT_PICTURES at most, so a guest who is someone you know can
  // turn up in Same person? by their picture alone.
  const pictures: MatchRun['pictures'] = [];
  const hashed = new Map<string, string>((db.query('SELECT identity_id, url FROM picture_hash').all() as Row[]).map((r) => [r.identity_id, r.url]));
  const seen = new Set<string>();
  const want = (s: Side) => {
    for (const i of s.idents) {
      if (pictures.length >= 2000 || seen.has(i.id) || !i.avatar_url || hashed.get(i.id) === i.avatar_url) continue;
      seen.add(i.id);
      pictures.push({ identityId: i.id, url: i.avatar_url, via: i.seen_via });
    }
  };
  for (const entry of scored) {
    want(entry.s.a);
    want(entry.s.b);
  }
  for (const s of L.sides.values()) if (s.direct || s.around.size) want(s);
  let guests = 0;
  for (const r of db.query('SELECT identity_id, MAX(seen_at) AS at FROM event_seen GROUP BY identity_id ORDER BY at DESC LIMIT ?').all(EVENT_PICTURES * 2) as Row[]) {
    if (guests >= EVENT_PICTURES) break;
    const s = L.sides.get(L.sideOf.get(r.identity_id) ?? '');
    const i = s?.idents.find((x) => x.id === r.identity_id);
    if (!s || !i || seen.has(i.id) || !i.avatar_url || hashed.get(i.id) === i.avatar_url || pictures.length >= 2000) continue;
    seen.add(i.id);
    pictures.push({ identityId: i.id, url: i.avatar_url, via: i.seen_via });
    guests++;
  }

  // Prioritized avatars for local CLIP embedding: shown/faint pairs first, then borderline candidates (>= 5%),
  // then direct/group contacts. Keeps the active working set tiny (~600-2000 avatars) while covering missed pairs.
  const embedPictures: MatchRun['embedPictures'] = [];
  const embedded = new Map<string, string>();
  try {
    for (const r of db.query('SELECT identity_id, url FROM picture_embed WHERE model = ?').all(VISION_MODEL) as Row[]) {
      embedded.set(r.identity_id, r.url);
    }
  } catch {
    // Older DBs without picture_embed.
  }
  const seenEmb = new Set<string>();
  const wantEmb = (s: Side) => {
    for (const i of s.idents) {
      if (embedPictures.length >= 2000 || seenEmb.has(i.id) || !i.avatar_url || embedded.get(i.id) === i.avatar_url) continue;
      seenEmb.add(i.id);
      embedPictures.push({ identityId: i.id, url: i.avatar_url });
    }
  };
  for (const entry of scored) {
    wantEmb(entry.s.a);
    wantEmb(entry.s.b);
  }
  for (const entry of evaluated.values()) {
    if (entry.p >= 0.05 && entry.p < MATCH_FAINT) {
      wantEmb(entry.s.a);
      wantEmb(entry.s.b);
    }
  }
  for (const s of L.sides.values()) if (s.direct || s.around.size) wantEmb(s);

  let evalScores: MatchEvalData | undefined;
  if (evalOpts?.returnAllScores) {
    const scores = new Map<string, { p: number; rawP: number; kinds: P.MatchEvidenceKind[] }>();
    for (const [k, e] of evaluated) {
      scores.set(k, { p: e.p, rawP: sigmoid(e.z), kinds: [...new Set(e.s.evidence.map((ev) => ev.kind))] });
    }
    for (const e of active) {
      scores.set(e.s.key, { p: e.p, rawP: sigmoid(e.z), kinds: [...new Set(e.s.evidence.map((ev) => ev.kind))] });
    }
    evalScores = {
      sideCount: L.sides.size,
      candidateCount: pairs.size,
      pass1Candidates: pairs,
      pass2Candidates,
      scores,
      timings: {
        load: snap ? snap.loadMs : Math.round(tLoad - t0),
        stats: snap ? snap.statsMs : Math.round(tStats - tLoad),
        candidates: Math.round(tCand - tStats),
        score: Math.round(tScore - tCand),
        cluster: Math.round(tCluster - tScore),
        propagate: Math.round(tProp - tCluster),
      },
    };
  }

  const decided = [...L.decisions.values()];
  return {
    suggestions,
    faint,
    groups,
    learned: { yes: decided.filter((d) => d.decision === 'yes').length + yesBefore.length, no: decided.filter((d) => d.decision === 'no').length, fitted: !!fit },
    ask,
    pictures,
    embedPictures,
    ms: Math.round(performance.now() - t0),
    ...(evalScores ? { evalScores } : {}),
  };
}
