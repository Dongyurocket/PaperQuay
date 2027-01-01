import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const REPO_ROOT = path.resolve('.');
const BUNDLED_CLI = path.resolve('packaging', 'mcp', 'cli.cjs');
const SOURCE_CLI = path.resolve('bin', 'paperquay-cli.cjs');
const WIN_WRAPPER = path.resolve('packaging', 'wrappers', 'pq.cmd');
const TMP_WORK_ROOT = path.resolve('.tmp-work', 'cli-bundled-subprocess-test');

const externalDirsToClean: string[] = [];

function createIsolatedWorkDir(label: string): string {
  fs.mkdirSync(TMP_WORK_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_WORK_ROOT, `${label}-`));
}

function createExternalCwd(label: string): string {
  const repoNorm = path.resolve(REPO_ROOT).toLowerCase();
  const candidates = [
    os.tmpdir(),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : '',
    os.homedir(),
  ].filter(Boolean);
  const parent = candidates.find((candidate) => !path.resolve(candidate).toLowerCase().startsWith(repoNorm)) || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, `paperquay-cli-${label}-`));
  externalDirsToClean.push(dir);
  return dir;
}

async function createSamplePdf(filePath: string, title: string, lineText: string): Promise<string> {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(lineText, { x: 50, y: 720, size: 12, font });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from(await doc.save()));
  return filePath;
}

after(() => {
  try {
    fs.rmSync(TMP_WORK_ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    // Best-effort cleanup
  }
  for (const dir of externalDirsToClean) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    } catch {
      // Best-effort cleanup
    }
  }
});

test('Layer 4: bundled packaging/mcp/cli.cjs executes cleanly from external cwd outside repo (version, help, describe, list-commands, capabilities, import/search roundtrip)', async () => {
  assert.equal(fs.existsSync(BUNDLED_CLI), true, `Expected bundled CLI at ${BUNDLED_CLI}; run "npm run mcp:bundle" first`);

  const externalCwd = createExternalCwd('bundled-cwd');
  const workDir = createIsolatedWorkDir('bundled-roundtrip');
  const dataDir = path.join(workDir, 'data');

  // Verify externalCwd is genuinely outside the repo root
  assert.equal(
    path.resolve(externalCwd).toLowerCase().startsWith(path.resolve(REPO_ROOT).toLowerCase()),
    false,
    'externalCwd must be outside repository root',
  );

  const runBundled = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const res = spawnSync(process.execPath, [BUNDLED_CLI, ...args], {
      cwd: externalCwd,
      env: { ...process.env, ...extraEnv },
      encoding: 'buffer',
      timeout: 30_000,
    });
    assert.equal(res.error, undefined, String(res.error || ''));
    const outBuf = Buffer.from(res.stdout || '');
    assert.equal(
      outBuf.length >= 3 && outBuf[0] === 0xef && outBuf[1] === 0xbb && outBuf[2] === 0xbf,
      false,
      `Bundled CLI stdout must never have UTF-8 BOM for args: ${args.join(' ')}`,
    );
    return {
      status: res.status,
      stdout: outBuf.toString('utf8'),
      stderr: Buffer.from(res.stderr || '').toString('utf8'),
    };
  };

  // 1. --version
  const ver = runBundled(['--version']);
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  // 2. --help
  const help = runBundled(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /PaperQuay CLI \(pq\)/);
  assert.match(help.stdout, /pq repl/);

  // 3. describe paper search --json
  const desc = runBundled(['describe', 'paper', 'search', '--json']);
  assert.equal(desc.status, 0, desc.stderr);
  const descJson = JSON.parse(desc.stdout);
  assert.equal(descJson.ok, true);
  assert.equal(descJson.data.operationId, 'paper.search');
  assert.equal(descJson.data.command, 'paper search');

  // 4. list-commands --json
  const listCmd = runBundled(['list-commands', '--json']);
  assert.equal(listCmd.status, 0, listCmd.stderr);
  const listJson = JSON.parse(listCmd.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.data.count, 105);

  // 5. capabilities --data-dir <isolated> --json
  const cap = runBundled(['capabilities', '--data-dir', dataDir, '--json']);
  assert.equal(cap.status, 0, cap.stderr);
  const capJson = JSON.parse(cap.stdout);
  assert.equal(capJson.ok, true);
  assert.equal(capJson.data.operationCount, 105);
  assert.equal(capJson.data.supportsBatchIndex, true);

  // 6. Real paper import + paper search --json roundtrip against isolated dataDir
  const pdfPath = await createSamplePdf(
    path.join(workDir, 'Bundled, 2027.pdf'),
    'Bundled Subprocess Paper',
    'Subprocess import verification text from external cwd.',
  );
  const imp = runBundled(
    ['paper', 'import', pdfPath, '--data-dir', dataDir, '--json'],
    { PAPERQUAY_MCP_ALLOW_PARALLEL: '1' },
  );
  assert.equal(imp.status, 0, `${imp.stdout} ${imp.stderr}`);
  const impJson = JSON.parse(imp.stdout);
  assert.equal(impJson.ok, true);

  const search = runBundled(['paper', 'search', '--fields', 'id,title', '--data-dir', dataDir, '--json']);
  assert.equal(search.status, 0, `${search.stdout} ${search.stderr}`);
  const searchJson = JSON.parse(search.stdout);
  assert.equal(searchJson.ok, true);
  assert.equal(searchJson.data.papers.length, 1);
  assert.ok(searchJson.data.papers[0].id);
});

test(
  'Layer 4: Windows pq.cmd invokes real bundled packaging/mcp/cli.cjs from external cwd',
  { skip: process.platform !== 'win32' },
  () => {
    assert.equal(fs.existsSync(BUNDLED_CLI), true);
    const externalCwd = createExternalCwd('win-pqcmd-cwd');
    const workDir = createIsolatedWorkDir('win-pqcmd-install');
    const fakeInstallDir = path.join(workDir, 'PaperQuay App');
    const resourcesMcpDir = path.join(fakeInstallDir, 'resources', 'paperquay-mcp');
    fs.mkdirSync(resourcesMcpDir, { recursive: true });

    const wrapperPath = path.join(fakeInstallDir, 'pq.cmd');
    fs.copyFileSync(WIN_WRAPPER, wrapperPath);
    fs.copyFileSync(BUNDLED_CLI, path.join(resourcesMcpDir, 'cli.cjs'));
    const fakeExe = path.join(fakeInstallDir, 'PaperQuay.exe');
    try {
      fs.linkSync(process.execPath, fakeExe);
    } catch {
      fs.copyFileSync(process.execPath, fakeExe);
    }

    const res = spawnSync(
      'cmd.exe',
      ['/d', '/s', '/c', `""${wrapperPath}" describe paper search --json"`],
      {
        cwd: externalCwd,
        windowsVerbatimArguments: true,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.operationId, 'paper.search');
  },
);

test('Layer 4: cold-start verification ensures --version and mineruCommands do NOT load pdf-lib', () => {
  // 1. `bin/paperquay-cli.cjs --version` must never load `pdf-lib`
  const versionProbeScript = [
    "const path = require('node:path');",
    `const cli = require(${JSON.stringify(SOURCE_CLI)});`,
    "(async () => {",
    "  const code = await cli.main(['--version']);",
    "  const loaded = Object.keys(require.cache).filter((k) => /pdf-lib/i.test(k));",
    "  process.stderr.write(JSON.stringify({ exitCode: code, pdfLibLoaded: loaded }) + '\\n');",
    "  process.exit(code);",
    "})();",
  ].join('\n');

  const verProbe = spawnSync(process.execPath, ['-e', versionProbeScript], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(verProbe.status, 0, verProbe.stderr);
  assert.match(verProbe.stdout.trim(), /^\d+\.\d+\.\d+/);
  const verReport = JSON.parse(verProbe.stderr.trim().split(/\r?\n/).pop() || '{}');
  assert.equal(verReport.exitCode, 0);
  assert.deepEqual(verReport.pdfLibLoaded, [], `bin/paperquay-cli.cjs --version unexpectedly loaded pdf-lib: ${JSON.stringify(verReport.pdfLibLoaded)}`);

  // 2. `require('./electron/backend/mineruCommands.cjs')` must NOT eagerly load `pdf-lib`
  const mineruCmdPath = path.resolve('electron', 'backend', 'mineruCommands.cjs');
  const mineruProbeScript = [
    `require(${JSON.stringify(mineruCmdPath)});`,
    "const loaded = Object.keys(require.cache).filter((k) => /pdf-lib/i.test(k));",
    "process.stdout.write(JSON.stringify({ pdfLibLoaded: loaded }) + '\\n');",
  ].join('\n');

  const mineruProbe = execFileSync(process.execPath, ['-e', mineruProbeScript], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  });
  const mineruReport = JSON.parse(mineruProbe.trim());
  assert.deepEqual(
    mineruReport.pdfLibLoaded,
    [],
    `mineruCommands.cjs eagerly loaded pdf-lib on require: ${JSON.stringify(mineruReport.pdfLibLoaded)}`,
  );
});

test('Layer 4: subprocess SIGINT triggers graceful cancellation, staging cleanup, JSONL error event, and exit code 130', async () => {
  const workDir = createIsolatedWorkDir('sigint-subprocess');
  const stagingFile = path.join(workDir, 'staging.part');
  fs.writeFileSync(stagingFile, 'temporary staging bytes', 'utf8');

  const cliAdapterPath = path.resolve('electron', 'cli', 'cliAdapter.cjs');
  const catalogPath = path.resolve('electron', 'core', 'operationCatalog.cjs');

  // Spawn an isolated Node child process running `runCli` wired to real `signalTarget: process`.
  // On POSIX the parent sends real OS SIGINT (`child.kill('SIGINT')`); on Windows (where libuv
  // `uv_kill` maps SIGINT to TerminateProcess without invoking JS handlers) the child emits
  // `SIGINT` on `process` once the operation is running.
  const childScript = [
    `const { CLI_EXIT_CODES, createOperationCatalog, createOperationError, defineOperation } = require(${JSON.stringify(catalogPath)});`,
    `const { runCli } = require(${JSON.stringify(cliAdapterPath)});`,
    `const stagingPath = ${JSON.stringify(stagingFile)};`,
    'const op = defineOperation({',
    '  operationId: "test.sigint_subproc",',
    '  domain: "test",',
    '  readOnly: false,',
    '  writeClass: "A",',
    '  inputSchema: { type: "object", properties: {} },',
    '  mcpMeta: { name: "test_sigint_subproc", description: "sigint test", annotations: { readOnlyHint: false } },',
    '  cliMeta: { path: ["test", "sigint"], summary: "sigint test", supportsJsonl: true },',
    '  handler: async (ctx) => {',
    '    ctx.registerTempPath(stagingPath);',
    '    return await new Promise((_resolve, reject) => {',
    '      ctx.signal.addEventListener("abort", () => {',
    '        reject(createOperationError("INTERRUPTED", "Aborted by SIGINT", { exitCode: CLI_EXIT_CODES.INTERRUPTED }));',
    '      }, { once: true });',
    '      process.stderr.write("READY\\n");',
    '      if (process.platform === "win32") {',
    '        setTimeout(() => process.emit("SIGINT"), 40);',
    '      }',
    '    });',
    '  },',
    '});',
    'const catalog = createOperationCatalog([op]);',
    'runCli(["test", "sigint", "--jsonl"], { catalog, service: {}, stdout: process.stdout, stderr: process.stderr, signalTarget: process })',
    '  .then((res) => process.exit(res.exitCode));',
  ].join('\n');

  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript], {
      cwd: workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let sigSent = false;

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
      if (process.platform !== 'win32' && !sigSent && Buffer.concat(errChunks).toString('utf8').includes('READY')) {
        sigSent = true;
        child.kill('SIGINT');
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });

  assert.equal(result.code, 130, `Expected exit code 130, got ${result.code}. stderr=${result.stderr}`);
  assert.equal(fs.existsSync(stagingFile), false, 'Staging temp file must be cleaned up on SIGINT');

  const events = result.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(events[0].type, 'started');
  const terminal = events[events.length - 1];
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.payload.exitCode, 130);
});

test(
  'Layer 4: PATH shadowing detection via bundled cli.cjs doctor env --json and repair via setup shim --dir --fix --json',
  { skip: process.platform !== 'win32' },
  () => {
    assert.equal(fs.existsSync(BUNDLED_CLI), true);
    const externalCwd = createExternalCwd('path-shadow-cwd');
    const workDir = createIsolatedWorkDir('path-shadow-fix');
    const tmpBin = path.join(workDir, 'tmp-bin');
    const fakeInstall = path.join(workDir, 'fake-install');
    const fakeResourcesMcp = path.join(fakeInstall, 'resources', 'paperquay-mcp');
    fs.mkdirSync(tmpBin, { recursive: true });
    fs.mkdirSync(fakeResourcesMcp, { recursive: true });

    // Place a PaperQuay-managed extensionless POSIX `pq` shim in tmpBin (no sibling pq.cmd)
    fs.writeFileSync(
      path.join(tmpBin, 'pq'),
      '#!/bin/sh\n# paperquay-managed-shim\nexec node "paperquay-cli.cjs" "$@"\n',
      'utf8',
    );

    // Place PaperQuay.exe + pq.cmd + cli.cjs in fakeInstall so `before.onPath` is true
    // (guarantees `--fix` repairs only tmpBin and never touches real HKCU PATH!).
    fs.copyFileSync(WIN_WRAPPER, path.join(fakeInstall, 'pq.cmd'));
    fs.copyFileSync(BUNDLED_CLI, path.join(fakeResourcesMcp, 'cli.cjs'));
    try {
      fs.linkSync(process.execPath, path.join(fakeInstall, 'PaperQuay.exe'));
    } catch {
      fs.copyFileSync(process.execPath, path.join(fakeInstall, 'PaperQuay.exe'));
    }

    const customEnv = {
      ...process.env,
      PATH: `${tmpBin};${fakeInstall}`,
      Path: `${tmpBin};${fakeInstall}`,
    };

    // 1. Detect SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM via bundled cli.cjs from external cwd
    const beforeRun = spawnSync(process.execPath, [BUNDLED_CLI, 'doctor', 'env', '--json'], {
      cwd: externalCwd,
      env: customEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(beforeRun.status, 0, beforeRun.stderr);
    const beforeJson = JSON.parse(beforeRun.stdout);
    assert.equal(beforeJson.ok, true);
    assert.ok(
      beforeJson.data.issueCodes.includes('SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM'),
      `Expected SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM, got ${JSON.stringify(beforeJson.data.issueCodes)}`,
    );

    // 2. Repair via bundled `cli.cjs setup shim --dir <tmpBin> --fix --json`
    const fixRun = spawnSync(
      process.execPath,
      [BUNDLED_CLI, 'setup', 'shim', '--dir', tmpBin, '--fix', '--json'],
      {
        cwd: externalCwd,
        env: customEnv,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.equal(fixRun.status, 0, `${fixRun.stdout} ${fixRun.stderr}`);
    const fixJson = JSON.parse(fixRun.stdout);
    assert.equal(fixJson.ok, true);
    assert.equal(fixJson.data.ok, true);

    // 3. Verify paired pq.cmd + POSIX pq now exist in tmpBin and satisfy invariants
    const repairedCmdPath = path.join(tmpBin, 'pq.cmd');
    const repairedPosixPath = path.join(tmpBin, 'pq');
    assert.equal(fs.existsSync(repairedCmdPath), true, 'Repaired pq.cmd must exist in tmpBin');
    assert.equal(fs.existsSync(repairedPosixPath), true, 'Repaired POSIX pq must exist in tmpBin');

    const cmdText = fs.readFileSync(repairedCmdPath, 'utf8');
    assert.equal(/\bchcp\b/i.test(cmdText), false);
    assert.match(cmdText, /setlocal\s+DisableDelayedExpansion/i);
    assert.match(cmdText, /:: paperquay-managed-shim/);

    const posixText = fs.readFileSync(repairedPosixPath, 'utf8');
    assert.equal(posixText.startsWith('#!/bin/sh\n'), true);
    assert.equal(posixText.includes('\r\n'), false);

    // 4. Re-run `doctor env --json` and confirm shadowing is resolved
    const afterRun = spawnSync(process.execPath, [BUNDLED_CLI, 'doctor', 'env', '--json'], {
      cwd: externalCwd,
      env: customEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(afterRun.status, 0, afterRun.stderr);
    const afterJson = JSON.parse(afterRun.stdout);
    assert.equal(afterJson.ok, true);
    assert.equal(
      afterJson.data.issueCodes.includes('SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM'),
      false,
      `Shadowing should be cleared after repair: ${JSON.stringify(afterJson.data.issueCodes)}`,
    );

    // 5. Execute the repaired `<tmpBin>/pq.cmd --version` via cmd.exe to confirm it works
    const execShim = spawnSync(
      'cmd.exe',
      ['/d', '/s', '/c', `""${repairedCmdPath}" --version"`],
      {
        cwd: externalCwd,
        windowsVerbatimArguments: true,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.equal(execShim.status, 0, execShim.stderr);
    assert.match(execShim.stdout.trim(), /^\d+\.\d+\.\d+/);
  },
);
