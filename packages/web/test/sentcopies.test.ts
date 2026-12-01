/** src/sentcopies.ts: this device's copies of a send's pictures, kept past the hub taking it until its message is drawn. */
import { afterEach, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { clearKept, KEPT_AFTER_MS, keepSent, keptFiles, keptPicture, noteSends, release, urlOf } from '../src/sentcopies.ts';
import type { OutboxFile } from '../src/outbox.ts';

afterEach(clearKept);

const file = (name: string, type: string): OutboxFile => ({ name, type, blob: new Blob([name], { type }) });
const row = (clientId: string, x: Partial<P.SendRow> = {}): P.SendRow => ({
  clientId,
  conversationId: 'cnv_a',
  accountId: null,
  body: '',
  files: [],
  replyTo: null,
  state: 'queued',
  pressedAt: 1000,
  updatedAt: 1000,
  messageId: null,
  error: null,
  hold: null,
  holdUntil: null,
  seq: 1,
  filesComing: false,
  cut: null,
  ...x,
});

test('a send with photos keeps them; one with only other files keeps nothing', () => {
  const photo = file('a.jpg', 'image/jpeg');
  keepSent('tmp-1', [photo, file('notes.pdf', 'application/pdf')]);
  keepSent('tmp-2', [file('notes.pdf', 'application/pdf')]);
  expect(keptFiles('tmp-1').map((f) => f.name)).toEqual(['a.jpg', 'notes.pdf']);
  expect(keptFiles('tmp-2')).toEqual([]);
});

test("the message a send became draws each of its pictures over this device's copy, the same URL as the row's", () => {
  const a = file('a.jpg', 'image/jpeg');
  const b = file('b.png', 'image/png');
  const rowUrl = urlOf(a.blob);
  keepSent('tmp-1', [a, file('notes.pdf', 'application/pdf'), b]);
  // Not named yet: no message has it.
  expect(keptPicture('msg_1', 0, 2, 'a.jpg')).toBeNull();
  noteSends([row('tmp-1', { state: 'sent', messageId: 'msg_1' })]);
  expect(keptPicture('msg_1', 0, 2, null)?.url).toBe(rowUrl);
  expect(keptPicture('msg_1', 1, 2, null)?.url).toBe(urlOf(b.blob));
  // The network dropped one: matched by name instead, and a name it does not know gets nothing.
  expect(keptPicture('msg_1', 0, 1, 'b.png')?.url).toBe(urlOf(b.blob));
  expect(keptPicture('msg_1', 0, 1, 'image0.png')).toBeNull();
  expect(keptPicture('msg_2', 0, 2, 'a.jpg')).toBeNull();
});

test('a send whose photos went cut keeps nothing: the copy is sharper than what the chat got', () => {
  keepSent('tmp-1', [file('a.jpg', 'image/jpeg')]);
  noteSends([row('tmp-1', { state: 'sent', messageId: 'msg_1', cut: 'fair' })]);
  expect(keptFiles('tmp-1')).toEqual([]);
  expect(keptPicture('msg_1', 0, 1, 'a.jpg')).toBeNull();
});

test('kept while its row waits, however long; let go KEPT_AFTER_MS after it went out', () => {
  keepSent('tmp-1', [file('a.jpg', 'image/jpeg')]);
  noteSends([row('tmp-1', { state: 'held' })], 0);
  noteSends([row('tmp-1', { state: 'held' })], 10 * KEPT_AFTER_MS);
  expect(keptFiles('tmp-1')).toHaveLength(1);
  const out = 10 * KEPT_AFTER_MS + 5;
  noteSends([row('tmp-1', { state: 'sent', messageId: 'msg_1' })], out);
  noteSends([], out + KEPT_AFTER_MS);
  expect(keptFiles('tmp-1')).toHaveLength(1);
  noteSends([], out + KEPT_AFTER_MS + 1);
  expect(keptFiles('tmp-1')).toEqual([]);
});

test("a row's tiles letting go leave a kept photo's URL alone; a photo no copy holds loses its URL", () => {
  const a = file('a.jpg', 'image/jpeg');
  const b = file('b.jpg', 'image/jpeg');
  const ua = urlOf(a.blob);
  const ub = urlOf(b.blob);
  keepSent('tmp-1', [a]);
  release(a.blob);
  release(b.blob);
  expect(urlOf(a.blob)).toBe(ua);
  expect(urlOf(b.blob)).not.toBe(ub);
});
