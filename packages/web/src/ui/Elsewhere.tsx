/**
 * Unified elsewhere UI (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"):
 *
 * - `ElsewhereMenu`, in every DM header: an at-a-glance card showing where this person has been active lately
 *   (groups, channels, multi-person email threads and public feed posts), ranked by relevance and recency, with
 *   1-click jump to any place, an independent "Show more places" expander, and a timeline widen bar.
 * - `ElsewhereRows`, between two DM messages: unified rows for groups, multi-person email threads and feed posts.
 *   Each promoted row has a 1-click jump on the place name, a 1-line muted preview right on the closed row, and
 *   unfolds on click to show more messages; everything else in the gap sits in one small clickable summary line
 *   ("5 messages in #general, Crew, X posts") that expands in place.
 */
import type * as P from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import { ago, clock, fullTime } from '../format.ts';
import { compactSummary, elsewhereTitle, glanceSlice, partitionRuns, placeRuns, type PlaceRun } from '../elsewhere.ts';
import { chosenRung } from '../mail/chats.ts';
import { rowOpen, toggled } from '../mail/elsewhere.ts';
import { mailRev, metaRev, openChat, toast } from '../state.ts';
import { useMenu, type MenuSpec } from './ContextMenu.tsx';
import { Menu, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { choose, follow } from './MailChat.tsx';
import { elsewhereFor, loadChat, setWiden } from './Pairs.tsx';
import './elsewhere.css';

/** Messages an open row shows before offering "Show N earlier". */
const SHOWN = 3;

const STEPS: { level: P.Widen; label: string; tip: string }[] = [
  { level: 'off', label: 'Off', tip: 'Only your 1:1 chats and 1:1 mail' },
  { level: 'relevant', label: 'Relevant', tip: 'Replies, active conversations and close groups/threads; the rest compacted' },
  { level: 'active', label: 'Active', tip: 'Also groups and channels you read or take part in' },
  { level: 'all', label: 'All', tip: 'Promote all groups, channels, threads and public posts' },
];

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function PlaceKindIcon({ e, size = 12 }: { e: Pick<P.ElsewhereView, 'placeKind' | 'title' | 'network'>; size?: number }) {
  if (e.placeKind === 'mail-thread') return <Icon name="mail" size={size} />;
  if (e.placeKind === 'feed' && e.network) return <NetGlyph network={e.network} size={size} />;
  return <Icon name={e.title.startsWith('#') ? 'hash' : 'groups'} size={size} />;
}

/** One-line preview text stripped of newlines for scannable closed rows and glance items. */
const oneLine = (s: string | undefined) => (s ? s.replace(/\s+/g, ' ').trim() : '');

// ------------------------------------------------------------------ header glance popover

/** The DM header's button: at-a-glance activity across groups, threads & posts, plus progressive timeline widening. */
export function ElsewhereMenu({ person }: { person: P.PersonView }) {
  metaRev.value;
  const { widen, places } = elsewhereFor(person.id);
  const first = person.name.split(' ')[0];
  const widened = widen === 'active' || widen === 'all';
  const off = widen === 'off';
  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        <button
          class={`hdr-btn widen ${widened ? 'on' : ''} ${off ? 'dim' : ''}`}
          data-track="elsewhere glance"
          onClick={() => {
            void loadChat(person.id, { elsewhere: true });
            toggle();
          }}
          title={`${first} elsewhere (${STEPS.find((s) => s.level === widen)!.label})`}
          aria-label={`${first} elsewhere`}
        >
          <Icon name={off ? 'eyeOff' : 'groups'} size={16} />
          {widened && <span class="hdr-dot" aria-hidden="true" />}
        </button>
      )}
    >
      {(close) => <GlanceCard person={person} widen={widen} places={places} close={close} />}
    </Menu>
  );
}

function GlanceCard({ person, widen, places, close }: { person: P.PersonView; widen: P.Widen; places: P.ElsewherePlaceSummary[] | undefined; close: () => void }) {
  const [showMore, setShowMore] = useState(false);
  const first = person.name.split(' ')[0];
  const { initial, more } = places ? glanceSlice(places, widen) : { initial: [], more: [] };
  const shown = showMore ? [...initial, ...more] : initial;

  return (
    <div class="ew-glance">
      <div class="ew-g-head">
        <span class="ew-g-heading">{first} elsewhere</span>
        <div class="ew-widen-seg" role="radiogroup" aria-label="Show in this DM">
          {STEPS.map((s) => (
            <button
              key={s.level}
              role="radio"
              aria-checked={widen === s.level}
              data-track={`elsewhere widen (${s.level})`}
              data-widen={s.level}
              title={s.tip}
              class={`ew-seg-btn ${widen === s.level ? 'on' : ''}`}
              onClick={() => void setWiden(person.id, s.level)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {places === undefined ? (
        <div class="ew-g-empty">Loading…</div>
      ) : shown.length === 0 ? (
        <div class="ew-g-empty">No group chats, threads or posts seen for {first}.</div>
      ) : (
        <div class="ew-g-list">
          {shown.map((p) => {
            const title = elsewhereTitle(p);
            const sub = p.placeKind === 'mail-thread' ? (p.others.length ? `with ${p.others.slice(0, 2).join(', ')}${p.others.length > 2 ? ` +${p.others.length - 2}` : ''}` : '') : (p.space ?? '');
            const preview = oneLine(p.excerpt);
            return (
              <button
                key={p.place}
                class={`ew-g-row ${p.awaits ? 'waits' : ''}`}
                data-track="elsewhere glance jump"
                title={`Jump to ${title}${sub ? ` · ${sub}` : ''}, ${fullTime(p.ts)}`}
                onClick={() => {
                  close();
                  follow(p.place, person.name, p.messageId);
                }}
              >
                <span class="ew-g-top">
                  <PlaceKindIcon e={p} size={13} />
                  <span class={`ew-g-title ${p.unread ? 'unread' : ''}`}>{title.replace(/^#/, '')}</span>
                  {sub && <span class="ew-g-sub">· {sub}</span>}
                  {p.awaits && <span class="ew-g-badge">Waiting</span>}
                  <span class="ew-g-time">{ago(p.ts)}</span>
                </span>
                {(preview || p.count > 1) && (
                  <span class="ew-g-preview">
                    <span class="ew-g-text">{preview || (p.placeKind === 'feed' ? 'Activity' : 'Message')}</span>
                    {p.count > 1 && <span class="ew-g-count">{p.count}</span>}
                  </span>
                )}
              </button>
            );
          })}
          {more.length > 0 && (
            <button class="ew-g-more link-btn" data-track="elsewhere glance more" onClick={() => setShowMore(!showMore)}>
              {showMore ? 'Show fewer places' : `Show ${counted(more.length, 'more place')}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ unified DM timeline rows

/**
 * Everything a person wrote elsewhere (groups, channels, multi-person email threads and public posts) between two DM
 * messages on one day: awaiting rows open, promoted rows show 1-click jump + 1-line preview, and the rest sit in a
 * tiny clickable summary line ("5 messages in #general, Crew, X posts").
 */
export function ElsewhereRows({ view, person, items, widen }: { view: string; person: P.PersonView; items: P.ElsewhereView[]; widen: P.Widen }) {
  mailRev.value; // rungs live in db.mail
  const [expanded, setExpanded] = useState(false);
  if (widen === 'off') return null;

  const runs = placeRuns(items);
  const hidden = runs.filter((r) => chosenRung(view, r.place)?.rung === 'hidden');
  const visible = runs.filter((r) => !hidden.includes(r));
  const isOpen = (r: PlaceRun) => rowOpen(chosenRung(view, r.place), r.row);
  const { shown, compacted } = expanded ? { shown: visible, compacted: [] } : partitionRuns(visible, widen, isOpen);

  if (!shown.length && !compacted.length && !hidden.length) return null;

  return (
    <div class="elsewhere" role="group" aria-label={`What ${person.name} wrote elsewhere`}>
      {shown.map((r) => (
        <ElsewhereRowItem key={r.place} view={view} person={person} r={r} open={isOpen(r)} />
      ))}
      {compacted.length > 0 && (
        <button class="ew-compact" data-track="elsewhere expand compact" onClick={() => setExpanded(true)}>
          {compactSummary(compacted)}
        </button>
      )}
      {expanded && visible.length > partitionRuns(visible, widen, isOpen).shown.length && (
        <button class="ew-compact ew-collapse" data-track="elsewhere collapse compact" onClick={() => setExpanded(false)}>
          Compact less relevant
        </button>
      )}
      {hidden.length > 0 && (
        <div class="elsewhere-hidden">
          {counted(hidden.length, 'hidden place')} ·{' '}
          <button class="link-btn" data-track="elsewhere show hidden" onClick={() => hidden.forEach((r) => void choose(view, r.place, null))}>
            Show
          </button>
        </div>
      )}
    </div>
  );
}

function ElsewhereRowItem({ view, person, r, open }: { view: string; person: P.PersonView; r: PlaceRun; open: boolean }) {
  const [showAllMsgs, setShowAllMsgs] = useState(false);
  const first = person.name.split(' ')[0];
  const e = r.row.e;
  const title = elsewhereTitle(e);
  const shownTitle = e.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const sub = e.placeKind === 'mail-thread' ? (e.others.length ? `· with ${e.others.join(', ')}` : '') : e.space ? `· ${e.space}` : '';
  const to = [...r.items].reverse().find((x) => x.awaits) ?? e;
  const preview = oneLine(to.excerpt ?? e.excerpt);
  const unread = r.items.some((x) => x.unread);
  const menu = useMenu(() => placeMenu(view, person, r, title, to.messageId));
  const toggle = () => void choose(view, r.place, toggled(open, r.row));
  const visibleItems = showAllMsgs ? r.items : r.items.slice(-SHOWN);

  return (
    <div class={`elsewhere-row ew-kind-${e.placeKind} ${r.row.waits ? 'waits' : ''}`} {...menu}>
      <div class="ew-head">
        <button
          class="ew-jump"
          data-track="elsewhere jump"
          title={`Open ${title}${e.space ? ` · ${e.space}` : ''}`}
          onClick={() => follow(r.place, person.name, to.messageId)}
        >
          <PlaceKindIcon e={e} size={12} />
          <span class={`elsewhere-title ${unread ? 'unread' : ''}`}>{shownTitle}</span>
          {sub && <span class="elsewhere-with">{sub}</span>}
        </button>
        <button
          class="ew-toggle"
          aria-expanded={open}
          data-track={open ? 'elsewhere close' : 'elsewhere open'}
          title={`${person.name} in ${title}, ${fullTime(e.ts)}`}
          onClick={toggle}
        >
          {!open && preview && <span class="ew-preview">{preview}</span>}
          {r.items.length > 1 && <span class="ew-count">+{r.items.length - 1}</span>}
          <span class="elsewhere-time">{clock(e.ts)}</span>
          {!open && r.row.waits ? <span class="elsewhere-waiting">Waiting on you</span> : !open && r.toYou ? <span class="ew-to-you">To you</span> : null}
          <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} />
        </button>
      </div>
      {open && (
        <div class="elsewhere-body">
          {!showAllMsgs && r.items.length > SHOWN && (
            <button class="link-btn ew-earlier" data-track="elsewhere earlier" onClick={() => setShowAllMsgs(true)}>
              Show {counted(r.items.length - SHOWN, 'earlier message')}
            </button>
          )}
          {visibleItems.map((x) => (
            <p class={`elsewhere-text ${x.why === 'reply' || x.why === 'mention' || x.why === 'continuation' ? 'to-you' : ''}`} key={x.messageId}>
              <b>{first}:</b> {x.excerpt ?? <i>no text</i>}
            </p>
          ))}
          <button class="link-btn elsewhere-answer" data-track="elsewhere answer" onClick={() => follow(r.place, person.name, to.messageId)}>
            {to.awaits ? 'Answer there' : 'Open there'} <Icon name="chevronRight" size={12} />
          </button>
        </div>
      )}
    </div>
  );
}

function placeMenu(view: string, person: P.PersonView, r: PlaceRun, title: string, msgId: string): MenuSpec {
  return {
    track: 'elsewhere menu',
    head: title,
    items: [
      { label: `Open in ${title}`, icon: 'external', track: 'open', run: () => follow(r.place, person.name, msgId) },
      {
        label: 'Hide in this chat',
        icon: 'eyeOff',
        track: 'hide',
        run: () => {
          const was = chosenRung(view, r.place);
          void choose(view, r.place, 'hidden').then(
            (ok) =>
              ok &&
              toast({
                kind: 'info',
                title: 'Hidden in this chat',
                body: title,
                action: () => void choose(view, r.place, was?.rung ?? null),
                actionLabel: 'Undo',
                chat: openChat(),
              }),
          );
        },
      },
    ],
  };
}
