import type { DraftLinkPreview } from '../extra.ts';
import { endpoint } from './contract.ts';
import { id } from './shared.ts';

export const linkPreview = /* @__PURE__ */ endpoint<DraftLinkPreview | null, { accountId: string; url: string }>()('POST', `/api/conversations/${id}/link-preview`, {
  body: ({ accountId, url }) => typeof accountId === 'string' && accountId && typeof url === 'string' && url.length <= 20_000
    ? { ok: true, value: { accountId, url } } : { ok: false, error: 'Expected a sender and a link' },
});
