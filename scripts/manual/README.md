# Manual verification scripts

These scripts are **not** run in CI. They live here (and are excluded from `knip.json`'s `entry` list) so they don't keep unused exports alive in `packages/*`, while still being typechecked by `bun run typecheck`.

CI verification scripts stay directly under `scripts/verify-*.ts`.

## External, hardware, live-account, and call probes

These require an external dependency (Matrix testbed, `dither-accounts`, an Android emulator, a desktop helper, a TLS CA cert, or fake audio/video devices):

| Script | What it checks |
|---|---|
| `verify-accounts-matrix.ts` | Moving a Matrix testbed account between hub-local and `dither-accounts` |
| `verify-android-camera.ts` | Native CameraX + Extensions overlay on an Android emulator |
| `verify-approvals.ts` | Approvals flow end-to-end with `dither-ask` |
| `verify-call.ts` | Joining, holding, and leaving a voice call with a fake microphone |
| `verify-call-pair.ts` | Two-device call between a computer browser and an Android emulator/phone |
| `verify-call-window.ts` | Video call window layout against the demo call room with fake media devices |
| `verify-calls-demo.ts` | Two-device demo voice/video call with fake media devices |
| `verify-stage-demo.ts` | Two-device demo stage room with fake media devices |
| `verify-desk.ts` | Desktop helper (`packages/desk`) pairing, link opening, and file opening |
| `verify-devices.ts` | Per-device notification rules and service-worker notification icons |
| `verify-e2ee.ts` | Matrix E2EE recovery and emoji verification through `FlakyProxy` against the local testbed |
| `verify-push.ts` | Browser Web Push subscribe and DevTools push delivery against an HTTPS hub |
| `verify-pwa.ts` | Deployed HTTPS hub PWA installability, manifest, and service worker |
| `verify-telegram-approve.ts` | Approving a Telegram sign-in via a throwaway `dither-accounts` manager |

## Demo-world feature probes

On-demand browser checks against a fresh `--demo` hub (passing as of triage; run by hand when working on the corresponding area):

| Script | What it checks |
|---|---|
| `verify-accounts.ts` | Unified Accounts list (chat, mail, notices) |
| `verify-activity.ts` | Activity log visits, sends, and dwell tracking |
| `verify-activity-chart.ts` | Profile Activity chart (`--adversarial` demo) |
| `verify-add-members.ts` | Adding members to a group |
| `verify-chat-header.ts` | Multi-account chat header routing line (`DITHER_DEMO_SCENARIO=multiaccount`) |
| `verify-clicks.ts` | Button count telemetry setting and reporting |
| `verify-disappearing.ts` | Disappearing messages selector in the composer |
| `verify-feed-networks.ts` | Feed view across Mastodon, Reddit, Lemmy, Substack, Bluesky, and LessWrong |
| `verify-feed-page.ts` | Feed page merging, density, filters, and navigation |
| `verify-follow-post.ts` | Following replies on a feed post |
| `verify-foryou.ts` | For you view and card actions |
| `verify-graph.ts` | People graph page and `/api/graph` privacy (`--adversarial` demo) |
| `verify-groups.ts` | Creating a new group from the command palette |
| `verify-indexing.ts` | Network search ("On the networks") and index jobs |
| `verify-invites.ts` | Invite cards inside messages |
| `verify-mail-keep.ts` | Settings → Indexing → Mail keep-all toggle (`DITHER_DEMO_MAIL_KEEP=1 DITHER_DEMO_MAIL_GMAIL=1`) |
| `verify-mentions.ts` | Composer `@` mention picker |
| `verify-menus.ts` | Desktop right-click menus and forwarding |
| `verify-name-picture.ts` | Choosing a person's name and picture from their profile hero (`multiaccount`) |
| `verify-nicknames.ts` | Per-account nicknames (`DITHER_DEMO_SCENARIO=multiaccount`) |
| `verify-notices.ts` | Notices pane and external notice sources |
| `verify-organize.ts` | Server organization, tooltips, and start screen |
| `verify-panes.ts` | Resizable desktop panel widths |
| `verify-place-keys.ts` | Keyboard shortcuts to places |
| `verify-previews.ts` | Removing link preview embeds |
| `verify-profile-relationships.ts` | Profile Connections across networks |
| `verify-reactions.ts` | Reaction picker layout, emoji rendering, and one-per-person replacement |
| `verify-reply.ts` | Replying from a notification in a real service worker |
| `verify-scorecard.ts` | How it sorts scorecard view |
| `verify-search.ts` | Search operator suggestions, keyboard picking, and results |
| `verify-sends.ts` | Offline/queued send ordering, hub/network ticks, and held sends across restarts (`--stop`/`--start`) |
| `verify-server-channel.ts` | Reopening the last-visited channel in a server |
| `verify-stickers.ts` | Discord stickers, system lines, and composer emoji picker |
| `verify-sync.ts` | Short drop catch-up via `/api/sync` without reloading |
| `verify-uploads.ts` | File upload constraints and composer attachment flow |
| `verify-x-feed.ts` | X notifications feed |

## Demo-world feature probes with drifted assertions

Active-UI probes kept here for manual debugging and incremental repair (not run in CI; most checks pass, with the remaining drifted assertions noted below):

| Script | What it checks | Status |
|---|---|---|
| `verify-add.ts` | Joining invites, Matrix aliases, and adding contacts | known failing (24/25 pass): demo now seeds 6 requests instead of 5 |
| `verify-adversarial.ts` | Adversarial retention gate, 15 s warning timer, and passive member recording | known failing: sidebar click targets old `.conv-row[data-row]` selector |
| `verify-attach.ts` | Phone attachment picker, camera capture, and send screen | known failing (42/43 pass): Discord size-limit warning check returns null |
| `verify-channel-rows.ts` | One inbox row per channel for Zulip/forum threads (`DITHER_DEMO_SCENARIO=zulip`) | known failing (15/18 pass): unread sum, `@` badge text, and `.forum-post` wait |
| `verify-composer.ts` | Phone/desktop composer growth cap and keyboard persistence | known failing (18/19 pass): final timeout assertion |
| `verify-folders.ts` | Nested folders, quiet shelf, and suggested layout (`DITHER_DEMO_SCENARIO=servers`) | known failing (24/25 pass): final phone check after Apply |
| `verify-history.ts` | Message history, kept deleted/disappeared lines, and Forget (`--adversarial`) | known failing (34/35 pass): menu text now includes keyboard shortcut letters |
| `verify-moderation.ts` | Signal group and Discord server moderation controls | known failing: picture button and member-menu lookup drifted |
| `verify-needs-reply.ts` | "Needs a reply" chance hints and calibration block | known failing (6/11 pass): ↩ button title now appends `(D)` shortcut |
| `verify-next-unread.ts` | `n` shortcut, next-unread topic bar, and channel Mark As Read (`DITHER_DEMO_SCENARIO=zulip`) | known failing (11/14 pass): next-channel bar order/click assertion |
| `verify-palette.ts` | Command palette pages, crumbs, and New / Add people flows | known failing (31/32 pass): `New email` now precedes `Add people` and reach-page wait |
| `verify-people-links.ts` | People links, flagged requests, DM banners, and removal | known failing (30/30 pass then timeout): unlinked `.pf-link-row` wait |
| `verify-phone.ts` | Phone layout, touch swipes, sheets, back navigation, keyboard, and image viewer | known failing (38/42 pass): reply-mark target width, Home badge, fast-flick velocity, and removed `.search-filters` |
| `verify-picture.ts` | Profile/group picture viewer and crop editor | known failing (14/16 pass): save/undo picture check and `.pf-avatar-edit` timeout |
| `verify-profile.ts` | Person profile pages, Between you mail, and merge search | known failing (48/48 pass then timeout): `.pf-asking` wait in `mailPeople` |
| `verify-qr.ts` | QR code rendering, jsQR decoding, and scanning | known failing (33/34 pass): Signal username-code hint text changed |
| `verify-reply-marks.ts` | Inbox row ↩ reply-mark gestures on desktop and phone | known failing (31/34 pass then timeout): menu/hover wording and mail chat lookup |
| `verify-requests.ts` | Requests inbox row, grouped cards, and Accept/Decline | known failing (10/11 pass): demo now seeds 6 requests instead of 5 |
| `verify-same-person.ts` | Same person? review modal, picture hashing, and merge flow (`--adversarial`) | known failing (18/18 pass then timeout): people-graph tail expects old `.pg-canvas`/`.pg-showing` |
| `verify-triage.ts` | How it sorts sections, loudness scale, Shift x-ray, and phone badge | known failing (66/69 pass): learned-section placement, phone badge count, and local model bar wording |
| `verify-typing.ts` | Typing indicators in DMs and groups | known failing (15/17 pass): empty typing line height and 4+ typers text |
| `verify-viewers.ts` | Built-in file viewers for text, code, Markdown, JSON, CSV, ZIP, SVG, and PDF | known failing (52/59 pass then timeout): viewer header name/Download check |
| `verify-x-answer.ts` | X post likes, reposts, quotes, replies, and character counter | known failing (36/37 pass): self author shows demo account name instead of `"You"` |
| `verify-x-threads.ts` | X post thread trees, folding, styles, and translation | known failing (55/63 pass then timeout): self author shows demo account name instead of `"You"` |
