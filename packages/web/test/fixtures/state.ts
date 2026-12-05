/**
 * The one mock of src/state.ts for the tests that need one (snapshot.test.ts, model-memo.test.ts, network-tables.test.ts, apps.test.ts, menu-toggle.test.ts, mention-complete.test.ts, reactions.test.ts, retention-load.test.ts, threadcache.test.ts, sidebar-threads.test.ts, faces.test.ts). Bun's module mocks
 * are the whole process's, and the first test file to load state.ts fixes what it exports for the rest: so every such
 * test uses this, which has what each of them reads. Its `db` is a real empty one (syncmodel.ts). `selfIds`: the
 * identities a test calls yours (none unless it says).
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { emptyDb } from '../../src/syncmodel.ts';
import { dataVersion } from '../../src/versions.ts';

export const db = emptyDb();
/** Empties `db` in place (the mock hands out this one object), for a test that builds its own world each time. */
export function resetDb() {
  Object.assign(db, emptyDb());
}
export const selfIds = new Set<string>();
/** Whether the live socket is open, as state.ts says it. */
export const connected = signal(false);
/** What api() answers, by path; a path with no answer fails as an unreachable hub does (a TypeError). */
export const answers = new Map<string, (opts?: unknown) => unknown>();
/** Each path api() was called with, in order. */
export const asked: string[] = [];
/** What `api` answers for any path, for a test that asks the hub (threadcache.test.ts); `answers` comes first. */
export const hub: { answer: ((path: string, opts?: unknown) => Promise<unknown>) | null } = { answer: null };
export const timelines = new Map<string, { key: string; messages: P.MessageView[] }>();
export const quoted = new Map<string, P.MessageView>();
export const toasts: unknown[] = [];

/** This device's settings, as state.ts's pref() reads them and setPrefs() sets them. */
const settings: Record<string, unknown> = { sendAs: {} };

export const phoneMock = () => ({
  phone: signal(false),
  useLayer: () => {},
  slideAway: (_el: unknown, done: () => void) => done(),
  useSheetDrag: () => {},
  haptic: () => {},
  layerCount: () => 0,
  reducedMotion: () => false,
});

export const stateMock = () => ({
  db,
  dataVersion,
  eventHooks: new Set(),
  inbox: { value: [] },
  mailTriage: { value: [] },
  pref: (k: string) => settings[k],
  setPrefs: (p: Record<string, unknown>) => void Object.assign(settings, p),
  isSelfIdentity: (id: string | null | undefined) => !!id && selfIds.has(id),
  toast: (t: unknown) => void toasts.push(t),
  changed: () => {},
  patchMessage: (id: string, patch: (m: P.MessageView) => P.MessageView) => {
    for (const t of timelines.values()) {
      const i = t.messages.findIndex((x) => x.id === id);
      if (i >= 0) t.messages[i] = patch(t.messages[i]);
    }
    const q = quoted.get(id);
    if (q) quoted.set(id, patch(q));
  },
  loaded: { value: false },
  quoted,
  rev: { value: 0 },
  route: { value: { view: 'inbox' } },
  timelines,
  connected,
  api: async (path: string, opts?: unknown) => {
    asked.push(path);
    const answer = answers.get(path);
    if (answer) return answer(opts);
    if (hub.answer) return hub.answer(path, opts);
    throw new TypeError('Failed to fetch');
  },
});
