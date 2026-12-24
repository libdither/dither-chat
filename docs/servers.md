# Servers

What a community has beyond its channels: its scheduled events and your Interested, leaving it, its invite links,
your nickname there, and what it asks of you on joining (its rules, an application, onboarding). Discord's servers
first; the protocol is shaped for the others (a Signal group or a Discord group DM leaves with the same command).
The Discord side lives in dither-accounts (`extractors/discord/src/servers.ts`, hook.js's "servers" section, its
docs/chat.md "Servers"); the demo world answers the same way (`packages/hub/src/demoservers.ts`).

## What works

- **Opening a server.** When both panes fit on a computer, opening a server (its icon on the left, Ctrl+K, a search result, a link to it)
  goes to the channel you last opened in it, here or from the inbox or search, while its channel list stays beside
  it. A server never opened, or whose last channel is gone, opens on its first channel to read (text, announcements
  or rules, in list order through its categories), as Discord does. One with none opens on its first forum (a Zulip
  organization, whose channels are all forums, opens on its first channel's topics); one with neither shows its list. On a phone
  or a [single-pane desktop](desktop.md#panel-widths), a server opens on its list. Remembered per device, in the browser (`web/src/lastchannel.ts`).
- **Threads under a channel.** A channel with threads (a Discord text channel's threads or a forum's posts, a Zulip
  channel's topics, a Matrix room's threads) lists some of them under it in the server's list, by one rule for every
  network (`web/src/model.ts` `shownThreads`): the open one first; then the unread ones, a mention first, a muted one
  only for a mention, at most eight others; then the three latest not shown yet (not a muted one, unless the whole
  channel is muted); then a "N more topics" row ("threads" or "posts" on the other networks). A thread that was shown
  when you opened it stays where it was, though opening it read it. The "more" row opens the channel's thread list: a
  channel with thread cards (a forum, a Zulip channel, a Matrix room with threads) opens on them for that visit, even
  one that opens on its stream otherwise; a Discord text channel opens with its thread browser over it. An archived
  thread shows only open or unread, and is not in the more count, since a Discord text channel can keep hundreds; a
  Zulip topic resolved is not put away, so it is listed as any other, with its Resolved mark. A chevron on the
  channel's row folds its threads away (the open one still shows), per device in the browser, as the list's sections
  are. The channel's count is its own with all of its threads', folded or not (`channelUnread`): a
  thread's messages are its own, so a text channel's and its threads' add up, while a forum's own count may already
  hold its posts' (a Discord forum's read state), so of the two the larger is taken, never both. A server's or a
  folder's count adds up the same way (`sumUnread`), a channel put in a folder with its threads.
- **Events.** A server's page has an Events card, and an Events button in its header when it has any: each event's
  cover, when (with "Every week" for a repeating one, and how many coming occurrences were called off), where (a voice
  or stage channel, or a place outside), its description, how many are interested and who made it. **Interested** turns
  your answer on and off through the account whose view the page is; the refresh button asks the network again (what
  opening the server's events list in Discord does: your answers, then each event's count). Events arrive passively:
  every server's after the account connects, a server's when it is joined, and each change as Discord's gateway sends
  it. Only the count and your own answer are kept, never who else is interested.
- **For the calendar.** `GET /api/calendar/network-events?since=<ms>` lists every account's events, each once, in
  dither-calendar's terms (`NetworkEvents` in `packages/protocol/src/calendar.ts`): title, place in words, start and end
  in UTC, the RRULE, called-off occurrences as EXDATEs, moved ones with their RECURRENCE-ID, your Interested and a link
  to open it. dither-calendar does not read it yet: that side is still to build (see "Not built").
- **Leaving and frozen archives.** A Leave button in a server's header (its About page), **Leave Server…** (red) in its
  right-click menu (with a submenu per account when more than one online account in it can leave), and per-row or bulk
  **Leave & Freeze** in Organize Servers. Opening Leave fetches `GET /api/spaces/:id/leave-info` and opens the Leave &
  Freeze dialog (`web/src/ui/FrozenParts.tsx`): where you own the server it says why you cannot leave ("You own this
  server: Discord lets you leave only after you give it to someone else (Server Settings → Members) or delete it, in
  Discord."). Otherwise you can:
  - **Keep a frozen archive (read-only, default on):** stored messages, channels and cached media stay readable and
    searchable in dither-chat after the last account leaves (`place_archive` table), with a frozen bar in place of the
    composer and a `❄` badge in the sidebar. Even a passive leave (kicked, banned, or left in the network's own app)
    auto-freezes any space or conversation that already has stored messages so history never disappears unexpectedly;
    empty places with zero stored messages are removed as before. Deleting an account also preserves frozen archives.
  - **Remember the rejoin invite:** the hub passively records vanity addresses, permanent invites seen in About, and
    invites used to join (`place_invite`, priority `vanity > manual > created > existing > joined`). In the Leave & Freeze
    dialog you can review/edit the saved invite or tick **Create a never-expiring invite before leaving** when the server
    allows creating invites and none is saved yet.
  - **Rejoin or purge later:** clicking **Rejoin** (from the frozen bar, right-click menu, About page, or Organize
    Servers' Frozen archives tab) resolves and joins the saved invite; once the live membership comes back, the hub
    automatically removes the `place_archive` row while keeping the saved invite. **Delete Stored Archive…** (or
    **Leave & delete history** with `keep: false`) permanently removes the stored archive and its messages.
- **Invite links.** On a Discord server the invite card lists every link the account may see (all of them for
  someone with Manage Server, as Discord's Invites tab; else the ones made from here), each with its uses, limit and
  expiry, a QR code, and Turn off where you may. Making one shows Discord's own choices first: expire after 30 minutes
  to never (7 days by default), and a use limit (none by default). A server's vanity address is shown, and never runs
  out.
- **Your nickname.** A "Your nickname here" card: set or clear it, where you have Change Nickname.
- **Rules, applications and onboarding.** After a join that comes back with Discord's rules check (docs/add.md), the
  server's page shows a card with what it asks now, one step at a time:
  - *Rules:* the rules as written, a tick box "I have read and agree to the rules", and Agree. Never agreed for you:
    the hub, the adapter and the hook each refuse an answer without your tick.
  - *Apply:* its questions (a line, a paragraph, or a choice), and Send application. Then "Your application is waiting
    for a moderator", until it is approved (the card goes) or turned down (the card says so, with their reason).
  - *Onboarding:* its questions with the channels and roles to pick, and Finish.

## How

| Route | |
|---|---|
| `GET /api/spaces/:id/events[?account=&fresh=1]` | `SpaceEventsView`: kept events, soonest first; `fresh` asks the network (`scheduledEvents`) |
| `POST /api/spaces/:id/events/:eventId/rsvp {interested, occurrence?, accountId?}` | `ScheduledEventView` as it now stands (`rsvp`) |
| `GET /api/events?from=&to=` | every account's events, each once |
| `GET /api/calendar/network-events?since=` | `NetworkEvents`, changed since then (0: all) |
| `GET /api/spaces/archive-info` | `SpacesArchiveInfoView`: stored message counts, saved invites and live community counts per account (Organize Servers) |
| `GET /api/spaces/:id/leave-info[?account=]` | `SpaceLeaveInfoView`: fresh leave eligibility, stored stats, remembered invite, create-invite check and server cap |
| `POST /api/(spaces\|conversations)/:id/leave {accountId?, silent?, keep?, inviteUrl?, inviteSource?, createInvite?}` | `LeaveResult` (`left`, `frozen`, `invite`), after a fresh About's `leaving` says it may |
| `PUT /api/(spaces\|conversations)/:id/invite {url}` / `DELETE` | save (`manual`) or clear the remembered rejoin invite (`place_invite`) |
| `DELETE /api/(spaces\|conversations)/:id/archive` | permanently delete a frozen archive and its stored messages (409 while still joined) |
| `GET /api/spaces/:id/gate` / `POST {answer, accountId?}` | `SpaceGateView` / `GateResult`, the answer checked by `gateAnswerProblem` against a fresh read |
| `POST /api/spaces/:id/nick {nick, accountId?}` | the About as it now stands (`setNick`) |
| `POST /api/spaces/:id/about {change: {key: 'invite', op, maxAge?, maxUses?, code?}}` | as any setting (group-settings.md) |

Writes need the page's own Origin, as adding people does. Each leaves a line in the account's log (`[event]`,
`[leave]`, `[join]`, `[nick]`). The hub keeps each account's events (`scheduled_event`) and gates (`space_gate`) as
the adapter last said them (`hub/src/servers.ts`).

Protocol (`packages/protocol/src/servers.ts`, all additive): capabilities `events`, `rsvp`, `leave`, `gates`,
`inviteLinks`, `nick`; events `scheduledEvents`, `scheduledEvent`, `scheduledEventGone`, `gate`; commands
`scheduledEvents`, `rsvp`, `leave`, `gate`, `answerGate`, `setNick`; `About.leaving`, `About.nick`,
`AboutInvite.links/vanity/options`, and `maxAge`, `maxUses`, `temporary`, `code` on the invite change. An adapter
without a capability gets nothing new offered: the page reads as before.

The page's parts are lazy chunks (`web/src/ui/ServerParts.tsx` for events, gates, nick and invite links; `web/src/ui/FrozenParts.tsx` for Leave & Freeze, Edit Invite, the frozen bar and frozen profile card), loaded on demand.

## Not built

- dither-calendar reading `/api/calendar/network-events` (its own repo), and events in the hub's Ctrl+K.
- Making or editing events (L): Discord's form has many parts (place, picture, recurrence); open the event in Discord.
- Leaving a Signal group: the command and `About.leaving` are shaped for it. A Discord group DM (silently, where
  asked) and closing a DM are built: docs/threads.md.
- Friend invites (links that add you as a friend): accepting works (docs/add.md); making one is left out.
- Per-server profiles (avatar, bio, banner), server tags, role connections: not read yet.
- Discovery, templates, boosting, the shop and role subscriptions, the server guide and home, themes: not built.

## Testing

`packages/hub/test/servers.test.ts` runs the hub against the demo world's adapters in process: events kept and
ordered, a fresh read, Interested and back with the count, one occurrence, the calendar feed, links with limits and
turned off, the nickname, rules then onboarding (never answered without the tick), and leaving refused for the owner
and done for a member. `web/test/servers.test.ts` covers the words and checks the page shows. In dither-accounts,
`extractors/discord/test/servers.test.ts` maps events, rules and the About and runs the hook's commands against fakes
of the client's modules. Nothing here has run against a live Discord account.
