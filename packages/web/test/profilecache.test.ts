/**
 * Local profile cache index, tiered eviction, unified storage budget, prefetch priority planner,
 * and service worker dynamic media budget messages.
 */
import { describe, expect, test } from 'bun:test';
import type { FromWorker, ToWorker } from '../src/worker/messages.ts';
import { compileWorker } from '../build/worker.ts';
import type * as P from '@dither-chat/protocol';
import { clearProfileCache, getProfileMeta, putProfileCached, ProfileIndex, sanitizeBundle, stripProfileBundleToCore, type ProfileMeta } from '../src/profilecache.ts';
import { profileCacheKey } from '../src/profileloader.ts';
import { planProfilePrefetch } from '../src/profileprefetch.ts';
import { effectiveCacheBudget, formatBytes, poolBudgets } from '../src/storage.ts';
import { eventHooks, retention } from '../src/store.ts';

const MB = 1024 * 1024;

function meta(overrides: Partial<ProfileMeta> = {}): ProfileMeta {
  return {
    at: 1_000_000,
    bytes: 10_000,
    etag: 'W/"pb1-a"',
    fetchedAt: 1_000_000,
    checkedAt: 1_000_000,
    hits: 1,
    ...overrides,
  };
}

for (const targetKind of ['conversation', 'space'] as const) test('a fresh ' + targetKind + ' profile cannot hide changes to a scoped notice link', async () => {
  const key = targetKind === 'space' ? 's:club' : 'c:club';
  const save = (accountId: string, fetchedAt: number, scoped = true) => putProfileCached({
    kind: 'place', key, accountId, etag: accountId, fetchedAt,
    about: { target: { kind: targetKind, id: 'club' }, network: 'telegram', accountId, fields: {}, identities: [], fetchedAt, canConfigure: false },
  }, { cacheKey: scoped ? profileCacheKey(key, accountId) : key });
  try {
    await save('one', 100);
    await save('two', 200);
    await save('two', 200, false);
    for (const hook of eventHooks) hook({ t: 'about', targetKind, targetId: 'club', at: 200 });
    expect(getProfileMeta(key)?.dirty).toBeFalsy();
    expect(getProfileMeta(key + '@two')?.dirty).toBeFalsy();
    expect(getProfileMeta(key + '@one')?.dirty).toBe(true);
    await save('one', 300);
    for (const hook of eventHooks) hook({ t: 'about', targetKind, targetId: 'club', at: 300 });
    expect(getProfileMeta(key)?.dirty).toBe(true);
    expect(getProfileMeta(key + '@two')?.dirty).toBe(true);
    expect(getProfileMeta(key + '@one')?.dirty).toBeFalsy();
  } finally {
    await clearProfileCache();
  }
});

describe('ProfileIndex tiered eviction', () => {
  test('Pass 1 strips oldest full bundles to coreOnly before deleting any records', () => {
    const idx = new ProfileIndex();
    idx.set('p:self', meta({ at: 100, bytes: 10_000, pinned: true }));
    idx.set('p:old1', meta({ at: 200, bytes: 10_000 }));
    idx.set('p:old2', meta({ at: 300, bytes: 10_000 }));
    idx.set('p:new1', meta({ at: 900, bytes: 10_000 }));

    // Total 40_000 > 30_000; target is 25_500. Stripping old1 + old2 frees ~14_000 -> ~26_000, + new1 -> ~19_000.
    // Self is pinned and never stripped or deleted.
    const plan = idx.planTrim(30_000);
    expect(plan.strip).toEqual(['p:old1', 'p:old2', 'p:new1']);
    expect(plan.del).toEqual([]);
    expect(plan.strip).not.toContain('p:self');
  });

  test('Pass 2 deletes oldest entries when stripping alone is not enough, skipping pinned and boosting frequent hits', () => {
    const idx = new ProfileIndex();
    idx.set('p:self', meta({ at: 100, bytes: 5_000, pinned: true }));
    // Frequent profile accessed slightly earlier stays over a 1-hit profile accessed 1 hour later.
    idx.set('p:frequent', meta({ at: 1_000_000, bytes: 10_000, coreOnly: true, hits: 16 }));
    idx.set('p:rare', meta({ at: 1_000_000 + 3_600_000, bytes: 10_000, coreOnly: true, hits: 1 }));
    idx.set('p:newest', meta({ at: 1_000_000 + 100 * 3_600_000, bytes: 10_000, coreOnly: true, hits: 1 }));

    const plan = idx.planTrim(20_000);
    expect(plan.strip).toEqual([]);
    expect(plan.del[0]).toBe('p:rare');
    expect(plan.del).not.toContain('p:self');
  });

  test('markDirty, markClean, touch, stats, and serialize round-trip cleanly', () => {
    const idx = new ProfileIndex();
    idx.set('p:a', meta({ at: 100, bytes: 4000 }));
    idx.set('c:b', meta({ at: 200, bytes: 2000, coreOnly: true }));
    expect(idx.stats()).toEqual({ count: 2, fullCount: 1, coreCount: 1, personCount: 1, placeCount: 1, bytes: 6000 });

    expect(idx.markDirty('p:a')).toBe(true);
    expect(idx.markDirty('p:a')).toBe(false);
    expect(idx.get('p:a')?.dirty).toBe(true);

    expect(idx.markClean('p:a', 500, 'W/"pb1-b"')).toBe(true);
    expect(idx.get('p:a')?.dirty).toBeUndefined();
    expect(idx.get('p:a')?.etag).toBe('W/"pb1-b"');

    const copy = new ProfileIndex();
    copy.adopt(idx.serialize('pb1'), 'pb1');
    expect(copy.bytes).toBe(6000);
    expect(copy.size).toBe(2);
  });
});

describe('stripProfileBundleToCore', () => {
  test('strips heavy cards from a person bundle while preserving core profile and counts', () => {
    const full: P.PersonProfileBundle = {
      kind: 'person',
      key: 'p:per_1',
      etag: 'W/"pb1-x"',
      fetchedAt: 1000,
      profile: {
        personId: 'per_1' as P.HubId,
        note: 'friend',
        identityIds: ['idn_1' as P.HubId],
        identities: [],
        conversations: [],
        recent: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}` }) as unknown as P.MessageView),
        mentioned: [],
        totalMessages: 12,
        firstSeenTs: 100,
        abouts: [],
      },
      counts: { spc_1: { spaceId: 'spc_1' as P.HubId, observed: 5, captured: 10, shareLow: 0.2, shareHigh: 0.8, method: 'share', asOf: 100, networks: ['discord'] } },
      chart: { days: 30 } as P.ActivityChartView,
      chartKey: '30:UTC',
      close: { close: [], identities: [] },
      voice: { voice: null, identities: [] },
      changes: { changes: [], identities: [] },
      statusChanges: { changes: [], identities: [] },
      presenceChanges: { changes: [], identities: [] },
      matches: { suggestions: [], at: 100, running: false } as unknown as P.MatchesView,
      stories: { idn_1: [] },
    };

    const core = stripProfileBundleToCore(full) as P.PersonProfileBundle;
    expect(core.coreOnly).toBe(true);
    expect(core.profile.note).toBe('friend');
    expect(core.profile.recent).toHaveLength(6);
    expect(core.counts).toEqual(full.counts);
    expect(core.chart).toBeUndefined();
    expect(core.close).toBeUndefined();
    expect(core.voice).toBeUndefined();
    expect(core.changes).toBeUndefined();
    expect(core.matches).toBeUndefined();
    expect(core.stories).toBeUndefined();
  });

  test('strips changes and stories from a place bundle while preserving about', () => {
    const full: P.PlaceProfileBundle = {
      kind: 'place',
      key: 'c:cnv_1',
      etag: 'W/"pb1-c"',
      fetchedAt: 1000,
      about: { kind: 'conversation', id: 'cnv_1' } as unknown as P.AboutView,
      changes: { changes: [], identities: [] },
      stories: [],
    };
    const core = stripProfileBundleToCore(full) as P.PlaceProfileBundle;
    expect(core.coreOnly).toBe(true);
    expect(core.about).toBe(full.about);
    expect(core.changes).toBeUndefined();
    expect(core.stories).toBeUndefined();
  });
});

describe('unified storage budget', () => {
  test('clamps user cap against 25% of available browser quota and handles Auto (0)', () => {
    expect(effectiveCacheBudget(100, { quota: 2000 * MB })).toBe(100 * MB);
    // Small phone quota of 200 MB -> 25% is 50 MB, clamping a 100 MB user cap safely.
    expect(effectiveCacheBudget(100, { quota: 200 * MB })).toBe(50 * MB);
    // Auto (0) picks 25% of quota.
    expect(effectiveCacheBudget(0, { quota: 1200 * MB })).toBe(300 * MB);
  });

  test('splits total budget proportionally across pages, profiles, and media', () => {
    const b = poolBudgets(100 * MB);
    expect(b.totalBytes).toBe(100 * MB);
    expect(b.pagesBytes).toBe(15 * MB);
    expect(b.profilesBytes).toBe(35 * MB);
    expect(b.mediaBytes).toBe(50 * MB);
    expect(b.pagesBytes + b.profilesBytes + b.mediaBytes).toBe(b.totalBytes);
  });

  test('formats byte counts cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(15 * MB)).toBe('15 MB');
  });
});

describe('planProfilePrefetch', () => {
  test('prioritizes self, then inbox, then remaining people into full tier and spaces/long-tail into core tier', () => {
    const plan = planProfilePrefetch({
      selfPersonId: 'per_me',
      inbox: ['p:per_1', 'c:cnv_1', 'p:per_2'],
      all: ['p:per_2', 'p:per_3', 'p:per_4', 's:spc_1'],
      maxFull: 4,
    });
    expect(plan.full).toEqual(['p:per_me', 'p:per_1', 'c:cnv_1', 'p:per_2']);
    expect(plan.core).toEqual(['p:per_3', 'p:per_4', 's:spc_1']);
  });
});

describe('sw.js dynamic media budget messages', () => {
  test('setMediaBudget trims cached media immediately, mediaStats reports counts, and clearMedia wipes cache', async () => {
    const src = await compileWorker();
    const store = new Map<string, Map<string, Response>>();
    const makeCache = (name: string) => {
      let m = store.get(name);
      if (!m) store.set(name, (m = new Map()));
      const key = (r: Request | string) => (typeof r === 'string' ? r : r.url);
      return {
        match: async (r: Request | string) => m!.get(key(r))?.clone(),
        put: async (r: Request | string, v: Response) => void m!.set(key(r), v.clone()),
        delete: async (r: Request | string) => m!.delete(key(r)),
        keys: async () => [...m!.keys()].map((url) => ({ url })),
      };
    };
    const caches = {
      open: async (name: string) => makeCache(name),
      has: async (name: string) => store.has(name),
      delete: async (name: string) => store.delete(name),
      keys: async () => [...store.keys()],
    };

    const listeners: Record<string, (e: any) => void> = {};
    const self: any = {
      location: { origin: 'https://hub.example' },
      addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] = fn),
      clients: { matchAll: async () => [], claim: async () => {} },
    };
    new Function('self', 'location', 'fetch', 'caches', 'setTimeout', 'clearTimeout', src)(
      self,
      self.location,
      async () => new Response(new Uint8Array(500 * 1024), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(500 * 1024) } }),
      caches,
      () => 1,
      () => {},
    );

    // Seed 12 images × 500 KB = 6 MB into dither-media-v1.
    const mediaMap = new Map<string, Response>();
    for (let i = 0; i < 12; i++) {
      mediaMap.set(
        `https://hub.example/media/s/img${i}`,
        new Response('x', { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(500 * 1024) } }),
      );
    }
    store.set('dither-media-v1', mediaMap);

    const sendMsg = async (data: ToWorker) => {
      let done: Promise<unknown> = Promise.resolve();
      let reply: any = null;
      const port = { postMessage: (d: FromWorker) => (reply = d) };
      listeners.message({ data, ports: [port], waitUntil: (p: Promise<unknown>) => (done = p) });
      await done;
      return reply;
    };

    const statsBefore = await sendMsg({ t: 'mediaStats' });
    expect(statsBefore.count).toBe(12);
    expect(statsBefore.bytes).toBe(12 * 500 * 1024);

    // Tighten budget to 4 MB (minimum floor): should evict oldest 4 images leaving 8 (4,000 KiB <= 4 MiB).
    await sendMsg({ t: 'setMediaBudget', bytes: 4 * MB });
    const statsAfter = await sendMsg({ t: 'mediaStats' });
    expect(statsAfter.budget).toBe(4 * MB);
    expect(statsAfter.count).toBe(8);
    expect(statsAfter.bytes).toBe(8 * 500 * 1024);

    // Clear media cache wipes media entries while keeping the explicit budget preference.
    const clearReply = await sendMsg({ t: 'clearMedia' });
    expect(clearReply.ok).toBe(true);
    const statsCleared = await sendMsg({ t: 'mediaStats' });
    expect(statsCleared.count).toBe(0);
    expect(statsCleared.bytes).toBe(0);
    expect(statsCleared.budget).toBe(4 * MB);
  });

  test('setMediaBudget before media cache exists persists across worker restart and is not reverted by older index', async () => {
    const src = await compileWorker();
    const store = new Map<string, Map<string, Response>>();
    const makeCaches = () => ({
      has: async (name: string) => store.has(name),
      keys: async () => [...store.keys()],
      delete: async (name: string) => store.delete(name),
      open: async (name: string) => {
        let map = store.get(name);
        if (!map) store.set(name, (map = new Map()));
        const key = (r: Request | string) => (typeof r === 'string' ? r : r.url);
        return {
          keys: async () => [...map!.keys()].map((url) => ({ url })),
          match: async (req: Request | string) => map!.get(key(req))?.clone(),
          put: async (req: Request | string, res: Response) => void map!.set(key(req), res.clone()),
          delete: async (req: Request | string) => map!.delete(key(req)),
        };
      },
    });
    const bootWorker = () => {
      const listeners: Record<string, (e: any) => void> = {};
      const self: any = {
        location: { origin: 'https://hub.example' },
        addEventListener: (name: string, fn: (e: any) => void) => (listeners[name] = fn),
        skipWaiting: async () => {},
        clients: { claim: async () => {}, matchAll: async () => [] },
      };
      new Function('self', 'location', 'fetch', 'caches', 'setTimeout', 'clearTimeout', src)(
        self,
        self.location,
        async () => new Response('x'),
        makeCaches(),
        () => 1,
        () => {},
      );
      return async (data: ToWorker) => {
        let done: Promise<unknown> = Promise.resolve();
        let reply: any = null;
        const port = { postMessage: (d: FromWorker) => (reply = d) };
        listeners.message({ data, ports: [port], waitUntil: (p: Promise<unknown>) => (done = p) });
        await done;
        return reply;
      };
    };

    const send1 = bootWorker();
    await send1({ t: 'setMediaBudget', bytes: 12 * MB });

    const send2 = bootWorker();
    const s2 = await send2({ t: 'mediaStats' });
    expect(s2.budget).toBe(12 * MB);

    await send2({ t: 'setMediaBudget', bytes: 64 * MB });
    const send3 = bootWorker();
    const s3 = await send3({ t: 'mediaStats' });
    expect(s3.budget).toBe(64 * MB);
  });
});

describe('sanitizeBundle and account-scoped cache keys', () => {
  test('filters expired stories and strips fields disallowed by retention settings', () => {
    const prev = retention.value;
    try {
      retention.value = { ...prev, adversarial: false, presence: false, statuses: false, voice: false, members: false };
      const now = 1_700_000_000_000;
      const raw: P.PersonProfileBundle = {
        kind: 'person',
        key: 'p:per_ret',
        etag: 'W/"pb1-ret"',
        fetchedAt: now - 1000,
        profile: {
          personId: 'per_ret' as P.HubId,
          note: null,
          identityIds: ['idn_1' as P.HubId],
          identities: [],
          conversations: [],
          recent: [],
          mentioned: [],
          totalMessages: 0,
          firstSeenTs: null,
          abouts: [],
          memberOf: [{ spaceId: 'spc_1' as P.HubId, lastSeenAt: now }],
        },
        chart: {
          days: 30,
          zone: 'UTC',
          statuses: [{ at: now - 1000, text: 'busy', emoji: null, network: 'discord' }],
          presence: { byDay: [], days: 7 },
        } as unknown as P.ActivityChartView,
        voice: { voice: { first: now - 1000, minutes: { month: 5, days30: 5, total: 5 }, with: [], recent: [] } as unknown as P.PersonVoiceView, identities: [] },
        close: { close: [{ key: 'p:per_2' as P.HubId, identityId: 'idn_2' as P.HubId, strength: 10, replies: 1, mentions: 0, reactions: 0, turns: 0, voiceMinutes: 45, events: 0, mutual: true, friends: false }], identities: [] },
        statusChanges: { changes: [], identities: [] },
        presenceChanges: { changes: [], identities: [] },
        stories: {
          idn_1: [
            { id: 'st_old', accountId: 'acc_1' as P.HubId, authorId: 'idn_1' as P.HubId, conversationId: null, ts: now - 100_000, expiresAt: now - 1, attachment: null, text: { text: 'old' }, allowsReplies: false, viewed: false },
            { id: 'st_live', accountId: 'acc_1' as P.HubId, authorId: 'idn_1' as P.HubId, conversationId: null, ts: now - 1000, expiresAt: now + 60_000, attachment: null, text: { text: 'live' }, allowsReplies: false, viewed: false },
          ],
        },
      };
      const clean = sanitizeBundle(raw, now);
      expect(clean.statusChanges).toBeUndefined();
      expect(clean.presenceChanges).toBeUndefined();
      expect(clean.voice?.voice).toBeNull();
      expect(clean.close?.close[0]?.voiceMinutes).toBe(0);
      expect(clean.profile.memberOf).toBeUndefined();
      expect(clean.chart?.statuses).toBeUndefined();
      expect(clean.chart?.presence).toBeUndefined();
      expect(clean.stories?.idn_1?.map((s) => s.id)).toEqual(['st_live']);
    } finally {
      retention.value = prev;
    }
  });

  test('profileCacheKey scopes place bundles by accountId and leaves person keys unchanged', () => {
    expect(profileCacheKey('c:cnv_1', 'acc_a')).toBe('c:cnv_1@acc_a');
    expect(profileCacheKey('s:spc_1', 'acc_b')).toBe('s:spc_1@acc_b');
    expect(profileCacheKey('c:cnv_1')).toBe('c:cnv_1');
    expect(profileCacheKey('p:per_1', 'acc_a')).toBe('p:per_1');
  });
});
