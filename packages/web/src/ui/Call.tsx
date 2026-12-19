import './Call.css';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { type ActiveCall, activeCall, callOffline, callStatus, canCall, canRing, leaveCall, roomOnPage, setMuted, startCall } from '../call.ts';
import { callDockState, callOpen, callPageOpen, isCallChat, remoteCall } from '../callState.ts';
import { roomCall } from './CallRoomLazy.tsx';
import { callIn, deviceCalls } from '../ringing.ts';
import { db, metaRev, pref, rev, toast } from '../state.ts';
import { communitiesOf, convTitle } from '../model.ts';
import { CallControls, CallEffects } from './CallControls.tsx';
import { Icon } from './icons.tsx';
import { BarLayer, CallBar, MoveCallBar } from './CallBar.tsx';
import { phone } from '../phone.ts';
import { callHasVideo, winPlace, winSlot } from './CallSlot.tsx';
import { lazyChunk } from './lazy.ts';

type PanelParts = typeof import('./CallPanel.tsx');
const panelChunk = lazyChunk(() => import('./CallPanel.tsx'));
const windowChunk = lazyChunk(() => import('./CallWindow.tsx'));
const pageChunk = lazyChunk(() => import('./CallPage.tsx'));

/** The open dock's chunk, asked for only once the dock is open. */
const useCallPanel = (want: boolean): PanelParts['CallPanel'] | null => panelChunk.use(want).mod?.CallPanel ?? null;
const useCallPage = (want: boolean) => pageChunk.use(want).mod?.CallPage ?? null;

/**
 * The header's call button: Join on voice channels an online account can call in; Call on a DM or group whose account
 * can ring the others (or Join when a call is going on there already). A room and a phone's call bar
 * have their own way to leave, so the header does not repeat it.
 */
export function JoinCallButton({ c }: { c: P.ConversationView }) {
  rev.value;
  const voiceAccount = canCall(c);
  const ringAccount = voiceAccount ? null : canRing(c);
  const accountId = voiceAccount ?? ringAccount;
  const call = activeCall.value;
  if (roomCall(c) || (phone.value && call && call.phase !== 'ended' && isCallChat(c.id, call.conversationId))) return null;
  if (!accountId) {
    // An account that could call here is not online: the button stays, greyed, saying why.
    const off = callOffline(c);
    if (!off) return null;
    const why = `${off.join(' and ')} ${off.length === 1 ? 'is' : 'are'} not online: calls need ${off.length === 1 ? 'it' : 'one of them'} connected`;
    return (
      <button class="hdr-btn call-join unable" aria-disabled="true" title={why} aria-label={`Call: ${why}`} data-track="call unable" onClick={() => toast({ kind: 'info', title: 'No call from here now', body: why }, 4000)}>
        <Icon name="phone" size={16} />
        <span class="hdr-btn-label">{c.variant === 'voice' || c.variant === 'stage' ? 'Join' : 'Call'}</span>
      </button>
    );
  }
  const here = call && call.conversationId === c.id && call.phase !== 'ended';
  const other = deviceCalls.value.find((d) => d.conversationId === c.id && d.accountId === accountId);
  if (!here && other) {
    if (remoteCall.value === other) return null;
    return (
      <button class="hdr-btn call-join" title="Move call here" aria-label="Move call here" data-track="move call" onClick={() => void startCall(c.id, other.accountId, other.mode, { move: other.key })}>
        <Icon name="phone" size={16} />
        <span class="hdr-btn-label">Move here</span>
      </button>
    );
  }
  const going = ringAccount ? callIn(c.id) : null;
  const ring = !!ringAccount && !going;
  const label = here ? 'Leave' : ring ? 'Call' : 'Join';
  const title = here ? 'Leave the call' : ring ? 'Call: ring everyone here' : 'Join the call';
  return (
    <button
      class={`hdr-btn call-join ${here ? 'on' : ''}`}
      data-track={here ? 'leave call' : ring ? 'start call' : 'join call'}
      title={title}
      aria-label={title}
      onClick={() => (here ? leaveCall() : void startCall(c.id, going?.ringing ? going.accountId : accountId, pref('callMode'), going?.ringing ? { answer: going.id } : { ring }))}
    >
      <Icon name={here ? 'phoneOff' : 'phone'} size={16} />
      <span class="hdr-btn-label">{label}</span>
    </button>
  );
}

/** The dock's row of buttons: all but Leave (at its top right) and a stage's words (in its open body). */
const DOCK_EXCEPT = ['leave', 'speak', 'listen'] as const;

/** What the call is, said as a call panel says it: "Voice connected" in a voice channel or a stage, else "In a call". */
function callWord(c: P.ConversationView | undefined): string {
  return c && (c.variant === 'voice' || c.variant === 'stage') ? 'Voice connected' : 'In a call';
}

/**
 * The call in progress, wherever you are in the app. Tap it for the people in it. `bar`: there's no room for the dock
 * here (CallBar.tsx barShown): the call is the call bar, a row of the layout, and expanding it shows a phone's sheet
 * under it or, on a computer, the dock over it, until it's folded again.
 */
export function CallDock({ bar }: { bar: boolean }) {
  rev.value;
  const call = activeCall.value;
  const open = callOpen.value;
  const pageOpen = callPageOpen.value;
  const [now, setNow] = useState(Date.now());
  const ended = call?.phase === 'ended';
  useEffect(() => {
    callOpen.value = false;
    if (ended) callPageOpen.value = false;
  }, [bar, call?.conversationId, ended]);
  // The open dock and main call page are chunks of their own, loaded only once opened.
  const Panel = useCallPanel(open && !phone.value);
  const wantPage = !!call && !ended && pageOpen;
  const Page = useCallPage(wantPage);
  useEffect(() => {
    if (!call) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [!!call]);
  if (remoteCall.value) return <MoveCallBar call={remoteCall.value} />;
  if (!call || (phone.value && ended)) return null;
  if (bar)
    return (
      <>
        <CallVideos />
        <CallBar call={call} now={now} />
        {open && !phone.value && <Dock call={call} now={now} open Panel={Panel} overBar />}
        {wantPage && Page && <Page call={call} now={now} />}
      </>
    );
  if (phone.value)
    return (
      <>
        <CallVideos />
        {wantPage && Page && <Page call={call} now={now} />}
      </>
    );
  return (
    <>
      <CallVideos />
      <Dock call={call} now={now} open={open} Panel={Panel} />
      {wantPage && Page && <Page call={call} now={now} />}
    </>
  );
}

/**
 * The dock (desktop sidebar footer, or expanded over the desktop call bar): shows the call's status and controls.
 * Clicking its header opens the Main Call Page; the people button toggles the inline participant/soundboard panel.
 */
function Dock({ call, now, open, Panel, overBar }: { call: ActiveCall; now: number; open: boolean; Panel: PanelParts['CallPanel'] | null; overBar?: boolean }) {
  metaRev.value; // the chat's and people's names change without `call` changing
  useLayoutEffect(() => {
    callDockState.value = 'shown';
    return () => {
      callDockState.value = 'none';
    };
  }, []);
  const c = db.conversations.get(call.conversationId);
  const title = c ? convTitle(c) : 'Call';
  const space = c && c.shape !== 'direct' ? communitiesOf(c)[0]?.name : undefined;
  const status = callStatus(call, now);
  const live = status.phase === 'live';
  const how = call.mode === 'direct' ? 'straight from this device' : "through the account's own app";
  // A stage room or open Main Call Page carries the controls: one set at a time.
  const pageUp = callPageOpen.value && call.phase !== 'ended';
  const buttons = roomOnPage.value !== call.conversationId && !pageUp;
  const canOpenPage = call.phase !== 'ended' && roomOnPage.value !== call.conversationId;
  return (
    <section
      class={`call-dock ${open ? 'open' : ''} ${overBar ? 'over-bar' : ''} ${call.phase}`}
      aria-label="Call"
      data-overlay={overBar ? '' : undefined}
      data-call-stats={call.stats ? JSON.stringify(call.stats) : undefined}
      data-call-phase={call.phase}
      data-call-connected={call.self?.connected || call.timing.connected !== undefined ? '1' : undefined}
      data-call-timing={JSON.stringify(call.timing)}
    >
      {overBar && <BarLayer />}
      <div class="call-dock-bar">
        <button
          class="call-dock-title"
          onClick={() => (canOpenPage && !pageUp ? (callOpen.value = false, (callPageOpen.value = true)) : (callOpen.value = !open))}
          aria-expanded={open}
          title={`${title}${space ? ` in ${space}` : ''}: ${live ? `connected ${how}` : status.text}. ${canOpenPage && !pageUp ? 'Open call view' : open ? 'Fold' : 'Everyone in the call'}`}
        >
          <span class="call-dock-text">
            <b class={`call-dock-state ${status.phase}`}>
              <span class={`call-dot ${status.phase === 'reaching' ? 'connecting' : status.phase}`} />
              {live ? callWord(c) : status.text}
              {live && <span class="call-dock-time">{status.text}</span>}
            </b>
            <small>
              {title}
              {space && ` · ${space}`}
            </small>
            {status.hint && !status.hintAction && <small class="call-dock-hint">{status.hint}</small>}
          </span>
        </button>
        <button class="call-btn call-dock-people" onClick={() => (callOpen.value = !open)} aria-expanded={open} aria-label="Everyone in the call" title={open ? 'Fold' : 'Everyone in the call'} data-track="call dock: people">
          <Icon name="users" size={16} />
        </button>
        {buttons && <CallControls call={call} only={['leave']} />}
      </div>
      {status.hint && status.hintAction === 'retryUnmute' && (
        <button class="call-dock-hint-btn" onClick={() => setMuted(false)} data-track="call retry unmute">
          {status.hint}
        </button>
      )}
      {!pageUp && <CallEffects effects={call.effects} />}
      {buttons && (
        <div class="call-dock-buttons">
          <CallControls call={call} except={DOCK_EXCEPT} />
        </div>
      )}
      {open && (Panel ? <Panel call={call} /> : <div class="call-dock-body call-empty">Loading…</div>)}
    </section>
  );
}

/** The call window's chunk (CallWindow.tsx), asked for only once the call has video or a room. */
const useCallWindow = (want: boolean) => windowChunk.use(want).mod?.CallWindow ?? null;

/**
 * The call's window (CallWindow.tsx): once the call has video, and wherever a room is on the page (its speakers are
 * the window's tiles, with video or without).
 */
function CallVideos() {
  const call = activeCall.value;
  const want = !!call && call.phase !== 'ended' && (callHasVideo.value || (winSlot.value?.kind === 'room' && winPlace('room') === 'fill'));
  const Window = useCallWindow(want);
  if (!want || !Window) return null;
  return <Window call={call} />;
}
