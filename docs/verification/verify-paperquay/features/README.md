# PaperQuay verification map

This directory is the maintained source for verifying the user-facing behavior of the PaperQuay Electron desktop application. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Build the renderer and preload bundles once with `npm run build` so `dist/index.html` and `electron/preload.bundle.cjs` exist.
- Launch PaperQuay via `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs launch --run-id <id> --port <port>` using an isolated `--user-data-dir` at `.tmp-work/verify-<id>/user-data`.
- Never touch `%APPDATA%\PaperQuay` or drive a user-launched instance that was not started by the current verification run.
- Unset `ELECTRON_RUN_AS_NODE` and pass `--no-sandbox --disable-gpu --disable-crash-reporter --disable-breakpad` on Windows.
- Run `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` and confirm `ok: true`, `title === "PaperQuay"`, `bridgeReady: true`, and `isolatedDataDir: true`.
- Generate deterministic runtime PDF fixtures (`audit-simple.pdf` and `audit-chinese-cid.pdf`) under `<userDataDir>/PaperQuay/verify-fixtures/` (handled automatically by `launch`).

## Driving conventions

- Start every recipe from a verified isolated instance unless its preconditions specify prior seeded state.
- Prefer ARIA roles, accessible names (`aria-label`, `title`, `role`), stable IDs, and `data-*` attributes over CSS layout classes or coordinates.
- Filter out hidden elements (`[hidden]` ancestors, `display: none`, zero-sized rects) while allowing `position: fixed` portals (`[role="dialog"]`, `[role="menu"]`).
- Treat every CLI command and selector in the feature files as literal.
- Run automated journeys through `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey <journey>` (or `e2e` for one-shot launch/doctor/drive/cleanup).
- Always run `cleanup --run-id <id>` after each run; cleanup removes temporary profiles and spawned PIDs while keeping `.tmp-work/verify-evidence/<id>/` intact.

## Proof and skip reporting

- Capture both the user action and the resulting state, never only the final screen.
- UI proof includes step screenshots and structured `actions.jsonl` entries inside `.tmp-work/verify-evidence/<id>/`.
- Mutation proof includes a read-only second view of the stored value (e.g., `library_get_paper` + host `fs.access` after rename/rollback, `notes_get` + reopen from list after saving a note).
- Record the journey name and entry point used with every artifact.
- Report an unreachable or native-dialog-gated path with the exact attempted command and unmet precondition (such as `tests/support/windowsDialog.mjs` UIAutomation requirement for `backup_select_*`).
- Never report a skipped entry point as verified through a different path, and never weaken a journey to force a pass.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-paperquay` starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command/selector and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation internals out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Library import and PDF filename normalization](./library-import-and-pdf-naming.md) covers importing managed PDFs, previewing normalized filenames, applying renames, checking disk side effects, and one-click rollback.
- [Reader dual PDF compare](./reader-dual-pdf-compare.md) covers opening a paper in the reader, attaching a translated PDF, switching to side-by-side `PDF 对照`, and toggling scroll sync.
- [Sidebar Q&A and research mode](./sidebar-qa-research-mode.md) covers opening the reader Q&A panel, invoking `/`-command research modes, verifying `optional` vs `required` input policies (`/xray` vs `/idea`), and exiting research mode.
- [Notes, anchors, and Vault settings](./notes-anchors-and-vault.md) covers creating and saving a note, verifying persistence across workspace switches, and checking Notes Vault directory authorization in Settings.
- [Encrypted backup and restore](./encrypted-backup-and-restore.md) covers exporting an encrypted `.pqbackup` archive, inspecting and staging restore targets via native dialogs, handling `app.relaunch('--paperquay-restore-resume')`, and verifying post-restore data and rollback safety.
