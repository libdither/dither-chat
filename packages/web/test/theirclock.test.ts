/** Their clocks (theirclock.ts): an answer redraws only the authors whose clock moved. */
import { effect } from '@preact/signals';
import { expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';

/** The next request for clocks, and its answer to give. */
let next = Promise.withResolvers<(v: P.TheirClocksView) => void>();
const realApi = await import('../src/api.ts');
mock.module('../src/api.ts', () => ({
  ...realApi,
  api: () => new Promise<P.TheirClocksView>((res) => next.resolve(res)),
}));
const { clockOf, clockRev, forgetClock } = await import('../src/theirclock.ts');

/** How often an author's change signal has moved since this was called, and a promise for its first move. */
function watch(id: string) {
  let n = -1;
  let moved: () => void = () => {};
  const first = new Promise<void>((r) => (moved = r));
  const stop = effect(() => {
    clockRev(id).value;
    if (++n === 1) moved();
  });
  return { count: () => n, first, stop };
}

test('an answer bumps only the authors whose clock came in different, and forgetting one asks again and bumps it once it comes', async () => {
  // People of this run's own: the module keeps what it was told, across reruns too.
  const L = `idt_lena_${crypto.randomUUID()}`;
  const S = `idt_sam_${crypto.randomUUID()}`;
  next = Promise.withResolvers();
  const lena = watch(L);
  const sam = watch(S);
  expect(clockOf(L)).toBeUndefined();
  expect(clockOf(S)).toBeUndefined();
  const answer = await next.promise;
  const lenasClock = { source: 'profile', zone: 'Europe/Berlin', network: 'zulip' } as P.TheirClock;
  answer({ clocks: { [L]: lenasClock } });
  // Both are bumped in one batch, so once Lena's has moved, Sam's would have too.
  await lena.first;
  expect(clockOf(L)).toEqual(lenasClock);
  expect(clockOf(S)).toBeNull();
  expect(lena.count()).toBe(1);
  // Sam's went from unknown to none, which shows the same: nothing of his is drawn again.
  expect(sam.count()).toBe(0);
  // A zone set by hand: asked again at once, and what was kept shows until the answer, so his times are not taken off
  // the page and drawn again in between (an open card is placed beside one, TheirDay.tsx).
  next = Promise.withResolvers();
  forgetClock(S);
  expect(sam.count()).toBe(0);
  expect(clockOf(S)).toBeNull();
  const again = await next.promise;
  const samsClock = { source: 'pinned', zone: 'Asia/Seoul' } as P.TheirClock;
  again({ clocks: { [S]: samsClock } });
  await sam.first;
  expect(clockOf(S)).toEqual(samsClock);
  expect(sam.count()).toBe(1);
  expect(lena.count()).toBe(1);
  lena.stop();
  sam.stop();
});
