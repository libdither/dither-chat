import './Pairs.css';
import './ChatTimeline.css';
import { isArrivedCopy } from '../arrived.ts';
import { useFrozenParts } from './FrozenPartsLazy.tsx';
import { lazyChunk } from './lazy.ts';
import { useVirtualList } from './virtual.ts';
import type * as P from '@dither-chat/protocol';
import { durationLabel, formatLimitMb, NETWORK_META, RULE_LABEL, RULE_LEVELS, sendBlocker, showsGone, showsInline, type PictureLayout } from '@dither-chat/protocol';
import { effect, signal, useSignal, type Signal } from '@preact/signals';
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createContext, type ComponentChildren } from 'preact';
import { startableIdentities } from '../direct.ts';
import { callDisplay, clock, dayLabel, fullTime, gap, sameDay, since } from '../format.ts';
import { retention } from '../history.ts';
import { isJumbo, renderMarkdown } from '../markdown.ts';
import { activeCall } from '../callState.ts';
import { inviteRef } from '../invites.ts';
import { nextToolbarIndex } from '../menuKeys.ts';
import {
  AUTOMATIC,
  AUTOMATIC_HELP,
  OLDER_RULE,
  OLDER_RULE_HELP,
  RULE_HELP,
  attachmentLimitFor,
  authorName,
  chatPersonOf,
  plainBody,
  convByNative,
  resolvedTopic,
  threadWords,
  convLabel,
  convTitle,
  crumbs,
  directsOf,
  effectiveLevel,
  frozenPlaceOf,
  heldHere,
  netName,
  peerIdentity,
  faceOf,
  personRouteOf,
  ruleIcon,
  ruleName,
  ruleOn,
  selfNameParts,
  visibleAccount,
} from '../model.ts';
import {
  accountsRev,
  convNamesRev,
  convRev,
  db,
  globalRulesRev,
  go,
  identitiesRev,
  isSelfIdentity,
  loadTimeline,
  markRead,
  pending,
  hubSends,
  requestsRev,
  sentHere,
  spacesRev,
  toast,
  pref,
  quoted,
  readMinute,
  route,
  send,
  setPrefs,
  setRule,
  canDelete,
  canEdit,
  deleteMessage,
  deletingIds,
  editDrafts,
  editMessage,
  editing,
  jumpInChat,
  jumpTo,
  savingIds,
  startEditing,
  loadNewer,
  notificationMessage,
  openMessage,
  openProfile,
  toLatest,
  timelineKey,
  timelineRev,
  timelines,
} from '../state.ts';
import { mailRev } from '../versions.ts';
import { convById, isMailPlace, isMailThread, loadMailThread, mailThread, refill, threadsFailed } from '../mail/chats.ts';
import { openPaletteLazy as openPalette } from './paletteOpen.tsx';
import { ElsewhereRows, QuietRunFold, embedSummary, pinAnchor, useHeldState } from './Elsewhere.tsx';
import { BackBar, DraftPillButton, MailSends, MailThreadHeader, MailWords, MailThreadLead, ReplySubject, SubjectChip, SubjectTag, answerEveryone, clearJumpHighlights, jumpHighlightsFor, mailMessageMenu, onlyOf, pickSubject, subjectOf, threadPlaceholder, unshadeMessage } from './MailChat.tsx';
import { mailLinkMenu } from './mail/linkOut.tsx';
import { InPlaceComposerLazy, MailDraftPillLazy, editMailFromChat, mailCompose, mailSlot, openCompose, sendMailFromChat } from './mail/lazy.tsx';
import { reactionContext } from '../reactions.ts';
import { openAbout } from '../opening.ts';
import { Avatar, Empty, FromChips, Menu, NetGlyph, variantIcon } from './bits.tsx';
import { convPresence } from './PresenceDot.tsx';
import { HoverReactions, InsertPicker, ReactionBar } from './Reactions.tsx';
import { useLongPress } from './longpress.ts';
import { DitherMark, Icon } from './icons.tsx';
import { createOriginTracker, nextOriginCue, resetOriginTracker, type OriginCue } from '../originCue.ts';
import { Video } from './Video.tsx';
import { TriageWhy, tierIcon, tierName } from './Marks.tsx';
import { MessageBell } from './MessageBell.tsx';
import { Ticks } from './Ticks.tsx';
import { historyOnMenu, openHistory } from '../messageHistory.ts';
import { markChanged } from '../wordDiff.ts';
import { detailsShown, showDetails, swipeReply } from './Pager.ts';
import { openConv } from '../opening.ts';
import { openAttachment } from './fileopen.tsx';
import { EmojiComplete, insertAtCaret } from './EmojiComplete.tsx';
import { SlashCommandsLazy } from './apps/lazy.tsx';
import { claimSend } from '../apps.ts';
import { MentionComplete } from './MentionComplete.tsx';
import { useChipBox } from './ChipBox.tsx';
import { loadEmoji } from '../emoji.ts';
import { isSticker, Sticker } from './Sticker.tsx';
import { openViewer, Pictures } from './Pictures.tsx';
import { heldByPictures, PictureChip } from './PictureSwitch.tsx';
import { isPicture, onlyPictures, pictureRuns, picturesOf } from '../pictures.ts';
import { pictureLayout } from '../arrange.ts';
import { AttachedFiles, PendingFiles, sendFileOf, useAttached } from './ComposerFiles.tsx';
import {
  draftRepliesRev,
  getDraftReply,
  latestEditableMessage,
  pruneExpiredDrafts,
  routeShowsConversation,
  setDraftReply,
  touchDraftReply,
} from '../composerDrafts.ts';
import { PendingNote } from './PendingNote.tsx';
import { shownSends } from '../sendrows.ts';
import { TypingBar } from './Typing.tsx';
import { WorthMenu } from './ChatWorth.tsx';
import { contextParentsOf, messageInterest } from '../interest.ts';
import { HeadOrb, offline } from './Offline.tsx';
import { DisappearsMark, TimerLabel } from './Disappearing.tsx';
import { createGrowState, syncGrow, useGrow } from './grow.ts';
import { CameraView, SendScreen } from './Attach.tsx';
import type { PanelTab } from './panel/Panel.tsx';
import { captureFile } from '../device.ts';
import { GifPicker, gifSend, mediaOffer, preloadStickers, StickerPicker, stickerInstaller, ViewOnceChip, VoiceButton } from './ComposerMedia.tsx';
import type { GifPick } from './ComposerMediaParts.tsx';
import { CAPTURE_ACCEPT, MEDIA_ACCEPT, opensSendScreen } from '../camera.ts';
import { gifLinkOf, plainGifs } from '../gifs.ts';
import { appKeyboard, closePanel, imeHeight, layerCount, openPanel, panelOpen, panelShown, phone, reducedMotion, touchOnly } from '../phone.ts';
import { composerDone, composerTyped } from '../typing.ts';
import { dismissToast } from '../toasts.ts';
import { noteNewest, noteSeen } from '../activity.ts';
import { onMenu, openMenu, type MenuResult, type MenuSpec } from './menuState.tsx';
import { forwarding } from './forwardState.ts';
import { PollCardLazy, PollMakerLazy } from './PollLazy.tsx';
import { pollMaker } from '../polls.ts';
import { AttachmentNote, ContactCards, MissingFiles, played, QuoteFallback, ReplyQuote, SendFailures, StoryReplyLine, withoutCardLines } from './MessageExtras.tsx';
import { attachmentMenuLazy, conversationMenuLazy, identityMenuLazy, imageMenuLazy, linkMenuLazy, messageMenuLazy, personMenuLazy } from './menusLazy.ts';
import { fileFacts, fileIcon, fileKind, openFileViewer, VIEWABLE } from '../files.ts';
import { desk } from '../desk.ts';
import { android, onNativeCamera } from '../android.ts';
import { counting, markPainted, rendered } from '../perf.ts';
import { memo } from './memo.ts';
import { heldRequest } from '../requestsSummary.ts';
import { ActivityStrip } from './ActivityStrip.tsx';
import { countKey } from '../clicklog.ts';
import { badgeShows, focusedPair, focusPair, headNames, loadChat, PairDropdown, PairLead, RouteTag, SendAsLead, SendLine, setView, viewOf } from './Pairs.tsx';
import { nicknamable, NicknamedName, ownName } from './Nickname.tsx';
import { DitherOrb, Loading } from './Loader.tsx';
import { ANCHOR_EDGE_PX, countArrivedAfter, DropDepth, JUMP_SHOW_PX, jumpPillLabel, ScrollStream, STREAM_SLICE } from '../scrollStream.ts';
import { Slices, whenIdle } from '../slices.ts';
import { calendarOn } from '../plans.ts';
import { PlanChipLazy } from './calendar/lazy.tsx';
import { dayClick, TheirDayHost, TimeStamps } from './TheirTime.tsx';
import { EmbedVideo, RichFoot, RichHead, RichMarks, Veil, Sound, veiled, Voice } from './rich/parts.tsx';
import { ForumLazy } from './ThreadsLazy.tsx';
import { channelView, channelViews, headBefore, setChannelView, viewLabel, type ChannelView } from '../stream.ts';
import { NextUnreadBar, takeQuietOpen } from './NextUnreadLazy.tsx';
import { CallRoomLazy, roomCall, roomHasChat, roomSide, RoomSwitch } from './CallRoomLazy.tsx';
import { ScheduledStrip, useSendExtras } from './SendExtras.tsx';
import { FeedViewLazy, FollowChatLazy, PostsListLazy, SharedPostsLazy, ThreadLazy } from './feed/lazy.tsx';
import { postMessageKey } from '../feed.ts';


// ------------------------------------------------------------------ header

/**
 * Where a place is, under its name: its server and the sections or parent chat in between. The network is the chip
 * before it (FromChips), and a chat's own name is the title, so neither repeats here; nor does "Groups".
 */
function Crumbs({ c }: { c: P.ConversationView }) {
  spacesRev.value;
  convNamesRev.value;
  identitiesRev.value;
  accountsRev.value;
  convRev(c.id).value;
  if (c.parentId) convRev(c.parentId).value;
  const r = route.value;
  const within = r.view === 'space' ? r.space : undefined;
  const cs = crumbs(c, within).filter((x) => x.kind !== 'network' && x.id && x.id !== c.id);
  if (cs.length === 0) return null;
  return (
    <span class="crumbs">
      {cs.map((x, i) => (
        <>
          {i > 0 && <span class="crumb-sep">›</span>}
          {x.kind === 'space' ? (
            <button class="crumb link" data-track="crumb (community)" onClick={() => go({ view: 'space', space: x.id! })}>
              {x.label}
            </button>
          ) : x.kind === 'conversation' ? (
            <button class="crumb link" data-track="crumb (parent)" onClick={() => openConv(db.conversations.get(x.id!)!)}>
              {x.label}
            </button>
          ) : (
            <span class={`crumb ${i === cs.length - 1 ? 'last' : ''}`}>{x.label}</span>
          )}
        </>
      ))}
    </span>
  );
}

/** Per-conversation toggle in the header of groups/channels to fold runs of quieter messages. */
function QuietToggleButton({ convId }: { convId: string }) {
  const map = pref('collapseQuiet') ?? {};
  const on = !!map[convId];
  const toggle = () => {
    const next = { ...map };
    if (on) delete next[convId];
    else next[convId] = true;
    setPrefs({ collapseQuiet: next });
  };
  return (
    <button
      type="button"
      class={`hdr-btn phone-hide ${on ? 'on' : ''}`}
      data-track="collapse quieter messages"
      data-quiet-toggle
      aria-pressed={on}
      title={on ? 'Showing highlights (click to expand all messages)' : 'Collapse quieter messages'}
      aria-label={on ? 'Show all messages' : 'Collapse quieter messages'}
      onClick={toggle}
    >
      <Icon name="sparkles" size={16} />
    </button>
  );
}

/** Live signal while the user holds Shift outside a text box, revealing per-message worth indicators. */
const shiftHeld = signal(false);
let shiftWatchers = 0;

function isEditingFocus(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
}

const syncShift = (e: KeyboardEvent) => {
  const next = e.shiftKey && !isEditingFocus();
  if (shiftHeld.value !== next) shiftHeld.value = next;
};
const clearShift = () => {
  if (shiftHeld.value) shiftHeld.value = false;
};

function useShiftWatcher() {
  useEffect(() => {
    if (shiftWatchers++ === 0) {
      window.addEventListener('keydown', syncShift);
      window.addEventListener('keyup', syncShift);
      window.addEventListener('blur', clearShift);
    }
    return () => {
      if (--shiftWatchers === 0) {
        window.removeEventListener('keydown', syncShift);
        window.removeEventListener('keyup', syncShift);
        window.removeEventListener('blur', clearShift);
        shiftHeld.value = false;
      }
    };
  }, []);
}

/** Compact per-message physical/interest indicator shown only while holding Shift. */
function ShiftWorthPill({ m, self, bot, repliedToSelf }: { m: P.MessageView; self: boolean; bot: boolean; repliedToSelf: boolean }) {
  if (!shiftHeld.value) return null;
  const info = messageInterest(m, { self, bot, repliedToSelf });
  const clickable = !!m.triage;
  const openWhy = (e: MouseEvent) => {
    if (!clickable) return;
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu(
      { x: r.right - 340, y: r.bottom + 4 },
      { label: 'Notification', items: [{ kind: 'row', render: (close) => <TriageWhy m={m} marks={!self} onDone={close} /> }] },
      e.currentTarget as HTMLElement,
    );
  };
  return clickable ? (
    <button
      type="button"
      class={`msg-worth-xray tone-${info.tone}`}
      data-shift-worth={m.id}
      title={`${info.reason} (click for Why breakdown)`}
      onClick={openWhy}
    >
      {info.label}
    </button>
  ) : (
    <span class={`msg-worth-xray tone-${info.tone}`} data-shift-worth={m.id} title={info.reason}>
      {info.label}
    </span>
  );
}

/**
 * A conversation's notification rule, from its header: Automatic (no rule), Always alert, List only or Mute. With no
 * rule of its own, the line under Automatic says what holds: a rule above it, or what the network does here.
 */
function LevelMenu({ c, also }: { c: P.ConversationView; /** A person's other chats, which take the same rule (all chats together). */ also?: P.ConversationView[] }) {
  const eff = effectiveLevel(c);
  // The button says the rule that holds; with none, Automatic. A place muted on its network looks kept to the list.
  const held = eff.rule === 'mentions' ? 'Mentions only' : ruleName(eff.rule);
  const look = eff.rule ?? (eff.level === 'digest' ? 'digest' : 'auto');
  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        // A bell, with a dot where a rule other than Automatic holds; the rule's own icon says which.
        <button class={`hdr-btn level ${look} phone-hide`} data-track="notification level" onClick={toggle} title={`Notifications: ${ruleName(eff.rule)} (${eff.source})`} aria-label={`Notifications: ${held}`}>
          <Icon name={eff.rule ? ruleIcon(eff.rule) : 'bell'} size={16} />
          {eff.rule && <span class="hdr-dot" aria-hidden="true" />}
        </button>
      )}
    >
      {(close) => <LevelItems c={c} also={also} close={close} />}
    </Menu>
  );
}

/** The notification rules, as the header's bell lists them and a phone's ⋯ menu does. */
function LevelItems({ c, also, close }: { c: P.ConversationView; also?: P.ConversationView[]; close: () => void }) {
  const eff = effectiveLevel(c);
  const own = ruleOn('conversation', c.id);
  const com = c.spaceIds[0] ?? (c.parentId ? db.conversations.get(c.parentId)?.spaceIds[0] : undefined);
  const pick = (l: P.RuleLevel | null, close: () => void) => () => {
    for (const x of [c, ...(also ?? [])]) setRule('conversation', x.id, l);
    close();
  };
  return (
        <div class="level-menu">
          <div class="menu-title">Notify me about {convLabel(c)}</div>
          {own === 'mentions' && (
            <div class="menu-item on" data-rule="mentions">
              <Icon name={ruleIcon(own)} size={15} />
              <span>
                <b>{OLDER_RULE}</b>
                <small>{OLDER_RULE_HELP}</small>
              </span>
            </div>
          )}
          <button data-track="notification level (automatic)" data-rule="" class={`menu-item ${own === null ? 'on' : ''}`} onClick={pick(null, close)}>
            <Icon name={ruleIcon(null)} size={15} />
            <span>
              <b>{AUTOMATIC}</b>
              <small>
                {AUTOMATIC_HELP}
                {own === null && `. Now: ${heldHere(eff)}`}
              </small>
            </span>
          </button>
          {RULE_LEVELS.map((l) => (
            <button data-track={`notification level (${l})`} data-rule={l} class={`menu-item ${own === l ? 'on' : ''}`} onClick={pick(l, close)}>
              <Icon name={ruleIcon(l)} size={15} />
              <span>
                <b>{RULE_LABEL[l]}</b>
                <small>{RULE_HELP[l]}</small>
              </span>
            </button>
          ))}
          {com && (
            <div class="menu-foot">
              Whole {NETWORK_META[c.network].spaceNoun}:
              {(['digest', 'none'] as const).map((l) => (
                <button
                  class="chip-btn"
                  data-track={`notification level (whole community, ${l})`}
                  onClick={() => {
                    const root = db.spaces.get(com);
                    const top = root?.kind === 'section' ? (db.parents.get(com)?.[0]?.parentId ?? com) : com;
                    setRule('space', top, l);
                    close();
                  }}
                >
                  {RULE_LABEL[l]}
                </button>
              ))}
            </div>
          )}
        </div>
  );
}

/**
 * A phone's header keeps Call and Search; the rest is in this menu: the profile or the place's about page, the
 * details panel, and the notification rules.
 */
function HeadMore({ c, also, profile }: { c: P.ConversationView; also?: P.ConversationView[]; profile?: string }) {
  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        <button class="hdr-btn phone-only" data-track="header menu" title="More" aria-label="More" onClick={toggle}>
          <Icon name="more" size={18} />
        </button>
      )}
    >
      {(close) => (
        <>
          <button
            class="menu-item"
            data-track={profile ? 'profile' : 'about'}
            onClick={() => {
              close();
              if (profile) go({ view: 'profile', person: profile });
              else openAbout('conversation', c.id);
            }}
          >
            <Icon name="info" size={15} />
            <span>
              <b>{profile ? 'Profile' : 'About and settings'}</b>
            </span>
          </button>
          <button
            class="menu-item"
            data-track="details"
            onClick={() => {
              close();
              showDetails(!detailsShown());
            }}
          >
            <Icon name="panel" size={15} />
            <span>
              <b>Details</b>
            </span>
          </button>
          <LevelItems c={c} also={also} close={close} />
        </>
      )}
    </Menu>
  );
}

/**
 * A conversation's header. Under the name of a direct conversation, one line says where your message goes: the
 * network and, where you have several accounts, yours (`SendLine`); a group, a channel or a server says where it is
 * (the crumbs) and your account. The picture's badge is the network you send on.
 *
 * `chat`: someone you reach through several routes (PersonChat), and `c` the route messages go through. The header is
 * the same, saying the same of that route; it adds one control, the pill that opens the list of routes (Pairs.tsx).
 */
export function ConvHeader({ c, onBack, chat }: { c: P.ConversationView; onBack?: () => void; chat?: { person: P.PersonView; directs: P.ConversationView[]; all: boolean; onView: (view: string) => void } }) {
  // Scoped subscriptions: names, accounts, spaces, broad rules, and this conversation's own state/rules.
  identitiesRev.value;
  accountsRev.value;
  spacesRev.value;
  globalRulesRev.value;
  convRev(c.id).value;
  if (chat) for (const d of chat.directs) convRev(d.id).value;
  const accounts = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a && visibleAccount(a.id));
  const isDirect = c.shape === 'direct';
  const person = chat?.person ?? (c.peerPersonId ? db.persons.get(c.peerPersonId) : null);
  // All chats together: the header is the person's, not one conversation's.
  const all = !!chat?.all;
  const whoTitle = person && isDirect ? `${person.name}'s profile` : `About ${convTitle(c)}`;
  // One route: the pencil by the name is for the nickname of their account in it. Several: the name is made of
  // their accounts' names, each with its own nickname on their profile, so it has none.
  const peer = isDirect && !chat ? db.identities.get(peerIdentity(c) ?? '') : null;
  // The pencil by its name gives the person a nickname, no account's (docs/chats.md, Names).
  const peerPerson = peer && c.peerPersonId ? db.persons.get(c.peerPersonId) : undefined;
  const openWho = () => go(person && isDirect ? { view: 'profile', person: person.id } : { view: 'profile', conv: c.id });
  return (
    <header class="conv-head" data-track-area="chat header" onContextMenu={onMenu(() => (all ? personMenuLazy(chat!.person) : conversationMenuLazy(c)))}>
      {onBack && (
        <button class="icon-btn back" data-track="pager: back button" onClick={onBack} aria-label="Back">
          <Icon name="back" />
        </button>
      )}
      {/* The picture and the name open its profile page: theirs for a DM, the place's otherwise. */}
      <button class="conv-head-icon conv-head-who" tabIndex={-1} data-track="picture" title={whoTitle} onClick={openWho}>
        {isDirect || c.shape === 'group' || c.shape === 'self' ? (
          <Avatar
            id={person?.id ?? c.id}
            name={convTitle(c)}
            url={person?.avatar ?? c.avatar}
            size={34}
            square={!isDirect}
            network={c.network}
            presence={isDirect ? (person ? { person: person.id } : convPresence(c)) : undefined}
          />
        ) : (
          <span class="conv-head-variant">
            <Icon name={variantIcon(c.variant, c.shape)} size={20} />
          </span>
        )}
      </button>
      <div class="conv-head-text">
        <h2>
          {chat ? (
            <button class="conv-head-name" data-track="name" title={whoTitle} onClick={openWho}>
              {chat.person.name}
            </button>
          ) : nicknamable(peer) && !peer.isBot ? (
            <NicknamedName i={peer} person={peerPerson} label={convTitle(c)} title={(peerPerson?.nickname ?? peer.nickname) ? `${whoTitle} (your nickname for ${ownName(peer)})` : whoTitle} onOpen={openWho} />
          ) : (
            <button class="conv-head-name" data-track="name" title={whoTitle} onClick={openWho}>
              {convTitle(c)}
            </button>
          )}
          {c.encrypted && !all && (
            <span class="e2ee" title="End-to-end encrypted on the network">
              <Icon name="lock" size={12} />
            </span>
          )}
        </h2>
        <div class="conv-head-sub">
          {chat ? (
            <PairDropdown person={chat.person} directs={chat.directs} focus={c} view={all ? 'all' : c.id} onPick={chat.onView} />
          ) : isDirect ? (
            <SendLine c={c} accounts={accounts} />
          ) : (
            <>
              <FromChips network={c.network} accounts={accounts} />
              <Crumbs c={c} />
              {c.shape === 'group' && c.participantIds.length > 1 && <span class="head-count">{c.participantIds.length} people</span>}
            </>
          )}
          {isDirect && <RequestSentMarkLazy convs={chat ? [c, ...chat.directs] : [c]} />}
        </div>
      </div>
      <div class="conv-head-actions">
        <HeadOrb />
        <JoinCallButtonLazy c={c} />
        {/* A DM's profile is its picture and name, and the details panel's Profile. */}
        {!isDirect && (
          <button class="hdr-btn phone-hide" data-track="about" title="About and settings" aria-label="About and settings" onClick={() => openAbout('conversation', c.id)}>
            <Icon name="info" size={16} />
          </button>
        )}
        <button class="hdr-btn" data-track="search here" title={all ? 'Search in every chat with them' : 'Search in this conversation'} aria-label={all ? 'Search in every chat with them' : 'Search in this conversation'} onClick={() => go({ view: 'search', q: `in:${all ? chat!.person.id : c.id}` })}>
          <Icon name="search" size={16} />
        </button>
        {(c.shape === 'group' || c.shape === 'channel' || c.shape === 'thread') && !isMailPlace(c.id) && (
          <QuietToggleButton convId={c.id} />
        )}
        {(c.shape === 'direct' || c.shape === 'group' || c.shape === 'channel' || c.shape === 'thread') && !isMailPlace(c.id) && (
          <WorthMenu c={c} personId={person?.id ?? null} />
        )}
        <LevelMenu c={c} also={all ? chat!.directs.filter((d) => d.id !== c.id) : undefined} />
        <button class={`hdr-btn phone-hide ${detailsShown() ? 'on' : ''}`} data-track="details" onClick={() => showDetails(!detailsShown())} title="Details" aria-label="Details">
          <Icon name="panel" size={16} />
        </button>
        <HeadMore c={c} also={all ? chat!.directs.filter((d) => d.id !== c.id) : undefined} profile={person && isDirect ? person.id : undefined} />
      </div>
    </header>
  );
}

// ------------------------------------------------------------------ messages

function useMdContext(network: P.Network) {
  return {
    network,
    user: (nativeId: string) => {
      const id = db.identityByNative.get(`${network}:${nativeId}`);
      if (!id) return null;
      return { name: authorName(id), self: isSelfIdentity(id) };
    },
    room: (nativeId: string) => {
      const c = convByNative(network, nativeId);
      return c ? convTitle(c) : null;
    },
    person: (id: string) => db.persons.get(id)?.name ?? null,
    identity: (id: string) => {
      const i = db.identities.get(id);
      return i ? { name: authorName(id), network: netName(i.network) } : null;
    },
  };
}

/** The text; `tail` (your message's ticks) sits right after its last word. */
const systemChunk = lazyChunk(() => import('./SystemChanges.tsx'));

/**
 * A line like "Sam updated the group.": once its chunk is here, it says what the line did, from the chat's History on
 * any network, and a click lists each change (SystemChanges.tsx). The chunk loads with the first such line shown.
 */
function SystemLine({ m }: { m: P.MessageView }) {
  const { mod: chunk } = systemChunk.use();
  return chunk ? (
    <chunk.SystemChanges m={m}>
      <Body m={m} />
    </chunk.SystemChanges>
  ) : (
    <Body m={m} />
  );
}

/** Highlight one edit pass across a message's changed words and legend pips without re-rendering the row. */
function setEditHover(from: HTMLElement, pass: number, num: number, total: number) {
  const msg = from.closest<HTMLElement>('.msg');
  if (!msg) return;
  msg.dataset.editHover = String(pass);
  const readout = msg.querySelector<HTMLElement>('.msg-edit-readout');
  if (readout) readout.textContent = `${num}/${total}`;
}
function clearEditHover(from: HTMLElement) {
  const msg = from.closest<HTMLElement>('.msg');
  if (!msg) return;
  delete msg.dataset.editHover;
  const readout = msg.querySelector<HTMLElement>('.msg-edit-readout');
  if (readout) readout.textContent = '';
}

/** A pending send's text, rendered through the same Markdown and mention rules as a sent message. */
function PendingBody({ body, conversationId }: { body: string; conversationId: string }) {
  const network = db.conversations.get(conversationId)?.network ?? 'discord';
  const idRev = /<@/.test(body) ? identitiesRev.value : 0;
  const roomRev = /<#/.test(body) ? convNamesRev.value : 0;
  const html = useMemo(() => (body ? renderMarkdown(body, useMdContext(network)) : ''), [body, network, idRev, roomRev]);
  if (!body) return null;
  return <div class={`msg-body ${isJumbo(body) ? 'jumbo' : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

function Body({ m, tail }: { m: P.MessageView; tail?: ComponentChildren }) {
  // Only mentions and room links read the db (names may arrive later); other bodies render once.
  // A role's name comes with the message (docs/rich-messages.md); a relative <t:…:R> moves on with the list.
  const roles = m.rich?.roles;
  const relative = /<t:-?\d+:R>/.test(m.body);
  // The words edits put in are underlined, and open the edits (docs/history.md "A message's history"). With several
  // edits kept (`prevBodies`), earlier passes cool into grey beside the accent-lit last one. A forward shows the
  // forwarded text, which the edit was not to.
  const prevs = m.edits && !m.forward ? (m.prevBodies && m.prevBodies.length > 1 ? m.prevBodies : m.prevBody != null ? [m.prevBody] : null) : null;
  const prevKey = prevs ? prevs.join('\0') : '';
  const html = useMemo(() => {
    const ctx = { ...useMdContext(m.network), role: (id: string) => roles?.find((r) => r.id === id) ?? null };
    const now = renderMarkdown(m.body, ctx);
    if (!prevs) return now;
    return markChanged(
      now,
      prevs.length > 1 ? prevs.map((b) => renderMarkdown(b, ctx)) : renderMarkdown(prevs[0], ctx),
    );
  }, [m.body, prevKey, m.network, /<@/.test(m.body) ? identitiesRev.value : 0, /<#/.test(m.body) ? convNamesRev.value : 0, roles, relative ? readMinute() : 0]);
  if (m.deleted) return <div class="msg-body deleted">{m.gone?.how === 'disappeared' ? 'Message disappeared' : 'Message deleted'}</div>;
  if (m.kind === 'encrypted')
    return (
      <div class="msg-body encrypted">
        <Icon name="lock" size={13} /> Encrypted message, no key for it here. It decrypts by itself when one arrives, once encryption is set up on the account's page.
      </div>
    );
  if (!m.body) return null;
  // The words the edits put in, unless they are part of something with a click of its own (a link, a mention).
  const changedAt = (hit: HTMLElement) =>
    hit.classList?.contains('msg-changed') && !hit.parentElement?.closest?.('a[href], [data-user], [data-person], [data-identity], .spoiler:not(.shown)') ? hit : null;
  const click = (e: MouseEvent) => {
    // A changed word's mark sits inside whatever it marks (a mention, a link): that is what the click is on.
    const hit = e.target as HTMLElement;
    const changed = changedAt(hit);
    const el = hit.classList?.contains('msg-changed') ? hit.parentElement! : hit;
    if (changed && !getSelection()?.toString()) openHistory(m, 'edits', changed.getBoundingClientRect());
    if (el.classList?.contains('spoiler')) el.classList.add('shown');
    const user = el.dataset?.user;
    if (user) openProfile(db.identityByNative.get(`${m.network}:${user}`));
    // A reference names a person, or one of their accounts (docs/mentions.md).
    if (el.dataset?.person) go({ view: 'profile', person: el.dataset.person });
    else if (el.dataset?.identity) openProfile(el.dataset.identity);
    // An invite link opens the New box on it, not the browser; the link's menu still opens it there.
    const a = el.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (inviteRef(a.href)) {
      e.preventDefault();
      openPalette({ kind: 'new', mode: 'join' }, a.href);
    }
    // A sticker pack link opens its menu, where Install Sticker Pack is (ComposerMedia.tsx).
    else if (stickerInstaller(a.href, m.seenVia)) {
      e.preventDefault();
      openMenu({ x: e.clientX, y: e.clientY }, linkMenuLazy(a.href, m));
    }
  };
  const multi = !!(prevs && prevs.length > 1);
  const totalEdits = m.edits ?? prevs?.length ?? 0;
  const editOffset = multi ? Math.max(0, totalEdits - prevs!.length) : 0;
  const hoverProps = multi
    ? {
        onMouseOver: (e: MouseEvent) => {
          const span = (e.target as HTMLElement).closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (!span) return;
          const pass = Number(span.dataset.editPass);
          if (pass) setEditHover(span, pass, editOffset + pass, totalEdits);
        },
        onMouseOut: (e: MouseEvent) => {
          const from = (e.target as HTMLElement).closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (!from) return;
          const to = (e.relatedTarget as HTMLElement | null)?.closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (from.dataset.editPass !== to?.dataset.editPass) clearEditHover(from);
        },
      }
    : undefined;
  // Right-click on them opens the edits as well; Shift+right-click still gets the browser's own menu.
  const menu = historyOnMenu(m, 'edits', (e) => changedAt(e.target as HTMLElement));
  if (tail)
    return (
      <div class={`msg-body ${isJumbo(m.body) ? 'jumbo' : ''}`} onClick={click} onContextMenu={menu} {...hoverProps}>
        <span class="msg-text" dangerouslySetInnerHTML={{ __html: html }} />
        {tail}
      </div>
    );
  return <div class={`msg-body ${isJumbo(m.body) ? 'jumbo' : ''}`} dangerouslySetInnerHTML={{ __html: html }} onClick={click} onContextMenu={menu} {...hoverProps} />;
}

/**
 * A deleted or disappeared message the hub kept (docs/history.md): one short line in grey, so the eye passes over it.
 * The name, the words cut at the edge, and how long it stayed and when it went ("2 min later · 1h ago"). A click
 * (a tap) opens it in place, files and all; another folds it. A mention of you keeps a faint amber.
 */
function GoneLine({ m, name, picture, layout, highlight, menuProps }: { m: P.MessageView; name: string; picture: string | null | undefined; layout: PictureLayout; highlight: boolean; menuProps: Record<string, unknown> }) {
  // Its "1h ago" moves on with the minute clock.
  readMinute();
  const [open, setOpen] = useState(false);
  const g = m.gone!;
  const how = g.how === 'disappeared' ? 'Disappeared' : 'Deleted';
  const shown = { ...m, deleted: false };
  const files = m.attachments.length;
  const later = gap(g.at - m.ts);
  const went = since(g.at);
  const toggle = () => setOpen((o) => !o);
  return (
    <div
      class={`msg msg-gone ${open ? 'open' : ''} ${m.mentionsSelf ? 'to-you' : ''} ${highlight ? 'flash' : ''}`}
      id={`m-${m.id}`}
      data-how={g.how}
      role="button"
      tabindex={0}
      aria-expanded={open}
      aria-label={open ? undefined : `${how} message from ${name}, ${later} after it was sent, ${went === 'now' ? 'just now' : `${went} ago`}`}
      // Open, a link, a file or a spoiler does its own thing; anywhere else folds it again.
      onClick={(e) => !(open && (e.target as HTMLElement).closest?.('a, button, [data-att], .spoiler, video, audio')) && toggle()}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && (e.preventDefault(), toggle())}
      {...menuProps}
    >
      <span class="msg-gone-face">
        <Avatar id={m.authorId || m.id} name={name} url={picture} size={18} />
      </span>
      <span class="msg-gone-who">{name}</span>
      <div class="msg-gone-text">
        {m.body ? <Body m={shown} /> : <span class="msg-gone-files">{files === 1 ? 'a file' : `${files} files`}</span>}
        {open && <Attachments m={shown} layout={layout} />}
      </div>
      <span class="msg-gone-mark" title={`${how} ${fullTime(g.at)}`}>
        <Icon name={g.how === 'disappeared' ? 'clock' : 'trash'} size={10} />
        {later} later · {went === 'now' ? 'just now' : `${went} ago`}
      </span>
    </div>
  );
}

/** "(edited)": with earlier versions kept, a click opens the message's history on its edits; multi-edits carry legend pips. */
function Edited({ m }: { m: P.MessageView }) {
  if (!m.edits)
    return (
      <span class="msg-edited" title={m.editedTs ? `Edited ${fullTime(m.editedTs)}` : undefined}>
        (edited)
      </span>
    );
  const count = !m.forward && m.edits > 1 && m.prevBodies && m.prevBodies.length > 1 ? m.prevBodies.length : 0;
  const open = (e: MouseEvent) => openHistory(m, 'edits', (e.currentTarget as HTMLElement).getBoundingClientRect());
  const menu = historyOnMenu(m, 'edits');
  if (!count)
    return (
      <button class="msg-edited link" onClick={open} onContextMenu={menu} title="See earlier versions">
        (edited)
      </button>
    );
  const offset = Math.max(0, m.edits - count);
  return (
    <span class="msg-edited-wrap">
      <button class="msg-edited link" onClick={open} onContextMenu={menu} title={`See earlier versions (${m.edits} edits)`}>
        (edited)
      </button>
      <span class="msg-edit-pips" role="group" aria-label={`${m.edits} edits`}>
        {Array.from({ length: count }, (_, i) => {
          const pass = i + 1;
          const age = Math.min(2, count - pass);
          const num = offset + pass;
          const label = `Edit ${num} of ${m.edits}`;
          return (
            <button
              key={pass}
              class={`msg-edit-pip age-${age}`}
              data-edit-pass={pass}
              aria-label={label}
              title={label}
              onMouseEnter={(e) => setEditHover(e.currentTarget as HTMLElement, pass, num, m.edits!)}
              onMouseLeave={(e) => clearEditHover(e.currentTarget as HTMLElement)}
              onFocus={(e) => setEditHover(e.currentTarget as HTMLElement, pass, num, m.edits!)}
              onBlur={(e) => clearEditHover(e.currentTarget as HTMLElement)}
              onClick={open}
              onContextMenu={menu}
            />
          );
        })}
      </span>
      <span class="msg-edit-readout" aria-hidden="true" />
    </span>
  );
}

/** "(moved)": moved here from another topic (Zulip), when it says in its tooltip. */
function Moved({ m }: { m: P.MessageView }) {
  return (
    <span class="msg-edited msg-moved" title={`Moved here ${fullTime(m.movedAt!)}`}>
      (moved)
    </span>
  );
}

/** A mark beside the time: pinned. How far your message got sits after its text (`Ticks`). */
function Marks({ m }: { m: P.MessageView }) {
  return (
    <>
      {m.pinned && (
        <span class="msg-pin" title="Pinned">
          <Icon name="pin" size={11} />
        </span>
      )}
      <RichMarks m={m} />
    </>
  );
}

/**
 * Default-expanded collapsible wrapper for embeds and pictures/attachments in chat messages, matching the inline
 * elsewhere UI's left-side `⤡` / `⇕` morph + soft-veiled 1-line collapsed pill and downward-expanding `pinAnchor`.
 */
function MediaFold({
  stateKey,
  label,
  accent,
  clickToFold = false,
  children,
}: {
  stateKey: string;
  label: string;
  accent?: string;
  clickToFold?: boolean;
  children: ComponentChildren;
}) {
  const [open, setOpen] = useHeldState(stateKey, true);
  const [stubMounted, setStubMounted] = useState(!open);
  if (!open && !stubMounted) setStubMounted(true);
  const toggle = (e: MouseEvent, next: boolean) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.media-morph'));
    setOpen(next);
  };
  const onOpenClick = clickToFold
    ? (e: MouseEvent) => {
        if (window.getSelection()?.toString()) return;
        const el = e.target as HTMLElement | null;
        if (el?.closest('a, button, img, video, audio, .spoiler, .vp, .sound, .voice, .pics-rail')) return;
        toggle(e, false);
      }
    : undefined;

  return (
    <div class={`media-morph ${open ? 'open' : ''}`}>
      {stubMounted && (
        <div class={`media-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
          <div class="media-acc-in">
            <button
              class="media-stub"
              aria-expanded={false}
              title={`Expand ${label}`}
              style={accent ? { borderLeftColor: accent } : undefined}
              onClick={(e) => toggle(e, true)}
            >
              <span class="media-stub-ic" aria-hidden="true">
                <Icon name="unfold" size={11} />
              </span>
              <span class="media-stub-label">{label}</span>
            </button>
          </div>
        </div>
      )}
      <div class={`media-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="media-acc-in">
          <div class={`media-open ${clickToFold ? 'media-click-fold' : ''}`} onClick={onOpenClick}>
            <button
              class="media-fold"
              aria-label={`Collapse ${label}`}
              title={`Collapse ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(e, false);
              }}
            >
              <Icon name="fold" size={11} />
              <span class="media-stitch" aria-hidden="true" />
            </button>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A message's files. Its pictures are drawn as one block the way the chat says (ui/Pictures.tsx): with the pictures
 * of the run it ends (`run`, docs/pictures.md), or not at all when a later message of its run draws them (`absorbed`).
 */
function Attachments({ m, run, absorbed, layout, switchable, collapsible }: { m: P.MessageView; run?: P.MessageView[]; absorbed?: boolean; layout: PictureLayout; switchable?: boolean; collapsible?: boolean }) {
  if (!m.attachments.length) return null;
  // A file the network called just a file whose bytes are a picture, a video or a sound shows as one (files.ts).
  const media = (a: P.AttachmentView) => (a.kind === 'file' && a.info && /^(image|video|audio)$/.test(a.info.kind) ? (a.info.kind as P.AttachmentKind) : a.kind);
  const pics = absorbed ? [] : (run ?? [m]).flatMap(picturesOf);
  const rest = m.attachments.map((a, i) => [a, i] as const).filter(([a]) => !isPicture(m, a));
  if (!pics.length && !rest.length) return null;
  const content = (
    <>
      {pics.length > 0 && <Pictures pics={pics} layout={layout} runKey={(run ?? [m])[0].id} anchors={run?.slice(0, -1).filter(onlyPictures).map((x) => x.id)} convId={switchable ? m.conversationId : undefined} rail={!touchOnly.value} />}
      {rest.map(([a, i]) => {
        const kind = media(a);
        if (isSticker(m, a)) return <Sticker a={a} index={i} />;
        if (kind === 'video') {
          // A GIF the network sent as a video loops silently, as a GIF, with no player (docs/media-kinds.md "GIFs").
          const video =
            a.gif && plainGifs() ? (
              <video class="att-video att-gif" data-att={i} src={a.url} autoplay loop muted playsInline preload="auto" aria-label={a.alt ?? 'GIF'} style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
            ) : (
              <Video src={a.url} att={i} name={a.name} facts={fileFacts(a)} width={a.width ?? a.info?.width} height={a.height ?? a.info?.height} label={a.alt} onPlay={() => played(m)} />
            );
          return withNote(a, veiled(a) ? <Veil a={a}>{video}</Veil> : video);
        }
        // A voice message with its waveform and length (docs/rich-messages.md).
        if (a.voice) return withNote(a, <Voice m={m} a={a} index={i} />);
        if (kind === 'audio') return withNote(a, <Sound m={m} a={a} index={i} onPlay={() => played(m)} />);
        const fk = fileKind(a);
        // A kind with a viewer opens in it (Viewer.tsx); any other opens in its app when the helper or the phone can,
        // else downloads (a type the hub won't show, HTML or SVG, straight away rather than through an empty tab).
        const open = (e: MouseEvent) => {
          if (VIEWABLE.has(fk)) e.preventDefault(), openFileViewer(a, m);
          else if (desk.value?.files || android?.opensFiles()) e.preventDefault(), openAttachment(a);
        };
        return withNote(
          a,
          <a class="att-file" data-att={i} data-kind={fk} href={a.url} target="_blank" rel="noreferrer" download={showsInline(a.mime) ? undefined : (a.name ?? true)} onClick={open}>
            <Icon name={fileIcon(fk, a.info?.language)} size={22} />
            <span>
              <b>{a.name ?? 'file'}</b>
              <small>{fileFacts(a)}</small>
            </span>
          </a>,
        );
      })}
    </>
  );
  if (!collapsible) return <div class="atts">{content}</div>;
  const parts: string[] = [];
  if (pics.length) parts.push(pics.length === 1 ? '1 photo' : `${pics.length} photos`);
  for (const [a] of rest) {
    const kind = media(a);
    if (isSticker(m, a)) parts.push('sticker');
    else if (kind === 'video') parts.push(a.gif ? 'GIF' : 'video');
    else if (a.voice) parts.push('voice note');
    else if (kind === 'audio') parts.push('audio');
    else parts.push(a.name ?? 'file');
  }
  return (
    <div class="atts">
      <MediaFold stateKey={`tl:att:${(run ?? [m])[0].id}`} label={parts.join(' · ') || 'Attachment'} clickToFold>
        <div class="atts-body">{content}</div>
      </MediaFold>
    </div>
  );
}

/** A file with its voice-note label or caption under it (MessageExtras.tsx), or the file alone. */
const withNote = (a: P.AttachmentView, el: ComponentChildren) =>
  a.voiceNote || a.caption ? (
    <div class="att-with-note">
      {el}
      <AttachmentNote a={a} />
    </div>
  ) : (
    el
  );

/** A Discord GIF drawn as just the GIF: a looping silent video (a picture in the demo world). */
function PlainGif({ e }: { e: P.EmbedView }) {
  const v = e.video!;
  const ratio = v.width && v.height ? `${v.width} / ${v.height}` : undefined;
  const label = e.title ?? 'GIF';
  return v.url.startsWith('data:image/') ? (
    <img class="plain-gif" src={v.url} alt={label} style={ratio ? { aspectRatio: ratio } : undefined} />
  ) : (
    <video class="plain-gif" src={v.url} autoplay loop muted playsInline preload="auto" aria-label={label} style={ratio ? { aspectRatio: ratio } : undefined} />
  );
}

function Embeds({ m, collapsible }: { m: P.MessageView; collapsible?: boolean }) {
  if (!m.embeds.length) return null;
  const ctx = useMdContext(m.network);
  const md = (text: string) => ({ __html: renderMarkdown(text, ctx) });
  return (
    <div class="embeds">
      {m.embeds.map((e, idx) => {
        const accent = e.color && /^#[0-9a-f]{6}$/i.test(e.color) ? e.color : undefined;
        const card = (
          <div class="embed" style={accent ? { borderLeftColor: accent } : undefined}>
            {(e.provider || e.author) && (
              <small class="embed-by">
                {e.authorIcon && <img class="embed-icon" src={e.authorIcon} alt="" loading="lazy" onError={(ev) => ev.currentTarget.remove()} />}
                {[e.provider, e.author].filter(Boolean).join(' · ')}
              </small>
            )}
            {e.title && (e.url && /^https?:\/\//i.test(e.url) ? <a class="embed-title" href={e.url} target="_blank" rel="noreferrer noopener">{e.title}</a> : <b class="embed-title">{e.title}</b>)}
            {e.description && <div class="msg-body" dangerouslySetInnerHTML={md(e.description)} />}
            {e.fields?.map((f) => (
              <div class="embed-field">
                <b>{f.name}</b>
                <div class="msg-body" dangerouslySetInnerHTML={md(f.value)} />
              </div>
            ))}
            {e.video ? (
              <EmbedVideo e={e} />
            ) : (
              e.image && <img class="embed-image" src={e.image} alt="" loading="lazy" onClick={(ev) => openViewer(ev, [{ url: e.image!, name: e.title }], 0)} onError={(ev) => ev.currentTarget.remove()} />
            )}
            {(e.footer || e.timestamp) && (
              <small class="embed-by">
                {e.footerIcon && <img class="embed-icon" src={e.footerIcon} alt="" loading="lazy" onError={(ev) => ev.currentTarget.remove()} />}
                {[e.footer, e.timestamp ? fullTime(e.timestamp) : null].filter(Boolean).join(' · ')}
              </small>
            )}
          </div>
        );
        return collapsible ? (
          <MediaFold key={idx} stateKey={`tl:emb:${m.id}:${idx}`} label={embedSummary(e)} accent={accent} clickToFold>
            {card}
          </MediaFold>
        ) : (
          card
        );
      })}
    </div>
  );
}

/** Keep the hover details button for decisions without a feedback picker. */
function TriageNote({ m }: { m: P.MessageView }) {
  const t = m.triage;
  if (!t) return null;
  if (!m.mail && t.decision !== 'silent' && !isSelfIdentity(m.authorId)) return null;
  const label = tierName(t.decision);
  const spec = (): MenuSpec => ({
    label: 'Notification',
    items: [{ kind: 'row', render: (close) => <TriageWhy m={m} marks={!isSelfIdentity(m.authorId)} onDone={close} /> }],
  });
  return (
    <button
      class="icon-btn small"
      data-track="triage note"
      title={`${label}: why, and say if it was wrong`}
      aria-label={`Notification: ${label}`}
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openMenu({ x: r.right - 340, y: r.bottom + 4 }, spec(), e.currentTarget);
      }}
    >
      <Icon name={tierIcon(t.decision)} size={14} />
    </button>
  );
}

/**
 * Drawn again only when its props change (memo.ts) or a name or setting does (`metaRev`): a message arriving draws
 * itself and the one before it, not the whole timeline. The timeline looks up what it would read that changes with
 * each message: `target`, the message it replies to (a map per render, not a search per message); `thread`, its
 * thread's conversation. `onQuote` shows the quoted message. In a person's chat over several routes (ui/Pairs.tsx):
 * `who`, the author's account's own name (theirs or yours; their picture is the account's too), and `whoIdent`, the
 * account's identifier where another account on the same side shares that name; `net`, the network's badge on the
 * picture, where it would differ between the routes; `tag`, where the route changes, what of the route the head does
 * not say, after the time, which `onTag` sends through. Pictures (docs/pictures.md): `pictures`, how this chat
 * draws them; `run`, the messages whose pictures this one draws after its own, when it ends a run of them; `absorbed`,
 * a message of a run whose pictures the run's last message draws.
 */
/**
 * Per-message O(1) slot manager for `.msg-actions` so only the single hovered or focused message mounts
 * the action toolbar (saving ~35 DOM nodes + HoverReactions + 6-7 Icons per visible message).
 */
type ActionSlots = {
  map: Map<string, (on: boolean) => void>;
  resync: (target: EventTarget | null) => void;
};
const MsgActionsSlotContext = createContext<ActionSlots | null>(null);

// redraws: subscribes only to its own local hover/focus toggle; message/prop changes come from memoized MessageItem.
function MsgActionsSlot({
  m,
  bell,
  mail,
  saving,
  deleting,
  reply,
  onReply,
  onQuote,
  referenced,
  onUnshade,
}: {
  m: P.MessageView;
  bell?: P.NotifyTier;
  mail: P.MessageView['mail'];
  saving?: boolean;
  deleting?: boolean;
  reply: () => void;
  onReply: (m: P.MessageView) => void;
  onQuote: (id: string) => void;
  referenced?: boolean;
  onUnshade?: (id: string) => void;
}) {
  const slotCtx = useContext(MsgActionsSlotContext);
  const [shown, setShown] = useState(!slotCtx);
  // The picker lives in a portal. Keep its trigger mounted and in place while open, and hold briefly after picking outside the bar.
  const [picking, setPicking] = useState(false);
  const [stickyRect, setStickyRect] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const onBellOpenChange = useCallback((open: boolean, closedRect?: { left: number; top: number; right: number; bottom: number }) => {
    setPicking(open);
    setStickyRect(open ? null : (closedRect ?? null));
  }, []);
  useLayoutEffect(() => {
    if (!slotCtx) return;
    slotCtx.map.set(m.id, setShown);
    return () => {
      if (slotCtx.map.get(m.id) === setShown) slotCtx.map.delete(m.id);
    };
  }, [slotCtx, m.id]);
  useLayoutEffect(() => {
    if (shown && barRef.current) syncActionBar(barRef.current);
  }, [shown]);
  useEffect(() => {
    if (!stickyRect) return;
    const pad = 12;
    const release = (target: EventTarget | null) => {
      setStickyRect(null);
      slotCtx?.resync(target);
    };
    const inRect = (r: { left: number; top: number; right: number; bottom: number }, x: number, y: number, p = 0) =>
      x >= r.left - p && x <= r.right + p && y >= r.top - p && y <= r.bottom + p;
    const onMove = (e: PointerEvent) => {
      const bar = barRef.current;
      const msg = bar?.closest<HTMLElement>('.msg');
      if ((bar && inRect(bar.getBoundingClientRect(), e.clientX, e.clientY)) || (msg && inRect(msg.getBoundingClientRect(), e.clientX, e.clientY))) {
        release(e.target);
        return;
      }
      if (!inRect(stickyRect, e.clientX, e.clientY, pad)) release(e.target);
    };
    const onDown = (e: PointerEvent) => {
      if (barRef.current && e.target instanceof Node && barRef.current.contains(e.target)) return;
      release(e.target);
    };
    const onGone = () => release(null);
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('scroll', onGone, true);
    window.addEventListener('blur', onGone);
    return () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('scroll', onGone, true);
      window.removeEventListener('blur', onGone);
    };
  }, [stickyRect, slotCtx]);
  const held = picking || !!stickyRect;
  if (!shown && !held) return null;
  return (
    <div ref={barRef} class={held ? 'msg-actions picking' : 'msg-actions'} role="toolbar" aria-label="Message actions" data-track-area="message">
      {!mail && <HoverReactions m={m} />}
      {canEdit(m) && (
        <button class="icon-btn small" data-track="edit" data-key="E" title="Edit" aria-label="Edit" disabled={saving || deleting} onClick={() => startEditing(m)}>
          <Icon name="pencil" size={14} />
        </button>
      )}
      {canDelete(m) && (
        <button class="icon-btn small" data-track="delete" data-key="D" title="Delete (Shift+click to force)" aria-label="Delete" disabled={deleting} onClick={(e) => deleteMessage(m, e.shiftKey)}>
          <Icon name="trash" size={14} />
        </button>
      )}
      <button class="icon-btn small" data-track="reply" data-key="R" title="Reply" aria-label="Reply" onClick={() => onReply(m)}>
        <Icon name="reply" size={15} />
      </button>
      {!m.deleted && m.kind !== 'encrypted' && (
        <button class="icon-btn small" data-track="forward" data-key="F" title="Forward" aria-label="Forward" onClick={() => (mail ? openCompose({ kind: 'forward', messageId: m.id, threadId: mail.threadId, accountId: mail.accountId }) : (forwarding.value = m))}>
          <Icon name="forward" size={15} />
        </button>
      )}
      <button
        class="icon-btn small"
        data-track="more"
        data-key="`"
        title="More"
        aria-label="More"
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          openMenu({ x: r.left, y: r.bottom + 4 }, mail ? mailMessageMenu(m, reply) : messageMenuLazy(m, reply, onQuote), e.currentTarget);
        }}
      >
        <Icon name="more" size={15} />
      </button>
      {bell ? <MessageBell m={m} tier={bell} compact onOpenChange={onBellOpenChange} /> : <TriageNote m={m} />}
      {referenced && onUnshade && (
        <button
          class="icon-btn small"
          data-track="unshade message"
          title="Unshade"
          aria-label="Unshade"
          onClick={() => onUnshade(m.id)}
        >
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  );
}

/**
 * Where your own message came from when sent outside dither-chat: quiet `· <Net> app` on switch, a faint glyph on
 * consecutive turns, and a slim inline divider when origin changes inside a single-avatar grouped burst.
 */
function OriginHead({ m, cue, hasRouteGlyph }: { m: P.MessageView; cue: 'head-switch' | 'head-whisper'; hasRouteGlyph?: boolean }) {
  const net = netName(m.network);
  const title = `Sent from ${net}, not dither-chat`;
  const open = (e: MouseEvent) => openHistory(m, 'all', (e.currentTarget as HTMLElement).getBoundingClientRect());
  const glyph = hasRouteGlyph ? <Icon name="external" size={10} /> : <NetGlyph network={m.network} size={10} decorative />;
  if (cue === 'head-whisper') {
    return (
      <button class="msg-origin whisper" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
        {glyph}
      </button>
    );
  }
  return (
    <button class="msg-origin switch" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
      {glyph}
      <span>{net} app</span>
    </button>
  );
}

function OriginInline({ m, cue }: { m: P.MessageView; cue: 'inline-platform' | 'inline-dither' }) {
  const open = (e: MouseEvent) => openHistory(m, 'all', (e.currentTarget as HTMLElement).getBoundingClientRect());
  if (cue === 'inline-dither') {
    const title = 'Back in dither-chat';
    return (
      <button class="msg-origin-div dither" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
        <DitherMark size={10} />
        <span>dither-chat · {clock(m.ts)}</span>
      </button>
    );
  }
  const net = netName(m.network);
  const title = `Sent from ${net}, not dither-chat`;
  return (
    <button class="msg-origin-div" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
      <NetGlyph network={m.network} size={10} decorative />
      <span>{net} app · {clock(m.ts)}</span>
    </button>
  );
}

const MessageItem = memo(function MessageItem({ m, opened, grouped, onReply, onQuote, highlight, editing: isEditing, referenced, onUnshade, target, thread, who, whoIdent, net, tag, onTag, pictures, run, absorbed, chipRun, subject, quoteAbove, cameSince, saving, deleting, originCue }: { m: P.MessageView; opened: boolean; grouped: boolean; onReply: (m: P.MessageView) => void; onQuote: (id: string) => void; highlight: boolean; editing?: boolean; referenced?: boolean; onUnshade?: (id: string) => void; target: P.MessageView | null; thread: P.ConversationView | null; who?: string; whoIdent?: string; net?: boolean; tag?: boolean; onTag?: (convId: string) => void; pictures: PictureLayout; run?: P.MessageView[]; absorbed?: boolean; chipRun?: P.MessageView[]; subject?: boolean; quoteAbove?: boolean; cameSince?: boolean; saving?: boolean; deleting?: boolean; originCue?: OriginCue }) {
  if (counting) rendered('MessageItem');
  identitiesRev.value;
  accountsRev.value;
  if (net || tag) convNamesRev.value;
  // On a touch screen the action bar (it shows on hover) and the tooltips are not drawn: a long-press opens the same
  // actions. That is a third of a message's DOM nodes on a phone (docs/perf.md).
  const hover = !touchOnly.value;
  const author = m.authorId ? db.identities.get(m.authorId) : null;
  const self = isSelfIdentity(m.authorId);
  const selfHead = self && who === undefined ? selfNameParts(m.authorId) : null;
  // In a person's chat, each account by its own name and picture (`who`); elsewhere by the person's (or your self display mode).
  const name = who ?? (selfHead ? selfHead.name : authorName(m.authorId));
  const ident = whoIdent ?? selfHead?.sub;
  // Their face elsewhere (model.ts faceOf): with the network's badge where the picture is from another network's account.
  const face = who !== undefined && !self ? null : faceOf(m.authorId);
  const picture = face ? face.url : author?.avatar;
  const faceElsewhere = !!face?.network && face.network !== m.network && !self;
  const conv = net || tag ? convById(m.conversationId) : undefined;
  const chatPerson = tag ? chatPersonOf(conv) : null;
  // A mail message (mail/chats.ts): its subject is its tag, its words are plain text, and it has mail's menu.
  const mail = m.mail;
  const reply = () => onReply(m);
  // Right-click or hold: the innermost thing that has a menu of its own (a file, a link, a person), else the message.
  const menuAt = (target: EventTarget | null): MenuResult => {
    const el = target as HTMLElement | null;
    const att = el?.closest<HTMLElement>('[data-att]');
    if (att && !mail) {
      // A picture of the run this message draws is its own message's (ui/Pictures.tsx data-msg).
      const owner = (att.dataset.msg && run?.find((x) => x.id === att.dataset.msg)) || m;
      const a = owner.attachments[Number(att.dataset.att)];
      const pics = (run ?? [m]).flatMap(picturesOf).map(({ a: x }) => ({ url: x.url, name: x.name, width: x.width, height: x.height }));
      if (a) return attachmentMenuLazy(a, owner, pics, owner === m ? reply : () => onReply(owner), onQuote);
    }
    const img = el?.closest<HTMLImageElement>('img.embed-image');
    if (img) return imageMenuLazy(img.src, null, m, reply, onQuote);
    const user = el?.closest<HTMLElement>('[data-user], [data-identity]');
    if (user) {
      const id = user.dataset.identity ?? db.identityByNative.get(`${m.network}:${user.dataset.user}`);
      if (id && db.identities.get(id)) return identityMenuLazy(id);
    }
    const link = el?.closest<HTMLAnchorElement>('a[href]');
    const targetLink = link && /^(https?|tel|mailto):$/.test(link.protocol);
    if (mail) {
      const menu = mailMessageMenu(m, reply);
      return targetLink ? mailLinkMenu(link, m.id, menu) : menu;
    }
    return targetLink ? linkMenuLazy(link.href, m, reply, onQuote, link.textContent ?? '') : messageMenuLazy(m, reply, onQuote);
  };
  const press = useLongPress((e) => openMenu({ x: e.clientX, y: e.clientY }, menuAt(e.target)));
  const menuProps = { ...press, onContextMenu: (e: MouseEvent) => onMenu(() => menuAt(e.target))(e) };

  if (m.kind === 'system')
    return (
      <div class={`msg system${deleting ? ' deleting' : ''}`} id={`m-${m.id}`} {...menuProps}>
        <Icon name="chevronRight" size={12} /> <SystemLine m={m} /> <span class="msg-time">{clock(m.ts)}</span>
        {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        <ReactionBar m={m} />
      </div>
    );

  if (m.kind === 'call') {
    const info = callDisplay(m.body);
    const callConv = conv ?? convById(m.conversationId);
    const showDir = callConv?.shape === 'direct' && !info.explicit;
    const hasRoute = !!(conv && chatPerson && onTag);
    return (
      <div class={`msg call ${highlight ? 'flash' : ''} ${referenced ? 'referenced' : ''} ${cameSince ? 'came-since' : ''} ${deleting ? 'deleting' : ''}`} id={`m-${m.id}`} {...menuProps}>
        <span class={`call-chip ${info.missed ? 'missed' : ''}`}>
          <Icon name={info.missed ? 'phoneOff' : info.video ? 'camera' : 'phone'} size={13} />
          {showDir && <span class="call-dir">{self ? 'Outgoing' : 'Incoming'}</span>}
          <Body m={{ ...m, body: info.text }} />
          {net && !hasRoute && <NetGlyph network={m.network} size={12} />}
        </span>
        {hasRoute && <RouteTag c={conv} directs={directsOf(chatPerson.id)} side={self ? 'mine' : who !== undefined ? 'theirs' : 'other'} onPick={() => onTag(conv.id)} />}
        <span class="msg-time" title={hover ? fullTime(m.ts) : undefined}>
          {clock(m.ts)}
        </span>
        {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        <ReactionBar m={m} />
      </div>
    );
  }

  // A deleted or disappeared message the hub kept: one short grey line the eye passes over (docs/history.md).
  if (m.deleted && m.gone?.kept && !mail) return <GoneLine m={m} name={name} picture={picture} layout={pictures} highlight={highlight} menuProps={menuProps} />;

  // On a touch screen, the chip that switches a run of two or more pictures: on the run's first row (`chipRun`), or on
  // a message with several pictures of its own.
  const chipOn = chipRun ?? (!run && !absorbed && m.attachments.length > 1 ? [m] : undefined);
  const chip = !hover && !!chipOn && !m.deleted && !m.forward && chipOn.reduce((k, x) => k + picturesOf(x).length, 0) > 1;
  // Your message's ticks, after its text.
  const ticks = m.receipts && isSelfIdentity(m.authorId) ? <Ticks m={m} /> : null;
  // A Discord GIF: just the GIF, with no link or card (docs/media-kinds.md "GIFs").
  const gif = !m.deleted && !m.forward && !m.poll ? gifLinkOf(m) : null;
  const tier = !mail && !self && !m.deleted && m.triage?.decision;
  const bell = tier && tier !== 'silent' ? tier : undefined;
  const onMsgClick =
    referenced && onUnshade
      ? (e: MouseEvent) => {
          if (window.getSelection()?.toString()) return;
          const el = e.target as HTMLElement | null;
          if (el?.closest('a, button, img, video, audio, input, textarea, .spoiler, .media-morph, .embed, .reaction, .msg-actions, [data-att], .reply-quote, .msg-author, .msg-time-opens, .msg-changed')) return;
          onUnshade(m.id);
        }
      : undefined;
  return (
    <div
      class={`msg ${grouped ? 'grouped' : target || m.quote ? '' : 'head'} ${m.mentionsSelf ? 'mentioned' : ''} ${highlight ? 'flash' : ''} ${isEditing ? 'editing' : ''} ${referenced ? 'referenced' : ''} ${m.blast ? 'blast' : ''} ${cameSince ? 'came-since' : ''} ${deleting ? 'deleting' : ''}`}
      id={`m-${m.id}`}
      tabIndex={hover ? -1 : undefined}
      ref={(el) => void (el && swipeReply.set(el, () => onReply(m)))}
      onClick={onMsgClick}
      {...menuProps}
    >
      {target && <ReplyQuote m={m} target={target} onQuote={onQuote} />}
      {!target && m.quote && <QuoteFallback m={m} />}
      <div class="msg-gutter">
        {grouped ? (
          // Pointing shows the full date and time; a click on another's opens their usual day (ui/TheirTime.tsx).
          <span class={`msg-time-hover${hover && !self && m.authorId ? ' msg-time-opens' : ''}`} title={hover ? fullTime(m.ts) : undefined} {...(hover && !self ? dayClick(m, name, 'yours') : {})}>
            {clock(m.ts)}
          </span>
        ) : (
          <button class="avatar-btn" data-identity={m.authorId ?? undefined} onClick={() => openProfile(m.authorId)} aria-label={`Profile of ${name}`}>
            <Avatar id={(face ? face.id : m.authorId) || m.authorId || m.id} name={name} url={picture} size={36} network={net || faceElsewhere ? m.network : undefined} accountIds={net ? conv?.vantages.map((v) => v.accountId) : undefined} />
          </button>
        )}
      </div>
      <div class={chip ? 'msg-main has-pchip' : 'msg-main'}>
        {opened && bell && <MessageBell m={m} tier={bell} />}
        {/* A phone's switch for a run of pictures: top right, the words wrap round it (ui/PictureSwitch.tsx). */}
        {chip && <PictureChip runKey={chipOn![0].id} convId={m.conversationId} layout={pictures} />}
        {!grouped && (
          <div class="msg-head">
            <span class={`msg-author ${self ? 'self' : ''}`} data-identity={m.authorId ?? undefined} role="link" tabindex={0} onClick={() => openProfile(m.authorId)} onKeyDown={(e) => e.key === 'Enter' && openProfile(m.authorId)} title={author ? `${author.nickname ? `${author.nickname} (your nickname; their name: ${author.displayName ?? author.handle ?? author.nativeId})` : (author.displayName ?? '')} ${author.handle ? '· ' + author.handle : ''} on ${netName(author.network)}` : ''}>
              {name}
            </span>
            {ident && (
              <span class="msg-ident" title={`${name} on ${netName(m.network)}`}>
                {ident}
              </span>
            )}
            {author?.isBot && <span class="bot-tag">BOT</span>}
            {/* A text from a Signal backup (SMS or MMS) heads its own run, so the mark covers each of them. */}
            {m.sms && (
              <span class="msg-sms" title={`Sent as ${m.sms.toUpperCase()}, not over ${netName(m.network)}`}>
                {m.sms.toUpperCase()}
              </span>
            )}
            {/* Theirs beside yours where their clock differs (ui/TheirTime.tsx); a click on either shows their usual day. */}
            {self || !m.authorId ? (
              <span class="msg-time" title={hover ? fullTime(m.ts) : undefined}>
                {clock(m.ts)}
              </span>
            ) : (
              <TimeStamps m={m} name={name} hover={hover} />
            )}
            {/* A person's chat (ui/Pairs.tsx): where the route changes, which one, quietly. A click sends through it. */}
            {mail ? (subject || mail.only) && <SubjectTag m={m} tag={!!subject} /> : conv && chatPerson && onTag && <RouteTag c={conv} directs={directsOf(chatPerson.id)} side={self ? 'mine' : who !== undefined ? 'theirs' : 'other'} onPick={() => onTag(conv.id)} />}
            {(originCue === 'head-switch' || originCue === 'head-whisper') && <OriginHead m={m} cue={originCue} hasRouteGlyph={!!(conv && chatPerson && onTag && net)} />}
            {(m.editedTs || m.edits) && !saving && !deleting && <Edited m={m} />}
            {saving && <span class="msg-edited msg-inflight">Saving…</span>}
            {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
            {m.movedAt && <Moved m={m} />}
            <DisappearsMark m={m} self={self} />
            <Marks m={m} />
            <ShiftWorthPill m={m} self={self} bot={!!author?.isBot} repliedToSelf={!!target && isSelfIdentity(target.authorId)} />
            {m.encryptionWarning && (
              <span class="msg-e2ee-warning" title={m.encryptionWarning} aria-label={m.encryptionWarning}>
                <Icon name="alert" size={12} />
              </span>
            )}
          </div>
        )}
        {grouped && (originCue === 'inline-platform' || originCue === 'inline-dither') && <OriginInline m={m} cue={originCue} />}
        {grouped && <ShiftWorthPill m={m} self={self} bot={!!author?.isBot} repliedToSelf={!!target && isSelfIdentity(target.authorId)} />}
        {mail ? (
          <MailWords m={m} quoteAbove={quoteAbove} />
        ) : m.forward && !m.deleted ? (
          <ForwardCardLazy m={m}>
            <RichHead m={m} />
            <Body m={m.forward.text !== undefined ? { ...m, body: m.forward.text } : m} tail={ticks} />
            <Attachments m={m} layout={pictures} />
            <Embeds m={m} />
            <SharedPostsLazy m={m} />
            <InviteCardsLazy m={m} body={m.forward.text ?? m.body} />
            <RichFoot m={m} />
          </ForwardCardLazy>
        ) : (
          <>
            {/* An event host's blast to every guest (docs/events.md): an announcement, marked as one. */}
            {m.blast && (
              <span class="msg-blast">
                <Icon name="announcement" size={12} /> Announcement to every guest
              </span>
            )}
            <RichHead m={m} />
            <StoryReplyLine m={m} />
            {m.poll ? <PollCardLazy m={m} fallback={<Body m={m} />} /> : gif ? null : <Body m={m.contacts ? withoutCardLines(m) : m} tail={ticks} />}
            <Attachments m={m} run={run} absorbed={absorbed} layout={pictures} switchable collapsible />
            <MissingFiles m={m} />
            <ContactCards m={m} />
            {gif ? (
              <MediaFold stateKey={`tl:gif:${m.id}`} label={gif.title ? `GIF: ${gif.title}` : 'GIF'} clickToFold>
                <PlainGif e={gif} />
              </MediaFold>
            ) : (
              <Embeds m={m} collapsible />
            )}
            <SharedPostsLazy m={m} />
            <InviteCardsLazy m={m} body={m.body} />
            <RichFoot m={m} />
          </>
        )}
        <SendFailures m={m} />
        {ticks && (!m.body || gif || m.deleted || (m.poll && !m.forward)) && <span class="msg-marks">{ticks}</span>}
        {grouped && (m.editedTs || m.edits) && !saving && !deleting && <Edited m={m} />}
        {grouped && saving && <span class="msg-edited msg-inflight">Saving…</span>}
        {grouped && deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        {grouped && m.movedAt && <Moved m={m} />}
        {grouped && <DisappearsMark m={m} self={self} />}
        {grouped && (m.pinned || m.rich?.silent || m.rich?.marks) && (
          <span class="msg-marks">
            <Marks m={m} />
          </span>
        )}
        <ReactionBar m={m} />
        {/* A plan the calendar found in this message (docs/calendar.md): nothing at all on a hub without a calendar. */}
        {calendarOn && <PlanChipLazy messageId={m.id} />}
        {thread && (
          <button class="thread-chip" onClick={() => openConv(thread)}>
            <Icon name="thread" size={13} />
            <b>{convTitle(thread)}</b>
            <span>{thread.lastMessage ? `${authorName(thread.lastMessage.authorId)}: ${plainBody(thread.lastMessage.text, thread.network)}` : 'Open thread'}</span>
          </button>
        )}
      </div>
      {hover && (
        <MsgActionsSlot
          m={m}
          bell={opened ? undefined : bell}
          mail={mail}
          saving={saving}
          deleting={deleting}
          reply={reply}
          onReply={onReply}
          onQuote={onQuote}
          referenced={referenced}
          onUnshade={onUnshade}
        />
      )}
    </div>
  );
});

// ------------------------------------------------------------------ timeline

/** Messages drawn at the newest end of a timeline. The rest stay in memory and are drawn as the view nears them. */
const WINDOW = 150;
/** Extra arrivals buffered before trimming the top edge in a batch, avoiding per-arrival top-edge layout churn. */
const WINDOW_TRIM_SLACK = 32;
/** How many more are drawn each time the view nears an end of what is drawn. */
const STEP = 100;

/**
 * How far from the newest end (px) the view still follows it: a new message, or one growing (a picture loading),
 * keeps it on screen. Further up, what you are reading stays still.
 */
const FOLLOW = 32;

/**
 * Brings a message to the middle of the view, as Discord does: one more than a screen and a half away is jumped to most
 * of the way at once, and the rest glides, so a far one takes no longer than a near one. `then` runs once it is there.
 */
function bringToCenter(scroller: HTMLElement | null, el: HTMLElement, then: () => void) {
  if (!scroller || reducedMotion()) {
    el.scrollIntoView({ block: 'center' });
    return then();
  }
  const box = scroller.getBoundingClientRect();
  /** How far the message's middle is below the view's (above: negative). */
  const offset = () => {
    const r = el.getBoundingClientRect();
    return r.top + r.height / 2 - (box.top + box.height / 2);
  };
  /** In the middle, or as near it as the view goes (column-reverse: scrollTop 0 at the newest end). */
  const there = () => {
    const o = offset();
    const top = Math.abs(scroller.scrollTop);
    return Math.abs(o) < 2 || (o > 0 && top < 1) || (o < 0 && top > scroller.scrollHeight - scroller.clientHeight - 1);
  };
  if (there()) return then();
  const off = offset();
  if (Math.abs(off) > box.height * 1.5) scroller.scrollTop += off - Math.sign(off) * box.height * 0.75;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    scroller.removeEventListener('scrollend', onEnd);
    then();
  };
  // The jump most of the way ends a scroll of its own before the glide: only the one that ends there counts.
  const onEnd = () => there() && finish();
  scroller.addEventListener('scrollend', onEnd);
  timer = setTimeout(finish, 1200);
}

/** What is drawn: from `from` (a message id; '^' the oldest held; null the newest WINDOW) to `to` (an id; null the newest). */
interface Drawn {
  key: string;
  from: string | null;
  to: string | null;
}

/** A channel's stream (StreamPane): its channel, a thread header's click, a click on a message (whose thread it picks). */
export interface StreamOpts {
  channel: string;
  /** Each thread with unread messages when the stream opened, read up to when: its "New" line goes by its own. */
  readTo: Map<string, number>;
  onOpen: (convId: string) => void;
  onPick: (convId: string) => void;
  onMissing: () => void;
}

/**
 * Where a stream was when a thread header opened that thread alone: back to the stream comes back to it (the message
 * at the top of the view, and how far below the view's top it was). Kept a while, for this session.
 */
const streamSpots = new Map<string, { id: string; y: number; at: number; thread: string }>();
const SPOT_KEPT = 30 * 60_000;
/** The timeline shown last (its key), so that a stream comes back to its spot only from the thread it opened. */
let lastShown = '';

/**
 * Binary-search live `.msg` children of `.timeline-inner` for a visible message inside `scroller`,
 * preferring one other than `avoidId` (the previous top edge can lose its header when grouped).
 * Anchors on `bottom` so a collapsing header leaves the message body and everything below it still.
 */
function findAnchorMsg(scroller: HTMLElement, avoidId: string | null): { id: string; bottom: number; boxTop: number; boxBottom: number } | null {
  const inner = scroller.firstElementChild;
  if (!inner) return null;
  const msgs = inner.getElementsByClassName('msg');
  const n = msgs.length;
  if (!n) return null;
  const box = scroller.getBoundingClientRect();
  let lo = 0;
  let hi = n - 1;
  let firstVis = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (msgs[mid].getBoundingClientRect().bottom > box.top) {
      firstVis = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (firstVis >= n) return null;
  const avoid = avoidId ? `m-${avoidId}` : '';
  let fallback: { id: string; bottom: number; boxTop: number; boxBottom: number } | null = null;
  for (let i = firstVis; i < Math.min(n, firstVis + 4); i++) {
    const el = msgs[i];
    if (!el.id) continue;
    const r = el.getBoundingClientRect();
    if (r.top >= box.bottom) break;
    if (el.id !== avoid) return { id: el.id, bottom: r.bottom, boxTop: box.top, boxBottom: box.bottom };
    fallback ??= { id: el.id, bottom: r.bottom, boxTop: box.top, boxBottom: box.bottom };
  }
  return fallback;
}

const forwardChunk = lazyChunk(() => import('./Forward.tsx'));
function ForwardCardLazy({ m, children }: { m: P.MessageView; children: ComponentChildren }) {
  const Card = forwardChunk.use(true).mod?.ForwardCard;
  return Card ? <Card m={m}>{children}</Card> : <>{children}</>;
}

const requestsChunk = lazyChunk(() => import('./Requests.tsx'));
export function LinkBannerLazy({ c }: { c: P.ConversationView }) {
  const C = requestsChunk.use(!!c.pending).mod?.LinkBanner;
  return C ? <C c={c} /> : null;
}
function RequestBarLazy({ r }: { r: P.RequestView }) {
  const C = requestsChunk.use(true).mod?.RequestBar;
  return C ? <C r={r} /> : null;
}
function RequestSentMarkLazy({ convs }: { convs: P.ConversationView[] }) {
  const need = convs.some((c) => !!c.pending && !c.pending.incoming);
  const C = requestsChunk.use(need).mod?.RequestSentMark;
  return C ? <C convs={convs} /> : null;
}
function RequestSentNoteLazy({ c }: { c: P.ConversationView | undefined }) {
  const need = !!c?.pending && !c.pending.incoming;
  const C = requestsChunk.use(need).mod?.RequestSentNote;
  return C ? <C c={c} /> : null;
}

const callUiChunk = lazyChunk(() => import('./Call.tsx'));
function mayShowCallButton(c: P.ConversationView): boolean {
  if (c.variant === 'voice' || c.variant === 'stage') return true;
  if (c.shape !== 'direct' && c.shape !== 'group') return false;
  return c.vantages.some((v) => {
    const a = db.accounts.get(v.accountId);
    return !!a && a.capabilities.includes('calls') && a.capabilities.includes('ringCalls');
  });
}
function JoinCallButtonLazy({ c }: { c: P.ConversationView }) {
  accountsRev.value;
  const need = mayShowCallButton(c);
  const C = callUiChunk.use(need).mod?.JoinCallButton;
  return C ? <C c={c} /> : null;
}

const inviteCardChunk = lazyChunk(() => import('./InviteCard.tsx'));
function InviteCardsLazy({ m, body }: { m: P.MessageView; body: string }) {
  const maybe = !!(body && (body.includes('://') || body.includes('discord.gg') || body.includes('t.me/') || body.includes('matrix.to')));
  const C = inviteCardChunk.use(maybe).mod?.InviteCards;
  return maybe && C ? <C m={m} body={body} /> : null;
}

const voiceLobbyChunk = lazyChunk(() => import('./VoiceLobby.tsx'));
function VoiceLobbyLazy({ c }: { c: P.ConversationView }) {
  const C = voiceLobbyChunk.use(true).mod?.VoiceLobby;
  return C ? <C c={c} /> : null;
}

const callSlotChunk = lazyChunk(() => import('./CallSlot.tsx'));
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

const TIMELINE_VIRTUAL_THRESHOLD = 400;

/**
 * Windowed virtualizer for very long timelines (`items.length > TIMELINE_VIRTUAL_THRESHOLD`).
 * Keeps `.msg` elements as direct children of `.timeline-inner`, renders every item in its true positional slot
 * (using `scrollToIndex` before jump/reveal/focus targets rather than out-of-order pinned rows), and isolates scroll
 * re-windowing from `Timeline` so already-mounted memoized messages do not re-render.
 */
function TimelineWindow({
  items,
  keys,
  estimates,
  scrollerRef,
  scrollToIndexRef,
  onWindowChange,
}: {
  items: readonly ComponentChildren[];
  keys: readonly string[];
  estimates: readonly number[];
  scrollerRef: { current: HTMLDivElement | null };
  scrollToIndexRef: { current: ((index: number, align?: 'start' | 'center' | 'end' | 'nearest') => void) | null };
  onWindowChange: { current: () => void };
}) {
  const estimate = useCallback((i: number) => estimates[i] ?? 64, [estimates]);
  const { active, range, topSpacerRef, botSpacerRef, scrollToIndex } = useVirtualList({
    scrollerRef,
    keys,
    estimateHeight: estimate,
    threshold: TIMELINE_VIRTUAL_THRESHOLD,
    overscanPx: 1400,
    overscanItems: 12,
    hysteresisPx: 400,
    reverse: true,
  });
  scrollToIndexRef.current = active ? scrollToIndex : null;
  // Notify Timeline immediately after the virtual window commits a new slice so pending quote/focus/spot jumps run.
  useLayoutEffect(() => {
    onWindowChange.current();
  }, [active, range]);
  if (!active) return <>{items}</>;
  return (
    <>
      <div key="__vtop" ref={topSpacerRef} aria-hidden="true" style={{ height: `${range.topSpacer}px`, flexShrink: 0 }} />
      {items.slice(range.start, range.end)}
      <div key="__vbot" ref={botSpacerRef} aria-hidden="true" style={{ height: `${range.bottomSpacer}px`, flexShrink: 0 }} />
    </>
  );
}

/** Local-day midnight bounds and stable key for a timestamp: avoids per-message Date allocations in the render loop. */
function localDaySpan(ts: number): { start: number; end: number; key: string } {
  const d = new Date(ts);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return { start, end, key: `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` };
}

function actionBarOf(msg: HTMLElement): HTMLElement | null {
  for (let c = msg.firstElementChild; c; c = c.nextElementSibling) {
    if (c instanceof HTMLElement && c.classList.contains('msg-actions')) return c;
  }
  return null;
}

function actionButtons(bar: HTMLElement): HTMLButtonElement[] {
  return [...bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter((b) => !b.hidden);
}

/** Keeps a single tab stop inside `.msg-actions` (`role="toolbar"`), with ArrowLeft/Right/Home/End moving across buttons. */
function syncActionBar(bar: HTMLElement, active?: HTMLElement | null) {
  const btns = actionButtons(bar);
  if (!btns.length) return;
  const pick =
    (active && btns.includes(active as HTMLButtonElement) ? active : null) ??
    btns.find((b) => b.getAttribute('tabindex') === '0') ??
    btns[0];
  for (const b of btns) b.tabIndex = b === pick ? 0 : -1;
}

/** Floating "Jump to latest" / "N new messages" pill, reading only its own signals so scroll toggles never redraw Timeline. */
function JumpLatestPill({
  detached,
  away,
  newCount,
  onJump,
}: {
  detached: boolean;
  away: Signal<boolean>;
  newCount: Signal<number>;
  onJump: () => void;
}) {
  const n = newCount.value;
  if (!detached && !away.value && n === 0) return null;
  return (
    <button
      class={`jump-latest${!detached && n > 0 ? ' has-new' : ''}`}
      data-track="jump to latest"
      data-detached={detached ? '1' : undefined}
      // Keep the keyboard up. After Android Back the box can still have focus, and keeping it
      // through a tap would reopen the keyboard the user just dismissed.
      onPointerDown={(e) => {
        if (isEditingFocus() && (!appKeyboard.peek() || imeHeight.peek() > 0)) e.preventDefault();
      }}
      onClick={onJump}
    >
      <Icon name="chevronDown" size={14} />
      <span>{jumpPillLabel(detached, n)}</span>
    </button>
  );
}

/** Mounted timelines' jump handlers, so the composer's edit bar can scroll/reveal its message in place. */
const timelineJumps = new Set<{ has: (convId: string) => boolean; jump: (id: string, convId?: string) => void }>();
function revealMessage(convId: string, id: string) {
  for (const t of timelineJumps) if (t.has(convId)) return t.jump(id, convId);
  document.getElementById(`m-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/**
 * Reads a place's persisted draft reply anchor without subscribing parent panes to `timelineRev`.
 * Live edits to the replied-to message are observed narrowly inside `ReplyBanner`.
 */
export function useDraftReply(place: string): P.MessageView | null {
  draftRepliesRev.value;
  useEffect(() => {
    pruneExpiredDrafts();
    touchDraftReply(place);
  }, [place]);
  return getDraftReply(place);
}

/** Scoped leaf for the composer's reply bar so only this row observes live timeline updates to the replied message. */
function ReplyBanner({
  reply,
  tkey,
  replyToggle,
  clearReply,
}: {
  reply: P.MessageView;
  tkey: string;
  replyToggle: ComponentChildren;
  clearReply: () => void;
}) {
  identitiesRev.value;
  accountsRev.value;
  timelineRev(tkey).value;
  const live = timelines.get(tkey)?.messages.find((m) => m.id === reply.id) ?? quoted.get(reply.id) ?? reply;
  return (
    <div class="composer-reply">
      <Icon name="reply" size={13} /> Replying to <b>{isSelfIdentity(live.authorId) ? 'yourself' : authorName(live.authorId)}</b>
      <span>{plainBody(live.body, live.network).slice(0, 80)}</span>
      {replyToggle}
      <button class="icon-btn small" data-track="cancel reply" onClick={clearReply} aria-label="Cancel reply">
        <Icon name="x" size={13} />
      </button>
    </div>
  );
}

/**
 * `chat`: a person's chat over several routes (PersonChat): messages name each account by its own name and picture
 * (Pairs.tsx headNames, over the routes shown); `badge`, whether pictures
 * carry the network's badge; `onFocus`, a route tag's click; `onMissing`, a message linked to (`focus`) that paging
 * back through the chat did not reach. `stream`: a channel's stream (StreamPane), a header where the thread changes.
 */
export function Timeline({ tkey, convIds, onReply, firstUnreadTs, focus, chat, stream }: { tkey: string; convIds: string[]; onReply: (m: P.MessageView) => void; firstUnreadTs: number | null; focus?: string; chat?: { badge: boolean; onFocus: (convId: string) => void; onMissing: () => void }; stream?: StreamOpts }) {
  useShiftWatcher();
  if (counting) rendered('Timeline');
  const tRev = timelineRev(tkey).value;
  const editingId = editing.value?.id;
  const scroller = useRef<HTMLDivElement>(null);
  const t = timelines.get(tkey);
  const openedId = notificationMessage.value;
  const placeKeys = convIds.length ? [...convIds, tkey] : [tkey];
  const refShaded = jumpHighlightsFor(placeKeys);
  const [flash, setFlash] = useState<string | null>(null);
  const scrolledTo = useRef<string | null>(null);
  const away = useSignal(false);
  const newCount = useSignal(0);
  const cancelJumpGlide = useRef<(() => void) | null>(null);
  const itemCount = useRef(0);
  // A message gone to via quote or link is lit up briefly (1.6s); Elsewhere jumps stay steadily shaded via `refShaded`.
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashIt = (id: string) => {
    if (jumpHighlightsFor(placeKeys)?.has(id)) return;
    clearTimeout(flashTimer.current);
    setFlash(null);
    requestAnimationFrame(() => setFlash(id));
    flashTimer.current = setTimeout(() => setFlash((f) => (f === id ? null : f)), 1700);
  };
  const onUnshade = useMemo(() => (id: string) => unshadeMessage(id), []);
  useEffect(() => () => {
    clearTimeout(flashTimer.current);
    cancelJumpGlide.current?.();
  }, []);
  useEffect(() => () => clearJumpHighlights(placeKeys), [tkey]);
  /** Whether the view follows the newest message (FOLLOW): it is drawn, and the view is at it. */
  const following = useRef(true);
  /** A jump to a message under way (goTo): its glide away from the newest end does not follow it back. */
  const jumping = useRef(false);
  const syncAway = (scrollTop: number) => {
    if (jumping.current) return;
    const dist = Math.abs(scrollTop);
    const far = dist > JUMP_SHOW_PX || drawn.current.to !== null;
    if (away.peek() !== far) away.value = far;
    if (!t?.detached && drawn.current.to === null && dist < 40 && newCount.peek() !== 0) newCount.value = 0;
  };
  const goTo = (el: HTMLElement, id: string) => {
    cancelJumpGlide.current?.();
    following.current = false;
    jumping.current = true;
    bringToCenter(scroller.current, el, () => {
      jumping.current = false;
      if (scroller.current) syncAway(scroller.current.scrollTop);
      flashIt(id);
    });
  };
  /** Cached scrollHeight, clientHeight and scrollTop (updated by ResizeObserver and layout effects) so onScroll avoids forced layouts. */
  const heightSeen = useRef(0);
  const clientHeightSeen = useRef(0);
  const topSeen = useRef(0);
  const isAnchored = (prevTop: number, scrollTop: number, prevH: number, liveH: number, prevC: number, liveC: number) =>
    prevTop !== 0 && Math.abs(scrollTop - prevTop) <= Math.abs(liveH - prevH) + (prevC > 0 ? Math.abs(liveC - prevC) : 0) + 2;
  /** A quoted message on its way to the screen (onQuote below). */
  const revealing = useRef<string | null>(null);
  const jumped = useRef<{ f?: string; r?: string; s?: string }>({});
  /** Scroll helper from TimelineWindow when virtualization is active (`items.length > TIMELINE_VIRTUAL_THRESHOLD`). */
  const scrollToVirtual = useRef<((index: number, align?: 'start' | 'center' | 'end' | 'nearest') => void) | null>(null);
  const itemIdxByMsgId = useRef<Map<string, number>>(new Map());
  const jumpVirtual = (slot: 'f' | 'r' | 's', id: string, align: 'start' | 'center' = 'center') => {
    const vIdx = itemIdxByMsgId.current.get(id);
    if (vIdx === undefined || !scrollToVirtual.current || jumped.current[slot] === id) return false;
    jumped.current[slot] = id;
    scrollToVirtual.current(vIdx, align);
    return true;
  };
  useEffect(() => {
    cancelJumpGlide.current?.();
    jumping.current = false;
    away.value = false;
    newCount.value = 0;
    revealing.current = null;
    jumped.current = {};
    // Back to a stream at its spot (streamSpots): not at the newest end.
    following.current = !focus && !spotHeld.current;
    spotHeld.current = false;
    lastShown = tkey;
    // A person's chat pages back through every route to the message, a stream through every thread; one too far
    // back shows its route, or its thread, alone.
    if (focus && (tkey.startsWith('p:') || tkey.startsWith('k:'))) void jumpInChat(tkey, focus).then((found) => !found && (chat ?? stream)?.onMissing());
    else if (focus) void jumpTo(convIds[0], focus);
    else loadTimeline(tkey);
    scrolledTo.current = null;
  }, [tkey, focus]);
  const flushFocus = () => {
    if (!focus || scrolledTo.current === focus) return;
    const el = document.getElementById(`m-${focus}`);
    if (!el) return void (jumpVirtual('f', focus) && (following.current = false));
    scrolledTo.current = focus;
    jumped.current.f = undefined;
    following.current = false;
    el.scrollIntoView({ block: 'center' });
    if (scroller.current) syncAway(scroller.current.scrollTop);
    flashIt(focus);
  };
  useEffect(flushFocus);

  const msgs = t?.messages ?? [];
  /** How many messages the timeline held when this was drawn: a page is merged into `msgs` before the redraw it asks for (onScroll). */
  const heldDrawn = msgs.length;
  const off = offline.value;
  // Settings → Adversarial features, or the chat's own say: kept deleted and disappeared messages not shown at all.
  const r = retention.value;
  // Memoize filtered list and id→index map across streaming slice redraws (tRev stays constant while peeling slices from RAM).
  const { all, at } = useMemo(() => {
    const list = r.adversarial ? msgs.filter((m) => !(m.deleted && m.gone?.kept) || showsGone(r, m.conversationId)) : msgs;
    const map = new Map<string, number>();
    for (let i = 0; i < list.length; i++) map.set(list[i].id, i);
    return { all: list, at: map };
  }, [tkey, tRev, msgs, msgs.length, msgs[0]?.id, msgs[msgs.length - 1]?.id, r.adversarial, r.showIn]);

  // A long timeline is drawn in part (docs/perf.md): a switch back to it draws the newest WINDOW, not all it holds.
  const [, redraw] = useState(0);
  const drawn = useRef<Drawn>({ key: tkey, from: null, to: null });
  if (drawn.current.key !== tkey) drawn.current = { key: tkey, from: null, to: null };
  // Back from a thread a header opened: the stream where it was (streamSpots), drawn around that message.
  const spot = useRef<{ id: string; y: number } | null>(null);
  const spotHeld = useRef(false);
  const spotTaken = useRef('');
  if (stream && spotTaken.current !== tkey && !focus && t) {
    spotTaken.current = tkey;
    const s = streamSpots.get(tkey);
    streamSpots.delete(tkey);
    const i = s && Date.now() - s.at < SPOT_KEPT && lastShown === `c:${s.thread}` ? at.get(s.id) : undefined;
    if (s && i !== undefined) {
      spot.current = s;
      spotHeld.current = true;
      following.current = false;
      if (i < all.length - WINDOW) drawn.current = { key: tkey, from: all[Math.max(0, i - STEP / 2)].id, to: i + STEP / 2 >= all.length - 1 ? null : all[i + STEP / 2].id };
    }
  }
  // And of that, the newest FIRST when it shows, then a slice more each time the page is idle (slices.ts).
  const [slices] = useState(() => new Slices());
  slices.begin(tkey);
  const [scrollStream] = useState(() => new ScrollStream());
  scrollStream.begin(tkey);
  const streamRaf = useRef(0);
  useEffect(
    () => () => {
      if (streamRaf.current) cancelAnimationFrame(streamRaf.current);
      streamRaf.current = 0;
    },
    [tkey],
  );
  const draw = (from: string | null, to: string | null) => {
    if (to !== drawn.current.to && drawn.current.to !== null) captureAnchor('bot', boundsMeta.current.lastId);
    else if (from !== drawn.current.from) captureAnchor('top', boundsMeta.current.firstId);
    drawn.current = { key: tkey, from, to };
    slices.whole();
    redraw((n) => n + 1);
  };
  const around = (i: number): [string, string | null] => [all[Math.max(0, i - STEP / 2)].id, i + STEP / 2 >= all.length - 1 ? null : all[i + STEP / 2].id];
  const winStartId = useRef<{ key: string; id: string | null }>({ key: tkey, id: null });
  if (winStartId.current.key !== tkey) winStartId.current = { key: tkey, id: null };
  const bounds = () => {
    const d = drawn.current;
    const toAt = d.to ? at.get(d.to) : undefined;
    const end = toAt === undefined ? all.length : toAt + 1;
    const fromAt = d.from === '^' ? 0 : d.from ? at.get(d.from) : undefined;
    if (fromAt !== undefined && fromAt < end) {
      winStartId.current.id = null;
      return { start: fromAt, end };
    }
    // Hysteresis at the newest window: hold the top message steady across live arrivals until slack is exceeded.
    if (d.from === null && d.to === null && all.length > WINDOW) {
      const heldId = winStartId.current.id;
      const heldIdx = heldId ? at.get(heldId) : undefined;
      if (heldIdx !== undefined && heldIdx < end && end - heldIdx <= WINDOW + WINDOW_TRIM_SLACK) {
        return { start: heldIdx, end };
      }
      const nextStart = Math.max(0, end - WINDOW);
      winStartId.current.id = all[nextStart]?.id ?? null;
      return { start: nextStart, end };
    }
    return { start: Math.max(0, end - WINDOW), end };
  };
  // A message linked to (?m=) that is held but not drawn: draw what is around it.
  if (focus && scrolledTo.current !== focus) {
    const i = at.get(focus);
    const b = bounds();
    if (i !== undefined && (i < b.start || i >= b.end)) {
      const [from, to] = around(i);
      drawn.current = { key: tkey, from, to };
    }
    slices.whole();
  }
  // And a quoted message that has just come in (onQuote below), likewise.
  const shown = revealing.current;
  const si = shown ? at.get(shown) : undefined;
  if (si !== undefined) {
    const b = bounds();
    if (si < b.start || si >= b.end) {
      const [from, to] = around(si);
      drawn.current = { key: tkey, from, to };
    }
    slices.whole();
  }
  const want = bounds();
  const end = want.end;
  const start = slices.start(want.start, end);
  /** Slices still to draw. */
  const more = start > want.start;
  const first = all[start];
  const last = all[end - 1];
  const showOlderLoading = !!(t?.loading && t.older && !t.prefetch && msgs.length > 0);

  // Scroll anchoring without layout reads during render:
  // - Synchronous redraws (`stepOlderRef`, `draw`, `whenIdle`, fill-view `useLayoutEffect`) call `captureAnchor()`
  //   right before `redraw()` (0 ms before Preact commits, outside render).
  // - Asynchronous store redraws (loading-indicator toggle, urgent older-page prepend) reuse `liveAnchor`, captured
  //   once in `onScroll` / `useLayoutEffect` when near an edge and tracked arithmetically (`bottom -= ΔscrollTop`) with
  //   zero layout reads while scrolling.
  // - Far above the viewport (`topRemaining > ANCHOR_EDGE_PX`), `column-reverse` already holds everything still with
  //   zero DOM measurements.
  const pendingAnchor = useRef<{ id: string; bottom: number } | null>(null);
  const liveAnchor = useRef<{ id: string; bottom: number; scrollTop: number; boxTop: number; boxBottom: number } | null>(null);
  const needsAnchor = useRef(false);
  const prevBounds = useRef<{ key: string; firstId: string | null; lastId: string | null; loading: boolean }>({ key: tkey, firstId: null, lastId: null, loading: false });
  const boundsMeta = useRef<{ firstId: string | null; lastId: string | null }>({ firstId: first?.id ?? null, lastId: last?.id ?? null });
  boundsMeta.current = { firstId: first?.id ?? null, lastId: last?.id ?? null };
  const captureAnchor = (edge: 'top' | 'bot', avoidId: string | null) => {
    if (pendingAnchor.current) return;
    const el = scroller.current;
    if (!el || Math.abs(el.scrollTop) <= 1) return;
    if (edge === 'top') {
      const topRemaining = heightSeen.current && clientHeightSeen.current ? heightSeen.current + el.scrollTop - clientHeightSeen.current : 0;
      if (topRemaining > ANCHOR_EDGE_PX) return;
    }
    const found = findAnchorMsg(el, avoidId);
    if (found) pendingAnchor.current = { id: found.id, bottom: found.bottom };
  };
  {
    const pb = prevBounds.current;
    if (pb.key !== tkey) {
      pendingAnchor.current = null;
      liveAnchor.current = null;
      needsAnchor.current = false;
    } else {
      const topChanged = (pb.firstId !== null && first && first.id !== pb.firstId) || pb.loading !== showOlderLoading;
      const botChanged = pb.lastId !== null && last && last.id !== pb.lastId && drawn.current.to !== null;
      if (topChanged || botChanged) needsAnchor.current = true;
    }
    prevBounds.current = { key: tkey, firstId: first?.id ?? null, lastId: last?.id ?? null, loading: showOlderLoading };
  }

  /** Step the drawn top edge back by one small streaming slice (or finish the next `Slices` step). */
  const stepOlderRef = useRef<() => void>(() => {});
  stepOlderRef.current = () => {
    if (more) {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    } else if (start > 0) {
      captureAnchor('top', boundsMeta.current.firstId);
      drawn.current = { key: tkey, from: all[Math.max(0, start - STREAM_SLICE)].id, to: drawn.current.to };
      slices.whole();
      redraw((n) => n + 1);
    }
  };
  const scheduleStream = () => {
    if (streamRaf.current) return;
    streamRaf.current = requestAnimationFrame(() => {
      streamRaf.current = 0;
      stepOlderRef.current();
    });
  };

  const watchKey = useRef({}).current;
  useEffect(() => () => noteNewest(watchKey, null), []);
  const onScroll = () => {
    // The glide calls us at its final position, including when a gesture interrupts it.
    if (cancelJumpGlide.current) return;
    const el = scroller.current;
    // Shown at the newest message (read as it comes): the hub sends the phones no push about it (activity.ts).
    noteNewest(watchKey, el && drawn.current.to === null && !t?.detached && Math.abs(el.scrollTop) < 40 ? convIds : null);
    if (!el) return;
    const scrollTop = el.scrollTop;
    const prevTop = topSeen.current;
    // Only read live scrollHeight when following the bottom (or before ResizeObserver's first measure): reading
    // scrollHeight while scrolled up on a phone forces a synchronous layout on every scroll frame.
    let scrollHeight = heightSeen.current;
    let clientHeight = clientHeightSeen.current;
    if (following.current || !scrollHeight || !clientHeight) {
      const prevH = scrollHeight;
      const prevC = clientHeight;
      const liveH = el.scrollHeight;
      const liveC = el.clientHeight;
      const grew = prevH > 0 && liveH !== prevH;
      scrollHeight = heightSeen.current = liveH;
      clientHeight = clientHeightSeen.current = liveC;
      // Scroll anchoring only shifts scrollTop when the view was already off 0 (never from 0 in column-reverse), and
      // by at most the size change; a scroll away from 0 or further than the growth is the user's (or scrollIntoView).
      const anchored = grew && isAnchored(prevTop, scrollTop, prevH, liveH, prevC, liveC);
      if (heldByPictures(el)) {
        following.current = false;
        topSeen.current = scrollTop;
      } else if (following.current && anchored && scrollTop !== 0) {
        el.scrollTop = 0;
        topSeen.current = 0;
      } else {
        following.current = !jumping.current && Math.abs(scrollTop) < FOLLOW && drawn.current.to === null && !t?.detached;
        topSeen.current = scrollTop;
      }
    } else if (heldByPictures(el)) {
      following.current = false;
      topSeen.current = scrollTop;
    } else {
      following.current = !jumping.current && Math.abs(scrollTop) < FOLLOW && drawn.current.to === null && !t?.detached;
      topSeen.current = scrollTop;
    }
    syncAway(topSeen.current);

    // Track a live edge anchor outside render: captured once upon entering the edge band, then updated
    // purely arithmetically (`bottom -= ΔscrollTop`) until it scrolls out of view.
    const topRemainingNow = scrollHeight && clientHeight ? scrollHeight + scrollTop - clientHeight : 0;
    const nearEdge = Math.abs(scrollTop) > 1 && (topRemainingNow <= ANCHOR_EDGE_PX || drawn.current.to !== null);
    if (!nearEdge) {
      liveAnchor.current = null;
    } else {
      const cur = liveAnchor.current;
      if (cur) {
        cur.bottom -= scrollTop - cur.scrollTop;
        cur.scrollTop = scrollTop;
        if (cur.bottom <= cur.boxTop || cur.bottom > cur.boxBottom + 200) {
          const refreshed = findAnchorMsg(el, drawn.current.to !== null ? boundsMeta.current.lastId : boundsMeta.current.firstId);
          liveAnchor.current = refreshed ? { ...refreshed, scrollTop } : null;
        }
      } else {
        const found = findAnchorMsg(el, drawn.current.to !== null ? boundsMeta.current.lastId : boundsMeta.current.firstId);
        liveAnchor.current = found ? { ...found, scrollTop } : null;
      }
    }

    // Stream buffered older messages smoothly and proactively prefetch the next page before hitting the top wall.
    // Skip while a programmatic jump (bringToCenter) is gliding so prepends never interrupt scrollIntoView smooth scroll.
    if (!jumping.current) {
      const plan = scrollStream.plan({
        scrollTop,
        scrollHeight,
        clientHeight,
        now: performance.now(),
        more,
        start,
        hasMore: !!t?.hasMore,
        loading: !!t?.loading,
        prefetching: !!t?.prefetch,
        offline: off,
        undrawn: (timelines.get(tkey)?.messages.length ?? 0) !== heldDrawn,
      });
      if (plan.draw === 'immediate') {
        if (streamRaf.current) (cancelAnimationFrame(streamRaf.current), (streamRaf.current = 0));
        stepOlderRef.current();
      } else if (plan.draw === 'frame') {
        scheduleStream();
      }
      if (plan.fetch === 'urgent') {
        if (t && !t.loading && t.hasMore) {
          if (drawn.current.from !== '^') drawn.current = { ...drawn.current, from: '^' };
          slices.extend(end - start);
        }
        void loadTimeline(tkey, true);
      } else if (plan.fetch === 'prefetch') {
        // Pin the drawn top edge to `first` so the prefetched page lands in memory without a sudden DOM dump;
        // rAF streaming then feeds those buffered messages into the DOM smoothly as scroll continues.
        if (drawn.current.from === null && first) {
          drawn.current = { key: tkey, from: first.id, to: drawn.current.to };
          slices.whole();
        }
        void loadTimeline(tkey, true, { prefetch: true });
      }
    }

    const d = drawn.current;
    if (d.to !== null) {
      if (Math.abs(scrollTop) < 400) {
        draw(d.from ?? first?.id ?? null, end - 1 + STEP >= all.length - 1 ? null : all[end - 1 + STEP].id);
      }
    } else if (t?.detached) {
      if (Math.abs(scrollTop) < 400) void loadNewer(tkey);
    } else if (Math.abs(scrollTop) < 40 && document.visibilityState === 'visible') {
      // A stream marks read the threads whose messages are drawn: what you saw, not every topic of the channel.
      const seen = stream ? [...new Set(all.slice(start, end).map((m) => m.conversationId))] : convIds;
      seen.forEach(markRead);
      // The newest message is on screen, read or not: what this stay could have seen (activity.ts).
      const newest = all[all.length - 1];
      if (newest) noteSeen(seen, newest.ts);
      // Back at the newest after drawing far up: only the newest again. What goes is above the view.
      if (d.from !== null && end - start > WINDOW + STEP) draw(null, null);
    }
  };
  const onScrollRef = useRef(onScroll);
  onScrollRef.current = onScroll;
  // Post-settle check (mark read at the newest end, or load older once back online): scoped to data/network changes
  // rather than re-arming a timer on every scroll-stream frame.
  useEffect(() => {
    const id = setTimeout(() => onScrollRef.current(), 300);
    return () => clearTimeout(id);
  }, [tkey, msgs.length, end, off, !!t?.loading]);
  // If a background prefetch just landed while the user is already near the top runway, start streaming immediately.
  useEffect(() => {
    if (!start || !scroller.current || jumping.current) return;
    const scrollHeight = heightSeen.current || scroller.current.scrollHeight;
    const clientHeight = clientHeightSeen.current || scroller.current.clientHeight;
    const topRemaining = Math.max(0, scrollHeight + scroller.current.scrollTop - clientHeight);
    if (topRemaining < Math.max(1200, clientHeight * 1.5) && Math.abs(scroller.current.scrollTop) > 80) scheduleStream();
  }, [tkey, msgs.length]);
  // The next slice once the page is idle (initial open fill or urgent load).
  useEffect(() => {
    if (!more) return;
    return whenIdle(() => {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    });
  });
  // Until the drawn messages fill the view, a slice more before it is painted: short ones may not, the first time.
  useLayoutEffect(() => {
    const el = scroller.current;
    // A view not laid out (a page out of sight) has nothing to fill.
    if (!more || !el || !el.clientHeight || slices.filled === tkey) return;
    if (el.scrollHeight > el.clientHeight) slices.filled = tkey;
    else {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    }
  });

  // Sends not yet here as messages: this device's copies until the hub has them, then the hub's rows (sendrows.ts).
  // A sent one goes once its message is here.
  // Asked only of sent rows, of which there are few.
  const here = (id: string) => msgs.some((x) => x.id === id);
  const sendNow = Date.now() + hubSends.value.offset;
  const open = hubSends.value.rows.some((r) => r.state === 'sending' || (r.state === 'sent' && !r.messageId));
  const own = open ? msgs.filter((x) => isSelfIdentity(x.authorId)).map((x) => ({ id: x.id, conversationId: x.conversationId, body: x.body ?? '', ts: x.ts })) : [];
  const mine = shownSends(convIds, pending.value, hubSends.value.rows, here, sendNow, own);
  // A sent one whose message never came goes after a while: drawn again then, since nothing else may change.
  const goneAt = Math.min(...mine.map((x) => x.goneAt ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(goneAt)) return;
    const t = setTimeout(() => redraw((n) => n + 1), Math.max(0, goneAt - (Date.now() + hubSends.value.offset)) + 50);
    return () => clearTimeout(t);
  }, [goneAt]);
  // Keep the visible message at the exact pixel across near-edge prepends/appends; off-edge prepends are already
  // held still by column-reverse without touching scrollTop.
  useLayoutEffect(() => {
    const wantAnchor = needsAnchor.current || !!pendingAnchor.current;
    needsAnchor.current = false;
    const a = pendingAnchor.current ?? (wantAnchor ? liveAnchor.current : null);
    pendingAnchor.current = null;
    if (!a) return;
    const el = scroller.current;
    const node = document.getElementById(a.id);
    if (!el || !node || Math.abs(el.scrollTop) <= 1) return;
    const moved = node.getBoundingClientRect().bottom - a.bottom;
    if (Math.abs(moved) >= 1) {
      el.scrollTop += moved;
      topSeen.current = el.scrollTop;
    }
    heightSeen.current = el.scrollHeight;
    const topRemaining = heightSeen.current && clientHeightSeen.current ? heightSeen.current + el.scrollTop - clientHeightSeen.current : 0;
    if (topRemaining <= ANCHOR_EDGE_PX || drawn.current.to !== null) {
      const box = el.getBoundingClientRect();
      const r = node.getBoundingClientRect();
      liveAnchor.current = { id: a.id, bottom: r.bottom, scrollTop: el.scrollTop, boxTop: box.top, boxBottom: box.bottom };
    } else {
      liveAnchor.current = null;
    }
  });

  const flushSpot = () => {
    const s = spot.current;
    const el = scroller.current;
    if (!s || !el) return;
    const node = document.getElementById(`m-${s.id}`);
    if (!node) return void jumpVirtual('s', s.id, 'start');
    spot.current = null;
    jumped.current.s = undefined;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - s.y;
    topSeen.current = el.scrollTop;
    syncAway(el.scrollTop);
  };
  useLayoutEffect(flushSpot);
  /** A thread header's click: where the stream is goes into streamSpots, then the thread opens alone. */
  const openThread = useRef((_: string) => {});
  openThread.current = (convId: string) => {
    const el = scroller.current;
    if (el) {
      const top = el.getBoundingClientRect().top;
      for (let i = start; i < end; i++) {
        const node = document.getElementById(`m-${all[i].id}`);
        const r = node?.getBoundingClientRect();
        if (r && r.bottom > top) {
          if (streamSpots.has(tkey)) streamSpots.delete(tkey);
          else if (streamSpots.size >= 100) streamSpots.delete(streamSpots.keys().next().value!);
          streamSpots.set(tkey, { id: all[i].id, y: r.top - top, at: Date.now(), thread: convId });
          break;
        }
      }
    }
    stream?.onOpen(convId);
  };
  const onHead = useMemo(() => (id: string) => openThread.current(id), []);
  // A reply's quote shows the message it quotes: drawn first if it is held but not drawn. One further back than the
  // timeline holds is fetched with the page around it, in place, as a link to a message is (jumpTo, jumpInChat); one
  // in another chat, or too far back in a person's chat, opens its own chat at it.
  const quote = useRef((_: string, __?: string) => {});
  quote.current = (id: string, convId?: string) => {
    const el = document.getElementById(`m-${id}`);
    following.current = false;
    const i = at.get(id);
    // Near the top of what is drawn there is nothing above it to centre it among: what is around it is drawn first.
    const edge = i !== undefined && i - start < 20 && (start > 0 || more);
    if (el && !edge) return goTo(el, id);
    revealing.current = id;
    jumped.current.r = undefined;
    if (!edge && jumpVirtual('r', id)) return;
    if (i !== undefined) return draw(...around(i));
    const q = quoted.get(id);
    const targetConv = q?.conversationId ?? convId;
    const away = () => {
      if (revealing.current === id) revealing.current = null;
      if (targetConv) openMessage(targetConv, id);
    };
    if (tkey.startsWith('p:') || tkey.startsWith('k:')) void jumpInChat(tkey, id).then((found) => !found && away());
    else if ((targetConv ?? convIds[0]) === convIds[0]) void jumpTo(convIds[0], id);
    else away();
  };
  const onQuote = useMemo(() => (id: string) => quote.current(id), []);
  const convIdsRef = useRef(convIds);
  convIdsRef.current = convIds;
  useEffect(() => {
    const entry = { has: (cid: string) => convIdsRef.current.includes(cid), jump: (id: string, cid?: string) => quote.current(id, cid) };
    timelineJumps.add(entry);
    return () => void timelineJumps.delete(entry);
  }, []);
  // The same function from one render to the next, so a message is not drawn again for a new one (memo.ts).
  const tagTo = useRef(chat?.onFocus);
  tagTo.current = chat?.onFocus;
  const onTag = useMemo(() => (id: string) => tagTo.current?.(id), []);
  const flushReveal = () => {
    const id = revealing.current;
    if (!id) return;
    const el = document.getElementById(`m-${id}`);
    if (!el) return void jumpVirtual('r', id);
    revealing.current = null;
    jumped.current.r = undefined;
    goTo(el, id);
  };
  useLayoutEffect(flushReveal);
  const activeMsg = useRef<HTMLElement | null>(null);
  const syncRoving = () => {
    const el = scroller.current;
    if (!el || touchOnly.value) return;
    const cur = activeMsg.current;
    if (cur && el.contains(cur) && cur.getAttribute('tabindex') === '0') return;
    const rows = el.querySelectorAll<HTMLElement>('.msg[id^="m-"][tabindex]');
    const last = rows[rows.length - 1] ?? null;
    if (!last) return;
    if (cur && cur !== last) cur.tabIndex = -1;
    last.tabIndex = 0;
    activeMsg.current = last;
  };
  useLayoutEffect(syncRoving);
  const hoveredActionId = useRef<string | null>(null);
  const focusedActionId = useRef<string | null>(null);
  const syncActionSlots = (nextHover: string | null, nextFocus: string | null) => {
    const prevHover = hoveredActionId.current;
    const prevFocus = focusedActionId.current;
    if (prevHover === nextHover && prevFocus === nextFocus) return;
    hoveredActionId.current = nextHover;
    focusedActionId.current = nextFocus;
    const slots = actionSlots.current.map;
    if (prevHover && prevHover !== nextHover && prevHover !== nextFocus) slots.get(prevHover)?.(false);
    if (prevFocus && prevFocus !== nextHover && prevFocus !== nextFocus && prevFocus !== prevHover) slots.get(prevFocus)?.(false);
    if (nextHover && nextHover !== prevHover && nextHover !== prevFocus) slots.get(nextHover)?.(true);
    if (nextFocus && nextFocus !== prevHover && nextFocus !== prevFocus && nextFocus !== nextHover) slots.get(nextFocus)?.(true);
  };
  const actionSlots = useRef<ActionSlots>({
    map: new Map(),
    resync: (target) => {
      const el = scroller.current;
      if (!el || touchOnly.value) return;
      const msg = target instanceof Element ? target.closest<HTMLElement>('.msg[id^="m-"]') : null;
      syncActionSlots(msg && el.contains(msg) ? msg.id.slice(2) : null, focusedActionId.current);
    },
  });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onOver = (e: Event) => {
      if (touchOnly.value) return;
      if (el.querySelector('.msg-actions.picking')) return;
      // Use Element (not HTMLElement) so hovering an <svg>/<path> icon inside .msg-actions stays inside the message.
      const target = e.target instanceof Element ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[id^="m-"]');
      const nextId = msg ? msg.id.slice(2) : null;
      if (nextId !== hoveredActionId.current) {
        if (!nextId && el.querySelector('.quick-reacts.dragging')) return;
        syncActionSlots(nextId, focusedActionId.current);
      }
    };
    const onLeave = () => {
      if (el.querySelector('.quick-reacts.dragging, .msg-actions.picking')) return;
      syncActionSlots(null, focusedActionId.current);
    };
    const onFocusIn = (e: FocusEvent) => {
      if (touchOnly.value) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[id^="m-"][tabindex]');
      if (!msg) return;
      if (activeMsg.current && activeMsg.current !== msg) {
        activeMsg.current.tabIndex = -1;
        delete activeMsg.current.dataset.msgFocus;
      }
      msg.tabIndex = 0;
      msg.dataset.msgFocus = '';
      activeMsg.current = msg;
      syncActionSlots(hoveredActionId.current, msg.id.slice(2));
      const bar = actionBarOf(msg);
      if (bar) syncActionBar(bar, bar.contains(target) ? target : null);
    };
    const onFocusOut = (e: FocusEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[data-msg-focus]');
      if (!msg) return;
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (next && msg.contains(next)) return;
      delete msg.dataset.msgFocus;
      if (focusedActionId.current === msg.id.slice(2)) syncActionSlots(hoveredActionId.current, null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (touchOnly.value || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) return;
      const bar = target.closest<HTMLElement>('.msg-actions');
      if (bar) {
        const btns = actionButtons(bar);
        const next = nextToolbarIndex(e.key, btns.indexOf(target as HTMLButtonElement), btns.length);
        if (next === null) return;
        e.preventDefault();
        e.stopPropagation();
        syncActionBar(bar, btns[next]);
        btns[next].focus();
        return;
      }
      if (!e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && target.matches('.msg[id^="m-"][tabindex]')) {
        const rows = [...el.querySelectorAll<HTMLElement>('.msg[id^="m-"][tabindex]')];
        const i = rows.indexOf(target);
        const nextIdx = e.key === 'ArrowUp' ? i - 1 : i + 1;
        if (nextIdx >= 0 && nextIdx < rows.length) {
          e.preventDefault();
          rows[nextIdx].focus();
          rows[nextIdx].scrollIntoView({ block: 'nearest' });
        }
      }
    };
    el.addEventListener('pointerover', onOver);
    el.addEventListener('pointermove', onOver);
    el.addEventListener('mouseover', onOver);
    el.addEventListener('mousemove', onOver);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('mouseleave', onLeave);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    el.addEventListener('keydown', onKeyDown);
    return () => {
      el.removeEventListener('pointerover', onOver);
      el.removeEventListener('pointermove', onOver);
      el.removeEventListener('mouseover', onOver);
      el.removeEventListener('mousemove', onOver);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('mouseleave', onLeave);
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
      el.removeEventListener('keydown', onKeyDown);
      hoveredActionId.current = null;
      focusedActionId.current = null;
    };
  }, []);
  const onWindowChange = useRef(() => {});
  onWindowChange.current = () => (flushSpot(), flushReveal(), flushFocus(), syncRoving());

  // The browser holds what is in view still while the content changes (scroll anchoring), unless the view is right at
  // the newest end: a pixel above it, a new message came in below the view and stayed out of sight. So while the view
  // follows the newest (FOLLOW), it is put back at the end whenever the content grows or shrinks, before it is painted.
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const box = inner.current;
    if (box?.dataset.ewTopPad) {
      box.style.paddingTop = '';
      delete box.dataset.ewTopPad;
      delete box.dataset.ewBasePad;
    }
    if (!el || !box || typeof ResizeObserver !== 'function') return;
    heightSeen.current = 0;
    clientHeightSeen.current = 0;
    topSeen.current = el.scrollTop;
    const stick = (entries: ResizeObserverEntry[]) => {
      const prevH = heightSeen.current;
      const prevC = clientHeightSeen.current;
      let liveH = prevH;
      let liveC = prevC;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const sz = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
        if (entry.target === box && sz > 0) liveH = sz;
        else if (entry.target === el && sz > 0) liveC = sz;
      }
      heightSeen.current = liveH;
      clientHeightSeen.current = liveC;
      if (prevC > 0 && liveC !== prevC) liveAnchor.current = null;
      // Fast-path when already pinned at bottom (`scrollTop === 0`): skip forced `el.scrollHeight` read.
      if (!following.current) return;
      const curTop = el.scrollTop;
      if (curTop === 0) {
        topSeen.current = 0;
        return;
      }
      // A run of pictures changing its way holds itself under the finger (PictureSwitch.tsx keepStill).
      const sh = el.scrollHeight;
      const ch = el.clientHeight;
      heightSeen.current = sh;
      clientHeightSeen.current = ch;
      if (prevH > 0 && isAnchored(topSeen.current, curTop, prevH, sh, prevC, ch) && !heldByPictures(el)) {
        el.scrollTop = 0;
        topSeen.current = 0;
      }
    };
    const ro = new ResizeObserver(stick);
    ro.observe(box);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tkey]);
  // A message of your own just sent goes to the newest end, from wherever the view was (Discord does the same). Only
  // one sent from this device: the hub's rows show every device's sends, and one from the phone moves no other view.
  const sent = useRef(0);
  useLayoutEffect(() => {
    const n = mine.filter((p) => sentHere.has(p.key)).length;
    const grew = n > sent.current;
    sent.current = n;
    const el = scroller.current;
    if (!grew || !el || end !== all.length) return;
    cancelJumpGlide.current?.();
    following.current = true;
    away.value = false;
    newCount.value = 0;
    el.scrollTop = 0;
    topSeen.current = 0;
  });

  // Count newly arrived messages below the view while scrolled up (ignores prepends, edits, glides, and initial load).
  const lastTail = useRef<{ key: string; id: string | null }>({ key: tkey, id: null });
  const tailId = all.length ? all[all.length - 1].id : null;
  useEffect(() => {
    const prev = lastTail.current;
    lastTail.current = { key: tkey, id: tailId };
    if (prev.key !== tkey || !prev.id || !tailId || t?.detached) return;
    const el = scroller.current;
    if (following.current || jumping.current || !el) return;
    if (drawn.current.to === null && Math.abs(el.scrollTop) < 40) return;
    const added = countArrivedAfter(all, prev.id);
    if (added > 0) newCount.value += added;
  }, [tkey, tailId, !!t?.detached]);

  const jumpLatest = () => {
    cancelJumpGlide.current?.();
    away.value = false;
    newCount.value = 0;
    if (t?.detached) {
      following.current = true;
      jumping.current = false;
      draw(null, null);
      void toLatest(tkey);
      // Off the old message in the address too, so a reload (a new build) does not jump back to it.
      const r = route.value;
      if ('msg' in r && r.msg) go({ ...r, msg: undefined }, true);
      return;
    }
    const el = scroller.current;
    if (drawn.current.to !== null) {
      following.current = true;
      jumping.current = false;
      draw(null, null);
      if (el) {
        el.scrollTop = 0;
        topSeen.current = 0;
      }
      return;
    }
    if (!el) return;
    // When TimelineWindow virtualization is active, jump directly so mid-glide spacer measurement never fights smooth scroll.
    if (scrollToVirtual.current) {
      following.current = true;
      jumping.current = false;
      if (drawn.current.from !== null && end - start > WINDOW + STEP) draw(null, null);
      else if (itemCount.current > 0) scrollToVirtual.current(itemCount.current - 1, 'end');
      el.scrollTop = 0;
      topSeen.current = 0;
      onScrollRef.current();
      return;
    }
    if (reducedMotion() || Math.abs(el.scrollTop) < 2) {
      jumping.current = false;
      following.current = true;
      el.scrollTop = 0;
      topSeen.current = 0;
      onScrollRef.current();
      return;
    }
    // A snap followed by native smooth scrolling fires an early scrollend, bringing the button back
    // mid-jump. Ease from the actual position to zero in one pass, even as rows change height.
    const from = el.scrollTop;
    const screens = Math.abs(from) / Math.max(1, el.clientHeight);
    const duration = Math.min(320, 180 + 40 * screens);
    const started = performance.now();
    const input = new AbortController();
    let frame: number;
    following.current = false;
    jumping.current = true;
    const abort = () => {
      cancelAnimationFrame(frame);
      input.abort();
      cancelJumpGlide.current = null;
      jumping.current = false;
    };
    const stop = () => {
      abort();
      onScrollRef.current();
    };
    const step = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - started) / duration));
      el.scrollTop = from * (1 - t * t * (3 - 2 * t));
      if (t < 1) frame = requestAnimationFrame(step);
      else stop();
    };
    cancelJumpGlide.current = abort;
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      el.addEventListener(event, stop, { passive: true, signal: input.signal });
    }
    frame = requestAnimationFrame(step);
  };

  // A switch is done once the newest message is on screen, or the hub has answered (docs/perf.md).
  const painted = useRef('');
  useEffect(() => {
    if (!t || painted.current === tkey) return;
    const newestHeld = msgs[msgs.length - 1];
    const newest = tkey.startsWith('c:') ? db.conversations.get(tkey.slice(2))?.lastMessage?.id : newestHeld?.id;
    if (t.loading && !(newestHeld && newestHeld.id === newest)) return;
    painted.current = tkey;
    markPainted('dither:timeline', { key: tkey, messages: msgs.length });
  });
  const items: ComponentChildren[] = [];
  const itemKeys: string[] = [];
  const itemEst: number[] = [];
  const msgItemIdx = new Map<string, number>();
  const pushItem = (el: ComponentChildren, key: string, est: number, msgId?: string) => {
    const idx = items.length;
    items.push(el);
    itemKeys.push(key);
    itemEst.push(est);
    if (msgId) msgItemIdx.set(msgId, idx);
  };
  let prev: P.MessageView | null = null;
  // Reuse `at` when `all === msgs` (the common case) to avoid allocating a second full Map every render.
  const hiddenById = all === msgs ? null : new Map(msgs.map((x) => [x.id, x]));
  const msgById = (id: string) => {
    if (hiddenById) return hiddenById.get(id);
    const idx = at.get(id);
    return idx === undefined ? undefined : all[idx];
  };
  // What came in after what you saw, for a send held by it: marked where it is.
  const cameSince = new Set(mine.flatMap((x) => x.hold?.ids ?? []));
  const saving = savingIds.value;
  const deleting = deletingIds.value;
  // A person's chat: how each account in it is named (the routes shown; a bot in a DM is not among them).
  const heads = chat ? headNames(convIds) : null;
  const unreadFrom = stream
    ? all.findIndex((m) => m.ts > (stream.readTo.get(m.conversationId) ?? Infinity) && !isSelfIdentity(m.authorId))
    : firstUnreadTs === null
      ? -1
      : all.findIndex((m) => m.ts > firstUnreadTs && !isSelfIdentity(m.authorId));
  // Cached local-day span: avoids allocating two Date objects per message on every render.
  let daySpan: { start: number; end: number; key: string } | null = null;
  const inDaySpan = (ts: number) => daySpan !== null && ts >= daySpan.start && ts < daySpan.end;
  const setDaySpan = (ts: number) => (daySpan = localDaySpan(ts));
  const groups = (prev: P.MessageView | null, m: P.MessageView) =>
    !!prev && prev.authorId === m.authorId && prev.conversationId === m.conversationId && m.ts - prev.ts < 7 * 60_000 && (inDaySpan(prev.ts) && inDaySpan(m.ts) ? true : sameDay(prev.ts, m.ts)) && prev.kind !== 'system' && prev.kind !== 'call' && m.kind !== 'call' && !m.replyToId && prev.sms === m.sms && prev.mail?.threadId === m.mail?.threadId && !m.mail?.only;
  // Mail (mail/chats.ts): the subject where the thread changes, except in the thread's own chat, which it names.
  const ownThread = tkey.startsWith('c:mth_');
  let lastThread: string | null = null;
  // Unified elsewhere rows (docs/chats.md "Elsewhere", ui/Elsewhere.tsx): multi-person mail threads, group chats,
  // channels and public posts, gathered per day gap between DM messages on both multi-route chats and 1-route DMs.
  const elsewherePerson = tkey.startsWith('p:')
    ? db.persons.get(tkey.slice(2))
    : tkey.startsWith('c:')
      ? (() => {
          const dc = db.conversations.get(tkey.slice(2));
          return dc?.shape === 'direct' && dc.peerPersonId ? db.persons.get(dc.peerPersonId) : undefined;
        })()
      : undefined;
  const elsewhere = elsewherePerson && !elsewherePerson.isSelf ? (t?.elsewhere ?? []) : [];
  let ew = 0;
  const elsewhereUpTo = (ts: number) => {
    if (ew >= elsewhere.length || elsewhere[ew].ts > ts) return;
    const from = ew;
    while (ew < elsewhere.length && elsewhere[ew].ts <= ts) ew++;
    const chunk = elsewhere.slice(from, ew);
    pushItem(<ElsewhereRows key={`ew-${chunk[0].messageId}`} view={`person:${elsewherePerson!.id}`} person={elsewherePerson!} items={chunk} />, `ew-${chunk[0].messageId}`, 56);
    above = null;
  };
  // Before the first message drawn, nothing older than it: those are above, with older pages. At the start of the
  // history they come first.
  if (elsewhere.length && all[start] && (t?.hasMore || start > 0)) while (ew < elsewhere.length && elsewhere[ew].ts < all[start].ts) ew++;
  // One person's pictures one after another are one run, drawn by its last message (docs/pictures.md); a message of
  // it that is nothing but pictures has no row of its own. How each chat draws them, once per chat.
  const runs = pictureRuns(all, start, end, (p, m, i) => groups(p, m) && i !== unreadFrom && p.sentFrom === m.sentFrom);
  const layouts = new Map<string, PictureLayout>();
  const layoutOf = (cid: string) => layouts.get(cid) ?? layouts.set(cid, pictureLayout(cid)).get(cid)!;
  // A phone's switch for a run sits on its first row, with that row's words (ui/PictureSwitch.tsx).
  const chipped = new Set<P.MessageView[]>();
  // The row above, for grouping: a left-out row isn't one.
  let above: P.MessageView | null = null;
  const originTracker = createOriginTracker();
  const dayStyle = pref('dayDivider') ?? 'date';
  const collapseQuiet = convIds.length === 1 && !chat && !!(pref('collapseQuiet') ?? {})[convIds[0]];
  let keptInterest: Set<string> | null = null;
  if (collapseQuiet) {
    const slice = all.slice(start, end);
    const base = new Set<string>();
    for (const m of slice) {
      const target = m.replyToId ? (msgById(m.replyToId) ?? quoted.get(m.replyToId) ?? null) : null;
      const author = m.authorId ? db.identities.get(m.authorId) : undefined;
      if (
        messageInterest(m, {
          self: isSelfIdentity(m.authorId),
          bot: !!author?.isBot,
          repliedToSelf: !!target && isSelfIdentity(target.authorId),
        }).interesting
      ) {
        base.add(m.id);
      }
    }
    const parents = contextParentsOf(slice, base);
    keptInterest = new Set([...base, ...parents]);
  }
  const quietBuf: { m: P.MessageView; el: ComponentChildren }[] = [];
  const flushQuiet = () => {
    if (!quietBuf.length) return;
    if (quietBuf.length === 1) {
      pushItem(quietBuf[0].el, quietBuf[0].m.id, 44, quietBuf[0].m.id);
    } else {
      const authors: string[] = [];
      const seenA = new Set<string>();
      for (const q of quietBuf) {
        const who = authorName(q.m.authorId);
        if (who && !seenA.has(who)) {
          seenA.add(who);
          authors.push(who);
        }
      }
      const firstId = quietBuf[0].m.id;
      pushItem(
        <QuietRunFold key={`qr-${firstId}`} runKey={`qr:${convIds[0]}:${firstId}`} count={quietBuf.length} authors={authors}>
          {quietBuf.map((q) => q.el)}
        </QuietRunFold>,
        `qr-${firstId}`,
        36,
      );
    }
    quietBuf.length = 0;
  };
  for (let i = start; i < end; i++) {
    const m = all[i];
    if (elsewhere.length) {
      flushQuiet();
      elsewhereUpTo(m.ts - 1);
    }
    const sameAsSpan = inDaySpan(m.ts);
    const newDay = !prev || !sameAsSpan || !inDaySpan(prev.ts);
    if (!sameAsSpan) {
      flushQuiet();
      resetOriginTracker(originTracker);
      const span = setDaySpan(m.ts);
      pushItem(
        <div key={`day-${span.key}`} class="day-sep" data-row-key={`day-${span.key}`}>
          <span title={fullTime(m.ts)}>{dayLabel(m.ts, undefined, dayStyle)}</span>
        </div>,
        `day-${span.key}`,
        34,
      );
    }
    if (i === unreadFrom) {
      flushQuiet();
      pushItem(<div key="new-sep" class="new-sep" data-row-key="new-sep"><span>New</span></div>, 'new-sep', 28);
    }
    // A stream: the thread's name where it changes (stream.ts headBefore), and its messages grouped under it.
    if (stream && headBefore(prev, m, newDay)) {
      flushQuiet();
      resetOriginTracker(originTracker);
      pushItem(<ThreadHead key={`h-${m.id}`} conv={db.conversations.get(m.conversationId)} onOpen={onHead} />, `h-${m.id}`, 34);
      above = null;
    }
    // A push's copy, before the hub has answered (arrived.ts): what came before it may not be here yet.
    if (isArrivedCopy(m) && !(prev && isArrivedCopy(prev))) {
      flushQuiet();
      pushItem(
        <div key={`arr-${m.id}`} class="day-sep arrived-sep" role="note">
          <span>From notifications · earlier messages may be missing until the hub is back</span>
        </div>,
        `arr-${m.id}`,
        34,
      );
    }
    const run = runs.get(m.id);
    const ends = !!run && run[run.length - 1] === m;
    if (run && !ends && onlyPictures(m)) {
      prev = m;
      continue;
    }
    const isQuiet = !!keptInterest && !keptInterest.has(m.id) && flash !== m.id;
    const prevInGroup = isQuiet ? quietBuf[quietBuf.length - 1]?.m ?? null : above;
    const grouped = isQuiet ? quietBuf.length > 0 && groups(quietBuf[quietBuf.length - 1].m, m) : groups(above, m);
    const originCue = nextOriginCue(originTracker, m, { self: isSelfIdentity(m.authorId), grouped, prevInGroup });
    const subject = !!m.mail && !ownThread && m.mail.threadId !== lastThread;
    if (m.mail) lastThread = m.mail.threadId;
    const target = m.replyToId ? (msgById(m.replyToId) ?? quoted.get(m.replyToId) ?? null) : null;
    const thread = m.threadId ? (db.conversations.get(m.threadId) ?? null) : null;
    // All chats together: where the route changes, grouping breaks (above) and the head line says which route.
    const tag = !!chat && convIds.length > 1 && !grouped && (!prev || prev.conversationId !== m.conversationId);
    const head = heads && m.authorId ? heads.get(m.authorId) : undefined;
    const el = (
      <MessageItem
        key={m.id}
        opened={m.id === openedId}
        m={m}
        grouped={grouped}
        onReply={onReply}
        onQuote={onQuote}
        highlight={flash === m.id}
        editing={m.id === editingId}
        referenced={!!refShaded?.has(m.id)}
        onUnshade={refShaded?.has(m.id) ? onUnshade : undefined}
        target={target}
        thread={thread}
        who={head?.name}
        whoIdent={head?.ident}
        net={!!chat?.badge}
        tag={tag}
        onTag={chat ? onTag : undefined}
        pictures={layoutOf(m.conversationId)}
        run={ends ? run : undefined}
        absorbed={!!run && !ends}
        chipRun={run && !chipped.has(run) ? (chipped.add(run), run) : undefined}
        subject={subject}
        quoteAbove={!!m.mail?.inReplyTo && prev?.mail?.messageId === m.mail.inReplyTo}
        cameSince={cameSince.has(m.id)}
        saving={saving.has(m.id)}
        deleting={deleting.has(m.id)}
        originCue={originCue}
      />
    );
    if (isQuiet) {
      quietBuf.push({ m, el });
    } else {
      flushQuiet();
      const est = m.attachments?.length ? 220 : grouped ? (originCue ? 52 : 32) : 58;
      pushItem(el, m.id, est, m.id);
      above = m;
    }
    prev = m;
  }
  flushQuiet();
  if (elsewhere.length && end === all.length) elsewhereUpTo(Infinity);
  itemIdxByMsgId.current = msgItemIdx;
  itemCount.current = items.length;
  // Your mail from here still in the outbox (MailChat.tsx): under the newest message.
  const mailPlaces = end === all.length ? convIds.filter(isMailPlace) : [];

  return (
    <div class="timeline-wrap">
      <div class="timeline-scroll" ref={scroller} onScroll={onScroll}>
        <div class="timeline-inner" ref={inner} onClick={stream ? (e) => pickFrom(e, msgById, stream) : undefined}>
          {t && !t.hasMore && msgs.length > 0 && start === 0 && <div class="timeline-start">This is the start of what dither-chat has stored here.</div>}
          {/* Out of reach, what is not on the device waits for the hub, said rather than spun (Offline.tsx); its
              coming back draws this again, and the scroll check after it loads them. */}
          {off && msgs.length > 0 && (t?.loading || (t?.hasMore && start === 0)) ? (
            <div class="older-wait">Older messages load when the hub is back</div>
          ) : off && t?.loading ? (
            <div class="older-wait">Messages load when the hub is back</div>
          ) : (
            // Older messages spin where they will come; an open says so in the line over the message box (OpenBar.tsx),
            // over what this device kept or an empty pane, nothing spinning in the middle.
            showOlderLoading && <Loading inline label="Loading older messages" />
          )}
          {t && !t.loading && msgs.length === 0 && <Empty icon="groups" title="No messages yet" />}
          <MsgActionsSlotContext.Provider value={actionSlots.current}>
            <TimelineWindow items={items} keys={itemKeys} estimates={itemEst} scrollerRef={scroller} scrollToIndexRef={scrollToVirtual} onWindowChange={onWindowChange} />
          </MsgActionsSlotContext.Provider>
          {mailPlaces.length > 0 && <MailSends key="sends" places={mailPlaces} held={msgs} />}
          {/* Not yet sent: after the newest, so only while the newest is drawn. */}
          {end === all.length &&
            mine.map((p) => (
              <div key={p.key} class={`msg pending ${p.mark}${p.queued ? ' queued' : ''}${p.behind ? ' behind' : ''}${p.files.length ? ' with-files' : ''}`} data-temp-id={p.key}>
                <div class="msg-gutter" />
                <div class="msg-main">
                  <PendingBody body={p.body} conversationId={p.conversationId} />
                  {p.files.length ? <PendingFiles tempId={p.key} names={p.files} held={p.filesComing} /> : null}
                  <PendingNote s={p} />
                </div>
              </div>
            ))}
          {/* Next unread topic (docs/threads.md "Next unread"): one mount for a thread's page and a channel's stream. */}
          {!tkey.startsWith('p:') && convIds[0] && <NextUnreadBar at={convIds[0]} stream={!tkey.startsWith('c:')} bottom={end === all.length && !t?.detached && msgs.length > 0} />}
          <TheirDayHost />
        </div>
      </div>
      <JumpLatestPill detached={!!t?.detached} away={away} newCount={newCount} onJump={jumpLatest} />
    </div>
  );
}

/** A click on a stream's message picks its thread for the box (StreamPane), unless it was on a link or a button. */
function pickFrom(e: MouseEvent, byId: (id: string) => P.MessageView | undefined, stream: StreamOpts) {
  const target = e.target as Element;
  if (target.closest('a, button, input, textarea, .stream-head')) return;
  const row = target.closest('.msg[id^="m-"]');
  const m = row && byId(row.id.slice(2));
  if (m) stream.onPick(m.conversationId);
}

/**
 * Where a stream's thread changes: the thread's name (a resolved topic's Resolved chip, its name without the ✔), a
 * click opening it alone; or, back among a room's own messages, the room's name.
 */
const ThreadHead = memo(function ThreadHead({ conv, onOpen }: { conv: P.ConversationView | undefined; onOpen: (convId: string) => void }) {
  if (conv) convRev(conv.id).value;
  convNamesRev.value; // the thread's or room's name
  identitiesRev.value;
  accountsRev.value;
  if (counting) rendered('ThreadHead');
  if (!conv) return <div class="stream-head" />;
  if (conv.shape !== 'thread')
    return (
      <div class="stream-head own" role="heading" aria-level={3}>
        <span class="stream-head-own">
          <Icon name="hash" size={12} /> {convLabel(conv)}
        </span>
      </div>
    );
  return (
    <div class="stream-head" role="heading" aria-level={3}>
      <button class="stream-head-open" data-track="thread header" title={`Open this ${threadWords(conv).one} alone`} onClick={() => onOpen(conv.id)}>
        <Icon name="thread" size={12} />
        <span class="stream-head-name">{convTitle(conv)}</span>
        {resolvedTopic(conv) && (
          <span class="forum-tag resolved">
            <Icon name="check" size={11} /> Resolved
          </span>
        )}
        <Icon name="chevronRight" size={12} class="stream-head-go" />
      </button>
    </div>
  );
});

// ------------------------------------------------------------------ pane-wide file drop

interface PaneDropController {
  set: (fn: ((files: File[]) => void) | null) => void;
}

const PaneDropContext = createContext<PaneDropController | null>(null);

function hasDraggedFiles(e: DragEvent): boolean {
  return !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
}

function PaneDropOverlay({ dropping }: { dropping: Signal<boolean> }) {
  if (!dropping.value) return null;
  return (
    <div class="pane-drop" aria-hidden="true">
      <div class="pane-drop-card">
        <Icon name="paperclip" size={24} />
        <span>Drop files to attach</span>
      </div>
    </div>
  );
}

/**
 * Chat pane wrapper that accepts dragged files anywhere over the timeline or composer without
 * child-boundary dragleave flicker. Active only when a mounted Composer allows attaching files.
 */
export function DropPane({ class: cls, children }: { class?: string; children: ComponentChildren }) {
  const handler = useRef<((files: File[]) => void) | null>(null);
  const depth = useRef(new DropDepth());
  const dropping = useSignal(false);
  const clear = useCallback(() => {
    depth.current.reset();
    if (dropping.peek()) dropping.value = false;
  }, []);
  const ctrl = useMemo<PaneDropController>(
    () => ({
      set(fn) {
        handler.current = fn;
        if (!fn) clear();
      },
    }),
    [clear],
  );
  // OS file drags never fire `dragend` on drop targets: clear any stale overlay on blur, drop, or next pointer move.
  useEffect(
    () =>
      effect(() => {
        if (!dropping.value) return;
        window.addEventListener('blur', clear);
        window.addEventListener('drop', clear);
        window.addEventListener('pointermove', clear, { passive: true });
        return () => {
          window.removeEventListener('blur', clear);
          window.removeEventListener('drop', clear);
          window.removeEventListener('pointermove', clear);
        };
      }),
    [clear],
  );
  const onDragEnter = (e: DragEvent) => {
    if (!handler.current || !hasDraggedFiles(e)) return;
    e.preventDefault();
    if (depth.current.enter(true) && !dropping.peek()) dropping.value = true;
  };
  const onDragOver = (e: DragEvent) => {
    if (!handler.current || !hasDraggedFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!dropping.peek()) {
      depth.current.depth = Math.max(1, depth.current.depth);
      dropping.value = true;
    }
  };
  const onDragLeave = (e: DragEvent) => {
    const inside = !!e.relatedTarget && (e.currentTarget as Element).contains(e.relatedTarget as Node);
    if (!depth.current.leave(inside) && dropping.peek()) dropping.value = false;
  };
  const onDrop = (e: DragEvent) => {
    clear();
    const fn = handler.current;
    if (!fn || !hasDraggedFiles(e) || e.defaultPrevented) return;
    e.preventDefault();
    const list = [...(e.dataTransfer?.files ?? [])];
    if (list.length) fn(list);
  };
  return (
    <PaneDropContext.Provider value={ctrl}>
      <section
        class={`pane${cls ? ` ${cls}` : ''}`}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDragEnd={clear}
        onDrop={onDrop}
      >
        {children}
        <PaneDropOverlay dropping={dropping} />
      </section>
    </PaneDropContext.Provider>
  );
}

// ------------------------------------------------------------------ composer

// The phone's + panel is a chunk of its own, loaded at the first press of + (ui/panel/Panel.tsx).
type Panels = typeof import('./panel/Panel.tsx');
let panels: Panels | null = null;
let loadingPanels: Promise<Panels> | null = null;
const loadPanels = () =>
  (loadingPanels ??= import('./panel/Panel.tsx').then(
    (m) => (panels = m),
    (e) => {
      loadingPanels = null;
      throw e;
    },
  ));
type NativeCamMod = typeof import('./NativeCamera.tsx');
let nativeCamMod: NativeCamMod | null = null;
let loadingNativeCam: Promise<NativeCamMod> | null = null;
const loadNativeCam = () =>
  (loadingNativeCam ??= import('./NativeCamera.tsx').then(
    (m) => (nativeCamMod = m),
    (e) => {
      loadingNativeCam = null;
      throw e;
    },
  ));

export function Composer({ targets, placeholder, reply, clearReply, disabledReason, routed, draft, post, also, full, timeline, draftFlush }: {
  targets: { convId: string; accountId?: string };
  /** The other chats shown above the box (a person's routes, a stream's threads): Edit on a held send of one of them puts its text here. */
  also?: string[];
  /** Timeline key holding the messages shown above the box, for ArrowUp quick-edit and live reply snippets. */
  timeline?: string;
  placeholder: string;
  /** Where the half-written message is kept, when not by its conversation: a stream's, whichever thread it goes to. */
  draft?: string;
  /** Sends a new topic's first message instead (StreamPane): false when it did not go, and the text comes back. */
  post?: (body: string, attachments: string[]) => Promise<boolean>;
  /** A mail chat: opens the full mail editor on what the box holds (MailBox); true when the words went into it, and the box is emptied. */
  full?: (body: string) => Promise<boolean>;
  /** A person page: the line over the box says where the message goes (ui/Pairs.tsx), so the placeholder is just "Message". */
  routed?: boolean;
  /** Switching the send route can keep focus, so blur may not flush the last keystroke. */
  draftFlush?: { current: (() => void) | null };
  reply: P.MessageView | null;
  clearReply: () => void;
  disabledReason?: string | null;
}) {
  accountsRev.value; // which accounts are connected, and what they can send
  spacesRev.value; // space upload limits and parent chain for attachmentLimitFor
  identitiesRev.value; // reply banner author name and self-identity check
  convRev(targets.convId).value;
  const conv = db.conversations.get(targets.convId);
  if (conv?.parentId) convRev(conv.parentId).value;
  const accs = (conv?.vantages ?? []).map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a);
  const sender = accs.find((a) => a.id === targets.accountId) ?? accs.find((a) => a.status === 'online') ?? accs[0];
  const canAttach = !!conv && !!sender?.capabilities.includes('sendMedia') && !(conv.network === 'matrix' && conv.encrypted && !sender.capabilities.includes('e2ee'));
  // Each uploads as it is attached; one that cannot be sent stays in the row with the reason (ComposerFiles.tsx).
  // A stream's box (draft) stays one box whichever thread its chip says: what is attached and open stays with it.
  const place = draft ?? targets.convId;
  const attLimit = attachmentLimitFor(conv, sender);
  const unsupportedAttach =
    !canAttach && conv
      ? conv.network === 'matrix' && conv.encrypted
        ? 'Set up encryption on the account’s page to send files here'
        : `Cannot send files on ${netName(conv.network)} here`
      : null;
  const att = useAttached(conv?.network, place, attLimit, { conversationId: targets.convId, accountId: targets.accountId ?? sender?.id }, unsupportedAttach);
  const picker = useRef<HTMLInputElement>(null);
  // A phone's attaching: the + panel in the keyboard's place (ui/panel/), the camera and the send screen
  // (ui/Attach.tsx), and the system pickers' inputs.
  const onPhone = phone.value;
  const photos = useRef<HTMLInputElement>(null);
  const capture = useRef<HTMLInputElement>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>('photos');
  const [panelMod, setPanelMod] = useState(panels);
  const [camMod, setCamMod] = useState(nativeCamMod);
  const panelUp = onPhone && !!panelMod && (panelOpen.value || panelShown.value > 0);
  const [camera, setCamera] = useState(false);
  const useNativeCam = !!android?.hasCamera();
  const [review, setReview] = useState(false);
  // The tile tapped in the row, for the send screen to open at.
  const [reviewAt, setReviewAt] = useState<number | undefined>();
  // The emoji button's picker, beside what opened it (Reactions.tsx).
  const [emojiAt, setEmojiAt] = useState<DOMRect | null>(null);
  // Stickers, recording and view-once, where the sending account has them (ComposerMedia.tsx).
  const offer = mediaOffer(sender, canAttach);
  const [viewOnce, setViewOnce] = useState(false);
  // In-flight `post` send (new Stream topic or mail-in-chat): disables Send and prevents duplicate Enter presses.
  const [posting, setPosting] = useState(false);
  const postingRef = useRef(false);
  const postRun = useRef(0);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
      postRun.current++;
    },
    [],
  );
  const [queuedSend, setQueuedSend] = useState(false);
  const addFiles = async (list: File[]) => {
    if (!list.length || !conv) return [];
    if (!canAttach) return (toast({ kind: 'error', title: 'Cannot send files here', body: conv.encrypted ? 'Set up encryption on the account\'s page to send files in encrypted Matrix rooms.' : `${netName(conv.network)} is not set up to send files.` }), []);
    return att.add(list);
  };
  /** Photos and videos, picked or taken on a phone, go to the send screen; other files to the row. */
  const addMedia = async (list: File[]) => {
    await addFiles(list);
    if (onPhone && canAttach && opensSendScreen(list)) setReview(true);
  };
  useEffect(() => {
    closePanel(true);
    setCamera(false);
    setReview(false);
    setEmojiAt(null);
    setViewOnce(false);
    postRun.current++;
    postingRef.current = false;
    setPosting(false);
    setQueuedSend(false);
  }, [place]);
  const files = att.sendable;
  const draftKey = `dither-chat:draft:${draft ?? targets.convId}`;
  const draftKeyNow = useRef(draftKey);
  draftKeyNow.current = draftKey;
  const [text, setText] = useState(() => localStorage.getItem(draftKey) ?? '');
  const ta = useRef<HTMLTextAreaElement>(null);
  const growState = useRef(createGrowState());
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraft = useRef<{ key: string; value: string } | null>(null);
  const flushDraft = useCallback(() => {
    if (draftTimer.current !== null) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    const p = pendingDraft.current;
    if (!p) return;
    pendingDraft.current = null;
    try {
      if (p.value) localStorage.setItem(p.key, p.value);
      else localStorage.removeItem(p.key);
    } catch {}
  }, []);
  useImperativeHandle(draftFlush ?? null, () => flushDraft, [flushDraft]);
  const scheduleDraft = (key: string, v: string, immediate = false) => {
    pendingDraft.current = { key, value: v };
    if (immediate || typeof window === 'undefined') return flushDraft();
    if (draftTimer.current === null) draftTimer.current = setTimeout(flushDraft, 250);
  };
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, [flushDraft]);
  // The box is made again at times (a computer's window narrowed to a phone's, the poll maker closed). The @ and :
  // lists listen on it, and are drawn again only when their props change: they are given the box, so a new one draws
  // them again and they move their listeners to it.
  const [taEl, setTaEl] = useState<HTMLTextAreaElement | null>(null);
  const taRef = useCallback((el: HTMLTextAreaElement | null) => {
    ta.current = el;
    if (el) setTaEl(el);
  }, []);
  const textNow = useRef(text);
  const setTextBoth = (v: string) => {
    textNow.current = v;
    if (ta.current && ta.current.value !== v) ta.current.value = v;
    setText(v);
  };
  const edit = editing.value?.conversationId === targets.convId ? editing.value : null;
  // A half-written message waits for you in its own conversation. An edit of another one ends; an edit of this one
  // stays: Edit on a page that is not the message's own (a person's page, a folder) opens the message's chat, and its
  // box, new or moved there, takes the edit.
  useEffect(() => {
    flushDraft();
    const draft = localStorage.getItem(draftKey) ?? '';
    setTextBoth(draft);
    if (editing.value?.conversationId !== targets.convId) editing.value = null;
    // Opening a chat puts you in its box, ready to type; not on a phone, where that throws up the keyboard.
    const el = ta.current;
    const busy = document.activeElement instanceof HTMLInputElement || (document.activeElement instanceof HTMLTextAreaElement && document.activeElement !== el);
    // Gone to by `n` or the next-unread bar: the caret stays out of the box, so `n` goes on (ui/NextUnreadLazy.tsx).
    const quiet = takeQuietOpen(targets.convId);
    if (el && !busy && !quiet && !touchKeyboard()) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(draft.length, draft.length);
    }
    return composerDone;
  }, [draftKey]);
  // The edit whose words the box holds. Those words are never sent as a new message: an edit that ends other than by
  // Send or Esc (the box moved to another thread, the edit dropped) puts the draft back.
  const editShown = useRef<string | null>(null);
  useEffect(() => {
    if (edit) {
      flushDraft();
      // An edit the hub refused comes back with what you wrote.
      const initial = editDrafts.get(edit.id) ?? edit.body;
      setTextBoth(initial);
      editShown.current = edit.id;
      setReview(false);
      setCamera(false);
      setStickerAt(null);
      setGifAt(null);
      setPolling(false);
      setQueuedSend(false);
      closePanel(true);
      const el = ta.current;
      if (el) {
        el.focus();
        requestAnimationFrame(() => {
          if (ta.current === el) el.setSelectionRange(el.value.length, el.value.length);
        });
      }
    } else if (editShown.current) {
      editShown.current = null;
      setTextBoth(localStorage.getItem(draftKey) ?? '');
    }
  }, [edit]);
  // Undo belongs to this empty box. Retire it when the user moves on, even if the next draft is empty too.
  const clearToast = useRef<number | null>(null);
  const dismissClear = () => {
    if (clearToast.current === null) return;
    dismissToast(clearToast.current);
    clearToast.current = null;
  };
  useLayoutEffect(() => dismissClear, [draftKey, edit, disabledReason]);
  const needsRenderForText = (prev: string, next: string) =>
    !!edit ||
    !!prev !== !!next ||
    !!prev.trim() !== !!next.trim() ||
    prev.startsWith('/') ||
    next.startsWith('/') ||
    prev.includes('@') ||
    next.includes('@') ||
    prev.includes('<') ||
    next.includes('<');
  const type = (v: string, opts?: { fromInput?: boolean; immediate?: boolean }) => {
    dismissClear();
    const prev = textNow.current;
    textNow.current = v;
    if (!opts?.fromInput) setTextBoth(v);
    else if (needsRenderForText(prev, v)) setText(v);
    else syncGrow(ta.current, v, growState.current, prev);
    if (edit) return;
    scheduleDraft(draftKey, v, opts?.immediate || !opts?.fromInput || !v);
  };
  // A mail sent from this box and undone comes back to it (mail/chats.ts refill), unless you have started another.
  const back = refill.value;
  useEffect(() => {
    if (!back || (back.place !== targets.convId && back.place !== draft && !also?.includes(back.place)) || (!back.append && textNow.current.trim())) return;
    refill.value = null;
    type(back.append && textNow.current.trim() ? `${textNow.current}\n${back.text}` : back.text);
    ta.current?.focus();
  }, [back?.seq]);
  // A share goes only to the selected chat. Never add it to a send already in progress.
  const shared = android?.sharedDraft.value;
  useEffect(() => {
    if (!shared || shared.convId !== targets.convId || android?.sharedDraft.peek() !== shared) return;
    android.sharedDraft.value = null;
    if (edit || disabledReason || queuedSend || postingRef.current || (shared.files.length && !canAttach)) {
      toast({ kind: 'error', title: 'Could not add to this draft', body: disabledReason || 'Finish the current message, then share again.' });
      return;
    }
    if (shared.text) {
      flushDraft();
      const saved = localStorage.getItem(draftKey);
      type(saved ? `${saved}\n${shared.text}` : shared.text);
    }
    void addFiles(shared.files);
  }, [shared, targets.convId]);
  const cancelEdit = (saving = false) => {
    const m = edit;
    const drafted = textNow.current;
    if (m) editDrafts.delete(m.id);
    editing.value = null;
    flushDraft();
    setTextBoth(localStorage.getItem(draftKey) ?? '');
    if (!saving && m && drafted !== m.body) {
      toast(
        {
          kind: 'info',
          title: 'Edit cancelled',
          body: 'Your changes were discarded.',
          actionLabel: 'Undo',
          action: () => {
            editDrafts.set(m.id, drafted);
            const restored = { ...m };
            const onSameView = routeShowsConversation(route.peek(), m.conversationId, {
              convById,
              directsOfPerson: directsOf,
              personOfConv: (c) => chatPersonOf(c)?.id,
              isStream: (c) => channelView(c) === 'stream',
            });
            if (onSameView) editing.value = restored;
            else startEditing(restored);
          },
        },
        8000,
      );
    }
  };
  const curText = textNow.current;
  useGrow(ta, curText, growState);
  useEffect(() => {
    if (reply) ta.current?.focus();
  }, [reply]);
  const submit = () => {
    // A slash command picked over the box runs instead of the text being sent (ui/apps, docs/apps.md).
    if (!edit && claimSend(targets.convId)) return;
    const body = textNow.current.trim();
    const hasContent = edit ? !!body : !!body || files.length > 0 || att.preparing;
    if (!hasContent || disabledReason || (att.blocker && !edit)) return;
    if (edit) {
      const m = edit;
      cancelEdit(true);
      if (body !== m.body) void editMessage(m, body);
      return;
    }
    if (att.preparing && !att.blocker) {
      setQueuedSend(true);
      setReview(false);
      return;
    }
    setQueuedSend(false);
    if (post) {
      if (postingRef.current) return;
      postingRef.current = true;
      setPosting(true);
      const run = ++postRun.current;
      // Capture draftKey before awaiting post() so switching conversations mid-send clears the original draft, never the new one.
      const sentDraftKey = draftKey;
      // A new topic or mail-in-chat: its files' uploads first, then the post. Text and files stay in the box until it goes.
      const sent = files;
      void Promise.all(sent.map((f) => f.job!.settle()))
        .then(
          async (ups) => {
            if (!(await post(body, ups.map((u) => u.id)))) return;
            if (postRun.current !== run) {
              try {
                if ((localStorage.getItem(sentDraftKey) ?? '').trim() === body) localStorage.removeItem(sentDraftKey);
              } catch {}
              if (mounted.current && draftKeyNow.current === sentDraftKey && textNow.current.trim() === body) setTextBoth('');
              return;
            }
            composerDone();
            // What was typed meanwhile stays.
            if (textNow.current.trim() === body) type('');
            att.clear(true);
            clearReply();
          },
          (e) => toast({ kind: 'error', title: 'A file did not upload', body: `${(e as Error)?.message ?? e}. Try it again or remove it.` }),
        )
        .finally(() => {
          if (postRun.current === run) {
            postingRef.current = false;
            setPosting(false);
          }
        });
      return;
    }
    send(targets.convId, body, {
      accountId: targets.accountId,
      replyTo: reply?.id,
      files: files.map(sendFileOf),
      uploads: files.map((f) => f.job!),
      filesPerMessage: att.filesPerMessage,
      ...extras.opts,
      ...(viewOnce && offer.viewOnce && files.length ? { media: { viewOnce: true } } : {}),
    });
    extras.sent();
    composerDone();
    type('');
    att.clear(true);
    clearReply();
    setReview(false);
    setViewOnce(false);
    // What the panel picked went: it goes too, as Telegram's does.
    if (files.length) closePanel();
  };
  useEffect(() => {
    if (!queuedSend) return;
    if (edit || att.blocker || disabledReason || !att.files.length) {
      setQueuedSend(false);
      return;
    }
    if (!att.preparing) submit();
  }, [queuedSend, edit, att.preparing, att.blocker, att.files.length, disabledReason]);
  /** A sticker or a recording goes at once, on its own, as a reply when one is open. */
  const sendMedia = (opts: { files?: File[]; media?: { sticker?: string; voice?: P.VoiceOut; gif?: boolean } }) => {
    send(targets.convId, '', { accountId: targets.accountId, replyTo: reply?.id, ...opts });
    clearReply();
  };
  /** A GIF goes at once too: its link on Discord, its file elsewhere (ComposerMedia.tsx gifSend). */
  const sendGif = async (g: GifPick) => {
    if (!conv) return;
    try {
      const r = await gifSend(g, conv.network);
      if ('body' in r) {
        send(targets.convId, r.body, { accountId: targets.accountId, replyTo: reply?.id });
        clearReply();
      } else sendMedia({ files: [r.file], media: { gif: r.gif } });
    } catch (e) {
      toast({ kind: 'error', title: 'The GIF did not go', body: (e as Error).message });
    }
  };
  const canSend = !((edit ? !curText.trim() : !curText.trim() && !files.length && !att.preparing) || !!disabledReason || (!!att.blocker && !edit) || posting);
  const sendTitle = posting ? 'Sending…' : !edit && att.blocker ? att.blocker : !edit && att.preparing ? 'Send when ready — sends automatically once files finish fitting' : undefined;
  // Reply without a ping, send silently, send later (SendExtras.tsx, docs/sending.md).
  const extras = useSendExtras({
    conv,
    sender,
    reply,
    canSend,
    blocked: !!edit || !!disabledReason || posting,
    draft: async () => ({ body: textNow.current.trim(), attachments: (await Promise.all(files.map((f) => f.job!.settle()))).map((u) => u.id) }),
    done: () => {
      composerDone();
      type('');
      att.clear(true);
      clearReply();
    },
  });
  const onText = (v: string) => {
    type(v, { fromInput: true });
    // Editing a sent message is not typing a new one.
    if (!edit) composerTyped({ conversationId: targets.convId, accountId: sender?.id }, v);
  };
  const clearText = () => {
    const el = ta.current;
    const saved = textNow.current;
    if (!el || !saved) return;
    // Follow the same input path as deleting the selection so completion lists close and pending saves stop.
    el.value = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    el.focus({ preventScroll: true });
    const id = toast({
      kind: 'info',
      title: 'Text cleared',
      body: '',
      actionLabel: 'Undo',
      action: () => {
        if (clearToast.current !== id || textNow.current) return;
        type(saved);
        ta.current?.focus({ preventScroll: true });
      },
    });
    clearToast.current = id;
  };
  // Mentions in the box are chips; the box holds their names, the body their tokens (ChipBox.tsx, docs/mentions.md).
  const chips = useChipBox(ta, curText, onText, conv?.network);
  const limit = attLimit && attLimit.bytes > 0 ? `up to ${formatLimitMb(attLimit.bytes)} each${attLimit.source ? ` (${attLimit.source})` : ''}` : '';
  const attaching = canAttach && !edit && !disabledReason;
  const paneDrop = useContext(PaneDropContext);
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(() => {
    if (!paneDrop) return;
    paneDrop.set(attaching ? (list) => void addFilesRef.current(list) : null);
    return () => paneDrop.set(null);
  }, [paneDrop, attaching]);
  // Making a poll (docs/polls.md): where an account here makes them, not in an open message request.
  const [polling, setPolling] = useState(false);
  useEffect(() => setPolling(false), [place]);
  const pollAccount = conv && !edit && !disabledReason ? pollMaker(targets.convId, sender?.id) : null;
  // A computer's + (docs/sending.md "The + menu"): what this chat's network takes besides words, and only that. Where
  // files are all it takes, the + is a paperclip that opens the file picker at once.
  const [stickerAt, setStickerAt] = useState<DOMRect | null>(null);
  useEffect(() => setStickerAt(null), [place]);
  const [gifAt, setGifAt] = useState<DOMRect | null>(null);
  useEffect(() => setGifAt(null), [place]);
  const plusRef = useRef<HTMLButtonElement>(null);
  const canSticker = !!conv && !disabledReason && !edit && offer.stickers;
  // GIFs (docs/media-kinds.md "GIFs"): a link on Discord, a file anywhere files go.
  const canGif = !!conv && !disabledReason && !edit && (conv.network === 'discord' || attaching);
  type PlusItem = { track: string; icon: string; label: string; note?: string; run: () => void; hover?: () => void };
  const plusItems: PlusItem[] = onPhone
    ? []
    : ([
        attaching && { track: 'attach', icon: 'paperclip', label: 'Upload a file', note: limit.replace('up to ', ''), run: () => picker.current?.click() },
        pollAccount && { track: 'poll', icon: 'list', label: 'Poll', run: () => setPolling(true) },
        canSticker && { track: 'stickers', icon: 'sticker', label: 'Sticker', run: () => plusRef.current && setStickerAt(plusRef.current.getBoundingClientRect()), hover: preloadStickers },
        canGif && { track: 'gifs', icon: 'gif', label: 'GIF', run: () => plusRef.current && setGifAt(plusRef.current.getBoundingClientRect()), hover: preloadStickers },
      ] as (PlusItem | false | null | undefined)[]).filter((x): x is PlusItem => !!x);
  const plus =
    plusItems.length === 1 && plusItems[0].track === 'attach' ? (
      <button class="icon-btn attach-btn" data-track="attach" onClick={() => picker.current?.click()} title={`Attach files, ${limit}`} aria-label="Attach files">
        <Icon name="paperclip" size={17} />
      </button>
    ) : plusItems.length > 0 ? (
      <Menu
        up
        trigger={(toggle) => (
          <button ref={plusRef} class="icon-btn composer-plus-menu" data-track="plus" onClick={toggle} title="Files, polls, stickers and GIFs" aria-label="More to send">
            <Icon name="plus" size={18} />
          </button>
        )}
      >
        {(close) => (
          <div class="level-menu plus-menu">
            {plusItems.map((it) => (
              <button
                class="menu-item"
                data-track={it.track}
                onPointerEnter={it.hover}
                onClick={() => {
                  close();
                  it.run();
                }}
              >
                <Icon name={it.icon} size={15} /> {it.label}
                {it.note && <span class="plus-note">{it.note}</span>}
              </button>
            ))}
          </div>
        )}
      </Menu>
    ) : null;
  // The box re-renders as each emoji goes in and, unfocused, loses its caret: the panel keeps it here.
  const caret = useRef<number | null>(null);
  const insertFromPanel = (t: string) => {
    const el = ta.current;
    if (!el) return;
    const at = Math.min(caret.current ?? el.value.length, el.value.length);
    el.setSelectionRange(at, at);
    insertAtCaret(el, t, false);
    caret.current = at + t.length;
  };
  // + opens the panel in the keyboard's place on the last of its tabs (Photos first, or Stickers or Poll where files
  // can't go); the box's emoji button opens it on Emoji. The button whose tab is showing becomes the keyboard's.
  const lastPlusTab = useRef<PanelTab>('photos');
  if (panelTab !== 'emoji') lastPlusTab.current = panelTab;
  const plusTab: PanelTab = attaching ? lastPlusTab.current : lastPlusTab.current === 'stickers' || lastPlusTab.current === 'gifs' || lastPlusTab.current === 'poll' ? lastPlusTab.current : canSticker ? 'stickers' : canGif ? 'gifs' : pollAccount ? 'poll' : 'emoji';
  const onEmojiTab = panelOpen.value && panelTab === 'emoji';
  const onPlusTab = panelOpen.value && !onEmojiTab;
  const togglePanel = (at: PanelTab) => {
    if (panelOpen.value && at === panelTab) return ta.current?.focus();
    setPanelTab(at);
    if (panelOpen.value) return;
    void loadPanels().then((m) => {
      setPanelMod(m);
      openPanel();
    });
  };
  useEffect(() => {
    if (!useNativeCam) return;
    return onNativeCamera((ev) => {
      if (ev.t !== 'camera.systemResult' || !Array.isArray(ev.items) || !ev.items.length) return;
      void Promise.all(ev.items.map((it: any) => captureFile(it).catch(() => null))).then((got) => {
        const list = got.filter((f): f is File => !!f);
        if (list.length) void addMedia(list);
      });
    });
  }, [useNativeCam, place]);
  const openCamera = () => {
    if (useNativeCam) {
      closePanel(true);
      void loadNativeCam().then((m) => {
        setCamMod(m);
        setCamera(true);
      });
      return;
    }
    // No camera API at all: the system's camera, from this tap.
    if (!navigator.mediaDevices?.getUserMedia) return capture.current?.click();
    setCamera(true);
  };
  const field = (
    <textarea
      ref={taRef}
      data-track="text box"
      rows={1}
      value={chips.shown}
      placeholder={disabledReason ?? (routed ? 'Message' : placeholder)}
      disabled={!!disabledReason}
      onInput={chips.onInput}
      onBlur={(e) => {
        // Where the caret was: the panel's emoji go there while the box is not focused.
        caret.current = (e.currentTarget as HTMLTextAreaElement).selectionEnd;
        flushDraft();
        composerDone();
      }}
      onPaste={(e) => {
        const pasted = [...(e.clipboardData?.files ?? [])];
        if (!pasted.length || edit) return void chips.onPaste(e);
        e.preventDefault();
        void addFiles(pasted);
      }}
      enterkeyhint={touchKeyboard() ? 'enter' : 'send'}
      onKeyDown={(e) => {
        // A phone keyboard has no Shift+Enter, so there Enter is a new line and the button sends. Not the Enter that ends
        // an input method's word: Safari sends it with isComposing false, but keyCode 229.
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && (!touchKeyboard() || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (extras.shelfOpen && !edit) {
            countKey('composer: schedule (Enter)');
            extras.submitShelf();
          } else {
            countKey(edit ? 'composer: save edit (Enter)' : 'composer: send (Enter)');
            submit();
          }
        } else if (e.key === 'Escape' && !layerCount() && (edit || reply)) {
          e.preventDefault();
          countKey(`composer: cancel ${edit ? 'edit' : 'reply'} (Esc)`);
          if (edit) cancelEdit();
          else clearReply();
        } else if (e.key === 'Escape' && !layerCount() && !extras.shelfOpen && !textNow.current && !files.length) {
          e.preventDefault();
          countKey('composer: leave box (Esc)');
          (e.currentTarget as HTMLTextAreaElement).blur();
        } else if (
          e.key === 'ArrowUp' &&
          !edit &&
          !disabledReason &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.isComposing &&
          e.keyCode !== 229 &&
          !e.defaultPrevented &&
          !layerCount()
        ) {
          const el = e.currentTarget as HTMLTextAreaElement;
          if (!textNow.current && el.value === '' && el.selectionStart === 0 && el.selectionEnd === 0 && !el.closest('.composer')?.querySelector('.ec-pop, [role="listbox"]')) {
            const tl = timeline ?? timelineKey('c', targets.convId);
            const msgs = timelines.get(tl)?.messages ?? timelines.get(timelineKey('c', targets.convId))?.messages ?? [];
            const allowed = new Set([targets.convId, ...(also ?? [])]);
            const latest = latestEditableMessage(msgs, canEdit, allowed);
            if (latest) {
              e.preventDefault();
              countKey('composer: edit latest (ArrowUp)');
              editing.value = latest;
            }
          }
        }
      }}
    />
  );
  // The chips' layer goes first: drawn behind the box's text (ChipLayer.ts).
  const box = (
    <>
      {chips.layer}
      {field}
      {curText && !edit && !disabledReason && !posting && !queuedSend && (
        <button
          type="button"
          class="icon-btn composer-clear"
          data-track="clear text"
          title="Clear text"
          aria-label="Clear text"
          onPointerDown={(e) => e.preventDefault()}
          onClick={clearText}
        >
          <Icon name="x" size={onPhone ? 20 : 18} />
        </button>
      )}
    </>
  );
  // A mail chat's way to the full editor (formatting, Cc and Bcc, files), which takes the box's words with it.
  const [opening, setOpening] = useState(false);
  const fullBtn = full && !edit && !disabledReason && (
    <button
      class="icon-btn composer-full"
      data-track="full editor"
      disabled={opening}
      title="Full editor: formatting, Cc and Bcc, files. What you wrote here goes with you."
      aria-label="Open the full editor"
      onClick={() => {
        const body = textNow.current.trim();
        setOpening(true);
        void full(body)
          .then((moved) => moved && textNow.current.trim() === body && type(''))
          .finally(() => setOpening(false));
      }}
    >
      <Icon name="expand" size={onPhone ? 18 : 16} />
    </button>
  );
  const emojiBtn = conv && !disabledReason && (
    <button
      class="icon-btn composer-emoji"
      data-track="emoji"
      title="Emoji"
      aria-label={onEmojiTab ? 'Back to the keyboard' : 'Emoji'}
      aria-expanded={!!emojiAt}
      // The catalog loads while the pointer is on its way, so the picker opens whole.
      onPointerEnter={() => void loadEmoji()}
      // On a phone the panel's Emoji tab, in the keyboard's place; it keeps the box focused until then.
      onPointerDown={(e) => onPhone && e.preventDefault()}
      onClick={(e) => (onPhone ? togglePanel('emoji') : setEmojiAt(emojiAt ? null : (e.currentTarget as HTMLElement).getBoundingClientRect()))}
    >
      <Icon name={onEmojiTab ? 'keyboard' : 'smile'} size={onPhone ? 20 : 18} />
    </button>
  );
  const recording = attaching && offer.record && !curText.trim() && !files.length && !extras.shelfOpen && !posting;
  // The chat's disappearing timer is on: a stopwatch on whatever sits in send's place (Disappearing.tsx).
  // Send never takes the focus from the box: on a phone that would drop the keyboard after every message.
  const keepFocus = (e: MouseEvent) => e.preventDefault();
  const primaryAct = edit ? submit : extras.shelfOpen ? extras.submitShelf : submit;
  const primaryDisabled = edit ? !canSend : extras.shelfOpen ? !canSend || !extras.shelfAction || extras.shelfAction.disabled : !canSend;
  const primaryIcon = edit ? 'check' : extras.shelfOpen ? (extras.shelfAction?.icon ?? 'clock') : 'send';
  const primaryLabel = edit ? 'Save edit' : extras.shelfOpen ? (extras.shelfAction?.label ?? 'Schedule') : posting ? 'Sending…' : 'Send';
  const primaryTrack = edit ? 'save edit' : extras.shelfOpen ? 'send later (composer)' : 'send';
  const primaryTitle = edit
    ? 'Save edit'
    : extras.shelfOpen
      ? `${primaryLabel} (Enter)`
      : `${sendTitle ?? 'Send'}${extras.timer ? `, disappears after ${durationLabel(extras.timer).toLowerCase()}` : ''}`;
  const sendBtn = recording ? (
      <VoiceButton conversationId={targets.convId} onPhone={onPhone} voice={offer.voice} onSend={(f, voice) => sendMedia({ files: [f], ...(voice ? { media: { voice } } : {}) })} />
  ) : (
    <button
      class={`send-btn${edit ? ' editing' : ''}${posting ? ' posting' : ''}`}
      data-track={primaryTrack}
      disabled={primaryDisabled}
      aria-busy={posting || undefined}
      onMouseDown={keepFocus}
      onClick={primaryAct}
      aria-label={primaryLabel}
      title={primaryTitle}
    >
      {posting ? <DitherOrb size={16} appear={false} /> : <Icon name={primaryIcon} size={17} />}
    </button>
  );
  // On a phone, holding send opens the send menu (Send silently, Send later…); a right-click does with a mouse.
  const sendMenuOpen = useRef<(() => void) | null>(null);
  const sendHold = useLongPress(() => sendMenuOpen.current?.());
  const phoneSend = (toggle: () => void) => {
    sendMenuOpen.current = toggle;
    return (
      <button
        class={`send-btn ${edit ? 'editing' : ''} ${extras.silent ? 'silent' : ''}${posting ? ' posting' : ''}`}
        data-track={primaryTrack}
        disabled={primaryDisabled}
        aria-busy={posting || undefined}
        onMouseDown={keepFocus}
        onClick={primaryAct}
        {...sendHold}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!touchKeyboard()) toggle();
        }}
        aria-label={primaryLabel}
        aria-haspopup="menu"
        title={edit ? 'Save edit' : extras.shelfOpen ? `${primaryLabel} (hold for more ways to send)` : `${sendTitle ?? 'Send'}${extras.silent ? ', silently' : ''}${extras.timer ? `, disappears after ${durationLabel(extras.timer).toLowerCase()}` : ''} (hold for more ways to send)`}
      >
        {posting ? <DitherOrb size={16} appear={false} /> : <Icon name={primaryIcon} size={17} />}
        {!posting && !edit && extras.silent && <Icon name="bellOff" size={10} class="send-badge" />}
      </button>
    );
  };
  const viewOnceChip = offer.viewOnce && files.length > 0 && !edit && <ViewOnceChip on={viewOnce} set={setViewOnce} />;
  const editSnippet = edit ? plainBody(edit.body, edit.network).slice(0, 80) || (edit.attachments.length ? (edit.attachments.length === 1 ? 'Attachment' : `${edit.attachments.length} attachments`) : '') : '';
  const replyTimeline = timeline ?? timelineKey('c', targets.convId);
  return (
    <div class="composer" data-track-area="composer">
      <ScheduledStrip conversationId={targets.convId} />
      {extras.shelf}
      {posting && (
        <div class="composer-reply composer-posting" role="status" aria-live="polite">
          <DitherOrb size={13} appear={false} /> Sending…
        </div>
      )}
      {edit && (
        <div class="composer-reply composer-edit">
          <button
            type="button"
            class="composer-edit-jump"
            data-track="jump to edited message"
            title="Jump to the message you are editing"
            onClick={() => revealMessage(edit.conversationId, edit.id)}
          >
            <Icon name="pencil" size={13} />
            <b>Editing your message</b>
            {editSnippet && <span>{editSnippet}</span>}
          </button>
          <button class="icon-btn small" data-track="cancel edit" onClick={() => cancelEdit()} aria-label="Cancel editing">
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
      {!edit && reply && <ReplyBanner reply={reply} tkey={replyTimeline} replyToggle={extras.replyToggle} clearReply={clearReply} />}
      {!edit && (
        <AttachedFiles
          files={att.files}
          remove={att.remove}
          network={conv?.network}
          actions={att.actions}
          queuedSend={queuedSend}
          onCancelQueuedSend={() => setQueuedSend(false)}
          open={
            onPhone
              ? (f) => {
                  setReviewAt(f.key);
                  setReview(true);
                }
              : undefined
          }
        />
      )}
      {viewOnceChip}
      <EmojiComplete ta={ta} el={taEl} convId={targets.convId} network={conv?.network} />
      {!edit && <SlashCommandsLazy ta={ta} convId={targets.convId} accountId={sender?.id} text={curText} />}
      <MentionComplete ta={ta} el={taEl} text={curText} convId={targets.convId} network={conv?.network} accountId={sender?.id} />
      {attaching && (
        <>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const el = e.target as HTMLInputElement;
              void addFiles([...(el.files ?? [])]);
              el.value = '';
            }}
          />
          {onPhone && (
            <>
              <input
                ref={photos}
                class="attach-photos"
                type="file"
                accept={MEDIA_ACCEPT}
                multiple
                hidden
                onChange={(e) => {
                  const el = e.target as HTMLInputElement;
                  void addMedia([...(el.files ?? [])]);
                  el.value = '';
                }}
              />
              <input
                ref={capture}
                class="attach-capture"
                type="file"
                accept={CAPTURE_ACCEPT}
                capture="environment"
                hidden
                onChange={(e) => {
                  const el = e.target as HTMLInputElement;
                  void addMedia([...(el.files ?? [])]);
                  el.value = '';
                }}
              />
            </>
          )}
        </>
      )}
      {polling && conv && pollAccount ? (
        // A poll is drafted where the message box was; what the box held is its question (docs/polls.md).
        <PollMakerLazy
          conversationId={targets.convId}
          network={conv.network}
          accountId={pollAccount.id}
          question={text.trim()}
          onClose={() => {
            setPolling(false);
            requestAnimationFrame(() => ta.current?.focus());
          }}
          onSent={() => type('')}
        />
      ) : onPhone ? (
        <div class="composer-row">
          {!!conv && !disabledReason && !edit && (
            <button
              ref={plusRef}
              class={`icon-btn composer-plus ${onPlusTab ? 'on' : ''}`}
              data-track={onPlusTab ? 'keyboard' : 'plus'}
              // Keeps the box focused, so the panel takes the keyboard's room before the keyboard goes.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => togglePanel(onPlusTab ? panelTab : plusTab)}
              aria-label={onPlusTab ? 'Back to the keyboard' : 'Photos, files, stickers, GIFs and polls'}
            >
              <Icon name={onPlusTab ? 'keyboard' : 'plus'} size={22} />
            </button>
          )}
          <div class={`composer-box ${disabledReason ? 'disabled' : ''}`}>
            {box}
            {fullBtn}
            {emojiBtn}
            {/* Clear text uses the camera's space. The panel's camera tile is still there. */}
            {attaching && !curText && (
              <button class="icon-btn composer-camera" data-track="camera" onClick={openCamera} aria-label="Take a photo or video">
                <Icon name="camera" size={20} />
              </button>
            )}
          </div>
          {/* A phone has no room for the send menu's arrow: holding the send button opens it. */}
          {extras.menu && !recording ? extras.menu(phoneSend) : sendBtn}
        </div>
      ) : (
        <div class={`composer-box ${disabledReason ? 'disabled' : ''}`}>
          {plus}
          {box}
          {fullBtn}
          {emojiBtn}
          <div class={`send-split ${extras.button ? 'two' : ''}`}>
            {sendBtn}
            {extras.button}
          </div>
        </div>
      )}
      {stickerAt && canSticker && (
        <StickerPicker
          conversationId={targets.convId}
          accountId={targets.accountId ?? sender?.id}
          anchor={stickerAt}
          onSend={(st) => sendMedia({ media: { sticker: st.id } })}
          onClose={() => setStickerAt(null)}
        />
      )}
      {gifAt && canGif && <GifPicker conversationId={targets.convId} anchor={gifAt} onSend={(g) => void sendGif(g)} onClose={() => setGifAt(null)} />}
      {emojiAt && conv && (
        <InsertPicker
          conversationId={targets.convId}
          network={conv.network}
          anchor={emojiAt}
          onInsert={(t) => ta.current && insertAtCaret(ta.current, t, !onPhone)}
          onClose={() => setEmojiAt(null)}
        />
      )}
      {panelUp && conv && (
        <panelMod.Panel
          tab={panelTab}
          setTab={setPanelTab}
          ctx={{
            convId: targets.convId,
            network: conv.network,
            limit,
            attached: att.files,
            add: addFiles,
            remove: att.remove,
            canAttach: attaching,
            openCamera,
            pickPhotos: () => photos.current?.click(),
            pickFiles: () => picker.current?.click(),
            openLarge: () => setReview(true),
            ...(offer.viewOnce ? { viewOnce: { on: viewOnce, set: setViewOnce } } : {}),
            ...(canSticker ? { stickers: () => <StickerPicker inline conversationId={targets.convId} accountId={targets.accountId ?? sender?.id} onSend={(st) => sendMedia({ media: { sticker: st.id } })} onClose={() => closePanel()} /> } : {}),
            ...(canGif ? { gifs: () => <GifPicker inline conversationId={targets.convId} onSend={(g) => void sendGif(g)} onClose={() => closePanel()} /> } : {}),
            emoji: () => <InsertPicker inline conversationId={targets.convId} network={conv.network} anchor={null} onInsert={insertFromPanel} onClose={() => closePanel()} />,
            ...(pollAccount
              ? { poll: () => <PollMakerLazy conversationId={targets.convId} network={conv.network} accountId={pollAccount.id} question={text.trim()} focus={false} onClose={() => closePanel()} onSent={() => type('')} /> }
              : {}),
          }}
        />
      )}
      {camera &&
        (useNativeCam && camMod ? (
          <camMod.NativeCamera
            files={att.files}
            onAdd={(fs) => void addFiles(fs)}
            onRemove={att.remove}
            onReview={(k) => {
              setReviewAt(k);
              setReview(true);
            }}
            onSend={submit}
            canSend={canSend}
            onGallery={() => photos.current?.click()}
            onClose={() => setCamera(false)}
            viewOnce={viewOnce}
          />
        ) : (
          <CameraView
            onClose={() => setCamera(false)}
            onFallback={() => capture.current?.click()}
            onGallery={() => photos.current?.click()}
            onShot={(f) => {
              setCamera(false);
              void addMedia([f]);
            }}
          />
        ))}
      {review && onPhone && !edit && (
        <SendScreen
          files={att.files}
          remove={att.remove}
          text={text}
          onText={onText}
          canSend={canSend}
          sendTitle={sendTitle}
          onSend={submit}
          onAddMore={() => photos.current?.click()}
          onClose={() => {
            setReview(false);
            setReviewAt(undefined);
          }}
          enterSends={() => !touchKeyboard()}
          extra={viewOnceChip}
          network={conv?.network}
          start={reviewAt}
          actions={att.actions}
          onStripExif={att.setStripExif}
          onAddCamera={
            useNativeCam
              ? () => {
                  setReview(false);
                  setReviewAt(undefined);
                  openCamera();
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

let coarseMq: MediaQueryList | null | undefined;
const touchKeyboard = () => {
  if (coarseMq === undefined) coarseMq = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null;
  return !!coarseMq?.matches;
};

/** Why the composer cannot send here, or null. */
export function composerBlocker(c: P.ConversationView, accountId?: string): string | null {
  // An open message request is read-only until accepted (docs/add.md).
  if (heldRequest(db.requests, c.id)) return 'Accept the message request first, under Requests';
  // Mail (mail/chats.ts): the mail account's own say on sending.
  if (isMailPlace(c.id)) return mailBlocker(c.vantages[0]?.accountId);
  const vs = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a);
  return sendBlocker(c, (accountId && vs.find((a) => a.id === accountId)) || vs.find((a) => a.status === 'online') || vs[0]);
}

/** Why a mail account cannot send from a chat now, or null. */
function mailBlocker(accountId: string | undefined): string | null {
  const a = accountId ? db.mail.accounts.get(accountId) : undefined;
  if (!a) return 'This mail account is gone';
  if (a.level !== 'write') return `${a.address ?? a.label} is read-only here: dither-accounts did not grant sending`;
  if (a.send.ok === false) return `Sending from ${a.address ?? a.label} is off${a.send.why ? `: ${a.send.why}` : ''}`;
  return null;
}

/**
 * A chat box's mail send (mail/chatsend.ts): into the thread the subject chip says (or the one replied to), the newest
 * message of it as the timeline holds it answered. False when it did not go: the text stays in the box.
 */
/** Where a mail chat's box sends: the thread its pill says (or the one replied to), that thread's newest message here, and who. */
function mailFrom(place: string, tkey: string, reply: P.MessageView | null) {
  const held = timelines.get(tkey)?.messages ?? [];
  const pick = isMailThread(place) ? { threadId: place, subject: null } : subjectOf(place);
  const threadId = reply?.mail?.threadId ?? pick.threadId;
  const latest = [...held].reverse().find((m) => m.mail && m.mail.threadId === threadId) ?? null;
  // A thread's box: everyone on it, or the one person its pill picked ("Only Alice", MailChat.tsx MailThreadLead).
  const one = isMailThread(place) ? onlyOf(place) : null;
  return { pick, threadId, latest, one };
}

function mailPost(place: string, tkey: string, reply: P.MessageView | null) {
  return async (body: string) => {
    const { pick, threadId, latest, one } = mailFrom(place, tkey, reply);
    const r = await sendMailFromChat({ place, text: body, subject: reply ? null : pick.subject, threadId, replyTo: reply?.mail ? reply : null, latest, only: one ? [one] : null });
    if (!r.ok) toast({ kind: 'error', title: 'The mail did not go', body: r.error });
    else {
      // A new subject is one mail's: the next goes on with the thread it starts, which the pill then follows.
      if (pick.subject !== null && !reply) pickSubject(place, null);
      // "Only Alice" is one mail's too: the pill goes back to everyone.
      if (one) answerEveryone(place);
    }
    return r.ok;
  };
}

/**
 * A mail chat's box (docs/mail.md "The full editor in a chat"): the chat box, with a button that opens the full mail
 * editor on what it holds; on a computer the editor then takes the box's place, the thread right above it, until it
 * is sent, closed (the draft is kept, and the line over the box says "Draft") or popped out into a window of its own.
 * Leaving the chat closes it the same way. An answer started elsewhere on a thread this chat shows (a message's menu,
 * the `r` and `a` keys, an Undo) opens here too.
 */
function MailBox({ tkey, ...p }: Parameters<typeof Composer>[0] & { /** The chat's timeline; null while the box is not a mail chat's (a person's other routes): then it is the chat box as it is. */ tkey: string | null }) {
  const place = p.targets.convId;
  const onPhone = phone.value;
  const open = mailCompose.value;
  // Set as the box is drawn, not a frame later: an answer in that frame (`r` typed ahead on a busy page) found the chat
  // before's slot, or none, and opened in a window of its own.
  useLayoutEffect(() => {
    if (onPhone || !tkey) return;
    const has = (threadId: string) => (isMailThread(place) ? threadId === place : !!timelines.get(tkey)?.messages.some((m) => m.mail?.threadId === threadId));
    mailSlot.value = { place, has };
    return () => {
      if (mailSlot.peek()?.place === place) mailSlot.value = null;
    };
  }, [place, tkey, onPhone]);
  if (!tkey) return <Composer {...p} />;
  if (!onPhone && open?.inPlace === place) return <InPlaceComposerLazy open={open} />;
  const reply = p.reply;
  return (
    <Composer
      {...p}
      full={async (text) => {
        const o = mailFrom(place, tkey, reply);
        const r = await editMailFromChat({ place, text, subject: reply ? null : o.pick.subject, threadId: o.threadId, replyTo: reply?.mail ? reply : null, latest: o.latest, only: o.one ? [o.one] : null });
        if (!r.ok) toast({ kind: 'error', title: 'The editor did not open', body: r.error });
        return r.ok && r.moved;
      }}
    />
  );
}

/** The mail editor has this chat's box's place now (MailBox): the line over the box gives way to the editor's own. */
const editorIn = (place: string) => !phone.value && mailCompose.value?.inPlace === place;

/** The subjects of the mail threads a timeline holds, newest first: what the subject chip offers. */
function heldSubjects(tkey: string): { threadId: string; subject: string }[] {
  const out = new Map<string, string>();
  const ms = timelines.get(tkey)?.messages ?? [];
  for (let i = ms.length - 1; i >= 0; i--) {
    const x = ms[i].mail;
    if (x && !out.has(x.threadId)) out.set(x.threadId, x.subject);
  }
  return [...out].map(([threadId, subject]) => ({ threadId, subject }));
}

// ------------------------------------------------------------------ panes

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
  if (route && via) return <PersonChat person={via} directs={directsOf(via.id)} at={route} onBack={onBack} msg={focus} />;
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
                <MailThreadLead c={c} tkey={tkey} />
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
  const accounts = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a && visibleAccount(a.id));
  const sendAsValue = pref('sendAs')[c.id] ?? accounts.find((a) => a.status === 'online')?.id ?? accounts[0]?.id;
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
type StreamParts = typeof import('./Stream.tsx');
let streamParts: StreamParts | null = null;
let streamLoading: Promise<StreamParts> | null = null;
const loadStream = () =>
  (streamLoading ??= import('./Stream.tsx').then(
    (m) => (streamParts = m),
    (e) => {
      streamLoading = null;
      throw e;
    },
  ));

function StreamLazy({ c, onBack, focus }: { c: P.ConversationView; onBack?: () => void; focus?: string }) {
  convRev(c.id).value; // whether the channel has threads yet, for its switch
  const [m, setM] = useState(streamParts);
  useEffect(() => {
    if (!m) loadStream().then(setM, () => {});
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
      if (startable.length === 1) void import('./Palette.tsx').then((m) => m.messageSomeone(startable[0].id));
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
function PersonChat({ person, directs, at, onBack, msg }: { person: P.PersonView; directs: P.ConversationView[]; at?: P.ConversationView; onBack?: () => void; msg?: string }) {
  const unreadAt = useMemo(() => firstUnread(directs), [person.id]);
  useEffect(() => void loadChat(person.id), [person.id]);
  // Where a message goes: the route of the message you are editing, else the route in use (Pairs.tsx).
  const ed = editing.value;
  const focus = (ed && directs.find((d) => d.id === ed.conversationId)) || focusedPair(person.id, directs, at?.id);
  useEffect(() => void (!isMailPlace(focus.id) && reactionContext(focus.id)), [focus.id]);
  // Showing one route's history follows the route you send through, so switching it in the message box switches both.
  const view = viewOf(person.id, directs) !== 'all' ? focus.id : 'all';
  const shown = view === 'all' ? directs : [focus];
  const tkey = view === 'all' ? timelineKey('p', person.id) : timelineKey('c', view);
  const reply = useDraftReply(focus.id);
  const draftFlush = useRef<(() => void) | null>(null);
  const focusRef = useRef(focus.id);
  focusRef.current = focus.id;
  const onReply = useCallback(
    (m: P.MessageView) => {
      setDraftReply(m.conversationId, m);
      if (m.conversationId !== focusRef.current) {
        draftFlush.current?.();
        focusPair(person.id, focusRef.current, m.conversationId, at?.id);
      }
    },
    [person.id, at?.id],
  );
  const onFocus = (id: string) => {
    draftFlush.current?.();
    focusPair(person.id, focus.id, id, at?.id);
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
              {focus.network === 'email' && !reply && <SubjectChip routeId={focus.id} subjects={heldSubjects(tkey)} />}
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
