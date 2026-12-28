/**
 * Conversations, chats, rungs, spaces, groups, directs, folders, categories, jobs, catch-up,
 * imports, retention, privacy, usage, arrange, and click-count routes.
 */
import { pathToFileURL } from 'node:url';
import type * as P from '@dither-chat/protocol';
import {
  CLICK_BODY_MAX,
  directTarget,
  IMPORT_CHUNK,
  KEPT_KINDS,
  NETWORK_META,
  PICTURE_MAX as P_PICTURE_MAX,
  PICTURE_TYPES as P_PICTURE_TYPES,
  RETENTION_GUARDED,
  RUNGS,
} from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { AboutError } from '../about.ts';
import { asked, attempt, candidatesAttempt } from '../attempts.ts';
import { chatIdOf, chatRef, chatRoutes, chatView, chooseRoute, isEmailRoute, parseCursor } from '../chats.ts';
import { chatElsewhere } from '../elsewhere.ts';
import { personPage, personPageAfter, personPageContext } from '../mail/chatpage.ts';
import { mailPlaces } from '../mail/places.ts';
import { setNativeMute } from '../nativemute.ts';
import { HttpError, safeDecode, type Router } from '../router.ts';
import { isRung, setPlaceRung } from '../rungs.ts';
import type { CatchUp } from '../catchup.ts';
import type { ClickCounts } from '../clicks.ts';
import type { Groups } from '../groups.ts';
import type { ImportRunner } from '../imports/engine.ts';
import type { GapFill } from '../imports/gapfill.ts';
import type { ImportSources } from '../imports/sources.ts';
import type { Jobs } from '../jobs.ts';
import type { UsageStore } from '../usage.ts';
import type { RouteHelpers, ServerOpts, SendBody } from './core.ts';

export interface ConversationsRouteContext extends Pick<RouteHelpers, 'store' | 'sup' | 'triage' | 'uploads' | 'jxlTools' | 'abouts' | 'flush' | 'broadcast' | 'readConversation' | 'queue' | 'queueSend'> {
  readonly opts: Pick<ServerOpts, 'mail' | 'onCategoriesChanged' | 'probeCategory'>;
  readonly imports: ImportSources;
  readonly importer: ImportRunner;
  readonly gapfill: GapFill;
  readonly jobs: Jobs;
  readonly catchup: CatchUp;
  readonly usage: UsageStore;
  readonly clicks: ClickCounts;
  readonly groups: Groups;
  resync(): void;
  chatRoute(chatId: string, b: Pick<P.ScheduleBody, 'route' | 'accountId' | 'replyTo'>): { conversationId: string; accountId: string } | string;
}

const NICKNAME_MOVED = 'A nickname is { nickname }: PATCH /api/persons/:id for the person, /api/identities/:id for one account of theirs';
const threshold = (t: unknown): number | null => (typeof t === 'number' && t > 0 && t <= 1 ? t : null);

function importFail(e: unknown): Response {
  if (e instanceof HttpError) throw e;
  const err = e as { message?: unknown; received?: unknown; status?: number } | null;
  return Response.json(
    { error: String(err?.message ?? e), ...(err?.received !== undefined ? { received: err.received } : {}) },
    { status: err?.status ?? 400 },
  );
}

export function registerConversationRoutes<C extends ConversationsRouteContext>(router: Router<C>): void {
  // Chats (unified person/conversation views & routes)
  router.get(/^\/api\/chats\/([\w:%-]+)$/, ({ match, ctx, ok, bad }) => {
    const ref = chatRef(ctx.store, safeDecode(match[1]!));
    if (!ref) return bad('no such chat', 404);
    return ok(chatView(ctx.store, ref));
  });

  router.patch(/^\/api\/chats\/([\w:%-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const ref = chatRef(s, safeDecode(match[1]!));
    if (!ref) return bad('no such chat', 404);
    const b = await json<{ route?: { conversationId?: unknown; accountId?: unknown } | null; name?: unknown }>();
    if (b.name !== undefined) return bad(NICKNAME_MOVED);
    if (b.route !== undefined) {
      const r = b.route === null ? null : { conversationId: String(b.route.conversationId ?? ''), accountId: String(b.route.accountId ?? '') };
      if (!chooseRoute(s, ref, r)) return bad('that is not a route of this chat', 409);
    }
    return ok(chatView(s, ref));
  });

  router.get(/^\/api\/chats\/([\w:%-]+)\/messages$/, ({ match, url, num, ctx, ok, bad }) => {
    const s = ctx.store;
    const ref = chatRef(s, safeDecode(match[1]!));
    if (!ref) return bad('no such chat', 404);
    const places = ref.kind === 'person' ? mailPlaces(ctx.opts.mail) : null;
    const aroundId = url.searchParams.get('around');
    if (aroundId) {
      const around = Math.min(num('limit') ?? 30, 100);
      if (ref.kind !== 'person') {
        const page = s.mergedContext([ref.conversationId], aroundId, around);
        return page ? ok(page) : bad('no such message', 404);
      }
      const page = places?.chat
        ? personPageContext(ctx.opts.mail!, places, s, ref.personId, aroundId, around)
        : s.mergedContext(s.personDirects(ref.personId), aroundId, around);
      if (!page) return bad('no such message', 404);
      const lo = page.hasMore && page.messages.length ? page.messages[0]!.ts : 0;
      const hi = page.hasNewer && page.messages.length ? page.messages[page.messages.length - 1]!.ts : Number.MAX_SAFE_INTEGER;
      const chat = chatElsewhere(s, ref.personId, lo, hi, { triage: ctx.triage });
      if (!chat.length) return ok(page);
      return ok({ ...page, elsewhere: [...(page.elsewhere ?? []), ...chat].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1)) });
    }
    const limit = Math.min(num('limit') ?? 60, 200);
    const after = parseCursor(url.searchParams.get('after'));
    if (after) {
      if (ref.kind !== 'person') return ok(s.mergedTimelineAfter([ref.conversationId], after, limit));
      const page: P.MessagePage = places?.chat
        ? personPageAfter(ctx.opts.mail!, places, s, ref.personId, after, limit)
        : s.mergedTimelineAfter(s.personDirects(ref.personId), after, limit);
      const hi = page.hasMore && page.messages.length ? page.messages[page.messages.length - 1]!.ts : Number.MAX_SAFE_INTEGER;
      const chat = chatElsewhere(s, ref.personId, after.ts, hi, { triage: ctx.triage });
      if (!chat.length) return ok(page);
      return ok({ ...page, elsewhere: [...(page.elsewhere ?? []), ...chat].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1)) });
    }
    const before = parseCursor(url.searchParams.get('before'));
    if (ref.kind !== 'person') return ok(s.mergedTimeline([ref.conversationId], before, limit));
    const page: P.MessagePage = places?.chat
      ? personPage(ctx.opts.mail!, places, s, ref.personId, before, limit)
      : s.personTimeline(ref.personId, before, limit);
    const lo = page.hasMore && page.messages.length ? page.messages[0]!.ts : 0;
    const chat = chatElsewhere(s, ref.personId, lo, before ? before.ts : Number.MAX_SAFE_INTEGER, { triage: ctx.triage });
    if (!chat.length) return ok(page);
    return ok({ ...page, elsewhere: [...(page.elsewhere ?? []), ...chat].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1)) });
  });

  router.post(/^\/api\/chats\/([\w:%-]+)\/messages$/, async ({ match, ctx, json, bad }) => {
    const s = ctx.store;
    const ref = chatRef(s, safeDecode(match[1]!));
    if (!ref) return bad('no such chat', 404);
    const id = chatIdOf(ref);
    const b = await json<SendBody & { route?: { conversationId?: string; accountId?: string } }>();
    // A replay belongs to its original conversation even if the sender left or the default route changed.
    const known = ctx.queue.get(b.clientId);
    if (known) {
      const cid = known.conversationId;
      const belongs = ref.kind === 'conversation' ? cid === ref.conversationId : s.personDirects(ref.personId).includes(cid);
      if (!belongs || (b.route && b.route.conversationId !== cid)) return bad('that send id belongs to another chat', 409);
      return ctx.queueSend(cid, b);
    }
    const r = ctx.chatRoute(id, b);
    if (typeof r === 'string') return bad(r, 409);
    const { route: _, ...rest } = b;
    return ctx.queueSend(r.conversationId, { ...rest, accountId: r.accountId });
  });

  router.post(/^\/api\/chats\/([\w:%-]+)\/read$/, async ({ match, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const ref = chatRef(s, safeDecode(match[1]!));
    if (!ref) return bad('no such chat', 404);
    const convs = [...new Set(chatRoutes(s, ref).filter((r) => !isEmailRoute(r)).map((r) => r.conversationId))];
    const b = await json<{ upToTs?: number }>();
    if (b.upToTs != null && !Number.isFinite(b.upToTs)) return bad('Invalid read position');
    for (const c of convs) ctx.readConversation(c, b.upToTs);
    ctx.flush();
    return ok();
  });

  // Rungs
  router.put('/api/rungs', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ view?: unknown; place?: unknown; rung?: unknown }>();
    if (typeof b.view !== 'string' || !b.view || b.view.length > 300) return bad('view: a chat id');
    if (typeof b.place !== 'string' || !b.place || b.place.length > 300) return bad('place: a place id');
    if (b.rung !== null && !isRung(b.rung)) return bad(`rung: one of ${RUNGS.join(', ')}, or null`);
    ctx.broadcast([setPlaceRung(ctx.store.db, b.view, b.place, b.rung)]);
    return ok();
  });

  // Conversation / space settings, streams, notify, native-mute, about, members, groups, directs
  router.get(/^\/api\/conversations\/([\w-]+)\/stream$/, ({ match, url, num, ctx, ok, bad }) => {
    const s = ctx.store;
    if (!s.one('SELECT 1 FROM conversation WHERE id = ?', match[1]!)) return bad('no such conversation', 404);
    const convs = s.channelStream(match[1]!);
    const aroundId = url.searchParams.get('around');
    if (aroundId) {
      const page = s.mergedContext(convs, aroundId, Math.min(num('limit') ?? 30, 100));
      return page ? ok(page) : bad('no such message', 404);
    }
    const limit = Math.min(num('limit') ?? 60, 200);
    const after = parseCursor(url.searchParams.get('after'));
    if (after) return ok(s.mergedTimelineAfter(convs, after, limit));
    return ok(s.mergedTimeline(convs, parseCursor(url.searchParams.get('before')), limit));
  });

  router.get(/^\/api\/conversations\/([\w-]+)\/notify$/, ({ match, ctx, ok }) => ok(ctx.triage.effectiveLevel(match[1]!)));

  router.post(/^\/api\/(conversations|spaces)\/([\w-]+)\/native-mute$/, async ({ req, match, ctx, json, ok, bad }) => {
    if (!req.headers.get('origin')) return bad('Muting on the network is done from the app itself', 403);
    try {
      const v = await setNativeMute(ctx.store, ctx.sup, match[1] === 'spaces' ? 'space' : 'conversation', match[2]!, await json<{ muted?: unknown; minutes?: unknown }>());
      ctx.flush();
      return ok(v);
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.get(/^\/api\/(conversations|spaces)\/([\w-]+)\/about$/, async ({ match, url, ctx, ok, bad }) => {
    const kind = match[1] === 'spaces' ? 'space' : 'conversation';
    try {
      const account = url.searchParams.get('account') ?? undefined;
      if (url.searchParams.get('kept') === '1') return ok(ctx.abouts.keptView(kind, match[2]!, account, { strictAccount: !!account }));
      const v = await ctx.abouts.get(kind, match[2]!, account, { swr: url.searchParams.get('fresh') !== '1' });
      ctx.flush();
      return ok(v);
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.post(/^\/api\/(conversations|spaces)\/([\w-]+)\/about$/, async ({ req, match, ctx, json, ok, bad }) => {
    const kind = match[1] === 'spaces' ? 'space' : 'conversation';
    try {
      const b = await json<{ change?: P.AboutChange; accountId?: string }>();
      let upload: string | null = null;
      let change = b.change as P.AboutChange;
      if (change?.key === 'avatar') {
        if (!req.headers.get('origin')) return bad('The picture is changed from the app itself', 403);
        upload = typeof change.value === 'string' ? change.value : null;
        const got = upload ? ctx.uploads.get([upload])?.[0] : undefined;
        if (!got) return bad('avatar: an upload id');
        const [file] = await ctx.uploads.common([got], await ctx.jxlTools());
        if (!P_PICTURE_TYPES.includes(file!.mime)) return bad('A picture is a PNG, JPEG, GIF or WebP image', 415);
        if (file!.size > P_PICTURE_MAX) return bad(`A picture is at most ${P_PICTURE_MAX / 1024 / 1024} MB`, 413);
        change = { key: 'avatar', value: pathToFileURL(file!.path).href };
      }
      const v = await ctx.abouts.configure(kind, match[2]!, change, b.accountId);
      if (upload) ctx.uploads.remove([upload]);
      ctx.flush();
      return ok(v);
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.get(/^\/api\/conversations\/([\w-]+)\/members\/candidates$/, async ({ match, url, ctx, ok, bad }) => {
    try {
      return ok(await candidatesAttempt(match[1]!, () => ctx.abouts.candidates(match[1]!, url.searchParams.get('account') ?? undefined)));
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.post(/^\/api\/conversations\/([\w-]+)\/members$/, async ({ req, match, ctx, json, ok, bad }) => {
    const id = match[1]!;
    try {
      const b = await json<{ identities?: unknown; accountId?: unknown }>();
      const v = await attempt(
        { kind: 'add', conversation: id, people: asked(b.identities) },
        (a) => {
          if (!req.headers.get('origin')) throw new AboutError('People are added from the app itself', 403);
          return ctx.abouts.addMembers(id, b, a);
        },
        (acc, line) => ctx.sup.note(acc, line),
      );
      ctx.flush();
      return ok(v);
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.get('/api/groups/candidates', async ({ url, ctx, ok, bad }) => {
    try {
      return ok(await candidatesAttempt(null, () => ctx.groups.candidates(url.searchParams.get('account') ?? undefined)));
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.post('/api/groups', async ({ req, ctx, json, ok, bad }) => {
    try {
      const b = await json<{ accountId?: unknown; name?: unknown; identities?: unknown }>();
      const v = await attempt(
        { kind: 'create', people: asked(b.identities) },
        (a) => {
          if (!req.headers.get('origin')) throw new AboutError('Groups are made from the app itself', 403);
          return ctx.groups.create(b, a);
        },
        (acc, line) => ctx.sup.note(acc, line),
      );
      ctx.flush();
      return ok(v);
    } catch (e) {
      if (e instanceof AboutError) return bad(e.message, e.status);
      throw e;
    }
  });

  router.post('/api/directs', async ({ ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json<{ accountId?: string; peer?: string }>();
    const acc = b.accountId ? s.account(b.accountId) : null;
    if (!acc) return bad('no such account', 404);
    const name = NETWORK_META[acc.network].name;
    if (!(JSON.parse(acc.capabilities) as P.Capability[]).includes('openDirect')) return bad(`${acc.label} cannot start conversations on ${name}`, 409);
    if (!ctx.sup.online(acc.id)) return bad(`${acc.label} is not connected`, 409);
    const target = directTarget(acc.network, b.peer ?? '');
    if ('error' in target) return bad(target.error);
    if (acc.self_identity === hubId('idn', acc.network, target.peer)) return bad('That is this account');
    const r = await ctx.sup.command<P.OpenDirectResult>(acc.id, { t: 'openDirect', peer: target.peer }, 60_000).catch((e: Error) => e);
    if (r instanceof Error) return bad(r.message, 502);
    const id = hubId('cnv', acc.network, r.conversation);
    s.touchConversation(id);
    ctx.flush();
    return ok({ conversation: s.conversationView(id), existed: r.existed, startsAtFirstSend: !!r.startsAtFirstSend } satisfies P.OpenedDirect);
  });

  // Folders, place prefs, directory stats, categories
  router.put('/api/folders', async ({ ctx, json, ok }) => {
    const b = await json<{ folders: P.FolderView[] }>();
    ctx.store.setFolders(b.folders ?? []);
    return ok();
  });

  router.patch('/api/place-prefs', async ({ ctx, json, ok }) => {
    const b = await json<{ items: P.PlacePrefPatch[] }>();
    ctx.store.patchPlacePrefs(b.items ?? []);
    return ok();
  });

  router.get('/api/directory/stats', ({ ctx, ok }) => ok(ctx.store.placeStats(Date.now() - 7 * 86_400_000)));

  router.post('/api/categories', async ({ ctx, json, ok, bad }) => {
    const b = await json<Partial<P.CategoryView>>();
    if (!b.name?.trim()) return bad('a category needs a name');
    const id = ctx.store.putCategory({
      name: b.name.trim(),
      question: b.question?.trim() || `Is this community about ${b.name.trim()}?`,
      keywords: b.keywords ?? [],
      color: b.color ?? null,
      threshold: threshold(b.threshold),
    });
    ctx.opts.onCategoriesChanged?.();
    return ok({ id });
  });

  router.post('/api/categories/probe', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ question?: string }>();
    const question = b.question?.trim().slice(0, 300);
    if (!question) return bad('what should it ask?');
    if (!ctx.opts.probeCategory) return bad('no categorizer on this hub', 503);
    return ok(await ctx.opts.probeCategory(question));
  });

  router.post('/api/categories/rescore', ({ ctx, ok }) => {
    ctx.opts.onCategoriesChanged?.(true);
    return ok();
  });

  router.put('/api/category-overrides', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ categoryId: string; kind: 'space' | 'conversation'; id: string; assigned: boolean | null }>();
    if (!b.categoryId || !b.id || !['space', 'conversation'].includes(b.kind)) return bad('which category and place?');
    ctx.store.setCategoryOverride(b.categoryId, b.kind, b.id, b.assigned ?? null);
    return ok();
  });

  router.delete(/^\/api\/categories\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    const cur = ctx.store.categories().find((c) => c.id === match[1]!);
    if (!cur) return bad('no such category', 404);
    ctx.store.deleteCategory(cur.id);
    return ok();
  });

  router.patch(/^\/api\/categories\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    const cur = ctx.store.categories().find((c) => c.id === match[1]!);
    if (!cur) return bad('no such category', 404);
    const b = await json<Partial<P.CategoryView>>();
    ctx.store.putCategory({ ...cur, ...b, id: cur.id, threshold: 'threshold' in b ? threshold(b.threshold) : cur.threshold });
    ctx.opts.onCategoriesChanged?.();
    return ok();
  });

  // Jobs
  router.get('/api/jobs', ({ ctx, ok }) => ok({ jobs: ctx.jobs.list() }));

  router.post('/api/jobs', async ({ ctx, json, ok, bad }) => {
    try {
      return ok(ctx.jobs.create(await json<P.JobSpec>()));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return bad(String((e as Error)?.message ?? e));
    }
  });

  router.post(/^\/api\/jobs\/([\w-]+)\/(pause|resume|run)$/, ({ match, ctx, ok, bad }) => {
    const id = match[1]!;
    const v = match[2] === 'pause' ? ctx.jobs.pause(id) : match[2] === 'resume' ? ctx.jobs.resume(id) : ctx.jobs.runNow(id);
    return v ? ok(v) : bad('no such job', 404);
  });

  router.get(/^\/api\/jobs\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    const v = ctx.jobs.get(match[1]!);
    return v ? ok(v) : bad('no such job', 404);
  });

  router.patch(/^\/api\/jobs\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    const v = ctx.jobs.update(match[1]!, await json<{ priority?: P.JobPriority; repeatHours?: number | null }>());
    return v ? ok(v) : bad('no such job', 404);
  });

  router.delete(/^\/api\/jobs\/([\w-]+)$/, ({ match, ctx, ok, bad }) => (ctx.jobs.remove(match[1]!) ? ok({ ok: true }) : bad('no such job', 404)));

  // Catch-up (static /gaps and /report before /:id)
  router.get('/api/catch-up', ({ ctx, ok }) => ok({ holes: ctx.catchup.list(), gaps: ctx.catchup.gaps({ limit: 50 }) } satisfies P.CatchUpView));

  router.get('/api/catch-up/gaps', ({ url, ctx, ok, bad }) => {
    const scope = url.searchParams.get('scope');
    if (scope !== null && scope !== 'hub' && scope !== 'account') return bad('scope must be hub or account');
    const num = (k: string) => {
      const v = url.searchParams.get(k);
      if (v === null || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : NaN;
    };
    const limit = num('limit');
    const from = num('from');
    const to = num('to');
    if (Number.isNaN(limit) || Number.isNaN(from) || Number.isNaN(to)) return bad('limit, from and to must be numbers');
    const accountId = url.searchParams.get('accountId') || undefined;
    const includeOngoing = url.searchParams.get('ongoing') !== '0';
    return ok({
      gaps: ctx.catchup.gaps({
        ...(limit !== undefined ? { limit } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(scope ? { scope } : {}),
        ...(accountId ? { accountId } : {}),
        includeOngoing,
      }),
    } satisfies P.ObservationGapsView);
  });

  router.post('/api/catch-up/report', async ({ ctx, json, ok, bad }) => {
    try {
      return ok(ctx.catchup.reportFrom(await json<P.CatchUpReport>()));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return bad(String((e as Error)?.message ?? e));
    }
  });

  router.post(/^\/api\/catch-up\/([\w-]+)\/(stop|all)$/, ({ match, ctx, ok, bad }) => {
    const v = match[2] === 'stop' ? ctx.catchup.stopHole(match[1]!) : ctx.catchup.allChats(match[1]!);
    return v ? ok(v) : bad('no such hole', 404);
  });

  router.get(/^\/api\/catch-up\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    const v = ctx.catchup.get(match[1]!);
    return v ? ok(v) : bad('no such hole', 404);
  });

  router.delete(/^\/api\/catch-up\/([\w-]+)$/, ({ match, ctx, ok, bad }) => (ctx.catchup.remove(match[1]!) ? ok({ ok: true }) : bad('no such hole', 404)));

  // History gap fill
  router.post(/^\/api\/history-gaps\/([\w-]+)\/stop$/, ({ match, ctx, ok, bad }) => {
    if (!ctx.store.account(match[1]!)) return bad('no such account', 404);
    try {
      ctx.gapfill.stop(match[1]!);
      return ok(ctx.gapfill.status(match[1]!));
    } catch (e) {
      return bad(String((e as Error)?.message ?? e));
    }
  });

  router.get(/^\/api\/history-gaps\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    if (!ctx.store.account(match[1]!)) return bad('no such account', 404);
    try {
      return ok(ctx.gapfill.status(match[1]!));
    } catch (e) {
      return bad(String((e as Error)?.message ?? e));
    }
  });

  router.post(/^\/api\/history-gaps\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    if (!ctx.store.account(match[1]!)) return bad('no such account', 404);
    try {
      return ok(ctx.gapfill.start(match[1]!, { allChannels: !!(await json<{ allChannels?: boolean }>()).allChannels }));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return bad(String((e as Error)?.message ?? e));
    }
  });

  // Imports (static /stop before /:id)
  router.get('/api/imports', ({ ctx, ok }) => {
    try {
      return ok({ sources: ctx.imports.list() });
    } catch (e) {
      return importFail(e);
    }
  });

  router.post('/api/imports', async ({ ctx, json, ok, bad }) => {
    try {
      const b = await json<{ accountId?: string; name?: string; size?: number; files?: { path: string; size: number }[]; label?: string }>();
      const acc = b.accountId ? ctx.store.account(b.accountId) : null;
      if (!acc) return bad('no such account', 404);
      return ok(ctx.imports.create({ network: acc.network as P.Network, accountId: acc.id, name: b.name, size: b.size, files: Array.isArray(b.files) ? b.files : undefined, label: b.label }));
    } catch (e) {
      return importFail(e);
    }
  });

  router.post('/api/imports/stop', ({ ctx, ok }) => {
    try {
      ctx.importer.stop();
      return ok();
    } catch (e) {
      return importFail(e);
    }
  });

  router.put(/^\/api\/imports\/([\w.-]+)\/data$/, async ({ req, match, num, ctx, ok, bad }) => {
    try {
      if (Number(req.headers.get('content-length') ?? 0) > IMPORT_CHUNK) return bad('piece too large', 413);
      return ok(await ctx.imports.put(match[1]!, num('offset') ?? -1, req.body, num('file') ?? 0));
    } catch (e) {
      return importFail(e);
    }
  });

  router.get(/^\/api\/imports\/([\w.-]+)\/files$/, ({ match, ctx, ok }) => {
    try {
      return ok({ files: ctx.imports.uploadState(match[1]!) });
    } catch (e) {
      return importFail(e);
    }
  });

  router.post(/^\/api\/imports\/([\w.-]+)\/passphrase$/, async ({ match, ctx, json, ok }) => {
    try {
      return ok(ctx.imports.setPassphrase(match[1]!, String((await json<{ passphrase?: string }>()).passphrase ?? '')));
    } catch (e) {
      return importFail(e);
    }
  });

  router.post(/^\/api\/imports\/([\w.-]+)\/run$/, async ({ match, ctx, json, ok }) => {
    try {
      return ok(ctx.importer.start(match[1]!, { dryRun: !!(await json<{ dryRun?: boolean }>()).dryRun }));
    } catch (e) {
      return importFail(e);
    }
  });

  router.get(/^\/api\/imports\/([\w.-]+)\/conflicts$/, ({ match, num, ctx, ok, bad }) => {
    try {
      const v = ctx.imports.view(match[1]!);
      if (!v?.sha256) return bad('no such source', 404);
      return ok({ counts: ctx.store.importConflictCounts(v.sha256), items: ctx.store.importConflicts(v.sha256, Math.min(num('limit') ?? 50, 200), num('offset') ?? 0) });
    } catch (e) {
      return importFail(e);
    }
  });

  router.post(/^\/api\/imports\/([\w.-]+)\/conflicts$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      const v = ctx.imports.view(match[1]!);
      if (!v?.sha256) return bad('no such source', 404);
      const b = await json<{ messageId?: string; kind?: string; decision?: 'take-source' | 'ignore' | null }>();
      if (b.decision !== null && b.decision !== 'take-source' && b.decision !== 'ignore') return bad('decision is take-source, ignore or null');
      ctx.store.decideImportConflict(String(b.messageId), String(b.kind), v.sha256, b.decision);
      return ok();
    } catch (e) {
      return importFail(e);
    }
  });

  router.post(/^\/api\/imports\/([\w.-]+)\/undo$/, ({ match, ctx, ok, bad }) => {
    try {
      const v = ctx.imports.view(match[1]!);
      if (!v?.sha256) return bad('no such source', 404);
      if (ctx.importer.busy) return bad('an import is running', 409);
      const undone = ctx.store.undoImport(v.sha256);
      ctx.resync();
      return ok(undone);
    } catch (e) {
      return importFail(e);
    }
  });

  router.post(/^\/api\/imports\/([\w.-]+)\/check$/, ({ match, ctx, ok }) => {
    try {
      void ctx.imports.check(match[1]!);
      return ok(ctx.imports.view(match[1]!));
    } catch (e) {
      return importFail(e);
    }
  });

  router.get(/^\/api\/imports\/([\w.-]+)$/, ({ match, ctx, ok, bad }) => {
    try {
      const v = ctx.imports.view(match[1]!);
      return v ? ok(v) : bad('no such source', 404);
    } catch (e) {
      return importFail(e);
    }
  });

  router.patch(/^\/api\/imports\/([\w.-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      const b = await json<{ label?: string; accountId?: string | null }>();
      if (b.accountId && !ctx.store.account(b.accountId)) return bad('no such account', 404);
      const net = b.accountId ? (ctx.store.account(b.accountId)!.network as P.Network) : undefined;
      return ok(ctx.imports.patch(match[1]!, { label: b.label, accountId: b.accountId, network: net }));
    } catch (e) {
      return importFail(e);
    }
  });

  router.delete(/^\/api\/imports\/([\w.-]+)$/, ({ match, ctx, ok, bad }) => {
    try {
      if (ctx.importer.busy === match[1]!) return bad('it is being imported; stop that first', 409);
      ctx.imports.remove(match[1]!);
      return ok();
    } catch (e) {
      return importFail(e);
    }
  });

  // Retention & privacy
  router.get('/api/retention', ({ ctx, ok }) => ok(ctx.store.retention()));

  router.put('/api/retention', async ({ req, ctx, json, ok }) => {
    const s = ctx.store;
    const b = await json<Partial<P.RetentionSettings> & { confirm?: boolean; device?: string; showIn?: Record<string, 'shown' | 'hidden' | null> }>();
    const cur = s.retention();
    const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
    let sources = cur.sources;
    if (b.sources && typeof b.sources === 'object') {
      sources = {};
      for (const [k, v] of Object.entries(b.sources)) {
        if (!/^[\w-]{1,64}$/.test(k) || !v || typeof v !== 'object') continue;
        const o: Partial<P.KeepSettings> = {};
        for (const f of ['deleted', 'disappearing', 'edits', 'reactions', 'receipts'] as const) if (typeof v[f] === 'boolean') o[f] = v[f];
        if (Object.keys(o).length) sources[k] = o;
      }
    }
    const showIn = { ...cur.showIn };
    if (b.showIn && typeof b.showIn === 'object') {
      for (const [k, v] of Object.entries(b.showIn)) {
        if (!/^[\w-]{1,64}$/.test(k)) continue;
        if (v === 'shown' || v === 'hidden') showIn[k] = v;
        else if (v === null) delete showIn[k];
      }
    }
    const next: P.RetentionSettings = {
      deleted: bool(b.deleted, cur.deleted),
      disappearing: bool(b.disappearing, cur.disappearing),
      edits: bool(b.edits, cur.edits),
      reactions: bool(b.reactions, cur.reactions),
      receipts: bool(b.receipts, cur.receipts),
      changes: bool(b.changes, cur.changes),
      statuses: bool(b.statuses, cur.statuses),
      presence: bool(b.presence, cur.presence),
      members: bool(b.members, cur.members),
      voice: bool(b.voice, cur.voice ?? false),
      profiles: bool(b.profiles, cur.profiles ?? false),
      adversarial: bool(b.adversarial, cur.adversarial),
      show: b.show === 'hidden' ? 'hidden' : b.show === 'shown' || (b.show as unknown) === 'collapsed' ? 'shown' : cur.show,
      showIn,
      sources,
    };
    const off = RETENTION_GUARDED.filter((k) => cur[k] && !next[k]);
    const offBySource = Object.entries(cur.sources).some(([k, v]) => (['deleted', 'disappearing'] as const).some((f) => v[f] === true && next.sources[k]?.[f] !== true));
    if ((off.length || offBySource) && b.confirm !== true) {
      return Response.json({ error: `turning off ${off.length ? off.join(', ') : "a source's keeping"} needs confirm: true`, confirm: off }, { status: 409 });
    }
    const by = (typeof b.device === 'string' ? b.device : (req.headers.get('user-agent') ?? 'unknown')).slice(0, 160);
    s.setRetention(next, by);
    ctx.broadcast([{ t: 'retention', retention: s.retention() }]);
    if (cur.adversarial !== next.adversarial) ctx.resync();
    return ok(s.retention());
  });

  router.get('/api/retention/log', ({ ctx, ok }) => ok({ changes: ctx.store.retentionLog() }));
  router.get('/api/retention/kept', ({ ctx, ok }) => ok(ctx.store.keptKinds()));

  router.post('/api/retention/erase', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ what?: string }>();
    if (!(KEPT_KINDS as readonly string[]).includes(b.what as string)) return bad(`what: ${KEPT_KINDS.join(', ')}`);
    const n = ctx.store.eraseKept(b.what as P.KeptKind);
    ctx.resync();
    return ok({ erased: n });
  });

  router.get('/api/privacy', ({ ctx, ok }) => ok(ctx.store.privacy()));
  router.put('/api/privacy', async ({ ctx, json, ok, bad }) => {
    const b = await json<Partial<P.PrivacySettings>>();
    if (typeof b.shareTyping !== 'boolean') return bad('shareTyping: true or false');
    ctx.store.setPrivacy({ shareTyping: b.shareTyping });
    return ok(ctx.store.privacy());
  });

  // Usage, arrange, and click counts
  router.get('/api/usage', ({ ctx, ok }) => ok(ctx.usage.state()));
  router.post('/api/usage', async ({ ctx, json, ok }) => {
    const b = await json<{ batch?: string; deltas?: Partial<P.UsageDelta>[] }>();
    return ok({ applied: ctx.usage.apply(typeof b.batch === 'string' ? b.batch.slice(0, 64) : undefined, Array.isArray(b.deltas) ? b.deltas : []) });
  });
  router.delete('/api/usage', async ({ ctx, json, ok }) => {
    const b = await json<{ kind?: string; id?: string }>();
    ctx.usage.reset(b.kind && b.id ? { kind: b.kind, id: b.id } : undefined);
    return ok();
  });

  router.get('/api/arrange', ({ ctx, ok }) => ok(ctx.usage.state()));
  router.patch('/api/arrange', async ({ ctx, json, ok }) => {
    const arrange = ctx.usage.patchArrange(await json());
    ctx.broadcast([{ t: 'arrange', arrange }]);
    return ok(arrange);
  });
  router.post('/api/arrange', async ({ ctx, json, ok }) => {
    const b = await json<{ batch?: string; deltas?: Partial<P.UsageDelta>[] }>();
    return ok({ applied: ctx.usage.apply(typeof b.batch === 'string' ? b.batch.slice(0, 64) : undefined, Array.isArray(b.deltas) ? b.deltas : []) });
  });
  router.delete('/api/arrange', async ({ ctx, json, ok }) => {
    const b = await json<{ kind?: string; id?: string }>();
    ctx.usage.reset(b.kind && b.id ? { kind: b.kind, id: b.id } : undefined);
    return ok();
  });

  router.get('/api/usage/clicks', ({ url, num, ctx, ok }) => {
    const days = Math.min(Math.max(Math.floor(num('days') ?? 7) || 7, 1), 365);
    const by = url.searchParams.get('by');
    const limit = Math.min(Math.max(Math.floor(num('limit') ?? 200) || 200, 1), 1000);
    return ok(ctx.clicks.totals(days, by === 'device' || by === 'page' ? by : null, limit));
  });

  router.post('/api/usage/clicks', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ batch?: unknown; counts?: unknown }>(CLICK_BODY_MAX);
    if (!Array.isArray(b?.counts)) return bad('counts: a list');
    return ok({ applied: ctx.clicks.apply(typeof b.batch === 'string' ? b.batch.slice(0, 64) : undefined, b.counts) });
  });

  router.delete('/api/usage/clicks', ({ ctx, ok }) => {
    ctx.clicks.forget();
    return ok();
  });
}
