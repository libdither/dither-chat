# Shown in the network's own app

Some accounts run the network's own app: Discord's web client in a sandboxed browser, Signal Desktop beside signal-cli.
The account's **live view** is that app's screen, drawn on the page with clicks and keys sent back
([accounts.md](accounts.md)). Two things use it beyond signing in:

- **Show in Discord** (or Signal, or whichever app it is): open a conversation, or one message in it, in the account's
  own app and look at it there. It is for checking the hub: when a message looks wrong here (missing, out of order,
  drawn oddly), the network's own app beside it says whose mistake it is.
- **Apps inside a client** (Discord's Activities: a game, a shared player): the hub lists which run where, joins one in
  the account's app, and the page shows only the app's part of that screen.

Code: protocol `surface.ts`; hub `surfaces.ts`; page `surfaces.ts`, `ui/Surface.tsx`, `ui/ActivityStrip.tsx`. The
account's side is in dither-accounts (its docs/chat.md, "Shown in the client, and apps inside it").

## Show in the app

A message's menu and a conversation's menu have **Show in Discord** beside the Copy ID entries, where an account of
that conversation says it can (`reveal` among its capabilities) and has a live view. The page asks the hub
(`POST /api/conversations/<id>/reveal { accountId?, messageId?, confirm? }`), the hub tells that account's adapter
(`reveal { conversation, message? }`, by the network's own ids), and the page opens the account's live view on it.
With a message, the conversation is the message's own, so a message shown from a thread or a search opens where it is.

- **It marks nothing read.** An adapter shows it without telling the network anything: on Discord the channel's acks
  are held while the client is there. Where that could not be done the reply carries a `note`, shown as a notice.
- **Asked first where showing does more.** A network whose app tells the others you have seen their messages as soon
  as the chat is open answers `{ confirm: "<what it does besides>" }` and shows nothing. The page asks with that
  sentence, and only a yes sends it again with `confirm: true`.
- **Only where it is built.** No capability, no entry: an account that runs no app of the network's (Matrix, WhatsApp,
  Telegram, mail) has none. A refusal from the client (it has not loaded that channel, say) comes back as 409 with the
  reason, shown as a notice, and is not reported as a hub error.

## Activities

An **activity** is an app the network's client runs inside itself, in a frame from the app's own origin, with the
client as its host. dither-chat does not run that app. The account's client runs it, in the account's sandbox, and
the page shows its picture: that way an app only ever sees the client it was written for, and nothing of a third
party's runs on your device with your account's session.

- **What runs where.** An adapter with `activities` says, per conversation, every app running there
  (`activities { channels: [{ conversation, activities: [{ app, name?, icon?, participants }] }], whole? }`): each
  changed conversation with all of its apps, and `whole` with every conversation it knows, after it connects, so an
  app that ended while nothing listened is dropped. The hub keeps them per account as last heard (`activity_now`) and
  shows those of accounts that are online and enabled: an account that goes offline hides its rows, and they are right
  again when it comes back and says the whole list.
- **Who is in one** is where someone was at a moment, like who is in a voice channel: kept only with the adversarial
  `voice` setting on ([history.md](history.md)), and erased with it.
- **Under the conversation's header** a strip lists the apps running there, each with **Join** where an account of
  yours can. Joined, it is **Open** and **Leave**.
- **Joining** (`POST /api/conversations/<id>/activities/<app>/join { accountId? }`) is the client's own join, in the
  conversation's channel. Nothing is ever started from here: an app is started in the live view, by hand. An app in a
  voice channel is refused unless the client is already in that call ("Join the call there first"), because joining
  would connect the account to voice, and a call is yours to join from your device ([calls.md](calls.md)).
- **Where it is drawn.** The adapter says which app its client is in and where on its screen it draws it
  (`activitySurface { conversation, app, name?, rect?, screen?, covered? }`, null once it is in none); the hub keeps the
  last per account (`activity_surface`) and tells the page. A rect is kept only with its screen and inside it.
- **The app window.** The page connects to the account's live view and shows that rectangle of it, as large as fits and
  never stretched: the whole screen is drawn at the scale that fits the rectangle, moved so that only the rectangle
  shows, and clipped (`cropLayout`). The viewer scales its picture to the element it is given, so a click lands on the
  same point of the screen as in the whole view. The window follows the rectangle when the client draws the app
  elsewhere, and closes, saying so, when the app ends or the client leaves it. **Whole Screen** opens the account's
  live view as it is; closing the window leaves you in the app.
- **Covered.** A client can put something of its own over the app: Discord asks "… wants to access your Discord
  account" the first time an account opens an app, in a dialog larger than the app's panel. The adapter says
  `covered`, and the window shows the whole screen with a line saying the client is asking something, in the same
  connection, until it is answered there. Allowing an app is yours to press.
- **On a computer only.** The app is a desktop client's window, drawn for a pointer and a keyboard, so a phone has no
  strip and no app window; an app's surface opened there shows the client's whole screen, as the live view always did.
  Show in the app works on a phone too.

`GET /api/surfaces` gives every conversation with an app running and every app a client of yours is in; the page asks
it after each bootstrap, and the `activities` page event carries what changed. They are signals of their own on the
page: an app starting somewhere draws its strip and nothing else again. `POST /api/accounts/<id>/activity/leave`
leaves.

## The demo

The demo world's Discord and Signal accounts have a stand-in for the network's app (`demosurface.ts`): a screen that
speaks enough of the VNC protocol for the page's viewer, on a socket in the account's folder, drawing what it was told
to show (the conversation's name, a marked row for a picked message) and, for an app, a board of squares that a press
turns over. It keeps every press and key it was sent. One app runs in a text channel and asks first, in a dialog with
an Allow button, the first time an account opens it; one runs in a voice channel. The demo Signal account asks before
showing a chat, as a network that sends read receipts would.

Scripts reach it through the account's actions (`POST /api/accounts/<id>/action`): `surfaceLog` (what the screen
shows and was sent), `activityMove { rect }`, `activityCover { covered }`, `activityStart` and `activityEnd`.

## Testing

- `packages/hub/test/surfaces.test.ts`: what the hub keeps and says, the rules above, and the routes.
- `packages/hub/test/demosurface.test.ts`: the stand-in's screen with a small VNC viewer, and its account's side.
- `packages/web/test/versions.test.ts`: the `activities` event is no change to the lists (syncmodel.ts `NOT_DB`), so
  an app starting draws its strip and no row again.
- `scripts/verify-surfaces.ts`, in CI's `boot` job: the built page in headless Chromium against a demo hub of its own.
  Show in Discord for a message and a channel, with the picked message found in the picture; an app listed as it
  starts and gone as it ends; Join, the crop's geometry,
  and presses through it landing on the square that was clicked, at two window sizes and after the app moves; the
  client's dialog answered through the page; Whole Screen, Open, Leave; an app ending under its window; a voice
  channel's app refused; no entry on Matrix; Signal's question answered no and yes; and a phone.
