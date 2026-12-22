import type { api as hubApi } from '../../src/api.ts';
import { createClientStore } from '../../src/client/store.ts';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
    key: (index) => [...data.keys()][index] ?? null,
  };
}

type Options = Pick<NonNullable<Parameters<typeof createClientStore>[0]>, 'prefs' | 'route'>;
type Init = Parameters<typeof hubApi>[1];

/** A fresh client per test. Unanswered paths fail locally and never reach the network. */
export function createTestClient(opts: Options = {}) {
  const storage = memoryStorage();
  const store = createClientStore({ ...opts, storage });
  const answers = new Map<string, (init: Init) => unknown>();
  const asked: string[] = [];
  async function api<T>(path: string, init?: Init): Promise<T> {
    asked.push(path);
    const answer = answers.get(path);
    if (!answer) throw new TypeError(`No test response for ${path}`);
    return await answer(init) as T;
  }
  function reset() {
    store.reset();
    storage.clear();
    answers.clear();
    asked.length = 0;
  }
  return { ...store, storage, api, answers, asked, reset };
}
