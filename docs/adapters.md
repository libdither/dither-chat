# Adapters

Chat adapters speak the hub's JSON-over-WebSocket protocol (`packages/protocol/src/adapter.ts`) through
`linkHub()` in `@dither-chat/protocol/client` (also re-exported from `@dither-chat/protocol/runtime`).

## Ownership boundary with `dither-accounts`

- **Canonical live extractors live in `dither-accounts`** (`extractors/<kind>`). When `DITHER_ACCOUNTS_URL` is set,
  the manager runs them directly; even in local fallback mode, `packages/hub/src/supervisor.ts` (`adapterEntry`) prefers
  a sibling `../dither-accounts/extractors/<kind>` checkout or `DITHER_ADAPTERS_DIR` ahead of this repo's copies
  ([accounts.md](accounts.md)).
- **`packages/adapter-*` in this repo are self-contained copies** (`adapter-discord`, `adapter-matrix`,
  `adapter-signal`, `adapter-whatsapp`) so `dither-chat` builds, typechecks, and tests standalone without requiring
  `dither-accounts` on disk.
- **Protocol is owned here** (`packages/protocol`) and synced into `dither-accounts` via `bun scripts/accounts-sync.ts`
  (`bun run accounts:check` reports drift between both repos).
  - **Intentional `adapter-client.ts` divergence:** `dither-accounts`'s manager-side `packages/chat-protocol/src/adapter-client.ts`
    wires manager outliving/handover helpers (`outlive.ts`: `managerHandshake` for `manager-going` / `holding` / `resumed`,
    `exitWhenManagerGone`, `recordExitCode`), and manager-managed links also exchange manager-only frames such as
    `{ t: 'manager-going' }` and `{ t: 'answer', aid, ok, result | error }`. Do **not** blindly overwrite `dither-accounts`'s
    `adapter-client.ts` with `scripts/accounts-sync.ts` without preserving that manager handshake wiring and intercepting
    manager-only frames (`manager-going` and `{ t: 'answer', aid }`) before passing commands to `validateHubCommand` (which
    validates hub `AdapterCommand` frames only, where `answer` is the chat request-answer command `{ t: 'answer', id, request, answer }`).
- **Network-only extractors** (`telegram`, `gmessages`, `messenger`, `instagram`, `x`, `t3`) live only in
  `dither-accounts`; the hub knows their network metadata and wire protocol without keeping duplicate code here.

## Network descriptors

Each `Network` has one [descriptor](../packages/protocol/src/networks/index.ts) for its name, colour, nouns,
feature defaults, limits and rules. The union in `ontology.ts` includes `email` for identities. The ordered
`NETWORKS` list there contains chat account kinds and omits `email`. Keep both declarations explicit.
The adapter contract check reads the union. A connected adapter's capabilities, reported limits and
per-conversation permissions remain authoritative.

After editing descriptors, run `bun scripts/generate-networks.ts --write`. Commit the generated tables beside
the descriptors. Separate modules let the page load names without loading the composer rules. Import tables
such as `NETWORK_META` and `ABOUT_RULES` through their existing protocol exports. The protocol, hub and web
network tests cover complete tables and intentional omissions.

## Adapter contract

Every `packages/adapter-<network>` must satisfy:

1. **Package & entrypoint:** `package.json` depends on `@dither-chat/protocol`, and `src/main.ts` wires
   `linkHub({ onConnect, onCommand, onShutdown })` from `@dither-chat/protocol/client` or `@dither-chat/protocol/runtime`.
2. **Handshake (`hello`):** On every connect, the adapter emits `{ t: 'hello', network, version, capabilities }` before
   flushing queued events (`adapter-client.ts` enforces strict post-`hello` flush ordering and emits `{ t: 'gap', dropped }`
   if events were evicted from the O(1) ring buffer while disconnected). `network` must match both the protocol `Network`
   union and the package directory name; every capability must be a valid protocol `Capability`.
3. **Command dispatch:** `onCommand(cmd: P.AdapterCommand)` handles only valid `AdapterCommand['t']` tags, handles
   `action`, and implements the matching command for every command-backed capability it advertises (for example
   `media` → `fetchMedia`, `calls` → `call`, `sendMedia` → `send`).
4. **Wire validation:** Inbound commands are validated by `@dither-chat/protocol/validate` inside `adapter-client.ts`,
   and inbound adapter/manager events are validated at the hub ingress (`packages/hub/src/supervisor.ts` and
   `packages/hub/src/remote.ts`).

Run the contract check locally:

```sh
bun run check:adapters
```
