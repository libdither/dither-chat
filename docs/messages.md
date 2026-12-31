# What a message carries besides its text

A network says more about a message than its body and files: what it quotes, a contact card, that it answers a story,
who it did not reach. Adapters put that in `MessageFact.extra` under the keys `packages/protocol/src/extra.ts` names
(`MessageExtra`). The hub keeps `extra` as it came (`message.extra`) and draws the known keys into `MessageView`
(`packages/hub/src/msgextra.ts`); the timeline shows them (`packages/web/src/ui/MessageExtras.tsx`). Every key is
optional, a hub that does not know a key keeps it and shows nothing of it, and an adapter sets only what its network
has. Signal (dither-accounts, `extractors/signal`) fills most of them today; X's direct messages fill `embeds`,
`shared` and `expiresInSeconds` (docs/rich-messages.md "X").

| `extra` key | Shown as | Where it comes from on Signal |
|---|---|---|
| `quote` | The reply's quote line, from the reply itself, when the quoted message is not on the hub (anything from before a linked device was linked). A stored message wins: the hub leaves `quote` out of the view then. Its author, text, a word for its files ("Photo"), and a thumbnail when the network sent one | `dataMessage.quote` (`text`, `mentions`, `textStyles`, `attachments[].thumbnail`) |
| `embeds` | Link previews, as Discord's embeds already were: title, description, site, picture | `dataMessage.previews[]` (`url, title, description, image`); the picture only when it downloaded |
| `contacts` | A card per shared contact: name, organisation, numbers and emails (tap to call or write), addresses; **Message** when someone the hub knows has that number or email, else **Message** opens New message with the number where an account can start one. The body keeps one line per card for search, previews and older clients (`line`); the card replaces it on screen | `dataMessage.contacts[]` (`name, phone, email, address, organization, avatar`) |
| `storyReply` | "Replied to your story" or "Reacted ❤️ to your story" above the text (or "Alice's story", "a story"). Stories themselves are not shown | `dataMessage.storyContext`, and a reaction with one |
| `failed` | Under your message: "Not delivered to Sam (their safety number changed)". Only when it reached the others: when nobody gets it, the send fails as before and the composer says so. Someone who left Signal is not named, as Signal's apps do not name them: they are gone for good, so it would come back under every message to that group | `send`'s `results[].type` (`IDENTITY_FAILURE`, `RATE_LIMIT_FAILURE`, `NETWORK_FAILURE`, `INVALID_PRE_KEY_FAILURE`; `UNREGISTERED_FAILURE` left out) |
| `missingAttachments` | "Attachment not downloaded: send.mp4 (4.8 MB)" instead of the file vanishing | an attachment with no `id`, or whose file is not on disk when signal-cli hands the message over (it downloads first) |
| `attachmentNotes` | A voice note's "Voice message" label, and a file's own caption, under it (by position in `attachments`) | `attachments[].isVoiceNote`, `attachments[].caption` |
| `shared` | The posts sent in the message, each as the feed's card under its words; a message that is only a post reads "Shared a post: …" in a list (docs/rich-messages.md "Shared posts") | X only: a post sent in a DM |
| `sms` | An "SMS" or "MMS" mark by the time: the message went as a text, not over Signal. A change between texts and Signal messages starts a new run, so each run of texts carries the mark | Signal backups only (docs/import-signal.md): live sync never sees texts |
| `sourceDevice`, `serverReceivedTs`, `serverDeliveredTs` | Kept, not shown yet | the envelope |
| `movedAt` | "(moved)" beside "(edited)", with when in its tooltip: the message was moved here from another topic. An older Zulip extractor's `zulip.movedAt` reads the same | Zulip only: a message's `last_moved_timestamp` |

Not built here: resending to only the people a group message missed. Signal's apps do it by sending again with the
same timestamp to those people; signal-cli 0.14.8 has no way to send a group message to some of its members, so the
line says to send it again if they should have it.

## Messages that could not be decrypted

When signal-cli cannot decrypt someone's message (its `receive` notification carries an `exception` and nothing
readable), a system line goes in your 1:1 with them, as Signal's own apps put it: "A message from Sam could not be
decrypted." Nothing of its content (there is none), once per message, and nothing is asked of anyone: signal-cli's own
retry request, when it makes one, stays its business. A duplicate or one of your own sends coming back is not a lost
message and makes no line. The line has an id of its own (`<author>:<ts>:undecrypted`), so the message arriving again
decrypted shows as itself beside it. If messages from someone keep failing, **Reset secure session** on the 1:1's About
starts their encryption session again (Signal's end session, capability `resetSession`, `POST
/api/conversations/:id/reset-session`); it tells them, so it asks first, and is refused in a message request.

## Viewed receipts

Playing someone's voice note or video (the player's `play`) asks the hub to tell them, once per message: `POST
/api/messages/:id/viewed`, then the `viewed` command to an account with the `viewed` capability. On Signal that is
`sendReceipt --type viewed` ("Played" on their phone). The adapter sends none for your own messages, in a message
request (the quiet rule: dither-accounts docs/signal.md), or unless your phone's read receipts are on (see below).

## Link previews you send

When Signal's **Generate link previews** setting is on, the composer shows a card above the text for the first
HTTP or HTTPS link outside code. Press **×** on the card, even while it loads, to send the words and link alone.
The choice stays with that draft until you change or remove the first link. It also applies to offline retries
and Send later. To remove a preview after sending, see [Remove Link Preview](sending.md#remove-embeds-report).

After a short pause the composer sends just the URL and sending account to
`POST /api/conversations/:id/link-preview`. **The site can see a request from the hub before you send**, even
if you then dismiss the card or discard the draft. The hub checks the conversation and the account's
`linkPreviews` capability. It shares the lookup with the send, keeping up to eight results in memory for five
minutes each, keyed by account and URL. A later send can fetch the page again. With `noPreview: true` the hub
skips the lookup entirely at send time.

The hub passes the optional `preview` (`url, title, description?, image?`) to the adapter. The fetch
(`packages/hub/src/unfurl.ts`) follows the media proxy's rules (`fetchsafe.ts`). Only public addresses are
allowed, each redirect is checked again and URLs with credentials are refused. The limits are 512 KB of HTML,
1 MB for the picture (JPEG, PNG, WebP or GIF) and five seconds each. If the page has no title or the lookup
fails, the message still goes out. The adapter reads the picture from a temporary file in `<data>/previews`
during the send. Messages with files or stickers skip the preview.

Signal's adapter offers `linkPreviews` only while the phone's setting is on. It checks again when sending
and leaves out a preview whose URL is missing from the message (signal-cli's rule).

## Your phone's settings (Signal)

signal-cli keeps the settings your phone syncs (Settings → Privacy, Chats) in its account database, and no JSON-RPC
method reads them. The adapter reads three, read-only, from `<signal-cli>/data/<path>.d/account.db` (`key_value`:
`config-read-receipts`, `config-typing-indicators`, `config-link-previews`), at most once a minute and at each
snapshot. A setting the phone has not synced, or a database a newer signal-cli laid out differently, counts as not
known, and each use says what it does then:

| Setting | Off on the phone | Not known |
|---|---|---|
| Typing indicators | your typing is not sent | sent, as before (Signal's default is on; the hub's own "Show others when I'm typing" still applies) |
| Read receipts | no viewed receipts (signal-cli already keeps read receipts to your own devices) | no viewed receipts |
| Link previews | no previews, and the hub is not offered them | no previews |
