/**
 * Connected hairline segmented control (`UI_DESIGN_PRINCIPLES.md`, zero pills).
 * Supports single-select (`value` + `onChange`) and multi-select (`multi` + `values` + `onChange`).
 */
import './kit.css';

export interface SegmentedOption<T> {
  value: T;
  label: string;
  title?: string;
  disabled?: boolean;
  dataAttr?: Record<string, string>;
}

interface SingleSegmentedProps<T> {
  multi?: false;
  value: T | null | undefined;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  compact?: boolean;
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
  class?: string;
  'aria-label'?: string;
  'data-track'?: string;
}

type SegmentedProps<T> = SingleSegmentedProps<T> | MultiSegmentedProps<T>;

export function Segmented<T>(props: SegmentedProps<T>) {
  const { options, disabled = false, compact = false, class: cls, 'aria-label': ariaLabel, 'data-track': dataTrack } = props;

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

  return (
    <div class={`kit-seg ${compact ? 'compact' : ''} ${cls ?? ''}`} role="group" aria-label={ariaLabel}>
      {options.map((o, i) => {
        const on = isSelected(o.value);
        return (
          <button
            key={i}
            type="button"
            class={`kit-seg-btn ${on ? 'on' : ''}`}
            aria-pressed={on}
            title={o.title}
            disabled={disabled || o.disabled}
            data-track={dataTrack}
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
