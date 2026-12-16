/**
 * The call bar and the call's mark on a chat row (docs/calls.md "The call bar"): the two smallest sizes of a call
 * you're in. The bar is a slim row of the app's layout, like a music player's: whoever is talking (or the call's faces
 * while nobody does), how long it has gone, and the buttons your role needs most. A phone keeps it at the top
 * throughout the call and opens the other controls in a sheet. On a computer it expands into the dock.
 * The mark is a small sign on a chat row with a call going on: three small bars, green when it's your call. A person's
 * row (and a voice channel's) gets a small speaker while they are in a call or voice channel anywhere (VoiceNowMark).
 */
import { computed, signal } from '@preact/signals';
import type { JSX } from 'preact';
import type * as P from '@dither-chat/protocol';
import { type ActiveCall, activeCall, callControls, callName, callStatus, featuredSpeaker, startCall } from '../call.ts';
import { android } from '../android.ts';
import { barKinds, barShows, idleFaces, phoneKinds } from '../callbar.ts';
import { communitiesOf, convTitle, faceOf, inboxKeyOf } from '../model.ts';
import { convById } from '../mail/chats.ts';
import { PANE_DEFAULT, paneWidths } from '../panes.ts';
import { phone, useLayer } from '../phone.ts';
import { callIn, deviceCalls } from '../ringing.ts';
import { db, go, metaRev } from '../state.ts';
import { voiceNow } from '../voicenow.ts';
import { placesOf } from '../voiceplaces.ts';
import { Avatar } from './bits.tsx';
import { Icon } from './icons.tsx';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { CallControls } from './CallControls.tsx';
import './CallBar.css';

/** The call expanded: the dock open, or (from the bar) the phone's sheet or a computer's dock over the bar. */
export const callOpen = signal(false);
/** While the lists are up, a chat peeking beside them must not open the video window. */
export const callAway = signal(false);

/** The call's conversation, while you're in one: what the layout reads, so a word or a mute does not draw it again. */
const callConv = computed(() => {
  const call = activeCall.value;
  return phone.value && call?.phase === 'ended' ? null : call?.conversationId;
});
const listWidth = computed(() => paneWidths.value.sidebar ?? PANE_DEFAULT.sidebar);

/** Is `personId` (a person's page on screen, e.g. #/people/<id>) the person this call is with? */
export function isCallPerson(personId: string | null | undefined, conv: string): boolean {
  if (!personId) return false;
  const c = db.conversations.get(conv);
  return c?.shape === 'direct' && c.peerPersonId === personId;
}

/** Is `shown` (the conversation on screen) the call's chat? Any route of the same chat counts (docs/chats.md). */
export function isCallChat(shown: string | null, conv: string): boolean {
  return !!shown && (shown === conv || inboxKeyOf(shown) === inboxKeyOf(conv) || isCallPerson(convById(shown)?.peerPersonId, conv));
}

/** Does the bar show (callbar.ts barShows)? App.tsx gives it a row of the layout when it does. */
export function barShown(listHidden: boolean): boolean {
  return !!remoteCall.value || barShows({ inCall: !!callConv.value, phone: phone.value, listHidden, listWidth: listWidth.value });
}

export function awayFromCall(shown: string | null, shownPerson: string | null): boolean {
  const conv = callConv.value;
  return !!conv && !isCallChat(shown, conv) && !isCallPerson(shownPerson, conv);
}

/** The call's own picture, as its row in the list shows it: the person, the group, or the server. */
function ConvFace({ c, size }: { c: P.ConversationView; size: number }) {
  const com = c.shape === 'direct' ? null : communitiesOf(c)[0];
  if (com) return <Avatar id={com.id} name={com.name} url={com.icon} size={size} square />;
  const url = c.shape === 'direct' && c.peerPersonId ? (db.persons.get(c.peerPersonId)?.avatar ?? c.avatar) : c.avatar;
  return <Avatar id={c.peerPersonId ?? c.id} name={convTitle(c)} url={url} size={size} square={c.shape !== 'direct'} />;
}

/** A call elsewhere uses one row, including on a desktop with its list open. */
export const remoteCall = computed(() => {
  const call = activeCall.value;
  return !call || call.phase === 'ended' ? deviceCalls.value[0] : undefined;
});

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

/** What a row's mark shows: the call you're in there and whether anyone talks, or a call going on there you're not in. */
const yourCall = computed(() => {
  const call = activeCall.value;
  if (!call || call.phase === 'ended') return null;
  return { conv: call.conversationId, someone: call.participants.some((p) => p.speaking) };
});

/** A small sign on a chat row with a call going on: three small bars, green in your call and moving while anyone talks. */
export function CallMark({ convIds }: { convIds: readonly string[] }) {
  const mine = yourCall.value;
  if (mine && convIds.includes(mine.conv)) {
    const words = mine.someone ? 'Your call is here: someone is talking' : 'Your call is here';
    return (
      <span class={`call-mark mine ${mine.someone ? 'speaking' : ''}`} data-call-mark="mine" role="img" title={words} aria-label={words}>
        <Bars />
      </span>
    );
  }
  // A call going on there that you're not in (the hub's calls; it doesn't say who talks).
  const going: P.CallView | null = convIds.map((id) => callIn(id)).find((x) => !!x && !x.ringing) ?? null;
  if (!going) return null;
  return (
    <span class="call-mark" data-call-mark="going" role="img" title="A call is going on" aria-label="A call is going on">
      <Bars />
    </span>
  );
}

/**
 * A small speaker on a person's row while they are in a call or a voice channel now (voicenow.ts), its tooltip saying
 * where: "In voice in #hangout · Dither", "In a call with you". The row's own conversations are left out: CallMark shows
 * those. On a voice channel's own row (`channel`), who is in it, unless it is the call you're in.
 */
export function VoiceNowMark({ person, identity, convIds = [], channel }: { person?: string | null; identity?: string | null; convIds?: readonly string[]; channel?: string }) {
  const now = voiceNow.value;
  let words = '';
  if (channel) {
    const ch = now.channels.get(channel);
    if (ch && yourCall.value?.conv !== channel) words = ch.words;
  } else if (person || identity) {
    words = placesOf(now, { person, identity }, convIds)
      .map((p) => p.words)
      .join('\n');
  }
  if (!words) return null;
  return (
    <span class="voice-now-mark" data-voice-now={channel ? 'channel' : 'person'} role="img" title={words} aria-label={words}>
      <Icon name="voice" size={12} />
    </span>
  );
}

function Bars() {
  return (
    <span class="call-mark-bars" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}
