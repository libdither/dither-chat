/**
 * The recording behind activity.ts, with the clock passed in: one record per stay on a screen or place, how the
 * user got there and what they did, counted by the same rules as tracker.ts (docs/activity.md).
 */
import type { VisitExit, VisitRecord, VisitSource, VisitView } from '@dither-chat/protocol';
import { MAX_TICK, VISIT_AFTER } from './tracker.ts';

export type Place = { view: VisitView; conversationId?: string | null; spaceId?: string | null; personId?: string | null };
export type Arrival = { search?: NonNullable<VisitRecord['observations']>['search']; source: VisitSource; pushId?: string | null; rank?: number | null; score?: number | null; needs?: boolean | null; shadowRank?: number | null };
/** The reply you owe at a place as a stay there begins, and whether its inbox row shows it (↩). */
type Owed = { since: number | null; shown: boolean };
type Action = 'sent' | 'reactions' | 'history' | 'threads' | 'attachments';

export const samePlace = (a: Place, b: Place) =>
  a.view === b.view && (a.conversationId ?? null) === (b.conversationId ?? null) && (a.spaceId ?? null) === (b.spaceId ?? null) && (a.personId ?? null) === (b.personId ?? null);

/** Worth keeping: in use long enough to be a visit, reached from a notification, or something was done there. */
const worthKeeping = (v: VisitRecord) =>
  v.active >= VISIT_AFTER || !!v.observations?.search || v.source === 'notification' || v.source === 'toast' || v.sent > 0 || v.reactions > 0 || v.history > 0 || v.threads > 0 || v.attachments > 0;

/** How many tapped push ids a device remembers. */
export const TAPS_KEPT = 200;

/**
 * Is this the first time this device opens from this push? The Android app's activity, made again after Android
 * stopped it, starts from the intent that first launched it: an old notification's, with its push id. That is not a
 * tap. Returns whether it is new, and what to remember (newest last, at most TAPS_KEPT).
 */
export function firstTap(seen: readonly string[], id: string): { fresh: boolean; seen: string[] } {
  if (seen.includes(id)) return { fresh: false, seen: [...seen] };
  return { fresh: true, seen: [...seen, id].slice(-TAPS_KEPT) };
}

/**
 * Where the row at `index` of a list would stand if the list were sorted by the shadow order instead (0 = top): muted
 * rows last, then by the shadow score, higher first, ties kept in the list's order. Null when no row has a shadow
 * score: the hub is not working one out (docs/inbox.md, "Mail in the learned order").
 */
export function shadowRankOf(rows: readonly { shadow: number | null; score: number; muted: boolean }[], index: number): number | null {
  const me = rows[index];
  if (!me || !rows.some((r) => r.shadow !== null)) return null;
  const key = (r: (typeof rows)[number]) => r.shadow ?? r.score;
  let above = 0;
  rows.forEach((r, j) => {
    if (j === index) return;
    const before = r.muted !== me.muted ? !r.muted : key(r) !== key(me) ? key(r) > key(me) : j < index;
    if (before) above++;
  });
  return above;
}

const randomId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export class VisitLog {
  current: VisitRecord | null = null;
  private done: VisitRecord[] = [];
  private active = false;
  private last: number;
  private visible = new Map<string, [string, ...number[]]>();

  /** Credit elapsed time to the previous viewport. Counts are entries, never scroll events. */
  viewport(now: number, active: boolean, rows: [string, number][], messages: string[]) {
    this.update(now, active);
    const v = this.current;
    if (!v || !active) return;
    const obs = (v.observations ??= {});
    const next = new Map<string, [string, ...number[]]>();
    const first = Math.max(0, now - v.start);
    for (const [id, rank] of rows) {
      const list = (obs.rows ??= []);
      let item = list.find((x) => x[0] === id);
      if (!item && list.length < 80) list.push((item = [id, first, 0, 0, rank]));
      if (!item) continue;
      if (!this.visible.has(id)) item[3]++;
      next.set(id, item);
    }
    for (const id of messages) {
      const list = (obs.messages ??= []);
      let item = list.find((x) => x[0] === id);
      if (!item && list.length < 100) list.push((item = [id, first, 0, 0]));
      if (!item) continue;
      if (!this.visible.has(id)) item[3]++;
      next.set(id, item);
    }
    this.visible = next;
  }

  constructor(
    private device: string,
    private label: string,
    now: number,
    private newId = randomId,
    /** Whether a draft waits in a conversation's message box. */
    private draftIn: (conversationId: string) => boolean = () => false,
    /** The reply owed at a conversation, as a stay begins. */
    private owedAt: (conversationId: string) => Owed | null = () => null,
  ) {
    this.last = now;
  }

  /** The time since the last call goes to the open stay if the app was in use. */
  update(now: number, active: boolean) {
    const elapsed = this.active ? Math.min(Math.max(0, now - this.last), MAX_TICK) / 1000 : 0;
    const v = this.current;
    if (v && elapsed > 0) {
      v.active = Math.round((v.active + elapsed) * 1000) / 1000;
      v.end = now;
      for (const item of this.visible.values()) item[2] += Math.round(elapsed * 1000);
    }
    if (!active) this.visible.clear();
    if (v && this.active !== active) {
      const obs = (v.observations ??= {});
      const gaps = (obs.away ??= []);
      if (!active) {
        gaps.push([now - v.start, null]);
        if (gaps.length > 16) gaps.shift();
      } else if (gaps.length) gaps[gaps.length - 1][1] = now - v.start;
    }
    this.active = active;
    this.last = now;
  }

  /** Where the user is now. The same place goes on; another closes this stay, naming where they went. */
  enter(now: number, place: Place, arrival: Arrival, active: boolean) {
    this.update(now, active);
    if (this.current && samePlace(this.current, place)) return false;
    this.close(place.view, 'route');
    this.open(now, place, arrival);
    return true;
  }

  /** A new stay at the same place: back after a long time away, or a notification tapped while already here. */
  restart(now: number, arrival: Arrival, active: boolean) {
    this.update(now, active);
    const cur = this.current;
    if (!cur) return;
    // The stay before ended when the app went away.
    this.close(cur.view, 'hidden');
    this.open(now, cur, arrival);
  }

  /** The app went away (`hidden`) or is closing (`closed`): how the stay ends unless it goes on. Null: it is back. */
  away(exit: VisitExit | null) {
    const v = this.current;
    if (!v) return;
    v.exit = exit;
    if (exit && v.conversationId) v.draftLeft = this.draftIn(v.conversationId);
  }

  /** The stay that just began came from somewhere better known (a notification tap arriving after the app came forward). */
  relabel(now: number, arrival: Arrival, within: number): boolean {
    const v = this.current;
    if (!v || now - v.start > within || v.source === 'notification') return false;
    if (v.observations) delete v.observations.search;
    Object.assign(v, { source: arrival.source, pushId: arrival.pushId ?? null, rank: arrival.rank ?? null, score: arrival.score ?? null, needs: arrival.needs ?? null, shadowRank: arrival.shadowRank ?? null });
    return true;
  }

  private open(now: number, place: Place, a: Arrival) {
    const owed = place.conversationId ? this.owedAt(place.conversationId) : null;
    this.current = {
      id: this.newId(),
      device: this.device,
      deviceLabel: this.label,
      view: place.view,
      conversationId: place.conversationId ?? null,
      spaceId: place.spaceId ?? null,
      personId: place.personId ?? null,
      start: now,
      end: now,
      active: 0,
      source: a.source,
      ...(a.search ? { observations: { search: a.search } } : {}),
      pushId: a.pushId ?? null,
      rank: a.rank ?? null,
      score: a.score ?? null,
      needs: a.needs ?? null,
      shadowRank: a.shadowRank ?? null,
      depth: null,
      readToId: null,
      readToTs: null,
      sent: 0,
      reactions: 0,
      history: 0,
      threads: 0,
      attachments: 0,
      next: null,
      closed: false,
      seenToTs: null,
      owedSince: owed?.since ?? null,
      owedShown: owed ? owed.shown : null,
      typed: 0,
      draftLeft: null,
      exit: null,
    };
  }

  /** Over: kept if it was worth keeping. `next` is where the user went, null when the app went away. */
  close(next: VisitView | null, exit: VisitExit = next ? 'route' : 'closed') {
    const v = this.current;
    if (!v) return;
    v.closed = true;
    v.next = next;
    v.exit = exit;
    if (v.conversationId) v.draftLeft = this.draftIn(v.conversationId);
    if (worthKeeping(v)) this.done.push(v);
    this.visible.clear();
    this.current = null;
  }

  /** The message box of the conversation open was edited. */
  typed(conversationId: string) {
    const v = this.current;
    if (!v || v.conversationId !== conversationId) return;
    v.typed = (v.typed ?? 0) + 1;
  }

  /** The newest message of the conversation open is on screen (one of its routes, for a chat of several). */
  seen(conversationIds: string[], ts: number) {
    const v = this.current;
    if (!v || !v.conversationId || !conversationIds.includes(v.conversationId) || (v.seenToTs ?? 0) >= ts) return;
    v.seenToTs = ts;
  }

  /** Something done during the stay. With a conversation, only if it is the one open. */
  note(action: Action, conversationId?: string) {
    const v = this.current;
    if (!v || (conversationId && v.conversationId !== conversationId)) return;
    if (action === 'sent' && !v.sent) (v.observations ??= {}).firstSent = Math.max(0, this.last - v.start);
    v[action]++;
  }

  /** The inbox's list is on screen down to this row (0 = top): the stay keeps the deepest. */
  saw(depth: number | null) {
    const v = this.current;
    if (v && depth != null && depth > (v.depth ?? -1)) v.depth = depth;
  }

  /** The conversation open was marked read, up to this message. */
  read(conversationId: string, id: string, ts: number) {
    const v = this.current;
    if (!v || v.conversationId !== conversationId || (v.readToTs ?? 0) >= ts) return;
    v.readToId = id;
    v.readToTs = ts;
  }

  /** What to send: the stays that ended, and a copy of the open one if it is worth keeping yet. */
  take(): VisitRecord[] {
    const out = this.done;
    this.done = [];
    if (this.current && worthKeeping(this.current)) out.push(structuredClone(this.current));
    return out;
  }
}
