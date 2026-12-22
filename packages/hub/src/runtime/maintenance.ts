import { join } from 'node:path';
import { jobFailed } from '../errors.ts';
import { NightlyBackup, pruneMediaCacheSteps, rotateAdapterLogs } from '../housekeeping.ts';
import type { LoudLearner } from '../loudlearn.ts';
import { dailyRetrain } from '../retrain.ts';
import type { Scorecard } from '../scorecard.ts';
import { sliced } from '../slices.ts';
import type { Store } from '../store.ts';
import { span } from '../trace.ts';
import type { TriageVotes } from '../votes.ts';
import type { HubConfig } from './config.ts';
import type { HubTimers } from './timers.ts';

export function startMaintenance(
  { dataDir, demo }: HubConfig, timers: HubTimers, store: Store, scorecard: Scorecard,
  votes: TriageVotes, loud: LoudLearner, stopping: () => boolean,
) {
  // Upkeep (housekeeping.ts): a nightly copy of the database, the media cache under its size, logs rotated, and triage
  // rows nobody learns from let go after 90 days.
  const backup = new NightlyBackup({ dataDir, db: join(dataDir, 'hub.sqlite') });
  if (!demo) backup.start();
  const upkeep = () => span('upkeep', {}, upkeepNow);
  const upkeepNow = async () => {
    try {
      // Tens of thousands of files: a slice at a time (slices.ts).
      const m = await sliced('upkeep: media cache', pruneMediaCacheSteps(join(dataDir, 'media-cache')));
      if (m.removed) console.log(`media cache: removed ${m.removed} files, ${Math.round(m.bytes / 1048576)} MB kept`);
      rotateAdapterLogs(join(dataDir, 'accounts'));
      // In batches, with room for everything else between them.
      let gone = 0;
      for (let n = store.pruneTriage(); n > 0; n = store.pruneTriage()) {
        gone += n;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (gone) console.log(`triage: let go of ${gone} rows nobody learns from`);
    } catch (e) {
      console.error('upkeep failed', e);
      jobFailed('upkeep', e);
    }
  };
  timers.after(() => void upkeep(), 60_000);
  timers.every(() => void upkeep(), 6 * 3_600_000);

  // Fill the search indexes (docs/search.md) in batches after startup, newest first. The time index
  // stays usable while attachment and preview indexing catches up.
  if (!store.searchIndexReady)
    timers.after(() => {
      const t = Date.now();
      sliced('search: fill indexes', store.fillSearchIndexSteps())
        .then(() => console.log(`search: indexes filled in ${Math.round((Date.now() - t) / 1000)} s`))
        .catch((e) => (console.error('search: index fill failed', e), jobFailed('search index', e)));
    }, 90_000);
  // The scorecard, in slices (slices.ts): a few minutes after the start (backfilling every day the data covers, the
  // first time), then every hour, which finds the day that matured since.
  timers.after(() => void scorecard.run(), 3 * 60_000);
  timers.every(() => void scorecard.run(), 3_600_000);

  timers.every(
    () => {
      if (stopping()) return;
      void span('votes and calibration', {}, () =>
        dailyRetrain(votes, loud)
          .catch((e) => (console.error('triage: daily retrain failed', e), jobFailed('triage: daily retrain', e)))
          .finally(() => {
            if (stopping()) return;
            // The calibration feed: what came, once what you did with it is known (at most once an hour), using the newly refit model.
            try {
              loud.feed.fill(loud.prefs());
            } catch (e) {
              console.error('calibration: feed fill failed', e);
              jobFailed('calibration: feed fill', e);
            }
          }),
      );
    },
    60_000,
  );

  return backup;
}
