# Chats: one person, many routes

Someone you talk with on several networks, or through several of your own accounts, is one chat. Each way to reach
them is a **route**: a conversation, plus one of your accounts in it. Kit with seven accounts, who talks with four of
yours, comes to eight routes, and their page shows them as one history. There is one page per person, whichever DM of
theirs you open it from, and one row in the inbox.

Code: `packages/hub/src/chats.ts` (the hub), `packages/web/src/chatroutes.ts` (the rule below, and the inbox's one row),
`packages/web/src/ui/Pairs.tsx` (the parts the page adds), and `PersonChat` in `ui/timeline/panes.tsx` (the page).

## The model, and why it is small

Every network is a graph of accounts and the channels between them. Merging people makes a quotient of those graphs:
your accounts are one point, Kit's seven are another, and every direct conversation between the two is an edge. A chat
is one edge of that quotient, and its routes are the edges it was made from.

The hub only needs your side of that. It never stores the whole graph, and it never stores a chat as a row. A chat is
read from tables that already exist:

- `person:<id>` is every direct conversation (`conversation.shape = 'direct'`) that has one of the person's identities
  among its participants. One route is listed for each of your accounts with a vantage on that conversation.
  Mail with them alone adds a route by email for each of your mail accounts and address of theirs,
  `email:<account>:<address>`, read with the chat but sent through mail's own send (docs/mail.md "Mail as chats").
- A conversation id on its own is that conversation as a chat, one route per account of yours in it.

So a merge, a split, a new account or a new DM changes the chat as soon as the tables change. There is nothing to keep
in step. Group chats that are "the same group on two networks" would need a stored link. That is not built (see
[Not yet](#not-yet)).

A network can say two of its own ids are one account (IdentityFact `sameAs`: Partiful files a chat's people under the
chat service's ids, `stream:<id>`, beside their user ids). The hub keeps the pair (`identity_same`) and, the first time
it hears it, puts the two with one person, the user id's; a split you make after that stays. An id said to be the same
as your own is you: your person, and its messages are yours.

## Where a message goes

Routes are listed newest first. A message without a route goes through the chat's **default route**:

1. the route you chose (`chat_route`), while the chat still has it and no message has come on another of its routes
   since you chose it;
2. otherwise, the conversation of the latest non-deleted message, through the account that last sent a non-deleted
   message there.

Deleted messages do not count as a route's latest message: deleting a conversation's latest message rewinds its
`last_message_id` and `last_message_at` to the newest remaining non-deleted message (so a deleted message never pulls
default send onto that platform or supersedes a route choice). Disappearing messages whose timer ran out keep their
place, since the conversation itself was active there.

A choice is for the conversation as it stood: switched to Discord, and they have written on Signal since, the chat
sends through Signal again. The page's own picks below give way by the same rule (`pickHolds` in `chatroutes.ts`),
except while a draft waits in the picked route's box, so the box never changes under what you are typing.

The page adds guesses in front of that, because it knows things the hub doesn't. From first to last:

1. the route of the message you are editing or replying to (Edit in People uses the same box and restores the draft
   afterwards. From search results it opens the DM. Submitted words show as Saving until the network version arrives.
   See `scripts/verify-edit.ts`);
2. the route you picked on this page (a tag in the timeline, the message box's line, the list under the name), while
   the page stays at the address it was picked at;
3. **the DM the address names**: opened as one of their DMs (from the inbox, a notification, search, a link), the
   page sends through that DM;
4. opened as the person (`#/people/<id>`), **where you came from**, if that was a conversation:
   - their DM itself;
   - otherwise, if they are there (a participant, or the author of a message loaded there), a DM through the account
     you were reading on (coming from a Discord server on `zyansheep`, the DM through `zyansheep`), else a DM on that
     network;
   - a conversation they are not in (a DM with someone else, a channel they were not seen in) says nothing of them,
     and the steps below decide: from a Discord DM with Sam to Kit's page from the people list, and Kit wrote on Signal
     last, Kit's page sends through Signal (`cameFromThem` in `chatroutes.ts`);
5. the route you chose (from the hub);
6. the route of the latest message.

When the message would go another way than the chat's latest message came, the end of the message box's line says
so, quietly: "last message on Signal" (or "with kit.work", "via zyn.alt" when only an account differs), and a click
sends through that route (`lastRouteTells` in `chatroutes.ts`, `LastRoute` in `ui/Pairs.tsx`).

The inbox's row for them opens the DM of the latest message, or the route picked this session if there is one, so
the two agree.

On a phone, choosing another writable route while typing keeps the keyboard open and carries the draft over,
including the last keystroke. Dismissing the keyboard also closes the open picker above the message box.

Choosing a route stores it as the chat's route with
`PATCH /api/chats/person:<id>`, so the next visit and your other devices start there. A route that no longer exists
(after a split, or with an account removed) is passed over, not followed.

The route that the browser kept before this (`prefs.via`, by conversation) moves to the hub the first time the page
opens, then leaves the browser.

## Names

**A nickname is one account's.** You can give any account of someone's a nickname of your own (`identity.nickname`):
only you see it, and no sync overwrites it (a Discord friend nickname or a Signal contact name stay what the account's
display name says). One exception, since 2026-11 (net-gaps): a network that keeps a private nickname of your own for
someone (Signal's, capability `contactNotes`) shares it both ways: the network's becomes yours when you had none (or
still had what it said before), and yours goes to it (docs/profile.md, "Your nickname and note on the network"). Wherever that account's name
shows, the nickname shows instead: an account's name as you see it is your nickname for it, else its display name,
else its handle, else its id (`accountName` in `chatroutes.ts`, `identityName` in `model.ts`, `shownName` and `SHOWN`
in the hub's `store.ts`).

**A nickname for the person is no account's.** You can also give the person a nickname of your own (`person.nickname`,
`PersonView.nickname`), from the pencil by their name on their profile or by a one-route chat's name: only you see it,
no network is told, and it is their name everywhere their person's name shows, over every account's name and over a
name you chose from one of their accounts. Picking one of their names in the profile's list takes its place, and the
list's first row is it, ticked, while you have one. Names that differ only in case are different names here.

**A person is shown by one of their accounts, their face** (`person.face_id`, `faceId` on a PersonView): its name as
you see it is their name, and its picture is their picture. Both follow that account as it changes, unless you gave
the person a nickname or chose another of their names or another account's picture from their profile's hero
(docs/profile.md "Which account speaks for them"). With none of those:

- one account: it is their face, so a nickname for it is their name everywhere (header, inbox row, people list,
  message box, notifications), and the network renaming the account changes nothing while it has one;
- several accounts: one of them is their face. A nickname on another of their accounts names only that account, so
  telling one alt apart ("Kit, raid nights") does not rename Kit.

Where the face has no picture, the picture of another of their accounts stands in (the one you talked with last) until
it has one. **Choosing the face.** The hub keeps the face it has. It chooses one when there is none: when a merge
brings together people who had none, when the face is split off, and when you ask. It takes the one you talked with
last (its latest message, or the latest in a direct conversation with it), else one with a picture (`chooseFace` in
`store.ts`). A nickname does not count, since one that tells an alt apart must not name them. You can choose yourself:
each account row on a merged person's profile has **Make Main Account** (`PATCH /api/persons/:id` `{ face: <identity
id> }`, `facePinned`), and on the main account it shows checked, **Main Account**, where pressing it again
(`{ face: null }`) asks the hub to choose again. The row that is their face is marked **Main**; the line under the rows
says whether you chose it or the hub did.

Merging two people keeps the face of the one kept; account nicknames go along with their accounts, and your nickname
for the person is the kept one's, else the other's. Splitting an account off keeps its nickname, which names the new
person; the person it left keeps their face and your nickname for them, or has another face chosen when the face was
the one that went.

**One face everywhere.** Wherever a person's account shows outside its own tile (message heads in a group or channel,
reactions, call faces, the ringing card, search results, feed posts), it is drawn with the person's picture and the
initials' colour of the person, not the account (`faceOf` in `model.ts`). Your own accounts follow your **How you
appear** settings on your profile (`ArrangeSettings.selfName` and `selfPicture`, docs/profile.md): by default your
default profile name and picture show across all of your accounts, or you can choose platform-specific names/pictures
or a combination. In a message head the picture gets the
network's badge only when it came from another network's account, so a Discord message from Kit with Kit's Telegram
picture says it was written on Discord. A group with no name of its own is titled with its first three people's names
as their messages name them (`convTitle`).

**A person's row.** In the people list a person's row shows the networks you have direct chats with them on: one badge
for each network, latest first, with the number of chats beside it where there are several (a person with twenty mail
addresses shows one envelope and "20"), and your accounts' dots as an inbox row has them. Past four networks the rest
are a "+N" (`rowNets` in `rownets.ts`). The row keeps the name readable: a long name ends in an ellipsis before the
badges.

The chat has one name, the person's: the header, the inbox row, the people list and the message box's line ("Message
Kit on Telegram") say it. **The messages name accounts.** On a page of several routes every message head shows the
sending account's own picture and its name as you see it, theirs and yours alike, so Kit's Discord account and Kit's
Telegram account look like what they are, and so do yours. A bot or anyone else in a DM keeps its own name, as before.

Two accounts on one side of the chat can show the same name on the same network: Mo is "Mo" on two Discord accounts.
Then, and only then, the head adds that account's handle after the name, muted (`Mo  mo.codes`, `Mo  mo.draws`), and
leaves it out where it would say no more than the name. The same name on two networks needs no handle, because the
network's badge on the picture already tells them apart: Kit is "Kit" on Discord and on Telegram, and Sam Rivera's
Signal phone number never lands beside their name. Names are compared as you see them (a nickname counts), ignoring
case, among the accounts in the routes the page shows (`headIdents` in `chatroutes.ts`, `headNames` in `Pairs.tsx`).
Messages group only while the same account writes on the same route: another account of theirs starts a new head,
since its picture and name differ.

With one route picked from the list, the page shows that route alone: each side has one account, so the names are
plain. A person with one route has no chat page of its own: theirs is the conversation's page, which names them by
the person's name as every conversation does.

**Where you set one.** On a person's profile, each account's tile has Set Nickname…, Change Nickname… and Remove
Nickname in its menu (⋯), which edit the name on the tile in place; a tile with a nickname shows it as the name and
the account's own beneath it, muted ("their name: kitty"). The menu of an author, a picture or a mention has them for
that account. Your nickname for the person is typed in the field the pencil by the name at the top of their profile
opens (docs/profile.md, "Choosing from the hero"), with Set Nickname… and Remove Nickname for it under More; a chat of
one route has the pencil by its name, for the person at the other end. A chat of several routes has none in its header
(it links to the profile). In the chat header and on the account tile, the field opens with the displayed name and
the cursor at the end. To save, press Enter, tap the checkmark or leave the editor. To cancel, press Escape or tap ×.
Clearing the field removes the nickname. Opening and closing it without changes creates no nickname. When you save in
the chat header, the header and inbox row show the new name right away. The pencil shows a spinner while saving and a
brief checkmark when the hub accepts the change. If the save fails, the last synced name returns and an error appears.
You can edit again while saving. Your own profile uses the same hero picker for your default name. Individual accounts
of yours do not take separate local nicknames.

`person.name_source` says where a person's name came from:

| value | means |
| --- | --- |
| `network` | one account: its name as you see it, kept up to date |
| `merge` | several accounts: their face's name as you see it, kept up to date |

Until 2026-11-23 a merged person's name followed the account it was taken from, but their picture stayed whatever it
was at the merge, so it went stale, and could be another account's than the name. On its first start with faces the
hub gives each person one, once (`facesOnce`, meta `person_faces`; MIGRATIONS 6 → 7): the account whose name they have
(as you see it, else its display name or handle), else one chosen as above; then their name and picture are its.

Until 2026-11-11 a nickname was the person's (`user`), set with `PATCH /api/persons/:id` or `PATCH
/api/chats/person:<id>` with `name`, and it stood for every account's name in the chat's title while the messages
showed the accounts' own. Those calls now answer 400 and name the new one. On its first start with nicknames by
account, the hub moves them once (`nicknamesToAccounts`, meta `nicknames_by_account`; MIGRATIONS 4 → 5, so the
database is copied first): each person named `user` gives that name as a nickname to each of their accounts that has
none, then has one account's name (`network`) or keeps the name, now an account's (`merge`). Since 2026-11-27 the
person has a nickname again (`{ nickname }` on `PATCH /api/persons/:id`, above), which only names the person: the
page of several routes still names each message by its account.

Earlier still (an earlier review of this page) every message of theirs showed the person's name and yours your own
person's name, and only the picture varied, by account; the route tag said which account. Before that, the page
renamed messages by account (`kit.exe`, `@kit:matrix.org`) unless you gave a nickname, and with one showed the account
in a pill beside it. Before `name_source` the hub had only `manual` ("merged or renamed by you"); it sorted those out
once (meta `name_source_set`, MIGRATIONS 2 → 3): a name one of their accounts went by became `merge`, any other `user`.

## API

| call | does |
| --- | --- |
| `GET /api/chats/:id` | `ChatView`: name, `nameSource`, `routes` (each with their identity, yours, last message time, unread), `route` (the default route, with `why: 'chosen' \| 'latest'`) |
| `PATCH /api/chats/:id` | `{ route: { conversationId, accountId } \| null }` chooses a route, or forgets the choice (409 if it is not a route of this chat). `{ widen: 'off' \| 'relevant' \| 'active' \| 'all' }` sets how much of their activity elsewhere a person's DM promotes ([Elsewhere](#elsewhere); 409 on a conversation's chat). `name` is refused (400): a nickname is `{ nickname }` on the person or the account |
| `PATCH /api/persons/:id` | `{ nickname: string \| null }` gives the person your nickname, no account's, or takes it away (null or empty); `{ nameFrom }`, `{ face }` and `{ picture }` as in docs/profile.md. `name` is refused (400) |
| `PATCH /api/identities/:id` | `{ nickname: string \| null }` gives one account your nickname, or takes it away (null or empty); answers `{ identity }`, and other open views hear of it as an `identity` event (and a `person` event when their name follows). 400 for your own accounts, 404 for an unknown one |
| `GET /api/chats/:id/messages?before=<ts>:<id>&limit=` | every route's messages as one timeline, newest page first |
| `POST /api/chats/:id/messages` | sends. The route is the one in `route` if given (409 if it is not this chat's), else the route of the message in `replyTo`, else the default route. A supplied `accountId` must agree with any sender in `route` and have access to the selected conversation (409 otherwise). A repeated `clientId` uses the original conversation if it still belongs to this chat, even if the default or sender changed or the direct conversation was archived. Choosing a different conversation for that ID returns 409. See [send receipts](sync.md#the-send-queue) |
| `POST /api/chats/:id/read` | reads every route, here and on each network |

`:id` is `person:<person id>` or a conversation id. The web app's person timeline (`p:<id>`) loads through
`/api/chats/person:<id>/messages`. `/api/persons/:id/timeline` still answers, with the same cursor, for older clients
and dither-calendar.

### The cursor

Messages can share a millisecond even in one chat. The hub orders them by network time, then hub message ID
in binary order. To page backward, pass the oldest message held as `before=<ts>:<message id>`. This works for
`GET /api/conversations/:id/messages`, a person's merged timeline and a channel's stream. A jump to a message
uses the same order on both sides. To page forward from there, pass the newest message held as
`after=<ts>:<message id>` to the conversation endpoint. Both boundaries are exclusive. A time alone still
means strictly earlier or later, so older clients can miss messages tied at that boundary.

## The page

A chat of several routes is one page: the page any conversation has (`PersonChat` uses the same header, timeline and
message box as `ConversationPane`), with every route interleaved. Opening any DM of theirs, from anywhere, shows it,
sending through that DM; `#/people/<id>` shows the same page. With one route, a person's page is that conversation's
page, exactly.

It adds detail only as the chat needs it. **One rule decides everything it adds** (`tells` in `chatroutes.ts`): for a
route among the chat's routes, what tells it apart. Of the routes on the same network as this one:

- it is the only one: the **network** alone (`Signal`);
- they differ in their account: **their account's name** there (`kit.work`);
- they differ in yours: **your account's name** (`via zyn.alt`); an email route's is its mail account's label, else
  its address (`via Home mail`), as mail accounts are not among the chat accounts;
- both differ: both (`kit.work ⇄ zyn.alt`).

The network's icon goes in front only when the chat spans more than one network. So Sam, on Signal and Matrix, has
routes called Signal and Matrix; Mo, with two Discord accounts talking with one of yours, has `mo.codes` and
`mo.draws`; Ravi, one Discord account talking with two of yours, has `via zyansheep` and `via zyn.alt`; Kit has all of
these at once.

What it adds to a conversation's page:

- **The message heads** name the account that wrote, by its own picture and name (above, [Names](#names)).
- **The route tag.** Where the route changes between two messages, grouping breaks (the message gets its picture and
  head line), and the head line has a small, quiet tag after the time: what of the route's label the head has not
  already said (`tagTells`). The head names the author's account, so after their message the tag is your account
  where yours differ (`via zyn.alt`), after yours it is theirs where theirs differ (`to kit.work`), and the network's
  icon leads where the chat spans networks. Where nothing is left (Mo's messages: the head already says `mo.codes` or
  `mo.draws`), there is no tag. It is a button: a click sends through that route, and its title says so in full
  ("Send as zyn.alt to kit.work on Discord"). A long run on one route reads like that conversation's own page, with
  the accounts' names. Until 2026-11-11 a row of its own (the network's icon, their name, yours, and "sending here")
  stood above each run, and then, for a day, the tag said the route's whole label.
- **The picture's badge**, the same badge an inbox row has (the network, and dots for your accounts), only when it
  would differ between the chat's routes: more than one network, or more than one of your accounts on a network
  (`badgeDiffers`). Mo's page has none, and neither has a page showing one route picked from the list.
  Everywhere (inbox rows, server icons, channels, message pictures) an account's dot shows only where it says
  something: where two or more of your accounts see the chat, or where the one that does is not the network's usual
  account, the one most of its chats come through (`usualAccount` in `model.ts`). So a second account added for
  testing marks only its own chats, not every chat on that network.
- **Under the name, where your message goes**, in the same words as a direct conversation of one route says it
  (`SendLine` in `Pairs.tsx`): your account, as one chip with the network's icon in it (`FromChips` in `bits.tsx`;
  the network's name in its place where no account of yours shows), on a computer and a phone alike. Where their
  accounts on that network differ, it names theirs too (`[Discord icon] main · to mo.draws`), by the same rule
  as the tags. It is the route messages go to now, the one the message box's line names. The picture's badge in the
  header is that route's network, always. A direct conversation's header says no more (until 2026-11-11 it had a
  crumb, `Discord › Direct messages › Ahzek`, that repeated the name). A group or channel's line has the same chip,
  then where it is: its server and section for a channel (`libdither › General`), its parent for a thread, and for a
  group how many people are in it (`6 people`). Until 2026-11-20 that line was `Discord › Groups › <the name again>
  via ● account`, the network's name spelled out and the account only where you had more than one, and the
  picture and name had a button's padding, so the name started 6 px right of the line under it; now they line up.
  **A chat of several routes adds one control after the line**, a pill of the other
  routes' networks (their icons, at most three, left out on a phone) and how many routes more: `+7 ▾`. The whole line
  opens the list: press and drag down to a row and let go, click and click again, or Enter (or ↓) then the arrows,
  Enter and Escape. Picking a route shows its history alone and sends through it, without leaving the address; the
  line then says that route and the pill becomes `only this ✕`, whose ✕ returns to all chats together.
- **The list** is a card: their picture, name and what they come to ("7 accounts · 8 chats · 4 networks", leaving out
  a count of one), with All, which shows every route together. Then the routes. A network with two or more routes
  has a small heading in its colour (Discord, Matrix) over them; routes alone on their network come after those,
  without a heading, and their small line starts with the network's name in its colour. Each row is their account
  there, by its own picture with the network's badge and its name as you see it, its handle where that says more than
  the name (never a phone number), and `via ● zyn.alt` where your accounts on that network differ (`tells`); on the
  right, unread, and when it was last active. Rows go newest first within their part. The route messages go to says
  `➤ sending`, and the one the page shows alone is highlighted. The foot links to their profile. Until 2026-11-11 the
  line under the name was the networks' icons and "N chats", which said nothing of where a message went, and the list
  was rows of `their handle ⇄ yours  Network`.
- **The name** links to their profile, with no pencil: it is made of their accounts' names, and each account's
  nickname is set on its tile there (Names, above).
- **The message box's line** says where a message goes, by the same rule and no more (`leadTells`), in the words of
  the line under the name: "To Kit on Signal", "To Kit on Discord · to kit.work", and "· via zyn.alt" only when the
  account of theirs it goes to can be reached from several of yours. It is a quiet line at the start of the row the
  typing line keeps over the box ([typing.md](typing.md)), so it takes no room of its own, and who is typing shows at
  that row's other end; the box's placeholder is only "Message", and nothing moves as you type. The same on a computer
  and a phone, where it ends in … when it is too long ("To kit.work" where a "to" follows, a phone having room for one
  name). The parts that can change switch: two options toggle (⟳), more open a menu (⌄, a sheet on a phone), each
  tinted on hover. While a chat's disappearing timer is on, the line ends in it ("· 1w"), and a press opens the
  network's timers ([group-settings.md](group-settings.md), "In the message box"). A channel or group where two or
  more of your accounts sit has the same line for the one choice it has: "To #general · via main" (`SendAsLead`), the
  account a token that switches or opens a menu; until 2026-11-16 that was a chip at the box's start. Until 2026-11-14 it took the placeholder's place, as a dashed link, and jumped to the box's top
  edge once typed in; then, on a computer, it was a row of its own over the box, under the typing line's.
- **The header's buttons** are a conversation's, bare icons with their names in their titles: call, search,
  notifications (a bell; a dot and the rule's own icon where a rule other than Automatic holds), details, and for a
  group or channel its about page. A DM's profile is its picture and name and the details panel's Profile. A phone
  keeps call and search and puts the rest under ⋯: profile or about, details, and the notification rules. Until
  2026-11-20 they were outlined buttons, notifications and call with their names, and a DM had a profile button. With all chats shown
  they act on every route: search is `in:<person id>` (the hub reads a person's id as every direct conversation with
  them), and a notification rule is set on each. With one route picked, search is `in:<conversation>`. A call goes
  through the route in use. The details panel is the person's, also when the address names one of their DMs.

Everything else is a conversation's, over every route: reading reads every route, the unread divider sits at the
first unread of any, typing shows from any, a reply goes through the route of the message replied to, and pending-link
banners and held requests show as they do on a DM.

**Opened at a message** (`?m=`: a search hit, a link): if the timeline already holds the message, it scrolls straight to
it; otherwise `jumpInChat` (`client/navigation.ts`) fetches a single context window around it via `?around=<id>` on
`/api/chats/person:<id>/messages` (interleaving chat, mail, and elsewhere around that timestamp, with `?after=` paging
forward toward the live end). If the message is not found in the person's chat, it falls back to its route alone. A
click on a reply's quote does the same for the quoted message.

**A reply's quote** is one line above it (`ReplyQuote` in `ui/MessageExtras.tsx`): who it answers and as much of their
text as the row has room for, ending in "…", with the whole of it as the line's tooltip. On a phone it takes up to two
lines. A reply to you that pinged you (`mentionsSelf`) shows your name as a mention, "@You", in the same colours as an
@mention of you in the text. Whether a reply to someone else pinged them is not known yet: the hub keeps only whether
a message pinged you.

The pointer on a quote line lights up the message it points to, when that one is drawn (`.quoted-hover`), so you can
see which it is before clicking. A click brings the quoted message to the middle of the view (or aligns its top near the
top of the pane when it is taller than the viewport) and lights it up for two seconds once it gets there (`.flash`), as
Discord does; a message on screen already is lit up too. One more than a screen and a half away is jumped to most of the
way at once and glides the rest, tracking live row heights so a far one takes no longer than a near one
(`bringToCenter` in `ui/timeline/anchors.ts`; with reduced motion it jumps). After any message jump, `holdJumpTarget`
keeps the target in place while nearby lazy media, detached context pages, or viewport resizes settle, and stops as soon
as you scroll or touch the timeline.

**Following the newest.** At the newest end, or within 32 px of it, the timeline follows the newest message: one coming
in, or one growing (a picture loading), stays on screen. The browser's scroll anchoring otherwise holds what is in view
still whenever the view is not exactly at the end, so a message arriving a pixel above it came in below the view. A
ResizeObserver puts the view back at the end before it is painted. Further up, what you are reading stays where it is,
not even half a pixel off, whether a message comes in below or a row above grows: each row is rounded up to a whole
number of pixels tall (`calc-size()` on `.timeline-inner`'s rows), since text makes fractional heights and the browser's
anchoring scrolls by whole pixels. A message you send goes to the newest end from wherever you were.

On a phone following the newest messages, a live message or a local send slides the previous rows up as it fades in.
When sync fills a gap in the cached chat, only the rows that changed position slide. The missing messages fade in
as space opens, even when a notification already showed the newest one. If nothing was missing, the warning
becomes **New** in place or the earlier rows slide down to close the space. The first load into an empty view, older
history, jumps, send acknowledgements and reduced motion skip the animation.

**Jump to latest** keeps the keyboard and the draft selection in place. When the newest messages are already drawn,
the view glides there in one motion. Touching the timeline or turning the scroll wheel stops the glide. With reduced
motion, or when the app needs to switch to a different window of messages, it jumps directly.
`scripts/verify-timeline-scroll.ts` checks following and jumping on desktop and phone layouts in CI.

## Elsewhere

A person's DM — whether a multi-route person chat or a single-route DM — weaves in what they write outside your direct
chat with them: group chats, channels, threads, multi-person email threads and public posts/comments on feed networks
(`hub/src/elsewhere.ts`, `hub/src/mail/chatpage.ts`, `web/src/elsewhere.ts`, `web/src/ui/Elsewhere.tsx`).

**One relevance score.** Every item elsewhere is scored on a single 0-to-1 scale (`scoreElsewhere`) that reuses the
group-notification signals (`loudness.ts`, `continuation.ts`, `interact.ts`, `place_usage`):

- **Size / intimacy:** `1 / log2(effectiveSize)` for chat groups (blending `members` with 14-day `activeSpeakers`) and
  for multi-person email threads (by `participants`); low baseline for large channels and public feeds.
- **Conversation likelihood:** replies and mentions to you score 1; in chats, `continuationScore` measures how likely
  the message carries on an exchange you were in (messages and people since your turn, whether they are an interlocutor,
  whether you asked a question, and `replyElsewhere` damping); in email, `To:` scaled by recipient count plus prior
  participation; in feeds, replies/mentions/quotes to you and followed posts.
- **Engagement vs. chatter:** `readAffinityOf(place_usage)`, `answerRate` and your message share lift places you
  actually read or take part in, damped by unengaged chatter velocity; muted places stay compacted unless directly
  addressing you.

Each item receives a progressive disclosure tier (`relevant` ≥ 0.45, `active` ≥ 0.22, else `all`). There is no top-bar
toggle or global widen setting — every control lives inline on the DM timeline itself.

**In the timeline (`ElsewhereRows`, whisper + switchable).** Everything a person wrote elsewhere between two DM
messages collapses into one gap unit (no empty day-divider headers for days without DMs), drawn in quiet muted
typography with smooth downward-expanding CSS grid-row accordions (`pinAnchor` keeps the clicked row pinned under the
pointer, including on short chats, and `useHeldState` remembers your open/collapsed layout when jumping to a group and
coming back):

- **Whisper row & reply-need cues:** at most one newest awaiting relevant place (an unanswered reply/mention,
  high-likelihood continuation `continuationScore ≥ 0.55`, or owed email in a relevant thread, under a week old) peeks
  inside a soft borderless veil (`↗  Bouldering crew  Maren: …  ↩ @ 28m  ⇕`). Reuses the inbox sidebar's `reply` (`↩`)
  indicator: warm orange (`--warn`) for a direct `@` mention or direct reply, muted accent (`--accent`) with
  conversation odds (`%`) otherwise, with matching whisper-soft veil tinting both folded and unfolded.
- **One rule for jumping vs. collapsing:** everything is shown at its natural level of collapse (no `Always show` /
  `Hide` footer). Every jumpable place header, `N earlier messages` stub, and individual message carries
  a dedicated `↗` button on its left. Clicking `↗` jumps to that chat (`Back to <name>` over the pane) and steadily
  shades the referenced message(s) — multi-highlighting every message in the place or earlier-messages range, keeping
  `@mention` orange highlights intact, with an `Unshade` button in `BackBar` and click-to-unshade on each shaded
  message. Clicking anywhere else expands or collapses in place; holding the configured jump modifier (`elsewhereJumpKey`
  in Settings → Appearance, default `Shift`, configurable to `Ctrl` or `Alt`) lets a normal click jump directly.
- **Preloaded context, markdown, embeds & pictures:** visible group/channel/email timelines preload quietly (`glance`)
  on DM load. Room previews shown together load in batches of up to 100 distinct rooms. Mail threads still load
  through their own pages. Unfolded transcripts interleave concise context from other participants
  (`transcriptWithContext`), render formatted inline markdown, and display embeds and pictures inline (default expanded,
  collapsible with the same left `⤡` / `⇕` morph used on embeds and attachments in regular chat messages).
- **Switchable quiet rollup:** everything else in the gap — from one quiet place (`↗  # pb-showcase · 1 message  ⇕`)
  to dozens of messages across weeks and places (`•••• Nov 13 – Today · 25 messages across 4 places  ⇕`) — sits on one
  soft-veiled line with tiny colored place-kind dots. Clicking a single-place gap glides straight into its transcript;
  clicking a multi-place or multi-day gap glides open an inline **`By time` · `By group`** switcher (defaulting to
  **By time**):
  - **By time** (default) groups the gap into natural chronological chapters (`Nov 13 – 19`, `Last week`, `Yesterday`,
    `Today`, or directly when all items fall in one chapter) and clusters messages from the same place within 2 hours
    (`timePlaceRuns`) into the same collapsible place rows, transcripts, context interleaving and multi-highlight jumps
    as **By group**.
  - **By group** ranks places by waiting → relevance tier → recency (folding broad/public `all`-tier places behind a
    quiet `+N …` line when mixed with closer places), each unfolding into its flat transcript.

**Voice channels.** With passive voice recording on (docs/calls.md "Voice channels"), a person's completed voice
stretches (1 minute or longer) interleave into their DM gaps alongside groups, mail and feeds: each channel shows
total time spent and expands into individual stretches (duration, co-participants with `You` first when shared, and
time range), while ↗ or the jump modifier opens the channel lobby without joining. At the live end of a DM, each
Discord voice or stage channel the person is currently in gets a separate row showing live elapsed time (`In voice ·
12 min` or `In voice now`). Expand it for the channel status and participants, or open the lobby and return with
Back; it follows current membership (including your own call) and disappears on leave. Turning passive voice recording
off hides both live other-channel membership and past stretches.

Not yet: new group/feed messages reach an already-open DM on its next load rather than live.

## Not yet

- **Groups as one chat.** The same group on two networks (every member on both) needs a stored link, `group_link`,
  that you make. `chatRef` would then accept a group id.
- **Read state per route.** Reading the chat reads every route. Reading with one route picked reads that conversation only,
  as before.
- **Mute.** Muting a person is already a person rule, so it covers routes that come later. A mute on one conversation
  stays on that conversation.
- **A route choice reaching other devices live.** Another device sees it the next time it opens the page, not at once.
