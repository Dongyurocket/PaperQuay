import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const {
  MCP_BUNDLE_ENTRY,
  MCP_BUNDLE_OUT_DIR,
  MCP_BUNDLE_OPTIONS,
  MCP_BUNDLE_WORKER_ENTRY,
  MCP_BUNDLE_WORKER_OUT_FILE,
  createMcpBundleOptions,
  createMcpWorkerBundleOptions,
  resolveMcpBundlePaths,
} = require('../scripts/bundleMcpConfig.cjs');
const { bundleMcp } = require('../scripts/bundle-mcp.cjs');
const { auditMcpBundle, verifyInstalledMcpBundle } = require('../electron/mcpBundleManifest.cjs');

const projectRoot = path.resolve('.');

let scratchCounter = 0;

// 与 tests/mcpClientLaunch.test.mjs 相同的临时目录策略：%TEMP% 下 esbuild 落盘
// 可能被安全软件锁住，优先使用仓库内已忽略的 .tmp-test/，失败再退回系统临时目录。
function createScratchRoot() {
  const candidates = [path.resolve('.tmp-test'), tmpdir()];
  for (const base of candidates) {
    const dir = path.join(base, `paperquay-mcp-bundle-${process.pid}-${scratchCounter++}`);
    try {
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      // 换下一个候选目录。
    }
  }
  throw new Error('No writable scratch directory for the MCP bundle test');
}

function removeScratchRoot(dir: string) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error: any) {
      if (attempt === 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) return;
    }
  }
}

test('shared MCP bundle config describes the packaging layout and esbuild options', () => {
  assert.equal(MCP_BUNDLE_ENTRY, 'bin/paperquay-mcp.cjs');
  assert.equal(MCP_BUNDLE_OUT_DIR, 'packaging/mcp');
  assert.equal(MCP_BUNDLE_OPTIONS.absWorkingDir, projectRoot);
  assert.deepEqual(MCP_BUNDLE_OPTIONS.entryPoints, [MCP_BUNDLE_ENTRY]);
  assert.equal(MCP_BUNDLE_OPTIONS.bundle, true);
  assert.equal(MCP_BUNDLE_OPTIONS.metafile, true);
  assert.equal(createMcpBundleOptions({ write: false }).metafile, true);
  assert.equal(MCP_BUNDLE_OPTIONS.platform, 'node');
  assert.equal(MCP_BUNDLE_OPTIONS.format, 'cjs');
  assert.equal(MCP_BUNDLE_OPTIONS.target, 'node22');
  assert.equal(MCP_BUNDLE_OPTIONS.legalComments, 'none');
  assert.equal(MCP_BUNDLE_OPTIONS.logLevel, 'warning');
  assert.deepEqual(MCP_BUNDLE_OPTIONS.external, ['electron', 'sqlite-vec', 'sqlite-vec-*']);
  assert.equal(MCP_BUNDLE_OPTIONS.outfile, path.join(projectRoot, 'packaging', 'mcp', 'server.cjs'));

  assert.deepEqual(resolveMcpBundlePaths(projectRoot), {
    root: projectRoot,
    entry: path.join(projectRoot, 'bin', 'paperquay-mcp.cjs'),
    workerEntry: path.join(projectRoot, 'electron', 'backend', 'ragWorker.cjs'),
    outDir: path.join(projectRoot, 'packaging', 'mcp'),
    outfile: path.join(projectRoot, 'packaging', 'mcp', 'server.cjs'),
    workerOutfile: path.join(projectRoot, 'packaging', 'mcp', 'ragWorker.cjs'),
  });

  assert.equal(MCP_BUNDLE_WORKER_ENTRY, 'electron/backend/ragWorker.cjs');
  assert.equal(MCP_BUNDLE_WORKER_OUT_FILE, 'ragWorker.cjs');
  const workerOptions = createMcpWorkerBundleOptions({ write: false });
  assert.equal(workerOptions.metafile, true);
  assert.deepEqual(workerOptions.entryPoints, [path.join(projectRoot, 'electron', 'backend', 'ragWorker.cjs')]);
  assert.equal(workerOptions.outfile, path.join(projectRoot, 'packaging', 'mcp', 'ragWorker.cjs'));
  assert.deepEqual(workerOptions.external, ['electron', 'sqlite-vec', 'sqlite-vec-*']);
});

test('package.json extraResources still consumes the shared bundle directory', () => {
  const packageJson = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const extraResources = packageJson.build.extraResources;
  const froms = extraResources.map((entry: any) => entry.from);

  const bundleEntry = extraResources.find((entry: any) => entry.from === MCP_BUNDLE_OUT_DIR);
  assert.ok(bundleEntry, `expected ${MCP_BUNDLE_OUT_DIR} in ${froms.join(', ')}`);
  assert.equal(bundleEntry.to, 'paperquay-mcp');

  const modulesEntry = extraResources.find(
    (entry: any) => entry.from === `${MCP_BUNDLE_OUT_DIR}/node_modules`,
  );
  assert.ok(modulesEntry, 'sqlite-vec node_modules must be packaged separately');
  assert.equal(modulesEntry.to, 'paperquay-mcp/node_modules');
});

test('the shared entry bundles with sqlite-vec kept external', async () => {
  const result = await build(createMcpBundleOptions({ write: false }));

  assert.equal(result.errors.length, 0);
  assert.ok(result.metafile?.inputs['bin/paperquay-mcp.cjs']);
  assert.ok(result.outputFiles && result.outputFiles.length > 0, 'esbuild must produce output');
  const output = result.outputFiles[0];
  assert.ok(output.path.endsWith('server.cjs'), output.path);
  assert.match(output.text, /paperquay-knowledge-mcp/);
  assert.match(output.text, /require\(["']sqlite-vec["']\)/, 'sqlite-vec must stay a runtime require');
  assert.doesNotMatch(output.text, /vec0\.(dll|so|dylib)/, 'sqlite-vec platform binaries must not be inlined');
  assert.equal(output.text.includes('node_modules/electron/index.js'), false, 'electron npm wrapper must not be bundled');
  assert.equal(output.text.includes('Downloading Electron binary'), false, 'electron installer message must not be bundled');
});

test('the rag worker entry bundles as a self-contained worker script', async () => {
  const result = await build(createMcpWorkerBundleOptions({ write: false }));

  assert.equal(result.errors.length, 0);
  assert.ok(result.metafile?.inputs['electron/backend/ragWorker.cjs']);
  assert.ok(result.outputFiles && result.outputFiles.length > 0);
  const output = result.outputFiles[0];
  assert.ok(output.path.endsWith('ragWorker.cjs'), output.path);
  assert.match(output.text, /must run inside a worker thread/);
  assert.match(output.text, /require\(["']sqlite-vec["']\)/, 'the worker must keep sqlite-vec external');
  assert.equal(output.text.includes('node_modules/electron/index.js'), false, 'electron npm wrapper must not be bundled into worker');
  assert.equal(output.text.includes('Downloading Electron binary'), false, 'electron installer message must not be bundled into worker');
});

const sqliteVecInstalled = existsSync(path.join(projectRoot, 'node_modules', 'sqlite-vec'));

test(
  'bundleMcp writes server.cjs, ragWorker.cjs, and sqlite-vec without retired sql-wasm.wasm',
  { skip: sqliteVecInstalled ? false : 'node_modules/sqlite-vec is not installed' },
  async () => {
    const outDir = createScratchRoot();
    try {
      const result = await bundleMcp({ outDir });

      assert.equal(path.resolve(result.outDir), path.resolve(outDir));
      assert.equal(path.resolve(result.entry), path.resolve(outDir, 'server.cjs'));
      assert.ok(existsSync(path.join(outDir, 'server.cjs')), 'server.cjs must be written');
      assert.ok(existsSync(path.join(outDir, 'ragWorker.cjs')), 'ragWorker.cjs must be written for MCP note indexing');
      assert.ok(existsSync(path.join(outDir, 'bundle-manifest.json')), 'the bundle manifest must be written');
      assert.equal(existsSync(path.join(outDir, 'sql-wasm.wasm')), false, 'retired sql-wasm.wasm must not be copied');
      assert.ok(
        existsSync(path.join(outDir, 'node_modules', 'sqlite-vec', 'package.json')),
        'sqlite-vec must be copied into the bundle',
      );
      assert.ok(result.sqlitePackages.includes('sqlite-vec'));

      const manifest = JSON.parse(readFileSync(path.join(outDir, 'bundle-manifest.json'), 'utf8'));
      assert.equal(manifest.schemaVersion, 2);
      assert.equal(manifest.runtimeEntry, 'server.cjs');
      assert.equal(manifest.workerFile, 'ragWorker.cjs');
      assert.equal(manifest.sourceEntry, 'bin/paperquay-mcp.cjs');
      assert.equal(manifest.sourceWorkerEntry, 'electron/backend/ragWorker.cjs');
      assert.match(manifest.sourceGraphSha256, /^[0-9a-f]{64}$/);
      assert.equal(manifest.inputFileCount, manifest.sourceFiles.length);
      assert.ok(manifest.sourceFiles.includes('bin/paperquay-mcp.cjs'));
      assert.ok(manifest.sourceFiles.includes('electron/backend/ragWorker.cjs'));
      assert.ok(manifest.sourceFiles.includes('electron/mcp/knowledgeMcpService.cjs'));
      assert.ok(manifest.sourceFiles.every((file: string) => !file.includes('node_modules')));
      assert.deepEqual(auditMcpBundle({ root: projectRoot, outDir }), []);
      assert.deepEqual(verifyInstalledMcpBundle({ bundleDir: outDir }), []);
      assert.equal(manifest.toolCount, require('../electron/mcp/mcpTools.cjs').TOOLS.length);
      assert.equal(manifest.version, JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version);
      assert.match(manifest.entrySha256, /^[0-9a-f]{64}$/);
      assert.match(manifest.workerSha256, /^[0-9a-f]{64}$/);
      const serverSource = readFileSync(path.join(outDir, 'server.cjs'), 'utf8');
      const workerSource = readFileSync(path.join(outDir, 'ragWorker.cjs'), 'utf8');
      assert.equal(serverSource.includes('node_modules/electron/index.js'), false);
      assert.equal(serverSource.includes('Downloading Electron binary'), false);
      assert.equal(workerSource.includes('node_modules/electron/index.js'), false);
      assert.equal(workerSource.includes('Downloading Electron binary'), false);

      // M1 acceptance: bundled MCP server with legacy enc:v1: secretsEncrypted must not pollute stdout or spawn electron install.js.
      const dataDir = path.join(outDir, 'isolated-data');
      mkdirSync(path.join(dataDir, '.settings'), { recursive: true });
      writeFileSync(
        path.join(dataDir, '.settings', 'paperquay.config.json'),
        JSON.stringify({
          version: 2,
          revision: 1,
          settings: {},
          zoteroLocalDataDir: '',
          leftSidebarCollapsed: false,
          secretsEncrypted: 'enc:v1:ZmFrZS1sZWdhY3ktY2lwaGVydGV4dA==',
          updatedAt: Date.now(),
        }),
        'utf8',
      );
      const rpcLines = await new Promise<string[]>((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(outDir, 'server.cjs'), '--data-dir', dataDir], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`MCP server timed out. stdout=${stdout} stderr=${stderr}`));
        }, 10000);
        child.once('close', code => {
          clearTimeout(timer);
          const lines = stdout.split(/\r?\n/).filter(line => line.trim());
          if (lines.length >= 2) resolve(lines);
          else reject(new Error(`MCP closed early (${code}): ${stderr}`));
        });
        child.stdin.on('error', reject);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
          if (lines.length >= 2) {
            child.stdin.end();
            child.kill();
          }
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`,
        );
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_knowledge_base', arguments: { query: 'test' } } })}\n`,
        );
      });

      assert.equal(rpcLines.length >= 2, true);
      for (const line of rpcLines) {
        const parsed = JSON.parse(line);
        assert.equal(parsed.jsonrpc, '2.0');
      }
    } finally {
      removeScratchRoot(outDir);
    }
  },
);
