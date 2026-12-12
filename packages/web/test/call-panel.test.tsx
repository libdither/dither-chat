/**
 * DOM rendering tests for src/ui/CallPanel.tsx and src/ui/CallControls.tsx.
 * Covers connecting/live/stage/muted/deafened controls, participant badges and states,
 * soundboard rendering, stats line, navigation callback, and mute/deafen/leave actions.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import type { ActiveCall } from '../src/call.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, navigated, resetStateMock, selfIds, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { activeCall, roomOnPage } = await import('../src/call.ts');
const { CallPanel } = await import('../src/ui/CallPanel.tsx');
const { CallControls } = await import('../src/ui/CallControls.tsx');
const { closeMenu, contextMenu } = await import('../src/ui/ContextMenu.tsx');

let dom: DomEnv;

function seedCallWorld() {
  db.accounts.set('acc_1', {
    id: 'acc_1',
    network: 'discord',
    label: 'Demo',
    status: 'online',
    selfIdentityId: 'idn_self',
    capabilities: ['calls', 'stage', 'soundboard', 'callVolume', 'watchStreams'],
  } as unknown as P.AccountView);
  selfIds.add('idn_self');
  db.identities.set('idn_self', { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: 'u_self', displayName: 'Me', handle: 'me', avatar: null, personId: 'per_self' } as unknown as P.IdentityView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: 'per_alice' } as unknown as P.IdentityView);
  db.identities.set('idn_bob', { id: 'idn_bob', accountId: 'acc_1', network: 'discord', nativeId: 'u_bob', displayName: 'Bob Chen', handle: 'bob', avatar: null, personId: 'per_bob' } as unknown as P.IdentityView);
  db.persons.set('per_alice', { id: 'per_alice', name: 'Alice Rivera', isSelf: false } as unknown as P.PersonView);
  db.persons.set('per_bob', { id: 'per_bob', name: 'Bob Chen', isSelf: false } as unknown as P.PersonView);
  db.conversations.set('cnv_voice', {
    id: 'cnv_voice',
    network: 'discord',
    nativeId: 'vc_1',
    shape: 'channel',
    variant: 'voice',
    name: 'Lounge',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: ['spc_1'],
    participantIds: [],
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
  } as unknown as P.ConversationView);
  stateMock().setPrefs({ callSounds: false });
}

function makeCall(overrides: Partial<ActiveCall> = {}): ActiveCall {
  return {
    conversationId: 'cnv_voice',
    accountId: 'acc_1',
    mode: 'bridge',
    phase: 'live',
    muted: false,
    deafened: false,
    participants: [],
    since: 1_700_000_000_000,
    effects: [],
    video: [],
    camera: false,
    screen: false,
    timing: { connected: 450 },
    ...overrides,
  };
}

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  activeCall.value = null;
  roomOnPage.value = null;
  closeMenu();
  seedCallWorld();
});

afterEach(async () => {
  activeCall.value = null;
  roomOnPage.value = null;
  closeMenu();
  resetStateMock();
  await dom.cleanup();
});

test('CallPanel renders connecting/empty states, participant badges/states, stats, and navigates on Open button click', async () => {
  const connecting = makeCall({ phase: 'connecting', participants: [] });
  activeCall.value = connecting;
  await dom.mount(<CallPanel call={connecting} />);
  expect(dom.container.querySelector('.call-empty')?.textContent).toBe('Joining…');

  const liveEmpty = makeCall({ phase: 'live', participants: [] });
  activeCall.value = liveEmpty;
  await dom.rerender(<CallPanel call={liveEmpty} />);
  expect(dom.container.querySelector('.call-empty')?.textContent).toBe('Nobody else is here yet.');

  const live = makeCall({
    phase: 'live',
    participants: [
      { id: 'idn_self', speaking: false, muted: true, deafened: false },
      { id: 'idn_alice', speaking: true, muted: false, deafened: false, streaming: true, volume: 150 },
      { id: 'idn_bob', speaking: false, muted: true, serverMuted: true, deafened: true, localMute: true },
    ],
    stats: { sent: 250_000, received: 1_500_000, rttMs: 28, jitterMs: 3, packetsLost: 0, codec: 'audio/opus', path: 'host' },
  });
  activeCall.value = live;
  await dom.rerender(<CallPanel call={live} />);

  const rows = [...dom.container.querySelectorAll('.call-people li')];
  expect(rows).toHaveLength(3);

  // Self row is disabled for person menu; Alice shows LIVE + volume % + Watch button; Bob has local-mute class & moderator label.
  const selfBtn = rows[0]?.querySelector('button.call-person') as HTMLButtonElement;
  expect(selfBtn.disabled).toBe(true);
  const aliceBtn = rows[1]?.querySelector('button.call-person') as HTMLButtonElement;
  expect(aliceBtn.disabled).toBe(false);
  expect(aliceBtn.getAttribute('aria-label')).toContain('Alice Rivera');
  expect(aliceBtn.getAttribute('aria-label')).toContain('speaking');
  expect(aliceBtn.getAttribute('aria-label')).toContain('live');
  expect(rows[1]?.querySelector('.live-tag')?.textContent).toBe('LIVE');
  expect(rows[1]?.querySelector('.call-vol')?.textContent).toBe('150%');
  expect(rows[1]?.querySelector('.call-watch')?.textContent).toBe('Watch');

  expect(rows[2]?.className).toContain('local-mute');
  const bobBtn = rows[2]?.querySelector('button.call-person') as HTMLButtonElement;
  expect(bobBtn.getAttribute('aria-label')).toContain('muted by a moderator');
  expect(bobBtn.getAttribute('aria-label')).toContain('muted for you');

  // Clicking Alice opens the participant context menu with a live volume row and local-mute option.
  aliceBtn.click();
  await dom.flush();
  expect(contextMenu.value).not.toBeNull();
  const items = contextMenu.value?.items ?? [];
  const volumeRow = items.find((it) => it.kind === 'row');
  expect(volumeRow).toBeDefined();
  const rowHost = dom.document.createElement('div');
  dom.document.body.appendChild(rowHost);
  const { render: preactRender } = await import('preact');
  if (volumeRow && volumeRow.kind === 'row') {
    preactRender(volumeRow.render(() => {}, false), rowHost);
    await dom.flush();
    expect(rowHost.querySelector('.cm-label')?.textContent).toBe('Volume for you: 150%');
    const slider = rowHost.querySelector('input.call-volume') as HTMLInputElement;
    expect(slider.value).toBe('150');
    slider.value = '80';
    slider.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    await dom.flush();
    expect(rowHost.querySelector('.cm-label')?.textContent).toBe('Volume for you: 80%');
    expect(activeCall.value?.participants.find((p) => p.id === 'idn_alice')?.volume).toBe(80);
    preactRender(null, rowHost);
  }
  rowHost.remove();
  const muteItem = items.find((it) => 'label' in it && it.label === 'Mute for you' && 'run' in it);
  expect(muteItem).toBeDefined();
  if (muteItem && 'run' in muteItem && muteItem.run) muteItem.run();
  expect(activeCall.value?.participants.find((p) => p.id === 'idn_alice')?.localMute).toBe(true);

  // Stats line renders codec, path, RTT, bytes, and join duration.
  const stats = dom.container.querySelector('.call-stats')?.textContent ?? '';
  expect(stats).toContain('audio/opus');
  expect(stats).toContain('28 ms');
  expect(stats).toContain('250 kB');
  expect(stats).toContain('1.5 MB');
  expect(stats).toContain('joined in 0.5 s');

  // Open conversation button navigates to the voice channel.
  const gotoBtn = dom.container.querySelector('button.call-goto') as HTMLButtonElement;
  expect(gotoBtn.textContent).toContain('Open Lounge');
  gotoBtn.click();
  await dom.flush();
  expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_voice' }]);
});

test('CallPanel splits stage speakers and audience, shows hand-up markers, and renders soundboard sounds', async () => {
  const stageCall = makeCall({
    stage: { topic: 'Town Hall' },
    participants: [
      { id: 'idn_self', speaking: false, muted: true, deafened: false, stage: 'audience' },
      { id: 'idn_alice', speaking: true, muted: false, deafened: false, stage: 'speaker' },
      { id: 'idn_bob', speaking: false, muted: true, deafened: false, stage: 'hand' },
    ],
    sounds: { list: [{ id: 'snd_1', guild: 'g_1', name: 'Airhorn', emoji: '📣' }] },
  });
  activeCall.value = stageCall;
  await dom.mount(<CallPanel call={stageCall} />);

  expect(dom.container.querySelector('.call-stage-topic')?.textContent).toContain('Town Hall');
  expect(dom.container.querySelector('.call-stage-you')?.textContent).toContain('Listening');
  const sections = [...dom.container.querySelectorAll('.call-section')].map((h) => h.textContent);
  expect(sections).toEqual(['Speakers', 'Listening']);
  const lists = [...dom.container.querySelectorAll('ul.call-people')];
  expect(lists[0]?.textContent).toContain('Alice Rivera');
  expect(lists[1]?.textContent).toContain('Bob Chen');
  expect(lists[1]?.textContent).toContain('✋');

  // Opening the soundboard renders the sound button.
  const sbBtn = dom.container.querySelector('.call-sounds button.chip-btn') as HTMLButtonElement;
  expect(sbBtn.getAttribute('aria-expanded')).toBe('false');
  sbBtn.click();
  await dom.flush();
  expect(sbBtn.getAttribute('aria-expanded')).toBe('true');
  expect(dom.container.querySelector('.call-sound')?.textContent).toContain('Airhorn');
});

test('CallControls renders mute, deafen, and leave buttons and drives activeCall state transitions', async () => {
  const live = makeCall({ muted: false, deafened: false });
  activeCall.value = live;
  const renderControls = () => (activeCall.value ? <CallControls call={activeCall.value} /> : null);
  await dom.mount(renderControls());

  const muteBtn = () => dom.container.querySelector('button[aria-label="Mute"]') as HTMLButtonElement;
  const deafenBtn = () => dom.container.querySelector('button[aria-label="Deafen"]') as HTMLButtonElement;
  const leaveBtn = () => dom.container.querySelector('button[aria-label="Leave"]') as HTMLButtonElement;

  expect(muteBtn().getAttribute('aria-pressed')).toBe('false');
  expect(deafenBtn().getAttribute('aria-pressed')).toBe('false');

  // Click Mute -> call becomes muted.
  muteBtn().click();
  await dom.rerender(renderControls());
  expect(activeCall.value?.muted).toBe(true);
  expect(muteBtn().getAttribute('aria-pressed')).toBe('true');

  // Click Deafen -> call becomes both muted and deafened.
  deafenBtn().click();
  await dom.rerender(renderControls());
  expect(activeCall.value?.deafened).toBe(true);
  expect(activeCall.value?.muted).toBe(true);
  expect(deafenBtn().getAttribute('aria-pressed')).toBe('true');

  // Clicking Mute while muted+deafened unmutes AND undeafens (Discord behavior).
  muteBtn().click();
  await dom.rerender(renderControls());
  expect(activeCall.value?.muted).toBe(false);
  expect(activeCall.value?.deafened).toBe(false);

  // Clicking Leave ends the call.
  leaveBtn().click();
  await dom.rerender(renderControls());
  expect(activeCall.value?.phase).toBe('ended');
});
