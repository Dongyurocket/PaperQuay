import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const {
  PDFJS_RESOURCES_DIR_NAME,
  formatPdfJsAssetDirUrl,
  resolvePdfJsAssetRoot,
  resolvePdfJsModulePath,
  resolvePdfJsRuntime,
} = require('../electron/pdfJsAssets.cjs');
const {
  WRITE_SCOPES,
  emptyState,
  externalWriteRevisions,
  LEGACY_MARKER_FILE,
  readExternalWriteMarker,
  recordExternalWrite,
} = require('../electron/backend/externalWriteMarker.cjs');
const { collectBackupSources, normalizeOptions } = require('../electron/backend/backupSources.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  SECRET_KEYS,
  SETTING_KEYS,
  buildPublicAppSettings,
  normalizeSettingsPatch,
} = require('../src/shared/appSettingsContract.cjs');

const WORK_ROOT = path.resolve('.tmp-work', 'gate0-runtime-test');
const SUITE_ROOT = path.join(WORK_ROOT, `pdfjs-runtime-${process.pid}-${Date.now()}`);

function createFakePdfJsRoot(rootDir: string, options: { moduleRelPath?: string; includeAssets?: boolean } = {}) {
  const moduleRelPath = options.moduleRelPath ?? path.join('legacy', 'build', 'pdf.mjs');
  const includeAssets = options.includeAssets !== false;
  const modulePath = path.join(rootDir, moduleRelPath);
  mkdirSync(path.dirname(modulePath), { recursive: true });
  writeFileSync(modulePath, 'export const fake = true;\n', 'utf8');
  if (includeAssets) {
    mkdirSync(path.join(rootDir, 'cmaps'), { recursive: true });
    mkdirSync(path.join(rootDir, 'standard_fonts'), { recursive: true });
    mkdirSync(path.join(rootDir, 'image_decoders'), { recursive: true });
  }
  return { rootDir, modulePath };
}

test.after(() => {
  rmSync(SUITE_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    // Clean parent folder if empty (another test file may share .tmp-work/gate0-runtime-test).
    rmdirSync(WORK_ROOT);
  } catch {
    // Non-empty or already removed.
  }
});

test('resolvePdfJsRuntime enforces priority: PAPERQUAY_PDFJS_ROOT > packaged resources > sibling > mcp-runtime > dev', () => {
  const caseRoot = path.join(SUITE_ROOT, 'priority');
  const envRoot = createFakePdfJsRoot(path.join(caseRoot, 'env-pdfjs'));
  const packagedResources = path.join(caseRoot, 'resources');
  const packagedPdfJs = createFakePdfJsRoot(path.join(packagedResources, PDFJS_RESOURCES_DIR_NAME));
  const siblingBaseDir = path.join(caseRoot, 'bundle-root', 'paperquay-mcp');
  mkdirSync(siblingBaseDir, { recursive: true });
  const siblingPdfJs = createFakePdfJsRoot(path.join(caseRoot, 'bundle-root', 'pdfjs'));
  const dataDir = path.join(caseRoot, 'app-data');
  const mcpRuntimePdfJs = createFakePdfJsRoot(path.join(dataDir, 'mcp-runtime', 'pdfjs'));

  // 1. PAPERQUAY_PDFJS_ROOT takes highest precedence.
  const fromEnv = resolvePdfJsRuntime({
    env: { PAPERQUAY_PDFJS_ROOT: envRoot.rootDir },
    isPackaged: true,
    resourcesPath: packagedResources,
    baseDir: siblingBaseDir,
    dataDir,
  });
  assert.equal(fromEnv.source, 'env');
  assert.equal(fromEnv.assetRoot, path.resolve(envRoot.rootDir));
  assert.equal(fromEnv.pdfModulePath, path.resolve(envRoot.modulePath));
  assert.equal(fromEnv.cmapsDir, path.join(path.resolve(envRoot.rootDir), 'cmaps'));
  assert.equal(fromEnv.standardFontsDir, path.join(path.resolve(envRoot.rootDir), 'standard_fonts'));
  assert.equal(fromEnv.imageDecodersDir, path.join(path.resolve(envRoot.rootDir), 'image_decoders'));
  assert.equal(formatPdfJsAssetDirUrl(fromEnv.cmapsDir), `${fromEnv.cmapsDir}${path.sep}`);

  // 2. isPackaged && resourcesPath beats sibling and mcp-runtime.
  const fromPackaged = resolvePdfJsRuntime({
    env: {},
    isPackaged: true,
    resourcesPath: packagedResources,
    baseDir: siblingBaseDir,
    dataDir,
  });
  assert.equal(fromPackaged.source, 'packaged-resources');
  assert.equal(fromPackaged.pdfModulePath, path.resolve(packagedPdfJs.modulePath));
  assert.equal(fromPackaged.assetRoot, path.resolve(packagedPdfJs.rootDir));

  // 3. Packaged pure Node / MCP sibling directory (baseDir/../pdfjs) beats mcp-runtime & dev.
  const fromSibling = resolvePdfJsRuntime({
    env: {},
    isPackaged: false,
    resourcesPath: null,
    baseDir: siblingBaseDir,
    dataDir,
  });
  assert.equal(fromSibling.source, 'packaged-sibling');
  assert.equal(fromSibling.pdfModulePath, path.resolve(siblingPdfJs.modulePath));
  assert.equal(fromSibling.cmapsDir, path.join(path.resolve(siblingPdfJs.rootDir), 'cmaps'));

  // 4. <dataDir>/mcp-runtime/pdfjs resolves when sibling does not exist.
  const isolatedBaseDir = path.join(caseRoot, 'isolated-base', 'mcp');
  mkdirSync(isolatedBaseDir, { recursive: true });
  const fromMcpRuntime = resolvePdfJsRuntime({
    env: {},
    isPackaged: false,
    resourcesPath: null,
    baseDir: isolatedBaseDir,
    dataDir,
  });
  assert.equal(fromMcpRuntime.source, 'mcp-runtime');
  assert.equal(fromMcpRuntime.pdfModulePath, path.resolve(mcpRuntimePdfJs.modulePath));
  assert.equal(fromMcpRuntime.standardFontsDir, path.join(path.resolve(mcpRuntimePdfJs.rootDir), 'standard_fonts'));

  // 5. Dev fallback locates node_modules/pdfjs-dist with real asset directories.
  const fromDev = resolvePdfJsRuntime({
    env: {},
    isPackaged: false,
    resourcesPath: null,
    baseDir: isolatedBaseDir,
    dataDir: path.join(caseRoot, 'empty-data-dir'),
  });
  assert.equal(fromDev.source, 'dev-node-modules');
  assert.ok(fromDev.pdfModulePath && fromDev.pdfModulePath.endsWith(path.join('legacy', 'build', 'pdf.mjs')));
  assert.ok(fromDev.cmapsDir && fromDev.cmapsDir.endsWith('cmaps'));
  assert.ok(fromDev.standardFontsDir && fromDev.standardFontsDir.endsWith('standard_fonts'));
  assert.ok(fromDev.imageDecodersDir && fromDev.imageDecodersDir.endsWith('image_decoders'));
  assert.equal(
    resolvePdfJsModulePath({ env: {}, isPackaged: false, resourcesPath: null, baseDir: isolatedBaseDir }),
    fromDev.pdfModulePath,
  );

  // 6. Unavailable returns null fields and source='unavailable'.
  const unavailable = resolvePdfJsRuntime({
    env: { PAPERQUAY_PDFJS_ROOT: path.join(caseRoot, 'does-not-exist') },
    isPackaged: false,
    resourcesPath: null,
    baseDir: isolatedBaseDir,
    dataDir: path.join(caseRoot, 'empty-data-dir'),
    disableDevFallback: true,
  });
  assert.deepEqual(unavailable, {
    pdfModulePath: null,
    cmapsDir: null,
    standardFontsDir: null,
    imageDecodersDir: null,
    assetRoot: null,
    source: 'unavailable',
  });

  // 7. resolvePdfJsAssetRoot backward compatibility.
  assert.equal(
    resolvePdfJsAssetRoot({ isPackaged: true, resourcesPath: packagedResources, appDir: path.resolve('electron') }),
    path.join(packagedResources, 'pdfjs'),
  );
  assert.equal(
    resolvePdfJsAssetRoot({ isPackaged: false, resourcesPath: packagedResources, appDir: path.resolve('electron') }),
    path.join(path.resolve('electron'), '..', 'node_modules', 'pdfjs-dist'),
  );
});

test('ELECTRON_RUN_AS_NODE=1 resolves pdfjs runtime cleanly for pdfMetadataCommands and pdfQuality', async () => {
  const caseRoot = path.join(SUITE_ROOT, 'run-as-node');
  mkdirSync(caseRoot, { recursive: true });
  const pdfPath = path.join(caseRoot, 'sample.pdf');
  const doc = await PDFDocument.create();
  doc.setTitle('Runtime Resolution Verification');
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Runtime Resolution Verification', { x: 50, y: 760, size: 18, font });
  page.drawText('DOI 10.1234/runtime.check', { x: 50, y: 730, size: 12, font });
  writeFileSync(pdfPath, Buffer.from(await doc.save()));

  const realPdfJsRoot = path.resolve('node_modules', 'pdfjs-dist');
  const script = `
    const path = require('node:path');
    const { resolvePdfJsRuntime } = require(${JSON.stringify(path.resolve('electron/pdfJsAssets.cjs'))});
    const { createPdfMetadataCommands } = require(${JSON.stringify(path.resolve('electron/backend/pdfMetadataCommands.cjs'))});
    const { withStreamedPdfDocument } = require(${JSON.stringify(path.resolve('electron/backend/pdfQuality.cjs'))});
    const { createPathPolicy } = require(${JSON.stringify(path.resolve('electron/backend/pathPolicy.cjs'))});
    (async () => {
      const runtime = resolvePdfJsRuntime();
      const dataDir = ${JSON.stringify(caseRoot)};
      const appPaths = { dataDir, configPath: path.join(dataDir, 'cfg.json'), mineruCacheDir: path.join(dataDir, 'mineru'), remotePdfDownloadDir: path.join(dataDir, 'dl') };
      const store = { load: () => ({ settings: { storageDir: dataDir }, papers: [] }) };
      const pathPolicy = createPathPolicy({ appPaths, store, approvedReadPaths: new Set(), approvedWritePaths: new Set() });
      const commands = createPdfMetadataCommands({ appPaths, store, pathPolicy });
      const preview = await commands.pdf_read_metadata_preview({ path: ${JSON.stringify(pdfPath)} });
      const streamedPages = await withStreamedPdfDocument(${JSON.stringify(pdfPath)}, async ({ pdfDocument }) => pdfDocument.numPages);
      process.stdout.write(JSON.stringify({
        source: runtime.source,
        hasModule: Boolean(runtime.pdfModulePath),
        hasCmaps: Boolean(runtime.cmapsDir),
        hasFonts: Boolean(runtime.standardFontsDir),
        hasDecoders: Boolean(runtime.imageDecodersDir),
        numPages: preview.numPages,
        detectedDoi: preview.detectedDoi,
        streamedPages,
      }));
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PAPERQUAY_PDFJS_ROOT: realPdfJsRoot,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(child.status, 0, `child failed: ${child.stderr}`);
  const parsed = JSON.parse(child.stdout);
  assert.equal(parsed.source, 'env');
  assert.equal(parsed.hasModule, true);
  assert.equal(parsed.hasCmaps, true);
  assert.equal(parsed.hasFonts, true);
  assert.equal(parsed.hasDecoders, true);
  assert.equal(parsed.numPages, 1);
  assert.equal(parsed.detectedDoi, '10.1234/runtime.check');
  assert.equal(parsed.streamedPages, 1);
});

test('appSettingsContract exposes mcpAllowParallelWrite with default false and boolean normalization', () => {
  assert.equal(SETTING_KEYS.includes('mcpAllowParallelWrite'), true);
  assert.equal(SECRET_KEYS.includes('mcpAllowParallelWrite'), false);

  const defaults = buildPublicAppSettings({
    version: 2,
    revision: 0,
    settings: {},
    secrets: null,
    secretsEncrypted: null,
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 0,
    migratedFromVersion: null,
    changed: false,
  });
  assert.equal(defaults.settings.mcpAllowParallelWrite, false);

  assert.deepEqual(normalizeSettingsPatch({ mcpAllowParallelWrite: true }), { mcpAllowParallelWrite: true });
  assert.deepEqual(normalizeSettingsPatch({ mcpAllowParallelWrite: 'yes' }), { mcpAllowParallelWrite: false });
});

test('externalWriteMarker supports 5 scopes and migrates legacy 3-scope JSON without error', () => {
  assert.deepEqual(WRITE_SCOPES, ['library', 'notes', 'graph', 'rag', 'settings']);
  const blank = emptyState();
  assert.deepEqual(Object.keys(blank).sort(), ['graph', 'library', 'notes', 'rag', 'settings', 'version']);

  const markerDir = path.join(SUITE_ROOT, 'marker-legacy');
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(
    path.join(markerDir, LEGACY_MARKER_FILE),
    JSON.stringify({
      version: 1,
      library: { revision: 3, updatedAt: 100, source: 'legacy' },
      notes: { revision: 2, updatedAt: 200, source: 'legacy' },
      graph: { revision: 1, updatedAt: 300, source: 'legacy' },
    }),
    'utf8',
  );

  const readLegacy = readExternalWriteMarker(markerDir);
  assert.equal(readLegacy.status, 'known');
  assert.equal(readLegacy.state.library.revision, 3);
  assert.equal(readLegacy.state.rag.revision, 0);
  assert.equal(readLegacy.state.settings.revision, 0);

  const afterRag = recordExternalWrite(markerDir, 'rag', { source: 'mcp', at: 400 });
  assert.equal(afterRag.rag.revision, 1);
  assert.equal(afterRag.library.revision, 3);
  assert.equal(afterRag.settings.revision, 0);

  const afterSettings = recordExternalWrite(markerDir, 'settings', { source: 'cli', at: 500 });
  assert.equal(afterSettings.settings.revision, 1);
  assert.equal(afterSettings.rag.revision, 1);
  assert.deepEqual(externalWriteRevisions(afterSettings), {
    library: 3,
    notes: 2,
    graph: 1,
    rag: 1,
    settings: 1,
  });
});

test('backupSources excludeSecretsForAgent skips resolveReaderConfigSecrets, strips SECRET_KEYS, and omits renderer state', async () => {
  const dataDir = path.join(SUITE_ROOT, 'backup-agent');
  mkdirSync(path.join(dataDir, '.settings'), { recursive: true });
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, 'mineru'),
    remotePdfDownloadDir: path.join(dataDir, 'downloads'),
  };

  // Put both encrypted secrets and accidental plaintext SECRET_KEYS in settings.
  const pollutedSettings: Record<string, unknown> = {
    uiLanguage: 'zh-CN',
    mcpAllowParallelWrite: true,
  };
  for (const secretKey of SECRET_KEYS) {
    pollutedSettings[secretKey] = secretKey === 'qaModelPresets' ? [{ id: 'p1', apiKey: 'sk-nested' }] : `secret-${secretKey}`;
  }
  writeFileSync(
    appPaths.configPath,
    JSON.stringify({
      version: 2,
      revision: 5,
      settings: pollutedSettings,
      secrets: { embeddingApiKey: 'sk-plaintext-secret' },
      secretsEncrypted: 'enc:v2:fake-iv:fake-tag:fake-cipher',
    }),
    'utf8',
  );

  const libStore = createLibraryStore(appPaths);
  libStore.load();
  try {
    let resolverCalled = false;
    const normalizedOpts = normalizeOptions({
      excludeSecretsForAgent: true,
      includeRendererState: true,
      includeRag: false,
      includePdfs: false,
      includeMineruText: false,
      includeMineruImages: false,
      includeVault: false,
    });
    assert.equal(normalizedOpts.excludeSecretsForAgent, true);
    assert.equal(normalizedOpts.includeRendererState, false);

    const collected = await collectBackupSources(
      {
        appPaths,
        store: libStore,
        resolveReaderConfigSecrets: () => {
          resolverCalled = true;
          throw new Error('resolveReaderConfigSecrets must never be called for agent backups');
        },
      },
      {
        snapshots: false,
        rendererState: {
          'paper-reader-secrets-v1': JSON.stringify({ mineruApiToken: 'tok-from-renderer' }),
          'paper-reader-settings-v3': JSON.stringify({ embeddingApiKey: 'sk-from-renderer' }),
        },
        options: {
          excludeSecretsForAgent: true,
          includeRendererState: true,
          includeRag: false,
          includePdfs: false,
          includeMineruText: false,
          includeMineruImages: false,
          includeVault: false,
        },
      },
    );

    assert.equal(resolverCalled, false, 'resolveReaderConfigSecrets must not be called when excludeSecretsForAgent=true');
    assert.equal(collected.counts.localStorageKeys, 0);
    assert.equal(
      collected.entries.some((entry: any) => entry.packagePath === 'renderer/local-storage.json'),
      false,
      'renderer/local-storage.json must be skipped for agent backups',
    );

    const configEntry = collected.entries.find((entry: any) => entry.packagePath === 'config/paperquay.config.json');
    assert.ok(configEntry);
    const exportedConfig = JSON.parse(Buffer.from(configEntry.data).toString('utf8'));
    assert.deepEqual(exportedConfig.secrets, {});
    assert.equal('secretsEncrypted' in exportedConfig, false);
    assert.equal(exportedConfig.settings.uiLanguage, 'zh-CN');
    assert.equal(exportedConfig.settings.mcpAllowParallelWrite, true);
    for (const secretKey of SECRET_KEYS) {
      assert.equal(secretKey in exportedConfig.settings, false, `SECRET_KEY ${secretKey} leaked into backup config`);
    }

    // Desktop default behavior still invokes resolveReaderConfigSecrets and includes renderer state.
    let desktopResolverCalled = false;
    const desktopCollected = await collectBackupSources(
      {
        appPaths,
        store: libStore,
        resolveReaderConfigSecrets: () => {
          desktopResolverCalled = true;
          return { embeddingApiKey: 'sk-desktop-secret' };
        },
      },
      {
        snapshots: false,
        rendererState: { 'ui-pref': 'compact' },
        options: {
          includeRendererState: true,
          includeRag: false,
          includePdfs: false,
          includeMineruText: false,
          includeMineruImages: false,
          includeVault: false,
        },
      },
    );
    assert.equal(desktopResolverCalled, true);
    assert.equal(
      desktopCollected.entries.some((entry: any) => entry.packagePath === 'renderer/local-storage.json'),
      true,
    );
    const desktopConfigEntry = desktopCollected.entries.find((entry: any) => entry.packagePath === 'config/paperquay.config.json');
    const desktopConfig = JSON.parse(Buffer.from(desktopConfigEntry.data).toString('utf8'));
    assert.equal(desktopConfig.secrets.embeddingApiKey, 'sk-desktop-secret');
  } finally {
    libStore.close();
  }
});
