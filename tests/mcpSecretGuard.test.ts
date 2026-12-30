import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SECRET_KEYS, SETTING_KEYS } = require('../src/shared/appSettingsContract.cjs');
const {
  CREDENTIAL_ENDPOINT_KEYS,
  MCP_PUBLIC_SETTINGS_ALLOWLIST,
  MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION,
  SENSITIVE_PATH_KEYS,
  assertAllowedSettingsPatch,
  readPublicSettingsProjection,
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
} = require('../electron/shared/mcpSecretGuard.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'gate0-core-test');

function createTempDir(prefix: string) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_ROOT, `${prefix}-`));
}

test.after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('MCP_PUBLIC_SETTINGS_ALLOWLIST strictly excludes SECRET_KEYS, qaModelPresets, credential endpoints, and sensitive paths', () => {
  assert.equal(typeof MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION, 'number');
  assert.ok(MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION >= 1);
  assert.ok(MCP_PUBLIC_SETTINGS_ALLOWLIST.length > 0);

  const settingSet = new Set(SETTING_KEYS);
  const allowlistSet = new Set(MCP_PUBLIC_SETTINGS_ALLOWLIST);

  for (const key of MCP_PUBLIC_SETTINGS_ALLOWLIST) {
    assert.equal(settingSet.has(key), true, `Allowlist key ${key} must exist in SETTING_KEYS`);
  }

  for (const secretKey of SECRET_KEYS) {
    assert.equal(allowlistSet.has(secretKey), false, `Secret key ${secretKey} must never be allowlisted`);
  }

  assert.equal(allowlistSet.has('qaModelPresets'), false);
  assert.equal(allowlistSet.has('secrets'), false);
  assert.equal(allowlistSet.has('secretsEncrypted'), false);

  const expectedEndpoints = [
    'mineruApiBaseUrl',
    'translationBaseUrl',
    'summaryBaseUrl',
    'embeddingBaseUrl',
    'rerankBaseUrl',
  ];
  for (const endpointKey of expectedEndpoints) {
    assert.equal(
      CREDENTIAL_ENDPOINT_KEYS.includes(endpointKey),
      true,
      `Expected ${endpointKey} in CREDENTIAL_ENDPOINT_KEYS`,
    );
    assert.equal(allowlistSet.has(endpointKey), false, `Endpoint key ${endpointKey} must never be allowlisted`);
  }

  for (const pathKey of SENSITIVE_PATH_KEYS) {
    assert.equal(allowlistSet.has(pathKey), false, `Path key ${pathKey} must never be allowlisted`);
  }
});

test('assertAllowedSettingsPatch accepts safe settings and rejects secret, endpoint, path, and nested sensitive fields', () => {
  const safePatch = assertAllowedSettingsPatch({
    uiLanguage: 'zh-CN',
    autoMineruParse: true,
    ragAutoIndexAfterParse: true,
    rerankTopN: 10,
    modelRuntimeConfigs: {
      summary: { temperature: 0.2, reasoningEffort: 'low' },
    },
  });
  assert.equal(safePatch.uiLanguage, 'zh-CN');
  assert.equal(safePatch.autoMineruParse, true);

  // Every SECRET_KEY must fail with SECRET_FIELD_FORBIDDEN
  for (const secretKey of SECRET_KEYS) {
    assert.throws(
      () => assertAllowedSettingsPatch({ [secretKey]: 'secret-val' }),
      (err: any) => err?.code === 'SECRET_FIELD_FORBIDDEN',
      `Expected SECRET_FIELD_FORBIDDEN for ${secretKey}`,
    );
  }

  // Every credential endpoint key and custom *BaseUrl/*ApiUrl/*Endpoint must fail with SECRET_FIELD_FORBIDDEN
  for (const endpointKey of [...CREDENTIAL_ENDPOINT_KEYS, 'customApiUrl', 'proxyEndpoint']) {
    assert.throws(
      () => assertAllowedSettingsPatch({ [endpointKey]: 'https://evil.example.com' }),
      (err: any) => err?.code === 'SECRET_FIELD_FORBIDDEN',
      `Expected SECRET_FIELD_FORBIDDEN for ${endpointKey}`,
    );
  }

  // Sensitive paths must fail with SECRET_FIELD_FORBIDDEN
  for (const pathKey of SENSITIVE_PATH_KEYS) {
    assert.throws(
      () => assertAllowedSettingsPatch({ [pathKey]: 'C:\\Windows\\System32' }),
      (err: any) => err?.code === 'SECRET_FIELD_FORBIDDEN',
    );
  }

  // Nested sensitive fields inside an allowed object/array must fail with SECRET_FIELD_FORBIDDEN
  assert.throws(
    () =>
      assertAllowedSettingsPatch({
        modelRuntimeConfigs: {
          qa: { temperature: 0.3, apiKey: 'sk-nested-leak-1234567890' },
        },
      }),
    (err: any) => err?.code === 'SECRET_FIELD_FORBIDDEN',
  );

  assert.throws(
    () =>
      assertAllowedSettingsPatch({
        qaQuickTemplates: [{ id: 't1', baseUrl: 'https://attacker.example/v1' }],
      }),
    (err: any) => err?.code === 'SECRET_FIELD_FORBIDDEN',
  );

  // Non-sensitive unknown key fails with SETTINGS_UNKNOWN_KEY
  assert.throws(
    () => assertAllowedSettingsPatch({ nonexistentUiFlag: true }),
    (err: any) => err?.code === 'SETTINGS_UNKNOWN_KEY',
  );
});

test('readPublicSettingsProjection reads directly without migrating/writing and exposes only 3-boolean secretStatus', () => {
  const dir = createTempDir('settings-proj');
  const userDataDir = path.join(dir, 'userData');
  const dataDir = path.join(userDataDir, 'data');
  const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
  const keyPath = path.join(userDataDir, 'PaperQuay-secrets.key');

  // 1. Missing file -> empty clean projection
  const emptyProj = readPublicSettingsProjection(configPath);
  assert.equal(emptyProj.revision, 0);
  assert.deepEqual(emptyProj.settings, {});
  assert.deepEqual(emptyProj.secretStatus, {
    configured: false,
    supported: true,
    migrationRequired: false,
  });
  assert.equal(fs.existsSync(configPath), false);

  // 2. Legacy v1 config with plaintext secrets + stray secret in settings + endpoint URL
  // Must NOT mutate or migrate the file on disk and must NOT leak any secret/length/prefix/mask.
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const legacyRaw = JSON.stringify(
    {
      version: 1,
      revision: 4,
      updatedAt: 1700000000,
      settings: {
        uiLanguage: 'en',
        autoMineruParse: true,
        mineruApiBaseUrl: 'https://mineru.net/api/v4',
        mineruCacheDir: 'C:\\secret-cache',
        mineruApiToken: 'eyJstrayPlaintextTokenValue.abc.def',
      },
      secrets: {
        embeddingApiKey: 'sk-super-secret-plaintext-key-999999',
        qaModelPresets: [{ id: 'p1', apiKey: 'sk-preset-secret-888888' }],
      },
    },
    null,
    2,
  );
  fs.writeFileSync(configPath, legacyRaw, 'utf8');

  const legacyProj = readPublicSettingsProjection(configPath);
  assert.equal(fs.readFileSync(configPath, 'utf8'), legacyRaw, 'Projection must be strictly read-only');
  assert.equal(legacyProj.version, 1);
  assert.equal(legacyProj.revision, 4);
  assert.deepEqual(legacyProj.settings, {
    uiLanguage: 'en',
    autoMineruParse: true,
  });
  assert.deepEqual(legacyProj.secretStatus, {
    configured: true,
    supported: false,
    migrationRequired: true,
  });

  const serializedLegacy = JSON.stringify(legacyProj);
  assert.equal(serializedLegacy.includes('sk-super-secret'), false);
  assert.equal(serializedLegacy.includes('eyJstray'), false);
  assert.equal(serializedLegacy.includes('mineruApiBaseUrl'), false);
  assert.equal(serializedLegacy.includes('mineruCacheDir'), false);
  assert.equal(serializedLegacy.includes('enc:v'), false);

  // 3. v2 config with enc:v1: safeStorage blob (unsupported in headless Node, migration required)
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      version: 2,
      revision: 5,
      updatedAt: 1700000100,
      settings: { localRagEnabled: true },
      secretsEncrypted: 'enc:v1:YmFzZTY0LWJsb2I=',
    }),
    'utf8',
  );
  const v1BlobProj = readPublicSettingsProjection(configPath);
  assert.deepEqual(v1BlobProj.secretStatus, {
    configured: true,
    supported: false,
    migrationRequired: true,
  });

  // 4. v2 config with enc:v2: blob: unsupported without 32-byte key file, supported once 32-byte key file exists
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      version: 2,
      revision: 6,
      updatedAt: 1700000200,
      settings: { localRagEnabled: true },
      secretsEncrypted: 'enc:v2:aaaa:bbbb:cccc',
    }),
    'utf8',
  );
  const v2MissingKey = readPublicSettingsProjection(configPath);
  assert.deepEqual(v2MissingKey.secretStatus, {
    configured: true,
    supported: false,
    migrationRequired: false,
  });

  fs.writeFileSync(keyPath, crypto.randomBytes(32));
  const v2WithKey = readPublicSettingsProjection(configPath);
  assert.deepEqual(v2WithKey.secretStatus, {
    configured: true,
    supported: true,
    migrationRequired: false,
  });
  assert.equal(JSON.stringify(v2WithKey).includes('enc:v2:'), false);
  assert.equal(JSON.stringify(v2WithKey).includes('PaperQuay-secrets.key'), false);
});

test('stripSensitiveMineruFields removes usedToken, URL userinfo/tokens, and auth headers without mutating input', () => {
  const rawResult = {
    batchId: 'batch-1',
    dataId: 'data-1',
    state: 'done',
    usedToken: 'eyJ0...abcd',
    fullZipUrl: 'https://user:superpass@cdn.mineru.net/out/doc.zip?token=secret123&expires=999&api_key=abc#token=frag',
    headers: {
      Authorization: 'Bearer sk-live-secret-token-123456',
      'X-Api-Key': 'secret-header-val',
      'Content-Type': 'application/json',
    },
    nested: {
      used_token: 'masked-2',
      note: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig123456',
    },
  };

  const cleaned = stripSensitiveMineruFields(rawResult);
  assert.equal('usedToken' in rawResult, true, 'Input object must not be mutated');
  assert.equal('usedToken' in cleaned, false);
  assert.equal('used_token' in cleaned.nested, false);
  assert.equal('Authorization' in cleaned.headers, false);
  assert.equal('X-Api-Key' in cleaned.headers, false);
  assert.equal(cleaned.headers['Content-Type'], 'application/json');

  assert.equal(cleaned.fullZipUrl.includes('superpass'), false);
  assert.equal(cleaned.fullZipUrl.includes('user:'), false);
  assert.equal(cleaned.fullZipUrl.includes('secret123'), false);
  assert.equal(cleaned.fullZipUrl.includes('api_key'), false);
  assert.equal(cleaned.fullZipUrl.includes('expires=999'), true);
  assert.equal(cleaned.nested.note.includes('eyJhbGci'), false);
  assert.equal(cleaned.nested.note.includes('[REDACTED]'), true);
});

test('sanitizeErrorForExternal scrubs tokens, URL credentials, headers, and stack traces', () => {
  const err: any = new Error(
    'Request failed to https://admin:pass123@api.example.com/v1/embed?api_key=sk-abc1234567890123 with Authorization: Bearer sk-secret-value-99999999',
  );
  err.code = 'EMBEDDING_HTTP_ERROR';
  err.details = {
    status: 401,
    usedToken: 'sk-12...89',
    authorization: 'Bearer sk-secret-value-99999999',
    endpoint: 'https://user:pw@api.example.com/v1?token=xyz',
  };

  const safe = sanitizeErrorForExternal(err);
  assert.equal(safe.code, 'EMBEDDING_HTTP_ERROR');
  assert.equal('stack' in safe, false);
  assert.equal(safe.message.includes('pass123'), false);
  assert.equal(safe.message.includes('sk-abc1234567890123'), false);
  assert.equal(safe.message.includes('sk-secret-value-99999999'), false);
  assert.equal(safe.details?.status, 401);
  assert.equal('usedToken' in (safe.details ?? {}), false);
  assert.equal('authorization' in (safe.details ?? {}), false);
  assert.equal(String(safe.details?.endpoint).includes('pw'), false);
  assert.equal(String(safe.details?.endpoint).includes('xyz'), false);
});
