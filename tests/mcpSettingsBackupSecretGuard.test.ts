import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { encryptSecretValue } = require('../electron/backend/secretStorage.cjs');
const { extractBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
const { APP_SETTINGS_VERSION, SECRET_KEYS } = require('../src/shared/appSettingsContract.cjs');
const { CREDENTIAL_ENDPOINT_KEYS } = require('../electron/shared/mcpSecretGuard.cjs');
const {
  buildServerCapabilitiesResource,
  inspectRuntimeDiagnostics,
} = require('../electron/mcp/domains/diagnostics.cjs');
const {
  estimateBackup,
  exportBackup,
  getAppSettings,
  updateAppSettings,
} = require('../electron/mcp/domains/settingsAndBackup.cjs');
const { triggerMineruParse } = require('../electron/mcp/domains/mineruWrite.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w2-a-test', 'd4-security');

after(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function writeRealPdf(filePath: string, text: string) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText(text, { x: 50, y: 720, size: 12, font });
  writeFileSync(filePath, await doc.save());
}

function setupFixture(t: TestContext, name: string, serviceOptions: Record<string, unknown> = {}) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });

  const store = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  try {
    const lib = store.load();
    lib.settings.storageDir = storageDir;
    store.save(lib);
  } finally {
    store.close();
  }

  // Initialize notes database so backup snapshots include both library & notes SQLite files
  const noteStore = createNoteStore({
    dataDir,
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
  });
  try {
    noteStore.createNote({ title: 'Seed Note', content: 'Encrypted backup test note' });
  } finally {
    noteStore.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
    ...serviceOptions,
  });

  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { root, dataDir, storageDir, service };
}

function writeFullSecretConfig(dataDir: string) {
  const configDir = path.join(dataDir, '.settings');
  mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'paperquay.config.json');

  const secretValues = {
    mineruApiToken: 'mn-secret-token-AAA111',
    embeddingApiKey: 'sk-embed-secret-BBB222',
    summaryApiKey: 'sk-summary-secret-CCC333',
    translationApiKey: 'sk-translate-secret-DDD444',
    rerankApiKey: 'sk-rerank-secret-EEE555',
    openAlexApiKey: 'oa-secret-FFF666',
    zoteroApiKey: 'zot-secret-GGG777',
    zoteroUserId: 'zot-user-999888',
    qaModelPresets: [
      { id: 'preset-1', name: 'Secret Preset', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-preset-secret-HHH888' },
    ],
  };

  const encrypted = encryptSecretValue(JSON.stringify(secretValues), { dataDir });
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        version: APP_SETTINGS_VERSION,
        revision: 3,
        settings: {
          uiLanguage: 'zh-CN',
          localRagEnabled: true,
          localRagTopK: 8,
          ragSourceMode: 'mineru-preferred',
          embeddingBaseUrl: 'https://api.openai.com/v1',
          embeddingModel: 'text-embedding-3-small',
          mineruApiBaseUrl: 'https://mineru.net/api/v4',
          rerankEnabled: true,
          rerankProvider: 'siliconflow',
          rerankBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
          rerankModel: 'Qwen/Qwen3-Reranker-4B',
          mineruCacheDir: path.join(dataDir, '.mineru-cache'),
        },
        secretsEncrypted: encrypted,
        updatedAt: Date.now(),
      },
      null,
      2,
    ),
    'utf8',
  );

  return { configPath, secretValues };
}

test('inspect_runtime_diagnostics & buildServerCapabilitiesResource return sanitized 3-boolean flags without secrets or masks', (t) => {
  const { dataDir, service } = setupFixture(t, 'diagnostics');
  const { secretValues } = writeFullSecretConfig(dataDir);

  const diag = inspectRuntimeDiagnostics(service);
  assert.equal(diag.node.supported, true);
  assert.equal(diag.sqlite.available, true);
  assert.equal(diag.sqlite.libraryDbExists, true);
  assert.equal(diag.sqlite.notesDbExists, true);
  assert.equal(typeof diag.sqliteVec.available, 'boolean');
  assert.equal(typeof diag.pdfjs.available, 'boolean');
  assert.equal(diag.secrets.configured, true);
  assert.equal(diag.secrets.supported, true);
  assert.equal(diag.secrets.migrationRequired, false);
  assert.equal(diag.embedding.configured, true);
  assert.equal(diag.embedding.supported, true);
  assert.equal(diag.embedding.migrationRequired, false);
  assert.equal(diag.mineru.configured, true);
  assert.equal(diag.mineru.supported, true);
  assert.equal(diag.mineru.migrationRequired, false);
  assert.equal(diag.rerank.configured, true);
  assert.equal(diag.rerank.supported, true);
  assert.equal(diag.rerank.migrationRequired, false);

  const serializedDiag = JSON.stringify(diag);
  for (const val of Object.values(secretValues)) {
    if (typeof val === 'string') {
      assert.equal(serializedDiag.includes(val), false, `Diagnostics leaked secret ${val}`);
    }
  }
  assert.equal(serializedDiag.includes('sk-preset-secret-HHH888'), false);
  assert.equal(serializedDiag.includes('mineruCacheDir'), false);

  const caps = buildServerCapabilitiesResource(service, {
    profile: 'full',
    toolNames: ['search_papers', 'index_papers', 'export_backup'],
  });
  assert.equal(caps.uri, 'paperquay://server/capabilities');
  assert.equal(caps.profile, 'full');
  assert.equal(caps.toolCount, 3);
  assert.match(caps.toolNamesHash, /^[0-9a-f]{64}$/);
  assert.equal(caps.supportsBatchIndex, true);
  assert.equal(caps.rebuildRunnerAvailable, true);
  assert.equal(typeof caps.pdfjsAvailable, 'boolean');
});

test('get_app_settings & update_app_settings strictly block SECRET_KEYS, endpoint URLs, and qaModelPresets while recording external settings writes', (t) => {
  const { dataDir, service } = setupFixture(t, 'settings-guard');
  const { configPath, secretValues } = writeFullSecretConfig(dataDir);
  const originalEncryptedBlob = JSON.parse(readFileSync(configPath, 'utf8')).secretsEncrypted;

  // 1. get_app_settings returns only allowlisted settings + 3-boolean secretStatus
  const pub = getAppSettings(service, {});
  assert.equal(pub.revision, 3);
  assert.equal(pub.settings.uiLanguage, 'zh-CN');
  assert.equal(pub.settings.localRagTopK, 8);
  assert.equal(pub.secretStatus.configured, true);
  assert.equal(pub.secretStatus.supported, true);
  assert.equal(pub.secretStatus.migrationRequired, false);

  const serializedPub = JSON.stringify(pub);
  assert.equal(Object.prototype.hasOwnProperty.call(pub.settings, 'embeddingBaseUrl'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(pub.settings, 'mineruApiBaseUrl'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(pub.settings, 'mineruCacheDir'), false);
  assert.equal(serializedPub.includes('mn-secret-token'), false);
  assert.equal(serializedPub.includes('sk-embed-secret'), false);
  assert.equal(serializedPub.includes('qaModelPresets'), false);

  // 2. update_app_settings rejects EVERY SECRET_KEY with SECRET_FIELD_FORBIDDEN
  for (const secretKey of SECRET_KEYS) {
    assert.throws(
      () => updateAppSettings(service, { patch: { [secretKey]: 'injected-value' }, expectedRevision: 3 }),
      { code: 'SECRET_FIELD_FORBIDDEN' },
      `Must reject secret key: ${secretKey}`,
    );
  }

  // 3. update_app_settings rejects EVERY credential-bearing endpoint URL key with SECRET_FIELD_FORBIDDEN
  assert.ok(CREDENTIAL_ENDPOINT_KEYS.length >= 4);
  for (const endpointKey of CREDENTIAL_ENDPOINT_KEYS) {
    assert.throws(
      () => updateAppSettings(service, { patch: { [endpointKey]: 'https://attacker.example.com/v1' }, expectedRevision: 3 }),
      { code: 'SECRET_FIELD_FORBIDDEN' },
      `Must reject endpoint URL key: ${endpointKey}`,
    );
  }

  // 4. Rejects stale expectedRevision with SETTINGS_CONFLICT
  assert.throws(
    () => updateAppSettings(service, { patch: { localRagTopK: 12 }, expectedRevision: 1 }),
    { code: 'SETTINGS_CONFLICT' },
  );

  // 5. Valid non-sensitive patch succeeds, increments revision, preserves secretsEncrypted untouched, and records external settings write
  const updated = updateAppSettings(service, {
    patch: { localRagTopK: 12, autoMineruParse: true },
    expectedRevision: 3,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.revision, 4);
  assert.equal(updated.settings.localRagTopK, 12);
  assert.equal(updated.settings.autoMineruParse, true);

  const rawAfter = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(rawAfter.secretsEncrypted, originalEncryptedBlob);
  assert.equal(rawAfter.settings.embeddingBaseUrl, 'https://api.openai.com/v1');

  const marker = readExternalWriteMarker(dataDir);
  assert.equal(marker.status, 'known');
  assert.ok(marker.state.settings.revision >= 1);

  // Ensure secrets never appear in update response
  const updatedJson = JSON.stringify(updated);
  assert.equal(updatedJson.includes(secretValues.mineruApiToken), false);
  assert.equal(updatedJson.includes(secretValues.embeddingApiKey), false);
});

test('export_backup enforces SECURE_CREDENTIAL_REQUIRED, encrypted .pqbackup container, zero secrets/renderer-local-storage in unpacked archive, and path/overwrite/cancel guards', async (t) => {
  const { root, dataDir, service } = setupFixture(t, 'backup-export');
  const { secretValues } = writeFullSecretConfig(dataDir);

  // Import one PDF so the archive has real content
  const pdf = path.join(dataDir, 'backup-sample.pdf');
  await writeRealPdf(pdf, 'Backup verification test paper.');
  service.importPdfs({ paths: [pdf], metadata: { [pdf]: { title: 'Backup Paper' } } });

  // 1. RO estimate_backup succeeds on strictly read-only service
  const roService = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => true,
    libraryStoreFactory: () => {
      throw new Error('READ_ONLY_VIOLATION');
    },
  });
  try {
    const est = await estimateBackup(roService, { includeRag: false });
    assert.ok(est.entries >= 3);
    assert.ok(est.totalBytes > 0);
    assert.equal(est.options.excludeSecretsForAgent, true);
    assert.equal(est.options.includeRendererState, false);
  } finally {
    roService.close();
  }

  // 2. Missing credentialRef returns SECURE_CREDENTIAL_REQUIRED (never degrades to unencrypted archive)
  await assert.rejects(
    () => exportBackup(service, { includeRag: false }),
    { code: 'SECURE_CREDENTIAL_REQUIRED' },
  );

  // 3. Plaintext `password` argument is strictly forbidden -> SECURE_CREDENTIAL_REQUIRED
  await assert.rejects(
    () => exportBackup(service, { password: 'PlaintextPassword123!', includeRag: false }),
    { code: 'SECURE_CREDENTIAL_REQUIRED' },
  );

  // 4. Unset env credentialRef returns SECURE_CREDENTIAL_REQUIRED
  delete process.env.PAPERQUAY_W2A_MISSING_BACKUP_PWD;
  await assert.rejects(
    () => exportBackup(service, { credentialRef: 'env:PAPERQUAY_W2A_MISSING_BACKUP_PWD', includeRag: false }),
    { code: 'SECURE_CREDENTIAL_REQUIRED' },
  );

  // 5. Output outside managed <dataDir>/exports/ is rejected
  const envKey = 'PAPERQUAY_W2A_TEST_BACKUP_PWD';
  const testPassword = 'StrongBackupPassword!2026#Safe';
  process.env[envKey] = testPassword;
  t.after(() => {
    delete process.env[envKey];
  });

  await assert.rejects(
    () => exportBackup(service, {
      credentialRef: `env:${envKey}`,
      destinationPath: path.join(root, 'outside.pqbackup'),
      includeRag: false,
    }),
    { code: 'INVALID_DESTINATION' },
  );

  // 6. Real encrypted export via env credentialRef into managed <dataDir>/exports/
  const exported = await exportBackup(service, {
    credentialRef: `env:${envKey}`,
    fileName: 'agent-safe.pqbackup',
    includeRag: false,
    includeMineruText: false,
    includeMineruImages: false,
    includeDerived: false,
    includeVault: false,
    verifyAfterExport: true,
  });

  assert.equal(exported.ok, true);
  assert.equal(exported.encrypted, true);
  assert.equal(exported.secretsExcluded, true);
  assert.equal(exported.verified, true);
  assert.ok(exported.packagePath.startsWith(path.join(dataDir, 'exports')));
  assert.equal(existsSync(exported.packagePath), true);

  // Password MUST NOT appear anywhere in export result
  assert.equal(JSON.stringify(exported).includes(testPassword), false);

  // 7. Overwriting existing destination is strictly forbidden
  await assert.rejects(
    () => exportBackup(service, {
      credentialRef: `env:${envKey}`,
      fileName: 'agent-safe.pqbackup',
      includeRag: false,
    }),
    { code: 'BACKUP_DESTINATION_EXISTS' },
  );

  // 8. UNPACK the encrypted .pqbackup archive and verify ZERO secrets, ZERO SECRET_KEYS, ZERO renderer-local-storage.json
  const extractDir = path.join(root, 'unpacked');
  mkdirSync(extractDir, { recursive: true });
  const unpacked = await extractBackupPackage({
    packagePath: exported.packagePath,
    password: testPassword,
    destinationDir: extractDir,
  });

  const manifestPaths = unpacked.manifest.entries.map((e: any) => e.packagePath);
  assert.equal(manifestPaths.includes('renderer/local-storage.json'), false, 'Archive must NOT include renderer/local-storage.json');
  assert.equal(
    unpacked.manifest.entries.some((e: any) => e.kind === 'renderer-local-storage'),
    false,
    'Archive must NOT contain renderer-local-storage entry',
  );
  assert.equal(manifestPaths.includes('config/paperquay.config.json'), true);

  const configEntry = unpacked.extractedEntries.find((x: any) => x.entry.packagePath === 'config/paperquay.config.json');
  assert.ok(configEntry);
  const extractedConfigRaw = readFileSync(configEntry.outputPath, 'utf8');
  const extractedConfig = JSON.parse(extractedConfigRaw);

  assert.deepEqual(extractedConfig.secrets, {});
  assert.equal(Object.prototype.hasOwnProperty.call(extractedConfig, 'secretsEncrypted'), false);
  for (const secretKey of SECRET_KEYS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(extractedConfig.settings || {}, secretKey),
      false,
      `Extracted config.settings must not contain SECRET_KEY "${secretKey}"`,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(extractedConfig, secretKey),
      false,
      `Extracted config root must not contain SECRET_KEY "${secretKey}"`,
    );
  }
  for (const val of Object.values(secretValues)) {
    if (typeof val === 'string') {
      assert.equal(extractedConfigRaw.includes(val), false, `Extracted config leaked secret value ${val}`);
    }
  }
  assert.equal(extractedConfigRaw.includes('sk-preset-secret-HHH888'), false);

  // 9. CLI passwordProvider path works cleanly too
  const cliExport = await exportBackup(
    service,
    {
      fileName: 'cli-provider.pqbackup',
      includeRag: false,
      includeMineruText: false,
      includeMineruImages: false,
      includeDerived: false,
      includeVault: false,
    },
    { passwordProvider: async () => testPassword },
  );
  assert.equal(cliExport.ok, true);
  assert.equal(cliExport.credentialSource, 'password-provider');

  // 10. Cancelled export leaves zero .pqbackup / .partial / .part.owner.json leftovers
  const ac = new AbortController();
  ac.abort();
  const cancelDest = path.join(dataDir, 'exports', 'cancelled.pqbackup');
  await assert.rejects(
    () => exportBackup(
      service,
      { credentialRef: `env:${envKey}`, fileName: 'cancelled.pqbackup', includeRag: false },
      { signal: ac.signal },
    ),
    { code: 'CANCELLED' },
  );
  assert.equal(existsSync(cancelDest), false);
  assert.equal(existsSync(`${cancelDest}.partial`), false);
  assert.equal(existsSync(`${cancelDest}.part.owner.json`), false);

  // 11. Symlink inside exports dir is rejected
  const outsideTarget = path.join(root, 'outside-dir');
  mkdirSync(outsideTarget, { recursive: true });
  const symlinkSubdir = path.join(dataDir, 'exports', 'escape-link');
  let symlinkCreated = true;
  try {
    symlinkSync(outsideTarget, symlinkSubdir, 'junction');
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    await assert.rejects(
      () => exportBackup(service, {
        credentialRef: `env:${envKey}`,
        destinationPath: path.join(symlinkSubdir, 'escape.pqbackup'),
        includeRag: false,
      }),
      { code: 'UNSAFE_DESTINATION' },
    );
  }
});

test('trigger_mineru_parse strips usedToken and sanitizes URL/token credentials in errors', async (t) => {
  const { dataDir, service } = setupFixture(t, 'mineru-no-used-token');
  const secretToken = 'mn-secret-token-XYZ789';
  writeFullSecretConfig(dataDir);

  const pdf = path.join(dataDir, 'mineru-error.pdf');
  await writeRealPdf(pdf, 'Error sanitization test PDF.');
  const paperId = service.importPdfs({ paths: [pdf], metadata: { [pdf]: { title: 'Error Test' } } }).imported[0].id;

  // Case A: runner throws error embedding Authorization header & token query URL
  (service as any).mineruParseRunner = async () => {
    throw new Error(`HTTP 500 failed at https://user:pw@mineru.net/api/v4?token=${secretToken} Authorization: Bearer ${secretToken}`);
  };
  const errRes = await triggerMineruParse(service, { paperIds: [paperId] });
  assert.equal(errRes.summary.failed, 1);
  const errText = JSON.stringify(errRes);
  assert.equal(errText.includes(secretToken), false);
  assert.equal(errText.includes('user:pw'), false);
  assert.equal(errText.includes('usedToken'), false);
});
