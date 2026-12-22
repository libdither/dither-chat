import { jsonRes, type DemoStore } from './store.ts';
import type { ApiRequest } from './types.ts';

export async function timelineRoutes(state: DemoStore, { u, path, method, readBody, num }: ApiRequest): Promise<Response | undefined> {
  const { getBootstrap, getProfiles, loadPage, sliceMessages, findMessage, handleSend, emitEvents } = state;
  let m: RegExpMatchArray | null;

  // --- Conversations & Timelines ---
  if ((m = path.match(/^\/api\/conversations\/([^/]+)\/messages$/)) && method === 'GET') {
    const cid = decodeURIComponent(m[1]);
    const page = await loadPage('conversations', cid);
    return jsonRes(sliceMessages(page, { before: u.searchParams.get('before'), after: num('after'), limit: Math.min(num('limit') ?? 60, 200) }));
  }
  if ((m = path.match(/^\/api\/conversations\/([^/]+)\/stream$/)) && method === 'GET') {
    const cid = decodeURIComponent(m[1]);
    const page = await loadPage('streams', cid);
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
      const page = await loadPage('personChats', pid);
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
    const page = await loadPage('personChats', decodeURIComponent(m[1]));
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
}
