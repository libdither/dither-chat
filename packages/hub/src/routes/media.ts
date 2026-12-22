/**
 * Media, uploads, transforms, attachment info, stickers, GIFs, and stories routes.
 */
import { MAX_UPLOAD, UPLOAD_CHUNK } from '@dither-chat/protocol';
import { MediaError } from '../media.ts';
import { infoFor } from '../mediainfo.ts';
import { HttpError, type Router } from '../router.ts';
import { cleanFileName } from '../uploads.ts';
import type { MediaInfo } from '../mediainfo.ts';
import type { TransformManager } from '../transform.ts';
import type { RouteHelpers } from './core.ts';

export interface MediaRouteContext extends Pick<RouteHelpers, 'store' | 'uploads' | 'kinds'> {
  readonly transforms: TransformManager;
  readonly mediaInfo: MediaInfo;
  archiveOne(url: string, accountId: string | null, from?: string): Promise<boolean>;
  resolveTransformTarget(b: { targetBytes?: number; conversationId?: string; accountId?: string }): number | null;
  serveUploadFile(req: Request, id: string): Response;
}

function uploadFail(e: unknown): Response {
  if (e instanceof HttpError) throw e;
  const err = e as { message?: unknown; received?: unknown; sent?: unknown; status?: number } | null;
  return Response.json(
    {
      error: String(err?.message ?? e),
      ...(err?.received !== undefined ? { received: err.received } : {}),
      ...(err?.sent ? { sent: true } : {}),
    },
    { status: err?.status ?? 400 },
  );
}

export function registerMediaRoutes<C extends MediaRouteContext>(router: Router<C>): void {
  router.get(/^\/api\/attachments\/([\w-]+)\/info$/, async ({ match, ctx, ok, bad }) => {
    const s = ctx.store;
    const a = s.db
      .query(`SELECT a.url, a.name, a.mime, a.message_id, (SELECT account_id FROM message_seen x WHERE x.message_id = a.message_id LIMIT 1) AS account FROM attachment a WHERE a.id = ?`)
      .get(match[1]!) as { url: string; name: string | null; mime: string | null; message_id: string; account: string | null } | null;
    if (!a) return bad('no such attachment', 404);
    const known = infoFor(s.db, [a.url]).get(a.url);
    if (known) return ok(known);
    const info = await ctx.mediaInfo.lookAt({ url: a.url, name: a.name, mime: a.mime, account: a.account }, (u, acc) => ctx.archiveOne(u, acc)).catch(() => null);
    if (!info) return bad(a.url.startsWith('data:') ? 'inline media' : 'the file could not be fetched', 404);
    s.dirty.messages.set(a.message_id, s.dirty.messages.get(a.message_id) ?? false);
    return ok(info);
  });

  // Stickers, GIFs, stories
  router.get(/^\/api\/conversations\/([\w-]+)\/stickers$/, async ({ match, url, ctx, ok, bad }) => {
    try {
      return ok(await ctx.kinds.stickers(match[1]!, url.searchParams.get('account') ?? undefined, url.searchParams.get('cursor') ?? undefined));
    } catch (e) {
      if (e instanceof MediaError) return bad(e.message, e.status);
      return bad(`The network did not list stickers: ${(e as Error).message}`, 502);
    }
  });

  router.get('/api/gifs', async ({ url, ctx, ok, bad }) => {
    const q = url.searchParams;
    try {
      return ok(await ctx.kinds.gifs(q.get('conversation') ?? undefined, q.get('q') ?? undefined, q.get('cursor') ?? undefined));
    } catch (e) {
      if (e instanceof MediaError) return bad(e.message, e.status);
      return bad(`The network did not find GIFs: ${(e as Error).message}`, 502);
    }
  });

  router.get('/api/gifs/yours', ({ url, ctx, ok }) => {
    const before = Number(url.searchParams.get('before'));
    return ok(ctx.kinds.yourGifs(before > 0 ? before : undefined));
  });

  router.post(/^\/api\/accounts\/([\w-]+)\/stickers$/, async ({ req, match, ctx, json, ok, bad }) => {
    if (!req.headers.get('origin')) return bad('Sticker packs are installed from the app itself', 403);
    const b = await json<{ uri?: string }>();
    if (typeof b.uri !== 'string' || !b.uri.trim()) return bad('Which pack? Paste its link.');
    try {
      return ok({ pack: await ctx.kinds.install(match[1]!, b.uri.trim().slice(0, 300)) });
    } catch (e) {
      if (e instanceof MediaError) return bad(e.message, e.status);
      return bad(`The network did not install it: ${(e as Error).message}`, 502);
    }
  });

  router.get('/api/stories', ({ url, ctx, ok, bad }) => {
    const identityId = url.searchParams.get('identity') ?? undefined;
    const conversationId = url.searchParams.get('conversation') ?? undefined;
    if (!identityId && !conversationId) return bad('whose stories?');
    return ok(ctx.kinds.stories({ identityId, conversationId }));
  });

  router.post(/^\/api\/stories\/([\w-]+)\/(viewed|reply)$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      if (match[2] === 'viewed') return ok(ctx.kinds.viewed(match[1]!));
      return ok(await ctx.kinds.reply(match[1]!, await json<{ body?: string; emoji?: string }>()));
    } catch (e) {
      if (e instanceof MediaError) return bad(e.message, e.status);
      return bad(`The network refused it: ${(e as Error).message}`, 502);
    }
  });

  // Uploads and transforms
  router.post('/api/uploads', async ({ req, ctx, ok, bad }) => {
    try {
      const length = req.headers.get('content-length') ? Number(req.headers.get('content-length')) : undefined;
      if ((length ?? 0) > MAX_UPLOAD) return bad('that file is too large', 413);
      return ok(await ctx.uploads.receive(req.body, cleanFileName(req.headers.get('x-file-name')), req.headers.get('content-type') ?? '', { length }));
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.post('/api/uploads/start', async ({ ctx, json, ok }) => {
    try {
      const b = await json<{ name?: string; mime?: string; size?: number }>();
      return ok(ctx.uploads.start(cleanFileName(typeof b.name === 'string' ? b.name : null, false), String(b.mime ?? ''), Number(b.size)));
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.get('/api/uploads/tools', ({ ctx, ok }) => {
    try {
      return ok(ctx.transforms.availability());
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.get(/^\/api\/uploads\/transforms\/(tx_[0-9a-f]{20})$/, ({ match, ctx, ok, bad }) => {
    try {
      const job = ctx.transforms.get(match[1]!);
      return job ? ok(job) : bad('no such transform job', 404);
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.delete(/^\/api\/uploads\/transforms\/(tx_[0-9a-f]{20})$/, ({ match, ctx, ok, bad }) => {
    try {
      const job = ctx.transforms.cancel(match[1]!);
      return job ? ok(job) : bad('no such transform job', 404);
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.get(/^\/api\/uploads\/([0-9a-f]{24})\/file$/, ({ req, match, ctx }) => {
    try {
      return ctx.serveUploadFile(req, match[1]!);
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.post(/^\/api\/uploads\/([0-9a-f]{24})\/options$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      const b = await json<{ targetBytes?: number; conversationId?: string; accountId?: string }>();
      const targetBytes = ctx.resolveTransformTarget(b);
      if (!targetBytes) return bad('specify targetBytes or a conversationId with a file limit', 400);
      return ok((await ctx.transforms.options(match[1]!, targetBytes)).view);
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.post(/^\/api\/uploads\/([0-9a-f]{24})\/transform$/, async ({ match, ctx, json, ok, bad }) => {
    try {
      const b = await json<{ optionId?: string; targetBytes?: number; conversationId?: string; accountId?: string }>();
      if (typeof b.optionId !== 'string' || !b.optionId) return bad('optionId is required', 400);
      const targetBytes = ctx.resolveTransformTarget(b);
      if (!targetBytes) return bad('specify targetBytes or a conversationId with a file limit', 400);
      return ok(await ctx.transforms.start(match[1]!, b.optionId, targetBytes));
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.get(/^\/api\/uploads\/([0-9a-f]{24})$/, ({ match, ctx, ok, bad }) => {
    try {
      if (ctx.uploads.sentAlready(match[1]!)) return Response.json({ error: 'it was sent as far as it had come', sent: true }, { status: 410 });
      const st = ctx.uploads.state(match[1]!);
      return st ? ok(st) : bad('no such upload: it may have expired', 404);
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.put(/^\/api\/uploads\/([0-9a-f]{24})$/, async ({ req, match, num, ctx, ok, bad }) => {
    try {
      if (Number(req.headers.get('content-length') ?? 0) > UPLOAD_CHUNK) return bad('piece too large', 413);
      return ok(await ctx.uploads.write(match[1]!, num('offset') ?? -1, req.body));
    } catch (e) {
      return uploadFail(e);
    }
  });

  router.delete(/^\/api\/uploads\/([0-9a-f]{24})$/, ({ match, ctx, ok }) => {
    try {
      ctx.uploads.remove([match[1]!]);
      return ok();
    } catch (e) {
      return uploadFail(e);
    }
  });
}
