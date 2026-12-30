# Testing

## CI

`.github/workflows/ci.yml` runs on every pull request and every push to main, as jobs side by side:

| Job | What it runs | The same locally |
|---|---|---|
| `changes` | decides what the pull request needs (scripts/ci-changes.ts) | `git diff --name-only --no-renames origin/main... \| bun scripts/ci-changes.ts` |
| `typecheck` | incremental TypeScript checks for every package and scripts, the scenario catalog, generated file checks, six shared static checks and two concurrent Knip passes | `bun run typecheck`, `bun run check:static`, `bun run knip` |
| `test-hub` | the hub's tests including the profile query plans and GET route inventory, except for mail-load, on 4 workers (`bun test --parallel=4`) | `bun scripts/test-all.ts hub -- --path-ignore-patterns=test/mail-load.test.ts` |
| `test-hub-mail` | the hub's mail-load tests (60k messages; 20 to 30 s, as long as the rest of the hub's) | `bun scripts/test-all.ts hub -- test/mail-load.test.ts` |
| `test-packages` | other packages in parallel, with isolated web tests except the bundle test run by `web` | `bun scripts/test-all.ts --except hub -- --path-ignore-patterns=test/bundle.test.ts` |
| `web` | one production build, checked for structure and [size](perf.md#budgets-sizes-and-counts-in-every-test-run), then uploaded as `web-dist` for `boot`, `back`, `memory`, `perf` and `mail` | `bun test packages/web/test/bundle.test.ts` |
| `boot` | three balanced parallel shards (`shard: [1, 2, 3]`) using the shared `web-dist` build in Chrome against demo hubs: shard 1 runs boot, icon pixel-equivalence, login, notification clears, offline start, live PWA updates, offline mode, bad-link proxy, push copies and open-app notification clicks (`check-boot.ts`, `verify-icons.ts`, `verify-login.ts`, `verify-clear.ts`, `check-offline.ts`, `verify-update.ts`, `verify-offline.ts`, `verify-link.ts`, `verify-arrived.ts`, `verify-notification-click.ts`); shard 2 runs sideways overflow, desktop and touch layouts, the emoji picker's grid, loading states, timeline scroll, the phone’s keyboard, presence dots, calibration, message edits, phone and laptop context menus and X post kinds (`check-overflow.ts`, `verify-layout.ts`, `verify-emoji.ts`, `verify-loading.ts`, `verify-timeline-scroll.ts`, `verify-keyboard.ts`, `verify-presence.ts`, `verify-calibration.ts`, `verify-edit.ts`, `verify-context-menus.ts`, `verify-x-kinds.ts`); shard 3 runs progressive pictures, video player, background audio bar, their time, server sidebar counts, surfaces and phone in-call camera (`verify-pictures.ts`, `verify-video.ts`, `verify-playing.ts`, `verify-their-time.ts`, `verify-sidebar-counts.ts`, `verify-surfaces.ts`, `verify-call-phone.ts`) | `bun run web:build`, then each `scripts/check-*.ts` / `scripts/verify-*.ts` (passing `--web packages/web/dist` where supported) |
| `back` | back from every kind of page and layer, by Escape and the browser's back, on a computer and a phone, against a demo hub of its own using the shared `web-dist` build (scripts/verify-back.ts, docs/desktop.md "Escape and back") | `bun run web:build && bun scripts/verify-back.ts` |
| `response-seed` | one unminified build to preserve component names and one tenth-size demo world, uploaded as `response-prep` for one day | `bun scripts/verify-response.ts --prepare <empty-dir>` |
| `response` | each of four shards uses the shared build and a private copy of the seed. Each clicks every control on its pages and fails if a click draws most of a list again (every message, every row) unless scripts/response-known.json has it (scripts/verify-response.ts, docs/perf.md "Every click") | `bun scripts/verify-response.ts --prepared <dir> --shard 1/4` or `bun scripts/verify-response.ts` for a fresh full run |
| `memory` | the same round of pages again and again on a tenth-size world, a computer's and a phone's side by side using the shared `web-dist` build: DOM nodes, listeners, intervals, object URLs, sockets, observers, marks and the app's caches may not keep growing; the heap and the hub's memory printed (scripts/verify-memory.ts, docs/perf.md "Memory") | `bun scripts/verify-memory.ts` |
| `perf` | downloads `web-dist`, runs load, chat switching and a profile open on a tenth-size world (`verify-perf.ts --ci --keep-world`), then upward scroll smoothness and render counts on desktop and phone reusing that build and world (`verify-scroll-up.ts --ci --web --world`; docs/perf.md) | `bun scripts/verify-perf.ts --ci`, `bun scripts/verify-scroll-up.ts --ci` |
| `mail` | on pull requests, only for a change to what mail is made of ([below](#the-mail-check)); always on pushes to `main` and manual runs: mail as chats clicked and typed through on a phone and a computer in both themes, against a demo hub of its own using the shared `web-dist` build (scripts/verify-mail.ts, docs/mail.md "Running it locally") | `bun run web:build && bun scripts/verify-mail.ts --html` |
| `check` | passes only when each job above passed, or was skipped because `changes` said so | |

- Branch protection requires `check`. Add each new job to its `needs` and map it to the same flag as the job's
  `if`. Every job must have the expected result. Missing outputs or jobs, unexpected skips and cancellations fail.
- Pushes to main and manual runs always run everything. Pull requests also run everything for an empty or
  unreadable diff, unknown paths, shared configuration, the protocol and common harnesses. Changes confined to
  Markdown, `docs/` or `apps/android/` skip everything except `changes` and `check`. Changes to
  `BridgeContract.generated.kt` or either Android workflow also run `typecheck` for the bridge and scenario checks.
- For other pull requests, `code` selects typechecking and static checks. `scripts/ci-graph.ts` follows workspace
  manifests and TypeScript imports, keeping test dependencies separate. `hub` and `packages` select the hub and
  remaining suites. Hub source changes reach Discord's pipeline test, and web changes reach the hub's sync tests.
  A change confined to hub unit tests skips the other packages and browser runs. `hub_mail` selects the load test
  for changes to mail, storage, schema and the test's own dependencies.
- `browser` selects `boot`, `back`, `response-seed`, `response`, `memory` and `perf` for changes affecting the demo
  hub, web app, bundle test or browser checks. Changes confined to deployment, desktop, Matrix, Discord or
  WhatsApp packages skip these jobs. `mail` selects the [mail check](#the-mail-check) separately. Either flag
  also selects `web` to supply the production build. The `changes` log gives a reason for each decision.
- `test-hub` caches JPEG XL packages by runner OS, architecture and Ubuntu release. It falls back to apt and
  checks that both `cjxl` and `djxl` are available before testing.
- `web` and `test-hub` fetch two commits so the budget checks can compare caps with `HEAD^1`. The web job runs
  `bun scripts/build-web-ci.ts --record "$RUNNER_TEMP/web-record.json"`, then sets `DITHER_WEB_BUILD_RECORD`
  to that file and `DITHER_WEB_DIST` to `packages/web/dist` for the bundle test. Only the dist directory is
  uploaded. Without those variables the bundle test builds in a temporary directory and cleans up afterwards.
  Local `bun run test` includes it.
- Both performance scripts use the production artifact and share one seeded world. `verify-perf.ts` logs setup,
  load and chat switch timings by pass, then compares render, DOM and byte gates. Its failure summary lists
  the metric, baseline, actual value, delta, limit, individual runs and any measured hub stalls or browser errors.
  Stage timings are diagnostic only.
- A new push to a pull request cancels its older run. Runs on main never cancel each other.
- The Android app has workflows of its own, outside `check`: android.yml (unit tests and the APK, when apps/android
  changes) and android-device.yml (the app on an emulator; [below](#android-on-an-emulator)).
- Three workflows run once a night on main, outside `check`, and never block a merge: stress.yml (all packages' test
  suites many times over; [below](#the-stress-run)), perf-nightly.yml (verify-perf at 1× and 4× CPU, five runs each, its
  numbers kept on the `perf-history` branch and charted; [below](#the-nightly-perf-run)) and mail-nightly.yml (the
  mail check whatever changed, and on its three other worlds; [below](#the-mail-check)).
- The run takes as long as its slowest job, and every job sets up in a few seconds, so a long step gets a job of its
  own rather than waiting behind another: `perf` (about 70 s of browser runs, 21 s of them the slow link's), `test-hub-mail` (one file of 20 to
  30 s) and `test-hub` (the other 69 files) run side by side. A code pull request's run took about 70 s on 2026-11-10,
  against 140 s with verify-perf inside `boot`.

### TypeScript and static checks

`bun run typecheck` checks all projects with up to four workers. To select projects, run
`bun scripts/typecheck.ts hub web` or `bun scripts/typecheck.ts scripts`. The web checks run separately for the page
with DOM globals, the service worker with WebWorker globals (`packages/web/tsconfig.sw.json`), and tests with Bun globals. Each project has its own `.tsbuildinfo` under
`.cache/typecheck/`. Before checking any protocol consumers, the runner builds the protocol declarations once
with `tsc -b tsconfig.build.json`. Project references redirect consumers to `.cache/typecheck/protocol/types/`.
Bun and Vite still load the TypeScript source.

Use `bun scripts/typecheck.ts --clean --diagnostics` for a cold run, then omit `--clean` for a warm one.
`--clean` clears the whole typecheck cache even when selecting projects. `--diagnostics` reports cache presence,
compiler timings and elapsed time. CI restores this directory from a matching OS, architecture, lockfile,
TypeScript configuration and runner script, then saves it under the current commit.

Run `bun scripts/scenario-catalog.ts` to list each automated verification script with its workflows, jobs and
shards, and each manual script with its area. When adding or moving a check, update the inventory in that file.
`bun scripts/scenario-catalog.ts --check` compares both script directories with the inventory, reads workflow
commands (including nightly jobs), and follows the Android emulator driver to its three checks. A missing file,
an uncatalogued script, or a change to the set of jobs or shards running a script fails `bun run check:static`.

The static checks also verify the [Android bridge outputs](android.md#changing-the-bridge),
[network tables](adapters.md#network-descriptors) and SQLite row types. Run `bun scripts/generate-android-bridge.ts --check` or
`bun scripts/generate-networks.ts --check` separately to verify one set. Use `--write` to regenerate it.

After editing the hub or mail schemas run `bun scripts/generate-db-types.ts --write` and commit
`packages/hub/src/store/rows.generated.ts`. The generator runs the schemas in memory and reads SQLite's
table and column metadata, excluding virtual and shadow tables. Use `TableRow<'message'>` for a complete row
or `TableRow<'message', 'id' | 'ts'>` for a projection with the store's `query` helper.
`bun scripts/generate-db-types.ts --check` verifies the committed file without writing.

`bun run check:static` also runs `check:tests`, `check:css`, `check:ui`, `check:cycles`, `check:escape` and
`check:redraws` in one process. The checks share the web TypeScript program, syntax trees and file reads.
Each reports its own result and duration. Run a check individually for its options, such as
`bun run check:redraws --why` or `bun run check:tests --update`.

### UI ownership

A mounted visit owns its controls. Use a semantic key for a different account, person, place or thread.
Opening an account log mounts a separate reader. Closing it stops the work, and losing permission to delete
a session withdraws any open or queued confirmation. Keep the composer text area mounted through layout
changes. Its picker belongs to the draft place, while a pending send must still match its conversation,
sending account and reply. Drafts, shared timelines and accepted sends have longer-lived owners in the client.

A controller reads the relevant signals, selects data and issues commands. Pass those values, callbacks and
child content into a `*.view.tsx` component. `check:ui` restricts runtime imports in these views to Preact,
icons, styles and other views, including re-exports and dynamic imports. Type-only imports are fine. The rule
applies to the marked modules so existing connected components can migrate incrementally.

Choose the owner of a request before choosing a hook. See `packages/web/src/ui/lifetime.ts` and `pages.ts`.

- Use `useResource` with a stable reader and key. A null key disables the read. A changed key cancels it,
  even for a return to the same ID. Use `delayMs` for suggestions. Polls wait until the prior read settles.
  Changing the polling interval keeps the loaded rows mounted. An initial failure waits for Retry.
  A later failed poll retains the last successful result until a fresh one arrives.
  Use `useRead` for a manual refresh or to replace an old poll with the result of a write.
- Use `usePagedResource` for one cursor at a time. Only search opts into `useWhileLoading` to show dimmed
  results while the new first page loads. Wait for a fresh page before offering its cursor.
- Use `useMutation` to guard a command synchronously, including two clicks before the next render. Check its
  signal before follow-up work such as navigation. A cancelled visit cannot undo a write the hub accepted.
- Use `useSubscription` with a stable source that returns its unsubscribe function. Use `useLifetime` for a
  cancellable job. Keep subscriptions and polling inside the smallest component that needs their updates.

Network search lives in the lazy search page. Only a user action starts a job or asks for more places.
`useNetworkSearch` gives each command one abort signal for its request and subsequent status reads.
Leaving stops the client from following the search. The hub may finish work already requested.
Retry repeats the failed operation. A failed status read never repeats the original POST.

The regression tests use injected stores, deferred responses and the DOM harness. Run
`bun test --isolate test/account-visit.test.tsx test/ui-lifetime.test.tsx test/network-search.test.tsx test/check-ui.test.ts`
in `packages/web`.

### The mail check

`scripts/verify-mail.ts --html` is 414 checks in a browser and takes about two and a half minutes on a desktop. While
it was only run by hand it found bugs that nothing else did (Esc in the mail editor, the reply keys in a thread before
a second load, an untouched reply kept as a draft, a menu on a phone closing itself after a pick in the one before).
So it is a job, `mail`, but as minutes of browser work that most changes cannot affect, only for a change that can
reach what it looks at:

- `scripts/ci-changes.ts` holds the list (`MAIL`), each kind of path with its reason: mail's own code in the web app,
  the hub and the protocol (any path under their `src/` with `mail` in it); the demo world the check reads
  (`packages/hub/src/demo*.ts`); direct web mail imports and shared UI (`App.tsx`, the
  timeline and its stylesheet/box, menus, sheets, search, the sidebar, Accounts, routes, phone layers, themes, the
  shared stylesheet and its `styles/` partials, and client state including `client/`, `model/`, `store.ts` and `syncmodel.ts`). The check
  also covers the hub server, routes, store and schema, the check itself and its harnesses, the workflow and build inputs such as
  manifests, `bun.lock` and Vite config. `packages/hub/test/ci-changes.test.ts` covers path and event selection.
- `git diff --name-only --no-renames origin/main... | bun scripts/ci-changes.ts` says whether a branch will run it, and which path
  made it (`mail=true: packages/web/src/ui/Timeline.tsx affects shared mail UI`).
- A new file that mail is drawn in or written from goes on the list in the pull request that makes it.
- The list is a judgement, and something off it can still break mail. `.github/workflows/mail-nightly.yml` runs the
  check on main once a night (05:23 UTC) whatever changed, and by hand from Actions > Mail nightly > Run workflow. It
  also runs the check's three other worlds, each on a demo hub seeded for it: `--big` (years of Archive and a folder
  the hub does not follow), `--proton` (an account whose summaries carry no headers) and `--gmail`. A failure there
  fails that job and nothing else: what it finds gets fixed, and the path that let it through goes on the list.
- Without an address the check starts a demo hub of its own on a free port and a throwaway data dir, seeded for the
  flags it was given, and stops it when it ends. With one (`bun scripts/verify-mail.ts http://127.0.0.1:8700`) it uses
  that hub, which must be a fresh demo hub: reading marks its threads read, and the composer's run sends.

`bun run test` runs every package at once, the hub on 4 workers, and prints each package's output whole when it
finishes. The web suite uses Bun's `--isolate` so a file mocking the state module cannot change the signals or API
calls seen by another file. Flags after `--` go to each package's `bun test`, e.g. `bun scripts/test-all.ts hub -- -t "gap fill"` or
`-- --parallel=8`, and so do files: `-- test/mail-load.test.ts` runs that one, `-- --path-ignore-patterns=<glob>` all
but those, as CI splits the hub. The hub in one process, as before: `cd packages/hub && bun test`.

For web unit tests, call `createTestClient()` from `packages/web/test/fixtures/client.ts` inside each test.
It creates a store with its own redraw signals, in-memory settings and fake API. Register a response with
`client.answers.set(path, handler)` and inspect `client.asked` for requests. Missing paths reject locally.
Pass the client to the feature under test, as in `stream.test.ts`, `apps.test.ts` and `retention-load.test.ts`.
Components reading `useClient()` can take it through `<ClientProvider client={client}>`. Without a provider they
use the browser store. Existing imports from `state.ts` still refer to that store, so the old module mock remains
for tests of components that import it directly. Components using `useNavigation()` take their navigation capability
from `<NavigationProvider>` or `<NavigationScope>` (which also binds focusable DOM scopes for root-mounted overlays
and global shortcuts), falling back to `browserNavigation`.

## Startup

For HTTP integration tests use `await using hub = await startTestHub()` from
`packages/hub/test/fixtures/hub.ts`. It creates a demo hub on loopback port 0 with a fresh directory.
Fetch from `hub.url` and inspect `hub.store` in the same process. Disposal awaits `hub.stop()` and removes
the directory. For a custom configuration, `createHub(config)` in `packages/hub/src/runtime/create-hub.ts`
returns the bound port, URL, server, store and an idempotent stop function. The caller owns its data directory.
Use the CLI for tests that exercise process signals or upgrades between releases.

- `boot` downloads `web-dist`, starts a demo hub on a fresh data dir, and loads it in headless Chrome at a desktop's and
  then a phone's size: the inbox list, a conversation, Settings. Any uncaught page error, `console.error`, failed
  request (unless `EXPECTED` in the script lists it with its reason) or a service worker that does not register fails
  it. The browser is the first of `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable` on PATH, or
  `$DITHER_CHROMIUM` (scripts/browser.ts).
- Then, in the same job, `check:offline` (scripts/check-offline.ts, 10-20 s) at a phone's size against a demo hub: it
  loads the app twice and opens a conversation, waits for the snapshot and that conversation's kept page, verifies the
  service worker precached the critical app shell (entry/startup, `Timeline` + its non-heavy dynamic imports, picture
  packing `pack*`/`jpegtran*.wasm`, manifest/icons) without install-blocking heavy optional chunks, and verifies all
  remaining built assets live in `__LAZY__` and fill via non-blocking background fill into `dither-assets-*`. It then
  deploys a new build (a new id in `sw.js`) while every hashed file is gone from the hub and the HTTP cache is empty,
  so the new worker can only install and carry forward lazy assets from the old build's caches. It then stops the hub,
  empties the HTTP cache again and reloads: the conversation and an unvisited lazy screen (`Settings`) must show from
  the worker's caches with zero failed app asset requests. Last, it deletes a file the app's script imports from that
  cache and reloads with the hub still gone: the start must fail and say so (`dither:boot-failed`), and come back by
  itself once the hub is started again. Before the critical shell was precached, that offline start stayed on the logo
  (docs/android.md, "Starting fast").
- `perf`, beside it: `verify-perf --ci`, a warm-up and one run on a tenth-size world, judging renders, layouts, DOM
  nodes and bytes against `scripts/perf-baseline-ci.json` and printing the times without judging them (docs/perf.md,
  "In CI"). A change that moves a count on purpose updates that baseline with `--ci --update --runs 5` and says why.
- The hub's tests start the hub on databases older hubs left (`packages/hub/test/old-database.test.ts`,
  `schema-migration.test.ts`): it must copy the database aside, migrate cleanly to match a fresh database's full schema
  and integrity checks, survive code-only rollbacks onto a forward-migrated DB, roll back atomically on migration
  failure, log `startup: ready` and read back what the old hub stored. `schema-migration.test.ts` also asserts that all
  `hub.sqlite` DDL lives exclusively in `packages/hub/src/schema.sql` and `packages/hub/src/mail/schema*.sql` (no
  scattered `CREATE TABLE` / `ALTER TABLE` / `CREATE INDEX` in feature modules), with additive columns synced
  automatically by `syncSchemaColumns`. When a schema, store or migration file changes, including TypeScript under
  `packages/hub/src/store/` or `packages/hub/src/migrations/`, `bun run check:schema`
  (`scripts/check-schema-compat.ts`, in `test-hub`) checks out the base commit and runs a real 4-stage demo-hub cycle:
  base → forward upgrade to HEAD → code-only rollback to base → re-upgrade to HEAD, verifying search, writes, schema
  convergence, and SQLite integrity/foreign-key checks at every stage. `bun scripts/old-db-fixture.ts <commit> <name>`
  adds a fixture from another commit's demo hub (demo data only; it checks), for a migration that should be tried from
  a new schema era. `packages/deploy/test/deployer.test.ts` runs the deployer end-to-end across web-alone hot-swaps,
  routine and schema-changing restarts, broken-release rollbacks, and interrupted-deploy recovery. docs/deploy.md has
  the startup line.

## Android on an emulator

The Android app is tested in three layers, outside the required `check`:

- **Unit tests on the JVM** (`apps/android/app/src/test`, `./gradlew :app:testDebugUnitTest`, in android.yml): the
  app's logic that needs no device, such as the records `Arrived.kt` keeps for a push's copy and what a push's payload
  means to `Notifications.kt` (its tier, marks, chat, lines and pictures). A few seconds. `org.json` is the real
  library there (a test dependency): android.jar's copy is stubs that throw off a device. Logic that wants a test
  takes a `File` or a `JSONObject` rather than a `Context`, as `Arrived` does.
- **The app on an emulator** (`.github/workflows/android-device.yml`): `scripts/verify-android.ts` runs
  `verify-android-call.ts` (calls and rings: prompts, the call service, the shade's buttons; docs/android.md,
  "Testing calls") and `verify-android-media.ts` (playing in the background: the media service, its notification
  and session, the screen off; docs/android.md, "Playing in the background") against a demo hub, then
  `verify-android-arrived.ts` (a push's copy kept and shown offline;
  docs/notifications.md, "A copy in the push"). The debug build, an API 35 x86_64 emulator with KVM on a standard
  runner, its booted snapshot cached between runs. About 4 minutes of tests on a local emulator, plus the builds and
  the boot. It runs on pull requests that change `apps/android/`, the web files that talk to the app
  (the bridge, arrival, playback, device, notification, call, camera and push modules), the bridge schema and
  generator, or the Android scripts and workflows
  (`scripts/android-device.ts`, `android-release.ts`, `android-testpush.ts`, `verify-android*.ts`, `android.yml`,
  `android-device.yml`), on main for the same, and every night on main.
  The push test's pushes reach the app through the debug build's `DebugPushReceiver`, which takes the same path as a
  UnifiedPush message (`Push.arrived`). The calls test's rings come through real push: the hub's Web Push request,
  the app's UnifiedPush connector registering, decrypting and handing it on. Where the device has no distributor
  (CI's emulator) the test brings one, `apps/android/testpush`, whose server runs in the test
  (`scripts/android-testpush.ts`): the hub sends to it as to ntfy's server, and each body goes to the device over adb.
  A device with its own distributor (ntfy on a local emulator) uses that instead. A failed run uploads its
  screenshots (`android-shots`).
- **Required once steady.** The emulator job reports and does not block a merge until it has passed 20 runs on main
  in a row: `bun scripts/android-device-streak.ts` counts them. Making it required then means running it on every
  pull request, with a `changes`-style skip like ci.yml's, since a required check behind a `paths` filter never
  reports on a pull request outside those paths and holds it forever.

Locally (docs/android.md, "Testing on an emulator"):

```sh
bun run web:build
(cd apps/android && ./gradlew :app:testDebugUnitTest :app:assembleDebug :uitest:assembleDebug :uitest:assembleDebugAndroidTest :testpush:assembleDebug)
bun scripts/verify-android.ts --serial emulator-5584
```

What none of this covers in CI: a real distributor (ntfy) and its server delivering, and what can hold them up (a
connection that dropped, ntfy's 507 before it has connected); Doze and phone makers' battery savers; and a phone's
own WebView version. ntfy runs on a local emulator with it installed; the rest needs a phone.

## Flaky tests

A test that fails now and then teaches everyone to run it again until it passes, and then a real failure gets run
again too. So:

- **No retries.** No `--retry`, no `{ retry: N }`, no `retry` in a bunfig. A flaky test is fixed, or quarantined
  (below) until it is.
- **No sleeps.** A test waits for the event it needs: a promise, a callback, the flush that carries the change. A
  sleep long enough on one machine is too short on a busy CI runner, and long enough there makes the suite slow.
- **No timing gates.** No `expect(elapsed).toBeLessThan(…)`. Guard speed with what can be counted: the rows a query
  sorts, bytes, calls, features per example (docs/perf.md, "Budgets"). Times may be printed, never compared.
- **No `.only`.** It runs one test and quietly skips the rest.
- **A skip says why.** `test.skip` or `describe.skip` needs `// quarantine: <reason or issue>` on its line or the line
  above. A test that needs something a machine may not have uses `skipIf(!have)`.

### Ports

CI runs the hub's test files four at a time, and the stress run 15 times over. A port picked at random from a range
two files share (`19460 + random * 500`) is sooner or later picked by both ("Is port 19602 in use?"). So a server a
test starts listens on port 0 and the test reads the port it got:

```ts
hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, secret: 's' });
port = hub.start().port!;
```

The same for `Bun.serve`, `Bun.listen` and a dither-accounts manager (`createManager({ port: 0 })`), and for the hub's
plain listener beside TLS (`plainPort: 0`, then `hub.plain.port`). Something told its port before it listens (a hub
run from main.ts, Dovecot) gets one the OS picked: `freePorts(n)` in packages/hub/test/fixtures/port.ts. A port
nothing listens on, for a test of what happens then, is port 1.

### Code that works in slices

Some hub code works for a few milliseconds at a time and leaves the rest for the next call: the inbox's `sync` and
`pump` (attention.ts) and mail's rescoring (mail/attention.ts). Each call takes at least one step, so the rest is never
stuck. A test that wants everything done calls again while `busy`. A test about the slicing itself sets
`budgetClock` to a test clock, and sees the cut every time instead of now and then (mail-attention.test.ts,
attention.test.ts).

Longer background jobs are generators that yield the rows they worked through every few thousand (`slices.ts`): the
embedder's refit and the media archiver's walks (docs/perf.md, "After a restart"). `sliced` runs one with a turn of the
event loop between slices; `whole` runs it straight through. A test passes slice options that end a slice at every
chance (`clock: () => 0, budgetMs: 0`) and an `onSlice` that collects each slice's rows: it then holds the most rows
a slice may work through, and the answer to be the same as straight through (stalls.test.ts). No times.

### Finding a race

A race rarely shows on an idle machine. Run the test many times with the machine busy:

```sh
cd packages/hub
for i in 1 2 3 4; do timeout 300 sh -c 'while :; do :; done' & done   # at most 6 on a shared machine, time-limited
bun test test/mail-attention.test.ts -t "Sam wrote to you" --rerun-each=300
bun test --rerun-each=3 --parallel=4                                  # or the whole suite
kill %1 %2 %3 %4                                                       # or let timeout end them
```

- Judge by counts: "2 of 300" before a fix, "0 of 300" after.
- Once it fails, log what the code decided at that moment (a budget cut, a timer firing) and match it to the
  failures. Then write a test that makes that ordering happen every time (a test clock, a promise held back) rather
  than by load.
- `--rerun-each` runs a file again in the same process: modules it imports keep their state. A test may not lean on
  what an earlier run left there. The demo world kept the groups that about.test.ts renamed until a new world began
  resetting them.
- A `beforeAll` that times out under load is often many small writes, each its own transaction and its own fsync.
  On a busy disk one fsync can take tens of milliseconds; one transaction around the setup makes it one. When the
  writes are the code under test, one at a time (the media archiver's, in gapfill.test.ts), `PRAGMA synchronous = OFF`
  on the test's database drops their fsyncs: nothing in a test has to outlive the process. A store the test never
  opens again from its file can be `new Store(':memory:', …)`, with no disk at all (jobs.test.ts). When the syncs
  can't be switched off (secret files, a test hub's token and askers files, the checkpointer's own connection, a
  store opened and closed again from its file with its copy before migrating, a nightly copy), put the test's files on
  a memory filesystem: `memTempDir` (test/fixtures/memdir.ts) makes the directory under `/dev/shm`. A store closed
  once still syncs its file on the way out: a test that keeps a database file for any reason keeps it there.
  `strace -f -c -e trace=fsync bun test <file>` counts them, and `strace -f -w -c` shows the wall time they take.
- A test clock moved hours on steps through every timer due on the way: a loop that looks for work every 5 s fires
  17,000 times in a day, each with a few turns of the event loop and its queries (0.6 s of jobs.test.ts's repeat run).
  Stop the loop, `advance` the clock to just before what the test waits for, then start the loop again.

### A race in the page

The same for the web app: a count in a browser check that is off once in CI and never on a desktop, even one held to
two cores or with its CPU throttled, is a race between the page's own tasks. A throttle slows every task alike and
keeps their order. What changes the order is the main thread being held at odd moments, as a starved runner holds it.

- `DITHER_JANK=1 bun scripts/verify-timeline-scroll.ts` (or any check that uses `scripts/browser.ts`): every page the
  check opens spins its main thread for 50 to 400 ms at a time, with gaps of up to 400 ms, from its first script on
  and again after each reload. `DITHER_JANK=20-150/100` sets the hold and the longest gap. The check prints the seed
  it took (`DITHER_JANK=50-400/400@7`), which names the same holds again.
- `bun scripts/jank.ts -- <the check and its arguments>` runs the check 20 times that way, three at a time, each with
  a seed of its own, and counts: which runs failed, the lines they failed on (most common first), each run's whole
  output in a directory, and the command for one of them again. `--runs=`, `--parallel=`, `--jank=`, `--seed=`.
  `{port}` and `{dir}` in the check's arguments become a free port and an empty directory for each run:
  `bun scripts/jank.ts --runs=60 -- bun scripts/verify-perf.ts --ci --only desktop --web packages/web/dist --port {port} --work {dir}`.
- Judge by counts, as above: the scroll that fetched two older pages for one was 420 messages for 360 in 1 CI run of
  60 and in none of 100 plain runs on a desktop. `jank.ts` on `verify-perf.ts --ci --only desktop` failed 3 runs of 24
  on the build before its fix, on the line CI failed on (`1x.older.msgs 360 420`), and none of 24 on the build after
  (docs/perf.md, "Two pages for one at the top edge"). The counts verify-perf judges hold still while the page is
  held, so a failure there is the page's order and not noise.
- Then log what the code decided in the odd runs (a temporary build that pushes the decision's inputs to an array on
  `window`, read back by the check when its count is off), and write the test that makes that order happen every
  time.
- A check that passes plain and fails held is not always a bug in the app: a wait in the check that is too short
  for a page running at half speed fails too. Read which line failed before believing either.

### The hygiene check

`bun run check:tests` (scripts/check-tests.ts) runs in CI's typecheck job and takes about 0.1 s. It reads every
package's tests (`*.test.ts`, `*.test.tsx` and everything under a `test/` directory) and fails on:

- a `.only`, under any name test, it or describe is imported as;
- a retry: `retry:` in a test, `retry` in a bunfig.toml, `--retry` in a package.json, a workflow or a script;
- a `.skip` without its `// quarantine:` note;
- a port picked with `Math.random()`, or written as a number of 1024 and up: a port-named key or variable set to one
  (`port: 18460`, `const IMAP_PORT = 18580`), `.listen(8080)`, `'--port', '8494'` ("Ports" above). One that has to
  be fixed says why with `// fixed-port: <reason>` on its line or the line above;
- more real-time waits or clock reads in a file than scripts/test-waits.json allows.

The ratchet counts four things per file: `Bun.sleep(…)` (not `Bun.sleep(0)`, which only yields), `setTimeout` used
as a wait (a resolver handed to it, or inside a `new Promise`), `performance.now()`, and `Date.now()` less a variable
or compared with one. Comments and strings don't count.

- A file's count may go down. The check then says so, and `bun run check:tests --update` writes the lower number.
- A count never goes up, and `--update` never raises one. A new file starts at 0.
- A wait that has to be real (a test of a real timer, a script against a live server) ends its line with
  `// wall-clock: <reason>`, so the reason shows in review.

At the start (2026-11-10): 105 sleeps, 0 setTimeout waits, 6 performance.now() and 27 Date.now() deltas, most of them
in the mail tests' `until` helpers and the adapters' tests.

### The stress run

`.github/workflows/stress.yml` runs `bun scripts/stress.ts --packages=all --rerun-each=15 --parallel=4` once a day
(07:17 UTC), and by hand from Actions > Stress > Run workflow, which asks how many runs and which packages (`all`,
`hub`, `web`, `protocol`, `deploy`, `approvals`, `desk`, `adapters`, or a comma-separated list). That stresses every
package's suite 15 times (~10 min for hub plus ~10 min for the rest, ~20 min total). Any failure fails the job, and the job's summary
lists each failing test with how many of its runs failed. Nothing else happens: no issue, no message beyond GitHub's
own.

The same locally: `bun scripts/stress.ts --rerun-each=3` (defaults to `hub`), `--packages=all` or
`--packages=web,protocol,deploy,approvals,desk,adapters` (or positional package names), and after `--` (when targeting a
single package), files or `-t` for bun test. What it finds gets fixed. If that can't happen at once, the test is
quarantined with a note naming the issue.

### The nightly perf run

`.github/workflows/perf-nightly.yml` runs `verify-perf` once a night (04:41 UTC) on the full-size world, at 1× and 4×
CPU for the desktop, the phone and fetching ahead, five runs each, and by hand from Actions > Perf nightly > Run
workflow. It judges nothing: each night's medians and spread go as one line onto the `perf-history` branch, and the
job's summary flags what moved against the nights before (a time by 15%, a count outside what its runs came to), with a page of charts as the
artifact `perf-trend`. It fails only when measuring breaks. docs/perf.md, "Nightly trends".

### Parity audit

`scripts/audit-parity.ts` (logic in `packages/hub/src/parity.ts`, tests in `packages/hub/test/parity.test.ts`) reads
a hub database and says, in counts only, what a wrong message id leaves behind: an edit stored as a message of its own
(a row whose `edited_ts` is another row's `ts`, same chat and author), replies to rows that are not there (with a quote,
and naming a time some row was edited at), edited messages reacted to far less than the rest, reactions, tallies,
files and history rows whose message is gone, and edited messages with no edit history row. With
`--signal-desktop <profile>` it also compares the hub with a linked Signal Desktop, read by the importer's own reader
(docs/import-signal.md) into a temporary plain copy that is removed after: per chat, over the time both cover,
messages, edited ones, reactions and files on each side, which of Desktop's the hub lacks, which of the hub's Desktop
does not know, and reactions the hub dropped.

```sh
bun scripts/audit-parity.ts                                # the live database, every network
bun scripts/audit-parity.ts --network signal --signal-desktop ~/.config/Signal --days 30
bun scripts/audit-parity.ts --db <copy.sqlite> --direct --json
```

It never opens the live database: it copies it with `sqlite3 -readonly <db> "VACUUM INTO '<tmp>'"` into a private
temporary folder and removes it when done; `--direct` opens `--db` itself, read-only, for a copy or a test database.
Chats and messages are named by hashes of their hub ids (`--show-ids` for the ids). `--self <aci>` and
`--desktop-key <hex>` are for a Desktop whose database does not say whom it is linked as, or whose key a keyring holds.
It exits 1 when it found an anomaly or a mismatch, 2 when it could not run.

## Checks across the code

Three checks look at the whole code base rather than one feature, cheap enough for every run (CI's typecheck job). The
first two follow checks T3 Code has (apps/mobile/src/dependency-graph.test.ts, its `knip:check`, apps/web's
chunk-cycle guard), the third its test environment (packages/shared/src/testing/providerEnv.ts).

### Import cycles

`bun run check:cycles` (scripts/check-cycles.ts, under a second) fails on any static import cycle among the files of
one package's src/: a imports b, and b imports a, through any number of files. In a cycle the order modules run in
depends on which is loaded first, so a value one reads while it loads (a constant, a signal, a class it extends) can
be read before it exists: a TDZ error, or `undefined`, that shows in one load order and not another, or only after the
bundler moves code between chunks. Type-only imports, `import()` and tests do not count.

The way out is a module of its own for what both sides need, that imports neither. On 2026-11-14 there were four:
- the web app's state.ts, snapshot.ts and ringing.ts: the browser store in store.ts uses client/store.ts,
  the HTTP call lives in api.ts, and state.ts re-exports both;
- 34 components through menus.tsx and bits.tsx: one account's menu is in ui/accountMenu.tsx, opening a conversation
  (openConv, homeRoute, openAbout) in opening.ts, the long-press in ui/longpress.ts, the picture viewer's signal in
  viewer.ts, and openPlaceMenu in menus.tsx;
- the hub's attention.ts and owed.ts: the reply tallies are in tally.ts.

The web build fails on a cycle between its output chunks too (vite.config.ts `chunkCycleGuard`): rolldown can make one
from modules that have none, and a chunk that runs before one it imports from blanks the app at load, in a production
build only.

### Escape and back

`bun run check:escape` (scripts/check-escape.ts, about a second) holds two things (docs/desktop.md "Escape and back"):
every handler in the web app that acts on `'Escape'` or `"Escape"` calls `preventDefault()` on the Escape-handling
branch itself (not merely in another branch or elsewhere in the function), or says why not in a comment starting
`escape:` just before it, and listens from a `useLayoutEffect` (one added in a `useEffect` starts after the next paint,
so an Escape the moment its popover is drawn would go past it and leave the page); and scripts/verify-back.ts covers
every route view in routes.ts and every component that opens a layer (`pushLayer` or `useLayer`), or names it in its
`UNCOVERED` with the reason. A new page or overlay fails the check until its way back is checked, or the reason it
cannot be is written down.

### Redraws

`bun run check:redraws` (scripts/check-redraws.ts, a few seconds) finds a component that may show stale data: one
Preact may skip drawing again (including components wrapped in `memo()` or `memoOn()`), that reads the hub's data
while it renders (in its body or in `memoOn`'s `look` callback) and none of the signals that move when it changes
(docs/perf.md "What redraws"). It follows calls through the web app with TypeScript's checker, so a helper in `model/`
that reads `db` counts for the component that calls it. `--why` prints how each reaches the data.
scripts/redraws-known.json lists the ones found when it began; it should only shrink.

Reads of `quoted` and the five normalized entity tables (`accounts`, `identities`, `persons`, `spaces`,
`conversations`) use `ObservableTable`. The checker counts a tracked read as a subscription for that read alone.
Mixing it with `peek`, a timeline or a plain field still requires the matching signal. See
`packages/web/test/redraws.test.ts` for examples and `observable-table.test.ts` for key isolation and cleanup.

The public `model.ts` re-exports the modules in `packages/web/src/model/`. These cover identity display,
conversation names and routes, network links, places and rail order, notification rules, unread counts and inbox
rows. The shared memos live in `cache.ts`. Run `model-memo.test.ts` and `model-incremental.test.ts` when changing
how they update. Changes anywhere under `model/` also select the mail check.

### Unused code

`bun run knip` ([knip](https://knip.dev), config in knip.ts) runs two passes concurrently.
- over every package: a file nothing imports, a dependency no file uses, and an import of a package its package.json
  does not list (one that resolves here only because the workspace hoists it, and breaks on a clean install);
- over the hub, the web app, the protocol, desk, deploy, approvals and the scripts: an export nothing imports, an exported type,
  class member or enum member nothing uses, and a thing exported twice. The adapters are left out: dither-accounts'
  extractors are where they are written (scripts/accounts-sync.ts), and these copies only fall further behind.

Knip follows imports from each package's entry points in `knip.ts`, including the workers, tests and Discord lab
scripts. Some web components store a dynamic import and read its exports later. When Knip cannot follow that access,
add the source path to `LAZY_KNIP_ENTRIES` in `packages/web/build/entries.ts`.
Manual, live-account, and hardware verification scripts live under `scripts/manual/` (`scripts/manual/README.md`)
and are excluded from `knip.ts` so unrun probes do not keep unused exports alive, while still typechecked by
`scripts/tsconfig.json`.

The compiler reports the rest: tsconfig.base.json has `noUnusedLocals`, so an unused import, variable, function or
private member fails `bun run typecheck` (the adapters' tsconfigs turn it off, for the same reason as above). An export
knip finds unused loses its `export`; if nothing in its file uses it either, the compiler then says so and it goes.

On 2026-11-14 that was 552 exports nothing outside their file used, in about 220 files: 536 lost their `export`, and
16 went with their code, nothing using them at all. The compiler then found the unused imports, constants and functions
(`quietHere`, `replacePage`, `railCommunities`, `emptyDraft`, a script's thread reader among them), deleted too. Seven
scripts imported `@dither-chat/protocol` with the root package.json not listing it.

### The environment

Each package's bunfig.toml preloads scripts/test-env.ts, which clears every DITHER_* variable before the tests run
(but DITHER_CHROMIUM, DITHER_DAVE_DIR and DITHER_ACCOUNTS_REPO, paths to tools and checkouts tests skip without). The hub and the adapters read their
settings from those variables, and a test that starts a hub passes its environment on, so a shell with one set (for a
demo hub, a lab, a replay) ran the tests on other settings than CI's: with DITHER_MEDIA_ALLOW_PRIVATE=1 three of the
media fetcher's address-guard tests failed. A test that needs a setting sets it. `DITHER_TEST_KEEP_ENV=1` keeps them,
to try a test on a setting on purpose.

CI browser verification scripts share `scripts/demo-harness.ts` (`startDemoHub`, `until`, `cleanDemoEnv`), which
strips stray `DITHER_*` variables in the same way (honoring `DITHER_TEST_KEEP_ENV=1` and defaulting
`DITHER_DEMO_CHATTER=0` and `DITHER_CALENDAR_URL=off`), reuses `--web <dir>` or a prebuilt `packages/web/dist` when
present (or rebuilds fresh where a script requests `build: 'always'`), allocates a free loopback port and temporary data
directory, and guarantees subprocess and temp-dir cleanup on `stop()`, `exit`, `SIGINT`, and `SIGTERM`.

Demo contacts still type and reply to direct messages with background chatter off. For pointer checks where a
delayed reply could move the target, pass `env: { DITHER_DEMO_REPLIES: '0' }` to `startDemoHub` as in `scripts/verify-edit.ts`.

### Shared demo scenarios

Use `loadScenarios(hub)` from `scripts/scenarios.ts` after `startDemoHub()`. It loads the typed bootstrap and
refuses empty or non-demo account lists. Pass `'presence'` or `'online'` as the second argument when a check
depends on those startup events. `packages/hub/src/demo-scenarios.ts` locates the shared Discord channel,
presence examples, single and cross-network edit routes, attachment chats, client surfaces and unread Zulip
topic. A missing role fails with its description. The scroll check also measures available message history
because the bootstrap has no page sizes.

## JSON endpoint contracts

Define shared JSON calls under `packages/protocol/src/http/` and re-export them from `endpoints.ts`.
Keep the inbox's startup dependencies in `inbox.ts` and group other contracts by feature so a lazy screen's
paths and validators can stay in its chunk. Use type-only imports for payloads.

```ts
// protocol
export const example = endpoint<{ saved: boolean }, { text: string }, { draft?: '1' }>()('PUT', '/api/example/:id');

// hub
route(router, http.example, async ({ params, query, json, ok }) => {
  const { text } = await json();
  return ok({ saved: save(params.id, text, query.draft === '1') });
});

// page
const result = await callEndpoint(http.example, { params: { id }, query: { draft: '1' }, body: { text } });
```

The template supplies parameter names and any router constraints. `buildPath` escapes each segment and
omits undefined query values. The hub takes the first value of each query key as a string by default.
Use a query decoder for numbers. Optional `params`, `query` and `body` decoders return `ValidationResult`.
A failure becomes a 400 with the decoder's error. The router still caps and checks the JSON object when
the handler calls `json()`, so feature and access checks can run first. Keep domain checks in the handler
where they need hub state. Types alone do not validate incoming data.

The page uses the usual `api()` hooks, login handling and cancellation. For binary or streaming responses,
keep the existing router and fetch APIs. Both packages' `test/http-contract.test.ts` cover the wire format and
negative type checks. The hub test also checks every declaration against `buildApiRouter`.

## Web build entries

`packages/web/build/worker.ts` compiles `src/worker/sw.ts` into one classic script for Vite dev, production
and worker-scope tests. Production stamps the build id and both manifests after the app assets are known.
The URL stays `/sw.js`. Pages and installed workers can span releases, including in Android WebViews.
Keep both directions in `src/worker/messages.ts`, preserve the bare `skipWaiting` and `canReply` strings
and tolerate unknown tags and missing optional fields. Check upgrades with `scripts/verify-update.ts`
and offline startup with `bun run check:offline --web packages/web/dist` after a build.


`packages/web/build/entries.ts` lists source paths relative to `packages/web`. Keep it free of app imports. Vite uses
`CHAT_COMMON_ENTRIES` to group shared chat code, including protocol helpers. The service worker precaches the static
dependencies of `CRITICAL_STATIC_ENTRIES` and follows dynamic imports from `CRITICAL_DYNAMIC_ENTRIES` up to the startup
bundle. `HEAVY_OPTIONAL_ENTRIES` keeps optional views and vendor assets out of that traversal so they can load after
activation. Knip imports its lazy entry list from the same file. The bundle test checks that every listed source exists,
the critical offline paths are present and heavy chunks stay lazy.

## Stylesheets

`packages/web/src/main.tsx` imports `styles.css` first. That entry sets the cascade order (`tokens`, `base`, `layout`,
`components`, `overlays`, `utilities`) and imports each global sheet under `styles/` once, in order. Keep the layer
block in each partial and use a direct `@import './styles/name.css';` in the entry. Order within a layer matters for
equal-specificity rules. Shared sizes and z-index tokens live in `styles/tokens.css`, theme colours in `themes.ts`.

For styles private to one component, use a sibling `Component.module.css`, import it as `styles` and use
`class={styles.title}` in TSX. Vite scopes local names and loads the CSS with the component. Anchor element selectors
to a local class. Give any `:global(...)` selector a `/* css-scope: <reason> */` comment directly before its rule.
Use stable attributes or accessible names for DOM tests. Both modules and global sheets go through the custom-property
check and `bun run check:ui` (pill radii, kit restyles and numeric z-index). The production bundle test checks the
scoped names used by Timeline and Settings against their emitted CSS and service worker tiers.

A plain component stylesheet such as `ui/feed/feed.css` is global once loaded. A selector that uses only shared
classes can change the rest of the app after the component first appears.
On 2026-11-14 the X feed's `.composer { … }` (its post box) drew a
second frame around the chat's message box once the feed had been opened, and the @ picker's `.mc-note` and `.mc-more`
restyled the mail composer's own (the picker's classes are `mp-` now).

`bun run check:css` (scripts/check-css.ts) runs in CI's typecheck job and takes about a second. Each such stylesheet
is owned by the files that import it and the files only they import; one in a directory of its own under ui/ by every
file in that directory. A class is the sheet's own when it is written in those files and in no other (as a word in a
string or template literal whose words could all be classes). Then:

- every selector in it — including every branch expanded from `:is(...)` and `:where(...)` — names at least one class
  of its own (`.thread-focal .post-composer`, not `.composer`, `:is(.my-own, .composer)`, `.on`, `button` or
  `textarea:focus` alone);
- a class it styles as a whole selector (`.x`, `.x:hover`, or via `:is(.x)`/`:where(.x)`) is not styled that way in
  a global partial or another component's sheet too;
- every `var(--name)` without a concrete fallback (including inside another `var()`'s fallback), across all stylesheets,
  references a custom property declared in CSS, `themes.ts`, `index.html`, or JS/TSX.

The fix is a class of the component's own: rename the shared one, prefix it (`post-`, `mp-`), or put the component's
root class in front. A box the rest of the app draws for the component (the feed's `.feed-pane`) is styled in
`styles/conversation.css`, so it holds before the component loads. Explain any exception in a comment immediately before the rule
with `/* css-scope: <reason> */`.

### Sideways overflow

A box that scrolls up and down (a chat, a list, Settings) scrolls sideways too as soon as anything in it is wider than
it is. A flex or grid item is never narrower than its longest word unless told so (`min-width: 0`, `minmax(0, 1fr)`),
so one long unbroken word (a web address, a long name) in a row widens the row past the window, the whole chat gets a
sideways scrollbar, and a focus can then shift it sideways. On 2026-11-20 a chat beside the details panel did.

So `body` sets `overflow-wrap: anywhere`: a word breaks where it must instead of holding its box open, and text that
fits is laid out as before. What stays on one line on purpose (`white-space: nowrap`: a name, a handle) ends in "…"
(`overflow: hidden; text-overflow: ellipsis`) or is the app's own short words; initials in a picture keep `nowrap`.
The chat's `.timeline-inner` clips sideways (`overflow-x: clip`) as a safety net for what still gets through.

`bun scripts/check-overflow.ts` (`bun run check:overflow`, in CI's boot job, about a minute) opens the demo world's
pages (a chat of each network and shape, profiles, Settings, the feed, mail, search…) at a computer's size, with the
details panel open, at 840 and 640 px with a mouse and at phone size with touch. It fails when a box that scrolls
up and down is wider inside than it is, as drawn or with one of the hub's texts (a string from an `/api/` answer) made 40 characters longer with an
unbroken word. A box meant to scroll sideways sets `overflow-x` in a rule of its own (a code block, a row of chips).

## Videos and screenshots for a pull request

Per [CONTRIBUTING.md](../CONTRIBUTING.md), every pull request that changes something you can see demonstrates it in its
description: a short demo video for features and interactive flows, or before and after screenshots for a simple static
UI change. `scripts/pr-shots.ts` captures both from one file of steps and puts them where the description can show them.

```sh
bun scripts/pr-shots.ts take steps.ts --out /tmp/shots [--only after] [--adversarial]  # demo hub(s), video + shots
bun scripts/pr-shots.ts push /tmp/shots --pr 123                                       # onto pr-screenshots as pr-123/
```

- **The steps** are a TypeScript file whose default export drives one page: `open('#/inbox', { theme, phone })`,
  `click(selector)`, `type(text)`, `until(expression)`, `shot('name')`, `const stop = await record('demo')` ... `await stop()`,
  and `page` itself for anything else (`scripts/browser.ts`). It runs twice, with `side` saying which: a step for
  something the base does not have goes under `if (side === 'after')`. The file's opening comment in the script has one
  whole. It can live anywhere; nothing of it is committed.
- **take** builds the base (the commit this branch left `origin/main` at, in a worktree of its own that it removes)
  and this checkout, starts a demo hub from each on a free port with a throwaway data dir, and writes
  `<name>-before.png` / `<name>-after.png` for `shot()` and `<name>-<side>.mp4` plus an inline `<name>-<side>.gif`
  preview for `record()` (using `ffmpeg`). Both worlds are seeded the same, so a pair differs only by the change.
  `--only after` for a new feature or video, `--adversarial` to enable adversarial demo data (voice channels, presence,
  kept deleted messages), `--env DITHER_DEMO_MAIL_BIG=1` for another demo world, `--web <dist>` to reuse a build.
- **Inspect every video and picture before pushing.** Only the demo world's invented people and words may show: never a
  live hub, a real account or a real screen. `take` pushes nothing for that reason.
- **push** commits the media (`.png`, `.gif`, `.mp4`, `.webm`) to the `pr-screenshots` branch (which holds only PR media
  and is never merged) under `pr-<number>/`, pushes it, and prints the Markdown for the description: a before | after
  row for each screenshot pair, plus inline animated previews with full `.mp4` links for videos. `--dry-run` stops before
  the push. Taken again after a later commit, the same names replace the old files and the description's links stay valid.

## Interactive demo for a pull request

When a pull request changes interaction, layout or flow that static pictures do not show well, `scripts/pr-demo.ts`
builds an in-browser-only static before/after comparison bundle with no hub behind it.

```sh
bun scripts/pr-demo.ts build --out /tmp/demo --pr 123           # builds before + after, harvests demo data, verifies in Chromium
bun scripts/pr-demo.ts publish /tmp/demo --slug pr-123          # uploads with demo-pub and prints PR Markdown
bun scripts/pr-demo.ts build --out /tmp/demo --publish --slug pr-123  # build, verify and publish in one step
bun scripts/pr-demo.ts refresh-wrapper /tmp/demo                # updates an existing bundle's index.html wrapper in place
```

- **How it works.** For each side (`before` at the merge base with `--base`, in a temporary worktree, and `after` from
  this checkout, built with `--base ./` into its own output directory without touching `packages/web/dist`), it starts an
  ephemeral `--demo` hub, harvests its API answers and media files into `demo-data/` (`scripts/static-demo/harvest.ts`),
  and injects a standalone browser shim (`scripts/static-demo/shim.ts`, bundled as `demo-shim.js`) before `index.html`'s
  inline scripts. The shim isolates storage in memory, stubs IndexedDB and service workers, serves `demo-data/` over
  `fetch`/`WebSocket`/`XMLHttpRequest`, and supports local in-memory sending, reading, reactions, edits/deletes, mail
  actions and search. Both preview frames share the host pointer, so the static build sets `VITE_STATIC_DEMO=1`
  to simulate touch for the Phone preset (up to 480 px). Only the static build uses that override.
- **Shim layout.** In `scripts/static-demo/`, `isolation.ts` installs storage and worker stubs. `transport.ts`
  handles sockets and upload requests. `store.ts` caches harvested pages per frame and tracks uploads, sends,
  search and live event sequences. `fetch.ts` handles media and dispatches API requests to `timeline.ts` for
  chats and messages, `content.ts` for mail, feeds, graphs and profiles, and `settings.ts` for preferences,
  scheduled sends and other services. `shim.ts` installs these pieces and the wrapper bridges.
- **Comparison wrapper.** The bundle's root `index.html` (`scripts/static-demo/wrapper.html`) hosts `./before/` and
  `./after/` in iframes with Side-by-Side, Flip (`Space` / `1` / `2`), Before-only and After-only layouts, scaled
  desktop monitor presets (**Full** `1440×900`, `1920×1080`, `2560×1440`; **Half** `960×1020`, `1280×1380`, `1280×800`;
  **Phone** `390×844`; and **Fill** native 1:1 pane), automatic `ResizeObserver` fit-to-pane scaling with a `Fit` / `100%`
  toggle so Side-by-Side renders true desktop layouts rather than collapsing into mobile width, synced hash navigation
  (with a route divergence guard so a route unique to one side never bounces the other side back), semantic action and
  scroll synchronization (`Sync actions`: mirrors clicks, scrolling, typing, toggles, and overlay Escape across matching
  controls by `data-track`/row label/ARIA role while safely skipping controls that only exist on one side),
  Dark/Light theme switching, preset route buttons (`--routes`), and Reset. Initial state can be linked via
  `?mode=split|flip|before|after&viewport=full|1080p|1440p|half|half-1440p|phone|fill|WxH&scale=1&syncActions=0&route=...&theme=...`.
  Existing bundles keep their `before/` and `after/` builds untouched and can be updated in place with `refresh-wrapper`.
- **Verification.** Unless `--no-verify` is passed, `build` serves the bundle from a plain static HTTP server (no hub)
  and opens `before/`, `after/` and the wrapper in headless Chromium (`scripts/browser.ts`), failing on any page error,
  `console.error` or failed HTTP request.
- **Options.** `--only before|after` builds one side; `--scenario <list>` sets `DITHER_DEMO_SCENARIO`; `--env KEY=VALUE`
  passes extra hub settings; `--routes <hash1,hash2>` (or `Label=#/hash,...`) sets the wrapper's preset buttons.
- **publish** runs `demo-pub put <slug> <dir>` (override the binary with `DEMO_PUB_CMD`, or fallback URL base with
  `DEMO_PUB_BASE_URL`; `--dry-run` skips the upload) and writes ready-to-paste PR Markdown to `<dir>/demo.md`. Only the
  demo world's invented data is ever harvested.
