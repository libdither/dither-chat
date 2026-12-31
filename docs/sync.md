# Coming back without starting over

A phone loses the live socket whenever the app goes to the background for a while or the network blips. Until now
every return cost a full `/api/bootstrap` (4.9 MB of JSON, about 800 KB as zstd, on the real hub), the inbox, the
usage totals and the first page of every open conversation again, and the app said "Reconnecting to the hub…" in
the meantime. Now a return asks the hub for what changed since the last thing it saw, and shows nothing unless the
hub stays out of reach.

## The journal (`packages/hub/src/journal.ts`)

When the hub records a changed object, its frame on `/api/live` gets the next position (`seq`) and ends with
`{ t: 'sync', seq }`. The journal is a table, `sync_change`, with one row per changed object: `(kind, id)` at the
position of its latest change, plus the conversation for a message, and whether it was removed. It holds ids only:
what an object is now is read from its own table when a client asks. Being compacted, it grows with the number of
objects that changed, not with the number of changes.

- **Kinds**: `account`, `identity`, `person`, `space`, `conversation`, `message` (with its conversation),
  `attention` (the inbox score of a conversation), `usage` (`kind:id` of a place), `presence` (an identity's status
  dot, docs/profile.md), `about` (`targetKind:targetId` when saved profile/place About info changes, docs/profile.md),
  and the lists kept whole, under id
  `*`: `folders`, `placePrefs`, `categories`, `rules`, `arrange`, and `attention:*` / `usage:*` for "all of them".
  The switch in `changesOf` covers every client event. A new event must specify a journal key, a separate
  refresh path or live delivery only. Typing, notifications and mark-all-read progress are live only.
- Mail journals account, mailbox, thread and stale-list changes. Each email route has its own `mailChat` row.
  A `rung` row names one view and place, encoded as a JSON pair so neither ID needs a reserved separator.
  Both keys survive removal until the journal prunes them. Reconnect reads the current routes and choices
  for those keys and sends explicit removals for missing ones.
- A room's removal has its own `purged` row. Rejoining reuses the conversation ID, so a later `conversation`
  update must leave that row intact. Live and resumed clients receive the removal before the new view of the
  same ID, including when both changes share a frame. A timeline spanning the room gets a fresh page if its
  position predates the purge, even in a request without `since`.
- **Epoch**: a random id for the journal. Every position belongs to one; a position from another epoch is void.
  The epoch changes when the journal cannot vouch for what happened: the hub did not stop cleanly last time (a crash
  or a kill can lose the last 80 ms of changes, which were in the database but not yet in a frame), the demo world was
  reset, or the database is new. A clean stop flushes and marks the journal closed (`main.ts`).
- **A write that fails** (a full disk, a file that will not open): the frame still goes out to every connected device,
  ending in `{ t: 'sync.pending', seq }`. The journal holds the changes for the next successful write at that
  position. The marker lets the client order a pending edit or purge against an HTTP page even when the page
  arrives before the socket confirms the write. Only `sync` advances the resume cursor. Until then, both HTTP
  and the socket's first frame refuse a delta, even from the current position or
  for timelines alone. A joining device needs a fresh copy because the next numbered frame carries only the newer
  events. A bootstrap reads the current state and keeps the last committed position. Once the journal catches up,
  a device resuming from that position gets both sets of changes. A flush whose own transaction fails takes back
  what the journal thought it wrote (`mark`/`undo`). A clean stop with changes still held leaves the journal open,
  so the next start is a new epoch.
  A topic move during this gap defers its page invalidation to the next frame. If the move rolls back, this can
  cost a page refresh but cannot lose other changes. A successful epoch reset retires the pending changes because
  all devices start from a new snapshot.
- **Floor**: rows older than 14 days, or beyond the newest 250,000, are dropped hourly. The newest dropped position is
  the floor; a client from before it starts over.
- **Version**: `SYNC_VERSION` in `packages/protocol`. A client of another version starts over.
- `/api/bootstrap` carries `sync: { v, epoch, seq }`, read after a flush so it covers what the bootstrap shows.

Attention scores live in memory and are worked out again at every start, so a start journals `attention:*`, and a
client from before it gets the whole list once.

## `POST /api/sync` (`packages/hub/src/sync.ts`)

```
{ v, epoch, since, timelines: [{ key: 'c:<conversation>' | 'p:<person>' | 'k:<channel>', seq, newest, newestId?, oldest, oldestId?, newer?, conversationIds?, quoteIds?, noticeQuoteAccounts? }] }
```

The hub returns `{ full: true, reason }` for another version or epoch, a position older than the floor or ahead of
the journal, or changes still waiting for the journal. A successful response carries the following data.

- `events`: the live socket's own events for everything changed after `since`, read as it is now: `account`,
  `identity`, `person`, `space` (with its edges), `conversation`, the `*.removed` ones, `folders`, `placePrefs`,
  `categories`, `rules`, `attention`, `usage`, `arrange`, mail events including `mail.chats`, and `rung`.
  The client applies them exactly as it applies live frames.
- `inbox` carries changed messages that belong in the current chat inbox. `inboxRemoved` gives just the IDs of
  changed messages that have left it. The hub sends the complete selection with `inboxReplace: true`,
  even when empty, if more than 490 candidates changed or more than 4,096 messages would need checking.
  The second limit bounds work when an import adds many messages without inbox decisions.
- `timelines`: for each one the client holds, the messages after its newest, and the ones it holds (between `oldest`
  and `newest`) that changed since its `seq`. The optional IDs break ties in the same order as history pages
  (docs/chats.md, “The cursor”), including both edges of a window around a jump. When there are more than
  a page (60) of new ones, when the timeline's `seq` is older than the floor, or when a person timeline now spans
  other conversations (people merged or split), or when a message moved out of it since (a Zulip topic renamed or
  moved: the journal keeps a `movedOut` row for the conversation it left), it gets `replace: true` and the newest page
  instead. A client open at the time drops the moved message from the old timeline as the live event comes. A
  channel's stream (`k:<channel>`, docs/threads.md "The channel stream") spans the channel and its threads as they are
  now: a thread new since needs no fresh page (its messages are newer than the held ones, or come as changes), and its
  answer says the conversations it spans (`conversationIds`).
- `selfPersonId`, `categoryProvider`, and `reactionUsage` (only when messages changed), the identities the messages
  name, and the messages their replies quote.
- A held reply can quote a message outside the loaded window. The client sends each such target once per
  window in `quoteIds`. For targets used by system notices, the optional `noticeQuoteAccounts` map names the
  accounts that supplied each reference. An empty list marks a target also quoted by an ordinary reply.
  Its preview remains available while its notice link still depends on access. For a notice alone the hub checks that at
  least one saw the original on the network and still sees its chat, as on first load and live delivery.
  For a delta the hub checks each target by ID against the
  oldest requesting cursor. An edit or deletion comes back in `quoted` even when the reply itself did not
  change. An absent row comes back by ID in `removedQuotes`. If an original still exists but has moved
  out of view, `hiddenNoticeQuotes` names the affected observers. Their shortcuts disappear at that
  journal position. A different observer's link and ordinary reply previews stay independent.
  The hub rechecks notice targets when their conversation changes. A join or history import refreshes
  held notices whose original was missing or hidden from that account. A page in flight during a join
  checks from the position before the join once its rows are installed, including across reconnects.
  Reconnect checks unresolved links for accounts in changed rooms because a history import can leave
  the preview unchanged. Checks apply to each target and observer covered by the request or its answer.
  A pin loaded while reconnecting still gets a check. A missing target already checked for that observer
  needs no second request. A notice received before its original can use a later live or page copy, even
  after a restart. A live notice carries an observed deletion so an older saved quote cannot restore the link.
  Live moves stay on a delayed channel page when both topics belong to that channel.
  The client orders originals on the same page as a notice against other saved and live copies by journal position.
  An unconfirmed saved page can be withdrawn, so it cannot erase an older visibility boundary.
  A replacement uses the replies in its new window.
  Each batch keeps its own position. Ordinary chat pages also return the journal `seq` at the read, with
  `quoted`, `removedQuotes` and `hiddenNoticeQuotes` for targets outside the page. This lets a fresh page update a preview saved
  ahead of the bootstrap without advancing the inbox cursor or undoing a newer change to the same quote.
  A room purge withdraws the old copy at the purge position. A later message can fill that quote again,
  and replaying the purge leaves any newer copy from a reconnect batch intact.

Without `since`, only the timelines: that is how a conversation kept in the snapshot catches up when it is opened.

### Keeping the chat inbox in sync

`GET /api/inbox`, live events and catch-up share three limits. Alerts and Conversations share the newest 150
places for the last seven days. The list keeps the 300 most important messages in that time. Below the list keeps
the 40 most important from the last two days. A score of zero beats an absent score. Ties go to the newest message,
then the lowest message ID. A message exactly on the time boundary still qualifies.

The device keeps the best candidates in each group as messages arrive or change. It checks the next expiry even
on a quiet socket or while offline with a saved preview. If a full group shrinks or its last place falls in rank,
an unseen message could qualify. The device then fetches one fresh inbox page when connected. After the first
screen appears it also fills in the snapshot's 100-message preview unless the hub sent a complete replacement.
Live changes apply over an outstanding page.
An initial message without a decision cannot withdraw an alert that the page already includes.
A replacement or a new bootstrap discards any outstanding response. If the request fails, the next inbox change
or reconnect can fill the gap.

### On the socket

The same answer, without timelines, can come as the live socket's first frame, so a socket that opens is already
caught up, with no request after it and no round trip more. The client asks for it on the socket's URL,
`/api/live?v=<v>&epoch=<epoch>&since=<seq>`, offering the subprotocols `dither-live` and `dither-resume`
(`LIVE_PROTOCOL`, `LIVE_RESUME` in `packages/protocol`). A hub that can answers `dither-resume`, and when the socket
opens, in one task: flushes, reads the answer for that position (`{ resume: <the answer> }`, or `{ resume: null }` if
it failed), sends it, and only then adds the socket to the ones it broadcasts to. Every frame after it is newer, so
nothing falls between the answer and the live frames and nothing comes twice, which a POST cannot promise: its answer
and the socket's frames come over different connections. An answer over 2 KB goes gzip'd as a binary frame, as the
POST's answer goes compressed; the client reads it with `DecompressionStream`, and one without it never asks.

An older hub takes the first subprotocol offered (Bun does that by itself) or none, and sends nothing of the kind; an
older client never asks. Either way the catch-up is the POST, as before.

## What counts as a change

Each mutation a client can see goes through the store's `dirty` sets, `Store.flush()` turns them into events, and
`HubServer.broadcast` journals every frame, so the live socket and the journal cannot disagree. The audit for this
found places where neither the socket nor anything but a new bootstrap carried a change, now fixed:

- identities created in passing (a message author, a participant, a reactor) and the author of a backfilled last
  message were never sent, though a bootstrap lists them;
- a new contact's person did not update the direct conversations that show it;
- removing an account did not update places another account still sees (their vantages), nor identities whose
  person went with it;
- removing an account of yours left its own identity on your person, so its profile (from a member list another
  account of yours sees) opened yours. It leaves you now, unless another account of yours is the same one, and where
  another account still sees it (a chat, a member list, a message) it is someone of its own. Databases from before
  are repaired once at start (meta 'gone_self_released'); your own mail addresses stay yours;
- a removed space or conversation left its edges behind in the client;
- an inbox score that had not changed in substance was replaced with a newer timestamp the client never got;
- time spent in places and sort settings had no events at all: the app fetched them on every return. Now `usage`
  and `arrange` events carry them, and the app fetches them only when it has never had them.

And the other way: adapters announce every channel again on each (re)connect, and the store used to mark every one of
them changed. Spaces, conversations and messages are now compared with what was stored and only real changes are
news, so a Discord reconnect costs clients nothing. (This also stops a new message from re-sending its conversation's
whole page: the old client reloaded an open timeline whenever a conversation event named a last message it did not
hold yet, which the frame's own message event was about to deliver.)

`packages/hub/test/sync.test.ts` holds the hub to it: a real hub over HTTP and a real socket goes through every kind of
change above, and after each step a client applying the socket's frames, a client syncing a delta after every step,
and one syncing once at the end are each compared, through the web app's own reducer (`packages/web/src/syncmodel.ts`),
with a fresh bootstrap: every list, edge and score, the identities a bootstrap carries, the held timelines against
fresh pages, the inbox, and the usage totals. It also covers each refusal, restarts clean and unclean, pruning, an
adapter announcing the same things again, and a send retried after a lost answer going out once.

## The client

In `packages/web/src/client/`, `connection.ts` owns the live socket and `handshake.ts` adopts the socket and
bootstrap that the page started early. `catchup.ts` registers frame handlers with the connection and serializes
bootstrap and journal requests. `sync.ts` applies their answers and live events. `timelines.ts` loads and reconciles
pages, `glances.ts` batches prefetches, and `sends.ts` drains the outbox after catch-up. They share the browser
store exported by `store.ts` one directory up. `state.ts` keeps the existing imports working.

- **Resume**: when the socket opens, the app syncs from the position in its copy of the state, which the snapshot
  keeps too, so a cold start resumes from the snapshot rather than starting over. It waits for the snapshot read
  (at most 1.5 s) before asking. Only a refusal leads to a full bootstrap. Frames that arrive while a sync is in
  flight are held and applied after its answer, in order, so the answer cannot undo them.
- **On the socket** ([above](#on-the-socket)): a socket the app opens after a drop asks from its copy's position, and
  `index.html`'s from the stored snapshot's, which `snapshot.ts` keeps in `localStorage` (`dither-chat:sync-from`)
  once the snapshot is written, never before. The app uses the answer only for a copy at that position or past it in
  the same journal, and only if the answer is not older than the copy; anything else, or no answer within the wait
  after which a POST would be asked again (below, [A bad link](#a-bad-link)), and it asks by POST as before. Held
  timelines are not in it: they are asked for by POST beside it, and the frames that come meanwhile are held until
  both are in. A relaunch over a slow link has the hub's data a round trip sooner (docs/perf.md). Spare sockets racing
  a dead open socket or a slow connect also ask from `db.sync`: any frame on the old socket cancels the race first, and
  if the copy still moved ahead in between, `resync()` falls back to POST.
- **Before the app's script**: `index.html` opens the live socket itself, so it is open by the time the app's script
  has come (seconds on a slow link), and `connect` takes it over with the frames it got meanwhile, which are held as
  any others. On a device that keeps no snapshot (it looks in IndexedDB for one, without making the database), it
  also asks for the bootstrap once that socket is open: the same order as the app's own, socket first, so nothing
  that happens in between is missed, and the bootstrap no longer waits for the script, the snapshot read and a second
  handshake. The app reads that answer as its own; a snapshot found after all, or the socket replaced before the
  answer was read, gives it up.
- **Timelines**: the client asks about up to 100 held pages per request, starting with the ones on screen.
  The first batch travels with the inbox request or alongside the socket's answer. Further batches ask only
  about pages. When the socket goes away, the client cancels its pending batch prefetch and includes those
  pages in the reconnect request. Each keeps the earlier cursor from the prefetch or an overlapping sync.
  If the first page never arrived, a live message alone cannot stand in for it. The reconnect asks for the
  whole page. Opening a cancelled cold preview before reconnect finishes also requests the missing
  page. A late prefetch answer cannot replace the result or start more requests.
  A failed prefetch or a missing answer for one key leaves that chat available for a normal open.
  The client drops an empty placeholder, keeps a saved page with its cursor and quotes, and requests
  the whole page behind any live arrivals that came without history. An explicitly empty answer counts
  as a successful fetch, so opening that preview does not repeat the page request. A missing preview
  with both chat and mail needs the combined page on open. The chat journal alone cannot supply mail.
  The page and inbox can be saved at different times. Reconnect asks from the earlier of the
  page's journal position and the one used for the inbox, including an early socket's request. This covers
  every purge the inbox can replay. After a history load the client checks the expanded range. It also checks
  a page opened during reconnect if a replayed purge touched it. Even before the first page arrives, the
  rejoined room identifies its channel stream or person chat. Until the hub answers for the same page, the
  client keeps the earlier position in memory and on disk for the next open or reconnect ([kept pages](#kept-pages)).
  An individual page refresh leaves the socket running. It keeps the last live change to each affected
  message and reapplies changes newer than the answer, including moves out of the page. Pending edits,
  moves and purges share the position of the next successful write. Older hubs omit the pending marker.
  If both frames are queued during reconnect, the client can still use their shared position from the start.
  A pull to refresh reloads everything. The desktop Inbox refresh button asks for changes from the current
  position over HTTP. Only the initial catch-up can use the socket’s opening reply. Mail checks go directly to
  the [mail refresh endpoint](mail-design.md) and changes arrive on the live socket. With Mail selected the
  button only checks mail, leaving loaded lists in place.
- **Heartbeat, wakes, and hedged connects** (`reconnect.ts`): a `ping` text frame every 25 s while in sight, and
  immediate nudges on `visibilitychange`, `focus`, `pageshow`, `resume`, `online`, `navigator.connection` `change`,
  Android `onResume` / `ConnectivityManager` callbacks, capture-phase `pointerdown`/`keydown` (throttled), opening a
  chat, sending, pull-to-refresh, and unaborted network `TypeError`s in `api()`.
  - **Unblocking hung `CONNECTING` sockets**: browsers serialize `CONNECTING` WebSockets per host (RFC 6455 §4.1),
    so a lingering `CONNECTING` socket gets an HTTP `/api/health` probe after `clamp(4 × openMs, 1.8 s, 3.5 s)` (if HTTP
    answers while the WebSocket stays stuck, it is closed and replaced immediately), a 7 s hard timeout, and
    age/cooldown-gated replacement on wake (500 ms), network change (250 ms), or user interaction (2 s) so dead routes
    never hang without livelocking slow handshakes. While visible, automatic backoff caps at 5 s (30 s while hidden)
    and resets on return.
  - **Fast wake races**: the probe waits for a `pong` because a data frame may already have been in transit
    when the ping was sent. Once a spare socket is racing, any new frame on the old socket cancels the race. Periodic
    heartbeats wait 3 s (`PONG_WAIT`) before opening a spare; returning after 5 s+ away waits 600 ms, network switches
    wait 400 ms, and returning after 110 s+ away (near the hub's 120 s idle timeout) races a spare immediately alongside
    the ping. Passive interaction while `OPEN` sends a quiet ping only if nothing was heard for 10 s+.
- **Quiet and gradual** (`reconnect.ts`, `ui/Offline.tsx`): no banner for a drop, and the visual escalation clock
  tracks *visible* disconnect time (resetting on return to the app so a background drop never flashes "Offline" on the
  first frame while it reconnects).
  - **0–1.5 s**: silent (normal wakes and brief blips show nothing).
  - **1.5–6 s (`connecting`)**: calm accent turning orb on the rail, phone header, and beside "Inbox" ("Reconnecting…",
    or "Connecting…" before first connect, with `next try X s` when waiting); list stays at full brightness. A queued
    send surfaces calm "Connecting · sends soon" after 500 ms instead of snapping straight to amber Offline.
  - **6–12 s (`slow`)**: the same orb smoothly warms toward amber ("Still connecting…", since when, `next try X s`),
    the inbox list eases slightly quieter, and the composer row notes "Reconnecting · sends later".
  - **12 s+ (`offline`)**: full amber orb and "Offline" ("Can't reach the hub", since when, `next try X s`), composer
    "Offline · sends when the hub is back" ("Offline · sends later" on a phone), and timeline top "Older messages load
    when the hub is back". When `navigator.onLine` is `false`, escalation accelerates after a brief handoff grace
    (`2 s` slow, `4 s` offline).
  Tapping the orb or status line opens the popover / forces a fresh socket at once (`tryNow()`), and all of it clears
  the moment the hub answers (with a brief "Up to date" confirmation if a connecting/offline indicator was shown). The
  loading screen is only for a first start with nothing kept.
- **Sends** go to the hub's queue for their chat ([The send queue](#the-send-queue)), which answers as soon as it
  has them. Until then a send is kept on the device (IndexedDB, with its files, `outbox.ts`), marked with a clock:
  without the hub it waits ("On this device: goes to the hub when it is back") and goes after the sync on
  reconnecting; after a reload or the system closing the app it is shown again and goes the same way. Each carries a
  `clientId` the hub remembers for the life of the chat. It answers a retry with the current row or a receipt.
  Only the hub can say a send may have gone out. A send the hub refused before accepting stays on the device
  with the reason, to try again or discard. A device
  sends one chat's copies one after the other, in the order they were written. Its files upload as they are attached,
  a piece at a time ([uploads.md](uploads.md)): a send whose files are still uploading goes to the hub at once
  (`waitForFiles`), and its row heads its chat until they are in or, if the phone stops partway, until the hub sends
  its photos as far as they came ([uploads.md](uploads.md), "A send the hub holds"); the device uploads them on, its
  copy hidden behind the row, after a reload too, and the hub keeps them across its own restart.
- **The hub's rows** (bootstrap `sends`, the `sends` event): every device shows the same rows of a chat's queue under
  its last message once the hub has them, with one tick, two once the network named the message it became, until
  that message is here (or 30 s, for a network that never echoes it; the chat is drawn again then). A row still being
  sent, or sent by a network that named no message, is not shown once a message of yours with its text came after you
  pressed Send: that is its echo, come before the account's answer. The device copy goes as soon as the hub's row
  is there. A device copy waits behind an older one of its chat that could not reach the hub, so the hub takes them
  in the order they were written. The hub's row carries `messageId`, the hub id of the message the network says it sent (ids are derived
  from the network's, so it is known before the message is stored).
- **Restarts**: a hub that is stopping (SIGTERM, which is how the deployer restarts it) says so to every socket first,
  `{ t: 'stopping', usualMs }`, not journaled, and keeps when it stopped in its data dir (`restarts.json`,
  `packages/hub/src/restarts.ts`); the next start counts the time from that stop to answering, and `usualMs` is the
  middle of the last seven. The app then calls it a restart, not a lost link: no offline notice, a try every second
  instead of the backoff, and "Hub restarting, back in about 9 s" beside "Inbox". Once caught up it says "Hub
  updated" when the hub runs other code than before (`build`, its git commit, in the bootstrap and each sync answer),
  or "Hub restarted". A restart not back within two minutes (or four usual ones) is the hub out of reach as any other.
- `pwa.ts` used to fetch `sw.js` on every return. It now checks when the hub process changed (the sync says which
  process answered), at most every 10 minutes on a return, and hourly.

### The send queue

The hub keeps each chat's sends in a queue (`packages/hub/src/sendqueue.ts`, table `send_queue`, protocol
`sendqueue.ts`) and sends them one at a time, in order. Why: a send handed to an account that stopped answering may be
out or not, and the hub used to keep only 15 minutes of answers in memory, so a restart forgot what it had sent and a
retry could send twice. And a message written to a chat that has moved on while it waited (on a slow link, or behind
a slow send) can land after what made it wrong.

- **One row per send**, under its `clientId` (the hub makes one, `hub-…`, for a caller that gives none).
  It holds the chat, the account, the body and every field `POST /send` takes (reply, files, sticker, voice,
  GIF, view once, silent, ping on reply), what the sender could see (`seen_ts`, `seen_id`), when Send was pressed,
  and its state, error, tries, why it is held and the countdown's end.
- **Receipts after cleanup.** After 14 days the hub replaces sent and cancelled queue entries with
  `send_receipt` records in the same database write. These retain the send ID, chat, outcome, sender, message
  IDs, sequence and times. Emptying a message on deletion, expiry or Forget does this immediately for a
  matching sent entry. The hub also keeps only a receipt if the network reports the sent message ID after
  deletion. A retry gets the original outcome with an empty body and file list. Receipts stay out of the
  queue and sync lists. Deleting the chat removes its receipts. Removing an account clears the
  sender and cancels queued, held and failed entries. A call already in flight can still record its answer.
  A send in doubt stays in doubt. Check the chat before discarding it or composing a new send on another account.
  If an older hub already discarded a record, a device copy with an unknown ID and a `pressedAt`
  more than 14 days ago starts in `unsure`. Check the chat before choosing **Send again** or **Discard**.
  A legacy request without a send time cannot be dated this way.
- **`POST /api/conversations/:id/send`** writes the row in one transaction. With `ack: 'hub'` (the app) it answers at
  once with the row (`SendAccepted`, 200). Without it (the notification reply in the browser and the Android app,
  older callers) the answer comes after the network's, as before: 200 with `messageId`, a refusal's status, 504
  `SendUnsure`, or 202 with the row when it is held or waits behind one that is. Those callers say "Reply waiting"
  themselves on a 202, so the hub sends no "is waiting" notification of its own for their rows. A repeat of a
  `clientId` is answered with the row as it is now and never sends again by itself, a `failed` one too: that goes
  again only when you press Try again (`POST /api/sends/:clientId` `{ action: 'send' }`), since an error the hub cannot
  read may hide a send that went out. A send refused at once (no account, the account not allowed there, empty, an
  upload gone) makes no row.
- **One sender per send.** If you leave the account out, the hub picks it when accepting the send. Queued and
  scheduled messages keep that account. If it leaves the conversation before dispatch, the send fails and you can
  choose another account for a new send. Older queue entries without a saved sender also require a new send.
  For new drafts the composer ignores saved choices that no longer have access. Changing accounts while a
  file is being fitted cancels automatic submission and leaves the draft in place.
- **One worker per chat** sends only the head of its queue. A held or in-doubt head blocks the rows behind it; a
  failed one does not (the account refused it). The account's own call and its timeouts are as before: the network's answer
  makes it `sent`, a refusal `failed`, an unknown outcome (`outcome.ts unknownOutcome`: its adapter timed out or
  dropped mid-command; the accounts manager's client gave up waiting, its connection dropped mid-call, or it was
  closed with the call waiting; the manager gave up on the account or lost it while it had the call) `unsure`.
- **Files still coming** (`waitForFiles`, [uploads.md](uploads.md) "A send the hub holds"): the row is `queued` with
  `filesComing`, heads its chat until its uploads are in, and blocks the rows behind it as a held one does; once they
  are in, or the hub cut its photos after the phone stopped (`cut`), it goes as any other, checked for a hold first.
  The hub checks for a hold before it cuts, so a held one keeps its photos whole until you let it go.
- **A restart**: rows left `sending` become `unsure` ("The hub restarted while sending it"), and `queued` rows go
  again. An answer the account gives while the hub is stopping is kept, so a send that went out is not put in doubt.
- Every change goes out on the socket (the `sends` event: the open rows, and those sent in the last 2 minutes, with
  the hub's clock) and is journaled (list `sends`). The bootstrap, and every sync answer while there are rows, carry
  the list whether or not it changed: a restart puts rows in doubt before any socket is open, and a page's kept
  copy holds no rows, so a page back from either has them as they are now. (A deleted chat takes its rows with it;
  a page draws none for a chat that is gone.)

| State | Mark | Means | What you can do |
|---|---|---|---|
| (device copy) | clock | only this device has it; goes when the hub is reachable | wait; Discard if it was refused |
| `queued` | one tick | the hub has it; goes when the ones before it in the chat are through | |
| `sending` | one tick | handed to the account now | |
| `sent` | two ticks | the network named the message it became | then the message's own receipts |
| `held` | pause | the chat moved on or delivery is paused for a caption edit | Send, Edit, Cancel for new arrivals. No countdown during an edit |
| `unsure` | alert | in doubt: handed on, no answer said whether it went | Send again, Discard |
| `failed` | alert | refused; goes again only when you say | Try again, Discard |
| `cancelled` | (gone) | taken back before it went | |

A queued row behind a held or in-doubt one, or one whose files are still coming, says "The hub has it · waiting on
the message above". The row waiting for files shows the upload to the hub and the queued destination separately.

**Editing a pending caption.** On a queued or held file send, Edit sends `pause` to `POST /api/sends/:clientId`.
The hub sets `hold.editing` and clears the countdown. Uploads can finish while the row stays held. Save & send
posts `resume` with the new `body`, which can be empty. The hub checks for new arrivals as usual before dispatch.
Before the first POST the device keeps the pause in the outbox. See [uploads](uploads.md#a-send-the-hub-holds).

**Held when the chat moved on.** Each conversation counts first live arrivals in the same transaction that
stores the message. The app chooses the highest `liveSeq` it saw in the sending conversation, even in a merged
chat. With only history it uses the newest message. It sends that message's ID and time as `seenUpTo`.
The copy in a push also carries the arrival number, so a reply while reconnecting includes the message just
seen. A notification reply gives only the ID. The hub saves the arrival position with the send, so a restart
or the loss of the original message does not shift it.

A later live arrival counts even if the clocks tie or run backwards. Backfill, edits, moves and repeat copies
do not advance the counter. The hub checks at acceptance, when a queued send reaches the front and again after
file and preview preparation. If the ID is on a different route or gone before submission, the hub uses
the last known time if available. Time-only callers keep their strict time boundary. For messages written by
older hubs, including during a rollback, the hub uses network time and insertion order while the anchor exists.
It ignores echoes of this device's earlier sends, matched by `messageId` or by text if the network returned no ID.
Messages from another device or the network's own app count, even your own. No grace time and no age rule. A send without
`seenUpTo` is never held. A held send says "N new messages came in since you wrote this", those messages are marked
with a bar at their side, and it has:

- **Send**: it goes as it is (and is not checked again).
- **Edit** opens the caption in place for a file send. For a text-only send it cancels the row and puts the text
  back into the box after what is there.
- **Cancel**.

**The countdown.** While any device shows the chat (a computer or a phone: the `watching` the app says on its socket
every 30 s), a held send counts down and goes by itself at the end, by the hub's clock (`holdUntil`). When no device
shows it any more, the countdown stops, nothing goes, and you are told once: a notification "Your message to … is
waiting" (the hub's push), and the row in the chat says "It waits for you". It survives a
restart, starting again from the start: a device that comes back by its end sees it go, and nobody is told that it
waits before then. Settings → Sending sets its length
(`GET`/`PUT /api/send-settings`, kept on the hub): 0 to 120 seconds, default 10; 0 means no countdown, it always waits
for you.

**Not covered yet:** the account (dither-accounts) does not take the `clientId` as its own idempotency key, so an
`unsure` row is still the person's call; send later and Forward do not go through the queue; two tabs of the same
browser each keep their own device copy until the hub has it.

## What the inbox says

What the app is doing with the hub goes in the room the "Inbox" title leaves (`ui/InboxStatus.tsx`, its words in
`statusline.ts`), never a bar over the list or a screen in the way, and nothing at all while all is well:

| When | It says |
|---|---|
| A catch-up taking longer than 180 ms (on a relaunch it rarely does) | a small turning orb, "Catching up…", then "14 new · up to date" or "Up to date" for 1.6 s |
| Reconnecting / out of reach (gradual, above) | 1.5–6 s: calm accent orb, "Reconnecting…" (or "Connecting…") and `next try X s` when waiting; 6–12 s: warming orb, "Still connecting…", `since … · next try X s`; 12 s+ (4 s if OS offline): amber orb, "Offline", `since 6:01 PM · next try 3 s` (or `saved 6:01 PM` before first connect). A tap tries at once; short of room, `since` goes |
| The hub restarting ([above](#the-client)) | "Hub restarting", "back in about 9 s" (or the seconds so far, before it knows a usual time), then "Hub updated" or "Hub restarted · up to date" |
| A new version of the app waiting or switching (`update.ts`, `Offline.tsx`) | "New version · ~3.2 s" (or "ready" before the first timed switch, tapping opens the update popover in the same slots as the offline indicator); while switching, a turning orb and thin progress line ("Switching version…", "Reloading…", "Finishing update…"), then "New version · 1.2 s · up to date" once caught up |

A first start with nothing kept is the loading screen: its orb fills from the bottom as the bootstrap's bytes come
(the hub says the unpacked size in `x-uncompressed-length`, `compress.ts`), "Downloading your inbox · 1.2 of 4.0 MB",
then runs to full while the page sets the inbox up, a step with no bytes to count: a sixth to a quarter of the wait
on a slow phone link. That part is a CSS transition the compositor plays (`firstload.ts`), as setting the list up holds
the page for up to a second at a time.

## Opening a chat

What this device kept shows at once (memory, a page fetched ahead, a kept page); a 2 px line along the foot of the row
over the message box fills while the rest comes (`ui/OpenBar.tsx`, `waits.ts`), in steps: reaching the hub, the hub's
page (or what changed since the kept copy), and, for Discord and the networks the hub asks for the latest on open, the
network's answer. What the hub stored shows while the network is asked. Each step's share of the line is its usual
time on this device (the middle of its last 15, by network for the network's step); within a step the line slows as
it nears the step's end and never claims it done. Nothing shows for the first 180 ms, which is most opens; past 1.5 s
the row says which step it waits on, "Waiting on your hub · 2 s" or "Waiting on Discord · 4 s", and once a step is
three times its usual time (and 2 s), in amber with "usually 0.4 s". Nothing spins in the timeline for an open (older
messages still have their small orb at the top). Out of reach of the hub, none of it: the row says "Offline" already.

`scripts/verify-loading.ts` checks all of this in headless Chromium against a demo hub it slows, restarts and stops.

## A bad link

Taking the network away and giving it back (`scripts/manual/verify-sync.ts`, `scripts/verify-offline.ts`) is the easy case: every request fails at
once. A phone meets worse: a connection that stays open and carries nothing (it slept, it switched networks, a NAT
forgot the mapping), requests that hang rather than fail, a link that drops every few seconds, and a slow link full of a
download. `scripts/verify-link.ts` puts a TCP proxy between the page and a demo hub (`scripts/link-proxy.ts`) that can
silence one connection or all of them, hang a request, cut everything, or shape the hub's bytes through one queue at a
rate, and drives the app's clocks itself (the heartbeat's interval and the catch-up's quiet timeout are held; a probe is
a `focus` event). The test waits for startup previews to finish so one delta can cover all the loaded pages.
A chat and mail preview still loading across a reconnect needs a separate check once its page arrives.
What it found, and what the app does now (times are real, from one run on a laptop):

| Case | Before | Now |
|---|---|---|
| The live socket goes silent | found by the next probe; a new socket 3.0 s after it, one delta, no notice | the same |
| `POST /api/sync` hangs, the socket answers | stuck for good: frames held and never applied, a send's copy never cleared, every later catch-up queued behind it | given up after 20 s with nothing coming, the held frames applied, a new socket and one delta 1 s later |
| Every open connection dies, new ones work (a phone waking) | the catch-up after the new socket could go onto one of the browser's dead idle connections and wait until that closed (here never; on a phone, TCP's timeout of many minutes) | the catch-up asked again on another connection after 1 s; caught up 3 to 4 s after the probe |
| Every connection cut as soon as the socket is back, 6 times, a send in the middle | one socket per cut, about 1 s apart; the send stored once, nothing shown twice | the same |
| 1.5 Mbit/s with a router's queue of 1 s, filled by a download, then a probe | pong after 1.0 s, kept | the same |
| The same with a queue of 4 s (common on mobile networks) | pong after 4 s, past the 3 s wait: a healthy socket dropped, and its replacement's handshake waits behind the same queue | the race's new socket waits behind the queue too; the pong comes first and the socket stays, no notice |

So:

- **The catch-up and the bootstrap give up** (`hubFetch` in `api.ts`): after 20 s with nothing coming (no answer yet,
  or no more of a long one: a big bootstrap on a slow link keeps going as long as bytes do), and at once when the socket
  they were for is found dead or replaced. Given up is no answer, like a fetch that could not connect: on the socket in
  use, that socket goes and a new one after the backoff asks again; one already replaced has its own catch-up queued.
- **The catch-up is asked again alongside** (`hedged` in `api.ts`) when no answer has begun after 4 times the round
  trip the socket took to open (at least 1 s), up to 8 tries, two waiting at most (the older given up, which closes its
  connection). After a phone sleeps, the browser keeps its idle connections to the hub and puts the next request on one;
  a dead one swallows it without a word. Each try takes another connection. On a link that is only slow the first try
  answers first and the rest are given up; the hub answers a catch-up from the journal, so asking twice costs nothing
  else.
- **Sends** are given up with their socket too, and go again under the same `clientId` after the next catch-up:
  the hub answers a repeat with the row the first made ([The send queue](#the-send-queue)). A send has no quiet
  timeout of its own: the hub's queue waits for the network for up to 3 minutes with files, and makes the row
  `unsure` itself.
- **A late pong is not a dead socket**: the race described under Heartbeat above. A fixed wait cannot tell a socket
  that is dead from one whose pong is behind 4 s of someone else's bytes; a new socket asked for at the same moment
  can, because it waits in the same queue.

### Measuring recovery with packet loss

On Linux with user and network namespaces, Chromium, `unshare`, `ip`, `tc` and kernel support for
[netem](https://man7.org/linux/man-pages/man8/tc-netem.8.html), run these on an otherwise idle machine.

```sh
bun run web:build
bun scripts/measure-reconnect.ts --runs 20 --rtt 80 --loss 0
bun scripts/measure-reconnect.ts --runs 20 --rtt 80 --loss 5
```

The script creates a private network namespace with only loopback, starts a temporary demo hub and headless
browser, then adds half the specified round trip (ms) and independent packet loss (percent) in each direction
on the browser's connection to the proxy. Each trial silences the old socket and fires an `online` signal. New
connections go through the impaired link, including TCP retransmissions. The script waits for the hub to record
each [client report](tracing.md#client-reconnects) before the next cut. The final line summarizes the samples.

These times start **at the signal**. In a visible, idle page without a signal, a silent failure can also wait up to
one 25 s heartbeat interval before the probe runs. This experiment uses local HTTP and a small demo journal. It
doesn't reproduce phone suspension, radio handoff, the actual network route, TLS or a large inbox. Compare against
the live reports before changing timers. See [uploads](uploads.md) for file retries.

## Keeping a connection open

**Decision: no persistent connection; the app resumes cheaply instead.**

- **The PWA cannot.** A browser freezes a page in the background (Chrome on Android within minutes, sooner with the
  screen off) and its sockets die with it. Nothing a page can do keeps one open, and a service worker cannot hold a
  WebSocket either.
- **The Android app could**, with a foreground service holding the socket (or the WebView kept un-paused). It would
  need a keepalive about every minute, each one waking the cellular radio for its tail time: roughly 0.3-10 Wh a day
  against a 15-19 Wh battery, plus a permanent notification (the estimate is in
  [android.md](android.md#why-not-a-socket-of-our-own)). For a chat app whose pushes already arrive through
  UnifiedPush, the only gain would be skipping the resume below, which now costs about a kilobyte.
- Calls already keep the app alive with their own foreground service while they last (android.md).

## Numbers

Measured from the same machine as the hub, so they show what the hub and the client do, not the tailnet. On a phone,
transfer time scales with the bytes. `scripts/measure-sync.ts` compares the two ways back: "full" is what every
reconnect did before (`/api/bootstrap`, `/api/inbox`, `/api/usage`, and the page of each open timeline), "delta" one
`POST /api/sync`. Medians of 5.

| Hub | Way back, nothing changed | On the wire | JSON | Hub time |
|---|---|---|---|---|
| Demo world (51 conversations), 3 open timelines | full | 24 KB | 128 KB | 4 ms |
| | delta | 0.4 KB | 0.4 KB | 1 ms |
| Copy of the real database (5,240 conversations, 96,000 messages), 1 open timeline | full | 796 KB | 5,100 KB | 430 ms |
| | delta | 0.2 KB | 0.2 KB | 2 ms |
| The same, 3 open timelines | full | 809 KB | 5,166 KB | 429 ms |
| | delta | 0.4 KB | 0.4 KB | 1 ms |

The copy has no adapters running, so nothing changes in it by itself. To see what a real absence costs, the
changes of a window before the copy was taken were marked in the copy's journal (every conversation with a message in
it, every message in it) and a client holding the 3 busiest conversations as they were before the window asked for
the delta. That over-counts: on the real hub, backfilled messages are not journaled.

| Away | Changed | Delta on the wire | JSON | Hub time | In it |
|---|---|---|---|---|---|
| 30 min | 43 conversations, 262 messages | 61 KB | 301 KB | 28 ms | 65 timeline messages, 253 inbox messages |
| 2 h | 103 conversations, 1,438 messages | 82 KB | 405 KB | 38 ms | 100, 300 |
| 8 h | 258 conversations, 8,415 messages | 114 KB | 542 KB | 83 ms | 122 (2 timelines replaced), 300 |
| 24 h | 423 conversations, 32,992 messages | 142 KB | 668 KB | 311 ms | 125 (2 replaced), 300 |

Against 809 KB every time before. These measurements predate the three separate limits for the chat inbox.

In headless Chromium at 4x CPU throttling against the copy: a full bootstrap took 385 ms from request to the data
being applied, 231 ms of it parsing and applying (and then the whole app rendered again); a resume after a 3.6 s drop
took 17 ms from the network coming back to the data being current, for a 332-byte answer. In `scripts/manual/verify-sync.ts` on a demo
hub, a message sent while the browser was offline was on screen 100 ms after the network came back.

## The snapshot's version

The snapshot (packages/web/src/snapshot.ts) and the kept pages are read back only by a build of the same
`SNAPSHOT_VERSION`. Raise it in the same pull request as a change that makes an older snapshot wrong for the new code
to read: a field of the bootstrap, the inbox or a kept page renamed or removed, given a new meaning, or newly read as
always there. An added field the code takes as optional needs nothing: an older hub leaves it out too, and the
catch-up brings each thing that changes with it in full. A snapshot that still fails to render is dropped once and the
page starts from the hub (main.tsx). Until 2026-11-30 the version was a hash of every file in `packages/protocol`,
which threw every device's snapshot away at 37 of the 134 merges in the week before, for comments and optional fields.

Version 2 reloads the inbox and pages from the hub once. Version 1 could count a backup copy as
an account that saw a pinned message on the network. A delta with no changes cannot correct that
distinction. The new snapshot keeps the account restrictions supplied by the hub.

## Kept pages

The newest 40 messages of each conversation (or person's chat) opened most recently, or fetched ahead
([perf.md](perf.md#fetching-ahead-and-kept-pages-2026-11-11)), are kept on the device, a record
each in IndexedDB beside the snapshot (`packages/web/src/keptpages.ts`, store `pages` of the `dither-chat` database),
with the journal position they are current to, the people they name and the messages their replies quote. Opening one
shows them at once, before the hub has answered, after a start or while the hub is restarting or out of reach; then
`POST /api/sync` with that position brings it up to date: messages after the newest, and edits, deletions and
reactions inside it. A page too far behind (more than a page new, or a position older than the journal or of another
epoch) is replaced by the hub's newest page. When the hub refuses a saved page's delta, the device fetches the
newest page and discards the old copy, including messages outside the new range.
A failed page request keeps the saved position until an answer arrives. An outstanding load cannot retry into
a replacement timeline, even when the epoch stays the same.
A catch-up that got no answer while the socket stayed up is tried again by itself
(2 s, then twice as long each time, up to 30 s), unless a reconnect's sync caught it up first.

A new journal epoch can mean someone chose **Forget**. A refused resume in the same epoch can also hide an edit
or deletion. In both cases a successful bootstrap clears saved pages, cached quotes and inbox messages, then
reloads the timelines the device holds. Late responses from before the reset cannot restore the old pages.
A message outside the newest page stays off the device until fetched again. A device that has yet to reconnect
may still show its old copy.

- **Bounds**: capped dynamically by the kept-pages pool (15% of the device's storage limit in Settings → Storage on this
  device, `packages/web/src/storage.ts`, falling back to 60 pages and 3 million characters of JSON), the least recently
  used going first. 60 kept served 80% of a week's opens from the device in a replay, 40 77.5%, the 12 of before 60.5%
  (perf.md). The same `dither-chat` IndexedDB database (version 3, `packages/web/src/idb.ts`) also holds the `profiles`
  store (docs/profile.md).
- **Writes**: a page is written only when its messages changed (a new one, an edit, a reaction: the client replaces
  the message object), an embedded quote changed, the conversations a person's chat spans changed, or
  its position's epoch did. A reply in the saved tail keeps its target even when trimming the page left that
  target just outside the tail. The cache remembers the target's slot to avoid rescanning scrollback on each save. The live socket
  moving the position along is not a change: the page keeps its older position, which is still right (catching up
  from it asks for a little more). One loading, a window around an old message, or one never opened or fetched ahead
  (a page fetched ahead) is not written.
- **Reads**: the snapshot can include the page named in the URL. After first paint the client reads all saved
  pages as text in the background. Opening a page sooner can trigger an individual read. Whichever read finishes
  first, the client hands out each page at most once and ignores late copies of purged pages. It parses the text
  only when the page opens and adds its authors and quotes to the client's state. Where pages share
  a quote, the newest saved copy wins regardless of opening order. A replacement verifies only the replies
  in the new window. If the hub refuses a delta, the saved replies keep their quotes until their replacement
  arrives or the page is discarded. The client then releases the page's saved quotes once, leaving copies
  supplied by the inbox or other pages intact. When a fresh page covers only part of a saved window,
  older replies still on screen keep their quotes. Temporary push copies cannot retain a quote. A refresh
  rechecks a pending page from its saved position, so a failed request cannot silently confirm it.
  A page older than a known withdrawal cannot keep a quote alive. The inbox preview saves each quote's
  journal position because it can be written separately from both the bootstrap and the pages.
- **Removal**: a room that disappears takes its open conversation and channel stream with it. Other streams
  and person views keep their remaining rooms. The client also removes quotes and elsewhere rows from that
  room and discards saved pages that contain them. Each saved record lists the room IDs in its text so one
  removal batch can check the cache without parsing every page. Older records build that list at their first
  removal. Direct chats also drop activity from removed groups. A sync reply that predates a purge loses
  the old rows. Pending reads share the IDs of removed messages and quotes. A live message's latest room
  is remembered until the reads that predate it finish, even if that room is closed. An old reply therefore
  cannot restore a message under its previous thread after a move. If the reply predates the rejoin,
  the live page supplies the new messages and room membership.
  Replies that already cover both changes keep their full contents. Each replacement page remembers
  its own journal position. When the socket replays held frames, a purge, move or edit already covered
  by that page cannot undo it. The cache discards the old bytes and saves surviving open pages again.
  A room can return empty and receive its history in a later frame. When the hub reports that history,
  the client checks the first page after pending loads finish, even if another thread has a newer message.
  A reconnect delta that already supplied the message keeps the loaded scrollback. A conversation event
  carries `backfilled: true` for history received without individual message events, even when the preview
  stays the same. A room still on screen opens again if its old page was discarded.
  Chats with mail use the combined page. If reconnect replaces only the chat rows, the client keeps
  the email and loads older messages from the newer of the two incomplete ranges.
  Reads without a journal position exclude rooms purged while they were in flight.
  A removed person loses their saved page. Every save drops the pages of
  conversations the hub no longer lists, and a start that cannot render the snapshot drops all of them.
- Before 2026-11-11 the snapshot's rest held the 12 most recently opened timelines. A build with the page store
  reads those once as kept pages and writes them as records; an older build cannot open the database (version 2) and
  starts from the hub.

`test/sync.test.ts` keeps pages through the whole list of changes above, at the start and after the edits at the
position from before them, and checks each one caught up from where it was kept is the hub's page.

## Verifying

- `bun test packages/hub/test/sync.test.ts`
- `bun scripts/manual/verify-sync.ts <demo hub> [--restart "<command that restarts it>"]`, in a browser: a short drop shows
  nothing and costs one delta; a message sent meanwhile appears from it; a long drop shows the notice and it goes; a
  send without the hub waits and goes out once; a cold start from the snapshot resumes with a delta; pages opened before
  it are kept, open without the hub at once, and are caught up with a delta when it is back; and a restarted hub is
  caught up from its journal.
- `bun scripts/manual/verify-sends.ts <demo hub> --stop "<cmd>" --start "<cmd>"`: the hub answers a send with its row at
  once, and the row names the message; one send is one message, two identical sends stay two; with the answers held
  back on a slow link, never two on screen; and a send made with the hub stopped survives a reload and goes out once
  when it is back. `bun test packages/hub/test/sendqueue.test.ts` for [the send queue](#the-send-queue) (order behind a
  slow send, repeats across a restart, a restart mid-send, blocking heads, holds, the countdown under a fake clock,
  older callers); `bun test packages/hub/test/hardening.test.ts` for each way an outcome is lost (504 `unsure`, never
  sent twice); `bun test packages/web/test/sendrows.test.ts packages/web/test/outbox.test.ts` for the marks, the
  handover from device copy to hub row, the held line and its countdown, and what a failed POST becomes; and
  `bun scripts/verify-offline.ts` / `bun scripts/verify-link.ts` end to end in headless Chromium.
- `bun scripts/measure-sync.ts <hub> [--open N]` for the table above.
- `bun scripts/verify-link.ts` for [a bad link](#a-bad-link): starts its own demo hub and proxy, and prints the numbers
  in that section's table. `bun test packages/web/test/hedged.test.ts` for giving up and asking again.

## Limits

- An unclean stop makes every client start over once, by design.
- Restoring the hub's database from a backup taken while it ran starts a new epoch (the backup is "not closed"); one
  taken from a stopped hub keeps the epoch, and a client that saw positions past the backup then has a position the
  hub has not reached: refused while the hub is behind it, but a client whose position the restored hub has passed
  again could miss what happened in between. Restart the journal after such a restore
  (`DELETE FROM meta WHERE key = 'sync_epoch'`).
- Messages backfilled into the middle of a held range (older history arriving later) do not reach that timeline;
  they never did live either.
- A demo hub re-dates its world when it restarts, so its first delta after a restart is most of its state.
