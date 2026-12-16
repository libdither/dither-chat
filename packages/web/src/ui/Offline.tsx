/**
 * Quiet status indicators in the rail logo and phone headers (docs/sync.md, "Quiet"): never a bar over what is under
 * it. Out of reach, the logo's own sphere turns in amber; when a new version is waiting or switching, an accent
 * indicator appears in the exact same places. A tap opens an anchored popover: for offline, since when and Try now;
 * for an update, how long switches usually take on this device, why it waited, a Switch now button, and a live progress
 * bar while switching.
 */
import { computed, signal } from '@preact/signals';
import { createPortal, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { stamp } from '../format.ts';
import { phone, useLayer, useOverlay } from '../phone.ts';
import { applyUpdate, forceReload, setUpdatePopoverOpen, updateUi } from '../pwa.ts';
import { everLinked, linkPhase, offlineSince, restarting, tryNow } from '../state.ts';
import type { LinkPhase } from '../reconnect.ts';
import { AUTO_MAX_MS, formatSwitchEta, formatSwitchTook, switchProgress } from '../update.ts';
import { Icon } from './icons.tsx';
import { DitherOrb } from './Loader.tsx';

/**
 * Gradual hub-link phase for UI indicators (reconnect.ts): silent for brief drops, calm accent while connecting,
 * warming when slow, amber once offline. Suppressed while a hub restart is being counted down.
 */
export const linkUi = computed<LinkPhase>(() => (restarting.value ? 'quiet' : linkPhase.value));
/** Sustained out-of-reach state (Stage 3). */
export const offline = computed(() => linkUi.value === 'offline');
const linkShown = computed(() => linkUi.value !== 'quiet');

/** A new version is waiting or mid-switch, and a link notice or restart is not taking the slot. */
export const updateNotice = computed(() => {
  if (linkShown.value || restarting.value) return false;
  const p = updateUi.value.phase;
  return p === 'ready' || p === 'activating' || p === 'reloading' || p === 'finishing';
});

/** True while an update switch is actively in flight (activating, reloading, or finishing after reload). */
export const updateSwitching = computed(() => {
  const p = updateUi.value.phase;
  return p === 'activating' || p === 'reloading' || p === 'finishing';
});

/** The orb whose offline popover is open, which it hangs from. */
const popFrom = signal<HTMLElement | null>(null);
/** The button/orb whose update popover is open, which it hangs from. */
const updatePopFrom = signal<HTMLElement | null>(null);

/** A click on an offline orb: its popover, or closed again. */
export function toggleOfflinePop(from: HTMLElement) {
  updatePopFrom.value = null;
  popFrom.value = popFrom.value === from ? null : from;
}

/** A click on an update indicator (rail logo, phone header orb, or inbox status): its popover, or closed again. */
export function toggleUpdatePop(from: HTMLElement) {
  popFrom.value = null;
  updatePopFrom.value = updatePopFrom.value === from ? null : from;
}

/**
 * The loader's turning sphere (Loader.tsx), slower (140 ms a frame) and smoothly warming from accent (connecting) to
 * amber (slow / offline) without unmounting. Still under reduced motion.
 */
export function LinkOrb({ size, phase }: { size: number; phase: Exclude<LinkPhase, 'quiet'> }) {
  return <DitherOrb size={size} appear={false} class={`link-orb ${phase}${phase === 'offline' ? ' offline-orb' : ''}`} />;
}

/** The loader's turning sphere in accent while switching versions. */
export function UpdateOrb({ size }: { size: number }) {
  return <DitherOrb size={size} appear={false} class="update-orb" />;
}

/** On a phone page that covers the rail: the link or update indicator, first of its header's buttons. */
export function HeadOrb() {
  const self = useRef<HTMLButtonElement>(null);
  if (!phone.value) return null;
  const phase = linkUi.value;
  if (phase !== 'quiet') {
    const label =
      phase === 'offline'
        ? "Can't reach the hub"
        : phase === 'slow'
          ? 'Still connecting to the hub'
          : everLinked.value
            ? 'Reconnecting to the hub'
            : 'Connecting to the hub';
    return (
      <button
        ref={self}
        class={`head-orb link-head ${phase}`}
        data-track="offline orb"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={!!popFrom.value && popFrom.value === self.current}
        onClick={(e) => toggleOfflinePop(e.currentTarget)}
      >
        <LinkOrb size={18} phase={phase} />
      </button>
    );
  }
  if (!updateNotice.value) return null;
  const switching = updateSwitching.value;
  const eta = formatSwitchEta(updateUi.value.usualMs);
  return (
    <button
      ref={self}
      class={`head-orb update ${switching ? 'switching' : ''}`}
      data-track="update orb"
      data-update-trigger=""
      aria-label={switching ? 'Switching to new version' : eta ? `New version ready (${eta})` : 'New version ready'}
      aria-haspopup="dialog"
      aria-expanded={!!updatePopFrom.value && updatePopFrom.value === self.current}
      onClick={(e) => toggleUpdatePop(e.currentTarget)}
    >
      {switching ? <UpdateOrb size={18} /> : <Icon name="refresh" size={16} />}
    </button>
  );
}

/**
 * The end of the row over the message box (Typing.tsx) while connecting/offline: what happens to a send, shorter on a
 * phone, where the route beside it takes most of the row. Short of room, all of it after the lead word goes.
 */
export function OfflineNote({ phase }: { phase: Exclude<LinkPhase, 'quiet'> }) {
  const lead = phase === 'offline' ? 'Offline' : phase === 'slow' ? 'Reconnecting' : 'Connecting';
  const more =
    phase === 'connecting'
      ? phone.value
        ? ' · sends soon'
        : ' · sends once connected'
      : phone.value
        ? ' · sends later'
        : ' · sends when the hub is back';
  return (
    <span class={`typing-off${phase !== 'offline' ? ` ${phase}` : ''}`} role="status">
      <LinkOrb size={10} phase={phase} />
      <span class="typing-off-text">{lead}</span>
      <span class="typing-off-more">{more}</span>
    </span>
  );
}

/** The status popovers, for App: drawn on the body, so no sliding card can clip or carry them. */
export function OfflineLayer() {
  const offFrom = popFrom.value;
  const offShown = linkShown.value && !!offFrom?.isConnected;
  const updFrom = updatePopFrom.value;
  const updShown = !linkShown.value && !restarting.value && updateUi.value.phase !== 'idle' && !!updFrom?.isConnected;
  useEffect(() => {
    if (!offShown && offFrom) popFrom.value = null;
    if (!updShown && updFrom) updatePopFrom.value = null;
  });
  if (offShown) return <OfflinePop from={offFrom!} onClose={() => (popFrom.value = null)} />;
  if (updShown) return <UpdatePop from={updFrom!} onClose={() => (updatePopFrom.value = null)} />;
  return null;
}

/** Anchor a status popover beside a rail button, under an inbox status button, or under a right-aligned header orb. */
function placeAnchor(from: HTMLElement): { left: number; top: number; width: number } {
  const b = from.getBoundingClientRect();
  const width = Math.min(272, innerWidth - 24);
  const clamp = (v: number, max: number) => Math.max(12, Math.min(v, max));
  if (from.closest('.rail')) return { left: b.right + 8, top: clamp(b.top, innerHeight - 180), width };
  if (from.closest('.inbox-head')) return { left: clamp(b.left, innerWidth - width - 12), top: b.bottom + 6, width };
  return { left: clamp(b.right - width, innerWidth - width - 12), top: b.bottom + 6, width };
}

/** Shared anchored popover shell for offline and update dialogs (Escape, click-outside, phone back). */
function StatusPop({
  from,
  onClose,
  labelledBy,
  class: cls,
  attrs,
  children,
}: {
  from: HTMLElement;
  onClose: () => void;
  labelledBy: string;
  class?: string;
  attrs?: Record<string, string | undefined>;
  children: ComponentChildren;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 12, top: 12, width: 272 });
  const close = () => {
    if (box.current?.contains(document.activeElement)) from.focus({ preventScroll: true });
    onClose();
  };
  const onPhone = phone.value;
  useOverlay(close, box, !onPhone);
  useLayoutEffect(() => {
    const place = () => setPos(placeAnchor(from));
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !from.contains(t)) onClose();
    };
    place();
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('resize', place);
    };
  }, [from]);
  return createPortal(
    <div
      class={cls ? `offline-pop ${cls}` : 'offline-pop'}
      data-overlay=""
      {...attrs}
      ref={box}
      role="dialog"
      aria-labelledby={labelledBy}
      style={{ left: `${pos.left}px`, top: `${pos.top}px`, width: `${pos.width}px` }}
    >
      {onPhone && <BackCloses onClose={close} box={box} />}
      {children}
    </div>,
    document.body,
  );
}

/** What an hour a time was, as a sentence goes on: "6:01 PM", "yesterday 6:01 PM", "Tue 6:01 PM". */
const sinceLabel = (t: number) => stamp(t).replace(/^Yesterday/, 'yesterday');

function OfflinePop({ from, onClose }: { from: HTMLElement; onClose: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [trying, setTrying] = useState(false);
  const [missed, setMissed] = useState(false);
  useLayoutEffect(() => button.current?.focus({ preventScroll: true }), []);
  const phase = linkUi.value;
  const since = offlineSince();
  const title =
    phase === 'offline'
      ? "Can't reach the hub"
      : phase === 'slow'
        ? 'Still connecting to the hub'
        : everLinked.value
          ? 'Reconnecting to the hub'
          : 'Connecting to the hub';
  const body =
    phase === 'offline'
      ? `${since !== null ? `Since ${sinceLabel(since)}. ` : ''}Showing what this device kept; messages you send go out when it's back.`
      : `${since !== null && phase === 'slow' ? `Since ${sinceLabel(since)}. ` : ''}Showing what this device kept; messages you send go out once connected.`;
  const again = async () => {
    setTrying(true);
    setMissed(false);
    const answered = await tryNow();
    setTrying(false);
    // The hub did not answer this try either; the app goes on trying by itself. (One that answered closes all this.)
    setMissed(!answered);
  };
  return (
    <StatusPop from={from} onClose={onClose} labelledBy="offline-pop-title">
      <b id="offline-pop-title">{title}</b>
      <p>{body}</p>
      <div class="offline-pop-foot">
        <button class="btn primary small" ref={button} data-track="offline: try now" disabled={trying} onClick={again}>
          {trying ? 'Trying…' : 'Try now'}
        </button>
        {missed && !trying && <span class="offline-pop-missed">No answer yet</span>}
      </div>
    </StatusPop>
  );
}

function UpdatePop({ from, onClose }: { from: HTMLElement; onClose: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(Date.now);
  const u = updateUi.value;
  const switching = u.phase === 'activating' || u.phase === 'reloading' || u.phase === 'finishing';
  useEffect(() => {
    setUpdatePopoverOpen(true);
    return () => setUpdatePopoverOpen(false);
  }, []);
  useEffect(() => {
    if (!switching) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [switching]);
  useLayoutEffect(() => button.current?.focus({ preventScroll: true }), []);

  const eta = formatSwitchEta(u.usualMs);
  const elapsed = u.startedAt !== null ? Math.max(0, now - u.startedAt) : 0;
  const prog = switchProgress(elapsed, u.usualMs, u.phase);
  const callWarn = u.inCall ? "You're in a call — switching now will interrupt it." : u.ringing ? 'A call is ringing — switching now will interrupt it.' : null;
  const title =
    u.phase === 'activating'
      ? u.stalled
        ? 'Taking longer than usual'
        : 'Switching version…'
      : u.phase === 'reloading'
        ? 'Reloading…'
        : u.phase === 'finishing'
          ? 'Finishing update…'
          : u.phase === 'done'
            ? 'New version active'
            : 'New version ready';

  return (
    <StatusPop from={from} onClose={onClose} labelledBy="update-pop-title" class="update-pop" attrs={{ 'data-update-pop': '', 'data-update-phase': u.phase }}>
      <b id="update-pop-title">{title}</b>
      {u.phase === 'ready' && (
        <>
          <p>
            {eta ? `Usually takes ${eta} on this device.` : "First switch on this device — we'll time it for next time."}
            {u.usualMs !== null && u.usualMs >= AUTO_MAX_MS
              ? ' Waits for you when switches take 2 s or more.'
              : u.waitReasons.length > 0
                ? ` Waiting while: ${u.waitReasons.join(', ')}.`
                : ''}
          </p>
          {callWarn && <p class="update-pop-warn">{callWarn}</p>}
          <div class="offline-pop-foot">
            <button class="btn primary small" ref={button} data-track="update: switch now" data-update-switch="" onClick={applyUpdate}>
              {callWarn ? 'Switch anyway' : 'Switch now'}
            </button>
          </div>
        </>
      )}
      {switching && (
        <>
          <div class="update-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(prog * 100)}>
            <div class="update-progress-fill" style={{ transform: `scaleX(${prog})` }} />
          </div>
          <p class="update-pop-meta">
            {formatSwitchTook(elapsed)}
            {eta ? ` · usually ${eta}` : ''}
          </p>
          {u.stalled && <p class="update-pop-warn">The update is taking longer than usual to activate.</p>}
          <div class="offline-pop-foot">
            {u.stalled ? (
              <button class="btn primary small" ref={button} data-track="update: reload anyway" data-update-reload-anyway="" onClick={forceReload}>
                Reload anyway
              </button>
            ) : (
              <button class="btn primary small" disabled>
                Switching…
              </button>
            )}
          </div>
        </>
      )}
      {u.phase === 'done' && <p>{u.lastDurationMs !== null ? `Switched in ${formatSwitchTook(u.lastDurationMs)}.` : 'Up to date.'}</p>}
    </StatusPop>
  );
}

/** A phone's back button closes the popover before it leaves the page (phone.ts layers). */
function BackCloses({ onClose, box }: { onClose: () => void; box: { current: HTMLElement | null } }) {
  useLayer(onClose, box);
  return null;
}
