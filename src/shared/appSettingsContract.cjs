'use strict';

/**
 * 单一应用设置文档的契约（主进程与渲染层共用）。
 *
 * 文档取代了此前四个所有者：
 *   - Notes 整对象写 localStorage；
 *   - Reader 整对象写 localStorage 与配置文件；
 *   - SQLite library_settings 的 zoteroLocalDataDir；
 *   - Reader 的 500ms 双写 effect。
 *
 * 主进程持有唯一副本，写入只接受「按键 patch + revision 校验」，渲染层只做
 * 只读缓存。`SETTING_KEYS` / `SECRET_KEYS` 与 ReaderSettings / ReaderSecrets
 * 的键集合由 tests/appSettingsStore.test.ts 对照 DEFAULT_SETTINGS 锁定。
 */

const APP_SETTINGS_VERSION = 2;
const AI_REPAIR_CONCURRENCY_MIN = 1;
const AI_REPAIR_CONCURRENCY_DEFAULT = 3;
const AI_REPAIR_CONCURRENCY_MAX = 16;
const AI_REPAIR_BATCH_SIZE_DEFAULT = 20;
const AI_REPAIR_BATCH_SIZE_MIN = 1;
const AI_REPAIR_BATCH_SIZE_MAX = 10_000;
const AI_REPAIR_BATCH_SIZE_PRESETS = Object.freeze([20, 50, 100, 200, 0]);
const OVERVIEW_CONCURRENCY_MIN = 1;
const OVERVIEW_CONCURRENCY_DEFAULT = 3;
const OVERVIEW_CONCURRENCY_MAX = 32;
const OVERVIEW_LOW_REASONING_DEFAULT = false;
const DEFAULT_RAG_EMBEDDING_CONCURRENCY = 3;
const MIN_RAG_EMBEDDING_CONCURRENCY = 1;
const MAX_RAG_EMBEDDING_CONCURRENCY = 6;
const RERANK_PROVIDERS = Object.freeze(['siliconflow', 'dashscope', 'cohere', 'jina', 'custom']);
const DEFAULT_RERANK_PROVIDER = 'siliconflow';
const DEFAULT_RERANK_TOP_N = 8;
const MIN_RERANK_TOP_N = 1;
const MAX_RERANK_TOP_N = 30;
const MCP_CUSTOM_SKILL_DIRS_MAX = 16;

const SETTING_KEYS = Object.freeze([
  'uiLanguage',
  'autoLoadSiblingJson',
  'autoMineruParse',
  'autoGenerateSummary',
  'localRagEnabled',
  'localRagTopK',
  'qaQueryRewriteEnabled',
  'qaRetrievalMode',
  'qaMaxRounds',
  'ragSourceMode',
  'ragVectorQuantization',
  'ragAutoIndexAfterParse',
  'ragAutoRetryFailed',
  'ragAutoRetryMaxAttempts',
  'ragAutoRetryIntervalMinutes',
  'libraryBatchConcurrency',
  'showLibraryReadingHeatmap',
  'enablePdfReadingHeatmap',
  'enableSelectionTranslation',
  'highlightSelectionTranslation',
  'enablePdfParagraphTranslationPopover',
  'autoTranslateSelection',
  'smoothScroll',
  'compactReading',
  'readerFontFamily',
  'pdfReadingAppearance',
  'showBlockMeta',
  'hidePageDecorationsInBlockView',
  'softPageShadow',
  'mineruApiBaseUrl',
  'mineruModelVersion',
  'mineruLanguage',
  'mineruOcrMode',
  'mineruCacheDir',
  'remotePdfDownloadDir',
  'translationBatchSize',
  'translationConcurrency',
  'translationRequestsPerMinute',
  'translationBaseUrl',
  'translationModel',
  'summaryBaseUrl',
  'summaryModel',
  'translationModelPresetId',
  'selectionTranslationModelPresetId',
  'summaryModelPresetId',
  'reviewModelPresetId',
  'embeddingBaseUrl',
  'embeddingModel',
  'embeddingDimensions',
  'embeddingRequestTimeoutSeconds',
  'embeddingBatchSize',
  'ragEmbeddingConcurrency',
  'rerankEnabled',
  'rerankProvider',
  'rerankBaseUrl',
  'rerankModel',
  'rerankLlmFallbackEnabled',
  'rerankTopN',
  'modelRuntimeConfigs',
  'ragEmbeddingModelPresetId',
  'summarySourceMode',
  'summaryOutputLanguage',
  'qaSourceMode',
  'translationProvider',
  'selectionTranslationProvider',
  'translationSourceLanguage',
  'translationTargetLanguage',
  'translationDisplayMode',
  'translationGlossary',
  'translationStyleRules',
  'qaAdditionalInstructions',
  'summaryAdditionalInstructions',
  'noteDistillOutputLanguage',
  'qaQuickTemplates',
  'qaCustomResearchSkills',
  'qaActivePresetId',
  'aiRepairPresetId',
  'aiRepairConcurrency',
  'aiRepairBatchSize',
  'aiRepairLowReasoning',
  'overviewConcurrency',
  'overviewLowReasoning',
  'noteCitationStyle',
  'notesVaultAutoSyncEnabled',
  'notesVaultAutoSyncIntervalMinutes',
  'mcpAllowParallelWrite',
  'mcpCustomSkillDirs',
]);

const SECRET_KEYS = Object.freeze([
  'retainPdfPaddleToken',
  'retainPdfMineruToken',
  'retainPdfTranslationApiKey',
  'openAlexApiKey',
  'mineruApiToken',
  'translationApiKey',
  'summaryApiKey',
  'embeddingApiKey',
  'rerankApiKey',
  'zoteroApiKey',
  'zoteroUserId',
  'qaModelPresets',
]);

const NOTE_CITATION_STYLES = Object.freeze(['gbt7714', 'apa7', 'ieee']);
const PDF_READING_APPEARANCES = Object.freeze(['original', 'dim', 'sepia', 'dark-invert']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function contractError(code, message, details) {
  /** @type {Error & { code?: string; details?: any }} */
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function normalizePatch(patch, allowedKeys, label) {
  if (!isPlainObject(patch)) {
    throw contractError('SETTINGS_INVALID_PATCH', `${label} patch must be a JSON object`);
  }

  const normalized = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!allowedKeys.includes(key)) {
      throw contractError('SETTINGS_UNKNOWN_KEY', `Unknown ${label} key: ${key}`, { key });
    }
    normalized[key] = value;
  }
  return normalized;
}

function normalizeAiRepairConcurrency(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return AI_REPAIR_CONCURRENCY_DEFAULT;
  }
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return AI_REPAIR_CONCURRENCY_DEFAULT;
  }
  return Math.max(
    AI_REPAIR_CONCURRENCY_MIN,
    Math.min(AI_REPAIR_CONCURRENCY_MAX, Math.round(numeric)),
  );
}

function normalizeAiRepairBatchSize(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return AI_REPAIR_BATCH_SIZE_DEFAULT;
  }
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return AI_REPAIR_BATCH_SIZE_DEFAULT;
  }
  if (numeric === 0) {
    return 0;
  }
  if (numeric < 0) {
    return AI_REPAIR_BATCH_SIZE_DEFAULT;
  }
  return Math.max(
    AI_REPAIR_BATCH_SIZE_MIN,
    Math.min(AI_REPAIR_BATCH_SIZE_MAX, Math.trunc(numeric)),
  );
}

function normalizeOverviewConcurrency(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return OVERVIEW_CONCURRENCY_DEFAULT;
  }
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return OVERVIEW_CONCURRENCY_DEFAULT;
  }
  return Math.max(
    OVERVIEW_CONCURRENCY_MIN,
    Math.min(OVERVIEW_CONCURRENCY_MAX, Math.round(numeric)),
  );
}

function normalizeOverviewLowReasoning(value) {
  return value === true ? true : OVERVIEW_LOW_REASONING_DEFAULT;
}

function normalizeRagEmbeddingConcurrency(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return DEFAULT_RAG_EMBEDDING_CONCURRENCY;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_RAG_EMBEDDING_CONCURRENCY;
  }
  return Math.max(
    MIN_RAG_EMBEDDING_CONCURRENCY,
    Math.min(MAX_RAG_EMBEDDING_CONCURRENCY, Math.round(numeric)),
  );
}

function normalizeRerankProvider(value) {
  if (typeof value !== 'string') {
    return DEFAULT_RERANK_PROVIDER;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'openai-compatible' || normalized === 'openai_compatible') {
    return 'custom';
  }
  return RERANK_PROVIDERS.includes(normalized) ? normalized : DEFAULT_RERANK_PROVIDER;
}

function normalizeRerankTopN(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return DEFAULT_RERANK_TOP_N;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_RERANK_TOP_N;
  }
  return Math.max(
    MIN_RERANK_TOP_N,
    Math.min(MAX_RERANK_TOP_N, Math.round(numeric)),
  );
}

function normalizeRerankString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeMcpCustomSkillDirs(value) {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((dir) => typeof dir === 'string')
        .map((dir) => dir.trim())
        .filter(Boolean),
    ),
  ].slice(0, MCP_CUSTOM_SKILL_DIRS_MAX);
}

function normalizeKnownSettingsInPlace(target) {
  if (Object.prototype.hasOwnProperty.call(target, 'aiRepairConcurrency')) {
    target.aiRepairConcurrency = normalizeAiRepairConcurrency(
      target.aiRepairConcurrency,
    );
  }
  if (Object.prototype.hasOwnProperty.call(target, 'aiRepairBatchSize')) {
    target.aiRepairBatchSize = normalizeAiRepairBatchSize(
      target.aiRepairBatchSize,
    );
  }
  if (Object.prototype.hasOwnProperty.call(target, 'overviewConcurrency')) {
    target.overviewConcurrency = normalizeOverviewConcurrency(
      target.overviewConcurrency,
    );
  }
  if (Object.prototype.hasOwnProperty.call(target, 'overviewLowReasoning')) {
    target.overviewLowReasoning = normalizeOverviewLowReasoning(
      target.overviewLowReasoning,
    );
  }
  if (Object.prototype.hasOwnProperty.call(target, 'ragEmbeddingConcurrency')) {
    target.ragEmbeddingConcurrency = normalizeRagEmbeddingConcurrency(
      target.ragEmbeddingConcurrency,
    );
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankEnabled')) {
    target.rerankEnabled = target.rerankEnabled === true;
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankProvider')) {
    target.rerankProvider = normalizeRerankProvider(target.rerankProvider);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankBaseUrl')) {
    target.rerankBaseUrl = normalizeRerankString(target.rerankBaseUrl);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankModel')) {
    target.rerankModel = normalizeRerankString(target.rerankModel);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankLlmFallbackEnabled')) {
    target.rerankLlmFallbackEnabled = target.rerankLlmFallbackEnabled === true;
  }
  if (Object.prototype.hasOwnProperty.call(target, 'rerankTopN')) {
    target.rerankTopN = normalizeRerankTopN(target.rerankTopN);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'mcpAllowParallelWrite')) {
    target.mcpAllowParallelWrite = target.mcpAllowParallelWrite === true;
  }
  if (Object.prototype.hasOwnProperty.call(target, 'mcpCustomSkillDirs')) {
    target.mcpCustomSkillDirs = normalizeMcpCustomSkillDirs(target.mcpCustomSkillDirs);
  }
  return target;
}

function stripSecretKeysInPlace(target) {
  let stripped = false;
  for (const secretKey of SECRET_KEYS) {
    if (Object.prototype.hasOwnProperty.call(target, secretKey)) {
      delete target[secretKey];
      stripped = true;
    }
  }
  return stripped;
}

function normalizeSettingsPatch(patch) {
  const normalized = normalizePatch(patch, SETTING_KEYS, 'settings');
  return normalizeKnownSettingsInPlace(normalized);
}

function normalizeSecretsPatch(patch) {
  return normalizePatch(patch, SECRET_KEYS, 'secrets');
}

function normalizeNoteCitationStyle(value) {
  return NOTE_CITATION_STYLES.includes(value) ? value : null;
}

/**
 * 读取任意历史版本的配置文档并迁移到当前版本。
 * - 版本 0/1（旧配置文件、localStorage 快照）直接升级；
 * - 更高版本视为不兼容，拒绝读取而不是用旧代码覆盖；
 * - 损坏/非对象文档抛 SETTINGS_FILE_CORRUPT。
 */
function migrateAppSettingsDocument(raw) {
  if (raw === null || raw === undefined) {
    return {
      version: APP_SETTINGS_VERSION,
      revision: 0,
      settings: {},
      secrets: null,
      secretsEncrypted: null,
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: 0,
      migratedFromVersion: null,
      changed: false,
    };
  }

  if (!isPlainObject(raw)) {
    throw contractError('SETTINGS_FILE_CORRUPT', 'The settings document must be a JSON object');
  }

  const rawVersion = Number(raw.version);
  const version = Number.isFinite(rawVersion) && rawVersion >= 0 ? rawVersion : 0;

  if (version > APP_SETTINGS_VERSION) {
    throw contractError(
      'SETTINGS_VERSION_UNSUPPORTED',
      `Settings version ${version} is newer than this build supports (${APP_SETTINGS_VERSION})`,
      { version, supported: APP_SETTINGS_VERSION },
    );
  }

  const revision = Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 1;
  const hasPlaintextSecrets = isPlainObject(raw.secrets) && Object.keys(raw.secrets).length > 0;
  const rawSettings = isPlainObject(raw.settings) ? { ...raw.settings } : {};
  const strippedPlaintextSecretsFromSettings = stripSecretKeysInPlace(rawSettings);
  normalizeKnownSettingsInPlace(rawSettings);
  const document = {
    version: APP_SETTINGS_VERSION,
    revision,
    settings: rawSettings,
    secrets: isPlainObject(raw.secrets) ? { ...raw.secrets } : null,
    secretsEncrypted:
      typeof raw.secretsEncrypted === 'string' && raw.secretsEncrypted ? raw.secretsEncrypted : null,
    zoteroLocalDataDir:
      typeof raw.zoteroLocalDataDir === 'string' ? raw.zoteroLocalDataDir.trim() : '',
    leftSidebarCollapsed: raw.leftSidebarCollapsed === true,
    updatedAt: Number(raw.updatedAt) || 0,
    migratedFromVersion: version < APP_SETTINGS_VERSION ? version : null,
    changed: version !== APP_SETTINGS_VERSION || hasPlaintextSecrets || strippedPlaintextSecretsFromSettings,
  };

  return document;
}

function assertSettingsRevision(document, expectedRevision, { required = false } = {}) {
  const hasExpected =
    Number.isSafeInteger(expectedRevision) && Number(expectedRevision) >= 0;

  if (!hasExpected) {
    if (required) {
      throw contractError('SETTINGS_CONFLICT', 'expectedRevision is required for this write', {
        currentRevision: document.revision,
        reason: 'missing-revision',
      });
    }
    return;
  }

  if (Number(expectedRevision) !== Number(document.revision)) {
    throw contractError(
      'SETTINGS_CONFLICT',
      `Settings changed since revision ${expectedRevision} (current ${document.revision})`,
      {
        expectedRevision: Number(expectedRevision),
        currentRevision: Number(document.revision),
        reason: 'stale-revision',
      },
    );
  }
}

function buildPublicAppSettings(document) {
  const baseSettings = isPlainObject(document.settings) ? { ...document.settings } : {};
  stripSecretKeysInPlace(baseSettings);
  if (Object.prototype.hasOwnProperty.call(baseSettings, 'aiRepairConcurrency')) {
    baseSettings.aiRepairConcurrency = normalizeAiRepairConcurrency(
      baseSettings.aiRepairConcurrency,
    );
  }
  return {
    version: document.version,
    revision: document.revision,
    settings: {
      ...baseSettings,
      aiRepairBatchSize: normalizeAiRepairBatchSize(baseSettings.aiRepairBatchSize),
      overviewConcurrency: normalizeOverviewConcurrency(baseSettings.overviewConcurrency),
      overviewLowReasoning: normalizeOverviewLowReasoning(baseSettings.overviewLowReasoning),
      ragEmbeddingConcurrency: normalizeRagEmbeddingConcurrency(
        baseSettings.ragEmbeddingConcurrency,
      ),
      rerankEnabled: baseSettings.rerankEnabled === true,
      rerankProvider: normalizeRerankProvider(baseSettings.rerankProvider),
      rerankBaseUrl: normalizeRerankString(baseSettings.rerankBaseUrl),
      rerankModel: normalizeRerankString(baseSettings.rerankModel),
      rerankLlmFallbackEnabled: baseSettings.rerankLlmFallbackEnabled === true,
      rerankTopN: normalizeRerankTopN(baseSettings.rerankTopN),
      mcpAllowParallelWrite: baseSettings.mcpAllowParallelWrite === true,
      mcpCustomSkillDirs: normalizeMcpCustomSkillDirs(baseSettings.mcpCustomSkillDirs),
    },
    zoteroLocalDataDir: document.zoteroLocalDataDir,
    leftSidebarCollapsed: document.leftSidebarCollapsed,
    updatedAt: document.updatedAt,
  };
}

/**
 * 合并渲染层 localStorage 的旧快照。
 * 规则：
 *   - 配置文件里已有的键优先（它是主进程持久化的上一份权威值）；
 *   - 缺失键由 localStorage 补齐；
 *   - Notes 专用 `noteCitationStyle` 键优先于两份快照，因为它是 Notes 唯一
 *     的写入通道，而 Reader 的整对象写回正是历史上覆盖它的来源；
 *   - zoteroLocalDataDir 只在文档为空时用 SQLite 旧值补齐。
 */
function mergeLegacyAppSettings(document, legacy = {}, { legacyZoteroDir = '' } = {}) {
  const legacySettings = isPlainObject(legacy.settings) ? legacy.settings : {};
  const legacySecrets = isPlainObject(legacy.secrets) ? legacy.secrets : {};
  const nextSettings = { ...legacySettings, ...document.settings };
  const dedicatedStyle = normalizeNoteCitationStyle(legacy.noteCitationStyle);

  if (dedicatedStyle) {
    nextSettings.noteCitationStyle = dedicatedStyle;
  }
  stripSecretKeysInPlace(nextSettings);
  normalizeKnownSettingsInPlace(nextSettings);

  let nextSecrets = document.secrets ? { ...document.secrets } : null;
  if (!document.secretsEncrypted) {
    nextSecrets = { ...legacySecrets, ...(nextSecrets ?? {}) };
  }

  const nextZoteroDir =
    document.zoteroLocalDataDir ||
    (typeof legacy.zoteroLocalDataDir === 'string' ? legacy.zoteroLocalDataDir.trim() : '') ||
    (typeof legacyZoteroDir === 'string' ? legacyZoteroDir.trim() : '');

  const changed =
    JSON.stringify(nextSettings) !== JSON.stringify(document.settings) ||
    JSON.stringify(nextSecrets) !== JSON.stringify(document.secrets) ||
    nextZoteroDir !== document.zoteroLocalDataDir;

  return {
    ...document,
    settings: nextSettings,
    secrets: nextSecrets,
    zoteroLocalDataDir: nextZoteroDir,
    changed,
  };
}

module.exports = {
  AI_REPAIR_BATCH_SIZE_DEFAULT,
  AI_REPAIR_BATCH_SIZE_MAX,
  AI_REPAIR_BATCH_SIZE_MIN,
  AI_REPAIR_BATCH_SIZE_PRESETS,
  AI_REPAIR_CONCURRENCY_DEFAULT,
  AI_REPAIR_CONCURRENCY_MAX,
  AI_REPAIR_CONCURRENCY_MIN,
  APP_SETTINGS_VERSION,
  DEFAULT_RAG_EMBEDDING_CONCURRENCY,
  DEFAULT_RERANK_PROVIDER,
  DEFAULT_RERANK_TOP_N,
  MAX_RAG_EMBEDDING_CONCURRENCY,
  MAX_RERANK_TOP_N,
  MIN_RAG_EMBEDDING_CONCURRENCY,
  MIN_RERANK_TOP_N,
  NOTE_CITATION_STYLES,
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_CONCURRENCY_MAX,
  OVERVIEW_CONCURRENCY_MIN,
  OVERVIEW_LOW_REASONING_DEFAULT,
  PDF_READING_APPEARANCES,
  RERANK_PROVIDERS,
  SECRET_KEYS,
  SETTING_KEYS,
  assertSettingsRevision,
  buildPublicAppSettings,
  contractError,
  isPlainObject,
  mergeLegacyAppSettings,
  migrateAppSettingsDocument,
  normalizeAiRepairBatchSize,
  normalizeAiRepairConcurrency,
  normalizeNoteCitationStyle,
  normalizeOverviewConcurrency,
  normalizeOverviewLowReasoning,
  normalizeRagEmbeddingConcurrency,
  normalizeRerankProvider,
  normalizeRerankTopN,
  normalizeSecretsPatch,
  normalizeSettingsPatch,
};
