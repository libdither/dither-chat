/**
 * Their usual day, on a card by a message's time (docs/profile.md "Their time"): the message's time in their time or
 * yours, where their clock comes from, and a bar of the day, hour by hour, of how often they are around then (and,
 * within it, write), each hour with its 80% range, their usual night shaded with its give-or-take, and the message and
 * now marked. Week shows it
 * by weekday. Set time zone opens a world map (ZoneMap.tsx, its own chunk) to keep a zone for them when the guess is
 * wrong. A chunk of its own (TheirTime.tsx).
 */
import { callEndpoint } from '../api.ts';
import type * as P from '@dither-chat/protocol';
import { http, NETWORK_META } from '@dither-chat/protocol';
import { createPortal } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useLayer } from '../phone.ts';
import { db } from '../state.ts';
import { answerLine, ENOUGH_TURNS } from '../theiranswer.ts';
import { clockOffset, forgetClock, myOffset, myZone, wallClock } from '../theirclock.ts';
import { Icon } from './icons.tsx';
import type { DayCard } from './TheirTime.tsx';
import './theirday.css';

const days = new Map<string, { at: number; v: P.TheirDayView }>();
const answers = new Map<string, { at: number; v: P.TheirAnswerView }>();
const KEEP_MS = 5 * 60_000;

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LONG_WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const W = 296;
const mod = (a: number, n: number) => ((a % n) + n) % n;

/** "9 PM", "12 AM": an hour of the day, as this device writes hours. */
const hourLabel = (h: number) => wallClock(Date.UTC(2000, 0, 1, mod(Math.round(h), 24)), 0).replace(':00', '');
/** "1:10 AM" for minutes after midnight. */
const minuteLabel = (m: number) => wallClock(Date.UTC(2000, 0, 1) + mod(Math.round(m), 1440) * 60_000, 0);
const roughly = (min: number) => (min < 55 ? `${Math.round(min / 5) * 5} min` : `${Math.round(min / 30) / 2} h`);
const cityOf = (zone: string) => zone.slice(zone.lastIndexOf('/') + 1).replace(/_/g, ' ');
function utcLabel(min: number): string {
  if (!min) return 'UTC';
  const a = Math.abs(min);
  return `UTC${min < 0 ? '−' : '+'}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
}
const SCHEDULE_LABEL: Record<P.ClockHypothesis['schedule'], string> = {
  early: 'early schedule',
  typical: 'typical schedule',
  late: 'late schedule',
};
let shortDateFmt: Intl.DateTimeFormat | undefined;
const shortDate = (ts: number) => (shortDateFmt ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })).format(ts);

/** What they did, in the words the card counts it in: one, many. */
const KINDS: [P.TheirActivity, string, string][] = [
  ['messages', 'message', 'messages'],
  ['reactions', 'reaction', 'reactions'],
  ['reads', 'read receipt', 'read receipts'],
  ['presence', 'time online or off', 'times online or off'],
  ['statuses', 'status set', 'statuses set'],
  ['votes', 'poll vote', 'poll votes'],
  ['calls', 'call started', 'calls started'],
];
/** "412 messages, 80 reactions and 30 read receipts". */
function countsLine(counts: P.TheirDayView['counts']): string {
  const parts = KINDS.flatMap(([k, one, many]) => (counts[k] ? [`${counts[k]} ${counts[k] === 1 ? one : many}`] : []));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? 'nothing');
}
const total = (counts: P.TheirDayView['counts']) => Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);

/** Where their clock comes from, in a line. */
function sourceLine(c: P.TheirClock | null, frame: P.TheirDayView['frame'], interval?: [number, number]): string {
  if (!c) {
    if (interval && interval[0] < interval[1]) return `Time zone uncertain (${utcLabel(interval[0])} to ${utcLabel(interval[1])}). Shown in your zone.`;
    return 'Time zone unknown. Times are shown in your zone.';
  }
  if (c.source === 'pinned') return `${c.zone}, set by you`;
  if (c.source === 'profile') return `${c.zone}, from their ${NETWORK_META[c.network]?.name ?? c.network} profile`;
  const range = c.low < c.high ? `${utcLabel(c.low)} to ${utcLabel(c.high)}, 75% range` : frame.zone;
  return `Guessed from when they are around (${range}, ${c.days} active days).`;
}

/** Plain description of why the time button turned orange. */
function feedbackLine(fb: P.ClockFeedback, clock: P.TheirClock | null, frame: P.TheirDayView['frame']): string {
  if (fb.kind === 'mismatch') {
    const setName = clock && clock.source !== 'rhythm' ? cityOf(clock.zone) : frame.zone;
    const alt = fb.suggestedOffset !== undefined ? ` — looks closer to ${utcLabel(fb.suggestedOffset)}` : '';
    return `Usually quiet during the day in ${setName}${alt}.`;
  }
  const hrs = Math.abs(fb.shiftHours ?? 0);
  const dir = (fb.shiftHours ?? 0) >= 0 ? 'earlier' : 'later';
  const since = fb.since ? ` since ${shortDate(fb.since)}` : '';
  const why = fb.likelyCause === 'travel' ? 'traveling or moved?' : 'traveling, moved, or sleep shifted?';
  const alt = fb.suggestedOffset !== undefined ? ` Closer to ${utcLabel(fb.suggestedOffset)}.` : '';
  return `Quiet hours shifted ~${hrs} h ${dir}${since} — ${why}${alt}`;
}

export function TheirDay({ card, onClose }: { card: DayCard; onClose: () => void }) {
  const [frame, setFrame] = useState(card.frame);
  const [week, setWeek] = useState(false);
  const [trendOpen, setTrendOpen] = useState(false);
  const [zoneOpen, setZoneOpen] = useState(false);
  const [preview, setPreview] = useState<{ offset: number; schedule: P.ClockHypothesis['schedule'] } | null>(null);
  const [v, setV] = useState(() => days.get(card.identityId)?.v ?? null);
  const [answer, setAnswer] = useState(() => answers.get(card.identityId)?.v ?? null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fetchAnswer = () => {
    const id = card.identityId;
    const k = answers.get(id);
    if (k && Date.now() - k.at < 60_000) return setAnswer(k.v);
    callEndpoint(http.answer, { params: { id } }).then(
      (a) => {
        answers.set(id, { at: Date.now(), v: a });
        if (alive.current) setAnswer(a);
      },
      () => alive.current && setAnswer(null),
    );
  };
  const fetchDay = (force = false) => {
    const id = card.identityId;
    const k = days.get(id);
    if (!force && k && Date.now() - k.at < KEEP_MS) return setV(k.v);
    callEndpoint(http.day, { params: { id }, query: { tz: myZone() } }).then(
      (d) => {
        days.set(id, { at: Date.now(), v: d });
        if (alive.current) {
          setFailed(false);
          setV(d);
        }
      },
      () => {
        if (!alive.current) return;
        if (force) setActionError('Saved, but could not refresh their day.');
        else setFailed(true);
      },
    );
  };
  useLayoutEffect(() => {
    setFrame(card.frame);
    setPreview(null);
    setActionError(null);
    fetchDay();
    fetchAnswer();
  }, [card.identityId, card.ts, card.frame]);

  // Beside the time: below it, or above where the window has no room below, and kept on screen. Placed again when it
  // changes size (the world map comes in a chunk of its own, after the card is drawn).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !card.el.isConnected) return;
    const place = () => {
      // A time drawn again is a new element: this one has left the page, and measures as the window's corner. The
      // card stays where it is.
      if (!card.el.isConnected) return;
      const r = card.el.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      const x = Math.max(8, Math.min(innerWidth - b.width - 8, r.left - 12));
      let y = r.bottom + 6;
      if (y + b.height > innerHeight - 8) y = Math.max(8, Math.min(r.top - b.height - 6, innerHeight - b.height - 8));
      setPos((p) => (p && p.x === x && p.y === y ? p : { x, y }));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [card.el]);

  // A click elsewhere closes it (a click on its time again closes it there, ui/TheirTime.tsx); back and Escape do too.
  useLayoutEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !card.el.contains(t)) onClose();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [card.el]);

  const theirs = !!v?.frame.theirs;
  const shown = theirs ? frame : 'yours';
  const now = Date.now();
  const previewOffset = preview?.offset ?? null;
  // The hours come in the frame the hub chose; drawn in the other (or a previewed hypothesis), they slide by the difference now.
  const baseTarget = v ? (shown === 'theirs' ? v.frame.offsetNow : myOffset(now)) : 0;
  const target = previewOffset ?? baseTarget;
  const shift = v ? (target - (v.frame.theirs ? v.frame.offsetNow : myOffset(now))) / 60 : 0;
  const atOffset = (ts: number) => (previewOffset !== null ? previewOffset : shown === 'theirs' && v?.clock ? (clockOffset(v.clock, ts) ?? baseTarget) : myOffset(ts));
  const minutesAt = (ts: number) => mod(Math.floor((ts + atOffset(ts) * 60_000) / 60_000), 1440);
  const who = previewOffset !== null ? `at ${utcLabel(previewOffset)} (preview)` : shown === 'theirs' ? `for ${card.name}` : 'for you';

  /** Refresh cached clocks and day views for every identity belonging to this person. */
  const forgetPersonClocks = () => {
    const personId = db.identities.get(card.identityId)?.personId;
    const ids = personId ? (db.persons.get(personId)?.identityIds ?? [card.identityId]) : [card.identityId];
    for (const id of new Set([card.identityId, ...ids])) {
      forgetClock(id);
      days.delete(id);
    }
  };

  const setZone = (zone: string | null) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    callEndpoint(http.pinZone, { params: { id: card.identityId }, body: { zone } }).then(
      () => {
        forgetPersonClocks();
        if (!alive.current) return;
        setBusy(false);
        setPreview(null);
        setZoneOpen(false);
        fetchDay(true);
      },
      () => {
        if (!alive.current) return;
        setBusy(false);
        setActionError('Could not save time zone. Try again.');
      },
    );
  };

  const sendFeedback = (action: 'confirm' | 'travel') => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    callEndpoint(http.zoneFeedback, { params: { id: card.identityId }, body: { action } }).then(
      () => {
        forgetPersonClocks();
        if (!alive.current) return;
        setBusy(false);
        fetchDay(true);
      },
      () => {
        if (!alive.current) return;
        setBusy(false);
        setActionError('Could not save response. Try again.');
      },
    );
  };

  const fb = v?.model?.feedback;
  const hyps = v?.model?.hypotheses ?? [];
  const showHyps = hyps.length > 0 && (!v?.clock || v.clock.source === 'rhythm' || !!fb);
  const trend = v?.model?.trend;
  const hasTrend = !!trend && trend.filter((w) => w.quietMid !== null).length >= 3;
  const showTrend = hasTrend && (trendOpen || fb?.kind === 'shift');
  // Estimated UTC quiet midpoint (hours 0..24) from their usual quiet stretch, for ZoneMap's implied-schedule hint.
  const quietUtcMid = v?.quiet
    ? mod((mod(v.quiet.from + mod(v.quiet.to - v.quiet.from, 1440) / 2, 1440) - v.frame.offsetNow) / 60, 24)
    : undefined;

  return createPortal(
    <div
      ref={box}
      class={`their-day ${pos ? 'shown' : ''} ${zoneOpen ? 'zoning' : ''}`}
      data-overlay=""
      role="dialog"
      aria-label={`When ${card.name} is usually around`}
      style={pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : { left: '-9999px', top: '-9999px' }}
    >
      <Layer onClose={onClose} />
      <div class="td-head">
        <div class="td-when">
          <b>{wallClock(card.ts, atOffset(card.ts), true)}</b> <span>{who}</span>
        </div>
        {theirs && (
          <div class="td-frames" role="group" aria-label="Show in">
            <button type="button" class={preview === null && shown === 'theirs' ? 'on' : ''} aria-pressed={preview === null && shown === 'theirs'} onClick={() => (setPreview(null), setFrame('theirs'))}>
              Their time
            </button>
            <button type="button" class={preview === null && shown === 'yours' ? 'on' : ''} aria-pressed={preview === null && shown === 'yours'} onClick={() => (setPreview(null), setFrame('yours'))}>
              Your time
            </button>
          </div>
        )}
      </div>
      {!v ? (
        <div class="td-line">{failed ? 'Could not reach the hub.' : 'Working out their day…'}</div>
      ) : (
        <>
          {card.answer && answer?.waiting != null && answer.turns >= ENOUGH_TURNS && <AnswerPart a={answer} v={v} at={atOffset} who={card.name} />}
          {actionError && (
            <div class="td-err" role="alert">
              {actionError}
            </div>
          )}
          {fb && (
            <div class="td-feedback" role="status">
              <div class="td-fb-text">{feedbackLine(fb, v.clock, v.frame)}</div>
              <div class="td-fb-actions">
                <button type="button" class="td-fb-btn primary" disabled={busy} onClick={() => setZoneOpen(true)}>
                  Change zone
                </button>
                <button type="button" class="td-fb-btn" disabled={busy} onClick={() => sendFeedback('travel')}>
                  Traveling (2 wk)
                </button>
                <button type="button" class="td-fb-btn" disabled={busy} onClick={() => sendFeedback('confirm')}>
                  {v.clock && v.clock.source !== 'rhythm' ? `Still in ${cityOf(v.clock.zone)}` : 'Dismiss'}
                </button>
              </div>
            </div>
          )}
          <div class="td-line">{sourceLine(v.clock, v.frame, v.model?.interval)}</div>
          {showHyps && (
            <div class="td-hyps" role="group" aria-label="Likely time zone and sleep schedule combinations">
              {hyps.slice(0, 3).map((h) => {
                const active = preview?.offset === h.offset && preview?.schedule === h.schedule;
                const pct = Math.round(h.prob * 100);
                return (
                  <button
                    key={`${h.offset}-${h.schedule}`}
                    type="button"
                    aria-pressed={active}
                    class={`td-hyp${active ? ' on' : ''}`}
                    title={`If in ${utcLabel(h.offset)}: quiet around ${minuteLabel(h.quietMid)} (${SCHEDULE_LABEL[h.schedule]}). Click to preview.`}
                    onClick={() => setPreview(active ? null : { offset: h.offset, schedule: h.schedule })}
                  >
                    <span class="td-hyp-name">
                      <b>{utcLabel(h.offset)}</b> · {SCHEDULE_LABEL[h.schedule]}
                    </span>
                    <span class="td-hyp-bar" aria-hidden="true">
                      <i style={{ width: `${Math.max(4, Math.min(100, pct))}%` }} />
                    </span>
                    <span class="td-hyp-pct">{pct}%</span>
                  </button>
                );
              })}
            </div>
          )}
          {total(v.counts) < 10 ? (
            <div class="td-line">Too little from them in the last {v.days} days to show their day.</div>
          ) : (
            <>
              <DayBar v={v} shift={shift} msgAt={minutesAt(card.ts)} nowAt={minutesAt(now)} />
              <div class="td-key">
                <span>
                  <i class="k-msg" /> this message
                </span>
                <span>
                  <i class="k-now" /> now
                </span>
                {v.quiet && (
                  <span>
                    <i class="k-night" /> usually quiet
                  </span>
                )}
              </div>
              <div class="td-line">
                {v.quiet
                  ? `Usually quiet ${minuteLabel(v.quiet.from + shift * 60)} to ${minuteLabel(v.quiet.to + shift * 60)}, give or take ${roughly((v.quiet.fromSpread + v.quiet.toSpread) / 2)} (${v.quiet.nights} nights)`
                  : 'Not enough nights yet to say when they are usually quiet.'}
              </div>
              {showTrend && <TrendStrip trend={trend!} shift={shift} since={fb?.kind === 'shift' ? fb.since : undefined} />}
              <div class="td-line td-dim">
                From {countsLine(v.counts)} over {v.days} days. A bar is the share of days they were around in that hour, its solid part the days they wrote; its line, the likely range.
              </div>
              {week && <WeekGrid v={v} shift={shift} />}
            </>
          )}
          {!card.answer && answer && answer.turns >= ENOUGH_TURNS && (
            <div class="td-line">
              {answer.waiting === null ? 'A message now: ' : `Your message from ${wallClock(answer.waiting, atOffset(answer.waiting), true)}: `}
              {answerLine(answer, now, true, atOffset)}
            </div>
          )}
          <div class="td-actions">
            {total(v.counts) >= 10 && (
              <button type="button" class="link-btn" aria-expanded={week} onClick={() => setWeek(!week)}>
                {week ? 'Hide week' : 'Week'}
              </button>
            )}
            {hasTrend && fb?.kind !== 'shift' && (
              <button type="button" class="link-btn" aria-expanded={trendOpen} onClick={() => setTrendOpen(!trendOpen)}>
                {trendOpen ? 'Hide trend' : 'Trend'}
              </button>
            )}
            <button type="button" class="td-zone-btn" aria-expanded={zoneOpen} onClick={() => setZoneOpen(!zoneOpen)}>
              <Icon name="globe" size={13} />
              {v.clock && v.clock.source !== 'rhythm' ? cityOf(v.clock.zone) : 'Set time zone'}
            </button>
            {zoneOpen && (
              <ZonePick
                current={v.clock && v.clock.source !== 'rhythm' ? v.clock.zone : null}
                pinned={v.clock?.source === 'pinned'}
                guess={v.clock?.source === 'rhythm' ? v.clock : null}
                post={v.model?.post}
                suggested={fb?.suggestedOffset}
                quietUtcMid={quietUtcMid}
                onPick={setZone}
              />
            )}
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

/**
 * When they are likely to answer your message (docs/profile.md "When they answer"): in a line, and as the chance of it
 * by each half hour of the next day, their usual quiet hours shaded.
 */
function AnswerPart({ a, v, at, who }: { a: P.TheirAnswerView; v: P.TheirDayView; at: (ts: number) => number; who: string }) {
  const now = Date.now();
  const H = 34;
  const step = 30 * 60_000;
  const x = (ms: number) => (ms / (24 * 3_600_000)) * W;
  const y = (p: number) => H - (p / 100) * (H - 2);
  const line = [`0,${y(0)}`, ...a.by.map((p, i) => `${x((i + 1) * step).toFixed(1)},${y(p).toFixed(1)}`)].join(' ');
  // Their usual quiet hours along the next day, in the hours of the frame the hub gave them in.
  const q = v.quiet;
  const quiet: [number, number][] = [];
  if (q) {
    const inQuiet = (m: number) => (q.from <= q.to ? m >= q.from && m < q.to : m >= q.from || m < q.to);
    for (let k = 0; k < 96; k++) {
      const t = now + k * 15 * 60_000;
      const m = mod(Math.floor((t + v.frame.offsetNow * 60_000) / 60_000), 1440);
      if (!inQuiet(m)) continue;
      const last = quiet.at(-1);
      if (last && last[1] === k) last[1] = k + 1;
      else quiet.push([k, k + 1]);
    }
  }
  return (
    <>
      <div class="td-line td-answer">
        Your message from {wallClock(a.waiting!, at(a.waiting!), true)}: <b>{answerLine(a, now, true, at)}</b>
      </div>
      <svg class="td-bar" viewBox={`0 0 ${W} ${H + 14}`} width={W} height={H + 14} role="img" aria-label={`The chance ${who} has answered, over the next day`}>
        <rect class="td-track" x={0} y={0} width={W} height={H} rx={4} />
        {quiet.map(([s, e]) => (
          <rect key={s} class="td-night" x={(s / 96) * W} y={0} width={((e - s) / 96) * W} height={H} />
        ))}
        <polygon class="td-chance" points={`${line} ${W},${H}`} />
        <polyline class="td-chance-line" points={line}>
          <title>{a.by.map((p, i) => (i % 4 === 3 ? `${wallClock(now + (i + 1) * step, at(now + (i + 1) * step))}: ${p}%` : '')).filter(Boolean).join(', ')}</title>
        </polyline>
        {[50, 80].map((p) => (
          <line key={p} class="td-guide" x1={0} x2={W} y1={y(p)} y2={y(p)} />
        ))}
        {[0, 6, 12, 18].map((h) => (
          <text key={h} class="td-tick" x={x(h * 3_600_000) + 1} y={H + 11}>
            {h ? wallClock(now + h * 3_600_000, at(now + h * 3_600_000)) : 'now'}
          </text>
        ))}
      </svg>
      <div class="td-line td-dim">
        The chance they have answered by then, from {a.turns} of your messages to them over {a.days} days{a.own < 0.5 ? ', and everyone’s answers to you' : ''}, timed in the hours they are usually around. Lines at a half and 8 in 10.
      </div>
    </>
  );
}

/** A card opened by a click or a tap: back and Escape close it. */
function Layer({ onClose }: { onClose: () => void }) {
  useLayer(onClose, { blocksPager: false });
  return null;
}

/**
 * The day as a bar: hours along it, how often they are around in each (a column, its range a line) and how often they
 * write (the column's solid part), their night shaded.
 */
function DayBar({ v, shift, msgAt, nowAt }: { v: P.TheirDayView; shift: number; msgAt: number; nowAt: number }) {
  const H = 44;
  const x = (h: number) => (mod(h, 24) / 24) * W;
  const top = Math.max(10, ...v.hours.map((h) => h[2]));
  const y = (p: number) => H - (p / top) * (H - 4);
  const cw = W / 24;
  const q = v.quiet;
  // A stretch of the day (in hours) as one or two rects, split where it wraps past midnight.
  const span = (from: number, to: number, cls: string, key: string) => {
    const a = mod(from, 24);
    const len = mod(to - from, 24);
    const parts = a + len <= 24 ? [[a, len]] : [[a, 24 - a], [0, a + len - 24]];
    return parts.map(([s, l], i) => <rect key={`${key}${i}`} class={cls} x={(s / 24) * W} y={0} width={(l / 24) * W} height={H} />);
  };
  return (
    <svg class="td-bar" viewBox={`0 0 ${W} ${H + 14}`} width={W} height={H + 14} role="img" aria-label="Their usual day, hour by hour">
      <rect class="td-track" x={0} y={0} width={W} height={H} rx={4} />
      {q && span((q.from - q.fromSpread) / 60 + shift, (q.to + q.toSpread) / 60 + shift, 'td-night-edge', 'e')}
      {q && span((q.from + q.fromSpread) / 60 + shift, (q.to - q.toSpread) / 60 + shift, 'td-night', 'n')}
      {v.hours.map(([p, lo, hi, wrote], h) => {
        const at = x(h + shift);
        return (
          <g key={h}>
            <title>{`${hourLabel(h + shift)}: around on ${p}% of days (likely ${lo}–${hi}%), wrote on ${wrote}%`}</title>
            <rect class="td-col" x={at + 1} y={y(p)} width={cw - 2} height={H - y(p)} />
            {wrote > 0 && <rect class="td-wrote" x={at + 1} y={y(wrote)} width={cw - 2} height={H - y(wrote)} />}
            <line class="td-range" x1={at + cw / 2} x2={at + cw / 2} y1={y(hi)} y2={y(lo)} />
          </g>
        );
      })}
      <line class="td-now" x1={(nowAt / 1440) * W} x2={(nowAt / 1440) * W} y1={0} y2={H} />
      <line class="td-msg" x1={(msgAt / 1440) * W} x2={(msgAt / 1440) * W} y1={0} y2={H} />
      {[0, 6, 12, 18].map((h) => (
        <text key={h} class="td-tick" x={(h / 24) * W + 1} y={H + 11}>
          {hourLabel(h)}
        </text>
      ))}
    </svg>
  );
}

/** By weekday: a row a day, Monday first, each hour's cell as strong as how often they are around then. */
function WeekGrid({ v, shift }: { v: P.TheirDayView; shift: number }) {
  const rowH = 13;
  const cw = W / 24;
  const top = Math.max(10, ...v.week.map((c) => c[0]));
  const L = 30;
  return (
    <svg class="td-week" viewBox={`0 0 ${W + L} ${rowH * 7}`} width={W + L} height={rowH * 7} role="img" aria-label="Their usual week, by weekday and hour">
      {WEEKDAYS.map((d, i) => (
        <text key={d} class="td-tick" x={0} y={i * rowH + 10}>
          {d}
        </text>
      ))}
      {v.week.flatMap(([p, lo, hi], i) => {
        // Hour i of the week, slid into the frame shown: it may land on the day before or after, round the week.
        const at = mod(i + shift, 168);
        const row = Math.floor(at / 24);
        const col = at - row * 24;
        const n = v.weekDays[Math.floor(i / 24)];
        const label = `${LONG_WEEKDAYS[row]} ${hourLabel(col)}: around on ${Math.round((p / 100) * n)} of ${n} ${LONG_WEEKDAYS[row]}s (likely ${lo}–${hi}%)`;
        const draw = (c: number, r: number, k: string) => (
          <rect key={k} class="td-cell" x={L + c * cw + 0.5} y={r * rowH + 1} width={cw - 1} height={rowH - 2} style={{ opacity: p ? 0.15 + (0.85 * p) / top : 0.06 }}>
            <title>{label}</title>
          </rect>
        );
        // A cell slid by part of an hour straddles two places; drawn at its start, wrapping at the week's end.
        return [draw(col, row, `${i}`), ...(col + 1 > 24 ? [draw(col - 24, mod(row + 1, 7), `${i}w`)] : [])];
      })}
    </svg>
  );
}

/** Weekly quiet-midpoint history, unwrapped around the median so midnight crossings don't jump. */
function TrendStrip({ trend, shift, since }: { trend: P.ClockTrendWeek[]; shift: number; since?: number }) {
  const H = 44;
  const L = 36;
  const plotW = W - L;
  const shifted = trend.map((w) => (w.quietMid === null ? null : mod(w.quietMid + shift * 60, 1440)));
  const vals = shifted.filter((x): x is number => x !== null);
  if (vals.length < 2) return null;
  // Circular L1 median (never degenerates on 12h flips), rounded to a whole hour so the center line matches its label.
  let bestC = vals[0];
  let bestDist = Infinity;
  for (const cand of vals) {
    let d = 0;
    for (const m of vals) d += Math.abs(mod(m - cand + 720, 1440) - 720);
    if (d < bestDist) (bestDist = d), (bestC = cand);
  }
  const center = mod(Math.round(bestC / 60) * 60, 1440);
  const unwrap = (m: number) => mod(m - center + 720, 1440) - 720; // [-720, +720)
  const rels = shifted.map((m) => (m === null ? null : unwrap(m)));
  const maxAbs = Math.max(300, ...rels.filter((r): r is number => r !== null).map((r) => Math.abs(r) + 60));
  const span = Math.min(660, Math.ceil(maxAbs / 60) * 60);
  const x = (i: number) => L + ((i + 0.5) / trend.length) * plotW;
  const y = (rel: number) => H / 2 - (Math.max(-span, Math.min(span, rel)) / span) * (H / 2 - 5);
  const pts = rels.flatMap((r, i) => (r === null ? [] : [`${x(i).toFixed(1)},${y(r).toFixed(1)}`])).join(' ');
  const shiftIdx = since ? trend.findIndex((w) => w.from + 7 * 86_400_000 > since) : -1;
  return (
    <div class="td-trend">
      <div class="td-dim">Quiet midpoint by week ({trend.length} wk)</div>
      <svg class="td-bar" viewBox={`0 0 ${W} ${H + 12}`} width={W} height={H + 12} role="img" aria-label="Weekly quiet midpoint trend">
        <rect class="td-track" x={L} y={0} width={plotW} height={H} rx={4} />
        <line class="td-guide" x1={L} x2={W} y1={H / 2} y2={H / 2} />
        <text class="td-tick" x={0} y={8}>
          {hourLabel((center + span) / 60)}
        </text>
        <text class="td-tick" x={0} y={H / 2 + 3}>
          {hourLabel(center / 60)}
        </text>
        <text class="td-tick" x={0} y={H - 1}>
          {hourLabel((center - span) / 60)}
        </text>
        {shiftIdx >= 0 && <line class="td-shift-mark" x1={x(shiftIdx)} x2={x(shiftIdx)} y1={0} y2={H} />}
        <polyline class="td-chance-line" points={pts} />
        {rels.map((r, i) =>
          r === null ? null : (
            <circle key={trend[i].from} class={`td-trend-dot${shiftIdx >= 0 && i >= shiftIdx ? ' shifted' : ''}`} cx={x(i)} cy={y(r)} r={2.6}>
              <title>{`Week of ${shortDate(trend[i].from)}: quiet around ${minuteLabel(shifted[i]!)} (${trend[i].days} active days)`}</title>
            </circle>
          ),
        )}
        <text class="td-tick" x={L} y={H + 10}>
          {shortDate(trend[0].from)}
        </text>
        <text class="td-tick" x={W - 26} y={H + 10}>
          now
        </text>
      </svg>
    </div>
  );
}

type ZoneMapView = typeof import('./ZoneMap.tsx').ZoneMap;
let zoneMap: Promise<ZoneMapView> | null = null;

/** The world map to pick a zone on, loaded the first time it opens. */
function ZonePick(props: Parameters<ZoneMapView>[0]) {
  const [M, setM] = useState<{ View: ZoneMapView } | null>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    (zoneMap ??= import('./ZoneMap.tsx').then((m) => m.ZoneMap)).then(
      (View) => setM({ View }),
      () => {
        zoneMap = null;
        setFailed(true);
      },
    );
  }, []);
  if (M) return <M.View {...props} />;
  return <div class="td-line">{failed ? 'Could not load the map.' : 'Loading the map…'}</div>;
}
