import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { lockAxis, velocity } from '../gesture.ts';
import { reducedMotion } from '../phone.ts';
import { go, route } from '../state.ts';
import { dismissToast, pauseToast, resumeToast, toasts, type Toast } from '../toasts.ts';
import { Avatar } from './bits.tsx';
import { Icon } from './icons.tsx';

/** On a phone a toast is flicked away, sideways or up, the way a system notification is. */
function useFlick(id: number) {
  const g = useRef<{ x: number; y: number; axis: 'x' | 'y' | null; samples: { x: number; t: number }[] } | null>(null);
  const moved = useRef(false);
  const el = (e: Event) => e.currentTarget as HTMLElement;
  return {
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      pauseToast(id, 'touch');
      g.current = { x: t.clientX, y: t.clientY, axis: null, samples: [{ x: t.clientX, t: performance.now() }] };
      moved.current = false;
    },
    onTouchMove: (e: TouchEvent) => {
      const s = g.current;
      if (!s) return;
      const t = e.touches[0];
      const dx = t.clientX - s.x;
      const dy = t.clientY - s.y;
      s.axis ??= lockAxis(dx, dy, 6);
      if (!s.axis) return;
      moved.current = true;
      if (e.cancelable) e.preventDefault();
      s.samples.push({ x: s.axis === 'x' ? t.clientX : t.clientY, t: performance.now() });
      if (s.samples.length > 5) s.samples.shift();
      const box = el(e);
      box.style.transition = 'none';
      box.style.transform = s.axis === 'x' ? `translateX(${dx}px)` : `translateY(${Math.min(0, dy)}px)`;
      box.style.opacity = String(1 - Math.min(1, Math.abs(s.axis === 'x' ? dx : Math.min(0, dy)) / 200));
    },
    onTouchEnd: (e: TouchEvent) => {
      const s = g.current;
      g.current = null;
      if (!s?.axis) {
        resumeToast(id, 'touch');
        return;
      }
      const box = el(e);
      const last = s.samples[s.samples.length - 1].x - (s.axis === 'x' ? s.x : s.y);
      const v = velocity(s.samples);
      const ms = reducedMotion() ? 0 : 160;
      box.style.transition = `transform ${ms}ms, opacity ${ms}ms`;
      if (Math.abs(last) > 80 || Math.abs(v) > 0.5) {
        pauseToast(id, 'leaving');
        box.style.transform = s.axis === 'x' ? `translateX(${Math.sign(last || v) * 420}px)` : 'translateY(-160px)';
        box.style.opacity = '0';
        setTimeout(() => dismissToast(id), ms);
      } else {
        box.style.transform = '';
        box.style.opacity = '';
        resumeToast(id, 'touch');
      }
    },
    onTouchCancel: (e: TouchEvent) => {
      g.current = null;
      const box = el(e);
      box.style.transition = '';
      box.style.transform = '';
      box.style.opacity = '';
      resumeToast(id, 'touch');
    },
    // A flick is not a tap.
    onClickCapture: (e: Event) => moved.current && (e.stopPropagation(), e.preventDefault()),
  };
}

function ToastItem({ t }: { t: Toast }) {
  const flick = useFlick(t.id);
  const openAction =
    !t.actionLabel && t.kind !== 'error'
      ? (t.action ?? (t.conversationId ? () => go({ view: 'inbox', conv: t.conversationId }) : t.kind === 'notify' ? () => go({ view: 'inbox' }) : undefined))
      : undefined;

  const leading =
    t.kind === 'notify' && t.network ? (
      // The sender, with the network it came through, as the system notification shows them.
      <Avatar id={t.conversationId ?? t.title} name={t.title.replace(/ · [^·]+$/, '')} url={t.icon} network={t.network} size={34} />
    ) : (
      <span class="toast-icon" aria-hidden="true">
        <Icon name={t.kind === 'error' ? 'alert' : t.kind === 'notify' ? 'bell' : 'info'} size={16} />
      </span>
    );

  const text = (
    <span class="toast-text">
      <b>{t.title}</b>
      {t.body && <span>{t.body}</span>}
      {t.reasons && t.reasons.length > 0 && <small class="toast-reason">{t.reasons[0]}</small>}
    </span>
  );

  return (
    <div
      role={t.kind === 'error' ? 'alert' : 'status'}
      class={`toast ${t.kind ?? 'info'}`}
      {...flick}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') pauseToast(t.id, 'hover');
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'touch') resumeToast(t.id, 'hover');
      }}
      onFocusIn={() => pauseToast(t.id, 'focus')}
      onFocusOut={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!next || !(e.currentTarget as HTMLElement).contains(next)) resumeToast(t.id, 'focus');
      }}
    >
      {openAction ? (
        <button
          type="button"
          class="toast-main"
          onClick={() => {
            openAction();
            dismissToast(t.id);
          }}
        >
          {leading}
          {text}
        </button>
      ) : (
        <>
          {leading}
          {text}
        </>
      )}
      {t.actionLabel && (
        <button
          type="button"
          class="toast-action"
          onClick={() => {
            t.action?.();
            dismissToast(t.id);
          }}
        >
          {t.actionLabel}
        </button>
      )}
      <button type="button" class="toast-x" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/** The stack's width and its gap to the window's right edge (styles.css `.toasts`). */
const STACK = 380;

/**
 * On a desktop the stack sits at the bottom right, where a chat's composer has its send button: it stands on top of any
 * composer under it instead, and follows it as the box grows. A phone shows toasts at the top (styles.css).
 */
function useClearOfComposer(on: boolean, at: unknown): number {
  const [lift, setLift] = useState(0);
  useLayoutEffect(() => {
    if (!on) return;
    const under = () => [...document.querySelectorAll<HTMLElement>('.composer, .frz-bar')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.right > innerWidth - STACK && r.left < innerWidth;
    });
    const measure = () => setLift(Math.max(0, ...under().map((el) => innerHeight - el.getBoundingClientRect().top)));
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(measure);
    for (const el of under()) ro.observe(el);
    addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      removeEventListener('resize', measure);
    };
  }, [on, at]);
  return lift;
}

export function Toasts() {
  const list = toasts.value;
  const lift = useClearOfComposer(list.length > 0, route.value);
  return (
    <div class="toasts" data-overlay="passive" aria-live="polite" aria-atomic="false" style={lift ? { '--toast-lift': `${lift}px` } : undefined}>
      {list.map((t) => (
        <ToastItem key={t.id} t={t} />
      ))}
    </div>
  );
}
