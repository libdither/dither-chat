/**
 * Pure read-only SQLite mail search engine shared by the main thread (mail/search.ts) and the read-only mail search
 * worker (mail/search-worker.ts). Performs FTS5, LIKE substring fallback, spell correction via mail_fts_vocab, and
 * snippet extraction without requiring MailHub or in-memory hooks.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { parseSearch } from '@dither-chat/protocol';
import { editDistance } from '../store.ts';

type Row = Record<string, any>;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);
const like = (s: string) => `%${likeEscape(s)}%`;
const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;

export const ROLE_NAMES: Record<string, string> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  draft: 'drafts',
  trash: 'trash',
  bin: 'trash',
  junk: 'junk',
  spam: 'junk',
  archive: 'archive',
  archived: 'archive',
  all: 'all',
  'all mail': 'all',
};

export type MailSearchMode = P.MailSearchPage['mode'];

export interface MailFound {
  tid: string;
  at: number;
  mid: string;
  n: number;
}

export interface LocalMailSearchResult {
  found: MailFound[];
  snippets: [string, string | null][];
  next: string | null;
  mode: MailSearchMode;
  corrected?: string;
}

interface MailFindOpts {
  cursor?: string | null;
  limit?: number;
  among?: string[];
  ids?: string[];
  notIds?: string[];
  byMessage?: boolean;
  addressesOf?: (who: string) => string[];
}

const peopleTables = new WeakMap<Database, boolean>();

function hasPeopleTable(db: Database): boolean {
  const known = peopleTables.get(db);
  if (known) return true;
  const present = !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person'`).get();
  if (present) peopleTables.set(db, true);
  return present;
}

/**
 * The words as the index matched them, for marking them in a body: from a word's start (the whole word: the last one
 * typed is a prefix), any case, accents folded; run over NFD text. `inside`: anywhere, as the LIKE fallback matched.
 */
function wordsPattern(texts: string[], inside: boolean): RegExp | null {
  const letters = (w: string) => [...w].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\p{M}*').join('');
  const alts = texts
    .map((t) => t.normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean))
    .filter((ws) => ws.length)
    .map((ws) => ws.map(letters).join('[^\\p{L}\\p{N}]+') + (inside ? '' : '[\\p{L}\\p{N}\\p{M}]*'));
  if (!alts.length) return null;
  return new RegExp(`${inside ? '' : '(?<![\\p{L}\\p{N}\\p{M}])'}(?:${alts.join('|')})`, 'giu');
}

/** A body's text around its first match, each match between \u0001 and \u0002; null when nothing in it matches. */
function snippetOf(body: string, re: RegExp): string | null {
  const text = body.normalize('NFD');
  re.lastIndex = 0;
  const m = re.exec(text);
  if (!m) return null;
  let start = Math.max(0, m.index - 60);
  // From a word's start.
  if (start > 0) start = Math.min(m.index, (text.slice(start, m.index).search(/\s/) + 1 || 0) + start);
  const end = Math.min(text.length, start + 220);
  const piece = text.slice(start, end).replace(re, (x) => `\u0001${x}\u0002`);
  return ((start ? '…' : '') + piece + (end < text.length ? '…' : '')).replace(/\s+/g, ' ').trim().normalize('NFC');
}

/** Quoted for FTS5, so what people type is never a syntax error; subject: and filename: as column filters. Null: no words. */
export function mailFtsQuery(q: P.SearchQuery): string | null {
  const parts = [
    ...q.phrases.map(quote),
    ...q.terms.map((t, i) => quote(t) + (i === q.terms.length - 1 ? '*' : '')),
    ...q.subject.map((s) => `subject : ${quote(s)}*`),
    ...q.filename.map((f) => `files : ${quote(f)}*`),
  ];
  if (!parts.length) return null;
  return parts.join(' ') + q.not.map((t) => ` NOT ${quote(t)}`).join('');
}

/** Whether the query asks anything at all. */
export function mailAsks(q: P.SearchQuery): boolean {
  return !!(
    q.terms.length ||
    q.phrases.length ||
    q.subject.length ||
    q.filename.length ||
    q.not.length ||
    q.from.length ||
    q.to.length ||
    q.with.length ||
    q.account.length ||
    q.in.length ||
    q.label.length ||
    q.has.length ||
    q.is.length ||
    q.after !== null ||
    q.before !== null
  );
}

/** Mailboxes `in:` names: an id, a role (inbox, sent, spam…), or a name or path, any case. */
export function mailMailboxesNamed(db: Database, name: string): string[] {
  if (/^mbx_/.test(name)) return [name];
  const role = ROLE_NAMES[name.toLowerCase()];
  return (
    db
      .query(
        `SELECT id FROM mailbox WHERE role = ?1 OR name = ?2 COLLATE NOCASE OR path = ?2 COLLATE NOCASE OR (?1 = 'archive' AND role = 'all')`,
      )
      .all(role ?? '', name) as { id: string }[]
  ).map((r) => r.id);
}

/** Mail accounts `account:` names: an id, a label, an address, or a kind (proton, imap). */
export function mailAccountsNamed(db: Database, name: string): string[] {
  return (
    db
      .query(
        'SELECT id FROM mail_account WHERE id = ?1 OR label = ?1 COLLATE NOCASE OR address = ?1 COLLATE NOCASE OR kind = ?1 COLLATE NOCASE',
      )
      .all(name) as { id: string }[]
  ).map((r) => r.id);
}

/**
 * Who a name in from:, to: or with: is, as addresses (people.ts, slice 6): a person or identity id (a profile's
 * link), or the people whose name, or any of whose identities' names, has it in it: their email identities.
 */
function resolvePeopleAddresses(db: Database, name: string, addressesOf?: (who: string) => string[]): string[] {
  if (/^(per|idn)_/.test(name)) {
    if (addressesOf) return addressesOf(name).map((a) => a.toLowerCase());
    if (!hasPeopleTable(db)) return [];
    const q = name.startsWith('per_')
      ? `SELECT native_id FROM identity WHERE person_id = ? AND network = 'email'`
      : `SELECT native_id FROM identity WHERE id = ? AND network = 'email'`;
    return (db.query(q).all(name) as { native_id: string }[]).map((r) => r.native_id.toLowerCase());
  }
  if (!hasPeopleTable(db)) return [];
  const rows = db
    .query(
      `SELECT DISTINCT e.native_id AS a FROM identity e WHERE e.network = 'email' AND e.person_id IN (
         SELECT id FROM person WHERE name LIKE ?1 ESCAPE '\\'
         UNION SELECT person_id FROM identity WHERE person_id IS NOT NULL AND (display_name LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\'))`,
    )
    .all(like(name)) as { a: string }[];
  return rows.map((r) => r.a.toLowerCase());
}

/**
 * The operators as SQL, words aside: over `s` (mail_search: account, thread, time, shut) where they can be, else
 * over `m` (mail_message), which `needsM` then says the query must join.
 */
function mailFilters(db: Database, q: P.SearchQuery, addressesOf?: (who: string) => string[]): { where: string[]; args: unknown[]; needsM: boolean } {
  const where: string[] = ['s.account_id IN (SELECT id FROM mail_account WHERE hidden = 0)'];
  const args: unknown[] = [];
  const within = (sql: string, ids: string[]) => {
    where.push(sql);
    args.push(JSON.stringify(ids));
  };
  // One side of a message: its sender, or its To and Cc; a name or address as text, or as people know it.
  const side = (who: 'from' | 'to' | 'with', v: string) => {
    if (who === 'from' && v.toLowerCase() === 'me') {
      where.push(`EXISTS (SELECT 1 FROM mail_account a WHERE a.id = s.account_id AND
        (m.from_addr = a.address COLLATE NOCASE OR EXISTS (SELECT 1 FROM json_each(a.addresses) j WHERE m.from_addr = json_extract(j.value, '$.email') COLLATE NOCASE)))`);
      return;
    }
    const known = JSON.stringify(resolvePeopleAddresses(db, v, addressesOf));
    if (who === 'from' && /^(per|idn)_/.test(v)) {
      where.push('lower(m.from_addr) IN (SELECT value FROM json_each(?))');
      args.push(known);
      return;
    }
    const from = `(m.from_addr LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\' OR m.from_addr IN (SELECT value FROM json_each(?)))`;
    const list = (col: string) =>
      `EXISTS (SELECT 1 FROM json_each(${col}) j WHERE json_extract(j.value, '$.email') LIKE ? ESCAPE '\\' OR json_extract(j.value, '$.name') LIKE ? ESCAPE '\\' OR lower(json_extract(j.value, '$.email')) IN (SELECT value FROM json_each(?)))`;
    const to = `(${list('m.to_json')} OR ${list('m.cc_json')})`;
    const three = [like(v), like(v), known];
    if (who === 'from') {
      where.push(from);
      args.push(...three);
    } else if (who === 'to') {
      where.push(to);
      args.push(...three, ...three);
    } else {
      where.push(`(${from} OR ${to})`);
      args.push(...three, ...three, ...three);
    }
  };
  for (const v of q.from) side('from', v);
  for (const v of q.to) side('to', v);
  for (const v of q.with) side('with', v);
  for (const a of q.account) within('s.account_id IN (SELECT value FROM json_each(?))', mailAccountsNamed(db, a));
  for (const v of q.in) {
    if (['anywhere', 'any', '*'].includes(v.toLowerCase())) continue;
    if (ROLE_NAMES[v.toLowerCase()] === 'archive') {
      // Archived: in Archive, or where an account has none (Gmail), in All mail and not in Inbox, Sent or Drafts.
      where.push(
        `EXISTS (SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = s.message_id AND (b.role = 'archive' OR (b.role = 'all'
           AND NOT EXISTS (SELECT 1 FROM mailbox x WHERE x.account_id = b.account_id AND x.role = 'archive')
           AND NOT EXISTS (SELECT 1 FROM mail_location i JOIN mailbox ib ON ib.id = i.mailbox_id WHERE i.message_id = s.message_id AND ib.role IN ('inbox', 'sent', 'drafts')))))`,
      );
      continue;
    }
    within('EXISTS (SELECT 1 FROM mail_location l WHERE l.message_id = s.message_id AND l.mailbox_id IN (SELECT value FROM json_each(?)))', mailMailboxesNamed(db, v));
  }
  // Junk and Trash only when asked for, as mail apps do.
  if (!q.in.length) where.push('s.shut = 0');
  for (const v of q.label) {
    where.push(
      `(EXISTS (SELECT 1 FROM json_each(m.labels) WHERE lower(value) = lower(?)) OR EXISTS (SELECT 1 FROM mail_location l JOIN mailbox b ON b.id = l.mailbox_id WHERE l.message_id = s.message_id AND (b.name = ? COLLATE NOCASE OR b.path = ? COLLATE NOCASE)))`,
    );
    args.push(v, v, v);
  }
  if (q.has.includes('attachment')) where.push('m.has_attachments = 1');
  for (const v of q.is) {
    if (v === 'unread') where.push('m.seen = 0 AND m.seen_local = 0');
    else if (v === 'read') where.push('(m.seen = 1 OR m.seen_local = 1)');
    else if (v === 'starred') where.push('m.flagged = 1');
    // Mail not from a person: the Updates list's threads (store.ts listPage), so a search can stay in that list.
    else if (v === 'update') where.push(`EXISTS (SELECT 1 FROM mail_thread ut WHERE ut.id = s.thread_id AND ut.class = 'bulk')`);
  }
  if (q.after !== null) (where.push('s.at >= ?'), args.push(q.after));
  if (q.before !== null) (where.push('s.at < ?'), args.push(q.before));
  const needsM = !!(q.from.length || q.to.length || q.with.length || q.label.length || q.has.length || q.is.length);
  return { where, args, needsM };
}

/**
 * Threads matching, newest matching message first. `among`: only these threads (no paging). Substring mode matches
 * the words inside words, with LIKE.
 */
export function findMail(db: Database, q: P.SearchQuery, mode: MailSearchMode, o: MailFindOpts = {}): MailFound[] {
  const { where, args, needsM } = mailFilters(db, q, o.addressesOf);
  const fts = mode === 'fulltext' ? mailFtsQuery(q) : null;
  const m = needsM ? ' CROSS JOIN mail_message m ON m.id = s.message_id' : '';
  // Only filters on messages: through those first, then their text's row. Otherwise through the text first.
  let from = needsM ? 'mail_message m CROSS JOIN mail_search s ON s.message_id = m.id' : 'mail_search s';
  const pre: unknown[] = [];
  const texts = [...q.phrases, ...q.terms];
  if (fts) {
    from = `mail_fts CROSS JOIN mail_search s ON s.n = mail_fts.rowid${m}`;
    where.unshift('mail_fts MATCH ?');
    pre.push(fts);
  } else if (mode === 'substring' || q.not.length) {
    from = `mail_search s${m}`;
    if (mode === 'substring') {
      for (const t of texts) (where.push(`(s.subject LIKE ? ESCAPE '\\' OR s.people LIKE ? ESCAPE '\\' OR s.body LIKE ? ESCAPE '\\' OR s.files LIKE ? ESCAPE '\\')`), args.push(like(t), like(t), like(t), like(t)));
      for (const t of q.subject) (where.push(`s.subject LIKE ? ESCAPE '\\'`), args.push(like(t)));
      for (const t of q.filename) (where.push(`s.files LIKE ? ESCAPE '\\'`), args.push(like(t)));
    }
    for (const t of q.not) (where.push(`NOT (s.subject LIKE ? ESCAPE '\\' OR s.people LIKE ? ESCAPE '\\' OR s.body LIKE ? ESCAPE '\\')`), args.push(like(t), like(t), like(t)));
  }
  if (o.among) (where.push('s.thread_id IN (SELECT value FROM json_each(?))'), args.push(JSON.stringify(o.among)));
  if (o.ids) (where.push('s.message_id IN (SELECT value FROM json_each(?))'), args.push(JSON.stringify(o.ids)));
  if (o.notIds?.length) (where.push('s.message_id NOT IN (SELECT value FROM json_each(?))'), args.push(JSON.stringify(o.notIds)));
  const oldest = q.oldest;
  const agg = oldest ? 'MIN' : 'MAX';
  const dir = oldest ? 'ASC' : 'DESC';
  let having = '';
  const hargs: unknown[] = [];
  const cur = o.cursor?.match(/^(-?\d+):([\w-]+)/);
  if (cur) {
    having = `HAVING at ${oldest ? '>' : '<'} ? OR (at = ? AND tid ${oldest ? '>' : '<'} ?)`;
    hargs.push(Number(cur[1]), Number(cur[1]), cur[2]);
  }
  const limit = o.limit ? 'LIMIT ?' : '';
  return db
    .query(
      `SELECT s.thread_id AS tid, ${agg}(s.at) AS at, s.message_id AS mid, COUNT(*) AS n FROM ${from} WHERE ${where.join(' AND ')} GROUP BY ${o.byMessage ? '+s.message_id' : '+s.thread_id'} ${having} ORDER BY at ${dir}, tid ${dir} ${limit}`,
    )
    .all(...(pre as any[]), ...(args as any[]), ...(hargs as any[]), ...(o.limit ? [o.limit] : [])) as MailFound[];
}

/**
 * The matched words around each hit, from its text here; null when its text did not match (its subject or people
 * did). Marked here rather than by FTS5's snippet(), which costs more than the search itself for a common word.
 */
function mailSnippets(db: Database, q: P.SearchQuery, mode: MailSearchMode, ids: string[]): [string, string | null][] {
  const out: [string, string | null][] = [];
  const re = mode === 'filters' ? null : wordsPattern([...q.phrases, ...q.terms], mode === 'substring');
  if (!re || !ids.length) return out;
  const body = db.query('SELECT body FROM mail_search WHERE message_id = ?');
  for (const id of ids) {
    const b = (body.get(id) as Row | null)?.body as string | undefined;
    out.push([id, b ? snippetOf(b, re) : null]);
  }
  return out;
}

/** Each word the index lacks swapped for the nearest it has (as chat's spellFix); null when nothing changes. */
function mailSpellFix(db: Database, input: string, now: number): string | null {
  const q = parseSearch(input, new Date(now), 'mail');
  let out = input;
  q.terms.forEach((t, i) => {
    const w = t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    if (w.length < 4 || w.length > 30 || !/^\p{L}+$/u.test(w) || CJK.test(w)) return;
    const known = i === q.terms.length - 1 ? 'term >= ?1 AND term < ?1 || char(1114111)' : 'term = ?1';
    if (db.query(`SELECT 1 FROM mail_fts_vocab WHERE ${known} LIMIT 1`).get(w)) return;
    const max = w.length < 7 ? 1 : 2;
    let best: { term: string; d: number; doc: number } | null = null;
    for (const r of db.query(`SELECT term, doc FROM mail_fts_vocab WHERE term >= ?1 AND term < ?1 || char(1114111)`).iterate(w[0]) as Iterable<Row>) {
      if (Math.abs(r.term.length - w.length) > max) continue;
      const d = editDistance(w, r.term, max);
      if (d <= max && (!best || d < best.d || (d === best.d && r.doc > best.doc))) best = { term: r.term, d, doc: r.doc };
    }
    if (best) out = out.replace(new RegExp(`(^|\\s)${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`), `$1${best.term}`);
  });
  return out === input ? null : out;
}

function localMailOnce(db: Database, input: string, limit: number, cursor: string | null, now: number, addressesOf?: (who: string) => string[]): LocalMailSearchResult {
  const q = parseSearch(input, new Date(now), 'mail');
  if (!mailAsks(q)) return { found: [], snippets: [], next: null, mode: 'filters' };
  const n = Math.max(1, Math.min(limit, 200));
  const words = mailFtsQuery(q);
  const texts = [...q.phrases, ...q.terms];
  // Tokens miss the middle of a word, and unspaced CJK text is one long token.
  let mode: MailSearchMode = !words ? 'filters' : cursor?.endsWith(':s') || texts.some((t) => CJK.test(t)) ? 'substring' : 'fulltext';
  let rows = findMail(db, q, mode, { cursor, limit: n + 1, addressesOf });
  if (!rows.length && mode === 'fulltext' && !cursor) {
    mode = 'substring';
    rows = findMail(db, q, mode, { limit: n + 1, addressesOf });
  }
  const page = rows.slice(0, n);
  const last = page[page.length - 1];
  return {
    found: page,
    snippets: mailSnippets(db, q, mode, page.map((f) => f.mid)),
    next: rows.length > n ? `${last.at}:${last.tid}${mode === 'substring' ? ':s' : ''}` : null,
    mode,
  };
}

/** The hub's own mail search hits (pure SQLite read): as typed, else inside words, else spell-corrected. */
export function localMailSearch(
  db: Database,
  input: string,
  limit = 50,
  cursor: string | null = null,
  o: { now?: number; addressesOf?: (who: string) => string[] } = {},
): LocalMailSearchResult {
  const now = o.now ?? Date.now();
  const page = localMailOnce(db, input, limit, cursor, now, o.addressesOf);
  if (page.found.length || cursor) return page;
  const fixed = mailSpellFix(db, input, now);
  const alt = fixed ? localMailOnce(db, fixed, limit, null, now, o.addressesOf) : null;
  return alt?.found.length ? { ...alt, corrected: fixed! } : page;
}
