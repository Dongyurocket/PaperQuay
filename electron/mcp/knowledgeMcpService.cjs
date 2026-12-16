'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { embedTexts } = require('../backend/utils.cjs');
const { desktopRunMarkerState } = require('../backend/desktopRunMarker.cjs');
const { recordExternalWrite } = require('../backend/externalWriteMarker.cjs');
const {
  detectDesktopAppRunning,
  getTableColumns,
  openReadOnlyDb,
  resolveAppPaths,
  resolveDefaultDataDir,
} = require('./domains/shared.cjs');
const {
  getPaperOutline,
  listPaperFiguresAndTables,
  locateMineruFigureBlock,
  readMatchingPdfjsRepairPatch,
  readPaperFigure,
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

  /** @returns {Set<string>} */
  getExcludedPaperIds() {
    const db = this.getLibraryDb();
    if (!db) return new Set();
    try {
      if (!getTableColumns(db, 'papers').has('rag_enabled')) return new Set();
      /** @type {Set<string>} */
      const excluded = new Set();
      for (const row of db.prepare('SELECT id FROM papers WHERE rag_enabled = 0').all()) {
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

  // ---- Papers & Library Read Domain ----
  /** @param {Record<string, any>} [options] */
  searchPapers(options = {}) { return papersDomain.searchPapers(this, options); }
  /** @param {Record<string, any>} [options] */
  getLibraryOverview(options = {}) { return papersDomain.getLibraryOverview(this, options); }
  /** @param {Record<string, any>} [options] */
  exportCitations(options = {}) { return papersDomain.exportCitations(this, options); }
  /** @param {Record<string, any>} [options] */
  listAnnotations(options = {}) { return papersDomain.listAnnotations(this, options); }
  /** @param {Record<string, any>} [options] */
  getPaperBrief(options = {}) { return papersDomain.getPaperBrief(this, options); }
  getPapersBrief(options = {}) { return paperBriefsDomain.getPapersBrief(this, options); }
  /** @param {Record<string, any>} [options] */
  getPaperDetails(options = {}) { return papersDomain.getPaperDetails(this, options); }
  listCategories() { return papersDomain.listCategories(this); }

  // ---- MinerU Domain ----
  resolveMineruCacheDir() { return resolveMineruCacheDir(this); }
  /** @param {Record<string, any>} [options] */
  getPaperOutline(options = {}) { return getPaperOutline(this, options); }
  /** @param {Record<string, any>} [options] */
  readPaperFigure(options = {}) { return readPaperFigure(this, options); }
  listPaperFiguresAndTables(options = {}) { return listPaperFiguresAndTables(this, options); }

  // ---- RAG Domain ----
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
  searchKnowledgeBase(options = {}) { return ragDomain.searchKnowledgeBase(this, options); }
  /** @param {Record<string, any>} [options] */
  readPaperContent(options = {}) { return ragDomain.readPaperContent(this, options); }

  // ---- QA Sessions Read Domain ----
  listQaSessions(options = {}) { return qaSessionsDomain.listQaSessions(this, options); }
  getQaSession(options = {}) { return qaSessionsDomain.getQaSession(this, options); }

  // ---- Graph & References Domain ----
  /** @param {Record<string, any>} [options] */
  listPaperReferences(options = {}) { return graphDomain.listPaperReferences(this, options); }
  /** @param {Record<string, any>} [options] */
  getPaperGraphNeighbors(options = {}) { return graphDomain.getPaperGraphNeighbors(this, options); }
  /** @param {Record<string, any>} [options] */
  getLibraryGraphSummary(options = {}) { return graphDomain.getLibraryGraphSummary(this, options); }
  /** @param {Record<string, any>} [options] */
  listGraphRelations(options = {}) { return graphDomain.listGraphRelations(this, options); }
  /** @param {Record<string, any>} [options] */
  manageGraphRelation(options = {}) { return graphDomain.manageGraphRelation(this, options); }

  // ---- Notes Domain ----
  /** @param {Record<string, any>} [options] */
  getNotesStats(options = {}) { return notesDomain.getNotesStats(this, options); }
  /** @param {Record<string, any>} [request] */
  getNote(request = {}) { return notesDomain.getNote(this, request); }
  /** @param {Record<string, any>} [request] */
  searchNotes(request = {}) { return notesDomain.searchNotes(this, request); }
  /** @param {(store: any, guard: any) => any} mutator @param {{ allowWhileAppRunning?: boolean }} [options] */
  withWritableNoteStore(mutator, options = {}) { return notesDomain.withWritableNoteStore(this, mutator, options); }
  listPaperStubsReadOnly() { return notesDomain.listPaperStubsReadOnly(this); }
  /** @param {Record<string, any>} [options] */
  createNote(options = {}) { return notesDomain.createNote(this, options); }
  /** @param {Record<string, any>} [options] */
  updateNote(options = {}) { return notesDomain.updateNote(this, options); }
  /** @param {Record<string, any>} [options] */
  deleteNote(options = {}) { return notesDomain.deleteNote(this, options); }
  /** @param {Record<string, any>} [options] */
  listNoteTags(options = {}) { return notesDomain.listNoteTags(this, options); }
  listNoteFolders() { return notesDomain.listNoteFolders(this); }
  /** @param {Record<string, any>} [options] */
  createNoteFolder(options = {}) { return notesDomain.createNoteFolder(this, options); }
  /** @param {Record<string, any>} [options] */
  renameNoteFolder(options = {}) { return notesDomain.renameNoteFolder(this, options); }
  /** @param {Record<string, any>} [options] */
  deleteNoteFolder(options = {}) { return notesDomain.deleteNoteFolder(this, options); }

  // ---- Zotero Domain ----
  /** @param {Record<string, any>} [options] */
  zoteroListCollections(options = {}) { return zoteroDomain.zoteroListCollections(this, options); }
  /** @param {Record<string, any>} [options] */
  zoteroSearchItems(options = {}) { return zoteroDomain.zoteroSearchItems(this, options); }
  /** @param {Record<string, any>} [options] */
  zoteroPreviewSync(options = {}) { return zoteroDomain.zoteroPreviewSync(this, options); }
  /** @param {Record<string, any>} [options] */
  paperquaySyncFromZotero(options = {}) { return zoteroDomain.paperquaySyncFromZotero(this, options); }

  // ---- Papers Write & Translated PDFs Domain ----
  /** @param {Record<string, any>} [options] */
  importPdfs(options = {}) { return papersWriteDomain.importPdfs(this, options); }
  /** @param {Record<string, any>} [options] */
  updatePaper(options = {}) { return papersWriteDomain.updatePaper(this, options); }
  /** @param {Record<string, any>} [options] */
  setPapersRagEnabled(options = {}) { return papersWriteDomain.setPapersRagEnabled(this, options); }
  /** @param {Record<string, any>} [options] */
  batchUpdatePapers(options = {}) { return papersWriteDomain.batchUpdatePapers(this, options); }
  /** @param {Record<string, any>} [options] */
  setPaperCategories(options = {}) { return papersWriteDomain.setPaperCategories(this, options); }
  /** @param {Record<string, any>} [options] */
  manageCategory(options = {}) { return papersWriteDomain.manageCategory(this, options); }
  /** @param {Record<string, any>} [options] */
  previewDeletePapers(options = {}) { return papersWriteDomain.previewDeletePapers(this, options); }
  /** @param {any} options */
  describeDeletePreview(options) { return papersWriteDomain.describeDeletePreview(options); }
  /** @param {string[]} paperIds */
  removeRagIndexes(paperIds) { return papersWriteDomain.removeRagIndexes(this, paperIds); }
  /** @param {Record<string, any>} [options] */
  deletePapers(options = {}) { return papersWriteDomain.deletePapers(this, options); }
  /** @param {Record<string, any>} [options] */
  attachTranslatedPdf(options = {}) { return translatedPdfsDomain.attachTranslatedPdf(this, options); }
  /** @param {Record<string, any>} [options] */
  removeTranslatedPdf(options = {}) { return translatedPdfsDomain.removeTranslatedPdf(this, options); }
  /** @param {Record<string, any>} [options] */
  previewPdfFilenameNormalization(options = {}) { return pdfNamingDomain.previewPdfFilenameNormalization(this, options); }
  /** @param {Record<string, any>} [options] */
  normalizePdfFilenames(options = {}) { return pdfNamingDomain.normalizePdfFilenames(this, options); }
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
