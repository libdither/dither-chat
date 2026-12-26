import { http } from '@dither-chat/protocol';
import { jsonRes, type DemoStore } from './store.ts';
import type { ApiRequest } from './types.ts';

export async function contentRoutes(state: DemoStore, { u, path, method, readBody, num }: ApiRequest): Promise<Response | undefined> {
  const { getBootstrap, getMail, getFeed, getGraph, getProfiles, loadPage, sliceMessages, emitEvents } = state;
  let m: RegExpMatchArray | null;

  // --- Mail ---
  if (path === '/api/mail' || path.startsWith('/api/mail/')) {
    const mail = await getMail();
    if (path === '/api/mail' && method === 'GET') {
      return jsonRes(mail?.overview ?? { access: { state: 'off' }, accounts: [], mailboxes: [] });
    }
    if (path === '/api/mail/triage' && method === 'GET') {
      return jsonRes(mail?.triage ?? { items: [] });
    }
    if (path === '/api/mail/threads' && method === 'GET') {
      const list = u.searchParams.get('list') ?? 'v:inbox:*';
      return jsonRes(mail?.lists?.[list] ?? { threads: [], complete: true, next: null });
    }
    if ((m = path.match(/^\/api\/mail\/threads\/([^/]+)$/)) && method === 'GET') {
      const tid = decodeURIComponent(m[1]);
      const detail = mail?.threads?.[tid];
      if (detail) return jsonRes(detail);
      return jsonRes({ error: 'no such thread' }, 404);
    }
    if ((m = path.match(/^\/api\/mail\/threads\/([^/]+)\/read$/)) && method === 'POST') {
      const tid = decodeURIComponent(m[1]);
      const boot = await getBootstrap();
      const t = (boot?.mail?.threads ?? []).find((x: any) => x.id === tid);
      if (t) {
        t.unread = 0;
        queueMicrotask(() => emitEvents([{ t: 'mail.threads', threads: [t], removed: [] }]));
      }
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/mail\/messages\/([^/]+)\/body$/)) && method === 'GET') {
      const mid = decodeURIComponent(m[1]);
      return jsonRes(mail?.bodies?.[mid] ?? { messageId: mid, text: '', html: null, attachments: [] });
    }
    if ((m = path.match(/^\/api\/mail\/chats\/([^/]+)\/messages$/)) && method === 'GET') {
      const id = decodeURIComponent(m[1]);
      const page = await loadPage('mailChats', id);
      return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), limit: Math.min(num('limit') ?? 60, 200) }));
    }
    if (path === '/api/mail/flag' && method === 'POST') {
      const b = await readBody();
      const boot = await getBootstrap();
      const tids = new Set<string>(Array.isArray(b?.threadIds) ? b.threadIds : []);
      const updated: any[] = [];
      for (const t of boot?.mail?.threads ?? []) {
        if (!tids.has(t.id)) continue;
        if (typeof b?.seen === 'boolean') t.unread = b.seen ? 0 : Math.max(1, t.unread || 1);
        if (typeof b?.flagged === 'boolean') t.flagged = b.flagged;
        updated.push(t);
      }
      if (updated.length) queueMicrotask(() => emitEvents([{ t: 'mail.threads', threads: updated, removed: [] }]));
      return jsonRes({ ok: true });
    }
    if (path === '/api/mail/move' && method === 'POST') {
      const b = await readBody();
      const boot = await getBootstrap();
      const tids = new Set<string>(Array.isArray(b?.threadIds) ? b.threadIds : []);
      const updated: any[] = [];
      for (const t of boot?.mail?.threads ?? []) {
        if (!tids.has(t.id)) continue;
        const roles: string[] = Array.isArray(t.roles) ? [...t.roles] : [];
        if (b?.to === 'archive') t.roles = roles.filter((r) => r !== 'inbox');
        else if (b?.to === 'inbox' && !roles.includes('inbox')) t.roles = [...roles, 'inbox'];
        else if (b?.to === 'trash' || b?.to === 'junk') t.roles = [b.to];
        updated.push(t);
      }
      if (updated.length) queueMicrotask(() => emitEvents([{ t: 'mail.threads', threads: updated, removed: [] }]));
      return jsonRes({ ok: true });
    }
    if (path === '/api/mail/settings') {
      if (method === 'PUT' && mail) mail.settings = { ...(mail.settings as any), ...(await readBody()) };
      return jsonRes(mail?.settings ?? {});
    }
    if (path === '/api/mail/keep' && method === 'GET') return jsonRes(mail?.keep ?? { accounts: [] });
    if (path === '/api/mail/outbox' && method === 'GET') return jsonRes(mail?.outbox ?? { items: [] });
    if (path === '/api/mail/drafts' && method === 'GET') return jsonRes(mail?.drafts ?? { drafts: [] });
    if (path === '/api/mail/search' && method === 'GET') {
      const q = (u.searchParams.get('q') ?? '').trim().toLowerCase();
      const boot = await getBootstrap();
      const threads = (boot?.mail?.threads ?? []).filter((t: any) => !q || `${t.subject ?? ''} ${t.preview ?? ''}`.toLowerCase().includes(q));
      const hits = threads.map((thread: any) => ({ thread, snippet: thread.preview ?? null, messageId: null }));
      return jsonRes({ hits, next: null, mode: 'fulltext', server: { hits: [], accounts: [] } });
    }
    if (path === '/api/mail/addresses' || path === '/api/mail/contacts') return jsonRes({ addresses: [] });
    if (path === '/api/mail/refresh' || path.startsWith('/api/mail/refresh/')) return jsonRes({ ok: true });
    if (/^\/api\/mail\/triage\/[^/]+\/vote$/.test(path) && method === 'POST') return jsonRes({ ok: true, marks: await readBody() });
    if (method !== 'GET') return jsonRes({ ok: true });
    return jsonRes({ error: 'Not available in static demo' }, 404);
  }

  // --- Feed ---
  if (path.startsWith('/api/feed/')) {
    const feed = await getFeed();
    const emptyFeed = (source: string) => ({ source, entries: [], before: null, next: 0, older: false, readAt: Date.now(), notes: [], identities: [] });
    if (path === '/api/feed/sources' && method === 'GET') return jsonRes(feed?.sources ?? { accounts: [], mixes: [], drafts: 0 });
    if (path === '/api/feed/entries' && method === 'GET') {
      const src = u.searchParams.get('source') ?? 'home';
      const baked = feed?.entries?.[src] as Record<string, unknown> | undefined;
      return jsonRes(baked ? { ...baked, readAt: Date.now() } : emptyFeed(src));
    }
    if (path === '/api/feed/drafts' && method === 'GET') return jsonRes(feed?.drafts ?? { drafts: [] });
    if (path === '/api/feed/read' && method === 'POST') {
      const b = await readBody();
      const src = typeof b?.source === 'string' ? b.source : 'home';
      const baked = feed?.entries?.[src] as Record<string, unknown> | undefined;
      return jsonRes(baked ? { ...baked, readAt: Date.now() } : emptyFeed(src));
    }
    return jsonRes({ error: 'Not available in static demo' }, method === 'GET' ? 404 : 501);
  }

  // --- Graph ---
  if (path === '/api/graph' || path.startsWith('/api/graph/')) {
    const g = await getGraph();
    if (path === '/api/graph' && method === 'GET') return jsonRes(g?.graph ?? { nodes: [], edges: [], identities: [] });
    if (path === '/api/graph/activity' && method === 'GET') return jsonRes(g?.activity ?? { from: 0, to: 0, people: {} });
    if (path === '/api/graph/time' && method === 'GET') return jsonRes(g?.time ?? { people: ['me'], places: [], pairs: [] });
    if (path === '/api/graph/tuning') {
      if (method === 'PUT' && g) {
        const b = await readBody();
        g.tuning = b?.tuning ?? null;
      }
      return jsonRes(g && 'tuning' in g ? g.tuning : null);
    }
  }

  // --- Profiles & People ---
  if ((m = path.match(/^\/api\/persons\/([^/]+)\/profile$/)) && method === 'GET') {
    const p = await getProfiles();
    const hit = p?.persons?.[decodeURIComponent(m[1])];
    return hit ? jsonRes(hit) : jsonRes({ error: 'nobody by that id' }, 404);
  }
  if ((m = path.match(/^\/api\/identities\/([^/]+)\/profile$/)) && method === 'GET') {
    const p = await getProfiles();
    const hit = p?.identities?.[decodeURIComponent(m[1])];
    return hit ? jsonRes(hit) : jsonRes({ error: 'nobody by that id' }, 404);
  }
  if ((m = path.match(/^\/api\/identities\/([^/]+)\/about$/)) && method === 'GET') {
    const p = await getProfiles();
    return jsonRes(p?.abouts?.[decodeURIComponent(m[1])] ?? { bio: null, status: null });
  }
  if ((m = path.match(/^\/api\/(persons|identities)\/([^/]+)\/activity$/)) && method === 'GET') {
    const p = await getProfiles();
    return jsonRes(p?.activity?.[decodeURIComponent(m[2])] ?? { total: 0, spaces: [] });
  }
  if ((m = path.match(/^\/api\/people\/([^/]+)\/activity$/)) && method === 'GET') {
    const p = await getProfiles();
    return jsonRes(p?.activityChart?.[decodeURIComponent(m[1])] ?? { hours: [], total: 0 });
  }
  if ((m = path.match(/^\/api\/(persons|identities)\/([^/]+)\/(voice|close)$/)) && method === 'GET') {
    const p = await getProfiles();
    const id = decodeURIComponent(m[2]);
    if (m[3] === 'voice') return jsonRes(p?.voice?.[id] ?? { voice: null, identities: [] });
    return jsonRes(p?.close?.[id] ?? { close: [], identities: [] });
  }
  if (path === http.clocks.path && method === http.clocks.method) {
    const p = await getProfiles();
    const ids = (u.searchParams.get('ids') ?? '').split(',').filter(Boolean);
    const clocks: Record<string, unknown> = {};
    for (const id of ids) if (p?.clocks?.[id]) clocks[id] = p.clocks[id];
    return jsonRes({ clocks });
  }
  if ((m = path.match(/^\/api\/people\/([^/]+)\/day$/)) && method === 'GET') {
    const p = await getProfiles();
    const hit = p?.day?.[decodeURIComponent(m[1])];
    return jsonRes(hit ?? { hours: [], samples: 0 });
  }
  if ((m = path.match(/^\/api\/people\/([^/]+)\/answer$/)) && method === 'GET') {
    const p = await getProfiles();
    const hit = p?.answer?.[decodeURIComponent(m[1])];
    return jsonRes(hit ?? { samples: 0 });
  }
  if (path === http.candidates.path && method === http.candidates.method) return jsonRes({ candidates: [], identities: [] });
  if (path === '/api/groups/candidates' && method === 'GET') return jsonRes({ accounts: [], unable: [], identities: [] });
  if ((m = path.match(/^\/api\/persons\/([^/]+)$/)) && method === 'PATCH') {
    const pid = decodeURIComponent(m[1]);
    const b = await readBody();
    const boot = await getBootstrap();
    const person = (boot?.persons ?? []).find((x: any) => x.id === pid);
    if (person) {
      if (typeof b?.note === 'string') person.note = b.note;
      if (b?.nickname !== undefined) person.nickname = b.nickname || null;
      queueMicrotask(() => emitEvents([{ t: 'person', person }]));
    }
    return jsonRes({ ok: true });
  }
  if ((m = path.match(/^\/api\/identities\/([^/]+)$/)) && method === 'PATCH') {
    const iid = decodeURIComponent(m[1]);
    const b = await readBody();
    const boot = await getBootstrap();
    const ident = (boot?.identities ?? []).find((x: any) => x.id === iid);
    if (ident && b?.nickname !== undefined) {
      ident.nickname = b.nickname || null;
      queueMicrotask(() => emitEvents([{ t: 'identity', identity: ident }]));
    }
    return jsonRes({ ok: true, identity: ident });
  }
}
