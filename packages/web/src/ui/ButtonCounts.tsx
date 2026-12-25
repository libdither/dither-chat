/**
 * Settings → Usage (docs/button-counts.md): whether this device counts which buttons are pressed, and the most
 * pressed ones on the hub over a week or a month, by kind of device.
 */
import { useEffect, useState } from 'preact/hooks';
import { useSectionVisible } from './useSectionVisible.ts';
import { clickTotals, countingClicks, forgetClicks, loadClickTotals, setCountingClicks } from '../clicklog.ts';
import { phone } from '../phone.ts';
import { askConfirm } from '../confirm.ts';
import { connected, toast } from '../state.ts';
import { Icon } from './icons.tsx';
import { Segmented } from './kit/index.ts';
import { Loading } from './Loader.tsx';

/** Rows shown until asked for all. */
const SHOWN = 25;
// Without the hub, the orb already says so (Offline.tsx): no toast over the page's header as well.
const failed = (e: any) => connected.value && toast({ kind: 'error', title: 'Button counts', body: String(e?.message ?? e) });

export function UsageSettings() {
  const { section, visible } = useSectionVisible();
  const on = countingClicks();
  const [days, setDays] = useState(7);
  const [all, setAll] = useState(false);
  useEffect(() => { if (visible) void loadClickTotals(days).catch(failed); }, [visible, days, on]);
  const v = clickTotals.value?.days === days ? clickTotals.value : null;
  const keys = v?.keys ?? [];
  const shown = all ? keys : keys.slice(0, SHOWN);
  const n = (x: number | undefined) => (x ? x.toLocaleString() : '–');
  return (
    <section class="set-block" id="set-usage" ref={section}>
      <h3>Usage</h3>
      <label class="toggle-row">
        <input type="checkbox" checked={on} onChange={(e) => setCountingClicks((e.target as HTMLInputElement).checked)} />
        <span>
          <b>Count which buttons I press</b>
          <small>
            On this {phone.value ? 'phone' : 'computer'} only: switch it on on each device you want counted. How many times a day each button is pressed, on which page, and
            whether on a phone or a desktop. Never names, messages, people or places. Kept on your hub, sent nowhere else. Off: nothing is counted.
          </small>
        </span>
      </label>
      {(on || keys.length > 0) && (
        <>
          <div class="set-rule">
            <span class="set-rule-label">Most pressed</span>
            <div class="btn-row">
              <Segmented
                aria-label="Usage range"
                value={days}
                onChange={setDays}
                options={[7, 30].map((d) => ({ value: d, label: `${d} days`, dataTrack: `usage table (${d} days)` }))}
              />
              <button class="icon-btn small" data-track="usage table (refresh)" title="Count again" aria-label="Count again" onClick={() => void loadClickTotals(days).catch(failed)}>
                <Icon name="refresh" size={13} />
              </button>
            </div>
          </div>
          {!v ? (
            <Loading inline label="Loading…" />
          ) : !keys.length ? (
            <p class="set-help">Nothing counted in the last {days} days yet.</p>
          ) : (
            <div class="activity-table-wrap">
              <table class="activity-table clicks-table">
                <thead>
                  <tr>
                    <th>Button</th>
                    <th>Phone</th>
                    <th>Desktop</th>
                    <th>All</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((k) => (
                    <tr>
                      <td title={k.key}>{k.key}</td>
                      <td>{n(k.phone)}</td>
                      <td>{n(k.desktop)}</td>
                      <td>{n(k.n)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {v && keys.length > 0 && (
            <p class="set-help">
              {v.total.toLocaleString()} presses since {new Date(`${v.since}T12:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}. A page's "other" is buttons
              without a name yet.
            </p>
          )}
          <div class="btn-row">
            {!all && keys.length > SHOWN && (
              <button class="btn ghost small" onClick={() => setAll(true)}>
                Show all {keys.length}
              </button>
            )}
            <button
              class="btn ghost small danger"
              disabled={!v}
              onClick={() => {
                void askConfirm({
                  title: 'Forget button counts?',
                  body: 'Forget every button count on the hub, from every device?',
                  confirmLabel: 'Forget counts',
                  danger: true,
                }).then((ok) => ok && void forgetClicks().catch(failed));
              }}
            >
              <Icon name="trash" size={13} /> Forget…
            </button>
          </div>
        </>
      )}
    </section>
  );
}
