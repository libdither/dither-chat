/**
 * Shared themed confirmation and text-prompt modals (confirm.ts), lazy-loaded via ConfirmLazy.tsx.
 * Joins the unified LIFO overlay stack via `useOverlay` so Escape, backdrop click, and phone sheet drag
 * dismiss strictly the topmost dialog without pushing a browser history entry.
 */
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import { activeDialog, settleDialog, type ConfirmOptions, type PromptOptions } from '../confirm.ts';
import { phone, slideAway, useOverlay, useSheetDrag } from '../phone.ts';
import { Icon } from './icons.tsx';
import './Confirm.css';

function paragraphs(text?: string) {
  if (!text) return null;
  return text.split(/\n{2,}/).map((p) => <p class="confirm-body">{p}</p>);
}

function ConfirmShell({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const dismiss = () => (phone.value ? slideAway(box.current, () => close.current()) : close.current());
  useOverlay(dismiss, box);
  useSheetDrag(box, () => close.current(), phone.value);
  return createPortal(
    <div class="modal-backdrop confirm-backdrop" data-overlay="" onClick={(e) => e.target === e.currentTarget && dismiss()}>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title" ref={box}>
        <div class="sheet-grip" aria-hidden="true" />
        <header class="modal-head">
          <h2 id="confirm-modal-title">{title}</h2>
          <button type="button" class="icon-btn" onClick={dismiss} aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="modal-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

function ConfirmDialog({ opts, onDone }: { opts: ConfirmOptions; onDone: (ok: boolean) => void }) {
  const primary = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Focus Cancel on destructive dialogs so an accidental Enter never confirms a permanent delete.
    (opts.danger ? cancel.current : primary.current)?.focus();
  }, [opts]);
  return (
    <ConfirmShell title={opts.title} onClose={() => onDone(false)}>
      <div class="confirm-dialog">
        {paragraphs(opts.body)}
        {opts.quote && (
          <blockquote class="confirm-quote">
            {opts.quote.author && <b class="confirm-quote-author">{opts.quote.author}</b>}
            <span class="confirm-quote-text">{opts.quote.text}</span>
          </blockquote>
        )}
        <div class="confirm-actions">
          <button ref={cancel} type="button" class="btn ghost" onClick={() => onDone(false)}>
            {opts.cancelLabel ?? 'Cancel'}
          </button>
          <button ref={primary} type="button" class={`btn ${opts.danger ? 'danger' : 'primary'}`} onClick={() => onDone(true)}>
            {opts.confirmLabel}
          </button>
        </div>
      </div>
    </ConfirmShell>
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
    <ConfirmShell title={opts.title} onClose={() => onDone(null)}>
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
        <div class="confirm-actions">
          <button type="button" class="btn ghost" onClick={() => onDone(null)}>
            {opts.cancelLabel ?? 'Cancel'}
          </button>
          <button type="submit" class={`btn ${opts.danger ? 'danger' : 'primary'}`} disabled={blocked}>
            {opts.confirmLabel ?? 'Save'}
          </button>
        </div>
      </form>
    </ConfirmShell>
  );
}

/** Mounted lazily via ConfirmLazy.tsx: shows whichever confirmation or prompt dialog is active. */
export function ConfirmLayer() {
  const req = activeDialog.value;
  if (!req) return null;
  if (req.kind === 'confirm') return <ConfirmDialog opts={req} onDone={(ok) => settleDialog(ok)} />;
  return <PromptDialog opts={req} onDone={(v) => settleDialog(v)} />;
}
