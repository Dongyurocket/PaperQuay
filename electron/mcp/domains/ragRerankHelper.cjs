'use strict';

const fs = require('node:fs');
const { rerankCandidates } = require('../../backend/rag/rerank.cjs');
const { defineOperation } = require('../../core/operationCatalog.cjs');
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const { normalizeRerankProvider, normalizeRerankTopN } = require('../../../src/shared/appSettingsContract.cjs');
const { paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { cleanString, expandExcludedDocumentKeys } = require('./shared.cjs');

/** @returns {any} */
function loadRagSearch() {
  return require('../../shared/ragSearch.cjs');
}

/**
 * @param {any} ragDb
 * @param {string} modelKey
 * @param {Set<string> | string[] | null} [excludedPaperIds]
 */
function pickVectorDimension(ragDb, modelKey, excludedPaperIds = null) {
  /** @type {Set<number>} */
  let registered;
  try {
    registered = new Set(
      ragDb.prepare('SELECT dimension FROM rag_vec_dimensions').all()
        .map((/** @type {any} */ row) => Number(row.dimension))
        .filter((/** @type {number} */ d) => Number.isSafeInteger(d) && d > 0),
    );
  } catch {
    return null;
  }

  if (registered.size === 0) {
    return null;
  }

  const excludedList = expandExcludedDocumentKeys(excludedPaperIds);
  const excludeClause = excludedList.length > 0
    ? ' AND document_key NOT IN (SELECT value FROM json_each(?))'
    : '';
  const excludeParams = excludedList.length > 0 ? [JSON.stringify(excludedList)] : [];

  const rows = ragDb.prepare(`
    SELECT embedding_dimension AS dimension, embedding_model_key AS modelKey,
           COUNT(DISTINCT document_key) AS documentCount
    FROM rag_indexes
    WHERE status = 'ready' AND source_type != 'note'${excludeClause}
    GROUP BY embedding_dimension, embedding_model_key
  `).all(...excludeParams).filter((/** @type {any} */ row) => registered.has(Number(row.dimension)));

  if (rows.length === 0) {
    return null;
  }

  const exact = rows.find((/** @type {any} */ row) => row.modelKey === modelKey);
  if (exact) {
    return { dimension: Number(exact.dimension), modelKeyMatched: true };
  }

  return { dimension: null, modelKeyMatched: false };
}

/**
 * @param {any} ragDb
 * @param {{
 *   queryVector: number[];
 *   dimension: number;
 *   modelKey: string;
 *   paperId?: string;
 *   paperIds?: string[];
 *   candidateLimit: number;
 *   excludedPaperIds: Set<string>;
 *   pageStart?: number | null;
 *   pageEnd?: number | null;
 *   sectionIds?: string[] | null;
 *   sectionPathPrefix?: string | null;
 *   nodeId?: string | null;
 * }} options
 */
function retrieveVectorChunks(ragDb, {
  queryVector,
  dimension,
  modelKey,
  paperId,
  paperIds,
  candidateLimit,
  excludedPaperIds,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
}) {
  const { searchVectorChunks } = loadRagSearch();
  const targetCandidates = Array.isArray(paperIds) && paperIds.length > 0
    ? [...new Set(paperIds.flatMap((id) => paperIdCandidates(id)))]
    : paperId ? paperIdCandidates(paperId) : [];
  const rows = searchVectorChunks(ragDb, {
    queryVector,
    dimension,
    limit: candidateLimit,
    documentKey: null,
    documentKeys: targetCandidates.length > 0 ? targetCandidates : null,
    sourceType: null,
    modelKey,
    excludedDocumentKeys: excludedPaperIds,
    requireReady: true,
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
  });
  return { rows, truncated: false };
}

/**
 * @param {any} service
 * @param {string} queryText
 * @param {Record<string, any>} config
 */
async function embedQuery(service, queryText, config) {
  const vector = await service.embedFn(queryText, config);
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error('Embedding service returned an empty query vector');
  }
  return vector;
}

/**
 * Resolve rerank HTTP + optional LLM fallback config from `paperquay.config.json`
 * for internal execution only. NEVER exposes decrypted API keys or endpoint credentials
 * to external callers.
 *
 * @param {any} service
 * @returns {{
 *   rerankConfig: Record<string, any> | null;
 *   llmFallbackConfig: Record<string, any> | null;
 *   unavailableReason: string | null;
 * }}
 */
function resolveRerankConfig(service) {
  if (service && typeof service.resolveRerankConfig === 'function' && service.resolveRerankConfig !== resolveRerankConfig) {
    const custom = service.resolveRerankConfig();
    if (custom && typeof custom === 'object') {
      return {
        rerankConfig: custom.rerankConfig ?? null,
        llmFallbackConfig: custom.llmFallbackConfig ?? null,
        unavailableReason: custom.unavailableReason ?? null,
      };
    }
  }

  const configPath = cleanString(service?.appPaths?.configPath);
  if (!configPath || !fs.existsSync(configPath)) {
    return { rerankConfig: null, llmFallbackConfig: null, unavailableReason: 'rerank-config-missing' };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const settings = raw?.settings && typeof raw.settings === 'object' ? raw.settings : {};
    const { resolveReaderConfigSecrets } = require('../../backend/secretStorage.cjs');
    const secrets = resolveReaderConfigSecrets(raw, service.appPaths);

    if (secrets === null && typeof raw?.secretsEncrypted === 'string' && raw.secretsEncrypted.trim()) {
      return {
        rerankConfig: null,
        llmFallbackConfig: null,
        unavailableReason: 'rerank-secrets-unavailable',
      };
    }

    const secretMap = secrets && typeof secrets === 'object' ? secrets : {};
    const provider = normalizeRerankProvider(settings.rerankProvider);
    const baseUrl = cleanString(settings.rerankBaseUrl);
    const model = cleanString(settings.rerankModel);
    const apiKey = cleanString(secretMap.rerankApiKey);
    const llmFallbackEnabled = settings.rerankLlmFallbackEnabled === true;

    /** @type {Record<string, any> | null} */
    let llmFallbackConfig = null;
    if (llmFallbackEnabled) {
      const presets = Array.isArray(secretMap.qaModelPresets) ? secretMap.qaModelPresets : [];
      const activePresetId = cleanString(settings.qaActivePresetId);
      const activePreset = presets.find((/** @type {any} */ p) => p && cleanString(p.id) === activePresetId) ?? presets[0] ?? null;
      if (activePreset && cleanString(activePreset.baseUrl) && cleanString(activePreset.model)) {
        llmFallbackConfig = {
          baseUrl: cleanString(activePreset.baseUrl),
          model: cleanString(activePreset.model),
          apiKey: cleanString(activePreset.apiKey),
          protocol: cleanString(activePreset.protocol) || 'openai-chat',
        };
      }
    }

    const rerankConfig = {
      enabled: true,
      provider,
      baseUrl,
      model,
      apiKey,
      topN: normalizeRerankTopN(settings.rerankTopN),
      llmFallbackEnabled,
    };

    return {
      rerankConfig,
      llmFallbackConfig,
      unavailableReason: null,
    };
  } catch (error) {
    return {
      rerankConfig: null,
      llmFallbackConfig: null,
      unavailableReason: sanitizeErrorForExternal(error).code || 'rerank-config-error',
    };
  }
}

/**
 * Sanitize rerank fallback reason so no API key, Bearer token, or URL query token leaks.
 * @param {unknown} reason
 * @returns {string}
 */
function sanitizeRerankReason(reason) {
  const raw = cleanString(reason);
  if (!raw) return 'rerank-unavailable';
  const sanitized = sanitizeErrorForExternal(new Error(raw)).message;
  return sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return '[redacted-url]';
    }
  });
}

/**
 * Optionally rerank retrieved candidates with graceful RRF fallback and secret-free warnings.
 *
 * @param {{
 *   service: any;
 *   query: string;
 *   mappedResults: Array<Record<string, any>>;
 *   safeLimit: number;
 *   warning: string | undefined;
 * }} options
 * @returns {Promise<{
 *   mappedResults: Array<Record<string, any>>;
 *   rerankInfo: Record<string, any>;
 *   warning: string | undefined;
 * }>}
 */
async function applySearchRerank({ service, query, mappedResults, safeLimit, warning }) {
  if (mappedResults.length <= 1) {
    return {
      mappedResults,
      warning,
      rerankInfo: {
        requested: true,
        applied: false,
        mode: 'rrf-fallback',
        degraded: false,
        reason: mappedResults.length === 0 ? 'empty-candidates' : 'single-candidate',
      },
    };
  }

  const resolved = resolveRerankConfig(service);
  if (!resolved.rerankConfig || resolved.unavailableReason) {
    const reason = sanitizeRerankReason(resolved.unavailableReason || 'rerank-api-not-configured');
    const notice = `Rerank 未配置或密钥不可用（${reason}），已降级保留原始检索排序。`;
    return {
      mappedResults: mappedResults.slice(0, safeLimit),
      warning: warning ? `${warning} ${notice}` : notice,
      rerankInfo: {
        requested: true,
        applied: false,
        mode: 'rrf-fallback',
        degraded: true,
        reason,
      },
    };
  }

  const rerankOut = await rerankCandidates({
    query,
    candidates: mappedResults,
    topN: safeLimit,
    rerankConfig: { ...resolved.rerankConfig, enabled: true },
    llmFallbackConfig: resolved.llmFallbackConfig,
    fetchImpl: typeof service?.rerankFetchImpl === 'function' ? service.rerankFetchImpl : undefined,
    chatRequestImpl: typeof service?.rerankChatImpl === 'function' ? service.rerankChatImpl : undefined,
  });

  if (rerankOut.mode === 'http-api' || rerankOut.mode === 'llm-listwise') {
    return {
      mappedResults: rerankOut.items.slice(0, safeLimit),
      warning,
      rerankInfo: {
        requested: true,
        applied: true,
        mode: rerankOut.mode,
        provider: rerankOut.provider,
        model: rerankOut.model,
        degraded: false,
        candidatePoolSize: rerankOut.candidatePoolSize,
        latencyMs: rerankOut.latencyMs,
      },
    };
  }

  const reason = sanitizeRerankReason(rerankOut.fallbackReason || 'rerank-api-not-configured');
  const notice = `Rerank 端点或密钥不可用（${reason}），已降级保留原始检索排序。`;
  return {
    mappedResults: mappedResults.slice(0, safeLimit),
    warning: warning ? `${warning} ${notice}` : notice,
    rerankInfo: {
      requested: true,
      applied: false,
      mode: 'rrf-fallback',
      degraded: true,
      reason,
      latencyMs: rerankOut.latencyMs,
    },
  };
}

const SEARCH_KNOWLEDGE_BASE_RERANK_PARAM_SCHEMA = Object.freeze({
  type: 'boolean',
  default: false,
  description:
    'Optionally rerank retrieved candidates using the configured Rerank HTTP endpoint or LLM listwise fallback. Gracefully degrades to original RRF order with a secret-free warning if Rerank is not configured or unavailable.',
});

const SEARCH_KNOWLEDGE_BASE_SCHEMA = {
  type: 'object',
  required: ['query'],
  properties: {
    query: {
      type: 'string',
      description: 'The search query or concept to look up in the parsed paper text.',
    },
    paperId: {
      type: 'string',
      description: 'Optional paper ID to narrow down search to a single document.',
    },
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional 1-30 paper IDs to search together. Mutually exclusive with paperId.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 30,
      default: 8,
      description: 'Maximum number of evidence snippets to return (default 8, max 30).',
    },
    mode: {
      type: 'string',
      enum: ['auto', 'hybrid', 'keyword'],
      default: 'auto',
      description: 'Retrieval mode: auto, hybrid, or keyword.',
    },
    maxChunksPerPaper: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: 'Optional per-paper diversity quota cap.',
    },
    pageStart: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-based start page filter.',
    },
    pageEnd: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-based end page filter.',
    },
    sectionIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional section IDs to filter chunks by.',
    },
    sectionPathPrefix: {
      type: 'string',
      description: 'Optional section path prefix filter.',
    },
    nodeId: {
      type: 'string',
      description: 'Optional outline node ID filter.',
    },
    rerank: SEARCH_KNOWLEDGE_BASE_RERANK_PARAM_SCHEMA,
  },
};

/**
 * Build catalog & tool definitions for the RAG search domain.
 * @param {(service: any, options?: Record<string, any>) => Promise<any>} searchKnowledgeBase
 */
function createRagCatalogDefinitions(searchKnowledgeBase) {
  const operationDefinitions = Object.freeze([
    defineOperation({
      operationId: 'rag.search',
      domain: 'rag',
      readOnly: true,
      writeClass: 'read',
      inputSchema: SEARCH_KNOWLEDGE_BASE_SCHEMA,
      mcpMeta: {
        name: 'search_knowledge_base',
        description:
          'Hybrid semantic + full-text + exact short-term/equation search across the PaperQuay RAG knowledge base, with optional range filters and optional rerank: true support (reusing configured Rerank endpoint or graceful degradation).',
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        profiles: ['full', 'core'],
      },
      cliMeta: {
        path: ['rag', 'search'],
        summary: 'Search the local RAG knowledge base with optional reranking',
        supportsJsonl: false,
      },
      handler: (ctx, input) => searchKnowledgeBase(ctx.service, /** @type {Record<string, any>} */ (input || {})),
    }),
  ]);

  const toolDefinitions = Object.freeze([
    {
      name: 'search_knowledge_base',
      domain: 'rag',
      method: 'searchKnowledgeBase',
      writeClass: 'read',
      annotations: operationDefinitions[0].mcpMeta.annotations,
      description: operationDefinitions[0].mcpMeta.description,
      inputSchema: SEARCH_KNOWLEDGE_BASE_SCHEMA,
    },
  ]);

  return {
    RAG_OPERATION_DEFINITIONS: operationDefinitions,
    RAG_TOOL_DEFINITIONS: toolDefinitions,
  };
}

module.exports = {
  SEARCH_KNOWLEDGE_BASE_RERANK_PARAM_SCHEMA,
  SEARCH_KNOWLEDGE_BASE_SCHEMA,
  applySearchRerank,
  createRagCatalogDefinitions,
  embedQuery,
  pickVectorDimension,
  resolveRerankConfig,
  retrieveVectorChunks,
  sanitizeRerankReason,
};
