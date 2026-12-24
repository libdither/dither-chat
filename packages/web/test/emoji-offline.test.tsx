/**
 * Offline and pending-update resilience for the emoji picker (`ui/Reactions.tsx`) and emoji catalog (`emoji.ts`):
 * - `loadEmoji()` clears its cached promise on failure so a single offline/404 failure never permanently bricks emoji.
 * - `Picker` renders usable Common / Frequently used emojis and a clear retry / Switch now notice instead of spinning
 *   forever when the lazy catalog cannot load, and recovers automatically on retry or reconnect.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, connected, db, resetStateMock, stateMock } from './fixtures/state.ts';

const FAKE_EMOJI_DATA = {
  aliases: { '+1': 'thumbsup' },
  categories: [{ id: 'people', emojis: ['grinning', 'thumbsup'] }],
  emojis: {
    grinning: { name: 'Grinning Face', keywords: ['smile', 'happy'], skins: [{ native: '😀' }] },
    thumbsup: { name: 'Thumbs Up', keywords: ['yes', 'ok'], skins: [{ native: '👍' }] },
  },
};

const FAKE_CATALOG = [
  {
    id: 'people',
    name: 'Smileys & people',
    emoji: [
      { id: 'grinning', codes: ['grinning'], name: 'Grinning Face', words: ['grinning', 'grinning face', 'smile', 'happy'], skins: ['😀'] },
      { id: 'thumbsup', codes: ['thumbsup', '+1'], name: 'Thumbs Up', words: ['thumbsup', 'thumbs up', 'yes', 'ok'], skins: ['👍'] },
    ],
  },
];

let pickerFailCatalog = true;
let pickerLoaded: typeof FAKE_CATALOG | null = null;
let pickerCatalogCalls = 0;

mock.module('../src/state.ts', stateMock);
mock.module('../src/emoji.ts', () => ({
  emojiNow: () => pickerLoaded,
  loadEmoji: async () => {
    pickerCatalogCalls++;
    if (pickerLoaded) return pickerLoaded;
    if (pickerFailCatalog) throw new Error('catalog unavailable');
    pickerLoaded = FAKE_CATALOG;
    return pickerLoaded;
  },
  searchEmoji: (cats: typeof FAKE_CATALOG, q: string) => cats.flatMap((c) => c.emoji).filter((e) => e.words.some((w) => w.includes(q))),
  skinOf: (e: { skins: string[] }, tone: number) => e.skins[tone] ?? e.skins[0],
  SKIN_TONES: ['👋', '👋🏻', '👋🏼', '👋🏽', '👋🏾', '👋🏿'],
}));

const { InsertPicker } = await import('../src/ui/Reactions.tsx');
const { updateReady } = await import('../src/pwa.ts');

let dom: DomEnv;
let savedInnerW: PropertyDescriptor | undefined;
let savedInnerH: PropertyDescriptor | undefined;

beforeEach(() => {
  resetStateMock();
  updateReady.value = false;
  pickerFailCatalog = true;
  pickerLoaded = null;
  pickerCatalogCalls = 0;
  dom = createDom('http://localhost/#/inbox');
  savedInnerW = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth');
  savedInnerH = Object.getOwnPropertyDescriptor(globalThis, 'innerHeight');
  Object.defineProperty(globalThis, 'innerWidth', { value: 1200, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'innerHeight', { value: 800, configurable: true, writable: true });
});

afterEach(async () => {
  updateReady.value = false;
  if (savedInnerW) Object.defineProperty(globalThis, 'innerWidth', savedInnerW);
  else delete (globalThis as Record<string, unknown>).innerWidth;
  if (savedInnerH) Object.defineProperty(globalThis, 'innerHeight', savedInnerH);
  else delete (globalThis as Record<string, unknown>).innerHeight;
  await dom.cleanup();
});

describe('emoji catalog and picker offline / pending-update resilience', () => {
  test('real loadEmoji() clears cached rejection on failure and caches once loaded', async () => {
    const mod = await import(`../src/emoji.ts?run=${crypto.randomUUID()}`);
    let loads = 0;
    let shouldFail = true;
    const loader = async () => {
      loads++;
      if (shouldFail) throw new Error('chunk fetch failed');
      return { default: FAKE_EMOJI_DATA };
    };

    await expect(mod.loadEmoji(loader)).rejects.toThrow('chunk fetch failed');
    expect(mod.emojiNow()).toBeNull();
    expect(loads).toBe(1);

    // Second attempt after recovery must retry instead of returning the rejected promise.
    shouldFail = false;
    const cats = await mod.loadEmoji(loader);
    expect(cats).toHaveLength(1);
    expect(cats[0]!.name).toBe('Smileys & people');
    expect(mod.emojiNow()).toBe(cats);
    expect(loads).toBe(2);

    // Subsequent calls resolve from cache without importing again.
    expect(await mod.loadEmoji(loader)).toBe(cats);
    expect(loads).toBe(2);
  });

  test('picker stays usable offline when the catalog fails, shows Switch now when an update is pending, and recovers on retry', async () => {
    connected.value = false;
    db.conversations.set('conv_1', {
      id: 'conv_1',
      network: 'discord',
      shape: 'direct',
      name: 'Ann',
      spaceIds: [],
      vantages: [],
    } as unknown as P.ConversationView);
    answers.set('/api/conversations/conv_1/reaction-context', () => Promise.reject(new TypeError('Failed to fetch')));

    const inserted: string[] = [];
    await dom.mount(
      <InsertPicker
        conversationId="conv_1"
        network="discord"
        anchor={new DOMRect(100, 300, 28, 28)}
        onInsert={(t) => inserted.push(t)}
        onClose={() => {}}
      />,
    );
    await dom.flush();

    expect(pickerCatalogCalls).toBe(1);
    expect(dom.container.querySelector('.ep-offline')?.textContent).toContain('Full emoji list needs a connection to load.');
    const buttons = dom.container.querySelectorAll<HTMLButtonElement>('.ep-emoji');
    expect(buttons.length).toBeGreaterThan(0);

    // Picking one of the fallback Common emojis still works while offline.
    buttons[0]!.click();
    await dom.flush();
    expect(inserted.length).toBe(1);

    // When a new version is pending, the notice offers "Switch now" as well as "Try again".
    updateReady.value = true;
    await dom.flush();
    const noticeText = dom.container.querySelector('.ep-offline')?.textContent ?? '';
    expect(noticeText).toContain('Full emoji list is in the new version.');
    expect(noticeText).toContain('Switch now');
    expect(noticeText).toContain('Try again');

    // Once the catalog becomes reachable again, clicking "Try again" loads the full Unicode catalog.
    pickerFailCatalog = false;
    updateReady.value = false;
    await dom.flush();
    const retryBtn = [...dom.container.querySelectorAll<HTMLButtonElement>('.ep-offline button')].find((b) => b.textContent === 'Try again');
    expect(retryBtn).toBeDefined();
    retryBtn!.click();
    await dom.flush();

    expect(pickerLoaded).not.toBeNull();
    expect(dom.container.querySelector('.ep-offline')).toBeNull();
    expect(dom.container.textContent).toContain('Smileys & people');
  });

  test('picker auto-retries the emoji catalog when connection returns while open', async () => {
    connected.value = false;
    db.conversations.set('conv_2', {
      id: 'conv_2',
      network: 'discord',
      shape: 'direct',
      name: 'Bo',
      spaceIds: [],
      vantages: [],
    } as unknown as P.ConversationView);
    answers.set('/api/conversations/conv_2/reaction-context', () => Promise.reject(new TypeError('Failed to fetch')));

    await dom.mount(
      <InsertPicker
        conversationId="conv_2"
        network="discord"
        anchor={new DOMRect(100, 300, 28, 28)}
        onInsert={() => {}}
        onClose={() => {}}
      />,
    );
    await dom.flush();
    expect(dom.container.querySelector('.ep-offline')).not.toBeNull();

    // Connection recovers while picker is still open -> auto-retries and populates full catalog.
    pickerFailCatalog = false;
    connected.value = true;
    await dom.flush();

    expect(dom.container.querySelector('.ep-offline')).toBeNull();
    expect(dom.container.textContent).toContain('Smileys & people');
  });
});
