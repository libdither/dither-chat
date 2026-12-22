import { formatLimitMb } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import type { Attached } from '../../composerDrafts.ts';
import { bytes } from '../../format.ts';
import { netName } from '../../model.ts';
import { phone } from '../../phone.ts';
import { bunchChoicesFor, hasMessagePayloadCap, targetBytesForBunch } from '../../transforms.ts';
import { viewer } from '../../viewer.ts';
import { Icon } from '../icons.tsx';
import { Sheet } from '../Sheet.tsx';
import { UploadSize, UploadTile } from '../UploadTile.tsx';
import { displayNameOf, isAttachedVideo, splitNote, statusOf } from './fileInfo.ts';
import { TransformStrip } from './TransformBar.tsx';
import type { TransformActions } from './transforms.ts';

type PeekBox = typeof import('../Peek.tsx').Peek;
let peekBox: PeekBox | null = null;

/** `open`: a photo or video's tile clicked; the box over the chat unless the composer has its own (the phone's send screen). */
export function AttachedFiles({
  files,
  remove,
  network,
  open,
  actions,
  queuedSend,
  onCancelQueuedSend,
}: {
  files: Attached[];
  remove: (key: number) => void;
  network?: P.Network;
  open?: (f: Attached) => void;
  actions?: TransformActions;
  queuedSend?: boolean;
  onCancelQueuedSend?: () => void;
}) {
  const [peek, setPeek] = useState<number | null>(null);
  const [Peek, setBox] = useState(() => peekBox);
  const [adjustOpen, setAdjustOpen] = useState(false);
  if (!files.length) return null;

  const show =
    open ??
    ((f: Attached) => {
      setPeek(f.key);
      if (!Peek) import('../Peek.tsx').then((m) => setBox(() => (peekBox = m.Peek)), () => setPeek(null));
    });

  const nonRefused = files.filter((f) => !f.refused);
  const anyTransform = files.some((f) => f.transform);
  const bunchChoices = actions ? bunchChoicesFor(network, nonRefused.length) : [1];
  const canAdjust = !!actions && (anyTransform || (hasMessagePayloadCap(network) && nonRefused.length > 1));
  const bunches = actions?.bunches ?? 1;
  const showGroups = !!actions && bunches > 1 && nonRefused.length > 1;
  const perBunch = showGroups ? Math.ceil(nonRefused.length / bunches) : nonRefused.length;
  const split = showGroups
    ? `Goes as ${bunches} messages (${perBunch} ${perBunch === 1 ? 'file' : 'files'} per message)`
    : splitNote(files, network);

  const renderItem = (f: Attached) =>
    f.url ? (
      <AttachedMedia key={f.key} f={f} remove={() => remove(f.key)} open={() => show(f)} actions={actions} />
    ) : (
      <AttachedFile key={f.key} f={f} remove={() => remove(f.key)} actions={actions} />
    );

  const adjustBody = actions ? (
    <BunchesBody
      files={files}
      network={network}
      bunchChoices={bunchChoices}
      actions={actions}
      onClose={() => setAdjustOpen(false)}
    />
  ) : null;

  const busyCount = files.filter((f) => f.transform && (f.transform.phase === 'uploading' || f.transform.phase === 'inspecting' || f.transform.phase === 'running')).length;
  const readyCount = files.filter((f) => f.transform?.phase === 'ready' && f.transform.result?.fitsLimit).length;
  const zippedCount = files.filter((f) => f.transform?.kind === 'zip' && f.transform.phase === 'ready' && f.transform.result?.fitsLimit).length;
  const summaryText = busyCount > 0
    ? `Auto-fitting ${busyCount} ${busyCount === 1 ? 'file' : 'files'} for ${network ? netName(network) : 'limit'} (${formatLimitMb(actions?.limitBytes ?? 0)})`
    : readyCount > 0
      ? `Fitted ${readyCount} ${readyCount === 1 ? 'file' : 'files'}${zippedCount ? ` (${zippedCount} zipped)` : ''} · click any photo to compare`
      : null;

  return (
    <div class="composer-files">
      <div class="composer-files-row">
        {showGroups ? (
          <>
            {Array.from({ length: bunches }, (_, b) => {
              const slice = nonRefused.slice(b * perBunch, (b + 1) * perBunch);
              if (!slice.length) return null;
              const tot = slice.reduce((acc, x) => acc + (x.transform?.result?.size ?? x.transform?.targetBytes ?? x.file.size), 0);
              return (
                <div key={b} class="tx-bunch-group">
                  <div class="tx-bunch-head">
                    <b>Msg {b + 1}</b>
                    <span>~{bytes(tot)}</span>
                  </div>
                  <div class="tx-bunch-tiles">{slice.map(renderItem)}</div>
                </div>
              );
            })}
            {files.filter((f) => f.refused).map(renderItem)}
          </>
        ) : (
          files.map(renderItem)
        )}
      </div>

      {adjustOpen && adjustBody && (
        phone.value ? (
          <Sheet onClose={() => setAdjustOpen(false)} label="Bunches & quality">
            {adjustBody}
          </Sheet>
        ) : (
          <div class="tx-adjust">{adjustBody}</div>
        )
      )}

      {queuedSend && (
        <div class="tx-queued-bar" role="status">
          <span>Sending automatically once files finish fitting…</span>
          {onCancelQueuedSend && (
            <button class="tx-chip" data-track="cancel queued send" onClick={onCancelQueuedSend}>
              Cancel
            </button>
          )}
        </div>
      )}

      {(split || canAdjust || summaryText) && (
        <div class="tx-status-line">
          <span class="tx-status-text">{summaryText ?? split}</span>
          {canAdjust && (
            <button
              class={`tx-adjust-btn${adjustOpen ? ' on' : ''}`}
              data-track="bunches and quality"
              onClick={() => setAdjustOpen(!adjustOpen)}
            >
              {adjustOpen ? 'Done' : 'Bunches & quality'} <Icon name={adjustOpen ? 'chevronUp' : 'chevronDown'} size={11} />
            </button>
          )}
        </div>
      )}

      {peek !== null && Peek && <Peek files={files} start={peek} remove={remove} actions={actions} onClose={() => setPeek(null)} />}
    </div>
  );
}

function BunchesBody({
  files,
  network,
  bunchChoices,
  actions,
  onClose,
}: {
  files: Attached[];
  network?: P.Network;
  bunchChoices: number[];
  actions: TransformActions;
  onClose: () => void;
}) {
  const count = files.filter((f) => !f.refused).length;
  const hasMsgCap = hasMessagePayloadCap(network);
  return (
    <div class="tx-adjust-inner">
      <div class="tx-adjust-head">
        <b>{bunchChoices.length > 1 ? `Spread ${count} files across messages` : 'Batch quality'}</b>
        <button class="tx-chip" onClick={onClose}>
          Hide
        </button>
      </div>
      {bunchChoices.length > 1 && (
        <div class="tx-bunch-choices">
          {bunchChoices.map((n) => {
            const per = Math.ceil(count / n);
            const ea = targetBytesForBunch(network, actions.limitBytes, count, n, actions.batchScale);
            return (
              <button
                key={n}
                class={`tx-bunch-btn${actions.bunches === n ? ' on' : ''}`}
                data-track="pick bunch count"
                onClick={() => actions.setBunches(n)}
              >
                <strong>{n === 1 ? '1 message' : n === count ? `${n} messages (1 each)` : `${n} messages (${per} each)`}</strong>
                <span>{hasMsgCap ? `~${formatLimitMb(ea)}/file` : `${per} ${per === 1 ? 'file' : 'files'}/msg`}</span>
              </button>
            );
          })}
        </div>
      )}
      <div class="tx-quick-row">
        <span>Target size:</span>
        {[
          { label: 'Max (auto)', scale: 1 },
          { label: 'Medium (~50%)', scale: 0.5 },
          { label: 'Small (fast)', scale: 0.22 },
        ].map((opt) => (
          <button
            key={opt.label}
            class={`tx-chip${Math.abs(actions.batchScale - opt.scale) < 0.05 ? ' on' : ''}`}
            data-track="pick batch scale"
            onClick={() => actions.setBatchScale(opt.scale)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function AttachedFile({ f, remove, actions }: { f: Attached; remove: () => void; actions?: TransformActions }) {
  const { status, why, pct } = statusOf(f);
  const name = displayNameOf(f);
  return (
    <div class={`composer-file ${status}`} data-status={status} title={why ? `${name}: ${why}` : name}>
      <Thumb f={f} />
      <div class="composer-file-text">
        <span class="composer-file-name">{name}</span>
        {f.transform ? (
          <TransformStrip f={f} actions={actions} tile={false} />
        ) : why ? (
          <span class="composer-file-why" role="alert">
            {why}
          </span>
        ) : f.job && status !== 'refused' ? (
          <span class="composer-file-size" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <UploadSize job={f.job} />
          </span>
        ) : (
          <span class="composer-file-size">{bytes(f.file.size)}</span>
        )}
      </div>
      {status === 'failed' && !f.transform && (
        <button class="btn ghost small" onClick={() => f.job!.retry()}>
          Retry
        </button>
      )}
      <button class="icon-btn small" onClick={remove} title={status === 'uploading' ? 'Cancel the upload' : 'Remove'} aria-label={status === 'uploading' ? `Cancel uploading ${name}` : `Remove ${name}`}>
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

/** A photo attached, full screen in the picture viewer to pinch and zoom, with the other photos attached (the phone's send screen). */
export function inspect(files: Attached[], f: Attached) {
  if (!f.url) return;
  const photos = files.filter((x) => x.url && !isAttachedVideo(x));
  viewer.value = { images: photos.map((x) => ({ url: x.url!, name: displayNameOf(x) || null })), index: Math.max(0, photos.indexOf(f)) };
}

/** A photo or video attached: a tile at its own shape that opens it large, its name and size showing on a hover. */
function AttachedMedia({ f, remove, open, actions }: { f: Attached; remove: () => void; open: () => void; actions?: TransformActions }) {
  const { status, why, pct } = statusOf(f);
  const name = displayNameOf(f);
  const video = isAttachedVideo(f);
  const sizeLabel = f.transform?.result ? `${bytes(f.transform.result.size)} (from ${bytes(f.file.size)})` : bytes(f.file.size);
  return (
    <div class={`composer-media ${status}`} data-status={status}>
      <button class="composer-media-open" data-track="look at attached" onClick={open} title={why ? `${name}: ${why}` : `${name}, ${sizeLabel}`} aria-label={`Look at ${name}`}>
        <UploadTile job={f.refused || f.transform ? undefined : f.job} url={f.url} video={video}>
          {video ? (
            <span class="composer-media-play" aria-hidden="true">
              <Icon name="play" size={14} />
            </span>
          ) : null}
        </UploadTile>
        <span class="composer-media-cap" aria-hidden="true">
          <span>{name}</span>
          <small>{f.transform?.result ? bytes(f.transform.result.size) : bytes(f.file.size)}</small>
        </span>
      </button>
      {f.transform ? (
        <TransformStrip f={f} actions={actions} tile={true} />
      ) : why ? (
        <span class="composer-media-why" role="alert">
          {why}
          {status === 'failed' && (
            <button class="btn small" onClick={() => f.job!.retry()}>
              Retry
            </button>
          )}
        </span>
      ) : (
        (status === 'uploading' || status === 'packing') && <span class="up-sr" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} />
      )}
      <button class="composer-media-remove" data-track="remove" onClick={remove} title={status === 'uploading' || status === 'packing' ? 'Cancel the upload' : 'Remove'} aria-label={status === 'uploading' || status === 'packing' ? `Cancel uploading ${name}` : `Remove ${name}`}>
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

/** A photo or a video's first frame where there is one, else the file's icon. */
export function Thumb({ f, size = 22 }: { f: Attached; size?: number }) {
  if (!f.url) return <Icon name="file" size={size} />;
  return isAttachedVideo(f) ? <video src={f.url} muted playsInline preload="metadata" aria-hidden="true" /> : <img src={f.url} alt="" />;
}
