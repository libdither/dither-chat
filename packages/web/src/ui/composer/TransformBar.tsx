import { formatLimitMb } from '@dither-chat/protocol';
import { createPortal } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Attached } from '../../composerDrafts.ts';
import { bytes } from '../../format.ts';
import { phone } from '../../phone.ts';
import { transformJobs } from '../../transforms.ts';
import { Icon } from '../icons.tsx';
import { Sheet } from '../Sheet.tsx';
import { displayNameOf } from './fileInfo.ts';
import type { TransformActions } from './transforms.ts';

function TransformOptionsPopover({
  f,
  anchor,
  actions,
  onClose,
}: {
  f: Attached;
  anchor: DOMRect;
  actions: TransformActions;
  onClose: () => void;
}) {
  const tx = f.transform!;
  const opts = tx.options?.options ?? [];
  const popRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (phone.value) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  const content = (
    <div class="tx-pop-body">
      <div class="tx-pop-head">
        <b title={f.file.name}>{f.file.name || 'file'}</b>
        <small>
          {bytes(f.file.size)} · target {formatLimitMb(tx.targetBytes)}
        </small>
      </div>
      <div class="tx-opt-list">
        {opts.map((opt) => {
          const active = tx.phase === 'ready' && tx.optionId === opt.id;
          return (
            <button
              key={opt.id}
              class={`tx-opt${active ? ' active' : ''}`}
              data-track="pick shrink option"
              onClick={() => {
                onClose();
                if (!active) actions.runTransform(f.key, opt.id);
              }}
            >
              <span class="tx-opt-top">
                <span class="tx-opt-label">
                  {active && <Icon name="check" size={12} />}
                  {opt.label}
                  {opt.recommended && !active && <span class="tx-opt-rec">Recommended</span>}
                </span>
                <span class="tx-opt-est">~{bytes(opt.estimatedBytes)}</span>
              </span>
              <span class="tx-opt-note">{opt.detail}</span>
              {opt.warning && <span class="tx-opt-warn">{opt.warning}</span>}
            </button>
          );
        })}
      </div>
      {tx.phase === 'ready' && (
        <button
          class="tx-revert"
          data-track="revert shrink"
          onClick={() => {
            onClose();
            actions.revertTransform(f.key);
          }}
        >
          Revert to original ({bytes(f.file.size)})
        </button>
      )}
    </div>
  );

  if (phone.value) {
    return (
      <Sheet onClose={onClose} label="Shrink options">
        {content}
      </Sheet>
    );
  }

  const width = 312;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left));
  const bottom = Math.max(8, window.innerHeight - anchor.top + 6);
  return createPortal(
    <div ref={popRef} class="tx-pop" role="dialog" aria-label="Shrink options" style={{ left: `${left}px`, bottom: `${bottom}px`, width: `${width}px` }}>
      {content}
    </div>,
    document.body,
  );
}

function transformProgress(tx: NonNullable<Attached['transform']>) {
  const live = tx.jobId ? transformJobs.value.get(tx.jobId) : null;
  const rec = tx.options?.options.find((o) => o.recommended) ?? tx.options?.options[0];
  const hasOpts = !!tx.options?.options.length;
  const pct = live && typeof live.progress === 'number' ? Math.round(live.progress * 100) : null;
  const uploadPct = tx.origJob ? Math.min(100, Math.floor((tx.origJob.progress.value.sent / (tx.origJob.size || 1)) * 100)) : 0;
  return { rec, hasOpts, pct, uploadPct };
}

/** Shared transform bar rendered in Peek and phone SendScreen. */
export function TransformBar({ f, actions }: { f: Attached; actions?: TransformActions }) {
  const tx = f.transform;
  const [popAnchor, setPopAnchor] = useState<DOMRect | null>(null);
  if (!tx || !actions) return null;
  const { rec, hasOpts, pct, uploadPct } = transformProgress(tx);
  const renamed = tx.result && tx.result.name !== f.file.name;
  const tone =
    tx.phase === 'ready' && tx.result?.fitsLimit
      ? 'ready'
      : tx.phase === 'unfit' || tx.phase === 'error' || (tx.phase === 'ready' && !tx.result?.fitsLimit)
        ? 'danger'
        : tx.phase === 'running'
          ? 'running'
          : 'warn';

  return (
    <div class={`tx-bar ${tone}`} data-tx-phase={tx.phase}>
      <div class="tx-bar-info">
        <Icon name={tone === 'ready' ? 'check' : tone === 'danger' ? 'alert' : 'shrink'} size={14} />
        {tx.phase === 'probe' && <span>Checking file…</span>}
        {tx.phase === 'confirm' && (
          <span>
            <b>{bytes(f.file.size)}</b> · {tx.localSummary ?? `Over ${formatLimitMb(tx.targetBytes)}`}
          </span>
        )}
        {tx.phase === 'uploading' && (
          <span>
            {tx.origJob?.progress.value.status === 'failed'
              ? `Upload failed: ${tx.origJob.progress.value.error}`
              : `Uploading (${uploadPct}%) to fit ${formatLimitMb(tx.targetBytes)}…`}
          </span>
        )}
        {tx.phase === 'inspecting' && <span>Preparing for {formatLimitMb(tx.targetBytes)}…</span>}
        {tx.phase === 'options' && (
          <span>
            Over {formatLimitMb(tx.targetBytes)} ({bytes(f.file.size)})
            {rec ? ` · ${rec.label} (~${bytes(rec.estimatedBytes)})` : ''}
          </span>
        )}
        {tx.phase === 'running' && <span>{tx.kind === 'zip' ? 'Zipping' : 'Fitting'}{pct !== null ? ` ${pct}%` : '…'}</span>}
        {tx.phase === 'ready' && tx.result && (
          <span>
            <b>{tx.result.fitsLimit ? (tx.customBudget ? 'Custom budget' : 'Previewing fitted copy') : 'Still over limit'}</b> · {bytes(f.file.size)} → {bytes(tx.result.size)}
            {tx.result.width && tx.result.height ? ` · ${tx.result.width}×${tx.result.height}` : ''}
            {renamed ? ` · ${tx.result.name}` : ''}
          </span>
        )}
        {(tx.phase === 'unfit' || tx.phase === 'error') && <span>{tx.error || `Cannot fit in ${formatLimitMb(tx.targetBytes)}`}</span>}
      </div>
      <div class="tx-bar-acts">
        {tx.phase === 'confirm' && (
          <button class="tx-btn primary" data-track="upload and shrink" onClick={() => actions.uploadAndShrink(f.key)}>
            Upload &amp; fit
          </button>
        )}
        {tx.phase === 'uploading' && tx.origJob?.progress.value.status === 'failed' && (
          <button class="tx-btn primary" onClick={() => actions.retryTransform(f.key)}>
            Retry
          </button>
        )}
        {tx.phase === 'options' && rec && (
          <button class="tx-btn primary" data-track="shrink recommended" onClick={() => actions.runTransform(f.key, rec.id)}>
            Fit (~{bytes(rec.estimatedBytes)})
          </button>
        )}
        {tx.phase === 'running' && (
          <button class="tx-btn" data-track="cancel shrink" onClick={() => actions.cancelTransform(f.key)}>
            Cancel
          </button>
        )}
        {(tx.phase === 'options' || tx.phase === 'ready') && hasOpts && (
          <button
            class="tx-btn"
            data-track="change shrink option"
            onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
          >
            Presets <Icon name="chevronDown" size={11} />
          </button>
        )}
        {tx.phase === 'error' && (
          <button class="tx-btn primary" data-track="retry shrink" onClick={() => actions.retryTransform(f.key)}>
            Retry
          </button>
        )}
      </div>
      {popAnchor && <TransformOptionsPopover f={f} anchor={popAnchor} actions={actions} onClose={() => setPopAnchor(null)} />}
    </div>
  );
}

/** Calm, compact overlay/inline transform strip on composer tiles and file rows. */
export function TransformStrip({ f, actions, tile }: { f: Attached; actions?: TransformActions; tile: boolean }) {
  const tx = f.transform!;
  const [popAnchor, setPopAnchor] = useState<DOMRect | null>(null);
  const { rec, hasOpts, pct, uploadPct } = transformProgress(tx);
  const uploadFailed = tx.phase === 'uploading' && tx.origJob?.progress.value.status === 'failed';
  const tone =
    tx.phase === 'ready' && tx.result?.fitsLimit
      ? tx.customBudget
        ? 'running'
        : 'ready'
      : tx.phase === 'unfit' || tx.phase === 'error' || uploadFailed || (tx.phase === 'ready' && !tx.result?.fitsLimit)
        ? 'danger'
        : tx.phase === 'running' || tx.phase === 'uploading' || tx.phase === 'inspecting'
          ? 'running'
          : 'warn';

  const stop = (e: Event) => e.stopPropagation();

  return (
    <div class={`${tile ? 'tx-overlay' : 'tx-inline'} ${tone}`} data-tx-phase={tx.phase} onClick={stop}>
      {tx.phase === 'probe' && <span class="tx-label">Checking…</span>}
      {tx.phase === 'confirm' && (
        <>
          <span class="tx-label" title={`${bytes(f.file.size)} · ${tx.localSummary ?? ''}`}>
            {tx.localSummary ?? `Over ${formatLimitMb(tx.targetBytes)}`}
          </span>
          {actions && (
            <button class="tx-btn primary" data-track="upload and shrink" onClick={() => actions.uploadAndShrink(f.key)}>
              Upload &amp; fit
            </button>
          )}
        </>
      )}
      {tx.phase === 'uploading' && (
        <>
          <span class="tx-label">{uploadFailed ? 'Upload failed' : `Uploading ${uploadPct}%`}</span>
          {uploadFailed && actions && (
            <button class="tx-btn primary" onClick={() => actions.retryTransform(f.key)}>
              Retry
            </button>
          )}
        </>
      )}
      {tx.phase === 'inspecting' && <span class="tx-label">{tx.kind === 'zip' ? 'Trying zip…' : 'Auto-fitting…'}</span>}
      {tx.phase === 'options' && (
        <>
          {actions && rec && (
            <button
              class="tx-btn primary"
              data-track="shrink recommended"
              title={`${rec.label} — ${rec.detail}`}
              onClick={() => actions.runTransform(f.key, rec.id)}
            >
              <Icon name="shrink" size={11} /> Fit ~{bytes(rec.estimatedBytes)}
            </button>
          )}
          {actions && hasOpts && (
            <button
              class="tx-btn"
              data-track="shrink options"
              aria-label="Shrink options"
              title="Choose shrink option"
              onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
            >
              <Icon name="chevronDown" size={11} />
            </button>
          )}
        </>
      )}
      {tx.phase === 'running' && (
        <>
          <span class="tx-label">{tx.kind === 'zip' ? 'Zipping' : 'Fitting'}{pct !== null ? ` ${pct}%` : '…'}</span>
          {actions && (
            <button class="tx-btn" data-track="cancel shrink" onClick={() => actions.cancelTransform(f.key)}>
              Cancel
            </button>
          )}
          {pct !== null && (
            <span class="tx-prog" role="progressbar" aria-label={`Fitting ${displayNameOf(f)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <span style={{ width: `${pct}%` }} />
            </span>
          )}
        </>
      )}
      {tx.phase === 'ready' && tx.result && (
        <>
          <span class="tx-label" title={`${bytes(f.file.size)} → ${bytes(tx.result.size)}${tx.result.name !== f.file.name ? ` (${tx.result.name})` : ''}`}>
            {tx.result.fitsLimit
              ? tile
                ? `${tx.customBudget ? 'Custom' : '✓'} ${bytes(tx.result.size)}`
                : `${tx.kind === 'zip' ? 'Zipped · ' : ''}${bytes(f.file.size)} → ${bytes(tx.result.size)}`
              : tx.error ?? `Still ${bytes(tx.result.size)}`}
          </span>
          {!tile && actions && hasOpts && tx.kind !== 'zip' && (
            <button
              class="tx-btn"
              data-track="change shrink option"
              onClick={(e) => setPopAnchor((e.currentTarget as HTMLElement).getBoundingClientRect())}
            >
              Change
            </button>
          )}
        </>
      )}
      {tx.phase === 'unfit' && (
        <span class="tx-label" role="alert" title={tx.error}>
          {tx.error || `Too large for ${formatLimitMb(tx.targetBytes)}`}
        </span>
      )}
      {tx.phase === 'error' && (
        <>
          <span class="tx-label" role="alert" title={tx.error}>
            {tx.error || 'Shrink failed'}
          </span>
          {actions && (
            <button class="tx-btn primary" data-track="retry shrink" onClick={() => actions.retryTransform(f.key)}>
              Retry
            </button>
          )}
        </>
      )}
      {popAnchor && actions && <TransformOptionsPopover f={f} anchor={popAnchor} actions={actions} onClose={() => setPopAnchor(null)} />}
    </div>
  );
}
