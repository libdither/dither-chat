/**
 * DOM tests for src/ui/Directory.tsx (pruned network Segmented with "All", separated View/Edit categories
 * controls, and ManageCategories per-row busy state, toasts, and empty/whitespace input handling).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, hub, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { activeDialog, settleDialog } = await import('../src/confirm.ts');
const { changed, flush } = await import('../src/versions.ts');
const { DirectoryPane } = await import('../src/ui/Directory.tsx');

let dom: DomEnv;
let calls: { path: string; method?: string; body?: unknown }[];

function makeSpace(id: string, network: P.Network, name: string, extra: Partial<P.SpaceView> = {}): P.SpaceView {
  return {
    id,
    network,
    nativeId: id,
    kind: 'community',
    name,
    topic: null,
    icon: null,
    accountIds: ['acc_1'],
    nativeMute: null,
    ...extra,
  } as unknown as P.SpaceView;
}

function makeCategory(id: string, name: string, extra: Partial<P.CategoryView> = {}): P.CategoryView {
  return {
    id,
    name,
    question: `Is this community about ${name}?`,
    keywords: [name.toLowerCase()],
    color: '#6b8afd',
    threshold: null,
    ...extra,
  };
}

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  dom = createDom('http://localhost/#/directory');
  resetStateMock();
  calls = [];
  hub.answer = async (path, opts) => {
    calls.push({ path, method: opts?.method, body: opts?.body });
    if (path === '/api/directory/stats') return { week: {}, mine: {} };
    return {};
  };
  changed('meta');
  flush();
});

afterEach(async () => {
  while (activeDialog.value) settleDialog(false);
  resetStateMock();
  changed('meta');
  flush();
  await dom.cleanup();
});

describe('DirectoryPane controls', () => {
  test('prunes Network Segmented to All + present networks and separates View toggles from Edit categories', async () => {
    db.accounts.set('acc_1', { id: 'acc_1', network: 'discord', label: 'Demo', status: 'online', selfIdentityId: 'idn_self', capabilities: [] } as unknown as P.AccountView);
    db.spaces.set('spc_1', makeSpace('spc_1', 'discord', 'Synth Club'));
    db.spaces.set('spc_2', makeSpace('spc_2', 'matrix', 'Open Hardware'));
    db.spaces.set('spc_3', makeSpace('spc_3', 'discord', 'Old Archive', { frozen: { at: 1_700_000_000_000, accountId: 'acc_1', reason: 'left', invite: null } }));
    changed('meta');
    flush();

    await dom.mount(<DirectoryPane onBack={() => {}} />);

    const netGroup = dom.container.querySelector('.dir-bar [aria-label="Network"]');
    expect(netGroup).not.toBeNull();
    const netButtons = [...netGroup!.querySelectorAll('button')];
    expect(netButtons.map((b) => b.textContent?.trim())).toEqual(['All', 'Discord', 'Matrix']);
    expect(netButtons[0]?.getAttribute('aria-pressed')).toBe('true');

    // Click Discord -> filters cards, toggles active button
    netButtons[1]!.click();
    await dom.flush();
    expect(netButtons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(netButtons[0]?.getAttribute('aria-pressed')).toBe('false');
    expect([...dom.container.querySelectorAll('.dir-card-name')].map((el) => el.textContent?.trim())).toEqual(['Synth Club', 'Old Archive']);

    // Clicking Discord again returns to All
    netButtons[1]!.click();
    await dom.flush();
    expect(netButtons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(dom.container.querySelectorAll('.dir-card').length).toBe(3);

    // View Segmented is separate from Network and Edit categories
    const viewGroup = dom.container.querySelector('.dir-bar [aria-label="View"]');
    expect(viewGroup).not.toBeNull();
    const viewButtons = [...viewGroup!.querySelectorAll('button')];
    expect(viewButtons.map((b) => b.textContent?.trim())).toEqual(['Hidden', 'Frozen (1)']);

    // Edit categories is a separate dialog button, not inside Network or View
    const manageBtn = dom.container.querySelector('.dir-bar button.dir-manage') as HTMLButtonElement | null;
    expect(manageBtn).not.toBeNull();
    expect(manageBtn?.getAttribute('aria-haspopup')).toBe('dialog');
    expect(manageBtn?.textContent?.trim()).toBe('Edit categories');
    expect(netGroup!.contains(manageBtn)).toBe(false);
    expect(viewGroup!.contains(manageBtn)).toBe(false);
  });

  test('omits Network Segmented when there are no places', async () => {
    changed('meta');
    flush();
    await dom.mount(<DirectoryPane onBack={() => {}} />);
    expect(dom.container.querySelector('.dir-bar [aria-label="Network"]')).toBeNull();
    expect(dom.container.querySelector('.dir-bar [aria-label="View"]')).not.toBeNull();
    expect(dom.container.querySelector('.dir-bar button.dir-manage')).not.toBeNull();
  });
});

describe('ManageCategories modal', () => {
  async function openModal() {
    db.categories = [makeCategory('cat_1', 'Gaming'), makeCategory('cat_2', 'Work')];
    changed('meta');
    flush();
    await dom.mount(<DirectoryPane onBack={() => {}} />);
    const manageBtn = dom.container.querySelector('button.dir-manage') as HTMLButtonElement;
    manageBtn.click();
    await dom.flush();
    calls = [];
    toasted.length = 0;
  }

  test('rejects empty or whitespace-only category name without locking or leaving input blank', async () => {
    await openModal();
    const rows = [...dom.document.body.querySelectorAll('.cat-edit')];
    const nameInput = rows[0]!.querySelector('input[aria-label="Name"]') as HTMLInputElement;
    expect(nameInput.value).toBe('Gaming');

    // Clear to empty and commit
    nameInput.value = '';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    await dom.flush();

    expect(calls).toEqual([]);
    expect(nameInput.value).toBe('Gaming');
    expect(nameInput.disabled).toBe(false);
    expect(rows[0]!.getAttribute('aria-busy')).toBeNull();
    expect(toasted).toContainEqual({ kind: 'error', title: 'Could not save', body: 'A category needs a name.' });

    // Whitespace-only without firing input first also restores cleanly
    toasted.length = 0;
    nameInput.value = '   ';
    nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    await dom.flush();

    expect(calls).toEqual([]);
    expect(nameInput.value).toBe('Gaming');
    expect(nameInput.disabled).toBe(false);
    expect(toasted).toContainEqual({ kind: 'error', title: 'Could not save', body: 'A category needs a name.' });
  });

  test('trims rename, marks only that row busy while saving, and toasts on success', async () => {
    await openModal();
    const pending = deferred<unknown>();
    hub.answer = async (path, opts) => {
      calls.push({ path, method: opts?.method, body: opts?.body });
      return pending.promise;
    };

    const rows = [...dom.document.body.querySelectorAll('.cat-edit')];
    const firstName = rows[0]!.querySelector('input[aria-label="Name"]') as HTMLInputElement;
    const secondName = rows[1]!.querySelector('input[aria-label="Name"]') as HTMLInputElement;

    firstName.value = '  Games  ';
    firstName.dispatchEvent(new Event('input', { bubbles: true }));
    firstName.dispatchEvent(new Event('change', { bubbles: true }));
    await dom.flush();

    expect(calls).toEqual([{ path: '/api/categories/cat_1', method: 'PATCH', body: { name: 'Games' } }]);
    expect(firstName.value).toBe('Games');
    expect(firstName.disabled).toBe(true);
    expect(rows[0]!.classList.contains('busy')).toBe(true);
    expect(rows[0]!.getAttribute('aria-busy')).toBe('true');
    // Other row stays interactive
    expect(secondName.disabled).toBe(false);
    expect(rows[1]!.classList.contains('busy')).toBe(false);

    pending.resolve({});
    await dom.flush();

    expect(firstName.disabled).toBe(false);
    expect(rows[0]!.classList.contains('busy')).toBe(false);
    expect(toasted).toContainEqual({ kind: 'info', title: 'Category saved', body: 'Games' });
  });

  test('reverts name and toasts error when PATCH fails', async () => {
    await openModal();
    hub.answer = async (path, opts) => {
      calls.push({ path, method: opts?.method, body: opts?.body });
      throw new Error('hub rejected');
    };

    const firstName = dom.document.body.querySelector('.cat-edit input[aria-label="Name"]') as HTMLInputElement;
    firstName.value = 'Boardgames';
    firstName.dispatchEvent(new Event('input', { bubbles: true }));
    firstName.dispatchEvent(new Event('change', { bubbles: true }));
    await dom.flush();

    expect(firstName.value).toBe('Gaming');
    expect(firstName.disabled).toBe(false);
    expect(toasted).toContainEqual({ kind: 'error', title: 'Could not save', body: 'hub rejected' });
  });

  test('submitting empty or whitespace-only New category does not call API or lock form', async () => {
    await openModal();
    const form = dom.document.body.querySelector('form.keyword-add') as HTMLFormElement;
    const input = form.querySelector('input') as HTMLInputElement;
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;

    expect(submitBtn.disabled).toBe(true);

    input.value = '   ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
    expect(submitBtn.disabled).toBe(true);

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await dom.flush();

    expect(calls).toEqual([]);
    expect(input.value).toBe('');
    expect(input.disabled).toBe(false);
    expect(toasted).toContainEqual({ kind: 'error', title: 'Could not add category', body: 'A category needs a name.' });
  });

  test('adding, deleting, and rescoring categories manage busy state and emit toasts', async () => {
    await openModal();
    const addPending = deferred<unknown>();
    hub.answer = async (path, opts) => {
      calls.push({ path, method: opts?.method, body: opts?.body });
      if (path === '/api/categories') return addPending.promise;
      return {};
    };

    // Add category
    const form = dom.document.body.querySelector('form.keyword-add') as HTMLFormElement;
    const input = form.querySelector('input') as HTMLInputElement;
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    input.value = '  Music  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
    expect(submitBtn.disabled).toBe(false);

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await dom.flush();
    expect(input.disabled).toBe(true);
    expect(submitBtn.textContent?.trim()).toBe('Adding…');

    addPending.resolve({ id: 'cat_3' });
    await dom.flush();
    expect(calls[0]).toEqual({ path: '/api/categories', method: undefined, body: { name: 'Music' } });
    expect(input.value).toBe('');
    expect(input.disabled).toBe(false);
    expect(toasted).toContainEqual({ kind: 'info', title: 'Category added', body: 'Music' });

    // Delete category
    const delBtn = dom.document.body.querySelector('button[aria-label="Delete Work"]') as HTMLButtonElement;
    delBtn.click();
    await dom.flush();
    expect(activeDialog.value?.title).toBe('Delete “Work”?');
    settleDialog(true);
    await dom.flush();
    expect(calls).toContainEqual({ path: '/api/categories/cat_2', method: 'DELETE', body: undefined });
    expect(toasted).toContainEqual({ kind: 'info', title: 'Category deleted', body: 'Work' });

    // Rescore
    const rescoreBtn = [...form.querySelectorAll('button')].find((b) => b.textContent?.includes('Score everything again')) as HTMLButtonElement;
    rescoreBtn.click();
    await dom.flush();
    expect(calls).toContainEqual({ path: '/api/categories/rescore', method: undefined, body: {} });
    expect(toasted).toContainEqual({ kind: 'info', title: 'Scoring started', body: 'All places are being scored again.' });
  });
});
