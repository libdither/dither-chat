/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
/**
 * What a post holds beyond its words (docs/feed.md "What a post can hold"), drawn the same for every network that
 * brings it: pictures, a video that plays in place, a GIF that loops, a picture under the network's warning, a link's
 * card, a poll, a note readers added, a post that cannot be shown, a post locked to the reader and a post's files.
 */
import { Fragment, h } from 'preact';
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
// Its own path, so the rules ride in this chunk, not the app's start.
import { postRulesFor } from '@dither-chat/protocol/compose';
import { NETWORK_META } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { api, db, metaRev } from '../../state.ts';
import type { Kit } from './lazy.tsx';
import { fileKind, fileMeta, lockHref, lockPrice } from './postfiles.ts';

/** Whether an account on the network can do this: `account` when the page names one, else any connected one. */
export function accountCan(network: P.Network, cap: P.Capability, account?: string): boolean {
  metaRev.value; // an account connecting, or learning to
  const ok = (a: P.AccountView | undefined) => !!a && a.network === network && a.status === 'online' && a.capabilities.includes(cap);
  return account ? ok(db.accounts.get(account)) : [...db.accounts.values()].some(ok);
}

/** "0:10", "1:02:03". */
function clock(ms: number): string {
  const s = Math.round(ms / 1000);
  const hours = Math.floor(s / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours ? `${hours}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/**
 * One picture, video or GIF. A video plays here once pressed, in the app's player; a GIF loops silently with no
 * controls; one the network gave no file for shows its poster and opens the post there. One under a warning stays
 * covered, unloaded, until pressed.
 */
function Medium({ m, kit, href }: { m: P.PostMedia; kit: Kit; href?: string }) {
  const [covered, setCovered] = useState(!!m.warning);
  const [playing, setPlaying] = useState(false);
  const stop = (e: Event) => e.stopPropagation();
  const size = m.width && m.height ? { width: m.width, height: m.height } : {};
  const what = m.kind === 'image' ? 'picture' : m.kind === 'gif' ? 'GIF' : 'video';
  if (covered)
    return (
      <button class="post-pic post-veil" style={m.width && m.height ? { aspectRatio: `${m.width} / ${m.height}` } : undefined} aria-label={`${m.warning}: show the ${what}`} onClick={(e) => (stop(e), setCovered(false))}>
        <kit.Icon name="eyeOff" size={18} />
        <span class="post-veil-why">{m.warning}</span>
        <span class="post-veil-show">Show</span>
      </button>
    );
  if (m.kind === 'gif' && m.play)
    return (
      <span class="post-pic post-gif">
        <video src={m.play.url} poster={m.url} autoplay loop muted playsInline preload="auto" aria-label={m.alt || 'GIF'} {...size} />
        <span class="post-pic-kind">GIF</span>
      </span>
    );
  if (m.kind === 'video' && m.play) {
    if (playing)
      return (
        <span class="post-pic post-video" onClick={stop}>
          <kit.Video src={m.play.url} poster={m.url} width={m.play.width ?? m.width} height={m.play.height ?? m.height} autoPlay label={m.alt || 'Video'} />
        </span>
      );
    return (
      <button class="post-pic post-play" aria-label={`Play the video${m.durationMs ? `, ${clock(m.durationMs)}` : ''}`} title={m.alt || 'Play the video'} onClick={(e) => (stop(e), setPlaying(true))}>
        <img src={m.url} alt={m.alt ?? ''} loading="lazy" {...size} />
        <span class="post-play-mark" aria-hidden="true">
          <kit.Icon name="play" size={22} />
        </span>
        {!!m.durationMs && <span class="post-pic-kind">{clock(m.durationMs)}</span>}
      </button>
    );
  }
  // A picture opens full; a video or GIF with no file to play opens the post where it plays.
  const moving = m.kind !== 'image';
  return (
    <a class="post-pic" href={moving && href ? href : m.url} target="_blank" rel="noreferrer" title={moving ? `Open the post to play the ${what}` : m.alt || 'Open the picture'}>
      <img src={m.url} alt={m.alt ?? ''} loading="lazy" {...size} />
      {moving && <span class="post-pic-kind">{m.kind === 'gif' ? 'GIF' : `▶${m.durationMs ? ` ${clock(m.durationMs)}` : ''}`}</span>}
    </a>
  );
}

/**
 * A post's pictures and videos. Its size known, each keeps its place before it loads, so nothing under it moves when
 * it comes. `href`: where the post opens on its network.
 */
export function Pics({ media, kit, href }: { media?: P.PostMedia[]; kit: Kit; href?: string }) {
  const shown = (media ?? []).slice(0, 4);
  if (!shown.length) return null;
  return (
    <div class={`post-media n${shown.length}`}>
      {shown.map((m) => (
        <Medium key={m.url} m={m} kit={kit} href={href} />
      ))}
    </div>
  );
}

const CARD_KIND: Record<NonNullable<P.PostCard['kind']>, { icon: string; label: string }> = {
  player: { icon: 'play', label: 'Plays on the site' },
  audio: { icon: 'headphones', label: 'Audio' },
  live: { icon: 'activity', label: 'Live' },
  app: { icon: 'grid', label: 'App' },
};

/**
 * A link's preview, as the network drew it: the picture over the words (`large`) or a thumbnail beside them, the
 * site, the title and a line of description. Something that plays, a live broadcast or an app is marked as one. It
 * opens the link.
 */
function LinkCard({ card, kit }: { card?: P.PostCard; kit: Kit }) {
  if (!card) return null;
  const kind = card.kind ? CARD_KIND[card.kind] : null;
  const large = card.size === 'large' && !!card.image;
  return (
    <a class={`post-card ${large ? 'large' : 'small'} ${card.kind ?? ''}`} href={card.url} target="_blank" rel="noreferrer noopener" title={card.url}>
      {card.image ? (
        <img class="post-card-pic" src={card.image} alt="" loading="lazy" />
      ) : (
        kind && (
          <span class="post-card-pic post-card-glyph" aria-hidden="true">
            <kit.Icon name={kind.icon} size={22} />
          </span>
        )
      )}
      <span class="post-card-words">
        <span class="post-card-site">
          {kind && (
            <span class="post-card-kind">
              <kit.Icon name={kind.icon} size={11} /> {kind.label}
            </span>
          )}
          {card.site}
        </span>
        {card.title && <b class="post-card-title">{card.title}</b>}
        {card.description && <span class="post-card-desc">{card.description}</span>}
      </span>
    </a>
  );
}

/** "3 days left", "5 hours left", "12 minutes left". */
function left(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min >= 48 * 60) return `${Math.floor(min / 1440)} days left`;
  if (min >= 60) return `${Math.floor(min / 60)} hour${min < 120 ? '' : 's'} left`;
  return `${min} minute${min === 1 ? '' : 's'} left`;
}

/**
 * Votes made on this page, by network and post: a card drawn again from an older read (the list beside an open
 * thread) shows the vote, until a newer read brings it.
 */
const voted = new Map<string, P.PollFact>();
/** Moves with each vote, so every card of the post on the page (the list's, the thread's) draws it. */
const votedRev = signal(0);

/**
 * A poll in a post. Open and not voted in, where an account can vote: its options to choose from, then Vote (a vote
 * here cannot be changed, so a press alone never sends one). Voted in, closed or with no account that can: a bar per
 * option with its share, your choice marked, the votes counted and the time left or "Final results". A vote the
 * network refuses says the network's sentence under the poll.
 */
function PostPoll({ p, kit, network, account }: { p: P.PostFact<P.HubId>; kit: Kit; network: P.Network; account?: string }) {
  const key = `${network}:${p.id}`;
  votedRev.value;
  const mine0 = voted.get(key);
  // What the page knows now: a read that has your vote or its end wins over what was voted here.
  const poll = p.poll && (p.poll.mine?.length || p.poll.ended || !mine0 ? p.poll : mine0);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => (setPicked(null), setError(null)), [key]);
  const able = accountCan(network, 'postVote', account);
  if (!poll) return null;
  const rules = postRulesFor(network)?.poll;
  const closed = !!poll.ended || (!!poll.expires && poll.expires <= Date.now());
  const mine = poll.mine ?? [];
  const voting = !!rules && able && !closed && !mine.length;
  const sum = poll.options.reduce((n, o) => n + (poll.counts?.[o.id] ?? 0), 0);
  const total = poll.voters ?? sum;
  const most = Math.max(0, ...poll.options.map((o) => poll.counts?.[o.id] ?? 0));
  const stop = (e: Event) => e.stopPropagation();
  const send = async () => {
    if (!picked || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ post: P.PostView }>(`/api/posts/${network}/${p.id}/vote`, { method: 'POST', body: { options: [picked], ...(account ? { account } : {}) } });
      if (r.post.poll) voted.set(key, r.post.poll);
      setPicked(null);
      votedRev.value++;
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class={`post-poll ${closed ? 'closed' : ''}`} data-poll={p.id} onClick={stop}>
      {poll.question && <b class="post-poll-q">{poll.question}</b>}
      <ul class="post-poll-options" role={voting ? 'radiogroup' : undefined} aria-label={voting ? 'Choose one' : undefined}>
        {poll.options.map((o) => {
          const n = poll.counts?.[o.id] ?? 0;
          const share = sum ? Math.round((n / sum) * 100) : 0;
          const chose = mine.includes(o.id);
          return (
            <li key={o.id}>
              {voting ? (
                <button class={`post-poll-option ${picked === o.id ? 'on' : ''}`} role="radio" aria-checked={picked === o.id} disabled={busy} onClick={() => setPicked(picked === o.id ? null : o.id)}>
                  <span class="post-poll-text">{o.text}</span>
                </button>
              ) : (
                <div class={`post-poll-option result ${chose ? 'mine' : ''} ${closed && n === most && most > 0 ? 'top' : ''}`} title={chose ? 'Your vote' : undefined}>
                  <span class="post-poll-bar" style={{ width: `${share}%` }} aria-hidden="true" />
                  <span class="post-poll-text">
                    {o.text}
                    {chose && (
                      <span class="post-poll-mine" aria-label="your vote">
                        <kit.Icon name="check" size={13} />
                      </span>
                    )}
                  </span>
                  {poll.counts && <span class="post-poll-share">{share}%</span>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div class="post-poll-foot">
        <span>
          {total.toLocaleString()} vote{total === 1 ? '' : 's'} · {closed ? 'Final results' : poll.expires ? left(poll.expires - Date.now()) : 'Open'}
        </span>
        {voting && picked && (
          <button class="btn small primary post-poll-vote" disabled={busy} onClick={send} title={rules!.voteChangeable ? undefined : 'A vote here cannot be changed later'}>
            {busy ? 'Voting…' : 'Vote'}
          </button>
        )}
      </div>
      {error && (
        <div class="post-poll-error" role="alert">
          <kit.Icon name="alert" size={12} /> {error}
        </div>
      )}
    </div>
  );
}

/** A note readers added under a post (X's Community Notes), in the network's words, with where it is read. */
function Note({ note, kit }: { note?: P.PostNote; kit: Kit }) {
  if (!note?.text) return null;
  return (
    <div class="post-note" onClick={(e) => e.stopPropagation()}>
      <span class="post-note-head">
        <kit.Icon name="users" size={12} /> Readers added context
      </span>
      <p class="post-note-text">
        <kit.Linked text={note.text} markdown={false} />
      </p>
      {note.url && /^https?:\/\//i.test(note.url) && (
        <a class="post-note-more" href={note.url} target="_blank" rel="noreferrer noopener">
          Read the note and its sources
        </a>
      )}
    </div>
  );
}

/** A post the network does not show, in its own words, where the post would be. */
export function Gone({ p, kit }: { p: P.PostFact<P.HubId>; kit: Kit }) {
  return (
    <div class="post-gone" data-gone={p.id}>
      <kit.Icon name="eyeOff" size={13} /> <span>{p.unavailable}</span>
    </div>
  );
}

const GATE_SAYS: Partial<Record<P.ReplyGate, string>> = {
  following: 'People the author follows can reply',
  mentioned: 'People mentioned can reply',
  verified: 'Verified accounts can reply',
};

/** Who may reply, when the author limited it. */
export function Gate({ p, kit }: { p: P.PostFact<P.HubId>; kit: Kit }) {
  const says = p.replies && GATE_SAYS[p.replies];
  if (!says) return null;
  return (
    <span class="post-mark post-gate">
      <kit.Icon name="lock" size={11} /> {says}
    </span>
  );
}

/**
 * A post the reader may not see all of (PostFact.locked: a Patreon post for a tier they are not in): a lock, the
 * network's words for who may see it, the least that unlocks it, and Unlock on the network. Its `text` (a teaser, or
 * nothing) is drawn under it as any post's words are.
 */
export function Lock({ p, kit, network }: { p: P.PostFact<P.HubId>; kit: Kit; network: P.Network }) {
  const l = p.locked;
  if (!l) return null;
  const price = lockPrice(l);
  const href = lockHref(l);
  return (
    <div class="post-lock" data-locked={p.id} onClick={(e) => e.stopPropagation()}>
      <kit.Icon name="lock" size={14} />
      <span class="post-lock-why">
        {l.reason || 'Locked'}
        {price && <span class="post-lock-price"> · from {price}</span>}
      </span>
      {href && (
        <a class="post-lock-open" href={href} target="_blank" rel="noreferrer noopener">
          Unlock on {NETWORK_META[network]?.name ?? 'the site'}
        </a>
      )}
    </div>
  );
}

const FILE_ICON = { audio: 'headphones', document: 'fileText', archive: 'archive', file: 'file' } as const;

/**
 * A post's files that are not pictures or video (PostFact.files: Patreon's audio, PDFs, zips): a row each with its
 * picture, name, kind, length and size, opening the file; audio plays here, in the browser's own player, loading
 * nothing until pressed.
 */
function Files({ files, kit }: { files?: P.PostFile[]; kit: Kit }) {
  const shown = (files ?? []).filter((f) => f && typeof f.url === 'string' && f.url);
  if (!shown.length) return null;
  return (
    <ul class="post-files" onClick={(e) => e.stopPropagation()}>
      {shown.map((f) => {
        const kind = fileKind(f);
        return (
          <li key={f.url} class={`post-file ${kind}`} data-file={f.name}>
            <a class="post-file-row" href={f.url} target="_blank" rel="noreferrer noopener" download={f.name} title={`Open ${f.name}`}>
              <span class="post-file-icon" aria-hidden="true">
                <kit.Icon name={FILE_ICON[kind]} size={18} />
              </span>
              <span class="post-file-words">
                <span class="post-file-name">{f.name}</span>
                <span class="post-file-meta">{fileMeta(f)}</span>
              </span>
              <span class="post-file-get" aria-hidden="true">
                <kit.Icon name="download" size={14} />
              </span>
            </a>
            {kind === 'audio' && <audio class="post-file-audio" controls preload="none" src={f.url} aria-label={`Play ${f.name}`} />}
          </li>
        );
      })}
    </ul>
  );
}

/** Everything under a post's words and pictures: its files, its link card or poll, and a note readers added. */
export function Extras({ p, kit, network, account }: { p: P.PostFact<P.HubId>; kit: Kit; network: P.Network; account?: string }) {
  if (!p.card && !p.poll && !p.note && !p.files?.length) return null;
  return (
    <>
      <Files files={p.files} kit={kit} />
      {p.poll ? <PostPoll p={p} kit={kit} network={network} account={account} /> : <LinkCard card={p.card} kit={kit} />}
      <Note note={p.note} kit={kit} />
    </>
  );
}
