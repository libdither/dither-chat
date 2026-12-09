/**
 * Native Android CameraX + CameraX Extensions UI (apps/android Camera.kt, docs/uploads.md).
 *
 * Mounted in a portal over a transparent WebView so Android's CameraX PreviewView shines through `.ncam-viewport`
 * while Preact renders all controls, mode tabs, zoom pills, quick settings, and the live taken-photos strip around it.
 * Lazy-loaded on first camera tap so web startup bundle size stays unchanged.
 */
import { createPortal } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { android, onNativeCamera } from '../android.ts';
import { clockOf, modeLabel, nextFlash, nextTimer, zoomLabel, type FlashMode, type TimerSec } from '../camera.ts';
import { captureFile } from '../device.ts';
import { bytes } from '../format.ts';
import { useLayer } from '../phone.ts';
import { pref, setPrefs } from '../state.ts';
import { displayNameOf, isAttachedVideo, statusOf, Thumb, type Attached } from './ComposerFiles.tsx';
import { Icon } from './icons.tsx';
import './NativeCamera.css';

interface NativeCameraProps {
  files: Attached[];
  onAdd: (files: File[]) => void;
  onRemove: (key: number) => void;
  onReview: (startKey?: number) => void;
  onSend: () => void;
  canSend: boolean;
  onGallery: () => void;
  onClose: () => void;
  viewOnce?: boolean;
}

interface CamState {
  ready: boolean;
  facing: 'back' | 'front';
  canFlip: boolean;
  mode: string;
  modes: string[];
  hasFlash: boolean;
  flash: FlashMode;
  torch: boolean;
  canSnapshot: boolean;
  recording: 'idle' | 'recording' | 'paused';
  ultraHdrSupported: boolean;
  zoom: { ratio: number; min: number; max: number; presets: number[] };
  exposure: { index: number; min: number; max: number; step: number };
  settings: {
    aspect: '4:3' | '16:9';
    photoQuality: 'fast' | 'quality';
    videoQuality: '720p' | '1080p' | '4k';
    stabilize: boolean;
    mirrorFront: boolean;
    saveGallery: boolean;
    ultraHdr: boolean;
  };
}

const INITIAL: CamState = {
  ready: false,
  facing: 'back',
  canFlip: true,
  mode: 'photo',
  modes: ['photo', 'video'],
  hasFlash: false,
  flash: 'auto',
  torch: false,
  canSnapshot: false,
  recording: 'idle',
  ultraHdrSupported: false,
  zoom: { ratio: 1, min: 1, max: 1, presets: [1] },
  exposure: { index: 0, min: 0, max: 0, step: 0 },
  settings: {
    aspect: '4:3',
    photoQuality: 'fast',
    videoQuality: '1080p',
    stabilize: true,
    mirrorFront: false,
    saveGallery: true,
    ultraHdr: true,
  },
};

export function NativeCamera(props: NativeCameraProps) {
  const { files, onAdd, onRemove, onReview, onSend, canSend, onGallery, onClose, viewOnce } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const [st, setSt] = useState<CamState>(INITIAL);
  const [zoom, setZoom] = useState(1);
  const [zoomToast, setZoomToast] = useState(false);
  const [exp, setExp] = useState(0);
  const [rec, setRec] = useState({ ms: 0, bytes: 0 });
  const [flashFx, setFlashFx] = useState(0);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [grid, setGrid] = useState(false);
  const [timer, setTimer] = useState<TimerSec>(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [focusPt, setFocusPt] = useState<{ x: number; y: number; locked: boolean } | null>(null);

  const stripExifPref = pref('stripExif');
  const saveGalleryPref = pref('cameraSaveGallery');
  const effectiveSave = saveGalleryPref && !viewOnce;

  const stRef = useRef(st);
  stRef.current = st;
  const timerRef = useRef(timer);
  timerRef.current = timer;
  const effectiveSaveRef = useRef(effectiveSave);
  effectiveSaveRef.current = effectiveSave;
  const countdownTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const focusHide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomHide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomRaf = useRef<number>(0);
  const pendingZoom = useRef<number | null>(null);
  const closed = useRef(false);

  const clearCountdown = () => {
    if (countdownTimer.current) {
      clearInterval(countdownTimer.current);
      countdownTimer.current = null;
    }
    setCountdown(null);
  };

  const close = () => {
    if (closed.current) return;
    closed.current = true;
    clearCountdown();
    android?.send({ t: 'camera.close' });
    onClose();
  };

  useLayer(close);

  useLayoutEffect(() => {
    document.documentElement.classList.add('native-cam-open');
    const k = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), settingsOpen ? setSettingsOpen(false) : close());
    window.addEventListener('keydown', k);
    return () => {
      document.documentElement.classList.remove('native-cam-open');
      window.removeEventListener('keydown', k);
    };
  }, []);

  // Report viewport rect to native CameraX whenever layout changes (e.g. photo strip appearing or aspect ratio change).
  const sendRect = () => {
    const el = viewport.current;
    if (!el || closed.current) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      android?.send({ t: 'camera.rect', x: r.left, y: r.top, w: r.width, h: r.height });
    }
  };

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    android?.send({
      t: 'camera.open',
      saveGallery: effectiveSave,
      ...(rect.width > 0 && rect.height > 0 ? { rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height } } : {}),
    });
    const ro = new ResizeObserver(() => sendRect());
    ro.observe(el);
    window.addEventListener('resize', sendRect);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', sendRect);
      if (!closed.current) android?.send({ t: 'camera.close' });
    };
  }, []);

  // Re-send rect whenever the photo strip or aspect ratio changes viewport geometry.
  useLayoutEffect(() => {
    sendRect();
  }, [files.length > 0, st.settings.aspect, st.mode, settingsOpen]);

  const fireShutter = () => {
    const cur = stRef.current;
    if (!cur.ready) return;
    if (cur.mode === 'video') {
      if (cur.recording === 'idle') {
        android?.send({ t: 'camera.recordStart', saveGallery: effectiveSaveRef.current, audio: true });
      } else {
        android?.send({ t: 'camera.recordStop' });
      }
      return;
    }
    const sec = timerRef.current;
    if (sec > 0 && countdownTimer.current === null) {
      let left = sec;
      setCountdown(left);
      countdownTimer.current = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearCountdown();
          setFlashFx((n) => n + 1);
          android?.send({ t: 'camera.shoot', saveGallery: effectiveSaveRef.current });
        } else {
          setCountdown(left);
        }
      }, 1000);
      return;
    }
    if (countdownTimer.current !== null) {
      clearCountdown();
      return;
    }
    setFlashFx((n) => n + 1);
    android?.send({ t: 'camera.shoot', saveGallery: effectiveSaveRef.current });
  };

  useEffect(() => {
    return onNativeCamera((ev) => {
      if (closed.current) return;
      switch (ev.t) {
        case 'camera.state':
          setError(null);
          setSt((prev) => ({ ...prev, ...ev }));
          if (ev.zoom) setZoom(ev.zoom.ratio);
          if (ev.exposure) setExp(ev.exposure.index);
          break;
        case 'camera.rec':
          setRec({ ms: ev.ms ?? 0, bytes: ev.bytes ?? 0 });
          setSt((prev) => (prev.recording === ev.state ? prev : { ...prev, recording: ev.state }));
          break;
        case 'camera.shot':
          if (ev.item?.captureId) {
            void captureFile(ev.item).then(
              (f) => !closed.current && onAdd([f]),
              (e) => setError({ code: 'read', message: String(e?.message ?? e) }),
            );
          }
          break;
        case 'camera.error':
          setError({ code: ev.code ?? 'error', message: ev.message ?? 'Camera error.' });
          break;
        case 'camera.key':
          if (ev.key === 'shutter') fireShutter();
          break;
      }
    });
  }, [onAdd]);

  const applyZoom = (ratio: number, showPill = true) => {
    const clamped = Math.max(stRef.current.zoom.min, Math.min(stRef.current.zoom.max, ratio));
    setZoom(clamped);
    pendingZoom.current = clamped;
    if (!zoomRaf.current) {
      zoomRaf.current = requestAnimationFrame(() => {
        zoomRaf.current = 0;
        if (pendingZoom.current !== null) {
          android?.send({ t: 'camera.zoom', ratio: pendingZoom.current });
          pendingZoom.current = null;
        }
      });
    }
    if (showPill) {
      setZoomToast(true);
      if (zoomHide.current) clearTimeout(zoomHide.current);
      zoomHide.current = setTimeout(() => setZoomToast(false), 1200);
    }
  };

  const applyExposure = (index: number) => {
    setExp(index);
    android?.send({ t: 'camera.exposure', index });
  };

  const updateNativeSetting = (patch: Record<string, unknown>) => {
    android?.send({ t: 'camera.settings', ...patch });
  };

  // ---------------------------------------------------------------- viewport gestures (tap focus, long-press lock, pinch zoom, swipe mode/settings)

  const gesture = useRef<{
    ptrs: Map<number, { x: number; y: number }>;
    startX: number;
    startY: number;
    startAt: number;
    pinchDist: number;
    pinchZoom: number;
    moved: boolean;
    pinched: boolean;
    holdTimer: ReturnType<typeof setTimeout> | null;
    lockedOnHold: boolean;
  }>({
    ptrs: new Map(),
    startX: 0,
    startY: 0,
    startAt: 0,
    pinchDist: 0,
    pinchZoom: 1,
    moved: false,
    pinched: false,
    holdTimer: null,
    lockedOnHold: false,
  });

  const cancelHold = () => {
    if (gesture.current.holdTimer) {
      clearTimeout(gesture.current.holdTimer);
      gesture.current.holdTimer = null;
    }
  };

  const focusAt = (clientX: number, clientY: number, lock: boolean) => {
    const el = viewport.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const ny = Math.max(0, Math.min(1, (clientY - r.top) / r.height));
    android?.send({ t: 'camera.focus', x: nx, y: ny, lock });
    setFocusPt({ x: nx * 100, y: ny * 100, locked: lock });
    if (focusHide.current) clearTimeout(focusHide.current);
    if (!lock) focusHide.current = setTimeout(() => setFocusPt(null), 4000);
  };

  const onVpDown = (e: PointerEvent) => {
    const g = gesture.current;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    g.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.ptrs.size === 1) {
      g.startX = e.clientX;
      g.startY = e.clientY;
      g.startAt = Date.now();
      g.moved = false;
      g.pinched = false;
      g.lockedOnHold = false;
      cancelHold();
      g.holdTimer = setTimeout(() => {
        if (!g.moved && !g.pinched && g.ptrs.size === 1) {
          g.lockedOnHold = true;
          focusAt(e.clientX, e.clientY, true);
        }
      }, 450);
    } else if (g.ptrs.size === 2) {
      cancelHold();
      const [a, b] = [...g.ptrs.values()];
      g.pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      g.pinchZoom = zoom;
      g.pinched = true;
    }
  };

  const onVpMove = (e: PointerEvent) => {
    const g = gesture.current;
    if (!g.ptrs.has(e.pointerId)) return;
    g.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.ptrs.size === 2) {
      const [a, b] = [...g.ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (g.pinchDist > 0) applyZoom(g.pinchZoom * (d / g.pinchDist));
      return;
    }
    if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > 14) {
      g.moved = true;
      cancelHold();
    }
  };

  const onVpUp = (e: PointerEvent) => {
    const g = gesture.current;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    g.ptrs.delete(e.pointerId);
    cancelHold();
    if (g.ptrs.size > 0) return;
    if (g.pinched || g.lockedOnHold) return;
    if (!g.moved) {
      if (settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      focusAt(e.clientX, e.clientY, false);
      return;
    }
    // Swipe down opens quick settings; swipe up closes; swipe left/right switches modes.
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 55) {
      if (dy > 0) setSettingsOpen(true);
      else setSettingsOpen(false);
      return;
    }
    if (Math.abs(dx) > 50 && st.recording === 'idle') {
      const idx = st.modes.indexOf(st.mode);
      if (idx >= 0) {
        const nextIdx = dx < 0 ? idx + 1 : idx - 1;
        if (nextIdx >= 0 && nextIdx < st.modes.length) {
          android?.send({ t: 'camera.mode', mode: st.modes[nextIdx] });
        }
      }
    }
  };

  const isVideo = st.mode === 'video';
  const isRec = st.recording !== 'idle';
  const showExposure = focusPt !== null && st.exposure.max > st.exposure.min;
  const presets = st.zoom.presets.length > 1 ? st.zoom.presets : [];

  return createPortal(
    <div class="ncam" role="dialog" aria-modal="true" aria-label="Camera" data-track-area="camera">
      {/* Top bar */}
      <div class="ncam-top">
        <button class="ncam-icon" data-track="close" onClick={close} aria-label="Close the camera">
          <Icon name="x" size={22} />
        </button>

        {isRec ? (
          <span class="ncam-rec-pill" role="status">
            <span class={`ncam-rec-dot ${st.recording === 'paused' ? 'paused' : ''}`} />
            <span>{clockOf(rec.ms)}</span>
            {rec.bytes > 0 && <span class="ncam-rec-size">{bytes(rec.bytes)}</span>}
          </span>
        ) : (
          <div class="ncam-top-mid">
            {st.hasFlash && (
              <button
                class={`ncam-icon ${isVideo ? (st.torch ? 'on' : '') : st.flash === 'on' ? 'on' : ''}`}
                data-track="flash"
                aria-label={isVideo ? (st.torch ? 'Turn torch off' : 'Turn torch on') : `Flash: ${st.flash}`}
                onClick={() => {
                  if (isVideo) android?.send({ t: 'camera.torch', on: !st.torch });
                  else android?.send({ t: 'camera.flash', flash: nextFlash(st.flash) });
                }}
              >
                <Icon name={isVideo ? (st.torch ? 'zap' : 'zapOff') : st.flash === 'off' ? 'zapOff' : 'zap'} size={19} />
                {!isVideo && st.flash === 'auto' && <span class="ncam-flash-a">A</span>}
              </button>
            )}
            {!isVideo && (
              <button
                class={`ncam-icon ${timer > 0 ? 'on' : ''}`}
                data-track="timer"
                aria-label={`Timer: ${timer === 0 ? 'off' : `${timer}s`}`}
                onClick={() => setTimer(nextTimer(timer))}
              >
                <Icon name="timer" size={19} />
                {timer > 0 && <span class="ncam-badge-s">{timer}s</span>}
              </button>
            )}
            <button
              class={`ncam-icon ${settingsOpen ? 'on' : ''}`}
              data-track="settings"
              aria-expanded={settingsOpen}
              aria-label="Camera settings"
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <Icon name={settingsOpen ? 'chevronUp' : 'chevronDown'} size={20} />
            </button>
          </div>
        )}

        <button
          class="ncam-icon"
          data-track="system camera"
          disabled={isRec}
          title="Open phone's default camera app"
          aria-label="Open phone's default camera app"
          onClick={() => {
            closed.current = true;
            clearCountdown();
            android?.send({ t: 'camera.system' });
            onClose();
          }}
        >
          <Icon name="external" size={19} />
        </button>
      </div>

      {/* Quick settings drawer (matches GrapheneOS Camera top drawer) */}
      {settingsOpen && !isRec && (
        <div class="ncam-settings" role="region" aria-label="Camera settings">
          <div class="ncam-set-row">
            <span>Aspect</span>
            <div class="ncam-seg">
              {(['4:3', '16:9'] as const).map((a) => (
                <button key={a} class={st.settings.aspect === a ? 'on' : ''} onClick={() => updateNativeSetting({ aspect: a })}>
                  {a}
                </button>
              ))}
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Grid</span>
            <div class="ncam-seg">
              <button class={!grid ? 'on' : ''} onClick={() => setGrid(false)}>
                Off
              </button>
              <button class={grid ? 'on' : ''} onClick={() => setGrid(true)}>
                3×3
              </button>
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Photo</span>
            <div class="ncam-seg">
              <button class={st.settings.photoQuality === 'fast' ? 'on' : ''} onClick={() => updateNativeSetting({ photoQuality: 'fast' })}>
                Fast
              </button>
              <button class={st.settings.photoQuality === 'quality' ? 'on' : ''} onClick={() => updateNativeSetting({ photoQuality: 'quality' })}>
                Max quality
              </button>
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Video</span>
            <div class="ncam-seg">
              {(['720p', '1080p', '4k'] as const).map((q) => (
                <button key={q} class={st.settings.videoQuality === q ? 'on' : ''} onClick={() => updateNativeSetting({ videoQuality: q })}>
                  {q.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Stabilization</span>
            <div class="ncam-seg">
              <button class={st.settings.stabilize ? 'on' : ''} onClick={() => updateNativeSetting({ stabilize: true })}>
                On
              </button>
              <button class={!st.settings.stabilize ? 'on' : ''} onClick={() => updateNativeSetting({ stabilize: false })}>
                Off
              </button>
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Mirror selfie</span>
            <div class="ncam-seg">
              <button class={st.settings.mirrorFront ? 'on' : ''} onClick={() => updateNativeSetting({ mirrorFront: true })}>
                On
              </button>
              <button class={!st.settings.mirrorFront ? 'on' : ''} onClick={() => updateNativeSetting({ mirrorFront: false })}>
                Off
              </button>
            </div>
          </div>
          {st.ultraHdrSupported && (
            <div class="ncam-set-row">
              <span>Ultra HDR</span>
              <div class="ncam-seg">
                <button class={st.settings.ultraHdr ? 'on' : ''} onClick={() => updateNativeSetting({ ultraHdr: true })}>
                  On
                </button>
                <button class={!st.settings.ultraHdr ? 'on' : ''} onClick={() => updateNativeSetting({ ultraHdr: false })}>
                  Off
                </button>
              </div>
            </div>
          )}
          <div class="ncam-set-row">
            <span>Save to DCIM/Camera{viewOnce ? ' (off for View once)' : ''}</span>
            <div class="ncam-seg">
              <button
                class={saveGalleryPref ? 'on' : ''}
                onClick={() => {
                  setPrefs({ cameraSaveGallery: true });
                  updateNativeSetting({ saveGallery: !viewOnce });
                }}
              >
                On
              </button>
              <button
                class={!saveGalleryPref ? 'on' : ''}
                onClick={() => {
                  setPrefs({ cameraSaveGallery: false });
                  updateNativeSetting({ saveGallery: false });
                }}
              >
                Off
              </button>
            </div>
          </div>
          <div class="ncam-set-row">
            <span>Send metadata (EXIF)</span>
            <div class="ncam-seg">
              <button class={stripExifPref ? 'on' : ''} onClick={() => setPrefs({ stripExif: true })}>
                Strip
              </button>
              <button class={!stripExifPref ? 'on' : ''} onClick={() => setPrefs({ stripExif: false })}>
                Keep
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Transparent cutout over Android's native CameraX PreviewView */}
      <div class="ncam-stage">
        <div
          ref={viewport}
          class={`ncam-viewport ${st.settings.aspect === '16:9' || isVideo ? 'wide' : ''}`}
          onPointerDown={onVpDown}
          onPointerMove={onVpMove}
          onPointerUp={onVpUp}
          onPointerCancel={onVpUp}
        >
          {grid && (
            <div class="ncam-grid" aria-hidden="true">
              <span class="g-v1" />
              <span class="g-v2" />
              <span class="g-h1" />
              <span class="g-h2" />
            </div>
          )}
          {flashFx > 0 && <div key={flashFx} class="cam-flash" aria-hidden="true" />}
          {countdown !== null && (
            <div class="ncam-countdown" onClick={clearCountdown}>
              {countdown}
            </div>
          )}
          {focusPt && (
            <div class={`ncam-focus ${focusPt.locked ? 'locked' : ''}`} style={{ left: `${focusPt.x}%`, top: `${focusPt.y}%` }}>
              {focusPt.locked && <Icon name="lock" size={12} />}
            </div>
          )}
          {showExposure && (
            <div class="ncam-exp" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
              <Icon name="bulb" size={14} />
              <input
                type="range"
                aria-label="Exposure"
                min={st.exposure.min}
                max={st.exposure.max}
                step={1}
                value={exp}
                onInput={(e) => applyExposure(Number((e.target as HTMLInputElement).value))}
              />
            </div>
          )}
          {zoomToast && <div class="ncam-zoom-toast">{zoomLabel(zoom)}</div>}
          {presets.length > 0 && (
            <div class="ncam-zooms" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
              {presets.map((p) => {
                const active = Math.abs(zoom - p) < (p < 1 ? 0.12 : 0.25);
                return (
                  <button key={p} class={`ncam-zoom-pill ${active ? 'on' : ''}`} data-track="zoom" onClick={() => applyZoom(p, false)}>
                    {active ? zoomLabel(zoom) : zoomLabel(p)}
                  </button>
                );
              })}
            </div>
          )}
          {error && (
            <div class="ncam-error" role="alert" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
              <p>{error.message}</p>
              <div class="ncam-error-actions">
                <button
                  class="btn small"
                  onClick={() => {
                    setError(null);
                    android?.send({ t: 'camera.open', saveGallery: effectiveSave });
                  }}
                >
                  Try again
                </button>
                <button
                  class="btn ghost small"
                  onClick={() => {
                    closed.current = true;
                    android?.send({ t: 'camera.system' });
                    onClose();
                  }}
                >
                  Use default camera app
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bottom dock: live taken-photos strip + mode tabs + shutter row */}
      <div class="ncam-dock">
        {files.length > 0 && (
          <div class="ncam-strip-bar" data-track-area="camera strip">
            <div class="ncam-strip">
              {files.map((f) => {
                const { status, pct } = statusOf(f);
                const name = displayNameOf(f);
                return (
                  <div key={f.key} class={`ncam-thumb ${status}`} data-status={status}>
                    <button
                      class="ncam-thumb-pick"
                      data-track="inspect"
                      aria-label={`Inspect ${name}`}
                      onClick={() => {
                        close();
                        onReview(f.key);
                      }}
                    >
                      <Thumb f={f} size={18} />
                      {isAttachedVideo(f) && <Icon name="play" size={11} class="ss-video-mark" />}
                    </button>
                    <button class="ncam-thumb-rm" data-track="remove" aria-label={`Remove ${name}`} onClick={() => onRemove(f.key)}>
                      <Icon name="x" size={10} />
                    </button>
                    {status === 'uploading' && (
                      <span class="ss-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                        <span style={{ width: `${pct}%` }} />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            <div class="ncam-strip-actions">
              <button
                class="ncam-review-btn"
                data-track="review"
                onClick={() => {
                  close();
                  onReview();
                }}
              >
                Review ({files.length})
              </button>
              <button
                class="send-btn ncam-send-btn"
                data-track="send"
                disabled={!canSend || isRec}
                aria-label={`Send ${files.length}`}
                onClick={() => {
                  close();
                  onSend();
                }}
              >
                <Icon name="send" size={17} />
              </button>
            </div>
          </div>
        )}

        {/* Mode tabs (Photo, Video, and hardware extensions like Night/Portrait/HDR) */}
        <div class="ncam-modes" role="tablist" aria-label="Camera modes">
          {st.modes.map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={st.mode === m}
              class={`ncam-mode ${st.mode === m ? 'on' : ''}`}
              data-track={`mode:${m}`}
              disabled={isRec}
              onClick={() => android?.send({ t: 'camera.mode', mode: m })}
            >
              {modeLabel(m)}
            </button>
          ))}
        </div>

        {/* Shutter row */}
        <div class="ncam-controls">
          {isRec ? (
            st.canSnapshot ? (
              <button
                class="cam-btn cam-side"
                data-track="snapshot"
                aria-label="Take photo while recording"
                onClick={() => {
                  setFlashFx((n) => n + 1);
                  android?.send({ t: 'camera.shoot', saveGallery: effectiveSave });
                }}
              >
                <Icon name="camera" size={22} />
              </button>
            ) : (
              <span class="cam-side" />
            )
          ) : (
            <button
              class="cam-btn cam-side"
              data-track="photos"
              aria-label="Pick photos or videos instead"
              onClick={() => {
                close();
                onGallery();
              }}
            >
              <Icon name="image" size={22} />
            </button>
          )}

          <button
            class={`ncam-shutter ${isVideo ? 'video' : ''} ${isRec ? 'recording' : ''}`}
            data-track="shutter"
            aria-label={isVideo ? (isRec ? 'Stop recording' : 'Start recording') : 'Take a photo'}
            disabled={!st.ready}
            onClick={fireShutter}
          >
            <span class="ncam-shutter-inner" />
          </button>

          {isRec ? (
            <button
              class="cam-btn cam-side"
              data-track={st.recording === 'paused' ? 'resume' : 'pause'}
              aria-label={st.recording === 'paused' ? 'Resume recording' : 'Pause recording'}
              onClick={() => android?.send({ t: st.recording === 'paused' ? 'camera.recordResume' : 'camera.recordPause' })}
            >
              <Icon name={st.recording === 'paused' ? 'play' : 'pause'} size={22} />
            </button>
          ) : st.canFlip ? (
            <button class="cam-btn cam-side" data-track="flip" aria-label="Switch camera" onClick={() => android?.send({ t: 'camera.flip' })}>
              <Icon name="switchCamera" size={24} />
            </button>
          ) : (
            <span class="cam-side" />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
