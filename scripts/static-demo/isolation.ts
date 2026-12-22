// Each demo frame cold-starts with its own preferences and no persistent worker.
export function isolateBrowser(baseUrl: URL, pageParams: URLSearchParams) {
  function createMemoryStorage(): Storage {
    const store = new Map<string, string>();
    const api: Storage = {
      get length() {
        return store.size;
      },
      key(index: number) {
        return [...store.keys()][index] ?? null;
      },
      getItem(k: string) {
        const key = String(k);
        return store.has(key) ? store.get(key)! : null;
      },
      setItem(k: string, v: string) {
        store.set(String(k), String(v));
      },
      removeItem(k: string) {
        store.delete(String(k));
      },
      clear() {
        store.clear();
      },
    };
    return new Proxy(api, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) return store.get(prop);
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value) {
        if (typeof prop === 'string' && !(prop in target)) {
          store.set(prop, String(value));
          return true;
        }
        return Reflect.set(target, prop, value);
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string' && !(prop in target)) {
          store.delete(prop);
          return true;
        }
        return Reflect.deleteProperty(target, prop);
      },
      ownKeys() {
        return [...store.keys()];
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === 'string' && store.has(prop)) {
          return { configurable: true, enumerable: true, value: store.get(prop), writable: true };
        }
        return undefined;
      },
    });
  }

  const memLocal = createMemoryStorage();
  const memSession = createMemoryStorage();
  const initialTheme = pageParams.get('theme');
  if (initialTheme) {
    memLocal.setItem('dither-chat:prefs', JSON.stringify({ theme: initialTheme }));
  }
  try {
    Object.defineProperty(window, 'localStorage', { value: memLocal, configurable: true });
  } catch {}
  try {
    Object.defineProperty(window, 'sessionStorage', { value: memSession, configurable: true });
  } catch {}

  // Stub indexedDB so `index.html` sets `e.cold = true` immediately and `snapshot.ts`/`outbox.ts` stay in memory.
  const fakeIndexedDB = {
    open() {
      const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
      const req: any = {
        result: undefined,
        error: new DOMException('IndexedDB disabled in static demo', 'SecurityError'),
        readyState: 'pending',
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
        transaction: { abort() {} },
        addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          let set = listeners.get(type);
          if (!set) listeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          listeners.get(type)?.delete(fn);
        },
        dispatchEvent(ev: Event) {
          const handler = req[`on${ev.type}`];
          if (typeof handler === 'function') handler.call(req, ev);
          for (const fn of listeners.get(ev.type) ?? []) {
            if (typeof fn === 'function') fn.call(req, ev);
            else fn.handleEvent(ev);
          }
          return true;
        },
      };
      queueMicrotask(() => {
        req.readyState = 'done';
        req.dispatchEvent(new Event('error'));
      });
      return req;
    },
    deleteDatabase() {
      const req: any = {
        result: undefined,
        error: null,
        readyState: 'pending',
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
      };
      queueMicrotask(() => {
        req.readyState = 'done';
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    cmp(a: any, b: any) {
      return a < b ? -1 : a > b ? 1 : 0;
    },
    databases: async () => [],
  };
  try {
    Object.defineProperty(window, 'indexedDB', { value: fakeIndexedDB, configurable: true });
  } catch {}

  // Service worker stub

  const mockRegistration: any = {
    scope: baseUrl.href,
    active: null,
    installing: null,
    waiting: null,
    navigationPreload: { enable: async () => {}, disable: async () => {}, setHeaderValue: async () => {}, getState: async () => ({ enabled: false }) },
    pushManager: {
      getSubscription: async () => null,
      permissionState: async () => 'denied',
      subscribe: async () => {
        throw new Error('Push unavailable in static demo');
      },
    },
    update: async () => mockRegistration,
    unregister: async () => true,
    getNotifications: async () => [],
    showNotification: async () => {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  };

  const mockServiceWorker: any = {
    controller: null,
    ready: new Promise(() => {}),
    register: async () => mockRegistration,
    getRegistration: async () => undefined,
    getRegistrations: async () => [],
    startMessages() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    oncontrollerchange: null,
    onmessage: null,
    onmessageerror: null,
  };
  try {
    Object.defineProperty(navigator, 'serviceWorker', { value: mockServiceWorker, configurable: true });
  } catch {}
}
