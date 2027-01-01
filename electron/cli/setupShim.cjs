'use strict';

/**
 * PaperQuay `pq` CLI PATH registration (strictly HKCU-only) & paired bridge shim setup.
 *
 * Security & cross-shell invariants:
 * - Registry PATH mutations strictly target `HKCU\Environment\Path` using
 *   `DoNotExpandEnvironmentNames` + `ExpandString` + `WM_SETTINGCHANGE`.
 *   Machine-wide registry keys are NEVER accessed.
 * - Windows `pq.cmd` shims NEVER invoke `chcp`, ALWAYS use `setlocal DisableDelayedExpansion`,
 *   and NEVER leak `ELECTRON_RUN_AS_NODE=1` into the caller's environment.
 * - POSIX `pq` shims ALWAYS start with `#!/bin/sh\n` and use LF (`\n`) line endings only.
 * - Managed shims carry explicit ownership markers (`:: paperquay-managed-shim` /
 *   `# paperquay-managed-shim`) and refuse to overwrite unmanaged third-party binaries
 *   unless `force: true` is explicitly supplied.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inspectCliEnvironment } = require('../shared/mcpClientDiagnostics.cjs');

const CMD_SHIM_MARKER = ':: paperquay-managed-shim';
const POSIX_SHIM_MARKER = '# paperquay-managed-shim';

/**
 * Normalize a Windows PATH entry for case-insensitive deduplication.
 * Preserves drive roots like `C:\` while stripping trailing backslashes from folders.
 * @param {string} rawEntry
 * @returns {string}
 */
function normalizeWindowsPathEntry(rawEntry) {
  const trimmed = String(rawEntry || '').trim();
  if (!trimmed) return '';
  if (/^[A-Za-z]:\\+$/.test(trimmed)) {
    return `${trimmed.slice(0, 2).toLowerCase()}\\`;
  }
  return trimmed.replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Split a PATH string into non-empty trimmed entries.
 * @param {string} rawPath
 * @param {string} [delimiter]
 * @returns {string[]}
 */
function splitPathEntries(rawPath, delimiter = ';') {
  return String(rawPath || '')
    .split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Validate a directory path intended for HKCU PATH registration.
 * @param {string} installDir
 * @returns {string}
 */
function assertValidPathDir(installDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) {
    throw new Error('INVALID_INSTALL_DIR: installDir must be a non-empty directory path');
  }
  const trimmed = installDir.trim();
  if (trimmed.includes('\0') || trimmed.includes(';') || /[\r\n]/.test(trimmed)) {
    throw new Error('INVALID_INSTALL_DIR: installDir contains illegal PATH characters');
  }
  return trimmed;
}

/**
 * Resolve PowerShell executable path on Windows.
 * @returns {string}
 */
function resolveWindowsPowerShell() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fs.existsSync(candidate)) return candidate;
  return 'powershell.exe';
}

/**
 * PowerShell snippet to broadcast `WM_SETTINGCHANGE` for `"Environment"`.
 * Swallows failures so locked-down environments still persist the HKCU edit.
 */
const PS_BROADCAST_SETTING_CHANGE = [
  'try {',
  "  Add-Type -Namespace PaperQuayWin32 -Name NativeMethods -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -ErrorAction SilentlyContinue;",
  '  $pqRes = [UIntPtr]::Zero;',
  "  [void][PaperQuayWin32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$pqRes);",
  '  $pqBroadcasted = $true',
  '} catch { $pqBroadcasted = $false }',
].join(' ');

/**
 * Execute a PowerShell command reading or mutating `HKCU\Environment\Path`.
 * Passes target directory exclusively via `PAPERQUAY_CLI_PATH_DIR` env var to avoid
 * quoting or injection bugs (e.g., paths containing apostrophes).
 *
 * @param {string} script
 * @param {Record<string, string>} extraEnv
 * @param {typeof execFileSync} [runSync]
 * @returns {string}
 */
function runHkcuPowerShell(script, extraEnv = {}, runSync = execFileSync) {
  const psExe = resolveWindowsPowerShell();
  return String(
    runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      env: {
        ...process.env,
        ...extraEnv,
      },
    }) || '',
  ).trim();
}

/**
 * Read current user `HKCU\Environment\Path` (unexpanded REG_EXPAND_SZ) and optional
 * `HKCU\Software\PaperQuay\CliPathEntry` metadata.
 *
 * @param {{
 *   installDir?: string;
 *   platform?: NodeJS.Platform;
 *   env?: Record<string, string | undefined>;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   execFileSync?: typeof execFileSync;
 * }} [options]
 */
function getUserPathStatus(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const installDir = typeof options.installDir === 'string' ? options.installDir.trim() : '';

  if (platform !== 'win32') {
    const rawPath = String(env?.PATH || '');
    const entries = splitPathEntries(rawPath, ':');
    const normalizedTarget = installDir ? path.resolve(installDir) : '';
    const registered = Boolean(
      normalizedTarget && entries.some((item) => path.resolve(item) === normalizedTarget),
    );
    return {
      supported: false,
      scope: 'process-env',
      platform,
      installDir,
      registered,
      entries,
      rawPath,
      recordedCliPathEntry: '',
      inProcessPath: registered,
      reason: 'HKCU registry PATH management is only available on Windows (win32).',
    };
  }

  let rawPath = '';
  let recordedCliPathEntry = '';
  if (typeof options.readUserPath === 'function') {
    const result = options.readUserPath();
    rawPath = String(result?.rawPath || '');
    recordedCliPathEntry = String(result?.recordedCliPathEntry || '');
  } else {
    const script = [
      "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false);",
      '$cur = "";',
      'if ($k) { try { $cur = [string]$k.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } finally { $k.Close() } };',
      "$pqKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\PaperQuay', $false);",
      '$recorded = "";',
      'if ($pqKey) { try { $recorded = [string]$pqKey.GetValue("CliPathEntry", "") } finally { $pqKey.Close() } };',
      '[pscustomobject]@{ rawPath = $cur; recordedCliPathEntry = $recorded } | ConvertTo-Json -Compress',
    ].join(' ');
    const output = runHkcuPowerShell(script, {}, options.execFileSync);
    if (output) {
      try {
        const parsed = JSON.parse(output);
        rawPath = typeof parsed?.rawPath === 'string' ? parsed.rawPath : '';
        recordedCliPathEntry = typeof parsed?.recordedCliPathEntry === 'string' ? parsed.recordedCliPathEntry : '';
      } catch {
        rawPath = '';
      }
    }
  }

  const entries = splitPathEntries(rawPath, ';');
  const normTarget = normalizeWindowsPathEntry(installDir);
  const registered = Boolean(
    normTarget && entries.some((entry) => normalizeWindowsPathEntry(entry) === normTarget),
  );
  const processEntries = splitPathEntries(String(env?.PATH || env?.Path || ''), ';');
  const inProcessPath = Boolean(
    normTarget && processEntries.some((entry) => normalizeWindowsPathEntry(entry) === normTarget),
  );

  return {
    supported: true,
    scope: 'HKCU',
    platform: 'win32',
    installDir,
    registered,
    entries,
    rawPath,
    recordedCliPathEntry,
    inProcessPath,
  };
}

/**
 * Add an installation/wrapper directory to `HKCU\Environment\Path` (strictly HKCU-only).
 * Preserves unexpanded `%VAR%` values via `DoNotExpandEnvironmentNames` + `ExpandString`
 * and broadcasts `WM_SETTINGCHANGE`.
 *
 * @param {{
 *   installDir: string;
 *   prepend?: boolean;
 *   platform?: NodeJS.Platform;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   writeUserPath?: (nextRawPath: string, recordedEntry: string) => void;
 *   execFileSync?: typeof execFileSync;
 * }} options
 */
function addInstallDirToUserPath(options) {
  const platform = options?.platform || process.platform;
  const installDir = assertValidPathDir(options?.installDir || '');
  const prepend = options?.prepend === true;

  if (platform !== 'win32') {
    return {
      ok: false,
      changed: false,
      alreadyRegistered: false,
      scope: 'unsupported',
      platform,
      installDir,
      registered: false,
      broadcasted: false,
      error: 'HKCU registry PATH registration is only supported on Windows (win32).',
      message: 'HKCU registry PATH registration is only supported on Windows (win32).',
    };
  }

  if (typeof options?.readUserPath === 'function' && typeof options?.writeUserPath === 'function') {
    const current = options.readUserPath();
    const parts = splitPathEntries(current?.rawPath || '', ';');
    const normTarget = normalizeWindowsPathEntry(installDir);
    const existingIndex = parts.findIndex((item) => normalizeWindowsPathEntry(item) === normTarget);
    if (existingIndex >= 0 && (!prepend || existingIndex === 0)) {
      return {
        ok: true,
        changed: false,
        alreadyRegistered: true,
        scope: 'HKCU',
        platform: 'win32',
        installDir,
        registered: true,
        broadcasted: false,
        message: `"${installDir}" is already registered in HKCU\\Environment\\Path.`,
      };
    }
    const filtered = parts.filter((item) => normalizeWindowsPathEntry(item) !== normTarget);
    const nextParts = prepend ? [installDir, ...filtered] : [...filtered, installDir];
    options.writeUserPath(nextParts.join(';'), installDir);
    return {
      ok: true,
      changed: true,
      alreadyRegistered: false,
      scope: 'HKCU',
      platform: 'win32',
      installDir,
      registered: true,
      broadcasted: true,
      message: `Added "${installDir}" to HKCU\\Environment\\Path.`,
    };
  }

  const script = [
    "$targetRaw = ($env:PAPERQUAY_CLI_PATH_DIR).Trim();",
    "$targetNorm = $targetRaw.TrimEnd('\\');",
    'if (-not $targetNorm) { throw "Empty PAPERQUAY_CLI_PATH_DIR" };',
    "$prepend = ($env:PAPERQUAY_CLI_PATH_PREPEND -eq '1');",
    "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true);",
    'if (-not $k) { throw "Cannot open HKCU\\Environment for writing" };',
    '$changed = $false;',
    '$already = $false;',
    'try {',
    '  $cur = [string]$k.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);',
    '  $parts = @($cur -split ";" | ? { $_.Trim() -ne "" });',
    '  $idx = -1;',
    '  for ($i = 0; $i -lt $parts.Count; $i++) {',
    "    if ($parts[$i].Trim().TrimEnd('\\') -ieq $targetNorm) { $idx = $i; break }",
    '  };',
    '  if ($idx -ge 0 -and (-not $prepend -or $idx -eq 0)) {',
    '    $already = $true;',
    '  } else {',
    "    $filtered = @($parts | ? { $_.Trim().TrimEnd('\\') -ine $targetNorm });",
    '    if ($prepend) { $nextParts = @($targetRaw) + $filtered } else { $nextParts = $filtered + @($targetRaw) };',
    '    $k.SetValue("Path", ($nextParts -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString);',
    '    $changed = $true;',
    '  }',
    '} finally { $k.Close() };',
    "$pqKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\\PaperQuay');",
    'if ($pqKey) { try { $pqKey.SetValue("CliPathEntry", $targetRaw, [Microsoft.Win32.RegistryValueKind]::String) } finally { $pqKey.Close() } };',
    '$pqBroadcasted = $false;',
    `if ($changed) { ${PS_BROADCAST_SETTING_CHANGE} };`,
    '[pscustomobject]@{ changed = $changed; alreadyRegistered = $already; broadcasted = $pqBroadcasted } | ConvertTo-Json -Compress',
  ].join(' ');

  const output = runHkcuPowerShell(
    script,
    {
      PAPERQUAY_CLI_PATH_DIR: installDir,
      PAPERQUAY_CLI_PATH_PREPEND: prepend ? '1' : '0',
    },
    options?.execFileSync,
  );
  const parsed = output ? JSON.parse(output) : {};
  const changed = Boolean(parsed?.changed);
  const alreadyRegistered = Boolean(parsed?.alreadyRegistered);
  const broadcasted = Boolean(parsed?.broadcasted);
  return {
    ok: true,
    changed,
    alreadyRegistered,
    scope: 'HKCU',
    platform: 'win32',
    installDir,
    registered: true,
    broadcasted,
    message: changed
      ? `Added "${installDir}" to HKCU\\Environment\\Path (open a new terminal to pick it up).`
      : `"${installDir}" is already registered in HKCU\\Environment\\Path.`,
  };
}

/**
 * Surgically remove only the given installation directory from `HKCU\Environment\Path`
 * without altering any other user PATH entries or expanding `%VAR%` placeholders.
 *
 * @param {{
 *   installDir: string;
 *   platform?: NodeJS.Platform;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   writeUserPath?: (nextRawPath: string, recordedEntry: string | null) => void;
 *   execFileSync?: typeof execFileSync;
 * }} options
 */
function removeInstallDirFromUserPath(options) {
  const platform = options?.platform || process.platform;
  const installDir = assertValidPathDir(options?.installDir || '');

  if (platform !== 'win32') {
    return {
      ok: false,
      changed: false,
      scope: 'unsupported',
      platform,
      installDir,
      registered: false,
      broadcasted: false,
      error: 'HKCU registry PATH removal is only supported on Windows (win32).',
      message: 'HKCU registry PATH removal is only supported on Windows (win32).',
    };
  }

  if (typeof options?.readUserPath === 'function' && typeof options?.writeUserPath === 'function') {
    const current = options.readUserPath();
    const parts = splitPathEntries(current?.rawPath || '', ';');
    const normTarget = normalizeWindowsPathEntry(installDir);
    const kept = parts.filter((item) => normalizeWindowsPathEntry(item) !== normTarget);
    const changed = kept.length !== parts.length;
    if (changed) {
      const nextRecorded = normalizeWindowsPathEntry(current?.recordedCliPathEntry || '') === normTarget
        ? null
        : (current?.recordedCliPathEntry || null);
      options.writeUserPath(kept.join(';'), nextRecorded);
    }
    return {
      ok: true,
      changed,
      scope: 'HKCU',
      platform: 'win32',
      installDir,
      registered: false,
      broadcasted: changed,
      message: changed
        ? `Removed "${installDir}" from HKCU\\Environment\\Path.`
        : `"${installDir}" was not present in HKCU\\Environment\\Path.`,
    };
  }

  const script = [
    "$targetNorm = ($env:PAPERQUAY_CLI_PATH_DIR).Trim().TrimEnd('\\');",
    'if (-not $targetNorm) { throw "Empty PAPERQUAY_CLI_PATH_DIR" };',
    "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true);",
    'if (-not $k) { throw "Cannot open HKCU\\Environment for writing" };',
    '$changed = $false;',
    'try {',
    '  $cur = [string]$k.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);',
    '  $parts = @($cur -split ";" | ? { $_.Trim() -ne "" });',
    "  $kept = @($parts | ? { $_.Trim().TrimEnd('\\') -ine $targetNorm });",
    '  if ($kept.Count -ne $parts.Count) {',
    '    $k.SetValue("Path", ($kept -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString);',
    '    $changed = $true;',
    '  }',
    '} finally { $k.Close() };',
    "$pqKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\PaperQuay', $true);",
    'if ($pqKey) {',
    '  try {',
    '    $rec = [string]$pqKey.GetValue("CliPathEntry", "");',
    "    if ($rec -and ($rec.Trim().TrimEnd('\\') -ieq $targetNorm)) { $pqKey.DeleteValue('CliPathEntry', $false) }",
    '  } finally { $pqKey.Close() }',
    '};',
    '$pqBroadcasted = $false;',
    `if ($changed) { ${PS_BROADCAST_SETTING_CHANGE} };`,
    '[pscustomobject]@{ changed = $changed; broadcasted = $pqBroadcasted } | ConvertTo-Json -Compress',
  ].join(' ');

  const output = runHkcuPowerShell(
    script,
    { PAPERQUAY_CLI_PATH_DIR: installDir },
    options?.execFileSync,
  );
  const parsed = output ? JSON.parse(output) : {};
  const changed = Boolean(parsed?.changed);
  const broadcasted = Boolean(parsed?.broadcasted);
  return {
    ok: true,
    changed,
    scope: 'HKCU',
    platform: 'win32',
    installDir,
    registered: false,
    broadcasted,
    message: changed
      ? `Removed "${installDir}" from HKCU\\Environment\\Path.`
      : `"${installDir}" was not present in HKCU\\Environment\\Path.`,
  };
}

/**
 * Single-quote escape for POSIX `/bin/sh`.
 * @param {string} value
 * @returns {string}
 */
function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Convert Windows backslashes to forward slashes for POSIX sh / Git Bash scripts.
 * @param {string} filePath
 * @returns {string}
 */
function toPosixScriptPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/');
}

/**
 * Render a managed Windows `pq.cmd` shim.
 * Invariants:
 * - No BOM
 * - Never calls `chcp`
 * - Uses `setlocal DisableDelayedExpansion`
 * - Never leaks `ELECTRON_RUN_AS_NODE=1` to caller
 * - Includes `:: paperquay-managed-shim` ownership marker
 *
 * @param {{
 *   wrapperPath?: string;
 *   cliEntry?: string;
 *   electronExecPath?: string;
 * }} options
 * @returns {string}
 */
function renderWindowsCmdShim({ wrapperPath = '', cliEntry = '', electronExecPath = '' }) {
  const cleanWrapper = wrapperPath && /\.cmd$/i.test(wrapperPath) ? path.resolve(wrapperPath) : '';
  const cleanCli = cliEntry ? path.resolve(cliEntry) : '';
  const cleanExe = electronExecPath ? path.resolve(electronExecPath) : '';

  if (cleanWrapper) {
    return [
      '@echo off',
      CMD_SHIM_MARKER,
      'setlocal DisableDelayedExpansion',
      `set "PQ_TARGET=${cleanWrapper}"`,
      'if not exist "%PQ_TARGET%" goto :missing',
      'call "%PQ_TARGET%" %*',
      'set "PQ_EXIT=%ERRORLEVEL%"',
      'endlocal & exit /b %PQ_EXIT%',
      '',
      ':missing',
      '>&2 echo PaperQuay CLI target not found: "%PQ_TARGET%"',
      'endlocal & exit /b 1',
      '',
    ].join('\r\n');
  }

  if (cleanExe && cleanCli) {
    return [
      '@echo off',
      CMD_SHIM_MARKER,
      'setlocal DisableDelayedExpansion',
      `set "PQ_EXE=${cleanExe}"`,
      `set "PQ_CLI=${cleanCli}"`,
      'if not exist "%PQ_EXE%" goto :missing',
      'if not exist "%PQ_CLI%" goto :missing',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%PQ_EXE%" "%PQ_CLI%" %*',
      'set "PQ_EXIT=%ERRORLEVEL%"',
      'endlocal & exit /b %PQ_EXIT%',
      '',
      ':missing',
      '>&2 echo PaperQuay CLI runtime not found.',
      'endlocal & exit /b 1',
      '',
    ].join('\r\n');
  }

  if (cleanCli) {
    return [
      '@echo off',
      CMD_SHIM_MARKER,
      'setlocal DisableDelayedExpansion',
      `set "PQ_CLI=${cleanCli}"`,
      'if not exist "%PQ_CLI%" goto :missing',
      'node "%PQ_CLI%" %*',
      'set "PQ_EXIT=%ERRORLEVEL%"',
      'endlocal & exit /b %PQ_EXIT%',
      '',
      ':missing',
      '>&2 echo PaperQuay CLI entry not found: "%PQ_CLI%"',
      'endlocal & exit /b 1',
      '',
    ].join('\r\n');
  }

  throw new Error('INVALID_SHIM_TARGET: either wrapperPath or cliEntry is required to render pq.cmd');
}

/**
 * Render a managed POSIX `pq` shim.
 * Invariants:
 * - Starts with `#!/bin/sh\n`
 * - Uses LF (`\n`) line endings only (never `\r\n`)
 * - Includes `# paperquay-managed-shim` ownership marker
 *
 * @param {{
 *   posixTargetPath?: string;
 *   cliEntry?: string;
 *   electronExecPath?: string;
 * }} options
 * @returns {string}
 */
function renderPosixShim({ posixTargetPath = '', cliEntry = '', electronExecPath = '' }) {
  const cleanTarget = posixTargetPath ? toPosixScriptPath(path.resolve(posixTargetPath)) : '';
  const cleanCli = cliEntry ? toPosixScriptPath(path.resolve(cliEntry)) : '';
  const cleanExe = electronExecPath ? toPosixScriptPath(path.resolve(electronExecPath)) : '';

  if (!cleanTarget && !cleanCli) {
    throw new Error('INVALID_SHIM_TARGET: either posixTargetPath or cliEntry is required to render POSIX pq');
  }

  const lines = [
    '#!/bin/sh',
    POSIX_SHIM_MARKER,
    'set -eu',
  ];

  if (cleanTarget) {
    lines.push(`PQ_TARGET=${shQuote(cleanTarget)}`);
    lines.push('if [ -f "$PQ_TARGET" ]; then');
    lines.push('  exec sh "$PQ_TARGET" "$@"');
    lines.push('fi');
  }

  if (cleanExe && cleanCli) {
    lines.push(`PQ_EXE=${shQuote(cleanExe)}`);
    lines.push(`PQ_CLI=${shQuote(cleanCli)}`);
    lines.push('if [ -x "$PQ_EXE" ] && [ -f "$PQ_CLI" ]; then');
    lines.push('  exec env ELECTRON_RUN_AS_NODE=1 "$PQ_EXE" "$PQ_CLI" "$@"');
    lines.push('fi');
  } else if (cleanCli) {
    lines.push(`PQ_CLI=${shQuote(cleanCli)}`);
  }

  if (cleanCli) {
    lines.push('if [ -f "$PQ_CLI" ] && command -v node >/dev/null 2>&1; then');
    lines.push('  exec node "$PQ_CLI" "$@"');
    lines.push('fi');
  }

  lines.push('printf \'%s\\n\' "PaperQuay CLI runtime not found." >&2');
  lines.push('exit 1');
  lines.push('');

  return lines.join('\n').replace(/\r\n/g, '\n');
}

/**
 * Inspect whether existing file contents are managed by PaperQuay (or a legacy PaperQuay wrapper).
 * @param {Buffer} rawBytes
 * @returns {{ managed: boolean; legacyPaperQuay: boolean }}
 */
function inspectShimOwnership(rawBytes) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    return { managed: false, legacyPaperQuay: false };
  }
  const sample = rawBytes.subarray(0, Math.min(rawBytes.length, 8192));
  if (sample.includes(0)) {
    return { managed: false, legacyPaperQuay: false };
  }
  const text = sample.toString('utf8');
  const managed = text.includes(CMD_SHIM_MARKER) || text.includes(POSIX_SHIM_MARKER);
  const legacyPaperQuay = Boolean(
    /resources[\\/]paperquay-mcp[\\/]cli\.cjs|bin[\\/]paperquay-cli\.cjs|mcp-runtime[\\/]cli\.cjs/i.test(text)
    && /ELECTRON_RUN_AS_NODE|paperquay-cli\.cjs/i.test(text),
  );
  return { managed, legacyPaperQuay };
}

/**
 * Check whether text content contains a PaperQuay managed shim marker.
 * @param {string} content
 * @returns {boolean}
 */
function isManagedShimContent(content) {
  const text = String(content || '');
  return text.includes(CMD_SHIM_MARKER) || text.includes(POSIX_SHIM_MARKER);
}

const WINDOWS_RENAME_RETRY_DELAYS_MS = Object.freeze([40, 100, 250, 500]);
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * Bounded synchronous backoff without busy-spinning CPU, used on Windows when
 * antivirus / Explorer transiently locks a shim file during atomic rename.
 * @param {number} ms
 */
function sleepSync(ms) {
  const safeMs = Math.max(0, Math.trunc(Number(ms) || 0));
  if (safeMs <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, safeMs);
  } catch {
    const end = Date.now() + safeMs;
    while (Date.now() < end) {
      // Fallback only if SharedArrayBuffer is unavailable.
    }
  }
}

/**
 * Write UTF-8 text atomically to a file via a unique sibling temp file.
 * On Windows, retries transient `EBUSY`/`EPERM`/`EACCES` rename failures with
 * bounded `[40, 100, 250, 500]ms` backoff.
 * @param {string} targetPath
 * @param {string} content
 * @param {number} [mode]
 * @param {{
 *   platform?: NodeJS.Platform;
 *   renameSync?: typeof fs.renameSync;
 *   sleepSync?: (ms: number) => void;
 *   retryDelaysMs?: readonly number[];
 * }} [options]
 */
function writeShimAtomically(targetPath, content, mode = 0o644, options = {}) {
  const parentDir = path.dirname(targetPath);
  const tempPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  const platform = options?.platform || process.platform;
  const renameFn = typeof options?.renameSync === 'function' ? options.renameSync : fs.renameSync;
  const sleepFn = typeof options?.sleepSync === 'function' ? options.sleepSync : sleepSync;
  const retryDelaysMs = Array.isArray(options?.retryDelaysMs)
    ? options.retryDelaysMs
    : WINDOWS_RENAME_RETRY_DELAYS_MS;
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', mode);
    fs.writeFileSync(fd, Buffer.from(content, 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    const maxRetries = platform === 'win32' ? retryDelaysMs.length : 0;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        renameFn(tempPath, targetPath);
        break;
      } catch (renameError) {
        const code = /** @type {NodeJS.ErrnoException} */ (renameError)?.code;
        if (attempt >= maxRetries || !RETRYABLE_RENAME_ERROR_CODES.has(String(code || ''))) {
          throw renameError;
        }
        sleepFn(retryDelaysMs[attempt]);
      }
    }
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

/**
 * Install paired managed shims (`pq.cmd` + POSIX `pq` on Windows; POSIX `pq` on macOS/Linux)
 * into `targetDir`.
 *
 * Refuses to overwrite any existing unmanaged third-party file or symlink unless `force: true`.
 * Validates ALL target filenames before writing any file so partial writes cannot happen on refusal.
 *
 * @param {{
 *   targetDir: string;
 *   wrapperPath?: string;
 *   posixTargetPath?: string;
 *   cliEntry?: string;
 *   electronExecPath?: string;
 *   force?: boolean;
 *   platform?: NodeJS.Platform;
 *   createDir?: boolean;
 * }} options
 */
function installPairedShims(options) {
  const platform = options?.platform || process.platform;
  const force = options?.force === true;
  const createDir = options?.createDir !== false;
  const targetDir = assertValidPathDir(options?.targetDir || '');
  const resolvedTargetDir = path.resolve(targetDir);

  if (fs.existsSync(resolvedTargetDir)) {
    const dirStat = fs.lstatSync(resolvedTargetDir);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`SYMLINK_TARGET_FORBIDDEN: refusing to install shims into symlink directory ${resolvedTargetDir}`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`INVALID_SHIM_DIR: target path is not a directory: ${resolvedTargetDir}`);
    }
  } else if (createDir) {
    fs.mkdirSync(resolvedTargetDir, { recursive: true });
  } else {
    throw new Error(`SHIM_DIR_MISSING: target shim directory does not exist: ${resolvedTargetDir}`);
  }

  const wrapperPath = options?.wrapperPath || '';
  const cliEntry = options?.cliEntry || '';
  const electronExecPath = options?.electronExecPath || '';
  let posixTargetPath = options?.posixTargetPath || '';
  if (!posixTargetPath && wrapperPath && !/\.(cmd|bat|exe|ps1)$/i.test(wrapperPath) && fs.existsSync(wrapperPath)) {
    posixTargetPath = wrapperPath;
  }

  /** @type {Array<{ name: string; filePath: string; content: string; executable: boolean }>} */
  const planned = [];

  if (platform === 'win32') {
    planned.push({
      name: 'pq.cmd',
      filePath: path.join(resolvedTargetDir, 'pq.cmd'),
      content: renderWindowsCmdShim({ wrapperPath, cliEntry, electronExecPath }),
      executable: false,
    });
    planned.push({
      name: 'pq',
      filePath: path.join(resolvedTargetDir, 'pq'),
      content: renderPosixShim({ posixTargetPath, cliEntry, electronExecPath }),
      executable: true,
    });
  } else {
    planned.push({
      name: 'pq',
      filePath: path.join(resolvedTargetDir, 'pq'),
      content: renderPosixShim({ posixTargetPath, cliEntry, electronExecPath }),
      executable: true,
    });
  }

  // Pre-validate every planned file before mutating anything.
  for (const item of planned) {
    let lstat = null;
    try {
      lstat = fs.lstatSync(item.filePath);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
        throw error;
      }
    }
    if (!lstat) continue;

    if (lstat.isSymbolicLink()) {
      if (!force) {
        const err = /** @type {Error & { code?: string }} */ (new Error(
          `UNMANAGED_BINARY_EXISTS: refusing to overwrite symbolic link "${item.filePath}" without force: true`,
        ));
        err.code = 'UNMANAGED_BINARY_EXISTS';
        throw err;
      }
      continue;
    }

    if (!lstat.isFile()) {
      throw new Error(`INVALID_SHIM_TARGET: "${item.filePath}" exists and is not a regular file`);
    }

    if (!force) {
      const existingBytes = fs.readFileSync(item.filePath);
      const ownership = inspectShimOwnership(existingBytes);
      if (!ownership.managed && !ownership.legacyPaperQuay) {
        const err = /** @type {Error & { code?: string }} */ (new Error(
          `UNMANAGED_BINARY_EXISTS: refusing to overwrite unmanaged third-party file "${item.filePath}" without force: true`,
        ));
        err.code = 'UNMANAGED_BINARY_EXISTS';
        throw err;
      }
    }
  }

  /** @type {Array<{ name: string; path: string; status: 'written' | 'up-to-date' }>} */
  const files = [];
  let changed = false;

  for (const item of planned) {
    if (fs.existsSync(item.filePath) && !fs.lstatSync(item.filePath).isSymbolicLink()) {
      const existing = fs.readFileSync(item.filePath, 'utf8');
      if (existing === item.content) {
        if (item.executable && platform !== 'win32') {
          try { fs.chmodSync(item.filePath, 0o755); } catch {}
        }
        files.push({ name: item.name, path: item.filePath, status: 'up-to-date' });
        continue;
      }
    }
    writeShimAtomically(item.filePath, item.content, item.executable ? 0o755 : 0o644);
    if (item.executable && platform !== 'win32') {
      try { fs.chmodSync(item.filePath, 0o755); } catch {}
    }
    changed = true;
    files.push({ name: item.name, path: item.filePath, status: 'written' });
  }

  return {
    ok: true,
    changed,
    targetDir: resolvedTargetDir,
    platform,
    files,
  };
}

/**
 * Automatically repair detected CLI PATH & shim shadowing issues:
 * 1. Installs paired managed shims (`pq.cmd` + `pq`) into `targetDir` (if provided) or
 *    every shadowing directory where an extensionless POSIX `pq` shim shadows `pq.cmd`.
 * 2. On Windows, registers the PaperQuay install/wrapper directory in `HKCU\Environment\Path`
 *    when `NOT_ON_PATH` (unless `addToPath: false`).
 * 3. Re-runs `inspectCliEnvironment` to return `{ ok, actions, errors, before, after }`.
 *
 * @param {{
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   repoRoot?: string;
 *   execPath?: string;
 *   dataDir?: string;
 *   bundleDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   expectedVersion?: string;
 *   targetDir?: string;
 *   addToPath?: boolean;
 *   force?: boolean;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   writeUserPath?: (nextRawPath: string, recordedEntry: string | null) => void;
 *   execFileSync?: typeof execFileSync;
 * }} [options]
 */
function fixCliEnvironment(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const force = options.force === true;

  const inspectOpts = {
    isPackaged: Boolean(options.isPackaged),
    resourcesPath: options.resourcesPath || '',
    appPath: options.appPath || '',
    repoRoot: options.repoRoot || '',
    execPath: options.execPath || '',
    dataDir: options.dataDir || '',
    bundleDir: options.bundleDir || '',
    env,
    platform,
    expectedVersion: options.expectedVersion || '',
    probeVersion: false,
  };

  const before = inspectCliEnvironment(inspectOpts);
  /** @type {Array<Record<string, unknown>>} */
  const actions = [];
  /** @type {Array<{ action: string; dir?: string; code?: string; message: string }>} */
  const errors = [];

  const wrapperPath = before.wrapperExists ? before.wrapperPath : '';
  const cliEntry = before.entry || '';
  const electronExecPath = options.isPackaged && options.execPath && fs.existsSync(options.execPath)
    ? options.execPath
    : '';
  let posixTargetPath = '';
  if (options.resourcesPath) {
    const candidate = path.join(options.resourcesPath, 'paperquay-mcp', 'pq');
    if (fs.existsSync(candidate)) posixTargetPath = candidate;
  } else if (options.appPath) {
    const candidate = path.join(options.appPath, 'packaging', 'wrappers', 'pq');
    if (fs.existsSync(candidate)) posixTargetPath = candidate;
  }

  /** @type {string[]} */
  const shimTargetDirs = [];
  const pushDir = (dir) => {
    if (!dir) return;
    const norm = platform === 'win32' ? normalizeWindowsPathEntry(dir) : path.resolve(dir);
    if (!shimTargetDirs.some((existing) => (platform === 'win32' ? normalizeWindowsPathEntry(existing) : path.resolve(existing)) === norm)) {
      shimTargetDirs.push(dir);
    }
  };

  if (typeof options.targetDir === 'string' && options.targetDir.trim()) {
    pushDir(options.targetDir.trim());
  } else {
    for (const shadower of before.shadowers) {
      if (shadower.code === 'SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM' || shadower.isManagedShim) {
        pushDir(shadower.dir);
      }
    }
    if (shimTargetDirs.length === 0 && platform !== 'win32' && !before.onPath) {
      pushDir(path.join(os.homedir(), '.local', 'bin'));
    }
  }

  for (const dir of shimTargetDirs) {
    try {
      const res = installPairedShims({
        targetDir: dir,
        wrapperPath,
        posixTargetPath,
        cliEntry,
        electronExecPath,
        force,
        platform,
      });
      actions.push({
        kind: 'install-paired-shims',
        dir: res.targetDir,
        ok: true,
        changed: res.changed,
        files: res.files,
      });
    } catch (error) {
      const errObj = /** @type {Error & { code?: string }} */ (error);
      const message = errObj instanceof Error ? errObj.message : String(error);
      const code = errObj?.code || 'SHIM_INSTALL_FAILED';
      actions.push({
        kind: 'install-paired-shims',
        dir,
        ok: false,
        code,
        error: message,
      });
      errors.push({ action: 'install-paired-shims', dir, code, message });
    }
  }

  let effectiveEnv = env;
  const shouldAddPath = platform === 'win32' && (
    options.addToPath === true
    || (options.addToPath !== false && (!before.onPath || before.issueCodes.includes('NOT_ON_PATH')))
  );
  if (shouldAddPath) {
    const installDir = before.pathCandidate || (before.wrapperPath ? path.dirname(before.wrapperPath) : '');
    if (installDir) {
      try {
        const res = addInstallDirToUserPath({
          installDir,
          platform,
          readUserPath: options.readUserPath,
          writeUserPath: options.writeUserPath
            ? (nextRawPath, recorded) => options.writeUserPath?.(nextRawPath, recorded)
            : undefined,
          execFileSync: options.execFileSync,
        });
        actions.push({
          kind: 'add-user-path',
          dir: installDir,
          ok: res.ok,
          changed: res.changed,
          alreadyRegistered: res.alreadyRegistered,
          message: res.message,
        });
        if (res.ok) {
          const currentPath = String(env?.PATH || env?.Path || '');
          const entries = splitPathEntries(currentPath, ';');
          const norm = normalizeWindowsPathEntry(installDir);
          if (!entries.some((item) => normalizeWindowsPathEntry(item) === norm)) {
            effectiveEnv = {
              ...env,
              PATH: [...entries, installDir].join(';'),
            };
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        actions.push({
          kind: 'add-user-path',
          dir: installDir,
          ok: false,
          error: message,
        });
        errors.push({ action: 'add-user-path', dir: installDir, code: 'PATH_UPDATE_FAILED', message });
      }
    }
  }

  const after = inspectCliEnvironment({
    ...inspectOpts,
    env: effectiveEnv,
  });

  const changed = actions.some((item) => item.changed === true);
  return {
    ok: errors.length === 0,
    changed,
    actions,
    errors,
    before,
    after,
  };
}

module.exports = {
  CMD_SHIM_MARKER,
  POSIX_SHIM_MARKER,
  WINDOWS_RENAME_RETRY_DELAYS_MS,
  addInstallDirToUserPath,
  fixCliEnvironment,
  getUserPathStatus,
  inspectShimOwnership,
  installPairedShims,
  isManagedShimContent,
  normalizeWindowsPathEntry,
  removeInstallDirFromUserPath,
  renderPosixShim,
  renderWindowsCmdShim,
  splitPathEntries,
  writeShimAtomically,
};
