/**
 * A link preview for a message you send (protocol LinkPreviewOut, docs/messages.md): the first link in the text, its
 * page's title, description and picture, the way Signal's own apps make one on the sender's device. Only for an
 * account whose adapter offers 'linkPreviews', which Signal's does only while your phone's link-preview setting is on.
 *
 * It goes through the media proxy's rules (fetchsafe.ts): the public internet only (every redirect checked again), no
 * credentials in the URL, at most PAGE_MAX of the page and IMAGE_MAX of the picture, a few seconds each. Anything that
 * goes wrong is no preview, never a failed send.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { firstLink } from '@dither-chat/protocol';
import type { AccountRow } from './store.ts';
import { fetchPublicToFile, type Lookup } from './fetchsafe.ts';

const PAGE_MAX = 512 * 1024;
const IMAGE_MAX = 1024 * 1024;
const TIMEOUT_MS = 5_000;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 300;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
const clean = (s: string | undefined, max: number) => {
  const t = s ? decode(s).replace(/\s+/g, ' ').trim() : '';
  return t ? (t.length > max ? t.slice(0, max - 1) + '…' : t) : undefined;
};

/** Title, description and picture from a page's HTML: Open Graph first, then Twitter's tags, then <title> and the description. */
export function parsePreview(html: string, base: string): { title?: string; description?: string; image?: string } {
  const head = html.slice(0, PAGE_MAX);
  const meta = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
    const key = attr('property') ?? attr('name');
    const content = attr('content');
    if (!key || !content) continue;
    const k = (key[1] ?? key[2] ?? key[3]).toLowerCase();
    if (!meta.has(k)) meta.set(k, content[1] ?? content[2] ?? content[3]);
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const title = clean(meta.get('og:title') ?? meta.get('twitter:title') ?? titleTag, TITLE_MAX);
  const description = clean(meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description'), DESCRIPTION_MAX);
  let image: string | undefined;
  const raw = meta.get('og:image') ?? meta.get('og:image:url') ?? meta.get('twitter:image');
  if (raw) {
    try {
      const u = new URL(decode(raw), base);
      if (u.protocol === 'https:' || u.protocol === 'http:') image = u.toString();
    } catch {}
  }
  return { ...(title ? { title } : {}), ...(description ? { description } : {}), ...(image ? { image } : {}) };
}

/**
 * Fetch a card for the composer. No files from an abandoned draft stay on disk.
 * Null when the page is not public, not HTML, too big, slow, or has no title.
 */
export async function unfurl(url: string, dir: string, stem: string, opts: { lookup?: Lookup; fetch?: typeof fetch; allowPrivate?: boolean } = {}): Promise<P.DraftLinkPreview | null> {
  const page = join(dir, `${stem}.html`);
  const img = join(dir, `${stem}.img`);
  try {
    const got = await fetchPublicToFile(url, page, { maxBytes: PAGE_MAX, timeoutMs: TIMEOUT_MS, ...opts });
    if (!got.ok || !/^text\/html|^application\/xhtml\+xml/i.test(got.mime)) return null;
    const p = parsePreview(readFileSync(page, 'utf8'), url);
    if (!p.title) return null;
    const out: P.DraftLinkPreview = { url, title: p.title, ...(p.description ? { description: p.description } : {}) };
    if (p.image) {
      const pic = await fetchPublicToFile(p.image, img, { maxBytes: IMAGE_MAX, timeoutMs: TIMEOUT_MS, ...opts }).catch(() => null);
      const mime = pic?.ok && /^image\/(jpeg|png|webp|gif)\b/i.exec(pic.mime)?.[0];
      if (mime) out.thumbnail = `data:${mime};base64,${readFileSync(img).toString('base64')}`;
    }
    return out;
  } catch {
    return null;
  } finally {
    rmSync(page, { force: true });
    rmSync(img, { force: true });
  }
}

/** Share the fetch with a send that arrives during or just after composition. Keep at most eight pictures in memory. */
export class LinkPreviews {
  private cards = new Map<string, { result: Promise<P.DraftLinkPreview | null>; expiry: Timer }>();

  constructor(private dir: string) {}

  clear() {
    for (const card of this.cards.values()) clearTimeout(card.expiry);
    this.cards.clear();
  }

  async get(account: AccountRow | null, body: string): Promise<P.DraftLinkPreview | null> {
    if (!account || !(JSON.parse(account.capabilities) as P.Capability[]).includes('linkPreviews')) return null;
    const url = firstLink(body);
    if (!url) return null;
    // The seeded Signal conversation uses this page. A demo never contacts a pasted site.
    if (account.demo) {
      const { DEMO_LINK_PREVIEW } = await import('./demosending.ts');
      return url === DEMO_LINK_PREVIEW.url ? DEMO_LINK_PREVIEW : null;
    }
    const key = `${account.id}:${url}`;
    const hit = this.cards.get(key);
    if (hit) return hit.result;
    if (this.cards.size >= 8) {
      const oldest = this.cards.keys().next().value!;
      clearTimeout(this.cards.get(oldest)!.expiry);
      this.cards.delete(oldest);
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const result = unfurl(url, this.dir, crypto.randomUUID()).catch(() => null);
    const expiry = setTimeout(() => this.cards.delete(key), 5 * 60_000).unref();
    this.cards.set(key, { result, expiry });
    return result;
  }

  /** Concurrent sends must each own the file they remove when the adapter finishes. */
  async forSend(account: AccountRow, body: string): Promise<P.LinkPreviewOut | null> {
    const card = await this.get(account, body);
    if (!card) return null;
    const { thumbnail, ...preview } = card;
    if (thumbnail) {
      const image = join(this.dir, `${crypto.randomUUID()}.img`);
      try {
        writeFileSync(image, Buffer.from(thumbnail.slice(thumbnail.indexOf(',') + 1), 'base64'), { mode: 0o600 });
        return { ...preview, image };
      } catch {
        rmSync(image, { force: true });
      }
    }
    return preview;
  }
}
