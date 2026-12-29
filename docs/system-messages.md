# Interactive system messages

The sentence a network supplies stays in the conversation, search and previews. A separate control can open one
destination, expand details or ask which account to use. A line with nothing useful to open has no chevron. A
notice never verifies, resets, joins, calls or changes a setting. Those actions stay at the destination, with
its current permissions and confirmations.

## From the network to the timeline

1. In the extractor, add optional `MessageFact.system` alongside the body of a system message. The
   [versioned union](../packages/protocol/src/system.ts) uses native IDs, in the same namespace as the message's
   other references. Preserve existing reply and thread references. A group operation can describe several
   changes in order. Send a count when the identities are private or too numerous to list.
2. The [hub decoder](../packages/hub/src/store/system.ts) checks version, kind, fields and limits. It accepts
   up to 8 KiB, 24 items and 64 named subjects in all. It maps IDs using the delivering network, drops unknown
   fields and marks a partly understood list. Bad extensions leave the message readable. Never store safety
   digits, invitation links, UI commands or copies of other messages here.
3. The hub records a separate observation on each account's existing message_seen row. A backup alone never
   supplies an account choice, a link or its target. Reply, thread and event references belong to their source account.
   A legacy reference is usable only with a single observer. Removing one account never transfers a shared
   reference to another. Luma and Partiful announcements keep their ordinary text and reply handling.
   Only the event link uses the account's observation, including when another account is removed.
   A matching replay can fill missing fields or previously unknown items in their original positions.
   Incompatible targets on one account disable that observation,
   including legacy shortcuts. A metadata update quietly replaces the message, preserving a live
   arrival pending in the same batch. Removal, expiry, moves and changes away from the system kind clear the
   observations. New and old clients can exchange the same message frame.
4. The [web resolver](../packages/web/src/system.ts) uses the visible conversation, account, capabilities and
   available targets. It offers **Seen as** for multiple observations. It never combines their member lists.
   The pinned list and its cache validator also require an original visible to the selected account.
   If that account loses access, its open settings and pins disappear and late responses are ignored.
   The default profile can switch to another account that still belongs to the chat. A frozen chat retains
   its own read-only pins. Open lists drop removed and expired pins, including changes during the initial load.
   An explicit unpin can also remove a pin first seen in Telegram's list. The list keeps the time of its
   original read across edits and cached responses, so a delayed unpin still counts. Reopening a live profile checks older
   pins against the hub, including moves between topics. A reconnect requests a new list even if an older request
   is pending. The new list can restore a re-pinned message. Locally filtered lists lose their cache
   validator so the hub sends the whole list on reopen, even if an unpin was reversed while away.
   Combined chat and email pages check older saved notices against the chat journal on reopen.
   Unavailable targets, stale references and deleted messages lose their actions. The [timeline](../packages/web/src/ui/SystemChanges.tsx)
   fetches retained changes on expansion only. It labels the timer reported by a notice separately from the
   last known timer. A zero timer means off.

## What opens

| Source | Useful destinations |
| --- | --- |
| Signal | Review a changed safety number, open Secure session for an unreadable message, jump to a pin or poll, review a timer, group change or invitation. A completed reset stays quiet. |
| WhatsApp | Members and roles, group name, picture, description and disappearing messages where reported. State-only pins stay in history. |
| Discord | Referenced message, thread, group or channel settings, member and contact profiles. |
| Telegram | Referenced message, member, topic, earlier or replacement group, timer details even without an editor. Forum-wide settings open the parent group. Topic changes open the topic. If the original is unavailable, open the chat’s pinned list or the visible parent forum’s list. |
| X | Known participants, group settings and timer details from structured chat notices. |
| Google Messages | Group or member info where supported. For phone-managed invite links, explain where to manage them. |
| Matrix | An explicit server notice identifies the receiving account. Room state, pins, calls and decryption updates keep their existing surfaces. |
| Messenger, Instagram, Patreon | Keep admin text, mentions, attachments and resolvable replies. Free text alone supplies no destination. |
| Luma, Partiful | Open the event when the message or announcement carries its event reference and there is a single account on that network. Normal chat references still work. |
| Zulip | A moved message can disclose the move time on touch or keyboard. |
| Feed networks and other integrations | Keep existing post, follow, notification, service and approval actions. A feed item never becomes a second timeline notice. |

[Nearby changes](history.md#what-a-line-changed) keep their own evidence. Timing alone cannot tell us who changed
a setting. Signal attributes group differences only from confirmed snapshots. A missed read, a local write
or a tentative membership update needs a clean read before attribution resumes. An older group snapshot
cannot overwrite a more recent read of that group. Single-group commands prefer that newer answer.
If another change arrives without a confirmed read, Signal checks the group again before reporting membership.
Older messages still have their original body and usable references. In an older Signal direct chat
with a known peer, the chat profile also offers **Review safety number**. Imported SMS chats are excluded. The dedicated profile route binds the
identity, direct conversation and account even after a person merge. Both reading and verifying recheck that
scope on the hub. A matching live safety change or a reconnect clears the old digits and any pending
confirmation, then reads the current number again. If another tab reverses a verification while the request
is in flight, the card reads the current state before reporting a result. The extractor compares the displayed
digits again when asked to verify. If verification fails or the
subsequent profile refresh fails, **Reload safety number** reads the current number without repeating the change.

## Extending and testing

Map a new native event to an existing item in its dither-accounts extractor and any matching local adapter.
For a genuinely new kind, update both wire declarations, the hub's allowlist, the resolver and the extractor
fixtures together. Run the accounts contract check against the matching checkout. Keep at least one test for a
missing destination. Hub replay, account boundaries and the UI decision table live in
[system-notices.test.ts](../packages/hub/test/system-notices.test.ts) and [system.test.ts](../packages/web/test/system.test.ts).

For a headless UI check, start a fresh demo hub with `DITHER_DEMO_SCENARIO=notices`. Open the Signal conversation
with Sam. Check the safety disclosure, return from the scoped safety card, jump to the pinned message, open
Disappearing messages from the timer disclosure, and confirm there is no button on the completed reset.
