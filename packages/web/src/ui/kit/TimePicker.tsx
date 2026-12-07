/**
 * Universal drag-and-click `<TimePicker>` and `<DateTimePicker>` built on `<Picker>` (`UI_DESIGN_PRINCIPLES.md`).
 * Replaces inconsistent browser `<input type="time">` and `<input type="datetime-local">` widgets across desktop and phone.
 */
import { useMemo, useState } from 'preact/hooks';
import { Icon } from '../icons.tsx';
import { Picker } from './Picker.tsx';
import {
  addLocalDays,
  buildDateOptions,
  buildHourOptions,
  buildMinuteOptions,
  combineDateAndTime,
  formatShortDate,
  formatTimeHM,
  monthCalendarCells,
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
        onChange={(m) => onChange(formatTimeHM(hour, m))}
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
  const todayMs = useMemo(() => startOfLocalDay(Date.now()), []);
  const selectedDayMs = startOfLocalDay(value);
  const d = new Date(value);
  const hm = formatTimeHM(d.getHours(), d.getMinutes());

  const minDayMs = min !== undefined ? startOfLocalDay(min) : undefined;
  const maxDayMs = max !== undefined ? startOfLocalDay(max) : undefined;

  const [viewMonth, setViewMonth] = useState(() => ({ year: d.getFullYear(), month: d.getMonth() }));

  const dateOpts = useMemo(() => buildDateOptions(selectedDayMs, todayMs, minDayMs, maxDayMs, 30), [selectedDayMs, todayMs, minDayMs, maxDayMs]);
  const cells = useMemo(() => monthCalendarCells(viewMonth.year, viewMonth.month, minDayMs, maxDayMs), [viewMonth.year, viewMonth.month, minDayMs, maxDayMs]);

  const clampTs = (ts: number) => {
    let out = ts;
    if (min !== undefined && out < min) out = min;
    if (max !== undefined && out > max) out = max;
    return out;
  };

  const pickDay = (dayMs: number) => {
    const picked = new Date(dayMs);
    setViewMonth({ year: picked.getFullYear(), month: picked.getMonth() });
    onChange(clampTs(combineDateAndTime(dayMs, hm)));
  };

  const shiftMonth = (delta: number) => {
    setViewMonth((prev) => {
      const next = new Date(prev.year, prev.month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  const tomorrowMs = addLocalDays(todayMs, 1);
  const nextWeekMs = addLocalDays(todayMs, 7);

  return (
    <span class={`kit-dt ${cls ?? ''}`} role="group" aria-label={ariaLabel}>
      <Picker
        value={selectedDayMs}
        options={dateOpts}
        onChange={pickDay}
        stepPx={22}
        variant={variant}
        disabled={disabled}
        aria-label={`${ariaLabel} date`}
        title="Date (drag sideways to scrub days, click for calendar)"
        placeholder={formatShortDate(selectedDayMs, todayMs)}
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
            <div class="kit-cal-grid">
              {cells.map((c) => {
                const isSel = c.dayStartMs === selectedDayMs;
                const isToday = c.dayStartMs === todayMs;
                return (
                  <button
                    key={c.dayStartMs}
                    type="button"
                    disabled={c.disabled}
                    class={`kit-cal-day ${!c.inMonth ? 'out' : ''} ${isSel ? 'on' : ''} ${isToday ? 'today' : ''}`}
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
      <TimePicker value={hm} onChange={(nextHm) => onChange(clampTs(combineDateAndTime(selectedDayMs, nextHm)))} minuteStep={minuteStep} variant={variant} disabled={disabled} aria-label={`${ariaLabel} time`} />
    </span>
  );
}
