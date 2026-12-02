/**
 * An account's own client open over the page (docs/surfaces.md): its whole screen (the account's live view, as its
 * page opens it), or only the app the client is in, cut out of that screen at the rectangle the client said it is
 * drawn in. The app's own code runs in the account's sandbox; this is its picture, with clicks and keys sent back.
 * A chunk of its own, loaded the first time one opens.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { cropLayout } from '@dither-chat/protocol';
import { convTitle, netName } from '../model.ts';
import { phone, useLayer } from '../phone.ts';
import { db, toast } from '../state.ts';
import { leaveActivity, surfaces, surfaceShown } from '../surfaces.ts';
import { metaRev, rev } from '../versions.ts';
import { LiveView } from './Accounts.tsx';
import { Icon } from './icons.tsx';
import './Surface.css';

const close = () => (surfaceShown.value = null);

export function SurfaceLayer() {
  const shown = surfaceShown.value;
  rev.value; // the account, which may be removed under it
  const account = shown && db.accounts.get(shown.accountId);
  if (!shown || !account) return null;
  // The app by itself is a laptop's: a phone gets the client's whole screen, as its live view always was.
  if (shown.mode === 'screen' || phone.value) return <LiveView key={account.id} account={account} onClose={close} />;
  return <ActivityWindow key={account.id} account={account} />;
}

function ActivityWindow({ account }: { account: P.AccountView }) {
  const s = surfaces.value.get(account.id) ?? null;
  metaRev.value; // the conversation's name
  const seen = useRef(false);
  const [state, setState] = useState('connecting');
  useLayer(close);
  // The app ended, or the client left it: the window goes with it. Not before the client said it was in one.
  useEffect(() => {
    if (s) seen.current = true;
    else if (seen.current) {
      close();
      toast({ kind: 'info', title: 'The app closed', body: `${netName(account.network)} is no longer in it.` });
    }
  }, [s]);
  const conv = s ? db.conversations.get(s.conversationId) : undefined;
  const name = s?.name ?? 'App';
  const ready = !!s?.rect && !!s.screen;
  // Something of the client's own is over the app (it asks before it opens one the first time): the whole screen,
  // in the same picture, until it is answered there.
  const covered = ready && s!.covered;
  const net = netName(account.network);
  return (
    <div class="lv-full sv-full" role="dialog" aria-label={`${name}, in ${netName(account.network)} ${account.label}`} data-track-area="activity window">
      <header class="lv-bar">
        <span class="lv-title">
          <Icon name="gamepad" size={18} />
          <span class="lv-name">
            {name}
            {conv && <span class="sv-where"> in {convTitle(conv)}</span>}
          </span>
          <span class={`lv-state ${ready ? state : 'connecting'}`}>{ready ? state : 'opening'}</span>
        </span>
        <span class="sv-actions">
          <button class="btn ghost" data-track="whole screen" title={`Show all of ${netName(account.network)}'s window, not only the app`} onClick={() => (surfaceShown.value = { accountId: account.id, mode: 'screen' })}>
            Whole Screen
          </button>
          <button class="btn ghost" data-track="leave" title="Leave the app" onClick={() => void leaveActivity(account.id)}>
            Leave
          </button>
          <button class="icon-btn" data-track="close" onClick={close} aria-label="Close" title="Close: you stay in the app">
            <Icon name="x" size={18} />
          </button>
        </span>
      </header>
      {covered && (
        <div class="sv-note" role="status">
          <Icon name="info" size={15} />
          {net} is asking something before it shows {name}. Answer it here: this is all of {net}'s window.
        </div>
      )}
      {ready ? (
        <CroppedScreen accountId={account.id} rect={covered ? { x: 0, y: 0, ...s!.screen! } : s!.rect!} screen={s!.screen!} onState={setState} />
      ) : (
        <div class="sv-wait">
          Opening {name} in {netName(account.network)}…
        </div>
      )}
    </div>
  );
}

/**
 * A part of an account's live view: the whole screen is drawn at the scale that fits `rect` in the room there is, and
 * moved so that only `rect` shows (protocol cropLayout). The viewer scales its picture to the element it is given, so
 * a click lands on the same point of the screen it would in the whole view. `data-fit` on the crop is the room it was
 * fitted to, so a check can wait for the fit after a resize (the stage's new size is measured a frame later).
 */
function CroppedScreen({ accountId, rect, screen, onState }: { accountId: string; rect: P.ScreenRect; screen: { width: number; height: number }; onState?: (s: string) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<any>(null);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const said = useRef(onState);
  said.current = onState;

  useLayoutEffect(() => {
    const el = stage.current!;
    const measure = () => setBox((was) => (was && was.width === el.clientWidth && was.height === el.clientHeight ? was : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let dead = false;
    const el = target.current;
    (async () => {
      // noVNC uses top-level await; load it only when a screen is opened.
      const { default: RFB } = await import('@novnc/novnc');
      if (dead || !el) return;
      const rfb: any = new RFB(el, `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/liveview/${accountId}`, { wsProtocols: ['binary'] });
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.focusOnClick = true;
      rfb.addEventListener('connect', () => {
        said.current?.('connected');
        rfb.focus();
      });
      rfb.addEventListener('disconnect', (e: any) => said.current?.(e.detail?.clean ? 'closed' : 'disconnected'));
      rfbRef.current = rfb;
    })().catch((e) => said.current?.('error: ' + e.message));
    return () => {
      dead = true;
      try {
        rfbRef.current?.disconnect();
      } catch {}
      rfbRef.current = null;
    };
  }, [accountId]);

  const l = box && box.width > 0 && box.height > 0 ? cropLayout(rect, screen, box) : null;
  return (
    <div class="sv-stage" ref={stage}>
      <div class="sv-clip" style={l ? { width: `${l.width}px`, height: `${l.height}px` } : { visibility: 'hidden' }} data-scale={l ? l.scale.toFixed(4) : undefined} data-fit={l ? `${box!.width}x${box!.height}` : undefined}>
        <div class="sv-screen" ref={target} style={l ? { left: `${l.left}px`, top: `${l.top}px`, width: `${l.screenWidth}px`, height: `${l.screenHeight}px` } : undefined} />
      </div>
    </div>
  );
}
