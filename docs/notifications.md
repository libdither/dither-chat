# Notifications and message value

Chat, mail and notices share two decisions in [value.ts](../packages/hub/src/value.ts).

1. **What is the message worth?** `computeMessageValue` stores a versioned `MessageValue` in chat's
   `triage.value_json` for each message that passes the silence rules. Mail and notices keep it under
   `messageValue` in their existing `loud_view`. It holds
   the worth multiplier, urgency probabilities for half-lives of 10 minutes, an hour, six hours and a week,
   the chance a reply is owed, whether it addresses you, and confidence (0.5 before a model answer, 0.9 after).
   The same message with the same relationship and content inputs gets the same value at any hour, at a desk
   or away, even just after another sound. The [inbox](inbox.md#unread-alerts-and-importance) evaluates this
   value at the current age of the message.
2. **Is an interruption worth it now?** `decideInterrupt` weighs expected loss from waiting against the
   current price of an interruption. Hour, computer use and recent sounds enter here. The resulting delivery
   band and loudness explain why a message sounded or stayed quiet. They stay available to the phone, the Why
   sheet and older clients.

Chat, mail and notices each extract their own facts. They use the same [preference estimates](#what-it-learns-from)
and the same decision function (`preference-score.ts`) for delivery and feedback. The old logistic models remain
available for comparison, earlier clients and the `DITHER_VALUE_LIVE=0` fallback.

## One scale: loudness

| Band | Loudness | Reaches you |
| --- | --- | --- |
| **Sound** | 80 to 100 | sounds, with a heads-up; a notification on a computer |
| **Show** | 30 to 80 | silent in the phone's shade, with an in-app toast on an active desktop only when desktop use softened a Sound |
| **Inbox** | 10 to 30 | nothing sent; listed in the inbox |
| **Unread** | 0 to 10 | unread in its chat only |

The older scale, also kept alongside the live decision, has four parts (`packages/hub/src/loudness.ts`, model `v: 2`):

- **Want**: the chance you would be glad to have seen it at all. Starts directly from social topology, people-graph
  closeness (`closeness.ts` / `bonds.ts`), trailing chatter volume (`interact.ts`), and rules (never from a separate
  tier model): DMs, direct mentions/replies, followed posts, continuous effective group intimacy
  `1 / log2(effectiveSize)` (smoothly blending listed `members` with `sqrt(members * (activeSpeakers + 1))` over 14d
  active speakers as history builds), sender and top-3 group member closeness (`bondScale(bondAt)`), trailing
  chatter damping based on your share of messages, first-contact novelty for brand-new groups with high intimacy
  or closeness before your first visit or reply, and participation: in a DM the recency of your last message (a
  half-life that scales with intimacy), in a group, channel or thread how much it carries on your conversation there
  ([Still talking with you](#still-talking-with-you)), plus intimacy-scaled long-term `habit`. Bots stay low even in
  DMs.
- **Can wait**: how long it can wait, as a chance over four half-lives (10 minutes, an hour, 6 hours, a week), an
  ordinal logistic model whose cuts are normalized by the number of active cuts so one mark counts as one example. It
  starts from the local model's answer to the alert question (`STOP_QUESTION` against `ALERT_BAR`), plus directness,
  first-contact novelty, and smooth participation.
- **Owed** comes from the open reply turn. In a DM it applies to the conversation. Elsewhere it applies to a
  follow-up from that person (person key, falling back to identity), a reply quoting the owed message directly
  or through a chain, or its attached thread. A message outside that turn uses its own prior, so a new
  question addressed to you can matter on its own. A turn cannot affect earlier messages in the same batch.
  Its chance grows with time waited, up to twice its initial value and capped at one.
- **The moment's cost**: what a sound costs now. It starts at one and is dearer while a computer is in use, at night,
  and minutes after another sound. Updates are L2-shrunk toward the start (`MOMENT_LAMBDA = 1.5`) so the cost stays
  calibrated and bounded.

What is lost by waiting is `want × Σ wait_k (1 − 2^(−delay/h_k)) + owed × min(delay, day) / day`. The hub weighs five
steps, each with its delay and its interruption cost (a sound 3 minutes; worth showing within 20 minutes, 55 to 80;
worth showing within 3 hours, 30 to 55; the inbox 8 hours; unread a day); the step picked is the one worth most, and
the number sits within that step's range by how clearly it won. The two middle steps are both **Show**: they keep the
number where it was before the bands were four, so nothing that sounded sounds more or less. There is **no budget**:
nothing caps the sounds a day. With activity logging on, **Sounds today** counts each notification once when at
least one relay accepted a sounding delivery. A silent update or a failed send adds nothing. This measures what the
hub sent. The OS can still silence it. Settings also offers **Less readily / As it learned / More readily**.

Your rules stay absolute: Always alert is 100, Mute 0, List only (and natively muted places) cap strictly at Inbox
(below 30, never pushing to devices), and a message its sender sent silently goes no higher than show. Nothing explores on
sounds: no message is made louder to learn from it. A notification's row keeps its loudest band for an hour for display. Silent
updates leave the phone and desktop sound clocks alone.

[Android](android.md#how-a-message-notification-looks) splits Show for chat at 55. **Regular** (55 and above) gets
a row of its own without sound. **Silent** (below 55) folds into a minimized *N chats* bundle. Both arrive immediately.
Browsers group an app's notifications themselves.

The decision codes stay the tiers' (`push`, `quiet`, `digest`, `drop`): with the scale on, sound is `push`, show
`quiet`, the inbox `digest`, unread `drop`. A message's `triage` carries `loudness`, the number. Its notification details fetch the
whole of it (`GET /api/messages/:id/loudness`: band, parts and reasons).

**Physical value-of-attention engine (`value.ts`, `hindsight.ts`).** By default (`DITHER_VALUE_LIVE !== '0'`),
`decideInterrupt()` decides the four bands (`sound`, `show`, `inbox`, `unread`) directly using physical units: spoilage over
delay in endorsed attention minutes against 100% inferred attention pricing (`lambda >= 1`, `switchMin >= 0.1` from
desktop activity, in-chat state, cyclic time of day, and sound bursts), preference-adjusted worth, and effective
independence (`n_eff`). Desk-softened sounds preserve `deskToast` (phone stays silent, active desktop still toasts).
Active chat use comes from a fresh foreground device heartbeat. A recent visit alone cannot set it. For silent
notifications the model estimates minutes until a tap, message exposure, reply or dismissal separately during app use
and away. For each state it uses up to 100 silent notifications sent between two hours and four weeks ago
(`sent_at` substitutes for a missing in-app `shown_at`). Delays and misses are capped at 45 minutes. The model averages
the loss at each observed delay. Below 30 samples it fills the shortfall with the loss at five minutes during active
app use and 20 minutes away. Sound saves the
difference between this average and the loss at three minutes. This keeps the cost of missed notifications in the
estimate even when most are seen quickly. Sound alerts for chat messages older than 30 minutes (`STALE_SOUND_MS`,
e.g. delivered after an adapter reconnect) downgrade to silent Show while remaining within the 24-hour live window
(`STALE_LIVE_MS`); mail and notices stop notifying altogether past 60 minutes (`MAIL_TRIAGE.freshMs` /
`NOTICE_TRIAGE.freshMs`) and also downgrade Sound alerts past 30 minutes. Even an Always alert rule respects the sound deadline.
The chat worth menu uses a conversation prior from two-way reply share, social closeness bonds, peer-graph
neighbors, and explicit rules/marks (`GET /api/attention/worth/:id`), with zero inbox nagging: the chat top bar shows
the estimated multiplier (`1.2×`, with a subtle `?` only when passive evidence is genuinely ambiguous) and opens a
breakdown where you can optionally rate once to cut uncertainty. When recorded `observation_gap` downtime (`downtime.ts`)
obscures a substantial share of the recent window, `hindsight.ts` discounts passive non-engagement signals, preserves
wider posterior variance, and adds a *Monitoring gap* factor, while `value.ts` dampens chatter-noise penalties so unmonitored periods do not silently suppress notifications. Holding `Shift` in a timeline reveals per-message
interest/triage indicators, groups and channels have a header toggle to fold contiguous runs of quieter messages
(re-using the soft-veil accordion), and raw unread numbers default to quiet dots + `~Nm` time (configurable in Settings
→ Appearance → *Unread badges*). Compare live vs legacy loudness with
`bun scripts/attention-eval.ts --snapshot --ablate --diagnose` and `bun scripts/notif-status.ts --snapshot`.

**Next look went** (2026-11-25). There was a fifth band, 30 to 55, held for one silent bundle when you unlocked the
phone, opened the app or at set times. It is gone, with its unlock and set-time sending and its settings: what fell in
it shows now, minimized. The hub's migration (`bandsWithoutNextLook` in `store.ts`, once) rewrote what was stored as
next look to show: the scale's view on each message (`triage.loud_view`), the old check-ins' bands, the answers'
bands (`attn_answer.band`), and dropped the `next_look` table and the `nextLook` and `times` settings. The model's
targets are kept by answer, not by band, so they needed nothing; the replay reads next look as show.

### Still talking with you

In a group, channel or thread, "you were talking here" is read from the exchange since your last turn, not from the
clock (`packages/hub/src/continuation.ts`). The clock forgot a channel in half an hour (a half-life of 27 minutes
there, 75 in a group of four): an answer to you five hours later in a quiet channel, with nothing between, arrived
as if you had never spoken there; and in a busy one everything stayed loud for half an hour though the talk had moved
on.

A fold over each conversation's messages (`Continuations`, beside the interaction fold in `interact.ts`, warmed from
the last four days) keeps your last turn (your messages ten minutes apart or closer), and for each message from
someone else within three days of it says:

| Fact | What |
| --- | --- |
| `othersSince`, `peopleSince` | messages and people between your turn and it: by far the strongest |
| `interlocutor` | its author is someone you were talking with: you replied to them, wrote within half an hour after them, or they replied to you or into your chain |
| `askedQuestion`, `myTurnReplied` | your turn ended with a question mark (read in SQL; no text reaches the fold); your turn answered someone |
| `replyToMe`, `replyInChain`, `replyElsewhere` | it replies to you; to a reply in your chain; to a message outside it, someone else's exchange |
| `afterLull` | the first message after five quiet minutes: a new topic more often |
| `sinceMine` | how long since your turn: barely matters once the rest is known |

`continuationScore` turns them into the chance you answer it, a logistic model fitted on the backtest below; a reply
to you or a mention is 1. `continuationRecent` maps that chance onto the 0-to-1 participation the loudness weighs
(`part.recent`): 0.06 and below is 0, 0.55 and above is 1, which lines it up with the clock's at equal answer rates
(both answered about 31% of the time between 0.7 and 0.9). A reply to you or a mention are weighed as such elsewhere
(they set want and can-wait on their own), so participation counts only the exchange's shape. Where there is no
turn of yours in the last three days, and in DMs, participation is the clock's as before. A message that carries on
your conversation says so in its reasons, *Carries on your conversation here*, and is read by the local model for
the alert question (participation 0.25 or more), as one the clock thought recent was.

**The backtest** (`scripts/continuation-backtest.ts`, on a copy: `--db <copy>`). Every message from someone else in
a group, channel or thread you wrote in within the last two years (imported history included), within three days of
your last turn: 44,820 on one person's hub (2026-12-01). The label is what you did: your next message came within
three hours and replies to it, or at most two messages came between them; or you reacted to it. The weights were
fitted on messages before 2026-11-04 and tested on the 13,447 after. "Away" is your last message more than 15
minutes before it: there a notification is what would bring you.

| Held out, away | AUC | precision / recall at the clock's volume (24.5 a day) |
| --- | ---: | ---: |
| clock (as before) | 0.681 | 11.5% / 29.7% |
| continuation | 0.887 | 22.0% / 56.6% |

At the bar for asking the local model (participation 0.25), at about the same count a day, it trades 16.6 messages a
day the clock picked that you answered 1.6% of the time for 13.9 a day you answered 18.8% of the time. By shape,
away and not about you, over the whole two years:

| What came between | messages | answered | the clock had it at 0.25 or more |
| --- | ---: | ---: | ---: |
| 0 to 3 messages, under an hour | 1,210 | 35% | 99% |
| 0 to 3 messages, 1 to 6 hours | 1,479 | 34% | 42% |
| 0 to 3 messages, 6 to 24 hours | 1,168 | 31% | 0% |
| 0 to 3 messages, 1 to 3 days | 528 | 41% | 0% |
| 4 to 10 messages | 4,328 | 21% | 29% |
| over 10 messages | 27,927 | 3% | 5% |
| an explicit reply to someone else | 8,316 | 2% | 6% |

The hours do not matter; what came between does. The loudness replay over the last 30 days
(`scripts/loudness-replay.ts`, `--continuation off` for the clock) moves about four messages a day from unread or the inbox
to a silent show (silent shows, once a chat's ten minutes: 36.7 a day against 35.1) and changes no sound; of the
messages you answered within 30 minutes, 79.4% were at show or louder (78.8% by the clock). It replays the local
model's stored answers only, so a message that becomes one to ask cannot sound there; live, it is asked. Limits: the label is an answer, so a message you were glad to read and did not answer counts
as a miss; few channels (45 answered over two years), most of the signal is groups; history imported from before
the hub has no notifications, so it is free of the old model's bias, but the weeks since are not.

### Why, on every message

**More → Notification** replays the arrival with current preferences. Each new decision saves its original
content and topology scores, interruption context, applicable rule and delay costs in `loud_view`. Why and
calibration apply the same calculation to those inputs without rerunning the local judge or sending anything.
A late judgment updates the inputs for replay even when it lowers the score. The initial snapshot remains
available for historical ranking. The reasons include the learned adjustment and its strongest source, grouped
by subject and source. The delivery record still describes what
actually happened. For older rows without replay inputs the hub can only show the recorded explanation.

### Answers

What you say about a message. Each answer changes only the part of the model it names.

| From | Answers |
| --- | --- |
| **More → Notification** on a chat message or its phone sheet | **Thumbs up** or **Thumbs down** on the notification decision |
| A message's bell, menu or the phone's sheet | **Louder**, **Quieter** (for its kind, or for the person or chat) |
| An Android chat notification | **Quieter**, plus **Louder** below Sound |
| A browser notification that sounded | **Worth it**, **Could have waited** |
| A silent browser notification (Show) | **Quieter**, **Louder** |
| A list row | **Quieter**, **Louder** |
| The calibration feed | **Sound**, **Show**, **Inbox**, and what it was wrong about |

On Android, **Quieter** moves a chat down one step from Sound to Regular to Silent to Inbox only.
**Louder** moves it up one step. The phone quietly moves the row after the hub saves the answer. Inbox only
removes it without marking anything read or recording a swipe. Returning to the initial level undoes the correction.
The final choice counts once. The model learns how long similar messages can wait, from minutes for Sound to hours
for Inbox. Moving down leaves the chat's worth alone and scopes background group chatter to that chat. Moving up
also reinforces interest. The calibration feed combines Regular and Silent as Show.

An answer from a browser notification's button takes the notification's place with a silent one: **Noted: Worth it** and what
it changes ("More like this will sound."), which closes itself after four seconds once the hub has the answer, or
**Answer not saved** and why (the hub refused it, or could not be reached), which stays.

Tapping a chat notification opens the chat at that message, highlights it briefly and puts a bell beside it for
that visit. For a grouped notification this is the message that prompted the most recent regular push. A silent
refresh of a capped conversation keeps that target and its feedback buttons while adding later lines. If the chat needs older history to
find it, the app waits for that page before showing messages. If the connection is slow or offline, or the lookup
fails, the saved chat stays available. When a [push copy](#a-copy-in-the-push) appears first, the app keeps the
message in view as newer replies load unless you have already scrolled away.

Opening the chat from the inbox, search or a link leaves the timeline clear, even for messages you already rated.
Hover over a message on desktop to find the bell in its toolbar. On a phone, long-press the message for the
thumbs and **Louder** and **Quieter**.

A ringing bell means Sound, a plain bell means Show, and a crossed-out bell means Inbox or Unread. The icon shows
the hub's decision; once you give feedback, a small corner sub-icon shows what you recorded (**✓** good decision,
sound waves for Sound, **×** for No sound, **↑** Louder, or **↓** Quieter). Device settings and grouped delivery
can still keep a phone quiet.

Click the bell to open its icon picker anchored directly on the current selection — **✓** (Good decision), **🔇**
(No sound), and **↓** (Quieter) on a message that rang, or **🔊** (Sound), **↑** (Louder), **✓** (Good decision),
and **↓** (Quieter) on a silent or unnotified message. Clicking the anchored row once confirms **Good decision**
(or clears the saved feedback); clicking another row switches to it, and dragging or scrolling the bell rolls
through the choices. Choosing **No sound** on a ringing message teaches timing without lowering importance, while
**Quieter** lowers both. A correction or thumb rating replaces the previous quick feedback, including a tap on the
notification. Person and chat preferences stay separate.

Votes stay on the message after you open a notification. Press the same thumb again to undo, or the other to
replace it. Thumbs up reinforces that level. Thumbs down moves Sound toward Show, Show toward Inbox, and Inbox
or Unread toward Show. An explicit rule
wins and the app explains a conflict when you vote. A vote is private and sends no reaction to the network.

The app asks no follow-up questions. Older answers with reasons still train the matching part of the model.
A reason routes the answer: *not this chat* moves only that chat's want, *not this person* the person's, *not this
topic* the words, *it could have waited* and the wait chips only the can-wait part, *a bad moment* only the moment's
cost. On an unaddressed group or channel message (not a direct mention or reply), **Quieter** scopes to that chat's
background chatter (`conv:<id>&!you`), sparing mentions, replies and the sender's direct messages. These answers
also update the old marks so earlier clients can still show and undo them.

### The calibration feed

One page, **Notification calibration** (`#/calibration`, `calfeed.ts`, `CalibrationPane.tsx`), of the one or two
notifications a day most worth asking about, each as it looked, with three answers: **Sound**, **Show**, **Inbox**.
Open it from Settings → Notification feedback → Review past notifications. The inbox shows no reminder or count.

**First, what you say in place.** The model learns from the answers and marks you give where you see a message
(Louder, Quieter, Less like this, Should have alerted, Alert was wrong, a notification's buttons; on chat messages,
notices and mail: [What it learns from](#what-it-learns-from)). The feed asks nothing until there are 20 of them
(`FITTED_AT`; the feed's own answers do not count): at 20, a rate it learns is known to within ±0.22 (95%, at worst),
enough to tell "mostly wanted" from "mostly not"; with fewer it would only ask what it cannot yet use. Until then the
page says how far along it is, with a bar.

**What it asks about.** Most cards come from notifications that reached a device or sounds that were held
back. Once a week at most, the feed can spend one of the same daily slots on a quiet chat. It considers recent
Inbox or Unread messages between three hours and two days old in chats with no notification in the last two
weeks. It checks mutes, rules, blocks, held requests, archived chats and forgotten chats or authors both
when drawing a card and when showing it. Self chats, feeds, messages that arrived while you were watching,
previous questions, deleted messages and messages you already rated are excluded. Each chat gets one
candidate before the pool is capped. Returning cards are checked again, ignoring only their own answer
and its mirrored mark. Among chats
with less than half an effective answer for both worth and urgency it picks the largest uncertainty, breaking
ties by recency. This writes only a question. It never sends a trial notification.

**What you did** is read only from signals that are about that one message:

| Signal | What you did |
| --- | --- |
| An answer or mark of yours on it (a notification's buttons, Louder, Quieter, the old marks) | the band it asks for |
| A tap on its notification | within 10 minutes Sound, later Show |
| A reply of yours in its chat within 5 minutes (or from the notification) | Sound |
| A swipe away | Inbox |

Opening the chat later is not one: in a busy group you open it for other messages. With none of these, what you did
is not known: the item is never asked about as a surprise, only by what the model itself expects it cost (below). An
item goes on the feed once what you did is known, or three hours after it came.

**Worth asking** is regret, weighted by what a mistake costs:

```
cost(said, you)  said ↓ / you →   Sound   Show   Inbox
                  Sound              0     0.5    0.6
                  Show               1      0     0.1
                  Inbox              1     0.15    0
regret       = cost(the band it gave, what you did) × (1 − its chance of what you did)
               (what you did unknown: ½ × Σ its chance of each × that one's cost)
worth asking = regret × 2^(−age / 1 day)
```

A sound you needed and did not get costs most, a sound you did not want next, a silent mix-up (shown when the inbox
would do, or the other way) barely: no silent mix-up can reach the bar for a card (0.3). The chances are the loudness
blurred by how few answers there are about that person or chat (a normal spread of 30 points with none, down to 4),
cut at the bands. Live previews use the smaller effective count for worth and urgency. A correction to
urgency alone cannot make the model more confident about worth. At each round (once an hour, and when the page or the inbox row asks) the most worth asking over 0.3
among the last two days become **cards**, at most two in any 24 hours (*Ask me*: never, one a day, up to two); the
rest are kept unseen, scored once. A card is picked outright, so its answer counts once (`cal_item.chance` 1). A card
waits two days; you would hardly remember the moment after that.

Each card draws the notification as you came across it: its picture, network, who, the text and the time, in the
look it had (the phone's shade, or a toast or browser notification). Above it, the cost as a picture and no words: a
bell struck through (a sound you needed), a ringing bell (a sound you did not want) or a quiet row (a silent mix-up),
and a bar as long as the regret. Under each answer a bar, on a fixed scale of 0 to 100%:

- its fill is the chance the model gave that answer, and a whisker how unsure it was;
- **▲** marks what you did, where it is known;
- the underlined answer is what was done (it sounded, showed silently, or sent nothing).

The bars reflect the current estimate. Tapping an answer saves that prediction and shows the updated
chances with a dashed line at the old prediction. The scorecard keeps the original delivery and regret. **What was it wrong about?** then opens six parts: the person, the chat, the topic, can wait, the
moment and the delivery, each with a small bar of which way it pushed this one (from taking that part away). Picking
parts routes the answer to them only and draws the after-bars again: the person moves only worth for that
author, the chat only that chat's, the topic only the words, can wait only the wait, the moment only the moment's
cost, and the delivery (it went to the wrong device, or late) teaches the scale nothing. With no part picked the answer
moves all of them a little. The parts picked are kept with the answer (`attn_answer.parts`). The context line (where
it was seen, whether it sounded, while a computer was in use) and what moved it, by how many points, are under a
closed `<details>`, as is **Open the chat**.

**A past answer comes back once**, as a dashed card a day after you gave it, when the model had given that answer
under 20%: what you said, its guess then and its guess now. **Keep** leaves it learned; **Only that once** says it was a
one-off: it stays in the history but teaches nothing from then on (`attn_answer.until`); **Undo** takes it back, with
the mark it stood as.

One column of cards, on a phone and on a computer. **×** at a card's top right skips it, and so does a swipe of about
100 px sideways, with **Undo** on the toast. On a computer the chosen card has an accent border; × shows on hover,
**1**–**3** answer it, **x** skips it, **j** and **k** move, **w** opens what it was wrong about. Escape goes back, as
everywhere ([desktop.md](desktop.md)). A skip is kept and never counts as an answer. An answer begins decaying when you give it.

Until 2026-11-27 the feed listed every notification of the last three days (cards drawn at random by surprise and
uncertainty, the rest as rows, the ones it was sure of folded), read what you did from opening the chat, and asked
before the model had learned anything.

#### Where you saw it

Each item's look and context line come from what the hub keeps (`seen.ts`): the notification as the hub composed it
(title, body, the grouped lines with who wrote each, the chat, the tier, whether it was meant to sound, whether a
computer was in use; `notification.title`, `body`, `look`, `computer_in_use`, kept 15 days, `WORDS_KEPT`, then
cleared), each push registration it went to (`notification_device`: its label then, the Android app or a browser), and
each device's own word on where it showed it (`notification_event.seen`, codes and ids only):

| | Android app | Web Push (sw.js) | The open page |
|---|---|---|---|
| where | lock screen (keyguard locked), heads-up (an alert with the screen on), shade, or a row of the phone's list | a browser notification | its toast (`inapp`) |
| sound | silent for what is not an alert or under Do Not Disturb; else the ringer: sound, vibrate, silent | as the hub asked (a browser cannot say what the system did) | silent |
| beside it | the tags of our other notifications showing | not known: asking the browser while another push is still being drawn drops that one for good | |
| also | locked, screen on | whether a page of the app was open | |

Then the push it skipped (`push_skip`: watched on a computer, or capped) and the first time you opened its chat after
it came and from which list (`visit.source`, on which device). All of it stays in the hub's database. A demo world
seeds the feed with invented devices and marks (`demo-calibration.ts`): first enough marks to fit the model, then a
sound it missed (shown silently, tapped within a minute) and a sound not wanted (on a laptop, swiped away in seconds)
as cards, a past answer back, and, kept unseen, a silent mix-up, a notification nothing you did says anything about
and a message only ever in the inbox.

### What it learns from

The hub keeps a local `evidence` table. `evidence.ts` translates answers, ratings, marks and notification
outcomes to observations of **worth** (log multiplier), **urgency** (log odds of needing it sooner) or
**timing** (log interruption cost). A chat and a person can both contribute. A topic correction applies to
the words it names. Mail can draw on the thread, linked person, sender and account, and notices on the group
and actor. An unscoped observation splits its weight across related subjects. A scoped correction puts the
whole weight on its target. Selecting several parts of a feed answer shares one weight budget per aspect.
Moving down from Sound reduces urgency, including when you still wanted a silent notification. Choosing
a different explanation replaces the earlier interpretation. A later independent mark replaces a plain
direction answer. Mail session questions record the original message, so later senders in a thread do
not inherit that rating.

`preferences.ts` starts each correction at zero with variance 0.49. A row contributes precision
`weight × 2^(−age / 60 days)`. The posterior mean is the sum of precision times value divided by total
precision, including the prior. Directional corrections apply in time order. If a downward target would
raise an already lower estimate, it adds confidence at that estimate. The same rule applies in reverse for
an upward target. The variance is the reciprocal of total precision. Four units of evidence
precision count as one effective answer. The conversation worth menu uses a conversation-specific prior
with the same estimator. A reply can modestly raise worth (0.25 precision) and a dismissal can lower it
(0.1). Even together, passive signals are capped at one unit per estimate. A deliberate answer normally
contributes four. Reading, dwelling and opening alone never raise worth. A tap or confirmed foreground
exposure can inform timing. The general switch cost applies everywhere, with a separate additive
adjustment at the desk. Only observations already made and still in effect count. Inbox opens and
replies still train the separate [inbox ranker](inbox.md).

**Forget** sets `revoked_at` for the selected subject, aspect or answer and invalidates cached observations
immediately. The other subjects stay independent. The exclusion survives restart and applies to later imports.
Allowing a factor again respects other exclusions, expired answers, replacements and undo.
Merging people moves their evidence and exclusions together. Splitting moves message evidence with its
author and keeps an existing exclusion on both people until you allow it again.

The original `attn_answer`, `triage`, `session_feedback`, `mail_triage`, `notice` and `notification` records
remain readable and writable by earlier hubs. The first import runs in short background slices. Database
triggers queue subsequent changes, including edits during a code rollback. A unique source key per subject,
aspect and scope lets an interrupted import resume safely. A mark mirroring an answer never votes twice.

### Settings

Settings → Notifications: how readily it sounds, **the computer comes first** (while a computer is in use, a chat
open and read there sends nothing to the phone), how many cards a day open on the calibration feed, a note on people
you're drifting from, and what it learned.

### The replay

`scripts/loudness-replay.ts` runs the scale as it starts (no answers yet) over the last 30 days of a hub's decisions,
on a copy of its database, and writes counts only. On one person's hub (22 days with 50 or more decisions, 632,575
decisions):

| A day | Loudness | Tiers |
| --- | --- | --- |
| Messages that would sound | 4 | 5.8 |
| Sounds on the devices (once a chat's five minutes) | 4 | 3.5 |
| Busiest day's sounds | 9 | 17 |

Of the 1,056 messages answered within 30 minutes, the scale put 84.7% at show or louder; the tiers made 82.1% an
alert or a Conversation. Most of the rest are group messages with no Conversation reason, which the tiers miss too.

## Removed: tiers and the phone's list

The older three-tier chat decision engine (`tiers.ts`, `shadow.ts`, `DITHER_ATTENTION`, the Settings list-level slider,
and `PUT /api/triage/level` / `GET /api/triage/shadow`) and the separate phone-list gate (`phonelist.ts`,
`DITHER_PHONE_LIST`, `DITHER_PHONE_LIST_BUDGET`, `phone_episode` / `phone_push` / `phone_snooze`) were removed once
the loudness scale replaced them. Chat, mail, and notices all send only `sound` (`push`) and `show` (`quiet`) to
devices; `inbox` (`digest`) and `unread` (`drop`) stay in the app, with `inbox` rows joining the unified inbox.
Louder / Quieter answers and the Why sheet (`GET /api/messages/:id/loudness`, `POST /api/loudness/answers`) work
identically across chat (`msg_`), mail (`mml_`), and notices (`ntc_`).

Code: `packages/hub/src/triage.ts` (chat decision, rules), `loudness.ts` (the loudness scale, pure),
`loudlearn.ts` (feedback and settings), `calfeed.ts` (the calibration feed), `learn.ts` and `votes.ts`
(shared feature extraction and mail/notices marks), `labels.ts` (outcomes), `interact.ts` (who wrote when),
`delivery.ts` (one notification per conversation), `notify.ts` (sending),
`runtime/notifications.ts` (`judgeLate`), `runtime/create-hub.ts` (`alertJudge`),
`attention.ts` and `rank.ts` (the inbox, [inbox.md](inbox.md)), `mail/triage.ts` (mail); `scripts/loudness-replay.ts`
and `scripts/unified-value-replay.ts` (offline replays); `packages/web/src/ui/Loudness.tsx`, `ui/HowItSorts.tsx`, `src/worker/sw.ts`;
`apps/android/.../Notifications.kt` ([android.md](android.md)).

## The decision

For every new live message from someone else, in this order (`triage.ts`, `Triage.decide`):

1. **Silent**, when its place is muted (a rule of Mute on the conversation or on anything above it) or it is in a
   message request you have not accepted. Nothing more is worked out, and such a decision cannot be marked.
2. **An alert by rule**, when its author is a person set to Always alert, or its place is set to Always alert. No
   chance decides, and the local model is not asked. A keyword is not such a rule: it makes the message about you
   ([Rules](#rules), Keywords).
3. **Automatic** uses the value model above. The network's settings, recent participation, who is speaking,
   whether they addressed you and the local urgency estimate all contribute. List only and network mutes cap
   ordinary messages at Inbox. A group set to mentions only has the same cap for unaddressed messages.
   A sender's silent flag caps the result at Show ([rich-messages.md](rich-messages.md)).

The hub stores the decision, its reasons for display and its facts for learning. The inbox uses the stored question
flag to recognize questions in small groups, even when the network would have notified you anyway.

The hub saves each eligible chat message and its pending triage entry together. The **fast pass** runs in arrival
order using rules and available features. It never waits for the local language model or a cold activity scan.
The decision, value, removal of the pending entry, notification state and device jobs commit in one SQLite
transaction. A failure before commit leaves the pending entry for startup. The worker skips deleted messages,
entries older than half an hour and messages older than 24 hours. A repeated callback cannot plan a second alert.

After commit, eligible messages enter a [priority pool](../packages/hub/src/runtime/judge-pool.ts) with two
workers and up to 64 waiting entries. DMs go first, followed by messages addressed to you, mentions, replies,
followed threads, urgent messages and keyword matches. Higher worth goes first within each class. Each group
has one pending slot, including during backoff. The latest eligible message represents the burst, preserving
a targeted message over a subsequent aside. A retry keeps its priority and can displace a lower-priority
message even in a full pool. Each message keeps its own fast decision even if no model answer follows.
A restart resumes durable delivery jobs and discards in-memory model work.

## Conversation

The Conversation, Alert and Importance sections describe the earlier tiers and their replay results.
The four bands above govern live chat delivery.

People talking with you. A rule over who wrote when, never over what was said, and nothing in it is fitted
(`tiers.ts` `conversing`). A message is a Conversation when its place is not kept to the list, it is not from a bot
and not in your notes to self, and the first of these that holds:

| | Its reason |
| --- | --- |
| it is in a DM | A direct message |
| it is in a post you follow: a reply the hub's check found ([feed.md](feed.md#following-a-post)) | A reply to a post you follow |
| it mentions you by name, or a group you are in (a Zulip user group, a Discord role you hold), or replies to your message (`@everyone` does not count) | About you |
| it says one of your keywords ([Rules](#rules)) | Says “…”, one of your keywords |
| you wrote in its chat in the last 24 hours (`TOOK_PART`) | You wrote here in the last day |
| you answer openings there at 10% or more (`ANSWER_RATE` 0.1) | You usually answer here |

A group chat is not a Conversation by being a group: you have to be taking part in it.

**How often you answer** (`interact.ts` `answerRate`). An *opening* is someone else's message after five minutes
without any message in its chat (`OPENING_LULL`), when you had not written there in the 15 minutes before (`ENGAGED`):
someone starting to talk while you were away. It counts as answered when you write there within three hours
(`OPENING_ANSWER`). The rate is

```
answerRate = answered / (openings + 5)
```

with both counts losing half their weight every 30 days (`RATE_HALF_LIFE`), so the last months count most, and with
five openings' worth of "not answered" to begin with (`OPENING_PRIOR`), so one answer in a new chat is 1 in 6 and a
chat you never wrote in is 0. An opening counts only once you answered it or its three hours have passed, so the
rate never includes what was not yet known. Messages that arrive well behind the newest (history being filled in)
open nothing. The hub keeps the tally in memory: the first decision after a start folds the last two months of
messages, about a second on a busy hub, and every later one folds what arrived since.

**How large it is.** A median of 17.5 chats a day were in the Conversation tier (20 at most), with 58.5 silent
updates a day: messages that came after a five-minute lull while you were away. By the first reason that held, a
day: 51 messages in DMs, 2 about you elsewhere, 84 where you had written in the last day, 62 where you usually
answer. Those last two are held to one push per chat per ten minutes
([A Conversation's ten minutes](#one-notification-per-conversation)). When the rate was chosen (an earlier count over the same days, which had 14 chats a day at 0.1), a rate of
0.05 made it 16 and 0.02 made it 19 with twice the silent updates.

## Alert

An alert sounds, so it is kept to what cannot wait. Besides your rules, it comes from one question put to a local
model about the text, set against a bar, and from what your marks taught on top.

**Who is read.** Only a message in the Conversation tier, or one in a place or from a person you marked "should have
alerted" in the last 90 days (`MARKED_FOR`), and only when its place is not kept to the list. A message a rule
already made an alert is not read, and neither is one with no text. That is about 200 messages a day.

**The question** (`triage.ts` `STOP_QUESTION`), asked of the first 500 characters of the message (`JUDGE_CHARS`):

> Does this message need the reader to stop what they are doing and act or reply within the next hour or two?

**What answers it.** jev, the machine's local model service (`~/Projects/jev`, not in this repo; `DITHER_JEV_URL`,
`127.0.0.1:7862` by default). It runs a reranker, a language model asked a yes/no question about a text, and answers
with its chance of "yes" (`POST /v1/judge`). The hub's client refuses an address that is not on this machine or a
private network, so the text goes nowhere else. jev caches its answers by question and text, which is why the
question is a fixed string. Its answers are low and uncalibrated: on real messages 19 in 20 are under about 0.055.
So the answer is not used as a chance. It is set against a bar.

**The bars** (`learn.ts` `ALERT_BAR`): 0.05 in a DM and for a message that mentions you or replies to you, 0.2
elsewhere (a mention of a group you are in too). Before any mark the alert chance is

```
alert = sigmoid(logit(answer) − logit(bar))
```

which is 0.5 exactly at the bar, so a message alerts when the local model's answer reaches its bar. The bars differ
because the same answer means less in a chat you only take part in: with nothing learned, these bars gave 2.6 alert
sounds a day (5 at most, counting one an hour per conversation), 27 alerts in ten days in DMs and messages about you
and 3 in chats you only take part in. With 0.1 for the second bar those 3 are 24. With 0.1 for the first, the 27
are 15. Before the tiers the same days had 25.3 sounds a day. On a made-up set of 76 messages, 14 of them urgent, 13
of the 14 passed 0.05 and 4 of the other 62 did; at 0.2, 4 of the 14 and 1 of the 62. So in a chat you only take part
in, most urgent messages stay silent Conversations until a mark of yours raises them. That is the price of not
sounding many times a day.

**When it is slow or absent.** Each background call has a three-second timeout (`judgeTimeoutMs`).
Timeouts and transport failures retry after 20 seconds, doubling up to five minutes. A message that already
sounded or produced a desktop toast has no further escalation to try. Empty messages, a disabled
model and an empty answer need no retry. Both the original arrival and the message must still be younger than
30 minutes when the answer returns. Shutdown cancels outstanding calls and retry timers.

A fresh answer refines the value and checks current rules, computer use and recent sounds after inference.
The worker checks for a swipe again after warming and before each send, retry or phone handoff.
An increase from Inbox or Show
can produce a Sound through the same durable `NotifyQueue` transaction. A prior Sound or desktop toast cannot
ring again. Read, watched or dismissed messages do not ring on escalation. A silent Show upgrade still respects
the ten-minute group cap. A lower estimate can refine inbox importance while preserving the delivery already
made. If Show and Sound both went out, calibration uses the sounding attempt and the scorecard counts each
attempt in its own tier.

`DITHER_ALERT_MODEL` chooses what reads: `jev` (the default), `keyword` (a demo hub's default, so its world is the
same every time: 0.6 for a text with an urgent word such as "urgent", "asap", "call me" or "tonight", 0.01 without),
or `off` (only your rules alert).

**What it learns** is in [How the chances are learned](#how-the-chances-are-learned): "Should have alerted" and
"Alert was wrong" in full, and a little from what stood. Nothing you do without marking teaches it: answering or
opening something says it mattered, not that it could not wait.

## Importance

The old importance model estimated the chance that you would want to see a message. This section records how it
ranked messages before the list was retired.

**Where it starts** (`learn.ts` `prior`): from the network's own notification setting for the place.

- **0.8** (`NOTIFIED`) where the network itself would have notified you: every message in a place it notifies on
  every message, and a mention of you or of a group you are in, a reply to you or `@everyone` in a place it notifies
  on mentions. A followed Zulip topic with Zulip's followed-topic notifications on is a place that notifies every
  message: it starts here, and like any other it alerts only when the local model says so.
  A message that says one of your keywords starts here too, wherever it is.
- **Otherwise** `0.05 + 0.75 × addressed`, at most 0.6, where `addressed` is triage's own sense of how much the
  message is about you (`Triage.addressed`): from 0.15, mentions you +0.5 (or a group you are in +0.35, or
  `@everyone` +0.2), replies to you +0.4,
  a question to you or in a group chat +0.15, sounds urgent +0.3, a small group of six or fewer +0.1, you wrote there
  in the half hour before +0.25, an announcement channel −0.1.
- **Half** of either from a bot.

What the network would do (`Triage.nativeLevel`) is its own setting for the conversation, then its parent channel,
its categories, its server, as Discord, Element or WhatsApp report them; a mute that has run out no longer counts,
and with several accounts the loudest wins. Where nothing is set it is the network's default: DMs and group chats
notify on every message, channels and threads on mentions. Signal does not say which groups you muted in its app
(signal-cli keeps no group mutes), so every Signal group starts at 0.8 until you say otherwise here.

Before training, the default list included what the network would have notified you about outside Conversations
and a few messages elsewhere that were strongly about you. That was a median of 14.5 chats
a day (22 at most).

**What it learns from**, on top of the start (`votes.ts`, `labels.ts`):

| Example | Says | Weight |
| --- | --- | ---: |
| you marked it "Less like this" | not important | 1, fading as marks do |
| you answered it within three hours, or reacted to it | important | 0.5 |
| you tapped its notification, or opened its chat within a day, and stayed five seconds or more | important | 0.5 |
| a vote from before the tiers: Important or Active | important | 0.5, fading |
| a vote from before the tiers: Digest or Not interesting | not important | 0.5, fading |

"Answered" is your next message in the conversation, credited to the message it replies to, else to the last message
before it. Opening a chat says nothing about a message you watched arrive (you wrote there in the 15 minutes before,
a visit spanned it, or an open page kept its notification to itself); an answer or a reaction still counts. A label
is used only once it could be known: an answer when you wrote it, an open when you opened.

- **Only what you did counts.** Two "you did not" labels exist in `labels.ts` and are switched off (`LABEL_WEIGHTS`:
  `dismissed` 0, `nothing` 0), because the replay showed both make the list worse. With "nothing happened after the
  first message of a burst" as a no, the list held 42 of the 54 chats you opened on a day (43 without it), ranked
  them worse (0.945 against 0.971, as the chance that an opened chat scores above one you left), and at the strictest
  level held 15 where what you did alone holds 30. With "you swiped its list row away and did not open the chat" as a
  no: 42 of 54, and 24 against 30 at the strictest level. A swipe says you read the row, not that it did not matter.
  "Less like this" is the way to say no.
- **Ten per conversation.** Of what you did, the live model takes the newest ten in each conversation
  (`IMPLICIT_PER_PLACE`), so one busy chat cannot outweigh the rest. With everything you did, the list doubled: a
  median of 36 chats a day (68 at most) instead of 17 (25), to hold 50 of the 54 opened instead of 43.
- **Two weeks.** What you did is read from the last 14 days (`IMPLICIT_WINDOW`), again at each daily refit; a mark
  made in between refits on it as last read. Messages you marked are left out of it: the mark says more.

Learned this way from the days before, the list at 0.6 was a median of 17 chats a day (25 at most) and held 43 of the
54 opened; at 0.9 it was about 9 chats a day and still held 30, where the start alone has nothing that high.

## How the chances are learned

This section describes the earlier tier model, retained for the policy page and fallback. For live decisions see [What it learns from](#what-it-learns-from).

Both chances are learned the same way (`learn.ts`). Each is a logistic regression on top of its start:

```
log-odds(chance) = log-odds(start) + the sum of the weights of the message's features
```

with one weight per feature and per chance. The **features** of a message (`features`): its conversation, its author
(their person, else their identity), its server and categories (the three nearest), its network, its shape; flags
(mentions you, `@everyone`, replies to you, a question, sounds urgent, a bot, you had been writing there, an
attachment, a link, long, from someone you have as a person) and, where it says something, their absence; what the
network does there and whether it would notify; each of the conversation, the server and the author together with
whether the message is about you, so "this server, unless it is about you" is one weight; and the words it uses
(distinct, three letters or more, no links, mentions, code or common words), all of a message's words together
counting as one feature.

**Fitting** (`train`) finds the weights that best explain the examples, each example counting by its weight and only
for the chance it says something about, while every weight is held toward zero (L2-regularised logistic regression,
by coordinate Newton steps). It runs again after every mark and once a day, over everything, and takes well under a
second; the daily one first reads again what you did, a few seconds on a busy hub.

**The hierarchy is the penalties** (`lambda`): how firmly each kind of weight is held at zero.

| Feature | Held by | Moves on |
| --- | ---: | --- |
| a conversation | 0.5 | one mark |
| a person; the words | 1 | a few |
| a server or category | 4 | several |
| a network, a shape, a flag | 40 | many |
| "anything" | 80 | very many |

A scope together with "about you" is held half as firmly as the scope alone, so it moves first. So two marks in one
group chat change that chat, not every group chat on its network.

**What kind of model each part is**, and is not:

- **The local model** is a language model run as a yes/no judge, used as it comes. Nothing here fits it. Its answer
  enters only as the start of the alert chance.
- **The alert chance and importance** are each the regression above. They are not a mixture: the start and what was
  learned add up in log-odds, and no single weight says how far to trust the network against your marks. The weights
  per place and person do that job where it matters, one place at a time.
- **Bayesian in one sense only.** Holding a weight toward zero is the same as believing beforehand that it is near
  zero (a Gaussian prior, tighter for a network than for a conversation), and the fit is the single most likely set
  of weights under that belief. The penalties are set by hand, not learned, and no uncertainty is kept. The inbox's
  order is the part that keeps its uncertainty and explores with it ([inbox.md](inbox.md#exploring)).
- **The Conversation rule** is not a model: a decayed count against a fixed bar.
- **Text reaches a language model in one place only**, the alert question. The words of a message as features are
  counted, not read.

**What each chance learns from** (`votes.ts` `examples`):

| | Alert | Importance |
| --- | --- | --- |
| Your marks | "Should have alerted" as yes, "Alert was wrong" as no | "Less like this" as no |
| What you did | nothing | answers, reactions and opens, as yes ([above](#importance)) |
| What stood | an alert the model made that you left unmarked for 12 hours, as yes; a Conversation message it read and did not raise, as no | nothing |
| Votes from before the tiers | nothing: there were no alerts | at half weight |

A mark counts 1 when new, half after three months, and never under a quarter (`voteWeight`). What stood counts 0.05
(`STOOD`), the newest ten of each kind in each conversation, from the last 30 days and only since this hub took up
the tiers; an alert a rule made says nothing of the model and is left out.

**What it learned** is shown in words (`GET /api/triage/policy`, on How it sorts): the strongest weights ("More
likely to alert: In #general · Hub, about you"), with how many marks each was part of; how many marks the model gets
wrong, against how many the starts alone would (`backtest`); when and why it last learned. **Forget** leaves a
feature out of training for good (`POST /api/triage/factors/:key { rejected }`), and *Learn again* undoes it.
`POST /api/triage/policy/relearn` fits again at once.

**How well it is doing** is under it, day by day: the scorecard ([scorecard.md](scorecard.md)) scores each day's
logged chances, the candidate's and the start's against what you did next (notifications followed within 3 hours,
chats opened within a day, quick answers), once the day's outcomes are in.

## Marks

What the tiers learn from. The app's **Louder** and **Quieter** stand as these marks (Louder as "Should have
alerted", Quieter as "Alert was wrong" on an alert and "Less like this" elsewhere), and the route below still takes
them as they were, from a page or a notification shown before the scale: each such mark is kept as an answer the scale
learns from ([What it learns from](#what-it-learns-from)).

- **In the app**, Louder and Quieter on a message (its bell, its menu and the phone's
  long-press sheet). Mail keeps **Less like this**.
- **On the notification itself** (the Android app, and `sw.js` in a browser): the answers in [Answers](#answers). A
  notice keeps the marks: **Not urgent** on an alert, **Should have alerted** on a Conversation, **Less like this**
  and **Should have alerted** on a list row.
- **On How it sorts** (`#/model`; from For you's header, the inbox button's menu and Settings → Notifications),
  which lists the last week under Alerts, Conversations, List and Below the list, one line per conversation with
  its importance, the two toggles and *Why*. The [chat inbox](sync.md#keeping-the-chat-inbox-in-sync) keeps the
  newest 150 Alerts and Conversations together, the 300 most important list messages and the 40 most important
  messages of the last two days that fell below the list. Under the lists it shows what was learned.

One route takes them: `POST /api/messages/:id/feedback`, with `{ alert: true | false | null }`,
`{ less: true | false | null }` or both. Each key given is set and the other stays; `null` (or `less: false`) takes
a mark back. It answers `{ marks, policy }`, the marks as they now stand and the policy after learning from them. A
message's marks come with it (`TriageView.marks`), and its notification details show them with its tier, the reasons, its
importance and, where the local model was asked, its answer and the bar it was set against.

| Mark | Body | Teaches |
| --- | --- | --- |
| Should have alerted | `{ alert: true }` | the alert chance: messages like this one alert. Its place and its author may also alert for the next 90 days, Conversation or not |
| Alert was wrong | `{ alert: false }` | the alert chance: messages like this one do not |
| Less like this | `{ less: true }` | importance: messages like this one matter less |

"Like this one" is the message's features: one mark moves its conversation, and its person, its words and its server
a little, as the penalties allow. The 90 days (`MARKED_FOR`) are there because only Conversation messages are read
for alerts: without them, a mark in a channel you do not take part in would teach weights that are never used. A
place kept to the list still does not alert.

A mark never changes the message it was made on: that message keeps its tier, and the next ones like it land
differently. A mail message takes only "Less like this" ([Mail](#mail)).

## Rules

What you set on a place or a person. No rule is **Automatic**: the tiers decide.

| Rule | `level` | What it does |
| --- | --- | --- |
| **Always alert** | `all` | on a place, every message there is an alert; on a person, every message of theirs is, anywhere that is not muted |
| **List only** | `digest` | on a place: never a Conversation and never an alert by chance. Its messages are on the list or below it, by importance. It does not raise importance |
| **Mute** | `none` | on a place: silent. No notification, no list, the unread badge only |

`PUT /api/rules { scope, target, level }` sets one, with `level: null` for Automatic, and refuses any other level
(`RULE_LEVELS`, `RULE_LABEL` in the protocol). For a place the most specific rule wins: the conversation, its thread
parent, the spaces that contain it (nearest first), its account, its network, everything. The app offers the choice
on a chat and on a server; there is no picker for a whole network or for everything.

- **Mute is absolute.** Not even a keyword or a person set to Always alert gets through a muted place.
- **List only is a cap, not a boost.** A person set to Always alert still alerts there; a keyword there only puts
  the message on the list.
- **On a person**, Always alert is the one rule there is: triage reads no other (`decideByRules`), and
  `PUT /api/rules` refuses any other level on a person or a keyword.
- **Keywords** (`scope: 'keyword'`, level `all`, stored so for older apps): a message that has the word, whole and
  in any case, in what was typed (mention tokens aside) counts as **about you**, like a mention. It never alerts by
  itself. It is a Conversation, its importance starts at 0.8 as if the network had notified you, and the local model
  reads it for urgency like any Conversation, held to the bar of messages not to you (0.20), so a keyword alerts only
  when what was said cannot wait. In a place kept to the list it is a row on the list. Matching is a feature the
  model learns from (`keyword`, "says one of your keywords"), so your marks can move it either way. Keywords used to
  alert outright; a common word or a project's name alerted on every message that said it. Only what a person typed: never a bot's message, a feed's item, or a
  message on a network a machine writes (`MACHINE_WRITTEN` in `triage.ts`: T3 Code's threads, whose agents name the
  repository and its files in every other turn, and calendars, whose reminders alert on their own). Notices
  ([notices.md](notices.md)) keep them: a comment there was typed by someone.
- **An older rule of `mentions`** may still be stored from before the tiers. It reads as "the network notifies only
  mentions here": in that place importance starts at 0.8 only for a mention of you, a reply to you or `@everyone`.
  Where a place's rule is shown it says "Mentions only (older setting)", and it cannot be chosen any more.

**The network's own settings** are not rules of yours, and they feed two things. What the network would notify you
about is where importance starts ([above](#importance)). And a place **muted on its network** (a channel, its
category or its server, a timed mute until it runs out) is kept to the list, as List only is, with the reason
"Muted in Discord: kept to the list"; its importance starts from how much the message is about you.

In a group where the network would stay silent (`notify === false`), ordinary chatter can reach Inbox at most.
Mentions, replies to you, keywords, replies to followed posts and Always alert can still get through.

## One notification per conversation

Triage decides per message; delivery is per conversation (`packages/hub/src/delivery.ts`). A device keeps one
notification for each conversation (its tag is the conversation id), and every push about it carries the
conversation's unread lines, so the notification grows instead of being replaced by the latest message.

- **Who gets what** (`notify.ts` `Notifier.message`). Sound goes to eligible devices and open pages. Show goes
  silently to phones and updates open pages. A Sound softened to Show by desktop use can still toast there
  (`deskToast`). Inbox and Unread chat messages stay in the app. When a browser or Android app renews a subscription,
  it supplies the old endpoint so the hub can carry over the label, device association, rules and clear support.
  The hub checks device exclusions again after loading pictures and tracks a pending delivery through renewal
  so a later read clears the notification on the replacement registration.
- **What a push carries**, besides `title`, `body`, `icon` and the rest: `tier` (`push`, `quiet` or `digest`),
  `importance` (0 to 1, where known), `messageId` (for feedback), `lines` (up to six messages from others since
  you last read the conversation or wrote there, with Signal using only the last read), `icons` (a picture per
  author `key`), `count` (unread from others), `conv` (`{ title, shape: 'direct' | 'group' | 'channel', icon }`),
  `sender` (`{ name, key, icon }`), and `alert`. A channel uses its server's icon. Lines at Inbox or above appear
  oldest first through the newest displayed message. Each carries `{ author, key, body, ts }`, with mentions
  and channels shown as names. The oldest lines go first when the push would pass about 3.5 KB. Older apps
  read `level`, either `push` (an alert) or `quiet` (everything silent). Newer apps read `tier` and fall back
  to `level` when the hub omits it.
- **A row keeps its highest tier.** The push's `tier` is the highest among the lines it shows (`Grouped.tier`), not
  only this message's: a list message in a channel where a mention of you is still unread updates that Conversation
  row, it does not turn it into a list row, and a later message in a chat with an unread alert leaves it an alert's
  row. Only this message's own tier decides whether it sounds and which devices get it.
- **When it sounds** (`alert`). Phones and desktops each sound after a five-minute lull in Sound messages for
  that class. Each eligible Sound restarts its clock, including one folded into the burst. A mention or reply can
  break through, with repeats by the same sender silent for 45 seconds. Always alert bypasses both limits.
  With *the computer comes first*, a computer in use silences phones without starting or extending their burst.
  A Show update never extends either clock. The hub reserves the phone burst in memory while the relay
  answers. Only acceptance advances its saved clock and sender history. A failed attempt leaves the next
  fresh Sound eligible.
- **Updates in flight.** A browser or Android device checks the row's timestamp immediately before posting.
  An older update cannot replace a newer visible row. At equal timestamps a Sound can upgrade a silent row,
  and a silent update leaves an existing Sound and its actions intact. A browser satisfies the push requirement with the same
  short-lived silent notification it uses after a read. An older push dropped this way leaves the newer row
  tracked for read clears. When a late decision escalates a message, the notification keeps the most recent
  displayed lines and timestamp while the earlier message still triggers the alert. In that case `messageId`
  identifies the trigger for feedback, and `seenMessageId` identifies the newest line for an inline reply's
  `seenUpTo`. A read during delivery triggers another clear after acceptance, including for notices.
- **One in-app banner per chat or email thread.** A new alert or a silent follow-up to an alert updates the banner
  in place and restarts its timer. Entering a chat or returning to its tab clears the banners for the conversations
  it shows. Opening a person's chat through one email also clears banners for the other threads and direct messages
  shown there. A filtered chat or a channel showing only its own messages leaves other banners alone. Overlapping
  Calendar reminders keep separate banners until you open the Calendar chat. Saved reminders, held summaries
  and notices stay separate from message updates.
- **Read here, not pushed there** (`server.ts` `watched` and `watchedOnPhone`). A message's push is not sent at all
  while its chat is open at its newest message on a computer in use (when *computer comes first* is on) or on a phone
  in use, unless a rule of yours made it an alert (Always alert). Each page reports both its live active state and its
  watched chats over its socket (`{ t: 'watching', device, label, active, conversationIds }`, `P.ClientWatching`, from
  `activity.ts` `sayWatching` / `noteNewest`) whenever focus, active status or watched chats change, on each new
  socket, and every 30 s (`WATCH_EVERY`) while active; the hub forgets it after a minute without word or when the
  socket closes. Each skip is logged (`push_skip`, `why` `watched`,
  [activity.md](activity.md#push_skip-pushes-not-sent)).
- **A Conversation's ten minutes** (`CONVERSATION_EVERY`, `delivery.ts` `capped`). A silent Conversation that is not
  in a DM and not about you (not a mention of you, a reply to you, one of your keywords or a reply to a post you
  follow), that is, one there because you wrote in its chat in the last day or usually answer there, is not pushed
  when any push about its chat went out in the last ten minutes. The hub keeps the newest held message and sets
  `flush_at` to the end of those ten minutes. More messages do not move the deadline. If no regular push has covered
  it by then and it is still unread, the hub rebuilds one silent update for eligible phones. Reading the chat
  ends the ten minutes, so the next message can push at once. DMs, messages
  about you and alerts are never held. Each held one is logged (`push_skip`, `why` `capped`).
  Why: on 2026-11-15 one Discord channel you had written in pushed 1,155 times ("You wrote here in the last day"),
  and on 2026-11-23 four Signal groups 1,102 times, for the same reason. Replayed over the two weeks to 2026-11-24
  (5,918 pushes; a chat's ten minutes ended by a visit to it, standing in for a read), Conversation pushes went from
  352 a day (median 151, 1,366 at most) to 105 (median 79, 197 at most), and all pushes from 423 a day to 176. Of
  582 times a chat was opened after a push, none would have lost its only push; with no read ending the ten minutes
  it would have been 25. Five minutes kept 120 a day, fifteen 98 and thirty 90: past ten little more goes.
- **Updating a conversation already on Android.** When an otherwise eligible Show is held by those ten minutes,
  the hub collects follow-ups for five seconds. On the next five-second read sweep it sends the latest unread
  lines and a push copy, then at most one update per 30 seconds of continuing chatter. A regular push supersedes
  queued updates. Reads, watches, device rules and the registration's active row are checked again. These updates
  use normal urgency, a separate relay topic and a 60-second lifetime. They do not create an alert, change the
  quiet period, or count as another notification decision. A successful update extends the read marker used for
  clearing. Only an app advertising `notifications.refresh` gets them. The phone requires the row to still be
  present, with the original timestamp and an older last line. It reuses the tap, reply and feedback actions.
- **Read elsewhere, gone here.** A notification closes on every device once its chat is read anywhere: open pages,
  the Android app and, within limits, desktop browsers ([below](#read-elsewhere-gone-here)).
- **Seen.** Swiping a notification away is reported as `dismissed` (`POST /api/activity/notifications`), and the hub
  reads that as seen: the conversation stays unread, but its place at the top, its boost and its importance stop
  counting in the inbox until something new arrives ([inbox.md](inbox.md#unread-alerts-and-importance)).
- **In a browser** (`sw.js`): the lines become the body (`Author: text` in groups), a group's title counts them, and
  `renotify`/`silent` follow `alert`. When a push arrives while a window of the app is already focused and visible, the
  worker still calls `showNotification` (so Safari does not revoke the subscription) but passes `alert: false` before
  closing it, so it never chimes on an open tab. The icon is `conv.icon` for a group or channel (as on Android), else
  the sender's `icon`; with neither, the first letter of the title on a grey disc. A Discord group without a picture of
  its own has the default one Discord's client shows for it (the extractor reads it from the client). Its data keeps
  `ts`, the newest message it shows (the push's `ts`, else its last line's), so a clear closes it only up to where the
  chat was read, and `keep` when no read may close it ([below](#read-elsewhere-gone-here)). Non-push desktop
  notifications from open pages carry `ts` and `alert` as well, and fallback `new Notification()` instances are tracked
  so reads close them too (`shade.ts` `trackNotification`).
- **On Android**: see [android.md](android.md).
- **Pictures arrive first.** Before a push goes, the hub fetches the pictures it names into its media cache, waiting
  3 s at most, since the device fetches them while it draws the notification and a busy hub could take longer than
  that for one it had never seen. The Android app keeps the last 300 on disk, fetches a push's at once, and waits 8 s.

### Delivery after a restart

Each chat, mail thread or notice group has a tag. Its `notify_state` row records a monotonically increasing
revision, the trigger and newest displayed timestamps, band, read position, separate phone and computer burst
clocks, and any pending refresh or handoff. The separate `alert_id` retains the newest Sound trigger across
quieter previews so the unread alert stays pinned in the inbox. The hub rebuilds the preview from the current unread lines. The
delivery tables hold no copy of the text. These records work with activity logging disabled.

`notify_job` has one row per push registration and tag. A newer send replaces a queued send. If the older
send still owes a Sound, a silent replacement carries the original message ID, revision, deadline, mention
status and forced-rule exemption. If a preview is deleted or read, the worker can fall back to the trigger
and its original activity record. A weaker Sound at the desk preserves a pending mention or forced alert.
Handoffs check the Sound revision each phone accepted, even for messages with matching timestamps.
They include lines through the newest Android refresh, including one accepted while pictures loaded.
If that line is deleted, the replacement keeps the displayed timestamp until the remaining lines are read.
Renewing a subscription moves the pending jobs with its settings. Removing it drops its jobs. Live page events, the
optional plain-text topic, held reminders, calls and request notifications keep their direct delivery paths.

One worker (`notify-queue.ts`) handles up to six registrations or browser clear batches at once. It wakes at
startup, on enqueue, read and presence changes, and at the next retry, trailing update or desktop idle deadline.
After warming pictures it rechecks the job, read position, device rules, watches and computer use. The relay
gets only the remaining lifetime, ten minutes at most for computers and a day for phones. A chat message
expires after a day, mail and notices after an hour, and sign-in codes after 15 minutes, measured from the
source timestamp. A retry checks the current chat rules, the mail thread's mute and individual message's
read flags, or the notice's current decision and rules. New unread mail or a re-raised notice can move a
group's read watermark back. A failed trailing update or handoff waits five seconds before another attempt.
Other tags and due jobs keep moving.

A Sound becomes silent after 30 minutes even if a retry or newer preview would otherwise extend it. The
browser worker keeps the last sounded revision for up to 128 tags in Cache Storage. Android keeps up to
256 in private preferences. These bounded histories survive dismissal and restart, so retries of a Sound
update the preview silently. A new Sound can still ring at the same message timestamp. Signing out clears
the browser's saved and in-memory Sound history.

Network failures, timeouts, HTTP 408, 425, 429 and server errors leave the job in SQLite with an attempt
count, last error and `not_before`. The first retry waits one second. The delay doubles up to five minutes
and stops at expiry. HTTP 404 and 410 remove only the matching registration and keys. Other permanent
client errors retire that job. A registration with no success for a week is retired after at least 20
consecutive failures spanning at least a day. A delayed acknowledgement cannot remove a newer job.

`active_notification` records what each clear-capable registration may be showing and when each phone,
including mobile browsers, last accepted a Sound. Mobile browsers remain ineligible for clear pushes. The hub mirrors
the active tag and its burst clocks there under the empty target so a previous release can resume after
rollback. `Delivery.restore` adopts recent legacy rows and falls back to unread `notification` records from
before that table existed. Active rows are followed for three days.

### Read elsewhere, gone here

The hub reconciles reads on chat changes, at startup and on the five-second sweep covering mail and notices
too. Reading on any device, a receipt from another client or writing there can advance `read_ts`. The same
transaction cancels superseded sends and queues clears for the registrations that received the row. Each clear
carries `upTo`, the newest message the notification showed. The following paths handle those reads.

- **From open pages.** They get the live event `{ t: 'cleared', reads: [{ id, upTo }] }` (of the moment, like
  `typing`: not journaled; also emitted for `call:<id>` when a call stops ringing) and close those notifications up to
  `upTo`, as a clear push does: one showing a newer message stays, even before the page hears of that message. One
  without a time (a page's own) closes unless the page holds something unread there. A page also closes a notification
  whenever it sees a read itself (`packages/web/src/shade.ts`): a chat read at the bottom of its timeline (also one it
  already held as read because another device read it first), an email route's threads (`mth_*`), a mail thread read,
  the last unread notice of a group read, or a call that stops ringing (`ringing.ts`). Inside the Android WebView,
  `shade.ts` forwards clears directly over the `DitherAndroid` bridge (`notifications.clear`). After every catch-up with
  the hub (a start, a reconnect) it goes through `getNotifications()` — and on Android APKs advertising
  `notifications.list`, the native notifications returned over the bridge (`packages/web/src/android.ts`) — and closes
  each it can tell is read: a chat's whose `ts` is at or below the chat's read marker, a mail thread's with nothing
  unread whose `ts` is no newer than the thread's newest message, a group of notices' with nothing unread whose notice
  the page holds as read. Nothing unread is not enough: a notification with no `ts`, or a newer one (an alert that came
  between the catch-up and this tidy), stays. So a browser or phone that was closed or offline while you read elsewhere
  tidies up when the app opens.
- **Never what is kept.** A notification whose data has `keep` is closed by no read, here or elsewhere, by no
  `cleared` and by no clear push: only a tap or a swipe ends it. That is a reminder you set on a network
  (Discord's "Remind me") and held sends (`Notifier.message` kind `held`, which also says
  `keep` on the page's `notify`), and "Reply not sent" and "Reply waiting" (`sw.js` `sendReply`, Android `ReplyReceiver`),
  the only copy of what you typed in the notification. They share their chat's tag and show no message's time.
- **Clear ordering.** A durable clear includes the tag's `revision` alongside `upTo`, including in a browser
  batch. A later revision can show new unread mail or a re-raised notice even at the same timestamp.
  If either side lacks a revision, the timestamp still decides.
- **From the Android app.** A push `{ clear: tag, upTo, revision }` (and any `more` entries) for each read, only to clear-capable
  registrations (`clears: true` on `POST /api/push/subscribe`, the Android app from 0.7) that actually have that tag
  showing up to `upTo` in `active_notification`: devices skipped by device rules, or that already tapped/swiped/replied
  or replaced the tag with a `keep` notification, are not woken unnecessarily. Unconditional clears without `upTo` (such
  as a call that stopped ringing) still go to every clear-capable Android registration. A registration made before an app
  said so keeps its endpoint and so never registers again: the app's page also says it in its device hello (`clears: true`
  on `POST /api/devices/hello`, sent when the app reports version 0.7 or later), which sets it on that endpoint's
  registration. From 0.15 the app drops only the messages at or before `upTo` (a list row's lines too), and closes the
  notification only when none newer than it is left; one that came after the read stays, without sounding again.
  Without `upTo` (a read in the app itself) the whole notification goes, and a kept one (`keep`) stays either way. Older
  apps close the whole notification. To handle pushes delivered out of order or a clear arriving while a background
  thread fetches avatars, the app serializes clear checks against notification posting (`clearLock`), remembers up to
  256 cleared watermarks in SharedPreferences (`cleared-chats`, surviving process restarts) and an in-memory clear
  generation for clears without `upTo`, and suppresses or trims late message renders (`suppressed`). If a locked phone
  still wakes late and reports `shown` for a message in a conversation that was already read after its clear was sent,
  the hub (`clearLateShown` in `packages/hub/src/clears.ts`) sends a targeted catch-up clear (`PushService.clearDevice`)
  back to that device.
- **From desktop browsers with no page in use.** One push to each for everything it shows that was read:
  `{ clear, upTo, revision, more: [{ clear, upTo, revision }, …] }`. In `sw.js` each closes the notification with its tag only when that
  shows nothing newer than `upTo` (its `ts`), so a clear that comes late never closes an alert that came after the
  read; one without `upTo` (from an older hub) closes whatever shows. `sw.js` also remembers recent cleared watermarks
  and unconditional clear generations in memory so a clear arriving ahead of a message push or during avatar fetches
  forces the push silent, closes it immediately, and reports `suppressed`.
- **In-flight send races on the hub.** The worker checks reads after warming pictures and again when the relay
  answers. A read during warm-up cancels the send. Before dispatch the hub records the possible delivery
  so a read can queue a clear even if the hub crashes before the reply. A definite refusal restores the prior
  device row. Shutdown gives the current batch up to two seconds to finish. Startup checks uncertain rows
  against the current read position. If a newer send displaced a failed clear and is then discarded, even
  by a partial read, the hub restores the clear for the older row. Unconfirmed deliveries never make another
  browser clear free. Retries must pass the same budget and open-page checks as the first attempt.

Chromium's `getNotifications()` lists only what it sees on screen, or what was written after the call began: one
written just before it and still on its way to the screen is deleted from the list for good, though it still shows,
and then no read closes it. The worker serializes notification reads and posts across all tags while loading
pictures concurrently. A page's own tidy can still race a worker post. Once the notification is on screen,
`sw.js` marks `dither:shown` with its tag. `scripts/verify-clear.ts` reads the worker's notifications only after
the marks of what it pushed.

A browser must show something for every push (`userVisibleOnly`), and a clear shows nothing, so each browser's rules
decide what one costs, and the hub sends them only where they are cheap or capped:

- **Only what it showed there.** A clear goes only to a registration the hub sent a notification for that tag
  (`active_notification`, kept until it is cleared, tapped, swiped, replaced by a `keep` notification, unsubscribed or
  three days old), and only up to what it showed; never for a calendar reminder or a ring, whose tags are their own. A
  tap, a swipe, a reply or an alert closed at once because the app was in sight (`POST /api/activity/notifications`)
  takes it off `active_notification`, and so does a kept notification (a reminder, a held send) that took
  its place under the same tag.
- **Not to a page in use.** A browser with a live socket for its device (`server.ts` `hasDevice`), or whose page was
  in use in the last two minutes (its device's latest stay with `exit IS NULL`, not closed), gets none: the page closes
  it itself, and it stops counting as showing there. Checking the live socket also works when the activity log is off.
  Most reads at a computer are made in its own page, and would otherwise spend the cap meant for reads on another
  device.
- **Chrome** (an endpoint on `fcm.googleapis.com`, or on `/fcm/send/` at one of the `jmt<N>.google.com` hosts that
  Chrome now gives its subscriptions; nothing else on google.com): a push is free while another of the app's notifications still
  shows there, or the app's tab is in front; otherwise it costs 2 of a budget that earns 12/24 × engagement/100 an
  hour (engagement is Chrome's 0 to 100 for how much the site is used), and with the budget spent Chrome shows its
  own "updated in the background" notification. A clear that closes the last notification there goes at most 2 times
  in 24 hours (`CHROME_COSTLY_PER_DAY`: 4 points a day, which an engagement of 33 earns), and clears of any kind at
  most 6 (`CHROME_PER_DAY`), since "another still shows" is the hub's guess. It counts as still showing only what it
  sent there in the last four hours (`SHOWING_MS`): the system lets older ones go, and "clear all" closes them,
  without a word to the hub. A clear may still close one up to three days old.
- **Firefox** (Mozilla's push service, `*.push.services.mozilla.com`): 3 s after a push with none of the app's
  notifications left showing, the subscription's quota loses 1, and at 0 Firefox drops the subscription without
  telling the site. A push that arrives while a tab of the site is open sets the quota to 16; the first push after a
  visit in the browser's history sets it to min(16, 8 × days since that visit ^ −0.8). The hub cannot see a
  notification swiped away, nor which of its visits the history holds (a tab restored with the session is none), so
  every clear counts, and the count starts again only at a refill it is sure of: a push that reached the browser
  while its page was in use (`refilled_at` on the registration). At most `firefoxAllowance` since then: the quota
  less one, 8 at most and fewer as that gets older (2 after three days, none from about eight and a half). A visit
  since, which may have set the quota by its own age, is younger than the refill and so allows more than the hub does.
  None before the first refill: the first push after a registration sets the quota by the last visit in history,
  which may be days older than the page that registered (a tab restored with the session). Lowering the cap instead
  (to 3) would not be safe: a reset at a visit Firefox did not count can meet a quota already down to 1.
- **Never** Safari (its push service drops all of a site's subscriptions after three pushes that show nothing), any
  other push service (Edge's, ntfy), a phone's browser (its label says Android, iPhone or iPad), or a registration
  whose label says Safari.
- **Ten minutes, per-conversation and clear topics.** A clear lives 600 s at the push service (`TTL`): a browser away
  longer tidies up when the app opens. Desktop browser alerts use the same 600 s `TTL` (`DESKTOP_ALERT_TTL`) so a laptop
  asleep for hours does not wake up to a flood of stale alerts whose clears have already expired (phones and `keep`/test
  pushes keep the default 24-hour TTL). Each conversation has separate Web Push topics for sounding
  (`c_<16-char hash>`) and silent (`q_<16-char hash>`) updates. A silent update cannot displace a pending Sound
  at the relay. Within one topic the relay follows arrival order. Clears use the separate header `Topic: clear` (RFC
  8030: at most 32 URL-safe base64 characters, per subscription), so a clear waiting at the push service is replaced by
  the next one without displacing any chat's alert, and carries everything cleared in the last ten minutes (`more`, 40
  tags at most). A push service that ignores the topic delivers each clear, and the hub has counted each one against the
  cap.
- **Stale wake-up check.** When a regular push arrives in `sw.js` or the Android app (`Notifications.kt`) with a newest
  message at least 30 s old (for instance, after a laptop wakes from sleep or a delayed relay delivery), the device
  briefly asks `GET /api/push/still-unread?tag=…&ts=…` (1.5 s timeout, failing open if offline) before making noise. If
  the conversation was already read past `ts`, it suppresses the notification without buzzing. Open pages also skip
  in-app toasts (`showsHere` in `client/navigation.ts`) when they already hold the conversation as read past `ev.ts`.
- **Live incoming-call log lines.** Incoming call offers and Discord's *Call going on* entries (`kind: 'call'`)
  triage as `silent` even when the entry arrives before the dedicated ring notification. Missed calls still
  triage normally.
- **Counted before it goes,** so a slow push service cannot let two clears past one cap; one the push service did not
  take is not counted and its notification is still known to show. What an alert shows is noted as each browser's
  push is taken, not once every push server has answered, so a tap or a swipe reported meanwhile is not lost.

### A copy in the push

A message's push carries a copy of the message and where its conversation stands (`arrived`, protocol
`PushArrived`, hub `src/arrived.ts`), so that tapping the notification opens a chat that already has it, before
the hub answers and offline too. Without it, the app started from its snapshot (docs/android.md, "Starting fast"),
which can be hours old, and the message showed only once the catch-up came back.

- **What goes**: the message without embeds, reactions or the optional extras; its attachments only when they fit; the
  conversation's last message, its time and each account's unread and mention counts, as the hub has them when it
  sends. Only beside the notification's own fields, within 3,900 bytes of JSON (a push's encrypted record is at most
  4,096). After fitting the full copy, the hub works backward from the target and includes up to three preceding
  texts in chronological order (`before`). It stops at a deleted or disappearing message, an attachment, a non-text
  message or one that would exceed the limit. If the target itself does not fit, its attachments go first, then
  the body is cut to the longest that fits. Either change marks the copy as incomplete (`cut`, shown with "…").
  With less than 40 characters left, or a message of attachments alone that do not fit,
  no copy goes. The list's preview of the same message carries no text of its own when it would repeat the body: the
  device fills it in. Held pushes (reminders, summaries) and disappearing messages carry no copy. The plain-text ntfy topic never carries it.
- **Kept on the device**: the service worker (`src/worker/sw.ts`) keeps each copy, and each read elsewhere a clear push
  carries (one per conversation, the furthest; a clear without `upTo` is the hub taking a phone-list row back, not a
  read, and is not kept), in IndexedDB `dither-arrived`. It keeps the copy before anything else the push does, so a hub
  that never answers the push's own requests (a phone off its network) cannot cut it short; those requests give up
  after ten seconds. The Android app, which has no service worker push, keeps the same records in a file
  (`Arrived.kt`, read and written off the main thread) and hands them to each page that says hello. Both also hand
  each new one to a page that is open. At most 300, none older than three days, here or when shown. Signing out, or
  a 401 asking to sign in, deletes them, in the app too.
- **Shown as a layer** (`packages/web/src/arrived.ts`): a start from the snapshot lays them over it, and an
  already-open page whose live socket dropped accepts new push copies again until the next catch-up replaces them. A
  message no newer than the snapshot's (or page's) last one in its conversation is left out; a conversation's row takes
  the newest push's state; a read elsewhere after that push, up to its last message, leaves it read. The copies go in
  the timelines and the inbox. Preceding texts appear only when viewing the tapped message and never replace
  a row already held. Earlier messages may still be missing until the hub
  is back. A line above each group of copies marks the possible gap. On a phone it says **Earlier messages may be
  missing** and adds **Offline** if the connection stays down. If the group starts at the first unread message,
  the warning takes the place of **New** until sync confirms where the unread messages start. A copy
  changed in place (a reaction, a mark) stays one. A row the hub's own data replaced while the layer shows (frames
  released after a failed catch-up) is left to the hub from then on.
- **Opening on a tap.** The preview combines preceding texts from overlapping pushes in message order, with
  one row per ID. A gap in live arrival numbers can mark a missing interval between copies. An
  [early Android response](android.md#starting-fast) can show real replies before the full page arrives.
  When the last row is current, the chat opens by the composer. When the hub knows more follows the window,
  the chat makes room below the target. With only an older preview, a line says “Checking for replies…”
  after an hour in a DM, two minutes in a group or 30 seconds in a channel. One or two other messages in
  the preceding two minutes halve or divide that time by three. These estimates affect layout only.
  Once you scroll, the app stops repositioning the target. Only the synced page can mark the chat read.
- **Never data**: nothing of the layer is saved (the snapshot is not written while it shows), a timeline's catch-up
  asks from the newest message the hub sent, not from a copy, and the layer is taken away whole right before the
  hub's answer is applied, in the same task: each row it changed gets its object from before back (unless something
  else replaced it meanwhile), and copies the hub's own messages have not replaced leave the timelines and the inbox;
  what they pushed off the end of a full inbox comes back. A chat still loading its own page (the one a notification
  opened) keeps its copies until that page comes, so the message does not leave and come back. The hub's absolute
  counts then stand, so nothing is counted twice, and a copy of a message the hub no longer has (deleted meanwhile)
  goes.
- **Then deleted**: each time the hub catches the app up, the records kept before that request was made go, from the
  worker's store and the app's (`arrived.done`). One that came while it was asking stays, and the next start leaves it
  out as no newer than its snapshot.
- Sends typed on a copy (a reply to it) wait in the outbox as any offline send does, and go once the hub has
  answered; the copy's id is the message's real id, so a reply quotes it.
- `scripts/verify-arrived.ts` (CI `boot`) checks it end to end in Chromium, `scripts/verify-notification-click.ts`
  (CI `boot`) covers clicking notifications while the app is open (hung outcome POSTs, phone instant pager snap,
  hidden-tab live `notify` warming, skipping `/calendar/` tabs, open-page disconnect push overlay + snapshot guard, and
  parallel HTTP chat load over a stalled WebSocket), and `scripts/verify-android-arrived.ts`
  (CI `android-device`) checks it in the Android app on an emulator: the copy kept with the app closed, shown by an
  offline start from the notification's intent, a second push shown by the open page, and both gone with the records
  once the hub answers.

## Mail

New mail from people goes through the same importance model, with the same marks
([mail.md](mail.md#triage-and-notifications-slice-9)): its facts are chat's with network `email` and shape `mail`,
and "Less like this" on someone's mail moves their chats once they are one person. The inbox also rates automated
mail such as invitations. A fresh sign-in code can alert even from a bulk sender. A code or sign-in link appears
only in its own notification, so a replacement never starts with an older code. Mail appears in How it sorts with
an envelope and gets one notification per thread. Device rules apply as they do for chat.

## Notices

What your accounts and services tell you through dither-accounts (GitHub's notifications, the manager's word about an
account that needs you) is triaged with the same model and marks ([notices.md](notices.md)): no Conversation tier;
the chances start from the source's urgency (high: an alert; normal: the local model reads it; low: below the list)
and move with your marks. One notification per group (a repository, an app), opening `#/notices/<id>`.

## Requests

A new friend, follow or join request, an invite, or a message request, from someone you know (they have a person
here, or share a conversation, group or server with the account it came to) notifies once, as a **row on the list**:
silent on phones, nothing on a computer, and no toast in an open page ([add.md](add.md)). It is not a message, so it
has no tier of its own and nothing to mark. Its push carries `tier: 'digest'`, an importance of 0.8 (it sorts as
something the network would have notified you about), `requestId` and no `conversationId`: its own notification (tag
`request:<id>`) that opens `#/requests/<id>`. Strangers' requests only count on the inbox's Requests row. It goes
through `deliverRequest` in main.ts, judged by `packages/hub/src/requestnotify.ts` 20 seconds after it arrives and
only when under two days old. An account, a network or everything set to
Mute, and device rules for its account or network, keep it off. Its activity log kind is `request`.

A request the network filed as spam (Discord's spam folder, `RequestFact.spam`) never notifies, whoever it is from: it
waits last under Requests, under "Filed as spam", and the inbox's Requests row says how many without counting them.

## From the network itself

What a network knows about your attention beyond messages as they come (protocol `attention.ts`; Discord's side in
dither-accounts' docs/chat.md "Attention"). None of it makes the phone sound more often, except a true mention that
arrives a little late.

- **Mentions heard late.** Discord's client does not load every server channel, so a mention in one nobody opened can
  reach the hub only through its own recent-mentions list, which the account asks for after it connects and when its
  notification center says something new came (never more often than every five minutes). Each hit is a message with
  `late` (capability `mentions`). The hub keeps it as it keeps backfill, unread and counted as a mention, so the inbox
  sees it; and while it is younger than ten minutes by its own time (`LATE_NEWS_MS`, `latenews.ts`) it is triaged as a
  live message is, so a mention found a minute late can still be a Conversation or an alert. Older, it never notifies.
  A message the hub already had is never news again. @everyone, @here and role mentions found this way are
  `mentionsAll`, never "about you".
- **@everyone suppressed.** A Discord server set to suppress @everyone and @here, or a Zulip channel or topic with
  wildcard mentions off (`NativeMute.suppressEveryone`), makes an @everyone there something the network would not have
  notified you about, so its importance starts lower (`Triage.suppressesEveryone`). The most specific place that says
  either way decides: the conversation, its parent channel, then its spaces, so a followed Zulip topic whose wildcards
  notify (Zulip's followed-topic setting) counts them in a channel that has them off.
- **Groups you are in.** A mention of a Zulip user group or a Discord role you hold, and not of you by name
  (`MessageFact.mentionsGroup`), is about you (a Conversation) but held to the higher alert bar (0.2), and weighs
  between your name and `@everyone`. A Discord server set to suppress role mentions (`suppressRoles`) makes one
  there something it would not have notified you about. An older extractor sends a role ping as a mention by name.
- **Mutes changed in Discord** come at once: a mute set, changed or cleared in any Discord app, or running out,
  sends the place's fact again; a cleared one carries an empty `mute` (`{}`), which clears the hub's (a fact without
  `mute` leaves it as it was). "Muted on the network" in triage follows.
- **Muted on the network.** A place's About has, under Notifications, the network's own mute beside dither's: "Mute on
  Discord…" for 15 minutes, an hour, 3, 8 or 24 hours, or until turned off, and "Unmute on Discord" while one is on
  (capability `mute`, POST `/api/(conversations|spaces)/:id/native-mute`, `nativemute.ts`). It goes through every
  connected account that sees the place and can, and stops Discord's own apps too. dither's Mute is unchanged: it
  only decides what dither notifies, and the two are separate on purpose.
- **Read positions.** Each account has its own position in a conversation. A local read, a network receipt or
  your own message advances it through the given timestamp, including ties. Signal waits for a local read
  or a linked-device read sync because sending and automatic group updates attributed to you do not start
  incoming disappearing-message timers. A quick reply from a Signal notification leaves earlier messages
  unread until you read them or mark the chat read. A partial read or an older message
  of yours arriving in history leaves later messages unread. The hub counts the other people's messages that
  account saw, excluding deleted messages and backup-only copies. Each account keeps its own mention flags.
  Older network copies use the shared flags as they stood before any new delivery changed them.
  Older backup copies stay excluded until the account receives them from the network. A backup initializes
  the position for a new chat across import batches until a normal read or unread arrival takes over.
  Browsing stored posts creates no unread messages. For a followed post, counting and Mark Unread both
  use the time a check found the reply.
- **Whole chats.** Without an explicit `upToTs`, Mark Read and Mark All Read cover all messages already
  received by each account. When a sender's clock runs fast, the hub records those future-dated messages
  individually. This keeps the position at the hub's current time or the account's existing position,
  whichever is later, so the next reply can still count. A manual rewind makes those messages count again.
- **Network totals.** A receipt with an unread total overrides the local tally at its position. Self history at that same
  position preserves the total. An older positive position and its counts are stale. Matrix and WhatsApp
  can send a count with position zero, which leaves the current position in place. Without a total the
  hub counts locally. If the network omits the number of @everyone-style mentions, the hub counts them
  up to the reported mention total.
- **Marked unread.** Mark Unread on a message (POST `/api/messages/:id/unread`, `unread.ts`) moves the position
  just before its timestamp on every account in the conversation, recounts, and cancels queued reads. The page
  goes back to the inbox so the open chat cannot immediately mark it read. A network can also move its own
  position back with an explicit `manual` read. The hub only sends message IDs the account saw on the network.
  Mark Unread requires the `markUnread` capability. Reads of feeds and unaccepted requests stay local.
- **Many read at once.** Mark all read's paced queue sends an account that can (capability `markReadMany`, Discord's
  bulk ack) up to 50 conversations in one request. A reply to an earlier request cannot consume or penalize its
  replacement. Commands already sent to a network cannot be recalled.

## The feed

A network's notifications about you (X's likes, reposts, replies, mentions, quotes and follows, [feed.md](feed.md))
arrive as messages in a feed conversation. Likes, reposts, follows and anything else X notifies about are **silent**.
A reply, a mention or a quote is kept to the list as List only keeps a place: **at most a silent row on the List**,
never a Conversation or an alert, and the local model is not asked. It starts at the importance of something the
network notified you about. Always alert (on the person or the feed), or a keyword, does not change that, while Mute
silences it. [feed.md](feed.md#notifications) says why.

## Reminders

A calendar reminder from dither-calendar ([calendar.md](calendar.md)) is a message from the calendar in its chat,
marked `extra.reminder`: the calendar says when, and triage makes it an **alert** ("A reminder from Calendar"),
sounding on every device, unless the Calendar chat is muted or List only. Its notification is the Calendar
chat's, like any message's, so reading the chat clears it. Device rules on Calendar (`network:calendar`) keep it off
a device, and Mentions only does too, since a reminder mentions no one. A retried reminder is the same message, and
notifies once. (Before calendar accounts it came as POST /api/calendar/notify, with activity log kind `reminder`.)

## Elsewhere

- **At a computer, the phone stays quiet.** When *the computer comes first* is on and a computer is in use
  (`delivery.ts` `elsewhere`: a desktop socket reporting `active` or `present`, or an unclosed visit with
  `exit IS NULL` in the last two minutes), pushes to phones are silent (`alert: false`) while desktop pushes and open
  pages still keep `alert: true`. A desktop page reports `present` (`deskpresence.ts`) while focused, while visible on
  screen even unfocused (e.g. tiled or on another monitor), for ten minutes after hiding/switching tabs, or whenever
  optional OS idle detection (`IdleDetector`, enabled from Settings → Notifications in Chromium) reports the computer
  unlocked and active in any app; locking the screen or going idle clears `present` immediately, and background
  heartbeats expire after `PRESENT_STALE_MS` (2.5 minutes) if the computer sleeps. While the chat itself is focused and
  open there at its newest message (`active`), nothing is pushed at all unless a rule made it an alert
  ([Read here, not pushed there](#one-notification-per-conversation)).
- **Walking away from the computer.** For a Sound silenced on the phone by computer-first delivery,
  `desk_muted_ts` keeps the original alert time. When the last desktop goes idle or its heartbeat expires,
  the hub queues a sounding phone update if that alert is still unread and less than 30 minutes old. A read
  at the desk cancels the handoff. A silent Show or a desktop-only toast creates no pending Sound.
- **The inbox** ([inbox.md](inbox.md)) puts a conversation with an alert you have not seen first, lifts one with an
  unread Conversation message, and adds the importance of an unread message on the list. Server channels are listed
  while they hold an unread message on the list or above.
- **Device rules** ([devices.md](devices.md)) only take notifications off a device. They change no tier.
- **The activity log** ([activity.md](activity.md)) keeps what became of every notification: what was learned from
  what you did reads it.

## The shadow model

The candidate model and list-level slider were retired with the old tiers. Historical decisions may still carry
shadow scores. Neither a list threshold nor a shadow comparison is exposed in Settings.

## What was removed

With the loudness scale (2026-11):

- **Quiet hours (2026-12)**: retired in favour of the phone/OS's own Do Not Disturb schedule. Removed `quiethours.ts`,
  `GET`/`PUT /api/quiet-hours`, the Settings card, the per-account Discord "Do not disturb during quiet hours" toggle
  (`PUT /api/self/:account/dnd-quiet`), and holding alerts for a morning summary. Old `meta.quiet_hours` /
  `meta.quiet_held` rows and historical `loud_view.parts.quiet` entries are left harmlessly ignored.
- **The marks' buttons**: *Should have alerted*, *Alert was wrong*, *Less like this* on a chat message, and *Not
  urgent* on a notification. Louder and Quieter (and Worth it / Could have waited on a notification) took their place;
  `POST /api/messages/:id/feedback` still takes the marks, and mail keeps Less like this.
- **The tiers' names in the app**, once the scale is on: Alert, Conversation and List are its sound, show and next
  look bands. Their codes stay.

For someone who knew triage before the tiers (2026-11):

- **The four levels** (Important, Active, Digest, Not interesting). Their codes are the tiers' now: `push` is Alert,
  `quiet` Conversation, `digest` List, `drop` Below the list. Important was "worth a buzz" and fired about 64 times
  a day, 25 sounds; an Alert is "cannot wait an hour or two", about 3 sounds a day.
- **The three chances** (`ping`, `active`, `interesting`), their thresholds, and `score` as their mean. There are two
  now, `alert` and `important`, and `score` is the importance.
- **The Smart level**, a local model asked for the chances in places set to Smart (`DITHER_TRIAGE_MODEL`), and the
  **decision prompt** written for it. The score Smart used, how much a message is about you, lives on as part of
  where importance starts. Rules set to Smart were deleted: those places are Automatic.
- **Levels on everything, a network or an account.** The app has no such picker any more. A rule stored at one of
  those scopes is still read if it is Always alert, List only or Mute.
- **The daily digest**: its notification, its setting, `/api/daily-digest` and `P.DailyDigest`. The list on the phone
  is what it was for.
- **Exploration** (`DITHER_TRIAGE_EXPLORE`): no decision is changed to learn from it. `triage.explore` and
  `triage.propensity` stay on old rows.
- **Level votes**: ▲ and ▼ a level, the four-level picker, ✓ Right. Marks replaced them. `TriageView.feedback` still
  carries a vote from before, read-only; nothing writes it.
- **jev's three content questions** (asks something, time-sensitive, plans with you). They fed only the shadow model.
  The one question asked now is the alert's.

## The migration

The first start of a hub with the tiers converts what it has, once (`store.ts` `toTiers`, marked by `tiers_at` in
`meta`). The hub copies the database first, as before any schema change (`MIGRATIONS` 2 to 3,
[deploy.md](deploy.md#backups-and-upkeep)), and the step runs in the migration's one transaction.

| Before | After |
| --- | --- |
| a decision of Important or Active, in a DM or a group chat | Conversation |
| a decision of Important or Active, anywhere else | List |
| a decision of Digest or Not interesting | Below the list |
| silent | silent |
| its Active chance | its importance (`score`) |
| what it was | kept in `triage.was` |
| a vote | kept in `triage.feedback`: half a mark's worth for importance |
| a rule of Smart | deleted: Automatic |
| rules of Every message, Digest only, Nothing | the same rows, now called Always alert, List only, Mute |
| a rule of Mentions | kept as it is ([Rules](#rules)) |
| the daily digest's setting and state | deleted |
| the saved model | started over: it predicted other chances. It learns at once from the old votes, and from what you did at the first tick, within a minute |

No old message becomes an alert, and nothing that stood before the migration counts as an alert you let stand.
Mail's decisions convert the same way, without the Conversation tier: Important and Active mail becomes a list row,
Digest goes below the list (`mail/triage.ts` `toTiers`). The inbox folds every conversation again in the background,
since list rows now count as something waiting (`FEATURE_VERSION` 3).

**The codes were kept on purpose.** `push`, `quiet`, `digest`, `drop` and `silent` mean something new and are spelled
as before, in the database, the API and the push payload. So the schema only gains columns (`was`, `alert_mark`,
`less_mark`, `marked_at`) and the triage table is updated where it stands, not rebuilt; an app that was not updated
still shows everything (it reads `level`, which says `push` for an alert and `quiet` for the rest) and its votes
still land: `{ vote: 'up' }` is read as "should have alerted", `{ vote: 'down' }` as "alert was wrong" on an alert
and "less like this" on anything else; and the build from before the migration can still open the database. The
replay ([triage-replay.md](triage-replay.md)) opens a copy with the hub's own code, so running it is the migration's
dry run.

## API and storage

`POST /api/messages/:id/feedback` (marks), `GET /api/triage/policy`,
`POST /api/triage/policy/relearn`, `POST /api/triage/factors/:key { rejected }`,
`PUT /api/rules`, `GET /api/inbox`, `GET /api/model/scores` ([scorecard.md](scorecard.md)).

The scale: `GET /api/loudness/state` (the mode, your settings, sounds today, cards asked and answered today, what
waits and what it learned), `PUT /api/loudness/prefs`, `GET /api/loudness/feed/count` (`{ pending }`, the row's
count), `GET /api/loudness/feed` (`CalFeedView`: the cards and past answers, and `fitted`: the in-place signals
learned from and how many it needs),
`POST /api/loudness/feed/:id { answer }` (`{ answerId, before, after }`), `POST /api/loudness/feed/:id/parts
{ parts }` (`{ after }`), `POST /api/loudness/feed/:id/settle { settle: keep | once | undo }`,
`POST /api/loudness/feed/:id/skip { skip }`, `POST /api/loudness/answers { messageId, answer, source, scope? }`
(answers `{ answerId }`), `POST /api/loudness/vote { messageId, vote }` (up, down or null to undo), `POST /api/loudness/why { answerId, reason?, wait?, text?, until? }`,
`POST /api/loudness/forget { key, rejected }`, `GET /api/messages/:id/loudness`. Types in
`packages/protocol/src/loudness.ts`.

A message's `triage` (`P.TriageView`): `decision`, `score` (its importance), `reasons`, `decidedBy`, `probs`
(`{ alert, important }`), `judge` (the local model's answer, when it was asked) with `bar` (the bar it was held to), `marks`, `feedback` (a vote from
before the tiers), and `loudness` (0 to 100, where the scale was worked out).

Storage: the scale's number and view in `triage.loud` and `triage.loud_view`; answers in `attn_answer` (never your
words; a feed answer with its `parts` and the `chance` its card was drawn with), the calibration feed in `cal_item`
(each item's kind, chance, surprise, unsure, the model's chances and what it and you did, your answer and the chances
after it, and when a past answer comes back), the old check-ins in `checkin` (history only), what each notification
looked like and where it went in `notification` (`title`, `body`, `look`, `computer_in_use`), `notification_device`
and `notification_event.seen`; the scale's model in `meta` (`attn_model`) and your settings (`attention_prefs`). `triage` (`decision`, `score`, `reasons`, `decided_by`, `facts` as JSON, `probs` and `shadow` as JSON
chances, `alert_mark`, `less_mark`, `marked_at`, `was`, and from before the tiers `feedback`, `explore`,
`propensity`); the models in `meta` (`triage_policy`: `model`, `rejected`, and `candidate` for the shadow);
the migration marker `tiers_at` and the last accepted sound time `last_sound_at` in `meta`. The scorecard lives in
`model_score`. The [delivery queue](#delivery-after-a-restart) uses `notify_state` and `notify_job`.
Per-device rows and the rollback copy of active bursts live in `active_notification`. Browser
clears use `push_clear`, and `push_subscription.refilled_at` tracks the last active Firefox delivery. Triage rows older than 90 days go when nothing can be
learned from them ([deploy.md](deploy.md#backups-and-upkeep)).
