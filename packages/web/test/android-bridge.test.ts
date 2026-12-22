import { expect, test } from 'bun:test';
import { decodeEvent, encodeCommand, type AndroidCommand, type AndroidEvent } from '../src/android-bridge.generated.ts';

test('the generated page and APK codecs are current', () => {
  const check = Bun.spawnSync(['bun', 'scripts/generate-android-bridge.ts', '--check'], { cwd: new URL('../../../', import.meta.url).pathname });
  expect(check.stderr.toString()).toBe('');
  expect(check.exitCode).toBe(0);
});

test('page commands retain optional fields, false values and nested payloads on the wire', () => {
  const commands: AndroidCommand[] = [
    { t: 'hello' }, { t: 'crashes.take', rid: 1 }, { t: 'crashes.done', ids: ['first'] },
    { t: 'link.done', id: 3, handled: false, rid: 2 }, { t: 'locus', conversationId: null },
    { t: 'notifications.clear', items: [{ tag: 'thread', upTo: 0 }, { tag: 'chat' }] },
    { t: 'camera.open', saveGallery: false, rect: { x: 0, y: 1, w: 100, h: 80 } },
  ];
  for (const command of commands) expect(JSON.parse(encodeCommand(command))).toEqual(command);
  expect(encodeCommand({ t: 'audio.get' })).toBe('{"t":"audio.get"}');
});

test('events keep legacy and future payloads intact, including errors and unsolicited broadcasts', () => {
  const events: AndroidEvent[] = [
    { t: 'info', version: 'old', distributors: ['example'] },
    { t: 'audio', current: null, routes: [] },
    { t: 'device.files', rid: 1, error: 'Unavailable' },
    { t: 'push.error', rid: 2, error: 'Refused', http: false, server: 'example' },
    { t: 'upload', state: 'running', received: 0, name: null },
    { t: 'crashes.done', ok: true, removed: 1, rid: 4 },
    { t: 'arrived', list: [{ kind: 'clear', key: 'key', conv: 'chat', at: 1, upTo: 0 }] },
  ];
  for (const event of events) expect(decodeEvent(JSON.stringify(event))).toEqual(event);
  const future = { t: 'future', rid: 3, extra: ['one'] };
  expect(decodeEvent(JSON.stringify(future))).toMatchObject(future);
});
