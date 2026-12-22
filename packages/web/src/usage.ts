/**
 * Measures where you spend your time, on this device, and sends it to the hub in batches so every device
 * sorts the same way (docs/organize.md). Counted only while the app is in front, focused and in use, and
 * only for the place that is open. Ids, seconds and times: never what was said.
 */
import { batch, computed, effect, signal } from '@preact/signals';
import { addDecayed, type UsageDelta, type UsageKind, type UsageState, type UsageView } from '@dither-chat/protocol';
import { IDLE_AFTER, NEW_VISIT_AFTER, Tracker, type Acc } from './tracker.ts';
import { placeConv, rootCommunity } from './model/places.ts';
import { afterSync, api, db, eventHooks, route, type Route } from './state.ts';
import { applyUsageEvent, pruneLocalVisitedSpaces } from './syncmodel.ts';

/** The usage keys a conversation counts for: the person for a DM; else the conversation and its community. */
function keysOfConv(convId: string): string[] {
  const c0 = db.conversations.get(convId);
  if (!c0) return [];
  const c = placeConv(c0);
  if (c.shape === 'direct' && c.peerPersonId) return [`person:${c.peerPersonId}`];
  const out = [`conversation:${c.id}`];
  const root = c.spaceIds.length ? rootCommunity(c.spaceIds[0]) : null;
  if (root) out.push(`space:${root.id}`);
  return out;
}

function keysOfRoute(r: Route): string[] {
  const out = new Set<string>();
  if ('conv' in r && r.conv) keysOfConv(r.conv).forEach((k) => out.add(k));
  if (r.view === 'space') out.add(`space:${rootCommunity(r.space)?.id ?? r.space}`);
  if ((r.view === 'people' || r.view === 'folder') && r.person) out.add(`person:${r.person}`);
  return [...out];
}

// ------------------------------------------------------------------ what the hub knows

const OUTBOX_KEY = 'dither-chat:usage-outbox';
const PENDING_KEY = 'dither-chat:usage-pending';

/** The hub's totals: fetched at start, then kept current by the hub's events (and the sync after a drop, docs/sync.md). */
export const usageState = signal<UsageState | null>(null);
export const usageLoaded = signal(false);

const localVisitedSpaces = new Set<string>();
const localSpaceVisitRev = signal(0);

eventHooks.add((ev) => {
  const s = usageState.value;
  if (ev.t === 'usage') {
    const dropped = pruneLocalVisitedSpaces(localVisitedSpaces, ev, unsentVisitedSpaces());
    if (s || dropped) {
      batch(() => {
        if (s) usageState.value = applyUsageEvent(s, ev);
        if (dropped) localSpaceVisitRev.value++;
      });
    }
    return;
  }
  if (s && ev.t === 'arrange') usageState.value = applyUsageEvent(s, ev);
});

type Batch = { batch: string; deltas: UsageDelta[] };
const read = <T>(k: string, d: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? '') ?? d;
  } catch {
    return d;
  }
};
let outbox: Batch[] = typeof localStorage !== 'undefined' ? read<Batch[]>(OUTBOX_KEY, []) : [];
let tracker: Tracker | null = null;

/** Usage as the hub has it plus what this device has not sent yet. */
export function usageOf(kind: UsageKind, id: string): Pick<UsageView, 'score' | 'visitScore' | 'at' | 'lastVisit'> | null {
  const k = `${kind}:${id}`;
  return local().get(k) ?? null;
}

function unsentVisitedSpaces(): Set<string> {
  const ids = new Set<string>();
  for (const b of outbox)
    for (const d of b.deltas) if (d.kind === 'space' && d.lastVisit) ids.add(d.id);
  for (const [k, a] of tracker?.pending ?? []) if (k.startsWith('space:') && a.lastVisit) ids.add(k.slice(6));
  return ids;
}

function syncLocalVisitedSpaces() {
  let added = false;
  for (const id of unsentVisitedSpaces()) {
    if (!localVisitedSpaces.has(id)) {
      localVisitedSpaces.add(id);
      added = true;
    }
  }
  if (added) localSpaceVisitRev.value++;
}
syncLocalVisitedSpaces();

const visitedSpaceKey = computed(() => {
  localSpaceVisitRev.value;
  const ids = new Set<string>(localVisitedSpaces);
  for (const u of usageState.value?.places ?? []) if (u.kind === 'space' && u.lastVisit) ids.add(u.id);
  return [...ids].sort().join('\n');
});
let visitedSetCache: { key: string; set: Set<string> } | null = null;
/**
 * Whether a space has ever been visited on any device. Subscribes only to the set of visited spaces,
 * so background conversation/person usage events never trigger sidebar or rail redraws (quiet.ts).
 */
export function hasVisitedSpace(id: string): boolean {
  const key = visitedSpaceKey.value;
  if (!visitedSetCache || visitedSetCache.key !== key) visitedSetCache = { key, set: new Set(key ? key.split('\n') : []) };
  return visitedSetCache.set.has(id);
}

let localCache: { state: UsageState | null; stamp: number; map: Map<string, Pick<UsageView, 'score' | 'visitScore' | 'at' | 'lastVisit'>> } | null = null;
let stamp = 0;
function local() {
  if (localCache && localCache.state === usageState.value && localCache.stamp === stamp) return localCache.map;
  const map = new Map<string, Pick<UsageView, 'score' | 'visitScore' | 'at' | 'lastVisit'>>();
  for (const u of usageState.value?.places ?? []) map.set(`${u.kind}:${u.id}`, u);
  const add = (d: UsageDelta) => {
    const k = `${d.kind}:${d.id}`;
    const cur = map.get(k);
    const next = addDecayed(cur ?? null, d);
    map.set(k, { ...next, lastVisit: Math.max(cur?.lastVisit ?? 0, d.lastVisit ?? 0) || null });
  };
  for (const b of outbox) b.deltas.forEach(add);
  for (const [k, a] of tracker?.pending ?? []) {
    const i = k.indexOf(':');
    add({ kind: k.slice(0, i) as UsageKind, id: k.slice(i + 1), ...a });
  }
  localCache = { state: usageState.value, stamp, map };
  return map;
}

export async function fetchUsage(): Promise<UsageState | null> {
  try {
    const s = await api<UsageState>('/api/usage');
    usageState.value = s;
    return s;
  } catch {
    return null;
  } finally {
    usageLoaded.value = true;
  }
}

async function flush(leaving = false) {
  if (!tracker) return;
  tick();
  const deltas = tracker.take();
  if (deltas.length) outbox.push({ batch: Math.random().toString(36).slice(2) + Date.now().toString(36), deltas });
  outbox = outbox.slice(-50);
  save();
  for (const b of [...outbox]) {
    try {
      const res = await fetch('/api/usage', { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' }, keepalive: leaving });
      if (!res.ok) break;
      outbox = outbox.filter((x) => x !== b);
      save();
    } catch {
      // Offline: the batch waits, with its id, so the hub can tell a resend from a new one.
      break;
    }
  }
}

let usageSaveTimer: ReturnType<typeof setTimeout> | null = null;
function writeUsageStorage() {
  if (usageSaveTimer !== null) {
    clearTimeout(usageSaveTimer);
    usageSaveTimer = null;
  }
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
    localStorage.setItem(PENDING_KEY, JSON.stringify([...(tracker?.pending ?? [])]));
  } catch {}
}

function save(immediate = false) {
  stamp++;
  syncLocalVisitedSpaces();
  if (immediate || typeof window === 'undefined') return writeUsageStorage();
  if (usageSaveTimer === null) usageSaveTimer = setTimeout(writeUsageStorage, 250);
}

/** Forget everything measured, on every device. */
export async function resetUsage() {
  tracker?.take();
  outbox = [];
  if (localVisitedSpaces.size) {
    localVisitedSpaces.clear();
    localSpaceVisitRev.value++;
  }
  save(true);
  await api('/api/usage', { method: 'DELETE', body: {} });
  usageState.value = usageState.value ? { ...usageState.value, places: [] } : null;
}

// ------------------------------------------------------------------ wiring

let lastInput = Date.now();
let hiddenAt: number | null = null;
/** Called when the app comes back to the front, after the hub's totals are fresh. */
export const onForeground = new Set<() => void>();

/** Visible, focused, and input in the last IDLE_AFTER: the rule for counting time, here and in the activity log. */
export const inUse = () => document.visibilityState === 'visible' && document.hasFocus() && Date.now() - lastInput < IDLE_AFTER;
let sendSoon: ReturnType<typeof setTimeout> | undefined;
const tick = () => {
  const visits = tracker?.visits;
  tracker?.update(Date.now(), keysOfRoute(route.value), inUse());
  save();
  // A visit just began: the hub hears now, so the inbox has the chat near the top by the time you leave it (docs/inbox.md).
  if (tracker && tracker.visits !== visits) {
    clearTimeout(sendSoon);
    sendSoon = setTimeout(() => flush(), 500);
  }
};

export function startUsage() {
  if (tracker || typeof window === 'undefined') return;
  tracker = new Tracker(Date.now());
  // What was measured but not yet sent when the app last closed.
  for (const [k, a] of read<[string, Acc][]>(PENDING_KEY, [])) tracker.pending.set(k, a);
  syncLocalVisitedSpaces();
  effect(() => {
    route.value;
    tick();
  });
  const input = () => {
    const was = Date.now() - lastInput >= IDLE_AFTER;
    if (was) tick();
    lastInput = Date.now();
    if (was) tick();
  };
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll']) window.addEventListener(ev, input, { passive: true, capture: true });
  window.addEventListener('focus', tick);
  window.addEventListener('blur', tick);
  document.addEventListener('visibilitychange', () => {
    tick();
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      writeUsageStorage();
      flush(true);
      return;
    }
    lastInput = Date.now();
    if (hiddenAt && Date.now() - hiddenAt > NEW_VISIT_AFTER) tracker?.newStay();
    hiddenAt = null;
    tick();
    // The totals come with the sync that follows coming back; only a device that never got them asks again.
    (usageState.value ? afterSync() : fetchUsage()).then(() => onForeground.forEach((f) => f()));
  });
  window.addEventListener('pagehide', () => {
    writeUsageStorage();
    flush(true);
  });
  setInterval(tick, 5000);
  setInterval(() => flush(), 60_000);
  flush();
  fetchUsage();
}

/** For the Organize view: decayed minutes over roughly the last week, and the last visit. */
export function usageSummary(kind: UsageKind, id: string, now = Date.now()): { minutes: number; lastVisit: number | null } {
  const u = usageOf(kind, id);
  if (!u) return { minutes: 0, lastVisit: null };
  return { minutes: (u.score * 2 ** (-(now - u.at) / (usageState.value?.halfLife ?? 7 * 86_400_000))) / 60, lastVisit: u.lastVisit };
}

