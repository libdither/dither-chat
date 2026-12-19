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

- **Click / tap closed chip** portals a **same-width** floating container directly over the chip, expanding above and
  below around the currently selected item (clamped to viewport bounds, opening purely downward/upward when
  edge-pinned, and becoming scrollable when shorter than all options). Once open, the container stays **100%
  stationary** while you click items, drag/scrub vertically inside it, or press arrow keys; clicking outside, pressing
  Escape, or clicking the already-selected row collapses it back onto the chip with the newly selected item landing
  cleanly in place. (Grid/calendar pickers such as `<TimePicker>` and `<DatePicker>` open a compact grid/calendar
  popover on desktop and bottom `Sheet` on phone.)
- **Drag or scroll-wheel closed chip** expands directly over the chip into a **bounded rolling drum** (up to 3 rows,
  borrowing rows on the free side when edge-pinned, never showing blank empty rows past the first/last option, and
  keeping the active item locked at the chip's row) with rubber-band detents (`wheel.ts`) and optional continuous scrub
  callbacks (`onScrubStart`, `onScrub`, `onScrubEnd`), collapsing cleanly on release. On touchscreens, form pickers keep
  `touch-action: pan-y` (horizontal drag rolls the drum so vertical page scrolling stays native), while dedicated wheel
  chips (`scrubAxis="vertical"`, such as `PictureChip` and `ScopeWheel`) roll directly on vertical touch drags.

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

- `value: T`, `onChange: (value: T) => void`, `options: PickerOption<T>[]` (`{ value, label, shortLabel?, leading?, trailing?, detail?, disabled?, group?, title? }`).
- `scrub?: boolean` (default `true`): enables rolling-drum drag & scroll-wheel on the trigger. Set `false` for
  non-ordered action menus (e.g. `+ Add ending…`).
- `wrap?: boolean` (default `false`): wraps around at the ends while scrubbing (used by hours `23 → 00`, minutes
  `55 → 00`, and `ScopeWheel`).
- `onScrubStart?` / `onScrub?` / `onScrubEnd?` / `externalG?`: optional continuous scrub hooks for live-morphing
  surfaces (e.g. `PictureChip`'s photo-layout morph and two-finger pinch).
- `closeOnSelect?: boolean`: defaults `true` for discrete pickers and `false` when `onScrub` is passed (keeping the
  stationary menu open to compare options live until clicking the active row, outside, or Escape).
- `stepPx?: number`: drag distance in CSS pixels per step (defaults `32` vertical / `26` horizontal).
- `columns?: number`: renders the popover/sheet options as a compact grid (e.g. `columns={6}` for hours `00–23`,
  `columns={4}` for minutes `00–55`, `columns={7}` for day-of-month `1–31`).
- `variant?: 'box' | 'line' | 'chip' | 'ghost' | 'icon'` (default `'box'`): `'box'` for settings/forms, `'line'` for inline
  `.mc-field` composer shelves, `'chip'` for compact switchers (`PictureChip`, `OrderButton`), `'ghost'` for minimal
  inline wheels (`ScopeWheel`, `TimerLabel`, `Pairs`), and `'icon'` for a leading icon with a popup label to the left.
- `onDoubleActivate?: () => void` handles a quick second click or tap on the selected row directly over the
  trigger. A single click still opens the picker immediately.
- `fitWidth?: boolean`: invisible CSS-grid sizer locks chip width across all options (defaults `true` for `'chip'`).
- `scrubAxis?: 'auto' | 'vertical'`: `'vertical'` captures vertical touch drags directly (`PictureChip`, `ScopeWheel`);
  `'auto'` uses horizontal touch scrub on scrollable pages so vertical scrolling stays native.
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
