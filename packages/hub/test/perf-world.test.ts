import { expect, test } from 'bun:test';
import { noonZone } from '../../../scripts/perf-world.ts';

test('the performance world starts in the noon hour on the same day at every UTC hour', () => {
  const clock = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const noon = clock('UTC').format(Date.UTC(2026, 0, 1, 12, 59));
  for (let hour = 0; hour < 24; hour++) {
    const now = new Date(Date.UTC(2026, 0, 1, hour, 59));
    expect(clock(noonZone(now)).format(now)).toBe(noon);
  }
});
