/**
 * The Android app's bridge (apps/android). There the page runs in a WebView that injects `DitherAndroid`, a
 * message port restricted to the hub's origin (WebViewCompat.addWebMessageListener). It does what a WebView cannot:
 * keep a call alive with the screen off, keep a voice message or video playing with the screen off (nowplaying.ts), pick
 * the audio route, and receive push through UnifiedPush.
 *
 * Messages are JSON both ways, `{ t: ... }`. Everywhere else `android` is null and nothing here runs.
 */
import { effect, signal } from '@preact/signals';
import { activeCall, leaveCall, setMuted, startCall } from './call.ts';
import { noteOpen } from './activity.ts';
import { reportAppCrashes } from './errors.ts';
import { addArrived, onArrivedDone } from './arrived.ts';
import { db, go, parseHash, pref, rev, route } from './state.ts';
import { onceListed } from './versions.ts';
import { answerable } from './ringing.ts';
import type { AudioRoute } from './callmarks.ts';
import { api } from './api.ts';
import type * as P from '@dither-chat/protocol';
import { onIme, keepKeyboardRoom } from './phone.ts';
import { control, onNowPlaying } from './nowplaying.ts';

interface Port {
  postMessage(msg: string): void;
  addEventListener(type: 'message', fn: (e: { data: string }) => void): void;
}

const port: Port | null = (globalThis as any).DitherAndroid ?? null;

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
  source?: string;
  name?: string;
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
  /**
   * The phone's photos and files for the message box's panel (apps/android Device.kt), on builds that list 'device':
   * what Android lets the app read, and the token of the private address the bytes are served at.
   */
  device?: { media: 'all' | 'partial' | 'none'; files: boolean; token: string };
}

export const android = port
  ? {
      /** What the app reported about itself: version, UnifiedPush distributors, notification permission. */
      info: signal<AppInfo | null>(null),
      audio: signal<{ routes: AudioRoute[]; current: number | null } | null>(null),
      /** This app's push registration, once known. */
      push: signal<NativePush | null | undefined>(undefined),
      /** The history upload this app is running or holds paused, if any. */
      upload: signal<NativeUpload | null>(null),
      /** True when this app uploads history itself, with the app closed (older builds do not). */
      uploads: () => !!android!.info.value?.opens.includes('upload'),
      /** The phone's picker, for files or a whole folder; the app then uploads what was picked. */
      pickUpload(accountId: string, mode: 'files' | 'folder') {
        android!.send({ t: 'upload.pick', accountId, mode });
      },
      pauseUpload: () => android!.send({ t: 'upload.pause' }),
      resumeUpload: () => android!.send({ t: 'upload.resume' }),
      forgetUpload: () => android!.send({ t: 'upload.forget' }),
      send(msg: Record<string, unknown>) {
        port.postMessage(JSON.stringify(msg));
      },
      /** Resolves with the reply that carries this request's id (the app echoes `rid`), or rejects with its `error`. */
      request<T>(msg: Record<string, unknown>, ms = 30_000): Promise<T> {
        const rid = ++rids;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => (byRid.delete(rid), reject(new Error('The app did not answer.'))), ms);
          byRid.set(rid, (d) => {
            clearTimeout(timer);
            if (d.error) reject(new Error(d.error));
            else resolve(d as T);
          });
          android!.send({ ...msg, rid });
        });
      },
      /** Resolves with the next reply of type `t`, or rejects with a `${t}.error` reply. */
      ask<T>(msg: Record<string, unknown>, t: string, ms = 60_000): Promise<T> {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => (waiters.delete(t), reject(new Error('The app did not answer.'))), ms);
          waiters.set(t, (d) => {
            clearTimeout(timer);
            if (d.error) reject(Object.assign(new Error(d.error), { data: d }));
            else resolve(d as T);
          });
          android!.send(msg);
        });
      },
      setAudioRoute(id: number) {
        android!.send({ t: 'audio.set', id });
      },
      changeHub() {
        android!.send({ t: 'hub.change' });
      },
      /** Another app, its App info page (battery use lives there), or this app's notification settings. */
      open(what: 'app' | 'appInfo' | 'notifications', pkg?: string) {
        android!.send({ t: 'open', what, pkg });
      },
      /** True when this app downloads a hub file and offers it to the phone's apps (older builds do not). */
      opensFiles: () => !!android!.info.value?.opens.includes('file'),
      openFile(f: { url: string; name: string | null; mime: string | null }) {
        android!.send({ t: 'file', url: f.url, name: f.name, mime: f.mime });
      },
      /** True when this Android build ships the native CameraX + Extensions camera overlay. */
      hasCamera: () => !!android!.info.value?.opens.includes('camera'),
    }
  : null;

const waiters = new Map<string, (d: any) => void>();
const byRid = new Map<number, (d: any) => void>();
let rids = 0;
const uploadListeners = new Set<(u: NativeUpload | null) => void>();
const cameraListeners = new Set<(ev: any) => void>();

/** Hear every upload report, the one-off `done` and `failed` included. Returns the way to stop. */
export function onNativeUpload(fn: (u: NativeUpload | null) => void): () => void {
  uploadListeners.add(fn);
  return () => void uploadListeners.delete(fn);
}

/** Hear native CameraX bridge messages (`camera.state`, `camera.shot`, `camera.rec`, `camera.error`, `camera.key`, `camera.systemResult`). */
export function onNativeCamera(fn: (ev: any) => void): () => void {
  cameraListeners.add(fn);
  return () => void cameraListeners.delete(fn);
}

function receive(d: any) {
  const t = String(d.t ?? '');
  if (typeof d.rid === 'number' && byRid.has(d.rid)) {
    const w = byRid.get(d.rid)!;
    byRid.delete(d.rid);
    return w(d);
  }
  const base = t.endsWith('.error') ? t.slice(0, -6) : t;
  const w = waiters.get(base);
  if (w) {
    waiters.delete(base);
    w(t.endsWith('.error') ? { ...d, error: d.error ?? 'Failed' } : d);
  }
  switch (t) {
    case 'ime':
      onIme(Number(d.h) || 0, !!d.done);
      break;
    case 'info':
      // This app leaves the keyboard's room to the page, which says it will keep it (phone.ts).
      if ((d.opens ?? []).includes('keyboard') && !android!.info.value?.opens.includes('keyboard')) {
        android!.send({ t: 'keyboard', page: true });
        keepKeyboardRoom();
      }
      android!.info.value = {
        version: d.version,
        distributors: (d.distributors ?? []).map((x: string | Distributor) => (typeof x === 'string' ? { pkg: x, label: x === 'io.heckel.ntfy' ? 'ntfy' : x } : x)),
        current: d.current ?? null,
        notifications: d.notifications,
        opens: d.opens ?? [],
        ...(d.device ? { device: d.device } : {}),
      };
      break;
    case 'upload':
      android!.upload.value =
        d.state === 'none'
          ? null
          : { state: d.state, accountId: d.accountId ?? '', source: d.source, name: d.name, received: d.received ?? 0, size: d.size ?? 0, files: d.files, error: d.error ?? null };
      for (const fn of uploadListeners) fn(android!.upload.value);
      break;
    case 'upload.error':
      for (const fn of uploadListeners) fn({ state: 'failed', accountId: '', received: 0, size: 0, error: d.error ?? 'Failed' });
      break;
    case 'audio':
      android!.audio.value = { routes: d.routes ?? [], current: d.current ?? null };
      break;
    case 'push':
      android!.push.value = d.endpoint ? { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth } : null;
      break;
    case 'open':
      noteOpen(d.hash);
      go(parseHash(d.hash), false);
      break;
    case 'crashes':
      reportAppCrashes(Array.isArray(d.list) ? d.list : [], android!.info.value?.version);
      break;
    // What pushes brought while the app was closed (Arrived.kt, arrived.ts).
    case 'arrived':
      addArrived(Array.isArray(d.list) ? d.list : []);
      break;
    case 'call.answer':
      answer(d);
      break;
    case 'call.hangup':
      if (activeCall.value) leaveCall();
      break;
    case 'call.mute':
      if (activeCall.value) setMuted(!!d.muted);
      break;
    // The media notification's buttons, the lock screen's, a headset's (apps/android MediaService.kt).
    case 'media.do':
      if (['play', 'pause', 'stop', 'seek'].includes(d.action)) control(d.action, typeof d.to === 'number' ? d.to : undefined);
      break;
    default:
      if (t.startsWith('camera.')) for (const fn of cameraListeners) fn(d);
      break;
  }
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
  port.addEventListener('message', (e) => {
    try {
      receive(JSON.parse(e.data));
    } catch (err) {
      console.error('android bridge', err);
    }
  });
  android.send({ t: 'hello' });
  onArrivedDone((upTo) => android!.send({ t: 'arrived.done', upTo }));
  // The call keeps going with the screen off only inside a foreground service, which the app starts and stops here.
  let last = '';
  effect(() => {
    const c = activeCall.value;
    const live = !!c && c.phase !== 'ended';
    const msg = live ? { t: 'call', active: true, conversationId: c.conversationId, title: db.conversations.get(c.conversationId)?.name ?? 'Call', phase: c.phase, muted: c.muted, since: c.since } : { t: 'call', active: false };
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

/**
 * Answer on a ring's notification (the app's Notifications.ring): join the call from here, as the ring card's Answer
 * does, while it is still ringing or going on (ringing.ts `answerable`). An Answer the app hands over again later, for
 * a call that is over, joins nothing: joining it would call the other side anew. A page the tap started has no
 * accounts yet: it waits for them, a minute at most.
 */
async function answer(d: { call?: string; conversationId?: string; accountId?: string }) {
  const conv = d.conversationId;
  if (typeof conv !== 'string' || !conv) return;
  if (activeCall.value?.conversationId === conv && activeCall.value.phase !== 'ended') return;
  const r = await api<{ calls: P.CallView[] }>(`/api/calls/ringing?conversation=${encodeURIComponent(conv)}`).catch(() => null);
  const call = answerable(r?.calls ?? [], d.call || undefined);
  if (!call) {
    console.info('android: Answer for a call that is over; not joining', d.call ?? conv);
    return;
  }
  const account = d.accountId || call.accountId;
  onceListed(() => db.accounts.has(account), () => void startCall(conv, account, pref('callMode')), 60_000);
}
