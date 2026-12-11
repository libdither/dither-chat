/**
 * A network's notifications as cards (docs/feed.md "The feed's page"): one per post of yours that something happened
 * to, a mention or a reply on its own, a row of faces for follows. The feed's page draws them (FeedView.tsx), and the
 * Feed page's Activity, every account's notifications together (FeedPage.tsx).
 */
import type { ComponentChildren } from 'preact';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import { clip, namesPhrase, reactionCounts, reactorsPhrase, reactWords, shortCount, type FeedTalk, type FeedUnit } from '../../feed.ts';
import { ago, fullTime } from '../../format.ts';
import { authorName } from '../../model.ts';
import { openProfile } from '../../state.ts';
import { Avatar, Linked } from '../bits.tsx';
import { Icon } from '../icons.tsx';
import { ReactorsList } from './Actions.tsx';
import { identityAvatar, isSelfId, useFeedNav } from './nav.ts';
import { Row } from './Post.tsx';

type PostUnit = Extract<FeedUnit, { kind: 'post' }>;
/** Under a post, at most this many of what people said before "N more". */
const TALK_SHOWN = 3;
/** At most this many faces on a line. */
const FACES = 4;
function Faces({ ids, size = 20 }: { ids: string[]; size?: number }) {
  return (
    <span class="feed-stack">
      {ids.slice(0, FACES).map((id) => (
        <Avatar id={id} name={authorName(id)} url={identityAvatar(id)} size={size} />
      ))}
    </span>
  );
}

/** Your post at the head of its card, small: who and when, its words clipped, its first picture; opens its thread. */
function Mine({ p, network }: { p: P.PostFact<P.HubId>; network: P.Network }) {
  const nav = useFeedNav();
  const who = p.author ?? null;
  const pic = p.media?.[0];
  return (
    <a class="feed-mine" href={nav.postHref(network, p.id)} title="Open the thread" onClick={(e) => e.stopPropagation()}>
      <Avatar id={who ?? p.id} name={authorName(who)} url={identityAvatar(who)} size={22} />
      <span class="feed-mine-body">
        <span class="feed-mine-head">
          <b>{isSelfId(who) ? 'Your post' : authorName(who)}</b>{' '}
          <span class="post-handle" title={fullTime(p.ts)}>
            · {ago(p.ts)}
          </span>
        </span>
        {p.text ? <span class="post-clip">{p.text}</span> : <span class="post-clip muted">{pic ? 'A picture' : 'A post'}</span>}
      </span>
      {pic && <img class="feed-mine-pic" src={pic.url} alt={pic.alt ?? ''} loading="lazy" />}
    </a>
  );
}

/** Someone's post that talks to you: theirs in full, opening its thread; the words alone when the network sent no post. */
function Talk({ t, network, above, size, under }: { t: FeedTalk; network: P.Network; above?: ComponentChildren; size?: number; under?: string }) {
  const m = t.message;
  const tag = t.fresh ? 'new' : t.type === 'quote' ? 'quoted' : undefined;
  if (t.theirs) return <Row p={t.theirs} network={network} line={false} size={size ?? 30} tag={tag} above={above} hideQuote={under} />;
  const link = m.feed?.url;
  return (
    <div class="thread-post">
      <button class="thread-face" onClick={() => openProfile(m.authorId)} title={`${authorName(m.authorId)}'s profile`} aria-label={`${authorName(m.authorId)}'s profile`}>
        <Avatar id={m.authorId ?? m.id} name={authorName(m.authorId)} url={identityAvatar(m.authorId)} size={size ?? 30} />
      </button>
      <div class="thread-main">
        {above}
        <span class="thread-head">
          <b>{authorName(m.authorId)}</b>
          <span class="post-handle">· {ago(m.ts)}</span>
          {tag && <span class={`post-tag ${tag === 'new' ? 'new' : ''}`}>{tag}</span>}
        </span>
        <p class="post-text">
          <Linked text={m.body} network={network} markdown={false} />
        </p>
        {link && (
          <a class="post-open" href={link} target="_blank" rel="noreferrer">
            <Icon name="external" size={12} /> Open on {NETWORK_META[network].name}
          </a>
        )}
      </div>
    </div>
  );
}

/** Who liked and reposted a post: Likes and Reposts, each ranked for you by the hub (Actions.tsx ReactorsList). */
function Reactors({ u }: { u: PostUnit }) {
  const [tab, setTab] = useState<'like' | 'repost'>(u.reactors.like.length ? 'like' : 'repost');
  const counts = reactionCounts(u);
  const words = reactWords(u.network);
  return (
    <div class="feed-reactors" role="region" aria-label="Who reacted">
      <div class="feed-reactors-tabs">
        {(['like', 'repost'] as const).map((k) => (
          <button aria-pressed={tab === k} class={`feed-tab ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>
            {k === 'like' ? words.likes : words.reposts} <span class="feed-tab-n">{shortCount(counts[k])}</span>
          </button>
        ))}
      </div>
      <ReactorsList network={u.network} post={u.post.id} kind={tab} count={counts[tab]} />
    </div>
  );
}

/** One post of yours and what came of it. */
function PostCard({ u }: { u: PostUnit }) {
  const nav = useFeedNav();
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(false);
  const talk = all ? u.talk : u.talk.slice(0, TALK_SHOWN);
  const counts = reactionCounts(u);
  const reacted = u.reactors.like.length + u.reactors.repost.length > 0;
  const replies = counts.reply;
  const phrase = reactorsPhrase(u, authorName);
  return (
    <article class={`feed-unit ${u.fresh ? 'fresh' : ''}`} data-unit="post" data-post={u.post.id}>
      <Mine p={u.post} network={u.network} />
      {talk.length > 0 && (
        <div class="feed-talk">
          {talk.map((t) => (
            <Talk t={t} network={u.network} under={u.post.id} />
          ))}
        </div>
      )}
      <div class="feed-unit-foot">
        {u.talk.length > TALK_SHOWN && (
          <button class="feed-link" onClick={() => setAll(!all)}>
            {all ? 'Fewer' : `${u.talk.length - TALK_SHOWN} more`}
          </button>
        )}
        {replies > 0 && (
          <a class="feed-link" href={nav.postHref(u.network, u.post.id)}>
            The thread: {replies.toLocaleString()} {replies === 1 ? 'reply' : 'replies'} ›
          </a>
        )}
      </div>
      {reacted && (
        <>
          <button class="feed-react" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span class="feed-react-counts">
              {counts.like > 0 && (
                <span class="like">
                  <Icon name={reactWords(u.network).likeIcon} size={13} /> {shortCount(counts.like)}
                </span>
              )}
              {counts.repost > 0 && (
                <span class="repost">
                  <Icon name="repeat" size={13} /> {shortCount(counts.repost)}
                </span>
              )}
            </span>
            <span class="feed-react-who">{phrase}</span>
            <Faces ids={u.reactors.like.length ? u.reactors.like : u.reactors.repost} size={18} />
            <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
          </button>
          {open && <Reactors u={u} />}
        </>
      )}
    </article>
  );
}

const SAID: Record<FeedTalk['type'], (hasPost: boolean) => string> = {
  mention: () => 'mentioned you',
  reply: () => 'replied to you',
  quote: () => 'quoted you',
};

export function Unit({ u }: { u: FeedUnit }) {
  if (u.kind === 'post') return <PostCard u={u} />;
  if (u.kind === 'said')
    return (
      <article class={`feed-unit ${u.fresh ? 'fresh' : ''}`} data-unit="said">
        <Talk
          t={u.talk}
          network={u.network}
          size={36}
          above={
            <span class="post-mark">
              <Icon name={u.talk.type === 'mention' ? 'at' : u.talk.type} size={11} /> {SAID[u.talk.type](false)}
            </span>
          }
        />
      </article>
    );
  if (u.kind === 'follow')
    return (
      <article class={`feed-unit feed-slim ${u.fresh ? 'fresh' : ''}`} data-unit="follow">
        <span class="feed-slim-icon">
          <Icon name="userPlus" size={16} />
        </span>
        <span class="feed-stack">
          {u.actors.slice(0, 8).map((id) => (
            <button class="feed-face" onClick={() => openProfile(id)} title={authorName(id)} aria-label={`${authorName(id)}'s profile`}>
              <Avatar id={id} name={authorName(id)} url={identityAvatar(id)} size={24} />
            </button>
          ))}
        </span>
        <span class="feed-slim-what">
          <b>{namesPhrase(u.actors.slice(0, 3).map(authorName), u.actors.length)}</b> followed you
        </span>
        <span class="feed-when" title={fullTime(u.ts)}>
          {ago(u.ts)}
        </span>
      </article>
    );
  return (
    <article class={`feed-unit feed-slim ${u.fresh ? 'fresh' : ''}`} data-unit="other">
      <span class="feed-slim-icon">
        <Icon name="bell" size={16} />
      </span>
      <span class="feed-slim-what">
        {u.text}
        {u.post?.text && <span class="muted"> · “{clip(u.post.text, 60)}”</span>}
      </span>
      <span class="feed-when" title={fullTime(u.ts)}>
        {ago(u.ts)}
      </span>
    </article>
  );
}
