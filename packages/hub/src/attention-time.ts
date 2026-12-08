/**
 * Shared attention time between every pair of people, you included (GET /api/graph/time, docs/people-graph.md
 * "Shared attention time"). Counts, timestamps and metadata only — never reads message text.
 *
 * Every interaction converts into one physical unit: minutes of shared attention across four channels:
 *  0. Direct chat sessions: consecutive message gaps <= 5 min count as elapsed time (0.15 min turn floor when
 *     speakers alternate); a new burst after a > 5 min gap counts a 0.5 min opening quantum.
 *  1. Group/thread/small-channel co-presence: 5-minute active windows where 2..25 distinct people write; each pair
 *     shares `span / (k - 1)` minutes (same attention-splitting law as voice calls).
 *  2. Explicit responses: replies (0.75 min), mentions of you (0.50 min), reactions (0.20 min).
 *  3. Voice calls together: `sharedMs / 60_000` (already split by `k - 1` for 2..25 speakers; voicetime.ts).
 *
 * Each channel is accumulated in three exponential half-life windows: all time, 1-year half-life, and 2-month
 * half-life. Directionality (`a -> b` vs `b -> a`) is tracked so the client computes reciprocal mutual minutes
 * without arbitrary constants.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { communities } from './graph.ts';
import type { Store } from './store.ts';
import { together, voiceLogged, voiceStretches } from './voicetime.ts';

type Row = Record<string, any>;

const NK = 4; // 0 direct, 1 group co-presence, 2 responses, 3 voice
const GAP_MS = 5 * 60_000;
const CROWD = 25;
const VOICE_STRETCH_MAX_MS = 3 * 3600_000;
const LN2 = Math.LN2;
const ME = `(SELECT self_identity FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1)`;
const MONTH_SQL = `(CAST(strftime('%Y', m.ts / 1000, 'unixepoch') AS INTEGER) * 12 + CAST(strftime('%m', m.ts / 1000, 'unixepoch') AS INTEGER) - 1)`;

const NET_LABEL: Record<string, string> = {
  discord: 'Discord',
  signal: 'Signal',
  matrix: 'Matrix',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  messenger: 'Messenger',
  zulip: 'Zulip',
  x: 'X',
  partiful: 'Partiful',
  luma: 'Luma',
  email: 'Email',
  calendar: 'Calendar',
  patreon: 'Patreon',
};

export interface AttentionTimePlaceMeta {
  id: string;
  kind: 'space' | 'group' | 'dm';
  name: string | null;
  network: P.Network | '';
  total?: number;
}

export interface AttentionTimeRun {
  /** Pair key `"idA idB"` (idA < idB, `'me'` for self) -> placeId -> 12 floats (NK * 3 windows in minutes). */
  pairs: Record<string, Record<string, number[]>>;
  /** Directed minutes (1-year half-life) per pair key: [a->b, b->a]. */
  dir: Record<string, [number, number]>;
  /** Distinct active calendar months per pair key. */
  months: Record<string, number>;
  /** Metadata for every place referenced in `pairs`. */
  places: Record<string, AttentionTimePlaceMeta>;
  ms: number;
}

export function attentionTime(db: Database, now = new Date(), until?: number): AttentionTimeRun {
  const t0 = performance.now();
  const self = new Set((db.query(`SELECT id FROM identity WHERE id IN ${ME}`).all() as Row[]).map((r) => r.id as string));
  const bots = new Set((db.query('SELECT id FROM identity WHERE is_bot = 1').all() as Row[]).map((r) => r.id as string));
  const { spaces, convSpace } = communities(db);
  // Unary `+m.ts` avoids misleading SQLite's planner into scanning `message_ts` instead of narrower indexes.
  const cutoffSql = until !== undefined ? ` AND +m.ts <= ${Math.floor(until)}` : '';
  const conv = new Map<string, { net: string; shape: string; parent: string | null; name: string | null }>(
    (db.query(`SELECT id, network, shape, parent_id, name FROM conversation`).all() as Row[]).map((r) => [
      r.id as string,
      { net: (r.network as string) || '', shape: r.shape as string, parent: (r.parent_id as string | null) ?? null, name: (r.name as string | null) ?? null },
    ]),
  );
  const totals = new Map<string, number>();
  for (const r of db.query('SELECT space_id, total FROM member_coverage WHERE total IS NOT NULL').all() as Row[]) totals.set(r.space_id as string, r.total as number);

  const placeMeta = new Map<string, AttentionTimePlaceMeta>();
  const ensurePlace = (pid: string): string => {
    if (placeMeta.has(pid)) return pid;
    if (pid === 'dm' || pid.startsWith('dm:')) {
      const net = pid.startsWith('dm:') ? pid.slice(3) : '';
      const lbl = NET_LABEL[net] ?? (net ? net[0].toUpperCase() + net.slice(1) : '');
      placeMeta.set(pid, { id: pid, kind: 'dm', name: lbl ? `${lbl} direct` : 'Direct chat', network: net as P.Network | '', total: 2 });
    } else if (spaces.has(pid)) {
      const sp = spaces.get(pid)!;
      const tot = totals.get(pid);
      placeMeta.set(pid, { id: pid, kind: 'space', name: sp.name ?? null, network: (sp.network ?? '') as P.Network | '', ...(tot !== undefined ? { total: tot } : {}) });
    } else if (conv.has(pid)) {
      const c = conv.get(pid)!;
      placeMeta.set(pid, { id: pid, kind: c.shape === 'group' ? 'group' : 'space', name: c.name, network: c.net as P.Network | '' });
    }
    return pid;
  };

  const placeOf = (cid: string | null): string | null => {
    const c = cid ? conv.get(cid) : undefined;
    if (!c) return null;
    if (c.shape === 'direct') return ensurePlace(c.net ? `dm:${c.net}` : 'dm');
    if (c.shape === 'group') return ensurePlace(cid!);
    if (c.shape === 'channel') {
      const sp = convSpace.get(cid!);
      return sp ? ensurePlace(sp) : null;
    }
    if (c.shape === 'thread') {
      const sp = (c.parent ? convSpace.get(c.parent) : undefined) ?? convSpace.get(cid!);
      return sp ? ensurePlace(sp) : null;
    }
    return null;
  };

  const nowMo = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const hl12 = Float64Array.from({ length: 360 }, (_, a) => Math.exp((-a * LN2) / 12));
  const hl2 = Float64Array.from({ length: 360 }, (_, a) => Math.exp((-a * LN2) / 2));
  const monthOf = (ts: number) => {
    const d = new Date(ts);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };

  // Identity-level maps (merged to person keys in attentionTimeView so merges take effect without re-running).
  const pairAcc = new Map<string, Map<string, Float64Array>>();
  const dirAcc = new Map<string, [number, number]>();
  const moAcc = new Map<string, Set<number>>();

  const addMin = (a: string | null, b: string | null, cid: string | null, mo: number, kind: number, mins: number, undirected = false) => {
    if (!a || !b || !(mins > 0) || bots.has(a) || bots.has(b)) return;
    const ka = self.has(a) ? 'me' : a;
    const kb = self.has(b) ? 'me' : b;
    if (ka === kb) return;
    const place = placeOf(cid) ?? '?';
    const fwd = ka < kb;
    const pk = fwd ? `${ka} ${kb}` : `${kb} ${ka}`;
    let byPlace = pairAcc.get(pk);
    if (!byPlace) pairAcc.set(pk, (byPlace = new Map()));
    let v = byPlace.get(place);
    if (!v) byPlace.set(place, (v = new Float64Array(NK * 3)));
    const age = Math.max(0, nowMo - mo);
    const f12 = age < 360 ? hl12[age] : Math.exp((-age * LN2) / 12);
    const f2 = age < 360 ? hl2[age] : Math.exp((-age * LN2) / 2);
    v[kind] += mins;
    v[NK + kind] += mins * f12;
    v[NK * 2 + kind] += mins * f2;
    let d = dirAcc.get(pk);
    if (!d) dirAcc.set(pk, (d = [0, 0]));
    const dm = mins * f12;
    if (undirected) {
      d[0] += dm * 0.5;
      d[1] += dm * 0.5;
    } else if (fwd) d[0] += dm;
    else d[1] += dm;
    let ms = moAcc.get(pk);
    if (!ms) moAcc.set(pk, (ms = new Set()));
    ms.add(mo);
  };

  // 1. Direct chat session minutes
  const dmOther = new Map<string, string>();
  for (const [cid, iid] of db
    .query(`SELECT p.conversation_id, p.identity_id FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct'`)
    .values() as [string, string][]) {
    if (!self.has(iid)) dmOther.set(cid, iid);
  }
  const meAny = self.values().next().value as string | undefined;
  if (meAny) {
    let prevCid = '';
    let prevTs = 0;
    let prevAuthor = '';
    for (const [cid, aid, ts] of db
      .query(
        `SELECT m.conversation_id, m.author_id, m.ts FROM message m
         JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'direct'
         WHERE m.author_id IS NOT NULL${cutoffSql} ORDER BY m.conversation_id, m.ts`,
      )
      .values() as [string, string, number][]) {
      const other = dmOther.get(cid);
      if (!other || bots.has(aid) || bots.has(other)) continue;
      let dtMin: number;
      if (cid === prevCid && ts >= prevTs && ts - prevTs <= GAP_MS) {
        dtMin = (ts - prevTs) / 60_000;
        if (aid !== prevAuthor && dtMin < 0.15) dtMin = 0.15;
      } else {
        dtMin = 0.5;
      }
      prevCid = cid;
      prevTs = ts;
      prevAuthor = aid;
      if (dtMin > 0) {
        const mo = monthOf(ts);
        if (self.has(aid)) addMin(meAny, other, cid, mo, 0, dtMin);
        else addMin(aid, meAny, cid, mo, 0, dtMin);
      }
    }
  }

  // 2. Group / thread / small-channel co-presence (5-minute slots, span / (k - 1), 2 <= k <= 25)
  const keyPreview = new Map<string, string>();
  for (const [id, pid] of db.query('SELECT id, person_id FROM identity').values() as [string, string | null][]) {
    keyPreview.set(id, self.has(id) ? 'me' : (pid ?? id));
  }
  const eligible: string[] = (db.query(`SELECT id FROM conversation WHERE shape IN ('group', 'thread')`).all() as Row[]).map((r) => r.id as string);
  for (const r of db
    .query(
      `SELECT m.conversation_id AS id FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'channel'
       WHERE m.author_id IS NOT NULL${cutoffSql} GROUP BY m.conversation_id HAVING count(DISTINCT m.author_id) BETWEEN 2 AND ${CROWD}`,
    )
    .all() as Row[]) {
    eligible.push(r.id as string);
  }
  const slotQ = db.query(`SELECT author_id, ts FROM message m WHERE m.conversation_id = ? AND m.author_id IS NOT NULL${cutoffSql} ORDER BY m.ts`);
  for (const cid of eligible) {
    let curSlot = -1;
    let minTs = 0;
    let maxTs = 0;
    let speakers = new Map<string, string>(); // dedup key -> representative identity id
    const flush = () => {
      const k = speakers.size;
      if (k < 2 || k > CROWD) return;
      const spanMin = Math.max(1, Math.min(5, (maxTs - minTs) / 60_000 + 0.5));
      const share = spanMin / (k - 1);
      const mo = monthOf(minTs);
      const ids = [...speakers.values()];
      for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) addMin(ids[i], ids[j], cid, mo, 1, share, true);
    };
    for (const [aid, ts] of slotQ.values(cid) as [string, number][]) {
      if (bots.has(aid)) continue;
      const pk = keyPreview.get(aid) ?? aid;
      const s = Math.floor(ts / GAP_MS);
      if (s !== curSlot) {
        if (curSlot !== -1) flush();
        curSlot = s;
        minTs = ts;
        maxTs = ts;
        speakers = new Map([[pk, aid]]);
      } else {
        maxTs = ts;
        speakers.set(pk, aid);
      }
    }
    if (curSlot !== -1) flush();
  }

  // 3. Explicit responses: replies (0.75m), reactions (0.20m), mentions of you (0.50m)
  for (const [a, b, ts, cid] of db
    .query(`SELECT m.author_id, r.author_id, m.ts, m.conversation_id FROM message m JOIN message r ON r.id = m.reply_to_id WHERE m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND m.author_id <> r.author_id${cutoffSql}`)
    .values() as [string, string, number, string][]) {
    if (conv.get(cid)?.shape !== 'direct') addMin(a, b, cid, monthOf(ts), 2, 0.75);
  }
  for (const [a, b, ts, cid] of db
    .query(`SELECT x.identity_id, m.author_id, m.ts, m.conversation_id FROM reaction x JOIN message m ON m.id = x.message_id WHERE m.author_id IS NOT NULL AND x.identity_id <> m.author_id${cutoffSql}`)
    .values() as [string, string, number, string][]) {
    addMin(a, b, cid, monthOf(ts), 2, 0.2);
  }
  if (meAny) {
    for (const r of db
      .query(
        `SELECT m.author_id AS who, m.conversation_id AS cid, ${MONTH_SQL} AS mo, count(*) AS n
         FROM message m JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
         WHERE m.mentions_self = 1 AND m.mentions_all = 0 AND m.author_id IS NOT NULL${cutoffSql}
         GROUP BY who, cid, mo`,
      )
      .all() as Row[]) {
      if (!self.has(r.who as string)) addMin(r.who as string, meAny, r.cid as string, r.mo as number, 2, 0.5 * (r.n as number));
    }
  }

  // 4. Voice calls together (sharedMs / 60_000, already divided by k - 1 for 2..25 speakers), keyed by server/place.
  if (voiceLogged(db)) {
    const byConv = new Map<string, ReturnType<typeof voiceStretches>>();
    const capTs = until ?? now.getTime();
    for (const s of voiceStretches(db, capTs)) {
      if (until !== undefined && s.from > until) continue;
      let l = byConv.get(s.conversationId);
      if (!l) byConv.set(s.conversationId, (l = []));
      l.push(s);
    }
    for (const [cid, list] of byConv) {
      together(list, (a, b, from, _ms, sharedMs) => {
        addMin(a, b, cid, monthOf(from), 3, Math.min(sharedMs, VOICE_STRETCH_MAX_MS) / 60_000, true);
      });
    }
  }

  const pairsOut: Record<string, Record<string, number[]>> = {};
  for (const [pk, byPlace] of pairAcc) {
    const obj: Record<string, number[]> = {};
    for (const [pid, arr] of byPlace) {
      const nums = Array.from(arr, (x) => Math.round(x * 10));
      if (nums.some((x) => x > 0)) obj[pid] = nums;
    }
    if (Object.keys(obj).length) pairsOut[pk] = obj;
  }
  const dirOut: Record<string, [number, number]> = {};
  for (const [pk, d] of dirAcc) dirOut[pk] = [Math.round(d[0] * 10), Math.round(d[1] * 10)];
  const moOut: Record<string, number> = {};
  for (const [pk, s] of moAcc) moOut[pk] = s.size;
  const placesOut: Record<string, AttentionTimePlaceMeta> = {};
  for (const [pid, meta] of placeMeta) placesOut[pid] = meta;

  return { pairs: pairsOut, dir: dirOut, months: moOut, places: placesOut, ms: Math.round(performance.now() - t0) };
}

/**
 * Projects an AttentionTimeRun onto current person keys (`person_id ?? identity_id`), capping at the top `maxPeople`
 * people (everyone with time with you, plus the most-connected peers in your circle) for GET /api/graph/time.
 */
export function attentionTimeView(store: Store, run: AttentionTimeRun, maxPeople = 1500): P.GraphTime {
  const keyOf = new Map<string, string>();
  const bots = new Set<string>();
  for (const r of store.db.query('SELECT id, person_id, is_bot FROM identity').all() as Row[]) {
    keyOf.set(r.id as string, (r.person_id as string | null) ?? (r.id as string));
    if (r.is_bot) bots.add(r.id as string);
  }
  const mapKey = (k: string) => (k === 'me' ? 'me' : (keyOf.get(k) ?? k));

  // Merge identity pairs into person pairs
  const merged = new Map<string, Map<string, number[]>>();
  const mergedDir = new Map<string, [number, number]>();
  const mergedMo = new Map<string, number>();

  for (const [rawPk, byPlace] of Object.entries(run.pairs)) {
    const [ra, rb] = rawPk.split(' ');
    if (bots.has(ra) || bots.has(rb)) continue;
    const ka = mapKey(ra);
    const kb = mapKey(rb);
    if (ka === kb) continue;
    const ordered = ka < kb;
    const pk = ordered ? `${ka} ${kb}` : `${kb} ${ka}`;
    let m = merged.get(pk);
    if (!m) merged.set(pk, (m = new Map()));
    for (const [pid, arr] of Object.entries(byPlace)) {
      let dst = m.get(pid);
      if (!dst) m.set(pid, (dst = new Array(NK * 3).fill(0)));
      for (let i = 0; i < NK * 3; i++) dst[i] += arr[i] ?? 0;
    }
    const d = run.dir[rawPk];
    if (d) {
      let md = mergedDir.get(pk);
      if (!md) mergedDir.set(pk, (md = [0, 0]));
      md[0] += ordered ? d[0] : d[1];
      md[1] += ordered ? d[1] : d[0];
    }
    const mo = run.months[rawPk] ?? 1;
    mergedMo.set(pk, Math.max(mergedMo.get(pk) ?? 0, mo));
  }

  // Score people to keep (1-year half-life time with you + ties to your close circle)
  const mine = new Map<string, number>();
  const ties = new Map<string, [string, number][]>();
  const pairHl = new Map<string, number>();
  for (const [pk, m] of merged) {
    let hl = 0;
    for (const arr of m.values()) for (let k = 0; k < NK; k++) hl += arr[NK + k] / 10;
    pairHl.set(pk, hl);
    const [a, b] = pk.split(' ');
    if (a === 'me' || b === 'me') mine.set(a === 'me' ? b : a, hl);
    else {
      let la = ties.get(a);
      if (!la) ties.set(a, (la = []));
      la.push([b, hl]);
      let lb = ties.get(b);
      if (!lb) ties.set(b, (lb = []));
      lb.push([a, hl]);
    }
  }
  const top200 = [...mine].sort((a, b) => b[1] - a[1]).slice(0, 200);
  const topRank = new Map(top200.map(([k], r) => [k, r]));
  const score = new Map<string, number>();
  for (const k of new Set([...mine.keys(), ...ties.keys()])) {
    let s = Math.log1p(mine.get(k) ?? 0);
    let all = 0;
    for (const [o, c] of ties.get(k) ?? []) {
      const r = topRank.get(o);
      if (r !== undefined) s += 0.2 * (1 - r / 200) * Math.log1p(c);
      all += c;
    }
    score.set(k, s + 0.08 * Math.log1p(all));
  }
  const keep = [...score]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxPeople)
    .filter(([, s]) => s > 0.1)
    .map(([k]) => k);
  const people = ['me', ...keep];
  const ix = new Map<string, number>(people.map((k, i) => [k, i]));

  const placeAt = new Map<string, number>();
  const places: P.GraphTimePlace[] = [];
  const placeIx = (pid: string): number => {
    if (pid === '?') return -2;
    const hit = placeAt.get(pid);
    if (hit !== undefined) return hit;
    const meta = run.places[pid];
    const i = places.length;
    placeAt.set(pid, i);
    places.push(meta ? { ...meta } : { id: pid, kind: 'group', name: null, network: '' });
    return i;
  };

  const pairs: number[] = [];
  for (const [pk, m] of merged) {
    const [a, b] = pk.split(' ');
    let ia = ix.get(a);
    let ib = ix.get(b);
    if (ia === undefined || ib === undefined) continue;
    const isMe = ia === 0 || ib === 0;
    const hl = pairHl.get(pk) ?? 0;
    if (hl < (isMe ? 0.1 : 0.4)) continue;
    const swapped = ia > ib;
    if (swapped) [ia, ib] = [ib, ia];
    const rows: number[] = [];
    for (const [pid, arr] of m) {
      if (!arr.some((x) => x > 0)) continue;
      rows.push(placeIx(pid), ...arr);
    }
    if (!rows.length) continue;
    const d = mergedDir.get(pk) ?? [5, 5];
    const d0 = swapped ? d[1] : d[0];
    const d1 = swapped ? d[0] : d[1];
    const tot = d0 + d1;
    const abPct = tot > 0 ? Math.round((100 * d0) / tot) : 50;
    const mo = mergedMo.get(pk) ?? 1;
    pairs.push(ia, ib, mo, abPct, rows.length / (1 + NK * 3), ...rows);
  }

  return { people, places, pairs };
}
