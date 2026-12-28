# dither-chat on a phone

The phone and desktop layouts share the same Preact components. The phone layout uses a coarse primary
pointer with no hover and a viewport up to 960 CSS pixels wide. This keeps the phone controls in landscape
and the [desktop controls](desktop.md#panel-widths) in a narrow mouse window. On a wider touch screen
there is room for both panes, with larger targets and touch keyboard behavior.

[`layoutMedia.ts`](../packages/web/src/layoutMedia.ts) defines the queries once. [`phone.ts`](../packages/web/src/phone.ts)
tracks changes to them, and Vite expands `@media (--phone)` and its inverse `@media (--desktop)` in every
stylesheet. Use these for navigation and controls. Use a container query on `center` or `list` to fit the
available space inside a pane, including after someone drags its edge.

![Home: the rail, the list and the tab bar](screenshots/36-phone-home.png)

## How it is laid out

Discord's app is the model. The rail (Inbox, People, then your servers, spaces and folders) and the
list beside it sit underneath. The page you open, a conversation, a profile, an account, is a card that
slides in over them. The tab bar sits under the card too. It keeps its space at the bottom of the lists throughout
a swipe, even when dismissing the chat keyboard. Its buttons become available when the lists open.

| Tab | What it is |
|---|---|
| Home | The rail and the list you were last on |
| For you | Single messages from channels and big groups, one per burst, ranked ([foryou.md](foryou.md)); How it sorts; the inbox's menu (Mark Everything As Read). No badge |
| Search | Search with every filter; a search for a name also lists matching people, communities and channels |
| You | Settings, with your accounts first and Add account |

An answerable incoming call opens full screen with large bottom Decline and Answer buttons. Answering or joining a call
opens the [Main Call Page](calls.md#the-main-call-page) with big circular controls above a bottom End / Leave button.
Pressing Back minimizes the call into the slim [call bar](calls.md#the-call-bar) above the lists, chats and docked video
(never carrying Leave, so browsing stays safe); tapping the bar returns to the Main Call Page.

The card and the panels are moved by `src/ui/Pager.ts`; `src/gesture.ts` holds the arithmetic (axis lock,
release velocity, when a swipe commits, rubber banding, a settle that starts at the finger's speed) and is unit
tested. A swipe that commits starts the card settling first and changes the route a frame later, so the render the
new route brings never holds the card still at the moment it is let go; a card caught while still settling is
picked up where it is on screen. `src/phone.ts` has the layers the
back button closes, the keyboard handling and the sheet drag.

## Gestures

| Gesture | Where | What it does |
|---|---|---|
| Swipe right | Any page, from the edge or anywhere | Back to the page's own list (below), never to whatever was open before it. The page follows the finger and settles beside the list with its edge showing, as in Discord. Not on the people graph, where a finger moves the graph: its back button (or the phone's) goes back |
| Swipe left from the edge, or tap it | A page left peeking beside the list | Brings it back. A left swipe on the list beside it brings it back too, except on an inbox row that can be marked, which takes the swipe (next line) |
| Swipe an inbox row left | Inbox | Its reply mark: "No reply needed" on a row with ↩, "Reply needed" on any other, shown under the row as it slides; Undo on the toast ([inbox.md](inbox.md) "Marks"). A tick when it crosses the line |
| Swipe left | A page with details (conversation, person) | The details panel: source, accounts, notifications, members, threads |
| Swipe right, tap the page, or back | The details panel | Closes it |
| Swipe a message left | Conversation | Reply to it. A tick when it crosses the line |
| Long-press | A message | Quick reactions and an icon grid. More shows the remaining actions and message details |
| Tap Select text | A message’s action sheet | Tap the first and last words or adjust the selection handles, then tap Copy selection |
| Long-press | A reaction | The message's reactions in its history, a page of its own, with All history a tap away ([history.md](history.md) "A message's history") |
| Tap | The underlined words an edit put in | The message's edits in its history, the same page |
| Long-press, or hold and drag | A rail entry, a row, a card in All communities | The arrange sheet; or drag to reorder and make folders |
| Drag down | A sheet's grabber or header; anywhere in it once scrolled to its top | Dismisses it. A short drag springs back |
| Pull down | The top of a list or For you | Reloads everything from the hub, or reconnects; on For you, takes a fresh snapshot too |
| Pinch, double-tap, drag | An image | Zoom and pan, up to 5x, or to twice the picture's own pixels where that is further. A double tap on a long screenshot or a panorama fills the screen's width (or height). Zoomed, it pans past its edges by up to 40% of the screen (its top comes out from under the bar), and a flick glides on and slows. A touchpad is followed directly, never animated: its pinch zooms by the fingers' own scale about the point between them, and two fingers moving pan a zoomed picture. Only a mouse wheel's notches are eased |
| Swipe sideways, swipe down | An image | Next or previous image of the message; close |
| Flick sideways or up | A toast | Dismisses it |

Every motion is a transform that follows the finger, and the release decides by distance and by speed: a
quick flick commits, a slow short drag springs back, and the rest of the way takes as long as the finger's
speed implies. With `prefers-reduced-motion` the panels and sheets still follow the finger, but settle at once
and open without animating. `navigator.vibrate` ticks on a long-press, on a reply swipe crossing its line and
on a pull crossing its line, and nowhere else.

**Back.** Every sheet, menu, dialog, viewer and the details panel is a layer with a history entry of its own,
so Android's back button (or `history.back()`) closes the top one before it leaves the page. Navigating from
inside one takes over its entry instead of stacking a new one. A sheet closed that way slides away for 200 ms first;
one already taken away by then (an item picked, which closes it and then goes somewhere) closes nothing more, so a
sheet opened right after a pick stays open. The palette ([palette.md](palette.md)) is one layer
whose entry is made again while pages are left, so back takes one page off at a time and closes it at its bottom
page. Installed iOS apps have no back gesture of their own; the swipe right is it.

Leaving a page, as in Discord, shows the list it belongs to: a channel's server, the inbox for a conversation
opened there (a notification opens one there too) and for Requests, People for a person, Mail's list for a
thread, and for a conversation opened from search the list it lives in. The swipe, the page's back button and the phone's back
button all do this. A list's page keeps its list right under it in history: opening one from anywhere else (a
search hit, a link, a notification, another server's channel) writes the list's entry and then the page's, and
the entry the app opened on gets the same. So the phone's back from the page shows the list with the page
peeking, and back once more goes to whatever was open before. Where the entry before a page is not its list
(history from a wider window), the swipe puts the list in the page's place. A profile, a place's About page, a
search in one conversation, an account page and All communities open on top of the page you were on, as
Discord opens a profile or a search over the channel: back closes them onto that page, or goes to their list
when they were opened directly (that list is written under them then, so the phone's back button never leaves the
app from a page). Two pages stack on the page they were opened from the same way (`stacksOn`): a post's thread, from
anywhere (another post, the feed, a profile, search results), as X goes back from a reply to its post; and a thread or
forum post opened from the channel it was started in, as Discord does. Opened directly, they are their list's pages.
`src/pages.ts` decides all of this and is unit tested; `test/navigation.test.ts` runs a model of the history over
every pair of routes and chains of three, and checks that the three ways back agree, that back from a page never
leaves the app, that a stacked page goes back to exactly its page, and that pressing Back again and again reaches a
list. A new kind of route goes in its ROUTES.

**Keyboard.** The viewport asks Chromium to resize the layout for the keyboard
(`interactive-widget=resizes-content`). Where only the visual viewport shrinks (iOS Safari), the app is
sized and moved to it while a field has focus, so the composer sits just above the keyboard. In the Android app the
page keeps the keyboard's room itself ([android.md](android.md), "Keyboard"): the app reports the keyboard's height on
every frame of its slide, and phone.ts sizes the app to what is left (`--app-h`), so the box rides up on the keyboard
instead of jumping once it is up. The height reported is where the keyboard will be when the page has drawn it
([android.md](android.md)). A field the keyboard then covers is scrolled into sight, as the browser does when it
resizes. The keyboard's height is remembered per orientation (`dither-chat:keyboard-height`) for the panel that takes
its place (`keyboardroom.ts`). Nothing is left between the box and the keyboard or that panel: the closed box's space
at the bottom, safe area included, counts as part of the room they take (`--kb-room`), so the box starts moving only once
the keyboard is past it. Fields are 16px
so iOS does not zoom into them. Safe-area insets keep the notch and the home indicator clear. A keyboard opened
from a list or a full-screen tab hides the tab bar. A chat keyboard resizes just the page in the card. The card
itself still reaches the bottom of the screen, its border standing in for the keyboard's room, so a keyboard that leaves
before the page has caught up uncovers the chat's own colour and never the list behind it. A browser gives its height
back a moment after its keyboard goes: a panel opened in its place counts the two as one room until then, and waits
below the page's end. While either slides, each frame sets the new size on the few elements that move and not on the
root, whose properties every message and emoji inherits: those are set once, as it settles.

In an open chat, Android can send the keyboard's timing and height samples when the slide starts. The page lays the
chat out at full height once. The compositor then moves the history, typing indicator and message box together while
the header stays fixed (`keyboardride.ts`). If the first report arrives late, the animation starts at the keyboard's
current position. The page restores the usual layout when the slide ends.

The page still handles each frame separately with older apps and WebViews, with a panel or sheet open, or with reduced
motion enabled. It also does this if the box would overlap the header or if expanding the history to full height
would shift the oldest messages out of place.

On a touch keyboard Enter makes a new line (there is no Shift+Enter) and the send button sends, leaving the
keyboard up for the next message. Tapping it keeps focus in the box. Ctrl+Enter also sends.

**The keyboard and sheets.** On a phone the focus is the keyboard, so a sheet that takes the focus and gives it back
sends the keyboard down and up. `sheetfocus.ts` decides who has it (`Sheet`'s `keepKeyboard`):

- **Quick actions** (a message's long press, and the other menus) go over the keyboard while it is up and there is room
  (320px above it; a phone on its side has less). The draft keeps the focus and its selection, and nothing moves on a pick
  or a cancel. The sheet is then not modal: Tab or an arrow key goes into it and makes it so, and typing on closes it.
- **Any other sheet**, and quick actions with the keyboard down, takes the focus. As it closes it goes back to where it
  was, except to a field whose keyboard was down, or was put away by Back since: that would bring the keyboard up unasked.
- **From one sheet to the next** (More reactions) the focus goes straight over, and at the end back to where the first
  sheet found it.
- A sheet stands on whatever the keyboard covers of the page (`--kb-cover`), so the last result of a search scrolls into
  sight. While searching, a tall one takes all the height there is.
- **Back, then Emoji or +**: Back leaves the box focused with its keyboard down. Opening the panel takes that focus away,
  or the tap would bring the keyboard back over it.

**The message box** grows with the text, as Discord's does, up to about five lines on a phone and never more than
40% of what is visible above the keyboard; past that it scrolls inside. It shrinks as text is deleted and is one
line again after a send. The desktop keeps its ten lines (220px), also held to 40% of a short window. The cap is CSS
(`max-height` against `100dvh`, which the keyboard resizes, or phone.ts's `--app-h` on iOS), so the keyboard opening
or the window changing needs no measuring. When typing continues past a wrap, the box checks for overflow
after paint and grows only when another line is needed. Deleting or replacing text lets it shrink again
(`ui/grow.ts`).

Before, the box was measured to its text and held at a fixed 220px, about nine lines at a phone's 16px. With the
keyboard up that was half of what was visible, so a long message, a pasted one or a long draft restored from Catch
up or a reload pushed the timeline to nothing; with files or a reply above it on a small phone the send button went
under the keyboard. It happened only with long text and the keyboard up, hence "sometimes".

## Parity: everything the desktop does, on a 390x844 touch screen

"Before" is the phone layout as it was before this work: five tabs (Inbox, People, Groups, Spaces, More),
no rail, hover actions hidden, a long-press sheet with reactions, reply, copy, edit and delete.

| Desktop capability | How on a desktop | Before, on a phone | Now, on a phone |
|---|---|---|---|
| Inbox: one ranked list of DMs, groups, rooms outside a space and notes ([inbox.md](inbox.md)) | Sidebar | Inbox tab | Home, Inbox in the rail |
| For you: single messages from channels and big groups, ranked ([foryou.md](foryou.md)) | Center pane with nothing open | **Unreachable**: the inbox tab showed the list | For you tab |
| How it sorts: Alerts, Conversations, List and Below the list, each line with its two marks, and the counts | For you's header, the inbox button's menu, Settings | **Unreachable** | For you's header, Settings |
| Mark all read, everywhere | The inbox button's menu, For you's menu | **Unreachable** | For you's menu; per place in its arrange sheet |
| People, merged DM timeline, one network's chat | Rail, sidebar, header chips | People tab; chips wrapped | Rail; the chips scroll sideways, and the details panel lists each chat |
| Group chats (now in the inbox), spaces with channel trees and threads, folders | Rail and sidebar | Groups and Spaces tabs, no rail | The inbox, and the rail and its list, as in Discord |
| Open a folder in the rail; open it as a list | Click; arrange menu | Spaces tab | Tap in the rail; arrange sheet |
| Arrange: drag to reorder, folders, pin, hide, move up/down, rename, delete folder, add a group to the sidebar | Drag; right-click menu | Hold and drag; popup menu sized for a mouse | Hold and drag; the menu is a bottom sheet |
| All communities: seven orderings, network filter, hidden places, manual order by drag | Rail grid button | Spaces tab | Rail grid button; chip rows scroll sideways |
| Categories: edit the questions, per-place yes/no/auto | Dialogs | Centered dialogs | Bottom sheets |
| Per-place notification rule, whole server | Header menu | Small dropdown | Bottom sheet |
| Per-place overrides list, clear one | Settings | More tab | You tab |
| Conversation header: where it is, via which account, search in it, profile, details; a direct conversation says where your message goes (the network, your account), and someone reached by several routes adds a pill (`+7 ▾`, `only this ✕`) that opens the list of their chats (docs/chats.md) | Header | Wrapped to four lines | One line that fades; "via" is in the details panel; Profile in the details panel; the list of chats stays, unfaded |
| Details panel: source, accounts, native id, open in the network's app, notification rule, members, threads | Toggle in the header | Full-screen overlay | Swipe left, or the header button; a panel with the page peeking |
| Person details: identities, split, merge, always alert, chats | Details panel | Full-screen overlay | Panel |
| Profile and the merge flow | Avatar, member or mention | Reachable | Reachable; swipe back |
| New message (start a DM), send-as account, join, add, scan, add people to a group | Plus in the Inbox and People headers, Ctrl+K's "New…"; the palette's New page ([palette.md](palette.md)) | Centered dialog | Plus in the headers; the palette as a bottom sheet, each page a step the back button undoes; the keyboard only on New itself |
| Make a group (pick people across your accounts, where, a name) | New group in the palette's New and Ctrl+K ([group-settings.md](group-settings.md), "Making a group") | **Unreachable** | The palette's New group pages as a bottom sheet; a back arrow and the whole title in place of the crumbs; the keyboard only on the name |
| Quick switcher | Ctrl+K, the title bar's button | **Keyboard only** | Search tab: searching a name lists people, communities and channels to jump to; the palette's root is the crumb before New |
| Search with filters, scope to one conversation, jump to a message | Sidebar box, header button | Reachable | Search tab; searching a conversation is a page with a way back to it |
| Hover bar on a message: four reactions, picker, edit, delete, reply | Hover | Long-press: reactions, reply, copy, edit, delete | Long-press: also the author's profile, the thread, the message it replies to |
| Exact time of a grouped message | Hover | **Hidden** | More → sheet header |
| Which account a message came through, its encryption warning, the author's handle | Tooltips | **Hidden** | More → sheet header and profile |
| Which tier a message landed in and why, and the two marks | Hover arrows and **More → Notification** | **Invisible pill** for silent and digest | More shows the reasons and both marks |
| Link or file in a message | Right-click a link for its expanded address and message commands, or a file for file commands and Message actions | Long-press for a sheet with all the message commands below the link or file | Long-press a link to expand it, or tap the host in the message sheet. Files keep their Message actions submenu |
| Who reacted | Right-click a pill | View Reactions in the long-press sheet | View Reactions in the long-press sheet |
| A message's history: edits, reactions, pins, receipts | "(edited)", the underlined words, the ticks, a reaction, Message History in its menu: a click or right-click (a reaction: right-click); a popover by what opened it | The same, as a page | The same, as a page; a long-pressed pill opens it on its reactions |
| Reaction picker, skin tone, super reactions, search | Popover | Sheet without drag | Sheet that drags away |
| Reply, edit, cancel either | Hover bar; Escape | Sheet; X | Swipe or sheet; X |
| New line in a message | Shift+Enter | **None**: Enter always sent | Enter |
| Attach files: pick, paste, drop | Button, paste, drop | Button, paste | + for Photos & videos (the system photo picker) or File; a camera in the box; a send screen with the media large and a caption, as in Signal ([uploads.md](uploads.md#on-a-phone)); paste (dropping files is desktop only) |
| Images | Opened a new tab | Left the installed app | Viewer: zoom, pan, page, swipe down; "Open the original" |
| Threads, forums, voice text chat, jump to latest, older history | Click; scroll | Reachable | Reachable; older history loads as you scroll, with a skeleton |
| Accounts: status, add, restart, disable, log, remove | Rail button | **Unreachable** except through a "needs you" row | You tab: accounts first, Add account |
| Account live view with paste, fit or actual size | Account page | Reachable only when it needed you | Reachable; back closes it |
| Signal link code, full screen | Account page | As above | Reachable; back closes it |
| Matrix encryption setup, recovery key, emoji verification | Account page | As above | Reachable. Not in the demo, so checked in the code only |
| The list's level, your rules, notifications while open | Settings | More tab | You tab; the section list on a desktop now scrolls to each section |
| Web Push opt-in, devices | Settings | More tab | You tab |
| Quiet hours | Settings | More tab | You tab; time fields at 16px |
| Keywords (count as about you) | Settings | More tab | You tab |
| Theme, demo accounts, reset demo | Settings | More tab | You tab |
| Any one Settings section (Message history, Adversarial features) without scrolling past the rest | Section list beside Settings | More tab, scrolled | Sections in Settings' header: a sheet of the sections, two taps |
| Adversarial features' warning and its Yes | Dialog | Not there yet | Bottom sheet whose words scroll, Yes pinned at its bottom |
| Toasts, open the conversation from one | Bottom right, standing on the composer under it (`Toasts.tsx`); one about a chat closes when you leave it | Covered the composer | At the top; tap to open, flick to dismiss |
| Unread and mention badges | Rail | None on the tabs | Rail, and the Home tab; You has a dot when an account needs you |
| Collapse sections and categories | Click | Tap, under 44px | Tap, 40-44px |
| Escape closes things | Keyboard; with nothing open, it goes back from the page (desktop.md "Escape and back") | Nothing | Back button, swipes, tap outside |

Also fixed on the way, on every screen size: a message held for the digest had an empty line under its
author (the pill borrowed the digest card's padding), and the settings list on the left did nothing.

**Left as they are.** Folder names and confirmations use the browser's own `prompt` and `confirm`, which
phones show as system dialogs: they work, but are not styled like the rest. Dropping files onto the composer
has no phone equivalent beyond the attach button and paste. The live view of a sandboxed client works on a phone,
but solving a captcha on a phone-sized copy of a desktop browser is fiddly. The old Spaces tab is gone; the
rail does its job, and hidden places are under Hidden in All communities.

## Checked how

**In CI** (against fresh demo hubs in private headless Chromium):

- `bun scripts/verify-layout.ts` checks a draft through desktop resizing, a change to touch at the same width,
  phone rotation and a wider touch screen.

- `bun scripts/verify-keyboard.ts`: the keyboard, the panel in its place and the sheets over it, with a stand-in for the
  Android app's keyboard and for a browser's: the box riding on it, the swap both ways, quick reactions, the full picker
  and its search, and Back at each point. A real keyboard's timing still needs a phone or the emulator.
- `bun scripts/verify-back.ts`: phone back navigation across every route, plus opening and dismissing `Sheet` and `Viewer` layers via Escape and `history.back()`.
- `bun scripts/check-overflow.ts`: verifies no screen scrolls sideways at phone widths, even with long unbroken strings.
- Narrow-viewport passes in feature CI checks (`scripts/verify-offline.ts`, `scripts/verify-mail.ts --html`, `scripts/verify-x-kinds.ts`, `scripts/verify-video.ts`, `scripts/verify-playing.ts`, and `scripts/verify-their-time.ts`) cover their own views at phone width (they do not replace the touch-gesture, pinch-zoom, touch-target, or keyboard-viewport probes below).

**Manual phone probes** (not run in CI; see `scripts/manual/README.md` for current status):

- `bun scripts/manual/verify-phone.ts <demo hub url> [screenshot dir]` drives a private headless Chromium emulating a
  390x844 phone (mobile metrics, touch emulation, a 47px notch and a 34px home indicator) with real touch input
  through `Input.dispatchTouchEvent`:

  ```sh
  bun run web:build
  bun packages/hub/src/main.ts --demo --data "$(mktemp -d)" --port 8470 --host 127.0.0.1 --web packages/web/dist
  bun scripts/manual/verify-phone.ts http://127.0.0.1:8470 docs/screenshots
  ```

  It exercises swiping cards back and forward, opening and closing the details panel by swipe/button/back, swipe to
  reply, long-press sheets, dragging sheets away, walking back through sheets and stacked routes, pinching/double-tapping
  and swiping away the image viewer, shrinking the layout (Android) and visual viewport (iOS) under a focused composer,
  pull to refresh, toast flicks, sideways overflow, and touch-target sizing.
- `bun scripts/manual/verify-composer.ts [--port 8690]` checks the message box's size on a demo hub of its own: typed,
  pasted, deleted, sent, restored from a draft and with files attached, with the keyboard imitated for Android (a
  smaller layout) and iOS (a smaller visual viewport), at 390x844, 360x330 and on a desktop.
- `bun scripts/manual/verify-attach.ts [--port 8700]` drives the + panel, the camera (Chromium's fake cameras) and the
  send screen on a demo hub of its own, and the camera's fallback when it is refused or missing.

**What headless cannot show.** It is Chromium on Linux pretending: not iOS Safari, which handles the
keyboard, the visual viewport, `100%` heights and installed apps in its own way, and was only imitated here by
faking the visual viewport. No real keyboard was opened; its effect was imitated by resizing. Frame rate on a
real phone is unknown: the motion is transforms only and every finger move is one style write, but whether it
holds 60fps on a mid-range phone with a long timeline has not been measured. Haptics, safe areas on real
hardware, the Android back button itself (as opposed to `history.back()`) and Web Push are untested on a
phone. ROADMAP's "Try it on a real phone" still stands.

## Screenshots

From the demo hub, at 390x844:
[home](screenshots/36-phone-home.png),
[conversation](screenshots/37-phone-conversation.png),
[mid swipe back](screenshots/38-phone-swipe-back.png),
[page peeking beside the list](screenshots/39-phone-peek.png),
[details panel](screenshots/40-phone-details.png),
[swipe to reply](screenshots/41-phone-swipe-reply.png),
[message sheet](screenshots/42-phone-message-sheet.png),
[image viewer](screenshots/43-phone-image-viewer.png),
[For you tab](screenshots/44-phone-foryou.png),
[You tab](screenshots/45-phone-you.png),
[account](screenshots/46-phone-account.png),
[a menu as a sheet](screenshots/47-phone-menu-sheet.png),
[arrange sheet](screenshots/48-phone-place-menu.png),
[All communities](screenshots/49-phone-directory.png),
[keyboard up](screenshots/50-phone-keyboard.png),
[search](screenshots/51-phone-search.png),
[profile](screenshots/52-phone-profile.png),
[pull to refresh](screenshots/53-phone-pull-to-refresh.png),
[a dialog as a sheet](screenshots/54-phone-dialog-sheet.png),
[light theme](screenshots/55-phone-light.png).
