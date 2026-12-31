import { http, type AccountView, type linkPreviewMode } from '@dither-chat/protocol';
import { useMemo, useRef, useState } from 'preact/hooks';
import { useOverlay } from '../../phone.ts';
import { callEndpoint } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { useResource } from '../lifetime.ts';

function readCard({ id, accountId, url }: { id: string; accountId: string; url: string }, signal: AbortSignal) {
  return callEndpoint(http.linkPreview, { params: { id }, body: { accountId, url }, signal });
}

function PreviewPicture({ src }: { src: string }) {
  const [expanded, setExpanded] = useState(false);
  useOverlay(() => setExpanded(false), undefined, expanded);
  return (
    <button
      type="button"
      class="preview-picture"
      aria-label={expanded ? 'Shrink preview image' : 'Expand preview image'}
      aria-expanded={expanded}
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => setExpanded(!expanded)}
    >
      <img src={src} alt="" />
      {expanded && <Icon name="shrink" size={17} />}
    </button>
  );
}

/** Hide can cancel a pending lookup. An already loaded card stays ready for Show in this draft. */
export function useLinkPreview(id: string, sender: AccountView | undefined, mode: ReturnType<typeof linkPreviewMode>, url: string | null, hidden: boolean, toggle: () => void) {
  const accountId = sender?.id;
  const request = useMemo(() => accountId && url ? { id, accountId, url } : null, [id, accountId, url]);
  const kept = useRef<typeof request>(null);
  const result = useResource(hidden && kept.current !== request ? null : request, readCard, { delayMs: 350 });
  if (!request || !url) return null;
  const card = result?.tag === 'ready' ? result.data : null;
  const loading = result?.tag === 'loading';
  // A site may serve different metadata to Discord or Telegram. Keep the removal control even without a card.
  if (!hidden && !card && !loading && mode !== 'remove') return null;
  const action = mode === 'local' ? 'Hide draft preview only'
    : mode === 'remove' ? sender?.network === 'telegram' ? 'Remove preview by editing after send' : 'Remove all embeds after sending'
    : 'Send without a link preview';
  const host = new URL(url).hostname;
  return (
    <div class={`composer-reply composer-preview${hidden ? ' collapsed' : ''}`}>
      {hidden ? <Icon name="eyeOff" size={17} /> : card?.thumbnail ? <PreviewPicture src={card.thumbnail} /> : <Icon name="link" size={17} />}
      <div role="status">
        {hidden ? (mode === 'local' ? 'Hidden in draft only' : 'Preview hidden') : (
          <>
            <b dir="auto">{card?.title ?? (loading ? 'Loading link preview…' : host)}</b>
            {(card || loading) && <span dir="auto">{card?.thumbnail ? host : card?.description || host}</span>}
            {mode !== 'attach' && <small>{action}</small>}
          </>
        )}
      </div>
      <button
        type="button"
        class="preview-toggle"
        data-track={hidden ? 'show link preview' : 'dismiss link preview'}
        aria-label={hidden ? 'Show link preview' : 'Hide link preview'}
        title={hidden ? 'Show link preview' : action}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          kept.current = card ? request : null;
          toggle();
        }}
      >
        <Icon name={hidden ? 'eye' : 'eyeOff'} size={17} />
        {hidden ? 'Show' : 'Hide'}
      </button>
    </div>
  );
}
