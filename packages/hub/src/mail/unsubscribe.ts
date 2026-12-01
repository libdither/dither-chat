/**
 * One sender of bulk mail, as the bar over a mail thread's box shows it (docs/mail.md "Unsubscribing"): how much of
 * its mail you open, whether answers to it go anywhere, and unsubscribing from it, only when you press the button.
 *
 * **Rarely opened**: at least minMails bulk messages in the last windowDays, of which you opened under maxOpened (read
 * as sort.ts reads it: seen on the server, starred, or opened here), and not mail you need unread: under `needed` of
 * its sorted mail is a code, asks you to act or is a record (receipts, bills, shipping), and none of it is a sign-in
 * code. The bar says so more plainly then; it offers Unsubscribe either way.
 *
 * **No-reply**: the address an answer goes to (the newest mail's Reply-To, else its sender) reads as no-reply.
 *
 * **How** (`methodOf`), from its newest List-Unsubscribe: an https address with List-Unsubscribe-Post
 * `List-Unsubscribe=One-Click` (RFC 8058) is one POST from the hub, to the public internet only (images.ts
 * pinnedFetch); else a mailto is one short mail from the account that got it, through the outbox like any mail you
 * send (so a dry-run account sends nothing); else an https address is a page the app opens for you to finish.
 */
import type * as P from '@dither-chat/protocol';
import { jobFailed } from '../errors.ts';
import { pinnedFetch } from './images.ts';
import type { MailHub } from './index.ts';
import type { MailRouter } from './routes.ts';

type Row = Record<string, any>;
/** A result, with what to keep about it (an outbox id, what failed). */
type Done = P.MailUnsubscribeResult & { detail?: string };
const DAY = 86_400_000;

const UNSUBSCRIBE = { windowDays: 180, minMails: 3, maxOpened: 0.1, needed: 0.3, timeoutMs: 15_000 };

/** An address no answer reaches: no-reply, do-not-reply and their spellings. */
const NO_REPLY = /^(no|do[-_.]?not)[-_.]?reply([-_.+].*)?@/i;
export const isNoReply = (address: string) => NO_REPLY.test(address);

/** Read: as sort.ts reads it. */
const READ_SQL = `(m.seen = 1 OR m.flagged = 1 OR m.seen_local = 1 OR EXISTS (SELECT 1 FROM mail_thread t WHERE t.id = m.thread_id AND t.opened_at >= m.received_at))`;

interface UnsubscribeWay {
  method: P.MailUnsubscribeMethod;
  url: string;
}

/** List-Unsubscribe's addresses, `<https://…>, <mailto:…>`, and which way they allow, best first. */
export function methodOf(header: string | null | undefined, post: string | null | undefined): UnsubscribeWay | null {
  if (!header) return null;
  const urls = [...header.matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  const https = urls.find((u) => /^https:\/\//i.test(u));
  const mailto = urls.find((u) => /^mailto:/i.test(u));
  if (https && post && /List-Unsubscribe\s*=\s*One-Click/i.test(post)) return { method: 'one-click', url: https };
  if (mailto) return { method: 'mailto', url: mailto };
  if (https) return { method: 'link', url: https };
  return null;
}

/** mailto:leave@list.example?subject=unsubscribe&body=… as a mail to send. */
export function parseMailto(url: string): { to: string; subject: string; text: string } | null {
  const m = url.match(/^mailto:([^?]+)(?:\?(.*))?$/i);
  if (!m) return null;
  let to: string;
  try {
    to = decodeURIComponent(m[1]).trim();
  } catch {
    return null;
  }
  if (!/^[^\s@,]+@[^\s@,]+$/.test(to)) return null;
  const q = new URLSearchParams(m[2] ?? '');
  return { to, subject: q.get('subject') || 'unsubscribe', text: q.get('body') || 'unsubscribe' };
}

class Unsubscriber {
  /** What reaches the internet for a one-click POST (tests put their own here). */
  fetch: typeof fetch = pinnedFetch();

  constructor(private hub: MailHub) {}

  /** `threadId`: the thread it is looked at from, left out of the counts (opening it reads it). */
  sender(address: string, threadId: string | null = null, now = Date.now()): P.MailSenderView {
    const st = this.hub.store;
    const since = now - UNSUBSCRIBE.windowDays * DAY;
    const r =
      st.one<Row>(
        `SELECT COUNT(*) AS n, SUM(${READ_SQL}) AS opened, SUM(s.bucket IN ('alert', 'act', 'record')) AS needed, COUNT(s.bucket) AS sorted
         FROM mail_message m LEFT JOIN mail_sort s ON s.message_id = m.id
         WHERE m.from_addr = ? AND m.class = 'bulk' AND m.draft = 0 AND m.received_at >= ? AND m.thread_id IS NOT ?`,
        address,
        since,
        threadId,
      ) ?? {};
    const n = r.n ?? 0;
    const opened = r.opened ?? 0;
    const needed = r.needed ?? 0;
    const person = !!st.one(`SELECT 1 FROM mail_override WHERE scope = 'sender' AND class = 'personal' AND key = ?`, address);
    const rarely = !person && n >= UNSUBSCRIBE.minMails && opened < n * UNSUBSCRIBE.maxOpened && (!r.sorted || needed < r.sorted * UNSUBSCRIBE.needed) && !(needed > 0 && this.anyCode(address, since));
    const c = st.one<Row>('SELECT state, detail, at FROM mail_unsubscribe WHERE address = ?', address);
    return {
      address,
      count: n,
      opened,
      days: UNSUBSCRIBE.windowDays,
      rarely,
      noReply: isNoReply(this.answersTo(address)),
      method: this.way(address)?.method ?? null,
      chosen: c ? { state: c.state, detail: c.detail ?? null, at: c.at } : null,
    };
  }

  /** Where an answer to its newest mail goes: the Reply-To its body gave, else the sender. */
  private answersTo(address: string): string {
    const r = this.hub.store.one<Row>(
      `SELECT b.reply_to FROM mail_message m LEFT JOIN mail_body b ON b.message_id = m.id WHERE m.from_addr = ? AND m.draft = 0 ORDER BY m.received_at DESC LIMIT 1`,
      address,
    );
    let to: { email?: string }[] = [];
    try {
      to = JSON.parse(r?.reply_to ?? '[]');
    } catch {}
    return to.find((a) => a?.email)?.email ?? address;
  }

  private anyCode(address: string, since: number): boolean {
    return !!this.hub.store.one(`SELECT 1 FROM mail_sort s JOIN mail_message m ON m.id = s.message_id WHERE m.from_addr = ? AND m.received_at >= ? AND s.bucket = 'alert' LIMIT 1`, address, since);
  }

  /** The way its newest mail with a List-Unsubscribe gives, and the account that got it. */
  way(address: string): (UnsubscribeWay & { accountId: string }) | null {
    const r = this.hub.store.one<Row>(
      `SELECT account_id, bulk FROM mail_message WHERE from_addr = ? AND bulk IS NOT NULL AND json_extract(bulk, '$.unsubscribe') IS NOT NULL ORDER BY received_at DESC LIMIT 1`,
      address,
    );
    if (!r) return null;
    let b: Row = {};
    try {
      b = JSON.parse(r.bulk) ?? {};
    } catch {}
    const w = methodOf(b.unsubscribe, b.unsubscribePost);
    return w ? { ...w, accountId: r.account_id } : null;
  }

  async unsubscribe(address: string, now = Date.now()): Promise<P.MailUnsubscribeResult> {
    const w = this.way(address);
    if (!w) throw Object.assign(new Error('This sender gives no way to unsubscribe.'), { status: 409 });
    let res: Done;
    if (w.method === 'one-click') res = await this.oneClick(w.url);
    else if (w.method === 'mailto') res = await this.mailto(w.url, w.accountId);
    else res = { state: 'opened', method: 'link', url: w.url };
    const { detail, ...out } = res;
    this.record(address, res.state, w.method, res.error ?? detail ?? null, now);
    return out;
  }

  private async oneClick(url: string): Promise<Done> {
    try {
      const r = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
        signal: AbortSignal.timeout(UNSUBSCRIBE.timeoutMs),
      });
      await r.body?.cancel().catch(() => {});
      // A redirect counts: the POST was taken (RFC 8058 asks for none, but many lists send one to a "you're out" page).
      if (r.status >= 200 && r.status < 400) return { state: 'done', method: 'one-click' };
      return { state: 'failed', method: 'one-click', error: `The sender's server answered ${r.status}`, url };
    } catch (e) {
      return { state: 'failed', method: 'one-click', error: (e as Error).message, url };
    }
  }

  private async mailto(url: string, accountId: string): Promise<Done> {
    const m = parseMailto(url);
    if (!m) return { state: 'failed', method: 'mailto', error: 'Its unsubscribe address cannot be read' };
    try {
      const sent = await this.hub.outbox.accept({
        clientId: `unsub-${crypto.randomUUID()}`,
        draftKey: null,
        accountId,
        kind: 'new',
        replyTo: null,
        from: null,
        to: [{ name: null, email: m.to }],
        cc: [],
        bcc: [],
        subject: m.subject,
        text: m.text,
        quote: false,
        files: [],
        forwardParts: [],
      });
      return { state: 'done', method: 'mailto', detail: sent.outboxId };
    } catch (e) {
      return { state: 'failed', method: 'mailto', error: (e as Error).message };
    }
  }

  record(address: string, state: string, method: P.MailUnsubscribeMethod | null, detail: string | null, now = Date.now()) {
    this.hub.store.db
      .query('INSERT INTO mail_unsubscribe (address, state, method, detail, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (address) DO UPDATE SET state = excluded.state, method = excluded.method, detail = excluded.detail, at = excluded.at')
      .run(address, state, method, detail, now);
  }
}

const UNSUBSCRIBERS = new WeakMap<MailHub, Unsubscriber>();

export function mailUnsubscriber(hub: MailHub | null | undefined): Unsubscriber | null {
  return (hub && UNSUBSCRIBERS.get(hub)) ?? null;
}

const ok = (x: unknown = { ok: true }) => Response.json(x);
const bad = (error: string, status = 400) => Response.json({ error }, { status });
const addressOf = (x: unknown) => (typeof x === 'string' && /^[^\s@]+@[^\s@]+$/.test(x.trim()) ? x.trim().toLowerCase() : null);

export const unsubscribeRoutes: MailRouter = (hub) => {
  const u = new Unsubscriber(hub);
  UNSUBSCRIBERS.set(hub, u);
  return [
    {
      // ?address=&thread=: that sender, for the bar over the thread's box (its counts leave the thread out).
      method: 'GET',
      path: /^\/api\/mail\/unsubscribe$/,
      handle: ({ url }) => {
        const a = addressOf(url.searchParams.get('address'));
        return a ? ok(u.sender(a, url.searchParams.get('thread')) satisfies P.MailSenderView) : bad('Say which sender: ?address=');
      },
    },
    {
      // { address }: unsubscribe from that sender now, the way its mail gives.
      method: 'POST',
      path: /^\/api\/mail\/unsubscribe$/,
      handle: async ({ body }) => {
        const a = addressOf((await body<{ address?: unknown }>()).address);
        if (!a) return bad('Say which sender: { address }');
        try {
          return ok(await u.unsubscribe(a));
        } catch (e) {
          if ((e as { status?: number }).status) return bad((e as Error).message, (e as { status: number }).status);
          jobFailed('mail: unsubscribe', e);
          return bad((e as Error).message, 500);
        }
      },
    },
  ];
};
