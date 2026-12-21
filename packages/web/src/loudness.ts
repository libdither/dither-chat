/**
 * The loudness scale's side of the page (docs/notifications.md): your answers about a message (Louder / Quieter on
 * the message, Sound / Show / Inbox on the calibration feed, a notification's action), message votes, the settings, and what it learned. The hub keeps it all (loudlearn.ts); this holds what is shown.
 */
import { computed, signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { api, inbox, toast } from './state.ts';
import { noticesPage } from './notices.ts';
import { loadPolicy, setMarks, type Markable } from './triage.ts';

/** The mode, settings and what it learned, as of the last look (GET /api/loudness/state). */
export const attnState = signal<P.AttentionStateView | null>(null);
/** The calibration feed (GET /api/loudness/feed); null until it opens. */
export const calFeed = signal<P.CalFeedView | null>(null);
export async function loadAttention() {
  try {
    attnState.value = await api<P.AttentionStateView>('/api/loudness/state');
  } catch {}
}

/** The feed's cards and past answers, and how far the model is fitted. */
export async function loadFeed() {
  try {
    const v = await api<P.CalFeedView>('/api/loudness/feed');
    calFeed.value = v;
  } catch (e) {
    if (!calFeed.value) calFeed.value = { items: [], fitted: { signals: 0, need: 0 } };
    failed('Could not load the feed')(e as Error);
  }
}

/** Sound / Show / Inbox on a feed item: the chances before and after it was learned. */
export async function answerFeed(it: P.CalItem, a: P.CalAnswer): Promise<P.CalAnswerResult | null> {
  try {
    const r = await api<P.CalAnswerResult>(`/api/loudness/feed/${it.id}`, { body: { answer: a } });
    return r;
  } catch (e) {
    failed('Could not send that')(e as Error);
    return null;
  }
}

/** "What was it wrong about?": the parts the answer moves; the chances after. */
export async function feedParts(it: P.CalItem, parts: P.CalPart[]): Promise<P.Trio | null> {
  try {
    return (await api<P.CalPartsResult>(`/api/loudness/feed/${it.id}/parts`, { body: { parts } })).after;
  } catch (e) {
    failed('Could not send that')(e as Error);
    return null;
  }
}

/** A past answer: Keep, Only that once, Undo. */
export async function settleFeed(it: P.CalItem, how: P.CalSettle) {
  try {
    await api(`/api/loudness/feed/${it.id}/settle`, { body: { settle: how } });
  } catch (e) {
    failed('Could not send that')(e as Error);
  }
}

/** Skip one, or take the skip back. */
export async function skipFeed(it: P.CalItem, skip: boolean) {
  try {
    await api(`/api/loudness/feed/${it.id}/skip`, { body: { skip } });
  } catch (e) {
    failed('Could not send that')(e as Error);
  }
}

const failed = (title: string) => (e: Error) => toast({ kind: 'error', title, body: e.message });

export type BellVote = 'agree' | 'ring' | 'quiet' | 'more' | 'less' | null;

/** Which direction is selected on the message. */
export function saidOf(t: Pick<P.TriageView, 'decision' | 'marks'> | null | undefined): 'louder' | 'quieter' | null {
  if (!t?.marks) return null;
  if (t.marks.alert === true) return 'louder';
  if (t.marks.alert === false || t.marks.less) return 'quieter';
  return null;
}

/** Exact notification feedback state shown by the bell's bottom-right corner badge. */
export function bellVoteOf(t: Pick<P.TriageView, 'decision' | 'rating' | 'answer' | 'marks'> | null | undefined): BellVote {
  if (!t) return null;
  if (t.rating === 'up') return 'agree';
  if (t.answer === 'sooner') return 'ring';
  if (t.answer === 'could_wait') return 'quiet';
  if (t.answer === 'louder') return 'more';
  if (t.answer === 'quieter') return 'less';
  if (t.marks?.alert === true) return 'more';
  if (t.marks?.alert === false && !t.marks?.less) return t.decision === 'push' ? 'quiet' : 'less';
  if (t.marks?.less) return 'less';
  return null;
}

function currentAnswerOf(t: Pick<P.TriageView, 'decision' | 'answer' | 'marks'> | null | undefined): P.BellAnswer | null {
  if (!t) return null;
  if (t.answer) return t.answer;
  if (t.marks?.alert === true) return 'louder';
  if (t.marks?.alert === false && !t.marks?.less && t.decision === 'push') return 'could_wait';
  if (t.marks?.alert === false || t.marks?.less) return 'quieter';
  return null;
}

function showMarks(id: string, marks: P.TriageMarks, rating?: P.TriageView['rating'] | null, bellAnswer?: P.BellAnswer | null) {
  if (id.startsWith('ntc_')) {
    const p = noticesPage.value;
    if (p) noticesPage.value = { ...p, items: p.items.map((n) => (n.id === id && n.triage ? { ...n, triage: { ...n.triage, marks } } : n)) };
    return;
  }
  setMarks(id, marks, rating, bellAnswer);
}

/** Send votes, corrections and undo in click order, even when the previous request is still in flight. */
const voting = new Map<string, Promise<void>>();
async function inOrder(id: string, send: () => Promise<void>) {
  const prior = voting.get(id);
  const post = prior ? prior.then(send, send) : send();
  voting.set(id, post);
  try {
    await post;
  } finally {
    if (voting.get(id) === post) voting.delete(id);
  }
}

/** A vote is private to the hub. Nothing is sent to the chat network. */
export function rateDecision({ id, triage }: Markable, vote: 'up' | 'down' | null) {
  const before = triage?.marks ?? {};
  const beforeAnswer = triage?.answer ?? null;
  setMarks(id, vote ? {} : before, vote, vote ? null : undefined);
  return inOrder(id, async () => {
    try {
      const r = await api<{ conflict: string | null }>('/api/loudness/vote', { body: { messageId: id, vote } });
      if (r.conflict) toast({ kind: 'info', title: 'Vote saved', body: `Your “${r.conflict}” rule still takes priority.` });
    } catch (e) {
      setMarks(id, before, triage?.rating ?? null, beforeAnswer);
      failed('Could not save vote')(e as Error);
    }
  });
}

/** A chat message has one direction. Clicking it again removes the mirrored marks and the answer together. */
export function answer(m: { id: string; triage?: P.TriageView | null }, a: P.BellAnswer, scope?: 'person' | 'chat') {
  const t = m.triage;
  const before = t?.marks ?? {};
  const beforeAnswer = t?.answer ?? null;
  const correction = !scope && m.id.startsWith('msg_');
  const undo = correction && currentAnswerOf(t) === a;
  const mark: P.TriageMarks =
    a === 'louder' || a === 'sooner'
      ? { alert: true }
      : a === 'could_wait'
        ? (t?.decision === 'push' ? { alert: false } : {})
        : t?.decision === 'push'
          ? { alert: false, less: true }
          : { less: true };
  const next = undo ? {} : correction ? mark : { ...before, ...mark };
  const nextAnswer = undo ? null : correction ? a : undefined;
  if (t && t.decision !== 'silent') showMarks(m.id, next, correction ? null : undefined, nextAnswer);
  return inOrder(m.id, async () => {
    try {
      if (undo) await api(`/api/messages/${m.id}/feedback`, { body: { alert: null, less: false } });
      else await api('/api/loudness/answers', { body: { messageId: m.id, answer: a, source: 'sheet', scope } });
      void loadPolicy();
    } catch (e) {
      if (t) showMarks(m.id, before, t.rating ?? null, beforeAnswer);
      failed('Could not send that')(e as Error);
    }
  });
}

export async function setAttentionPrefs(patch: Partial<P.AttentionPrefs>) {
  const s = attnState.value;
  if (s) attnState.value = { ...s, prefs: { ...s.prefs, ...patch } };
  try {
    attnState.value = await api<P.AttentionStateView>('/api/loudness/prefs', { method: 'PUT', body: patch });
  } catch (e) {
    failed('Could not save that')(e as Error);
    void loadAttention();
  }
}

/** Forget something it learned, for good; or let it be learned again. */
export async function forgetLearned(key: string, rejected: boolean) {
  try {
    attnState.value = await api<P.AttentionStateView>('/api/loudness/forget', { body: { key, rejected } });
  } catch (e) {
    failed('Could not forget that')(e as Error);
  }
}

/** A message's loudness, whole, for its Why sheet; null where it has none (a message from before the scale). */
export async function fetchLoudness(messageId: string): Promise<P.LoudView | null> {
  try {
    return await api<P.LoudView | null>(`/api/messages/${messageId}/loudness`);
  } catch {
    return null;
  }
}

/**
 * How loud each conversation's latest message on the inbox was (TriageView.loudness), for the inbox's loudness edge
 * (docs/inbox.md). Only messages the page holds with their triage: the rest draw no edge.
 */
export const loudByConv = computed(() => {
  const out = new Map<string, { ts: number; loud: number }>();
  for (const m of inbox.value) {
    const l = m.triage?.loudness;
    if (typeof l !== 'number') continue;
    const had = out.get(m.conversationId);
    if (!had || had.ts < m.ts) out.set(m.conversationId, { ts: m.ts, loud: l });
  }
  return out;
});

/** A row's loudness: the loudest of its conversations' latest. */
export function loudOf(louds: Map<string, { loud: number }>, ids: string[]): number | undefined {
  let best: number | undefined;
  for (const id of ids) {
    const l = louds.get(id)?.loud;
    if (l !== undefined && (best === undefined || l > best)) best = l;
  }
  return best;
}

/** The edge's attributes on a row: none below the inbox band (it would say nothing). */
export function loudEdge(loud: number | undefined): Record<string, unknown> {
  if (loud === undefined || loud < 30) return {};
  return { 'data-loud': Math.round(loud), style: `--loud-mix: ${Math.round(20 + loud * 0.8)}%` };
}
