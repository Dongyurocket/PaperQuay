'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  APP_SETTINGS_VERSION,
  SECRET_KEYS,
  SETTING_KEYS,
  isPlainObject: isRawPlainObject,
} = require('../../src/shared/appSettingsContract.cjs');
const { createOperationError } = require('../core/operationCatalog.cjs');

/**
 * Narrow unknown values to plain string-keyed records for strict checkJs.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return isRawPlainObject(value);
}

/**
 * Zero-plaintext secret guard & standalone public settings projection for MCP/CLI.
 *
 * Hard security boundaries:
 * 1. Never imports or invokes `electron/backend/appSettings.cjs` (`loadDocument`,
 *    legacy plaintext rescue/migration, or `getSecrets`) and never decrypts
 *    `secretsEncrypted` or reads key material from `PaperQuay-secrets.key`.
 * 2. Exposes only allowlisted non-sensitive settings plus a 3-boolean status
 *    object `{ configured, supported, migrationRequired }`.
 * 3. Blocks all `SECRET_KEYS`, `qaModelPresets`, credential-bearing external
 *    endpoint URLs (`*BaseUrl`, `*ApiUrl`, `*Endpoint`), sensitive local paths,
 *    and nested sensitive keys with `code: 'SECRET_FIELD_FORBIDDEN'`.
 * 4. Strips `usedToken`, URL userinfo, token query parameters, and auth headers
 *    from MinerU results and externalized errors.
 */

const MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION = 1;

const AES_SECRET_PREFIX = 'enc:v2:';
const SAFE_STORAGE_SECRET_PREFIX = 'enc:v1:';
const SECRETS_KEY_FILE = 'PaperQuay-secrets.key';

const ENDPOINT_KEY_PATTERN = /(BaseUrl|ApiUrl|Endpoint)$/i;
const SENSITIVE_KEY_PATTERN =
  /(secret|token|apikey|api_key|password|passwd|pwd|authorization|credential|cookie|privatekey|private_key|usedtoken|used_token|secretsencrypted)/i;

/**
 * External service endpoint URL keys that carry stored API keys/tokens.
 * External agents are forbidden from modifying these to prevent indirect token exfiltration.
 */
const CREDENTIAL_ENDPOINT_KEYS = Object.freeze(
  SETTING_KEYS.filter((key) => ENDPOINT_KEY_PATTERN.test(key)),
);

/**
 * Local filesystem path keys excluded from MCP/CLI public settings projection & patching.
 */
const SENSITIVE_PATH_KEYS = Object.freeze([
  'mineruCacheDir',
  'remotePdfDownloadDir',
  'zoteroLocalDataDir',
]);

/** @type {ReadonlySet<string>} */
const SECRET_KEY_SET = new Set([
  ...SECRET_KEYS,
  'secrets',
  'secretsEncrypted',
  'qaModelPresets',
]);

/** @type {ReadonlySet<string>} */
const CREDENTIAL_ENDPOINT_KEY_SET = new Set(CREDENTIAL_ENDPOINT_KEYS);

/** @type {ReadonlySet<string>} */
const SENSITIVE_PATH_KEY_SET = new Set(SENSITIVE_PATH_KEYS);

/**
 * Versioned allowlist of safe, non-sensitive business settings readable/writable by MCP/CLI.
 */
const MCP_PUBLIC_SETTINGS_ALLOWLIST = Object.freeze(
  SETTING_KEYS.filter(
    (key) =>
      !SECRET_KEY_SET.has(key) &&
      !CREDENTIAL_ENDPOINT_KEY_SET.has(key) &&
      !SENSITIVE_PATH_KEY_SET.has(key) &&
      !ENDPOINT_KEY_PATTERN.test(key) &&
      !SENSITIVE_KEY_PATTERN.test(key),
  ),
);

/** @type {ReadonlySet<string>} */
const PUBLIC_ALLOWLIST_SET = new Set(MCP_PUBLIC_SETTINGS_ALLOWLIST);

/** @type {ReadonlySet<string>} */
const SETTING_KEY_SET = new Set(SETTING_KEYS);

/** @type {ReadonlySet<string>} */
const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'auth',
  'authorization',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'x-api-key',
  'x-auth-token',
  'x-amz-signature',
  'x-amz-security-token',
  'x-amz-credential',
]);

/** @type {ReadonlySet<string>} */
const STRIPPED_OBJECT_KEYS_LOWER = new Set([
  'usedtoken',
  'used_token',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'cookie',
  'set-cookie',
  'secrets',
  'secretsencrypted',
  'qamodelpresets',
  ...SECRET_KEYS.map((key) => key.toLowerCase()),
]);

/**
 * @param {string} key
 * @returns {boolean}
 */
function isForbiddenSensitiveKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    SECRET_KEY_SET.has(trimmed) ||
    CREDENTIAL_ENDPOINT_KEY_SET.has(trimmed) ||
    SENSITIVE_PATH_KEY_SET.has(trimmed) ||
    STRIPPED_OBJECT_KEYS_LOWER.has(lower) ||
    ENDPOINT_KEY_PATTERN.test(trimmed) ||
    SENSITIVE_KEY_PATTERN.test(trimmed)
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function hasNonEmptySecretValue(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * Recursively inspect nested values for forbidden secret or credential-endpoint fields.
 * @param {unknown} value
 * @param {string} pathPrefix
 * @param {WeakSet<object>} seen
 */
function assertNoNestedSensitiveFields(value, pathPrefix, seen) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoNestedSensitiveFields(value[i], `${pathPrefix}[${i}]`, seen);
    }
    return;
  }

  for (const [nestedKey, nestedValue] of Object.entries(value)) {
    const fieldPath = `${pathPrefix}.${nestedKey}`;
    if (isForbiddenSensitiveKey(nestedKey)) {
      throw createOperationError(
        'SECRET_FIELD_FORBIDDEN',
        `Setting field "${fieldPath}" is forbidden for external agents`,
        { field: fieldPath, key: nestedKey },
      );
    }
    assertNoNestedSensitiveFields(nestedValue, fieldPath, seen);
  }
}

/**
 * Validate a settings patch submitted via MCP or CLI.
 * Any secret key, credential-bearing endpoint key, sensitive path key, or nested
 * sensitive field throws `code: 'SECRET_FIELD_FORBIDDEN'`.
 *
 * @param {unknown} patch
 * @returns {Record<string, unknown>}
 */
function assertAllowedSettingsPatch(patch) {
  if (!isPlainObject(patch)) {
    throw createOperationError(
      'SETTINGS_INVALID_PATCH',
      'Settings patch must be a JSON object',
    );
  }

  /** @type {Record<string, unknown>} */
  const validated = {};
  const seen = new WeakSet();

  for (const [key, value] of Object.entries(patch)) {
    if (isForbiddenSensitiveKey(key)) {
      throw createOperationError(
        'SECRET_FIELD_FORBIDDEN',
        `Setting key "${key}" is forbidden for external agents`,
        { key },
      );
    }

    if (!PUBLIC_ALLOWLIST_SET.has(key)) {
      if (SETTING_KEY_SET.has(key)) {
        throw createOperationError(
          'SECRET_FIELD_FORBIDDEN',
          `Setting key "${key}" is excluded from the public MCP allowlist`,
          { key },
        );
      }
      throw createOperationError(
        'SETTINGS_UNKNOWN_KEY',
        `Unknown setting key: ${key}`,
        { key },
      );
    }

    assertNoNestedSensitiveFields(value, key, seen);
    validated[key] = value;
  }

  return validated;
}

/**
 * Resolve the expected AES master key file path without reading its bytes.
 * @param {string} configFilePath
 * @param {{ dataDir?: string; secretsKeyPath?: string }} [options]
 * @returns {string}
 */
function resolveSecretsKeyFilePath(configFilePath, options = {}) {
  if (typeof options.secretsKeyPath === 'string' && options.secretsKeyPath.trim()) {
    return options.secretsKeyPath.trim();
  }
  if (typeof options.dataDir === 'string' && options.dataDir.trim()) {
    return path.join(path.dirname(options.dataDir.trim()), SECRETS_KEY_FILE);
  }
  if (typeof configFilePath !== 'string' || !configFilePath.trim()) {
    return '';
  }
  const configDir = path.dirname(path.resolve(configFilePath));
  const inferredDataDir = path.basename(configDir) === '.settings'
    ? path.dirname(configDir)
    : configDir;
  return path.join(path.dirname(inferredDataDir), SECRETS_KEY_FILE);
}

/**
 * Check whether a valid 32-byte AES master key file exists using stat metadata only.
 * Never reads or returns key bytes.
 * @param {string} keyFilePath
 * @returns {boolean}
 */
function hasValidAesKeyMetadata(keyFilePath) {
  if (!keyFilePath) return false;
  try {
    const stat = fs.statSync(keyFilePath, { throwIfNoEntry: false });
    return Boolean(stat && stat.isFile() && stat.size === 32);
  } catch {
    return false;
  }
}

/**
 * @typedef {{
 *   configured: boolean;
 *   supported: boolean;
 *   migrationRequired: boolean;
 * }} SecretStorageStatus
 */

/**
 * @typedef {{
 *   allowlistVersion: number;
 *   version: number;
 *   revision: number;
 *   updatedAt: number;
 *   settings: Record<string, unknown>;
 *   secretStatus: SecretStorageStatus;
 * }} PublicSettingsProjection
 */

/**
 * Read a standalone public projection directly from `paperquay.config.json`.
 *
 * Guarantees:
 * - Never calls `appSettings.cjs` (`loadDocument`, legacy migration, or `getSecrets`);
 * - Never writes to disk or mutates the config file;
 * - Never decrypts secrets or exposes plaintext, length, prefix, or masked tokens;
 * - Projects only `MCP_PUBLIC_SETTINGS_ALLOWLIST` keys and a 3-boolean `secretStatus`.
 *
 * @param {string} configFilePath
 * @param {{ dataDir?: string; secretsKeyPath?: string; safeStorageAvailable?: boolean }} [options]
 * @returns {PublicSettingsProjection}
 */
function readPublicSettingsProjection(configFilePath, options = {}) {
  const keyFilePath = resolveSecretsKeyFilePath(configFilePath, options);
  const safeStorageAvailable = options.safeStorageAvailable === true;

  /** @type {string | null} */
  let rawText = null;
  if (typeof configFilePath === 'string' && configFilePath.trim()) {
    try {
      rawText = fs.readFileSync(configFilePath, 'utf8');
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
        throw createOperationError(
          'SETTINGS_FILE_CORRUPT',
          'Failed to read settings file for public projection',
        );
      }
    }
  }

  if (rawText === null) {
    return {
      allowlistVersion: MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION,
      version: APP_SETTINGS_VERSION,
      revision: 0,
      updatedAt: 0,
      settings: {},
      secretStatus: {
        configured: false,
        supported: true,
        migrationRequired: false,
      },
    };
  }

  if (!rawText.trim()) {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings file is empty');
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings file is not valid JSON');
  }

  if (!isPlainObject(parsed)) {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings document must be a JSON object');
  }

  const rawVersion = Number(parsed.version);
  const version = Number.isFinite(rawVersion) && rawVersion >= 0 ? rawVersion : 0;
  if (version > APP_SETTINGS_VERSION) {
    throw createOperationError(
      'SETTINGS_VERSION_UNSUPPORTED',
      `Settings version ${version} is newer than supported version ${APP_SETTINGS_VERSION}`,
      { version, supportedVersion: APP_SETTINGS_VERSION },
    );
  }

  const revision = Number.isSafeInteger(parsed.revision) && Number(parsed.revision) >= 0
    ? Number(parsed.revision)
    : 0;
  const updatedAt = Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0;
  const rawSettings = isPlainObject(parsed.settings) ? parsed.settings : {};

  /** @type {Record<string, unknown>} */
  const projectedSettings = {};
  for (const allowedKey of MCP_PUBLIC_SETTINGS_ALLOWLIST) {
    if (Object.prototype.hasOwnProperty.call(rawSettings, allowedKey)) {
      projectedSettings[allowedKey] = stripSensitiveValue(rawSettings[allowedKey], new WeakSet());
    }
  }

  const encryptedBlob = typeof parsed.secretsEncrypted === 'string'
    ? parsed.secretsEncrypted.trim()
    : '';
  const hasEncryptedBlob = encryptedBlob.length > 0;
  const isAesV2 = encryptedBlob.startsWith(AES_SECRET_PREFIX);
  const isSafeStorageV1 = encryptedBlob.startsWith(SAFE_STORAGE_SECRET_PREFIX);

  const hasPlaintextSecretsObj = isPlainObject(parsed.secrets) &&
    Object.values(parsed.secrets).some((val) => hasNonEmptySecretValue(val));
  const hasStrayPlaintextInSettings = SECRET_KEYS.some(
    (secretKey) =>
      Object.prototype.hasOwnProperty.call(rawSettings, secretKey) &&
      hasNonEmptySecretValue(rawSettings[secretKey]),
  );
  const hasAnyPlaintext = hasPlaintextSecretsObj || hasStrayPlaintextInSettings;

  const configured = Boolean(hasEncryptedBlob || hasAnyPlaintext);
  const migrationRequired = Boolean(
    hasAnyPlaintext ||
    isSafeStorageV1 ||
    (configured && version < APP_SETTINGS_VERSION),
  );

  let supported = true;
  if (hasEncryptedBlob) {
    if (isAesV2) {
      supported = hasValidAesKeyMetadata(keyFilePath);
    } else if (isSafeStorageV1) {
      supported = safeStorageAvailable;
    } else {
      supported = false;
    }
  } else if (hasAnyPlaintext) {
    supported = false;
  }

  return {
    allowlistVersion: MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION,
    version,
    revision,
    updatedAt,
    settings: projectedSettings,
    secretStatus: {
      configured,
      supported,
      migrationRequired,
    },
  };
}

/**
 * Sanitize a single URL string by stripping userinfo, sensitive query params, and token fragments.
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeUrlString(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    const keysToDelete = [];
    for (const [paramName] of parsed.searchParams.entries()) {
      const lower = paramName.toLowerCase();
      if (
        SENSITIVE_QUERY_PARAM_NAMES.has(lower) ||
        SENSITIVE_KEY_PATTERN.test(lower)
      ) {
        keysToDelete.push(paramName);
      }
    }
    for (const paramName of keysToDelete) {
      parsed.searchParams.delete(paramName);
    }
    if (parsed.hash && /(token|secret|key|auth|password|sig)=/i.test(parsed.hash)) {
      parsed.hash = '';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(
      /(https?:\/\/)([^/\s@]+)@/gi,
      '$1',
    );
  }
}

/**
 * Redact auth headers, embedded credentials, URL userinfo/tokens, and key-like tokens in strings.
 * @param {string} text
 * @returns {string}
 */
function sanitizeStringValue(text) {
  let out = text;

  // Sanitize embedded http/https URLs first.
  out = out.replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => sanitizeUrlString(match));

  // Redact Authorization / Bearer / Basic header patterns.
  out = out.replace(
    /\b(Authorization\s*:\s*)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    '$1$2 [REDACTED]',
  );
  out = out.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1 [REDACTED]',
  );

  // Redact encrypted secret blobs and JWT / sk- API key patterns.
  out = out.replace(/\benc:v[12]:[^\s"'`,;)}\]]+/gi, '[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    '[REDACTED]',
  );

  // Redact inline key=value or key: value credential assignments.
  out = out.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|mineru[_-]?api[_-]?token|used[_-]?token|token|secret|password|passwd)\s*([=:])\s*([^\s"',;)}\]]+)/gi,
    '$1$2[REDACTED]',
  );

  return out;
}

/**
 * Recursively clone and strip sensitive keys/values from an arbitrary value.
 * @param {unknown} value
 * @param {WeakSet<object>} seen
 * @returns {unknown}
 */
function stripSensitiveValue(value, seen) {
  if (typeof value === 'string') {
    return sanitizeStringValue(value);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveValue(item, seen));
  }

  /** @type {Record<string, unknown>} */
  const cleaned = {};
  for (const [key, entryValue] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (
      STRIPPED_OBJECT_KEYS_LOWER.has(lower) ||
      lower === 'usedtoken' ||
      lower === 'used_token' ||
      lower === 'authorization' ||
      lower === 'x-api-key' ||
      lower === 'x-auth-token' ||
      lower === 'cookie' ||
      lower === 'set-cookie' ||
      lower === 'requestheaders' ||
      lower === 'password' ||
      lower === 'secret' ||
      lower === 'apikey' ||
      lower === 'api_key' ||
      lower === 'apitoken' ||
      lower === 'api_token'
    ) {
      continue;
    }

    if (lower === 'headers' && isPlainObject(entryValue)) {
      /** @type {Record<string, unknown>} */
      const cleanedHeaders = {};
      for (const [headerName, headerValue] of Object.entries(entryValue)) {
        const headerLower = headerName.toLowerCase();
        if (
          headerLower === 'authorization' ||
          headerLower === 'proxy-authorization' ||
          headerLower === 'x-api-key' ||
          headerLower === 'x-auth-token' ||
          headerLower === 'cookie' ||
          headerLower === 'set-cookie' ||
          SENSITIVE_KEY_PATTERN.test(headerLower)
        ) {
          continue;
        }
        cleanedHeaders[headerName] = stripSensitiveValue(headerValue, seen);
      }
      cleaned[key] = cleanedHeaders;
      continue;
    }

    cleaned[key] = stripSensitiveValue(entryValue, seen);
  }
  return cleaned;
}

/**
 * Strip `usedToken` (and any other token/header/URL credentials) from MinerU parse results.
 * Does not mutate the input object.
 *
 * @template T
 * @param {T} result
 * @returns {T}
 */
function stripSensitiveMineruFields(result) {
  return /** @type {T} */ (stripSensitiveValue(result, new WeakSet()));
}

/**
 * Sanitize an error for external MCP/CLI output: strips stack traces, headers,
 * credentials, tokens, URL userinfo/query secrets, and encrypted secret blobs.
 *
 * @param {unknown} error
 * @returns {{ code: string; message: string; details?: Record<string, unknown> }}
 */
function sanitizeErrorForExternal(error) {
  if (error instanceof Error) {
    const typed = /** @type {Error & { code?: unknown; details?: unknown }} */ (error);
    const code = typeof typed.code === 'string' && typed.code.trim()
      ? typed.code.trim()
      : 'INTERNAL_ERROR';
    const message = sanitizeStringValue(typed.message || code);
    const rawDetails = typed.details;
    if (rawDetails !== undefined) {
      const sanitizedDetails = stripSensitiveValue(rawDetails, new WeakSet());
      if (isPlainObject(sanitizedDetails) && Object.keys(sanitizedDetails).length > 0) {
        return { code, message, details: sanitizedDetails };
      }
    }
    return { code, message };
  }

  if (isPlainObject(error)) {
    const code = typeof error.code === 'string' && error.code.trim()
      ? error.code.trim()
      : 'INTERNAL_ERROR';
    const rawMessage = typeof error.message === 'string' && error.message.trim()
      ? error.message
      : code;
    const message = sanitizeStringValue(rawMessage);
    if (error.details !== undefined) {
      const sanitizedDetails = stripSensitiveValue(error.details, new WeakSet());
      if (isPlainObject(sanitizedDetails) && Object.keys(sanitizedDetails).length > 0) {
        return { code, message, details: sanitizedDetails };
      }
    }
    return { code, message };
  }

  return {
    code: 'INTERNAL_ERROR',
    message: sanitizeStringValue(String(error ?? 'Unknown error')),
  };
}

module.exports = {
  CREDENTIAL_ENDPOINT_KEYS,
  MCP_PUBLIC_SETTINGS_ALLOWLIST,
  MCP_PUBLIC_SETTINGS_ALLOWLIST_VERSION,
  SENSITIVE_PATH_KEYS,
  assertAllowedSettingsPatch,
  readPublicSettingsProjection,
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
};
