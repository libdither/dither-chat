/**
 * QR codes in the New box (docs/add.md, "QR codes"): scanning one, which only fills the box as a paste would, and
 * your own code on each account. QrImage also draws a place's invite link (About.tsx).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { externalProfile, netName } from '../model.ts';
import { NUMBER_WARNING, ownCode, qrSvg, readScan, scanPicture, SCAN_CAMERA_TEXT, type ScanResult } from '../qr.ts';
import { type CameraState, type Decoder, startCamera } from '../qrscan.ts';
import { COPY_PROFILES, hasMyCode, QR_SCANS } from '../qrApps.ts';
import { http, NETWORKS } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { callEndpoint, db, metaRev } from '../state.ts';
import { NetBadge } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Picker } from './kit/index.ts';
import './QrCodes.css';

/** A code, dark on light with its quiet zone whatever the theme. */
export function QrImage({ text, label }: { text: string; label: string }) {
  const svg = useMemo(() => qrSvg(text), [text]);
  return <div class="qr-code" role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Put text on the clipboard; where the page may not (plain http), select it for Ctrl+C instead. */
async function copyText(text: string, el: HTMLElement | null): Promise<'copied' | 'selected'> {
  try {
    await navigator.clipboard.writeText(text);
    return 'copied';
  } catch {
    if (el) getSelection()?.selectAllChildren(el);
    return 'selected';
  }
}

/** A code with its link under it, Copy, and Share where the device has a share sheet. */
function QrLink({ url, label, title }: { url: string; label: string; title: string }) {
  const [copied, setCopied] = useState<'copied' | 'selected' | null>(null);
  const link = useRef<HTMLElement>(null);
  const canShare = typeof navigator.share === 'function';
  return (
    <div class="qr-card">
      <QrImage text={url} label={label} />
      <code class="qr-link" ref={link}>
        {url}
      </code>
      <div class="btn-row qr-actions">
        <button class="btn ghost small qr-copy" onClick={async () => setCopied(await copyText(url, link.current))}>
          <Icon name={copied === 'copied' ? 'check' : 'copy'} size={13} /> {copied === 'copied' ? 'Copied' : copied === 'selected' ? 'Selected: press Ctrl+C' : 'Copy'}
        </button>
        {canShare && (
          <button class="btn ghost small qr-share" onClick={() => navigator.share(url.startsWith('sms:') ? { title, text: url } : { title, url }).catch(() => {})}>
            <Icon name="share" size={13} /> Share
          </button>
        )}
      </div>
    </div>
  );
}

/** Your username and its link on a network that has them (Signal), from your own profile as last asked. */
function useOwnUsername(a: P.AccountView | undefined): P.PersonAbout['username'] {
  const [u, setU] = useState<{ id: string; u: P.PersonAbout['username'] } | null>(null);
  const id = a?.network === 'signal' ? a.selfIdentityId : null;
  useEffect(() => {
    if (!id) return;
    let live = true;
    callEndpoint(http.about, { params: { id } })
      .then((v) => live && setU({ id, u: v.username }))
      .catch(() => {});
    return () => void (live = false);
  }, [id]);
  return u && u.id === id ? u.u : undefined;
}

/** Each account's own code, one at a time; a phone number stays hidden until tapped, every time this opens. */
export function MyCodes({ accountId }: { accountId?: string }) {
  metaRev.value; // accounts and who each one is
  const accounts = [...db.accounts.values()].filter((a) => hasMyCode(a.network));
  const [pick, setPick] = useState(accountId ?? accounts[0]?.id);
  const [shown, setShown] = useState<string | null>(null);
  const a = accounts.find((x) => x.id === pick) ?? accounts[0];
  const username = useOwnUsername(a); // before the return below: hooks run in the same order on every draw
  if (!a) return <p class="set-help">None of your accounts support profile codes.</p>;
  const me = a.selfIdentityId ? db.identities.get(a.selfIdentityId) : undefined;
  const own = me ? ownCode(a.network, me, username, externalProfile(me)) : { code: null, notes: [`${netName(a.network)} has not supplied an identity for this account yet.`] };
  const code = own.code;
  const hidden = code?.number && shown !== code.url;
  const options = accounts.map((x, index) => {
    const name = netName(x.network);
    // A label can itself be a phone number, including while a different account is selected.
    const label = x.label.replace(/[^0-9]/g, '').length >= 7 ? `Account ${index + 1}` : x.label;
    return { value: x.id, label: label === name ? name : `${name} · ${label}`, leading: <NetBadge network={x.network} size={16} /> };
  });
  return (
    <div class="qr-mine" data-account={a.id}>
      {accounts.length > 1 ? (
        <Picker class="qr-accounts" aria-label="Account" value={a.id} onChange={(id) => (setPick(id), setShown(null))} options={options} />
      ) : (
        <strong>{options[0].label}</strong>
      )}
      {code && hidden ? (
        <div class="qr-hidden">
          <p class="set-help qr-warning">
            <Icon name="alert" size={13} /> {NUMBER_WARNING}
          </p>
          <button class="btn small qr-reveal" onClick={() => setShown(code.url)}>
            <Icon name="eye" size={13} /> Show my number's code
          </button>
        </div>
      ) : code ? (
        <>
          <QrLink key={code.url} url={code.url} label={`Your ${netName(a.network)} code`} title={`My ${netName(a.network)} code`} />
          <p class="set-help qr-what">{code.what}</p>
          {code.number && (
            <button class="btn ghost small qr-unreveal" onClick={() => setShown(null)}>
              Hide my number
            </button>
          )}
        </>
      ) : null}
      {own.notes.map((n) => (
        <p class="set-help qr-note">{n}</p>
      ))}
    </div>
  );
}

function ScanGuide() {
  return (
    <details class="qr-guide">
      <summary>Which codes work here?</summary>
      <dl>
        {NETWORKS.filter((network) => QR_SCANS[network]).map((network) => (
          <div key={network}>
            <dt><NetBadge network={network} size={14} /> {netName(network)}</dt>
            <dd>{QR_SCANS[network]}</dd>
          </div>
        ))}
      </dl>
      <p class="set-help">New shows what your connected accounts can do. You can copy profile links for {COPY_PROFILES.map(netName).join(', ')}.</p>
      <p class="set-help">For sign-in and device pairing, go to Accounts. For Signal safety numbers, use the person's profile.</p>
    </details>
  );
}

type Other = Extract<ScanResult, { kind: 'other' }>;

/** A picture from the viewer can land here directly, without asking for camera access. */
function OtherCode({ result, again }: { result: Other; again: () => void }) {
  const output = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState<'copied' | 'selected' | null>(null);
  return (
    <div class="qr-scan qr-other">
      <p class="set-help qr-other-line">
        <Icon name="info" size={13} /> {result.hint ?? 'This code has no chat action here.'}
      </p>
      {result.text && <pre class="qr-other-text" ref={output}>{result.text}</pre>}
      <div class="btn-row">
        <button class="btn small qr-again" onClick={again}>Scan another</button>
        {result.text && (
          <button class="btn ghost small qr-copy" onClick={async () => setCopied(await copyText(result.text, output.current))}>
            {copied === 'copied' ? 'Copied' : copied === 'selected' ? 'Selected · press Ctrl+C' : 'Copy text'}
          </button>
        )}
      </div>
      <ScanGuide />
    </div>
  );
}

/** The camera and pictures chosen, pasted or dropped all go through the same classification. */
export function ScanCode({ onLink, initial }: { onLink: (text: string) => void; initial?: Other }) {
  const video = useRef<HTMLVideoElement>(null);
  const [cam, setCam] = useState<CameraState>('off');
  const [kind, setKind] = useState<Decoder['kind'] | ''>('');
  const [hidden, setHidden] = useState(document.visibilityState === 'hidden');
  const [other, setOther] = useState(initial);
  const [note, setNote] = useState('');
  const reading = useRef(0);
  const seen = useRef((result: ScanResult) => {});
  seen.current = (result: ScanResult) => {
    reading.current++;
    setNote('');
    if (result.kind === 'reading') onLink(result.text);
    else setOther(result);
  };
  // A late file read must not replace a newer scan or fill a newly opened palette.
  useLayoutEffect(() => {
    return () => { reading.current++; };
  }, []);
  const fromPicture = async (file: Blob | null | undefined) => {
    if (!file) return;
    const request = ++reading.current;
    setNote('');
    const result = await scanPicture(file);
    if (request !== reading.current) return;
    if (result.kind === 'error') setNote(result.message);
    else seen.current(result);
  };
  // The camera runs only while this is on screen and looking: closing, a code read or the page hiding stops it.
  useEffect(() => {
    const vis = () => setHidden(document.visibilityState === 'hidden');
    const gone = () => setHidden(true);
    document.addEventListener('visibilitychange', vis);
    window.addEventListener('pagehide', gone);
    window.addEventListener('pageshow', vis);
    return () => {
      document.removeEventListener('visibilitychange', vis);
      window.removeEventListener('pagehide', gone);
      window.removeEventListener('pageshow', vis);
    };
  }, []);
  useEffect(() => {
    if (hidden || other || !video.current) return;
    const stop = startCamera(
      video.current,
      (t) => seen.current(readScan(t)),
      (st, k) => {
        setCam(st);
        if (k) setKind(k);
      },
    );
    return () => {
      stop();
      setCam((c) => (c === 'on' || c === 'starting' ? 'off' : c));
    };
  }, [hidden, !!other]);
  // Accept a pasted screenshot or QR text while the scanner is active.
  useEffect(() => {
    if (other) return;
    const paste = (e: ClipboardEvent) => {
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      const text = e.clipboardData?.getData('text/plain')?.trim();
      if (!file && !text) return;
      e.preventDefault();
      if (file) void fromPicture(file);
      else seen.current(readScan(text!));
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [other]);
  if (other) return <OtherCode result={other} again={() => setOther(undefined)} />;
  const problem = SCAN_CAMERA_TEXT[cam];
  return (
    <div
      class="qr-scan"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void fromPicture(e.dataTransfer?.files?.[0]);
      }}
    >
      {/* The camera looks like the Telegram sign-in scanner's (TelegramSignIns.tsx). */}
      <div class={`tg-camera qr-camera ${cam}`} data-camera={cam} data-decoder={kind}>
        <video ref={video} muted playsInline aria-label="Camera" />
        {cam === 'on' && <span class="tg-finder" aria-hidden="true" />}
        {(cam === 'starting' || cam === 'off') && <span class="tg-camera-note">{hidden ? 'The camera is off while the page is hidden.' : 'Starting the camera…'}</span>}
      </div>
      {problem ? <p class="set-help qr-camera-problem">{problem}</p> : <p class="set-help">Point the camera at an invite, profile or phone code.</p>}
      <label class="btn ghost small qr-picture">
        <Icon name="image" size={14} /> Choose a picture of the code
        <input
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            void fromPicture(input.files?.[0]).finally(() => (input.value = ''));
          }}
        />
      </label>
      <p class="set-help qr-paste-hint">Paste or drop an image here. Scanning never joins or sends anything.</p>
      <ScanGuide />
      {note && (
        <p class="new-message-error qr-picture-note" role="alert">
          <Icon name="alert" size={13} /> {note}
        </p>
      )}
    </div>
  );
}
