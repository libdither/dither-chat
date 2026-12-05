/**
 * Shared themed confirmation and text-prompt modals (confirm.ts), mounted once in App.tsx.
 * Built on `<Modal>` so desktop Escape, mobile bottom-sheet drag-to-dismiss and history layers work automatically.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { activeDialog, settleDialog, type ConfirmOptions, type PromptOptions } from '../confirm.ts';
import { Modal } from './bits.tsx';

function paragraphs(text?: string) {
  if (!text) return null;
  return text.split(/\n{2,}/).map((p) => <p class="confirm-body">{p}</p>);
}

function ConfirmDialog({ opts, onDone }: { opts: ConfirmOptions; onDone: (ok: boolean) => void }) {
  const primary = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Focus Cancel on destructive dialogs so an accidental Enter never confirms a permanent delete.
    (opts.danger ? cancel.current : primary.current)?.focus();
  }, [opts]);
  return (
    <Modal title={opts.title} onClose={() => onDone(false)}>
      <div class="confirm-dialog">
        {paragraphs(opts.body)}
        {opts.quote && (
          <blockquote class="confirm-quote">
            {opts.quote.author && <b class="confirm-quote-author">{opts.quote.author}</b>}
            <span class="confirm-quote-text">{opts.quote.text}</span>
          </blockquote>
        )}
        <div class="modal-actions">
          <button ref={cancel} type="button" class="btn ghost" onClick={() => onDone(false)}>
            {opts.cancelLabel ?? 'Cancel'}
          </button>
          <button ref={primary} type="button" class={`btn ${opts.danger ? 'danger' : 'primary'}`} onClick={() => onDone(true)}>
            {opts.confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function PromptDialog({ opts, onDone }: { opts: PromptOptions; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(opts.initial ?? '');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setValue(opts.initial ?? '');
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  }, [opts]);
  const blocked = opts.requireMatch !== undefined && value.trim() !== opts.requireMatch.trim();
  return (
    <Modal title={opts.title} onClose={() => onDone(null)}>
      <form
        class="confirm-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (!blocked) onDone(value);
        }}
      >
        {paragraphs(opts.body)}
        <input
          ref={input}
          class="input confirm-input"
          value={value}
          placeholder={opts.placeholder}
          aria-label={opts.placeholder ?? opts.title}
          onInput={(e) => setValue((e.currentTarget as HTMLInputElement).value)}
        />
        <div class="modal-actions">
          <button type="button" class="btn ghost" onClick={() => onDone(null)}>
            {opts.cancelLabel ?? 'Cancel'}
          </button>
          <button type="submit" class={`btn ${opts.danger ? 'danger' : 'primary'}`} disabled={blocked}>
            {opts.confirmLabel ?? 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Mounted in App.tsx: shows whichever confirmation or prompt dialog is active. */
export function ConfirmLayer() {
  const req = activeDialog.value;
  if (!req) return null;
  if (req.kind === 'confirm') return <ConfirmDialog opts={req} onDone={(ok) => settleDialog(ok)} />;
  return <PromptDialog opts={req} onDone={(v) => settleDialog(v)} />;
}
