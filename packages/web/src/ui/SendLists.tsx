/**
 * Send later, repeating, conditional & auto-send inline composer shelf (`ScheduleShelf`), scheduled list
 * (`ScheduledList`), Discord Remind Me picker (`LaterPicker`), and Saved on Discord (`SavedList`) (docs/sending.md,
 * UI_DESIGN_PRINCIPLES.md). Built on the universal drag-and-click kit (`packages/web/src/ui/kit/`) and loaded lazily
 * when first opened (SendExtras.tsx).
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, PRESENCE_NETWORKS, SEND_LATER_COOLDOWN_DEFAULT_MS, sendLaterProblem } from '@dither-chat/protocol';
import {
  describeCondition,
  describeRepeat,
  describeStop,
  describeTrigger,
  durationWords,
  localZone,
  nextOccurrences,
  validateScheduleSpec,
} from '@dither-chat/protocol/schedule';
import { useEffect, useRef, useState } from 'preact/hooks';
import { authorName, convTitle, plainBody } from '../model.ts';
import { useOverlay } from '../phone.ts';
import { cancelScheduled, editScheduled, laterChoices, loadSaved, loadScheduled, scheduled, sendScheduledNow, unsaveOnNetwork, whenWords } from '../sending.ts';
import { db, go, isSelfIdentity, metaRev } from '../state.ts';
import { presenceRev } from '../versions.ts';
import { Modal } from './bits.tsx';
import { Icon } from './icons.tsx';
import { DateTimePicker, Picker, Segmented, TimePicker, type PickerOption } from './kit/index.ts';
import type { ScheduleOptions, SendPanel, ShelfAction } from './SendExtras.tsx';
import './sendlists.css';

function shortZone(tz: string): string {
  try {
    const part = new Intl.DateTimeFormat(undefined, { timeZone: tz, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value;
    if (part && part.length <= 10) return part;
  } catch {}
  return tz.split('/').pop()?.replace(/_/g, ' ') || tz;
}

const PRESENCE_SET = new Set<string>(PRESENCE_NETWORKS);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DAY_SHORT = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
const DAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const CADENCE_OPTS: PickerOption<RepeatCadence>[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'interval', label: 'Every…' },
];

const DAY_OF_MONTH_OPTS: PickerOption<number>[] = Array.from({ length: 31 }, (_, i) => ({
  value: i + 1,
  label: `Day ${i + 1}`,
  shortLabel: String(i + 1),
}));

const EVERY_NUM_OPTS: PickerOption<number>[] = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30, 45].map((n) => ({
  value: n,
  label: String(n),
}));

const EVERY_MIN_OPTS: PickerOption<number>[] = [5, 10, 15, 20, 30, 45].map((n) => ({
  value: n,
  label: String(n),
}));

const EVERY_UNIT_OPTS: PickerOption<'min' | 'hour' | 'day'>[] = [
  { value: 'min', label: 'min' },
  { value: 'hour', label: 'hours' },
  { value: 'day', label: 'days' },
];

const COOLDOWN_OPTS: PickerOption<number>[] = [
  { value: 5 * MIN, label: '5m cooldown' },
  { value: 15 * MIN, label: '15m cooldown' },
  { value: HOUR, label: '1h cooldown' },
  { value: 4 * HOUR, label: '4h cooldown' },
  { value: DAY, label: '24h cooldown' },
];

const QUIET_TRIG_OPTS: PickerOption<number>[] = [
  { value: 15 * MIN, label: '15 min' },
  { value: 30 * MIN, label: '30 min' },
  { value: HOUR, label: '1 hour' },
  { value: 2 * HOUR, label: '2 hours' },
  { value: 6 * HOUR, label: '6 hours' },
];

const QUIET_COND_OPTS: PickerOption<number>[] = [
  { value: 15 * MIN, label: '15m' },
  { value: 30 * MIN, label: '30m' },
  { value: HOUR, label: '1h' },
  { value: 2 * HOUR, label: '2h' },
];

const EXPIRY_OPTS: PickerOption<'24h' | '3d' | '7d' | 'none'>[] = [
  { value: '24h', label: 'Expires 24h' },
  { value: '3d', label: 'Expires 3d' },
  { value: '7d', label: 'Expires 1w' },
  { value: 'none', label: 'No expiry' },
];

const WHO_OPTS: PickerOption<'others' | 'any' | 'self'>[] = [
  { value: 'others', label: 'from others' },
  { value: 'any', label: 'from anyone' },
  { value: 'self', label: 'from me' },
];

const REACT_SCOPE_OPTS: PickerOption<'lastSent' | 'any'>[] = [
  { value: 'lastSent', label: 'on last sent' },
  { value: 'any', label: 'on any msg' },
];

const REACT_EMOJI_OPTS: PickerOption<string>[] = [
  { value: '✅', label: '✅' },
  { value: '👍', label: '👍' },
  { value: '👌', label: '👌' },
  { value: '🙌', label: '🙌' },
  { value: '❌', label: '❌' },
  { value: '', label: 'Any', shortLabel: 'any' },
];

const COUNT_OPTS: PickerOption<number>[] = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 20, 30, 50, 100].map((n) => ({
  value: n,
  label: `${n} sends`,
  shortLabel: String(n),
}));

const CAL_EDGE_OPTS: PickerOption<'start' | 'end'>[] = [
  { value: 'start', label: 'starts' },
  { value: 'end', label: 'ends' },
];

const MISS_OPTS: PickerOption<'skip' | 'stop'>[] = [
  { value: 'skip', label: 'Skip missed turn' },
  { value: 'stop', label: 'Stop on miss' },
];

const WHEN_MODE_OPTS: PickerOption<'once' | 'repeat' | 'trigger'>[] = [
  { value: 'once', label: 'One-shot time' },
  { value: 'repeat', label: 'Repeating schedule' },
  { value: 'trigger', label: 'Event trigger' },
];

export function SendPanelView({ panel, onClose }: { panel: SendPanel; onClose: () => void }) {
  if (panel.kind === 'later') return <LaterPicker title={panel.title} initial={panel.initial} onPick={(t) => (onClose(), panel.onPick(t))} onClose={onClose} />;
  if (panel.kind === 'scheduled') return <ScheduledList conversationId={panel.conversationId} onClose={onClose} />;
  return <SavedList onClose={onClose} />;
}

// ------------------------------------------------------------------ simple time picker (Discord Remind Me)

function LaterPicker({ title, initial, onPick, onClose }: { title: string; initial?: number; onPick: (t: number) => void; onClose: () => void }) {
  const [openedAt] = useState(() => Date.now());
  const [at, setAt] = useState(() => initial ?? openedAt + HOUR);
  const problem = sendLaterProblem(at, Date.now());
  return (
    <Modal title={title} onClose={onClose}>
      <div class="send-lists">
        <div class="later-picker">
          <div class="later-choices">
            {laterChoices(openedAt).map((c) => (
              <button class="btn" data-track="send later (choice)" onClick={() => onPick(c.at)}>
                {c.label}
              </button>
            ))}
          </div>
          <div class="later-custom">
            <span>Or pick a time</span>
            <DateTimePicker value={at} min={openedAt + MIN} onChange={setAt} aria-label="Reminder time" />
          </div>
          {problem && <p class="form-error">{problem}</p>}
          <p class="muted small">The hub sends it then, from the same account. If that account is not connected, it waits; more than half an hour late, it waits for you to say so.</p>
          <div class="later-actions">
            <button class="btn primary" data-track="send later (custom)" disabled={!!problem} onClick={() => onPick(at)}>
              Schedule
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ presence helper

function presenceInfo(conversationId: string): { supported: boolean; online: boolean; label: string | null } {
  const c = db.conversations.get(conversationId);
  if (!c) return { supported: false, online: false, label: null };
  let supported = PRESENCE_SET.has(c.network);
  const ids = new Set<string>();
  const addPerson = (pid: string | null | undefined) => {
    const p = pid ? db.persons.get(pid) : undefined;
    if (!p) return;
    for (const iid of p.identityIds) {
      ids.add(iid);
      const net = db.identities.get(iid)?.network;
      if (net && PRESENCE_SET.has(net)) supported = true;
    }
  };
  if (c.shape === 'direct') {
    if (c.peerPersonId) addPerson(c.peerPersonId);
    for (const pid of c.participantIds) if (!isSelfIdentity(pid)) ids.add(pid);
  } else {
    for (const pid of c.participantIds) {
      if (isSelfIdentity(pid)) continue;
      ids.add(pid);
      addPerson(db.identities.get(pid)?.personId);
    }
  }
  let online = false;
  let state: P.PresenceNowView['state'] | null = null;
  for (const iid of ids) {
    const p = db.presence.get(iid);
    if (!p) continue;
    if (p.state === 'online') online = true;
    if (!state || p.state === 'online') state = p.state;
  }
  const label = state === 'online' ? 'Online now' : state === 'idle' ? 'Idle' : state === 'dnd' ? 'Do Not Disturb' : state === 'offline' ? 'Offline' : null;
  return { supported, online, label };
}

// ------------------------------------------------------------------ inline Composer Field Stack (`ScheduleShelf`)

type RepeatCadence = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval';
type TriggerKind = 'message' | 'online' | 'quiet';
type AddStopDraft =
  | null
  | { kind: 'keyword'; match: string; regex: boolean; who: 'others' | 'any' | 'self' }
  | { kind: 'reaction'; emoji: string; on: 'lastSent' | 'any' }
  | { kind: 'count'; n: number }
  | { kind: 'until'; at: number }
  | { kind: 'calendar'; title: string; when: 'start' | 'end'; at: number };

export function ScheduleShelf({
  conversationId,
  canSend,
  silent,
  noPing,
  onSchedule,
  onAction,
  onClose,
}: {
  conversationId: string;
  canSend: boolean;
  silent: boolean;
  noPing: boolean;
  onSchedule: (spec: ScheduleOptions) => Promise<boolean>;
  onAction?: (action: ShelfAction | null) => void;
  onClose: () => void;
}) {
  const [openedAt] = useState(() => Date.now());
  metaRev.value;
  presenceRev.value;
  const tz = localZone();
  const tzShort = shortZone(tz);
  const pres = presenceInfo(conversationId);
  const choices = laterChoices(openedAt);

  // Progressive disclosure: active icon sections + Tier 2 expanded view
  const [expanded, setExpanded] = useState(false);
  const [showCustomTime, setShowCustomTime] = useState(false);
  const [repeatOn, setRepeatOn] = useState(false);
  const [triggerOn, setTriggerOn] = useState(false);
  const [untilOn, setUntilOn] = useState(false);
  const [guardOn, setGuardOn] = useState(false);

  // Timed state
  const [pickedIdx, setPickedIdx] = useState<number>(0); // 0..3 quick preset, -1 custom
  const [customAt, setCustomAt] = useState(() => openedAt + HOUR);

  // Repeat state
  const [cadence, setCadence] = useState<RepeatCadence>('weekly');
  const [weekDays, setWeekDays] = useState<number[]>([1, 3, 5]);
  const [dayOfMonth, setDayOfMonth] = useState(() => new Date(openedAt).getDate());
  const [clockTime, setClockTime] = useState('09:00');
  const [everyNum, setEveryNum] = useState(2);
  const [everyUnit, setEveryUnit] = useState<'min' | 'hour' | 'day'>('hour');

  // Trigger state
  const [trigKind, setTrigKind] = useState<TriggerKind>('message');
  const [matchText, setMatchText] = useState('');
  const [matchRegex, setMatchRegex] = useState(false);
  const [replyToTrigger, setReplyToTrigger] = useState(true);
  const [autoRepeat, setAutoRepeat] = useState(false);
  const [cooldownMs, setCooldownMs] = useState(SEND_LATER_COOLDOWN_DEFAULT_MS);
  const [quietTrigMs, setQuietTrigMs] = useState(30 * MIN);
  const [expiry, setExpiry] = useState<'24h' | '3d' | '7d' | 'none'>('24h');

  // Custom endings (`stopOn` + repeat limits)
  const [stops, setStops] = useState<P.ScheduledStop[]>([]);
  const [maxSends, setMaxSends] = useState<number | null>(null);
  const [untilAt, setUntilAt] = useState<number | null>(null);
  const [addingStop, setAddingStop] = useState<AddStopDraft>(null);

  // Guards & safety
  const [condQuiet, setCondQuiet] = useState(false);
  const [condQuietMs, setCondQuietMs] = useState(30 * MIN);
  const [condOnline, setCondOnline] = useState(false);
  const [condWindow, setCondWindow] = useState(false);
  const [winStart, setWinStart] = useState('09:00');
  const [winEnd, setWinEnd] = useState('21:00');
  const [repeatMiss, setRepeatMiss] = useState<'skip' | 'stop'>('skip');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const shelfRef = useRef<HTMLDivElement>(null);
  const addStopRef = useRef<HTMLSpanElement>(null);
  // Join the unified LIFO overlay stack: Picker popover -> inline ending draft -> close shelf.
  useOverlay(onClose, shelfRef);
  useOverlay(() => setAddingStop(null), addStopRef, !!addingStop);

  // Drop incompatible "until reply" stop if the user switches into one-shot Auto mode (where a reply triggers/ends it).
  useEffect(() => {
    if (triggerOn && !(trigKind === 'message' && autoRepeat)) {
      setStops((prev) => (prev.some((x) => x.kind === 'reply') ? prev.filter((x) => x.kind !== 'reply') : prev));
    }
  }, [triggerOn, trigKind, autoRepeat]);

  const addStop = (s: P.ScheduledStop) => {
    setStops((prev) => [...prev, s]);
    setUntilOn(true);
    setAddingStop(null);
  };

  const startAddStop = (kind: string) => {
    if (!kind) return;
    setUntilOn(true);
    if (kind === 'reply') {
      if (!stops.some((x) => x.kind === 'reply')) addStop({ kind: 'reply' });
    } else if (kind === 'selfMessage') {
      if (!stops.some((x) => x.kind === 'selfMessage')) addStop({ kind: 'selfMessage' });
    } else if (kind === 'online' || kind === 'offline') {
      if (!stops.some((x) => x.kind === 'presence' && x.state === kind)) addStop({ kind: 'presence', state: kind });
    } else if (kind === 'keyword') {
      setAddingStop({ kind: 'keyword', match: '', regex: false, who: 'others' });
    } else if (kind === 'reaction') {
      setAddingStop({ kind: 'reaction', emoji: '✅', on: 'lastSent' });
    } else if (kind === 'count') {
      setAddingStop({ kind: 'count', n: maxSends ?? 5 });
    } else if (kind === 'until') {
      setAddingStop({ kind: 'until', at: untilAt ?? Date.now() + 7 * DAY });
    } else if (kind === 'calendar') {
      setAddingStop({ kind: 'calendar', title: '', when: 'start', at: Date.now() + DAY });
    }
  };

  const commitAddStop = () => {
    if (!addingStop) return;
    if (addingStop.kind === 'keyword') {
      const m = addingStop.match.trim();
      if (!m) return;
      addStop({ kind: 'keyword', match: m, ...(addingStop.regex ? { matchMode: 'regex' } : {}), who: addingStop.who });
    } else if (addingStop.kind === 'reaction') {
      const e = addingStop.emoji.trim();
      addStop({ kind: 'reaction', ...(e ? { emoji: e } : {}), on: addingStop.on });
    } else if (addingStop.kind === 'count') {
      setMaxSends(Math.min(1000, Math.max(1, Math.floor(addingStop.n) || 1)));
      setAddingStop(null);
    } else if (addingStop.kind === 'until') {
      setUntilAt(addingStop.at);
      setAddingStop(null);
    } else if (addingStop.kind === 'calendar') {
      addStop({ kind: 'calendar', ...(addingStop.title.trim() ? { title: addingStop.title.trim() } : {}), when: addingStop.when, at: addingStop.at });
    }
  };

  const buildSpec = (now: number): ScheduleOptions => {
    const conditions: P.ScheduledCondition[] = [];
    if (!triggerOn) {
      if (condQuiet) conditions.push({ kind: 'quiet', quietMs: condQuietMs });
      if (condOnline && pres.supported) conditions.push({ kind: 'online' });
    }
    if (condWindow) conditions.push({ kind: 'window', start: winStart, end: winEnd, tz });
    const shared: Partial<ScheduleOptions> = {
      ...(conditions.length ? { conditions } : {}),
      ...(stops.length ? { stopOn: stops } : {}),
      ...(confirm ? { confirm: true } : {}),
    };

    if (triggerOn) {
      let trigger: P.ScheduledTrigger;
      if (trigKind === 'message') {
        trigger = {
          kind: 'message',
          ...(matchText.trim() ? { match: matchText.trim(), matchMode: matchRegex ? 'regex' : 'contains' } : {}),
          ...(replyToTrigger ? { replyToTrigger: true } : {}),
          ...(autoRepeat ? { cooldownMs } : {}),
        };
      } else if (trigKind === 'online') {
        trigger = { kind: 'online' };
      } else {
        trigger = { kind: 'quiet', quietMs: quietTrigMs };
      }
      const expiresAt = untilAt ?? (expiry === '24h' ? now + DAY : expiry === '3d' ? now + 3 * DAY : expiry === '7d' ? now + 7 * DAY : null);
      return {
        trigger,
        ...(trigKind === 'message' && autoRepeat
          ? { repeat: { unit: 'each', ...(maxSends ? { maxSends } : {}), ...(expiresAt ? { until: expiresAt } : {}) } }
          : {}),
        ...(expiresAt !== null ? { expiresAt } : {}),
        ...shared,
      };
    }

    if (repeatOn) {
      const bounds: Partial<P.ScheduledRepeat> = {
        ...(maxSends ? { maxSends } : {}),
        ...(untilAt ? { until: untilAt } : {}),
      };
      let repeat: P.ScheduledRepeat;
      let dueAt: number | undefined;
      if (cadence === 'interval') {
        const mult = everyUnit === 'min' ? MIN : everyUnit === 'hour' ? HOUR : DAY;
        repeat = { unit: 'interval', every: Math.max(1, everyNum) * mult, ...bounds };
        dueAt = pickedIdx >= 0 ? choices[pickedIdx].at : customAt;
      } else if (cadence === 'weekly') {
        repeat = { unit: 'weekly', days: weekDays, time: clockTime, tz, ...bounds };
      } else if (cadence === 'monthly') {
        repeat = { unit: 'monthly', dayOfMonth, time: clockTime, tz, ...bounds };
      } else {
        repeat = { unit: cadence, time: clockTime, tz, ...bounds };
      }
      return {
        ...(dueAt !== undefined ? { dueAt } : {}),
        repeat,
        ...(conditions.length ? { onMiss: repeatMiss } : {}),
        ...shared,
      };
    }

    // One-shot timed send
    const dueAt = pickedIdx >= 0 ? choices[pickedIdx].at : customAt;
    return {
      dueAt,
      ...(conditions.length ? { onMiss: 'defer' } : {}),
      ...shared,
    };
  };

  const now = Date.now();
  const spec = buildSpec(now);
  const problem = validateScheduleSpec(spec, now);
  const preview = !triggerOn && repeatOn && !problem && spec.repeat ? nextOccurrences(spec.repeat, cadence === 'interval' && spec.dueAt ? spec.dueAt - 1 : now, 3, spec.dueAt) : [];
  const untilCount = stops.length + (maxSends !== null ? 1 : 0) + (untilAt !== null ? 1 : 0);
  const guardCount = Number(confirm) + Number(!triggerOn && condQuiet) + Number(!triggerOn && condOnline && pres.supported) + Number(condWindow);
  const hasUntil = untilCount > 0;
  const hasGuard = guardCount > 0;

  const submit = async () => {
    if (busy || !canSend || problem) return;
    setBusy(true);
    try {
      await onSchedule(buildSpec(Date.now()));
    } finally {
      setBusy(false);
    }
  };

  const shortLabels = ['1h', choices[1].label.replace(/^(Today|Tomorrow) at /, ''), choices[2].label.replace(/^(Today|Tomorrow) at /, ''), 'Mon 9:00'];
  const primaryLabel = triggerOn ? 'Arm auto-send' : repeatOn ? 'Start repeating' : 'Schedule';
  const primaryIcon = triggerOn ? 'zap' : repeatOn ? 'repeat' : 'clock';
  const submitDisabled = busy || !canSend || !!problem;

  const submitRef = useRef(submit);
  submitRef.current = submit;
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  useEffect(() => {
    onActionRef.current?.({
      icon: primaryIcon,
      label: primaryLabel,
      disabled: submitDisabled,
      submit: () => void submitRef.current(),
    });
  }, [primaryIcon, primaryLabel, submitDisabled]);
  useEffect(() => () => onActionRef.current?.(null), []);

  const triggerOpts: PickerOption<TriggerKind>[] = [
    { value: 'message', label: 'When they message' },
    ...(pres.supported ? [{ value: 'online' as const, label: 'When they come online' }] : []),
    { value: 'quiet', label: 'When chat goes quiet' },
  ];

  // A one-shot message trigger fires on the first message anyway, so "Anyone replies" is redundant there.
  const oneShotMsgTrigger = triggerOn && trigKind === 'message' && !autoRepeat;
  const addStopOpts: PickerOption<string>[] = [
    ...(!oneShotMsgTrigger ? [{ value: 'reply', label: 'Anyone replies' }] : []),
    { value: 'selfMessage', label: 'I message here' },
    { value: 'keyword', label: 'Keyword / regex…' },
    { value: 'reaction', label: 'Reaction (e.g. ✅)…' },
    ...(pres.supported ? [{ value: 'online', label: 'Target comes online' }, { value: 'offline', label: 'Target goes offline' }] : []),
    { value: 'calendar', label: 'Deadline / event…' },
    ...(repeatOn || autoRepeat ? [{ value: 'count', label: 'After N sends…' }] : []),
    { value: 'until', label: 'On date / time…' },
  ];

  const renderRepeatControls = () => (
    <>
      <Picker variant="line" aria-label="Repeat cadence" title="Repeat cadence" value={cadence} options={CADENCE_OPTS} onChange={setCadence} />
      {cadence === 'weekly' && (
        <Segmented
          multi
          compact
          aria-label="Days of week"
          values={weekDays}
          minSelected={1}
          onChange={(days) => setWeekDays([...days].sort((a, b) => a - b))}
          options={DAY_SHORT.map((lbl, i) => ({ value: i, label: lbl, title: DAY_FULL[i] }))}
        />
      )}
      {cadence === 'monthly' && (
        <span class="sh-inline">
          <span class="muted">Day</span>
          <Picker variant="line" mono columns={7} stepPx={18} aria-label="Day of month" title="Day of month" value={dayOfMonth} options={DAY_OF_MONTH_OPTS} onChange={setDayOfMonth} />
        </span>
      )}
      {cadence !== 'interval' ? (
        <>
          <TimePicker variant="line" aria-label="Repeat time" value={clockTime} onChange={setClockTime} />
          <span class="sh-mono muted" title={tz}>
            {tzShort}
          </span>
        </>
      ) : (
        <span class="sh-inline">
          <Picker
            variant="line"
            mono
            columns={5}
            stepPx={20}
            aria-label="Interval count"
            title="Interval count"
            value={everyNum}
            options={everyUnit === 'min' ? EVERY_MIN_OPTS : EVERY_NUM_OPTS}
            onChange={setEveryNum}
          />
          <Picker
            variant="line"
            aria-label="Interval unit"
            title="Interval unit"
            value={everyUnit}
            options={EVERY_UNIT_OPTS}
            onChange={(u) => {
              setEveryUnit(u);
              if (u === 'min' && everyNum < 5) setEveryNum(5);
            }}
          />
        </span>
      )}
    </>
  );

  const renderTriggerControls = () => (
    <>
      <Picker variant="line" aria-label="Auto-send trigger" title="Auto-send trigger" value={trigKind} options={triggerOpts} onChange={setTrigKind} />
      {trigKind === 'message' && (
        <>
          <input
            class="sh-inp sh-kw"
            type="text"
            placeholder="any text, or keyword…"
            value={matchText}
            maxLength={200}
            onInput={(e) => setMatchText((e.target as HTMLInputElement).value)}
          />
          {matchText.trim() && (
            <label class="sh-chk">
              <input type="checkbox" checked={matchRegex} onChange={(e) => setMatchRegex((e.target as HTMLInputElement).checked)} />
              <span>Regex</span>
            </label>
          )}
          <label class="sh-chk">
            <input type="checkbox" checked={replyToTrigger} onChange={(e) => setReplyToTrigger((e.target as HTMLInputElement).checked)} />
            <span>Reply</span>
          </label>
          <label class="sh-chk">
            <input type="checkbox" checked={autoRepeat} onChange={(e) => setAutoRepeat((e.target as HTMLInputElement).checked)} />
            <span>Repeat</span>
          </label>
          {autoRepeat && <Picker variant="line" aria-label="Cooldown" title="Cooldown" value={cooldownMs} options={COOLDOWN_OPTS} onChange={setCooldownMs} />}
        </>
      )}
      {trigKind === 'online' && pres.label && (
        <span class="muted small">
          {pres.label}
          {pres.online ? ' (fires right away)' : ''}
        </span>
      )}
      {trigKind === 'quiet' && <Picker variant="line" aria-label="Quiet duration" title="Quiet duration" value={quietTrigMs} options={QUIET_TRIG_OPTS} onChange={setQuietTrigMs} />}
      {!untilAt && <Picker variant="line" aria-label="Expires" title="Expires" value={expiry} options={EXPIRY_OPTS} onChange={setExpiry} />}
    </>
  );

  const renderUntilControls = () => (
    <>
      {stops.map((s, i) => (
        <span key={i} class="sh-stop">
          <span>{describeStop(s)}</span>
          <button type="button" aria-label="Remove ending" onClick={() => setStops((prev) => prev.filter((_, k) => k !== i))}>
            ×
          </button>
        </span>
      ))}
      {maxSends !== null && (
        <span class="sh-stop">
          <span>max {maxSends} sends</span>
          <button type="button" aria-label="Remove send limit" onClick={() => setMaxSends(null)}>
            ×
          </button>
        </span>
      )}
      {untilAt !== null && (
        <span class="sh-stop">
          <span>until {whenWords(untilAt, now)}</span>
          <button type="button" aria-label="Remove end date" onClick={() => setUntilAt(null)}>
            ×
          </button>
        </span>
      )}

      {addingStop ? (
        <span ref={addStopRef} class="sh-stop-add">
          {addingStop.kind === 'keyword' && (
            <>
              <input
                class="sh-inp sh-kw"
                type="text"
                placeholder="keyword (e.g. done)"
                value={addingStop.match}
                onInput={(e) => setAddingStop({ ...addingStop, match: (e.target as HTMLInputElement).value })}
                onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), commitAddStop())}
              />
              <Picker variant="line" aria-label="Keyword author" title="From who" value={addingStop.who} options={WHO_OPTS} onChange={(who) => setAddingStop({ ...addingStop, who })} />
              <label class="sh-chk">
                <input type="checkbox" checked={addingStop.regex} onChange={(e) => setAddingStop({ ...addingStop, regex: (e.target as HTMLInputElement).checked })} />
                <span>Regex</span>
              </label>
            </>
          )}
          {addingStop.kind === 'reaction' && (
            <>
              <Picker
                variant="line"
                columns={6}
                aria-label="Reaction emoji"
                title="Reaction emoji"
                value={addingStop.emoji}
                options={REACT_EMOJI_OPTS}
                onChange={(emoji) => setAddingStop({ ...addingStop, emoji })}
              />
              <Picker
                variant="line"
                aria-label="Reaction scope"
                title="Which message"
                value={addingStop.on}
                options={REACT_SCOPE_OPTS}
                onChange={(on) => setAddingStop({ ...addingStop, on })}
              />
            </>
          )}
          {addingStop.kind === 'count' && (
            <Picker
              variant="line"
              mono
              columns={5}
              aria-label="Max sends"
              title="Stop after N sends"
              value={addingStop.n}
              options={COUNT_OPTS}
              onChange={(n) => setAddingStop({ ...addingStop, n })}
            />
          )}
          {addingStop.kind === 'until' && (
            <DateTimePicker variant="line" value={addingStop.at} min={openedAt + MIN} onChange={(at) => setAddingStop({ ...addingStop, at })} aria-label="End date and time" />
          )}
          {addingStop.kind === 'calendar' && (
            <>
              <input
                class="sh-inp sh-kw"
                type="text"
                placeholder="Event name (optional)"
                value={addingStop.title}
                onInput={(e) => setAddingStop({ ...addingStop, title: (e.target as HTMLInputElement).value })}
              />
              <Picker variant="line" aria-label="Calendar edge" title="When event" value={addingStop.when} options={CAL_EDGE_OPTS} onChange={(when) => setAddingStop({ ...addingStop, when })} />
              <DateTimePicker variant="line" value={addingStop.at} min={openedAt + MIN} onChange={(at) => setAddingStop({ ...addingStop, at })} aria-label="Event date and time" />
            </>
          )}
          <button type="button" class="sh-txt-btn" data-track="schedule (confirm ending)" onClick={commitAddStop}>
            Add
          </button>
          <button type="button" class="sh-txt-btn muted" onClick={() => setAddingStop(null)}>
            ×
          </button>
        </span>
      ) : (
        <Picker
          variant="line"
          scrub={false}
          aria-label="Add ending condition"
          title="Stop when…"
          value=""
          placeholder="+ Add ending…"
          options={addStopOpts}
          onChange={startAddStop}
          class="sh-add-sel"
        />
      )}
    </>
  );

  const renderGuardControls = () => (
    <>
      <label class="sh-chk">
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm((e.target as HTMLInputElement).checked)} />
        <span>Ask me first</span>
      </label>
      {!triggerOn && (
        <>
          <label class="sh-chk">
            <input type="checkbox" checked={condQuiet} onChange={(e) => setCondQuiet((e.target as HTMLInputElement).checked)} />
            <span>Quiet</span>
          </label>
          {condQuiet && <Picker variant="line" aria-label="Quiet guard duration" title="Quiet for" value={condQuietMs} options={QUIET_COND_OPTS} onChange={setCondQuietMs} />}
          {pres.supported && (
            <label class="sh-chk">
              <input type="checkbox" checked={condOnline} onChange={(e) => setCondOnline((e.target as HTMLInputElement).checked)} />
              <span>When online</span>
            </label>
          )}
        </>
      )}
      <label class="sh-chk">
        <input type="checkbox" checked={condWindow} onChange={(e) => setCondWindow((e.target as HTMLInputElement).checked)} />
        <span>Hours</span>
      </label>
      {condWindow && (
        <span class="sh-inline">
          <TimePicker variant="line" aria-label="Window start" value={winStart} onChange={setWinStart} />
          <span class="muted">–</span>
          <TimePicker variant="line" aria-label="Window end" value={winEnd} onChange={setWinEnd} />
        </span>
      )}
      {!triggerOn && repeatOn && (condQuiet || condOnline || condWindow) && (
        <span class="sh-inline">
          <span class="muted">If blocked</span>
          <Picker variant="line" aria-label="On missed condition" title="When condition misses" value={repeatMiss} options={MISS_OPTS} onChange={setRepeatMiss} />
        </span>
      )}
    </>
  );

  const deliverySuffix = `${silent ? ' · silently' : ''}${noPing ? ' · no ping' : ''}`;
  const showQuickTimes = !expanded && !triggerOn && (!repeatOn || cadence === 'interval');

  return (
    <div ref={shelfRef} class="send-lists sh-shelf" data-overlay role="region" aria-label="Schedule and auto-send">
      {/* Tier 0: compact icon + label micro-rail */}
      <div class="sh-rail">
        {showQuickTimes ? (
          <div class="sh-quick" role="group" aria-label={repeatOn ? 'First send time' : 'Send time'}>
            <Icon name="clock" size={14} class="sh-rail-ic" />
            {repeatOn && <span class="sh-quick-lbl">Starts</span>}
            {choices.map((c, i) => (
              <button
                key={c.label}
                type="button"
                class={`sh-qbtn ${pickedIdx === i && !showCustomTime ? 'on' : ''}`}
                title={c.label}
                data-track="send later (choice)"
                onClick={() => {
                  setTriggerOn(false);
                  setPickedIdx(i);
                  setShowCustomTime(false);
                }}
              >
                {shortLabels[i]}
              </button>
            ))}
            <button
              type="button"
              class={`sh-qbtn ${showCustomTime || pickedIdx === -1 ? 'on' : ''}`}
              data-track="send later (custom time)"
              onClick={() => {
                setTriggerOn(false);
                setPickedIdx(-1);
                setShowCustomTime((v) => !v);
              }}
            >
              Pick…
            </button>
          </div>
        ) : (
          <span class="sh-rail-mode">
            <Icon name={primaryIcon} size={14} /> {triggerOn ? 'Auto-send' : repeatOn ? 'Repeating' : 'Send later'}
          </span>
        )}

        <div class="sh-icons">
          {!expanded && (
            <>
              <button
                type="button"
                class={`sh-tb ${repeatOn ? 'on has-bar' : ''}`}
                data-track="schedule shelf (repeat)"
                aria-pressed={repeatOn}
                title="Repeat schedule"
                onClick={() => {
                  const next = !repeatOn;
                  setRepeatOn(next);
                  if (next) setTriggerOn(false);
                }}
              >
                <Icon name="repeat" size={13} />
                <span class="sh-tb-lbl">Repeat</span>
              </button>
              <button
                type="button"
                class={`sh-tb ${triggerOn ? 'on has-bar' : ''}`}
                data-track="schedule shelf (trigger)"
                aria-pressed={triggerOn}
                title="Event trigger (message, online, quiet)"
                onClick={() => {
                  const next = !triggerOn;
                  setTriggerOn(next);
                  if (next) setRepeatOn(false);
                }}
              >
                <Icon name="zap" size={13} />
                <span class="sh-tb-lbl">Auto</span>
              </button>
              <button
                type="button"
                class={`sh-tb ${untilOn ? 'on' : ''} ${hasUntil ? 'has-bar' : ''}`}
                data-track="schedule shelf (until)"
                aria-pressed={untilOn}
                title="Stop when… (keyword, reaction, reply, deadline, limit)"
                onClick={() => setUntilOn((v) => !v)}
              >
                <Icon name="stop" size={13} />
                <span class="sh-tb-lbl">Until{hasUntil ? ` ${untilCount}` : ''}</span>
              </button>
              <button
                type="button"
                class={`sh-tb ${guardOn ? 'on' : ''} ${hasGuard ? 'has-bar' : ''}`}
                data-track="schedule shelf (guard)"
                aria-pressed={guardOn}
                title="Guards & ask before sending"
                onClick={() => setGuardOn((v) => !v)}
              >
                <Icon name="filter" size={13} />
                <span class="sh-tb-lbl">Guard{hasGuard ? ` ${guardCount}` : ''}</span>
              </button>
              <span class="sh-sep" />
            </>
          )}
          <button
            type="button"
            class={`sh-ib ${expanded ? 'on' : ''}`}
            data-track="schedule shelf (expand)"
            aria-pressed={expanded}
            title={expanded ? 'Compact inline rows' : 'All automation rules (When / If / Until)'}
            aria-label={expanded ? 'Compact inline rows' : 'Expand all rules'}
            onClick={() => setExpanded((v) => !v)}
          >
            <Icon name={expanded ? 'shrink' : 'expand'} size={14} />
          </button>
          <button type="button" class="sh-ib" data-track="schedule shelf (close)" title="Close (Esc)" aria-label="Close schedule shelf" onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>

      {/* Tier 1: .mc-field-style hairline rows */}
      {!expanded && (
        <>
          {!triggerOn && (!repeatOn || cadence === 'interval') && showCustomTime && (
            <div class="sh-field">
              <span class="sh-lbl">
                <Icon name="calendar" size={13} /> {repeatOn ? 'Starts' : 'Time'}
              </span>
              <div class="sh-val">
                <DateTimePicker
                  variant="line"
                  value={customAt}
                  min={openedAt + MIN}
                  onChange={(ts) => {
                    setPickedIdx(-1);
                    setCustomAt(ts);
                  }}
                  aria-label="Send date and time"
                />
                <span class="sh-mono muted" title={tz}>
                  {tzShort}
                </span>
              </div>
            </div>
          )}

          {repeatOn && (
            <div class="sh-field">
              <span class="sh-lbl">
                <Icon name="repeat" size={13} /> Repeat
              </span>
              <div class="sh-val">{renderRepeatControls()}</div>
            </div>
          )}

          {triggerOn && (
            <div class="sh-field">
              <span class="sh-lbl">
                <Icon name="zap" size={13} /> Trigger
              </span>
              <div class="sh-val">{renderTriggerControls()}</div>
            </div>
          )}

          {untilOn && (
            <div class="sh-field">
              <span class="sh-lbl">
                <Icon name="stop" size={13} /> Until
              </span>
              <div class="sh-val">{renderUntilControls()}</div>
            </div>
          )}

          {guardOn && (
            <div class="sh-field">
              <span class="sh-lbl">
                <Icon name="filter" size={13} /> Guard
              </span>
              <div class="sh-val">{renderGuardControls()}</div>
            </div>
          )}
        </>
      )}

      {/* Tier 2: Progressive When -> If -> Until automation stack (single source of truth, no duplicate mode rail) */}
      {expanded && (
        <div class="sh-flow">
          <div class="sh-flow-row">
            <span class="sh-flow-k">When</span>
            <div class="sh-val">
              <Picker
                variant="line"
                aria-label="Schedule mode"
                title="When to send"
                value={triggerOn ? 'trigger' : repeatOn ? 'repeat' : 'once'}
                options={WHEN_MODE_OPTS}
                onChange={(v) => {
                  setTriggerOn(v === 'trigger');
                  setRepeatOn(v === 'repeat');
                }}
              />
              {triggerOn ? (
                renderTriggerControls()
              ) : repeatOn ? (
                renderRepeatControls()
              ) : (
                <DateTimePicker
                  variant="line"
                  value={pickedIdx >= 0 ? choices[pickedIdx].at : customAt}
                  min={openedAt + MIN}
                  onChange={(ts) => {
                    setPickedIdx(-1);
                    setCustomAt(ts);
                  }}
                  aria-label="Send date and time"
                />
              )}
            </div>
          </div>
          <div class="sh-flow-row">
            <span class="sh-flow-k">If</span>
            <div class="sh-val">{renderGuardControls()}</div>
          </div>
          <div class="sh-flow-row">
            <span class="sh-flow-k until">Until</span>
            <div class="sh-val">{renderUntilControls()}</div>
          </div>
        </div>
      )}

      {/* Compact footer bar: live next-sends preview / error + subtle secondary action (composer Send/Enter is the primary trigger) */}
      <div class="sh-foot">
        <span class={`sh-summary ${problem ? 'form-error' : 'muted'}`}>
          {problem
            ? problem
            : !canSend
              ? 'Write a message or attach a file below to schedule'
              : preview.length > 0
                ? `Next: ${preview.map((t) => whenWords(t, now)).join(' · ')}${deliverySuffix}`
                : triggerOn
                  ? `Ignores your own messages, bots, and history before now${deliverySuffix}`
                  : `Sends ${whenWords(spec.dueAt!, now)}${deliverySuffix}`}
        </span>
        <button
          type="button"
          class="sh-submit"
          data-track={`send later (${triggerOn ? 'auto' : repeatOn ? 'repeat' : 'once'})`}
          disabled={submitDisabled}
          onClick={() => void submit()}
        >
          <Icon name={primaryIcon} size={13} /> {primaryLabel}
          <span class="sh-enter" aria-hidden="true">
            ↵
          </span>
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ scheduled & auto-sends list (zero pills)

const STATE_WORDS: Record<P.ScheduledState, string> = {
  waiting: 'Waiting',
  paused: 'Paused',
  sending: 'Sending',
  held: 'Held',
  failed: 'Failed',
  sent: 'Sent',
  done: 'Done',
};

function ScheduledList({ conversationId, onClose }: { conversationId?: string; onClose: () => void }) {
  const [here, setHere] = useState(!!conversationId);
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => void loadScheduled(true), []);
  const all = scheduled.value;
  const items = (all ?? []).filter((x) => !here || x.conversationId === conversationId);
  return (
    <Modal title="Scheduled & auto-sends" onClose={onClose} wide>
      <div class="send-lists">
        {conversationId && (
          <div class="sched-tabs" role="tablist">
            <button class={here ? 'on' : ''} data-track="scheduled (here)" onClick={() => setHere(true)}>
              This chat
            </button>
            <button class={here ? '' : 'on'} data-track="scheduled (everywhere)" onClick={() => setHere(false)}>
              Everywhere
            </button>
          </div>
        )}
        {all === null ? <p class="muted">Loading…</p> : !items.length ? <p class="muted">Nothing scheduled or armed{here ? ' here' : ''}.</p> : null}
        <ul class="scheduled-list">
          {items.map((v) => (
            <ScheduledRow
              key={v.id}
              v={v}
              showPlace={!here}
              editing={editing === v.id}
              onEdit={(on) => setEditing(on ? v.id : null)}
              onOpen={() => (onClose(), go({ view: 'inbox', conv: v.conversationId, ...(v.messageId ? { msg: v.messageId } : {}) }))}
            />
          ))}
        </ul>
      </div>
    </Modal>
  );
}

function rowHeadline(v: P.ScheduledSendView, now: number): string {
  if (v.state === 'sent') return 'Sent';
  if (v.state === 'done') return 'Finished';
  const trig = v.trigger;
  if (trig && trig.kind !== 'time') return describeTrigger(trig);
  if (v.repeat) return `${describeRepeat(v.repeat)} · next ${whenWords(v.dueAt, now)}`;
  return whenWords(v.dueAt, now);
}

function rowIcon(v: P.ScheduledSendView): string {
  if (v.state === 'sent' || v.state === 'done') return 'check';
  if (v.state === 'failed' || v.state === 'held') return 'alert';
  if (v.state === 'paused') return 'pause';
  if (v.trigger && v.trigger.kind !== 'time') return 'zap';
  if (v.repeat) return 'repeat';
  return 'clock';
}

function ScheduledRow({ v, showPlace, editing, onEdit, onOpen }: { v: P.ScheduledSendView; showPlace: boolean; editing: boolean; onEdit: (on: boolean) => void; onOpen: () => void }) {
  metaRev.value;
  const c = db.conversations.get(v.conversationId);
  const acc = db.accounts.get(v.accountId);
  const [body, setBody] = useState(v.body);
  const [at, setAt] = useState(() => Math.max(v.dueAt, Date.now() + 5 * MIN));
  const [confirm, setConfirm] = useState(!!v.confirm);
  const isTimed = !v.trigger || v.trigger.kind === 'time';
  const problem = isTimed ? sendLaterProblem(at, Date.now()) : null;
  const hub = v.where === 'hub';
  const finished = v.state === 'sent' || v.state === 'done';
  const now = Date.now();

  const meta: string[] = [];
  if (v.trigger?.kind === 'message') {
    if (v.trigger.replyToTrigger) meta.push('replies to message');
    if (v.repeat?.unit === 'each') meta.push(`repeats (${durationWords(v.trigger.cooldownMs ?? SEND_LATER_COOLDOWN_DEFAULT_MS)} cooldown)`);
  }
  if (v.conditions?.length) {
    for (const cond of v.conditions) meta.push(describeCondition(cond));
    if (v.repeat && v.onMiss === 'skip') meta.push('skip on miss');
    else if (v.repeat && v.onMiss === 'stop') meta.push('stop on miss');
  }
  if (v.stopOn?.length) for (const s of v.stopOn) meta.push(describeStop(s));
  if (v.repeat?.maxSends) meta.push(`max ${v.repeat.maxSends}`);
  if (v.confirm) meta.push('ask first');
  if (v.sentCount) meta.push(`${v.sentCount} sent`);
  if (v.expiresAt && !finished) meta.push(`expires ${whenWords(v.expiresAt, now)}`);

  return (
    <li class={`scheduled-row ${v.state} ${v.where}`}>
      <div class="scheduled-head">
        <Icon name={rowIcon(v)} size={14} />
        <b>{rowHeadline(v, now)}</b>
        {showPlace && (
          <button class="link" data-track="scheduled (open)" onClick={onOpen}>
            {convTitle(c)}
          </button>
        )}
        <span class="muted small">
          {acc ? `${NETWORK_META[acc.network].name} · ${acc.label}` : ''}
          {v.silent ? ' · silently' : ''}
          {v.mentionReplied === false ? ' · no ping' : ''}
          {v.state !== 'waiting' && v.state !== 'sent' ? ` · ${STATE_WORDS[v.state]}` : ''}
        </span>
      </div>
      {meta.length > 0 && <p class="scheduled-meta">{meta.join(' · ')}</p>}
      {editing ? (
        <div class="scheduled-edit">
          <textarea rows={3} value={body} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
          {isTimed && <DateTimePicker value={at} min={Date.now() + MIN} onChange={setAt} aria-label="New send time" />}
          <label class="sh-chk">
            <input type="checkbox" checked={confirm} onChange={(e) => setConfirm((e.target as HTMLInputElement).checked)} />
            <span>Ask me before sending</span>
          </label>
          {isTimed && problem && <p class="form-error">{problem}</p>}
          <div class="later-actions">
            <button class="btn" onClick={() => onEdit(false)}>
              Keep as it was
            </button>
            <button
              class="btn primary"
              data-track="scheduled (save edit)"
              disabled={(isTimed && !!problem) || (!body.trim() && !v.files.length)}
              onClick={async () => {
                if (await editScheduled(v.id, { body, ...(isTimed ? { dueAt: at } : {}), confirm })) onEdit(false);
              }}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <p class="scheduled-body">
          {plainBody(v.body, c?.network ?? 'discord').slice(0, 280) || <em>No text</em>}
          {v.files.length > 0 && <em class="muted"> · {v.files.length === 1 ? v.files[0] : `${v.files.length} files`}</em>}
        </p>
      )}
      {v.note && <p class={`small ${v.state === 'failed' || v.state === 'held' ? 'form-error' : 'muted'}`}>{v.note}</p>}
      {!editing && v.state !== 'sending' && (
        <div class="scheduled-actions">
          {hub && !finished && (v.state === 'waiting' || v.state === 'paused') && (
            <button
              class="btn ghost small"
              data-track={v.state === 'paused' ? 'scheduled (resume)' : 'scheduled (pause)'}
              onClick={() => void editScheduled(v.id, { paused: v.state !== 'paused' })}
            >
              <Icon name={v.state === 'paused' ? 'play' : 'pause'} size={13} /> {v.state === 'paused' ? 'Resume' : 'Pause'}
            </button>
          )}
          {hub && !finished && (
            <button class="btn ghost small" data-track="scheduled (edit)" onClick={() => onEdit(true)}>
              <Icon name="pencil" size={13} /> Edit
            </button>
          )}
          {hub && !finished && (
            <button class="btn ghost small" data-track="scheduled (send now)" onClick={() => void sendScheduledNow(v.id)}>
              <Icon name="send" size={13} /> Send now
            </button>
          )}
          <button class="btn ghost small danger" data-track="scheduled (cancel)" onClick={() => void cancelScheduled(v)}>
            <Icon name="trash" size={13} /> {finished ? 'Dismiss' : 'Cancel'}
          </button>
        </div>
      )}
    </li>
  );
}

// ------------------------------------------------------------------ saved on Discord

function SavedList({ onClose }: { onClose: () => void }) {
  metaRev.value;
  const [page, setPage] = useState<P.SavedPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    loadSaved().then(setPage, (e) => setError((e as Error).message));
  }, []);
  const msgs = new Map((page?.messages ?? []).map((m) => [m.id, m]));
  const names = new Map((page?.identities ?? []).map((i) => [i.id, i.nickname || i.displayName || i.handle || '']));
  const who = (id: string | null) => (id && names.get(id)) || authorName(id);
  const now = Date.now();
  const more = async (account: string) => {
    const oldest = Math.min(...(page?.saved ?? []).filter((s) => s.accountId === account).map((s) => s.savedAt));
    try {
      setPage(await loadSaved({ account, before: oldest }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Modal title="Saved on Discord" onClose={onClose} wide>
      <div class="send-lists">
        {error && <p class="form-error">{error}</p>}
        {page?.errors.map((e) => <p class="muted small">{e.error}</p>)}
        {!page && !error && <p class="muted">Asking Discord…</p>}
        {page && !page.saved.length && <p class="muted">Nothing saved. Save a message from its menu: Save on Discord, or Remind Me.</p>}
        <ul class="scheduled-list">
          {page?.saved.map((s) => {
            const m = msgs.get(s.messageId);
            const c = s.conversationId ? db.conversations.get(s.conversationId) : null;
            const overdue = s.dueAt !== null && s.dueAt <= now;
            return (
              <li class={`scheduled-row ${overdue ? 'held' : ''}`}>
                <div class="scheduled-head">
                  <Icon name={s.dueAt !== null ? 'clock' : 'star'} size={14} />
                  <b>{m ? who(m.authorId) : (s.summary?.author ?? 'A message')}</b>
                  <span class="muted small">
                    {c ? convTitle(c) : (s.summary?.place ?? '')}
                    {s.dueAt !== null ? ` · ${overdue ? 'was due' : 'reminds you'} ${whenWords(s.dueAt, now)}` : ''}
                  </span>
                </div>
                <p class="scheduled-body">{m ? plainBody(m.body, m.network).slice(0, 280) || <em>No text</em> : (s.summary?.text ?? <em class="muted">Not loaded here yet</em>)}</p>
                {s.note && <p class="muted small">{s.note}</p>}
                <div class="scheduled-actions">
                  {s.conversationId && (
                    <button class="btn ghost small" data-track="saved (open)" onClick={() => (onClose(), go({ view: 'inbox', conv: s.conversationId!, msg: s.messageId }))}>
                      <Icon name="external" size={13} /> Open
                    </button>
                  )}
                  <button
                    class="btn ghost small danger"
                    data-track="saved (remove)"
                    onClick={async () => {
                      await unsaveOnNetwork({ id: s.messageId });
                      setPage((p) => p && { ...p, saved: p.saved.filter((x) => x.messageId !== s.messageId) });
                    }}
                  >
                    <Icon name="trash" size={13} /> Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
        {page?.more.map((a) => (
          <button class="btn" data-track="saved (more)" onClick={() => void more(a)}>
            More from {db.accounts.get(a)?.label ?? 'Discord'}
          </button>
        ))}
      </div>
    </Modal>
  );
}
