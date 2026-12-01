/**
 * Unsubscribe suggestions (docs/mail.md "Unsubscribing"): senders of bulk mail you rarely open, and unsubscribing from
 * them, one at a time, only when you say so.
 *
 * **Suggested**: a sender with at least minMails bulk messages in the last windowDays, of which you opened under
 * maxOpened (read as sort.ts reads it: seen on the server, starred, or opened here), that is not mail you need unread:
 * under `needed` of its sorted mail is a code, asks you to act or is a record (receipts, bills, shipping), and none of it
 * is a sign-in code. Not a sender you said is a person, and not one you already chose for.
 *
 * **How** (`methodOf`), from its newest List-Unsubscribe: an https address with List-Unsubscribe-Post
 * `List-Unsubscribe=One-Click` (RFC 8058) is one POST from the hub, to the public internet only (images.ts
 * pinnedFetch); else a mailto is one short mail from the account that got it, through the outbox like any mail you
 * send (so a dry-run account sends nothing); else an https address is a page the app opens for you to finish. A sender
 * with none of them has nothing to do here.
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

  page(now = Date.now()): P.MailUnsubscribePage {
    const st = this.hub.store;
    const since = now - UNSUBSCRIBE.windowDays * DAY;
    const rows = st.all<Row>(
      `SELECT m.from_addr AS address, COUNT(*) AS n, SUM(${READ_SQL}) AS opened, MAX(m.received_at) AS last_at,
              MAX(CASE WHEN ${READ_SQL} THEN m.received_at END) AS last_opened,
              SUM(s.bucket IN ('alert', 'act', 'record')) AS needed, COUNT(s.bucket) AS sorted
       FROM mail_message m LEFT JOIN mail_sort s ON s.message_id = m.id
       WHERE m.class = 'bulk' AND m.draft = 0 AND m.received_at >= ? AND m.from_addr IS NOT NULL
         AND m.account_id IN (SELECT id FROM mail_account WHERE hidden = 0 AND gone_at IS NULL)
         AND m.from_addr NOT IN (SELECT address FROM mail_unsubscribe)
         AND m.from_addr NOT IN (SELECT key FROM mail_override WHERE scope = 'sender' AND class = 'personal')
       GROUP BY m.from_addr
       HAVING n >= ? AND opened < n * ? AND (sorted = 0 OR needed < sorted * ?)
       ORDER BY n DESC LIMIT 200`,
      since,
      UNSUBSCRIBE.minMails,
      UNSUBSCRIBE.maxOpened,
      UNSUBSCRIBE.needed,
    );
    const suggestions: P.MailUnsubscribeSuggestion[] = [];
    for (const r of rows) {
      // A sign-in code from it, even one the model did not sort: you need its mail.
      if ((r.needed ?? 0) > 0 && this.anyCode(r.address, since)) continue;
      const newest = this.newest(r.address);
      if (!newest) continue;
      suggestions.push({
        address: r.address,
        name: newest.from_name ?? null,
        count: r.n,
        opened: r.opened ?? 0,
        lastAt: r.last_at,
        lastOpenedAt: r.last_opened ?? null,
        method: this.way(r.address)?.method ?? null,
        threadId: newest.thread_id,
      });
    }
    const chosen = st
      .all<Row>('SELECT * FROM mail_unsubscribe ORDER BY at DESC LIMIT 100')
      .map((c) => ({ address: c.address, name: this.newest(c.address)?.from_name ?? null, state: c.state, method: c.method ?? null, detail: c.detail ?? null, at: c.at }));
    return { suggestions, days: UNSUBSCRIBE.windowDays, chosen };
  }

  private anyCode(address: string, since: number): boolean {
    return !!this.hub.store.one(`SELECT 1 FROM mail_sort s JOIN mail_message m ON m.id = s.message_id WHERE m.from_addr = ? AND m.received_at >= ? AND s.bucket = 'alert' LIMIT 1`, address, since);
  }

  private newest(address: string): Row | null {
    return this.hub.store.one<Row>(`SELECT id, thread_id, account_id, from_name FROM mail_message WHERE from_addr = ? AND class = 'bulk' ORDER BY received_at DESC LIMIT 1`, address);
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

  forget(address: string) {
    this.hub.store.db.query('DELETE FROM mail_unsubscribe WHERE address = ?').run(address);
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
      method: 'GET',
      path: /^\/api\/mail\/unsubscribe$/,
      handle: () => ok(u.page() satisfies P.MailUnsubscribePage),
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
    {
      // { address, keep: true }: stop suggesting it. keep: false forgets any choice for it, so it may be suggested again.
      method: 'POST',
      path: /^\/api\/mail\/unsubscribe\/keep$/,
      handle: async ({ body }) => {
        const b = await body<{ address?: unknown; keep?: unknown }>();
        const a = addressOf(b.address);
        if (!a || typeof b.keep !== 'boolean') return bad('Say { address, keep: true | false }');
        if (b.keep) u.record(a, 'kept', null, null);
        else u.forget(a);
        return ok();
      },
    },
  ];
};
