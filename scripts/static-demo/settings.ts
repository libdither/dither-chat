import { http } from '@dither-chat/protocol';
import { jsonRes, type DemoStore } from './store.ts';
import type { ApiRequest } from './types.ts';

export async function settingsRoutes(state: DemoStore, { u, path, method, readBody }: ApiRequest): Promise<Response | undefined> {
  const { getExtras, getBootstrap, handleSend, handleUploadStart, uploads, uploadView, emitEvents } = state;
  let m: RegExpMatchArray | null;

  // --- Extras (attention, foryou, notices, matches, calls, surfaces, settings, etc.) ---
  const extras = await getExtras();
  if (path === '/api/attention/waiting' && method === 'GET') return jsonRes({ waiting: false });
  if (path === '/api/attention' && method === 'GET') return jsonRes(extras?.attention ?? { now: Date.now(), items: [] });
  if (path === '/api/attention/model' && method === 'GET') return jsonRes(extras?.attentionModel ?? { mode: 'off' });
  if (path === http.report.path && method === http.report.method) return jsonRes(extras?.attentionReport ?? {});
  if (path === http.needsReply.path && method === http.needsReply.method) return jsonRes(extras?.attentionNeedsReply ?? { days: [], bins: [] });
  if ((m = path.match(/^\/api\/attention\/([^/]+)$/)) && method === 'GET') {
    const cid = decodeURIComponent(m[1]);
    return jsonRes(extras?.attentionExplain?.[cid] ?? { conversationId: cid, reasons: [] });
  }
  if (path === '/api/foryou' && method === 'GET') return jsonRes(extras?.foryou ?? { epoch: 'demo', items: [], hasMore: false, identities: [] });
  if (path === '/api/foryou/fresh' && method === 'GET') return jsonRes(extras?.foryouFresh ?? { added: 0 });
  if (path === '/api/foryou/stats' && method === 'GET') return jsonRes(extras?.foryouStats ?? {});
  if (path === '/api/notices' && method === 'GET') return jsonRes(extras?.notices ?? { groups: [], items: [], unread: 0 });
  if (path === '/api/matches' && method === 'GET') return jsonRes(extras?.matches ?? { suggestions: [], clusters: [], identities: [], persons: [] });
  if (path === '/api/matches/pictures' && method === 'GET') return jsonRes(extras?.matchesPictures ?? { pictures: [] });
  if (path === '/api/calls' && method === 'GET') return jsonRes(extras?.calls ?? {});
  if (path === '/api/calls/ringing' && method === 'GET') return jsonRes(extras?.callsRinging ?? { calls: [] });
  if (path === '/api/voice' && method === 'GET') return jsonRes(extras?.voice ?? { channels: [] });
  if (path === '/api/surfaces' && method === 'GET') return jsonRes(extras?.surfaces ?? { channels: [], surfaces: [] });
  if (path === '/api/plans' && method === 'GET') return jsonRes({ plans: [] });
  if (path === '/api/retention') {
    if (method === 'PUT' && extras) {
      extras.retention = { ...(extras.retention as any), ...(await readBody()) };
      queueMicrotask(() => emitEvents([{ t: 'retention', retention: extras.retention }]));
    }
    return jsonRes(extras?.retention ?? {});
  }
  if (path === '/api/retention/log' && method === 'GET') return jsonRes(extras?.retentionLog ?? { changes: [] });
  if (path === '/api/retention/kept' && method === 'GET') return jsonRes(extras?.retentionKept ?? {});
  if (path === '/api/activity' && method === 'GET') return jsonRes(extras?.activity ?? { enabled: false });
  if (path === '/api/activity/features' && method === 'GET') return jsonRes({ places: [] });
  if (path === '/api/voice/sounds' && method === 'GET') return jsonRes(extras?.voiceSounds ?? { sounds: [] });
  if (path === '/api/requests' && method === 'GET') return jsonRes(extras?.requests ?? { requests: [] });
  if (path === '/api/translate/settings') {
    if (method === 'PUT' && extras) {
      const patch = await readBody();
      const cur = (extras.translateSettings as any) ?? { settings: {}, networks: [] };
      if (cur && typeof cur === 'object' && 'settings' in cur) {
        extras.translateSettings = { ...cur, settings: { ...(cur.settings ?? {}), ...patch } };
      } else {
        extras.translateSettings = { ...cur, ...patch };
      }
    }
    return jsonRes(extras?.translateSettings ?? { settings: { enabled: false }, networks: [] });
  }
  if (path === '/api/privacy') {
    if (method === 'PUT' && extras) extras.privacy = { ...(extras.privacy as any), ...(await readBody()) };
    return jsonRes(extras?.privacy ?? { shareTyping: false });
  }
  if (path === '/api/send-settings') {
    if (method === 'PUT' && extras) extras.sendSettings = { ...(extras.sendSettings as any), ...(await readBody()) };
    return jsonRes(extras?.sendSettings ?? { holdSeconds: 10 });
  }
  if (path === '/api/sending/cut') {
    if (method === 'PUT' && extras) extras.sendingCut = { ...(extras.sendingCut as any), ...(await readBody()) };
    return jsonRes(extras?.sendingCut ?? { afterMs: null, atLeast: 'good' });
  }
  if (path === '/api/saved' && method === 'GET') {
    return jsonRes(extras?.saved ?? { saved: [], more: [], identities: [] });
  }
  if (path === '/api/scheduled' || path.startsWith('/api/scheduled/')) {
    const host = (extras ?? state.fallback) as any;
    const store: any[] = Array.isArray(host.__scheduledItems)
      ? host.__scheduledItems
      : (host.__scheduledItems = Array.isArray((extras?.scheduled as any)?.items)
          ? (extras!.scheduled as any).items.map((x: any) => ({ ...x }))
          : []);
    const emitScheduled = () => {
      const hubItems = store.filter((x) => x.where === 'hub');
      queueMicrotask(() => emitEvents([{ t: 'scheduled', items: hubItems }]));
    };
    if (path === '/api/scheduled' && method === 'GET') {
      const incNet = u.searchParams.get('network') === '1';
      const items = incNet ? [...store] : store.filter((x) => x.where === 'hub');
      return jsonRes({ items });
    }
    if (path === '/api/scheduled' && method === 'POST') {
      const b = await readBody();
      const boot = await getBootstrap();
      let convId: string | null = b?.conversationId ?? b?.route?.conversationId ?? null;
      if (!convId && typeof b?.chat === 'string' && b.chat.startsWith('person:')) {
        const pid = b.chat.slice('person:'.length);
        convId = (boot?.conversations ?? []).find((c: any) => c.shape === 'direct' && c.peerPersonId === pid)?.id ?? null;
      }
      const conv = (boot?.conversations ?? []).find((c: any) => c.id === convId);
      if (!conv) return jsonRes({ error: 'no such conversation' }, 404);
      const accountId = b?.accountId ?? b?.route?.accountId ?? conv.vantages?.[0]?.accountId ?? boot?.accounts?.[0]?.id ?? '';
      const item: any = {
        id: `demo-sched-${state.nextId()}`,
        where: 'hub',
        conversationId: conv.id,
        accountId,
        chat: b?.chat ?? null,
        body: String(b?.body ?? ''),
        files: Array.isArray(b?.uploads) ? b.uploads.length : 0,
        dueAt: typeof b?.dueAt === 'number' ? b.dueAt : Date.now() + 3600_000,
        createdAt: Date.now(),
        state: 'waiting',
        note: null,
        silent: !!b?.silent,
        replyToId: b?.replyToId ?? null,
        mentionReplied: b?.mentionReplied,
        trigger: b?.trigger,
        repeat: b?.repeat,
        conditions: b?.conditions,
        stopOn: b?.stopOn,
        onMiss: b?.onMiss,
        confirm: !!b?.confirm,
        expiresAt: b?.expiresAt ?? null,
        sentCount: 0,
        lastSentAt: null,
      };
      store.push(item);
      emitScheduled();
      return jsonRes(item, 201);
    }
    if ((m = path.match(/^\/api\/scheduled\/([^/]+)\/send$/)) && method === 'POST') {
      const id = decodeURIComponent(m[1]);
      const item = store.find((x) => x.id === id);
      if (!item) return jsonRes({ error: 'no such scheduled send' }, 404);
      await handleSend(item.conversationId, {
        body: item.body,
        accountId: item.accountId,
        replyToId: item.replyToId,
        silent: item.silent,
        mentionReplied: item.mentionReplied,
      });
      item.sentCount = (item.sentCount ?? 0) + 1;
      item.lastSentAt = Date.now();
      if (!item.repeat) item.state = 'sent';
      else item.state = 'waiting';
      item.note = null;
      emitScheduled();
      return jsonRes(item);
    }
    if ((m = path.match(/^\/api\/scheduled\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const idx = store.findIndex((x) => x.id === id);
      if (idx < 0) return jsonRes({ error: 'no such scheduled send' }, 404);
      const item = store[idx];
      if (method === 'DELETE') {
        store.splice(idx, 1);
        emitScheduled();
        return jsonRes({ ok: true });
      }
      if (method === 'PATCH') {
        const b = await readBody();
        if (typeof b?.body === 'string') item.body = b.body;
        if (typeof b?.dueAt === 'number') item.dueAt = b.dueAt;
        if (typeof b?.paused === 'boolean') item.state = b.paused ? 'paused' : 'waiting';
        if ('trigger' in b) item.trigger = b.trigger ?? undefined;
        if ('repeat' in b) item.repeat = b.repeat ?? undefined;
        if ('conditions' in b) item.conditions = b.conditions ?? undefined;
        if ('stopOn' in b) item.stopOn = b.stopOn ?? undefined;
        if ('onMiss' in b) item.onMiss = b.onMiss ?? undefined;
        if (typeof b?.confirm === 'boolean') item.confirm = b.confirm;
        if ('expiresAt' in b) item.expiresAt = b.expiresAt ?? null;
        emitScheduled();
        return jsonRes(item);
      }
    }
  }
  if (path === http.policy.path && method === http.policy.method) return jsonRes(extras?.triagePolicy ?? { factors: [], rejected: [], votes: 0, errors: 0, baseline: 0, thresholds: { alert: 0.5, important: 0.5 }, bars: { direct: 0.5, other: 0.5 }, preview: [], learnedAt: null, lastReason: null });
  if (path === http.scores.path && method === http.scores.method) return jsonRes(extras?.modelScores ?? { days: [] });
  if (path === http.loudness.path && method === http.loudness.method) return jsonRes(extras?.loudnessState ?? {});
  if (path === http.loudPrefs.path && method === http.loudPrefs.method) {
    const patch = await readBody();
    if (extras) {
      const cur = (extras.loudnessState as any) ?? {};
      extras.loudnessState = { ...cur, prefs: { ...(cur.prefs ?? {}), ...patch } };
    }
    return jsonRes(extras?.loudnessState ?? { prefs: patch });
  }
  if (path === http.calibration.path && method === http.calibration.method) return jsonRes(extras?.loudnessFeed ?? { items: [] });
  if (path === http.feedCount.path && method === http.feedCount.method) return jsonRes(extras?.loudnessFeedCount ?? { count: 0 });
  if (path === '/api/directory/stats' && method === 'GET') return jsonRes(extras?.directoryStats ?? {});
  if (path === '/api/arrange' || (path === '/api/usage' && method === 'GET')) {
    const defaultSort = { rail: 'manual', directs: 'smart', channels: 'manual', folder: 'manual' };
    const host = (extras ?? state.fallback) as any;
    if (!host.__arrangeState) {
      const seed = (extras?.usage as any)?.arrange ?? {};
      host.__arrangeState = {
        followArchive: true,
        quietShelf: true,
        pictures: 'six',
        ...seed,
        sort: { ...defaultSort, ...(seed?.sort ?? {}) },
      };
    }
    if (method === 'GET') {
      return jsonRes({ places: (extras?.usage as any)?.places ?? [], arrange: host.__arrangeState });
    }
    if (method === 'PATCH') {
      const patch = await readBody();
      const prev = host.__arrangeState;
      const next = {
        ...prev,
        ...patch,
        sort: { ...defaultSort, ...(prev?.sort ?? {}), ...(patch?.sort && typeof patch.sort === 'object' ? patch.sort : {}) },
      };
      host.__arrangeState = next;
      queueMicrotask(() => emitEvents([{ t: 'arrange', arrange: next }]));
      return jsonRes(next);
    }
    if (method === 'POST') return jsonRes({ applied: 0 });
    if (method === 'DELETE') return jsonRes({ ok: true });
  }
  if (path === '/api/usage/clicks' && method === 'GET') return jsonRes(extras?.usageClicks ?? { totals: [] });
  if (path === '/api/jobs' && method === 'GET') return jsonRes(extras?.jobs ?? { jobs: [] });
  if (path === '/api/catch-up' && method === 'GET') return jsonRes(extras?.catchUp ?? { holes: [] });
  if (path === '/api/imports' && method === 'GET') return jsonRes(extras?.imports ?? { sources: [] });
  if (path === '/api/uploads/tools' && method === 'GET') return jsonRes(extras?.uploadsTools ?? {});
  if (path === http.kinds.path && method === http.kinds.method) return jsonRes(extras?.accountsKinds ?? { kinds: null, url: null });
  if (path === '/api/push' && method === 'GET') return jsonRes(extras?.push ?? { publicKey: null, devices: [], servers: [], pending: [] });
  if (path === '/api/gifs' || path === '/api/gifs/yours') return jsonRes({ items: [] });
  if (path === '/api/stories') return jsonRes({ stories: [], identities: [] });

  // --- Uploads via fetch ---
  if (path === '/api/uploads/start' && method === 'POST') return jsonRes(uploadView(handleUploadStart(await readBody())));
  if ((m = path.match(/^\/api\/uploads\/([0-9a-f]{24})\/file$/)) && method === 'GET') {
    const up = uploads.get(m[1]);
    if (!up) return jsonRes({ error: 'no such upload' }, 404);
    return new Response(new Blob(up.chunks, { type: up.mime || 'application/octet-stream' }), {
      status: 200,
      headers: { 'content-type': up.mime || 'application/octet-stream' },
    });
  }
  if ((m = path.match(/^\/api\/uploads\/([0-9a-f]{24})$/))) {
    const up = uploads.get(m[1]);
    if (method === 'DELETE') {
      uploads.delete(m[1]);
      return jsonRes({ ok: true });
    }
    if (method === 'GET') return up ? jsonRes(uploadView(up)) : jsonRes({ error: 'no such upload' }, 404);
  }

  // --- Rules / Folders / Place prefs ---
  if (path === http.rule.path && method === http.rule.method) {
    const b = await readBody();
    const boot = await getBootstrap();
    if (boot) {
      const rules: any[] = Array.isArray(boot.rules) ? boot.rules.filter((r: any) => !(r.scope === b.scope && (r.target ?? null) === (b.target ?? null))) : [];
      if (b?.level) rules.push({ scope: b.scope, target: b.target ?? null, level: b.level });
      boot.rules = rules;
      queueMicrotask(() => emitEvents([{ t: 'rules', rules }]));
    }
    return jsonRes({ ok: true });
  }
  if (path === '/api/folders' && method === 'PUT') {
    const b = await readBody();
    const boot = await getBootstrap();
    if (boot && Array.isArray(b?.folders)) {
      boot.folders = b.folders;
      queueMicrotask(() => emitEvents([{ t: 'folders', folders: b.folders }]));
    }
    return jsonRes({ ok: true });
  }
  if (path === '/api/place-prefs' && method === 'PATCH') {
    const b = await readBody();
    const boot = await getBootstrap();
    if (boot && Array.isArray(b?.items)) {
      const prefs: any[] = Array.isArray(boot.placePrefs) ? [...boot.placePrefs] : [];
      for (const item of b.items) {
        const idx = prefs.findIndex((p) => p.kind === item.kind && p.id === item.id);
        if (idx >= 0) prefs[idx] = { ...prefs[idx], ...item };
        else prefs.push(item);
      }
      boot.placePrefs = prefs;
      queueMicrotask(() => emitEvents([{ t: 'placePrefs', prefs }]));
    }
    return jsonRes({ ok: true });
  }

  // --- Silent telemetry / background writes ---
  if (path === '/api/errors' && method === 'POST') return new Response(null, { status: 204 });
  if (
    path.startsWith('/api/activity/') ||
    path === '/api/usage' ||
    path === '/api/usage/clicks' ||
    path.startsWith('/api/push/') ||
    path.startsWith('/api/devices') ||
    path === '/api/matches/pictures' ||
    path === '/api/foryou/events' ||
    path === '/api/jxl' ||
    path.startsWith('/api/loudness/') ||
    /^\/api\/notices\/[^/]+\/read$/.test(path) ||
    path === '/api/rungs'
  ) {
    return jsonRes({ ok: true });
  }
}
