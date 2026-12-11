/**
 * Browser-only runtime shim for static dither-chat demos (bundled into `demo-shim.js` by `scripts/pr-demo.ts`).
 *
 * Loaded as the very first script in `<head>`, before `index.html`'s inline scripts:
 * - Isolates `localStorage` and `sessionStorage` in memory per window (pre-seeded with `?theme=`).
 * - Stubs `indexedDB` so `index.html` cold-starts cleanly and `snapshot.ts`/`outbox.ts` never collide across demos.
 * - Stubs `navigator.serviceWorker` so no `/sw.js` registers on a shared static origin.
 * - Intercepts `WebSocket`, `fetch`, and `XMLHttpRequest` to serve harvested `demo-data/` and handle local interactive
 *   mutations (sending messages, reactions, reads, edits/deletes, search, mail ops, uploads) purely in memory.
 * - Bridges hash navigation and theme changes with `wrapper.html` via `postMessage`.
 */
import { installActionSync } from './action-sync.ts';
import { installHashBridge } from './hash-bridge.ts';
import type { DemoManifest, ExtrasBundle, FeedBundle, GraphBundle, MailBundle, ProfilesBundle } from './types.ts';

(() => {
  if ((window as any).__ditherStaticDemoInstalled) return;
  (window as any).__ditherStaticDemoInstalled = true;

  const baseUrl = new URL('./', document.baseURI);
  const pageParams = new URLSearchParams(location.search);
  const sideHint = pageParams.get('side') || (/\/before(\/|$)/.test(location.pathname) ? 'before' : /\/after(\/|$)/.test(location.pathname) ? 'after' : '');

  // ------------------------------------------------------------------ 1. Storage isolation

  function createMemoryStorage(): Storage {
    const store = new Map<string, string>();
    const api: Storage = {
      get length() {
        return store.size;
      },
      key(index: number) {
        return [...store.keys()][index] ?? null;
      },
      getItem(k: string) {
        const key = String(k);
        return store.has(key) ? store.get(key)! : null;
      },
      setItem(k: string, v: string) {
        store.set(String(k), String(v));
      },
      removeItem(k: string) {
        store.delete(String(k));
      },
      clear() {
        store.clear();
      },
    };
    return new Proxy(api, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) return store.get(prop);
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value) {
        if (typeof prop === 'string' && !(prop in target)) {
          store.set(prop, String(value));
          return true;
        }
        return Reflect.set(target, prop, value);
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string' && !(prop in target)) {
          store.delete(prop);
          return true;
        }
        return Reflect.deleteProperty(target, prop);
      },
      ownKeys() {
        return [...store.keys()];
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === 'string' && store.has(prop)) {
          return { configurable: true, enumerable: true, value: store.get(prop), writable: true };
        }
        return undefined;
      },
    });
  }

  const memLocal = createMemoryStorage();
  const memSession = createMemoryStorage();
  const initialTheme = pageParams.get('theme');
  if (initialTheme) {
    memLocal.setItem('dither-chat:prefs', JSON.stringify({ theme: initialTheme }));
  }
  try {
    Object.defineProperty(window, 'localStorage', { value: memLocal, configurable: true });
  } catch {}
  try {
    Object.defineProperty(window, 'sessionStorage', { value: memSession, configurable: true });
  } catch {}

  // Stub indexedDB so `index.html` sets `e.cold = true` immediately and `snapshot.ts`/`outbox.ts` stay in memory.
  const fakeIndexedDB = {
    open() {
      const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
      const req: any = {
        result: undefined,
        error: new DOMException('IndexedDB disabled in static demo', 'SecurityError'),
        readyState: 'pending',
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
        transaction: { abort() {} },
        addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          let set = listeners.get(type);
          if (!set) listeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          listeners.get(type)?.delete(fn);
        },
        dispatchEvent(ev: Event) {
          const handler = req[`on${ev.type}`];
          if (typeof handler === 'function') handler.call(req, ev);
          for (const fn of listeners.get(ev.type) ?? []) {
            if (typeof fn === 'function') fn.call(req, ev);
            else fn.handleEvent(ev);
          }
          return true;
        },
      };
      queueMicrotask(() => {
        req.readyState = 'done';
        req.dispatchEvent(new Event('error'));
      });
      return req;
    },
    deleteDatabase() {
      const req: any = {
        result: undefined,
        error: null,
        readyState: 'pending',
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
      };
      queueMicrotask(() => {
        req.readyState = 'done';
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    cmp(a: any, b: any) {
      return a < b ? -1 : a > b ? 1 : 0;
    },
    databases: async () => [],
  };
  try {
    Object.defineProperty(window, 'indexedDB', { value: fakeIndexedDB, configurable: true });
  } catch {}

  // ------------------------------------------------------------------ 2. Service Worker stub

  const mockRegistration: any = {
    scope: baseUrl.href,
    active: null,
    installing: null,
    waiting: null,
    navigationPreload: { enable: async () => {}, disable: async () => {}, setHeaderValue: async () => {}, getState: async () => ({ enabled: false }) },
    pushManager: {
      getSubscription: async () => null,
      permissionState: async () => 'denied',
      subscribe: async () => {
        throw new Error('Push unavailable in static demo');
      },
    },
    update: async () => mockRegistration,
    unregister: async () => true,
    getNotifications: async () => [],
    showNotification: async () => {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  };

  const mockServiceWorker: any = {
    controller: null,
    ready: new Promise(() => {}),
    register: async () => mockRegistration,
    getRegistration: async () => undefined,
    getRegistrations: async () => [],
    startMessages() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    oncontrollerchange: null,
    onmessage: null,
    onmessageerror: null,
  };
  try {
    Object.defineProperty(navigator, 'serviceWorker', { value: mockServiceWorker, configurable: true });
  } catch {}

  // ------------------------------------------------------------------ 3. Fake WebSocket

  const RealWebSocket = window.WebSocket;
  const liveSockets = new Set<FakeWebSocket>();

  class FakeWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    readonly protocol: string;
    readonly extensions = '';
    readonly bufferedAmount = 0;
    binaryType: BinaryType = 'blob';
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    private readonly isLive: boolean;

    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      this.url = String(url);
      const list = Array.isArray(protocols) ? protocols : protocols ? [protocols] : [];
      // Never return 'dither-resume' so the client always runs a clean bootstrap over the baked data.
      this.protocol = list.find((p) => p !== 'dither-resume') ?? '';
      let pathname = '';
      try {
        pathname = new URL(this.url, location.href).pathname;
      } catch {}
      this.isLive = pathname === '/api/live';
      if (this.isLive) liveSockets.add(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        const ev = new Event('open');
        this.onopen?.(ev);
        this.dispatchEvent(ev);
      });
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState !== 1) return;
      if (data === 'ping') {
        queueMicrotask(() => this._receive('pong'));
        return;
      }
      // Accept watching frames and any other JSON payloads silently.
    }

    close(code = 1000, reason = ''): void {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      liveSockets.delete(this);
      queueMicrotask(() => {
        const ev = new CloseEvent('close', { code, reason, wasClean: true });
        this.onclose?.(ev);
        this.dispatchEvent(ev);
      });
    }

    _receive(data: string): void {
      if (this.readyState !== 1) return;
      const ev = new MessageEvent('message', { data });
      this.onmessage?.(ev);
      this.dispatchEvent(ev);
    }
  }

  function isInterceptedSocket(url: string | URL): boolean {
    try {
      const u = new URL(String(url), location.href);
      return u.pathname === '/api/live' || u.pathname === '/api/call' || u.pathname === '/api/demo/callroom' || /^\/api\/(call|liveview)\//.test(u.pathname);
    } catch {
      return false;
    }
  }

  const PatchedWebSocket = function (this: any, url: string | URL, protocols?: string | string[]) {
    if (isInterceptedSocket(url)) return new FakeWebSocket(url, protocols);
    return protocols !== undefined ? new RealWebSocket(url, protocols) : new RealWebSocket(url);
  } as unknown as typeof WebSocket;
  Object.assign(PatchedWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: RealWebSocket.prototype });
  window.WebSocket = PatchedWebSocket;

  let syncSeq = 1;
  function emitEvents(events: unknown[]): void {
    const payload = JSON.stringify([...events, { t: 'sync', seq: ++syncSeq }]);
    for (const sock of liveSockets) {
      if (sock.readyState === 1) sock._receive(payload);
    }
  }

  // ------------------------------------------------------------------ 4. Lazy baked data store

  const realFetch = window.fetch.bind(window);
  const dataCache = new Map<string, Promise<any>>();

  function loadData<T = any>(relPath: string): Promise<T> {
    let p = dataCache.get(relPath);
    if (!p) {
      const url = new URL(`demo-data/${relPath}`, baseUrl).href;
      p = realFetch(url).then(async (r) => {
        if (!r.ok) return null;
        return r.json();
      });
      dataCache.set(relPath, p);
    }
    return p as Promise<T>;
  }

  const getManifest = () => loadData<DemoManifest>('manifest.json');
  const getBootstrap = () => loadData<any>('bootstrap.json');
  const getInbox = () => loadData<any>('inbox.json');
  const getMail = () => loadData<MailBundle>('mail.json');
  const getFeed = () => loadData<FeedBundle>('feed.json');
  const getGraph = () => loadData<GraphBundle>('graph.json');
  const getProfiles = () => loadData<ProfilesBundle>('profiles.json');
  const getExtras = () => loadData<ExtrasBundle>('extras.json');

  interface MutablePage {
    messages: any[];
    identities: any[];
    hasMore: boolean;
    elsewhere?: any[];
  }

  const convPages = new Map<string, Promise<MutablePage>>();
  const streamPages = new Map<string, Promise<MutablePage>>();
  const personPages = new Map<string, Promise<MutablePage>>();
  const mailChatPages = new Map<string, Promise<MutablePage>>();

  async function loadPage(cache: Map<string, Promise<MutablePage>>, indexKey: 'conversations' | 'streams' | 'personChats' | 'mailChats', id: string): Promise<MutablePage> {
    let p = cache.get(id);
    if (!p) {
      p = (async () => {
        const m = await getManifest();
        const rel = m?.[indexKey]?.[id];
        const loaded = rel ? await loadData<MutablePage>(rel) : null;
        if (loaded && Array.isArray(loaded.messages)) return loaded;
        return { messages: [], identities: [], hasMore: false };
      })();
      cache.set(id, p);
    }
    return p;
  }

  function sliceMessages(page: MutablePage, opts: { before?: string | null; after?: number | null; limit: number }): MutablePage {
    const all = page.messages ?? [];
    if (opts.after !== null && opts.after !== undefined && Number.isFinite(opts.after)) {
      const newer = all.filter((m) => m.ts > opts.after!);
      return {
        messages: newer.slice(0, opts.limit),
        identities: page.identities ?? [],
        hasMore: newer.length > opts.limit,
      };
    }
    let end = all.length;
    if (opts.before) {
      const [tsStr, idCursor] = opts.before.split(':');
      const beforeTs = Number(tsStr);
      if (Number.isFinite(beforeTs)) {
        end = all.findIndex((m) => (idCursor ? m.ts > beforeTs || (m.ts === beforeTs && m.id >= idCursor) : m.ts >= beforeTs));
        if (end < 0) end = all.length;
      }
    }
    const start = Math.max(0, end - opts.limit);
    const messages = all.slice(start, end);
    const hasMore = start > 0;
    const out: MutablePage = { messages, identities: page.identities ?? [], hasMore };
    if (page.elsewhere?.length) {
      const lo = hasMore && messages.length ? messages[0].ts : 0;
      const hi = opts.before ? Number(opts.before.split(':')[0]) || Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
      const ew = page.elsewhere.filter((e) => e.ts >= lo && e.ts < hi);
      if (ew.length) out.elsewhere = ew;
    }
    return out;
  }

  // ------------------------------------------------------------------ 5. In-memory uploads (fetch + XHR)

  interface MemUpload {
    id: string;
    name: string;
    mime: string;
    size: number;
    received: number;
    chunks: Blob[];
  }
  const uploads = new Map<string, MemUpload>();
  let uploadSeq = 0;

  function makeUploadId(): string {
    uploadSeq++;
    return `de${uploadSeq.toString(16).padStart(22, '0')}`;
  }

  function handleUploadStart(body: any): MemUpload {
    const id = makeUploadId();
    const u: MemUpload = {
      id,
      name: String(body?.name ?? 'file'),
      mime: String(body?.mime ?? 'application/octet-stream'),
      size: Math.max(0, Number(body?.size) || 0),
      received: 0,
      chunks: [],
    };
    uploads.set(id, u);
    return u;
  }

  function uploadView(u: MemUpload) {
    return { id: u.id, name: u.name, mime: u.mime, size: u.size, received: u.received };
  }

  // Patch XMLHttpRequest for `/api/uploads/*` (upload.ts uses XHR for chunked uploads).
  const RealXHR = window.XMLHttpRequest;
  class DemoXHR extends RealXHR {
    private _demoMethod = 'GET';
    private _demoUrl = '';
    private _demoIntercept = false;
    private _demoStatus = 0;
    private _demoReadyState = 0;
    private _demoResponse = '';
    private _demoUpload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };

    override get status() {
      return this._demoIntercept ? this._demoStatus : super.status;
    }
    override get readyState() {
      return this._demoIntercept ? this._demoReadyState : super.readyState;
    }
    override get responseText() {
      return this._demoIntercept ? this._demoResponse : super.responseText;
    }
    override get response() {
      return this._demoIntercept ? this._demoResponse : super.response;
    }
    override get upload(): XMLHttpRequestUpload {
      return this._demoIntercept ? (this._demoUpload as unknown as XMLHttpRequestUpload) : super.upload;
    }

    override open(method: string, url: string | URL, async = true, username?: string | null, password?: string | null): void {
      const u = new URL(String(url), location.href);
      if (u.pathname.startsWith('/api/uploads')) {
        this._demoIntercept = true;
        this._demoMethod = method.toUpperCase();
        this._demoUrl = u.pathname + u.search;
        this._demoReadyState = 1;
        return;
      }
      this._demoIntercept = false;
      super.open(method, url, async, username ?? null, password ?? null);
    }

    override setRequestHeader(name: string, value: string): void {
      if (this._demoIntercept) return;
      super.setRequestHeader(name, value);
    }

    override abort(): void {
      if (!this._demoIntercept) return super.abort();
      this._demoReadyState = 4;
      this._demoStatus = 0;
      const ev = new ProgressEvent('abort');
      this.onabort?.(ev);
      this.onloadend?.(ev);
    }

    override send(body?: Document | XMLHttpRequestBodyInit | null): void {
      if (!this._demoIntercept) return super.send(body);
      const u = new URL(this._demoUrl, location.href);
      const path = u.pathname;
      const method = this._demoMethod;
      queueMicrotask(async () => {
        try {
          let status = 200;
          let json: unknown = { ok: true };
          let m: RegExpMatchArray | null;
          if (path === '/api/uploads/start' && method === 'POST') {
            const parsed = typeof body === 'string' ? JSON.parse(body) : {};
            json = uploadView(handleUploadStart(parsed));
          } else if ((m = path.match(/^\/api\/uploads\/([0-9a-f]{24})$/))) {
            const up = uploads.get(m[1]);
            if (method === 'GET') {
              if (!up) {
                status = 404;
                json = { error: 'no such upload' };
              } else json = uploadView(up);
            } else if (method === 'PUT') {
              if (!up) {
                status = 404;
                json = { error: 'no such upload' };
              } else {
                const blob = body instanceof Blob ? body : new Blob(body ? [body as BlobPart] : []);
                up.chunks.push(blob);
                up.received = Math.min(up.size || up.received + blob.size, up.received + blob.size);
                this._demoUpload.onprogress?.(new ProgressEvent('progress', { loaded: up.received, total: up.size, lengthComputable: true }));
                json = uploadView(up);
              }
            } else if (method === 'DELETE') {
              uploads.delete(m[1]);
              json = { ok: true };
            }
          } else {
            status = 501;
            json = { error: 'Not available in static demo' };
          }
          this._demoStatus = status;
          this._demoReadyState = 4;
          this._demoResponse = JSON.stringify(json);
          const loadEv = new ProgressEvent('load');
          this.onload?.(loadEv);
          this.onloadend?.(new ProgressEvent('loadend'));
        } catch {
          this._demoStatus = 500;
          this._demoReadyState = 4;
          this._demoResponse = JSON.stringify({ error: 'upload failed' });
          this.onerror?.(new ProgressEvent('error'));
          this.onloadend?.(new ProgressEvent('loadend'));
        }
      });
    }
  }
  window.XMLHttpRequest = DemoXHR;

  // ------------------------------------------------------------------ 6. Response helpers & mutations

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });

  let synthSeq = 0;

  async function findMessage(messageId: string): Promise<{ page: MutablePage; msg: any; convId: string } | null> {
    const manifest = await getManifest();
    for (const cid of Object.keys(manifest?.conversations ?? {})) {
      const p = await loadPage(convPages, 'conversations', cid);
      const found = p.messages.find((m) => m.id === messageId);
      if (found) return { page: p, msg: found, convId: cid };
    }
    return null;
  }

  async function handleSend(convId: string, body: any): Promise<Response> {
    const boot = await getBootstrap();
    const conv = (boot?.conversations ?? []).find((c: any) => c.id === convId);
    if (!conv) return jsonRes({ error: 'no such conversation' }, 404);
    const accountId = body?.accountId ?? conv.vantages?.[0]?.accountId ?? boot?.accounts?.[0]?.id ?? null;
    const acc = (boot?.accounts ?? []).find((a: any) => a.id === accountId);
    const authorId = acc?.selfIdentityId ?? null;
    const selfIdent = authorId ? (boot?.identities ?? []).find((i: any) => i.id === authorId) : null;
    const now = Date.now();
    const msgId = `msg_demo_${now}_${++synthSeq}`;

    const attIds: string[] = Array.isArray(body?.attachments) ? body.attachments : [];
    const attachments = attIds
      .map((id, i) => {
        const up = uploads.get(id);
        if (!up) return null;
        const blob = new Blob(up.chunks, { type: up.mime || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const kind = up.mime.startsWith('image/') ? 'image' : up.mime.startsWith('video/') ? 'video' : up.mime.startsWith('audio/') ? 'audio' : 'file';
        return { id: `att_${msgId}_${i}`, kind, url, name: up.name, mime: up.mime, size: up.size };
      })
      .filter(Boolean);

    const text = String(body?.body ?? '');
    const msg = {
      id: msgId,
      conversationId: convId,
      network: conv.network ?? 'signal',
      nativeId: `demo-${msgId}`,
      authorId,
      ts: now,
      editedTs: null,
      kind: 'text',
      body: text,
      replyToId: typeof body?.replyTo === 'string' ? body.replyTo : null,
      threadId: null,
      mentionsSelf: false,
      deleted: false,
      attachments,
      embeds: [],
      reactions: [],
      seenVia: accountId ? [accountId] : [],
      triage: null,
    };

    const page = await loadPage(convPages, 'conversations', convId);
    page.messages.push(msg);
    if (selfIdent && !page.identities.some((i: any) => i.id === selfIdent.id)) page.identities.push(selfIdent);

    // Mirror into person chat if direct conversation
    if (conv.peerPersonId) {
      const pPage = await loadPage(personPages, 'personChats', conv.peerPersonId);
      pPage.messages.push(msg);
      if (selfIdent && !pPage.identities.some((i: any) => i.id === selfIdent.id)) pPage.identities.push(selfIdent);
    }
    // Mirror into parent channel stream if thread
    if (conv.parentId) {
      const sPage = await loadPage(streamPages, 'streams', conv.parentId);
      sPage.messages.push(msg);
      if (selfIdent && !sPage.identities.some((i: any) => i.id === selfIdent.id)) sPage.identities.push(selfIdent);
    }

    conv.lastMessage = { id: msgId, authorId, ts: now, kind: 'text', text: text || (attachments.length ? '[attachment]' : '') };
    conv.lastMessageAt = now;
    if (Array.isArray(conv.vantages)) {
      for (const v of conv.vantages) {
        v.unread = 0;
        v.mentions = 0;
        v.lastReadTs = now;
      }
    }

    const clientId = typeof body?.clientId === 'string' && body.clientId ? body.clientId : `demo-${msgId}`;
    const events: unknown[] = [
      { t: 'sent', conversationId: convId, clientId, messageId: msgId },
      { t: 'message', message: msg, identities: selfIdent ? [selfIdent] : [], live: true },
      { t: 'conversation', conversation: conv },
      { t: 'sends', rows: [], now },
    ];
    queueMicrotask(() => emitEvents(events));

    if (body?.ack === 'hub') {
      const row = {
        clientId,
        conversationId: convId,
        accountId,
        body: text,
        files: attachments.map((a: any) => a.name),
        replyTo: msg.replyToId,
        state: 'sent',
        pressedAt: typeof body?.pressedAt === 'number' ? body.pressedAt : now,
        updatedAt: now,
        messageId: msgId,
        error: null,
        hold: null,
        holdUntil: null,
        seq: synthSeq,
        filesComing: false,
        cut: null,
      };
      return jsonRes({ ok: true, queued: true, row });
    }
    return jsonRes({ ok: true, queued: false, accountId, messageId: msgId });
  }

  async function handleSearch(url: URL): Promise<Response> {
    const rawQ = (url.searchParams.get('q') ?? '').trim();
    const limit = Math.min(Number(url.searchParams.get('limit')) || 40, 100);
    const boot = await getBootstrap();
    const manifest = await getManifest();

    // Extract simple operators (`in:<id>`, `from:<text>`) and plain words
    let inScope: string | null = null;
    const words: string[] = [];
    for (const token of rawQ.split(/\s+/).filter(Boolean)) {
      const op = /^(in|from|is|has|sort|before|after|during|network):(.+)$/i.exec(token);
      if (op) {
        if (op[1].toLowerCase() === 'in') inScope = op[2];
      } else {
        words.push(token.replace(/^["']|["']$/g, '').toLowerCase());
      }
    }
    const queryLower = words.join(' ');
    const convIds = Object.keys(manifest?.conversations ?? {});
    const pages = await Promise.all(convIds.map((cid) => loadPage(convPages, 'conversations', cid).then((p) => ({ cid, p }))));

    const identitiesById = new Map<string, any>();
    for (const i of boot?.identities ?? []) identitiesById.set(i.id, i);

    const hits: any[] = [];
    const matchedIdentities = new Map<string, any>();

    for (const { cid, p } of pages) {
      if (inScope && cid !== inScope) {
        const conv = (boot?.conversations ?? []).find((c: any) => c.id === cid);
        if (!conv || conv.peerPersonId !== inScope) continue;
      }
      for (const i of p.identities ?? []) identitiesById.set(i.id, i);
      for (const msg of p.messages ?? []) {
        const text = String(msg.body ?? '');
        if (!text) continue;
        const lower = text.toLowerCase();
        if (words.length && !words.every((w) => lower.includes(w))) continue;
        let snippet = text;
        if (queryLower) {
          const idx = lower.indexOf(words[0]);
          if (idx >= 0) {
            const start = Math.max(0, idx - 40);
            const end = Math.min(text.length, idx + words[0].length + 80);
            const slice = text.slice(start, end);
            const rel = idx - start;
            snippet = `${start > 0 ? '…' : ''}${slice.slice(0, rel)}\u0001${slice.slice(rel, rel + words[0].length)}\u0002${slice.slice(rel + words[0].length)}${end < text.length ? '…' : ''}`;
          }
        }
        hits.push({ message: msg, snippet });
        if (msg.authorId && identitiesById.has(msg.authorId)) matchedIdentities.set(msg.authorId, identitiesById.get(msg.authorId));
      }
    }

    hits.sort((a, b) => b.message.ts - a.message.ts);
    const trimmed = hits.slice(0, limit);

    // Match people by name/handle
    const people: any[] = [];
    if (queryLower) {
      const seenPerson = new Set<string>();
      for (const i of identitiesById.values()) {
        const hay = `${i.displayName ?? ''} ${i.handle ?? ''} ${i.nickname ?? ''}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        const pKey = i.personId ?? i.id;
        if (seenPerson.has(pKey)) continue;
        seenPerson.add(pKey);
        people.push({ id: i.id, match: i.handle ? `\u0001${i.handle}\u0002` : null });
        matchedIdentities.set(i.id, i);
        if (people.length >= 10) break;
      }
    }

    return jsonRes({
      hits: trimmed,
      identities: [...matchedIdentities.values()],
      people,
      next: null,
      mode: 'substring',
      top: trimmed.slice(0, 3),
    });
  }

  // ------------------------------------------------------------------ 7. Main fetch interceptor

  async function handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let u: URL;
    try {
      u = new URL(reqUrl, location.href);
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

    let m: RegExpMatchArray | null;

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
      if (boot.sync?.seq && boot.sync.seq > syncSeq) syncSeq = boot.sync.seq;
      return jsonRes({ ...boot, now: Date.now() });
    }
    if (path === '/api/inbox' && method === 'GET') {
      return jsonRes((await getInbox()) ?? { items: [], identities: [] });
    }
    if (path === '/api/sync' && method === 'POST') {
      const boot = await getBootstrap();
      const sync = boot?.sync ? { ...boot.sync, seq: Math.max(boot.sync.seq ?? 1, syncSeq) } : { v: 1, epoch: 'demo', seq: syncSeq };
      return jsonRes({ full: false, sync, events: [], timelines: [], identities: [], quoted: [] });
    }

    // --- Search ---
    if (path === '/api/search' && method === 'GET') return handleSearch(u);
    if (path === '/api/search/network' && method === 'POST') return jsonRes({ id: 'demo-net-search', done: true, hits: [], identities: [] });

    // --- Conversations & Timelines ---
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/messages$/)) && method === 'GET') {
      const cid = decodeURIComponent(m[1]);
      const page = await loadPage(convPages, 'conversations', cid);
      return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), after: num('after'), limit: Math.min(num('limit') ?? 60, 200) }));
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/stream$/)) && method === 'GET') {
      const cid = decodeURIComponent(m[1]);
      const page = await loadPage(streamPages, 'streams', cid);
      return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), limit: Math.min(num('limit') ?? 60, 200) }));
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/send$/)) && method === 'POST') {
      return handleSend(decodeURIComponent(m[1]), await readBody());
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/read$/)) && method === 'POST') {
      const cid = decodeURIComponent(m[1]);
      const b = await readBody();
      const boot = await getBootstrap();
      const conv = (boot?.conversations ?? []).find((c: any) => c.id === cid);
      if (conv && Array.isArray(conv.vantages)) {
        const upTo = typeof b?.upToTs === 'number' ? b.upToTs : Date.now();
        for (const v of conv.vantages) {
          v.unread = 0;
          v.mentions = 0;
          v.lastReadTs = Math.max(v.lastReadTs ?? 0, upTo);
        }
        queueMicrotask(() => emitEvents([{ t: 'conversation', conversation: conv }]));
      }
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/history$/)) && method === 'POST') {
      return jsonRes({ count: 0, done: true });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/typing$/)) && method === 'POST') {
      return jsonRes({ sent: false, why: 'static demo' });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/reaction-context$/)) && method === 'GET') {
      const boot = await getBootstrap();
      const cid = decodeURIComponent(m[1]);
      const conv = (boot?.conversations ?? []).find((c: any) => c.id === cid);
      return jsonRes({ accountId: conv?.vantages?.[0]?.accountId ?? null, canReact: true, custom: [] });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/mentionables$/)) && method === 'GET') {
      return jsonRes({ members: [], roles: [], channels: [], identities: [] });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/notify$/)) && method === 'GET') {
      return jsonRes({ level: 'auto', reason: 'Automatic' });
    }
    if ((m = path.match(/^\/api\/conversations\/([^/]+)\/about$/)) && method === 'GET') {
      const p = await getProfiles();
      const cid = decodeURIComponent(m[1]);
      return jsonRes(p?.convAbouts?.[cid] ?? { identities: [] });
    }
    if ((m = path.match(/^\/api\/spaces\/([^/]+)\/about$/)) && method === 'GET') {
      const p = await getProfiles();
      const sid = decodeURIComponent(m[1]);
      return jsonRes(p?.spaceAbouts?.[sid] ?? { identities: [] });
    }
    if (/^\/api\/(conversations|spaces|persons|identities)\/[^/]+\/changes$/.test(path) && method === 'GET') {
      return jsonRes({ changes: [], identities: [] });
    }

    // --- Chats (person:<id>) ---
    if ((m = path.match(/^\/api\/chats\/([^/]+)\/messages$/))) {
      const rawId = decodeURIComponent(m[1]);
      if (method === 'GET') {
        const pid = rawId.startsWith('person:') ? rawId.slice('person:'.length) : rawId;
        const page = await loadPage(personPages, 'personChats', pid);
        return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), limit: Math.min(num('limit') ?? 60, 200) }));
      }
      if (method === 'POST') {
        const b = await readBody();
        const boot = await getBootstrap();
        const pid = rawId.startsWith('person:') ? rawId.slice('person:'.length) : rawId;
        const routeConvId =
          b?.route?.conversationId ??
          (boot?.conversations ?? []).find((c: any) => c.shape === 'direct' && c.peerPersonId === pid)?.id;
        if (!routeConvId) return jsonRes({ error: 'no route for this person' }, 409);
        return handleSend(routeConvId, { ...b, accountId: b?.route?.accountId ?? b?.accountId });
      }
    }
    if ((m = path.match(/^\/api\/chats\/([^/]+)\/read$/)) && method === 'POST') {
      const rawId = decodeURIComponent(m[1]);
      const pid = rawId.startsWith('person:') ? rawId.slice('person:'.length) : rawId;
      const boot = await getBootstrap();
      const changed: unknown[] = [];
      for (const conv of boot?.conversations ?? []) {
        if (conv.peerPersonId === pid && Array.isArray(conv.vantages)) {
          for (const v of conv.vantages) {
            v.unread = 0;
            v.mentions = 0;
          }
          changed.push({ t: 'conversation', conversation: conv });
        }
      }
      if (changed.length) queueMicrotask(() => emitEvents(changed));
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/chats\/([^/]+)$/))) {
      const rawId = decodeURIComponent(m[1]);
      const prof = await getProfiles();
      if (method === 'PATCH') {
        const b = await readBody();
        if (prof?.chats?.[rawId] && b?.route !== undefined) (prof.chats[rawId] as any).chosen = b.route;
      }
      return jsonRes(prof?.chats?.[rawId] ?? { id: rawId, routes: [] });
    }
    if ((m = path.match(/^\/api\/persons\/([^/]+)\/timeline$/)) && method === 'GET') {
      const page = await loadPage(personPages, 'personChats', decodeURIComponent(m[1]));
      return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), limit: Math.min(num('limit') ?? 60, 200) }));
    }

    // --- Read all ---
    if (path === '/api/read-all') {
      if (method === 'POST') {
        const b = await readBody();
        const ids = new Set<string>(Array.isArray(b?.conversations) ? b.conversations : []);
        const boot = await getBootstrap();
        const changed: unknown[] = [];
        for (const conv of boot?.conversations ?? []) {
          if (ids.size === 0 || ids.has(conv.id)) {
            for (const v of conv.vantages ?? []) {
              v.unread = 0;
              v.mentions = 0;
            }
            changed.push({ t: 'conversation', conversation: conv });
          }
        }
        if (changed.length) queueMicrotask(() => emitEvents(changed));
        return jsonRes({ marked: changed.length, pending: 0 });
      }
      return jsonRes({ pending: 0 });
    }

    // --- Messages (react, edit, delete, context, history, reply-mark, feedback, viewed) ---
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/react$/)) && method === 'POST') {
      const msgId = decodeURIComponent(m[1]);
      const b = await readBody();
      const found = await findMessage(msgId);
      if (found) {
        const boot = await getBootstrap();
        const conv = (boot?.conversations ?? []).find((c: any) => c.id === found.convId);
        const accId = b?.accountId ?? conv?.vantages?.[0]?.accountId ?? boot?.accounts?.[0]?.id;
        const acc = (boot?.accounts ?? []).find((a: any) => a.id === accId);
        const selfId = acc?.selfIdentityId ?? 'self';
        const style = b?.style ?? 'normal';
        const reactions: any[] = Array.isArray(found.msg.reactions) ? found.msg.reactions : (found.msg.reactions = []);
        const existing = reactions.find((r) => r.key === b.key && (r.style ?? 'normal') === style);
        if (b?.remove) {
          if (existing) {
            existing.identityIds = (existing.identityIds ?? []).filter((id: string) => id !== selfId);
            existing.count = Math.max(0, (existing.count ?? 1) - 1);
            existing.me = false;
            if (existing.count <= 0) found.msg.reactions = reactions.filter((r) => r !== existing);
          }
        } else if (existing) {
          if (!existing.me) {
            existing.count = (existing.count ?? 0) + 1;
            existing.me = true;
            if (!existing.identityIds.includes(selfId)) existing.identityIds.push(selfId);
          }
        } else {
          reactions.push({ key: b.key, style, count: 1, me: true, identityIds: [selfId] });
        }
        queueMicrotask(() => emitEvents([{ t: 'message', message: found.msg, identities: [], live: true }]));
      }
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/edit$/)) && method === 'POST') {
      const msgId = decodeURIComponent(m[1]);
      const b = await readBody();
      const found = await findMessage(msgId);
      if (found && typeof b?.body === 'string') {
        found.msg.prevBody = found.msg.body;
        found.msg.body = b.body;
        found.msg.editedTs = Date.now();
        queueMicrotask(() => emitEvents([{ t: 'message', message: found.msg, identities: [], live: true }]));
      }
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/delete$/)) && method === 'POST') {
      const msgId = decodeURIComponent(m[1]);
      const found = await findMessage(msgId);
      if (found) {
        found.msg.deleted = true;
        found.msg.body = '';
        queueMicrotask(() => emitEvents([{ t: 'message.deleted', id: msgId, conversationId: found.convId }]));
      }
      return jsonRes({ ok: true });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/context$/)) && method === 'GET') {
      const found = await findMessage(decodeURIComponent(m[1]));
      if (!found) return jsonRes({ messages: [], identities: [], hasMore: false, hasNewer: false });
      const idx = found.page.messages.indexOf(found.msg);
      const start = Math.max(0, idx - 25);
      const end = Math.min(found.page.messages.length, idx + 26);
      return jsonRes({
        messages: found.page.messages.slice(start, end),
        identities: found.page.identities,
        hasMore: start > 0,
        hasNewer: end < found.page.messages.length,
      });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/(history|changes|reactors|loudness)$/))) {
      if (m[2] === 'history') return jsonRes({ versions: [], events: [] });
      if (m[2] === 'changes') return jsonRes({ changes: [], identities: [] });
      if (m[2] === 'reactors') return jsonRes({ reactors: [], identities: [] });
      return jsonRes({ loudness: 0, reasons: [] });
    }
    if ((m = path.match(/^\/api\/(mail\/)?messages\/([^/]+)\/reply-mark$/)) && method === 'POST') {
      const b = await readBody();
      const id = decodeURIComponent(m[2]);
      const found = await findMessage(id);
      if (found) {
        if (b?.mark === null) delete found.msg.replyMark;
        else found.msg.replyMark = b?.mark;
        queueMicrotask(() => emitEvents([{ t: 'message', message: found.msg, identities: [], live: true }]));
      }
      return jsonRes({ ok: true, mark: b?.mark ?? null, marked: [id] });
    }
    if (path === '/api/reply-mark' && method === 'POST') {
      const b = await readBody();
      return jsonRes({ ok: true, mark: b?.mark ?? null, marked: Array.isArray(b?.ids) ? b.ids : [], kind: b?.targetKind === 'mail' ? 'mail' : 'message' });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/feedback$/)) && method === 'POST') {
      const b = await readBody();
      return jsonRes({ ok: true, marks: b });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/viewed$/)) && method === 'POST') {
      return jsonRes({ sent: true });
    }
    if ((m = path.match(/^\/api\/messages\/([^/]+)\/unread$/)) && method === 'POST') {
      return jsonRes({ ok: true });
    }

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
        const page = await loadPage(mailChatPages, 'mailChats', id);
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
        return jsonRes({ threads, next: null, server: { state: 'done', count: 0 } });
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
    if (path === '/api/people/clocks' && method === 'GET') {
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
    if (path === '/api/persons/candidates' && method === 'GET') return jsonRes({ candidates: [], identities: [] });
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

    // --- Extras (attention, foryou, notices, matches, calls, surfaces, settings, etc.) ---
    const extras = await getExtras();
    if (path === '/api/attention/waiting' && method === 'GET') return jsonRes({ waiting: false });
    if (path === '/api/attention' && method === 'GET') return jsonRes(extras?.attention ?? { now: Date.now(), items: [] });
    if (path === '/api/attention/model' && method === 'GET') return jsonRes(extras?.attentionModel ?? { mode: 'off' });
    if (path === '/api/attention/report' && method === 'GET') return jsonRes(extras?.attentionReport ?? {});
    if (path === '/api/attention/needs-reply' && method === 'GET') return jsonRes(extras?.attentionNeedsReply ?? { days: [], bins: [] });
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
      const host = (extras ?? (window as any)) as any;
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
          id: `demo-sched-${++synthSeq}`,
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
    if (path === '/api/triage/policy' && method === 'GET') return jsonRes(extras?.triagePolicy ?? { factors: [], rejected: [], votes: 0, errors: 0, baseline: 0, thresholds: { alert: 0.5, important: 0.5 }, bars: { direct: 0.5, other: 0.5 }, preview: [], learnedAt: null, lastReason: null });
    if (path === '/api/model/scores' && method === 'GET') return jsonRes(extras?.modelScores ?? { days: [] });
    if (path === '/api/loudness/state' && method === 'GET') return jsonRes(extras?.loudnessState ?? {});
    if (path === '/api/loudness/prefs' && method === 'PUT') {
      const patch = await readBody();
      if (extras) {
        const cur = (extras.loudnessState as any) ?? {};
        extras.loudnessState = { ...cur, prefs: { ...(cur.prefs ?? {}), ...patch } };
      }
      return jsonRes(extras?.loudnessState ?? { prefs: patch });
    }
    if (path === '/api/loudness/feed' && method === 'GET') return jsonRes(extras?.loudnessFeed ?? { items: [] });
    if (path === '/api/loudness/feed/count' && method === 'GET') return jsonRes(extras?.loudnessFeedCount ?? { count: 0 });
    if (path === '/api/directory/stats' && method === 'GET') return jsonRes(extras?.directoryStats ?? {});
    if (path === '/api/arrange' || (path === '/api/usage' && method === 'GET')) {
      const defaultSort = { rail: 'manual', directs: 'smart', channels: 'manual', folder: 'manual' };
      const host = (extras ?? (window as any)) as any;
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
    if (path === '/api/accounts/kinds' && method === 'GET') return jsonRes(extras?.accountsKinds ?? { kinds: null, url: null });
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
    if (path === '/api/rules' && method === 'PUT') {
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

    // --- Unhandled /api/* fallback ---
    if (method === 'GET' || method === 'HEAD') return jsonRes({ error: 'Not available in static demo' }, 404);
    return jsonRes({ error: 'Not available in static demo' }, 501);
  }

  window.fetch = handleFetch as typeof fetch;

  // ------------------------------------------------------------------ 8. Wrapper postMessage bridge

  installHashBridge(
    {
      getHash: () => location.hash,
      setHash: (h) => {
        location.hash = h;
      },
      getHref: () => location.href,
      hasParent: () => window.parent !== window,
      postToParent: (msg) => window.parent.postMessage(msg, '*'),
      addEventListener: (type, fn) => window.addEventListener(type, fn),
      removeEventListener: (type, fn) => window.removeEventListener(type, fn),
      history,
      onTheme: (theme) => {
        const nextUrl = new URL(location.href);
        if (nextUrl.searchParams.get('theme') === theme) return;
        nextUrl.searchParams.set('theme', theme);
        location.replace(nextUrl.toString());
      },
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      queueMicrotask: (fn) => queueMicrotask(fn),
    },
    sideHint,
  );

  installActionSync({
    side: sideHint,
    initialEnabled: pageParams.get('syncActions') !== '0',
  });
})();
