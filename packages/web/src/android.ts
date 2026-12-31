/**
 * The Android app's bridge (apps/android). There the page runs in a WebView that injects `DitherAndroid`, a
 * message port restricted to the hub's origin (WebViewCompat.addWebMessageListener). It does what a WebView cannot:
 * keep a call alive with the screen off, keep a voice message or video playing with the screen off (nowplaying.ts), pick
 * the audio route, and receive push through UnifiedPush.
 *
 * Messages are JSON both ways, `{ t: ... }`. Everywhere else `android` is null and nothing here runs.
 */
import { decodeEvent, encodeCommand, type AndroidCommand, type AndroidEvent, type CameraEvent, type Reply, type ReplyTag, type RpcCommand } from './android-bridge.generated.ts';
import { effect, signal } from '@preact/signals';
import { activeCall, callRole } from './callState.ts';
import { noteOpen } from './activity.ts';
import { reportAppCrashes, type AppCrash } from './errors.ts';
import { addArrived, onArrivedDone, receiveTapContext } from './arrived.ts';
import { accountsRev, connected, convNamesRev, db, freshHooks, openFromNotification, pref, rev, route, spacesRev, unreachable, wakeLink } from './state.ts';
import { login } from './login.ts';
import { afterContent } from './boot.ts';
import type { AudioRoute } from './callmarks.ts';
import type * as P from '@dither-chat/protocol';
import { onIme, keepKeyboardRoom } from './phone.ts';
import { control, onNowPlaying } from './nowplaying.ts';
import { readIn } from './shade.ts';

export interface AndroidPort {
  postMessage(msg: string): void;
  addEventListener(type: 'message', fn: (e: { data: string }) => void): void;
}

const port: AndroidPort | null = (globalThis as any).DitherAndroid ?? null;

export type NativeShare = Pick<Extract<AndroidEvent, { t: 'share' }>, 'id' | 'text' | 'files' | 'conversationId'>;

interface NativePush {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * A history upload the app runs itself, so it goes on with the app closed (apps/android Uploads.kt). `listing`: the
 * picked files are being listed; `running`, `paused`, `error`: the job; `done` and `failed` are said once.
 */
interface NativeUpload {
  state: 'listing' | 'running' | 'paused' | 'error' | 'done' | 'failed';
  accountId: string;
  source?: string | null;
  name?: string | null;
  received: number;
  size: number;
  files?: number;
  error: string | null;
}

/** A UnifiedPush distributor app on the phone, as the app sees it. Older builds of the app report package names only. */
interface Distributor {
  pkg: string;
  label: string;
  /** Android does not restrict its battery use, so it can hold its connection. Unknown on older builds. */
  batteryOk?: boolean;
}

interface AppInfo {
  version: string;
  distributors: Distributor[];
  /** The distributor this app registered with, if any. */
  current: string | null;
  /** This app may post notifications. Unknown on older builds. */
  notifications?: boolean;
  /** What this build of the app can open for the page: 'app' (another app), 'appInfo', 'notifications'. */
  opens: string[];
  /** Web domains Android will send to this app. Absent when the system cannot report the selection. */
  linkHosts?: string[];
  /**
   * The phone's photos and files for the message box's panel (apps/android Device.kt), on builds that list 'device':
   * what Android lets the app read, and the token of the private address the bytes are served at.
   */
  device?: { media: 'all' | 'partial' | 'none'; files: boolean; token: string };
}

interface PendingRpc {
  rid: number;
  legacyType?: string;
  settle: (d: AndroidEvent) => void;
}

// Each name is a disabled-by-default .Link… activity alias in AndroidManifest.xml.
// Profiles with no preview still work when New can offer a direct conversation.
const accountLinks: Partial<Record<P.Network, [lookup: string, contact?: string]>> = {
  discord: ['DiscordInvite', 'DiscordPerson'],
  signal: ['SignalGroup', 'SignalContact'],
  whatsapp: ['WhatsAppGroup', 'WhatsAppContact'],
  telegram: ['TelegramJoin', 'Telegram'],
  messenger: ['Messenger'],
  instagram: ['Instagram'],
  x: ['X'],
};

function joined(id: string) {
  void [convNamesRev.value, spacesRev.value];
  for (const s of db.spaces.peekValues()) if (s.accountIds.includes(id)) return true;
  for (const c of db.conversations.peekValues()) if (c.vantages.some((v) => v.accountId === id)) return true;
  return false;
}

function linkKinds({ id, network, status, capabilities }: P.AccountView): string[] {
  if (status !== 'online') return [];
  const kinds = [];
  const resolve = capabilities.includes('resolve');
  const direct = resolve || capabilities.includes('openDirect');
  const [lookup, contact] = accountLinks[network] ?? [];
  if (resolve && lookup) kinds.push(lookup);
  if (direct && contact) kinds.push(contact);
  if (network === 'discord' && joined(id)) kinds.push('DiscordChat');
  if (network === 'matrix' && (direct || joined(id))) kinds.push('Matrix');
  if (network === 'x' && capabilities.includes('posts')) kinds.push('XPost');
  return kinds;
}

interface AndroidBridgeDeps {
  reportCrashes?: (list: AppCrash[], version?: string) => Promise<string[]>;
  wakeLink?: (reason: 'wake' | 'network') => void;
}

/**
 * Creates an Android bridge controller over a WebView message port.
 *
 * RPC requests (`request` and `ask`) share a single `rid` correlation map so concurrent requests
 * never collide; `ask` also registers a legacy fallback by reply type `t` / `${t}.error` for older
 * APKs that do not echo `rid`. Crash uploads use a two-phase protocol: Android retains persisted
 * crash files until this side posts them and replies with `{ t: 'crashes.done', ids }`.
 */
export function createAndroidBridge(p: AndroidPort, deps: AndroidBridgeDeps = {}) {
  const reportCrashes = deps.reportCrashes ?? reportAppCrashes;
  const onWakeLink = deps.wakeLink ?? wakeLink;
  const byRid = new Map<number, PendingRpc>();
  const legacyByType = new Map<string, PendingRpc>();
  let rids = 0;
  let listening = false;
  let ridCapable = false;

  const info = signal<AppInfo | null>(null);
  const audio = signal<{ routes: AudioRoute[]; current: number | null } | null>(null);
  const push = signal<NativePush | null | undefined>(undefined);
  const upload = signal<NativeUpload | null>(null);
  const share = signal<NativeShare | null>(null);
  const sharedDraft = signal<{ convId: string; text: string; files: File[] } | null>(null);

  const send = (msg: AndroidCommand) => {
    p.postMessage(encodeCommand(msg));
  };

  const cleanup = (entry: PendingRpc) => {
    byRid.delete(entry.rid);
    if (entry.legacyType && legacyByType.get(entry.legacyType) === entry) {
      legacyByType.delete(entry.legacyType);
    }
  };

  /** Unified `rid`-correlated RPC (with optional legacy `t`/`${t}.error` fallback for older APKs). */
  const request = <C extends RpcCommand>(msg: C, ms = 30_000, legacyType?: ReplyTag<C>): Promise<Reply<C>> => {
    const rid = ++rids;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup(entry);
        reject(new Error('The app did not answer.'));
      }, ms);
      const entry: PendingRpc = {
        rid,
        legacyType,
        settle(d) {
          clearTimeout(timer);
          if (d.error) reject(Object.assign(new Error(d.error), { data: d }));
          else resolve(d as Reply<C>);
        },
      };
      byRid.set(rid, entry);
      if (legacyType && !ridCapable) legacyByType.set(legacyType, entry);
      send({ ...msg, rid });
    });
  };

  // Never register handlers from a saved snapshot. A new connection needs a new sync.
  const fresh = signal(false);
  let tidied = false;
  const tidyNative = () => {
    if (tidied || !fresh.peek() || login.peek() || !info.peek()?.opens.includes('notifications.list')) return;
    tidied = true;
    void request({ t: 'notifications.list' }, 5_000)
      .then((res) => {
        const check = readIn(db);
        const items = (res.items ?? [])
          .filter((n) => !n.keep && check(n.tag, n.ts, {}) === true)
          .map(({ tag, ts }) => (ts === undefined ? { tag } : { tag, upTo: ts }));
        if (items.length) send({ t: 'notifications.clear', items });
      })
      .catch(() => {});
  };
  const watchLinks = () => {
    const synced = () => {
      tidied = false;
      fresh.value = true;
      tidyNative();
    };
    freshHooks.add(synced);
    let last: string | undefined;
    const stop = effect(() => {
      if (!connected.value) fresh.value = false;
      if (!info.value?.opens.includes('links')) return;
      if (!fresh.value && last === undefined && !login.value && !unreachable.value) return;
      void accountsRev.value;
      const kinds = fresh.value && !login.value ? [...new Set([...db.accounts.values()].flatMap(linkKinds))].sort() : [];
      if (last !== kinds.join()) {
        last = kinds.join();
        send({ t: 'links.set', kinds });
      }
    });
    return () => { stop(); freshHooks.delete(synced); };
  };

  async function openIncoming(id: number, url: string) {
    const open = await import('./androidLinks.ts').then((m) => m.prepareLink(url)).catch(() => null);
    // The native fallback may have already taken over, or a newer link arrived.
    const reply = await request({ t: 'link.done', id, handled: !!open }).catch(() => null);
    if (reply?.accepted) open?.();
  }

  const receive = (d: AndroidEvent) => {
    const t = String(d?.t ?? '');
    const hasRid = d?.rid !== undefined && d?.rid !== null;
    if (hasRid) ridCapable = true;
    if (d?.t === 'info' && ((d.opens ?? []).includes('crashes.done') || d.rid !== undefined)) ridCapable = true;
    const ridEntry = typeof d?.rid === 'number' ? byRid.get(d.rid) : undefined;
    const base = t.endsWith('.error') ? t.slice(0, -6) : t;
    const legacyEntry = !ridCapable && !hasRid ? legacyByType.get(base) : undefined;
    const rpcEntry = ridEntry ?? legacyEntry;

    switch (d?.t) {
      case 'resume':
        onWakeLink('wake');
        break;
      case 'network':
        onWakeLink('network');
        break;
      case 'ime':
        onIme(Number(d.h) || 0, !!d.done, d.slide);
        break;
      case 'info':
        // This app leaves the keyboard's room to the page, which says it will keep it (phone.ts).
        if ((d.opens ?? []).includes('keyboard') && !info.value?.opens.includes('keyboard')) {
          send({ t: 'keyboard', page: true });
          keepKeyboardRoom();
        }
        info.value = {
          version: d.version,
          distributors: (d.distributors ?? []).map((x: string | Distributor) => (typeof x === 'string' ? { pkg: x, label: x === 'io.heckel.ntfy' ? 'ntfy' : x } : x)),
          current: d.current ?? null,
          notifications: d.notifications,
          opens: d.opens ?? [],
          linkHosts: d.linkHosts,
          ...(d.device ? { device: d.device } : {}),
        };
        tidyNative();
        break;
      case 'share':
        if (d.id !== share.peek()?.id) share.value = d;
        break;
      case 'upload':
        upload.value =
          d.state === 'none'
            ? null
            : { state: d.state, accountId: d.accountId ?? '', source: d.source, name: d.name, received: d.received ?? 0, size: d.size ?? 0, files: d.files, error: d.error ?? null };
        for (const fn of uploadListeners) fn(upload.value);
        break;
      case 'upload.error':
        for (const fn of uploadListeners) fn({ state: 'failed', accountId: '', received: 0, size: 0, error: d.error ?? 'Failed' });
        break;
      case 'audio':
        audio.value = { routes: d.routes ?? [], current: d.current ?? null };
        break;
      case 'push':
        push.value = d.endpoint ? { endpoint: d.endpoint, p256dh: d.p256dh!, auth: d.auth! } : null;
        break;
      case 'link':
        void openIncoming(d.id, d.url);
        break;
      case 'open':
        noteOpen(d.hash);
        onWakeLink('wake');
        openFromNotification(d.hash, { wake: false });
        break;
      case 'crashes':
        if (!ridEntry) {
          void reportCrashes(Array.isArray(d.list) ? d.list : [], info.value?.version).then((ids) => {
            if (ids.length) send({ t: 'crashes.done', ids });
          });
        }
        break;
      // What pushes brought while the app was closed (Arrived.kt, arrived.ts).
      case 'arrived':
        addArrived(Array.isArray(d.list) ? d.list : []);
        break;
      case 'tap.context':
        receiveTapContext(d.messageId, d.messages, d.hasNewer, d.cached);
        break;
      case 'call.answer':
        void import('./call.ts').then((m) => m.answerNotification(d));
        break;
      case 'call.hangup': {
        const call = activeCall.peek();
        if (!call || call.phase === 'ended' || (d.key && d.key !== call.key)) break;
        void import('./call.ts').then((m) => {
          const current = activeCall.peek();
          if (current && (call.key ? current.key === call.key : current.since === call.since)) m.leaveCall();
        });
        break;
      }
      case 'call.mute':
        if (activeCall.value) void import('./call.ts').then((m) => m.setMuted(!!d.muted));
        break;
      // The media notification's buttons, the lock screen's, a headset's (apps/android MediaService.kt).
      case 'media.do':
        if (['play', 'pause', 'stop', 'seek'].includes(d.action)) control(d.action, typeof d.to === 'number' ? d.to : undefined);
        break;
      default:
        if (t.startsWith('camera.')) for (const fn of cameraListeners) fn(d as CameraEvent);
        break;
    }

    if (rpcEntry) {
      cleanup(rpcEntry);
      rpcEntry.settle(t.endsWith('.error') ? { ...d, error: d.error ?? 'Failed' } : d);
    }
  };

  const connect = () => {
    if (listening) return;
    listening = true;
    p.addEventListener('message', (e) => {
      try {
        receive(decodeEvent(e.data));
      } catch (err) {
        console.error('android bridge', err);
      }
    });
  };

  return {
    /** What the app reported about itself: version, UnifiedPush distributors, notification permission. */
    info,
    audio,
    fresh,
    share,
    sharedDraft,
    finishShare(s: NativeShare, draft?: { convId: string; files: File[] }) {
      if (share.peek() !== s) return;
      share.value = null;
      if (draft) sharedDraft.value = { ...draft, text: s.text };
      send({ t: 'share.done', id: s.id });
    },
    /** This app's push registration, once known. */
    push,
    /** The history upload this app is running or holds paused, if any. */
    upload,
    /** True when this app uploads history itself, with the app closed (older builds do not). */
    uploads: () => !!info.value?.opens.includes('upload'),
    /** The phone's picker, for files or a whole folder; the app then uploads what was picked. */
    pickUpload(accountId: string, mode: 'files' | 'folder') {
      send({ t: 'upload.pick', accountId, mode });
    },
    pauseUpload: () => send({ t: 'upload.pause' }),
    resumeUpload: () => send({ t: 'upload.resume' }),
    forgetUpload: () => send({ t: 'upload.forget' }),
    send,
    /** Resolves with the reply carrying this request's `rid`, or rejects with its `error` (and `.data`). */
    request: <C extends RpcCommand>(msg: C, ms = 30_000) => request(msg, ms),
    /** Sends a `rid`-correlated request, falling back to reply type `t` / `${t}.error` for older APKs. */
    ask: <C extends RpcCommand>(msg: C, t: ReplyTag<C>, ms = 60_000) => request(msg, ms, t),
    /** Acknowledge uploaded crash IDs so Android removes them from disk. */
    ackCrashes(ids: string[]) {
      if (ids.length) send({ t: 'crashes.done', ids });
    },
    setAudioRoute(id: number) {
      send({ t: 'audio.set', id });
    },
    changeHub() {
      send({ t: 'hub.change' });
    },
    /** Another app, its App info page (battery use lives there), or this app's notification settings. */
    open(what: 'app' | 'appInfo' | 'notifications' | 'links', pkg?: string) {
      send({ t: 'open', what, pkg });
    },
    /** True when this app downloads a hub file and offers it to the phone's apps (older builds do not). */
    opensFiles: () => !!info.value?.opens.includes('file'),
    openFile(f: { url: string; name: string | null; mime: string | null }) {
      send({ t: 'file', url: f.url, name: f.name, mime: f.mime });
    },
    /** True when this Android build ships the native CameraX + Extensions camera overlay. */
    hasCamera: () => !!info.value?.opens.includes('camera'),
    /** Announce the page to Android and negotiate two-phase `crashes.done` acknowledgement. */
    hello() {
      send({ t: 'hello', crashAck: 1, links: true, shares: true });
    },
    watchLinks,
    /** Only the handlers this account can use, even when another account enables more. */
    accountLinks(a: P.AccountView) {
      if (!accountLinks[a.network] && a.network !== 'matrix') return null;
      return fresh.value && !login.value ? linkKinds(a) : [];
    },
    connect,
  };
}

const uploadListeners = new Set<(u: NativeUpload | null) => void>();
const cameraListeners = new Set<(ev: CameraEvent) => void>();

export const android = port ? createAndroidBridge(port) : null;

/** Hear every upload report, the one-off `done` and `failed` included. Returns the way to stop. */
export function onNativeUpload(fn: (u: NativeUpload | null) => void): () => void {
  uploadListeners.add(fn);
  return () => void uploadListeners.delete(fn);
}

/** Hear native CameraX bridge messages (`camera.state`, `camera.shot`, `camera.rec`, `camera.error`, `camera.key`, `camera.systemResult`). */
export function onNativeCamera(fn: (ev: CameraEvent) => void): () => void {
  cameraListeners.add(fn);
  return () => void cameraListeners.delete(fn);
}

/** Startup timing, for docs/android.md: the app logs it and reports the activity fully drawn. */
export function reportContent(ms: number, source: string) {
  android?.send({ t: 'ready', ms: Math.round(ms), source });
}

export function reportFresh(ms: number) {
  android?.send({ t: 'fresh', ms: Math.round(ms) });
}

export function startAndroid() {
  if (!port || !android) return;
  android.watchLinks();
  android.connect();
  android.hello();
  afterContent(() => {
    void import('./shareTargets.ts').then((m) => m.watchShareTargets(android)).catch(() => {});
  });
  // If the user leaves while the conversation chunk is loading, a later visit must not pick up stale files.
  effect(() => {
    const r = route.value;
    const draft = android.sharedDraft.peek();
    if (draft && (r.view !== 'inbox' || r.conv !== draft.convId)) android.sharedDraft.value = null;
  });
  onArrivedDone((upTo) => android!.send({ t: 'arrived.done', upTo }));
  // The call keeps going with the screen off only inside a foreground service, which the app starts and stops here.
  let last = '';
  effect(() => {
    const c = activeCall.value;
    const live = !!c && c.phase !== 'ended';
    const msg: AndroidCommand = live
      ? {
          t: 'call', active: true, conversationId: c.conversationId, title: db.conversations.get(c.conversationId)?.name ?? 'Call',
          phase: c.phase, muted: c.muted, camera: c.camera, since: c.since, key: c.key,
          canMute: !c.listenOnly && (!c.stage || callRole(c) === 'speaker'),
        }
      : { t: 'call', active: false };
    const key = JSON.stringify(msg);
    if (key !== last) {
      last = key;
      android.send(msg);
    }
  });
  // Something playing keeps going with the screen off inside the app's media service, which shows its controls.
  onNowPlaying((n) => android.send(n ? { t: 'media', ...n } : { t: 'media', state: 'none' }));
  // Launch screen and status bar follow the theme the page picked.
  effect(() => {
    void [pref('theme'), pref('themeDark'), pref('themeLight')];
    requestAnimationFrame(() => android.send({ t: 'theme', bg: getComputedStyle(document.body).backgroundColor }));
  });
  // Keep Android's LocusId in sync with the open chat, including people views that do not have `/c/<id>` in the URL.
  let lastLocus: string | null | undefined;
  effect(() => {
    const r = route.value;
    void rev.value;
    let conv: string | null = null;
    if (r.view !== 'profile') {
      if ('conv' in r && r.conv && !r.conv.startsWith('email:')) conv = r.conv;
      else if ('person' in r && r.person) {
        let best: P.ConversationView | undefined;
        for (const c of db.conversations.values()) {
          if (c.shape === 'direct' && c.peerPersonId === r.person && (!best || (c.lastMessageAt ?? 0) > (best.lastMessageAt ?? 0))) best = c;
        }
        conv = best?.id ?? null;
      }
    }
    if (conv !== lastLocus) {
      lastLocus = conv;
      android.send({ t: 'locus', conversationId: conv });
    }
  });
}
