/**
 * Attaching on a phone, as Signal does it (docs/uploads.md, "On a phone"): the camera button in the box (and the
 * panel's camera tile) opens a full-screen camera; and photos and videos, picked or taken, open a send screen with
 * them large, a strip of thumbnails, and a caption that is the message's text. The composer's + opens the panel in
 * the keyboard's place (ui/panel/), with the phone's own gallery and files. The files are the composer's own
 * (ComposerFiles.tsx): each starts uploading as it is attached, so send is quick.
 */
import type * as P from '@dither-chat/protocol';
import { createPortal, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { baseType, clockOf, HOLD_MS, nextCamera, photoName, recorderType, videoName, type Cam } from '../camera.ts';
import { bytes } from '../format.ts';
import { useLayer } from '../phone.ts';
import { isJpegFile } from '../upload.ts';
import { viewer } from '../viewer.ts';
import { displayNameOf, inspect, isAttachedVideo, splitNote, statusOf, Thumb, TransformBar, type Attached, type TransformActions } from './ComposerFiles.tsx';
import { useGrow } from './grow.ts';
import { Icon } from './icons.tsx';

type LoupeMod = typeof import('./LoupeCompare.tsx').LoupeCompare;
let loupeMod: LoupeMod | null = null;

// ------------------------------------------------------------------ the camera

/**
 * The rear camera first, full screen: tap the shutter for a photo, hold it for a video, flip, torch where the camera
 * has one, the gallery instead, close. Where the browser has no camera API, or it is refused, `onFallback` asks the system's camera
 * through a file input instead: at once while the tap that opened this still counts as one, else from a button.
 */
export function CameraView({ onShot, onFallback, onGallery, onClose }: { onShot: (f: File) => void; onFallback: () => void; onGallery: () => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [deviceId, setDeviceId] = useState<string | undefined>();
  const [cams, setCams] = useState<Cam[]>([]);
  const [torch, setTorch] = useState<boolean | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [recordingAt, setRecordingAt] = useState<number | null>(null);
  const [, tick] = useState(0);
  const [flash, setFlash] = useState(0);
  const [recordAs] = useState(() => (typeof MediaRecorder !== 'undefined' ? recorderType((t) => MediaRecorder.isTypeSupported(t)) : undefined));
  const recorder = useRef<MediaRecorder | null>(null);
  const press = useRef({ down: false, held: false, timer: 0 as ReturnType<typeof setTimeout> | 0 });
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    recorder.current?.stop();
    onClose();
  };
  useLayer(close);
  useLayoutEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), close());
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  useEffect(() => {
    let live = true;
    let got: MediaStream | null = null;
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    navigator.mediaDevices
      .getUserMedia({ audio: false, video: deviceId ? { deviceId: { exact: deviceId }, ...size } : { facingMode: { ideal: 'environment' }, ...size } })
      .then(async (s) => {
        if (!live) return s.getTracks().forEach((t) => t.stop());
        got = s;
        setStream(s);
        const track = s.getVideoTracks()[0];
        const caps: any = track?.getCapabilities?.() ?? {};
        setTorch(caps.torch ? false : null);
        const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        if (live) setCams(devs.map((d) => ({ id: d.deviceId, facing: ((d as any).getCapabilities?.().facingMode as string[] | undefined) ?? [] })));
      })
      .catch((e: DOMException) => {
        if (!live) return;
        // Still within the tap that opened the camera: the system's camera can open from it.
        if ((navigator as any).userActivation?.isActive) {
          closed.current = true;
          onFallback();
          return onClose();
        }
        setFailed(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'The camera is not allowed here.' : e?.name === 'NotReadableError' ? 'Another app is using the camera.' : 'No camera could be opened.');
      });
    return () => {
      live = false;
      got?.getTracks().forEach((t) => t.stop());
    };
  }, [deviceId]);
  useLayoutEffect(() => {
    if (video.current && stream) video.current.srcObject = stream;
  }, [stream]);
  useEffect(() => {
    if (recordingAt === null) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [recordingAt]);

  const track = stream?.getVideoTracks()[0];
  const settings: MediaTrackSettings = track?.getSettings?.() ?? {};
  const mirrored = settings.facingMode === 'user';
  const next = nextCamera(cams, settings.deviceId);

  const shoot = () => {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d')!.drawImage(v, 0, 0);
    setFlash((n) => n + 1);
    c.toBlob((b) => b && !closed.current && onShot(new File([b], photoName(new Date()), { type: 'image/jpeg' })), 'image/jpeg', 0.9);
  };
  /** Held: a video, with sound where the microphone is allowed, until the finger lifts. */
  const record = async () => {
    const type = recordAs;
    if (!type || !stream) return;
    let mic: MediaStream | null = null;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {}
    if (!press.current.down || closed.current) return mic?.getTracks().forEach((t) => t.stop());
    const rec = new MediaRecorder(new MediaStream([...stream.getVideoTracks(), ...(mic?.getAudioTracks() ?? [])]), { mimeType: type, videoBitsPerSecond: 2_500_000 });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      mic?.getTracks().forEach((t) => t.stop());
      recorder.current = null;
      setRecordingAt(null);
      if (!closed.current && chunks.length) onShot(new File([new Blob(chunks, { type: baseType(type) })], videoName(new Date(), type), { type: baseType(type) }));
    };
    rec.start(250);
    recorder.current = rec;
    setRecordingAt(Date.now());
  };
  const down = (e: PointerEvent) => {
    // Without a recorder a hold is a tap: a photo.
    if (e.button || !recordAs) return;
    press.current = {
      down: true,
      held: false,
      timer: setTimeout(() => {
        press.current.held = true;
        void record();
      }, HOLD_MS),
    };
  };
  const up = () => {
    press.current.down = false;
    if (press.current.timer) clearTimeout(press.current.timer);
    press.current.timer = 0;
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  return createPortal(
    <div class="cam" role="dialog" aria-modal="true" aria-label="Camera" data-track-area="camera">
      <video ref={video} class={`cam-video ${mirrored ? 'mirrored' : ''}`} autoplay muted playsInline />
      {flash > 0 && <div key={flash} class="cam-flash" aria-hidden="true" />}
      <div class="cam-top">
        <button class="cam-btn" data-track="close" onClick={close} aria-label="Close the camera">
          <Icon name="x" size={24} />
        </button>
        {recordingAt !== null && (
          <span class="cam-rec" role="status">
            <span class="cam-rec-dot" /> {clockOf(Date.now() - recordingAt)}
          </span>
        )}
        {torch !== null && (
          <button
            class={`cam-btn ${torch ? 'on' : ''}`}
            data-track="torch"
            aria-pressed={torch}
            aria-label={torch ? 'Turn the torch off' : 'Turn the torch on'}
            onClick={() => {
              const on = !torch;
              track?.applyConstraints({ advanced: [{ torch: on } as any] }).then(() => setTorch(on), () => setTorch(null));
            }}
          >
            <Icon name={torch ? 'zap' : 'zapOff'} size={22} />
          </button>
        )}
      </div>
      {failed && (
        <div class="cam-failed" role="alert">
          <p>{failed}</p>
          <button
            class="btn"
            data-track="system camera"
            onClick={() => {
              closed.current = true;
              onFallback();
              onClose();
            }}
          >
            <Icon name="camera" size={16} /> Use the phone's camera app
          </button>
        </div>
      )}
      <div class="cam-bottom">
        <span class="cam-hint">{stream && !failed ? (recordingAt !== null ? 'Let go to stop' : recordAs ? 'Tap for a photo, hold for a video' : 'Tap for a photo') : ''}</span>
        <div class="cam-controls">
          {/* As in Signal: the gallery beside the shutter. */}
          <button
            class="cam-btn cam-side"
            data-track="photos"
            aria-label="Pick photos or videos instead"
            disabled={recordingAt !== null}
            onClick={() => {
              closed.current = true;
              onGallery();
              onClose();
            }}
          >
            <Icon name="image" size={22} />
          </button>
          <button
            class={`cam-shutter ${recordingAt !== null ? 'recording' : ''}`}
            data-track="shutter"
            aria-label={recordAs ? 'Take a photo (hold for a video)' : 'Take a photo'}
            disabled={!stream}
            onPointerDown={down}
            onPointerUp={up}
            onPointerCancel={up}
            onPointerLeave={up}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => {
              // A hold made a video (or tried to): no photo as well.
              if (press.current.held) return void (press.current.held = false);
              shoot();
            }}
          />
          {next ? (
            <button class="cam-btn cam-side" data-track="flip" aria-label="Switch camera" disabled={recordingAt !== null} onClick={() => setDeviceId(next)}>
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

// ------------------------------------------------------------------ the send screen

/**
 * Photos and videos large before they go: a strip of thumbnails when there are several, each with a remove; a
 * caption, which is the message's text; send; and × back to the composer with everything still attached.
 */
export function SendScreen(props: {
  files: Attached[];
  remove: (key: number) => void;
  text: string;
  onText: (v: string) => void;
  canSend: boolean;
  sendTitle?: string;
  onSend: () => void;
  onAddMore: () => void;
  onClose: () => void;
  enterSends: () => boolean;
  /** Beside the caption: the view-once switch, where the network has it. */
  extra?: ComponentChildren;
  /** For saying when they go as several messages. */
  network?: P.Network;
  /** The key of the one to show first (its tile tapped in the composer's row); else the first. */
  start?: number;
  /** Hub-side shrink actions for oversized attachments. */
  actions?: TransformActions;
  /** Toggle EXIF stripping for one JPEG attachment before sending. */
  onStripExif?: (key: number, strip: boolean) => void;
  /** Jump back to the camera to take another photo/video into this batch. */
  onAddCamera?: () => void;
}) {
  const { files, remove, text, onText, onSend, onClose } = props;
  const [at, setAt] = useState(() => Math.max(0, files.findIndex((f) => f.key === props.start)));
  const [compare, setCompare] = useState(false);
  const [Loupe, setLoupe] = useState(() => loupeMod);
  const toggleCompare = () => {
    const next = !compare;
    setCompare(next);
    if (next && !Loupe) import('./LoupeCompare.tsx').then((m) => setLoupe(() => (loupeMod = m.LoupeCompare)), () => setCompare(false));
  };
  const caption = useRef<HTMLTextAreaElement>(null);
  useLayer(onClose);
  useGrow(caption, text);
  useLayoutEffect(() => {
    // The picture viewer over it, opened from the photo, closes first.
    const k = (e: KeyboardEvent) => e.key === 'Escape' && !viewer.peek() && (e.preventDefault(), onClose());
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  // The last one removed: back to the composer, as Signal does.
  useEffect(() => {
    if (!files.length) onClose();
  }, [files.length]);
  const i = Math.min(at, files.length - 1);
  const cur = files[i];
  if (!cur) return null;
  const { status, why, pct } = statusOf(cur);
  const name = displayNameOf(cur);
  const isVideo = isAttachedVideo(cur);
  const canToggleExif = !isVideo && !cur.transform && !cur.refused && isJpegFile(cur.file) && !!props.onStripExif;
  const canCompare = !isVideo && !!cur.localUrl && !!props.actions && (!!cur.transform || cur.file.size > 250 * 1024);
  // The picture viewer lives in the app, under this portal: while it is open from the photo, this steps aside.
  return createPortal(
    <div class={`send-screen ${viewer.value ? 'under-viewer' : ''}`} role="dialog" aria-modal="true" aria-label="Send photos and videos" data-track-area="send screen">
      <div class="ss-bar">
        <button class="icon-btn" data-track="back" onClick={onClose} aria-label="Back to the message">
          <Icon name="x" size={22} />
        </button>
        <span class="ss-title">{files.length > 1 ? `${i + 1} of ${files.length}` : name}</span>
        {canToggleExif && (
          <button
            class={`btn ${cur.stripExif ? '' : 'ghost'} small`}
            data-track="exif"
            aria-pressed={!!cur.stripExif}
            title={cur.stripExif ? 'Metadata (EXIF) will be stripped on send — tap to keep it' : 'Original metadata (EXIF) will be kept on send — tap to strip it'}
            onClick={() => props.onStripExif!(cur.key, !cur.stripExif)}
          >
            {cur.stripExif ? 'EXIF off' : 'Keep EXIF'}
          </button>
        )}
        {canCompare && (
          <button class={`btn ${compare ? '' : 'ghost'} small`} data-track="compare quality" onClick={toggleCompare}>
            <Icon name="search" size={14} /> {compare ? 'Preview' : 'Loupe'}
          </button>
        )}
      </div>
      <div class="ss-stage">
        {compare && canCompare && Loupe ? (
          <Loupe
            compact
            origUrl={cur.localUrl!}
            hubUrl={cur.url}
            origSize={cur.file.size}
            maxBudget={Math.min(cur.file.size, props.actions!.limitBytes || cur.file.size)}
            currentBudget={cur.transform?.customBudget ?? cur.transform?.targetBytes ?? Math.min(cur.file.size, props.actions!.limitBytes || cur.file.size)}
            isCustom={cur.transform?.customBudget != null}
            verifiedSize={cur.transform?.result?.size}
            onApply={(b) => {
              props.actions!.setCustomBudget(cur.key, b);
              setCompare(false);
            }}
            onAuto={() => {
              props.actions!.setCustomBudget(cur.key, null);
              setCompare(false);
            }}
          />
        ) : cur.url ? isVideo ? <video key={`${cur.key}:${cur.url}`} class="ss-media" src={cur.url} controls playsInline /> : (
          // A tap on the photo opens it in the picture viewer, to pinch and look closer.
          <button class="ss-zoom" data-track="look closer" onClick={() => inspect(files, cur)} aria-label={`Look closer at ${name}`}>
            <img key={`${cur.key}:${cur.url}`} class="ss-media" src={cur.url} alt={name} />
          </button>
        ) : (
          <div class="ss-file">
            <Icon name="file" size={48} />
            <span>{name}</span>
            <small>{bytes(cur.transform?.result?.size ?? cur.file.size)}</small>
          </div>
        )}
        {!compare && (cur.transform ? (
          <TransformBar f={cur} actions={props.actions} />
        ) : why && (
          <div class="ss-why" role="alert">
            {why}
            {status === 'failed' && (
              <button class="btn small" onClick={() => cur.job!.retry()}>
                Retry
              </button>
            )}
          </div>
        ))}
      </div>
      <div class="ss-foot">
        <div class="ss-strip">
          {files.length > 1 &&
            files.map((f, k) => (
              <StripThumb
                key={f.key}
                f={f}
                on={k === i}
                pick={() => {
                  setAt(k);
                  setCompare(false);
                }}
                remove={() => remove(f.key)}
              />
            ))}
          <button class="ss-add" data-track="add more" onClick={props.onAddMore} aria-label="Add photos or videos">
            <Icon name="plus" size={20} />
          </button>
          {props.onAddCamera && (
            <button class="ss-add" data-track="take more" onClick={props.onAddCamera} aria-label="Take another photo or video">
              <Icon name="camera" size={20} />
            </button>
          )}
          {status === 'uploading' && files.length === 1 && (
            <span class="upload-bar ss-one-bar" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <span style={{ width: `${pct}%` }} />
            </span>
          )}
        </div>
        {props.extra}
        {(() => {
          const split = splitNote(files, props.network);
          return split && <div class="ss-split">{split}</div>;
        })()}
        <div class="ss-compose">
          <div class="ss-caption">
            <textarea
              ref={caption}
              rows={1}
              value={text}
              data-track="caption"
              placeholder="Add a message"
              onInput={(e) => onText((e.target as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && props.enterSends()) {
                  e.preventDefault();
                  if (props.canSend) onSend();
                }
              }}
            />
          </div>
          <button class="send-btn" data-track="send" disabled={!props.canSend} onClick={onSend} aria-label="Send" title={props.sendTitle}>
            <Icon name="send" size={18} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function StripThumb({ f, on, pick, remove }: { f: Attached; on: boolean; pick: () => void; remove: () => void }) {
  const { status, pct } = statusOf(f);
  const name = displayNameOf(f);
  return (
    <div class={`ss-thumb ${on ? 'on' : ''} ${status}`} data-status={status}>
      <button class="ss-pick" data-track="thumbnail" onClick={pick} aria-label={`Show ${name}`} aria-current={on}>
        <Thumb f={f} size={20} />
        {isAttachedVideo(f) && <Icon name="play" size={12} class="ss-video-mark" />}
      </button>
      <button class="ss-remove" data-track="remove" onClick={remove} aria-label={status === 'uploading' ? `Cancel uploading ${name}` : `Remove ${name}`}>
        <Icon name="x" size={11} />
      </button>
      {status === 'uploading' && (
        <span class="ss-progress" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <span style={{ width: `${pct}%` }} />
        </span>
      )}
    </div>
  );
}
