/**
 * The words for a locked post and a post's files (docs/feed.md "Locked posts and files"), apart from their drawing so
 * they are tested alone: what unlocks it, how big a file is, which picture a file gets.
 */
import type * as P from '@dither-chat/protocol';

/**
 * The least that unlocks a post, a month, in its currency: "$5 a month", "$4.50 a month", "¥500 a month". Null when the
 * network gave no amount, or a currency the browser does not know.
 */
export function lockPrice(l: Pick<P.PostLock, 'minAmount' | 'currency'>): string | null {
  if (!(typeof l.minAmount === 'number' && l.minAmount > 0) || !l.currency) return null;
  try {
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency: l.currency }).resolvedOptions().maximumFractionDigits ?? 2;
    const value = l.minAmount / 10 ** digits;
    const whole = Number.isInteger(value);
    return `${new Intl.NumberFormat('en', { style: 'currency', currency: l.currency, minimumFractionDigits: whole ? 0 : digits, maximumFractionDigits: whole ? 0 : digits }).format(value)} a month`;
  } catch {
    return null;
  }
}

/** Where a lock opens: http(s) only. */
export const lockHref = (l: P.PostLock): string | null => (l.url && /^https?:\/\//i.test(l.url) ? l.url : null);

/** "812 bytes", "34 KB", "12.4 MB", "1.2 GB". */
export function fileSize(n: number): string {
  if (n < 1024) return `${n} byte${n === 1 ? '' : 's'}`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** What a file is, for its picture and whether it plays here: by its type, else by its name's ending. */
export function fileKind(f: Pick<P.PostFile, 'name' | 'mime'>): 'audio' | 'document' | 'archive' | 'file' {
  const mime = (f.mime ?? '').split(';')[0]!.trim().toLowerCase();
  const ext = /\.([a-z0-9]{1,5})$/i.exec(f.name)?.[1]?.toLowerCase() ?? '';
  if (mime.startsWith('audio/') || ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus'].includes(ext)) return 'audio';
  if (mime === 'application/pdf' || mime.startsWith('text/') || ['pdf', 'txt', 'md', 'epub', 'doc', 'docx', 'rtf', 'odt'].includes(ext)) return 'document';
  if (/zip|x-7z|x-rar|x-tar|gzip/.test(mime) || ['zip', '7z', 'rar', 'tar', 'gz', 'tgz'].includes(ext)) return 'archive';
  return 'file';
}

/** "0:42", "1:02:03". */
export function playTime(ms: number): string {
  const s = Math.round(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(s / 3600);
  return hours ? `${hours}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** A file's line under its name: "PDF · 2.1 MB", "Audio · 4:05 · 6.3 MB". */
export function fileMeta(f: P.PostFile): string {
  const kind = fileKind(f);
  const ext = /\.([a-z0-9]{1,5})$/i.exec(f.name)?.[1]?.toUpperCase();
  const what = kind === 'audio' ? 'Audio' : ext ?? (kind === 'archive' ? 'Archive' : 'File');
  return [what, f.durationMs ? playTime(f.durationMs) : null, typeof f.bytes === 'number' && f.bytes >= 0 ? fileSize(f.bytes) : null].filter(Boolean).join(' · ');
}
