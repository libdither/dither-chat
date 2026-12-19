/**
 * Lazy-loaded `ui/kit` wrappers for components reachable from the startup bundle (`Details.tsx`, `DeviceRules.tsx`,
 * `NewMessage.tsx`, `PictureSwitch.tsx`, `ScopeWheel.tsx`, `Disappearing.tsx`, `Pairs.tsx`) so `ui/kit` stays in its
 * own lazy chunk and adds zero bytes to `js/shared/startup`.
 */
import { lazyChunk } from '../lazy.ts';
import type { PickerProps, SegmentedProps } from './index.ts';

const kitChunk = lazyChunk(() => import('./index.ts'));

export function LazyPicker<T>(props: PickerProps<T>) {
  const { mod } = kitChunk.use(true);
  if (!mod) {
    const sel = props.options.find((o) => Object.is(o.value, props.value));
    return (
      <button
        id={props.id}
        type="button"
        class={props.class}
        aria-label={props['aria-label']}
        data-track={props['data-track']}
        disabled={props.disabled}
      >
        {sel?.leading}
        {props.variant !== 'icon' && <span>{sel ? (sel.shortLabel ?? sel.label) : (props.placeholder ?? 'Select…')}</span>}
      </button>
    );
  }
  return <mod.Picker {...props} />;
}

export function LazySegmented<T>(props: SegmentedProps<T>) {
  const { mod } = kitChunk.use(true);
  if (!mod) return null;
  return <mod.Segmented {...props} />;
}
