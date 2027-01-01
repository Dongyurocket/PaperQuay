import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  decryptSecretValue,
  encryptSecretValue,
  encryptionAvailable,
  resolveReaderConfigSecrets,
  secretsKeyPath,
} = require('../electron/backend/secretStorage.cjs');

function createAppPaths(root) {
  return { dataDir: path.join(root, 'PaperQuay') };
}

test('secrets are AES-GCM encrypted with a key stored outside dataDir and decrypt back', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-'));
  const appPaths = createAppPaths(root);
  mkdirSync(appPaths.dataDir, { recursive: true });

  try {
    const keyPath = secretsKeyPath(appPaths);
    assert.equal(path.dirname(keyPath), root, 'the key must live outside the renderer-readable dataDir');
    assert.equal(encryptionAvailable(appPaths), false);

    const ciphertext = encryptSecretValue('sk-super-secret', appPaths);
    assert.match(ciphertext, /^enc:v2:/);
    assert.equal(ciphertext.includes('sk-super-secret'), false);
    assert.equal(existsSync(keyPath), true);
    assert.equal(readFileSync(keyPath).length, 32);
    assert.equal(encryptionAvailable(appPaths), true);
    assert.equal(decryptSecretValue(ciphertext, appPaths), 'sk-super-secret');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveReaderConfigSecrets decrypts secretsEncrypted and keeps legacy plaintext working', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-config-'));
  const appPaths = createAppPaths(root);
  mkdirSync(appPaths.dataDir, { recursive: true });

  try {
    const encrypted = encryptSecretValue(
      JSON.stringify({ embeddingApiKey: 'embedding-key', translationApiKey: 'translation-key' }),
      appPaths,
    );
    const decrypted = resolveReaderConfigSecrets({ secretsEncrypted: encrypted }, appPaths);
    assert.equal(decrypted.embeddingApiKey, 'embedding-key');
    assert.equal(decrypted.translationApiKey, 'translation-key');

    const legacy = { embeddingApiKey: 'legacy-key' };
    assert.deepEqual(resolveReaderConfigSecrets({ secrets: legacy }, appPaths), legacy);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing key or tampered ciphertext fails loudly instead of returning garbage', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-tamper-'));
  const appPaths = createAppPaths(root);
  mkdirSync(appPaths.dataDir, { recursive: true });

  try {
    const ciphertext = encryptSecretValue('secret-value', appPaths);
    const tampered = `${ciphertext.slice(0, -4)}AAAA`;
    assert.throws(() => decryptSecretValue(tampered, appPaths), /could not be decrypted/);

    rmSync(secretsKeyPath(appPaths), { force: true });
    assert.throws(() => decryptSecretValue(ciphertext, appPaths), /encryption key is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plain legacy values pass through unchanged', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-plain-'));
  try {
    assert.equal(decryptSecretValue('plain-key', createAppPaths(root)), 'plain-key');
    writeFileSync(path.join(root, 'note.txt'), 'x');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S7: corrupted key file is never overwritten and encryption fails closed without plaintext fallback', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-s7-'));
  const appPaths = createAppPaths(root);
  mkdirSync(appPaths.dataDir, { recursive: true });

  try {
    const keyPath = secretsKeyPath(appPaths);
    writeFileSync(keyPath, Buffer.from('corrupted-short-key'));

    assert.equal(encryptionAvailable(appPaths), false);
    assert.throws(
      () => encryptSecretValue('sk-must-not-fall-back', appPaths),
      /corrupted/i,
    );
    // Corrupted key file must NOT be silently overwritten!
    assert.equal(readFileSync(keyPath, 'utf8'), 'corrupted-short-key');

    // Missing appPaths/dataDir with no safeStorage must fail closed rather than returning plaintext
    assert.throws(
      () => encryptSecretValue('sk-no-storage', {}),
      /refusing to store plaintext/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S7: concurrent atomic key creation handles EEXIST by reading the existing key instead of overwriting', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-secrets-s7-race-'));
  const appPaths = createAppPaths(root);
  mkdirSync(appPaths.dataDir, { recursive: true });
  const keyPath = secretsKeyPath(appPaths);
  const existingKey = Buffer.alloc(32, 0x42);

  // Intercept fs.readFileSync + fs.linkSync once to simulate another process publishing the key between read and atomic link.
  const fs = require('node:fs');
  const originalRead = fs.readFileSync;
  const originalWrite = fs.writeFileSync;
  const originalLink = fs.linkSync;
  let simulatedRace = false;
  fs.readFileSync = function patchedRead(target, ...rest) {
    if (!simulatedRace && String(target) === keyPath) {
      const err = /** @type {Error & { code?: string }} */ (new Error('ENOENT'));
      err.code = 'ENOENT';
      throw err;
    }
    return Reflect.apply(originalRead, fs, [target, ...rest]);
  };
  fs.linkSync = function patchedLink(src, dest) {
    if (!simulatedRace && String(dest) === keyPath) {
      simulatedRace = true;
      assert.equal(originalRead(src).length, 32, 'temp key file must already contain all 32 bytes before publish');
      // Peer process publishes the real key before our atomic link completes
      Reflect.apply(originalWrite, fs, [keyPath, existingKey, { mode: 0o600 }]);
      const err = /** @type {Error & { code?: string }} */ (new Error('EEXIST'));
      err.code = 'EEXIST';
      throw err;
    }
    return Reflect.apply(originalLink, fs, [src, dest]);
  };

  try {
    const encrypted = encryptSecretValue('sk-race-safe', appPaths);
    assert.match(encrypted, /^enc:v2:/);
    assert.equal(Buffer.compare(originalRead(keyPath), existingKey), 0, 'existing key must not be overwritten');
    assert.equal(decryptSecretValue(encrypted, appPaths), 'sk-race-safe');
  } finally {
    fs.readFileSync = originalRead;
    fs.linkSync = originalLink;
    rmSync(root, { recursive: true, force: true });
  }
});
