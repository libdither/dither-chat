import { http, type AccountView, type linkPreviewMode } from '@dither-chat/protocol';
import { useMemo } from 'preact/hooks';
import { callEndpoint } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { useResource } from '../lifetime.ts';

function readCard({ id, accountId, url }: { id: string; accountId: string; url: string }, signal: AbortSignal) {
  return callEndpoint(http.linkPreview, { params: { id }, body: { accountId, url }, signal });
}

/** The first link can be dismissed even before the hub has finished loading it. */
export function useLinkPreview(id: string, sender: AccountView | undefined, mode: ReturnType<typeof linkPreviewMode>, url: string | null, dismiss: () => void) {
  const accountId = sender?.id;
  const request = useMemo(() => accountId && url ? { id, accountId, url } : null, [id, accountId, url]);
  const result = useResource(request, readCard, { delayMs: 350 });
  if (!result || !url) return null;
  const card = result.tag === 'ready' ? result.data : null;
  const loading = result.tag === 'loading';
  // A site may serve different metadata to Discord or Telegram. Keep the removal control even without a card.
  if (!card && !loading && mode !== 'remove') return null;
  const host = new URL(url).hostname;
  const action = mode === 'local' ? 'Hide draft preview only'
    : mode === 'remove' ? sender?.network === 'telegram' ? 'Remove preview by editing after send' : 'Remove all embeds after sending'
    : 'Send without a link preview';
  return (
    <div class="composer-reply composer-preview">
      {card?.thumbnail ? <img src={card.thumbnail} alt="" /> : <Icon name="link" size={17} />}
      <div role="status">
        <b dir="auto">{card?.title ?? (loading ? 'Loading link preview…' : host)}</b>
        {(card || loading) && <span dir="auto">{card?.description || host}</span>}
        {mode !== 'attach' && <small>× {action}</small>}
      </div>
      <button
        type="button"
        class="icon-btn"
        data-track="dismiss link preview"
        aria-label={mode === 'attach' ? 'Remove link preview' : action}
        title={action}
        onPointerDown={(e) => e.preventDefault()}
        onClick={dismiss}
      >
        <Icon name="x" size={17} />
      </button>
    </div>
  );
}
