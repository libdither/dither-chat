/**
 * Unified inline elsewhere UI (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"):
 *
 * Whisper + Switchable on a soft borderless veil — no top-bar icon, no global toggle, no Always show / Hide:
 * - Everything is shown, just at its natural level of collapse (whisper row, By group / By time rollup, +N quieter,
 *   N earlier messages, and collapsible embeds/pictures which default to expanded).
 * - One consistent rule everywhere:
 *   - Every jumpable item (place header, `N earlier messages` row, individual message, and `By time` row) has a
 *     dedicated `↗` jump button on its LEFT. Clicking `↗` on a place or `N earlier messages` opens that chat and
 *     multi-highlights all of those messages.
 *   - Clicking anything else (place name, `N earlier messages` text, message body, embed/picture, or left collapser)
 *     controls EXPANDING / COLLAPSING (ignoring text selection and links).
 *   - Holding the configured modifier (`elsewhereJumpKey`, default `Shift`, configurable to `Ctrl` or `Alt` in
 *     Settings) lets a normal click anywhere on a row or message jump directly.
 * - Preloads visible group/channel/email timelines quietly (`glance: true`) on DM load so jumping is instant and
 *   unfolded transcripts show formatted text, embeds, pictures, and concise context from other participants.
 */
import type * as P from '@dither-chat/protocol';
import { MAX_SYNC_TIMELINES } from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ago, clock, fullTime, sameDay, since, stamp } from '../format.ts';
import {
  elsewhereNoun,
  elsewhereTitle,
  focusItem,
  placeRunKey,
  placeRuns,
  rollupSummary,
  splitWhisper,
  timeBuckets,
  transcriptWithContext,
  voiceDuration,
  voiceTotalMs,
  type PlaceRun,
  type TimeBucket,
} from '../elsewhere.ts';
import { renderMarkdown } from '../markdown.ts';
import { voice } from '../ringing.ts';
import { voiceNow } from '../voicenow.ts';
import { placesOf } from '../voiceplaces.ts';
import { lazyPane } from './LazyPane.tsx';
import { authorName, communitiesOf, convByNative, convTitle } from '../model.ts';
import { isPicture } from '../pictures.ts';
import { accountsRev, connected, convNamesRev, db, glanceBatch, identitiesRev, isSelfIdentity, loadTimeline, metaRev, pref, timelineKey, timelineRev, timelines } from '../state.ts';
import { NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { follow } from './MailChat.tsx';
import { openViewer } from './Pictures.tsx';
import { RemovePreview } from './RemovePreview.tsx';
import './elsewhere.css';

/** Messages an unfolded place transcript shows before offering an in-place earlier-messages morph. */
const SHOWN = 3;
/** Max places preloaded eagerly per DM gap so jumping is instant without saturating background fetches. */
const PRELOAD_CAP = 6;
/** Bounded in-memory cache of expanded accordions & modes so jumping to a group and coming back keeps your exact layout. */
const MAX_HELD_STATES = 400;
const heldState = new Map<string, unknown>();

export function useHeldState<T>(key: string, initial: T): [T, (next: T) => void] {
  const [val, setVal] = useState<T>(() => (heldState.has(key) ? (heldState.get(key) as T) : initial));
  useEffect(() => {
    setVal(heldState.has(key) ? (heldState.get(key) as T) : initial);
  }, [key]);
  const set = (next: T) => {
    heldState.delete(key);
    heldState.set(key, next);
    if (heldState.size > MAX_HELD_STATES) {
      const oldest = heldState.keys().next().value;
      if (oldest !== undefined) heldState.delete(oldest);
    }
    setVal(next);
  };
  return [val, set];
}

const jumpKey = (): 'shift' | 'ctrl' | 'alt' => pref('elsewhereJumpKey') ?? 'shift';
const jumpKeyLabel = () => (jumpKey() === 'ctrl' ? 'Ctrl' : jumpKey() === 'alt' ? 'Alt' : 'Shift');
const jumpModPressed = (e: MouseEvent | KeyboardEvent) => {
  const k = jumpKey();
  return k === 'ctrl' ? e.ctrlKey || e.metaKey : k === 'alt' ? e.altKey : e.shiftKey;
};
/** Prevent browser Shift-selection when starting a modifier-click jump. */
const preventModSelect = (e: MouseEvent) => {
  if (jumpModPressed(e)) e.preventDefault();
};

let activePin: { stop: () => void } | null = null;

/**
 * Hold `anchor` at its exact viewport Y while an accordion expands or collapses inside the column-reverse
 * `.timeline-scroll` scroller, so the clicked button stays under the pointer and content expands downward into scroll.
 * Also works on short chats (`scrollHeight <= clientHeight`) by converting the top flex slack into `margin-top` so
 * downward expansion immediately has scrollable room instead of pushing the clicked row upward.
 */
export function pinAnchor(anchor: HTMLElement | null) {
  activePin?.stop();
  if (!anchor) return;
  const scroller = anchor.closest<HTMLElement>('.timeline-scroll');
  if (!scroller) return;
  const inner = scroller.firstElementChild as HTMLElement | null;

  // On short chats where content doesn't yet fill the viewport, convert the empty flex slack above `.timeline-inner`
  // into `padding-top` (0px visual shift) so expanding downward immediately grows `scrollHeight` instead of lifting rows up.
  // Note: `scroller.scrollHeight` is always `>= scroller.clientHeight`, so measure `inner.offsetHeight` directly.
  if (inner) {
    const short = scroller.clientHeight - inner.offsetHeight;
    if (short > 0.5) {
      const base =
        inner.dataset.ewBasePad !== undefined
          ? Number(inner.dataset.ewBasePad)
          : parseFloat(getComputedStyle(inner).paddingTop) || 0;
      inner.dataset.ewBasePad = String(base);
      const curExtra = Number(inner.dataset.ewTopPad || 0);
      const nextExtra = Math.ceil(curExtra + short);
      inner.dataset.ewTopPad = String(nextExtra);
      inner.style.paddingTop = `${base + nextExtra}px`;
    }
  }

  const targetTop = anchor.getBoundingClientRect().top;
  scroller.classList.add('pics-holding');
  let raf = 0;
  let stopped = false;
  const started = performance.now();
  const DURATION = 320; // covers the 240ms CSS grid-row accordion transition

  const adjust = () => {
    if (stopped || !anchor.isConnected) return false;
    const d = anchor.getBoundingClientRect().top - targetTop;
    if (Math.abs(d) > 0.25) scroller.scrollTop += d;
    return true;
  };

  let ro: ResizeObserver | null = null;
  if (inner && typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => {
      adjust();
    });
    ro.observe(inner);
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    ro?.disconnect();
    scroller.removeEventListener('wheel', stop);
    scroller.removeEventListener('touchstart', stop);
    if (activePin?.stop === stop) activePin = null;
    // Wait two frames before releasing `.pics-holding` so any queued browser scroll event fires while holding is active.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!activePin) {
          scroller.classList.remove('pics-holding');
          // Clean up temporary short-chat top padding if the chat is back at bottom and no longer overflows.
          if (inner && inner.dataset.ewTopPad && Math.abs(scroller.scrollTop) < 1 && scroller.scrollHeight <= scroller.clientHeight + 1) {
            inner.style.paddingTop = '';
            delete inner.dataset.ewTopPad;
            delete inner.dataset.ewBasePad;
          }
        }
      }),
    );
  };

  const step = () => {
    if (!adjust()) return stop();
    if (performance.now() - started >= DURATION) return stop();
    raf = requestAnimationFrame(step);
  };

  scroller.addEventListener('wheel', stop, { passive: true });
  scroller.addEventListener('touchstart', stop, { passive: true });
  activePin = { stop };
  raf = requestAnimationFrame(step);
}

/** Live signal while the user holds the configured jump modifier key (ref-counted global listener). */
const jumpModHeld = signal(false);
let modListeners = 0;

const syncJumpMod = (e: KeyboardEvent | MouseEvent) => {
  const next = jumpModPressed(e);
  if (jumpModHeld.value !== next) jumpModHeld.value = next;
};
const clearJumpMod = () => {
  if (jumpModHeld.value) jumpModHeld.value = false;
};

function useJumpMod(): boolean {
  useEffect(() => {
    if (modListeners++ === 0) {
      window.addEventListener('keydown', syncJumpMod);
      window.addEventListener('keyup', syncJumpMod);
      window.addEventListener('blur', clearJumpMod);
    }
    return () => {
      if (--modListeners === 0) {
        window.removeEventListener('keydown', syncJumpMod);
        window.removeEventListener('keyup', syncJumpMod);
        window.removeEventListener('blur', clearJumpMod);
        jumpModHeld.value = false;
      }
    };
  }, []);
  return jumpModHeld.value;
}

function mdContextOf(network: P.Network) {
  return {
    network,
    user: (nativeId: string) => {
      const id = db.identityByNative.get(`${network}:${nativeId}`);
      if (!id) return null;
      return { name: authorName(id), self: isSelfIdentity(id) };
    },
    room: (nativeId: string) => {
      convNamesRev.value;
      return convByNative(network, nativeId)?.name ?? null;
    },
    person: (id: string) => db.persons.get(id)?.name ?? null,
    identity: (id: string) => {
      const i = db.identities.get(id);
      return i ? { name: authorName(id), network: i.network } : null;
    },
  };
}

function PlaceKindIcon({ e, size = 12 }: { e: Pick<P.ElsewhereView, 'place' | 'placeKind' | 'title' | 'network'>; size?: number }) {
  if (e.placeKind === 'mail-thread') return <Icon name="mail" size={size} />;
  if (e.placeKind === 'voice') return <Icon name={db.conversations.get(e.place)?.variant === 'stage' ? 'stage' : 'voice'} size={size} />;
  if (e.placeKind === 'feed' && e.network) return <NetGlyph network={e.network} size={size} />;
  return <Icon name={e.title.startsWith('#') ? 'hash' : 'groups'} size={size} />;
}

const dotKind = (e: Pick<P.ElsewhereView, 'placeKind'>) =>
  e.placeKind === 'mail-thread' ? 'mail' : e.placeKind === 'feed' ? 'feed' : e.placeKind === 'voice' ? 'voice' : 'group';

/** One-line preview text stripped of newlines for scannable quiet lines. */
const oneLine = (s: string | undefined) => (s ? s.replace(/\s+/g, ' ').trim() : '');

/** Whether a click on a message/media row should act (ignore text selection or clicks on nested buttons/links). */
function clickOnBody(e: MouseEvent): boolean {
  if (window.getSelection()?.toString()) return false;
  const el = e.target as HTMLElement | null;
  return !el?.closest('button, a, video, audio');
}

// One DM render can mount several gaps, with the same room in more than one.
// Share the hub's batched lookup for their messages, identities and quotes.
const pendingRooms = new Set<string>();
function preloadRooms() {
  const keys = [...pendingRooms];
  pendingRooms.clear();
  if (!connected.peek()) return;
  for (let i = 0; i < keys.length; i += MAX_SYNC_TIMELINES) {
    void glanceBatch(keys.slice(i, i + MAX_SYNC_TIMELINES)).catch(() => {});
  }
}

function preloadPlace({ place, placeKind }: PlaceRun) {
  if (placeKind === 'feed' || placeKind === 'voice' || !connected.value) return;
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('ahead') === '0') return;
  const key = timelineKey('c', place);
  if (timelines.has(key)) return;
  if (placeKind === 'mail-thread') return void loadTimeline(key, false, { glance: true });
  if (!pendingRooms.size) queueMicrotask(preloadRooms);
  pendingRooms.add(key);
}

type ReplyCueKind = 'direct' | 'odds' | null;

function replyKindOf(e: Pick<P.ElsewhereView, 'awaits' | 'why'>): ReplyCueKind {
  if (!e.awaits) return null;
  return e.why === 'mention' || e.why === 'reply' ? 'direct' : 'odds';
}

const veilTint = (kind: ReplyCueKind) => (kind === 'direct' ? 'ew-veil-direct' : kind === 'odds' ? 'ew-veil-odds' : '');
const goTint = (kind: ReplyCueKind) => (kind === 'direct' ? 'direct' : kind === 'odds' ? 'odds' : '');

/** Compact summary label for a single embed when collapsed. */
export function embedSummary(e: P.EmbedView): string {
  if (e.title) return `Embed: ${e.title}`;
  if (e.video) return e.video.gifv ? 'GIF' : 'Video';
  if (e.image) return 'Image';
  if (e.provider || e.author) return `Embed: ${e.provider || e.author}`;
  return 'Embed';
}

/** Compact summary label for a collapsed embed/attachment block. */
function mediaSummary(m: P.MessageView): string {
  const parts: string[] = [];
  const pics = m.attachments.filter((a) => isPicture(m, a));
  const otherAtts = m.attachments.filter((a) => !isPicture(m, a));
  if (pics.length) parts.push(pics.length === 1 ? '1 photo' : `${pics.length} photos`);
  for (const a of otherAtts) {
    if (a.kind === 'video') parts.push(a.gif ? 'GIF' : 'video');
    else if (a.kind === 'audio') parts.push('audio');
    else parts.push(a.name || 'file');
  }
  for (const e of m.embeds) parts.push(embedSummary(e));
  return parts.join(' · ') || 'Attachment';
}

/** Light needs-a-reply indicator mirroring the inbox sidebar's `.row-owed`: orange for direct @/reply, accent + odds otherwise. */
function ReplyCue({ e, compact = false }: { e: Pick<P.ElsewhereView, 'awaits' | 'why' | 'relevance' | 'ts'>; compact?: boolean }) {
  const kind = replyKindOf(e);
  if (!kind) return compact ? null : <span>{ago(e.ts)}</span>;
  const isDirect = kind === 'direct';
  const pct = `${Math.round((e.relevance ?? 0.65) * 100)}%`;
  const age = since(e.ts);
  const tip = isDirect
    ? e.why === 'mention'
      ? `Direct @mention (${age})`
      : `Direct reply waiting on you (${age})`
    : `${pct} conversation odds (${age})`;
  return (
    <span class={`ew-owed ${isDirect ? 'direct' : ''}`} title={tip} aria-label={tip}>
      <Icon name="reply" size={11} />
      {isDirect ? (
        <span>{e.why === 'mention' ? (compact ? '@' : `@ ${age}`) : age}</span>
      ) : (
        <>
          {!compact && <span>{age}</span>}
          <span class="ew-odds">{pct}</span>
        </>
      )}
    </span>
  );
}

/** Mount heavy accordion contents lazily on first reveal, then keep mounted so subsequent fold/unfold transitions glide. */
function useEver(flag: boolean): boolean {
  const [seen, setSeen] = useState(flag);
  if (flag && !seen) setSeen(true);
  return seen || flag;
}

const VoicePeople = lazyPane(() => import('./Ringing.tsx').then((m) => m.VoicePeople), 'voice participants');

/** Current membership belongs at the live edge, outside the dated message gaps. */
export function ElsewhereVoice({ person }: { person: P.PersonView }) {
  if (!connected.value || person.isSelf) return null;
  const rows = placesOf(voiceNow.value, { person: person.id }).flatMap(({ conversationId }) => {
    const c = db.conversations.get(conversationId);
    if (c?.network !== 'discord' || (c.variant !== 'voice' && c.variant !== 'stage')) return [];
    return [<VoiceRow key={c.id} person={person} channel={c} />];
  });
  return rows.length ? <div class="elsewhere" role="group" aria-label={`${person.name} in voice now`}>{rows}</div> : null;
}

function VoiceRow({ person, channel }: { person: P.PersonView; channel: P.ConversationView }) {
  metaRev.value; // The server can be renamed without a change in voice membership.
  const [open, setOpen] = useHeldState(`voice:${person.id}:${channel.id}`, false);
  const mounted = useEver(open);
  const member = voice.value.get(channel.id)?.members.find((m) => db.identities.get(m.identityId)?.personId === person.id);
  const joinedAt = member?.since;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!joinedAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [joinedAt]);
  const elapsed = joinedAt ? Math.max(0, now - joinedAt) : 0;
  const liveLabel = elapsed >= 60_000 ? `In voice · ${voiceDuration(elapsed)}` : 'In voice now';
  const title = convTitle(channel);
  const server = communitiesOf(channel)[0]?.name;
  const place = server ? `${title} · ${server}` : title;
  const jump = () => follow(channel.id, person.name);
  return (
    <div class={`ew-block ew-veil ew-voice ${open ? 'ew-open' : ''}`}>
      <div class="ew-place-row">
        <button class="ew-go-btn" data-track="elsewhere voice jump" aria-label={`Open ${place}`} title={`Open ${place}`} onClick={jump}>
          <Icon name="external" size={11} />
        </button>
        <button
          class="ew-place-toggle"
          data-track="elsewhere voice"
          aria-expanded={open}
          title={`${person.name} in ${place}${joinedAt ? ` since ${fullTime(joinedAt)}` : ''} (${jumpKeyLabel()}+click to open)`}
          onMouseDown={preventModSelect}
          onClick={(e) => {
            if (jumpModPressed(e)) return jump();
            setOpen(!open);
          }}
        >
          <span class="ew-place-tag">
            <Icon name={channel.variant === 'stage' ? 'stage' : 'voice'} size={13} />
            <span class="ew-place">{title}</span>
          </span>
          {server && <span class="ew-line-count">· {server}</span>}
          <span class="ew-line-meta">
            {liveLabel}
            <span class="ew-fold-ic" aria-hidden="true"><Icon name={open ? 'fold' : 'unfold'} size={11} /></span>
          </span>
        </button>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          {mounted && <VoicePeople conversationId={channel.id} names class="voice-here" />}
        </div>
      </div>
    </div>
  );
}

/**
 * Everything a person wrote elsewhere (groups, channels, multi-person email threads and public posts) across an
 * inter-DM gap, drawn on soft borderless veils as a switchable rollup + whisper row(s).
 */
export function ElsewhereRows({ person, items }: { view?: string; person: P.PersonView; items: P.ElsewhereView[] }) {
  const gapKey = `${person.id}:${items[0]?.messageId ?? ''}`;
  const [rollupOpen, setRollupOpen] = useHeldState(`${gapKey}:rollup`, false);
  const [mode, setMode] = useHeldState<'group' | 'time'>(`${gapKey}:mode`, 'time');
  const [quieterOpen, setQuieterOpen] = useHeldState(`${gapKey}:quieter`, false);
  const rollupMounted = useEver(rollupOpen);
  const quieterMounted = useEver(quieterOpen);
  const modJump = useJumpMod();

  const runs = placeRuns(items);
  const { whispers, rollupItems, rollupRuns, primaryRuns, quieterRuns } = splitWhisper(runs, () => undefined);

  // Preload visible group/channel/email pages on DM load so jumping is instant and embeds/context are ready.
  const preload = [...whispers, ...primaryRuns].slice(0, PRELOAD_CAP);
  const preloadKey = preload.map((r) => `${r.placeKind}:${r.place}`).join('|');
  useEffect(() => preload.forEach(preloadPlace), [preloadKey]);

  if (!runs.length) return null;

  const buckets = timeBuckets(rollupItems);
  const singleDirect = rollupRuns.length === 1 && buckets.length <= 1;
  const canSwitch = rollupRuns.length > 1 || buckets.length > 1;
  const quieterItems = quieterRuns.flatMap((r) => r.items);
  // If anything inside the rollup awaits a reply, surface the strongest cue quietly on the rollup line.
  const rollupCueRun =
    rollupRuns.find((r) => replyKindOf(focusItem(r)) === 'direct') ??
    rollupRuns.find((r) => replyKindOf(focusItem(r)) === 'odds') ??
    null;

  return (
    <div class={`elsewhere ${modJump ? 'ew-mod-jump' : ''}`} role="group" aria-label={`What ${person.name} wrote elsewhere`}>
      {rollupItems.length > 0 &&
        (singleDirect ? (
          <PlaceRow gapKey={gapKey} person={person} r={rollupRuns[0]} variant="quiet" />
        ) : (
          <div class={`ew-block ew-veil ${rollupOpen ? 'ew-open' : ''}`}>
            <button
              class={`ew-line ${rollupOpen ? 'ew-head-open' : ''}`}
              aria-expanded={rollupOpen}
              data-track="elsewhere rollup"
              onClick={(e) => {
                pinAnchor(e.currentTarget as HTMLElement);
                setRollupOpen(!rollupOpen);
              }}
            >
              <span class="ew-dots" aria-hidden="true">
                {rollupRuns.slice(0, 4).map((r) => (
                  <i key={placeRunKey(r.row.e)} class={`ew-dot ew-dot-${dotKind(r.row.e)} ${r.row.waits ? 'waits' : ''}`} />
                ))}
              </span>
              <span class="ew-line-main">{rollupSummary(rollupItems, rollupRuns)}</span>
              <span class="ew-line-meta">
                {rollupCueRun && <ReplyCue e={focusItem(rollupCueRun)} compact />}
                <span class="ew-fold-ic" aria-hidden="true">
                  <Icon name={rollupOpen ? 'fold' : 'unfold'} size={11} />
                </span>
              </span>
            </button>
            <div class={`ew-acc ${rollupOpen ? 'open' : ''}`} aria-hidden={!rollupOpen}>
              <div class="ew-acc-in">
                {rollupMounted && (
                <div class="ew-body">
                  <button
                    class="ew-rail-hit"
                    aria-label="Collapse activity"
                    title="Collapse activity"
                    onClick={(e) => {
                      pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-block'));
                      setRollupOpen(false);
                    }}
                  />
                  {canSwitch && (
                    <div class="ew-switch-bar">
                      <span class="ew-switch-lbl">Activity in this gap</span>
                      <span class="ew-switch" role="tablist" aria-label="Group activity view">
                        <button
                          role="tab"
                          aria-selected={mode === 'time'}
                          class={`ew-link ${mode === 'time' ? 'on' : ''}`}
                          data-track="elsewhere mode time"
                          onClick={(e) => {
                            pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-switch-bar'));
                            setMode('time');
                          }}
                        >
                          By time
                        </button>
                        <span aria-hidden="true">·</span>
                        <button
                          role="tab"
                          aria-selected={mode === 'group'}
                          class={`ew-link ${mode === 'group' ? 'on' : ''}`}
                          data-track="elsewhere mode group"
                          onClick={(e) => {
                            pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-switch-bar'));
                            setMode('group');
                          }}
                        >
                          By group
                        </button>
                      </span>
                    </div>
                  )}

                  {mode === 'group' ? (
                    <>
                      {primaryRuns.map((r) => (
                        <PlaceRow key={placeRunKey(r.row.e)} gapKey={gapKey} person={person} r={r} variant="rollup" />
                      ))}
                      {quieterRuns.length > 0 && (
                        <div class="ew-morph">
                          <div class={`ew-acc ${!quieterOpen ? 'open' : ''}`} aria-hidden={quieterOpen}>
                            <div class="ew-acc-in">
                              <button
                                class="ew-line"
                                aria-expanded={false}
                                data-track="elsewhere quieter"
                                onClick={(e) => {
                                  pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-morph'));
                                  setQuieterOpen(true);
                                }}
                              >
                                <span class="ew-dots" aria-hidden="true">
                                  {quieterRuns.slice(0, 4).map((r) => (
                                    <i key={placeRunKey(r.row.e)} class={`ew-dot ew-dot-${dotKind(r.row.e)}`} />
                                  ))}
                                </span>
                                <span class="ew-line-main">+{rollupSummary(quieterItems, quieterRuns, Date.now(), false)}</span>
                                <span class="ew-line-meta">
                                  <span class="ew-fold-ic" aria-hidden="true">
                                    <Icon name="unfold" size={11} />
                                  </span>
                                </span>
                              </button>
                            </div>
                          </div>
                          <div class={`ew-acc ${quieterOpen ? 'open' : ''}`} aria-hidden={!quieterOpen}>
                            <div class="ew-acc-in">
                              {quieterMounted && (
                                <>
                                  {quieterRuns.map((r) => (
                                    <PlaceRow key={placeRunKey(r.row.e)} gapKey={gapKey} person={person} r={r} variant="rollup" />
                                  ))}
                                  <button
                                    class="ew-link ew-fold-quiet"
                                    data-track="elsewhere quieter fold"
                                    onClick={(e) => {
                                      pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-morph'));
                                      setQuieterOpen(false);
                                    }}
                                  >
                                    <Icon name="fold" size={10} /> Fold quieter
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  ) : buckets.length === 1 ? (
                    buckets[0].clusters.map((r) => {
                      const rk = clusterKey(r);
                      return <PlaceRow key={rk} runKey={rk} gapKey={gapKey} person={person} r={r} variant="rollup" />;
                    })
                  ) : (
                    buckets.map((b) => <TimeBucketRow key={b.key} gapKey={gapKey} person={person} bucket={b} />)
                  )}
                </div>
                )}
              </div>
            </div>
          </div>
        ))}

      {whispers.map((r) => (
        <PlaceRow key={placeRunKey(r.row.e)} gapKey={gapKey} person={person} r={r} variant="whisper" />
      ))}
    </div>
  );
}

const clusterKey = (r: PlaceRun) => `${placeRunKey(r.row.e)}:${r.items[0]?.messageId ?? ''}`;

/**
 * Uniform place row used for whispers, standalone quiet places, nested `By group` rows, and chronological `By time`
 * clusters alike:
 * - Left-side `↗` button jumps to that place and multi-highlights all of the person's messages in this run.
 * - Clicking the place name or anywhere else on the header toggles collapse/expand (or jumps when holding Shift/Ctrl/Alt).
 */
function PlaceRow({
  gapKey,
  runKey,
  person,
  r,
  variant,
}: {
  gapKey: string;
  runKey?: string;
  person: P.PersonView;
  r: PlaceRun;
  variant: 'whisper' | 'rollup' | 'quiet';
}) {
  const target = focusItem(r);
  const rk = runKey ?? placeRunKey(target);
  const [open, setOpen] = useHeldState(`${gapKey}:p:${rk}`, false);
  const mounted = useEver(open);
  const first = person.name.split(' ')[0];
  const isVoice = r.placeKind === 'voice';
  const title = elsewhereTitle(target);
  const shownTitle = target.placeKind === 'conversation' || isVoice ? title.replace(/^#/, '') : title;
  const sub = target.placeKind === 'mail-thread' ? (target.others.length ? `with ${target.others.join(', ')}` : '') : (target.space ?? '');
  const voiceOthers = isVoice ? [...new Set(r.items.flatMap((x) => x.others))] : [];
  const voiceSummary = isVoice
    ? `${voiceDuration(voiceTotalMs(r.items))}${r.items.length > 1 ? ` · ${r.items.length} sessions` : ''}`
    : '';
  const voiceExcerpt = voiceOthers.length
    ? `with ${voiceOthers.slice(0, 3).join(', ')}${voiceOthers.length > 3 ? ` +${voiceOthers.length - 3}` : ''}`
    : '';
  const preview = isVoice ? voiceExcerpt : oneLine(target.excerpt);
  const noun = elsewhereNoun(r.items, r.items.length);
  const cueKind = replyKindOf(target);
  const veiled = variant !== 'rollup' || open;
  const allIds = r.items.map((x) => x.messageId);

  const jumpPlace = () => (isVoice ? follow(r.place, person.name) : follow(r.place, person.name, target.messageId, allIds));

  const onToggleClick = (e: MouseEvent) => {
    if (jumpModPressed(e)) {
      e.preventDefault();
      jumpPlace();
      return;
    }
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-place-row'));
    if (!open) preloadPlace(r);
    setOpen(!open);
  };

  return (
    <div class={`ew-block ${veiled ? `ew-veil ${veilTint(cueKind)}` : ''} ${open ? 'ew-open' : ''}`}>
      <div class={`ew-place-row ${open ? 'ew-head-open' : ''}`}>
        <button
          class={`ew-go-btn ${goTint(cueKind)}`}
          data-track="elsewhere jump"
          aria-label={`Open ${title}`}
          title={`Open ${title}${target.space ? ` · ${target.space}` : ''}`}
          onClick={jumpPlace}
        >
          <Icon name="external" size={11} />
        </button>
        <button
          class="ew-place-toggle"
          aria-expanded={open}
          data-track={open ? 'elsewhere close' : 'elsewhere open'}
          title={
            open
              ? `Collapse (${jumpKeyLabel()}+click to open ${title})`
              : `${person.name} in ${title}, ${fullTime(target.ts)} (${jumpKeyLabel()}+click to open)`
          }
          onMouseDown={preventModSelect}
          onClick={onToggleClick}
        >
          <span class="ew-place-tag">
            <PlaceKindIcon e={target} size={11} />
            <span class="ew-place">{shownTitle}</span>
          </span>
          {variant === 'whisper' ? (
            open ? (
              <span class="ew-whisper-sub">{sub}</span>
            ) : (
              <span class="ew-whisper-text">
                <b>{first}:</b> {preview || <i>no text</i>}
              </span>
            )
          ) : (
            <>
              <span class="ew-line-count">
                · {isVoice ? voiceSummary : `${r.items.length} ${noun}`}
              </span>
              {(variant === 'rollup' || isVoice) && !open && preview && <span class="ew-line-excerpt">{preview}</span>}
              {open && sub && <span class="ew-whisper-sub">· {sub}</span>}
            </>
          )}
          <span class="ew-line-meta">
            {isVoice ? <span>{ago(target.ts)}</span> : variant === 'quiet' ? <ReplyCue e={target} compact /> : <ReplyCue e={target} />}
            <span class="ew-fold-ic" aria-hidden="true">
              <Icon name={open ? 'fold' : 'unfold'} size={11} />
            </span>
          </span>
        </button>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          {mounted &&
            (isVoice ? (
              <VoiceHistory gapKey={gapKey} runKey={rk} person={person} r={r} onCollapse={() => setOpen(false)} />
            ) : (
              <PlaceTranscript gapKey={gapKey} runKey={rk} person={person} r={r} cueKind={cueKind} hideSub onCollapse={() => setOpen(false)} />
            ))}
        </div>
      </div>
    </div>
  );
}

/** One chronological time chapter inside "By time", grouping messages from the same place around the same time into collapsible place rows. */
function TimeBucketRow({ gapKey, person, bucket }: { gapKey: string; person: P.PersonView; bucket: TimeBucket }) {
  const bucketGapKey = `${gapKey}:b:${bucket.key}`;
  const [open, setOpen] = useHeldState(bucketGapKey, false);
  const mounted = useEver(open);
  const cueRun =
    bucket.clusters.find((r) => replyKindOf(focusItem(r)) === 'direct') ??
    bucket.clusters.find((r) => replyKindOf(focusItem(r)) === 'odds') ??
    null;

  const expand = (e: MouseEvent) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-block'));
    bucket.runs.slice(0, 4).forEach(preloadPlace);
    setOpen(true);
  };
  const collapse = (e: MouseEvent) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-block'));
    setOpen(false);
  };

  return (
    <div class={`ew-block ew-morph ${open ? 'ew-veil ew-open' : ''}`}>
      <div class={`ew-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
        <div class="ew-acc-in">
          <button class="ew-line" aria-expanded={false} data-track="elsewhere bucket" onClick={expand}>
            <span class="ew-line-main">
              <b>{bucket.label}</b> · {rollupSummary(bucket.items, bucket.runs, Date.now(), false)}
            </span>
            <span class="ew-line-meta">
              {cueRun && <ReplyCue e={focusItem(cueRun)} compact />}
              <span class="ew-fold-ic" aria-hidden="true">
                <Icon name="unfold" size={11} />
              </span>
            </span>
          </button>
        </div>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          {mounted && (
          <div class="ew-body">
            <button class="ew-rail-hit" aria-label={`Collapse ${bucket.label}`} title={`Collapse ${bucket.label}`} onClick={collapse} />
            <button class="ew-bucket-head" aria-label={`Collapse ${bucket.label}`} title={`Collapse ${bucket.label}`} onClick={collapse}>
              <b>{bucket.label}</b>
              <span class="ew-fold-ic" aria-hidden="true">
                <Icon name="fold" size={11} />
              </span>
            </button>
            {bucket.clusters.map((r) => {
              const rk = clusterKey(r);
              return <PlaceRow key={rk} runKey={rk} gapKey={bucketGapKey} person={person} r={r} variant="rollup" />;
            })}
          </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Collapsible embeds & pictures inside an Elsewhere transcript (default EXPANDED, persisted across back-navigation):
 * - Clicking the embed/picture or left `⤡` handle smoothly folds it into `[⇕] [↗] <summary>` (pinned with `pinAnchor`).
 * - Clicking `[↗]` jumps to that message in its group/thread; pictures also carry a subtle corner button to zoom.
 */
function ElsewhereMedia({
  gapKey,
  person,
  place,
  title,
  m,
}: {
  gapKey: string;
  person: P.PersonView;
  place: string;
  title: string;
  m: P.MessageView;
}) {
  const [open, setOpen] = useHeldState(`${gapKey}:m:${m.id}`, true);
  const pics = m.attachments.filter((a) => isPicture(m, a));
  const otherAtts = m.attachments.filter((a) => !isPicture(m, a));
  const viewerPics = pics.map((a) => ({ url: a.url, name: a.name ?? undefined }));
  const mdCtx = mdContextOf(m.network);
  const md = (text: string) => ({ __html: renderMarkdown(text, mdCtx) });
  const label = mediaSummary(m);

  const toggle = (e: MouseEvent, next: boolean) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-media-morph'));
    setOpen(next);
  };

  return (
    <div class="ew-morph ew-media-morph">
      <div class={`ew-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
        <div class="ew-acc-in">
          <div class="ew-earlier-row ew-media-stub">
            <button
              class="ew-left-ic-btn"
              aria-expanded={false}
              aria-label={`Expand ${label}`}
              title={`Expand ${label}`}
              onClick={(e) => toggle(e, true)}
            >
              <Icon name="unfold" size={11} />
            </button>
            <button
              class="ew-go-btn"
              aria-label={`Open in ${title}`}
              title={`Open in ${title}`}
              onClick={() => follow(place, person.name, m.id)}
            >
              <Icon name="external" size={11} />
            </button>
            <button
              class="ew-earlier-toggle"
              aria-expanded={false}
              title={`Expand (${jumpKeyLabel()}+click to open in ${title})`}
              onMouseDown={preventModSelect}
              onClick={(e) => {
                if (jumpModPressed(e)) {
                  e.preventDefault();
                  follow(place, person.name, m.id);
                } else {
                  toggle(e, true);
                }
              }}
            >
              {label}
            </button>
          </div>
        </div>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <div
            class="ew-media-open"
            title={`Click to collapse (${jumpKeyLabel()}+click to open in ${title})`}
            onMouseDown={preventModSelect}
            onClick={(e) => {
              if (!clickOnBody(e)) return;
              if (jumpModPressed(e)) {
                e.preventDefault();
                follow(place, person.name, m.id);
              } else {
                toggle(e, false);
              }
            }}
          >
            <button
              class="ew-older-fold"
              aria-label={`Collapse ${label}`}
              title={`Collapse ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(e, false);
              }}
            >
              <Icon name="fold" size={11} />
              <span class="ew-older-stitch" aria-hidden="true" />
            </button>

            {pics.length > 0 && (
              <div class="ew-att-pics">
                {pics.map((a, i) => (
                  <div class="ew-att-pic" key={a.id}>
                    <img src={a.url} alt={a.alt ?? a.name ?? ''} width={a.width ?? undefined} height={a.height ?? undefined} loading="lazy" />
                    <button
                      class="ew-pic-zoom"
                      aria-label="View full size"
                      title="View full size"
                      onClick={(e) => {
                        e.stopPropagation();
                        openViewer(e, viewerPics, i);
                      }}
                    >
                      <Icon name="expand" size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {otherAtts.length > 0 && (
              <div class="ew-att-files">
                {otherAtts.map((a) => (
                  <span class="ew-att-file" key={a.id}>
                    <Icon name={a.kind === 'video' ? 'play' : a.kind === 'audio' ? 'volumeLow' : 'paperclip'} size={11} />
                    <span>{a.name || a.kind}</span>
                  </span>
                ))}
              </div>
            )}

            {m.embeds.map((e, idx) => (
              <div
                class="ew-embed embed-host"
                key={idx}
                style={e.color && /^#[0-9a-f]{6}$/i.test(e.color) ? { borderLeftColor: e.color } : undefined}
              >
                <RemovePreview m={m} />
                {(e.provider || e.author) && <small class="ew-embed-by">{[e.provider, e.author].filter(Boolean).join(' · ')}</small>}
                {e.title &&
                  (e.url && /^https?:\/\//i.test(e.url) ? (
                    <a class="ew-embed-title" href={e.url} target="_blank" rel="noreferrer noopener">
                      {e.title}
                    </a>
                  ) : (
                    <b class="ew-embed-title">{e.title}</b>
                  ))}
                {e.description && <div class="ew-embed-desc ew-md" dangerouslySetInnerHTML={md(e.description)} />}
                {e.fields && e.fields.length > 0 && (
                  <div class="ew-embed-fields">
                    {e.fields.map((f, fi) => (
                      <div class="ew-embed-field" key={fi}>
                        <b>{f.name}</b>
                        <div class="ew-md" dangerouslySetInnerHTML={md(f.value)} />
                      </div>
                    ))}
                  </div>
                )}
                {e.image && (
                  <div class="ew-att-pic ew-embed-pic">
                    <img src={e.image} alt={e.title ?? ''} loading="lazy" />
                    <button
                      class="ew-pic-zoom"
                      aria-label="View full size"
                      title="View full size"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openViewer(ev, [{ url: e.image!, name: e.title ?? undefined }], 0);
                      }}
                    >
                      <Icon name="expand" size={11} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Expanded list of completed voice stretches inside a DM gap, mirroring `PlaceTranscript`'s layout and interactions. */
function VoiceHistory({
  gapKey,
  runKey,
  person,
  r,
  onCollapse,
}: {
  gapKey: string;
  runKey: string;
  person: P.PersonView;
  r: PlaceRun;
  onCollapse: () => void;
}) {
  const [showEarlier, setShowEarlier] = useHeldState(`${gapKey}:e:${runKey}`, false);
  const earlierMounted = useEver(showEarlier);
  const target = focusItem(r);
  const title = elsewhereTitle(target);
  const hasEarlier = r.items.length > SHOWN;
  const earlierItems = hasEarlier ? r.items.slice(0, r.items.length - SHOWN) : [];
  const latestItems = hasEarlier ? r.items.slice(-SHOWN) : r.items;
  const dayStyle = pref('dayDivider') ?? 'date';
  const jump = () => follow(r.place, person.name);

  const collapsePlace = (e: MouseEvent) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-block'));
    onCollapse();
  };
  const toggleEarlier = (e: MouseEvent, next: boolean) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-morph-earlier'));
    setShowEarlier(next);
  };

  const renderSession = (s: P.ElsewhereView, onRowCollapse: (e: MouseEvent) => void) => {
    const from = s.voiceFrom ?? s.ts;
    const to = s.voiceTo ?? s.ts;
    const dur = voiceDuration(to - from);
    const range = sameDay(from, to) ? `${stamp(from, undefined, dayStyle)} – ${clock(to)}` : `${stamp(from, undefined, dayStyle)} – ${stamp(to, undefined, dayStyle)}`;
    return (
      <div class="ew-entry" key={s.messageId}>
        <div
          class="ew-msg ew-msg-fold"
          title={`${fullTime(from)} to ${fullTime(to)} (${jumpKeyLabel()}+click to open ${title})`}
          onMouseDown={preventModSelect}
          onClick={(e) => {
            if (!clickOnBody(e)) return;
            if (jumpModPressed(e)) {
              e.preventDefault();
              jump();
            } else {
              onRowCollapse(e);
            }
          }}
        >
          <button
            class="ew-go-btn"
            data-track="elsewhere voice jump"
            aria-label={`Open ${title}`}
            title={`Open ${title}`}
            onClick={(e) => {
              e.stopPropagation();
              jump();
            }}
          >
            <Icon name="external" size={11} />
          </button>
          <span class="ew-msg-who">{dur}</span>
          <span class="ew-msg-body">{s.others.length ? `with ${s.others.join(', ')}` : <i>solo</i>}</span>
          <span class="ew-msg-t">{range}</span>
        </div>
      </div>
    );
  };

  return (
    <div class="ew-body">
      <button class="ew-rail-hit" aria-label={`Collapse ${title}`} title={`Collapse ${title}`} onClick={collapsePlace} />
      {hasEarlier && (
        <div class="ew-morph ew-morph-earlier">
          <div class={`ew-acc ${!showEarlier ? 'open' : ''}`} aria-hidden={showEarlier}>
            <div class="ew-acc-in">
              <div class="ew-earlier-row">
                <button
                  class="ew-left-ic-btn"
                  aria-expanded={false}
                  aria-label={`Expand ${earlierItems.length} earlier ${earlierItems.length === 1 ? 'session' : 'sessions'}`}
                  title={`Expand ${earlierItems.length} earlier ${earlierItems.length === 1 ? 'session' : 'sessions'}`}
                  data-track="elsewhere earlier"
                  onClick={(e) => toggleEarlier(e, true)}
                >
                  <Icon name="unfold" size={11} />
                </button>
                <button class="ew-go-btn" data-track="elsewhere voice jump" aria-label={`Open ${title}`} title={`Open ${title}`} onClick={jump}>
                  <Icon name="external" size={11} />
                </button>
                <button
                  class="ew-earlier-toggle"
                  aria-expanded={false}
                  data-track="elsewhere earlier"
                  title={`Expand (${jumpKeyLabel()}+click to open ${title})`}
                  onMouseDown={preventModSelect}
                  onClick={(e) => {
                    if (jumpModPressed(e)) {
                      e.preventDefault();
                      jump();
                    } else {
                      toggleEarlier(e, true);
                    }
                  }}
                >
                  {earlierItems.length} earlier {earlierItems.length === 1 ? 'session' : 'sessions'} · {voiceDuration(voiceTotalMs(earlierItems))}
                </button>
              </div>
            </div>
          </div>
          <div class={`ew-acc ${showEarlier ? 'open' : ''}`} aria-hidden={!showEarlier}>
            <div class="ew-acc-in">
              {earlierMounted && (
                <div class="ew-msgs ew-older-list">
                  <button class="ew-older-fold" aria-label="Collapse earlier sessions" title="Collapse earlier sessions" onClick={(e) => toggleEarlier(e, false)}>
                    <Icon name="fold" size={11} />
                    <span class="ew-older-stitch" aria-hidden="true" />
                  </button>
                  {earlierItems.map((s) => renderSession(s, (e) => toggleEarlier(e, false)))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      <div class="ew-msgs">{latestItems.map((s) => renderSession(s, collapsePlace))}</div>
    </div>
  );
}

/**
 * Flat transcript for one place inside a soft borderless veil:
 * - Interleaves concise context from other participants (from the preloaded timeline) when available.
 * - Renders formatted inline markdown and default-expanded collapsible embeds/pictures on any message.
 * - Earlier messages stub has `[⇕] [↗] N earlier messages`: clicking `[↗]` opens the chat and multi-highlights all
 *   of those earlier messages; clicking `[⇕]` or the text expands them in place at the exact same indentation.
 * - Every message row has `[↗]` on the left to jump to that exact message; clicking anywhere else on the message
 *   collapses its section (or jumps when holding the configured Shift/Ctrl/Alt modifier).
 */
function PlaceTranscript({
  gapKey,
  runKey,
  person,
  r,
  cueKind,
  hideSub = false,
  onCollapse,
}: {
  gapKey: string;
  runKey?: string;
  person: P.PersonView;
  r: PlaceRun;
  cueKind: ReplyCueKind;
  hideSub?: boolean;
  onCollapse: () => void;
}) {
  const [showEarlier, setShowEarlier] = useHeldState(`${gapKey}:e:${runKey ?? r.place}`, false);
  const earlierMounted = useEver(showEarlier);
  const first = person.name.split(' ')[0];
  const target = focusItem(r);
  const title = elsewhereTitle(target);
  const shownTitle = target.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const sub = target.placeKind === 'mail-thread' ? (target.others.length ? `with ${target.others.join(', ')}` : '') : (target.space ?? '');
  const hasEarlier = r.items.length > SHOWN;
  const earlierItems = hasEarlier ? r.items.slice(0, r.items.length - SHOWN) : [];
  const latestItems = hasEarlier ? r.items.slice(-SHOWN) : r.items;
  const noun = elsewhereNoun(earlierItems, earlierItems.length);
  const bodyTint = cueKind === 'direct' ? 'ew-body-direct' : cueKind === 'odds' ? 'ew-body-odds' : '';

  // Subscribe to the preloaded group/thread timeline so embeds, pictures, and context appear automatically.
  const tkey = target.placeKind === 'feed' ? null : timelineKey('c', r.place);
  if (tkey) timelineRev(tkey).value;
  identitiesRev.value;
  accountsRev.value;
  const timelineMsgs = tkey ? timelines.get(tkey)?.messages : undefined;
  const msgById = new Map<string, P.MessageView>();
  if (timelineMsgs) for (const m of timelineMsgs) msgById.set(m.id, m);

  const mdCtx = mdContextOf(target.network ?? 'discord');
  const allOwnIds = new Set(r.items.map((x) => x.messageId));
  const earlierEntries = hasEarlier ? transcriptWithContext(earlierItems, timelineMsgs, { excludeIds: allOwnIds }) : [];
  const earlierUsedIds = new Set(earlierEntries.filter((e) => e.kind === 'context').map((e) => e.message.id));
  const latestEntries = transcriptWithContext(latestItems, timelineMsgs, {
    afterTs: hasEarlier ? earlierItems[earlierItems.length - 1].ts : undefined,
    excludeIds: new Set([...allOwnIds, ...earlierUsedIds]),
  });

  const jumpEarlier = () => {
    if (!earlierItems.length) return;
    const anchor = earlierItems[Math.floor(earlierItems.length / 2)];
    follow(
      r.place,
      person.name,
      anchor.messageId,
      earlierItems.map((x) => x.messageId),
    );
  };

  const renderEntry = (entry: ReturnType<typeof transcriptWithContext>[number], onRowCollapse: (e: MouseEvent) => void) => {
    const isCtx = entry.kind === 'context';
    const msgId = isCtx ? entry.message.id : entry.item.messageId;
    const fullMsg = isCtx ? entry.message : msgById.get(msgId);
    const who = isCtx ? authorName(entry.message.authorId).split(' ')[0] : first;
    const rawText = isCtx ? oneLine(entry.message.body) : (entry.item.excerpt ?? fullMsg?.body ?? '');
    const hasMedia = !!fullMsg && (fullMsg.embeds.length > 0 || fullMsg.attachments.length > 0);
    const ts = isCtx ? entry.message.ts : entry.item.ts;
    const rk = isCtx ? null : replyKindOf(entry.item);
    const hi = !isCtx && (entry.item.awaits || entry.item.why === 'reply' || entry.item.why === 'mention' || entry.item.why === 'continuation');

    return (
      <div class="ew-entry" key={isCtx ? `ctx:${msgId}` : msgId}>
        <div
          class={`ew-msg ew-msg-fold ${isCtx ? 'ew-msg-ctx' : ''} ${hi ? 'hi' : ''}`}
          title={`Click to collapse (${jumpKeyLabel()}+click to open in ${title})`}
          onMouseDown={preventModSelect}
          onClick={(e) => {
            if (!clickOnBody(e)) return;
            if (jumpModPressed(e)) {
              e.preventDefault();
              follow(r.place, person.name, msgId);
            } else {
              onRowCollapse(e);
            }
          }}
        >
          <button
            class={`ew-go-btn ${goTint(rk)}`}
            data-track="elsewhere message jump"
            aria-label={`Open message in ${title}`}
            title={`Open message in ${title}`}
            onClick={(e) => {
              e.stopPropagation();
              follow(r.place, person.name, msgId);
            }}
          >
            <Icon name="external" size={11} />
          </button>
          <span class="ew-msg-who">{who}:</span>
          {rawText ? (
            <span class="ew-msg-body ew-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(rawText, mdCtx) }} />
          ) : (
            <span class="ew-msg-body">{hasMedia ? <i>{mediaSummary(fullMsg!)}</i> : <i>no text</i>}</span>
          )}
          <span class="ew-msg-t">{stamp(ts, undefined, pref('dayDivider') ?? 'date')}</span>
        </div>
        {hasMedia && <ElsewhereMedia gapKey={gapKey} person={person} place={r.place} title={title} m={fullMsg!} />}
      </div>
    );
  };

  const collapsePlace = (e: MouseEvent) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-block'));
    onCollapse();
  };
  const toggleEarlier = (e: MouseEvent, next: boolean) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-morph-earlier'));
    setShowEarlier(next);
  };

  return (
    <div class={`ew-body ${bodyTint}`}>
      <button class="ew-rail-hit" aria-label={`Collapse ${shownTitle}`} title={`Collapse ${shownTitle}`} onClick={collapsePlace} />
      {!hideSub && sub && <div class="ew-sub-note">{sub}</div>}
      {hasEarlier && (
        <div class="ew-morph ew-morph-earlier">
          <div class={`ew-acc ${!showEarlier ? 'open' : ''}`} aria-hidden={showEarlier}>
            <div class="ew-acc-in">
              <div class="ew-earlier-row">
                <button
                  class="ew-left-ic-btn"
                  aria-expanded={false}
                  aria-label={`Expand ${earlierItems.length} earlier ${noun}`}
                  title={`Expand ${earlierItems.length} earlier ${noun}`}
                  data-track="elsewhere earlier"
                  onClick={(e) => toggleEarlier(e, true)}
                >
                  <Icon name="unfold" size={11} />
                </button>
                <button
                  class="ew-go-btn"
                  data-track="elsewhere earlier jump"
                  aria-label={`Open ${earlierItems.length} earlier ${noun} in ${title}`}
                  title={`Open & highlight ${earlierItems.length} earlier ${noun} in ${title}`}
                  onClick={jumpEarlier}
                >
                  <Icon name="external" size={11} />
                </button>
                <button
                  class="ew-earlier-toggle"
                  aria-expanded={false}
                  data-track="elsewhere earlier"
                  title={`Expand (${jumpKeyLabel()}+click to open & highlight in ${title})`}
                  onMouseDown={preventModSelect}
                  onClick={(e) => {
                    if (jumpModPressed(e)) {
                      e.preventDefault();
                      jumpEarlier();
                    } else {
                      toggleEarlier(e, true);
                    }
                  }}
                >
                  {earlierItems.length} earlier {noun}
                </button>
              </div>
            </div>
          </div>
          <div class={`ew-acc ${showEarlier ? 'open' : ''}`} aria-hidden={!showEarlier}>
            <div class="ew-acc-in">
              {earlierMounted && (
              <div class="ew-msgs ew-older-list">
                <button
                  class="ew-older-fold"
                  aria-label="Collapse earlier messages"
                  title="Collapse earlier messages"
                  onClick={(e) => toggleEarlier(e, false)}
                >
                  <Icon name="fold" size={11} />
                  <span class="ew-older-stitch" aria-hidden="true" />
                </button>
                {earlierEntries.map((entry) => renderEntry(entry, (e) => toggleEarlier(e, false)))}
              </div>
              )}
            </div>
          </div>
        </div>
      )}
      <div class="ew-msgs">{latestEntries.map((entry) => renderEntry(entry, collapsePlace))}</div>
    </div>
  );
}

/**
 * Contiguous run of quieter messages folded using the same soft-veil accordion & pinAnchor mechanism as ElsewhereRows.
 * Clicking the collapsed 1-line stub expands smoothly downward in place; "Fold quieter" folds it back.
 */
export function QuietRunFold({
  runKey,
  count,
  authors,
  children,
}: {
  runKey: string;
  count: number;
  authors: readonly string[];
  children: ComponentChildren;
}) {
  const [open, setOpen] = useHeldState(runKey, false);
  const mounted = useEver(open);
  const names = authors.length <= 2 ? authors.join(', ') : `${authors.slice(0, 2).join(', ')} +${authors.length - 2}`;
  const toggle = (next: boolean) => (e: MouseEvent) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.ew-morph'));
    setOpen(next);
  };
  return (
    <div class="elsewhere ew-quiet-wrap" data-quiet-run={runKey}>
      <div class={`ew-block ew-morph ew-veil ${open ? 'ew-open' : ''}`}>
        <div class={`ew-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
          <div class="ew-acc-in">
            <button type="button" class="ew-line" aria-expanded={false} data-track="quiet run open" onClick={toggle(true)}>
              <span class="ew-line-main">
                <b>{count} quieter messages</b>
                {names ? ` · ${names}` : ''}
              </span>
              <span class="ew-line-meta">
                <span class="ew-fold-ic" aria-hidden="true">
                  <Icon name="unfold" size={11} />
                </span>
              </span>
            </button>
          </div>
        </div>
        <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
          <div class="ew-acc-in">
            {mounted && (
              <div class="ew-quiet-body">
                {children}
                <button type="button" class="ew-link ew-fold-quiet" data-track="quiet run fold" onClick={toggle(false)}>
                  <Icon name="fold" size={10} /> Fold {count} quieter messages
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
