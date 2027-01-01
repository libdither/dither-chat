/** Translate the rollback-compatible source records once, at the boundary. No fitting or scoring here. */
import type { Database } from 'bun:sqlite';
import { hubId } from '@dither-chat/protocol/ids';
import { MIRRORS_MARK, routed } from './answer-targets.ts';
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
}
export interface Observation {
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
      WHERE t.message_id = ?`).get(id);
  }
  if (id.startsWith('ntc_')) return db.query<Row, [string]>("SELECT *, grp AS cid, 'notice' AS shape FROM notice WHERE id = ?").get(id);
  return db.query<Row, [string]>(`SELECT m.conversation_id AS cid, COALESCE(i.person_id, m.author_id) AS person, c.shape,
      t.feedback, t.feedback_at, t.alert_mark, t.less_mark, t.marked_at, t.facts, t.loud_view, m.body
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
      const urgency = a.answer === 'alert_wrong' ? (facts.shape === 'notice' ? -5.5 : -2) : a.answer === 'should_alert' ? 1.4 :
        minutes === 1 ? 3 : hour === 0 ? -2.5 : hour === 1 ? 1.6 : day === 0 ? -1.5 : day === 1 ? 0.4 : -2;
      distribute(rows, targets, 'urgency', urgency, weight, ex.only);
    }
    if (ex.moment) rows.push({ kind: 'place', id: `moment:${keys[0]}`, aspect: 'timing', value: ex.moment.by, weight: weight * 0.25 });
  }
  // A quiet-stream correction applies only to the stream, never to the actor's other notices.
  if (facts.shape === 'notice' && !a.reason && a.answer === 'could_wait') distribute(rows, targets, 'worth', -0.55, weight, 'conv');
  return rows;
}

export const ratings = { more: 2, worth: 1, less: 0.4, waste: 0.1 };
export const RATING_PRECISION = 1 / 0.22;

function session(db: Database, id: string): Observation | null {
  const r = db.query<TableRow<'session_feedback'>, [string]>('SELECT * FROM session_feedback WHERE id = ?').get(id);
  if (!r?.rating || r.rated_at == null) return null;
  const cid = r.conversation_id;
  const rows: Measurement[] = [];
  let target: Subjects = cid.startsWith('ntg_') ? { place: cid, sender: r.person_key ?? undefined } : { chat: cid, person: r.person_key ?? undefined };
  if (cid.startsWith('mth_') && db.query("SELECT 1 FROM sqlite_master WHERE name = 'mail_triage'").get()) {
    const mail = db.query<{ message_id: string }, [string]>('SELECT message_id FROM mail_triage WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1').get(cid);
    if (mail) target = context(messageContext(db, mail.message_id)!).targets;
  }
  if (r.kind === 'delay') {
    distribute(rows, target, 'urgency', r.rating === 'interrupt' ? 2 : -2, RATING_PRECISION);
    rows.push({ kind: 'place', id: 'moment:all', aspect: 'timing', value: r.rating === 'interrupt' ? -0.3 : 0.25, weight: 1 });
  } else if (Object.hasOwn(ratings, r.rating)) {
    distribute(rows, target, 'worth', Math.log(ratings[r.rating as keyof typeof ratings]), RATING_PRECISION);
  }
  return { key: `session:${id}`, source: r.kind, at: r.rated_at, rows };
}

function outcome(db: Database, id: string): Observation | null {
  const n = db.query<TableRow<'notification'>, [string]>('SELECT * FROM notification WHERE id = ?').get(id);
  if (!n?.conversation_id || !n.message_id) return null;
  const cid = n.conversation_id;
  const kind = cid.startsWith('ntg_') ? 'place' : 'chat';
  const at = n.replied_at ?? n.tapped_at ?? n.visible_at ?? n.dismissed_at;
  if (at == null) return null;
  const base = { key: `outcome:${id}`, at, message: n.message_id };
  if (n.replied_at != null) return { ...base, source: 'reply', rows: [{ kind, id: cid, aspect: 'worth', value: 0.4, weight: 0.25 }] };
  if (n.tapped_at != null || n.visible_at != null) {
    // Seeing a row tells us how soon it reached the reader, never how much it mattered.
    return { ...base, source: n.tapped_at != null ? 'tap' : 'read', rows: [
      { kind, id: cid, aspect: 'timing', value: at - n.sent_at < 600_000 ? -0.15 : 0.15, weight: 0.05 },
    ] };
  }
  return { ...base, source: 'dismiss', rows: [{ kind, id: cid, aspect: 'worth', value: -0.55, weight: 0.1 }] };
}

/** Raw marks have one owner. The synthetic mk_* rows exist for older hubs and must not vote again. */
function mark(db: Database, id: string): Observation | null {
  const r = messageContext(db, id);
  if (!r || (r.feedback == null && r.alert_mark == null && !r.less_mark)) return null;
  if (db.query(`SELECT 1 FROM attn_answer a WHERE a.message_id = ? AND ${MIRRORS_MARK}
      AND NOT (? AND a.scope IS NOT NULL) LIMIT 1`).get(id, +id.startsWith('mml_'))) return null;
  const at = r.marked_at ?? r.feedback_at ?? 0;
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
