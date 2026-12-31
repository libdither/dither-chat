/**
 * This device on the hub, and every device's own notification rules (docs/devices.md). The page says hello with its
 * id (the activity log's, in localStorage) and the push endpoint it holds, so the hub can tie the push registration
 * to it; after that, rules set here apply to this device's push and to the toasts this page shows.
 */
import { http } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { effect } from '@preact/signals';
import { deviceId } from './activity.ts';
import { android } from './android.ts';
import { takesClear } from './appversion.ts';
import { RetryLater } from './retrylater.ts';
import { callEndpoint, connected, db } from './state.ts';

export { deviceId };

/** "Android app, Pixel", "Linux, Firefox": what the device lists call it. */
export function thisDeviceLabel(ua = navigator.userAgent): string {
  if (android) {
    const model = /Android [\d.]+; ([^;)]+?)(?: Build[^;)]*)?[;)]/.exec(ua)?.[1]?.trim();
    return model && model !== 'K' ? `Android app, ${model}` : 'Android app';
  }
  const os = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const app = /Firefox/.test(ua) ? 'Firefox' : /Edg/.test(ua) ? 'Edge' : /Chrome|Chromium/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser';
  return `${os}, ${app}`;
}

async function pushEndpoint(): Promise<string | null> {
  if (android) return android.push.value?.endpoint ?? null;
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const sub = await reg?.pushManager?.getSubscription().catch(() => null);
  return sub?.endpoint ?? null;
}

let said = '';

/**
 * A hello the network lost is said again soon, not at the next reconnect, which can be many minutes off: a phone that
 * wakes or changes networks often loses the first requests of a connection that has just opened, while the socket
 * stays up. A refusal (an answer with a status) is not tried again.
 */
const helloAgain = new RetryLater(5_000, 5 * 60_000);

/** Tell the hub who this is. Again whenever the push endpoint may have changed; repeats are skipped. */
export async function sayHello(force = false) {
  if (!connected.value) return;
  const endpoint = await pushEndpoint();
  const refreshes = android?.info.value?.opens.includes('notifications.refresh');
  const clears = !!android && !!endpoint && (refreshes || takesClear(android.info.value?.version));
  const body = { id: deviceId(), label: thisDeviceLabel(), endpoint, ...(clears ? { clears, refreshes } : {}) };
  const key = JSON.stringify(body);
  if (!force && key === said) return;
  said = key;
  await callEndpoint(http.hello, { body }).then(
    () => helloAgain.reset(),
    (e: unknown) => {
      said = '';
      if (typeof (e as { status?: unknown } | null)?.status !== 'number') helloAgain.schedule(() => void sayHello());
    },
  );
}

export function startDevices() {
  let wasConnected = false;
  effect(() => {
    // On every (re)connect, and when the Android app reports its push registration (never fire twice on connect).
    const isConn = connected.value;
    android?.push.value;
    android?.info.value;
    const justConnected = isConn && !wasConnected;
    wasConnected = isConn;
    if (isConn) void sayHello(justConnected);
  });
}

/** This device as the hub lists it: by its own id, or by its push registration until that is linked. */
export function myDevice(): P.DeviceView | null {
  const id = deviceId();
  return db.devices.find((d) => d.id === id) ?? null;
}

export function deviceRule(device: P.DeviceView | null, scope: P.DeviceScope, target: string): P.DeviceLevel | null {
  return device?.rules.find((r) => r.scope === scope && r.target === target)?.level ?? null;
}

export const setDeviceRule = (device: string, scope: P.DeviceScope, target: string, level: P.DeviceLevel | null) =>
  callEndpoint(http.deviceRule, { body: { device, scope, target, level } });

export const forgetDevice = (id: string) => callEndpoint(http.forgetDevice, { body: { id } });

