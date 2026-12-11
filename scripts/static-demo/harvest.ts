/**
 * Harvest a running ephemeral `--demo` hub into static JSON + binary media under `<outDir>/demo-data/`
 * so the built web app can run entirely client-side with zero backend (scripts/pr-demo.ts).
 *
 *   bun scripts/static-demo/harvest.ts <hubUrl> <outDir> [--scenario <list>]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DemoManifest, ExtrasBundle, FeedBundle, GraphBundle, MailBundle, ProfilesBundle } from './types.ts';

const DEFAULT_CONCURRENCY = 8;
const MEDIA_PATTERN = /(?:\/media\/[\w-]+\/[\w-]+(?:\?[^\s"'<>)]*)?|\/emoji\/discord\/\d+(?:\.animated)?|\/voice\/sounds\/[a-z0-9_]+\.mp3)/g;

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/jxl': 'jxl',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/zip': 'zip',
};

/** Bounded-concurrency async map. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, worker));
  return out;
}

/** Collect every `/media/...`, `/emoji/...` and `/voice/sounds/...` URL referenced in any string of `value`. */
export function collectMediaUrls(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (value.startsWith('/media/') || value.startsWith('/emoji/') || value.startsWith('/voice/sounds/')) {
      out.add(value);
    } else if (value.includes('/media/') || value.includes('/emoji/') || value.includes('/voice/sounds/')) {
      for (const m of value.matchAll(MEDIA_PATTERN)) out.add(m[0]);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMediaUrls(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectMediaUrls(v, out);
  }
  return out;
}

/** Rewrite every matching media URL string in `value` according to `map`. */
export function rewriteMediaUrls<T>(value: T, map: Record<string, string>): T {
  if (typeof value === 'string') {
    if (map[value]) return map[value] as unknown as T;
    if (value.includes('/media/') || value.includes('/emoji/') || value.includes('/voice/sounds/')) {
      return value.replace(MEDIA_PATTERN, (m) => map[m] ?? m) as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => rewriteMediaUrls(item, map)) as unknown as T;
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) out[k] = rewriteMediaUrls(v, map);
    return out as T;
  }
  return value;
}

/** Safe deterministic filename for a conversation/chat key. */
function safeFileKey(prefix: string, id: string): string {
  if (/^[\w-]+$/.test(id) && id.length <= 80) return `${prefix}${id}.json`;
  const h = createHash('sha256').update(id).digest('hex').slice(0, 16);
  return `${prefix}${h}.json`;
}

/** Pick an extension for downloaded media from its Content-Type or URL path/name parameter. */
export function extForMedia(rawUrl: string, contentType: string | null): string {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (mime && MIME_EXT[mime]) return MIME_EXT[mime];
  try {
    const u = new URL(rawUrl, 'http://demo.local');
    const name = u.searchParams.get('name') ?? u.pathname;
    const m = /\.([a-zA-Z0-9]{1,8})$/.exec(name);
    if (m) return m[1].toLowerCase();
  } catch {}
  return 'bin';
}

interface RawMessagePage {
  messages: { id: string; ts: number }[];
  identities: { id: string }[];
  hasMore: boolean;
  elsewhere?: { messageId: string; ts: number }[];
}

/** Merge an older MessagePage before a newer one, deduplicating messages, identities and elsewhere items. */
export function mergeMessagePages(newer: RawMessagePage, older: RawMessagePage): RawMessagePage {
  const seenMsg = new Set<string>();
  const messages: { id: string; ts: number }[] = [];
  for (const m of [...(older.messages ?? []), ...(newer.messages ?? [])]) {
    if (seenMsg.has(m.id)) continue;
    seenMsg.add(m.id);
    messages.push(m);
  }
  messages.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const idMap = new Map<string, { id: string }>();
  for (const i of [...(older.identities ?? []), ...(newer.identities ?? [])]) idMap.set(i.id, i);

  const merged: RawMessagePage = {
    messages,
    identities: [...idMap.values()],
    hasMore: !!older.hasMore,
  };
  if (older.elsewhere?.length || newer.elsewhere?.length) {
    const ew = new Map<string, { messageId: string; ts: number }>();
    for (const e of [...(older.elsewhere ?? []), ...(newer.elsewhere ?? [])]) ew.set(e.messageId, e);
    merged.elsewhere = [...ew.values()].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
  }
  return merged;
}

async function fetchJson<T = any>(hubUrl: string, path: string): Promise<T | null> {
  try {
    const res = await fetch(`${hubUrl}${path}`);
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('json')) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function waitForHubReady(hubUrl: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const h = await fetchJson<{ ok?: boolean }>(hubUrl, '/api/health');
    if (h?.ok) break;
    await Bun.sleep(150);
  }
  const health = await fetchJson<{ ok?: boolean }>(hubUrl, '/api/health');
  if (!health?.ok) throw new Error(`demo hub at ${hubUrl} did not answer /api/health`);

  // Wait for attention scores to settle if the hub exposes /api/attention/waiting.
  const attnDeadline = Date.now() + 30_000;
  while (Date.now() < attnDeadline) {
    const res = await fetch(`${hubUrl}/api/attention/waiting`).catch(() => null);
    if (!res || res.status === 404) break;
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { waiting?: boolean } | null;
      if (data && data.waiting === false) break;
    }
    await Bun.sleep(150);
  }
}

export interface HarvestOptions {
  scenario?: string | null;
  concurrency?: number;
}

/** Harvest all demo data + media from `hubUrl` into `<outDir>/demo-data/`. */
export async function harvestDemo(hubUrl: string, outDir: string, opts: HarvestOptions = {}): Promise<DemoManifest> {
  const base = hubUrl.replace(/\/+$/, '');
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const dataDir = join(outDir, 'demo-data');
  const convDir = join(dataDir, 'conv');
  const mediaDir = join(dataDir, 'media');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });

  await waitForHubReady(base);

  const bootstrap = (await fetchJson<any>(base, '/api/bootstrap?edges=spaces')) ?? (await fetchJson<any>(base, '/api/bootstrap'));
  if (!bootstrap) throw new Error(`failed to harvest /api/bootstrap from ${base}`);
  const inbox = (await fetchJson<any>(base, '/api/inbox')) ?? { items: [], identities: [] };

  const conversations: any[] = Array.isArray(bootstrap.conversations) ? bootstrap.conversations : [];
  const persons: any[] = Array.isArray(bootstrap.persons) ? bootstrap.persons : [];
  const identities: any[] = Array.isArray(bootstrap.identities) ? bootstrap.identities : [];
  const spaces: any[] = Array.isArray(bootstrap.spaces) ? bootstrap.spaces : [];

  // Identify channels that have threads/streams.
  const parentIds = new Set<string>(conversations.map((c) => c.parentId).filter((x): x is string => typeof x === 'string' && !!x));
  const streamConvIds = conversations
    .filter((c) => c.variant === 'forum' || c.variant === 'threads' || c.network === 'zulip' || parentIds.has(c.id))
    .map((c) => String(c.id));

  // 1. Conversations (first page + older page if hasMore)
  const convPayloads = new Map<string, { rel: string; data: RawMessagePage }>();
  await mapLimit(conversations, concurrency, async (c) => {
    const id = String(c.id);
    let page = await fetchJson<RawMessagePage>(base, `/api/conversations/${encodeURIComponent(id)}/messages?limit=60`);
    if (!page) return;
    if (page.hasMore && page.messages?.length) {
      const oldest = page.messages[0];
      const older = await fetchJson<RawMessagePage>(base, `/api/conversations/${encodeURIComponent(id)}/messages?limit=60&before=${oldest.ts}`);
      if (older) page = mergeMessagePages(page, older);
    }
    convPayloads.set(id, { rel: `conv/${safeFileKey('', id)}`, data: page });
  });

  // 2. Streams
  const streamPayloads = new Map<string, { rel: string; data: RawMessagePage }>();
  await mapLimit(streamConvIds, concurrency, async (id) => {
    let page = await fetchJson<RawMessagePage>(base, `/api/conversations/${encodeURIComponent(id)}/stream?limit=60`);
    if (!page) return;
    if (page.hasMore && page.messages?.length) {
      const oldest = page.messages[0];
      const older = await fetchJson<RawMessagePage>(base, `/api/conversations/${encodeURIComponent(id)}/stream?limit=60&before=${encodeURIComponent(`${oldest.ts}:${oldest.id}`)}`);
      if (older) page = mergeMessagePages(page, older);
    }
    streamPayloads.set(id, { rel: `conv/${safeFileKey('stream-', id)}`, data: page });
  });

  // 3. Person chats
  const personChatPayloads = new Map<string, { rel: string; data: RawMessagePage }>();
  const targetPersons = persons.slice(0, 150);
  await mapLimit(targetPersons, concurrency, async (p) => {
    const id = String(p.id);
    let page = await fetchJson<RawMessagePage>(base, `/api/chats/${encodeURIComponent(`person:${id}`)}/messages?limit=60`);
    if (!page) return;
    if (page.hasMore && page.messages?.length) {
      const oldest = page.messages[0];
      const older = await fetchJson<RawMessagePage>(base, `/api/chats/${encodeURIComponent(`person:${id}`)}/messages?limit=60&before=${encodeURIComponent(`${oldest.ts}:${oldest.id}`)}`);
      if (older) page = mergeMessagePages(page, older);
    }
    personChatPayloads.set(id, { rel: `conv/${safeFileKey('person-', id)}`, data: page });
  });

  // 4. Mail bundle + mail chat timelines
  const mailOverview = await fetchJson<any>(base, '/api/mail');
  const mailTriage = await fetchJson<any>(base, '/api/mail/triage');
  const mailSettings = await fetchJson<any>(base, '/api/mail/settings');
  const mailKeep = await fetchJson<any>(base, '/api/mail/keep');
  const mailOutbox = await fetchJson<any>(base, '/api/mail/outbox');
  const mailDrafts = await fetchJson<any>(base, '/api/mail/drafts');

  const mailAccounts: any[] = Array.isArray(bootstrap.mail?.accounts) ? bootstrap.mail.accounts : [];
  const mailBoxes: any[] = Array.isArray(bootstrap.mail?.mailboxes) ? bootstrap.mail.mailboxes : [];
  const listKeys = new Set<string>(['v:inbox:*', 'v:updates:*', 'v:all:*', 'v:starred:*', 'v:sent:*', 'v:trash:*', 'v:junk:*', 'v:archive:*']);
  for (const a of mailAccounts) {
    listKeys.add(`v:inbox:${a.id}`);
    listKeys.add(`v:updates:${a.id}`);
    listKeys.add(`v:all:${a.id}`);
    listKeys.add(`v:starred:${a.id}`);
    listKeys.add(`v:sent:${a.id}`);
  }
  for (const mb of mailBoxes) listKeys.add(`m:${mb.id}`);

  const mailLists: Record<string, unknown> = {};
  const threadIds = new Set<string>((Array.isArray(bootstrap.mail?.threads) ? bootstrap.mail.threads : []).map((t: any) => String(t.id)));
  if (mailOverview) {
    await mapLimit([...listKeys], concurrency, async (key) => {
      const page = await fetchJson<any>(base, `/api/mail/threads?list=${encodeURIComponent(key)}&limit=50`);
      if (!page) return;
      mailLists[key] = page;
      if (Array.isArray(page.threads)) {
        for (const t of page.threads) if (t?.id) threadIds.add(String(t.id));
      }
    });
  }

  const mailThreads: Record<string, unknown> = {};
  const mailMessageIds = new Set<string>();
  await mapLimit([...threadIds], concurrency, async (tid) => {
    const detail = await fetchJson<any>(base, `/api/mail/threads/${encodeURIComponent(tid)}?quiet=1`);
    if (!detail) return;
    mailThreads[tid] = detail;
    if (Array.isArray(detail.messages)) {
      for (const m of detail.messages) if (m?.id) mailMessageIds.add(String(m.id));
    }
  });

  const mailBodies: Record<string, unknown> = {};
  await mapLimit([...mailMessageIds], concurrency, async (mid) => {
    const body = await fetchJson<any>(base, `/api/mail/messages/${encodeURIComponent(mid)}/body`);
    if (body) mailBodies[mid] = body;
  });

  const mailChatIds = new Set<string>();
  for (const ch of Array.isArray(bootstrap.mail?.chats) ? bootstrap.mail.chats : []) if (ch?.id) mailChatIds.add(String(ch.id));
  for (const tid of threadIds) mailChatIds.add(tid);

  const mailChatPayloads = new Map<string, { rel: string; data: RawMessagePage }>();
  await mapLimit([...mailChatIds], concurrency, async (id) => {
    const page = await fetchJson<RawMessagePage>(base, `/api/mail/chats/${encodeURIComponent(id)}/messages?limit=60`);
    if (page) mailChatPayloads.set(id, { rel: `conv/${safeFileKey('mail-', id)}`, data: page });
  });

  const mailBundle: MailBundle = {
    overview: mailOverview,
    triage: mailTriage,
    lists: mailLists,
    threads: mailThreads,
    bodies: mailBodies,
    settings: mailSettings,
    keep: mailKeep,
    outbox: mailOutbox,
    drafts: mailDrafts,
  };

  // 5. Feed bundle
  const feedSources = await fetchJson<any>(base, '/api/feed/sources');
  const feedDrafts = await fetchJson<any>(base, '/api/feed/drafts');
  const feedEntries: Record<string, unknown> = {};
  const sourceKeys = new Set<string>(['home', 'mine']);
  if (Array.isArray(feedSources?.mixes)) {
    for (const mix of feedSources.mixes) {
      if (mix?.id) sourceKeys.add(String(mix.id));
    }
  }
  if (Array.isArray(feedSources?.accounts)) {
    for (const acc of feedSources.accounts) {
      if (acc?.accountId) {
        sourceKeys.add(`${acc.accountId}:following`);
        sourceKeys.add(`${acc.accountId}:foryou`);
        sourceKeys.add(`${acc.accountId}:mine`);
      }
    }
  }
  if (Array.isArray(feedSources?.sources)) {
    for (const s of feedSources.sources) {
      if (s?.key) sourceKeys.add(String(s.key));
      else if (s?.id) sourceKeys.add(String(s.id));
    }
  }
  // Prime the demo hub's feed timelines via POST /api/feed/read (which returns FeedEntriesView), falling back to GET.
  await mapLimit([...sourceKeys], concurrency, async (src) => {
    let page: any = null;
    try {
      const res = await fetch(`${base}/api/feed/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: src }),
      });
      if (res.ok && (res.headers.get('content-type') ?? '').includes('json')) {
        page = await res.json();
      }
    } catch {}
    page ??= await fetchJson<any>(base, `/api/feed/entries?source=${encodeURIComponent(src)}`);
    if (page) feedEntries[src] = page;
  });
  const feedBundle: FeedBundle = { sources: feedSources, entries: feedEntries, drafts: feedDrafts };

  // 6. Graph bundle
  const [graph, graphActivity, graphTime, graphTuning] = await Promise.all([
    fetchJson<any>(base, '/api/graph'),
    fetchJson<any>(base, '/api/graph/activity'),
    fetchJson<any>(base, '/api/graph/time'),
    fetchJson<any>(base, '/api/graph/tuning'),
  ]);
  const graphBundle: GraphBundle = { graph, activity: graphActivity, time: graphTime, tuning: graphTuning };

  // 7. Profiles bundle
  const profiles: ProfilesBundle = {
    persons: {},
    identities: {},
    abouts: {},
    activity: {},
    activityChart: {},
    voice: {},
    close: {},
    day: {},
    answer: {},
    clocks: {},
    chats: {},
    convAbouts: {},
    spaceAbouts: {},
  };

  await mapLimit(targetPersons, concurrency, async (p) => {
    const id = String(p.id);
    const [prof, act, chart, voice, close, day, answer, chat] = await Promise.all([
      fetchJson<any>(base, `/api/persons/${encodeURIComponent(id)}/profile`),
      fetchJson<any>(base, `/api/persons/${encodeURIComponent(id)}/activity`),
      fetchJson<any>(base, `/api/people/${encodeURIComponent(id)}/activity?tz=UTC&days=30`),
      fetchJson<any>(base, `/api/persons/${encodeURIComponent(id)}/voice`),
      fetchJson<any>(base, `/api/persons/${encodeURIComponent(id)}/close`),
      fetchJson<any>(base, `/api/people/${encodeURIComponent(id)}/day?tz=UTC`),
      fetchJson<any>(base, `/api/people/${encodeURIComponent(id)}/answer`),
      fetchJson<any>(base, `/api/chats/${encodeURIComponent(`person:${id}`)}`),
    ]);
    if (prof) profiles.persons[id] = prof;
    if (act) profiles.activity[id] = act;
    if (chart) profiles.activityChart[id] = chart;
    if (voice) profiles.voice[id] = voice;
    if (close) profiles.close[id] = close;
    if (day) profiles.day[id] = day;
    if (answer) profiles.answer[id] = answer;
    if (chat) profiles.chats[`person:${id}`] = chat;
  });

  const targetIdentities = identities.slice(0, 200);
  await mapLimit(targetIdentities, concurrency, async (ident) => {
    const id = String(ident.id);
    const about = await fetchJson<any>(base, `/api/identities/${encodeURIComponent(id)}/about`);
    if (about) profiles.abouts[id] = about;
    if (!ident.personId) {
      const [prof, act, day, answer] = await Promise.all([
        fetchJson<any>(base, `/api/identities/${encodeURIComponent(id)}/profile`),
        fetchJson<any>(base, `/api/identities/${encodeURIComponent(id)}/activity`),
        fetchJson<any>(base, `/api/people/${encodeURIComponent(id)}/day?tz=UTC`),
        fetchJson<any>(base, `/api/people/${encodeURIComponent(id)}/answer`),
      ]);
      if (prof) profiles.identities[id] = prof;
      if (act) profiles.activity[id] = act;
      if (day) profiles.day[id] = day;
      if (answer) profiles.answer[id] = answer;
    }
  });

  // Clocks in chunks of 100
  const clockIds = [...new Set([...targetPersons.map((p) => String(p.id)), ...targetIdentities.map((i) => String(i.id))])];
  for (let i = 0; i < clockIds.length; i += 100) {
    const chunk = clockIds.slice(i, i + 100);
    const res = await fetchJson<Record<string, unknown>>(base, `/api/people/clocks?tz=UTC&ids=${encodeURIComponent(chunk.join(','))}`);
    if (res && typeof res === 'object') {
      const entries = (res as { clocks?: Record<string, unknown> }).clocks ?? res;
      if (entries && typeof entries === 'object') Object.assign(profiles.clocks, entries);
    }
  }

  // Kept conversation & space abouts
  await mapLimit(conversations.slice(0, 120), concurrency, async (c) => {
    const id = String(c.id);
    const ab = await fetchJson<any>(base, `/api/conversations/${encodeURIComponent(id)}/about?kept=1`);
    if (ab) profiles.convAbouts[id] = ab;
  });
  await mapLimit(spaces.slice(0, 60), concurrency, async (sp) => {
    const id = String(sp.id);
    const ab = await fetchJson<any>(base, `/api/spaces/${encodeURIComponent(id)}/about?kept=1`);
    if (ab) profiles.spaceAbouts[id] = ab;
  });

  // 8. Extras bundle
  const [
    attention,
    attentionModel,
    attentionReport,
    attentionNeedsReply,
    foryou,
    foryouFresh,
    foryouStats,
    notices,
    matches,
    matchesPictures,
    calls,
    callsRinging,
    voice,
    surfaces,
    retention,
    retentionLog,
    retentionKept,
    activity,
    voiceSounds,
    requests,
    translateSettings,
    privacy,
    sendSettings,
    sendingCut,
    triagePolicy,
    modelScores,
    loudnessState,
    loudnessFeed,
    loudnessFeedCount,
    directoryStats,
    usage,
    usageClicks,
    jobs,
    catchUp,
    imports,
    uploadsTools,
    accountsKinds,
    push,
    readAll,
    scheduled,
    saved,
  ] = await Promise.all([
    fetchJson<any>(base, '/api/attention'),
    fetchJson<any>(base, '/api/attention/model'),
    fetchJson<any>(base, '/api/attention/report'),
    fetchJson<any>(base, '/api/attention/needs-reply'),
    fetchJson<any>(base, '/api/foryou'),
    fetchJson<any>(base, '/api/foryou/fresh'),
    fetchJson<any>(base, '/api/foryou/stats'),
    fetchJson<any>(base, '/api/notices'),
    fetchJson<any>(base, '/api/matches'),
    fetchJson<any>(base, '/api/matches/pictures'),
    fetchJson<any>(base, '/api/calls'),
    fetchJson<any>(base, '/api/calls/ringing'),
    fetchJson<any>(base, '/api/voice'),
    fetchJson<any>(base, '/api/surfaces'),
    fetchJson<any>(base, '/api/retention'),
    fetchJson<any>(base, '/api/retention/log'),
    fetchJson<any>(base, '/api/retention/kept'),
    fetchJson<any>(base, '/api/activity'),
    fetchJson<any>(base, '/api/voice/sounds'),
    fetchJson<any>(base, '/api/requests'),
    fetchJson<any>(base, '/api/translate/settings'),
    fetchJson<any>(base, '/api/privacy'),
    fetchJson<any>(base, '/api/send-settings'),
    fetchJson<any>(base, '/api/sending/cut'),
    fetchJson<any>(base, '/api/triage/policy'),
    fetchJson<any>(base, '/api/model/scores'),
    fetchJson<any>(base, '/api/loudness/state'),
    fetchJson<any>(base, '/api/loudness/feed'),
    fetchJson<any>(base, '/api/loudness/feed/count'),
    fetchJson<any>(base, '/api/directory/stats'),
    fetchJson<any>(base, '/api/arrange').then((r) => r ?? fetchJson<any>(base, '/api/usage')),
    fetchJson<any>(base, '/api/usage/clicks?days=7&by=device&limit=500'),
    fetchJson<any>(base, '/api/jobs'),
    fetchJson<any>(base, '/api/catch-up'),
    fetchJson<any>(base, '/api/imports'),
    fetchJson<any>(base, '/api/uploads/tools'),
    fetchJson<any>(base, '/api/accounts/kinds'),
    fetchJson<any>(base, '/api/push'),
    fetchJson<any>(base, '/api/read-all'),
    fetchJson<any>(base, '/api/scheduled?network=1'),
    fetchJson<any>(base, '/api/saved'),
  ]);

  const attentionExplain: Record<string, unknown> = {};
  const topAttentionIds: string[] = (Array.isArray(attention?.items) ? attention.items : [])
    .slice(0, 25)
    .map((x: any) => String(x?.conversationId ?? x?.id ?? ''))
    .filter(Boolean);
  await mapLimit(topAttentionIds, concurrency, async (cid) => {
    const exp = await fetchJson<any>(base, `/api/attention/${encodeURIComponent(cid)}`);
    if (exp) attentionExplain[cid] = exp;
  });

  const extrasBundle: ExtrasBundle = {
    attention,
    attentionModel,
    attentionReport,
    attentionNeedsReply,
    attentionExplain,
    foryou,
    foryouFresh,
    foryouStats,
    notices,
    matches,
    matchesPictures,
    calls,
    callsRinging,
    voice,
    surfaces,
    retention,
    retentionLog,
    retentionKept,
    activity,
    voiceSounds,
    requests,
    translateSettings,
    privacy,
    sendSettings,
    sendingCut,
    triagePolicy,
    modelScores,
    loudnessState,
    loudnessFeed,
    loudnessFeedCount,
    directoryStats,
    usage,
    usageClicks,
    jobs,
    catchUp,
    imports,
    uploadsTools,
    accountsKinds,
    push,
    readAll,
    scheduled,
    saved,
  };

  // 9. Collect all media URLs across all harvested JSON payloads
  const mediaUrls = new Set<string>();
  collectMediaUrls(bootstrap, mediaUrls);
  collectMediaUrls(inbox, mediaUrls);
  for (const { data } of convPayloads.values()) collectMediaUrls(data, mediaUrls);
  for (const { data } of streamPayloads.values()) collectMediaUrls(data, mediaUrls);
  for (const { data } of personChatPayloads.values()) collectMediaUrls(data, mediaUrls);
  for (const { data } of mailChatPayloads.values()) collectMediaUrls(data, mediaUrls);
  collectMediaUrls(mailBundle, mediaUrls);
  collectMediaUrls(feedBundle, mediaUrls);
  collectMediaUrls(graphBundle, mediaUrls);
  collectMediaUrls(profiles, mediaUrls);
  collectMediaUrls(extrasBundle, mediaUrls);
  if (Array.isArray(voiceSounds?.sounds)) {
    for (const name of voiceSounds.sounds) {
      if (typeof name === 'string' && /^[a-z0-9_]+$/.test(name)) mediaUrls.add(`/voice/sounds/${name}.mp3`);
    }
  }

  // Fetch binaries + `?as=info` metadata and deduplicate by content hash
  const mediaMap: Record<string, string> = {};
  const mediaInfo: Record<string, unknown> = {};
  const writtenFiles = new Set<string>();

  await mapLimit([...mediaUrls], concurrency, async (rawUrl) => {
    try {
      const res = await fetch(`${base}${rawUrl}`);
      if (!res.ok) return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const ext = extForMedia(rawUrl, res.headers.get('content-type'));
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      const fileName = `${hash}.${ext}`;
      const rewritten = `./demo-data/media/${fileName}`;
      if (!writtenFiles.has(fileName)) {
        writtenFiles.add(fileName);
        writeFileSync(join(mediaDir, fileName), bytes);
      }
      mediaMap[rawUrl] = rewritten;
      // Also map bare pathname if not yet mapped so dynamic requests without query params resolve too.
      const qIdx = rawUrl.indexOf('?');
      if (qIdx > 0) {
        const bare = rawUrl.slice(0, qIdx);
        mediaMap[bare] ??= rewritten;
      }
      if (rawUrl.startsWith('/media/') && !mediaInfo[rewritten]) {
        const infoUrl = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}as=info`;
        const info = await fetchJson<any>(base, infoUrl);
        if (info) mediaInfo[rewritten] = info;
      }
    } catch {
      // Ignore unreachable external emoji/media on offline environments.
    }
  });

  // 10. Rewrite media URLs and write all JSON files
  const writeJson = (relPath: string, data: unknown) => {
    writeFileSync(join(dataDir, relPath), JSON.stringify(rewriteMediaUrls(data, mediaMap)));
  };

  writeJson('bootstrap.json', bootstrap);
  writeJson('inbox.json', inbox);
  writeJson('mail.json', mailBundle);
  writeJson('feed.json', feedBundle);
  writeJson('graph.json', graphBundle);
  writeJson('profiles.json', profiles);
  writeJson('extras.json', extrasBundle);

  const convIndex: Record<string, string> = {};
  for (const [id, { rel, data }] of convPayloads) {
    writeJson(rel, data);
    convIndex[id] = rel;
  }
  const streamIndex: Record<string, string> = {};
  for (const [id, { rel, data }] of streamPayloads) {
    writeJson(rel, data);
    streamIndex[id] = rel;
  }
  const personChatIndex: Record<string, string> = {};
  for (const [id, { rel, data }] of personChatPayloads) {
    writeJson(rel, data);
    personChatIndex[id] = rel;
  }
  const mailChatIndex: Record<string, string> = {};
  for (const [id, { rel, data }] of mailChatPayloads) {
    writeJson(rel, data);
    mailChatIndex[id] = rel;
  }

  const routes = ['#/inbox', '#/people/graph', '#/settings'];
  if (mailOverview) routes.splice(1, 0, '#/inbox?mail=v:all:*');
  if (feedSources) routes.splice(mailOverview ? 2 : 1, 0, '#/feed');

  const manifest: DemoManifest = {
    version: 1,
    harvestedAt: Date.now(),
    scenario: opts.scenario ?? null,
    routes,
    conversations: convIndex,
    streams: streamIndex,
    personChats: personChatIndex,
    mailChats: mailChatIndex,
    mediaMap,
    mediaInfo,
    files: {
      bootstrap: 'bootstrap.json',
      inbox: 'inbox.json',
      mail: 'mail.json',
      feed: 'feed.json',
      graph: 'graph.json',
      profiles: 'profiles.json',
      extras: 'extras.json',
    },
  };
  writeFileSync(join(dataDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let scenario: string | null = null;
  const sIdx = args.indexOf('--scenario');
  if (sIdx >= 0) scenario = args.splice(sIdx, 2)[1] ?? null;
  const [hubUrl, outDir] = args;
  if (!hubUrl || !outDir) {
    console.error('usage: bun scripts/static-demo/harvest.ts <hubUrl> <outDir> [--scenario <list>]');
    process.exit(2);
  }
  const manifest = await harvestDemo(hubUrl, resolve(outDir), { scenario });
  console.log(
    `harvested ${Object.keys(manifest.conversations).length} conversations, ${Object.keys(manifest.personChats).length} person chats, ${Object.keys(manifest.mediaMap).length} media links`,
  );
}
