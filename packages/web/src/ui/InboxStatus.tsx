/**
 * What the app is doing with the hub and updates, in the room the "Inbox" title leaves (docs/sync.md "What the inbox
 * says"): nothing while all is well. A catch-up that takes longer than a moment says "Catching up…", then how many new
 * messages it brought; out of reach, the logo's amber orb, since when, and when it tries again (a tap tries now); a hub
 * restarting, which it said before it stopped, when it is likely back; a new version ready or switching, its expected
 * time and progress bar (a tap opens the update popover). Never a bar over the list, never a screen in the way.
 */
import { useEffect, useState } from 'preact/hooks';
import { updateUi } from '../pwa.ts';
import { catchingUp, caught, connected, everLinked, nextTry, offlineFrom, restarting, tryNow } from '../state.ts';
import { statusLine, statusLive, type StatusInput, type StatusLine } from '../statusline.ts';
import { Icon } from './icons.tsx';
import { DitherOrb } from './Loader.tsx';
import { LinkOrb, linkUi, offline, toggleUpdatePop } from './Offline.tsx';

export function InboxStatus() {
  const [now, setNow] = useState(Date.now);
  const u = updateUi.value;
  const input: StatusInput = {
    now,
    connected: connected.value,
    offline: offline.value,
    linkPhase: linkUi.value,
    everConnected: everLinked.value,
    catching: catchingUp.value,
    caught: caught.value,
    restarting: restarting.value,
    nextTry: nextTry.value,
    from: offlineFrom(),
    update: {
      phase: u.phase,
      usualMs: u.usualMs,
      startedAt: u.startedAt,
      stalled: u.stalled,
      waitingBusy: u.waitReasons.length > 0,
      lastDurationMs: u.lastDurationMs,
      doneAt: u.doneAt,
    },
  };
  const switching = u.phase === 'activating' || u.phase === 'reloading' || u.phase === 'finishing';
  // Faster ticks while a switch progress bar moves; quarter-second otherwise; no timer at all when idle or calm ready.
  const ticking = statusLive({ ...input, now: Date.now() });
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), switching ? 100 : 250);
    return () => clearInterval(t);
  }, [ticking, switching]);
  const line = statusLine(input);
  const [trying, setTrying] = useState(false);
  // The slot is always there, so what comes into it is read out; the countdown in it is not, every second.
  return (
    <span class="inbox-status-slot" role="status">
      {line && <Line line={line} trying={trying} setTrying={setTrying} />}
    </span>
  );
}

function Line({ line, trying, setTrying }: { line: StatusLine; trying: boolean; setTrying: (v: boolean) => void }) {
  const body = (
    <>
      <span class="inbox-status-icon" aria-hidden="true">
        {line.linkPhase ? (
          <LinkOrb size={14} phase={line.linkPhase} />
        ) : line.icon === 'turn' ? (
          <DitherOrb size={14} class="status-orb" />
        ) : line.icon === 'update' ? (
          <Icon name="refresh" size={13} />
        ) : (
          <Icon name="check" size={14} />
        )}
      </span>
      <span class="inbox-status-text">
        <span class="inbox-status-title">{trying ? 'Trying your hub…' : line.title}</span>
        {line.more && !trying && (
          <span class="inbox-status-more" aria-hidden="true">
            {line.aside && <span class="inbox-status-aside">{line.aside} · </span>}
            {line.more}
          </span>
        )}
      </span>
      {line.progress !== undefined && (
        <span class="inbox-status-bar" aria-hidden="true">
          <span class="inbox-status-bar-fill" style={{ transform: `scaleX(${line.progress})` }} />
        </span>
      )}
    </>
  );
  const cls = `inbox-status ${line.amber ? 'amber' : ''} ${line.accent ? 'accent' : ''} ${line.linkPhase ? `link-${line.linkPhase}` : ''} ${line.icon === 'done' ? 'done' : ''}`;
  if (!line.tap) return <span class={cls}>{body}</span>;
  if (line.action === 'update') {
    return (
      <button
        class={cls}
        data-track="inbox status: update"
        data-update-trigger=""
        title="New version details"
        onClick={(e) => toggleUpdatePop(e.currentTarget)}
      >
        {body}
      </button>
    );
  }
  return (
    <button
      class={cls}
      data-track="inbox status: try now"
      title="Try the hub now"
      disabled={trying}
      onClick={async () => {
        setTrying(true);
        await tryNow();
        setTrying(false);
      }}
    >
      {body}
    </button>
  );
}
