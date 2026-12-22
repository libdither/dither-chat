import type * as P from '@dither-chat/protocol';
import { categoryThreshold, effectiveAttachmentLimit } from '@dither-chat/protocol';
import { db } from '../state.ts';
import { keep, keepUnless, metaMemo, placesMemo, touches } from './cache.ts';
import { convLabel, convTitle, directsOf, visibleAccount, visibleConv } from './conversation.ts';
import { netName } from './identity.ts';

function visibleSpace(s: P.SpaceView) {
  return !!s.frozen || s.accountIds.some(visibleAccount);
}

/** If this conversation (or the community containing it) is frozen read-only, returns the frozen place to show in the FrozenBar. */
export function frozenPlaceOf(c: P.ConversationView): { kind: 'space' | 'conversation'; id: string; name: string; network: P.Network; frozen: P.FrozenPlaceView } | null {
  const host = c.parentId ? (db.conversations.peek(c.parentId) ?? c) : c;
  for (const sid of host.spaceIds) {
    const root = rootCommunity(sid);
    if (root?.frozen) return { kind: 'space', id: root.id, name: root.name, network: root.network, frozen: root.frozen };
  }
  if (c.frozen) return { kind: 'conversation', id: c.id, name: convTitle(c), network: c.network, frozen: c.frozen };
  return null;
}

// ------------------------------------------------------------------ hierarchy

function spaceParents(id: string): P.SpaceView[] {
  return (db.parents.get(id) ?? []).map((e) => db.spaces.peek(e.parentId)).filter((s): s is P.SpaceView => !!s);
}

/** The community a space belongs to: itself if it is one, else its nearest community ancestor. */
export function communityOfSpace(id: string): P.SpaceView | null {
  let s = db.spaces.peek(id) ?? null;
  const seen = new Set<string>();
  while (s && s.kind === 'section' && !seen.has(s.id)) {
    seen.add(s.id);
    s = spaceParents(s.id)[0] ?? null;
  }
  return s;
}

/** Walk to the top of the visible community graph (Matrix subspaces nest). */
export function rootCommunity(id: string): P.SpaceView | null {
  let s = communityOfSpace(id);
  const seen = new Set<string>();
  while (s && !seen.has(s.id)) {
    seen.add(s.id);
    const up = spaceParents(s.id).find((p) => p.kind === 'community');
    if (!up) break;
    s = up;
  }
  return s;
}

/** Threads inherit their parent's place. */
export function placeConv(c: P.ConversationView): P.ConversationView {
  return c.shape === 'thread' && c.parentId ? (db.conversations.peek(c.parentId) ?? c) : c;
}

export function communitiesOf(c: P.ConversationView): P.SpaceView[] {
  const base = placeConv(c);
  const out: P.SpaceView[] = [];
  for (const sid of base.spaceIds) {
    const com = communityOfSpace(sid);
    if (com && !out.some((x) => x.id === com.id)) out.push(com);
  }
  return out;
}

/** Resolved per-file attachment limit for a conversation and sending account (docs/uploads.md "Limits"). */
export function attachmentLimitFor(c: P.ConversationView | undefined, sender: P.AccountView | undefined): P.ResolvedAttachmentLimit | null {
  if (!c) return null;
  const base = placeConv(c);
  const seen = new Set<string>();
  const spaces: P.UploadLimits[] = [];
  const queue = [...base.spaceIds];
  for (let i = 0; i < queue.length; i++) {
    const sid = queue[i];
    if (seen.has(sid)) continue;
    seen.add(sid);
    const sp = db.spaces.peek(sid);
    if (sp?.uploadLimits) spaces.push(sp.uploadLimits);
    for (const p of spaceParents(sid)) queue.push(p.id);
  }
  return effectiveAttachmentLimit(c.network, { account: sender?.uploadLimits, spaces });
}

interface Crumb {
  label: string;
  kind: 'network' | 'space' | 'section' | 'conversation';
  id?: string;
}

/** Network › community › section › channel › thread */
export function crumbs(c: P.ConversationView, within?: string): Crumb[] {
  const out: Crumb[] = [{ label: netName(c.network), kind: 'network' }];
  const base = placeConv(c);
  const sid = (within && base.spaceIds.find((s) => communityOfSpace(s)?.id === within || s === within)) ?? base.spaceIds[0];
  if (sid) {
    const chain: P.SpaceView[] = [];
    let s: P.SpaceView | null = db.spaces.peek(sid) ?? null;
    const seen = new Set<string>();
    while (s && !seen.has(s.id)) {
      seen.add(s.id);
      chain.unshift(s);
      s = spaceParents(s.id)[0] ?? null;
    }
    for (const sp of chain) out.push({ label: sp.name, kind: sp.kind === 'community' ? 'space' : 'section', id: sp.id });
  } else if (c.shape === 'direct' || c.shape === 'self') {
    out.push({ label: c.shape === 'self' ? 'Notes' : 'Direct messages', kind: 'section' });
  } else if (base.shape === 'group') {
    out.push({ label: 'Groups', kind: 'section' });
  }
  if (base !== c) out.push({ label: convLabel(base), kind: 'conversation', id: base.id });
  out.push({ label: convLabel(c), kind: 'conversation', id: c.id });
  return out;
}

interface TreeNode {
  kind: 'section' | 'subspace' | 'conversation';
  id: string;
  position: string | null;
}

export function spaceChildren(id: string): TreeNode[] {
  return placesMemo('children', id, () =>
    (db.children.get(id) ?? [])
      .map((e): TreeNode | null => {
        if (e.childKind === 'conversation') {
          const c = db.conversations.peek(e.childId);
          return c && visibleConv(c) ? { kind: 'conversation', id: c.id, position: e.position } : null;
        }
        const s = db.spaces.peek(e.childId);
        if (!s || !visibleSpace(s)) return null;
        return { kind: s.kind === 'section' ? 'section' : 'subspace', id: s.id, position: e.position };
      })
      .filter((x): x is TreeNode => !!x)
      .sort((a, b) => {
        // Uncategorized channels first (Discord), then by position, then name.
        const rank = (n: TreeNode) => (n.kind === 'conversation' ? 0 : 1);
        if (rank(a) !== rank(b) && db.spaces.peek(id)?.network === 'discord') return rank(a) - rank(b);
        return (a.position ?? '~').localeCompare(b.position ?? '~') || nodeName(a).localeCompare(nodeName(b));
      }),
    // Ids, names and what is shown: a message or a read changes none of them.
    keep,
  );
}

/** Channels a server can open on: ones with messages to read, not voice rooms, forums or feeds. */
const OPENS_ON: ReadonlySet<P.Variant> = new Set(['text', 'announcement', 'rules']);

/**
 * A space's first channel to read, in list order through its categories and subspaces, as Discord opens a server.
 * A space with no channel of messages opens on its first forum (a Zulip organization, whose channels are all forums),
 * which shows the forum's posts.
 */
export function firstChannel(id: string): string | undefined {
  return firstOf(id, OPENS_ON, new Set()) ?? firstOf(id, FORUMS, new Set());
}
const FORUMS: ReadonlySet<P.Variant> = new Set(['forum']);

function firstOf(id: string, variants: ReadonlySet<P.Variant>, seen: Set<string>): string | undefined {
  if (seen.has(id)) return undefined;
  seen.add(id);
  for (const n of spaceChildren(id)) {
    const hit = n.kind === 'conversation' ? (variants.has(db.conversations.peek(n.id)!.variant) ? n.id : undefined) : firstOf(n.id, variants, seen);
    if (hit) return hit;
  }
  return undefined;
}

function nodeName(n: TreeNode) {
  return n.kind === 'conversation' ? convTitle(db.conversations.peek(n.id)) : (db.spaces.peek(n.id)?.name ?? '');
}

const NO_PREF: Omit<P.PlacePrefView, 'kind' | 'id'> = { position: null, pinned: false, hidden: false, open: false, railed: false };
/**
 * The places a place inherits a setting from, nearest first (not itself): a thread's channel, a channel's server and
 * its parents, then the folders holding any of them (a direct chat through its person). The @ list's setting
 * (ui/MentionFinds.tsx) and how pictures are shown (pictures.ts) are read along it.
 */
export function placesAbove(kind: P.PlaceKind, id: string): [P.PlaceKind, string][] {
  const out: [P.PlaceKind, string][] = [];
  const held: [string, string][] = [[kind, id]];
  let spaces: string[] = [];
  let peer: string | null | undefined;
  if (kind === 'conversation') {
    const c = db.conversations.peek(id);
    const base = c ? placeConv(c) : undefined;
    if (base && base.id !== id) held.push(['conversation', base.id]);
    spaces = base?.spaceIds ?? [];
    if (c?.shape === 'direct') peer = c.peerPersonId;
  } else if (kind === 'space') spaces = spaceParents(id).map((s) => s.id);
  const seen = new Set<string>();
  while (spaces.length) {
    const next: string[] = [];
    for (const s of spaces) {
      if (seen.has(s)) continue;
      seen.add(s);
      held.push(['space', s]);
      next.push(...spaceParents(s).map((p) => p.id));
    }
    spaces = next;
  }
  // A direct chat is in a folder through its person.
  if (peer) held.push(['person', peer]);
  for (const [k, i] of held) {
    if ((k !== kind || i !== id) && k !== 'person') out.push([k as P.PlaceKind, i]);
  }
  // Folders after every channel and space, as the hub reads them.
  for (const [k, i] of held) {
    if (k !== 'folder') for (const f of db.folders.filter((f) => f.items.some((x) => x.kind === k && x.id === i)).sort((a, b) => a.id.localeCompare(b.id))) out.push(['folder', f.id]);
  }
  // A folder inside a folder: the outer one after it, as the hub reads them.
  for (const [k, i] of [...out]) {
    const outer = k === 'folder' ? db.folders.find((f) => f.items.some((x) => x.kind === 'folder' && x.id === i)) : undefined;
    if (outer) out.push(['folder', outer.id]);
  }
  return out;
}

export function placePref(kind: P.PlaceKind, id: string) {
  return db.placePrefs.get(`${kind}:${id}`) ?? { kind, id, ...NO_PREF };
}

export type RailEntry = { key: string; kind: 'folder'; folder: P.FolderView } | { key: string; kind: 'space'; space: P.SpaceView } | { key: string; kind: 'conversation'; conv: P.ConversationView };

/** The latest message in a folder: a loop, not a spread of every conversation in it. */
function folderActivity(convs: readonly P.ConversationView[]): number {
  let max = 0;
  for (const c of convs) if ((c.lastMessageAt ?? 0) > max) max = c.lastMessageAt!;
  return max;
}
const placeActivity = (e: RailEntry) => (e.kind === 'folder' ? folderActivity(folderConvs(e.folder)) : e.kind === 'space' ? activityOfSpace(e.space.id) : (e.conv.lastMessageAt ?? 0));

/** A rail entry with what orders it: its settings, activity, and where it came in the list it was made from. */
type RailItem = { e: RailEntry; pref: P.PlacePrefView; act: number; group: number; base: number; fc?: readonly P.ConversationView[] };
/** What a rail list was sorted from, to sort it again when only some conversations' last messages moved. */
type RailOrder = { items: RailItem[]; under: Map<string, RailItem[]> | null };
const railOrders = new WeakMap<readonly RailEntry[], RailOrder>();

/**
 * Pinned, then what you arranged, then folders, then by activity; entries alike in all that keep the order they were
 * listed in: folders as you made them, servers by activity and then as they are, then conversations you added.
 */
function railBefore(a: RailItem, b: RailItem): number {
  const pa = a.pref, pb = b.pref;
  if (pa.pinned !== pb.pinned) return pa.pinned ? -1 : 1;
  if ((pa.position === null) !== (pb.position === null)) return pa.position !== null ? -1 : 1;
  if (pa.position === null) {
    if ((a.e.kind === 'folder') !== (b.e.kind === 'folder')) return a.e.kind === 'folder' ? -1 : 1;
    if (a.act !== b.act) return b.act - a.act;
  } else if (pa.position !== pb.position) return pa.position - pb.position!;
  // The same place you gave both: as listed, where servers are listed by activity.
  else if (a.group === 1 && b.group === 1 && a.act !== b.act) return b.act - a.act;
  return a.group - b.group || a.base - b.base;
}

function sortedRail(items: RailItem[], under: RailOrder['under']): RailEntry[] {
  items.sort(railBefore);
  const out = items.map((x) => x.e);
  railOrders.set(out, { items, under });
  return out;
}

/**
 * After a message or a read: the entries holding a changed conversation take their activity again, and the list is
 * sorted again from what it was sorted from, or kept as it is when no activity moved. An added conversation that
 * changed holds the conversation's new copy, so the list is made again (undefined).
 */
function railUpdate(prev: RailEntry[], ids: ReadonlySet<string>): RailEntry[] | undefined {
  const o = railOrders.get(prev);
  if (!o) return undefined;
  // Each server's conversations, once per list made: what is under a server moves only with what is where.
  if (!o.under) {
    o.under = new Map();
    for (const x of o.items)
      if (x.e.kind === 'space')
        for (const id of idsUnder(x.e.space.id)) {
          const l = o.under.get(id);
          if (l) l.push(x);
          else o.under.set(id, [x]);
        }
  }
  let moved = false;
  const again = (x: RailItem, act: number) => {
    if (act !== x.act) (x.act = act), (moved = true);
  };
  for (const x of o.items) {
    if (x.e.kind === 'conversation' && ids.has(x.e.conv.id)) return undefined;
    // A folder's conversations can be people's chats: few folders, so each is looked at, and its activity taken again
    // only when they are a new list (folderConvs keeps the one it has while none of them changed).
    if (x.e.kind === 'folder') {
      const fc = folderConvs(x.e.folder);
      if (fc !== x.fc) again(x, folderActivity((x.fc = fc)));
    }
  }
  for (const id of ids) for (const x of o.under.get(id) ?? []) if (x.e.kind === 'space') again(x, activityOfSpace(x.e.space.id));
  return moved ? sortedRail([...o.items], o.under) : prev;
}

/**
 * Top-level sidebar entries in display order: pinned, then what you arranged, then the rest (folders, then by activity).
 * Communities are listed by default; a conversation only once you add it. Whatever sits in a folder lives there instead.
 */
export function railEntries(which: 'shown' | 'hidden' = 'shown'): RailEntry[] {
  return placesMemo(
    'rail',
    which,
    () => {
      // Conversations you added to the rail and not to a folder: by id, since what is where moves only with settings.
      const railed = metaMemo('railed', '', () => {
        const inFolder = new Set<string>();
        for (const f of db.folders) for (const it of f.items) inFolder.add(`${it.kind}:${it.id}`);
        // Iterate `placePrefs` (small set) rather than scanning all conversations.
        const convs: string[] = [];
        for (const [key, p] of db.placePrefs) {
          if (!p.railed || !key.startsWith('conversation:') || inFolder.has(key)) continue;
          const id = key.slice('conversation:'.length);
          const c = db.conversations.peek(id);
          if (c && visibleConv(c)) convs.push(id);
        }
        return { inFolder, convs };
      });
      const items: RailItem[] = [];
      const add = (e: RailEntry, group: number, base: number) => {
        const pref = placePref(e.kind, e.key.slice(e.key.indexOf(':') + 1));
        // Each entry's place and activity once, not in every comparison of the sort.
        if (pref.hidden !== (which === 'hidden')) return;
        if (e.kind !== 'folder') items.push({ e, pref, act: placeActivity(e), group, base });
        else {
          const fc = folderConvs(e.folder);
          items.push({ e, pref, act: folderActivity(fc), group, base, fc });
        }
      };
      // A folder inside a folder is drawn there, not at the top.
      db.folders.forEach((folder, i) => !railed.inFolder.has(`folder:${folder.id}`) && add({ key: `folder:${folder.id}`, kind: 'folder', folder }, 0, i));
      topCommunities().forEach((space, i) => !railed.inFolder.has(`space:${space.id}`) && add({ key: `space:${space.id}`, kind: 'space', space }, 1, i));
      railed.convs.forEach((id, i) => {
        const conv = db.conversations.peek(id);
        if (conv) add({ key: `conversation:${id}`, kind: 'conversation', conv }, 2, i);
      });
      return sortedRail(items, null);
    },
    railUpdate,
  );
}

/** Communities not inside another one you can see, as they are listed. */
const topCommunities = () =>
  metaMemo('communities', '', () => {
    const out: P.SpaceView[] = [];
    for (const s of db.spaces.peekValues()) {
      if (s.kind !== 'community' || !visibleSpace(s)) continue;
      let underCommunity = false;
      for (const p of spaceParents(s.id)) {
        if (p.kind === 'community' && visibleSpace(p)) {
          underCommunity = true;
          break;
        }
      }
      if (!underCommunity) out.push(s);
    }
    return out;
  });

export function allCommunities(): P.SpaceView[] {
  return placesMemo('allCommunities', '', () => {
    const top = topCommunities();
    const act = new Map(top.map((s) => [s.id, activityOfSpace(s.id)]));
    return [...top].sort((a, b) => act.get(b.id)! - act.get(a.id)!);
  });
}

/** Every conversation under a space, through sections, subspaces and threads. */
export function convsUnder(id: string): P.ConversationView[] {
  return placesMemo(
    'under',
    id,
    () => {
      const out: P.ConversationView[] = [];
      for (const cid of idsUnder(id)) {
        const c = db.conversations.peek(cid);
        if (c) out.push(c);
      }
      return out;
    },
    keepUnlessUnder(id),
  );
}

/** An update that keeps what was worked out from a space's conversations unless one of them changed. */
export const keepUnlessUnder = (id: string) => keepUnless(() => idsUnder(id));

/**
 * A space's channels, not the threads and topics under them (every Zulip topic is a conversation of its own), latest
 * first by their newest message there or in a thread of theirs: a Zulip channel takes no messages itself.
 */
export function channelsUnder(id: string): P.ConversationView[] {
  return placesMemo('chans', id, () => {
    const under = convsUnder(id);
    const latest = new Map<string, number>();
    for (const c of under) {
      const k = c.shape === 'thread' && c.parentId ? c.parentId : c.id;
      latest.set(k, Math.max(latest.get(k) ?? 0, c.lastMessageAt ?? 0));
    }
    return under.filter((c) => c.shape === 'channel').sort((a, b) => latest.get(b.id)! - latest.get(a.id)!);
  }, keepUnlessUnder(id));
}

/** Their ids: the walk is done again only when what is where may have changed. */
function idsUnder(id: string): ReadonlySet<string> {
  return metaMemo('under', id, () => {
    const out = new Set<string>();
    const seen = new Set<string>();
    const walk = (sid: string) => {
      if (seen.has(sid)) return;
      seen.add(sid);
      for (const e of db.children.get(sid) ?? []) {
        if (e.childKind === 'space') walk(e.childId);
        else {
          const c = db.conversations.peek(e.childId);
          if (c && visibleConv(c)) {
            out.add(c.id);
            for (const t of db.threads.get(c.id) ?? []) {
              const th = db.conversations.peek(t);
              if (th && visibleConv(th)) out.add(th.id);
            }
          }
        }
      }
    };
    walk(id);
    return out;
  });
}

export function activityOfSpace(id: string): number {
  return placesMemo(
    'act',
    id,
    () => {
      let max = 0;
      for (const c of convsUnder(id)) if ((c.lastMessageAt ?? 0) > max) max = c.lastMessageAt!;
      return max;
    },
    keepUnlessUnder(id),
  );
}

// ------------------------------------------------------------------ categories

/** Your choice, else the score against the category's threshold (`at` overrides it while a slider moves). */
export const memberOf = (x: P.PlaceCategoryView, at?: Record<string, number>) =>
  x.override ?? (x.p ?? 0) >= (at?.[x.categoryId] ?? categoryThreshold(db.categories.find((c) => c.id === x.categoryId), x.provider));

export function categoriesOf(kind: 'space' | 'conversation', id: string, at?: Record<string, number>): P.CategoryView[] {
  const mine = db.placeCategories.get(`${kind}:${id}`) ?? [];
  return db.categories.filter((c) => mine.some((x) => x.categoryId === c.id && memberOf(x, at)));
}

/** The folder a folder sits in, if it is inside one. */
export function parentFolder(id: string): P.FolderView | undefined {
  return db.folders.find((f) => f.items.some((it) => it.kind === 'folder' && it.id === id));
}

/** What a folder holds, with a folder inside it read as its own items: for counts, names and pictures. */
export function folderLeaves(f: P.FolderView): P.FolderView['items'] {
  return f.items.flatMap((it) => (it.kind === 'folder' ? (db.folders.find((x) => x.id === it.id)?.items.filter((x) => x.kind !== 'folder') ?? []) : [it]));
}

export function folderConvs(f: P.FolderView): P.ConversationView[] {
  return placesMemo('fc', f.id, () => {
    const out = new Map<string, P.ConversationView>();
    for (const it of folderLeaves(f)) {
      if (it.kind === 'space') for (const c of convsUnder(it.id)) out.set(c.id, c);
      else if (it.kind === 'conversation') {
        const c = db.conversations.peek(it.id);
        if (c && visibleConv(c)) out.set(c.id, c);
        // A channel with its threads, as under a server: its row's count is theirs too (channelUnread).
        if (c && visibleConv(c))
          for (const id of db.threads.get(c.id) ?? []) {
            const t = db.conversations.peek(id);
            if (t && visibleConv(t)) out.set(t.id, t);
          }
      } else for (const c of directsOf(it.id)) out.set(c.id, c);
    }
    return [...out.values()];
  }, (prev, ids) => (touches(ids, idSet(prev)) ? undefined : prev), folderLeaves(f).some((it) => it.kind === 'person'));
}

const idSets = new WeakMap<readonly P.ConversationView[], ReadonlySet<string>>();
/** The ids of a list of conversations, once per list. */
function idSet(convs: readonly P.ConversationView[]): ReadonlySet<string> {
  let s = idSets.get(convs);
  if (!s) idSets.set(convs, (s = new Set(convs.map((c) => c.id))));
  return s;
}
