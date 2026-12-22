import { effect, type Signal, useSignal } from '@preact/signals';
import { createContext, type ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useMemo, useRef } from 'preact/hooks';
import { DropDepth } from '../../scrollStream.ts';
import { Icon } from '../icons.tsx';

interface PaneDropController {
  set: (fn: ((files: File[]) => void) | null) => void;
}

const PaneDropContext = createContext<PaneDropController | null>(null);

function hasDraggedFiles(e: DragEvent): boolean {
  return !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
}

function PaneDropOverlay({ dropping }: { dropping: Signal<boolean> }) {
  if (!dropping.value) return null;
  return (
    <div class="pane-drop" aria-hidden="true">
      <div class="pane-drop-card">
        <Icon name="paperclip" size={24} />
        <span>Drop files to attach</span>
      </div>
    </div>
  );
}

/**
 * Chat pane wrapper that accepts dragged files anywhere over the timeline or composer without
 * child-boundary dragleave flicker. Active only when a mounted Composer allows attaching files.
 */
export function DropPane({ class: cls, children }: { class?: string; children: ComponentChildren }) {
  const handler = useRef<((files: File[]) => void) | null>(null);
  const depth = useRef(new DropDepth());
  const dropping = useSignal(false);
  const clear = useCallback(() => {
    depth.current.reset();
    if (dropping.peek()) dropping.value = false;
  }, []);
  const ctrl = useMemo<PaneDropController>(
    () => ({
      set(fn) {
        handler.current = fn;
        if (!fn) clear();
      },
    }),
    [clear],
  );
  // OS file drags never fire `dragend` on drop targets: clear any stale overlay on blur, drop, or next pointer move.
  useEffect(
    () =>
      effect(() => {
        if (!dropping.value) return;
        window.addEventListener('blur', clear);
        window.addEventListener('drop', clear);
        window.addEventListener('pointermove', clear, { passive: true });
        return () => {
          window.removeEventListener('blur', clear);
          window.removeEventListener('drop', clear);
          window.removeEventListener('pointermove', clear);
        };
      }),
    [clear],
  );
  const onDragEnter = (e: DragEvent) => {
    if (!handler.current || !hasDraggedFiles(e)) return;
    e.preventDefault();
    if (depth.current.enter(true) && !dropping.peek()) dropping.value = true;
  };
  const onDragOver = (e: DragEvent) => {
    if (!handler.current || !hasDraggedFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!dropping.peek()) {
      depth.current.depth = Math.max(1, depth.current.depth);
      dropping.value = true;
    }
  };
  const onDragLeave = (e: DragEvent) => {
    const inside = !!e.relatedTarget && (e.currentTarget as Element).contains(e.relatedTarget as Node);
    if (!depth.current.leave(inside) && dropping.peek()) dropping.value = false;
  };
  const onDrop = (e: DragEvent) => {
    clear();
    const fn = handler.current;
    if (!fn || !hasDraggedFiles(e) || e.defaultPrevented) return;
    e.preventDefault();
    const list = [...(e.dataTransfer?.files ?? [])];
    if (list.length) fn(list);
  };
  return (
    <PaneDropContext.Provider value={ctrl}>
      <section
        class={`pane${cls ? ` ${cls}` : ''}`}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDragEnd={clear}
        onDrop={onDrop}
      >
        {children}
        <PaneDropOverlay dropping={dropping} />
      </section>
    </PaneDropContext.Provider>
  );
}

export function usePaneDrop(attaching: boolean, addFiles: (list: File[]) => Promise<unknown>) {
  const paneDrop = useContext(PaneDropContext);
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(() => {
    if (!paneDrop) return;
    paneDrop.set(attaching ? (list) => void addFilesRef.current(list) : null);
    return () => paneDrop.set(null);
  }, [paneDrop, attaching]);
}
