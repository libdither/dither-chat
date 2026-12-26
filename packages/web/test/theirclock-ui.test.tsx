/**
 * DOM tests for ZoneMap and TheirDay review fixes:
 * - ZoneMap shows amber suggested cities & posterior shading even when `current` is already set.
 * - ZoneMap interpolates posterior probabilities for half-hour offsets (e.g. Asia/Kolkata).
 * - TheirDay shows a visible error when zone-feedback fails while `v` is already loaded.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { TheirDay } from '../src/ui/TheirDay.tsx';
import { ZoneMap } from '../src/ui/ZoneMap.tsx';

let dom: DomEnv;
let realFetch: typeof fetch;
let prevW: unknown;
let prevH: unknown;

beforeEach(() => {
  dom = createDom('http://localhost/#/inbox');
  realFetch = globalThis.fetch;
  prevW = (globalThis as any).innerWidth;
  prevH = (globalThis as any).innerHeight;
  (globalThis as any).innerWidth = 1280;
  (globalThis as any).innerHeight = 860;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (prevW === undefined) delete (globalThis as any).innerWidth;
  else (globalThis as any).innerWidth = prevW;
  if (prevH === undefined) delete (globalThis as any).innerHeight;
  else (globalThis as any).innerHeight = prevH;
  dom.cleanup();
});

test('ZoneMap shows amber suggested cities and Highlighted status even when current zone is already set', () => {
  const post = new Array(24).fill(0.01);
  post[9 + 11] = 0.6; // UTC+9
  post[5 + 11] = 0.2; // UTC+5 (for half-hour interpolation check)
  dom.mount(
    <ZoneMap
      current="America/Denver"
      pinned={true}
      guess={null}
      post={post}
      suggested={540}
      quietUtcMid={19}
      onPick={() => {}}
    />,
  );
  // Amber suggested dots appear immediately even though `current` is America/Denver.
  expect(dom.document.body.querySelectorAll('.zm-city.suggested').length).toBeGreaterThan(0);
  expect(dom.document.body.querySelector('.zm-status')?.textContent).toContain('Highlighted: UTC+9');
  // Ring marker still marks the current zone; Set button stays disabled until user picks a new city.
  expect(dom.document.body.querySelector('.zm-mark')).not.toBeNull();
  const setBtn = dom.document.body.querySelector('.zm-set') as HTMLButtonElement;
  expect(setBtn.disabled).toBe(true);
});

test('ZoneMap interpolates posterior shading across half-hour offsets like Asia/Kolkata', () => {
  const post = new Array(24).fill(0);
  post[5 + 11] = 0.8; // Peak at UTC+5 only; Asia/Kolkata (+5:30) should still interpolate to 0.4 and light up.
  dom.mount(<ZoneMap current={null} pinned={false} guess={null} post={post} quietUtcMid={22} onPick={() => {}} />);
  // At least one lit city should come from +5 or +5:30 (Kolkata/Karachi).
  expect(dom.document.body.querySelectorAll('.zm-city.lit').length).toBeGreaterThan(1);
  expect(dom.document.body.querySelector('.zm-status')?.textContent).toContain('Shaded by likely time zone');
});

test('TheirDay displays a visible error when zone-feedback fails while the card is loaded', async () => {
  const id = `idn_ui_fb_${crypto.randomUUID()}`;
  const dayView: P.TheirDayView = {
    clock: { source: 'pinned', zone: 'America/Denver', feedback: { kind: 'mismatch', suggestedOffset: 540, confidence: 0.99 } },
    frame: { theirs: true, zone: 'America/Denver', offsetNow: -420 },
    days: 42,
    counts: { messages: 80 },
    hours: Array.from({ length: 24 }, () => [20, 10, 30, 10] as [number, number, number, number]),
    week: Array.from({ length: 168 }, () => [20, 10, 30] as [number, number, number]),
    weekDays: [6, 6, 6, 6, 6, 6, 6],
    model: {
      post: Array.from({ length: 24 }, (_, i) => (i === 20 ? 0.8 : 0.2 / 23)),
      hypotheses: [{ offset: 540, prob: 0.8, schedule: 'typical', quietMid: 240 }],
      feedback: { kind: 'mismatch', suggestedOffset: 540, confidence: 0.99 },
    },
  };
  let fbRejected = Promise.withResolvers<void>();
  globalThis.fetch = ((url: string | URL | Request) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (href.includes(`/api/people/${id}/day`)) {
      return Promise.resolve(new Response(JSON.stringify(dayView), { headers: { 'content-type': 'application/json' } }));
    }
    if (href.includes(`/api/people/${id}/answer`)) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    if (href.includes(`/api/people/${id}/zone-feedback`)) {
      queueMicrotask(() => fbRejected.resolve());
      return Promise.resolve(new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as typeof fetch;

  const anchor = dom.document.createElement('button');
  dom.document.body.appendChild(anchor);
  dom.mount(
    <TheirDay
      card={{ el: anchor, identityId: id, name: 'Mika Sato', ts: Date.UTC(2026, 11, 18, 15, 8), frame: 'theirs' }}
      onClose={() => {}}
    />,
  );
  // Flush microtasks for day fetch.
  for (let i = 0; i < 6; i++) await Promise.resolve();
  dom.flush();

  const feedbackBox = dom.document.body.querySelector('.td-feedback');
  expect(feedbackBox).not.toBeNull();
  const confirmBtn = [...dom.document.body.querySelectorAll('.td-fb-btn')].find((b) => b.textContent?.includes('Still in Denver')) as HTMLButtonElement;
  expect(confirmBtn).toBeDefined();
  confirmBtn.click();
  await fbRejected.promise;
  for (let i = 0; i < 6; i++) await Promise.resolve();
  dom.flush();

  const err = dom.document.body.querySelector('.td-err');
  expect(err?.textContent).toContain('Could not save response');
});
