#!/usr/bin/env node
/**
 * PaperQuay 桌面端隔离实机验收驱动（Node 24 内置 fetch / WebSocket，零外部依赖）。
 *
 * 子命令：
 *   launch  --run-id <id> [--port <port>] [--evidence-dir <dir>]
 *   doctor  --run-id <id>
 *   drive   --run-id <id> --journey <library-naming|reader-compare|sidebar-qa|notes-vault|knowledge-graph|block-viewer|retainpdf-stub|notes-anchor-mcp|smoke-all> [--evidence-dir <dir>]
 *   cleanup --run-id <id>
 *   e2e     --journey <library-naming|reader-compare|sidebar-qa|notes-vault|knowledge-graph|block-viewer|retainpdf-stub|notes-anchor-mcp|smoke-all> [--run-id <id>] [--port <port>] [--evidence-dir <dir>]
 */
/* global WebSocket, fetch, console, process, Buffer, setTimeout */
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electronBinary } from '../../../../tests/support/electronCdp.mjs';
import { writePdfFixtures } from '../../../../tests/support/pdfFixtures.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '../../../..');
const TMP_WORK_ROOT = path.join(PROJECT_ROOT, '.tmp-work');
const DEFAULT_PORT = 9333;
const VALID_JOURNEYS = ['library-naming', 'reader-compare', 'sidebar-qa', 'notes-vault', 'knowledge-graph', 'block-viewer', 'retainpdf-stub', 'notes-anchor-mcp', 'smoke-all'];
const AUDIT_ARGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--disable-crash-reporter',
  '--disable-breakpad',
];

function printHelp() {
  console.log(`PaperQuay desktop verification driver

Usage:
  node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs <command> [options]

Commands:
  launch   Start an isolated PaperQuay Electron instance and persist session metadata.
           Options:
             --run-id <id>         Required run identifier (alphanumeric, ., _, -).
             --port <port>         CDP remote debugging port (default: ${DEFAULT_PORT}).
             --evidence-dir <dir>  Output directory for screenshots & logs
                                   (default: .tmp-work/verify-evidence/<runId>).

  doctor   Read-only health and isolation check against an active runId.
           Options:
             --run-id <id>         Required run identifier.

  drive    Drive one or all supported user journeys over CDP and capture evidence.
           Options:
             --run-id <id>         Required run identifier.
             --journey <name>      One of: ${VALID_JOURNEYS.join(', ')}.
             --evidence-dir <dir>  Optional override for evidence directory.

  cleanup  Stop only the PID tree / isolated userDataDir processes for runId,
           remove .tmp-work/verify-<runId>/, and preserve evidenceDir.
           Options:
             --run-id <id>         Required run identifier.

  e2e      Run launch -> doctor -> drive -> cleanup (always cleans up in finally)
           and verify that evidence files survive cleanup.
           Options:
             --journey <name>      One of: ${VALID_JOURNEYS.join(', ')}.
             --run-id <id>         Optional run identifier (auto-generated if omitted).
             --port <port>         CDP remote debugging port (default: ${DEFAULT_PORT}).
             --evidence-dir <dir>  Optional override for evidence directory.

  --help   Show this help message.
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    return { command: 'help', options: {} };
  }
  const command = args[0];
  const options = {};
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      options[key] = token.slice(eqIndex + 1);
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      options[key] = true;
    } else {
      options[key] = next;
      i += 1;
    }
  }
  return { command, options };
}

function validateRunId(raw) {
  const runId = String(raw ?? '').trim();
  if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId) || runId === '.' || runId === '..') {
    throw new Error(`Invalid --run-id "${raw}": use only [A-Za-z0-9._-]`);
  }
  return runId;
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid --port "${raw}": expected integer 1024-65535`);
  }
  return port;
}

function resolveRunPaths(runId, customEvidenceDir) {
  const runDir = path.join(TMP_WORK_ROOT, `verify-${runId}`);
  const userDataDir = path.join(runDir, 'user-data');
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const fixturesDir = path.join(dataDir, 'verify-fixtures');
  const sessionPath = path.join(runDir, 'session.json');
  const stdoutLog = path.join(runDir, 'electron.stdout.log');
  const stderrLog = path.join(runDir, 'electron.stderr.log');
  const evidenceDir = customEvidenceDir
    ? path.resolve(PROJECT_ROOT, String(customEvidenceDir))
    : path.join(TMP_WORK_ROOT, 'verify-evidence', runId);
  return {
    runDir,
    userDataDir,
    dataDir,
    fixturesDir,
    sessionPath,
    stdoutLog,
    stderrLog,
    evidenceDir,
  };
}

function isPathInside(childPath, parentPath) {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  const normChild = process.platform === 'win32' ? child.toLowerCase() : child;
  const normParent = process.platform === 'win32' ? parent.toLowerCase() : parent;
  return normChild === normParent || normChild.startsWith(`${normParent}${path.sep}`);
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    return false;
  }
}

async function waitForDebugTarget(port, timeoutMs = 90_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find((target) => target.type === 'page' && /index\.html/.test(target.url));
        if (page?.webSocketDebuggerUrl) return page;
      }
    } catch {
      // CDP endpoint not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for PaperQuay CDP target on port ${port}`);
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.consoleLines = [];
    this.exceptions = [];
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.message} (${pending.method})`));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params);
      }
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
    return () => this.listeners.get(method)?.delete(listener);
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Runtime.evaluate failed');
    }
    return result.result?.value;
  }

  async waitFor(expression, { timeoutMs = 30_000, intervalMs = 120, label = '' } = {}) {
    const startedAt = Date.now();
    let lastValue;
    let lastError = null;
    while (Date.now() - startedAt < timeoutMs) {
      try {
        lastValue = await this.evaluate(expression);
        lastError = null;
        if (lastValue) return lastValue;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    const desc = label || expression.slice(0, 140);
    throw new Error(`Timed out waiting for [${desc}]: last=${JSON.stringify(lastValue)} err=${lastError ?? 'none'}`);
  }

  async reload() {
    const loaded = new Promise((resolve) => {
      const off = this.on('Page.loadEventFired', () => {
        off();
        resolve();
      });
    });
    await this.send('Page.reload', { ignoreCache: true });
    await loaded;
    await this.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`, {
      timeoutMs: 60_000,
      label: 'page reload ready',
    });
  }

  async screenshot(filePath) {
    const result = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.from(result.data, 'base64'));
    return filePath;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function connectCdp(port, timeoutMs = 30_000) {
  const target = await waitForDebugTarget(port, timeoutMs);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error(`CDP WebSocket failed on port ${port}`)), { once: true });
  });
  const client = new CdpClient(ws);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  client.on('Runtime.consoleAPICalled', (params) => {
    const text = (params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
    client.consoleLines.push({ type: params.type, text, at: Date.now() });
  });
  client.on('Runtime.exceptionThrown', (params) => {
    client.exceptions.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'unknown exception');
  });
  return { client, target };
}

/** 渲染层可见性过滤：排除 [hidden] 祖先、display:none、visibility:hidden、零尺寸，兼容 fixed 浮层。 */
const VISIBILITY_HELPER_JS = `
const __pqIsVisible = (el) => {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return el.offsetParent !== null || style.position === 'fixed';
};
`;

async function clickVisibleSelector(client, selector, { description = selector, timeoutMs = 15_000 } = {}) {
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll(${JSON.stringify(selector)})].some((el) => __pqIsVisible(el) && !el.disabled);
  })()`, { timeoutMs, label: `visible clickable ${description}` });

  const ok = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => __pqIsVisible(node) && !node.disabled);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`Failed to click visible selector: ${description}`);
}

async function clickVisibleButtonByText(client, textSnippet, { selector = 'button,[role="button"],[role="menuitem"],[role="option"]', timeoutMs = 15_000 } = {}) {
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll(${JSON.stringify(selector)})].some((el) => __pqIsVisible(el) && !el.disabled && (el.textContent || '').includes(${JSON.stringify(textSnippet)}));
  })()`, { timeoutMs, label: `visible button text "${textSnippet}"` });

  const clickedText = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => __pqIsVisible(node) && !node.disabled && (node.textContent || '').includes(${JSON.stringify(textSnippet)}));
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
    return (el.textContent || '').trim();
  })()`);
  if (!clickedText) throw new Error(`Failed to click button containing "${textSnippet}"`);
  return clickedText;
}

async function setControlledInputValue(client, selector, value, { description = selector, timeoutMs = 15_000 } = {}) {
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll(${JSON.stringify(selector)})].some(__pqIsVisible);
  })()`, { timeoutMs, label: `visible input ${description}` });

  const applied = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(__pqIsVisible);
    if (!el) return false;
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (!setter) return false;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === ${JSON.stringify(value)};
  })()`);
  if (!applied) throw new Error(`Failed to set controlled value on ${description}`);
}

async function createActionLogger(evidenceDir, runId) {
  await fs.mkdir(evidenceDir, { recursive: true });
  const logPath = path.join(evidenceDir, 'actions.jsonl');
  const entries = [];
  return {
    logPath,
    entries,
    async record(entry) {
      const full = {
        timestamp: new Date().toISOString(),
        runId,
        ...entry,
      };
      entries.push(full);
      await fs.appendFile(logPath, `${JSON.stringify(full)}\n`, 'utf8');
      return full;
    },
  };
}

async function readSession(runId) {
  const { sessionPath } = resolveRunPaths(runId);
  const raw = await fs.readFile(sessionPath, 'utf8').catch(() => null);
  if (!raw) {
    throw new Error(`Session file not found for run-id "${runId}" (${sessionPath}). Run "launch" first.`);
  }
  return JSON.parse(raw);
}

async function cmdLaunch(options) {
  const runId = validateRunId(options['run-id']);
  const port = parsePort(options.port);
  const paths = resolveRunPaths(runId, options['evidence-dir']);

  if (isPathInside(paths.evidenceDir, paths.runDir)) {
    throw new Error(`--evidence-dir (${paths.evidenceDir}) must not be inside temporary runDir (${paths.runDir}) so cleanup never removes proof artifacts.`);
  }

  const distHtml = path.join(PROJECT_ROOT, 'dist', 'index.html');
  const preloadBundle = path.join(PROJECT_ROOT, 'electron', 'preload.bundle.cjs');
  const binary = electronBinary(PROJECT_ROOT);
  for (const requiredFile of [distHtml, preloadBundle, binary]) {
    if (!(await fileExists(requiredFile))) {
      throw new Error(`Missing build/runtime prerequisite: ${requiredFile}. Run "npm run build" before launching verification.`);
    }
  }

  if (await fileExists(paths.sessionPath)) {
    const existing = JSON.parse(await fs.readFile(paths.sessionPath, 'utf8'));
    if (isPidAlive(existing.pid)) {
      throw new Error(`Run "${runId}" is already active (PID ${existing.pid}, port ${existing.port}). Run cleanup first or use a new --run-id.`);
    }
  }

  await fs.mkdir(paths.userDataDir, { recursive: true });
  await fs.mkdir(paths.evidenceDir, { recursive: true });
  const fixtures = await writePdfFixtures(paths.fixturesDir);

  const env = {
    ...process.env,
    APPDATA: paths.userDataDir,
    LOCALAPPDATA: paths.userDataDir,
    RETAINPDF_API_BASE: '',
    RETAINPDF_USER_DATA_DIR: paths.userDataDir,
    RETAINPDF_RUNTIME_PORTS_FILE: path.join(paths.userDataDir, 'stub-ports.json'),
    RETAINPDF_DESKTOP_CONFIG_FILE: path.join(paths.userDataDir, 'stub-config.json'),
    PAPERQUAY_PERF: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${paths.userDataDir}`,
    ...AUDIT_ARGS,
    PROJECT_ROOT,
  ];

  const outFd = fsSync.openSync(paths.stdoutLog, 'a');
  const errFd = fsSync.openSync(paths.stderrLog, 'a');
  let child;
  try {
    child = spawn(binary, args, {
      cwd: PROJECT_ROOT,
      env,
      detached: true,
      stdio: ['ignore', outFd, errFd],
      windowsHide: false,
    });
    child.unref();
  } finally {
    fsSync.closeSync(outFd);
    fsSync.closeSync(errFd);
  }

  if (!child.pid) {
    throw new Error('Failed to spawn PaperQuay Electron process (missing PID).');
  }

  let client;
  try {
    const attached = await connectCdp(port, 90_000);
    client = attached.client;
    await client.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`, {
      timeoutMs: 60_000,
      label: 'window.paperquay ready',
    });
    const appPaths = await client.evaluate(`window.paperquay.invoke('get_app_default_paths')`);
    const actualDataDir = appPaths?.executableDir ?? '';
    if (!actualDataDir || !isPathInside(actualDataDir, paths.userDataDir)) {
      throw new Error(`Isolation check failed: actual dataDir (${actualDataDir}) is outside isolated userDataDir (${paths.userDataDir}).`);
    }
    const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PaperQuay') : null;
    if (appDataDir && isPathInside(actualDataDir, appDataDir)) {
      throw new Error(`Refusing to continue: dataDir points inside real %APPDATA%\\PaperQuay (${actualDataDir}).`);
    }

    const session = {
      runId,
      pid: child.pid,
      port,
      projectRoot: PROJECT_ROOT,
      runDir: paths.runDir,
      userDataDir: paths.userDataDir,
      dataDir: paths.dataDir,
      actualDataDir,
      evidenceDir: paths.evidenceDir,
      fixtures,
      stdoutLog: paths.stdoutLog,
      stderrLog: paths.stderrLog,
      startedAt: new Date().toISOString(),
    };
    await fs.writeFile(paths.sessionPath, `${JSON.stringify(session, null, 2)}\n`, 'utf8');
    return session;
  } catch (error) {
    await terminatePidTree(child.pid).catch(() => {});
    throw error;
  } finally {
    client?.close();
  }
}

async function cmdDoctor(options) {
  const runId = validateRunId(options['run-id']);
  const session = await readSession(runId);
  const pidAlive = isPidAlive(session.pid);
  if (!pidAlive) {
    throw new Error(`Doctor failed: PID ${session.pid} for run "${runId}" is not running.`);
  }

  const { client, target } = await connectCdp(session.port, 15_000);
  try {
    const [title, hasBridge, appPaths, updateStatus, paperCount, notes] = await Promise.all([
      client.evaluate(`document.title`),
      client.evaluate(`Boolean(window.paperquay && typeof window.paperquay.invoke === 'function')`),
      client.evaluate(`window.paperquay.invoke('get_app_default_paths')`),
      client.evaluate(`window.paperquay.invoke('app_update_get_status')`).catch(() => null),
      client.evaluate(`window.paperquay.invoke('library_count_papers', { request: {} })`).catch(() => null),
      client.evaluate(`window.paperquay.invoke('notes_list', { request: { limit: 5 } })`).catch(() => null),
    ]);

    const pkg = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    const actualDataDir = appPaths?.executableDir ?? '';
    const isolated = Boolean(actualDataDir && isPathInside(actualDataDir, session.userDataDir));
    const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PaperQuay') : null;
    const touchesAppData = Boolean(appDataDir && actualDataDir && isPathInside(actualDataDir, appDataDir));

    const checks = {
      pidAlive,
      cdpConnected: Boolean(target?.webSocketDebuggerUrl),
      titleMatches: title === 'PaperQuay',
      bridgeReady: hasBridge === true,
      isolatedDataDir: isolated && !touchesAppData,
    };
    const healthy = Object.values(checks).every(Boolean);

    const report = {
      ok: healthy,
      runId,
      pid: session.pid,
      port: session.port,
      title,
      version: updateStatus?.currentVersion || pkg.version,
      actualDataDir,
      userDataDir: session.userDataDir,
      evidenceDir: session.evidenceDir,
      paperCount,
      notesSampleCount: Array.isArray(notes) ? notes.length : null,
      checks,
    };
    if (!healthy) {
      throw new Error(`Doctor checks failed: ${JSON.stringify(report)}`);
    }
    return report;
  } finally {
    client.close();
  }
}

async function ensureFixturePaperImported(client, session, logger, journey) {
  let papers = await client.evaluate(`window.paperquay.invoke('library_list_papers', { request: { limit: 20 } })`);
  if (!Array.isArray(papers) || papers.length === 0) {
    const imported = await client.evaluate(`window.paperquay.invoke('library_import_pdfs', {
      request: { paths: [${JSON.stringify(session.fixtures.simplePath)}], importMode: 'copy' },
    })`);
    const ok = Array.isArray(imported) && imported.some((item) => item.status === 'imported' || item.status === 'duplicate');
    if (!ok) {
      throw new Error(`Fixture import failed: ${JSON.stringify(imported)}`);
    }
    await logger.record({
      journey,
      step: 'seed-import-fixture',
      entryPoint: 'IPC library_import_pdfs (native showOpenDialog bypass for fixture seeding)',
      status: 'passed',
      detail: { sourcePath: session.fixtures.simplePath, importedCount: imported.length },
    });
    papers = await client.evaluate(`window.paperquay.invoke('library_list_papers', { request: { limit: 20 } })`);
    // 刷新页面确保文库列表立即呈现新导入的夹具文献。
    await client.reload();
  }
  if (!Array.isArray(papers) || papers.length === 0) {
    throw new Error('No paper available in isolated library after fixture seeding.');
  }
  return papers[0];
}

async function switchWorkspace(client, ariaLabel) {
  await clickVisibleSelector(client, `button[aria-label=${JSON.stringify(ariaLabel)}]`, {
    description: `workspace nav "${ariaLabel}"`,
  });
}

async function driveLibraryNaming(client, session, logger, evidenceDir) {
  const journey = 'library-naming';
  const normalizeDialog = '[role="dialog"][aria-labelledby="pdf-filename-normalize-title"]';
  await switchWorkspace(client, '文库');
  const seeded = await ensureFixturePaperImported(client, session, logger, journey);
  const paperId = seeded.id;

  // 默认 autoRenameFiles=true 在首次导入时可能已合规，先更新真实元数据以触发确定性可改名计划。
  const beforePaper = await client.evaluate(`window.paperquay.invoke('library_get_paper', { paperId: ${JSON.stringify(paperId)} })`);
  const originalAttachment = (beforePaper?.attachments ?? []).find((a) => a.kind !== 'translated-pdf') ?? beforePaper?.attachments?.[0];
  if (!originalAttachment?.storedPath) {
    throw new Error(`Paper ${paperId} has no original PDF attachment.`);
  }
  const beforeRenamePath = originalAttachment.storedPath;

  await client.evaluate(`window.paperquay.invoke('library_update_paper', {
    request: {
      paperId: ${JSON.stringify(paperId)},
      title: 'Rotor Aerodynamics Verification Study',
      year: '2026',
      authors: ['Lou Yusen'],
    },
  })`);
  await logger.record({
    journey,
    step: 'update-metadata-for-rename',
    entryPoint: 'IPC library_update_paper',
    status: 'passed',
    detail: { paperId, beforeRenamePath },
  });

  // 触发文库 UI 刷新并选中目标文献行。
  await switchWorkspace(client, '文库');
  await client.reload();
  await switchWorkspace(client, '文库');
  const rowSelector = `[data-paper-row-id=${JSON.stringify(paperId)}]`;
  await clickVisibleSelector(client, rowSelector, {
    description: `paper row ${paperId}`,
    timeoutMs: 20_000,
  });
  const selectedRow = `${rowSelector}[aria-current="true"]`;
  const layout = await client.waitFor(
    `document.querySelector(${JSON.stringify(selectedRow)})?.closest('[data-library-details-mode]')?.dataset.libraryDetailsMode`,
    { timeoutMs: 15_000, label: 'selected paper in library layout' },
  );
  if (layout === 'drawer') {
    const drawerButton = 'button[data-library-open-details-drawer]';
    const expanded = await client.waitFor(
      `document.querySelector(${JSON.stringify(drawerButton)})?.getAttribute('aria-expanded')`,
      { timeoutMs: 15_000, label: 'details drawer control' },
    );
    if (expanded === 'false') await clickVisibleSelector(client, drawerButton, { description: '查看详情' });
  }
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('button[aria-label="更多文献操作"]')].some(__pqIsVisible);
  })()`, { timeoutMs: 15_000, label: 'details pane more menu button' });

  const shotSelected = path.join(evidenceDir, 'library-naming-01-selected.png');
  await client.screenshot(shotSelected);
  await logger.record({
    journey,
    step: 'select-paper',
    entryPoint: `[data-paper-row-id="${paperId}"]`,
    status: 'passed',
    screenshot: shotSelected,
  });

  // 打开「更多文献操作」→「规范化 PDF 文件名…」。
  await clickVisibleSelector(client, 'button[aria-label="更多文献操作"]', {
    description: '更多文献操作',
  });
  await clickVisibleButtonByText(client, '规范化 PDF 文件名', {
    selector: '[role="menu"] [role="menuitem"]',
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const title = document.querySelector('#pdf-filename-normalize-title');
    if (!__pqIsVisible(title)) return false;
    return !document.body.innerText.includes('正在生成文件名预览');
  })()`, { timeoutMs: 20_000, label: 'PdfFilenameNormalizeDialog preview loaded' });

  const shotPreview = path.join(evidenceDir, 'library-naming-02-preview.png');
  await client.screenshot(shotPreview);
  const previewText = await client.evaluate(`(() => {
    const dialog = document.querySelector('#pdf-filename-normalize-title')?.closest('[role="dialog"]');
    return dialog ? dialog.innerText.slice(0, 800) : '';
  })()`);
  await logger.record({
    journey,
    step: 'open-normalize-preview',
    entryPoint: 'button[aria-label="更多文献操作"] -> 规范化 PDF 文件名…',
    status: 'passed',
    detail: { previewExcerpt: previewText.slice(0, 260) },
    screenshot: shotPreview,
  });

  // 执行规范化并断言 [role="status"] 与磁盘/数据库双侧变化。
  const applyLabel = await clickVisibleButtonByText(client, '执行规范化 (', {
    selector: `${normalizeDialog} button`,
  });
  const applyStatusText = await waitForRenameReceipt('规范化完成');

  const afterApplyPaper = await client.evaluate(`window.paperquay.invoke('library_get_paper', { paperId: ${JSON.stringify(paperId)} })`);
  const afterApplyAttachment = (afterApplyPaper?.attachments ?? []).find((a) => a.id === originalAttachment.id);
  const afterRenamePath = afterApplyAttachment?.storedPath ?? '';
  if (!afterRenamePath || afterRenamePath === beforeRenamePath) {
    throw new Error(`Expected PDF storedPath to change after normalize: before=${beforeRenamePath}, after=${afterRenamePath}`);
  }
  const newExistsOnDisk = await fileExists(afterRenamePath);
  const oldGoneOnDisk = !(await fileExists(beforeRenamePath));
  if (!newExistsOnDisk || !oldGoneOnDisk) {
    throw new Error(`Disk rename side-effect mismatch: newExists=${newExistsOnDisk}, oldGone=${oldGoneOnDisk}`);
  }

  const shotApplied = path.join(evidenceDir, 'library-naming-03-applied.png');
  await client.screenshot(shotApplied);
  await logger.record({
    journey,
    step: 'apply-normalize',
    entryPoint: applyLabel,
    status: 'passed',
    detail: {
      statusText: applyStatusText,
      beforeRenamePath,
      afterRenamePath,
      newExistsOnDisk,
      oldGoneOnDisk,
    },
    screenshot: shotApplied,
  });

  // 单篇弹窗只操作本篇。撤销批次从全库文件名整理入口执行。
  const closeNormalize = `${normalizeDialog} button[aria-label="关闭"]`;
  await clickVisibleSelector(client, closeNormalize, { description: '关闭单篇文件名整理' });
  if (layout === 'drawer') {
    await clickVisibleSelector(client, '[data-library-close-details-drawer]', { description: '关闭详情面板' });
  }
  await clickVisibleSelector(client, 'button[aria-label="设置"]');
  await clickVisibleButtonByText(client, '文库与 Zotero', { selector: 'nav[aria-label="设置分区"] button' });
  await clickVisibleButtonByText(client, '预览并整理现有 PDF 文件名');
  const undoLabel = await clickVisibleButtonByText(client, '撤销上次整理（', {
    selector: `${normalizeDialog} button`,
  });
  await clickVisibleButtonByText(client, '撤销整理', {
    selector: '[role="dialog"] button',
  });
  const rollbackStatusText = await waitForRenameReceipt('已撤销');

  const afterRollbackPaper = await client.evaluate(`window.paperquay.invoke('library_get_paper', { paperId: ${JSON.stringify(paperId)} })`);
  const afterRollbackAttachment = (afterRollbackPaper?.attachments ?? []).find((a) => a.id === originalAttachment.id);
  const afterRollbackPath = afterRollbackAttachment?.storedPath ?? '';
  const restoredOnDisk = await fileExists(beforeRenamePath);
  if (afterRollbackPath !== beforeRenamePath || !restoredOnDisk) {
    throw new Error(`Rollback verification failed: expected=${beforeRenamePath}, actual=${afterRollbackPath}, exists=${restoredOnDisk}`);
  }

  const shotRollback = path.join(evidenceDir, 'library-naming-04-rolled-back.png');
  await client.screenshot(shotRollback);
  await logger.record({
    journey,
    step: 'rollback-normalize',
    entryPoint: `${undoLabel} -> 撤销整理`,
    status: 'passed',
    detail: {
      statusText: rollbackStatusText,
      restoredPath: afterRollbackPath,
      restoredOnDisk,
    },
    screenshot: shotRollback,
  });

  await clickVisibleSelector(client, closeNormalize, { description: '关闭全库文件名整理' });
  await clickVisibleButtonByText(client, '关闭', {
    selector: '[aria-labelledby="pq-preferences-title"] header button',
  });
  return { journey, status: 'passed', paperId, beforeRenamePath, afterRenamePath };

  async function waitForRenameReceipt(expectedLabel) {
    try {
      return await client.waitFor(`(() => {
        ${VISIBILITY_HELPER_JS}
        const dialog = document.querySelector(${JSON.stringify(normalizeDialog)});
        if (!__pqIsVisible(dialog)) return null;
        const receipt = [...dialog.querySelectorAll('[role="status"]')].find(node =>
          __pqIsVisible(node) && node.textContent.includes('整理结果') && node.textContent.includes(${JSON.stringify(expectedLabel)})
        );
        return receipt?.textContent.trim();
      })()`, { timeoutMs: 20_000, label: `normalization receipt ${expectedLabel}` });
    } catch (error) {
      const dialogText = await client.evaluate(`document.querySelector(${JSON.stringify(normalizeDialog)})?.innerText`);
      throw new Error(`${error.message}\nNormalization dialog: ${dialogText?.slice(-1500) ?? '(closed)'}`);
    }
  }
}

async function openPaperInReader(client, paperId) {
  await switchWorkspace(client, '文库');
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return Boolean(document.querySelector('[data-paper-row-id=' + ${JSON.stringify(JSON.stringify(paperId))} + ']'));
  })()`, { timeoutMs: 20_000, label: `paper row ${paperId} in library` });

  const opened = await client.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`[data-paper-row-id="${paperId}"]`)});
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
    return true;
  })()`);
  if (!opened) throw new Error(`Failed to double-click paper row ${paperId}`);

  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]')].some(__pqIsVisible);
  })()`, { timeoutMs: 60_000, label: 'reader original PDF page-rendered' });
}

async function driveReaderCompare(client, session, logger, evidenceDir) {
  const journey = 'reader-compare';
  await switchWorkspace(client, '文库');
  const seeded = await ensureFixturePaperImported(client, session, logger, journey);
  const paperId = seeded.id;

  let paper = await client.evaluate(`window.paperquay.invoke('library_get_paper', { paperId: ${JSON.stringify(paperId)} })`);
  const hasTranslated = (paper?.attachments ?? []).some((a) => a.kind === 'translated-pdf' && !a.missing);
  if (!hasTranslated) {
    paper = await client.evaluate(`window.paperquay.invoke('library_add_attachment', {
      request: {
        paperId: ${JSON.stringify(paperId)},
        sourcePath: ${JSON.stringify(session.fixtures.chinesePath)},
        kind: 'translated-pdf',
        language: 'zh-CN',
      },
    })`);
    await logger.record({
      journey,
      step: 'attach-translated-pdf',
      entryPoint: 'IPC library_add_attachment (native file picker bypass for fixture attachment)',
      status: 'passed',
      detail: { paperId, sourcePath: session.fixtures.chinesePath },
    });
    await client.reload();
  }

  await openPaperInReader(client, paperId);
  const shotInitial = path.join(evidenceDir, 'reader-compare-01-reader-open.png');
  await client.screenshot(shotInitial);
  await logger.record({
    journey,
    step: 'open-reader',
    entryPoint: `dblclick [data-paper-row-id="${paperId}"]`,
    status: 'passed',
    screenshot: shotInitial,
  });

  // 确保处于「阅读」阶段，然后切换到「PDF 对照」。
  const compareVisible = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('button[aria-label="PDF 对照"]')].some((b) => __pqIsVisible(b) && !b.disabled);
  })()`);
  if (!compareVisible) {
    await clickVisibleSelector(client, 'button[aria-label="阅读"]', { description: 'reader stage 阅读' });
  }
  await clickVisibleSelector(client, 'button[aria-label="PDF 对照"]', {
    description: 'PDF 对照 mode button',
  });

  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const renderedPanes = [...document.querySelectorAll('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]')].filter(__pqIsVisible);
    const translatedHeader = [...document.querySelectorAll('.pq-translated-pane-header')].find(__pqIsVisible);
    const translatedPage = translatedHeader?.parentElement?.querySelector('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]');
    return renderedPanes.length >= 2 && renderedPanes.includes(translatedPage)
      && Boolean(translatedHeader?.querySelector('[data-testid="translated-pdf-page-indicator"]'));
  })()`, { timeoutMs: 60_000, label: 'dual PDF compare both panes rendered' });

  const shotCompare = path.join(evidenceDir, 'reader-compare-02-compare-rendered.png');
  await client.screenshot(shotCompare);
  await logger.record({
    journey,
    step: 'enter-pdf-compare',
    entryPoint: 'button[aria-label="PDF 对照"]',
    status: 'passed',
    detail: { renderedPanes: 2 },
    screenshot: shotCompare,
  });

  // 校验「滚动同步」开关可切换并恢复。
  const syncButton = '.pq-translated-pane-header button[aria-pressed]';
  const syncPressed = `document.querySelector(${JSON.stringify(syncButton)})?.getAttribute('aria-pressed')`;
  const before = await client.waitFor(syncPressed, { label: 'scroll sync state' });
  if (before !== 'true' && before !== 'false') throw new Error(`Invalid scroll sync state: ${before}`);
  const toggled = before === 'true' ? 'false' : 'true';
  const inToolbar = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return __pqIsVisible(document.querySelector(${JSON.stringify(syncButton)}));
  })()`);
  for (const expected of [toggled, before]) {
    let selector = syncButton;
    if (!inToolbar) {
      await clickVisibleSelector(client, '.pq-translated-pane-header button[aria-haspopup="menu"]');
      selector = `[role="menu"] [role="menuitemcheckbox"][aria-checked="${expected === 'false'}"]`;
    }
    await clickVisibleButtonByText(client, '滚动同步', { selector });
    await client.waitFor(`${syncPressed} === ${JSON.stringify(expected)}`, { label: `scroll sync becomes ${expected}` });
  }

  const shotSync = path.join(evidenceDir, 'reader-compare-03-sync-toggled.png');
  await client.screenshot(shotSync);
  await logger.record({
    journey,
    step: 'toggle-scroll-sync',
    entryPoint: inToolbar ? '滚动同步' : '更多译版工具 -> 滚动同步',
    status: 'passed',
    detail: { before, toggled, restored: before },
    screenshot: shotSync,
  });

  return { journey, status: 'passed', paperId };
}

async function driveSidebarQa(client, session, logger, evidenceDir) {
  const journey = 'sidebar-qa';
  const seeded = await ensureFixturePaperImported(client, session, logger, journey);

  const alreadyInReader = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]')].some(__pqIsVisible);
  })()`);
  if (!alreadyInReader) {
    await openPaperInReader(client, seeded.id);
  }

  // 确保右侧助手栏打开在「问答」面板。
  const composerVisible = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('.pq-chat-composer textarea')].some(__pqIsVisible);
  })()`);
  if (!composerVisible) {
    await clickVisibleSelector(client, 'button[title="问答"], button[title^="问答（"]', {
      description: 'assistant sidebar 问答 tab',
    });
    await client.waitFor(`(() => {
      ${VISIBILITY_HELPER_JS}
      return [...document.querySelectorAll('.pq-chat-composer textarea')].some(__pqIsVisible);
    })()`, { timeoutMs: 20_000, label: 'QA composer textarea visible' });
  }

  const shotOpen = path.join(evidenceDir, 'sidebar-qa-01-panel-open.png');
  await client.screenshot(shotOpen);
  await logger.record({
    journey,
    step: 'open-qa-panel',
    entryPoint: 'button[title="问答"]',
    status: 'passed',
    screenshot: shotOpen,
  });

  // 输入 "/" 呼出 #qa-slash-menu[role="listbox"]。
  await setControlledInputValue(client, '.pq-chat-composer textarea', '/', {
    description: 'QA composer textarea',
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const menu = document.querySelector('#qa-slash-menu[role="listbox"]');
    return __pqIsVisible(menu) && menu.querySelectorAll('[role="option"]').length > 0;
  })()`, { timeoutMs: 15_000, label: '#qa-slash-menu listbox visible' });

  const shotSlash = path.join(evidenceDir, 'sidebar-qa-02-slash-menu.png');
  await client.screenshot(shotSlash);
  await logger.record({
    journey,
    step: 'open-slash-menu',
    entryPoint: '.pq-chat-composer textarea value "/"',
    status: 'passed',
    screenshot: shotSlash,
  });

  // 选择 /xray（optional 空输入可直跑），断言「可直接运行」且发送按钮可用。
  await clickVisibleButtonByText(client, '/xray', {
    selector: '#qa-slash-menu [role="option"]',
  });
  const xrayState = await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const bar = [...document.querySelectorAll('[data-testid="qa-research-status"]')].find(__pqIsVisible);
    const sendBtn = [...document.querySelectorAll('.pq-chat-composer button[data-testid="qa-send"]')].find(__pqIsVisible);
    if (!bar || !sendBtn) return null;
    const text = (bar.textContent || '').trim();
    if (!text.includes('可直接运行')) return null;
    return { statusText: text, sendDisabled: Boolean(sendBtn.disabled) };
  })()`, { timeoutMs: 15_000, label: '/xray ready-to-run status' });
  if (xrayState.sendDisabled !== false) {
    throw new Error(`Expected Send button enabled for optional skill /xray, got disabled=${xrayState.sendDisabled}`);
  }

  const shotXray = path.join(evidenceDir, 'sidebar-qa-03-xray-ready.png');
  await client.screenshot(shotXray);
  await logger.record({
    journey,
    step: 'select-xray-optional',
    entryPoint: '#qa-slash-menu [role="option"] (/xray)',
    status: 'passed',
    detail: xrayState,
    screenshot: shotXray,
  });

  // 切换到 /idea（required），断言「需输入素材」且发送按钮禁用。
  await setControlledInputValue(client, '.pq-chat-composer textarea', '/', {
    description: 'QA composer textarea for /idea',
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return __pqIsVisible(document.querySelector('#qa-slash-menu[role="listbox"]'));
  })()`, { timeoutMs: 15_000, label: '#qa-slash-menu reopen' });
  await clickVisibleButtonByText(client, '/idea', {
    selector: '#qa-slash-menu [role="option"]',
  });
  const ideaState = await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const bar = [...document.querySelectorAll('[data-testid="qa-research-status"]')].find(__pqIsVisible);
    const sendBtn = [...document.querySelectorAll('.pq-chat-composer button[data-testid="qa-send"]')].find(__pqIsVisible);
    if (!bar || !sendBtn) return null;
    const text = (bar.textContent || '').trim();
    if (!text.includes('需输入素材')) return null;
    return { statusText: text, sendDisabled: Boolean(sendBtn.disabled) };
  })()`, { timeoutMs: 15_000, label: '/idea input-required status' });
  if (ideaState.sendDisabled !== true) {
    throw new Error(`Expected Send button disabled for required skill /idea with empty input, got disabled=${ideaState.sendDisabled}`);
  }

  const shotIdea = path.join(evidenceDir, 'sidebar-qa-04-idea-required.png');
  await client.screenshot(shotIdea);
  await logger.record({
    journey,
    step: 'select-idea-required',
    entryPoint: '#qa-slash-menu [role="option"] (/idea)',
    status: 'passed',
    detail: ideaState,
    screenshot: shotIdea,
  });

  // 退出科研模式，恢复干净状态。
  await clickVisibleSelector(client, '[data-testid="qa-research-status"] button[aria-label="退出科研模式"]', {
    description: '退出科研模式',
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return ![...document.querySelectorAll('[data-testid="qa-research-status"]')].some(__pqIsVisible);
  })()`, { timeoutMs: 10_000, label: 'research mode exited' });

  return { journey, status: 'passed', xrayState, ideaState };
}

async function driveNotesVault(client, session, logger, evidenceDir) {
  const journey = 'notes-vault';
  const noteTitle = `Verify Note ${session.runId}`;
  const noteBody = `PaperQuay verification body for ${session.runId}.`;

  await switchWorkspace(client, '笔记');
  await clickVisibleSelector(client, 'button[aria-label="新建笔记"]', {
    description: '新建笔记',
    timeoutMs: 20_000,
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].some(__pqIsVisible);
  })()`, { timeoutMs: 20_000, label: 'NoteEditor ProseMirror visible' });

  await setControlledInputValue(client, 'input[placeholder="未命名笔记"]', noteTitle, {
    description: 'Note title input',
  });

  const bodyEntered = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    const pm = [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].find(__pqIsVisible);
    if (!pm) return false;
    pm.focus();
    const ok = document.execCommand('insertText', false, ${JSON.stringify(noteBody)});
    if (!ok || !(pm.textContent || '').includes(${JSON.stringify(noteBody)})) {
      const p = pm.querySelector('p') || pm;
      p.textContent = ${JSON.stringify(noteBody)};
      pm.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(noteBody)} }));
    }
    return (pm.textContent || '').includes(${JSON.stringify(noteBody)});
  })()`);
  if (!bodyEntered) {
    throw new Error('Failed to enter note body text into ProseMirror editor.');
  }

  // 点击显式保存按钮（若出现）或等待自动落盘。
  const saveButtonVisible = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return [...document.querySelectorAll('button[title="Ctrl / Cmd + S"]')].some((b) => __pqIsVisible(b) && !b.disabled);
  })()`);
  if (saveButtonVisible) {
    await clickVisibleSelector(client, 'button[title="Ctrl / Cmd + S"]', {
      description: 'Save note button',
    });
  }

  const persistedNote = await client.waitFor(`(async () => {
    const list = await window.paperquay.invoke('notes_list', { request: { limit: 100 } });
    if (!Array.isArray(list)) return null;
    const found = list.find((item) => item.title === ${JSON.stringify(noteTitle)});
    if (!found) return null;
    const detail = await window.paperquay.invoke('notes_get', { id: found.id });
    if (!detail || !String(detail.contentText || detail.content || '').includes(${JSON.stringify(noteBody)})) return null;
    return { id: detail.id, title: detail.title, updatedAt: detail.updatedAt };
  })()`, { timeoutMs: 20_000, intervalMs: 250, label: 'note persisted in SQLite' });

  const shotSaved = path.join(evidenceDir, 'notes-vault-01-saved.png');
  await client.screenshot(shotSaved);
  await logger.record({
    journey,
    step: 'create-and-save-note',
    entryPoint: 'button[aria-label="笔记"] -> button[aria-label="新建笔记"]',
    status: 'passed',
    detail: persistedNote,
    screenshot: shotSaved,
  });

  // 重载页面后切回笔记工作区，通过搜索框找到刚保存的笔记并点开，确认跨重载持久化。
  await client.reload();
  await switchWorkspace(client, '笔记');
  await setControlledInputValue(client, 'input[aria-label="搜索笔记"]', noteTitle, {
    description: 'Notes search input',
  });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const list = document.querySelector('[data-testid="filtered-notes-list"]');
    if (!list || !__pqIsVisible(list)) return false;
    return [...list.querySelectorAll('article, button')].some((el) => __pqIsVisible(el) && (el.textContent || '').includes(${JSON.stringify(noteTitle)}));
  })()`, { timeoutMs: 15_000, label: 'filtered notes list contains saved note' });

  const openedReopened = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    const list = document.querySelector('[data-testid="filtered-notes-list"]');
    if (!list) return false;
    const target = [...list.querySelectorAll('button, article')].find((el) => __pqIsVisible(el) && (el.textContent || '').includes(${JSON.stringify(noteTitle)}));
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!openedReopened) {
    throw new Error(`Failed to click saved note "${noteTitle}" in filtered notes list.`);
  }

  const reopenedMatch = await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    const titleInput = [...document.querySelectorAll('input[placeholder="未命名笔记"]')].find(__pqIsVisible);
    const pm = [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].find(__pqIsVisible);
    if (!titleInput || !pm) return null;
    if (titleInput.value !== ${JSON.stringify(noteTitle)}) return null;
    if (!(pm.textContent || '').includes(${JSON.stringify(noteBody)})) return null;
    return { title: titleInput.value, body: (pm.textContent || '').trim() };
  })()`, { timeoutMs: 15_000, label: 'reopened note displays persisted content' });

  const shotReopened = path.join(evidenceDir, 'notes-vault-02-reopened.png');
  await client.screenshot(shotReopened);
  await logger.record({
    journey,
    step: 'reopen-and-verify-persistence',
    entryPoint: 'switch 文库 -> 笔记 -> reopen note card',
    status: 'passed',
    detail: reopenedMatch,
    screenshot: shotReopened,
  });

  // 打开设置检查 #pq-pref-notes-vault-dir 与 path_authorization_status。
  await clickVisibleSelector(client, 'button[aria-label="设置"]', { description: '设置 button' });
  await client.waitFor(`(() => {
    ${VISIBILITY_HELPER_JS}
    return __pqIsVisible(document.querySelector('#pq-preferences-title'));
  })()`, { timeoutMs: 20_000, label: 'Settings dialog #pq-preferences-title' });

  const vaultInputVisible = await client.evaluate(`(() => {
    ${VISIBILITY_HELPER_JS}
    return __pqIsVisible(document.querySelector('#pq-pref-notes-vault-dir'));
  })()`);
  if (!vaultInputVisible) {
    await clickVisibleButtonByText(client, '通用', { selector: '[role="dialog"] button' });
    await client.waitFor(`(() => {
      ${VISIBILITY_HELPER_JS}
      return __pqIsVisible(document.querySelector('#pq-pref-notes-vault-dir'));
    })()`, { timeoutMs: 15_000, label: '#pq-pref-notes-vault-dir visible' });
  }

  const authStatus = await client.evaluate(`window.paperquay.invoke('path_authorization_status')`);
  const shotVault = path.join(evidenceDir, 'notes-vault-03-vault-settings.png');
  await client.screenshot(shotVault);
  await logger.record({
    journey,
    step: 'inspect-vault-settings-and-auth',
    entryPoint: 'button[aria-label="设置"] -> #pq-pref-notes-vault-dir + path_authorization_status',
    status: 'passed',
    detail: { notesVaultDirAuth: authStatus?.notesVaultDir ?? null },
    screenshot: shotVault,
  });

  await client.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
  await client.waitFor(`!document.querySelector('#pq-preferences-title')`, {
    timeoutMs: 15_000,
    label: 'Settings dialog closed',
  });

  return { journey, status: 'passed', noteId: persistedNote.id, notesVaultDirAuth: authStatus?.notesVaultDir ?? null };
}

async function driveKnowledgeGraph(client, session, logger, evidenceDir) {
  const journey = 'knowledge-graph';
  const paper = await ensureFixturePaperImported(client, session, logger, journey);
  await switchWorkspace(client, '知识图谱');
  await clickVisibleSelector(client, '[aria-label="放大"]');
  const graph = await client.evaluate("window.paperquay.invoke('knowledge_graph_get', { request: {} })");
  if (!JSON.stringify(graph).includes(paper.id)) throw new Error('Graph is missing the fixture paper');
  const screenshot = path.join(evidenceDir, 'knowledge-graph.png');
  await client.screenshot(screenshot);
  return logger.record({ journey, status: 'passed', step: 'zoom-and-check-paper', screenshot, paperId: paper.id });
}

async function driveBlockViewer(client, session, logger) {
  const journey = 'block-viewer';
  const parsePath = path.join(session.actualDataDir, 'verify-fixtures', 'content_list_v2.json');
  const block = 'page-1-block-1';
  const blocks = { [block]: { hash: 'aabbccdd', text: 'Offline corrected paragraph' } };
  await fs.writeFile(parsePath, JSON.stringify([[{ type: 'paragraph', content: { text: 'Offline paragraph' } }]]));
  await client.evaluate(`window.paperquay.invoke('write_parse_edits', ${JSON.stringify({ parsePath, blocks })})`);
  const edits = await client.evaluate(`window.paperquay.invoke('read_parse_edits', ${JSON.stringify({ parsePath })})`);
  if (edits?.blocks?.[block]?.text !== blocks[block].text) throw new Error('Block correction was lost');
  // Use the isolated real Electron viewer fixture for resize, crop, jump and selection.
  const output = execFileSync(process.execPath, ['--test', 'tests/mineruReaderLayout.test.mjs'], {
    cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 90000,
    env: { ...process.env, PAPERQUAY_READER_LAYOUT: '1' },
  });
  if (!output.includes('reader layout passed')) throw new Error('BlockViewer did not exercise the fixture');
  return logger.record({ journey, status: 'passed', step: 'edit-reopen-and-reflow', block });
}

async function driveRetainPdfStub(client, session, logger) {
  const journey = 'retainpdf-stub';
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const payload = req.url === '/health' ? { status: 'up' } : { app_version: 'offline-stub', supports_desktop_credential_ref: true };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  const ports = path.join(session.userDataDir, 'stub-ports.json');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const apiBase = 'http://127.0.0.1:' + server.address().port;
    await fs.writeFile(ports, JSON.stringify({ api_base: apiBase }));
    const status = await client.evaluate("window.paperquay.invoke('retainpdf_get_status')");
    if (!status.running || status.apiBase !== apiBase || !status.supportsDesktopCredentialRef
      || !requests.includes('/health') || !requests.includes('/api/v1/capabilities')) {
      throw new Error('RetainPDF did not discover the offline capabilities fixture');
    }
    return logger.record({ journey, status: 'passed', step: 'discover-local-capabilities', requests });
  } finally {
    server.close();
    await fs.rm(ports, { force: true });
  }
}

async function driveNotesAnchorMcp(client, session, logger) {
  const journey = 'notes-anchor-mcp';
  const paper = await ensureFixturePaperImported(client, session, logger, journey);
  const anchor = { id: 'verify-anchor', paperId: paper.id, label: 'P1', pageIndex: 0, excerpt: 'Offline excerpt', createdAt: Date.now() };
  const request = {
    title: 'Offline anchored note', paperId: paper.id, type: 'standalone', anchors: [anchor],
    content: '[P1](paperquay://anchor/' + anchor.id + ')',
    contentJson: { type: 'doc', content: [{ type: 'noteAnchorBlock', attrs: { anchorId: anchor.id } }] },
  };
  const note = await client.evaluate(`window.paperquay.invoke('notes_create', ${JSON.stringify({ request })})`);
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'get_note', arguments: { noteId: note.id } } },
  ];
  const stdout = execFileSync(process.execPath, ['bin/paperquay-mcp.cjs', '--data-dir', session.actualDataDir], {
    cwd: PROJECT_ROOT, timeout: 30000, encoding: 'utf8',
    input: messages.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n',
    env: { ...process.env, PAPERQUAY_MCP_WRITE: 'off', APPDATA: session.userDataDir, LOCALAPPDATA: session.userDataDir },
  });
  const response = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line)).find(({ id }) => id === 2);
  const result = JSON.parse(response.result.content[0].text);
  if (!result.note?.anchors?.some((item) => item.id === anchor.id && item.paperId === paper.id)) {
    throw new Error('MCP stdio did not return the saved anchor');
  }
  return logger.record({ journey, status: 'passed', step: 'read-anchor-through-stdio', noteId: note.id });
}

async function cmdDrive(options) {
  const runId = validateRunId(options['run-id']);
  const journey = String(options.journey ?? '').trim();
  if (!VALID_JOURNEYS.includes(journey)) {
    throw new Error(`Invalid --journey "${journey}". Expected one of: ${VALID_JOURNEYS.join(', ')}`);
  }

  const session = await readSession(runId);
  const evidenceDir = options['evidence-dir']
    ? path.resolve(PROJECT_ROOT, String(options['evidence-dir']))
    : session.evidenceDir;
  if (isPathInside(evidenceDir, session.runDir)) {
    throw new Error(`Evidence directory (${evidenceDir}) must remain outside temporary runDir (${session.runDir}).`);
  }

  const logger = await createActionLogger(evidenceDir, runId);
  const { client } = await connectCdp(session.port, 30_000);
  const results = [];

  try {
    const selected = journey === 'smoke-all'
      ? VALID_JOURNEYS.filter((name) => name !== 'smoke-all')
      : [journey];

    for (const item of selected) {
      if (item === 'library-naming') {
        results.push(await driveLibraryNaming(client, session, logger, evidenceDir));
      } else if (item === 'reader-compare') {
        results.push(await driveReaderCompare(client, session, logger, evidenceDir));
      } else if (item === 'sidebar-qa') {
        results.push(await driveSidebarQa(client, session, logger, evidenceDir));
      } else if (item === 'notes-vault') {
        results.push(await driveNotesVault(client, session, logger, evidenceDir));
      } else if (item === 'knowledge-graph') {
        results.push(await driveKnowledgeGraph(client, session, logger, evidenceDir));
      } else if (item === 'block-viewer') {
        results.push(await driveBlockViewer(client, session, logger));
      } else if (item === 'retainpdf-stub') {
        results.push(await driveRetainPdfStub(client, session, logger));
      } else if (item === 'notes-anchor-mcp') {
        results.push(await driveNotesAnchorMcp(client, session, logger));
      }
    }

    const summary = {
      ok: client.exceptions.length === 0,
      runId,
      journey,
      evidenceDir,
      actionsLog: logger.logPath,
      results,
      rendererExceptions: client.exceptions,
      completedAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(evidenceDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    if (client.exceptions.length > 0) {
      throw new Error(`Renderer threw ${client.exceptions.length} uncaught exception(s): ${client.exceptions.join('; ')}`);
    }
    return summary;
  } finally {
    client.close();
  }
}

async function terminatePidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { pid, terminated: false };
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', resolve);
    });
    return { pid, terminated: true };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
  return { pid, terminated: true };
}

async function findPidsMatchingUserDataDir(userDataDir) {
  if (process.platform !== 'win32') return [];
  const escaped = path.resolve(userDataDir).replace(/'/g, "''");
  const psCommand = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like '*${escaped}*' } | Select-Object -ExpandProperty ProcessId`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      psCommand,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.on('exit', () => {
      const pids = stdout
        .split(/\r?\n/)
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
      resolve([...new Set(pids)]);
    });
    child.on('error', () => resolve([]));
  });
}

async function removeDirWithRetries(targetDir, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.rm(targetDir, { recursive: true, force: true });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  return !(await fileExists(targetDir));
}

async function cmdCleanup(options) {
  const runId = validateRunId(options['run-id']);
  const fallbackPaths = resolveRunPaths(runId);
  let session = null;
  if (await fileExists(fallbackPaths.sessionPath)) {
    session = JSON.parse(await fs.readFile(fallbackPaths.sessionPath, 'utf8'));
  }

  const runDir = session?.runDir ?? fallbackPaths.runDir;
  const userDataDir = session?.userDataDir ?? fallbackPaths.userDataDir;
  const evidenceDir = session?.evidenceDir ?? fallbackPaths.evidenceDir;
  const killedPids = [];

  if (session?.pid) {
    await terminatePidTree(session.pid);
    killedPids.push(session.pid);
  }

  // 备份恢复触发 app.relaunch('--paperquay-restore-resume') 时会派生新 PID，按唯一 userDataDir 精确补清。
  const relaunchedPids = await findPidsMatchingUserDataDir(userDataDir);
  for (const pid of relaunchedPids) {
    if (!killedPids.includes(pid)) {
      await terminatePidTree(pid);
      killedPids.push(pid);
    }
  }

  if (isPathInside(evidenceDir, runDir)) {
    throw new Error(`Refusing to remove runDir (${runDir}) because evidenceDir (${evidenceDir}) is nested inside it.`);
  }

  const runDirRemoved = await removeDirWithRetries(runDir);
  const evidenceExists = await fileExists(evidenceDir);
  const evidenceFiles = evidenceExists ? await fs.readdir(evidenceDir) : [];

  return {
    ok: runDirRemoved,
    runId,
    killedPids,
    runDirRemoved,
    evidenceDir,
    evidencePreserved: evidenceExists,
    evidenceFileCount: evidenceFiles.length,
    evidenceFiles,
  };
}

async function cmdE2e(options) {
  const journey = String(options.journey ?? '').trim();
  if (!VALID_JOURNEYS.includes(journey)) {
    throw new Error(`Invalid --journey "${journey}". Expected one of: ${VALID_JOURNEYS.join(', ')}`);
  }
  const runId = options['run-id']
    ? validateRunId(options['run-id'])
    : `e2e-${Date.now().toString(36)}`;
  const launchOpts = {
    'run-id': runId,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options['evidence-dir'] !== undefined ? { 'evidence-dir': options['evidence-dir'] } : {}),
  };

  let session;
  let doctor;
  let drive;
  let driveError = null;
  try {
    session = await cmdLaunch(launchOpts);
    doctor = await cmdDoctor({ 'run-id': runId });
    drive = await cmdDrive({ 'run-id': runId, journey, ...(options['evidence-dir'] ? { 'evidence-dir': options['evidence-dir'] } : {}) });
  } catch (error) {
    driveError = error;
  }
  const cleanup = await cmdCleanup({ 'run-id': runId }).catch((err) => ({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  }));
  if (driveError) {
    console.error(JSON.stringify({ ok: false, runId, journey, error: driveError.message, cleanup }, null, 2));
    process.exitCode = 1;
    return null;
  }
  if (!cleanup.ok || !cleanup.evidencePreserved || cleanup.evidenceFileCount === 0) {
    throw new Error(`Evidence verification failed after cleanup: ${JSON.stringify(cleanup)}`);
  }
  return {
    ok: true,
    runId,
    journey,
    session: { pid: session.pid, port: session.port, actualDataDir: session.actualDataDir },
    doctor: { version: doctor.version, checks: doctor.checks },
    drive,
    cleanup,
  };
}

async function main() {
  const { command, options } = parseArgs(process.argv);
  if (command === 'help') {
    printHelp();
    return;
  }
  let output;
  if (command === 'launch') output = await cmdLaunch(options);
  else if (command === 'doctor') output = await cmdDoctor(options);
  else if (command === 'drive') output = await cmdDrive(options);
  else if (command === 'cleanup') output = await cmdCleanup(options);
  else if (command === 'e2e') output = await cmdE2e(options);
  else {
    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
  if (output !== null && output !== undefined) {
    console.log(JSON.stringify(output, null, 2));
  }
}

main().catch((error) => {
  console.error(`[verify-paperquay] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
