/**
 * The Feed page (docs/feed.md "The Feed page"): posts in one place, apart from conversations. Your feeds first:
 * Following, Discover and any you make, each timelines from any of your accounts in one list, each with its share, in
 * an order you swap at will (protocol mix.ts). Then Activity (every account's notifications), Your posts and Drafts.
 *
 * On a computer: the feeds and the rest listed on the left, the composer over the posts, and a post's thread or the
 * feed's tuning beside them. On a phone: the feeds as tabs across the top, the order under them, Activity behind the
 * bell, Your posts and Drafts behind ⋯, the composer behind the pencil button, a post's thread in the page's place.
 *
 * The composer posts as any of your accounts, several at once: one text, or each account's own words; too long for one
 * post, it offers a thread; who may reply; pictures; saved as a draft or scheduled, both kept on the hub. Likes,
 * reposts and replies on a card go through the account whose timeline showed the post.
 */
import type { ComponentChildren, JSX } from 'preact';
import type * as P from '@dither-chat/protocol';
import { isEventNetwork, NETWORK_META } from '@dither-chat/protocol';
// Their own paths, so the rules and the orders ride in this chunk, not the app's start.
import { composeState, postFieldsProblem, postRulesFor, splitThread, timelineName, type PostRules } from '@dither-chat/protocol/compose';
import { postPollProblem } from '@dither-chat/protocol/postpoll';
import { MIX_ORDERS, SHARE_WEIGHTS } from '@dither-chat/protocol/mix';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { clip, feedUnits, parsePostKey, postKey } from '../../feed.ts';
import { ago, fullTime } from '../../format.ts';
import { authorName } from '../../model.ts';
import { phone as isPhone } from '../../phone.ts';
import { api, db, loadTimeline, markRead, timelineKey, timelines, toast } from '../../state.ts';
import { DateTimePicker, Picker } from '../kit/index.ts';
import { uploadFile } from '../../upload.ts';
import { accountsRev, rev, timelineRev } from '../../versions.ts';
import { Avatar, Empty } from '../bits.tsx';
import { Icon } from '../icons.tsx';
import { Loading } from '../Loader.tsx';
import { Sheet } from '../Sheet.tsx';
import { useNavigation, type Navigation } from '../navigation.tsx';
import { useVirtualList } from '../virtual.ts';
import { FeedNavContext, identityAvatar, identityHandle, isSelfId, useFeedNav, type FeedNav } from './nav.ts';
import { PostActions, type AnswerCtx } from './Actions.tsx';
import { PostComposer, Ring } from './Composer.tsx';
import { newPoll, PollForm, pollToSend } from './PollForm.tsx';
import { accountsKey, addMine, dropDraft, dropMix, dropPost, drafts, editing, line, loadDrafts, loadSources, more, newMix, openSource, refresh, saveDraft, saveMix, scheduleDropDraft, scheduleDropMix, sources, tuning } from './feedstate.ts';
import { density, postingAsSummary, setDensity, type Density } from './look.ts';
import { Row } from './Post.tsx';
import { DENSITY_ICONS, flip, Seg, snap } from './Seg.tsx';
import { dropAhead, preState, readAhead, seedPosts } from './threadcache.ts';
import { EventCardLazy, EventViewLazy } from '../events/lazy.tsx';
import { ThreadView } from './Thread.tsx';
import { Unit } from './Units.tsx';

// ------------------------------------------------------------------ sources

type Src =
  | { kind: 'mix'; id: string; mix: P.FeedMixView | undefined }
  | { kind: 'line'; account: string; feed: P.HomeFeed }
  | { kind: 'activity' | 'mine' | 'drafts'; account?: string };

const accounts = () => sources.value?.accounts ?? [];
const mixes = () => sources.value?.mixes ?? [];
const accountOf = (id: string | undefined) => accounts().find((a) => a.accountId === id);
const handleOf = (a: P.FeedAccountView | undefined) => (a ? (identityHandle(a.identityId) ? `@${identityHandle(a.identityId)}` : a.label) : '');

/** `home`, the merged source of old links, is Following now. */
const normal = (s: string) => (s === 'home' ? 'following' : s);

function parseSource(s: string): Src {
  if (s === 'activity' || s === 'mine' || s === 'drafts') return { kind: s };
  const m = s.match(/^(.+):(following|foryou|explore|mine|activity)$/);
  if (m) return m[2] === 'mine' || m[2] === 'activity' ? { kind: m[2], account: m[1] } : { kind: 'line', account: m[1], feed: m[2] as P.HomeFeed };
  return { kind: 'mix', id: s, mix: mixes().find((x) => x.id === s) };
}

/** Where the Feed opens: Following once an account can read its timeline, else Activity. */
function defaultSource(): string {
  return accounts().some((a) => a.home) ? 'following' : 'activity';
}

/** A network's notifications conversations, every account's or one's. */
function activityConvs(account?: string): P.ConversationView[] {
  return [...db.conversations.values()].filter((c) => c.variant === 'feed' && (!account || c.vantages.some((v) => v.accountId === account)));
}
const said = (cs: P.ConversationView[]) => cs.reduce((n, c) => n + c.vantages.reduce((m, v) => m + (v.mentions ?? 0), 0), 0);

/** The orders a feed can have, in words. */
const ORDER: Record<P.MixOrder, { name: string; line: string; icon: string }> = {
  newest: { name: 'Newest first', line: 'Everything from the timelines that are on, by time.', icon: 'clock' },
  turns: { name: 'Taking turns', line: 'The timelines take turns, each in its own order (a For you as the network ranks it), by how much each gets.', icon: 'repeat' },
  liked: { name: 'Most liked', line: 'What people liked, reposted and answered most, against how old it is.', icon: 'heart' },
  spread: { name: 'Spread out', line: 'Newest first, but no one person fills the list: each further post of theirs sinks three hours.', icon: 'users' },
};
const SHARE_WORDS = ['Off', 'Less', 'Even', 'More', 'Most'];
/** A timeline's name on its account's network: X's Following and For you, Reddit's New and Best, Substack's Inbox and Notes. */
const lineName = (account: string | undefined, feed: P.HomeFeed) => timelineName(accountOf(account)?.network ?? 'x', feed);
const mixIcon = (id: string) => (id === 'following' ? 'users' : id === 'discover' ? 'sparkles' : id === 'events' ? 'calendar' : 'rss');
/** A source of events only (the Events feed, an event site's timeline): no composer over it (docs/events.md). */
const eventsOnly = (s: Src) => (s.kind === 'mix' && s.id === 'events') || (s.kind === 'line' && isEventNetwork(accountOf(s.account)?.network));
const onOf = (m: P.FeedMixView) => m.sources.filter((x) => x.share > 0);
/** A timeline's colour in a feed's tuning and its mark on a card. */
const hue = (i: number) => `hsl(${(i * 137 + 250) % 360} 65% 60%)`;

function titleOf(s: Src): { title: string; sub: string; icon: string } {
  const who = handleOf(accountOf(s.kind === 'mix' ? undefined : s.account));
  switch (s.kind) {
    case 'mix': {
      const n = s.mix ? onOf(s.mix).length : 0;
      return { title: s.mix?.name ?? 'Feed', sub: s.mix ? `${n} timeline${n === 1 ? '' : 's'} · ${ORDER[s.mix.order].name}` : '', icon: mixIcon(s.id) };
    }
    case 'line':
      return { title: lineName(s.account, s.feed), sub: `${who} alone, in ${NETWORK_META[accountOf(s.account)?.network ?? 'x'].name}'s own order`, icon: s.feed === 'following' ? 'users' : s.feed === 'explore' ? 'calendar' : 'sparkles' };
    case 'activity':
      return { title: 'Activity', sub: who || 'Likes, replies, quotes and follows, from every account', icon: 'bell' };
    case 'mine':
      return { title: 'Your posts', sub: who || 'From every account', icon: 'pencil' };
    case 'drafts':
      return { title: 'Drafts', sub: 'Kept on the hub, and scheduled posts', icon: 'clock' };
  }
}

/** Navigation context for posts on the Feed page: a post opens beside the source (a link to one too: a quote, a reply's time),
 * and acts as the given account. */
function feedNav(source: string, nav: Navigation, account?: string): FeedNav {
  const open = (network: P.Network, post: string) => nav.go({ view: 'feed', source, post: postKey(network, post) });
  // As routes.ts writes a Feed route: an account's source keeps its colon.
  const postHref = (network: P.Network, post: string) => `#/feed/${encodeURIComponent(source).replace(/%3A/g, ':')}/p/${postKey(network, post)}`;
  return { account, openPost: open, backToPost: open, postHref };
}

const DENSITY_OPTS: { id: Density; label: string; line: string; icon: JSX.Element }[] = [
  { id: 'roomy', label: 'Roomy', line: 'Large pictures, the composer open', icon: DENSITY_ICONS.roomy },
  { id: 'snug', label: 'Snug', line: 'Smaller faces and pictures, the composer one line until used', icon: DENSITY_ICONS.snug },
  { id: 'dense', label: 'Dense', line: 'A list to skim: small faces, pictures as a strip, the bar under a post faint', icon: DENSITY_ICONS.dense },
];

/** The page's spacing (look.ts): each post slides to where the new spacing puts it. */
function DensitySwitch() {
  const pick = (d: Density) => {
    const root = document.querySelector('.feed-page');
    const before = snap(root);
    setDensity(d);
    requestAnimationFrame(() => flip(root, before));
  };
  return <Seg value={density.value} options={DENSITY_OPTS} pick={pick} label="Spacing" cls="feed-density" />;
}

const toFeed = (nav: Navigation, source: string, replace = false) => nav.go({ view: 'feed', source }, replace);

/** A new feed, opened with its tuning, for its name and timelines. */
async function makeMix(nav: Navigation) {
  try {
    const m = await newMix();
    toFeed(nav, m.id);
    tuning.value = true;
  } catch (e) {
    toast({ title: 'Could not make a feed', body: (e as Error).message, kind: 'error' });
  }
}

function SourceRow({ to, at, icon, label, hint, count, dot }: { to: string; at: string; icon: string; label: string; hint?: string; count?: number; dot?: boolean }) {
  const nav = useNavigation();
  return (
    <button class={`feed-src ${to === at ? 'active' : ''}`} aria-current={to === at ? 'page' : undefined} data-source={to} onClick={() => toFeed(nav, to)}>
      <Icon name={icon} size={16} />
      <span class="feed-src-label">{label}</span>
      {hint && <span class="feed-src-hint">{hint}</span>}
      {dot && <span class="feed-src-dot" aria-label="New" />}
      {!!count && <span class="feed-src-count">{count}</span>}
    </button>
  );
}

export function FeedSidebar({ source }: { source?: string }) {
  const nav = useNavigation();
  useEffect(() => void loadSources(), []);
  // Activity's dot follows the notifications conversations as they change.
  rev.value;
  const v = sources.value;
  const at = normal(source ?? defaultSource());
  const accs = v?.accounts ?? [];
  const home = accs.some((a) => a.home);
  // One account's own Activity or Posts is Activity's or Your posts' row, filtered.
  const row = at.replace(/^.+:(activity|mine)$/, '$1');
  return (
    <div class="sidebar-inner feed-side">
      <header class="side-head">
        <h1>Feed</h1>
        <span class="side-sub">{accs.length ? `Posts from ${accs.length} account${accs.length > 1 ? 's' : ''}` : 'Posts from your accounts'}</span>
      </header>
      <nav class="side-scroll feed-srcs" aria-label="Feed">
        {home && (
          <>
            <h2 class="feed-src-group">Feeds</h2>
            {mixes().map((m) => (
              <SourceRow to={m.id} at={at} icon={mixIcon(m.id)} label={m.name} hint={ORDER[m.order].name} />
            ))}
            <button class="feed-src feed-src-new" onClick={() => void makeMix(nav)} data-track="feed: new feed">
              <Icon name="plus" size={16} />
              <span class="feed-src-label">New feed</span>
            </button>
          </>
        )}
        <h2 class="feed-src-group">Yours</h2>
        <SourceRow to="activity" at={row} icon="bell" label="Activity" dot={said(activityConvs()) > 0} />
        <SourceRow to="mine" at={row} icon="pencil" label="Your posts" />
        <SourceRow to="drafts" at={row} icon="clock" label="Drafts" count={v?.drafts} />
        {accs.some((a) => !a.online) && (
          <p class="feed-src-offline">
            <Icon name="alert" size={13} /> {accs.filter((a) => !a.online).map((a) => handleOf(a)).join(', ')} not connected: what the hub holds shows, nothing new is read.
          </p>
        )}
      </nav>
    </div>
  );
}

// ------------------------------------------------------------------ the page

export function FeedPane({ source, post, onBack }: { source?: string; post?: string; onBack?: () => void }) {
  const appNav = useNavigation();
  useEffect(() => void loadSources(), []);
  sources.value;
  const at = normal(source ?? defaultSource());
  const s = parseSource(at);
  // An account that connects, gains its timelines or goes after the page opened (a restart, a sign-in): the accounts
  // again, and the feed shown with its timelines as they now are.
  rev.value;
  const accs = accountsKey();
  const accsSeen = useRef(accs);
  useEffect(() => {
    if (accs === accsSeen.current) return;
    accsSeen.current = accs;
    void loadSources(true).then(() => {
      if (s.kind === 'mix' || s.kind === 'line') void openSource(at);
    });
  }, [accs]);
  const nav = useMemo(() => feedNav(at, appNav), [at, appNav]);
  const src = post ? parsePostKey(post) : null;
  const l = s.kind === 'mix' || s.kind === 'line' || s.kind === 'mine' ? line(at).value : null;
  const phone = isPhone.value;
  const mix = s.kind === 'mix' ? s.mix : undefined;
  // Tuning is the feed's: another source closes it.
  useEffect(() => {
    if (!mix) tuning.value = false;
  }, [at, !!mix]);
  const tune = !!mix && tuning.value;
  const [composing, setComposing] = useState(false);
  const side = src && 'network' in src && isEventNetwork(src.network) ? (
    <EventViewLazy key={post} network={src.network} event={src.post} onBack={() => (onBack && phone ? onBack() : toFeed(appNav, at))} />
  ) : src ? (
    <ThreadView key={post} src={src} onBack={() => (onBack && phone ? onBack() : toFeed(appNav, at))} />
  ) : tune && !phone ? (
    <TunePanel mix={mix!} entries={l?.entries ?? []} onClose={() => (tuning.value = false)} />
  ) : null;
  const composer = (s.kind === 'mix' || s.kind === 'line' || s.kind === 'mine') && !eventsOnly(s) ? (phone ? null : <FeedComposer fixed={s.kind === 'line' ? s.account : undefined} />) : null;
  const onCompose =
    phone && s.kind !== 'activity' && !eventsOnly(s) && accounts().some(startsPosts) && !(s.kind === 'line' && onlyAnswers(s.account))
      ? () => setComposing(true)
      : undefined;
  return (
    <FeedNavContext.Provider value={nav}>
      <section class={`pane feed-page dens-${density.value} ${side ? 'with-post' : ''} ${phone ? 'is-phone' : ''}`} aria-label="Feed">
      <div class="feed-main">
        {phone && s.kind === 'mix' ? <PhoneHead s={s} l={l} onCompose={onCompose} /> : <PageHead s={s} at={at} l={l} phone={phone} onCompose={onCompose} />}
        {s.kind === 'activity' ? (
          <ActivityList account={s.account} />
        ) : s.kind === 'drafts' ? (
          <DraftsList onEdit={() => (phone ? setComposing(true) : toFeed(appNav, defaultSource()))} />
        ) : (
          <EntriesList source={at} s={s} order={mix?.order} top={composer} />
        )}
      </div>
      {side && <div class="feed-thread">{side}</div>}
      {phone && tune && (
        <Sheet label={`Tune ${mix!.name}`} onClose={() => (tuning.value = false)} tall class="feed-tune-sheet">
          <TunePanel mix={mix!} entries={l?.entries ?? []} onClose={() => (tuning.value = false)} />
        </Sheet>
      )}
      {phone && composing && (
        <Sheet label="New post" onClose={() => setComposing(false)} tall class="feed-compose-sheet">
          <FeedComposer fixed={s.kind === 'line' ? s.account : undefined} sheet onDone={() => setComposing(false)} />
        </Sheet>
      )}
    </section>
    </FeedNavContext.Provider>
  );
}

type LineState = ReturnType<typeof line>['value'];

const readWords = (l: LineState | null) => (l?.reading === 'top' ? 'reading…' : l?.readAt ? `read ${ago(l.readAt)}` : '');

/** A computer's head over the posts, and a phone's over a page that is not a feed (with Back). */
function PageHead({ s, at, l, phone, onCompose }: { s: Src; at: string; l: LineState | null; phone: boolean; onCompose?: () => void }) {
  const nav = useNavigation();
  const t = titleOf(s);
  const mix = s.kind === 'mix' ? s.mix : undefined;
  const read = readWords(l);
  const back = () => {
    const prev = nav.previousRoute();
    if (prev?.view === 'feed') nav.back({ view: 'feed', source: defaultSource() });
    else toFeed(nav, defaultSource(), true);
  };
  return (
    <header class="conv-head feed-head">
      {phone ? (
        <button class="icon-btn feed-back" title="Back to the feed" aria-label="Back to the feed" onClick={back}>
          <Icon name="back" size={20} />
        </button>
      ) : (
        <span class="conv-head-icon">
          <Icon name={t.icon} size={18} />
        </span>
      )}
      <div class="conv-head-text">
        <h2>{t.title}</h2>
        <div class="conv-head-sub">
          <span class="muted-label">
            {t.sub}
            {read && ` · ${read}`}
          </span>
        </div>
      </div>
      {(s.kind === 'activity' || s.kind === 'mine') && <AccountFilter kind={s.kind} account={s.account} />}
      {mix && <OrderButton mix={mix} />}
      {mix && (
        <button class={`btn feed-tune-btn ${tuning.value ? 'on' : ''}`} aria-pressed={tuning.value} title="Tune feed timelines and order" onClick={() => (tuning.value = !tuning.value)} data-track="feed: tune">
          <Icon name="settings" size={15} /> Tune
        </button>
      )}
      {!phone && <DensitySwitch />}
      {phone && onCompose && (
        <button class="feed-fab compact" title="New post" aria-label="New post" onClick={onCompose} data-composer="open">
          <Icon name="pencil" size={16} />
        </button>
      )}
      {l && (
        <button class="icon-btn" title="Refresh feed" aria-label="Refresh feed" disabled={!!l.reading} onClick={() => void refresh(at)} data-track="feed: refresh">
          <Icon name="refresh" size={16} />
        </button>
      )}
    </header>
  );
}

/** A phone's Feed tab: Post, the bell and ⋯ in the head, the feeds as tabs, the order under them. */
function PhoneHead({ s, l, onCompose }: { s: Extract<Src, { kind: 'mix' }>; l: LineState | null; onCompose?: () => void }) {
  const nav = useNavigation();
  rev.value;
  const [menu, setMenu] = useState(false);
  const n = said(activityConvs());
  const v = sources.value;
  const tabs = useRef<HTMLElement>(null);
  // The open feed's tab in view.
  useEffect(() => tabs.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }), [s.id]);
  const read = readWords(l);
  return (
    <>
      <header class="feed-phone-head">
        <h1>Feed</h1>
        <span class="compose-spacer" />
        {onCompose && (
          <button class="feed-fab" title="New post" aria-label="New post" onClick={onCompose} data-composer="open">
            <Icon name="pencil" size={15} />
            <span>Post</span>
          </button>
        )}
        <button class="icon-btn feed-bell" title={n ? `Activity, ${n} new` : 'Activity'} aria-label={n ? `Activity, ${n} new` : 'Activity'} onClick={() => toFeed(nav, 'activity')} data-source="activity">
          <Icon name="bell" size={22} />
          {n > 0 && <span class="feed-bell-count">{n > 99 ? '99+' : n}</span>}
        </button>
        <button class="icon-btn" title="More" aria-label="More" onClick={() => setMenu(true)}>
          <Icon name="more" size={22} />
        </button>
      </header>
      <nav class="feed-tabs" role="tablist" aria-label="Your feeds" ref={tabs}>
        {mixes().map((m) => (
          <button role="tab" class="feed-tab" aria-selected={m.id === s.id} data-source={m.id} onClick={() => toFeed(nav, m.id, true)}>
            {m.name}
          </button>
        ))}
        <button class="feed-tab feed-tab-add" title="New feed" aria-label="New feed" onClick={() => void makeMix(nav)}>
          <Icon name="plus" size={18} />
        </button>
      </nav>
      {s.mix && (
        <div class="feed-orderline">
          <OrderButton mix={s.mix} />
          <span class="feed-orderline-read">{read}</span>
          <button class="link-btn feed-tune-btn" onClick={() => (tuning.value = true)} data-track="feed: tune">
            <Icon name="settings" size={15} /> Tune
          </button>
        </div>
      )}
      {menu && (
        <Sheet label="Feed" onClose={() => setMenu(false)}>
          <button class="sheet-action" onClick={() => (setMenu(false), toFeed(nav, 'mine'))} data-source="mine">
            <Icon name="pencil" size={20} /> Your posts
          </button>
          <button class="sheet-action" onClick={() => (setMenu(false), toFeed(nav, 'drafts'))} data-source="drafts">
            <Icon name="clock" size={20} /> Drafts{v?.drafts ? ` (${v.drafts})` : ''}
          </button>
          <button class="sheet-action" onClick={() => (setMenu(false), (tuning.value = true))}>
            <Icon name="settings" size={20} /> Tune {s.mix?.name ?? 'this feed'}
          </button>
          <button class="sheet-action" onClick={() => (setMenu(false), void makeMix(nav))}>
            <Icon name="plus" size={20} /> New feed
          </button>
          <div class="sheet-row feed-density-row">
            <span>Spacing</span>
            <DensitySwitch />
          </div>
        </Sheet>
      )}
    </>
  );
}

/** A feed's order, swapped from the unified wheel/stationary selector: the same posts, put in the new order at once. */
function OrderButton({ mix }: { mix: P.FeedMixView }) {
  const pick = (o: P.MixOrder) => {
    if (o !== mix.order) void saveMix(mix.id, { order: o }).catch((e) => toast({ title: 'Could not change the order', body: (e as Error).message, kind: 'error' }));
  };
  return (
    <Picker
      value={mix.order}
      onChange={pick}
      variant="chip"
      fitWidth={false}
      scrubAxis="vertical"
      indicator="caret"
      class="feed-order-btn"
      data-track="feed: order"
      aria-label="Order"
      title={`Order of ${mix.name}`}
      options={MIX_ORDERS.map((o) => ({
        value: o,
        label: ORDER[o].name,
        detail: ORDER[o].line,
        leading: <Icon name={ORDER[o].icon} size={15} />,
      }))}
    />
  );
}

/** Activity's and Your posts' accounts: all of them, or one. */
function AccountFilter({ kind, account }: { kind: 'activity' | 'mine'; account?: string }) {
  const nav = useNavigation();
  const accs = accounts().filter((a) => kind === 'mine' || a.feedConvId);
  if (accs.length < 2) return null;
  return (
    <Picker
      class="feed-filter"
      aria-label="Which account"
      title="Which account"
      value={account ?? ''}
      onChange={(v) => toFeed(nav, v ? `${v}:${kind}` : kind, true)}
      options={[
        { value: '', label: 'All accounts' },
        ...accs.map((a) => ({ value: a.accountId, label: handleOf(a) })),
      ]}
    />
  );
}

// ------------------------------------------------------------------ tuning a feed

/**
 * A feed's tuning: its name, its order, and how much of it each timeline gets, with what the posts showing now came
 * from. Each change is saved and the posts put in order again as it is made.
 */
function TunePanel({ mix, entries, onClose }: { mix: P.FeedMixView; entries: readonly P.FeedEntryView[]; onClose: () => void }) {
  const nav = useNavigation();
  const [name, setName] = useState(mix.name);
  // A share dragged shows its word before it is let go.
  const [dragging, setDragging] = useState<Record<string, number>>({});
  useEffect(() => (setName(mix.name), setDragging({})), [mix.id, mix.name]);
  const fail = (e: unknown) => toast({ title: 'Could not change the feed', body: (e as Error).message, kind: 'error' });
  const keyOf = (x: { accountId: string; feed: string }) => `${x.accountId}:${x.feed}`;
  const from = new Map<string, number>();
  for (const e of entries) {
    const k = e.seenBy[0] ? keyOf(e.seenBy[0]) : '';
    from.set(k, (from.get(k) ?? 0) + 1);
  }
  const total = entries.length;
  // Following and Discover as they came: their own kind of timeline, even; Newest first and Taking turns.
  const first = mix.id === 'following';
  const changed =
    mix.order !== (first ? 'newest' : 'turns') || mix.name !== (first ? 'Following' : 'Discover') || mix.sources.some((x) => x.share !== ((x.feed === 'following') === first ? 2 : 0));
  return (
    <section class="feed-tune" aria-label={`Tune ${mix.name}`} data-tune={mix.id}>
      <header class="feed-tune-head">
        <h3>Tune {mix.name}</h3>
        <button class="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </header>
      <div class="feed-tune-body">
        <label class="feed-tune-name">
          <span>Name</span>
          <input
            value={name}
            maxLength={40}
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            onChange={() => name.trim() && name.trim() !== mix.name && void saveMix(mix.id, { name: name.trim() }).catch(fail)}
          />
        </label>
        <h4 class="feed-tune-sub">Order</h4>
        <div class="feed-orders" role="radiogroup" aria-label="Order">
          {MIX_ORDERS.map((o) => (
            <button role="radio" aria-checked={o === mix.order} class={`feed-order ${o === mix.order ? 'on' : ''}`} data-order={o} onClick={() => o !== mix.order && void saveMix(mix.id, { order: o }).catch(fail)}>
              <Icon name={ORDER[o].icon} size={18} />
              <span class="feed-order-text">
                <b>{ORDER[o].name}</b>
                <small>{ORDER[o].line}</small>
              </span>
              {o === mix.order && <Icon name="check" size={16} />}
            </button>
          ))}
        </div>
        <h4 class="feed-tune-sub">Timelines</h4>
        <p class="feed-tune-hint">
          {mix.order === 'newest' ? 'Newest first shows all of each timeline that is on; how much each gets counts in the other orders.' : 'How much of the feed each gets.'}
        </p>
        <ul class="feed-tune-srcs">
          {mix.sources.map((x, i) => {
            const a = accountOf(x.accountId);
            const share = dragging[keyOf(x)] ?? x.share;
            const n = from.get(keyOf(x)) ?? 0;
            return (
              <li class={`feed-tune-src ${share ? '' : 'off'}`} data-src={keyOf(x)}>
                <span class="feed-tune-swatch" style={{ background: hue(i) }} aria-hidden="true" />
                <Avatar id={a?.identityId ?? x.accountId} name={authorName(a?.identityId)} url={identityAvatar(a?.identityId)} size={28} />
                <button class="feed-tune-who" title="This timeline alone" onClick={() => toFeed(nav, keyOf(x))}>
                  <b>{handleOf(a)}</b>
                  <small>
                    {lineName(x.accountId, x.feed)} · {NETWORK_META[a?.network ?? 'x'].name}
                  </small>
                </button>
                <span class="feed-tune-share">{SHARE_WORDS[share]}</span>
                <input
                  type="range"
                  min={0}
                  max={SHARE_WEIGHTS.length - 1}
                  step={1}
                  value={share}
                  aria-label={`How much of ${handleOf(a)}'s ${lineName(x.accountId, x.feed)}`}
                  aria-valuetext={SHARE_WORDS[share]}
                  onInput={(e) => setDragging({ ...dragging, [keyOf(x)]: Number((e.currentTarget as HTMLInputElement).value) })}
                  onChange={(e) => {
                    const v = Number((e.currentTarget as HTMLInputElement).value);
                    const { [keyOf(x)]: _, ...rest } = dragging;
                    setDragging(rest);
                    if (v !== x.share) void saveMix(mix.id, { sources: [{ ...x, share: v }] }).catch(fail);
                  }}
                />
                <span class="feed-tune-pct" title={`Of the ${total} posts showing now`}>{total && x.share ? `${Math.round((n / total) * 100)}%` : ''}</span>
              </li>
            );
          })}
        </ul>
        {total > 0 && (
          <>
            <div class="feed-tune-bar" role="img" aria-label={`Where the ${total} posts showing now came from`}>
              {mix.sources.map((x, i) => {
                const n = from.get(keyOf(x)) ?? 0;
                return n ? <span style={{ flexGrow: n, background: hue(i) }} title={`${handleOf(accountOf(x.accountId))} · ${lineName(x.accountId, x.feed)}: ${n}`} /> : null;
              })}
            </div>
            <p class="feed-tune-hint">Where the {total} posts showing now came from.</p>
          </>
        )}
        <footer class="feed-tune-foot">
          {mix.custom ? (
            <button
              class="btn danger"
              onClick={() => {
                const undo = scheduleDropMix(mix, fail, () => toFeed(nav, mix.id));
                onClose();
                toFeed(nav, 'following', true);
                toast({ title: `Deleted “${mix.name}”`, body: 'Tap Undo to keep it.', kind: 'info', actionLabel: 'Undo', action: undo }, 6000);
              }}
            >
              <Icon name="trash" size={14} /> Delete this feed
            </button>
          ) : (
            changed && (
              <button
                class="link-btn"
                onClick={() => {
                  const snapshot = { name: mix.name, order: mix.order, sources: mix.sources.map((x) => ({ ...x })) };
                  void dropMix(mix.id).then(
                    () =>
                      toast(
                        {
                          title: `${mix.name} reset`,
                          body: 'Put back as it was.',
                          kind: 'info',
                          actionLabel: 'Undo',
                          action: () => void saveMix(mix.id, snapshot).catch(fail),
                        },
                        6000,
                      ),
                    fail,
                  );
                }}
              >
                Put {mix.name} back as it was
              </button>
            )
          )}
        </footer>
      </div>
    </section>
  );
}

/** A scroller that asks for more near its end, and again while what it shows does not fill it. It says on itself when
 * it is reading (`data-reading`) and when there is nothing more to ask for (`data-end`). */
function Scroll({ children, onEnd, can, deps, reset, reading, end, scrollerRef }: { children: ComponentChildren; onEnd: () => void; can: boolean; deps: unknown[]; reset?: unknown; reading?: boolean; end?: boolean; scrollerRef?: { current: HTMLDivElement | null } }) {
  const own = useRef<HTMLDivElement>(null);
  const el = scrollerRef ?? own;
  // A feed put in another order starts from its top.
  useEffect(() => void el.current?.scrollTo({ top: 0 }), [reset]);
  const near = () => {
    const e = el.current;
    return !!e && e.scrollHeight - e.scrollTop - e.clientHeight < 600;
  };
  useEffect(() => {
    if (can && near()) onEnd();
  }, [can, ...deps]);
  return (
    <div class="feed-scroll" ref={el} onScroll={() => can && near() && onEnd()} data-reading={reading ? '' : undefined} data-end={end ? '' : undefined}>
      <div class="feed-list">{children}</div>
    </div>
  );
}

const FEED_VIRTUAL_THRESHOLD = 40;
const FEED_ESTIMATE: Record<Density, number> = { roomy: 300, snug: 220, dense: 150 };

/** Windowed virtualizer for long feed lists; isolated in its own child so scrolling does not redraw EntriesList. */
// redraws: renders only from passed props and density signal; EntryCard/EventCard handle their own data signals.
function FeedEntriesWindow({
  entries,
  scrollerRef,
  pinnedIndex,
  renderEntry,
}: {
  entries: readonly P.FeedEntryView[];
  scrollerRef: { current: HTMLDivElement | null };
  pinnedIndex: number;
  renderEntry: (e: P.FeedEntryView) => ComponentChildren;
}) {
  const keys = useMemo(() => entries.map((e) => e.key), [entries]);
  const pinned = useMemo(() => (pinnedIndex >= 0 ? [pinnedIndex] : undefined), [pinnedIndex]);
  const { active, range, topSpacerRef, botSpacerRef } = useVirtualList({
    scrollerRef,
    keys,
    estimateHeight: FEED_ESTIMATE[density.value],
    threshold: FEED_VIRTUAL_THRESHOLD,
    overscanPx: 1200,
    overscanItems: 6,
    hysteresisPx: 350,
    pinned,
  });
  if (!active) return <>{entries.map(renderEntry)}</>;
  const slice: ComponentChildren[] = [];
  for (let i = range.start; i < range.end; i++) slice.push(renderEntry(entries[i]));
  return (
    <>
      {range.extraBefore.map((i) => renderEntry(entries[i]))}
      <div key="__vtop" ref={topSpacerRef} aria-hidden="true" style={{ height: `${range.topSpacer}px`, flexShrink: 0 }} />
      {slice}
      <div key="__vbot" ref={botSpacerRef} aria-hidden="true" style={{ height: `${range.bottomSpacer}px`, flexShrink: 0 }} />
      {range.extraAfter.map((i) => renderEntry(entries[i]))}
    </>
  );
}

function EntriesList({ source, s, order, top }: { source: string; s: Src; order?: P.MixOrder; top: ComponentChildren }) {
  const nav = useFeedNav();
  const l = line(source).value;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => void openSource(source), [source]);
  // The posts shown: one opened shows at once, before its thread comes (threadcache.ts).
  useEffect(() => {
    for (const e of l.entries) seedPosts(e.network, [e.post, ...(e.above ?? [])]);
  }, [l.entries]);
  const [acted, setActed] = useState<Map<string, { viewer: P.PostViewer; counts: P.PostFact['counts'] }>>(new Map());
  const [answering, setAnswering] = useState<{ key: string; mode: 'reply' | 'quote' } | null>(null);
  // Which timeline a card came through, when the feed takes more than one.
  const on = s.kind === 'mix' && s.mix ? s.mix.sources.map((x, i) => ({ ...x, i })).filter((x) => x.share > 0) : [];
  const net = NETWORK_META[(accountOf(s.kind === 'mix' ? undefined : s.account) ?? accounts()[0])?.network ?? 'x'].name;
  const empty =
    s.kind === 'mine'
      ? ['pencil', 'No posts yet', 'What you post from here, or the hub reads from your profile, shows here.']
      : s.kind === 'mix' && s.mix && !on.length
        ? ['settings', 'No timelines in this feed', 'Tune it to choose which timelines it takes.']
        : s.kind === 'line' && s.feed === 'foryou'
          ? ['sparkles', 'Nothing here yet', `${net}'s own picks for this account show here once read.`]
          : ['home', 'Nothing here yet', 'Posts from the people your accounts follow show here once read.'];
  const pinnedIndex = answering ? l.entries.findIndex((e) => e.key === answering.key) : -1;
  const renderEntry = (e: P.FeedEntryView) =>
    e.post.event ? (
      // An event (docs/events.md): its card, opening its page where a thread would open.
      <div key={e.key} class="feed-entry" data-entry={e.key}>
        <EventCardLazy e={e} reason={e.reason?.text} onOpen={() => nav.openPost(e.network, e.post.id)} />
      </div>
    ) : (
      <EntryCard
        key={e.key}
        e={e}
        via={on.length > 1 ? on : null}
        acted={acted}
        onActed={(id, st) => setActed((m) => new Map(m).set(id, st))}
        answering={answering?.key === e.key ? answering.mode : null}
        setAnswering={(mode) => setAnswering(mode ? { key: e.key, mode } : null)}
      />
    );
  return (
    <Scroll scrollerRef={scroller} onEnd={() => void more(source)} can={l.loaded && !l.reading && (l.before !== null || l.older)} deps={[l.entries.length]} reset={order} reading={!l.loaded || !!l.reading} end={l.loaded && l.before === null && !l.older}>
      {top}
      {l.reading === 'top' && !l.entries.length && <Loading inline label={`Reading from ${net}…`} />}
      {!l.loaded && <Loading inline label="Loading…" />}
      {l.notes.map((n) => (
        <p class="feed-note" role="note">
          <Icon name="info" size={13} /> {handleOf(accountOf(n.accountId))}: {n.text}
        </p>
      ))}
      {l.error && (
        <p class="feed-note error" role="alert">
          <Icon name="alert" size={13} /> {l.error}{' '}
          <button class="link-btn" onClick={() => void refresh(source)}>
            Try again
          </button>
        </p>
      )}
      <FeedEntriesWindow entries={l.entries} scrollerRef={scroller} pinnedIndex={pinnedIndex} renderEntry={renderEntry} />
      {l.reading === 'older' && <Loading inline label="Older posts…" />}
      {l.loaded && !l.reading && !l.entries.length && !l.error && (
        <Empty icon={empty[0]} title={empty[1]}>
          {empty[2]}
        </Empty>
      )}
      {l.loaded && !l.reading && l.entries.length > 0 && l.before === null && !l.older && <p class="feed-end">That is everything read so far.</p>}
    </Scroll>
  );
}

/** A card's faces, by the page's spacing. */
const FACE: Record<Density, number> = { roomy: 36, snug: 32, dense: 26 };

/** A card pointed at this long has its thread read ahead; one on the screen, this long. */
const HOVER_AHEAD_MS = 120;
const VISIBLE_AHEAD_MS = 800;
const watched = new Map<Element, { network: P.Network; post: string; timer?: ReturnType<typeof setTimeout> }>();
let watcher: IntersectionObserver | null = null;
/** Watch a card: once it has stayed mostly on the screen, its thread is read ahead; gone before then, it is not. */
function watchCard(el: Element, network: P.Network, post: string): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  watcher ??= new IntersectionObserver(
    (es) => {
      for (const x of es) {
        const w = watched.get(x.target);
        if (!w) continue;
        const shown = x.isIntersecting && x.intersectionRect.height >= Math.min(160, x.boundingClientRect.height * 0.5);
        if (shown) w.timer ??= setTimeout(() => readAhead(w.network, w.post), VISIBLE_AHEAD_MS);
        else {
          clearTimeout(w.timer);
          w.timer = undefined;
          dropAhead(w.network, w.post);
        }
      }
    },
    { threshold: [0, 0.25, 0.5] },
  );
  watched.set(el, { network, post });
  watcher.observe(el);
  return () => {
    clearTimeout(watched.get(el)?.timer);
    watched.delete(el);
    watcher?.unobserve(el);
  };
}

const REASON_ICON: Record<NonNullable<P.HomeReason['kind']>, string> = { like: 'heart', follow: 'users', reply: 'reply', topic: 'hash', community: 'groups', pinned: 'pin', other: 'sparkles' };

/** One post in a source: the conversation above it, why it is there, which account saw it, and what can be done. */
function EntryCard({ e, via, acted, onActed, answering, setAnswering }: {
  e: P.FeedEntryView;
  /** The feed's timelines, when it takes more than one: the card says which it came through. */
  via: { accountId: string; feed: P.HomeFeed; i: number }[] | null;
  acted: ReadonlyMap<string, { viewer: P.PostViewer; counts: P.PostFact['counts'] }>;
  onActed: (id: string, s: { viewer: P.PostViewer; counts: P.PostFact['counts'] }) => void;
  answering: 'reply' | 'quote' | null;
  setAnswering: (m: 'reply' | 'quote' | null) => void;
}) {
  const nav = useFeedNav();
  const acting = e.seenBy[0]?.accountId;
  const acc = accountOf(acting);
  const shown = e.post.repostOf ?? e.post;
  // Its thread read ahead (threadcache.ts): once the card has stayed on the screen, or at once when pointed at.
  const card = useRef<HTMLDivElement>(null);
  const replies = (shown.counts?.replies ?? 0) > 0;
  useEffect(() => (replies && card.current ? watchCard(card.current, e.network, shown.id) : undefined), [e.key, replies]);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(hover.current), []);
  const point = (ev: PointerEvent) => {
    if (ev.pointerType !== 'mouse' || (!replies && !shown.replyTo)) return;
    clearTimeout(hover.current);
    hover.current = setTimeout(() => readAhead(e.network, shown.id, true), HOVER_AHEAD_MS);
  };
  const del = async (p: P.PostFact<P.HubId>) => {
    try {
      await api(`/api/posts/${e.network}/${p.id}/delete`, { method: 'POST', body: { account: acting } });
      dropPost(e.network, p.id);
      toast({ title: `Deleted from ${NETWORK_META[e.network].name}`, body: '', kind: 'info' }, 3000);
    } catch (err) {
      toast({ title: 'Could not delete it', body: (err as Error).message, kind: 'error' });
    }
  };
  const ctx: AnswerCtx = {
    network: e.network,
    ...(acting ? { account: acting } : {}),
    onReply: () => setAnswering(answering === 'reply' ? null : 'reply'),
    onQuote: () => setAnswering('quote'),
    acted,
    onActed,
    ...(acc?.unpublish && !e.post.repostOf && isSelfId(shown.author) ? { onDelete: del } : {}),
    pre: (id) => (id === shown.id && replies ? preState(e.network, id) : null),
  };
  const reason = e.reason && (
    <span class="post-mark feed-reason">
      <Icon name={REASON_ICON[e.reason.kind ?? 'other']} size={11} /> {e.reason.text}
    </span>
  );
  const came = via && e.seenBy[0] && (
    <span class="post-mark feed-via" title="The timeline it came through: likes and replies go as its account">
      <span class="feed-via-dot" style={{ background: hue(via.find((x) => x.accountId === e.seenBy[0].accountId && x.feed === e.seenBy[0].feed)?.i ?? 0) }} aria-hidden="true" />
      <span class="feed-via-text">
        {handleOf(accountOf(e.seenBy[0].accountId))} · {e.seenBy[0].feed === 'mine' ? 'Posts' : lineName(e.seenBy[0].accountId, e.seenBy[0].feed)}
        {e.seenBy.length > 1 && ` (+${e.seenBy.length - 1})`}
      </span>
    </span>
  );
  // Roomy gives it a line of its own over the post; snug and dense end the name's line with it.
  const roomy = density.value === 'roomy';
  return (
    <div class="feed-entry" data-entry={e.key} ref={card} onPointerEnter={point} onPointerLeave={() => clearTimeout(hover.current)}>
      {e.above?.map((p) => (
        <Row p={p} network={e.network} line size={FACE[density.value]} />
      ))}
      <Row
        p={e.post}
       
        network={e.network}
        line={false}
        size={FACE[density.value]}
        account={acting}
        above={
          <>
            {reason}
            {roomy && came}
          </>
        }
        aside={!roomy && came}
        below={
          <>
            <PostActions p={shown} ctx={ctx} />
            {answering && (
              <PostComposer
                key={`${answering}:${shown.id}`}
                network={e.network}
                target={answering === 'quote' ? { quote: shown } : { replyTo: shown }}
               
                account={acting}
                autoFocus
                onCancel={() => setAnswering(null)}
                onPosted={() => {
                  setAnswering(null);
                  toast({ title: answering === 'quote' ? 'Quoted' : 'Replied', body: '', kind: 'info' }, 3000);
                }}
              />
            )}
          </>
        }
      />
      {!!e.copies?.length && (
        <p class="feed-copies">
          Also posted as{' '}
          {e.copies.map((c, i) => (
            <>
              {i > 0 && ', '}
              <a href={nav.postHref(e.network, c.post.id)} onClick={(ev) => (ev.preventDefault(), nav.openPost(e.network, c.post.id))}>
                {handleOf(accountOf(c.accountId))}
              </a>
            </>
          ))}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Activity

/** Every account's notifications, or one's, drawn as the feed's page draws them, newest first. */
function ActivityList({ account }: { account?: string }) {
  rev.value;
  const convs = activityConvs(account);
  const keys = convs.map((c) => timelineKey('c', c.id));
  for (const k of keys) timelineRev(k).value;
  useEffect(() => keys.forEach((k) => void loadTimeline(k)), [keys.join()]);
  // What was new when it opened, each account's by its own read line.
  const readTs = useMemo(() => new Map(convs.map((c) => [c.id, Math.min(...c.vantages.map((v) => v.lastReadTs ?? 0))])), [keys.join()]);
  const unread = convs.filter((c) => c.vantages.some((v) => v.unread > 0));
  useEffect(() => {
    if (document.visibilityState === 'visible') for (const c of unread) markRead(c.id);
  }, [unread.map((c) => c.id).join()]);
  const ts = keys.map((k) => timelines.get(k));
  // Each account's units apart (a post is one account's), then together by their newest activity.
  const units = convs.flatMap((c, i) => feedUnits(ts[i]?.messages ?? [], readTs.get(c.id) ?? Infinity)).sort((a, b) => b.ts - a.ts);
  const loading = ts.some((t) => !t || t.loading);
  const hasMore = ts.some((t) => t?.hasMore);
  return (
    <Scroll onEnd={() => keys.forEach((k, i) => ts[i]?.hasMore && !ts[i]!.loading && void loadTimeline(k, true))} can={hasMore && !loading} deps={[units.length]}>
      {units.map((u) => (
        <Unit key={u.key} u={u} />
      ))}
      {loading && <Loading inline label="Loading notifications…" />}
      {!loading && !units.length && (
        <Empty icon="bell" title="Nothing yet">
          {convs.length ? 'When people like, answer or share your posts, mention you or follow you, it shows here.' : 'An account that has notifications (X, Mastodon, Reddit, Lemmy, Substack, Bluesky, LessWrong) shows them here.'}
        </Empty>
      )}
    </Scroll>
  );
}

// ------------------------------------------------------------------ drafts

function DraftsList({ onEdit }: { onEdit: () => void }) {
  useEffect(() => void loadDrafts(), []);
  const ds = drafts.value;
  return (
    <Scroll onEnd={() => {}} can={false} deps={[]}>
      {!ds && <Loading inline label="Loading drafts…" />}
      {ds && !ds.length && (
        <Empty icon="clock" title="No drafts">
          Save a post for later, or schedule one, from the composer.
        </Empty>
      )}
      {ds?.map((d) => (
        <article class={`feed-draft ${d.failed ? 'failed' : ''}`} data-draft={d.id}>
          <div class="feed-draft-head">
            {d.scheduledAt ? (
              <span class="feed-draft-when">
                <Icon name="clock" size={13} /> {d.scheduledAt > Date.now() ? 'Posts' : 'Was due'} {fullTime(d.scheduledAt)}
              </span>
            ) : (
              <span class="feed-draft-when">Draft · {ago(d.updatedAt)}</span>
            )}
            <span class="feed-draft-as">as {d.accounts.map((a) => handleOf(accountOf(a))).join(', ') || 'no account yet'}</span>
          </div>
          <p class="feed-draft-text">{clip(d.text || Object.values(d.own ?? {})[0] || '', 280)}</p>
          {d.failed && (
            <p class="feed-note error" role="alert">
              <Icon name="alert" size={13} /> {d.failed}
            </p>
          )}
          <div class="feed-draft-foot">
            <button class="btn" onClick={() => ((editing.value = d), onEdit())}>
              <Icon name="pencil" size={14} /> Edit
            </button>
            <button
              class="btn danger"
              onClick={() => {
                const undo = scheduleDropDraft(d, (e) => toast({ title: 'Could not delete the draft', body: (e as Error).message, kind: 'error' }));
                toast(
                  {
                    title: 'Draft deleted',
                    body: clip(d.text || Object.values(d.own ?? {})[0] || '', 80) || 'Tap Undo to restore it.',
                    kind: 'info',
                    actionLabel: 'Undo',
                    action: undo,
                  },
                  6000,
                );
              }}
            >
              <Icon name="trash" size={14} /> Delete
            </button>
          </div>
        </article>
      ))}
    </Scroll>
  );
}

// ------------------------------------------------------------------ the composer

const LAST_AS = 'dither.feed.as';
const TEXT = 'dither.feed.text';
const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const keep = (k: string, v: string | null) => {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch {
    /* a private window: kept while the page is open */
  }
};
const fresh = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

const GATE_WORDS: Record<P.ReplyGate, string> = {
  everyone: 'Everyone can reply',
  following: 'Accounts you follow',
  mentioned: 'Only accounts you mention',
  verified: 'Verified accounts',
};

interface Pic {
  local: string;
  name: string;
  mime: string;
  id?: string;
  error?: string;
}

/** What one account would post: its words cut into a thread when they are too long and the network threads. */
function partsFor(text: string, rules: PostRules, split: boolean): { parts: string[]; over: number } {
  const st = composeState(text, rules);
  if (st.remaining >= 0 || !split) return { parts: [text.trim()], over: Math.max(0, -st.remaining) };
  return { parts: splitThread(text, rules), over: 0 };
}

/** A post's fields with what is blank left out. */
const trimmed = (f: P.PostFields): P.PostFields => Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, (v as string).trim()]));

/** Whether a new post can start from this account: it posts, and its network takes more than replies (not LessWrong). */
const startsPosts = (a: P.FeedAccountView) => a.publish && !postRulesFor(a.network)?.replyOnly;
/** An account whose network takes only replies from here: its own timeline has no composer. */
const onlyAnswers = (id: string) => accounts().some((a) => a.accountId === id && !!postRulesFor(a.network)?.replyOnly);

/** The composer: over the posts on a computer, in a sheet from the pencil button on a phone (`sheet`, closed by
 * `onDone` once posted or saved). */
function FeedComposer({ fixed, sheet, onDone }: { fixed?: string; sheet?: boolean; onDone?: () => void }) {
  accountsRev.value;
  const accs = accounts().filter(startsPosts);
  const first = () => {
    const last = (read(LAST_AS) ?? '').split(',').filter((a) => accs.some((x) => x.accountId === a));
    return fixed && accs.some((a) => a.accountId === fixed) ? [fixed] : last.length ? last : accs.slice(0, 1).map((a) => a.accountId);
  };
  const [as, setAs] = useState<string[]>(first);
  const [text, setText] = useState(() => read(TEXT) ?? '');
  const [own, setOwn] = useState<Record<string, string> | null>(null);
  // A title and a place per account whose network has them (Reddit, Lemmy); one content warning for those that take one.
  const [fields, setFields] = useState<Record<string, P.PostFields>>({});
  const [warning, setWarning] = useState<string | null>(null);
  const [split, setSplit] = useState(true);
  const [gate, setGate] = useState<P.ReplyGate>('everyone');
  const [pics, setPics] = useState<Pic[]>([]);
  const [poll, setPoll] = useState<P.PostPollDraft | null>(null);
  const [when, setWhen] = useState<number | null>(null);
  const [draftId, setDraftId] = useState(fresh);
  const [key, setKey] = useState(fresh);
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState<P.PublishResult[] | null>(null);
  // Open from the start only when roomy (look.ts); snug and dense keep it one line until it is used.
  const roomy = density.value === 'roomy' && !isPhone.value;
  const [open, setOpen] = useState(roomy || !!text || !!sheet);
  useEffect(() => void (sheet && setTimeout(() => area.current?.focus(), 300)), []);
  const file = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const blank = !text.trim() && !own && !pics.length && !poll && when === null && !Object.values(fields).some((f) => f.title || f.place) && !warning;
  // Roomy opens it; snug or dense closes it to its line, when nothing is written in it.
  useEffect(() => void (roomy ? setOpen(true) : blank && !sheet && setOpen(false)), [roomy]);
  // Snug or dense: a click outside it with nothing written closes it to its line again. On the click, not the press:
  // closed on the press, what was pressed would move from under the pointer before its release, and the click be lost.
  useEffect(() => {
    if (roomy || sheet || !open || !blank) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    addEventListener('click', away, true);
    return () => removeEventListener('click', away, true);
  }, [roomy, sheet, open, blank]);
  // The accounts come after the first draw: pick then.
  useEffect(() => {
    if (!as.length && accs.length) setAs(first());
  }, [accs.length]);
  useEffect(() => keep(TEXT, text), [text]);
  // A draft opened from Drafts.
  const ed = editing.value;
  useEffect(() => {
    if (!ed) return;
    editing.value = null;
    setAs(ed.accounts.length ? ed.accounts : first());
    setText(ed.text);
    setOwn(ed.own && Object.keys(ed.own).length ? ed.own : null);
    setFields(ed.fields ?? {});
    setWarning(Object.values(ed.fields ?? {}).find((f) => f.warning)?.warning ?? null);
    setGate(ed.replies ?? 'everyone');
    setWhen(ed.scheduledAt ?? null);
    setDraftId(ed.id);
    setKey(fresh());
    setResults(null);
    setOpen(true);
    setTimeout(() => area.current?.focus());
  }, [ed]);
  // The box grows with what is written.
  useEffect(() => {
    const a = area.current;
    if (!a) return;
    a.style.height = 'auto';
    a.style.height = `${Math.min(a.scrollHeight, 360)}px`;
  }, [text, open]);

  if (!accs.length || (fixed && onlyAnswers(fixed))) return null;
  const chosen = accs.filter((a) => as.includes(a.accountId));
  const rulesOf = (a: P.FeedAccountView) => postRulesFor(a.network)!;
  const words = rulesOf(chosen[0] ?? accs[0]).words;
  const textOf = (a: P.FeedAccountView) => own?.[a.accountId] ?? text;
  const plans = chosen.map((a) => ({ a, rules: rulesOf(a), ...partsFor(textOf(a), rulesOf(a), split) }));
  const gates = chosen.length ? chosen.map((a) => rulesOf(a).replyGates).reduce((x, y) => x.filter((g) => y.includes(g))) : [];
  const noMedia = chosen.filter((a) => !a.media);
  const maxPics = chosen.length ? Math.min(...chosen.map((a) => rulesOf(a).media.images)) : 0;
  const video = pics.some((p) => p.mime.startsWith('video/'));
  // A poll (X): where every account posting can make one, and never beside pictures. It goes now, not from a draft.
  const pollRules = chosen.length > 0 && chosen.every((a) => a.poll && rulesOf(a).poll) ? rulesOf(chosen[0]).poll! : null;
  const asked = poll && pollRules && !pics.length ? pollToSend(poll) : null;
  const pollProblem = asked ? (chosen.map((a) => postPollProblem(asked, rulesOf(a), NETWORK_META[a.network].name)).find(Boolean) ?? null) : null;
  const canAddPic = !noMedia.length && !asked && pics.length < (video ? 1 : maxPics);
  const uploading = pics.some((p) => !p.id && !p.error);
  const offline = chosen.filter((a) => !a.online);
  // A titled post (Reddit, Lemmy) may have no words of its own.
  const empty = plans.some((p) => !p.parts.join('').trim() && !(p.rules.title && fields[p.a.accountId]?.title?.trim())) && !pics.length;
  const over = plans.filter((p) => p.over > 0);
  const fieldsOf = (a: P.FeedAccountView): P.PostFields => ({ ...fields[a.accountId], ...(warning?.trim() && rulesOf(a).warning ? { warning: warning.trim() } : {}) });
  const fieldProblems = chosen.map((a) => ({ a, why: postFieldsProblem(fieldsOf(a), rulesOf(a), false, NETWORK_META[a.network].name) })).filter((x) => x.why);
  const needsFields = chosen.filter((a) => rulesOf(a).title || rulesOf(a).place);
  const takesWarning = chosen.some((a) => rulesOf(a).warning);
  const setField = (id: string, k: keyof P.PostFields, v: string) => setFields((f) => ({ ...f, [id]: { ...f[id], [k]: v } }));
  const sendable = chosen.length > 0 && !empty && !over.length && !fieldProblems.length && !pollProblem && !uploading && !pics.some((p) => p.error) && !offline.length && !(pics.length && noMedia.length);
  const scheduleAt = when;

  const toggle = (id: string) => {
    if (fixed) return;
    const next = as.includes(id) ? as.filter((x) => x !== id) : [...as, id];
    setAs(next);
    if (own) setOwn(Object.fromEntries(next.map((a) => [a, own[a] ?? text])));
  };
  const clear = () => {
    setText('');
    setOwn(null);
    setPics([]);
    setPoll(null);
    setWhen(null);
    setGate('everyone');
    setFields({});
    setWarning(null);
    setDraftId(fresh());
    setKey(fresh());
  };
  const addFiles = async (files: FileList | null) => {
    if (!files) return;
    const add = [...files].slice(0, Math.max(0, maxPics - pics.length));
    for (const f of add) {
      const pic: Pic = { local: URL.createObjectURL(f), name: f.name, mime: f.type || 'application/octet-stream' };
      setPics((ps) => [...ps, pic]);
      try {
        const up = await uploadFile(f, f.name, pic.mime);
        setPics((ps) => ps.map((p) => (p.local === pic.local ? { ...p, id: up.id } : p)));
      } catch (e) {
        setPics((ps) => ps.map((p) => (p.local === pic.local ? { ...p, error: (e as Error).message } : p)));
      }
    }
  };
  const destinations = (only?: string[]): P.PublishDestination[] =>
    plans
      .filter((p) => !only || only.includes(p.a.accountId))
      .map((p) => ({ accountId: p.a.accountId, text: p.parts[0] ?? '', ...(p.parts.length > 1 ? { parts: p.parts.slice(1) } : {}), ...trimmed(fieldsOf(p.a)) }));
  const post = async (only?: string[]) => {
    if (sending) return;
    setSending(true);
    const pressKey = only ? fresh() : key;
    try {
      const v = await api<P.PublishView>('/api/feed/publish', {
        method: 'POST',
        body: {
          key: pressKey,
          destinations: destinations(only),
          ...(pics.length ? { media: pics.map((p) => p.id!) } : {}),
          ...(gate !== 'everyone' ? { replies: gate } : {}),
          ...(asked ? { poll: asked } : {}),
        } satisfies P.PublishRequest,
      });
      const had = only ? (results ?? []).filter((r) => !only.includes(r.accountId)) : [];
      const all = [...had, ...v.results];
      setResults(all);
      const ok = v.results.filter((r) => r.ok && r.post);
      if (ok.length) {
        const [lead, ...rest] = ok;
        const net = accountOf(lead.accountId)?.network ?? 'x';
        addMine([
          {
            key: `${net}:${lead.post!.id}`,
            network: net,
            post: lead.post!,
            seenBy: [{ accountId: lead.accountId, feed: 'mine' }],
            ...(rest.length ? { copies: rest.map((r) => ({ accountId: r.accountId, post: r.post! })) } : {}),
            at: lead.post!.ts,
          },
        ]);
      }
      if (all.every((r) => r.ok)) {
        keep(LAST_AS, as.join(','));
        if (editing.value === null && drafts.value?.some((d) => d.id === draftId)) void dropDraft(draftId).catch(() => {});
        clear();
        toast({ title: all.length > 1 ? `Posted as ${all.map((r) => handleOf(accountOf(r.accountId))).join(' and ')}` : 'Posted', body: '', kind: 'info' }, 3000);
        onDone?.();
      }
    } catch (e) {
      toast({ title: 'Could not post', body: (e as Error).message, kind: 'error' });
    }
    setSending(false);
  };
  const save = async (schedule: boolean) => {
    try {
      const d = await saveDraft(draftId, {
        text,
        accounts: as,
        ...(own ? { own } : {}),
        ...(chosen.some((a) => Object.keys(trimmed(fieldsOf(a))).length) ? { fields: Object.fromEntries(chosen.map((a) => [a.accountId, trimmed(fieldsOf(a))])) } : {}),
        ...(gate !== 'everyone' ? { replies: gate } : {}),
        ...(schedule && scheduleAt ? { scheduledAt: scheduleAt } : {}),
      });
      clear();
      toast({ title: d.scheduledAt ? `Scheduled for ${fullTime(d.scheduledAt)}` : 'Saved to Drafts', body: '', kind: 'info' }, 3000);
      onDone?.();
    } catch (e) {
      toast({ title: 'Could not save it', body: (e as Error).message, kind: 'error' });
    }
  };

  const asCue = postingAsSummary(chosen.map((a) => handleOf(a)));
  const asTitle = chosen.length
    ? `Posting as ${chosen.map((a) => `${handleOf(a)} (${NETWORK_META[a.network].name})`).join(', ')}`
    : 'Choose an account to post as';
  if (!open)
    return (
      <button
        type="button"
        class="compose-closed feed-compose-closed"
        onClick={() => (setOpen(true), setTimeout(() => area.current?.focus()))}
        data-composer="feed"
        title={asTitle}
      >
        <span class="compose-closed-placeholder">{words.placeholder}</span>
        {asCue && (
          <span class="feed-compose-as" data-posting-as={chosen.map((a) => a.accountId).join(',')}>
            {chosen[0] && (
              <Avatar
                id={chosen[0].identityId ?? chosen[0].accountId}
                name={authorName(chosen[0].identityId)}
                url={identityAvatar(chosen[0].identityId)}
                size={18}
              />
            )}
            <span class="feed-compose-as-label">
              Posting as <b>{asCue.short}</b>
            </span>
          </span>
        )}
        <span class="compose-closed-btn">{words.post}</span>
      </button>
    );
  const failed = (results ?? []).filter((r) => !r.ok);
  // Save, and Post (or Schedule): at the foot on a computer, at the top right of a phone's sheet, clear of the keyboard.
  const saveBtn = (
    <button class={sheet ? 'link-btn' : 'btn'} disabled={sending || !!asked || (!text.trim() && !own)} onClick={() => void save(false)} title={asked ? 'A post with a poll goes now: a draft keeps no poll' : 'Keep it on the hub, in Drafts'}>
      Save
    </button>
  );
  const send =
    when !== null ? (
      <button class="btn primary compose-send" disabled={!chosen.length || empty || !!over.length || !!fieldProblems.length || !scheduleAt || scheduleAt < Date.now()} onClick={() => void save(true)}>
        Schedule
      </button>
    ) : (
      <button class="btn primary compose-send" disabled={!sendable || sending} onClick={() => void post()} title={`${words.post} (Ctrl+Enter)`}>
        {sending ? 'Posting…' : chosen.length > 1 ? `${words.post} to ${chosen.length}` : words.post}
      </button>
    );
  return (
    <div class={`post-composer feed-composer ${sheet ? 'in-sheet' : ''}`} data-composer="feed" ref={box}>
      {sheet && (
        <header class="feed-compose-head">
          <button class="link-btn" onClick={onDone}>
            Cancel
          </button>
          <h3>New post</h3>
          {saveBtn}
          {send}
        </header>
      )}
      {/* Who posts it: your accounts' pictures, each pressed in or out, and their names in words. */}
      <div class="feed-as" role="group" aria-label="Post as">
        <div class="feed-as-faces">
          {accs.map((a) => {
            const on = as.includes(a.accountId);
            return (
              <button
                class={`feed-as-face ${on ? 'on' : ''} ${a.online ? '' : 'off'}`}
                aria-pressed={on}
                aria-label={`Post as ${handleOf(a)}`}
                disabled={!!fixed && a.accountId !== fixed}
                title={a.online ? `${handleOf(a)} on ${NETWORK_META[a.network].name}` : `${handleOf(a)} is not connected`}
                onClick={() => toggle(a.accountId)}
                data-as={a.accountId}
              >
                <Avatar id={a.identityId ?? a.accountId} name={authorName(a.identityId)} url={identityAvatar(a.identityId)} size={sheet ? 38 : 32} />
                {on && (
                  <span class="feed-as-tick" aria-hidden="true">
                    <Icon name="check" size={10} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <span class="feed-as-names">
          {chosen.length ? (
            <>
              Posting as <b>{chosen.map((a) => handleOf(a)).join(' and ')}</b>
            </>
          ) : (
            'Tap a picture to choose who posts it'
          )}
        </span>
      </div>
      {/* Where a post goes and its title, on a network that has them: a subreddit or community, as text this round. */}
      {needsFields.map((a) => {
        const r = rulesOf(a);
        const f = fields[a.accountId] ?? {};
        return (
          <div class="feed-fields" data-fields={a.network}>
            {needsFields.length + chosen.length > 2 && <span class="feed-own-who">{handleOf(a)}</span>}
            {r.place && (
              <input
                class="feed-place"
                value={f.place ?? ''}
                placeholder={r.place.example}
                aria-label={`${r.place.noun[0]!.toUpperCase()}${r.place.noun.slice(1)} on ${NETWORK_META[a.network].name}`}
                onInput={(e) => setField(a.accountId, 'place', (e.currentTarget as HTMLInputElement).value)}
                disabled={sending}
              />
            )}
            {r.title && (
              <input
                class="feed-title"
                value={f.title ?? ''}
                placeholder="Title"
                maxLength={r.title.maxLength + 50}
                aria-label={`Title on ${NETWORK_META[a.network].name}`}
                onInput={(e) => setField(a.accountId, 'title', (e.currentTarget as HTMLInputElement).value)}
                disabled={sending}
              />
            )}
          </div>
        );
      })}
      {warning !== null && (
        <input class="feed-warning" value={warning} placeholder="Content warning" aria-label="Content warning" onInput={(e) => setWarning((e.currentTarget as HTMLInputElement).value)} disabled={sending} />
      )}
      {own ? (
        chosen.map((a) => (
          <label class="feed-own">
            <span class="feed-own-who">{handleOf(a)}</span>
            <textarea class="compose-text" rows={2} value={own[a.accountId] ?? ''} aria-label={`What ${handleOf(a)} posts`} onInput={(e) => setOwn({ ...own, [a.accountId]: (e.currentTarget as HTMLTextAreaElement).value })} disabled={sending} />
          </label>
        ))
      ) : (
        <textarea
          ref={area}
          class="compose-text"
          rows={2}
          value={text}
          placeholder={words.placeholder}
          aria-label={words.post}
          onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && sendable) (e.preventDefault(), void post());
          }}
          disabled={sending}
        />
      )}
      {pics.length > 0 && (
        <div class="feed-pics">
          {pics.map((p) => (
            <figure class={`feed-pic ${p.error ? 'bad' : p.id ? '' : 'up'}`} title={p.error ?? p.name}>
              {p.mime.startsWith('video/') ? <video src={p.local} muted /> : <img src={p.local} alt={p.name} />}
              <button class="feed-pic-x" title={`Remove ${p.name}`} aria-label={`Remove ${p.name}`} onClick={() => (URL.revokeObjectURL(p.local), setPics(pics.filter((x) => x !== p)))}>
                <Icon name="x" size={12} />
              </button>
              {!p.id && !p.error && <span class="feed-pic-up">Sending…</span>}
            </figure>
          ))}
        </div>
      )}
      {asked && <PollForm poll={poll!} rules={pollRules!} onChange={setPoll} onRemove={() => setPoll(null)} disabled={sending} />}
      {pollProblem && asked!.options.length > 0 && (
        <p class="feed-note" role="note" data-poll-problem>
          <Icon name="info" size={13} /> {pollProblem}
        </p>
      )}
      {plans.some((p) => p.parts.length > 1) && (
        <p class="feed-note" role="note">
          <Icon name="thread" size={13} /> Posts as a thread: {plans.filter((p) => p.parts.length > 1).map((p) => `${p.parts.length} posts on ${handleOf(p.a)}`).join(', ')}.{' '}
          <button class="link-btn" onClick={() => setSplit(false)}>
            Keep it one post
          </button>
        </p>
      )}
      {!split && over.length > 0 && (
        <p class="feed-note" role="note">
          Too long for one post.{' '}
          <button class="link-btn" onClick={() => setSplit(true)}>
            Post it as a thread
          </button>
        </p>
      )}
      {fieldProblems.length > 0 && (text.trim() || Object.values(fields).some((f) => f.title || f.place)) && (
        <p class="feed-note" role="note" data-fields-problem>
          <Icon name="info" size={13} /> {fieldProblems.map((x) => x.why).join(' ')}
        </p>
      )}
      {offline.length > 0 && (
        <p class="feed-note error" role="note">
          <Icon name="alert" size={13} /> {offline.map((a) => handleOf(a)).join(', ')} {offline.length > 1 ? 'are' : 'is'} not connected.
        </p>
      )}
      {pics.length > 0 && noMedia.length > 0 && (
        <p class="feed-note error" role="note">
          <Icon name="alert" size={13} /> Pictures cannot be posted from {noMedia.map((a) => handleOf(a)).join(', ')} yet.
        </p>
      )}
      {when !== null && (
        <div class="feed-sched">
          <Icon name="clock" size={14} /> Post at{' '}
          <DateTimePicker aria-label="Schedule post time" value={when} min={Date.now()} onChange={setWhen} />
          <button class="link-btn" onClick={() => setWhen(null)}>
            Not scheduled
          </button>
        </div>
      )}
      {failed.length > 0 && (
        <div class="feed-results" role="alert">
          {(results ?? []).map((r) => (
            <p class={`feed-result ${r.ok ? 'ok' : 'bad'}`}>
              <Icon name={r.ok ? 'check' : 'alert'} size={13} /> {handleOf(accountOf(r.accountId))}: {r.ok ? 'posted' : r.error}
              {r.unsure && ' Look on the network before posting again.'}
            </p>
          ))}
          <button class="btn" disabled={sending} onClick={() => void post(failed.filter((r) => !r.post).map((r) => r.accountId))}>
            Post again where it failed
          </button>
        </div>
      )}
      <div class="compose-foot feed-foot">
        <input ref={file} type="file" hidden multiple accept="image/*,video/mp4,video/quicktime" onChange={(e) => (void addFiles((e.currentTarget as HTMLInputElement).files), ((e.currentTarget as HTMLInputElement).value = ''))} />
        <button class="icon-btn" disabled={!canAddPic || sending} title={noMedia.length ? `Pictures cannot be posted from ${noMedia.map((a) => handleOf(a)).join(', ')} yet` : 'Add pictures or a video'} aria-label="Add pictures" onClick={() => file.current?.click()}>
          <Icon name="image" size={18} />
        </button>
        {pollRules && !pics.length && (
          <button class="icon-btn feed-poll-add" aria-pressed={!!poll} title={poll ? 'Remove the poll' : 'Add a poll'} aria-label="Poll" onClick={() => (setPoll(poll ? null : newPoll(pollRules)), setWhen(null))} disabled={sending}>
            <Icon name="list" size={18} />
          </button>
        )}
        {takesWarning && (
          <button class={`icon-btn feed-cw ${warning !== null ? 'on' : ''}`} aria-pressed={warning !== null} title={warning === null ? 'Add a content warning' : 'No content warning'} aria-label="Content warning" onClick={() => setWarning(warning === null ? '' : null)} disabled={sending}>
            CW
          </button>
        )}
        {gates.length > 1 && (
          <Picker
            class="feed-gate"
            aria-label="Who can reply"
            title="Who can reply"
            value={gate}
            onChange={(g) => setGate(g as P.ReplyGate)}
            options={gates.map((g) => ({ value: g, label: GATE_WORDS[g] }))}
          />
        )}
        {chosen.length > 1 && (
          <button class="link-btn" onClick={() => setOwn(own ? null : Object.fromEntries(chosen.map((a) => [a.accountId, text])))} title="Different words on each account">
            {own ? 'Same words everywhere' : 'Write each apart'}
          </button>
        )}
        <span class="compose-spacer" />
        {(own ? plans : plans.slice(0, 1)).map((p) => (
          <span class="feed-count" title={handleOf(p.a)}>
            {own && plans.length > 1 && <span class="feed-count-who">{handleOf(p.a)}</span>}
            {/* A thread's count is its last post's, the one being written. */}
            <Ring st={composeState(p.parts.length > 1 ? p.parts[p.parts.length - 1] : textOf(p.a), p.rules)} rules={p.rules} />
          </span>
        ))}
        <button class="icon-btn" title={when === null ? 'Schedule' : 'Not scheduled'} aria-label="Schedule" aria-pressed={when !== null} disabled={sending || !!pics.length || !!asked} onClick={() => setWhen(when === null ? Date.now() + 3_600_000 : null)}>
          <Icon name="clock" size={18} />
        </button>
        {!sheet && saveBtn}
        {!sheet && send}
      </div>
    </div>
  );
}
