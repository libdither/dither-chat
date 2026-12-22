import { contentRoutes } from './content.ts';
import { settingsRoutes } from './settings.ts';
import { jsonRes, type DemoStore, type FetchData } from './store.ts';
import { timelineRoutes } from './timeline.ts';

/** Preserve non-API requests and resolve harvested media relative to the current comparison side. */
export function createDemoFetch(state: DemoStore, realFetch: FetchData, baseUrl: URL, pageHref: string): FetchData {
  const { getManifest, getBootstrap, getInbox, handleSearch } = state;
  return async function handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let u: URL;
    try {
      u = new URL(reqUrl, pageHref);
    } catch {
      return realFetch(input, init);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const path = u.pathname;

    // Handle `?as=info` on rewritten static media URLs (`./demo-data/media/<hash>.<ext>?as=info`)
    if (u.searchParams.get('as') === 'info') {
      const manifest = await getManifest();
      const mediaMatch = /\/demo-data\/media\/([^/]+)$/.exec(path);
      if (mediaMatch) {
        const info = manifest?.mediaInfo?.[`./demo-data/media/${mediaMatch[1]}`];
        if (info) return jsonRes(info);
      }
      const mapped = manifest?.mediaMap?.[path + u.search] ?? manifest?.mediaMap?.[path];
      if (mapped && manifest?.mediaInfo?.[mapped]) return jsonRes(manifest.mediaInfo[mapped]);
      return jsonRes({ type: 'application/octet-stream', size: null, kept: { type: 'application/octet-stream', size: 0 }, sent: null, as: ['original'] });
    }

    // Intercept unrewritten `/media/...`, `/emoji/...`, `/voice/sounds/...`
    if (path.startsWith('/media/') || path.startsWith('/emoji/') || path.startsWith('/voice/sounds/')) {
      const manifest = await getManifest();
      const mapped = manifest?.mediaMap?.[path + u.search] ?? manifest?.mediaMap?.[path];
      if (mapped) {
        const resolved = new URL(mapped, baseUrl).href;
        return realFetch(resolved);
      }
      // Return empty 200 for missing call sound or emoji rather than console-failing network error
      if (path.startsWith('/voice/sounds/')) return new Response(new Uint8Array(), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      return realFetch(input, init);
    }

    if (path === '/build.json') {
      const res = await realFetch(new URL('./build.json', baseUrl).href, init);
      if (res.ok) return res;
      return jsonRes({ sha: 'demo', subject: '', committed: 0 });
    }

    if (!path.startsWith('/api/')) {
      return realFetch(input, init);
    }

    const readBody = async (): Promise<any> => {
      try {
        if (typeof init?.body === 'string') return JSON.parse(init.body);
        if (input instanceof Request) return await input.clone().json();
      } catch {}
      return {};
    };

    const num = (k: string): number | null => {
      const v = u.searchParams.get(k);
      if (v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    // --- Health & Login ---
    if (path === '/api/health') return jsonRes({ ok: true, now: Date.now(), gapRestarts: 0, droppedTargets: {} });
    if (path === '/api/login') return jsonRes({ signedIn: true, open: true, passwordSet: false });
    if (path === '/api/logout') return jsonRes({ ok: true });
    if (path === '/api/media/sign' && method === 'POST') {
      const b = await readBody();
      return jsonRes({ url: typeof b?.url === 'string' ? b.url : '' });
    }

    // --- Bootstrap, Inbox, Sync ---
    if (path === '/api/bootstrap' && method === 'GET') {
      const boot = await getBootstrap();
      if (!boot) return jsonRes({ error: 'bootstrap missing' }, 404);
      if (boot.sync?.seq) state.advanceSync(boot.sync.seq);
      return jsonRes({ ...boot, now: Date.now() });
    }
    if (path === '/api/inbox' && method === 'GET') {
      return jsonRes((await getInbox()) ?? { items: [], identities: [] });
    }
    if (path === '/api/sync' && method === 'POST') {
      const boot = await getBootstrap();
      const sync = boot?.sync ? { ...boot.sync, seq: Math.max(boot.sync.seq ?? 1, state.syncSeq) } : { v: 1, epoch: 'demo', seq: state.syncSeq };
      return jsonRes({ full: false, sync, events: [], timelines: [], identities: [], quoted: [] });
    }

    // --- Search ---
    if (path === '/api/search' && method === 'GET') return handleSearch(u);
    if (path === '/api/search/network' && method === 'POST') return jsonRes({ id: 'demo-net-search', done: true, hits: [], identities: [] });

    // Timeline owns reply marks, including those on mail messages. More general routes follow.
    const request = { u, path, method, readBody, num };
    const response = (await timelineRoutes(state, request)) ?? (await contentRoutes(state, request)) ?? (await settingsRoutes(state, request));
    if (response) return response;

    // --- Unhandled /api/* fallback ---
    if (method === 'GET' || method === 'HEAD') return jsonRes({ error: 'Not available in static demo' }, 404);
    return jsonRes({ error: 'Not available in static demo' }, 501);
  };
}
