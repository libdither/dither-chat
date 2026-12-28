import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import { chatPersonOf, personTimelineKey } from '../model/conversation.ts';
import { personRouteOf } from '../model/inbox.ts';
import { convsUnder, firstChannel, rootCommunity } from '../model/places.ts';
import { liveRules } from '../model/rules.ts';
import { totalUnread } from '../model/unread.ts';
import {
  adoptOpened,
  api,
  back,
  connected,
  db,
  eventHooks,
  firstLoad,
  go,
  href,
  jumpInChat,
  jumpTo,
  loaded,
  loadTimeline,
  openRouteHooks,
  pref,
  previousRoute,
  readProgress,
  refresh,
  rev,
  route,
  setListUnder,
  setRouteFill,
  showsHere,
  timelines,
  toast,
  type Route,
} from '../state.ts';
import { afterContent } from '../boot.ts';
import { deviceId } from '../activity.ts';
import { android } from '../android.ts';
import { AppErrorBoundary, PaneErrorBoundary } from './ErrorBoundary.tsx';
import { installEscape } from '../escape.ts';
import { isPage, isTabRoot, listKey, listToWrite, ownList, restAfter, wayBack, type Places } from '../pages.ts';
import { fitsSplit } from '../panes.ts';
import { closeTopLayer, dropLayer, layerCount, phone, pushLayer, targetInTopLayer } from '../phone.ts';
import { addingAccount } from './accountState.ts';
import { activeCall, awayFromCall, barShown, callAway, callDockState, isCallChat, remoteCall } from '../callState.ts';
import { held } from '../nowplaying.ts';
import { ringingCalls } from '../ringing.ts';
import { DragLayer } from './dnd.tsx';
import { Icon } from './icons.tsx';
import { closeMenu, contextMenu } from './menuState.tsx';
import { warmStartupMenus } from './menusLazy.ts';
import { TooltipLayer } from './Tooltip.tsx';
import { feedOn, PlaceKeys } from './PlaceKeys.tsx';
import { HoverKeys } from './HoverKeys.tsx';
import { NextUnreadKey } from './NextUnreadLazy.tsx';
import { forwarding } from './forwardState.ts';
import { AppsHostLazy } from './apps/lazy.tsx';
import { sendPanel } from './sendExtrasState.ts';
import { indexing } from '../indexjobs.ts';
import { PaletteHost } from './paletteOpen.tsx';
import { emojiNow, loadEmoji } from '../emoji.ts';
import { pickerFor, reactorsFor } from '../reactionState.ts';
import { historyOf } from '../messageHistory.ts';
import { ThreadsLayerLazy } from './ThreadsLazy.tsx';
import { FrozenLayerLazy } from './FrozenPartsLazy.tsx';
import { Rail } from './Rail.tsx';
import { TitleBar } from './TitleBar.tsx';
import { FindShortcut, SearchPane, SearchSidebarPane } from './SearchLazy.tsx';
import { activeSettingsSection, visibleDeviceRules, visibleSections } from './settingsSections.ts';
import { surfaceShown } from '../surfaces.ts';
import { lazyPane, preloadPanes, whenTouched } from './LazyPane.tsx';
import { Modal, showSection } from './bits.tsx';
import { lazyChunk } from './lazy.ts';
import { InboxSidebar } from './Sidebar.tsx';
import { homeRoute } from '../opening.ts';
import { Toasts } from './Toasts.tsx';
import { ConfirmLayerLazy } from './ConfirmLazy.tsx';
import { OfflineLayer } from './Offline.tsx';
import { PaneEdge, usePaneWidths } from './PaneEdge.tsx';
import { viewer } from '../viewer.ts';
import { fileViewer } from '../files.ts';
import { detailsPeeking, PEEK, panel, usePager, type Rest } from './Pager.ts';
import { HeldPane } from './HeldPane.tsx';
import { Boot } from './Loader.tsx';
import { updateReady } from '../pwa.ts';
import { connectionAllows, schedulePreload } from '../link.ts';
import { noteChannel, readLastChannels, saveLastChannels, withLastChannel } from '../lastchannel.ts';
import { counting, rendered } from '../perf.ts';
import { MailComposerLazy } from './mail/lazy.tsx';
import { toInboxChip } from './MailLists.tsx';
import { convById, isMailPlace, isMailThread, loadMailThread, mailThread } from '../mail/chats.ts';
import { channelView } from '../stream.ts';
import { NoticesPaneLazy } from './Notices.tsx';
import { CalibrationPaneLazy } from './Calibration.tsx';
import { calendarLink, calendarOn } from '../plans.ts';
import { countKey } from '../clicklog.ts';
import { FeedPaneLazy, FeedSidebarLazy, ThreadLazy } from './feed/lazy.tsx';
import { isPostKey } from '../feedKeys.ts';

const sharePicker = lazyChunk(() => import('./ShareTo.tsx'));

function ShareLayer() {
  const share = android?.share.value;
  const { mod, failed, retry } = sharePicker.use(!!share);
  if (!share) return null;
  if (mod) return <mod.ShareTo key={share.id} share={share} />;
  return failed ? (
    <Modal title="Could not load chats" onClose={() => android!.finishShare(share)}>
      <button class="btn" onClick={retry}>Try again</button>
    </Modal>
  ) : null;
}

// Panes not on the first screen, each a chunk of its own (LazyPane.tsx). A conversation's loads as soon as the data is in.
// A chat with underlined edits has its history UI ready on the first click.
const timelineChunk = lazyChunk(() => import('./Timeline.tsx'));
function MessageHistoryLayer() {
  const { mod } = timelineChunk.use(!!historyOf.value);
  return mod ? <mod.MessageHistoryLayer /> : null;
}
const ConversationPane = lazyPane(() => timelineChunk.load().then((m) => m.ConversationPane), 'the conversation', { soon: true });
const PersonPane = lazyPane(() => timelineChunk.load().then((m) => m.PersonPane), 'the conversation', { soon: true });
const ProfilePane = lazyPane(() => import('./Profile.tsx').then((m) => m.ProfilePane), 'the profile');
const PlaceProfile = lazyPane(() => import('./PlaceProfile.tsx').then((m) => m.PlaceProfile), 'the page');
const SettingsPane = lazyPane(() => import('./Settings.tsx').then((m) => m.SettingsPane), 'Settings');
const DirectoryPane = lazyPane(() => import('./Directory.tsx').then((m) => m.DirectoryPane), 'the directory');
const loadHowItSorts = () => import('./HowItSorts.tsx');
const HowItSorts = lazyPane(() => loadHowItSorts().then((m) => m.HowItSorts), 'How it sorts');
const AttentionPaneLazy = lazyPane(() => loadHowItSorts().then((m) => m.AttentionPaneLazy), 'Your attention');
const ApprovalChatPaneLazy = lazyPane(() => import('./ApprovalChatPane.tsx').then((m) => m.ApprovalChatPane), 'approvals');
const RequestsPaneLazy = lazyPane(() => import('./RequestsPane.tsx').then((m) => m.RequestsPane), 'Requests');
const ForYou = lazyPane(() => import('./ForYou.tsx').then((m) => m.ForYou), 'For you');
const SamePane = lazyPane(() => import('./SamePane.tsx').then((m) => m.SamePane), 'Same person');
const GraphPane = lazyPane(() => import('./GraphPane.tsx').then((m) => m.GraphPane), 'the people graph');
const CalendarPane = lazyPane(() => import('./calendar/CalendarPane.tsx').then((m) => m.CalendarPane), 'Calendar');
const loadAccounts = () => import('./Accounts.tsx');
const AccountPane = lazyPane(() => loadAccounts().then((m) => m.AccountPane), 'Accounts');
const AccountsSidebar = lazyPane(() => loadAccounts().then((m) => m.AccountsSidebar), 'Accounts');
const AddAccountLazy = lazyPane(() => loadAccounts().then((m) => m.AddAccount), 'Add account', { layer: true });
const loadDetails = () => import('./Details.tsx');
const ConversationDetails = lazyPane(() => loadDetails().then((m) => m.ConversationDetails), 'details', { layer: true });
const PersonDetails = lazyPane(() => loadDetails().then((m) => m.PersonDetails), 'details', { layer: true });
const CallDockLazy = lazyPane(() => import('./Call.tsx').then((m) => m.CallDock), 'the call', { layer: true });
const PlayingBarLazy = lazyPane(() => import('./PlayingBar.tsx').then((m) => m.PlayingBar), 'Playing', { layer: true });
const RingCardsLazy = lazyPane(() => import('./Ringing.tsx').then((m) => m.RingCards), 'Calls', { layer: true });
const ForwardLayerLazy = lazyPane(() => import('./Forward.tsx').then((m) => m.ForwardLayer), 'Forward', { layer: true });
const SendingLayerLazy = lazyPane(() => import('./SendExtras.tsx').then((m) => m.SendingLayer), 'Scheduled sends', { layer: true });
const ContextMenuLayerLazy = lazyPane(() => import('./ContextMenu.tsx').then((m) => m.ContextMenuLayer), 'the menu', { layer: true, onFail: closeMenu });
const sidebarsChunk = lazyChunk(() => import('./Sidebars.tsx'));
function PeopleSidebar(p: { activePerson?: string }) {
  const { mod } = sidebarsChunk.use();
  return mod ? <mod.PeopleSidebar {...p} /> : <div class="sidebar-inner" />;
}
function SpaceSidebar(p: { spaceId: string; activeConv?: string }) {
  const { mod } = sidebarsChunk.use();
  return mod ? <mod.SpaceSidebar {...p} /> : <div class="sidebar-inner" />;
}
function FolderSidebar(p: { folderId: string; activeConv?: string; activePerson?: string }) {
  const { mod } = sidebarsChunk.use();
  return mod ? <mod.FolderSidebar {...p} /> : <div class="sidebar-inner" />;
}
function SpacesSidebar() {
  const { mod } = sidebarsChunk.use();
  return mod ? <mod.SpacesSidebar /> : <div class="sidebar-inner" />;
}

function ContextMenuHost() {
  useEffect(() => {
    let stop: (() => void) | undefined;
    const cancel = afterContent(() => {
      stop = schedulePreload(() => warmStartupMenus(), 3000, () => !updateReady.value);
    });
    return () => {
      cancel();
      stop?.();
    };
  }, []);
  return contextMenu.value ? <ContextMenuLayerLazy /> : null;
}

function playingBarShown(shown: string | null): boolean {
  const id = held.value?.what.conversationId;
  if (!id || activeCall.value) return false;
  return !isCallChat(shown, id);
}
// Layers over the app that draw nothing until they are opened: the picture and file viewer, the index dialog.
const Viewer = lazyPane(() => import('./Viewer.tsx').then((m) => m.Viewer), 'the viewer', { layer: true });
const IndexDialog = lazyPane(() => import('./Indexing.tsx').then((m) => m.IndexLayer), 'indexing', { layer: true });
const Reactions = lazyPane(() => import('./Reactions.tsx').then((m) => m.ReactionLayer), 'reactions', {
  layer: true,
  onFail: () => {
    pickerFor.value = null;
    reactorsFor.value = null;
    if (!updateReady.peek()) toast({ kind: 'error', title: 'Could not open reactions', body: 'Check your connection and try again.' });
  },
});
const ViewerLayer = () => (viewer.value || fileViewer.value ? <Viewer /> : null);
const IndexLayer = () => (indexing.value ? <IndexDialog /> : null);
// An account's own client over the page: its screen, or the app it is in (Surface.tsx, docs/surfaces.md).
const Surface = lazyPane(() => import('./Surface.tsx').then((m) => m.SurfaceLayer), 'the live view', { layer: true });
const SurfaceHost = () => (surfaceShown.value ? <Surface /> : null);

/** The reaction picker and who reacted, while one is open. The emoji catalog loads once the app is idle, so even the first picker opens whole rather than filling in. */
function ReactionLayer() {
  useEffect(() => {
    const stop = schedulePreload(() => void loadEmoji().catch(() => {}), 4000, () => !updateReady.value);
    const onReconnect = () => {
      if (!emojiNow() && !updateReady.peek() && connectionAllows()) void loadEmoji().catch(() => {});
    };
    window.addEventListener('dither:reconnected', onReconnect);
    return () => {
      stop();
      window.removeEventListener('dither:reconnected', onReconnect);
    };
  }, []);
  return pickerFor.value || reactorsFor.value ? <Reactions /> : null;
}

/** A conversation's details panel: the person's, for a DM of someone reached by several routes (their chat's page). */
function convDetail(id: string): { kind: 'conv' | 'person'; id: string } | undefined {
  // The route chooses the pane. Its contents follow message changes independently.
  const c = untracked(() => convById(id));
  const p = chatPersonOf(c);
  if (p) return { kind: 'person', id: p.id };
  // A mail thread as a chat of its own has no details pane yet: its people are in its header.
  return isMailPlace(id) ? undefined : { kind: 'conv', id };
}

/** What the center pane shows, and whether a details pane is available. */
function centerFor(r: Route, back: () => void, preview: boolean, splitSearch = false): { pane: any; detail?: { kind: 'conv' | 'person'; id: string } } {
  switch (r.view) {
    case 'foryou':
      return { pane: <ForYou /> };
    case 'model':
      return { pane: <HowItSorts onBack={back} /> };
    case 'attention':
      return { pane: <AttentionPaneLazy onBack={back} /> };
    case 'inbox':
      // A post's thread (docs/feed.md "Threads"), beside the inbox as a conversation is.
      if (isPostKey(r.conv)) return { pane: <ThreadLazy key={r.conv} postKey={r.conv!} onBack={back} /> };
      // An approval chat (Alerts, Accounts, Code review, Deploys…) opens as a regular message-style chat.
      if (r.conv?.startsWith('apv_chat:')) return { pane: <ApprovalChatPaneLazy key={r.conv} slug={r.conv.slice('apv_chat:'.length)} onBack={back} /> };
      // A group of notices (a notification's conversation, quiet hours' summary) opens under Notices.
      if (r.conv?.startsWith('ntg_')) return { pane: <NoticesPaneLazy onBack={back} /> };
      return r.conv ? { pane: <ConversationPane convId={r.conv} focus={r.msg} onBack={back} />, detail: convDetail(r.conv) } : { pane: <ForYou /> };
    case 'people':
      if (r.graph) return { pane: <GraphPane onBack={back} /> };
      if (r.same) return { pane: <SamePane onBack={back} /> };
      return r.person ? { pane: <PersonPane personId={r.person} onBack={back} />, detail: { kind: 'person', id: r.person } } : { pane: <WelcomePane view="people" /> };
    case 'profile':
      if (r.conv || r.space) return { pane: <PlaceProfile account={r.account} section={r.section} key={r.conv ? `conv:${r.conv}:${r.account ?? ''}:${r.section ?? ''}` : `space:${r.space}`} kind={r.conv ? 'conversation' : 'space'} id={(r.conv ?? r.space)!} onBack={back} /> };
      return { pane: <ProfilePane safety={r.safety} key={r.person ? `person:${r.person}` : `identity:${r.identity}`} personId={r.person} identityId={r.identity} onBack={back} /> };
    case 'space':
      return r.conv ? { pane: <ConversationPane convId={r.conv} onBack={back} />, detail: convDetail(r.conv) } : { pane: <WelcomePane view="space" id={r.space} /> };
    case 'folder':
      return r.conv
        ? { pane: <ConversationPane convId={r.conv} onBack={back} />, detail: convDetail(r.conv) }
        : r.person
          ? { pane: <PersonPane personId={r.person} onBack={back} />, detail: { kind: 'person', id: r.person } }
          : { pane: <WelcomePane view="folder" id={r.folder} /> };
    case 'spaces':
      return { pane: <WelcomePane view="space" /> };
    case 'accounts':
      return r.account ? { pane: <AccountPane key={Number(preview)} accountId={r.account} onBack={back} /> } : { pane: <WelcomePane view="accounts" /> };
    case 'settings':
      return { pane: <SettingsPane /> };
    case 'directory':
      return { pane: <DirectoryPane onBack={back} /> };
    case 'search':
      if (r.conv) return { pane: <ConversationPane convId={r.conv} focus={r.msg} onBack={back} />, detail: convDetail(r.conv) };
      if (splitSearch) return { pane: <ForYou /> };
      return { pane: <SearchPane q={r.q} onBack={isPage(r) ? back : undefined} /> };
    case 'requests':
      return { pane: <RequestsPaneLazy focus={r.request} onBack={back} /> };
    case 'notices':
      return { pane: <NoticesPaneLazy focus={r.notice} onBack={back} /> };
    case 'calibration':
      return { pane: <CalibrationPaneLazy onBack={back} /> };
    case 'calendar':
      return { pane: <CalendarPane at={r.at} /> };
    case 'feed':
      return { pane: <FeedPaneLazy source={r.source} post={r.post} onBack={back} /> };
  }
}

function sidebarFor(r: Route, onAdd: () => void, onSection?: (id: string) => void, splitSearch = false): ComponentChildren {
  switch (r.view) {
    case 'foryou':
    case 'model':
      return <InboxSidebar />;
    case 'inbox':
      // A mail list (Updates, Everything, Starred, Sent, a mailbox, a search) under the Inbox's header (docs/inbox.md "Mail lists").
      return <InboxSidebar activeConv={r.conv} activeMsg={r.msg} mail={r.mail} />;
    case 'people':
      return <PeopleSidebar activePerson={r.person} />;
    case 'profile': {
      // A place's page keeps the list it lives in beside it.
      const home = placeHome(r);
      if (home?.view === 'space') return <SpaceSidebar spaceId={home.space} activeConv={r.conv} />;
      if (home?.view === 'inbox') return <InboxSidebar activeConv={r.conv} />;
      return <PeopleSidebar activePerson={r.person} />;
    }
    case 'space':
      return <SpaceSidebar spaceId={r.space} activeConv={r.conv} />;
    case 'spaces':
      return <SpacesSidebar />;
    case 'folder':
      return <FolderSidebar folderId={r.folder} activeConv={r.conv} activePerson={r.person} />;
    case 'accounts':
      return <AccountsSidebar active={r.account} onAdd={onAdd} />;
    case 'settings':
    case 'attention':
      return <div class="sidebar-inner settings-side"><SettingsNav onSection={onSection} /></div>;
    case 'directory':
      return <SpacesSidebar />;
    case 'search':
      // On desktop with a split layout, Search always lives in the left sidebar beside the opened conversation.
      if (splitSearch) return <SearchSidebarPane q={r.q} activeMsg={r.msg} />;
      // On a phone a conversation opened from search sits on the list it lives in, which a swipe shows (pages.ts).
      return phone.value && isPage(r) ? sidebarFor(ownList(r, places), onAdd) : <InboxSidebar activeConv={r.conv} />;
    case 'requests':
    case 'notices':
    case 'calibration':
      return <InboxSidebar />;
    case 'calendar':
      return null;
    case 'feed':
      return <FeedSidebarLazy source={r.source} />;
  }
}

function SettingsNav({ onSection = showSection }: { onSection?: (id: string) => void }) {
  rev.value;
  const active = route.value.view === 'settings' ? activeSettingsSection.value : null;
  const sections = visibleSections({
    hasDevices: visibleDeviceRules(db.devices, deviceId()),
    hasOverrides: liveRules().some((r) => r.scope !== 'keyword'),
    hasDesk: !android,
  });
  return (
    <>
      <header class="side-head">
        <h1>Settings</h1>
        <span class="side-sub">Rules, triage and appearance</span>
      </header>
      <div class="side-scroll">
        {sections.map(([t, i, id]) => {
          const isActive = active === id;
          return (
            <button
              key={id}
              class={`settings-nav-item ${isActive ? 'active' : ''}`}
              aria-current={isActive ? 'location' : undefined}
              data-section={id}
              data-track={`settings: section ${t}`}
              onClick={() => onSection(id)}
            >
              <Icon name={i} size={16} /> {t}
            </button>
          );
        })}
        <button class="settings-nav-item" data-track="settings: section Accounts" onClick={() => go({ view: 'accounts' })}>
          <Icon name="power" size={16} /> Accounts
        </button>
      </div>
    </>
  );
}

function WelcomePane({ view, id }: { view: string; id?: string }) {
  rev.value;
  const space = view === 'space' && id ? db.spaces.get(id) : undefined;
  const folder = view === 'folder' && id ? db.folders.find((f) => f.id === id) : undefined;
  const mgr = db.accountsManager;
  const titles: Record<string, { h: string; p: string; icon: string }> = {
    people: db.persons.size > 1
      ? { h: 'People', p: 'Pick a person to see every DM you have with them, on every network, in one thread.', icon: 'users' }
      : { h: 'No one here yet', p: 'People show up once an account has a direct message with them.', icon: 'users' },
    space: { h: space?.name ?? 'Communities', p: space ? 'Pick a channel on the left.' : 'Pick a server or space, then a channel.', icon: 'hash' },
    folder: { h: folder?.name ?? 'Folder', p: 'A custom grouping that spans networks. Pick anything on the left.', icon: 'folder' },
    accounts: { h: 'Accounts', p: 'Pick an account to check its status, or add a new one.', icon: 'power' },
  };
  const t = titles[view] ?? titles.space;
  return (
    <section class="pane welcome">
      <div class="welcome-inner">
        <Icon name={t.icon} size={40} />
        <h2>{t.h}</h2>
        <p>{t.p}</p>
        {view === 'accounts' && (
          <>
            <div class="welcome-actions">
              <button type="button" class="btn primary" onClick={openAddAccount}>
                <Icon name="plus" size={15} /> Add account
              </button>
              {mgr?.reachable === false && mgr.url && (
                <a class="btn ghost" href={mgr.url} target="_blank" rel="noopener">
                  Open dither-accounts
                </a>
              )}
            </div>
            {mgr?.reachable === false && (
              <p class="welcome-note">dither-accounts is not answering right now; hub-local accounts can still be added here.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ the phone's layout

/** Where a place's profile page lives: the space it is in (or is), else the inbox. Null for a person's. */
function placeHome(r: Extract<Route, { view: 'profile' }>): Route | null {
  if (r.space) return { view: 'space', space: rootCommunity(r.space)?.id ?? r.space };
  if (!r.conv) return null;
  const c = db.conversations.peek(r.conv);
  const root = c?.spaceIds.length ? rootCommunity(c.spaceIds[0]) : null;
  return root ? { view: 'space', space: root.id } : { view: 'inbox' };
}

/** Where things live, for pages.ts. */
const places: Places = {
  home: (id) => {
    const c = db.conversations.peek(id);
    return c ? homeRoute(c) : { view: 'inbox', conv: id };
  },
  placeHome,
  parent: (id) => db.conversations.peek(id)?.parentId ?? null,
};
// A list's page keeps its list under it in history, so the phone's back button shows the list as the swipe does.
setListUnder((to, from) => (phone.value ? listToWrite(to, from, places) : null));

// Opening a server goes back to the channel last opened in it, else its first channel to read, on a computer, where
// its list stays beside it (docs/servers.md "Opening a server"). With one pane the server opens to its list.
let lastChannels = readLastChannels();
const serverOf = (space: string) => rootCommunity(space)?.id ?? space;
setRouteFill((r) => (phone.value || !fitsSplit() ? r : withLastChannel(r, lastChannels, serverOf, (space, conv) => convsUnder(space).some((c) => c.id === conv), firstChannel)));
effect(() => {
  const r = route.value;
  // A channel's About page is not reading it.
  if (r.view === 'profile' || !('conv' in r) || !r.conv) return;
  const conv = r.conv;
  untracked(() => {
    const space = r.view === 'space' ? r.space : db.conversations.get(conv)?.spaceIds[0];
    const next = space && noteChannel(lastChannels, serverOf(space), conv);
    if (next) saveLastChannels((lastChannels = next));
  });
});

// A network's notifications open in the Feed now (docs/feed.md "The Feed page"): an old link, a notification's or a
// search hit's, to the notifications conversation goes to its account's Activity there.
effect(() => {
  const r = route.value;
  rev.value;
  if (r.view !== 'inbox' || !r.conv) return;
  const c = untracked(() => db.conversations.get(r.conv!));
  if (c?.variant !== 'feed') return;
  const acc = c.vantages[0]?.accountId;
  untracked(() => go({ view: 'feed', source: acc ? `${acc}:activity` : 'activity' }, true));
});

/** A mail list in the Inbox's place, no thread open from it. */
const mailList = (r: Route) => r.view === 'inbox' && !!r.mail && !r.conv;

/**
 * Where Escape leaves for, with no layer open (escape.ts, docs/desktop.md "Escape and back"): a page goes where its
 * back button goes; search and Settings, which are no list's page, back where you came from.
 */
const escapeApp = {
  layers: layerCount,
  closeLayer: closeTopLayer,
  targetInTopLayer,
  canLeave: () => isPage(route.value) || route.value.view === 'search' || route.value.view === 'settings' || mailList(route.value),
  // A mail list goes to the Inbox chip first (docs/inbox.md "Mail lists").
  leave: () => (isPage(route.value) ? leave(route.value) : mailList(route.value) ? toInboxChip() : back({ view: 'inbox' })),
};

/** Back from page `r`, by a swipe or its back button: to its list, or off the page it was opened over (pages.ts). */
function leave(r: Route) {
  const way = wayBack(r, previousRoute(), places);
  if (way.how === 'back') history.back();
  else go(way.to, true);
}

type Tab = 'home' | 'foryou' | 'feed' | 'search' | 'calendar' | 'you';
const tabOf = (r: Route): Tab =>
  r.view === 'foryou' || r.view === 'model' ? 'foryou' : r.view === 'feed' ? 'feed' : r.view === 'search' ? 'search' : r.view === 'calendar' ? 'calendar' : r.view === 'settings' || r.view === 'accounts' || r.view === 'attention' ? 'you' : 'home';
/** The Feed's tab shows where it was left: its source (docs/feed.md "The Feed page"). */
let lastFeed: Route = { view: 'feed' };

/** The last page and the last list on the Home tab, which a phone keeps while you look elsewhere. */
let lastDetail: Route | null = null;
let lastHome: Route = { view: 'inbox' };

function TabBar({ r, active }: { r: Route; active: boolean }) {
  rev.value;
  // The calendar's tab comes and goes with its account (plans.ts).
  calendarLink.value;
  const tab = tabOf(r);
  if (r.view === 'feed') lastFeed = r.post ? { view: 'feed', ...(r.source ? { source: r.source } : {}) } : r;
  const all = totalUnread().badge;
  const attention = [...db.accounts.values()].some((a) => a.attention);
  const tabs: { id: Tab; label: string; icon: string; to: () => Route; badge?: number; dot?: boolean }[] = [
    { id: 'home', label: 'Home', icon: 'home', to: () => lastHome, badge: all },
    // No badge: nothing in it is urgent. What needs you is on Home (docs/foryou.md).
    { id: 'foryou', label: 'For you', icon: 'sparkles', to: () => ({ view: 'foryou' }) },
    // Once an account has posts (X): what your networks posted, and what came of yours.
    ...(feedOn() ? [{ id: 'feed' as const, label: 'Feed', icon: 'rss', to: () => lastFeed, dot: feedSaid() > 0 }] : []),
    { id: 'search', label: 'Search', icon: 'search', to: () => ({ view: 'search', q: '' }) },
    // A hub with dither-calendar beside it (docs/calendar.md).
    ...(calendarOn ? [{ id: 'calendar' as const, label: 'Calendar', icon: 'calendar', to: (): Route => ({ view: 'calendar' }) }] : []),
    { id: 'you', label: 'You', icon: 'user', to: () => ({ view: 'settings' }), dot: attention },
  ];
  const badgeMode = pref('unreadBadges') ?? 'dots';
  return (
    <nav class="tabbar" aria-label="Sections" inert={!active}>
      {tabs.map((t) => (
        <button class={`tab ${tab === t.id ? 'active' : ''}`} data-track={`tabs: ${t.label}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => go(t.to())}>
          <span class="tab-icon">
            <Icon name={t.icon} size={22} />
            {!!t.badge && badgeMode === 'counts' && <span class="tab-badge">{t.badge > 99 ? '99+' : t.badge}</span>}
            {((!!t.badge && badgeMode === 'dots') || (t.dot && badgeMode !== 'off')) && <span class="tab-dot" />}
          </span>
          <span>{t.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** Answers, quotes and mentions not looked at, across the notifications (never likes). */
const feedSaid = () => [...db.conversations.values()].filter((c) => c.variant === 'feed').reduce((n, c) => n + c.vantages.reduce((m, v) => m + (v.mentions ?? 0), 0), 0);

/** The installed app's icon shows what wants you, where the platform has badges. */
function AppBadge() {
  rev.value;
  const badge = loaded.value ? totalUnread().badge : 0;
  useEffect(() => {
    if ('setAppBadge' in navigator) (badge ? navigator.setAppBadge(badge) : navigator.clearAppBadge()).catch(() => {});
  }, [badge]);
  return null;
}

/**
 * Reads no `rev`: each pane, list and layer below reads what it shows, so a change to one conversation does not
 * draw the whole app again (docs/perf.md). Only a place's profile page follows `db` for where it lives.
 */
function AppInner() {
  if (counting) rendered('App');
  const r = route.value;
  if (r.view === 'profile' || lastDetail?.view === 'profile') rev.value;
  const p = phone.value;
  // A mark-all-read can outlive the page that started it.
  useEffect(
    () =>
      afterContent(() => {
        api<{ pending: number }>('/api/read-all')
          .then((p) => {
            const cur = readProgress.peek();
            if (cur.pending !== p.pending || cur.failed !== 0) readProgress.value = { pending: p.pending, failed: 0 };
          })
          .catch(() => {});
      }),
    [],
  );
  useEffect(() => installEscape(escapeApp), []);
  // The entry the app opened on takes go()'s shape once there is data to say where its page lives (state.ts).
  // The panes left out of the first load (LazyPane.tsx): a conversation's once first content painted, the rest at
  // idle a little later; a tap or key before then starts a conversation's via `whenTouched`.
  useEffect(() => {
    if (!loaded.value) return;
    adoptOpened();
    let stop: (() => void) | undefined;
    const cancel = afterContent(() => {
      stop = preloadPanes();
    });
    return () => {
      cancel();
      stop?.();
    };
  }, [loaded.value]);
  useEffect(whenTouched, []);

  // On a phone the page you are on is a card over the lists; see Pager.ts.
  const detailRoute = isPage(r);
  const tabRoot = isTabRoot(r);
  if (detailRoute) lastDetail = r;
  else if (!tabRoot && tabOf(r) === 'home') lastHome = r;
  const shown = p && !detailRoute && !tabRoot && lastDetail ? lastDetail : r;
  // In a very narrow desktop window the rail and title bar stay put. Show the list on a list
  // route, the page on a page route. The title bar can flip them without navigating or losing a draft.
  const fullPage = r.view === 'directory' || r.view === 'calendar';
  const single = !p && !fullPage && !fitsSplit();
  const [flipped, flip] = useState<Route | null>(null);
  const showPage = detailRoute || tabRoot;
  const listOnly = single && (flipped === r ? showPage : !showPage);
  const canFlip = single && (showPage || r.view === 'inbox');
  useLayoutEffect(() => {
    if (!single) flip(null);
  }, [single]);
  const splitSearch = !p && !single;
  // The phone can retain a preview of the previous page. Never keep destructive controls armed behind the list.
  const { pane, detail } = centerFor(shown, () => leave(shown), shown !== r, splitSearch);
  const details = p ? panel.value === 'details' && !!detail : !listOnly && pref('details') && !!detail;
  const rest: Rest = !p ? 'open' : detailRoute || tabRoot ? (details ? 'details' : 'open') : lastDetail && listKey(lastDetail, places) === listKey(r, places) ? 'peek' : 'away';
  // Exactly where leave(r) will land, so the card goes the way the page does.
  const backRest: Rest | null = detailRoute ? restAfter(r, wayBack(r, previousRoute(), places).to, places) : null;

  // The details panel is a layer: back closes it before it leaves the page.
  const detailsOpen = p && panel.value === 'details';
  useLayoutEffect(() => {
    if (!detailsOpen) return;
    // The details panel is a pager rest state: back closes it, while swiping right in Pager must still work.
    const id = pushLayer(() => (panel.value = 'main'), { blocksPager: false });
    return () => dropLayer(id);
  }, [detailsOpen]);
  useEffect(() => {
    if (!detail && panel.value === 'details') panel.value = 'main';
  });

  const app = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const pull = useRef<HTMLDivElement>(null);
  usePager(app, card, pull, {
    ready: loaded.value,
    rest,
    back: backRest,
    details: !!detail,
    onBack: () => (countKey('pager: swipe back'), leave(r)),
    onDetails: (open) => (countKey(open ? 'pager: swipe to details' : 'pager: swipe from details'), (panel.value = open ? 'details' : 'main')),
    onForward: () => (countKey('pager: swipe forward'), lastDetail && go(lastDetail)),
    // On For you's tab a pull takes a fresh snapshot too.
    onRefresh: () => (route.value.view === 'foryou' ? Promise.all([refresh(), import('./ForYou.tsx').then((m) => m.refreshForYou())]) : refresh()),
  });

  // An offscreen chat must stop reporting incoming messages as read. Settings still needs its
  // scroll target when a section is chosen from the list.
  const mountPage = (!listOnly || r.view === 'settings') && rest !== 'away';
  const widths = usePaneWidths(!p, details);

  if (!loaded.value)
    return (
      <Boot connected={connected.value} load={firstLoad} />
    );

  const full = fullPage || single;
  const tabs = p && (tabRoot || rest === 'peek' || rest === 'away');
  // While a page is open or peeking, the list beside it leaves room for its edge.
  const narrow = p && (detailRoute || rest === 'peek');
  // The call bar is a row of the layout where it shows (CallBar.tsx). The conversation (or person chat) on screen: on a
  // phone, none while the lists show, so a call there is the bar.
  const onScreen = listOnly || (p && tabs) || r.view === 'profile' || !('conv' in r) ? null : (r.conv ?? null);
  const onScreenPerson = listOnly || (p && tabs) || r.view === 'profile' || !('person' in r) ? null : (r.person ?? null);
  const bar = barShown(!p && full, widths.sidebar);
  const away = p && awayFromCall(onScreen, onScreenPerson);
  useLayoutEffect(() => void (callAway.value = away), [away]);
  // What the app's player plays, away from its chat, takes the same row (PlayingBar.tsx); a call's bar comes first.
  const playingBar = !bar && playingBarShown(onScreen);
  const dockState = callDockState.value;
  return (
    <div
      ref={app}
      class={`app ${p ? `phone rest-${rest}` : ''} ${!p && details ? 'with-details' : ''} ${full ? 'full' : ''} ${listOnly ? 'list-only' : ''} ${tabs ? 'tabs' : ''} ${tabRoot ? 'tab-root' : ''} ${narrow ? 'narrow' : ''} ${bar || playingBar ? 'with-bar' : ''} ${dockState === 'shown' ? 'has-call-dock' : ''}`}
      style={{ '--peek': `${PEEK}px` } as any}
    >
      {(readProgress.value.pending > 0 || readProgress.value.failed > 0) && (
        <div class="read-progress" role="status" onClick={() => (readProgress.value = { ...readProgress.value, failed: 0 })}>
          <Icon name="check" size={13} />
          <span>
            {readProgress.value.pending > 0 ? `Telling the networks: ${readProgress.value.pending} left` : 'Read everywhere it could be'}
            {readProgress.value.failed > 0 && `, ${readProgress.value.failed} would not go through`}
          </span>
        </div>
      )}
      <AppBadge />
      {!p && <TitleBar listShown={listOnly} toggleList={canFlip ? () => flip(flipped === r ? null : r) : undefined} />}
      <Rail />
      <aside class="sidebar">
        {sidebarFor(
          r,
          openAddAccount,
          listOnly
            ? (id) => {
                flip(null);
                showSection(id, 'instant');
              }
            : undefined,
          splitSearch,
        )}
      </aside>
      {!p && !full && <PaneEdge pane="sidebar" width={widths.sidebar} other={details ? widths.details : 0} />}
      <main class="center" ref={card} inert={listOnly || rest === 'away'}>
        <PaneErrorBoundary resetKey={href(shown)}>
          <HeldPane id={href(shown)} mount={mountPage} behind={rest === 'peek'}>{pane}</HeldPane>
        </PaneErrorBoundary>
        {p && (rest === 'peek' || rest === 'details') && (
          <button
            class="card-shield"
            data-track={rest === 'peek' ? 'pager: back to the page' : 'pager: close details'}
            aria-label={rest === 'peek' ? 'Back to the conversation' : 'Close the details'}
            onClick={() => (rest === 'peek' ? lastDetail && go(lastDetail) : (panel.value = 'main'))}
          />
        )}
      </main>
      {(p ? !!detail && (panel.value === 'details' || detailsPeeking.value) : details) && (
        <PaneErrorBoundary resetKey={`${detail!.kind}:${detail!.id}`} scope="details">
          {detail!.kind === 'conv' ? <ConversationDetails key={detail!.id} convId={detail!.id} /> : <PersonDetails key={detail!.id} personId={detail!.id} />}
        </PaneErrorBoundary>
      )}
      {!p && details && <PaneEdge pane="details" width={widths.details} other={widths.sidebar} />}
      {p && <TabBar r={r} active={tabs} />}
      {p && (
        <div class="ptr" ref={pull} aria-hidden="true">
          <Icon name="refresh" size={18} />
        </div>
      )}
      <AddAccountLayer />
      <CallDockHost bar={bar} />
      {playingBar && <PlayingBarLazy />}
      <RingCardsHost />
      <ReactionLayer />
      <MessageHistoryLayer />
      <ThreadsLayerLazy />
      <Toasts />
      {/* The hub out of reach: the rail's orb or a phone page's says so, and opens this (docs/sync.md). */}
      <OfflineLayer />
      <DragLayer />
      <ContextMenuHost />
      <TooltipLayer />
      <PlaceKeys />
      <HoverKeys />
      <NextUnreadKey />
      <ForwardLayerHost />
      {android && <ShareLayer />}
      <AppsHostLazy />
      <SendingLayerHost />
      <IndexLayer />
      <FrozenLayerLazy />
      <PaletteHost />
      <FindShortcut />
      <MailComposerLazy />
      <ViewerLayer />
      <SurfaceHost />
      <ConfirmLayerLazy />
    </div>
  );
}

const openAddAccount = () => (addingAccount.value = true);
const closeAddAccount = () => (addingAccount.value = false);

// ------------------------------------------------------------------ notification warming & immediate open

function resolveConvTimelineKey(convId: string): string | null {
  if (isMailThread(convId)) {
    const mt = mailThread(convId);
    const pr = mt ? personRouteOf(mt) : null;
    const via = pr ? chatPersonOf(pr) : null;
    return via ? `p:${via.id}` : `c:${convId}`;
  }
  const c = convById(convId);
  if (!c) return `c:${convId}`;
  if (c.variant === 'feed' || c.variant === 'posts' || c.variant === 'forum' || c.variant === 'media') return null;
  const person = chatPersonOf(c);
  if (person) return `p:${person.id}`;
  const view = channelView(c);
  return view === 'stream' ? `k:${c.id}` : view === 'cards' ? null : `c:${c.id}`;
}

/** Kick off lazy chunk and timeline/pane loads synchronously on notification open, before Preact renders. */
openRouteHooks.add((r) => {
  if (!loaded.peek()) return;
  if ('conv' in r && r.conv && r.view !== 'profile') {
    const conv = r.conv;
    if (conv.startsWith('apv_chat:')) return void ApprovalChatPaneLazy.preload();
    if (conv.startsWith('ntg_')) return void NoticesPaneLazy.preload();
    if (isPostKey(conv)) return;
    ConversationPane.preload();
    if (isMailThread(conv) && !convById(conv)) void loadMailThread(conv);
    const key = resolveConvTimelineKey(conv);
    if (!key) return;
    if ('msg' in r && r.msg) {
      void (key.startsWith('p:') || key.startsWith('k:') ? jumpInChat(key, r.msg) : jumpTo(conv, r.msg));
    } else {
      const t = timelines.get(key);
      if (!t || t.glance) void loadTimeline(key);
    }
    return;
  }
  if ((r.view === 'people' || r.view === 'folder') && r.person) {
    PersonPane.preload();
    const key = personTimelineKey(r.person);
    if (key) {
      const t = timelines.get(key);
      if (!t || t.glance) void loadTimeline(key);
    }
    return;
  }
  if (r.view === 'notices') NoticesPaneLazy.preload();
  else if (r.view === 'requests') RequestsPaneLazy.preload();
  else if (r.view === 'calendar') CalendarPane.preload();
});

const notifyWarmAt: number[] = [];
/** Warm cold notification targets in the background while open so clicking the alert renders from memory. */
eventHooks.add((ev) => {
  if (ev.t !== 'notify' || !showsHere(ev)) return;
  if (!loaded.peek() || !connected.peek() || updateReady.peek()) return;
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('ahead') === '0') return;
  if (!connectionAllows()) return;
  if (ev.approvalChat) return void ApprovalChatPaneLazy.preload();
  if (ev.noticeId) return void NoticesPaneLazy.preload();
  if (ev.calendar) return void CalendarPane.preload();
  const targetId = ev.mailThreadId ?? ev.conversationId;
  if (!targetId || targetId.startsWith('ntg_')) return;
  if (timelines.size >= 40) return;
  const key = resolveConvTimelineKey(targetId);
  if (!key || timelines.has(key)) return;
  const now = Date.now();
  while (notifyWarmAt.length && now - notifyWarmAt[0]! >= 60_000) notifyWarmAt.shift();
  if (notifyWarmAt.length >= 6) return;
  notifyWarmAt.push(now);
  ConversationPane.preload();
  void loadTimeline(key, false, { glance: true });
});
function AddAccountLayer() {
  return addingAccount.value ? <AddAccountLazy onClose={closeAddAccount} /> : null;
}
function CallDockHost({ bar }: { bar: boolean }) {
  return activeCall.value || remoteCall.value ? <CallDockLazy bar={bar} /> : null;
}
function RingCardsHost() {
  return ringingCalls().length > 0 ? <RingCardsLazy /> : null;
}
function ForwardLayerHost() {
  return forwarding.value ? <ForwardLayerLazy /> : null;
}
function SendingLayerHost() {
  return sendPanel.value ? <SendingLayerLazy /> : null;
}

const renderApp = () => <AppInner />;

export function App() {
  return <AppErrorBoundary render={renderApp} />;
}
