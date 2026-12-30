'use strict';

/**
 * Batch D4 Runtime Diagnostics domain (1 Tool + 1 Resource):
 * - `inspect_runtime_diagnostics` (RO)
 * - `buildServerCapabilitiesResource(service, options)` -> `paperquay://server/capabilities`
 *
 * Security guarantees:
 * - Zero plaintext secrets, zero masked tokens, zero raw credential URLs, and zero
 *   sensitive local filesystem paths are ever emitted.
 * - Exposes only sanitized 3-boolean readiness objects (`configured`, `supported`,
 *   `migrationRequired`) and non-sensitive runtime telemetry.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { defineOperation } = require('../../core/operationCatalog.cjs');
const { readPublicSettingsProjection } = require('../../shared/mcpSecretGuard.cjs');
const { resolvePdfJsRuntime } = require('../../pdfJsAssets.cjs');
const { DatabaseSync } = require('../../backend/nodeSqlite.cjs');
const { loadSqliteVec } = require('../../shared/sqliteVec.cjs');
const { inspectIndexingRuntime } = require('../../backend/rag/indexPipeline.cjs');
const { isAllowedMineruEndpoint, isMineruV4BatchApiEndpoint } = require('../../backend/mineruCommands.cjs');
const {
  AES_SECRET_PREFIX,
  SAFE_STORAGE_SECRET_PREFIX,
  resolveReaderConfigSecrets,
} = require('../../backend/secretStorage.cjs');
const { MINERU_API_BASE, parseMineruTokens } = require('../../backend/utils.cjs');
const { normalizeRerankProvider } = require('../../../src/shared/appSettingsContract.cjs');
const { cleanString } = require('./shared.cjs');
const { getActiveJobCount, isBackupRestorePending } = require('./indexJobs.cjs');

const PACKAGE_VERSION = require('../../../package.json').version;

const SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR = Object.freeze({
  uri: 'paperquay://server/capabilities',
  name: 'PaperQuay Server Capabilities',
  description:
    'Runtime server capabilities: version, active MCP profile, toolCount, toolNamesHash, parallelWriteMode, supportsBatchIndex, rebuildRunnerAvailable, and pdfjsAvailable.',
  mimeType: 'application/json',
});

/**
 * Probe whether `sqlite-vec` can load onto an in-memory `node:sqlite` connection.
 * @returns {{ available: boolean; loadable: boolean }}
 */
function probeSqliteVecRuntime() {
  /** @type {any} */
  let db = null;
  try {
    db = new DatabaseSync(':memory:', { allowExtension: true });
    loadSqliteVec(db, { toggleExtension: true });
    return { available: true, loadable: true };
  } catch {
    return { available: false, loadable: false };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Inspect non-sensitive MinerU & Rerank 3-boolean readiness from `paperquay.config.json`.
 * Never returns keys, tokens, masks, endpoints, or sensitive paths.
 *
 * @param {any} appPaths
 */
function inspectServiceReadiness(appPaths) {
  const configPath = cleanString(appPaths?.configPath);
  /** @type {Record<string, any> | null} */
  let rawConfig = null;
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawConfig = parsed;
      }
    } catch {
      rawConfig = null;
    }
  }

  const rawSettings = rawConfig?.settings && typeof rawConfig.settings === 'object'
    ? rawConfig.settings
    : {};
  const encryptedBlob = typeof rawConfig?.secretsEncrypted === 'string'
    ? rawConfig.secretsEncrypted.trim()
    : '';
  const hasV1 = encryptedBlob.startsWith(SAFE_STORAGE_SECRET_PREFIX);
  const hasV2 = encryptedBlob.startsWith(AES_SECRET_PREFIX);

  const decryptedSecrets = rawConfig ? resolveReaderConfigSecrets(rawConfig, appPaths) : null;
  const v1Blocked = Boolean(rawConfig && !decryptedSecrets && hasV1);
  const v2Unavailable = Boolean(rawConfig && !decryptedSecrets && hasV2);

  // MinerU readiness (never exposes token or URL!)
  const rawMineruBase = cleanString(rawSettings.mineruApiBaseUrl) || MINERU_API_BASE;
  const mineruEndpointAllowed = isAllowedMineruEndpoint(rawMineruBase);
  const mineruIsCloud = isMineruV4BatchApiEndpoint(rawMineruBase);
  const hasMineruToken = parseMineruTokens(cleanString(decryptedSecrets?.mineruApiToken)).length > 0;
  const mineruConfigured = mineruIsCloud
    ? Boolean(hasMineruToken || v1Blocked || v2Unavailable)
    : Boolean(cleanString(rawSettings.mineruApiBaseUrl));
  const mineruMigrationRequired = Boolean(mineruIsCloud && v1Blocked);
  const mineruSupported = mineruEndpointAllowed && (
    mineruIsCloud
      ? Boolean(hasMineruToken && !v1Blocked && !v2Unavailable)
      : mineruConfigured
  );

  // Rerank readiness (never exposes apiKey or URL!)
  const rerankEnabled = rawSettings.rerankEnabled === true;
  const rerankProvider = normalizeRerankProvider(rawSettings.rerankProvider);
  const hasRerankModel = Boolean(cleanString(rawSettings.rerankModel) || rerankProvider !== 'custom');
  const hasRerankKey = Boolean(cleanString(decryptedSecrets?.rerankApiKey));
  const rerankConfigured = Boolean(rerankEnabled && hasRerankModel && (hasRerankKey || v1Blocked || v2Unavailable));
  const rerankMigrationRequired = Boolean(rerankEnabled && v1Blocked);
  const rerankSupported = Boolean(rerankEnabled && hasRerankModel && hasRerankKey && !v1Blocked && !v2Unavailable);

  return {
    mineru: {
      mode: mineruConfigured ? (mineruIsCloud ? 'cloud' : 'local') : 'unconfigured',
      endpointAllowed: mineruEndpointAllowed,
      configured: mineruConfigured,
      supported: mineruSupported,
      migrationRequired: mineruMigrationRequired,
    },
    rerank: {
      enabled: rerankEnabled,
      provider: rerankProvider,
      llmFallbackEnabled: rawSettings.rerankLlmFallbackEnabled === true,
      configured: rerankConfigured,
      supported: rerankSupported,
      migrationRequired: rerankMigrationRequired,
    },
  };
}

/**
 * Tool (RO): `inspect_runtime_diagnostics`
 * Summarize Node, SQLite, sqlite-vec, PDF.js, Embedding, MinerU, Rerank, and
 * secret storage readiness with strictly sanitized 3-boolean flags (zero secrets/masks/paths).
 *
 * @param {any} service
 */
function inspectRuntimeDiagnostics(service) {
  const [major = 0, minor = 0] = String(process.versions.node || '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const nodeSupported = major > 22 || (major === 22 && minor >= 13);

  const appPaths = service?.appPaths || {};
  const dataDir = cleanString(appPaths.dataDir);
  const configPath = cleanString(appPaths.configPath);

  const pdfjs = resolvePdfJsRuntime({ dataDir });
  const sqliteVec = probeSqliteVecRuntime();
  const indexing = inspectIndexingRuntime(appPaths, { embedBatchFn: service?.embedBatchFn });
  const extraServices = inspectServiceReadiness(appPaths);

  let secretProjection;
  try {
    secretProjection = readPublicSettingsProjection(configPath, { dataDir });
  } catch {
    secretProjection = {
      secretStatus: { configured: false, supported: false, migrationRequired: false },
    };
  }

  let sqliteAvailable = false;
  try {
    const probeDb = new DatabaseSync(':memory:');
    probeDb.prepare('SELECT 1 AS ok').get();
    probeDb.close();
    sqliteAvailable = true;
  } catch {
    sqliteAvailable = false;
  }

  const parallelWriteMode = typeof service?.isAutonomousParallelWriteEnabled === 'function'
    && service.isAutonomousParallelWriteEnabled()
    ? 'autonomous'
    : 'strict';

  return {
    version: PACKAGE_VERSION,
    node: {
      version: process.versions.node,
      major,
      minor,
      supported: nodeSupported,
      platform: process.platform,
      arch: process.arch,
    },
    sqlite: {
      available: sqliteAvailable,
      libraryDbExists: Boolean(appPaths.libraryDatabasePath && fs.existsSync(appPaths.libraryDatabasePath)),
      notesDbExists: Boolean(appPaths.notesDatabasePath && fs.existsSync(appPaths.notesDatabasePath)),
      ragDbExists: Boolean(appPaths.ragDatabasePath && fs.existsSync(appPaths.ragDatabasePath)),
    },
    sqliteVec,
    pdfjs: {
      available: Boolean(pdfjs.pdfModulePath),
      source: pdfjs.source,
      hasCmaps: Boolean(pdfjs.cmapsDir),
      hasStandardFonts: Boolean(pdfjs.standardFontsDir),
      hasImageDecoders: Boolean(pdfjs.imageDecodersDir),
    },
    secrets: {
      configured: Boolean(secretProjection.secretStatus.configured),
      supported: Boolean(secretProjection.secretStatus.supported),
      migrationRequired: Boolean(secretProjection.secretStatus.migrationRequired),
    },
    embedding: {
      configured: Boolean(indexing.runtime.configured),
      supported: Boolean(indexing.runtime.supported),
      migrationRequired: Boolean(indexing.runtime.migrationRequired),
      modelKey: indexing.runtime.embeddingModelKey || null,
      ragSourceMode: indexing.runtime.ragSourceMode,
    },
    mineru: extraServices.mineru,
    rerank: extraServices.rerank,
    parallelWrite: {
      mode: parallelWriteMode,
      writeDisabled: cleanString(process.env.PAPERQUAY_MCP_WRITE).toLowerCase() === 'off',
      backupRestorePending: isBackupRestorePending(dataDir),
    },
    backgroundJobs: {
      activeCount: getActiveJobCount(service),
    },
  };
}

/**
 * Deterministic ASCII/codepoint sort comparator.
 * @param {string} a
 * @param {string} b
 */
function compareCodepoint(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Build the `paperquay://server/capabilities` resource payload.
 *
 * @param {any} service
 * @param {{
 *   serverVersion?: string;
 *   profile?: 'full' | 'core' | string;
 *   catalog?: { summarizeProfile?: (profile?: 'full' | 'core') => { toolCount: number; toolNamesHash: string; toolNames: readonly string[] } };
 *   toolNames?: readonly string[];
 * }} [options]
 */
function buildServerCapabilitiesResource(service, options = {}) {
  const rawProfile = cleanString(options.profile || process.env.PAPERQUAY_MCP_PROFILE).toLowerCase();
  const profile = rawProfile === 'core' ? 'core' : 'full';
  const version = cleanString(options.serverVersion) || PACKAGE_VERSION;

  let toolCount = 0;
  let toolNamesHash = '';

  if (options.catalog && typeof options.catalog.summarizeProfile === 'function') {
    const summary = options.catalog.summarizeProfile(profile);
    toolCount = summary.toolCount;
    toolNamesHash = summary.toolNamesHash;
  } else {
    /** @type {string[]} */
    let names;
    if (Array.isArray(options.toolNames)) {
      names = [...new Set(options.toolNames.map((n) => cleanString(n)).filter(Boolean))].sort(compareCodepoint);
    } else {
      try {
        const mcpTools = require('../mcpTools.cjs');
        names = Array.isArray(mcpTools?.TOOLS)
          ? mcpTools.TOOLS.map((/** @type {any} */ t) => cleanString(t?.name)).filter(Boolean).sort(compareCodepoint)
          : [];
      } catch {
        names = [];
      }
    }
    toolCount = names.length;
    toolNamesHash = crypto.createHash('sha256').update(names.join('\n'), 'utf8').digest('hex');
  }

  const dataDir = cleanString(service?.appPaths?.dataDir);
  const pdfjs = resolvePdfJsRuntime({ dataDir });
  const parallelWriteMode = typeof service?.isAutonomousParallelWriteEnabled === 'function'
    && service.isAutonomousParallelWriteEnabled()
    ? 'autonomous'
    : 'strict';

  return {
    uri: SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR.uri,
    version,
    profile,
    toolCount,
    toolNamesHash,
    parallelWriteMode,
    writeDisabled: cleanString(process.env.PAPERQUAY_MCP_WRITE).toLowerCase() === 'off',
    supportsBatchIndex: true,
    supportsAsyncJobs: true,
    rebuildRunnerAvailable: Boolean(service?.pdfRebuildRunner),
    pdfjsAvailable: Boolean(pdfjs.pdfModulePath),
  };
}

const INSPECT_RUNTIME_DIAGNOSTICS_SCHEMA = {
  type: 'object',
  properties: {},
};

const DIAGNOSTICS_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'diagnostics.inspect_runtime',
    domain: 'diagnostics',
    readOnly: true,
    writeClass: 'read',
    inputSchema: INSPECT_RUNTIME_DIAGNOSTICS_SCHEMA,
    mcpMeta: {
      name: 'inspect_runtime_diagnostics',
      description:
        'Inspect local PaperQuay runtime readiness across Node, SQLite, sqlite-vec, PDF.js/CMap/fonts, Embedding, MinerU, Rerank, and secret storage using sanitized 3-boolean flags (configured, supported, migrationRequired). Never returns secrets, masks, or sensitive paths.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['doctor', 'runtime'],
      summary: 'Inspect runtime diagnostics for Node, SQLite, sqlite-vec, PDF.js, and AI services',
      supportsJsonl: false,
    },
    handler: (ctx) => inspectRuntimeDiagnostics(ctx.service),
  }),
]);

const DIAGNOSTICS_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'inspect_runtime_diagnostics',
    domain: 'diagnostics',
    method: 'inspectRuntimeDiagnostics',
    writeClass: 'read',
    annotations: DIAGNOSTICS_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: DIAGNOSTICS_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: INSPECT_RUNTIME_DIAGNOSTICS_SCHEMA,
  },
]);

module.exports = {
  DIAGNOSTICS_OPERATION_DEFINITIONS,
  DIAGNOSTICS_TOOL_DEFINITIONS,
  INSPECT_RUNTIME_DIAGNOSTICS_SCHEMA,
  SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR,
  buildServerCapabilitiesResource,
  inspectRuntimeDiagnostics,
};
