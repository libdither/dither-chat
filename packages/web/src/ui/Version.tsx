/**
 * Settings' version line (buildhistory.ts): the commit this build is from, and, on a click, the versions this device ran
 * before, each with when it switched to it and what changed from the one before.
 */
import { useEffect, useState } from 'preact/hooks';
import { hubCommit } from '../state.ts';
import { buildMeta, noteVersion, versionsRun } from '../buildhistory.ts';
import styles from './Version.module.css';

const REPO = 'https://github.com/libdither/dither-chat';
let whenFmt: Intl.DateTimeFormat | undefined;
/** "Dec 1, 10:32 AM", with the year when it is not this one. */
function when(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear() !== new Date().getFullYear();
  if (year) return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (whenFmt ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })).format(d);
}
const real = (sha: string) => sha !== 'dev';
const Sha = ({ sha }: { sha: string }) =>
  real(sha) ? (
    <a class={styles.sha} href={`${REPO}/commit/${sha}`} target="_blank" rel="noreferrer">
      {sha}
    </a>
  ) : (
    <code class={styles.sha}>{sha}</code>
  );

export function VersionInfo() {
  const [open, setOpen] = useState(false);
  const build = buildMeta.value;
  useEffect(() => {
    void noteVersion();
  }, []);
  const list = open ? versionsRun() : [];
  const hub = hubCommit();
  return (
    <div class={styles.version}>
      <button type="button" class={styles.current} aria-expanded={open} onClick={() => setOpen(!open)} data-track="settings: versions">
        <span class={styles.label}>Version</span> <code>{build.sha}</code>
        {build.subject && <span class={styles.subject}>{build.subject}</span>}
      </button>
      {open && (
        <>
          {hub && real(build.sha) && !hub.startsWith(build.sha) && (
            <p class="set-help">
              The hub runs <Sha sha={hub.slice(0, 8)} />: the app here is from another commit.
            </p>
          )}
          <ol class={styles.list} aria-label="Versions this device has run, newest first">
            {list.map((v, i) => {
              const before = list[i + 1];
              return (
                <li key={v.sha + v.at}>
                  <div class={styles.row}>
                    <Sha sha={v.sha} />
                    <span class={styles.title}>{v.subject || 'A build git could not name'}</span>
                  </div>
                  <div class={styles.when}>
                    {i === 0 ? 'Running since' : 'Ran from'} {when(v.at)}
                    {i > 0 && ` to ${when(list[i - 1].at)}`}
                    {v.committed > 0 && ` · committed ${when(v.committed)}`}
                    {before && real(before.sha) && real(v.sha) && (
                      <>
                        {' · '}
                        <a href={`${REPO}/compare/${before.sha}...${v.sha}`} target="_blank" rel="noreferrer">
                          what changed
                        </a>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {list.length === 1 && <p class="set-help">Versions this device runs from now on are listed here as they come.</p>}
        </>
      )}
    </div>
  );
}
