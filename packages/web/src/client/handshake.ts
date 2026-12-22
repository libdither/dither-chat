/** Adopt the socket and bootstrap from index.html and decode the first live frame. */
import type * as P from '@dither-chat/protocol';
import { LIVE_PROTOCOL, LIVE_RESUME, SYNC_VERSION } from '@dither-chat/protocol';
import { db, loaded } from '../store.ts';

const liveUrl = (from?: P.SyncPosition | null) =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live${from ? `?v=${from.v}&epoch=${encodeURIComponent(from.epoch)}&since=${from.seq}` : ''}`;

/**
 * What a socket asked from a position brings as its first frame: the catch-up from `from`, which `answer` settles
 * with; null when it does not come (an older hub, the socket gone). `startedAt`: the socket was asked for then, so
 * the answer covers what was kept before it (arrived.ts).
 */
export interface Resume {
  sock: WebSocket;
  gen: number;
  from: P.SyncPosition;
  startedAt: number;
  answer: Promise<P.SyncResponse | null>;
  settle: (r: P.SyncResponse | null) => void;
  /** Its first frame has come. */
  seen: boolean;
}

/** The catch-up frame: text, or gzip'd when long. */
export async function readResume(data: unknown): Promise<P.SyncResponse | null> {
  const text =
    typeof data === 'string'
      ? data
      : await new Response((data instanceof Blob ? data : new Blob([data as ArrayBuffer])).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return (JSON.parse(text) as P.LiveResume).resume ?? null;
}

/**
 * What index.html started before this script came (its first inline script): the live socket, the frames it got
 * meanwhile, and on a device that keeps no snapshot, the bootstrap, asked for once that socket was open.
 */
export interface Early {
  ws: WebSocket | null;
  /** The position it asked to be caught up from, kept by snapshot.ts where index.html can read it. */
  from?: P.SyncPosition | null;
  at: number;
  openedAt: number;
  frames: unknown[];
  boot: Promise<Response> | null;
  abort: (() => void) | null;
  /** Set here once the app has asked for its own (or decided it wants none): index.html asks for nothing after. */
  taken: boolean;
}
let early: Early | null = (globalThis as { __ditherEarly?: Early }).__ditherEarly ?? null;
/** The early socket's generation, while its bootstrap is not taken: it is the bootstrap of that socket only. */
let earlyOf: { e: Early; gen: number } | null = null;

/** The bootstrap index.html asked for, if it belongs to socket `gen`; asked for once, so taken once. */
export function takeEarly(gen: number): { res: Promise<Response>; abort: () => void; at: number } | undefined {
  const o = earlyOf;
  if (!o) return undefined;
  earlyOf = null;
  o.e.taken = true;
  if (!o.e.boot) return undefined;
  const abort = o.e.abort ?? (() => {});
  if (o.gen !== gen) return void abort();
  return { res: o.e.boot, abort, at: o.e.at };
}

export function liveResumePos(): P.SyncPosition | null {
  return loaded.value && db.sync?.v === SYNC_VERSION && typeof DecompressionStream === 'function' ? db.sync : null;
}

export function openLiveSocket(from: P.SyncPosition | null): WebSocket {
  return from ? new WebSocket(liveUrl(from), [LIVE_PROTOCOL, LIVE_RESUME]) : new WebSocket(liveUrl());
}

export function initialSocket() {
  const socket = early;
  early = null;
  return socket;
}

export function keepEarly(e: Early, gen: number) {
  earlyOf = { e, gen };
}
