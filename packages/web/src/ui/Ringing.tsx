/**
 * Calls ringing you (ringing.ts, docs/calls.md "Ringing"): a card per call, over everything, with Answer where this
 * account can join calls from here and Decline where it can stop the ringing; else where to answer it. It goes when
 * the call stops ringing for you, answered or declined on any device.
 */
import './Call.css';
import './Ringing.css';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { applyCalls, ringingCalls, voice } from '../ringing.ts';
import { activeCall } from '../callState.ts';
import { phone } from '../phone.ts';
import { api, db, go, metaRev, pref, rev, toast } from '../state.ts';
import { convTitle, faceOf } from '../model.ts';
import { Avatar } from './bits.tsx';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { Icon } from './icons.tsx';

/** Answer: join the call from this device (a click: the microphone needs it). */
function answer(c: P.CallView) {
  void import('../call.ts').then((m) => m.startCall(c.conversationId, c.accountId, pref('callMode'), { answer: c.id }));
}

/** Decline: the network's own, through the hub; it stops ringing everywhere. Says why when the network refuses. */
async function decline(c: P.CallView) {
  try {
    const r = await api<{ call: P.CallView | null }>(`/api/calls/${c.id}/decline`, { method: 'POST', body: {} });
    if (r.call) applyCalls([r.call]);
  } catch (e: any) {
    toast({ kind: 'error', title: 'Could not decline the call', body: String(e?.message ?? e) });
  }
}

/** Where a call that cannot be answered here is answered. */
function answerElsewhere(c: P.CallView): string {
  return `Answer in ${NETWORK_META[c.network]?.name ?? c.network} on your phone`;
}

function who(identityId: string | null): { name: string; avatar: string | null; personId: string | null } {
  const i = identityId ? db.identities.get(identityId) : undefined;
  const person = i?.personId ? db.persons.get(i.personId) : null;
  return { name: person?.name ?? i?.displayName ?? i?.handle ?? 'Someone', avatar: faceOf(identityId).url, personId: i?.personId ?? null };
}

function RingCard({ c }: { c: P.CallView }) {
  metaRev.value;
  const caller = who(c.callerId);
  const conv = db.conversations.get(c.conversationId);
  const where = conv && conv.shape === 'group' ? ` in ${convTitle(conv)}` : '';
  const net = NETWORK_META[c.network]?.name ?? c.network;
  return (
    <div class="ring-card" role="alertdialog" aria-label={`${caller.name} is calling`} data-call={c.id}>
      <button class="ring-who" onClick={() => go({ view: 'inbox', conv: c.conversationId })} title="Open the chat">
        <span class="ring-face">
          <Avatar id={caller.personId ?? c.callerId ?? c.id} name={caller.name} url={caller.avatar} size={48} network={c.network} />
        </span>
        <span class="ring-text">
          <b>{caller.name}</b>
          <small>
            Incoming {net} {c.video ? 'video call' : 'call'}
            {where}
          </small>
          {!c.canAnswer && <small>{answerElsewhere(c)}</small>}
        </span>
      </button>
      <div class="ring-buttons">
        {c.canDecline && (
          <button class="call-btn leave" data-track="decline call" onClick={() => void decline(c)} aria-label="Decline" title="Decline">
            <Icon name="phoneOff" size={18} />
            {phone.value && 'Decline'}
          </button>
        )}
        {c.canAnswer && (
          <button class="call-btn answer" data-track="answer call" onClick={() => answer(c)} aria-label="Answer" title="Answer">
            <Icon name="phone" size={18} />
            {phone.value && 'Answer'}
          </button>
        )}
      </div>
    </div>
  );
}

/** Every call ringing you now. */
export function RingCards() {
  rev.value;
  const ringing = ringingCalls();
  if (!ringing.length) return null;
  return (
    <section class="ring-cards" aria-label="Calls ringing you">
      {ringing.map((c) => (
        <RingCard key={c.id} c={c} />
      ))}
    </section>
  );
}

/** Who is in a voice channel, and its status line, for its row and its page. Nothing when nobody is and it has none. */
export function VoicePeople({ conversationId, size = 18, names, class: cls = '', style }: { conversationId: string; size?: number; names?: boolean; class?: string; style?: Record<string, string> }) {
  metaRev.value; // names and pictures change without the channel's members changing
  const v = voice.value.get(conversationId);
  if (!v || (!v.members.length && !v.status)) return null;
  const call = activeCall.value?.conversationId === conversationId && activeCall.value.phase !== 'ended' ? activeCall.value : null;
  return (
    <span class={`voice-people ${cls}`} style={style} data-voice={conversationId}>
      {v.status && <span class="voice-status">{v.status}</span>}
      {v.members.map((m) => {
        // In the call you're in here, the call's own word on them (speaking, held); else what the channel says.
        const inCall = call?.participants.find((p) => p.id === m.identityId);
        const marks = callMarks(inCall ? call : null, inCall ?? { id: m.identityId, muted: m.muted, deafened: m.deafened });
        return (
          <span class="voice-person" title={`${marks.name}${m.muted ? ' (muted)' : ''}${m.deafened ? ' (deafened)' : ''}${m.video ? ' (camera on)' : ''}${m.streaming ? ' (live)' : ''}`}>
            <CallAvatar {...marks} size={size} />
            {names && <span class="voice-name">{marks.name}</span>}
            {m.streaming && <span class="live-tag">LIVE</span>}
          </span>
        );
      })}
    </span>
  );
}
