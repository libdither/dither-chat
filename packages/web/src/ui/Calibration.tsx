/** Optional calibration history, opened from Settings. */
import { Empty } from './bits.tsx';
import { lazyChunk } from './lazy.ts';
import { Loading } from './Loader.tsx';

const calibrationChunk = lazyChunk(() => import('./CalibrationPane.tsx'));

export function CalibrationPaneLazy(p: { onBack?: () => void }) {
  const { mod, failed } = calibrationChunk.use();
  if (mod) return <mod.CalibrationPane {...p} />;
  return (
    <section class="pane requests-pane calibration-pane">
      {failed ? <Empty icon="alert" title="Could not load Notification calibration">Check the connection to the hub, then try again.</Empty> : <Loading fill label="Loading…" />}
    </section>
  );
}
