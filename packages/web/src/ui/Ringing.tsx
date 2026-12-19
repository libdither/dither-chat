/**
 * Calls ringing you (ringing.ts, docs/calls.md "Ringing"): a card per call, over everything, with Answer where this
 * account can join calls from here and Decline where it can stop the ringing; else where to answer it. It goes when
 * the call stops ringing for you, answered or declined on any device.
 */
import './Call.css';
import './Ringing.css';
import { useState } from 'preact/hooks';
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

function RingCard({ c, full, onPeek }: { c: P.CallView; full: boolean; onPeek?: () => void }) {
  metaRev.value;
  const caller = who(c.callerId);
  const conv = db.conversations.get(c.conversationId);
  const where = conv && conv.shape === 'group' ? ` in ${convTitle(conv)}` : '';
  const net = NETWORK_META[c.network]?.name ?? c.network;
  const kindText = `Incoming ${net} ${c.video ? 'video call' : 'call'}${where}`;
  if (full) {
    return (
      <div class="ring-card ring-full" role="alertdialog" aria-modal="true" aria-label={`${caller.name} is calling`} data-overlay="" data-call={c.id}>
        <div class="ring-full-top">
          <span class="ring-full-kind">{c.video ? 'Incoming video call' : 'Incoming call'}</span>
          <button
            class="ring-full-chat"
            onClick={() => {
              onPeek?.();
              go({ view: 'inbox', conv: c.conversationId });
            }}
            aria-label="Open chat"
            title="Open the chat"
          >
            <Icon name="chat" size={18} />
          </button>
        </div>
        <div class="ring-full-body">
          <span class="ring-face ring-face-full">
            <Avatar id={caller.personId ?? c.callerId ?? c.id} name={caller.name} url={caller.avatar} size={124} network={c.network} />
          </span>
          <b class="ring-full-name">{caller.name}</b>
          <small class="ring-full-sub">{`${net}${where}`}</small>
        </div>
        <div class="ring-buttons ring-full-buttons">
          {c.canDecline && (
            <span class="ring-full-action">
              <button class="call-btn leave" data-track="decline call" onClick={() => void decline(c)} aria-label="Decline" title="Decline">
                <Icon name="phoneOff" size={28} />
              </button>
              <span class="ring-full-label" aria-hidden="true">Decline</span>
            </span>
          )}
          {c.canAnswer && (
            <span class="ring-full-action">
              <button class="call-btn answer" data-track="answer call" onClick={() => answer(c)} aria-label="Answer" title="Answer">
                <Icon name="phone" size={28} />
              </button>
              <span class="ring-full-label" aria-hidden="true">Answer</span>
            </span>
          )}
        </div>
      </div>
    );
  }
  return (
    <div class="ring-card" role="alertdialog" aria-label={`${caller.name} is calling`} data-call={c.id}>
      <button class="ring-who" onClick={() => go({ view: 'inbox', conv: c.conversationId })} title="Open the chat">
        <span class="ring-face">
          <Avatar id={caller.personId ?? c.callerId ?? c.id} name={caller.name} url={caller.avatar} size={48} network={c.network} />
        </span>
        <span class="ring-text">
          <b>{caller.name}</b>
          <small>{kindText}</small>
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

/** Every call ringing you now. On a phone, the first answerable call takes full screen; external rings stay compact cards. */
export function RingCards() {
  rev.value;
  const [peeked, setPeeked] = useState<string | null>(null);
  const call = activeCall.value;
  const ringing = ringingCalls().filter((c) => call?.phase === 'ended' || c.id !== call?.answer);
  if (!ringing.length) return null;
  const activePeek = peeked && ringing.some((c) => c.id === peeked) ? peeked : null;
  const fullId = phone.value ? ringing.find((c) => c.canAnswer && c.id !== activePeek)?.id : undefined;
  return (
    <section class={`ring-cards ${fullId ? 'ring-has-full' : ''}`} aria-label="Calls ringing you">
      {ringing.map((c) => (
        <RingCard key={c.id} c={c} full={c.id === fullId} onPeek={() => setPeeked(c.id)} />
      ))}
    </section>
  );
}

/** Who is in a voice channel, and its status line, for its row and its page. Nothing when nobody is and it has none. */
export function VoicePeople({ conversationId, size = 18, names, class: cls = '', style }: { conversationId: string; size?: number; names?: boolean; class?: string; style?: Record<string, string> }) {
  metaRev.value; // names and pictures change without the channel's members changing
  const v = voice.value.get(conversationId);
  const call = activeCall.value?.conversationId === conversationId && activeCall.value.phase !== 'ended' ? activeCall.value : null;
  // When in the call here, fall back to or merge the call's own participants (so the channel stays accurate even with adversarial voice presence off).
  const members: P.VoiceChannelView['members'][number][] = v ? [...v.members] : [];
  if (call) {
    const seen = new Set(members.map((m) => m.identityId));
    for (const p of call.participants) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      members.push({ identityId: p.id, muted: p.muted, deafened: p.deafened, video: !!p.video, streaming: !!p.streaming });
    }
  }
  const status = v?.status ?? null;
  if (!members.length && !status) return null;
  return (
    <span class={`voice-people ${cls}`} style={style} data-voice={conversationId}>
      {status && <span class="voice-status">{status}</span>}
      {members.map((m) => {
        // In the call you're in here, the call's own word on them (speaking, held); else what the channel says.
        const inCall = call?.participants.find((p) => p.id === m.identityId);
        const marks = callMarks(inCall ? call : null, inCall ?? { id: m.identityId, muted: m.muted, deafened: m.deafened });
        const muted = inCall ? inCall.muted : m.muted;
        const deafened = inCall ? inCall.deafened : m.deafened;
        const video = inCall ? !!inCall.video : m.video;
        const streaming = inCall ? !!inCall.streaming : m.streaming;
        return (
          <span key={m.identityId} class="voice-person" title={`${marks.name}${muted ? ' (muted)' : ''}${deafened ? ' (deafened)' : ''}${video ? ' (camera on)' : ''}${streaming ? ' (live)' : ''}`}>
            <CallAvatar {...marks} size={size} />
            {names && <span class="voice-name">{marks.name}</span>}
            {streaming && <span class="live-tag">LIVE</span>}
          </span>
        );
      })}
    </span>
  );
}
