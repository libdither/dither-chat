/**
 * Lightweight Preact ErrorBoundaries for the whole app and individual panes.
 * Uses Preact's built-in `useErrorBoundary` hook so the healthy path adds zero DOM nodes.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useErrorBoundary } from 'preact/hooks';
import { reportCaughtError } from '../errors.ts';
import { dropPages, dropSnapshot, fromSnapshot } from '../snapshot.ts';

function Boundary({ scope, resetKey, full, children }: { scope: string; resetKey?: string; full?: boolean; children: ComponentChildren }) {
  const [err, reset] = useErrorBoundary((e) => {
    console.error(`[dither] ${scope}`, e);
    reportCaughtError(e, { boundary: scope });
  });
  useEffect(() => {
    if (err) reset();
  }, [resetKey]);
  if (!err) return <>{children}</>;
  const msg = err instanceof Error && err.message ? err.message : typeof err === 'string' && err ? err : 'Unexpected error.';
  const reload = () => (fromSnapshot ? void Promise.all([dropSnapshot(), dropPages()]).finally(() => location.reload()) : location.reload());
  return (
    <section class="pane welcome" role="alert" style={full ? 'height:100%' : undefined}>
      <div class="welcome-inner">
        <h2>Something went wrong</h2>
        <p>{msg}</p>
        <div style="display:flex;gap:8px;justify-content:center">
          <button class="btn primary" onClick={reset}>
            {full ? 'Try again' : 'Reload pane'}
          </button>
          <button class="btn" onClick={reload}>
            Reload
          </button>
        </div>
      </div>
    </section>
  );
}

export const AppErrorBoundary = ({ children }: { children: ComponentChildren }) => <Boundary scope="app" full>{children}</Boundary>;
export const PaneErrorBoundary = ({ resetKey, scope = 'pane', children }: { resetKey?: string; scope?: string; children: ComponentChildren }) => (
  <Boundary scope={scope} resetKey={resetKey}>
    {children}
  </Boundary>
);
