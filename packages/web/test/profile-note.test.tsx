/**
 * Tests for ProfileNote (ui/ProfileNote.tsx):
 * - commits unsaved edits for the previous targetKey BEFORE switching to a new targetKey
 * - never calls ensure()/navigate or yanks the user back on unmount (background save)
 * - ignores stale in-flight commit resolutions/errors after targetKey has changed
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { ProfileNote, saveProfileNote, type SaveNoteOptions } from '../src/ui/ProfileNote.tsx';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ProfileNote', () => {
  let dom: DomEnv;
  let realSetTimeout: typeof setTimeout;
  let realClearTimeout: typeof clearTimeout;
  let timerSeq = 1;
  const timers = new Map<number, () => void>();

  function flushTimers() {
    for (let pass = 0; pass < 4 && timers.size > 0; pass++) {
      const batch = [...timers.entries()];
      timers.clear();
      for (const [, fn] of batch) fn();
    }
  }

  function typeInto(el: HTMLTextAreaElement, value: string) {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  beforeEach(() => {
    dom = createDom('http://localhost/#/profile/p/per_a');
    timers.clear();
    realSetTimeout = globalThis.setTimeout;
    realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => {
      const id = timerSeq++;
      timers.set(id, () => fn());
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
  });

  afterEach(async () => {
    timers.clear();
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    await dom.cleanup();
  });

  test('commits unsaved edits for the previous targetKey BEFORE switching to a new targetKey', async () => {
    const calls: { who: string; note: string; opts?: SaveNoteOptions }[] = [];
    const saveA = async (note: string, opts?: SaveNoteOptions) => {
      calls.push({ who: 'per_a', note, opts });
      return true;
    };
    const saveB = async (note: string, opts?: SaveNoteOptions) => {
      calls.push({ who: 'per_b', note, opts });
      return true;
    };

    await dom.mount(<ProfileNote targetKey="per_a" saved="Old A" onSave={saveA} />);

    const ta = dom.container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('Old A');

    // Type an unsaved note on Person A (debounce timer still pending).
    typeInto(ta, 'Unsaved note for A');
    await dom.flush();
    expect(calls).toEqual([]);

    // Switch immediately to Person B before the 600 ms timer fires.
    await dom.rerender(<ProfileNote targetKey="per_b" saved="Saved B" onSave={saveB} />);

    // Person A's unsaved edit was committed to saveA (in background), NEVER to saveB!
    expect(calls).toEqual([{ who: 'per_a', note: 'Unsaved note for A', opts: { background: true } }]);
    // Textarea now shows Person B's note cleanly with idle status.
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Saved B');
    expect(dom.container.querySelector('.pf-note-status')).toBeNull();
    // Firing any remaining timers must not save anything to Person B.
    flushTimers();
    await dom.flush();
    expect(calls).toHaveLength(1);
  });

  test('ignores stale in-flight commit resolutions and errors after targetKey has changed', async () => {
    const pendingA = deferred<boolean>();
    const pendingAErr = deferred<boolean>();
    const saveA = async () => pendingA.promise;
    const saveB = async () => true;
    const saveC = async () => pendingAErr.promise;

    await dom.mount(<ProfileNote targetKey="per_a" saved="" onSave={saveA} />);

    const ta = dom.container.querySelector('textarea') as HTMLTextAreaElement;
    typeInto(ta, 'In flight A');
    await dom.flush();
    flushTimers(); // Starts in-flight commit for per_a
    await dom.flush();
    expect(dom.container.querySelector('.pf-note-status')?.textContent).toBe('Saving…');

    // Switch to per_b while per_a's save is still in flight.
    await dom.rerender(<ProfileNote targetKey="per_b" saved="Hello B" onSave={saveB} />);
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Hello B');
    expect(dom.container.querySelector('.pf-note-status')).toBeNull();

    // Now per_a's stale in-flight commit resolves true: must NOT show "Saved" or touch per_b!
    pendingA.resolve(true);
    await dom.flush();
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Hello B');
    expect(dom.container.querySelector('.pf-note-status')).toBeNull();

    // Repeat with a failing stale in-flight commit on per_c -> switching to per_d.
    await dom.rerender(<ProfileNote targetKey="per_c" saved="" onSave={saveC} />);
    typeInto(dom.container.querySelector('textarea') as HTMLTextAreaElement, 'Will fail');
    await dom.flush();
    flushTimers();
    await dom.flush();
    expect(dom.container.querySelector('.pf-note-status')?.textContent).toBe('Saving…');

    await dom.rerender(<ProfileNote targetKey="per_d" saved="Clean D" onSave={saveB} />);

    // Reject/fail per_c's stale in-flight commit: must NOT show "Could not save" on per_d!
    pendingAErr.resolve(false);
    await dom.flush();
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Clean D');
    expect(dom.container.querySelector('.pf-note-status')).toBeNull();
  });

  test('flushes unsaved edits in background on unmount without navigating or yanking the user back', async () => {
    const apiCalls: { path: string; method?: string; body?: unknown }[] = [];
    let promoted = 0;
    let savedUi = 0;
    const patched = deferred<void>();

    const fakeApi = async <T,>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> => {
      apiCalls.push({ path, method: opts?.method, body: opts?.body });
      if (path.endsWith('/person')) return { personId: 'per_new' } as T;
      patched.resolve();
      return {} as T;
    };

    const onSave = (note: string, opts?: SaveNoteOptions) =>
      saveProfileNote(
        { identityId: 'idn_1' },
        note,
        {
          api: fakeApi,
          onSaved: () => savedUi++,
          onPromoted: () => promoted++,
        },
        opts,
      );

    await dom.mount(<ProfileNote targetKey="idn_1" saved="" onSave={onSave} />);
    typeInto(dom.container.querySelector('textarea') as HTMLTextAreaElement, 'Remember this');
    await dom.flush();

    // Unmount (user clicked Back or switched away) before debounce fires.
    await dom.rerender(null);
    await patched.promise;
    await dom.flush();

    // Note was persisted to hub (creating person then patching note), but onPromoted / onSaved were NEVER called!
    expect(apiCalls).toEqual([
      { path: '/api/identities/idn_1/person', method: undefined, body: {} },
      { path: '/api/persons/per_new', method: 'PATCH', body: { note: 'Remember this' } },
    ]);
    expect(promoted).toBe(0);
    expect(savedUi).toBe(0);
  });

  test('preserves unsaved draft across incoming saved prop ticks and syncs when clean', async () => {
    const save = async () => true;
    await dom.mount(<ProfileNote targetKey="per_a" saved="v1" onSave={save} />);

    // Clean state: external sync updates draft.
    await dom.rerender(<ProfileNote targetKey="per_a" saved="v2" onSave={save} />);
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('v2');

    // User types unsaved edit: external tick must NOT overwrite typing.
    typeInto(dom.container.querySelector('textarea') as HTMLTextAreaElement, 'typing...');
    await dom.flush();
    await dom.rerender(<ProfileNote targetKey="per_a" saved="v3" onSave={save} />);
    expect((dom.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('typing...');
  });

  test('saveProfileNote saves PATCH before calling onPromoted on foreground save', async () => {
    const order: string[] = [];
    const ok = await saveProfileNote(
      { identityId: 'idn_2' },
      'hello',
      {
        api: async <T,>(path: string): Promise<T> => {
          order.push(path);
          if (path.endsWith('/person')) return { personId: 'per_2' } as T;
          return {} as T;
        },
        onSaved: (n) => order.push(`saved:${n}`),
        onPromoted: (pid) => order.push(`promoted:${pid}`),
      },
      { background: false },
    );
    expect(ok).toBe(true);
    expect(order).toEqual(['/api/identities/idn_2/person', '/api/persons/per_2', 'saved:hello', 'promoted:per_2']);
  });
});
