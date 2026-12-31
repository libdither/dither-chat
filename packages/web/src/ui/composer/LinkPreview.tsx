import { http } from '@dither-chat/protocol';
import { useMemo } from 'preact/hooks';
import { callEndpoint } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { useResource } from '../lifetime.ts';

function readCard({ id, accountId, url }: { id: string; accountId: string; url: string }, signal: AbortSignal) {
  return callEndpoint(http.linkPreview, { params: { id }, body: { accountId, url }, signal });
}

/** The first link can be dismissed even before the hub has finished loading it. */
export function useLinkPreview(id: string, accountId: string | undefined, url: string | null, dismiss: () => void) {
  const request = useMemo(() => accountId && url ? { id, accountId, url } : null, [id, accountId, url]);
  const result = useResource(request, readCard, { delayMs: 350 });
  if (!result || !url) return null;
  const card = result.tag === 'ready' ? result.data : null;
  if (!card && result.tag !== 'loading') return null;
  return (
    <div class="composer-reply composer-preview">
      {card?.thumbnail ? <img src={card.thumbnail} alt="" /> : <Icon name="link" size={17} />}
      <div role="status">
        <b dir="auto">{card?.title ?? 'Loading link preview…'}</b>
        <span dir="auto">{card?.description || new URL(url).hostname}</span>
      </div>
      <button
        type="button"
        class="icon-btn"
        data-track="dismiss link preview"
        aria-label="Remove link preview"
        title="Send without a link preview"
        onPointerDown={(e) => e.preventDefault()}
        onClick={dismiss}
      >
        <Icon name="x" size={17} />
      </button>
    </div>
  );
}
