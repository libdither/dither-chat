/**
 * Mobile Sheet backdrop pointerdown guard (Sheet.tsx).
 */
import { expect, mock, test } from 'bun:test';
import { phoneMock } from './fixtures/phone.ts';

mock.module('../src/phone.ts', phoneMock);

const { backdropGuard } = await import('../src/ui/Sheet.tsx');

test('Sheet backdropGuard ignores a lingering click with no post-mount pointerdown', () => {
  let closed = 0;
  const g = backdropGuard(() => closed++);
  const backdrop = {} as EventTarget;
  // Long-press finger lifts over the backdrop and synthesizes a click: never saw pointerdown.
  g.onClick({ target: backdrop, currentTarget: backdrop });
  expect(closed).toBe(0);
});

test('Sheet backdropGuard dismisses immediately on a fresh backdrop pointerdown + click', () => {
  let closed = 0;
  const g = backdropGuard(() => closed++);
  const backdrop = {} as EventTarget;
  g.onPointerDown({ target: backdrop, currentTarget: backdrop });
  g.onClick({ target: backdrop, currentTarget: backdrop });
  expect(closed).toBe(1);
});

test('Sheet backdropGuard ignores press starting inside the sheet or ending outside the backdrop', () => {
  let closed = 0;
  const g = backdropGuard(() => closed++);
  const backdrop = {} as EventTarget;
  const child = {} as EventTarget;

  // Press started inside sheet, click somehow reached backdrop.
  g.onPointerDown({ target: child, currentTarget: backdrop });
  g.onClick({ target: backdrop, currentTarget: backdrop });
  expect(closed).toBe(0);

  // Press started on backdrop, ended inside sheet: resets armed state so a stray click later does not dismiss.
  g.onPointerDown({ target: backdrop, currentTarget: backdrop });
  g.onClick({ target: child, currentTarget: backdrop });
  g.onClick({ target: backdrop, currentTarget: backdrop });
  expect(closed).toBe(0);

  // Cancelled pointer disarms.
  g.onPointerDown({ target: backdrop, currentTarget: backdrop });
  g.onPointerCancel();
  g.onClick({ target: backdrop, currentTarget: backdrop });
  expect(closed).toBe(0);
});
