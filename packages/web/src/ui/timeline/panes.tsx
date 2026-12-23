import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { activeCall } from '../../callState.ts';
import { setDraftReply } from '../../composerDrafts.ts';
import { startableIdentities } from '../../direct.ts';
import { postMessageKey } from '../../feed.ts';
import { convById, isMailPlace, isMailThread, loadMailThread, mailThread, threadsFailed } from '../../mail/chats.ts';
import { openSubject } from '../../mail/threadReply.ts';
import { chatPersonOf, composerSender, convLabel, convTitle, directsOf, frozenPlaceOf, personRouteOf, sendingAccounts, threadWords } from '../../model.ts';
import { reactionContext } from '../../reactions.ts';
import { heldRequest } from '../../requestsSummary.ts';
import {
  accountsRev,
  convNamesRev,
  convRev,
  db,
  editing,
  go,
  identitiesRev,
  isSelfIdentity,
  pref,
  requestsRev,
  setPrefs,
  spacesRev,
  timelineKey,
} from '../../state.ts';
import { channelView, channelViews, setChannelView, type ChannelView, viewLabel } from '../../stream.ts';
import { mailRev } from '../../versions.ts';
import { ActivityStrip } from '../ActivityStrip.tsx';
import { Empty } from '../bits.tsx';
import { CallRoomLazy, roomCall, roomHasChat, roomSide, RoomSwitch } from '../CallRoomLazy.tsx';
import { Composer } from '../composer/Composer.tsx';
import { DropPane } from '../composer/DropPane.tsx';
import { composerBlocker, editorIn, heldSubjects, MailBox, mailPost } from '../composer/mail.tsx';
import { useDraftReply } from '../composer/reply.tsx';
import { TimerLabel } from '../Disappearing.tsx';
import { FeedViewLazy, FollowChatLazy, PostsListLazy, ThreadLazy } from '../feed/lazy.tsx';
import { useFrozenParts } from '../FrozenPartsLazy.tsx';
import { Icon } from '../icons.tsx';
import { lazyChunk } from '../lazy.ts';
import { Loading } from '../Loader.tsx';
import { MailDraftPillLazy } from '../mail/lazy.tsx';
import { BackBar, DraftPillButton, MailThreadHeader, MailThreadLead, ReplySubject, SubjectChip, threadPlaceholder } from '../MailChat.tsx';
import { badgeShows, focusedPair, focusPair, loadChat, PairLead, SendAsLead, setView, viewOf } from '../Pairs.tsx';
import { openPaletteLazy as openPalette } from '../paletteOpen.tsx';
import { ForumLazy } from '../ThreadsLazy.tsx';
import { TypingBar } from '../Typing.tsx';
import { ConvHeader } from './header.tsx';
import { LinkBannerLazy, RequestBarLazy, RequestSentNoteLazy } from './requests.tsx';
import { Timeline } from './window.tsx';

const voiceLobbyChunk = lazyChunk(() => import('../VoiceLobby.tsx'));
function VoiceLobbyLazy({ c }: { c: P.ConversationView }) {
  const C = voiceLobbyChunk.use(true).mod?.VoiceLobby;
  return C ? <C c={c} /> : null;
}

const callSlotChunk = lazyChunk(() => import('../CallSlot.tsx'));
// redraws: activeCall signal drives call state; fillsPage only runs during an active call.
function CallSlotHost({ c, children }: { c: P.ConversationView; children: ComponentChildren }) {
  const hasCall = !!activeCall.value;
  const mod = callSlotChunk.use(hasCall).mod;
  const fills = hasCall && !!mod?.fillsPage(c);
  return (
    <>
      {hasCall && mod && <mod.CallSlot c={c} />}
      {!fills && children}
    </>
  );
}

export function firstUnread(convs: P.ConversationView[]): number | null {
  const ts = convs.flatMap((c) => c.vantages.filter((v) => v.unread > 0).map((v) => v.lastReadTs ?? 0));
  return ts.length ? Math.min(...ts) : null;
}

/** Signal's conversations exist only from the first message on, which is worth saying while there is none. */
function NotStartedNote({ c }: { c: P.ConversationView }) {
  if (c.network !== 'signal' || c.shape !== 'direct' || c.lastMessage) return null;
  return <div class="voice-note"><Icon name="info" size={14} /> Nothing exists on Signal yet. {convTitle(c)} sees this conversation when you send the first message.</div>;
}

/**
 * A conversation's page. A DM with someone you reach by several routes is their chat (PersonChat), whichever DM of
 * theirs the address names: the page is the same, and sends through that DM.
 */
export function ConversationPane({ convId, onBack, focus }: { convId: string; onBack?: () => void; focus?: string }) {
  // An email route or a mail thread is a conversation too (mail/chats.ts); a thread the page does not hold loads.
  const c = convById(convId);
  if (c) convRev(c.id).value;
  else convNamesRev.value;
  if (isMailPlace(convId) || c?.shape === 'direct') mailRev.value;
  identitiesRev.value;
  accountsRev.value;
  useEffect(() => {
    if (!c && isMailThread(convId)) void loadMailThread(convId);
  }, [convId, !c]);
  if (!c && isMailThread(convId)) {
    const failed = threadsFailed.get(convId);
    return failed ? (
      <section class="pane">
        <Empty icon="mail" title="This thread did not load">
          {failed}{' '}
          <button class="link-btn" onClick={() => void loadMailThread(convId)}>
            Try again
          </button>
        </Empty>
      </section>
    ) : (
      <section class="pane">
        <Loading fill label="Loading the thread…" />
      </section>
    );
  }
  // A thread between you and one person, opened from a mail list or a link, is part of their chat.
  const t = isMailThread(convId) ? mailThread(convId) : undefined;
  const route = t ? personRouteOf(t) : null;
  const via = route ? chatPersonOf(route) : null;
  if (route && via) return <PersonChat person={via} directs={directsOf(via.id)} at={route} openedThread={convId} onBack={onBack} msg={focus} />;
  const person = chatPersonOf(c);
  if (c && person) return <PersonChat person={person} directs={directsOf(person.id)} at={c} onBack={onBack} msg={focus} />;
  return <PlainPane convId={convId} onBack={onBack} focus={focus} />;
}

function PlainPane({ convId, onBack, focus }: { convId: string; onBack?: () => void; focus?: string }) {
  const c = convById(convId);
  if (c) convRev(c.id).value;
  else convNamesRev.value;
  if (isMailPlace(convId)) mailRev.value;
  spacesRev.value;
  accountsRev.value;
  requestsRev.value;
  identitiesRev.value;
  const tkey = timelineKey('c', convId);
  const reply = useDraftReply(convId);
  const setReply = useCallback((m: P.MessageView | null) => setDraftReply(convId, m), [convId]);
  const unreadAt = useMemo(() => (c ? firstUnread([c]) : null), [convId]);
  useEffect(() => void (!isMailPlace(convId) && reactionContext(convId)), [convId]);
  const frozenPlace = c ? frozenPlaceOf(c) : null;
  const fp = useFrozenParts(!!frozenPlace);
  if (!c) return <Empty icon="groups" title="Conversation not found" />;
  // A mail thread as a chat of its own (mail/chats.ts): everyone on it answered, from the box.
  if (isMailThread(c.id))
    return (
      <DropPane class="mail-thread-pane">
        <MailThreadHeader c={c} onBack={onBack} />
        <BackBar place={c.id} />
        <Timeline tkey={tkey} convIds={[c.id]} onReply={setReply} firstUnreadTs={unreadAt} focus={focus} />
        <TypingBar
          convIds={[c.id]}
          tkey={tkey}
          lead={
            !editorIn(c.id) && (
              <>
                <MailThreadLead c={c} tkey={tkey} reply={reply} />
                <MailDraftPillLazy place={c.id} threads={[c.id]} Draw={DraftPillButton} />
              </>
            )
          }
        />
        <MailBox tkey={tkey} timeline={tkey} targets={{ convId: c.id }} placeholder={threadPlaceholder(c.id)} reply={reply} clearReply={() => setReply(null)} disabledReason={composerBlocker(c)} post={mailPost(c.id, tkey, reply)} />
      </DropPane>
    );
  // A network's notifications about you: cards, and no composer (docs/feed.md).
  if (c.variant === 'feed')
    return (
      <section class="pane feed-pane">
        <ConvHeader c={c} onBack={onBack} />
        <BackBar place={c.id} />
        <FeedViewLazy c={c} />
      </section>
    );
  // The public posts the hub logged (docs/feed.md "Threads"): a message opens its thread; else the list of them.
  if (c.variant === 'posts')
    return focus ? (
      <ThreadLazy postKey={postMessageKey(focus)} onBack={onBack} />
    ) : (
      <section class="pane feed-pane">
        <ConvHeader c={c} onBack={onBack} />
        <BackBar place={c.id} />
        <PostsListLazy c={c} />
      </section>
    );
  // A post you follow (docs/feed.md "Following a post"): its thread, what came since it was read marked new.
  if (c.variant === 'follow') return <FollowChatLazy c={c} onBack={onBack} />;
  // A channel with threads shows its stream, its thread cards or its own messages (stream.ts, docs/threads.md).
  const shows = channelView(c);
  if (shows === 'stream') return <StreamLazy key={c.id} c={c} onBack={onBack} focus={focus} />;
  const accounts = sendingAccounts(c);
  const sendAsValue = composerSender(accounts, pref('sendAs')[c.id])?.id;
  const voice = c.variant === 'voice' || c.variant === 'stage';
  const held = heldRequest(db.requests, c.id);
  // A chat with one person: when they are likely to answer you, at the typing line's end (docs/profile.md "When they answer").
  const peer = c.shape === 'direct' && c.peerPersonId ? db.persons.get(c.peerPersonId) : undefined;
  // A stage you are in is a room (docs/calls.md "The room view"): beside the chat on a wide pane, a Room / Chat switch
  // on a narrow one (a container query on .room-pane), only the room where there is no chat.
  const room = roomCall(c);
  const chat = !room || roomHasChat(c);
  const body = chat && (
    <>
      <ViewSwitch c={c} shows={shows} />
      {!held && c.pending && <LinkBannerLazy c={c} />}
      {/* A forum's or media channel's messages are its posts (ui/Threads.tsx, docs/threads.md), as are a channel's
          threads when its switch says so. */}
      {shows === 'cards' ? (
        <ForumLazy key={c.id} c={c} />
      ) : (
        <>
          {/* Voice and stage channels show a lobby preview with live participants and Join above their text chat. */}
          {voice && !room && <VoiceLobbyLazy c={c} />}
          <ActivityStrip conversationId={c.id} />
          {/* Opened from a row in someone's chat (ui/TheirGroups.tsx): back to them. */}
          <BackBar place={c.id} />
          <NotStartedNote c={c} />
          <Timeline tkey={timelineKey('c', c.id)} convIds={[c.id]} onReply={setReply} firstUnreadTs={unreadAt} focus={focus} />
        </>
      )}
      {!held && !frozenPlace && shows !== 'cards' && <RequestSentNoteLazy c={c} />}
      <TypingBar
        convIds={[c.id]}
        tkey={timelineKey('c', c.id)}
        awaited={peer ? { who: peer.id, name: peer.name, last: c.lastMessageAt } : undefined}
        lead={
          !held &&
          !frozenPlace &&
          (accounts.length > 1 ? (
            <>
              <SendAsLead c={c} accounts={accounts} value={sendAsValue!} onPick={(v) => setPrefs({ sendAs: { ...pref('sendAs'), [c.id]: v } })} />
              <TimerLabel conv={c} accountId={sendAsValue} />
            </>
          ) : (
            <TimerLabel conv={c} accountId={sendAsValue} alone />
          ))
        }
      />
      {held ? (
        <RequestBarLazy r={held} />
      ) : frozenPlace ? (
        fp && <fp.FrozenBar {...frozenPlace} />
      ) : shows === 'cards' ? null : (
        <Composer
          targets={{ convId: c.id, accountId: sendAsValue }}
          timeline={tkey}
          placeholder={`Message ${c.shape === 'direct' ? convTitle(c) : convLabel(c)}`}
          reply={reply}
          clearReply={() => setReply(null)}
          disabledReason={composerBlocker(c, sendAsValue)}
        />
      )}
    </>
  );
  if (room)
    return (
      <DropPane class="room-pane">
        <ConvHeader c={c} onBack={onBack} />
        <RoomSwitch c={c} />
        <div class={`room-split ${chat ? '' : 'alone'}`} data-show={roomSide(c)}>
          <div class="room-col">
            <CallRoomLazy c={c} />
          </div>
          {chat && <div class="room-chat">{body}</div>}
        </div>
      </DropPane>
    );
  // The call's own chat: the call window's slot under the header (docked, or the whole page for Fill).
  return (
    <DropPane>
      <ConvHeader c={c} onBack={onBack} />
      <CallSlotHost c={c}>{body}</CallSlotHost>
    </DropPane>
  );
}

// A channel's stream is a chunk of its own (ui/Stream.tsx), loaded the first time one opens.
const streamParts = lazyChunk(() => import('../Stream.tsx'));

function StreamLazy({ c, onBack, focus }: { c: P.ConversationView; onBack?: () => void; focus?: string }) {
  convRev(c.id).value; // whether the channel has threads yet, for its switch
  const [m, setM] = useState(streamParts.current());
  useEffect(() => {
    if (!m) streamParts.load().then(setM, () => {});
  }, []);
  if (m) return <m.StreamPane c={c} onBack={onBack} focus={focus} />;
  return (
    <section class="pane stream-pane">
      <ConvHeader c={c} onBack={onBack} />
      <ViewSwitch c={c} shows="stream" />
      <Loading label="Loading messages…" />
    </section>
  );
}

/** Between a channel's stream, its thread cards and its own messages, where it has more than one (stream.ts). */
export function ViewSwitch({ c, shows }: { c: P.ConversationView; shows: ChannelView }) {
  const vs = channelViews(c);
  if (!vs) return null;
  const many = threadWords(c).many;
  return (
    <div class="view-switch" role="tablist" aria-label="Show">
      {vs.map((v) => (
        <button key={v} role="tab" aria-selected={v === shows} class={`view-switch-btn ${v === shows ? 'on' : ''}`} data-track={`channel view ${v}`} onClick={() => setChannelView(c.id, v)}>
          {viewLabel(c, v, many)}
        </button>
      ))}
    </div>
  );
}

/** A person's page: the chat with them. One conversation is that conversation's page; several are one chat over them. */
export function PersonPane({ personId, onBack }: { personId: string; onBack?: () => void }) {
  identitiesRev.value;
  accountsRev.value;
  convNamesRev.value;
  requestsRev.value;
  mailRev.value;
  const person = db.persons.get(personId);
  const directs = directsOf(personId);
  for (const d of directs) convRev(d.id).value;
  if (!person) return <Empty icon="user" title="Person not found" />;
  if (!directs.length) {
    const idents = person.isSelf ? [] : person.identityIds.map((id) => db.identities.get(id)).filter((i): i is P.IdentityView => !!i && !isSelfIdentity(i.id));
    const startable = startableIdentities(idents, db.accounts.values(), (a) => (a.selfIdentityId ? db.identities.get(a.selfIdentityId) : undefined));
    const startChat = () => {
      if (startable.length === 1) void import('../Palette.tsx').then((m) => m.messageSomeone(startable[0].id));
      else if (startable.length > 1) openPalette({ kind: 'reach', key: person.id });
    };
    return (
      <section class="pane">
        <Empty
          icon="user"
          title={`No chats with ${person.name}`}
          actions={
            <>
              {startable.length > 0 && (
                <button class="btn primary" data-track="start chat" onClick={startChat}>
                  <Icon name="send" size={14} /> Start a chat
                </button>
              )}
              <button class={startable.length > 0 ? 'btn ghost' : 'btn primary'} data-track="view profile" onClick={() => go({ view: 'profile', person: person.id })}>
                <Icon name="user" size={14} /> View profile
              </button>
            </>
          }
        >
          {startable.length > 0 ? 'Start a direct conversation or open their profile.' : 'No direct chat history yet. Open their profile to see their accounts and shared places.'}
        </Empty>
      </section>
    );
  }
  if (directs.length === 1 && directs[0].network !== 'email') return <PlainPane convId={directs[0].id} onBack={onBack} />;
  return <PersonChat person={person} directs={directs} onBack={onBack} />;
}

/**
 * Someone you reach by several routes (ui/Pairs.tsx, docs/chats.md), as one chat: the page any conversation has,
 * every route interleaved, adding only what the chat needs (chatroutes.ts). `at`: the DM the address names, which
 * messages go through until another route is picked. The list under the name filters to one route without leaving.
 * `msg`: a message to open at, in the interleaved timeline when paging back reaches it, else in its route alone.
 */
// redraws: it reads only these chats, requests and accounts, and directsOf gives a new `directs` when any of those
// changes (model.ts placesMemo).
function PersonChat({ person, directs, at, openedThread, onBack, msg }: { person: P.PersonView; directs: P.ConversationView[]; at?: P.ConversationView; openedThread?: string; onBack?: () => void; msg?: string }) {
  const unreadAt = useMemo(() => firstUnread(directs), [person.id]);
  useEffect(() => void loadChat(person.id), [person.id]);
  // Where a message goes: the route of the message you are editing, else the route in use (Pairs.tsx).
  const ed = editing.value;
  const address = openedThread ?? at?.id;
  const focus = (ed && directs.find((d) => d.id === ed.conversationId)) || focusedPair(person.id, directs, at?.id, address);
  useEffect(() => void (!isMailPlace(focus.id) && reactionContext(focus.id)), [focus.id]);
  // Showing one route's history follows the route you send through, so switching it in the message box switches both.
  const view = viewOf(person.id, directs) !== 'all' ? focus.id : 'all';
  const shown = view === 'all' ? directs : [focus];
  const tkey = view === 'all' ? timelineKey('p', person.id) : timelineKey('c', view);
  // A mail-list row names a particular thread. Never redirect a draft already in this person's box.
  useLayoutEffect(() => {
    openSubject(focus.id, focus.id === at?.id ? openedThread : undefined);
  }, [focus.id, at?.id, openedThread]);
  const reply = useDraftReply(focus.id);
  const draftFlush = useRef<(() => void) | null>(null);
  const focusRef = useRef(focus.id);
  focusRef.current = focus.id;
  const onReply = useCallback(
    (m: P.MessageView) => {
      setDraftReply(m.conversationId, m);
      if (m.conversationId !== focusRef.current) {
        draftFlush.current?.();
        focusPair(person.id, focusRef.current, m.conversationId, address);
      }
    },
    [person.id, address],
  );
  const onFocus = (id: string) => {
    draftFlush.current?.();
    focusPair(person.id, focus.id, id, address);
  };
  const onView = (v: string) => {
    setView(person.id, v);
    if (v !== 'all') onFocus(v);
  };
  // A message too far back to page to: its route alone (the list under the name says so; one pick returns to all).
  const onMissing = () => at && onView(at.id);
  const held = heldRequest(db.requests, focus.id);
  const frozenPlace = frozenPlaceOf(focus);
  const fp = useFrozenParts(!!frozenPlace);
  const body = (
    <>
      {!held && shown.filter((d) => d.pending).map((d) => <LinkBannerLazy key={d.id} c={d} />)}
      <NotStartedNote c={focus} />
      <Timeline
        key={view}
        tkey={tkey}
        convIds={shown.map((d) => d.id)}
        onReply={onReply}
        firstUnreadTs={unreadAt}
        focus={msg}
        chat={{ badge: view === 'all' && badgeShows(directs), onFocus, onMissing }}
      />
      {/* Above the route line so switching to a pending route never moves the switcher. */}
      {!held && !frozenPlace && <RequestSentNoteLazy c={focus} />}
      {/* The route line shares the typing line's row, over the box (docs/chats.md "The message box"). */}
      <TypingBar
        convIds={shown.map((d) => d.id)}
        tkey={tkey}
        awaited={{ who: person.id, name: person.name, last: Math.max(0, ...directs.map((d) => d.lastMessageAt ?? 0)) || null }}
        lead={
          !held &&
          !editorIn(focus.id) && (
            <>
              <PairLead person={person} directs={directs} focus={focus} onFocus={onFocus} />
              {/* An email route: the thread it goes into, or a new subject (MailChat.tsx SubjectChip). */}
              {focus.network === 'email' && !reply && <SubjectChip key={focus.id} routeId={focus.id} subjects={heldSubjects(tkey)} />}
              {focus.network === 'email' && reply?.mail && <ReplySubject m={reply} />}
              {/* A message left in the full editor for one of its threads (ui/mail/Composer.tsx DraftPill). */}
              {isMailPlace(focus.id) && <MailDraftPillLazy place={focus.id} threads={heldSubjects(tkey).map((x) => x.threadId)} address={db.mail.chats.get(focus.id)?.address} Draw={DraftPillButton} />}
            </>
          )
        }
      />
      {held ? (
        <RequestBarLazy r={held} />
      ) : frozenPlace ? (
        fp && <fp.FrozenBar {...frozenPlace} />
      ) : (
        <MailBox
          tkey={isMailPlace(focus.id) ? tkey : null}
          timeline={tkey}
          targets={{ convId: focus.id }}
          draftFlush={draftFlush}
          also={shown.map((d) => d.id)}
          placeholder={focus.network === 'email' ? `Email ${person.name}` : `Message ${person.name}`}
          reply={reply}
          clearReply={() => setDraftReply(focus.id, null)}
          disabledReason={composerBlocker(focus)}
          routed
          post={isMailPlace(focus.id) ? mailPost(focus.id, tkey, reply) : undefined}
        />
      )}
    </>
  );
  // The call's own chat: the call window's slot under the header (docked, or the whole page for Fill).
  return (
    <DropPane>
      <ConvHeader c={focus} onBack={onBack} chat={{ person, directs, all: view === 'all', onView }} />
      <CallSlotHost c={focus}>{body}</CallSlotHost>
    </DropPane>
  );
}
