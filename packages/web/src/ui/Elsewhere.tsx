/**
 * Unified inline elsewhere UI (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"):
 *
 * Whisper + Switchable — no top-bar icon, no global toggle, no loud boxed cards:
 * - At most one newest awaiting relevant message (plus any explicitly pinned `'open'` places) peeks as a whisper-quiet
 *   1-line hairline quote (`│ Nix + Rust · kai: … · 4:50 PM ⌄`) that smoothly unfolds into a flat transcript.
 * - Everything else in the inter-DM gap (even dozens of messages across weeks and groups/emails/feeds) collapses into
 *   one quiet muted line (`••• Nov 12 – Today · 46 messages across 6 places ⌄`) whose accordion lets you flip in place
 *   between `By group` and `By time`.
 */
import type * as P from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import { ago, fullTime, stamp } from '../format.ts';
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

/** Messages an unfolded place transcript shows before offering an earlier-messages accordion. */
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

/**
 * Everything a person wrote elsewhere (groups, channels, multi-person email threads and public posts) across an
 * inter-DM gap, drawn as a quiet switchable rollup + whisper hairline quote(s).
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
  // Single place in a single time bucket (e.g. "1 message in Nix Development"): open straight into its transcript.
  const singleDirect = rollupRuns.length === 1 && buckets.length <= 1;
  const canSwitch = rollupRuns.length > 1 || buckets.length > 1;
  const quieterItems = quieterRuns.flatMap((r) => r.items);

  return (
    <div class="elsewhere" role="group" aria-label={`What ${person.name} wrote elsewhere`}>
      {rollupItems.length > 0 &&
        (singleDirect ? (
          <RollupPlaceRow
            view={view}
            person={person}
            r={rollupRuns[0]}
            rung={rungOf(rollupRuns[0])}
            quietLead
          />
        ) : (
          <div class="ew-block">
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
                <span class="ew-chev" aria-hidden="true">
                  <Icon name="chevronDown" size={11} />
                </span>
              </span>
            </button>
            <div class={`ew-acc ${rollupOpen ? 'open' : ''}`} aria-hidden={!rollupOpen}>
              <div class="ew-acc-in">
                <div class="ew-indent">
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
                        <>
                          <button
                            class={`ew-line ${quieterOpen ? 'ew-head-open' : ''}`}
                            aria-expanded={quieterOpen}
                            data-track="elsewhere quieter"
                            onClick={() => setQuieterOpen(!quieterOpen)}
                          >
                            <span class="ew-dots" aria-hidden="true">
                              {quieterRuns.slice(0, 4).map((r) => (
                                <i key={r.place} class={`ew-dot ew-dot-${dotKind(r.row.e)}`} />
                              ))}
                            </span>
                            <span class="ew-line-main">+{rollupSummary(quieterItems, quieterRuns, Date.now(), false)}</span>
                            <span class="ew-line-meta">
                              <span class="ew-chev" aria-hidden="true">
                                <Icon name="chevronDown" size={11} />
                              </span>
                            </span>
                          </button>
                          <div class={`ew-acc ${quieterOpen ? 'open' : ''}`} aria-hidden={!quieterOpen}>
                            <div class="ew-acc-in">
                              {quieterRuns.map((r) => (
                                <RollupPlaceRow key={r.place} view={view} person={person} r={r} rung={rungOf(r)} />
                              ))}
                            </div>
                          </div>
                        </>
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

/** One quiet whisper hairline quote (no card box, no purple fill) that smoothly unfolds into a flat transcript. */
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
  const preview = oneLine(target.excerpt);
  const menu = useMenu(() => placeMenu(view, person, r, title, target.messageId));

  return (
    <div class="ew-block" {...menu}>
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
          title={`${person.name} in ${title}, ${fullTime(target.ts)}`}
          onClick={() => setOpen(!open)}
        >
          <span class="ew-whisper-text">
            <b>{first}:</b> {preview || <i>no text</i>}
          </span>
          <span class="ew-line-meta">
            <span>{ago(target.ts)}</span>
            <span class="ew-chev" aria-hidden="true">
              <Icon name="chevronDown" size={11} />
            </span>
          </span>
        </button>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <PlaceTranscript view={view} person={person} r={r} rung={rung} />
        </div>
      </div>
    </div>
  );
}

/** One quiet muted place line (inside "By group", or standalone when there is only one quiet place in the gap). */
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
  const menu = useMenu(() => placeMenu(view, person, r, title, target.messageId));

  return (
    <div class="ew-block" {...menu}>
      <button
        class={`ew-line ${open ? 'ew-head-open' : ''}`}
        aria-expanded={open}
        data-track={open ? 'elsewhere close' : 'elsewhere open'}
        title={`${person.name} in ${title}, ${fullTime(target.ts)}`}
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
        {!quietLead && preview && <span class="ew-line-excerpt">{preview}</span>}
        <span class="ew-line-meta">
          {r.row.waits && !quietLead && <span class="ew-wait-txt">reply</span>}
          {!quietLead && <span>{ago(target.ts)}</span>}
          <span class="ew-chev" aria-hidden="true">
            <Icon name="chevronDown" size={11} />
          </span>
        </span>
      </button>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <PlaceTranscript view={view} person={person} r={r} rung={rung} />
        </div>
      </div>
    </div>
  );
}

/** One chronological time chapter inside the "By time" rollup view. */
function TimeBucketRow({ person, bucket }: { person: P.PersonView; bucket: TimeBucket }) {
  const [open, setOpen] = useState(false);
  return (
    <div class="ew-block">
      <button
        class={`ew-line ${open ? 'ew-head-open' : ''}`}
        aria-expanded={open}
        data-track="elsewhere bucket"
        onClick={() => setOpen(!open)}
      >
        <span class="ew-line-main">
          <b>{bucket.label}</b> · {rollupSummary(bucket.items, bucket.runs, Date.now(), false)}
        </span>
        <span class="ew-line-meta">
          <span class="ew-chev" aria-hidden="true">
            <Icon name="chevronDown" size={11} />
          </span>
        </span>
      </button>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <div class="ew-indent">
            <div class="ew-msgs">
              {bucket.items.map((x) => {
                const title = elsewhereTitle(x);
                const shown = x.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
                return (
                  <div class={`ew-msg ${x.awaits || x.why === 'reply' || x.why === 'mention' ? 'hi' : ''}`} key={x.messageId}>
                    <button
                      class="ew-msg-place"
                      data-track="elsewhere jump"
                      title={`Open ${title}`}
                      onClick={() => follow(x.place, person.name, x.messageId)}
                    >
                      {shown}:
                    </button>
                    <span class="ew-msg-body">{oneLine(x.excerpt) || <i>no text</i>}</span>
                    <span class="ew-msg-t">{stamp(x.ts)}</span>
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

/** Flat indented transcript for one place: latest messages, optional nested earlier accordion, and subtle text links. */
function PlaceTranscript({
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

  return (
    <div class={`ew-indent ${r.row.waits ? 'ew-waits-rail' : ''}`}>
      {sub && <div class="ew-sub-note">{sub}</div>}
      {hasEarlier && (
        <>
          <button
            class={`ew-line ew-earlier-btn ${showEarlier ? 'ew-head-open' : ''}`}
            aria-expanded={showEarlier}
            data-track="elsewhere earlier"
            onClick={() => setShowEarlier(!showEarlier)}
          >
            <span class="ew-line-main">
              {earlier.length} earlier {noun}
            </span>
            <span class="ew-line-meta">
              <span class="ew-chev" aria-hidden="true">
                <Icon name="chevronDown" size={11} />
              </span>
            </span>
          </button>
          <div class={`ew-acc ${showEarlier ? 'open' : ''}`} aria-hidden={!showEarlier}>
            <div class="ew-acc-in">
              <div class="ew-msgs ew-older-list">
                {earlier.map((x) => (
                  <div class="ew-msg" key={x.messageId}>
                    <span class="ew-msg-who">{first}:</span>
                    <span class="ew-msg-body">{x.excerpt ?? <i>no text</i>}</span>
                    <span class="ew-msg-t">{stamp(x.ts)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
      <div class="ew-msgs">
        {latest.map((x) => (
          <div class={`ew-msg ${x.awaits || x.why === 'reply' || x.why === 'mention' || x.why === 'continuation' ? 'hi' : ''}`} key={x.messageId}>
            <span class="ew-msg-who">{first}:</span>
            <span class="ew-msg-body">{x.excerpt ?? <i>no text</i>}</span>
            <span class="ew-msg-t">{stamp(x.ts)}</span>
          </div>
        ))}
      </div>
      <div class="ew-actions">
        <button class="ew-link go" data-track="elsewhere answer" onClick={() => follow(r.place, person.name, target.messageId)}>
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
