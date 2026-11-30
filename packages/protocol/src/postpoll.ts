/**
 * Checking a poll before it goes on a post (docs/feed.md "A poll on a post"): the same words on the page and from the
 * hub. A file of its own, not in the package's index: only the feed's chunk and the hub read it, so the page's first
 * screen does not carry it (compose.ts is in the startup set).
 */
import { graphemes, type PostPollDraft, type PostRules } from './compose.ts';

/**
 * What stops this poll from going with a post, or null: the same words on the page and from the hub. `media`: the post
 * has pictures or a video; `quote`: it quotes a post (X takes a poll with neither).
 */
export function postPollProblem(poll: unknown, rules: PostRules, net: string, with_: { media?: boolean; quote?: boolean } = {}): string | null {
  const r = rules.poll;
  if (!r) return `${net} posts take no poll.`;
  const p = poll as Partial<PostPollDraft> | null;
  if (!p || typeof p !== 'object' || !Array.isArray(p.options) || p.options.some((o) => typeof o !== 'string')) return 'A poll needs its choices.';
  if (with_.media) return `A poll on ${net} goes without pictures or a video.`;
  if (with_.quote) return `A poll on ${net} goes without a quoted post.`;
  const opts = p.options.map((o) => o.trim());
  if (opts.length < r.minOptions) return `A poll needs at least ${r.minOptions} choices.`;
  if (opts.length > r.maxOptions) return `A poll on ${net} has at most ${r.maxOptions} choices.`;
  if (opts.some((o) => !o)) return 'A choice is empty.';
  if (opts.some((o) => graphemes(o).length > r.optionMax)) return `A choice is at most ${r.optionMax} characters on ${net}.`;
  if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) return 'Two choices say the same.';
  if (typeof p.minutes !== 'number' || !Number.isInteger(p.minutes)) return 'How long does the poll run?';
  if (p.minutes < r.minMinutes || p.minutes > r.maxMinutes) return `A poll on ${net} runs from ${pollLengthLabel(r.minMinutes)} to ${pollLengthLabel(r.maxMinutes)}.`;
  return null;
}

/** "5 minutes", "1 hour", "3 days": a poll's length in words. */
export function pollLengthLabel(minutes: number): string {
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (minutes % (24 * 60) === 0) return many(minutes / (24 * 60), 'day');
  if (minutes % 60 === 0) return many(minutes / 60, 'hour');
  return many(minutes, 'minute');
}
