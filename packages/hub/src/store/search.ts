/**
 * Full-text, substring, spell-corrected, and time-indexed message search domain module extracted from `Store`.
 */
import type * as P from '@dither-chat/protocol';
import { parseSearch } from '@dither-chat/protocol';
import { CJK, editDistance, fold, likeEscape, markSnippet, searchKey, type Row, type SearchOptions, type StoreHost } from './shared.ts';

function ftsQuery(q: P.SearchQuery): string | null {
  const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;
  const parts = [...q.phrases.map(quote), ...q.terms.map((t, i) => quote(t) + (i === q.terms.length - 1 ? '*' : ''))];
  if (!parts.length) return null;
  return parts.join(' ') + q.not.map((t) => ` NOT ${quote(t)}`).join('');
}

function matchPool(host: StoreHost, fts: string, where: string[], args: unknown[], n: number): Row[] {
  const sql = host.searchTimeReady
    ? `SELECT m.*, m.rowid AS rid FROM search_time s CROSS JOIN search_key k ON k.key = s.rowid CROSS JOIN message m ON m.id = k.msg
       WHERE search_time MATCH ? AND ${where.join(' AND ')} ORDER BY s.rowid DESC LIMIT ?`
    : `SELECT m.*, m.rowid AS rid FROM message_fts JOIN message m ON m.rowid = message_fts.rowid
       WHERE message_fts MATCH ? AND ${where.join(' AND ')} ORDER BY m.ts DESC LIMIT ?`;
  return host.db.query(sql).all(fts, ...(args as any[]), n) as Row[];
}

export function rankMatches(host: StoreHost, rows: Row[], q: P.SearchQuery, now = Date.now()): { r: Row; score: number; why: string }[] {
  if (!rows.length) return [];
  const words = [...q.phrases, ...q.terms].map(fold).filter(Boolean);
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
    (host.db.query(`SELECT id FROM identity WHERE person_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(authors)) as Row[]).map((r) => r.id as string),
  );
  const DAY = 86_400_000;
  const parsed = rows.map((r) => {
    const body = fold(r.body ?? '');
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

function spellFix(host: StoreHost, input: string): string | null {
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

function surround(host: StoreHost, page: P.SearchPage, n: number): void {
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

function searchOnce(host: StoreHost, input: string, limit: number, cursor: string | null, opts: SearchOptions): P.SearchPage {
  const q = parseSearch(input);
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
    args.push(JSON.stringify(host.accountsNamed(a)));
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
  if (is.has('pinned')) where.push(`(SELECT e.kind FROM message_event e WHERE e.message_id = m.id AND e.kind IN ('pin', 'unpin') ORDER BY e.at DESC LIMIT 1) = 'pin'`);
  if (is.has('edited')) where.push('m.edited_ts IS NOT NULL');
  const filtered = where.length > 1 || gone !== 'm.deleted = 0';
  const offset = q.relevance && cursor ? parseInt(cursor) || 0 : 0;
  const dir = q.oldest ? 'ASC' : 'DESC';
  const fts = ftsQuery(q);
  const texts = [...q.phrases, ...q.terms];
  const timed = !!fts && host.searchTimeReady && !q.relevance && !texts.some((t) => CJK.test(t)) && (!cursor || cursor.startsWith('t'));
  if (cursor && !q.relevance && !timed) {
    const [ts, rowid] = cursor.split(':').map(Number);
    where.push(`(m.ts, m.rowid) ${q.oldest ? '>' : '<'} (?, ?)`);
    args.push(ts, rowid);
  }
  const take = limit + 1;
  const order = `m.ts ${dir}, m.rowid ${dir}`;
  let substring = !!fts && (!!cursor?.endsWith(':s') || texts.some((t) => CJK.test(t)));
  const fallBack = (n: number) => !n && !cursor && !opts.typing;
  const without = q.not.map(() => `m.body NOT LIKE ? ESCAPE '\\'`);
  const withoutArgs = q.not.map((t) => `%${likeEscape(t)}%`);

  let rows: Row[] = [];
  let mode: P.SearchPage['mode'] = fts ? 'fulltext' : 'filters';
  if (timed && !substring) {
    const at = cursor ? Number(cursor.slice(1)) : null;
    rows = (
      host.db
        .query(
          `SELECT m.*, m.rowid AS rid, s.rowid AS skey FROM search_time s CROSS JOIN search_key k ON k.key = s.rowid CROSS JOIN message m ON m.id = k.msg
           WHERE search_time MATCH ? ${at !== null ? `AND s.rowid ${q.oldest ? '>' : '<'} ?` : ''} AND ${where.join(' AND ')} ORDER BY s.rowid ${dir} LIMIT ?`,
        )
        .all(fts, ...(at !== null ? [at] : []), ...args, take) as Row[]
    ).map((r) => ({ ...r, snip: markSnippet(r.body, texts) }));
    substring = fallBack(rows.length);
  } else if (fts && q.relevance && !substring) {
    rows = rankMatches(host, matchPool(host, fts, where, args, 2000), q)
      .slice(offset, offset + take)
      .map(({ r, why }) => ({ ...r, why, snip: markSnippet(r.body, texts) }));
    substring = fallBack(rows.length);
  } else if (fts && !substring) {
    rows = host.db
      .query(
        `SELECT m.*, m.rowid AS rid, snippet(message_fts, 0, char(1), char(2), '…', 28) AS snip FROM message_fts JOIN message m ON m.rowid = message_fts.rowid
         WHERE message_fts MATCH ? AND ${where.join(' AND ')} ORDER BY ${q.relevance ? 'bm25(message_fts), m.ts DESC' : order} LIMIT ? OFFSET ?`,
      )
      .all(fts, ...args, take, offset) as Row[];
    substring = fallBack(rows.length);
  } else if (!fts && (q.not.length || filtered)) {
    rows = (host.db.query(`SELECT m.*, m.rowid AS rid FROM message m WHERE ${[...where, ...without].join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, ...withoutArgs, take, offset) as Row[]).map((r) => ({
      ...r,
      snip: markSnippet(r.body, []),
    }));
  }
  if (substring) {
    mode = 'substring';
    const like = texts.map(() => `(m.body LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = m.id AND a.alt LIKE ? ESCAPE '\\'))`);
    rows = (
      host.db
        .query(`SELECT m.*, m.rowid AS rid FROM message m WHERE ${[...like, ...without, ...where].join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...texts.flatMap((t) => [`%${likeEscape(t)}%`, `%${likeEscape(t)}%`]), ...withoutArgs, ...args, take, offset) as Row[]
    ).map((r) => ({ ...r, snip: markSnippet(r.body, texts) }));
  }

  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const views = host.messageViews(page);
  const snips = new Map(page.map((r) => [r.id as string, r.snip as string]));
  const last = page[page.length - 1];
  const needle = [...q.phrases, ...q.terms].join(' ').trim();
  const people = needle.length >= 2 && opts.people !== false ? host.findPeople(needle) : [];
  const whys = new Map(page.filter((r) => r.why).map((r) => [r.id as string, r.why as string]));
  let top: P.SearchHit[] = [];
  const worded = texts.some((t) => t.length >= 3);
  if (fts && worded && !cursor && !q.relevance && !q.oldest && !q.newest && mode === 'fulltext' && rows.length > 3) {
    const best = rankMatches(host, matchPool(host, fts, where.filter((w) => !w.startsWith('(m.ts, m.rowid)')), args, 600), q).slice(0, 3);
    const tv = new Map(host.messageViews(best.map((b) => b.r)).map((m) => [m.id, m]));
    top = best.map(({ r, why }) => ({ message: tv.get(r.id as string)!, snippet: markSnippet(r.body, texts), ...(why ? { why } : {}) })).filter((h) => h.message);
  }
  const shownIds = host.identitiesOf([...views, ...top.map((h) => h.message)]).map((i) => i.id);
  return {
    hits: views.map((m) => ({ message: m, snippet: snips.get(m.id) ?? '', ...(whys.has(m.id) ? { why: whys.get(m.id) } : {}) })),
    identities: host.identitiesByIds([...shownIds, ...people.map((p) => p.id)]),
    people,
    next: !more ? null : q.relevance ? String(offset + limit) + (substring ? ':s' : '') : timed && !substring ? `t${last.skey}` : `${last.ts}:${last.rid}` + (substring ? ':s' : ''),
    mode,
    ...(top.length ? { top } : {}),
  };
}

export function search(host: StoreHost, input: string, limit = 50, cursor: string | null = null, context = 0, opts: SearchOptions = {}): P.SearchPage {
  let page = searchOnce(host, input, limit, cursor, opts);
  const fixed = !page.hits.length && !cursor && !opts.typing ? spellFix(host, input) : null;
  const alt = fixed ? searchOnce(host, fixed, limit, null, opts) : null;
  if (alt?.hits.length) page = { ...alt, corrected: fixed!, people: page.people, identities: [...alt.identities, ...page.identities] };
  if (context > 0) surround(host, page, Math.min(context, 3));
  return page;
}

export function* fillSearchIndexSteps(host: StoreHost): Generator<number, void> {
  if (host.searchTimeReady) return;
  const meta = (k: string) => (host.db.query('SELECT value FROM meta WHERE key = ?').get(k) as Row | null)?.value as string | undefined;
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
