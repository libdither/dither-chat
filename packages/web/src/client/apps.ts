import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import type { ClientStore } from './store.ts';

/** Words for an interaction's state, as a status line shows them. */
export function stateWords(v: P.InteractionView): string {
  switch (v.state) {
    case 'sending':
      return 'Sending…';
    case 'answered':
      return 'The bot answered';
    case 'modal':
      return 'The bot opened a form';
    case 'timedOut':
      return 'No answer came back';
    case 'failed':
      return v.error && v.error !== 'This interaction failed' ? `This interaction failed: ${v.error}` : 'This interaction failed';
  }
}

export function createAppEvents({ eventHooks }: Pick<ClientStore, 'eventHooks'>) {
  /** Outcomes heard, by nonce, newest last. */
  const interactions = signal<Map<string, P.InteractionView>>(new Map());
  /** Forms bots opened in answer, oldest first: the dialog shows the first. */
  const forms = signal<P.AppModalView[]>([]);

  const KEEP = 200;

  function heard(v: P.InteractionView) {
    const next = new Map(interactions.value);
    next.delete(v.nonce);
    next.set(v.nonce, v);
    while (next.size > KEEP) next.delete(next.keys().next().value!);
    interactions.value = next;
  }

  eventHooks.add((ev) => {
    if (ev.t === 'interaction') heard(ev.interaction);
    else if (ev.t === 'appModal') {
      if (!forms.value.some((f) => f.id === ev.modal.id && f.accountId === ev.modal.accountId)) forms.value = [...forms.value, ev.modal];
    }
  });

  function closeForm(f: P.AppModalView) {
    forms.value = forms.value.filter((x) => !(x.id === f.id && x.accountId === f.accountId));
  }

  // ------------------------------------------------------------ the composer's slash commands

  /**
   * While a command is picked in a conversation's composer, the picker claims its send: the composer asks here first,
   * and a claimed send runs the command instead of sending the text.
   */
  const claims = new Map<string, () => boolean>();
  function claimSends(convId: string, fn: (() => boolean) | null) {
    if (fn) claims.set(convId, fn);
    else claims.delete(convId);
  }
  /** The composer's send: true when a picked command took it. */
  function claimSend(convId: string): boolean {
    return claims.get(convId)?.() ?? false;
  }

  return { interactions, forms, heard, closeForm, claimSend, claimSends };
}
