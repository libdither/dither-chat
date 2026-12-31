# People graph

Who you actually spend attention with, and where your circles overlap: everyone your accounts interact with across
direct chats, group chats, servers, and voice calls, mapped by **shared attention time** (minutes).

**Getting there.** The graph button in the People header (between New message and Order), or `#/people/graph`. On a
phone it is a page of its own over the People list; a swipe right moves the graph and does not go back, the back
button does.

Code: `packages/hub/src/graph.ts` (`GET /api/graph`), `packages/hub/src/attention-time.ts` (`GET /api/graph/time`,
worked out on `closeness-worker.ts` alongside `closeness.ts`), `packages/web/src/graph/` (`GraphView.tsx` view and
hover-live inspector, `timeModel.ts` shared-time weighting, perspective and multi-hop walk, `blobs.ts` smooth-min SDF
place contours, `force.ts` spatial-hash force layout, `TimeGraphCanvas.ts` 2D canvas renderer and controls),
`packages/web/src/ui/GraphPane.tsx` (lazy loader). Checked end to end by `scripts/manual/verify-graph.ts`.

## Shared attention time

Instead of arbitrary per-channel scores, every interaction converts into one physical unit — **minutes of shared
attention** — between every pair of people (including you) across four channels:

- **Direct chat sessions**: consecutive message gaps up to 5 minutes count as elapsed conversation time (with a
  0.15 min turn floor when speakers alternate so quick replies still count, and rapid multi-texting by one person does
  not inflate the clock); a new burst after a gap longer than 5 minutes opens with a 0.5 min quantum.
- **Group, thread, and small-channel co-presence**: 5-minute active windows where 2 to 25 distinct people write; each
  pair active in the slot splits that window's span by `1 / (k - 1)` (the same attention-splitting law as voice calls).
  Larger crowds (> 25 active writers in a slot) count for nothing.
- **Explicit responses**: replies in non-direct chats (0.75 min), mentions of you by name (0.50 min, excluding
  `@everyone` / `@here`), and reactions (0.20 min).
- **Voice calls together** (only with the adversarial voice log on, `docs/history.md`): `sharedMs / 60_000` from
  `voicetime.ts`, already split by `1 / (k - 1)` for 2 to 25 speakers and capped at 3 hours per stretch, keyed to the
  server the voice channel belongs to.

Bots count for nothing, and no message text or profile fields are ever read — only timestamps, ids, reply/reaction
links, and mention flags.

Each channel is accumulated in three exponential half-life windows: **All time** (no decay), **1 yr** (1-year
half-life, default), and **2 mo** (2-month half-life). Directionality (`a -> b` vs `b -> a` at the 1-year half-life)
is tracked per pair so the client can compute:

- **Reciprocal mutual time** (on by default): `2 × (√((t_ab + 1)(t_ba + 1)) - 1)`, which keeps balanced two-way
  conversations near full value while discounting one-way broadcasts or unanswered messages.
- **Time vs % Share**:
  - **Time** ranks pairs by mutual minutes spent together (absolute attention).
  - **% Share** divides each side's time with the other by their total observed attention time (with a 10-minute
    Laplace prior) and takes the symmetric geometric mean `√(f_A · f_B)`. This puts a person who spends 60% of their
    limited chat time with you on par with a very active chatter.
- **Multi-hop indirect closeness**: a time-budget Personalized PageRank walk over the pairwise attention graph surfaces
  friends-of-friends and shared bridges between people who have never spoken directly.

`GET /api/graph/time` answers `{ people, places, pairs, me, members, peopleMeta, at }` with an `ETag` (supporting
`304 Not Modified`): `people` starts with `'me'` followed by up to 1,500 person keys (merged identities share one
person key so merges apply immediately without recomputing), `peopleMeta` inlines each kept person's name, picture,
networks, and direct-chat flags so the graph view needs only one request (never fetching `/api/graph`), `places` lists
each direct-chat network bucket (`dm:<network>`), group chat, and server/space referenced (with icons and member
totals), and `pairs` encodes each active pair flat as `[a, b, activeMonths, abPct, placeCount, placeIndex, ...12
tenths-of-minutes]`. The hub runs it off the main thread on its own `closeness-worker.ts` worker (separate from
`closeness.ts` so the two never queue behind each other), persists incremental rollups in `rollup_cache` so restarts
hydrate immediately and refreshes (including historical backfill) only scan rows past the last watermark, and caches
both the 30-minute rollup and the projected view (invalidating immediately on person merges, edits, or retention
changes without busting on background sync churn).

`GET /api/graph`, `GET /api/graph/activity`, and `GET /api/graph/tuning` (`closeness.ts`, `graph.ts`) remain available
for Profile **People in common** (`docs/profile.md`) and **Same person?** (`docs/same-person.md`).

On the hub, `packages/hub/src/graph-priors.ts` (`Closeness.peekPriors()`) projects the cached `AttentionTimeRun` into a
soft 1–2 hop peer neighborhood kernel $K(u, v)$ (excluding `'me'`), symmetric cluster affinity for group explaining-away,
and effective independence $n_{\text{eff}}$ for discounting correlated intra-cluster bursts — feeding graph-aware reply
probabilities (`needsreply.ts`) and Empirical-Bayes visit duration estimation (`timecost.ts`, backtested by
`scripts/time-backtest.ts`).

## Smooth-min place blobs and layout

- **Place contours (`blobs.ts`)**: servers and group chats are drawn as smooth organic shapes around their active
  members using polynomial smooth-min (`smin`) signed distance fields rather than metaballs, so silhouette radius stays
  constant regardless of server size while nearby members blend with liquid fillets. Smooth-max (`smax`) carves gently
  around non-members sitting nearby, and marching-squares contours are refined with two passes of Chaikin corner-cutting
  into quadratic Bezier curves. Direct chats (`dm:*`) contribute to pairwise time without drawing a blob.
- **Layout (`force.ts`)**: a zero-allocation flat typed-array spatial-hash force layout places the active perspective
  center(s) at the origin, pulls direct connections radially by rank (closer = stronger attention), draws tightly
  linked peers together with scale-free time-share springs, keeps place members cohesive, and prevents node overlap.
- **On-canvas connection strengths**: hovering or pinning a person highlights their direct ties and shared places right
  on the canvas with readable strength badges (`2.4h`, `45m`, or `18%`), curved links, offscreen direction markers for
  connections outside the viewport, and an interactive minimap.

## Using it

- **Compact top bar & hideable sidebar**: all navigation, perspective pill, **Find**, **Time / % Share**, decay window,
  **Filters**, **Select +**, **Tune**, **Same person?**, reload, and sidebar toggle live in one compact bar. The right-hand
  hover-live inspector (a collapsible bottom sheet when the graph pane is narrow) updates live as you hover any person or place,
  showing their shared time breakdown by channel, reciprocity, top people, top places, and direct links to open their
  **Profile**, **Chat**, or **Space**. Toggle the sidebar at any time with the panel button or `I` (remembered in
  `localStorage`) so the canvas fills the full window.
- **Fast click-to-profile**: **Cmd/Ctrl+click** or **middle-click** any person node on the canvas to jump straight to
  their **Profile** (or press `P` while hovering or pinning them); clicking a person also shows a floating quick-action
  pill on the canvas (**Profile**, **Chat**, **View from**) that works even with the sidebar hidden, and every person
  row in the inspector has a one-click profile icon button. Navigating back from a profile restores the settled graph
  and camera immediately.
- **Pin and inspect**: **click** a person or place to pin it in the inspector (click again or press `Esc` to unpin).
- **Switch perspective (POV)**: **double-click** any person (or click **View from …** in the inspector or floating pill)
  to re-center the entire map from their point of view (within places your accounts see). **You** stay visible with a
  dashed gold ring. Press `Y` or click `×` on the `From` pill to return to **You**.
- **Multi-select and bridges**: toggle **Select +** or **Shift+click** up to 6 people or places to compare them in
  **Shared** (mutual connections and shortest bridges) or **Union** mode, or center the whole layout around the
  selected group as a multi-person perspective.
- **Find and filter**: search any person or place in **Find** (with arrow keys, `Enter`, `Escape`, and a **No matches**
  state); if active filters hide the match or disconnect it from the active perspective, they widen automatically with a
  **Restore filters** toast. Switch **Time / % Share** or **All / 1 yr / 2 mo**, filter by **platform** in the slim
  platform strip, or open the **Filters** popover (with active count badge) to focus on one server or group, toggle
  **Groups**, **Servers**, **Reciprocal**, and display options, or clear everything with **Reset filters**.
- **Screenshots**. Choose **Filters → Hide labels** to fill the window with the graph. This covers the People list
  and inspector and hides names, initials, pictures and time labels, even when you hover or pin a node. You can still
  pan, zoom and highlight connections. The shape of the graph can still reveal relationships. Use **Show labels**,
  Escape or Back to return.
- **Key**: a compact **? Key** button (bottom left above the minimap, collapsed by default) expands to explain node
  sizes, server and group contours, 2-hop dots, ties, and perspective rings.
- **Tune**: opens controls inside the right-hand panel (unhiding it automatically if collapsed) for channel weights
  (direct, group co-presence, responses, voice), reciprocity toggle, indirect multi-hop reach, smooth-min blend radius,
  non-member carving, place toggles, and scroll wheel behavior.
- **Move**: drag to pan, scroll or pinch to zoom, `+` / `-` to zoom, `0` to toggle fitting your close circle vs
  everyone, `F` to fit the pinned connections.
- **Same person?**: the button in the bar opens `#/people/same` (`docs/same-person.md`) to review and merge duplicate
  identities.

## How it stays quick

The hub computes `GET /api/graph/time` off the main thread on its own worker with a read-only SQLite connection,
persists incremental rollups in `rollup_cache` so restarts hydrate immediately and refreshes scan only new messages and
reactions (including historical backfill without rescanning full history), inlines metadata for the kept people and
places so `/api/graph` is never fetched by the graph page, caches both the 30-minute rollup and the projected view, and
answers conditional `If-None-Match` requests with `304 Not Modified`. On the client, `GraphView` lazy-loads as its own
chunk, keeps the settled layout and camera in memory across profile/chat navigation for instant return, and persists the
latest `/api/graph/time` response in the browser Cache API (`dither-graph-v1`) so even a cold reload paints immediately
while silently revalidating in the background. Layout runs in a flat typed-array spatial hash with zero per-frame
allocations, SDF place contours are cached per settled position stamp and rebuilt incrementally, and portraits are
fetched lazily for visible nodes only.
