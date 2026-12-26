/**
 * The palette's root (Ctrl+K): type a few letters, land anywhere. Works from what the client already holds, so it
 * answers instantly. Its own action rows open the palette's other pages (docs/palette.md).
 */
import type * as P from '@dither-chat/protocol';
import type { JSX } from 'preact';
import { useMemo } from 'preact/hooks';
import { shownInbox } from '../inbox.ts';
import { db, noticesBoot, type Route } from '../state.ts';
import { requestSummary } from '../requestfeed.ts';
import { describeAddRef, joinsSomething, mailboxList, parseAdd, viewList } from '@dither-chat/protocol';
import { holdsOnlyMailboxes, MAIL_LISTS } from '../mail/model.ts';
import { hasMyCode } from '../qrApps.ts';
import { calendarOn } from '../plans.ts';
import { JOIN, NEW, rootKeys, SEARCH, type Entry, type PageRef } from '../palette.ts';
import { addableGroups } from './AddMembers.tsx';
import { Avatar, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { closePalette, pushPage } from './Palette.tsx';
import { Frame, type Row } from './PaletteFrame.tsx';
import { jumpTargets } from '../jump.ts';
import { useNavigation } from './navigation.tsx';

interface Item {
  key: string;
  label: string;
  sub: string;
  icon: JSX.Element;
  to?: Route;
  /** An action: the palette page it opens. */
  page?: PageRef;
  last: number;
  /** The inbox's score (docs/inbox.md): a person's is their best DM's. */
  score?: number | null;
  track: string;
  /** Other words it is found by. */
  also?: string[];
}


/** New group (the next step): its page. Set, it shows as a row of New and of the root; null keeps both off. */
export const NEW_GROUP: PageRef | null = { kind: 'group' };

/** This device's date, `days` from today, as the calendar's hash writes it (YYYY-MM-DD). */
function localDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function items(): Item[] {
  const view = (key: string, label: string, icon: string, to: Route): Item => ({ key, label, sub: 'View', icon: <Icon name={icon as any} size={18} />, to, last: 0, track: 'row (view)' });
  const action = (key: string, label: string, sub: string, icon: string, page: PageRef): Item => ({ key, label, sub, icon: <Icon name={icon as any} size={18} />, page, last: 0, track: 'row (action)' });
  const out: Item[] = [
    view('v:inbox', 'Inbox', 'inbox', { view: 'inbox' }),
    view('v:directory', 'All communities and groups', 'grid', { view: 'directory' }),
    view('v:settings', 'Settings', 'settings', { view: 'settings' }),
    view('v:accounts', 'Accounts', 'power', { view: 'accounts' }),
  ];
  if (noticesBoot.value) out.push(view('v:notices', 'Notices', 'bell', { view: 'notices' }));
  if (db.requests.length || (requestSummary.value?.total ?? 0) > 0) out.push(view('v:requests', 'Requests', 'userPlus', { view: 'requests' }));
  // dither-calendar beside the hub (docs/calendar.md), and its days.
  if (calendarOn) {
    out.push(view('v:calendar', 'Calendar', 'calendar', { view: 'calendar' }));
    out.push(view('v:calendar:today', 'Calendar: Today', 'calendar', { view: 'calendar', at: `day/${localDate(0)}` }));
    out.push(view('v:calendar:tomorrow', 'Calendar: Tomorrow', 'calendar', { view: 'calendar', at: `day/${localDate(1)}` }));
    out.push(view('v:calendar:chats', 'Calendar: Plans from chats', 'calendar', { view: 'calendar', at: 'chats' }));
  }
  // Mail, its views and each account's mailboxes (docs/mail.md).
  if (db.mail.access.state !== 'off') {
    // Mail is chats (docs/mail.md "Mail as chats"): its lists show in the Inbox's place.
    for (const v of MAIL_LISTS) out.push(view(`v:mail:${v.view}`, `Mail: ${v.label}`, 'mail', { view: 'inbox', mail: viewList(v.view) }));
    for (const b of db.mail.mailboxes.values()) {
      if (holdsOnlyMailboxes(b, db.mail.mailboxes.values())) continue;
      const acc = db.mail.accounts.get(b.accountId);
      out.push({ key: b.id, label: b.path.replace(/\//g, ' / '), sub: `Mailbox${acc ? ` · ${acc.address ?? acc.label}` : ''}`, icon: <Icon name="folder" size={18} />, to: { view: 'inbox', mail: mailboxList(b.id) }, last: 0, track: 'row (mailbox)' });
    }
  }
  const online = [...db.accounts.values()].filter((a) => a.status === 'online');
  if (online.some((a) => a.capabilities.includes('openDirect'))) out.push(action('a:new', 'New message', 'Start a direct conversation', 'plus', { kind: 'new', mode: 'message' }));
  // Joining and adding (docs/add.md): New's pages, which say plainly what each account cannot do yet.
  if (online.length) {
    out.push(action('a:join', 'Join a server or group', 'From an invite link or address', 'link', { kind: 'new', mode: 'join' }));
    out.push(action('a:add', 'Add someone', 'By username, handle or phone', 'user', { kind: 'new', mode: 'add' }));
    if (NEW_GROUP) out.push({ ...action('a:group', 'New group', 'Pick people across your accounts, then where', 'groups', NEW_GROUP), also: ['group chat', 'gc', 'make a group'] });
    if (addableGroups().length) out.push(action('a:add-people', 'Add people to a group', 'Pick a group, then the people', 'userPlus', { kind: 'groups' }));
  }
  out.push({ ...action('a:scan', 'Scan a code', 'An invite, profile or number from the camera or a picture', 'scan', { kind: 'scan' }), also: ['QR code', 'scan QR'] });
  if ([...db.accounts.values()].some((a) => hasMyCode(a.network))) {
    out.push({ ...action('a:mine', 'My code', 'Show a code for someone to scan', 'qr', { kind: 'mine' }), also: ['QR code', 'my QR'] });
  }
  for (const t of jumpTargets()) {
    const icon =
      t.person ? <Avatar id={t.person.id} name={t.person.name} url={t.person.avatar} size={24} />
      : t.space ? <Avatar id={t.space.id} name={t.space.name} url={t.space.icon} size={24} square network={t.space.network} />
      : t.conv ? <NetGlyph network={t.conv.network as P.Network} size={16} />
      : <Icon name="folder" size={18} />;
    out.push({ key: t.key, label: t.label, sub: t.sub, icon, to: t.to, last: t.last, score: t.score, track: `row (${t.kind === 'place' ? 'place' : t.kind})`, ...(t.also ? { also: t.also } : {}) });
  }
  return out;
}

/** The top of the inbox as it is on screen, a DM as its person. */
const inboxTop = () => shownInbox('all').map((r) => (r.kind !== 'conv' ? r.key : r.conv.shape === 'direct' && r.conv.peerPersonId ? r.conv.peerPersonId : r.conv.id));

export function RootPage({ e }: { e: Entry }) {
  const nav = useNavigation();
  // Taken once as it opens: nothing moves under the pointer while it is open.
  const all = useMemo(items, []);
  const top = useMemo(inboxTop, []);
  const byKey = useMemo(() => new Map(all.map((i) => [i.key, i])), [all]);
  const needle = e.q.trim();
  const take = (i: Item) => {
    if (i.page) return pushPage(i.page);
    closePalette();
    nav.go(i.to!);
  };
  const rows: Row[] = rootKeys(all, needle, top).map((key): Row => {
    if (key === JOIN) {
      // An invite link or address typed or pasted here: Join it, first, so Enter takes it. Read here only: New asks the network.
      const invite = parseAdd(needle).find(joinsSomething)!;
      return { key, label: `Join ${describeAddRef(invite)}`, sub: 'Join', icon: <Icon name="link" size={18} />, track: 'row (join)', run: () => pushPage({ kind: 'new', mode: 'join' }, needle) };
    }
    if (key === SEARCH) return { key, label: `Search messages for “${needle}”`, sub: 'Search', icon: <Icon name="search" size={18} />, track: 'row (search)', run: () => take({ to: { view: 'search', q: needle } } as Item) };
    if (key === NEW) return { key, label: 'New…', sub: 'Message, join, add, scan', icon: <Icon name="plus" size={18} />, track: 'row (new)', run: () => pushPage({ kind: 'new' }) };
    const i = byKey.get(key)!;
    return { key, label: i.label, sub: i.sub, icon: i.icon, track: i.track, run: () => take(i) };
  });
  return <Frame e={e} placeholder="Jump to a person, channel or server" typing rows={rows} listLabel="Jump to" />;
}
