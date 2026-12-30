import './ChatTimeline.css';
import { useSignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { http, NETWORK_META, REACTION_RULES } from '@dither-chat/protocol';
import { emojiNow, loadEmoji, searchEmoji, SKIN_TONES, skinOf } from '../emoji.ts';
import { customMarkup } from '../emojiComplete.ts';
import { gridShape, gridWindow, rowsOf, type GridShape, type Run } from '../emojiGrid.ts';
import { authorName, faceOf } from '../model.ts';
import { clearReactions, modOf } from '../moderate.ts';
import { addLook, hasMine, keyText, knownReactionContext, pickerFor, quickReactions, recommendationKeys, reactedAt, reactionContext, reactionScope, reactionTip, reactorsFor, replacing, toggleReaction, whenText, whenTitle, type Picked } from '../reactions.ts';
import { absorbIdentities, accountsRev, api, callEndpoint, connected, db, identitiesRev, isSelfIdentity, pref, reactionScopeRev, setPrefs } from '../state.ts';
import { applyUpdate, updateReady } from '../pwa.ts';
import { coarsePointer, phone, useLayer } from '../phone.ts';
import { historyOnMenu, openHistory } from '../messageHistory.ts';
import { Avatar } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Sheet } from './Sheet.tsx';
import { useLongPress } from './longpress.ts';
import { Loading } from './Loader.tsx';
import { tipProps } from './Tooltip.tsx';
import './Reactions.css';

/** A reaction's face: an image for custom emoji, else its text. */
export function Glyph({ k, emoji, size = 18 }: { k: string; emoji?: P.CustomEmojiView; size?: number }) {
  if (emoji?.url) return <img class="emoji-img" src={emoji.url} alt={`:${emoji.name}:`} title={`:${emoji.name}:`} style={{ width: `${size}px`, height: `${size}px` }} loading="lazy" />;
  const custom = k.match(/^(.+):\d+$/) ?? (k.startsWith('mxc://') ? [k, 'emoji'] : null);
  return <span class="emoji-text">{custom ? `:${custom[1]}:` : k}</span>;
}


// ------------------------------------------------------------------ pills

function Pill({ m, r }: { m: P.MessageView; r: P.ReactionView }) {
  identitiesRev.value;
  accountsRev.value; // who reacted, by name, and which of them is you
  const mine = hasMine(r);
  const ref = useRef<HTMLButtonElement>(null);
  // A right-click or a long press opens the message's reactions, from the start, with a way to all of its history.
  // Who reacted, with the people the network names only when asked, is View Reactions in the message's menu.
  const press = useLongPress(() => openHistory(m, 'reactions', phone.value ? undefined : ref.current?.getBoundingClientRect()));
  const superStyle = r.style === 'super' ? { '--r1': r.colors?.[0] ?? '#ff7ad9', '--r2': r.colors?.[1] ?? r.colors?.[0] ?? '#7c5cff' } : undefined;
  return (
    <button
      ref={ref}
      class={`reaction ${mine ? 'mine' : ''} ${r.style === 'super' ? 'super' : ''}`}
      style={superStyle as any}
      {...pillTip(m, r, mine)}
      aria-pressed={mine}
      onClick={() => {
        const el = ref.current;
        if (r.style === 'super' && !mine && el) reactionContext(m.conversationId).then((ctx) => ctx.super?.available && burst(el, r));
        toggleReaction(m, { key: r.key, emoji: r.emoji }, r.style);
      }}
      {...press}
      onContextMenu={historyOnMenu(m, 'reactions')}
    >
      {r.style === 'super' && <Icon name="zap" size={10} class="reaction-zap" />}
      <Glyph k={r.key} emoji={r.emoji} />
      <span class="reaction-n">{compact(r.count)}</span>
    </button>
  );
}

/**
 * A pill's tooltip, shown at once above it (Tooltip.tsx): who reacted, when where known (docs/reactions.md "When"),
 * then what a click would do that is not obvious.
 */
function pillTip(m: P.MessageView, r: P.ReactionView, mine: boolean) {
  const { text, lines } = reactionTip(r, authorName);
  const swap = !mine ? replacing(m) : undefined;
  const sub = [...lines, ...(r.style === 'super' ? ['Super reaction'] : []), ...(swap ? [`Joining replaces your ${keyText(swap)}`] : [])];
  return tipProps(text, sub.join('\n'), 'top');
}

const compact = (n: number) => (n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${Math.round(n / 1000)}k`);

export function ReactionBar({ m }: { m: P.MessageView }) {
  reactionScopeRev(m.conversationId).value; // what the account here may react with (reactionScope)
  if (!m.reactions.length) return null;
  return (
    <div class="reactions">
      {m.reactions.map((r) => (
        <Pill key={`${r.style}|${r.key}`} m={m} r={r} />
      ))}
      {reactionScope(m.conversationId) === 'all' && <AddButton m={m} class="reaction add" />}
    </div>
  );
}

/** Step between quick-reaction buttons in `.msg-actions`: 28px `.icon-btn.small` + 1px gap. */
const QUICK_STEP = 29;
/** Pointer travel (px) before a press on an exclusive quick-react row turns into a drag. */
const QUICK_DRAG_PX = 4;

/**
 * The row that appears over a message on hover: four quick reactions, then the picker.
 * On networks that keep one reaction per person (`REACTION_RULES[network].exclusive`), the four quick
 * reactions sit over a sliding selection thumb that animates on click-to-change and can be dragged across slots.
 */
export function HoverReactions({ m }: { m: P.MessageView }) {
  const [pinned, setPinned] = useState<string[] | null>(null);
  const [drag, setDrag] = useState<{ x: number; target: number } | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const st = useRef<{
    suppressClick: boolean;
    clearClick: ReturnType<typeof setTimeout> | null;
    unpinTimer: ReturnType<typeof setTimeout> | null;
    cleanupDrag: (() => void) | null;
    dragging: boolean;
    prevActive: number;
    prevKey: string | undefined;
    lastIdx: number;
    slide: boolean;
    fromDrag: boolean;
    init: boolean;
    net: P.Network;
  }>({
    suppressClick: false,
    clearClick: null,
    unpinTimer: null,
    cleanupDrag: null,
    dragging: false,
    prevActive: -1,
    prevKey: undefined,
    lastIdx: 0,
    slide: false,
    fromDrag: false,
    init: false,
    net: m.network,
  });

  const cancelUnpin = () => {
    if (st.current.unpinTimer) {
      clearTimeout(st.current.unpinTimer);
      st.current.unpinTimer = null;
    }
  };
  const scheduleUnpin = () => {
    cancelUnpin();
    st.current.unpinTimer = setTimeout(() => {
      st.current.unpinTimer = null;
      if (!st.current.dragging && !trackRef.current?.matches(':hover')) setPinned(null);
    }, 260);
  };

  useEffect(
    () => () => {
      st.current.cleanupDrag?.();
      if (st.current.clearClick) clearTimeout(st.current.clearClick);
      cancelUnpin();
    },
    [],
  );

  if (reactionScope(m.conversationId) !== 'all') return null;
  const live = quickReactions(m.network, 4);
  if (!REACTION_RULES[m.network].exclusive) {
    return (
      <>
        {live.map((k, i) => (
          <button key={k} class="icon-btn small emoji" data-key={String(i + 1)} title={`React ${k}`} onClick={() => toggleReaction(m, { key: k })}>
            {k}
          </button>
        ))}
        <AddButton m={m} class="icon-btn small" label="More reactions" dataKey="A" quick={live} />
      </>
    );
  }

  const s = st.current;
  const keys = pinned ?? live;
  const swap = replacing(m);
  const active = swap ? keys.indexOf(swap.key) : -1;

  // Slide only when the reaction itself changed between two slots (or settling after a drag),
  // never when appearing fresh from no selection or when the list reorders after unpinning.
  if (!s.init) {
    s.init = true;
    s.prevActive = active;
    s.prevKey = swap?.key;
    s.lastIdx = active >= 0 ? active : 0;
  } else if (active !== s.prevActive || swap?.key !== s.prevKey) {
    if (s.fromDrag) s.slide = active >= 0;
    else s.slide = s.prevActive >= 0 && active >= 0 && swap?.key !== s.prevKey;
    s.prevActive = active;
    s.prevKey = swap?.key;
  }
  s.fromDrag = false;
  if (active >= 0) s.lastIdx = active;

  if (s.net !== m.network) {
    s.net = m.network;
    if (pinned) setPinned(null);
  }

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-i]');
    const track = trackRef.current;
    if (!btn || !track) return;
    const btns = [...track.querySelectorAll<HTMLButtonElement>('button[data-i]')];
    if (!btns.length) return;

    cancelUnpin();
    const snapshot = pinned ?? live;
    if (!pinned) setPinned(snapshot);

    const tr = track.getBoundingClientRect();
    const rects = btns.map((b) => b.getBoundingClientRect());
    const btnW = rects[0].width;
    const maxX = rects[rects.length - 1].left - tr.left;
    const startIdx = Number(btn.dataset.i);
    const startX = e.clientX;
    const startY = e.clientY;
    const grabOffset = startIdx === active ? e.clientX - rects[startIdx].left : btnW / 2;
    const activeAtStart = active;
    let dragging = false;
    let lastTarget = startIdx;

    const place = (clientX: number) => {
      const x = Math.max(0, Math.min(maxX, clientX - tr.left - grabOffset));
      const center = tr.left + x + btnW / 2;
      let target = 0;
      let best = Infinity;
      for (let i = 0; i < rects.length; i++) {
        const d = Math.abs(center - (rects[i].left + rects[i].width / 2));
        if (d < best) {
          best = d;
          target = i;
        }
      }
      return { x, target };
    };

    const stop = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      if (dragging) {
        try {
          if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId);
        } catch {}
      }
      s.dragging = false;
      s.cleanupDrag = null;
    };

    const finish = (commit: boolean, waitUp = false) => {
      const wasDragging = dragging;
      stop();
      if (!wasDragging) return;
      s.suppressClick = true;
      const clearLater = () => {
        if (s.clearClick) clearTimeout(s.clearClick);
        s.clearClick = setTimeout(() => {
          s.suppressClick = false;
          s.clearClick = null;
        }, 0);
      };
      if (waitUp) window.addEventListener('pointerup', clearLater, { once: true });
      else clearLater();
      s.fromDrag = true;
      s.slide = commit ? true : activeAtStart >= 0;
      if (commit && lastTarget !== activeAtStart && snapshot[lastTarget]) {
        void toggleReaction(m, { key: snapshot[lastTarget] });
      }
      setDrag(null);
      if (!track.matches(':hover')) scheduleUnpin();
    };

    const onMove = (ev: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < QUICK_DRAG_PX) return;
        dragging = true;
        s.dragging = true;
        try {
          track.setPointerCapture(e.pointerId);
        } catch {}
      }
      const next = place(ev.clientX);
      lastTarget = next.target;
      setDrag(next);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false, true);
      }
    };

    s.cleanupDrag?.();
    s.cleanupDrag = stop;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  };

  const thumbShown = drag !== null || active >= 0;
  const thumbX = drag !== null ? drag.x : s.lastIdx * QUICK_STEP;

  return (
    <>
      <div
        ref={trackRef}
        class={`quick-reacts${drag ? ' dragging' : ''}`}
        onPointerEnter={() => {
          cancelUnpin();
          if (!pinned) setPinned(live);
        }}
        onPointerLeave={() => {
          if (!s.dragging && pinned) scheduleUnpin();
        }}
        onPointerDown={onPointerDown}
      >
        <span
          class={`quick-react-thumb${thumbShown ? ' shown' : ''}${!drag && s.slide ? ' slide' : ''}`}
          style={{ '--qr-x': `${thumbX}px` } as any}
          aria-hidden="true"
        />
        {keys.map((k, i) => (
          <button
            key={k}
            data-i={i}
            data-key={String(i + 1)}
            class={`icon-btn small emoji${swap?.key === k ? ' on' : ''}${drag?.target === i ? ' drag-over' : ''}`}
            aria-pressed={swap?.key === k}
            title={!swap ? `React ${k}` : swap.key === k ? `Take back your ${k}` : `Replace your ${keyText(swap)} with ${k}`}
            onClick={() => {
              if (s.suppressClick) {
                s.suppressClick = false;
                return;
              }
              if (!pinned) {
                setPinned(live);
                if (!trackRef.current?.matches(':hover')) scheduleUnpin();
              }
              void toggleReaction(m, { key: k });
            }}
          >
            {k}
          </button>
        ))}
      </div>
      <AddButton m={m} class="icon-btn small" label="More reactions" dataKey="A" quick={keys} />
    </>
  );
}

function AddButton({ m, class: cls, label, dataKey, quick }: { m: P.MessageView; class: string; label?: string; dataKey?: string; quick?: string[] }) {
  const look = addLook(m);
  return (
    <button
      class={`${cls} ${look.icon === 'smileSwap' ? 'swap' : ''}`}
      data-key={dataKey}
      title={look.title}
      aria-label={label ?? look.title}
      // The catalog loads while the pointer is on its way, so the picker opens whole.
      onPointerEnter={() => void loadEmoji().catch(() => {})}
      onClick={(e) => (pickerFor.value = { message: m, anchor: (e.currentTarget as HTMLElement).getBoundingClientRect(), quick: quick ?? quickReactions(m.network, phone.peek() ? 5 : 4) })}
    >
      <Icon name={look.icon} size={15} />
    </button>
  );
}

// ------------------------------------------------------------------ the burst

/** The super reaction effect: the emoji flies out of the pill. Skipped for anyone who asked for less motion. */
function burst(from: Element, r: { key: string; emoji?: P.CustomEmojiView; colors?: string[] }) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = from.getBoundingClientRect();
  const colors = r.colors?.length ? r.colors : ['#ff7ad9', '#7c5cff', '#4ad7ff'];
  for (let i = 0; i < 14; i++) {
    const piece = document.createElement('span');
    piece.className = 'burst-piece';
    const big = i % 3 === 0;
    if (big) {
      if (r.emoji?.url) {
        const img = document.createElement('img');
        img.src = r.emoji.url;
        piece.append(img);
      } else piece.textContent = r.key;
    } else piece.style.background = colors[i % colors.length];
    piece.classList.toggle('dot', !big);
    piece.style.left = `${box.left + box.width / 2}px`;
    piece.style.top = `${box.top + box.height / 2}px`;
    document.body.append(piece);
    const angle = (i / 14) * Math.PI * 2 + Math.random() * 0.4;
    const reach = 40 + Math.random() * 70;
    const anim = piece.animate(
      [
        { transform: 'translate(-50%, -50%) scale(.4)', opacity: 1 },
        { transform: `translate(calc(-50% + ${Math.cos(angle) * reach}px), calc(-50% + ${Math.sin(angle) * reach}px)) scale(1.15)`, opacity: 1, offset: 0.6 },
        { transform: `translate(calc(-50% + ${Math.cos(angle) * reach * 1.15}px), calc(-50% + ${Math.sin(angle) * reach * 1.15 + 18}px)) scale(.8)`, opacity: 0 },
      ],
      { duration: 700 + Math.random() * 250, easing: 'cubic-bezier(.2,.7,.3,1)' },
    );
    anim.onfinish = () => piece.remove();
  }
}

// ------------------------------------------------------------------ the picker

/** One emoji the picker offers. */
interface Item {
  key: string;
  emoji?: P.CustomEmojiView;
  /** :shortcode: */
  name: string;
  /** The source of a custom emoji, a server or a pack. */
  from?: string;
}

interface Section {
  id: string;
  title: string;
  kind: 'here' | 'custom' | 'unicode';
  icon?: string;
  img?: string | null;
  items: Item[];
  pending?: boolean;
}

const CATEGORY_ICON: Record<string, string> = { people: 'smile', nature: 'leaf', foods: 'apple', activity: 'gamepad', places: 'car', objects: 'bulb', symbols: 'heart', flags: 'flag' };

const isCustomKey = (key: string) => /^mxc:|^\S+:\d+$/.test(key);
const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 3);

const FREQUENT_SHOWN = 36;

/** One emoji. `i`, its place among all the picker shows, is how a click or hover over the grid finds it. */
const cell = (it: Item, i: number, mine: Set<string>, key: number) => (
  <button class={`ep-emoji ${mine.has(it.key) ? 'mine' : ''}`} data-i={i} aria-label={it.name} aria-pressed={mine.has(it.key)} key={key}>
    <Glyph k={it.key} emoji={it.emoji} size={32} />
  </button>
);

/**
 * The categories, with only the rows near view drawn (emojiGrid.ts). Every heading is there, and an empty box spans
 * the rows left out, so each category is as tall as it would be whole: the scrollbar, the rail's jumps and the sticky
 * headings can't tell. An emoji keeps its button while it is drawn, so the focus stays on it whatever scrolls by.
 * `look` works out again what is near view: the scroller calls it as it scrolls, in the frame that shows the scroll.
 */
function EmojiGrid({ sections, collapsed, fold, mine, scroller, look, onActive }: { sections: Section[]; collapsed: ReadonlySet<string>; fold: (id: string) => void; mine: Set<string>; scroller: { current: HTMLDivElement | null }; look: { current: () => void }; onActive: (id: string | null) => void }) {
  const [drawn, setDrawn] = useState<{ shape: GridShape; runs: Map<string, Run[]> } | null>(null);
  const sig = useRef('');
  const focus = useRef<{ id: string; item: number } | null>(null);
  const update = () => {
    const el = scroller.current;
    if (!el) return;
    const boxes = [...el.querySelectorAll<HTMLElement>('.ep-section')];
    // Any category's grid will do, they are all as wide; with none open the shape matters to nothing.
    const width = el.querySelector<HTMLElement>('.ep-section > .ep-grid')?.clientWidth || 336;
    const shape = gridShape(width);
    const parts = sections.map((s, i) => ({ head: boxes[i]?.firstElementChild?.getBoundingClientRect().height ?? 0, count: collapsed.has(s.id) ? 0 : s.items.length }));
    const on = focus.current;
    const part = on ? sections.findIndex((s) => s.id === on.id) : -1;
    const { tops, runs } = gridWindow(parts, shape, el.scrollTop, el.clientHeight || 440, on && part >= 0 ? { part, item: on.item } : null);
    onActive(sections[tops.filter((top) => top - 2 <= el.scrollTop).length - 1]?.id ?? null);
    const now = JSON.stringify([shape, sections.map((s, i) => [s.id, runs[i]])]);
    if (now === sig.current) return;
    sig.current = now;
    setDrawn({ shape, runs: new Map(sections.map((s, i) => [s.id, runs[i]])) });
  };
  // Before the frame is shown: when it opens, and when what it holds changes.
  useLayoutEffect(() => {
    look.current = update;
    update();
  }, [sections, collapsed]);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(() => look.current());
    if (scroller.current) ro.observe(scroller.current);
    return () => {
      ro.disconnect();
      look.current = () => {};
    };
  }, []);

  // The same button for the same emoji from one scroll to the next, so only rows coming and going are any work.
  const made = useMemo(() => new Map<number, ReturnType<typeof cell>>(), [sections, mine]);
  let base = 0;
  return (
    <>
      {sections.map((s) => {
        const first = base;
        base += s.items.length;
        const open = !collapsed.has(s.id);
        const kids = [];
        if (open && drawn) {
          const { cols } = drawn.shape;
          const rows = rowsOf(s.items.length, cols);
          let at = 0;
          const gap = (to: number) => to > at && kids.push(<div key={`gap${at}`} style={{ gridColumn: '1 / -1', gridRow: `span ${to - at}` }} />);
          for (const [from, to] of drawn.runs.get(s.id) ?? []) {
            if (from >= rows) break;
            gap(from);
            for (let i = from * cols; i < Math.min(to * cols, s.items.length); i++) {
              if (s.pending) {
                kids.push(<span key={i} class="ep-pending" />);
                continue;
              }
              let b = made.get(first + i);
              if (!b) made.set(first + i, (b = cell(s.items[i], first + i, mine, i)));
              kids.push(b);
            }
            at = Math.min(to, rows);
          }
          gap(rows);
        }
        return (
          <section
            class={`ep-section ${open ? '' : 'collapsed'}`}
            data-sec={s.id}
            aria-busy={s.pending}
            key={s.id}
            onFocusIn={(e) => {
              const b = (e.target as Element).closest<HTMLElement>('.ep-emoji');
              focus.current = { id: s.id, item: b ? Number(b.dataset.i) - first : -1 };
              look.current();
            }}
            onFocusOut={(e) => {
              // Still the page's focused element when it is the window that lost the focus.
              if (document.activeElement !== e.target) focus.current = null;
            }}
          >
            <h4>
              <button aria-expanded={open} onClick={() => fold(s.id)}>
                {s.img ? <img src={s.img} alt="" /> : s.icon && <Icon name={s.icon} size={13} />}
                <span>{s.title}</span>
                <Icon name="chevronDown" size={13} class="ep-chevron" />
              </button>
            </h4>
            {open && (
              <div class="ep-grid windowed" style={drawn ? { gridTemplateColumns: `repeat(${drawn.shape.cols}, minmax(0, 1fr))`, gridAutoRows: `${drawn.shape.size}px` } : undefined}>
                {kids}
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}

/**
 * What the picker is for: reacting to a message, or putting an emoji into what you are writing (the composer's button).
 * Writing takes Unicode emoji anywhere, and a server's custom emoji only on Discord, as its <:name:id> markup; a
 * Matrix pack's go only as reactions (EmojiComplete.tsx says the same).
 */
type Target = { kind: 'react'; m: P.MessageView; quick: string[] } | { kind: 'insert'; conversationId: string; network: P.Network; insert: (text: string) => void };

/** A custom emoji that can go into a message's text: Discord's, by its name:id key. */
const inTextKey = (key: string) => /^\S+:\d+$/.test(key);

/**
 * Discord's emoji picker: search with skin tones across the top, a rail of categories (your frequent ones, each
 * server's or pack's custom emoji, then Unicode's) down the side, and the emoji under the pointer named along the
 * bottom. On a network that keeps one reaction per person, that bottom line also says which of yours a pick replaces.
 */
/** `inline`: in the phone's panel (ui/panel/), where it stays open for another and draws no sheet of its own. */
// redraws: your frequent emoji are read as it opens, and stay where they are while it is open, so none moves under
// the pointer; the reaction context comes in by its own state.
function Picker({ target, anchor, onClose, inline }: { target: Target; anchor: DOMRect | null; onClose: () => void; inline?: boolean }) {
  const m = target.kind === 'react' ? target.m : null;
  const network = m ? m.network : (target as Extract<Target, { kind: 'insert' }>).network;
  const conversationId = m ? m.conversationId : (target as Extract<Target, { kind: 'insert' }>).conversationId;
  const inserting = !m;
  // Writing: no reaction rules apply (one per person, a limit on kinds, free text).
  const rules = inserting ? {} as Partial<(typeof REACTION_RULES)[P.Network]> : REACTION_RULES[network];
  const net = NETWORK_META[network].name;
  const sheet = phone.value;
  const [q, setQ] = useState('');
  // Both are usually known already, so the picker draws whole in its first frame instead of filling in.
  const [catalog, setCatalog] = useState(emojiNow);
  const [catalogErr, setCatalogErr] = useState(false);
  const [catalogTry, setCatalogTry] = useState(0);
  const [ctx, setCtx] = useState(() => knownReactionContext(conversationId));
  const [superOn, setSuperOn] = useState(false);
  const [tonesOpen, setTonesOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const hovered = useSignal<Item | null>(null);
  const tone = pref('skinTone') ?? 0;
  const search = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const look = useRef<() => void>(() => {});
  useEffect(() => {
    let live = true;
    if (!catalog) {
      setCatalogErr(false);
      loadEmoji().then(
        (c) => live && setCatalog(c),
        () => live && setCatalogErr(true),
      );
    }
    return () => {
      live = false;
    };
  }, [catalog, catalogTry]);
  useEffect(() => {
    let live = true;
    reactionContext(conversationId).then((c) => live && setCtx(c));
    if (!coarsePointer.value && !inline) search.current?.focus();
    return () => {
      live = false;
    };
  }, [m?.id ?? conversationId]);
  const online = connected.value;
  const pendingUpdate = updateReady.value;
  useEffect(() => {
    if (online && catalogErr && !catalog && !pendingUpdate) setCatalogTry((n) => n + 1);
  }, [online, catalogErr, catalog, pendingUpdate]);

  // Place it next to whatever opened it, inside the window.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || sheet || !anchor) return;
    const { width: w, height: h } = el.getBoundingClientRect();
    const room = anchor.top - 8 >= h;
    el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, anchor.right - w))}px`;
    el.style.top = `${room ? anchor.top - h - 6 : Math.max(8, Math.min(innerHeight - h - 8, anchor.bottom + 6))}px`;
  }, [anchor, sheet]);

  const style: P.ReactionStyle = superOn ? 'super' : 'normal';
  const onMessage = m ? m.reactions.filter((r, i, all) => all.findIndex((x) => x.key === r.key) === i) : [];
  const distinctFull = rules.maxDistinct !== undefined && onMessage.length >= rules.maxDistinct;
  const existingOnly = !inserting && (!!ctx?.existingOnly || distinctFull);

  // Freeze the candidate set at open. Reserve its rows until the one ranking request settles,
  // so a late response can never move an emoji under the pointer or push the next section down.
  const [usage] = useState(() => db.reactionUsage.slice());
  const [candidates] = useState(() => target.kind === 'react' ? recommendationKeys(usage, target.quick, target.m.reactions) : []);
  const [order, setOrder] = useState<string[] | null>(() => candidates.length < 2 || !online ? candidates : null);
  const allowed = !existingOnly && ctx?.canReact !== false;
  useEffect(() => {
    if (!allowed || !m || order) return;
    const request = new AbortController();
    const timeout = setTimeout(() => {
      request.abort();
      setOrder(candidates);
    }, 400);
    callEndpoint(http.reactionOrder, { params: { id: m.id }, body: { keys: candidates }, signal: request.signal })
      .catch(() => candidates)
      .then((keys) => {
        clearTimeout(timeout);
        if (!request.signal.aborted) setOrder(keys);
      });
    return () => {
      clearTimeout(timeout);
      request.abort();
    };
  }, [allowed, m, candidates, order]);

  const swap = m ? replacing(m) : undefined;
  const mine = useMemo(() => new Set(m ? m.reactions.filter((r) => r.style === style && hasMine(r)).map((r) => r.key) : []), [m?.reactions, style]);
  // The custom emoji this pick can use: all of them for a reaction; for writing, Discord's alone.
  const groups = useMemo(
    () => (!inserting ? (ctx?.custom ?? []) : network !== 'discord' ? [] : (ctx?.custom ?? []).map((g) => ({ ...g, emoji: g.emoji.filter((e) => inTextKey(e.key)) })).filter((g) => g.emoji.length)),
    [ctx, inserting, network],
  );

  const { sections, customs, names } = useMemo(() => {
    const names = new Map<string, string>();
    for (const c of catalog ?? []) for (const e of c.emoji) for (const s of e.skins) names.set(s, `:${e.id}:`);
    const customs = new Map(groups.flatMap((g) => g.emoji.map((e) => [e.key, { e, from: g.name }] as const)));
    const item = (key: string, emoji?: P.CustomEmojiView): Item => {
      const c = customs.get(key);
      const e = emoji ?? c?.e;
      return { key, emoji: e, name: e ? `:${e.name}:` : names.get(key) ?? key, from: c?.from };
    };
    const sections: Section[] = [];
    if (onMessage.length) sections.push({ id: 'here', title: 'On this message', kind: 'here', items: onMessage.map((r) => item(r.key, r.emoji)) });
    if (!existingOnly) {
      if (candidates.length) {
        sections.push({ id: 'recommended', title: 'Recommended', kind: 'custom', icon: 'sparkles', pending: !order, items: (order ?? candidates).map((k) => item(k)) });
      }
      // Your usage is counted per network; here one emoji is one button, and only what works on this network shows.
      // Four rows of the computer picker's nine.
      const frequent = usage
        .filter((u, i, all) => !candidates.includes(u.key) && (u.network === network || !u.emoji) && (!isCustomKey(u.key) || customs.has(u.key)) && all.findIndex((x) => x.key === u.key) === i)
        .slice(0, FREQUENT_SHOWN);
      if (frequent.length) sections.push({ id: 'frequent', title: 'Frequently used', kind: 'custom', icon: 'clock', items: frequent.map((u) => item(u.key, u.emoji)) });
      else if (!candidates.length && !catalog && catalogErr) sections.push({ id: 'common', title: 'Common', kind: 'custom', icon: 'smile', items: quickReactions(network).map((k) => item(k)) });
      groups.forEach((g) => sections.push({ id: `custom:${g.id}`, title: g.name, kind: 'custom', img: g.icon, items: g.emoji.map((e) => item(e.key, e)) }));
      for (const c of catalog ?? []) sections.push({ id: c.id, title: c.name, kind: 'unicode', icon: CATEGORY_ICON[c.id] ?? 'smile', items: c.emoji.map((e) => ({ key: skinOf(e, tone), name: `:${e.id}:` })) });
    }
    return { sections, customs, names };
  }, [catalog, catalogErr, groups, tone, existingOnly, network, usage, candidates, order]);

  const query = q.trim().toLowerCase();
  const hits = useMemo((): Item[] => {
    if (!query) return [];
    const custom = [...customs.values()].filter(({ e }) => e.name.toLowerCase().includes(query)).slice(0, 36);
    const unicode = catalog ? searchEmoji(catalog, query) : [];
    return [...custom.map(({ e, from }) => ({ key: e.key, emoji: e, name: `:${e.name}:`, from })), ...unicode.map((e) => ({ key: skinOf(e, tone), name: `:${e.id}:` }))];
  }, [query, customs, catalog, tone]);

  const flat = useMemo(() => (query ? hits : sections.flatMap((s) => s.items)), [query, hits, sections]);
  // Built once per change of what is shown: hovering and scrolling re-render the picker, not its buttons. A search
  // finds at most a hundred, so those are all drawn.
  const grid = useMemo(() => {
    if (query) return hits.length ? <div class="ep-grid">{hits.map((it, i) => cell(it, i, mine, i))}</div> : null;
    const fold = (id: string) =>
      setCollapsed((was) => {
        const next = new Set(was);
        next.has(id) ? next.delete(id) : next.add(id);
        return next;
      });
    return <EmojiGrid sections={sections} collapsed={collapsed} fold={fold} mine={mine} scroller={scroller} look={look} onActive={setActive} />;
  }, [query, hits, sections, collapsed, mine]);

  /** `keep`: Shift held, as in Discord, so several go in one after another. */
  const pick = (p: Picked, el: HTMLElement, keep = false) => {
    if (target.kind === 'insert') {
      target.insert(p.emoji ? (customMarkup(p.emoji) ?? `:${p.emoji.name}:`) : p.key);
      if (!keep && !inline) onClose();
      return;
    }
    if (style === 'super') burst(el, { key: p.key, emoji: p.emoji });
    toggleReaction(target.m, p, style);
    onClose();
  };
  const first = hits[0] ?? (rules.freeText && q.trim() ? { key: q.trim(), name: q.trim() } : null);
  const at = (e: Event) => {
    const el = (e.target as Element).closest?.('.ep-emoji') as HTMLElement | null;
    const it = el ? flat[Number(el.dataset.i)] : undefined;
    return el && it ? { el, it } : null;
  };

  // The rail follows the scroll (EmojiGrid), and jumps it.
  const jump = (id: string) => {
    const el = scroller.current;
    const s = el?.querySelector<HTMLElement>(`[data-sec="${CSS.escape(id)}"]`);
    if (!el || !s) return;
    el.scrollTop = s.offsetTop;
    // Now, not at the scroll event: that comes a frame later, and this one would show the category empty.
    look.current();
    setActive(id);
  };
  // The rail scrolls too when there are many servers: keep the marked category in sight.
  const railBox = useRef<HTMLElement>(null);
  useEffect(() => railBox.current?.querySelector('.ep-rail-btn.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }), [active]);

  if (!inserting && ctx && !ctx.canReact) {
    return (
      <Shell sheet={sheet} inline={inline} box={box} onClose={onClose}>
        <div class="ep-blocked">
          <Icon name="info" size={18} />
          <span>{ctx.reason ?? `You can't react here on ${net}.`}</span>
        </div>
      </Shell>
    );
  }

  const note = inserting
    ? null
    : superOn
    ? 'Super reaction: plays an effect for everyone looking at this message.'
    : distinctFull
      ? `${net} allows ${rules.maxDistinct} different reactions on a message, and this one is full. You can still add to these.`
      : ctx?.existingOnly
        ? 'You can only add to reactions already on this message here.'
        : rules.exclusive
          ? swap
            ? <>{net} keeps one reaction per person: a pick replaces your <Glyph k={swap.key} emoji={swap.emoji} size={16} />.</>
            : `${net} keeps one reaction per person.`
          : null;
  const rail = !query && sections.filter((s) => s.kind !== 'here');
  const catalogNotice =
    catalogErr && !catalog && !existingOnly ? (
      <div class="ep-none ep-offline" role="status">
        {pendingUpdate ? (
          <>
            Full emoji list is in the new version.{' '}
            <button type="button" class="link-btn" onClick={applyUpdate}>
              Switch now
            </button>
            {' · '}
            <button type="button" class="link-btn" onClick={() => setCatalogTry((n) => n + 1)}>
              Try again
            </button>
          </>
        ) : (
          <>
            Full emoji list needs a connection to load.{' '}
            <button type="button" class="link-btn" onClick={() => setCatalogTry((n) => n + 1)}>
              Try again
            </button>
          </>
        )}
      </div>
    ) : null;

  return (
    <Shell sheet={sheet} inline={inline} box={box} onClose={onClose} label={inserting ? 'Emoji' : undefined}>
      <div class="ep-head">
        {existingOnly ? (
          <span class="ep-head-title">Add to a reaction on this message</span>
        ) : (
          <label class="ep-search">
            <input
              ref={search}
              value={q}
              placeholder={rules.freeText ? 'Find an emoji, or type any text' : 'Find the perfect emoji'}
              onInput={(e) => {
                setQ((e.target as HTMLInputElement).value);
                scroller.current?.scrollTo(0, 0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && first) pick(first, e.currentTarget as HTMLElement, e.shiftKey);
              }}
            />
            {q ? (
              <button class="ep-clear" aria-label="Clear search" onClick={() => setQ('')}>
                <Icon name="x" size={14} />
              </button>
            ) : (
              <Icon name="search" size={16} />
            )}
          </label>
        )}
        {!existingOnly && (
          <div class="ep-tones-wrap">
            <button class="ep-tool" title="Skin tone" aria-label="Skin tone" aria-expanded={tonesOpen} onClick={() => setTonesOpen(!tonesOpen)}>
              {SKIN_TONES[tone]}
            </button>
            {tonesOpen && (
              <div class="ep-tones" role="listbox" aria-label="Skin tone">
                {SKIN_TONES.map((h, i) => (
                  <button
                    role="option"
                    aria-selected={i === tone}
                    class={i === tone ? 'on' : ''}
                    onClick={() => {
                      setPrefs({ skinTone: i });
                      setTonesOpen(false);
                    }}
                  >
                    {h}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {!inserting && ctx?.super?.available && (
          <button class={`ep-tool ep-super ${superOn ? 'on' : ''}`} title="Super reaction" aria-pressed={superOn} onClick={() => setSuperOn(!superOn)}>
            <Icon name="zap" size={15} />
            <span>Super</span>
          </button>
        )}
      </div>

      <div class="ep-body">
        {rail && rail.length > 1 && (
          <nav class="ep-rail" aria-label="Categories" ref={railBox}>
            {rail.map((s, i) => (
              <>
                {i > 0 && rail[i - 1].kind !== s.kind && <hr />}
                <button class={`ep-rail-btn ${active === s.id ? 'on' : ''} ${s.img ? 'img' : ''}`} title={s.title} aria-label={s.title} onClick={() => jump(s.id)}>
                  {s.img ? <img src={s.img} alt="" /> : s.icon ? <Icon name={s.icon} size={20} /> : <span>{initials(s.title)}</span>}
                </button>
              </>
            ))}
          </nav>
        )}
        <div
          class="ep-scroll"
          ref={scroller}
          onScroll={() => look.current()}
          onClick={(e) => {
            const hit = at(e);
            if (hit) pick(hit.it, hit.el, e.shiftKey);
          }}
          onMouseOver={(e) => {
            const hit = at(e);
            if (hit && hovered.peek() !== hit.it) hovered.value = hit.it;
          }}
          onFocusIn={(e) => {
            const hit = at(e);
            if (hit) hovered.value = hit.it;
          }}
        >
          {!!query && rules.freeText && (
            <button class="ep-free" onClick={(e) => pick({ key: q.trim() }, e.currentTarget as HTMLElement)}>
              React with <b>{q.trim()}</b>
            </button>
          )}
          {grid}
          {!!query && !hits.length && !rules.freeText && (catalog ? <div class="ep-none">Nothing matches that.</div> : (catalogNotice ?? <Loading label="Loading…" />))}
          {!query && !catalog && !existingOnly && (catalogNotice ?? <Loading label="Loading…" />)}
        </div>
      </div>

      <Inspector hovered={hovered} fallback={sheet ? null : (sections.find((s) => s.kind !== 'here') ?? sections[0])?.items[0] ?? null} note={note} mine={mine} swap={swap} superOn={superOn} names={names} />
    </Shell>
  );
}

/** The line along the bottom: the emoji under the pointer, by name, and what picking it does here. */
function Inspector({ hovered, fallback, note, mine, swap, superOn, names }: { hovered: { value: Item | null }; fallback: Item | null; note: any; mine: Set<string>; swap?: P.ReactionView; superOn: boolean; names: Map<string, string> }) {
  const it = hovered.value ?? (note ? null : fallback);
  if (!it)
    return note ? (
      <div class="ep-foot note">
        <span>{note}</span>
      </div>
    ) : null;
  const yours = mine.has(it.key);
  return (
    <div class="ep-foot">
      <span class="ep-foot-glyph">
        <Glyph k={it.key} emoji={it.emoji} size={30} />
      </span>
      <span class="ep-foot-name">
        <b>{it.name}</b>
        {it.from && <small>from {it.from}</small>}
      </span>
      {yours ? (
        <span class="ep-foot-act">Picking it takes yours back</span>
      ) : swap ? (
        <span class="ep-foot-act swap" title={`Replaces your ${names.get(swap.key) ?? (swap.emoji ? `:${swap.emoji.name}:` : swap.key)}`}>
          <Icon name="smileSwap" size={15} /> replaces <Glyph k={swap.key} emoji={swap.emoji} size={16} />
        </span>
      ) : superOn ? (
        <span class="ep-foot-act">
          <Icon name="zap" size={13} /> super
        </span>
      ) : null}
    </div>
  );
}

function Shell({ sheet, inline, box, onClose, label = 'Add a reaction', children }: { sheet: boolean; inline?: boolean; box: { current: HTMLDivElement | null }; onClose: () => void; label?: string; children: any }) {
  if (inline) return <div class="emoji-picker" ref={box}>{children}</div>;
  if (sheet)
    return (
      <Sheet onClose={onClose} label={label} class="emoji-picker" tall>
        {children}
      </Sheet>
    );
  return <Popover box={box} onClose={onClose} class="emoji-picker" label={label}>{children}</Popover>;
}

/** Desktop: floats beside what opened it. */
function Popover({ box, onClose, class: cls, label, children }: { box: { current: HTMLDivElement | null }; onClose: () => void; class: string; label?: string; children: any }) {
  useLayer(onClose, box);
  return (
    <div class="ep-layer" data-overlay="" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class={cls} ref={box} role="dialog" aria-label={label}>
        {children}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ who reacted

/**
 * One person's earlier turns with this emoji, as words: "added 2:10 PM · took back 2:12 PM". Each taken back says
 * when it had been added, where known.
 */
function turns(past: P.ReactionTakenBack[]): string[] {
  return past.flatMap((t) => [
    ...(t.added != null ? [`added ${whenText({ at: t.added, seen: !!t.addedSeen })}`] : []),
    `${t.cleared ? 'removed by a moderator' : 'took back'} ${whenText({ at: t.at, seen: !!t.seen })}`,
  ]);
}

function Reactors({ m, reactionKey, style, anchor, onClose }: { m: P.MessageView; reactionKey: string; style: P.ReactionStyle; anchor: DOMRect; onClose: () => void }) {
  identitiesRev.value;
  accountsRev.value; // names and pictures
  const r = m.reactions.find((x) => x.key === reactionKey && x.style === style);
  // What the message already says draws at once; the hub's answer adds who took theirs back, and the names behind a total.
  const [v, setV] = useState<P.MessageReactorsView>({ count: r?.count ?? 0, identityIds: r?.identityIds ?? [], at: r?.at, seenAt: r?.seenAt, takenBack: [], identities: [] });
  const asking = (r?.count ?? 0) > (r?.identityIds.length ?? 0);
  const [loading, setLoading] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api<P.MessageReactorsView>(`/api/messages/${m.id}/reactors?key=${encodeURIComponent(reactionKey)}&style=${style}`)
      .then((res) => {
        absorbIdentities(res.identities, { quietUnasked: true });
        setV(res);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);
  const { count, identityIds: ids, takenBack } = v;
  const sheet = phone.value;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || sheet) return;
    const { width: w, height: h } = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, anchor.left))}px`;
    el.style.top = `${anchor.top - 8 >= h ? anchor.top - h - 6 : Math.min(innerHeight - h - 8, anchor.bottom + 6)}px`;
  });
  const unknown = count - ids.length;
  const nameOf = (id: string) => authorName(id);
  // When each reacted (docs/reactions.md "When"): you first, then the earliest; no time means it was there before the hub saw the message.
  const when = new Map(ids.map((id) => [id, reactedAt(v, id)]));
  const order = [...ids].sort((a, b) => +isSelfIdentity(b) - +isSelfIdentity(a) || (when.get(a)?.at ?? -Infinity) - (when.get(b)?.at ?? -Infinity));
  const pastOf = new Map<string, P.ReactionTakenBack[]>();
  for (const t of takenBack) pastOf.set(t.identityId, [...(pastOf.get(t.identityId) ?? []), t]);
  const gone = [...pastOf.keys()].filter((id) => !ids.includes(id));
  const body = (
    <>
      <h4>
        {r && <Glyph k={r.key} emoji={r.emoji} size={18} />}
        {style === 'super' && <Icon name="zap" size={12} />}
        <span>{count === 1 ? '1 reaction' : `${count} reactions`}</span>
      </h4>
      <div class="reactors-list">
        {order.map((id) => {
          const name = nameOf(id);
          const w = when.get(id);
          const past = turns(pastOf.get(id) ?? []);
          return (
            <div class="reactor">
              <Avatar id={faceOf(id).id} name={name} url={faceOf(id).url} size={24} />
              <span class="reactor-who">
                <span>{name}</span>
                {past.length > 0 && <small class="reactor-past">{past.join(' · ')}</small>}
              </span>
              {w && <time class="reactor-when" title={whenTitle(w)}>{whenText(w)}</time>}
              {/* A moderator takes someone's reaction off (docs/moderation.md). */}
              {style === 'normal' && !isSelfIdentity(id) && modOf(m)?.reactions && (
                <button class="icon-btn small reactor-remove" title={`Remove ${name}'s reaction`} aria-label={`Remove ${name}'s reaction`} onClick={() => clearReactions(m, reactionKey, id)}>
                  <Icon name="x" size={12} />
                </button>
              )}
            </div>
          );
        })}
        {loading && asking && <Loading inline label="Asking the network…" />}
        {!(loading && asking) && unknown > 0 && <div class="reactor-more">and {unknown} more</div>}
        {gone.length > 0 && <div class="reactors-sub">Taken back</div>}
        {gone.map((id) => {
          const name = nameOf(id);
          const past = turns(pastOf.get(id)!);
          return (
            <div class="reactor gone">
              <Avatar id={faceOf(id).id} name={name} url={faceOf(id).url} size={24} />
              <span class="reactor-who">
                <span>{name}</span>
                {past.length > 1 && <small class="reactor-past">{past.slice(0, -1).join(' · ')}</small>}
              </span>
              <span class="reactor-when">{past.at(-1)}</span>
            </div>
          );
        })}
      </div>
    </>
  );
  if (sheet)
    return (
      <Sheet onClose={onClose} label="Who reacted" class="reactors">
        {body}
      </Sheet>
    );
  return (
    <Popover box={box} onClose={onClose} class="reactors" label="Who reacted">
      {body}
    </Popover>
  );
}

/**
 * The composer's emoji button opens this: the same picker, putting what you pick into what you are writing. Shift
 * keeps it open for another.
 */
export function InsertPicker({ conversationId, network, anchor, onInsert, onClose, inline }: { conversationId: string; network: P.Network; anchor: DOMRect | null; onInsert: (text: string) => void; onClose: () => void; inline?: boolean }) {
  return <Picker target={{ kind: 'insert', conversationId, network, insert: onInsert }} anchor={anchor} onClose={onClose} inline={inline} />;
}

/** The picker and who reacted, over the app while one is open (App.tsx ReactionLayer loads this chunk for them). */
export function ReactionLayer() {
  const p = pickerFor.value;
  const w = reactorsFor.value;
  return (
    <>
      {p && <Picker key={p.message.id} target={{ kind: 'react', m: p.message, quick: p.quick }} anchor={p.anchor} onClose={() => (pickerFor.value = null)} />}
      {w && <Reactors m={w.message} reactionKey={w.key} style={w.style} anchor={w.anchor} onClose={() => (reactorsFor.value = null)} />}
    </>
  );
}
