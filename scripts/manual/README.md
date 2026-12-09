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
| `verify-invites.ts` | Invite cards inside messages |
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
| `verify-reply.ts` | Replying from a notification in a real service worker |
| `verify-scorecard.ts` | How it sorts scorecard view |
| `verify-search.ts` | Search operator suggestions, keyboard picking, and results |
| `verify-server-channel.ts` | Reopening the last-visited channel in a server |
| `verify-stickers.ts` | Discord stickers, system lines, and composer emoji picker |
| `verify-sync.ts` | Short drop catch-up via `/api/sync` without reloading |
| `verify-uploads.ts` | File upload constraints and composer attachment flow |
| `verify-x-feed.ts` | X notifications feed |
