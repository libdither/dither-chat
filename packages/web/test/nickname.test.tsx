import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { IdentityView, PersonView } from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { hub, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { NicknamedName } = await import('../src/ui/Nickname.tsx');

const account = { id: 'idn_a', network: 'signal', nativeId: 'a', handle: null, displayName: 'Kit', avatar: null, isBot: false, personId: 'per_a' } satisfies IdentityView;
const person: PersonView = { id: 'per_a', name: 'Kit West', avatar: null, isSelf: false, starred: false, identityIds: [account.id], nameSource: 'network' };
const header = (p?: PersonView) => <NicknamedName i={account} person={p} label={p?.name ?? account.displayName} title="Profile" onOpen={() => {}} />;

let dom: DomEnv;
const writes: unknown[] = [];
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  writes.length = 0;
  hub.answer = async (path, opts) => { writes.push([path, opts?.body]); };
});
afterEach(async () => {
  await dom.cleanup();
  resetStateMock();
});

async function edit() {
  dom.container.querySelector<HTMLButtonElement>('.pair-nick-edit')!.click();
  await dom.flush();
  const input = dom.container.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  return input;
}
function type(input: HTMLInputElement, text: string) {
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function key(input: HTMLInputElement, key: string, isComposing = false) {
  return input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }));
}

test('the displayed name is editable and a live header update preserves the draft and caret', async () => {
  await dom.mount(header(person));
  const input = await edit();
  expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([person.name, person.name.length, person.name.length]);
  type(input, 'Kit W.');
  input.setSelectionRange(4, 5);
  await dom.rerender(header({ ...person, name: 'Kit Westwood' }));
  expect(document.activeElement).toBe(input);
  expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['Kit W.', 4, 5]);
  key(input, 'Enter', true);
  await dom.flush();
  expect(document.activeElement).toBe(input);
  expect(writes).toEqual([]);
  expect(key(input, 'Enter')).toBe(false);
  await dom.flush();
  expect(writes).toEqual([['/api/persons/per_a', { nickname: 'Kit W.' }]]);
});

test('leaving an unchanged name and cancelling edits never set a nickname', async () => {
  await dom.mount(header(person));
  (await edit()).blur();
  await dom.flush();
  const input = await edit();
  type(input, 'Discard');
  expect(key(input, 'Escape')).toBe(false);
  await dom.flush();
  type(await edit(), 'Discard too');
  const cancel = dom.container.querySelector<HTMLButtonElement>('[aria-label="Cancel"]')!;
  cancel.focus();
  await dom.flush();
  expect(document.activeElement).toBe(cancel);
  cancel.click();
  await dom.flush();
  expect(dom.container.querySelector('input')).toBeNull();
  expect(writes).toEqual([]);
});

test('clearing a nickname resets the person, and an account-only edit saves on blur', async () => {
  await dom.mount(header({ ...person, name: 'Kit W.', nickname: 'Kit W.' }));
  const input = await edit();
  expect(input.value).toBe('Kit W.');
  type(input, '  ');
  dom.container.querySelector<HTMLButtonElement>('[aria-label="Save nickname"]')!.click();
  await dom.flush();
  await dom.rerender(header());
  const other = await edit();
  expect(other.value).toBe(account.displayName);
  type(other, 'Kit at work');
  other.blur();
  await dom.flush();
  expect(writes).toEqual([['/api/persons/per_a', { nickname: null }], ['/api/identities/idn_a', { nickname: 'Kit at work' }]]);
});
