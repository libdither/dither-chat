# UI Design Principles & Design Library

Durable visual and interaction standards for `packages/web`, plus the shared UI kit in `packages/web/src/ui/kit/`.
Read this before building or restyling any view, panel, dialog, or control.

## Core principles

### 1. No pills anywhere

Do not use pill-shaped elements (`border-radius: 999px` / full-capsule rounding) for tabs, filter chips, status tags,
metadata badges, toggles, or buttons.

Use these instead:

- **Tabs & view switchers** → **hairline-underlined text tabs** (`border-bottom: 2px solid var(--accent)` on the active
  tab, flat bottom divider across the bar) or a **connected segmented bar** (`<Segmented>`).
- **Multi-option selectors (days of week, cadences, presets)** → **connected segmented cells** (`<Segmented>`, `1px`
  hairline grid, `4–6px` outer radius) or a universal `<Picker>`. Never a cloud of floating rounded chips.
- **Metadata & rule properties** (e.g. `if no reply · cooldown 1h · ask first`) → **plain dot-separated inline text**
  in `--text-faint` / `--text-dim`, or a two-column key/value row. Never wrap each piece of metadata in its own capsule.
- **Status indicators** (active, paused, held, failed, online) → **plain text + color**, an **icon**, or a **thin `2px`
  left accent/status bar** on the row.
- **Buttons & inputs** → subtle corners matching `--radius-sm` (`4–6px`), flat or hairline-bordered, never capsule-shaped.

*(Exception: circular avatars and small circular status dots on avatars are circles, not text pills. Existing legacy
pills in untouched areas may remain until those views are revised; do not introduce new ones.)*

### 2. Calm, flat hierarchy

- **Avoid boxes inside boxes.** Prefer `1px` hairline dividers and whitespace over nested bordered cards inside modals
  or panels (matching the mail composer's `.mc-field` pattern).
- **Keep controls close to the content.** Prefer inline bars, shelves, or compact inspector rows over tall modals.
- **Progressive disclosure.** Start compact (one-line micro-rail or single row) and reveal extra controls only when the
  user toggles them on.
- **Show only what works here.** Never show disabled controls for capabilities the current network or chat does not
  support.
- **Plain, direct copy.** Describe behavior in everyday sentences rather than jargon or stacked badges.
- **Desktop and phone parity.** Every view must hold zero horizontal overflow at `390px` width, keep touch targets
  comfortable (`>= 40–44px` on touch), and use `Sheet` bottom sheets on phone where desktop uses anchored popovers.

### 3. Direct manipulation + calm click fallback

Interactive value pickers should feel fast both when adjusting by feel and when browsing options deliberately:

- **Click / tap** always opens a calm, scannable option surface (viewport-clamped popover on desktop, bottom `Sheet` on
  phone) where you can read and click/tap one of many options, or navigate by keyboard.
- **Drag** lets you pick without extra clicks:
  - **Horizontal drag on the trigger** (mouse or touch, `touch-action: pan-y` so phone vertical scroll is preserved)
    **scrubs** smoothly through ordered options live, showing adjacent `prev · [current] · next` context and a thin
    `2px` hairline progress rail along the trigger edge. Release commits the value.
  - **Vertical pull drag on desktop** (downward, or upward when anchored near the bottom edge so the popover opens above)
    opens the popover immediately; move over any option and release to pick it in one fluid stroke (classic pull-down
    menu behavior, also available on non-scrubbable action menus).

---

## Design Library (`packages/web/src/ui/kit/`)

Import from `./kit/index.ts` (or `../ui/kit/index.ts`). All styles live in `packages/web/src/ui/kit/kit.css` (scoped
exclusively to `.kit-*` classes so `bun run check:css` passes and styles never leak).

Keep `ui/kit` out of the startup entry unless a startup screen actually renders it; lazy views (`Settings`, `SendLists`,
etc.) pull it in automatically without adding bytes to `js/shared/startup`.

### `<Picker<T>>` (`packages/web/src/ui/kit/Picker.tsx`)

Universal drag-and-click dropdown replacing native `<select>` across desktop and phone.

```tsx
import { Picker } from './kit/index.ts';

<Picker
  value={cadence}
  onChange={setCadence}
  aria-label="Repeat cadence"
  options={[
    { value: 'daily', label: 'Daily' },
    { value: 'weekdays', label: 'Weekdays' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'monthly', label: 'Monthly' },
    { value: 'interval', label: 'Every…' },
  ]}
/>
```

Key props:

- `value: T`, `onChange: (value: T) => void`, `options: PickerOption<T>[]` (`{ value, label, shortLabel?, detail?, disabled?, group? }`).
- `scrub?: boolean` (default `true`): enables horizontal scrub-drag on the trigger. Set `false` for non-ordered action
  menus (e.g. `+ Add ending…`); desktop vertical pull-down drag still opens the menu for drag-release selection.
- `wrap?: boolean` (default `false`): wraps around at the ends when scrubbing (used by hours `23 → 00` and minutes
  `55 → 00`).
- `stepPx?: number` (default `26`): horizontal drag distance in CSS pixels per step.
- `columns?: number`: renders the popover/sheet options as a compact grid (e.g. `columns={6}` for hours `00–23`,
  `columns={4}` for minutes `00–55`, `columns={7}` for day-of-month `1–31`).
- `variant?: 'box' | 'line'` (default `'box'`): `'box'` for settings and forms (hairline bordered), `'line'` for inline
  `.mc-field` composer shelves (borderless with bottom hairline on hover/focus).
- `placeholder?: string`: shown when `value` matches no option (useful for action pickers like `+ Add ending…`).
- `title?: string`: sheet heading on phone (falls back to `aria-label`).
- `header?: ComponentChildren` / `footer?: ComponentChildren`: optional custom content inside the popover/sheet (used by
  `<DateTimePicker>`'s calendar month grid).

Keyboard & accessibility:

- `Enter` / `Space` opens the menu; `ArrowLeft`/`ArrowRight` (or `ArrowUp`/`ArrowDown` when closed) steps values when
  `scrub` is enabled; `ArrowUp`/`ArrowDown`/`Home`/`End` moves highlight when open; typing letters jumps to matching
  options; `Escape` joins the unified LIFO overlay stack (`useOverlay` from `phone.ts`) so it closes strictly the open
  popover first (even inside a `Modal` or inline shelf) and restores focus to the trigger.
- On phone (`phone.value`), opens inside `Sheet` (`Sheet.tsx`), inheriting swipe-down dismiss, backdrop tap, and Android
  back-button layer handling (`useLayer`).

### `<TimePicker>`, `<DatePicker>` & `<DateTimePicker>` (`packages/web/src/ui/kit/TimePicker.tsx`)

Replaces inconsistent OS `<input type="time">`, `<input type="date">`, and `<input type="datetime-local">` widgets with
universal drag-and-click pickers that behave identically on desktop and phone:

- **`<TimePicker value="09:00" onChange={setTime} minuteStep={5} />`**:
  - Two adjacent `<Picker>` triggers (`HH` : `MM`) that wrap cleanly on horizontal scrub (rolling minutes past `55`/`00`
    into the hour) and open a 6-column hour grid / 4-column minute grid on click or vertical pull-down.
- **`<DatePicker value="2026-12-09" onChange={setIso} placeholder="Any date" clearable />`**:
  - Date-only `<Picker>` (horizontal scrub steps day-by-day; click opens quick picks `Today`, `Tomorrow`, `+1 week`,
    optional `Clear`, and a keyboard-navigable month calendar grid).
- **`<DateTimePicker value={ts} min={minTs} max={maxTs} onChange={setTs} />`**:
  - Composes the calendar date `<Picker>` right beside `<TimePicker>`.

### `<Segmented<T>>` (`packages/web/src/ui/kit/Segmented.tsx`)

Connected hairline cell group (`4–6px` outer radius, `1px` inner cell dividers, zero pills) for 2–7 mutually exclusive
or multi-select options:

- Single-select: `<Segmented value={quality} onChange={setQuality} options={[...]} aria-label="..." />`
- Multi-select: `<Segmented multi values={weekDays} onChange={setWeekDays} minSelected={1} options={[...]} aria-label="Days" />`
- Startup-reachable components (`Details.tsx`, `DeviceRules.tsx`, `NewMessage.tsx`) import `<LazyPicker>` /
  `<LazySegmented>` from `./kit/lazy.tsx` so `ui/kit` stays in its own lazy chunk and adds zero bytes to
  `js/shared/startup`.

---

## Automated UI guard (`bun run check:ui`)

`scripts/check-ui.ts` runs in CI's `typecheck` job and enforces five invariants across `packages/web/src/`:

1. **Zero pills**: rejects CSS `border-radius >= 20px` (e.g. `999px`, `99px`, `20px`) unless a genuine circle/avatar has
   `/* ui-check: <reason> */`.
2. **No raw native pickers**: AST-rejects `<select>`, `<input type="time">`, `<input type="date">`, and
   `<input type="datetime-local">` in TSX (use `<Picker>`, `<TimePicker>`, `<DatePicker>`, `<DateTimePicker>`).
3. **Primitives own their look (`no-restyle`)**: rejects `.kit-*` CSS selectors outside `packages/web/src/ui/kit/`.
4. **Z-index token scale**: rejects hardcoded numeric `z-index >= 10` in CSS (use `var(--z-*)` tokens).
5. **No legacy `.level-picker` chip clouds**: rejects `level-picker` in TSX (use `<Segmented>` or `<Picker>`).

## Adding or updating kit components

1. Keep pure math/layout helpers in framework-free files (e.g. `scrub.ts`) with fast unit tests in
   `packages/web/test/kit.test.ts` (run with `bun test --rerun-each 5`).
2. Keep every selector in `kit.css` prefixed with `.kit-` and verify with `bun run check:css` and `bun run check:ui`.
3. Every `Escape` handler joins `useOverlay` / `useLayer` (`overlayStack.ts`) and calls `e.preventDefault()`, verified by
   `bun run check:escape`.
4. Verify both desktop (`1440×900`) and phone (`390×844`, `0px` horizontal overflow) in headless Chromium (`ui-test-headless`)
   before opening a PR.
