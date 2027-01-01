const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanString } = require('./textUtils.cjs');

const AES_SECRET_PREFIX = 'enc:v2:';
const SAFE_STORAGE_SECRET_PREFIX = 'enc:v1:';
const SECRETS_KEY_FILE = 'PaperQuay-secrets.key';

/**
 * API Key 落盘加密。
 *
 * 早期实现用 Electron safeStorage（DPAPI/Keychain），但独立运行的 MCP 进程
 * （`ELECTRON_RUN_AS_NODE=1` 的纯 Node 语义）无法调用 safeStorage，会读不到
 * embedding key，笔记向量索引与混合检索随之失效。这里改为 AES-256-GCM：
 * 密钥保存在 `<userData>/PaperQuay-secrets.key`（dataDir 的父目录），不在
 * 渲染层可读的 dataDir 内，因此 IPC 文件命令读不到它；同一用户下的本地
 * 进程仍可读取，与 DPAPI 的同用户威胁模型一致。
 *
 * 仍然支持读取旧的 `enc:v1:`（safeStorage）密文；新写入一律用 `enc:v2:`。
 */

const { getElectronModule } = require('../shared/electronRuntime.cjs');

function getSafeStorage() {
  const electron = getElectronModule();
  return electron && electron.safeStorage ? electron.safeStorage : null;
}

function isSafeStorageAvailable() {
  const safeStorage = getSafeStorage();
  if (!safeStorage) return false;
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function secretsKeyPath(appPaths) {
  const dataDir = cleanString(appPaths?.dataDir);
  if (!dataDir) return '';
  return path.join(path.dirname(dataDir), SECRETS_KEY_FILE);
}

const NON_HARDLINK_CODES = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP']);

function loadSecretsKey(appPaths, { create = false } = {}) {
  const keyPath = secretsKeyPath(appPaths);
  if (!keyPath) return null;

  const readValidatedExistingKey = () => {
    const existing = fs.readFileSync(keyPath);
    if (existing.length === 32) return existing;
    throw new Error(
      `The settings encryption key file is corrupted (expected 32 bytes, found ${existing.length} bytes): ${keyPath}`,
    );
  };

  try {
    return readValidatedExistingKey();
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (create) throw error;
      console.warn('[paperquay] Failed to read the secrets key file.', error);
      return null;
    }
  }

  if (!create) return null;

  const key = crypto.randomBytes(32);
  const keyDir = path.dirname(keyPath);
  fs.mkdirSync(keyDir, { recursive: true });

  const readExistingAfterRace = (originalError) => {
    let lastError = originalError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return readValidatedExistingKey();
      } catch (readError) {
        lastError = readError;
      }
    }
    throw lastError;
  };

  const tmpPath = path.join(
    keyDir,
    `.${SECRETS_KEY_FILE}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );

  let fd = null;
  try {
    // Write & fsync the complete 32-byte key in a unique sibling temp file first,
    // then atomically publish via hard link so concurrent processes never observe a 0-byte key file.
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, key);
    try {
      fs.fsyncSync(fd);
    } catch (syncError) {
      if (!(process.platform === 'win32' && (syncError?.code === 'EPERM' || syncError?.code === 'EINVAL'))) {
        throw syncError;
      }
    }
    fs.closeSync(fd);
    fd = null;

    try {
      fs.linkSync(tmpPath, keyPath);
      return key;
    } catch (linkError) {
      if (linkError?.code === 'EEXIST') {
        return readExistingAfterRace(linkError);
      }
      if (NON_HARDLINK_CODES.has(linkError?.code)) {
        try {
          fs.writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
          return key;
        } catch (writeError) {
          if (writeError?.code === 'EEXIST') {
            return readExistingAfterRace(writeError);
          }
          throw writeError;
        }
      }
      throw linkError;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function encryptWithAes(value, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${AES_SECRET_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptWithAes(value, key) {
  const [ivPart, tagPart, cipherPart] = value.slice(AES_SECRET_PREFIX.length).split(':');
  if (!ivPart || !tagPart || !cipherPart) {
    throw new Error('Encrypted secret payload is malformed.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(cipherPart, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function encryptSecretValue(value, appPaths) {
  if (typeof value !== 'string' || !value) return value;
  if (value.startsWith(AES_SECRET_PREFIX) || value.startsWith(SAFE_STORAGE_SECRET_PREFIX)) {
    return value;
  }

  let aesError = null;
  const hasDataDir = Boolean(secretsKeyPath(appPaths));
  if (hasDataDir) {
    try {
      const key = loadSecretsKey(appPaths, { create: true });
      if (key) {
        return encryptWithAes(value, key);
      }
    } catch (error) {
      aesError = error;
      console.warn('[paperquay] Failed to encrypt a secret with AES-GCM.', error);
      // 密钥文件本身已损坏时不静默降级或覆盖，直接 fail-closed 报错。
      if (error instanceof Error && /corrupted/i.test(error.message)) {
        throw error;
      }
    }
  }

  if (isSafeStorageAvailable()) {
    try {
      const encrypted = getSafeStorage().encryptString(value);
      return `${SAFE_STORAGE_SECRET_PREFIX}${Buffer.from(encrypted).toString('base64')}`;
    } catch (error) {
      aesError = aesError ?? error;
    }
  }

  throw new Error(
    `Unable to encrypt secret value safely; refusing to store plaintext.${aesError instanceof Error ? ` (${aesError.message})` : ''}`,
  );
}

function decryptSecretValue(value, appPaths) {
  if (typeof value !== 'string') return value;

  if (value.startsWith(AES_SECRET_PREFIX)) {
    const key = loadSecretsKey(appPaths, { create: false });
    if (!key) {
      throw new Error(
        'The settings encryption key is missing; re-enter the API keys in Settings on this machine.',
      );
    }
    try {
      return decryptWithAes(value, key);
    } catch (error) {
      throw new Error(
        `The stored API key could not be decrypted on this machine. Re-enter it in Settings. (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  if (value.startsWith(SAFE_STORAGE_SECRET_PREFIX)) {
    const safeStorage = getSafeStorage();
    if (!safeStorage) {
      throw new Error('Encrypted settings require Electron safeStorage, which is not available here.');
    }
    try {
      return safeStorage.decryptString(
        Buffer.from(value.slice(SAFE_STORAGE_SECRET_PREFIX.length), 'base64'),
      );
    } catch (error) {
      throw new Error(
        `The stored API key could not be decrypted on this machine. Re-enter it in Settings. (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  // 旧版明文配置。
  return value;
}

/**
 * 从 `paperquay.config.json` 解析 secrets：
 * - 旧的明文 `secrets` 直接返回；
 * - `secretsEncrypted` 解密后返回；
 * - 不可用时返回 null（调用方按「未配置」处理）。
 */
function resolveReaderConfigSecrets(rawConfig, appPaths) {
  if (!rawConfig || typeof rawConfig !== 'object') return null;

  if (rawConfig.secrets && typeof rawConfig.secrets === 'object' && !Array.isArray(rawConfig.secrets)) {
    return rawConfig.secrets;
  }

  const encrypted = rawConfig.secretsEncrypted;
  if (typeof encrypted !== 'string' || !encrypted) return null;

  try {
    const decrypted = decryptSecretValue(encrypted, appPaths);
    const parsed = JSON.parse(decrypted);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    console.warn('[paperquay] Failed to decrypt the reader config secrets.', error);
    return null;
  }
}

function encryptionAvailable(appPaths) {
  try {
    if (loadSecretsKey(appPaths, { create: false })) return true;
  } catch {
    return false;
  }
  return isSafeStorageAvailable();
}

module.exports = {
  AES_SECRET_PREFIX,
  SAFE_STORAGE_SECRET_PREFIX,
  SECRETS_KEY_FILE,
  decryptSecretValue,
  encryptSecretValue,
  encryptionAvailable,
  resolveReaderConfigSecrets,
  secretsKeyPath,
};
