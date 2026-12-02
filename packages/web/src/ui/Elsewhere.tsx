/**
 * Unified inline elsewhere UI (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"):
 *
 * No top-bar button and no global widen toggle — everything lives directly on the DM timeline as progressive line
 * accordions:
 * - Promoted rows show a 1-click jump on the place name, a muted 1-line preview, and progressive depth dots that
 *   smoothly unfold via CSS grid-row accordions (1-line → latest messages + inline Always / 1-line / Hide controls →
 *   earlier messages).
 * - Quieter / overflow places in the same gap sit in one quiet line ("2 messages in …") that peels open smoothly one
 *   relevance tier at a time (active/closer places first, then broad/public ones) and folds back up in place.
 */
import type * as P from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import { clock, fullTime } from '../format.ts';
import { compactSummary, elsewhereTitle, partitionRuns, placeRuns, type PlaceRun } from '../elsewhere.ts';
import { chosenRung } from '../mail/chats.ts';
import { rowOpen, toggled } from '../mail/elsewhere.ts';
import { mailRev, openChat, toast } from '../state.ts';
import { useMenu, type MenuSpec } from './ContextMenu.tsx';
import { NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { choose, follow } from './MailChat.tsx';
import './elsewhere.css';

/** Messages an open row shows before offering "+ N earlier". */
const SHOWN = 3;

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function PlaceKindIcon({ e, size = 12 }: { e: Pick<P.ElsewhereView, 'placeKind' | 'title' | 'network'>; size?: number }) {
  if (e.placeKind === 'mail-thread') return <Icon name="mail" size={size} />;
  if (e.placeKind === 'feed' && e.network) return <NetGlyph network={e.network} size={size} />;
  return <Icon name={e.title.startsWith('#') ? 'hash' : 'groups'} size={size} />;
}

const dotKind = (e: Pick<P.ElsewhereView, 'placeKind'>) =>
  e.placeKind === 'mail-thread' ? 'mail' : e.placeKind === 'feed' ? 'feed' : 'group';

/** One-line preview text stripped of newlines for scannable closed rows. */
const oneLine = (s: string | undefined) => (s ? s.replace(/\s+/g, ' ').trim() : '');

/**
 * Everything a person wrote elsewhere (groups, channels, multi-person email threads and public posts) between two DM
 * messages on one day, drawn as progressive line accordions with per-place controls right on the rows.
 */
export function ElsewhereRows({ view, person, items }: { view: string; person: P.PersonView; items: P.ElsewhereView[] }) {
  mailRev.value; // rungs live in db.mail
  const [peeled, setPeeled] = useState(0);

  const runs = placeRuns(items);
  const hidden = runs.filter((r) => chosenRung(view, r.place)?.rung === 'hidden');
  const visible = runs.filter((r) => !hidden.includes(r));
  const rungOf = (r: PlaceRun) => chosenRung(view, r.place);
  const isOpen = (r: PlaceRun) => rowOpen(rungOf(r), r.row);
  const { shown, layers } = partitionRuns(visible, isOpen);

  if (!shown.length && !layers.length && !hidden.length) return null;

  const shownPeeled = Math.min(peeled, layers.length);
  const remaining = layers.slice(shownPeeled).flat();

  return (
    <div class="elsewhere" role="group" aria-label={`What ${person.name} wrote elsewhere`}>
      {shown.map((r) => (
        <ElsewhereRowItem key={r.place} view={view} person={person} r={r} open={isOpen(r)} rung={rungOf(r)?.rung} />
      ))}

      {layers.map((layer, idx) => (
        <div key={idx} class={`ew-acc ${shownPeeled > idx ? 'open' : ''}`} aria-hidden={shownPeeled <= idx}>
          <div class="ew-acc-in">
            {layer.map((r) => (
              <ElsewhereRowItem key={r.place} view={view} person={person} r={r} open={isOpen(r)} rung={rungOf(r)?.rung} />
            ))}
          </div>
        </div>
      ))}

      {layers.length > 0 && (
        <div class="ew-peel-bar">
          {remaining.length > 0 ? (
            <button
              class="ew-compact"
              data-track="elsewhere peel"
              aria-expanded={shownPeeled > 0}
              onClick={() => setPeeled(shownPeeled + 1)}
            >
              <span class="ew-dots" aria-hidden="true">
                {remaining.slice(0, 4).map((r) => (
                  <i key={r.place} class={`ew-dot ew-dot-${dotKind(r.row.e)}`} />
                ))}
              </span>
              <span class="ew-compact-text">{shownPeeled > 0 ? `+${compactSummary(remaining)}` : compactSummary(remaining)}</span>
              <Icon name="chevronDown" size={11} />
            </button>
          ) : null}
          {shownPeeled > 0 && (
            <button class="ew-compact ew-collapse" data-track="elsewhere fold" onClick={() => setPeeled(0)}>
              <span>{remaining.length > 0 ? 'Fold' : 'Fold quieter'}</span>
              <Icon name="chevronUp" size={11} />
            </button>
          )}
        </div>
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

function ElsewhereRowItem({
  view,
  person,
  r,
  open,
  rung,
}: {
  view: string;
  person: P.PersonView;
  r: PlaceRun;
  open: boolean;
  rung: P.Rung | undefined;
}) {
  const [showAllMsgs, setShowAllMsgs] = useState(false);
  const first = person.name.split(' ')[0];
  const e = r.row.e;
  const title = elsewhereTitle(e);
  const shownTitle = e.placeKind === 'conversation' ? title.replace(/^#/, '') : title;
  const sub = e.placeKind === 'mail-thread' ? (e.others.length ? `· with ${e.others.join(', ')}` : '') : e.space ? `· ${e.space}` : '';
  const to = [...r.items].reverse().find((x) => x.awaits) ?? e;
  const preview = oneLine(to.excerpt ?? e.excerpt);
  const unread = r.items.some((x) => x.unread);
  const hasEarlier = r.items.length > SHOWN;
  const earlierItems = hasEarlier ? r.items.slice(0, r.items.length - SHOWN) : [];
  const latestItems = hasEarlier ? r.items.slice(-SHOWN) : r.items;
  const stage = !open ? 1 : showAllMsgs && hasEarlier ? 3 : 2;
  const menu = useMenu(() => placeMenu(view, person, r, title, to.messageId));
  const toggle = () => {
    if (open) setShowAllMsgs(false);
    void choose(view, r.place, toggled(open, r.row));
  };
  const togglePin = () => void choose(view, r.place, rung === 'open' ? null : 'open');
  const hidePlace = () => hideWithUndo(view, r.place, title);

  return (
    <div class={`elsewhere-row ew-kind-${e.placeKind} ${r.row.waits ? 'waits' : ''} ${open ? 'ew-open' : ''}`} {...menu}>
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
          <span class="ew-depth" aria-hidden="true">
            <i class="lit" />
            <i class={stage >= 2 ? 'lit' : ''} />
            {hasEarlier && <i class={stage >= 3 ? 'lit' : ''} />}
          </span>
        </button>
      </div>
      <div class={`ew-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="ew-acc-in">
          <div class="elsewhere-body">
            {hasEarlier && (
              <>
                <div class={`ew-acc ${showAllMsgs ? 'open' : ''}`} aria-hidden={!showAllMsgs}>
                  <div class="ew-acc-in">
                    <div class="ew-earlier-list">
                      {earlierItems.map((x) => (
                        <p class={`elsewhere-text ew-older ${x.why === 'reply' || x.why === 'mention' || x.why === 'continuation' ? 'to-you' : ''}`} key={x.messageId}>
                          <b>{first}:</b> {x.excerpt ?? <i>no text</i>}
                        </p>
                      ))}
                    </div>
                  </div>
                </div>
                {!showAllMsgs && (
                  <button class="link-btn ew-earlier" data-track="elsewhere earlier" onClick={() => setShowAllMsgs(true)}>
                    + Peek {counted(earlierItems.length, 'earlier message')}
                  </button>
                )}
              </>
            )}
            {latestItems.map((x) => (
              <p class={`elsewhere-text ${x.why === 'reply' || x.why === 'mention' || x.why === 'continuation' ? 'to-you' : ''}`} key={x.messageId}>
                <b>{first}:</b> {x.excerpt ?? <i>no text</i>}
              </p>
            ))}
            <div class="ew-foot">
              <button class="link-btn elsewhere-answer" data-track="elsewhere answer" onClick={() => follow(r.place, person.name, to.messageId)}>
                {to.awaits ? 'Answer there' : 'Open there'} <Icon name="chevronRight" size={12} />
              </button>
              <div class="ew-tune" role="group" aria-label={`Display for ${title}`}>
                <button
                  class={`ew-tune-btn ${rung === 'open' ? 'on' : ''}`}
                  data-track="elsewhere always"
                  aria-pressed={rung === 'open'}
                  title={rung === 'open' ? 'Stop always unfolding this place' : 'Always unfold this place in this chat'}
                  onClick={togglePin}
                >
                  Always
                </button>
                <button class="ew-tune-btn" data-track="elsewhere fold row" title="Fold back to 1-line preview" onClick={toggle}>
                  1-line
                </button>
                <button class="ew-tune-btn" data-track="elsewhere hide row" title="Hide this place in this chat" onClick={hidePlace}>
                  Hide
                </button>
              </div>
            </div>
          </div>
        </div>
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
