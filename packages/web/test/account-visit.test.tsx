import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { holdTimers } from './fixtures/pollTimers.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, asked, navigated, resetStateMock, stateMock } from './fixtures/state.ts';
import { ClientProvider } from '../src/client/context.tsx';
import { createClientStore } from '../src/client/store.ts';
import { activeDialog, askConfirm, settleDialog } from '../src/confirm.ts';

mock.module('../src/state.ts', stateMock);
const { AccountPane } = await import('../src/ui/AccountPane.tsx');

let dom: DomEnv;
let client: ReturnType<typeof createClientStore>;
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  answers.set('/api/imports', () => ({ sources: [] }));
  client = createClientStore();
  for (const id of ['alpha', 'beta']) {
    client.db.accounts.set(id, {
      id, label: id, network: 'discord', color: '#383838', status: 'online', attention: null,
      selfIdentityId: null, capabilities: [], liveView: false, demo: true, createdAt: 1,
      managedBy: { url: null, origin: 'self' },
    });
  }
});
afterEach(async () => {
  await dom.cleanup();
  while (activeDialog.value) settleDialog(null);
});

const visit = (id: string) => dom.rerender(<ClientProvider client={client}><AccountPane accountId={id} /></ClientProvider>);
const purge = () => dom.container.querySelector<HTMLInputElement>('.danger input')!;
const remove = () => dom.container.querySelector<HTMLButtonElement>('button.danger')!;
const toggleLog = () => dom.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();

test('a switch clears the destructive choice and the log even when the first request ignores abort', async () => {
  const first = Promise.withResolvers<string>();
  let signal!: AbortSignal;
  answers.set('/api/accounts/alpha/log', (o) => {
    signal = o!.signal as AbortSignal;
    return first.promise;
  });
  answers.set('/api/accounts/beta/log', () => 'second');
  await visit('alpha');
  purge().click();
  toggleLog();
  await dom.flush();
  expect(purge().checked).toBe(true);
  expect(signal.aborted).toBe(false);
  await visit('beta');
  expect(signal.aborted).toBe(true);
  expect(purge().checked).toBe(false);
  expect(dom.container.textContent).toContain('Adapter log');
  toggleLog();
  await dom.flush();
  first.resolve('first');
  await dom.flush();
  expect(dom.container.querySelector('.log-view')?.textContent).toBe('second');
});

test('closing the log aborts a retry, reopening starts fresh', async () => {
  await visit('alpha');
  toggleLog();
  await dom.flush();
  const retry = dom.container.querySelector<HTMLButtonElement>('[role=alert] button')!;
  expect(retry.textContent).toBe('Try again');
  let signal!: AbortSignal;
  answers.set('/api/accounts/alpha/log', (o) => {
    signal = o!.signal as AbortSignal;
    return 'ready';
  });
  retry.click();
  await dom.flush();
  expect(dom.container.querySelector('.log-view')?.textContent).toBe('ready');
  toggleLog();
  await dom.flush();
  expect(signal.aborted).toBe(true);
  expect(dom.container.querySelector('.log-view')).toBeNull();
  toggleLog();
  await dom.flush();
  expect(signal.aborted).toBe(false);
});

test('losing session permission withdraws the confirmation and forgets the checkbox', async () => {
  await visit('alpha');
  purge().click();
  await dom.flush();
  remove().click();
  expect(activeDialog.value?.body).toContain('delete its session');
  const a = client.db.accounts.get('alpha')!;
  client.db.accounts.set(a.id, { ...a, managedBy: { url: null, origin: 'import' } });
  client.versions.accountsRev.value++;
  await dom.flush();
  expect(activeDialog.value).toBeNull();
  expect(purge()).toBeNull();
  client.db.accounts.set(a.id, a);
  client.versions.accountsRev.value++;
  await dom.flush();
  expect(purge().checked).toBe(false);
  expect(asked.filter((path) => path.startsWith('/api/accounts/'))).toEqual([]);
});

test('leaving withdraws a queued confirmation without disturbing another dialog', async () => {
  const other = askConfirm({ title: 'Other', confirmLabel: 'Continue' });
  await visit('alpha');
  remove().click();
  await visit('beta');
  expect(activeDialog.value?.title).toBe('Other');
  settleDialog(true);
  expect(await other).toBe(true);
  expect(activeDialog.value).toBeNull();
  expect(asked.filter((path) => path.startsWith('/api/accounts/'))).toEqual([]);
});

test('two clicks start one write and its completion cannot navigate away from another visit', async () => {
  const done = Promise.withResolvers<void>();
  answers.set('/api/accounts/alpha', () => done.promise);
  await visit('alpha');
  remove().click();
  remove().click();
  settleDialog(true);
  await dom.flush();
  expect(asked.filter((path) => path.startsWith('/api/accounts/'))).toEqual(['/api/accounts/alpha']);
  expect(activeDialog.value).toBeNull();
  await visit('beta');
  done.resolve();
  await dom.flush();
  expect(navigated).toEqual([]);
});

test('the live deletion can arrive before the HTTP reply without stranding the account page', async () => {
  const done = Promise.withResolvers<void>();
  answers.set('/api/accounts/alpha?purge=1', () => done.promise);
  await visit('alpha');
  purge().click();
  await dom.flush();
  remove().click();
  settleDialog(true);
  await dom.flush();
  expect(asked).toContain('/api/accounts/alpha?purge=1');
  client.db.accounts.delete('alpha');
  client.versions.accountsRev.value++;
  await dom.flush();
  expect(remove()).toBeNull();
  done.resolve();
  await dom.flush();
  expect(navigated).toEqual([{ view: 'accounts' }]);
});

test('starting and finishing an upload preserves input and polling resumes after a transient failure', async () => {
  using timers = holdTimers(1500, 15_000);
  const upload = Promise.withResolvers<never>();
  let reads = 0;
  answers.set('/api/imports', (o) => {
    if (o?.body) return upload.promise;
    if (++reads === 2) throw new Error('offline');
    return { sources: [{ id: 'backup', accountId: 'alpha', label: 'Backup', status: 'needs-passphrase', size: 2, addedAt: 1, addedBy: 'upload' }] };
  });
  await visit('alpha');
  const input = dom.container.querySelector<HTMLInputElement>('.import-pass input')!;
  input.value = '123';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const file = dom.container.querySelector<HTMLInputElement>('input[type=file][multiple]')!;
  Object.defineProperty(file, 'files', { value: [new File(['abc'], 'test.txt')] });
  file.dispatchEvent(new Event('change', { bubbles: true }));
  await dom.flush();
  expect(reads).toBe(1);
  expect(timers.pending()).toEqual([1500]);
  timers.fire(1500);
  await dom.flush();
  expect(input.isConnected).toBe(true);
  expect(dom.container.querySelector('[role=alert]')).toBeNull();
  upload.reject(new Error('cancelled'));
  await dom.flush();
  expect(reads).toBe(3);
  expect(timers.pending()).toEqual([15_000]);
  expect(dom.container.querySelector('.import-pass input')).toBe(input);
  expect(input.value).toBe('123');
});

test('a disabled Matrix account does not request encryption status', async () => {
  const a = client.db.accounts.get('alpha')!;
  client.db.accounts.set(a.id, { ...a, network: 'matrix', status: 'disabled', demo: false });
  await visit(a.id);
  expect(asked).not.toContain('/api/accounts/alpha/action');
  expect(dom.container.textContent).not.toContain('Could not load encryption status');
});
