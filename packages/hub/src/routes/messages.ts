/**
 * Message, conversation-message, search, send-queue, post, event, feed, reply-mark, and translation routes.
 */
import type * as P from '@dither-chat/protocol';
import { CUT_QUALITIES as P_CUT_QUALITIES, CUT_WAITS, http, NETWORK_META, NETWORKS, postIdOf } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { previewWindow } from '../arrived.ts';
import { bearerOf, cookieOf } from '../auth.ts';
import { parseCursor } from '../chats.ts';
import { chatElsewhere } from '../elsewhere.ts';
import { feedRefusalFor, isFeed } from '../feed.ts';
import { forwardMessage } from '../forward.ts';
import { mailAttention } from '../mail/attention.ts';
import { mailElsewhere } from '../mail/chatpage.ts';
import { mailPlaces } from '../mail/places.ts';
import { lowerForSend } from '../mentionrefs.ts';
import { mentionables } from '../mentions.ts';
import { PostsError } from '../posts.ts';
import { reactionOrder } from '../reaction-order.ts';
import type { ReplyMark } from '../replymarks.ts';
import type { Router } from '../router.ts';
import { SearchCalledOff, type SearchAsk } from '../search-thread.ts';
import type { QueueBody } from '../sendqueue.ts';
import { TranslateError } from '../translate.ts';
import { markUnreadFrom } from '../unread.ts';
import type { Events } from '../events.ts';
import type { Follows } from '../follows.ts';
import type { NetSearch } from '../netsearch.ts';
import type { Posts } from '../posts.ts';
import type { ReplyMarks } from '../replymarks.ts';
import type { SearchThread } from '../search-thread.ts';
import type { Timelines } from '../timelines.ts';
import type { LinkPreviews } from '../unfurl.ts';
import type { Translator } from '../translate.ts';
import { route } from './contract.ts';
import type { RouteHelpers, ServerOpts } from './core.ts';

export interface MessagesRouteContext extends Pick<RouteHelpers, 'store' | 'sup' | 'triage' | 'uploads' | 'queue' | 'flush' | 'readConversation' | 'queueSend'> {
  readonly opts: Pick<ServerOpts, 'mail' | 'readQueue' | 'clock' | 'reactionVectors'>;
  readonly netsearch: NetSearch;
  readonly searchThread: SearchThread | null;
  readonly posts: Posts;
  readonly follows: Follows;
  readonly timelines: Timelines;
  readonly events: Events;
  readonly translator: Translator;
  readonly previews: LinkPreviews;
  readonly marks: ReplyMarks;
  pickAccount(conversationId: string, requested?: string): string | null;
  sendRefusal(conversationId: string, accountId: string | null): string | null;
  mediaBytes(raw: string, accountId: string | null): Promise<{ bytes: Uint8Array; mime: string } | null>;
  typing(conversationId: string, requested: string | undefined, stop: boolean): { sent: boolean; accountId?: string; why?: string };
  viewed(messageId: string): { sent: boolean; why?: string };
  resetSession(conversationId: string, requested?: string): Promise<{ ok: true } | { error: string; status: number }>;
}

export function registerMessageRoutes<C extends MessagesRouteContext>(router: Router<C>): void {
  // Reply marks (registered before /api/mail mount so /api/mail/messages/:id/reply-mark matches first).
  router.post(/^\/api\/(mail\/)?messages\/([\w-]+)\/reply-mark$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<{ mark?: unknown; surface?: unknown; device?: unknown }>();
    if (b.mark !== null && b.mark !== 'none' && b.mark !== 'needs') return bad('Say mark: "none", "needs" or null');
    const o = { surface: typeof b.surface === 'string' ? b.surface : 'message', device: typeof b.device === 'string' ? b.device : null };
    if (match[1]) {
      const r = ctx.opts.mail ? ctx.marks.setMail(match[2]!, b.mark as ReplyMark | null, o) : null;
      if (!r) return bad('No such mail message from someone else', 404);
      mailAttention(ctx.opts.mail)?.marked(r.threadId);
      ctx.flush();
      return ok({ mark: b.mark, marked: [match[2]!] });
    }
    const r = ctx.marks.setMessage(match[2]!, b.mark as ReplyMark | null, o);
    if (!r) return bad('No such message from someone else', 404);
    ctx.flush();
    return ok({ mark: b.mark, marked: r.marked });
  });

  router.post('/api/reply-mark', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ targetKind?: unknown; ids?: unknown; mark?: unknown; device?: unknown }>();
    if (b.mark !== 'none' && b.mark !== 'needs' && b.mark !== null) return bad('Say mark: "none", "needs" or null');
    const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string').slice(0, 50) : [];
    if (!ids.length) return bad('Say which conversations (ids)');
    const o = { surface: 'row', device: typeof b.device === 'string' ? b.device : null };
    if (b.targetKind === 'mail') {
      if (!ctx.opts.mail) return bad('mail is off on this hub', 404);
      const marked = ids.flatMap((t) => ctx.marks.setMailRow(t, b.mark as ReplyMark | null, o).marked);
      for (const t of ids) mailAttention(ctx.opts.mail)?.marked(t);
      ctx.flush();
      return ok({ mark: b.mark, marked, kind: 'mail' });
    }
    const r = ctx.marks.setRow(ids, b.mark as ReplyMark | null, o);
    ctx.flush();
    return ok({ mark: b.mark, marked: r.marked, kind: 'message' });
  });

  // Search (network + local)
  router.post('/api/search/network', async ({ ctx, json, ok }) => ok(ctx.netsearch.start((await json<{ q?: string }>()).q ?? '')));

  router.post(/^\/api\/search\/network\/([\w-]+)\/more$/, async ({ match, ctx, ok, bad }) => {
    const v = await ctx.netsearch.more(match[1]!);
    return v ? ok(v) : bad('that search is over; search again', 404);
  });

  router.get(/^\/api\/search\/network\/([\w-]+)$/, ({ match, ctx, ok, bad }) => {
    const v = ctx.netsearch.view(match[1]!);
    return v ? ok(v) : bad('that search is over; search again', 404);
  });

  router.get('/api/search', async ({ req, url, num, ctx, ok, bad }) => {
    const ask: SearchAsk = {
      q: url.searchParams.get('q') ?? '',
      limit: Math.min(num('limit') ?? 40, 100),
      cursor: url.searchParams.get('cursor'),
      context: num('context') ?? 0,
      typing: url.searchParams.get('typing') === '1',
    };
    if (!ctx.searchThread) return ok(ctx.store.search(ask.q, ask.limit, ask.cursor, ask.context, { typing: ask.typing }));
    try {
      return ok(await ctx.searchThread.search(ask, { key: cookieOf(req) ?? bearerOf(req) ?? '', signal: req.signal }));
    } catch (e) {
      if (e instanceof SearchCalledOff) return bad(e.message, 409);
      throw e;
    }
  });

  // A phone may have slept through an account going offline. Check again on a tap, without
  // contacting an adapter or receiving invite codes, phone numbers or profile links.
  router.post('/api/links/check', async ({ ctx, json, ok, bad }) => {
    const { network, message } = await json<{ network: P.Network; message?: string }>();
    if (!NETWORKS.includes(network)) return bad('Unknown network');
    if (message !== undefined && (!['discord', 'matrix'].includes(network) || typeof message !== 'string' || !message || message.length > 2048)) return bad('Invalid message');
    const accounts = ctx.store.accounts()
      .filter((a) => a.network === network && a.enabled && a.status === 'online' && ctx.sup.online(a.id))
      .map((a) => ({ id: a.id, capabilities: JSON.parse(a.capabilities) as P.Capability[] }));
    const target = message && accounts.length
      ? ctx.store.one('SELECT id, conversation_id AS conversationId FROM message WHERE id = ?', hubId('msg', network, message))
      : null;
    return ok({ accounts, target });
  });

  // Individual message operations
  router.get(/^\/api\/messages\/([\w-]+)\/context$/, ({ match, num, ctx, ok, bad }) => {
    const preview = num('preview') === 1;
    const page = ctx.store.messageContext(match[1]!, preview ? 5 : Math.min(num('around') ?? 30, 100));
    if (preview && page) return ok(previewWindow(page, match[1]!) ?? {});
    return page ? ok(page) : bad('no such message', 404);
  });

  router.get(/^\/api\/messages\/([\w-]+)\/changes$/, ({ match, ctx, ok, bad, url }) => {
    const s = ctx.store;
    const changes = s.messageChanges(match[1]!, url.searchParams.get('account') ?? undefined);
    if (!changes) return bad('no such message', 404);
    const named = new Set(changes.flatMap((c) => [c.identityId, c.actorId].filter((x): x is string => !!x)));
    return ok({ changes, identities: s.identitiesByIds(named) });
  });

  router.get(/^\/api\/messages\/([\w-]+)\/history$/, ({ match, ctx, ok, bad }) => {
    const h = ctx.store.messageHistory(match[1]!);
    return h ? ok(h) : bad('no such message', 404);
  });

  router.get(/^\/api\/messages\/([\w-]+)\/thread$/, async ({ match, ctx, ok, bad }) => {
    const n = ctx.store.nativeOf('message', match[1]!);
    const post = n ? postIdOf(n.nativeId) : null;
    if (!n || !post) return bad('not a post', 404);
    try {
      const v = await ctx.posts.thread(n.network, post);
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, 502);
    }
  });

  router.post(/^\/api\/messages\/([\w-]+)\/forward$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<P.ForwardRequest>();
    const r = await forwardMessage(
      {
        store: ctx.store,
        uploads: ctx.uploads,
        online: (a) => ctx.sup.online(a),
        command: (a, c, t) => ctx.sup.command(a, c, t),
        pickAccount: (c, a) => ctx.pickAccount(c, a),
        sendRefusal: (c, a) => ctx.sendRefusal(c, a),
        media: (raw, a) => ctx.mediaBytes(raw, a),
      },
      match[1]!,
      { targets: Array.isArray(b.targets) ? b.targets : [], note: b.note },
    );
    ctx.flush();
    return 'error' in r ? bad(r.error, r.status) : ok({ results: r });
  });

  router.post(/^\/api\/messages\/([\w-]+)\/unread$/, ({ match, ctx, ok, bad }) => {
    const r = markUnreadFrom(ctx.store, ctx.sup, match[1]!);
    if (!r) return bad('no such message', 404);
    ctx.flush();
    return ok(r);
  });

  route(router, http.reactionOrder, async ({ params, ctx, json, ok }) => {
    const { keys } = await json();
    return ok(reactionOrder(ctx.store, ctx.opts.reactionVectors, params.id, keys));
  });

  router.post(/^\/api\/messages\/([\w-]+)\/react$/, async ({ match, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const b = await json<{ key: string; remove?: boolean; style?: P.ReactionStyle; accountId?: string }>();
    if (!b.key) return bad('nothing to react with');
    const msg = s.one<{ conversation_id: string; native_id: string }>('SELECT conversation_id, native_id FROM message WHERE id = ?', match[1]!);
    if (!msg) return bad('no such message', 404);
    const conv = s.nativeOf('conversation', msg.conversation_id)!;
    if (isFeed(s.db, msg.conversation_id)) return bad(feedRefusalFor(s.db, msg.conversation_id)!, 409);
    const style = b.style ?? 'normal';
    const accountId = (b.remove && s.reactionAccount(match[1]!, b.key, style)) || ctx.pickAccount(msg.conversation_id, b.accountId);
    if (!accountId) return bad('no connected account can react here', 409);
    await ctx.sup.command(accountId, { t: 'react', conversation: conv.nativeId, message: msg.native_id, key: b.key, remove: b.remove, style, emoji: s.customEmoji(conv.network, b.key) });
    ctx.flush();
    return ok({ ok: true, accountId });
  });

  router.get(/^\/api\/messages\/([\w-]+)\/reactors$/, async ({ match, url, ctx, ok, bad }) => {
    const s = ctx.store;
    const key = url.searchParams.get('key') ?? '';
    const style = (url.searchParams.get('style') ?? 'normal') as P.ReactionStyle;
    const msg = s.one<{ conversation_id: string; native_id: string }>('SELECT conversation_id, native_id FROM message WHERE id = ?', match[1]!);
    if (!msg) return bad('no such message', 404);
    const before = s.messageView(match[1]!)?.reactions.find((r) => r.key === key && r.style === style);
    if (before && before.count > before.identityIds.length) {
      const conv = s.nativeOf('conversation', msg.conversation_id)!;
      const accountId = ctx.pickAccount(msg.conversation_id);
      const acc = accountId ? s.account(accountId) : null;
      if (acc && ctx.sup.online(acc.id)) {
        const r = await ctx.sup.command<{ authors?: string[]; at?: Record<string, number> }>(acc.id, { t: 'reactors', conversation: conv.nativeId, message: msg.native_id, key, style }, 20_000).catch(() => null);
        if (r?.authors?.length) s.addKnownReactors(acc, match[1]!, key, style, r.authors, r.at);
        ctx.flush();
      }
    }
    return ok(s.reactorsView(match[1]!, key, style));
  });

  router.post(/^\/api\/messages\/([\w-]+)\/(edit|delete)$/, async ({ match, ctx, json, ok, bad }) => {
    const s = ctx.store;
    const edit = match[2] === 'edit';
    const b = await json<{ body?: string }>();
    if (edit && !b.body?.trim()) return bad('empty message');
    const msg = s.one<{ conversation_id: string; native_id: string; author_id: string }>('SELECT conversation_id, native_id, author_id FROM message WHERE id = ?', match[1]!);
    if (!msg) return bad('no such message', 404);
    if (isFeed(s.db, msg.conversation_id)) return bad(feedRefusalFor(s.db, msg.conversation_id)!, 409);
    const acc = s.accounts().find((a) => a.self_identity === msg.author_id);
    if (!acc) return bad('this message is not yours', 403);
    if (!(JSON.parse(acc.capabilities) as P.Capability[]).includes(edit ? 'edit' : 'redact')) return bad(`${NETWORK_META[acc.network].name} does not support this here`, 409);
    if (!ctx.sup.online(acc.id)) return bad(`${acc.label} is not connected`, 409);
    const conversation = s.nativeOf('conversation', msg.conversation_id)!.nativeId;
    const text = edit ? lowerForSend(s, msg.conversation_id, JSON.parse(acc.capabilities), b.body!) : '';
    await ctx.sup.command(acc.id, edit ? { t: 'edit', conversation, message: msg.native_id, body: text } : { t: 'redact', conversation, message: msg.native_id });
    ctx.flush();
    return ok();
  });

  router.post(/^\/api\/messages\/([\w-]+)\/viewed$/, ({ match, ctx, ok }) => ok(ctx.viewed(match[1]!)));

  // Conversation messages, send, read, history, typing, reset-session, reaction-context, mentionables
  router.get(/^\/api\/conversations\/([\w-]+)\/messages$/, ({ match, url, num, ctx, ok }) => {
    const s = ctx.store;
    const limit = Math.min(num('limit') ?? 60, 200);
    const after = parseCursor(url.searchParams.get('after'));
    if (after) return ok(s.messagesAfter(match[1]!, after, limit));
    const before = parseCursor(url.searchParams.get('before'));
    const page = s.messages(match[1]!, before, limit);
    // Skip full 7-query conversationView() assembly on channels, groups, and threads: only direct chats show elsewhere.
    const shape = s.one<{ shape: string }>('SELECT shape FROM conversation WHERE id = ?', match[1]!)?.shape;
    if (shape === 'direct') {
      const conv = s.conversationView(match[1]!);
      if (conv?.peerPersonId && !s.one('SELECT 1 FROM person WHERE id = ? AND is_self = 1', conv.peerPersonId)) {
        const lo = page.hasMore && page.messages.length ? page.messages[0]!.ts : 0;
        const hi = before?.ts ?? Number.MAX_SAFE_INTEGER;
        const places = mailPlaces(ctx.opts.mail);
        const mail = places?.chat ? mailElsewhere(ctx.opts.mail!, places, s, conv.peerPersonId, lo, hi) : [];
        const chat = chatElsewhere(s, conv.peerPersonId, lo, hi, { triage: ctx.triage });
        const elsewhere = [...mail, ...chat].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
        if (elsewhere.length) return ok({ ...page, elsewhere });
      }
    }
    return ok(page);
  });

  route(router, http.linkPreview, async ({ params, ctx, json, ok, bad }) => {
    const { accountId, url } = await json();
    const refused = ctx.sendRefusal(params.id, accountId);
    if (refused) return bad(refused, 409);
    const card = await ctx.previews.get(ctx.store.account(accountId), url).catch(() => null);
    return ok(card, 200, { 'cache-control': 'no-store' });
  });

  router.post(/^\/api\/conversations\/([\w-]+)\/send$/, async ({ match, ctx, json }) => ctx.queueSend(match[1]!, await json<QueueBody>()));

  router.post(/^\/api\/conversations\/([\w-]+)\/read$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<{ upToTs?: number }>();
    if (b.upToTs != null && !Number.isFinite(b.upToTs)) return bad('Invalid read position');
    ctx.readConversation(match[1]!, b.upToTs);
    ctx.flush();
    return ok();
  });

  router.post(/^\/api\/conversations\/([\w-]+)\/history$/, async ({ match, ctx, json, ok }) => {
    const s = ctx.store;
    const b = await json<{ beforeTs?: number; limit?: number }>();
    const conv = s.nativeOf('conversation', match[1]!);
    const accountId = ctx.pickAccount(match[1]!);
    if (!conv || !accountId || isFeed(s.db, match[1]!)) return ok({ count: 0, done: true });
    const r = await ctx.sup.command(accountId, { t: 'history', conversation: conv.nativeId, beforeTs: b.beforeTs, limit: b.limit ?? 50 }, 60_000).catch((e) => ({ error: String(e.message) }));
    // The next page must order any backfilled originals after earlier visibility decisions.
    if (!s.dirty.empty) ctx.flush();
    return ok(r ?? { count: 0, done: true });
  });

  router.post(/^\/api\/conversations\/([\w-]+)\/typing$/, async ({ match, ctx, json, ok }) => {
    const b = await json<{ accountId?: string; stop?: boolean }>();
    return ok(ctx.typing(match[1]!, b.accountId, !!b.stop));
  });

  router.post(/^\/api\/conversations\/([\w-]+)\/reset-session$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<{ accountId?: string }>();
    const r = await ctx.resetSession(match[1]!, b.accountId);
    ctx.flush();
    return 'error' in r ? bad(r.error, r.status) : ok(r);
  });

  router.get(/^\/api\/conversations\/([\w-]+)\/mentionables$/, async ({ match, url, ctx, ok, bad }) => {
    const v = await mentionables(
      { store: ctx.store, online: (a) => ctx.sup.online(a), command: (a, c, t) => ctx.sup.command(a, c, t), pickAccount: (c, a) => ctx.pickAccount(c, a) },
      match[1]!,
      url.searchParams,
    );
    return v ? ok(v) : bad('no such conversation', 404);
  });

  router.get(/^\/api\/conversations\/([\w-]+)\/reaction-context$/, async ({ match, url, ctx, ok, bad }) => {
    const s = ctx.store;
    const conv = s.nativeOf('conversation', match[1]!);
    if (!conv) return bad('no such conversation', 404);
    const accountId = ctx.pickAccount(match[1]!, url.searchParams.get('account') ?? undefined);
    if (isFeed(s.db, match[1]!)) return ok({ accountId, canReact: false, reason: feedRefusalFor(s.db, match[1]!)!, custom: [] } satisfies P.ReactionContextView);
    if (!accountId || !ctx.sup.online(accountId)) return ok({ accountId, canReact: false, reason: 'No connected account can react here.', custom: [] } satisfies P.ReactionContextView);
    const ctxData = await ctx.sup.command<P.ReactionContext>(accountId, { t: 'reactionContext', conversation: conv.nativeId }, 15_000).catch(() => null);
    return ok(s.reactionContextView(accountId, conv.network, ctxData ?? { canReact: true, custom: [] }));
  });

  // Send queue controls & read-all
  router.post(/^\/api\/sends\/([\w~#.:-]+)$/, async ({ match, ctx, json, ok, bad }) => {
    const b = await json<Partial<P.SendAction>>();
    try {
      return ok(ctx.queue.act(match[1]!, b.action as P.SendAction['action'], b.body));
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  router.get('/api/send-settings', ({ ctx, ok }) => ok(ctx.queue.settings()));
  router.put('/api/send-settings', async ({ ctx, json, ok, bad }) => {
    try {
      return ok(ctx.queue.setSettings(await json<Partial<P.SendSettings>>()));
    } catch (e) {
      return bad((e as Error).message, (e as { status?: number }).status ?? 500);
    }
  });

  router.get('/api/sending/cut', ({ ctx, ok }) => ok(ctx.store.cutSettings()));
  router.put('/api/sending/cut', async ({ ctx, json, ok, bad }) => {
    const b = await json<Partial<P.CutSettings>>();
    if (!CUT_WAITS.includes(b.afterMs as number | null)) return bad(`afterMs: one of ${CUT_WAITS.join(', ')}`);
    if (!P_CUT_QUALITIES.includes(b.atLeast as P.CutQuality) || b.atLeast === 'full') return bad('atLeast: preview, fair or good');
    ctx.store.setCutSettings({ afterMs: b.afterMs as number | null, atLeast: b.atLeast as P.CutQuality });
    return ok(ctx.store.cutSettings());
  });

  router.get('/api/read-all', ({ ctx, ok, bad }) => {
    const q = ctx.opts.readQueue;
    if (!q) return bad('not available', 404);
    return ok({ pending: q.pending() });
  });

  router.post('/api/read-all', async ({ ctx, json, ok, bad }) => {
    const q = ctx.opts.readQueue;
    if (!q) return bad('not available', 404);
    const b = await json<{ conversations?: string[] }>();
    if (!Array.isArray(b.conversations)) return bad('which conversations?');
    const marked = q.add(b.conversations, ctx.opts.clock?.now());
    ctx.flush();
    return ok({ marked, pending: q.pending() });
  });

  // Posts (threads, reactions, voting, publishing, following, deleting, activity)
  router.get(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/thread$/, async ({ match, url, ctx, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const cursor = url.searchParams.get('cursor') ?? undefined;
    if (cursor && cursor.length > 2000) return bad('cursor: too long');
    try {
      const v = await ctx.posts.thread(network, match[2]!, cursor, url.searchParams.get('fresh') === '1');
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, 502);
    }
  });

  router.post(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/act$/, async ({ match, ctx, json, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const b = await json<{ act?: unknown; account?: unknown }>();
    try {
      const r = await ctx.posts.act(network, match[2]!, String(b.act ?? '') as P.PostAct, typeof b.account === 'string' && b.account ? b.account : undefined);
      ctx.timelines.noteAct(r.accountId, network, match[2]!, r.viewer);
      ctx.flush();
      return ok(r);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/vote$/, async ({ match, ctx, json, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const b = await json<{ options?: unknown; account?: unknown }>();
    try {
      const r = await ctx.posts.vote(network, match[2]!, b.options, typeof b.account === 'string' && b.account ? b.account : undefined);
      if (r.post.poll) ctx.timelines.notePoll(r.accountId, network, match[2]!, r.post.poll);
      ctx.flush();
      return ok(r);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post(/^\/api\/posts\/([a-z]+)\/publish$/, async ({ match, ctx, json, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const b = await json<{ text?: unknown; replyTo?: unknown; quote?: unknown; key?: unknown; account?: unknown; warning?: unknown; poll?: unknown }>();
    try {
      const v = await ctx.posts.publish(network, {
        text: b.text,
        replyTo: b.replyTo,
        quote: b.quote,
        key: b.key,
        account: b.account,
        warning: b.warning,
        ...(b.poll !== undefined && b.poll !== null ? { poll: b.poll } : {}),
      });
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.on(['GET', 'PUT', 'DELETE'], /^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/follow$/, async ({ match, method, ctx, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    try {
      if (method === 'GET') {
        const f = ctx.follows.state(network, match[2]!, true);
        return f ? ok(f) : bad('That post is not followed.', 404);
      }
      const f = method === 'PUT' ? await ctx.follows.follow(network, match[2]!) : ctx.follows.unfollow(network, match[2]!);
      ctx.flush();
      return ok(f);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/delete$/, async ({ match, ctx, json, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const b = await json<{ account?: unknown }>();
    try {
      const r = await ctx.posts.unpublish(network, match[2]!, typeof b.account === 'string' && b.account ? b.account : undefined);
      ctx.flush();
      return ok(r);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.get(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/reactors$/, async ({ match, url, ctx, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    const kind = url.searchParams.get('kind') === 'repost' ? 'repost' : 'like';
    const cursor = url.searchParams.get('cursor') ?? undefined;
    if (cursor && cursor.length > 2000) return bad('cursor: too long');
    try {
      return ok(await ctx.posts.reactors(network, match[2]!, kind, cursor));
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.get(/^\/api\/posts\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/activity$/, ({ match, ctx, ok, bad }) => {
    const network = match[1] as P.Network;
    if (!(network in NETWORK_META)) return bad('no such network', 404);
    return ok(ctx.store.postActivity(network, match[2]!));
  });

  // Events
  router.get(/^\/api\/events\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})$/, ({ match, url, ctx, ok, bad }) => {
    try {
      return ok(ctx.events.page(match[1]!, match[2]!, url.searchParams.get('account')));
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post(/^\/api\/events\/([a-z]+)\/([A-Za-z0-9_.~:-]{1,120})\/rsvp$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      const v = await ctx.events.rsvp(match[1]!, match[2]!, await json<unknown>());
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  // Feed timelines, mixes, drafts
  router.get('/api/feed/sources', ({ ctx, ok, bad }) => {
    try {
      return ok(ctx.timelines.sources());
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.get('/api/feed/entries', ({ url, ctx, ok, bad }) => {
    try {
      const before = url.searchParams.get('before');
      return ok(ctx.timelines.entries(url.searchParams.get('source') ?? 'following', before !== null && before !== '' ? Number(before) : undefined));
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post('/api/feed/read', async ({ ctx, json, ok, bad }) => {
    try {
      const b = await json<{ source?: unknown; older?: unknown }>();
      const v = await ctx.timelines.read(typeof b.source === 'string' ? b.source : 'following', b.older === true);
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.post('/api/feed/publish', async ({ ctx, json, ok, bad }) => {
    try {
      const v = await ctx.timelines.publish(await json<unknown>());
      ctx.flush();
      return ok(v);
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.put(/^\/api\/feed\/mixes\/([\w-]{1,40})$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      return ok(ctx.timelines.saveMix(match[1]!, await json<unknown>()));
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.delete(/^\/api\/feed\/mixes\/([\w-]{1,40})$/, ({ match, ctx, ok, bad }) => {
    try {
      ctx.timelines.dropMix(match[1]!);
      return ok({ ok: true });
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.get('/api/feed/drafts', ({ ctx, ok, bad }) => {
    try {
      return ok({ drafts: ctx.timelines.drafts() });
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.put(/^\/api\/feed\/drafts\/([\w-]{6,64})$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      return ok(ctx.timelines.saveDraft(match[1]!, await json<unknown>()));
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  router.delete(/^\/api\/feed\/drafts\/([\w-]{6,64})$/, ({ match, ctx, ok, bad }) => {
    try {
      ctx.timelines.dropDraft(match[1]!);
      return ok({ ok: true });
    } catch (e) {
      return bad((e as Error).message, e instanceof PostsError ? e.status : 500);
    }
  });

  // Translation
  router.get('/api/translate/settings', ({ ctx, ok, bad }) => {
    try {
      return ok({ settings: ctx.translator.settings(), networks: ctx.translator.networks() });
    } catch (e) {
      return bad((e as Error).message, e instanceof TranslateError ? e.status : 500);
    }
  });

  router.put('/api/translate/settings', async ({ ctx, json, ok, bad }) => {
    try {
      ctx.translator.setSettings(await json<Record<string, unknown>>());
      return ok({ settings: ctx.translator.settings(), networks: ctx.translator.networks() });
    } catch (e) {
      return bad((e as Error).message, e instanceof TranslateError ? e.status : 500);
    }
  });

  router.post('/api/translate', async ({ ctx, json, ok, bad }) => {
    const b = await json<{ items?: unknown; to?: unknown }>();
    try {
      return ok(await ctx.translator.translate(b.items, b.to));
    } catch (e) {
      return bad((e as Error).message, e instanceof TranslateError ? e.status : 500);
    }
  });
}
