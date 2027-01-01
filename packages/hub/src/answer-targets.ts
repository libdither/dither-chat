/** Shared interpretation of each correction, including its scope and subsequent Why answer. */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { CAL_ANSWERS, NOTIFICATION_LEVELS } from '@dither-chat/protocol';
import type { AttnExample } from './loudness.ts';

type Row = Record<string, any>;

/** Answers also written through as legacy marks. Other answers can coexist with independent marks. */
export const MIRRORS_MARK = `a.source != 'mark' AND (
  a.answer IN ('louder', 'quieter', 'sooner', 'could_wait', 'shouldnt')
  OR (a.source = 'notification' AND a.answer IN ('sound', 'regular', 'silent', 'inbox'))
  OR (a.source = 'feed' AND ((a.sounded = 1 AND a.answer != 'sound') OR (a.sounded = 0 AND a.answer = 'sound')))
)`;

export const PLAIN_DIRECTION = `scope IS NULL AND reason IS NULL
  AND ((source = 'sheet' AND answer IN ('louder', 'quieter', 'sooner', 'could_wait'))
    OR (source = 'notification' AND answer IN ('louder', 'quieter', 'worth', 'could_wait', 'sooner', 'sound', 'regular', 'silent', 'inbox')))`;

/** A partial independent mark replaces the whole direction owned by a plain correction.
 * Leave independently set fields alone when there is no outgoing answer. */
export function replaceDirection(db: Database, id: string, marks: P.TriageMarks): P.TriageMarks {
  if (marks.alert !== undefined && marks.less !== undefined) return marks;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'attn_answer'").get()) return marks;
  const previous = db.query<Row, [string]>(`SELECT source, answer FROM attn_answer WHERE message_id = ? AND ${PLAIN_DIRECTION}
    ORDER BY at DESC, rowid DESC LIMIT 1`).get(id);
  if (!previous) return marks;
  if (marks.alert !== undefined || marks.less || (marks.less === false && previous.source === 'sheet' && previous.answer === 'quieter')) {
    return { alert: null, less: false, ...marks };
  }
  return marks;
}

/** Target log-cost offsets for L2-shrunk moment fitting (loudness.ts MOMENT_LAMBDA = 1.5). */
const MOMENT_NUDGE = 0.45;
const MOMENT_STEP = 1.0;

const QUIETER_WAIT: Record<string, AttnExample['wait']> = { '10min': [0, 1, undefined], hour: [0, 0, 1], tonight: [0, 0, 0], never: [0, 0, 0] };
const LOUDER_WAIT: Record<string, AttnExample['wait']> = { now: [1, 1, 1], within_hour: [0, 1, 1], today: [0, 0, 1] };

/** One answer (and its why) as what it teaches, each part at the scope it names. */
export function routed(a: Row, base: AttnExample, weight: number): AttnExample[] {
  const keys = base.moment?.keys ?? [];
  const e = (x: Partial<AttnExample>): AttnExample => ({ ...base, moment: undefined, ...x, weight, at: a.at });
  const scope = a.scope === 'chat' ? 'conv' : a.scope === 'person' ? 'author' : undefined;
  if (a.source === 'feed' && (CAL_ANSWERS as readonly string[]).includes(a.answer)) return feedRouted(a, base, e, keys);
  if (a.source === 'notification' && isLevel(a.answer)) {
    // Moving a row down teaches timing only. Inbox still means it was worth listing.
    const down = levelDown(a);
    const ambient = !['direct', 'mail', 'notice'].includes(base.facts.shape) && !base.facts.mention && !base.facts.reply;
    return [e({ wait: LEVEL_WAIT[a.answer], ...(!down ? { want: 1 } : ambient ? { only: 'conv_ambient' } : {}) })];
  }
  if (a.source === 'vote') {
    // A wrong sound is a timing correction. A quiet group post shouldn't suppress direct replies by its author.
    if (a.band === 'sound' && a.answer === 'show') return [e({ wait: FEED_WAIT.show })];
    if ((a.answer === 'inbox' || a.answer === 'less') && !['direct', 'mail', 'notice'].includes(base.facts.shape) && !base.facts.mention && !base.facts.reply) {
      return [e({ wait: FEED_WAIT.inbox, only: 'conv_ambient', ...(a.answer === 'less' ? { want: 0 } : {}) })];
    }
    return markRouted(a.answer, e);
  }
  if (a.source === 'mark') return markRouted(a.answer, e);
  const reason = a.reason as P.WhyReason | null;
  if (reason) {
    switch (reason) {
      case 'could_wait':
        return [e({ wait: QUIETER_WAIT[a.wait] ?? [undefined, 0, undefined], ...(a.wait === 'never' ? { want: 0 } : {}), moment: { keys, by: MOMENT_NUDGE } })];
      case 'time_sensitive':
        return [e({ wait: LOUDER_WAIT[a.wait] ?? [undefined, 1, 1] })];
      case 'not_chat':
      case 'chat_matters':
        return [e({ want: reason === 'chat_matters' ? 1 : 0, only: 'conv' })];
      case 'not_person':
      case 'person_matters':
        return [e({ want: reason === 'person_matters' ? 1 : 0, owed: reason === 'person_matters' ? 1 : 0, only: 'author' })];
      case 'not_topic':
      case 'topic_matters':
        return base.words.length ? [e({ want: reason === 'topic_matters' ? 1 : 0, only: 'words' })] : [];
      case 'bad_moment':
      case 'was_free':
        return keys.length ? [e({ moment: { keys, by: reason === 'bad_moment' ? MOMENT_STEP : -MOMENT_STEP } })] : [];
      case 'seen':
        return [];
    }
  }
  switch (a.answer as P.AttnAnswer) {
    case 'worth':
      return [e({ want: 1, wait: [undefined, 1, 1] })];
    case 'could_wait':
      return [e({ wait: [undefined, 0, undefined], moment: { keys, by: MOMENT_NUDGE } })];
    case 'shouldnt':
      return [e({ want: 0 })];
    case 'sooner':
      return [e({ want: 1, wait: [1, 1, 1], moment: { keys, by: -MOMENT_NUDGE } })];
    case 'louder':
      return [e({ want: 1, wait: [undefined, 1, 1], ...(scope ? { only: scope } : {}), ...(scope === 'author' ? { owed: 1 } : {}) })];
    case 'quieter': {
      // Unaddressed group/channel chatter scopes to conv:<id>&!you so mentions, replies, and sender DMs stay untouched,
      // and on silent Show pushes lowers the 6-hour wait cut rather than crushing urgent breakthroughs.
      const ambientGroup = !['direct', 'mail', 'notice'].includes(base.facts.shape) && !base.facts.mention && !base.facts.reply;
      if (ambientGroup && !scope) {
        const sounded = !!a.sounded || a.band === 'sound';
        return [e({ want: 0, wait: sounded ? [undefined, 0, undefined] : [undefined, undefined, 0], only: 'conv_ambient' })];
      }
      return [e({ want: 0, wait: [undefined, 0, undefined], ...(scope ? { only: scope } : {}), ...(scope === 'author' ? { owed: 0 } : {}) })];
    }
    default:
      return [];
  }
}

/** The answers' order, quietest first: which way a feed answer said it should have gone. */
const RANK: Record<P.CalAnswer, number> = { inbox: 0, show: 1, sound: 2 };
const LEVEL_WAIT: Record<P.NotificationLevel, AttnExample['wait']> = {
  sound: [1, 1, 1], regular: [0, 1, 1], silent: [0, 0, 1], inbox: [0, 0, undefined],
};
export const isLevel = (v: string): v is P.NotificationLevel => Object.hasOwn(LEVEL_WAIT, v);
const levelDown = (a: Row) => NOTIFICATION_LEVELS.indexOf(a.answer) > NOTIFICATION_LEVELS.indexOf(a.band);
const asAnswer = (band: unknown): P.CalAnswer => (band === 'sound' ? 'sound' : band === 'show' || band === 'next' ? 'show' : 'inbox');

const NEGATIVE_ANSWERS = new Set(['quieter', 'shouldnt', 'could_wait', 'less', 'alert_wrong']);
const NEGATIVE_REASONS = new Set(['could_wait', 'not_chat', 'not_person', 'not_topic', 'bad_moment']);
const POSITIVE_REASONS = new Set(['time_sensitive', 'person_matters', 'chat_matters', 'topic_matters', 'was_free']);

/** Whether an answer pushes notifications quieter (decays smoothly to 0 with no permanent floor). */
export function isNegativeAnswer(r: Row): boolean {
  if (r.source === 'notification' && isLevel(r.answer)) return levelDown(r);
  if (r.reason === 'seen') return false;
  if (r.reason && POSITIVE_REASONS.has(r.reason)) return false;
  if (r.reason && NEGATIVE_REASONS.has(r.reason)) return true;
  if (r.source === 'feed' && (CAL_ANSWERS as readonly string[]).includes(r.answer)) {
    const ans = r.answer as P.CalAnswer;
    return ans === 'inbox' || RANK[ans] < RANK[asAnswer(r.sounded ? 'sound' : r.band)];
  }
  if (r.source === 'vote') return r.answer === 'less' || r.answer === 'inbox' || (r.band === 'sound' && r.answer === 'show');
  if (r.source === 'mark' && r.answer === 'inbox') return true;
  return NEGATIVE_ANSWERS.has(r.answer);
}

/** What each answer says of how long it can wait: needed within 10 minutes, an hour, the day. */
const FEED_WAIT: Record<P.CalAnswer, AttnExample['wait']> = { sound: [1, 1, 1], show: [0, undefined, 1], inbox: [0, 0, undefined] };

/**
 * A feed answer (Sound / Show / Inbox) as what it teaches: with no parts named, want and can-wait toward it and a
 * sound's cost at that moment a little; with parts named, only those parts.
 */
export function feedRouted(a: Row, base: AttnExample, e: (x: Partial<AttnExample>) => AttnExample, keys: string[]): AttnExample[] {
  const ans = a.answer as P.CalAnswer;
  const gave = asAnswer(a.sounded ? 'sound' : a.band);
  const dir = Math.sign(RANK[ans] - RANK[gave]);
  const y: 0 | 1 = dir > 0 ? 1 : dir < 0 ? 0 : ans === 'inbox' ? 0 : 1;
  let parts: P.CalPart[] = [];
  try {
    parts = a.parts ? (JSON.parse(a.parts) as P.CalPart[]) : [];
  } catch {}
  const nudge = dir && (ans === 'sound' || gave === 'sound') ? { moment: { keys, by: dir > 0 ? -MOMENT_NUDGE : MOMENT_NUDGE } } : {};
  if (!parts.length) return [e({ ...(dir < 0 || ans === 'inbox' ? {} : { want: 1 as const }), wait: FEED_WAIT[ans], ...nudge })];
  const out: AttnExample[] = [];
  for (const p of parts) {
    if (p === 'person') out.push(e({ want: y, owed: y, only: 'author' }));
    if (p === 'chat') out.push(e({ want: y, only: 'conv' }));
    if (p === 'topic' && base.words.length) out.push(e({ want: y, only: 'words' }));
    if (p === 'wait') out.push(e({ wait: FEED_WAIT[ans] }));
    if (p === 'moment' && keys.length && dir) out.push(e({ moment: { keys, by: dir > 0 ? -MOMENT_STEP : MOMENT_STEP } }));
  }
  return out;
}

/**
 * A mark given in place as what it teaches: Should have alerted, a sound (wanted, needed within minutes); Alert was
 * wrong, not a sound (not needed within minutes; want unchanged); Less like this, toward the inbox and unread.
 */
export function markRouted(answer: string, e: (x: Partial<AttnExample>) => AttnExample): AttnExample[] {
  switch (answer) {
    case 'should_alert':
      return [e({ want: 1, wait: [1, 1, 1] })];
    case 'alert_wrong':
      return [e({ wait: [0, undefined, undefined] })];
    case 'less':
      return [e({ want: 0, wait: [0, 0, undefined] })];
    case 'sound':
    case 'show':
      return [e({ want: 1, wait: FEED_WAIT[answer] })];
    case 'inbox':
      return [e({ wait: FEED_WAIT.inbox })];
    default:
      return [];
  }
}
