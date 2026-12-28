// The app's height around the keyboard and the panel in its place (phone.ts appHeight, docs/phone.md).
import { describe, expect, test } from 'bun:test';
import { appHeight, clampPanel, fitsOverKeyboard, followBrowser, slideProgress } from '../src/keyboardroom.ts';

const base = { inner: 800, visible: 800, typing: false, app: false, ime: 0, panel: 0 };

describe('in a browser, which resizes the page for the keyboard', () => {
  test('nothing open: the full height', () => {
    expect(appHeight(base)).toMatchObject({ h: null, kb: false });
  });
  test('the panel takes its room from the bottom', () => {
    expect(appHeight({ ...base, panel: 300 })).toMatchObject({ h: 500, kb: true });
  });
  test("iOS: what the visual viewport leaves while typing, and the panel's room on top of it", () => {
    expect(appHeight({ ...base, visible: 480, typing: true })).toMatchObject({ h: 480, kb: false });
    expect(appHeight({ ...base, visible: 480, typing: false })).toMatchObject({ h: null, kb: false });
  });
});

describe('a browser swapping its keyboard for the panel', () => {
  const full = 844;
  const kb = 316;
  const typing = (height: number, resized = true) => ({ height, typing: true, resized });
  test('the room is taken once: the box stays where it is before and after the page grows back', () => {
    let s = followBrowser({ tallest: 0, up: false }, typing(full, false));
    s = followBrowser(s, typing(full - kb));
    expect(s).toEqual({ tallest: full, up: true });
    // The panel opens and the box loses the focus; the page is still short.
    s = followBrowser(s, { height: full - kb, typing: false, resized: false, panel: true });
    expect(s.up).toBe(true);
    const short = appHeight({ ...base, inner: full - kb, visible: full - kb, panel: kb, full: s.tallest });
    expect(short).toEqual({ h: null, kb: true, room: kb });
    for (const height of [580, 645, 735, 800]) {
      s = followBrowser(s, { height, typing: false, resized: true, panel: true });
      expect(s.up).toBe(true);
      expect(appHeight({ ...base, inner: height, visible: height, panel: kb, full: s.tallest }).h).toBe(full - kb);
    }
    // The keyboard is gone.
    s = followBrowser(s, { height: full, typing: false, resized: true, panel: true });
    expect(s).toEqual({ tallest: full, up: false });
    expect(appHeight({ ...base, inner: full, visible: full, panel: kb })).toEqual({ h: full - kb, kb: true, room: kb });
  });
  test('with no panel, a field that loses the focus is the end of its keyboard', () => {
    expect(followBrowser({ tallest: full, up: true }, { height: full - kb, typing: false, resized: false }).up).toBe(false);
  });
  test('a panel taller than the keyboard takes only the rest', () => {
    expect(appHeight({ ...base, inner: 528, visible: 528, panel: 340, full })).toMatchObject({ h: 504, room: 340 });
  });
  test('a panel lifted onto the keyboard takes its own height on top of it', () => {
    expect(appHeight({ ...base, inner: 528, visible: 528, typing: true, lift: 200, full })).toMatchObject({ h: 328, room: 516 });
  });
  test('an address bar coming in, or a window made shorter, is no keyboard', () => {
    let s = followBrowser({ tallest: full, up: false }, typing(full - 56));
    expect(s.up).toBe(false);
    s = followBrowser({ tallest: full, up: false }, { height: 500, typing: false, resized: true });
    expect(followBrowser(s, typing(500, false))).toEqual({ tallest: 500, up: false });
  });
});

describe('in the Android app, which leaves the room to the page', () => {
  const app = { ...base, app: true };
  test('the keyboard frame by frame', () => {
    expect(appHeight({ ...app, ime: 0 })).toMatchObject({ h: null, kb: false });
    expect(appHeight({ ...app, ime: 120 })).toMatchObject({ h: 680, kb: true });
    expect(appHeight({ ...app, ime: 295 })).toMatchObject({ h: 505, kb: true });
  });
  test('swapping the keyboard for a panel of its height never moves the box', () => {
    const heights = [295, 240, 150, 60, 0].map((ime) => appHeight({ ...app, ime, panel: 295 }).h);
    expect(new Set(heights)).toEqual(new Set([505]));
  });
  test('and back: the keyboard rises over the panel', () => {
    const heights = [0, 90, 200, 295].map((ime) => appHeight({ ...app, ime, panel: 295 }).h);
    expect(new Set(heights)).toEqual(new Set([505]));
  });
  test("the browser's own shrinking is not counted twice", () => {
    expect(appHeight({ ...app, visible: 500, typing: true, ime: 300 })).toMatchObject({ h: 500, kb: true });
  });
  test('a panel lifted onto the keyboard for its search', () => {
    expect(appHeight({ ...app, ime: 295, panel: 295, lift: 180 })).toEqual({ h: 325, kb: true, room: 475 });
  });
});

test("the panel: the keyboard's height, 40% of the screen before one was seen, never under 200 or over 60%", () => {
  expect(clampPanel(295, 800)).toBe(295);
  expect(clampPanel(0, 800)).toBe(320);
  expect(clampPanel(100, 800)).toBe(200);
  expect(clampPanel(700, 800)).toBe(480);
});

test('a slide never starts before its beginning or ends past its end', () => {
  expect(slideProgress(990, 1000, 180)).toBe(0);
  expect(slideProgress(1090, 1000, 180)).toBe(0.5);
  expect(slideProgress(5000, 1000, 180)).toBe(1);
});

test('quick actions go over the keyboard where there is room, not in a phone held sideways', () => {
  expect(fitsOverKeyboard(525)).toBe(true);
  expect(fitsOverKeyboard(180)).toBe(false);
});
