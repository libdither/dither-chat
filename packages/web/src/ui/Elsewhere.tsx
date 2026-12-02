/**
 * Unified inline elsewhere UI (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"):
 *
 * Whisper + Switchable on a soft borderless veil — no top-bar icon, no global toggle, no vertical sidebars:
 * - At most one newest awaiting relevant message (plus any explicitly pinned `'open'` places) peeks inside a
 *   barely-there rounded veil (`Nix + Rust  kai: …  ↩ @ 48m  ⇕`) with dither-chat's reply-need cue (warm orange
 *   for direct @mention/reply, muted accent with conversation odds otherwise).
 * - Unfolding smoothly expands that soft veil around the transcript without duplicating preview text; inner
 *   dropdowns ("N earlier messages", time chapters, "+N quieter") morph directly into their rows.
 * - Clicking any message jumps straight to that exact message in its group/thread (ignoring text selection), while
 *   the crisp `⤡` fold icon, header, or left veil margin collapses the block back down cleanly.
 * - Everything else in the inter-DM gap collapses onto one muted soft-veiled line whose accordion flips between
 *   `By group` and `By time`.
 */
import type * as P from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import { ago, fullTime, since, stamp } from '../format.ts';
import {
  elsewhereNoun,
  elsewhereTitle,
  focusItem,
  placeRuns,
  rollupSummary,
  splitWhisper,
  timeBuckets,
  type PlaceRun,
  type TimeBucket,
} from '../elsewhere.ts';
import { chosenRung } from '../mail/chats.ts';
import { mailRev, openChat, toast } from '../state.ts';
import { useMenu, type MenuSpec } from './ContextMenu.tsx';
import { NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { choose, follow } from './MailChat.tsx';
import './elsewhere.css';

/** Messages an unfolded place transcript shows before offering an in-place earlier-messages morph. */
const SHOWN = 3;

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function PlaceKindIcon({ e, size = 12 }: { e: Pick<P.ElsewhereView, 'placeKind' | 'title' | 'network'>; size?: number }) {
  if (e.placeKind === 'mail-thread') return <Icon name="mail" size={size} />;
  if (e.placeKind === 'feed' && e.network) return <NetGlyph network={e.network} size={size} />;
  return <Icon name={e.title.startsWith('#') ? 'hash' : 'groups'} size={size} />;
}

const dotKind = (e: Pick<P.ElsewhereView, 'placeKind'>) =>
  e.placeKind === 'mail-thread' ? 'mail' : e.placeKind === 'feed' ? 'feed' : 'group';

/** One-line preview text stripped of newlines for scannable quiet lines. */
const oneLine = (s: string | undefined) => (s ? s.replace(/\s+/g, ' ').trim() : '');

/** Whether a click on a message row should jump (ignore text selection or clicks on nested buttons). */
function clickJumps(e: MouseEvent): boolean {
  if (window.getSelection()?.toString()) return false;
  const el = e.target as HTMLElement | null;
  return !el?.closest('button, a');
}

type ReplyCueKind = 'direct' | 'odds' | null;

function replyKindOf(e: Pick<P.ElsewhereView, 'awaits' | 'why'>): ReplyCueKind {
  if (!e.awaits) return null;
  return e.why === 'mention' || e.why === 'reply' ? 'direct' : 'odds';
}

const veilTint = (kind: ReplyCueKind) => (kind === 'direct' ? 'ew-veil-direct' : kind === 'odds' ? 'ew-veil-odds' : '');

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

/**
 * Everything a person wrote elsewhere (groups, channels, multi-person email threads and public posts) across an
 * inter-DM gap, drawn on soft borderless veils as a switchable rollup + whisper row(s).
 */
export function ElsewhereRows({ view, person, items }: { view: string; person: P.PersonView; items: P.ElsewhereView[] }) {
  mailRev.value; // rungs live in db.mail
  const [rollupOpen, setRollupOpen] = useState(false);
  const [mode, setMode] = useState<'group' | 'time'>('group');
  const [quieterOpen, setQuieterOpen] = useState(false);

  const runs = placeRuns(items);
  const hidden = runs.filter((r) => chosenRung(view, r.place)?.rung === 'hidden');
  const visible = runs.filter((r) => !hidden.includes(r));
  const rungOf = (r: PlaceRun) => chosenRung(view, r.place)?.rung;

  if (!visible.length && !hidden.length) return null;

  const { whispers, rollupItems, rollupRuns, primaryRuns, quieterRuns } = splitWhisper(visible, rungOf);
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
    <div class="elsewhere" role="group" aria-label={`What ${person.name} wrote elsewhere`}>
      {rollupItems.length > 0 &&
        (singleDirect ? (
          <RollupPlaceRow view={view} person={person} r={rollupRuns[0]} rung={rungOf(rollupRuns[0])} quietLead />
        ) : (
          <div class={`ew-block ew-veil ${rollupOpen ? 'ew-open' : ''}`}>
            <button
              class={`ew-line ${rollupOpen ? 'ew-head-open' : ''}`}
              aria-expanded={rollupOpen}
              data-track="elsewhere rollup"
              onClick={() => setRollupOpen(!rollupOpen)}
            >
              <span class="ew-dots" aria-hidden="true">
                {rollupRuns.slice(0, 4).map((r) => (
                  <i key={r.place} class={`ew-dot ew-dot-${dotKind(r.row.e)} ${r.row.waits ? 'waits' : ''}`} />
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
                <div class="ew-body">
                  <button
                    class="ew-rail-hit"
                    aria-label="Collapse activity"
                    title="Collapse activity"
                    onClick={() => setRollupOpen(false)}
                  />
                  {canSwitch && (
                    <div class="ew-switch-bar">
                      <span class="ew-switch-lbl">Activity in this gap</span>
                      <span class="ew-switch" role="tablist" aria-label="Group activity view">
                        <button
                          role="tab"
                          aria-selected={mode === 'group'}
                          class={`ew-link ${mode === 'group' ? 'on' : ''}`}
                          data-track="elsewhere mode group"
                          onClick={() => setMode('group')}
                        >
                          By group
                        </button>
                        <span aria-hidden="true">·</span>
                        <button
                          role="tab"
                          aria-selected={mode === 'time'}
                          class={`ew-link ${mode === 'time' ? 'on' : ''}`}
                          data-track="elsewhere mode time"
                          onClick={() => setMode('time')}
                        >
                          By time
                        </button>
                      </span>
                    </div>
                  )}

                  {mode === 'group' ? (
                    <>
                      {primaryRuns.map((r) => (
                        <RollupPlaceRow key={r.place} view={view} person={person} r={r} rung={rungOf(r)} />
                      ))}
                      {quieterRuns.length > 0 && (
                        <div class="ew-morph">
                          <div class={`ew-acc ${!quieterOpen ? 'open' : ''}`} aria-hidden={quieterOpen}>
                            <div class="ew-acc-in">
                              <button
                                class="ew-line"
                                aria-expanded={false}
                                data-track="elsewhere quieter"
                                onClick={() => setQuieterOpen(true)}
                              >
                                <span class="ew-dots" aria-hidden="true">
                                  {quieterRuns.slice(0, 4).map((r) => (
                                    <i key={r.place} class={`ew-dot ew-dot-${dotKind(r.row.e)}`} />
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
                              {quieterRuns.map((r) => (
                                <RollupPlaceRow key={r.place} view={view} person={person} r={r} rung={rungOf(r)} />
                              ))}
                              <button class="ew-link ew-fold-quiet" data-track="elsewhere quieter fold" onClick={() => setQuieterOpen(false)}>
                                <Icon name="fold" size={10} /> Fold quieter
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    buckets.map((b) => <TimeBucketRow key={b.key} person={person} bucket={b} />)
                  )}
                </div>
              </div>
            </div>
          </div>
        ))}

      {whispers.map((r) => (
        <WhisperRow key={r.place} view={view} person={person} r={r} rung={rungOf(r)} />
      ))}

      {hidden.length > 0 && (
        <div class="elsewhere-hidden">
          {counted(hidden.length, 'hidden place')} ·{' '}
          <button class="ew-link" data-track="elsewhere show hidden" onClick={() => hidden.forEach((r) => void choose(view, r.place, null))}>
            Show
          </button>
        </div>
      )}
    </div>
  );
}

/** One quiet whisper row with a soft borderless veil (both folded and unfolded), reply-need cue, and in-place transcript. */
function WhisperRow({
  view,
  person,
  r,
  rung,
}: {
  view: string;
  person: P.PersonView;
  r: PlaceRun;
  rung: P.Rung | undefined;
}) {
  const [open, setOpen] = useState(false);
  const first = person.name.split(' ')[0];
  const target = focusItem(r);
  const title = elsewhereTitle(target);
  const shownTitle = target.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const sub = target.placeKind === 'mail-thread' ? (target.others.length ? `with ${target.others.join(', ')}` : '') : (target.space ?? '');
  const preview = oneLine(target.excerpt);
  const cueKind = replyKindOf(target);
  const menu = useMenu(() => placeMenu(view, person, r, title, target.messageId));

  return (
    <div class={`ew-block ew-veil ${veilTint(cueKind)} ${open ? 'ew-open' : ''}`} {...menu}>
      <div class={`ew-whisper ${open ? 'ew-head-open' : ''}`}>
        <button
          class="ew-jump"
          data-track="elsewhere jump"
          title={`Open ${title}${target.space ? ` · ${target.space}` : ''}`}
          onClick={() => follow(r.place, person.name, target.messageId)}
        >
          <PlaceKindIcon e={target} size={11} />
          <span class="ew-place">{shownTitle}</span>
        </button>
        <button
          class="ew-whisper-toggle"
          aria-expanded={open}
          data-track={open ? 'elsewhere close' : 'elsewhere open'}
          title={open ? 'Collapse' : `${person.name} in ${title}, ${fullTime(target.ts)}`}
          onClick={() => setOpen(!open)}
        >
          {open ? (
            <span class="ew-whisper-sub">{sub}</span>
          ) : (
            <span class="ew-whisper-text">
              <b>{first}:</b> {preview || <i>no text</i>}
            </span>
          )}
          <span class="ew-line-meta">
            <ReplyCue e={target} />
            <span class="ew-fold-ic" aria-hidden="true">
              <Icon name={open ? 'fold' : 'unfold'} size={11} />
            </span>
          </span>
        </button>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <PlaceTranscript
            view={view}
            person={person}
            r={r}
            rung={rung}
            cueKind={cueKind}
            hideSub
            onCollapse={() => setOpen(false)}
          />
        </div>
      </div>
    </div>
  );
}

/** One quiet muted place line (inside "By group", or standalone with a soft veil when it is the sole quiet place in the gap). */
function RollupPlaceRow({
  view,
  person,
  r,
  rung,
  quietLead = false,
}: {
  view: string;
  person: P.PersonView;
  r: PlaceRun;
  rung: P.Rung | undefined;
  quietLead?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const target = focusItem(r);
  const title = elsewhereTitle(target);
  const shownTitle = target.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const preview = oneLine(target.excerpt);
  const noun = elsewhereNoun(r.items, r.items.length);
  const cueKind = replyKindOf(target);
  const menu = useMenu(() => placeMenu(view, person, r, title, target.messageId));
  const veiled = quietLead || open;

  return (
    <div class={`ew-block ${veiled ? `ew-veil ${veilTint(cueKind)}` : ''} ${open ? 'ew-open' : ''}`} {...menu}>
      <button
        class={`ew-line ${open ? 'ew-head-open' : ''}`}
        aria-expanded={open}
        data-track={open ? 'elsewhere close' : 'elsewhere open'}
        title={open ? 'Collapse' : `${person.name} in ${title}, ${fullTime(target.ts)}`}
        onClick={() => setOpen(!open)}
      >
        <span class="ew-dots" aria-hidden="true">
          <i class={`ew-dot ew-dot-${dotKind(target)} ${r.row.waits ? 'waits' : ''}`} />
        </span>
        <span class="ew-line-main">
          {quietLead ? (
            <>
              {r.items.length} {noun} in {shownTitle}
            </>
          ) : (
            <>
              <b>{shownTitle}</b> · {r.items.length} {noun}
            </>
          )}
        </span>
        {!quietLead && !open && preview && <span class="ew-line-excerpt">{preview}</span>}
        <span class="ew-line-meta">
          {quietLead ? <ReplyCue e={target} compact /> : <ReplyCue e={target} />}
          <span class="ew-fold-ic" aria-hidden="true">
            <Icon name={open ? 'fold' : 'unfold'} size={11} />
          </span>
        </span>
      </button>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <PlaceTranscript view={view} person={person} r={r} rung={rung} cueKind={cueKind} onCollapse={() => setOpen(false)} />
        </div>
      </div>
    </div>
  );
}

/** One chronological time chapter inside "By time" — morphs into the messages; click a message to jump, click header/margin/fold icon to collapse. */
function TimeBucketRow({ person, bucket }: { person: P.PersonView; bucket: TimeBucket }) {
  const [open, setOpen] = useState(false);
  return (
    <div class={`ew-block ew-morph ${open ? 'ew-veil ew-open' : ''}`}>
      <div class={`ew-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
        <div class="ew-acc-in">
          <button class="ew-line" aria-expanded={false} data-track="elsewhere bucket" onClick={() => setOpen(true)}>
            <span class="ew-line-main">
              <b>{bucket.label}</b> · {rollupSummary(bucket.items, bucket.runs, Date.now(), false)}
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
          <div class="ew-body">
            <button class="ew-rail-hit" aria-label={`Collapse ${bucket.label}`} title={`Collapse ${bucket.label}`} onClick={() => setOpen(false)} />
            <button class="ew-bucket-head" aria-label={`Collapse ${bucket.label}`} title={`Collapse ${bucket.label}`} onClick={() => setOpen(false)}>
              <b>{bucket.label}</b>
              <span class="ew-fold-ic" aria-hidden="true">
                <Icon name="fold" size={11} />
              </span>
            </button>
            <div class="ew-msgs">
              {bucket.items.map((x) => {
                const title = elsewhereTitle(x);
                const shown = x.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
                return (
                  <div
                    class={`ew-msg ew-msg-jump ${x.awaits || x.why === 'reply' || x.why === 'mention' ? 'hi' : ''}`}
                    key={x.messageId}
                    title={`Open message in ${title}`}
                    onClick={(e) => {
                      if (clickJumps(e)) follow(x.place, person.name, x.messageId);
                    }}
                  >
                    <span class="ew-msg-place">{shown}:</span>
                    <span class="ew-msg-body">{oneLine(x.excerpt) || <i>no text</i>}</span>
                    <ReplyCue e={x} compact />
                    <span class="ew-msg-t">{stamp(x.ts)}</span>
                    <span class="ew-jump-ic" aria-hidden="true">
                      <Icon name="external" size={10} />
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Flat transcript for one place inside a soft borderless veil:
 * - Clicking any message jumps straight to that exact message in the group/thread (with `Back to <name>`).
 * - Earlier messages morph IN PLACE (the "N earlier messages" stub turns into the messages themselves); clicking the
 *   subtle left gutter or the `⤡` fold icon contracts them back down without conflicting with jumping.
 * - Clicking the header, its `⤡` icon, or the soft veil's left margin collapses the place back to its 1-line whisper.
 */
function PlaceTranscript({
  view,
  person,
  r,
  rung,
  cueKind,
  hideSub = false,
  onCollapse,
}: {
  view: string;
  person: P.PersonView;
  r: PlaceRun;
  rung: P.Rung | undefined;
  cueKind: ReplyCueKind;
  hideSub?: boolean;
  onCollapse: () => void;
}) {
  const [showEarlier, setShowEarlier] = useState(false);
  const first = person.name.split(' ')[0];
  const target = focusItem(r);
  const title = elsewhereTitle(target);
  const shownTitle = target.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const sub = target.placeKind === 'mail-thread' ? (target.others.length ? `with ${target.others.join(', ')}` : '') : (target.space ?? '');
  const hasEarlier = r.items.length > SHOWN;
  const earlier = hasEarlier ? r.items.slice(0, r.items.length - SHOWN) : [];
  const latest = hasEarlier ? r.items.slice(-SHOWN) : r.items;
  const noun = elsewhereNoun(earlier, earlier.length);
  const pinned = rung === 'open';
  const bodyTint = cueKind === 'direct' ? 'ew-body-direct' : cueKind === 'odds' ? 'ew-body-odds' : '';

  return (
    <div class={`ew-body ${bodyTint}`}>
      <button class="ew-rail-hit" aria-label={`Collapse ${shownTitle}`} title={`Collapse ${shownTitle}`} onClick={onCollapse} />
      {!hideSub && sub && <div class="ew-sub-note">{sub}</div>}
      {hasEarlier && (
        <div class="ew-morph">
          <div class={`ew-acc ${!showEarlier ? 'open' : ''}`} aria-hidden={showEarlier}>
            <div class="ew-acc-in">
              <button
                class="ew-line ew-earlier-btn"
                aria-expanded={false}
                data-track="elsewhere earlier"
                onClick={() => setShowEarlier(true)}
              >
                <span class="ew-fold-ic" aria-hidden="true">
                  <Icon name="unfold" size={11} />
                </span>
                <span class="ew-line-main">
                  {earlier.length} earlier {noun}
                </span>
              </button>
            </div>
          </div>
          <div class={`ew-acc ${showEarlier ? 'open' : ''}`} aria-hidden={!showEarlier}>
            <div class="ew-acc-in">
              <div class="ew-msgs ew-older-list">
                <button
                  class="ew-older-rail"
                  aria-label="Collapse earlier messages"
                  title="Collapse earlier messages"
                  onClick={() => setShowEarlier(false)}
                />
                {earlier.map((x, idx) => (
                  <div
                    class="ew-msg ew-msg-jump"
                    key={x.messageId}
                    title={`Open message in ${title}`}
                    onClick={(e) => {
                      if (clickJumps(e)) follow(r.place, person.name, x.messageId);
                    }}
                  >
                    <span class="ew-msg-who">{first}:</span>
                    <span class="ew-msg-body">{x.excerpt ?? <i>no text</i>}</span>
                    <span class="ew-msg-t">{stamp(x.ts)}</span>
                    <span class="ew-jump-ic" aria-hidden="true">
                      <Icon name="external" size={10} />
                    </span>
                    {idx === 0 && (
                      <button
                        class="ew-fold-btn"
                        aria-label="Collapse earlier messages"
                        title="Collapse earlier messages"
                        onClick={() => setShowEarlier(false)}
                      >
                        <Icon name="fold" size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
      <div class="ew-msgs">
        {latest.map((x) => (
          <div
            class={`ew-msg ew-msg-jump ${x.awaits || x.why === 'reply' || x.why === 'mention' || x.why === 'continuation' ? 'hi' : ''}`}
            key={x.messageId}
            title={`Open message in ${title}`}
            onClick={(e) => {
              if (clickJumps(e)) follow(r.place, person.name, x.messageId);
            }}
          >
            <span class="ew-msg-who">{first}:</span>
            <span class="ew-msg-body">{x.excerpt ?? <i>no text</i>}</span>
            <span class="ew-msg-t">{stamp(x.ts)}</span>
            <span class="ew-jump-ic" aria-hidden="true">
              <Icon name="external" size={10} />
            </span>
          </div>
        ))}
      </div>
      <div class="ew-actions">
        <button
          class={`ew-link ${cueKind === 'direct' ? 'direct-go' : 'go'}`}
          data-track="elsewhere answer"
          onClick={() => follow(r.place, person.name, target.messageId)}
        >
          {target.awaits ? `Answer in ${shownTitle}` : `Open ${shownTitle}`} <Icon name="chevronRight" size={11} />
        </button>
        <span aria-hidden="true">·</span>
        <button
          class={`ew-link ${pinned ? 'on' : ''}`}
          data-track="elsewhere always"
          aria-pressed={pinned}
          onClick={() => void choose(view, r.place, pinned ? null : 'open')}
        >
          {pinned ? 'Always shown' : 'Always show'}
        </button>
        <span aria-hidden="true">·</span>
        <button class="ew-link" data-track="elsewhere hide row" onClick={() => hideWithUndo(view, r.place, title)}>
          Hide
        </button>
      </div>
    </div>
  );
}

function hideWithUndo(view: string, place: string, title: string) {
  const was = chosenRung(view, place);
  void choose(view, place, 'hidden').then(
    (ok) =>
      ok &&
      toast({
        kind: 'info',
        title: 'Hidden in this chat',
        body: title,
        action: () => void choose(view, place, was?.rung ?? null),
        actionLabel: 'Undo',
        chat: openChat(),
      }),
  );
}

function placeMenu(view: string, person: P.PersonView, r: PlaceRun, title: string, msgId: string): MenuSpec {
  return {
    track: 'elsewhere menu',
    head: title,
    items: [
      { label: `Open in ${title}`, icon: 'external', track: 'open', run: () => follow(r.place, person.name, msgId) },
      { label: 'Hide in this chat', icon: 'eyeOff', track: 'hide', run: () => hideWithUndo(view, r.place, title) },
    ],
  };
}
