/**
 * Images, full screen. Pinch or double-tap to zoom, drag to pan, swipe sideways between a message's images,
 * swipe down to put it away. With a mouse: the wheel zooms, a double click zooms in, a drag pans, the arrows page,
 * + and - zoom, 0 fits it again, Escape closes.
 *
 * The picture is sized here, to fit the screen, rather than by CSS: in the grid that centres it, max-height: 100% does
 * not hold, so a large photo or a long screenshot was drawn at its own size, cut off, with the zoom and the pan
 * worked out for a fitted picture that was not there. A large picture zooms far enough to see its own pixels twice
 * over, and a long one fills the screen's width at a double tap.
 *
 * Zoomed in, it pans past its edges by up to SLACK of the screen, so its top can come out from under the bar; a pan
 * let go with speed glides on and slows.
 *
 * A touchpad is followed directly, never animated: its pinch (the browser's Ctrl+wheel, or Safari's gesture events)
 * zooms by exactly the fingers' scale about the point under them, in the same frame, and two fingers moving pan a
 * zoomed picture. Only a mouse wheel's notches, coarse steps, are eased (EASE_MS).
 *
 * Other files open here too (docs/files.md): text and code, Markdown, JSON, CSV, PDF and archives, each shown by a
 * viewer in a chunk of its own (files/), loaded when such a file is first opened. On a phone they fill the screen; on a
 * wider screen they open in a box over the app, which a click beside it closes. The header always has Download; with
 * the desktop helper or the Android app it can open the file in an app as well.
 *
 * A person's pictures, one from each of their accounts, open here from their profile to choose from (viewer.ts
 * `choose`): a row of them along the bottom, the one shown ticked, and a button to use the one in view instead.
 */
import type { FunctionComponent } from 'preact';
import type * as P from '@dither-chat/protocol';
import { languageOf } from '@dither-chat/protocol';
import { signal, type Signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { android } from '../android.ts';
import { desk } from '../desk.ts';
import { asLabel, formatLine, formLabel, hubMedia, mediaFormat, type MediaFormat } from '../download.ts';
import { fileFacts, fileIcon, fileKind, fileMime, fileViewer, type FileSource } from '../files.ts';
import { commits, lockAxis, settleMs, velocity } from '../gesture.ts';
import { isTopLayer, reducedMotion, useLayer } from '../phone.ts';
import { scanPicture } from '../qr.ts';
import { api, toast } from '../state.ts';
import { openPalette } from './Palette.tsx';
import { openAttachment, openWith, save } from './fileopen.tsx';
import { openMenu } from './ContextMenu.tsx';
import { Icon } from './icons.tsx';
import { Loading } from './Loader.tsx';
import { Video } from './Video.tsx';
import { canZoomIn, canZoomOut, retryImageUrl, shouldDismissBackdrop, zoomPercent } from './viewer-helpers.ts';
import './Viewer.css';

import { viewer, type ViewerChoice, type ViewerImage } from '../viewer.ts';

;

export function Viewer() {
  const v = viewer.value;
  const f = fileViewer.value;
  if (v) return <ViewerBox images={v.images} start={v.index} choose={v.choose} />;
  return f ? <FileBox key={f.att.url} att={f.att} /> : null;
}

/** What each file viewer gets. */
export interface FileViewProps {
  att: FileSource;
  info: P.FileInfo | null;
  kind: P.FileKind;
  /** For highlighting: what the hub found, else by the name. */
  language: string | null;
}
type FileView = FunctionComponent<FileViewProps>;

const VIEWS: Partial<Record<P.FileKind, () => Promise<{ default: FileView }>>> = {
  text: () => import('./files/TextView.tsx'),
  markdown: () => import('./files/MarkdownView.tsx'),
  json: () => import('./files/JsonView.tsx'),
  csv: () => import('./files/TableView.tsx'),
  pdf: () => import('./files/PdfView.tsx'),
  archive: () => import('./files/ArchiveView.tsx'),
};
const loadedViews = new Map<P.FileKind, FileView>();

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Moves keyboard focus into a modal viewer on mount, wraps Tab while it is the top layer, and restores focus on close. */
function useDialogFocus(root: { current: HTMLElement | null }, isTop: () => boolean) {
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.current?.focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !root.current || !isTop()) return;
      const list = [...root.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!list.length) {
        e.preventDefault();
        root.current.focus({ preventScroll: true });
        return;
      }
      const cur = document.activeElement as HTMLElement | null;
      const idx = cur ? list.indexOf(cur) : -1;
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          list[list.length - 1]!.focus();
        }
      } else if (idx === -1) {
        e.preventDefault();
        list[0]!.focus();
      } else if (idx === list.length - 1) {
        e.preventDefault();
        list[0]!.focus();
      }
    };
    window.addEventListener('keydown', onTab);
    return () => {
      window.removeEventListener('keydown', onTab);
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);
}

function FileBox({ att }: { att: FileSource }) {
  const close = () => (fileViewer.value = null);
  const card = useRef<HTMLDivElement>(null);
  const layerId = useLayer(close, card);
  useDialogFocus(card, () => isTopLayer(layerId.current));
  // Not looked at by the hub yet: it looks now (its infoUrl), and the viewer waits for the answer.
  const [info, setInfo] = useState<P.FileInfo | null>(att.info ?? null);
  const [asked, setAsked] = useState(!!att.info || !att.infoUrl);
  useEffect(() => {
    if (att.info || !att.infoUrl) return;
    let live = true;
    api<P.FileInfo>(att.infoUrl)
      .then((i) => live && setInfo(i))
      .catch(() => {})
      .finally(() => live && setAsked(true));
    return () => {
      live = false;
    };
  }, [att.infoUrl]);
  const a = { ...att, info: info ?? undefined };
  const kind = fileKind(a);
  // The bytes are a picture after all: the image viewer shows it.
  useEffect(() => {
    if (asked && kind === 'image') {
      fileViewer.value = null;
      viewer.value = { images: [{ url: att.url, name: att.name, width: info?.width, height: info?.height }], index: 0 };
    }
  }, [asked, kind]);
  const name = att.name ?? 'file';
  const apps = !!desk.value?.files || !!android?.opensFiles();
  // A click beside the box closes it, but not the end of a text selection dragged out of it.
  const pressedOutside = useRef(false);
  return (
    <div
      class="fviewer"
      data-kind={asked ? kind : 'unknown'}
      onPointerDown={(e) => (pressedOutside.current = e.target === e.currentTarget)}
      onClick={(e) => pressedOutside.current && e.target === e.currentTarget && close()}
    >
      <div class="fviewer-card" ref={card} tabIndex={-1} role="dialog" aria-modal="true" aria-label={name}>
      <div class="fviewer-bar">
        <Icon name={fileIcon(kind, info?.language)} size={20} />
        <span class="fviewer-name">
          <b title={name}>{name}</b>
          <small>{fileFacts(a)}</small>
        </span>
        {apps && (
          <button class="icon-btn" onClick={() => openAttachment(a)} aria-label="Open File" title="Open in its app">
            <Icon name="external" size={20} />
          </button>
        )}
        {!!desk.value && !!fileMime(a) && (
          <button class="icon-btn fviewer-with" onClick={() => void openWith(a)} aria-label="Open With…" title="Open with another app">
            <Icon name="more" size={20} />
          </button>
        )}
        <button class="icon-btn" onClick={() => save(att.url, att.name)} aria-label="Download" title="Download">
          <Icon name="download" size={20} />
        </button>
        <button class="icon-btn" onClick={close} aria-label="Close" title="Close">
          <Icon name="x" size={22} />
        </button>
      </div>
      <div class="fviewer-body">{!asked ? (
          <div class="fv-wait">Looking at the file…</div>
        ) : VIEWS[kind] ? (
          <FileBody kind={kind} att={a} info={info} language={info?.language ?? languageOf(att.name)} />
        ) : kind === 'video' ? (
          <Video class="fv-video" src={att.url} width={info?.width} height={info?.height} label={name} autoPlay large />
        ) : kind === 'audio' ? (
          <audio class="fv-media" src={att.url} controls preload="metadata" />
        ) : (
          <NoView a={a} />
        )}</div>
      </div>
    </div>
  );
}

function FileBody(p: FileViewProps) {
  const [View, setView] = useState<FileView | null>(() => loadedViews.get(p.kind) ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const have = loadedViews.get(p.kind);
    if (have) return setView(() => have);
    let live = true;
    VIEWS[p.kind]!()
      .then((m) => {
        loadedViews.set(p.kind, m.default);
        if (live) setView(() => m.default);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [p.kind]);
  if (failed) return <div class="fv-wait">Could not load the viewer. Check the connection to the hub, then try again.</div>;
  return View ? <View {...p} /> : <Loading fill label="Loading…" />;
}

/** A type with no viewer here. */
function NoView({ a }: { a: FileSource }) {
  return (
    <div class="fv-none">
      <Icon name="file" size={40} />
      <p>There is no preview for this kind of file.</p>
      <p>
        <button class="link" onClick={() => save(a.url, a.name)}>
          Download it
        </button>
        {(desk.value?.files || android?.opensFiles()) && (
          <>
            {' or '}
            <button class="link" onClick={() => openAttachment(a)}>
              open it in its app
            </button>
          </>
        )}
        .
      </p>
    </div>
  );
}

/** Zoom over the fitted size, at least; a large picture goes further (top()). */
const MAX = 5;
/** How far past its edges a zoomed picture pans, as a share of the screen (reached by 2x, none at 1x). */
const SLACK = 0.4;
/** How fast a glide slows (ms for its speed to fall to a third), and how fast the wheel's zoom catches up. */
const GLIDE_MS = 325;
const EASE_MS = 45;
/** Kept clear at the top and the bottom while choosing a picture, for the bar and the row of pictures. */
const PICKS_H = 136;

interface ZoomReadout {
  pct: number;
  out: boolean;
  atMax: boolean;
}

/** Isolated zoom pill reading a signal so pinch/wheel zoom updates never re-render ViewerBox or its <img>. */
function ZoomControls({
  zoom,
  disabled,
  onOut,
  onReset,
  onIn,
}: {
  zoom: Signal<ZoomReadout>;
  disabled: boolean;
  onOut: () => void;
  onReset: () => void;
  onIn: () => void;
}) {
  const z = zoom.value;
  return (
    <div class="viewer-zoom" role="group" aria-label="Zoom controls">
      <button type="button" class="viewer-zoom-btn" disabled={disabled || !z.out} onClick={onOut} aria-label="Zoom out" title="Zoom out (−)">
        <Icon name="minus" size={16} />
      </button>
      <button
        type="button"
        class="viewer-zoom-pct"
        disabled={disabled}
        onClick={onReset}
        aria-label={`Reset zoom (${z.pct}%)`}
        title={z.pct === 100 ? 'Zoom 100% (0 to reset)' : 'Reset zoom to 100% (0)'}
      >
        {z.pct}%
      </button>
      <button type="button" class="viewer-zoom-btn" disabled={disabled || z.atMax} onClick={onIn} aria-label="Zoom in" title="Zoom in (+)">
        <Icon name="plus" size={16} />
      </button>
    </div>
  );
}

function ViewerBox({ images, start, choose }: { images: ViewerImage[]; start: number; choose?: ViewerChoice }) {
  const [i, setI] = useState(start);
  const img = images[i];
  const [attempt, setAttempt] = useState(0);
  const loadKey = `${img.url}#${attempt}`;
  const [loadState, setLoadState] = useState<{ key: string; state: 'loading' | 'loaded' | 'failed' }>({ key: loadKey, state: 'loading' });
  const status = loadState.key === loadKey ? loadState.state : 'loading';
  const statusRef = useRef(status);
  statusRef.current = status;
  const zoomSignal = useMemo(() => signal<ZoomReadout>({ pct: 100, out: false, atMax: false }), []);
  // The picture in use, moved once the hub has the new choice.
  const [on, setOn] = useState(choose?.on ?? -1);
  const [saving, setSaving] = useState(false);
  const use = async () => {
    if (!choose || saving) return;
    const k = i;
    setSaving(true);
    const ok = await choose.pick(k);
    setSaving(false);
    if (ok !== false) setOn(k);
  };
  // What the picture is and how the hub keeps it, for the line under its name and the forms to download it in.
  const [format, setFormat] = useState<{ url: string; f: MediaFormat } | null>(null);
  useEffect(() => {
    if (!hubMedia(img.url)) return;
    let live = true;
    void mediaFormat(img.url).then((f) => live && f && setFormat({ url: img.url, f }));
    return () => void (live = false);
  }, [img.url]);
  const forms = format?.url === img.url ? format.f.as : [];
  const root = useRef<HTMLDivElement>(null);
  const pic = useRef<HTMLImageElement>(null);
  // Zoom and pan, kept out of state so a finger moves the image without a render.
  const z = useRef({ s: 1, x: 0, y: 0 });
  const close = () => (viewer.value = null);
  const layerId = useLayer(close, root);
  useDialogFocus(root, () => isTopLayer(layerId.current));

  const [scanning, setScanning] = useState<HTMLImageElement | null>(null);
  const scan = async () => {
    const image = pic.current;
    if (!image || image === scanning) return;
    setScanning(image);
    const result = await scanPicture(image);
    setScanning((current) => (current === image ? null : current));
    // Closing or paging to another picture cancels the handoff, even if decoding finishes later.
    if (image !== pic.current || !isTopLayer(layerId.current)) return;
    if (result.kind === 'error') return toast({ kind: 'info', title: result.message, body: '' });
    close();
    if (result.kind === 'reading') openPalette({ kind: 'new' }, result.text);
    else openPalette({ kind: 'scan', other: result });
  };

  const fitted = () => {
    const el = pic.current;
    const W = innerWidth;
    const H = innerHeight - (choose ? 2 * PICKS_H : 0);
    const nw = el?.naturalWidth || img.width || W;
    const nh = el?.naturalHeight || img.height || H;
    const k = Math.min(W / nw, H / nh, img.fill ? Infinity : 1);
    return { w: nw * k, h: nh * k, W, H, nw };
  };
  /** As far as it zooms: MAX, or to twice the picture's own pixels where that is further. */
  const top = () => {
    const f = fitted();
    return Math.max(MAX, (2 * f.nw) / f.w);
  };
  /** The picture at its fitted size, once its size is known (from the message, else once it loads). */
  const layout = () => {
    const el = pic.current;
    if (!el || !(el.naturalWidth || img.width)) return;
    const f = fitted();
    el.style.width = `${f.w}px`;
    el.style.height = `${f.h}px`;
  };
  /** How far it may be moved each way at zoom `s`: to its edges, and SLACK of the screen past them once zoomed. */
  const bounds = (s: number) => {
    const f = fitted();
    const k = Math.min(1, Math.max(0, s - 1)) * SLACK;
    return { ox: Math.max(0, (f.w * s - f.W) / 2) + k * f.W, oy: Math.max(0, (f.h * s - f.H) / 2) + k * f.H };
  };
  const clamp = (s: number, x: number, y: number) => {
    const { ox, oy } = bounds(s);
    return { s, x: Math.min(ox, Math.max(-ox, x)), y: Math.min(oy, Math.max(-oy, y)) };
  };
  /** One motion at a time on a frame clock (a glide, the wheel's easing): a new one, or a finger, stops the last. */
  const anim = useRef(0);
  const halt = () => {
    cancelAnimationFrame(anim.current);
    anim.current = 0;
  };
  const run = (step: (dt: number) => boolean) => {
    halt();
    let last = performance.now();
    const frame = (now: number) => {
      // A frame's time can be from before this was asked for: never a step back.
      const dt = Math.max(0, Math.min(64, now - last));
      last = now;
      anim.current = step(dt) ? requestAnimationFrame(frame) : 0;
    };
    anim.current = requestAnimationFrame(frame);
  };
  /** Where the wheel is taking the zoom, and about which point. */
  const wheelTo = useRef<{ s: number; px: number; py: number } | null>(null);
  useEffect(() => halt, []);
  const syncZoom = (s: number) => {
    const next: ZoomReadout = { pct: zoomPercent(s), out: canZoomOut(s), atMax: !canZoomIn(s, top()) };
    const cur = zoomSignal.peek();
    if (cur.pct !== next.pct || cur.out !== next.out || cur.atMax !== next.atMax) zoomSignal.value = next;
  };
  const show = (t: { s: number; x: number; y: number }, ms = 0, extra = '') => {
    z.current = t;
    syncZoom(t.s);
    const el = pic.current;
    if (!el) return;
    el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.8,.2,1)` : 'none';
    el.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.s})${extra}`;
    root.current?.toggleAttribute('data-zoomed', t.s > 1.01);
  };
  /** Zoom to `s`, keeping the screen point (px, py) where it is. */
  const zoomAt = (s: number, px: number, py: number, ms = 0) => {
    const cur = z.current;
    const cx = innerWidth / 2;
    const cy = innerHeight / 2;
    const ns = Math.min(top(), Math.max(1, s));
    const x = px - cx - ((px - cx - cur.x) * ns) / cur.s;
    const y = py - cy - ((py - cy - cur.y) * ns) / cur.s;
    show(clamp(ns, x, y), ms);
  };
  const stepZoom = (factor: number) => {
    if (statusRef.current !== 'loaded') return;
    halt();
    wheelTo.current = null;
    const ms = reducedMotion() ? 0 : 160;
    zoomAt(z.current.s * factor, innerWidth / 2, innerHeight / 2, ms);
  };
  const resetZoom = () => {
    if (statusRef.current !== 'loaded') return;
    halt();
    wheelTo.current = null;
    show({ s: 1, x: 0, y: 0 }, reducedMotion() ? 0 : 160);
  };
  const page = (d: number) => {
    const n = i + d;
    if (n < 0 || n >= images.length) return;
    setAttempt(0);
    setI(n);
  };
  const retry = () => {
    const nextAttempt = attempt + 1;
    setAttempt(nextAttempt);
    setLoadState({ key: `${img.url}#${nextAttempt}`, state: 'loading' });
  };
  useLayoutEffect(() => {
    halt();
    wheelTo.current = null;
    layout();
    show({ s: 1, x: 0, y: 0 });
    const el = pic.current;
    if (el?.complete) {
      if (el.naturalWidth > 0) {
        statusRef.current = 'loaded';
        setLoadState({ key: loadKey, state: 'loaded' });
      } else if (el.currentSrc) {
        statusRef.current = 'failed';
        setLoadState({ key: loadKey, state: 'failed' });
      }
    }
    // Choosing among more pictures than the row has room for: the one in view is kept in it.
    root.current?.querySelector('.viewer-thumb.at')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [loadKey]);
  // A turned phone or a resized window: fitted again, the zoom kept within the new edges.
  useEffect(() => {
    const r = () => {
      layout();
      const t = z.current;
      show(clamp(t.s, t.x, t.y));
    };
    addEventListener('resize', r);
    return () => removeEventListener('resize', r);
  }, [i]);

  useLayoutEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!isTopLayer(layerId.current)) return;
      if (e.key === 'ArrowLeft') page(-1);
      if (e.key === 'ArrowRight') page(1);
      const ms = reducedMotion() ? 0 : 160;
      if (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0') {
        if (statusRef.current !== 'loaded') return;
        halt();
        wheelTo.current = null;
      }
      if (e.key === '+' || e.key === '=') zoomAt(z.current.s * 1.5, innerWidth / 2, innerHeight / 2, ms);
      if (e.key === '-') zoomAt(z.current.s / 1.5, innerWidth / 2, innerHeight / 2, ms);
      if (e.key === '0') show({ s: 1, x: 0, y: 0 }, ms);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [i]);

  useEffect(() => {
    const el = root.current!;
    const pts = new Map<number, { x: number; y: number }>();
    let mode: null | 'pan' | 'pinch' | 'dismiss' | 'page' = null;
    let start = { x: 0, y: 0 };
    let base = z.current;
    let pinch0 = { d: 1, mx: 0, my: 0 };
    let samples: { x: number; t: number }[] = [];
    /** The wheel's easing is the motion under way (halt() from elsewhere clears wheelTo, which ends it). */
    let easing = false;
    /** A pan's last moves, for the speed it glides on with. */
    let trail: { x: number; y: number; t: number }[] = [];
    let lastTap = { t: 0, x: 0, y: 0 };
    let moved = false;
    let pinched = false;
    let onImage = false;
    const backdrop = (p: number) => el.style.setProperty('--viewer-bg', String(p));
    // A layer of its own only while a finger or the mouse moves it: a picture kept on one is drawn once at its fitted
    // size and blurs as it zooms, so once it stops it is drawn again at the zoom, sharp.
    let still = 0;
    const moving = () => {
      clearTimeout(still);
      if (pic.current) pic.current.style.willChange = 'transform';
    };
    const stopped = () => {
      clearTimeout(still);
      still = window.setTimeout(() => pic.current && (pic.current.style.willChange = ''), 260);
    };
    /** After a pinch or a pan: back within the zoom limits and the edges (with their slack). */
    const settle = () => {
      const t = z.current;
      const ms = reducedMotion() ? 0 : 200;
      const most = top();
      if (t.s < 1) show({ s: 1, x: 0, y: 0 }, ms);
      else if (t.s > most) {
        const k = most / t.s;
        show(clamp(most, t.x * k, t.y * k), ms);
      } else show(clamp(t.s, t.x, t.y), ms);
    };

    const down = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('.viewer-bar, .viewer-nav, .viewer-picks, .viewer-error')) return;
      el.setPointerCapture(e.pointerId);
      halt();
      wheelTo.current = null;
      moving();
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      base = z.current;
      if (pts.size === 2) {
        if (statusRef.current !== 'loaded') return;
        const [a, b] = [...pts.values()];
        pinch0 = { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
        mode = 'pinch';
        pinched = true;
      } else if (pts.size === 1) {
        start = { x: e.clientX, y: e.clientY };
        mode = null;
        moved = false;
        pinched = false;
        onImage = e.target === pic.current;
        samples = [{ x: e.clientY, t: performance.now() }];
        trail = [{ x: e.clientX, y: e.clientY, t: performance.now() }];
      }
    };
    const move = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (mode === 'pinch' && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        // Follow the fingers freely, a little past the limits; the release brings it back in.
        const s = Math.min(top() * 1.3, Math.max(0.6, (base.s * d) / pinch0.d));
        const cx = innerWidth / 2;
        const cy = innerHeight / 2;
        show({ s, x: mx - cx - ((pinch0.mx - cx - base.x) * s) / base.s, y: my - cy - ((pinch0.my - cy - base.y) * s) / base.s });
        moved = true;
        return;
      }
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (!mode) {
        const axis = lockAxis(dx, dy, 6);
        if (!axis) return;
        moved = true;
        mode = base.s > 1.01 ? 'pan' : axis === 'y' ? 'dismiss' : images.length > 1 ? 'page' : 'dismiss';
      }
      const now = performance.now();
      if (mode === 'pan') {
        trail.push({ x: e.clientX, y: e.clientY, t: now });
        while (trail.length > 2 && now - trail[0].t > 100) trail.shift();
        // Past the edges' slack it still follows, at a third of the finger's pace; the release brings it back.
        const { ox, oy } = bounds(base.s);
        const give = (v: number, o: number) => (Math.abs(v) <= o ? v : Math.sign(v) * (o + (Math.abs(v) - o) / 3));
        show({ s: base.s, x: give(base.x + dx, ox), y: give(base.y + dy, oy) });
      }
      else if (mode === 'dismiss') {
        samples.push({ x: e.clientY, t: now });
        if (samples.length > 5) samples.shift();
        show({ s: 1, x: dx * 0.3, y: dy }, 0, ` scale(${Math.max(0.7, 1 - Math.abs(dy) / 1200)})`);
        backdrop(Math.max(0, 1 - Math.abs(dy) / 400));
      } else if (mode === 'page') {
        samples.push({ x: e.clientX, t: now });
        if (samples.length > 5) samples.shift();
        const edge = (dx > 0 && i === 0) || (dx < 0 && i === images.length - 1);
        show({ s: 1, x: edge ? dx / 3 : dx, y: 0 });
      }
    };
    const up = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (mode === 'pinch') {
        if (pts.size === 1) {
          // One finger left: carry on as a pan from here.
          const [p] = [...pts.values()];
          start = p;
          base = z.current;
          mode = 'pan';
          return;
        }
        settle();
        stopped();
        mode = null;
        return;
      }
      if (pts.size) return;
      stopped();
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const motion = reducedMotion();
      if (mode === 'pan') {
        // Let go with speed: it glides on, slowing, and stops at the edges' slack.
        const a = trail[0];
        const b = trail[trail.length - 1];
        const gap = b && a && b.t - a.t > 0 && performance.now() - b.t < 80 ? b.t - a.t : 0;
        let vx = gap ? (b.x - a.x) / gap : 0;
        let vy = gap ? (b.y - a.y) / gap : 0;
        const t0 = z.current;
        const inside = clamp(t0.s, t0.x, t0.y);
        if (motion || Math.hypot(vx, vy) < 0.15 || inside.x !== t0.x || inside.y !== t0.y) settle();
        else {
          moving();
          run((dt) => {
            const t = z.current;
            const next = clamp(t.s, t.x + vx * dt, t.y + vy * dt);
            if (next.x !== t.x + vx * dt) vx = 0;
            if (next.y !== t.y + vy * dt) vy = 0;
            const k = Math.exp(-dt / GLIDE_MS);
            vx *= k;
            vy *= k;
            show(next);
            const on = Math.hypot(vx, vy) > 0.02;
            if (!on) stopped();
            return on;
          });
        }
      } else if (mode === 'dismiss') {
        const v = velocity(samples);
        if (Math.abs(dy) > 120 || Math.abs(v) > 0.6) {
          const ms = motion ? 0 : settleMs(innerHeight - Math.abs(dy), v, 220);
          show({ s: 1, x: dx * 0.3, y: Math.sign(dy || v) * innerHeight }, ms);
          backdrop(0);
          setTimeout(close, ms);
        } else {
          show({ s: 1, x: 0, y: 0 }, motion ? 0 : 200);
          backdrop(1);
        }
      } else if (mode === 'page') {
        const v = velocity(samples);
        const d = dx < 0 ? 1 : -1;
        const can = i + d >= 0 && i + d < images.length;
        if (can && commits(0, -d * innerWidth, dx, v)) {
          const ms = motion ? 0 : settleMs(innerWidth - Math.abs(dx), v, 220);
          show({ s: 1, x: -d * innerWidth, y: 0 }, ms);
          setTimeout(() => page(d), ms);
        } else show({ s: 1, x: 0, y: 0 }, motion ? 0 : 200);
      } else if (!moved) {
        // A tap. Two quick ones on the image zoom in on that spot, or back out; a single backdrop tap dismisses.
        const now = performance.now();
        const isDoubleTap =
          e.type !== 'pointercancel' &&
          statusRef.current === 'loaded' &&
          now - lastTap.t < 300 &&
          Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;
        if (
          shouldDismissBackdrop({
            moved,
            pinched,
            canceled: e.type === 'pointercancel',
            onImage,
            pointerType: e.pointerType,
            scale: z.current.s,
            isDoubleTap,
          })
        ) {
          close();
        } else if (isDoubleTap && onImage) {
          if (z.current.s > 1.01) show({ s: 1, x: 0, y: 0 }, motion ? 0 : 220);
          else {
            // A long screenshot or a wide panorama fills the screen the other way; anything else zooms 2.5 times.
            const f = fitted();
            const fill = Math.max(f.W / f.w, f.H / f.h);
            zoomAt(fill > 1.25 ? fill : 2.5, e.clientX, e.clientY, motion ? 0 : 220);
          }
          lastTap = { t: 0, x: 0, y: 0 };
        } else if (e.type !== 'pointercancel' && onImage) {
          lastTap = { t: now, x: e.clientX, y: e.clientY };
        } else {
          lastTap = { t: 0, x: 0, y: 0 };
        }
      }
      mode = null;
      pinched = false;
    };
    /** Wheel events from a touchpad until then: a stream keeps its kind, momentum and all. */
    let padUntil = 0;
    /** Follow it now, in this frame: a pinch or a two-finger pan. */
    const direct = (t: { s: number; x: number; y: number }) => {
      halt();
      wheelTo.current = null;
      easing = false;
      moving();
      show(clamp(t.s, t.x, t.y));
      stopped();
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (statusRef.current !== 'loaded') return;
      // deltaMode read first: Firefox then keeps a mouse wheel in lines, which count as 40 px; pages as a screen.
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? innerHeight : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      // A pinch on a touchpad: Chrome sends deltaY = -100·ln(scale) of the fingers, Firefox about the same, so this
      // is their scale, applied at once about the point between them.
      if (e.ctrlKey) {
        const cur = z.current;
        const ns = Math.min(top(), Math.max(1, cur.s * Math.exp(-dy / 100)));
        const cx = innerWidth / 2;
        const cy = innerHeight / 2;
        return direct({ s: ns, x: e.clientX - cx - ((e.clientX - cx - cur.x) * ns) / cur.s, y: e.clientY - cy - ((e.clientY - cy - cur.y) * ns) / cur.s });
      }
      // Two fingers moving on a touchpad: fine steps in pixels, often sideways too. A mouse wheel's notches are
      // whole lines, or whole and large in pixels.
      const now = performance.now();
      if (e.deltaMode === 0 && (dx !== 0 || !Number.isInteger(dy) || Math.abs(dy) < 50)) padUntil = now + 400;
      if (now < padUntil) {
        padUntil = now + 400;
        const t = z.current;
        if (t.s > 1.01) direct({ s: t.s, x: t.x - dx, y: t.y - dy });
        return;
      }
      const from = wheelTo.current?.s ?? z.current.s;
      const s = Math.min(top(), Math.max(1, from * Math.exp(-dy / 300)));
      wheelTo.current = { s, px: e.clientX, py: e.clientY };
      if (reducedMotion()) {
        wheelTo.current = null;
        return zoomAt(s, e.clientX, e.clientY);
      }
      moving();
      // Already easing: it eases to the new target. A glide under way gives way to the wheel.
      if (easing && anim.current) return;
      easing = true;
      run((dt) => {
        const to = wheelTo.current;
        if (!to) return (easing = false);
        const cur = z.current.s;
        const near = Math.abs(to.s / cur - 1) < 0.002;
        zoomAt(near ? to.s : cur + (to.s - cur) * (1 - Math.exp(-dt / EASE_MS)), to.px, to.py);
        if (near) {
          wheelTo.current = null;
          easing = false;
          stopped();
        }
        return !near;
      });
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: false });
    // Safari's touchpad pinch: gesture events with the scale since the pinch began.
    let g0 = 1;
    const gStart = (e: Event) => {
      e.preventDefault();
      g0 = z.current.s;
    };
    const gChange = (e: Event) => {
      e.preventDefault();
      if (statusRef.current !== 'loaded') return;
      const ge = e as Event & { scale: number; clientX: number; clientY: number };
      const cur = z.current;
      const ns = Math.min(top(), Math.max(1, g0 * ge.scale));
      const cx = innerWidth / 2;
      const cy = innerHeight / 2;
      direct({ s: ns, x: ge.clientX - cx - ((ge.clientX - cx - cur.x) * ns) / cur.s, y: ge.clientY - cy - ((ge.clientY - cy - cur.y) * ns) / cur.s });
    };
    el.addEventListener('gesturestart', gStart);
    el.addEventListener('gesturechange', gChange);
    return () => {
      el.removeEventListener('gesturestart', gStart);
      el.removeEventListener('gesturechange', gChange);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('wheel', wheel);
      clearTimeout(still);
    };
  }, [i]);

  return (
    <div class="viewer viewer-dialog" ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label={img.name ?? 'Image'}>
      <div class="viewer-bar">
        <span class="viewer-name">
          <span>
            {img.name ?? 'Image'}
            {images.length > 1 && !choose && <small>{` ${i + 1} of ${images.length}`}</small>}
          </span>
          {img.detail ? <small class="viewer-format">{img.detail}</small> : format && format.url === img.url && <small class="viewer-format">{formatLine(format.f)}</small>}
        </span>
        <ZoomControls zoom={zoomSignal} disabled={status !== 'loaded'} onOut={() => stepZoom(1 / 1.5)} onReset={resetZoom} onIn={() => stepZoom(1.5)} />
        {!choose && status === 'loaded' && (
          <button class="icon-btn viewer-scan" onClick={scan} disabled={scanning === pic.current} aria-label="Scan QR code" title="Scan QR code">
            <Icon name="scan" size={20} />
          </button>
        )}
        <button class="icon-btn" onClick={() => save(img.url, img.name)} aria-label="Download" title={format?.url === img.url && formLabel(format.f.type) ? `Download the ${formLabel(format.f.type)} as it came` : 'Download'}>
          <Icon name="download" size={20} />
        </button>
        {forms.length > 1 && (
          <button
            class="icon-btn viewer-as"
            aria-label="Download as…"
            title="Download as…"
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              openMenu({ x: r.right, y: r.bottom }, { label: 'Download as', track: 'download as', flipY: r.top, items: [{ kind: 'label', label: 'Download as' }, ...forms.map((as) => ({ label: asLabel(as, format!.f.type), icon: 'download', track: `as ${as}`, run: () => save(img.url, img.name, as) }))] }, e.currentTarget);
            }}
          >
            <Icon name="chevronDown" size={16} />
          </button>
        )}
        <button class="icon-btn" onClick={close} aria-label="Close" title="Close">
          <Icon name="x" size={22} />
        </button>
      </div>
      {status !== 'failed' && (
        <img
          key={loadKey}
          ref={pic}
          class={`viewer-img${status === 'loading' ? ' is-loading' : ''}`}
          src={retryImageUrl(img.url, attempt)}
          alt={img.name ?? ''}
          draggable={false}
          onLoad={() => {
            statusRef.current = 'loaded';
            setLoadState({ key: loadKey, state: 'loaded' });
            layout();
            const t = z.current;
            show(clamp(t.s, t.x, t.y));
          }}
          onError={() => {
            halt();
            wheelTo.current = null;
            statusRef.current = 'failed';
            setLoadState({ key: loadKey, state: 'failed' });
          }}
        />
      )}
      {status === 'loading' && (
        <div class="viewer-state" role="status" aria-live="polite">
          <Loading label="Loading image…" />
        </div>
      )}
      {status === 'failed' && (
        <div class="viewer-error" role="alert">
          <Icon name="alert" size={28} />
          <p>Couldn't load image</p>
          <div class="viewer-error-actions">
            <button type="button" class="viewer-error-btn primary" onClick={retry}>
              Retry
            </button>
            <button type="button" class="viewer-error-btn" onClick={() => save(img.url, img.name)}>
              Download
            </button>
          </div>
        </div>
      )}
      {images.length > 1 && i > 0 && (
        <button class="viewer-nav prev" onClick={() => page(-1)} aria-label="Previous image">
          <Icon name="chevronLeft" size={22} />
        </button>
      )}
      {images.length > 1 && i < images.length - 1 && (
        <button class="viewer-nav next" onClick={() => page(1)} aria-label="Next image">
          <Icon name="chevronRight" size={22} />
        </button>
      )}
      {choose && (
        <div class="viewer-picks">
          <div class="viewer-thumbs">
            {images.map((m, k) => (
              <button class={`viewer-thumb ${k === i ? 'at' : ''}`} aria-label={`${m.name ?? 'Picture'}${m.detail ? `, ${m.detail}` : ''}${k === on ? ', shown' : ''}`} aria-current={k === i} title={m.name ?? undefined} data-track="viewer: picture" onClick={() => setI(k)}>
                <img src={m.url} alt="" draggable={false} />
                {k === on && (
                  <span class="viewer-thumb-on" aria-hidden="true">
                    <Icon name="check" size={11} />
                  </span>
                )}
              </button>
            ))}
          </div>
          {i === on ? (
            <span class="viewer-use on">
              <Icon name="check" size={16} />
              Their picture
            </span>
          ) : (
            <button class="viewer-use" disabled={saving} data-track="viewer: use picture" onClick={() => void use()}>
              Use this picture
            </button>
          )}
        </div>
      )}
    </div>
  );
}
