/**
 * People, identities, profiles, clocks, closeness/graph, same-person matches, and change history routes.
 */
import { http } from '@dither-chat/protocol';
import { route } from './contract.ts';
import type * as P from '@dither-chat/protocol';
import { ignoredOf } from '../accountself.ts';
import { clampDays, offsetAt, parseZone } from '../activitychart.ts';
import { profileLinksOf } from '../add.ts';
import { attentionTimeView } from '../attention-time.ts';
import { parseCursor } from '../chats.ts';
import { activityView, closeTo } from '../closeness.ts';
import { eventsOf } from '../eventseen.ts';
import { graphTuning, peopleGraph, setGraphTuning } from '../graph.ts';
import { mailPeople } from '../mail/people.ts';
import { buildProfileBundle, MAX_PROFILE_BATCH, parseProfileKey, type ProfileContext } from '../profilebundle.ts';
import type { Router } from '../router.ts';
import { personVoice, voiceWindow90d } from '../voicetime.ts';
import type { ProfileCollector } from '../samepeople.ts';
import type { Answers } from '../theiranswer.ts';
import type { Clocks } from '../theirclock.ts';
import type { RouteHelpers } from './core.ts';

export interface PeopleRouteContext extends ProfileContext, Pick<RouteHelpers, 'uploads' | 'jxlTools' | 'flush'> {
  readonly clocks: Clocks;
  readonly theirAnswers: Answers;
  readonly collector: ProfileCollector;
}

const NICKNAME_MOVED = 'A nickname is { nickname }: PATCH /api/persons/:id for the person, /api/identities/:id for one account of theirs';

export function registerPeopleRoutes<C extends PeopleRouteContext>(router: Router<C>): void {
  // People graph & attention-time
  router.get('/api/graph', ({ ctx, ok }) => ok(peopleGraph(ctx.store)));

  router.get('/api/graph/activity', async ({ ctx, ok }) => ok(activityView(ctx.store, await ctx.closeness.get())));

  router.get('/api/graph/time', async ({ req, ctx }) => {
    const s = ctx.store;
    const { run, at } = await ctx.closeness.getTimeWithAt();
    const etag = `W/"${at}-${s.personMergeRev}-${s.recordsMembers() ? 1 : 0}"`;
    if (req.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } });
    }
    return Response.json(attentionTimeView(s, run, 1500, at), {
      headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
    });
  });

  router.get('/api/graph/tuning', ({ ctx, ok }) => ok(graphTuning(ctx.store.db)));

  router.put('/api/graph/tuning', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ tuning?: unknown }>();
    try {
      return ok(setGraphTuning(ctx.store.db, b.tuning ?? null));
    } catch {
      return bad('a tuning is weights 0 to 3 for each signal and a fade of 3 to 60 months');
    }
  });

  // Same-person matching & profile collection
  router.get('/api/matches', ({ url, ctx, ok }) => ok(ctx.matches.view({ side: url.searchParams.get('side') ?? undefined })));

  router.post('/api/matches/refresh', ({ ctx, ok }) => {
    void ctx.matches.refresh();
    return ok(ctx.matches.view());
  });

  router.post('/api/matches/decide', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ key?: unknown; decision?: unknown; undo?: unknown }>();
    if (typeof b.key !== 'string' || !/^(per|idn)_[\w-]+\+(per|idn)_[\w-]+$/.test(b.key)) return bad('key: two side ids joined by +');
    if (b.undo === true) await ctx.matches.undecide(b.key);
    else if (b.decision === 'no' || b.decision === 'later') ctx.matches.decide(b.key, b.decision);
    else return bad("decision: 'no' or 'later'");
    return ok();
  });

  router.post('/api/matches/merge', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ sides?: unknown; batches?: unknown }>();
    if (b.batches !== undefined) {
      if (!Array.isArray(b.batches) || b.batches.length > 200 || !b.batches.every((g) => Array.isArray(g) && g.length <= 50 && g.every((x) => typeof x === 'string'))) {
        return bad('batches: lists of ids to make one person each');
      }
      try {
        const { persons, undoId } = ctx.matches.mergeManyWithUndo(b.batches as string[][]);
        return ok({ persons, undoId });
      } catch (e) {
        return bad((e as Error).message, (e as { status?: number }).status ?? 400);
      }
    }
    if (!Array.isArray(b.sides) || b.sides.length > 50 || !b.sides.every((x) => typeof x === 'string')) return bad('sides: the ids to make one person');
    try {
      const { persons, undoId } = ctx.matches.mergeManyWithUndo([b.sides as string[]]);
      return ok({ person: persons[0], undoId });
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 400);
    }
  });

  router.post('/api/matches/unmerge', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ undoId?: unknown }>();
    if (typeof b.undoId !== 'string' || !/^u_[a-z0-9_]{2,64}$/.test(b.undoId)) return bad('undoId: the id returned by /api/matches/merge');
    try {
      const { restoredKeys } = ctx.matches.unmerge(b.undoId);
      return ok({ restoredKeys });
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 400);
    }
  });

  router.get('/api/matches/pictures', ({ url, ctx, ok }) => ok({ pictures: ctx.matches.pictures(Math.min(200, Number(url.searchParams.get('limit')) || 60)) }));

  router.post('/api/matches/pictures', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ hashes?: unknown }>();
    if (!Array.isArray(b.hashes)) return bad('hashes: [{ identityId, url, hash }]');
    return ok({ saved: ctx.matches.savePictures(b.hashes as { identityId: string; url: string; hash: string | null }[]) });
  });

  router.get('/api/profiles/collect', ({ ctx, ok }) => ok(ctx.collector.status()));

  // Unified hub-local profile bundles with ETag validation and batch prefetch (profilebundle.ts, docs/profile.md).
  const yieldTurn = () => new Promise<void>((r) => setTimeout(r, 0));
  route(router, http.profileBatch, async ({ req, ctx, json, ok, bad }) => {
    const b = await json();
    if (!Array.isArray(b?.items)) return bad('items: [{ key, etag? }]');
    if (b.items.length > MAX_PROFILE_BATCH) return bad(`at most ${MAX_PROFILE_BATCH} items per batch`, 400);
    const coreOnly = b.coreOnly === true;
    const hasPerson = !coreOnly && b.items.some((x) => typeof x?.key === 'string' && (x.key.startsWith('p:') || x.key.startsWith('i:')));
    // Share expensive closeness + 90-day voice scans once across the whole batch.
    const preloadedClose = hasPerson ? await ctx.closeness.get().catch(() => null) : undefined;
    if (req.signal?.aborted) return ok({ items: [] } satisfies P.ProfileBatchResponse);
    const sharedVoice90d = hasPerson ? voiceWindow90d(ctx.store.db) : undefined;
    const seen = new Map<string, P.ProfileBatchItemResponse>();
    const results: P.ProfileBatchItemResponse[] = [];
    let built = 0;
    for (const item of b.items) {
      if (req.signal?.aborted) break;
      if (!item || typeof item.key !== 'string') return bad('each item requires a string key', 400);
      const parsed = parseProfileKey(item.key);
      if (!parsed) {
        results.push({ key: item.key, notFound: true });
        continue;
      }
      const etag = typeof item.etag === 'string' ? item.etag : undefined;
      const dedupeKey = `${parsed.key}|${etag ?? ''}`;
      const prev = seen.get(dedupeKey);
      if (prev) {
        results.push(prev);
        continue;
      }
      // Give the event loop a turn between profile builds so background prefetches never starve user clicks.
      if (built > 0) {
        await yieldTurn();
        if (req.signal?.aborted) break;
      }
      built++;
      let out: P.ProfileBatchItemResponse;
      try {
        const r = await buildProfileBundle(ctx, parsed, {
          tz: typeof b.tz === 'string' ? b.tz : undefined,
          offset: typeof b.offset === 'number' ? b.offset : undefined,
          days: typeof b.days === 'number' ? b.days : undefined,
          coreOnly,
          ifNoneMatch: etag,
          preloadedClose,
          sharedVoice90d,
          yieldTurn,
          signal: req.signal,
        });
        if (r.status === 'aborted') break;
        if (r.status === 'notFound') out = { key: parsed.key, notFound: true };
        else if (r.status === 'notModified') out = { key: parsed.key, notModified: true, etag: r.etag };
        else out = { key: parsed.key, bundle: r.bundle };
      } catch {
        out = { key: parsed.key, notFound: true };
      }
      seen.set(dedupeKey, out);
      results.push(out);
    }
    return ok({ items: results } satisfies P.ProfileBatchResponse);
  });

  router.get(/^\/api\/profiles\/([^/]+)$/, async ({ req, match, url, ctx, bad }) => {
    let rawKey = match[1]!;
    if (rawKey.includes('%')) {
      try {
        rawKey = decodeURIComponent(rawKey);
      } catch {
        return bad('bad profile key', 400);
      }
    }
    const parsed = parseProfileKey(rawKey);
    if (!parsed) return bad('bad profile key', 400);
    const ifNoneMatch = req.headers.get('if-none-match') ?? url.searchParams.get('etag');
    const r = await buildProfileBundle(ctx, parsed, {
      tz: url.searchParams.get('tz'),
      offset: url.searchParams.get('offset'),
      days: url.searchParams.get('days'),
      coreOnly: url.searchParams.get('core') === '1',
      accountId: url.searchParams.get('account'),
      ifNoneMatch,
      yieldTurn,
      signal: req.signal,
    });
    if (r.status === 'aborted') return new Response(null, { status: 204 });
    if (r.status === 'notFound') return bad('nobody by that id', 404);
    if (r.status === 'notModified') {
      return new Response(null, { status: 304, headers: { ETag: r.etag, 'Cache-Control': 'private, no-cache' } });
    }
    return Response.json(r.bundle, {
      headers: { ETag: r.bundle.etag, 'Cache-Control': 'private, no-cache' },
    });
  });

  // Clocks, usual day, answer latency, time zone pin
  route(router, http.clocks, ({ query, ctx, ok, bad }) => {
    const zone = parseZone(query.tz ?? null, query.offset ?? null);
    if (!zone) return bad('unknown time zone');
    const ids = (query.ids ?? '')
      .split(',')
      .filter((x) => /^[\w-]{1,80}$/.test(x))
      .slice(0, 100);
    return ok(ctx.clocks.clocks(ids, offsetAt(zone, Date.now()) / 60_000));
  });

  route(router, http.activityChart, ({ params, query, ctx, ok, bad }) => {
    const zone = parseZone(query.tz ?? null, query.offset ?? null);
    if (!zone) return bad('unknown time zone');
    const days = clampDays(query.days ?? null);
    const v = ctx.store.activityChart(params.id.startsWith('idn_') ? { identityId: params.id } : { personId: params.id }, days, zone);
    return v ? ok(v) : bad('nobody by that id', 404);
  });

  route(router, http.day, ({ params, query, ctx, ok, bad }) => {
    const zone = parseZone(query.tz ?? null, query.offset ?? null);
    if (!zone) return bad('unknown time zone');
    const v = ctx.clocks.day(params.id, zone);
    return v ? ok(v) : bad('nobody by that id', 404);
  });

  route(router, http.answer, ({ params, ctx, ok, bad }) => {
    const v = ctx.theirAnswers.answer(params.id);
    return v ? ok(v) : bad('nobody by that id, or you', 404);
  });

  route(router, http.pinZone, async ({ params, ctx, json, ok, bad }) => {
    const b = await json();
    return ctx.clocks.pin(params.id, b.zone) ? ok({ ok: true }) : bad('nobody by that id, or no such zone', 404);
  });

  route(router, http.zoneFeedback, async ({ params, ctx, json, ok, bad }) => {
    const b = await json();
    return ctx.clocks.ackFeedback(params.id, b.action) ? ok({ ok: true }) : bad('nobody by that id', 404);
  });

  // Person & identity views, activity, voice, closeness, change history
  router.get(/^\/api\/(persons|identities)\/([\w-]+)\/(voice|close)$/, async ({ match, url, ctx, ok, bad }) => {
    const s = ctx.store;
    const ids = match[1] === 'persons' ? (s.db.query('SELECT id FROM identity WHERE person_id = ?').all(match[2]!) as { id: string }[]).map((r) => r.id) : [match[2]!];
    if (!ids.length) return bad('nobody by that id', 404);
    const key = match[1] === 'persons' ? match[2]! : (((s.db.query('SELECT person_id FROM identity WHERE id = ?').get(match[2]!) as { person_id: string | null } | null)?.person_id ?? match[2]!) as string);
    if (match[3] === 'voice') {
      const keyOf = s.db.query('SELECT person_id FROM identity WHERE id = ?');
      const voice = personVoice(s.db, ids, (i) => ((keyOf.get(i) as { person_id: string | null } | null)?.person_id ?? i) as string);
      return ok({ voice, identities: s.identitiesByIds(voice?.with.map((w) => w.identityId) ?? []) });
    }
    const close = closeTo(s, await ctx.closeness.get(), key, graphTuning(s.db), Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 12)));
    return ok({ close, identities: s.identitiesByIds(close.map((c) => c.identityId)) });
  });

  router.get(/^\/api\/(persons|identities)\/([\w-]+)\/profile$/, ({ match, ctx, ok, bad }) => {
    const s = ctx.store;
    const p = s.profile(match[1] === 'persons' ? { personId: match[2]! } : { identityId: match[2]! });
    const mail = p && mailPeople(ctx.opts.mail)?.profile(p.identityIds);
    return p
      ? ok({
          ...p,
          abouts: ctx.people.kept(p.identityIds),
          links: profileLinksOf(s.db, p.identityIds),
          ...((ev) => (ev.length ? { events: ev } : {}))(eventsOf(s, p.identityIds)),
          ...((i) => (i.length ? { ignored: i } : {}))(ignoredOf(s.db, p.identityIds)),
          ...(mail ? { mail } : {}),
        })
      : bad('nobody by that id', 404);
  });

  router.get(/^\/api\/(persons|identities)\/([\w-]+)\/activity$/, ({ match, url, ctx, ok, bad }) => {
    const v = ctx.store.messageActivity(match[1] === 'persons' ? { personId: match[2]! } : { identityId: match[2]! }, url.searchParams.get('space') || undefined);
    return v ? ok(v) : bad('nobody by that id', 404);
  });

  router.get(/^\/api\/(conversations|spaces|persons|identities)\/([\w-]+)\/changes$/, ({ match, url, num, ctx, ok }) => {
    const s = ctx.store;
    const limit = Math.min(num('limit') ?? 100, 500);
    const kind = match[1] === 'conversations' ? 'conversation' : match[1] === 'spaces' ? 'space' : 'identity';
    const targets =
      match[1] === 'persons'
        ? (s.db.query('SELECT id FROM identity WHERE person_id = ?').all(match[2]!) as { id: string }[]).map((r) => ({ kind: 'identity' as const, id: r.id }))
        : [{ kind: kind as P.ChangeView['target']['kind'], id: match[2]! }];
    const list = (k: string) =>
      url.searchParams
        .get(k)
        ?.split(',')
        .filter((f) => /^\w{1,32}$/.test(f))
        .slice(0, 20);
    const rolesOf = kind === 'identity' ? targets.map((t) => t.id) : undefined;
    const changes = s.changes(targets, limit, { fields: list('fields'), except: list('except'), rolesOf });
    const named = new Set(changes.flatMap((c) => [c.identityId, c.actorId, c.target.kind === 'identity' ? c.target.id : undefined].filter((x): x is string => !!x)));
    return ok({ changes, identities: s.identitiesByIds(named) });
  });

  router.get(/^\/api\/persons\/([\w-]+)\/timeline$/, ({ match, url, num, ctx, ok }) =>
    ok(ctx.store.personTimeline(match[1]!, parseCursor(url.searchParams.get('before')), Math.min(num('limit') ?? 60, 200))),
  );

  // Identity network profile (about), verify, block, personify, split, nickname
  route(router, http.about, async ({ params, query, ctx, ok, bad }) => {
    if (!ctx.store.nativeOf('identity', params.id)) return bad('no such identity', 404);
    const fresh = query.fresh === '1';
    const v = await ctx.people.get(params.id, fresh ? { force: true } : { swr: true });
    ctx.flush();
    return ok(v);
  });

  route(router, http.editAbout, async ({ params, ctx, json, ok, bad }) => {
    if (!ctx.store.nativeOf('identity', params.id)) return bad('no such identity', 404);
    const b = await json();
    const change: P.ProfileChange = {};
    if (b.bio !== undefined) {
      if (typeof b.bio !== 'string') return bad('bio: a string');
      change.bio = b.bio;
    }
    if (b.name !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim()) return bad('name: a name');
      change.name = b.name.trim().slice(0, 200);
    }
    if (b.emoji !== undefined) {
      if (typeof b.emoji !== 'string') return bad('emoji: an emoji, or "" for none');
      change.emoji = b.emoji;
    }
    if (b.username !== undefined) {
      if (b.username !== null && typeof b.username !== 'string') return bad('username: a name, or null to delete it');
      change.username = b.username;
    }
    if (b.avatar !== undefined) {
      if (b.avatar === null) change.avatar = null;
      else {
        const file = typeof b.avatar === 'string' ? ctx.uploads.get([b.avatar])?.[0] : undefined;
        if (!file) return bad('avatar: an upload id, or null to remove the picture');
        change.avatar = (await ctx.uploads.common([file], await ctx.jxlTools()))[0];
      }
    }
    if (b.pronouns !== undefined) {
      if (typeof b.pronouns !== 'string') return bad('pronouns: a string, or "" for none');
      change.pronouns = b.pronouns.trim().slice(0, 200);
    }
    if (b.banner !== undefined) {
      if (b.banner === null) change.banner = null;
      else {
        const file = typeof b.banner === 'string' ? ctx.uploads.get([b.banner])?.[0] : undefined;
        if (!file) return bad('banner: an upload id, or null to remove it');
        change.banner = (await ctx.uploads.common([file], await ctx.jxlTools()))[0];
      }
    }
    if (b.accent !== undefined) {
      if (b.accent !== null && (typeof b.accent !== 'string' || !/^#[0-9a-f]{6}$/i.test(b.accent))) return bad('accent: a colour like #5865f2, or null');
      change.accent = b.accent as string | null;
    }
    if (!Object.keys(change).length) return bad('bio, name, emoji, avatar, username, pronouns, banner or accent');
    try {
      const v = await ctx.people.setOwn(params.id, change);
      if (change.avatar) ctx.uploads.remove([b.avatar as string]);
      if (change.banner) ctx.uploads.remove([b.banner as string]);
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  route(router, http.readSafety, async ({ params, ctx, query, ok, bad }) => {
    try {
      return ok(await ctx.people.readSafety(params.id, query), 200, { 'Cache-Control': 'no-store' });
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  route(router, http.verifySafety, async ({ params, ctx, json, ok, bad }) => {
    try {
      const body = await json();
      const v = await ctx.people.verify(params.id, body, body);
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  route(router, http.verifyIdentity, async ({ params, ctx, json, ok, bad }) => {
    try {
      const v = await ctx.people.verify(params.id, await json());
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  router.post(/^\/api\/(identities|conversations)\/([\w-]+)\/block$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<{ unblock?: unknown }>();
    try {
      const v = match[1] === 'identities' ? await ctx.people.block(match[2]!, b.unblock === true) : await ctx.people.blockConversation(match[2]!, b.unblock === true);
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  route(router, http.ensurePerson, ({ params, ctx, ok, bad }) => {
    if (!ctx.store.nativeOf('identity', params.id)) return bad('no such identity', 404);
    const personId = ctx.store.ensurePerson(params.id);
    ctx.flush();
    return ok({ personId });
  });

  route(router, http.splitIdentity, ({ params, ctx, ok }) => {
    const personId = ctx.store.splitIdentity(params.id);
    ctx.flush();
    ctx.matches.changed();
    return ok({ personId });
  });

  route(router, http.nickname, async ({ params, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json();
    if (b.nickname !== null && typeof b.nickname !== 'string') return bad('Say nickname: a name, or null to take it away');
    if (s.isSelf(params.id)) return bad('your own accounts go by the names you gave them on their networks');
    if (!s.setIdentityNickname(params.id, b.nickname ? b.nickname.trim().slice(0, 200) : null)) return bad('no such identity', 404);
    ctx.people.pushContactNotes(params.id, { nickname: b.nickname ? b.nickname.trim().slice(0, 200) : '' });
    ctx.flush();
    return ok({ identity: s.identitiesByIds([params.id])[0] });
  });

  // Person candidates, merge, patch (static paths before /api/persons/:id)
  route(router, http.candidates, ({ query, ctx, ok }) => ok(ctx.store.mergeCandidates(query.q ?? '', query.except ?? null)));

  route(router, http.merge, async ({ ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json();
    if (b.into === b.from) return bad('cannot merge a person into themselves', 400);
    const into = s.one<{ id: string }>('SELECT id FROM person WHERE id = ?', b.into);
    const from = s.one<{ id: string; is_self: number }>('SELECT id, is_self FROM person WHERE id = ?', b.from);
    if (!into || !from) return bad('no such person', 404);
    if (from.is_self) return bad('cannot merge your own self person into another person', 409);
    s.mergePersons(b.into, b.from);
    ctx.flush();
    ctx.matches.changed();
    return ok({ ok: true });
  });

  route(router, http.editPerson, async ({ params, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json();
    if ('name' in b && b.name !== undefined) return bad(NICKNAME_MOVED);
    if (b.nickname !== undefined && b.nickname !== null && typeof b.nickname !== 'string') return bad('Say nickname: a name, or null to take it away');
    const idOrNull = (v: unknown) => v === undefined || v === null || typeof v === 'string';
    if (!idOrNull(b.face) || !idOrNull(b.picture)) return bad('face and picture are an identity id or null');
    const nf = b.nameFrom;
    if (nf !== undefined && nf !== null && !(typeof nf === 'object' && typeof nf.identityId === 'string' && ['nickname', 'display', 'handle'].includes(nf.field as string))) {
      return bad('nameFrom is { identityId, field: nickname | display | handle } or null');
    }
    if (b.face !== undefined || b.picture !== undefined || nf !== undefined || b.nickname !== undefined) {
      if (!s.one('SELECT 1 FROM person WHERE id = ?', params.id)) return bad('no such person', 404);
      for (const id of [b.face, b.picture, nf?.identityId]) {
        if (typeof id === 'string' && !s.one('SELECT 1 FROM identity WHERE id = ? AND person_id = ?', id, params.id)) return bad('that account is not theirs');
      }
      if (nf) {
        const col = { nickname: 'nickname', display: 'display_name', handle: 'handle' }[nf.field];
        if (!s.one(`SELECT 1 FROM identity WHERE id = ? AND COALESCE(${col}, '') != ''`, nf.identityId)) return bad('that account has no such name');
      }
      if (b.face !== undefined) s.setPersonFace(params.id, b.face as string | null);
      if (b.picture !== undefined) s.setPersonPicture(params.id, b.picture as string | null);
      if (nf !== undefined) s.setPersonName(params.id, nf);
      if (b.nickname !== undefined) s.setPersonNickname(params.id, b.nickname as string | null);
    }
    s.updatePerson(params.id, { ...(typeof b.note === 'string' ? { note: b.note } : {}) });
    if (typeof b.note === 'string') ctx.people.pushPersonNote(params.id, b.note);
    ctx.flush();
    return ok({ ok: true });
  });
}
