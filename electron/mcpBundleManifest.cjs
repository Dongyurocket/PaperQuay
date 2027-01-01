'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MCP_BUNDLE_MANIFEST_FILE = 'bundle-manifest.json';
const MCP_BUNDLE_SCHEMA_VERSION = 2;
const MCP_BUNDLE_SOURCE_ENTRY = 'bin/paperquay-mcp.cjs';
const MCP_BUNDLE_SOURCE_WORKER_ENTRY = 'electron/backend/ragWorker.cjs';
const MCP_BUNDLE_SOURCE_CLI_ENTRY = 'bin/paperquay-cli.cjs';
const MCP_BUNDLE_SERVER_FILE = 'server.cjs';
const MCP_BUNDLE_WORKER_FILE = 'ragWorker.cjs';
const MCP_BUNDLE_CLI_FILE = 'cli.cjs';

/** @typedef {{ root?: string, outDir?: string, sourceFiles?: string[] }} BundleOptions */

/**
 * Deterministic ASCII/codepoint sort comparator (locale-independent).
 * Matches `electron/shared/mcpClientDiagnostics.cjs` and `electron/core/operationCatalog.cjs`.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareCodepoint(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Compute SHA-256 over sorted unique tool names joined by `\n`.
 * @param {readonly string[]} toolNames
 * @returns {string}
 */
function computeToolNamesHash(toolNames) {
  const sorted = [...new Set((Array.isArray(toolNames) ? toolNames : []).map((n) => String(n)))].sort(
    compareCodepoint,
  );
  return crypto.createHash('sha256').update(sorted.join('\n'), 'utf8').digest('hex');
}

/** @param {string} filePath */
function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** @param {string} root */
function readPackageVersion(root) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return String(packageJson.version ?? '');
}

/**
 * Build deterministic tool list, SHA-256 hash, and profile summary (`full` + `core`) from `mcpTools.cjs`.
 */
function currentToolCatalogSummary() {
  const { TOOLS, TOOL_ANNOTATIONS, getToolsForProfile } = require('./mcp/mcpTools.cjs');
  /** @param {Array<{ name: string }>} list */
  const summarize = (list) => {
    const toolNames = [...new Set(list.map((tool) => String(tool.name)))].sort(compareCodepoint);
    const toolNamesHash = computeToolNamesHash(toolNames);
    let readOnlyCount = 0;
    for (const name of toolNames) {
      if (TOOL_ANNOTATIONS?.[name]?.readOnlyHint === true) {
        readOnlyCount += 1;
      }
    }
    const writeCount = toolNames.length - readOnlyCount;
    return {
      toolCount: toolNames.length,
      readOnlyCount,
      writeCount,
      toolNames,
      toolNamesHash,
    };
  };

  const full = summarize(TOOLS);
  const coreTools = typeof getToolsForProfile === 'function' ? getToolsForProfile('core') : [];
  const core = summarize(coreTools);

  return {
    toolCount: full.toolCount,
    readOnlyCount: full.readOnlyCount,
    writeCount: full.writeCount,
    toolNames: full.toolNames,
    toolNamesHash: full.toolNamesHash,
    profiles: {
      full,
      core,
    },
  };
}

/** @param {string} root @param {string} [outDir] */
function resolveBundleDir(root, outDir) {
  return outDir ? path.resolve(outDir) : path.join(path.resolve(root), 'packaging', 'mcp');
}

/** Normalize an input before resolving it so traversal cannot be hidden by resolve().
 * @param {string} root @param {string} filePath
 */
function normalizeSourcePath(root, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    throw new Error(`invalid source path ${String(filePath)}`);
  }
  const portablePath = filePath.replace(/\\/g, '/');
  const segments = portablePath.split('/');
  if (segments.includes('..') || segments.includes('node_modules')
    || portablePath.replace(/^[A-Za-z]:\//, '').includes(':')) {
    throw new Error(`invalid source path ${filePath}`);
  }
  const relative = path.relative(path.resolve(root), path.resolve(root, portablePath)).replace(/\\/g, '/');
  if (!relative || relative.split('/').includes('..') || path.isAbsolute(relative)
    || /^[A-Za-z]:/.test(relative)) {
    throw new Error(`source path escapes root: ${filePath}`);
  }
  return relative;
}

/** @param {string} root @param {string[]} sourceFiles */
function normalizeSourceFiles(root, sourceFiles) {
  return [...new Set(sourceFiles.map((file) => normalizeSourcePath(root, file)))].sort();
}

/** Return null when a source file is missing. Invalid paths throw.
 * @param {string} root @param {string[]} sourceFiles
 * @returns {string | null}
 */
function computeSourceGraphSha256(root, sourceFiles) {
  const hash = crypto.createHash('sha256');
  for (const relative of normalizeSourceFiles(root, sourceFiles)) {
    const absolute = path.resolve(root, relative);
    if (!fs.existsSync(absolute)) return null;
    hash.update(`${relative}\0${sha256File(absolute)}\n`);
  }
  return hash.digest('hex');
}

/** @param {string} root
 * @param {Array<{ inputs: Record<string, unknown> } | undefined>} metafiles
 * @returns {string[]}
 */
function collectSourceFilesFromMetafiles(root, metafiles) {
  const files = new Set();
  for (const metafile of metafiles) {
    for (const input of Object.keys(metafile?.inputs ?? {})) {
      try {
        files.add(normalizeSourcePath(root, input));
      } catch {
        // External packages, virtual namespaces and out-of-repository inputs.
      }
    }
  }
  return [...files].sort();
}

/** Generate a manifest after server.cjs and ragWorker.cjs (and optional cli.cjs) have been written.
 * @param {BundleOptions} [options]
 */
function buildMcpBundleManifest({ root, outDir, sourceFiles } = {}) {
  const resolvedRoot = path.resolve(root ?? path.join(__dirname, '..'));
  const bundleDir = resolveBundleDir(resolvedRoot, outDir);
  const defaultFiles = [MCP_BUNDLE_SOURCE_ENTRY];
  if (fs.existsSync(path.join(resolvedRoot, MCP_BUNDLE_SOURCE_WORKER_ENTRY))) {
    defaultFiles.push(MCP_BUNDLE_SOURCE_WORKER_ENTRY);
  }
  const hasCliSource = fs.existsSync(path.join(resolvedRoot, MCP_BUNDLE_SOURCE_CLI_ENTRY));
  const cliBundlePath = path.join(bundleDir, MCP_BUNDLE_CLI_FILE);
  const hasCliBundle = fs.existsSync(cliBundlePath);
  if (hasCliSource && hasCliBundle) {
    defaultFiles.push(MCP_BUNDLE_SOURCE_CLI_ENTRY);
  }
  const inputs = normalizeSourceFiles(resolvedRoot, sourceFiles ?? defaultFiles);
  if (inputs.length === 0) throw new Error('MCP sourceFiles must contain at least one input');
  const sourceGraphSha256 = computeSourceGraphSha256(resolvedRoot, inputs);
  if (sourceGraphSha256 === null) throw new Error('MCP sourceFiles contains a missing source file');
  const catalog = currentToolCatalogSummary();
  return {
    schemaVersion: MCP_BUNDLE_SCHEMA_VERSION,
    name: 'paperquay-mcp',
    version: readPackageVersion(resolvedRoot),
    runtimeEntry: MCP_BUNDLE_SERVER_FILE,
    workerFile: MCP_BUNDLE_WORKER_FILE,
    sourceEntry: MCP_BUNDLE_SOURCE_ENTRY,
    sourceWorkerEntry: MCP_BUNDLE_SOURCE_WORKER_ENTRY,
    ...(hasCliBundle ? {
      cliEntry: MCP_BUNDLE_CLI_FILE,
      ...(hasCliSource ? {
        sourceCliEntry: MCP_BUNDLE_SOURCE_CLI_ENTRY,
        cliEntrySha256: sha256File(path.join(resolvedRoot, MCP_BUNDLE_SOURCE_CLI_ENTRY)),
      } : {}),
      cliSha256: sha256File(cliBundlePath),
    } : {}),
    entrySha256: sha256File(path.join(resolvedRoot, MCP_BUNDLE_SOURCE_ENTRY)),
    sourceGraphSha256,
    inputFileCount: inputs.length,
    sourceFiles: inputs,
    serverSha256: sha256File(path.join(bundleDir, MCP_BUNDLE_SERVER_FILE)),
    workerSha256: sha256File(path.join(bundleDir, MCP_BUNDLE_WORKER_FILE)),
    toolCount: catalog.toolCount,
    readOnlyCount: catalog.readOnlyCount,
    writeCount: catalog.writeCount,
    toolNames: catalog.toolNames,
    toolNamesHash: catalog.toolNamesHash,
    profiles: catalog.profiles,
  };
}

/** @param {BundleOptions} [options] */
function writeMcpBundleManifest({ root, outDir, sourceFiles } = {}) {
  const bundleDir = resolveBundleDir(root ?? path.join(__dirname, '..'), outDir);
  const manifest = buildMcpBundleManifest({ root, outDir, sourceFiles });
  fs.writeFileSync(path.join(bundleDir, MCP_BUNDLE_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** @param {BundleOptions} [options] @returns {Record<string, unknown>} */
function readMcpBundleManifest({ root, outDir } = {}) {
  const bundleDir = resolveBundleDir(root ?? path.join(__dirname, '..'), outDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, MCP_BUNDLE_MANIFEST_FILE), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('bundle manifest must be a JSON object');
  }
  return manifest;
}

// Build marker strings dynamically so bundling this verifier into `cli.cjs`
// (for `pq doctor env`) does not self-match its own forbidden-marker scan.
const FORBIDDEN_MCP_BUNDLE_MARKERS = Object.freeze([
  ['node_modules', 'electron', 'index.js'].join('/'),
  ['Downloading', 'Electron', 'binary'].join(' '),
  ['node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs'].join('/'),
  ['node_modules', 'pdfjs-dist', 'build', 'pdf.mjs'].join('/'),
]);

/** @param {string} bundleDir @param {Record<string, unknown>} manifest
 * @returns {string[]}
 */
function auditRuntimeFiles(bundleDir, manifest) {
  const problems = [];
  if (manifest.schemaVersion !== MCP_BUNDLE_SCHEMA_VERSION) {
    problems.push(`bundle manifest schema ${String(manifest.schemaVersion)} is not supported`);
  }
  if (manifest.name !== 'paperquay-mcp') problems.push('bundle manifest name must be paperquay-mcp');
  /** @type {Array<[string, string, string]>} */
  const runtimeChecks = [
    ['runtimeEntry', MCP_BUNDLE_SERVER_FILE, 'serverSha256'],
    ['workerFile', MCP_BUNDLE_WORKER_FILE, 'workerSha256'],
  ];
  if (manifest.cliEntry || manifest.cliSha256) {
    runtimeChecks.push(['cliEntry', MCP_BUNDLE_CLI_FILE, 'cliSha256']);
  }
  for (const [field, file, hashField] of runtimeChecks) {
    // Only these fixed local filenames may be opened, regardless of manifest input.
    if (manifest[field] !== file) problems.push(`bundle manifest ${field} must be ${file}`);
    try {
      const filePath = path.join(bundleDir, file);
      const rawBuffer = fs.readFileSync(filePath);
      if (crypto.createHash('sha256').update(rawBuffer).digest('hex') !== manifest[hashField]) {
        problems.push(`${file} does not match the manifest (stale or modified bundle); run "npm run mcp:bundle"`);
      }
      const sourceText = rawBuffer.toString('utf8');
      for (const marker of FORBIDDEN_MCP_BUNDLE_MARKERS) {
        if (sourceText.includes(marker)) {
          problems.push(`${file} embeds forbidden bundle marker "${marker}"; run "npm run mcp:bundle"`);
        }
      }
    } catch (error) {
      problems.push(`missing ${file} or unreadable runtime file: ${String(error)}`);
    }
  }
  return problems;
}

/** Verify an installed bundle using only its packaged files.
 * @param {{ bundleDir: string }} options @returns {string[]}
 */
function verifyInstalledMcpBundle({ bundleDir }) {
  try {
    const manifest = readMcpBundleManifest({ outDir: bundleDir });
    const problems = auditRuntimeFiles(bundleDir, manifest);
    for (const asset of ['node_modules/sqlite-vec/package.json']) {
      try {
        if (!fs.statSync(path.join(bundleDir, asset)).isFile()) throw new Error('expected a file');
      } catch {
        problems.push(`missing required runtime asset ${asset}`);
      }
    }
    return problems;
  } catch (error) {
    return [`missing bundle-manifest.json or bundle manifest is unreadable: ${String(error)}`];
  }
}

/** Compare the manifest with repository sources and bundled outputs.
 * @param {BundleOptions} [options] @returns {string[]}
 */
function auditMcpBundle({ root, outDir } = {}) {
  const resolvedRoot = path.resolve(root ?? path.join(__dirname, '..'));
  const bundleDir = resolveBundleDir(resolvedRoot, outDir);
  /** @type {string[]} */
  const problems = [];
  try {
    const manifest = readMcpBundleManifest({ outDir: bundleDir });
    problems.push(...auditRuntimeFiles(bundleDir, manifest));
    for (const [field, expected] of [
      ['sourceEntry', MCP_BUNDLE_SOURCE_ENTRY],
      ['sourceWorkerEntry', MCP_BUNDLE_SOURCE_WORKER_ENTRY],
    ]) {
      if (manifest[field] !== expected) problems.push(`bundle manifest ${field} must be ${expected}`);
    }
    if (manifest.entrySha256 !== sha256File(path.join(resolvedRoot, MCP_BUNDLE_SOURCE_ENTRY))) {
      problems.push('MCP source entry changed after bundling (stale bundle); run "npm run mcp:bundle"');
    }
    const cliSourcePath = path.join(resolvedRoot, MCP_BUNDLE_SOURCE_CLI_ENTRY);
    const hasCliSource = fs.existsSync(cliSourcePath);
    const manifestDeclaresCli = Boolean(manifest.cliEntry || manifest.cliSha256 || manifest.sourceCliEntry || manifest.cliEntrySha256);
    if (hasCliSource || manifestDeclaresCli) {
      if (manifest.sourceCliEntry !== MCP_BUNDLE_SOURCE_CLI_ENTRY) {
        problems.push(`bundle manifest sourceCliEntry must be ${MCP_BUNDLE_SOURCE_CLI_ENTRY}; run "npm run mcp:bundle"`);
      }
      if (!manifest.cliEntry && !manifest.cliSha256) {
        problems.push(`bundle manifest is missing ${MCP_BUNDLE_CLI_FILE} / cliSha256; run "npm run mcp:bundle"`);
      } else if (typeof manifest.cliSha256 !== 'string' || !manifest.cliSha256) {
        problems.push('bundle manifest is missing cliSha256; run "npm run mcp:bundle"');
      }
      if (hasCliSource) {
        const currentCliEntrySha = sha256File(cliSourcePath);
        if (typeof manifest.cliEntrySha256 === 'string' && manifest.cliEntrySha256 && manifest.cliEntrySha256 !== currentCliEntrySha) {
          problems.push('CLI source entry changed after bundling (stale bundle); run "npm run mcp:bundle"');
        }
      } else {
        problems.push(`missing CLI source entry ${MCP_BUNDLE_SOURCE_CLI_ENTRY}`);
      }
    }
    const version = readPackageVersion(resolvedRoot);
    if (manifest.version !== version) {
      problems.push(`bundle version ${String(manifest.version)} does not match package.json ${version}`);
    }
    const catalog = currentToolCatalogSummary();
    if (manifest.toolCount !== catalog.toolCount) {
      problems.push(`bundle exposes ${String(manifest.toolCount)} tools, source exposes ${catalog.toolCount}`);
    }
    if (Array.isArray(manifest.toolNames)) {
      const manifestNames = manifest.toolNames.map(String);
      if (JSON.stringify(manifestNames) !== JSON.stringify(catalog.toolNames)) {
        problems.push('bundle manifest toolNames drifted from current MCP tool registry; run "npm run mcp:bundle"');
      }
    }
    if (typeof manifest.toolNamesHash === 'string' && manifest.toolNamesHash && manifest.toolNamesHash !== catalog.toolNamesHash) {
      problems.push('bundle manifest toolNamesHash drifted from current MCP tool registry; run "npm run mcp:bundle"');
    }
    if (!Array.isArray(manifest.sourceFiles) || manifest.sourceFiles.length === 0) {
      problems.push('bundle manifest sourceFiles must be a nonempty array');
      return problems;
    }
    if (manifest.inputFileCount !== manifest.sourceFiles.length) {
      problems.push('bundle manifest inputFileCount does not match sourceFiles.length');
    }
    const inputs = normalizeSourceFiles(resolvedRoot, manifest.sourceFiles);
    if (JSON.stringify(inputs) !== JSON.stringify(manifest.sourceFiles)) {
      problems.push('bundle manifest sourceFiles must be unique, sorted POSIX relative paths');
    }
    const missing = inputs.filter((file) => !fs.existsSync(path.join(resolvedRoot, file)));
    if (missing.length > 0) {
      problems.push(`missing sourceFiles: ${missing.join(', ')}; run "npm run mcp:bundle"`);
    } else {
      if (hasCliSource && !inputs.includes(MCP_BUNDLE_SOURCE_CLI_ENTRY)) {
        problems.push(`bundle manifest sourceFiles is missing ${MCP_BUNDLE_SOURCE_CLI_ENTRY} (stale bundle); run "npm run mcp:bundle"`);
      }
      if (computeSourceGraphSha256(resolvedRoot, inputs) !== manifest.sourceGraphSha256) {
        problems.push('MCP source dependency graph changed after bundling (stale bundle); run "npm run mcp:bundle"');
      }
    }
  } catch (error) {
    problems.push(`MCP bundle audit failed (missing bundle-manifest.json, unreadable manifest or source): ${String(error)}`);
  }
  return problems;
}

module.exports = {
  MCP_BUNDLE_MANIFEST_FILE,
  MCP_BUNDLE_SCHEMA_VERSION,
  MCP_BUNDLE_SOURCE_ENTRY,
  MCP_BUNDLE_SOURCE_WORKER_ENTRY,
  MCP_BUNDLE_SOURCE_CLI_ENTRY,
  MCP_BUNDLE_SERVER_FILE,
  MCP_BUNDLE_WORKER_FILE,
  MCP_BUNDLE_CLI_FILE,
  computeToolNamesHash,
  currentToolCatalogSummary,
  computeSourceGraphSha256,
  collectSourceFilesFromMetafiles,
  buildMcpBundleManifest,
  createMcpBundleManifest: buildMcpBundleManifest,
  writeMcpBundleManifest,
  readMcpBundleManifest,
  auditMcpBundle,
  verifyInstalledMcpBundle,
};
