/**
 * System, session, account, device, push, and notification rule routes.
 */
import { route } from './contract.ts';
import { readPosition } from '../readposition.ts';
import type * as P from '@dither-chat/protocol';
import { CALENDAR_URL_DEFAULT, NETWORK_META, NETWORKS, RULE_LEVELS, calendarAccountUrl, http } from '@dither-chat/protocol';
import { ASK_LEVEL, isChatKind } from '../accounts-manager.ts';
import { clientIp, COOKIE, fileTicket, sessionCookie } from '../auth.ts';
import { BootstrapCalledOff } from '../bootstrap-thread.ts';
import { markCalendarAdded } from '../calendar-account.ts';
import { jsonBytesResponse } from '../compress.ts';
import { Devices } from '../devices.ts';
import { SAFE_HEADERS } from '../mediaheaders.ts';
import type { Router } from '../router.ts';
import { ACCOUNT_COLORS } from '../store.ts';
import { syncResponse } from '../sync.ts';
import type { Auth, Who } from '../auth.ts';
import type { BootstrapThread } from '../bootstrap-thread.ts';
import type { Calls } from '../calls.ts';
import type { RouteHelpers, ServerOpts } from './core.ts';

export interface AccountsRouteContext extends Pick<RouteHelpers, 'store' | 'sup' | 'matches' | 'queue' | 'flush' | 'broadcast'> {
  readonly opts: Pick<ServerOpts, 'attention' | 'calendar' | 'devices' | 'mail' | 'manager' | 'notices' | 'onDemoReset' | 'open' | 'push' | 'readTs' | 'secret'>;
  readonly me: Who | null;
  readonly ip: string;
  readonly auth: Auth;
  readonly boot: string;
  readonly build: string | undefined;
  readonly calls: Calls;
  readonly bootstrapThread: BootstrapThread;
  syncContext(): Parameters<typeof syncResponse>[0];
  sameOriginOpen(req: Request): boolean;
  sameOrigin(req: Request): boolean;
  validAdapterName(a: unknown): a is string;
  swapWeb(req: Request, me: Who | null): Promise<Response>;
  clientError(req: Request, ip: string): Promise<Response>;
  daveCurrent(): Response;
  callSounds(): Response;
}

export function registerAccountRoutes<C extends AccountsRouteContext>(router: Router<C>): void {
  // Health, bootstrap, sync, plans, demo reset, sessions, web swap, ticket, errors, calls/voice metadata.
  router.on(['GET', 'HEAD'], '/api/health', ({ ctx, ok }) =>
    ok({
      ok: true,
      now: Date.now(),
      gapRestarts: ctx.sup.gapRestartsWaiting?.() ?? 0,
      droppedTargets: ctx.store.droppedTargets(),
      onlineAccounts: ctx.store.accounts().filter((a) => a.status === 'online').length,
    }),
  );

  router.post('/api/demo/reset', async ({ ctx, ok, bad }) => {
    if (!ctx.opts.onDemoReset) return bad('demo is not enabled', 404);
    await ctx.opts.onDemoReset();
    await ctx.matches.forget();
    ctx.flush();
    ctx.broadcast([{ t: 'resync' }]);
    return ok();
  });

  router.get('/api/bootstrap', async ({ req, url, ctx }) => {
    if (req.signal?.aborted) return new Response(null, { status: 499 });
    const edgesInConversations = url.searchParams.get('edges') === 'spaces';
    ctx.flush();
    let base;
    try {
      base = await ctx.bootstrapThread.run({ edgesInConversations }, { signal: req.signal });
    } catch (e) {
      if (e instanceof BootstrapCalledOff) return new Response(null, { status: 499 });
      throw e;
    }
    if (req.signal?.aborted) return new Response(null, { status: 499 });
    const s = ctx.store;
    const attention = ctx.opts.attention;
    const scores = attention && attention.hasScores ? attention.list() : undefined;
    // A full rescore gives every row the same time. Keep individual times for subsequent live changes.
    const attentionAt = scores?.[0]?.at;
    const calendar = ctx.opts.calendar?.link();
    const overlay = {
      accounts: s.accounts().map((a) => s.accountView(a)),
      categoryProvider: s.categoryProvider,
      ...(s.accountsManager ? { accountsManager: s.accountsManager } : {}),
      presence: s.presenceNow.list(),
      now: Date.now(),
      ...(scores ? { attentionAt, attention: scores.map(({ at, ...row }) => at === attentionAt ? row : { ...row, at }) } : {}),
      devices: ctx.opts.devices?.list(),
      ...(ctx.opts.mail ? { mail: ctx.opts.mail.bootstrap() } : {}),
      sends: (({ t: _, ...q }) => q)(ctx.queue.event()),
      ...(calendar ? { calendar: calendar.view() } : {}),
      ...(ctx.opts.notices ? { notices: ctx.opts.notices.boot() } : {}),
      sync: base.sync ?? s.journal.position(),
      boot: ctx.boot,
      ...(ctx.build ? { build: ctx.build } : {}),
    };
    const tail = Buffer.from(JSON.stringify(overlay).slice(1), 'utf8');
    const out = new Uint8Array(new ArrayBuffer(base.prefix.byteLength + 1 + tail.byteLength));
    out.set(base.prefix, 0);
    out[base.prefix.byteLength] = 0x2c; // ','
    out.set(tail, base.prefix.byteLength + 1);
    return jsonBytesResponse(out);
  });

  router.get('/api/plans', ({ ctx, ok, bad }) => {
    const link = ctx.opts.calendar?.link();
    return link ? ok(link.plansView() satisfies P.PlansView) : bad('calendar is off on this hub', 404);
  });

  router.post('/api/sync', async ({ ctx, json, ok }) => {
    const b = await json<P.SyncRequest>();
    ctx.flush();
    return ok(syncResponse(ctx.syncContext(), b));
  });

  router.get('/api/calls', ({ ctx, ok }) => ok(ctx.calls.stats()));
  router.post('/api/calls/leave', async ({ ctx, json, ok, bad }) => {
    const body = await json<{ key?: unknown }>();
    if (typeof body?.key !== 'string' || !body.key) return bad('Missing call key');
    return ok({ left: ctx.calls.leaveOwned(body.key) });
  });
  router.get('/api/voice/dave', ({ ctx }) => ctx.daveCurrent());
  router.get('/api/voice/sounds', ({ ctx }) => ctx.callSounds());

  router.post('/api/web', ({ req, ctx }) => ctx.swapWeb(req, ctx.me));
  router.post('/api/errors', ({ req, ctx }) => ctx.clientError(req, clientIp(req, ctx.ip)));

  router.post('/api/ticket', async ({ url, ctx, json, ok, bad }) => {
    const b = await json<{ url?: unknown }>();
    let u: URL;
    try {
      u = new URL(typeof b.url === 'string' ? b.url : '', url);
    } catch {
      return bad('Send { url } of a /media or /emoji link', 400);
    }
    if (!/^\/(media|emoji)\/[^/]/.test(u.pathname)) return bad('Only /media and /emoji links', 400);
    u.searchParams.set('ticket', fileTicket(ctx.opts.secret, u.pathname));
    return ok({ url: u.pathname + u.search });
  });

  // Sessions
  router.post('/api/sessions', ({ req, ctx, ok, bad }) => {
    if (ctx.me?.kind !== 'token') return bad('the service token only', 403);
    const s = ctx.auth.create('', req.headers.get('user-agent'));
    return s
      ? ok({ cookie: sessionCookie(s.token, s.maxAge, false), name: COOKIE, value: s.token }, 200, { 'cache-control': 'no-store' })
      : bad('no password is set', 409);
  });

  route(router, http.sessions, ({ ctx, ok }) => {
    const current = ctx.me?.kind === 'session' ? ctx.me.id : null;
    return ok({ sessions: ctx.auth.list(current) }, 200, { 'cache-control': 'no-store' });
  });

  route(router, http.revokeSessions, ({ query, ctx, ok }) => {
    const current = ctx.me?.kind === 'session' ? ctx.me.id : null;
    return ok({ revoked: ctx.auth.revokeAll(query.others === '1' ? current : null) });
  });

  route(router, http.revokeSession, ({ params, ctx, ok, bad }) =>
    ctx.auth.revoke(params.id) ? ok({ revoked: 1 }) : bad('no such session', 404),
  );

  // Per-device notification rules (docs/devices.md).
  route(router, http.devices, ({ ctx, ok, bad }) => {
    const d = ctx.opts.devices;
    if (!d) return bad('per-device rules are not available', 404);
    return ok({ devices: d.list() });
  });

  route(router, http.hello, async ({ ctx, json, ok, bad }) => {
    const d = ctx.opts.devices;
    if (!d) return bad('per-device rules are not available', 404);
    const b = await json();
    if (!Devices.validId(b.id)) return bad('which device?');
    d.hello(b.id, typeof b.label === 'string' ? b.label : '', typeof b.endpoint === 'string' ? b.endpoint : null, Date.now(), b.clears === true, b.refreshes === true);
    return ok({ ok: true });
  });

  route(router, http.deviceRule, async ({ ctx, json, ok, bad }) => {
    const d = ctx.opts.devices;
    if (!d) return bad('per-device rules are not available', 404);
    const b = await json();
    if (!Devices.validId(b.device) || typeof b.target !== 'string' || !b.target) return bad('which device and place?');
    const err = d.setRule(b.device, b.scope, b.target, b.level ?? null);
    return err ? bad(err) : ok({ ok: true });
  });

  route(router, http.forgetDevice, async ({ ctx, json, ok, bad }) => {
    const d = ctx.opts.devices;
    if (!d) return bad('per-device rules are not available', 404);
    const b = await json();
    if (!Devices.validId(b.id)) return bad('which device?');
    d.forget(b.id);
    return ok({ ok: true });
  });

  // Push notifications
  router.get('/api/push', ({ ctx, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    return ok({ publicKey: push.publicKey, devices: push.devices(), servers: push.servers(), pending: push.pendingList(), topic: push.topicView() } satisfies P.PushInfo);
  });

  router.post('/api/push/subscribe', async ({ ctx, json, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    const b = await json<{ subscription: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }; label?: string; clears?: boolean; oldEndpoint?: string }>();
    const sub = b.subscription;
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return bad('that is not a push subscription');
    const id = push.subscribe({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth }, b.label, b.clears === true, typeof b.oldEndpoint === 'string' ? b.oldEndpoint : undefined);
    if (id) {
      ctx.opts.devices?.touch();
      return ok({ id });
    }
    const p = push.pendingFor(sub.endpoint);
    if (!p) return bad('the hub cannot send to that push endpoint');
    const how = p.http ? `type ${p.origin} under Settings → Notifications → Push servers` : `open Settings → Notifications and tap Allow`;
    return Response.json({ error: `the hub does not send through ${p.origin} yet: ${how}`, server: p.origin, http: p.http }, { status: 403 });
  });

  router.on(['POST', 'DELETE'], '/api/push/servers', async ({ req, method, ctx, json, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    if (!req.headers.get('origin') || !(ctx.opts.open ? ctx.sameOriginOpen(req) : ctx.sameOrigin(req))) {
      return bad('push servers are allowed from the app itself', 403);
    }
    const b = await json<{ origin?: string; typed?: boolean; allowPrivate?: boolean; dismiss?: boolean }>();
    if (typeof b.origin !== 'string' || !b.origin) return bad('which server?');
    if (method === 'DELETE' && b.dismiss) return (push.dismiss(b.origin), ok());
    if (method === 'DELETE') {
      const r = push.revoke(b.origin);
      return r.ok ? ok(r) : bad(r.error!);
    }
    const r = await push.approve(b.origin, { typed: !!b.typed, allowPrivate: !!b.allowPrivate });
    return r.ok ? ok(r) : Response.json(r, { status: r.confirm ? 409 : 400 });
  });

  router.post('/api/push/arrived', async ({ ctx, json, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    const b = await json<{ id?: string }>();
    if (typeof b.id === 'string') push.arrived(b.id);
    return ok();
  });

  router.get('/api/push/still-unread', ({ url, ctx, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    const tag = url.searchParams.get('tag') ?? '';
    const ts = Number(url.searchParams.get('ts'));
    if (!tag || !Number.isFinite(ts)) return bad('tag and ts are required');
    const readAt = ctx.opts.readTs
      ? ctx.opts.readTs(tag)
      : readPosition(ctx.store, tag).read;
    return ok({ unread: readAt < ts });
  });

  router.post('/api/push/unsubscribe', async ({ ctx, json, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    const b = await json<{ id?: string; endpoint?: string }>();
    push.remove(b);
    ctx.opts.devices?.touch();
    return ok();
  });

  router.post('/api/push/test', async ({ ctx, json, ok, bad }) => {
    const push = ctx.opts.push;
    if (!push) return bad('push is not available', 404);
    const b = await json<{ id?: string; endpoint?: string }>();
    return ok(await push.test(b));
  });

  // Notification rules
  route(router, http.rule, async ({ ctx, json, ok, bad }) => {
    const b = await json();
    if (b.level != null && !(RULE_LEVELS as readonly string[]).includes(b.level)) {
      return bad('A rule is all (always alert), digest (list only) or none (mute); null for automatic');
    }
    if ((b.scope === 'person' || b.scope === 'keyword') && b.level != null && b.level !== 'all') {
      return bad('A person or a keyword can only be set to always alert (all); null takes the rule away');
    }
    ctx.store.setRule(b.scope, b.target ?? null, b.level ?? null);
    return ok({ ok: true });
  });

  // Accounts and dither-accounts manager routes
  route(router, http.kinds, async ({ ctx, ok }) => {
    const mgr = ctx.opts.manager;
    return ok({ kinds: (await mgr?.kinds().catch(() => null)) ?? null, url: ctx.store.accountsManager?.url ?? null } satisfies P.KindsPage);
  });

  route(router, http.askKind, async ({ params, ctx, ok, bad }) => {
    const mgr = ctx.opts.manager;
    if (!mgr) return bad('This hub has no dither-accounts', 409);
    try {
      await mgr.askKind(params.kind);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 502);
    }
    return ok({ ok: true });
  });

  route(router, http.managed, async ({ ctx, json, ok, bad }) => {
    const mgr = ctx.opts.manager;
    if (!mgr) return bad('This hub has no dither-accounts', 409);
    const b = await json();
    if (typeof b.kind !== 'string' || !/^[\w.-]{1,40}$/.test(b.kind)) return bad('kind is a kind name');
    if (isChatKind(b.kind)) return bad('Chat accounts are added with POST /api/accounts');
    const form: Record<string, string> = {};
    if (b.form && typeof b.form === 'object' && !Array.isArray(b.form)) {
      for (const [k, v] of Object.entries(b.form).slice(0, 50)) {
        if (typeof v === 'string' && /^[\w.-]{1,40}$/.test(k)) form[k] = v.slice(0, 4000);
      }
    }
    try {
      const id = await mgr.create(b.kind, typeof b.label === 'string' ? b.label.trim().slice(0, 200) : '', form);
      return ok({ id });
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 502);
    }
  });

  route(router, http.askAccount, async ({ params, ctx, json, ok, bad }) => {
    const mgr = ctx.opts.manager;
    if (!mgr) return bad('This hub has no dither-accounts', 409);
    const b = await json();
    if (typeof b.interface !== 'string' || !ASK_LEVEL[b.interface]) return bad(`interface is one of ${Object.keys(ASK_LEVEL).join(', ')}`);
    try {
      await mgr.ask(params.id, b.interface);
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 502);
    }
    return ok({ ok: true });
  });

  route(router, http.addAccount, async ({ ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json();
    if (!NETWORKS.includes(b.network)) return bad('unknown network');
    if (b.adapter !== undefined && !ctx.validAdapterName(b.adapter)) return bad('unknown adapter');
    if (s.accounts().some((a) => a.demo)) return bad('This is a demo hub. Real accounts go on a hub with its own data dir, started without --demo.');
    if (b.network === 'calendar') {
      if (!ctx.opts.calendar) return bad('This hub has no calendar accounts', 409);
      if (s.accounts().some((a) => a.network === 'calendar')) return bad('There is a calendar account already. Remove it first to use another calendar.', 409);
      const given = (b.config as { url?: unknown } | null)?.url;
      const url = given === undefined || given === '' ? CALENDAR_URL_DEFAULT : calendarAccountUrl(b.config);
      if (!url) return bad("The calendar's address is an http(s) URL, like http://127.0.0.1:8470");
      b.config = { url };
      b.adapter = 'calendar';
    }
    const used = new Set(s.accounts().map((a) => a.color));
    const color = b.color ?? ACCOUNT_COLORS.find((c) => !used.has(c)) ?? ACCOUNT_COLORS[0];
    const acc = s.createAccount({ network: b.network, label: b.label?.trim() || NETWORK_META[b.network].name, color, adapter: b.adapter ?? b.network, config: b.config });
    if (b.network === 'calendar') markCalendarAdded(s);
    if (ctx.sup.created) {
      try {
        await ctx.sup.created(acc, b.secret ?? {});
      } catch (e) {
        s.deleteAccount(acc.id);
        ctx.flush();
        return bad((e as Error).message, (e as { status?: number }).status ?? 502);
      }
    } else {
      ctx.sup.writeSecret(acc.id, b.secret ?? {});
      ctx.sup.start(acc.id);
    }
    ctx.opts.calendar?.sync();
    return ok(s.accountView(acc));
  });

  route(router, http.removeAccount, async ({ params, query, ctx, ok, bad }) => {
    const id = params.id;
    const s = ctx.store;
    const mgr = ctx.opts.manager;
    if (!s.account(id) && mgr?.managedOnly(id)) {
      try {
        await mgr.remove(id, query.purge === '1');
        return ok({ ok: true });
      } catch (e) {
        return bad((e as Error).message, (e as { status?: number }).status ?? 502);
      }
    }
    const acc = s.account(id);
    if (!acc) return bad('no such account', 404);
    await ctx.sup.stop(acc.id);
    await ctx.sup.forget?.(acc.id, query.purge === '1');
    s.deleteAccount(acc.id);
    ctx.opts.calendar?.sync();
    ctx.flush();
    return ok({ ok: true });
  });

  route(router, http.editAccount, async ({ params, ctx, json, ok, bad }) => {
    const id = params.id;
    const s = ctx.store;
    const mgr = ctx.opts.manager;
    if (!s.account(id) && mgr?.managedOnly(id)) {
      try {
        const b = await json();
        if (typeof b.enabled !== 'boolean') return bad('Only enabled can change here; rename it on dither-accounts’ page');
        await mgr.setEnabled(id, b.enabled);
        return ok({ ok: true });
      } catch (e) {
        return bad((e as Error).message, (e as { status?: number }).status ?? 502);
      }
    }
    const acc = s.account(id);
    if (!acc) return bad('no such account', 404);
    const b = await json();
    s.updateAccount(acc.id, {
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(b.color !== undefined ? { color: b.color } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled ? 1 : 0 } : {}),
    });
    if (b.label !== undefined) await ctx.sup.renamed?.(acc.id, b.label);
    if (b.enabled === false) {
      await ctx.sup.stop(acc.id);
      s.updateAccount(acc.id, { status: 'disabled' });
    } else if (b.enabled === true) ctx.sup.start(acc.id);
    if (b.enabled !== undefined) ctx.opts.calendar?.sync();
    return ok({ ok: true });
  });

  route(router, http.accountAction, async ({ params, ctx, json, ok, bad }) => {
    const id = params.id;
    const s = ctx.store;
    const mgr = ctx.opts.manager;
    if (!s.account(id) && mgr?.managedOnly(id)) {
      try {
        const b = await json();
        if (b.action !== 'restart') return bad('Only restart, for an account with no chats here');
        await mgr.restart(id);
        return ok({ ok: true });
      } catch (e) {
        return bad((e as Error).message, (e as { status?: number }).status ?? 502);
      }
    }
    const b = await json();
    if (b.action === 'restart') {
      await ctx.sup.restart(id);
      return ok({ ok: true });
    }
    const r = await ctx.sup.command(id, { t: 'action', action: b.action, args: b.args }, 60_000);
    return ok({ ok: true, result: r });
  });

  router.get(/^\/api\/accounts\/([\w-]+)\/log$/, async ({ match, ctx, bad }) => {
    const id = match[1]!;
    const s = ctx.store;
    const mgr = ctx.opts.manager;
    if (!s.account(id) && mgr?.managedOnly(id)) {
      try {
        const text = await mgr.log(id).catch((e: Error) => `(the log is not available: ${e.message})`);
        return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', ...SAFE_HEADERS } });
      } catch (e) {
        return bad((e as Error).message, (e as { status?: number }).status ?? 502);
      }
    }
    const text = (await ctx.sup.log?.(id).catch((e: Error) => `(the log is not available: ${e.message})`)) ?? '';
    return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', ...SAFE_HEADERS } });
  });
}
