/**
 * Lightweight call & voice indicators for sidebar rows (`CallMark`, `VoiceNowMark`).
 * Reads only `callState.ts`, `ringing.ts`, `voicenow.ts`, and `voiceplaces.ts` so `call.ts` stays out of startup.
 */
import { computed } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { activeCall } from '../callState.ts';
import { callIn } from '../ringing.ts';
import { voiceNow } from '../voicenow.ts';
import { placesOf } from '../voiceplaces.ts';
import { Icon } from './icons.tsx';
import { memo } from './memo.ts';

/** What a row's mark shows: the call you're in there and whether anyone talks, or a call going on there you're not in. */
const yourCall = computed(() => {
  const call = activeCall.value;
  if (!call || call.phase === 'ended') return null;
  return { conv: call.conversationId, someone: call.participants.some((p) => p.speaking) };
});

function Bars() {
  return (
    <span class="call-mark-bars" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

/** A small sign on a chat row with a call going on: three small bars, green in your call and moving while anyone talks. */
// redraws: subscribes to `yourCall` and `callIn` (activeCalls signal), never reads `db`.
export const CallMark = memo(function CallMark({ convIds }: { convIds: readonly string[] }) {
  const mine = yourCall.value;
  if (mine && convIds.includes(mine.conv)) {
    const words = mine.someone ? 'Your call is here: someone is talking' : 'Your call is here';
    return (
      <span class={`call-mark mine ${mine.someone ? 'speaking' : ''}`} data-call-mark="mine" role="img" title={words} aria-label={words}>
        <Bars />
      </span>
    );
  }
  const going: P.CallView | null = convIds.map((id) => callIn(id)).find((x) => !!x && !x.ringing) ?? null;
  if (!going) return null;
  return (
    <span class="call-mark" data-call-mark="going" role="img" title="A call is going on" aria-label="A call is going on">
      <Bars />
    </span>
  );
});

/**
 * A small speaker on a person's row while they are in a call or a voice channel now (voicenow.ts), its tooltip saying
 * where: "In voice in #hangout · Dither", "In a call with you". The row's own conversations are left out: CallMark shows
 * those. On a voice channel's own row (`channel`), who is in it, unless it is the call you're in.
 */
// redraws: subscribes to `voiceNow` and `yourCall` signals, never reads `db`.
export const VoiceNowMark = memo(function VoiceNowMark({ person, identity, convIds = [], channel }: { person?: string | null; identity?: string | null; convIds?: readonly string[]; channel?: string }) {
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
});
