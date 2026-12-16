---
name: verify-paperquay
description: "Cold-start desktop verification skill for PaperQuay (Electron + Vite). Use to launch an isolated PaperQuay instance over CDP without touching %APPDATA%\\PaperQuay, run health/isolation diagnostics, drive real user journeys (library PDF normalization, dual PDF compare, sidebar Q&A research mode, notes/Vault, encrypted backup/restore), capture screenshot and side-effect proof, and tear down only the spawned process tree while preserving evidence."
---

# Verify PaperQuay

This skill drives the real PaperQuay Electron desktop application over Chrome DevTools Protocol (CDP) using Node 24's built-in `fetch` and `WebSocket` (reusing `tests/support/electronCdp.mjs` and `tests/support/pdfFixtures.mjs`). Read the [Feature Map](./features/README.md) before driving a feature so you cover every mapped entry point and precondition.

## Isolation & Safety Red Lines

- **Never touch `%APPDATA%\PaperQuay`.** Every verification run launches Electron with a disposable `--user-data-dir` inside the repository at `.tmp-work/verify-<runId>/user-data`.
- **Why inside `.tmp-work/` instead of `%TEMP%`:** Windows security software locks ACLs under `%TEMP%` and outer user folders, causing Electron profile creation to fail with `Error code 5` and exit on single-instance lock failure.
- **Required environment and Chromium flags:** Always unset `ELECTRON_RUN_AS_NODE` before spawning Electron, and pass `--no-sandbox --disable-gpu --disable-crash-reporter --disable-breakpad` so Windows restricted/elevated sessions do not crash Chromium with `0x80000003` before `app.whenReady()`.
- **Process cleanup boundary:** Never run `taskkill /IM electron.exe`. Terminate only the PID recorded in `.tmp-work/verify-<runId>/session.json` (`taskkill /PID <pid> /T /F`), plus any relaunched PID whose command line matches the exact `--user-data-dir=<uniqueDir>` (required after encrypted backup restore triggers `app.relaunch('--paperquay-restore-resume')`).
- **Evidence survives cleanup:** Temporary profiles live in `.tmp-work/verify-<runId>/`, while proof artifacts default to `.tmp-work/verify-evidence/<runId>/` (or `--evidence-dir <dir>`). Cleanup deletes `.tmp-work/verify-<runId>/` and never removes the evidence directory.

## Launch

Ensure the renderer bundle and preload bundle are built once before launching:

```powershell
npm run build
```

Start an isolated PaperQuay instance with fresh PDF fixtures (`audit-simple.pdf` and `audit-chinese-cid.pdf` written into `<userDataDir>/PaperQuay/verify-fixtures/`):

```powershell
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs launch --run-id demo-01 --port 9333
```

What `launch` verifies before returning:

1. `dist/index.html`, `electron/preload.bundle.cjs`, and `node_modules/electron/dist/electron.exe` exist.
2. Electron starts detached with `--remote-debugging-port=<port>` and `--user-data-dir=.tmp-work/verify-<runId>/user-data`, redirecting stdout/stderr to `.tmp-work/verify-<runId>/electron.{stdout,stderr}.log`.
3. CDP target `index.html` is reachable, `document.readyState === 'complete'`, and `window.paperquay` is ready.
4. `window.paperquay.invoke('get_app_default_paths')` reports `executableDir` strictly inside `.tmp-work/verify-<runId>/user-data` (and outside `%APPDATA%\PaperQuay`).
5. Session state is persisted to `.tmp-work/verify-<runId>/session.json`.

To run `launch -> doctor -> drive -> cleanup` in a single guarded command (cleanup always executes in `finally`), use:

```powershell
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs e2e --journey smoke-all --run-id demo-01 --port 9333
```

## Doctor

Run this read-only check before driving or whenever anything looks off:

```powershell
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id demo-01
```

Doctor checks:

- The PID in `.tmp-work/verify-<runId>/session.json` is alive.
- `http://127.0.0.1:<port>/json/list` returns the `index.html` page target and accepts a CDP WebSocket connection.
- `document.title === 'PaperQuay'` and `window.paperquay.invoke` is available.
- `get_app_default_paths` confirms `executableDir` is inside `.tmp-work/verify-<runId>/user-data` and not `%APPDATA%\PaperQuay`.
- Prints the running app version (`app_update_get_status.currentVersion` / `package.json`), isolated `actualDataDir`, `evidenceDir`, and read-only paper/note counts.

## Drive

Drive mapped user journeys against a healthy running instance:

```powershell
# Single journey
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id demo-01 --journey library-naming
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id demo-01 --journey reader-compare
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id demo-01 --journey sidebar-qa
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id demo-01 --journey notes-vault

# All four non-dialog-blocked journeys in sequence
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id demo-01 --journey smoke-all
```

Driving rules:

- Always filter out hidden DOM nodes (`!el.closest('[hidden]')`, non-zero bounding rect, visible computed style, allowing `position: fixed` portals such as `Dialog` and `Menu`).
- Prefer stable ARIA labels, `role`, `id`, and `data-*` handles verified in source (`button[aria-label="文库"]`, `[data-paper-row-id]`, `button[aria-label="更多文献操作"]`, `#pdf-filename-normalize-title`, `.paperquay-pdf-linked[data-pdf-phase="page-rendered"]`, `button[aria-label="PDF 对照"]`, `#qa-slash-menu[role="listbox"]`, `[data-testid="qa-research-status"]`, `button[aria-label="新建笔记"]`, `#pq-pref-notes-vault-dir`).
- For **Encrypted Backup & Restore** (`features/encrypted-backup-and-restore.md`), `electron/backend/backupCommands.cjs` enforces session-memory whitelists populated exclusively by native Electron file/folder dialogs (`dialog.showSaveDialog` / `dialog.showOpenDialog`). Drive those native dialogs with `tests/support/windowsDialog.mjs` (`fillWindowsFileDialog`), and do not bypass or weaken the path authorization boundary.

## Evidence

Default evidence location: `.tmp-work/verify-evidence/<runId>/` (overridable via `--evidence-dir <dir>`, which must stay outside `.tmp-work/verify-<runId>/`).

Each `drive` run produces:

- `actions.jsonl` — newline-delimited action log recording `timestamp`, `runId`, `journey`, `step`, `entryPoint`, `status`, `detail`, and `screenshot` path.
- Step-by-step PNG screenshots covering action triggers and resulting states (e.g., `library-naming-01-selected.png` through `library-naming-04-rolled-back.png`, `reader-compare-01..03.png`, `sidebar-qa-01..04.png`, `notes-vault-01..03.png`).
- `summary.json` — journey outcomes, side-effect verification payloads, and uncaught renderer exception list (must be empty).

Proof standards:

- Capture both the action and the resulting UI state, never only a final screen.
- Pair UI assertions with read-only side-effect checks: `library_get_paper` + host `fs.access` for PDF filename normalization and rollback; `notes_list` + `notes_get` + reopen from list for note persistence; `path_authorization_status` for Vault directory authorization.
- When native OS file pickers (`showOpenDialog`) are bypassed only for initial fixture seeding (`library_import_pdfs` / `library_add_attachment`), record that boundary explicitly in `actions.jsonl` and never claim the native dialog itself was verified unless `tests/support/windowsDialog.mjs` drove it.

## Cleanup

Always run cleanup after every verification pass (including failed runs):

```powershell
node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs cleanup --run-id demo-01
```

What `cleanup` does:

1. Reads `.tmp-work/verify-<runId>/session.json` and kills only `session.pid` via `taskkill /PID <pid> /T /F`.
2. Queries Windows processes (`Get-CimInstance Win32_Process`) for any relaunched PID whose command line contains the exact `.tmp-work/verify-<runId>/user-data` path and terminates each matched PID tree individually.
3. Removes `.tmp-work/verify-<runId>/` (disposable profile, fixture PDFs, logs, `session.json`).
4. Leaves `.tmp-work/verify-evidence/<runId>/` intact and outputs `{ evidencePreserved, evidenceFileCount, evidenceFiles }` to prove evidence survived teardown.

## Helpers

- [`scripts/verify-paperquay.mjs`](./scripts/verify-paperquay.mjs) — standalone Node 24 CLI implementing `launch`, `doctor`, `drive`, `cleanup`, `e2e`, and `--help`.
- [`tests/support/electronCdp.mjs`](../../../tests/support/electronCdp.mjs) — Electron binary resolution and CDP utility conventions.
- [`tests/support/pdfFixtures.mjs`](../../../tests/support/pdfFixtures.mjs) — deterministic runtime PDF fixture generator (`audit-simple.pdf` and `audit-chinese-cid.pdf`).
- [`tests/support/windowsDialog.mjs`](../../../tests/support/windowsDialog.mjs) — Windows UIAutomation helper (`fillWindowsFileDialog`) for native Electron `showOpenDialog` / `showSaveDialog` prompts (used in encrypted backup/restore and installer smoke tests).
- [`features/README.md`](./features/README.md) — maintained Feature Map index and per-feature verification recipes.
