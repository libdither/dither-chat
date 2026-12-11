/**
 * A post, drawn the same wherever it shows (docs/feed.md "The feed's page"): in a thread, under one of your posts in the
 * feed, in the posts the hub logged, on a profile. Nothing here is X's: a post is who, when, words, pictures, what it
 * quotes and its counts, which a Mastodon toot, a Reddit or YouTube comment or a Discourse reply also is.
 */
import type { ComponentChildren } from 'preact';
import type * as P from '@dither-chat/protocol';
import { languageName, needsTranslation } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { opensPost, reactWords, shortCount } from '../../feed.ts';
import { ago, fullTime } from '../../format.ts';
import { authorName } from '../../model.ts';
import { loadTranslation, openProfile, translation } from '../../state.ts';
import { Avatar, Linked } from '../bits.tsx';
import { Icon } from '../icons.tsx';
import { identityAvatar, identityHandle, useFeedNav } from './nav.ts';
import { Extras, Gate, Gone, Lock, Pics } from './PostParts.tsx';
import { askTranslation, trRev, trState } from './translate.ts';

/**
 * One post's text with its links (and on X its @handles); in another language, translated (docs/translate.md): by
 * itself when the settings say so, else on "Translate post". Shown under the original ("Translated from Japanese by
 * Grok via X · Hide") or in its place ("· Show original"), as the settings say; either way a press goes back.
 */
export function Text({ p, network, cls }: { p: P.PostFact<P.HubId>; network: P.Network; cls: string }) {
  trRev.value;
  const tr = translation.value;
  useEffect(() => void loadTranslation(), []);
  const [asked, setAsked] = useState(false);
  // The reader's own choice on this post: the original in place of the translation, or the translation hidden.
  const [flipped, setFlipped] = useState(false);
  const set = tr?.settings;
  const can = !!set && !!p.text && needsTranslation(p.lang, set.to) && (tr!.networks.includes(network) || !!set.serverUrl);
  const want = can && (set!.auto || asked);
  const item: P.TranslateItem | null = want ? { key: `${network}:${p.id}`, text: p.text, network, post: p.id, ...(p.lang ? { lang: p.lang } : {}) } : null;
  useEffect(() => {
    if (item && set) askTranslation(item, set.to);
  }, [item?.key, set?.to]);
  if (!p.text) return null;
  const original = (
    <p class={cls}>
      <Linked text={p.text} network={network} markdown={false} />
    </p>
  );
  if (!can || !set) return original;
  const stop = (e: Event) => e.stopPropagation();
  if (!want)
    return (
      <>
        {original}
        <button class="tr-ask" onClick={(e) => (stop(e), setAsked(true))}>
          Translate post
        </button>
      </>
    );
  const st = trState(set.to, item!.key);
  const from = languageName((st?.s === 'done' && st.t.from) || p.lang || '');
  if (!st || st.s === 'loading')
    return (
      <>
        {original}
        <span class="tr-note tr-busy" aria-live="polite">
          <Icon name="globe" size={12} /> Translating from {from}…
        </span>
      </>
    );
  if (st.s === 'failed')
    return (
      <>
        {original}
        <span class="tr-note tr-failed">
          <Icon name="globe" size={12} /> Could not translate: {st.why}
          <button class="tr-btn" onClick={(e) => (stop(e), askTranslation(item!, set.to, true))}>
            Try again
          </button>
        </span>
      </>
    );
  const said = `Translated from ${from} by ${st.t.by}`;
  const translated = (
    <p class={`${cls} tr-text`} lang={set.to}>
      <Linked text={st.t.text} network={network} markdown={false} />
    </p>
  );
  if (set.show === 'replace')
    return (
      <>
        {flipped ? original : translated}
        <span class="tr-note">
          <Icon name="globe" size={12} /> {flipped ? `Written in ${from}` : said} ·{' '}
          <button class="tr-btn" aria-pressed={flipped} onClick={(e) => (stop(e), setFlipped(!flipped))}>
            {flipped ? 'Show translation' : 'Show original'}
          </button>
        </span>
      </>
    );
  return (
    <>
      {original}
      {flipped ? (
        <button class="tr-ask" onClick={(e) => (stop(e), setFlipped(false))}>
          Show translation
        </button>
      ) : (
        <div class="tr-box">
          <span class="tr-note">
            <Icon name="globe" size={12} /> {said} ·{' '}
            <button class="tr-btn" onClick={(e) => (stop(e), setFlipped(true))}>
              Hide
            </button>
          </span>
          {translated}
        </div>
      )}
    </>
  );
}

export function Counts({ p, big, network }: { p: P.PostFact<P.HubId>; big?: boolean; network?: P.Network }) {
  const c = p.counts;
  if (!c) return null;
  // In the network's words: Mastodon's favourites and boosts, Reddit's comments and upvotes, Substack's restacks,
  // LessWrong's comments and karma.
  const w = reactWords(network);
  const one = (many: string) => many.toLowerCase().replace(/s$/, '');
  const items: [number | undefined, string, string][] = [
    network === 'reddit' || network === 'lesswrong' ? [c.replies, 'comment', 'comments'] : [c.replies, 'reply', 'replies'],
    [c.reposts, one(w.reposts), w.reposts.toLowerCase()],
    [c.quotes, 'quote', 'quotes'],
    [c.likes, one(w.likes), w.likes.toLowerCase()],
    [c.bookmarks, 'bookmark', 'bookmarks'],
    [c.views, 'view', 'views'],
  ];
  const shown = items.filter(([n]) => n !== undefined && (big || n > 0));
  if (!shown.length) return null;
  return (
    <span class={`post-counts ${big ? 'big' : ''}`}>
      {shown.map(([n, one, many]) => (
        <span title={`${n!.toLocaleString()} ${n === 1 ? one : many}`}>
          <b>{shortCount(n!)}</b> {n === 1 ? one : many}
        </span>
      ))}
    </span>
  );
}

/**
 * A quoted post inside one: its byline and words, opening its own thread where threads open (beside the list on the
 * Feed page). Not a link, so its words can be selected as the post's own can; a press that ends a selection opens
 * nothing. `still`: shown only (the post being quoted, in the composer).
 */
export function QuotedIn({ p, network, still }: { p: P.PostFact<P.HubId>; network: P.Network; still?: boolean }) {
  const nav = useFeedNav();
  const who = p.author ?? null;
  const href = nav.postHref(network, p.id);
  const open = (e: MouseEvent | KeyboardEvent) => {
    e.stopPropagation();
    if (still || ('button' in e && e.button !== 0) || getSelection()?.toString()) return;
    if (e.metaKey || e.ctrlKey) return void window.open(href, '_blank', 'noopener');
    nav.openPost(network, p.id);
  };
  // A quoted post the network does not show: its words for why, where the quote would be.
  if (p.unavailable)
    return (
      <div class="post-quoted thread-quoted still" data-quote={p.id}>
        <Gone p={p} />
      </div>
    );
  const kind = p.media?.[0] && p.media[0].kind !== 'image' ? p.media[0].kind : null;
  const handle = identityHandle(who);
  return (
    <div
      class={`post-quoted thread-quoted ${still ? 'still' : ''}`}
      data-quote={p.id}
      {...(still ? {} : { role: 'link', tabIndex: 0, title: 'Open the quoted post', 'data-href': href })}
      onClick={open}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && open(e)}
    >
      <span class="post-by">
        <Avatar id={who ?? p.id} name={authorName(who)} url={identityAvatar(who)} size={16} />
        <b>{authorName(who)}</b>
        {handle && <span class="post-handle">@{handle}</span>}
        <span class="post-handle">· {ago(p.ts)}</span>
      </span>
      {p.text && <span class="post-clip">{p.text}</span>}
      {p.media?.[0] && !p.media[0].warning && <img class="thread-quoted-pic" src={p.media[0].url} alt={p.media[0].alt ?? ''} loading="lazy" />}
      {(p.locked || p.poll || p.card || kind || p.media?.[0]?.warning) && (
        <span class="post-mark">{p.locked ? 'Locked' : p.poll ? 'Poll' : p.media?.[0]?.warning ? p.media[0].warning : kind === 'gif' ? 'GIF' : kind === 'video' ? 'Video' : (p.card!.title ?? p.card!.site ?? 'Link')}</span>
      )}
    </div>
  );
}

/** Where it was posted, when not on its author's profile: "in r/rust", "in !rust@lemmy.example", a publication. */
export function Place({ p }: { p: P.PostFact<P.HubId> }) {
  if (!p.place) return null;
  return (
    <span class="post-mark post-place">
      in{' '}
      {p.place.url ? (
        <a href={p.place.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
          {p.place.name}
        </a>
      ) : (
        p.place.name
      )}
    </span>
  );
}

/** A post behind its content warning (Mastodon, Misskey): the warning, and the words and pictures once opened. */
export function Folded({ warning, children }: { warning?: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  if (!warning) return <>{children}</>;
  return (
    <>
      <button class="post-warning" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>
        <Icon name="alert" size={13} /> <span class="post-warning-text">{warning}</span> <span class="post-warning-btn">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && children}
    </>
  );
}

/** Someone's name and handle, opening their profile. */
export function Who({ id }: { id: string | null }) {
  const name = authorName(id);
  const handle = identityHandle(id);
  return (
    <button class="post-who" onClick={(e) => (e.stopPropagation(), openProfile(id))} title={`${name}'s profile`}>
      <b>{name}</b>
      {handle && <span class="post-handle">@{handle}</span>}
    </button>
  );
}

/** A post in a thread, small: their picture on the left with the line down to the next, then who, when and what. */
export function Row({ p, network, line, focal, size = 36, above, tag, aside, hideQuote, below, account }: {
  p: P.PostFact<P.HubId>;
  network: P.Network;
  line: boolean;
  focal?: boolean;
  /** Its picture's size. */
  size?: number;
  /** Marks over it ("Pinned", "replied to your post"). */
  above?: ComponentChildren;
  /** A word after its time ("new", "quoted"). */
  tag?: string;
  /** At the end of its name's line, giving way first where the line is short (the timeline it came through). */
  aside?: ComponentChildren;
  /** Leave out the post it quotes when it is this one (a quote under the post it quotes, in the feed). */
  hideQuote?: string;
  /** In place of its counts: what can be done to it (Actions.tsx), and a composer answering it. */
  below?: ComponentChildren;
  /** The account a vote in its poll goes as (the Feed page: the one whose timeline showed it); else the hub picks. */
  account?: string;
}) {
  const nav = useFeedNav();
  const shown = p.repostOf ?? p;
  const who = shown.author ?? null;
  // A post the network does not show (what this one answers, in a thread): its words for why, in the post's place.
  if (shown.unavailable)
    return (
      <article class={`thread-post thread-gone ${line ? 'line' : ''}`} data-post={shown.id}>
        <span class="thread-face thread-gone-face" style={{ width: `${size}px` }} aria-hidden="true" />
        <div class="thread-main">
          <Gone p={shown} />
        </div>
      </article>
    );
  const open = (e: MouseEvent) => {
    if (focal || !opensPost(e)) return;
    nav.openPost(network, shown.id);
  };
  return (
    <article class={`thread-post ${line ? 'line' : ''}`} data-post={shown.id} onClick={open} tabIndex={focal ? undefined : 0} onKeyDown={(e) => !focal && e.key === 'Enter' && e.target === e.currentTarget && nav.openPost(network, shown.id)}>
      <button class="thread-face" onClick={(e) => (e.stopPropagation(), openProfile(who))} title={`${authorName(who)}'s profile`} aria-label={`${authorName(who)}'s profile`}>
        <Avatar id={who ?? shown.id} name={authorName(who)} url={identityAvatar(who)} size={size} />
      </button>
      <div class="thread-main">
        {above}
        {p.repostOf && (
          <span class="post-mark">
            <Icon name="repeat" size={11} /> {authorName(p.author ?? null)} {reactWords(network).reposted}
          </span>
        )}
        <div class="thread-head">
          <Who id={who} />
          <span class="post-handle" title={fullTime(shown.ts)}>
            · {ago(shown.ts)}
          </span>
          {shown.edited && (
            <span class="post-tag" title="Its author changed it after posting">
              Edited
            </span>
          )}
          {tag && <span class={`post-tag ${tag === 'new' ? 'new' : ''}`}>{tag}</span>}
          {aside && <span class="post-aside">{aside}</span>}
        </div>
        <Place p={shown} />
        <Gate p={shown} />
        {shown.title && <h3 class="post-title">{shown.title}</h3>}
        <Lock p={shown} network={network} />
        <Folded warning={shown.warning}>
          <Text p={shown} network={network} cls="post-text" />
          <Pics media={shown.media} href={shown.url} />
          <Extras p={shown} network={network} account={account} />
        </Folded>
        {shown.quoteOf && shown.quoteOf.id !== hideQuote && <QuotedIn p={shown.quoteOf} network={network} />}
        {below ?? <Counts p={shown} network={network} />}
      </div>
    </article>
  );
}
