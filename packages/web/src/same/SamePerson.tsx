/**
 * Same person? (docs/same-person.md): people the hub thinks may be one person on several accounts, strongest first,
 * each with why. Merge, Not the same, or Later; strong ones can be merged together after a look down the list. Opened
 * from the People header; loaded only then (its own chunk). Nothing is merged without a click.
 */
import type * as P from '@dither-chat/protocol';
import { MATCH_FAINT, MATCH_SHOWN, MATCH_STRONG } from '@dither-chat/protocol';
import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ago } from '../format.ts';
import { netName } from '../model.ts';
import { api, eventHooks, go, toast } from '../state.ts';
import { Avatar, Empty, Modal, NetBadge, openAdversarial } from '../ui/bits.tsx';
import { Icon } from '../ui/icons.tsx';
import { Loading } from '../ui/Loader.tsx';
import { compareRanked, components, nextCardAfterRemoval, pairCloseness, type SortBy } from './merge.ts';
import { hashPictures } from './pictures.ts';
import './SamePerson.css';

type Filter = 'all' | 'strong' | 'groups';

type UndoEntry =
  | { id: number; kind: 'merge'; label: string; keys: string[]; undoId: Promise<string | null> }
  | { id: number; kind: 'decide'; label: string; key: string; keys: string[] };

const SORT_KEY = 'dither.same.sort';
const INITIAL_CARDS = 30;
const CARD_STEP = 30;
const readSort = (): SortBy => {
  try {
    const v = localStorage.getItem(SORT_KEY);
    if (v === 'relevance' || v === 'closest' || v === 'odds') return v;
  } catch {}
  return 'relevance';
};
const groupCardKey = (g: P.MatchGroup) => `grp:${g.sides.join('+')}`;
const inCircle = (s: P.MatchSide) => !!s.direct || (s.closeness ?? 0) > 0;
const normTok = (v: string | null | undefined) => (v ?? '').replace(/^@/, '').replace(/:.*$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const sideTokens = (s: P.MatchSide): Set<string> => {
  const out = new Set<string>();
  const n = normTok(s.name);
  if (n.length >= 3) out.add(n);
  for (const i of s.identities) {
    const h = normTok(i.handle);
    if (h.length >= 3 && !/^\d+$/.test(h)) {
      out.add(h);
      const bare = h.replace(/\d+$/, '');
      if (bare.length >= 4) out.add(bare);
    }
    const nm = normTok(i.name);
    if (nm.length >= 3) out.add(nm);
  }
  return out;
};

const KIND: Record<P.MatchEvidenceKind, { icon: string; label: string }> = {
  claims: { icon: 'link', label: 'Profile link' },
  contact: { icon: 'phone', label: 'Same contact' },
  bridge: { icon: 'merge', label: 'Bridge' },
  picture: { icon: 'image', label: 'Picture' },
  name: { icon: 'idBadge', label: 'Name' },
  friends: { icon: 'users', label: 'Friends' },
  bio: { icon: 'fileText', label: 'Bio' },
  handoff: { icon: 'repeat', label: 'Chats' },
  model: { icon: 'sparkles', label: 'jev' },
  against: { icon: 'alert', label: 'Against' },
};

const pct = (p: number) => `${Math.round(p * 100)}%`;

/** The list's bands, likeliest first: a heading where each starts. */
const BANDS: { min: number; title: string }[] = [
  { min: MATCH_STRONG, title: 'Almost surely one person' },
  { min: 0.6, title: 'Likely' },
  { min: MATCH_SHOWN, title: 'Maybe' },
  { min: MATCH_FAINT, title: 'Faint' },
];
const bandOf = (p: number) => BANDS.findIndex((b) => p >= b.min);
const range = (i: number) => `${pct(BANDS[i].min)}${i ? ` to ${pct(BANDS[i - 1].min)}` : ' or more'}`;

/** Pairs in bands (when sorted by odds), a heading where each band starts. */
function Banded({ pairs, banded, card }: { pairs: P.MatchSuggestion[]; banded: boolean; card: (s: P.MatchSuggestion) => preact.ComponentChildren }) {
  let at = -1;
  return (
    <>
      {pairs.map((s) => {
        const b = banded ? bandOf(s.p) : -1;
        const head = banded && b !== at;
        at = b;
        return (
          <Fragment key={s.key}>
            {head && (
              <h3 class="sp-band">
                {BANDS[b].title} <small>{range(b)}</small>
              </h3>
            )}
            {card(s)}
          </Fragment>
        );
      })}
    </>
  );
}

/** A bridge's stand-in on Matrix (@discord_123:server): what it stands for, not its id. */
const BRIDGED: Record<string, P.Network> = { discord: 'discord', telegram: 'telegram', signal: 'signal', whatsapp: 'whatsapp', instagram: 'messenger', facebook: 'messenger', twitter: 'x' };
function idLabel(i: P.MatchSide['identities'][number]): string {
  const b = i.network === 'matrix' ? /^@([a-z]+)_[^:]+:(.+)$/.exec(i.handle ?? '') : null;
  if (b && BRIDGED[b[1]]) return `${netName(BRIDGED[b[1]])}, through a bridge`;
  return i.handle && i.network !== 'email' ? i.handle : (i.name ?? netName(i.network));
}

export default function SamePerson({ onBack }: { onBack: () => void }) {
  const [view, setView] = useState<P.MatchesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [circleOnly, setCircleOnly] = useState(false);
  const [sort, setSort] = useState<SortBy>(readSort);
  const [q, setQ] = useState('');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [hashing, setHashing] = useState<number | null>(null);
  const [review, setReview] = useState(false);
  const [zoomPair, setZoomPair] = useState<P.MatchSuggestion | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [faintOpen, setFaintOpen] = useState(false);
  const [shownCount, setShownCount] = useState(INITIAL_CARDS);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [undoing, setUndoing] = useState(false);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const pinRef = useRef<{ nextKey: string; targetTop: number } | null>(null);
  const orderedRef = useRef<string[]>([]);
  const focusRef = useRef<string | null>(null);
  focusRef.current = focusKey;
  const shownCountRef = useRef(shownCount);
  shownCountRef.current = shownCount;
  const undoStackRef = useRef<UndoEntry[]>([]);
  undoStackRef.current = undoStack;
  const undoSeq = useRef(0);
  const undoBusy = useRef<Set<number>>(new Set());
  const inFlightKeys = useRef<Set<string>>(new Set());

  const pickSort = (next: SortBy) => {
    setSort(next);
    try {
      localStorage.setItem(SORT_KEY, next);
    } catch {}
  };

  const load = (refresh = false) => {
    if (timer.current) clearTimeout(timer.current);
    (refresh ? api<P.MatchesView>('/api/matches/refresh', { method: 'POST' }) : api<P.MatchesView>('/api/matches'))
      .then((v) => {
        if (!alive.current) return;
        setError(null);
        setView(v);
        setHidden(new Set(inFlightKeys.current));
        // Live socket `matches` event reloads immediately when the run finishes; keep a slow safety fallback.
        if (v.running) timer.current = setTimeout(() => load(), 15_000);
      })
      .catch((e) => alive.current && setError((e as Error).message));
  };
  useEffect(() => {
    alive.current = true;
    load();
    const onEv = (ev: P.ClientEvent) => {
      if (ev.t === 'matches') load();
    };
    eventHooks.add(onEv);
    return () => {
      alive.current = false;
      eventHooks.delete(onEv);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  // Pictures the hub wants hashed: defer slightly so initial card paint finishes uncontended.
  useEffect(() => {
    if (!view?.picturesWaiting || hashing !== null) return;
    let cancelled = false;
    const start = () => {
      if (cancelled || !alive.current) return;
      setHashing(0);
      void hashPictures(
        () => alive.current,
        (n) => alive.current && setHashing(n),
      )
        .catch(() => {})
        .finally(() => {
          if (!alive.current) return;
          setHashing(null);
          // A run with the new hashes in it: the hub's own after them comes only once they settle.
          load(true);
        });
    };
    const rIC = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    const cIC = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    const id = rIC ? rIC(start, { timeout: 1200 }) : setTimeout(start, 600);
    return () => {
      cancelled = true;
      if (rIC && cIC) cIC(id as number);
      else clearTimeout(id as ReturnType<typeof setTimeout>);
    };
  }, [view?.picturesWaiting]);

  useEffect(() => {
    setShownCount(INITIAL_CARDS);
  }, [filter, sort, circleOnly, q]);

  const rawAll = view?.suggestions ?? [];
  const rawFaint = view?.faint ?? [];
  const all = rawAll.filter((s) => !hidden.has(s.key));
  const needle = q.trim().toLowerCase();
  const hit = (s: P.MatchSuggestion) => !needle || [s.a, s.b].some((x) => x.name.toLowerCase().includes(needle) || x.identities.some((i) => (i.handle ?? '').toLowerCase().includes(needle)));
  const pairInCircle = (s: P.MatchSuggestion) => inCircle(s.a) || inCircle(s.b);
  const circleCount = all.filter(pairInCircle).length;
  const keep = (s: P.MatchSuggestion) => hit(s) && (!circleOnly || pairInCircle(s));
  const matching = all.filter(keep);
  const strong = all.filter((s) => s.p >= MATCH_STRONG);
  const faint = rawFaint.filter((s) => !hidden.has(s.key) && keep(s));
  const groups = (view?.groups ?? []).filter((g) => g.keys.every((k) => !hidden.has(k)));
  const inGroup = new Set(groups.flatMap((g) => g.keys));
  const byKey = useMemo(() => new Map(all.map((s) => [s.key, s])), [view, hidden]);

  const groupCloseness = (g: P.MatchGroup) => {
    const seen = new Set<string>();
    let total = 0;
    for (const k of g.keys) {
      const p = byKey.get(k);
      if (!p) continue;
      for (const side of [p.a, p.b]) {
        if (seen.has(side.id)) continue;
        seen.add(side.id);
        total += side.closeness ?? 0;
      }
    }
    return total;
  };
  const visibleGroups = (filter === 'groups' || filter === 'all' ? groups.filter((g) => (!needle && !circleOnly) || g.keys.some((k) => matching.some((m) => m.key === k))) : []).sort((x, y) =>
    compareRanked(sort, { p: x.p, closeness: groupCloseness(x) }, { p: y.p, closeness: groupCloseness(y) }),
  );
  const mainPairs = (filter === 'strong' ? matching.filter((s) => s.p >= MATCH_STRONG) : filter === 'groups' ? [] : matching.filter((s) => !inGroup.has(s.key))).sort((x, y) =>
    compareRanked(sort, { p: x.p, closeness: pairCloseness(x) }, { p: y.p, closeness: pairCloseness(y) }),
  );
  const sortedFaint = faint.slice().sort((x, y) => compareRanked(sort, { p: x.p, closeness: pairCloseness(x) }, { p: y.p, closeness: pairCloseness(y) }));

  // Under Relevant/Closest, interleave groups and pairs together by their rank so close friends aren't buried under stranger groups.
  type RankedItem =
    | { kind: 'group'; cardKey: string; group: P.MatchGroup; p: number; closeness: number }
    | { kind: 'pair'; cardKey: string; pair: P.MatchSuggestion; p: number; closeness: number };
  const rankedItems: RankedItem[] =
    sort === 'odds'
      ? []
      : [
          ...visibleGroups.map((group): RankedItem => ({ kind: 'group', cardKey: groupCardKey(group), group, p: group.p, closeness: groupCloseness(group) })),
          ...mainPairs.map((pair): RankedItem => ({ kind: 'pair', cardKey: pair.key, pair, p: pair.p, closeness: pairCloseness(pair) })),
        ].sort((a, b) => compareRanked(sort, a, b));

  const totalMain = sort === 'odds' ? visibleGroups.length + mainPairs.length : rankedItems.length;
  const hasMore = totalMain > shownCount;
  const shownGroups = sort === 'odds' ? visibleGroups.slice(0, shownCount) : [];
  const shownMainPairs = sort === 'odds' ? mainPairs.slice(0, Math.max(0, shownCount - shownGroups.length)) : [];
  const shownRanked = sort === 'odds' ? [] : rankedItems.slice(0, shownCount);

  useEffect(() => {
    const el = moreRef.current;
    if (!hasMore || !el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setShownCount((n) => n + CARD_STEP);
      },
      { root: bodyRef.current, rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, shownCount]);

  // Exact DOM order of top-level cards, so removing a card pins the next card's button right under the pointer/tap.
  const orderedCardKeys = [
    ...(sort === 'odds' ? [...visibleGroups.map(groupCardKey), ...mainPairs.map((s) => s.key)] : rankedItems.map((x) => x.cardKey)),
    ...(filter === 'all' && faintOpen ? sortedFaint.map((s) => s.key) : []),
  ];
  orderedRef.current = orderedCardKeys;

  // After a card is removed, shift scrollTop by the tiny delta (if any) so the next card's Merge button lands at the exact viewport Y clicked.
  useLayoutEffect(() => {
    const pin = pinRef.current;
    if (!pin) return;
    pinRef.current = null;
    const scroller = bodyRef.current;
    if (!scroller) return;
    const nextBtn = scroller.querySelector<HTMLElement>(`[data-sp-card="${CSS.escape(pin.nextKey)}"] .sp-actions .btn`);
    if (!nextBtn) return;
    const delta = nextBtn.getBoundingClientRect().top - pin.targetTop;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  }, [hidden, view]);

  const pinBeforeHide = (cardKey: string | null, removingKeys: Set<string>, triggerBtn?: HTMLElement | null) => {
    if (!cardKey) return;
    const removingCards = new Set<string>([cardKey, ...removingKeys]);
    for (const g of visibleGroups) if (g.keys.some((k) => removingKeys.has(k))) removingCards.add(groupCardKey(g));
    const nextKey = nextCardAfterRemoval(orderedCardKeys, cardKey, removingCards);
    if (focusRef.current && removingCards.has(focusRef.current)) setFocusKey(nextKey);
    if (!nextKey || !triggerBtn) return;
    pinRef.current = { nextKey, targetTop: triggerBtn.getBoundingClientRect().top };
  };

  const drop = (keys: string[]) => setHidden((h) => new Set([...h, ...keys]));
  const undrop = (keys: string[], reload = true) => {
    setHidden((h) => new Set([...h].filter((k) => !keys.includes(k))));
    if (reload) load();
  };

  const runUndo = async (entryId: number) => {
    const entry = undoStackRef.current.find((x) => x.id === entryId);
    if (!entry || undoBusy.current.has(entryId)) return;
    undoBusy.current.add(entryId);
    setUndoing(true);
    try {
      if (entry.kind === 'merge') {
        const uid = await entry.undoId;
        if (!uid) {
          setUndoStack((s) => s.filter((x) => x.id !== entryId));
          return;
        }
        await api('/api/matches/unmerge', { body: { undoId: uid } });
        setUndoStack((s) => s.filter((x) => x.id !== entryId));
        undrop(entry.keys, true);
        toast({ kind: 'info', title: 'Undone', body: `Restored ${entry.label}.` }, 3500);
      } else {
        await api('/api/matches/decide', { body: { key: entry.key, undo: true } });
        setUndoStack((s) => s.filter((x) => x.id !== entryId));
        undrop(entry.keys, true);
      }
    } catch (e) {
      toast({ kind: 'error', title: 'Could not undo that', body: (e as Error).message });
    } finally {
      undoBusy.current.delete(entryId);
      setUndoing(undoBusy.current.size > 0);
    }
  };

  const undoLast = () => {
    const top = undoStackRef.current[undoStackRef.current.length - 1];
    if (top) void runUndo(top.id);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (review || zoomPair) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && k === 'z') {
        if (!undoStackRef.current.length) return;
        e.preventDefault();
        undoLast();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const list = orderedRef.current;
      if (!list.length) return;
      const move = (dir: 1 | -1) => {
        e.preventDefault();
        const cur = focusRef.current;
        const idx = cur ? list.indexOf(cur) : -1;
        const nextIdx = idx < 0 ? (dir > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, idx + dir));
        const next = list[nextIdx];
        if (nextIdx >= shownCountRef.current) setShownCount((n) => Math.max(n, nextIdx + CARD_STEP));
        setFocusKey(next);
        requestAnimationFrame(() => bodyRef.current?.querySelector<HTMLElement>(`[data-sp-card="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' }));
      };
      if (k === 'j' || e.key === 'ArrowDown') return move(1);
      if (k === 'k' || e.key === 'ArrowUp') return move(-1);
      if (k === 'z' && undoStackRef.current.length) {
        e.preventDefault();
        undoLast();
        return;
      }
      const activeKey = focusRef.current && list.includes(focusRef.current) ? focusRef.current : list[0];
      const card = activeKey ? bodyRef.current?.querySelector<HTMLElement>(`[data-sp-card="${CSS.escape(activeKey)}"]`) : null;
      if (!card) return;
      if (k === 'm') {
        e.preventDefault();
        setFocusKey(activeKey);
        card.querySelector<HTMLButtonElement>('.sp-actions > .btn:not(.ghost)')?.click();
      } else if (k === 'n') {
        e.preventDefault();
        setFocusKey(activeKey);
        card.querySelector<HTMLButtonElement>('[data-sp-act="no"]')?.click();
      } else if (k === 'l') {
        e.preventDefault();
        setFocusKey(activeKey);
        card.querySelector<HTMLButtonElement>('[data-sp-act="later"]')?.click();
      } else if (k === 'w') {
        e.preventDefault();
        setFocusKey(activeKey);
        card.querySelector<HTMLButtonElement>('.sp-why-btn, [data-sp-act="pairs"]')?.click();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [review, zoomPair]);

  /** Optimistically merge sides into one person: hides affected cards at once, pins next button, supports Undo. */
  const handleMerge = (sides: string[], names: string[], extraKeys: string[], cardKey: string | null, triggerBtn?: HTMLElement | null) => {
    const sideSet = new Set(sides);
    const allKnown = [...rawAll, ...rawFaint];
    const keys = [...new Set([...extraKeys, ...allKnown.filter((x) => sideSet.has(x.a.id) || sideSet.has(x.b.id)).map((x) => x.key)])];
    pinBeforeHide(cardKey, new Set(keys), triggerBtn);
    for (const k of keys) inFlightKeys.current.add(k);
    drop(keys);
    const id = ++undoSeq.current;
    const label = names.join(' and ');
    const undoId = api<{ person: string; undoId?: string }>('/api/matches/merge', { body: { sides } })
      .then((r) => {
        for (const k of keys) inFlightKeys.current.delete(k);
        return r.undoId ?? null;
      })
      .catch((e) => {
        for (const k of keys) inFlightKeys.current.delete(k);
        setUndoStack((st) => st.filter((x) => x.id !== id));
        undrop(keys, false);
        toast({ kind: 'error', title: 'Could not merge', body: (e as Error).message });
        return null;
      });
    const entry: UndoEntry = { id, kind: 'merge', label, keys, undoId };
    setUndoStack((st) => [...st.slice(-49), entry]);
    toast(
      {
        kind: 'info',
        title: 'Merged',
        body: `${label} are one person now.`,
        actionLabel: 'Undo',
        action: () => void runUndo(id),
      },
      6000,
    );
  };

  /** Not the same, or Later: saves decision, pins next button, and pushes onto Undo stack + toast. */
  const handleDecide = async (s: P.MatchSuggestion, decision: P.MatchDecision, cardKey: string | null, triggerBtn?: HTMLElement | null) => {
    try {
      await api('/api/matches/decide', { body: { key: s.key, decision } });
    } catch (e) {
      toast({ kind: 'error', title: 'Could not save that', body: (e as Error).message });
      return;
    }
    pinBeforeHide(cardKey, new Set([s.key]), triggerBtn);
    drop([s.key]);
    const id = ++undoSeq.current;
    const label = `${s.a.name} and ${s.b.name}`;
    setUndoStack((st) => [...st.slice(-49), { id, kind: 'decide', label, key: s.key, keys: [s.key] }]);
    toast(
      {
        kind: 'info',
        title: decision === 'no' ? 'Not the same' : 'Later',
        body: decision === 'no' ? `${label} won't be suggested again.` : `Back in a month.`,
        actionLabel: 'Undo',
        action: () => void runUndo(id),
      },
      6000,
    );
  };

  return (
    <section class="pane sp-pane" aria-label="Same person?">
      <header class="board-head dir-head sp-head">
        <button class="icon-btn dir-back" onClick={onBack} aria-label="Back">
          <Icon name="back" />
        </button>
        <div>
          <h2>Same person?</h2>
          <p>People who may be one person with accounts on several networks</p>
        </div>
        <span class="pg-head-tools">
          <button
            class="btn small ghost sp-undo-btn"
            disabled={!undoStack.length || undoing}
            title={undoStack.length ? `Undo ${undoStack[undoStack.length - 1].label} (Ctrl+Z)` : 'Nothing to undo yet'}
            aria-label={undoStack.length ? `Undo ${undoStack[undoStack.length - 1].label}` : 'Undo'}
            onClick={undoLast}
          >
            <Icon name="reply" size={14} /> Undo{undoStack.length > 1 ? ` (${undoStack.length})` : ''}
          </button>
          <button class="icon-btn small" title="Work it out again" aria-label="Work it out again" onClick={() => load(true)}>
            <Icon name="refresh" size={16} />
          </button>
          <button class="icon-btn small" title="The people graph" aria-label="The people graph" onClick={() => go({ view: 'people', graph: true })}>
            <Icon name="graph" size={16} />
          </button>
        </span>
      </header>
      {error ? (
        <Empty icon="alert" title="Could not load suggestions">
          {error}
        </Empty>
      ) : !view ? (
        <Loading fill label="Loading…" />
      ) : (
        <div class="sp-body sp-body-pin" ref={bodyRef}>
          <Status view={view} hashing={hashing} />
          <div class="dir-controls sp-controls">
            <div class="search dir-search sp-find">
              <Icon name="search" size={15} />
              <input placeholder="Find by name or handle" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Find by name or handle" />
            </div>
            <div class="level-picker" role="group" aria-label="Show">
              {(
                [
                  ['all', `All ${all.length}`],
                  ['strong', `Over ${pct(MATCH_STRONG)} ${strong.length}`],
                  ['groups', `Groups ${groups.length}`],
                ] as const
              ).map(([k, label]) => (
                <button class={`chip-btn ${filter === k ? 'on' : ''}`} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                  {label}
                </button>
              ))}
            </div>
            {circleCount > 0 && circleCount < all.length && (
              <button
                class={`chip-btn ${circleOnly ? 'on' : ''}`}
                aria-pressed={circleOnly}
                title="Only show pairs where at least one account is in your DMs or active chats"
                onClick={() => setCircleOnly(!circleOnly)}
              >
                In your circle {circleCount}
              </button>
            )}
            <div class="level-picker" role="group" aria-label="Sort by">
              {(
                [
                  ['relevance', 'Relevant', 'Mix of how likely and how close they are to you'],
                  ['closest', 'Closest', 'People you talk to most first'],
                  ['odds', 'Most likely', 'Highest match chance first, in bands'],
                ] as const
              ).map(([k, label, tip]) => (
                <button class={`chip-btn ${sort === k ? 'on' : ''}`} aria-pressed={sort === k} title={tip} onClick={() => pickSort(k)}>
                  {label}
                </button>
              ))}
            </div>
            {strong.length > 1 && (
              <button class="btn small" onClick={() => setReview(true)}>
                <Icon name="merge" size={14} /> Merge all over {pct(MATCH_STRONG)}…
              </button>
            )}
          </div>
          {!all.length && !view.running ? (
            <Empty icon="users" title="Nobody to merge">
              {view.at ? 'No pairs look like one person right now.' : 'Working it out…'} More turn up as profiles are opened{view.profiles.collecting ? ' and collected' : ''}, and as pictures are compared.
            </Empty>
          ) : (
            <div class="sp-list sp-list-pin">
              {sort === 'odds' ? (
                <>
                  {shownGroups.map((g) => (
                    <GroupCard
                      key={groupCardKey(g)}
                      cardKey={groupCardKey(g)}
                      group={g}
                      pairs={g.keys.map((k) => byKey.get(k)).filter((x): x is P.MatchSuggestion => !!x)}
                      focused={focusKey === groupCardKey(g)}
                      onFocus={setFocusKey}
                      onZoom={setZoomPair}
                      onMerge={handleMerge}
                      onDecide={handleDecide}
                    />
                  ))}
                  <Banded
                    pairs={shownMainPairs}
                    banded
                    card={(s) => <PairCard key={s.key} cardKey={s.key} s={s} focused={focusKey === s.key} onFocus={setFocusKey} onZoom={setZoomPair} onMerge={handleMerge} onDecide={handleDecide} />}
                  />
                </>
              ) : (
                shownRanked.map((item) =>
                  item.kind === 'group' ? (
                    <GroupCard
                      key={item.cardKey}
                      cardKey={item.cardKey}
                      group={item.group}
                      pairs={item.group.keys.map((k) => byKey.get(k)).filter((x): x is P.MatchSuggestion => !!x)}
                      focused={focusKey === item.cardKey}
                      onFocus={setFocusKey}
                      onZoom={setZoomPair}
                      onMerge={handleMerge}
                      onDecide={handleDecide}
                    />
                  ) : (
                    <PairCard key={item.cardKey} cardKey={item.cardKey} s={item.pair} focused={focusKey === item.cardKey} onFocus={setFocusKey} onZoom={setZoomPair} onMerge={handleMerge} onDecide={handleDecide} />
                  ),
                )
              )}
              {hasMore && (
                <div class="sp-more" ref={moreRef}>
                  <button class="btn small ghost" onClick={() => setShownCount((n) => n + CARD_STEP)}>
                    Show more ({(totalMain - shownCount).toLocaleString()} left)
                  </button>
                </div>
              )}
              {filter === 'all' && sortedFaint.length > 0 && (
                <>
                  {faintOpen && (
                    <Banded
                      pairs={sortedFaint}
                      banded={sort === 'odds'}
                      card={(s) => <PairCard key={s.key} cardKey={s.key} s={s} focused={focusKey === s.key} onFocus={setFocusKey} onZoom={setZoomPair} onMerge={handleMerge} onDecide={handleDecide} />}
                    />
                  )}
                  <button class="btn small ghost sp-faint" onClick={() => setFaintOpen(!faintOpen)} aria-expanded={faintOpen}>
                    {faintOpen ? 'Hide the fainter pairs' : `${sortedFaint.length} fainter ${sortedFaint.length === 1 ? 'pair' : 'pairs'}, ${pct(MATCH_FAINT)} to ${pct(MATCH_SHOWN)}`}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {review && view && (
        <Review
          pairs={strong}
          onClose={() => setReview(false)}
          onMerged={(keys, undoId, count) => {
            drop(keys);
            setReview(false);
            if (undoId) {
              const id = ++undoSeq.current;
              const label = count === 1 ? '1 merged person' : `${count} merged people`;
              setUndoStack((st) => [...st.slice(-49), { id, kind: 'merge', label, keys, undoId: Promise.resolve(undoId) }]);
              toast(
                {
                  kind: 'info',
                  title: `Merged ${count === 1 ? 'one person' : `${count} people`}`,
                  body: 'Split any of them again from their profile.',
                  actionLabel: 'Undo',
                  action: () => void runUndo(id),
                },
                6000,
              );
            } else {
              toast({ kind: 'info', title: `Merged ${count === 1 ? 'one person' : `${count} people`}`, body: 'Split any of them again from their profile.' }, 4000);
            }
            load();
          }}
        />
      )}
      {zoomPair && (
        <Modal title="Compare profile pictures" onClose={() => setZoomPair(null)}>
          <div class="sp-zoom">
            {[zoomPair.a, zoomPair.b].map((side) => (
              <figure key={side.id} class="sp-zoom-side">
                {side.avatar && <img src={side.avatar} alt={side.name} />}
                <figcaption>
                  <b>{side.name}</b>
                  <span>{side.identities.slice(0, 2).map(idLabel).join(' · ')}</span>
                </figcaption>
              </figure>
            ))}
          </div>
          <div class="btn-row">
            <button class="btn ghost" onClick={() => setZoomPair(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function Status({ view, hashing }: { view: P.MatchesView; hashing: number | null }) {
  const ago = view.at ? Math.max(0, Math.round((Date.now() - view.at) / 60_000)) : null;
  return (
    <div class="sp-status" aria-live="polite">
      <span>
        {view.running ? 'Working it out…' : ago === null ? 'Not worked out yet' : `Worked out ${ago < 1 ? 'just now' : `${ago} min ago`}`}
        {' · '}
        {view.profiles.kept.toLocaleString()} profiles kept
        {' · '}
        {view.learned.fitted ? `weighted by your ${view.learned.yes + view.learned.no} decisions` : `learns once you have merged and turned down a few (${view.learned.yes} merged, ${view.learned.no} turned down)`}
      </span>
      {hashing !== null && <span> · comparing pictures, {hashing.toLocaleString()} done</span>}
      <span class="sp-keys-hint">Keys: j/k move · m merge · n not same · l later · w why · z undo</span>
      {!view.profiles.collecting && (
        <span class="sp-note">
          Only profiles someone opened are compared. <button class="link-btn" onClick={openAdversarial}>Collect profiles</button> to find more.
        </span>
      )}
    </div>
  );
}

function SideView({
  side,
  sharedPlaces,
  otherTokens,
  conflictNets,
  conflictHandles,
}: {
  side: P.MatchSide;
  sharedPlaces?: Set<string>;
  otherTokens?: Set<string>;
  conflictNets?: Set<P.Network>;
  conflictHandles?: boolean;
}) {
  const open = () => go(side.id.startsWith('per_') ? { view: 'profile', person: side.id } : { view: 'profile', identity: side.id });
  const dmLine = side.direct
    ? `DM${side.directMessages ? ` · ${side.directMessages.toLocaleString()} ${side.directMessages === 1 ? 'msg' : 'msgs'}` : ''}${side.lastDirectAt ? ` · ${ago(side.lastDirectAt)}` : ''}`
    : (side.closeness ?? 0) >= 2
      ? 'Active in your chats'
      : null;
  const nameMatches = !!otherTokens && normTok(side.name).length >= 3 && otherTokens.has(normTok(side.name));
  return (
    <button class="sp-side sp-side-rich" onClick={open} title="Open their profile">
      <Avatar id={side.id} name={side.name} url={side.avatar} size={40} network={side.identities.length === 1 ? side.identities[0].network : undefined} />
      <span class="sp-side-text">
        <span class="sp-side-head">
          <b class={nameMatches ? 'sp-name-match' : undefined}>{side.name}</b>
          {side.pronouns && <span class="sp-pronouns">{side.pronouns}</span>}
        </span>
        <span class="sp-ids">
          {side.identities.slice(0, 3).map((i) => {
            const label = idLabel(i);
            const altName = i.name && i.network !== 'email' && i.name.toLowerCase() !== side.name.toLowerCase() && i.name.toLowerCase() !== label.toLowerCase() ? i.name : null;
            const nh = normTok(i.handle);
            const isMatched = !!otherTokens && nh.length >= 4 && !/^\d+$/.test(nh) && (otherTokens.has(nh) || (nh.replace(/\d+$/, '').length >= 4 && otherTokens.has(nh.replace(/\d+$/, ''))));
            const isConflict = !isMatched && (!!conflictNets?.has(i.network) || (!!conflictHandles && nh.length >= 4 && !/^\d+$/.test(nh)));
            return (
              <span class={`sp-id ${isMatched ? 'matched' : isConflict ? 'conflict' : ''}`}>
                <NetBadge network={i.network} size={12} />
                <span title={i.handle ?? undefined}>
                  {label}
                  {altName ? ` · ${altName}` : ''}
                </span>
              </span>
            );
          })}
          {side.identities.length > 3 && <span class="sp-id">+{side.identities.length - 3}</span>}
        </span>
        {side.bio && (
          <span class="sp-bio" title={side.bio}>
            {side.bio}
          </span>
        )}
        {!!side.links?.length && (
          <span class="sp-links">
            {side.links.slice(0, 3).map((l) => (
              <span class="sp-link-chip" title={`${l.label}: ${l.value}`}>
                {l.label}: {l.value}
                {l.verified && <Icon name="check" size={10} />}
              </span>
            ))}
          </span>
        )}
        {!!side.places?.length && (
          <span class="sp-places">
            {side.places.slice(0, 4).map((pl) => (
              <span class={`sp-place ${sharedPlaces?.has(pl) ? 'shared' : ''}`} title={sharedPlaces?.has(pl) ? `${pl} (shared by both accounts)` : pl}>
                {pl}
              </span>
            ))}
          </span>
        )}
        {(dmLine || side.hasProfile === false) && (
          <small class="sp-meta">
            {dmLine}
            {dmLine && side.hasProfile === false ? ' · ' : ''}
            {side.hasProfile === false ? 'No profile fetched' : ''}
          </small>
        )}
      </span>
    </button>
  );
}

/** How much a piece of evidence counts, in three steps, for the meter beside it. */
const STEPS = ['a little', 'some', 'a lot'];
const stepOf = (w: number) => (Math.abs(w) >= 4.5 ? 2 : Math.abs(w) >= 2.5 ? 1 : 0);
const signed = (w: number) => `${w >= 0 ? '+' : '−'}${Math.abs(w).toFixed(1)}`;
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

function Evidence({ e }: { e: P.MatchEvidence }) {
  const k = KIND[e.kind];
  const n = stepOf(e.weight);
  const scaleNote = e.scale !== undefined && e.rawWeight !== undefined ? ` (raw ${signed(e.rawWeight)} × ${e.scale}× learned)` : '';
  const bits = signed(e.weight / Math.LN2);
  return (
    <li class={`sp-ev ${e.weight < 0 ? 'against' : e.weight >= 4 ? 'strong' : ''}`}>
      <Icon name={k.icon} size={13} />
      <span>{e.text}</span>
      <span class="sp-ev-meta" title={`${k.label}: ${signed(e.weight)} log-odds (${bits} bits)${scaleNote} — counts ${e.weight < 0 ? 'against, ' : 'for '}${STEPS[n]}`}>
        <span class="sp-ev-num">{signed(e.weight)}</span>
        <span class="sp-ev-w" aria-label={`counts ${e.weight < 0 ? 'against' : 'for'} ${STEPS[n]}`}>
          {[0, 1, 2].map((i) => (
            <i class={i <= n ? 'on' : ''} />
          ))}
        </span>
      </span>
    </li>
  );
}

function WhyBreakdown({ s }: { s: P.MatchSuggestion }) {
  const base = s.base ?? -3.1;
  let z = base;
  const rows = s.evidence.map((e) => {
    z += e.weight;
    return { e, after: sigmoid(z) };
  });
  const afterCluster = s.clusterDelta !== undefined ? sigmoid(z + s.clusterDelta) : sigmoid(z);
  const jev = s.evidence.find((e) => e.kind === 'model' && e.detail);
  return (
    <div class="sp-why">
      <div class="sp-why-head">How the model reached {pct(s.p)}</div>
      <div class="sp-why-rows">
        <div class="sp-why-row base" title={`${signed(base)} log-odds (${signed(base / Math.LN2)} bits)`}>
          <span>Starting baseline (hub-size prior)</span>
          <span class="sp-why-num">{signed(base)}</span>
          <span class="sp-why-p">{pct(sigmoid(base))}</span>
        </div>
        {rows.map(({ e, after }) => (
          <div class={`sp-why-row ${e.weight < 0 ? 'against' : e.weight >= 4 ? 'strong' : ''}`}>
            <span>
              <b>{KIND[e.kind].label}</b>: {e.text}
              {e.scale !== undefined && <em class="sp-why-scale"> ({e.scale}× learned)</em>}
            </span>
            <span class="sp-why-num">{signed(e.weight)}</span>
            <span class="sp-why-p">→ {pct(after)}</span>
          </div>
        ))}
        {s.clusterDelta !== undefined && Math.abs(s.clusterDelta) >= 0.15 && (
          <div class={`sp-why-row ${s.clusterDelta < 0 ? 'against' : 'strong'}`} title={`Cluster inference: ${signed(s.clusterDelta)} log-odds (${signed(s.clusterDelta / Math.LN2)} bits)`}>
            <span>
              <b>Cluster</b>: {s.clusterReason ?? 'Adjusted by competing or supporting matches'}
            </span>
            <span class="sp-why-num">{signed(s.clusterDelta)}</span>
            <span class="sp-why-p">→ {pct(s.uncertaintyDelta !== undefined ? afterCluster : s.p)}</span>
          </div>
        )}
        {s.uncertaintyDelta !== undefined && Math.abs(s.uncertaintyDelta) >= 0.15 && (
          <div class="sp-why-row against" title={`Epistemic uncertainty moderation: ${signed(s.uncertaintyDelta)} log-odds (${signed(s.uncertaintyDelta / Math.LN2)} bits)`}>
            <span>
              <b>Uncertainty</b>: {s.uncertaintyReason ?? 'Single-signal match tempered until corroborated'}
            </span>
            <span class="sp-why-num">{signed(s.uncertaintyDelta)}</span>
            <span class="sp-why-p">→ {pct(s.p)}</span>
          </div>
        )}
      </div>
      {jev?.detail && (
        <div class="sp-why-jev">
          <div class="sp-why-sub">What jev (local yes/no reranker) read</div>
          <pre>{jev.detail}</pre>
        </div>
      )}
      {!!s.missing?.length && (
        <div class="sp-why-missing">
          <div class="sp-why-sub">Not yet available</div>
          <ul>
            {s.missing.map((m) => (
              <li>{m}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Odds({ p }: { p: number }) {
  return (
    <span class={`sp-odds ${p >= MATCH_STRONG ? 'strong' : p >= 0.6 ? 'mid' : 'weak'}`} style={{ '--p': String(p) }} title={`${pct(p)} likely one person`}>
      {pct(p)}
    </span>
  );
}

type OnMerge = (sides: string[], names: string[], extraKeys: string[], cardKey: string | null, triggerBtn?: HTMLElement | null) => void;
type OnDecide = (s: P.MatchSuggestion, decision: P.MatchDecision, cardKey: string | null, triggerBtn?: HTMLElement | null) => Promise<void>;

function PairCard({
  s,
  cardKey,
  focused,
  onFocus,
  onZoom,
  onMerge,
  onDecide,
}: {
  s: P.MatchSuggestion;
  cardKey: string | null;
  focused?: boolean;
  onFocus?: (key: string) => void;
  onZoom?: (s: P.MatchSuggestion) => void;
  onMerge: OnMerge;
  onDecide: OnDecide;
}) {
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const shared = s.sharedPlaces?.length ? new Set(s.sharedPlaces) : undefined;
  const tokA = sideTokens(s.a);
  const tokB = sideTokens(s.b);
  const netsA = new Set(s.a.identities.map((i) => i.network));
  const conflictNets = new Set(s.b.identities.map((i) => i.network).filter((n) => n !== 'email' && netsA.has(n)));
  const conflictHandles = s.evidence.some((e) => e.kind === 'against' && e.text.startsWith('Different handles'));
  const canZoom = !!onZoom && !!s.a.avatar && !!s.b.avatar && s.evidence.some((e) => e.kind === 'picture');
  const merge = (btn: HTMLElement) => onMerge([s.a.id, s.b.id], [s.a.name, s.b.name], [s.key], cardKey, btn);
  const act = async (decision: P.MatchDecision, btn: HTMLElement) => {
    setBusy(true);
    await onDecide(s, decision, cardKey, btn);
    setBusy(false);
  };
  return (
    <article class={`sp-card ${focused ? 'focused' : ''}`} data-sp-card={cardKey ?? undefined} onMouseDown={() => cardKey && onFocus?.(cardKey)}>
      <div class="sp-actions sp-actions-top">
        <button class="btn small" disabled={busy} onClick={(e) => merge(e.currentTarget)}>
          <Icon name="merge" size={14} /> Merge
        </button>
        <button class="btn small ghost" data-sp-act="no" disabled={busy} onClick={(e) => void act('no', e.currentTarget)}>
          Not the same
        </button>
        <button class="btn small ghost" data-sp-act="later" disabled={busy} onClick={(e) => void act('later', e.currentTarget)}>
          Later
        </button>
        {canZoom && (
          <button class="btn small ghost" onClick={() => onZoom?.(s)} title="Compare both profile pictures side by side">
            <Icon name="image" size={14} /> Compare photos
          </button>
        )}
        <button class="btn small ghost sp-why-btn" onClick={() => setWhy(!why)} aria-expanded={why}>
          {why ? 'Hide math' : `Why ${pct(s.p)}?`}
        </button>
      </div>
      <div class="sp-pair">
        <SideView side={s.a} sharedPlaces={shared} otherTokens={tokB} conflictNets={conflictNets.size ? conflictNets : undefined} conflictHandles={conflictHandles} />
        <Odds p={s.p} />
        <SideView side={s.b} sharedPlaces={shared} otherTokens={tokA} conflictNets={conflictNets.size ? conflictNets : undefined} conflictHandles={conflictHandles} />
      </div>
      <ul class="sp-evs">
        {s.evidence.map((e) => (
          <Evidence e={e} />
        ))}
        {s.clusterReason && s.clusterDelta !== undefined && Math.abs(s.clusterDelta) >= 0.35 && (
          <Evidence e={{ kind: s.clusterDelta < 0 ? 'against' : 'friends', text: s.clusterReason, weight: s.clusterDelta }} />
        )}
      </ul>
      {why && <WhyBreakdown s={s} />}
    </article>
  );
}

/** Three or more joined by pairs: pick which accounts belong together and merge, or inspect each pair. */
function GroupCard({
  group,
  cardKey,
  pairs,
  focused,
  onFocus,
  onZoom,
  onMerge,
  onDecide,
}: {
  group: P.MatchGroup;
  cardKey: string;
  pairs: P.MatchSuggestion[];
  focused?: boolean;
  onFocus?: (key: string) => void;
  onZoom?: (s: P.MatchSuggestion) => void;
  onMerge: OnMerge;
  onDecide: OnDecide;
}) {
  const [open, setOpen] = useState(false);
  const sides = group.sides.map((id) => pairs.flatMap((p) => [p.a, p.b]).find((x) => x.id === id)).filter((x): x is P.MatchSide => !!x);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const picked = sides.filter((x) => !excluded.has(x.id));
  const togglePick = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const shared = new Set(pairs.flatMap((p) => p.sharedPlaces ?? []));
  const topEv: P.MatchEvidence[] = [];
  for (const e of pairs.flatMap((p) => p.evidence).sort((x, y) => Math.abs(y.weight) - Math.abs(x.weight))) {
    if (topEv.length >= 2) break;
    if (!topEv.some((x) => x.text === e.text)) topEv.push(e);
  }
  const merge = (btn: HTMLElement) => {
    if (picked.length < 2) return;
    const pickedIds = new Set(picked.map((x) => x.id));
    const keys = group.keys.filter((k) => {
      const p = pairs.find((x) => x.key === k);
      return !p || pickedIds.has(p.a.id) || pickedIds.has(p.b.id);
    });
    onMerge(
      picked.map((x) => x.id),
      picked.map((x) => x.name),
      keys,
      cardKey,
      btn,
    );
  };
  const mergeLabel = picked.length < 2 ? 'Pick 2+ to merge' : picked.length === sides.length ? `Merge all ${sides.length}` : `Merge ${picked.length} of ${sides.length}`;
  return (
    <article class={`sp-card sp-group ${focused ? 'focused' : ''}`} data-sp-card={cardKey} onMouseDown={() => onFocus?.(cardKey)}>
      <div class="sp-actions sp-actions-top">
        <button class="btn small" disabled={picked.length < 2} onClick={(e) => merge(e.currentTarget)}>
          <Icon name="merge" size={14} /> {mergeLabel}
        </button>
        <button class="btn small ghost" data-sp-act="pairs" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? 'Hide pairs' : `Each pair (${pairs.length})`}
        </button>
      </div>
      <div class="sp-group-head">
        <b>{sides.length} accounts that may be one person</b>
        <Odds p={group.p} />
      </div>
      <div class="sp-group-sides">
        {sides.map((x) => {
          const on = !excluded.has(x.id);
          return (
            <div key={x.id} class={`sp-group-pick ${on ? '' : 'off'}`}>
              <input type="checkbox" class="sp-pick-box" checked={on} aria-label={`Include ${x.name} in merge`} onChange={() => togglePick(x.id)} />
              <SideView side={x} sharedPlaces={shared.size ? shared : undefined} />
            </div>
          );
        })}
      </div>
      {!open && topEv.length > 0 && (
        <ul class="sp-evs">
          {topEv.map((e) => (
            <Evidence e={e} />
          ))}
        </ul>
      )}
      {open && (
        <div class="sp-group-pairs">
          {pairs.map((p) => (
            <PairCard key={p.key} cardKey={null} s={p} onZoom={onZoom} onMerge={onMerge} onDecide={onDecide} />
          ))}
        </div>
      )}
    </article>
  );
}

/**
 * Merge all over the strong mark, after a look down the list: each pair ticked, untick any that are wrong. Pairs that
 * share someone become one merge.
 */
function Review({ pairs, onClose, onMerged }: { pairs: P.MatchSuggestion[]; onClose: () => void; onMerged: (keys: string[], undoId: string | undefined, count: number) => void }) {
  const [on, setOn] = useState<Set<string>>(() => new Set(pairs.map((p) => p.key)));
  const [busy, setBusy] = useState(false);
  const picked = pairs.filter((p) => on.has(p.key));
  const sets = components(picked);
  const go = async () => {
    setBusy(true);
    try {
      const r = await api<{ persons: string[]; undoId?: string }>('/api/matches/merge', { body: { batches: sets.map((c) => c.sides) } });
      onMerged(sets.flatMap((c) => c.keys), r.undoId, sets.length);
    } catch (e) {
      toast({ kind: 'error', title: 'Could not merge all selected', body: (e as Error).message });
    }
    setBusy(false);
  };
  return (
    <Modal title={`Merge ${picked.length} of ${pairs.length} over ${pct(MATCH_STRONG)}`} onClose={onClose} wide>
      <p class="set-help">Each is ticked. Untick any that are not one person; then merge. Pairs that share someone become one person together.</p>
      <div class="sp-review">
        {pairs.map((p) => (
          <label class="sp-review-row">
            <input
              type="checkbox"
              checked={on.has(p.key)}
              onChange={(e) => {
                const n = new Set(on);
                if ((e.target as HTMLInputElement).checked) n.add(p.key);
                else n.delete(p.key);
                setOn(n);
              }}
            />
            <span class="sp-review-names">
              <span class="sp-review-pair">
                <ReviewSide side={p.a} /> <span class="sp-review-and">and</span> <ReviewSide side={p.b} />
              </span>
              <small>{p.evidence.filter((e) => e.weight > 0)[0]?.text}</small>
            </span>
            <Odds p={p.p} />
          </label>
        ))}
      </div>
      <div class="btn-row">
        <button class="btn" disabled={busy || !picked.length} onClick={go}>
          <Icon name="merge" size={14} /> {busy ? 'Merging…' : `Merge ${picked.length}`}
        </button>
        <button class="btn ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/** A name with the networks it is on, so two of one name can be told apart. */
function ReviewSide({ side }: { side: P.MatchSide }) {
  return (
    <span class="sp-review-side">
      <b>{side.name}</b>
      {[...new Set(side.identities.map((i) => i.network))].slice(0, 4).map((n) => (
        <NetBadge network={n} size={12} />
      ))}
    </span>
  );
}
