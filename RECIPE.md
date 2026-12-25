# Collie

A whole workbench window for Herdr: the left sidebar lists Spaces and the current
Space's agents, the middle shows the active agent's terminal with a pane header,
and the right panel stacks Files / Changes / Inbox / Receipts. Collie is more than
a layout: the window talks to a local Collie service that owns tasks, receipts and
proof, so every part of the window is a `collie-*` mod backed by that service.

![Collie](preview.png)

> **Install this repo with its own installer, not by copying files.**
> The generic gallery flow ("copy `layouts/collie.json` to `layouts/` and each
> `mods/*` folder to `mods/`") leaves a broken window: collie's mods call the
> `collie-sync`, `collie-task` and `collie-secret` helpers (53 references) and
> talk to the Collie service, and none of those come from copying files. Install:
>
> ```sh
> git clone https://github.com/iodone/collie.git
> cd collie
> ./install.sh --yes          # bin/collie-install: files, manifest, helpers, service
> collie service enable
> ```
>
> Then switch to the `collie` layout. `collie service check` and `herdr-app check` each
> mod prove the install. `./install.sh` needs `bun` and `git`.

## What you see

Left to right, on the `canvas` background, 14/12 terminal padding, 1px `border`
dividers (see `design/tokens.js` and `design/direction.md` for every number):

- **Sidebar, 391px default (min 44; folds to a rail below 160px):**
  - 46px brand strip: a shipped `workspace-chrome` block that is also the window
    drag area; on macOS the traffic lights sit at `[12, 16]`.
  - `collie-spaces` (weight 1, min 90): spaces as stable colored avatars, with
    worktrees under their checkout, grouped by machine when more than one is
    known; the branch follows the space name only where unusual. Click switches
    space, right-click opens the space menu, drag reorders.
  - `collie-agents` (weight 0.8, min 110): Herdr's native Agents list plus Collie
    agents parked behind Chat panes, with each agent's state; click focuses it.
    Follows the active Space.
  - 97px footer (`collie-chrome`, `props.footer: true`): `Settings` (Herdr's own
    settings, with its update dot), `collie` (Collie's settings overlay, 860px at
    92% height), `Add machine` (Herdr's Add a machine dialog).
- **Main column:**
  - 42px `collie-tabs` strip: the active space's tabs plus the Files / Inbox /
    Receipts panel buttons and their counts. A window drag area.
  - The active tab's terminal pane, `background` with `radius: 10`, `gap: 8`,
    `lone: true`, a 1px border and 1px accent focus border, and a 30px top
    `collie-pane-chat` header: program icon, agent name or terminal title, the
    folder, and the agent's status in words (`Working…` with a spinner,
    `Needs you`, nothing at rest); buttons split, zoom and close; click focuses
    the pane. Agent panes also get a Chat / Terminal switch.
  - 28px `workspace-status` row along the bottom.
- **Right panel, 460px default (min 320, max 900), a stack:**
  - `collie-files` — the worktree's Files.
  - `collie-changes` — uncommitted changes and diff, sharing the selected
    worktree with Files (both import `lib/worktree-tabs.js`; the top-level tab
    covers both).
  - `collie` (Inbox) — a stack: `collie-chat {view: "queue"}` (items and waiting
    cards, filtered by space) → `collie-chat {view: "head"}` (127px item head) on
    top of an inner stack with `collie-item-term` (an agent pane: `agent:
    focused`), `collie-chat {view: "detail"}` and `collie-chat {view:
    "receipts"}`; Detail is the active view.
  - `collie-chat {view: "receipts-panel"}` — all receipts, with proof; an item's
    bound artifacts sit beside Terminal and open in `collie-artifacts`.
- Type comes from Herdr: UI font for chrome, monospace for terminals, diffs and
  proof (`TEXT.id 11 / label 12 / body 13 / title 15`; line height is Herdr's,
  never a second scale).

## How it behaves

- **Agent state** is Herdr's own (`working`, `blocked`, `done`, `idle`,
  `unknown`), drawn by `collie-agents`, `collie-pane-chat` and the tabs as
  text/dot/badge — never colour alone. Hover only changes the background;
  nothing scales or moves.
- **Spaces** are Herdr spaces; Collie adds checkout / worktree management and
  binds each space to an Assistant and a policy. Switching space switches the
  agents list, the tabs and the Inbox filter.
- **Assistant chat** is a `collie-chat` view in the main tab. Typing goes to the
  space's single Assistant; its answers come back as text plus cards (decision,
  approval, acceptance) that wait for you. Enter sends, Esc cancels, busy blocks
  re-send.
- **Inbox / Item** is the same `collie-chat` mod in different views: `queue`,
  `head`, `detail`, `receipts`, `receipts-panel`, plus popups `action-menu`,
  `space-filter` and `accept-confirm`. An item opens with Detail active;
  Terminal and Receipts are the other two tabs. Proof opens in `collie-artifacts`
  instead of a separate navigation page.
- **Dialogs** (New Space, New worktree, Close Space, Delete, Settings) use the
  shared dialog footer: title, body, error, footer; explicit verbs, danger colour
  only on the destructive primary action, Footer stays visible while the body
  scrolls.
- **Writes** appear in the UI before the call returns — no timer-driven refresh;
  an error shows once, in the place it happened.
- Every `collie-*` mod reads from the local Collie service (HTTP, address in
  `~/.local/state/collie/api.json`); no mod calls the network directly.

## Built from

- `layouts/collie.json` — one `row` root (`background: canvas`,
  `terminal_padding: [14, 12]`, `divider: 1px border`, `titlebar: none`,
  `traffic_lights: [12, 16]`, `title: "Collie"`, `preview: mods/collie-chrome/preview.png`):
  `sidebar` (column) + `work` (column: `tabs`, `work-body` = main block + `panel`
  column, `status`).
- Mods in `layouts/collie.json`:
  - shipped: `workspace-chrome` (brand strip; the footer repurposes it through
    `collie-chrome`), `workspace-status`, and the main block's pane spec
    (`{tab: "active"}`).
  - collie: `collie-spaces` (clone of shipped `spaces`), `collie-agents`,
    `collie-chrome` (clone of `workspace-chrome`), `collie-tabs` (clone of
    `tabs`), `collie-pane-chat` (pane header), `collie-files`, `collie-changes`
    (clone of `changes`), `collie-chat` (views above).
  - collie mods in `addons.json` not placed by this layout: `collie-artifacts`,
    `collie-chat-image`, `collie-chat-models`, `collie-chat-react`,
    `collie-settings`, `collie-space`, `collie-space-menu`, `collie-close-space`,
    `collie-new-menu`, `collie-worktree`, `collie-menu`.
- Shared UI: `lib/ui.js` (buttons, status badges, dialog footer),
  `lib/worktree-tabs.js` (the shared selectedWorktree).
- Herdr surface used: spaces, tabs, panes, agents, terminal, artifact viewer,
  `hc`, `app.settings`, `mod.open`, `pane.split`.
- Binaries and helpers installed by `bin/collie-install`: `collie`,
  `collie-install`, `collie-sync`, `collie-secret` (in `~/.config/herdr-app/bin`
  and `~/.local/bin`), the runtime under `~/.local/share/collie`, roles and
  playbooks under `~/.config/collie`, `lib/addons/collie.json` and
  `installed.collie.json`.
- Art: 22 SVG icons in `mods/collie-chat/` (send, stop, stop-fill, stop-chip,
  paperclip, plus, copy, chevron-down, chevron-up, search, file, git-fork,
  rocket, clock, eye, reply, rewind, smile-plus, x, check, message, arrow-right)
  and 40 in `mods/collie-chrome/` (`dog.svg` is Collie's mark, `settings.svg`,
  `sidebar.svg`, `search.svg` the footer and brand controls).

## Watch out

- **Do not install by copying files.** See the box at the top: the mods need the
  helpers, the runtime and the addon manifest that only `./install.sh` writes,
  and the collie service must be enabled afterwards. `collie service check` fails loudly
  if the copy is incomplete; `herdr-app check mods/<name>` catches per-mod errors.
- `layouts/collie.json` names shipped mods (`workspace-chrome`,
  `workspace-status`) that Herdr ships read-only — never copy or edit those; the
  clones (`collie-chrome`, `collie-spaces`, `collie-tabs`, `collie-changes`) are
  the editable copies.
- The layout has no `options` block; it is fixed at the sizes above. Sidebar and
  panel sizes survive restarts as clicks in `layouts/.state/`.
- Sizes assume a window at least ~1100px wide; narrower, the sidebar folds to a
  44px rail (76px on macOS) and labels truncate.
- Collie expects the Herdr version it was installed against; after a Herdr
  upgrade run `collie service check` and `herdr-app check` each mod.
- The build needs `bun` and `git`; `bin/collie-sync --check` must stay green or
  the copied tokens in the mods have drifted from `design/tokens.js`.
- Do not put extra files under `layouts/`: `collie service check` parses every
  file there as a layout JSON. That is why this layout's preview lives at
  `mods/collie-chrome/preview.png` instead of `layouts/collie.png`.

## Done when

- `herdr-app check mods/collie-chat` (and each `collie-*` mod) reports no errors.
- `collie service check` passes: file hashes, modes, layout mods, state dir, and
  the running service has the installed code.
- Switching to `collie` (`ctrl-shift-l`) shows the three-column window: Spaces
  and Agents on the left, the active agent's terminal with its header in the
  middle, Files / Inbox / Receipts on the right, the status row at the bottom.
- Settings → Look shows a layout card named **Collie** with this preview picture.
