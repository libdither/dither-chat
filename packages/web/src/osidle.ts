/**
 * Chromium `IdleDetector` wiring for desktop presence (loaded lazily by `deskpresence.ts` and `ui/Loudness.tsx`):
 * tracks OS-wide keyboard/mouse activity and screen lock across all apps once the user grants permission.
 */
import { osIdleStatus, setOsIdle, type OsIdleStatus } from './deskpresence.ts';

/** Idle threshold for Chromium's IdleDetector (minimum allowed by spec is 60 s; matches hub ACTIVE_MS). */
export const OS_IDLE_THRESHOLD_MS = 2 * 60_000;

interface IdleDetectorLike extends EventTarget {
  readonly userState: 'active' | 'idle' | null;
  readonly screenState: 'locked' | 'unlocked' | null;
  start(opts?: { threshold?: number; signal?: AbortSignal }): Promise<void>;
}

type IdleDetectorCtor = {
  new (): IdleDetectorLike;
  requestPermission(): Promise<'granted' | 'denied'>;
};

let stopCtrl: AbortController | null = null;

function idleDetectorCtor(): IdleDetectorCtor | null {
  if (typeof window === 'undefined' || !window.isSecureContext) return null;
  const ctor = (window as unknown as { IdleDetector?: IdleDetectorCtor }).IdleDetector;
  return typeof ctor === 'function' && typeof ctor.requestPermission === 'function' ? ctor : null;
}

function stopDetector() {
  stopCtrl?.abort();
  stopCtrl = null;
  setOsIdle(null);
}

async function startDetector(): Promise<OsIdleStatus> {
  const Ctor = idleDetectorCtor();
  if (!Ctor) return (osIdleStatus.value = 'unsupported');
  stopDetector();
  const ac = new AbortController();
  stopCtrl = ac;
  const det = new Ctor();
  const sync = () => {
    if (stopCtrl !== ac) return;
    setOsIdle({ user: det.userState, screen: det.screenState });
  };
  det.addEventListener('change', sync);
  try {
    await det.start({ threshold: OS_IDLE_THRESHOLD_MS, signal: ac.signal });
    if (stopCtrl !== ac) return osIdleStatus.value;
    osIdleStatus.value = 'granted';
    setOsIdle({ user: det.userState, screen: det.screenState });
    return 'granted';
  } catch {
    if (stopCtrl !== ac) return osIdleStatus.value;
    stopDetector();
    osIdleStatus.value = 'error';
    return 'error';
  }
}

/** Checks current permission state and auto-starts the detector when already granted. */
export function initOsIdle() {
  if (!idleDetectorCtor()) {
    osIdleStatus.value = 'unsupported';
    return;
  }
  if (!navigator.permissions?.query) {
    osIdleStatus.value = 'prompt';
    return;
  }
  void navigator.permissions
    .query({ name: 'idle-detection' as PermissionName })
    .then((perm) => {
      const apply = () => {
        if (perm.state === 'granted') void startDetector();
        else {
          stopDetector();
          osIdleStatus.value = perm.state === 'denied' ? 'denied' : 'prompt';
        }
      };
      apply();
      perm.onchange = apply;
    })
    .catch(() => {
      osIdleStatus.value = 'prompt';
    });
}

/** Requests OS idle-detection permission (must be called from a user click) and starts tracking when granted. */
export async function enableOsIdle(): Promise<OsIdleStatus> {
  const Ctor = idleDetectorCtor();
  if (!Ctor) return (osIdleStatus.value = 'unsupported');
  try {
    const res = await Ctor.requestPermission();
    if (res === 'granted') return startDetector();
    stopDetector();
    osIdleStatus.value = 'denied';
    return 'denied';
  } catch {
    stopDetector();
    osIdleStatus.value = 'error';
    return 'error';
  }
}
