import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { APP_SETTINGS_VERSION, migrateAppSettingsDocument } = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');

function makeIsolatedAppPaths() {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-s3-settings-'));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
  return {
    userDataDir,
    dataDir,
    configPath,
    cleanup() {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function writeRawConfig(configPath: string, payload: Record<string, unknown>) {
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

test('S3: migrateAppSettingsDocument marks v2 documents with plaintext secrets as changed', () => {
  const withPlaintext = migrateAppSettingsDocument({
    version: APP_SETTINGS_VERSION,
    revision: 4,
    settings: { smoothScroll: false },
    secrets: { translationApiKey: 'sk-plain-v2' },
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1000,
  });
  assert.equal(withPlaintext.version, APP_SETTINGS_VERSION);
  assert.equal(withPlaintext.changed, true);
  assert.deepEqual(withPlaintext.secrets, { translationApiKey: 'sk-plain-v2' });

  const alreadyEncrypted = migrateAppSettingsDocument({
    version: APP_SETTINGS_VERSION,
    revision: 4,
    settings: { smoothScroll: false },
    secretsEncrypted: 'enc:v2:iv:tag:cipher',
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1000,
  });
  assert.equal(alreadyEncrypted.changed, false);

  const emptyPlaintext = migrateAppSettingsDocument({
    version: APP_SETTINGS_VERSION,
    revision: 4,
    settings: {},
    secrets: {},
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1000,
  });
  assert.equal(emptyPlaintext.changed, false);
});

test('S3: version 2 config with plaintext secrets auto-migrates to enc:v2 on first getPublic() and decrypts intact', () => {
  const paths = makeIsolatedAppPaths();
  try {
    writeRawConfig(paths.configPath, {
      version: 2,
      revision: 3,
      settings: { smoothScroll: false, noteCitationStyle: 'apa7' },
      secrets: {
        translationApiKey: 'sk-translate-v2-plain',
        summaryApiKey: 'sk-summary-v2-plain',
        mineruApiToken: 'mineru-v2-plain',
      },
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: true,
      updatedAt: 4200,
    });

    const store = createAppSettingsStore({ appPaths: paths, now: () => 9999 });
    const pub = store.getPublic();
    assert.equal(pub.version, 2);
    assert.equal(pub.revision, 3);
    assert.equal(pub.settings.noteCitationStyle, 'apa7');
    assert.equal(pub.leftSidebarCollapsed, true);

    const rawOnDisk = readFileSync(paths.configPath, 'utf8');
    assert.equal(rawOnDisk.includes('sk-translate-v2-plain'), false, 'plaintext translation key must not stay on disk');
    assert.equal(rawOnDisk.includes('sk-summary-v2-plain'), false, 'plaintext summary key must not stay on disk');
    assert.equal(rawOnDisk.includes('mineru-v2-plain'), false, 'plaintext mineru token must not stay on disk');

    const persisted = JSON.parse(rawOnDisk);
    assert.equal('secrets' in persisted, false, 'plaintext secrets property must be removed on disk');
    assert.equal(typeof persisted.secretsEncrypted, 'string');
    assert.equal(persisted.secretsEncrypted.startsWith('enc:v2:'), true);

    // Reloading in a fresh store instance must decrypt every key and stay idempotent.
    const reloaded = createAppSettingsStore({ appPaths: paths, now: () => 12345 });
    assert.deepEqual(reloaded.getSecrets(), {
      translationApiKey: 'sk-translate-v2-plain',
      summaryApiKey: 'sk-summary-v2-plain',
      mineruApiToken: 'mineru-v2-plain',
    });

    const beforeSecondRead = readFileSync(paths.configPath, 'utf8');
    reloaded.getPublic();
    assert.equal(readFileSync(paths.configPath, 'utf8'), beforeSecondRead, 'already-encrypted v2 config must not rewrite on read');
  } finally {
    paths.cleanup();
  }
});
