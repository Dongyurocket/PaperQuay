'use strict';

/**
 * RAG 索引状态的共享纯函数。
 *
 * 渲染进程的角标/候选筛选与主进程的「按 RAG 状态筛选」必须使用同一套判定；
 * 放在 src/shared 下由两边 require，避免两份实现漂移。
 */

const LEXICAL_ONLY_MODEL_KEY = 'lexical-only';

/**
 * 判断单条索引记录是否为纯词法索引（`lexical-only`）：
 * - `embeddingModelKey === 'lexical-only'`
 * - `lexicalReadyAt > 0`
 * - 无真实向量（`embeddingDimension <= 0` 或 `indexedChunkCount <= 0`）
 * - 未处于失败态
 * @param {any} entry
 * @returns {boolean}
 */
function isLexicalOnlyEntry(entry) {
  if (!entry || entry.status === 'failed') {
    return false;
  }

  const modelKey = typeof entry.embeddingModelKey === 'string'
    ? entry.embeddingModelKey.trim()
    : '';
  if (modelKey !== LEXICAL_ONLY_MODEL_KEY) {
    return false;
  }

  const lexicalReadyAt = Number(entry.lexicalReadyAt);
  if (!Number.isFinite(lexicalReadyAt) || lexicalReadyAt <= 0) {
    return false;
  }

  const embeddingDimension = Number(entry.embeddingDimension) || 0;
  const indexedChunkCount = Number(entry.indexedChunkCount) || 0;
  const hasRealVectors = embeddingDimension > 0 && indexedChunkCount > 0;
  return !hasRealVectors;
}

/**
 * 当配置了真实 Embedding 模型时，判断词法索引记录（单条或数组）是否需要升级补充向量。
 * @param {any} entryOrEntries
 * @param {{ embeddingModelKey?: string } | undefined} [options]
 * @returns {boolean}
 */
function needsVectorUpgrade(entryOrEntries, options) {
  const targetModelKey = typeof options?.embeddingModelKey === 'string'
    ? options.embeddingModelKey.trim()
    : '';
  if (!targetModelKey || targetModelKey === LEXICAL_ONLY_MODEL_KEY) {
    return false;
  }

  const entries = Array.isArray(entryOrEntries)
    ? entryOrEntries
    : (entryOrEntries ? [entryOrEntries] : []);
  if (entries.length === 0) {
    return false;
  }

  return entries.some((entry) => isLexicalOnlyEntry(entry));
}

function isRagIndexStale(entry, options) {
  if (!entry || entry.status !== 'ready') {
    return false;
  }

  if (isLexicalOnlyEntry(entry)) {
    return false;
  }

  if (
    options?.embeddingModelKey &&
    entry.embeddingModelKey &&
    entry.embeddingModelKey !== options.embeddingModelKey
  ) {
    return true;
  }

  if (
    entry.sourceType === 'mineru-markdown' &&
    options?.extractorVersion &&
    (entry.extractorVersion ?? '') !== options.extractorVersion
  ) {
    return true;
  }

  return false;
}

/**
 * 同一文献可能有 mineru-markdown / pdf-text 两个来源：
 * 优先级：failed > pending（非 lexical-only）> lexical-only > stale > ready。
 */
function aggregateRagIndexStatus(entries, options) {
  if (!entries || entries.length === 0) {
    return 'none';
  }

  if (entries.some((entry) => entry.status === 'failed')) {
    return 'failed';
  }

  if (entries.some((entry) => entry.status === 'pending' && !isLexicalOnlyEntry(entry))) {
    return 'pending';
  }

  if (entries.some((entry) => isLexicalOnlyEntry(entry))) {
    return 'lexical-only';
  }

  if (entries.every((entry) => entry.status === 'ready')) {
    return entries.some((entry) => isRagIndexStale(entry, options)) ? 'stale' : 'ready';
  }

  return 'pending';
}

function groupRagIndexStatuses(entries) {
  const grouped = {};

  for (const entry of entries ?? []) {
    (grouped[entry.documentKey] ??= []).push(entry);
  }

  return grouped;
}

module.exports = {
  LEXICAL_ONLY_MODEL_KEY,
  aggregateRagIndexStatus,
  groupRagIndexStatuses,
  isLexicalOnlyEntry,
  isRagIndexStale,
  needsVectorUpgrade,
};
