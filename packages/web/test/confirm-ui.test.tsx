/**
 * DOM & integration tests for Confirm.tsx, ConfirmLazy.tsx, Escape dismissal via useOverlay,
 * cancelled checkbox sync in MailKeepSection and HistorySettings, and fresh source snapshots in history.ts.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, asked, db, resetStateMock, stateMock } from './fixtures/state.ts';
import { activeDialog, askConfirm, askPrompt, settleDialog } from '../src/confirm.ts';
import { installEscape } from '../src/escape.ts';
import { closeTopLayer, dropLayer, layerCount, pushLayer, targetInTopLayer } from '../src/phone.ts';

mock.module('../src/state.ts', stateMock);

const { ConfirmLayer } = await import('../src/ui/Confirm.tsx');
const { ConfirmLayerLazy, lazyConfirmLayer } = await import('../src/ui/ConfirmLazy.tsx');
const { useMutation } = await import('../src/ui/lifetime.ts');
const { MailKeepSection } = await import('../src/ui/mail/MailKeep.tsx');
const { HistorySettings, SourceTable } = await import('../src/ui/HistorySettings.tsx');
const { retention, setSource } = await import('../src/history.ts');

let dom: DomEnv;
let uninstallEscape: (() => void) | null = null;
const cleanupIds: number[] = [];

// Deterministic timer queue so installEscape's `setTimeout(..., 0)` flushes synchronously with zero real-time waits.
let realSetTimeout: typeof setTimeout;
let realClearTimeout: typeof clearTimeout;
let timerSeq = 1;
const queuedTimers = new Map<number, () => void>();

function flushTimers() {
  for (let pass = 0; pass < 4 && queuedTimers.size > 0; pass++) {
    const batch = [...queuedTimers.entries()];
    queuedTimers.clear();
    for (const [, fn] of batch) fn();
  }
}

beforeEach(() => {
  dom = createDom('http://localhost/#/settings');
  resetStateMock();
  cleanupIds.length = 0;
  uninstallEscape = null;
  queuedTimers.clear();
  realSetTimeout = globalThis.setTimeout;
  realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => {
    const id = timerSeq++;
    queuedTimers.set(id, () => fn());
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) queuedTimers.delete(id as unknown as number);
  }) as typeof clearTimeout;
  retention.value = DEFAULT_RETENTION;
  while (activeDialog.value) settleDialog(null);
});

afterEach(async () => {
  uninstallEscape?.();
  uninstallEscape = null;
  while (activeDialog.value) settleDialog(null);
  while (cleanupIds.length) dropLayer(cleanupIds.pop()!);
  while (layerCount() > 0) closeTopLayer();
  flushTimers();
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  await dom.cleanup();
});

describe('ConfirmLayer DOM behavior', () => {
  test('confirm modal renders body, quote, and actions; focuses Cancel on danger and resolves true/false', async () => {
    await dom.mount(<ConfirmLayer />);

    const p1 = askConfirm({
      title: 'Delete message?',
      body: 'First paragraph.\n\nSecond paragraph.',
      quote: { author: 'Ann Lee', text: 'Meet at noon' },
      confirmLabel: 'Delete message',
      danger: true,
    });
    await dom.flush();

    const dialog = dom.document.body.querySelector('.confirm-dialog') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dom.document.body.querySelector('#confirm-modal-title')?.textContent).toBe('Delete message?');
    expect([...dialog.querySelectorAll('.confirm-body')].map((el) => el.textContent)).toEqual(['First paragraph.', 'Second paragraph.']);
    expect(dialog.querySelector('.confirm-quote-author')?.textContent).toBe('Ann Lee');
    expect(dialog.querySelector('.confirm-quote-text')?.textContent).toBe('Meet at noon');

    const cancelBtn = dialog.querySelector('.confirm-actions .btn.ghost') as HTMLButtonElement;
    const confirmBtn = dialog.querySelector('.confirm-actions .btn.danger') as HTMLButtonElement;
    expect(dom.document.activeElement).toBe(cancelBtn);

    confirmBtn.click();
    expect(await p1).toBe(true);
    await dom.flush();
    expect(dom.document.body.querySelector('.confirm-dialog')).toBeNull();

    // Non-danger focuses primary and backdrop click cancels.
    const p2 = askConfirm({ title: 'Publish?', confirmLabel: 'Publish' });
    await dom.flush();
    const primaryBtn = dom.document.body.querySelector('.confirm-actions .btn.primary') as HTMLButtonElement;
    expect(dom.document.activeElement).toBe(primaryBtn);
    const backdrop = dom.document.body.querySelector('.confirm-backdrop') as HTMLElement;
    backdrop.click();
    expect(await p2).toBe(false);
    await dom.flush();
    expect(dom.document.body.querySelector('.confirm-dialog')).toBeNull();
  });

  test('prompt modal handles input, requireMatch gating, submit, and cancel', async () => {
    await dom.mount(<ConfirmLayer />);

    const p1 = askPrompt({
      title: 'End Climbing?',
      placeholder: 'Climbing',
      confirmLabel: 'End group',
      danger: true,
      requireMatch: 'Climbing',
    });
    await dom.flush();

    const form = dom.document.body.querySelector('form.confirm-dialog') as HTMLFormElement;
    const input = form.querySelector('input.confirm-input') as HTMLInputElement;
    const submit = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    input.value = 'Climb';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
    expect(submit.disabled).toBe(true);

    input.value = ' Climbing ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
    expect(submit.disabled).toBe(false);

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(await p1).toBe(' Climbing ');
    await dom.flush();

    const p2 = askPrompt({ title: 'Rename folder', initial: 'Work', confirmLabel: 'Rename' });
    await dom.flush();
    const cancelBtn = dom.document.body.querySelector('.confirm-actions .btn.ghost') as HTMLButtonElement;
    cancelBtn.click();
    expect(await p2).toBeNull();
  });

  test('Escape dismisses ConfirmLayer via useOverlay LIFO without closing underlying layer', async () => {
    let baseClosed = 0;
    const baseRoot = dom.document.createElement('div');
    dom.document.body.append(baseRoot);
    cleanupIds.push(
      pushLayer(() => baseClosed++, {
        history: false,
        contains: (el) => !!el && baseRoot.contains(el),
      }),
    );

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => false,
      leave: () => {},
    });

    await dom.mount(<ConfirmLayer />);
    const pending = askConfirm({ title: 'Confirm action?', confirmLabel: 'Do it' });
    await dom.flush();

    // First Escape closes only the topmost Confirm modal (useOverlay).
    const inputTarget = dom.document.body.querySelector('.confirm-actions .btn.primary') as HTMLElement;
    inputTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushTimers();

    expect(await pending).toBe(false);
    expect(baseClosed).toBe(0);
    await dom.flush();
    expect(dom.document.body.querySelector('.confirm-dialog')).toBeNull();
    expect(layerCount()).toBe(1);
  });

  test('a failed confirmation download releases the command and queued prompt, and the next click can try again', async () => {
    const first = Promise.withResolvers<never>();
    let attempts = 0;
    const Layer = lazyConfirmLayer(async () => ++attempts === 1 ? first.promise : { ConfirmLayer });
    const decisions: boolean[] = [];
    function Action() {
      const { pending, run } = useMutation('owner', async (title: string, life) => {
        decisions.push(await askConfirm({ title, confirmLabel: 'Continue' }, life));
      }, () => { throw new Error('Unexpected command failure'); });
      return <><button disabled={!!pending} onClick={() => void run('Continue?')}>Start</button><Layer /></>;
    }
    await dom.mount(<Action />);
    const button = dom.container.querySelector('button')!;
    button.click();
    const queued = askPrompt({ title: 'Next' });
    await dom.flush();
    expect(button.disabled).toBe(true);
    first.reject(new Error('offline'));
    await dom.flush();
    expect(button.disabled).toBe(false);
    expect(activeDialog.peek()).toBeNull();
    expect(await queued).toBeNull();
    expect(decisions).toEqual([false]);
    button.click();
    await dom.flush();
    expect(dom.document.querySelector('.confirm-dialog')).not.toBeNull();
    settleDialog(false);
    await dom.flush();
    expect(decisions).toEqual([false, false]);
  });

  test('ConfirmLayerLazy loads Confirm.tsx on demand when a dialog opens', async () => {
    await dom.mount(<ConfirmLayerLazy />);
    expect(dom.document.body.querySelector('.confirm-dialog')).toBeNull();

    const pending = askConfirm({ title: 'Lazy modal?', confirmLabel: 'Yes' });
    // Flush dynamic import microtasks + Preact rerender deterministically.
    for (let i = 0; i < 8 && !dom.document.body.querySelector('.confirm-dialog'); i++) {
      await dom.flush();
      await Promise.resolve();
    }
    expect(dom.document.body.querySelector('#confirm-modal-title')?.textContent).toBe('Lazy modal?');
    (dom.document.body.querySelector('.confirm-actions .btn.primary') as HTMLButtonElement).click();
    expect(await pending).toBe(true);
  });
});

describe('cancelled checkbox sync and fresh retention snapshot', () => {
  test('MailKeepSection keeps checkbox checked when turning off Keep all mail is cancelled', async () => {
    db.mail.access = { state: 'granted' } as unknown as typeof db.mail.access;
    db.mail.accounts.set('mail_1', { id: 'mail_1', address: 'alice@example.com', label: 'Alice', kind: 'imap', color: '#3a91f5' } as unknown as P.MailAccountView);
    answers.set('/api/mail/keep', () => ({
      disk: { free: 10_000_000_000, floor: 1_000_000_000 },
      accounts: [
        {
          accountId: 'mail_1',
          keep: true,
          paused: false,
          state: 'idle',
          messages: { held: 100, total: 100 },
          bodies: 100,
          bytes: { bodies: 1024, text: 512 },
          walk: { complete: true, mailboxes: 3, done: 3, mailbox: null, back: null },
          audit: null,
          measure: { searches: 0, found: 0, held: 0, local: 0 },
          local: { on: true, missing: [] },
          storage: null,
          stopped: null,
        },
      ],
    }));

    await dom.mount(
      <>
        <MailKeepSection visible />
        <ConfirmLayer />
      </>,
    );
    await dom.flush();

    const checkbox = dom.container.querySelector('[data-mail-keep="mail_1"] .keep-toggle input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);

    // Clicking the checkbox toggles it in the browser before onChange runs; handler must keep it synced.
    checkbox.click();
    await dom.flush();
    expect(dom.document.body.querySelector('.confirm-dialog')).not.toBeNull();
    expect(checkbox.checked).toBe(true);

    // Cancelling the confirmation modal keeps checkbox checked and makes no PUT call.
    (dom.document.body.querySelector('.confirm-actions .btn.ghost') as HTMLButtonElement).click();
    await dom.flush();
    expect(checkbox.checked).toBe(true);
    expect(asked.filter((p) => p.includes('/api/mail/keep/mail_1'))).toEqual([]);
  });

  test('Forget explains the import and edit effects only for deleted or disappeared messages', async () => {
    answers.set('/api/retention', () => DEFAULT_RETENTION);
    answers.set('/api/retention/kept', () => ({ deleted: true, disappeared: true, edits: true }));
    await dom.mount(<HistorySettings />);
    await dom.flush();
    for (const kind of ['deleted', 'disappeared', 'edits']) {
      (dom.container.querySelector(`button[data-kind="${kind}"]`) as HTMLButtonElement).click();
      const body = activeDialog.value?.body;
      expect(body?.includes('earlier edits and previews')).toBe(kind !== 'edits');
      expect(body?.includes('future imports')).toBe(kind !== 'edits');
      settleDialog(null);
    }
    expect(asked).not.toContain('/api/retention/erase');
  });

  test('HistorySettings SourceTable keeps checkbox checked when turning off deleted retention is cancelled', async () => {
    db.accounts.set('acc_sig', { id: 'acc_sig', network: 'signal', label: 'Signal' } as P.AccountView);
    retention.value = {
      ...DEFAULT_RETENTION,
      adversarial: true,
      deleted: true,
      sources: { signal: { deleted: true } },
    };

    await dom.mount(
      <>
        <SourceTable kinds={[{ key: 'deleted', label: 'Keep deleted', short: 'Deleted', help: '' }]} />
        <ConfirmLayer />
      </>,
    );
    await dom.flush();

    const checkbox = dom.container.querySelector('.hist-table tr.hist-net input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);

    checkbox.click();
    await dom.flush();
    expect(dom.document.body.querySelector('.confirm-dialog')).not.toBeNull();
    expect(checkbox.checked).toBe(true);

    (dom.document.body.querySelector('.confirm-actions .btn.ghost') as HTMLButtonElement).click();
    await dom.flush();
    expect(checkbox.checked).toBe(true);
    expect(asked.filter((p) => p === '/api/retention')).toEqual([]);
  });

  test('history.ts setSource reads retention.value.sources AFTER awaiting confirmOff so concurrent changes are preserved', async () => {
    const savedBodies: unknown[] = [];
    answers.set('/api/retention', (o) => {
      if (o?.method === 'PUT') {
        savedBodies.push(o.body);
        return { ...retention.value, ...(o.body as Partial<P.RetentionSettings>) };
      }
      return retention.value;
    });

    retention.value = {
      ...DEFAULT_RETENTION,
      adversarial: true,
      deleted: true,
      sources: { signal: { deleted: true } },
    };

    const pending = setSource('signal', 'deleted', false);
    expect(activeDialog.value?.kind).toBe('confirm');

    // Simulate a concurrent change from another device arriving while the modal is open.
    retention.value = {
      ...retention.value,
      sources: {
        ...retention.value.sources,
        discord: { edits: false },
      },
    };

    settleDialog(true);
    await pending;

    expect(savedBodies.length).toBe(1);
    const saved = savedBodies[0] as { sources: P.RetentionSettings['sources']; confirm?: boolean };
    expect(saved.confirm).toBe(true);
    expect(saved.sources.signal).toEqual({ deleted: false });
    expect(saved.sources.discord).toEqual({ edits: false });
  });
});
