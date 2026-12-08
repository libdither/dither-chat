# Same person?

Who may be one person with accounts on several networks: pairs of people the hub thinks are the same, each with the
evidence for it, for you to merge or turn down. Nothing is merged without a click.

**Getting there.** The merge button in the People header (after the graph button), or `#/people/same`. On a phone it is
a page of its own over the People list. A profile shows the suggestions with that person in them ("Maybe the same
person", docs/profile.md), and the people graph shades each group of them together, with a card to merge them in full
or in part, when its "Same person?" chip is on (docs/people-graph.md).

Code: `packages/hub/src/matches.ts` (the engine), `matches-worker.ts` (runs it off the hub's thread),
`samepeople.ts` (`SameMatches`: the list, decisions, merging, jev; `ProfileCollector`: collecting profiles),
`packages/protocol/src/matches.ts` (the types), `packages/web/src/same/` (the page, picture hashing, the review's
merge sets), `packages/web/src/ui/SameBox.tsx` (the profile card). Tests: `packages/hub/test/matches.test.ts`,
`packages/web/test/same.test.ts`; end to end, `scripts/verify-same-person.ts`.

## A side

A side is a row of the people list: a person (`per_…`), or an identity no person holds yet (`idn_…`), as in the
people graph. You, bots, and T3 and calendar accounts are left out.

## Finding pairs

Not every pair is compared. Pairs come from keys two sides share (blocking):

- **Claims and contacts**: a profile's connected accounts, bio links and personal websites (X, Telegram, GitHub,
  Instagram, Bluesky including custom-domain handles, Mastodon, Reddit, Substack, LessWrong, Lemmy, Twitch, YouTube,
  Steam, Matrix, LinkedIn, TikTok, Luma, Partiful, Patreon by its `patreon.com/<vanity>` page, and rare personal
  domains shared by at most three sides), phone numbers (last ten digits) and email addresses, set against what each
  side's own accounts are.
- **Bridges**: a Matrix puppet of a Discord, Telegram, Signal, WhatsApp, X, Instagram or Facebook user
  (`@discord_…:server`) and the account it stands for.
- **Names and handles**, the rarer the more they count; a handle on one that is the name on the other; and 5-character
  prefixes for close spellings (`>= 6` chars, capped at 15 sides) so Jaro-Winkler can compare near-matches.
- **Pictures**: profile picture hashes, in four bands of 16 bits so near ones meet too.
- **People around them**: people already one person across networks who are friends or group mates of both (group
  chats of 60 or fewer; a profile's friends and mutual friends). Server membership is left out, as a server says little
  about who someone is, and so are your own accounts' friend lists: they say who you know, not who they are. One
  network's user seen by two of your accounts (two Discord accounts in different servers) is one identity already,
  with nothing to merge.

Each key brings in a few pairs at most, so a common name or a big group adds little work.
Two sides known only from events (guests and hosts on Luma or Partiful, with no chat of yours) are never a pair: a
party's guest list would fill the page with strangers (docs/events.md, "People").

## Scoring

Each pair's evidence is a tempered log-likelihood ratio (log-odds in nats; hover in the UI for bits) computed in
`packages/hub/src/match-info.ts` and `matches.ts`. Their sum from a hub-size prior (`−0.65 · ln((N + 40) / 0.42)`,
scaling smoothly from ~−3.1 on a small hub to ~−6.5 on a 10,000-side hub), through a logistic, is the chance shown (the
ring on each card).

For every soft signal (names, handles, close spellings, name tokens, bio words, domains, pictures), rarity comes from
an empirical-Bayes null frequency `q(x) = max(k / (N + 2), 1 / (N + exp(s0(x))))`, blending third-party occurrences `k`
in your hub with an intrinsic surprisal `s0(x)` from a smoothed character-bigram language model trained on the hub's
vocabulary. Close spellings subtract a noisy-channel edit cost (Damerau–Levenshtein distance; trailing-digit suffixes
like `pippa22` ↔ `Pippa` cost less than arbitrary edits), so a 1-character typo in a rare handle still counts while a
typo in a short common name does not. Matching a handle already containing the display name (`ravi_routes` + `Ravi`)
does not double-count the name.

In rough order of strength:

| Kind | What | Weight (nats) |
| --- | --- | --- |
| `bridge` | a bridge's stand-in for the other | ~11.6 |
| `contact` | the same phone number or email on both (in keys, profiles, or self-attributed chat messages) | ~6.5 to 10 |
| `claims` | one side's profile names an account the other has (verified / both ways count more), a rare shared personal domain (including non-provider email domains), or an explicit first-person self-claim in chat (`"my github is …"`, `match-history.ts`) | ~5 to 10.4 |
| `name` | exact handle, handle-less-digits, full name, noisy-channel close spelling, or rare shared name words — all scaled by empirical + character-LM surprisal (phone numbers shown as names are ignored) | ~0.4 to 5.5 |
| `picture` | the same picture or a similar one (weighted by bit distance and rarity); a picture more than three sides have (a default) or a mostly flat letter picture (fewer than 12 of 64 bits set) counts for nothing | ~2 to 4.4 |
| `friends` | people known to be one person around both — from small groups, reciprocal interaction ties (replies, reactions, third-party `@mentions`, voice time, and small-event co-attendance even inside large servers), Pass-2 provisional bridges, and rare cross-network shared group names — weighted by Adamic–Adar inverse-degree surprisal with correlation damping | up to 4.2 |
| `bio` | rare shared bio words weighted by IDF + character-LM surprisal (excluding words already matched in names/handles), with correlation damping | up to 2.6 |
| `handoff` | direct chats that hand over (one went quiet as the other began), rare URLs cross-posted by 2–3 sides across different networks within 7 days, or matching 24-hour UTC active schedules (≥ 60 messages each) | +0.55 to +2.6 |
| `model` | jev's reading (below) | ±2.2 |
| `against` | both on the same network (−2.6), simultaneous direct chats on one network (−1.6), different verified external accounts on the same platform (−3.0), incompatible multi-word full names (−1.6), unrelated explicit handles on a name-only match (−0.75), inverted 24-hour active schedules (−0.85, ≥ 40 messages each), or a side only seen in a large server (40+ members) with no shared contacts (up to −1.6) | −0.75 to −3.0 |

A pair under 35% is not shown unless asked for: from 15% up to that the page keeps them as fainter pairs (`faint`, at
most 60), shown by the button at the end of the list. "Merge all over…" offers pairs at 90% or more.

Weak leads add up. A common first name alone fades out as your hub grows; a genuinely rare full name or handle lands in
Likely; a rare handle plus a shared picture or friends crosses 90%.

**Cluster partitioning & explaining away.** Connected components of candidate sides (`match-cluster.ts`) are solved
jointly as a Bayesian partition over entities rather than isolated pairs. Each cluster pays the prior once per merge
(via its maximum spanning tree); extra edges inside a cluster contribute damped positive triadic confirmation (`0.3×`)
and full negative contradiction penalties (same network, conflicting verified accounts, incompatible full names, or a
user "Not the same" veto). For components up to 7 sides, the exact Boltzmann partition function yields every pair's
marginal co-clustering probability; larger components use greedy/local-search MAP with deterministic Rao–Blackwellized
Gibbs sweeps. As a result, a strong match explains away competing accounts on the same network, tied candidates split
probability mass instead of inflating, and **Groups** come directly from the MAP partition rather than blind connected
components. When cluster context shifts a pair's score, the card and `Why XX%?` breakdown show the `Cluster` delta.

**Graph propagation & calibrated uncertainty.** After Pass 1's MAP partition (`match-graph.ts`), high-confidence
provisional matches (`>= 75%`, consistent within the MAP partition) act as soft cross-network bridges in Pass 2,
discovering 2-hop likely-shared contacts (and brand-new cross-network candidates sharing 2+ strong bridges) even before
those friends are manually merged. Finally, positive log-odds are moderated with MacKay's logistic-normal uncertainty
factor `1 / sqrt(1 + (pi / 8) * sigma^2)` so a single-signal name match with unfetched profiles stays humble instead of
claiming 99%, while hard proofs and multi-signal matches stay sharp (`Uncertainty` row in `Why XX%?`).

**Learning.** Once you have decided at least four pairs each way, a scale per kind is fitted to your decisions by
class-balanced, prior-preserving logistic regression (fresh per-network features from people you merged are yes;
recomputed features for Not the same pairs are no). Balancing classes prevents automatic merges from drowning out
Not-the-same corrections, and bounding `name <= 1.05` and `bias <= 0.5` preserves the `ln(N)` cancellation with the
hub-size prior so common names never get amplified on large hubs. The page's status line says how many it has learned
from and whether it uses them yet.

**jev**, the machine's local yes/no model (docs/deploy.md, "Categories and local models"), reads both profiles of up to
40 pairs in the uncertain middle (25% to 90%) after a run; its answer is kept in `match_model` with a hash of what it
read, and asked again only when that changes. Nothing goes to a hosted service. Off on a demo hub, and with
`DITHER_MATCH_MODEL=off`; `DITHER_JEV_URL` points elsewhere.

## Running

A run reads the database on a connection of its own in a worker, so the hub's thread never waits; the hub persists the
last run and its incremental chat-history and interaction-tie rollups in `rollup_cache`, so restarts hydrate immediately
and subsequent runs scan only new messages and reactions past the last watermark. It runs when the list is first asked
for, when it is older than 15 minutes, a few seconds after a merge or a decision (several clicks make one run; a merge
or split from a profile or the details panel counts too), and from the page's refresh button. Until the next run, the
list it hands out leaves out any pair that has become one person since, or whose side was merged away.

**Pictures.** The browser hashes profile pictures into 64-bit difference hashes (`picture_hash` via
`GET/POST /api/matches/pictures`, skipping mostly flat letter pictures with fewer than 12 bits set). In addition,
on real hubs (off on demo worlds or with `DITHER_VISION_EMBED=off`), an on-demand local worker (`vision-worker.ts`)
embeds prioritized avatars already cached in `media-cache/` using quantized CLIP-ViT-B/32 (`onnxruntime-web` WASM,
85 MB model downloaded once into `models/` with SHA-256 verification, zero GPU VRAM, worker terminated after 2 min
idle). Embeddings are stored as 512-byte int8 vectors in `picture_embed`, mean-centered across the hub with
generic/default avatars filtered out, indexed with 6×16-bit SimHash LSH bands for blocking, and scored via
`max(dHash, CLIP)` so cropped, filtered, or re-uploaded avatars match without ever double-counting.

## The page

The list can be sorted by **Relevant** (combining match confidence with closeness to you from `closeness.ts`), **Closest**
(people you talk to most first), or **Most likely** (highest chance first in bands: almost surely one person 90%+,
likely 60%, maybe 35%, and faint on request). Each card puts its **Merge**, **Not the same**, **Later** and **Why XX%?**
bar at the top and keeps the next card's Merge button under the pointer/tap as cards disappear, so you can work through
a list without chasing moving buttons. Each account side shows its picture, name, pronouns, handles/accounts, a short
bio excerpt, profile links, groups and servers it appears in (highlighting shared places), direct-chat message count and
recency (or activity in your chats), or a note when no profile has been fetched yet. Each piece of evidence shows its
signed effective log-odds weight (after learned scaling) alongside a three-bar meter (red when it counts against).
Clicking **Why XX%?** on a pair opens the step-by-step score breakdown (starting prior → each signal's log-odds shift
and running chance, what `jev` read when it judged the pair, and any missing signals such as unfetched profiles or
unhashed pictures). A bridge's stand-in shows as what it stands for ("Discord, through a bridge", its Matrix id on
hover).

Merging a pair or group removes the card optimistically while the hub saves it (rolling back on error); **Merge all
over 90%…** sends all ticked groups in one batched request (`{ batches }`). Every merge and Not the same / Later
decision can be undone from its toast, the header **Undo** button, or `Ctrl+Z` / `⌘Z`.

To see it on a bigger world: `DITHER_DEMO_SCENARIO=crowd bun run hub -- --demo --adversarial --data <temp dir>
--port <port>`, then `bun scripts/shots-same-person.ts http://127.0.0.1:<port> <dir>`, which hashes the pictures,
prints every pair with its evidence and takes screenshots of the page and the graph (docs/deploy.md, "Demo and test
hubs").

To benchmark changes offline against already-merged multi-network people (held-out cross-validation, ablations, and
missed-pair headroom — printing aggregate counts and scores only): `bun scripts/match-eval.ts --db <copy of hub.sqlite>
[--folds 5 | --all-split] [--ablations] [--diagnose]`.

## Deciding

- **Merge** makes the sides one person (the first person among them keeps its name; an identity no person holds gets
  one) and returns an `undoId` so **Undo** (toast, header button, or `Ctrl+Z` / `⌘Z`) restores both sides verbatim. You
  can also split them later from the profile. Merging you, or one of your accounts, is refused.
- **Not the same** keeps the pair out for good; **Later** for a month. Both have Undo.
- **Groups**: suggestions joined by a side they share (A~B and B~C, each at even odds or better, 3 to 8 sides) are one
  card: Merge all, or look at each pair.
- **Merge all over 90%…** opens a review with every pair at 90% or more ticked; untick any that are wrong, then merge.
  Pairs that share someone become one merge, also undoable in one click.

## Collecting profiles

Profiles are what the strongest evidence comes from, and the hub only has the ones someone opened. The adversarial
switch "Collect profiles" (docs/history.md) opens them in the background, one at a time per account and slower than a
person clicking through them, through the same command as opening a profile:

| Network | One every | At most a day |
| --- | --- | --- |
| Signal | 20 s | 1,500 |
| Matrix | 30 s | 800 |
| Telegram | 60 s | 500 |
| Discord | 90 s | 400 |
| Zulip | 90 s | 400 |
| Luma, Partiful, Patreon | 10 min | 60 |
| X | 5 min | 120 |
| Messenger | 5 min | 100 |
| WhatsApp | 6 min | 100 |

In order: uncertain Same person? matches first, then direct chats and friends/contacts, then groups and follows, then
servers' channels, then server members your accounts recorded — never-fetched and oldest first inside each tier.
Freshness scales by tier (14 days for active/close ties, 30 days for groups and follows, 60 days for channels, 90 days
for recorded members). Passive notification profiles (`unasked: true`) do not count as actively collected; deleted or
suspended accounts (`gone`) are skipped for good; failures back off durably (24 h → 72 h → 7 d). Background reads pass
`light: true` (metadata only, skipping recent posts) and request mutuals only for close/uncertain ties, obey each
account's circadian reading pace (awake hours, sessions, breaks, and `deferMs` / 429 circuit breakers shared with index
jobs), and pace multiple accounts on the same network independently. Settings shows how far each network has got.

While the switch is on, each profile's distinct versions are kept (`profile_version`): old names, handles and links
still count as evidence after they change. Turning it off is asked first and stops collecting; the versions are kept
until you forget them under Message history ("Profile versions").

## API

- `GET /api/matches` (`?side=` for one side's suggestions, including up to 8 `faint` pairs for the profile's Accounts merge box): `MatchesView`.
- `POST /api/matches/refresh`: work it out again.
- `POST /api/matches/decide` `{ key, decision: 'no' | 'later' }`, or `{ key, undo: true }`.
- `POST /api/matches/merge` `{ sides }` (returns `{ person, undoId }`) or `{ batches }` (returns `{ persons, undoId }` in one flush).
- `POST /api/matches/unmerge` `{ undoId }`: restores the persons, identities, preferences, decisions and cached cards from before that merge (returns `{ restoredKeys }`, or 409 if a later merge involving the same person must be undone first).
- `GET /api/matches/pictures?limit=`, `POST /api/matches/pictures` `{ hashes: [{ identityId, url, hash | null }] }`.
- `GET /api/profiles/collect`: `ProfileCollectStatus`.
