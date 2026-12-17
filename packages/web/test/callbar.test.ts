import { describe, expect, test } from 'bun:test';
import { BAR_UNDER, barKinds, barShows, idleFaces, phoneBarKinds } from '../src/callbar.ts';
import { controlsFor } from '../src/callmarks.ts';

describe('barKinds', () => {
  const call = { mode: 'bridge' as const, phase: 'live' as const, muted: false, deafened: false, since: 0, camera: false, screen: false };
  const can = { role: null, video: true, share: true, stage: true } as const;
  const bar = (c: Parameters<typeof controlsFor>[0], a: Parameters<typeof controlsFor>[1]) => barKinds(controlsFor(c, a), !!c.listenOnly);

  test('a speaker: mute and deafen, never leave', () => {
    expect(bar(call, can)).toEqual(['mute', 'deafen']);
    expect(bar(call, { ...can, video: false })).toEqual(['mute', 'deafen']);
  });

  test('a camera or a screen that is on takes the second place, so it can be turned off from anywhere', () => {
    expect(bar({ ...call, camera: true }, can)).toEqual(['mute', 'camera']);
    expect(bar({ ...call, screen: true }, can)).toEqual(['mute', 'share']);
    expect(bar({ ...call, camera: true, screen: true }, can)).toEqual(['mute', 'camera']);
  });

  test('no microphone: deafen alone', () => {
    expect(bar({ ...call, muted: true, listenOnly: true }, can)).toEqual(['deafen']);
  });

  test('a stage: the audience has deafen and its hand, the invited Speak', () => {
    const stage = { ...call, stage: {} };
    expect(bar(stage, { ...can, role: 'speaker' })).toEqual(['mute', 'deafen']);
    expect(bar(stage, { ...can, role: 'audience' })).toEqual(['deafen', 'hand']);
    expect(bar(stage, { ...can, role: 'hand' })).toEqual(['deafen', 'hand']);
    expect(bar(stage, { ...can, role: 'invited' })).toEqual(['deafen', 'speak']);
    expect(bar({ ...stage, stage: { canOn: ['invite', 'audience'] as const } }, { ...can, role: 'audience' })).toEqual(['deafen', 'speak']);
    expect(bar(stage, { ...can, role: 'audience', stage: false })).toEqual(['deafen']);
  });

  test('the compact desktop bar keeps leave in the dock for every role', () => {
    for (const role of [null, 'speaker', 'audience', 'hand', 'invited'] as const) {
      const stage: Parameters<typeof controlsFor>[0] = role ? { ...call, stage: { canOn: ['invite', 'audience'] } } : call;
      expect(bar(stage, { ...can, role })).not.toContain('leave');
    }
  });
});

describe('phoneBarKinds', () => {
  const call = { mode: 'bridge' as const, phase: 'live' as const, muted: false, deafened: false, since: 0, camera: false, screen: false };
  const can = { role: null, video: true, share: true, stage: true } as const;
  const pbar = (c: Parameters<typeof controlsFor>[0], a: Parameters<typeof controlsFor>[1], speaker = false) => {
    const list = controlsFor(c, a);
    if (speaker) list.push({ kind: 'speaker', label: 'Speaker', title: 'Speaker' });
    return phoneBarKinds(list, !!c.listenOnly);
  };

  test('never includes leave on the slim background bar', () => {
    for (const role of [null, 'speaker', 'audience', 'hand', 'invited'] as const) {
      const stage: Parameters<typeof controlsFor>[0] = role ? { ...call, stage: { canOn: ['invite', 'audience'] } } : call;
      expect(pbar(stage, { ...can, role }, true)).not.toContain('leave');
    }
  });

  test('speaker gets mute alone on web, plus speaker on Android, or active camera/share', () => {
    expect(pbar(call, can, false)).toEqual(['mute']);
    expect(pbar(call, can, true)).toEqual(['mute', 'speaker']);
    expect(pbar({ ...call, camera: true }, can, true)).toEqual(['mute', 'camera']);
    expect(pbar({ ...call, screen: true }, can, true)).toEqual(['mute', 'share']);
    expect(pbar({ ...call, muted: true, listenOnly: true }, can, true)).toEqual(['deafen']);
  });

  test('stage audience gets deafen and hand or speak', () => {
    const stage = { ...call, stage: {} };
    expect(pbar(stage, { ...can, role: 'audience' })).toEqual(['deafen', 'hand']);
    expect(pbar(stage, { ...can, role: 'invited' })).toEqual(['deafen', 'speak']);
  });
});

describe('barShows', () => {
  const at = { inCall: true, phone: false, listHidden: false, listWidth: 332 };

  test('never without a call', () => {
    expect(barShows({ ...at, inCall: false, phone: true })).toBe(false);
    expect(barShows({ ...at, inCall: false, listHidden: true })).toBe(false);
  });

  test('a phone shows the bar only when the Main Call Page is minimized', () => {
    expect(barShows({ ...at, phone: true, callPage: false })).toBe(true);
    expect(barShows({ ...at, phone: true })).toBe(true);
    expect(barShows({ ...at, phone: true, callPage: true })).toBe(false);
  });

  test('a computer: only where the list is hidden or narrow', () => {
    expect(barShows(at)).toBe(false);
    expect(barShows({ ...at, listHidden: true })).toBe(true);
    expect(barShows({ ...at, listWidth: BAR_UNDER })).toBe(true);
    expect(barShows({ ...at, listWidth: BAR_UNDER + 1 })).toBe(false);
  });
});

describe('idleFaces', () => {
  test('the others, in order, at most three', () => {
    expect(idleFaces(['me', 'a', 'b', 'c', 'd'], 'me')).toEqual(['a', 'b', 'c']);
    expect(idleFaces(['a', 'me'], 'me')).toEqual(['a']);
    expect(idleFaces(['me'], 'me')).toEqual([]);
    expect(idleFaces(['a', 'b'], undefined, 1)).toEqual(['a']);
  });
});
