import { startRetention } from '../history.ts';
import type * as P from '@dither-chat/protocol';
import { Fragment } from 'preact';
import { convTitle, directsOf, people, visibleConv } from '../model/conversation.ts';
import { netName } from '../model/identity.ts';
import { accountsNeedingYou, inboxBadge } from '../model/inbox.ts';
import { folderConvs, folderLeaves, placePref, type RailEntry } from '../model/places.ts';
import { spaceUnread, sumUnread, unreadOf } from '../model/unread.ts';
import { db, everLinked, go, identitiesRev, markAllRead, patchPlaces, placesRev, pref, route, type Route } from '../state.ts';
import { memo } from './memo.ts';
import { applyUpdate, updateReady, updateUi } from '../pwa.ts';
import { formatSwitchEta } from '../update.ts';
import { connectionAllows, schedulePreload } from '../link.ts';
import { preloadMail } from './mail/lazy.tsx';
import { preloadFeed } from './feed/lazy.tsx';
import { calendarLink, calendarOn } from '../plans.ts';
import { AccountDots, Avatar, Count, dotsLook, NetBadge } from './bits.tsx';
import { dragProps, dropClass } from './dnd.tsx';
import { DitherMark, Icon } from './icons.tsx';
import { dropPlace, placeLabel } from './placeDrop.ts';
import { accountsMenuLazy as accountsMenu, openPlaceMenuLazy as openPlaceMenu } from './menusLazy.ts';
import { groups, openMenu, useMenu, type MenuResult, type MenuSpec } from './menuState.tsx';
import { useEffect, useRef } from 'preact/hooks';
import { NETWORK_META, POST_NETWORKS } from '@dither-chat/protocol';
import { tipProps } from './Tooltip.tsx';
import { placeKeys } from './PlaceKeys.tsx';
import { arrangeDrop, arrangedFolderItems, arrangedRail, snapshot, sortOf, SORT_LABELS } from '../arrange.ts';
import { OrganizeView, SortIcon, sortEntries, startOrganize, useFlip } from './Reorganize.tsx';
import { startInbox } from '../inbox.ts';
import { useShown } from './more.tsx';
import { whenIdle } from '../slices.ts';
import { openShelves, shelve, toggleShelf } from '../quiet.ts';
import { LinkOrb, linkUi, toggleOfflinePop, toggleUpdatePop, updateNotice, UpdateOrb, updateSwitching } from './Offline.tsx';
import { useScrollFade } from './scrollFade.ts';

/** `track`: its key for button counts (clicks.ts), never the title, which may be a name. */
function RailItem({ active, unread, badge, title, sub, keys, onClick, children, dnd, menu, class: cls, track }: { active: boolean; unread?: boolean; badge?: number; title: string; sub?: string; keys?: string; onClick: (e: { currentTarget: HTMLElement }) => void; children: any; dnd?: Record<string, unknown>; menu?: () => MenuResult; class?: string; track: string }) {
  const ctx = useMenu(menu ?? (() => null));
  const mode = pref('unreadBadges') ?? 'dots';
  return (
    <div class={`rail-item ${active ? 'active' : ''} ${cls ?? ''}`} {...dnd}>
      <span class={`rail-pill ${active ? 'active' : (unread || !!badge) && mode !== 'off' ? 'unread' : ''}`} />
      <button class="rail-btn" data-track={track} {...tipProps(title, sub, undefined, keys)} onClick={onClick} {...(menu ? ctx : {})}>
        {children}
      </button>
      {!!badge && mode === 'counts' && (
        <span class="rail-count">
          <Count n={badge} />
        </span>
      )}
    </div>
  );
}

function SpaceIcon({ space }: { space: P.SpaceView }) {
  return (
    <span class="space-icon">
      <Avatar id={space.id} name={space.name} url={space.icon} size={44} square />
      <NetBadge network={space.network} size={18} class="space-net" />
      {space.frozen ? (
        <span class="space-frozen-badge" aria-hidden="true">
          <Icon name="snowflake" size={10} />
        </span>
      ) : (
        <span class="space-accs">
          <AccountDots network={space.network} accountIds={space.accountIds} size={9} />
        </span>
      )}
    </span>
  );
}

/** A folder's first places in a 2×2 grid; `small` is the one beside a list row (Sidebar.tsx). */
export function FolderIcon({ folder, small }: { folder: P.FolderView; small?: boolean }) {
  placesRev.value;
  // A folder of folders shows its folders' first places; its own come after.
  const minis = folderLeaves(folder).slice(0, 4).map((it) => {
    if (it.kind === 'space') {
      const s = db.spaces.get(it.id);
      return s ? { id: s.id, name: s.name, url: s.icon, net: s.network } : null;
    }
    if (it.kind === 'person') {
      const p = db.persons.get(it.id);
      return p ? { id: p.id, name: p.name, url: p.avatar, net: null } : null;
    }
    const c = db.conversations.get(it.id);
    return c ? { id: c.id, name: c.name ?? '?', url: c.avatar, net: c.network } : null;
  });
  const nested = folder.items.some((it) => it.kind === 'folder');
  return (
    <span class={`folder-icon ${nested ? 'nested' : ''} ${small ? 'small' : ''}`} style={{ '--folder': folder.color ?? '#8b93a7' } as any}>
      <span class="folder-grid">
        {minis.map((m) =>
          m ? (
            <span class="folder-mini">
              <Avatar id={m.id} name={m.name} url={m.url} size={18} square />
            </span>
          ) : (
            <span class="folder-mini" />
          ),
        )}
      </span>
    </span>
  );
}

const mentions = (n: number) => (n ? `${n} unread ${n === 1 ? 'mention' : 'mentions'}` : '');

/** What a folder holds, as Discord's tooltip lists it. */
function folderNames(f: P.FolderView): string {
  const names = f.items
    .map((it) => (it.kind === 'folder' ? db.folders.find((x) => x.id === it.id)?.name : it.kind === 'space' ? db.spaces.get(it.id)?.name : it.kind === 'person' ? db.persons.get(it.id)?.name : db.conversations.get(it.id)?.name))
    .filter(Boolean) as string[];
  return names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ');
}

const entryId = (e: RailEntry) => e.key.slice(e.key.indexOf(':') + 1);

const railDrop = arrangeDrop(dropPlace);
/** `label`: the place's name as the row shows it, from its props, so a memo() row never reads the store for it. */
function dnd(key: string, label: string, folder?: string, accepts = false) {
  return { ...dragProps({ key, label, group: 'rail', folder, accepts, onDrop: railDrop, onMenu: (x, y) => openPlaceMenu(key, placeLabel(key), x, y, folder) }) };
}

/**
 * The rail's places are drawn again only when what they show changes (memo.ts): their parent works out whether each is
 * the open one, its counts, a chat's name and a server's account dots (`dots`, which AccountDots reads), so going
 * somewhere draws the place you left and the one you opened, and a setting or a status draws none.
 */
const RailSpace = memo(function RailSpace({ space: s, active, unread, badge, folder, quiet }: { space: P.SpaceView; active: boolean; unread: boolean; badge: number; folder?: string; quiet?: boolean; dots: string }) {
  const key = `space:${s.id}`;
  return (
    <RailItem
      active={active}
      unread={unread}
      badge={badge}
      title={s.name}
      sub={[`${netName(s.network)} ${NETWORK_META[s.network].spaceNoun}`, s.frozen ? 'Frozen archive (read-only)' : mentions(badge)].filter(Boolean).join(' · ')}
      onClick={() => go({ view: 'space', space: s.id })}
      track={folder ? 'community (in a folder)' : 'community'}
      dnd={dnd(key, s.name, folder, !folder)}
      class={`${dropClass(key, folder)} ${quiet ? 'quiet' : ''} ${s.frozen ? 'frozen' : ''}`}
    >
      <SpaceIcon space={s} />
    </RailItem>
  );
});

const RailConv = memo(function RailConv({ conv: c, title, active, unread, badge, folder }: { conv: P.ConversationView; title: string; active: boolean; unread: boolean; badge: number; folder?: string }) {
  const key = `conversation:${c.id}`;
  return (
    <RailItem
      active={active}
      unread={unread}
      badge={badge}
      title={title}
      sub={[`${netName(c.network)} ${c.shape === 'group' ? 'group' : c.shape}`, c.frozen ? 'Frozen archive (read-only)' : mentions(badge)].filter(Boolean).join(' · ')}
      onClick={() => go(folder ? { view: 'folder', folder, conv: c.id } : { view: 'inbox', conv: c.id })}
      track={folder ? 'chat (in a folder)' : 'chat'}
      dnd={dnd(key, title, folder, !folder)}
      class={`${dropClass(key, folder)} ${c.frozen ? 'frozen' : ''}`}
    >
      <span class="space-icon">
        <Avatar id={c.id} name={title} url={c.avatar} size={44} square />
        <NetBadge network={c.network} size={18} class="space-net" />
        {c.frozen && (
          <span class="space-frozen-badge" aria-hidden="true">
            <Icon name="snowflake" size={10} />
          </span>
        )}
      </span>
    </RailItem>
  );
});

const RailPerson = memo(function RailPerson({ person: p, active, unread, badge, folder }: { person: P.PersonView; active: boolean; unread: boolean; badge: number; folder: string }) {
  const key = `person:${p.id}`;
  return (
    <RailItem active={active} unread={unread} badge={badge} title={p.name} track="person (in a folder)" onClick={() => go({ view: 'folder', folder, person: p.id })} dnd={dnd(key, p.name, folder)} class={dropClass(key, folder)}>
      <Avatar id={p.id} name={p.name} url={p.avatar} size={44} />
    </RailItem>
  );
});

const spaceEntry = (s: P.SpaceView, r: Route, folder?: string, quiet?: boolean) => {
  const u = spaceUnread(s.id);
  return <RailSpace key={s.id} space={s} active={r.view === 'space' && r.space === s.id} unread={u.unread > 0} badge={u.badge} folder={folder} quiet={quiet} dots={dotsLook(s.network, s.accountIds)} />;
};
const convEntry = (c: P.ConversationView, r: Route, folder?: string) => {
  const u = unreadOf(c);
  return <RailConv key={c.id} conv={c} title={convTitle(c)} active={'conv' in r && r.conv === c.id} unread={u.unread > 0} badge={u.badge} folder={folder} />;
};

/** A top-level place of the rail; a function, not a component, so only the place itself is drawn again. */
function entryView(e: RailEntry, r: Route) {
  if (e.kind === 'space') return spaceEntry(e.space, r);
  if (e.kind === 'conversation') return convEntry(e.conv, r);
  return <RailFolder folder={e.folder} route={r} />;
}

/** Whether the open route is somewhere in the folder, or in a folder inside it. */
function routeIn(f: P.FolderView, r: Route): boolean {
  if (r.view === 'folder' && r.folder === f.id) return true;
  return f.items.some((it) => {
    if (it.kind === 'folder') {
      const c = db.folders.find((x) => x.id === it.id);
      return !!c && routeIn(c, r);
    }
    return it.kind === 'space' ? r.view === 'space' && r.space === it.id : it.kind === 'conversation' && 'conv' in r && r.conv === it.id;
  });
}

/** A folder in the rail; `parent` when it sits inside another folder (one level). */
function RailFolder({ folder: f, route: r, parent }: { folder: P.FolderView; route: Route; parent?: string }) {
  // It reads the shelf's signal, so signals would skip it when its props stay the same: it follows `placesRev` itself.
  placesRev.value;
  identitiesRev.value;
  const u = sumUnread(folderConvs(f));
  const open = placePref('folder', f.id).open;
  // A closed folder stands in for what is open inside it, as Discord's does.
  const inside = routeIn(f, r);
  const key = `folder:${f.id}`;
  const items = open ? arrangedFolderItems(f) : [];
  const { shown, quiet, frozen, dim } = shelve(items, (it) => `${it.kind}:${it.id}`);
  const shelfOpen = openShelves.value.has(key);
  const frozenKey = `frozen:${key}`;
  const frozenOpen = openShelves.value.has(frozenKey) || frozen.some((it) => (it.kind === 'space' ? r.view === 'space' && r.space === it.id : it.kind === 'conversation' && 'conv' in r && r.conv === it.id));
  const item = (it: P.FolderView['items'][number]) => {
    if (it.kind === 'folder') {
      const c = db.folders.find((x) => x.id === it.id);
      return c ? <RailFolder key={c.id} folder={c} route={r} parent={f.id} /> : null;
    }
    if (it.kind === 'person') {
      const p = db.persons.get(it.id);
      if (!p) return null;
      const u = sumUnread(directsOf(p.id));
      return <RailPerson key={p.id} person={p} active={r.view === 'folder' && r.person === p.id} unread={u.unread > 0} badge={u.badge} folder={f.id} />;
    }
    if (it.kind === 'space') {
      const s = db.spaces.get(it.id);
      return s ? spaceEntry(s, r, f.id, dim.has(it)) : null;
    }
    const c = db.conversations.get(it.id);
    return c ? convEntry(c, r, f.id) : null;
  };
  return (
    <div class={`rail-folder ${open ? 'open' : ''} ${parent ? 'inner' : ''}`} style={{ '--folder': f.color ?? '#8b93a7' } as any}>
      <RailItem
        active={inside && !open}
        unread={!open && u.unread > 0}
        badge={open ? 0 : u.badge}
        title={f.name}
        sub={folderNames(f)}
        onClick={() => patchPlaces([{ kind: 'folder', id: f.id, open: !open }])}
        track={open ? (parent ? 'folder in a folder (close)' : 'folder (close)') : parent ? 'folder in a folder (open)' : 'folder (open)'}
        dnd={dnd(key, f.name, parent, true)}
        class={dropClass(key, parent)}
      >
        {open ? (
          <span class="folder-open-icon">{f.icon ? <span class="folder-open-emoji">{f.icon}</span> : <Icon name="folder" size={20} />}</span>
        ) : (
          <FolderIcon folder={f} />
        )}
      </RailItem>
      {shown.map(item)}
      {quiet.length > 0 && shelfOpen && quiet.map(item)}
      {quiet.length > 0 && <QuietShelf list={key} n={quiet.length} open={shelfOpen} />}
      {frozen.length > 0 && frozenOpen && frozen.map(item)}
      {frozen.length > 0 && <FrozenShelf list={frozenKey} n={frozen.length} open={frozenOpen} />}
    </div>
  );
}

/** The quiet servers of a list, closed: their count; a click lays them out (quiet.ts). */
function QuietShelf({ list, n, open }: { list: string; n: number; open: boolean }) {
  return (
    <RailItem
      class="rail-shelf"
      active={false}
      title={open ? 'Put quiet servers away' : `${n} quiet ${n === 1 ? 'server' : 'servers'}`}
      sub="Never opened here and nothing new in 6 months. Turn the shelf off in the order menu."
      track={open ? 'quiet shelf (close)' : 'quiet shelf (open)'}
      onClick={() => toggleShelf(list)}
    >
      <span class="rail-shelf-face">{open ? <Icon name="chevronUp" size={16} /> : <><Icon name="moon" size={12} />{n}</>}</span>
    </RailItem>
  );
}

/** Frozen archives of a list, collapsed behind a ❄ N pill until opened. */
function FrozenShelf({ list, n, open }: { list: string; n: number; open: boolean }) {
  return (
    <RailItem
      class="rail-shelf frozen"
      active={false}
      title={open ? 'Hide frozen archives' : `${n} frozen ${n === 1 ? 'archive' : 'archives'}`}
      sub="Read-only servers you left. Click to browse stored messages or rejoin."
      track={open ? 'frozen shelf (close)' : 'frozen shelf (open)'}
      onClick={() => toggleShelf(list)}
    >
      <span class="rail-shelf-face">{open ? <Icon name="chevronUp" size={16} /> : <><Icon name="snowflake" size={12} />{n}</>}</span>
    </RailItem>
  );
}

/** Discord's home button has no menu; this inbox spans every account, so reading all of it is worth one. */
export function inboxMenu(): MenuSpec {
  const all = [...db.conversations.values()].filter(visibleConv);
  const u = updateUi.peek();
  const eta = formatSwitchEta(u.usualMs);
  return {
    label: 'Inbox',
    track: 'inbox menu',
    items: groups(
      u.phase === 'ready'
        ? [{ label: eta ? `Switch to new version (${eta})` : 'Switch to new version', icon: 'refresh', track: 'inbox menu: switch version', run: applyUpdate }]
        : [],
      [
        { label: 'Mark Everything As Read', icon: 'check', hint: 'R', track: 'mark everything read', disabled: !sumUnread(all).unread, run: () => markAllRead(all, 'all your accounts') },
        { label: 'How It Sorts', icon: 'sparkles', hint: 'H', track: 'how it sorts', run: () => go({ view: 'model' }) },
      ],
    ),
  };
}

/**
 * Mail's chunk (its bodies, compose and lists; docs/mail.md "Mail as chats") loads once the app has been up a while and
 * is idle, so the first mail opened in a chat draws at once instead of fetching, parsing and drawing in one go
 * (docs/perf.md).
 */
function useMailChunk() {
  useEffect(() => {
    let cancelIdle = () => {};
    let stop = () => {};
    let disposed = false;
    const may = () => !disposed && !updateReady.value && db.mail.access.state !== 'off';
    const arm = () => {
      stop();
      stop = schedulePreload(
        () => {
          cancelIdle();
          cancelIdle = whenIdle(() => {
            if (!may()) return;
            if (!connectionAllows()) {
              arm();
              return;
            }
            void preloadMail().catch(() => {});
          }, 3000);
        },
        3000,
        may,
      );
    };
    arm();
    return () => {
      disposed = true;
      stop();
      cancelIdle();
    };
  }, []);
}

/**
 * The Feed (docs/feed.md "The Feed page"), once an account has posts (X, Mastodon, Reddit, Lemmy, Substack, Bluesky, LessWrong): a dot while someone answered, quoted or
 * mentioned you there and you have not looked; never for likes or follows.
 */
function RailFeed({ active }: { active: boolean }) {
  placesRev.value;
  const feeds = [...db.conversations.values()].filter((c) => c.variant === 'feed');
  if (!feeds.length && ![...db.accounts.values()].some((a) => POST_NETWORKS.includes(a.network))) return null;
  const said = feeds.reduce((n, c) => n + c.vantages.reduce((m, v) => m + (v.mentions ?? 0), 0), 0);
  const sub = said ? `${said} ${said === 1 ? 'answer' : 'answers'} to your posts` : 'Posts from your networks, and what came of yours';
  return (
    <RailItem class="rail-tab" active={active} unread={said > 0} title="Feed" track="feed" keys={placeKeys('feed')} sub={sub} onClick={() => go({ view: 'feed' })}>
      <span class="rail-mail" onPointerEnter={() => void preloadFeed().catch(() => {})}>
        <Icon name="rss" size={20} />
        {said > 0 && <span class="rail-mail-dot" />}
      </span>
    </RailItem>
  );
}

/** dither-calendar, when the hub has it (docs/calendar.md): a dot while plans from chats wait for you there. */
function RailCalendar({ active }: { active: boolean }) {
  const link = calendarLink.value;
  if (!calendarOn) return null;
  const waiting = link?.waiting ?? 0;
  const sub = link && !link.reachable ? 'The calendar is not answering' : waiting ? `${waiting} ${waiting === 1 ? 'plan' : 'plans'} from chats waiting` : 'Your calendar, beside the chats';
  return (
    <RailItem class="rail-tab" active={active} unread={waiting > 0} title="Calendar" track="calendar" keys={placeKeys('calendar')} sub={sub} onClick={() => go({ view: 'calendar' })}>
      <span class="rail-mail">
        <Icon name="calendar" size={21} />
        {waiting > 0 && <span class="rail-mail-dot" />}
      </span>
    </RailItem>
  );
}

// redraws: Rail only uses effectiveLevel().level (never its display source string) via sumUnread; RailItem reads identitiesRev for titles/avatars.
export function Rail() {
  placesRev.value;
  useMailChunk();
  const r = route.value;
  const priorityCount = inboxBadge() + accountsNeedingYou().length;
  const peopleBadge = sumUnread(people().flatMap((p) => p.directs)).badge;
  const attention = [...db.accounts.values()].some((a) => a.attention);
  const is = (pred: (r: Route) => boolean) => pred(r);
  const scroll = useRef<HTMLDivElement>(null);
  const scrollFade = useScrollFade('y', scroll);
  useEffect(() => {
    startOrganize();
    startInbox();
    startRetention();
  }, []);
  useFlip(scroll, snapshot.value.v);
  const all = arrangedRail();
  // Quiet and frozen servers at the top level sit on shelves at the end, as in each folder.
  const { shown: entries, quiet, frozen } = shelve(all, (e) => e.key);
  const shelfOpen = openShelves.value.has('rail');
  const frozenOpen = openShelves.value.has('frozen:rail') || frozen.some((e) => (e.kind === 'space' ? r.view === 'space' && r.space === e.space.id : e.kind === 'conversation' && 'conv' in r && r.conv === e.conv.id));
  const [drawn, more] = useShown(entries.length);
  const phase = linkUi.value;
  const upd = updateNotice.value;
  const switching = updateSwitching.value;
  const updEta = upd ? formatSwitchEta(updateUi.value.usualMs) : '';
  const inInbox = is((r) => r.view === 'inbox' || r.view === 'foryou' || r.view === 'model');
  const linkSub =
    phase === 'offline'
      ? "Can't reach the hub"
      : phase === 'slow'
        ? 'Still connecting…'
        : phase === 'connecting'
          ? everLinked.value
            ? 'Reconnecting…'
            : 'Connecting…'
          : undefined;

  return (
    <nav class="rail" aria-label="Places" data-track-area="rail">
      {/* Out of reach, the logo smoothly transitions from accent (connecting) to amber (offline); when a new version
          is waiting or switching, it carries an accent dot or turning orb. A click in Inbox opens its popover
          (Offline.tsx), without leaving the open chat. */}
      <RailItem
        active={inInbox}
        title="Inbox"
        keys={placeKeys('inbox')}
        sub={linkSub ?? (upd ? (switching ? 'Switching to new version…' : updEta ? `New version ready · ${updEta}` : 'New version ready') : undefined)}
        track="inbox"
        badge={priorityCount}
        onClick={(e) => {
          if (phase !== 'quiet' && r.view === 'inbox') toggleOfflinePop(e.currentTarget);
          else if (upd && r.view === 'inbox') toggleUpdatePop(e.currentTarget);
          else go({ view: 'inbox' });
        }}
        menu={inboxMenu}
      >
        <span class={`rail-logo ${upd && !switching ? 'rail-mail' : ''}`} data-update-rail={upd ? (switching ? 'switching' : 'ready') : undefined}>
          {phase !== 'quiet' ? <LinkOrb size={26} phase={phase} /> : switching ? <UpdateOrb size={26} /> : <DitherMark size={26} />}
          {upd && !switching && <span class="rail-mail-dot" />}
        </span>
      </RailItem>
      <RailItem active={is((r) => r.view === 'people')} title="People" track="people" keys={placeKeys('people')} sub="Every DM, merged per person" badge={peopleBadge} onClick={() => go({ view: 'people' })}>
        <Icon name="users" size={22} />
      </RailItem>
      <RailCalendar active={r.view === 'calendar'} />
      <RailFeed active={r.view === 'feed'} />
      <div class="rail-sep" />
      <div class="rail-scroll" ref={scrollFade}>
        {entries.slice(0, drawn).map((e, i) => (
          <Fragment key={e.key}>
            {entryView(e, r)}
            {placePref(e.kind, entryId(e)).pinned && !placePref(entries[i + 1]?.kind ?? 'space', entries[i + 1] ? entryId(entries[i + 1]) : '').pinned && <div class="rail-sep small" />}
          </Fragment>
        ))}
        {more}
        {quiet.length > 0 && shelfOpen && quiet.map((e) => (e.kind === 'space' ? spaceEntry(e.space, r, undefined, true) : entryView(e, r)))}
        {quiet.length > 0 && <QuietShelf list="rail" n={quiet.length} open={shelfOpen} />}
        {frozen.length > 0 && frozenOpen && frozen.map((e) => entryView(e, r))}
        {frozen.length > 0 && <FrozenShelf list="frozen:rail" n={frozen.length} open={frozenOpen} />}
      </div>
      <OrganizeView />
      <div class="rail-sep small" />
      <RailItem active={r.view === 'directory'} title="All communities" track="all communities" sub="Browse, sort and categorise" onClick={() => go({ view: 'directory' })}>
        <Icon name="grid" size={20} />
      </RailItem>
      <RailItem
        class="rail-sort"
        track="order"
        active={false}
        title={`Order: ${SORT_LABELS[sortOf('rail')]}`}
        sub="Change the order, or organize servers"
        onClick={(e) => {
          const el = e.currentTarget.closest('.rail-sort') ?? e.currentTarget;
          const b = el.getBoundingClientRect();
          openMenu({ x: b.right + 4, y: b.top }, { items: sortEntries('rail'), label: 'Order servers', head: <div class="cm-sheet-title">Order servers</div> }, el);
        }}
      >
        <SortIcon size={18} />
      </RailItem>
      <div class="rail-sep rail-foot" />
      <RailItem class="rail-foot" active={is((r) => r.view === 'accounts')} title="Accounts and connections" track="accounts" keys={placeKeys('accounts')} onClick={() => go({ view: 'accounts' })} menu={accountsMenu}>
        <span class="rail-acc">
          <Icon name="power" size={20} />
          {attention && <span class="rail-alert" />}
        </span>
      </RailItem>
      <RailItem class="rail-foot" active={is((r) => r.view === 'settings' || r.view === 'attention')} title="Settings" track="settings" keys={placeKeys('settings')} sub="Notification rules and everything else" onClick={() => go({ view: 'settings' })}>
        <Icon name="settings" size={20} />
      </RailItem>
    </nav>
  );
}
