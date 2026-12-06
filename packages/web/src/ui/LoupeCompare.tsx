/**
 * Opt-in split preview, moveable zoom loupe, and continuous byte-budget slider rendered inside Peek
 * and phone SendScreen (docs/uploads.md "Shrinking files on the hub"). Uses the browser's own canvas
 * JPEG encoder on the local original for instant quality prediction while dragging the budget slider.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { bytes } from '../format.ts';
import { predictImageBudget } from '../transforms.ts';
import './loupe.css';

const KB = 1024;
const MB = 1024 * 1024;

export function LoupeCompare(props: {
  origUrl: string;
  hubUrl: string | null;
  origSize: number;
  maxBudget: number;
  currentBudget: number;
  isCustom: boolean;
  verifiedSize?: number;
  compact?: boolean;
  onApply: (targetBytes: number) => void;
  onAuto: () => void;
}) {
  const minBudget = Math.min(200 * KB, Math.max(64 * KB, Math.floor(props.maxBudget * 0.15)));
  const maxBudget = Math.max(minBudget + 64 * KB, props.maxBudget);
  const [budget, setBudget] = useState(() => Math.max(minBudget, Math.min(maxBudget, props.currentBudget)));
  const [splitPct, setSplitPct] = useState(50);
  const [zoom, setZoom] = useState(4);
  const [aim, setAim] = useState({ x: 0.5, y: 0.5 });
  const [origImg, setOrigImg] = useState<HTMLImageElement | null>(null);
  const [hubImg, setHubImg] = useState<HTMLImageElement | null>(null);
  const [predUrl, setPredUrl] = useState<string | null>(null);
  const [predImg, setPredImg] = useState<HTMLImageElement | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const loOrigRef = useRef<HTMLCanvasElement>(null);
  const loAfterRef = useRef<HTMLCanvasElement>(null);
  const dragMode = useRef<'split' | 'aim' | null>(null);

  useEffect(() => {
    setBudget(Math.max(minBudget, Math.min(maxBudget, props.currentBudget)));
  }, [props.currentBudget, minBudget, maxBudget]);

  useEffect(() => {
    let alive = true;
    const im = new Image();
    im.decoding = 'async';
    im.onload = () => alive && setOrigImg(im);
    im.src = props.origUrl;
    return () => {
      alive = false;
    };
  }, [props.origUrl]);

  useEffect(() => {
    if (!props.hubUrl || props.hubUrl === props.origUrl) {
      setHubImg(null);
      return;
    }
    let alive = true;
    const im = new Image();
    im.decoding = 'async';
    im.onload = () => alive && setHubImg(im);
    im.src = props.hubUrl;
    return () => {
      alive = false;
    };
  }, [props.hubUrl, props.origUrl]);

  const origW = origImg?.naturalWidth || 1600;
  const origH = origImg?.naturalHeight || 1000;
  const pred = useMemo(() => predictImageBudget(origW, origH, budget), [origW, origH, budget]);
  const showingHub = !!hubImg && !!props.verifiedSize && Math.abs(budget - props.currentBudget) < 32 * KB;

  // Generate real client-side JPEG prediction whenever budget changes (throttled via rAF).
  useEffect(() => {
    if (!origImg || showingHub) return;
    let cancelled = false;
    const raf = requestAnimationFrame(() => {
      if (cancelled) return;
      const capLong = 1440;
      const baseScale = Math.min(1, capLong / Math.max(origW, origH));
      const w = Math.max(96, Math.round(origW * baseScale * pred.scale));
      const h = Math.max(64, Math.round(origH * baseScale * pred.scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(origImg, 0, 0, w, h);
      const url = c.toDataURL('image/jpeg', Math.max(0.15, Math.min(0.95, pred.quality)));
      const im = new Image();
      im.onload = () => {
        if (!cancelled) {
          setPredUrl(url);
          setPredImg(im);
        }
      };
      im.src = url;
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [origImg, origW, origH, pred.scale, pred.quality, showingHub]);

  const afterImg = showingHub ? hubImg : predImg;
  const afterSrc = showingHub ? props.hubUrl! : (predUrl ?? props.hubUrl ?? props.origUrl);

  // Draw the side-by-side zoomed loupe canvases whenever aim, zoom, or compressed image updates.
  useEffect(() => {
    const lo = loOrigRef.current;
    const la = loAfterRef.current;
    if (!lo || !la || !origImg) return;
    const cw = origW / zoom;
    const ch = (cw * lo.height) / lo.width;
    const sx = Math.max(0, Math.min(origW - cw, aim.x * origW - cw / 2));
    const sy = Math.max(0, Math.min(origH - ch, aim.y * origH - ch / 2));
    const co = lo.getContext('2d');
    if (co) {
      co.imageSmoothingEnabled = false;
      co.clearRect(0, 0, lo.width, lo.height);
      co.drawImage(origImg, sx, sy, cw, ch, 0, 0, lo.width, lo.height);
    }
    const ca = la.getContext('2d');
    if (ca && afterImg && afterImg.naturalWidth > 0) {
      ca.imageSmoothingEnabled = false;
      ca.clearRect(0, 0, la.width, la.height);
      const kx = afterImg.naturalWidth / origW;
      const ky = afterImg.naturalHeight / origH;
      ca.drawImage(afterImg, sx * kx, sy * ky, cw * kx, ch * ky, 0, 0, la.width, la.height);
    }
  }, [origImg, afterImg, origW, origH, aim, zoom]);

  const updatePointer = (ev: PointerEvent, kind: 'split' | 'aim') => {
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nx = Math.max(0.02, Math.min(0.98, (ev.clientX - r.left) / r.width));
    const ny = Math.max(0.05, Math.min(0.95, (ev.clientY - r.top) / r.height));
    if (kind === 'split') setSplitPct(Math.round(nx * 100));
    else setAim({ x: nx, y: ny });
  };

  const snaps = [
    { label: 'Compact', bytes: 650 * KB },
    { label: 'Balanced', bytes: 2.2 * MB },
    { label: 'Sharp', bytes: 6.5 * MB },
  ].filter((s) => s.bytes >= minBudget && s.bytes < maxBudget * 0.92);

  return (
    <div class={`loupe-wrap${props.compact ? ' compact' : ''}`}>
      <div
        ref={stageRef}
        class="loupe-stage"
        onPointerDown={(e) => {
          dragMode.current = 'aim';
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          updatePointer(e, 'aim');
        }}
        onPointerMove={(e) => dragMode.current === 'aim' && updatePointer(e, 'aim')}
        onPointerUp={() => (dragMode.current = null)}
      >
        <img class="loupe-img" src={props.origUrl} alt="Original" draggable={false} />
        <div class="loupe-after" style={{ clipPath: `inset(0 0 0 ${splitPct}%)` }}>
          <img class="loupe-img" src={afterSrc} alt="Compressed preview" draggable={false} />
        </div>
        <div
          class="loupe-div"
          style={{ left: `${splitPct}%` }}
          onPointerDown={(e) => {
            e.stopPropagation();
            dragMode.current = 'split';
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            updatePointer(e, 'split');
          }}
          onPointerMove={(e) => dragMode.current === 'split' && updatePointer(e, 'split')}
          onPointerUp={() => (dragMode.current = null)}
        >
          <span class="loupe-knob" aria-hidden="true">↔</span>
        </div>
        <div class="loupe-reticle" style={{ left: `${aim.x * 100}%`, top: `${aim.y * 100}%` }} />
        <span class="loupe-tag left">Original · {bytes(props.origSize)}</span>
        <span class={`loupe-tag right${showingHub ? ' verified' : ''}`}>
          {showingHub ? `Hub output · ${bytes(props.verifiedSize!)}` : `Predicted · ~${bytes(budget)}`}
        </span>
      </div>

      <div class="loupe-panel">
        <div class="loupe-pair">
          <div class="loupe-cell">
            <canvas ref={loOrigRef} width={260} height={104} />
            <span class="loupe-cap">Original {zoom}×</span>
          </div>
          <div class="loupe-cell">
            <canvas ref={loAfterRef} width={260} height={104} />
            <span class={`loupe-cap ${showingHub ? 'verified' : 'after'}`}>
              {showingHub ? 'Hub' : 'Predicted'} {zoom}× · {pred.grade}
            </span>
          </div>
        </div>

        <div class="loupe-controls">
          <div class="loupe-slider-col">
            <div class="loupe-slider-top">
              <span>
                Target budget: <b>~{bytes(budget)}</b>
              </span>
              <span>
                {pred.width}×{pred.height} · q{Math.round(pred.quality * 100)} ({pred.grade})
              </span>
            </div>
            <input
              class="loupe-range"
              type="range"
              min={minBudget}
              max={maxBudget}
              step={Math.max(32 * KB, Math.round((maxBudget - minBudget) / 80))}
              value={budget}
              aria-label="Target file size budget"
              onInput={(e) => setBudget(Number((e.target as HTMLInputElement).value))}
            />
            <div class="loupe-ticks">
              <span>{bytes(minBudget)}</span>
              <span>{bytes(Math.round((minBudget + maxBudget) / 2))}</span>
              <span>{bytes(maxBudget)} max</span>
            </div>
          </div>

          <div class="loupe-acts">
            {[2, 4, 6].map((z) => (
              <button key={z} class={`loupe-chip${zoom === z ? ' on' : ''}`} onClick={() => setZoom(z)}>
                {z}×
              </button>
            ))}
            {snaps.map((s) => (
              <button key={s.label} class="loupe-chip" onClick={() => setBudget(s.bytes)}>
                {s.label}
              </button>
            ))}
            {props.isCustom && (
              <button class="loupe-btn" data-track="reset custom budget" onClick={props.onAuto}>
                Auto
              </button>
            )}
            <button class="loupe-btn primary" data-track="apply custom budget" onClick={() => props.onApply(budget)}>
              Apply ~{bytes(budget)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
