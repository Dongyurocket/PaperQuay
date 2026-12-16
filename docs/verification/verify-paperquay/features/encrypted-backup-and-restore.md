# Encrypted backup and restore

Encrypted backup and restore lets a user export all PaperQuay data into a password-encrypted `.pqbackup` archive, inspect and verify a backup package before replacing local data, stage restore into authorized directories, and complete atomic cutover across an automatic `app.relaunch('--paperquay-restore-resume')` restart with rollback directory protection.

## Sub-features

- `backup-export` estimates sources, chooses an authorized `.pqbackup` destination via native save dialog, encrypts the archive with a user password, and runs optional post-export self-verification.
- `backup-inspect` selects an existing `.pqbackup` file via native open dialog, decrypts its manifest with the password, and renders the `备份包摘要` (source version, platform, component counts, warnings).
- `backup-stage-and-relaunch` selects a clean new library directory (and optional Vault directory) via native directory dialogs, stages the restore via `backup_import_stage`, and triggers `app.relaunch({ args: [...existingArgs, '--paperquay-restore-resume'] })`.
- `backup-resume-and-rollback` completes pending restore on relaunch, preserves prior local data in a timestamped rollback directory (visible in `backup_get_status.oldDataDirs`), and supports `backup_rollback_prepare` or `backup_delete_old_data`.

## How to get to it (user POV)

- Click `设置` (`button[aria-label="设置"]`) to open `#pq-preferences-title`, then choose `备份与迁移` in the `数据与系统` group.
- Under `加密备份包`, pick a preset in `[role="group"][aria-label="备份预设"]` (`完整迁移` / `日常备份` / `自定义`) or expand `高级选项`, then click `一键导出备份包`.
- Under `导入备份包`, click `从备份包导入` to choose a `.pqbackup` file and enter the password; after `备份包摘要` appears, click `选择目录` for `新文献库存储目录（必选）` (and optionally `笔记 Vault 目录（可选）`), click `暂存并替换本机数据`, and confirm `继续并输入密码`.
- After the app automatically restarts and completes restore, reopen `设置` → `备份与迁移` to review restore history, roll back (`准备回滚并重启`), or permanently delete the old data directory (`永久删除`).

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.
- A non-empty isolated library (at least one imported paper and one saved note) exists inside `.tmp-work/verify-<id>/user-data/PaperQuay/`.
- A sibling disposable directory outside `dataDir` (for example `.tmp-work/verify-backup-<id>/` and `.tmp-work/verify-restore-lib-<id>/`) exists for export and restore targets; it must NOT reside inside `userDataDir/PaperQuay`, the old library storage directory, MinerU cache, or Notes Vault, and must not be a symlink/junction.
- Windows UIAutomation helper `tests/support/windowsDialog.mjs` (`fillWindowsFileDialog`) is available in an interactive desktop session to answer Electron's native `dialog.showSaveDialog` and `dialog.showOpenDialog` windows.

- **Open Backup & Transfer settings.** Click `button[aria-label="设置"]`, wait for `#pq-preferences-title`, and click the `备份与迁移` section button. Wait for `加密备份包` and `一键导出备份包` to become visible; capture a screenshot of the initial backup status and estimate (`backup_get_status`).
- **Authorize export path via native save dialog.** Start `fillWindowsFileDialog({ processId: session.pid, filePath: '<repo>\\.tmp-work\\verify-backup-<id>\\smoke.pqbackup' })` concurrently with clicking `一键导出备份包` (which calls `backup_select_destination`). Enter and confirm the backup password in the password dialog. Observe `[role="status"]` updating to `加密备份包已导出。` and confirm the `.pqbackup` file exists on disk with non-zero bytes.
- **Authorize package and inspect via native open dialog.** Start `fillWindowsFileDialog({ processId: session.pid, filePath: '<repo>\\.tmp-work\\verify-backup-<id>\\smoke.pqbackup' })` concurrently with clicking `从备份包导入` (which calls `backup_select_package`). Submit the password and wait for `备份包摘要` (`BackupTransferSection`) showing expected paper/note counts and version.
- **Authorize restore library target and stage restore.** Start `fillWindowsFileDialog({ processId: session.pid, filePath: '<repo>\\.tmp-work\\verify-restore-lib-<id>' })` concurrently with clicking `选择目录` for `新文献库存储目录（必选）` (which calls `backup_select_library_dir`). Click `暂存并替换本机数据`, confirm `继续并输入密码`, and submit the password so `backup_import_stage` returns `restartRequired: true`.
- **Track relaunch and reattach CDP.** Wait for the original PID (`session.pid`) to exit and for the relaunched process (carrying the same `--remote-debugging-port=<port>`, `--user-data-dir=.tmp-work/verify-<id>/user-data`, and appended `--paperquay-restore-resume`) to come up on `http://127.0.0.1:<port>/json/list`.
- **Verify post-restore state and cleanup.** Reconnect CDP to the relaunched instance; verify `library_list_papers`, `notes_list`, and `backup_get_status` (`pendingRestore === false`, `lastRestore` populated, `oldDataDirs.length >= 1`), capture post-restore screenshots, and run `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs cleanup --run-id <id>` (which matches the relaunched PID by `--user-data-dir` and cleans it without touching unrelated Electron processes).

## Gotchas

- **Session-memory whitelist cannot be bypassed via direct IPC.** In `electron/backend/backupCommands.cjs`, `authorizedExportDestinations`, `authorizedPackages`, and `authorizedRestoreTargets` live strictly in main-process memory and are populated only when `backup_select_destination`, `backup_select_package`, `backup_select_library_dir`, or `backup_select_vault_dir` returns a path from Electron's native `dialog`. Calling `backup_export_start`, `backup_import_inspect`, or `backup_import_stage` directly with raw paths fails with `UNAUTHORIZED_EXPORT_DESTINATION`, `UNAUTHORIZED_PACKAGE`, or `UNSAFE_DESTINATION`. Therefore `verify-paperquay.mjs drive` intentionally does not include a fake shortcut for this journey; a full run requires `tests/support/windowsDialog.mjs` in an unlocked interactive Windows session.
- **PID changes on restore cutover.** `backup_import_stage` schedules `executeRestartAfterRestore()` (`restartDelayMs = 500`), releases the single-instance lock, and calls `app.relaunch({ args: [...process.argv.slice(1), '--paperquay-restore-resume'] })` followed by `app.exit(0)`. The original `session.pid` dies and a new Electron PID starts; teardown MUST match the unique `--user-data-dir` (handled by `verify-paperquay.mjs cleanup`) and never rely solely on `session.pid` or `taskkill /IM electron.exe`.
- **Restore directory safety constraints.** `backupImport.cjs` rejects restore target directories that overlap `dataDir`, the old `storageDir`, `translatedPdfDir`, `mineruCacheDir`, or `notesVaultDir`, or whose path or parent is a Windows junction/symlink (`UNSAFE_DESTINATION`). Always create a fresh sibling directory outside `userDataDir` for restore verification.
- **Headless / locked-session UIAutomation limitation.** `windowsDialog.mjs` uses PowerShell `UIAutomationClient` (with clipboard + `SendKeys` fallback on Windows 11 when `ValuePattern` is read-only). In locked desktops or non-interactive CI runners, native file dialogs cannot be automated; report the journey as `BLOCKED (interactive Windows UIAutomation required for native backup dialogs)` rather than weakening the security boundary.
