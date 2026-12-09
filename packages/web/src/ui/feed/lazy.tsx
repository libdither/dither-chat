/**
 * A network's notifications (docs/feed.md) as cards, and a person's recent posts on their profile: a chunk of its own,
 * loaded the first time either shows via `lazyChunk`.
 */
import type * as P from '@dither-chat/protocol';
import { parsePostKey } from '../../feed.ts';
import { Empty } from '../bits.tsx';
import { lazyChunk } from '../lazy.ts';
import { Loading } from '../Loader.tsx';

const chunk = lazyChunk(() => import('./FeedView.tsx'));

function LoadError({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <Empty icon="alert" title={title}>
      Check the connection to the hub, then try again.
      <div style="margin-top: 12px">
        <button class="btn" onClick={onRetry}>
          Try again
        </button>
      </div>
    </Empty>
  );
}

/** The feed's page below its header: cards, newest first, and the bar that stands in for the composer. */
export function FeedViewLazy({ c }: { c: P.ConversationView }) {
  const { mod, failed, retry } = chunk.use();
  if (mod) return <mod.FeedView c={c} />;
  return <div class="feed-scroll">{failed ? <LoadError title="Could not load the notifications" onRetry={retry} /> : <Loading fill />}</div>;
}

/** A person's recent posts (X), from what their profile said (`PersonAboutView.posts`). Nothing while there are none. */
export function RecentPostsLazy({ abouts }: { abouts: P.PersonAboutView[] }) {
  const with_ = abouts.filter((a) => a.posts?.length);
  const { mod } = chunk.use(with_.length > 0);
  if (!with_.length || !mod) return null;
  return <mod.RecentPosts abouts={with_} />;
}

/**
 * Posts sent in a message (`MessageView.shared`, docs/rich-messages.md "Shared posts"): the feed's own card for each,
 * small, under the message's words; a press opens the post's thread here. Until the chunk is in, a line that says so.
 */
export function SharedPostsLazy({ m }: { m: P.MessageView }) {
  const posts = m.shared ?? [];
  const { mod } = chunk.use(posts.length > 0);
  if (!posts.length) return null;
  if (mod) return <mod.SharedPosts posts={posts} network={m.network} />;
  return (
    <div class="shared-posts loading" aria-busy="true">
      Shared {posts.length > 1 ? `${posts.length} posts` : 'a post'}…
    </div>
  );
}

/** A post's thread (docs/feed.md "Threads"), opened by its key (feed.ts postKey) where a conversation would be. */
export function ThreadLazy({ postKey: key, onBack }: { postKey: string; onBack?: () => void }) {
  const { mod, failed, retry } = chunk.use();
  const src = parsePostKey(key);
  if (!src) return <Empty icon="alert" title="Not a post" />;
  // Keyed by the post: a late answer for one thread never lands in the next.
  if (mod) return <mod.ThreadView key={key} src={src} onBack={onBack} />;
  return <section class="pane">{failed ? <LoadError title="Could not load the post" onRetry={retry} /> : <Loading fill />}</section>;
}

/** A post you follow (variant 'follow', docs/feed.md "Following a post"): its thread, what came since it was read marked New. */
export function FollowChatLazy({ c, onBack }: { c: P.ConversationView; onBack?: () => void }) {
  const { mod, failed, retry } = chunk.use();
  if (mod) return <mod.FollowChat c={c} onBack={onBack} />;
  return <section class="pane">{failed ? <LoadError title="Could not load the post" onRetry={retry} /> : <Loading fill />}</section>;
}

/** The posts the hub logged (variant 'posts'), newest first. */
export function PostsListLazy({ c }: { c: P.ConversationView }) {
  const { mod, failed, retry } = chunk.use();
  if (mod) return <mod.PostsList c={c} />;
  return <div class="feed-scroll">{failed ? <LoadError title="Could not load the posts" onRetry={retry} /> : <Loading fill />}</div>;
}

/** Loads the Feed page's chunk ahead (a pointer over its rail button). */
export const preloadFeed = (): Promise<unknown> => chunk.load();

/** The Feed page's list of sources (docs/feed.md "The Feed page"). */
export function FeedSidebarLazy({ source }: { source?: string }) {
  const { mod } = chunk.use();
  if (mod) return <mod.FeedSidebar source={source} />;
  return (
    <div class="sidebar-inner">
      <Loading fill />
    </div>
  );
}

/** The Feed page: a source's posts with the composer over them, and a post's thread beside them. */
export function FeedPaneLazy({ source, post, onBack }: { source?: string; post?: string; onBack?: () => void }) {
  const { mod, failed, retry } = chunk.use();
  if (mod) return <mod.FeedPane source={source} post={post} onBack={onBack} />;
  return <section class="pane">{failed ? <LoadError title="Could not load the Feed" onRetry={retry} /> : <Loading fill />}</section>;
}
