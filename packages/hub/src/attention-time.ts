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
 *
 * Persisted incrementally in `rollup_cache` (rollup-cache.ts): within the same UTC month, append-only messages and
 * reactions update the saved snapshot past its rowid watermark instead of rescanning the full message history.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { communities, meOf } from './graph.ts';
import { readRollup, tableWatermarks, voiceWatermark, type RollupSave } from './rollup-cache.ts';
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

const ATTENTION_TIME_KEY = 'attention-time';
const ATTENTION_TIME_VER = 2;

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

interface SlotTail {
  slot: number;
  minTs: number;
  maxTs: number;
  /** `[dedupKey, representativeIdentityId]` entries in this trailing 5-minute slot (unflushed into `pairs`). */
  speakers: [string, string][];
}

interface AttentionTimeWatermark {
  nowMo: number;
  maxMsgRowid: number;
  maxRxnRowid: number;
  maxVoiceRowid: number;
  maxMailRowid: number;
  voiceOn: boolean;
  selfSig: string;
  botSig: string;
}

interface RawLayer {
  /** Pair key -> placeId -> 12 unrounded minutes floats (stored to 1e-4 precision). */
  pairs: Record<string, Record<string, number[]>>;
  dir: Record<string, [number, number]>;
  /** Pair key -> sorted distinct UTC month indices. */
  months: Record<string, number[]>;
}

interface AttentionTimeSnapshot {
  base: RawLayer;
  voice: RawLayer;
  mail: RawLayer;
  places: Record<string, AttentionTimePlaceMeta>;
  /** DM conversation id -> [lastTs, lastAuthorId]. */
  dmTail: Record<string, [number, string]>;
  /** Eligible group/thread/small-channel conversation id -> trailing unflushed 5-min slot. */
  slotTail: Record<string, SlotTail>;
  /** Channel ids currently eligible (2..CROWD distinct authors). */
  smallChannels: string[];
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

interface AccState {
  pairAcc: Map<string, Map<string, Float64Array>>;
  dirAcc: Map<string, [number, number]>;
  moAcc: Map<string, Set<number>>;
}

function emptyAcc(): AccState {
  return { pairAcc: new Map(), dirAcc: new Map(), moAcc: new Map() };
}

function loadAcc(layer: RawLayer): AccState {
  const s = emptyAcc();
  for (const [pk, byPlace] of Object.entries(layer.pairs)) {
    const m = new Map<string, Float64Array>();
    for (const [pid, arr] of Object.entries(byPlace)) m.set(pid, Float64Array.from(arr));
    s.pairAcc.set(pk, m);
  }
  for (const [pk, d] of Object.entries(layer.dir)) s.dirAcc.set(pk, [d[0], d[1]]);
  for (const [pk, mos] of Object.entries(layer.months)) s.moAcc.set(pk, new Set(mos));
  return s;
}

function dumpAcc(s: AccState): RawLayer {
  const pairs: Record<string, Record<string, number[]>> = {};
  for (const [pk, byPlace] of s.pairAcc) {
    const obj: Record<string, number[]> = {};
    for (const [pid, arr] of byPlace) {
      let any = false;
      const out = new Array<number>(NK * 3);
      for (let i = 0; i < NK * 3; i++) {
        const v = r4(arr[i]);
        out[i] = v;
        if (v > 0) any = true;
      }
      if (any) obj[pid] = out;
    }
    if (Object.keys(obj).length) pairs[pk] = obj;
  }
  const dir: Record<string, [number, number]> = {};
  for (const [pk, d] of s.dirAcc) dir[pk] = [r4(d[0]), r4(d[1])];
  const months: Record<string, number[]> = {};
  for (const [pk, set] of s.moAcc) months[pk] = [...set];
  return { pairs, dir, months };
}

function makePlaceHelpers(db: Database, seedPlaces?: Record<string, AttentionTimePlaceMeta>) {
  const { spaces, convSpace } = communities(db);
  const conv = new Map<string, { net: string; shape: string; parent: string | null; name: string | null }>(
    (db.query(`SELECT id, network, shape, parent_id, name FROM conversation`).all() as Row[]).map((r) => [
      r.id as string,
      { net: (r.network as string) || '', shape: r.shape as string, parent: (r.parent_id as string | null) ?? null, name: (r.name as string | null) ?? null },
    ]),
  );
  const totals = new Map<string, number>();
  for (const r of db.query('SELECT space_id, total FROM member_coverage WHERE total IS NOT NULL').all() as Row[]) totals.set(r.space_id as string, r.total as number);

  const placeMeta = new Map<string, AttentionTimePlaceMeta>(seedPlaces ? Object.entries(seedPlaces) : []);
  const ensurePlace = (pid: string): string => {
    if (placeMeta.has(pid)) return pid;
    if (pid === 'dm' || pid.startsWith('dm:')) {
      const net = pid.startsWith('dm:') ? pid.slice(3) : '';
      const lbl = NET_LABEL[net] ?? (net ? net[0].toUpperCase() + net.slice(1) : '');
      placeMeta.set(pid, { id: pid, kind: 'dm', name: lbl ? `${lbl} direct` : 'Direct chat', network: net as P.Network | '', total: 2 });
    } else if (pid === 'group:email') {
      placeMeta.set(pid, { id: pid, kind: 'group', name: 'Email threads', network: 'email' });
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
    if (cid === 'dm:email' || cid === 'group:email') return ensurePlace(cid);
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

  return { conv, placeMeta, placeOf };
}

function makeAdder(acc: AccState, self: Set<string>, bots: Set<string>, placeOf: (cid: string | null) => string | null, nowMo: number) {
  const hl12 = Float64Array.from({ length: 360 }, (_, a) => Math.exp((-a * LN2) / 12));
  const hl2 = Float64Array.from({ length: 360 }, (_, a) => Math.exp((-a * LN2) / 2));
  return (a: string | null, b: string | null, cid: string | null, mo: number, kind: number, mins: number, undirected = false) => {
    if (!a || !b || !(mins > 0) || bots.has(a) || bots.has(b)) return;
    const ka = a === 'me' || self.has(a) ? 'me' : a;
    const kb = b === 'me' || self.has(b) ? 'me' : b;
    if (ka === kb) return;
    const place = placeOf(cid) ?? '?';
    const fwd = ka < kb;
    const pk = fwd ? `${ka} ${kb}` : `${kb} ${ka}`;
    let byPlace = acc.pairAcc.get(pk);
    if (!byPlace) acc.pairAcc.set(pk, (byPlace = new Map()));
    let v = byPlace.get(place);
    if (!v) byPlace.set(place, (v = new Float64Array(NK * 3)));
    const age = Math.max(0, nowMo - mo);
    const f12 = age < 360 ? hl12[age] : Math.exp((-age * LN2) / 12);
    const f2 = age < 360 ? hl2[age] : Math.exp((-age * LN2) / 2);
    v[kind] += mins;
    v[NK + kind] += mins * f12;
    v[NK * 2 + kind] += mins * f2;
    let d = acc.dirAcc.get(pk);
    if (!d) acc.dirAcc.set(pk, (d = [0, 0]));
    const dm = mins * f12;
    if (undirected) {
      d[0] += dm * 0.5;
      d[1] += dm * 0.5;
    } else if (fwd) d[0] += dm;
    else d[1] += dm;
    let ms = acc.moAcc.get(pk);
    if (!ms) acc.moAcc.set(pk, (ms = new Set()));
    ms.add(mo);
  };
}

const monthOf = (ts: number) => {
  const d = new Date(ts);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};

function flushSlot(
  tail: SlotTail,
  cid: string,
  addMin: ReturnType<typeof makeAdder>,
) {
  const k = tail.speakers.length;
  if (k < 2 || k > CROWD) return;
  const spanMin = Math.max(1, Math.min(5, (tail.maxTs - tail.minTs) / 60_000 + 0.5));
  const share = spanMin / (k - 1);
  const mo = monthOf(tail.minTs);
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) addMin(tail.speakers[i][1], tail.speakers[j][1], cid, mo, 1, share, true);
  }
}

function mergeLayer(acc: AccState, layer: RawLayer | undefined) {
  if (!layer) return;
  for (const [pk, byPlace] of Object.entries(layer.pairs)) {
    let dst = acc.pairAcc.get(pk);
    if (!dst) acc.pairAcc.set(pk, (dst = new Map()));
    for (const [pid, arr] of Object.entries(byPlace)) {
      let v = dst.get(pid);
      if (!v) dst.set(pid, (v = new Float64Array(NK * 3)));
      for (let i = 0; i < NK * 3; i++) v[i] += arr[i] ?? 0;
    }
  }
  for (const [pk, d] of Object.entries(layer.dir)) {
    let dst = acc.dirAcc.get(pk);
    if (!dst) acc.dirAcc.set(pk, (dst = [0, 0]));
    dst[0] += d[0];
    dst[1] += d[1];
  }
  for (const [pk, mos] of Object.entries(layer.months)) {
    let dst = acc.moAcc.get(pk);
    if (!dst) acc.moAcc.set(pk, (dst = new Set()));
    for (const mo of mos) dst.add(mo);
  }
}

function materializeRun(
  snap: AttentionTimeSnapshot,
  self: Set<string>,
  bots: Set<string>,
  placeOf: (cid: string | null) => string | null,
  nowMo: number,
  t0: number,
): AttentionTimeRun {
  const acc = loadAcc(snap.base);
  mergeLayer(acc, snap.voice);
  mergeLayer(acc, snap.mail);
  // Fold trailing unflushed 5-minute slots into this materialized output (leaves snap.base untouched)
  const addMin = makeAdder(acc, self, bots, placeOf, nowMo);
  for (const [cid, tail] of Object.entries(snap.slotTail)) flushSlot(tail, cid, addMin);

  const pairsOut: Record<string, Record<string, number[]>> = {};
  for (const [pk, byPlace] of acc.pairAcc) {
    const obj: Record<string, number[]> = {};
    for (const [pid, arr] of byPlace) {
      const nums = Array.from(arr, (x) => Math.round(x * 10));
      if (nums.some((x) => x > 0)) obj[pid] = nums;
    }
    if (Object.keys(obj).length) pairsOut[pk] = obj;
  }
  const dirOut: Record<string, [number, number]> = {};
  for (const [pk, d] of acc.dirAcc) dirOut[pk] = [Math.round(d[0] * 10), Math.round(d[1] * 10)];
  const moOut: Record<string, number> = {};
  for (const [pk, s] of acc.moAcc) moOut[pk] = s.size;
  return { pairs: pairsOut, dir: dirOut, months: moOut, places: snap.places, ms: Math.round(performance.now() - t0) };
}

function computeVoiceLayer(
  db: Database,
  self: Set<string>,
  bots: Set<string>,
  placeOf: (cid: string | null) => string | null,
  nowMo: number,
  nowMs: number,
  until?: number,
): RawLayer {
  const voiceAcc = emptyAcc();
  if (!voiceLogged(db)) return dumpAcc(voiceAcc);
  const addVoice = makeAdder(voiceAcc, self, bots, placeOf, nowMo);
  const byConv = new Map<string, ReturnType<typeof voiceStretches>>();
  const capTs = until ?? nowMs;
  for (const s of voiceStretches(db, capTs)) {
    if (until !== undefined && s.from > until) continue;
    let l = byConv.get(s.conversationId);
    if (!l) byConv.set(s.conversationId, (l = []));
    l.push(s);
  }
  for (const [cid, list] of byConv) {
    together(list, (a, b, from, _ms, sharedMs) => {
      addVoice(a, b, cid, monthOf(from), 3, Math.min(sharedMs, VOICE_STRETCH_MAX_MS) / 60_000, true);
    });
  }
  return dumpAcc(voiceAcc);
}

function mailWatermark(db: Database): number {
  const has = db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_message'`).get();
  if (!has) return 0;
  return Number((db.query('SELECT COALESCE(MAX(rowid), 0) AS n FROM mail_message').get() as { n: number } | null)?.n ?? 0);
}

function parseAddrs(raw: string | null | undefined): string[] {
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
 * Fold non-bulk, non-draft email exchanges into shared attention minutes (`dm:email` and `group:email`),
 * so email correspondents and thread circles join GraphPriors alongside chat.
 */
function computeMailLayer(
  db: Database,
  self: Set<string>,
  bots: Set<string>,
  placeOf: (cid: string | null) => string | null,
  nowMo: number,
  until?: number,
): RawLayer {
  const mailAcc = emptyAcc();
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_message'`).get()) return dumpAcc(mailAcc);
  const emailIdent = new Map<string, string>();
  for (const [id, nat] of db.query(`SELECT id, lower(trim(native_id)) FROM identity WHERE network = 'email'`).values() as [string, string][]) {
    if (nat) emailIdent.set(nat, id);
  }
  if (!emailIdent.size) return dumpAcc(mailAcc);
  const selfAddrs = new Set<string>();
  for (const r of db.query('SELECT address, addresses FROM mail_account').all() as Row[]) {
    if (typeof r.address === 'string' && r.address.trim()) selfAddrs.add(r.address.trim().toLowerCase());
    for (const e of parseAddrs(r.addresses)) selfAddrs.add(e);
  }
  const addMail = makeAdder(mailAcc, self, bots, placeOf, nowMo);
  const cutoffSql = until !== undefined ? ` AND received_at <= ${Math.floor(until)}` : '';
  const threadSpeakers = new Map<string, { ids: Set<string>; mo: number }>();

  for (const [tid, fromAddr, toJson, ccJson, addressed, ts] of db
    .query(
      `SELECT thread_id, lower(trim(COALESCE(from_addr, ''))), to_json, cc_json, addressed, received_at
       FROM mail_message
       WHERE draft = 0 AND (class IS NULL OR class != 'bulk')${cutoffSql}`,
    )
    .values() as [string, string, string, string, string, number][]) {
    const mo = monthOf(ts);
    const recips = [...new Set([...parseAddrs(toJson), ...parseAddrs(ccJson)].filter((e) => !selfAddrs.has(e)))];
    if (addressed === 'self') {
      const mapped = recips.map((e) => emailIdent.get(e)).filter((id): id is string => !!id && !self.has(id) && !bots.has(id));
      if (mapped.length >= 1 && mapped.length <= 3) {
        const per = 1.5 / mapped.length;
        for (const id of mapped) addMail('me', id, 'dm:email', mo, 0, per);
      } else if (mapped.length >= 4 && mapped.length <= 10) {
        const per = 1.0 / mapped.length;
        for (const id of mapped) addMail('me', id, 'group:email', mo, 2, per);
      }
      continue;
    }
    const fromId = fromAddr && !selfAddrs.has(fromAddr) ? emailIdent.get(fromAddr) : undefined;
    if (!fromId || self.has(fromId) || bots.has(fromId)) continue;
    const totalRecips = recips.length + (addressed === 'to' || addressed === 'cc' ? 1 : 0);
    if (addressed === 'to' && totalRecips <= 3) {
      addMail(fromId, 'me', 'dm:email', mo, 0, 1.0);
    } else if ((addressed === 'to' || addressed === 'cc') && totalRecips <= CROWD) {
      addMail(fromId, 'me', 'group:email', mo, 2, 0.5 / Math.max(1, totalRecips - 1));
    }
    let st = threadSpeakers.get(tid);
    if (!st) threadSpeakers.set(tid, (st = { ids: new Set(), mo }));
    st.ids.add(fromId);
    if (mo > st.mo) st.mo = mo;
  }

  for (const { ids, mo } of threadSpeakers.values()) {
    const arr = [...ids];
    if (arr.length < 2 || arr.length > CROWD) continue;
    const share = 1.0 / (arr.length - 1);
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) addMail(arr[i], arr[j], 'group:email', mo, 1, share, true);
    }
  }
  return dumpAcc(mailAcc);
}

function selfAndBots(db: Database) {
  const selfList = (db.query(`SELECT id FROM identity WHERE id IN ${ME}`).all() as Row[]).map((r) => r.id as string).sort();
  const botList = (db.query('SELECT id FROM identity WHERE is_bot = 1').all() as Row[]).map((r) => r.id as string).sort();
  return {
    self: new Set(selfList),
    bots: new Set(botList),
    selfSig: selfList.join(','),
    botSig: `${botList.length}:${botList[0] ?? ''}:${botList[botList.length - 1] ?? ''}`,
  };
}

function fullSnapshot(db: Database, now: Date, until?: number): { snap: AttentionTimeSnapshot; wm: AttentionTimeWatermark; run: AttentionTimeRun } {
  const t0 = performance.now();
  const { maxMsgRowid, maxRxnRowid } = tableWatermarks(db);
  const voiceOn = voiceLogged(db);
  const maxVoiceRowid = voiceOn ? voiceWatermark(db) : 0;
  const maxMailRowid = mailWatermark(db);
  const { self, bots, selfSig, botSig } = selfAndBots(db);
  const { conv, placeMeta, placeOf } = makePlaceHelpers(db);
  const nowMo = now.getUTCFullYear() * 12 + now.getUTCMonth();
  // Unary `+m.ts` avoids misleading SQLite's planner into scanning `message_ts` instead of narrower indexes.
  const cutoffSql = until !== undefined ? ` AND +m.ts <= ${Math.floor(until)}` : '';

  const acc = emptyAcc();
  const addMin = makeAdder(acc, self, bots, placeOf, nowMo);

  // 1. Direct chat session minutes
  const dmOther = new Map<string, string>();
  for (const [cid, iid] of db
    .query(`SELECT p.conversation_id, p.identity_id FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct'`)
    .values() as [string, string][]) {
    if (!self.has(iid)) dmOther.set(cid, iid);
  }
  const dmTail: Record<string, [number, string]> = {};
  const meAny = self.values().next().value as string | undefined;
  if (meAny) {
    let prevCid = '';
    let prevTs = 0;
    let prevAuthor = '';
    for (const [cid, aid, ts] of db
      .query(
        `SELECT m.conversation_id, m.author_id, m.ts FROM message m
         JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'direct'
         WHERE m.author_id IS NOT NULL AND m.rowid <= ?${cutoffSql} ORDER BY m.conversation_id, m.ts`,
      )
      .values(maxMsgRowid) as [string, string, number][]) {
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
      dmTail[cid] = [ts, aid];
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
  const smallChannels: string[] = [];
  for (const r of db
    .query(
      `SELECT m.conversation_id AS id FROM message m
       JOIN conversation c ON c.id = m.conversation_id AND c.shape = 'channel'
       WHERE m.author_id IS NOT NULL AND m.rowid <= ?${cutoffSql} GROUP BY m.conversation_id HAVING count(DISTINCT m.author_id) BETWEEN 2 AND ${CROWD}`,
    )
    .all(maxMsgRowid) as Row[]) {
    eligible.push(r.id as string);
    smallChannels.push(r.id as string);
  }
  const slotTail: Record<string, SlotTail> = {};
  const slotQ = db.query(`SELECT author_id, ts FROM message m WHERE m.conversation_id = ? AND m.author_id IS NOT NULL AND m.rowid <= ?${cutoffSql} ORDER BY m.ts`);
  for (const cid of eligible) {
    let curSlot = -1;
    let minTs = 0;
    let maxTs = 0;
    let speakers = new Map<string, string>();
    for (const [aid, ts] of slotQ.values(cid, maxMsgRowid) as [string, number][]) {
      if (bots.has(aid)) continue;
      const pk = keyPreview.get(aid) ?? aid;
      const s = Math.floor(ts / GAP_MS);
      if (s !== curSlot) {
        if (curSlot !== -1) flushSlot({ slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] }, cid, addMin);
        curSlot = s;
        minTs = ts;
        maxTs = ts;
        speakers = new Map([[pk, aid]]);
      } else {
        maxTs = ts;
        speakers.set(pk, aid);
      }
    }
    if (curSlot !== -1) slotTail[cid] = { slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] };
  }

  // 3. Explicit responses: replies (0.75m), reactions (0.20m), mentions of you (0.50m)
  for (const [a, b, ts, cid] of db
    .query(
      `SELECT m.author_id, r.author_id, m.ts, m.conversation_id FROM message m
       JOIN message r ON r.id = m.reply_to_id
       WHERE m.reply_to_id IS NOT NULL AND m.rowid <= ? AND m.author_id IS NOT NULL AND r.author_id IS NOT NULL AND m.author_id <> r.author_id${cutoffSql}`,
    )
    .values(maxMsgRowid) as [string, string, number, string][]) {
    if (conv.get(cid)?.shape !== 'direct') addMin(a, b, cid, monthOf(ts), 2, 0.75);
  }
  for (const [a, b, ts, cid] of db
    .query(
      `SELECT x.identity_id, m.author_id, m.ts, m.conversation_id FROM reaction x
       JOIN message m ON m.id = x.message_id
       WHERE x.rowid <= ? AND m.author_id IS NOT NULL AND x.identity_id <> m.author_id${cutoffSql}`,
    )
    .values(maxRxnRowid) as [string, string, number, string][]) {
    addMin(a, b, cid, monthOf(ts), 2, 0.2);
  }
  if (meAny) {
    for (const r of db
      .query(
        `SELECT m.author_id AS who, m.conversation_id AS cid, ${MONTH_SQL} AS mo, count(*) AS n
         FROM message m JOIN conversation c ON c.id = m.conversation_id AND c.shape IN ('channel', 'thread')
         WHERE m.mentions_self = 1 AND m.mentions_all = 0 AND m.author_id IS NOT NULL AND m.rowid <= ?${cutoffSql}
         GROUP BY who, cid, mo`,
      )
      .all(maxMsgRowid) as Row[]) {
      if (!self.has(r.who as string)) addMin(r.who as string, meAny, r.cid as string, r.mo as number, 2, 0.5 * (r.n as number));
    }
  }

  // 4. Voice calls together & non-bulk email (separate layers so incremental updates replace them cleanly)
  const voice = computeVoiceLayer(db, self, bots, placeOf, nowMo, now.getTime(), until);
  const mail = computeMailLayer(db, self, bots, placeOf, nowMo, until);

  const placesOut: Record<string, AttentionTimePlaceMeta> = {};
  for (const [pid, meta] of placeMeta) placesOut[pid] = meta;
  const snap: AttentionTimeSnapshot = { base: dumpAcc(acc), voice, mail, places: placesOut, dmTail, slotTail, smallChannels };
  const wm: AttentionTimeWatermark = { nowMo, maxMsgRowid, maxRxnRowid, maxVoiceRowid, maxMailRowid, voiceOn, selfSig, botSig };
  const run = materializeRun(snap, self, bots, placeOf, nowMo, t0);
  return { snap, wm, run };
}

export function attentionTime(db: Database, now = new Date(), until?: number): AttentionTimeRun {
  return fullSnapshot(db, now, until).run;
}

/** Fast startup hydration from `rollup_cache` without scanning message history. */
export function hydrateAttentionTime(db: Database, now = new Date()): { run: AttentionTimeRun; updatedAt: number } | null {
  const t0 = performance.now();
  const cached = readRollup<AttentionTimeWatermark, AttentionTimeSnapshot>(db, ATTENTION_TIME_KEY, ATTENTION_TIME_VER);
  if (!cached) return null;
  const { self, bots } = selfAndBots(db);
  const { placeOf } = makePlaceHelpers(db, cached.data.places);
  const run = materializeRun(cached.data, self, bots, placeOf, cached.watermark.nowMo, t0);
  return { run, updatedAt: cached.updatedAt };
}

/**
 * Computes `AttentionTimeRun` incrementally from `rollup_cache` when within the same UTC month and append-only;
 * falls back to a full compute on first run, month rollover, or historical backfill.
 */
export function attentionTimeIncremental(
  db: Database,
  now = new Date(),
): { run: AttentionTimeRun; save: RollupSave<AttentionTimeWatermark, AttentionTimeSnapshot> | null } {
  const t0 = performance.now();
  const nowMo = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const cached = readRollup<AttentionTimeWatermark, AttentionTimeSnapshot>(db, ATTENTION_TIME_KEY, ATTENTION_TIME_VER);
  const { maxMsgRowid, maxRxnRowid } = tableWatermarks(db);
  const voiceOn = voiceLogged(db);
  const maxVoiceRowid = voiceOn ? voiceWatermark(db) : 0;
  const maxMailRowid = mailWatermark(db);
  const { self, bots, selfSig, botSig } = selfAndBots(db);

  if (
    !cached ||
    cached.watermark.nowMo !== nowMo ||
    cached.watermark.selfSig !== selfSig ||
    cached.watermark.botSig !== botSig ||
    maxMsgRowid < cached.watermark.maxMsgRowid ||
    maxRxnRowid < cached.watermark.maxRxnRowid
  ) {
    const full = fullSnapshot(db, now);
    return { run: full.run, save: { key: ATTENTION_TIME_KEY, version: ATTENTION_TIME_VER, watermark: full.wm, data: full.snap } };
  }

  const wm = cached.watermark;
  const snap = cached.data;
  const { conv, placeMeta, placeOf } = makePlaceHelpers(db, snap.places);

  // Nothing changed since snapshot: zero message/reaction/mail scans.
  if (
    maxMsgRowid === wm.maxMsgRowid &&
    maxRxnRowid === wm.maxRxnRowid &&
    voiceOn === wm.voiceOn &&
    maxVoiceRowid === wm.maxVoiceRowid &&
    maxMailRowid === wm.maxMailRowid
  ) {
    return { run: materializeRun(snap, self, bots, placeOf, nowMo, t0), save: null };
  }

  const acc = loadAcc(snap.base);
  const addMin = makeAdder(acc, self, bots, placeOf, nowMo);
  const dmTail: Record<string, [number, string]> = { ...snap.dmTail };
  const slotTail: Record<string, SlotTail> = { ...snap.slotTail };
  const smallSet = new Set(snap.smallChannels);

  if (maxMsgRowid > wm.maxMsgRowid) {
    const meAny = self.values().next().value as string | undefined;
    // Fetch only newly inserted messages past the watermark.
    const newMsgs = db
      .query(
        `SELECT rowid, conversation_id, author_id, ts, reply_to_id, mentions_self, mentions_all FROM message
         WHERE rowid > ? AND rowid <= ? AND author_id IS NOT NULL ORDER BY conversation_id, ts`,
      )
      .all(wm.maxMsgRowid, maxMsgRowid) as {
      rowid: number;
      conversation_id: string;
      author_id: string;
      ts: number;
      reply_to_id: string | null;
      mentions_self: number;
      mentions_all: number;
    }[];

    // Group new messages by conversation for DM & slot checks.
    const byConv = new Map<string, typeof newMsgs>();
    for (const m of newMsgs) {
      let l = byConv.get(m.conversation_id);
      if (!l) byConv.set(m.conversation_id, (l = []));
      l.push(m);
    }

    const dmOther = new Map<string, string>();
    for (const [cid, iid] of db
      .query(`SELECT p.conversation_id, p.identity_id FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct'`)
      .values() as [string, string][]) {
      if (!self.has(iid)) dmOther.set(cid, iid);
    }

    const keyPreview = new Map<string, string>();
    for (const [id, pid] of db.query('SELECT id, person_id FROM identity').values() as [string, string | null][]) {
      keyPreview.set(id, self.has(id) ? 'me' : (pid ?? id));
    }
    const distinctAuthorsQ = db.query('SELECT count(DISTINCT author_id) AS n FROM message WHERE conversation_id = ? AND author_id IS NOT NULL AND rowid <= ?');
    const slotFullQ = db.query('SELECT author_id, ts FROM message WHERE conversation_id = ? AND author_id IS NOT NULL AND rowid <= ? ORDER BY ts');
    const replyAuthorQ = db.query('SELECT author_id FROM message WHERE id = ?');

    for (const [cid, list] of byConv) {
      const c = conv.get(cid);
      if (!c) continue;

      if (c.shape === 'direct' && meAny) {
        const other = dmOther.get(cid);
        if (other && !bots.has(other)) {
          let prev = dmTail[cid];
          let backPrev: [number, string] | undefined;
          for (const m of list) {
            if (bots.has(m.author_id)) continue;
            if (prev && m.ts < prev[0]) {
              // Historical backfill older than tail: accumulate as its own session stream without a full-table rescan.
              let dtMin: number;
              if (backPrev && m.ts - backPrev[0] <= GAP_MS) {
                dtMin = (m.ts - backPrev[0]) / 60_000;
                if (m.author_id !== backPrev[1] && dtMin < 0.15) dtMin = 0.15;
              } else {
                dtMin = 0.5;
              }
              backPrev = [m.ts, m.author_id];
              if (dtMin > 0) {
                const mo = monthOf(m.ts);
                if (self.has(m.author_id)) addMin(meAny, other, cid, mo, 0, dtMin);
                else addMin(m.author_id, meAny, cid, mo, 0, dtMin);
              }
              continue;
            }
            let dtMin: number;
            if (prev && m.ts - prev[0] <= GAP_MS) {
              dtMin = (m.ts - prev[0]) / 60_000;
              if (m.author_id !== prev[1] && dtMin < 0.15) dtMin = 0.15;
            } else {
              dtMin = 0.5;
            }
            prev = [m.ts, m.author_id];
            if (dtMin > 0) {
              const mo = monthOf(m.ts);
              if (self.has(m.author_id)) addMin(meAny, other, cid, mo, 0, dtMin);
              else addMin(m.author_id, meAny, cid, mo, 0, dtMin);
            }
          }
          if (prev) dmTail[cid] = prev;
        }
      } else if (c.shape === 'group' || c.shape === 'thread' || c.shape === 'channel') {
        let eligible = c.shape !== 'channel';
        let newlySmallChannel = false;
        if (c.shape === 'channel') {
          const nAuth = Number((distinctAuthorsQ.get(cid, maxMsgRowid) as Row | null)?.n ?? 0);
          const wasSmall = smallSet.has(cid);
          if (wasSmall && nAuth > CROWD) {
            // Channel grew past CROWD=25: drop its past co-presence via full rebuild
            const full = fullSnapshot(db, now);
            return { run: full.run, save: { key: ATTENTION_TIME_KEY, version: ATTENTION_TIME_VER, watermark: full.wm, data: full.snap } };
          }
          if (nAuth >= 2 && nAuth <= CROWD) {
            eligible = true;
            if (!wasSmall) {
              smallSet.add(cid);
              newlySmallChannel = true;
            }
          }
        }
        if (eligible) {
          if (newlySmallChannel) {
            let curSlot = -1;
            let minTs = 0;
            let maxTs = 0;
            let speakers = new Map<string, string>();
            for (const [aid, ts] of slotFullQ.values(cid, maxMsgRowid) as [string, number][]) {
              if (bots.has(aid)) continue;
              const pk = keyPreview.get(aid) ?? aid;
              const s = Math.floor(ts / GAP_MS);
              if (s !== curSlot) {
                if (curSlot !== -1) flushSlot({ slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] }, cid, addMin);
                curSlot = s;
                minTs = ts;
                maxTs = ts;
                speakers = new Map([[pk, aid]]);
              } else {
                maxTs = ts;
                speakers.set(pk, aid);
              }
            }
            if (curSlot !== -1) slotTail[cid] = { slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] };
          } else {
            const prevTail = slotTail[cid];
            let curSlot = prevTail ? prevTail.slot : -1;
            let minTs = prevTail ? prevTail.minTs : 0;
            let maxTs = prevTail ? prevTail.maxTs : 0;
            let speakers = new Map<string, string>(prevTail ? prevTail.speakers : []);
            let backSlot = -1;
            let backMin = 0;
            let backMax = 0;
            let backSpeakers = new Map<string, string>();
            for (const m of list) {
              if (bots.has(m.author_id)) continue;
              const pk = keyPreview.get(m.author_id) ?? m.author_id;
              const s = Math.floor(m.ts / GAP_MS);
              if (curSlot !== -1 && s < curSlot) {
                // Historical backfill older than open slot: bucket into local slots without rescanning full history.
                if (s !== backSlot) {
                  if (backSlot !== -1) flushSlot({ slot: backSlot, minTs: backMin, maxTs: backMax, speakers: [...backSpeakers.entries()] }, cid, addMin);
                  backSlot = s;
                  backMin = m.ts;
                  backMax = m.ts;
                  backSpeakers = new Map([[pk, m.author_id]]);
                } else {
                  if (m.ts < backMin) backMin = m.ts;
                  if (m.ts > backMax) backMax = m.ts;
                  backSpeakers.set(pk, m.author_id);
                }
                continue;
              }
              if (s !== curSlot) {
                if (curSlot !== -1) flushSlot({ slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] }, cid, addMin);
                curSlot = s;
                minTs = m.ts;
                maxTs = m.ts;
                speakers = new Map([[pk, m.author_id]]);
              } else {
                if (m.ts < minTs) minTs = m.ts;
                if (m.ts > maxTs) maxTs = m.ts;
                speakers.set(pk, m.author_id);
              }
            }
            if (backSlot !== -1) flushSlot({ slot: backSlot, minTs: backMin, maxTs: backMax, speakers: [...backSpeakers.entries()] }, cid, addMin);
            if (curSlot !== -1) slotTail[cid] = { slot: curSlot, minTs, maxTs, speakers: [...speakers.entries()] };
          }
        }
      }

      // Explicit replies & mentions of you on new messages
      for (const m of list) {
        if (m.reply_to_id && c.shape !== 'direct') {
          const r = replyAuthorQ.get(m.reply_to_id) as { author_id: string | null } | null;
          if (r?.author_id && r.author_id !== m.author_id) addMin(m.author_id, r.author_id, cid, monthOf(m.ts), 2, 0.75);
        }
        if (meAny && (c.shape === 'channel' || c.shape === 'thread') && m.mentions_self === 1 && m.mentions_all === 0 && !self.has(m.author_id)) {
          addMin(m.author_id, meAny, cid, monthOf(m.ts), 2, 0.5);
        }
      }
    }
  }

  if (maxRxnRowid > wm.maxRxnRowid) {
    for (const [a, b, ts, cid] of db
      .query(
        `SELECT x.identity_id, m.author_id, m.ts, m.conversation_id FROM reaction x
         JOIN message m ON m.id = x.message_id
         WHERE x.rowid > ? AND x.rowid <= ? AND m.author_id IS NOT NULL AND x.identity_id <> m.author_id`,
      )
      .values(wm.maxRxnRowid, maxRxnRowid) as [string, string, number, string][]) {
      addMin(a, b, cid, monthOf(ts), 2, 0.2);
    }
  }

  const voice =
    voiceOn !== wm.voiceOn || maxVoiceRowid !== wm.maxVoiceRowid
      ? computeVoiceLayer(db, self, bots, placeOf, nowMo, now.getTime())
      : snap.voice;
  const mail = maxMailRowid !== wm.maxMailRowid ? computeMailLayer(db, self, bots, placeOf, nowMo) : snap.mail;

  const placesOut: Record<string, AttentionTimePlaceMeta> = {};
  for (const [pid, meta] of placeMeta) placesOut[pid] = meta;
  const nextSnap: AttentionTimeSnapshot = {
    base: dumpAcc(acc),
    voice,
    mail,
    places: placesOut,
    dmTail,
    slotTail,
    smallChannels: [...smallSet],
  };
  const nextWm: AttentionTimeWatermark = { nowMo, maxMsgRowid, maxRxnRowid, maxVoiceRowid, maxMailRowid, voiceOn, selfSig, botSig };
  const run = materializeRun(nextSnap, self, bots, placeOf, nowMo, t0);
  return { run, save: { key: ATTENTION_TIME_KEY, version: ATTENTION_TIME_VER, watermark: nextWm, data: nextSnap } };
}

const TIME_VIEW_TTL_MS = 5 * 60_000;
const TIME_VIEW_CACHE = new WeakMap<Store, { run: AttentionTimeRun; maxPeople: number; key: string; cachedAt: number; value: P.GraphTime }>();

function timeViewKey(store: Store): string {
  return `${store.personMergeRev}|${store.recordsMembers() ? 1 : 0}`;
}

/**
 * Projects an AttentionTimeRun onto current person keys (`person_id ?? identity_id`), capping at the top `maxPeople`
 * people (everyone with time with you, plus the most-connected peers in your circle) for GET /api/graph/time.
 * Inlines metadata (`me`, `members`, `peopleMeta`, place icons) for the kept people and places so the graph view
 * never needs a separate `/api/graph` fetch. Memoized per `(store, run, maxPeople)` until person merges/edits or
 * retention change, without busting on background sync churn.
 */
export function attentionTimeView(store: Store, run: AttentionTimeRun, maxPeople = 1500, at?: number): P.GraphTime {
  const now = Date.now();
  const key = timeViewKey(store);
  const hit = TIME_VIEW_CACHE.get(store);
  if (hit && hit.run === run && hit.maxPeople === maxPeople && hit.key === key && now - hit.cachedAt < TIME_VIEW_TTL_MS) return hit.value;
  const value = computeAttentionTimeView(store, run, maxPeople, at);
  TIME_VIEW_CACHE.set(store, { run, maxPeople, key, cachedAt: now, value });
  return value;
}

function computeAttentionTimeView(store: Store, run: AttentionTimeRun, maxPeople = 1500, at?: number): P.GraphTime {
  const db = store.db;
  const keyOf = new Map<string, string>();
  const bots = new Set<string>();
  for (const r of db.query('SELECT id, person_id, is_bot FROM identity').all() as Row[]) {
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

  // Targeted metadata for ONLY the kept people (<= maxPeople) and places so GraphView skips /api/graph.
  const members = store.recordsMembers();
  const accounts = db.query('SELECT id, self_identity FROM account ORDER BY position, created_at').all() as Row[];
  const accIx = new Map(accounts.map((a, i) => [a.id as string, i]));
  const me = meOf(store, accounts);

  const peopleMeta: P.GraphTimePerson[] = [];
  if (keep.length) {
    const keepJson = JSON.stringify(keep);
    const personRows = new Map<string, Row>(
      (db.query('SELECT id, name, avatar_url FROM person WHERE id IN (SELECT value FROM json_each(?))').all(keepJson) as Row[]).map((r) => [r.id as string, r]),
    );
    const byKey = new Map<string, Row[]>();
    const keptIdentIds: string[] = [];
    for (const r of db
      .query(
        `SELECT id, network, display_name, handle, person_id, avatar_url, seen_via FROM identity
         WHERE person_id IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))`,
      )
      .all(keepJson, keepJson) as Row[]) {
      const k = (r.person_id as string | null) ?? (r.id as string);
      let l = byKey.get(k);
      if (!l) byKey.set(k, (l = []));
      l.push(r);
      keptIdentIds.push(r.id as string);
    }
    const dmByKey = new Map<string, number[]>();
    if (keptIdentIds.length) {
      const idnJson = JSON.stringify(keptIdentIds);
      for (const r of db
        .query(
          `SELECT p.identity_id, v.account_id FROM participant p
           JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct'
           JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = c.id
           WHERE p.identity_id IN (SELECT value FROM json_each(?))`,
        )
        .all(idnJson) as Row[]) {
        const k = mapKey(r.identity_id as string);
        const ai = accIx.get(r.account_id as string);
        if (ai === undefined) continue;
        let l = dmByKey.get(k);
        if (!l) dmByKey.set(k, (l = []));
        if (!l.includes(ai)) l.push(ai);
      }
    }
    for (const k of keep) {
      const pRow = personRows.get(k);
      const list = byKey.get(k) ?? [];
      const networks = [...new Set(list.map((x) => x.network as P.Network))];
      const withPic = list.find((x) => x.avatar_url);
      const pic = store.mediaUrl(pRow?.avatar_url ?? withPic?.avatar_url, (withPic ?? list[0])?.seen_via);
      peopleMeta.push({
        id: k,
        ...(pRow ? {} : { identity: true as const }),
        name: (pRow?.name ?? list[0]?.display_name ?? list[0]?.handle ?? 'Someone') as string,
        networks,
        dm: dmByKey.get(k) ?? [],
        ...(pic ? { pic } : {}),
      });
    }
  }

  // Targeted icons & member totals for ONLY the places referenced in this view.
  const spaceIds = places.filter((p) => p.kind === 'space').map((p) => p.id);
  const groupIds = places.filter((p) => p.kind === 'group').map((p) => p.id);
  const fallbackAcc = (accounts[0]?.id as string | undefined) ?? null;
  if (spaceIds.length) {
    const spJson = JSON.stringify(spaceIds);
    for (const r of db
      .query(
        `SELECT s.id, s.icon_url,
                (SELECT v.account_id FROM vantage v WHERE v.target_kind = 'space' AND v.target_id = s.id LIMIT 1) AS acc
         FROM space s WHERE s.id IN (SELECT value FROM json_each(?))`,
      )
      .all(spJson) as Row[]) {
      const q = placeAt.get(r.id as string);
      if (q === undefined) continue;
      const pic = r.icon_url ? store.mediaUrl(r.icon_url, (r.acc as string | null) ?? fallbackAcc) : null;
      if (pic) places[q].pic = pic;
    }
    if (members) {
      for (const r of db
        .query('SELECT space_id, total FROM member_coverage WHERE total IS NOT NULL AND space_id IN (SELECT value FROM json_each(?))')
        .all(spJson) as Row[]) {
        const q = placeAt.get(r.space_id as string);
        if (q !== undefined && places[q].total === undefined) places[q].total = r.total as number;
      }
    }
  }
  if (groupIds.length) {
    const grJson = JSON.stringify(groupIds);
    for (const r of db
      .query(
        `SELECT c.id, c.avatar_url,
                (SELECT v.account_id FROM vantage v WHERE v.target_kind = 'conversation' AND v.target_id = c.id LIMIT 1) AS acc
         FROM conversation c WHERE c.id IN (SELECT value FROM json_each(?))`,
      )
      .all(grJson) as Row[]) {
      const q = placeAt.get(r.id as string);
      if (q === undefined) continue;
      const pic = r.avatar_url ? store.mediaUrl(r.avatar_url, (r.acc as string | null) ?? fallbackAcc) : null;
      if (pic) places[q].pic = pic;
    }
  }

  return { people, places, pairs, me, members, peopleMeta, ...(at ? { at } : {}) };
}
