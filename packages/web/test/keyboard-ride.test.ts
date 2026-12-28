// The message box riding on a slide the Android app describes once (src/keyboardride.ts, docs/phone.md "Keyboard").
// What it looks like in a browser is scripts/verify-keyboard.ts's.
import { describe, expect, test } from 'bun:test';
import { canRide, rideFrames, rideStart } from '../src/keyboardride.ts';

test("the box sets off once the keyboard is past the space under it, and ends on the keyboard's height", () => {
  expect(rideFrames([0, 8, 110, 295], 10).map((f) => f.translate)).toEqual(['0 0px', '0 0px', '0 -100px', '0 -285px']);
});

test('a message that took a while starts the ride that far in, never ahead of the keyboard', () => {
  expect(rideStart(5000, 5110, 900)).toBe(790);
  // The wall clock was set back in between.
  expect(rideStart(5000, 4000, 900)).toBe(900);
});

describe('whether the full height can stand in for the room above the keyboard', () => {
  const wrap = 650;
  test('at the newest message, and scrolled up', () => {
    expect(canRide(295, wrap, 4000, 0)).toBe(true);
    expect(canRide(295, wrap, 4000, 2000)).toBe(true);
  });
  test('a chat shorter than the screen', () => {
    expect(canRide(295, wrap, 200, 0)).toBe(true);
  });
  test('not at the oldest message, which the full height would move', () => {
    expect(canRide(295, wrap, 4000, 3600)).toBe(false);
    expect(canRide(295, wrap, 500, 100)).toBe(false);
  });
  test('not where the box would go over the header', () => {
    expect(canRide(295, 200, 4000, 0)).toBe(false);
  });
});
