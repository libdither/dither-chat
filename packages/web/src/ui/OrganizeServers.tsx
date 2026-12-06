/**
 * The Organize view (docs/organize.md): rearrange many servers at once. A chunk of its own, loaded when it opens
 * (Reorganize.tsx OrganizeView), or at idle with the other pages left out of the first load (LazyPane.tsx).
 */
import './OrganizeServers.css';
import type * as P from '@dither-chat/protocol';
import { categoryThreshold, NETWORK_META, NETWORK_SPACE_CAP } from '@dither-chat/protocol';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { arrangedFolderItems, arrangedRail, freezeOrder, resort, setSort, SORT_LABELS, sortOf } from '../arrange.ts';
import { ago } from '../format.ts';
import { activityOfSpace, allCommunities, convTitle, folderLeaves, kindLabel, netName, parentFolder, placePref, railEntries, type RailEntry } from '../model.ts';
import { mayHold } from '../layout.ts';
import { leaveAccounts, openEditInvite, openLeaveSpace } from '../servers.ts';
import { api, db, go, patchPlaces, rev, saveFolders, toast } from '../state.ts';
import { usageSummary } from '../usage.ts';
import { Avatar, Modal } from './bits.tsx';
import { copy, openMenu, type MenuEntry } from './ContextMenu.tsx';
import { loadFrozenParts } from './FrozenPartsLazy.tsx';
import { Icon } from './icons.tsx';
import { pct, Sensitivity } from './Sensitivity.tsx';
import { SuggestedLayout } from './SuggestedLayout.tsx';
import { HELP, MODES } from './Reorganize.tsx';
import { currentPlan, loadPlanner, planner } from '../folderplan.ts';

// ------------------------------------------------------------------ bulk changes

type ItemKind = P.FolderItemKind;
const split = (key: string) => ({ kind: key.slice(0, key.indexOf(':')), id: key.slice(key.indexOf(':') + 1) });
const toKey = (it: { kind: string; id: string }) => `${it.kind}:${it.id}`;
const randomId = () => 'fld_' + Math.random().toString(36).slice(2, 12);
const asLayout = (fs: P.FolderView[]) => fs.map((f) => ({ id: f.id, items: f.items.map(toKey) }));
/**
 * What a move into `target` takes: places as they are; a folder itself where it may sit inside the target (one level),
 * else its contents, which merge. Out of every folder (`target` null), a folder goes as it is.
 */
const movable = (keys: string[], target: string | null = null) => [
  ...new Set(
    keys.flatMap((k) => {
      if (!k.startsWith('folder:')) return [k];
      if (target === null || mayHold(asLayout(db.folders), target, k)) return [k];
      return db.folders.find((f) => f.id === split(k).id)?.items.map(toKey).filter((x) => !x.startsWith('folder:') || mayHold(asLayout(db.folders), target, x)) ?? [];
    }),
  ),
];

/** Saves folders after a bulk move: a folder the move emptied goes; one that was already empty stays. */
function commit(folders: P.FolderView[]) {
  const had = new Set(db.folders.filter((f) => f.items.length).map((f) => f.id));
  saveFolders(folders.filter((f) => f.items.length || !had.has(f.id)));
  // In an automatic order, what changed takes its place now: you asked for it.
  if (sortOf('rail') !== 'manual') setTimeout(() => resort('asked'));
}

/** Moves places into a folder (or out of every folder, with null), keeping the folder's order. */
function moveToFolder(keys: string[], folderId: string | null) {
  const ks = new Set(movable(keys, folderId));
  if (!ks.size) return;
  const folders = db.folders.map((f) => ({ ...f, items: f.items.filter((it) => !ks.has(toKey(it))) }));
  const target = folderId ? folders.find((f) => f.id === folderId) : null;
  if (target) target.items = [...target.items, ...[...ks].filter((k) => k !== `folder:${folderId}`).map((k) => split(k) as { kind: ItemKind; id: string })];
  commit(folders);
}

/** A new folder of these places, where the first of them was in the rail. */
function newFolder(keys: string[], name: string): string | null {
  // Into a new folder, a folder goes whole unless it holds folders itself.
  const ks = [...new Set(keys.flatMap((k) => (k.startsWith('folder:') && db.folders.find((f) => f.id === split(k).id)?.items.some((i) => i.kind === 'folder') ? (db.folders.find((f) => f.id === split(k).id)?.items.map(toKey) ?? []) : [k])))];
  if (!ks.length) return null;
  const id = randomId();
  const set = new Set(ks);
  const order = railEntries().map((e) => e.key);
  const first = order.findIndex((k) => set.has(k) || keys.includes(k));
  const folders = db.folders.map((f) => ({ ...f, items: f.items.filter((it) => !set.has(toKey(it))) }));
  commit([...folders, { id, name, icon: null, color: null, items: ks.map((k) => split(k) as { kind: ItemKind; id: string }) }]);
  if (first >= 0) {
    const pos = placePref(split(order[first]).kind as P.PlaceKind, split(order[first]).id).position;
    patchPlaces([{ kind: 'folder', id, position: pos ?? first }]);
  }
  return id;
}

const prefable = (keys: string[]) => keys.map(split).filter((x) => x.kind !== 'person') as { kind: P.PlaceKind; id: string }[];
function togglePin(keys: string[]) {
  const xs = prefable(keys).filter((x) => topLevel().has(toKey(x)));
  if (!xs.length) return;
  const all = xs.every((x) => placePref(x.kind, x.id).pinned);
  patchPlaces(xs.map((x) => ({ ...x, pinned: !all })));
}
function toggleHidden(keys: string[]) {
  const xs = prefable(keys).filter((x) => x.kind !== 'folder');
  if (!xs.length) return;
  const all = xs.every((x) => placePref(x.kind, x.id).hidden);
  patchPlaces(xs.map((x) => ({ ...x, hidden: !all })));
}
const topLevel = () => new Set([...railEntries(), ...railEntries('hidden')].map((e) => e.key));

// ------------------------------------------------------------------ the view

interface Row {
  key: string;
  /** Inside this folder. */
  folder?: string;
  hidden?: boolean;
  frozen?: boolean;
  name: string;
  sub: string;
  icon: any;
}

function placeRow(key: string, folder?: string, hidden?: boolean): Row | null {
  const { kind, id } = split(key);
  if (kind === 'folder') {
    const f = db.folders.find((x) => x.id === id);
    if (!f) return null;
    const n = folderLeaves(f).length;
    const inner = f.items.filter((i) => i.kind === 'folder').length;
    return {
      key,
      folder,
      hidden,
      name: f.name,
      sub: `Folder · ${inner ? `${inner} ${inner === 1 ? 'folder' : 'folders'}, ` : ''}${n} ${n === 1 ? 'place' : 'places'}`,
      icon: (
        <span class="folder-row-icon" style={{ '--folder': f.color ?? '#8b93a7' } as any}>
          {f.icon ?? <Icon name="folder" />}
        </span>
      ),
    };
  }
  if (kind === 'space') {
    const s = db.spaces.get(id);
    if (!s) return null;
    return {
      key,
      folder,
      hidden,
      frozen: !!s.frozen,
      name: s.name,
      sub: `${netName(s.network)} ${NETWORK_META[s.network].spaceNoun}`,
      icon: (
        <span class={s.frozen ? 'org-frz-row-icon' : undefined}>
          <Avatar id={s.id} name={s.name} url={s.icon} size={30} square network={s.network} />
        </span>
      ),
    };
  }
  if (kind === 'person') {
    const p = db.persons.get(id);
    return p ? { key, folder, hidden, name: p.name, sub: 'Person', icon: <Avatar id={p.id} name={p.name} url={p.avatar} size={30} /> } : null;
  }
  const c = db.conversations.get(id);
  return c ? { key, folder, hidden, frozen: !!c.frozen, name: convTitle(c), sub: kindLabel(c), icon: <Avatar id={c.id} name={convTitle(c)} url={c.avatar} size={30} square network={c.network} /> } : null;
}

function allRows(): Row[] {
  const out: Row[] = [];
  const push = (r: Row | null) => r && out.push(r);
  const folder = (f: P.FolderView) => {
    for (const it of arrangedFolderItems(f)) {
      push(placeRow(toKey(it), f.id));
      const inner = it.kind === 'folder' ? db.folders.find((x) => x.id === it.id) : undefined;
      if (inner) folder(inner);
    }
  };
  for (const e of arrangedRail()) {
    push(placeRow(e.key));
    if (e.kind === 'folder') folder(e.folder);
  }
  for (const e of railEntries('hidden') as RailEntry[]) push(placeRow(e.key, undefined, true));
  return out;
}

function usageLine(key: string): string {
  const { kind, id } = split(key);
  if (kind === 'folder') return '';
  const u = usageSummary(kind as P.UsageKind, id);
  const m = Math.round(u.minutes);
  const time = m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m > 0 ? `${m} min` : '';
  return [time && `${time} lately`, u.lastVisit && `opened ${ago(u.lastVisit)}`].filter(Boolean).join(' · ');
}

const rowId = (r: Row) => `${r.key}|${r.folder ?? ''}`;

/** Folders shown on a loose place's line, at most this many before "Other…" (a phone shows two). */
const TARGETS = 3;
type Near = { folder: string; name: string }[];
/**
 * Where a loose place could go, its own list: the folder it fits best first (marked), then the planner's ranking of
 * the rest for this place, then any other folder by size. Inside an account's folder, only that account's folders.
 */
function moveTargets(key: string, inFolder: string | undefined, suggest: Near, near: Near): { folder: string; name: string; best: boolean }[] {
  const holds = (f: P.FolderView) => !f.items.some((i) => i.kind === 'folder');
  const scope = inFolder ? (db.folders.find((f) => f.id === inFolder)?.items.filter((i) => i.kind === 'folder').map((i) => db.folders.find((f) => f.id === i.id)).filter((f): f is P.FolderView => !!f) ?? []) : db.folders.filter(holds);
  const inScope = new Set(scope.map((f) => f.id));
  const ok = (id: string) => inScope.has(id) && db.folders.some((f) => f.id === id && holds(f)) && mayHold(asLayout(db.folders), id, key);
  const bySize = [...scope].sort((a, b) => b.items.length - a.items.length).map((f) => ({ folder: f.id, name: f.name }));
  const out: { folder: string; name: string; best: boolean }[] = [];
  for (const x of [...suggest, ...near, ...bySize]) {
    if (out.length >= TARGETS) break;
    if (!ok(x.folder) || out.some((o) => o.folder === x.folder)) continue;
    out.push({ folder: x.folder, name: db.folders.find((f) => f.id === x.folder)?.name ?? x.name, best: !out.length && suggest.some((y) => y.folder === x.folder) });
  }
  return out;
}

/** What the filter asks the model when matching by meaning: a question as typed, else "about …". */
const probeQuestion = (text: string) => (/\?\s*$/.test(text) ? text.trim() : `Is this community about ${text.trim()}?`);

/** A category's threshold now: what its slider says, else what the hub has. */
export const thresholdOf = (c: P.CategoryView, at: Record<string, number> = {}) => at[c.id] ?? categoryThreshold(c, db.categoryProvider);

export function saveThreshold(c: P.CategoryView, threshold: number | null) {
  return api(`/api/categories/${c.id}`, { method: 'PATCH', body: { threshold } }).catch((e) => toast({ kind: 'error', title: 'Could not save', body: e.message }));
}

type OrgTab = 'active' | 'lowuse' | 'frozen';

export function Organize({ onClose }: { onClose: () => void }) {
  rev.value;
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState(0);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<OrgTab>('active');
  const [draft, setDraft] = useState<{ name: string } | null>(null);
  const [archiveInfo, setArchiveInfo] = useState<P.SpacesArchiveInfoView | null>(null);
  const [bulkLeave, setBulkLeave] = useState<{ createInvites: boolean; running: string | null } | null>(null);
  const [rejoining, setRejoining] = useState<string | null>(null);
  /** Matching by meaning: the reranker's answer to the filter as a question, and how sure it must be. */
  const [meaning, setMeaning] = useState(false);
  const [probe, setProbe] = useState<{ question: string; p: Map<string, number>; provider: string } | null>(null);
  const [probing, setProbing] = useState<string | null>(null);
  const [cut, setCut] = useState(0.12);
  const list = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const draftInput = useRef<HTMLInputElement>(null);

  const loadArchiveInfo = () =>
    api<P.SpacesArchiveInfoView>('/api/spaces/archive-info')
      .then(setArchiveInfo)
      .catch(() => {});
  useEffect(() => {
    void loadArchiveInfo();
  }, [db.spaces.size]);

  const needle = q.trim().toLowerCase();
  const every = allRows();
  const frozenSpaces = allCommunities()
    .filter((s) => !!s.frozen)
    .sort((a, b) => (b.frozen?.at ?? 0) - (a.frozen?.at ?? 0));
  const frozenRows: Row[] = frozenSpaces.map((s) => ({
    key: `space:${s.id}`,
    frozen: true,
    name: s.name,
    sub: `${netName(s.network)} ${NETWORK_META[s.network].spaceNoun}`,
    icon: (
      <span class="org-frz-row-icon">
        <Avatar id={s.id} name={s.name} url={s.icon} size={30} square network={s.network} />
      </span>
    ),
  }));
  const activeRows = every.filter((r) => !r.frozen);
  const lowUseRows = useMemo(() => {
    if (tab !== 'lowuse') return [];
    const seen = new Set<string>();
    const spaces = activeRows.filter((r) => {
      if (!r.key.startsWith('space:') || seen.has(r.key)) return false;
      seen.add(r.key);
      return true;
    });
    const rank = (r: Row) => {
      const id = split(r.key).id;
      const u = usageSummary('space', id);
      return { mins: u.minutes, visit: u.lastVisit ?? 0, act: activityOfSpace(id) };
    };
    return [...spaces].sort((a, b) => {
      const x = rank(a);
      const y = rank(b);
      return x.mins - y.mins || x.visit - y.visit || x.act - y.act;
    });
  }, [tab, rev.value]);
  const pool = tab === 'frozen' ? frozenRows : tab === 'lowuse' ? lowUseRows : activeRows;
  const asked = meaning && probe && probe.question === probeQuestion(q) && !!needle;
  const scoreOf = (r: Row) => (asked ? probe!.p.get(r.key) : undefined);
  const scored = asked ? pool.filter((r) => scoreOf(r) !== undefined) : [];
  const rows = asked
    ? scored.filter((r) => scoreOf(r)! >= cut).sort((a, b) => scoreOf(b)! - scoreOf(a)!)
    : meaning && needle
      ? []
      : pool.filter((r) => !needle || r.name.toLowerCase().includes(needle) || r.sub.toLowerCase().includes(needle));
  const cappedAccounts = [...db.accounts.values()].filter((a) => NETWORK_SPACE_CAP[a.network] != null);
  // The suggested layout, and each loose server's nearest folders (docs/organize.md).
  useEffect(() => void loadPlanner(), []);
  const plan = useMemo(() => currentPlan(), [rev.value, planner.value]);

  const ask = async (text = q) => {
    if (!text.trim()) return;
    const question = probeQuestion(text);
    setProbing(question);
    try {
      const res = await api<P.CategoryProbe>('/api/categories/probe', { body: { question } });
      setProbe({ question, provider: res.provider, p: new Map(res.scores.map((x) => [`${x.kind}:${x.id}`, x.p])) });
      setCut(categoryThreshold(undefined, res.provider));
    } catch (e) {
      toast({ kind: 'error', title: 'Could not ask the model', body: (e as Error).message });
    } finally {
      setProbing((cur) => (cur === question ? null : cur));
    }
  };
  // Typing pauses ask by themselves; Enter asks at once.
  useEffect(() => {
    if (!meaning || !q.trim() || probe?.question === probeQuestion(q)) return;
    const t = setTimeout(() => void ask(), 900);
    return () => clearTimeout(t);
  }, [meaning, q]);
  const saveAsCategory = async () => {
    const name = q.trim().replace(/\?$/, '');
    await api('/api/categories', { body: { name: name.charAt(0).toUpperCase() + name.slice(1), question: probeQuestion(q), threshold: cut } });
    toast({ kind: 'info', title: `Category “${name}”`, body: 'Every place is being scored for it; its folder will be suggested here.' });
  };
  // Only what is still there counts: a place that moved into a folder is a different row now.
  const selRows = pool.filter((r) => sel.has(rowId(r)));
  const keys = [...new Set(selRows.map((r) => r.key))];
  const leavableSpaces = keys
    .map(split)
    .filter((x) => x.kind === 'space')
    .map((x) => db.spaces.get(x.id))
    .filter((s): s is P.SpaceView => !!s && !s.frozen && leaveAccounts(s, db.accounts).length > 0);
  const anyFolderMember = selRows.some((r) => r.folder);
  const allPinned = selRows.length > 0 && selRows.every((r) => !r.folder && placePref(split(r.key).kind as P.PlaceKind, split(r.key).id).pinned);
  const allHidden = selRows.length > 0 && selRows.every((r) => r.hidden);
  const mode = sortOf('rail');

  const runBulkFreeze = async (createInvites: boolean) => {
    const targets = [...leavableSpaces];
    if (!targets.length) return;
    let frozen = 0;
    const failed: string[] = [];
    for (let i = 0; i < targets.length; i++) {
      const s = targets[i]!;
      const leavers = leaveAccounts(s, db.accounts);
      const acc = leavers[0];
      if (!acc) continue;
      setBulkLeave({ createInvites, running: `Leaving ${i + 1} of ${targets.length}: ${s.name}…` });
      try {
        await api<P.LeaveResult>(`/api/spaces/${s.id}/leave`, { body: { accountId: acc.id, keep: true, ...(createInvites ? { createInvite: true } : {}) } });
        frozen++;
      } catch (e) {
        failed.push(`${s.name}: ${(e as Error).message}`);
      }
      if (i + 1 < targets.length) await new Promise((r) => setTimeout(r, 450));
    }
    setBulkLeave(null);
    clear();
    void loadArchiveInfo();
    if (frozen > 0) {
      toast({ kind: 'info', title: `Left & froze ${frozen} ${frozen === 1 ? 'server' : 'servers'}`, body: failed.length ? `${failed.length} skipped: ${failed[0]}` : 'Stored messages remain searchable in Frozen archives.' }, 4500);
    } else if (failed.length) {
      toast({ kind: 'error', title: 'Could not leave selected servers', body: failed[0] ?? '' });
    }
  };

  const toggle = (i: number, range = false, from = focus) => {
    const next = new Set(sel);
    const start = anchor ?? from;
    if (range) {
      if (anchor === null) setAnchor(start);
      const [a, b] = [Math.min(start, i), Math.max(start, i)];
      for (let j = a; j <= b; j++) next.add(rowId(rows[j]));
    } else {
      const id = rowId(rows[i]);
      next.has(id) ? next.delete(id) : next.add(id);
      setAnchor(i);
    }
    setSel(next);
  };
  const clear = () => (setSel(new Set()), setDraft(null));
  const focusRow = (i: number) => {
    const j = Math.max(0, Math.min(rows.length - 1, i));
    setFocus(j);
    list.current?.querySelectorAll<HTMLElement>('.org-row')[j]?.focus();
  };

  const moveMenu = (at: { x: number; y: number }) =>
    openMenu(at, {
      label: 'Move to folder',
      head: <div class="cm-sheet-title">Move {keys.length} to…</div>,
      items: [
        ...db.folders.map((f): MenuEntry => ({ label: parentFolder(f.id) ? `${parentFolder(f.id)!.name} › ${f.name}` : f.name, icon: 'folder', run: () => (moveToFolder(keys, f.id), clear()) })),
        ...(db.folders.length ? [{ kind: 'sep' } as MenuEntry] : []),
        { label: 'New Folder…', icon: 'plus', hint: 'N', run: () => startDraft() },
        anyFolderMember && { label: 'Out of Its Folder', icon: 'unlink', hint: 'U', run: () => (moveToFolder(keys, null), clear()) },
      ].filter(Boolean) as MenuEntry[],
    });
  const startDraft = (name = 'New folder') => {
    setDraft({ name });
    setTimeout(() => draftInput.current?.select(), 0);
  };
  const createDraft = () => {
    if (!draft || !keys.length) return;
    const name = draft.name.trim() || 'New folder';
    const n = movable(keys).length;
    newFolder(keys, name);
    toast({ kind: 'info', title: `Folder “${name}”`, body: `${n} places moved in.` });
    clear();
  };

  const onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    const k = e.key;
    const mod = e.ctrlKey || e.metaKey;
    if (k === 'ArrowDown' || k === 'j') {
      e.preventDefault();
      focusRow(focus + 1);
      if (e.shiftKey) toggle(Math.min(rows.length - 1, focus + 1), true);
    } else if (k === 'ArrowUp' || k === 'k') {
      e.preventDefault();
      focusRow(focus - 1);
      if (e.shiftKey) toggle(Math.max(0, focus - 1), true);
    } else if (k === 'Home' || k === 'End') {
      e.preventDefault();
      focusRow(k === 'Home' ? 0 : rows.length - 1);
    } else if (k === ' ' || k === 'x' || k === 'Enter') {
      e.preventDefault();
      if (rows[focus]) toggle(focus, e.shiftKey);
    } else if (mod && k === 'a') {
      e.preventDefault();
      setSel(new Set(rows.map(rowId)));
    } else if (k === '/') {
      e.preventDefault();
      filter.current?.focus();
    } else if (mod || !keys.length) return;
    else if (k === 'm') {
      e.preventDefault();
      const r = list.current?.querySelectorAll<HTMLElement>('.org-row')[focus]?.getBoundingClientRect();
      moveMenu({ x: (r?.left ?? 100) + 40, y: (r?.bottom ?? 100) + 2 });
    } else if (k === 'n') {
      e.preventDefault();
      startDraft();
    } else if (k === 'p') togglePin(keys);
    else if (k === 'h') toggleHidden(keys);
    else if (k === 'u') moveToFolder(keys, null);
    else if (k === 'l' && leavableSpaces.length) {
      e.preventDefault();
      setBulkLeave({ createInvites: true, running: null });
    }
  };

  return (
    <Modal title="Organize servers" onClose={onClose} wide>
      <div class="org" onKeyDown={onKey as any}>
        <div class="org-top">
          <div class="search org-search">
            <Icon name="search" size={15} />
            <input
              ref={filter}
              placeholder={meaning ? 'Describe them: “rust and systems programming”' : 'Filter (press /)'}
              value={q}
              onInput={(e) => setQ((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') (e.preventDefault(), focusRow(0));
                if (e.key === 'Enter' && meaning) (e.preventDefault(), void ask());
              }}
            />
            {probing && <span class="org-asking" aria-live="polite">Asking…</span>}
            <button
              class={`chip-btn org-meaning ${meaning ? 'on' : ''}`}
              type="button"
              aria-pressed={meaning}
              title="Match by meaning: the local model judges every server against what you type"
              onClick={() => {
                setMeaning(!meaning);
                filter.current?.focus();
              }}
            >
              <Icon name="sparkles" size={13} /> By meaning
            </button>
          </div>
          <div class="level-picker" role="radiogroup" aria-label="Rail order">
            {MODES.rail.map((m) => (
              <button role="radio" aria-checked={mode === m} class={`chip-btn ${mode === m ? 'on' : ''}`} title={HELP[m]} onClick={() => setSort('rail', m)}>
                {SORT_LABELS[m]}
              </button>
            ))}
            {mode !== 'manual' && (
              <button class="chip-btn" title="Make this order your manual order" onClick={() => freezeOrder()}>
                <Icon name="lock" size={12} /> Freeze
              </button>
            )}
          </div>
        </div>

        <div class="org-frz-strip">
          <div class="level-picker" role="tablist" aria-label="Server view">
            <button role="tab" aria-selected={tab === 'active'} class={`chip-btn ${tab === 'active' ? 'on' : ''}`} onClick={() => (setTab('active'), clear())}>
              All active
            </button>
            <button role="tab" aria-selected={tab === 'lowuse'} class={`chip-btn ${tab === 'lowuse' ? 'on' : ''}`} onClick={() => (setTab('lowuse'), clear())}>
              <Icon name="moon" size={12} /> Quiet & low use
            </button>
            <button role="tab" aria-selected={tab === 'frozen'} class={`chip-btn ${tab === 'frozen' ? 'on' : ''}`} onClick={() => (setTab('frozen'), clear())}>
              <Icon name="snowflake" size={12} /> Frozen archives{frozenSpaces.length > 0 ? ` (${frozenSpaces.length})` : ''}
            </button>
          </div>
          {cappedAccounts.length > 0 && (
            <div class="org-frz-caps" aria-label="Server limits">
              {cappedAccounts.map((a) => {
                const cap = NETWORK_SPACE_CAP[a.network]!;
                const count = archiveInfo?.accountSpaces[a.id] ?? allCommunities().filter((s) => !s.frozen && s.accountIds.includes(a.id)).length;
                return (
                  <span class={`org-frz-cap ${count >= Math.floor(cap * 0.9) ? 'warn' : ''}`} title={`${netName(a.network)} · ${a.label}: ${count} of ${cap} servers`}>
                    <span class="org-frz-dot" style={{ background: a.color }} />
                    {netName(a.network)} · {a.label}: {count} / {cap}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {meaning && needle && (
          <div class="org-probe" aria-label="Match by meaning">
            {asked ? (
              <>
                <Sensitivity threshold={cut} onInput={setCut} count={`${rows.length} of ${scored.length} match`} />
                <button class="btn ghost small" disabled={!rows.length} onClick={() => setSel(new Set(rows.map(rowId)))}>
                  Select all {rows.length}
                </button>
                <button class="btn ghost small" title="Keep this question as a category: new servers are scored for it too, and its scores help pick the folders offered on each server's line" onClick={() => void saveAsCategory()}>
                  <Icon name="layers" size={13} /> Save as category
                </button>
                {probe!.provider === 'keyword' && <span class="set-help">The model is not running: matching words only.</span>}
              </>
            ) : (
              <span class="set-help">{probing ? `Asking the model about every server: “${probing}”` : 'Press Enter to ask the model.'}</span>
            )}
          </div>
        )}

        {!needle && tab === 'active' && plan && <SuggestedLayout plan={plan} />}

        {tab !== 'frozen' && (
        <div class={`org-bar ${keys.length ? 'active' : ''}`} role="toolbar" aria-label="Selected places">
          {bulkLeave ? (
            <div class="org-frz-bulk">
              {bulkLeave.running ? (
                <span>
                  <Icon name="snowflake" size={13} /> {bulkLeave.running}
                </span>
              ) : (
                <>
                  <span>
                    Leave & freeze <b>{leavableSpaces.length}</b> {leavableSpaces.length === 1 ? 'server' : 'servers'}? Stored messages stay read-only.
                  </span>
                  <label>
                    <input
                      type="checkbox"
                      checked={bulkLeave.createInvites}
                      onChange={(e) => setBulkLeave({ ...bulkLeave, createInvites: (e.target as HTMLInputElement).checked })}
                    />{' '}
                    Create permanent invites where needed
                  </label>
                  <span class="org-frz-bulk-btns">
                    <button class="btn primary small" onClick={() => void runBulkFreeze(bulkLeave.createInvites)}>
                      <Icon name="snowflake" size={13} /> Confirm ({leavableSpaces.length})
                    </button>
                    <button class="btn ghost small" onClick={() => setBulkLeave(null)}>
                      Cancel
                    </button>
                  </span>
                </>
              )}
            </div>
          ) : draft ? (
            <form
              class="org-draft"
              onSubmit={(e) => {
                e.preventDefault();
                createDraft();
              }}
            >
              <Icon name="folder" size={14} />
              <input ref={draftInput} class="input" aria-label="Folder name" value={draft.name} onInput={(e) => setDraft({ ...draft, name: (e.target as HTMLInputElement).value })} onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), setDraft(null))} />
              <span class="org-count">{movable(keys).length} {movable(keys).length === 1 ? 'place' : 'places'}</span>
              <button class="btn primary small" type="submit" disabled={!movable(keys).length}>
                Create folder
              </button>
              <button class="btn ghost small" type="button" onClick={() => setDraft(null)}>
                Cancel
              </button>
            </form>
          ) : (
            <>
              <span class="org-count">{keys.length ? `${keys.length} selected` : 'Select places: click, Space, Shift for a range'}</span>
              <button class="btn ghost small" disabled={!movable(keys).length} onClick={(e) => moveMenu({ x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY })}>
                <Icon name="folder" size={13} /> Move to… <kbd>M</kbd>
              </button>
              <button class="btn ghost small" disabled={!movable(keys).length} onClick={() => startDraft()}>
                <Icon name="plus" size={13} /> New folder <kbd>N</kbd>
              </button>
              <button class="btn ghost small" disabled={!keys.length} onClick={() => togglePin(keys)}>
                <Icon name="star" size={13} /> {allPinned ? 'Unpin' : 'Pin'} <kbd>P</kbd>
              </button>
              <button class="btn ghost small" disabled={!keys.length} onClick={() => toggleHidden(keys)}>
                <Icon name="eye" size={13} /> {allHidden ? 'Show' : 'Hide'} <kbd>H</kbd>
              </button>
              {anyFolderMember && (
                <button class="btn ghost small" onClick={() => moveToFolder(keys, null)}>
                  <Icon name="unlink" size={13} /> Out of folder <kbd>U</kbd>
                </button>
              )}
              {leavableSpaces.length > 0 && (
                <button class="btn ghost small" onClick={() => setBulkLeave({ createInvites: true, running: null })}>
                  <Icon name="snowflake" size={13} /> Leave & Freeze {leavableSpaces.length}… <kbd>L</kbd>
                </button>
              )}
              {keys.length > 0 && (
                <button class="btn ghost small" onClick={clear}>
                  Clear
                </button>
              )}
            </>
          )}
        </div>
        )}

        <div class="org-list" ref={list} role="listbox" aria-multiselectable="true" aria-label="Your servers and folders">
          {rows.map((r, i) => {
            const sp = split(r.key);
            const space = sp.kind === 'space' ? db.spaces.get(sp.id) : undefined;
            const msgCount = sp.kind === 'space' ? archiveInfo?.messages[sp.id] : undefined;
            const savedInvite = sp.kind === 'space' ? (space?.frozen?.invite ?? archiveInfo?.invites[sp.id]) : undefined;
            const leavers = space && !space.frozen ? leaveAccounts(space, db.accounts) : [];
            const pref = r.folder || sp.kind === 'person' ? null : placePref(sp.kind as P.PlaceKind, sp.id);
            const on = sel.has(rowId(r));
            const firstHidden = r.hidden && !rows[i - 1]?.hidden;
            // A place not in a folder (or loose inside an account's folder): where it could go, on its own line.
            const level = !r.folder || db.folders.find((f) => f.id === r.folder)?.items.some((i) => i.kind === 'folder');
            const movable = tab !== 'frozen' && level && !r.hidden && (r.key.startsWith('space:') || r.key.startsWith('conversation:'));
            const near = movable ? moveTargets(r.key, r.folder, plan?.suggest[sp.id] ?? [], plan?.near[sp.id] ?? []) : [];
            return (
              <>
                {firstHidden && <div class="org-section">Hidden</div>}
                <div
                  class={`org-row ${tab === 'frozen' ? 'org-frz-row' : ''} ${on ? 'on' : ''} ${r.folder ? 'in-folder' : ''} ${r.folder && parentFolder(r.folder) ? 'deep' : ''} ${r.key.startsWith('folder:') ? 'is-folder' : ''} ${r.hidden ? 'is-hidden' : ''}`}
                  role="option"
                  aria-selected={on}
                  tabIndex={i === focus ? 0 : -1}
                  onFocus={() => setFocus(i)}
                  onClick={(e) => {
                    setFocus(i);
                    if (tab !== 'frozen') toggle(i, (e as MouseEvent).shiftKey);
                  }}
                >
                  {tab !== 'frozen' && (
                    <span class={`org-check ${on ? 'on' : ''}`} aria-hidden="true">
                      {on && <Icon name="check" size={12} />}
                    </span>
                  )}
                  <span class="org-icon">{r.icon}</span>
                  <span class="org-text">
                    <span class="org-name">
                      {r.name}
                      {pref?.pinned && <Icon name="star" size={11} class="row-star" />}
                      {savedInvite && tab !== 'frozen' && (
                        <span class="org-frz-tag" title={`Saved rejoin invite: ${savedInvite.url}`}>
                          <Icon name="link" size={10} /> invite
                        </span>
                      )}
                    </span>
                    <span class="org-sub">
                      {r.sub}
                      {space?.frozen && ` · Left ${ago(space.frozen.at)}`}
                      {msgCount != null && msgCount > 0 && ` · ${msgCount.toLocaleString()} stored ${msgCount === 1 ? 'msg' : 'msgs'}`}
                      {r.folder && ` · in ${[parentFolder(r.folder)?.name, db.folders.find((f) => f.id === r.folder)?.name ?? 'a folder'].filter(Boolean).join(' › ')}`}
                    </span>
                  </span>
                  {tab === 'frozen' && space?.frozen ? (
                    <span class="org-frz-actions" onClick={(e) => e.stopPropagation()}>
                      {savedInvite ? (
                        <button class="org-frz-inv" title={`Copy ${savedInvite.url}`} onClick={() => copy(savedInvite.url, 'Invite link copied')}>
                          <Icon name="link" size={11} />
                          <span>{savedInvite.url.replace(/^https?:\/\//i, '')}</span>
                        </button>
                      ) : (
                        <button class="btn ghost small" onClick={() => openEditInvite('space', space.id, space.name, space.network, null)}>
                          <Icon name="link" size={12} /> Add code
                        </button>
                      )}
                      <button
                        class="btn ghost small"
                        onClick={() => {
                          onClose();
                          go({ view: 'space', space: space.id });
                        }}
                      >
                        Browse
                      </button>
                      <button
                        class="btn primary small"
                        disabled={rejoining === space.id}
                        onClick={async () => {
                          setRejoining(space.id);
                          try {
                            const m = await loadFrozenParts();
                            await m.rejoinPlace('space', space.id, space.name, space.network, space.frozen!);
                            void loadArchiveInfo();
                          } finally {
                            setRejoining(null);
                          }
                        }}
                      >
                        <Icon name="plus" size={12} /> {rejoining === space.id ? 'Rejoining…' : 'Rejoin'}
                      </button>
                      {savedInvite && (
                        <button class="icon-btn small" title="Edit invite code" aria-label={`Edit invite for ${space.name}`} onClick={() => openEditInvite('space', space.id, space.name, space.network, savedInvite.url)}>
                          <Icon name="pencil" size={13} />
                        </button>
                      )}
                      <button
                        class="icon-btn small"
                        title="Delete stored archive…"
                        aria-label={`Delete archive of ${space.name}`}
                        onClick={() =>
                          void loadFrozenParts().then(async (m) => {
                            if (await m.purgePlaceArchive('space', space.id, space.name)) void loadArchiveInfo();
                          })
                        }
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </span>
                  ) : (
                    <>
                      <span class="org-moves" aria-label={movable ? `Move ${r.name} to` : undefined}>
                        {movable && (
                          <>
                            {near.map((x) => {
                              const f = db.folders.find((y) => y.id === x.folder);
                              const outer = parentFolder(x.folder);
                              return (
                                <button
                                  class={`move-chip ${x.best ? 'best' : ''}`}
                                  style={{ '--folder': f?.color ?? 'var(--accent)' } as any}
                                  title={x.best ? `Move to ${x.name}: it fits best` : `Move to ${x.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const before = db.folders.map((y) => ({ ...y, items: [...y.items] }));
                                    moveToFolder([r.key], x.folder);
                                    toast(
                                      {
                                        kind: 'info',
                                        title: `Moved to “${x.name}”`,
                                        body: r.name,
                                        actionLabel: 'Undo',
                                        action: () => {
                                          saveFolders(before);
                                          if (sortOf('rail') !== 'manual') setTimeout(() => resort('asked'));
                                        },
                                      },
                                      8000,
                                    );
                                  }}
                                >
                                  <Icon name={x.best ? 'sparkles' : 'folder'} size={12} />
                                  {/* The account's folder it sits in already goes without saying. */}
                                  {outer && outer.id !== r.folder ? <span class="move-chip-in">{outer.name} ›</span> : null}
                                  <span class="move-chip-name">{x.name}</span>
                                </button>
                              );
                            })}
                            <button
                              class="move-chip other"
                              title="Pick a folder"
                              aria-label={near.length ? 'Other folders' : 'Move to a folder'}
                              onClick={(e) => {
                                e.stopPropagation();
                                const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
                                openMenu(
                                  { x: b.left, y: b.bottom + 4 },
                                  {
                                    label: 'Move to folder',
                                    head: <div class="cm-sheet-title">Move {r.name} to…</div>,
                                    items: [
                                      ...db.folders.filter((f) => mayHold(asLayout(db.folders), f.id, r.key) && !near.some((x) => x.folder === f.id)).map((f): MenuEntry => ({
                                        label: parentFolder(f.id) ? `${parentFolder(f.id)!.name} › ${f.name}` : f.name,
                                        icon: 'folder',
                                        run: () => {
                                          const before = db.folders.map((y) => ({ ...y, items: [...y.items] }));
                                          moveToFolder([r.key], f.id);
                                          toast(
                                            {
                                              kind: 'info',
                                              title: `Moved to “${f.name}”`,
                                              body: r.name,
                                              actionLabel: 'Undo',
                                              action: () => {
                                                saveFolders(before);
                                                if (sortOf('rail') !== 'manual') setTimeout(() => resort('asked'));
                                              },
                                            },
                                            8000,
                                          );
                                        },
                                      })),
                                      { kind: 'sep' } as MenuEntry,
                                      { label: 'New Folder…', icon: 'plus', run: () => (setSel(new Set([rowId(r)])), startDraft()) },
                                    ],
                                  },
                                  e.currentTarget as HTMLElement,
                                );
                              }}
                            >
                              <Icon name="more" size={14} />
                              <span class="move-chip-name">{near.length ? 'Other…' : 'Move to…'}</span>
                            </button>
                          </>
                        )}
                        {leavers.length > 0 && space && (
                          <button
                            class="org-frz-btn"
                            title={`Leave & freeze ${space.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              openLeaveSpace(space.id, leavers[0]!.id);
                            }}
                          >
                            <Icon name="snowflake" size={12} /> Freeze
                          </button>
                        )}
                      </span>
                      <span class="org-usage">{asked ? <span class="org-score">{pct(scoreOf(r)!)}</span> : usageLine(r.key)}</span>
                    </>
                  )}
                </div>
              </>
            );
          })}
          {!rows.length && (
            <p class="set-help">
              {tab === 'frozen'
                ? 'No frozen archives yet. Use Leave & Freeze on any server to free up server slots while keeping stored messages searchable.'
                : meaning && needle && !asked
                  ? ''
                  : asked
                    ? 'Nothing at this sensitivity: slide toward More.'
                    : 'Nothing matches.'}
            </p>
          )}
        </div>
        <p class="org-keys">
          <kbd>↑</kbd>
          <kbd>↓</kbd> move · <kbd>Space</kbd> select · <kbd>Shift</kbd> range · <kbd>Ctrl</kbd>+<kbd>A</kbd> all · <kbd>M</kbd> move to folder · <kbd>N</kbd> new folder · <kbd>P</kbd> pin · <kbd>H</kbd> hide · <kbd>L</kbd> leave & freeze · <kbd>/</kbd> filter
        </p>
      </div>
    </Modal>
  );
}
