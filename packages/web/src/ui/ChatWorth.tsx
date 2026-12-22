/**
 * Top-bar passive chat worth badge & breakdown popover (ConvHeader).
 *
 * Shows the conversation's estimated endorsed-value multiplier (e.g. `1.2×`), with a quiet uncertainty
 * dot only when passive behavior alone is ambiguous (`highUncertainty`). Clicking opens a breakdown of
 * how worth is calculated (proactive opens, two-way engagement, closeness bond, peer circle, rules, ratings)
 * and lets you answer once to cut uncertainty immediately — zero inbox nags or composer banners.
 */
import { useEffect, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { formatEstTime } from '@dither-chat/protocol';
import { api } from '../state.ts';
import { Menu } from './bits.tsx';
import styles from './ChatWorth.module.css';

const CHOICES: readonly { id: 'more' | 'worth' | 'less' | 'waste'; label: string }[] = [
  { id: 'more', label: 'Way more' },
  { id: 'worth', label: 'Worth it' },
  { id: 'less', label: 'Less' },
  { id: 'waste', label: 'Waste' },
];

const CACHE_MS = 60_000;
const worthCache = new Map<string, { view: P.ConversationWorthView; at: number }>();

async function fetchWorth(convId: string, personId?: string | null): Promise<P.ConversationWorthView | null> {
  const key = `${convId}|${personId ?? ''}`;
  const hit = worthCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.view;
  try {
    const qs = personId ? `?person=${encodeURIComponent(personId)}` : '';
    const view = await api<P.ConversationWorthView>(`/api/attention/worth/${encodeURIComponent(convId)}${qs}`);
    worthCache.set(key, { view, at: Date.now() });
    if (worthCache.size > 120) {
      const oldest = worthCache.keys().next().value;
      if (oldest) worthCache.delete(oldest);
    }
    return view;
  } catch {
    return null;
  }
}

function WorthPopover({
  convId,
  personId,
  initial,
  onUpdate,
}: {
  convId: string;
  personId?: string | null;
  initial: P.ConversationWorthView | null;
  onUpdate: (next: P.ConversationWorthView) => void;
}) {
  const [view, setView] = useState<P.ConversationWorthView | null>(initial);
  const [busy, setBusy] = useState(false);
  const [delta, setDelta] = useState<{ before: number; after: number } | null>(null);

  useEffect(() => {
    if (view) return;
    let live = true;
    void fetchWorth(convId, personId).then((v) => {
      if (live && v) {
        setView(v);
        onUpdate(v);
      }
    });
    return () => {
      live = false;
    };
  }, [convId, personId]);

  if (!view) return <div class={`${styles.popover} ${styles.loading}`}>Calculating chat worth…</div>;

  const rate = async (rating: 'more' | 'worth' | 'less' | 'waste') => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api<P.ConversationWorthAnswerResult>(`/api/attention/worth/${encodeURIComponent(convId)}`, {
        method: 'POST',
        body: { rating, ...(personId ? { person: personId } : {}), ...(view.questionId ? { questionId: view.questionId } : {}) },
      });
      const key = `${convId}|${personId ?? ''}`;
      worthCache.set(key, { view: res.worth, at: Date.now() });
      setView(res.worth);
      setDelta({ before: res.beforeMult, after: res.afterMult });
      onUpdate(res.worth);
    } catch {
      // Keep previous view on error.
    } finally {
      setBusy(false);
    }
  };

  const spent = view.recentMin ? formatEstTime(view.recentMin).replace(/^~/, '') : null;

  return (
    <div class={styles.popover} data-worth-pop>
      <div class={styles.header}>
        <div>
          <div class={styles.title}>Estimated chat worth</div>
          <div class={styles.range}>
            Range {view.range[0].toFixed(1)}×–{view.range[1].toFixed(1)}× ·{' '}
            <span class={view.highUncertainty ? styles.highUncertainty : ''}>
              {view.highUncertainty ? `high uncertainty (${view.uncertaintyPct}%)` : `uncertainty ${view.uncertaintyPct}%`}
            </span>
          </div>
        </div>
        <span class={styles.multiplier} data-worth-mult>
          {view.multiplier.toFixed(1)}×
        </span>
      </div>

      <div class={styles.section}>How it’s calculated</div>
      <ul class={styles.factors}>
        {view.factors.map((f, i) => (
          <li key={i} class={`${styles.factor} ${f.effect === 'neutral' ? '' : styles[f.effect]}`}>
            <span class={styles.mark} aria-hidden="true">
              {f.effect === 'up' ? '↑' : f.effect === 'down' ? '↓' : '·'}
            </span>
            <span class={styles.body}>
              <b>{f.label}</b>
              <small>{f.detail}</small>
            </span>
          </li>
        ))}
      </ul>

      <div class={`${styles.calibration} ${view.highUncertainty ? styles.highlighted : ''}`}>
        <div class={styles.prompt}>
          {view.highUncertainty
            ? spent
              ? `You spent ~${spent} here recently — worth it?`
              : 'High uncertainty here — worth your time?'
            : 'Calibrate this chat'}
        </div>
        <div class={styles.hint}>
          {delta ? (
            <span class={styles.saved} data-worth-saved>
              Updated <b>{delta.before.toFixed(1)}×</b> → <b>{delta.after.toFixed(1)}×</b> · uncertainty now {view.uncertaintyPct}%
            </span>
          ) : (
            <span>Answering once cuts uncertainty by ~{view.dropPct}%</span>
          )}
        </div>
        <div class={styles.choices}>
          {CHOICES.map((c) => (
            <button
              key={c.id}
              type="button"
              class="chip-btn"
              disabled={busy}
              data-worth-choice={c.id}
              data-track={`chat worth ${c.id}`}
              onClick={() => void rate(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Quiet top-bar chat worth button + popover (`1.2×` with subtle `?` dot only when uncertainty is high). */
export function WorthMenu({ c, personId }: { c: P.ConversationView; personId?: string | null }) {
  const [view, setView] = useState<P.ConversationWorthView | null>(() => {
    const hit = worthCache.get(`${c.id}|${personId ?? ''}`);
    return hit && Date.now() - hit.at < CACHE_MS ? hit.view : null;
  });

  useEffect(() => {
    let live = true;
    void fetchWorth(c.id, personId).then((v) => {
      if (live && v) setView(v);
    });
    return () => {
      live = false;
    };
  }, [c.id, personId]);

  const label = view ? `${view.multiplier.toFixed(1)}×` : '·×';
  const title = view
    ? view.highUncertainty
      ? `Chat worth ~${view.multiplier.toFixed(1)}× (high uncertainty — click to inspect or calibrate)`
      : `Chat worth ~${view.multiplier.toFixed(1)}× (click to see how it’s calculated)`
    : 'Chat worth estimate';

  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        <button
          type="button"
          class={`hdr-btn ${styles.button} phone-hide ${view?.highUncertainty ? styles.uncertain : ''}`}
          data-track="chat worth"
          data-worth-btn
          title={title}
          aria-label={title}
          onClick={toggle}
        >
          <span class={styles.value}>{label}</span>
          {view?.highUncertainty && <span class={styles.question} aria-hidden="true">?</span>}
        </button>
      )}
    >
      {() => <WorthPopover convId={c.id} personId={personId} initial={view} onUpdate={setView} />}
    </Menu>
  );
}
