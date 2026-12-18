/**
 * Inbox, attention, For You, triage feedback/policy/factors, loudness scale, model scorecard, and activity log routes.
 */
import type * as P from '@dither-chat/protocol';
import { attentionReport } from '../attnreport.ts';
import { SAFE_HEADERS } from '../mediaheaders.ts';
import { HttpError, safeDecode, type Router } from '../router.ts';
import { selfIds } from '../scorecard.ts';
import { loudViewOf } from '../store.ts';
import type { HubRouteContext } from './context.ts';

function streamLines(lines: Generator<string, void, unknown>, name: string): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    pull(c) {
      let chunk = '';
      try {
        for (let i = 0; i < 500; i++) {
          const n = lines.next();
          if (n.done) {
            if (chunk) c.enqueue(enc.encode(chunk));
            return c.close();
          }
          chunk += n.value + '\n';
        }
        c.enqueue(enc.encode(chunk));
      } catch (e) {
        try {
          lines.return?.(undefined);
        } catch {}
        c.error(e);
      }
    },
    cancel() {
      try {
        lines.return?.(undefined);
      } catch {}
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson',
      ...SAFE_HEADERS,
      'content-disposition': `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.jsonl"`,
    },
  });
}

function loudError(e: unknown, bad: (msg: string, status?: number) => Response): Response {
  if (e instanceof HttpError) throw e;
  return bad((e as Error).message, 409);
}

export function registerTriageRoutes(router: Router<HubRouteContext>): void {
  router.get('/api/inbox', ({ num, ctx, ok }) => ok(ctx.store.inbox(num('since') ?? Date.now() - 7 * 86_400_000)));

  // Attention & hindsight routes (static paths registered before /api/attention/:id)
  router.get('/api/attention', ({ ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    return ok({ now: Date.now(), items: a.list() });
  });

  router.get('/api/attention/waiting', ({ ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    ctx.flush();
    return ok({ waiting: a.waiting || ctx.rescoringRules });
  });

  router.get('/api/attention/model', ({ ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    return ok((a.judge as { view?: () => unknown } | undefined)?.view?.() ?? { mode: 'off' });
  });

  router.get('/api/attention/needs-reply', ({ num, ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    return ok(a.needsCalibration(Date.now(), Math.min(365, Math.max(1, num('days') ?? 60))));
  });

  router.get('/api/attention/questions', ({ url, ctx, ok, bad }) => {
    if (!ctx.opts.attention) return bad('attention is off', 404);
    const cid = url.searchParams.get('conversation') || undefined;
    return ok({ questions: ctx.hindsight.listPending(cid), askThresholdMin: ctx.hindsight.askThresholdMin });
  });

  router.post(/^\/api\/attention\/questions\/([\w-]+)\/dismiss$/, ({ match, ctx, ok, bad }) => {
    if (!ctx.opts.attention) return bad('attention is off', 404);
    if (!ctx.hindsight.dismiss(match[1]!)) return bad('question not found', 404);
    return ok({ ok: true, askThresholdMin: ctx.hindsight.askThresholdMin });
  });

  router.post(/^\/api\/attention\/questions\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    if (!ctx.opts.attention) return bad('attention is off', 404);
    const b = await json<{ rating?: unknown }>();
    const ratings: P.HindsightRating[] = ['more', 'worth', 'less', 'waste', 'interrupt', 'fine_later'];
    if (!ratings.includes(b.rating as P.HindsightRating)) return bad(`Say rating: one of ${ratings.join(', ')}`);
    const res = ctx.hindsight.answer(match[1]!, b.rating as P.HindsightRating);
    return res ? ok(res) : bad('question not found', 404);
  });

  const resolveWorthPerson = (store: HubRouteContext['store'], id: string, explicit: string | null): string | null => {
    if (explicit) return explicit;
    if (!id.startsWith('mth_')) return null;
    try {
      const r = store.one<{ k: string | null; addr: string | null }>(
        `SELECT COALESCE(i.person_id, i.id) AS k, lower(m.from_addr) AS addr
         FROM mail_message m LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(m.from_addr)
         WHERE m.thread_id = ? AND m.addressed != 'self' AND m.from_addr IS NOT NULL
         ORDER BY m.received_at DESC LIMIT 1`,
        id,
      );
      return r?.k ?? (r?.addr ? `mail_sender:${r.addr}` : null);
    } catch {
      return null;
    }
  };

  router.get(/^\/api\/attention\/worth\/([\w-]+)$/, ({ match, url, ctx, ok, bad }) => {
    if (!ctx.opts.attention) return bad('attention is off', 404);
    const pk = resolveWorthPerson(ctx.store, match[1]!, url.searchParams.get('person') || null);
    return ok(ctx.hindsight.worthDetail(match[1]!, pk));
  });

  router.post(/^\/api\/attention\/worth\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    if (!ctx.opts.attention) return bad('attention is off', 404);
    const b = await json<{ rating?: unknown; person?: unknown; questionId?: unknown }>();
    const ratings = ['more', 'worth', 'less', 'waste'] as const;
    if (!ratings.includes(b.rating as (typeof ratings)[number])) return bad(`Say rating: one of ${ratings.join(', ')}`);
    const pk = resolveWorthPerson(ctx.store, match[1]!, typeof b.person === 'string' && b.person ? b.person : null);
    const qid = typeof b.questionId === 'string' && b.questionId ? b.questionId : undefined;
    return ok(ctx.hindsight.rateConversation(match[1]!, pk, b.rating as (typeof ratings)[number], Date.now(), qid));
  });

  router.get('/api/attention/report', ({ ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    const r = attentionReport(ctx.store.db, { owed: () => a.list(), self: () => selfIds(ctx.store.db), hindsight: ctx.hindsight });
    return ok(ctx.opts.loud && !ctx.opts.loud.prefs().drifting ? { ...r, drifting: null } : r);
  });

  router.post('/api/attention/rebuild', async ({ ctx, json, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    const b = await json<{ conversations?: string[] }>();
    a.invalidate(Array.isArray(b.conversations) ? b.conversations.filter((x) => typeof x === 'string') : undefined);
    return ok();
  });

  router.get(/^\/api\/attention\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    const a = ctx.opts.attention;
    if (!a) return bad('attention is off', 404);
    const x = a.explain(match[1]!);
    return x ? ok(x) : bad('not in the inbox', 404);
  });

  // For you
  router.get('/api/foryou', async ({ url, num, ctx, ok, bad }) => {
    const f = ctx.opts.foryou;
    if (!f) return bad('not found', 404);
    return ok(await f.page(url.searchParams.get('epoch') || null, num('from') ?? 0, num('limit') ?? 20));
  });

  router.get('/api/foryou/fresh', async ({ url, ctx, ok, bad }) => {
    const f = ctx.opts.foryou;
    if (!f) return bad('not found', 404);
    return ok(await f.fresh(url.searchParams.get('epoch') ?? ''));
  });

  router.get('/api/foryou/stats', ({ num, ctx, ok, bad }) => {
    const f = ctx.opts.foryou;
    if (!f) return bad('not found', 404);
    return ok(f.stats(num('since') ?? Date.now() - 7 * 86_400_000));
  });

  router.post('/api/foryou/events', async ({ ctx, json, ok, bad }) => {
    const f = ctx.opts.foryou;
    if (!f) return bad('not found', 404);
    const b = await json<{ events?: Partial<P.ForYouEvent>[] }>();
    return ok({ applied: f.events(Array.isArray(b.events) ? b.events : []) });
  });

  // Triage feedback, policy, factors, scorecard
  router.post(/^\/api\/messages\/([\w-]+)\/feedback$/, async ({ match, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json<{ alert?: unknown; less?: unknown; vote?: unknown }>();
    const marks: P.TriageMarks = {};
    if (typeof b.alert === 'boolean' || b.alert === null) marks.alert = b.alert;
    if (typeof b.less === 'boolean' || b.less === null) marks.less = b.less;
    if (b.alert === undefined && b.less === undefined && (b.vote === 'up' || b.vote === 'down')) {
      const was = s.one<{ decision: string }>('SELECT decision FROM triage WHERE message_id = ?', match[1]!)?.decision;
      if (b.vote === 'up') marks.alert = true;
      else if (was === 'push') marks.alert = false;
      else marks.less = true;
    }
    if (marks.alert === undefined && marks.less === undefined) return bad('Say alert: true, false or null, or less: true or false');
    if (!ctx.opts.votes) {
      s.triageMark(match[1]!, marks);
      return ok();
    }
    try {
      const r = ctx.opts.votes.mark(match[1]!, marks, undefined, { defer: true });
      ctx.opts.loud?.fromMark(match[1]!, marks, undefined, { defer: true });
      ctx.hindsight.refit();
      ctx.flush();
      return ok(r);
    } catch (e) {
      return bad((e as Error).message, 409);
    }
  });

  router.get('/api/triage/policy', async ({ ctx, ok, bad }) => {
    if (!ctx.opts.votes) return bad('No triage here', 404);
    await ctx.opts.votes.previewReady();
    return ok(ctx.opts.votes.view());
  });

  router.post('/api/triage/policy/relearn', async ({ ctx, ok, bad }) => {
    if (!ctx.opts.votes) return bad('not found', 404);
    await ctx.opts.votes.learnAsync('you asked');
    return ok(ctx.opts.votes.view());
  });

  router.post(/^\/api\/triage\/factors\/([^/]+)$/, async ({ match, ctx, json, ok, bad }) => {
    if (!ctx.opts.votes) return bad('not found', 404);
    const b = await json<{ rejected?: boolean }>();
    if (typeof b.rejected !== 'boolean') return bad('Say rejected: true or false');
    await ctx.opts.votes.forgetAsync(safeDecode(match[1]!), b.rejected);
    return ok(ctx.opts.votes.view());
  });

  router.get('/api/model/scores', ({ url, ctx, ok, bad }) => {
    if (!ctx.opts.scorecard) return bad('No scorecard here', 404);
    const days = Math.max(1, Math.min(400, Math.floor(Number(url.searchParams.get('days') ?? 60)) || 60));
    return ok(ctx.opts.scorecard.view(days));
  });

  // Loudness scale (static paths before parameterized /api/loudness/feed/:id)
  router.get('/api/loudness/state', ({ ctx, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      return ok(L.view());
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.put('/api/loudness/prefs', async ({ ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      L.setPrefs(await json<Partial<P.AttentionPrefs>>());
      return ok(L.view());
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.get('/api/loudness/feed/count', ({ ctx, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      L.feed.fill(L.prefs());
      return ok({ pending: L.feed.pendingCount() });
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.get('/api/loudness/feed', ({ ctx, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      return ok(L.feed.view(L.prefs()));
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post(/^\/api\/loudness\/feed\/([\w-]+)\/parts$/, async ({ match, ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<{ parts?: unknown }>();
      if (!Array.isArray(b.parts)) return bad('Say parts: a list');
      return ok(await L.feedPartsAsync(match[1]!, b.parts as P.CalPart[]));
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post(/^\/api\/loudness\/feed\/([\w-]+)\/settle$/, async ({ match, ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<{ settle?: unknown }>();
      if (b.settle !== 'keep' && b.settle !== 'once' && b.settle !== 'undo') return bad('Say settle: keep, once or undo');
      L.feedSettle(match[1]!, b.settle, undefined, { defer: true });
      ctx.flush();
      return ok();
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post(/^\/api\/loudness\/feed\/([\w-]+)\/skip$/, async ({ match, ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<{ skip?: unknown }>();
      L.feed.skip(match[1]!, b.skip !== false);
      return ok();
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post(/^\/api\/loudness\/feed\/([\w-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<{ answer?: unknown }>();
      const r = await L.feedAnswerAsync(match[1]!, b.answer as P.CalAnswer);
      ctx.flush();
      return ok(r);
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post('/api/loudness/vote', async ({ ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    const { messageId, vote } = await json<{ messageId?: unknown; vote?: unknown }>();
    if (typeof messageId !== 'string' || (vote !== 'up' && vote !== 'down' && vote !== null)) return bad('Expected a message and up, down or null');
    try {
      const result = L.vote(messageId, vote);
      ctx.hindsight.refit();
      ctx.flush();
      return ok(result);
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post('/api/loudness/answers', async ({ ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<Partial<P.AttnAnswerBody>>();
      const answers: P.AttnAnswer[] = ['worth', 'could_wait', 'shouldnt', 'sooner', 'fine', 'louder', 'quieter'];
      const sources: P.AttnSource[] = ['sheet', 'notification', 'followup'];
      if (typeof b.messageId !== 'string' || !answers.includes(b.answer as P.AttnAnswer)) return bad(`Say messageId and answer: one of ${answers.join(', ')}`);
      const r = L.answer(
        {
          messageId: b.messageId,
          answer: b.answer as P.AttnAnswer,
          source: sources.includes(b.source as P.AttnSource) ? (b.source as P.AttnSource) : 'sheet',
          ...(b.scope === 'person' || b.scope === 'chat' ? { scope: b.scope } : {}),
        },
        undefined,
        { defer: true },
      );
      ctx.hindsight.refit();
      ctx.flush();
      return ok(r);
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post('/api/loudness/why', async ({ ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<Partial<P.WhyBody>>();
      if (typeof b.answerId !== 'string') return bad('Say answerId');
      const result = await L.why(
        {
          answerId: b.answerId,
          ...(typeof b.reason === 'string' ? { reason: b.reason as P.WhyReason } : {}),
          ...(typeof b.wait === 'string' ? { wait: b.wait as P.WhyWait } : {}),
          ...(typeof b.text === 'string' ? { text: b.text } : {}),
          ...(typeof b.until === 'number' ? { until: b.until } : {}),
        },
        undefined,
        { defer: true },
      );
      ctx.hindsight.refit();
      return ok(result);
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.post('/api/loudness/forget', async ({ ctx, json, ok, bad }) => {
    const L = ctx.opts.loud;
    if (!L) return bad('No loudness here', 404);
    try {
      const b = await json<{ key?: unknown; rejected?: unknown }>();
      if (typeof b.key !== 'string' || typeof b.rejected !== 'boolean') return bad('Say key and rejected: true or false');
      await L.forgetAsync(b.key, b.rejected);
      return ok(L.view());
    } catch (e) {
      return loudError(e, bad);
    }
  });

  router.get(/^\/api\/messages\/([\w-]+)\/loudness$/, ({ match, ctx, ok, bad }) => {
    if (!ctx.opts.loud) return bad('No loudness here', 404);
    const id = match[1]!;
    const raw =
      (id.startsWith('mml_')
        ? ctx.store.one<{ loud_view: string | null }>('SELECT loud_view FROM mail_triage WHERE message_id = ?', id)
        : id.startsWith('ntc_')
          ? ctx.store.one<{ loud_view: string | null }>('SELECT loud_view FROM notice WHERE id = ?', id)
          : ctx.store.one<{ loud_view: string | null }>('SELECT loud_view FROM triage WHERE message_id = ?', id))?.loud_view;
    return ok(raw ? loudViewOf(raw) : null);
  });

  // Activity log
  router.get('/api/activity', ({ ctx, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    return ok(a.info());
  });

  router.delete('/api/activity', ({ ctx, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    a.clear();
    return ok(a.info());
  });

  router.put('/api/activity/settings', async ({ ctx, json, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    return ok({ settings: a.setSettings(await json<Partial<P.ActivitySettings>>()) });
  });

  router.post('/api/activity/visits', async ({ ctx, json, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    const b = await json<{ visits?: Partial<P.VisitRecord>[] }>();
    return ok({ applied: a.visits(Array.isArray(b.visits) ? b.visits : []), enabled: a.enabled });
  });

  router.post('/api/activity/actions', async ({ ctx, json, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    const b = await json<{ actions?: Partial<P.InboxAction>[] }>();
    return ok({ applied: a.actions(Array.isArray(b.actions) ? b.actions : []), enabled: a.enabled });
  });

  router.post('/api/activity/notifications', async ({ ctx, json, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    const b = await json<{ events?: Partial<P.NotificationEvent>[] }>();
    const events = Array.isArray(b.events) ? b.events : [];
    const applied = a.events(events);
    const swiped = applied ? a.conversationsOf(events.filter((e) => e?.event === 'dismissed').map((e) => e.id)) : [];
    const scores = swiped.length ? (ctx.opts.attention?.sync(swiped) ?? []) : [];
    if (scores.length) ctx.broadcast(scores);
    return ok({ applied, enabled: a.enabled });
  });

  router.get('/api/activity/features', ({ url, ctx, ok, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    const cid = url.searchParams.get('conversation');
    return ok(cid ? a.features(cid) : { places: a.top(Number(url.searchParams.get('limit')) || 10) });
  });

  router.get('/api/activity/export', ({ ctx, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    return streamLines(a.exportLog(), 'dither-activity');
  });

  router.get('/api/activity/examples', ({ ctx, bad }) => {
    const a = ctx.opts.activity;
    if (!a) return bad('the activity log is not available', 404);
    return streamLines(a.examples(), 'dither-triage-examples');
  });
}
