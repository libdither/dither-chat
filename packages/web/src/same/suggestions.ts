/**
 * Merge suggestions for a person's Accounts card (docs/profile.md, docs/same-person.md): combines the hub's
 * Same person? suggestions (including faint 15–35% leads) with local exact and close name/handle fallbacks.
 */
import type * as P from '@dither-chat/protocol';

interface LocalMergePerson {
  id: string;
  name: string;
  avatar?: string | null;
  identities: { id: string; network: P.Network; displayName?: string | null; handle?: string | null; nativeId: string }[];
}

interface MergeSuggestionItem {
  key: string;
  targetId: string;
  name: string;
  /** Optional email address or handle shown alongside the name. */
  sub?: string;
  avatar?: string | null;
  networks: P.Network[];
  /** 0..1 when from the hub's match engine. */
  p?: number;
  /** Short reason: top evidence text from the hub, or "Same name" / "Similar name". */
  reason: string;
  /** Present for hub suggestions (so Merge uses /api/matches/merge and dismiss calls /api/matches/decide). */
  match?: P.MatchSuggestion;
}

const fold = (s: string | null | undefined) =>
  (s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

const compact = (s: string | null | undefined) => fold(s).replace(/[^\p{L}\p{N}]+/gu, '');

const wordsOf = (s: string | null | undefined) =>
  fold(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4 && !/^\d+$/.test(w));

/** Strip server/domain parts and phone numbers from a handle so shared servers (matrix.org, mastodon.example) never match as name words. */
function cleanHandle(network: P.Network, handle: string | null | undefined): string | null {
  if (!handle || network === 'email') return null;
  const h = handle.trim();
  if (!h || /^\+?[\d\s().-]{7,}$/.test(h)) return null;
  if (network === 'matrix') {
    const m = /^@([^:]+):/.exec(h);
    return m ? m[1] : null;
  }
  if (h.includes('@')) return h.replace(/^@/, '').split('@')[0] || null;
  return h;
}

function signalsOf(values: (string | null | undefined)[]) {
  const exact = new Set<string>();
  const words = new Set<string>();
  const prefixes = new Set<string>();
  for (const raw of values) {
    if (!raw || /^\+?[\d\s().-]{7,}$/.test(raw.trim())) continue;
    const c = compact(raw);
    if (c.length >= 3 && !/^\d+$/.test(c)) exact.add(c);
    if (c.length >= 6 && !/^\d+$/.test(c)) prefixes.add(c.slice(0, 5));
    const bare = c.replace(/\d+$/, '');
    if (bare.length >= 4 && !/^\d+$/.test(bare)) {
      exact.add(bare);
      words.add(bare);
    }
    for (const w of wordsOf(raw)) words.add(w);
  }
  return { exact, words, prefixes };
}

export function rankMergeSuggestions(opts: {
  side: string | null;
  myNames: (string | null | undefined)[];
  myIdentities?: { id: string; network: P.Network; displayName?: string | null; nickname?: string | null; handle?: string | null }[];
  myIdentityIds: Set<string>;
  hub: P.MatchSuggestion[];
  local: LocalMergePerson[];
  emailOf?: (identityId: string) => string | undefined;
}): MergeSuggestionItem[] {
  const out: MergeSuggestionItem[] = [];
  const seenTargets = new Set<string>();
  const seenIdents = new Set<string>(opts.myIdentityIds);

  // 1. Hub suggestions first (strong + faint, already sorted by p descending).
  for (const s of opts.hub) {
    const other = opts.side && s.a.id === opts.side ? s.b : s.a;
    if (seenTargets.has(other.id)) continue;
    if (other.identities.some((i) => seenIdents.has(i.id))) continue;
    seenTargets.add(other.id);
    for (const i of other.identities) seenIdents.add(i.id);
    const mailId = other.identities.find((i) => i.network === 'email');
    const mailAddr = mailId ? (opts.emailOf?.(mailId.id) ?? mailId.handle ?? undefined) : undefined;
    const handle = !mailAddr ? other.identities.find((i) => i.handle && compact(i.handle) !== compact(other.name))?.handle ?? undefined : undefined;
    out.push({
      key: s.key,
      targetId: other.id,
      name: other.name,
      sub: mailAddr ? `<${mailAddr}>` : handle,
      avatar: other.avatar,
      networks: [...new Set(other.identities.map((i) => i.network))],
      p: s.p,
      reason: s.evidence[0]?.text ?? 'Possible match',
      match: s,
    });
  }

  // 2. Local name/handle fallbacks not already covered by the hub's match list.
  const myValues = [...opts.myNames, ...(opts.myIdentities ?? []).flatMap((i) => [i.displayName, i.nickname, cleanHandle(i.network, i.handle)])];
  const mine = signalsOf(myValues);
  const fallbacks: { rank: number; item: MergeSuggestionItem }[] = [];
  for (const p of opts.local) {
    if (seenTargets.has(p.id) || p.identities.some((i) => seenIdents.has(i.id))) continue;
    const theirs = signalsOf([p.name, ...p.identities.flatMap((i) => [i.displayName, cleanHandle(i.network, i.handle)])]);
    const isExact = [...theirs.exact].some((x) => mine.exact.has(x));
    const isClose = !isExact && ([...theirs.words].some((w) => mine.words.has(w)) || [...theirs.prefixes].some((q) => mine.prefixes.has(q)));
    if (!isExact && !isClose) continue;
    const mail = p.identities.find((i) => i.network === 'email');
    const handle = !mail ? p.identities.find((i) => i.handle && compact(i.handle) !== compact(p.name))?.handle ?? undefined : undefined;
    fallbacks.push({
      rank: isExact ? 2 : 1,
      item: {
        key: `local:${p.id}`,
        targetId: p.id,
        name: p.name,
        sub: mail ? `<${mail.nativeId}>` : handle,
        avatar: p.avatar,
        networks: [...new Set(p.identities.map((i) => i.network))],
        reason: isExact ? 'Same name' : 'Similar name',
      },
    });
  }
  fallbacks.sort((a, b) => b.rank - a.rank || a.item.name.localeCompare(b.item.name));
  for (const f of fallbacks.slice(0, 6)) out.push(f.item);
  return out;
}
