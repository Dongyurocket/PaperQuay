/**
 * 文献级 RAG 成员关系与单篇索引手动清理。
 * 标记写入、索引写入与手动清理共用按 paperId 串行的锁；
 * 移出知识库只改 rag_enabled 标记、保留已有索引，重新加入后立即恢复可用。
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const { assertSource } = require('./rag/sourceBarrier.cjs');
const paperRagLockContext = new AsyncLocalStorage();
const RAG_INDEX_EXCLUDED_MESSAGE = 'rag_index_excluded';
const RAG_INDEX_MISSING_PAPER_MESSAGE = 'rag_index_excluded: paper_missing';
const RAG_INDEX_WRITE_COMMANDS = [
  'rag_index_document',
  'rag_index_document_lexical',
  'rag_attach_chunk_vectors',
  'rag_finalize_document_index',
  'rag_refresh_document_structure',
  'rag_report_document_index_failure',
  'rag_prepare_staged_rebuild',
  'rag_stage_reused_chunks',
  'rag_stage_embedded_chunks',
  'rag_commit_staged_rebuild',
  'rag_fail_staged_rebuild',
  'rag_stamp_extractor_version',
];

function cleanId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function createPaperRagLock() {
  const tails = new Map();

  function withPaperRagLock(paperId, task) {
    const key = cleanId(paperId) || String(paperId ?? '');
    const runWithContext = () => {
      const held = new Set(paperRagLockContext.getStore() ?? []);
      held.add(key);
      return paperRagLockContext.run(held, task);
    };
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(runWithContext, runWithContext);
    const tail = run.then(() => undefined, () => undefined);
    tails.set(key, tail);
    tail.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  }

  return { withPaperRagLock };
}

/**
 * Returns true if the current async execution context is already holding
 * `withPaperRagLock` for `paperId` (or any paper when `paperId` is omitted).
 * @param {string} [paperId]
 * @returns {boolean}
 */
function isInsidePaperRagLock(paperId) {
  const held = paperRagLockContext.getStore();
  if (!held || held.size === 0) return false;
  if (!paperId) return true;
  const key = cleanId(paperId) || String(paperId ?? '');
  return held.has(key);
}

function ragIndexDocumentKey(request) {
  if (!request || request.sourceType === 'note') return '';
  return cleanId(request.documentKey).replace(/^native-library:/, '');
}

/**
 * Library papers carry either `native-library:<id>` or `paper_<id>` keys.
 * Standalone / Zotero-local / test non-library keys are not tracked in the `papers` table.
 */
function isLibraryPaperDocumentKey(rawDocumentKey) {
  const cleaned = cleanId(rawDocumentKey);
  if (!cleaned) return false;
  if (cleaned.startsWith('native-library:')) return true;
  return cleaned.startsWith('paper_');
}

function assertPaperAllowsRagIndex(store, request) {
  const documentKey = ragIndexDocumentKey(request);
  if (!documentKey || typeof store?.getPaper !== 'function') return;

  const paper = store.getPaper(documentKey);
  if (!paper) {
    if (isLibraryPaperDocumentKey(request?.documentKey)) {
      throw new Error(RAG_INDEX_MISSING_PAPER_MESSAGE);
    }
    return;
  }
  if (paper.ragEnabled === false) throw new Error(RAG_INDEX_EXCLUDED_MESSAGE);
  // Old unversioned IPC calls still receive the worker's authoritative database check.
  if (paper.sourceRevision || paper.sourcePaused || request.sourceRevision !== undefined || request.rebuild) {
    assertSource(paper, request, true);
  }
}

function guardRagIndexCommands(commands, { store, withPaperRagLock }) {
  for (const name of RAG_INDEX_WRITE_COMMANDS) {
    const original = commands[name];
    if (typeof original !== 'function') continue;

    commands[name] = async function guardedRagIndexWrite(args, event) {
      const request = args?.request && typeof args.request === 'object' ? args.request : args;
      const documentKey = ragIndexDocumentKey(request);
      if (!documentKey) return original(args, event);

      // RT-P0-3: Run any heavy pre-lock I/O (e.g., PDF.js outline/TOC extraction) strictly
      // OUTSIDE `withPaperRagLock`, then re-verify `sourceRevision` once inside the lock.
      let effectiveArgs = args;
      if (typeof original.prepareBeforeLock === 'function') {
        effectiveArgs = await original.prepareBeforeLock(args, event);
      }

      const effectiveRequest =
        effectiveArgs?.request && typeof effectiveArgs.request === 'object'
          ? effectiveArgs.request
          : effectiveArgs;

      return withPaperRagLock(documentKey, async () => {
        assertPaperAllowsRagIndex(store, effectiveRequest);
        if (
          effectiveRequest &&
          Number.isInteger(effectiveRequest._preLockSourceRevision) &&
          typeof store?.getPaper === 'function'
        ) {
          const freshPaper = store.getPaper(documentKey);
          const freshRevision = Number.isInteger(freshPaper?.sourceRevision)
            ? Number(freshPaper.sourceRevision)
            : 0;
          if (freshPaper && freshRevision !== effectiveRequest._preLockSourceRevision) {
            throw new Error('rag_source_revision_mismatch');
          }
        }
        return original(effectiveArgs, event);
      });
    };
  }

  return commands;
}

function normalizeMembershipIds(paperIds) {
  if (!Array.isArray(paperIds)) {
    throw new Error('paperIds is required');
  }

  const ids = [];
  const seen = new Set();
  for (const raw of paperIds) {
    const id = cleanId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  if (ids.length === 0) {
    throw new Error('paperIds is required');
  }

  return ids;
}

/**
 * @param {{ store: any; ragStore?: any; withPaperRagLock: (paperId: string, task: () => any) => Promise<any> }} deps
 * @param {{ request?: { paperIds?: string[]; enabled?: boolean } }} [args]
 */
async function setLibraryRagMembership({ store, ragStore, withPaperRagLock }, args = {}) {
  const request = args.request ?? {};
  if (typeof request.enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }

  const paperIds = normalizeMembershipIds(request.paperIds);
  const missing = paperIds.filter((id) => !store.getPaper(id));
  if (missing.length > 0) {
    throw new Error(`Unknown paper ids: ${missing.join(', ')}`);
  }

  const enabled = request.enabled;
  const papers = [];
  const failures = [];

  for (const paperId of paperIds) {
    try {
      const result = await withPaperRagLock(paperId, async () => {
        if (!store.getPaper(paperId)) {
          throw new Error(`Unknown paper id: ${paperId}`);
        }

        store.setPapersRagEnabled([paperId], enabled);
        if (!enabled && ragStore?.available !== false && typeof ragStore?.discardStagedRebuild === 'function') {
          try {
            await Promise.resolve(ragStore.discardStagedRebuild({ documentKey: paperId }));
          } catch (error) {
            console.warn('[paperquay] Failed to discard staged RAG rebuild on exclusion.', error);
          }
        }
        const updatedPaper = store.getPaper(paperId);
        return {
          paperId,
          enabled,
          removed: false,
          ...(updatedPaper?.updatedAt != null ? { updatedAt: updatedPaper.updatedAt } : {}),
        };
      });
      papers.push(result);
    } catch (error) {
      failures.push({ paperId, error: errorMessage(error) });
    }
  }

  return { papers, failures };
}

/**
 * 按非系统分类（含全部后代分类）批量无损切换 RAG 成员资格；不删除已有索引。
 * @param {{ store: any; ragStore?: any; withPaperRagLock: (paperId: string, task: () => any) => Promise<any> }} deps
 * @param {{ request?: { categoryId?: string; enabled?: boolean } }} [args]
 */
async function setCategoryRagMembership({ store, ragStore, withPaperRagLock }, args = {}) {
  const request = args.request ?? {};
  const categoryId = cleanId(request.categoryId);
  if (!categoryId) {
    throw new Error('categoryId is required');
  }
  if (typeof request.enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }

  const scope = store.listCategorySubtreePaperScope(categoryId);
  if (scope.paperIds.length === 0) {
    return {
      categoryId: scope.categoryId,
      categoryName: scope.categoryName,
      enabled: request.enabled,
      totalPapers: 0,
      updatedCount: 0,
      sharedPaperCount: 0,
      papers: [],
      failures: [],
    };
  }

  const result = await setLibraryRagMembership(
    { store, ragStore, withPaperRagLock },
    { request: { paperIds: scope.paperIds, enabled: request.enabled } },
  );
  return {
    categoryId: scope.categoryId,
    categoryName: scope.categoryName,
    enabled: request.enabled,
    totalPapers: scope.paperIds.length,
    updatedCount: result.papers.length,
    sharedPaperCount: scope.sharedPaperIds.length,
    papers: result.papers,
    failures: result.failures,
  };
}

/**
 * 手动清理单篇文献的本地 RAG 索引（mineru-markdown / pdf-text 及非笔记暂存），
 * 不修改 papers.rag_enabled、PDF 附件、MinerU 缓存或笔记索引。
 *
 * @param {{ store: any; ragStore: any; withPaperRagLock: (paperId: string, task: () => any) => Promise<any> }} deps
 * @param {{ request?: { paperId?: string } }} [args]
 */
async function clearPaperRagIndex({ store, ragStore, withPaperRagLock }, args = {}) {
  const request = args.request ?? {};
  const paperId = cleanId(request.paperId);
  if (!paperId) {
    throw new Error('paperId is required');
  }
  if (!store.getPaper(paperId)) {
    throw new Error(`Unknown paper id: ${paperId}`);
  }

  return withPaperRagLock(paperId, async () => {
    if (!store.getPaper(paperId)) {
      throw new Error(`Unknown paper id: ${paperId}`);
    }

    const removal = await Promise.resolve(ragStore.removeDocumentIndex({ documentKey: paperId }));
    return { paperId, removed: Boolean(removal?.removed) };
  });
}

/**
 * Phase 1 词法索引 IPC 处理器：在按 paperId 串行的写锁下执行 ADR-0003 排除校验，
 * 并写入 lexical chunks + FTS5（无需等待向量即可检索）。
 *
 * @param {{ store: any; ragStore: any; withPaperRagLock: (paperId: string, task: () => any) => Promise<any> }} deps
 * @param {{ request?: Record<string, any> }} [args]
 */
async function ragIndexDocumentLexical({ store, ragStore, withPaperRagLock }, args = {}) {
  const request = args?.request;
  const documentKey = ragIndexDocumentKey(request);
  const execute = () => Promise.resolve(ragStore.indexDocumentLexical(request));
  if (!documentKey) return execute();

  return withPaperRagLock(documentKey, async () => {
    assertPaperAllowsRagIndex(store, request);
    return execute();
  });
}

/**
 * Phase 2 向量回填 IPC 处理器：在按 paperId 串行的写锁下执行 ADR-0003 排除校验，
 * 并向既有词法分块批量附着 float32 向量。
 *
 * @param {{ store: any; ragStore: any; withPaperRagLock: (paperId: string, task: () => any) => Promise<any> }} deps
 * @param {{ request?: Record<string, any> }} [args]
 */
async function ragAttachChunkVectors({ store, ragStore, withPaperRagLock }, args = {}) {
  const request = args?.request;
  const documentKey = ragIndexDocumentKey(request);
  const execute = () => Promise.resolve(ragStore.attachChunkVectors(request));
  if (!documentKey) return execute();

  return withPaperRagLock(documentKey, async () => {
    assertPaperAllowsRagIndex(store, request);
    return execute();
  });
}

const defaultPaperRagLock = createPaperRagLock();
const { withPaperRagLock } = defaultPaperRagLock;

module.exports = {
  RAG_INDEX_EXCLUDED_MESSAGE,
  RAG_INDEX_MISSING_PAPER_MESSAGE,
  RAG_INDEX_WRITE_COMMANDS,
  assertPaperAllowsRagIndex,
  clearPaperRagIndex,
  createPaperRagLock,
  guardRagIndexCommands,
  isInsidePaperRagLock,
  isLibraryPaperDocumentKey,
  ragAttachChunkVectors,
  ragIndexDocumentKey,
  ragIndexDocumentLexical,
  setCategoryRagMembership,
  setLibraryRagMembership,
  withPaperRagLock,
};
