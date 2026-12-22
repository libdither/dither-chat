# Deploying the hub as an installable PWA

A browser only installs a PWA, runs its service worker and shows notifications in a **secure context**.
A plain `http://name.tailnet:8460` is not one, so the hub has to be reached over HTTPS.

## What runs where

One hub holds the accounts, on a machine that is always on. Phones and laptops are clients. A laptop that sleeps
makes a poor hub: it misses live messages and pushes.

| Piece | Where | Notes |
|---|---|---|
| Hub and adapters | hub-machine, `http://100.64.0.10:8460` | Plain HTTP. Answers loopback and tailnet addresses, everything else gets 403 |
| HTTPS | Caddy on hub-machine, `https://chat.tn.example.net/` | Let's Encrypt wildcard for `*.tn.example.net`, bound to tailnet addresses only |
| Clients | Any device on the tailnet | Open the address and install. No certificate step |

## Certificates: Let's Encrypt through DNS-01 (current)

The certificate comes from a DNS-01 challenge, so the name never has to be reachable from the internet. Public DNS points
`*.tn.example.net` at the machine's tailnet addresses, so the names only lead anywhere from inside the tailnet. They
cannot sit under `ts.example.net`, because MagicDNS answers NXDOMAIN there for names it does not know. Tailscale's own
`tailscale cert` and `serve` need Headscale 0.30, which is unreleased.

The Caddy config is in the system's NixOS config, not this repo. The hub's line is:

```
chat.tn.example.net {
	reverse_proxy 100.64.0.10:8460
}
```

**Caddy must reach the hub through the tailnet address, never loopback.** The hub trusts loopback with `/adapter`, so
proxying from `127.0.0.1` would hand it to every tailnet client. Coming from the tailnet address, it returns 403 through
the proxy. Check it after any change:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://chat.tn.example.net/adapter   # 403
```

The same holds for dither-calendar's `/api/chat-adapter` ([calendar.md](calendar.md)): Caddy reaches the calendar
through its tailnet address too, so only the hub, on this machine, gets a socket there.

The upstream must also see the client's Host, or the hub's same-origin check refuses every write and the live socket.
Caddy does this by default for an HTTP upstream. It also sets `X-Forwarded-Proto: https` and `X-Forwarded-For`,
which the hub believes only from this machine's own addresses: the session cookie is then marked Secure, and failed
sign-ins back off per client rather than per proxy ([login.md](login.md)).

### The service

`~/.config/systemd/user/dither-chat.service` (the deployer below gives it `current` as its working directory):

```ini
[Service]
WorkingDirectory=%h/.local/share/dither-deploy/chat/current
Environment=DITHER_DATA=%h/Projects/dither-chat/.data
Environment=DITHER_PORT=8460
Environment=DITHER_PUBLIC_URL=https://chat.tn.example.net
ExecStart=/path/to/bun packages/hub/src/main.ts --web packages/web/dist
Restart=always
[Install]
WantedBy=default.target
```

Without `loginctl enable-linger $USER` a user service stops when you log out and does not start at boot.

**Set a password before the first start** (or the hub stays shut and says so): on the machine, from this repo,
`bun packages/hub/src/cli.ts set-password --data <the service's DITHER_DATA>`. Each device then signs in once with the
username `admin` ([login.md](login.md)).

### Deploying itself

A merge to `main` is live a few minutes later, without anyone deploying it: the deployer
(`packages/deploy/src/deployer.ts`) ships dither-chat and dither-accounts from their default branches. A user timer
runs it about once a minute. One run looks at both apps and ships what is new, dither-accounts first.

**Releases.** Each app runs from a release folder of its own, `~/.local/share/dither-deploy/<app>/releases/<sha>`, a
git worktree of the deployer's own clone, built once (`bun install --frozen-lockfile`, the web build). The service's
`WorkingDirectory` is the app's `current` link, and `previous` is the release before it. Nobody edits a release, so
what a service runs is always the commit it started on. Work happens in your own checkout or a worktree, which no
service reads. After a deploy, old releases are pruned: the current one, the one before it and the newest three others
stay, and so does every release a running process still uses (its working directory or command line is in it,
`plan.ts` `releasesInUse`): dither-accounts' extractors outlive the manager's restarts and keep running from the
release they started in until their own code changes (dither-accounts docs/supervisor.md).

**One run, per app:**

1. Fetch, and pick the newest commit since the deployed one whose CI `check` passed (`plan.ts` `pick`). A commit still
   in CI is waited for only when nothing newer has passed. GitHub's answer is remembered once the CI is done, a pass for
   good. A failure is asked about again while passing would make it the commit to ship (`worthAsking`), so a rerun of
   a flaky job that goes green deploys: after a tenth of the failure's age, from a minute up to an hour (`askAgain`).
2. Build its release. A build that fails is told and never tried again.
3. Wait while a call is on (`GET /api/calls`).
4. For the hub, copy the database to `backups/pre-deploy.sqlite` while the old hub still serves (at most every 6 hours
   on a routine restart, and always when the hub's schema or migration version changed so the new hub sees a fresh copy
   and skips its own blocking pre-migrate copy).
5. Point `current` at the release and restart the service.
6. Check it. The hub's checks send its service token (`<DITHER_DEPLOY_HUB_DATA>/api.token`, [login.md](login.md)).
   The hub must log `startup: ready`, answer `/api/health` and connect to the manager (its notices' access
   leaves `unreachable`); the manager must answer its `/api/health`. Both must stay up without systemd restarting
   them, and get the hub's accounts back to as many online as before (less those still restarting, below). For the
   manager, its extractors whose code changed restart after it is up (one per kind at a time: its `/api/health`
   `codeRestarts`); the check waits for them while it has time, and a crash of one of them fails it (`plan.ts`
   `codeRestartsProblem`, asked again for up to 90 s). When they all finished in time, each restarted one must also be
   online a minute on (`codeRestartsOffline`: the manager stops restarting a kind whose restarted extractor does not
   come up, so new code that does not run is caught here). Restarts still under way when its time is up are no failure:
   the "Deployed" notice says how many (normal urgency), and later crashes reach you through the manager's own
   notices. For the hub, the accounts it restarts after gaps (one per kind at a time; its `/api/health`
   `gapRestarts`) are waited for the same way.
7. If a check fails, `current` goes back to `previous` and the service restarts on it. The commit is marked failed and
   never tried again; the next commit that passes CI is.

**Time.** The unit kills a run after `TimeoutStartSec` (40 minutes, below). A run therefore keeps to 32 minutes
(`plan.ts` `RUN_BUDGET_MS`), every wait in a check ending by its deadline: a forward check must be done 12 minutes
before the end (`ROLLBACK_MS`, kept for a rollback and its own lighter check, which does not wait for dither-accounts'
restarts for changed code), and an app is not restarted when its check would have less than 6 minutes (it waits for
the next run, its release already built; a release folder counts as built only once its build wrote `.deploy-built`.
A folder without it that something runs from, `current`, `previous` or an extractor that outlived the manager, or that
has its dependencies installed is a build from before the marker: it is marked, never removed).
Before each restart the release is saved as pending in `state.json`, with how far it got; a run killed before its
check ended leaves it there, and the next run treats it as failed: the release before comes back, checked as a
rollback, with the "Rolled back" notice, and the commit is never tried again. One killed before `current` moved never
ran: it is just forgotten. A killed check of dither-chat is the release the deployer itself runs from (the unit runs
`chat/current`'s), so the next run hands itself to the release before's deployer to resolve it. If you raise or lower
the unit's `TimeoutStartSec`, keep it at least 8 minutes above `RUN_BUDGET_MS`.

**One run at a time.** `<root>/deploy.lock` is held under kernel `flock` (never unlinked, so there is no stale-lock
takeover race; the kernel releases it if a run is killed) and records the holder's pid and start time. A second run,
the timer's or a `ship` by hand, says so in the log and goes (a `ship` exits with 1). A `--dry` run takes none.

Either way the manager's notices say what happened (dither-accounts `POST /api/notices/local`), so it reaches the
inbox and the phone: "Deployed dither-chat a14daa9" with the pull requests it brought (low), "Rolled back …" (high),
"Did not deploy …" (normal). The log is `~/.local/share/dither-deploy/deploy.log`; what it remembers (failed commits,
CI answers) is `state.json` beside it.

**dither-accounts** runs its public `master` with one private commit on top: the `live` branch of a private remote,
named by `DITHER_DEPLOY_ACCOUNTS_PRIVATE` (its git URL; unset, public `master` alone is deployed). Its release is `live` with the picked `master` commit merged in; once that holds, it is pushed back as `live`. A merge that
conflicts is told and not deployed.

**The web app alone.** A merge that changes nothing the hub runs (`webAlone` in plan.ts: only `packages/web/`,
`packages/deploy/`, docs, tests, CI, scripts, top-level `*.md` and `budgets.json`, compared with the release that runs)
does not restart it. The release is built as any other, then the deployer asks the hub, with its service token, to
serve that release's web build (`POST /api/web {dir}`, which takes only the web build of a release beside the one the
hub started from), and checks that `/` and `/sw.js` are then the new files; only then do `current` and `previous`
move. The hub tells every open page on its socket (`webBuild`, not journaled), and each checks for the new build at
once, which goes in by the usual rule (pwa.ts). No database copy, no dropped sockets, no first scoring or catch-up
again, and a call goes on through it. If the hub does not serve the new build, the old one goes back and the commit
counts as failed; a hub too old to answer `/api/web` is restarted as before. A later restart starts on `current`,
whose web build is the one served. Of the 134 merges in the week to 2026-11-30, 51 were of this kind.

**Holding.** A pull request labelled `hold-deploy` does not deploy by itself, nor does anything merged after it
(those commits contain it); what merged before it still does. You are told once. Use it for a change that needs hands,
such as one that must go out with a change to the other app. To stop an app's deploys altogether, put a file at
`~/.local/share/dither-deploy/<app>/hold` (say why in it); delete it to go on. By hand:

```sh
bun packages/deploy/src/deployer.ts --dry               # what a run would do
bun packages/deploy/src/deployer.ts ship chat <sha>     # ship this commit now, whatever its CI or a hold says
bun packages/deploy/src/deployer.ts init chat <sha>     # set the current release without a restart (first setup)
```

The units, in `~/.config/systemd/user/`:

```ini
# dither-deploy.service
[Service]
Type=oneshot
Environment=PATH=%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/current-system/sw/bin
Environment=DITHER_DEPLOY_ACCOUNTS_PRIVATE=https://github.com/<you>/<private repo>.git
ExecStart=/etc/profiles/per-user/%u/bin/bun %h/.local/share/dither-deploy/chat/current/packages/deploy/src/deployer.ts
TimeoutStartSec=40min

# dither-deploy.timer
[Timer]
OnBootSec=3min
OnUnitInactiveSec=60s
[Install]
WantedBy=timers.target
```

The hub loads dither-accounts' client from a folder beside its own checkout unless `DITHER_ACCOUNTS_CLIENT` names
it, and a release folder has no such neighbour. So the hub's unit names the deployed one (a drop-in):

```ini
[Service]
Environment=DITHER_ACCOUNTS_CLIENT=%h/.local/share/dither-deploy/accounts/current/packages/client/src/index.ts
```

The deployer runs from dither-chat's current release, so it ships its own changes too. A run that is still going when
the timer fires is not started twice (a oneshot). It needs `gh` signed in (for CI and labels) and git able to fetch and
push the private remote.

### Keeping the hub fed

The hub shares its machine with whatever else runs there, agents' batch jobs included. When those fill memory and
swap, the hub is the one you notice: on 2026-11-25 a job's dozen 1–2 GB processes left the hub's event loop held for
25 and 37 s at a time and its pages taking 17 s, while the hub's own memory was never taken from it (its cgroup's
memory pressure stayed at 0); it waited on the disk instead (its `io.pressure` at 35%). Three things help, in order.

**Know when it happens.** The pressure watch (`packages/deploy/src/pressure.ts`) reads Linux's pressure stall
information every 10 s, for the machine and for the hub's cgroup, and says it through the manager's notices like the
deployer: "This machine is short of memory" (memory waits of 3% of a minute with everything stalled, or 15% with
something stalled, for 2 minutes) and "The hub is held up by this machine" (its threads waited on the disk or memory
20% of a minute, or for a CPU 40%, for 2 minutes; high urgency). Each names the biggest memory users by systemd unit, so
you can tell which job to stop. It says each again hourly while it lasts and once, quietly, when it ends.
`bun packages/deploy/src/pressure.ts --once` prints one reading. The hub's stall log says the same of each hold
(`[waited: disk 35%, memory 0%, CPU 2%]`, docs/tracing.md). It runs as a unit of its own, so it still speaks when the
hub is the one held up; restart it after a deploy that changes `pressure.ts`:

```ini
# dither-pressure.service
[Service]
ExecStart=/etc/profiles/per-user/%u/bin/bun %h/.local/share/dither-deploy/chat/current/packages/deploy/src/pressure.ts
Restart=always
RestartSec=10
CPUWeight=1000
MemoryMin=64M
[Install]
WantedBy=default.target
```

`DITHER_PRESSURE_UNITS` (comma-separated, default `dither-chat.service`) names the units whose own waits it watches.

**Keep what the hub has.** cgroup v2 has no exclusive reservation, and none is needed: `MemoryMin` means the kernel
never takes back the unit's memory below that much (`MemoryLow`: only once nothing unprotected is left), while memory
the hub does not use stays free for others. So a floor above the hub's working set protects whatever it uses up to
there. CPU has no floor at all; `CPUWeight` is the unit's share when CPUs are contended (100 by default), which is as
good as one for a hub that needs about one core. A drop-in, `dither-chat.service.d/reserve.conf`:

```ini
[Service]
MemoryMin=1G
MemoryLow=2G
CPUWeight=1000
```

A unit's protection is capped by every cgroup above it ([kernel docs, memory.min](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files)),
so the floor holds only when `app.slice` in the user manager (`systemctl --user set-property app.slice MemoryMin=1G
MemoryLow=2G`) and, at the system level, `user.slice`, `user-<uid>.slice` and `user@<uid>.service` have at least as
much. A weight counts among siblings, so the hub's 1000 counts against the other units in `app.slice`.

On ZFS, two of the usual levers do nothing for the hub: the ARC, which caches the database's pages, is the kernel's and
belongs to no cgroup, and `IOWeight` does not reach writes ZFS issues from its own threads. A job writing gigabytes to
a dataset on the same pool (a `/tmp` there, say) slows every writer on it, the hub's database included.

**Cap the rest.** The surest way to keep room for the hub is to keep other work from taking it: a `MemoryHigh` on the
slice that agents' or batch jobs run in makes them reclaim and swap their own memory before they squeeze the machine,
and a lower `CPUWeight` there leaves the hub its share. `systemd-run --user -p MemoryHigh=8G -p CPUWeight=20 <job>`
does it for one job.

### Who can reach it

The hub answers loopback and tailnet addresses only, and past that only a signed-in device or a program with its
service token ([login.md](login.md)): an address on this machine is no way in, since the proxy here reaches the hub
from one. Two more settings narrow who can knock:

- `DITHER_HOST` takes several addresses, comma-separated, and opens one listener on each:
  `DITHER_HOST=127.0.0.1,100.64.0.10` (this machine's tailnet address) keeps the hub off the LAN entirely. The
  default `0.0.0.0` relies on the address check alone, and 100.64.0.0/10 is also carrier-grade NAT space.
- The `Host` a request names must be one the hub has: an IP address, `localhost`, this machine's name and its
  MagicDNS name (`<machine>.<tailnet>.ts.net`), the host of `DITHER_PUBLIC_URL`, or one listed in
  `DITHER_ALLOWED_HOSTS` (comma-separated). Anything else gets 421. Without this, a web page open on any tailnet
  device could point its own domain at the hub (DNS rebinding) and use it as you.

Media the hub fetches for a message (an embed's image, an avatar) comes from public addresses only, with each
redirect checked again, up to `DITHER_MEDIA_MAX_MB` (500) per file. `DITHER_MEDIA_ALLOW_PRIVATE=1` lifts the
address check for a testbed whose homeserver runs on this machine. Adapters the hub starts get its environment
without its own secrets (anything named like a secret, token, password or key).

Attachments are served from the hub's own origin, so a message cannot run script there: every `/media/` and `/emoji/`
response carries `X-Content-Type-Options: nosniff` and a CSP with `sandbox` that loads nothing but the file itself
(video and audio keep `allow-same-origin`, which the browser's own player needs; never script). Images other than SVG,
video, audio, PDF and plain text show in a tab; anything else (HTML, SVG, XML, scripts, unknown types) is sent as a
download (`packages/hub/src/mediaheaders.ts`). An account's log and an export carry the same headers.

### Backups and upkeep

The hub keeps its data directory private to its user (umask 077, and older files other users could read are closed
at start). It copies the database every night at 04:00 (`DITHER_BACKUP_HOUR`) to `backups/auto-<time>.sqlite` with
`VACUUM INTO` from a separate process, and keeps the newest seven (`DITHER_BACKUP_KEEP`). After downtime it copies at
the first chance. Copies you made yourself are never removed. Before opening a database with a schema it has not
seen, the hub also copies it to `backups/pre-migrate-<time>.sqlite` (newest two kept, `DITHER_PRE_MIGRATE_KEEP`),
unless the deployer copied it to `backups/pre-deploy.sqlite` in the 15 minutes before this start: that is the same
database, and each copy is gigabytes. Every migration runs in one transaction. Mail's schema files (`packages/hub/src/mail/schema*.sql`) count as the schema too.

A copy of the live database by hand: `sqlite3 hub.sqlite "VACUUM INTO 'backups/<name>.sqlite'"`, or let the hub's own
nightly copy be the one. Never `cp` it: in WAL mode the file alone is not the database. Any other connection to it can
hold a lock for a moment, mostly while it opens or closes, and the hub's writes then wait for it (`busy_timeout`, 2 s
on the hub's one thread). A copy by a script that opens it read-only from bun locked out the live hub's writes 26
times in one 30 s backup (2026-11-13) before the hub waited; the sqlite3 shell did not in the same test. Past 2 s a
write fails as before: an adapter's event then waits with those after it and is applied again a second later
(`packages/hub/src/supervisor.ts`), and other writes log the failure. A stop applies what still waits, and carries
what it cannot over to the next start in `pending-events.ndjson` ([accounts.md](accounts.md), "While the hub
restarts").

Every six hours it clears partial downloads from `media-cache/`. The cache itself is kept indefinitely: the media
archive (`packages/hub/src/mediaarchive.ts`) fills it with every remote attachment soon after it arrives, because Discord's links
expire. Each kept file is then looked at once for what it really is (`mediainfo.ts`, [files.md](files.md)), in the
background, a few seconds of work every half minute. Its JPEGs and PNGs are then stored as JPEG XL, losslessly
(`jxl.ts`, [files.md](files.md) "JPEG XL"), one at a time at a low priority, with cjxl and djxl from nix when PATH has
none. Setting `DITHER_MEDIA_CACHE_MB` caps the cache again, least recently shown first. Adapter logs rotate at 10 MB.
Triage rows older than `DITHER_TRIAGE_KEEP_DAYS` (90) go when nothing can be learned from them: below the list or
silent, never marked (nor voted on before the tiers), in conversations you never wrote in.

To restore, stop the hub, move `hub.sqlite`, `hub.sqlite-wal` and `hub.sqlite-shm` aside, copy a backup to
`hub.sqlite`, and start it. Clients notice and download everything again.

**Durability.** The hub's database is in WAL mode with `synchronous = NORMAL` (`packages/hub/src/store.ts`; the
embedder's database too), the owner's choice of 2026-11-13. A commit is written to the log and the hub goes on without
waiting for the disk; the log reaches the disk at each checkpoint, which a thread of the hub's runs about every second
(`checkpoint.ts`), and a clean stop checkpoints everything before it exits.

- A crash of the hub alone loses nothing: what it committed is in the log, and the next start reads it.
- A power cut, or a crash of the machine, can lose what was committed since the last checkpoint: about the last
  second. It cannot corrupt the database.
- The nightly copies, the copies before a migration and the ZFS snapshots are as before.

Before, every commit waited for an fsync on the hub's one thread, about four for each message; on a busy disk that
was most of what still held the hub (docs/perf.md, "synchronous = NORMAL (2026-11-13)").

To deploy a new version: `git pull && bun install && bun run web:build && systemctl --user restart dither-chat`.
Installed apps notice the new service worker when reopened, when the hub comes back after the restart, on a web-only
hot-swap (`POST /api/web`), or within an hour. Foreground switches are timed on each device (from switch start to
`dither:content`, median of recent foreground runs in `localStorage`). A new build goes in by itself only when past
switches on this device typically finish under 2 s (`packages/web/src/update.ts`), the hub is reachable, nothing would
be interrupted or lost (no active or ringing call, no playing media, no upload in progress, no text typed, no open
sheet, menu, dialog or picture, no old message jumped to or scrolled back to, no message sending), and, while the app
is in sight, no touch, click, key or wheel for a few seconds. Before the first measured switch, or on devices where
switches take 2 s or more, it waits rather than auto-reloading (even when hidden). Until it switches, a quiet update
indicator sits in the same slots as the offline indicator (the rail logo, the phone header orb, and the Inbox status
line, never a floating bar over the page); tapping it opens a popover showing the usual switch duration, why it waited,
and a Switch now button with live progress feedback (`activating` → `reloading` → `finishing` and a "Reload anyway"
fallback if activation stalls). Every tab follows the same rule: a tab out of sight lets the new worker in only while no
other window of the app is in sight (`sw.js`), and a busy tab another one updated keeps running its build with the quiet
indicator until it is idle or switched.
Settings, About, shows the commit the app here was built from; a click on it lists the versions this device ran
before, when it switched to each, and a link to what changed (`packages/web/src/buildhistory.ts`).
`bun scripts/verify-update.ts --web packages/web/dist` checks all of this in a browser (including `POST /api/web` hot-swaps, first-switch waiting, timing capture, `< 2 s` vs `>= 2 s` gating, ringing/active call and media-playback guards, live progress and stalled activation recovery, phone `HeadOrb` and offline precedence, stale-tab lazy chunks, multi-window rules and a hub restart; runs in CI's `boot` job).
The new worker atomically precaches the critical app shell on `install` (`dither-shell-<build>`, including entry/startup,
`Timeline` and its non-heavy dynamic imports, `prefetch`, and the picture-send path `pack*`/`jpegtran*.wasm`), taking
unchanged hashed files from older caches so the first start after a deploy boots and reads/replies/queues photos offline
without blocking install on heavy optional chunks. Already-cached unchanged lazy assets are carried forward locally on
`install` and again on `activate` (from both older `dither-assets-*` and `dither-shell-*` caches) before older caches
are deleted, and after `activate` a non-blocking background fill populates remaining `__LAZY__` assets into
`dither-assets-<build>` in bounded batches so unvisited screens work offline and on stale tabs once the device has been
online briefly (docs/android.md, "Starting fast"; `bun run check:offline`).

### How long a start takes

Once it answers requests, the hub logs one line with how long each part of its start took
(`packages/hub/src/startup.ts`), from the process starting:

```
startup: ready in 1.1 s (code 81 ms, data dir 1 ms, db open 6 ms, pre-migrate copy 16 ms, migrations 13 ms, journal 1 ms, activity log 1 ms, models 14 ms, categories 3 ms, mail 14 ms, server 30 ms, mail start 9 ms, adapters 813 ms, http listen 3 ms, attention 17 ms, the rest 1 ms, queued work 30 ms)
```

`pre-migrate copy`, `search backfill` and `carried-over events` show only when they ran, `accounts manager` only with dither-accounts.
`queued work` is what the start left for the event loop before it could answer. Restarts have taken 86–332 s to come
back; `journalctl --user -u dither-chat | grep 'startup: ready'` shows where a start's time went. The old process's
stop is not in it. Nothing waits on it or fails on it.

Being ready is not the end of it: whatever holds the hub's one thread afterwards holds up every request
(docs/perf.md, "The hub's own stalls"). For ten minutes from when it listens, the hub logs each hold of 200 ms or more
with the work that began in it, then only those of two seconds or more, and at ten minutes one line sums them up
(`packages/hub/src/stalls.ts`):

```
stall: 475 ms from 10.7 s after start: embeddings refit ×4, GET /api/bootstrap
stalls: 46 of 200 ms or more in the first 10 min, the longest 802 ms (GET /api/health)
```

A request's own work is a hold of its own: a bootstrap is 0.25–0.7 s of it on the live hub's database. `nothing
noted` means the work that held it does not note itself yet (`noteWork`).

SQLite's checkpoints (copying the write-ahead log back into `hub.sqlite`) run on a thread of their own
(`packages/hub/src/checkpoint.ts`), not inside whichever commit of the hub's passes 1,000 pages. Beside the stall
log's summary the hub logs `checkpoints: N in the first 10 min, the longest X ms off the hub's thread`: N near 600
says they kept up. If the thread fails, the hub logs `checkpoints: the worker … the hub's connection checkpoints
again` and SQLite's own checkpoints come back, holds and all.

Every hold of 200 ms or more, at any time, is also kept in `traces/event-loop-stalls.ndjson` in the data directory,
with the spans that were on the thread and the CPU time and page faults in it, and every request, command and job is a
span in `traces/hub.trace.ndjson` (docs/tracing.md). After a deploy:
`bun scripts/trace-summary.ts --data ~/.local/share/dither-chat --since 15m`, and the same with `--stalls`.

CI starts the hub on databases older hubs left (`packages/hub/test/old-database.test.ts`, fixtures in
`packages/hub/test/fixtures/old-db/`): it must copy the database aside, migrate, log that line and read back what the old
hub stored. `bun scripts/old-db-fixture.ts <commit> <name>` makes another fixture from an older commit's demo hub
(demo data only; it checks), when a migration should be tried from a new era. `hub-2026-11-11` is the first with mail
tables (main before #95): `packages/hub/test/mail-migrate.test.ts` opens each such fixture with MailStore and checks it
ends up with a new database's columns, indexes and triggers, rows kept. Every `hub.sqlite` table, column and index lives
in `packages/hub/src/schema.sql` or `packages/hub/src/mail/schema*.sql` (checked by `schema-migration.test.ts`), and
`syncSchemaColumns` (`packages/hub/src/schemasync.ts`) automatically adds any new additive column to existing tables
before the schema SQL runs, so indexes and triggers can reference it immediately (#95's index on `mail_text.cut` broke
the live hub before columns were added first) and the deployer's `hubSchemaSig` covers every table in `hub.sqlite`.
When a change touches any schema or store file, `bun run check:schema` (`scripts/check-schema-compat.ts`) also runs a
real base → HEAD → code-only rollback → HEAD cycle in CI.

Check a deployment with a private browser that trusts nothing extra:

```sh
bun scripts/manual/verify-pwa.ts https://chat.tn.example.net/
```

Test through a browser and not only curl. A WebSocket can be refused while `curl /` returns 200.

## Access without a VPN

A public HTTPS proxy or tunnel can serve the same signed-in hub as the tailnet address. Keep the hub's own
listeners private. As in the [proxy arrangement above](#certificates-lets-encrypt-through-dns-01-current),
connect the proxy to the hub's tailnet address so loopback-only routes stay private.
The proxy must preserve the public Host and support WebSocket upgrades for `/api/live` and `/api/call`.
Include the public hostname in `DITHER_ALLOWED_HOSTS` if it differs from the host in `DITHER_PUBLIC_URL`.
Use the hub's [login](login.md) and keep demo hubs private.

Check three paths separately. Sign in and let the app sync over HTTPS. Check that the push distributor can
reach its push server. For call audio and video across networks, provide a
[public TURN relay](calls.md#turn-for-bridge-and-direct-calls). The HTTPS tunnel carries signalling while
WebRTC finds its own media path. See [Android setup](android.md#using-the-same-hub-without-a-vpn).

## Installing

Join the tailnet and open **https://chat.tn.example.net/**.

- **Android:** Chrome → menu → Install app.
- **iOS / iPadOS:** Safari → Share → Add to Home Screen. iOS allows Web Push only for apps added this way (16.4+).
- **Desktop:** Chromium or Chrome → the install icon in the address bar. Firefox on desktop cannot install web apps.

## Fallback: a private CA, without DNS-01

If you cannot do DNS-01, the hub can speak HTTPS itself with a private CA:

```sh
scripts/tls-init.sh .data <dns-name> <ip>...
bun packages/hub/src/main.ts --tls-cert .data/tls/server.crt --tls-key .data/tls/server.key
```

This writes `.data/tls/` (ignored by git; keys are 0600). The CA is name-constrained to the tailnet's DNS domain and Tailscale's
address ranges, so a device that trusts it cannot be fooled about any other site even if the key leaks. Re-running keeps the
CA and issues a new server certificate, which lasts 397 days, the most browsers accept.

The main port then speaks HTTPS, and `--plain-port` (default: the next port up) serves `/adapter` to loopback and `/ca.crt` and `/trust`
to the tailnet. Every device has to trust the CA once from `http://<dns-name>:<plain-port>/trust`, which links the certificate and shows
its fingerprint. On iOS you must also turn it on under Settings → General → About → Certificate Trust Settings. Chrome on Android may be unable
to mint a full WebAPK for a site on a private CA. Keep `.data/tls/ca.key` on the hub.

## Notifications

Push needs nothing on the hub. Each device opts in from Settings → *Push on this device*, which registers it, sends a
test, and shows whether the device confirmed it arrived.

- Browsers use Web Push through their vendor's relay (Google, Apple, Mozilla or Microsoft). The payload is encrypted
  end to end, but the relay sees when a push happens and for which device. Firefox and Chrome on Android get theirs
  through Google Play services, so on a phone without them use the Android app.
- The Android app (`apps/android`) registers through a UnifiedPush distributor, normally the ntfy app, and the hub
  sends the same encrypted Web Push to ntfy's server. ntfy.sh is allowed by default; any other server is allowed with
  one tap when a phone first registers through it, or typed under Settings → *Push servers*. See
  [android.md](android.md#push) for the steps and what the allowlist protects.

`DITHER_PUSH_SUBJECT` sets the VAPID contact, a `mailto:` or `https:` URL. The keys live in `.data/vapid.json` (0600);
replacing them invalidates every subscription. `DITHER_PUSH_RELAYS` (comma-separated origins) still adds push servers
from the environment, and `DITHER_NTFY_URL` (with `DITHER_NTFY_TOKEN`, `DITHER_PUBLIC_URL` for the click link) still
posts every push as plain text to one ntfy topic; neither is needed any more.

A subscription belongs to the origin it was made on, so changing the hub's address means opting in again on each device.

On a demo hub (`--demo`), simulated messages are real pushes to any device that opted in.

## Categories and local models

Categories use keyword matching by default. Set `DITHER_CATEGORY_MODEL=<model>` for a local Ollama model, and `DITHER_OLLAMA_URL` if it is not on
`127.0.0.1:11434`. The hub refuses to send to a public address unless `DITHER_CATEGORY_ALLOW_REMOTE=1`. It only ever sends names, topics and channel names.

Alerts start from one question put to jev, the machine's local model service, about a message's text
([notifications.md](notifications.md#alert)): `DITHER_JEV_URL` says where it is (`127.0.0.1:7862`), and the hub
refuses an address that is not on this machine or a private network. `DITHER_ALERT_MODEL=off` asks nothing, so only
your rules alert; `keyword` is the demo hub's stand-in. Without jev running the hub works the same way as with `off`.
Mail not from a person is sorted with five questions to jev about its sender, subject and opening (docs/mail.md,
"Sorting bulk mail"): `DITHER_SORT_MODEL=off` asks nothing (codes and your reading alone), `keyword` is the demo's.

## Moving the hub to another machine

One Discord or Signal session must not run from two hubs at once.

1. Stop the source hub: `systemctl --user stop dither-chat`, and leave it stopped.
2. Copy `.data/` over an encrypted channel (`rsync -a` over Tailscale). It holds `accounts/<id>/secret.json`, Signal keys, Matrix crypto stores and Discord browser profiles. A Matrix device's `crypto.sqlite` must only ever run in one place: an old copy started later breaks its sessions.
3. Start the destination and check every account on the Accounts page. Discord may ask for a captcha or re-login from a new
   machine; do that in the live view yourself. Signal linked devices move with their keys.
4. Point Caddy at the new address. The app keeps its origin, so devices need nothing.
5. Delete `.data` from the source only after the destination has run cleanly for a while.

## Demo and test hubs

A hub is either real or a demo world, never both. `--demo` seeds four simulated accounts and uses its own data
dir (`.data-demo` unless `--data` says otherwise); it refuses to start on a data dir that holds real accounts,
and a demo hub refuses to add real ones. A real hub started without `--demo` removes any demo accounts left
from older versions, with everything only they saw. So never put `--demo` in the service that serves your
devices.

Screenshots, `scripts/verify-*.ts` and the call lab (`scripts/call-lab.ts`, see docs/calls.md) each run their
own hub on another port with its own data dir.

`DITHER_DEMO_SCENARIO` adds to the demo world, comma separated (packages/hub/src/demo.ts): `multiaccount` (Kit, one
person on seven accounts, and Mo on two), `servers` (35 more Discord servers with folders, docs/organize.md) and
`crowd` (about 120 more people in eight servers and eleven groups, with pairs planted for Same person? to find from
sure to faint, demo-crowd.ts; docs/same-person.md) and `zulip` (a
made-up Zulip organization whose channels are forums of topics, with unread, muted and resolved topics, a moved message
and profiles with time zones, demo-zulip.ts; docs/threads.md) and `clocks` (a
Discord group of friends abroad with six weeks of messages on their own hours, demo-clocks.ts; docs/profile.md "Their
time"). Without it the
world is the one tests and perf baselines expect.

A demo hub runs without the login (its data is invented); any other hub is behind it, a throwaway one too. Scripts
that run a throwaway hub that is not a demo world set a password and a service token in its data dir first and sign
their browser in (`scripts/hub-login.ts`, [login.md](login.md)).

`bun run check:boot` (`scripts/check-boot.ts`, run by CI) builds the web app, starts a demo hub on a fresh data dir
and a free port (`--port` to choose one), and loads it in headless Chromium at a desktop's size and then a phone's:
the inbox list, a conversation, Settings. It fails on an uncaught error on the page, a `console.error`, a request
that fails (unless `EXPECTED` in the script lists it with its reason) or a service worker that does not register. It
takes about 10 s. The scripts look for `chromium`, `chromium-browser`, `google-chrome` and `google-chrome-stable` on
PATH in that order (`findBrowser` in `scripts/browser.ts`); `DITHER_CHROMIUM` names another.
