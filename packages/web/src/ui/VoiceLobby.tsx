/**
 * Lobby preview for Discord voice and stage channels (docs/calls.md "Voice channels"): shown at the top of a voice
 * or stage channel before you join, listing who is currently inside, the channel's status, and a prominent Join
 * button above the channel's text chat. Loads `call.ts` only when Join or Move here is pressed.
 */
import './Call.css';
import './VoiceLobby.css';
import type * as P from '@dither-chat/protocol';
import { activeCall, callPageOpen, remoteCall } from '../callState.ts';
import { deviceCalls, voice } from '../ringing.ts';
import { accountsRev, db, metaRev, pref, toast } from '../state.ts';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { Icon } from './icons.tsx';

function voiceAccountFor(c: P.ConversationView): string | null {
  const accounts = c.vantages
    .map((v) => db.accounts.get(v.accountId))
    .filter((a): a is P.AccountView => !!a && a.capabilities.includes('calls') && (c.variant !== 'stage' || a.capabilities.includes('stage')) && a.status === 'online');
  return (accounts.find((a) => a.id === pref('sendAs')[c.id]) ?? accounts[0])?.id ?? null;
}

function offlineAccountsFor(c: P.ConversationView): string[] | null {
  const could = c.vantages
    .map((v) => db.accounts.get(v.accountId))
    .filter((a): a is P.AccountView => !!a && a.capabilities.includes('calls') && (c.variant !== 'stage' || a.capabilities.includes('stage')));
  return could.length && could.every((a) => a.status !== 'online') ? could.map((a) => a.label) : null;
}

export function VoiceLobby({ c }: { c: P.ConversationView }) {
  metaRev.value;
  accountsRev.value;
  const call = activeCall.value;
  const here = !!call && call.conversationId === c.id && call.phase !== 'ended';
  const stage = c.variant === 'stage';
  const v = voice.value.get(c.id);
  const members = v?.members ?? [];

  // Already in this voice channel (with Main Call Page minimized): offer a clean 1-click return banner.
  if (here) {
    return (
      <section class="voice-lobby voice-lobby-live" aria-label="Connected voice channel">
        <div class="voice-lobby-head">
          <div class="voice-lobby-info">
            <span class="voice-lobby-title">
              <span class="call-dot live" />
              Connected to {stage ? 'stage' : 'voice'}
            </span>
            {v?.status && <span class="voice-lobby-status">{v.status}</span>}
          </div>
          <button class="voice-lobby-btn" onClick={() => (callPageOpen.value = true)} data-track="voice lobby return">
            <Icon name={stage ? 'stage' : 'voice'} size={16} />
            Open call
          </button>
        </div>
      </section>
    );
  }

  const accountId = voiceAccountFor(c);
  const other = deviceCalls.value.find((d) => d.conversationId === c.id && d.accountId === accountId);
  const off = !accountId ? offlineAccountsFor(c) : null;

  const join = () => {
    if (!accountId) return;
    void import('../call.ts').then((m) => m.startCall(c.id, accountId, pref('callMode')));
  };
  const moveHere = () => {
    if (!other) return;
    void import('../call.ts').then((m) => m.startCall(c.id, other.accountId, other.mode, { move: other.key }));
  };

  const countText = members.length
    ? `${members.length} in ${stage ? 'stage' : 'voice'}`
    : stage
      ? 'Joins quietly in the audience'
      : 'No one in voice yet';

  return (
    <section class="voice-lobby" aria-label={stage ? 'Stage lobby' : 'Voice channel lobby'} data-voice-lobby={c.id}>
      <div class="voice-lobby-head">
        <div class="voice-lobby-info">
          <span class="voice-lobby-title">
            <Icon name={stage ? 'stage' : 'voice'} size={16} />
            <span>{countText}</span>
          </span>
          {v?.status && <span class="voice-lobby-status">{v.status}</span>}
          {!accountId && !off && <span class="voice-lobby-note">No account here can join its voice. This is the channel's text chat.</span>}
        </div>
        {other && remoteCall.value !== other ? (
          <button class="voice-lobby-btn" onClick={moveHere} data-track="move call">
            <Icon name="phone" size={16} />
            Move here
          </button>
        ) : accountId ? (
          <button class="voice-lobby-btn join" onClick={join} data-track="voice lobby join">
            <Icon name={stage ? 'stage' : 'voice'} size={16} />
            {stage ? 'Join stage' : 'Join voice'}
          </button>
        ) : off ? (
          <button
            class="voice-lobby-btn unable"
            aria-disabled="true"
            onClick={() =>
              toast(
                {
                  kind: 'info',
                  title: 'No call from here now',
                  body: `${off.join(' and ')} ${off.length === 1 ? 'is' : 'are'} not online: calls need ${off.length === 1 ? 'it' : 'one of them'} connected`,
                },
                4000,
              )
            }
            data-track="call unable"
          >
            <Icon name="phone" size={16} />
            Offline
          </button>
        ) : null}
      </div>

      {members.length > 0 && (
        <ul class="voice-lobby-members" data-voice={c.id}>
          {members.map((m) => {
            const marks = callMarks(null, { id: m.identityId, muted: m.muted, deafened: m.deafened });
            return (
              <li key={m.identityId} class="voice-lobby-member" title={`${marks.name}${m.muted ? ' (muted)' : ''}${m.deafened ? ' (deafened)' : ''}${m.video ? ' (camera on)' : ''}${m.streaming ? ' (live)' : ''}`}>
                <CallAvatar {...marks} size={34} />
                <span class="voice-lobby-name">{marks.name}</span>
                {m.streaming && <span class="live-tag">LIVE</span>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
