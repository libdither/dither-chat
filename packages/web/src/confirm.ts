/**
 * Imperative in-app confirmation and text-prompt dialogs (ui/Confirm.tsx, lazy-loaded via ConfirmLazy.tsx),
 * replacing blocking browser `window.confirm()` and `window.prompt()` calls with themed modals.
 * Queued FIFO so sequential prompts never drop each other.
 */
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';

interface ConfirmQuote {
  /** Sender or context label shown above the snippet. */
  author?: string;
  /** Preview text shown inside the dialog. */
  text: string;
}

export interface ConfirmOptions {
  title: string;
  body?: string;
  /** Optional message preview snippet (e.g. when deleting a message). */
  quote?: ConfirmQuote;
  /** Specific verb for the confirm button (e.g. "Delete message", "Remove account"). */
  confirmLabel: string;
  /** Label for the cancel button (defaults to "Cancel"). */
  cancelLabel?: string;
  /** Styles the confirm button as `.btn.danger` instead of `.btn.primary`. */
  danger?: boolean;
}

export interface PromptOptions {
  title: string;
  body?: string;
  /** Initial input value. */
  initial?: string;
  placeholder?: string;
  /** Label for the submit button (defaults to "Save"). */
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** When set, submit is enabled only once the trimmed input matches this exact string. */
  requireMatch?: string;
}

type DialogRequest =
  | ({ kind: 'confirm' } & ConfirmOptions & { resolve: (ok: boolean) => void })
  | ({ kind: 'prompt' } & PromptOptions & { resolve: (value: string | null) => void });

const queue: DialogRequest[] = [];
export const activeDialog = signal<DialogRequest | null>(null);

/** Registered by model.ts (`plainBody`) so state.ts can format delete previews without a module cycle. */
export const plainMessageBody: { of?: (body: string, network: P.Network) => string } = {};

function enqueue(req: DialogRequest) {
  if (!activeDialog.value) activeDialog.value = req;
  else queue.push(req);
}

/** Resolves the active dialog and opens the next queued one, if any. */
export function settleDialog(result: boolean | string | null) {
  const cur = activeDialog.value;
  if (!cur) return;
  activeDialog.value = queue.shift() ?? null;
  if (cur.kind === 'confirm') cur.resolve(Boolean(result));
  else cur.resolve(typeof result === 'string' ? result : null);
}

/** Opens a themed confirmation modal and resolves to `true` if confirmed, `false` if cancelled. */
export function askConfirm(opts: ConfirmOptions, life?: AbortSignal): Promise<boolean> {
  if (life?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const request: DialogRequest = {
      kind: 'confirm', ...opts,
      resolve(ok) {
        life?.removeEventListener('abort', cancel);
        resolve(ok);
      },
    };
    function cancel() {
      if (activeDialog.peek() === request) return settleDialog(false);
      const index = queue.indexOf(request);
      if (index < 0) return;
      queue.splice(index, 1);
      resolve(false);
    }
    life?.addEventListener('abort', cancel, { once: true });
    enqueue(request);
  });
}

/** Opens a themed text-prompt modal and resolves to the entered string, or `null` if cancelled. */
export function askPrompt(opts: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => enqueue({ kind: 'prompt', ...opts, resolve }));
}

/** Extracts a short preview snippet of a message for confirmation modals. */
export function messagePreview(
  m: P.MessageView,
  author?: string,
  plain: ((body: string, network: P.Network) => string) | undefined = plainMessageBody.of,
): ConfirmQuote | undefined {
  const source = plain
    ? plain(m.body, m.network)
    : m.body.replace(/```[\s\S]*?```/g, '[code]').replace(/\|\|[\s\S]*?\|\|/g, '[spoiler]').replace(/\*\*|__|~~|[*`]/g, '');
  const raw = source.replace(/\s+/g, ' ').trim();
  const text = raw
    ? raw.length > 220
      ? `${raw.slice(0, 219).trimEnd()}…`
      : raw
    : m.poll
      ? `Poll: ${m.poll.question}`
      : m.attachments.length === 1
        ? m.attachments[0]!.name || 'Attachment'
        : m.attachments.length > 1
          ? `${m.attachments.length} attachments`
          : '';
  return text ? { ...(author ? { author } : {}), text } : undefined;
}

/** Confirmation dialog options for deleting one of your own messages, accounting for local-only networks. */
export function deleteMessageOptions(
  m: P.MessageView,
  plain: ((body: string, network: P.Network) => string) | undefined = plainMessageBody.of,
): ConfirmOptions {
  const quote = messagePreview(m, undefined, plain);
  if (m.network === 'gmessages') {
    return {
      title: 'Delete from your phone?',
      body: 'Google Messages has no unsend: this only removes the message from your phone and dither-chat. The other person keeps their copy.',
      quote,
      confirmLabel: 'Delete from phone',
      danger: true,
    };
  }
  return {
    title: 'Delete message?',
    body: 'Delete this message for everyone? This goes to the network and cannot be undone.',
    quote,
    confirmLabel: 'Delete message',
    danger: true,
  };
}
