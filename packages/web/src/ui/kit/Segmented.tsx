/**
 * Connected hairline segmented control (`UI_DESIGN_PRINCIPLES.md`, zero pills).
 * Supports single-select (`value` + `onChange`) and multi-select (`multi` + `values` + `onChange`).
 */
import type { ComponentChildren } from 'preact';
import './kit.css';

export interface SegmentedOption<T> {
  value: T;
  label: ComponentChildren;
  title?: string;
  disabled?: boolean;
  class?: string;
  dataTrack?: string;
  dataAttr?: Record<string, string>;
}

interface SingleSegmentedProps<T> {
  multi?: false;
  value: T | null | undefined;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  compact?: boolean;
  wrap?: boolean;
  role?: 'group' | 'radiogroup' | 'tablist';
  class?: string;
  'aria-label'?: string;
  'data-track'?: string;
}

interface MultiSegmentedProps<T> {
  multi: true;
  values: readonly T[];
  options: readonly SegmentedOption<T>[];
  onChange: (values: T[]) => void;
  minSelected?: number;
  disabled?: boolean;
  compact?: boolean;
  wrap?: boolean;
  role?: 'group' | 'radiogroup' | 'tablist';
  class?: string;
  'aria-label'?: string;
  'data-track'?: string;
}

export type SegmentedProps<T> = SingleSegmentedProps<T> | MultiSegmentedProps<T>;

export function Segmented<T>(props: SegmentedProps<T>) {
  const { options, disabled = false, compact = false, wrap = false, role = 'group', class: cls, 'aria-label': ariaLabel, 'data-track': dataTrack } = props;

  const isSelected = (v: T) => (props.multi ? props.values.some((x) => Object.is(x, v)) : Object.is(props.value, v));

  const toggle = (v: T) => {
    if (props.multi) {
      const has = props.values.some((x) => Object.is(x, v));
      if (has) {
        const min = props.minSelected ?? 0;
        if (props.values.length <= min) return;
        props.onChange(props.values.filter((x) => !Object.is(x, v)));
      } else {
        props.onChange([...props.values, v]);
      }
    } else {
      props.onChange(v);
    }
  };

  const itemRole = role === 'radiogroup' ? 'radio' : role === 'tablist' ? 'tab' : undefined;

  return (
    <div class={`kit-seg ${compact ? 'compact' : ''} ${wrap ? 'wrap' : ''} ${cls ?? ''}`} role={role} aria-label={ariaLabel}>
      {options.map((o, i) => {
        const on = isSelected(o.value);
        const ariaState =
          role === 'radiogroup' ? { 'aria-checked': on } : role === 'tablist' ? { 'aria-selected': on } : { 'aria-pressed': on };
        return (
          <button
            key={i}
            type="button"
            role={itemRole}
            class={`kit-seg-btn ${on ? 'on' : ''} ${o.class ?? ''}`}
            {...ariaState}
            title={o.title}
            disabled={disabled || o.disabled}
            data-track={o.dataTrack ?? dataTrack}
            {...(o.dataAttr ?? {})}
            onClick={() => toggle(o.value)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
