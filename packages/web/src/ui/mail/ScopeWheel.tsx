/**
 * A scope picker on one line (docs/mail.md, "Whose mail"): the choice in use shows with a dropdown chevron and any
 * broken-account warning badge directly on the trigger. Clicking or tapping opens the full picker menu (all accounts,
 * unread counts, and any account problems); right-click also opens it. Mouse wheel, vertical drag, and arrow keys
 * remain quick shortcuts to step through choices, sliding the words as it turns.
 */
import { useRef } from 'preact/hooks';
import { contextMenu } from '../ContextMenu.tsx';
import { Icon } from '../icons.tsx';

export interface WheelItem {
  key: string;
  label: string;
  /** Any CSS background: an account's colour, or every colour at once. */
  dot?: string;
  /** What is wrong, when something is: surfaced as a warning badge on the trigger. */
  warn?: string | null;
}

const ROW = 18;
/** Pixels of drag, and of mouse wheel, per step. */
const DRAG_STEP = 24;
const WHEEL_STEP = 60;

/** What a click/tap on ScopeWheel should do: open the picker menu when available, unless a vertical drag just turned it. */
export function scopeWheelClickAction(o: { hasMenu: boolean; turned: boolean; shiftKey: boolean }): 'none' | 'menu' | 'next' | 'prev' {
  if (o.turned) return 'none';
  if (o.hasMenu) return 'menu';
  return o.shiftKey ? 'prev' : 'next';
}

/** Accessible label and tooltip for the ScopeWheel trigger, surfacing any broken-account warning directly. */
export function scopeWheelTip(label: string, cur: WheelItem | undefined, hasMenu: boolean): string {
  const name = cur?.label ?? '';
  if (cur?.warn) return `${label}: ${name} — ${cur.warn}`;
  return hasMenu ? `${label}: ${name}. Click to choose, scroll or drag to switch` : `${label}: ${name}. Click, scroll or drag to switch`;
}

export function ScopeWheel({ items, at, pick, label, onMenu, track }: { items: WheelItem[]; at: number; pick: (key: string) => void; label: string; onMenu?: (from: HTMLElement) => void; track: string }) {
  const n = items.length;
  const btn = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ y: number; moved: number; id: number } | null>(null);
  const wheelSum = useRef(0);
  const turned = useRef(false);

  const step = (d: number) => {
    if (n < 2) return;
    pick(items[(((at + d) % n) + n) % n].key);
  };

  const cur = items[at] ?? items[0];
  const expanded = !!(onMenu && btn.current && contextMenu.value?.from === btn.current);
  const tip = scopeWheelTip(label, cur, !!onMenu);
  return (
    <button
      ref={btn}
      class={`scope-wheel${cur?.warn ? ' has-warn' : ''}`}
      type="button"
      title={tip}
      aria-label={tip}
      aria-haspopup={onMenu ? 'menu' : undefined}
      aria-expanded={onMenu ? expanded : undefined}
      data-track={track}
      onPointerDown={(e) => {
        (e as PointerEvent & { longPressTaken?: boolean }).longPressTaken = true;
        drag.current = { y: e.clientY, moved: 0, id: e.pointerId };
        turned.current = false;
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dy = e.clientY - d.y;
        if (!d.moved && Math.abs(dy) < 6) return;
        if (!d.moved) (e.currentTarget as HTMLElement).setPointerCapture(d.id);
        const steps = Math.trunc(dy / DRAG_STEP);
        if (steps !== d.moved) {
          // Dragging up brings the next one up, as a wheel turns.
          step(d.moved - steps);
          d.moved = steps || d.moved;
          turned.current = true;
        }
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onTouchStart={(e) => e.stopPropagation()}
      onWheel={(e) => {
        e.preventDefault();
        wheelSum.current += e.deltaY;
        if (Math.abs(wheelSum.current) < WHEEL_STEP) return;
        step(Math.sign(wheelSum.current));
        wheelSum.current = 0;
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') (e.preventDefault(), step(1));
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') (e.preventDefault(), step(-1));
      }}
      onClick={(e) => {
        const action = scopeWheelClickAction({ hasMenu: !!onMenu, turned: turned.current, shiftKey: e.shiftKey });
        turned.current = false;
        if (action === 'menu') onMenu!(e.currentTarget as HTMLElement);
        else if (action === 'next') step(1);
        else if (action === 'prev') step(-1);
      }}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        onMenu(e.currentTarget as HTMLElement);
      }}
    >
      {/* As wide as the choice in use; the reel slides over it. */}
      <span class="scope-cell">
        <span class="scope-size" aria-hidden="true">
          <Row it={cur} />
        </span>
        <span class="scope-win">
          <span class="scope-reel" style={{ transform: `translateY(${-at * ROW}px)` }}>
            {items.map((it, i) => (
              <Row it={it} dim={i !== at} />
            ))}
          </span>
        </span>
      </span>
      {cur?.warn && (
        <span class="scope-warn" title={cur.warn} aria-hidden="true">
          <Icon name="alert" size={12} />
        </span>
      )}
      {onMenu ? (
        <span class="scope-chevron" aria-hidden="true">
          <Icon name="chevronDown" size={12} />
        </span>
      ) : (
        n > 1 && (
          <span class="scope-dots" aria-hidden="true">
            {items.map((_, i) => (
              <span class={i === at ? 'on' : ''} />
            ))}
          </span>
        )
      )}
    </button>
  );
}

function Row({ it, dim }: { it: WheelItem; dim?: boolean }) {
  return (
    <span class={`scope-row${dim ? ' dim' : ''}`}>
      {it.dot && <span class={`mail-acc-dot${it.warn ? ' warn' : ''}`} style={{ background: it.dot }} />}
      <span class="scope-label">{it.label}</span>
    </span>
  );
}
