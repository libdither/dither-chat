/**
 * This device's copies of a send's photos and videos, kept a little past the hub taking the send (docs/uploads.md
 * "Once it is sent"). The outbox lets go of a send as soon as the hub has it, but the send is still drawn: as the hub's
 * row until the message it became is here, then as that message, whose pictures come from the network. Without these
 * copies the row's tiles drop to file names for a moment, and the message's pictures load from nothing and paint top
 * down. With them the row keeps its tiles, and each of the message's pictures has this copy under it until its own
 * bytes are drawn.
 *
 * A send whose photos went cut (the phone stopped before they were whole) keeps nothing: this copy is sharper than what
 * the chat got.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import type { OutboxFile } from './outbox.ts';

/** How long a copy stays once its send went out (or its row is gone): long enough for the message's pictures to load. */
export const KEPT_AFTER_MS = 120_000;
/** At most this many sends' copies at once, the oldest dropped first. */
const MOST = 20;

interface Kept {
  files: OutboxFile[];
  /** The message it became, once the hub's row names it. */
  messageId: string | null;
  /** When it went out, or its row went: the copy is dropped KEPT_AFTER_MS after. */
  doneAt: number | null;
  /** Each picture's size, once read, so a message that came without sizes is drawn in its shape at once. */
  sizes: ([number, number] | null)[];
}

const kept = new Map<string, Kept>();
/** Bumped when a copy is kept, named or dropped, or a size is read: what reads them draws again. */
export const keptRev = signal(0);

/** One object URL per kept blob, shared by the row's tiles and the message's pictures, so neither decodes it again. */
const urls = new Map<Blob, string>();
const isPictureFile = (f: OutboxFile) => /^image\//.test(f.type);

/** An object URL for `blob`, made once. Let go with `release`, which leaves a kept blob's URL alone. */
export function urlOf(blob: Blob): string {
  let u = urls.get(blob);
  if (!u) urls.set(blob, (u = URL.createObjectURL(blob)));
  return u;
}

/** `blob` is no longer drawn by its caller: its URL goes unless a kept copy still holds it. */
export function release(blob: Blob) {
  for (const k of kept.values()) if (k.files.some((f) => f.blob === blob)) return;
  const u = urls.get(blob);
  if (u) URL.revokeObjectURL(u);
  urls.delete(blob);
}

/** Keep a send's photos and videos as the outbox lets go of it. Other files are drawn by name and are not kept. */
export function keepSent(clientId: string, files: OutboxFile[]) {
  if (!files.some((f) => /^(image|video)\//.test(f.type))) return;
  const k: Kept = { files, messageId: null, doneAt: null, sizes: files.map(() => null) };
  kept.set(clientId, k);
  files.forEach((f, i) => {
    if (!isPictureFile(f) || typeof Image === 'undefined') return;
    const img = new Image();
    img.onload = () => {
      if (kept.get(clientId) !== k || !img.naturalWidth) return;
      k.sizes[i] = [img.naturalWidth, img.naturalHeight];
      keptRev.value++;
    };
    img.src = urlOf(f.blob);
  });
  while (kept.size > MOST) drop(kept.keys().next().value!);
  keptRev.value++;
}

/** A send's kept files, for its row's tiles once the outbox has let go of them; none if nothing was kept. */
export function keptFiles(clientId: string): OutboxFile[] {
  return kept.get(clientId)?.files ?? [];
}

/**
 * The hub's rows, each time they change: a row names the message its send became, says it went out cut (nothing is
 * kept then), or is gone. `now`: this device's clock.
 */
export function noteSends(rows: P.SendRow[], now = Date.now()) {
  let changed = false;
  for (const [clientId, k] of kept) {
    const row = rows.find((r) => r.clientId === clientId);
    if (row?.cut) {
      drop(clientId);
      continue;
    }
    if (row?.messageId && row.messageId !== k.messageId) (k.messageId = row.messageId), (changed = true);
    if (k.doneAt === null && (!row || row.state === 'sent')) {
      k.doneAt = now;
      setTimeout(sweep, KEPT_AFTER_MS + 1000);
    }
  }
  sweep(now);
  if (changed) keptRev.value++;
}

/** Drop the copies whose sends went out more than KEPT_AFTER_MS ago. */
export function sweep(now = Date.now()) {
  for (const [clientId, k] of kept) if (k.doneAt !== null && now - k.doneAt > KEPT_AFTER_MS) drop(clientId);
}

function drop(clientId: string) {
  const k = kept.get(clientId);
  if (!k) return;
  kept.delete(clientId);
  for (const f of k.files) release(f.blob);
  keptRev.value++;
}

/** Whether a copy is kept for message `messageId`: a cheap test before matching its pictures. */
export function keptFor(messageId: string): boolean {
  keptRev.value;
  for (const k of kept.values()) if (k.messageId === messageId) return true;
  return false;
}

/**
 * This device's copy of picture `index` of message `messageId` (counted among its pictures, as picturesOf lists them),
 * with its size once read; null when none is kept. Matched by order when the counts agree, else by file name.
 */
export function keptPicture(messageId: string, index: number, count: number, name: string | null): { url: string; size: [number, number] | null } | null {
  keptRev.value;
  for (const k of kept.values()) {
    if (k.messageId !== messageId) continue;
    const pics = k.files.flatMap((f, i) => (isPictureFile(f) ? [i] : []));
    const at = pics.length === count ? pics[index] : pics.find((i) => !!name && k.files[i].name === name);
    if (at === undefined) return null;
    return { url: urlOf(k.files[at].blob), size: k.sizes[at] };
  }
  return null;
}

/** For tests: forget every copy. */
export function clearKept() {
  for (const clientId of [...kept.keys()]) drop(clientId);
}
