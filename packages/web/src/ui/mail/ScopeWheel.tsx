/**
 * A compact scope switcher on one line (docs/mail.md, "Whose mail"): click to open a stationary same-width popup,
 * or drag/scroll to roll through platforms or accounts on a bounded drum. A right-click opens the rich account menu
 * with unread counts and trouble details. Dots beside it say how many choices there are and which one is active.
 */
import { useMemo } from 'preact/hooks';
import { Icon } from '../icons.tsx';
import { LazyPicker } from '../kit/lazy.tsx';
import type { PickerOption } from '../kit/scrub.ts';

export interface WheelItem {
  key: string;
  label: string;
  /** Any CSS background: an account's colour, or every colour at once. */
  dot?: string;
  /** What is wrong, when something is: a muted warning sign. */
  warn?: string | null;
}

export function ScopeWheel({ items, at, pick, label, onMenu, track }: { items: WheelItem[]; at: number; pick: (key: string) => void; label: string; onMenu?: (from: HTMLElement) => void; track: string }) {
  const cur = items[at] ?? items[0];
  const n = items.length;
  const options = useMemo<PickerOption<string>[]>(
    () =>
      items.map((it) => ({
        value: it.key,
        label: it.label,
        leading: it.dot ? <span class="mail-acc-dot" style={{ background: it.dot }} /> : undefined,
        trailing: it.warn ? (
          <span class="scope-warn" title={it.warn}>
            <Icon name="alert" size={11} />
          </span>
        ) : undefined,
      })),
    [items],
  );

  return (
    <span class="scope-wheel-wrap">
      <LazyPicker
        value={cur?.key ?? ''}
        options={options}
        onChange={pick}
        variant="ghost"
        fitWidth
        scrubAxis="vertical"
        wrap
        indicator="none"
        class="scope-wheel"
        data-track={track}
        aria-label={`${label}: ${cur?.label}`}
        title={`${label}: ${cur?.label} (click to open · drag or scroll to switch${onMenu ? ' · right-click for accounts' : ''})`}
        onContextMenu={onMenu ? (_e, from) => onMenu(from) : undefined}
      />
      {n > 1 && (
        <span class="scope-dots" aria-hidden="true">
          {items.map((_, i) => (
            <span key={i} class={i === at ? 'on' : ''} />
          ))}
        </span>
      )}
    </span>
  );
}
