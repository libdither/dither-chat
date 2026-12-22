import type * as P from '@dither-chat/protocol';
import { mailSearchable, NETWORKS, parseSearch, searchOp, searchOps, setSearchOp, toggleSearchOp } from '@dither-chat/protocol';
import type { ComponentType } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { clock, dayLabel } from '../format.ts';
import { authorName, communitiesOf, convLabel, faceOf, convTitle, netName, plainBody, plainMarkdown, resolveTokens, visibleConv } from '../model.ts';
import { absorbIdentities, accountsRev, api, back, convNamesRev, db, go, identitiesRev, mailRev, metaRev, openMessage, openProfile, placesRev } from '../state.ts';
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
import { hasOperators, namesMatch, typedWords } from '../inboxfilter.ts';
import { chipPopLeft } from '../searchpop.ts';
import { useScrollFade } from './scrollFade.ts';
import { memo } from './memo.ts';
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


const SORTS: [string | null, string][] = [
  [null, 'Top, then newest'],
  ['relevance', 'Best match'],
  ['newest', 'Newest'],
  ['oldest', 'Oldest'],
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

type Chip = 'from' | 'in' | 'date' | 'network' | 'more' | 'sort';

/**
 * One row of chips (docs/search.md, "In the app"): From, In, Date, Network, Mentions me, More, and the sort. Each opens
 * a picker; a set chip shows its value and an × that clears it. They edit operators in the text, as typing them would.
 */
function FilterBar({ q, set }: { q: string; set: (q: string) => void }) {
  metaRev.value; // the names on its chips, and your accounts' networks
  const [open, setOpen] = useState<Chip | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const rowFade = useScrollFade<HTMLDivElement>('x', row);
  const pop = useRef<HTMLDivElement>(null);
  useOverlay(() => setOpen(null), bar, !!open);
  useLayoutEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !bar.current?.contains(e.target as Node) && setOpen(null);
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const barEl = bar.current;
      const popEl = pop.current;
      const chipEl = barEl?.querySelector<HTMLElement>(`[data-chip="${open}"]`);
      if (!barEl || !popEl || !chipEl) return;
      const br = barEl.getBoundingClientRect();
      const cr = chipEl.getBoundingClientRect();
      const parsedPad = parseFloat(getComputedStyle(barEl).paddingLeft);
      const pad = Number.isFinite(parsedPad) ? parsedPad : 16;
      const left = chipPopLeft({
        chipLeft: cr.left - br.left,
        chipRight: cr.right - br.left,
        barWidth: br.width,
        popWidth: popEl.offsetWidth,
        pad,
        alignRight: open === 'sort',
      });
      popEl.style.left = `${left}px`;
    };
    place();
    const rowEl = row.current;
    window.addEventListener('resize', place);
    rowEl?.addEventListener('scroll', place, { passive: true });
    return () => {
      window.removeEventListener('resize', place);
      rowEl?.removeEventListener('scroll', place);
    };
  }, [open, q]);
  const apply = (next: string) => (set(next), setOpen(null));
  const scoped = !!scopeOf(q);
  const from = searchOp(q, 'from');
  const place = scoped ? null : searchOp(q, 'in');
  const date = dateLabel(q);
  const nets = searchOps(q, 'network');
  const mine = [...new Set([...db.accounts.values()].map((a) => a.network))].filter((n) => (NETWORKS as readonly string[]).includes(n)) as P.Network[];
  const more = MORE.filter(([op, v]) => (op === 'is' ? searchOps(q, 'is').includes(v) : searchOps(q, 'has').includes(v)));
  const moreShown = MORE.filter(([op, v]) => op !== 'is' || v !== 'deleted' || (retention.value.adversarial && retention.value.show !== 'hidden'));
  const sortNow = searchOp(q, 'sort')?.toLowerCase() ?? null;
  const sortEntry = SORTS.find(([v]) => v === sortNow);
  const sortActive = sortEntry && sortEntry[0] !== null ? sortEntry[1] : null;
  const chip = (key: Chip, label: string, value: string | null, clear: () => string, extra = '', clearLabel = `Clear ${label}`) => (
    <span class={`search-chip ${value ? 'on' : ''} ${extra}`} data-chip={key}>
      <button class="search-chip-main" aria-expanded={open === key} onClick={() => setOpen(open === key ? null : key)}>
        {value ? value : label} <Icon name="chevronDown" size={11} />
      </button>
      {value && (
        <button class="search-chip-x" aria-label={clearLabel} onClick={() => apply(clear())}>
          <Icon name="x" size={11} />
        </button>
      )}
    </span>
  );
  const name = (v: string | null) => (v && db.conversations.get(v) ? convTitle(db.conversations.get(v)!) : v);
  return (
    <div class="search-chips" ref={bar}>
      <div class="search-chip-row" ref={rowFade}>
        {chip('from', 'From', from && `From: ${from.startsWith('per_') ? db.persons.get(from)?.name ?? 'Unknown person' : from}`, () => setSearchOp(q, 'from', null))}
        {!scoped && chip('in', 'In', place && `In: ${name(place)}`, () => setSearchOp(q, 'in', null))}
        {chip('date', 'Date', date, () => setOps(q, { during: null, after: null, before: null }))}
        {mine.length > 1 && chip('network', 'Network', nets.length ? nets.map((n) => netName(n as P.Network)).join(', ') : null, () => setSearchOp(q, 'network', null))}
        <span class={`search-chip ${searchOp(q, 'mentions')?.toLowerCase() === 'me' ? 'on' : ''}`}>
          <button class="search-chip-main" onClick={() => set(setSearchOp(q, 'mentions', searchOp(q, 'mentions')?.toLowerCase() === 'me' ? null : 'me'))}>
            <Icon name="at" size={12} /> Mentions me
          </button>
        </span>
        {chip('more', 'More', more.length ? more.map(([, , l]) => l).join(', ') : null, () => more.reduce((t, [op, v]) => (op === 'is' ? toggleSearchOp(t, 'is', v) : setSearchOp(t, 'has', null)), q))}
        {chip('sort', SORTS[0][1], sortActive, () => setSearchOp(q, 'sort', null), 'search-chip-sort', 'Reset sort')}
      </div>
      {open && (
        <div class="search-chip-pop" ref={pop} data-overlay="" role="dialog">
          {open === 'from' && <NamePick kinds={['person']} placeholder="Someone’s name" pick={(v) => apply(setSearchOp(q, 'from', v))} />}
          {open === 'in' && <NamePick kinds={['place', 'community']} placeholder="A chat, channel or server" pick={(v) => apply(setSearchOp(q, 'in', v))} />}
          {open === 'date' && (
            <div class="search-pick">
              {DATES.map(([label, ops]) => (
                <button class={`search-pick-row ${date === label ? 'on' : ''}`} onClick={() => apply(setOps(q, ops()))}>
                  {label}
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
              {mine.map((n) => (
                <button class={`search-pick-row ${nets.includes(n) ? 'on' : ''}`} onClick={() => set(toggleSearchOp(q, 'network', n))}>
                  <NetBadge network={n} size={14} /> {netName(n)} {nets.includes(n) && <Icon name="check" size={13} />}
                </button>
              ))}
            </div>
          )}
          {open === 'more' && (
            <div class="search-pick">
              {moreShown.map(([op, v, label]) => {
                const on = more.some(([o, x]) => o === op && x === v);
                return (
                  <button class={`search-pick-row ${on ? 'on' : ''}`} onClick={() => set(toggleSearchOp(q, op, v))}>
                    {label} {on && <Icon name="check" size={13} />}
                  </button>
                );
              })}
            </div>
          )}
          {open === 'sort' && (
            <div class="search-pick">
              {SORTS.map(([v, label]) => (
                <button class={`search-pick-row ${v === sortNow ? 'on' : ''}`} onClick={() => apply(setSearchOp(q, 'sort', v))}>
                  {label} {v === sortNow && <Icon name="check" size={13} />}
                </button>
              ))}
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
  if (!found.length) return null;
  return (
    <div class="search-jump">
      {found.map((j) => (
        <button class="search-jump-row" data-track={`search: jump (${j.kind})`} onClick={() => (onGo(), go(j.to))}>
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
  metaRev.value;
  const persons = found.slice(0, max);
  if (!persons.length) return null;
  return (
    <div class="search-places">
      {persons.map(({ id, match }) => {
        const i = db.identities.get(id);
        const p = i?.personId ? db.persons.get(i.personId) : undefined;
        return (
          <Menuable build={() => (p ? personMenu(p) : identityMenu(id))}>{(ctx) => <button class="search-place" onClick={() => openProfile(id)} {...ctx}>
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
  const pics = hits.flatMap((h) => h.message.attachments.filter((a) => a.kind === 'image').map((a) => ({ a, m: h.message })));
  if (!pics.length) return null;
  return (
    <div class="search-pictures">
      {pics.map(({ a, m }) => (
        <button class="search-picture" title={`${authorName(m.authorId)} · ${dayLabel(m.ts)}`} onClick={() => openMessage(m.conversationId, m.id)}>
          <img src={a.url} alt={a.alt ?? a.name ?? ''} loading="lazy" decoding="async" />
        </button>
      ))}
    </div>
  );
}

/** A hit, or a line of what was said around it. */
const Line = memo(function Line({ m, hit, snippet, why }: { m: P.MessageView; hit?: boolean; snippet?: string; why?: string }) {
  convNamesRev.value;
  identitiesRev.value;
  accountsRev.value;
  const c = db.conversations.get(m.conversationId)!;
  const open = () => openMessage(c.id, m.id);
  if (!hit)
    return (
      <button class="search-ctx" tabIndex={-1} onClick={open}>
        <b>{authorName(m.authorId)}</b> <span>{plainBody(m.body, m.network) || (m.attachments.length ? `${m.attachments.length} file${m.attachments.length > 1 ? 's' : ''}` : '')}</span>
      </button>
    );
  return (
    <Menuable build={() => messageMenu(m)}>{(ctx) => <button class="search-hit" onClick={open} {...ctx}>
      <Avatar id={faceOf(m.authorId).id || m.id} name={authorName(m.authorId)} url={faceOf(m.authorId).url} size={30} network={m.network} />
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

const Results = memo(function Results({ groups, why }: { groups: SearchGroup[]; why?: boolean }) {
  metaRev.value;
  const ctx = (ms: P.MessageView[] | undefined) => ms?.map((m) => <Line key={m.id} m={m} />);
  return (
    <>
      {groups.map(({ conversationId, hits }, gi) => {
        const c = db.conversations.get(conversationId)!;
        const com = communitiesOf(c)[0];
        return (
          <section key={`${c.id}:${gi}`} class="search-group">
            <button class="search-group-head" tabIndex={-1} onClick={() => go(homeRoute(c))}>
              <NetGlyph network={c.network} size={12} /> {c.shape === 'direct' ? convTitle(c) : convLabel(c)}
              {com && <small>{com.name}</small>}
            </button>
            {hits.map((h) => (
              <div key={h.message.id} class="search-block">
                {ctx(h.before)}
                <Line key={h.message.id} m={h.message} hit snippet={h.snippet} why={why ? h.why : undefined} />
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
  const [Group, setGroup] = useState<ComponentType<{ q: string }> | null>(null);
  useEffect(() => {
    if (on && !Group) preloadMail().then((m) => setGroup(() => m.MailSearchGroup), () => {});
  }, [on]);
  return on && Group ? <Group q={q} /> : null;
}

/** Under this many of the hub's own hits, the networks are offered first thing, not only at the end. */
const OFFER_UNDER = 5;

const RANKED: Record<P.NetSearchView['ranked'], string> = { jev: 'Ordered by jev', keyword: 'Ordered by keywords', local: 'Ordered by your own messages' };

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
function NetworkSearch({ q, local, few }: { q: string; local: P.SearchHit[]; few: boolean }) {
  placesRev.value;
  identitiesRev.value;
  const nets = searchableNetworks();
  const [view, setView] = useState<P.NetSearchView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The query each answer is for, so one that comes back after the query changed is dropped.
  const current = useRef(q);
  current.current = q;
  const absorb = (v: P.NetSearchView) => absorbIdentities(v.identities, { quietUnasked: true });
  useEffect(() => {
    setView(null);
    setError(null);
    setBusy(false);
  }, [q]);
  // Follow it while any place is still being asked; a new query or leaving the page stops it.
  useEffect(() => {
    if (!view?.running) return;
    let live = true;
    const id = view.id;
    const t = setInterval(() => {
      api<P.NetSearchView>(`/api/search/network/${id}`).then(
        (v) => {
          if (!live || current.current !== q) return;
          absorb(v);
          setView(v);
        },
        (e) => {
          if (!live) return;
          setError(e.status === 404 ? 'That search is over. Search again.' : e.message);
          setView((v) => v && { ...v, running: false });
        },
      );
    }, 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [view?.id, view?.running, q]);
  if (!nets.length || !q.trim()) return null;
  const send = async (path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    const asked = q;
    try {
      const v = await api<P.NetSearchView>(path, { body });
      if (current.current !== asked) return;
      absorb(v);
      setView(v);
    } catch (e: any) {
      if (current.current === asked) setError(e.status === 404 ? 'That search is over. Search again.' : e.message);
    } finally {
      if (current.current === asked) setBusy(false);
    }
  };
  const start = () => send('/api/search/network', { q });
  const more = () => view && send(`/api/search/network/${view.id}/more`, {});
  const shownHere = new Set(local.map((h) => h.message.id));
  const hits = (view?.hits ?? []).filter((h) => {
    const c = db.conversations.get(h.message.conversationId);
    return !shownHere.has(h.message.id) && c && visibleConv(c);
  });
  const names = andList(nets.map(netName));
  const finished = view && !view.running && view.places.length > 0;
  return (
    <section class={`net-search ${few && !view ? 'offer' : ''}`} aria-label="On the networks">
      <h3 class="net-search-head">
        <Icon name="globe" size={14} /> On the networks
        {view && view.places.length > 0 && <small>{RANKED[view.ranked]}</small>}
      </h3>
      {!view && (
        <>
          {few && <p class="set-help net-search-why">Only what your accounts have fetched is stored here. {names} can search their own servers for the rest.</p>}
          <button class={`btn small ${few ? 'primary' : 'ghost'} net-search-go`} disabled={busy} onClick={() => void start()}>
            <Icon name="search" size={13} /> Search {names} too
          </button>
        </>
      )}
      {((busy && !view) || (view?.running && !view.places.length)) && <Loading inline label="Choosing where to look…" />}
      {view && view.places.length > 0 && (
        <ul class="ns-places" aria-live="polite">
          {view.places.map((p) => (
            <NetPlace p={p} jev={view.ranked === 'jev'} />
          ))}
        </ul>
      )}
      {view?.note && <p class="set-help net-search-note">{view.note}</p>}
      {error && (
        <p class="set-help net-search-note net-search-error" role="alert">
          {error}
        </p>
      )}
      <Results groups={searchGroups([], hits, false).groups} />
      {finished && !hits.length && <p class="set-help net-search-note">{view.hits.length ? 'Nothing new: what they found is already above.' : 'Nothing found there.'}</p>}
      {view && view.left > 0 && view.places.length > 0 && (
        <button class="btn ghost small search-more" disabled={busy} onClick={() => void more()}>
          Search {view.left} more place{view.left === 1 ? '' : 's'}
        </button>
      )}
    </section>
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
const INBOX_HITS = 3;

const EMPTY_HITS: P.SearchHit[] = [];

/**
 * What the inbox finds beyond its own rows while you type in its box (docs/search.md "In the inbox"): places it does
 * not list (a server's channels, a hidden chat, a community), from what the app holds, and the newest few messages,
 * asked of the hub a moment after the last key. `skip`: what the inbox's rows already stand for.
 */
export function InboxFound({ q, skip, onFull }: { q: string; skip: Set<string>; onFull: () => void }) {
  placesRev.value;
  identitiesRev.value;
  const targets = useMemo(jumpTargets, []);
  const words = typedWords(q);
  const text = words.join(' ');
  // By the inbox's rule (every word starts a word of the name), not Jump to's looser one, so the two lists agree.
  const elsewhere = hasOperators(q)
    ? []
    : jumpMatches(targets, text, 24)
        .filter((j) => namesMatch([j.label, ...(j.also ?? [])], words) && !skip.has(j.key) && !(j.person && skip.has(j.person.id)) && !(j.conv && skip.has(j.conv.id)))
        .slice(0, 4);
  const [page, setPage] = useState<{ q: string; p: P.SearchPage } | null>(null);
  const [error, setError] = useState<{ q: string; msg: string } | null>(null);
  const [retryN, setRetryN] = useState(0);
  const retrying = useRef(false);
  useEffect(() => {
    if (!q.trim()) return;
    const ctl = new AbortController();
    const asked = searchOp(q, 'sort') ? q : setSearchOp(q, 'sort', 'newest');
    const delay = retrying.current ? 0 : TYPE_PAUSE_MS;
    retrying.current = false;
    // typing=1: the hub skips its slow fallbacks (the scan inside words, the spelling fix), as the search page does as
    // you type; Full results runs them.
    const t = setTimeout(() => {
      api<P.SearchPage>(`/api/search?q=${encodeURIComponent(asked)}&limit=${INBOX_HITS}&typing=1`, { signal: ctl.signal }).then(
        (p) => {
          if (ctl.signal.aborted) return;
          absorbIdentities(p.identities, { quietUnasked: true });
          setError(null);
          setPage({ q, p });
        },
        (e) => {
          if (ctl.signal.aborted) return;
          setError({ q, msg: (e as Error)?.message || 'Search failed' });
        },
      );
    }, delay);
    // A newer key gives up this one's ask, sent or not.
    return () => (clearTimeout(t), ctl.abort());
  }, [q, retryN]);
  const fresh = page?.q === q;
  const err = error?.q === q ? error.msg : null;
  const waiting = !fresh && !err;
  const hits = (err ? [] : (page?.p.hits ?? [])).filter((h) => {
    const c = db.conversations.get(h.message.conversationId);
    return !!c && visibleConv(c);
  });
  return (
    <div class={`inbox-found ${waiting ? 'waiting' : ''}`}>
      {elsewhere.length > 0 && (
        <>
          <h3 class="search-sec">Not in the inbox</h3>
          <JumpTo found={elsewhere} text={text} onGo={() => rememberSearch(q)} />
        </>
      )}
      <div class="inbox-found-head">
        <h3 class="search-sec">Messages</h3>
        <button class="link-btn inbox-found-full" data-track="inbox search: full results" onClick={onFull}>
          Full results
        </button>
      </div>
      {err && (
        <div class="inbox-found-error" role="alert">
          <span>Could not search: {err}</span>
          <button
            type="button"
            class="link-btn"
            onClick={() => {
              retrying.current = true;
              setError(null);
              setRetryN((n) => n + 1);
            }}
          >
            Retry
          </button>
        </div>
      )}
      {!err && !page && <p class="inbox-found-note">Searching…</p>}
      {!err && page && !hits.length && fresh && <p class="inbox-found-note">No messages found yet. Full results looks inside words too.</p>}
      {hits.map((h) => {
        const m = h.message;
        const c = db.conversations.get(m.conversationId)!;
        const com = c.shape === 'direct' ? undefined : communitiesOf(c)[0];
        return (
          <Menuable build={() => messageMenu(m)}>{(ctx) => <button class="inbox-hit" data-track="inbox search: message" onClick={() => (rememberSearch(q), openMessage(c.id, m.id))} {...ctx}>
            <Avatar id={faceOf(m.authorId).id || m.id} name={authorName(m.authorId)} url={faceOf(m.authorId).url} size={28} network={m.network} />
            <span class="inbox-hit-main">
              <span class="inbox-hit-top">
                <span class="inbox-hit-where">
                  {c.shape === 'direct' ? convTitle(c) : `${convLabel(c)}${com ? ` · ${com.name}` : ''}`}
                  {c.shape !== 'direct' && <> · {authorName(m.authorId)}</>}
                </span>
                <span class="inbox-hit-time">{dayLabel(m.ts)}</span>
              </span>
              <span class="inbox-hit-body"><Snippet text={h.snippet ?? ''} network={m.network} /></span>
            </span>
          </button>}</Menuable>
        );
      })}
      {fresh && page!.p.next && (
        <button class="btn ghost small inbox-found-more" data-track="inbox search: more" onClick={onFull}>
          More messages
        </button>
      )}
    </div>
  );
}

/** `onBack` when searching is a page (one conversation's): App knows where that goes back to. */
export default function SearchPane({ q, onBack }: { q: string; onBack?: () => void }) {
  placesRev.value;
  identitiesRev.value;
  const [page, setPage] = useState<P.SearchPage | null>(null);
  const [hits, setHits] = useState<P.SearchHit[]>(EMPTY_HITS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const scope = scopeOf(q);
  // The box shows what you typed. A conversation scope is the chip below it, not an opaque id in the text.
  const typed = scope ? setSearchOp(q, 'in', null) : q;
  const [draft, setDraft] = useState(typed);
  const box = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const tabsFade = useScrollFade<HTMLElement>('x');
  // Only typing and taking a suggestion already updated the draft. Keep their caret and trailing
  // space. Chip edits, recent searches and Back must update the editable text as well as the route.
  const sent = useRef(q);
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  const set = (next: string, keepDraft = false) => {
    clearTimeout(pending.current);
    if (keepDraft) sent.current = next;
    else typedQ.current = null;
    go({ view: 'search', q: next }, true);
  };
  const absorb = (p: P.SearchPage) => absorbIdentities(p.identities, { quietUnasked: true });
  const parsed = parseSearch(q);
  const kind = TAB_HAS[tab];
  const asked = kind && !parsed.has.includes(kind) ? `${q} has:${kind}` : q;
  // typing: sent as you type, so the hub skips the slow fallbacks (inside words, corrections) that Enter asks for.
  const ask = (query: string, cursor?: string, typing = false, signal?: AbortSignal) =>
    api<P.SearchPage>(
      `/api/search?q=${encodeURIComponent(query)}&context=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}${typing ? '&typing=1' : ''}`,
      signal ? { signal } : undefined,
    );
  // The query the pause after the last key sent, and a count of Enters that ask again for what typing left empty.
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
  // The cursor starts in the box on a computer. A phone opens this page from Full results or a link, to read: its
  // keyboard would cover what was found.
  useEffect(() => {
    const el = box.current;
    if (!el || phone.value) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    if (!q.trim()) {
      setPage(null);
      setHits((h) => (h.length ? EMPTY_HITS : h));
      setError(null);
      setMoreError(null);
      setLoading(false);
      return;
    }
    const ctl = new AbortController();
    let live = true;
    setLoading(true);
    setError(null);
    setMoreError(null);
    // What was found for the last query stays, dimmed, until this one's answer replaces it.
    ask(asked, undefined, typedQ.current === q, ctl.signal)
      .then((p) => {
        if (!live || ctl.signal.aborted) return;
        absorb(p);
        setPage(p);
        setHits(p.hits);
      })
      .catch((e) => {
        if (!live || ctl.signal.aborted) return;
        setPage(null);
        setHits(EMPTY_HITS);
        setError((e as Error)?.message || 'Search failed');
      })
      .finally(() => live && !ctl.signal.aborted && setLoading(false));
    return () => {
      live = false;
      ctl.abort();
    };
  }, [asked, entered]);
  const [moreBusy, setMoreBusy] = useState(false);
  const asking = useRef<string | null>(null);
  const current = useRef(asked);
  current.current = asked;
  const more = async () => {
    const from = page;
    const was = asked;
    if (!from?.next || asking.current) return;
    asking.current = was;
    setMoreBusy(true);
    setMoreError(null);
    try {
      // A corrected search pages on as corrected.
      const p = await ask(from.corrected ?? was, from.next);
      if (current.current !== was) return; // another search since
      absorb(p);
      setPage({ ...p, corrected: from.corrected, top: from.top });
      setHits((h) => [...h, ...p.hits]);
    } catch (e) {
      if (current.current === was) setMoreError((e as Error)?.message || 'Could not load more results');
    } finally {
      asking.current = null;
      setMoreBusy(false);
    }
  };
  const hasQ = !!q.trim();
  const curPage = hasQ ? page : null;
  const curHits = hasQ ? hits : EMPTY_HITS;
  const curLoading = hasQ && loading;
  const curError = hasQ ? error : null;
  const curMoreError = hasQ ? moreError : null;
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
  const jumpAll = scope || (tab === 'all' && hasOperators(q)) ? [] : jumpMatches(targets, text, 40);
  const jumps = tab === 'all' ? jumpAll.slice(0, phone.value ? 2 : 3) : tab === 'people' ? jumpAll.filter((j) => j.kind === 'person') : tab === 'chats' ? jumpAll.filter((j) => j.kind !== 'person') : [];
  const jumped = new Set(jumps.map((j) => j.key));
  // Keep a complete message above slower People and Mail results, even when there is no ranked section.
  const { best, groups } = searchGroups(top, rest, parsed.relevance);
  const lead = tab === 'all' && !top.length && groups.length > 0;
  const people = (curPage?.people ?? []).filter(({ id }) => !jumped.has(db.identities.get(id)?.personId ?? id));
  const recent = !hasQ ? recentSearches() : [];
  const first = () => list.current?.querySelector<HTMLElement>('.search-jump-row, .search-hit')?.focus();
  const remember = () => rememberSearch(q);
  const messagesShown = tab === 'all' || tab === 'messages' || tab === 'links' || tab === 'files';
  return (
    <section class={`pane search-pane ${curLoading ? 'searching' : ''}`}>
      <header class="conv-head search-head">
        <button class="icon-btn search-back" data-track="pager: back button" onClick={onBack ?? (() => back({ view: 'inbox' }))} aria-label="Back" title="Back">
          <Icon name="back" />
        </button>
        <SearchBox
          class="search-main"
          inputRef={box}
          value={draft}
          setValue={edit}
          onClear={() => {
            const next = full('');
            setDraft('');
            if (!next.trim()) {
              setPage(null);
              setHits(EMPTY_HITS);
              setError(null);
              setMoreError(null);
              setLoading(false);
            }
            set(next);
          }}
          onDown={first}
          busy={curLoading}
          placeholder={scope ? `Search in ${scope.label}` : 'Search messages, people and places'}
          submit={(t) => {
            const next = full(t);
            rememberSearch(next);
            // Enter searches in full: inside words and corrections too, when typing found nothing, or retries after an error.
            const again = next === q && (!!error || (typedQ.current === q && !!page && !page.hits.length));
            typedQ.current = null;
            set(next, true);
            if (again) setEntered((n) => n + 1);
          }}
        />
        <HeadOrb />
      </header>
      {scope && (
        <div class="search-scope">
          <button class="chip-btn on" title="Search everywhere instead" onClick={() => set(setSearchOp(q, 'in', null))}>
            {scope.network ? <NetGlyph network={scope.network} size={11} /> : <Icon name="user" size={12} />} In {scope.label} <Icon name="x" size={12} />
          </button>
        </div>
      )}
      {hasQ && (
        <nav class="search-tabs" role="tablist" ref={tabsFade}>
          {TABS.filter(([t]) => !scope || (t !== 'people' && t !== 'chats')).map(([t, label]) => (
            <button role="tab" aria-selected={tab === t} class={tab === t ? 'on' : ''} data-track={`search: tab (${t})`} onClick={() => setTab(t)}>
              {label}
            </button>
          ))}
        </nav>
      )}
      {hasQ && <FilterBar q={q} set={set} />}
      <div class="search-results" ref={list} onKeyDown={(e) => walk(e, box.current)} onClickCapture={(e) => (e.target as HTMLElement).closest('.search-hit, .search-ctx, .search-place, .search-picture') && remember()}>
        {!hasQ && (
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
        {jumps.length > 0 && <h3 class="search-sec">Jump to</h3>}
        <JumpTo found={jumps} text={text} onGo={remember} />
        {curLoading && !curPage && <Loading label="Searching…" />}
        {curError && !curLoading && (
          <div class="search-error" role="alert">
            <Icon name="alert" size={16} />
            <span>Could not search: {curError}</span>
            <button
              type="button"
              class="btn ghost small"
              onClick={() => {
                typedQ.current = null;
                setEntered((n) => n + 1);
              }}
            >
              Retry
            </button>
          </div>
        )}
        {curPage && messagesShown && !visible.length && !top.length && !curLoading && !jumps.length && <Empty icon="search" title="No matching messages">Only what your accounts have fetched is stored here, so older messages may exist on the network.</Empty>}
        {curPage?.corrected && visible.length > 0 && (
          <p class="set-help search-note">
            Nothing matched “{readableSearch(typed)}”, so these are for <b>{readableSearch(scope ? setSearchOp(curPage.corrected, 'in', null) : curPage.corrected)}</b>.
          </p>
        )}
        {curPage?.mode === 'substring' && visible.length > 0 && <p class="set-help search-note">These match inside words, not whole words.</p>}
        {messagesShown && curPage?.limited && (
          <p class="set-help search-note">
            Ranked a selection of matches. <button class="link-btn" onClick={() => set(setSearchOp(q, 'sort', 'newest'))}>See all by date</button>
          </p>
        )}
        {top.length > 0 && (
          <>
            <h3 class="search-sec">Top matches</h3>
            <Results groups={best} why />
          </>
        )}
        {lead && <Results groups={groups.slice(0, 1)} why={parsed.relevance} />}
        {(tab === 'all' || tab === 'people') && people.length > 0 && (
          <>
            {tab === 'all' && <h3 class="search-sec">People</h3>}
            <Places found={people} max={tab === 'people' ? 12 : 3} />
          </>
        )}
        {tab === 'all' && <MailGroup q={q} />}
        {top.length > 0 && rest.length > 0 && <h3 class="search-sec">Newest</h3>}
        {tab === 'pictures' && <PictureGrid hits={visible} />}
        {hasQ && messagesShown && <Results groups={lead ? groups.slice(1) : groups} why={parsed.relevance} />}
        {(messagesShown || tab === 'pictures') &&
          curPage?.next &&
          (curMoreError ? (
            <div class="search-error" role="alert">
              <Icon name="alert" size={16} />
              <span>Could not load more results: {curMoreError}</span>
              <button type="button" class="btn ghost small" onClick={() => void more()}>
                Retry
              </button>
            </div>
          ) : (
            <MoreResults key={curPage.next} class="btn ghost small search-more" root=".search-results" busy={moreBusy} onMore={() => void more()} />
          ))}
        {messagesShown && curPage && !curLoading && !parsed.filename.length && <NetworkSearch q={asked} local={[...curHits, ...top]} few={!curPage.next && visible.length < OFFER_UNDER} />}
      </div>
    </section>
  );
}

