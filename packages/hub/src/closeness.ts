/**
 * How much you have had to do with each person, month by month (the people graph's closeness, docs/people-graph.md
 * "Who matters"): what the page sizes people by, and what its time slider replays. Counts only, never message text.
 *
 * A month's weight for someone is the sum of:
 *  - every message in your direct chat with them, theirs and yours (1 each);
 *  - their messages in a group chat you are in, less the bigger the group (2 / people in it, groups up to 50);
 *  - a reply between you and them in a server's channel, either way (1.5), and their mentions of you there (1).
 * And the time you spent in your direct chat with them (1 a minute), and in a voice channel with them (0.5 a minute,
 * split over the others in it, three hours at most a time; voicetime.ts, adversarial voice log only). Plus, per identity, how many friends a
 * fetched profile says you share (mutualFriends). Bots are left out: a bot's direct chat can send thousands of messages
 * a month.
 *
 * The same for each place the graph shows (a server, counting its channels and threads, or a group chat): your own
 * messages there (1 each) and the time you spent in it (1 a minute). Time comes from the hub's record of visits
 * (`visit`), so it only goes back as far as that does.
 *
 * And ties between two people, neither of them you (the graph's circles): replies between them, reactions to each
 * other's messages, and turns one right after the other in a small group chat or a thread few people wrote in (a
 * Zulip topic, a Discord thread), by month; time in a voice channel together, by month, kept apart (`voiceTies`) so
 * the graph can weigh it; and the friends a fetched profile says they have in common with you, who are their friends
 * too. Each pair's replies, reactions, turns and minutes in voice in all are kept too, for a profile's Close to.
 *
 * Worked out on a thread of its own (closeness-worker.ts) on a read-only connection, kept for a while, and asked for
 * by the page apart from the graph, so the graph opens at once.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { attentionTimeIncremental, hydrateAttentionTime, type AttentionTimeRun } from './attention-time.ts';
import { buildGraphPriors, identityKeyMap, type GraphPriors } from './graph-priors.ts';
import { communities } from './graph.ts';
import { readRollup, tableWatermarks, writePackedRollup, writeRollup, type PackedRollup, type RollupSave } from './rollup-cache.ts';
import type { Store } from './store.ts';
import { together, voiceLogged, voiceStretches } from './voicetime.ts';

type Row = Record<string, any>;

export interface ClosenessRun {
  /** Months as year × 12 + month (0-based), UTC. */
  from: number;
  to: number;
  /** Identity id → flat [month, weight × 10] pairs, months ascending. */
  byIdentity: Record<string, number[]>;
  /** A graph place's id → flat [month, weight × 10] pairs: your messages and time there. */
  byPlace: Record<string, number[]>;
  /** Identity id → friends you share, as their profile said. */
  mutual: Record<string, number>;
  /** Ties between two identities, neither you: "a b" (a < b) → flat [month, weight × 10] pairs, months ascending. */
  ties: Record<string, number[]>;
  /** Time in voice together, keyed and laid out as `ties` (adversarial voice log only). */
  voiceTies: Record<string, number[]>;
  /** Per pair as `ties`, in all: [replies, reactions, turns, minutes in voice together, mentions, small events]. */
  tieCounts: Record<string, number[]>;
  /** Directional interaction counts per pair ("a b", a < b): [a->b, b->a] across replies, reactions, and mentions. */
  tieDir?: Record<string, [number, number]>;
  /** Pairs of identities a profile says are friends: flat [a, b]. */
  friendPairs: string[];
  ms: number;
}

const MONTH = `(CAST(strftime('%Y', m.ts / 1000, 'unixepoch') AS INTEGER) * 12 + CAST(strftime('%m', m.ts / 1000, 'unixepoch') AS INTEGER) - 1)`;
const ME = `(SELECT self_identity FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1)`;
const GROUP_MAX = 50;
/** Ties: what each counts for, and how close in time and how small a group turns must be. */
const TIE = { reply: 1, reaction: 0.3, turn: 0.5, mention: 0.8, event: 1.5 };
/** Small events up to this many attendees count as real-world co-attendance ties (skips huge public events). */
const EVENT_TIE_MAX = 35;
const MENTION_RE = /<@(?:identity:(idn_[\w-]+)|([^>\s:][^>\s]*))>/g;
/** Time in a voice channel together, a minute: between two others, and with you (split over the others in it). */
const VOICE_TIE = 0.1;
const VOICE_YOU = 0.5;
/** One stretch together counts for at most this much shared time: two people idling in a channel all day are not closer than after one long talk. */
const VOICE_STRETCH_MAX_MS = 3 * 3600_000;
const TURN_MS = 5 * 60_000;
const TURN_GROUP_MAX = 60;
/** A thread lists nobody, so its size is who wrote in it: up to this many is a conversation, as a small group is. */
const TURN_THREAD_MAX = 20;

function parseMailAddrs(raw: string | null | undefined): string[] {
  if (!raw || raw === '[]') return [];
  try {
    const arr = JSON.parse(raw) as { email?: string }[];
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const x of arr) {
      const e = typeof x?.email === 'string' ? x.email.trim().toLowerCase() : '';
      if (e) out.push(e);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Overlay non-bulk, non-draft email correspondence into closeness (`byIdentity`) and small-thread peer ties (`ties`).
 * Keeps chat and email correspondents on one shared bond graph.
 */
function foldMailCloseness(
  db: Database,
  self: Set<string>,
  bots: Set<string>,
  add: (who: string, mo: number, w: number) => void,
  tie: (a: string | null, b: string | null, mo: number, w: number, kind: number, n?: number) => void,
  monthOf: (ts: number) => number,
) {
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_message'`).get()) return;
  const emailIdent = new Map<string, string>();
  for (const [id, nat] of db.query(`SELECT id, lower(trim(native_id)) FROM identity WHERE network = 'email'`).values() as [string, string][]) {
    if (nat) emailIdent.set(nat, id);
  }
  if (!emailIdent.size) return;
  const selfAddrs = new Set<string>();
  for (const r of db.query('SELECT address, addresses FROM mail_account').all() as Row[]) {
    if (typeof r.address === 'string' && r.address.trim()) selfAddrs.add(r.address.trim().toLowerCase());
    for (const e of parseMailAddrs(r.addresses)) selfAddrs.add(e);
  }
  const threadSpeakers = new Map<string, { ids: Set<string>; mo: number }>();
  for (const [tid, fromAddr, toJson, ccJson, addressed, ts] of db
    .query(
      `SELECT thread_id, lower(trim(COALESCE(from_addr, ''))), to_json, cc_json, addressed, received_at
       FROM mail_message
       WHERE draft = 0 AND (class IS NULL OR class != 'bulk')`,
    )
    .values() as [string, string, string, string, string, number][]) {
    const mo = monthOf(ts);
    const recips = [...new Set([...parseMailAddrs(toJson), ...parseMailAddrs(ccJson)].filter((e) => !selfAddrs.has(e)))];
    if (addressed === 'self') {
      if (recips.length >= 1 && recips.length <= 10) {
        const w = 1.5 / Math.max(1, Math.min(recips.length, 5));
        for (const e of recips) {
          const id = emailIdent.get(e);
          if (id && !self.has(id) && !bots.has(id)) add(id, mo, w);
        }
      }
      continue;
    }
    const fromId = fromAddr && !selfAddrs.has(fromAddr) ? emailIdent.get(fromAddr) : undefined;
    if (!fromId || self.has(fromId) || bots.has(fromId)) continue;
    const total = recips.length + (addressed === 'to' || addressed === 'cc' ? 1 : 0);
    if (total <= 2) add(fromId, mo, 1);
    else if (total <= GROUP_MAX) add(fromId, mo, 2 / Math.max(2, total));
    let st = threadSpeakers.get(tid);
    if (!st) threadSpeakers.set(tid, (st = { ids: new Set(), mo }));
    st.ids.add(fromId);
    if (mo > st.mo) st.mo = mo;
  }
  for (const { ids, mo } of threadSpeakers.values()) {
    const arr = [...ids];
    if (arr.length < 2 || arr.length > TURN_THREAD_MAX) continue;
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) tie(arr[i], arr[j], mo, TIE.turn, 2, 1);
    }
  }
}

export function closeness(db: Database): ClosenessRun {
  const t0 = performance.now();
  const acc = new Map<string, Map<number, number>>();
  const bots = new Set((db.query('SELECT id FROM identity WHERE is_bot = 1').all() as Row[]).map((r) => r.id as string));
  const add = (who: string, mo: number, w: number) => {
    if (bots.has(who)) return;
    let m = acc.get(who);
    if (!m) acc.set(who, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  // Direct chats: every message, either way, counts for the other side.
  for (const r of db
    .query(
      `SELECT p.identity_id AS who, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'direct'
       JOIN participant p ON p.conversation_id = c.id AND p.identity_id NOT IN ${ME}
       GROUP BY who, mo`,
    )
    .all() as Row[])
    add(r.who, r.mo, r.n);
  // Group chats: their messages, worth less the more people are in it.
  const size = new Map<string, number>();
  for (const r of db.query(`SELECT p.conversation_id AS id, count(*) AS n FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'group' GROUP BY p.conversation_id`).all() as Row[])
    size.set(r.id, r.n);
  for (const r of db
    .query(
      `SELECT m.author_id AS who, m.conversation_id AS conv, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'group'
       WHERE m.author_id IS NOT NULL AND m.author_id NOT IN ${ME}
       GROUP BY who, conv, mo`,
    )
    .all() as Row[]) {
    const n = size.get(r.conv) ?? 2;
    if (n <= GROUP_MAX) add(r.who, r.mo, (r.n * 2) / Math.max(2, n));
  }
  // Servers: replies between you and them, either way, and their mentions of you.
  for (const r of db
    .query(
      `SELECT CASE WHEN m.author_id IN ${ME} THEN r.author_id ELSE m.author_id END AS who, ${MONTH} AS mo, count(*) AS n
       FROM message m JOIN message r ON r.id = m.reply_to_id
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
       WHERE m.reply_to_id IS NOT NULL AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND (m.author_id IN ${ME}) <> (r.author_id IN ${ME})
       GROUP BY who, mo`,
    )
    .all() as Row[])
    add(r.who, r.mo, r.n * 1.5);
  for (const r of db
    .query(
      `SELECT m.author_id AS who, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
       WHERE m.mentions_self = 1 AND m.mentions_all = 0 AND m.author_id IS NOT NULL AND m.author_id NOT IN ${ME}
       GROUP BY who, mo`,
    )
    .all() as Row[])
    add(r.who, r.mo, r.n);

  // Places: your own messages, in a server's channels and threads or a group chat.
  const { community, convSpace } = communities(db);
  const conv = new Map<string, Row>((db.query(`SELECT id, shape, parent_id FROM conversation WHERE shape IN ('direct', 'group', 'channel', 'thread')`).all() as Row[]).map((r) => [r.id, r]));
  const placeOf = (id: string | null): string | null => {
    const c = id ? conv.get(id) : undefined;
    if (!c) return null;
    if (c.shape === 'group') return c.id;
    if (c.shape === 'channel') return convSpace.get(c.id) ?? null;
    if (c.shape === 'thread') return convSpace.get(c.parent_id) ?? convSpace.get(c.id) ?? null;
    return null;
  };
  const places = new Map<string, Map<number, number>>();
  const addPlace = (id: string | null, mo: number, w: number) => {
    if (!id) return;
    let m = places.get(id);
    if (!m) places.set(id, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  for (const r of db
    .query(
      `SELECT m.conversation_id AS conv, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('group', 'channel', 'thread')
       WHERE m.author_id IN ${ME} GROUP BY conv, mo`,
    )
    .all() as Row[])
    addPlace(placeOf(r.conv), r.mo, r.n);
  // Time spent: in a place (a chat in it, or the server's own page), or in a direct chat with someone.
  const other = new Map<string, string>();
  for (const r of db.query(`SELECT p.conversation_id AS c, p.identity_id AS i FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct' WHERE p.identity_id NOT IN ${ME}`).all() as Row[]) other.set(r.c, r.i);
  for (const r of db.query('SELECT conversation_id AS conv, space_id AS space, start_at AS at, active FROM visit WHERE active > 0').all() as Row[]) {
    const d = new Date(r.at);
    const mo = d.getUTCFullYear() * 12 + d.getUTCMonth();
    const w = r.active / 60;
    const dm = r.conv ? other.get(r.conv) : undefined;
    if (dm) add(dm, mo, w);
    else addPlace(placeOf(r.conv) ?? (r.space ? community(r.space) : null), mo, w);
  }

  // Ties between two people, neither of them you, nor a bot.
  const self = new Set((db.query(`SELECT id FROM identity WHERE id IN ${ME}`).all() as Row[]).map((r) => r.id as string));
  const tieAcc = new Map<string, Map<number, number>>();
  const voiceAcc = new Map<string, Map<number, number>>();
  const counts = new Map<string, number[]>();
  const dir = new Map<string, [number, number]>();
  /** `kind`: 0 reply, 1 reaction, 2 turn (n of them), 3 voice (n minutes), 4 mention, 5 small event. */
  const tie = (a: string | null, b: string | null, mo: number, w: number, kind: number, n = 1, into = tieAcc, directed = false) => {
    if (!a || !b || a === b || self.has(a) || self.has(b) || bots.has(a) || bots.has(b)) return;
    const ordered = a < b;
    const key = ordered ? `${a} ${b}` : `${b} ${a}`;
    let m = into.get(key);
    if (!m) into.set(key, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
    let c = counts.get(key);
    if (!c) counts.set(key, (c = [0, 0, 0, 0, 0, 0]));
    c[kind] += n;
    if (directed) {
      let d = dir.get(key);
      if (!d) dir.set(key, (d = [0, 0]));
      d[ordered ? 0 : 1] += n;
    }
  };
  // Row by row, the month worked out here: three times quicker than grouping by month in SQL on a big history.
  const monthOf = (ts: number) => {
    const d = new Date(ts);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  for (const [a, b, ts] of db
    .query(`SELECT m.author_id, r.author_id, m.ts FROM message m JOIN message r ON r.id = m.reply_to_id WHERE m.reply_to_id IS NOT NULL AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND m.author_id <> r.author_id`)
    .values() as [string, string, number][])
    tie(a, b, monthOf(ts), TIE.reply, 0, 1, tieAcc, true);
  for (const [a, b, ts] of db
    .query(`SELECT x.identity_id, m.author_id, m.ts FROM reaction x JOIN message m ON m.id = x.message_id WHERE m.author_id IS NOT NULL AND x.identity_id <> m.author_id`)
    .values() as [string, string, number][])
    tie(a, b, monthOf(ts), TIE.reaction, 1, 1, tieAcc, true);
  // Third-party @mentions (<@nativeId> or <@identity:idn_…>) in non-deleted messages.
  const identByNative = new Map<string, string>();
  for (const [id, net, nat] of db.query('SELECT id, network, native_id FROM identity').values() as [string, string, string][]) {
    identByNative.set(`${net}\0${nat}`, id);
  }
  for (const [author, net, ts, body] of db
    .query(`SELECT author_id, network, ts, body FROM message WHERE author_id IS NOT NULL AND deleted = 0 AND body LIKE '%<@%'`)
    .values() as [string, string, number, string][]) {
    if (self.has(author) || bots.has(author)) continue;
    const seen = new Set<string>();
    const mo = monthOf(ts);
    MENTION_RE.lastIndex = 0;
    for (let m = MENTION_RE.exec(body); m; m = MENTION_RE.exec(body)) {
      const target = m[1] ?? identByNative.get(`${net}\0${m[2]}`);
      if (!target || target === author || seen.has(target)) continue;
      seen.add(target);
      tie(author, target, mo, TIE.mention, 4, 1, tieAcc, true);
    }
  }
  // Small-event co-attendance (<= EVENT_TIE_MAX attendees on Luma/Partiful): weighted inversely by event size.
  const events = new Map<string, { id: string; at: number }[]>();
  for (const [iid, net, eid, at] of db.query('SELECT identity_id, network, event_id, seen_at FROM event_seen').values() as [string, string, string, number][]) {
    if (self.has(iid) || bots.has(iid)) continue;
    const ek = `${net}\0${eid}`;
    let l = events.get(ek);
    if (!l) events.set(ek, (l = []));
    l.push({ id: iid, at });
  }
  for (const attendees of events.values()) {
    if (attendees.length < 2 || attendees.length > EVENT_TIE_MAX) continue;
    const w = TIE.event / Math.log2(1 + attendees.length);
    for (let i = 0; i < attendees.length; i++) {
      for (let j = i + 1; j < attendees.length; j++) {
        tie(attendees[i].id, attendees[j].id, monthOf(Math.max(attendees[i].at, attendees[j].at)), w, 5);
      }
    }
  }
  // Turns: a message right after someone else's, within five minutes, in a group chat small enough to be a conversation,
  // or a thread few people wrote in.
  const small = [...size].filter(([, n]) => n <= TURN_GROUP_MAX).map(([id]) => id);
  for (const r of db
    .query(
      `SELECT m.conversation_id AS id FROM message m JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'thread'
       WHERE m.author_id IS NOT NULL GROUP BY m.conversation_id HAVING count(DISTINCT m.author_id) BETWEEN 2 AND ${TURN_THREAD_MAX}`,
    )
    .all() as Row[])
    small.push(r.id);
  if (small.length) {
    const turns = db.query(
      `SELECT author_id AS a, prev AS b, ${MONTH} AS mo, count(*) AS n FROM (
         SELECT m.author_id, m.ts, lag(m.author_id) OVER w AS prev, lag(m.ts) OVER w AS prev_ts FROM message m
         WHERE m.conversation_id = ? AND m.author_id IS NOT NULL WINDOW w AS (ORDER BY m.ts)
       ) m WHERE prev IS NOT NULL AND prev <> author_id AND ts - prev_ts < ${TURN_MS} GROUP BY a, b, mo`,
    );
    for (const id of small) for (const r of turns.all(id) as Row[]) tie(r.a, r.b, r.mo, r.n * TIE.turn, 2, r.n);
  }
  // Voice: time in a channel together, between two others, or with you (toward their closeness to you).
  if (voiceLogged(db))
    together(voiceStretches(db), (a, b, from, ms, all) => {
      const mo = monthOf(from);
      const shared = Math.min(all, VOICE_STRETCH_MAX_MS);
      if (self.has(a) !== self.has(b)) add(self.has(a) ? b : a, mo, (shared / 60_000) * VOICE_YOU);
      else tie(a, b, mo, (shared / 60_000) * VOICE_TIE, 3, Math.round(ms / 60_000), voiceAcc);
    });
  foldMailCloseness(db, self, bots, add, tie, monthOf);
  // Friends: a profile's friends in common with you are its person's friends too.
  const friendPairs: string[] = [];
  const identOf = db.query('SELECT id FROM identity WHERE network = ? AND native_id = ?');
  for (const r of db.query(`SELECT a.target_id AS t, i.network AS net, j.value AS f FROM about a JOIN identity i ON i.id = a.target_id, json_each(a.data, '$.mutualFriends') j WHERE json_valid(a.data)`).all() as Row[]) {
    const o = (identOf.get(r.net, String(r.f)) as Row | null)?.id as string | undefined;
    if (o && o !== r.t && !self.has(o) && !self.has(r.t)) friendPairs.push(r.t, o);
  }

  let from = Infinity;
  let to = -Infinity;
  const flatten = (acc: Map<string, Map<number, number>>) => {
    const out: Record<string, number[]> = {};
    for (const [who, months] of acc) {
      const flat: number[] = [];
      for (const mo of [...months.keys()].sort((a, b) => a - b)) {
        const w = Math.round(months.get(mo)! * 10);
        if (!w) continue;
        flat.push(mo, w);
        from = Math.min(from, mo);
        to = Math.max(to, mo);
      }
      if (flat.length) out[who] = flat;
    }
    return out;
  };
  const byIdentity = flatten(acc);
  const byPlace = flatten(places);
  const ties = flatten(tieAcc);
  const voiceTies = flatten(voiceAcc);
  const tieCounts: Record<string, number[]> = {};
  for (const [k, c] of counts) tieCounts[k] = c;
  const tieDir: Record<string, [number, number]> = {};
  for (const [k, d] of dir) tieDir[k] = d;
  // Friends in common, as profiles said.
  const mutual: Record<string, number> = {};
  for (const r of db.query(`SELECT target_id, json_array_length(data, '$.mutualFriends') AS n FROM about WHERE json_valid(data) AND json_type(data, '$.mutualFriends') = 'array'`).all() as Row[])
    if (r.n > 0) mutual[r.target_id] = r.n;
  const now = new Date();
  const thisMonth = now.getUTCFullYear() * 12 + now.getUTCMonth();
  return { from: Number.isFinite(from) ? from : thisMonth, to: Math.max(Number.isFinite(to) ? to : thisMonth, thisMonth), byIdentity, byPlace, mutual, ties, voiceTies, tieCounts, tieDir, friendPairs, ms: Math.round(performance.now() - t0) };
}

/** Each person's months, summed over their identities: what GET /api/graph/activity answers, keyed as the graph is. */
export function activityView(store: Store, run: ClosenessRun): P.GraphActivity {
  const people: Record<string, number[]> = {};
  const mutual: Record<string, number> = {};
  const merged = new Map<string, Map<number, number>>();
  for (const r of store.db.query('SELECT id, person_id FROM identity').all() as Row[]) {
    const key = r.person_id ?? r.id;
    const flat = run.byIdentity[r.id];
    if (flat) {
      let m = merged.get(key);
      if (!m) merged.set(key, (m = new Map()));
      for (let i = 0; i < flat.length; i += 2) m.set(flat[i], (m.get(flat[i]) ?? 0) + flat[i + 1]);
    }
    const f = run.mutual[r.id];
    if (f) mutual[key] = Math.max(mutual[key] ?? 0, f);
  }
  for (const [key, m] of merged) people[key] = [...m.keys()].sort((a, b) => a - b).flatMap((mo) => [mo, m.get(mo)!]);
  return { from: run.from, to: run.to, people, mutual, places: run.byPlace, ties: tiesView(store, run) };
}

/** Pairs under this much in all (weight × 10) are left out: a reply or two between strangers in a busy server. */
const TIE_MIN = 20;

/** Each identity's graph key: its person, else itself. */
function keysOf(store: Store): Map<string, string> {
  const keyOf = new Map<string, string>();
  for (const r of store.db.query('SELECT id, person_id FROM identity').all() as Row[]) keyOf.set(r.id, r.person_id ?? r.id);
  return keyOf;
}

/** Identity pairs' monthly runs summed by the graph's keys: pairs inside one person dropped. */
function byKeys(keyOf: Map<string, string>, of: Record<string, number[]>): Map<string, Map<number, number>> {
  const pair = new Map<string, Map<number, number>>();
  for (const [k, flat] of Object.entries(of)) {
    const [x, y] = k.split(' ');
    const a = keyOf.get(x) ?? x;
    const b = keyOf.get(y) ?? y;
    if (a === b) continue;
    const pk = a < b ? `${a} ${b}` : `${b} ${a}`;
    let m = pair.get(pk);
    if (!m) pair.set(pk, (m = new Map()));
    for (let i = 0; i < flat.length; i += 2) m.set(flat[i], (m.get(flat[i]) ?? 0) + flat[i + 1]);
  }
  return pair;
}

/** Ties keyed as the graph is: each identity as its person, pairs inside one person dropped, small ones left out. */
function tiesView(store: Store, run: ClosenessRun): P.GraphTies {
  const keyOf = keysOf(store);
  const ids: string[] = [];
  const at = new Map<string, number>();
  const ix = (id: string) => at.get(id) ?? (at.set(id, ids.length), ids.push(id), ids.length - 1);
  const runs = (pair: Map<string, Map<number, number>>) => {
    const out: number[] = [];
    for (const [pk, m] of pair) {
      let total = 0;
      for (const w of m.values()) total += w;
      if (total < TIE_MIN) continue;
      const [a, b] = pk.split(' ');
      const months = [...m.keys()].sort((p, q) => p - q);
      out.push(ix(a), ix(b), months.length);
      for (const mo of months) out.push(mo, m.get(mo)!);
    }
    return out;
  };
  const links = runs(byKeys(keyOf, run.ties));
  const voice = runs(byKeys(keyOf, run.voiceTies));
  const friends: number[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < run.friendPairs.length; i += 2) {
    const a = keyOf.get(run.friendPairs[i]) ?? run.friendPairs[i];
    const b = keyOf.get(run.friendPairs[i + 1]) ?? run.friendPairs[i + 1];
    const pk = a < b ? `${a} ${b}` : `${b} ${a}`;
    if (a === b || seen.has(pk)) continue;
    seen.add(pk);
    friends.push(ix(a), ix(b));
  }
  return { ids, links, friends, ...(voice.length ? { voice } : {}) };
}

/** What a friendship counts for in a tie, and what is added to each side's total, as the graph's ties.ts. */
const FRIEND = 6;
const SHRINK = 6;
const DEFAULT_FADE = 18;

interface PairSum {
  a: string;
  b: string;
  /** Faded talk and voice (voice times its weight), the friendship, and what was counted. */
  w: number;
  counts: number[];
  /** Directed counts [a->b, b->a] across replies, reactions, and mentions. */
  dir: [number, number];
  friends: boolean;
}

/** Every pair's tie by the graph's keys, summed and faded to now, with each key's total: worked out once a run. */
const pairSums = new WeakMap<ClosenessRun, { key: string; at: number; pairs: Map<string, PairSum>; total: Map<string, number>; of: Map<string, string[]> }>();

function sums(store: Store, run: ClosenessRun, fade: number, voiceW: number, at: number) {
  const key = `${fade} ${voiceW} ${at}`;
  const kept = pairSums.get(run);
  if (kept && kept.key === key) return kept;
  const keyOf = keysOf(store);
  const pairs = new Map<string, PairSum>();
  const get = (pk: string) => {
    let p = pairs.get(pk);
    if (!p) {
      const [a, b] = pk.split(' ');
      pairs.set(pk, (p = { a, b, w: 0, counts: [0, 0, 0, 0, 0, 0], dir: [0, 0], friends: false }));
    }
    return p;
  };
  const faded = (m: Map<number, number>) => {
    let t = 0;
    for (const [mo, w] of m) if (mo <= at) t += (w / 10) * Math.exp(-(at - mo) / fade);
    return t;
  };
  for (const [pk, m] of byKeys(keyOf, run.ties)) get(pk).w += faded(m);
  for (const [pk, m] of byKeys(keyOf, run.voiceTies)) get(pk).w += voiceW * faded(m);
  for (const [k, c] of Object.entries(run.tieCounts)) {
    const [x, y] = k.split(' ');
    const a = keyOf.get(x) ?? x;
    const b = keyOf.get(y) ?? y;
    if (a === b) continue;
    const p = get(a < b ? `${a} ${b}` : `${b} ${a}`);
    for (let i = 0; i < 6; i++) p.counts[i] += c[i] ?? 0;
  }
  for (const [k, d] of Object.entries(run.tieDir ?? {})) {
    const [x, y] = k.split(' ');
    const a = keyOf.get(x) ?? x;
    const b = keyOf.get(y) ?? y;
    if (a === b) continue;
    const sameOrder = a < b;
    const p = get(sameOrder ? `${a} ${b}` : `${b} ${a}`);
    p.dir[0] += sameOrder ? d[0] : d[1];
    p.dir[1] += sameOrder ? d[1] : d[0];
  }
  for (let i = 0; i < run.friendPairs.length; i += 2) {
    const a = keyOf.get(run.friendPairs[i]) ?? run.friendPairs[i];
    const b = keyOf.get(run.friendPairs[i + 1]) ?? run.friendPairs[i + 1];
    if (a === b) continue;
    const p = get(a < b ? `${a} ${b}` : `${b} ${a}`);
    if (!p.friends) p.w += FRIEND;
    p.friends = true;
  }
  // Damp heavily one-way directed ties (fan replying to a creator) relative to reciprocal two-way friendships.
  for (const p of pairs.values()) {
    const dirSum = p.dir[0] + p.dir[1];
    if (dirSum >= 4 && (p.dir[0] === 0 || p.dir[1] === 0) && !p.friends && p.counts[3] < 5) {
      p.w *= 0.65;
    }
  }
  const total = new Map<string, number>();
  const of = new Map<string, string[]>();
  for (const [pk, p] of pairs) {
    for (const k of [p.a, p.b]) {
      total.set(k, (total.get(k) ?? 0) + p.w);
      let l = of.get(k);
      if (!l) of.set(k, (l = []));
      l.push(pk);
    }
  }
  const out = { key, at, pairs, total, of };
  pairSums.set(run, out);
  return out;
}

/**
 * Who someone is closest to, among people other than you (GET /api/persons/:id/close): each tie's talk and voice,
 * faded to now as the graph fades talk (your tuning's fade and voice weight), and friendship, divided by how much both
 * have of it all (association strength, as the graph's ties.ts; the small places they share, which the graph adds, are
 * left out). Strongest first, up to `limit`, with what each counted.
 */
export function closeTo(store: Store, run: ClosenessRun, key: string, tuning: P.GraphTuning | null, limit = 12, now = new Date()): P.CloseView[] {
  const at = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const s = sums(store, run, tuning?.fade ?? DEFAULT_FADE, tuning?.voice ?? 1, at);
  const mine = s.total.get(key) ?? 0;
  const out: (P.CloseView & { pk: string })[] = [];
  for (const pk of s.of.get(key) ?? []) {
    const p = s.pairs.get(pk)!;
    if (!(p.w > 0)) continue;
    const other = p.a === key ? p.b : p.a;
    const strength = p.w / Math.sqrt((mine + SHRINK) * ((s.total.get(other) ?? 0) + SHRINK));
    const mutual = (p.dir[0] > 0 && p.dir[1] > 0) || p.counts[3] >= 5 || p.friends;
    out.push({
      pk,
      key: other,
      identityId: other,
      strength,
      replies: p.counts[0],
      reactions: p.counts[1],
      turns: p.counts[2],
      voiceMinutes: p.counts[3],
      ...(p.counts[4] ? { mentions: p.counts[4] } : {}),
      ...(p.counts[5] ? { events: p.counts[5] } : {}),
      ...(mutual ? { mutual: true } : {}),
      friends: p.friends,
    });
  }
  out.sort((x, y) => y.strength - x.strength || x.key.localeCompare(y.key));
  // A person's key names no identity: the one they are shown by, else any of theirs.
  const shown = out.slice(0, limit);
  const one = store.db.query(`SELECT coalesce(p.face_id, (SELECT i.id FROM identity i WHERE i.person_id = p.id ORDER BY i.id LIMIT 1)) AS id FROM person p WHERE p.id = ?`);
  for (const c of shown) c.identityId = ((one.get(c.key) as Row | null)?.id as string | undefined) ?? c.key;
  return shown.map(({ pk: _pk, ...c }) => ({ ...c, strength: Math.round(c.strength * 1000) / 1000 }));
}

const CLOSENESS_KEY = 'closeness';
const CLOSENESS_VER = 1;
export const MATCH_TIES_KEY = 'match_ties';
const MATCH_TIES_VER = 1;

interface ClosenessWatermark {
  maxMsgRowid: number;
  maxRxnRowid: number;
  selfSig: string;
  botSig: string;
}

/** Raw message + reaction monthly accumulators (unrounded, independent of fast-changing visit/about/voice tables). */
interface ClosenessBaseSnapshot {
  byIdentity: Record<string, number[]>; // flat [mo, weight]
  byPlace: Record<string, number[]>;
  ties: Record<string, number[]>;
  tieCounts: Record<string, number[]>; // [replies, reactions, turns, 0, mentions, 0]
  tieDir: Record<string, [number, number]>;
  /** Small group / thread conversation id -> [lastTs, lastAuthorId] for turn continuity. */
  turnTail: Record<string, [number, string]>;
  /** Eligible thread conversation ids (2..TURN_THREAD_MAX distinct authors). */
  smallThreads: string[];
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

function closenessSelfBots(db: Database) {
  const selfList = (db.query(`SELECT id FROM identity WHERE id IN ${ME}`).all() as Row[]).map((r) => r.id as string).sort();
  const botList = (db.query('SELECT id FROM identity WHERE is_bot = 1').all() as Row[]).map((r) => r.id as string).sort();
  return {
    self: new Set(selfList),
    bots: new Set(botList),
    selfSig: selfList.join(','),
    botSig: `${botList.length}:${botList[0] ?? ''}:${botList[botList.length - 1] ?? ''}`,
  };
}

function loadMonthMap(raw: Record<string, number[]>): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  for (const [k, flat] of Object.entries(raw)) {
    const m = new Map<number, number>();
    for (let i = 0; i < flat.length; i += 2) m.set(flat[i], flat[i + 1]);
    out.set(k, m);
  }
  return out;
}

function dumpMonthMap(map: Map<string, Map<number, number>>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [k, m] of map) {
    const flat: number[] = [];
    for (const [mo, w] of m) {
      const rv = r4(w);
      if (rv) flat.push(mo, rv);
    }
    if (flat.length) out[k] = flat;
  }
  return out;
}

/** Overlay fast non-message tables (visit, event_seen, voice, about) onto the message+reaction base to build ClosenessRun. */
function finalizeCloseness(db: Database, base: ClosenessBaseSnapshot, self: Set<string>, bots: Set<string>, t0: number): ClosenessRun {
  const acc = loadMonthMap(base.byIdentity);
  const places = loadMonthMap(base.byPlace);
  const tieAcc = loadMonthMap(base.ties);
  const voiceAcc = new Map<string, Map<number, number>>();
  const counts = new Map<string, number[]>();
  for (const [k, c] of Object.entries(base.tieCounts)) counts.set(k, c.slice());
  const dir = new Map<string, [number, number]>();
  for (const [k, d] of Object.entries(base.tieDir)) dir.set(k, [d[0], d[1]]);

  const add = (who: string, mo: number, w: number) => {
    if (bots.has(who)) return;
    let m = acc.get(who);
    if (!m) acc.set(who, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const addPlace = (id: string | null, mo: number, w: number) => {
    if (!id) return;
    let m = places.get(id);
    if (!m) places.set(id, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const tie = (a: string | null, b: string | null, mo: number, w: number, kind: number, n = 1, into = tieAcc) => {
    if (!a || !b || a === b || self.has(a) || self.has(b) || bots.has(a) || bots.has(b)) return;
    const key = a < b ? `${a} ${b}` : `${b} ${a}`;
    let m = into.get(key);
    if (!m) into.set(key, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
    let c = counts.get(key);
    if (!c) counts.set(key, (c = [0, 0, 0, 0, 0, 0]));
    c[kind] += n;
  };
  const monthOf = (ts: number) => {
    const d = new Date(ts);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };

  const { community, convSpace } = communities(db);
  const conv = new Map<string, Row>((db.query(`SELECT id, shape, parent_id FROM conversation WHERE shape IN ('direct', 'group', 'channel', 'thread')`).all() as Row[]).map((r) => [r.id, r]));
  const placeOf = (id: string | null): string | null => {
    const c = id ? conv.get(id) : undefined;
    if (!c) return null;
    if (c.shape === 'group') return c.id;
    if (c.shape === 'channel') return convSpace.get(c.id) ?? null;
    if (c.shape === 'thread') return convSpace.get(c.parent_id) ?? convSpace.get(c.id) ?? null;
    return null;
  };
  const other = new Map<string, string>();
  for (const r of db.query(`SELECT p.conversation_id AS c, p.identity_id AS i FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct' WHERE p.identity_id NOT IN ${ME}`).all() as Row[]) other.set(r.c, r.i);
  for (const r of db.query('SELECT conversation_id AS conv, space_id AS space, start_at AS at, active FROM visit WHERE active > 0').all() as Row[]) {
    const d = new Date(r.at);
    const mo = d.getUTCFullYear() * 12 + d.getUTCMonth();
    const w = r.active / 60;
    const dm = r.conv ? other.get(r.conv) : undefined;
    if (dm) add(dm, mo, w);
    else addPlace(placeOf(r.conv) ?? (r.space ? community(r.space) : null), mo, w);
  }

  // Small-event co-attendance
  const events = new Map<string, { id: string; at: number }[]>();
  for (const [iid, net, eid, at] of db.query('SELECT identity_id, network, event_id, seen_at FROM event_seen').values() as [string, string, string, number][]) {
    if (self.has(iid) || bots.has(iid)) continue;
    const ek = `${net}\0${eid}`;
    let l = events.get(ek);
    if (!l) events.set(ek, (l = []));
    l.push({ id: iid, at });
  }
  for (const attendees of events.values()) {
    if (attendees.length < 2 || attendees.length > EVENT_TIE_MAX) continue;
    const w = TIE.event / Math.log2(1 + attendees.length);
    for (let i = 0; i < attendees.length; i++) {
      for (let j = i + 1; j < attendees.length; j++) {
        tie(attendees[i].id, attendees[j].id, monthOf(Math.max(attendees[i].at, attendees[j].at)), w, 5);
      }
    }
  }

  // Voice stretches
  if (voiceLogged(db)) {
    together(voiceStretches(db), (a, b, from, ms, all) => {
      const mo = monthOf(from);
      const shared = Math.min(all, VOICE_STRETCH_MAX_MS);
      if (self.has(a) !== self.has(b)) add(self.has(a) ? b : a, mo, (shared / 60_000) * VOICE_YOU);
      else tie(a, b, mo, (shared / 60_000) * VOICE_TIE, 3, Math.round(ms / 60_000), voiceAcc);
    });
  }
  foldMailCloseness(db, self, bots, add, tie, monthOf);

  // Friends & mutuals from about
  const friendPairs: string[] = [];
  const identOf = db.query('SELECT id FROM identity WHERE network = ? AND native_id = ?');
  for (const r of db.query(`SELECT a.target_id AS t, i.network AS net, j.value AS f FROM about a JOIN identity i ON i.id = a.target_id, json_each(a.data, '$.mutualFriends') j WHERE json_valid(a.data)`).all() as Row[]) {
    const o = (identOf.get(r.net, String(r.f)) as Row | null)?.id as string | undefined;
    if (o && o !== r.t && !self.has(o) && !self.has(r.t)) friendPairs.push(r.t, o);
  }
  const mutual: Record<string, number> = {};
  for (const r of db.query(`SELECT target_id, json_array_length(data, '$.mutualFriends') AS n FROM about WHERE json_valid(data) AND json_type(data, '$.mutualFriends') = 'array'`).all() as Row[])
    if (r.n > 0) mutual[r.target_id] = r.n;

  let from = Infinity;
  let to = -Infinity;
  const flatten = (m: Map<string, Map<number, number>>) => {
    const out: Record<string, number[]> = {};
    for (const [who, months] of m) {
      const flat: number[] = [];
      for (const mo of [...months.keys()].sort((a, b) => a - b)) {
        const w = Math.round(months.get(mo)! * 10);
        if (!w) continue;
        flat.push(mo, w);
        from = Math.min(from, mo);
        to = Math.max(to, mo);
      }
      if (flat.length) out[who] = flat;
    }
    return out;
  };
  const byIdentity = flatten(acc);
  const byPlace = flatten(places);
  const ties = flatten(tieAcc);
  const voiceTies = flatten(voiceAcc);
  const tieCounts: Record<string, number[]> = {};
  for (const [k, c] of counts) tieCounts[k] = c;
  const tieDir: Record<string, [number, number]> = {};
  for (const [k, d] of dir) tieDir[k] = d;
  const now = new Date();
  const thisMonth = now.getUTCFullYear() * 12 + now.getUTCMonth();
  return {
    from: Number.isFinite(from) ? from : thisMonth,
    to: Math.max(Number.isFinite(to) ? to : thisMonth, thisMonth),
    byIdentity,
    byPlace,
    mutual,
    ties,
    voiceTies,
    tieCounts,
    tieDir,
    friendPairs,
    ms: Math.round(performance.now() - t0),
  };
}

function buildClosenessBaseFull(db: Database, maxMsgRowid: number, maxRxnRowid: number, self: Set<string>, bots: Set<string>): ClosenessBaseSnapshot {
  const acc = new Map<string, Map<number, number>>();
  const places = new Map<string, Map<number, number>>();
  const tieAcc = new Map<string, Map<number, number>>();
  const counts = new Map<string, number[]>();
  const dir = new Map<string, [number, number]>();

  const add = (who: string, mo: number, w: number) => {
    if (bots.has(who)) return;
    let m = acc.get(who);
    if (!m) acc.set(who, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const addPlace = (id: string | null, mo: number, w: number) => {
    if (!id) return;
    let m = places.get(id);
    if (!m) places.set(id, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const tie = (a: string | null, b: string | null, mo: number, w: number, kind: number, n = 1, directed = false) => {
    if (!a || !b || a === b || self.has(a) || self.has(b) || bots.has(a) || bots.has(b)) return;
    const ordered = a < b;
    const key = ordered ? `${a} ${b}` : `${b} ${a}`;
    let m = tieAcc.get(key);
    if (!m) tieAcc.set(key, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
    let c = counts.get(key);
    if (!c) counts.set(key, (c = [0, 0, 0, 0, 0, 0]));
    c[kind] += n;
    if (directed) {
      let d = dir.get(key);
      if (!d) dir.set(key, (d = [0, 0]));
      d[ordered ? 0 : 1] += n;
    }
  };
  const monthOf = (ts: number) => {
    const d = new Date(ts);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };

  for (const r of db
    .query(
      `SELECT p.identity_id AS who, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'direct'
       JOIN participant p ON p.conversation_id = c.id AND p.identity_id NOT IN ${ME}
       WHERE m.rowid <= ? GROUP BY who, mo`,
    )
    .all(maxMsgRowid) as Row[])
    add(r.who, r.mo, r.n);

  const size = new Map<string, number>();
  for (const r of db.query(`SELECT p.conversation_id AS id, count(*) AS n FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'group' GROUP BY p.conversation_id`).all() as Row[])
    size.set(r.id, r.n);
  for (const r of db
    .query(
      `SELECT m.author_id AS who, m.conversation_id AS conv, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'group'
       WHERE m.rowid <= ? AND m.author_id IS NOT NULL AND m.author_id NOT IN ${ME}
       GROUP BY who, conv, mo`,
    )
    .all(maxMsgRowid) as Row[]) {
    const n = size.get(r.conv) ?? 2;
    if (n <= GROUP_MAX) add(r.who, r.mo, (r.n * 2) / Math.max(2, n));
  }

  for (const r of db
    .query(
      `SELECT CASE WHEN m.author_id IN ${ME} THEN r.author_id ELSE m.author_id END AS who, ${MONTH} AS mo, count(*) AS n
       FROM message m JOIN message r ON r.id = m.reply_to_id
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
       WHERE m.reply_to_id IS NOT NULL AND m.rowid <= ? AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND (m.author_id IN ${ME}) <> (r.author_id IN ${ME})
       GROUP BY who, mo`,
    )
    .all(maxMsgRowid) as Row[])
    add(r.who, r.mo, r.n * 1.5);

  for (const r of db
    .query(
      `SELECT m.author_id AS who, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
       WHERE m.rowid <= ? AND m.mentions_self = 1 AND m.mentions_all = 0 AND m.author_id IS NOT NULL AND m.author_id NOT IN ${ME}
       GROUP BY who, mo`,
    )
    .all(maxMsgRowid) as Row[])
    add(r.who, r.mo, r.n);

  const { convSpace } = communities(db);
  const conv = new Map<string, Row>((db.query(`SELECT id, shape, parent_id FROM conversation WHERE shape IN ('direct', 'group', 'channel', 'thread')`).all() as Row[]).map((r) => [r.id, r]));
  const placeOf = (id: string | null): string | null => {
    const c = id ? conv.get(id) : undefined;
    if (!c) return null;
    if (c.shape === 'group') return c.id;
    if (c.shape === 'channel') return convSpace.get(c.id) ?? null;
    if (c.shape === 'thread') return convSpace.get(c.parent_id) ?? convSpace.get(c.id) ?? null;
    return null;
  };
  for (const r of db
    .query(
      `SELECT m.conversation_id AS conv, ${MONTH} AS mo, count(*) AS n FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('group', 'channel', 'thread')
       WHERE m.rowid <= ? AND m.author_id IN ${ME} GROUP BY conv, mo`,
    )
    .all(maxMsgRowid) as Row[])
    addPlace(placeOf(r.conv), r.mo, r.n);

  for (const [a, b, ts] of db
    .query(`SELECT m.author_id, r.author_id, m.ts FROM message m JOIN message r ON r.id = m.reply_to_id WHERE m.reply_to_id IS NOT NULL AND m.rowid <= ? AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND m.author_id <> r.author_id`)
    .values(maxMsgRowid) as [string, string, number][])
    tie(a, b, monthOf(ts), TIE.reply, 0, 1, true);

  for (const [a, b, ts] of db
    .query(`SELECT x.identity_id, m.author_id, m.ts FROM reaction x JOIN message m ON m.id = x.message_id WHERE x.rowid <= ? AND m.author_id IS NOT NULL AND x.identity_id <> m.author_id`)
    .values(maxRxnRowid) as [string, string, number][])
    tie(a, b, monthOf(ts), TIE.reaction, 1, 1, true);

  const identByNative = new Map<string, string>();
  for (const [id, net, nat] of db.query('SELECT id, network, native_id FROM identity').values() as [string, string, string][]) {
    identByNative.set(`${net}\0${nat}`, id);
  }
  for (const [author, net, ts, body] of db
    .query(`SELECT author_id, network, ts, body FROM message WHERE rowid <= ? AND author_id IS NOT NULL AND deleted = 0 AND body LIKE '%<@%'`)
    .values(maxMsgRowid) as [string, string, number, string][]) {
    if (self.has(author) || bots.has(author)) continue;
    const seen = new Set<string>();
    const mo = monthOf(ts);
    MENTION_RE.lastIndex = 0;
    for (let m = MENTION_RE.exec(body); m; m = MENTION_RE.exec(body)) {
      const target = m[1] ?? identByNative.get(`${net}\0${m[2]}`);
      if (!target || target === author || seen.has(target)) continue;
      seen.add(target);
      tie(author, target, mo, TIE.mention, 4, 1, true);
    }
  }

  const small = [...size].filter(([, n]) => n <= TURN_GROUP_MAX).map(([id]) => id);
  const smallThreads: string[] = [];
  for (const r of db
    .query(
      `SELECT m.conversation_id AS id FROM message m JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'thread'
       WHERE m.rowid <= ? AND m.author_id IS NOT NULL GROUP BY m.conversation_id HAVING count(DISTINCT m.author_id) BETWEEN 2 AND ${TURN_THREAD_MAX}`,
    )
    .all(maxMsgRowid) as Row[]) {
    small.push(r.id);
    smallThreads.push(r.id);
  }
  const turnTail: Record<string, [number, string]> = {};
  if (small.length) {
    const msgQ = db.query('SELECT author_id, ts FROM message WHERE conversation_id = ? AND author_id IS NOT NULL AND rowid <= ? ORDER BY ts');
    for (const id of small) {
      let prevAuthor: string | null = null;
      let prevTs = 0;
      for (const [aid, ts] of msgQ.values(id, maxMsgRowid) as [string, number][]) {
        if (prevAuthor !== null && prevAuthor !== aid && ts - prevTs < TURN_MS) {
          tie(aid, prevAuthor, monthOf(ts), TIE.turn, 2, 1);
        }
        prevAuthor = aid;
        prevTs = ts;
      }
      if (prevAuthor !== null) turnTail[id] = [prevTs, prevAuthor];
    }
  }

  const tieCounts: Record<string, number[]> = {};
  for (const [k, c] of counts) tieCounts[k] = c;
  const tieDir: Record<string, [number, number]> = {};
  for (const [k, d] of dir) tieDir[k] = d;
  return {
    byIdentity: dumpMonthMap(acc),
    byPlace: dumpMonthMap(places),
    ties: dumpMonthMap(tieAcc),
    tieCounts,
    tieDir,
    turnTail,
    smallThreads,
  };
}

/** Fast startup hydration of `ClosenessRun` from `rollup_cache`. */
export function hydrateCloseness(db: Database): { run: ClosenessRun; updatedAt: number } | null {
  const t0 = performance.now();
  const cached = readRollup<ClosenessWatermark, ClosenessBaseSnapshot>(db, CLOSENESS_KEY, CLOSENESS_VER);
  if (!cached) return null;
  const { self, bots } = closenessSelfBots(db);
  return { run: finalizeCloseness(db, cached.data, self, bots, t0), updatedAt: cached.updatedAt };
}

/**
 * Computes `ClosenessRun` incrementally from `rollup_cache` past its rowid watermark; falls back to full scan
 * on first run, self/bot identity change, or historical backfill into small groups/threads.
 */
export function closenessIncremental(db: Database): { run: ClosenessRun; save: RollupSave<ClosenessWatermark, ClosenessBaseSnapshot> | null } {
  const t0 = performance.now();
  const { maxMsgRowid, maxRxnRowid } = tableWatermarks(db);
  const { self, bots, selfSig, botSig } = closenessSelfBots(db);
  const cached = readRollup<ClosenessWatermark, ClosenessBaseSnapshot>(db, CLOSENESS_KEY, CLOSENESS_VER);

  if (
    !cached ||
    cached.watermark.selfSig !== selfSig ||
    cached.watermark.botSig !== botSig ||
    maxMsgRowid < cached.watermark.maxMsgRowid ||
    maxRxnRowid < cached.watermark.maxRxnRowid
  ) {
    const base = buildClosenessBaseFull(db, maxMsgRowid, maxRxnRowid, self, bots);
    const run = finalizeCloseness(db, base, self, bots, t0);
    return { run, save: { key: CLOSENESS_KEY, version: CLOSENESS_VER, watermark: { maxMsgRowid, maxRxnRowid, selfSig, botSig }, data: base } };
  }

  const wm = cached.watermark;
  if (maxMsgRowid === wm.maxMsgRowid && maxRxnRowid === wm.maxRxnRowid) {
    return { run: finalizeCloseness(db, cached.data, self, bots, t0), save: null };
  }

  const acc = loadMonthMap(cached.data.byIdentity);
  const places = loadMonthMap(cached.data.byPlace);
  const tieAcc = loadMonthMap(cached.data.ties);
  const counts = new Map<string, number[]>();
  for (const [k, c] of Object.entries(cached.data.tieCounts)) counts.set(k, c.slice());
  const dir = new Map<string, [number, number]>();
  for (const [k, d] of Object.entries(cached.data.tieDir)) dir.set(k, [d[0], d[1]]);
  const turnTail: Record<string, [number, string]> = { ...cached.data.turnTail };
  const smallThreadSet = new Set(cached.data.smallThreads);

  const add = (who: string, mo: number, w: number) => {
    if (bots.has(who)) return;
    let m = acc.get(who);
    if (!m) acc.set(who, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const addPlace = (id: string | null, mo: number, w: number) => {
    if (!id) return;
    let m = places.get(id);
    if (!m) places.set(id, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
  };
  const tie = (a: string | null, b: string | null, mo: number, w: number, kind: number, n = 1, directed = false) => {
    if (!a || !b || a === b || self.has(a) || self.has(b) || bots.has(a) || bots.has(b)) return;
    const ordered = a < b;
    const key = ordered ? `${a} ${b}` : `${b} ${a}`;
    let m = tieAcc.get(key);
    if (!m) tieAcc.set(key, (m = new Map()));
    m.set(mo, (m.get(mo) ?? 0) + w);
    let c = counts.get(key);
    if (!c) counts.set(key, (c = [0, 0, 0, 0, 0, 0]));
    c[kind] += n;
    if (directed) {
      let d = dir.get(key);
      if (!d) dir.set(key, (d = [0, 0]));
      d[ordered ? 0 : 1] += n;
    }
  };
  const monthOf = (ts: number) => {
    const d = new Date(ts);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };

  if (maxMsgRowid > wm.maxMsgRowid) {
    const { convSpace } = communities(db);
    const conv = new Map<string, Row>((db.query(`SELECT id, shape, parent_id FROM conversation WHERE shape IN ('direct', 'group', 'channel', 'thread')`).all() as Row[]).map((r) => [r.id, r]));
    const placeOf = (id: string | null): string | null => {
      const c = id ? conv.get(id) : undefined;
      if (!c) return null;
      if (c.shape === 'group') return c.id;
      if (c.shape === 'channel') return convSpace.get(c.id) ?? null;
      if (c.shape === 'thread') return convSpace.get(c.parent_id) ?? convSpace.get(c.id) ?? null;
      return null;
    };
    const dmOther = new Map<string, string[]>();
    for (const [cid, iid] of db
      .query(`SELECT p.conversation_id, p.identity_id FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct' WHERE p.identity_id NOT IN ${ME}`)
      .values() as [string, string][]) {
      let l = dmOther.get(cid);
      if (!l) dmOther.set(cid, (l = []));
      l.push(iid);
    }
    const size = new Map<string, number>();
    for (const r of db.query(`SELECT p.conversation_id AS id, count(*) AS n FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'group' GROUP BY p.conversation_id`).all() as Row[])
      size.set(r.id, r.n);
    const identByNative = new Map<string, string>();
    for (const [id, net, nat] of db.query('SELECT id, network, native_id FROM identity').values() as [string, string, string][]) {
      identByNative.set(`${net}\0${nat}`, id);
    }
    const replyAuthorQ = db.query('SELECT author_id FROM message WHERE id = ?');
    const threadAuthorsQ = db.query('SELECT count(DISTINCT author_id) AS n FROM message WHERE conversation_id = ? AND author_id IS NOT NULL AND rowid <= ?');
    const threadMsgsQ = db.query('SELECT author_id, ts FROM message WHERE conversation_id = ? AND author_id IS NOT NULL AND rowid <= ? ORDER BY ts');

    const newMsgs = db
      .query(
        `SELECT conversation_id, author_id, network, ts, body, reply_to_id, mentions_self, mentions_all, deleted FROM message
         WHERE rowid > ? AND rowid <= ? ORDER BY conversation_id, ts`,
      )
      .all(wm.maxMsgRowid, maxMsgRowid) as {
      conversation_id: string;
      author_id: string | null;
      network: string;
      ts: number;
      body: string;
      reply_to_id: string | null;
      mentions_self: number;
      mentions_all: number;
      deleted: number;
    }[];

    const byConv = new Map<string, typeof newMsgs>();
    for (const m of newMsgs) {
      let l = byConv.get(m.conversation_id);
      if (!l) byConv.set(m.conversation_id, (l = []));
      l.push(m);
    }

    for (const [cid, list] of byConv) {
      const c = conv.get(cid);
      if (!c) continue;
      for (const m of list) {
        const mo = monthOf(m.ts);
        if (c.shape === 'direct') {
          for (const who of dmOther.get(cid) ?? []) add(who, mo, 1);
        }
        if (!m.author_id) continue;
        const isMe = self.has(m.author_id);
        if (c.shape === 'group' && !isMe) {
          const n = size.get(cid) ?? 2;
          if (n <= GROUP_MAX) add(m.author_id, mo, 2 / Math.max(2, n));
        }
        if (isMe && (c.shape === 'group' || c.shape === 'channel' || c.shape === 'thread')) {
          addPlace(placeOf(cid), mo, 1);
        }
        if ((c.shape === 'channel' || c.shape === 'thread') && m.mentions_self === 1 && m.mentions_all === 0 && !isMe) {
          add(m.author_id, mo, 1);
        }
        if (m.reply_to_id) {
          const r = replyAuthorQ.get(m.reply_to_id) as { author_id: string | null } | null;
          if (r?.author_id && r.author_id !== m.author_id) {
            if ((c.shape === 'channel' || c.shape === 'thread') && isMe !== self.has(r.author_id)) {
              add(isMe ? r.author_id : m.author_id, mo, 1.5);
            }
            tie(m.author_id, r.author_id, mo, TIE.reply, 0, 1, true);
          }
        }
        if (!isMe && !bots.has(m.author_id) && m.deleted === 0 && m.body.includes('<@')) {
          const seen = new Set<string>();
          MENTION_RE.lastIndex = 0;
          for (let hit = MENTION_RE.exec(m.body); hit; hit = MENTION_RE.exec(m.body)) {
            const target = hit[1] ?? identByNative.get(`${m.network}\0${hit[2]}`);
            if (!target || target === m.author_id || seen.has(target)) continue;
            seen.add(target);
            tie(m.author_id, target, mo, TIE.mention, 4, 1, true);
          }
        }
      }

      // Turns in small groups and threads
      let trackTurns = c.shape === 'group' && (size.get(cid) ?? 0) <= TURN_GROUP_MAX && size.has(cid);
      let newlySmallThread = false;
      if (c.shape === 'thread') {
        const nAuth = Number((threadAuthorsQ.get(cid, maxMsgRowid) as Row | null)?.n ?? 0);
        const wasSmall = smallThreadSet.has(cid);
        if (wasSmall && nAuth > TURN_THREAD_MAX) {
          const base = buildClosenessBaseFull(db, maxMsgRowid, maxRxnRowid, self, bots);
          const run = finalizeCloseness(db, base, self, bots, t0);
          return { run, save: { key: CLOSENESS_KEY, version: CLOSENESS_VER, watermark: { maxMsgRowid, maxRxnRowid, selfSig, botSig }, data: base } };
        }
        if (nAuth >= 2 && nAuth <= TURN_THREAD_MAX) {
          trackTurns = true;
          if (!wasSmall) {
            smallThreadSet.add(cid);
            newlySmallThread = true;
          }
        }
      }
      if (trackTurns) {
        if (newlySmallThread) {
          let prevAuthor: string | null = null;
          let prevTs = 0;
          for (const [aid, ts] of threadMsgsQ.values(cid, maxMsgRowid) as [string, number][]) {
            if (prevAuthor !== null && prevAuthor !== aid && ts - prevTs < TURN_MS) {
              tie(aid, prevAuthor, monthOf(ts), TIE.turn, 2, 1);
            }
            prevAuthor = aid;
            prevTs = ts;
          }
          if (prevAuthor !== null) turnTail[cid] = [prevTs, prevAuthor];
        } else {
          let prev = turnTail[cid];
          for (const m of list) {
            if (!m.author_id) continue;
            if (prev && m.ts < prev[0]) {
              const base = buildClosenessBaseFull(db, maxMsgRowid, maxRxnRowid, self, bots);
              const run = finalizeCloseness(db, base, self, bots, t0);
              return { run, save: { key: CLOSENESS_KEY, version: CLOSENESS_VER, watermark: { maxMsgRowid, maxRxnRowid, selfSig, botSig }, data: base } };
            }
            if (prev && prev[1] !== m.author_id && m.ts - prev[0] < TURN_MS) {
              tie(m.author_id, prev[1], monthOf(m.ts), TIE.turn, 2, 1);
            }
            prev = [m.ts, m.author_id];
          }
          if (prev) turnTail[cid] = prev;
        }
      }
    }
  }

  if (maxRxnRowid > wm.maxRxnRowid) {
    for (const [a, b, ts] of db
      .query(`SELECT x.identity_id, m.author_id, m.ts FROM reaction x JOIN message m ON m.id = x.message_id WHERE x.rowid > ? AND x.rowid <= ? AND m.author_id IS NOT NULL AND x.identity_id <> m.author_id`)
      .values(wm.maxRxnRowid, maxRxnRowid) as [string, string, number][]) {
      tie(a, b, monthOf(ts), TIE.reaction, 1, 1, true);
    }
  }

  const tieCounts: Record<string, number[]> = {};
  for (const [k, c] of counts) tieCounts[k] = c;
  const tieDir: Record<string, [number, number]> = {};
  for (const [k, d] of dir) tieDir[k] = d;
  const nextBase: ClosenessBaseSnapshot = {
    byIdentity: dumpMonthMap(acc),
    byPlace: dumpMonthMap(places),
    ties: dumpMonthMap(tieAcc),
    tieCounts,
    tieDir,
    turnTail,
    smallThreads: [...smallThreadSet],
  };
  const run = finalizeCloseness(db, nextBase, self, bots, t0);
  return { run, save: { key: CLOSENESS_KEY, version: CLOSENESS_VER, watermark: { maxMsgRowid, maxRxnRowid, selfSig, botSig }, data: nextBase } };
}

interface MatchTiesWatermark {
  maxMsgRowid: number;
  maxRxnRowid: number;
}

interface MatchTiesSnapshot {
  /** Identity pair `"idA\0idB"` (idA < idB) -> [weight * 10, abCount, baCount] from replies, reactions, and @mentions. */
  pairs: Record<string, [number, number, number]>;
}

/**
 * Incrementally maintain identity-level interaction ties (replies, reactions, third-party @mentions) in `rollup_cache`
 * past its rowid watermark, then project onto current `sideOf` + small events + voice stretches.
 */
export function personInteractionTiesIncremental(
  db: Database,
  sideOf: ReadonlyMap<string, string>,
  self: ReadonlySet<string>,
  bots: ReadonlySet<string>,
  opts: { useCache?: boolean } = {},
): { ties: Map<string, Map<string, number>>; save: RollupSave<MatchTiesWatermark, MatchTiesSnapshot> | null } {
  const { maxMsgRowid, maxRxnRowid } = tableWatermarks(db);
  const cached = opts.useCache !== false ? readRollup<MatchTiesWatermark, MatchTiesSnapshot>(db, MATCH_TIES_KEY, MATCH_TIES_VER) : null;

  let fromMsg = 0;
  let fromRxn = 0;
  let pairs: Record<string, [number, number, number]> = {};
  let dirty = false;

  if (cached && maxMsgRowid >= cached.watermark.maxMsgRowid && maxRxnRowid >= cached.watermark.maxRxnRowid) {
    fromMsg = cached.watermark.maxMsgRowid;
    fromRxn = cached.watermark.maxRxnRowid;
    pairs = cached.data.pairs;
  } else {
    dirty = true;
  }

  const bumpIdent = (idA: string | null, idB: string | null, w: number) => {
    if (!idA || !idB || idA === idB) return;
    const ordered = idA < idB;
    const pk = ordered ? `${idA}\0${idB}` : `${idB}\0${idA}`;
    let cur = pairs[pk];
    if (!cur) pairs[pk] = cur = [0, 0, 0];
    cur[0] = Math.round((cur[0] + w * 10) * 100) / 100;
    if (ordered) cur[1] += 1;
    else cur[2] += 1;
  };

  if (maxMsgRowid > fromMsg) {
    dirty = true;
    for (const [a, b] of db
      .query(
        `SELECT m.author_id, r.author_id FROM message m JOIN message r ON r.id = m.reply_to_id
         WHERE m.reply_to_id IS NOT NULL AND m.rowid > ? AND m.rowid <= ? AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND m.author_id <> r.author_id`,
      )
      .values(fromMsg, maxMsgRowid) as [string, string][]) {
      bumpIdent(a, b, TIE.reply);
    }
    const identByNative = new Map<string, string>();
    for (const [id, net, nat] of db.query('SELECT id, network, native_id FROM identity').values() as [string, string, string][]) {
      identByNative.set(`${net}\0${nat}`, id);
    }
    for (const [author, net, body] of db
      .query(`SELECT author_id, network, body FROM message WHERE rowid > ? AND rowid <= ? AND author_id IS NOT NULL AND deleted = 0 AND body LIKE '%<@%'`)
      .values(fromMsg, maxMsgRowid) as [string, string, string][]) {
      const seen = new Set<string>();
      MENTION_RE.lastIndex = 0;
      for (let m = MENTION_RE.exec(body); m; m = MENTION_RE.exec(body)) {
        const target = m[1] ?? identByNative.get(`${net}\0${m[2]}`);
        if (!target || target === author || seen.has(target)) continue;
        seen.add(target);
        bumpIdent(author, target, TIE.mention);
      }
    }
  }

  if (maxRxnRowid > fromRxn) {
    dirty = true;
    for (const [a, b] of db
      .query(
        `SELECT x.identity_id, m.author_id FROM reaction x JOIN message m ON m.id = x.message_id
         WHERE x.rowid > ? AND x.rowid <= ? AND m.author_id IS NOT NULL AND x.identity_id <> m.author_id`,
      )
      .values(fromRxn, maxRxnRowid) as [string, string][]) {
      bumpIdent(a, b, TIE.reaction);
    }
  }

  const acc = new Map<string, { w: number; ab: number; ba: number; voice: boolean }>();
  const bumpSide = (idA: string | null, idB: string | null, w: number, abAdd: number, baAdd: number, voice = false) => {
    if (!idA || !idB || idA === idB || self.has(idA) || self.has(idB) || bots.has(idA) || bots.has(idB)) return;
    const sa = sideOf.get(idA);
    const sb = sideOf.get(idB);
    if (!sa || !sb || sa === sb) return;
    const ordered = sa < sb;
    const pk = ordered ? `${sa}\0${sb}` : `${sb}\0${sa}`;
    let cur = acc.get(pk);
    if (!cur) acc.set(pk, (cur = { w: 0, ab: 0, ba: 0, voice: false }));
    cur.w += w;
    if (ordered) {
      cur.ab += abAdd;
      cur.ba += baAdd;
    } else {
      cur.ab += baAdd;
      cur.ba += abAdd;
    }
    if (voice) cur.voice = true;
  };

  for (const [pk, [w10, ab, ba]] of Object.entries(pairs)) {
    const [a, b] = pk.split('\0');
    bumpSide(a, b, w10 / 10, ab, ba, false);
  }

  const events = new Map<string, string[]>();
  for (const [iid, net, eid] of db.query('SELECT identity_id, network, event_id FROM event_seen').values() as [string, string, string][]) {
    if (self.has(iid) || bots.has(iid)) continue;
    const ek = `${net}\0${eid}`;
    let l = events.get(ek);
    if (!l) events.set(ek, (l = []));
    l.push(iid);
  }
  for (const attendees of events.values()) {
    if (attendees.length < 2 || attendees.length > EVENT_TIE_MAX) continue;
    const w = TIE.event / Math.log2(1 + attendees.length);
    for (let i = 0; i < attendees.length; i++) {
      for (let j = i + 1; j < attendees.length; j++) bumpSide(attendees[i], attendees[j], w, 0, 0, false);
    }
  }

  if (voiceLogged(db)) {
    together(voiceStretches(db), (a, b, _from, _ms, all) => {
      if (self.has(a) || self.has(b)) return;
      const shared = Math.min(all, VOICE_STRETCH_MAX_MS);
      bumpSide(a, b, (shared / 60_000) * TIE.reply * 0.1, 0, 0, true);
    });
  }

  const out = new Map<string, Map<string, number>>();
  const put = (u: string, v: string, w: number) => {
    let m = out.get(u);
    if (!m) out.set(u, (m = new Map()));
    m.set(v, Math.max(m.get(v) ?? 0, w));
  };
  for (const [pk, cur] of acc) {
    const dirSum = cur.ab + cur.ba;
    const reciprocal = (cur.ab > 0 && cur.ba > 0) || cur.voice;
    const oneWay = dirSum >= 4 && (cur.ab === 0 || cur.ba === 0) && !cur.voice;
    const eff = cur.w * (reciprocal ? 1.25 : oneWay ? 0.65 : 1);
    if (eff < 2.0) continue;
    const w = Math.min(0.65, 0.22 + 0.12 * Math.log1p(eff));
    const [sa, sb] = pk.split('\0');
    put(sa, sb, w);
    put(sb, sa, w);
  }

  const save: RollupSave<MatchTiesWatermark, MatchTiesSnapshot> | null =
    opts.useCache !== false && dirty
      ? { key: MATCH_TIES_KEY, version: MATCH_TIES_VER, watermark: { maxMsgRowid, maxRxnRowid }, data: { pairs } }
      : null;
  return { ties: out, save };
}

/**
 * Reciprocal-weighted interaction ties between candidate sides (`person_id ?? identity_id`) for Same person? matching.
 * Discovers real friendships inside large servers (replies, reactions, third-party @mentions, voice time, and small
 * event co-attendance) that static group-size caps miss.
 */
export function personInteractionTies(
  db: Database,
  sideOf: ReadonlyMap<string, string>,
  self: ReadonlySet<string>,
  bots: ReadonlySet<string>,
): Map<string, Map<string, number>> {
  return personInteractionTiesIncremental(db, sideOf, self, bots, { useCache: false }).ties;
}

/** How close a side's identities are to you right now: faded monthly talk/visits/voice plus shared friends. */
export function sideCloseness(run: ClosenessRun, identityIds: readonly string[], now = new Date()): number {
  const at = now.getUTCFullYear() * 12 + now.getUTCMonth();
  let score = 0;
  let mutual = 0;
  for (const id of identityIds) {
    const flat = run.byIdentity[id];
    if (flat) {
      for (let i = 0; i < flat.length; i += 2) {
        const mo = flat[i];
        if (mo <= at) score += (flat[i + 1] / 10) * Math.exp(-(at - mo) / DEFAULT_FADE);
      }
    }
    const m = run.mutual[id];
    if (m && m > mutual) mutual = m;
  }
  score += Math.min(20, mutual * 1.5);
  return Math.round(score * 10) / 10;
}

const KEEP_MS = 30 * 60_000;

/**
 * Runs closeness() and attentionTime() incrementally on separate worker threads (so a closeness refresh never blocks
 * /api/graph/time) and hydrates persisted snapshots from `rollup_cache` on startup.
 */
export class Closeness {
  private last: ClosenessRun | null = null;
  private at = 0;
  private running: Promise<ClosenessRun> | null = null;
  private lastTime: AttentionTimeRun | null = null;
  private timeAt = 0;
  private runningTime: Promise<AttentionTimeRun> | null = null;
  private lastPriors: GraphPriors | null = null;
  private priorsAt = 0;
  private worker: Worker | null = null;
  private workerIdle: Timer | null = null;
  private workerBusy = false;
  private workerQueue: { kind: 'closeness' | 'time'; resolve: (r: { run: unknown; save: RollupSave | null; packed: PackedRollup | null }) => void; reject: (err: Error) => void }[] = [];
  private stopped = false;
  private pending = new Set<(err: Error) => void>();

  constructor(private d: { store: Store; file: string | null; log?: (line: string) => void }) {
    // Hydrate persisted snapshots immediately so restarts never block on a cold scan.
    const c = hydrateCloseness(d.store.db);
    if (c) {
      this.last = c.run;
      this.at = c.updatedAt;
    }
    const t = hydrateAttentionTime(d.store.db);
    if (t) {
      this.lastTime = t.run;
      this.timeAt = t.updatedAt;
    }
  }

  /** Terminates background worker thread and rejects any in-flight worker requests. */
  stop() {
    this.stopped = true;
    this.dropWorker();
    for (const q of this.workerQueue.splice(0)) q.reject(new Error('closeness stopped'));
    for (const reject of [...this.pending]) reject(new Error('closeness stopped'));
    this.pending.clear();
  }

  private dropWorker() {
    if (this.workerIdle) {
      clearTimeout(this.workerIdle);
      this.workerIdle = null;
    }
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
    this.workerBusy = false;
  }

  private scheduleWorkerIdle() {
    if (this.workerIdle) clearTimeout(this.workerIdle);
    if (!this.worker || this.workerBusy || this.workerQueue.length) return;
    this.workerIdle = setTimeout(() => {
      this.workerIdle = null;
      if (!this.workerBusy && !this.workerQueue.length) this.dropWorker();
    }, 5_000);
    (this.workerIdle as { unref?: () => void }).unref?.();
  }

  /** Non-blocking timestamp of the latest completed closeness run (0 if none yet). */
  get lastAt(): number {
    return this.at;
  }

  /** Non-blocking read of the latest cached run, kicking off a background compute if missing or stale. */
  peek(): ClosenessRun | null {
    if (!this.stopped && (!this.last || Date.now() - this.at >= KEEP_MS)) void this.get().catch(() => {});
    return this.last;
  }

  async get(): Promise<ClosenessRun> {
    if (this.last && (this.stopped || Date.now() - this.at < KEEP_MS)) return this.last;
    if (this.stopped) throw new Error('closeness stopped');
    this.running ??= this.runWorker<ClosenessRun>('closeness')
      .then(({ run, save, packed }) => {
        if (this.stopped) return run;
        if (packed) writePackedRollup(this.d.store.db, packed);
        else if (save) writeRollup(this.d.store.db, save.key, save.version, save.watermark, save.data);
        this.last = run;
        this.at = Date.now();
        this.d.log?.(`closeness: ${Object.keys(run.byIdentity).length} people in ${run.ms} ms`);
        return run;
      })
      .finally(() => (this.running = null));
    // Something kept, if a little old, answers now; the new run replaces it for the next ask.
    return this.last ?? this.running;
  }

  async getTime(): Promise<AttentionTimeRun> {
    return (await this.getTimeWithAt()).run;
  }

  async getTimeWithAt(): Promise<{ run: AttentionTimeRun; at: number }> {
    if (this.lastTime && (this.stopped || Date.now() - this.timeAt < KEEP_MS)) return { run: this.lastTime, at: this.timeAt };
    if (this.stopped) throw new Error('closeness stopped');
    this.runningTime ??= this.runWorker<AttentionTimeRun>('time')
      .then(({ run, save, packed }) => {
        if (this.stopped) return run;
        if (packed) writePackedRollup(this.d.store.db, packed);
        else if (save) writeRollup(this.d.store.db, save.key, save.version, save.watermark, save.data);
        this.lastTime = run;
        this.timeAt = Date.now();
        this.lastPriors = null;
        this.d.log?.(`attention-time: ${Object.keys(run.pairs).length} pairs in ${run.ms} ms`);
        return run;
      })
      .finally(() => (this.runningTime = null));
    if (this.lastTime) return { run: this.lastTime, at: this.timeAt };
    const run = await this.runningTime;
    return { run, at: this.timeAt };
  }

  /** Non-blocking read of soft person-graph priors from the cached AttentionTimeRun, refreshing in the background if stale. */
  peekPriors(): GraphPriors | null {
    if (!this.stopped && (!this.lastTime || Date.now() - this.timeAt >= KEEP_MS)) void this.getTime().catch(() => {});
    if (!this.lastTime) return null;
    if (!this.lastPriors || this.priorsAt < this.timeAt) {
      const { keyOf, bots } = identityKeyMap(this.d.store.db);
      this.lastPriors = buildGraphPriors(this.lastTime, { keyOf, bots });
      this.priorsAt = this.timeAt;
    }
    return this.lastPriors;
  }

  private runWorker<T>(kind: 'closeness' | 'time'): Promise<{ run: T; save: RollupSave | null; packed: PackedRollup | null }> {
    if (this.stopped) return Promise.reject(new Error('closeness stopped'));
    if (!this.d.file) {
      const res = kind === 'time' ? attentionTimeIncremental(this.d.store.db) : closenessIncremental(this.d.store.db);
      return Promise.resolve({ run: res.run as T, save: res.save, packed: null });
    }
    return new Promise((resolve, reject) => {
      this.workerQueue.push({ kind, resolve: resolve as (r: { run: unknown; save: RollupSave | null; packed: PackedRollup | null }) => void, reject });
      this.pumpWorker();
    });
  }

  private pumpWorker() {
    if (this.stopped || this.workerBusy || !this.workerQueue.length) {
      if (!this.workerBusy && !this.workerQueue.length) this.scheduleWorkerIdle();
      return;
    }
    if (this.workerIdle) {
      clearTimeout(this.workerIdle);
      this.workerIdle = null;
    }
    const job = this.workerQueue.shift()!;
    this.workerBusy = true;
    const w = (this.worker ??= this.startWorker());
    const fail = (err: Error) => {
      this.pending.delete(fail);
      job.reject(err);
    };
    this.pending.add(fail);
    w.onmessage = (e: MessageEvent<{ t: 'done'; run: unknown; save?: RollupSave | null; packed?: PackedRollup | null } | { t: 'failed'; error: string }>) => {
      this.pending.delete(fail);
      this.workerBusy = false;
      if (e.data.t === 'done') job.resolve({ run: e.data.run, save: e.data.save ?? null, packed: e.data.packed ?? null });
      else job.reject(new Error(e.data.error));
      this.pumpWorker();
    };
    w.onerror = (e) => {
      this.pending.delete(fail);
      this.dropWorker();
      job.reject(new Error(e.message));
      this.pumpWorker();
    };
    w.postMessage({ file: this.d.file, kind: job.kind });
  }

  private startWorker(): Worker {
    const w = new Worker(new URL('./closeness-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    return w;
  }
}
