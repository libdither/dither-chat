# Sending with more than words

A reply that does not ping its author, a message sent silently, sending later, taking the link previews off your own
message, and what you saved on Discord with its reminders. Built in net-gaps (send-extras), from the rows of
[research/discord-gaps.md](research/discord-gaps.md) "Messages: writing and actions" and "Search and discovery".
Protocol: `packages/protocol/src/sending.ts`, `schedule.ts` (`@dither-chat/protocol/schedule`). Hub: `sendextras.ts` (routes), `sendlater.ts`, `saved.ts`. Page:
`web/src/sending.ts`, `sendtimes.ts`, `ui/SendExtras.tsx`, `ui/SendLists.tsx` (a chunk of its own),
`ui/sendingMenu.tsx`, `ui/SendingSettings.tsx`. The Discord side is dither-accounts' `extractors/discord/src/sending.ts` and hook.js "sending
extras".

**Nothing here has run against a live account.** The hub's side is tested in `hub/test/sending.test.ts` (with the demo
world's Discord account, `hub/src/demosending.ts`), the Discord side against replicas of its client's modules
(dither-accounts `test/hook-sending.test.ts`, `test/sending.test.ts`), the page's pure parts in
`web/test/sendtimes.test.ts`.

## The box on a computer

Everything in the box sits on its last line, as tall as the send button, so a long draft grows up and away from the
controls rather than splitting them (`ui/ChatTimeline.css`, "A computer's box"). From left to right:

- **The + menu** (`ui/composer/Composer.tsx`, `plusItems`): what this chat's network takes besides words, and only that. Today:
  **Upload a file** (with the network's size limit), **Poll** where an account here has `pollCreate`
  ([polls.md](polls.md)), **Sticker** where it has `sendStickers` ([media-kinds.md](media-kinds.md)), and **GIF** on
  Discord or wherever files go (media-kinds.md "GIFs"); the pickers open beside the +. Where files are all the network takes (Matrix, Telegram, WhatsApp and the rest), the + is
  a paperclip that opens the file picker at once. Nothing that does not work here is shown, disabled or not.
  Dropping or pasting files still attaches them without it.
- The text, **×** to clear it, then the emoji picker.
- **Send, with its menu as the narrow right half** of the same button (Send silently, Send later, Disappearing messages). An empty box shows
  the microphone in send's place ([media-kinds.md](media-kinds.md)).

Which of your accounts sends, where two or more are in the chat, is on the line above the box ("To #general · via
main", [chats.md](chats.md)); until 2026-11-16 it was a chip at the box's start.

On a phone, **+** outside the box opens the attach sheet. The empty box has emoji and camera buttons.

On both phone and desktop, **×** appears beside any draft text, including a draft you come back to. It clears
the words from the box and this device's saved draft, keeping any reply and attached files. **Undo** brings the
text back until the notice closes, you start writing again or you leave the chat. Draft text has no expiry.

## Reply without a ping

Every reply used to ping its author on Discord: the hook sent only the message reference. The reply bar now has an
**@ On / Off** toggle, where the account can (capability `replyMention`). Off sends the reply as Discord's own reply bar
does with its @ toggle off: `allowedMentions: { parse: ['users', 'roles', 'everyone'], replied_user: false }` in the
client's own `sendMessage` options (on the REST path, `allowed_mentions` in the body). The choice is remembered per
account on this device (`localStorage`, `dither-chat:reply-mention:<account>`), as Discord's own toggle sticks; on is
the default. The send command's field is `mentionReplied: false`; the hub passes it only with a reply, and refuses
(409, nothing sent) when the account does not say it can, rather than sending with a ping after all.

## Send silently

The send button's menu (its narrow right half on a computer; on a phone, hold the send button, as in Signal and
Telegram, or right-click it with a mouse) has **Send silently** where the account can (capability
`silentSend`): Discord's @silent, flag `SUPPRESS_NOTIFICATIONS` (4096) in the client's own send options. It is for one
message, as @silent is: the next send is loud again. A bell-off icon says it is on: on the arrow on a computer, on the
send button's corner on a phone. A message sent
silently by anyone never alerts here either ([rich-messages.md](rich-messages.md)).

Signal's `send --no-urgent` is not the same thing and is not offered: it only leaves out the push that wakes the
recipient's phone, so the message arrives late and still notifies when their app next connects
([research/signal-gaps.md](research/signal-gaps.md)).

## Disappearing messages

On Signal and WhatsApp the same menu has **Disappearing messages**, with the chat's timer at its end ("Off", "1 week").
It opens the network's own timers under it; a pick changes the chat's timer for everyone in it, as the About panel
does ([group-settings.md](group-settings.md), "In the message box"). While a timer is on, the line above the box ends in
it ("· 1w"), and each message that will disappear shows its timer after its time.

## Send later, repeating and conditional sends

**Send later / auto…** in the same menu, on every network, needs nothing from an adapter: the hub sends it.

Opening **Send later / auto…** reveals an inline **Composer Field Stack** shelf (`ScheduleShelf` in `SendLists.tsx`) directly above the composer box, styled with the same hairline rows and faint left labels as the mail composer (`.mc-field`), zero pill badges, and universal drag-and-click pickers (`<Picker>`, `<TimePicker>`, `<DateTimePicker>`, `<Segmented>` from `packages/web/src/ui/kit/`, `UI_DESIGN_PRINCIPLES.md`). It grows progressively only as needed:

- **Tier 0 (1-line micro-rail)**: quick one-shot times (`1h`, `09:00`, `13:00`, `Mon 9:00`, custom time) plus compact labeled toggles for **Repeat**, **Auto** (event trigger), **Until** (stop rules), **Guard** (conditions/safety), and **Expand** (`When / If / Until`). While the shelf is open, pressing `Enter` or clicking the composer's action button schedules/arms the message instead of sending it immediately.
- **Tier 1 (`.mc-field` hairline rows)**: toggling any section adds or collapses that row above the composer (Repeat cadence, Trigger event, Guards, or composable `Until` endings, showing active counts on collapsed toggles).
- **Tier 2 (`When / If / Until`)**: expanding shows all three automation sections together under a single mode selector.

The protocol generalizes one-shot Send later into four orthogonal parts (`ScheduleBody`, `packages/protocol/src/schedule.ts`):

- **Once** (classic Send later): pick in an hour, the next 9:00 or 13:00, Monday 9:00, or any time from a minute to a
  year ahead. What the composer holds goes, files too (uploaded first, then kept by the hub until it sends or a
  repeating schedule finishes: `uploads.ts held`), with its reply, silent and ping choices. The composer empties as
  after a send.
- **Repeat** (`repeat`): calendar cadences (`daily`, `weekdays`, `weekly` on chosen days, `monthly` on day 1–31 clamped
  to shorter months' last day) at a local wall-clock time in your IANA time zone (DST-safe), or fixed intervals
  (`interval`, at least 5 minutes). Optionally stops after `maxSends` runs or at `until`. Repeating sends keep their
  uploads until finished or cancelled, use per-occurrence `clientId`s (`<id>@<n>`), and **never burst-fire missed
  slots** after downtime or offline gaps: a missed slot is skipped with a note and the schedule advances to the next
  future slot.
- **Auto / event triggers** (`trigger`):
  - **When they message** (`kind: 'message'`): auto-reply on live incoming messages in that chat, with optional
    case-insensitive text or safe regex filter (`match`, `matchMode`), optional direct reply (`replyToTrigger`), optional
    repeat (`repeat: { unit: 'each' }`) with a cooldown (default 1 hour, floor 1 minute), and optional expiry. Always
    ignores your own messages and bots. Only the first live arrival can trigger a reply. History, late mentions,
    moves, edits, delivery receipts, feedback and copies from another account never trigger one.
  - **When online** (`kind: 'online'`): fires when the target person/identity comes `online` in `PresenceNow` (offered
    only on networks with presence — Discord, Matrix, Telegram, Zulip — or a DM whose merged person has one).
  - **When chat goes quiet** (`kind: 'quiet'`): fires once no messages have arrived in the chat for `quietMs`.
- **Composable repeat endings (`stopOn[]`)**: any rule can attach one or more live ending conditions (first match stops
  the rule and records why it stopped):
  - **Reply** (`reply`): stop when anyone else sends a message in the chat.
  - **I message** (`selfMessage`): stop when you send a message in the chat yourself.
  - **Keyword / regex** (`keyword`): stop when a message in the chat matches text or a safe regex (`from: 'other' | 'any' | 'me'`).
  - **Reaction** (`reaction`): stop when a matching reaction (e.g. `✅` or any emoji) is added to your last scheduled
    message (`on: 'lastSent'`) or any message in the chat (`on: 'any'`). Hooked via `store.onReactionAdded`.
  - **Presence** (`presence`): stop when the target person/identity goes `online` or `offline`.
  - **Calendar event** (`calendar`): stop when a named calendar event starts or ends (`eventAt`, `edge: 'start' | 'end'`).
- **Conditions & safety** (`conditions`, `onMiss`, `confirm`, `expiresAt`):
  - Guards checked before sending: **only if nobody replies first** (`noReply`), **only if I haven't messaged here**
    (`noSelfMessage`), **only if quiet for N** (`quiet`), **only when they're online** (`online`), and **only during
    local hours** (`window`, supporting overnight spans).
    Reply, self-message and keyword checks include all stored messages dated after the rule was armed, even
    history learned late. They exclude the rule's own last send. A matching stop takes precedence over a new
    automatic reply, including between timer checks.
  - `onMiss`: `stop` (default for `noReply`/`noSelfMessage` — stops immediately as soon as a reply lands, e.g. "nudge
    every 2 days until they reply"), `skip` (skip that occurrence of a repeat and advance), or `defer` (keep waiting up
    to `expiresAt` or the late window).
  - **Ask me before sending** (`confirm: true`): when the trigger and conditions fire, the rule moves to `held` and
    notifies your devices (`onSendHeld`) instead of sending automatically, waiting for your manual Send now or Cancel.
- It waits in `send_later`. The hub checks due and expiring rules every 10 seconds. Live messages, reactions
  and presence updates wake the scheduler directly. Each occurrence uses the ordinary send (`sendNow`) with
  all its refusals and its own `clientId`.
- **Retrying split files.** Before each network call, the hub marks the batch in flight in `send_later_progress`.
  Each success saves the next batch number and the first message ID returned. If the network refuses a later
  batch, **Send now** continues with the remaining files, even after a restart. You can also cancel. Editing a
  partially delivered message would change text that already went out, so the hub refuses the edit. Finishing
  an occurrence clears its progress as the sent count advances. The next occurrence starts with its first file.
- In the transaction that stores a new live message, the hub records its ID and arrival time for each waiting
  rule with a trigger, condition or stop in `send_later_arrival`. After commit, the scheduler consumes each pair
  once in arrival order within each conversation. Edits, moves and deletions withdraw pending arrivals, as does
  pausing, rearming or changing the timing of a rule. Every timer check also picks up arrivals left pending
  by a failed flush. After a restart, the hub checks stops and asks for confirmation before sending a reply
  to a message pending in the database or carried over from shutdown.
- Until a send starts, you can cancel, pause or edit it, even while an earlier network call is pending.
  The hub loads each schedule again when its turn comes and checks the current rules and time. Automatic
  sends and **Send now** must both mark the occurrence as sending before calling the network. While it
  is sending, edits, cancellation and a second **Send now** return 409.
- **Its account not connected**: it stays waiting and says so ("Waiting for Discord · main to connect"), and goes once
  the account is back. A schedule keeps the account chosen when you created it. If that account has left the
  conversation at dispatch, the send fails. Create a new schedule to send from a different account.
- **Never more than half an hour late without asking** (`SEND_LATER_LATE_MS`): past that a one-shot is **held**, and
  goes only when you say Send now (or you cancel it).
- **Lost answer.** If the hub restarts during a network call or cannot tell whether the account sent a batch,
  the schedule fails and the hub blocks retries and edits. Check the chat, cancel the schedule, then create a new
  one for anything still needed. A restart between confirmed batches allows **Send now** to finish the rest.
- **Refused before any batch went out** (a message request, the network said no): **failed**, with the reason.
  Edit it, Resume/Retry, Send now, or Cancel.
- A line above the box says what waits in this chat (red when one is held or failed). **View** (or **Scheduled &
  auto-sends** in the Send menu or **Settings → Sending**) opens the list: underlined tabs for this chat or everywhere,
  2px left status bars, plain `·`-separated metadata (no pills), and Pause/Resume, Edit, Send now, and Cancel/Dismiss.
  Sent one-shots stay ten minutes; finished/auto-stopped repeating or conditional sends stay 24 hours so you can see why
  they stopped. The list follows the hub's `scheduled` events.
- **Discord's own scheduled messages** (capability `nativeScheduled`) are read into the same list when it is opened, as
  "Scheduled on Discord: it sends it, even with the hub down", and can be cancelled. Only where Discord's client offers
  them to the account: its experiment `2026-08-scheduled-messages` decides, read through the client's own gate
  function; with it off, nothing is asked. The list is the request its Scheduled list makes
  (`GET /users/@me/scheduled-messages`), cancel its own cancel action. Making one natively is not built: the hub's Send
  later covers it, on every network.

Routes: `GET /api/scheduled` (`?network=1` adds the networks' own), `POST /api/scheduled` (`ScheduleBody`: a chat and
route, or a conversation and account; `dueAt`, optional `trigger`, `repeat`, `conditions`, `stopOn`, `onMiss`, `confirm`,
`expiresAt`), `PATCH /api/scheduled/:id` (`ScheduleEditBody`, including `paused` and `stopOn`), `POST /api/scheduled/:id/send`,
`DELETE /api/scheduled/:id`.

## Saved on Discord, and reminders

Discord's saved messages ("bookmarks") and **Remind Me** (capability `savedMessages`). The message menu has **Save
Message** (or **Remove From Saved**), **Remind Me** (in 30 minutes, 1 hour, 3 hours, tomorrow, next week, or a picked
time) and **Saved Messages**, the list: reminders first (overdue ones marked), then saved messages newest first, each
with Open and Remove, and More while Discord has more.

- Through the client's own modules: its save and remove functions (where its menu's Save and Remind me end), its Saved
  list's fetch when the list is opened, and its `SavedMessagesStore`. What it loads by itself on connecting
  (`SAVED_MESSAGES_UPDATE`: the reminders whole, the rest only by id) and what the gateway says
  (`SAVED_MESSAGE_CREATE/DELETE`) come through as `saved` and `unsaved` events. Discord's limits are its own: 50
  reminders, 500 saved.
- **A reminder that comes due** notifies here like an alert ("Reminder: Ann", the message's text), held quiet in quiet
  hours: the client's own timer says `MESSAGE_REMINDER_DUE`, the adapter says `reminderDue`. One that came due while the
  account was away is not notified late; it shows as overdue in the list.
- The hub keeps what it last heard (`saved_message`), so the menu knows Save from Remove without asking Discord.
- **Not mapped onto the hub's own marks.** A saved message is not "Reply needed" ([inbox.md](inbox.md), "Marks"), a
  reminder is not a Later of the app's own, and "kept messages" are history kept when deleted
  ([history.md](history.md)): none of them means what Discord's save means, so each side keeps its own and nothing here
  changes the other.

## Remove Embeds, Report

Before sending, use **Hide** on the [draft preview](messages.md#link-previews-you-send). **Show** restores it.
With the preview hidden, Signal omits the card.
On accounts that support removal, Discord suppresses all embeds after sending and Telegram edits the preview
out. Where the sender has no control over previews, **Hide** affects the draft only.

Taking the link previews off a message, where the network lets you (capability `suppressEmbeds`,
`POST /api/messages/:id/remove-previews`). The hub's copy keeps none once the network said yes: it drops them from
the stored message itself, since an edit can come back with no extra at all and would leave them (`dropPreviews`).

Hover over an expanded preview or use Tab to reveal the trash button on its right. Click it or press Enter to
remove **all previews on that message** for everyone. The text and links stay. The fold handle on the left only
collapses the preview for you. On touch screens, hold the message and choose **More** to find the same removal action.

- **Remove Embeds** on your own Discord message with link previews: the patch the client's own button sends (`flags`
  with `SUPPRESS_EMBEDS` added to the flags the message has; a message the client has not loaded is read first, as
  jumping to it does). The message comes again without its previews. There is no way back, as in Discord. A moderator
  can do the same to someone else's ([moderation.md](moderation.md)).
- **Remove Link Preview** on your own Signal or Telegram message with one. Neither network has a way to take a preview
  off on its own: their apps do it by editing the message and closing the preview, so this does that, after a confirm
  that says it will show as edited. Signal: `send --edit-timestamp` with the same words (the hub sends them along as
  the command's `body`; signal-cli keeps no copy) and the same quote, and no preview. Telegram: `messages.editMessage`
  with the message's own text and entities and `no_webpage`. Only while the message can still be edited, as their
  apps allow (`previewsRemovable` in the protocol): Signal 24 hours (Note to Self always), Telegram 48 (Saved
  Messages and a channel's posts always). Signal's apps offer no edit after that, so the adapter refuses one too.
- Matrix and WhatsApp: not offered. A Matrix room's previews are made by each reader's own app from the link, so there
  is nothing on the message to take off; WhatsApp's adapter reads no previews.

The demo world has a message with previews of each kind (libdither's #general, yours and Lev's; yours to Alice on
Signal), and `bun scripts/manual/verify-previews.ts <demo hub> [screenshot dir]` clicks through all three in headless
Chromium. Not run against a live account.
- **Report on Discord** on someone else's Discord message opens it in Discord's own app, where reporting is done. No
  report request is made from here.

## Search and the emoji picker

- The reaction picker's custom emoji come in each server's own order of most used, from the client's `TopEmojiStore`
  (persisted; its emoji picker fetches it, never this). No request.
- **DMs-wide search** in one request (Discord's `SEARCH_TABS_DMS`) and **search tabs**: not built. The client's code
  that sends it is in a chunk not among those read, so its request body is unknown, and sending a guessed one is not a
  click. The hub's network search keeps asking each DM on its own ([indexing.md](indexing.md)).
- Smart search, synced recent searches: not built (gated, server-side; dither keeps its own).

## Ticks and held sends

Every send goes through the hub's queue for its chat ([sync.md](sync.md#the-send-queue)), and shows how far it got
under the chat's last message: a clock while only this device has it, one tick once the hub has it, two once the
network named the message, then the message's own receipts.

A send is **held** when anything came into its chat after what you could see as you pressed Send (someone else's
message, or your own from another device or app): "N new messages came in since you wrote this", with those messages
marked, and **Send**, **Edit** and **Cancel**. For a text-only send, Edit cancels it and puts the text back in
the box. For a [file send](uploads.md#a-send-the-hub-holds), Edit pauses delivery while the files keep uploading
and opens the caption in place. The sends behind it in the chat wait with it. A reply from a notification is held the same way when more
came after the message it answers, and the notification says "Reply waiting".

**Settings → Sending**: how long a held send counts down before it goes by itself, from 0 to 120 seconds, default 10
(kept on the hub, the same on every device). It counts only while one of your devices shows the chat; with nobody
looking it waits, and you are told. 0: no countdown, it always waits for you. Send later keeps its own hold (above),
and does not go through the queue yet.

## Not built

- **Channel summaries** (Discord's topic summaries of busy channels): they come only when a channel is opened in
  Discord's own UI, behind a per-server gate; the adapter does not open channels, so nothing would arrive.
- **Discord's AI features** (translate, summarize a thread, fix grammar, titles): gated and server-side.
