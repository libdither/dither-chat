/**
 * Per-message interest classifier and contiguous quiet-run grouping for group/channel timelines.
 *
 * Powers both:
 *  - the Shift x-ray per-message indicator in timelines (zero clutter until you hold Shift), and
 *  - collapsing runs of quieter messages inside busy groups/channels (re-using Elsewhere's soft-veil fold).
 */
import type * as P from '@dither-chat/protocol';

interface MessageInterest {
  /** Whether this message stays expanded when "collapse quieter messages" is on. */
  interesting: boolean;
  /** Short badge text shown when holding Shift (e.g. "Sound · 92", "Show · 54", "To you", "Quiet · 4"). */
  label: string;
  /** Visual weight tier for Shift x-ray styling. */
  tone: 'high' | 'mid' | 'low';
  /** One-line reason shown in the Shift pill's tooltip. */
  reason: string;
}

interface InterestContext {
  self?: boolean;
  bot?: boolean;
  repliedToSelf?: boolean;
  keptForContext?: boolean;
}

const loudNum = (t: P.TriageView) =>
  typeof t.loudness === 'number' ? Math.round(t.loudness) : typeof t.score === 'number' ? Math.round(t.score * 100) : null;

/** Classify one message's interest level for Shift x-ray and quiet-run collapsing. */
export function messageInterest(m: P.MessageView, ctx: InterestContext = {}): MessageInterest {
  if (ctx.self) return { interesting: true, label: 'You', tone: 'mid', reason: 'Your message' };
  if (m.kind === 'system' || m.kind === 'call' || !!m.poll) {
    return { interesting: true, label: m.poll ? 'Poll' : m.kind === 'call' ? 'Call' : 'Event', tone: 'mid', reason: 'Important chat event' };
  }
  if (m.pinned) return { interesting: true, label: 'Pinned', tone: 'high', reason: 'Pinned message' };
  if (m.mentionsSelf) return { interesting: true, label: 'Mentions you', tone: 'high', reason: 'Mentions you directly' };
  if (ctx.repliedToSelf) return { interesting: true, label: 'Reply to you', tone: 'high', reason: 'Replies to your message' };

  const t = m.triage;
  if (t) {
    const n = loudNum(t);
    const suffix = n !== null ? ` · ${n}` : '';
    const why = t.reasons[0] ?? 'Triaged by physical attention engine';
    if (t.decision === 'push') return { interesting: true, label: `Sound${suffix}`, tone: 'high', reason: why };
    if (t.decision === 'quiet') return { interesting: true, label: `Show${suffix}`, tone: 'mid', reason: why };
    if (t.decision === 'digest' && (n === null || n >= 26)) {
      return { interesting: true, label: `Inbox${suffix}`, tone: 'mid', reason: why };
    }
    if (ctx.keptForContext) return { interesting: true, label: `Context${suffix}`, tone: 'mid', reason: 'Replied to by an interesting message' };
    const reactTotal = m.reactions.reduce((s, r) => s + r.count, 0);
    if (reactTotal >= 2 && !ctx.bot) {
      return { interesting: true, label: `${reactTotal} reactions`, tone: 'mid', reason: 'Active reactions' };
    }
    return { interesting: false, label: `Quiet${suffix}`, tone: 'low', reason: why };
  }

  if (ctx.keptForContext) return { interesting: true, label: 'Context', tone: 'mid', reason: 'Replied to by an interesting message' };
  const reactTotal = m.reactions.reduce((s, r) => s + r.count, 0);
  if (reactTotal >= 2 && !ctx.bot) {
    return { interesting: true, label: `${reactTotal} reactions`, tone: 'mid', reason: 'Active reactions' };
  }
  if (ctx.bot) return { interesting: false, label: 'Bot', tone: 'low', reason: 'Bot message' };
  return { interesting: false, label: 'Quiet', tone: 'low', reason: 'Background chatter' };
}

/**
 * Mark 1-hop reply parents of interesting messages as `keptForContext` so expanded messages never float without
 * the message they reply to.
 */
export function contextParentsOf(
  msgs: readonly P.MessageView[],
  baseInteresting: ReadonlySet<string>,
): Set<string> {
  const parents = new Set<string>();
  for (const m of msgs) {
    if (m.replyToId && baseInteresting.has(m.id) && !baseInteresting.has(m.replyToId)) {
      parents.add(m.replyToId);
    }
  }
  return parents;
}
