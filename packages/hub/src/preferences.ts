/** One local, precision-weighted estimate of the correction to a source's prior. */
import type { Database } from 'bun:sqlite';
import { messageContext, project, type Aspect, type Kind, type Subjects } from './evidence.ts';
import { sliced } from './slices.ts';
import type { TableRow } from './store/rows.generated.ts';
import { describe, type Namer } from './learn.ts';

type Row = TableRow<'evidence'>;
const HALF_LIFE = 60 * 86_400_000;
export const PRIOR_VARIANCE = 0.49;
const decay = (at: number, now: number) => 2 ** (-Math.max(0, now - at) / HALF_LIFE);
const passive = new Set(['read', 'tap', 'reply', 'dismiss']);
const kinds: Kind[] = ['chat', 'person', 'topic', 'sender', 'place'];
export interface Estimate {
  mean: number;
  variance: number;
  effectiveN: number;
  top: { kind: string; id: string; source: string; weight: number; value: number }[];
}
export interface Preference {
  worth: Estimate;
  urgency: Estimate;
  timing: Estimate;
}

const head = { worth: 'want', urgency: 'wait', timing: 'moment' };
const prefix = { chat: 'conv', person: 'author', topic: 'w', place: 'place', sender: 'sender' };
type Target = Pick<Row, 'subject_id' | 'subject_kind' | 'aspect' | 'ambient' | 'source_key'>;
function feature(r: Target) {
  return r.subject_id.startsWith('moment:') ? r.subject_id.slice(7)
    : `${prefix[r.subject_kind as Kind]}:${r.subject_id}${r.ambient ? '&!you' : ''}`;
}
function matches(key: string, r: Target) {
  const [part, name] = key.includes('|') ? key.split('|', 2) : ['', key];
  if (part && part !== head[r.aspect as Aspect] && part !== r.aspect) return false;
  const id = r.subject_id;
  return name === r.source_key || name === feature(r) || (r.subject_kind === 'sender' && name === `author:${id}`) || name === `${r.subject_kind}:${id}` ||
    name === `${prefix[r.subject_kind as Kind]}:${id}` || (r.subject_kind === 'place' && (name === `conv:${id}` || name === `space:${id}`));
}

const models = new WeakMap<Database, Preferences>();
export function preferences(db: Database) {
  let model = models.get(db);
  if (!model) models.set(db, model = new Preferences(db));
  return model;
}

class Preferences {
  private cache = new Map<string, Row[]>();
  private topics?: Set<string> | null;
  private corrections = new Map<string, Pick<Row, 'at' | 'expires_at' | 'aspect'>[]>();
  private rejected = new Map<string, number>();
  private rejectedLoaded = false;
  private loading?: Promise<void>;
  private rescan = false;
  revision = 0;

  readonly available: boolean;
  private readonlySnapshot = false;

  constructor(private db: Database) {
    this.available = !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table'
      AND name IN ('evidence','evidence_rejection','evidence_pending') GROUP BY type HAVING count(*) = 3`).get();
    if (!this.available) return;
    this.loadRejections();
    // Import both stores together, once. A later re-allow through either surface must survive restart.
    if (db.query("SELECT 1 FROM meta WHERE key = 'evidence:legacy-rejections'").get()) return;
    this.write(() => {
      db.exec("INSERT INTO meta VALUES ('evidence:legacy-rejections', '1')");
      const legacy = db.query<{ key: string }, []>(`SELECT DISTINCT j.value AS key FROM meta m,
        json_each(m.value, '$.rejected') j WHERE m.key IN ('attn_model','triage_policy') AND json_valid(m.value)`).all();
      const existing = this.rejections();
      for (const { key } of legacy) if (!existing.has(key)) this.forget(key, true);
    });
  }

  private loadRejections() {
    this.rejected.clear();
    for (const r of this.db.query<TableRow<'evidence_rejection'>, []>('SELECT * FROM evidence_rejection').all()) this.rejected.set(r.key, r.at);
    this.rejectedLoaded = true;
  }

  private rejections(): Map<string, number> {
    if (!this.available) return this.rejected;
    if (this.db.inTransaction) {
      const live = new Map<string, number>();
      for (const r of this.db.query<TableRow<'evidence_rejection'>, []>('SELECT * FROM evidence_rejection').all()) live.set(r.key, r.at);
      return live;
    }
    if (!this.rejectedLoaded) this.loadRejections();
    return this.rejected;
  }

  private write(fn: () => void) {
    try {
      this.db.transaction(fn)();
    } catch (e) {
      if ((e as { code?: string }).code !== 'SQLITE_READONLY') throw e;
      this.readonlySnapshot = true;
    }
  }

  isRejected(kind: Kind, id: string) {
    return (['worth', 'urgency', 'timing'] as const).some((aspect) =>
      this.rejection({ subject_kind: kind, subject_id: id, aspect, ambient: 1, source_key: '' }) != null);
  }

  private personExclusions(id: string) {
    return [...this.rejections()].filter(([key]) => {
      const name = key.slice(key.indexOf('|') + 1);
      return name === `author:${id}` || name === `person:${id}`;
    });
  }

  removePersonExclusions(id: string) {
    for (const [key] of this.personExclusions(id)) this.forget(key, false);
  }

  /** Called inside the people transaction, after moving identities. On a split keep a Forget on
   * both people, but move observations only with the identity that actually spoke. */
  movePerson(from: string, to: string, split = false) {
    if (from === to || !this.available) return;
    const db = this.db;
    const now = Date.now();
    let moved = false;
    const hasSender = !split && !!db.query("SELECT 1 FROM evidence WHERE subject_kind = 'sender' AND subject_id = ? LIMIT 1").get(from);
    for (const [key, at] of this.personExclusions(from)) {
      this.forget(key.slice(0, -from.length) + to, true, at);
      if (!split && !hasSender) this.forget(key, false);
    }
    const belongs = (id: string | null, cid: string | null) => !split ||
      (id ? messageContext(db, id)?.person === to : !!cid && !!db.query(`SELECT 1 FROM conversation c
        JOIN participant p ON p.conversation_id = c.id JOIN identity i ON i.id = p.identity_id
        WHERE c.shape = 'direct' AND c.id = ? AND COALESCE(i.person_id, i.id) = ?`).get(cid, to));
    for (const row of db.query<TableRow<'attn_answer'>, [string]>('SELECT * FROM attn_answer WHERE author = ?').all(from)) {
      if (belongs(row.message_id, row.conversation_id)) db.query('UPDATE attn_answer SET author = ? WHERE id = ?').run(to, row.id);
    }
    for (const row of db.query<TableRow<'session_feedback'>, [string]>('SELECT * FROM session_feedback WHERE person_key = ?').all(from)) {
      const id = row.message_id ?? db.query<{ message_id: string }, [string]>(
        'SELECT message_id FROM evidence WHERE source_key = ? LIMIT 1').get('session:' + row.id)?.message_id;
      if (!belongs(id ?? null, row.conversation_id)) continue;
      db.query('UPDATE session_feedback SET person_key = ?, message_id = ? WHERE id = ?').run(to, id ?? null, row.id);
      this.replace('session', row.id, now);
      moved = true;
    }
    const move = db.query('UPDATE OR REPLACE evidence SET subject_id = ?, revoked_at = ? WHERE id = ?');
    for (const row of db.query<Row, [string]>("SELECT * FROM evidence WHERE subject_kind = 'person' AND subject_id = ? AND withdrawn = 0").all(from)) {
      if (!belongs(row.message_id, null)) continue;
      const revoked = this.rejection({ ...row, subject_id: to }) ?? (row.expires_at != null && row.expires_at <= now ? row.expires_at : null);
      move.run(to, revoked, row.id);
      moved = true;
    }
    if (moved) this.invalidate();
  }

  eraseTopics(idsJson: string) {
    if (!this.available) return;
    this.db.query(`DELETE FROM evidence WHERE subject_kind = 'topic'
      AND message_id IN (SELECT value FROM json_each(?))`).run(idsJson);
    this.invalidate();
  }

  clearOutcomes() {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM evidence_pending WHERE kind = 'outcome'; DELETE FROM evidence WHERE source_key GLOB 'outcome:*'");
    })();
    this.invalidate();
  }

  invalidate() {
    this.topics = undefined;
    this.cache.clear();
    this.corrections.clear();
    this.revision++;
  }

  private rejection(r: Target) {
    for (const [key, at] of this.rejections()) if (matches(key, r)) return at;
    return null;
  }

  /** A mark can be the write-through copy of a Why answer. Reconcile both in the same transaction. */
  private replace(kind: string, id: string, now: number) {
    const db = this.db;
    const obs = project(db, kind, id);
    const key = `${kind}:${id}`;
    if (kind === 'outcome') {
      // An attempt can be removed or corrected, changing the order of the outcomes.
      db.query("DELETE FROM evidence WHERE message_id = ? AND source_key GLOB 'outcome:*'").run(id);
    } else {
      db.query('UPDATE evidence SET withdrawn = 1, revoked_at = COALESCE(revoked_at, ?) WHERE source_key = ? AND withdrawn = 0').run(now, key);
    }
    if (!obs) return;
    const put = db.query(`INSERT INTO evidence
      (at, subject_kind, subject_id, aspect, value, weight, source, message_id, source_key, ambient, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key, subject_kind, subject_id, aspect, ambient) DO UPDATE SET
        at = excluded.at, value = excluded.value, weight = excluded.weight, source = excluded.source,
        message_id = excluded.message_id, expires_at = excluded.expires_at, revoked_at = excluded.revoked_at, withdrawn = 0`);
    for (const x of obs.rows) {
      const source_key = kind === 'outcome' ? `outcome:${x.source}:${id}` : key;
      const row = { subject_kind: x.kind, subject_id: x.id, aspect: x.aspect, ambient: Number(!!x.ambient), source_key };
      const revoked = this.rejection(row) ?? (obs.expires != null && obs.expires <= now ? obs.expires : null);
      put.run(x.at ?? obs.at, x.kind, x.id, x.aspect, x.value, x.weight, x.source ?? obs.source, obs.message ?? null, source_key, row.ambient, x.expires ?? obs.expires ?? null, revoked);
    }
    if (kind === 'answer' && obs.message) this.replace('mark', obs.message, now);
  }

  /** Triggers also run in the previous release. Never advance the queue past an incomplete write. */
  sync(now = Date.now(), limit = this.loading ? 256 : -1) {
    const db = this.db;
    if (!this.available || this.readonlySnapshot) return 0;
    // A rollback can leave many old jobs. A live edit moves its id to the front of that queue.
    const pending = db.query<TableRow<'evidence_pending'>, [number]>('SELECT * FROM evidence_pending ORDER BY rowid DESC LIMIT ?').all(limit);
    if (!pending.length) return 0;
    this.write(() => {
      for (const { kind, id } of pending) {
        this.replace(kind, id, now);
        db.query('DELETE FROM evidence_pending WHERE kind = ? AND id = ?').run(kind, id);
      }
    });
    if (this.readonlySnapshot) return 0;
    this.invalidate();
    return pending.length;
  }

  /** Keyset pages on existing time indexes, no open cursor across event loop turns. The completion
   * marker is per source so mail can install later. A crash can safely repeat an incomplete pass. */
  *backfill(now: number): Generator<number> {
    const db = this.db;
    while (this.sync(now, 64)) yield 64;
    if (!this.available || this.readonlySnapshot) return;
    const sources = [
      ['answer', 'attn_answer', 'id', 'at', '1'],
      ['session', 'session_feedback', 'id', 'rated_at', 'rated_at IS NOT NULL'],
      ['mark', 'triage', 'message_id', 'marked_at', 'marked_at IS NOT NULL'],
      ['mark', 'triage', 'message_id', 'COALESCE(feedback_at, 0)', 'feedback IS NOT NULL'],
      ['mark', 'notice', 'id', 'marked_at', 'marked_at IS NOT NULL'],
      ['mark', 'mail_triage', 'message_id', 'COALESCE(feedback_at, created_at, 0)', 'feedback IS NOT NULL OR alert_mark IS NOT NULL'],
      ['outcome', 'notification', 'message_id', 'sent_at', `message_id IS NOT NULL AND
        (tapped_at IS NOT NULL OR dismissed_at IS NOT NULL OR replied_at IS NOT NULL OR visible_at IS NOT NULL)`],
    ];
    for (const [kind, table, col, time, where] of sources) {
      const marker = `evidence:${table}:${time}`;
      if (db.query('SELECT 1 FROM meta WHERE key = ?').get(marker) || !db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)) continue;
      const cursor = table === 'notice' ? 'id' : 'rowid';
      let at = Number.MAX_SAFE_INTEGER, rid: string | number = table === 'notice' ? '\uffff' : at;
      const page = db.query<{ id: string; at: number; rid: number | string }, [number, number | string]>(
        `SELECT ${col} AS id, ${time} AS at, ${cursor} AS rid FROM ${table}
         WHERE (${where}) AND (${time}, ${cursor}) < (?, ?) ORDER BY ${time} DESC, ${cursor} DESC LIMIT 64`);
      for (;;) {
        const batch = page.all(at, rid);
        if (!batch.length) break;
        this.write(() => {
          for (const id of new Set(batch.map((r) => r.id))) this.replace(kind, id, now);
        });
        if (this.readonlySnapshot) return;
        this.invalidate();
        ({ at, rid } = batch[batch.length - 1]);
        yield batch.length;
      }
      this.write(() => { db.query("INSERT OR IGNORE INTO meta(key, value) VALUES (?, '1')").run(marker); });
      if (this.readonlySnapshot) return;
    }
    while (this.sync(now, 64)) yield 64;
  }

  start(now = Date.now()) {
    if (this.loading) {
      // A source (in particular mail) can be installed while the initial pass is running.
      this.rescan = true;
      return this.loading;
    }
    const load = async () => {
      do {
        this.rescan = false;
        await sliced('preferences.backfill', this.backfill(now), { budgetMs: 6, yieldAfterRows: 128 });
      } while (this.rescan);
    };
    return this.loading = load().finally(() => { this.loading = undefined; });
  }

  /** Forget is synchronous. Re-enabling one key must respect overlapping bans and withdrawn answers. */
  forget(key: string, rejected: boolean, now = Date.now()) {
    const db = this.db;
    const nested = db.inTransaction;
    db.transaction(() => {
      if (rejected) db.query('INSERT OR REPLACE INTO evidence_rejection VALUES (?, ?)').run(key, now);
      else db.query('DELETE FROM evidence_rejection WHERE key = ?').run(key);
      if (nested) this.rejectedLoaded = false;
      else if (rejected) this.rejected.set(key, now);
      else this.rejected.delete(key);
      const put = db.query('UPDATE evidence SET revoked_at = ? WHERE id = ?');
      const name = key.slice(key.indexOf('|') + 1);
      const id = name.slice(name.indexOf(':') + 1).replace(/&!you$/, '');
      const candidates = db.query<Row, [string, string, string]>(`SELECT * FROM evidence
        WHERE withdrawn = 0 AND (subject_id IN (?, ?) OR source_key = ?)`).all(id, 'moment:' + name, name);
      for (const row of candidates) {
        if (matches(key, row)) put.run(this.rejection(row) ?? (row.expires_at != null && row.expires_at <= now ? row.expires_at : null), row.id);
      }
    })();
    this.invalidate();
  }

  private rows(kind: Kind, id: string) {
    const key = kind + ':' + id;
    let rows = this.cache.get(key);
    if (!rows) {
      rows = this.db.query<Row, [string, string]>('SELECT * FROM evidence WHERE subject_kind = ? AND subject_id = ? AND revoked_at IS NULL').all(kind, id);
      if (this.cache.size >= 2048) this.cache.delete(this.cache.keys().next().value!);
      if (rows.length <= 256) this.cache.set(key, rows);
    }
    return rows;
  }

  private matching(s: Subjects, now: number, desk?: boolean) {
    this.sync(now);
    const matches: Record<Aspect, Row[]> = { worth: [], urgency: [], timing: [] };
    if (!this.available) return matches;
    // Most messages have no rated words. Avoid a query and cache entry for each new word.
    if (s.topics?.length && this.topics === undefined) {
      const words = this.db.query<{ subject_id: string }, []>(`SELECT DISTINCT subject_id FROM evidence
        WHERE revoked_at IS NULL AND subject_kind = 'topic' LIMIT 2049`).all();
      this.topics = words.length > 2048 ? null : new Set(words.map((r) => r.subject_id));
    }
    for (const kind of kinds) {
      const ids = kind === 'topic' ? new Set(s.topics) : s[kind] ? [s[kind]!] : [];
      for (const id of ids) {
        if (kind === 'topic' && this.topics && !this.topics.has(id)) continue;
        for (const r of this.rows(kind, id)) {
          if ((!r.ambient || s.ambient) && this.activeAt(r, now)) matches[r.aspect as Aspect].push(r);
        }
      }
    }
    if (desk != null) {
      for (const r of this.rows('place', 'moment:all')) {
        if (r.aspect === 'timing' && this.activeAt(r, now)) matches.timing.push(r);
      }
    }
    return matches;
  }

  estimate(s: Subjects, now: number, aspect: Aspect = 'worth', prior = { mean: 0, variance: PRIOR_VARIANCE }): Estimate {
    return estimate(this.matching(s, now)[aspect], now, prior);
  }

  forMessage(s: Subjects, desk: boolean, now: number): Preference {
    const rows = this.matching(s, now, desk);
    const timing = estimate(rows.timing, now);
    if (desk) {
      // Desk-specific evidence estimates an additional cost, on top of the general switch cost.
      const extra = estimate(this.available ? this.rows('place', 'moment:desk')
        .filter((r) => r.aspect === 'timing' && this.activeAt(r, now)) : [], now);
      if (extra.effectiveN) {
        timing.mean += extra.mean;
        timing.variance += extra.variance;
        timing.effectiveN += extra.effectiveN;
        timing.top = [...timing.top, ...extra.top].sort((a, b) => b.weight - a.weight).slice(0, 3);
      }
    }
    return { worth: estimate(rows.worth, now), urgency: estimate(rows.urgency, now), timing };
  }

  private activeAt(r: Row, now: number) {
    if (r.at > now || (r.expires_at != null && r.expires_at <= now)) return false;
    // Keep raw outcomes for Undo. A deliberate correction supersedes correlated device reports.
    if (!r.message_id || !passive.has(r.source)) return true;
    let windows = this.corrections.get(r.message_id);
    if (!windows) {
      windows = this.db.query<Pick<Row, 'at' | 'expires_at' | 'aspect'>, [string]>(`SELECT at, expires_at, aspect FROM evidence
        WHERE message_id = ? AND revoked_at IS NULL AND (source_key GLOB 'answer:*' OR source_key GLOB 'mark:*')`).all(r.message_id);
      if (this.corrections.size >= 2048) this.corrections.delete(this.corrections.keys().next().value!);
      this.corrections.set(r.message_id, windows);
    }
    return !windows.some((x) => x.aspect === r.aspect && x.at <= now && (x.expires_at == null || x.expires_at > now));
  }

  active(now: number) {
    this.sync(now);
    if (!this.available) return [];
    const active = this.db.query<Row, [number]>(`SELECT * FROM evidence
      WHERE revoked_at IS NULL AND at <= ?1 AND (expires_at IS NULL OR expires_at > ?1)`).all(now);
    const explicit = new Set(active.filter((r) => r.source_key?.startsWith('answer:') || r.source_key?.startsWith('mark:'))
      .map((r) => `${r.aspect}:${r.message_id}`));
    return active.filter((r) => !r.message_id || !passive.has(r.source) || !explicit.has(`${r.aspect}:${r.message_id}`));
  }

  private senderLabel(r: Row, n: Namer | null) {
    const id = r.subject_id;
    const identity = this.db.query<{ name: string }, [string]>(
      'SELECT COALESCE(display_name, native_id) AS name FROM identity WHERE id = ?').get(id);
    if (identity?.name) return identity.name;
    if (r.message_id?.startsWith('mml_')) {
      const address = messageContext(this.db, r.message_id)?.address;
      if (address) return address;
    }
    const domain = URL.canParse(id) ? new URL(id).hostname : null;
    if (domain) return domain;
    if (id.includes('@')) return id;
    const name = n?.person(id);
    if (name && name.toLowerCase() !== 'someone') return name;
    return id.startsWith('notice:') ? id.slice(7) : id.startsWith('idn_') ? 'This sender' : id;
  }

  learned(n: Namer | null, now: number) {
    const groups = new Map<string, Row[]>();
    for (const row of this.active(now)) {
      const key = head[row.aspect as Aspect] + '|' + feature(row);
      let group = groups.get(key);
      if (!group) groups.set(key, group = []);
      group.push(row);
    }
    return [...groups].map(([key, rows]) => {
      const r = rows[0], by = estimate(rows, now).mean;
      const id = r.subject_id;
      const label = id === 'moment:desk' ? 'At a computer' : id === 'moment:all' ? 'Any sound'
        : r.subject_kind === 'sender' ? this.senderLabel(r, n)
        : r.subject_kind === 'place' ? (id.startsWith('ntg_') ? n?.conversation(id) : n?.space(id)) || 'This place'
        : n ? describe(feature(r), n) : feature(r);
      const how = r.aspect === 'worth' ? by > 0 ? 'matters more' : 'matters less' :
        r.aspect === 'urgency' ? by > 0 ? 'can wait less' : 'can wait longer' : by > 0 ? 'interrupt less' : 'interrupt more';
      return { key, text: `${label}: ${how}`, by };
    }).filter((r) => Math.abs(r.by) >= 0.1).sort((a, b) => Math.abs(b.by) - Math.abs(a.by)).slice(0, 12);
  }
}

function estimate(rows: Row[], now: number, prior = { mean: 0, variance: PRIOR_VARIANCE }): Estimate {
  let precision = 1 / prior.variance, sum = prior.mean * precision;
  // A thousand swipes still have less precision than a single deliberate answer.
  let implicit = 0;
  for (const r of rows) if (passive.has(r.source)) implicit += r.weight * decay(r.at, now);
  const groups = new Map<string, Estimate['top'][number]>();
  // A direction is a bound, not a request to undo a stronger correction already made.
  // Replay in observation order so decay, Forget and merging subjects all use the same bounds.
  for (const r of rows.sort((a, b) => a.at - b.at || a.id - b.id)) {
    const weight = r.weight * decay(r.at, now) / (passive.has(r.source) ? Math.max(1, implicit) : 1);
    const directional = r.source_key?.startsWith('answer:') || r.source_key?.startsWith('mark:');
    const value = !directional || !r.value ? r.value :
      r.value < 0 ? Math.min(r.value, sum / precision) : Math.max(r.value, sum / precision);
    sum += value * weight;
    precision += weight;
    const key = JSON.stringify([r.subject_kind, r.subject_id, r.source]);
    const group = groups.get(key);
    if (group) {
      group.value += (value - group.value) * weight / (group.weight + weight);
      group.weight += weight;
    } else groups.set(key, { kind: r.subject_kind, id: r.subject_id, source: r.source, weight, value });
  }
  const top = [...groups.values()].sort((a, b) => b.weight - a.weight);
  return { mean: sum / precision, variance: 1 / precision, effectiveN: (precision - 1 / prior.variance) / 4, top: top.slice(0, 3) };
}
