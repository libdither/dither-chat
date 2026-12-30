import { endpoint } from './contract.ts';
import { id } from './shared.ts';

/** Reorder only the keys the picker already offers. */
export const reactionOrder = /* @__PURE__ */ endpoint<string[], { keys: string[] }>()('POST', `/api/messages/${id}/reaction-order`, {
  body: ({ keys }) => Array.isArray(keys) && keys.length <= 20 && keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 64)
    ? { ok: true, value: { keys } } : { ok: false, error: 'Invalid reaction list' },
});
