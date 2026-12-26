/**
 * Non-inbox sidebars (`PeopleSidebar`, `SpaceSidebar`, `FolderSidebar`, `SpacesSidebar`), split out of `Sidebar.tsx`
 * so `Requests.tsx`, `requests.ts`, `Ringing.tsx` (`VoicePeople` / `CallAvatar`), and space-tree helpers stay out of
 * the startup chunk until navigated to or preloaded at idle.
 */
import type { ComponentChild } from 'preact';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { useMemo, useRef, useState } from 'preact/hooks';
import {
  channelUnread,
  communityOfSpace,
  convTitle,
  directsOf,
  effectiveLevel,
  folderConvs,
  folderLeaves,
  kindLabel,
  netName,
  parentFolder,
  people,
  placePref,
  railEntries,
  resolvedTopic,
  ruleIcon,
  shownThreads,
  spaceChildren,
  spaceUnread,
  sumUnread,
  threadWords,
  unreadOf,
  visibleConv,
  type RailEntry,
} from '../model.ts';
import { accountsRev, convRev, db, globalRulesRev, identitiesRev, placesRev, pref, route, setPrefs, spacesRev } from '../state.ts';
import { identityRev, personRev } from '../versions.ts';
import { arrangeDrop, arrangedFolderItems, arrangedPeople, arrangedRail, snapshot } from '../arrange.ts';
import { rowTrack } from '../clicks.ts';
import { openShelves, shelve, toggleShelf } from '../quiet.ts';
import { nameMatches, peopleFilters, type PeopleFilter } from '../requests.ts';
import { rowNets, rowNetTitle } from '../rownets.ts';
import { showCardsOnce } from '../stream.ts';
import { threadDialog } from '../threads.ts';
import { AccountChip, AccountDots, Avatar, Count, NetBadge, NetGlyph, SourceChip, variantIcon } from './bits.tsx';
import { CallMark, VoiceNowMark } from './CallMarks.tsx';
import { dragProps, dropClass } from './dnd.tsx';
import { Icon } from './icons.tsx';
import { memo } from './memo.ts';
import { Menuable, onMenu, openMenu, useMenu, type MenuEntry } from './menuState.tsx';
import { conversationMenuLazy as conversationMenu, folderMenuSpecLazy as folderMenuSpec, openPlaceMenuLazy as openPlaceMenu, personMenuLazy as personMenu, spaceMenuLazy as spaceMenu } from './menusLazy.ts';
import { useShown } from './more.tsx';
import { dropPlace, placeLabel } from './Organize.tsx';
import { convPresence } from './PresenceDot.tsx';
import { FolderIcon } from './Rail.tsx';
import { SortButton, SortIcon, useFlip } from './Reorganize.tsx';
import { linkAccounts, PeopleAccountPicker, PeopleLinks, usePeopleLinks } from './Requests.tsx';
import { VoicePeople } from './Ringing.tsx';
import { Ago, ConvRow, isCollapsed, NewMessageButton, preview, SectionHead, SIDEBAR_VIRTUAL_THRESHOLD, VirtualListWindow } from './Sidebar.tsx';
import { RowTyping } from './Typing.tsx';
import { scopedOpener, scopedTreeOpener, useNavigation } from './navigation.tsx';

const TREE_VIRTUAL_THRESHOLD = 80;

/** Opens Same person?: who may be one person on several accounts (same/SamePerson.tsx). */
function SameButton() {
  const nav = useNavigation();
  const on = route.value.view === 'people' && !!route.value.same;
  return (
    <button class={`icon-btn small side-same ${on ? 'on' : ''}`} data-track="same person" title="Same person? Accounts that may be one person" aria-label="Same person?" aria-pressed={on} onClick={() => nav.go(on ? { view: 'people' } : { view: 'people', same: true })}>
      <Icon name="merge" size={16} />
    </button>
  );
}

/** Opens the people graph: who shares which servers and groups (graph/GraphView.tsx). */
function GraphButton() {
  const nav = useNavigation();
  const on = route.value.view === 'people' && !!route.value.graph;
  return (
    <button class={`icon-btn small side-graph ${on ? 'on' : ''}`} data-track="people graph" title="Who shares what" aria-label="People graph" aria-pressed={on} onClick={() => nav.go(on ? { view: 'people' } : { view: 'people', graph: true })}>
      <Icon name="graph" size={16} />
    </button>
  );
}

// ------------------------------------------------------------------ people

/** `directs`: the person's direct conversations (directsOf), which change with each message where the person does not. */
const PersonRow = memo(function PersonRow({ person, directs, active, onClick }: { person: P.PersonView; directs: P.ConversationView[]; active: boolean; onClick: () => void }) {
  personRev(person.id).value;
  for (const id of person.identityIds) identityRev(id).value;
  for (const d of directs) {
    if (d.lastMessage?.authorId) identityRev(d.lastMessage.authorId).value;
    if (d.lastMessage?.text?.includes('<@')) identitiesRev.value;
  }
  accountsRev.value;
  spacesRev.value;
  globalRulesRev.value;
  for (const d of directs) convRev(d.id).value;
  const last = directs.reduce<P.ConversationView | null>((a, c) => (!a || (c.lastMessageAt ?? 0) > (a.lastMessageAt ?? 0) ? c : a), null);
  const u = sumUnread(directs);
  const { shown, more } = rowNets(directs);
  const ctx = useMenu((nav) => personMenu(person, undefined, nav));
  return (
    <button class={`row conv-row ${active ? 'active' : ''} ${u.unread ? 'unread' : ''}`} data-person={person.id} data-track={rowTrack('person', !!u.unread)} onClick={onClick} {...ctx}>
      <span class="row-avatar">
        <Avatar id={person.id} name={person.name} url={person.avatar} size={36} presence={{ person: person.id }} />
        <RowTyping convIds={directs.map((d) => d.id)} />
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">{person.name}</span>
          <CallMark convIds={directs.map((d) => d.id)} />
          <VoiceNowMark person={person.id} convIds={directs.map((d) => d.id)} />
          {/* One badge for each network, with how many chats: a badge for each chat left no room for the name (rownets.ts). */}
          <span class="row-nets counted">
            {shown.map((n) => (
              <span class="row-net" data-network={n.network} title={rowNetTitle(n, netName(n.network), n.accountIds.flatMap((id) => db.accounts.get(id)?.label ?? []))}>
                <NetBadge network={n.network} size={14} />
                <AccountDots network={n.network} accountIds={n.accountIds} size={6} />
                {n.chats > 1 && <span class="row-net-n">{n.chats}</span>}
              </span>
            ))}
            {more.length > 0 && (
              <span class="row-nets-more" title={more.map((n) => netName(n.network)).join(', ')}>
                +{more.length}
              </span>
            )}
          </span>
          <span class="row-time">
            <Ago ts={last?.lastMessageAt} />
          </span>
        </span>
        <span class="row-bottom">
          <span class="row-preview">
            {last && shown.length > 1 && <NetGlyph network={last.network} size={10} />}
            {last ? preview(last) : ''}
          </span>
          <Count n={u.badge} />
        </span>
      </span>
    </button>
  );
});

const LINK_SORTS: { id: 'recent' | 'az'; label: string }[] = [
  { id: 'recent', label: 'Last talked' },
  { id: 'az', label: 'A to Z' },
];

/** The order of a list of friends, contacts or follows: the same button as the Chats order, two choices, kept per device. */
function LinkSortButton() {
  const mode = pref('peopleLinkSort') ?? 'recent';
  const on = LINK_SORTS.find((m) => m.id === mode)!;
  const label = `Order: ${on.label}. Click to change`;
  return (
    <button
      class={`icon-btn small sort-btn side-sort ${mode !== 'recent' ? 'on' : ''}`}
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      data-track="order"
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openMenu(
          { x: r.left, y: r.bottom + 4 },
          {
            label: 'Order',
            track: 'people',
            head: <div class="cm-sheet-title">Order</div>,
            items: [
              { kind: 'label', label: 'Order by' },
              ...LINK_SORTS.map((m): MenuEntry => ({ label: m.label, radio: true, checked: m.id === mode, track: `order (${m.label})`, run: () => setPrefs({ peopleLinkSort: m.id }) })),
            ],
          },
          e.currentTarget,
        );
      }}
    >
      <SortIcon size={15} />
    </button>
  );
}

/** Narrows the list by name, here on the page. Esc empties it. */
function FindBox({ value, set, placeholder }: { value: string; set: (v: string) => void; placeholder: string }) {
  return (
    <label class="search people-find">
      <Icon name="search" size={15} />
      <input
        type="search"
        data-track="filter box"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        enterkeyhint="search"
        onInput={(e) => set((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => e.key === 'Escape' && value && (e.preventDefault(), e.stopPropagation(), set(''))}
      />
    </label>
  );
}

const FIND: Record<PeopleFilter, string> = { chats: 'Filter people', friend: 'Filter friends', contact: 'Filter contacts', following: 'Filter follows' };

export function PeopleSidebar({ activePerson }: { activePerson?: string }) {
  const nav = useNavigation();
  placesRev.value;
  // Friends, contacts and follows, where an account keeps such a list (docs/add.md "Relationships").
  const chips = peopleFilters(db.accounts.values());
  const filter = chips.find((f) => f.id === pref('peopleFilter'))?.id ?? 'chats';
  const relationship = filter === 'chats' ? null : filter;
  const links = usePeopleLinks(relationship);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const accounts = relationship && links.view ? linkAccounts(links.view) : [];
  const scoped = accountId && accounts.some((a) => a.id === accountId) ? accountId : null;
  const list = filter === 'chats' ? arrangedPeople(people()).filter((x) => !q.trim() || nameMatches(x.person.name, q)) : [];
  const virtualPeople = list.length > SIDEBAR_VIRTUAL_THRESHOLD;
  const [drawn, more] = useShown(virtualPeople ? 0 : list.length);
  const scroll = useRef<HTMLDivElement>(null);
  const peopleKeys = useMemo(() => (virtualPeople ? list.map((x) => x.person.id) : []), [virtualPeople, list]);
  const renderPerson = ({ person, directs }: (typeof list)[number]) => (
    <PersonRow key={person.id} person={person} directs={directs} active={person.id === activePerson} onClick={scopedOpener(nav, `people:${person.id}`, () => nav.go({ view: 'people', person: person.id }))} />
  );
  return (
    <div class="sidebar-inner" data-track-area="people">
      <header class="side-head">
        <h1>People<NewMessageButton /><GraphButton /><SameButton />{relationship ? <LinkSortButton /> : <SortButton scope="people" class="side-sort" />}</h1>
        {accounts.length > 1 && <PeopleAccountPicker accounts={accounts} current={scoped} pick={setAccountId} />}
      </header>
      {chips.length > 0 && (
        <div class="inbox-chips people-chips" role="radiogroup" aria-label="Show">
          {chips.map((f) => (
            <button class={`chip-btn ${filter === f.id ? 'on' : ''}`} role="radio" aria-checked={filter === f.id} data-filter={f.id} data-track={`chip (${f.id})`} onClick={() => setPrefs({ peopleFilter: f.id })}>
              {f.label}
            </button>
          ))}
        </div>
      )}
      <FindBox value={q} set={setQ} placeholder={FIND[filter]} />
      <div class="side-scroll" ref={scroll}>
        {relationship && <PeopleLinks relationship={relationship} links={links} accountId={scoped} dots={accounts.length > 1 && !scoped} q={q} sort={pref('peopleLinkSort') ?? 'recent'} active={activePerson} />}
        {filter === 'chats' && <SectionHead id="people-all" label="Direct messages" count={list.length} />}
        {!isCollapsed('people-all') &&
          (virtualPeople ? (
            <VirtualListWindow items={list} keys={peopleKeys} scrollerRef={scroll} estimateHeight={58} threshold={SIDEBAR_VIRTUAL_THRESHOLD} renderItem={renderPerson} />
          ) : (
            <>
              {list.slice(0, drawn).map(renderPerson)}
              {more}
            </>
          ))}
        {filter === 'chats' && q.trim() && !list.length && <p class="inbox-empty">Nobody here matches “{q.trim()}”.</p>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ space tree

/** A thread under its channel: drawn again only when it changes or is opened or left, not when another is. */
const ThreadRow = memo(function ThreadRow({ t, active, depth, onOpen }: { t: P.ConversationView; active: boolean; depth: number; onOpen: (c: P.ConversationView) => void }) {
  identitiesRev.value;
  accountsRev.value;
  spacesRev.value;
  globalRulesRev.value;
  convRev(t.id).value;
  if (t.parentId) convRev(t.parentId).value;
  const tu = unreadOf(t);
  const ctx = useMenu((nav) => conversationMenu(t, undefined, false, nav));
  return (
    <button class={`chan thread ${active ? 'active' : ''} ${tu.unread && !tu.muted ? 'unread' : ''}`} style={{ paddingLeft: `${26 + depth * 12}px` }} onClick={() => onOpen(t)} title={kindLabel(t)} {...ctx}>
      <span class="thread-elbow" />
      <span class="chan-name">{convTitle(t)}</span>
      {resolvedTopic(t) && (
        <span class="chan-resolved" title="Resolved">
          <Icon name="check" size={11} />
        </span>
      )}
      {tu.badge > 0 && <Count n={tu.badge} />}
    </button>
  );
});

/**
 * "N more": the channel opens on its thread cards for this visit (stream.ts showCardsOnce), though it opens on its
 * stream otherwise (a Zulip channel, a Matrix room); a channel with no cards (a Discord text channel) opens its thread
 * browser too.
 */
function moreThreads(c: P.ConversationView, onOpen: (c: P.ConversationView) => void) {
  onOpen(c);
  if (!showCardsOnce(c)) threadDialog.value = { kind: 'browse', convId: c.id, tab: 'active' };
}

/** The pref('collapsed') key of a channel whose threads are folded away, on this device. */
const foldKey = (id: string) => `chan:${id}`;

/** A channel's own line: its name, count and fold. Not drawn again when one of its threads is opened or left. */
const ChannelHead = memo(function ChannelHead({ c, folded, active, depth, onOpen, alsoIn, dots, unread, badge }: { c: P.ConversationView; folded?: boolean; active: boolean; depth: number; onOpen: (c: P.ConversationView) => void; alsoIn?: string[]; dots: boolean; unread: number; badge: number }) {
  identitiesRev.value;
  accountsRev.value;
  spacesRev.value;
  globalRulesRev.value;
  convRev(c.id).value;
  const muted = unreadOf(c).muted;
  const lvl = effectiveLevel(c);
  const ctx = useMenu((nav) => conversationMenu(c, undefined, false, nav));
  const threads = folded === undefined ? null : threadWords(c);
  return (
    <div class="chan-line">
      <button
        class={`chan ${active ? 'active' : ''} ${unread && !muted ? 'unread' : ''} ${muted ? 'muted' : ''}`}
        style={{ paddingLeft: `${10 + depth * 12}px` }}
        onClick={() => onOpen(c)}
        title={kindLabel(c)}
        {...ctx}
      >
        <Icon name={variantIcon(c.variant)} size={16} class="chan-icon" />
        <span class="chan-name">{convTitle(c)}</span>
        <CallMark convIds={[c.id]} />
        {alsoIn && alsoIn.length > 0 && (
          <span class="chan-also" title={`Also in ${alsoIn.join(', ')}`}>
            <Icon name="link" size={11} />
          </span>
        )}
        {muted && <Icon name={ruleIcon(lvl.level)} size={12} class="chan-muted" />}
        {dots && <AccountDots network={c.network} accountIds={c.vantages.map((v) => v.accountId)} size={6} />}
        {badge > 0 && <Count n={badge} />}
      </button>
      {threads && (
        <button
          class="chan-fold"
          aria-expanded={!folded}
          title={folded ? `Show ${threads.many}` : `Hide ${threads.many}`}
          aria-label={folded ? `Show ${threads.many}` : `Hide ${threads.many}`}
          data-track={`channel fold (${threads.many})`}
          onClick={() => setPrefs({ collapsed: { ...pref('collapsed'), [foldKey(c.id)]: !folded } })}
        >
          <Icon name={folded ? 'chevronRight' : 'chevronDown'} size={12} />
        </button>
      )}
    </div>
  );
});

function MoreThreadsRow({ c, more, depth, onOpen }: { c: P.ConversationView; more: number; depth: number; onOpen: (c: P.ConversationView) => void }) {
  const words = threadWords(c);
  return (
    <button class="chan thread chan-more" style={{ paddingLeft: `${26 + depth * 12}px` }} data-track={`more threads (${words.many})`} onClick={() => moreThreads(c, onOpen)}>
      <span class="thread-elbow" />
      <span class="chan-name">
        {more} more {more === 1 ? words.one : words.many}
      </span>
    </button>
  );
}

// redraws: all rendered data comes from props (`s`, `kind`, `depth`, `collapsed`, `badge`).
const TreeGroupHead = memo(function TreeGroupHead({ s, kind, depth, collapsed, badge }: { s: P.SpaceView; kind: 'section' | 'subspace'; depth: number; collapsed: boolean; badge: number }) {
  const key = `space:${s.id}`;
  return (
    <Menuable build={(nav) => spaceMenu(s, nav)}>
      {(ctx) => (
        <button class="tree-head" style={{ paddingLeft: `${6 + depth * 12}px` }} onClick={() => setPrefs({ collapsed: { ...pref('collapsed'), [key]: !collapsed } })} {...ctx}>
          <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={11} />
          {kind === 'subspace' && <NetGlyph network={s.network} size={11} />}
          <span>{kind === 'section' ? s.name.toUpperCase() : s.name}</span>
          {kind === 'subspace' && <span class="tree-tag">subspace</span>}
          {collapsed && <Count n={badge} />}
        </button>
      )}
    </Menuable>
  );
});

// redraws: threadWords reads only the channel's own kind and network, and the store replaces `c` when they change.
const ChannelRow = memo(function ChannelRow({ c, shownThreads, more = 0, folded, active, depth, onOpen, alsoIn, dots = true, unread = 0, badge = 0 }: { c: P.ConversationView; shownThreads: P.ConversationView[]; more?: number; folded?: boolean; active?: string; depth: number; onOpen: (c: P.ConversationView) => void; alsoIn?: string[]; dots?: boolean; unread?: number; badge?: number }) {
  return (
    <>
      <ChannelHead c={c} folded={folded} active={c.id === active} depth={depth} onOpen={onOpen} alsoIn={alsoIn} dots={dots} unread={unread} badge={badge} />
      {(c.variant === 'voice' || c.variant === 'stage') && <VoicePeople conversationId={c.id} names class="chan-voice" style={{ paddingLeft: `${36 + depth * 12}px` }} />}
      {/* Folded, the open thread still shows: where you are. */}
      {(folded ? shownThreads.filter((t) => t.id === active) : shownThreads).map((t) => (
        <ThreadRow key={t.id} t={t} active={t.id === active} depth={depth} onOpen={onOpen} />
      ))}
      {!folded && folded !== undefined && more > 0 && <MoreThreadsRow c={c} more={more} depth={depth} onOpen={onOpen} />}
    </>
  );
});

function SpaceTree({ spaceId, active, onOpen, depth = 0, seen = new Set<string>(), dots }: { spaceId: string; active?: string; onOpen: (c: P.ConversationView) => void; depth?: number; seen?: Set<string>; dots?: boolean }) {
  placesRev.value;
  identitiesRev.value;
  if (seen.has(spaceId)) return null;
  const nextSeen = new Set(seen).add(spaceId);
  const kids = spaceChildren(spaceId);
  // Seen through one account, the header's "via" already says which; a dot on every channel would repeat it.
  dots ??= (db.spaces.get(spaceId)?.accountIds.length ?? 0) > 1;
  const folds = pref('collapsed');
  return (
    <>
      {kids.map((k) => {
        if (k.kind === 'conversation') {
          const c = db.conversations.get(k.id)!;
          const also = c.spaceIds.filter((s) => s !== spaceId).map((s) => communityOfSpace(s)?.name ?? db.spaces.get(s)?.name ?? '');
          const { shown, more } = shownThreads(c, active);
          const has = shown.length > 0 || more > 0;
          const here = active === c.id || shown.some((t) => t.id === active);
          const u = channelUnread(c);
          return <ChannelRow key={c.id} c={c} shownThreads={shown} more={more} folded={has ? !!folds[foldKey(c.id)] : undefined} active={here ? active : undefined} depth={depth} onOpen={onOpen} alsoIn={also.filter(Boolean)} dots={dots} unread={u.unread} badge={u.badge} />;
        }
        const s = db.spaces.get(k.id)!;
        if (k.kind === 'section' && !spaceChildren(s.id).length) return null;
        const collapsed = !!folds[`space:${s.id}`];
        const u = spaceUnread(s.id);
        return (
          <div class={`tree-group ${k.kind}`}>
            <TreeGroupHead s={s} kind={k.kind} depth={depth} collapsed={collapsed} badge={u.badge} />
            {!collapsed && <SpaceTree spaceId={s.id} active={active} onOpen={onOpen} depth={k.kind === 'subspace' ? depth + 1 : depth} seen={nextSeen} dots={dots} />}
          </div>
        );
      })}
    </>
  );
}

function SpaceHeader({ space }: { space: P.SpaceView }) {
  const nav = useNavigation();
  const accounts = space.accountIds.map((id) => db.accounts.get(id)).filter((a): a is P.AccountView => !!a);
  const noun = NETWORK_META[space.network].spaceNoun;
  const ctx = useMenu((scope) => spaceMenu(space, scope));
  return (
    <header class="space-head" style={{ '--net': NETWORK_META[space.network].color } as any} {...ctx}>
      <div class="space-head-top">
        <Avatar id={space.id} name={space.name} url={space.icon} size={40} square />
        <div class="space-head-text">
          <h1 title={space.name}>{space.name}</h1>
          <span class="space-kind">
            <NetGlyph network={space.network} size={12} /> {netName(space.network)} {noun}
          </span>
        </div>
        <button class="icon-btn small space-about" title={`About this ${noun}`} aria-label={`About this ${noun}`} onClick={() => nav.openAbout('space', space.id)}>
          <Icon name="info" size={15} />
        </button>
      </div>
      {space.topic && <p class="space-topic">{space.topic}</p>}
      {space.frozen ? (
        <div class="space-accounts">
          <span class="space-frozen-pill">
            <Icon name="snowflake" size={11} /> Frozen archive · Read-only
          </span>
        </div>
      ) : (
        accounts.length > 0 && (
          <div class="space-accounts">
            <span class="muted-label">via</span>
            {accounts.map((a) => (
              <AccountChip account={a} small />
            ))}
          </div>
        )
      )}
    </header>
  );
}

type FlatTreeItem =
  | { kind: 'head'; key: string; space: P.SpaceView; groupKind: 'section' | 'subspace'; depth: number; inSubspace: boolean; collapsed: boolean; badge: number }
  | { kind: 'chan'; key: string; c: P.ConversationView; folded?: boolean; active: boolean; depth: number; inSubspace: boolean; alsoIn: string[]; dots: boolean; unread: number; badge: number }
  | { kind: 'voice'; key: string; convId: string; depth: number; inSubspace: boolean }
  | { kind: 'thread'; key: string; t: P.ConversationView; active: boolean; depth: number; inSubspace: boolean }
  | { kind: 'more'; key: string; c: P.ConversationView; more: number; depth: number; inSubspace: boolean };

/** Flatten a large space tree into single-element visible rows so SpaceSidebar can window-virtualize huge servers. */
function flattenSpaceTree(spaceId: string, active: string | undefined, folds: Record<string, boolean>, dots: boolean): FlatTreeItem[] {
  const out: FlatTreeItem[] = [];
  const walk = (sid: string, depth: number, inSubspace: boolean, seen: Set<string>) => {
    if (seen.has(sid)) return;
    const nextSeen = new Set(seen).add(sid);
    for (const k of spaceChildren(sid)) {
      if (k.kind === 'conversation') {
        const c = db.conversations.get(k.id)!;
        const also = c.spaceIds
          .filter((s) => s !== sid)
          .map((s) => communityOfSpace(s)?.name ?? db.spaces.get(s)?.name ?? '')
          .filter(Boolean);
        const { shown, more } = shownThreads(c, active);
        const has = shown.length > 0 || more > 0;
        const folded = has ? !!folds[foldKey(c.id)] : undefined;
        const u = channelUnread(c);
        out.push({ kind: 'chan', key: `c:${c.id}`, c, folded, active: c.id === active, depth, inSubspace, alsoIn: also, dots, unread: u.unread, badge: u.badge });
        if (c.variant === 'voice' || c.variant === 'stage') out.push({ kind: 'voice', key: `v:${c.id}`, convId: c.id, depth, inSubspace });
        const threads = folded ? shown.filter((t) => t.id === active) : shown;
        for (const t of threads) out.push({ kind: 'thread', key: `t:${t.id}`, t, active: t.id === active, depth, inSubspace });
        if (!folded && folded !== undefined && more > 0) out.push({ kind: 'more', key: `m:${c.id}`, c, more, depth, inSubspace });
        continue;
      }
      const s = db.spaces.get(k.id)!;
      if (k.kind === 'section' && !spaceChildren(s.id).length) continue;
      const collapsed = !!folds[`space:${s.id}`];
      const u = spaceUnread(s.id);
      out.push({ kind: 'head', key: `s:${s.id}`, space: s, groupKind: k.kind, depth, inSubspace, collapsed, badge: u.badge });
      if (!collapsed) walk(s.id, k.kind === 'subspace' ? depth + 1 : depth, inSubspace || k.kind === 'subspace', nextSeen);
    }
  };
  walk(spaceId, 0, false, new Set());
  return out;
}

export function SpaceSidebar({ spaceId, activeConv }: { spaceId: string; activeConv?: string }) {
  const nav = useNavigation();
  placesRev.value;
  identitiesRev.value;
  const space = db.spaces.get(spaceId);
  const scroll = useRef<HTMLDivElement>(null);
  if (!space) return <div class="sidebar-inner" />;
  const open = scopedTreeOpener(nav, `space:${spaceId}`, (c) => nav.go({ view: 'space', space: spaceId, conv: c.id }));
  const folds = pref('collapsed');
  const dots = space.accountIds.length > 1;
  const flat = flattenSpaceTree(spaceId, activeConv, folds, dots);
  const virtualTree = flat.length > TREE_VIRTUAL_THRESHOLD;
  const treeKeys = virtualTree ? flat.map((it) => it.key) : [];
  const renderFlat = (it: FlatTreeItem): ComponentChild => {
    const wrap = (node: ComponentChild, key: string, inSub: boolean) =>
      inSub ? (
        <div key={key} class="tree-group subspace">
          {node}
        </div>
      ) : (
        node
      );
    if (it.kind === 'head') {
      return (
        <div key={it.key} class={`tree-group ${it.groupKind}`}>
          <TreeGroupHead s={it.space} kind={it.groupKind} depth={it.depth} collapsed={it.collapsed} badge={it.badge} />
        </div>
      );
    }
    if (it.kind === 'chan')
      return wrap(
        <ChannelHead key={it.key} c={it.c} folded={it.folded} active={it.active} depth={it.depth} onOpen={open} alsoIn={it.alsoIn} dots={it.dots} unread={it.unread} badge={it.badge} />,
        it.key,
        it.inSubspace,
      );
    if (it.kind === 'voice') return wrap(<VoicePeople key={it.key} conversationId={it.convId} names class="chan-voice" style={{ paddingLeft: `${36 + it.depth * 12}px` }} />, it.key, it.inSubspace);
    if (it.kind === 'thread') return wrap(<ThreadRow key={it.key} t={it.t} active={it.active} depth={it.depth} onOpen={open} />, it.key, it.inSubspace);
    return wrap(<MoreThreadsRow key={it.key} c={it.c} more={it.more} depth={it.depth} onOpen={open} />, it.key, it.inSubspace);
  };
  return (
    <div class="sidebar-inner">
      <SpaceHeader space={space} />
      <div class="side-scroll tree" ref={scroll}>
        {virtualTree ? (
          <VirtualListWindow items={flat} keys={treeKeys} scrollerRef={scroll} estimateHeight={34} threshold={TREE_VIRTUAL_THRESHOLD} renderItem={renderFlat} />
        ) : (
          <SpaceTree spaceId={spaceId} active={activeConv} onOpen={open} />
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ folders

export function FolderSidebar({ folderId, activeConv, activePerson }: { folderId: string; activeConv?: string; activePerson?: string }) {
  const nav = useNavigation();
  placesRev.value;
  const found = db.folders.find((x) => x.id === folderId);
  if (!found) return <div class="sidebar-inner" />;
  const f = found;
  const nets = new Set<string>();
  const outer = parentFolder(f.id);
  for (const it of folderLeaves(f)) {
    if (it.kind === 'space') nets.add(db.spaces.get(it.id)?.network ?? '');
    if (it.kind === 'conversation') nets.add(db.conversations.get(it.id)?.network ?? '');
    if (it.kind === 'person') directsOf(it.id).forEach((d) => nets.add(d.network));
  }
  nets.delete('');
  const open = scopedTreeOpener(nav, `folder:${f.id}`, (c: P.ConversationView) => nav.go({ view: 'folder', folder: f.id, conv: c.id }));
  return (
    <div class="sidebar-inner">
      <header class="side-head folder-head" style={{ '--folder': f.color ?? '#8b93a7' } as any} onContextMenu={onMenu(() => folderMenuSpec(f.id), nav)}>
        <h1>
          <span class="folder-head-icon">{f.icon ?? <Icon name="folder" />}</span>
          {f.name}
        </h1>
        <span class="side-sub">
          {outer ? (
            <>
              In{' '}
              <button class="link-btn" onClick={() => nav.go({ view: 'folder', folder: outer.id })}>
                {outer.name}
              </button>
              {' · '}
            </>
          ) : (
            'Folder '
          )}
          across {[...nets].map((n) => netName(n as P.Network)).join(', ')}
        </span>
      </header>
      <div class="side-scroll tree">
        {(() => {
          const all = arrangedFolderItems(f);
          const { shown, quiet, frozen } = shelve(all, (it) => `${it.kind}:${it.id}`);
          const list = `folder:${f.id}`;
          const on = openShelves.value.has(list);
          const fList = `frozen:${list}`;
          const fOn = openShelves.value.has(fList);
          return (
            <>
              {shown.map(row)}
              {on && quiet.map(row)}
              {quiet.length > 0 && <ShelfRow list={list} n={quiet.length} open={on} />}
              {fOn && frozen.map(row)}
              {frozen.length > 0 && <ShelfRow list={fList} n={frozen.length} open={fOn} frozen />}
            </>
          );
        })()}
      </div>
    </div>
  );

  function row(it: P.FolderView['items'][number]) {
    if (it.kind === 'folder') {
      const c = db.folders.find((x) => x.id === it.id);
      if (!c) return null;
      const u = sumUnread(folderConvs(c));
      const n = folderLeaves(c).length;
      return (
        <button key={`folder:${c.id}`} class="row conv-row place-row" onClick={scopedOpener(nav, `folder:${c.id}`, () => nav.go({ view: 'folder', folder: c.id }))} onContextMenu={onMenu(() => folderMenuSpec(c.id), nav)}>
          <span class="row-avatar">
            {c.icon ? (
              <span class="folder-row-icon" style={{ '--folder': c.color ?? '#8b93a7' } as any}>
                {c.icon}
              </span>
            ) : (
              <FolderIcon folder={c} small />
            )}
          </span>
          <span class="row-main">
            <span class="row-top">
              <span class="row-title">{c.name}</span>
            </span>
            <span class="row-bottom">
              <span class="row-preview">Folder · {n} {n === 1 ? 'place' : 'places'}</span>
              <Count n={u.badge} />
            </span>
          </span>
        </button>
      );
    }
    if (it.kind === 'space') {
      const s = db.spaces.get(it.id);
      if (!s) return null;
      const key = `folder:${f.id}:${s.id}`;
      const collapsed = isCollapsed(key);
      const u = spaceUnread(s.id);
      return (
        <div key={`space:${s.id}`} class="folder-space">
          <button class="folder-space-head" onClick={() => setPrefs({ collapsed: { ...pref('collapsed'), [key]: !collapsed } })} onContextMenu={onMenu((scope) => spaceMenu(s, scope), nav)}>
            <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
            <Avatar id={s.id} name={s.name} url={s.icon} size={22} square network={s.network} />
            <span class="folder-space-name">{s.name}</span>
            <SourceChip network={s.network} accountIds={s.accountIds} />
            {collapsed && <Count n={u.badge} />}
          </button>
          {!collapsed && <SpaceTree spaceId={s.id} active={activeConv} onOpen={open} depth={1} />}
        </div>
      );
    }
    if (it.kind === 'person') {
      const p = db.persons.get(it.id);
      return p ? <PersonRow key={`person:${p.id}`} person={p} directs={directsOf(p.id)} active={p.id === activePerson} onClick={scopedOpener(nav, `folder:${f.id}:p:${p.id}`, () => nav.go({ view: 'folder', folder: f.id, person: p.id }))} /> : null;
    }
    const c = db.conversations.get(it.id);
    return c && visibleConv(c) ? <ConvRow key={`conv:${c.id}`} c={c} active={c.id === activeConv} onClick={scopedOpener(nav, `folder:${f.id}:c:${c.id}`, () => nav.go({ view: 'folder', folder: f.id, conv: c.id }))} /> : null;
  }
}

/** A list's quiet or frozen servers, closed: one row with their count (quiet.ts). */
function ShelfRow({ list, n, open, frozen }: { list: string; n: number; open: boolean; frozen?: boolean }) {
  return (
    <button
      class={`row shelf-row ${frozen ? 'frozen' : ''}`}
      aria-expanded={open}
      onClick={() => toggleShelf(list)}
      title={frozen ? 'Read-only archives of places you left' : 'Never opened here and nothing new in 6 months'}
    >
      <Icon name={open ? 'chevronUp' : frozen ? 'snowflake' : 'chevronDown'} size={14} />
      <span>{open ? (frozen ? 'Hide frozen archives' : 'Put quiet servers away') : frozen ? `${n} frozen ${n === 1 ? 'archive' : 'archives'}` : `${n} quiet ${n === 1 ? 'server' : 'servers'}`}</span>
    </button>
  );
}

// ------------------------------------------------------------------ all communities (mobile tab)

const spacesDrop = arrangeDrop(dropPlace);
function SpacesEntry({ entry: e, hidden }: { entry: RailEntry; hidden?: boolean }) {
  const nav = useNavigation();
  placesRev.value;
  identitiesRev.value;
  const label = placeLabel(e.key);
  const folderId = e.kind === 'folder' ? e.folder.id : undefined;
  const props = dragProps({
    key: e.key,
    label,
    group: 'spaces',
    accepts: !hidden,
    onDrop: hidden ? undefined : spacesDrop,
    onMenu: (x, y) => openPlaceMenu(e.key, label, x, y, undefined, nav),
  });
  const pinned = placePref(e.kind, e.key.slice(e.key.indexOf(':') + 1)).pinned;
  const icon =
    e.kind === 'folder' ? (
      e.folder.icon ? (
        <span class="folder-row-icon" style={{ '--folder': e.folder.color ?? '#8b93a7' } as any}>
          {e.folder.icon}
        </span>
      ) : (
        <FolderIcon folder={e.folder} small />
      )
    ) : e.kind === 'space' ? (
      <Avatar id={e.space.id} name={e.space.name} url={e.space.icon} size={36} square network={e.space.network} accountIds={e.space.accountIds} />
    ) : (
      <Avatar id={e.conv.id} name={label} url={e.conv.avatar} size={36} square network={e.conv.network} presence={convPresence(e.conv)} />
    );
  const u = e.kind === 'folder' ? sumUnread(folderConvs(e.folder)) : e.kind === 'space' ? spaceUnread(e.space.id) : unreadOf(e.conv);
  const sub =
    e.kind === 'folder'
      ? `Folder · ${folderLeaves(e.folder).length} ${folderLeaves(e.folder).length === 1 ? 'place' : 'places'}`
      : e.kind === 'space'
        ? `${netName(e.space.network)} ${NETWORK_META[e.space.network].spaceNoun}${e.space.frozen ? ' · Frozen' : ''}`
        : `${kindLabel(e.conv)}${e.conv.frozen ? ' · Frozen' : ''}`;
  return (
    <button
      class={`row conv-row place-row ${dropClass(e.key)}`}
      {...props}
      onClick={() => (folderId ? nav.go({ view: 'folder', folder: folderId }) : e.kind === 'space' ? nav.go({ view: 'space', space: e.space.id }) : e.kind === 'conversation' ? nav.go({ view: 'inbox', conv: e.conv.id }) : undefined)}
    >
      <span class="row-avatar">{icon}</span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            {label}
            {pinned && <Icon name="star" size={11} class="row-star" />}
          </span>
        </span>
        <span class="row-bottom">
          <span class="row-preview">{sub}</span>
          <Count n={u.badge} />
        </span>
      </span>
    </button>
  );
}

export function SpacesSidebar() {
  const nav = useNavigation();
  placesRev.value;
  const hidden = railEntries('hidden');
  const scroll = useRef<HTMLDivElement>(null);
  useFlip(scroll, snapshot.value.v);
  return (
    <div class="sidebar-inner">
      <header class="side-head">
        <h1>Spaces<SortButton scope="rail" class="side-sort" /></h1>
        <span class="side-sub">Hold and drag to arrange, tap and hold for more</span>
      </header>
      <div class="side-scroll" ref={scroll}>
        <button class="row conv-row" onClick={() => nav.go({ view: 'directory' })}>
          <span class="row-avatar">
            <span class="folder-row-icon">
              <Icon name="grid" />
            </span>
          </span>
          <span class="row-main">
            <span class="row-top">
              <span class="row-title">All communities and groups</span>
            </span>
            <span class="row-bottom">
              <span class="row-preview">Browse, sort and categorise</span>
            </span>
          </span>
        </button>
        {(() => {
          const { shown, quiet, frozen } = shelve(arrangedRail(), (e) => e.key);
          const on = openShelves.value.has('rail');
          const fOn = openShelves.value.has('frozen:rail');
          return (
            <>
              {shown.map((e) => (
                <SpacesEntry entry={e} />
              ))}
              {on && quiet.map((e) => <SpacesEntry entry={e} />)}
              {quiet.length > 0 && <ShelfRow list="rail" n={quiet.length} open={on} />}
              {fOn && frozen.map((e) => <SpacesEntry entry={e} />)}
              {frozen.length > 0 && <ShelfRow list="frozen:rail" n={frozen.length} open={fOn} frozen />}
            </>
          );
        })()}
        {hidden.length > 0 && <SectionHead id="spaces-h" label="Hidden" count={hidden.length} />}
        {!isCollapsed('spaces-h') && hidden.map((e) => <SpacesEntry entry={e} hidden />)}
      </div>
    </div>
  );
}
