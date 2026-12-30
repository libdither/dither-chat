# Reactions

One model for Discord, Signal and Matrix. A reaction is a **key**, a **style**, a **count** and the
**people we know about**. Adapters report what their network says; the hub stores it; the PWA asks
what is possible here before offering it.

## The model

| Field | Meaning | Why it has to be general |
|---|---|---|
| `key` | Unicode emoji in canonical form, free text, or an opaque native id | Discord custom emoji are `name:id`, Matrix ones are `mxc://…`, Matrix also takes any text |
| `style` | `normal` or `super` | Discord's burst reactions count apart from normal ones, and one person can do both |
| `count` | The network's total | Discord says "40, and you're one of them" without naming the rest |
| `identityIds` | Whoever we know reacted | Signal and Matrix name everyone; Discord only on request |
| `emoji` | Name, image, animated flag, for custom keys | The catalog (`custom_emoji`) fills in as emoji are seen or offered |
| `colors` | Super reactions: colours of the effect | Reported by Discord |
| `at`, `seenAt` | When each person reacted (below, "When") | Most networks say; Discord does not |

Storage is two tables. `reaction` holds who, `reaction_tally` holds one row per pill in display order.
`reaction_tally.count` is NULL when a network names every reactor, so the number shown is the larger
of the reported total and the people known.

The same emoji arrives spelled differently: Element adds U+FE0F to everything, and a bare `❤` renders
as text. `canonicalReactionKey` reduces them to the fully qualified form at ingest, so they count as
one pill, and each adapter matches on that form when taking a reaction back.

## When

Each person's reaction keeps when it was made: `reaction.at`, with `at_exact` saying whose time it is.

| Network | Time | Shown |
|---|---|---|
| Signal | the reaction's own timestamp, a taken-back one's too; the backup's `sentTimestamp` (v2) or `date_sent` (legacy) | `3:41 PM` |
| WhatsApp | the reaction's own time (`senderTimestampMS`), else its message's; history's too | `3:41 PM` |
| Matrix | the `m.reaction` event's server time, old ones included; a taken-back one, the redaction's | `3:41 PM` |
| Telegram | the date it gives for the people it names on a message; none for one taken back | `3:41 PM`; taken back `~3:41 PM` |
| Discord, X, Messenger, Instagram, Google Messages, Zulip | none: the hub keeps when it heard (live events, or a new name in a snapshot of a message it had) | `~3:41 PM` |
| any | a reaction already there when the hub first saw the message, or from before times were kept | no time |

An adapter puts the network's time on the `reaction` event as `ts` (and on a snapshot's `ReactionFact.at`, by
author); without one the hub uses the time it heard and marks it. A time it gets later replaces one it heard, and an
import fills in times for reactions the hub had without one. A time that is not one (seconds, or days ahead) counts
as none. Message views carry `at` and `seenAt` on each pill, by identity, so a reaction shown before the network
confirms it needs no entry.

What shows:

- **A pill's tooltip** (the app's own, shown at once above it): who reacted, then a line each with when, earliest
  first (just the time for one person), at most eight. A time the hub heard, not the network's own, starts with "~",
  and nothing more is said about it.
- **Who reacted** (View Reactions in the message's menu; `GET /api/messages/:id/reactors`): each person with their time,
  and under their name their earlier turns ("added 2:10 PM · took back 2:12 PM"); then **Taken back**: those who took
  theirs back and did not react again, with when. A "~" time's title says it is when the hub heard; reactions already
  there have no time.
- **Message history** (docs/history.md "A message's history") lists reactions made and taken back with the edits,
  pins and receipts, oldest first, each with its time. A message with a timed reaction offers Message History in its
  menu. On a phone, holding a pill down opens it on the message's reactions, with All history a tap away.

Taken back reactions come from `message_event` (docs/history.md): each says when it had been added, so a person can
read "added, took back, added again". As there, your own are not kept, and nothing is while Message history does not
keep reactions taken back. On Signal and WhatsApp a new reaction replaces the old, which counts as taken back then.

## Rules and context

Two layers decide what you can do.

**Rules** are true of a whole network (`REACTION_RULES`):

| | One per person | Any text | Limit per message |
|---|---|---|---|
| Discord | | | 20 distinct |
| Signal | yes: a new one replaces the old | | |
| Matrix | | yes | |

**Context** depends on the account, conversation and moment (`ReactionContext`, asked of the adapter
when a conversation opens, and cached for two minutes):

| | Discord | Signal | Matrix |
|---|---|---|---|
| `canReact` | Read Message History | still in the group | power level for `m.reaction` |
| `existingOnly` | no Add Reactions: can only join existing ones | | |
| `custom` | the client's own `getEmojiUnavailableReason`, so Nitro, external emoji and animated rules all match Discord | none | MSC2545 image packs: the room's, yours, and ones you enabled |
| `super` | available with Nitro | not a thing | not a thing |

The picker only shows what the context allows. Fancy things appear when they are available and are
not advertised when they are not.

## The flow

- **Hover** (desktop): your four most-used emoji, plus the picker.
- **Long-press** (phone): your five most-used emoji, the picker as a bottom sheet, and the rest of the message's actions. With the keyboard up they go over it and it stays ([phone.md](phone.md) "The keyboard and sheets").
- **A pill**: tap to join or leave; hover for who reacted and when. A right-click (a long press on a phone) opens the message's reactions in its history ([history.md](history.md) "A message's history"). Who reacted, in full, is View Reactions in the message's menu; the hub asks the network only if it has not named everyone yet.
- **Picker**: laid out like Discord's. Search and skin tones across the top; a rail of categories down the side
  (recommendations, frequent emoji, each server's or pack's custom ones, then Unicode), which follows the scroll and jumps it;
  sections that fold; and along the bottom the emoji under the pointer by name (and its server), with what picking
  it does here. Reactions already on the message come first, and yours are marked. Enter picks the first search
  result. On Matrix, any text works. On a phone it is a bottom sheet with the rail along the bottom.

**Recommended.** After the reactions already on a message, the picker offers up to 20 of your most-used Unicode
emoji, skipping the quick reactions and anything on the message. Frequently used keeps the other choices, including
available custom emoji. The composer and messages that only allow existing reactions get no recommendations.

On opening, the picker sends just those keys to `POST /api/messages/:id/reaction-order`. The hub looks at your
last 512 timed reactions. Each earlier use on another message adds a vote, with extra weight for recent choices and
matches on network, conversation and author. If both messages have [cached embeddings](embeddings.md), similarity
also weights the vote. No inference runs on this path. Ties keep frequency order. Untimed reactions still count
toward the initial list. The hub returns only the reordered keys.

The grid reserves the cells while waiting and fills them once. Offline, on failure or after 400 ms, the picker uses
frequency order. New usage and late replies cannot move a suggestion while the picker stays open.

**Writing with it.** The composer's smiley button, beside send (in the box on a phone), opens the same picker to put
an emoji into what you are writing, at the caret: Unicode emoji anywhere, and on Discord the custom emoji the
context allows, as Discord's own `<:name:id>` markup (a Matrix pack's go only as reactions, as with `:` completion).
None of the reaction parts show (on this message, super, one per person). A pick closes it; Shift keeps it open for
another. On a phone it is the panel in the keyboard's place ([uploads.md](uploads.md) "The panel"), which takes the focus off
the box, so the keyboard stays down.

**Stickers.** Discord stickers arrive as attachments of their own (dither-accounts, `extractors/discord/src/map.ts`):
a PNG or APNG from `cdn.discordapp.com/stickers/{id}.png`, a GIF from the media proxy, and a Lottie animation
(Discord's own stickers) as its JSON, mime `application/x-lottie+json`. A sticker with no words is a message of kind
`sticker` with an empty body, which previews as "Sticker". The timeline draws any sticker at 160 px with no frame
(`ui/Sticker.tsx`); a Lottie one plays through lottie-web's light player (SVG, no expressions), a lazy chunk loaded the
first time one comes on screen, moving only while it is in sight and not at all under reduced motion. Signal and
WhatsApp stickers, also messages of kind `sticker`, get the same look. Sending stickers is not built yet.

**Replacing, not adding.** On Signal, WhatsApp, Patreon and other networks that keep one reaction per person
(`REACTION_RULES[network].exclusive`), once you have a reaction on a message, another replaces it. The add button
shows it: arrows where the plus was (`smileSwap`), with the title "Change your reaction". Your reaction is marked in
the hover row and the long-press row, the message menu says "Change Reaction", and the picker's bottom line says
"replaces 👍" for whatever is under the pointer. In the desktop hover row on one-per-person networks only, the
selection box animates when clicking another quick reaction to change it and can be dragged across the row to switch
(the hover bar stays open while dragging, and Escape cancels). On Discord, Matrix and other multi-reaction networks
the quick row stays plain independent buttons and the add button keeps its plus.

**Drawn without flicker.** Colour emoji fonts draw a glyph about 1.17em tall, so nothing that holds an emoji
clips it vertically (`.emoji-text` clips only sideways, for long Matrix text). Hovering touches
only the bottom line, and the catalog loads when the app is idle and again as the pointer nears an add button, so even
the first picker opens filled in.

**Only the rows near view.** The picker offers about 1,900 emoji, and drawing them all stalled the panel as it slid
in. It draws the rows in view and 400 px either side, four rows at a time (`emojiGrid.ts`, `EmojiGrid` in
`ui/Reactions.tsx`): 80 to 300 buttons. Every heading is always there and an empty box spans the rows left out, all
rows being one height, so the scrollbar, the rail's jumps and the sticky headings are as if it were whole. New rows
are drawn at the scroll event, in the frame that shows the scroll, and at once on a jump, so none flashes in late. A
row with the keyboard's focus stays drawn with its neighbours however far it is scrolled away, and so does the last
row, so Tab and Shift+Tab go through every emoji in order. A search finds at most a hundred and draws them all.
`scripts/verify-emoji.ts` checks this in headless Chromium.

Reactions show immediately and are rolled back with the network's own error if refused ("Missing
Permissions", "User cannot use burst reactions"). Tapping a super pill you can't match adds a normal
reaction instead. Frequent emoji come from what your accounts actually reacted with, on any client.

Discord pushes nothing for server channels that are not open in the client, so the adapter reports
your own reactions itself, and other people's show up when the channel is opened and refetched.

`scripts/manual/verify-reactions.ts` checks the picker, the drawing and the replacing in headless Chromium against a fresh demo hub.
