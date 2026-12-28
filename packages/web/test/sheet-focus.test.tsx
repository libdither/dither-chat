// Where the focus goes while a sheet is up and after it: on a phone that is whether the keyboard moves (src/sheetfocus.ts).
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';

mock.module('../src/phone.ts', phoneMock);
const { coarsePointer, imeHeight, keyboardPutAway } = await import('../src/phone.ts');
const { passFocusOn } = await import('../src/sheetfocus.ts');
const { Sheet } = await import('../src/ui/Sheet.tsx');

let dom: DomEnv;
/** Every place the focus went, in order: a bounce shows here even when it ends up right. */
let went: string[];
type Shown = { quick?: boolean; full?: boolean };
let closed = 0;

const tree = ({ quick, full }: Shown) => (
  <>
    <textarea id="draft" />
    <button id="plain">x</button>
    {quick && (
      <Sheet key="quick" label="Quick" keepKeyboard onClose={() => closed++}>
        <button id="react">👍</button>
      </Sheet>
    )}
    {full && (
      <Sheet key="full" label="Full" onClose={() => closed++}>
        <input id="search" />
      </Sheet>
    )}
  </>
);
const show = (s: Shown) => dom.rerender(tree(s));
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const focused = () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.id;
/** The keyboard put away by hand: down, with its field still focused. */
const putAway = async () => {
  imeHeight.value = 0;
  keyboardPutAway.value++;
  await dom.flush();
};

beforeEach(async () => {
  dom = createDom();
  coarsePointer.value = true;
  imeHeight.value = 0;
  closed = 0;
  went = [];
  await dom.mount(tree({}));
  document.addEventListener('focusin', (e) => went.push((e.target as Element).getAttribute('aria-label') ?? (e.target as Element).id));
});
afterEach(async () => {
  imeHeight.value = 0;
  coarsePointer.value = false;
  await dom.cleanup();
});

test('quick actions leave a draft its keyboard and selection, and nothing moves when they close', async () => {
  const draft = $<HTMLTextAreaElement>('draft');
  draft.value = 'half written';
  draft.focus();
  draft.setSelectionRange(2, 6);
  imeHeight.value = 295;
  await show({ quick: true });
  const dialog = document.querySelector('[role=dialog]')!;
  expect(focused()).toBe('draft');
  expect(dialog.getAttribute('aria-modal')).not.toBe('true');
  // A tap on a button would focus it: held off.
  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  $('react').dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  await show({});
  expect(went).toEqual(['draft']);
  expect([draft.selectionStart, draft.selectionEnd]).toEqual([2, 6]);
});

test("WebView's context menu can blur the draft just after the quick actions open", async () => {
  const draft = $<HTMLTextAreaElement>('draft');
  draft.value = 'half written';
  draft.focus();
  draft.setSelectionRange(2, 6);
  imeHeight.value = 295;
  await show({ quick: true });
  draft.blur();
  const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  document.querySelector('.sheet-layer')!.dispatchEvent(native);
  expect(native.defaultPrevented).toBe(true);
  expect(focused()).toBe('draft');
  expect([draft.selectionStart, draft.selectionEnd]).toEqual([2, 6]);
  // A deliberate transfer to a sheet control must keep the focus there.
  $('react').focus();
  $('react').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  expect(focused()).toBe('react');
});

test('Tab goes from the draft into the quick actions, which then are the dialog', async () => {
  $('draft').focus();
  imeHeight.value = 295;
  await show({ quick: true });
  $('draft').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  await dom.flush();
  expect(focused()).toBe('react');
  expect(document.querySelector('[role=dialog]')!.getAttribute('aria-modal')).toBe('true');
  await show({});
  expect(focused()).toBe('draft');
});

test('typing on closes the quick actions', async () => {
  $('draft').focus();
  imeHeight.value = 295;
  await show({ quick: true });
  $('draft').dispatchEvent(new Event('input', { bubbles: true }));
  expect(closed).toBe(1);
});

test('Back over the quick actions puts the keyboard away for good', async () => {
  $('draft').focus();
  imeHeight.value = 295;
  await show({ quick: true });
  await putAway();
  expect(focused()).toBe('Quick');
  await show({});
  expect(focused()).not.toBe('draft');
  expect(went).toEqual(['draft', 'Quick']);
});

test('a keyboard that was down stays down: a draft left focused is not focused again', async () => {
  $('draft').focus();
  await show({ quick: true });
  expect(focused()).toBe('Quick');
  await show({});
  expect(went).toEqual(['draft', 'Quick']);
});

test('without a touch keyboard the draft always gets the focus back, and so does a button', async () => {
  coarsePointer.value = false;
  $('draft').focus();
  await show({ full: true });
  await show({});
  expect(focused()).toBe('draft');
  coarsePointer.value = true;
  $('plain').focus();
  await show({ full: true });
  await show({});
  expect(focused()).toBe('plain');
});

test('a full sheet gives the keyboard back once, but not after Back closed it in the search', async () => {
  $('draft').focus();
  imeHeight.value = 295;
  await show({ full: true });
  expect(focused()).toBe('Full');
  await show({});
  expect(went).toEqual(['draft', 'Full', 'draft']);

  await show({ full: true });
  $('search').focus();
  await putAway();
  await show({});
  expect(went).toEqual(['draft', 'Full', 'draft', 'Full', 'search']);
});

for (const gap of [false, true]) {
  test(`More reactions goes straight to the picker${gap ? ', also while that still loads' : ''}`, async () => {
    $('draft').focus();
    imeHeight.value = 295;
    // As where there is no room over the keyboard: the first sheet has the focus.
    await show({ quick: true });
    $('react').focus();
    await dom.flush();
    imeHeight.value = 0;
    went.length = 0;
    passFocusOn();
    if (gap) await show({});
    await show({ full: true });
    expect(went).toEqual(['Full']);
    await show({});
    expect(went).toEqual(['Full', 'draft']);
  });
}

test('a picker that never came leaves nothing behind for the next sheet', async () => {
  $('draft').focus();
  imeHeight.value = 295;
  await show({ quick: true });
  $('react').focus();
  await dom.flush();
  passFocusOn();
  await show({});
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  went.length = 0;
  await show({ full: true });
  await show({});
  expect(went).toEqual(['Full']);
});
