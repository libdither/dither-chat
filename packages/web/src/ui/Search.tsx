import type * as P from '@dither-chat/protocol';
import { mailSearchable, NETWORKS, parseSearch, searchOp, searchOps, setSearchOp, toggleSearchOp } from '@dither-chat/protocol';
import { useResource } from './lifetime.ts';
import { usePagedResource, useWhileLoading } from './pages.ts';
import { firstPage, nextPage } from './searchPages.ts';
import { NetworkSearchView } from './NetworkSearch.view.tsx';
import { useNetworkSearch } from './useNetworkSearch.ts';
import { SearchError } from './SearchError.view.tsx';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { clock, dayLabel } from '../format.ts';
import { authorName, communitiesOf, convLabel, faceOf, convTitle, netName, plainBody, plainMarkdown, resolveTokens, visibleConv } from '../model.ts';
import { accountsRev, back, convNamesRev, db, go, identitiesRev, mailRev, metaRev, openRouteHooks, placesRev, route, type Route } from '../state.ts';
import { retention } from '../history.ts';
import { Avatar, Empty, NetBadge, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { DatePicker } from './kit/index.ts';
import { HeadOrb } from './Offline.tsx';
import { homeRoute } from '../opening.ts';
import { Menuable } from './menuState.tsx';
import { identityMenu, messageMenu, personMenu } from './menus.tsx';
import { personDetail, readableSearch, recentSearches, rememberSearch, SearchBox } from './SearchBox.tsx';
import { preloadMail } from './mail/lazy.tsx';
import { Loading } from './Loader.tsx';
import { MoreResults } from './more.tsx';
import { searchGroups, type SearchGroup } from '../searchResults.ts';
import { jumpMatches, jumpTargets, type JumpTarget } from '../jump.ts';
import { phone, useOverlay } from '../phone.ts';
import { hasOperators } from '../inboxfilter.ts';
import { chipPopLeft } from '../searchpop.ts';
import { memo } from './memo.ts';
import { createNavigation, NavigationScope, useNavigation } from './navigation.tsx';
import './search.css';

/** Split a snippet into text and matches. It is plain text, so it stays out of innerHTML. */
// redraws: pure formatting from props; SearchPane already reads identitiesRev/convNamesRev for token names.
const Snippet = memo(function Snippet({ text, network }: { text: string; network: P.Network }) {
  return (
    <>
      {plainMarkdown(resolveTokens(text, network))
        .split(/(\u0001[^\u0002]*\u0002)/)
        .map((part) => (part.startsWith('\u0001') ? <mark>{part.slice(1, -1)}</mark> : part))}
    </>
  );
});



/**
 * A conversation has no unique name (and a DM has none at all), so the header's button scopes by id: a conversation's,
 * or a person's for every chat with them.
 */
function scopeOf(q: string): { id: string; label: string; network?: P.Network } | null {
  const id = searchOp(q, 'in');
  const c = id ? db.conversations.get(id) : null;
  if (c) return { id: c.id, label: c.shape === 'direct' ? convTitle(c) : convLabel(c), network: c.network };
  const p = id ? db.persons.get(id) : null;
  return p ? { id: p.id, label: `every chat with ${p.name}` } : null;
}


const SORTS: [string | null, string, string][] = [
  [null, 'Top, then newest', 'Top'],
  ['relevance', 'Best match', 'Best'],
  ['newest', 'Newest', 'Newest'],
  ['oldest', 'Oldest', 'Oldest'],
];

const MORE: [op: string, val: string, label: string][] = [
  ['is', 'pinned', 'Pinned'],
  ['is', 'edited', 'Edited'],
  ['is', 'deleted', 'Deleted'],
  ['has', 'attachment', 'Has a file'],
  ['has', 'link', 'Has a link'],
  ['has', 'embed', 'Has an embed'],
  ['has', 'reaction', 'Has reactions'],
];

/** YYYY-MM-DD, `days` from today, on this device's calendar. */
function dayFrom(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** `after:` a day means from the next day, so "the last 7 days" is after the day 8 days ago. */
const DATES: [label: string, ops: () => Record<string, string | null>][] = [
  ['Today', () => ({ during: 'today', after: null, before: null })],
  ['Last 7 days', () => ({ during: null, after: dayFrom(-8), before: null })],
  ['Last 30 days', () => ({ during: null, after: dayFrom(-31), before: null })],
  ['This year', () => ({ during: null, after: `${new Date().getFullYear() - 1}-12-31`, before: null })],
];

const setOps = (q: string, ops: Record<string, string | null>) => Object.entries(ops).reduce((t, [op, v]) => setSearchOp(t, op, v), q);

function dateLabel(q: string): string | null {
  const during = searchOp(q, 'during');
  if (during) return during === 'today' ? 'Today' : during === 'yesterday' ? 'Yesterday' : during;
  const after = searchOp(q, 'after');
  const before = searchOp(q, 'before');
  const preset = DATES.find(([, ops]) => {
    const o = ops();
    return !o.during && o.after === after && !before;
  });
  if (preset) return preset[0];
  if (after && before) return `${after} – ${before}`;
  if (after) return `After ${after}`;
  if (before) return `Before ${before}`;
  return null;
}

/** A name to search by (From, In): what Ctrl+K would jump to for it, or what was typed. */
// redraws: what it offers is read once as it opens (a memo), and it is open only while you pick.
function NamePick({ kinds, placeholder, pick }: { kinds: JumpTarget['kind'][]; placeholder: string; pick: (v: string) => void }) {
  const [t, setT] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!phone.value) input.current?.focus();
  }, []);
  const all = useMemo(() => jumpTargets().filter((j) => kinds.includes(j.kind)), []);
  const found = t.trim() ? jumpMatches(all, t, 6) : [...all].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.last - a.last).slice(0, 6);
  const me = kinds.includes('person') && 'me'.startsWith(t.trim().toLowerCase());
  const value = (j: JumpTarget) => (j.kind === 'community' ? j.label : j.key);
  return (
    <div class="search-pick">
      <input
        ref={input}
        class="input"
        placeholder={placeholder}
        value={t}
        onInput={(e) => setT((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.isComposing) (e.preventDefault(), me && t.trim() ? pick('me') : found[0] ? pick(value(found[0])) : t.trim() && pick(t.trim()));
        }}
      />
      {me && (
        <button class="search-pick-row" onClick={() => pick('me')}><Icon name="user" size={20} /> Me</button>
      )}
      {found.map((j) => (
        <button class="search-pick-row" onClick={() => pick(value(j))}>
          <JumpIcon j={j} size={20} /> <span>{j.label}</span> <small>{j.person ? personDetail(j.person.identityIds) : j.sub}</small>
        </button>
      ))}
      {t.trim() && !(me && t.trim().toLowerCase() === 'me') && (
        <button class="search-pick-row" onClick={() => pick(t.trim())}>
          <Icon name="search" size={14} /> <span>Any name with “{t.trim()}”</span>
        </button>
      )}
    </div>
  );
}

type Pop = 'kind' | 'sort' | 'filters' | 'from' | 'in' | 'date' | 'network' | 'more';

/**
 * Compact single-line search toolbar (docs/search.md, "In the app"): Kind dropdown (`All ▾`), Sort dropdown (`Top ▾`),
 * and a `Filter` menu button (`.search-chip-main`) that opens `.search-chip-pop` for From, In, Date, Network,
 * Mentions me, and More. Active filters (including a scoped `in:` conversation/person) appear only when set.
 */
function SearchControls({ q, set, tab, setTab }: { q: string; set: (q: string) => void; tab: Tab; setTab: (t: Tab) => void }) {
  metaRev.value; // the names on its filters, and your accounts' networks
  const [open, setOpen] = useState<Pop | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useOverlay(() => setOpen(null), bar, !!open);
  useLayoutEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !bar.current?.contains(e.target as Node) && setOpen(null);
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  const anchorOf = (p: Pop) => (p === 'kind' || p === 'sort' ? p : 'filters');
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const barEl = bar.current;
      const popEl = pop.current;
      const anchor = anchorOf(open);
      const ctlEl = barEl?.querySelector<HTMLElement>(`[data-ctl="${anchor}"]`);
      if (!barEl || !popEl || !ctlEl) return;
      const br = barEl.getBoundingClientRect();
      const cr = ctlEl.getBoundingClientRect();
      const parsedPad = parseFloat(getComputedStyle(barEl).paddingLeft);
      const pad = Number.isFinite(parsedPad) ? parsedPad : 10;
      const left = chipPopLeft({
        chipLeft: cr.left - br.left,
        chipRight: cr.right - br.left,
        barWidth: br.width,
        popWidth: popEl.offsetWidth,
        pad,
        alignRight: anchor !== 'kind',
      });
      popEl.style.left = `${left}px`;
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, q]);

  const apply = (next: string) => (set(next), setOpen(null));
  const scope = scopeOf(q);
  const scoped = !!scope;
  const from = searchOp(q, 'from');
  const fromLabel = from ? (from.startsWith('per_') ? db.persons.get(from)?.name ?? 'Unknown person' : from) : null;
  const place = scoped ? null : searchOp(q, 'in');
  const placeLabel = place ? (db.conversations.get(place) ? convTitle(db.conversations.get(place)!) : place) : null;
  const date = dateLabel(q);
  const nets = searchOps(q, 'network');
  const netLabel = nets.length ? nets.map((n) => netName(n as P.Network)).join(', ') : null;
  const mine = [...new Set([...db.accounts.values()].map((a) => a.network))].filter((n) => (NETWORKS as readonly string[]).includes(n)) as P.Network[];
  const mentionsMe = searchOp(q, 'mentions')?.toLowerCase() === 'me';
  const more = MORE.filter(([op, v]) => (op === 'is' ? searchOps(q, 'is').includes(v) : searchOps(q, 'has').includes(v)));
  const moreLabel = more.length ? more.map(([, , l]) => l).join(', ') : null;
  const moreShown = MORE.filter(([op, v]) => op !== 'is' || v !== 'deleted' || (retention.value.adversarial && retention.value.show !== 'hidden'));
  const sortNow = searchOp(q, 'sort')?.toLowerCase() ?? null;
  const sortEntry = SORTS.find(([v]) => v === sortNow) ?? SORTS[0];
  const sortOn = sortEntry[0] !== null;
  const tabEntry = TABS.find(([t]) => t === tab) ?? TABS[0];
  const visibleTabs = TABS.filter(([t]) => !scoped || (t !== 'people' && t !== 'chats'));

  const clearMore = (src: string) => more.reduce((t, [op, v]) => (op === 'is' ? toggleSearchOp(t, 'is', v) : setSearchOp(t, 'has', null)), src);
  const clearAllFilters = () => {
    let next = setOps(q, { from: null, during: null, after: null, before: null, network: null, mentions: null });
    if (!scoped) next = setSearchOp(next, 'in', null);
    next = clearMore(next);
    apply(next);
  };

  const activeTags: { key: string; label: string; openTo?: Pop; icon?: 'user'; network?: P.Network; clear: () => string }[] = [];
  if (scope) activeTags.push({ key: 'scope', label: `In ${scope.label}`, icon: scope.network ? undefined : 'user', network: scope.network, clear: () => setSearchOp(q, 'in', null) });
  if (fromLabel) activeTags.push({ key: 'from', label: `From: ${fromLabel}`, openTo: 'from', clear: () => setSearchOp(q, 'from', null) });
  if (placeLabel) activeTags.push({ key: 'in', label: `In: ${placeLabel}`, openTo: 'in', clear: () => setSearchOp(q, 'in', null) });
  if (date) activeTags.push({ key: 'date', label: date, openTo: 'date', clear: () => setOps(q, { during: null, after: null, before: null }) });
  if (netLabel) activeTags.push({ key: 'network', label: netLabel, openTo: 'network', clear: () => setSearchOp(q, 'network', null) });
  if (mentionsMe) activeTags.push({ key: 'mentions', label: '@ Mentions me', clear: () => setSearchOp(q, 'mentions', null) });
  if (moreLabel) activeTags.push({ key: 'more', label: moreLabel, openTo: 'more', clear: () => clearMore(q) });

  const filterCount = activeTags.length - (scope ? 1 : 0);
  const toggle = (p: Pop) => setOpen(open === p ? null : p);
  const subHead = (title: string) => (
    <div class="search-pop-head">
      <button type="button" class="search-pop-back" onClick={() => setOpen('filters')}>
        <Icon name="back" size={13} /> {title}
      </button>
    </div>
  );
  const chk = (on: boolean) => (on ? <Icon name="check" size={13} class="search-pick-check" /> : null);
  const filterMenuRows: [Pop, 'user' | 'hash' | 'calendar' | 'globe' | 'file', string, string | null][] = [
    ['from', 'user', 'From', fromLabel],
    ...(!scoped ? ([['in', 'hash', 'In', placeLabel]] as [Pop, 'hash', string, string | null][]) : []),
    ['date', 'calendar', 'Date', date],
    ...(mine.length > 1 ? ([['network', 'globe', 'Network', netLabel]] as [Pop, 'globe', string, string | null][]) : []),
    ['more', 'file', 'Has / Is', moreLabel],
  ];

  return (
    <div class="search-controls" ref={bar}>
      <div class="search-bar">
        <button type="button" class={`search-ctl ${tab !== 'all' ? 'on' : ''}`} data-ctl="kind" aria-expanded={open === 'kind'} onClick={() => toggle('kind')}>
          {tabEntry[1]} <Icon name="chevronDown" size={11} />
        </button>
        <div class="search-bar-end">
          <button type="button" class={`search-ctl ${sortOn ? 'on' : ''}`} data-ctl="sort" aria-expanded={open === 'sort'} title={`Sort: ${sortEntry[1]}`} onClick={() => toggle('sort')}>
            {sortEntry[2]} <Icon name="chevronDown" size={11} />
          </button>
          <button
            type="button"
            class={`search-ctl search-chip-main ${filterCount > 0 ? 'on' : ''}`}
            data-ctl="filters"
            aria-expanded={open !== null && open !== 'kind' && open !== 'sort'}
            onClick={() => setOpen(open && open !== 'kind' && open !== 'sort' ? null : 'filters')}
          >
            <Icon name="filter" size={12} /> Filter{filterCount > 0 ? ` (${filterCount})` : ''}
          </button>
        </div>
      </div>
      {activeTags.length > 0 && (
        <div class="search-active">
          {activeTags.map((t) => (
            <span key={t.key} class="search-tag">
              {t.openTo ? (
                <button type="button" class="search-tag-main" onClick={() => setOpen(t.openTo!)}>
                  {t.label}
                </button>
              ) : (
                <span class="search-tag-main">
                  {t.network ? <NetGlyph network={t.network} size={11} /> : t.icon ? <Icon name={t.icon} size={11} /> : null}
                  {t.label}
                </span>
              )}
              <button type="button" class="search-tag-x" aria-label={`Remove ${t.label}`} onClick={() => apply(t.clear())}>
                <Icon name="x" size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {open && (
        <div class="search-chip-pop" ref={pop} data-overlay="" role="dialog">
          {open === 'kind' && (
            <div class="search-pick" role="menu">
              {visibleTabs.map(([t, label]) => (
                <button key={t} type="button" role="menuitemradio" aria-checked={tab === t} class={`search-pick-row ${tab === t ? 'on' : ''}`} data-track={`search: tab (${t})`} onClick={() => (setTab(t), setOpen(null))}>
                  <span>{label}</span>
                  {chk(tab === t)}
                </button>
              ))}
            </div>
          )}
          {open === 'sort' && (
            <div class="search-pick" role="menu">
              {SORTS.map(([v, label]) => (
                <button key={label} type="button" role="menuitemradio" aria-checked={v === sortNow} class={`search-pick-row ${v === sortNow ? 'on' : ''}`} onClick={() => apply(setSearchOp(q, 'sort', v))}>
                  <span>{label}</span>
                  {chk(v === sortNow)}
                </button>
              ))}
            </div>
          )}
          {open === 'filters' && (
            <div class="search-pick" role="menu">
              {filterMenuRows.map(([k, ic, label, val]) => (
                <button key={k} type="button" class={`search-pick-row ${val ? 'on' : ''}`} onClick={() => setOpen(k)}>
                  <Icon name={ic} size={13} /> <span>{label}</span> <small>{val ?? 'Any'}</small>
                </button>
              ))}
              <button type="button" class={`search-pick-row ${mentionsMe ? 'on' : ''}`} onClick={() => set(setSearchOp(q, 'mentions', mentionsMe ? null : 'me'))}>
                <Icon name="at" size={13} /> <span>Mentions me</span>
                {chk(mentionsMe)}
              </button>
              {filterCount > 0 && (
                <button type="button" class="search-pick-row search-pick-clear" onClick={clearAllFilters}>
                  <Icon name="x" size={13} /> <span>Clear filters</span>
                </button>
              )}
            </div>
          )}
          {open === 'from' && (
            <>
              {subHead('From')}
              <NamePick kinds={['person']} placeholder="Someone’s name" pick={(v) => apply(setSearchOp(q, 'from', v))} />
            </>
          )}
          {open === 'in' && (
            <>
              {subHead('In')}
              <NamePick kinds={['place', 'community']} placeholder="A chat, channel or server" pick={(v) => apply(setSearchOp(q, 'in', v))} />
            </>
          )}
          {open === 'date' && (
            <div class="search-pick">
              {subHead('Date')}
              {DATES.map(([label, ops]) => (
                <button key={label} type="button" class={`search-pick-row ${date === label ? 'on' : ''}`} onClick={() => apply(setOps(q, ops()))}>
                  <span>{label}</span>
                  {chk(date === label)}
                </button>
              ))}
              <div class="search-pick-dates">
                <div>
                  <span>After</span>
                  <DatePicker aria-label="After date" value={searchOp(q, 'after') ?? ''} onChange={(v) => set(setOps(q, { during: null, after: v || null }))} placeholder="Any date" />
                </div>
                <div>
                  <span>Before</span>
                  <DatePicker aria-label="Before date" value={searchOp(q, 'before') ?? ''} onChange={(v) => set(setOps(q, { during: null, before: v || null }))} placeholder="Any date" />
                </div>
              </div>
            </div>
          )}
          {open === 'network' && (
            <div class="search-pick">
              {subHead('Network')}
              {mine.map((n) => (
                <button key={n} type="button" class={`search-pick-row ${nets.includes(n) ? 'on' : ''}`} onClick={() => set(toggleSearchOp(q, 'network', n))}>
                  <NetBadge network={n} size={14} /> <span>{netName(n)}</span>
                  {chk(nets.includes(n))}
                </button>
              ))}
            </div>
          )}
          {open === 'more' && (
            <div class="search-pick">
              {subHead('Has / Is')}
              {moreShown.map(([op, v, label]) => {
                const on = more.some(([o, x]) => o === op && x === v);
                return (
                  <button key={`${op}:${v}`} type="button" class={`search-pick-row ${on ? 'on' : ''}`} onClick={() => set(toggleSearchOp(q, op, v))}>
                    <span>{label}</span>
                    {chk(on)}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function JumpIcon({ j, size }: { j: JumpTarget; size: number }) {
  if (j.person) return <Avatar id={j.person.id} name={j.person.name} url={j.person.avatar} size={size} />;
  if (j.space) return <Avatar id={j.space.id} name={j.space.name} url={j.space.icon} size={size} square network={j.space.network} />;
  if (j.conv) return <NetGlyph network={j.conv.network as P.Network} size={Math.round(size * 0.65)} />;
  return <Icon name="folder" size={Math.round(size * 0.7)} />;
}

/** Ctrl+K's matches for the words, at once (jump.ts): people, chats, communities and folders to go straight to. */
function JumpTo({ found, text, onGo }: { found: JumpTarget[]; text: string; onGo: () => void }) {
  const nav = useNavigation();
  if (!found.length) return null;
  return (
    <div class="search-jump">
      {found.map((j) => (
        <button class="search-jump-row" data-track={`search: jump (${j.kind})`} onClick={() => (onGo(), nav.go(j.to))}>
          <span class="search-jump-icon"><JumpIcon j={j} size={26} /></span>
          <span class="search-jump-label">{markWords(j.label, text).split(/(\u0001[^\u0002]*\u0002)/).map((part) => (part.startsWith('\u0001') ? <mark>{part.slice(1, -1)}</mark> : part))}</span>
          <small>{j.sub}</small>
        </button>
      ))}
    </div>
  );
}

/** The words' starts marked in a name, as the hub marks a snippet. */
function markWords(label: string, text: string): string {
  let out = label;
  for (const w of text.toLowerCase().split(/\s+/).filter(Boolean)) out = out.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), (m) => `\u0001${m}\u0002`);
  return out;
}

/** People as the hub ranked them (by any name, handle, old name, note, status or bio), less those Jump to shows. */
function Places({ found, max }: { found: P.PersonHit[]; max: number }) {
  const nav = useNavigation();
  metaRev.value;
  const persons = found.slice(0, max);
  if (!persons.length) return null;
  return (
    <div class="search-places">
      {persons.map(({ id, match }) => {
        const i = db.identities.get(id);
        const p = i?.personId ? db.persons.get(i.personId) : undefined;
        return (
          <Menuable build={(scope) => (p ? personMenu(p, undefined, scope) : identityMenu(id, scope))}>{(ctx) => <button class="search-place" onClick={() => nav.openProfile(id)} {...ctx}>
            <Avatar id={faceOf(id).id || id} name={authorName(id)} url={faceOf(id).url} size={24} network={p ? undefined : i?.network} /> {authorName(id)}{' '}
            <small>{match ? <Snippet text={match} network={i?.network ?? 'discord'} /> : p ? 'Person' : 'Seen in chats'}</small>
          </button>}</Menuable>
        );
      })}
    </div>
  );
}

/** The pictures among the hits, as a grid; a tap opens the message. */
function PictureGrid({ hits }: { hits: P.SearchHit[] }) {
  const nav = useNavigation();
  const pics = hits.flatMap((h) => h.message.attachments.filter((a) => a.kind === 'image').map((a) => ({ a, m: h.message })));
  if (!pics.length) return null;
  return (
    <div class="search-pictures">
      {pics.map(({ a, m }) => (
        <button class="search-picture" title={`${authorName(m.authorId)} · ${dayLabel(m.ts)}`} onClick={() => nav.openMessage(m.conversationId, m.id)}>
          <img src={a.url} alt={a.alt ?? a.name ?? ''} loading="lazy" decoding="async" />
        </button>
      ))}
    </div>
  );
}

/** A hit, or a line of what was said around it. */
const Line = memo(function Line({ m, hit, active, snippet, why }: { m: P.MessageView; hit?: boolean; active?: boolean; snippet?: string; why?: string }) {
  const nav = useNavigation();
  convNamesRev.value;
  identitiesRev.value;
  accountsRev.value;
  const open = () => nav.openMessage(m.conversationId, m.id);
  if (!hit)
    return (
      <button class="search-ctx" tabIndex={-1} onClick={open}>
        <b>{authorName(m.authorId)}</b> <span>{plainBody(m.body, m.network) || (m.attachments.length ? `${m.attachments.length} file${m.attachments.length > 1 ? 's' : ''}` : '')}</span>
      </button>
    );
  return (
    <Menuable build={(scope) => messageMenu(m, undefined, undefined, undefined, scope)}>{(ctx) => <button class={`search-hit${active ? ' active' : ''}`} aria-current={active ? 'true' : undefined} data-hit={m.id} onClick={open} {...ctx}>
      <Avatar id={faceOf(m.authorId).id || m.id} name={authorName(m.authorId)} url={faceOf(m.authorId).url} size={26} network={m.network} />
      <span class="search-hit-main">
        <span class="search-hit-top">
          <b>{authorName(m.authorId)}</b>
          {m.pinned && <Icon name="pin" size={11} />}
          {m.deleted && <span class="search-hit-gone">{m.gone?.how === 'disappeared' ? 'Disappeared' : 'Deleted'}</span>}
          <span class="search-hit-time">{dayLabel(m.ts)} {clock(m.ts)}</span>
        </span>
        <span class="search-hit-body">
          <Snippet text={snippet ?? ''} network={m.network} />
          {m.attachments.length > 0 && <span class="search-att"><Icon name="file" size={11} /> {m.attachments.length}</span>}
        </span>
        {why && <span class="search-hit-why">{why}</span>}
      </span>
    </button>}</Menuable>
  );
});

const Results = memo(function Results({ groups, why, activeMsg }: { groups: SearchGroup[]; why?: boolean; activeMsg?: string }) {
  const nav = useNavigation();
  metaRev.value;
  const ctx = (ms: P.MessageView[] | undefined) => ms?.map((m) => <Line key={m.id} m={m} />);
  return (
    <>
      {groups.map(({ conversationId, hits }, gi) => {
        const c = db.conversations.get(conversationId)!;
        const com = communitiesOf(c)[0];
        return (
          <section key={`${c.id}:${gi}`} class="search-group">
            <button class="search-group-head" tabIndex={-1} onClick={() => nav.go(homeRoute(c))}>
              <NetGlyph network={c.network} size={12} /> {c.shape === 'direct' ? convTitle(c) : convLabel(c)}
              {com && <small>{com.name}</small>}
            </button>
            {hits.map((h) => (
              <div key={h.message.id} class="search-block">
                {ctx(h.before)}
                <Line key={h.message.id} m={h.message} hit active={activeMsg === h.message.id} snippet={h.snippet} why={why ? h.why : undefined} />
                {ctx(h.after)}
              </div>
            ))}
          </section>
        );
      })}
    </>
  );
});

/**
 * Mail's own top hits beside the chats' (ui/mail/MailSearch.tsx, docs/mail.md), when the hub has mail and the query
 * means something there. A request of its own, drawn by Mail's chunk once loaded: the chats' results never wait for it.
 */
function MailGroup({ q }: { q: string }) {
  mailRev.value;
  const on = db.mail.access.state === 'granted' && db.mail.accounts.size > 0 && mailSearchable(q);
  const group = useResource(on ? true : null, preloadMail);
  if (group?.tag === 'failed') return <SearchError class="search-error" message="Could not load mail." retry={group.retry} />;
  return group?.tag === 'ready' ? <group.data.MailSearchGroup q={q} /> : null;
}

/** Under this many of the hub's own hits, the networks are offered first thing, not only at the end. */
const OFFER_UNDER = 5;

/** "Discord", "Discord and Matrix", "Discord, Matrix and Slack". */
const andList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : (xs[0] ?? ''));

/** The networks some account of yours can search on its own servers. */
function searchableNetworks(): P.Network[] {
  return [...new Set([...db.accounts.values()].filter((a) => a.status !== 'disabled' && a.capabilities.includes('search')).map((a) => a.network))];
}

/** One place being asked: what it is, how well jev thinks it fits, and how the asking went. */
function NetPlace({ p, jev }: { p: P.NetSearchPlace; jev: boolean }) {
  return (
    <li class={`ns-place ${p.state}`}>
      <NetGlyph network={p.network} size={12} />
      <span class="ns-place-name">{p.name}</span>
      {/* A keyword match's score is a count of words found, not a likelihood: only jev's is worth showing. */}
      {jev && p.score !== null && (
        <span class="ns-fit" title="How likely jev thinks it is that people there talk about this">
          {Math.round(p.score * 100)}% fit
        </span>
      )}
      <span class="ns-state">
        {p.state === 'queued' && 'Waiting'}
        {p.state === 'searching' && <Loading inline label="Searching" />}
        {p.state === 'done' && `${p.found} found, ${p.fresh} new`}
        {p.state === 'failed' && <span class="ns-failed" title={p.error ?? undefined}>Failed{p.error ? `: ${p.error}` : ''}</span>}
      </span>
    </li>
  );
}

/**
 * On the networks (docs/search.md): the networks' own search, for what the hub has not stored. Only ever on a click:
 * Discord searches one server per request and rate-limits it, so the hub asks a few places at a time, best first,
 * and this follows it each second while any is still being asked. What it finds is stored, so the hub's own search
 * finds it from then on; here it shows below the hub's own hits, without those.
 */
function NetworkSearch({ q, local, few, activeMsg }: { q: string; local: P.SearchHit[]; few: boolean; activeMsg?: string }) {
  placesRev.value;
  identitiesRev.value;
  const nets = searchableNetworks();
  const { state, send } = useNetworkSearch(q);
  const { view } = state;
  if (!nets.length || !q.trim()) return null;
  const start = () => send({ kind: 'start', q });
  const more = () => view && send({ kind: 'more', id: view.id });
  const shownHere = new Set(local.map((h) => h.message.id));
  const hits = (view?.hits ?? []).filter((h) => {
    const c = db.conversations.get(h.message.conversationId);
    return !shownHere.has(h.message.id) && c && visibleConv(c);
  });
  const names = andList(nets.map(netName));
  return (
    <NetworkSearchView
      names={names}
      few={few}
      hasHits={hits.length > 0}
      state={state}
      retry={() => state.tag === 'failed' && send(state.retry)}
      start={start}
      more={more}
      loading={<Loading inline label="Choosing where to look…" />}
      places={view?.places.map((p) => <NetPlace p={p} jev={view.ranked === 'jev'} />)}
    >
      <Results groups={searchGroups([], hits, false).groups} activeMsg={activeMsg} />
    </NetworkSearchView>
  );
}

/** Up and Down walk the results; Up from the first goes back to the box. */
function walk(e: KeyboardEvent, box: HTMLInputElement | null) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const all = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('.search-jump-row, .search-hit')];
  const i = all.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  e.preventDefault();
  const next = all[i + (e.key === 'ArrowDown' ? 1 : -1)];
  if (next) next.focus();
  else if (e.key === 'ArrowUp') box?.focus();
}

type Tab = 'all' | 'messages' | 'people' | 'chats' | 'pictures' | 'links' | 'files';
const TABS: [Tab, string][] = [
  ['all', 'All'],
  ['messages', 'Messages'],
  ['people', 'People'],
  ['chats', 'Chats'],
  ['pictures', 'Pictures'],
  ['links', 'Links'],
  ['files', 'Files'],
];
/** What a tab adds to the query it sends. */
const TAB_HAS: Partial<Record<Tab, string>> = { pictures: 'image', links: 'link', files: 'file' };

/** How long after the last key the search goes out (docs/search.md, "In the app"). */
const TYPE_PAUSE_MS = 150;

/** How many messages the inbox shows while you type; the rest are on the search page. */

const EMPTY_HITS: P.SearchHit[] = [];

interface BodyProps {
  q: string;
  set: (next: string, keepDraft?: boolean) => void;
  typing: boolean;
  retrySeq: number;
  onRetry: () => void;
  activeMsg?: string;
  /** Keys of inbox rows already drawn above, so Jump to does not repeat them. */
  skip?: Set<string>;
  /** True when mounted inline inside the Inbox list (single outer scrollbar, no empty-box onboarding). */
  inline?: boolean;
  onLoading?: (busy: boolean) => void;
  listRef?: { current: HTMLDivElement | null };
  onListKeyDown?: (e: KeyboardEvent) => void;
}

/**
 * Shared search results body used by both `SearchPane` (`#/search`) and `InboxSearch` (typing directly in Inbox):
 * scope chip, tabs, filter chips, Jump to, Top matches, People, Mail, grouped hits, pagination and network search.
 */
function SearchBody({ q, set, typing, retrySeq, onRetry, activeMsg, skip, inline = false, onLoading, listRef, onListKeyDown }: BodyProps) {
  placesRev.value;
  identitiesRev.value;
  const [tab, setTab] = useState<Tab>('all');
  const scope = scopeOf(q);
  const typed = scope ? setSearchOp(q, 'in', null) : q;
  const parsed = parseSearch(q);
  const kind = TAB_HAS[tab];
  const asked = kind && !parsed.has.includes(kind) ? `${q} has:${kind}` : q;
  const hasQ = !!q.trim();
  const request = useMemo(() => (hasQ ? { query: asked, typing } : null), [asked, q, typing, retrySeq]);
  const { result, more, progress } = usePagedResource(request, firstPage, nextPage);
  const curPage = useWhileLoading(result);
  const curHits = curPage?.hits ?? EMPTY_HITS;
  const curLoading = result?.tag === 'loading';
  useEffect(() => onLoading?.(curLoading), [curLoading]);
  const curError = result?.tag === 'failed' ? (result.error as Error)?.message || 'Search failed' : null;
  const curMoreError = progress?.tag === 'failed' ? (progress.error as Error)?.message || 'Could not load more results' : null;
  const moreBusy = progress?.tag === 'loading';
  const text = [...parsed.phrases, ...parsed.terms].join(' ');
  const shown = (h: P.SearchHit) => {
    const c = db.conversations.get(h.message.conversationId);
    return !!c && visibleConv(c);
  };
  const visible = curHits.filter(shown);
  const top = tab === 'all' && !searchOp(q, 'sort') ? (curPage?.top ?? []).filter(shown) : [];
  const topIds = new Set(top.map((h) => h.message.id));
  const rest = top.length ? visible.filter((h) => !topIds.has(h.message.id)) : visible;
  const targets = useMemo(jumpTargets, []);
  const jumpAll = scope || (tab === 'all' && hasOperators(q))
    ? []
    : jumpMatches(targets, text, 40).filter((j) => !skip || (!skip.has(j.key) && !(j.person && skip.has(j.person.id)) && !(j.conv && skip.has(j.conv.id))));
  const jumps = tab === 'all' ? jumpAll.slice(0, phone.value ? 2 : 3) : tab === 'people' ? jumpAll.filter((j) => j.kind === 'person') : tab === 'chats' ? jumpAll.filter((j) => j.kind !== 'person') : [];
  const jumped = new Set(jumps.map((j) => j.key));
  // Keep a complete message above slower People and Mail results, even when there is no ranked section.
  const { best, groups } = searchGroups(top, rest, parsed.relevance);
  const lead = tab === 'all' && !top.length && groups.length > 0;
  const people = (curPage?.people ?? []).filter(({ id }) => !jumped.has(db.identities.get(id)?.personId ?? id));
  const recent = !inline && !hasQ ? recentSearches() : [];
  const remember = () => rememberSearch(q);
  const messagesShown = tab === 'all' || tab === 'messages' || tab === 'links' || tab === 'files';
  const scrollRoot = inline ? '.side-scroll' : '.search-results';
  const matchedAbove = !!skip?.size;
  return (
    <>
      {(hasQ || scope) && <SearchControls q={q} set={set} tab={tab} setTab={setTab} />}
      <div
        class={`search-results${inline ? ' search-inline-results' : ''}`}
        ref={listRef}
        onKeyDown={onListKeyDown}
        onClickCapture={(e) => (e.target as HTMLElement).closest('.search-hit, .search-ctx, .search-place, .search-picture') && remember()}
      >
        {!inline && !hasQ && (
          <Empty icon="search" title="Search everything on this hub">
            Results come as you type. Use "quotes" for a phrase, -word to exclude, or from:me, mentions:, in:, has:, filename:, is:pinned, network:, account:, before:, during: and after:. Ctrl+F in a chat searches that chat.
          </Empty>
        )}
        {recent.length > 0 && (
          <div class="search-places search-recent">
            {recent.map((r) => (
              <button class="search-place" onClick={() => (rememberSearch(r), set(r))}>
                <Icon name="clock" size={13} /> {readableSearch(r)}
              </button>
            ))}
          </div>
        )}
        {jumps.length > 0 && <h3 class="search-sec">{inline && matchedAbove ? 'Not in the inbox' : 'Jump to'}</h3>}
        <JumpTo found={jumps} text={text} onGo={remember} />
        {curLoading && !curPage && <Loading label="Searching…" />}
        {curError && !curLoading && (
          <div class="search-error" role="alert">
            <Icon name="alert" size={16} />
            <span>Could not search: {curError}</span>
            <button type="button" class="btn ghost small" onClick={onRetry}>
              Retry
            </button>
          </div>
        )}
        {curPage && messagesShown && !visible.length && !top.length && !curLoading && !jumps.length && !matchedAbove && (
          <Empty icon="search" title="No matching messages">Only what your accounts have fetched is stored here, so older messages may exist on the network.</Empty>
        )}
        {!curLoading && curPage?.corrected && visible.length > 0 && (
          <p class="set-help search-note">
            Nothing matched “{readableSearch(typed)}”, so these are for <b>{readableSearch(scope ? setSearchOp(curPage.corrected, 'in', null) : curPage.corrected)}</b>.
          </p>
        )}
        {!curLoading && curPage?.mode === 'substring' && visible.length > 0 && <p class="set-help search-note">These match inside words, not whole words.</p>}
        {!curLoading && messagesShown && curPage?.limited && (
          <p class="set-help search-note">
            Ranked a selection of matches. <button class="link-btn" onClick={() => set(setSearchOp(q, 'sort', 'newest'))}>See all by date</button>
          </p>
        )}
        {top.length > 0 && (
          <>
            <h3 class="search-sec">Top matches</h3>
            <Results groups={best} why activeMsg={activeMsg} />
          </>
        )}
        {lead && <Results groups={groups.slice(0, 1)} why={parsed.relevance} activeMsg={activeMsg} />}
        {(tab === 'all' || tab === 'people') && people.length > 0 && (
          <>
            {tab === 'all' && <h3 class="search-sec">People</h3>}
            <Places found={people} max={tab === 'people' ? 12 : 3} />
          </>
        )}
        {tab === 'all' && <MailGroup q={q} />}
        {top.length > 0 && rest.length > 0 && <h3 class="search-sec">Newest</h3>}
        {tab === 'pictures' && <PictureGrid hits={visible} />}
        {hasQ && messagesShown && <Results groups={lead ? groups.slice(1) : groups} why={parsed.relevance} activeMsg={activeMsg} />}
        {(messagesShown || tab === 'pictures') &&
          !curLoading && curPage?.next &&
          (curMoreError ? (
            <div class="search-error" role="alert">
              <Icon name="alert" size={16} />
              <span>Could not load more results: {curMoreError}</span>
              <button type="button" class="btn ghost small" onClick={() => void more()}>
                Retry
              </button>
            </div>
          ) : (
            <MoreResults key={curPage.next} class="btn ghost small search-more" root={scrollRoot} busy={moreBusy} onMore={() => void more()} />
          ))}
        {messagesShown && curPage && !curLoading && !parsed.filename.length && <NetworkSearch key={asked} q={asked} local={[...curHits, ...top]} few={!curPage.next && visible.length < OFFER_UNDER} activeMsg={activeMsg} />}
      </div>
    </>
  );
}

/**
 * Full search results rendered directly inside the Inbox list while typing in the Inbox box (docs/search.md
 * "In the inbox"): same tabs, filter chips, ranking, pagination and network search as `SearchPane`, with no jump
 * or separate page when pressing Enter.
 */
export function InboxSearch({ q, setQ, submitSeq, skip, activeMsg }: { q: string; setQ: (next: string) => void; submitSeq: number; skip: Set<string>; activeMsg?: string }) {
  const [settled, setSettled] = useState(q);
  const [typing, setTyping] = useState(true);
  const [retrySeq, setRetrySeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastSubmit = useRef(submitSeq);
  const chipSent = useRef<string | null>(null);

  useLayoutEffect(() => {
    clearTimeout(pending.current);
    if (chipSent.current === q) {
      chipSent.current = null;
      return;
    }
    if (q === settled) return;
    pending.current = setTimeout(() => {
      setTyping(true);
      setSettled(q);
    }, TYPE_PAUSE_MS);
    return () => clearTimeout(pending.current);
  }, [q]);

  // Pressing Enter in the Inbox box upgrades the in-place search to a full search (no typing=1) or retries.
  useLayoutEffect(() => {
    if (submitSeq === lastSubmit.current) return;
    lastSubmit.current = submitSeq;
    clearTimeout(pending.current);
    setTyping(false);
    setSettled(q);
    setRetrySeq((n) => n + 1);
  }, [submitSeq]);

  const setFromChip = (next: string) => {
    clearTimeout(pending.current);
    chipSent.current = next;
    setQ(next);
    setTyping(false);
    setSettled(next);
  };

  return (
    <div class={`search-sidebar search-inline${busy ? ' searching' : ''}`}>
      <SearchBody
        q={settled}
        set={setFromChip}
        typing={typing}
        retrySeq={retrySeq}
        onRetry={() => {
          setTyping(false);
          setSettled(q);
          setRetrySeq((n) => n + 1);
        }}
        activeMsg={activeMsg}
        skip={skip}
        inline
        onLoading={setBusy}
      />
    </div>
  );
}

/** `onBack` when searching is a page (one conversation's): App knows where that goes back to. */
export default function SearchPane({ q, onBack, sidebar = false, activeMsg }: { q: string; onBack?: () => void; sidebar?: boolean; activeMsg?: string }) {
  const nav = useNavigation();
  placesRev.value;
  identitiesRev.value;
  const scope = scopeOf(q);
  // The box shows what you typed. A conversation scope is the chip below it, not an opaque id in the text.
  const typed = scope ? setSearchOp(q, 'in', null) : q;
  const [draft, setDraft] = useState(typed);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Only typing and taking a suggestion already updated the draft. Keep their caret and trailing
  // space. Chip edits, recent searches and Back must update the editable text as well as the route.
  const sent = useRef(q);
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  const set = (next: string, keepDraft = false) => {
    clearTimeout(pending.current);
    if (keepDraft) sent.current = next;
    else typedQ.current = null;
    nav.go({ view: 'search', q: next }, true);
  };
  // The query the pause after the last key sent, and a count of Enters that upgrade or retry that search.
  const typedQ = useRef<string | null>(null);
  const [entered, setEntered] = useState(0);
  // Finish syncing the route before another key or selection can change sent.current.
  useLayoutEffect(() => {
    if (q !== sent.current) (sent.current = q, setDraft(typed));
  }, [q]);
  // A chat's id in the box (opened before the chats had loaded) moves to the chip once they have.
  useLayoutEffect(() => {
    if (scope && searchOp(draft, 'in') === scope.id) setDraft(setSearchOp(draft, 'in', null));
  }, [scope?.id]);
  // The box's words as a query: an in: typed there replaces the chip's, and with none the chip's still holds.
  const full = (t: string) => (scope && !searchOp(t, 'in') ? setSearchOp(t, 'in', scope.id) : t);
  // A chat picked from in:'s suggestions comes in as its id: it becomes the chip at once, and the box keeps the words.
  const edit = (t: string) => {
    const id = searchOp(t, 'in');
    if (!id || !(db.conversations.has(id) || db.persons.has(id))) return setDraft(t);
    const words = setSearchOp(t, 'in', null);
    setDraft(words && /\s$/.test(t) ? words + ' ' : words);
    set(setSearchOp(words, 'in', id), true);
  };
  // As you type: the search goes out a moment after the last key, no Enter needed.
  useLayoutEffect(() => {
    const next = full(draft);
    if (next === q) return;
    pending.current = setTimeout(() => ((typedQ.current = next), set(next, true)), TYPE_PAUSE_MS);
    return () => clearTimeout(pending.current);
  }, [draft, scope?.id]);
  // The cursor starts in the box on a computer. A phone opens this page from a link, to read: its
  // keyboard would cover what was found. When deep-linked to a specific message in split search, keep focus on the chat.
  useEffect(() => {
    const el = box.current;
    if (!el || phone.value || (sidebar && activeMsg)) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const first = () => list.current?.querySelector<HTMLElement>('.search-jump-row, .search-hit')?.focus();
  const searchBox = (
    <SearchBox
      class="search-main"
      inputRef={box}
      value={draft}
      setValue={edit}
      onClear={() => {
        const next = full('');
        setDraft('');
        set(next);
      }}
      onDown={first}
      busy={busy}
      placeholder={scope ? `Search in ${scope.label}` : 'Search messages, people and places'}
      submit={(t) => {
        const next = full(t);
        rememberSearch(next);
        // Enter searches in full: inside words and corrections too, when typing found nothing, or retries after an error.
        const again = next === q && (typedQ.current === q || busy || !list.current?.querySelector('.search-hit'));
        typedQ.current = null;
        set(next, true);
        if (again) setEntered((n) => n + 1);
      }}
    />
  );
  return (
    <section class={`pane search-pane ${busy ? 'searching' : ''}${sidebar ? ' search-sidebar' : ''}`}>
      {sidebar ? (
        <>
          <header class="side-head search-side-head">
            <button class="icon-btn small search-back" data-track="pager: back button" onClick={onBack ?? (() => nav.back({ view: 'inbox' }))} aria-label="Back" title="Back">
              <Icon name="back" size={16} />
            </button>
            <h1>Search</h1>
          </header>
          <div class="search-side-bar">{searchBox}</div>
        </>
      ) : (
        <header class="conv-head search-head">
          <button class="icon-btn search-back" data-track="pager: back button" onClick={onBack ?? (() => nav.back({ view: 'inbox' }))} aria-label="Back" title="Back">
            <Icon name="back" />
          </button>
          {searchBox}
          <HeadOrb />
        </header>
      )}
      <SearchBody
        q={q}
        set={set}
        typing={typedQ.current === q}
        retrySeq={entered}
        onRetry={() => {
          typedQ.current = null;
          setEntered((n) => n + 1);
        }}
        activeMsg={activeMsg}
        onLoading={setBusy}
        listRef={list}
        onListKeyDown={(e) => walk(e, box.current)}
      />
    </section>
  );
}

/**
 * Desktop split-search sidebar: keeps Search in the left sidebar inside its own `NavigationScope`,
 * switching hits in place (`replace: true`) and keeping any open chat visible while refining filters.
 */
export function SearchSidebarPane({ q, activeMsg }: { q: string; activeMsg?: string }) {
  const nav = useMemo(
    () =>
      createNavigation({
        go: (next, replace) => {
          const cur = route.peek();
          if (cur.view === 'search' && next.view === 'search') {
            if (!next.conv && cur.conv && replace) return go({ ...next, conv: cur.conv, msg: cur.msg }, true);
            if (next.conv) return go(next, true);
          }
          go(next, replace);
        },
        back: () => {
          const cur = route.peek();
          const fallback: Route = cur.view === 'search' && cur.conv ? { view: 'inbox', conv: cur.conv } : { view: 'inbox' };
          back(fallback);
        },
        openMessage: (conv, msg) => {
          const cur = route.peek();
          go(cur.view === 'search' ? { view: 'search', q: cur.q, conv, msg } : { view: 'inbox', conv, msg }, cur.view === 'search');
          const next = route.peek();
          for (const h of openRouteHooks) h(next);
        },
      }),
    [],
  );
  return (
    <NavigationScope value={nav} class="sidebar-inner">
      <SearchPane q={q} sidebar activeMsg={activeMsg} onBack={() => nav.back({ view: 'inbox' })} />
    </NavigationScope>
  );
}

