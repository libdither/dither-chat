# People graph

Who shares what: everyone your accounts know and the servers and group chats they are in, drawn as one graph, so you
can see who is in a server with whom — including someone you talk to on one account who shares a server with someone
you talk to on another.

**Getting there.** The graph button in the People header (between New message and Order), or `#/people/graph`. On a
phone it is a page of its own over the People list; a swipe right moves the graph and does not go back, the back
button does.

Code: `packages/hub/src/graph.ts` (`GET /api/graph`), `packages/hub/src/closeness.ts` (`GET /api/graph/activity`,
worked out on `closeness-worker.ts`), `packages/web/src/graph/` (the view: `GraphView.tsx`, the filters in
`model.ts`, who matters in `importance.ts`, ties between people and their circles in `ties.ts`, the force layout in `layout.ts` run by `layout.worker.ts`, WebGL drawing in
`render.ts`, `pictures.ts` the pictures and rings, `engine.ts` tying them to the canvas),
`packages/web/src/ui/GraphPane.tsx` (loads it). Checked end to end by `scripts/verify-graph.ts`.

## What it shows

- **You**, in the middle and held there, with your picture and an accent ring, linked to everyone shown you have
  talked with: nearer the more they matter (below), the link brighter too. You are left out of the people, and drawn
  only while no filter asks for places (an account, a place, or "In 2+ places").
- **People**: a person stands for all their identities (merge and split them on their profile); an identity in no
  person stands alone. Everyone you have a direct chat with, or have talked with, is shown even with no place in
  common. Each is sized by how much they matter to you ("Who matters", below); someone only seen in a server or group
  is a faint speck. A dot is in its network's colour (a person on several networks in the accent colour, a bot grey);
  a name that is only an id reads "Someone on Signal".
- **Pictures**: once a node is drawn big enough, it shows its picture (a person's, a server's icon, a group's), a ring
  in its network's colour (split between the colours of each network a person is on) and, bigger still, a badge with
  each network's glyph. Places get room as people do, by how much they matter (below), so the overview shows the ones
  you are in most with their icons; the picked node and what it is in are drawn bigger. The key (bottom left, folded by default) says
  what the colours, sizes and shapes mean, with how many of each are shown.
- **Places**: servers and spaces (rounded squares; a channel or category counts toward its server) and group chats
  (diamonds), in their network's colour, sized mostly by how much they matter to you and a little by how many people
  the hub knows there. Their names are on pills with how many people are in them (the network's count when members
  are recorded), the ones that matter most first.
- **Links** between a person and a place, each pair once, in the colour of the place's network (fainter the more
  links there are; a picked or hovered node's lit, the rest faded while something is picked), from what the hub
  already has:
  - the participants of group chats, and of channels inside a server that list them;
  - who wrote in a thread (a Zulip topic, a Discord or Matrix thread), to the server its channel is in: a Zulip channel
    lists nobody, and a thread lists no participants;
  - the servers a profile you opened said you share (`mutualSpaces`, docs/profile.md);
  - server members your accounts' clients saw — only while the adversarial "Record server members" is on
    (docs/history.md). Turned off, those links go, and people only they named go with them.
  - who was in one of a server's voice channels, to the server — only while the adversarial "Record who is in voice
    channels" is on, likewise.

No message text or profile fields are sent: ids, names, pictures (signed media links, as the chat list has them),
networks, which of your accounts see each place, which have a direct chat with each person and which list them as a
friend or contact, and the network's member count of a server when members are recorded.
Nothing is guessed: two identities are one person only if you (or a direct chat) made them one. Suggestions of who may
be are drawn only when asked ("Same person?", below).

## Who matters

How much each person matters to you is a score from 0 to 1 (`importance.ts`), from:

Each person's score is a sum of signals, each times its weight, divided by the most anyone has. The defaults are below
(talk 1, places 0.5, friends in common 0.45, on a friend list 0.6, several networks 0.3, close to your people 0.8);
"Tuning", further down, changes them.

- **Talk** (most of it): the hub's closeness (`closeness.ts`), by month. A month's weight for someone is every message
  in your direct chat, theirs and yours (1 each); their messages in a group chat you are in, less the bigger the group
  (2 / people in it, groups up to 50); and in a server's channels, a reply between you either way (1.5) and their
  mentions of you by name (1). With the voice log on, time in a voice channel with them counts too (0.5 a minute,
  split over the others in it). Bots count for nothing (one bot's direct chat can send thousands of messages a month).
  Each month fades by e every 18 months (the tuning's fade), then the sum is taken on a log scale.
  Time spent in your direct chat with them counts too (1 a minute, from the hub's record of visits).
- **Places you share** past the first (log scale), **friends in common** (a fetched profile's count, or the people you
  talk with who share a group of 30 or fewer with them, whichever is more, log scale), being on **several networks**,
  and being on one of your accounts' **friend or contact lists**.
- **Close to your people**: how tied they are (below) to the people you talk with most, each tie times that person's
  talk (on a log scale, against the most), on a log scale. Someone your close friends all answer counts, even if you
  have never spoken.

Places get a score from 0 to 1 too: **your own messages** there (1 each, in any of a server's channels and threads,
or a group chat) and **the time you spent** in it (1 a minute: in its chats or on its page, since the hub kept a
record of visits), fading the same way, and **the people in it who matter to you** (each person's score cubed, so a
crowd of strangers adds up to less than a few friends).

The graph gives the room it has to who and what matters most. People and places are drawn bigger the more they
matter, and each frame, most important first, each gets the biggest of three sizes that fits where it is on screen
without covering anything already placed (you, and big places that matter little, count too; small place markers may
be covered). For people: a picture with its network badge, a picture, or a dot, each only up to so many people for the
screen's size (14, 70 and 260 on a 1200 × 800 canvas, more or fewer with its area); for places: an icon with its name,
an icon, or a marker (6, 30 and 120). Each size also asks for a score (0.2, 0.1, 0.05 for people; 0.25, 0.1, 0.03 for
places) divided by the square root of the screen's area against that canvas, so a big screen shows more and a phone
fewer. Zoomed in, there is room for more. The places that matter most in view are named on pills (about 8 on that
canvas, any drawn big, at most 20). The people most
important in view are named (about 22 on that canvas, the first 8 bold), and anyone drawn big enough. With Rings off,
your link to each is as long as room round you for everyone ranked before them, and the ones drawn big push harder,
so their pictures do not pile up.

**Over time.** The bar under the graph shows all your talk month by month since the first, behind a slider: drag it
(or press play) to replay the graph at that month. Talk counts up to then and fades from then; places and friends
count for less, as the hub does not know when you came to share them. People and places move nearer or further and
change size as you go; Now goes back. A person's card says about how many messages you have had with them, how many in
the past year, a bar a year, and how many friends you have in common; a place's, your messages and minutes there.

`GET /api/graph/activity` answers `{from, to, people, mutual, places, ties}`: months as year × 12 + month, and per person
(keyed as the graph keys them) and per place flat `[month, weight × 10]` pairs. `ties` is `{ids, links, friends, voice?}`:
the people keys it uses, `links` as runs of `[a, b, n]` (indexes into `ids`) followed by n `[month, weight × 10]`
pairs, `friends` as flat `[a, b]` pairs, and `voice` (with the voice log on) as `links`, for time in voice together. Counts only, never message text. The page asks for it after
the graph, so the graph opens at once; the hub works it out on a worker on a read-only connection (about 14 s for
~1,200 people over ten years, ties between people included) and keeps it for 30 minutes, answering with what it has while a new run is under way.

### Ties and circles

A tie between two people, neither of them you (`ties.ts`), adds up:

- **their talk with each other**, from the hub: a reply either way (1), a reaction (0.3), and a turn, one speaking
  within 5 minutes of the other in a group chat of 60 or fewer or a thread 20 or fewer wrote in (a Zulip topic, a
  Discord thread) (0.5), by month and fading as talk with you does. Bots
  count for nothing, and pairs with less than 2 in all are left out;
- **time in voice together** (only with the adversarial voice log on, docs/history.md): each time two people were in
  the same voice channel for 5 minutes or more at once (hub voicetime.ts), 0.1 a minute, each moment split over the
  others in the channel then (÷ people − 1, so two alone count it all) and moments with more than 25 in it counting
  for nothing, at most 3 hours of it for one stretch together; by month, fading as talk does, times your **Voice
  together** weight (below). Pairs with less than 2 in all are left out. Time in voice with you counts toward their
  talk with you instead (0.5 a minute, split the same way);
- **friends**: a fetched profile's friends in common with you are that person's friends too (6 each);
- **small places they share**: a group or server of 60 people or fewer here adds 4 / (its people − 1).

Each tie is then divided by how much both people have of it all (association strength: raw / √((Tₐ + 6)(T_b + 6))),
so someone who answers everyone in a busy server is not tied to all of them, and two people with one reply between
them are not tied fully.

**Circles** are groups of the people shown tied more to each other than to the rest (Louvain's modularity), three
people or more. Each is named after the place most of it shares (a place at least 40% of it is in, counting a big place
for less), else "Name's circle" after its most important person.

How much this finds depends on what the hub has: talk between others is only seen in chats your accounts are in, and
friendships only for profiles that were fetched.

### Rings

With **Rings** on (the default, remembered on this device), the graph is laid out round you:

- **Distance** is by rank: the more someone matters, the nearer, on a log scale, so the first few dozen get most of
  the room. Dashed rings mark the 10, 50, 250 and 1,000 nearest. A place sits by the people of its rank.
- **Angle** is by circle: each circle gets a slice, wider the bigger and more important it is, circles tied to each
  other side by side, the most important starting at the top; the people in no circle share what is left. Circle
  names are written past the outer ring.
- Within that, each person's five strongest ties pull them toward each other, so a circle's people sit together. Your
  own links pull no one (the rings set how near).

Off, the graph is the force layout described above.

### How it is worked out, and tuning it

A person's card says **Why this size**: a bar for each signal, what it added, and the score as a percentage of the
most anyone has, then their circle and who they are most tied to ("(voice)" after someone when most of the tie is
time in voice together). A profile's **In common** card lists the same ties with the friends you share, with what each counted
(docs/profile.md "People in common").

The key's **How, and tune it** opens a panel that explains each signal and has a slider for each weight (0 to 3) and
for how fast talk fades (3 to 60 months), and, with the voice log on, **Voice together**: how much time in voice
together ties two people (0 to 3, 1 by default; Fit to me leaves it as it is). The graph changes as they move. **Save** keeps the tuning on the hub, for
every device; **Defaults** forgets it.

**Fit to me** finds the weights that would have best picked out who you went on to talk with. It looks back from 6
and from 12 months ago, scores everyone with what was known then, and judges each set of weights by how high the
people you then talked with (3 or more weighted messages in the next 6 months) were ranked (average precision). It
tries each weight in turn over a few values with talk held at 1, and each fade, until nothing improves. It says how
many of those people were in the top 50 on the latest window before and after; Save keeps the result.

`GET /api/graph/tuning` answers `{tuning}` (null when none is saved); `PUT /api/graph/tuning` with `{tuning}` saves it
(`{weights, fade, voice?, fitted?}`, weights 0 to 3 for each signal, fade 3 to 60 months, `voice` 0 to 3 (1 when
absent), else 400) or forgets it with
`{tuning: null}`.

## Using it

- **Move**: drag to pan; scroll (a mouse wheel or two fingers on a touchpad) or pinch to zoom about the pointer; the
  buttons at the bottom right (zoom in, out, fit everything), or `+`, `-` and `0` with the graph focused. A touchpad's
  pinch zooms by the fingers' own scale about the point between them, and two fingers on a touch screen pan with their
  midpoint as they pinch. Fitting centres the view on you when you are shown.
- **Hover** a node for what it is; **click** it for a card: who or what, its networks, the accounts with a direct chat
  with them (or that see the place), Profile / About and Chats / Open, the places a person is in, and who they share
  places with — tagged "other account" when you have direct chats with each of them on different accounts. A place's
  card lists the places that share the most people with it, and "Only this". **Double-click** opens the page.
- **Friends across your accounts**: a person's card says which of your accounts list them as a friend or contact, and,
  when one of your other accounts on that network sees a place they are in that none of those does (a friend on one
  Discord account, in a server only your other one is in), "Also in N places only that account sees". The key counts
  them. One network's user is one identity whichever of your accounts saw them, so this needs no merging.
- **Find** a person, server or group by name (with arrow keys, Enter and Escape); if the filters hide it, they widen to show it and notify you with a way to restore them.
- **Filters**: networks on the toolbar (none picked is all), and in the **Filters** popover: one account (the places it sees and who is in them), one server or
  group (its people and the other places they are in), group chats on or off, only people in two places or more,
  bots (off by default), and display toggles (**Rings**, **Same person?**). **Reset filters** clears any active filter. Filters other than the account and place are remembered on this device.
- **Cap**: at most 2,000, 6,000 (the default) or 20,000 nodes. Over it, the busiest places are kept (up to a quarter
  of the cap) and then the people most connected to them; the line at the bottom says "Showing N of M people · … ,
  the busiest".

**Same person?** The chip of that name draws the hub's suggestions of who may be one person (docs/same-person.md),
remembered on this device. Suggestions that share someone are one group (A~B and B~C). The layout holds each group's
members together (a tie twice as strong as a link, and each as near you as the nearest of them), and the graph shades
them as one shape, with a badge over it: how many accounts and the weakest pair's chance. Members still far apart are
joined by dashed accent lines instead. Badges show for the likeliest groups in view (about 10 on a 1200 × 800 canvas),
and always for a picked or hovered one.

A click on a badge or the shading opens the group's **merge card**: everyone in it, ticked, with their accounts (and
"not on the graph" for a side that is not); Merge (all of them), or untick some and "Merge the N ticked", which leaves
the unticked suggested; "Not them" by someone turns down every pair with them in it, and "Not the same" / "None are the
same" all of them, each with Undo; and under Why, each pair's chance and its strongest evidence. A merge reloads the
graph where it was. Picking a person brings their group into view; their card lists the people they may be under
"Maybe the same person as", with the chance, Merge and Not the same, and "All N together…" for a group of three or
more. The line at the bottom says how many groups are drawn and how many have no side on the graph, with a way to see
them all.

With nothing linked yet, it says how the graph fills in, with a way to Adversarial features. Without recorded
members, a note at the top says servers show only who profiles and channels named.

## How it stays quick

The hub builds the graph in one pass over its tables (about 35 ms for ~2k people and 150 places) and sends links as
flat index triples; who matters comes apart, from a worker (above). The page loads the view as its own chunk only when opened. The layout (Barnes–Hut repulsion,
springs, a pull to the middle) runs in a worker, about 14 ms a step at 11k nodes, and posts positions each frame;
links and nodes are drawn with WebGL (a 2D canvas where WebGL is missing, which the status line says). Pictures
(`pictures.ts`) are drawn on the label canvas only for nodes big enough on screen, at most 700 a frame: each is fetched
once, a few at a time with the biggest first, and cut to its shape on a small canvas kept for reuse. Picking scans the
shown nodes once a frame at most; labels are capped and skip any that would overlap. Fitting sizes to the room is
one pass over the people and places that may be drawn big, with a grid of what is already placed.
