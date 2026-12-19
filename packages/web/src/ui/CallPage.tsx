/**
 * The Main Call Page (docs/calls.md "The main call page"): the foreground surface for an active call across 1:1 DMs,
 * group chats, server voice channels and phone stages. Full screen on a phone, in the center pane on a computer
 * (leaving the rail and sidebar live). Pressing Back, swiping back, or pressing Escape minimizes it into the
 * background (CallBar on phone, sidebar Dock on desktop) without hanging up; the large End / Leave button lives
 * anchored at the bottom thumb zone.
 */
import './Call.css';
import './CallPage.css';
import { useEffect, useState } from 'preact/hooks';
import { NETWORK_META } from '@dither-chat/protocol';
import { android } from '../android.ts';
import { type ActiveCall, callCan, callControls, callName, callNetwork, callRole, callStatus, isCallSelf, leaveCall, setMuted, watchStream } from '../call.ts';
import { callKindOf, callPageOpen, isCallChat, isCallPerson } from '../callState.ts';
import { communitiesOf, convTitle, faceOf } from '../model.ts';
import { homeRoute } from '../opening.ts';
import { phone, useLayer, useOverlay } from '../phone.ts';
import { db, go, metaRev, route } from '../state.ts';
import { CallAvatar, callMarks } from './CallAvatar.tsx';
import { CallControls, CallEffects } from './CallControls.tsx';
import { CallPageSlot, callHasVideo } from './CallSlot.tsx';
import { Icon } from './icons.tsx';
import { lazyChunk } from './lazy.ts';

const panelChunk = lazyChunk(() => import('./CallPanel.tsx'));
const roomChunk = lazyChunk(() => import('./CallRoom.tsx'));

/** Media toggles on the big bottom deck: Leave and Stage word actions sit in their own dedicated rows. */
const DECK_EXCEPT = ['leave', 'speak', 'listen'] as const;

/** Transient Escape/swipe-blocking overlay while connecting so no `history.pushState` cancels Android WebView's mic permission prompt. */
function ConnectingOverlay({ onClose }: { onClose: () => void }) {
  useOverlay(onClose);
  return null;
}

/** Back/Escape layer for the Main Call Page once past 'connecting'. */
function CallPageLayer({ onClose }: { onClose: () => void }) {
  useLayer(onClose);
  return null;
}

/** While the in-page People/Settings drawer is open, Back/Escape closes the drawer before minimizing the call page. */
function DrawerLayer({ onClose }: { onClose: () => void }) {
  useLayer(onClose);
  return null;
}

/** Find the peer to feature in a 1:1 audio hero: live participant first, else the DM's known peer while connecting. */
function dmPeer(call: ActiveCall) {
  const live = call.participants.find((p) => !isCallSelf(call, p.id));
  if (live) return { participant: live, marks: callMarks(call, live) };
  const c = db.conversations.get(call.conversationId);
  const selfId = db.accounts.get(call.accountId)?.selfIdentityId;
  const peerIdent = c?.participantIds.find((id) => id !== selfId);
  if (peerIdent) {
    const f = faceOf(peerIdent);
    return { participant: null, marks: { id: f.id, name: callName(peerIdent), picture: f.url, speaking: false, level: 0, badge: null } };
  }
  const person = c?.peerPersonId ? db.persons.get(c.peerPersonId) : null;
  const name = person?.name ?? (c ? convTitle(c) : 'Call');
  return { participant: null, marks: { id: person?.id ?? call.conversationId, name, picture: person?.avatar ?? c?.avatar ?? null, speaking: false, level: 0, badge: null } };
}

export function CallPage({ call, now }: { call: ActiveCall; now: number }) {
  metaRev.value; // names, avatars, communities and account capabilities change without `call` changing
  const [drawer, setDrawer] = useState(false);
  const isPhone = phone.value;
  const c = db.conversations.get(call.conversationId);
  const kind = callKindOf(call, c);
  // A group can have just two people. Keep its buttons in place as people come and go.
  const deafenInHeader = isPhone && kind === 'dm';
  const hasVideo = callHasVideo.value;
  const status = callStatus(call, now);
  const net = NETWORK_META[callNetwork(call)]?.name ?? callNetwork(call);
  const space = c && c.shape !== 'direct' ? communitiesOf(c)[0]?.name : undefined;
  const title = kind === 'stage' && call.stage?.topic ? call.stage.topic : c ? convTitle(c) : 'Call';
  const role = callRole(call);
  const stageAudience = kind === 'stage' && role !== 'speaker';

  const minimize = () => {
    setDrawer(false);
    callPageOpen.value = false;
  };

  // Close drawer if the call switches conversation or ends.
  useEffect(() => {
    setDrawer(false);
  }, [call.conversationId]);

  const Panel = panelChunk.use(drawer).mod?.CallPanel ?? null;
  const Room = roomChunk.use(kind === 'stage').mod?.CallRoom ?? null;

  const openChat = () => {
    const r = route.value;
    const shownConv = 'conv' in r ? (r.conv ?? null) : null;
    const shownPerson = 'person' in r ? (r.person ?? null) : null;
    if (isCallChat(shownConv, call.conversationId) || isCallPerson(shownPerson, call.conversationId)) {
      minimize();
      return;
    }
    go(c ? homeRoute(c) : { view: 'inbox', conv: call.conversationId });
  };

  const controls = callControls(call);
  const stageWords = controls.filter((x) => x.kind === 'speak' || x.kind === 'listen');
  const audio = android?.audio.value;
  const fixedAudio = audio?.routes.length === 1 && audio.current === audio.routes[0]?.id ? audio.routes[0]?.name : null;

  const endLabel = kind === 'dm' ? 'End call' : stageAudience ? 'Leave quietly' : 'Leave';
  // The audio portrait already shows the full wait. Video replaces it, so keep the wait in the header then.
  const subParts = status.phase === 'live'
    ? [status.text, space ?? net, fixedAudio, call.listenOnly ? 'Listening only' : null].filter(Boolean)
    : [kind === 'dm' && !hasVideo ? net : status.text];
  const hero = kind === 'dm' ? dmPeer(call) : null;
  const canWatchPeer = !!hero?.participant?.streaming && callCan('watchStreams');
  const watchingPeer = !!(hero?.participant && call.self?.watching?.includes(hero.participant.id));

  return (
    <section
      class={`call-page call-page-${kind} ${hasVideo ? 'with-video' : ''}`}
      role={isPhone ? 'dialog' : 'region'}
      aria-modal={isPhone ? 'true' : undefined}
      aria-label={`Call: ${title}`}
      data-overlay=""
      data-call-page={call.conversationId}
      data-call-kind={kind}
      data-call-phase={call.phase}
      data-call-connected={call.self?.connected || call.timing.connected !== undefined ? '1' : undefined}
      data-call-stats={call.stats ? JSON.stringify(call.stats) : undefined}
      data-call-timing={JSON.stringify(call.timing)}
    >
      {call.phase === 'connecting' ? <ConnectingOverlay onClose={minimize} /> : <CallPageLayer onClose={minimize} />}
      <header class="call-page-head">
        <div class="call-page-head-actions">
          <button class="call-page-hbtn call-page-back" onClick={minimize} aria-label="Back to app (keep call in background)" title="Back (keep call in background)" data-track="call page: back">
            <Icon name={isPhone ? 'chevronLeft' : 'back'} size={20} />
          </button>
          {deafenInHeader && <CallControls call={call} only={['deafen']} track="call page" iconSize={20} />}
        </div>
        <div class="call-page-title">
          <b>{title}</b>
          <small class={`call-page-sub ${status.phase}`}>
            <span class={`call-dot ${status.phase === 'reaching' ? 'connecting' : status.phase}`} />
            <span class="call-page-sub-text">{subParts.join(' · ')}</span>
          </small>
          {status.hint &&
            (status.hintAction === 'retryUnmute' ? (
              <button class="call-page-hint call-page-hint-btn" onClick={() => setMuted(false)} data-track="call retry unmute">
                {status.hint}
              </button>
            ) : (
              <small class="call-page-hint">{status.hint}</small>
            ))}
        </div>
        <div class="call-page-head-actions">
          <button
            class={`call-page-hbtn ${drawer ? 'on' : ''}`}
            onClick={() => setDrawer(!drawer)}
            aria-expanded={drawer}
            aria-label={kind === 'dm' ? 'Call options and stats' : 'People, volume and soundboard'}
            title={kind === 'dm' ? 'Call options' : 'People and options'}
            data-track="call page: people"
          >
            <Icon name={kind === 'dm' ? 'more' : 'users'} size={18} />
            {kind !== 'dm' && call.participants.length > 0 && <span class="call-page-count">{call.participants.length}</span>}
          </button>
          <button class="call-page-hbtn" onClick={openChat} aria-label="Open chat" title="Open chat (call stays in background)" data-track="call page: chat">
            <Icon name="chat" size={18} />
          </button>
        </div>
      </header>

      <div class="call-page-stage">
        <CallEffects effects={call.effects} />
        {kind === 'stage' ? (
          Room ? (
            <Room call={call} embedded />
          ) : (
            <div class="call-page-loading" role="status">
              Opening the stage…
            </div>
          )
        ) : hasVideo ? (
          <CallPageSlot />
        ) : kind === 'dm' && hero ? (
          <div class="call-page-hero">
            <CallAvatar {...hero.marks} size={isPhone ? 124 : 140} />
            <h2 class="call-page-hero-name">{hero.marks.name}</h2>
            <p class="call-page-hero-state">
              {status.phase !== 'live'
                ? status.text
                : hero.marks.speaking
                  ? 'Speaking'
                  : hero.participant
                    ? `${status.text} · ${net}`
                    : 'Waiting for them to join…'}
            </p>
            {canWatchPeer && hero.participant && (
              <button class={`chip-btn call-page-watch ${watchingPeer ? 'on' : ''}`} onClick={() => void watchStream(hero.participant!.id, !watchingPeer)} data-track={watchingPeer ? 'stop watching stream' : 'watch stream'}>
                {watchingPeer ? 'Stop watching' : 'Watch screen'}
              </button>
            )}
          </div>
        ) : (
          <div class="call-page-grid-wrap">
            {call.participants.length === 0 ? (
              <div class="call-page-hero">
                <p class="call-page-hero-state">{status.phase === 'live' ? 'Waiting for others to join…' : status.text}</p>
              </div>
            ) : (
              <ul class={`call-page-grid ${call.participants.length <= 4 ? 'few' : ''}`}>
                {call.participants.map((p) => {
                  const self = isCallSelf(call, p.id);
                  const marks = callMarks(call, p);
                  const canWatch = p.streaming && !self && callCan('watchStreams');
                  const watching = !!call.self?.watching?.includes(p.id);
                  return (
                    <li key={p.id} class={`call-page-tile ${marks.speaking ? 'speaking' : ''}`} data-who={p.id}>
                      <button class="call-page-tile-btn" onClick={() => !self && setDrawer(true)} disabled={self} aria-label={`${self ? `${marks.name} (you)` : marks.name}${marks.speaking ? ', speaking' : ''}`}>
                        {p.streaming && <span class="live-tag call-page-live">LIVE</span>}
                        <CallAvatar {...marks} size={isPhone ? 56 : 64} />
                        <span class="call-page-tile-name">{self ? 'You' : marks.name}</span>
                      </button>
                      {canWatch && (
                        <button class={`chip-btn call-page-watch ${watching ? 'on' : ''}`} onClick={() => void watchStream(p.id, !watching)} data-track={watching ? 'stop watching stream' : 'watch stream'}>
                          {watching ? 'Stop' : 'Watch'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      <footer class="call-page-deck">
        {kind === 'stage' && (
          <p class={`call-page-note ${role === 'invited' ? '' : 'sr-only'}`} role="status">
            {role === 'invited' ? "You're invited to speak" : ''}
          </p>
        )}
        {stageWords.length > 0 && (
          <div class="call-page-stage-words">
            <CallControls call={call} only={['speak', 'listen']} track="call page" />
          </div>
        )}
        <div class="call-page-controls">
          <CallControls call={call} except={deafenInHeader ? [...DECK_EXCEPT, 'deafen'] : DECK_EXCEPT} track="call page" words iconSize={isPhone ? 24 : 22} />
        </div>
        <div class="call-page-end-row">
          <button
            class={`call-btn leave call-page-end ${stageAudience ? 'quiet' : ''}`}
            onClick={() => leaveCall()}
            aria-label={endLabel}
            title={endLabel}
            data-track="call page: leave"
          >
            <Icon name="phoneOff" size={isPhone ? 24 : 20} />
            <span>{endLabel}</span>
          </button>
        </div>
      </footer>

      {drawer && (
        <>
          <DrawerLayer onClose={() => setDrawer(false)} />
          <div class="call-page-drawer-back" onClick={() => setDrawer(false)} aria-hidden="true" />
          <section class="call-page-drawer" role="dialog" aria-label="Call details and people">
            <div class="call-page-drawer-head">
              <b>{kind === 'dm' ? 'Call options' : `In the call · ${call.participants.length}`}</b>
              <button class="call-page-hbtn" onClick={() => setDrawer(false)} aria-label="Close">
                <Icon name="x" size={18} />
              </button>
            </div>
            {Panel ? <Panel call={call} /> : <div class="call-dock-body call-empty">Loading…</div>}
          </section>
        </>
      )}
    </section>
  );
}
