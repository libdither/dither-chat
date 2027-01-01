import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { ConversationView, IdentityView, PersonView } from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { db, hub, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { chatTitle, nicknamePreviews, nicknameSaves } = await import('../src/model/nicknames.ts');
const { NicknamedName } = await import('../src/ui/Nickname.tsx');

const account = { id: 'idn_a', network: 'signal', nativeId: 'a', handle: null, displayName: 'Kit', avatar: null, isBot: false, personId: 'per_a' } satisfies IdentityView;
const person: PersonView = { id: 'per_a', name: 'Kit West', avatar: null, isSelf: false, starred: false, identityIds: [account.id], nameSource: 'network' };
function Header({ p }: { p?: PersonView }) {
  const c = { shape: 'direct', peerPersonId: p?.id, participantIds: [account.id] } as ConversationView;
  return <NicknamedName i={account} person={p} label={chatTitle(c)} title="Profile" onOpen={() => {}} />;
}
function header(p?: PersonView) {
  if (p) db.persons.set(p.id, p);
  return <Header p={p} />;
}

let dom: DomEnv;
const writes: unknown[] = [];
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  db.identities.set(account.id, account);
  writes.length = 0;
  hub.answer = async (path, opts) => { writes.push([path, opts?.body]); };
});
afterEach(async () => {
  await dom.cleanup();
  nicknamePreviews.clear();
  nicknameSaves.clear();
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

const shown = () => dom.container.querySelector('.conv-head-name')?.textContent;
const status = () => dom.container.querySelector('[role="status"]')?.textContent;
async function submit(text: string) {
  const field = await edit();
  type(field, text);
  key(field, 'Enter');
  await dom.flush();
}

test('the name changes locally, the PATCH confirms it, and live sync takes over', async () => {
  const reply = Promise.withResolvers<void>();
  hub.answer = () => reply.promise;
  await dom.mount(header(person));
  await submit('  Kit W. ');
  expect([shown(), status()]).toEqual(['Kit W.', 'Saving nickname…']);
  expect(db.persons.peek(person.id)).toEqual(person);
  reply.resolve();
  await dom.flush();
  expect([shown(), status()]).toEqual(['Kit W.', 'Nickname saved']);
  const synced = { ...person, nickname: 'Kit W.', name: 'Kit W.' };
  await dom.rerender(header(synced));
  expect(shown()).toBe('Kit W.');
  expect(nicknamePreviews.has(person.id)).toBe(false);
  await dom.rerender(header({ ...synced, name: 'Another device', nickname: 'Another device' }));
  expect(shown()).toBe('Another device');
});

test('clearing previews the main account name, and an early live update cannot confirm the request', async () => {
  const reply = Promise.withResolvers<void>();
  hub.answer = () => reply.promise;
  const named = { ...person, nickname: person.name };
  await dom.mount(header(named));
  await submit(' ');
  expect([shown(), status()]).toEqual([account.displayName, 'Saving nickname…']);
  const reset = { ...person, name: account.displayName };
  await dom.rerender(header(reset));
  expect(status()).toBe('Saving nickname…');
  reply.resolve();
  await dom.flush();
  expect([shown(), status()]).toEqual([account.displayName, 'Nickname saved']);
});

test('a rejected account nickname restores the synced name and reports the failure', async () => {
  const reply = Promise.withResolvers<void>();
  hub.answer = () => reply.promise;
  await dom.mount(header());
  await submit('Kit at work');
  expect(shown()).toBe('Kit at work');
  await dom.rerender(header(person));
  expect([shown(), status()]).toEqual([person.name, '']);
  reply.reject(new Error('Offline'));
  await dom.flush();
  await dom.rerender(header());
  expect([shown(), status()]).toEqual([account.displayName, '']);
  expect(toasted).toEqual([{ kind: 'error', title: 'Could not save nickname', body: 'Offline' }]);
});

test('a rapid correction starts from the preview and only its own response gets a check', async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  hub.answer = (_, opts) => {
    writes.push(opts?.body);
    return writes.length === 1 ? first.promise : second.promise;
  };
  await dom.mount(header(person));
  await submit('First');
  const input = await edit();
  expect(input.value).toBe('First');
  type(input, 'Second');
  key(input, 'Enter');
  await dom.flush();
  expect(writes).toEqual([{ nickname: 'First' }]);
  expect(shown()).toBe('Second');
  first.resolve();
  await dom.flush();
  expect(writes).toEqual([{ nickname: 'First' }, { nickname: 'Second' }]);
  const earlier = { ...person, nickname: 'First', name: 'First' };
  await dom.rerender(header(earlier));
  expect([shown(), status()]).toEqual(['Second', 'Saving nickname…']);
  second.resolve();
  await dom.flush();
  expect([shown(), status()]).toEqual(['Second', 'Nickname saved']);
});
