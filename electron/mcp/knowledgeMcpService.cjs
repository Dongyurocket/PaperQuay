'use strict';

const { hasPendingBackupRestore } = require('../backend/backupRestoreMarker.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { readSources } = require('../backend/pdfAttachmentStore.cjs');
const { embedTexts } = require('../backend/utils.cjs');
const { desktopRunMarkerState } = require('../backend/desktopRunMarker.cjs');
const { recordExternalWrite } = require('../backend/externalWriteMarker.cjs');
const { createPdfRebuildRunner } = require('../backend/rag/indexPipeline.cjs');
const { readPublicSettingsProjection } = require('../shared/mcpSecretGuard.cjs');
const {
  detectDesktopAppRunning,
  getTableColumns,
  isPdfSourceUnavailable,
  openReadOnlyDb,
  resolveAppPaths,
  resolveDefaultDataDir,
} = require('./domains/shared.cjs');
function locateMineruFigureBlock(...args) { return getDomain('mineru').locateMineruFigureBlock(...args); }
function readMatchingPdfjsRepairPatch(...args) { return getDomain('mineru').readMatchingPdfjsRepairPatch(...args); }
function resolveMineruCacheDir(...args) { return getDomain('mineru').resolveMineruCacheDir(...args); }

/** @param {string} domainName @returns {any} */
function getDomain(domainName) {
  switch (domainName) {
    case 'papers': return require('./domains/papers.cjs');
    case 'paperBriefs': return require('./domains/paperBriefs.cjs');
    case 'papersWrite': return require('./domains/papersWrite.cjs');
    case 'ragIndexWrite': return require('./domains/ragIndexWrite.cjs');
    case 'translatedPdfs': return require('./domains/translatedPdfs.cjs');
    case 'pdfNaming': return require('./domains/pdfNaming.cjs');
    case 'notes': return require('./domains/notes.cjs');
    case 'rag': return require('./domains/rag.cjs');
    case 'graph': return require('./domains/graph.cjs');
    case 'zotero': return require('./domains/zotero.cjs');
    case 'qaSessions': return require('./domains/qaSessions.cjs');
    case 'indexJobs': return require('./domains/indexJobs.cjs');
    case 'mineruWrite': return require('./domains/mineruWrite.cjs');
    case 'overviewWrite': return require('./domains/overviewWrite.cjs');
    case 'diagnostics': return require('./domains/diagnostics.cjs');
    case 'settingsAndBackup': return require('./domains/settingsAndBackup.cjs');
    case 'notesGovernance': return require('./domains/notesGovernance.cjs');
    case 'comparisonMatrix': return require('./domains/comparisonMatrix.cjs');
    case 'pdfBookmarks': return require('./domains/pdfBookmarks.cjs');
    case 'annotationsAndQaWrite': return require('./domains/annotationsAndQaWrite.cjs');
    case 'storageGovernance': return require('./domains/storageGovernance.cjs');
    case 'libraryGovernance': return require('./domains/libraryGovernance.cjs');
    case 'attachmentExtras': return require('./domains/attachmentExtras.cjs');
    case 'pdfAttachments': return require('./domains/pdfAttachments.cjs');
    case 'mineru': return require('./domains/mineru.cjs');
    default: throw new Error('Unknown MCP domain ' + domainName);
  }
}

/** @returns {any} */
function loadLibraryStoreModule() {
  return require('../backend/libraryStore.cjs');
}

/** @returns {any} */
function loadZoteroLocalModule() {
  return require('../backend/zoteroLocal.cjs');
}

/** @returns {any} */
function loadNoteEmbeddingModule() {
  return require('../backend/noteEmbedding.cjs');
}

class PaperQuayKnowledgeService {
  /** @param {Record<string, any>} [options] */
  constructor(options = {}) {
    this.appPaths = resolveAppPaths(options.dataDir);
    // 测试可注入 embedFn(queryText, embeddingConfig) => Promise<number[]>，默认走 OpenAI 兼容接口。
    this.hasCustomEmbedFn = typeof options.embedFn === 'function';
    this.embedFn = this.hasCustomEmbedFn
      ? options.embedFn
      : async (/** @type {string} */ text, /** @type {Record<string, any>} */ embedding) => (await embedTexts([text], embedding))[0];
    this.embedBatchFn = typeof options.embedBatchFn === 'function' ? options.embedBatchFn : null;
    this.extractPdfFn = typeof options.extractPdfFn === 'function' ? options.extractPdfFn : null;
    this.allowParallelWriteOption = typeof options.allowParallelWrite === 'boolean'
      ? options.allowParallelWrite
      : null;
    // 测试可注入 isAppRunning() => true/false/null。
    this.isAppRunning = typeof options.isAppRunning === 'function'
      ? options.isAppRunning
      : () => {
        const markerState = desktopRunMarkerState(this.appPaths.dataDir);
        if (markerState !== false) return markerState;
        return detectDesktopAppRunning();
      };
    // 测试可注入 store 工厂，验证 library store 只创建一次并被复用。
    this.libraryStoreFactory = typeof options.libraryStoreFactory === 'function'
      ? options.libraryStoreFactory
      : (/** @type {any} */ appPaths) => loadLibraryStoreModule().createLibraryStore(appPaths);
    /** @type {any} */
    this.libraryStore = null;
    // 注入 headless pdfRebuildRunner，打通附件写工具 rebuild: true（支持测试覆盖或置 null）。
    this.pdfRebuildRunner = Object.prototype.hasOwnProperty.call(options, 'pdfRebuildRunner')
      ? options.pdfRebuildRunner
      : createPdfRebuildRunner({
        appPaths: this.appPaths,
        getLibraryStore: () => this.getLibraryStore(),
        embedBatchFn: this.embedBatchFn || undefined,
        embedFn: this.hasCustomEmbedFn ? this.embedFn : undefined,
        externalWriteSource: 'mcp',
      });
    const zoteroLocal = loadZoteroLocalModule();
    const customZotero = options.zotero && typeof options.zotero === 'object' ? options.zotero : null;
    this.zotero = {
      detectLocalZoteroDataDir: zoteroLocal.detectLocalZoteroDataDir,
      listLocalCollections: zoteroLocal.listLocalCollections,
      listLocalCollectionItems: zoteroLocal.listLocalCollectionItems,
      listLocalLibraryItems: zoteroLocal.listLocalLibraryItems,
      getLocalItemsByKeys: zoteroLocal.getLocalItemsByKeys,
      searchLocalLibraryItems: zoteroLocal.searchLocalLibraryItems,
      listRelatedNotes: zoteroLocal.listRelatedNotes,
      ...(customZotero
        ? customZotero
        : {
          listCollectionKeysByItemKeys: zoteroLocal.listCollectionKeysByItemKeys,
          loadLocalSyncSnapshot: zoteroLocal.loadLocalSyncSnapshot,
        }),
    };
  }

  getLibraryDb() {
    return openReadOnlyDb(this.appPaths.libraryDatabasePath);
  }

  /**
   * 懒创建并复用同一个 library store；MCP 宿主进程退出时应调用 close()/dispose()。
   */
  getLibraryStore() {
    if (!this.libraryStore) {
      this.libraryStore = this.libraryStoreFactory(this.appPaths);
    }
    return this.libraryStore;
  }

  /** @param {{ timeoutMs?: number }} [options] */
  async drainBackgroundWork({ timeoutMs = 5000 } = {}) {
    const { drainExternalQueues } = loadNoteEmbeddingModule();
    const [jobsResult, queuesResult] = await Promise.all([
      getDomain('indexJobs').drainBackgroundWork(this, { timeoutMs }),
      drainExternalQueues({
        timeoutMs,
        ragDatabasePath: this.appPaths?.ragDatabasePath || '',
      }),
    ]);
    const remaining = (Number(jobsResult?.remaining) || 0) + (Number(queuesResult?.remaining) || 0);
    const timedOut = Boolean(jobsResult?.timedOut || queuesResult?.timedOut);
    return {
      drained: Boolean(jobsResult?.drained !== false && queuesResult?.drained !== false && !timedOut && remaining === 0),
      timedOut,
      remaining,
      abortedCount: Number(jobsResult?.abortedCount) || 0,
      jobs: jobsResult,
      noteQueues: queuesResult,
    };
  }

  close() {
    if (this.libraryStore) {
      try {
        this.libraryStore.close();
      } catch {}
      this.libraryStore = null;
    }
  }

  dispose() {
    this.close();
  }

  /** @param {{ withVec?: boolean }} [options] */
  getRagDb({ withVec = false } = {}) {
    return openReadOnlyDb(this.appPaths.ragDatabasePath, { allowExtension: withVec });
  }

  getNotesDb() {
    return openReadOnlyDb(this.appPaths.notesDatabasePath);
  }

  /**
   * 笔记写入目标校验：只读查询文库，库缺失即视为 paper 不存在。
   * @param {string} paperId
   */
  paperExists(paperId) {
    const targetId = canonicalPaperId(paperId);
    if (!targetId) return false;
    const db = this.getLibraryDb();
    if (!db) return false;
    try {
      return Boolean(db.prepare('SELECT 1 FROM papers WHERE id = ?').get(targetId));
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  /** @param {string} paperId */
  isSourceAmbiguous(paperId) {
    const db = this.getLibraryDb();
    if (!db) return false;
    try {
      const id = canonicalPaperId(paperId);
      if (!id) return false;
      const sourceCols = getTableColumns(db, 'paper_pdf_sources');
      if (sourceCols.has('source_status')) {
        const row = db.prepare('SELECT source_status AS sourceStatus FROM paper_pdf_sources WHERE paper_id = ?').get(id);
        if (row?.sourceStatus === 'ambiguous') return true;
      }
      if (getTableColumns(db, 'attachments').size > 0) {
        const countRow = db.prepare(
          "SELECT COUNT(*) AS count FROM attachments WHERE paper_id = ? AND (kind = 'pdf' OR kind IS NULL OR trim(kind) = '')",
        ).get(id);
        if ((Number(countRow?.count) || 0) > 1) return true;
      }
      return false;
    } finally {
      db.close();
    }
  }

  /** @param {string} paperId */
  isSourcePaused(paperId) {
    const db = this.getLibraryDb();
    if (!db) return false;
    try {
      const id = canonicalPaperId(paperId);
      if (!id) return false;
      if (isPdfSourceUnavailable(readSources(db, [id]).get(id) ?? {})) return true;
      const sourceCols = getTableColumns(db, 'paper_pdf_sources');
      if (sourceCols.has('source_status')) {
        const row = db.prepare('SELECT source_status AS sourceStatus FROM paper_pdf_sources WHERE paper_id = ?').get(id);
        if (row?.sourceStatus === 'ambiguous') return true;
      }
      if (getTableColumns(db, 'attachments').size > 0) {
        const countRow = db.prepare(
          "SELECT COUNT(*) AS count FROM attachments WHERE paper_id = ? AND (kind = 'pdf' OR kind IS NULL OR trim(kind) = '')",
        ).get(id);
        if ((Number(countRow?.count) || 0) > 1) return true;
      }
      return false;
    } finally {
      db.close();
    }
  }

  /** @returns {Set<string>} */
  getExcludedPaperIds() {
    const db = this.getLibraryDb();
    if (!db) return new Set();
    try {
      const columns = getTableColumns(db, 'papers');
      const conditions = [];
      if (columns.has('rag_enabled')) conditions.push('rag_enabled = 0');
      const sourceCols = getTableColumns(db, 'paper_pdf_sources');
      if (sourceCols.size) {
        const ambiguousClause = sourceCols.has('source_status')
          ? " OR source_status = 'ambiguous'"
          : '';
        conditions.push(`id IN (SELECT paper_id FROM paper_pdf_sources
          WHERE source_paused = 1 OR (source_revision > 0 AND primary_attachment_id IS NULL)${ambiguousClause})`);
      }
      if (getTableColumns(db, 'attachments').size) {
        conditions.push(`id IN (SELECT paper_id FROM attachments
          WHERE kind = 'pdf' OR kind IS NULL OR trim(kind) = ''
          GROUP BY paper_id HAVING COUNT(*) > 1)`);
      }
      if (!conditions.length) return new Set();
      /** @type {Set<string>} */
      const excluded = new Set();
      for (const row of db.prepare('SELECT id FROM papers WHERE ' + conditions.join(' OR ')).all()) {
        for (const candidate of paperIdCandidates(row.id)) {
          excluded.add(candidate);
        }
      }
      return excluded;
    } finally {
      db.close();
    }
  }

  /**
   * 检测是否启用了 ADR-0006 Amendment 自主并行写模式：
   * 1. 构造显式开关 `options.allowParallelWrite`；
   * 2. 环境变量 `PAPERQUAY_MCP_ALLOW_PARALLEL=1|true`（`0|false` 显式回退严格档）；
   * 3. 公开设置投影中的 `mcpAllowParallelWrite === true`（零密钥读取）。
   * @returns {boolean}
   */
  isAutonomousParallelWriteEnabled() {
    if (typeof this.allowParallelWriteOption === 'boolean') {
      return this.allowParallelWriteOption;
    }
    const envRaw = String(process.env.PAPERQUAY_MCP_ALLOW_PARALLEL || '').trim().toLowerCase();
    if (envRaw === '1' || envRaw === 'true') {
      return true;
    }
    if (envRaw === '0' || envRaw === 'false') {
      return false;
    }
    try {
      const projection = readPublicSettingsProjection(this.appPaths.configPath, {
        dataDir: this.appPaths.dataDir,
      });
      return projection?.settings?.mcpAllowParallelWrite === true;
    } catch {
      return false;
    }
  }

  /**
   * 写操作护栏（ADR-0006 双档）：
   * - 永远守住 `PAPERQUAY_MCP_WRITE=off` 与 `BACKUP_RESTORE_PENDING` 两条硬红线；
   * - 默认严格档：与历史 ADR-0006 行为 100% 一致（运行态默认拒写，需 `allowWhileAppRunning: true` + 版本令牌）；
   * - 自主并行档（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` 或 `mcpAllowParallelWrite === true`）：
   *   - Class A（幂等衍生/追加创建）：免 `allowWhileAppRunning`、免版本令牌直跑；
   *   - Class B（白名单字段 Patch）：免 `allowWhileAppRunning`，省版本时事务内对最新行 patch（传版本仍严校验）；
   *   - Class C（全文/结构替换或破坏性合并）：免 `APP_RUNNING_WRITE_BLOCKED`，由调用方在锁/事务内重算前置条件。
   * @param {boolean} allowWhileAppRunning
   * @param {{ writeClass?: 'A' | 'B' | 'C'; requireVersionInAutonomous?: boolean }} [options]
   */
  assertWritable(allowWhileAppRunning, options = {}) {
    if (String(process.env.PAPERQUAY_MCP_WRITE || '').trim().toLowerCase() === 'off') {
      throw Object.assign(new Error('MCP write tools are disabled (PAPERQUAY_MCP_WRITE=off)'), {
        code: 'MCP_WRITE_DISABLED',
      });
    }

    if (hasPendingBackupRestore(this.appPaths)) {
      throw Object.assign(new Error('PaperQuay backup restore is pending; MCP writes are blocked until startup recovery completes.'), {
        code: 'BACKUP_RESTORE_PENDING',
      });
    }

    const running = this.isAppRunning();
    const autonomousParallel = this.isAutonomousParallelWriteEnabled();

    if (autonomousParallel) {
      const writeClass = options?.writeClass === 'A' || options?.writeClass === 'C'
        ? options.writeClass
        : 'B';
      const requireVersion = writeClass === 'C' && options?.requireVersionInAutonomous === true
        ? running !== false
        : false;
      return {
        running,
        requireVersion,
        parallelMode: 'autonomous',
        writeClass,
        warning: null,
      };
    }

    if (allowWhileAppRunning === true) {
      return {
        running,
        requireVersion: running !== false,
        parallelMode: 'strict',
        warning: running === true
          ? '已显式允许在 PaperQuay 运行期间写入；这是受检并行写，版本冲突会拒绝并返回 PAPER_CONFLICT/NOTE_CONFLICT。'
          : running === null
            ? '无法确认 PaperQuay 是否正在运行；已按受检并行写处理，缺少版本会拒绝。'
            : null,
      };
    }

    if (running === true) {
      throw Object.assign(new Error(
        '检测到 PaperQuay 桌面应用正在运行，已拒绝写入。'
        + '如需并行写入，显式传入 allowWhileAppRunning: true，并携带 expectedUpdatedAt（或删除预览版本）；'
        + '版本冲突会拒绝，不会静默覆盖。'
        + '也可以先关闭 PaperQuay 再重试。',
      ), { code: 'APP_RUNNING_WRITE_BLOCKED' });
    }
    if (running === null) {
      throw Object.assign(new Error(
        '无法确认 PaperQuay 桌面应用是否正在运行，已保守拒绝写入。'
        + '请关闭可能运行的桌面实例后重试；若确认需要并行写，可显式传入 allowWhileAppRunning: true 并携带版本。',
      ), { code: 'APP_RUNNING_WRITE_BLOCKED' });
    }

    return { running: false, requireVersion: false, parallelMode: 'strict', warning: null };
  }

  /**
   * 提交后写外部写入标记，桌面应用据此刷新列表与编辑器。
   * @param {string} scope
   */
  markExternalWrite(scope) {
    try {
      recordExternalWrite(this.appPaths.dataDir, scope, { source: 'mcp' });
    } catch (error) {
      console.error(`[PaperQuay MCP] Failed to record external ${scope} write:`, error);
      return false;
    }
    return true;
  }

  resolveMineruCacheDir() { return resolveMineruCacheDir(this); }

  getKnowledgeBaseStats() { return getDomain('rag').getKnowledgeBaseStats(this); }
  resolveEmbeddingConfig() { return getDomain('rag').resolveEmbeddingConfig(this); }
  /** @param {any} ragDb @param {string} modelKey @param {Set<string> | string[] | null} [excludedPaperIds] */
  pickVectorDimension(ragDb, modelKey, excludedPaperIds) {
    return getDomain('rag').pickVectorDimension(ragDb, modelKey, excludedPaperIds);
  }
  /** @param {any} ragDb @param {any} options */
  retrieveVectorChunks(ragDb, options) { return getDomain('rag').retrieveVectorChunks(ragDb, options); }
  /** @param {string} queryText @param {Record<string, any>} config */
  embedQuery(queryText, config) { return getDomain('rag').embedQuery(this, queryText, config); }

  /** @param {Record<string, any>} [options] */
  getNotesStats(options = {}) { return getDomain('notes').getNotesStats(this, options); }
  /** @param {(store: any, guard: any) => any} mutator @param {{ allowWhileAppRunning?: boolean }} [options] */
  withWritableNoteStore(mutator, options = {}) { return getDomain('notes').withWritableNoteStore(this, mutator, options); }
  listPaperStubsReadOnly() { return getDomain('notes').listPaperStubsReadOnly(this); }

  /** @param {any} options */
  describeDeletePreview(options) { return getDomain('papersWrite').describeDeletePreview(options); }
  /** @param {string[]} paperIds */
  removeRagIndexes(paperIds) { return getDomain('papersWrite').removeRagIndexes(this, paperIds); }

  /**
   * Static declarations for the descriptor-backed MCP surface.
   *
   * The descriptor registration below replaces these prototype methods at
   * runtime with the guarded implementations from `mcpTools.cjs`. Keeping the
   * declarations on the class gives checkJs and direct JavaScript consumers a
   * stable service interface without creating a second dispatch path.
   * @param {{ nodeId?: string; label?: string; limit?: number; offset?: number }} [options]
   * @returns {any}
   */
  listGraphRelations(options = {}) { return getDomain('graph').listGraphRelations(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  manageGraphRelation(options = {}) { return getDomain('graph').manageGraphRelation(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  createNote(options = {}) { return getDomain('notes').createNote(this, options); }

  /**
   * @param {{ paperId?: string }} [options]
   * @returns {any}
   */
  getPaperDetails(options = {}) { return getDomain('papers').getPaperDetails(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  searchKnowledgeBase(options = {}) { return getDomain('rag').searchKnowledgeBase(this, options); }

  /**
   * @param {{ paperId?: string; includeNodeSummaries?: boolean; maxDepth?: number; offset?: number; limit?: number }} [options]
   * @returns {any}
   */
  getDocumentOverview(options = {}) { return getDomain('paperBriefs').getDocumentOverview(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  listRagIndexStatuses(options = {}) {
    return getDomain('ragIndexWrite').listRagIndexStatuses(this, options);
  }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  previewBatchIndexPapers(options = {}) {
    return getDomain('ragIndexWrite').previewBatchIndexPapers(this, options);
  }

  /**
   * @param {Record<string, any>} [options]
   * @param {Record<string, any>} [ctx]
   * @returns {Promise<any>}
   */
  async indexPapers(options = {}, ctx = {}) {
    const guard = this.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
    const runtime = Object.create(this, {
      writeGuard: { value: guard },
      recordMutation: { value: () => {} },
      getLibraryStore: { value: () => this.getLibraryStore() },
    });
    const result = await getDomain('ragIndexWrite').indexPapers(runtime, options, ctx);
    return guard.warning && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, warning: guard.warning }
      : result;
  }

  /**
   * @param {Record<string, any>} [options]
   * @param {Record<string, any>} [ctx]
   * @returns {any}
   */
  clearPaperRagIndexes(options = {}, ctx = {}) {
    const guard = this.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
    const runtime = Object.create(this, {
      writeGuard: { value: guard },
      recordMutation: { value: () => {} },
      getLibraryStore: { value: () => this.getLibraryStore() },
    });
    const result = getDomain('ragIndexWrite').clearPaperRagIndexes(runtime, options, ctx);
    return guard.warning && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, warning: guard.warning }
      : result;
  }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  setCategoryRagEnabled(options = {}) {
    const guard = this.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'B' });
    let recorded = false;
    const runtime = Object.create(this, {
      writeGuard: { value: guard },
      recordMutation: {
        value: () => {
          if (recorded) return;
          recorded = true;
          this.markExternalWrite('library');
        },
      },
      getLibraryStore: { value: () => this.getLibraryStore() },
    });
    const result = getDomain('papersWrite').setCategoryRagEnabled(runtime, options);
    return guard.warning && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, warning: guard.warning }
      : result;
  }
}

// Compatibility for direct service callers and inter-domain reads.
const { ALL_OPERATION_SPECS } = require('../core/operations/index.cjs');
const asyncToolNames = new Set(ALL_OPERATION_SPECS.filter((s) => s.asyncHandler).map((s) => s.name));
const { TOOL_DESCRIPTORS, bindToolImplementation } = require('./mcpTools.cjs');
for (const descriptor of TOOL_DESCRIPTORS) {
  const { method, domain } = descriptor;
  const invoke = (service, args, ctx) => {
    const handler = getDomain(domain)[method];
    if (typeof handler !== 'function') throw new Error('Missing MCP implementation: ' + method);
    return ctx !== undefined ? handler(service, args, ctx) : handler(service, args);
  };
  const implementation = asyncToolNames.has(descriptor.name)
    ? async (service, args, ctx) => invoke(service, args, ctx)
    : invoke;
  const execute = domain === 'mineru' || method === 'readPaperContent'
    ? function readCurrentSource(/** @type {any} */ service, /** @type {any} */ args) {
        if (args.paperId && typeof service.isSourceAmbiguous === 'function' && service.isSourceAmbiguous(args.paperId)) {
          throw Object.assign(
            new Error('Multiple original PDF attachments require explicit primary resolution before reading.'),
            { code: 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW' },
          );
        }
        if (args.paperId && service.isSourcePaused(args.paperId)) {
          throw Object.assign(new Error('PDF source processing is paused.'), { code: 'SOURCE_PAUSED' });
        }
        return implementation(service, args);
      }
    : implementation;
  Object.defineProperty(PaperQuayKnowledgeService.prototype, method, {
    configurable: true,
    writable: true,
    value: bindToolImplementation(descriptor, execute),
  });
}

module.exports = {
  PaperQuayKnowledgeService,
  resolveAppPaths,
  resolveDefaultDataDir,
  locateMineruFigureBlock,
  readMatchingPdfjsRepairPatch,
  // 导出供测试注入 fake execFileSync 验证护栏进程过滤。
  detectDesktopAppRunning,
};
