/**
 * QR codes (docs/add.md, "QR codes"): the link that adds or messages you on each network, built from what the hub
 * knows of an account's own identity without asking the network; what a scanned code is; and drawing one. No
 * browser needed, so it can be tested alone.
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, parseAdd, POSTS_ONLY } from '@dither-chat/protocol';
import { renderSVG } from 'uqr';
import { isLink } from './add.ts';
import { COPY_PROFILES } from './qrApps.ts';
import { type CameraState, readPicture } from './qrscan.ts';

/** Black on white with a four-module quiet zone and square edges, the way phone scanners want it, in every theme. */
export function qrSvg(text: string): string {
  return renderSVG(text, { ecc: 'M', border: 4, whiteColor: '#ffffff', blackColor: '#000000' }).replace('<svg ', '<svg shape-rendering="crispEdges" ');
}

interface OwnCode {
  /** The link the code holds. */
  url: string;
  /** What scanning it does, in a sentence. */
  what: string;
  /** The link holds a phone number: hidden until the owner taps to show it. */
  number?: true;
}

/** An account's own code, when one can be built, and plain notes on what it is or why there is none. */
interface OwnCodes {
  code: OwnCode | null;
  notes: string[];
}

const phoneOf = (s: string | null | undefined): string | null => {
  const p = (s ?? '').replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{6,14}$/.test(p) ? p : null;
};

/** Feed-only accounts use the public profile paths from the feed adapters (hub/demo-posts.ts).
 * Only use a handle, never arbitrary links from the bio. A host must be part of a fully qualified handle. */
function publicProfile(network: P.Network, handle: string): string | null {
  const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
  if (!handle || handle.length > 255) return null;
  switch (network) {
    case 'lemmy':
    case 'mastodon': {
      const [user, host, extra] = handle.split('@');
      if (extra !== undefined || !/^[a-z0-9_]+$/i.test(user) || !host || !domain.test(host)) return null;
      return `https://${host}/${network === 'lemmy' ? 'u/' : '@'}${user}`;
    }
    case 'bluesky':
      return domain.test(handle) ? `https://bsky.app/profile/${handle}` : null;
    case 'reddit':
      return /^[a-z0-9_-]+$/i.test(handle) ? `https://www.reddit.com/user/${handle}` : null;
    case 'substack':
      return /^[a-z0-9_-]+$/i.test(handle) ? `https://substack.com/@${handle}` : null;
    case 'lesswrong':
      return /^[a-z0-9_-]+$/i.test(handle) ? `https://www.lesswrong.com/users/${handle}` : null;
    default:
      return null;
  }
}

/** Keep chat links only when New reads the same person back, including the exact id or handle. */
function readable(network: P.Network, url: string, expected: string): boolean {
  try {
    return parseAdd(url).some((r) => r.network === network && (r.kind === 'person' ? r.handle === expected : r.kind === 'name' && r.name === expected));
  } catch {
    return false;
  }
}

/** Said before a phone-number code is shown. */
export const NUMBER_WARNING = 'This code is your phone number: anyone who sees it or scans it gets your number.';

/**
 * The link that adds or messages you on a network, from your own identity there: its native id and handle as the
 * adapter gave them. Phone-number links come back with `number` set, for the page to hide until tapped.
 */
export function ownCode(network: P.Network, me: Pick<P.IdentityView, 'nativeId' | 'handle'>, username?: P.PersonAbout['username'], profileUrl?: string | null): OwnCodes {
  const handle = (me.handle ?? '').trim().replace(/^@/, '');
  const net = NETWORK_META[network].name;
  const unknown = { code: null, notes: [`This account has no usable ${net} profile link yet.`] };
  if (COPY_PROFILES.includes(network)) {
    // For events, Patreon and Zulip, reuse the address already offered by Copy on the profile.
    const url = POSTS_ONLY.includes(network) ? publicProfile(network, handle) : profileUrl;
    return url?.startsWith('https://') && url.length <= 2048 ? { code: { url, what: `Your ${net} profile. Scanning here lets someone copy the link.` }, notes: [] } : unknown;
  }
  const one = (url: string, what: string, expected = handle): OwnCodes => (readable(network, url, expected) ? { code: { url, what }, notes: [] } : unknown);
  const byNumber = (phone: string | null, url: string, what: string, notes: string[]): OwnCodes => {
    if (!phone) return { code: null, notes };
    const scan = readScan(url);
    if (scan.kind !== 'reading' || !readable(network, scan.text, phone)) return unknown;
    return { code: { url, what, number: true }, notes };
  };
  switch (network) {
    case 'matrix':
      return one(`https://matrix.to/#/${me.nativeId}`, 'Opens your Matrix profile on matrix.to, which hands it to their Matrix app.', me.nativeId);
    case 'discord':
      return one(`https://discord.com/users/${me.nativeId}`, 'Opens your Discord profile, where they can send you a friend request.', me.nativeId);
    case 'telegram': {
      if (/^[A-Za-z]/.test(handle) && readable(network, `https://t.me/${handle}`, handle)) return one(`https://t.me/${handle}`, 'Opens a chat with you in Telegram.');
      const phone = phoneOf(me.handle);
      const noName = 'You have no Telegram username. Set one in Telegram for a code that does not show your number.';
      return byNumber(phone, `https://t.me/${phone}`, 'Opens a chat with you in Telegram, for people your privacy settings let find you by number.', [noName]);
    }
    case 'whatsapp': {
      const phone = phoneOf(me.handle) ?? phoneOf(`+${/^(\d+)@s\.whatsapp\.net$/.exec(me.nativeId)?.[1] ?? ''}`);
      return byNumber(phone, `https://wa.me/${phone?.slice(1)}`, 'Opens a chat with you in WhatsApp.', phone ? [] : ["WhatsApp has not said this account's number, so there is no code to show."]);
    }
    case 'signal': {
      // Your username's link, as the adapter last set it (Signal makes the link; signal-cli shows it only then).
      if (username?.link?.startsWith('https://signal.me/#eu/') && readable(network, username.link, username.link)) return { code: { url: username.link, what: `Opens a chat with you in Signal, by your username ${username.name}: your number stays hidden.` }, notes: [] };
      const phone = phoneOf(me.handle);
      const note = username
        ? `Your username is ${username.name}, but Signal shows its link only when it is set: set it again on your profile for a code without your number.`
        : 'Set a username on your profile (Signal adds a number after it) for a code that does not show your number.';
      return byNumber(phone, `https://signal.me/#p/${phone}`, 'Opens a chat with you in Signal.', [note]);
    }
    case 'x':
      return handle ? one(`https://x.com/${handle}`, 'Opens your X profile.') : { code: null, notes: ["X has not said this account's handle yet."] };
    case 'instagram':
      return handle ? one(`https://instagram.com/${handle}`, 'Opens your Instagram profile.') : { code: null, notes: ["Instagram has not said this account's username yet."] };
    case 'messenger':
      if (/^[A-Za-z]/.test(handle) && readable(network, `https://m.me/${handle}`, handle)) return one(`https://m.me/${handle}`, 'Opens a chat with you in Messenger.');
      return /^\d{5,20}$/.test(me.nativeId)
        ? one(`https://www.facebook.com/profile.php?id=${me.nativeId}`, 'Opens your Facebook profile, where they can message you.', me.nativeId)
        : { code: null, notes: ["Messenger has not said this account's profile yet."] };
    case 'gmessages': {
      const phone = phoneOf(me.handle);
      return byNumber(phone, `sms:${phone}`, 'A text message to your number in their SMS app. Scan here lets them choose a messaging account.', phone ? [] : ['Google Messages has not supplied a phone number with a country code.']);
    }
    default:
      return { code: null, notes: [`My code is unavailable for ${net}.`] };
  }
}

/** What a scanned code is: something the New box reads (a link or an address), or anything else, shown as text. */
export type ScanResult = { kind: 'reading'; text: string } | { kind: 'other'; text: string; hint?: string };

/** The viewer and the scanner treat pictures alike. Never choose between multiple detected codes for the user. */
export async function scanPicture(picture: Blob | HTMLImageElement): Promise<ScanResult | { kind: 'error'; message: string }> {
  try {
    const codes = await readPicture(picture);
    if (codes.length > 1) return { kind: 'error', message: 'More than one QR code found. Crop the picture to one code and try again.' };
    if (codes.length) return readScan(codes[0]);
    return { kind: 'error', message: 'No QR code found in that picture.' };
  } catch {
    return { kind: 'error', message: 'That picture could not be read.' };
  }
}

/** A scan fills the New box only with a link or an address parseAdd reads; never a bare word, never an action. */
export function readScan(raw: string): ScanResult {
  const text = raw.trim();
  // Only a single international recipient, with no message body, extension or other parameters.
  const number = /^(?:sms|tel):(\+[0-9 ().-]+)$/i.exec(text);
  const phone = number && phoneOf(number[1]);
  if (phone) return { kind: 'reading', text: phone };
  // Device codes belong to their own flows. Don't display or copy the sign-in data.
  if (/^tg:\/\/login\b/i.test(text)) {
    return { kind: 'other', text: '', hint: 'Telegram sign-in code. Use Approve a sign-in on your Telegram account page only for your own device.' };
  }
  if (/^sgnl:\/\/linkdevice\b/i.test(text)) return { kind: 'other', text: '', hint: 'Signal device code. Use Linked devices in Signal on your phone.' };
  if (/^(?:https?:\/\/)?(?:www\.)?wa\.me\/qr\//i.test(text)) {
    return { kind: 'other', text, hint: 'Scan this contact code in WhatsApp. Here you can use a wa.me link with a phone number.' };
  }
  // A malformed percent escape in a scanned URL must not break the camera loop.
  try {
    if ((isLink(text) || /^[@+]/.test(text)) && parseAdd(text).length) return { kind: 'reading', text };
  } catch {}
  return { kind: 'other', text };
}

/** What to say for a camera that will not start, in the New box: a picture of the code still works. */
export const SCAN_CAMERA_TEXT: Partial<Record<CameraState, string>> = {
  denied: "The camera is not allowed here. Allow it for this site in the browser's (or the app's) settings, or choose or paste a picture of the code.",
  none: 'There is no camera here. Choose or paste a picture of the code.',
  busy: 'Another app is using the camera. Close it and try again, or choose a picture of the code.',
  insecure: 'The camera only works when this page is open over HTTPS. Choose or paste a picture of the code.',
  error: 'The camera did not start. Choose or paste a picture of the code.',
};
