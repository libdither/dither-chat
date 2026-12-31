import { useEffect, useState } from 'preact/hooks';
import { cutSettings, loadCutSettings } from '../../cutsettings.ts';
import { sendLine } from '../../sendline.ts';
import type { ShownSend } from '../../sendrows.ts';
import { release, urlOf } from '../../sentcopies.ts';
import { connected, filesOf, uploadsOf } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { fileState, UploadSize, UploadTile } from '../UploadTile.tsx';

/** When each send began uploading, and how much the hub had then: how long is left is worked out from it. */
const began = new Map<string, { at: number; sent: number }>();

/** A clock that ticks each second while `on`: for a countdown or how long is left. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return on ? now : Date.now();
}

/**
 * A sent message's files on its pending copy (docs/uploads.md "How it looks"): photos and videos as tiles at their own
 * shape, showing what the hub has of each, other files by name with a ring; and a line for all of them: sending, how
 * much and how long, or with the link lost, what the hub has and when it sends them as they are.
 */
export function PendingFiles({ send }: { send: ShownSend }) {
  const { key: tempId, files: names } = send;
  const held = send.filesComing && send.mark === 'hub';
  const files = filesOf(tempId);
  // A live update can arrive before the final PUT answers. The hub already knows the file is complete.
  const jobs = send.from === 'device' || send.filesComing ? uploadsOf(tempId) : [];
  const [urls, setUrls] = useState<(string | null)[]>([]);
  useEffect(() => {
    const shown = files.filter((f) => /^(image|video)\//.test(f.type));
    setUrls(files.map((f) => (shown.includes(f) ? urlOf(f.blob) : null)));
    return () => shown.forEach((f) => release(f.blob));
  }, [files.length, tempId]);
  const states = jobs.map(fileState);
  const uploaded = send.from === 'hub' ? !send.filesComing : states.length === names.length && states.every((s) => s.status === 'done');
  const online = connected.value;
  useEffect(() => void (held && loadCutSettings(true)), [held]);
  const going = states.some((s) => s.status !== 'done' && s.status !== 'cancelled');
  const now = useNow(going);
  const sent = states.reduce((n, s) => n + s.sent, 0);
  if (going && sent > 0 && !began.has(tempId)) began.set(tempId, { at: now, sent });
  if (!going) began.delete(tempId);
  const line = sendLine({ files: states, online, held: !!held, cut: cutSettings.value, now, began: began.get(tempId) });
  return (
    <div class="pend-files">
      <div class="pend-tiles">
        {names.map((name, i) =>
          urls[i] ? (
            <span key={i} class="pend-tile" title={name}>
              <UploadTile job={jobs[i]} url={urls[i]} video={files[i]?.type.startsWith('video/')} />
            </span>
          ) : (
            <div key={i} class="pending-file">
              <Icon name="paperclip" size={12} /> {name}
              {jobs[i] && jobs[i].progress.value.status !== 'done' && (
                <>
                  {' · '}
                  <UploadSize job={jobs[i]} />
                </>
              )}
            </div>
          ),
        )}
      </div>
      {line ? (
        <span class={`pend-line${line.amber ? ' amber' : ''}`}>{line.text}</span>
      ) : send.filesComing && !jobs.length ? (
        <span class="pend-line">Waiting for files at hub…</span>
      ) : send.editing && uploaded ? (
        <span class="pend-line">Uploaded to hub</span>
      ) : null}
    </div>
  );
}
