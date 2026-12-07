import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const {
  auditMcpBundle,
  buildMcpBundleManifest,
  collectSourceFilesFromMetafiles,
  computeSourceGraphSha256,
  readMcpBundleManifest,
  writeMcpBundleManifest,
  verifyInstalledMcpBundle,
} = require('../electron/mcpBundleManifest.cjs');

/**
 * D3-13：bundle manifest 必须阻止 stale bundle 被打包。
 * 用临时目录模拟 repo 根 + packaging/mcp，不触碰真实打包产物或用户数据。
 */

function createFixture() {
  const root = path.join(tmpdir(), `paperquay-mcp-manifest-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const bundleDir = path.join(root, 'packaging', 'mcp');
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'paperquay-fixture', version: '1.2.3' }));
  writeFileSync(path.join(root, 'bin', 'paperquay-mcp.cjs'), "'use strict';\n// entry\n");
  writeFileSync(path.join(bundleDir, 'server.cjs'), "'use strict';\n// server\n");
  writeFileSync(path.join(bundleDir, 'ragWorker.cjs'), "'use strict';\n// worker\n");
  return { root, bundleDir };
}

test('a fresh MCP bundle passes the manifest audit', () => {
  const { root, bundleDir } = createFixture();
  try {
    const manifest = writeMcpBundleManifest({ root, outDir: bundleDir });
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.name, 'paperquay-mcp');
    assert.equal(manifest.runtimeEntry, 'server.cjs');
    assert.equal(manifest.workerFile, 'ragWorker.cjs');
    assert.equal(manifest.sourceEntry, 'bin/paperquay-mcp.cjs');
    assert.equal(manifest.sourceWorkerEntry, 'electron/backend/ragWorker.cjs');
    assert.deepEqual(manifest.sourceFiles, ['bin/paperquay-mcp.cjs']);
    assert.equal(manifest.inputFileCount, 1);
    assert.match(manifest.sourceGraphSha256, /^[0-9a-f]{64}$/);
    assert.equal(manifest.version, '1.2.3');
    assert.equal(manifest.toolCount, TOOLS.length);
    assert.deepEqual(auditMcpBundle({ root, outDir: bundleDir }), []);
    assert.deepEqual(readMcpBundleManifest({ root, outDir: bundleDir }), manifest);

    const stored = JSON.parse(readFileSync(path.join(bundleDir, 'bundle-manifest.json'), 'utf8'));
    assert.deepEqual(stored, manifest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stale bundle is rejected when the source entry or outputs changed', () => {
  const { root, bundleDir } = createFixture();
  try {
    writeMcpBundleManifest({ root, outDir: bundleDir });

    appendFileSync(path.join(root, 'bin', 'paperquay-mcp.cjs'), '// changed after bundling\n');
    let problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /source entry changed/.test(problem)), problems.join('\n'));

    writeFileSync(path.join(root, 'bin', 'paperquay-mcp.cjs'), "'use strict';\n// entry\n");
    appendFileSync(path.join(bundleDir, 'server.cjs'), '// tampered\n');
    problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /server\.cjs does not match/.test(problem)), problems.join('\n'));

    writeFileSync(path.join(bundleDir, 'server.cjs'), "'use strict';\n// server\n");
    appendFileSync(path.join(bundleDir, 'ragWorker.cjs'), '// tampered\n');
    problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /ragWorker\.cjs does not match/.test(problem)), problems.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bundle missing the worker or manifest is rejected', () => {
  const { root, bundleDir } = createFixture();
  try {
    let problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /missing bundle-manifest\.json/.test(problem)), problems.join('\n'));

    writeMcpBundleManifest({ root, outDir: bundleDir });
    rmSync(path.join(bundleDir, 'ragWorker.cjs'));
    problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /missing ragWorker\.cjs/.test(problem)), problems.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a version bump without rebundling is rejected', () => {
  const { root, bundleDir } = createFixture();
  try {
    writeMcpBundleManifest({ root, outDir: bundleDir });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'paperquay-fixture', version: '1.2.4' }));
    const problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => /does not match package\.json 1\.2\.4/.test(problem)), problems.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a tool-count drift is rejected even when the hashes still match', () => {
  const { root, bundleDir } = createFixture();
  try {
    writeMcpBundleManifest({ root, outDir: bundleDir });
    const manifestPath = path.join(bundleDir, 'bundle-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.toolCount = 27;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const problems = auditMcpBundle({ root, outDir: bundleDir });
    assert.ok(problems.some((problem) => new RegExp(`bundle exposes 27 tools, source exposes ${TOOLS.length}`).test(problem)), problems.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source graph hashing is deterministic and covers paths and file contents', () => {
  const { root, bundleDir } = createFixture();
  try {
    const worker = 'electron/backend/ragWorker.cjs';
    mkdirSync(path.join(root, 'electron/backend'), { recursive: true });
    writeFileSync(path.join(root, worker), '// source worker');
    const entry = 'bin/paperquay-mcp.cjs';
    const inputs = [entry, worker];
    const expected = createHash('sha256');
    for (const file of inputs) {
      const fileHash = createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex');
      expected.update(`${file}\0${fileHash}\n`);
    }
    assert.equal(computeSourceGraphSha256(root, [worker, entry.replaceAll('/', '\\'), entry]), expected.digest('hex'));
    const manifest = buildMcpBundleManifest({ root, outDir: bundleDir });
    assert.deepEqual(manifest.sourceFiles, inputs);
    assert.equal(manifest.inputFileCount, 2);
    rmSync(path.join(root, worker));
    assert.equal(computeSourceGraphSha256(root, inputs), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('metafiles collect both source graphs and exclude packages, namespaces and external paths', () => {
  const root = path.resolve('fixture-root');
  const entry = 'bin/paperquay-mcp.cjs';
  const worker = 'electron/backend/ragWorker.cjs';
  assert.deepEqual(collectSourceFilesFromMetafiles(root, [
    { inputs: {
      [path.join(root, entry)]: {},
      'electron\\mcp\\knowledgeMcpService.cjs': {},
      'node_modules/sql.js/dist/sql-wasm.js': {},
      'nested/node_modules/package/index.js': {},
      'virtual:generated': {},
      '<stdin>': {},
      '../outside.cjs': {},
      [path.resolve(root, '..', 'outside.cjs')]: {},
    } },
    { inputs: { [entry]: {}, [worker]: {} } },
    undefined,
  ]), ['<stdin>', entry, worker, 'electron/mcp/knowledgeMcpService.cjs']);
  for (const invalid of ['../outside.cjs', 'bin/../outside.cjs', 'node_modules/pkg/a.js', 'virtual:code', path.resolve(root, '..', 'outside.cjs')]) {
    assert.throws(() => computeSourceGraphSha256(root, [invalid]), /source path/);
  }
});

test('a transitive source change or missing file is rejected without changing the entry', () => {
  const { root, bundleDir } = createFixture();
  const source = 'electron/mcp/knowledgeMcpService.cjs';
  try {
    mkdirSync(path.join(root, 'electron/mcp'), { recursive: true });
    writeFileSync(path.join(root, source), '// service');
    const manifest = writeMcpBundleManifest({ root, outDir: bundleDir, sourceFiles: ['bin/paperquay-mcp.cjs', source] });
    assert.deepEqual(auditMcpBundle({ root, outDir: bundleDir }), []);
    appendFileSync(path.join(root, source), '\n// changed');
    assert.equal(buildMcpBundleManifest({ root, outDir: bundleDir }).entrySha256, manifest.entrySha256);
    assert.match(auditMcpBundle({ root, outDir: bundleDir }).join('\n'), /dependency graph changed.*npm run mcp:bundle/);
    rmSync(path.join(root, source));
    assert.match(auditMcpBundle({ root, outDir: bundleDir }).join('\n'), /missing sourceFiles: electron\/mcp\/knowledgeMcpService.cjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('manifest source arrays, input counts, paths and schema v2 metadata are validated', () => {
  const { root, bundleDir } = createFixture();
  try {
    const manifest = writeMcpBundleManifest({ root, outDir: bundleDir });
    const cases = [
      { inputFileCount: 42 },
      { sourceFiles: undefined },
      { sourceFiles: [] },
      { sourceFiles: ['../outside.cjs'] },
      { sourceFiles: [123] },
      { sourceFiles: ['bin/paperquay-mcp.cjs', 'bin/paperquay-mcp.cjs'], inputFileCount: 2 },
      { schemaVersion: 1 },
      { name: 'other' },
      { runtimeEntry: '../server.cjs' },
      { workerFile: '../ragWorker.cjs' },
      { sourceEntry: 'other.cjs' },
      { sourceWorkerEntry: 'other.cjs' },
      { sourceGraphSha256: 'bad' },
    ];
    for (const changed of cases) {
      writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({ ...manifest, ...changed }));
      assert.ok(auditMcpBundle({ root, outDir: bundleDir }).length > 0, JSON.stringify(changed));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installed bundles verify without repository sources and detect output or asset damage', () => {
  const { root, bundleDir } = createFixture();
  try {
    const manifest = writeMcpBundleManifest({ root, outDir: bundleDir });
    writeFileSync(path.join(bundleDir, 'sql-wasm.wasm'), 'wasm');
    mkdirSync(path.join(bundleDir, 'node_modules/sqlite-vec'), { recursive: true });
    writeFileSync(path.join(bundleDir, 'node_modules/sqlite-vec/package.json'), '{}');
    rmSync(path.join(root, 'bin'), { recursive: true });
    rmSync(path.join(root, 'package.json'));
    assert.deepEqual(verifyInstalledMcpBundle({ bundleDir }), []);
    for (const file of ['server.cjs', 'ragWorker.cjs']) {
      const original = readFileSync(path.join(bundleDir, file));
      appendFileSync(path.join(bundleDir, file), '// tampered');
      assert.ok(verifyInstalledMcpBundle({ bundleDir }).some((problem: string) => problem.includes(`${file} does not match`)));
      writeFileSync(path.join(bundleDir, file), original);
      rmSync(path.join(bundleDir, file));
      assert.ok(verifyInstalledMcpBundle({ bundleDir }).some((problem: string) => problem.includes(`missing ${file}`)));
      writeFileSync(path.join(bundleDir, file), original);
    }
    for (const asset of ['sql-wasm.wasm', 'node_modules/sqlite-vec/package.json']) {
      const original = readFileSync(path.join(bundleDir, asset));
      rmSync(path.join(bundleDir, asset));
      assert.ok(verifyInstalledMcpBundle({ bundleDir }).some((problem: string) => problem.includes(asset)));
      writeFileSync(path.join(bundleDir, asset), original);
    }
    const manifestPath = path.join(bundleDir, 'bundle-manifest.json');
    for (const invalid of ['null', '[]', '{broken', JSON.stringify({ ...manifest, runtimeEntry: '../server.cjs' }), JSON.stringify({ ...manifest, workerFile: '../ragWorker.cjs' }), JSON.stringify({ ...manifest, schemaVersion: 1 })]) {
      writeFileSync(manifestPath, invalid);
      assert.ok(verifyInstalledMcpBundle({ bundleDir }).length > 0, invalid);
    }
    rmSync(manifestPath);
    assert.match(verifyInstalledMcpBundle({ bundleDir }).join('\n'), /missing bundle-manifest.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
