# UI building blocks (lib/ui.js)

One source for the controls every mod repeats. Geometry and status colors live in `design/tokens.js`;
`lib/ui.js` consumes and re-exports them. `bin/collie-sync` copies both into each mod listed in
`lib/COPIES`, so a mod imports controls from `./ui.js` and tokens from `./tokens.js`. Edit the canonical
source, never a copy, then run `bin/collie-sync`; `bin/collie-sync --check` must pass.

## Sizes

| What | Value |
|---|---|
| `H.sm` / `H.lg` | buttons 24 in panels, rows and headers; 32 in dialogs and cards |
| `H.xs` | 20: a button inside a row's 16 tall second line (a Ready row's Review), so the row keeps its height |
| `TEXT.id` 11 | IDs, times, badges |
| `TEXT.label` 12 | second lines, labels, small headings, button words (24) |
| `TEXT.body` 13 | body, row titles, menu rows, button words (32) |
| `TEXT.title` 15 | page and dialog titles |
| `RADIUS.control` 6 | buttons, fields, segmented, menu rows |
| `RADIUS.card` 8 | cards, popovers, every hover background |
| `RADIUS.bubble` 12 | chat bubbles |

No other sizes. Use the names, not the numbers, so a change here reaches everyone.

## Colors

`red()` needs you and alerts, `green()` ready, `amber()` working: Shepherdr's own, light and
dark, the same as the task dots (`dot.js` uses them). `onStatus()` is text on one of them
(white in light, black in dark). Everything else comes from `theme()`; never write hex in a mod.

## Parts

- `button(id, label, { kind, size, icon, disabled, onClick })`: `primary` (solid, one per panel
  or dialog), `secondary` (bordered), `danger` (destructive primary), `plain` (words only). `size` `"xs"` 20 (a row's second
  line only) / `"sm"` 24 / `"lg"` 32. Always
  as wide as its words; never truncated. Disabled: half opacity, no pointer, no hover.
- `link(id, label, onClick)`: a quiet text link (card headers, "Show all").
- `toggleSwitch(id, on, onToggle(next), { disabled })`: the on/off switch, accent when on.
- `segmented(id, [[value, label]...], value, onPick, { size, disabled, fill })`: segments sized to
  their words, never cut; `fill` stretches them over the row.
- `menuRow(id, label, { icon, hint, check, danger, disabled, onClick })`: a popup menu's 32 row:
  16 icon slot, label, dim hint, a check at the right when `check` is true (`false` keeps the slot
  so a choice list lines up).
- `heading(text, right?)`: small dim heading, 12 medium, sentence case. Never uppercase.
- `cardHeader(title, [actions])`: title left (13 medium), links or small buttons right.
- `dialogFooter({ onCancel, primary: { id, label, kind, onClick, disabled }, note, error })`: 32 tall,
  optional dim note left (red when `error`), bordered Cancel, then the primary or danger action. No "Esc" hint.
- `clickable(el, onClick, { radius })`: pointer + rounded 8 hover + click for a whole row (`el`
  needs an id).
- `countBadge(need, ready, line)`: the red / green / split count badge (Tasks, tabs, spaces).
- `copyable(value, opts)`: every visible string goes through this; `TextView` is selectable by default so all Collie text can be drag-selected and copied with Cmd+C. Copying is silent; there is no right-click copy. `control: true` marks a clickable control's label: it inherits the parent hand cursor and stays non-selectable until `setSelectArmed(true)` (400ms hold enters selection; I-beam cursor). `select: false` opts a word out.

## Rules

- Pointer and hover only where a click does something; nothing else gets either.
- Hover is a background (`theme().hover`), rounded 8 on rows, 6 on controls. Nothing moves or
  resizes on hover.
- One solid primary per panel or dialog. A dangerous action is secondary, except as the primary
  of its own confirm dialog, where its label is the verb ("Delete section"), never "Confirm".
- Labels are capitalized and sentence case; short labels have no period, full sentences do.
- No emojis in chrome. Icons are line SVGs.
- Size controls to their words: never truncate a short label.
- No tooltips: nothing pops up on hover. What people need shows as words; an
  icon-only control on the web keeps an `aria-label`.
- Text selection is standard: press and drag to select any character, Cmd+C to copy, no toast, no right-click copy. A single click on a control still triggers its click and never enters selection or shows a caret; holding a control for 400ms arms selection and shows the I-beam/caret; ordinary body text selects directly on drag.

Canonical consumers include Inbox, Tabs, Chrome, Settings, Artifacts, Space and worktree dialogs.
`design/verify.mjs` checks the stabilized tab and dialog rules.
