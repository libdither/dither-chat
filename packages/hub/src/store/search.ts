/**
 * Full-text, substring, spell-corrected, and time-indexed message search domain module extracted from `Store`.
 */
import type * as P from '@dither-chat/protocol';
import { parseSearch } from '@dither-chat/protocol';
import type { TableRow } from './rows.generated.ts';
import { query, CJK, editDistance, fold, likeEscape, markSnippet, searchKey, type Row, type SearchOptions } from './shared.ts';
import type { Store } from '../store.ts';
import { pinReports } from './pins.ts';

type SearchHost = Pick<Store,
  | 'accountsNamed' | 'conversationsNamed' | 'db' | 'findPeople' | 'identitiesByIds' | 'identitiesNamed'
  | 'identitiesOf' | 'messageViews' | 'retention' | 'searchTimeReady' | 'selfIdentities'
>;

const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;
function ftsQuery(q: P.SearchQuery, exact = false): string | null {
  const words = exact ? [quote(q.terms.join(' '))] : q.terms.map((t, i) => quote(t) + (i === q.terms.length - 1 ? '*' : ''));
  const parts = [...q.phrases.map(quote), ...words, ...q.filename.map((f) => `files : ${quote(f)}*`)];
  if (!parts.length) return null;
  return parts.join(' ') + q.not.map((t) => ` NOT ${quote(t)}`).join('');
}

/** Merge two bounded walks. A detail row can match across caption, file and preview. Prefer it when
 * both match. For exclusions only it can decide whether a word appears anywhere on that message. */
function indexPage(host: SearchHost, q: P.SearchQuery, fts: string, where: string[], args: any[], n: number, timed: boolean, after: number | null = null): Row[] {
  const dir = q.oldest ? 'ASC' : 'DESC';
  const op = q.oldest ? '>' : '<';
  const read = (detail: boolean) => {
    const table = detail ? 'search_detail' : timed ? 'search_time' : 'message_fts';
    const join = detail || timed ? 'CROSS JOIN search_key k ON k.key = s.rowid CROSS JOIN message m ON m.id = k.msg' : 'JOIN message m ON m.rowid = s.rowid';
    const exclude = !detail && q.not.length ? `AND NOT EXISTS (SELECT 1 FROM search_detail d WHERE d.rowid = ${timed ? 's.rowid' : '(SELECT key FROM search_key WHERE msg = m.id)'})` : '';
    // FTS strips + and #. Check their spelling on the indexed candidates, even for quoted terms.
    const checks: string[] = [];
    const patterns: string[] = [];
    const verify = (term: string, fields: string[]) => {
      if (!/[+#]/.test(term)) return;
      checks.push(`AND (${fields.map((col) => `${col} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
      patterns.push(...fields.map(() => `%${likeEscape(term)}%`));
    };
    for (const t of [...q.terms, ...q.phrases]) verify(t, detail ? ['m.body', 's.files', 's.alt', 's.preview'] : ['m.body']);
    for (const t of q.filename) verify(t, ['s.files']);
    const sql = `SELECT m.*, m.rowid AS rid, s.rowid AS skey ${detail ? ', s.files, s.alt, s.preview' : ''}
      FROM ${table} s ${join} WHERE ${table} MATCH ? ${after === null ? '' : `AND s.rowid ${op} ?`}
      AND ${where.join(' AND ')} ${exclude} ${checks.join(' ')}
      ORDER BY ${timed ? `s.rowid ${dir}` : `m.ts ${dir}, m.rowid ${dir}`} LIMIT ?`;
    return host.db.query(sql).all(fts, ...(after === null ? [] : [after]), ...args, ...patterns, n) as Row[];
  };
  const details = read(true);
  if (q.filename.length) return details;
  const bodies = read(false);
  if (!details.length) return bodies;
  const byId = new Map([...bodies, ...details].map((r) => [r.id, r]));
  const compare = (a: Row, b: Row) => timed ? a.skey - b.skey : a.ts - b.ts || a.rid - b.rid;
  return [...byId.values()].sort((a, b) => q.oldest ? compare(a, b) : compare(b, a)).slice(0, n);
}

/** A very busy channel can exhaust the entire recent window. Also ask for the words together,
 * with exactly the same filters, before scoring. Don't extend the chronological cursor this way. */
function ranked(host: SearchHost, q: P.SearchQuery, fts: string, where: string[], args: any[], n: number) {
  const recent = indexPage(host, q, fts, where, args, n + 1, host.searchTimeReady);
  const limited = recent.length > n;
  const pool = recent.slice(0, n);
  if (limited && q.terms.length > 1) {
    const seen = new Set(pool.map((r) => r.id));
    const exact = indexPage(host, q, ftsQuery(q, true)!, where, args, 40, host.searchTimeReady);
    pool.push(...exact.filter((r) => !seen.has(r.id)));
  }
  return { limited, matches: rankMatches(host, pool, q) };
}

/** Keep the strongest hit, then prefer other exchanges to more lines of the same one. */
function topThree(matches: ReturnType<typeof rankMatches>) {
  const picked: typeof matches = [];
  for (const m of matches) {
    if (picked.some(({ r }) => r.conversation_id === m.r.conversation_id && Math.abs(r.ts - m.r.ts) < 5 * 60_000)) continue;
    picked.push(m);
    if (picked.length === 3) return picked;
  }
  return [...picked, ...matches.filter((m) => !picked.includes(m))].slice(0, 3);
}

export function rankMatches(host: SearchHost, rows: Row[], q: P.SearchQuery, now = Date.now()): { r: Row; score: number; why: string }[] {
  if (!rows.length) return [];
  const words = [...q.phrases, ...q.terms, ...q.filename].flatMap((w) => fold(w).split(/[^\p{L}\p{N}]+/u)).filter(Boolean);
  const convs = [...new Set(rows.map((r) => r.conversation_id as string))];
  const close = new Map<string, { shape: string; sent: number; lastSent: number | null }>();
  for (const c of host.db
    .query(
      `SELECT c.id, c.shape, COALESCE(json_extract(f.state, '$.totalSent'), 0) AS sent, json_extract(f.state, '$.lastSent') AS last_sent
       FROM conversation c LEFT JOIN conv_feature f ON f.conversation_id = c.id WHERE c.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(convs)) as Row[]) {
    close.set(c.id as string, { shape: c.shape, sent: c.sent ?? 0, lastSent: c.last_sent ?? null });
  }
  const authors = [...new Set(rows.map((r) => r.author_id as string).filter(Boolean))];
  const known = new Set(
    query<TableRow<'identity', 'id'>>(host.db, `SELECT id FROM identity WHERE person_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(authors)).map((r) => r.id),
  );
  const DAY = 86_400_000;
  const parsed = rows.map((r) => {
    const body = fold([r.body, r.files, r.alt, r.preview].filter(Boolean).join('\n'));
    const list = body.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const hits = list.filter((t) => words.some((w) => t.startsWith(w))).length;
    return { body, tokens: new Set(list), density: hits / (list.length + 4) };
  });
  const densest = Math.max(1e-9, ...parsed.map((p) => p.density));
  const out = rows.map((r, k) => {
    const { body, tokens, density } = parsed[k]!;
    const whole = words.length ? words.reduce((n, w, i) => n + (tokens.has(w) || w.includes(' ') ? 1 : i === words.length - 1 ? 0.5 : 0), 0) / words.length : 0;
    const together = words.length > 1 && body.includes(words.join(' ')) ? 1 : 0;
    const text = 0.45 * (density / densest) + 0.4 * whole + 0.15 * (words.length > 1 ? together : whole);
    const age = Math.max(0, now - r.ts) / DAY;
    const lately = 0.3 + 0.7 * 2 ** (-age / 60);
    const c = close.get(r.conversation_id) ?? { shape: 'channel', sent: 0, lastSent: null };
    const direct = c.shape === 'direct' || c.shape === 'self';
    const talk = 1 - Math.exp(-c.sent / 20);
    const there = c.lastSent ? 2 ** (-Math.max(0, now - c.lastSent) / (30 * DAY)) : 0;
    const closeness = (direct ? 0.4 : c.shape === 'group' ? 0.25 : 0.1) + 0.35 * talk + 0.25 * there;
    const mine = host.selfIdentities.has(r.author_id);
    const who = mine || known.has(r.author_id) ? 0.1 : 0;
    const score = text * lately * (0.5 + closeness + who);
    const why = [
      age < 7 ? 'recent' : null,
      direct ? 'DM' : null,
      talk > 0.5 ? (direct ? 'you talk often' : 'a chat you write in') : null,
      mine ? 'you said it' : null,
      together ? 'these words together' : null,
    ].filter(Boolean);
    return { r, score, why: why.slice(0, 3).join(' · ') };
  });
  return out.sort((a, b) => b.score - a.score || b.r.ts - a.r.ts);
}

function spellFix(host: SearchHost, input: string): string | null {
  const q = parseSearch(input);
  let out = input;
  q.terms.forEach((t, i) => {
    const w = t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    if (w.length < 4 || w.length > 30 || !/^\p{L}+$/u.test(w) || CJK.test(w)) return;
    const known = i === q.terms.length - 1 ? 'term >= ?1 AND term < ?1 || char(1114111)' : 'term = ?1';
    if (host.db.query(`SELECT 1 FROM message_fts_vocab WHERE ${known} LIMIT 1`).get(w)) return;
    const max = w.length < 7 ? 1 : 2;
    let best: { term: string; d: number; doc: number } | null = null;
    for (const r of host.db.query(`SELECT term, doc FROM message_fts_vocab WHERE term >= ?1 AND term < ?1 || char(1114111)`).iterate(w[0]) as Iterable<Row>) {
      if (Math.abs(r.term.length - w.length) > max) continue;
      const d = editDistance(w, r.term, max);
      if (d <= max && (!best || d < best.d || (d === best.d && r.doc > best.doc))) best = { term: r.term, d, doc: r.doc };
    }
    if (best) out = out.replace(new RegExp(`(^|\\s)${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`), `$1${best.term}`);
  });
  return out === input ? null : out;
}

function surround(host: SearchHost, page: P.SearchPage, n: number): void {
  const near = (id: string, op: '<' | '>') =>
    host.db
      .query(
        `SELECT o.* FROM message t JOIN message o ON o.conversation_id = t.conversation_id
         WHERE t.id = ? AND o.deleted = 0 AND (o.ts, o.rowid) ${op} (t.ts, t.rowid) ORDER BY o.ts ${op === '<' ? 'DESC' : 'ASC'}, o.rowid ${op === '<' ? 'DESC' : 'ASC'} LIMIT ?`,
      )
      .all(id, n) as Row[];
  const all = [...page.hits, ...(page.top ?? [])];
  const sides = all.map((h) => [near(h.message.id, '<').reverse(), near(h.message.id, '>')]);
  const views = new Map(host.messageViews(sides.flat(2)).map((m) => [m.id, m]));
  all.forEach((h, i) => {
    h.before = sides[i]![0]!.map((r) => views.get(r.id as string)!);
    h.after = sides[i]![1]!.map((r) => views.get(r.id as string)!);
  });
  const shown = new Set(page.identities.map((i) => i.id));
  page.identities.push(...host.identitiesOf([...views.values()]).filter((i) => !shown.has(i.id)));
}

/** Show the evidence where it actually occurred. Never reveal hidden media descriptions in a snippet. */
function excerpt(message: P.MessageView, q: P.SearchQuery): string {
  const words = [...q.phrases, ...q.terms];
  const parts: string[] = [];
  const add = (label: string, value: string | null | undefined, terms: string[]) => {
    if (!value || parts.length >= 2) return;
    const marked = markSnippet(value, terms);
    if (marked.includes('\u0001')) parts.push(label + marked);
  };
  for (const a of message.attachments) {
    if (a.spoiler || a.explicit) continue;
    add('File · ', a.name, [...q.filename, ...words]);
    add('Image description · ', a.alt, words);
  }
  add('', message.body, words);
  for (const e of message.embeds ?? []) {
    for (const v of [e.title, e.description, e.url, e.provider, e.author, e.footer]) add('Preview · ', v, words);
  }
  return parts.join('  ·  ') || markSnippet(message.body, []);
}

function searchFilters(host: SearchHost, q: P.SearchQuery) {
  const is = new Set(q.is);
  const gone = is.has('deleted')
    ? !host.retention().adversarial || host.retention().show === 'hidden'
      ? '0'
      : `m.deleted = 1 AND m.gone_how IS NOT NULL AND (m.body != '' OR EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = m.id))`
    : 'm.deleted = 0';
  const where: string[] = [gone];
  const args: any[] = [];
  const within = (col: string, ids: string[]) => {
    where.push(`${col} IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(ids));
  };
  for (const f of q.from) within('m.author_id', host.identitiesNamed(f));
  for (const f of q.in) within('m.conversation_id', host.conversationsNamed(f));
  if (q.network.length) within('m.network', q.network);
  for (const a of q.account) {
    where.push('EXISTS (SELECT 1 FROM message_seen s WHERE s.message_id = m.id AND s.account_id IN (SELECT value FROM json_each(?)))');
    const accounts = JSON.stringify(host.accountsNamed(a));
    args.push(accounts);
    // Two sending accounts may see the same message. Scope the author as well as who received it.
    if (q.from.some((f) => f.toLowerCase() === 'me')) {
      where.push(`EXISTS (SELECT 1 FROM account a WHERE a.id IN (SELECT value FROM json_each(?))
        AND (m.author_id = a.self_identity OR EXISTS (SELECT 1 FROM identity_same s WHERE s.same_as = a.self_identity AND s.identity_id = m.author_id)))`);
      args.push(accounts);
    }
  }
  if (q.mentionsMe) where.push('m.mentions_self = 1');
  for (const f of q.mentions) {
    where.push(`EXISTS (SELECT 1 FROM identity i WHERE i.id IN (SELECT value FROM json_each(?)) AND i.network = m.network AND (instr(m.body, '<@' || i.native_id || '>') OR instr(m.body, '<@!' || i.native_id || '>')))`);
    args.push(JSON.stringify(host.identitiesNamed(f)));
  }
  if (q.after !== null) {
    where.push('m.ts >= ?');
    args.push(q.after);
  }
  if (q.before !== null) {
    where.push('m.ts < ?');
    args.push(q.before);
  }
  for (const h of q.has) {
    if (h === 'attachment') where.push('EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = m.id)');
    else if (h === 'link') where.push(`m.body LIKE '%http%://%'`);
    else if (h === 'reaction') where.push('EXISTS (SELECT 1 FROM reaction_tally t WHERE t.message_id = m.id)');
    else if (h === 'embed') where.push(`json_array_length(m.extra, '$.embeds') > 0`);
    else if (h === 'sticker') where.push(`m.kind = 'sticker'`);
    else {
      where.push('EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = m.id AND a.kind = ?)');
      args.push(h);
    }
  }
  if (is.has('pinned')) where.push(`(SELECT e.kind FROM ${pinReports} e WHERE e.message_id = m.id ORDER BY e.at DESC, e.id DESC LIMIT 1) = 'pin'`);
  if (is.has('edited')) where.push('m.edited_ts IS NOT NULL');
  return { where, args, filtered: where.length > 1 || gone !== 'm.deleted = 0' };
}

/** A remote server may support only some filters. Check its returned ids against the same local constraints. */
export function filterNetworkHits(host: SearchHost, input: string, ids: string[]): Set<string> {
  const { where, args } = searchFilters(host, parseSearch(input));
  const rows = host.db.query(`SELECT m.id FROM message m WHERE m.id IN (SELECT value FROM json_each(?)) AND ${where.join(' AND ')}`).all(JSON.stringify(ids), ...args) as Row[];
  return new Set(rows.map((r) => r.id));
}

function searchOnce(host: SearchHost, input: string, limit: number, cursor: string | null, opts: SearchOptions): P.SearchPage {
  const q = parseSearch(input);
  const { where, args, filtered } = searchFilters(host, q);
  const offset = q.relevance && cursor ? parseInt(cursor) || 0 : 0;
  const dir = q.oldest ? 'ASC' : 'DESC';
  const fts = ftsQuery(q);
  const texts = [...q.phrases, ...q.terms, ...q.filename];
  // Without any tokens a symbol-only search needs the slower substring pass on Enter.
  const literal = texts.some((t) => CJK.test(t) || (!opts.typing && !/[\p{L}\p{N}]/u.test(t)));
  let substring = !!fts && (!!cursor?.endsWith(':s') || literal);
  const timed = !!fts && host.searchTimeReady && !substring && !q.relevance && (!cursor || cursor.startsWith('t'));
  if (cursor && !q.relevance && !timed) {
    const [ts, rowid] = cursor.split(':').map(Number);
    where.push(`(m.ts, m.rowid) ${q.oldest ? '>' : '<'} (?, ?)`);
    args.push(ts, rowid);
  }
  const take = limit + 1;
  const order = `m.ts ${dir}, m.rowid ${dir}`;
  let rows: Row[] = [];
  let limited = false;
  let mode: P.SearchPage['mode'] = fts ? 'fulltext' : 'filters';
  if (fts && !substring) {
    if (q.relevance) {
      const result = ranked(host, q, fts, where, args, 2000);
      limited = result.limited;
      rows = result.matches.slice(offset, offset + take).map(({ r, why }) => ({ ...r, why }));
    } else {
      rows = indexPage(host, q, fts, where, args, take, timed, timed && cursor ? Number(cursor.slice(1)) : null);
    }
    substring = !rows.length && !cursor && !opts.typing && !q.phrases.length;
  }
  if (substring || (!fts && (q.not.length || filtered))) {
    if (substring) mode = 'substring';
    const match = (term: string, op: 'any' | 'file' | 'not') => {
      const like = `%${likeEscape(term)}%`;
      const cols = op === 'file' ? ['files'] : ['files', 'alt', 'preview'];
      const fields = cols.map((c) => `d.${c} LIKE ? ESCAPE '\\'`).join(' OR ');
      // A global miss can visit every message. Scan the smaller detail table once instead of
      // probing two indexes per message. In a single chat, only look up that chat's keys.
      const detail = q.in.length || q.from.length
        ? `EXISTS (SELECT 1 FROM search_key k JOIN search_detail d ON d.rowid = k.key WHERE k.msg = m.id AND (${fields}))`
        : `m.id IN (SELECT k.msg FROM search_detail d CROSS JOIN search_key k ON k.key = d.rowid WHERE ${fields})`;
      if (op === 'file') where.push(detail);
      else {
        where.push(`${op === 'not' ? 'NOT ' : ''}(m.body LIKE ? ESCAPE '\\' OR ${detail})`);
        args.push(like);
      }
      args.push(...cols.map(() => like));
    };
    for (const t of [...q.phrases, ...q.terms]) match(t, 'any');
    for (const t of q.filename) match(t, 'file');
    for (const t of q.not) match(t, 'not');
    rows = host.db.query(`SELECT m.*, m.rowid AS rid FROM message m WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, take, offset) as Row[];
  }

  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const views = host.messageViews(page);
  const last = page[page.length - 1];
  const needle = [...q.phrases, ...q.terms].join(' ').trim();
  const people = !filtered && needle.length >= 2 && opts.people !== false ? host.findPeople(needle) : [];
  const whys = new Map(page.filter((r) => r.why).map((r) => [r.id as string, r.why as string]));
  let top: P.SearchHit[] = [];
  const worded = texts.some((t) => t.length >= 3);
  if (fts && worded && !cursor && !q.relevance && !q.oldest && !q.newest && mode === 'fulltext' && rows.length > 3) {
    const best = topThree(ranked(host, q, fts, where, args, 600).matches);
    const tv = new Map(host.messageViews(best.map((b) => b.r)).map((m) => [m.id, m]));
    for (const { r, why } of best) {
      const message = tv.get(r.id);
      if (message) top.push({ message, snippet: excerpt(message, q), ...(why ? { why } : {}) });
    }
  }
  const shownIds = host.identitiesOf([...views, ...top.map((h) => h.message)]).map((i) => i.id);
  return {
    hits: views.map((m) => ({ message: m, snippet: excerpt(m, q), ...(whys.has(m.id) ? { why: whys.get(m.id) } : {}) })),
    identities: host.identitiesByIds([...shownIds, ...people.map((p) => p.id)]),
    people,
    next: !more ? null : q.relevance ? String(offset + limit) + (substring ? ':s' : '') : timed && !substring ? `t${last.skey}` : `${last.ts}:${last.rid}` + (substring ? ':s' : ''),
    mode,
    ...(top.length ? { top } : {}),
    ...(limited ? { limited } : {}),
  };
}

export function search(host: SearchHost, input: string, limit = 50, cursor: string | null = null, context = 0, opts: SearchOptions = {}): P.SearchPage {
  let page = searchOnce(host, input, limit, cursor, opts);
  const fixed = !page.hits.length && !cursor && !opts.typing ? spellFix(host, input) : null;
  const alt = fixed ? searchOnce(host, fixed, limit, null, opts) : null;
  if (alt?.hits.length) page = { ...alt, corrected: fixed!, people: page.people, identities: [...alt.identities, ...page.identities] };
  if (context > 0) surround(host, page, Math.min(context, 3));
  return page;
}

function* fillTimeIndex(host: SearchHost): Generator<number, void> {
  if (host.searchTimeReady) return;
  const meta = (k: string) => query<TableRow<'meta', 'value'>>(host.db, 'SELECT value FROM meta WHERE key = ?').get(k)?.value;
  const save = host.db.query(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  let below = Number(meta('search_time_rowid') ?? ((host.db.query('SELECT MAX(rowid) AS n FROM message').get() as Row).n ?? 0) + 1);
  const pick = host.db.query(`SELECT m.rowid AS rid, m.id, m.ts, m.body FROM message m WHERE m.rowid < ? AND m.rowid >= ? AND NOT EXISTS (SELECT 1 FROM search_key k WHERE k.msg = m.id)`);
  const taken = host.db.query('SELECT 1 FROM search_key WHERE key = ?');
  const addKey = host.db.query('INSERT INTO search_key (key, msg) VALUES (?, ?)');
  const addText = host.db.query('INSERT INTO search_time (rowid, body) VALUES (?, ?)');
  while (below > 0) {
    const lo = Math.max(0, below - 128);
    const rows = pick.all(below, lo) as Row[];
    host.db
      .transaction(() => {
        for (const r of rows) {
          let key = searchKey(r.ts, r.rid);
          while (taken.get(key)) key++;
          addKey.run(key, r.id);
          addText.run(key, r.body ?? '');
        }
        save.run('search_time_rowid', String(lo));
      })
      .immediate();
    below = lo;
    yield Math.max(1, rows.length);
  }
  save.run('search_time_ready', '1');
  host.searchTimeReady = true;
}

export function* fillSearchIndexSteps(host: SearchHost): Generator<number, void> {
  yield* fillTimeIndex(host);
  if (host.db.query(`SELECT 1 FROM meta WHERE key = 'search_detail_ready'`).get()) return;
  // Keys survive VACUUM and imports. New writes are already covered by the triggers.
  const saved = query<TableRow<'meta', 'value'>>(host.db, `SELECT value FROM meta WHERE key = 'search_detail_before'`).get();
  let before = Number(saved?.value ?? Number.MAX_SAFE_INTEGER);
  const keys = host.db.query('SELECT key FROM search_key WHERE key < ? ORDER BY key DESC LIMIT 256');
  const fill = host.db.query(`INSERT INTO search_fields(id) SELECT k.msg FROM search_key k JOIN message m ON m.id = k.msg
    WHERE k.key >= ? AND k.key < ? AND (json_array_length(m.extra, '$.embeds') > 0 OR EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = k.msg))`);
  for (;;) {
    const rows = keys.all(before) as Row[];
    if (!rows.length) break;
    const lo = rows.at(-1)!.key;
    host.db.transaction(() => {
      fill.run(lo, before);
      host.db.query(`INSERT OR REPLACE INTO meta(key, value) VALUES ('search_detail_before', ?)`).run(String(lo));
    }).immediate();
    before = lo;
    yield rows.length;
  }
  host.db.exec(`INSERT OR REPLACE INTO meta(key, value) VALUES ('search_detail_ready', '1')`);
}
