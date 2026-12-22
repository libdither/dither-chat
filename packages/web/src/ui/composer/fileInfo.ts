import { ATTACHMENT_LIMITS, formatLimitMb, splitsFiles } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import type { Attached } from '../../composerDrafts.ts';
import { netName } from '../../model.ts';
import { transformJobs } from '../../transforms.ts';

/** Display filename: transformed output name when shrunk/zipped, else original name. */
export function displayNameOf(f: Attached): string {
  return f.transform?.result?.name || f.file.name || 'file';
}

/** Display MIME type: transformed output MIME when shrunk/zipped, else original file type. */
export function displayMimeOf(f: Attached): string {
  return f.transform?.result?.mime || f.file.type || 'application/octet-stream';
}

/** Whether the attachment's preview URL should render as a video element. */
export function isAttachedVideo(f: Attached): boolean {
  return displayMimeOf(f).startsWith('video/');
}

/** File object with the display name/mime for pending bubble copies when sending. */
export function sendFileOf(f: Attached): File {
  const res = f.transform?.result;
  if (!res) return f.file;
  if (res.name === f.file.name && res.mime === f.file.type) return f.file;
  return new File([f.file], res.name, { type: res.mime });
}

/** "Goes as 3 messages: Discord takes 10 files in one", when the files that can go are more than one message takes. */
export function splitNote(files: Attached[], network?: P.Network): string | null {
  if (!network || !splitsFiles(network)) return null;
  const per = ATTACHMENT_LIMITS[network].files;
  const n = files.filter((f) => !f.refused).length;
  if (n <= per) return null;
  return `Goes as ${Math.ceil(n / per)} messages: ${netName(network)} takes ${per} ${per === 1 ? 'file' : 'files'} in one`;
}

/** Where an attached file has got, in words: why it cannot go, that it failed, or how far it is. */
export function statusOf(f: Attached): { status: string; why: string | null; pct: number } {
  if (f.transform) {
    const tx = f.transform;
    if (tx.phase === 'ready' && tx.result?.fitsLimit) return { status: 'done', why: null, pct: 100 };
    if (tx.phase === 'running') {
      const live = tx.jobId ? transformJobs.value.get(tx.jobId) : null;
      const pct = live && typeof live.progress === 'number' ? Math.round(live.progress * 100) : 0;
      return { status: 'transforming', why: null, pct };
    }
    if (tx.phase === 'uploading' && tx.origJob) {
      const p = tx.origJob.progress.value;
      const pct = tx.origJob.size ? Math.min(100, Math.floor((p.sent / tx.origJob.size) * 100)) : 0;
      return {
        status: p.status === 'failed' ? 'failed' : 'uploading',
        why: p.status === 'failed' ? (p.offline ? 'Waiting for the hub' : `Upload failed: ${p.error}`) : null,
        pct,
      };
    }
    if (tx.phase === 'unfit' || tx.phase === 'error' || (tx.phase === 'ready' && !tx.result?.fitsLimit)) {
      return { status: 'refused', why: tx.error ?? `Over ${formatLimitMb(tx.targetBytes)} limit`, pct: 0 };
    }
    return { status: 'oversized', why: null, pct: 0 };
  }
  const p = f.job?.progress.value;
  const status = f.refused ? 'refused' : (p?.status ?? 'done');
  const size = f.job?.size ?? f.file.size;
  const pct = p && size ? Math.min(100, Math.floor((p.sent / size) * 100)) : 0;
  const why = f.refused ?? (p?.status === 'failed' ? (p.offline ? 'Waiting for the hub' : `Upload failed: ${p.error}`) : null);
  return { status, why, pct };
}
