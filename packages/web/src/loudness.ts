/**
 * The loudness scale's side of the page (docs/notifications.md): your answers about a message (Louder / Quieter on
 * the message, Sound / Show / Inbox on the calibration feed, a notification's action), message votes, the settings, and what it learned. The hub keeps it all (loudlearn.ts); this holds what is shown.
 */
import { http } from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { callEndpoint, toast } from './state.ts';
import { chooseMailMark } from './mail/feedback.ts';
import { isMailId } from './marks.ts';
import { noticesPage } from './notices.ts';
import { loadPolicy, setMarks, type Markable } from './triage.ts';

/** The mode, settings and what it learned, as of the last look (GET /api/loudness/state). */
export const attnState = signal<P.AttentionStateView | null>(null);
/** The calibration feed (GET /api/loudness/feed); null until it opens. */
export const calFeed = signal<P.CalFeedView | null>(null);
export async function loadAttention() {
  try {
    attnState.value = await callEndpoint(http.loudness);
  } catch {}
}

/** The feed's cards and past answers, and how far the model is fitted. */
export async function loadFeed() {
  try {
    const v = await callEndpoint(http.calibration);
    calFeed.value = v;
  } catch (e) {
    if (!calFeed.value) calFeed.value = { items: [], fitted: { signals: 0, need: 0 } };
    failed('Could not load the feed')(e as Error);
  }
}

/** Sound / Show / Inbox on a feed item: the chances before and after it was learned. */
export async function answerFeed(it: P.CalItem, a: P.CalAnswer): Promise<P.CalAnswerResult | null> {
  try {
    const r = await callEndpoint(http.feedAnswer, { params: { id: it.id }, body: { answer: a } });
    return r;
  } catch (e) {
    failed('Could not send that')(e as Error);
    return null;
  }
}

/** "What was it wrong about?": the parts the answer moves; the chances after. */
export async function feedParts(it: P.CalItem, parts: P.CalPart[]): Promise<P.Trio | null> {
  try {
    return (await callEndpoint(http.feedParts, { params: { id: it.id }, body: { parts } })).after;
  } catch (e) {
    failed('Could not send that')(e as Error);
    return null;
  }
}

/** A past answer: Keep, Only that once, Undo. */
export async function settleFeed(it: P.CalItem, how: P.CalSettle) {
  try {
    await callEndpoint(http.feedSettle, { params: { id: it.id }, body: { settle: how } });
  } catch (e) {
    failed('Could not send that')(e as Error);
  }
}

/** Skip one, or take the skip back. */
export async function skipFeed(it: P.CalItem, skip: boolean) {
  try {
    await callEndpoint(http.feedSkip, { params: { id: it.id }, body: { skip } });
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
      const r = await callEndpoint(http.loudVote, { body: { messageId: id, vote } });
      if (r.conflict) toast({ kind: 'info', title: 'Vote saved', body: `Your “${r.conflict}” rule still takes priority.` });
    } catch (e) {
      setMarks(id, before, triage?.rating ?? null, beforeAnswer);
      failed('Could not save vote')(e as Error);
    }
  });
}

/** Mail and chat each keep one direction. On chat, clicking it again also undoes the answer. */
export function answer(m: { id: string; triage?: P.TriageView | null }, a: P.BellAnswer, scope?: 'person' | 'chat') {
  const t = m.triage;
  const before = t?.marks ?? {};
  const beforeAnswer = t?.answer ?? null;
  const mail = isMailId(m.id);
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
  const next = undo ? {} : correction || mail ? mark : { ...before, ...mark };
  const nextAnswer = undo ? null : correction ? a : undefined;
  const update = t && t.decision !== 'silent' && !(mail && scope);
  const finish = mail && update ? chooseMailMark(m.id, before, next) : undefined;
  if (update) showMarks(m.id, next, correction ? null : undefined, nextAnswer);
  return inOrder(m.id, async () => {
    try {
      if (undo) await callEndpoint(http.feedback, { params: { id: m.id }, body: { alert: null, less: false } });
      else await callEndpoint(http.loudAnswer, { body: { messageId: m.id, answer: a, source: 'sheet', scope } });
      finish?.(true);
      void loadPolicy();
    } catch (e) {
      const restore = finish ? finish(false) : before;
      if (update && restore) showMarks(m.id, restore, t.rating ?? null, beforeAnswer);
      failed('Could not send that')(e as Error);
    }
  });
}

export async function setAttentionPrefs(patch: Partial<P.AttentionPrefs>) {
  const s = attnState.value;
  if (s) attnState.value = { ...s, prefs: { ...s.prefs, ...patch } };
  try {
    attnState.value = await callEndpoint(http.loudPrefs, { body: patch });
  } catch (e) {
    failed('Could not save that')(e as Error);
    void loadAttention();
  }
}

/** Forget something it learned, for good; or let it be learned again. */
export async function forgetLearned(key: string, rejected: boolean) {
  try {
    attnState.value = await callEndpoint(http.loudForget, { body: { key, rejected } });
  } catch (e) {
    failed('Could not forget that')(e as Error);
  }
}

/** A message's loudness, whole, for its Why sheet; null where it has none (a message from before the scale). */
export async function fetchLoudness(messageId: string): Promise<P.LoudView | null> {
  try {
    return await callEndpoint(http.messageLoudness, { params: { id: messageId } });
  } catch {
    return null;
  }
}
