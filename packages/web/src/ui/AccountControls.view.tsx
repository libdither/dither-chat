import type { ComponentChildren } from 'preact';
import type { Remote } from './lifetime.ts';
import { Icon } from './icons.tsx';
import { LoadFailure } from './LoadFailure.view.tsx';

export function LogView({ log, loading }: { log: Remote<string>; loading: ComponentChildren }) {
  switch (log.tag) {
    case 'loading': return <>{loading}</>;
    case 'failed': return <LoadFailure what="the log" retry={log.retry} />;
    case 'ready': return <pre class="log-view">{log.data || '(empty)'}</pre>;
  }
}

type Controls =
  | { kind: 'external'; page: string | null }
  | {
      kind: 'managed';
      adapter: boolean;
      disabled: boolean;
      busy: 'restart' | 'toggle' | 'remove' | undefined;
      restart: () => void;
      toggle: () => void;
      openLive?: () => void;
      toggleLog: () => void;
      log: ComponentChildren;
      consequence: string;
      removal:
        | { kind: 'disconnect'; remove: () => void }
        | { kind: 'session'; unlink: boolean; checked: boolean; check: (value: boolean) => void; remove: () => void };
    };

export function AccountControlsView({ controls }: { controls: Controls }) {
  const c = controls;
  const session = c.kind === 'managed' && c.removal.kind === 'session' ? c.removal : null;
  return (
    <>
      <section class="det-section">
        <h3>Controls</h3>
        {c.kind === 'managed' ? (
          <div class="btn-row">
            <button class="btn ghost" disabled={!!c.busy} onClick={c.restart}>
              <Icon name="refresh" size={14} /> {c.busy === 'restart' ? 'Restarting…' : c.adapter ? 'Restart adapter' : 'Restart'}
            </button>
            <button class="btn ghost" disabled={!!c.busy} onClick={c.toggle}>
              <Icon name="power" size={14} /> {c.disabled ? 'Enable' : 'Disable'}
            </button>
            <button class="btn ghost" aria-expanded={!!c.log} onClick={c.toggleLog}>
              <Icon name="panel" size={14} /> {c.log ? 'Hide log' : c.adapter ? 'Adapter log' : 'Its log'}
            </button>
            {c.openLive && (
              <button class="btn ghost" onClick={c.openLive}>
                <Icon name="monitor" size={14} /> Live view
              </button>
            )}
          </div>
        ) : (
          <p class="det-note">
            dither-accounts runs it, and has not let dither-chat start, stop or remove it.{' '}
            {c.page && <a href={c.page} target="_blank" rel="noopener">Open it there</a>}
          </p>
        )}
        {c.kind === 'managed' && c.log}
      </section>
      {c.kind === 'managed' && (
        <section class="det-section danger">
          <h3>Remove</h3>
          <p class="det-note">{c.consequence}</p>
          {session && (
            <label class="toggle-row">
              <input type="checkbox" checked={session.checked} onChange={(e) => session.check(e.currentTarget.checked)} />
              <span>
                <b>Also delete its session</b>
                <small>
                  Unticked, dither-accounts keeps the session, so the account can come back without signing in again.
                  {session.unlink && ' Deleting it does not unlink this device on your phone: do that there too.'}
                </small>
              </span>
            </label>
          )}
          <button class="btn danger" disabled={!!c.busy} onClick={c.removal.remove}>
            <Icon name="trash" size={14} /> Remove account
          </button>
        </section>
      )}
    </>
  );
}
