/**
 * Native CameraX + Extensions camera on the Android app, on an emulator (apps/android Camera.kt, ui/NativeCamera.tsx):
 *   - opening the camera asks for CAMERA once, mounts CameraX PreviewView behind the transparent WebView, and shows
 *     Photo/Video mode tabs;
 *   - snapping photos saves full-EXIF IMG_*.jpg files straight to DCIM/Camera while showing them live in the taken-photos
 *     strip underneath the viewfinder;
 *   - tapping Review opens SendScreen with the per-image EXIF toggle (default stripped on send, toggleable per photo)
 *     and sends both photos as one message;
 *   - switching to the Video tab records a VID_*.mp4 into DCIM/Camera with live timer and attaches it.
 *
 *   bun packages/hub/src/main.ts --demo --data <temp dir> --port <port> --web packages/web/dist
 *   (cd apps/android && ./gradlew :app:assembleDebug)
 *   bun scripts/manual/verify-android-camera.ts http://127.0.0.1:<port> [--serial emulator-5554] [--shots <dir>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { androidDevice } from '../android-device.ts';

const args = process.argv.slice(2);
const opt = (name: string, d?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : d;
};
const hub = (args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--')) ?? 'http://127.0.0.1:8579').replace(/\/$/, '');
const serial = opt('serial', process.env.ANDROID_SERIAL ?? 'emulator-5554')!;
const apk = opt('apk', 'apps/android/app/build/outputs/apk/debug/app-debug.apk')!;
const PKG = opt('package', 'org.libdither.chat.verify')!;
const shots = opt('shots', '')!;
const ADB = opt('adb', process.env.ADB ?? (Bun.which('adb') || `${process.env.HOME}/Android/Sdk/platform-tools/adb`))!;
if (shots) mkdirSync(shots, { recursive: true });

let failures = 0;
const check = (ok: unknown, what: string, detail: unknown = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
  return !!ok;
};

const phone = androidDevice({ serial, pkg: PKG, hub, adb: ADB });
const { adb, sh, deaths, page, until, waitFor, answerPrompts, freshApp } = phone;

function screencap(name: string) {
  if (!shots) return;
  const r = Bun.spawnSync([ADB, '-s', serial, 'exec-out', 'screencap', '-p'], { stdout: 'pipe' });
  if (r.exitCode === 0 && r.stdout.length > 0) writeFileSync(join(shots, name), r.stdout);
}

const dcimList = () =>
  sh('ls -1 /sdcard/DCIM/Camera 2>/dev/null || true')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

async function main() {
  console.log(`installing ${apk}`);
  adb('install', '-r', '-t', apk);
  sh('rm -f /sdcard/DCIM/Camera/IMG_*.jpg /sdcard/DCIM/Camera/VID_*.mp4 2>/dev/null || true');
  adb('logcat', '-c');
  await freshApp();
  check(await waitFor(() => /DitherStartup: content/.test(adb('logcat', '-d', '-s', 'DitherStartup:I')), 60_000), 'the app shows the hub');

  // Wait for bootstrap & find a Discord DM conversation on the demo hub.
  const boot = (await fetch(`${hub}/api/bootstrap`).then((r) => r.json())) as any;
  const discord = new Set(boot.accounts.filter((a: any) => a.network === 'discord' && a.capabilities.includes('sendMedia')).map((a: any) => a.id));
  const conv = boot.conversations.find((c: any) => c.shape === 'direct' && c.network === 'discord' && c.vantages.some((v: any) => discord.has(v.accountId)));
  check(!!conv, 'found a demo Discord direct chat', conv?.id ?? '');
  if (!conv) throw new Error('no Discord direct chat');

  await page(`location.hash = '#/inbox/c/${conv.id}'`);
  check(await until(`!!document.querySelector('.composer-camera')`, 20_000), 'composer shows the camera button');

  // Verify the bridge advertises native camera support.
  const hasCam = await page<boolean>(`!!window.DitherAndroid && !!document.querySelector('.composer-camera')`);
  check(hasCam, 'Android bridge is active');

  // ------------------------------------------------------------ open native camera (asks CAMERA once)
  const promptP = answerPrompts(['CAMERA'], ['CAMERA'], 20_000);
  await page(`document.querySelector('.composer-camera').click()`);
  const asked = await promptP;
  check(asked.includes('CAMERA'), 'asks Android for CAMERA permission', asked);
  check(await until(`!!document.querySelector('.ncam') && !document.querySelector('.ncam-shutter')?.disabled`, 20_000), 'native CameraX overlay opens and is ready');
  check(await page<boolean>(`document.documentElement.classList.contains('native-cam-open')`), 'WebView switched to transparent cutout mode');
  const modes = await page<string[]>(`[...document.querySelectorAll('.ncam-mode')].map((b) => b.textContent.trim())`);
  check(modes?.includes('Photo') && modes?.includes('Video'), 'Photo and Video mode tabs are shown', modes);
  await Bun.sleep(600);
  screencap('ncam-live.png');

  // ------------------------------------------------------------ quick settings drawer
  await page(`document.querySelector('.ncam [data-track=settings]').click()`);
  check(await until(`!!document.querySelector('.ncam-settings')`, 5000), 'quick settings drawer opens');
  await Bun.sleep(250);
  screencap('ncam-settings.png');
  await page(`document.querySelector('.ncam [data-track=settings]').click()`);
  check(await until(`!document.querySelector('.ncam-settings')`, 5000), 'quick settings drawer closes');

  // ------------------------------------------------------------ take 2 photos -> saved to DCIM/Camera + live strip
  const beforeFiles = new Set(dcimList());
  await page(`document.querySelector('.ncam-shutter').click()`);
  check(await until(`document.querySelectorAll('.ncam-thumb').length === 1`, 15_000), 'first shot appears in live strip below viewfinder');
  await Bun.sleep(1100);
  await page(`document.querySelector('.ncam-shutter').click()`);
  check(await until(`document.querySelectorAll('.ncam-thumb').length === 2`, 15_000), 'second shot appears in live strip alongside live viewfinder');
  await Bun.sleep(500);
  screencap('ncam-strip.png');

  const newPhotos = dcimList().filter((f) => !beforeFiles.has(f) && /^IMG_\d{8}_\d{6}(_\d+)?\.jpg$/.test(f));
  check(newPhotos.length >= 2, 'both photos saved to DCIM/Camera with GrapheneOS naming', newPhotos);

  // ------------------------------------------------------------ Review -> per-image EXIF toggle -> Send
  await page(`document.querySelector('.ncam-review-btn').click()`);
  check(await until(`!!document.querySelector('.send-screen') && !document.querySelector('.ncam')`, 8000), 'Review closes camera and opens SendScreen');
  const exifLabel1 = await page<string>(`document.querySelector('.send-screen [data-track=exif]')?.textContent?.trim() ?? ''`);
  check(exifLabel1 === 'EXIF off', 'SendScreen shows EXIF off by default', exifLabel1);
  await Bun.sleep(300);
  screencap('sendscreen-exif.png');

  await page(`document.querySelector('.send-screen [data-track=exif]').click()`);
  check(await until(`document.querySelector('.send-screen [data-track=exif]')?.textContent?.trim() === 'Keep EXIF'`, 5000), 'toggling per-image EXIF switches photo 1 to Keep EXIF');

  // Wait for uploads to finish and send.
  const caption = `android cam ${Date.now().toString(36)}`;
  await page(`(() => { const ta = document.querySelector('.send-screen textarea'); ta.value = ${JSON.stringify(caption)}; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  check(await until(`!document.querySelector('.send-screen .send-btn')?.disabled`, 15_000), 'send button enabled');
  await page(`document.querySelector('.send-screen .send-btn').click()`);
  check(await until(`!document.querySelector('.send-screen')`, 8000), 'SendScreen closes on send');

  const sentOk = await waitFor(async () => {
    const r = (await fetch(`${hub}/api/conversations/${conv.id}/messages?limit=20`).then((x) => x.json())) as any;
    const m = (r.messages as any[]).find((x) => x.body === caption);
    return !!m && m.attachments?.length === 2;
  }, 20_000);
  check(sentOk, 'hub received one message with both captured photos');

  // ------------------------------------------------------------ Video tab -> record -> saved to DCIM/Camera
  await page(`document.querySelector('.composer-camera').click()`);
  check(await until(`!!document.querySelector('.ncam') && !document.querySelector('.ncam-shutter')?.disabled`, 15_000), 'camera re-opens cleanly');
  await page(`document.querySelector('.ncam [data-track="mode:video"]').click()`);
  check(await until(`document.querySelector('.ncam-shutter')?.classList.contains('video')`, 10_000), 'switched to Video tab');

  const micP = answerPrompts(['RECORD_AUDIO'], ['RECORD_AUDIO'], 15_000);
  await page(`document.querySelector('.ncam-shutter').click()`);
  await micP;
  check(await until(`!!document.querySelector('.ncam-rec-pill')`, 15_000), 'video recording started with live timer');
  await Bun.sleep(1500);
  await page(`document.querySelector('.ncam-shutter').click()`);
  check(await until(`document.querySelectorAll('.ncam-thumb').length >= 1 && !document.querySelector('.ncam-rec-pill')`, 15_000), 'stopping video attaches it to the live strip');

  const newVideos = dcimList().filter((f) => /^VID_\d{8}_\d{6}(_\d+)?\.mp4$/.test(f));
  check(newVideos.length >= 1, 'video saved to DCIM/Camera as VID_*.mp4', newVideos);

  await page(`document.querySelector('.ncam [data-track=close]').click()`);
  check(await until(`!document.querySelector('.ncam') && !document.documentElement.classList.contains('native-cam-open')`, 5000), 'closing camera restores normal WebView');

  const d = deaths();
  check(d.length === 0, 'no crashes or ANRs in logcat', d);
}

main()
  .catch((e) => {
    failures++;
    console.error('FAIL', e);
  })
  .finally(() => {
    console.log(failures ? `${failures} failed` : 'all passed');
    process.exit(failures ? 1 : 0);
  });
