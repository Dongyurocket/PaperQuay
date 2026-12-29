// F2/§8 安装版 / 未安装打包版冒烟：
// 推荐（零破坏，绝不触发 NSIS /S 卸载本机安装）：
//   node tests/support/installerSmoke.mjs --app-dir .tmp-work/<runId>/package/win-unpacked
// 使用隔离的 Windows 用户配置时，先在其 USERPROFILE 下创建 Documents 与 Desktop，供原生文件对话框使用。
// 默认写入 .tmp-audit/installer-smoke/（传 PAPERQUAY_AUDIT_ROOT 改写到自定义目录，
// 如 .tmp-work/<runId>/audit；或显式传 PAPERQUAY_UPDATE_AUDIT_BASELINE=1 更新基线）。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { launchPaperQuay, makeAuditDir } from './electronCdp.mjs';
import { writePdfFixtures } from './pdfFixtures.mjs';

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

public static class PqSmokeWin32DialogHelper {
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

  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  public static string Describe(IntPtr dlg) {
    var title = new StringBuilder(256);
    GetWindowText(dlg, title, title.Capacity);
    var description = new StringBuilder(title.ToString());
    EnumChildWindows(dlg, (hWnd, lParam) => {
      description.Append(" ").Append(ClassOf(hWnd)).Append("#").Append(GetDlgCtrlID(hWnd));
      return true;
    }, IntPtr.Zero);
    return description.ToString();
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
  $dlg = [PqSmokeWin32DialogHelper]::FindDialog([uint32]$TargetProcessId)
  if ($dlg -ne [IntPtr]::Zero) {
    $edit = [PqSmokeWin32DialogHelper]::FindEdit($dlg)
    $btn = [PqSmokeWin32DialogHelper]::FindConfirmButton($dlg)
    if ($edit -ne [IntPtr]::Zero -and $btn -ne [IntPtr]::Zero) { break }
  }
  Start-Sleep -Milliseconds 150
}
if ($dlg -eq [IntPtr]::Zero) { throw "dialog #32770 not found for pid $TargetProcessId" }
if ($edit -eq [IntPtr]::Zero) { throw "edit control not found in dialog: $([PqSmokeWin32DialogHelper]::Describe($dlg))" }
if ($btn -eq [IntPtr]::Zero) { throw "confirm button (id=1) not found in dialog" }

[void][PqSmokeWin32DialogHelper]::SendMessage($edit, [PqSmokeWin32DialogHelper]::WM_SETTEXT, [IntPtr]::Zero, $FilePath)
Start-Sleep -Milliseconds 200
[void][PqSmokeWin32DialogHelper]::PostMessage($btn, [PqSmokeWin32DialogHelper]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'ok'
`;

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

async function fillNativeWindowsDialog({ processId, filePath, scriptDir, timeoutSeconds = 30 }) {
  assert(processId, 'missing Electron processId for Windows dialog automation');
  const scriptPath = path.join(scriptDir, `pq-smoke-dlg-${process.pid}-${Date.now()}.ps1`);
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

const require = createRequire(import.meta.url);
const { buildMineruCachePaths } = require('../../src/shared/mineruCachePaths.cjs');
const { TOOLS } = require('../../electron/mcp/mcpTools.cjs');

const EXPECTED_MCP_TOOL_COUNT = TOOLS.length;

const projectRoot = process.cwd();
const installerPath = process.argv.includes('--installer')
  ? path.resolve(process.argv[process.argv.indexOf('--installer') + 1])
  : null;
// 本机已有同 appId 的 PaperQuay 安装时，NSIS 静默安装会先卸载旧版本；
// 为不破坏用户安装，允许直接对安装包 7z 解包后的 payload 做冒烟。
const appDirArg = process.argv.includes('--app-dir')
  ? path.resolve(process.argv[process.argv.indexOf('--app-dir') + 1])
  : null;
const OUT_DIR = process.env.PAPERQUAY_AUDIT_ROOT
  ? path.join(path.resolve(process.env.PAPERQUAY_AUDIT_ROOT), 'installer-smoke')
  : process.env.PAPERQUAY_UPDATE_AUDIT_BASELINE === '1'
    ? path.join(projectRoot, 'docs', 'assets', 'audit-2026-11-24', 'installer-smoke')
    : path.join(projectRoot, '.tmp-audit', 'installer-smoke');
const PASSWORD = 'PaperQuay-Smoke-12345';
const results = [];
let app = null;

function record(name, status, detail, error) {
  results.push({ name, status, detail: detail ?? null, error: error ? String(error?.stack || error) : null });
  console.log(`[smoke] ${status.toUpperCase()} ${name}${error ? `: ${error}` : ''}`);
}

async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, 'pass', detail);
    return detail;
  } catch (error) {
    record(name, 'fail', null, error);
    return null;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(await fs.readFile(filePath));
  return hash.digest('hex');
}

/** 审计资产不能包含个人路径：报告里只保留 <repo>/<temp>/<installer> 占位。 */
function sanitizeValue(value, replacements) {
  if (typeof value === 'string') {
    let text = value;
    for (const [needle, replacement] of replacements) {
      if (needle) text = text.split(needle).join(replacement);
    }
    // 错误堆栈里的 file:///C:/Users/... 是正斜杠形式，单独处理。
    text = text.replace(/C:[\\/]Users[\\/][^\\/\s"']+/gi, '<user>');
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, replacements));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeValue(item, replacements)]),
    );
  }
  return value;
}

async function install(installer) {
  const workRoot = await makeAuditDir('pq-installer-smoke-');
  const installDir = path.join(workRoot, 'app');
  const install = spawnSync(installer, ['/S', `/D=${installDir}`], { stdio: 'pipe', windowsHide: true, timeout: 180_000 });
  assert(install.status === 0, `installer exit ${install.status}: ${install.stderr}`);
  const exe = path.join(installDir, 'PaperQuay.exe');
  await fs.access(exe);
  return { workRoot, installDir, exe };
}

async function invoke(command, args) {
  return app.evaluate(`window.paperquay.invoke(${JSON.stringify(command)}, ${JSON.stringify(args ?? {})})`);
}

async function waitForWorkspace(label) {
  await app.evaluate(`(() => {
    const el = [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!el) throw new Error('missing workspace ' + ${JSON.stringify(label)});
    el.click();
    return true;
  })()`);
}

async function openPaper(paperId) {
  const opened = await app.evaluate(`(() => {
    const row = document.querySelector('[data-paper-row-id="' + ${JSON.stringify(paperId)} + '"]');
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
    return true;
  })()`);
  assert(opened, `paper row not found: ${paperId}`);
  await app.waitFor(`Boolean(document.querySelector('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]'))`, { timeoutMs: 90_000 });
}

async function canvasInkRatio() {
  return app.evaluate(`(() => {
    const canvases = [...document.querySelectorAll('.paperquay-pdf-linked canvas')];
    if (!canvases.length) return null;
    const canvas = canvases.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let ink = 0;
    const total = data.length / 4;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index] < 200 || data[index + 1] < 200 || data[index + 2] < 200) ink += 1;
    }
    return { width: canvas.width, height: canvas.height, ink, total, ratio: ink / total };
  })()`);
}

function createMcpClient(exe, serverEntry, dataDir) {
  const child = spawn(exe, [serverEntry, '--data-dir', dataDir], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PAPERQUAY_MCP_WRITE: 'off' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once('close', resolve));
  function failPending(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }
  child.on('error', failPending);
  child.stdin.on('error', failPending);
  child.once('close', code => failPending(new Error(`MCP closed with code ${code}`)));
  rl.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  return {
    child,
    get stderr() { return stderr; },
    request(method, params = {}) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        if (child.stdin.destroyed) return reject(new Error('MCP input closed'));
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`MCP timeout: ${method}`));
          }
        }, 60_000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    stop() {
      failPending(new Error('MCP stopped'));
      rl.close();
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      return closed;
    },
  };
}

const SMOKE_FIGURE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function seedMineruCache(dataDir, paper) {
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cachePaths = buildMineruCachePaths(cacheRoot, {
    workspaceId: `native-library:${paper.id}`,
    itemKey: paper.id,
    title: paper.title,
  });
  const imagesDir = path.join(cachePaths.directory, 'images');
  await fs.mkdir(imagesDir, { recursive: true });
  const png = Buffer.from(SMOKE_FIGURE_PNG, 'base64');
  await fs.writeFile(path.join(imagesDir, 'smoke-figure.png'), png);
  await fs.writeFile(cachePaths.contentListJsonPath, JSON.stringify([
    { type: 'text', page_idx: 0, text: 'Smoke content' },
    { type: 'image', page_idx: 0, img_path: 'images/smoke-figure.png', image_caption: ['Figure 1. Smoke figure'] },
  ]), 'utf8');
  return cachePaths.directory;
}

async function main() {
  if (!installerPath && !appDirArg) throw new Error('pass --installer <path-to-nsis-exe> or --app-dir <extracted-payload>');
  await fs.mkdir(OUT_DIR, { recursive: true });
  let workRoot;
  let installDir;
  let exe;
  if (appDirArg) {
    workRoot = await makeAuditDir('pq-installer-payload-');
    installDir = appDirArg;
    exe = path.join(installDir, 'PaperQuay.exe');
    await fs.access(exe);
    record('安装包 payload 解包布局', 'pass', { installDir, installerPath });
  } else {
    ({ workRoot, installDir, exe } = await install(installerPath));
    record('NSIS 静默安装', 'pass', { installDir, installerPath });
  }

  const userDataDir = path.join(workRoot, 'userdata');
  const restoredUserDataDir = path.join(workRoot, 'restored-userdata');
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const fixtureDir = path.join(workRoot, 'fixtures');
  const { simplePath, chinesePath } = await writePdfFixtures(fixtureDir);
  await fs.mkdir(dataDir, { recursive: true });
  const simpleInData = path.join(dataDir, 'audit-simple.pdf');
  const chineseInData = path.join(dataDir, 'audit-chinese-cid.pdf');
  await fs.copyFile(simplePath, simpleInData);
  await fs.copyFile(chinesePath, chineseInData);

  // 备份导出目标与笔记 Vault 必须在数据/源目录之外；模拟用户此前通过目录对话框授权过它们。
  const backupDir = path.join(workRoot, 'backups');
  const vaultDir = path.join(workRoot, 'vault');
  await fs.mkdir(backupDir, { recursive: true });
  await fs.mkdir(vaultDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, '.paperquay-approved-roots.json'), JSON.stringify({
    version: 1,
    readRoots: [backupDir, vaultDir],
    writeRoots: [backupDir, vaultDir],
  }), 'utf8');

  const antiOcclusionArgs = [
    '--no-sandbox',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
  ];

  app = await launchPaperQuay({
    projectRoot,
    electronBinaryPath: exe,
    appPath: null,
    userDataDir,
    port: 9666,
    // 本机管理员/远程会话下 Chromium OS 沙箱在 app ready 前崩溃
    // (0x80000003)；webPreferences.sandbox 仍限制 preload 的 Node 访问。
    // 同时传递 Windows 抗遮挡参数，避免后台窗口暂停 rAF/PDF.js 渲染与截图超时。
    extraArgs: antiOcclusionArgs,
  });

  try {
    await step('启动与 preload 桥', async () => {
      await app.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`);
      const ua = await app.evaluate(`navigator.userAgent`);
      assert(/Electron/.test(ua), `unexpected user agent: ${ua}`);
      return { ua, title: await app.evaluate(`document.title`) };
    });

    const simpleImport = await step('导入 PDF', async () => {
      const imported = await invoke('library_import_pdfs', {
        request: { paths: [simpleInData], importMode: 'copy' },
      });
      const entry = imported.find((item) => item.status === 'imported');
      assert(entry?.paper?.id, `import failed: ${JSON.stringify(imported)}`);
      await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id]'))`, { timeoutMs: 60_000 });
      return { paperId: entry.paper.id, title: entry.paper.title };
    });

    await step('打开论文与 PDF 渲染', async () => {
      await openPaper(simpleImport.paperId);
      const ink = await canvasInkRatio();
      assert(ink && ink.ratio > 0.002, `blank PDF canvas: ${JSON.stringify(ink)}`);
      await app.screenshot(path.join(OUT_DIR, 'reader-en.png'));
      return ink;
    });

    const chineseImport = await step('中文 CID PDF 导入与渲染', async () => {
      const imported = await invoke('library_import_pdfs', {
        request: { paths: [chineseInData], importMode: 'copy' },
      });
      const entry = imported.find((item) => item.status === 'imported');
      assert(entry?.paper?.id, `import failed: ${JSON.stringify(imported)}`);
      // 直接走 IPC 导入不会触发 UI 的列表刷新事件；重载渲染层后按数据库重新查询。
      await app.reload();
      await waitForWorkspace('文库');
      await app.waitFor(
        `Boolean(document.querySelector('[data-paper-row-id=${JSON.stringify(entry.paper.id)}]'))`,
        { timeoutMs: 60_000 },
      );
      await openPaper(entry.paper.id);
      const ink = await canvasInkRatio();
      assert(ink && ink.ratio > 0.002, `blank Chinese PDF canvas: ${JSON.stringify(ink)}`);
      await app.screenshot(path.join(OUT_DIR, 'reader-chinese-cid.png'));
      return { paperId: entry.paper.id, title: entry.paper.title, ink };
    });

    await step('笔记创建与读取', async () => {
      await waitForWorkspace('笔记');
      const created = await invoke('notes_create', {
        request: {
          paperId: 'global-notes',
          type: 'standalone',
          pageKind: 'concept',
          title: 'Smoke note',
          content: 'Installed build smoke note.',
          contentText: 'Installed build smoke note.',
        },
      });
      const listed = await invoke('notes_list', { request: { limit: 20, offset: 0 } });
      const notes = Array.isArray(listed) ? listed : listed?.notes ?? [];
      assert(notes.some((item) => item.id === created.id), 'created note not listed');
      await app.screenshot(path.join(OUT_DIR, 'notes.png'));
      return { noteId: created.id };
    });

    const selectPathViaDialog = async (command, filePath) => {
      assert(filePath, `${command}: target path is missing`);
      console.log(`[smoke] dialog ${command}`);
      const [selected] = await Promise.all([
        invoke(command, {}),
        fillNativeWindowsDialog({ processId: app.child.pid, filePath, scriptDir: workRoot }),
      ]);
      return selected;
    };

    await step('Vault 同步', async () => {
      await invoke('notes_vault_update_settings', { settings: { dir: vaultDir, autoSync: false } });
      const sync = await invoke('notes_vault_sync_now', { options: { background: false } });
      const files = await fs.readdir(vaultDir, { recursive: true });
      assert(files.some((name) => String(name).endsWith('.md')), `no markdown written: ${JSON.stringify(sync)}`);
      return { vaultDir, files: files.length };
    });

    await step('RetainPDF 状态', async () => {
      const status = await invoke('retainpdf_get_status', {});
      return { installed: status.installed, running: status.running, jobs: status.jobs?.length ?? 0 };
    });

    const ageFilesForStableBackup = async (rootDir) => {
      const past = new Date(Date.now() - 15_000);
      const walk = async (dir) => {
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            await fs.utimes(full, past, past).catch(() => {});
          }
        }
      };
      await walk(rootDir);
    };

    await step('打开与关闭设置', async () => {
      await waitForWorkspace('设置');
      await app.waitFor('Boolean(document.getElementById("pq-preferences-title"))');
      await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await app.waitFor('!document.getElementById("pq-preferences-title")');
    });

    const exportResult = await step('备份导出', async () => {
      await seedMineruCache(dataDir, { id: chineseImport.paperId, title: chineseImport.title });
      // backupSources.cjs skips files with mtime < 10s as FILE_UNSTABLE_AT_EXPORT; age freshly created
      // smoke fixtures past the 10s quiescence window so PDFs & vault files are included in the archive.
      await ageFilesForStableBackup(dataDir);
      await ageFilesForStableBackup(vaultDir);
      const destinationPath = path.join(backupDir, 'smoke-backup.pqbackup');
      const estimate = await invoke('backup_export_estimate', { options: {} });
      const selectedDestination = await selectPathViaDialog('backup_select_destination', destinationPath);
      assert(selectedDestination, 'select_destination returned null');
      const exported = await invoke('backup_export_start', {
        destinationPath: selectedDestination,
        password: PASSWORD,
        options: { verifyAfterExport: true, includeMineruText: true, includeMineruImages: true },
        rendererState: {},
      });
      const stat = await fs.stat(selectedDestination);
      assert(stat.size > 0, 'backup package is empty');
      return { destinationPath: selectedDestination, bytes: stat.size, estimateEntries: estimate?.entries ?? null, exported };
    });

    await step('备份导入检查（拒绝未授权包路径）', async () => {
      assert(exportResult?.destinationPath, 'backup export did not produce a package path');
      let rejected = false;
      let message = '';
      try {
        await invoke('backup_import_inspect', { packagePath: exportResult.destinationPath, password: PASSWORD });
      } catch (error) {
        message = String(error);
        rejected = /UNAUTHORIZED_PACKAGE|selected through|文件对话框选择备份包/i.test(message);
      }
      assert(rejected, `unauthorized package path should be rejected: ${message}`);
      return { rejected, message };
    });

    const importSelection = await step('备份导入（原生对话框授权）', async () => {
      assert(exportResult?.destinationPath, 'backup export did not produce a package path');
      const selected = await selectPathViaDialog('backup_select_package', exportResult.destinationPath);
      assert(selected, 'select_package returned null');
      const inspected = await invoke('backup_import_inspect', { packagePath: selected, password: PASSWORD });
      assert(inspected?.manifest || inspected?.summary || inspected?.ok !== false, `inspect failed: ${JSON.stringify(inspected)}`);
      return { selected, inspectedKeys: Object.keys(inspected ?? {}) };
    });

    await step('备份导入（恢复到临时目录）', async () => {
      assert(importSelection?.selected, 'backup package was not authorized through the dialog');
      await app.stop();
      app = await launchPaperQuay({
        projectRoot,
        electronBinaryPath: exe,
        appPath: null,
        userDataDir: restoredUserDataDir,
        port: 9667,
        extraArgs: antiOcclusionArgs,
      });
      await app.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`);

      const restoreLibrary = path.join(workRoot, 'restore-library');
      const restoreVault = path.join(workRoot, 'restore-vault');
      await fs.mkdir(restoreLibrary, { recursive: true });
      await fs.mkdir(restoreVault, { recursive: true });

      // New Electron session has a fresh in-memory authorizedPackages set; re-authorize the package via dialog.
      const selectedPackage = await selectPathViaDialog('backup_select_package', importSelection.selected);
      assert(selectedPackage, 'select_package returned null after restart');

      const selectedLibrary = await selectPathViaDialog('backup_select_library_dir', restoreLibrary);
      assert(selectedLibrary, 'select_library_dir returned null');

      const selectedVault = await selectPathViaDialog('backup_select_vault_dir', restoreVault);
      assert(selectedVault, 'select_vault_dir returned null');

      const stage = await invoke('backup_import_stage', {
        packagePath: selectedPackage,
        password: PASSWORD,
        targets: { libraryStorageDir: selectedLibrary, notesVaultDir: selectedVault },
        currentRendererState: {},
      });
      assert(stage?.ok !== false && stage?.restartRequired, `backup_import_stage failed: ${JSON.stringify(stage)}`);

      // backup_import_stage stages into .pq-import-* and triggers auto-relaunch (--paperquay-restore-resume)
      // after ~500ms; wait for pending.json to be consumed and targets populated before checking files.
      const pendingPath = path.join(restoredUserDataDir, 'PaperQuay-restore', 'pending.json');
      const deadline = Date.now() + 30_000;
      let restoredLibraryFiles = [];
      let restoredVaultFiles = [];
      while (Date.now() < deadline) {
        const pendingExists = await fs.access(pendingPath).then(() => true).catch(() => false);
        restoredLibraryFiles = await fs.readdir(restoreLibrary, { recursive: true }).catch(() => []);
        restoredVaultFiles = await fs.readdir(restoreVault, { recursive: true }).catch(() => []);
        if (!pendingExists && restoredLibraryFiles.length && restoredVaultFiles.length) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      assert(!(await fs.stat(pendingPath).catch(() => null)) && restoredLibraryFiles.some((f) => /\.pdf$/i.test(f)) && restoredVaultFiles.some((f) => f.endsWith('.md')),
        `restore targets are empty after restart apply: ${JSON.stringify(stage)}`);
      return {
        stage: { restartRequired: Boolean(stage?.restartRequired), keys: Object.keys(stage ?? {}) },
        restoredLibraryFiles: restoredLibraryFiles.length,
        restoredVaultFiles: restoredVaultFiles.length,
      };
    });
    await step('重新打开已恢复的 PDF 并退出', async () => {
      await app.stop();
      killIsolatedAppProcesses(restoredUserDataDir);
      app = await launchPaperQuay({
        projectRoot, electronBinaryPath: exe, appPath: null, userDataDir: restoredUserDataDir,
        port: 9668, extraArgs: antiOcclusionArgs,
      });
      await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id=${JSON.stringify(chineseImport.paperId)}]'))`);
      await openPaper(chineseImport.paperId);
      const ink = await canvasInkRatio();
      assert(ink?.ratio > 0.002, 'restored Chinese PDF must render text');
      await app.evaluate(`setTimeout(() => document.querySelector('button[aria-label="关闭窗口"], button[aria-label="Close window"]').click(), 0); true`);
      const deadline = Date.now() + 15_000;
      while (!app.exited && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert(app.exited?.code === 0, 'closing the application window must exit successfully');
      return ink;
    });

    await step('从恢复的 MinerU 缓存读取图像', async () => {
      const serverEntry = path.join(installDir, 'resources', 'paperquay-mcp', 'server.cjs');
      await fs.access(serverEntry);
      const mcp = createMcpClient(exe, serverEntry, path.join(restoredUserDataDir, 'PaperQuay'));
      try {
        await mcp.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'paperquay-smoke', version: '1.0.0' },
        });
        mcp.notify('notifications/initialized');
        const tools = await mcp.request('tools/list');
        assert(
          tools.tools?.length === EXPECTED_MCP_TOOL_COUNT,
          `expected ${EXPECTED_MCP_TOOL_COUNT} tools, got ${tools.tools?.length}`,
        );
        const figure = await mcp.request('tools/call', {
          name: 'read_paper_figure',
          arguments: { paperId: chineseImport.paperId, blockId: 'page-1-block-2' },
        });
        const image = figure?.content?.find((item) => item.type === 'image');
        assert(!figure.isError && image?.mimeType === 'image/png' && image.data === SMOKE_FIGURE_PNG,
          'restored figure must match the PNG included in the backup');
        return { tools: tools.tools.length, imageBytes: Buffer.from(image.data, 'base64').length };
      } finally {
        await mcp.stop();
      }
    });

  } finally {
    if (app) await app.stop().catch(() => {});
    // Also clean up any detached --paperquay-restore-resume relaunch bound to this isolated userDataDir.
    await new Promise((resolve) => setTimeout(resolve, 800));
    killIsolatedAppProcesses(userDataDir);
    killIsolatedAppProcesses(restoredUserDataDir);
    const payloadAsar = path.join(installDir, 'resources', 'app.asar');
    const payloadAsarBytes = await fs.stat(payloadAsar).then((stat) => stat.size).catch(() => null);
    const payloadSha256 = payloadAsarBytes ? await hashFile(payloadAsar).catch(() => null) : null;
    const installerSha256 = installerPath ? await hashFile(installerPath).catch(() => null) : null;
    const replacements = [
      [workRoot, '<temp>'],
      [workRoot.replace(/\\/g, '/'), '<temp>'],
      [installerPath, '<installer>'],
      [installerPath?.replace(/\\/g, '/'), '<installer>'],
      [projectRoot, '<repo>'],
      [projectRoot.replace(/\\/g, '/'), '<repo>'],
      [os.tmpdir(), '<temp>'],
      [os.tmpdir().replace(/\\/g, '/'), '<temp>'],
    ];
    const summary = {
      generatedAt: new Date().toISOString(),
      installer: installerPath ? {
        name: path.basename(installerPath),
        sha256: installerSha256,
        bytes: await fs.stat(installerPath).then((stat) => stat.size).catch(() => null),
      } : null,
      payload: {
        appAsarSha256: payloadSha256,
        appAsarBytes: payloadAsarBytes,
      },
      workRoot: '<temp>',
      password: '***',
      results: sanitizeValue(results, replacements),
      pass: results.filter((item) => item.status === 'pass').length,
      fail: results.filter((item) => item.status === 'fail').length,
      appLogs: sanitizeValue(app ? { stdout: app.stdout, stderr: app.stderr, exceptions: app.exceptions } : null, replacements),
    };
    await fs.writeFile(path.join(OUT_DIR, 'smoke-results.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    await fs.writeFile(path.join(OUT_DIR, 'smoke-summary.md'), [
      '# Installer smoke',
      '',
      `- installer: ${summary.installer ? `${summary.installer.name} (sha256 ${summary.installer.sha256 ?? 'unavailable'})` : '<payload>'}`,
      `- payload app.asar: sha256 ${summary.payload.appAsarSha256 ?? 'unavailable'}`,
      `- pass: ${summary.pass}, fail: ${summary.fail}`,
      '',
      ...summary.results.map((item) => `- ${item.status === 'pass' ? 'PASS' : 'FAIL'} ${item.name}${item.error ? ` — ${item.error.split('\n')[0]}` : ''}`),
      '',
    ].join('\n'), 'utf8');
    console.log(`[smoke] results: ${path.join(OUT_DIR, 'smoke-results.json')}`);
    console.log(`[smoke] pass=${summary.pass} fail=${summary.fail}`);
    if (summary.fail > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
