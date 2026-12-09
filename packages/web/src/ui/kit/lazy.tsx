/**
 * Lazy-loaded `ui/kit` wrappers for components reachable from the startup bundle (`Details.tsx`, `DeviceRules.tsx`,
 * `NewMessage.tsx`) so `ui/kit` stays in its own lazy chunk and adds zero bytes to `js/shared/startup`.
 */
import { lazyChunk } from '../lazy.ts';
import type { PickerProps, SegmentedProps } from './index.ts';

const kitChunk = lazyChunk(() => import('./index.ts'));

export function LazyPicker<T>(props: PickerProps<T>) {
  const { mod } = kitChunk.use(true);
  if (!mod) return null;
  return <mod.Picker {...props} />;
}

export function LazySegmented<T>(props: SegmentedProps<T>) {
  const { mod } = kitChunk.use(true);
  if (!mod) return null;
  return <mod.Segmented {...props} />;
}
