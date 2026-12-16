/**
 * The open call dock (docs/calls.md "In a call"), a chunk of its own loaded the first time the dock opens: the people
 * in the call with what each is doing (camera, Go Live, muted by a moderator, a hand up on a stage), and a tap on one
 * for their volume and mute for this account only, a stage moderator's invite or move to the audience, and a server
 * moderator's mute, deafen, move and disconnect (each after a confirm; the hub asks the network again first). A stage's
 * topic and your own hand, and the soundboard where the account may play sounds.
 */
import './ContextMenu.css';
import './Call.css';
import type * as P from '@dither-chat/protocol';
import { modVerb, NETWORK_META, stageMoveFits, VOLUME_MAX } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { type ActiveCall, askSounds, callCan, callName as name, callNetwork, callRole, callStageCan, isCallSelf, playSound, roomOnPage, setPersonVolume, stageAction, watchStream } from '../call.ts';
import { convTitle } from '../model.ts';
import { phone } from '../phone.ts';
import { askConfirm } from '../confirm.ts';
import { api, db, go, metaRev, toast } from '../state.ts';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { CallControls } from './CallControls.tsx';
import { groups, type MenuEntry, openMenu } from './menuState.tsx';
import { Icon } from './icons.tsx';
import './CallPanel.css';

const STAGE_WORDS: Record<P.StageRole, string> = { speaker: 'Speaking', audience: 'Listening', hand: 'Asking to speak', invited: 'Invited to speak' };

function kb(n: number) {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`;
}

/** The voice channel's About, for what moderating it allows: asked once per call, only where the account moderates. */
function useCallAbout(call: ActiveCall): P.AboutView | null {
  const [view, setView] = useState<P.AboutView | null>(null);
  const c = db.conversations.get(call.conversationId);
  const want = !!c && (c.variant === 'voice' || c.variant === 'stage') && callCan('moderate');
  useEffect(() => {
    if (!want) return;
    let live = true;
    api<P.AboutView>(`/api/conversations/${call.conversationId}/about?account=${encodeURIComponent(call.accountId)}`)
      .then((v) => live && setView(v))
      .catch(() => {});
    return () => void (live = false);
  }, [want, call.conversationId, call.accountId]);
  return view;
}

/** A moderator's action on someone in voice, after the owner's confirm; the network's sentence when it refuses. */
async function moderate(call: ActiveCall, action: P.ModAction<P.HubId>, question: string, done: string, setView: (v: P.AboutView) => void) {
  const verb = modVerb(callNetwork(call), action);
  const danger = action.op === 'disconnect' || (action.op === 'voiceMute' && action.on) || (action.op === 'voiceDeafen' && action.on);
  if (!(await askConfirm({ title: `${verb}?`, body: question, confirmLabel: verb, danger }))) return;
  try {
    setView(await api<P.AboutView>(`/api/conversations/${call.conversationId}/moderate`, { body: { action, accountId: call.accountId } satisfies P.ModerateRequest }));
    toast({ kind: 'info', title: done, body: '' }, 2500);
  } catch (e) {
    toast({ kind: 'error', title: `Could not ${modVerb(callNetwork(call), action).toLowerCase()}`, body: (e as Error).message });
  }
}

/** Other voice channels this one's people can be moved to: the same network, sharing a server or category with it. */
function moveTargets(conversationId: string): P.ConversationView[] {
  const here = db.conversations.get(conversationId);
  if (!here) return [];
  const spaces = new Set(here.spaceIds);
  return [...db.conversations.values()].filter((c) => c.id !== here.id && c.network === here.network && (c.variant === 'voice' || c.variant === 'stage') && c.spaceIds.some((s) => spaces.has(s)));
}

/** Stateful volume label + slider rendered inside the participant menu so dragging updates live without snapping back. */
function VolumeRow({ id, who, initial }: { id: string; who: string; initial: number }) {
  const [volume, setVolume] = useState(initial);
  return (
    <>
      <div class="cm-label">Volume for you: {volume}%</div>
      <input
        class="call-volume"
        type="range"
        min={0}
        max={VOLUME_MAX}
        step={5}
        value={volume}
        aria-label={`${who}'s volume for you`}
        onInput={(e) => {
          const v = Number((e.target as HTMLInputElement).value);
          setVolume(v);
          setPersonVolume(id, { volume: v });
        }}
      />
    </>
  );
}

/** What a tap on someone in the call offers. */
function personMenu(call: ActiveCall, p: P.CallParticipant<P.HubId>, about: P.AboutView | null, setAbout: (v: P.AboutView) => void): MenuEntry[] {
  if (isCallSelf(call, p.id)) return [];
  const who = name(p.id);
  const volume = p.volume ?? 100;
  const mod = about?.moderation;
  const canOn = callStageCan(call).canOn;
  const role = p.stage ?? 'audience';
  const moves = mod?.voiceMove?.can ? moveTargets(call.conversationId) : [];
  return groups(
    callCan('callVolume')
      ? [
          {
            kind: 'row',
            render: () => <VolumeRow id={p.id} who={who} initial={volume} />,
          },
          { label: p.localMute ? 'Unmute for you' : 'Mute for you', icon: p.localMute ? 'mic' : 'micOff', checked: !!p.localMute, track: 'call local mute', run: () => setPersonVolume(p.id, { muted: !p.localMute }) },
        ]
      : [],
    p.stage && canOn.includes('invite') && stageMoveFits('invite', role) ? [{ label: 'Invite to speak', icon: 'stage', track: 'stage invite', run: () => void stageAction('invite', p.id) }] : [],
    p.stage && canOn.includes('audience') && stageMoveFits('audience', role) ? [{ label: 'Move to the audience', icon: 'users', track: 'stage audience', run: () => void stageAction('audience', p.id) }] : [],
    [
      mod?.voiceMute?.can && {
        label: p.serverMuted ? 'Server unmute' : 'Server mute',
        icon: 'micOff',
        danger: !p.serverMuted,
        track: 'mod voice mute',
        run: () => void moderate(call, { op: 'voiceMute', who: p.id, on: !p.serverMuted }, p.serverMuted ? `Let ${who} talk again?` : `Server mute ${who}? Nobody in the server hears them until a moderator unmutes them.`, p.serverMuted ? `${who} is unmuted` : `${who} is server muted`, setAbout),
      },
      mod?.voiceDeafen?.can && {
        label: p.serverDeafened ? 'Server undeafen' : 'Server deafen',
        icon: 'headphonesOff',
        danger: !p.serverDeafened,
        track: 'mod voice deafen',
        run: () => void moderate(call, { op: 'voiceDeafen', who: p.id, on: !p.serverDeafened }, p.serverDeafened ? `Let ${who} hear again?` : `Server deafen ${who}? They hear nobody in the server until a moderator undeafens them.`, p.serverDeafened ? `${who} is undeafened` : `${who} is server deafened`, setAbout),
      },
      moves.length > 0 && {
        label: 'Move to',
        icon: 'forward',
        sub: moves.map((c): MenuEntry => ({ label: convTitle(c), icon: c.variant === 'stage' ? 'stage' : 'voice', track: 'mod voice move', run: () => void moderate(call, { op: 'move', who: p.id, to: c.id }, `Move ${who} to ${convTitle(c)}?`, `${who} moved`, setAbout) })),
      },
      mod?.voiceMove?.can && {
        label: 'Disconnect',
        icon: 'phoneOff',
        danger: true,
        track: 'mod voice disconnect',
        run: () => void moderate(call, { op: 'disconnect', who: p.id }, `Disconnect ${who} from voice? They can join again.`, `${who} disconnected`, setAbout),
      },
    ].filter(Boolean) as MenuEntry[],
  );
}

function Person({ call, p, about, setAbout }: { call: ActiveCall; p: P.CallParticipant<P.HubId>; about: P.AboutView | null; setAbout: (v: P.AboutView) => void }) {
  metaRev.value; // names, pictures and the account's abilities change without `p` changing
  const who = name(p.id);
  const states = [
    p.speaking ? 'speaking' : '',
    p.serverMuted ? 'muted by a moderator' : p.muted ? 'muted' : '',
    p.serverDeafened ? 'deafened by a moderator' : p.deafened ? 'deafened' : '',
    p.video ? (call.mode === 'bridge' ? 'camera on' : 'camera on (video shows in bridge mode)') : '',
    p.streaming ? 'live' : '',
    p.localMute ? 'muted for you' : p.volume !== undefined && p.volume !== 100 ? `${p.volume}% for you` : '',
    p.stage ? STAGE_WORDS[p.stage].toLowerCase() : '',
  ].filter(Boolean);
  const open = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu({ x: r.left + r.width / 2, y: r.bottom }, { items: personMenu(call, p, about, setAbout), head: <b>{who}</b>, track: 'call person menu' });
  };
  const watching = !!call.self?.watching?.includes(p.id);
  // A direct call can't show a stream: Watch moves it to the account's connection first (call.ts watchStream).
  const canWatch = p.streaming && !isCallSelf(call, p.id) && callCan('watchStreams');
  return (
    <li class={p.localMute ? 'local-mute' : undefined}>
      <button class="call-person" onClick={open} disabled={isCallSelf(call, p.id)} title={states.length ? `${who}: ${states.join(', ')}` : who} aria-label={states.length ? `${who}, ${states.join(', ')}` : who}>
        <CallAvatar {...callMarks(call, p)} size={40} />
        <span class="call-name">{who}</span>
        <span class="call-tags">
          {p.stage === 'hand' && <span title="Asking to speak">✋</span>}
          {p.streaming && <span class="live-tag">LIVE</span>}
          {p.volume !== undefined && p.volume !== 100 && !p.localMute && <span class="call-vol">{p.volume}%</span>}
        </span>
      </button>
      {canWatch && (
        <button class={`chip-btn call-watch ${watching ? 'on' : ''}`} onClick={() => void watchStream(p.id, !watching)} title={call.mode === 'direct' ? "Switches the call to the account's connection, which shows video" : undefined} data-track={watching ? 'stop watching stream' : 'watch stream'}>
          {watching ? 'Stop watching' : 'Watch'}
        </button>
      )}
    </li>
  );
}

/** A stage: its topic, what you are there, and Speak or Move to the audience (your hand is on the dock's bar). */
function StageBar({ call }: { call: ActiveCall }) {
  metaRev.value; // which identity is the account's own can change without `call` changing
  const role = callRole(call) ?? 'audience';
  return (
    <div class="call-stage">
      <div class="call-stage-topic">
        <Icon name="stage" size={14} /> {call.stage!.topic ?? 'Stage'}
      </div>
      <div class="call-stage-you">
        <span>{STAGE_WORDS[role]}</span>
        {!phone.value && roomOnPage.value !== call.conversationId && <CallControls call={call} only={['speak', 'listen']} />}
      </div>
    </div>
  );
}

// redraws: it reads only the network of the call's account, which never changes for that account.
function Sounds({ call }: { call: ActiveCall }) {
  const [open, setOpen] = useState(false);
  const s = call.sounds;
  return (
    <div class="call-sounds">
      <button
        class="chip-btn"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          askSounds();
        }}
      >
        🔊 Soundboard
      </button>
      {open && s === null && <p class="call-sounds-note">Asking {NETWORK_META[callNetwork(call)].name}…</p>}
      {open && s && !s.list.length && <p class="call-sounds-note">{s.reason ?? 'No sounds here.'}</p>}
      {open && s && s.list.length > 0 && (
        <div class="call-sounds-grid">
          {s.list.map((x) => (
            <button class="call-sound" onClick={() => playSound(x)} title={`Play ${x.name} to everyone in the call`} data-track="play sound">
              {x.emoji && <span>{x.emoji}</span>}
              {x.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The dock's open body. */
export function CallPanel({ call }: { call: ActiveCall }) {
  metaRev.value; // the chat's name and the account's abilities change without `call` changing
  const [about, setAbout] = useState<P.AboutView | null>(null);
  const fetched = useCallAbout(call);
  const view = about ?? fetched;
  const c = db.conversations.get(call.conversationId);
  const title = c ? convTitle(c) : 'Call';
  const on = (r?: P.StageRole) => (call.stage ? call.participants.filter((p) => (r === 'speaker' ? p.stage === 'speaker' : p.stage !== 'speaker')) : call.participants);
  const list = (people: P.CallParticipant<P.HubId>[]) => people.map((p) => <Person call={call} p={p} about={view} setAbout={setAbout} />);
  return (
    <div class="call-dock-body">
      {call.stage && <StageBar call={call} />}
      {call.stage ? (
        <>
          <h4 class="call-section">Speakers</h4>
          <ul class="call-people">{list(on('speaker'))}</ul>
          <h4 class="call-section">Listening</h4>
          <ul class="call-people">{list(on())}</ul>
        </>
      ) : (
        <ul class="call-people">
          {list(call.participants)}
          {call.participants.length === 0 && <li class="call-empty">{call.phase === 'connecting' ? 'Joining…' : 'Nobody else is here yet.'}</li>}
        </ul>
      )}
      {call.phase === 'live' && callCan('soundboard') && <Sounds call={call} />}
      {call.stats && (
        <p class="call-stats">
          {call.stats.codec ?? 'audio'} · {call.stats.path ?? '?'} · {call.stats.rttMs ?? '?'} ms · ↑{kb(call.stats.sent)} ↓{kb(call.stats.received)}
          {call.stats.videoIn && call.stats.videoIn.fps > 0 && ` · video in ${call.stats.videoIn.width}×${call.stats.videoIn.height} ${call.stats.videoIn.fps} fps`}
          {call.stats.videoOut && call.stats.videoOut.fps > 0 && ` · out ${call.stats.videoOut.width}×${call.stats.videoOut.height} ${call.stats.videoOut.fps} fps`}
          {call.timing.connected !== undefined && ` · joined in ${(call.timing.connected / 1000).toFixed(1)} s`}
        </p>
      )}
      {c && (
        <button class="call-goto" onClick={() => go({ view: 'inbox', conv: c.id })}>
          Open {title}
        </button>
      )}
    </div>
  );
}
