/**
 * Private note editor for a person's profile (ui/Profile.tsx): keeps local draft state with debounced auto-save so
 * incoming `rev` ticks never overwrite typing, flushes unsaved edits for the previous target before switching targets,
 * guards stale in-flight commits across target switches, and saves in the background on unmount without navigating.
 */
import { http } from '@dither-chat/protocol';
import { endpointClient } from '../api.ts';
import { useEffect, useRef, useState } from 'preact/hooks';

export interface SaveNoteOptions {
  /** True when flushing on target switch or unmount: persist quietly without navigating or mutating view state. */
  background?: boolean;
}

interface ProfileNoteProps {
  targetKey: string;
  saved: string;
  onSave: (note: string, opts?: SaveNoteOptions) => Promise<boolean>;
  debounceMs?: number;
}

/**
 * Persists a profile note for a captured person or identity target.
 * Never calls `onPromoted` (or navigates) during background saves or when the caller has already navigated away.
 */
export async function saveProfileNote(
  target: { personId?: string; identityId?: string },
  note: string,
  deps: {
    api: <T = unknown>(path: string, opts?: { method?: string; body?: unknown }) => Promise<T>;
    onSaved?: (note: string) => void;
    onPromoted?: (personId: string, identityId: string) => void;
    onError?: (e: unknown) => void;
  },
  opts?: SaveNoteOptions,
): Promise<boolean> {
  try {
    const call = endpointClient(deps.api);
    let pid = target.personId;
    const promotedFrom = !pid ? target.identityId : undefined;
    if (!pid) {
      if (!promotedFrom) return false;
      const r = await call(http.ensurePerson, { params: { id: promotedFrom }, body: {} });
      pid = r.personId;
    }
    await call(http.editPerson, { params: { id: pid }, body: { note } });
    if (!opts?.background) {
      deps.onSaved?.(note);
      if (promotedFrom) deps.onPromoted?.(pid, promotedFrom);
    }
    return true;
  } catch (e) {
    deps.onError?.(e);
    return false;
  }
}

export function ProfileNote({ targetKey, saved, onSave, debounceMs = 600 }: ProfileNoteProps) {
  const [draft, setDraft] = useState(saved);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const active = useRef({
    key: targetKey,
    draft: saved,
    lastSaved: saved,
    inFlightText: null as string | null,
    failedText: null as string | null,
    onSave,
    gen: 0,
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  // Keep the old target's save handler intact until the target-switch cleanup flushes it.
  if (active.current.key === targetKey) {
    active.current.onSave = onSave;
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const commit = async (text: string) => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const cur = active.current;
    if (cur.key !== targetKey) return;
    if (text === cur.lastSaved) return;
    if (cur.inFlightText === text) return;
    const commitKey = cur.key;
    const commitGen = ++cur.gen;
    cur.inFlightText = text;
    cur.failedText = null;
    setStatus('saving');
    let ok = false;
    try {
      ok = await cur.onSave(text, { background: false });
    } catch {
      ok = false;
    }
    // Ignore stale in-flight resolutions/errors after unmount, target switch, or a newer commit.
    if (!mounted.current || active.current.key !== commitKey || active.current.gen !== commitGen) return;
    active.current.inFlightText = null;
    if (ok) {
      active.current.lastSaved = text;
      active.current.failedText = null;
      if (active.current.draft === text) {
        setStatus('saved');
        if (hideTimer.current) clearTimeout(hideTimer.current);
        hideTimer.current = setTimeout(() => {
          if (mounted.current && active.current.key === commitKey && active.current.gen === commitGen) {
            setStatus((s) => (s === 'saved' ? 'idle' : s));
          }
        }, 2000);
      } else {
        setStatus('idle');
      }
    } else {
      active.current.failedText = text;
      setStatus('error');
    }
  };

  useEffect(() => {
    if (active.current.key !== targetKey) {
      active.current = {
        key: targetKey,
        draft: saved,
        lastSaved: saved,
        inFlightText: null,
        failedText: null,
        onSave,
        gen: active.current.gen + 1,
      };
      setDraft(saved);
      setStatus('idle');
    }
    return () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (hideTimer.current) {
        clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
      const prev = active.current;
      // Invalidate any in-flight commit for this target before switching or unmounting.
      prev.gen++;
      if (prev.draft !== prev.lastSaved && prev.draft !== prev.inFlightText && prev.draft !== prev.failedText) {
        const text = prev.draft;
        const savePrev = prev.onSave;
        prev.lastSaved = text;
        prev.inFlightText = null;
        void Promise.resolve(savePrev(text, { background: true })).catch(() => {});
      }
    };
  }, [targetKey]);

  useEffect(() => {
    if (active.current.key !== targetKey) return;
    if (active.current.draft === active.current.lastSaved && saved !== active.current.lastSaved) {
      active.current.lastSaved = saved;
      active.current.draft = saved;
      setDraft(saved);
    }
  }, [saved, targetKey]);

  const shownDraft = active.current.key === targetKey ? draft : saved;
  const shownStatus = active.current.key === targetKey ? status : 'idle';

  return (
    <div class="pf-note-box">
      <textarea
        class="input pf-note"
        rows={2}
        placeholder="A note only you see"
        value={shownDraft}
        onInput={(e) => {
          const v = (e.target as HTMLTextAreaElement).value;
          active.current.draft = v;
          active.current.failedText = null;
          setDraft(v);
          setStatus('idle');
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => void commit(v), debounceMs);
        }}
        onBlur={() => void commit(active.current.draft)}
      />
      {shownStatus !== 'idle' && (
        <span class={`pf-note-status ${shownStatus}`} role="status" aria-live="polite">
          {shownStatus === 'saving' ? 'Saving…' : shownStatus === 'saved' ? 'Saved' : 'Could not save'}
        </span>
      )}
    </div>
  );
}
