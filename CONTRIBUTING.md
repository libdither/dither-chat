# Contributing to dither-chat

Thanks for contributing. This repo is public and holds code and generic docs only — never include real accounts, real messages, personal names/handles, tokens, or machine-specific paths in code, tests, docs, commits, screenshots, or videos.

## Pull request demonstration (required)

Every pull request must demonstrate what changed in its description:

- **Features and interactive changes:** attach a short demo video (`.mp4` or `.webm`) showing the feature working end to end against a demo hub. Keep clips short (roughly 5–25 seconds) and legible. Upload the video directly in the GitHub PR description, or push it with `scripts/pr-shots.ts` (which also produces an inline `.gif` preview alongside the `.mp4` on the `pr-screenshots` branch).
- **Simple UI changes** (static layout, copy, color, or spacing tweaks with no multi-step interaction): before and after screenshots (`.png`) are fine instead of a video.
- **Non-visual changes** (hub internals, protocol/refactors, tests, CI, or docs only): write `No visual change` in the Demo section.
- **Demo data only:** record against `--demo` (never a real account or live screen) and review every frame or image by eye before uploading.

```sh
# Capture screenshots and/or a demo video from a steps file against a throwaway demo hub:
bun scripts/pr-shots.ts take steps.ts --out /tmp/shots [--only after] [--adversarial]

# Push captured media to the pr-screenshots branch and print PR description Markdown:
bun scripts/pr-shots.ts push /tmp/shots --pr <number>
```

See [docs/testing.md](docs/testing.md#videos-and-screenshots-for-a-pull-request) for the steps API (`open`, `click`, `type`, `until`, `shot`, `record`).

## Development & checks

- Runtime: [Bun](https://bun.sh). Install dependencies with `bun install`.
- Start a local demo hub on a free port with a temporary data directory:
  `bun run hub -- --demo --data /tmp/dither-demo --port 0`
- Run checks before opening or updating a PR:
  - `bun run typecheck`
  - `bun run test`
  - `bun run check:static`
  - `bun run budgets`
  - `bun run web:build`
- Follow [UI_DESIGN_PRINCIPLES.md](UI_DESIGN_PRINCIPLES.md) for web UI changes and keep [docs/](docs/) up to date when behavior changes.
- PR titles become the squash commit message: `"Area: what changed, in a plain sentence"`.
