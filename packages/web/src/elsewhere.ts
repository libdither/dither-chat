/**
 * Unified elsewhere logic (docs/chats.md "Elsewhere", ui/Elsewhere.tsx): groups multi-party activity (chat groups,
 * channels, multi-person email threads and public feed posts) across an inter-DM gap into whisper hairline quotes
 * (at most one awaiting reply plus any explicitly pinned places) and one quiet, switchable rollup (by group or by
 * natural time chapter). Pure, so tests can import it.
 */
import type * as P from '@dither-chat/protocol';
import { bareSubject } from '@dither-chat/protocol';
import { sameDay } from './format.ts';
import type { ElsewhereRow } from './mail/elsewhere.ts';

const DAY = 86_400_000;
const TIER_RANK: Record<P.ElsewhereTier, number> = { relevant: 1, active: 2, all: 3 };

let shortDateFmt: Intl.DateTimeFormat | undefined;
let weekdayFmt: Intl.DateTimeFormat | undefined;

const shortDate = (ts: number) =>
  (shortDateFmt ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })).format(ts);

const weekdayName = (ts: number) =>
  (weekdayFmt ??= new Intl.DateTimeFormat(undefined, { weekday: 'long' })).format(ts);

const startOfLocalDay = (ts: number) => {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** One place's messages of theirs in one gap of the DM timeline. */
export interface PlaceRun {
  place: string;
  placeKind: P.ElsewhereView['placeKind'];
  items: P.ElsewhereView[];
  /** Newest message in this gap, plus whether any message in the gap awaits you (for rung rules). */
  row: ElsewhereRow;
  /** Highest relevance score in this run (0..1). */
  relevance: number;
  /** Best (lowest) relevance tier in this run ('relevant' | 'active' | 'all'). */
  tier: P.ElsewhereTier;
  /** Any item directly replied to / mentioned you, or continued your exchange. */
  toYou: boolean;
}

/** One natural time chapter in the switchable "By time" rollup view. */
export interface TimeBucket {
  key: string;
  label: string;
  items: P.ElsewhereView[];
  /** Unique places in this chapter (used for summaries and preloading). */
  runs: PlaceRun[];
  /** Chronological place clusters: messages from the same place around the same time grouped together. */
  clusters: PlaceRun[];
}

/** Max gap between two messages in the same place to fold into one chronological cluster in "By time". */
export const TIME_CLUSTER_GAP_MS = 2 * 3_600_000;

type TranscriptEntry =
  | { kind: 'theirs'; item: P.ElsewhereView }
  | { kind: 'context'; message: P.MessageView };

/** Unique grouping key per place+kind so voice time and text messages in the same voice channel stay distinct. */
export function placeRunKey(e: Pick<P.ElsewhereView, 'place' | 'placeKind'>): string {
  return e.placeKind === 'voice' ? `voice:${e.place}` : e.place;
}

/** Voice duration as "12 min", "1 h 20 min", "12 h" (matching Profile's Voice card). */
export function voiceDuration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m - h * 60;
  return r && h < 10 ? `${h} h ${r} min` : `${h} h`;
}

/** Total duration (ms) across voice items in a list. */
export function voiceTotalMs(items: Pick<P.ElsewhereView, 'placeKind' | 'voiceFrom' | 'voiceTo' | 'ts'>[]): number {
  let sum = 0;
  for (const e of items) {
    if (e.placeKind !== 'voice') continue;
    sum += Math.max(0, (e.voiceTo ?? e.ts) - (e.voiceFrom ?? e.ts));
  }
  return sum;
}

/** Display title for an elsewhere item: strips Re:/Fwd: from email subjects. */
export function elsewhereTitle(e: Pick<P.ElsewhereView, 'placeKind' | 'title'>): string {
  if (e.placeKind === 'mail-thread') return bareSubject(e.title) || '(no subject)';
  if (e.placeKind === 'voice') return (e.title || 'Voice channel').replace(/^#/, '');
  return e.title || 'Group';
}

function toPlaceRun(place: string, xs: P.ElsewhereView[]): PlaceRun {
  xs.sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
  const latest = xs[xs.length - 1];
  let relevance = 0;
  let tier: P.ElsewhereTier = 'all';
  for (const x of xs) {
    const r = x.relevance ?? (x.awaits ? 1 : 0.5);
    if (r > relevance) relevance = r;
    const t = x.tier ?? 'relevant';
    if (TIER_RANK[t] < TIER_RANK[tier]) tier = t;
  }
  return {
    place,
    placeKind: latest.placeKind,
    items: xs,
    row: { place, e: latest, ts: latest.ts, waits: xs.some((x) => x.awaits) },
    relevance,
    tier,
    toYou: xs.some((x) => x.why === 'reply' || x.why === 'mention' || x.why === 'continuation'),
  };
}

/** Gather one gap's items by place (keeping voice stretches separate from text in the same channel), oldest first. */
export function placeRuns(items: P.ElsewhereView[]): PlaceRun[] {
  const by = new Map<string, P.ElsewhereView[]>();
  for (const e of items) {
    const k = placeRunKey(e);
    const list = by.get(k);
    if (list) list.push(e);
    else by.set(k, [e]);
  }
  return [...by.values()]
    .map((xs) => toPlaceRun(xs[0].place, xs))
    .sort((a, b) => a.row.ts - b.row.ts || (a.row.e.messageId < b.row.e.messageId ? -1 : 1));
}

/**
 * Group chronological items into per-place bursts: items from the same place (and kind) within `gapMs` of that place's
 * previous item fold into one `PlaceRun` (even if another place interleaves nearby), ordered oldest first by each
 * cluster's newest item.
 */
export function timePlaceRuns(items: P.ElsewhereView[], gapMs = TIME_CLUSTER_GAP_MS): PlaceRun[] {
  if (!items.length) return [];
  const sorted = [...items].sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
  const active = new Map<string, P.ElsewhereView[]>();
  const groups: P.ElsewhereView[][] = [];
  for (const e of sorted) {
    const k = placeRunKey(e);
    const cur = active.get(k);
    const start = e.placeKind === 'voice' ? (e.voiceFrom ?? e.ts) : e.ts;
    if (cur && start - cur[cur.length - 1].ts <= gapMs) {
      cur.push(e);
    } else {
      const next = [e];
      groups.push(next);
      active.set(k, next);
    }
  }
  return groups
    .map((xs) => toPlaceRun(xs[0].place, xs))
    .sort((a, b) => a.row.ts - b.row.ts || (a.row.e.messageId < b.row.e.messageId ? -1 : 1));
}

/** The highlighted message for a place run: awaiting message if any, else newest. */
export function focusItem(r: PlaceRun): P.ElsewhereView {
  return [...r.items].reverse().find((x) => x.awaits) ?? r.row.e;
}

/**
 * Split visible runs in a gap into quiet whisper hairline quotes (pinned `'open'` places plus at most one newest
 * awaiting relevant place unless manually `'closed'`) and the switchable rollup of everything else in the gap.
 */
export function splitWhisper(
  runs: PlaceRun[],
  rungOf: (r: PlaceRun) => P.Rung | undefined,
): { whispers: PlaceRun[]; rollupItems: P.ElsewhereView[]; rollupRuns: PlaceRun[]; primaryRuns: PlaceRun[]; quieterRuns: PlaceRun[] } {
  const pinned = runs.filter((r) => rungOf(r) === 'open');
  const pinnedSet = new Set(pinned);
  // Pick at most one newest awaiting relevant run that wasn't explicitly folded to 'closed'.
  const awaiting = [...runs]
    .reverse()
    .find((r) => !pinnedSet.has(r) && r.row.waits && r.tier === 'relevant' && rungOf(r) !== 'closed');
  const whisperSet = new Set(awaiting ? [...pinned, awaiting] : pinned);
  const whispers = runs.filter((r) => whisperSet.has(r));

  // A whispered place unfolds into all of its messages in the gap, so exclude the whole place from the rollup.
  const rollupItems = runs
    .filter((r) => !whisperSet.has(r))
    .flatMap((r) => r.items)
    .sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));

  // Rank rollup runs by waiting -> tier -> relevance -> recency.
  const rollupRuns = placeRuns(rollupItems).sort(
    (a, b) => Number(b.row.waits) - Number(a.row.waits) || TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.relevance - a.relevance || b.row.ts - a.row.ts,
  );
  const closer = rollupRuns.filter((r) => r.tier !== 'all');
  const quieter = rollupRuns.filter((r) => r.tier === 'all');
  const primaryRuns = closer.length && quieter.length ? closer : rollupRuns;
  const quieterRuns = closer.length && quieter.length ? quieter : [];

  return { whispers, rollupItems, rollupRuns, primaryRuns, quieterRuns };
}

/** Natural noun for a set of elsewhere items: "email(s)", "post(s)", "session(s)" or "message(s)". */
export function elsewhereNoun(items: Pick<P.ElsewhereView, 'placeKind'>[], count = items.length): string {
  if (items.length > 0 && items.every((e) => e.placeKind === 'mail-thread')) return count === 1 ? 'email' : 'emails';
  if (items.length > 0 && items.every((e) => e.placeKind === 'feed')) return count === 1 ? 'post' : 'posts';
  if (items.length > 0 && items.every((e) => e.placeKind === 'voice')) return count === 1 ? 'session' : 'sessions';
  return count === 1 ? 'message' : 'messages';
}

/** Compact date-span prefix when items cover more than one local calendar day, else empty string. */
export function spanLabel(items: Pick<P.ElsewhereView, 'ts'>[], now = Date.now()): string {
  if (items.length < 2) return '';
  const first = items[0].ts;
  const last = items[items.length - 1].ts;
  if (sameDay(first, last)) return '';
  const dayEdge = (ts: number) => {
    const diff = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / DAY);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return shortDate(ts);
  };
  return `${dayEdge(first)} – ${dayEdge(last)}`;
}

/** Compact summary for a rollup or bucket line (e.g. "2 messages in my flake.lock…, NixOS", "2 h in voice (hangout)" or "3 messages & 1 h in voice in Crew, hangout"). */
export function rollupSummary(items: P.ElsewhereView[], runs: PlaceRun[], now = Date.now(), withSpan = true): string {
  const span = withSpan ? spanLabel(items, now) : '';
  const prefix = span ? `${span} · ` : '';
  const voiceItems = items.filter((e) => e.placeKind === 'voice');
  const nonVoice = voiceItems.length ? items.filter((e) => e.placeKind !== 'voice') : items;
  const placeNames = [...new Set(runs.map((r) => elsewhereTitle(r.row.e)))];

  if (voiceItems.length && !nonVoice.length) {
    const dur = voiceDuration(voiceTotalMs(voiceItems));
    if (placeNames.length <= 3) return `${prefix}${dur} in voice (${placeNames.join(', ')})`;
    return `${prefix}${dur} in voice across ${placeNames.length} channels`;
  }
  if (voiceItems.length) {
    const noun = elsewhereNoun(nonVoice, nonVoice.length);
    const dur = voiceDuration(voiceTotalMs(voiceItems));
    if (placeNames.length <= 3) return `${prefix}${nonVoice.length} ${noun} & ${dur} in voice in ${placeNames.join(', ')}`;
    return `${prefix}${nonVoice.length} ${noun} & ${dur} in voice across ${placeNames.length} places`;
  }
  const count = items.length;
  const noun = elsewhereNoun(items, count);
  if (runs.length <= 3) {
    const names = runs.map((r) => elsewhereTitle(r.row.e));
    return `${prefix}${count} ${noun} in ${names.join(', ')}`;
  }
  return `${prefix}${count} ${noun} across ${runs.length} places`;
}

/**
 * Group a gap's items into natural chronological time chapters ("Nov 12 – 18", "Last week", "This week", "Yesterday",
 * "Today"), oldest first, collapsing multi-week gaps into 2–4 clean chapters instead of one header per day.
 */
export function timeBuckets(items: P.ElsewhereView[], now = Date.now()): TimeBucket[] {
  if (!items.length) return [];
  const todayStart = startOfLocalDay(now);
  const by = new Map<string, { order: number; items: P.ElsewhereView[] }>();
  for (const e of items) {
    const dStart = startOfLocalDay(e.ts);
    const daysAgo = Math.max(0, Math.round((todayStart - dStart) / DAY));
    let key: string;
    let order: number;
    if (daysAgo === 0) {
      key = 'today';
      order = 0;
    } else if (daysAgo === 1) {
      key = 'yesterday';
      order = -1;
    } else if (daysAgo <= 6) {
      key = 'this-week';
      order = -2;
    } else if (daysAgo <= 13) {
      key = 'last-week';
      order = -3;
    } else {
      const week = Math.floor(daysAgo / 7);
      key = `week-${week}`;
      order = -week - 2;
    }
    const had = by.get(key);
    if (had) had.items.push(e);
    else by.set(key, { order, items: [e] });
  }
  return [...by.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([key, g]) => {
      const xs = g.items.sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
      let label: string;
      if (key === 'today') label = 'Today';
      else if (key === 'yesterday') label = 'Yesterday';
      else if (key === 'this-week') label = sameDay(xs[0].ts, xs[xs.length - 1].ts) ? weekdayName(xs[0].ts) : 'This week';
      else if (key === 'last-week') label = 'Last week';
      else label = sameDay(xs[0].ts, xs[xs.length - 1].ts) ? shortDate(xs[0].ts) : `${shortDate(xs[0].ts)} – ${shortDate(xs[xs.length - 1].ts)}`;
      return { key, label, items: xs, runs: placeRuns(xs), clusters: timePlaceRuns(xs) };
    });
}

const CONTEXT_LEAD_MS = 2 * 3_600_000;
const CONTEXT_GAP_MS = 4 * 3_600_000;

/**
 * Interleave concise conversational context from other participants (loaded from the preloaded group/thread timeline)
 * around a person's own `items` (oldest first):
 * - At most 1 immediately preceding message from someone else within 2h before `items[0]` (preferring the message
 *   replied to, else the closest prior message after `afterTs`).
 * - At most `maxBetween` (default 2) messages from others between any two consecutive items when close in time, so
 *   noisy channels stay concise while real back-and-forth exchanges read naturally.
 */
export function transcriptWithContext(
  items: P.ElsewhereView[],
  timeline: P.MessageView[] | undefined,
  o: { afterTs?: number; beforeWindowMs?: number; maxBetween?: number; excludeIds?: ReadonlySet<string> } = {},
): TranscriptEntry[] {
  if (!items.length) return [];
  if (!timeline?.length) return items.map((item) => ({ kind: 'theirs', item }));

  const ownIds = new Set(items.map((x) => x.messageId));
  const byId = new Map<string, P.MessageView>();
  for (const m of timeline) byId.set(m.id, m);

  const others = timeline.filter(
    (m) =>
      !ownIds.has(m.id) &&
      !o.excludeIds?.has(m.id) &&
      !m.deleted &&
      m.kind !== 'system' &&
      !!(m.body || '').trim(),
  );
  if (!others.length) return items.map((item) => ({ kind: 'theirs', item }));

  const leadMs = o.beforeWindowMs ?? CONTEXT_LEAD_MS;
  const maxBetween = o.maxBetween ?? 2;
  const afterTs = o.afterTs ?? -Infinity;
  const out: TranscriptEntry[] = [];
  const used = new Set<string>();

  // 1. Optional lead-in context right before items[0] (e.g. your question they answered).
  const first = items[0];
  const firstMsg = byId.get(first.messageId);
  const replyLead = firstMsg?.replyToId ? others.find((m) => m.id === firstMsg.replyToId && m.ts > afterTs && m.ts < first.ts) : undefined;
  const nearLead =
    replyLead ??
    others
      .filter((m) => m.ts > afterTs && m.ts >= first.ts - leadMs && m.ts < first.ts)
      .at(-1);
  if (nearLead) {
    out.push({ kind: 'context', message: nearLead });
    used.add(nearLead.id);
  }

  // 2. Each of the person's items, plus concise surrounding messages from others in between.
  for (let i = 0; i < items.length; i++) {
    const cur = items[i];
    out.push({ kind: 'theirs', item: cur });
    const next = items[i + 1];
    if (!next) continue;
    const between = others.filter(
      (m) =>
        !used.has(m.id) &&
        m.ts > cur.ts &&
        m.ts < next.ts &&
        (m.ts - cur.ts <= CONTEXT_GAP_MS || next.ts - m.ts <= CONTEXT_GAP_MS),
    );
    if (!between.length) continue;
    let picked: P.MessageView[];
    if (between.length <= maxBetween) {
      picked = between;
    } else {
      const nextReplyId = byId.get(next.messageId)?.replyToId;
      const replied = nextReplyId ? between.find((m) => m.id === nextReplyId) : undefined;
      if (replied) {
        const companion = between[0].id !== replied.id ? between[0] : between.at(-1)!;
        picked = companion.id === replied.id ? [replied] : [replied, companion].sort((a, b) => a.ts - b.ts);
      } else {
        picked = [between[0], between[between.length - 1]];
      }
    }
    for (const m of picked) {
      out.push({ kind: 'context', message: m });
      used.add(m.id);
    }
  }
  return out;
}
