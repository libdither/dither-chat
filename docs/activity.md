# The activity log: what you open, how you got there, and what notifications led to

Triage decides per message which tier it lands in: an alert, a Conversation, the list, below it, or silent
([notifications.md](notifications.md), `triage.ts`). To learn whether those decisions were right, the hub needs
labelled data: which notifications you opened, how fast, what you did then, and which chats you opened without being
told to. Usage (`place_usage`, [organize.md](organize.md)) only keeps decayed totals per place, so it cannot answer
that. The activity log can. Triage's importance learns from it: a notification you tapped, a chat you opened after a
message and stayed in ([notifications.md](notifications.md#importance), `labels.ts`). The replays read it
([triage-replay.md](triage-replay.md)), and its derived features are available to triage's candidate model and to
the inbox's explanation of a score behind a flag. The inbox's learned order learns from its visits: which
conversations you opened, from which row, and whether you wrote ([inbox.md](inbox.md#a-learned-order)).

Everything stays on the hub. It is not in the sync journal and not sent to other clients ([sync.md](sync.md)).
Devices only send to it.

## What is recorded

**Viewport and search.** While the log is on, the page samples the visible inbox rows and timeline messages at
navigation, scroll, focus and visibility changes and every five seconds. Each stay keeps up to 80 row keys with
positions and 100 message IDs with first appearance, cumulative foreground milliseconds and number of appearances.
The last 16 away intervals and first send use millisecond offsets from the start. A repeated upload replaces the
snapshot. A chat opened through search carries its position in the unfiltered inbox (null if absent) and whether
the result targeted a message. Existing stay fields give the destination and outcome.

A notification records active app use at send time and `visible_at`, the first observed appearance of that message
once its cumulative foreground dwell in a visit reaches one second. Visibility is evidence of exposure only.
The examples export includes milliseconds from display to open, exposure and reply when observed, plus any
current vote with its original decision, count of earlier similar corrections and model component changes.

**Never message text, and never what you typed into search.** Only ids, times, counts and where you came from.

### `visit`: one row per stay on a screen or place

| Column | |
|---|---|
| `id` | made by the device; the device sends the same visit again while it lasts |
| `device`, `device_label` | a random id per install (localStorage), and "Firefox on Linux" / "Android app" |
| `view` | `inbox`, `triage`, `conversation` (any open timeline: DM, group, channel, thread), `space`, `person`, `people`, `profile`, `folder`, `spaces`, `search`, `settings`, `accounts`, `directory`, `mail` (a mail thread's chat, or a person's chat on their email route, with the thread's id as `conversation_id`, since 2026-11-20; the Mail page until 2026-11-23) |
| `conversation_id`, `space_id`, `person_id` | the place: the open conversation, its community, and for a DM the person |
| `start_at`, `end_at` | when the stay began, and when it was last in use |
| `active` | seconds in use, by the usage rules: page visible, window focused, input in the last 5 minutes, at most 30 s per tick |
| `source` | how you got there (below) |
| `push_id` | the notification tapped, for `notification` and `toast` |
| `rank`, `score`, `needs` | from an inbox row: its position (0 = top), its attention score, and whether it needed you (before 2026-11-07, whether it was above the "caught up" line: the same thing) |
| `shadow_rank` | from an inbox row, while the order with mail runs in shadow: where the row would have stood had the inbox been sorted by it (0 = top; [inbox.md](inbox.md#mail-in-the-learned-order), since 2026-11-20) |
| `depth` | the deepest inbox row on screen during the stay (0 = top, counted as `rank` is), when the inbox's list was on screen: how far down you could have looked. A number (since 2026-11-10) |
| `observations` | Foreground viewport samples, search destination, away intervals and first send offset, as described below |
| `read_to_id`, `read_to_ts` | the latest message when the conversation was marked read during the stay |
| `sent`, `reactions`, `history`, `threads`, `attachments` | messages sent, reactions added, older pages loaded, threads and attachments opened |
| `next_view` | where you went next; null while it lasts or when the app went away |
| `closed` | over: no more updates will come |
| `seen_to_ts` | the newest message on screen in the conversation, read or not (its time), when the timeline was at its newest end (since 2026-11-12) |
| `owed_since`, `owed_shown` | the reply you owed there as the stay began (the row's `owedSince`, docs/inbox.md), and whether its row showed ↩ |
| `typed` | edits to the message box during the stay: a count, nothing of what was typed |
| `draft_left` | a draft was left in the message box when the stay ended (or the app went away) |
| `exit` | how it ended: `route` (another place in the app), `hidden` (the app went to the background, and the stay ended there) or `closed` (the page closed) |

`seen_to_ts`, `owed_since`, `typed`, `draft_left` and `exit` tell a stay that saw a reply owed and left it on purpose
from one cut short: the plan is to use them as features that lower the chance of an answer, never as a label that
clears a turn (opened and left is answered about 72% of the time anyway).

### `inbox_action`: what you did to a row

Mark As Read on an inbox row that showed ↩ (a reply you owe) sends `{ id, device, action: 'read', targetKind:
'conversation' | 'mail', targetId, at, owedSince }` to `POST /api/activity/actions`: one per route (or thread) whose
turn it was. A resent one is kept once. Deleted with the log, and kept for its retention.

**Sources.** `notification` (a tap on a push: sw.js or the Android app), `toast` (the in-app notification),
`inbox` (a row of the ranked inbox), `triage` (How it sorts, and Catch up before 2026-11-15), `foryou` (an item of For you, its position as the rank; also the view), `rail` (the rail or the phone's tab bar), `list`
(another sidebar list: a space's channels, People), `search` (a result, or the Ctrl+K switcher), `link` (a link,
mention, reply or thread chip in a timeline), `back`/`forward` (history), `start` (the app opened here), `resume`
(back after 30 minutes away, still here), `other`.

**When a stay is a stay.** A route change closes the current stay and opens one at the new place. Coming back
after more than 30 minutes away (`NEW_VISIT_AFTER`, as for usage) starts a new stay at the same place. A stay is
kept if it was in use for at least 3 s (`VISIT_AFTER`), or a notification led there, or something was done in it.
Passing through on the way elsewhere is not kept.

### `notification` and `notification_event`: every notification, and what came of it

Each notification gets an id when it is sent (`activity.notification` in `notify.ts`): an alert, a Conversation's
silent row, a row on the list, a request, the quiet-hours summary. It rides in the payload as `nid`, with `device`,
the push registration it was sent to, and in the in-app `notify` event. A tap opens the app at a hash carrying it
(`#/inbox/c/<conv>?n=<nid>`), so the page knows which visit it led to. Chat and mail notifications also carry
`nm=<messageId>` so the opened chat scrolls to and flashes the tapped message (and shows the inline feedback bell on
tapped chat messages), even without an activity id. The app
removes both parameters from the address bar. A device opens
from one push only once (`visits.ts` `firstTap`, the last 200 ids in `localStorage`): the Android app's activity, made
again after Android stopped it, starts from the intent that first launched it, so an old push's hash comes back, and
before 2026-11-12 each such start was logged as another tap of that push, a stay of no time (29 of the phone's 81
"tap" visits, from 4 pushes). Now it is a `start`.

`notification` keeps the kind (`message`, `held` for the quiet-hours summary, `request` for a request waiting on you,
docs/add.md; `ring` for a call ringing you, docs/calls.md; rows of kind `digest` are from before the tiers, when a daily digest notification existed), the message and
conversation, the tier of that attempt, when it was sent, how many registrations it went to and how many push
servers took it, the first time any device reported each outcome, and the visit the tap led to. For 15 days
it also keeps the words it went out with
(`title`, `body`, `look`) and whether a computer was in use, for the Notification calibration page
([notifications.md](notifications.md#where-you-saw-it)). `notification_device` keeps each registration it went to,
by its label then. `notification_event` keeps each device's word, once per device and outcome, and with `shown` (or
`inapp`) where and how it showed (`seen`: the surface, sound, locked, screen on, a page open, the tags beside it).

| Outcome | Web Push (sw.js) | Android app |
|---|---|---|
| `delivered` | the worker got the push | the UnifiedPush receiver got it |
| `shown` / `suppressed` | shown, or closed at once because a window was focused | posted, or not because the app was on screen |
| `blocked` | not knowable: a browser with notifications off has no push subscription | notifications are off for the app |
| `inapp` | the open page showed it as a toast (page device id) | same |
| `tapped` | `notificationclick`, and again from the page when it opens | from the page when it opens (the intent carries `?n=`) |
| `dismissed` | `notificationclose`: Chrome fires it for most swipes, Firefox on some systems, Safari not at all, and "clear all" often not. **A missing dismissal means nothing.** | the delete intent: swipes and "clear all"; a tap is not a dismissal |
| `replied` | an answer typed into the notification went out (Chromium only) | same, from the reply action |

Delivery is only confirmed where the device runs code for the push. A push server that took the push
(`accepted`) does not mean it arrived: a phone that is off or a distributor that is not running drops it. Whether it
sounded there (`alert`: an alert starting a burst, a ring, a reminder) is kept with it for the scorecard's
sounds a day ([scorecard.md](scorecard.md#the-cost-side)).

A dismissal is also how the inbox knows you saw a notification without opening its conversation: the conversation
stays unread, and its alert, its boost and its importance stop counting there
([inbox.md](inbox.md#unread-alerts-and-importance)).

### `push_skip`: pushes not sent

A push the hub decided against for a message triage sent on (`activity.skipped` in `notify.ts`,
[notifications.md](notifications.md#one-notification-per-conversation)): `watched`, its chat was open at its newest
message on a computer in use; `capped`, a silent Conversation within its chat's ten minutes; `read`, the conversation
was already read past the message before delivery ran; `stale`, the message was older than 24 hours by its own time. The message, the
conversation, `why` and when: count them with `SELECT why, COUNT(*) FROM push_skip WHERE at >= ? GROUP BY why`. Kept
for the log's retention and deleted with it; nothing is kept while the log is off.

### `triage_input`: what triage knew when it decided

With the flag on (below), the features triage saw are kept with its decision, so training uses what was known then,
not outcomes that came later: `{ conversation, person, x }`, where `x` holds the interaction features as of the
message (`interact.ts`: how often you answer here and after this author, engaged now, time since you last looked,
another device in use, push open rate; docs/notifications.md "The shadow model"). Only the candidate model, which
decides nothing, weighs them.

## How outcomes link

- **Tap → visit.** A visit with `source = 'notification'` (or `toast`) and a `push_id` sets the notification's
  `visit_id` (its first such visit) and its `tapped_at` if no device had said so. Time to tap is `tapped_at - sent_at`.
  A tap while already on that conversation starts a new stay, so it still has a visit; a tap that brought the app
  to the front relabels the stay that had just begun.
- **Opened.** A push counts as opened if it was tapped, or the place was opened by any route within an hour
  (`OPEN_WINDOW`). A push while you were already there (a visit spans its time) is not an example either way.
- **Dwell.** The active seconds of the visit the tap led to, else of the first visit after the push.
- **Reply after open.** A message from you in that conversation within 10 minutes (`REPLY_AFTER`) of opening,
  from any device or network: the hub reads it from the messages, not from the visit.
- **Opened without a push.** Messages from others that triage left below the list (no alert, no Conversation row,
  no list row) are grouped into bursts (a gap of 30 minutes, `BURST_GAP`, or a message in a tier between them ends
  one). A burst was opened anyway if a visit began between its first message and an hour after its last. Bursts you
  were already looking at, and opens that a notification came before, are left out. This is the missed-importance
  signal: places you keep opening unprompted are ones whose messages should perhaps be on the list.

## Derived features

Per place over the last 90 days (`FEATURE_WINDOW`), from `activity.ts` `placeFeatures`. For a DM there is a second
set for the person, over all their DMs on every network. Rates are null with nothing to count, and come with the
counts so a consumer can weigh small numbers (smoothing toward a prior is the consumer's choice).

| Feature | |
|---|---|
| `pushes`, `tapped`, `opened` | pushes sent (minus those while you were there), and of those tapped, and opened by any route within an hour |
| `tapRate`, `openRate` | `tapped / pushes`, `opened / pushes` |
| `medianTimeToOpen` | ms from push to open, of those opened |
| `medianDwell` | active seconds of the visit after an opened push |
| `repliedAfterOpen`, `replyAfterOpenRate` | of opened pushes, those with your message within 10 minutes |
| `unpushedBursts`, `openedWithoutPush`, `openedWithoutPushRate` | bursts nobody was pushed for, and how many you opened within an hour anyway |
| `visits`, `activeSeconds` | stays in the place and their time |

`ActivityStore.features(conversationId)` gives `{ conversation, person }` and caches it for 5 minutes. A busy channel's
90 days are tens of thousands of messages, most of a second to read, so triage uses `featuresSliced`, which reads
them a page at a time with a turn of the hub's event loop between (docs/perf.md, "Live traffic"); the features are
the same. Live triage uses a warm cache immediately. On a miss it proceeds without those optional features.
The hub starts a sliced scan on a later event-loop turn, after the decision and notification have committed. Settings →
Privacy → "What it has learned" shows them for the busiest places; `GET /api/activity/features` returns them.

### Where they plug in

- **Triage**, behind `DITHER_ACTIVITY_FEATURES=1` (or `--activity-features`): `Triage.decide` adds one reason, such
  as "Activity: you opened 4 of 5 pushes, usually within 2 min; replied after 50% of them; opened it unprompted 3 of
  4 times", and the features go with the decision into `triage_input`, with the interaction features (`x`). **Live
  decisions do not change**: only the shadow model uses `x`. Without the flag nothing is computed.
- **Attention**: `Attention.activity` is set, and `GET /api/attention/:id` (`explain`) includes the features. The
  score does not use them yet.

### How a local model would use them

This section is a plan from before the tiers (2026-11), kept for the `AttentionJudge`
([inbox.md](inbox.md#a-local-model-for-needs-a-reply-from-me)), which nothing implements yet. Triage itself took
another road: its importance is a regression learned from these outcomes, and the one thing a local model is asked
is whether a message cannot wait ([notifications.md](notifications.md)). A model asked about a conversation would
get, per candidate message:

1. **Features as context.** A line per place and person: "You open 80% of pushes from here, usually within 2
   minutes, and reply after half of them; you opened it unprompted 3 of 4 times it was not pushed." A low open
   rate with a short dwell says the notifications from here are noise; a high unprompted rate says a place kept to
   the list matters more than its rules say.
2. **Examples from your own history**, not only your marks: the export below gives every triaged message
   with what you did. Pick a few nearest to the message at hand (same place, same person, same shape) with their
   outcome as the label.
3. **Evaluation before trusting it.** Run the model over the exported examples (decisions made before the model
   existed) and compare with the labels: how many pushes it would have dropped that you opened within minutes, and
   how many unprompted opens it would have pushed. Only then let its answers change decisions, and keep the rules'
   floor (people set to Always alert, Mute).

The simplest first use needs no model at all: a place with 20+ notifications and an open rate under 10% could be
suggested for List only, as a suggestion in Settings, never a silent change.

## Exports

Both are JSON lines, downloadable from Settings → Privacy.

- **`GET /api/activity/export`**: the log as kept. A header line `{type: 'activity-log', settings}`, then every
  visit `{type: 'visit', ...}` and every notification `{type: 'notification', ..., events: [{device, event, at}]}`.
- **`GET /api/activity/examples`**: one line per triaged message within retention, for training and evaluating the
  model. Both training and this export prefer a Sound that reached a device over an earlier Show. They keep
  observations such as a display, a tap and the visit it opened from either attempt.
  Each line includes metadata (conversation, network, shape, variant, members, kind, mentions you, replies to you, in a
  thread, bot, starred (`authorStarred`: false for everyone since stars were cleared on 2026-11-10), author's
  person), triage's decision (the tier's code), score (delivery loudness divided by 100), reasons (a model's reason is replaced by
  "Model", since it may paraphrase the message), and `feedback`; `inputs`, what triage knew from the log then (if
  kept); and `outcome`: notified, delivered, shown, suppressed, in-app, tapped, time to tap, dismissed, replied from
  the notification, seen live, opened after, dwell, replied after, and how long it was observed (up to a day). Then a
  `label`:
  - a vote from before the tiers when there is one: `should_push` for Important or Active, `should_not_push` for
    Digest or Not interesting;
  - else `should_push` if you opened it within 15 minutes and replied or stayed 20 s;
  - `should_not_push` if you tapped and left within 5 s, or nothing opened it within a day;
  - null otherwise, and when you were already looking (`seenLive`).

  `feedback` and these weak labels are from before the tiers: `feedback` is the level a message was voted to then,
  and the label answers the old question, whether a message was worth a notification. The marks made since ("should
  have alerted", "alert was wrong", "less like this") are not in this export yet, and triage does not learn from
  these labels: what it learns from what you did is in `labels.ts`. The raw outcome is there to choose other rules.

## Privacy and control

Settings → Privacy → **Keep an activity log** (on by default):

- **Off**: the hub refuses new visits and outcomes, pushes carry no id, devices stop recording and drop what they
  had not sent. What is kept stays until deleted or past retention.
- **Keep it for** 30, 90, 180 days or a year (default). Shortening it deletes the older rows at once. Whatever the
  retention, at most 200,000 visits and 100,000 notifications are kept, oldest first out (`MAX_VISITS`,
  `MAX_NOTIFICATIONS`). Pruning runs at start and at most every 10 minutes as data arrives.
- **Export my activity log** and **Export training examples**: the two files above.
- **Delete activity log…**: everything in `visit`, `notification`, `notification_event`, `notification_device`, `push_skip` and `triage_input`. Usage
  totals, which order the sidebar, are separate and stay ("Reset Usage History…" in the sort menu clears those).
  The inbox's learned order goes back to its prior within half an hour, since what it learned came from the log.

On a device, what is not yet sent waits in localStorage (`dither-chat:activity-outbox`) and goes with the next
batch: every minute and when the page is hidden. The hub keeps the latest snapshot of each visit (counts and times
only grow), so a resent batch changes nothing.

## API

| | |
|---|---|
| `GET /api/activity` | `{ settings, visits, notifications, oldest, featuresInTriage }` |
| `PUT /api/activity/settings` | `{ enabled?, retentionDays? }` (30, 90, 180, 365) |
| `POST /api/activity/visits` | `{ visits: VisitRecord[] }` → `{ applied, enabled }` |
| `POST /api/activity/notifications` | `{ events: [{ id, event, device?, at? }] }` → `{ applied, enabled }` |
| `POST /api/activity/actions` | `{ actions: [{ id, device, action: 'read', targetKind, targetId, at, owedSince? }] }` → `{ applied, enabled }` |
| `GET /api/activity/features` | `?conversation=<id>`: `{ conversation, person }`; without: `{ places }`, the busiest |
| `GET /api/activity/export`, `/examples` | JSON lines, as attachments |
| `DELETE /api/activity` | delete everything |

The code: `packages/hub/src/activity.ts` (store, derivation, exports), `packages/web/src/visits.ts` (the recorder,
pure) and `activity.ts` (wiring), `ui/ActivityLog.tsx`, sw.js, and `Notifications.kt` in the Android app.

## Not done yet

- Live decisions do not use the derived features (`placeFeatures`): only the candidate model sees them, as `x`.
  What importance learns from is the outcomes themselves.
- The Android WebView does not handle `download` links, so the exports are for a browser.
- A visit's `personId` for a DM is filled in from the device's data; on a cold start before the data is there it is
  missing, and the hub matches DMs by conversation instead.
- A push sent by the old plain ntfy topic (`DITHER_NTFY_URL`) carries no id and reports nothing.
