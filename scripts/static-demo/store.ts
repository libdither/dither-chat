import type { DemoManifest, ExtrasBundle, FeedBundle, GraphBundle, MailBundle, ProfilesBundle } from './types.ts';

export type FetchData = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type DemoStore = ReturnType<typeof createDemoStore>;

export const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

/** Per-frame mutable pages, uploads and live event sequence. Fetch JSON once, even on concurrent reads. */
export function createDemoStore(baseUrl: URL, realFetch: FetchData, broadcast: (payload: string) => void) {
  let syncSeq = 1;
  function emitEvents(events: unknown[]): void {
    const payload = JSON.stringify([...events, { t: 'sync', seq: ++syncSeq }]);
    broadcast(payload);
  }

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

  const pages = {
    conversations: new Map<string, Promise<MutablePage>>(),
    streams: new Map<string, Promise<MutablePage>>(),
    personChats: new Map<string, Promise<MutablePage>>(),
    mailChats: new Map<string, Promise<MutablePage>>(),
  };

  async function loadPage(indexKey: keyof typeof pages, id: string): Promise<MutablePage> {
    const cache = pages[indexKey];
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

  let synthSeq = 0;

  async function findMessage(messageId: string): Promise<{ page: MutablePage; msg: any; convId: string } | null> {
    const manifest = await getManifest();
    for (const cid of Object.keys(manifest?.conversations ?? {})) {
      const p = await loadPage('conversations', cid);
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

    const page = await loadPage('conversations', convId);
    page.messages.push(msg);
    if (selfIdent && !page.identities.some((i: any) => i.id === selfIdent.id)) page.identities.push(selfIdent);

    // Mirror into person chat if direct conversation
    if (conv.peerPersonId) {
      const pPage = await loadPage('personChats', conv.peerPersonId);
      pPage.messages.push(msg);
      if (selfIdent && !pPage.identities.some((i: any) => i.id === selfIdent.id)) pPage.identities.push(selfIdent);
    }
    // Mirror into parent channel stream if thread
    if (conv.parentId) {
      const sPage = await loadPage('streams', conv.parentId);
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
    const pages = await Promise.all(convIds.map((cid) => loadPage('conversations', cid).then((p) => ({ cid, p }))));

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

  return {
    getManifest, getBootstrap, getInbox, getMail, getFeed, getGraph, getProfiles, getExtras,
    loadPage, sliceMessages,
    uploads, handleUploadStart, uploadView, findMessage, handleSend, handleSearch, emitEvents,
    get syncSeq() { return syncSeq; },
    advanceSync(seq: number) { if (seq > syncSeq) syncSeq = seq; },
    nextId: () => ++synthSeq,
    fallback: {},
  };
}
