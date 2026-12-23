# Right-click menus and forwarding

Every message, conversation, place, person, account, file and link has a right-click menu. The model is
Discord's: its item names, its order, groups with a line between them, destructive items in red at the bottom,
and the IDs last. An item is only here if this app can actually do it, so some of Discord's are missing (listed
below with the reason).

One component draws them all (`packages/web/src/ui/ContextMenu.tsx`); what each menu holds is in
`packages/web/src/ui/menus.tsx`.

## How the menu behaves

- **Desktop**: opens at the pointer, flips or shifts to stay inside the window, and scrolls if it is still too
  tall. Submenus open on hover (after 120 ms, so crossing an item does not open it) or with →, and open to the
  left when there is no room on the right. Arrow keys, Home and End scroll the selected action into view.
- **Message palette**: a row of up to five quick reactions and the full picker (**A**) sit above two rows of
  common actions. The phone adds short captions. On a laptop, point at an icon or use the arrows to read its
  name in the footer. Use **S** to search Unicode and custom emoji, then **Enter** to react.
  - **More** (**M**) shows the remaining actions. On a laptop, **Escape** folds the list again. Shortcuts such
    as Pin **P**, Edit **E**, History **H**, View Reactions **V** and Delete **D** still work with the list folded.
  - **Copy** copies the message. To copy part of it on a phone, tap **Select text**, then the first and last
    words in either order, or adjust the native selection. **Copy selection** copies the highlighted range.
    The read-only view preserves line breaks and code, and masks unrevealed spoilers.
  - **Delete confirmation & force**: clicking Delete or pressing **D** (or **Del**) asks for confirmation inline in the
    palette footer (**Enter** confirms, **Escape** cancels). Pressing **Shift+D** (or **Shift+click**) force-deletes
    immediately without asking.
- **Keyboard**: ↑ ↓ ← → move (wrapping), Home and End, → or Enter opens a submenu, ← or Escape closes only the
  submenu, Escape, Tab, `` ` `` or `` Ctrl+` `` closes the menu. Items that show a letter are picked by that key while
  the menu is open. In a server or folder menu, **1**–**5** jump straight to its top unread or recent channels/items;
  in any open submenu, **1**–**9** pick its first nine selectable entries.
- **Hover shortcuts** (`packages/web/src/hoverkeys.ts`, `ui/HoverKeys.tsx`):
  - **`` ` `` / `` Ctrl+` ``**: hover any message, attachment, link, inbox row, channel, server or folder on the rail
    and press `` Ctrl+` `` (works even while the message box is focused) or bare `` ` `` (when not typing) to open its
    menu right under the pointer, ready for a second keypress (e.g. `` `s `` for emoji search).
  - **1-key Browse mode**: pressing **Escape** in an empty message box (no draft, no attached files, no reply/edit
    open) leaves the box without leaving the conversation, putting the page into Browse mode (pressing **I** jumps back
    to the box). Single keys act silently on whatever you hover without cluttering the hover bar with keycap badges —
    messages (**1**–**4** quick react, **A** emoji picker, **E** edit, **D** / **Del** delete with confirm,
    **Shift+D** force-delete, **R** reply, **F** forward), attachments/links (**O** open, **S** save, **C** copy),
    inbox rows (**D** toggle Reply needed / No reply needed, **R** mark read, **M** mute, **O** routes), and rail
    servers/folders (**1**–**5** quick jump, **R** mark read, **M** mute). Global keys (**G**, **N**, **J**/**K**/**X**
    in For you, and mail keys when a mail thread is open or selected) stay theirs.
- **Closes on**: a click or a wheel turn outside it, scrolling, resizing, the window losing focus, Escape, or
  back on Android.
- **Shift+right-click** gives the browser's own menu (for spelling suggestions, "Inspect", and so on).
- **Links**: a message with one visible web link shows its host. Select the host to expand the address,
  or open the menu directly on a link to start expanded. If there are multiple links, choose one directly.
  A mismatched site name stays visible even when folded. **C** copies the expanded link, **M**, **C** copies
  the message, and **C** with the address folded copies the message.
- **Other targets**: attachments keep their file commands and **Message actions** (**M**) submenu. Browse
  mode still finds message shortcuts such as **R** over a link or file. Mentions, names and avatars open
  the person's menu. Mail keeps its own reply and filing commands.
- **Phone**: the same items in a bottom sheet (`Sheet.tsx`), opened by a long press (`useLongPress` in
  `longpress.ts`, the press that already opened the message sheet). Sidebar rows keep `dnd.tsx`'s rule: hold
  and lift without moving for the menu, hold and drag to move. A submenu replaces the sheet's list and adds a
  back row that stays visible as you scroll. Lifting the finger that opened the sheet cannot pick an action.
  Everything below the grip scrolls together. **More** shows the author, exact time, notification tier,
  reasons and marks alongside the other actions.

## Per surface

### A message

| Group | Items |
|---|---|
| Reactions | emoji search (**S**), up to five quick reactions and full picker (**+** / **A**). The file menu’s Message actions submenu keeps the extended list |
| Actions | Reply **R**, Forward **F**, Open/Create Thread **T** ([threads.md](threads.md)), Publish, Copy Text **C**, Select text (phone), Pin Message › / Unpin Message **P** (Signal asks how long), Edit Message **E**, View Reactions › **V**, Message History **H**, Apps ([apps.md](apps.md)), End Poll, Copy Message Link **L**, Mark Unread **U**, Go to Replied/Original Message, Profile |
| Marks | Louder, Quieter (ticked; on a phone under the triage reasons in More) |
| Red | Delete Message **D** / **Del** (inline confirm; **Shift+D** force-deletes without asking) |
| Previews | Remove Link Preview (own, with a preview, on Signal and Telegram while the message can still be edited; asks first, as it goes as an edit) ([sending.md](sending.md#remove-embeds-report)) |
| On Discord | Save Message / Remove From Saved **B**, Remind Me (times, or Pick a Time…), Saved Messages; Remove Embeds (own, with previews); Report on Discord (others': opens it in Discord). Each where the account can ([sending.md](sending.md)) |
| Moderator | Delete Message (Moderator) (confirm; **Shift+D** force), Remove Embeds (Moderator), Remove Reactions ›, on others' messages where the account moderates ([moderation.md](moderation.md)) |
| Developer | Show in Discord (or the network's own app, where an account runs it: [surfaces.md](surfaces.md)), Copy Message ID (the network's), Copy dither-chat ID |

Copy Message Link gives the network's own link where there is one (`discord.com/channels/…/…/…`,
`matrix.to/#/room/event`) and this app's link otherwise (Signal has none).

The two marks are what you tell triage about where it put the message
([notifications.md](notifications.md#marks)). Each is a tick: picking a ticked one takes the mark back. They
are there for a message from someone else that triage put in a tier, not for your own messages or a muted
place's. A mark teaches the next decision and leaves this message where it is. On a phone they sit under the
reasons at the bottom of the sheet, not among the items. They replaced the four levels a message could be
voted to.

Left out: **Mark Unread** where read state cannot go backwards on the network, **Speak Message**, **Report**. The hover bar gains Forward and a More (…)
button that opens this menu.

### A conversation or channel (sidebar rows, the channel tree, the header)

Mark As Read (a channel with threads: it and every thread of it, without a confirm,
[threads.md](threads.md#next-unread-and-reading-a-channel-at-once)) · Profile (DMs) · About This Channel (or Group, Chat: its settings,
members and who may change what, [group-settings.md](group-settings.md)) · Search in Channel · Copy Link ·
Mute Channel and Notification Settings › (Automatic, Always alert, List only, Mute: the hub's own rules,
[notifications.md](notifications.md#rules)) · Pin to Top, Add to Sidebar, Move Up/Down, Move to Folder › (with
New Folder…), Take Out of folder, Hide · the thread entries where an account can ([threads.md](threads.md)):
Follow Thread / Unfollow Thread and Thread Notifications › (a thread), Start Thread (a text or announcement channel),
New Post (a forum or media channel), Browse Threads or Archived Posts · Stop Following or Follow Again (a post you
follow, [feed.md](feed.md#following-a-post)) · Show in Discord (the network's own app, [surfaces.md](surfaces.md)), Copy Channel ID, Copy dither-chat ID.

A person reached by several routes is one row in the inbox ([chats.md](chats.md)), and that row's menu acts on the
whole chat: Mark As Read (every route) · Profile · Search in Chat · Copy Link · Mute Chat and Notification Settings ›
(set on every route) · Copy ›. "All Chats with Them" went on 2026-11-11: any DM of theirs is now the whole chat.

Under Automatic the submenu says what holds instead: a rule set above this place and where, else what the
network does here. A rule of Mentions from before the tiers shows as "Mentions only (older setting)", ticked
and not choosable, until one of the four replaces it.

In the inbox the menu starts with **Why it's here**: the hub's reasons for the row's place, the same ones its
tooltip shows ([inbox.md](inbox.md)). They are text, not items, so the arrow keys pass over them.

Muting sets the rule to Mute; Discord's timed mutes have no counterpart in the hub's rules, so there is
no "for 1 hour" submenu.

### A server or space (rail, Spaces list, directory, the sidebar header, categories in the tree)

Mark As Read · About This Server (where Discord has Server Settings: [group-settings.md](group-settings.md)) ·
Mute Server and Notification Settings › · the arrangement items above · **Leave Server…** (red, where an online account
in it has `leave`, opening the Leave & Freeze dialog; submenu per account when more than one can leave) · Copy Link,
Copy Server ID, Copy dither-chat ID. On a frozen server archive, Mark As Read, Mute, Indexing and Leave are replaced by
**Rejoin Server**, **Edit Invite Code…** (or **Add Invite Code…**), arrangement items, **Delete Stored Archive…** (red),
and Copy Invite Link / IDs. Discord's names are used for Discord ("Server"), the network's own noun otherwise ("Space");
a category says "Category" and has no arrangement, leave or link. Left out: Invite (the About panel shows the link where
the network has one), Privacy Settings.

### A folder

Mark Folder As Read · Open/Close in Sidebar, Open as List, Rename Folder… · Pin, Move Up/Down · **Delete
Folder** (red; what is in it stays).

### A person (author, avatar, mention, member list, people list)

Profile · Message (their merged chat, or a new conversation where an account can start one) · Mark As Read ·
Copy, a submenu: Copy Username, Copy User ID and Copy Profile Link (where the network has a profile page: Discord,
Matrix, WhatsApp), or with several identities one submenu per network (with the handle when two share a network)
holding those. No Star: stars left the app on 2026-11-10 and the hub cleared them (Always alert does their job). Left out:
Mention (the composer has no way in from outside it yet), Call, Add Note, Block.

### An account (the accounts button in the rail lists all of them; account chips; "Needs you" rows)

Open Account Page · Reconnect · Disable/Enable · Copy Account ID.

### The inbox button

Mark Everything As Read. Discord's home button has no menu, but this inbox spans every account.

### Images, files and links

Open Image (the viewer) · Open Original · Copy Image (as PNG) · Save Image · Copy Link · Message actions.
A file the app has a viewer for (text and code, Markdown, JSON, CSV, PDF, archives: [files.md](files.md)) has
View File first. Files, video and audio say Open/Save File (Video, Audio); a file the hub only serves as a download
(HTML, SVG, anything but a picture, video, audio, PDF or plain text) has Save alone. With the desktop helper paired
([desktop.md](desktop.md#opening-links-and-files-in-your-own-apps)), every file has Open, which opens it in the
desktop's app for its type, and Open With… lists the others; in the Android app, Open offers it with the system's
chooser. Expand a link for Open Link · Copy Link. Open Link goes to the default browser through the
helper when it is on. An invite link (a click opens New on it, at its card, [add.md](add.md#invites-in-messages)): Preview
Invite · Open in Browser · Copy Link. Phone numbers and email addresses on a contact card
open with the corresponding system handler. A link or attachment in mail keeps the letter's reply and filing actions.

## Forwarding

**Forward** opens a dialog like Discord's: search every conversation on every account and network, pick up to
five (Discord's limit), add an optional message, Send. Each destination says how it will arrive: *Forward*
(the network's own) or *Copy* / *Copy to Matrix*. Places the composer would refuse (an encrypted Matrix room
without encryption set up) are shown greyed with the reason.

`POST /api/messages/:id/forward { targets: [{ conversationId, accountId? }], note? }` answers per
destination: `{ conversationId, ok, mode: 'native' | 'resend' | 'cross', accountId, error?, skipped? }`.

### Which account sends

The hub uses the account you chose in the composer's "send as" menu. If that account loses access after you
submit the forward, that destination fails.
Otherwise, for a forward within a network, an account that can read the original as well as write the
destination is preferred, since only that account can forward natively; failing that, the hub's usual choice
(the last account you wrote there with, else any connected one). Across networks it is always the usual choice.

### Per network

| | Within the network | Into it from another network |
|---|---|---|
| Discord | **Native**: a message with no content and `message_reference: { type: 1 (FORWARD), channel_id, message_id, guild_id }`, sent through the web client's own `MessageActions.sendMessage`, whose `_sendMessage` handles forwards itself. The note follows as its own message, as Discord's dialog sends it. | text + files again |
| Matrix | **Native as far as Matrix goes**: Matrix has no forward, clients send the content again. The adapter copies the original event's content (latest edit, no reply fallback, no relations, nobody mentioned), keeps files by their existing `mxc://` URI so nothing uploads twice, and adds `dev.dither.forwarded: { room_id, event_id, sender, origin_server_ts }`, the fields MSC2723 proposes for forwards, under our own key. A file encrypted for one room is not handed to an unencrypted one (or the reverse): the adapter answers `fallback` and the hub re-uploads it instead. | text + files again |
| Signal | **The content again**: Signal has no forward either, and its own app sends the text and attachments again with nothing added, so a re-send within Signal adds no line. | text + files again |

"Text + files again" (`packages/hub/src/forward.ts`): the hub sends, through the destination account's ordinary
`send` command,

```
<note>

↪ Forwarded from **Alice** (#general · Rust, Discord)
> the original text
```

with mentions turned into plain names (nobody is pinged twice), and the files fetched through the media proxy and
handed to the destination adapter's existing attachment path. Files larger than the destination allows, or
past its count, stay behind and are reported (`skipped`).

### Showing forwards

A forward shows as a card: a bar down the side, *Forwarded* and who wrote it, the content, and where it came
from (click to go to the original if the hub has it).

- **Discord forwards to you** arrive with `message_reference.type === 1` and `message_snapshots`; the adapter maps
  them to `MessageFact.forward` and the snapshot's content becomes the body. Discord does not say who wrote the
  original; the hub fills it in when it has the original stored.
- **Matrix** forwards carrying `dev.dither.forwarded` show the same way. Other clients' forwards are plain copies
  and show as ordinary messages, as they do in Element.
- **Signal** marks nothing, so forwards from others are ordinary messages.
- **Forwards you send** are remembered by the hub (`forward_sent`, keyed by the message they became), so a copy
  sent across networks shows as a card here even though the network only has the text: the note above it, the
  original text inside it, not the attribution line.

## Verified

- `bun test packages/hub/test/forward.test.ts`: which account sends and how, the attribution text, the whole
  route through the hub (native, cross-network with files re-uploaded, size limits, fallback, refusals).
  `packages/adapter-discord/test/map.test.ts` and `packages/adapter-matrix/test/forward.test.ts` cover the
  network ends.
- `bun scripts/manual/verify-menus.ts http://127.0.0.1:<port>` against a demo hub: menus by mouse and keyboard,
  Shift+right-click, staying inside the window, submenus, a rule set from the menu, the forward dialog, a native
  (demo) and a cross-network forward arriving as cards, and the phone's long-press sheet.
- Discord native forwarding on the throwaway account, between the two channels of its own test server, through
  a lab hub: both forwards went out through the client's `sendMessage`, came back as type-1 references with
  snapshots, were shown as forwards, and the note followed. History fetched afterwards maps the same way.
- Not verified: Matrix's native forward against a homeserver (unit-tested only), and anything on Signal beyond
  the hub's copy path, which is the same `send` the composer uses.
