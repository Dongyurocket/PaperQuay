'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { readSources } = require('../backend/pdfAttachmentStore.cjs');
const { embedTexts } = require('../backend/utils.cjs');
const { desktopRunMarkerState } = require('../backend/desktopRunMarker.cjs');
const { recordExternalWrite } = require('../backend/externalWriteMarker.cjs');
const {
  detectDesktopAppRunning,
  getTableColumns,
  isPdfSourceUnavailable,
  openReadOnlyDb,
  resolveAppPaths,
  resolveDefaultDataDir,
} = require('./domains/shared.cjs');
const {
  locateMineruFigureBlock,
  readMatchingPdfjsRepairPatch,
  resolveMineruCacheDir,
} = require('./domains/mineru.cjs');
const papersDomain = require('./domains/papers.cjs');
const paperBriefsDomain = require('./domains/paperBriefs.cjs');
const papersWriteDomain = require('./domains/papersWrite.cjs');
const translatedPdfsDomain = require('./domains/translatedPdfs.cjs');
const pdfNamingDomain = require('./domains/pdfNaming.cjs');
const notesDomain = require('./domains/notes.cjs');
const ragDomain = require('./domains/rag.cjs');
const graphDomain = require('./domains/graph.cjs');
const zoteroDomain = require('./domains/zotero.cjs');
const qaSessionsDomain = require('./domains/qaSessions.cjs');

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
    this.embedFn = typeof options.embedFn === 'function'
      ? options.embedFn
      : async (/** @type {string} */ text, /** @type {Record<string, any>} */ embedding) => (await embedTexts([text], embedding))[0];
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
    const zoteroLocal = loadZoteroLocalModule();
    const customZotero = options.zotero && typeof options.zotero === 'object' ? options.zotero : null;
    this.zotero = {
      detectLocalZoteroDataDir: zoteroLocal.detectLocalZoteroDataDir,
      listLocalCollections: zoteroLocal.listLocalCollections,
      listLocalCollectionItems: zoteroLocal.listLocalCollectionItems,
      listLocalLibraryItems: zoteroLocal.listLocalLibraryItems,
      getLocalItemsByKeys: zoteroLocal.getLocalItemsByKeys,
      searchLocalLibraryItems: zoteroLocal.searchLocalLibraryItems,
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
    return drainExternalQueues({
      timeoutMs,
      ragDatabasePath: this.appPaths?.ragDatabasePath || '',
    });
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
   * 写操作护栏：运行状态未知时默认拒绝；allowWhileAppRunning 启用受检并行写。
   * @param {boolean} allowWhileAppRunning
   */
  assertWritable(allowWhileAppRunning) {
    if (String(process.env.PAPERQUAY_MCP_WRITE || '').trim().toLowerCase() === 'off') {
      throw Object.assign(new Error('MCP write tools are disabled (PAPERQUAY_MCP_WRITE=off)'), {
        code: 'MCP_WRITE_DISABLED',
      });
    }

    const pendingRestorePath = path.join(path.dirname(this.appPaths.dataDir), 'PaperQuay-restore', 'pending.json');
    if (fs.existsSync(pendingRestorePath)) {
      throw Object.assign(new Error('PaperQuay backup restore is pending; MCP writes are blocked until startup recovery completes.'), {
        code: 'BACKUP_RESTORE_PENDING',
      });
    }

    const running = this.isAppRunning();
    if (allowWhileAppRunning === true) {
      return {
        running,
        requireVersion: running !== false,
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

    return { running: false, requireVersion: false, warning: null };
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

  getKnowledgeBaseStats() { return ragDomain.getKnowledgeBaseStats(this); }
  resolveEmbeddingConfig() { return ragDomain.resolveEmbeddingConfig(this); }
  /** @param {any} ragDb @param {string} modelKey @param {Set<string> | string[] | null} [excludedPaperIds] */
  pickVectorDimension(ragDb, modelKey, excludedPaperIds) {
    return ragDomain.pickVectorDimension(ragDb, modelKey, excludedPaperIds);
  }
  /** @param {any} ragDb @param {any} options */
  retrieveVectorChunks(ragDb, options) { return ragDomain.retrieveVectorChunks(ragDb, options); }
  /** @param {string} queryText @param {Record<string, any>} config */
  embedQuery(queryText, config) { return ragDomain.embedQuery(this, queryText, config); }

  /** @param {Record<string, any>} [options] */
  getNotesStats(options = {}) { return notesDomain.getNotesStats(this, options); }
  /** @param {(store: any, guard: any) => any} mutator @param {{ allowWhileAppRunning?: boolean }} [options] */
  withWritableNoteStore(mutator, options = {}) { return notesDomain.withWritableNoteStore(this, mutator, options); }
  listPaperStubsReadOnly() { return notesDomain.listPaperStubsReadOnly(this); }

  /** @param {any} options */
  describeDeletePreview(options) { return papersWriteDomain.describeDeletePreview(options); }
  /** @param {string[]} paperIds */
  removeRagIndexes(paperIds) { return papersWriteDomain.removeRagIndexes(this, paperIds); }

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
  listGraphRelations(options = {}) { return graphDomain.listGraphRelations(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  manageGraphRelation(options = {}) { return graphDomain.manageGraphRelation(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  createNote(options = {}) { return notesDomain.createNote(this, options); }

  /**
   * @param {{ paperId?: string }} [options]
   * @returns {any}
   */
  getPaperDetails(options = {}) { return papersDomain.getPaperDetails(this, options); }

  /**
   * @param {Record<string, any>} [options]
   * @returns {any}
   */
  searchKnowledgeBase(options = {}) { return ragDomain.searchKnowledgeBase(this, options); }

  /**
   * @param {{ paperId?: string; includeNodeSummaries?: boolean; maxDepth?: number; offset?: number; limit?: number }} [options]
   * @returns {any}
   */
  getDocumentOverview(options = {}) { return paperBriefsDomain.getDocumentOverview(this, options); }
}

// Compatibility for direct service callers and inter-domain reads.
const domains = {
  mineru: require('./domains/mineru.cjs'),
  papers: papersDomain,
  paperBriefs: paperBriefsDomain,
  graph: graphDomain,
  rag: ragDomain,
  qaSessions: qaSessionsDomain,
  notes: notesDomain,
  zotero: zoteroDomain,
  papersWrite: papersWriteDomain,
  translatedPdfs: translatedPdfsDomain,
  pdfAttachments: require('./domains/pdfAttachments.cjs'),
  pdfNaming: pdfNamingDomain,
};
const { TOOL_DESCRIPTORS, bindToolImplementation } = require('./mcpTools.cjs');
for (const descriptor of TOOL_DESCRIPTORS) {
  const { method, domain } = descriptor;
  const implementation = domains[domain][method];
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
  if (typeof implementation !== 'function') throw new Error('Missing MCP implementation: ' + method);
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
