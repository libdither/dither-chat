import { Empty } from './Empty.view.tsx';

/** The owner decides what to retry. The view never initiates a load on its own. */
export function LoadFailure({ what, retry, pane }: { what: string; retry: () => void; pane?: boolean }) {
  const button = <button type="button" class="link-btn" onClick={retry}>Try again</button>;
  if (pane) return (
    <Empty icon="alert" title={`Could not load ${what}`}>
      <span role="alert">Check the connection to the hub, then try again. {button}</span>
    </Empty>
  );
  return <p class="det-note" role="alert">Could not load {what}. {button}</p>;
}
