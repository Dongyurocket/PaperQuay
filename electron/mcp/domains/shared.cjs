'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { readSourceBarrier } = require('../../backend/rag/sourceBarrier.cjs');
const { DatabaseSync } = require('../../backend/nodeSqlite.cjs');
const { loadSqliteVec } = require('../../shared/sqliteVec.cjs');
const {
  assertRecordVersion,
  versionConflictCode,
  versionKindLabel,
} = require('../../shared/recordVersion.cjs');
const { normalizeCitationKey } = require('../../backend/metadataValidation.cjs');
const { isWithinRoot, safeRealpathSync, samePath } = require('../../shared/pathUtils.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { resolveEmbeddingConfigFromDocument } = require('../../../src/shared/embeddingConfig.cjs');

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} mode */
function normalizeRetrievalMode(mode) {
  const value = cleanString(mode).toLowerCase();
  if (value === 'hybrid' || value === 'keyword') return value;
  return 'auto';
}

/** @param {{ requireVersion?: boolean } | null | undefined} guard */
function isVersionRequiredWrite(guard) {
  return guard?.requireVersion === true;
}

/**
 * @param {unknown} value
 * @param {string[]} paperIds
 * @returns {Map<string, number> | null}
 */
function readExpectedVersions(value, paperIds) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Map(paperIds.map((paperId) => [paperId, value]));
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    /** @type {Map<string, number>} */
    const map = new Map();
    for (const paperId of paperIds) {
      const candidate = record[paperId];
      if (candidate !== undefined && candidate !== null) map.set(paperId, Number(candidate));
    }
    return map;
  }
  throw new Error('expectedUpdatedAt must be a number or an object mapping paperId to updatedAt');
}

/**
 * 文件删除前的受管路径判断（同步版）。
 * 只允许删除 PaperQuay 存储目录内的真实文件；外部引用路径一律保留。
 * @param {string} filePath
 * @param {{ storageDir?: string; translatedPdfDir?: string }} [settings]
 */
function isRealManagedFilePathSync(filePath, settings = {}) {
  try {
    const realFile = safeRealpathSync(filePath);
    const roots = [settings.storageDir, settings.translatedPdfDir]
      .filter((value) => typeof value === 'string' && value.trim());
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = safeRealpathSync(/** @type {string} */ (root));
      } catch {
        continue;
      }
      if (isWithinRoot(realFile, realRoot) && !samePath(realFile, realRoot)) {
        return true;
      }
    }
  } catch {}
  return false;
}

/** @param {unknown} extra */
function citationKeyFromZoteroExtra(extra) {
  const line = cleanString(extra)
    .split(/\r?\n/)
    .find((item) => /^citation\s+key\s*:/i.test(item));
  if (!line) return null;

  const rawValue = cleanString(line.replace(/^citation\s+key\s*:/i, ''));
  if (!rawValue) return null;

  try {
    return normalizeCitationKey(rawValue);
  } catch {
    return null;
  }
}

/**
 * 笔记对外返回的精简形状：避免 contentJson 等大字段撑爆 MCP 响应。
 * @param {Record<string, any> | null | undefined} note
 */
function slimNote(note) {
  if (!note || typeof note !== 'object') return null;
  return {
    id: note.id,
    paperId: note.paperId,
    linkedPaperId: note.linkedPaperId ?? null,
    type: note.type,
    pageKind: note.pageKind ?? null,
    title: note.title,
    content: note.contentText || note.content || '',
    excerpt: note.excerpt ?? null,
    folderId: note.folderId ?? null,
    tags: Array.isArray(note.tags) ? note.tags : [],
    linkedNoteIds: Array.isArray(note.linkedNoteIds) ? note.linkedNoteIds : [],
    linkedPaperIds: Array.isArray(note.linkedPaperIds) ? note.linkedPaperIds : [],
    isFavorite: Boolean(note.isFavorite),
    isPinned: Boolean(note.isPinned),
    wordCount: note.wordCount ?? 0,
    anchors: Array.isArray(note.anchors) ? note.anchors : [],
    ...(note.aiChatId ? { aiChatId: note.aiChatId } : {}),
    ...(Array.isArray(note.aiChatMessageIds) && note.aiChatMessageIds.length > 0
      ? { aiChatMessageIds: note.aiChatMessageIds }
      : {}),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

function resolveDefaultDataDir() {
  if (process.env.PAPERQUAY_DATA_DIR && cleanString(process.env.PAPERQUAY_DATA_DIR)) {
    return path.resolve(cleanString(process.env.PAPERQUAY_DATA_DIR));
  }

  const platform = process.platform;
  /** @type {string[]} */
  let candidates = [];

  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates = [
      path.join(appData, 'PaperQuay', 'PaperQuay'),
      path.join(appData, 'paperquay', 'PaperQuay'),
      path.join(appData, 'PaperQuay'),
      path.join(appData, 'paperquay'),
    ];
  } else if (platform === 'darwin') {
    const home = os.homedir();
    candidates = [
      path.join(home, 'Library', 'Application Support', 'PaperQuay', 'PaperQuay'),
      path.join(home, 'Library', 'Application Support', 'PaperQuay'),
    ];
  } else {
    const home = os.homedir();
    candidates = [
      path.join(home, '.config', 'PaperQuay', 'PaperQuay'),
      path.join(home, '.config', 'PaperQuay'),
    ];
  }

  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, 'paperquay-library.sqlite')) ||
      fs.existsSync(path.join(candidate, 'paperquay-rag.sqlite'))
    ) {
      return candidate;
    }
  }

  return candidates[0] || path.join(os.homedir(), 'PaperQuay');
}

/** @param {string} [customDataDir] */
function resolveAppPaths(customDataDir = '') {
  const dataDir = customDataDir ? path.resolve(customDataDir) : resolveDefaultDataDir();

  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
}

/**
 * @param {string} databasePath
 * @param {{ allowExtension?: boolean }} [options]
 * @returns {any}
 */
function openReadOnlyDb(databasePath, { allowExtension = false } = {}) {
  if (!fs.existsSync(databasePath)) {
    return null;
  }

  try {
    const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000, allowExtension });

    // Node 22 lacks DatabaseSync.isReadOnly, used by legacy schema readers.
    if (!('isReadOnly' in db)) Object.defineProperty(db, 'isReadOnly', { value: true });
    if (allowExtension) {
      try {
        // sqlite-vec 扩展加载是连接级操作，只读连接上同样可以执行 vec0 查询。
        loadSqliteVec(db, { toggleExtension: true });
      } catch (extensionError) {
        // 扩展不可用时退化为普通只读连接，保证关键词检索仍可用。
        const message = extensionError instanceof Error ? extensionError.message : String(extensionError);
        console.warn('[PaperQuay MCP] sqlite-vec extension unavailable; vector retrieval disabled.', message);
        try {
          db.close();
        } catch {}
        return new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
      }
    }

    return db;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[PaperQuay MCP] Failed to open database at ${databasePath}:`, message);
    return null;
  }
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {Set<string>}
 */
function getTableColumns(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((/** @type {any} */ c) => String(c.name)));
  } catch {
    return new Set();
  }
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function boundedInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

const NON_DESKTOP_CMDLINE_PATTERN = 'paperquay-mcp|paperquay-cli|mcp-runtime[\\\\/](?:server|cli)\\.cjs|__internal-job-worker|--type=(?:renderer|gpu-process|utility)';
const NON_DESKTOP_CMDLINE_REGEX = new RegExp(NON_DESKTOP_CMDLINE_PATTERN, 'i');

/**
 * Determine whether a POSIX `ps -ax -o pid=,args=` command line belongs to a PaperQuay desktop main process
 * (and NOT a sibling MCP/CLI/worker/Electron helper process or an unrelated command mentioning PaperQuay in args).
 * @param {string} cmdline
 * @param {string} platform
 * @returns {boolean}
 */
function isPosixDesktopPaperQuayCommand(cmdline, platform) {
  const trimmed = String(cmdline || '').trim();
  if (!trimmed) return false;
  if (NON_DESKTOP_CMDLINE_REGEX.test(trimmed)) return false;

  const isLinux = platform === 'linux';
  // macOS `.app` bundle paths may contain spaces before `/PaperQuay.app/Contents/MacOS/PaperQuay`.
  if (/^\/[^\0]*?\/PaperQuay\.app\/Contents\/MacOS\/PaperQuay(?:\s|$)/.test(trimmed)) {
    return true;
  }

  // Otherwise inspect argv[0] (the executable token before whitespace).
  const firstToken = trimmed.split(/\s+/, 1)[0] || '';
  const baseName = path.posix.basename(firstToken);
  if (isLinux) {
    return baseName === 'PaperQuay' || baseName === 'paperquay';
  }
  return baseName === 'PaperQuay';
}

/**
 * 返回 true（在运行）/ false（未运行）/ null（无法检测）。
 * Never caches negative ("not running") write-authorization conclusions.
 * deps 仅用于测试注入：execFileSync / selfPid / platform。
 * @param {{ execFileSync?: Function; selfPid?: number | string; platform?: string }} [deps]
 * @returns {boolean | null}
 */
function detectDesktopAppRunning(deps = {}) {
  const exec = typeof deps.execFileSync === 'function' ? deps.execFileSync : execFileSync;
  const selfPid = String(deps.selfPid ?? process.pid);
  const platform = deps.platform ?? process.platform;
  try {
    if (platform === 'win32') {
      const output = String(exec('tasklist', ['/FI', 'IMAGENAME eq PaperQuay.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true }));
      const otherPids = output
        .split(/\r?\n/)
        .map((line) => /^"PaperQuay\.exe","(\d+)"/i.exec(line.trim())?.[1])
        .filter((pid) => pid && pid !== selfPid);
      if (otherPids.length === 0) return false;

      const script = "Get-CimInstance Win32_Process -Filter \"Name='PaperQuay.exe'\""
        + ` | Where-Object { $_.CommandLine -notmatch '${NON_DESKTOP_CMDLINE_PATTERN}' }`
        + ' | Select-Object -ExpandProperty ProcessId';
      const desktopPids = String(exec(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true },
      ));
      return desktopPids
        .split(/\r?\n/)
        .map((line) => line.trim())
        .some((pid) => pid && pid !== selfPid);
    }

    const output = String(exec('ps', ['-ax', '-o', 'pid=,args='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const pid = match[1];
      const cmdline = match[2];
      if (!pid || pid === selfPid) continue;
      if (isPosixDesktopPaperQuayCommand(cmdline, platform)) {
        return true;
      }
    }
    return false;
  } catch (error) {
    if (error && typeof error === 'object' && /** @type {any} */ (error).status === 1) return false;
    return null;
  }
}

/**
 * 将排除的文献 ID 规范展开为裸 ID 与 native-library: 前缀集合，供 SQL NOT IN 过滤使用。
 * @param {Set<string> | string[] | null | undefined} excludedPaperIds
 * @returns {string[]}
 */
function expandExcludedDocumentKeys(excludedPaperIds) {
  /** @type {Set<string>} */
  const out = new Set();
  const source = excludedPaperIds instanceof Set
    ? [...excludedPaperIds]
    : (Array.isArray(excludedPaperIds) ? excludedPaperIds : []);
  for (const item of source) {
    const cleaned = cleanString(item);
    if (!cleaned) continue;
    out.add(cleaned);
    for (const candidate of paperIdCandidates(cleaned)) {
      out.add(candidate);
    }
  }
  return [...out];
}

/**
 * 读取现存 papers.id 白名单（含 native-library: 前缀形态），用于过滤已删论文残留的孤儿 RAG 索引。
 * 若文库数据库不存在则返回 null（不误拦截无文库夹具）。
 * @param {any} service
 * @returns {{ canonicalIds: Set<string>; allowedDocKeys: Set<string> } | null}
 */
function loadActivePaperKeys(service) {
  const libraryDb = typeof service.getLibraryDb === 'function' ? service.getLibraryDb() : null;
  if (!libraryDb) return null;
  try {
    if (getTableColumns(libraryDb, 'papers').size === 0) return null;
    const rows = libraryDb.prepare('SELECT id FROM papers').all();
    /** @type {Set<string>} */
    const canonicalIds = new Set();
    /** @type {Set<string>} */
    const allowedDocKeys = new Set();
    for (const row of rows) {
      const id = canonicalPaperId(row.id);
      if (!id) continue;
      canonicalIds.add(id);
      for (const candidate of paperIdCandidates(id)) {
        allowedDocKeys.add(candidate);
      }
    }
    return { canonicalIds, allowedDocKeys };
  } finally {
    libraryDb.close();
  }
}

/**
 * 收集 RAG 库中不在活跃文献白名单内的孤儿 document_key，提前并入排除集合，
 * 避免 FTS / 向量 / 精确信号 / LIKE 候选名额被已删论文占用。
 * @param {any} ragDb
 * @param {Set<string> | null} activeDocKeys
 * @returns {Set<string>}
 */
function collectOrphanDocumentKeys(ragDb, activeDocKeys) {
  /** @type {Set<string>} */
  const orphans = new Set();
  if (!ragDb || !activeDocKeys) return orphans;

  const inspectTable = (tableName) => {
    if (getTableColumns(ragDb, tableName).size === 0) return;
    const rows = ragDb.prepare(
      `SELECT DISTINCT document_key AS documentKey FROM ${tableName} WHERE source_type != 'note'`,
    ).all();
    for (const row of rows) {
      const key = cleanString(row?.documentKey);
      if (!key) continue;
      if (!activeDocKeys.has(key)) {
        orphans.add(key);
      }
    }
  };

  inspectTable('rag_indexes');
  inspectTable('rag_chunks');
  return orphans;
}

/**
 * 轻量读取 SQLite 文件本体 + WAL + SHM 总字节数。
 * @param {string | null | undefined} dbPath
 */
function measureSqliteFileBytes(dbPath) {
  const cleanPath = cleanString(dbPath);
  if (!cleanPath) return 0;
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      const stat = fs.statSync(`${cleanPath}${suffix}`);
      if (stat.isFile()) total += stat.size;
    } catch {
      // missing sidecar is normal
    }
  }
  return total;
}

function sourceSnapshot(service, ragDb, request = null) {
  const library = service.getLibraryDb?.();
  try {
    return readSourceBarrier(library, ragDb, request);
  } finally {
    library?.close();
  }
}

/**
 * @param {{
 *   sourcePaused?: boolean;
 *   sourceRevision?: number;
 *   primaryAttachmentId?: string | null;
 *   sourceStatus?: string | null;
 *   state?: string | null;
 *   attachments?: Array<{ kind?: string | null }>;
 * } | null | undefined} details
 */
function isPdfSourceUnavailable(details) {
  if (!details || typeof details !== 'object') return false;
  if (details.sourceStatus === 'ambiguous' || details.state === 'ambiguous') return true;
  if (Array.isArray(details.attachments)) {
    const pdfCount = details.attachments.filter((item) => !item?.kind || item.kind === 'pdf').length;
    if (pdfCount > 1) return true;
  }
  return details.sourcePaused === true || ((details.sourceRevision ?? 0) > 0 && details.primaryAttachmentId === null);
}

/**
 * @param {any} service
 * @param {any} ragDb
 * @param {string} documentKey
 * @param {Record<string, any> | null | undefined} details
 */
function isRagSourceBlocked(service, ragDb, documentKey, details) {
  if (isPdfSourceUnavailable(details)) return true;
  const id = canonicalPaperId(documentKey) || documentKey;
  const snapshot = sourceSnapshot(service, ragDb, {
    documentKey: id,
    ...(details?.sourceRevision !== undefined ? { sourceRevision: details.sourceRevision } : {}),
  });
  return snapshot.blocked.has(id) || snapshot.blocked.has(documentKey);
}

/**
 * RAG 知识库统计（过滤暂停与孤儿索引，并上报 orphanIndexes / dualSourcePapers / databaseBytes）。
 * @param {any} service
 */
function getKnowledgeBaseStats(service) {
  const ragDb = service.getRagDb();
  if (!ragDb) return { knowledgeBase: { available: false } };
  try {
    const indexCols = getTableColumns(ragDb, 'rag_indexes');
    if (indexCols.size === 0) return { knowledgeBase: { available: false } };
    const excluded = sourceSnapshot(service, ragDb).blocked;
    for (const id of service.getExcludedPaperIds?.() ?? []) excluded.add(id);
    const excludedList = expandExcludedDocumentKeys(excluded);
    const activeKeys = loadActivePaperKeys(service);
    const allowedList = activeKeys ? [...activeKeys.allowedDocKeys] : null;
    const excludeClause = excludedList.length > 0
      ? ' AND document_key NOT IN (SELECT value FROM json_each(?))'
      : '';
    const excludeParams = excludedList.length > 0 ? [JSON.stringify(excludedList)] : [];
    const allowClause = allowedList !== null
      ? ' AND document_key IN (SELECT value FROM json_each(?))'
      : '';
    const allowParams = allowedList !== null ? [JSON.stringify(allowedList)] : [];
    const filterClause = `${excludeClause}${allowClause}`;
    const filterParams = [...excludeParams, ...allowParams];
    const statusSelect = indexCols.has('status') ? 'status' : "'ready'";
    const canonicalDocKeyExpr = "CASE WHEN document_key LIKE 'native-library:%' THEN substr(document_key, 16) ELSE document_key END";

    const hasActiveUniverse = allowedList === null || allowedList.length > 0;
    const ready = hasActiveUniverse
      ? Number(ragDb.prepare(`
          SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE ${statusSelect} = 'ready' AND source_type != 'note'${filterClause}
        `).get(...filterParams)?.n) || 0
      : 0;
    const failed = hasActiveUniverse && indexCols.has('status')
      ? Number(ragDb.prepare(`SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE status = 'failed' AND source_type != 'note'${filterClause}`).get(...filterParams)?.n) || 0
      : 0;
    const pending = hasActiveUniverse && indexCols.has('status')
      ? Number(ragDb.prepare(`SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE status = 'pending' AND source_type != 'note'${filterClause}`).get(...filterParams)?.n) || 0
      : 0;
    const chunks = hasActiveUniverse && getTableColumns(ragDb, 'rag_chunks').size > 0
      ? Number(ragDb.prepare(`SELECT COUNT(*) AS n FROM rag_chunks WHERE source_type != 'note'${filterClause}`).get(...filterParams)?.n) || 0
      : 0;

    let orphanIndexes = 0;
    if (allowedList !== null) {
      const nonLibraryFilter = "AND document_key NOT LIKE 'standalone:%' AND document_key NOT LIKE 'zotero-local:%' AND document_key != 'global-notes'";
      orphanIndexes = allowedList.length > 0
        ? Number(ragDb.prepare(`
            SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n
            FROM rag_indexes
            WHERE source_type != 'note'
              ${nonLibraryFilter}
              AND document_key NOT IN (SELECT value FROM json_each(?))
          `).get(JSON.stringify(allowedList))?.n) || 0
        : Number(ragDb.prepare(`
            SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n
            FROM rag_indexes
            WHERE source_type != 'note'
              ${nonLibraryFilter}
          `).get()?.n) || 0;
    }

    const dualSourcePapers = hasActiveUniverse
      ? Number(ragDb.prepare(`
          SELECT COUNT(*) AS n FROM (
            SELECT ${canonicalDocKeyExpr} AS cid
            FROM rag_indexes
            WHERE ${statusSelect} = 'ready' AND source_type IN ('mineru-markdown', 'pdf-text')${filterClause}
            GROUP BY cid
            HAVING COUNT(DISTINCT source_type) >= 2
          )
        `).get(...filterParams)?.n) || 0
      : 0;

    const databaseBytes = measureSqliteFileBytes(service.appPaths?.ragDatabasePath);

    return {
      knowledgeBase: {
        available: true,
        readyIndexes: ready,
        failedIndexes: failed,
        pendingIndexes: pending,
        chunks,
        orphanIndexes,
        dualSourcePapers,
        databaseBytes,
      },
    };
  } finally {
    ragDb.close();
  }
}

/**
 * Re-validate FTS candidate rows against live `rag_chunks` rows and hydrate
 * optional structural columns (`sectionId`, `sectionPath`, `nodeId`).
 * @param {any} ragDb
 * @param {Array<Record<string, any>>} ftsRows
 * @param {Set<string>} chunkCols
 * @param {(row: any) => string} ragResultKey
 * @returns {Array<Record<string, any>>}
 */
function validateCurrentFtsChunks(ragDb, ftsRows, chunkCols, ragResultKey) {
  if (!Array.isArray(ftsRows) || ftsRows.length === 0) return [];
  /** @type {string[]} */
  const chunkConditions = [];
  /** @type {any[]} */
  const chunkParams = [];
  for (const row of ftsRows) {
    chunkConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
    chunkParams.push(row.documentKey, row.sourceType, row.chunkId);
  }
  const selectSectionId = chunkCols.has('section_id') ? ', section_id AS sectionId' : '';
  const selectSectionPath = chunkCols.has('section_path') ? ', section_path AS sectionPath' : '';
  const selectNodeId = chunkCols.has('node_id') ? ', node_id AS nodeId' : '';
  const currentRows = ragDb.prepare(`
    -- mcp:validate-chunks
    SELECT document_key AS documentKey, source_type AS sourceType, chunk_id AS chunkId,
           text, page_index AS pageIndex, block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId}
    FROM rag_chunks
    WHERE ${chunkConditions.join(' OR ')}
  `).all(...chunkParams);
  const currentByKey = new Map(currentRows.map((/** @type {any} */ row) => [ragResultKey(row), row]));
  return ftsRows.filter((row) => {
    const current = currentByKey.get(ragResultKey(row));
    if (!current || current.text !== row.text
      || current.pageIndex !== row.pageIndex || current.blockId !== row.blockId) {
      return false;
    }
    if (current.sectionId !== undefined && row.sectionId === undefined) row.sectionId = current.sectionId;
    if (current.sectionPath !== undefined && row.sectionPath === undefined) row.sectionPath = current.sectionPath;
    if (current.nodeId !== undefined && row.nodeId === undefined) row.nodeId = current.nodeId;
    return true;
  });
}

/**
 * Filter lexical and vector RAG candidates against live `rag_indexes` readiness.
 * @param {any} ragDb
 * @param {Array<Record<string, any>>} ftsRows
 * @param {Array<Record<string, any>>} vectorRows
 * @param {{ hasIndexStatus: boolean; hasLexicalReadyAt: boolean }} options
 * @returns {{ ftsRows: Array<Record<string, any>>; vectorRows: Array<Record<string, any>> }}
 */
function filterReadyRagRows(ragDb, ftsRows, vectorRows, { hasIndexStatus, hasLexicalReadyAt }) {
  if (!hasIndexStatus || (ftsRows.length === 0 && vectorRows.length === 0)) {
    return { ftsRows, vectorRows };
  }
  /** @type {string[]} */
  const readyConditions = [];
  /** @type {any[]} */
  const readyParams = [];
  for (const row of [...ftsRows, ...vectorRows]) {
    readyConditions.push('(document_key = ? AND source_type = ?)');
    readyParams.push(row.documentKey, row.sourceType);
  }
  const lexicalSelect = hasLexicalReadyAt ? ', lexical_ready_at AS lexicalReadyAt' : '';
  const lexicalWhere = hasLexicalReadyAt
    ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
    : "status = 'ready'";
  const readyRows = ragDb.prepare(`
    -- mcp:ready-check
    SELECT DISTINCT document_key AS documentKey, source_type AS sourceType, status${lexicalSelect}
    FROM rag_indexes
    WHERE ${lexicalWhere} AND (${readyConditions.join(' OR ')})
  `).all(...readyParams);
  const lexicalReadyKeys = new Set(
    readyRows.map((/** @type {any} */ row) => JSON.stringify([row.documentKey, row.sourceType])),
  );
  const vectorReadyKeys = new Set(
    readyRows
      .filter((/** @type {any} */ row) => row.status === 'ready')
      .map((/** @type {any} */ row) => JSON.stringify([row.documentKey, row.sourceType])),
  );
  /** @param {any} row */
  const isLexicalReady = (row) => lexicalReadyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
  /** @param {any} row */
  const isVectorReady = (row) => vectorReadyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
  return {
    ftsRows: ftsRows.filter(isLexicalReady),
    vectorRows: vectorRows.filter(isVectorReady),
  };
}

/** @param {any} service */
function resolveEmbeddingConfig(service) {
  try {
    if (!fs.existsSync(service.appPaths.configPath)) {
      return null;
    }

    const raw = JSON.parse(fs.readFileSync(service.appPaths.configPath, 'utf8'));
    const settings = raw?.settings ?? {};
    const { resolveReaderConfigSecrets } = require('../../backend/secretStorage.cjs');
    const secrets = resolveReaderConfigSecrets(raw, service.appPaths) ?? {};

    return resolveEmbeddingConfigFromDocument({ settings, secrets }, {
      requireApiKey: false,
      defaultTimeoutSeconds: 60,
    });
  } catch {
    return null;
  }
}

module.exports = {
  sourceSnapshot,
  isPdfSourceUnavailable,
  isRagSourceBlocked,
  assertRecordVersion,
  boundedInt,
  citationKeyFromZoteroExtra,
  cleanString,
  collectOrphanDocumentKeys,
  detectDesktopAppRunning,
  expandExcludedDocumentKeys,
  filterReadyRagRows,
  getKnowledgeBaseStats,
  getTableColumns,
  isRealManagedFilePathSync,
  isVersionRequiredWrite,
  loadActivePaperKeys,
  measureSqliteFileBytes,
  normalizeRetrievalMode,
  openReadOnlyDb,
  readExpectedVersions,
  resolveAppPaths,
  resolveDefaultDataDir,
  resolveEmbeddingConfig,
  slimNote,
  validateCurrentFtsChunks,
  versionConflictCode,
  versionKindLabel,
};
