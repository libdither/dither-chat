// Imported first so styles.css emits @layer tokens..utilities in order at the top of startup.css
// (Lightning CSS drops bare `@layer a, b;` statements, so block order establishes cascade priority).
import './styles.css';
import { effect } from '@preact/signals';
import { render } from 'preact';
import { App } from './ui/App.tsx';
import { lazyPane } from './ui/LazyPane.tsx';
import { login } from './login.ts';

const LoginScreen = lazyPane(() => import('./ui/Login.tsx').then((m) => m.LoginScreen), 'sign in');
import { reportContent, reportFresh, startAndroid } from './android.ts';
import { startActivity, takeNotificationLaunch } from './activity.ts';
import { startNowPlaying } from './nowplaying.ts';
import { startClickLog } from './clicklog.ts';
import { installDeskLinks } from './desk.ts';
import { trackViewport } from './phone.ts';
import { startAhead } from './ahead.ts';
import { finishUpdateSwitch, initUpdateRecovery, listenServiceWorkerOpen, registerServiceWorker } from './pwa.ts';
import { noteVersion } from './buildhistory.ts';
import { noteJxl } from './jxl.ts';
import { dropPages, dropSnapshot, readSnapshot, restore } from './snapshot.ts';
import { afterContent, armBootDeferral, markContent } from './boot.ts';
import { applyBootstrap, beforeSync, connect, db, loaded, restoreOutbox } from './state.ts';
import { startThemeSync } from './themeSync.ts';
import { installErrorReports } from './errors.ts';
import { listenArrived, openArrived } from './arrived.ts';

const scriptAt = performance.now();
// Hold non-critical boot work (SW registration, prefetch, background metadata) until right after first content paint.
armBootDeferral();
// The page's errors to the hub's traces/errors.ndjson (errors.ts, docs/tracing.md "Errors").
installErrorReports();
// The hub first, so the socket is on its way while this device's snapshot is read.
connect();
// Sends that were waiting for the hub when the app last closed: shown again, and sent after the first sync.
void restoreOutbox();
trackViewport();
const launchPush = takeNotificationLaunch();
startAndroid();
installDeskLinks();
afterContent(() => {
  startNowPlaying();
  startActivity(launchPush);
  startClickLog();
  void import('./devices.ts').then(({ startDevices }) => startDevices());
});

let source = 'hub';
let readMs = -1;
// What pushes brought while the app was closed (arrived.ts), and clicks on notifications while open (pwa.ts).
listenArrived();
listenServiceWorkerOpen();
const restored = readSnapshot()
  .then((s) => {
    readMs = performance.now() - scriptAt;
    const putRestoredIdentities = (ids: import('@dither-chat/protocol').IdentityView[]) => {
      for (const i of ids) {
        if (!db.identities.peek(i.id)) db.identities.set(i.id, i);
        db.identityByNative.set(`${i.network}:${i.nativeId}`, i.id);
      }
    };
    if (s && restore(s, applyBootstrap, putRestoredIdentities)) source = 'snapshot';
  })
  .catch((e) => console.warn('snapshot not restored', e))
  .finally(() => openArrived(source !== 'hub'));
// The socket may open first: the sync waits for the snapshot, to resume from its position (docs/sync.md).
beforeSync.wait = restored;
const bootTheme = startThemeSync();

// Painting the loading screen first would only flash it: the snapshot is a few tens of milliseconds away.
await Promise.race([restored, new Promise((r) => setTimeout(r, 400))]);
if (bootTheme) await bootTheme;

// Continue progress across a version-switch reload before the first render.
initUpdateRecovery();

// Time to the first screen with conversations on it, for docs/android.md (and the Android app's "fully drawn").
let marked = false;
effect(() => {
  if (login.value) {
    // Signed-out screens still register the service worker and update shell.
    markContent();
    return;
  }
  if (!loaded.value || marked) return;
  marked = true;
  requestAnimationFrame(() =>
    setTimeout(() => {
      const ms = performance.now();
      performance.mark('dither:content', { detail: { source } });
      markContent();
      finishUpdateSwitch();
      console.info(`[dither] content after ${ms.toFixed(0)} ms, from the ${source} (script ran at ${scriptAt.toFixed(0)} ms, snapshot read took ${readMs.toFixed(0)} ms)`);
      reportContent(ms, source);
    }),
  );
});

// And when the hub's own data replaced it.
new PerformanceObserver((list, obs) => {
  const fresh = list.getEntriesByName('dither:fresh')[0];
  if (!fresh) return;
  obs.disconnect();
  console.info(`[dither] fresh from the hub after ${fresh.startTime.toFixed(0)} ms`);
  reportFresh(fresh.startTime);
  void noteVersion();
}).observe({ type: 'mark', buffered: true });

try {
  // Without a session the sign-in screen stands in for the whole app (login.ts, docs/login.md).
  const Root = () => (login.value ? <LoginScreen /> : <App />);
  render(<Root />, document.getElementById('app')!);
} catch (e) {
  // A snapshot the code cannot render is dropped, once, and the app starts from the hub.
  if (source !== 'snapshot') throw e;
  console.error('the snapshot did not render; starting from the hub', e);
  await Promise.all([dropSnapshot(), dropPages()]);
  location.reload();
}

// Non-critical boot tasks wait until right after the first usable paint so nothing competes with bootstrap/first list.
afterContent(() => {
  // Tells the hub whether pictures may come as JPEG XL (jxl.ts).
  void noteJxl();
  // Fetching ahead what you will likely open next (prefetch.ts): a chunk of its own, off the first screen's path.
  startAhead();
  // Yield briefly so preloadPanes() (Timeline) and an immediate chat open win slow-link bandwidth before SW precache starts.
  setTimeout(registerServiceWorker, 200);
});
