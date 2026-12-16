/**
 * Minimal summary helpers for the ranked Requests inbox row, kept in a leaf so `model.ts` does not pull
 * `requests.ts` (and `@dither-chat/protocol`'s `parseAdd`) into the initial bundle.
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';

/** Requests that wait on you: not what someone else answers. */
export const waitingOnYou = (rs: readonly P.RequestView[]) => rs.filter((r) => !r.forOthers);

/** An open message request holding this conversation out of the inbox until accepted. */
export function heldRequest(rs: readonly P.RequestView[], conversationId: string): P.RequestView | undefined {
  return rs.find((r) => r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id === conversationId);
}

/** What it asks, after their name: "wants to be friends", "invited you to Nix Hackathon 2026". */
export function requestLine(r: Pick<P.RequestView, 'kind' | 'network' | 'target' | 'forOthers'>): string {
  const place = r.target?.name ?? null;
  const noun = r.target?.kind === 'space' ? NETWORK_META[r.network].spaceNoun : 'group';
  switch (r.kind) {
    case 'friend':
      return 'wants to be friends';
    case 'follow':
      return 'wants to follow you';
    case 'invite':
      return place ? `invited you to ${place}` : `invited you to a ${noun}`;
    case 'message':
      return 'sent you a message request';
    case 'join':
      return place ? `asks to join ${place}` : `asks to join ${r.forOthers ? 'a' : 'your'} ${noun}`;
  }
}

/** Plain words for how a closed request ended. */
const RESOLUTION_LABEL: Record<P.RequestResolution, string> = {
  accepted: 'Accepted',
  declined: 'Declined',
  blocked: 'Blocked',
  gone: 'Closed elsewhere',
};

/** Status word for a closed request: moderator-only ones that disappeared just say "Closed". */
export function resolutionLabel(r: Pick<P.RequestView, 'resolution' | 'forOthers'>): string {
  if (!r.resolution) return '';
  if (r.resolution === 'gone' && r.forOthers) return 'Closed';
  return RESOLUTION_LABEL[r.resolution];
}

/** Summary backing the ranked Requests inbox row (matching approval chats like Alerts / Accounts). */
export interface RequestsChatSummary {
  /** Actionable non-spam requests waiting on you. */
  waiting: number;
  /** Open spam-flagged requests waiting on you (quiet: never counted on the badge). */
  spam: number;
  /** Total stored requests (open + closed). */
  total: number;
  /** Latest activity timestamp across open and closed requests (for inbox ranking & row time). */
  lastAt: number;
  /** Timestamp of the newest waiting non-spam request, if any (for `owedSince`). */
  lastWaitingAt: number | null;
  /** Preview line under "Requests" in the inbox row. */
  preview: string;
  /** Requester names for inbox search matching. */
  names: string[];
}

export interface RequestHistorySummary {
  lastAt: number | null;
  total: number;
  latest: P.RequestView | null;
}

/**
 * Build the ranked Requests inbox row summary from live open requests and the hub's history summary.
 * Returns null only when there are no open requests and no stored request history.
 */
export function requestsChatSummary(
  open: readonly P.RequestView[],
  history: RequestHistorySummary | null,
  nameOf: (identityId: string | null) => string,
): RequestsChatSummary | null {
  const mine = waitingOnYou(open);
  const plain = mine.filter((r) => !r.spam).sort((a, b) => b.ts - a.ts);
  const spam = mine.length - plain.length;
  const openNewest = open.reduce((max, r) => Math.max(max, r.ts), 0);
  const total = Math.max(open.length, history?.total ?? 0);
  const lastAt = Math.max(openNewest, history?.lastAt ?? 0);
  if (!total && !open.length) return null;
  const names = plain.length ? [...new Set(plain.map((r) => nameOf(r.from)))].slice(0, 4) : [];
  let preview: string;
  if (plain.length) {
    preview = `${names.join(', ')}${plain.length > names.length ? '…' : ''}${spam ? ` · ${spam} filed as spam` : ''}`;
  } else if (spam > 0) {
    preview = `${spam} filed as spam`;
  } else if (history?.latest) {
    const latest = history.latest;
    const who = nameOf(latest.from);
    if (latest.resolution) preview = `${resolutionLabel(latest)} · ${who}`;
    else if (latest.forOthers) preview = `${who} ${requestLine(latest)}`;
    else preview = 'All caught up';
  } else {
    preview = 'All caught up';
  }
  return {
    waiting: plain.length,
    spam,
    total,
    lastAt: lastAt || Date.now(),
    lastWaitingAt: plain.length ? plain[0]!.ts : null,
    preview,
    names,
  };
}
