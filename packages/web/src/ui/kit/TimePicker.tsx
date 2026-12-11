/**
 * Universal drag-and-click `<TimePicker>`, `<DatePicker>`, and `<DateTimePicker>` built on `<Picker>`
 * (`UI_DESIGN_PRINCIPLES.md`). Replaces inconsistent browser `<input type="time">`, `<input type="date">`,
 * and `<input type="datetime-local">` widgets across desktop and phone.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Icon } from '../icons.tsx';
import { Picker } from './Picker.tsx';
import {
  addLocalDays,
  buildDateOptions,
  buildHourOptions,
  buildMinuteOptions,
  combineDateAndTime,
  formatLocalISODate,
  formatShortDate,
  formatTimeHM,
  monthCalendarCells,
  parseLocalISODate,
  parseTimeHM,
  startOfLocalDay,
} from './scrub.ts';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

interface TimePickerProps {
  /** Local wall-clock time as `"HH:MM"` (24h). */
  value: string;
  onChange: (hm: string) => void;
  /** Minute step for click grid & scrub (default 5). */
  minuteStep?: number;
  variant?: 'box' | 'line';
  disabled?: boolean;
  'aria-label'?: string;
  class?: string;
}

export function TimePicker({ value, onChange, minuteStep = 5, variant = 'box', disabled = false, 'aria-label': ariaLabel = 'Time', class: cls }: TimePickerProps) {
  const { hour, minute } = parseTimeHM(value);
  const hourOpts = useMemo(() => buildHourOptions(), []);
  const minOpts = useMemo(() => buildMinuteOptions(minuteStep, minute), [minuteStep, minute]);

  return (
    <span class={`kit-time kit-time-${variant} ${cls ?? ''}`} role="group" aria-label={ariaLabel}>
      <Picker
        value={hour}
        options={hourOpts}
        onChange={(h) => onChange(formatTimeHM(h, minute))}
        wrap
        stepPx={18}
        columns={6}
        variant={variant}
        mono
        hideCaret
        disabled={disabled}
        aria-label={`${ariaLabel} hour`}
        title="Hour (drag sideways to scrub, click to pick)"
        class="kit-time-part"
      />
      <span class="kit-time-sep" aria-hidden="true">
        :
      </span>
      <Picker
        value={minute}
        options={minOpts}
        onChange={(m, wrapDelta) => onChange(formatTimeHM(hour + (wrapDelta ?? 0), m))}
        wrap
        stepPx={18}
        columns={4}
        variant={variant}
        mono
        hideCaret
        disabled={disabled}
        aria-label={`${ariaLabel} minute`}
        title="Minute (drag sideways to scrub, click to pick)"
        class="kit-time-part"
      />
    </span>
  );
}

interface CalendarPickerFieldProps {
  /** Selected local midnight ms, or null if empty. */
  selectedDayMs: number | null;
  todayMs: number;
  minDayMs?: number;
  maxDayMs?: number;
  variant: 'box' | 'line';
  disabled: boolean;
  ariaLabel: string;
  placeholder?: string;
  clearable?: boolean;
  class?: string;
  onPickDay: (dayMs: number) => void;
  onClear?: () => void;
}

function CalendarPickerField({
  selectedDayMs,
  todayMs,
  minDayMs,
  maxDayMs,
  variant,
  disabled,
  ariaLabel,
  placeholder,
  clearable = false,
  class: cls,
  onPickDay,
  onClear,
}: CalendarPickerFieldProps) {
  const anchorMs = selectedDayMs ?? todayMs;
  const anchorDate = new Date(anchorMs);
  const [viewMonth, setViewMonth] = useState(() => ({ year: anchorDate.getFullYear(), month: anchorDate.getMonth() }));
  const [focusDayMs, setFocusDayMs] = useState(anchorMs);
  const calGridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const picked = new Date(anchorMs);
    setViewMonth({ year: picked.getFullYear(), month: picked.getMonth() });
    setFocusDayMs(anchorMs);
  }, [anchorMs]);

  const dateOpts = useMemo(() => buildDateOptions(anchorMs, todayMs, minDayMs, maxDayMs, 30), [anchorMs, todayMs, minDayMs, maxDayMs]);
  const cells = useMemo(() => monthCalendarCells(viewMonth.year, viewMonth.month, minDayMs, maxDayMs), [viewMonth.year, viewMonth.month, minDayMs, maxDayMs]);

  const pickDay = (dayMs: number) => {
    const picked = new Date(dayMs);
    setViewMonth({ year: picked.getFullYear(), month: picked.getMonth() });
    setFocusDayMs(dayMs);
    onPickDay(dayMs);
  };

  const shiftMonth = (delta: number) => {
    setViewMonth((prev) => {
      const next = new Date(prev.year, prev.month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  const moveCalendarFocus = (targetMs: number) => {
    let clamped = targetMs;
    if (minDayMs !== undefined && clamped < minDayMs) clamped = minDayMs;
    if (maxDayMs !== undefined && clamped > maxDayMs) clamped = maxDayMs;
    const nd = new Date(clamped);
    setViewMonth({ year: nd.getFullYear(), month: nd.getMonth() });
    setFocusDayMs(clamped);
    requestAnimationFrame(() => {
      calGridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${clamped}"]`)?.focus();
    });
  };

  const onCalendarKeyDown = (e: KeyboardEvent) => {
    let nextMs: number | null = null;
    const cur = new Date(focusDayMs);
    if (e.key === 'ArrowLeft') nextMs = addLocalDays(focusDayMs, -1);
    else if (e.key === 'ArrowRight') nextMs = addLocalDays(focusDayMs, 1);
    else if (e.key === 'ArrowUp') nextMs = addLocalDays(focusDayMs, -7);
    else if (e.key === 'ArrowDown') nextMs = addLocalDays(focusDayMs, 7);
    else if (e.key === 'Home') nextMs = addLocalDays(focusDayMs, -cur.getDay());
    else if (e.key === 'End') nextMs = addLocalDays(focusDayMs, 6 - cur.getDay());
    else if (e.key === 'PageUp') nextMs = new Date(cur.getFullYear(), cur.getMonth() - 1, cur.getDate()).getTime();
    else if (e.key === 'PageDown') nextMs = new Date(cur.getFullYear(), cur.getMonth() + 1, cur.getDate()).getTime();
    if (nextMs === null) return;
    e.preventDefault();
    moveCalendarFocus(nextMs);
  };

  const tomorrowMs = addLocalDays(todayMs, 1);
  const nextWeekMs = addLocalDays(todayMs, 7);

  return (
    <Picker
      value={selectedDayMs ?? -1}
      options={dateOpts}
      onChange={pickDay}
      stepPx={22}
      variant={variant}
      disabled={disabled}
      class={cls}
      aria-label={ariaLabel}
      title="Date (drag sideways to scrub days, click for calendar)"
      placeholder={selectedDayMs !== null ? formatShortDate(selectedDayMs, todayMs) : (placeholder ?? 'Pick date')}
      hideList
      header={(close) => (
        <div class="kit-cal">
          <div class="kit-cal-quick">
            {[
              { label: 'Today', ms: todayMs },
              { label: 'Tomorrow', ms: tomorrowMs },
              { label: '+1 week', ms: nextWeekMs },
            ].map((q) => {
              const off = (minDayMs !== undefined && q.ms < minDayMs) || (maxDayMs !== undefined && q.ms > maxDayMs);
              return (
                <button
                  key={q.label}
                  type="button"
                  class={`kit-cal-qbtn ${q.ms === selectedDayMs ? 'on' : ''}`}
                  disabled={off}
                  onClick={() => {
                    pickDay(q.ms);
                    close();
                  }}
                >
                  {q.label}
                </button>
              );
            })}
            {clearable && selectedDayMs !== null && onClear && (
              <button
                type="button"
                class="kit-cal-qbtn"
                onClick={() => {
                  onClear();
                  close();
                }}
              >
                Clear
              </button>
            )}
          </div>
          <div class="kit-cal-head">
            <button type="button" class="kit-cal-nav" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
              <Icon name="chevronLeft" size={14} />
            </button>
            <span class="kit-cal-title">
              {MONTH_NAMES[viewMonth.month]} {viewMonth.year}
            </span>
            <button type="button" class="kit-cal-nav" aria-label="Next month" onClick={() => shiftMonth(1)}>
              <Icon name="chevronRight" size={14} />
            </button>
          </div>
          <div class="kit-cal-dow">
            {DOW.map((n) => (
              <span key={n}>{n}</span>
            ))}
          </div>
          <div ref={calGridRef} class="kit-cal-grid" role="grid" aria-label={`${MONTH_NAMES[viewMonth.month]} ${viewMonth.year}`} onKeyDown={onCalendarKeyDown}>
            {cells.map((c) => {
              const isSel = selectedDayMs !== null && c.dayStartMs === selectedDayMs;
              const isToday = c.dayStartMs === todayMs;
              const isFocus = c.dayStartMs === focusDayMs;
              return (
                <button
                  key={c.dayStartMs}
                  type="button"
                  data-day={c.dayStartMs}
                  data-kit-focus={isFocus ? '' : undefined}
                  tabIndex={isFocus ? 0 : -1}
                  disabled={c.disabled}
                  aria-selected={isSel}
                  class={`kit-cal-day ${!c.inMonth ? 'out' : ''} ${isSel ? 'on' : ''} ${isToday ? 'today' : ''}`}
                  onFocus={() => setFocusDayMs(c.dayStartMs)}
                  onClick={() => {
                    pickDay(c.dayStartMs);
                    close();
                  }}
                >
                  {c.dayOfMonth}
                </button>
              );
            })}
          </div>
        </div>
      )}
    />
  );
}

interface DatePickerProps {
  /** Local ISO date `"YYYY-MM-DD"`, or `""` when unset. */
  value: string;
  onChange: (isoDate: string) => void;
  min?: string;
  max?: string;
  placeholder?: string;
  clearable?: boolean;
  variant?: 'box' | 'line';
  disabled?: boolean;
  'aria-label'?: string;
  class?: string;
}

export function DatePicker({
  value,
  onChange,
  min,
  max,
  placeholder = 'Any date',
  clearable = true,
  variant = 'box',
  disabled = false,
  'aria-label': ariaLabel = 'Date',
  class: cls,
}: DatePickerProps) {
  const todayMs = startOfLocalDay(Date.now());
  const selectedDayMs = parseLocalISODate(value);
  const minDayMs = parseLocalISODate(min) ?? undefined;
  const maxDayMs = parseLocalISODate(max) ?? undefined;

  return (
    <CalendarPickerField
      selectedDayMs={selectedDayMs}
      todayMs={todayMs}
      minDayMs={minDayMs}
      maxDayMs={maxDayMs}
      variant={variant}
      disabled={disabled}
      ariaLabel={ariaLabel}
      placeholder={placeholder}
      clearable={clearable}
      class={cls}
      onPickDay={(dayMs) => onChange(formatLocalISODate(dayMs))}
      onClear={() => onChange('')}
    />
  );
}

interface DateTimePickerProps {
  /** Selected timestamp in epoch milliseconds. */
  value: number;
  onChange: (ts: number) => void;
  min?: number;
  max?: number;
  minuteStep?: number;
  variant?: 'box' | 'line';
  disabled?: boolean;
  'aria-label'?: string;
  class?: string;
}

export function DateTimePicker({
  value,
  onChange,
  min,
  max,
  minuteStep = 5,
  variant = 'box',
  disabled = false,
  'aria-label': ariaLabel = 'Date and time',
  class: cls,
}: DateTimePickerProps) {
  const todayMs = startOfLocalDay(Date.now());
  const selectedDayMs = startOfLocalDay(value);
  const d = new Date(value);
  const hm = formatTimeHM(d.getHours(), d.getMinutes());

  const minDayMs = min !== undefined ? startOfLocalDay(min) : undefined;
  const maxDayMs = max !== undefined ? startOfLocalDay(max) : undefined;

  const clampTs = (ts: number) => {
    let out = ts;
    if (min !== undefined && out < min) out = min;
    if (max !== undefined && out > max) out = max;
    return out;
  };

  return (
    <span class={`kit-dt ${cls ?? ''}`} role="group" aria-label={ariaLabel}>
      <CalendarPickerField
        selectedDayMs={selectedDayMs}
        todayMs={todayMs}
        minDayMs={minDayMs}
        maxDayMs={maxDayMs}
        variant={variant}
        disabled={disabled}
        ariaLabel={`${ariaLabel} date`}
        onPickDay={(dayMs) => onChange(clampTs(combineDateAndTime(dayMs, hm)))}
      />
      <TimePicker value={hm} onChange={(nextHm) => onChange(clampTs(combineDateAndTime(selectedDayMs, nextHm)))} minuteStep={minuteStep} variant={variant} disabled={disabled} aria-label={`${ariaLabel} time`} />
    </span>
  );
}
