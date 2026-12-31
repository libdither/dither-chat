/**
 * The people graph (docs/people-graph.md): shared attention time across every person and place you can see.
 * Opened from the People header (`#/people/graph`) as a lazy chunk of its own.
 */
import type * as P from '@dither-chat/protocol';
import type { JSX } from 'preact';
import { useSignal, type Signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { hubFetch } from '../api.ts';
import { netName } from '../model.ts';
import { isTopLayer, useLayer, useOverlay } from '../phone.ts';
import { api, db, go, rev as storeRev, toast, type Route } from '../state.ts';
import { Empty, openAdversarial } from '../ui/bits.tsx';
import { useDialogFocus } from '../ui/dialogFocus.ts';
import { Icon } from '../ui/icons.tsx';
import { Picker } from '../ui/kit/index.ts';
import { Loading } from '../ui/Loader.tsx';
import { HeadOrb } from '../ui/Offline.tsx';
import { TimeGraphCanvas, type CanvasViewState } from './TimeGraphCanvas.ts';
import {
  activePopoverFilterCount,
  applyPOV,
  assignPlaceColors,
  buildTimeGraph,
  byRank,
  channelBreakdown,
  computeMultiWeb,
  computeSingleWeb,
  DEFAULT_GRAPH_FILTERS,
  DEFAULT_SETTINGS,
  finderKeyAction,
  fmtMin,
  fmtPct,
  hasActiveFilters,
  patchGraphFilters,
  recipText,
  SEL_COLORS,
  SHARE_PRIOR,
  shortText,
  TIME_CHANNELS,
  weighTimeGraph,
  widenFiltersForReveal,
  type GraphFilters,
  type SelItem,
  type TimeGraphState,
  type TimeSettings,
  type TNode,
  type TPlace,
  type TPair,
} from './timeModel.ts';
import './graph.css';

function routeForPerson(n: TNode): { profile: Route; chat?: Route } {
  const profile: Route = n.identity ? { view: 'profile', identity: n.id } : { view: 'profile', person: n.id };
  let chat: Route | undefined;
  for (const c of db.conversations.values()) {
    if (c.shape !== 'direct') continue;
    const other = c.participantIds.find((pid) => {
      const id = db.identities.get(pid);
      return id && (n.identity ? id.id === n.id : id.personId === n.id);
    });
    if (other) {
      chat = { view: 'inbox', conv: c.id };
      break;
    }
  }
  return { profile, chat };
}

function routeForPlace(pl: TPlace): Route | null {
  if (pl.isDM) return null;
  if (pl.kind === 'group') return { view: 'inbox', conv: pl.id };
  return { view: 'space', space: pl.id };
}

const placeColor = (pl: TPlace, a = 1) => `hsl(${pl.hue} 54% 62% / ${a})`;
const nodeBg = (state: TimeGraphState, n: TNode) => {
  if (n.isFocal) return 'var(--accent-fill, var(--accent))';
  const pl = n.mem.length ? state.places[n.mem[0].q] : null;
  return pl ? `hsl(${pl.hue} 34% 38%)` : 'hsl(240 8% 36%)';
};

function AvatarDot({ state, n, sm }: { state: TimeGraphState; n: TNode; sm?: boolean }) {
  if (n.pic) return <img class={`pgt-av${sm ? ' sm' : ''}`} src={n.pic} alt="" />;
  return (
    <span class={`pgt-av${sm ? ' sm' : ''}`} style={{ background: nodeBg(state, n) }}>
      {n.you ? 'Y' : n.ini}
    </span>
  );
}

const CACHE_NAME = 'dither-graph-v1';
const CACHE_URL = '/api/graph/time';
const ASIDE_KEY = 'dither-graph:aside';
const KEY_OPEN = 'dither-chat:graph-key';
const MEM_STALE_MS = 60_000;

interface GraphCache {
  time: P.GraphTime;
  graph: P.PeopleGraph | null;
  state: TimeGraphState;
  fetchedAt: number;
  etag: string | null;
  settled: boolean;
  view?: CanvasViewState;
  tw: TimeSettings;
  filterNets: Set<string>;
  graphFilters: GraphFilters;
  sel: SelItem[];
  selMode: 'shared' | 'union';
}

let memCache: GraphCache | null = null;

function buildInitialState(graph: P.PeopleGraph | null, time: P.GraphTime): TimeGraphState {
  const st = buildTimeGraph(graph, time);
  weighTimeGraph(st, DEFAULT_SETTINGS, new Set());
  assignPlaceColors(st);
  return st;
}

function sameTimePayload(a: P.GraphTime, b: P.GraphTime): boolean {
  if (a.people.length !== b.people.length || a.places.length !== b.places.length || a.pairs.length !== b.pairs.length || a.members !== b.members) return false;
  if (a.at && b.at) return a.at === b.at;
  return a.people[1] === b.people[1] && a.pairs[0] === b.pairs[0] && a.pairs[a.pairs.length - 1] === b.pairs[b.pairs.length - 1];
}

async function readDiskCache(): Promise<{ time: P.GraphTime; etag: string | null } | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const res = await cache.match(CACHE_URL);
    if (!res) return null;
    const time = (await res.json()) as P.GraphTime;
    if (!time?.people?.length || !time.pairs?.length || !time.peopleMeta) return null;
    return { time, etag: res.headers.get('etag') };
  } catch {
    return null;
  }
}

async function writeDiskCache(text: string, etag: string | null, nonEmpty: boolean): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(CACHE_NAME);
    if (!nonEmpty) {
      await cache.delete(CACHE_URL);
      return;
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (etag) headers.etag = etag;
    await cache.put(CACHE_URL, new Response(text, { headers }));
  } catch {}
}

async function fetchTime(etag: string | null): Promise<{ notModified: true } | { notModified: false; time: P.GraphTime; etag: string | null }> {
  const { res, text } = await hubFetch(CACHE_URL, { headers: etag ? { 'if-none-match': etag } : undefined });
  if (res.status === 304) return { notModified: true };
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) msg = String(parsed.error);
    } catch {}
    throw new Error(msg);
  }
  const time = JSON.parse(text) as P.GraphTime;
  const nextEtag = res.headers.get('etag');
  void writeDiskCache(text, nextEtag, time.pairs.length > 0 && !!time.peopleMeta);
  return { notModified: false, time, etag: nextEtag };
}

function readAsideHidden(): boolean {
  try {
    return localStorage.getItem(ASIDE_KEY) === 'hidden';
  } catch {
    return false;
  }
}

function HeaderTools({
  onReload,
  asideHidden,
  onToggleAside,
  refreshing,
}: {
  onReload: () => void;
  asideHidden?: boolean;
  onToggleAside?: () => void;
  refreshing?: boolean;
}) {
  return (
    <span class="pgt-tools">
      <button class="pgt-btn sm pgt-same-btn" onClick={() => go({ view: 'people', same: true })} title="Review people who may be the same person">
        Same person?
      </button>
      <HeadOrb />
      <button class={`icon-btn small${refreshing ? ' pgt-spin' : ''}`} title="Reload graph" aria-label="Reload graph" onClick={onReload}>
        <Icon name="refresh" size={15} />
      </button>
      {onToggleAside && (
        <button
          class="pgt-btn sm pgt-aside-btn"
          aria-pressed={!asideHidden}
          aria-label={asideHidden ? 'Show sidebar' : 'Hide sidebar'}
          title={asideHidden ? 'Show sidebar (I)' : 'Hide sidebar (I)'}
          onClick={onToggleAside}
        >
          <Icon name="panel" size={14} />
        </button>
      )}
      <button class="icon-btn small pg-close" title="Close" aria-label="Close" onClick={() => go({ view: 'people' })}>
        <Icon name="x" size={15} />
      </button>
    </span>
  );
}

export default function GraphView({ onBack }: { onBack: () => void }) {
  // A background refresh can replace Stage while the graph is on screen.
  const labelsHidden = useSignal(false);
  const [entry, setEntry] = useState<GraphCache | null>(() => memCache);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [gen, setGen] = useState(0);
  const reqRef = useRef(0);

  const load = (force = false) => {
    const id = ++reqRef.current;
    setError(null);
    if (force) {
      memCache = null;
      setRefreshing(true);
    }

    const commit = (time: P.GraphTime, graph: P.PeopleGraph | null, etag: string | null, fetchedAt: number, bumpGen: boolean) => {
      if (id !== reqRef.current) return;
      const state = time.pairs.length > 0 ? buildInitialState(graph, time) : buildTimeGraph(graph, time);
      const next: GraphCache = {
        time,
        graph,
        state,
        fetchedAt,
        etag,
        settled: false,
        tw: DEFAULT_SETTINGS,
        filterNets: new Set(),
        graphFilters: DEFAULT_GRAPH_FILTERS,
        sel: [],
        selMode: 'shared',
      };
      memCache = time.pairs.length > 0 ? next : null;
      setEntry(next);
      if (bumpGen) setGen((n) => n + 1);
    };

    const revalidate = async (base: P.GraphTime | null, etag: string | null) => {
      try {
        const res = await fetchTime(force ? null : etag);
        if (id !== reqRef.current) return;
        if (res.notModified) {
          if (memCache) memCache.fetchedAt = Date.now();
          return;
        }
        if (!force && base && sameTimePayload(base, res.time)) {
          if (memCache) {
            memCache.fetchedAt = Date.now();
            memCache.etag = res.etag;
          }
          return;
        }
        // Fallback for older static snapshots that lack inline peopleMeta on /api/graph/time.
        const graph = !res.time.peopleMeta && res.time.pairs.length > 0 ? await api<P.PeopleGraph>('/api/graph') : null;
        commit(res.time, graph, res.etag, Date.now(), true);
      } catch (e) {
        if (id !== reqRef.current) return;
        if (!base) setError((e as Error).message);
      } finally {
        if (id === reqRef.current) setRefreshing(false);
      }
    };

    if (!force && memCache) {
      if (Date.now() - memCache.fetchedAt >= MEM_STALE_MS) {
        setRefreshing(true);
        void revalidate(memCache.time, memCache.etag);
      }
      return;
    }

    if (force) {
      void revalidate(null, null);
      return;
    }

    // Cold mount: paint immediately from persistent Cache API while silently revalidating in the background.
    setRefreshing(true);
    void (async () => {
      const disk = await readDiskCache();
      if (id !== reqRef.current) return;
      if (disk) commit(disk.time, null, disk.etag, 0, false);
      await revalidate(disk?.time ?? null, disk?.etag ?? null);
    })();
  };
  useEffect(() => load(false), []);

  const members = entry ? (entry.time.members ?? entry.graph?.members ?? false) : false;

  return (
    <section class="pane pg-pane pgt-pane" aria-label="People graph">
      {error ? (
        <>
          <div class="pgt-bar">
            <button class="icon-btn small dir-back" onClick={onBack} aria-label="Back">
              <Icon name="back" size={16} />
            </button>
            <span class="pgt-brand">People graph</span>
            <HeaderTools onReload={() => load(true)} refreshing={refreshing} />
          </div>
          <Empty icon="alert" title="Could not load the graph">
            {error}
          </Empty>
        </>
      ) : !entry ? (
        <>
          <div class="pgt-bar">
            <button class="icon-btn small dir-back" onClick={onBack} aria-label="Back">
              <Icon name="back" size={16} />
            </button>
            <span class="pgt-brand">People graph</span>
            <HeaderTools onReload={() => load(true)} refreshing={refreshing} />
          </div>
          <Loading fill label="Loading people graph…" />
        </>
      ) : entry.time.pairs.length === 0 ? (
        <>
          <div class="pgt-bar">
            <button class="icon-btn small dir-back" onClick={onBack} aria-label="Back">
              <Icon name="back" size={16} />
            </button>
            <span class="pgt-brand">People graph</span>
            <HeaderTools onReload={() => load(true)} refreshing={refreshing} />
          </div>
          <Sparse members={members} />
        </>
      ) : (
        <Stage key={gen} cache={entry} labelsHidden={labelsHidden} onBack={onBack} onReload={() => load(true)} refreshing={refreshing} />
      )}
    </section>
  );
}

function Sparse({ members }: { members: boolean }) {
  return (
    <div class="pgt-empty">
      <Empty icon="users" title="No shared attention time yet">
        Direct chats, group chats, replies, reactions, and voice calls fill this map as your accounts sync.
        {!members && ' Turn on “Record server members” under Adversarial features to also enrich server sizes.'}
      </Empty>
      {!members && (
        <button class="btn small" onClick={openAdversarial}>
          Adversarial features
        </button>
      )}
    </div>
  );
}

function ShowLabels({ stage, onShow }: { stage: { current: HTMLElement | null }; onShow: () => void }) {
  const layer = useLayer(onShow, stage);
  useDialogFocus(stage, () => isTopLayer(layer.current));
  return (
    <button type="button" class="pgt-btn pgt-show-labels" onClick={onShow}>
      <Icon name="eye" size={15} /> Show labels
    </button>
  );
}

function Stage({
  cache,
  labelsHidden,
  onBack,
  onReload,
  refreshing,
}: {
  cache: GraphCache;
  labelsHidden: Signal<boolean>;
  onBack: () => void;
  onReload: () => void;
  refreshing: boolean;
}) {
  void storeRev.value;
  const state = cache.state;

  const [tw, setTw] = useState<TimeSettings>(() => cache.tw);
  const [filterNets, setFilterNets] = useState<Set<string>>(() => new Set(cache.filterNets));
  const [graphFilters, setGraphFilters] = useState<GraphFilters>(() => ({ ...cache.graphFilters }));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [sel, setSel] = useState<SelItem[]>(() => cache.sel);
  const [selMode, setSelMode] = useState<'shared' | 'union'>(() => cache.selMode);
  const [multiAdd, setMultiAdd] = useState(false);
  const [hover, setHover] = useState<{ n: TNode | null; g: number }>({ n: null, g: -1 });
  const [tuneOpen, setTuneOpen] = useState(false);
  const [asideHidden, setAsideHidden] = useState<boolean>(readAsideHidden);
  const [sheetCollapsed, setSheetCollapsed] = useState(true);
  const sheet = useSignal(false);
  const aside = useRef<HTMLDivElement>(null);
  // The inspector changes position with the graph's pane, including when only the list is resized.
  // Read the container query's result so the canvas and the inspector buttons agree with CSS.
  useLayoutEffect(() => {
    const el = aside.current!;
    const update = () => {
      sheet.value = getComputedStyle(el).position === 'absolute';
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el.parentElement!);
    return () => observer.disconnect();
  }, []);
  const [rev, setRev] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const cvRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<TimeGraphCanvas | null>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const twRef = useRef(tw);
  const filterNetsRef = useRef(filterNets);
  const graphFiltersRef = useRef(graphFilters);
  const selRef = useRef(sel);
  const selModeRef = useRef(selMode);
  const multiAddRef = useRef(multiAdd);
  const sheetCollapsedRef = useRef(sheetCollapsed);
  twRef.current = tw;
  filterNetsRef.current = filterNets;
  graphFiltersRef.current = graphFilters;
  selRef.current = sel;
  selModeRef.current = selMode;
  multiAddRef.current = multiAdd;
  sheetCollapsedRef.current = sheetCollapsed;

  // Keep the same canvas and camera. The top layer covers the People list, inspector and toasts too.
  const hidden = labelsHidden.value;
  useLayoutEffect(() => {
    const stage = stageRef.current!;
    if (hidden) {
      stage.showPopover?.();
      cvRef.current?.focus({ preventScroll: true });
    }
    canvasRef.current?.setLabelsHidden(hidden);
  }, [hidden]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useOverlay(() => setFiltersOpen(false), filtersRef, filtersOpen);
  useLayoutEffect(() => {
    if (!filtersOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t || filtersRef.current?.contains(t) || t.closest?.('[data-overlay]:not([data-overlay="passive"])')) return;
      setFiltersOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [filtersOpen]);

  const toggleAside = () => {
    if (sheet.value) {
      setSheetCollapsed((c) => !c);
      return;
    }
    setAsideHidden((h) => {
      const next = !h;
      try {
        localStorage.setItem(ASIDE_KEY, next ? 'hidden' : 'open');
      } catch {}
      return next;
    });
  };

  const openProfile = (n: TNode) => {
    if (n.you) return;
    go(routeForPerson(n).profile);
  };

  const applySelection = (next: SelItem[], opts?: { fly?: boolean }) => {
    const trimmed = next.slice(0, 6);
    setSel(trimmed);
    if (!labelsHidden.peek() && sheet.value && trimmed.length) setSheetCollapsed(false);
    canvasRef.current?.setSelection(trimmed, selModeRef.current, opts);
  };

  const toggleItem = (item: SelItem | null, additive: boolean, fly = false) => {
    const add = additive || multiAddRef.current;
    if (!item) {
      if (!add) applySelection([]);
      return;
    }
    const cur = selRef.current;
    const idx = cur.findIndex((s) =>
      item.kind === 'person' ? s.kind === 'person' && s.n === item.n : s.kind === 'place' && s.g === item.g,
    );
    if (add) {
      const next = [...cur];
      if (idx >= 0) next.splice(idx, 1);
      else if (next.length < 6) next.push(item);
      applySelection(next);
    } else {
      if (cur.length === 1 && idx === 0) applySelection([]);
      else applySelection([item], { fly });
    }
  };

  const switchPOV = (targets: TNode[], clearSel = false) => {
    state.povNodes = targets.length ? targets : [state.nodes[0]];
    applyPOV(state, tw, selModeRef.current);
    if (clearSel) setSel([]);
    canvasRef.current?.onPOVChanged();
    if (clearSel) canvasRef.current?.setSelection([], selModeRef.current);
    setRev((r) => r + 1);
  };

  const reweigh = (
    nextTw = twRef.current,
    nextNets = filterNetsRef.current,
    nextMode = selModeRef.current,
    nextFilters = graphFiltersRef.current,
  ) => {
    weighTimeGraph(state, nextTw, nextNets, nextMode, nextFilters);
    canvasRef.current?.setSettings(nextTw, { reweigh: true });
    setRev((r) => r + 1);
  };

  useEffect(() => {
    const c = new TimeGraphCanvas(
      stageRef.current!,
      cvRef.current!,
      state,
      twRef.current,
      {
        onHover: (n, g) => setHover({ n, g }),
        onClickItem: (item, add) => toggleItem(item, add, false),
        onDoubleClickPerson: (n) => switchPOV([n], false),
        onOpenProfile: (n) => !labelsHidden.peek() && openProfile(n),
        onToggleAside: () => !labelsHidden.peek() && toggleAside(),
      },
      () => (!labelsHidden.peek() && sheet.value && !sheetCollapsedRef.current ? (stageRef.current?.clientHeight ?? 0) * 0.44 : 0),
      cache.settled ? { skipSettle: true, view: cache.view } : undefined,
    );
    c.setLabelsHidden(labelsHidden.peek());
    if (selRef.current.length) c.setSelection(selRef.current, selModeRef.current);
    canvasRef.current = c;
    const mo = new MutationObserver(() => c.refreshTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme', 'class'] });
    return () => {
      cache.settled = true;
      cache.view = c.getViewState();
      cache.tw = twRef.current;
      cache.filterNets = new Set(filterNetsRef.current);
      cache.graphFilters = { ...graphFiltersRef.current };
      cache.sel = selRef.current;
      cache.selMode = selModeRef.current;
      mo.disconnect();
      c.destroy();
      canvasRef.current = null;
    };
  }, [cache, state]);

  const updateTw = (patch: Partial<TimeSettings>, opts?: { reweigh?: boolean; heat?: boolean }) => {
    const next = { ...tw, ...patch };
    setTw(next);
    if (opts?.reweigh) reweigh(next, filterNetsRef.current, selModeRef.current, graphFiltersRef.current);
    else canvasRef.current?.setSettings(next, { heat: opts?.heat ? 0.5 : 0 });
  };

  const updateFilters = (patch: Partial<GraphFilters>) => {
    const next = patchGraphFilters(graphFiltersRef.current, patch, state.places);
    setGraphFilters(next);
    reweigh(twRef.current, filterNetsRef.current, selModeRef.current, next);
  };

  const resetFilters = () => {
    state.places.forEach((pl) => (pl.on = true));
    const emptyNets = new Set<string>();
    setFilterNets(emptyNets);
    setGraphFilters(DEFAULT_GRAPH_FILTERS);
    reweigh(twRef.current, emptyNets, selModeRef.current, DEFAULT_GRAPH_FILTERS);
  };

  const toggleNet = (net: string) => {
    const next = new Set(filterNets);
    if (!net) next.clear();
    else if (next.has(net)) next.delete(net);
    else next.add(net);
    setFilterNets(next);
    reweigh(twRef.current, next, selModeRef.current, graphFiltersRef.current);
  };

  /** Show a person or place from Finder, widening active filters with a Restore toast if needed. */
  const reveal = (item: SelItem) => {
    const curNets = filterNetsRef.current;
    const curFilters = graphFiltersRef.current;
    const widened = widenFiltersForReveal(state, curNets, curFilters, item);
    if (widened.changed) {
      const prevNets = new Set(curNets);
      const prevFilters = { ...curFilters };
      const prevOff = widened.enablePlaces.filter((q) => !state.places[q].on);
      for (const q of widened.enablePlaces) state.places[q].on = true;
      setFilterNets(widened.nextNets);
      setGraphFilters(widened.nextFilters);
      reweigh(twRef.current, widened.nextNets, selModeRef.current, widened.nextFilters);
      const label = item.kind === 'person' ? item.n.name : state.places[item.g].name;
      toast(
        {
          kind: 'info',
          title: `Showing ${label}`,
          body: widened.reason,
          actionLabel: 'Restore filters',
          action: () => {
            if (!mountedRef.current) return;
            for (const q of prevOff) {
              if (state.places[q]) state.places[q].on = false;
            }
            setFilterNets(prevNets);
            setGraphFilters(prevFilters);
            reweigh(twRef.current, prevNets, selModeRef.current, prevFilters);
          },
        },
        6000,
      );
    }
    if (multiAddRef.current) toggleItem(item, false, false);
    else applySelection([item], { fly: true });
  };

  // Suppress unused warning on rev: rev triggers inspector refresh when state mutates in place.
  void rev;

  const offPlaces = state.places.filter((pl) => !pl.on && !pl.isDM);
  const popoverCount = activePopoverFilterCount(graphFilters, offPlaces.length);
  const filtersActive = hasActiveFilters(filterNets, graphFilters, offPlaces.length);
  const filterPlaces = useMemo(
    () =>
      state.places
        .filter((pl) => !pl.isDM && (graphFilters.groups || pl.kind !== 'group') && (graphFilters.spaces || pl.kind !== 'space'))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [state, graphFilters.groups, graphFilters.spaces],
  );
  const placeOptions = useMemo(
    () => [
      { value: null as number | null, label: 'Every server and group' },
      ...filterPlaces.map((pl) => ({
        value: pl.q as number | null,
        label: `${pl.name}${pl.net ? ` (${netName(pl.net as P.Network)}${pl.kind === 'group' ? ' group' : ''})` : ''}`,
      })),
    ],
    [filterPlaces],
  );

  const isYouPOV = state.povNodes.length === 1 && !!state.povNodes[0].you;
  const povNetSet = new Set<string>();
  for (const fn of state.povNodes) for (const k of fn.netW.keys()) povNetSet.add(k);

  const mDesc = tw.metric === 'share' ? "mutual fraction of each other's time" : 'shared attention time (hours & minutes)';
  const blurbNode = (
    <p class="pgt-blurb">
      {isYouPOV ? (
        <>
          <b>Nearer = more {mDesc}.</b> Click to pin · Cmd/Ctrl or middle-click for profile · double-click to switch perspective.
        </>
      ) : state.povNodes.length === 1 ? (
        <>
          <b>Viewing from {state.povNodes[0].name}</b> ({mDesc}, visible places only). <b>You</b> have a dashed gold ring.
        </>
      ) : (
        <>
          <b>Viewing from {state.povNodes.map((n) => shortText(n.label, 12)).join(' + ')}.</b> Shared bridges sit between them.
        </>
      )}
    </p>
  );

  const pinnedPerson = sel.length === 1 && sel[0].kind === 'person' && !sel[0].n.you ? sel[0].n : null;
  const pinnedRoutes = pinnedPerson ? routeForPerson(pinnedPerson) : null;

  return (
    <div class="pgt-body">
      <div class="pgt-bar">
        <button class="icon-btn small dir-back" onClick={onBack} aria-label="Back">
          <Icon name="back" size={16} />
        </button>

        <div
          class={`pgt-pov${isYouPOV ? '' : ' custom'}`}
          title="Current perspective center (double-click any person to view from their perspective)"
          onClick={() => {
            if (state.povNodes.length === 1) applySelection([{ kind: 'person', n: state.povNodes[0] }], { fly: true });
            else applySelection(state.povNodes.map((n) => ({ kind: 'person', n })), { fly: true });
          }}
        >
          {state.povNodes.length === 1 && <AvatarDot state={state} n={state.povNodes[0]} sm />}
          <span class="pgt-pov-tag">From</span>
          <span class="pgt-pov-lbl">{isYouPOV ? 'You' : state.povNodes.map((n) => shortText(n.label, state.povNodes.length > 1 ? 10 : 15)).join(' + ')}</span>
          {!isYouPOV && (
            <button
              class="pgt-pov-x"
              title="Back to You (Y)"
              aria-label="Reset perspective to You"
              onClick={(e) => {
                e.stopPropagation();
                switchPOV([state.nodes[0]], false);
              }}
            >
              ×
            </button>
          )}
        </div>

        <Finder state={state} onPick={reveal} />

        <div class="pgt-seg" role="group" aria-label="Closeness basis">
          <button aria-pressed={tw.metric === 'time'} title="Shared mutual time spent together (hours & minutes)" onClick={() => updateTw({ metric: 'time' }, { reweigh: true })}>
            Time
          </button>
          <button aria-pressed={tw.metric === 'share'} title="Mutual fraction of each other's social time (%)" onClick={() => updateTw({ metric: 'share' }, { reweigh: true })}>
            % Share
          </button>
        </div>

        <div class="pgt-seg" role="group" aria-label="Time decay half-life">
          {([
            [0, 'All', 'All time, no decay'],
            [1, '1 yr', '1-year half-life'],
            [2, '2 mo', '2-month half-life'],
          ] as const).map(([v, lbl, title]) => (
            <button key={v} aria-pressed={tw.when === v} title={title} onClick={() => updateTw({ when: v }, { reweigh: true })}>
              {lbl}
            </button>
          ))}
        </div>

        <div class="pgt-filters-wrap" ref={filtersRef}>
          <button
            type="button"
            class="pgt-btn pgt-filters-btn"
            aria-pressed={filtersOpen || popoverCount > 0}
            aria-expanded={filtersOpen}
            aria-haspopup="dialog"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <Icon name="filter" size={13} /> Filters
            {popoverCount > 0 && <span class="pgt-badge pgt-filter-badge">{popoverCount}</span>}
          </button>
          {filtersOpen && (
            <div class="pgt-filters-pop" data-overlay="" role="dialog" aria-label="Graph filters">
              <div class="pgt-filters-head">
                <b>Filters &amp; display</b>
                {filtersActive && (
                  <button type="button" class="pgt-link" onClick={resetFilters}>
                    Reset
                  </button>
                )}
                <button type="button" class="pgt-x" aria-label="Close filters" onClick={() => setFiltersOpen(false)}>
                  ×
                </button>
              </div>
              <div class="pgt-filters-field">
                <span class="pgt-filters-label">Server or group</span>
                <Picker
                  class="pgt-place-picker"
                  aria-label="Server or group"
                  title="Server or group"
                  value={graphFilters.place}
                  onChange={(place) => updateFilters({ place })}
                  options={placeOptions}
                />
              </div>
              <div class="pgt-filters-field">
                <span class="pgt-filters-label">Show</span>
                <div class="pgt-filters-chips" role="group" aria-label="Show">
                  <button
                    type="button"
                    class="pgt-btn sm"
                    aria-pressed={graphFilters.groups}
                    onClick={() => updateFilters({ groups: !graphFilters.groups })}
                  >
                    Groups
                  </button>
                  <button
                    type="button"
                    class="pgt-btn sm"
                    aria-pressed={graphFilters.spaces}
                    onClick={() => updateFilters({ spaces: !graphFilters.spaces })}
                  >
                    Servers
                  </button>
                  <button
                    type="button"
                    class="pgt-btn sm"
                    aria-pressed={tw.mutual}
                    title="Discount one-way ties via geometric mean"
                    onClick={() => updateTw({ mutual: !tw.mutual }, { reweigh: true })}
                  >
                    Reciprocal
                  </button>
                </div>
              </div>
              <div class="pgt-filters-field">
                <span class="pgt-filters-label">Display</span>
                <div class="pgt-filters-chips" role="group" aria-label="Display">
                  <button type="button" class="pgt-btn sm" aria-pressed={tw.mini} onClick={() => updateTw({ mini: !tw.mini })}>
                    Minimap
                  </button>
                  <button type="button" class="pgt-btn sm" aria-pressed={tw.edge} onClick={() => updateTw({ edge: !tw.edge })}>
                    Edge markers
                  </button>
                  <button type="button" class="pgt-btn sm" aria-pressed={tw.carve} onClick={() => updateTw({ carve: !tw.carve })}>
                    Carve blobs
                  </button>
                  <button
                    type="button"
                    class="pgt-btn sm pgt-hide-labels"
                    title="Show just the graph without names, pictures or time labels"
                    onClick={() => {
                      setFiltersOpen(false);
                      labelsHidden.value = true;
                    }}
                  >
                    <Icon name="eyeOff" size={14} /> Hide labels
                  </button>
                </div>
              </div>
              {offPlaces.length > 0 && (
                <div class="pgt-filters-field">
                  <span class="pgt-filters-label">Places left out ({offPlaces.length})</span>
                  <div class="pgt-chips">
                    {offPlaces.map((pl) => (
                      <button
                        type="button"
                        key={pl.q}
                        title="Count this place again"
                        onClick={() => {
                          pl.on = true;
                          reweigh();
                        }}
                      >
                        {shortText(pl.name, 22)} ×
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {filtersActive && (
          <button type="button" class="pgt-btn pgt-reset-btn" onClick={resetFilters}>
            <Icon name="x" size={13} /> Reset filters
          </button>
        )}

        <button class="pgt-btn" aria-pressed={multiAdd || sel.length >= 2} title="Toggle multi-select mode (or Shift+click)" onClick={() => setMultiAdd((m) => !m)}>
          {sel.length >= 2 ? (
            <>
              Selected <span class="pgt-badge">{sel.length}</span>
            </>
          ) : multiAdd ? (
            'Adding…'
          ) : (
            'Select +'
          )}
        </button>

        <button
          class="pgt-btn"
          aria-pressed={tuneOpen}
          onClick={() => {
            const next = !tuneOpen;
            setTuneOpen(next);
            if (next) {
              if (sheet.value) setSheetCollapsed(false);
              else if (asideHidden) setAsideHidden(false);
            }
          }}
        >
          Tune
        </button>

        <HeaderTools onReload={onReload} asideHidden={sheet.value ? sheetCollapsed : asideHidden} onToggleAside={toggleAside} refreshing={refreshing} />
      </div>

      {state.allNets.length > 1 && (
        <div class="pgt-netbar">
          <div class="pgt-nets" aria-label="Filter by platform">
            <button aria-pressed={filterNets.size === 0} onClick={() => toggleNet('')}>
              All
            </button>
            {state.allNets.map((net) => (
              <button key={net} aria-pressed={filterNets.has(net)} class={povNetSet.has(net) ? '' : 'empty'} onClick={() => toggleNet(net)}>
                {netName(net as P.Network)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div class="pgt-main">
        <div
          class={`pgt-stage${hidden ? ' pgt-unlabelled' : ''}`}
          ref={stageRef}
          popover={hidden ? 'manual' : undefined}
          role={hidden ? 'dialog' : undefined}
          aria-modal={hidden || undefined}
          aria-label={hidden ? 'People graph without labels' : undefined}
        >
          <canvas class="pgt-cv" ref={cvRef} tabIndex={0} aria-label="People graph canvas" />
          {!hidden && pinnedPerson && pinnedRoutes && (
            <div class="pgt-quick" role="region" aria-label="Pinned person actions">
              <AvatarDot state={state} n={pinnedPerson} sm />
              <span class="pgt-quick-nm">{shortText(pinnedPerson.name, 22)}</span>
              <button class="pgt-btn primary sm" onClick={() => go(pinnedRoutes.profile)} title="Open profile (P)">
                <Icon name="user" size={12} /> Profile
              </button>
              {pinnedRoutes.chat && (
                <button class="pgt-btn sm" onClick={() => go(pinnedRoutes.chat!)}>
                  Chat
                </button>
              )}
              {state.povNodes.length === 1 && state.povNodes[0] === pinnedPerson ? (
                <button class="pgt-btn sm" onClick={() => switchPOV([state.nodes[0]], false)}>
                  Back to You
                </button>
              ) : (
                <button class="pgt-btn sm" onClick={() => switchPOV([pinnedPerson], false)}>
                  View from
                </button>
              )}
              <button class="pgt-quick-x" aria-label="Unpin" title="Unpin (Esc)" onClick={() => applySelection([])}>
                ×
              </button>
            </div>
          )}
          {!hidden && sel.length >= 2 && (
            <div class="pgt-selfloat">
              {sel.map((s, idx) => {
                const c = SEL_COLORS[idx % SEL_COLORS.length];
                const lbl = s.kind === 'person' ? shortText(s.n.name, 18) : shortText(state.places[s.g].name, 18);
                return (
                  <span key={idx} class="pgt-selchip" style={{ borderColor: c }}>
                    <span class="pgt-dot" style={{ background: c }} />
                    {lbl}
                    <button
                      aria-label={`Remove ${lbl}`}
                      onClick={() => {
                        const next = sel.filter((_, i) => i !== idx);
                        applySelection(next);
                      }}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {hidden ? (
            <ShowLabels stage={stageRef} onShow={() => (labelsHidden.value = false)} />
          ) : (
            <Key
              state={state}
              isYouPOV={isYouPOV}
              metric={tw.metric}
              multiSel={sel.length >= 2}
              aboveMini={tw.mini}
              onTune={() => {
                setTuneOpen(true);
                if (sheet.value) setSheetCollapsed(false);
                else if (asideHidden) setAsideHidden(false);
              }}
            />
          )}
          <div class="pgt-zoom">
            <button title="Zoom in (+)" aria-label="Zoom in" onClick={() => canvasRef.current?.zoom(1.4)}>
              +
            </button>
            <button title="Zoom out (-)" aria-label="Zoom out" onClick={() => canvasRef.current?.zoom(1 / 1.4)}>
              −
            </button>
            <button title="Fit close circle, then everyone (0)" aria-label="Fit view" onClick={() => canvasRef.current?.fitToggle()}>
              ⤢
            </button>
            <button title="Fit pinned connections (F)" aria-label="Fit selection" onClick={() => canvasRef.current?.fitTies()}>
              ◎
            </button>
          </div>
        </div>

        <div ref={aside} class={`pgt-aside${sheetCollapsed ? ' collapsed' : ''}${asideHidden ? ' hidden' : ''}`}>
          <Inspector
            state={state}
            tw={tw}
            sel={sel}
            selMode={selMode}
            multiAdd={multiAdd}
            hover={hover}
            blurb={blurbNode}
            sheetCollapsed={sheetCollapsed}
            onToggleSheet={() => setSheetCollapsed((c) => !c)}
            onHideAside={toggleAside}
            onHoverPlace={(g) => canvasRef.current?.setExternalHoverPlace(g)}
            onPick={(item, add, fly) => toggleItem(item, add, fly)}
            onSetSelection={applySelection}
            onSetSelMode={(m) => {
              setSelMode(m);
              if (state.povNodes.length > 1) applyPOV(state, tw, m);
              canvasRef.current?.setSelection(sel, m);
            }}
            onToggleMultiAdd={() => setMultiAdd((m) => !m)}
            onSwitchPOV={(ns) => switchPOV(ns, false)}
            onFitSel={() => canvasRef.current?.fitTies()}
            onTogglePlace={(g, on) => {
              state.places[g].on = on;
              reweigh();
            }}
            onToggleNet={toggleNet}
          />

          {tuneOpen && (
            <aside class="pgt-tweaks" aria-label="Graph settings">
              <div class="pgt-panel-mode">
                <span class="pgt-tag">Settings</span>
                <button class="pgt-x" aria-label="Close settings" onClick={() => setTuneOpen(false)}>
                  ×
                </button>
              </div>
              <h3>Shared attention time</h3>
              <p class="pgt-note">
                Every interaction is measured in <b>minutes</b> of shared attention (split across active speakers <code>1/(k−1)</code> in group chats and voice calls).
              </p>
              <label class="pgt-trow">
                Reciprocity (geometric mean)
                <input type="checkbox" checked={tw.mutual} onChange={(e) => updateTw({ mutual: (e.target as HTMLInputElement).checked }, { reweigh: true })} />
              </label>
              <label class="pgt-trow" title="0 = direct time only; higher lifts 2-hop friends via time-allocation Markov walk">
                Multi-hop reach
                <input
                  type="range"
                  min="0"
                  max="0.6"
                  step="0.05"
                  value={tw.hops}
                  onInput={(e) => updateTw({ hops: +(e.target as HTMLInputElement).value }, { reweigh: true })}
                />
                <span class="pgt-val">{tw.hops.toFixed(2).replace(/\.?0+$/, '')}</span>
              </label>
              <h4>Time channels (1.0 = real minutes)</h4>
              {TIME_CHANNELS.map((ch, idx) => (
                <label key={ch.short} class="pgt-trow">
                  {ch.label}
                  <input
                    type="range"
                    min="0"
                    max="3"
                    step="0.1"
                    value={tw.w[idx]}
                    onInput={(e) => {
                      const nextW = [...tw.w] as [number, number, number, number];
                      nextW[idx] = +(e.target as HTMLInputElement).value;
                      updateTw({ w: nextW }, { reweigh: true });
                    }}
                  />
                  <span class="pgt-val">{tw.w[idx].toFixed(1).replace(/\.0$/, '')}</span>
                </label>
              ))}
              <button
                class="pgt-btn sm"
                style={{ marginTop: '8px' }}
                onClick={() => {
                  state.places.forEach((pl) => (pl.on = true));
                  const emptyNets = new Set<string>();
                  setFilterNets(emptyNets);
                  setGraphFilters(DEFAULT_GRAPH_FILTERS);
                  setTw(DEFAULT_SETTINGS);
                  reweigh(DEFAULT_SETTINGS, emptyNets, selModeRef.current, DEFAULT_GRAPH_FILTERS);
                }}
              >
                Reset to real minutes
              </button>

              <h4>Places left out</h4>
              <div class="pgt-chips">
                {state.places.filter((pl) => !pl.on && !pl.isDM).length ? (
                  state.places
                    .filter((pl) => !pl.on && !pl.isDM)
                    .map((pl) => (
                      <button
                        key={pl.q}
                        title="Count this place again"
                        onClick={() => {
                          pl.on = true;
                          reweigh();
                        }}
                      >
                        {shortText(pl.name, 22)} ×
                      </button>
                    ))
                ) : (
                  <span class="pgt-note">None.</span>
                )}
              </div>

              <details class="pgt-details">
                <summary>Blobs &amp; layout</summary>
                <label class="pgt-trow">
                  Blob smoothness
                  <input type="range" min="10" max="54" step="2" value={tw.sminK} onInput={(e) => updateTw({ sminK: +(e.target as HTMLInputElement).value })} />
                  <span class="pgt-val">{tw.sminK}</span>
                </label>
                <label class="pgt-trow">
                  Places drawn
                  <input type="range" min="0" max="24" step="1" value={tw.many} onInput={(e) => updateTw({ many: +(e.target as HTMLInputElement).value })} />
                  <span class="pgt-val">{tw.many}</span>
                </label>
                <label class="pgt-trow">
                  Smoothly carve non-members
                  <input type="checkbox" checked={tw.carve} onChange={(e) => updateTw({ carve: (e.target as HTMLInputElement).checked })} />
                </label>
                <label class="pgt-trow">
                  Peer pull
                  <input type="range" min="0" max="4" step="0.05" value={tw.pull} onInput={(e) => updateTw({ pull: +(e.target as HTMLInputElement).value }, { heat: true })} />
                </label>
                <label class="pgt-trow">
                  Center pull
                  <input type="range" min="0" max="5" step="0.05" value={tw.you} onInput={(e) => updateTw({ you: +(e.target as HTMLInputElement).value }, { heat: true })} />
                </label>
                <div class="pgt-trow">
                  Background lines
                  <Picker
                    aria-label="Background lines"
                    title="Background lines"
                    value={tw.lines}
                    onChange={(lines) => updateTw({ lines: lines as TimeSettings['lines'] })}
                    options={[
                      { value: 'strong', label: "Each person's closest" },
                      { value: 'picked', label: "Only active's" },
                      { value: 'all', label: 'All, faint' },
                    ]}
                  />
                </div>
                <label class="pgt-trow">
                  Offscreen edge markers
                  <input type="checkbox" checked={tw.edge} onChange={(e) => updateTw({ edge: (e.target as HTMLInputElement).checked })} />
                </label>
                <label class="pgt-trow">
                  Small map
                  <input type="checkbox" checked={tw.mini} onChange={(e) => updateTw({ mini: (e.target as HTMLInputElement).checked })} />
                </label>
                <div class="pgt-trow">
                  Wheel
                  <Picker
                    aria-label="Wheel behavior"
                    title="Wheel behavior"
                    value={tw.wheel}
                    onChange={(wheel) => updateTw({ wheel: wheel as TimeSettings['wheel'] })}
                    options={[
                      { value: 'auto', label: 'Mouse zooms, touchpad pans' },
                      { value: 'zoom', label: 'Always zooms' },
                      { value: 'pan', label: 'Always pans' },
                    ]}
                  />
                </div>
              </details>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

interface InspectorProps {
  state: TimeGraphState;
  tw: TimeSettings;
  sel: SelItem[];
  selMode: 'shared' | 'union';
  multiAdd: boolean;
  hover: { n: TNode | null; g: number };
  blurb: JSX.Element;
  sheetCollapsed: boolean;
  onToggleSheet: () => void;
  onHideAside: () => void;
  onHoverPlace: (g: number) => void;
  onPick: (item: SelItem, add: boolean, fly: boolean) => void;
  onSetSelection: (sel: SelItem[], opts?: { fly?: boolean }) => void;
  onSetSelMode: (m: 'shared' | 'union') => void;
  onToggleMultiAdd: () => void;
  onSwitchPOV: (ns: TNode[]) => void;
  onFitSel: () => void;
  onTogglePlace: (g: number, on: boolean) => void;
  onToggleNet: (net: string) => void;
}

function Inspector(props: InspectorProps) {
  const { state, tw, sel, selMode, multiAdd, hover, sheetCollapsed } = props;

  // Decide what the always-on side panel outlines right now:
  // 1) Whatever is currently hovered on the canvas
  // 2) Otherwise pinned selection (single or multi-select comparison)
  // 3) Otherwise current perspective overview
  let mode: 'hover' | 'pin' | 'multi' | 'overview' = 'overview';
  let item: SelItem | null = null;
  if (hover.n) {
    mode = 'hover';
    item = { kind: 'person', n: hover.n };
  } else if (hover.g >= 0) {
    mode = 'hover';
    item = { kind: 'place', g: hover.g };
  } else if (sel.length === 1) {
    mode = 'pin';
    item = sel[0];
  } else if (sel.length >= 2) {
    mode = 'multi';
  } else {
    mode = 'overview';
    item = state.povNodes.length === 1 ? { kind: 'person', n: state.povNodes[0] } : null;
  }

  const placeChip = (q: number, extra?: string) => {
    if (q < 0) {
      return (
        <span key={`neg-${q}`} class="pgt-pill">
          <span class="pgt-dot hollow" />
          {q === -1 ? 'Direct chat' : 'Elsewhere'}
          {extra && <small>{extra}</small>}
        </span>
      );
    }
    const pl = state.places[q];
    if (!pl) return null;
    if (pl.isDM) {
      return (
        <span key={q} class="pgt-pill">
          <span class="pgt-dot hollow" />
          {pl.name}
          {extra && <small>{extra}</small>}
        </span>
      );
    }
    return (
      <button
        key={q}
        onMouseEnter={() => props.onHoverPlace(q)}
        onMouseLeave={() => props.onHoverPlace(-1)}
        onClick={(e) => props.onPick({ kind: 'place', g: q }, e.shiftKey || e.ctrlKey || e.metaKey, !(e.shiftKey || e.ctrlKey || e.metaKey || multiAdd))}
      >
        <span class="pgt-dot" style={{ background: placeColor(pl) }} />
        {shortText(pl.name, 24)}
        {extra && <small>{extra}</small>}
      </button>
    );
  };

  const whereText = (e: TPair) => {
    if (!e.pw.length) return '';
    const p0 = e.pw[0][0];
    const pl = p0 >= 0 ? state.places[p0] : null;
    const nm = pl ? (pl.isDM ? pl.name : shortText(pl.name, 19)) : 'Direct';
    return nm + (e.pw.length > 1 ? ` +${e.pw.length - 1}` : '');
  };

  const PersonRow = ({ n, w, sub, top, bot, showAdd }: { n: TNode; w: number; sub?: string; top: string; bot?: string; showAdd: boolean }) => (
    <button
      class="pgt-tie"
      onClick={(e) => props.onPick({ kind: 'person', n }, e.shiftKey || e.ctrlKey || e.metaKey, !(e.shiftKey || e.ctrlKey || e.metaKey || multiAdd))}
    >
      <AvatarDot state={state} n={n} />
      <span class="pgt-nm">
        {n.name}
        {sub && <small>{sub}</small>}
      </span>
      <span class="pgt-stat">
        <b>{top}</b>
        {bot && <small>{bot}</small>}
      </span>
      <span class="pgt-w">
        <i style={{ width: `${Math.round(Math.min(1, w) * 100)}%` }} />
      </span>
      {!n.you && (
        <span
          class="pgt-prof"
          title={`Open ${n.name}'s profile`}
          aria-label={`Open ${n.name}'s profile`}
          onClick={(e) => {
            e.stopPropagation();
            go(routeForPerson(n).profile);
          }}
        >
          <Icon name="user" size={11} />
        </span>
      )}
      {showAdd && (
        <span
          class="pgt-add"
          title="Add to selection"
          onClick={(e) => {
            e.stopPropagation();
            props.onPick({ kind: 'person', n }, true, false);
          }}
        >
          +
        </span>
      )}
    </button>
  );

  const mobileToggle = (
    <button class="pgt-sheet-btn" onClick={props.onToggleSheet}>
      {sheetCollapsed ? 'Expand ▲' : 'Hide ▼'}
    </button>
  );

  const asideHideBtn = (
    <button class="pgt-x pgt-hide-btn" title="Hide sidebar (I)" aria-label="Hide sidebar" onClick={props.onHideAside}>
      »
    </button>
  );

  if ((mode === 'hover' || mode === 'pin' || mode === 'overview') && item?.kind === 'person') {
    const n = item.n;
    const isCenter = state.povNodes.length === 1 && state.povNodes[0] === n;
    const singlePin = sel.length === 1 && sel[0].kind === 'person' ? sel[0].n : null;
    const refNode = mode === 'hover' && singlePin && singlePin !== n ? singlePin : state.povNodes.length === 1 ? state.povNodes[0] : state.nodes[0];
    const tieRef = n !== refNode ? n.adj.find((x) => x.n === refNode) : undefined;
    const pNets = (n.nets.length ? n.nets : [...n.netW.keys()])
      .filter((net) => !n.you || (n.netW.get(net) ?? 0) > 0)
      .sort((a, b) => (n.netW.get(b) ?? 0) - (n.netW.get(a) ?? 0))
      .slice(0, 6);
    const totN = [...n.netW.values()].reduce((t, x) => t + x, 0) || 1;
    const routes = !n.you ? routeForPerson(n) : null;

    return (
      <aside class="pgt-panel" aria-live="polite">
        <div class="pgt-panel-mode">
          <span class={`pgt-tag${mode === 'hover' ? ' live' : mode === 'pin' ? ' pin' : ''}`}>{mode === 'hover' ? 'Hovering' : mode === 'pin' ? 'Pinned' : 'Overview'}</span>
          <span>
            {mode === 'pin' ? (
              <button class="pgt-x" title="Unpin (Esc)" onClick={() => props.onSetSelection([])}>
                × Unpin
              </button>
            ) : (
              <>
                {mobileToggle}
                {asideHideBtn}
              </>
            )}
          </span>
        </div>

        <h3 class="pgt-title">
          <AvatarDot state={state} n={n} />
          <span>{n.name}</span>
        </h3>

        {pNets.length > 0 && (
          <div class="pgt-chips">
            {pNets.map((net) => {
              const share = Math.round(((n.netW.get(net) ?? 0) / totN) * 100);
              return (
                <button key={net} title={`Filter graph to ${netName(net as P.Network)}`} onClick={() => props.onToggleNet(net)}>
                  {netName(net as P.Network)}
                  {share > 0 && <small>{share}%</small>}
                </button>
              );
            })}
          </div>
        )}

        {mode !== 'hover' && (
          <div class="pgt-actions">
            {!isCenter ? (
              <button class="pgt-btn primary sm" onClick={() => props.onSwitchPOV([n])}>
                View from {n.you ? 'You' : shortText(n.label, 14)}
              </button>
            ) : !n.you ? (
              <button class="pgt-btn sm" onClick={() => props.onSwitchPOV([state.nodes[0]])}>
                Back to You
              </button>
            ) : null}
            {mode === 'pin' && (
              <button class="pgt-btn sm" aria-pressed={multiAdd} onClick={props.onToggleMultiAdd}>
                + Compare
              </button>
            )}
            {mode === 'pin' && routes && (
              <button class="pgt-btn sm" onClick={() => go(routes.profile)}>
                Profile
              </button>
            )}
            {mode === 'pin' && routes?.chat && (
              <button class="pgt-btn sm" onClick={() => go(routes.chat!)}>
                Chat
              </button>
            )}
          </div>
        )}

        {tieRef && mode === 'hover' && singlePin === refNode ? (
          <div class="pgt-pair hi">
            <div class="pgt-pair-hd">
              <AvatarDot state={state} n={refNode} sm /> {shortText(refNode.label, 11)} ↔ <AvatarDot state={state} n={n} sm /> {shortText(n.label, 11)}
            </div>
            <p class="pgt-note">
              <b>{fmtMin(tieRef.e.mins)}</b> mutual ({fmtPct(tieRef.e.mins / (refNode.totMin + SHARE_PRIOR))} of {refNode.you ? 'your' : `${shortText(refNode.label, 10)}'s`} time) ·{' '}
              {recipText(tieRef.e, refNode)}
            </p>
            <div class="pgt-chips">{tieRef.e.pw.slice(0, 4).map(([q, m]) => placeChip(q, ` ${fmtMin(m)}`))}</div>
          </div>
        ) : !isCenter ? (
          <>
            <h4>With {refNode.you ? 'you' : shortText(refNode.label, 16)}</h4>
            {tieRef ? (
              <>
                <p class="pgt-big">
                  {fmtMin(tieRef.e.mins)} · {fmtPct(tieRef.e.mins / (refNode.totMin + SHARE_PRIOR))} of {refNode.you ? 'your' : `${shortText(refNode.label, 12)}'s`} time
                </p>
                <div class="pgt-meta">
                  <span>
                    Rank <b>#{n.rank + 1}</b>/{state.nFocal}
                  </span>
                  <span>
                    Their share <b>{fmtPct(tieRef.e.mins / (n.totMin + SHARE_PRIOR))}</b>
                  </span>
                  <span>{recipText(tieRef.e, refNode)}</span>
                </div>
                <ul class="pgt-why">
                  {channelBreakdown(tieRef.e, tw).map((x) => (
                    <li key={x.k}>
                      <b>{fmtMin(x.m)}</b> {TIME_CHANNELS[x.k].short}
                    </li>
                  ))}
                </ul>
                <div class="pgt-chips">{tieRef.e.pw.slice(0, 5).map(([q, m]) => placeChip(q, ` ${fmtMin(m)}`))}</div>
              </>
            ) : n.indirectRank >= 0 ? (
              <p class="pgt-note">
                No direct time seen with {refNode.you ? 'you' : shortText(refNode.label, 14)}, but <b>#{n.indirectRank + 1} in their 2-hop circle</b>.
              </p>
            ) : (
              <p class="pgt-note">No direct time seen with {refNode.you ? 'you' : shortText(refNode.label, 14)}.</p>
            )}
          </>
        ) : (
          <>
            <div class="pgt-meta">
              <span>
                Visible time <b>{fmtMin(n.totMin)}</b>
              </span>
              <span>
                People <b>{state.ranked.length}</b>
              </span>
              <span>
                Places <b>{state.byMass.filter((g) => g.on && g.all.length >= 3).length}</b>
              </span>
            </div>
            {props.blurb}
          </>
        )}

        <h4>Groups &amp; servers ({n.mem.length})</h4>
        {n.mem.length ? <div class="pgt-chips">{n.mem.slice(0, 8).map((m) => placeChip(m.q, ` ${fmtMin(m.x)}`))}</div> : <p class="pgt-note">Direct chats only.</p>}

        <h4>Closest people ({isCenter ? n.adj.length : Math.max(0, n.adj.length - (tieRef ? 1 : 0))})</h4>
        {(isCenter ? n.adj : n.adj.filter((x) => x.n !== refNode)).slice(0, 35).map((x, k) => {
          const myP = x.e.mins / (n.totMin + SHARE_PRIOR);
          const top = tw.metric === 'share' ? fmtPct(myP) : fmtMin(x.e.mins);
          const bot = tw.metric === 'share' ? fmtMin(x.e.mins) : fmtPct(myP);
          return <PersonRow key={x.n.i} n={x.n} w={byRank(k)} sub={whereText(x.e)} top={top} bot={bot} showAdd={mode !== 'hover'} />;
        })}
      </aside>
    );
  }

  if ((mode === 'hover' || mode === 'pin') && item?.kind === 'place') {
    const gr = state.places[item.g];
    const share = new Map<number, number>();
    gr.all.forEach((m) => m.n.mem.forEach((o) => { if (o.q !== gr.q) share.set(o.q, (share.get(o.q) ?? 0) + 1); }));
    const kindLbl = (gr.kind === 'space' ? 'Server' : 'Group chat') + (gr.net ? ' on ' + netName(gr.net as P.Network) : '');
    const web = computeSingleWeb(state, item);
    const placeRoute = routeForPlace(gr);

    return (
      <aside class="pgt-panel" aria-live="polite">
        <div class="pgt-panel-mode">
          <span class={`pgt-tag${mode === 'hover' ? ' live' : ' pin'}`}>{mode === 'hover' ? 'Hovering' : 'Pinned'}</span>
          <span>
            {mode === 'pin' ? (
              <button class="pgt-x" title="Unpin (Esc)" onClick={() => props.onSetSelection([])}>
                × Unpin
              </button>
            ) : (
              <>
                {mobileToggle}
                {asideHideBtn}
              </>
            )}
          </span>
        </div>

        <h3 class="pgt-title">
          <span class="pgt-dot" style={{ background: placeColor(gr) }} />
          <span>{gr.name}</span>
        </h3>
        <div class="pgt-meta">
          <span>{kindLbl}</span>
          <span>
            <b>{gr.all.length}</b> active
          </span>
          <span>
            <b>{fmtMin(gr.totMin)}</b> total
          </span>
        </div>

        {mode === 'pin' && (
          <>
            <div class="pgt-actions">
              <button class="pgt-btn sm" aria-pressed={multiAdd} onClick={props.onToggleMultiAdd}>
                + Compare place
              </button>
              {placeRoute && (
                <button class="pgt-btn sm" onClick={() => go(placeRoute)}>
                  Open
                </button>
              )}
            </div>
            <label class="pgt-check">
              <input type="checkbox" checked={gr.on} onChange={(e) => props.onTogglePlace(gr.q, (e.target as HTMLInputElement).checked)} />
              Count this place&apos;s time
            </label>
          </>
        )}

        {gr.twinOf && (
          <p class="pgt-note">
            Nearly identical crowd to{' '}
            <button class="pgt-link" onClick={() => props.onPick({ kind: 'place', g: gr.twinOf!.q }, false, true)}>
              {gr.twinOf.name}
            </button>
            .
          </p>
        )}

        {gr.on && (
          <>
            <h4>Strongest pairs here</h4>
            {web.cross.length ? (
              web.cross.slice(0, 6).map((c) => (
                <button key={`${c.e.a.i}-${c.e.b.i}`} class="pgt-tie" onClick={() => props.onPick({ kind: 'person', n: c.e.a }, false, true)}>
                  <AvatarDot state={state} n={c.e.a} sm />
                  <AvatarDot state={state} n={c.e.b} sm />
                  <span class="pgt-nm">
                    {shortText(c.e.a.name, 11)} + {shortText(c.e.b.name, 11)}
                  </span>
                  <span class="pgt-stat">
                    <b>{fmtMin(c.x)}</b>
                  </span>
                </button>
              ))
            ) : (
              <p class="pgt-note">Only direct ties with focal person.</p>
            )}

            <h4>Shares people with</h4>
            {share.size ? (
              [...share]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 7)
                .map(([o, cnt]) => (
                  <button
                    key={o}
                    class="pgt-tie"
                    onMouseEnter={() => props.onHoverPlace(o)}
                    onMouseLeave={() => props.onHoverPlace(-1)}
                    onClick={() => props.onPick({ kind: 'place', g: o }, false, true)}
                  >
                    <span class="pgt-dot" style={{ background: placeColor(state.places[o]) }} />
                    <span class="pgt-nm">{state.places[o].name}</span>
                    <span class="pgt-stat">
                      <b>{cnt}</b>
                    </span>
                    {mode === 'pin' && (
                      <span
                        class="pgt-add"
                        title="Compare with this place"
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onPick({ kind: 'place', g: o }, true, false);
                        }}
                      >
                        +
                      </span>
                    )}
                  </button>
                ))
            ) : (
              <p class="pgt-note">Stands alone.</p>
            )}

            <h4>Active people ({gr.all.length})</h4>
            {gr.all.slice(0, 35).map((m, k) => (
              <PersonRow
                key={m.n.i}
                n={m.n}
                w={byRank(k)}
                sub={m.n.mem.length > 1 ? 'also ' + m.n.mem.filter((o) => o.q !== gr.q).slice(0, 2).map((o) => shortText(state.places[o.q].name, 16)).join(', ') : undefined}
                top={fmtMin(m.x)}
                showAdd={mode !== 'hover'}
              />
            ))}
          </>
        )}
      </aside>
    );
  }

  // Multi-selection comparison or Multi-POV overview
  const items: SelItem[] = sel.length >= 2 ? sel : state.povNodes.map((n) => ({ kind: 'person', n }));
  const selPeople = items.filter((s): s is { kind: 'person'; n: TNode } => s.kind === 'person').map((s) => s.n);
  const selPlaces = items.filter((s): s is { kind: 'place'; g: number } => s.kind === 'place');
  const multi = computeMultiWeb(state, items, selMode, tw.hops);
  const relList = [...multi.rel.entries()];
  const directAllCnt = relList.filter(([n]) => multi.relOwner.get(n)?.directAll).length;

  return (
    <aside class="pgt-panel" aria-live="polite">
      <div class="pgt-panel-mode">
        <span class="pgt-tag pin">Comparing {items.length}</span>
        <button class="pgt-x" onClick={() => props.onSetSelection([])}>
          × Clear
        </button>
      </div>
      <h3 class="pgt-title">{selPlaces.length === items.length ? 'Comparing places' : selPeople.length === items.length ? 'Comparing people' : 'Comparing items'}</h3>
      <div class="pgt-chips">
        {items.map((s, idx) => {
          const c = SEL_COLORS[idx % SEL_COLORS.length];
          const lbl = s.kind === 'person' ? shortText(s.n.name, 18) : shortText(state.places[s.g].name, 18);
          return (
            <button key={idx} style={{ borderColor: c }} onClick={() => props.onSetSelection(items.filter((_, i) => i !== idx))}>
              <span class="pgt-dot" style={{ background: c }} />
              {lbl} ×
            </button>
          );
        })}
      </div>
      <div class="pgt-actions">
        <div class="pgt-seg">
          <button aria-pressed={selMode === 'shared'} onClick={() => props.onSetSelMode('shared')}>
            Shared / Bridges
          </button>
          <button aria-pressed={selMode === 'union'} onClick={() => props.onSetSelMode('union')}>
            Combined
          </button>
        </div>
        {selPeople.length >= 2 && (
          <button class="pgt-btn primary sm" onClick={() => props.onSwitchPOV(selPeople)}>
            View from these
          </button>
        )}
        <button class="pgt-btn sm" onClick={props.onFitSel}>
          Fit
        </button>
      </div>

      {selPeople.length >= 2 && (
        <>
          <h4>Direct time</h4>
          {selPeople.flatMap((a, i) =>
            selPeople.slice(i + 1).map((b) => {
              const tie = a.adj.find((x) => x.n === b);
              return tie ? (
                <div key={`${a.i}-${b.i}`} class="pgt-pair hi">
                  <div class="pgt-pair-hd">
                    <AvatarDot state={state} n={a} sm /> {shortText(a.label, 11)} ↔ <AvatarDot state={state} n={b} sm /> {shortText(b.label, 11)}
                  </div>
                  <p class="pgt-note">
                    <b>{fmtMin(tie.e.mins)}</b> mutual · {recipText(tie.e, a)}
                  </p>
                  <div class="pgt-chips">{tie.e.pw.slice(0, 4).map(([q, m]) => placeChip(q, ` ${fmtMin(m)}`))}</div>
                </div>
              ) : (
                <div key={`${a.i}-${b.i}`} class="pgt-pair">
                  <div class="pgt-pair-hd">
                    <AvatarDot state={state} n={a} sm /> {shortText(a.label, 11)} · <AvatarDot state={state} n={b} sm /> {shortText(b.label, 11)}
                  </div>
                  <p class="pgt-note">No direct time seen — check shared bridges below.</p>
                </div>
              );
            }),
          )}
          {(() => {
            const sharedQ = state.byMass.filter((pl) => pl.on && selPeople.every((n) => n.mem.some((m) => m.q === pl.q)));
            return sharedQ.length > 0 ? (
              <>
                <h4>Shared places ({sharedQ.length})</h4>
                <div class="pgt-chips">{sharedQ.slice(0, 8).map((pl) => placeChip(pl.q))}</div>
              </>
            ) : null;
          })()}
        </>
      )}

      <h4>{selMode === 'shared' ? (directAllCnt ? `Mutual (${directAllCnt}) & bridges` : `2-hop bridges (${relList.length})`) : `Combined (${relList.length})`}</h4>
      {relList.length ? (
        relList.slice(0, 32).map(([n, w]) => {
          const parts: string[] = [];
          let sumM = 0;
          items.forEach((s) => {
            if (s.kind === 'person') {
              const t = s.n.adj.find((x) => x.n === n);
              if (t) {
                sumM += t.e.mins;
                parts.push(`${fmtMin(t.e.mins)} w/ ${s.n.you ? 'You' : shortText(s.n.label, 9)}`);
              }
            } else {
              const m = state.places[s.g]?.all.find((x) => x.n === n);
              if (m) {
                sumM += m.x;
                parts.push(`${fmtMin(m.x)} in ${shortText(state.places[s.g].name, 12)}`);
              }
            }
          });
          return <PersonRow key={n.i} n={n} w={w} sub={parts.join(' · ') || '2-hop bridge'} top={sumM > 0 ? fmtMin(sumM) : 'bridge'} showAdd={false} />;
        })
      ) : (
        <p class="pgt-note">No overlap under current filters.</p>
      )}
    </aside>
  );
}

/** What the colours, sizes and shapes mean; collapsed to a compact "? Key" button by default. */
function Key({
  state,
  isYouPOV,
  metric,
  multiSel,
  aboveMini,
  onTune,
}: {
  state: TimeGraphState;
  isYouPOV: boolean;
  metric: TimeSettings['metric'];
  multiSel: boolean;
  aboveMini: boolean;
  onTune: () => void;
}) {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(KEY_OPEN) === '1';
    } catch {
      return false;
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(KEY_OPEN, next ? '1' : '0');
    } catch {}
  };
  const placeCount = state.byMass.filter((pl) => pl.on && pl.all.length >= 3).length;
  if (!open)
    return (
      <button
        type="button"
        class={`pgt-key pgt-key-closed${aboveMini ? ' above-mini' : ''}`}
        aria-expanded={false}
        onClick={toggle}
        title="What the colours and shapes mean"
      >
        <span class="pgt-key-q" aria-hidden="true">?</span> Key
      </button>
    );
  return (
    <div class={`pgt-key${aboveMini ? ' above-mini' : ''}`} role="group" aria-label="Key">
      <div class="pgt-key-head">
        <b>Key</b>
        <button type="button" class="pgt-x" aria-label="Fold the key" onClick={toggle}>
          ×
        </button>
      </div>
      <div class="pgt-key-row">
        <i class="pgt-key-dot big" />
        <span>
          Bigger and nearer center the more {metric === 'share' ? 'mutual % share' : 'shared attention time'} —{' '}
          <button type="button" class="pgt-link" onClick={onTune}>
            Tune weights
          </button>
        </span>
      </div>
      <div class="pgt-key-row">
        <i class="pgt-key-shape square" />
        <span>
          Server, <i class="pgt-key-shape diamond" /> Group — smooth tinted blobs around active members <em>{placeCount.toLocaleString()}</em>
        </span>
      </div>
      <div class="pgt-key-row">
        <i class="pgt-key-dot" />
        <span>
          Outer dots — 2-hop connections via shared people <em>{state.indirectRanked.length.toLocaleString()}</em>
        </span>
      </div>
      <div class="pgt-key-row">
        <i class="pgt-key-line" />
        <span>Ties — hover or click any person to see shared time &amp; places</span>
      </div>
      {!isYouPOV && (
        <div class="pgt-key-row">
          <i class="pgt-key-dot you" />
          <span>Dashed gold ring — You, while viewing from another perspective</span>
        </div>
      )}
      {multiSel && (
        <div class="pgt-key-row">
          <i class="pgt-key-dot two" />
          <span>Coloured rings — pinned comparison items &amp; shared bridges</span>
        </div>
      )}
    </div>
  );
}

/** Find a person, server or group by name with combobox keyboard navigation. */
function Finder({ state, onPick }: { state: TimeGraphState; onPick: (item: SelItem) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const needle = q.trim().toLowerCase();
  const hits = useMemo<SelItem[]>(() => {
    if (!needle) return [];
    const exact: SelItem[] = [];
    const starts: SelItem[] = [];
    const rest: SelItem[] = [];
    for (const n of state.nodes) {
      const low = n.name.toLowerCase();
      if (low === needle) exact.push({ kind: 'person', n });
      else if (starts.length < 8 && low.startsWith(needle)) starts.push({ kind: 'person', n });
      else if (rest.length < 8 && low.includes(needle)) rest.push({ kind: 'person', n });
    }
    for (const pl of state.places) {
      if (pl.isDM) continue;
      const low = pl.name.toLowerCase();
      if (low === needle) exact.push({ kind: 'place', g: pl.q });
      else if (starts.length < 8 && low.startsWith(needle)) starts.push({ kind: 'place', g: pl.q });
      else if (rest.length < 8 && low.includes(needle)) rest.push({ kind: 'place', g: pl.q });
    }
    return [...exact, ...starts, ...rest].slice(0, 8);
  }, [needle, state]);
  const showHits = open && needle.length > 0;
  const activeIndex = hits.length > 0 ? Math.min(active, hits.length - 1) : 0;

  useOverlay(() => setOpen(false), wrapRef, showHits);
  useLayoutEffect(() => {
    if (!showHits) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [showHits]);

  const pick = (item: SelItem) => {
    setQ('');
    setOpen(false);
    setActive(0);
    onPick(item);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const act = finderKeyAction(e.key, showHits, activeIndex, hits.length, needle.length > 0);
    if (!act) return;
    e.preventDefault();
    if (act.type === 'close') {
      e.stopPropagation();
      setOpen(false);
    } else if (act.type === 'open') {
      setOpen(true);
      setActive(0);
    } else if (act.type === 'move') {
      setActive(act.index);
    } else if (act.type === 'pick') {
      pick(hits[act.index]);
    }
  };

  const listId = 'pgt-find-hits';
  return (
    <div class="pgt-find-wrap" ref={wrapRef}>
      <Icon name="search" size={14} />
      <input
        class="pgt-find"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showHits}
        aria-controls={showHits ? listId : undefined}
        aria-activedescendant={showHits && hits.length > 0 ? `${listId}-${activeIndex}` : undefined}
        aria-label="Find in the graph"
        autocomplete="off"
        placeholder="Find person or place…"
        value={q}
        onFocus={() => {
          if (needle) setOpen(true);
        }}
        onInput={(e) => {
          const v = (e.target as HTMLInputElement).value;
          setQ(v);
          setActive(0);
          setOpen(v.trim().length > 0);
        }}
        onKeyDown={onKeyDown}
      />
      {showHits && (
        <div id={listId} class="pgt-hits" data-overlay="" role="listbox">
          {hits.length > 0 ? (
            hits.map((item, i) => {
              const isPerson = item.kind === 'person';
              const pl = isPerson ? null : state.places[item.g];
              const label = isPerson ? item.n.name : pl!.name;
              const kind = isPerson ? (item.n.you ? 'you' : 'person') : pl!.kind === 'group' ? 'group' : 'server';
              return (
                <button
                  type="button"
                  key={isPerson ? `p-${item.n.i}` : `g-${item.g}`}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === activeIndex}
                  class={`pgt-hit${i === activeIndex ? ' active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(item)}
                >
                  {isPerson ? <AvatarDot state={state} n={item.n} sm /> : <span class="pgt-dot" style={{ background: placeColor(pl!) }} />}
                  <span class="pgt-hit-name">{label}</span>
                  <span class="pgt-hit-kind">{kind}</span>
                </button>
              );
            })
          ) : (
            <div class="pgt-hits-empty" role="status">
              No matches
            </div>
          )}
        </div>
      )}
    </div>
  );
}
