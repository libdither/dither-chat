/** Translate the rollback-compatible source records once, at the boundary. No fitting or scoring here. */
import type { Database } from 'bun:sqlite';
import { hubId } from '@dither-chat/protocol/ids';
import { isNegativeAnswer, MIRRORS_MARK, routed } from './answer-targets.ts';
import { words, type Facts } from './learn.ts';
import type { TableRow } from './store/rows.generated.ts';

export type Kind = 'chat' | 'person' | 'topic' | 'sender' | 'place';
export type Aspect = 'worth' | 'urgency' | 'timing';
export interface Subjects {
  chat?: string;
  person?: string;
  sender?: string;
  place?: string;
  topics?: readonly string[];
  ambient?: boolean;
}

export function subjects(f: Facts, topics: readonly string[], address?: string | null): Subjects {
  const person = f.author ?? undefined;
  if (f.shape === 'notice') return { place: f.conversation, sender: person ?? f.network, topics };
  if (f.shape === 'mail') return {
    chat: f.conversation, person, place: f.spaces[0], topics,
    sender: address ? hubId('idn', 'email', address.toLowerCase()) : person,
  };
  return { chat: f.conversation, person, topics, ambient: f.shape !== 'direct' && !f.mention && !f.reply };
}

interface Measurement {
  kind: Kind;
  id: string;
  aspect: Aspect;
  value: number;
  weight: number;
  ambient?: boolean;
  at?: number;
  source?: string;
  expires?: number;
}
interface Observation {
  key: string;
  source: string;
  at: number;
  message?: string | null;
  expires?: number | null;
  rows: Measurement[];
}
type Row = Record<string, any>;
function parse<T>(raw: string | null, fallback: T): T {
  try { return raw ? JSON.parse(raw) ?? fallback : fallback; } catch { return fallback; }
}

export function messageContext(db: Database, id: string): Row | null {
  if (id.startsWith('mml_')) {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'mail_triage'").get()) return null;
    return db.query<Row, [string]>(`SELECT t.*, t.thread_id AS cid, COALESCE(i.person_id, i.id) AS person, 'mail' AS shape
      FROM mail_triage t LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(t.address)
      WHERE t.message_id = ?`).get(id) ?? db.query<Row, [string]>(`SELECT m.thread_id AS cid, m.account_id,
      lower(m.from_addr) AS address, COALESCE(i.person_id, i.id) AS person, 'mail' AS shape
      FROM mail_message m LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(m.from_addr)
      WHERE m.id = ?`).get(id);
  }
  if (id.startsWith('ntc_')) return db.query<Row, [string]>("SELECT *, grp AS cid, 'notice' AS shape FROM notice WHERE id = ?").get(id);
  return db.query<Row, [string]>(`SELECT m.conversation_id AS cid, COALESCE(i.person_id, m.author_id) AS person, c.shape,
      t.feedback, t.feedback_at, t.alert_mark, t.less_mark, t.marked_at, t.facts, t.loud_view, CASE WHEN NOT EXISTS
      (SELECT 1 FROM message_forget WHERE message_id = m.id) THEN m.body END AS body
    FROM message m JOIN conversation c ON c.id = m.conversation_id LEFT JOIN identity i ON i.id = m.author_id
    LEFT JOIN triage t ON t.message_id = m.id WHERE m.id = ?`).get(id);
}

function context(r: Row, a?: Row) {
  const f = parse<Partial<Facts>>(r.facts, {});
  const actor = parse<{ url?: string; name?: string }[]>(r.actors, [])[0];
  const facts = {
    ...f, shape: r.shape ?? f.shape ?? 'direct', conversation: r.cid ?? a?.conversation_id ?? f.conversation,
    author: r.person ?? a?.author ?? f.author ?? actor?.url ?? actor?.name,
    network: f.network ?? (r.source ? `notice:${r.source}` : ''), spaces: f.spaces ?? [r.account_id],
  } as Facts;
  const ws = r.words ? parse<string[]>(r.words, []) : words(r.body ?? '');
  return { facts, words: ws, targets: subjects(facts, ws, r.address) };
}

/** Split one observation's precision across correlated targets. A scoped answer spends it all there. */
function distribute(rows: Measurement[], s: Subjects, aspect: Aspect, value: number, weight: number, only?: string) {
  const add = (kind: Kind, id: string | undefined, share: number, ambient = false) => {
    if (id) rows.push({ kind, id, aspect, value, weight: weight * share, ambient });
  };
  if (only === 'words') {
    for (const word of s.topics ?? []) add('topic', word, 1 / s.topics!.length);
  } else if (only === 'author') {
    if (s.person) add('person', s.person, 1);
    else add('sender', s.sender, 1);
  } else if (only === 'conv' || only === 'conv_ambient') {
    if (s.chat) add('chat', s.chat, 1, only === 'conv_ambient');
    else add('place', s.place, 1);
  } else if (s.sender && s.chat) {
    add('chat', s.chat, 0.35);
    add('sender', s.sender, s.person ? 0.52 : 0.6);
    add('person', s.person, 0.08);
    add('place', s.place, 0.05);
  } else if (s.place) {
    add('place', s.place, 0.8);
    add('sender', s.sender, 0.2);
  } else {
    add('chat', s.chat, s.person ? 0.7 : 1);
    add('person', s.person, s.chat ? 0.3 : 1);
  }
}

function answerRows(r: Row, a: Row, weight: number): Measurement[] {
  const { facts, words, targets } = context(r, a);
  const view = parse<Row>(r.loud_view, {});
  const desk = view.replay?.price?.desk ?? (view.moment?.includes('desk') || view.shadowVal?.momentState === 'desk_flow');
  const keys = [desk ? 'desk' : 'all'];
  const rows: Measurement[] = [];
  for (const ex of routed(a, { facts, words, weight, at: a.at, moment: { keys, by: 0 } }, weight)) {
    // Less on mail/notice explicitly rejects listing. In a chat it is a gentler correction.
    const less = a.answer === 'less';
    const negative = less ? (targets.sender ? -3.2 : -0.6) : -1.65;
    if (ex.want != null) distribute(rows, targets, 'worth', ex.want ? 0.85 : negative, weight, ex.only);
    if (ex.wait && !(less && !targets.sender)) {
      const [minutes, hour, day] = ex.wait;
      const neg = isNegativeAnswer(a);
      const urgency = a.answer === 'alert_wrong' ? (facts.shape === 'notice' ? -5.5 : -2) : a.answer === 'should_alert' ? 1.4 :
        neg ? (hour === 0 ? -2.5 : minutes === 0 ? -1.2 : day === 0 ? -1.5 : -2) :
        minutes === 1 ? 3 : hour === 1 ? 1.6 : day === 1 ? 0.4 : -2;
      distribute(rows, targets, 'urgency', urgency, weight, ex.only);
    }
    if (ex.moment) rows.push({ kind: 'place', id: `moment:${keys[0]}`, aspect: 'timing', value: ex.moment.by, weight: weight * 0.25 });
  }
  // Parts selected together share the precision of one answer, including a topic's word shares.
  for (const aspect of ['worth', 'urgency'] as const) {
    const total = rows.reduce((sum, row) => sum + (row.aspect === aspect ? row.weight : 0), 0);
    if (total > weight) for (const row of rows) if (row.aspect === aspect) row.weight *= weight / total;
  }
  // A quiet-stream correction applies only to the stream, never to the actor's other notices.
  if (facts.shape === 'notice' && !a.reason && a.answer === 'could_wait') distribute(rows, targets, 'worth', -0.55, weight, 'conv');
  return rows;
}

export const ratings = { more: 2, worth: 1, less: 0.4, waste: 0.1 };
export const RATING_PRECISION = 1 / 0.22;

export function mailAt(db: Database, cid: string, person: string | null, at: number): string | null {
  if (!cid.startsWith('mth_') || !db.query("SELECT 1 FROM sqlite_master WHERE name = 'mail_message'").get()) return null;
  const rows = db.query<Row, [string, number]>(`SELECT m.id, i.person_id, i.id AS identity_id, lower(m.from_addr) AS addr
    FROM mail_message m LEFT JOIN identity i ON i.network = 'email' AND i.native_id = lower(m.from_addr)
    WHERE m.thread_id = ? AND m.received_at <= ? AND m.addressed != 'self' AND m.draft = 0
    ORDER BY m.received_at DESC, m.id DESC`).all(cid, at);
  return rows.find((r) => !person || person === r.person_id || person === r.identity_id ||
    (r.addr && (person === r.addr || person === `mail_sender:${r.addr}` || person === hubId('idn', 'email', r.addr))))?.id ?? null;
}

function session(db: Database, id: string): Observation | null {
  const r = db.query<TableRow<'session_feedback'>, [string]>('SELECT * FROM session_feedback WHERE id = ?').get(id);
  if (!r?.rating || r.rated_at == null) return null;
  const cid = r.conversation_id;
  const rows: Measurement[] = [];
  let message = r.message_id;
  let target: Subjects = cid.startsWith('ntg_') ? { place: cid, sender: r.person_key ?? undefined } : { chat: cid, person: r.person_key ?? undefined };
  if (cid.startsWith('mth_') && db.query("SELECT 1 FROM sqlite_master WHERE name = 'mail_triage'").get()) {
    // Older session ratings carried a thread and sometimes a peer, but no message id.
    message ??= mailAt(db, cid, r.person_key, r.rated_at);
    const mail = message && messageContext(db, message);
    if (mail) target = context(mail).targets;
  }
  if (r.kind === 'delay') {
    distribute(rows, target, 'urgency', r.rating === 'interrupt' ? 2 : -2, RATING_PRECISION);
    rows.push({ kind: 'place', id: 'moment:all', aspect: 'timing', value: r.rating === 'interrupt' ? -0.3 : 0.25, weight: 1 });
  } else if (Object.hasOwn(ratings, r.rating)) {
    distribute(rows, target, 'worth', Math.log(ratings[r.rating as keyof typeof ratings]), RATING_PRECISION);
  }
  return { key: `session:${id}`, source: r.kind, at: r.rated_at, message, rows };
}

// A single exposure can be reported against several push attempts. Keep timing and worth independent.
function outcome(db: Database, id: string): Observation | null {
  type Attempt = TableRow<'notification', 'conversation_id' | 'sent_at' | 'accepted' | 'delivered_at' | 'shown_at'
    | 'tapped_at' | 'visible_at' | 'dismissed_at' | 'replied_at'>;
  const attempts = db.query<Attempt, [string]>(`SELECT conversation_id, sent_at, accepted, delivered_at, shown_at,
      tapped_at, visible_at, dismissed_at, replied_at FROM notification
    WHERE message_id = ? AND conversation_id IS NOT NULL ORDER BY sent_at DESC, id`).all(id);
  const cid = attempts[0]?.conversation_id;
  if (!cid) return null;
  const subject = { kind: cid.startsWith('ntg_') ? 'place' as const : 'chat' as const, id: cid };
  const rows: Measurement[] = [];
  let reply: number | undefined, dismiss: number | undefined;
  let timing: Measurement | undefined;
  for (const n of attempts) {
    if (n.replied_at != null) reply = Math.min(reply ?? Infinity, n.replied_at);
    if (n.dismissed_at != null) dismiss = Math.min(dismiss ?? Infinity, n.dismissed_at);
    if (n.accepted === 0 && n.delivered_at == null && n.shown_at == null) continue;
    // A visibility report can be copied to multiple attempts. Use the most recent send before
    // that event, never a different attempt's earlier send time.
    for (const [at, source] of [[n.tapped_at, 'tap'], [n.visible_at, 'read']] as const) {
      if (at == null || at < n.sent_at || at >= (timing?.at ?? Infinity)) continue;
      timing = { ...subject, aspect: 'timing', value: at - n.sent_at < 600_000 ? -0.15 : 0.15, weight: 0.05, at, source };
    }
  }
  if (timing) rows.push(timing);
  if (dismiss != null && (reply == null || dismiss < reply)) {
    rows.push({ ...subject, aspect: 'worth', value: -0.55, weight: 0.1, at: dismiss, source: 'dismiss', expires: reply });
  }
  if (reply != null) rows.push({ ...subject, aspect: 'worth', value: 0.4, weight: 0.25, at: reply, source: 'reply' });
  return rows.length ? { key: `outcome:${id}`, at: attempts[0].sent_at, message: id, source: 'outcome', rows } : null;
}

// Older hubs took a fresh clock reading for the write-through mark just after the answer.
export const MIRROR_GRACE_MS = 2000;

/** Raw marks have one owner. The synthetic mk_* rows exist for older hubs and must not vote again. */
function mark(db: Database, id: string): Observation | null {
  const r = messageContext(db, id);
  if (!r || (r.feedback == null && r.alert_mark == null && !r.less_mark)) return null;
  const at = r.marked_at ?? r.feedback_at ?? r.created_at ?? 0;
  const down = r.alert_mark === 0 || !!r.less_mark || r.feedback === 'drop';
  const mirrors = db.query<Row, [string, number, number, number]>(`SELECT a.* FROM attn_answer a
    WHERE a.message_id = ? AND a.at BETWEEN ? - ${MIRROR_GRACE_MS} AND ? AND ${MIRRORS_MARK}
      AND NOT (? AND a.scope IS NOT NULL) ORDER BY a.at DESC, a.rowid DESC LIMIT 1`).all(id, at, at, +id.startsWith('mml_'));
  if (mirrors.some((a) => isNegativeAnswer({ ...a, reason: null }) === down)) return null;
  const vote = r.feedback === 'push' ? 'sound' : r.feedback === 'quiet' ? 'show' : r.feedback === 'digest' ? 'inbox' : 'less';
  const answers = [];
  if (r.less_mark || (r.feedback === 'drop' && r.marked_at == null)) answers.push('less');
  if (r.alert_mark != null) answers.push(r.alert_mark ? 'should_alert' : 'alert_wrong');
  if (!answers.length) answers.push(vote);
  const weight = r.feedback && !r.marked_at && r.shape !== 'mail' ? 2 : 4;
  const rows = answers.flatMap((answer) => answerRows(r, { answer, source: 'mark', at }, weight)
    .filter((x) => answers.length === 1 || x.aspect === (answer === 'less' ? 'worth' : 'urgency')));
  return { key: `mark:${id}`, source: 'mark', at, message: id, rows };
}

export function project(db: Database, kind: string, id: string): Observation | null {
  if (kind === 'session') return session(db, id);
  if (kind === 'outcome') return outcome(db, id);
  if (kind === 'mark') return mark(db, id);
  const a = db.query<TableRow<'attn_answer'>, [string]>('SELECT * FROM attn_answer WHERE id = ?').get(id);
  if (!a || a.source === 'mark' && a.id.startsWith('mk_')) return null;
  const r = a.message_id ? messageContext(db, a.message_id) : null;
  return { key: `answer:${id}`, source: a.source, at: a.at, message: a.message_id, expires: a.until, rows: answerRows(r ?? {}, a, 4) };
}
