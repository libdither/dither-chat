/**
 * Mail search (docs/mail.md, docs/mail-design.md §11): the hub's own index first, then the servers'.
 *
 * Local: FTS5 over mail_fts (subject, people, the first 16 KB of each fetched body, else the preview), kept current
 * by schema-search.sql's triggers. The query language is chat's (protocol search.ts) with mail's operators
 * (parseSearch(…, 'mail')). Hits are threads, newest matching message first, paged by cursor. Nothing found as whole
 * words: inside words (LIKE); still nothing: misspelt words corrected from mail_fts_vocab, as chat search does.
 *
 * Server: with server=1, or server=auto when a first page has under 20 hits, mail.search on each account at P0. The
 * hits are stored like any listed summary (so they open like any other), filtered by the query's operators, and given
 * after the hub's own: only threads the hub's search did not find, marked `server`. Gmail takes the query in its own
 * syntax (X-GM-RAW); other IMAP servers and Proton take words. Proton's server matches subjects and addresses only,
 * and the answer says so.
 *
 * from:, to: and with: know people (slice 6): a name finds the addresses of everyone it names, across networks.
 *
 * A body's text comes from slice 2's mail_text (cache.ts), which holds its first 16 KB (all of it, up to 1 MB, on an
 * account that keeps all its mail), outlives the body cache and has the one cap on search text; schema-search.sql's
 * triggers follow it. Attachments' names are indexed too (`files`): filename: looks only there, plain words there as well.
 *
 * Keeping all mail (keep.ts): each server search is measured per account (mail_search_measure: its hits, how many the
 * hub held before, how many with text here, how many its own search found). server=auto leaves out an account that is
 * searched locally (state `local`); server=1 asks it all the same, and measures.
 */
import type * as P from '@dither-chat/protocol';
import { parseSearch } from '@dither-chat/protocol';
import type * as M from '@dither-chat/protocol/mail-iface';
import { dbFilePath } from '../store.ts';
import { asMailError, MailCallError } from './backend.ts';
import type { MailHub } from './index.ts';
import { keepOf, LOCAL_SEARCHES, MEASURE_DAYS } from './keep.ts';
import { P0 } from './queue.ts';
import type { MailRouter } from './routes.ts';
import {
  findMail,
  localMailSearch,
  mailAccountsNamed,
  mailAsks,
  mailFtsQuery,
  mailMailboxesNamed,
  ROLE_NAMES,
  type LocalMailSearchResult,
  type MailFound,
  type MailSearchMode,
} from './search-core.ts';
import { MailSearchCalledOff, MailSearchThread } from './search-thread.ts';

type Row = Record<string, any>;

/** server=auto asks the servers when a first page has fewer hits than this. */
const SERVER_UNDER = 20;
/** Messages asked of each server. */
const SERVER_LIMIT = 50;
/** How long a page waits for the servers. */
const SERVER_WAIT_MS = 20_000;

export const PROTON_NOTE = "Proton's server searches subjects and addresses only, not the text of messages. Text is searched here, in the mail this hub has fetched.";
const LOCAL_NOTE = 'Searched here: this hub holds all of its mail.';

interface ServerAnswer extends P.MailServerSearch {
  /** The hub's ids of the messages it answered with, and of those among them new to the hub. */
  ids: string[];
  added: string[];
}

/** How to put a query to an account's server. */
type ServerForm = 'gmail' | 'imap' | 'proton';

export class MailSearch {
  readonly thread: MailSearchThread;

  constructor(private hub: MailHub) {
    this.thread = new MailSearchThread({
      db: hub.store.db,
      file: dbFilePath(hub.store.db),
      addressesOf: (who) => this.store.addressesOf(who),
      log: (line) => console.warn(line),
    });
  }

  stop() {
    this.thread.stop();
  }

  private get store() {
    return this.hub.store;
  }
  private get db() {
    return this.hub.store.db;
  }

  /** Messages missing from the index (a database from before it): indexed once. */
  backfill(): number {
    const missing = this.store.one<{ n: number }>('SELECT (SELECT COUNT(*) FROM mail_message) - (SELECT COUNT(*) FROM mail_search) AS n')?.n ?? 0;
    if (missing <= 0) return 0;
    const people = (j: string) => `COALESCE((SELECT group_concat(COALESCE(json_extract(value, '$.name'), '') || ' ' || COALESCE(json_extract(value, '$.email'), ''), ' ') FROM json_each(${j})), '')`;
    this.db.transaction(() => {
      const r = this.db
        .query(
          `INSERT INTO mail_search (message_id, account_id, thread_id, at, shut, subject, people, body)
           SELECT m.id, m.account_id, m.thread_id, m.received_at,
             NOT EXISTS (SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = m.id AND (b.role IS NULL OR b.role NOT IN ('junk', 'trash'))),
             m.subject, trim(COALESCE(m.from_name, '') || ' ' || COALESCE(m.from_addr, '') || ' ' || ${people('m.to_json')} || ' ' || ${people('m.cc_json')}), COALESCE(m.preview, '')
           FROM mail_message m WHERE NOT EXISTS (SELECT 1 FROM mail_search s WHERE s.message_id = m.id)`,
        )
        .run();
      // Text slice 2 already holds: what the triggers would have put there.
      this.db.query('UPDATE mail_search SET body = t.text, full = 1 FROM mail_text t WHERE t.message_id = mail_search.message_id AND mail_search.full = 0').run();
      return r.changes;
    })();
    return missing;
  }

  // ---------------------------------------------------------- local

  private find(q: P.SearchQuery, mode: MailSearchMode, o: { cursor?: string | null; limit?: number; among?: string[]; ids?: string[]; notIds?: string[]; byMessage?: boolean } = {}): MailFound[] {
    return findMail(this.db, q, mode, { ...o, addressesOf: (who) => this.store.addressesOf(who) });
  }

  private hits(found: MailFound[], snips: Map<string, string | null>, server = false): P.MailSearchHit[] {
    const views = new Map(this.store.threadViews(found.map((f) => f.tid)).map((t) => [t.id, t]));
    return found.filter((f) => views.has(f.tid)).map((f) => ({ thread: views.get(f.tid)!, messageId: f.mid, at: f.at, snippet: snips.get(f.mid) ?? null, matches: f.n, ...(server ? { server: true } : {}) }));
  }

  private pageOf(res: LocalMailSearchResult): P.MailSearchPage {
    const page: P.MailSearchPage = {
      hits: this.hits(res.found, new Map(res.snippets)),
      next: res.next,
      mode: res.mode,
    };
    if (res.corrected) page.corrected = res.corrected;
    return page;
  }

  /** The hub's own hits: a page, as typed; else inside words; else with misspelt words corrected. */
  local(input: string, limit = 50, cursor: string | null = null): P.MailSearchPage {
    const res = localMailSearch(this.db, input, limit, cursor, {
      now: this.hub.clock.now(),
      addressesOf: (who) => this.store.addressesOf(who),
    });
    return this.pageOf(res);
  }

  /** Local hits off the main thread via MailSearchThread (falls back transparently on :memory: DBs). */
  async localAsync(input: string, limit = 50, cursor: string | null = null, o: { signal?: AbortSignal } = {}): Promise<P.MailSearchPage> {
    const res = await this.thread.search({ input, limit, cursor, now: this.hub.clock.now() }, o);
    return this.pageOf(res);
  }

  // ---------------------------------------------------------- servers

  /**
   * The hub's hits, then (when asked, or `auto` and a first page under SERVER_UNDER) the servers'. `auto` leaves out
   * the accounts searched locally (keep.ts).
   */
  async search(input: string, o: { limit?: number; cursor?: string | null; server?: boolean | 'auto'; signal?: AbortSignal } = {}): Promise<P.MailSearchPage> {
    const page = await this.localAsync(input, o.limit ?? 50, o.cursor ?? null, { signal: o.signal });
    const ask = o.server === true || (o.server === 'auto' && !o.cursor && page.hits.length < SERVER_UNDER);
    if (!ask) return page;
    return { ...page, server: await this.servers(input, { auto: o.server === 'auto' }) };
  }

  /**
   * Each account's server, at once. Their hits are stored, then kept when they pass the query's operators and their
   * thread is not one the hub's own search found (with what it held before they came). Each answer is measured
   * (keep.ts). `auto`: an account searched locally is not asked.
   */
  async servers(input: string, o: { auto?: boolean } = {}): Promise<NonNullable<P.MailSearchPage['server']>> {
    const q = parseSearch(input, new Date(this.hub.clock.now()), 'mail');
    if (!mailAsks(q)) return { hits: [], accounts: [] };
    let accounts = this.store.accounts().filter((a) => !a.hidden);
    if (q.account.length) {
      const named = new Set(q.account.flatMap((a) => mailAccountsNamed(this.db, a)));
      accounts = accounts.filter((a) => named.has(a.id));
    }
    const keep = keepOf(this.hub);
    const answers = await Promise.all(
      accounts.map((a) =>
        o.auto && keep?.searchedLocally(a.id) ? Promise.resolve<ServerAnswer>({ accountId: a.id, state: 'local', found: 0, error: null, note: LOCAL_NOTE, ids: [], added: [] }) : this.askServer(a, q),
      ),
    );
    for (const a of answers) if (a.state === 'done') this.measure(a, q);
    const ids = [...new Set(answers.flatMap((a) => a.ids))];
    const added = answers.flatMap((a) => a.added);
    // The words matched on the server; the rest of the query is checked here.
    const ops = { ...q, terms: [], phrases: [], subject: [], filename: [], not: [] };
    const passed = ids.length ? this.find(ops, 'filters', { ids }) : [];
    const mine = new Set(passed.length ? this.findAll(q, passed.map((f) => f.tid), added) : []);
    const fresh = passed.filter((f) => !mine.has(f.tid)).map((f) => ({ ...f, n: 1 }));
    return { hits: this.hits(fresh, new Map(), true), accounts: answers.map(({ ids: _i, added: _a, ...a }) => a) };
  }

  /**
   * One account's server answer measured (keep.ts, mail_search_measure): its hits, those the hub held before this
   * search stored them, those of them with body text here, and those its own search for the query found. The query is
   * not kept. Rows older than the measure's 30 days go, but never an account's last LOCAL_SEARCHES.
   */
  private measure(a: ServerAnswer, q: P.SearchQuery) {
    const hits = [...new Set(a.ids)];
    const added = new Set(a.added);
    const held = hits.filter((id) => !added.has(id));
    const json = JSON.stringify(held);
    const bodies = held.length ? this.store.one<{ n: number }>('SELECT COUNT(*) AS n FROM mail_text WHERE message_id IN (SELECT value FROM json_each(?))', json)!.n : 0;
    const local = new Set<string>();
    if (held.length) for (const mode of mailFtsQuery(q) ? (['fulltext', 'substring'] as const) : (['filters'] as const)) for (const f of this.find(q, mode, { ids: held, byMessage: true })) local.add(f.mid);
    const now = this.hub.clock.now();
    this.db.query('INSERT INTO mail_search_measure (account_id, at, found, held, bodies, local, full) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a.accountId, now, hits.length, held.length, bodies, local.size, a.found >= SERVER_LIMIT ? 1 : 0);
    this.db
      .query('DELETE FROM mail_search_measure WHERE account_id = ?1 AND at < ?2 AND n NOT IN (SELECT n FROM mail_search_measure WHERE account_id = ?1 ORDER BY n DESC LIMIT ?3)')
      .run(a.accountId, now - MEASURE_DAYS * 86_400_000, LOCAL_SEARCHES);
  }

  /** Of these threads, those the hub's own search finds (whole words or inside them), leaving out `without`. */
  private findAll(q: P.SearchQuery, among: string[], without: string[]): string[] {
    const out = new Set<string>();
    for (const mode of mailFtsQuery(q) ? (['fulltext', 'substring'] as const) : (['filters'] as const)) for (const f of this.find(q, mode, { among, notIds: without })) out.add(f.tid);
    return [...out];
  }

  /**
   * How this account's server takes a query: Proton's search by its kind (what its server searches, not how its ids
   * are), Gmail's syntax on Gmail over IMAP (X-GM-RAW) and on the web alike, words elsewhere.
   */
  serverForm(a: Row): ServerForm {
    if (a.kind === 'proton') return 'proton';
    return this.store.gmail(a.id) ? 'gmail' : 'imap';
  }

  private async askServer(a: Row, q: P.SearchQuery): Promise<ServerAnswer> {
    const form = this.serverForm(a);
    const note = form === 'proton' ? PROTON_NOTE : null;
    const base = { accountId: a.id as string, found: 0, error: null, note, ids: [] as string[], added: [] as string[] };
    const query = serverQuery(q, form);
    if (!query || a.gone_at || !a.level) return { ...base, state: 'skipped' };
    const sync = this.hub.sync(a.id);
    const backend = this.hub.backend;
    if (!backend?.connected || !sync) return { ...base, state: 'offline', error: 'dither-accounts is not reachable' };
    if (!a.online) return { ...base, state: 'offline', error: JSON.parse(a.problem ?? 'null')?.message ?? 'the account is offline' };
    // One mailbox named: the server searches only there.
    const boxes = q.in.length === 1 ? mailMailboxesNamed(this.db, q.in[0]).map((id) => this.store.mailbox(id)).filter((b) => b?.account_id === a.id) : [];
    const mailboxId = boxes.length === 1 ? boxes[0]!.native_id : undefined;
    try {
      const call = sync.queue.run(P0, `search:${mailboxId ?? ''}:${query}`, () => backend.call<{ messages: M.MailSummary[] }>(a.id, 'mail.search', { query, limit: SERVER_LIMIT, ...(mailboxId ? { mailboxId } : {}) }, SERVER_WAIT_MS + 5_000));
      let timer: Timer | undefined;
      const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new MailCallError(`the server did not answer in ${SERVER_WAIT_MS / 1000} s`, 504)), SERVER_WAIT_MS)));
      const res = await Promise.race([call, late]).finally(() => clearTimeout(timer));
      const list = Array.isArray(res?.messages) ? res.messages : [];
      return { ...base, state: 'done', found: list.length, ...(await this.keep(a.id, list)) };
    } catch (e) {
      return { ...base, state: 'failed', error: asMailError(e).message };
    }
  }

  /** A server's hits stored as listed summaries: their hub ids, and those new to the hub. */
  private async keep(accountId: string, list: M.MailSummary[]): Promise<{ ids: string[]; added: string[] }> {
    const byBox = new Map<string, M.MailSummary[]>();
    for (const s of list) byBox.set(s.mailboxId, [...(byBox.get(s.mailboxId) ?? []), s]);
    // A mailbox the hub has not heard of yet: the list again, once.
    if ([...byBox.keys()].some((b) => !this.store.mailboxByNative(accountId, b))) await this.hub.sync(accountId)?.refreshMailboxes().catch(() => {});
    const ids: string[] = [];
    const added: string[] = [];
    const at = this.db.query('SELECT message_id FROM mail_location WHERE mailbox_id = ? AND native_id = ?');
    for (const [native, ss] of byBox) {
      const box = this.store.mailboxByNative(accountId, native);
      if (!box) continue;
      added.push(...this.store.ingest(accountId, box, ss).added);
      for (const s of ss) {
        const r = at.get(box.id, s.id) as Row | null;
        if (r) ids.push(r.message_id);
      }
    }
    if (added.length) this.hub.emit('ingested', { accountId, messageIds: added, live: false });
    return { ids, added };
  }
}

/** Gmail's dates: 2026/01/15. */
const gmailDay = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};
const gmailValue = (v: string) => (/[\s"]/.test(v) ? `"${v.replace(/"/g, '')}"` : v);

/**
 * The query as a server takes it: Gmail's own syntax (X-GM-RAW); words for other IMAP servers (each in the sender,
 * recipients, subject or text) and Proton (subjects and addresses). Empty: nothing a server can look for.
 */
export function serverQuery(q: P.SearchQuery, form: ServerForm): string {
  // A selected person's id belongs to the hub. Only send the rest, then check the sender locally.
  q = { ...q, from: q.from.filter((v) => !/^(per|idn)_/.test(v) && (form === 'gmail' || v.toLowerCase() !== 'me')) };
  if (form === 'gmail') {
    const out: string[] = [...q.terms.map(gmailValue), ...q.phrases.map((p) => `"${p.replace(/"/g, '')}"`), ...q.not.map((t) => `-${gmailValue(t)}`)];
    for (const v of q.from) out.push(`from:${gmailValue(v)}`);
    for (const v of q.to) out.push(`to:${gmailValue(v)}`);
    for (const v of q.with) out.push(`{from:${gmailValue(v)} to:${gmailValue(v)} cc:${gmailValue(v)}}`);
    for (const v of q.subject) out.push(`subject:${gmailValue(v)}`);
    for (const v of q.filename) out.push(`filename:${gmailValue(v)}`);
    for (const v of q.label) out.push(`label:${gmailValue(v)}`);
    for (const v of q.in) {
      const role = ROLE_NAMES[v.toLowerCase()];
      if (['anywhere', 'any', '*'].includes(v.toLowerCase())) out.push('in:anywhere');
      else if (role === 'archive') out.push('-in:inbox -in:sent -in:drafts');
      else if (role === 'junk') out.push('in:spam');
      else if (role && role !== 'all' && role !== 'archive') out.push(`in:${role}`);
      else if (!role) out.push(`label:${gmailValue(v)}`);
    }
    if (q.has.includes('attachment')) out.push('has:attachment');
    // Updates are this hub's own sorting, which Gmail does not know: its hits are kept to them here.
    for (const v of q.is) if (v !== 'update') out.push(v === 'starred' ? 'is:starred' : `is:${v}`);
    if (q.after !== null) out.push(`after:${gmailDay(q.after)}`);
    if (q.before !== null) out.push(`before:${gmailDay(q.before)}`);
    return out.join(' ');
  }
  const words = [...q.terms, ...q.phrases, ...q.from, ...q.to, ...q.with, ...q.subject, ...q.filename].flatMap((v) => v.split(/\s+/)).filter(Boolean);
  return [...new Set(words)].slice(0, 10).join(' ');
}

/** Slice 7: GET /api/mail/search?q=&cursor=&limit=&server=0|1|auto */
export const searchRoutes: MailRouter = (hub) => {
  const s = new MailSearch(hub);
  searches.set(hub, s);
  hub.stopping.push(() => s.stop());
  s.backfill();
  return [
    {
      method: 'GET',
      path: /^\/api\/mail\/search$/,
      handle: async ({ req, url }) => {
        const p = url.searchParams;
        const server = p.get('server');
        try {
          const page = await s.search(p.get('q') ?? '', {
            limit: Number(p.get('limit')) || 50,
            cursor: p.get('cursor'),
            server: server === '1' ? true : server === 'auto' ? 'auto' : false,
            signal: req.signal,
          });
          return Response.json(page satisfies P.MailSearchPage);
        } catch (e) {
          if (e instanceof MailSearchCalledOff) return new Response(null, { status: 499 });
          throw e;
        }
      },
    },
  ];
};

const searches = new WeakMap<MailHub, MailSearch>();
/** The hub's MailSearch, as its router made it. */
export const mailSearchOf = (hub: MailHub) => searches.get(hub) ?? null;
