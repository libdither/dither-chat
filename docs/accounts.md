# Accounts in dither-accounts

[dither-accounts](../../dither-accounts) is one place for signed-in accounts. Its extractors hold each account's
session, apps ask for access, you approve, and its manager routes their calls and the accounts' events between them,
keeping none of it. dither-chat's adapters moved there (`extractors/<kind>`), and this hub is one of its apps.

With `DITHER_ACCOUNTS_URL` set, the hub hands accounts to the manager **one at a time**:

- **Accounts the manager lists for this hub are remote.** Their adapters run under the manager, on the same session
  directories as before (imported in place). Their events reach the hub through the manager and take the same path as
  a local adapter's: ingest, triage, calls. Commands go out as the manager's calls. Starting, stopping, restarting,
  secrets, new accounts and deletions go through its account administration.
- **Every other account runs here, exactly as without the manager.**

Without `DITHER_ACCOUNTS_URL` nothing changes: that is the rollback.

The code is `packages/hub/src/remote.ts`: `RoutedSupervisor` is the hub's `Supervisor` with each method routed by
account. It loads the manager's client from a dither-accounts checkout beside this repo (`DITHER_ACCOUNTS_CLIENT`
overrides the path), so dither-chat does not depend on dither-accounts.

## What the hub asks for

On its first start in this mode, the hub registers as the app `dither-chat` and keeps `{ app, token }` in
`$DITHER_DATA/accounts-app.json` (0600). It asks for four things:

- **`chat` at manage, on all accounts:** read, write and settings.
- **`accounts` at manage, for its chat kinds and `proton`** (`ASKED_KINDS` in remote.ts): add, sign in, start, stop and
  remove the chat accounts it sets up, and Proton Mail accounts (since 2026-11-13; "Adding mail" below). A hub
  registered before a kind asks for it once on its next start (`kindsToAsk`).
- **`mail` at write, on all accounts:** read your email, mark, file and send it ([mail.md](mail.md)). A hub registered
  before mail asks for it once on its next start (`mailToAsk` in remote.ts); Accounts shows whether the request waits
  for you or was declined, with "Ask again".
- **`notifications` at write, on all accounts:** what your accounts and services tell you (GitHub, dither-accounts'
  own word about an account), ranked with your chats, and read there when you read them here
  ([notices.md](notices.md)). Asked once like mail (`noticesToAsk`); an account with both chat and notifications
  sends its events to both.

Approve them on the manager's page or with `bun ~/Projects/dither-accounts/packages/manager/src/cli.ts apps` and
`… approve <request>`.

If the manager forgets the app, the hub registers again on its next start.

## One list

Accounts shows every account the hub uses in one list, whatever it brings here: chats, mail, notices, a calendar. A
row is everything the hub has under one id (protocol `accounts.ts`): the chat account, the mail account, and what the
manager says of it (`ManagedAccountView`: its kind, the interfaces it offers, this hub's grants, whether the hub may run
it). The manager's whole list for this hub, with this hub's requests that wait on its page (`AccessAsk`), reaches the
page as `accountsManager` in the bootstrap, each sync and a live event of that name (`publishManager` in
`accounts-manager.ts`).

- **Feature icons.** A row says what the account does here with a few icons, in a fixed set and order (`FEATURES`):
  chats, mail, calendar, notices, then calls, servers (a network's own word: spaces, communities) and a feed. Chats,
  mail and notices come from grants (and the hub's own chat and mail accounts); calls from the chat account's
  capabilities; servers when it sees a community; a feed when it has a feed conversation (X). A dot on an icon says that
  part stopped (`trouble`, with why). An interface the account offers that the hub uses but has no grant for is a dim
  icon (`off`); its page asks the manager for it on that one account (`POST /api/accounts/:id/ask { interface }`,
  `accounts: [id]`), and the icon says `asked` until you answer on the manager's page, or `denied`. Interfaces the hub
  does not use (Google Calendar, which dither-calendar reads) get no icon.
- **One pill.** The row's status is the worst of its parts (`rowStatus`); a mail account with no access says "No
  access"; an account nothing of which is used here says "Not used" (or "Asked").
- **Its page.** The features again with what each needs, then a section per part: the chat account's (as before), Mail
  (address, access, what is held, sending, changes waiting, "Delete now" once access ended), or a pointer to Notices.
  Restart, Disable, the log, the live view and Remove work for an account with no chats here too, through the manager
  (`managedOnly`), when it lets the hub run that kind; otherwise the page says the manager runs it and links there.
- **Status per interface.** A layer of an account's status may name the one interface that rests on it
  (`StatusLayer.interface`: a Google account's Calendar API is `google.calendar`'s, its Gmail layers `mail`'s). The mail
  side reads only its own and the shared layers (`interfaceTrouble`), so a stopped Calendar API neither marks mail
  broken nor holds its calls.
- **A demo world** has a stand-in manager (`DemoManager`): its mail and notices accounts, a Google account whose mail
  the hub may not read (to ask for), dither-accounts' kinds, and requests that wait. `scripts/manual/verify-accounts.ts` walks
  it in headless Chromium.

## Adding mail

Add account offers the chat networks and the manager's other kinds side by side, each tile with the icons of what an
account of it can do here (`NETWORK_FEATURES`, `kindFeatures`). The kinds come from the manager (`GET
/api/accounts/kinds`, its `kinds` admin action: name, interfaces, add form, whether this hub may add one); a manager
too old to list them leaves a note to add mail on its page.

- **A kind the hub may add** (Proton Mail, once you approve the `accounts` request for `proton`): its own form, from the
  manager's manifest, sent as `form` (`POST /api/accounts/managed { kind, label, form }`); the manager splits it into
  config and the account's secret file and checks it as its own page does. Proton has no fields: the new account asks
  you to sign in in its live view, which its page opens here. It then reads and sends as any mail account.
- **A kind it may not add yet** (IMAP, Google, GitHub): asking (`POST /api/accounts/kinds/:kind/ask`), or the manager's
  page. Either way the account shows up in the list.

## While the hub restarts

The manager keeps running the remote adapters. Their events wait for the hub in the manager's memory, never on disk.
If more wait than the manager keeps (100,000 events or 64 MB), it drops that account's and tells the hub (a gap). The
hub then restarts that adapter, whose fresh snapshot brings back its chats and their state. No snapshot carries the
messages of that time: the hub catches up on them through the account's history ([catch-up.md](catch-up.md)).

Once the manager has handed events over, it keeps no copy and never sends them again, so they are the hub's to keep.
A big batch (a backlog after a gap, a history page) waits in memory while the hub takes turns between accounts.
Each account keeps its own order, including the markers that tell a history fetch its events have committed.
A marker carried over from another run cannot finish a new fetch. Among ready accounts, changes to the same
message, roster or voice channel on the same network keep their arrival order. Replies wait for queued
originals and read markers wait for the chat to exist. An unrelated chat can proceed between roster
chunks while a second snapshot of the same place waits. When a database write is blocked, that account's
remaining events wait together for another try (`packages/hub/src/supervisor.ts`). They keep their place in
the queue and the restart file. Changes to a held message, replies to it and reads of its chat still wait
across accounts. Unrelated work and other accounts' roster snapshots can proceed. A stop therefore:

1. closes the manager's client and stops the adapters it runs itself, so nothing new comes in;
2. applies everything still queued or held, for up to a minute from the signal (the unit sets no `TimeoutStopSec`,
   so systemd allows 90 s);
3. writes whatever is left (time ran out, the database stayed locked) to `<data>/pending-events.ndjson`, private to
   the hub's user, one line per account batch in order, written whole or not at all.

The next start applies that file before any adapter or the manager can send anything, so each account's carried-over
events go in before its newer ones, and removes the file once they are in. The log says how many events were applied
at the stop and how many were carried over. An event that is lost anyway (the file could not be written, a line of it
could not be read) is logged as lost, with counts, and reported to `traces/errors.ndjson`. After 60 blocked retries
the hub saves the queue to the same file and retries that account every 30 s. A failure midway through a large
roster counts even if the first chunk succeeded. Other accounts keep their own retry schedules.

An account that becomes remote while the manager already has it online is also restarted once, for the same reason:
its snapshot went by before the hub could see it.

The hub remembers which accounts the manager ran (`accounts-app.json`). A hub that starts while the manager is down
leaves those alone, so they are offline rather than run twice.

## One process per account

The hub takes `<account dir>/extractor.lock` before it starts an adapter, and so does the manager. Both also refuse
while any live adapter process for the account exists, which covers adapters left behind by a crash.

A refused account says "Not started here: …" on its card and is tried again every 15 s. An adapter from before a crash
that reconnects to the hub is left to run.

## Moving an account

Matrix first, then Signal and WhatsApp, Discord last. The hub must already be a build with this code (`lock.ts`) and
the manager must be running with the hub registered and approved.

```sh
systemctl --user stop dither-chat.service                       # the hub's adapters stop with it
bun ~/Projects/dither-accounts/packages/manager/src/cli.ts import-dither-chat \
    --hub-data ~/Projects/dither-chat/.data --accounts <id>      # in place; the manager starts it
systemctl --user start dither-chat.service                      # the account is remote now, the rest local
```

Check it:
- `cli.ts accounts` shows it online in the manager.
- `ps` shows its process under `dither-accounts/extractors/`, and none under `dither-chat/packages/adapter-`.
- Its card in the hub is online.
- New messages arrive.

The adapter log stays where it was: the account's `adapter.log`, which the manager now writes.

## Networks that run only in dither-accounts

`telegram`, `gmessages` (Google Messages: SMS and RCS through the phone), `messenger`, `instagram` and `x` (X's direct
messages) have no adapter here: their extractors live in dither-accounts (its docs/telegram.md, docs/gmessages.md,
docs/messenger.md and docs/x.md), so they work only in remote mode. Messenger, Instagram and X run the real web app
in a sandboxed browser there; you sign in in its live view, and a new chat with someone starts there too for now. The hub knows
them as networks (labels, addressing a new chat by @username or phone number, the add dialog's fields, the QR, code,
password, emoji and cookie steps of their sign-in).

`t3` is T3 Code's coding threads (dither-accounts' docs/t3.md), on the machine where T3 Code runs: each thread a chat
with its agent (state in the conversation's topic: working, waiting for your answer, finished), its project a space,
and a message sent there the thread's next turn. It has no sign-in, reactions, files or profiles. A new thread starts
in T3 Code for now; it shows up here once it exists.

A hub registered before these kinds existed asks the manager on its next start to manage them too
(`kindsToAsk` in remote.ts): approve that request on the manager's page. A request still open, or one you denied, is
not asked again.

## Approving a Telegram sign-in

Telegram asks a device that is already signed in to approve each new sign-in: the new device shows a QR code, and the
old one scans it. A Telegram account's page here can be that device, so the phone app is not needed. Its **Signed-in
devices** section (`ui/TelegramSignIns.tsx`) uses three account actions of dither-accounts' Telegram extractor (its
docs/telegram.md) through `POST /api/accounts/<id>/action`, and works only while the account is online:

- **Approve a sign-in** opens a scanner: the camera, read by the browser's `BarcodeDetector` where it has one and by
  jsQR (Apache-2.0, a chunk loaded only when a scanner opens) elsewhere; a field to paste the `tg://login?token=…`
  link; or a picture of the code. Only `tg://login?token=` links go further (`tglogin.ts`); any other code is "not a
  Telegram sign-in code". The camera stops when the scanner closes, when a code is read, and while the page is hidden.
- A code read never approves by itself. It leads to a warning: only approve a code your own device is showing you,
  because whoever gets you to scan their code gets your account. Telegram names the other device only after it is
  approved, so the warning can only ask. While this hub's own session is under a day old it also says there is no
  undo yet: Telegram lets only a session a day old sign others out. The approve button arms a second after the
  warning shows, so a tap meant for the step before cannot land on it.
- Approving (`approveLogin {link}`) shows the new session's device, app and place, with **That wasn't me: sign it
  out** (`endSession {hash}`).
- The list (`sessions`) shows each session's device, app, place and when it was last active, this hub's own first and
  marked, with no sign-out. Every other row signs out after a short confirm.

Refusals (expired, already used, not a sign-in, a session too new to end others) are shown as the extractor words
them. `hash` is an opaque string: Telegram's 64-bit ids may be negative. On the Android app the WebView asks for the
camera the way calls do (`MainActivity.onPermissionRequest`). `scripts/manual/verify-telegram-approve.ts` runs all of it
against a throwaway manager with the fake Telegram and a fake camera; never point it at a real account.

## Accounts the manager holds

The page works the same for an account whatever runs it; for one the manager runs:

- **Log and live view.** "Adapter log" asks the manager (`admin log`), and the live view goes through the manager's
  socket for the account (`/consumer/liveview/<id>`, on the hub's token), so both work for an account whose session
  is not in the hub's data.
- **Names and disabling follow both ways.** A rename here tells the manager; a rename or a disable on its page shows
  here. The last rename wins.
- **Not running there.** While the manager reports why it is not running an account, the account here is `error`
  with an attention that starts "Not running in dither-accounts:". It clears when the manager's error does.
- **Leaving the manager's list** (forgotten there, or the hub lost its grant). The hub runs it itself only if its
  session is in the hub's data: its directory holds more than `adapter.log` and `extractor.lock`, as an imported
  account's does. Any other account gets status `error`, "Removed from dither-accounts…". Accounts the manager ran
  before are held to the same rule at startup.
- **Removing it here** keeps its session in dither-accounts unless "Also delete its session" is ticked
  (`DELETE /api/accounts/<id>?purge=1`). The box shows only when the manager holds the session (`managedBy.origin`
  is not `import`), and the manager deletes only directories it made. Deleting a Signal or WhatsApp session does not
  unlink the device on the phone.
- **New accounts while the manager is unreachable** are refused (503, "dither-accounts is not reachable…") rather
  than run here: the manager is where accounts live.
- **Accounts another app or the manager's page added** show here too, under their network, in the first free colour.
- **A calendar account** ([calendar.md](calendar.md)) never goes to the manager: the hub links the calendar at its
  address itself, whether or not the manager is up.

Views say who runs an account: `managedBy` (`{ url, origin }`) on an account the manager lists, and `accountsManager`
in the bootstrap and sync answers. With `DITHER_ACCOUNTS_PUBLIC_URL` set (the manager's page as your browser reaches
it), the page links to the account there and to the manager from the account list and the add dialog.

## Rollback

- **One account:** `cli.ts forget <id>`. The manager stops the account and drops it, keeping its directory, and the
  hub, seeing it gone, runs it itself again. No restart is needed.
- **Everything:** remove `DITHER_ACCOUNTS_URL` from the hub's unit, stop the manager, and restart the hub. Every
  account runs here again on its own directory.

Either way the hub runs the same code the manager did: an account the hub runs itself starts from
`../dither-accounts/extractors/<kind>` when that checkout sits next to this one, then from `DITHER_ADAPTERS_DIR`
(`<dir>/<kind>/src/main.ts`, colon-separated), and only then from this repo's `packages/adapter-<kind>`
(`adapterEntry` in supervisor.ts). A rollback never opens a newer session store with older code.

## Keeping the two in step

Run `bun scripts/accounts-sync.ts [--check] [--json] [path]`. The default path is `../dither-accounts`.
Use `bun run accounts:check` for a read-only comparison or add `--json` for the complete report.

Each project maintains its own protocol package. Port changes to the adapter wire by hand in both projects.
The manager's link handles restarts, questions and answers, and its extractors use exports that chat does
not provide. Replacing the manager's package with chat's would break those imports and the restart handshake.

- The script type-checks both packages' public entry points with the proposed mail declarations in memory.
  Their protocol versions must agree. The manager must accept chat's commands and chat must accept the
  manager's events. A hello may advertise additional capabilities, which the hub reads as strings. This
  checks TypeScript contracts. Still test both implementations and their consumers when changing the wire.
- Only the two generated `src/mail-iface.ts` files can change. Their source is the exported interfaces and
  type aliases in the manager's `packages/interfaces/src/mail.ts`. Keep each file's header. A missing
  `MailAddress`, a removed type from either copy or a failed contract check stops the update before writing.
  The writer replaces changed files by rename and checks the result. Rerun after an interruption to finish
  updating both copies. A missing package or damaged export must be repaired in its own project.
- In JSON, `issues` lists contract problems, `mailDiffers` flags stale declarations in either package, and
  `compatible` requires both checks to pass. Write mode also reports `mailUpdated` for chat and `copied` for
  the manager. Both modes exit 0 on compatibility, 1 for unresolved differences and 2 for invalid input or
  a failed operation. Use `--help` for usage. Unknown flags and extra paths stop before any writes.
- Source inventories are advisory. `protocol.manifest` lists chat's package metadata and source paths with
  SHA-256 digests. `protocol.different` lists changed or chat-only paths and `protocol.extra` lists paths
  only in the manager. The `adapters` report compares each extractor to its local fallback. Neither mode
  writes adapters, package manifests or transport code.

Every hello carries `PROTOCOL_VERSION` (protocol adapter.ts; the shared client adds it). An adapter that names
another version gets an attention on its account saying which side to update; one from before versions is taken as
it is. Bump the number when an event or command changes in a way the other side cannot read.

## Not done

- **Calls, the Discord live view, Signal and WhatsApp linking** go through the same events and commands. They are
  verified only with the Matrix testbed (`scripts/manual/verify-accounts-matrix.ts`) and the fake chat extractor
  (`test/remote.test.ts`), never on a live account.
- **The adapters still have a copy here** (`packages/adapter-*`) until dither-accounts is published, so this repo
  runs on its own. The hub prefers dither-accounts' copy when it is next to this checkout; `accounts-sync.ts --check`
  says how far this one is behind.
