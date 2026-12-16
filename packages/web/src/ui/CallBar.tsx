/**
 * The call bar and the call's mark on a chat row (docs/calls.md "The call bar"): the two smallest sizes of a call
 * you're in. The bar is a slim row of the app's layout, like a music player's: whoever is talking (or the call's faces
 * while nobody does), how long it has gone, and the buttons your role needs most. A phone keeps it at the top
 * throughout the call and opens the other controls in a sheet. On a computer it expands into the dock.
 * The mark is a small sign on a chat row with a call going on: three small bars, green when it's your call. A person's
 * row (and a voice channel's) gets a small speaker while they are in a call or voice channel anywhere (VoiceNowMark).
 */
import './Call.css';
import type { JSX } from 'preact';
import type * as P from '@dither-chat/protocol';
import { type ActiveCall, callControls, callName, callStatus, featuredSpeaker, startCall } from '../call.ts';
import { callAway, callOpen } from '../callState.ts';
import { android } from '../android.ts';
import { barKinds, idleFaces, phoneKinds } from '../callbar.ts';
import { communitiesOf, convTitle, faceOf } from '../model.ts';
import { phone, useLayer } from '../phone.ts';
import { db, go, metaRev } from '../state.ts';
import { Avatar } from './bits.tsx';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { CallControls } from './CallControls.tsx';
import { Icon } from './icons.tsx';
import './CallBar.css';

/** The call's own picture, as its row in the list shows it: the person, the group, or the server. */
function ConvFace({ c, size }: { c: P.ConversationView; size: number }) {
  const com = c.shape === 'direct' ? null : communitiesOf(c)[0];
  if (com) return <Avatar id={com.id} name={com.name} url={com.icon} size={size} square />;
  const url = c.shape === 'direct' && c.peerPersonId ? (db.persons.get(c.peerPersonId)?.avatar ?? c.avatar) : c.avatar;
  return <Avatar id={c.peerPersonId ?? c.id} name={convTitle(c)} url={url} size={size} square={c.shape !== 'direct'} />;
}

export function MoveCallBar({ call }: { call: P.DeviceCall }) {
  metaRev.value;
  const c = db.conversations.get(call.conversationId);
  return (
    <section class="call-bar" aria-label="Call on another device">
      <button class="call-bar-open" onClick={() => go({ view: 'inbox', conv: call.conversationId })} title="Open the chat" data-track="open call chat">
        {c && <ConvFace c={c} size={32} />}
        <span class="call-bar-text">
          <b>{c ? convTitle(c) : 'Call'}</b>
          <small>On another device</small>
        </span>
      </button>
      <button class="call-move" data-track="move call" onClick={() => void startCall(call.conversationId, call.accountId, call.mode, { move: call.key })}>
        <Icon name="phone" size={16} /> Move here
      </button>
    </section>
  );
}

/** Whose face the bar shows: whoever talks (call.ts featuredSpeaker), else a few of the others (or the chat's picture) with the call's phase. */
function BarFace({ call, phase }: { call: ActiveCall; phase: string }) {
  metaRev.value; // names and pictures change without `call` changing
  const lead = featuredSpeaker.value;
  const talker = lead ? call.participants.find((p) => p.id === lead) : undefined;
  if (talker) return <CallAvatar {...callMarks(call, talker)} size={32} />;
  const c = db.conversations.get(call.conversationId);
  const faces = idleFaces(
    call.participants.map((p) => p.id),
    db.accounts.get(call.accountId)?.selfIdentityId,
  );
  return (
    <span class={`call-bar-idle n${faces.length}`}>
      {faces.length
        ? faces.map((id) => {
            const f = faceOf(id);
            return <Avatar id={f.id} name={callName(id)} url={f.url} size={faces.length === 1 ? 32 : 22} />;
          })
        : c && <ConvFace c={c} size={32} />}
      <i class={`call-bar-phase call-dot ${phase === 'reaching' ? 'connecting' : phase}`} />
    </span>
  );
}

/**
 * The call as a slim row. `now` ticks once a second (CallDock).
 */
export function CallBar({ call, now }: { call: ActiveCall; now: number }) {
  metaRev.value; // the chat's name changes without `call` changing
  const c = db.conversations.get(call.conversationId);
  const title = c ? convTitle(c) : 'Call';
  const status = callStatus(call, now);
  const lead = featuredSpeaker.value;
  const talker = lead && call.participants.some((p) => p.id === lead) ? lead : null;
  const open = callOpen.value;
  const audio = android?.audio.value;
  const fixed = audio?.routes.length === 1 && audio.current === audio.routes[0]?.id ? audio.routes[0]?.name : null;
  return (
    <section
      class={`call-bar ${status.phase}`}
      aria-label="Call bar"
      data-call-bar={call.conversationId}
      data-call-phase={call.phase}
      data-call-connected={call.self?.connected || call.timing.connected !== undefined ? '1' : undefined}
    >
      <button class="call-bar-open" onClick={() => (callOpen.value = !open)} aria-expanded={open} title={open ? 'Fold the call' : `The call in ${title}: everyone in it and every button`} data-track="call bar: open">
        <span class="call-bar-face" aria-hidden="true">
          <BarFace call={call} phase={status.phase} />
        </span>
        <span class="call-bar-text">
          <b>{talker ? callName(talker) : title}</b>
          <small>
            {talker && <span class="sr-only">is talking, </span>}
            <span class="call-bar-time">{status.text}</span>
            {fixed && ` · ${fixed}`}
            {call.listenOnly ? ' · Listening only' : !fixed && talker && ` · ${title}`}
            {status.hint && ` · ${status.hint}`}
          </small>
        </span>
        {phone.value && <Icon name={open ? 'chevronUp' : 'chevronDown'} size={16} />}
      </button>
      <div class="call-bar-buttons">
        <CallControls call={call} only={phone.value ? phoneKinds(call) : barKinds(callControls(call), !!call.listenOnly)} track="call bar" words={phone.value} />
      </div>
    </section>
  );
}

/** While the bar's call is expanded, back and Escape fold it: it is a layer, which Escape closes (escape.ts). */
export function BarLayer() {
  useLayer(() => (callOpen.value = false), { blocksPager: false });
  return null;
}

/**
 * The bar stays usable while its sheet shows the other controls, participants and a way back to the chat.
 */
export function CallSheet({ call, Panel }: { call: ActiveCall; Panel: ((p: { call: ActiveCall }) => JSX.Element) | null }) {
  metaRev.value;
  const c = db.conversations.get(call.conversationId);
  const title = c ? convTitle(c) : 'Call';
  const fold = () => (callOpen.value = false);
  return (
    <>
      <BarLayer />
      <div class="call-sheet-back" onClick={fold} aria-hidden="true" />
      <section class="call-sheet" data-overlay="" role="dialog" aria-label={`Call in ${title}`}>
        <div class="call-sheet-buttons">
          <CallControls call={call} except={phoneKinds(call)} track="call sheet" words />
          {callAway.value && (
            <button
              class="chip-btn call-sheet-go"
              data-track="call sheet: go to chat"
              onClick={() => {
                fold();
                go({ view: 'inbox', conv: call.conversationId });
              }}
            >
              Go to chat
            </button>
          )}
        </div>
        {Panel ? <Panel call={call} /> : <div class="call-dock-body call-empty">Loading…</div>}
      </section>
    </>
  );
}
