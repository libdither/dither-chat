# Search: one box for every network

Search covers every account on the hub at once: Discord, Signal, WhatsApp and Matrix in one list. It works like
Discord's search and adds a few things Discord lacks:

| | Discord | Here |
|---|---|---|
| Which messages | one server, or your DMs | every network and account together; `network:` and `account:` narrow it |
| Operators | from, mentions, has, before, after, during, in, pinned | the same, plus `filename:`, `is:edited`, `is:deleted`, `-word` and `"phrases"` |
| Results | after Enter | as you type, a moment after the last key |
| Suggestions while typing | yes | yes: people with their pictures, chats and communities, kinds, accounts, dates; and Jump to, Ctrl+K's matches |
| Recent searches | yes | yes, on this device |
| Results | grouped by channel, with jump-to | the same, with the line before and after each hit |
| Sort | newest, oldest, relevant | the same, and by default the three best matches above the newest |
| Misspellings | no | corrected when nothing matches as typed, on Enter |
| Inside words, CJK | no | yes, as a fallback |
| Keyboard | — | Up and Down walk the results, Enter opens one; Ctrl+F in a chat searches that chat |

Code: `packages/protocol/src/search.ts` (`parseSearch` and the operator helpers), `packages/hub/src/store/search.ts`
(`search`, `indexPage`, `ranked`, `rankMatches`, `fillSearchIndexSteps`), `store/people.ts` (names and identities), `search-thread.ts` and `search-worker.ts` (search on a thread of its own),
`GET /api/search?q=&cursor=&limit=&context=&typing=`; `packages/web/src/ui/SearchBox.tsx` (the box, its
suggestions, recent searches), `ui/Search.tsx` (tabs, filter chips, Jump to, results, Ctrl+F), `jump.ts` (what Ctrl+K
and Jump to list). Tests: `packages/hub/test/search.test.ts`, `search-time.test.ts`, `search-retrieval.test.ts`, `people-search.test.ts`, `search-thread.test.ts`; in a
browser, `scripts/manual/verify-search.ts`.

## The query language

Words match whole words in any order and case, accents folded; the last word also matches as a prefix, so results
come as you type. `"two words"` is a phrase, `-word` leaves out messages with it. Anything that is not a known
operator is plain text (`http://x`, `foo:bar`).

| Operator | Means |
|---|---|
| `from:me` | messages you sent, restricted to the sending account when you specify `account:` |
| `from:alice` | typed names match parts of names, handles, nicknames and previous names, ignoring case and accents |
| `filename:atlas` | words in an attachment name, including a prefix of the last word |
| `mentions:me`, `mentions:alice` | mentioning you; mentioning someone (every network writes a mention as `<@id>`) |
| `in:dev`, `in:"Rust Server"` | in conversations of that name, or anywhere under a community of that name; the chat header's search uses the conversation's id |
| `has:` | `link`, `image`, `video`, `audio` (or `sound`), `file`, `attachment`, `embed`, `sticker`, `reaction` |
| `is:pinned` (or `pinned:true`) | pinned now, as the last pin or unpin the hub saw says |
| `is:edited` | edited |
| `is:deleted` | deleted and disappeared messages the hub kept (docs/history.md); nothing unless Settings → Adversarial features are shown, or when they hide kept messages |
| `network:signal` | from that network; repeat it for either of two |
| `account:main` | reached the hub through that account (by label or id) |
| `before:`, `after:`, `during:` | a day `2026-01-15`, a month `2026-01`, `today` or `yesterday`; `after:` a day means from the next day |
| `sort:` | none: the three best matches above the rest newest first; `newest` (only that), `oldest`, `relevance` (best match first, "Ranking") |

Operators other than `network:` must all hold. `searchOp`, `setSearchOp`, `searchOps` and `toggleSearchOp` read and
edit one operator in the text, which is how the filter chips work: the query stays in the URL and the box.

Choosing a person for `from:` or `mentions:` stores the person id in the query. The box and recent searches show
their name. Editing the name turns it back into text. The hub resolves their linked identities each time, so choosing
Sky excludes Skyler and choosing a contact called Me still works.

## How a search runs

1. **Full text** through SQLite FTS5, filters as SQL beside it. Newest or oldest first goes through `search_time`, the
   words again keyed by when each message was sent (ts × 1024, plus a few bits for messages of the same millisecond;
   `search_key` maps a key to its message). FTS5 hands rows out in key order, so a page is a walk along the index that
   stops after it, however many messages match. Prefix indexes for one and two letters keep a short last word quick:
   on about a million messages, the newest matches for `m` or `meeting t` in under 5 ms, against 160 and 440 ms without
   them and 0.4 to 0.8 s sorting every match by time. They cost about 0.3 ms more to write each new message. The older
   `message_fts` supplies the vocabulary for corrections and covers body searches while `search_time` fills.
   Alongside it, `search_detail` covers messages with filenames, image descriptions or visible link previews
   (title, description, URL, provider, author and footer). It includes the body so words can match across fields.
   Each index returns at most one page of candidates. The hub merges by time key and message id, checking exclusions
   against all fields. It checks terms containing `+` or `#` against the original text so `C++` stays distinct from `C`.
   Snippets highlight the original spelling and label matching fields. Spoiler and explicit media descriptions stay hidden.
2. **Inside words** with `LIKE` when the full text finds nothing, or when a word has CJK in it (unspaced Japanese is one
   long token). A symbol without searchable letters or numbers also takes this path on Enter. Quoted phrases with
   words keep their word boundaries. CJK searches run while typing.
3. **Corrected** (not as you type): still nothing, so each word the index does not have is swapped for the nearest one it does: same first
   letter, one edit for words under seven letters, two for longer ones, a swap of two letters counting as one; the
   commonest wins a tie. The words come from `message_fts_vocab` (an `fts5vocab` table). The page carries
   `corrected`, the query it is really for, and the next pages use it. About 60 ms for 200 000 messages.

**As you type and on Enter.** For a word nothing has, steps 2 and 3 took 1.8 to 5.3 s on a copy of the live hub (1.35
million messages; the inside-words step reads every message), where a word or a prefix the index has takes 15 to
200 ms. So the search the app sends a moment after the last key carries `typing=1`, and the hub skips both for it: a
word the index lacks finds nothing yet, in 5 to 13 ms on that copy (against 5 to 26 s in full the same afternoon, on
a busy machine). Enter asks again without it when that left the page empty; a link, a chip and the next page go
without it too.

Paging is by cursor: `t<key>` along `search_time`, time and rowid the old way, an offset for `sort:relevance`.
`context=n` (at most 3) adds the n messages before and after each hit in its conversation; the web asks for one.

## On a thread of its own

The hub is one thread, and a search on it waited behind whatever else was running there: on the live hub (2026-11-26)
`GET /api/search` took 5.7 s at the median over 43 requests, only 6 under 100 ms, though the search itself takes tens
of milliseconds, because most sat inside stalls of several seconds (the inbox's ranking refits, bursts of adapter
events, mail search). So `/api/search` runs in a Worker (`search-thread.ts`, `search-worker.ts`) with a read-only
connection of its own to `hub.sqlite`: a Store opened as a reader (`new Store(file, signer, { reader: true })`), which
takes no migration step and writes nothing, and runs the same `search`, so a page is the one the hub's thread would
give. Each search is one read transaction. The database is in WAL mode, so a search sees every write the hub committed
before it began. What a reader holds in memory is read again before each search (your own accounts, what is kept, the
time index being filled in); the people list is the reader's own, and the hub hands it the identities written since
with each search (`peopleChanges`, taken out of `people_dirty` on the hub's thread, where the writes happen, so none
falls between a read and a delete). main.ts gives the server the file (`searchFile`); a hub built without one (most
tests) searches on its own thread as before, as does a hub whose worker could not open the database.

One worker, one search at a time, in the order asked. A search still queued is not run when a newer one comes with
`typing=1` from the same session (its cookie or token), or when its request has gone away; it is answered 409. One
the worker has started runs to its end. A shared array says, by search, queued, running or called off, and the worker
claims a search with a compare-and-swap, so a search is run or called off, never both. Network search's count of the
hub's own hits (docs/indexing.md) still runs on the hub's thread, without the people.

**Filling in the time index.** Triggers on `message` keep `search_time` current. A database from before it gets its
older messages put in once, newest first, 128 to a slice (`fillSearchIndexSteps`, started by main.ts 90 s after the
hub starts; meta `search_time_rowid` is how far down it got, so a restart goes on from there, and
`search_time_ready` says it is done). On a copy of a hub with about a million messages that took about two minutes, a
slice 11 ms at the median and 116 ms at the 99th percentile, with a handful near a second (FTS5 merging its segments).
A taken key moves up to the next free one, in the trigger and the fill alike, so a message always goes in.

**Filling in file and preview matches.** Triggers on messages, time keys and attachments keep `search_detail`
current. Once the time index is available, the hub works backwards in batches of 256 keys, saving progress in
`search_detail_before`. Body search remains available throughout. Older file and preview matches appear as each
batch finishes. The last batch sets `search_detail_ready`. Search covers metadata already held by the hub and
doesn't open the files. Network search is unavailable for `filename:`.

## Ranking

Best match (`sort:relevance`) starts with the newest 2,000 matching messages, and Top matches starts with 600.
When more match and the query has multiple unquoted words, a second lookup takes up to 40 matches for those
words together, with the same filters. The hub removes duplicates before scoring. An older exact phrase can
therefore compete with a busy channel. Best match flags a bounded selection and offers every result in date order.
Newest and Oldest keep their original cursors and cover all hits.

`rankMatches` scores each candidate as follows.

```
score = text × lately × (0.5 + closeness + who)

text      = 0.45 × how much of the message is the words (words matched / (words in it + 4)), against the most in
            the pool + 0.4 × the share of words matched whole (the last, still being typed, counts half as the start
            of a longer word) + 0.15 × the words together, in order. Not FTS5's bm25: for a short last word it scores
            every word that word starts, 100 to 800 ms on a big hub.
lately    = 0.3 + 0.7 × 2^(−age / 60 days)
closeness = 0.4 a DM, 0.25 a group, 0.1 a channel; + 0.35 × (1 − e^(−your messages there / 20)) + 0.25 × 2^(−since
            you last wrote there / 30 days)                        (conv_feature, the inbox's fold: docs/inbox.md)
who       = 0.1 when you said it or the author is a person of yours
```

Each top match carries `why`, its reasons in a few words ("recent · DM · you talk often"), shown under it. There are
top matches only with no `sort:`, on the first page, when there are more than three hits, and once a word has three
letters (ranking all that `m` starts is slow and says little). Top matches keeps the strongest hit, then prefers
other conversations or hits at least five minutes apart before filling any remaining slots.

Times on that copy, the whole search with people and one line of context: tens of ms for one or two letters and
about 100 to 200 ms for longer words on a machine under heavy load (before: 120 ms for a rare word to 2 s for one
letter, unloaded). Drawing the 50 hits and their context is most of what is left.

## People

The first page also carries the people the words find (`SearchPage.people`, `findPeople` in store.ts), best first,
twelve at most and one identity per person. It looks in a list held in memory, every identity's names and notes folded
into one string: loaded once in slices (`loadPeopleSteps`, on search's thread as it starts), then kept current from `people_dirty`, which
triggers on identity, person, about and change_log fill with the identities written since. A search reads only those
again. (Before, each search ran `LIKE` over every identity, its old names and kept bios: 120 to 250 ms a key.) Every word must be somewhere among an account's display name, handle,
names and handles from before a rename (the change log, docs/history.md), your nickname for it, the person's name,
your note, the network's nickname and note, their status, and the bio from their kept profile (docs/profile.md).

Ranked by where the words landed: the name shown, then the display name, the handle, a nickname, an old name, a note,
and a status or bio last; all of the name beats its start, its start beats a word inside it, and that beats the middle
of a word. Several words typed as the whole name beat the same words scattered. Then a person of yours counts for more
than how much someone posts, so a friend whose handle holds the word comes before busy strangers whose names start
with it, though not before one whose name is the word. Each person carries `match`, what matched when the name shown
does not: their handle, "was <old name>", a note or a piece of their bio, with the words marked.

Case and accents fold on both sides: `zoe` finds Zoë. (`from:` is still `LIKE`, where accents must be typed.)

## In the app

- **As you type**: results come 150 ms after the last key (`TYPE_PAUSE_MS`), no Enter needed; what was found for the
  last words stays, dimmed, with a spinner in the box, until the new answer replaces it. A search goes into Recent on
  Enter or when you open one of its results, not at every key. As you type, the hub skips its slow fallbacks (`typing=1`:
  the scan inside words and the spelling fix; "As you type and on Enter"); Enter and the full results page run them,
  and Enter asks again in full when typing found nothing.
- **In the inbox**: typing in the inbox's box narrows the inbox in place, on a computer and a phone alike; the cursor
  stays in the box and no page opens (`inboxfilter.ts`, `ui/Sidebar.tsx`). At every key the rows left are those whose
  names hold every word typed, each word starting a word of a name ("sa ri" finds Sam Rivera; in Japanese or Chinese,
  anywhere in it): the chat's or channel's name, the person's names and handles on every network, the place it is in.
  They keep the inbox's order. With a filter on (DMs, Groups, Mail) the narrowing stays inside it, and a line says how
  many more rows hold the words with no filter. Operators (`from:`, `in:`, `has:` and the rest) ask for messages, not
  a name: the rows make way for the messages. Under the rows (`InboxFound` in `ui/Search.tsx`): **Not in the inbox**,
  places that hold the words by the same rule but have no row (a server's channels, a community, a folder, a hidden or
  quiet chat), up to four, from what the app holds; then **Messages**, the newest three the hub finds
  (`sort:newest&limit=3&typing=1`, asked 150 ms after the last key, a newer key giving up the older ask), with **Full
  results**, which opens the search page with the words (so does Enter, and More messages). Up and Down walk the box,
  the rows and what was found; Escape or the ✕ empties the box and gives the whole inbox back. The box keeps its words
  while you move between pages, until emptied. A narrower box ends its placeholder in "…" (Ctrl+K belongs to the title
  bar's jump button, not the inbox box). On a phone the search page opened from Full results starts without
  the keyboard, to read; on a computer it takes the cursor.
- **In the sidebar on desktop**: on a wide desktop window, Search lives in the left sidebar from the start
  (`SearchSidebarPane` in `ui/Search.tsx`, wrapped in a `NavigationScope`), matching Inbox, People, Spaces and Folders.
  Pressing Ctrl+F or clicking Search in a chat header keeps that conversation open in the center pane while opening
  Search in the left sidebar scoped to `in:<chat>`. Direct `#/search` keeps For you in the center pane until a match is
  picked, and its header aligns with the Inbox header so pressing Enter from the Inbox box keeps the search input in
  place. The opened hit stays highlighted, clicking another hit swaps the conversation in place without stacking browser history entries, editing the query or filter chips updates the sidebar live without closing the chat,
  and Ctrl+F focuses the sidebar search box when focus is inside it or starts an `in:<chat>` search when focus is in the
  chat. Clicking Back in the sidebar leaves Search back to where you came from. Phone and narrow single-pane desktop
  windows keep the full-pane behavior.
- **Loading**: the search page is a chunk of its own (`ui/Search.tsx`, its styles in `ui/search.css`), loaded the
  first time it opens or the first time the inbox's box takes the cursor, which also draws what the inbox finds beyond
  its rows. Ctrl+F stays in the startup bundle (`ui/SearchLazy.tsx`).
- **The box** (the search page and the inbox's) lists the operators when empty, under recent searches. Typing a word
  lists operators it starts; after `from:`, `in:` and the rest it lists values. Up and Down choose, Enter or Tab take
  (with a value half typed, the first is chosen already), Escape closes; with the list closed, Escape (or the ✕) clears
  a non-empty box, and Escape on an empty box leaves search for where you were (docs/desktop.md "Escape and back"). A chat picked after `in:` goes in as its id
  (names repeat, and a direct chat has none), shown as the In chip under the box rather than in the text; the box keeps
  the words. An `in:` typed with a name replaces the chip.
- **Tabs** under the box: All, Messages, People, Chats, Pictures (`has:image`, as a grid), Links (`has:link`), Files
  (`has:file`). A tab adds its `has:` to what is sent, not to the box.
- **Filter chips**, one row: From, In (both pick from what Ctrl+K would jump to, or take a name as typed), Date (today,
  the last 7 or 30 days, this year, or two dates), Network (only with accounts on more than one), Mentions me, More
  (pinned, edited, deleted when kept messages are shown, has a file, link, embed or reactions), and the sort. Each
  chip's popover anchors to that chip (clamped inside the bar, right-aligned for Sort), and a set chip — including a
  non-default sort — shows its value and an × that clears it.
- **Jump to** uses Ctrl+K's local destinations that contain the words as written. All shows up to two on phones and
  three on larger screens for a plain query. Filters and scoped searches go straight to matches.
- **All** shows Top matches or the first conversation with matching messages, followed by People and Mail, then
  the remaining messages. People omits those already in Jump to. Mail loads independently and shows up to two
  threads with a link to the full list when `mailSearchable` accepts the query.
- **Results** share a heading for consecutive hits from one conversation. Ranked results also group overlapping
  exchanges. A context line appears once, and a message shown as a hit never repeats as context. Click any line
  to jump there. Down from the box goes into the results.
- **Ctrl+F** in a chat opens search in that chat. On the search page it goes to the box.
- Recent searches live in `localStorage` (`dc.recentSearches`, eight), per device, cleared from the list.

## Left out

- `has:poll`: no adapter stores polls yet.
- Earlier versions of edited messages are not searched, only what a message says now.
- Typo correction does not fix the first letter, phrases, or words in scripts without spaces.
- The networks' own search is a separate step you start, under the results: docs/indexing.md, "Network search".
  To have a whole server searchable here, index it (same doc).
