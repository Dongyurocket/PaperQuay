/**
 * B5/B6 End-to-End PDF Attachment Lifecycle CDP Smoke Suite.
 *
 * Gated so `npm test` stays fast; execute directly against dev or an unpacked Windows build:
 *   PAPERQUAY_LIFECYCLE_CDP=1 node --test tests/lifecycleCdpSmoke.test.mjs
 *   PAPERQUAY_LIFECYCLE_CDP=1 PAPERQUAY_APP_DIR=.tmp-work/lifecycle-20261229/package/win-unpacked node --test tests/lifecycleCdpSmoke.test.mjs
 *   node --test tests/lifecycleCdpSmoke.test.mjs -- --app-dir .tmp-work/lifecycle-20261229/package/win-unpacked
 *
 * Isolation invariants:
 * - Never touches `%APPDATA%\PaperQuay` or `%TEMP%`.
 * - Stores all `--user-data-dir`, fixtures, backups, and restore targets inside `.tmp-work/lifecycle-20261229/`.
 * - Passes Windows anti-occlusion flags and uses `appPath: null` when launching packaged `.exe`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchPaperQuay } from './support/electronCdp.mjs';
import { ADKINS_METADATA, createAdkinsLifecycleTrio } from './support/lifecycleFixtures.mjs';
import { buildChineseCidPdfBuffer, buildSimplePdfBuffer } from './support/pdfFixtures.mjs';

function resolveAppDirArg() {
  const idx = process.argv.indexOf('--app-dir');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  const envDir = (process.env.PAPERQUAY_APP_DIR || '').trim();
  return envDir ? path.resolve(envDir) : null;
}

const APP_DIR = resolveAppDirArg();
const ENABLED = process.env.PAPERQUAY_LIFECYCLE_CDP === '1' || Boolean(APP_DIR);
const BACKUP_PASSWORD = 'PaperQuay-Lifecycle-Cdp-2026!';
const ANTI_OCCLUSION_ARGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--disable-crash-reporter',
  '--disable-breakpad',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

const WIN32_DIALOG_PS = String.raw`
param(
  [Parameter(Mandatory=$true)][int]$TargetProcessId,
  [Parameter(Mandatory=$true)][string]$FilePath,
  [int]$TimeoutSeconds = 30
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PqWin32DialogHelper {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  public const uint WM_SETTEXT = 0x000C;
  public const uint BM_CLICK = 0x00F5;

  public static string ClassOf(IntPtr hWnd) {
    var sb = new StringBuilder(256);
    GetClassName(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static IntPtr FindDialog(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint winPid;
      GetWindowThreadProcessId(hWnd, out winPid);
      if (winPid == pid && IsWindowVisible(hWnd) && ClassOf(hWnd) == "#32770") {
        found = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static IntPtr FindEdit(IntPtr dlg) {
    IntPtr id1148 = IntPtr.Zero;
    IntPtr id1152 = IntPtr.Zero;
    IntPtr id1001 = IntPtr.Zero;
    IntPtr anyEdit = IntPtr.Zero;
    EnumChildWindows(dlg, (hWnd, lParam) => {
      if (ClassOf(hWnd) == "Edit") {
        int id = GetDlgCtrlID(hWnd);
        if (id == 1148) id1148 = hWnd;
        else if (id == 1152) id1152 = hWnd;
        else if (id == 1001) id1001 = hWnd;
        else if (anyEdit == IntPtr.Zero) anyEdit = hWnd;
      }
      return true;
    }, IntPtr.Zero);
    if (id1148 != IntPtr.Zero) return id1148;
    if (id1152 != IntPtr.Zero) return id1152;
    if (id1001 != IntPtr.Zero) return id1001;
    return anyEdit;
  }

  public static IntPtr FindConfirmButton(IntPtr dlg) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(dlg, (hWnd, lParam) => {
      if (ClassOf(hWnd) == "Button" && GetDlgCtrlID(hWnd) == 1) {
        found = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$dlg = [IntPtr]::Zero
$edit = [IntPtr]::Zero
$btn = [IntPtr]::Zero
while ((Get-Date) -lt $deadline) {
  $dlg = [PqWin32DialogHelper]::FindDialog([uint32]$TargetProcessId)
  if ($dlg -ne [IntPtr]::Zero) {
    $edit = [PqWin32DialogHelper]::FindEdit($dlg)
    $btn = [PqWin32DialogHelper]::FindConfirmButton($dlg)
    if ($edit -ne [IntPtr]::Zero -and $btn -ne [IntPtr]::Zero) { break }
  }
  Start-Sleep -Milliseconds 150
}
if ($dlg -eq [IntPtr]::Zero) { throw "dialog #32770 not found for pid $TargetProcessId" }
if ($edit -eq [IntPtr]::Zero) { throw "edit control not found in dialog" }
if ($btn -eq [IntPtr]::Zero) { throw "confirm button (id=1) not found in dialog" }

[void][PqWin32DialogHelper]::SendMessage($edit, [PqWin32DialogHelper]::WM_SETTEXT, [IntPtr]::Zero, $FilePath)
Start-Sleep -Milliseconds 200
[void][PqWin32DialogHelper]::PostMessage($btn, [PqWin32DialogHelper]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'ok'
`;

/**
 * Fill an Electron-owned Windows Save/Open/Folder native `#32770` dialog directly via Win32 HWND messages.
 * Works reliably for `showSaveDialog` (Edit id=1001), `showOpenDialog` (Edit id=1148/1152), and background windows.
 *
 * @param {{ processId: number | undefined; filePath: string; scriptDir: string; timeoutSeconds?: number }} options
 */
async function fillNativeWindowsDialog({ processId, filePath, scriptDir, timeoutSeconds = 30 }) {
  assert.ok(processId, 'missing Electron processId for Windows dialog automation');
  const scriptPath = path.join(scriptDir, `pq-win32-dlg-${process.pid}-${Date.now()}.ps1`);
  await fs.writeFile(scriptPath, WIN32_DIALOG_PS, 'utf8');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath,
        '-TargetProcessId', String(processId),
        '-FilePath', filePath,
        '-TimeoutSeconds', String(timeoutSeconds),
      ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: (timeoutSeconds + 10) * 1000 });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0 && stdout.includes('ok')) resolve(undefined);
        else reject(new Error(`Win32 dialog automation failed (code ${code}): ${stderr || stdout}`));
      });
    });
  } finally {
    await fs.rm(scriptPath, { force: true }).catch(() => {});
  }
}

/**
 * Terminate any leftover Electron/PaperQuay processes bound to this test's isolated `userDataDir`
 * (e.g. an auto-relaunched `--paperquay-restore-resume` process after `backup_import_stage`).
 *
 * @param {string} userDataDir
 */
function killIsolatedAppProcesses(userDataDir) {
  if (process.platform !== 'win32' || !userDataDir) return;
  const escaped = userDataDir.replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process -Filter "Name='electron.exe' OR Name='PaperQuay.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 15_000,
  });
}

/**
 * Wait for `backup_import_stage`'s auto-relaunch (`--paperquay-restore-resume`) to apply
 * `PaperQuay-restore/pending.json` (if it fired), then cleanly terminate any isolated process
 * so the subsequent `launchIsolatedApp` starts with zero single-instance lock contention.
 *
 * @param {CdpApp} currentApp
 * @param {string} userDataDir
 */
async function finishRestoreRestart(currentApp, userDataDir) {
  const pendingPath = path.join(userDataDir, 'PaperQuay-restore', 'pending.json');
  // Wait briefly for Electron's 500ms restartAfterRestore() timer to exit the old process.
  const exitWaitStart = Date.now();
  while (currentApp.child.exitCode === null && Date.now() - exitWaitStart < 8_000) {
    await new Promise((r) => setTimeout(r, 150));
  }
  await currentApp.stop().catch(() => {});
  // If auto-relaunch started applying pending.json, wait for pending.json to be consumed.
  const applyWaitStart = Date.now();
  while (Date.now() - applyWaitStart < 15_000) {
    try {
      await fs.access(pendingPath);
      await new Promise((r) => setTimeout(r, 250));
    } catch {
      break;
    }
  }
  // Give the relaunched instance a short settle window, then stop it so port 9557 launches cleanly.
  await new Promise((r) => setTimeout(r, 500));
  killIsolatedAppProcesses(userDataDir);
  await new Promise((r) => setTimeout(r, 400));
}

/**
 * @param {string} filePath
 */
async function sha256File(filePath) {
  const bytes = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * @param {string} dir
 */
async function countPdfFiles(dir) {
  let count = 0;
  /** @param {string} current */
  async function walk(current) {
    let entries = [];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
        count += 1;
      }
    }
  }
  await walk(dir);
  return count;
}

/**
 * @typedef {{
 *   child: import('node:child_process').ChildProcess;
 *   evaluate: (expression: string) => Promise<any>;
 *   waitFor: (expression: string, options?: { timeoutMs?: number; intervalMs?: number }) => Promise<any>;
 *   reload: () => Promise<void>;
 *   stop: () => Promise<any>;
 *   exceptions: string[];
 * }} CdpApp
 */

/**
 * @param {CdpApp} app
 * @param {string} command
 * @param {Record<string, any>} [args]
 */
async function invoke(app, command, args = {}) {
  return app.evaluate(
    `window.paperquay.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
  );
}

/**
 * @param {string} userDataDir
 * @param {number} port
 * @returns {Promise<CdpApp>}
 */
async function launchIsolatedApp(userDataDir, port) {
  const exePath = APP_DIR ? path.join(APP_DIR, 'PaperQuay.exe') : undefined;
  if (exePath) {
    await fs.access(exePath);
  }
  const instance = await launchPaperQuay({
    projectRoot: process.cwd(),
    electronBinaryPath: exePath,
    appPath: exePath ? null : process.cwd(),
    userDataDir,
    port,
    auditArgs: ANTI_OCCLUSION_ARGS,
    extraArgs: [],
  });
  await instance.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`, {
    timeoutMs: 60_000,
  });
  return instance;
}

/**
 * @param {CdpApp} app
 * @param {string} paperId
 */
async function selectPaperInLibrary(app, paperId) {
  await app.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button,[role="button"]')]
      .find((node) => ['文库', 'Library'].includes(node.getAttribute('aria-label')));
    if (btn) btn.click();
    return Boolean(btn);
  })()`);
  await app.waitFor(
    `Boolean(document.querySelector('[data-paper-row-id=' + ${JSON.stringify(JSON.stringify(paperId))} + ']'))`,
    { timeoutMs: 30_000 },
  );
  const clicked = await app.evaluate(`(() => {
    const row = document.querySelector('[data-paper-row-id=' + ${JSON.stringify(JSON.stringify(paperId))} + ']');
    if (!row) return false;
    row.click();
    return true;
  })()`);
  assert.equal(clicked, true, `failed to select paper row ${paperId}`);
  await app.waitFor(
    `Boolean(document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]'))`,
    { timeoutMs: 30_000 },
  );
}

test(
  'B5/B6 lifecycle CDP smoke: 29p->8p->7p replace, restart persistence, role swap, live sync, keyboard a11y, and backup restore',
  { skip: !ENABLED && 'set PAPERQUAY_LIFECYCLE_CDP=1 (or pass --app-dir) to run' },
  async () => {
    const baseRoot = process.env.PAPERQUAY_AUDIT_ROOT
      ? path.resolve(process.env.PAPERQUAY_AUDIT_ROOT)
      : path.resolve('.tmp-work', 'lifecycle-20261229', 'cdp-smoke');
    await fs.mkdir(baseRoot, { recursive: true });
    const runDir = await fs.mkdtemp(path.join(baseRoot, 'run-'));
    const userDataDir = path.join(runDir, 'user-data');
    const dataDir = path.join(userDataDir, 'PaperQuay');
    const fixtureDir = path.join(runDir, 'fixtures');
    const backupDir = path.join(runDir, 'backups');
    const externalDir = path.join(runDir, 'external');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(backupDir, { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });

    // Generate deterministic Adkins & Liebeck (1994) 7p / 8p / 29p trio + supplementary & long-path PDFs.
    const trio = await createAdkinsLifecycleTrio(fixtureDir);
    const simpleBytes = await buildSimplePdfBuffer();
    const chineseBytes = buildChineseCidPdfBuffer();
    const suppPdfPath = path.join(fixtureDir, 'adkins-1994-supplement.pdf');
    const swapOriginalPath = path.join(fixtureDir, 'swap-original.pdf');
    const swapTranslatedPath = path.join(fixtureDir, 'swap-translated.pdf');
    const emptySeedPdfPath = path.join(fixtureDir, 'empty-seed.pdf');
    const externalMissingPath = path.join(externalDir, 'external-link-will-vanish.pdf');
    const longChineseDir = path.join(
      fixtureDir,
      '长中文路径截断验证目录_螺旋桨气动优化设计与风洞试验数据分析归档文件夹_2026',
    );
    await fs.mkdir(longChineseDir, { recursive: true });
    const longChinesePdfPath = path.join(
      longChineseDir,
      '最佳螺旋桨设计方法与叶素动量理论诱导速度分布实验验证完整原始论文归档版.pdf',
    );
    const longChineseLinkedPdfPath = path.join(
      longChineseDir,
      '最佳螺旋桨设计方法与叶素动量理论诱导速度分布实验验证完整外链归档版.pdf',
    );

    const withUniquePdfTag = (bytes, tag) => Buffer.concat([bytes, Buffer.from(`% ${tag}\n`, 'ascii')]);
    await fs.writeFile(suppPdfPath, withUniquePdfTag(simpleBytes, 'supp-pdf'));
    await fs.writeFile(swapOriginalPath, withUniquePdfTag(simpleBytes, 'swap-original'));
    await fs.writeFile(swapTranslatedPath, withUniquePdfTag(chineseBytes, 'swap-translated'));
    await fs.writeFile(emptySeedPdfPath, withUniquePdfTag(simpleBytes, 'empty-seed'));
    await fs.writeFile(externalMissingPath, withUniquePdfTag(simpleBytes, 'external-missing'));
    await fs.writeFile(longChinesePdfPath, withUniquePdfTag(chineseBytes, 'long-chinese-path'));
    await fs.writeFile(longChineseLinkedPdfPath, withUniquePdfTag(chineseBytes, 'long-chinese-path-linked'));

    // Pre-authorize fixture, external, and backup roots so IPC flows work cleanly without mocking pathPolicy.
    await fs.writeFile(
      path.join(dataDir, '.paperquay-approved-roots.json'),
      JSON.stringify({
        version: 1,
        readRoots: [fixtureDir, externalDir, backupDir],
        writeRoots: [backupDir],
      }),
      'utf8',
    );

    /** @type {CdpApp | null} */
    let app = null;

    try {
      app = await launchIsolatedApp(userDataDir, 9555);

      // -----------------------------------------------------------------------
      // 1. Seed Adkins & Liebeck (1994) paper with 29p bilingual PDF + rich state
      // -----------------------------------------------------------------------
      const imported = await invoke(app, 'library_import_pdfs', {
        request: { paths: [trio.bilingual29p.path], importMode: 'copy' },
      });
      const adkinsEntry = imported.find((item) => item.status === 'imported');
      assert.ok(adkinsEntry?.paper?.id, `failed to import 29p bilingual PDF: ${JSON.stringify(imported)}`);
      const adkinsPaperId = adkinsEntry.paper.id;
      const original29pAttachmentId = adkinsEntry.paper.attachments[0]?.id;
      assert.ok(original29pAttachmentId, 'expected initial 29p attachment id');

      // Seed 2 categories, tags, favorite, citation, metadata.
      const catA = await invoke(app, 'library_create_category', { request: { name: 'Propulsion Core' } });
      const catB = await invoke(app, 'library_create_category', { request: { name: 'Aero Acoustics' } });
      assert.ok(catA?.id && catB?.id, 'failed to create 2 categories');

      await invoke(app, 'library_update_paper', {
        request: {
          paperId: adkinsPaperId,
          title: ADKINS_METADATA.title,
          year: String(ADKINS_METADATA.year),
          publication: ADKINS_METADATA.journal,
          volume: ADKINS_METADATA.volume,
          issue: ADKINS_METADATA.issue,
          pages: ADKINS_METADATA.pages,
          doi: ADKINS_METADATA.doi,
          isFavorite: true,
          citation: 'Adkins, C. N., & Liebeck, R. H. (1994). Design of Optimum Propellers.',
          tags: ['propeller-opt', 'lifecycle-b5'],
          authors: ADKINS_METADATA.authors.map((a) => a.name),
          authorDetails: ADKINS_METADATA.authors.map((a) => ({
            name: a.name,
            familyName: a.familyName,
            givenName: a.givenName,
          })),
        },
      });
      await invoke(app, 'library_set_paper_categories', {
        request: { paperId: adkinsPaperId, categoryIds: [catA.id, catB.id] },
      });

      // Seed note with excerpt anchor (`paperquay://anchor/...` + `noteAnchorBlock`).
      const anchorId = 'adkins-b5-anchor-1';
      const seededNote = await invoke(app, 'notes_create', {
        request: {
          paperId: adkinsPaperId,
          type: 'standalone',
          title: 'Adkins 1994 Anchor Note',
          content: `See [excerpt](paperquay://anchor/${anchorId}) on page 29.`,
          contentText: 'Adkins 1994 bilingual page 29 excerpt.',
          contentJson: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: 'Anchor link',
                    marks: [{ type: 'link', attrs: { href: `paperquay://anchor/${anchorId}` } }],
                  },
                ],
              },
              {
                type: 'noteAnchorBlock',
                attrs: {
                  anchorId,
                  paperId: adkinsPaperId,
                  attachmentId: original29pAttachmentId,
                  label: 'Page 29 excerpt',
                  excerpt: 'ADKINS_BILINGUAL29_LEGACY_TOKEN',
                  sourceLabel: 'Excerpt',
                  pageIndex: 28,
                },
              },
            ],
          },
        },
      });
      assert.ok(seededNote?.id, 'failed to seed anchor note');

      // Seed QA session linked to Adkins paper.
      const qaSessionId = 'qa-adkins-lifecycle-1';
      await invoke(app, 'qa_sessions_upsert', {
        session: {
          id: qaSessionId,
          title: 'Adkins Propeller QA',
          scopeType: 'paper',
          workspaceId: `native-library:${adkinsPaperId}`,
          createdAt: Date.now() - 5000,
          updatedAt: Date.now(),
          messages: [
            { id: 'q1', role: 'user', content: 'What is the Betz optimum condition?', createdAt: Date.now() - 4000 },
            { id: 'a1', role: 'assistant', content: 'Minimum induced loss across blade stations.', createdAt: Date.now() - 3000 },
          ],
        },
      });

      // Record initial 29p reading progress & annotation bookmark in renderer history.
      await invoke(app, 'library_record_reading', {
        request: {
          paperId: adkinsPaperId,
          attachmentId: original29pAttachmentId,
          sourceRevision: 0,
          lastReadAt: Date.now(),
          readingProgress: 0.96,
        },
      });
      await app.evaluate(`(() => {
        const wsId = ${JSON.stringify(`native-library:${adkinsPaperId}`)};
        const key = 'paperquay:paper-history:' + wsId;
        const payload = {
          workspaceId: wsId,
          pdfScrollPositions: {
            [${JSON.stringify(`attachment:${original29pAttachmentId}`)}]: {
              sourceKey: ${JSON.stringify(`attachment:${original29pAttachmentId}`)},
              page: 29,
              top: 420,
              left: 0,
              pageOffsetTop: 0,
              updatedAt: Date.now(),
            },
          },
          annotations: [
            {
              id: 'ann-adkins-29p',
              attachmentId: ${JSON.stringify(original29pAttachmentId)},
              pageIndex: 28,
              note: 'Bilingual p.29 check',
            },
          ],
        };
        localStorage.setItem(key, JSON.stringify(payload));
        return true;
      })()`);

      // Seed an empty-state paper (detach its only PDF) and a long-Chinese-path paper.
      const extraImports = await invoke(app, 'library_import_pdfs', {
        request: { paths: [emptySeedPdfPath, longChinesePdfPath, swapOriginalPath], importMode: 'copy' },
      });
      assert.equal(extraImports.filter((i) => i.status === 'imported').length, 3, 'failed to import auxiliary papers');
      const [emptyPaper, longPathPaper, swapPaper] = extraImports.map((i) => i.paper);

      // Detach emptyPaper's PDF so it has 0 attachments (empty state).
      const detachPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: emptyPaper.id,
          action: 'remove',
          attachmentId: emptyPaper.attachments[0].id,
          deleteFile: false,
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: emptyPaper.id,
          action: 'remove',
          attachmentId: emptyPaper.attachments[0].id,
          deleteFile: false,
          expectedUpdatedAt: detachPreview.expectedUpdatedAt,
          previewVersion: detachPreview.previewVersion,
          requestId: 'cdp-empty-detach-1',
        },
      });

      // Attach a linked long-Chinese-path PDF to longPathPaper so UI renders the full Chinese path.
      const longLinkPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: longPathPaper.id,
          action: 'attach-version',
          sourcePath: longChineseLinkedPdfPath,
          importMode: 'keep',
          label: '长路径归档版',
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: longPathPaper.id,
          action: 'attach-version',
          sourcePath: longChineseLinkedPdfPath,
          importMode: 'keep',
          label: '长路径归档版',
          expectedUpdatedAt: longLinkPreview.expectedUpdatedAt,
          previewVersion: longLinkPreview.previewVersion,
          requestId: 'cdp-long-path-link-1',
        },
      });

      // Attach translation to swapPaper for role-swap verification.
      const swapSeedPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: swapPaper.id,
          action: 'attach-translation',
          sourcePath: swapTranslatedPath,
          importMode: 'copy',
          language: 'zh-CN',
          variant: 'standard',
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: swapPaper.id,
          action: 'attach-translation',
          sourcePath: swapTranslatedPath,
          importMode: 'copy',
          language: 'zh-CN',
          variant: 'standard',
          expectedUpdatedAt: swapSeedPreview.expectedUpdatedAt,
          previewVersion: swapSeedPreview.previewVersion,
          requestId: 'cdp-swap-seed-1',
        },
      });

      // Direct IPC import does not auto-refresh renderer state: reload before DOM checks.
      await app.reload();

      // -----------------------------------------------------------------------
      // 2. 29p -> 8p warning (POSSIBLE_EXTRA_PAGES, no auto-crop) -> 7p replace
      //    keeping 29p as `standard` translation (`rebuild: false`)
      // -----------------------------------------------------------------------
      const extra8HashBefore = await sha256File(trio.extraPage8p.path);
      const preview8p = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'replace',
          attachmentId: original29pAttachmentId,
          sourcePath: trio.extraPage8p.path,
          importMode: 'copy',
          oldDisposition: 'translated',
          language: 'zh-CN',
          variant: 'standard',
          rebuild: false,
        },
      });
      assert.ok(
        Array.isArray(preview8p.warnings) && preview8p.warnings.includes('POSSIBLE_EXTRA_PAGES'),
        `expected POSSIBLE_EXTRA_PAGES warning on 8p candidate, got ${JSON.stringify(preview8p.warnings)}`,
      );
      const extra8HashAfter = await sha256File(trio.extraPage8p.path);
      assert.equal(extra8HashAfter, extra8HashBefore, '8p candidate must never be auto-cropped or mutated');

      const preview7p = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'replace',
          attachmentId: original29pAttachmentId,
          sourcePath: trio.original7p.path,
          importMode: 'copy',
          oldDisposition: 'translated',
          language: 'zh-CN',
          variant: 'standard',
          rebuild: false,
        },
      });
      assert.deepEqual(preview7p.blockedReasons, [], `unexpected blockedReasons on 7p replace: ${JSON.stringify(preview7p.blockedReasons)}`);

      const commit7p = await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'replace',
          attachmentId: original29pAttachmentId,
          sourcePath: trio.original7p.path,
          importMode: 'copy',
          oldDisposition: 'translated',
          language: 'zh-CN',
          variant: 'standard',
          rebuild: false,
          expectedUpdatedAt: preview7p.expectedUpdatedAt,
          previewVersion: preview7p.previewVersion,
          requestId: 'cdp-adkins-replace-7p-1',
        },
      });
      assert.equal(commit7p.paperId, adkinsPaperId, 'paperId must remain unchanged');
      assert.ok(commit7p.primaryAttachmentId && commit7p.primaryAttachmentId !== original29pAttachmentId, '7p must receive a new independent attachmentId');
      assert.ok(commit7p.sourceRevision >= 1, 'sourceRevision must increment');
      const new7pAttachmentId = commit7p.primaryAttachmentId;
      const demoted29p = commit7p.attachments.find((a) => a.id === original29pAttachmentId);
      assert.ok(demoted29p, '29p attachment id must be preserved');
      assert.equal(demoted29p.kind, 'translated-pdf');
      assert.equal(demoted29p.variant, 'standard');
      assert.equal(demoted29p.language, 'zh-CN');

      // Record independent progress for 7p primary (page 7 / 100%) without overwriting 29p history.
      const recorded7p = await invoke(app, 'library_record_reading', {
        request: {
          paperId: adkinsPaperId,
          attachmentId: new7pAttachmentId,
          sourceRevision: commit7p.sourceRevision,
          lastReadAt: Date.now(),
          readingProgress: 1.0,
        },
      });
      assert.equal(recorded7p, true, 'recording reading progress for new 7p primary must succeed');

      // Store per-attachment scroll position for 7p alongside preserved 29p scroll position.
      await app.evaluate(`(() => {
        const wsId = ${JSON.stringify(`native-library:${adkinsPaperId}`)};
        const key = 'paperquay:paper-history:' + wsId;
        const payload = JSON.parse(localStorage.getItem(key) || '{}');
        payload.pdfScrollPositions = payload.pdfScrollPositions || {};
        payload.pdfScrollPositions[${JSON.stringify(`attachment:${new7pAttachmentId}`)}] = {
          sourceKey: ${JSON.stringify(`attachment:${new7pAttachmentId}`)},
          page: 7,
          top: 0,
          left: 0,
          pageOffsetTop: 0,
          updatedAt: Date.now(),
        };
        localStorage.setItem(key, JSON.stringify(payload));
        return true;
      })()`);

      // -----------------------------------------------------------------------
      // 3. Two-view live sync & late old-tab progress write isolation
      // -----------------------------------------------------------------------
      await app.reload();
      await selectPaperInLibrary(app, adkinsPaperId);

      // Open Adkins paper in Reader tab and confirm PDF renders.
      await app.evaluate(`(() => {
        const row = document.querySelector('[data-paper-row-id=' + ${JSON.stringify(JSON.stringify(adkinsPaperId))} + ']');
        if (!row) return false;
        row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
        return true;
      })()`);
      await app.waitFor(`Boolean(document.querySelector('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]'))`, {
        timeoutMs: 60_000,
      });

      // Perform a live version metadata update and broadcast native-paper-updated to verify live sync in open Reader.
      const metaPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'update-version',
          attachmentId: new7pAttachmentId,
          label: 'Published AIAA',
          versionDate: '1994-09-01',
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'update-version',
          attachmentId: new7pAttachmentId,
          label: 'Published AIAA',
          versionDate: '1994-09-01',
          expectedUpdatedAt: metaPreview.expectedUpdatedAt,
          previewVersion: metaPreview.previewVersion,
          requestId: 'cdp-live-sync-meta-1',
        },
      });
      const updatedPaperForSync = await invoke(app, 'library_get_paper', { paperId: adkinsPaperId });
      await app.evaluate(`(() => {
        window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
          detail: { paper: ${JSON.stringify(updatedPaperForSync)} },
        }));
        return true;
      })()`);
      await app.waitFor(
        `[...document.querySelectorAll('select option')].some((opt) => (opt.textContent || '').includes('Published AIAA'))`,
        { timeoutMs: 15_000 },
      );

      // Late old-tab progress write (stale attachmentId + stale sourceRevision) MUST be rejected.
      const staleWriteAccepted = await invoke(app, 'library_record_reading', {
        request: {
          paperId: adkinsPaperId,
          attachmentId: original29pAttachmentId,
          sourceRevision: 0,
          lastReadAt: Date.now() + 10_000,
          readingProgress: 0.12,
        },
      });
      assert.equal(staleWriteAccepted, false, 'late old-tab progress write with stale sourceRevision must be rejected');
      const paperAfterStale = await invoke(app, 'library_get_paper', { paperId: adkinsPaperId });
      assert.equal(paperAfterStale.readingProgress, 1.0, 'current primary progress must not be overwritten by late old-tab write');

      // -----------------------------------------------------------------------
      // 4. Role swap with stable IDs / paths / disk file count
      // -----------------------------------------------------------------------
      const swapBefore = await invoke(app, 'library_get_paper', { paperId: swapPaper.id });
      const swapOrigBefore = swapBefore.attachments.find((a) => a.kind === 'pdf');
      const swapTransBefore = swapBefore.attachments.find((a) => a.kind === 'translated-pdf');
      assert.ok(swapOrigBefore && swapTransBefore, 'swap paper must have original + translation');
      const settings = await invoke(app, 'library_get_settings', {});
      const pdfCountBeforeSwap = await countPdfFiles(settings.storageDir || dataDir);

      const swapPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: swapPaper.id,
          action: 'swap',
          attachmentId: swapTransBefore.id,
          originalAttachmentId: swapOrigBefore.id,
          language: 'zh-CN',
          variant: 'standard',
          rebuild: false,
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: swapPaper.id,
          action: 'swap',
          attachmentId: swapTransBefore.id,
          originalAttachmentId: swapOrigBefore.id,
          language: 'zh-CN',
          variant: 'standard',
          rebuild: false,
          expectedUpdatedAt: swapPreview.expectedUpdatedAt,
          previewVersion: swapPreview.previewVersion,
          requestId: 'cdp-role-swap-1',
        },
      });
      const swapAfter = await invoke(app, 'library_get_paper', { paperId: swapPaper.id });
      const pdfCountAfterSwap = await countPdfFiles(settings.storageDir || dataDir);
      assert.equal(swapAfter.primaryAttachmentId, swapTransBefore.id, 'primaryAttachmentId must swap');
      assert.equal(
        swapAfter.attachments.find((a) => a.id === swapOrigBefore.id)?.storedPath,
        swapOrigBefore.storedPath,
        'role swap must not rename or move original file path',
      );
      assert.equal(
        swapAfter.attachments.find((a) => a.id === swapTransBefore.id)?.storedPath,
        swapTransBefore.storedPath,
        'role swap must not rename or move translation file path',
      );
      assert.equal(pdfCountAfterSwap, pdfCountBeforeSwap, 'role swap must keep disk PDF file count unchanged');

      // -----------------------------------------------------------------------
      // 5. UI keyboard nav (Enter/ArrowDown/Esc), Cancel default focus,
      //    focus return, empty state, and long Chinese path truncation
      // -----------------------------------------------------------------------
      await selectPaperInLibrary(app, adkinsPaperId);
      const keyboardCheck = await app.evaluate(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const section = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]');
        if (!section) return { ok: false, step: 'missing-section' };
        const moreBtn = [...section.querySelectorAll('button[aria-haspopup="menu"]')].find((b) =>
          (b.getAttribute('aria-label') || '').includes('更多操作') || (b.getAttribute('aria-label') || '').includes('More actions'),
        );
        if (!moreBtn) return { ok: false, step: 'missing-more-btn' };
        moreBtn.focus();
        moreBtn.click();
        await sleep(150);
        const menu = document.querySelector('[role="menu"]');
        if (!menu) return { ok: false, step: 'menu-not-opened' };
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await sleep(100);
        const activeRole = document.activeElement?.getAttribute('role') || '';
        // Open the remove dialog to verify Cancel default focus after preview & Escape focus return.
        const removeItem = [...menu.querySelectorAll('[role="menuitem"]')].find((el) =>
          (el.textContent || '').includes('移除附件') || (el.textContent || '').includes('Remove attachment'),
        );
        if (!removeItem) return { ok: false, step: 'missing-remove-item' };
        removeItem.click();
        await sleep(200);
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return { ok: false, step: 'dialog-not-opened' };
        const previewBtn = [...dialog.querySelectorAll('button')].find((b) =>
          (b.textContent || '').includes('预览影响') || (b.textContent || '').includes('Preview impact'),
        );
        if (previewBtn && !previewBtn.disabled) {
          previewBtn.click();
          await sleep(600);
        }
        const activeAfterPreview = (document.activeElement?.textContent || '').trim();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(250);
        const dialogClosed = !document.querySelector('#attachment-action');
        const focusReturned = document.activeElement === moreBtn || section.contains(document.activeElement);
        return { ok: true, activeRole, activeAfterPreview, dialogClosed, focusReturned };
      })()`);
      assert.equal(keyboardCheck.ok, true, `keyboard check failed: ${JSON.stringify(keyboardCheck)}`);
      assert.equal(keyboardCheck.activeRole, 'menuitem', 'ArrowDown must navigate menuitems');
      assert.match(keyboardCheck.activeAfterPreview, /^(取消|Cancel)$/, 'Cancel button must receive default focus after preview');
      assert.equal(keyboardCheck.dialogClosed, true, 'Escape must close AttachmentChangeDialog');
      assert.equal(keyboardCheck.focusReturned, true, 'focus must return to attachments trigger after dialog close');

      // Empty state check
      await selectPaperInLibrary(app, emptyPaper.id);
      const emptyStateVisible = await app.evaluate(`(() => {
        const section = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]');
        const text = section?.textContent || '';
        return text.includes('未附加全文') || text.includes('No full text attached');
      })()`);
      assert.equal(emptyStateVisible, true, 'empty paper must render No full text attached');

      // Long Chinese path truncation check
      await selectPaperInLibrary(app, longPathPaper.id);
      const longPathTruncated = await app.evaluate(`(() => {
        const section = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]');
        if (!section) return false;
        const p = [...section.querySelectorAll('p.truncate')].find((node) =>
          (node.getAttribute('title') || '').includes('长中文路径截断验证目录'),
        );
        if (!p) return false;
        const style = getComputedStyle(p);
        return style.textOverflow === 'ellipsis' && style.overflow === 'hidden';
      })()`);
      assert.equal(longPathTruncated, true, 'long Chinese attachment path must use ellipsis truncation with full title');

      // -----------------------------------------------------------------------
      // 6. Restart persistence check (same --user-data-dir)
      // -----------------------------------------------------------------------
      await app.stop();
      app = null;
      app = await launchIsolatedApp(userDataDir, 9556);

      const restartedPaper = await invoke(app, 'library_get_paper', { paperId: adkinsPaperId });
      assert.equal(restartedPaper.id, adkinsPaperId);
      assert.equal(restartedPaper.isFavorite, true);
      assert.equal(restartedPaper.categoryIds.length, 2);
      assert.ok(restartedPaper.categoryIds.includes(catA.id) && restartedPaper.categoryIds.includes(catB.id));
      assert.ok(restartedPaper.tags.some((t) => t.name === 'propeller-opt'));
      assert.equal(restartedPaper.primaryAttachmentId, new7pAttachmentId);
      assert.equal(restartedPaper.readingProgress, 1.0);
      assert.ok(restartedPaper.citation?.includes('Adkins'));
      assert.equal(
        restartedPaper.attachments.find((a) => a.id === original29pAttachmentId)?.kind,
        'translated-pdf',
      );

      const persistedNote = await invoke(app, 'notes_get', { id: seededNote.id });
      assert.ok(
        JSON.stringify(persistedNote).includes(`paperquay://anchor/${anchorId}`),
        'note excerpt anchor must persist across restart',
      );
      const persistedQa = await invoke(app, 'qa_sessions_get', { sessionId: qaSessionId });
      assert.equal(persistedQa?.id, qaSessionId, 'QA session must persist across restart');

      const persistedHistory = await app.evaluate(`(() => {
        const wsId = ${JSON.stringify(`native-library:${adkinsPaperId}`)};
        const raw = localStorage.getItem('paperquay:paper-history:' + wsId);
        return raw ? JSON.parse(raw) : null;
      })()`);
      assert.equal(persistedHistory?.pdfScrollPositions?.[`attachment:${new7pAttachmentId}`]?.page, 7);
      assert.equal(persistedHistory?.pdfScrollPositions?.[`attachment:${original29pAttachmentId}`]?.page, 29);
      assert.equal(persistedHistory?.annotations?.[0]?.id, 'ann-adkins-29p');

      // -----------------------------------------------------------------------
      // 7. Encrypted backup export + restore (with 1 missing external link +
      //    1 supplementary PDF) + repeat attachment op
      // -----------------------------------------------------------------------
      const extPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'attach-version',
          sourcePath: externalMissingPath,
          importMode: 'keep',
          label: 'External Link Version',
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'attach-version',
          sourcePath: externalMissingPath,
          importMode: 'keep',
          label: 'External Link Version',
          expectedUpdatedAt: extPreview.expectedUpdatedAt,
          previewVersion: extPreview.previewVersion,
          requestId: 'cdp-attach-ext-1',
        },
      });
      const suppPreview = await invoke(app, 'library_preview_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'attach-supplementary',
          sourcePath: suppPdfPath,
          importMode: 'copy',
          label: 'Wind Tunnel Supplement',
        },
      });
      await invoke(app, 'library_commit_attachment_change', {
        request: {
          paperId: adkinsPaperId,
          action: 'attach-supplementary',
          sourcePath: suppPdfPath,
          importMode: 'copy',
          label: 'Wind Tunnel Supplement',
          expectedUpdatedAt: suppPreview.expectedUpdatedAt,
          previewVersion: suppPreview.previewVersion,
          requestId: 'cdp-attach-supp-1',
        },
      });

      // Remove external file so backup encounters 1 missing external link + 1 managed supplementary PDF.
      await fs.rm(externalMissingPath, { force: true });

      if (process.platform === 'win32') {
        /**
         * @param {CdpApp} targetApp
         * @param {string} command
         * @param {string} filePath
         */
        const selectPathViaDialog = async (targetApp, command, filePath) => {
          const selectPromise = invoke(targetApp, command, {});
          selectPromise.catch(() => {});
          await fillNativeWindowsDialog({ processId: targetApp.child.pid, filePath, scriptDir: runDir });
          return await selectPromise;
        };

        const backupPackagePath = path.join(backupDir, 'adkins-lifecycle.pqbackup');
        const selectedDest = await selectPathViaDialog(app, 'backup_select_destination', backupPackagePath);
        assert.ok(selectedDest, 'backup_select_destination must return authorized destination path');

        await invoke(app, 'backup_export_start', {
          destinationPath: selectedDest,
          password: BACKUP_PASSWORD,
          options: { verifyAfterExport: true },
          rendererState: {},
        });
        const backupStat = await fs.stat(selectedDest);
        assert.ok(backupStat.size > 0, 'encrypted backup package must be non-empty');

        const restoreLibraryDir = path.join(runDir, 'restore-library');
        const restoreVaultDir = path.join(runDir, 'restore-vault');
        await fs.mkdir(restoreLibraryDir, { recursive: true });
        await fs.mkdir(restoreVaultDir, { recursive: true });

        const selectedPkg = await selectPathViaDialog(app, 'backup_select_package', selectedDest);
        assert.ok(selectedPkg, 'backup_select_package must return authorized package path');

        const inspected = await invoke(app, 'backup_import_inspect', {
          packagePath: selectedPkg,
          password: BACKUP_PASSWORD,
        });
        assert.ok(inspected && inspected.ok !== false, `backup inspect failed: ${JSON.stringify(inspected)}`);

        const selectedLibDir = await selectPathViaDialog(app, 'backup_select_library_dir', restoreLibraryDir);
        const selectedVaultDir = await selectPathViaDialog(app, 'backup_select_vault_dir', restoreVaultDir);

        await invoke(app, 'backup_import_stage', {
          packagePath: selectedPkg,
          password: BACKUP_PASSWORD,
          targets: { libraryStorageDir: selectedLibDir, notesVaultDir: selectedVaultDir },
          currentRendererState: {},
        });

        // Let backup_import_stage's auto-relaunch apply pending.json, stop any relaunched
        // isolated process cleanly, then reopen on port 9557 to verify and repeat an attachment op.
        await finishRestoreRestart(app, userDataDir);
        app = null;
        app = await launchIsolatedApp(userDataDir, 9557);

        const postRestorePaper = await invoke(app, 'library_get_paper', { paperId: adkinsPaperId });
        assert.equal(postRestorePaper.id, adkinsPaperId);
        assert.ok(
          postRestorePaper.attachments.some((a) => a.kind === 'supplementary-pdf'),
          'supplementary PDF must survive encrypted backup restore',
        );

        const repeatPreview = await invoke(app, 'library_preview_attachment_change', {
          request: {
            paperId: adkinsPaperId,
            action: 'update-version',
            attachmentId: new7pAttachmentId,
            label: 'Post-Restore Verified',
            versionDate: '1994-09-01',
          },
        });
        const repeatCommit = await invoke(app, 'library_commit_attachment_change', {
          request: {
            paperId: adkinsPaperId,
            action: 'update-version',
            attachmentId: new7pAttachmentId,
            label: 'Post-Restore Verified',
            versionDate: '1994-09-01',
            expectedUpdatedAt: repeatPreview.expectedUpdatedAt,
            previewVersion: repeatPreview.previewVersion,
            requestId: 'cdp-post-restore-op-1',
          },
        });
        assert.equal(repeatCommit.paperId, adkinsPaperId, 'repeat attachment op after restore must succeed');
      }

      assert.equal(app.exceptions.length, 0, `renderer exceptions: ${app.exceptions.join('\n')}`);
    } finally {
      if (app) await app.stop().catch(() => {});
      killIsolatedAppProcesses(userDataDir);
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);
