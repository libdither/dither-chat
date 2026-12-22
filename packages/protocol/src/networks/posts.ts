import type { PostRules } from '../compose.ts';

export const X_RULES: PostRules = {
  words: { post: 'Post', reply: 'Reply', quote: 'Quote', placeholder: "What's happening?", replyPlaceholder: 'Post your reply', quotePlaceholder: 'Add a comment', like: 'Like', unlike: 'Unlike', repost: 'Repost', unrepost: 'Undo repost', likedBy: 'Liked by', repostedBy: 'Reposted by' },
  likeIcon: 'heart',
  timelines: { following: 'Following', foryou: 'For you' },
  maxLength: 280,
  count: 'weighted',
  urlLength: 23,
  counter: 'ring',
  warnAt: 20,
  markdown: false,
  actions: { like: true, repost: true, quote: true, reply: true, bookmark: true },
  likersVisible: 'author',
  media: { images: 4, gif: true, video: true },
  replyGates: ['everyone', 'following', 'mentioned', 'verified'],
  // X's polls: 2 to 4 choices of 25 characters, 5 minutes to 7 days, one vote for good.
  poll: { minOptions: 2, maxOptions: 4, optionMax: 25, minMinutes: 5, maxMinutes: 7 * 24 * 60, lengths: [5, 30, 60, 6 * 60, 24 * 60, 3 * 24 * 60, 7 * 24 * 60], defaultMinutes: 24 * 60, voteChangeable: false },
};

/**
 * Mastodon's: 500 characters (an instance may allow more), every link 23, a content warning (counted in the same 500
 * on Mastodon; here on its own), favourites everyone can see, boosts. Home is the home timeline, For you its trends.
 */
export const MASTODON_RULES: PostRules = {
  words: { post: 'Publish', reply: 'Reply', quote: 'Quote', placeholder: "What's on your mind?", replyPlaceholder: 'Post your reply', quotePlaceholder: 'Add a comment', like: 'Favourite', unlike: 'Undo favourite', repost: 'Boost', unrepost: 'Undo boost', likedBy: 'Favourited by', repostedBy: 'Boosted by' },
  likeIcon: 'star',
  timelines: { following: 'Home', foryou: 'Trending' },
  maxLength: 500,
  count: 'links',
  urlLength: 23,
  counter: 'text',
  warnAt: 50,
  markdown: false,
  actions: { like: true, repost: true, quote: false, reply: true },
  likersVisible: 'all',
  media: { images: 4, gif: true, video: true },
  replyGates: [],
  warning: { maxLength: 500 },
};

/** Reddit's: a post needs a title (300) and a subreddit; a body up to 40,000 characters of Markdown, a comment 10,000; votes, no reposts. */
export const REDDIT_RULES: PostRules = {
  words: { post: 'Post', reply: 'Comment', quote: 'Crosspost', placeholder: 'Body text (optional)', replyPlaceholder: 'Add a comment', quotePlaceholder: 'Add a comment', like: 'Upvote', unlike: 'Remove upvote', repost: 'Crosspost', unrepost: 'Undo crosspost', likedBy: 'Upvoted by', repostedBy: 'Crossposted by' },
  likeIcon: 'upvote',
  timelines: { following: 'New', foryou: 'Best' },
  maxLength: 40_000,
  replyMaxLength: 10_000,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 1_000,
  markdown: true,
  actions: { like: true, repost: false, quote: false, reply: true },
  likersVisible: 'none',
  media: { images: 20, gif: true, video: true },
  replyGates: [],
  title: { required: true, maxLength: 300 },
  place: { required: true, noun: 'subreddit', prefix: 'r/', example: 'r/subreddit', pattern: '^[A-Za-z0-9][A-Za-z0-9_]{1,20}$' },
};

/** Lemmy's: as Reddit's, a title (200) and a community (`name@instance` for one on another server), 10,000 characters. */
export const LEMMY_RULES: PostRules = {
  words: { post: 'Post', reply: 'Reply', quote: 'Crosspost', placeholder: 'Body (optional)', replyPlaceholder: 'Write a reply', quotePlaceholder: 'Add a comment', like: 'Upvote', unlike: 'Remove upvote', repost: 'Crosspost', unrepost: 'Undo crosspost', likedBy: 'Upvoted by', repostedBy: 'Crossposted by' },
  likeIcon: 'upvote',
  timelines: { following: 'Subscribed', foryou: 'All' },
  maxLength: 10_000,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 500,
  markdown: true,
  actions: { like: true, repost: false, quote: false, reply: true },
  likersVisible: 'none',
  media: { images: 1, gif: false, video: false },
  replyGates: [],
  title: { required: true, maxLength: 200 },
  place: { required: true, noun: 'community', prefix: '!', example: '!community@instance', pattern: '^[a-z0-9_]{3,20}(@[a-z0-9.-]+\\.[a-z]{2,})?$' },
};

/** Substack's: Notes and comments, no short limit (10,000 here), hearts and restacks. Inbox is your subscriptions' posts, Notes its For you. */
export const SUBSTACK_RULES: PostRules = {
  words: { post: 'Post', reply: 'Reply', quote: 'Restack with note', placeholder: 'What’s on your mind?', replyPlaceholder: 'Write a comment…', quotePlaceholder: 'Add a note', like: 'Like', unlike: 'Unlike', repost: 'Restack', unrepost: 'Undo restack', likedBy: 'Liked by', repostedBy: 'Restacked by' },
  likeIcon: 'heart',
  timelines: { following: 'Inbox', foryou: 'Notes' },
  maxLength: 10_000,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 500,
  markdown: false,
  actions: { like: true, repost: true, quote: false, reply: true },
  likersVisible: 'all',
  media: { images: 4, gif: true, video: false },
  replyGates: [],
};

/**
 * Bluesky's: 300 characters as the reader sees them (graphemes, as Bluesky counts: an emoji or a flag is one, a link
 * counts as written), up to four pictures or one video, likes and reposts everyone can see, quote posts. No title, no
 * place (no communities), and no content warning of your own words (Bluesky's labels are a fixed few, not built here).
 * Following is your follows, Discover Bluesky's own feed.
 */
export const BLUESKY_RULES: PostRules = {
  words: { post: 'Post', reply: 'Reply', quote: 'Quote post', placeholder: "What's up?", replyPlaceholder: 'Write your reply', quotePlaceholder: 'Add a comment', like: 'Like', unlike: 'Unlike', repost: 'Repost', unrepost: 'Undo repost', likedBy: 'Liked by', repostedBy: 'Reposted by' },
  likeIcon: 'heart',
  timelines: { following: 'Following', foryou: 'Discover' },
  maxLength: 300,
  count: 'chars',
  urlLength: 0,
  counter: 'ring',
  warnAt: 20,
  markdown: false,
  actions: { like: true, repost: true, quote: true, reply: true },
  likersVisible: 'all',
  media: { images: 4, gif: false, video: true },
  replyGates: [],
};

/**
 * LessWrong's: comments on a post or on a comment, in Markdown, up to 100,000 characters (generous: the site's own cap
 * is far beyond what anyone writes in a comment), no pictures. A new post is an article written on the site, so none
 * starts here (`replyOnly`). The like is a normal upvote (karma), anonymous; there is no repost or quote. Subscribed is
 * the posts of the people whose new posts you subscribe to, For you the front page's own feed (as dither-accounts'
 * `lesswrong` kind reads them: docs/lesswrong.md there).
 */
export const LESSWRONG_RULES: PostRules = {
  words: { post: 'Post', reply: 'Comment', quote: 'Quote', placeholder: 'Write a comment', replyPlaceholder: 'Write a comment', quotePlaceholder: 'Add a comment', like: 'Upvote', unlike: 'Remove upvote', repost: 'Repost', unrepost: 'Undo repost', likedBy: 'Upvoted by', repostedBy: 'Reposted by' },
  likeIcon: 'upvote',
  timelines: { following: 'Subscribed', foryou: 'For you' },
  maxLength: 100_000,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 1_000,
  markdown: true,
  actions: { like: true, repost: false, quote: false, reply: true },
  likersVisible: 'none',
  media: { images: 0, gif: false, video: false },
  replyGates: [],
  replyOnly: true,
};

/**
 * An event site's (Luma, Partiful; docs/events.md): its posts are events, read on the Feed page and never written from
 * it. Nothing is liked, reposted, quoted or replied to as a post: a comment on a Partiful party goes in the party's
 * conversation, an RSVP through the event's own buttons. Its timelines are Explore (the city's listing) and Your events
 * (going, hosting, invited: upcoming first, then past), in the site's own order.
 */
export const EVENT_RULES: PostRules = {
  words: { post: 'Post', reply: 'Comment', quote: 'Quote', placeholder: '', replyPlaceholder: 'Write a comment', quotePlaceholder: '', like: 'Like', unlike: 'Unlike', repost: 'Repost', unrepost: 'Undo repost', likedBy: 'Liked by', repostedBy: 'Reposted by' },
  likeIcon: 'heart',
  timelines: { following: 'Your events', foryou: 'For you', explore: 'Explore' },
  feeds: ['explore', 'following'],
  maxLength: 0,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 0,
  markdown: false,
  actions: { like: false, repost: false, quote: false, reply: false },
  likersVisible: 'none',
  media: { images: 0, gif: false, video: false },
  replyGates: [],
  replyOnly: true,
};

/**
 * Patreon's, from a patron's side (docs/feed.md "Patreon"): comments on a creator's post and replies to comments, in
 * plain words, no pictures. A post is the creator's, so none starts here (`replyOnly`). The like is Patreon's heart on
 * a post (a vote on a comment); there is no repost or quote, and only the creator sees who liked. Patreon names no
 * limit on a comment, so the count is LessWrong's generous one, far past what anyone writes. Its one timeline is
 * Following: the posts of the creators you support or follow, newest first.
 */
export const PATREON_RULES: PostRules = {
  words: { post: 'Post', reply: 'Comment', quote: 'Quote', placeholder: 'Write a comment', replyPlaceholder: 'Write a comment', quotePlaceholder: 'Add a comment', like: 'Like', unlike: 'Unlike', repost: 'Repost', unrepost: 'Undo repost', likedBy: 'Liked by', repostedBy: 'Reposted by' },
  likeIcon: 'heart',
  timelines: { following: 'Following', foryou: 'For you' },
  feeds: ['following'],
  maxLength: 100_000,
  count: 'chars',
  urlLength: 0,
  counter: 'text',
  warnAt: 1_000,
  markdown: false,
  actions: { like: true, repost: false, quote: false, reply: true },
  likersVisible: 'author',
  media: { images: 0, gif: false, video: false },
  replyGates: [],
  replyOnly: true,
  // A creator's poll, voted in from here where the account offers 'postVote' (never written: no 'postPoll'). Patreon
  // says nothing of changing a vote, so a vote is taken as final, and the page says so before it goes.
  poll: { minOptions: 2, maxOptions: 10, optionMax: 100, minMinutes: 0, maxMinutes: 0, lengths: [], defaultMinutes: 0, voteChangeable: false },
};
