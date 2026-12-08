const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseEditFilePath, sanitizeParseEdits } = require('../backend/parseEditCommands.cjs');
const { computeBlockFingerprintFromParts } = require('../../src/shared/parseEditFingerprint.cjs');
const {
  applyPdfjsRepairPatchToBlocks,
  getUnpatchedMineruBlockContent,
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
} = require('../../src/shared/pdfjsBlockRepairCore.cjs');
const { sanitizeHeadingTextLite } = require('../../src/shared/typographyNormalize.cjs');
const sqliteVec = require('sqlite-vec');
const { DatabaseSync } = require('../backend/nodeSqlite.cjs');
const { embedTexts } = require('../backend/utils.cjs');
const {
  applyPerPaperDiversityQuota,
  buildFtsMatchQuery,
  dedupeCrossSourceByPage,
} = require('../../src/shared/ragQueryUtils.cjs');
const {
  buildEmbeddingModelKey,
  resolveEmbeddingConfigFromDocument,
} = require('../../src/shared/embeddingConfig.cjs');
const {
  rrfFuse,
  ragResultKey,
  searchFtsChunks,
  searchExactSignalChunks,
  mergeRankedRows,
  searchVectorChunks,
  searchLikeChunks,
  assembleNeighborSnippets,
} = require('../shared/ragSearch.cjs');
const {
  applyPaperMetadataPatch,
  buildImportedAttachmentFileName,
  buildImportedPaperRecord,
  findDuplicatePaper,
} = require('../shared/libraryDomain.cjs');
const {
  buildZoteroItemMetadata,
  zoteroItemIdentity,
  buildZoteroImportPlan,
  zoteroCategoryPathKey,
} = require('../shared/zoteroDomain.cjs');
const {
  detectLocalZoteroDataDir,
  listLocalCollections,
  listLocalCollectionItems,
  listLocalLibraryItems,
  getLocalItemsByKeys,
  searchLocalLibraryItems,
} = require('../backend/zoteroLocal.cjs');
const { execFileSync } = require('node:child_process');
const { createLibraryStore } = require('../backend/libraryStore.cjs');
const {
  getPaperFromDb,
  findAttachmentsByStoredPathInDb,
  loadLibrarySettingsFromDb,
} = require('../backend/libraryDatabaseStore.cjs');
const {
  normalizeCitationKey,
} = require('../backend/metadataValidation.cjs');
const { UPDATABLE_PAPER_FIELDS } = require('../backend/paperMetadataFields.cjs');
const { buildPaperNotesPredicate, checkNotesFtsHealth } = require('../backend/noteSearch.cjs');
const { createNoteStore, queryNoteTags, queryNoteFolders, extractNoteAnchorIds } = require('../backend/noteStore.cjs');
const { parseMarkdownToTiptap } = require('../../src/shared/markdownToTiptap.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../src/shared/mineruCachePaths.cjs');
const { desktopRunMarkerState } = require('../backend/desktopRunMarker.cjs');
const { recordExternalWrite } = require('../backend/externalWriteMarker.cjs');
const { resolveReaderConfigSecrets } = require('../backend/secretStorage.cjs');
const { id, now, safeFileName, fileNameFromPath, hashBytes, isPdf } = require('../backend/utils.cjs');
const {
  addTranslatedPdfAttachment,
  removeTranslatedPdfAttachment,
} = require('../backend/translatedPdfAttachments.cjs');
const { resolveMineruAssetPath: resolveMineruAssetPathShared } = require('../backend/mineruAssetPaths.cjs');
const {
  buildLocalPaperReferenceIndex,
  extractPaperReferenceCandidates,
  findReferencedPaper,
  listCustomRelations,
} = require('../backend/knowledgeGraphCommands.cjs');
const {
  DOCUMENT_GEOMETRY_VERSION,
  listDocumentSimilarities,
} = require('../backend/rag/retrieval.cjs');

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeRetrievalMode(mode) {
  const value = cleanString(mode).toLowerCase();
  if (value === 'hybrid' || value === 'keyword') return value;
  return 'auto';
}

function isVersionRequiredWrite(guard) {
  return guard?.requireVersion === true;
}

/**
 * 受检并行写：应用运行（或运行状态未知）时，客户端必须携带读取到的版本。
 * 版本不一致返回带 code 的冲突错误，由 MCP 层转成 PAPER_CONFLICT/CATEGORY_CONFLICT 提示。
 */
function versionKindLabel(kind) {
  if (kind === 'category') return 'Category';
  if (kind === 'note') return 'Note';
  if (kind === 'folder') return 'Folder';
  return 'Paper';
}

function versionConflictCode(kind) {
  if (kind === 'category') return 'CATEGORY_CONFLICT';
  if (kind === 'note' || kind === 'folder') return 'NOTE_CONFLICT';
  return 'PAPER_CONFLICT';
}

function assertRecordVersion(kind, idValue, expectedUpdatedAt, currentUpdatedAt, required) {
  const hasExpected = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null;
  if (!hasExpected) {
    if (!required) return;
    const label = versionKindLabel(kind);
    const error = new Error(
      `${label} ${idValue} requires expectedUpdatedAt while PaperQuay is running. `
      + 'Re-read the record, then retry the write.',
    );
    error.code = versionConflictCode(kind);
    error.details = { kind, id: idValue, reason: 'missing-version', currentUpdatedAt: currentUpdatedAt ?? null, retry: 're-read' };
    throw error;
  }

  if (Number(expectedUpdatedAt) !== Number(currentUpdatedAt ?? 0)) {
    const error = new Error(
      `${versionKindLabel(kind)} ${idValue} was modified outside this call `
      + `(expected updatedAt ${expectedUpdatedAt}, current ${currentUpdatedAt ?? 0}). Re-read and retry.`,
    );
    error.code = versionConflictCode(kind);
    error.details = {
      kind,
      id: idValue,
      expectedUpdatedAt: Number(expectedUpdatedAt),
      currentUpdatedAt: Number(currentUpdatedAt ?? 0),
      retry: 're-read',
    };
    throw error;
  }
}

function readExpectedVersions(value, paperIds) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Map(paperIds.map((paperId) => [paperId, value]));
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const map = new Map();
    for (const paperId of paperIds) {
      const candidate = value[paperId];
      if (candidate !== undefined && candidate !== null) map.set(paperId, Number(candidate));
    }
    return map;
  }
  throw new Error('expectedUpdatedAt must be a number or an object mapping paperId to updatedAt');
}

/**
 * 文件删除前的受管路径判断（同步版）。
 * 只允许删除 PaperQuay 存储目录内的真实文件；外部引用路径一律保留。
 */
function isRealManagedFilePathSync(filePath, settings = {}) {
  try {
    const realFile = fs.realpathSync(filePath);
    const roots = [settings.storageDir, settings.translatedPdfDir]
      .filter((value) => typeof value === 'string' && value.trim());
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        continue;
      }
      const relative = path.relative(realRoot, realFile);
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        return true;
      }
    }
  } catch {}
  return false;
}


const MAX_FIGURE_IMAGE_BYTES = 8 * 1024 * 1024;

function flattenContentListBlocks(parsed) {
  const output = [];
  const pageCounters = new Map();
  if (!Array.isArray(parsed)) return output;

  parsed.forEach((entry, outerIndex) => {
    if (Array.isArray(entry)) {
      entry.forEach((block, blockIndex) => {
        output.push({ block, pageIndex: outerIndex, blockIndex });
      });
      return;
    }
    if (entry && typeof entry === 'object' && !('type' in entry)) {
      Object.values(entry).forEach((block, blockIndex) => {
        if (block && typeof block === 'object') output.push({ block, pageIndex: outerIndex, blockIndex });
      });
      return;
    }
    if (entry && typeof entry === 'object') {
      const blockPage = Number(entry.page_idx);
      const pageIndex = Number.isFinite(blockPage) && blockPage >= 0 ? blockPage : outerIndex;
      const blockIndex = pageCounters.get(pageIndex) ?? 0;
      pageCounters.set(pageIndex, blockIndex + 1);
      output.push({ block: entry, pageIndex, blockIndex });
    }
  });

  return output;
}

/**
 * MCP 侧只需要把三种 MinerU JSON 统一成「页 + 块」序列：
 * - content_list / content_list_v2：数组，交给 flattenContentListBlocks；
 * - middle.json：`pdf_info[].para_blocks[]`，块序号按页内顺序，与阅读器的
 *   `page-<n>-block-<m>` 规则一致。
 */
function flattenMineruBlocks(parsed) {
  if (Array.isArray(parsed)) {
    return flattenContentListBlocks(parsed);
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pdf_info)) {
    return [];
  }

  const output = [];
  parsed.pdf_info.forEach((pageInfo, outerIndex) => {
    if (!pageInfo || typeof pageInfo !== 'object') return;
    const rawPage = Number(pageInfo.page_idx);
    const pageIndex = Number.isFinite(rawPage) && rawPage >= 0 ? Math.floor(rawPage) : outerIndex;
    const paraBlocks = Array.isArray(pageInfo.para_blocks) ? pageInfo.para_blocks : [];
    paraBlocks.forEach((block, blockIndex) => {
      if (block && typeof block === 'object') {
        output.push({ block, pageIndex, blockIndex });
      }
    });
  });

  return output;
}

function readMatchingPdfjsRepairPatch(jsonPath) {
  try {
    const stat = fs.statSync(jsonPath);
    if (!stat.isFile()) return null;
    const sourceSignature = `${path.basename(jsonPath)}:${stat.mtimeMs}:${stat.size}`;
    const patchPath = path.join(path.dirname(jsonPath), PDFJS_REPAIR_PATCH_FILENAME);
    const patchStat = fs.statSync(patchPath);
    if (!patchStat.isFile() || patchStat.size > 10 * 1024 * 1024) return null;
    const patch = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
    return patch?.schemaVersion === PDFJS_REPAIR_PATCH_SCHEMA_VERSION
      && patch.sourceSignature === sourceSignature
      ? patch
      : null;
  } catch {
    return null;
  }
}

function applyMatchingPdfjsRepairPatch(jsonPath, parsed) {
  const patch = readMatchingPdfjsRepairPatch(jsonPath);
  if (!patch) return parsed;
  for (const entry of flattenMineruBlocks(parsed)) {
    const blockId = entry.block.blockId || `page-${entry.pageIndex + 1}-block-${entry.blockIndex + 1}`;
    const candidate = { ...entry.block, blockId };
    const patched = applyPdfjsRepairPatchToBlocks([candidate], patch, { pageIndex: entry.pageIndex })[0];
    if (patched !== candidate) entry.block.content = patched.content;
  }
  return parsed;
}

/**
 * 按 paperId + blockId/pageIndex 在 MinerU 缓存中定位块。
 * 与阅读器共用缓存目录构造器；同时接受 content_list_v2 / content_list /
 * middle.json 三种 JSON。
 */
function locateMineruFigureBlock({ cacheRoot, paperId, paperTitle, blockId, pageIndex }) {
  const candidateCaches = [];
  const seenDirectories = new Set();

  for (const item of [
    { workspaceId: `native-library:${paperId}`, itemKey: paperId, title: paperTitle },
    { workspaceId: paperId, itemKey: paperId, title: paperTitle },
  ]) {
    for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, item)) {
      if (seenDirectories.has(cachePaths.directory)) continue;
      seenDirectories.add(cachePaths.directory);
      candidateCaches.push(cachePaths);
    }
  }

  for (const cachePaths of candidateCaches) {
    for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        continue;
      }

      applyMatchingPdfjsRepairPatch(jsonPath, parsed);
      const blocks = flattenMineruBlocks(parsed);
      const match = blocks.find((entry) => {
        const computedId = `page-${entry.pageIndex + 1}-block-${entry.blockIndex + 1}`;
        if (blockId) return computedId === blockId;
        return entry.pageIndex === pageIndex
          && (entry.block.type === 'image' || entry.block.type === 'table');
      });

      if (match) {
        return { located: match, cacheDir: cachePaths.directory };
      }
    }
  }

  return { located: null, cacheDir: '' };
}

function blockCaptionText(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  for (const key of ['image_caption', 'chart_caption', 'table_caption', 'caption']) {
    const value = content[key] ?? block?.[key];
    if (Array.isArray(value)) {
      const text = value
        .map((item) => (typeof item === 'string' ? item : item?.content))
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean)
        .join(' ');
      if (text) return text;
    } else if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function stripHtmlText(value) {
  return String(value || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function blockAssetPath(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  const candidates = [
    content.image_source?.path,
    content.img_path,
    content.image_path,
    content.path,
    block?.image_source?.path,
    block?.img_path,
    block?.image_path,
    block?.path,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/**
 * content_list.json is external MinerU output: its asset reference must stay
 * inside the cache directory that owns the JSON. Reject absolute paths, UNC,
 * drive letters, alternate data streams and `..` traversal before touching the
 * filesystem, then verify the real path so a symlink cannot escape the cache.
 */
function resolveMineruFigureAsset(cacheDir, assetPath) {
  return resolveMineruAssetPathShared(cacheDir, assetPath);
}

function imageMimeType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  return 'image/jpeg';
}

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

// 笔记对外返回的精简形状：避免 contentJson 等大字段撑爆 MCP 响应。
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
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

function resolveDefaultDataDir() {
  if (process.env.PAPERQUAY_DATA_DIR && cleanString(process.env.PAPERQUAY_DATA_DIR)) {
    return path.resolve(cleanString(process.env.PAPERQUAY_DATA_DIR));
  }

  const platform = process.platform;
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

function openReadOnlyDb(databasePath, { allowExtension = false } = {}) {
  if (!fs.existsSync(databasePath)) {
    return null;
  }

  try {
    const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000, allowExtension });

    if (allowExtension) {
      // sqlite-vec 扩展加载是连接级操作，只读连接上同样可以执行 vec0 查询。
      db.enableLoadExtension(true);
      try {
        const loadablePath = typeof sqliteVec.getLoadablePath === 'function'
          ? sqliteVec.getLoadablePath()
          : null;
        if (loadablePath) {
          db.loadExtension(loadablePath);
        } else {
          sqliteVec.load(db);
        }
      } catch (extensionError) {
        // 扩展不可用时退化为普通只读连接，保证关键词检索仍可用。
        console.warn('[PaperQuay MCP] sqlite-vec extension unavailable; vector retrieval disabled.', extensionError.message);
        try {
          db.close();
        } catch {}
        return new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
      } finally {
        db.enableLoadExtension(false);
      }
    }

    return db;
  } catch (error) {
    console.error(`[PaperQuay MCP] Failed to open database at ${databasePath}:`, error.message);
    return null;
  }
}

function getTableColumns(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

function boundedInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function blockHeadingLevel(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  const candidates = [content.text_level, content.level, block?.text_level, block?.level];
  for (const candidate of candidates) {
    const level = Number(candidate);
    if (Number.isFinite(level) && level > 0) return Math.min(Math.round(level), 6);
  }
  return null;
}

function blockHeadingText(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  // content_list_v2 的标题放在 content.title_content[]，元素可能是字符串或 {content}。
  if (Array.isArray(content.title_content)) {
    const joined = content.title_content
      .map((item) => (typeof item === 'string' ? item : item?.content))
      .filter((item) => typeof item === 'string' && item.trim())
      .join(' ')
      .trim();
    if (joined) return joined;
  }
  for (const candidate of [content.text, content.title, block?.text, block?.title]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/**
 * 从 MinerU 缓存提取章节标题（content_list / content_list_v2 / middle.json）。
 * 返回第一个命中标题的缓存，避免同一篇文档多份缓存重复输出。
 */
function collectMineruOutline({ cacheRoot, dataDir, paperId, paperTitle, maxDepth }) {
  const candidateCaches = [];
  const seenDirectories = new Set();

  for (const item of [
    { workspaceId: `native-library:${paperId}`, itemKey: paperId, title: paperTitle },
    { workspaceId: paperId, itemKey: paperId, title: paperTitle },
  ]) {
    for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, item)) {
      if (seenDirectories.has(cachePaths.directory)) continue;
      seenDirectories.add(cachePaths.directory);
      candidateCaches.push(cachePaths);
    }
  }

  for (const cachePaths of candidateCaches) {
    for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        continue;
      }

      applyMatchingPdfjsRepairPatch(jsonPath, parsed);
      let edits = {};
      try {
        const editPath = parseEditFilePath({ dataDir }, jsonPath);
        const editFile = JSON.parse(fs.readFileSync(editPath, 'utf8'));
        edits = sanitizeParseEdits(editFile.blocks).blocks;
      } catch {}

      const sections = [];
      const pushHeading = (block, pageIndex, blockIndex, nested) => {
        if (!block || typeof block !== 'object') return;
        const level = blockHeadingLevel(block);
        // content_list_v2 用 type=title；content_list v1 用 type=text + text_level。
        const isHeading = block.type === 'title' || (block.type === 'text' && level !== null);
        if (!isHeading) return;
        const blockId = `page-${pageIndex + 1}-block-${blockIndex + 1}`;
        let edit = edits[blockId];
        const repairedHeadingText = blockHeadingText(block);
        const originalBlock = {
          ...block,
          content: getUnpatchedMineruBlockContent(block.content),
        };
        const rawHeadingText = blockHeadingText(originalBlock);
        if (edit && /^[0-9a-f]{16}$/i.test(edit.hash)) {
          const candidates = [rawHeadingText, sanitizeHeadingTextLite(rawHeadingText)];
          const spans = originalBlock.content?.title_content;
          if (Array.isArray(spans)) {
            const inlineSpans = spans.map((item) => typeof item === 'string'
              ? item : item?.type === 'equation_inline' ? `$${item.content}$` : item?.content)
              .filter((item) => typeof item === 'string');
            for (const separator of ['', ' ']) {
              const blockHeadingTextWithInlineMath = inlineSpans.join(separator).trim();
              candidates.push(blockHeadingTextWithInlineMath, sanitizeHeadingTextLite(blockHeadingTextWithInlineMath));
            }
          }
          if (!candidates.some((text) => computeBlockFingerprintFromParts(block.type, text, '') === edit.hash.toLowerCase())) {
            edit = undefined;
          }
        }
        if (edit?.deleted) return;
        const override = typeof edit?.text === 'string' ? edit.text.trim() : '';
        const title = override
          ? override.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim()
          : sanitizeHeadingTextLite(repairedHeadingText);
        if (!title) return;
        const effectiveLevel = level ?? 1;
        if (effectiveLevel > maxDepth) return;
        sections.push({
          level: effectiveLevel,
          title: title.slice(0, 300),
          pageIndex,
          pageNumber: pageIndex !== null && pageIndex !== undefined ? pageIndex + 1 : null,
          blockId,
          ...(nested ? { nested: true } : {}),
        });
      };

      if (Array.isArray(parsed)) {
        const pageCounters = new Map();
        parsed.forEach((entry, outerIndex) => {
          if (Array.isArray(entry)) {
            entry.forEach((block, blockIndex) => pushHeading(block, outerIndex, blockIndex, false));
            return;
          }
          if (!entry || typeof entry !== 'object') return;
          const rawPage = Number(entry.page_idx);
          const pageIndex = Number.isFinite(rawPage) && rawPage >= 0 ? Math.floor(rawPage) : outerIndex;
          // content_list_v2 的顶层元素是「页对象」：{0: block, 1: block, ...}。
          if (!('type' in entry)) {
            Object.values(entry).forEach((block, blockIndex) => {
              if (Array.isArray(block)) block.forEach((item, index) => pushHeading(item, pageIndex, index, false));
              else pushHeading(block, pageIndex, blockIndex, false);
            });
            return;
          }
          const blockIndex = pageCounters.get(pageIndex) ?? 0;
          pageCounters.set(pageIndex, blockIndex + 1);
          pushHeading(entry, pageIndex, blockIndex, false);
        });
      } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.pdf_info)) {
        parsed.pdf_info.forEach((pageInfo, outerIndex) => {
          if (!pageInfo || typeof pageInfo !== 'object') return;
          const rawPage = Number(pageInfo.page_idx);
          const pageIndex = Number.isFinite(rawPage) && rawPage >= 0 ? Math.floor(rawPage) : outerIndex;
          const paraBlocks = Array.isArray(pageInfo.para_blocks) ? pageInfo.para_blocks : [];
          paraBlocks.forEach((block, blockIndex) => {
            pushHeading(block, pageIndex, blockIndex, false);
            const nestedBlocks = Array.isArray(block?.blocks) ? block.blocks : [];
            nestedBlocks.forEach((nested) => pushHeading(nested, pageIndex, blockIndex, true));
          });
        });
      }

      if (sections.length > 0) {
        // 封面与正文首页常出现同名大标题，去掉相邻重复项，保留首次出现。
        const deduped = [];
        for (const section of sections) {
          const previous = deduped[deduped.length - 1];
          if (previous && previous.title === section.title && previous.level === section.level) continue;
          deduped.push(section);
        }
        return { sections: deduped, cacheDir: cachePaths.directory, sourceFile: path.basename(jsonPath) };
      }
    }
  }

  return { sections: [], cacheDir: '', sourceFile: '' };
}

// ---- 向量混合检索（与桌面端 ragStore.cjs 的混合检索逻辑对齐） ----

// ---- 写工具运行护栏 ----
// 桌面应用将文献库缓存在内存中，且 store.save() 是全量重写：应用运行时的任何保存
// 都会静默覆盖 MCP 写入。写工具默认在检测到应用运行时显式拒绝。

// 返回 true（在运行）/ false（未运行）/ null（无法检测）。
// 注意：仅覆盖已安装的桌面应用（PaperQuay.exe / PaperQuay）；开发模式（electron .）无法可靠识别。
// ELECTRON_RUN_AS_NODE=1 以 PaperQuay.exe 启动的 MCP 服务进程映像名同为 PaperQuay.exe，
// 必须排除自身 PID，并按命令行剔除其他 MCP 进程，否则桌面端关闭后写工具会把自己
// 误判为桌面端而恒被拒绝（桌面端运行状态由 desktopRunMarker 主路径覆盖，本函数是回退）。
// deps 仅用于测试注入：execFileSync / selfPid / platform。
function detectDesktopAppRunning(deps = {}) {
  const exec = typeof deps.execFileSync === 'function' ? deps.execFileSync : execFileSync;
  const selfPid = String(deps.selfPid ?? process.pid);
  const platform = deps.platform ?? process.platform;
  try {
    if (platform === 'win32') {
      const output = exec('tasklist', ['/FI', 'IMAGENAME eq PaperQuay.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8' });
      const otherPids = output
        .split(/\r?\n/)
        .map((line) => /^"PaperQuay\.exe","(\d+)"/i.exec(line.trim())?.[1])
        .filter((pid) => pid && pid !== selfPid);
      if (otherPids.length === 0) return false;

      // 其余 PaperQuay.exe 可能是 ELECTRON_RUN_AS_NODE 模式的其他 MCP 服务进程：
      // 命令行含 paperquay-mcp 入口的不视为桌面端；CommandLine 读不到（跨用户/提权）
      // 时按桌面端处理，保持保守拒绝方向。
      const script = "Get-CimInstance Win32_Process -Filter \"Name='PaperQuay.exe'\""
        + " | Where-Object { $_.CommandLine -notmatch 'paperquay-mcp' }"
        + ' | Select-Object -ExpandProperty ProcessId';
      const desktopPids = exec(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8' },
      );
      return desktopPids
        .split(/\r?\n/)
        .map((line) => line.trim())
        .some((pid) => pid && pid !== selfPid);
    }
    const output = exec('pgrep', ['-x', 'PaperQuay'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return output.split(/\s+/).some((pid) => pid && pid !== selfPid);
  } catch (error) {
    // pgrep 无匹配时退出码为 1，视为未运行；其它错误（命令缺失等）视为无法检测。
    if (error && typeof error === 'object' && error.status === 1) return false;
    return null;
  }
}

class PaperQuayKnowledgeService {
  constructor(options = {}) {
    this.appPaths = resolveAppPaths(options.dataDir);
    // 测试可注入 embedFn(queryText, embeddingConfig) => Promise<number[]>，默认走 OpenAI 兼容接口。
    this.embedFn = typeof options.embedFn === 'function'
      ? options.embedFn
      : async (text, embedding) => (await embedTexts([text], embedding))[0];
    // 测试可注入 isAppRunning() => true/false/null。运行标记是 advisory
    // state，不是互斥锁；损坏或不可读取时保守地返回 null。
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
      : createLibraryStore;
    // 懒创建的进程级 library store：跨 MCP 调用复用，服务关闭时释放。
    this.libraryStore = null;
    // Zotero 读取可在测试中注入，默认走本机 Zotero SQLite 只读快照。
    this.zotero = {
      detectLocalZoteroDataDir,
      listLocalCollections,
      listLocalCollectionItems,
      listLocalLibraryItems,
      getLocalItemsByKeys,
      searchLocalLibraryItems,
      ...(options.zotero && typeof options.zotero === 'object' ? options.zotero : {}),
    };
  }

  getLibraryDb() {
    return openReadOnlyDb(this.appPaths.libraryDatabasePath);
  }

  /**
   * 懒创建并复用同一个 library store。此前每个工具调用都 createLibraryStore()，
   * 既重复打开/迁移数据库，也有路径忘记 close() 泄漏句柄。
   * MCP 宿主进程退出时应调用 close()/dispose()。
   */
  getLibraryStore() {
    if (!this.libraryStore) {
      this.libraryStore = this.libraryStoreFactory(this.appPaths);
    }
    return this.libraryStore;
  }

  close() {
    if (this.libraryStore) {
      try {
        this.libraryStore.close();
      } catch {
        // 关闭幂等：已关闭/半初始化的 store 不阻塞退出。
      }
      this.libraryStore = null;
    }
  }

  dispose() {
    this.close();
  }

  getRagDb({ withVec = false } = {}) {
    return openReadOnlyDb(this.appPaths.ragDatabasePath, { allowExtension: withVec });
  }

  getNotesDb() {
    return openReadOnlyDb(this.appPaths.notesDatabasePath);
  }

  /** 笔记写入目标校验：只读查询文库，库缺失即视为 paper 不存在。 */
  paperExists(paperId) {
    const db = this.getLibraryDb();
    if (!db) return false;
    try {
      return Boolean(db.prepare('SELECT 1 FROM papers WHERE id = ?').get(cleanString(paperId)));
    } catch {
      // 旧库/半初始化库没有 papers 表时同样视为目标不存在。
      return false;
    } finally {
      db.close();
    }
  }

  getExcludedPaperIds() {
    const db = this.getLibraryDb();
    if (!db) return new Set();
    try {
      if (!getTableColumns(db, 'papers').has('rag_enabled')) return new Set();
      const excluded = new Set();
      for (const row of db.prepare('SELECT id FROM papers WHERE rag_enabled = 0').all()) {
        const rawId = cleanString(row.id);
        if (!rawId) continue;
        excluded.add(rawId);
        if (rawId.startsWith('native-library:')) {
          const stripped = rawId.slice('native-library:'.length).trim();
          if (stripped) excluded.add(stripped);
        } else {
          excluded.add(`native-library:${rawId}`);
        }
      }
      return excluded;
    } finally {
      db.close();
    }
  }

  searchPapers({
    query = '',
    tag = '',
    categoryId = '',
    limit = 10,
    offset = 0,
    author = '',
    yearFrom = null,
    yearTo = null,
    ragEnabled = null,
    sort = '',
  } = {}) {
    const db = this.getLibraryDb();
    if (!db) {
      return {
        papers: [],
        total: 0,
        message: `Library database not found at: ${this.appPaths.libraryDatabasePath}`,
      };
    }

    try {
      const cleanQuery = cleanString(query).toLowerCase();
      const cleanTag = cleanString(tag).toLowerCase();
      const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
      const paperCols = getTableColumns(db, 'papers');

      const conditions = [];
      const params = [];

      if (cleanTag) {
        conditions.push(`p.id IN (SELECT paper_id FROM tags WHERE lower(name) = ?)`);
        params.push(cleanTag);
      }

      // 按分类过滤，语义与 libraryStore.cjs 的 paperMatches 对齐：
      // 非系统分类包含全部后代分类；recent/uncategorized/favorites 由系统维护。
      const cleanCategoryId = cleanString(categoryId);
      if (cleanCategoryId) {
        const categoryRow = db.prepare(
          `SELECT id, is_system AS isSystem, system_key AS systemKey FROM categories WHERE id = ?`,
        ).get(cleanCategoryId);
        if (!categoryRow) throw new Error(`Category does not exist: ${cleanCategoryId}`);

        if (categoryRow.systemKey === 'favorites') {
          conditions.push(`p.is_favorite = 1`);
        } else if (categoryRow.systemKey === 'uncategorized') {
          conditions.push(`p.id NOT IN (SELECT paper_id FROM paper_categories)`);
        } else if (categoryRow.systemKey === 'recent') {
          conditions.push(`p.id IN (SELECT id FROM papers ORDER BY imported_at DESC, title LIMIT 30)`);
        } else if (!categoryRow.systemKey) {
          const allowed = new Set([cleanCategoryId]);
          const allCategories = db.prepare(`SELECT id, parent_id AS parentId FROM categories`).all();
          let changed = true;
          while (changed) {
            changed = false;
            for (const row of allCategories) {
              if (row.parentId && allowed.has(row.parentId) && !allowed.has(row.id)) {
                allowed.add(row.id);
                changed = true;
              }
            }
          }
          const placeholders = [...allowed].map(() => '?').join(', ');
          conditions.push(`p.id IN (SELECT paper_id FROM paper_categories WHERE category_id IN (${placeholders}))`);
          params.push(...allowed);
        }
        // system-all：不加过滤
      }

      const titleZhMatch = paperCols.has('title_zh') ? "OR lower(COALESCE(p.title_zh, '')) LIKE ?" : '';

      const cleanAuthor = cleanString(author).toLowerCase();
      if (cleanAuthor) {
        conditions.push(`p.id IN (SELECT paper_id FROM authors WHERE lower(name) LIKE ?)`);
        params.push(`%${cleanAuthor}%`);
      }

      const parsedYearFrom = Number(yearFrom);
      if (Number.isFinite(parsedYearFrom) && parsedYearFrom > 0) {
        conditions.push(`CAST(p.year AS INTEGER) >= ?`);
        params.push(Math.floor(parsedYearFrom));
      }
      const parsedYearTo = Number(yearTo);
      if (Number.isFinite(parsedYearTo) && parsedYearTo > 0) {
        conditions.push(`CAST(p.year AS INTEGER) <= ?`);
        params.push(Math.floor(parsedYearTo));
      }

      if (ragEnabled === true || ragEnabled === false) {
        if (paperCols.has('rag_enabled')) {
          conditions.push(ragEnabled ? 'p.rag_enabled != 0' : 'p.rag_enabled = 0');
        } else if (ragEnabled === false) {
          // 旧库没有 rag_enabled 列时，全部文献默认参与索引。
          conditions.push('1 = 0');
        }
      }

      if (cleanQuery) {
        conditions.push(`(
          lower(p.title) LIKE ?
          ${titleZhMatch}
          OR lower(COALESCE(p.publication, '')) LIKE ?
          OR lower(COALESCE(p.doi, '')) LIKE ?
          OR lower(COALESCE(p.abstract_text, '')) LIKE ?
          OR p.id IN (SELECT paper_id FROM authors WHERE lower(name) LIKE ?)
          OR p.id IN (SELECT paper_id FROM paper_keywords WHERE lower(keyword) LIKE ?)
          OR p.id IN (SELECT paper_id FROM tags WHERE lower(name) LIKE ?)
        )`);
        const pattern = `%${cleanQuery}%`;
        params.push(pattern);
        if (paperCols.has('title_zh')) params.push(pattern);
        params.push(pattern, pattern, pattern, pattern, pattern, pattern);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      // 分页前先数总匹配数，count 复用过滤参数（不含 limit/offset）。
      const matchCount = conditions.length > 0
        ? Number(db.prepare(`SELECT COUNT(*) AS n FROM papers p ${whereClause}`).get(...params)?.n) || 0
        : Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n) || 0;
      const safeOffset = boundedInt(offset, 0, 0, 100000);
      const orderBy = sort === 'recent'
        ? `${paperCols.has('imported_at') ? 'p.imported_at' : 'p.updated_at'} DESC, p.title`
        : sort === 'year'
          ? 'CAST(p.year AS INTEGER) DESC, p.title'
          : sort === 'title'
            ? 'lower(p.title)'
            : 'p.sort_order, p.updated_at DESC';
      const titleZhSelect = paperCols.has('title_zh') ? 'p.title_zh AS titleZh,' : 'NULL AS titleZh,';
      const itemTypeSelect = paperCols.has('item_type') ? 'p.item_type AS itemType,' : "'journalArticle' AS itemType,";
      const ragEnabledSelect = paperCols.has('rag_enabled') ? 'p.rag_enabled AS ragEnabled,' : '1 AS ragEnabled,';

      const sql = `
        SELECT
          p.id,
          p.title,
          ${titleZhSelect}
          p.year,
          p.publication,
          p.doi,
          p.url,
          ${paperCols.has('language') ? 'p.language AS language,' : 'NULL AS language,'}
          ${paperCols.has('citation_key') ? 'p.citation_key AS citationKey,' : 'NULL AS citationKey,'}
          ${itemTypeSelect}
          ${ragEnabledSelect}
          p.is_favorite AS isFavorite,
          p.updated_at AS updatedAt
        FROM papers p
        ${whereClause}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `;

      params.push(safeLimit, safeOffset);
      const rows = db.prepare(sql).all(...params);

      const paperIds = rows.map((r) => r.id);
      let authorsByPaper = new Map();
      let tagsByPaper = new Map();

      if (paperIds.length > 0) {
        const placeholders = paperIds.map(() => '?').join(', ');
        const authorRows = db.prepare(`
          SELECT paper_id, name FROM authors WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
        `).all(...paperIds);
        for (const row of authorRows) {
          if (!authorsByPaper.has(row.paper_id)) authorsByPaper.set(row.paper_id, []);
          authorsByPaper.get(row.paper_id).push(row.name);
        }

        const tagRows = db.prepare(`
          SELECT paper_id, name FROM tags WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
        `).all(...paperIds);
        for (const row of tagRows) {
          if (!tagsByPaper.has(row.paper_id)) tagsByPaper.set(row.paper_id, []);
          tagsByPaper.get(row.paper_id).push(row.name);
        }
      }

      const papers = rows.map((row) => ({
        id: row.id,
        title: row.title,
        titleZh: row.titleZh || null,
        authors: authorsByPaper.get(row.id) || [],
        year: row.year || null,
        publication: row.publication || null,
        doi: row.doi || null,
        url: row.url || null,
        language: row.language || null,
        citationKey: row.citationKey || null,
        itemType: row.itemType || 'journalArticle',
        tags: tagsByPaper.get(row.id) || [],
        isFavorite: Boolean(row.isFavorite),
        ragEnabled: row.ragEnabled !== 0 && row.ragEnabled !== false,
        updatedAt: Number(row.updatedAt) || 0,
      }));

      return {
        papers,
        total: papers.length,
        matchedTotal: matchCount,
        offset: safeOffset,
        hasMore: safeOffset + papers.length < matchCount,
      };
    } finally {
      db.close();
    }
  }

  /** 文库家底：文献、分类、附件、索引与笔记的汇总统计。 */
  getLibraryOverview({ includeTags = false, recentLimit = 5, topCategories = 10 } = {}) {
    const db = this.getLibraryDb();
    if (!db) {
      return {
        available: false,
        message: `Library database not found at: ${this.appPaths.libraryDatabasePath}`,
      };
    }

    try {
      const paperCols = getTableColumns(db, 'papers');
      if (paperCols.size === 0) {
        return { available: false, message: 'The library database has no papers table yet.' };
      }
      const safeRecent = boundedInt(recentLimit, 5, 1, 20);
      const safeCategories = boundedInt(topCategories, 10, 1, 50);

      const totalPapers = Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n) || 0;
      const ragDisabled = paperCols.has('rag_enabled')
        ? Number(db.prepare('SELECT COUNT(*) AS n FROM papers WHERE rag_enabled = 0').get()?.n) || 0
        : 0;
      const favorites = paperCols.has('is_favorite')
        ? Number(db.prepare('SELECT COUNT(*) AS n FROM papers WHERE is_favorite = 1').get()?.n) || 0
        : 0;

      let pdfCount = 0;
      let translatedPdfCount = 0;
      let missingAttachmentCount = 0;
      if (getTableColumns(db, 'attachments').size > 0) {
        pdfCount = Number(db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE kind = 'pdf'").get()?.n) || 0;
        translatedPdfCount = Number(db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE kind = 'translated-pdf'").get()?.n) || 0;
        missingAttachmentCount = Number(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE missing = 1').get()?.n) || 0;
      }

      const uncategorized = Number(db.prepare(`
        SELECT COUNT(*) AS n FROM papers p
        WHERE NOT EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id)
      `).get()?.n) || 0;

      const categories = getTableColumns(db, 'categories').size > 0
        ? db.prepare(`
            SELECT c.id, c.name, ${getTableColumns(db, 'categories').has('parent_id') ? 'c.parent_id' : 'NULL'} AS parentId,
              COUNT(pc.paper_id) AS count
            FROM categories c
            LEFT JOIN paper_categories pc ON pc.category_id = c.id
            GROUP BY c.id
            ORDER BY count DESC, c.name
            LIMIT ?
          `).all(safeCategories).map((row) => ({
            id: row.id,
            name: row.name,
            parentId: row.parentId || null,
            count: Number(row.count) || 0,
          }))
        : [];

      const recentPapers = db.prepare(`
        SELECT id, title, year, publication, ${paperCols.has('imported_at') ? 'imported_at' : 'updated_at'} AS importedAt
        FROM papers
        ORDER BY ${paperCols.has('imported_at') ? 'imported_at' : 'updated_at'} DESC
        LIMIT ?
      `).all(safeRecent).map((row) => ({
        paperId: row.id,
        title: row.title,
        year: row.year || null,
        publication: row.publication || null,
        importedAt: Number(row.importedAt) || 0,
      }));

      const tags = includeTags && getTableColumns(db, 'tags').size > 0
        ? db.prepare(`
            SELECT name, COUNT(*) AS count FROM tags
            GROUP BY lower(name)
            ORDER BY count DESC, name
            LIMIT 20
          `).all().map((row) => ({ name: row.name, count: Number(row.count) || 0 }))
        : undefined;

      return {
        available: true,
        library: {
          totalPapers,
          favorites,
          uncategorized,
          pdfCount,
          translatedPdfCount,
          missingAttachmentCount,
          ragDisabledPapers: ragDisabled,
        },
        categories,
        recentPapers,
        ...(tags ? { tags } : {}),
        ...this.getKnowledgeBaseStats(),
        ...this.getNotesStats(),
      };
    } finally {
      db.close();
    }
  }

  getKnowledgeBaseStats() {
    const ragDb = this.getRagDb();
    if (!ragDb) return { knowledgeBase: { available: false } };
    try {
      const indexCols = getTableColumns(ragDb, 'rag_indexes');
      if (indexCols.size === 0) return { knowledgeBase: { available: false } };
      const statusSelect = indexCols.has('status') ? 'status' : "'ready'";
      const ready = Number(ragDb.prepare(`
        SELECT COUNT(DISTINCT document_key) AS n FROM rag_indexes WHERE ${statusSelect} = 'ready' AND source_type != 'note'
      `).get()?.n) || 0;
      const failed = indexCols.has('status')
        ? Number(ragDb.prepare("SELECT COUNT(DISTINCT document_key) AS n FROM rag_indexes WHERE status = 'failed' AND source_type != 'note'").get()?.n) || 0
        : 0;
      const pending = indexCols.has('status')
        ? Number(ragDb.prepare("SELECT COUNT(DISTINCT document_key) AS n FROM rag_indexes WHERE status = 'pending' AND source_type != 'note'").get()?.n) || 0
        : 0;
      const chunks = getTableColumns(ragDb, 'rag_chunks').size > 0
        ? Number(ragDb.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE source_type != 'note'").get()?.n) || 0
        : 0;
      return { knowledgeBase: { available: true, readyIndexes: ready, failedIndexes: failed, pendingIndexes: pending, chunks } };
    } finally {
      ragDb.close();
    }
  }

  getNotesStats({ paperId = '' } = {}) {
    const notesDb = this.getNotesDb();
    if (!notesDb) return { notes: { available: false } };
    try {
      if (getTableColumns(notesDb, 'notes').size === 0) return { notes: { available: false } };
      const predicate = paperId ? buildPaperNotesPredicate(notesDb, paperId) : null;
      const rows = notesDb.prepare(`SELECT type, COUNT(*) AS n FROM notes WHERE deleted_at IS NULL ${predicate ? `AND ${predicate.sql}` : ''} GROUP BY type`).all(...(predicate?.params || []));
      const byType = {};
      let total = 0;
      for (const row of rows) {
        byType[row.type] = Number(row.n) || 0;
        total += Number(row.n) || 0;
      }
      if (paperId) {
        const direct = buildPaperNotesPredicate(notesDb, paperId, { paperIdOnly: true });
        const directCount = Number(notesDb.prepare(`SELECT COUNT(*) AS n FROM notes WHERE deleted_at IS NULL AND ${direct.sql}`).get(...direct.params).n);
        // Linked notes are those in the union that were not already counted as direct notes.
        return { notes: { available: true, scope: 'paper', paperId, total, byType, directCount, linkedCount: total - directCount } };
      }
      const health = checkNotesFtsHealth(notesDb);
      return { notes: { available: true, total, byType, ...(health.stale ? { ftsIndexed: health.ftsCount, ftsStale: true } : {}) } };
    } finally {
      notesDb.close();
    }
  }

  /**
   * 章节大纲：优先 MinerU 标题块，缺省时回退到 RAG 的 section_path 聚合。
   * 返回的 blockId 与 read_paper_figure 使用同一规则。
   */
  getPaperOutline({ paperId = '', maxDepth = 3 } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');
    const details = this.getPaperDetails({ paperId: id });
    if (!details) throw new Error(`Paper does not exist: ${id}`);
    const depth = boundedInt(maxDepth, 3, 1, 6);

    const mineru = collectMineruOutline({
      cacheRoot: this.resolveMineruCacheDir(),
      dataDir: this.appPaths.dataDir,
      paperId: id,
      paperTitle: details.title,
      maxDepth: depth,
    });

    if (mineru.sections.length > 0) {
      return {
        paperId: id,
        paperTitle: details.title,
        source: 'mineru',
        sourceFile: mineru.sourceFile,
        sections: mineru.sections,
        total: mineru.sections.length,
      };
    }

    const ragDb = this.getRagDb();
    if (ragDb) {
      try {
        if (getTableColumns(ragDb, 'rag_chunks').has('section_path')) {
          const rows = ragDb.prepare(`
            SELECT section_path AS sectionPath,
              MIN(page_index) AS pageIndex,
              MIN(chunk_index) AS firstChunk,
              COUNT(*) AS chunkCount
            FROM rag_chunks
            WHERE document_key = ? AND source_type != 'note'
              AND section_path IS NOT NULL AND length(trim(section_path)) > 0
            GROUP BY section_path
            ORDER BY firstChunk
            LIMIT 300
          `).all(id);
          const sections = rows.map((row, index) => {
            const pathValue = String(row.sectionPath || '');
            const parts = pathValue.split('>').map((part) => part.trim()).filter(Boolean);
            return {
              index,
              level: Math.max(1, parts.length),
              title: parts[parts.length - 1] || pathValue,
              sectionPath: pathValue,
              pageIndex: row.pageIndex == null ? null : Number(row.pageIndex),
              pageNumber: row.pageIndex == null ? null : Number(row.pageIndex) + 1,
              chunkCount: Number(row.chunkCount) || 0,
            };
          }).filter((section) => section.level <= depth);
          if (sections.length > 0) {
            return {
              paperId: id,
              paperTitle: details.title,
              source: 'rag',
              sections,
              total: sections.length,
              note: 'No MinerU heading blocks were found; sections are aggregated from indexed chunk section paths.',
            };
          }
        }
      } finally {
        ragDb.close();
      }
    }

    return {
      paperId: id,
      paperTitle: details.title,
      source: 'none',
      sections: [],
      total: 0,
      message: 'No parsed headings were found. Parse the PDF in PaperQuay first, or read content page by page with read_paper_content.',
    };
  }

  /** 某篇文献的参考文献列表（paper_references），可标记哪些已在文库内。 */
  listPaperReferences({ paperId = '', limit = 50, offset = 0, resolveInLibrary = true } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');
    const safeLimit = boundedInt(limit, 50, 1, 200);
    const safeOffset = boundedInt(offset, 0, 0, 100000);
    const db = this.getLibraryDb();
    if (!db) throw new Error(`Library database not found at: ${this.appPaths.libraryDatabasePath}`);

    try {
      if (getTableColumns(db, 'paper_references').size === 0) {
        return { paperId: id, references: [], total: 0, message: 'This library has no paper_references table.' };
      }
      const total = Number(db.prepare('SELECT COUNT(*) AS n FROM paper_references WHERE paper_id = ?').get(id)?.n) || 0;
      const rows = db.prepare(`
        SELECT seq, doi, title, authors, year, journal, volume, issue, pages, unstructured, fetched_at AS fetchedAt
        FROM paper_references
        WHERE paper_id = ?
        ORDER BY seq
        LIMIT ? OFFSET ?
      `).all(id, safeLimit, safeOffset);

      let libraryMatches = new Map();
      if (resolveInLibrary && rows.length > 0) {
        const dois = [...new Set(rows.map((row) => cleanString(row.doi).toLowerCase()).filter(Boolean))];
        const titles = [...new Set(rows.map((row) => cleanString(row.title).toLowerCase()).filter(Boolean))];
        if (dois.length > 0 || titles.length > 0) {
          const conditions = [];
          const params = [];
          if (dois.length > 0) {
            conditions.push(`lower(COALESCE(doi, '')) IN (${dois.map(() => '?').join(', ')})`);
            params.push(...dois);
          }
          if (titles.length > 0) {
            conditions.push(`lower(COALESCE(title, '')) IN (${titles.map(() => '?').join(', ')})`);
            params.push(...titles);
          }
          const matches = db.prepare(`
            SELECT id, lower(COALESCE(doi, '')) AS doi, lower(COALESCE(title, '')) AS title
            FROM papers WHERE ${conditions.join(' OR ')}
          `).all(...params);
          for (const match of matches) {
            if (match.doi) libraryMatches.set(`doi:${match.doi}`, match.id);
            if (match.title) libraryMatches.set(`title:${match.title}`, match.id);
          }
        }
      }

      const references = rows.map((row) => {
        const doi = cleanString(row.doi).toLowerCase();
        const title = cleanString(row.title).toLowerCase();
        const matchedPaperId = (doi && libraryMatches.get(`doi:${doi}`))
          || (title && libraryMatches.get(`title:${title}`))
          || null;
        return {
          seq: Number(row.seq) || 0,
          doi: row.doi || null,
          title: row.title || null,
          authors: row.authors || null,
          year: row.year || null,
          journal: row.journal || null,
          volume: row.volume || null,
          issue: row.issue || null,
          pages: row.pages || null,
          unstructured: row.unstructured || null,
          fetchedAt: Number(row.fetchedAt) || 0,
          ...(resolveInLibrary ? { inLibrary: Boolean(matchedPaperId), paperId: matchedPaperId } : {}),
        };
      });

      return {
        paperId: id,
        references,
        total,
        offset: safeOffset,
        ...(safeOffset + references.length < total ? { nextOffset: safeOffset + references.length } : {}),
      };
    } finally {
      db.close();
    }
  }

  /** Read-only local knowledge-graph neighborhood for one paper (citations, semantic kNN, custom relations, co-authors, linked notes). */
  getPaperGraphNeighbors({
    paperId = '',
    includeCitations = true,
    includeSemantic = true,
    includeCustomRelations = true,
    includeCoAuthors = true,
    includeNotes = true,
    semanticNeighbors = 8,
    minCenteredCosine = 0.15,
    bridge = true,
    limit = 20,
  } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');
    const safeLimit = boundedInt(limit, 20, 1, 50);
    const safeK = boundedInt(semanticNeighbors, 8, 1, 20);
    const parsedMinCosine = Number(minCenteredCosine);
    const safeMinCosine = Number.isFinite(parsedMinCosine)
      ? Math.max(0, Math.min(0.95, parsedMinCosine))
      : 0.15;

    const db = this.getLibraryDb();
    if (!db) throw new Error(`Library database not found at: ${this.appPaths.libraryDatabasePath}`);

    const warnings = [];
    let targetPaperSummary = null;
    const cites = [];
    const citedBy = [];
    const semantic = [];
    const customRelations = [];
    const coAuthors = [];
    const linkedNotes = [];
    let embeddingModelKey = null;

    const paperById = new Map();
    const resolvePaperId = (docKey) => {
      const raw = cleanString(docKey);
      if (!raw) return '';
      if (paperById.has(raw)) return raw;
      if (raw.startsWith('native-library:')) {
        const stripped = raw.slice('native-library:'.length).trim();
        if (paperById.has(stripped)) return stripped;
      }
      if (raw.startsWith('paper:')) {
        const stripped = raw.slice('paper:'.length).trim();
        if (paperById.has(stripped)) return stripped;
      }
      return raw;
    };
    const summarizePaper = (paper) => ({
      paperId: paper.id,
      title: paper.title || paper.id,
      year: paper.year ?? null,
      doi: paper.doi || null,
      authors: Array.isArray(paper.authors) ? paper.authors : [],
      publication: paper.publication || null,
    });

    try {
      const paperCols = getTableColumns(db, 'papers');
      const paperRows = db.prepare(`
        SELECT
          id,
          title,
          ${paperCols.has('doi') ? 'doi' : 'NULL AS doi'},
          ${paperCols.has('year') ? 'year' : 'NULL AS year'},
          ${paperCols.has('publication') ? 'publication' : 'NULL AS publication'},
          ${paperCols.has('rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled'}
        FROM papers
      `).all();

      const authorsByPaper = new Map();
      if (getTableColumns(db, 'authors').size > 0) {
        const authorRows = db.prepare(`
          SELECT paper_id AS paperId, name
          FROM authors
          ORDER BY paper_id, sort_order
        `).all();
        for (const row of authorRows) {
          const name = cleanString(row.name);
          if (!name) continue;
          const list = authorsByPaper.get(row.paperId) ?? [];
          list.push(name);
          authorsByPaper.set(row.paperId, list);
        }
      }

      const papersList = paperRows.map((row) => ({
        id: row.id,
        title: row.title || row.id,
        doi: cleanString(row.doi) || null,
        year: row.year ?? null,
        publication: cleanString(row.publication) || null,
        ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Number(row.ragEnabled) !== 0,
        authors: authorsByPaper.get(row.id) ?? [],
      }));
      for (const paper of papersList) {
        paperById.set(paper.id, paper);
      }

      const targetPaper = paperById.get(id);
      if (!targetPaper) {
        throw new Error(`Paper not found: ${id}`);
      }
      targetPaperSummary = {
        ...summarizePaper(targetPaper),
        ragEnabled: targetPaper.ragEnabled,
      };

      if (includeCitations && getTableColumns(db, 'paper_references').size > 0) {
        const refRows = db.prepare(`
          SELECT paper_id AS paperId, seq, doi, title, authors, year
          FROM paper_references
          ORDER BY paper_id, seq
        `).all();
        const refsByPaper = new Map();
        for (const row of refRows) {
          const list = refsByPaper.get(row.paperId) ?? [];
          list.push({
            doi: row.doi || null,
            title: row.title || null,
            authors: row.authors || null,
            year: row.year || null,
            seq: row.seq ?? null,
          });
          refsByPaper.set(row.paperId, list);
        }

        const refIndex = buildLocalPaperReferenceIndex(papersList);
        const citesSeen = new Set();
        const targetCandidates = extractPaperReferenceCandidates({
          references: refsByPaper.get(targetPaper.id) ?? [],
        });
        for (const candidate of targetCandidates) {
          const matched = findReferencedPaper(candidate, targetPaper, refIndex);
          if (!matched || matched.id === targetPaper.id || citesSeen.has(matched.id)) continue;
          citesSeen.add(matched.id);
          cites.push({
            ...summarizePaper(matched),
            matchedByDoi: Boolean(candidate.doi),
          });
          if (cites.length >= safeLimit) break;
        }

        const citedBySeen = new Set();
        for (const sourcePaper of papersList) {
          if (sourcePaper.id === targetPaper.id) continue;
          const candidates = extractPaperReferenceCandidates({
            references: refsByPaper.get(sourcePaper.id) ?? [],
          });
          for (const candidate of candidates) {
            const matched = findReferencedPaper(candidate, sourcePaper, refIndex);
            if (!matched || matched.id !== targetPaper.id || citedBySeen.has(sourcePaper.id)) continue;
            citedBySeen.add(sourcePaper.id);
            citedBy.push({
              ...summarizePaper(sourcePaper),
              matchedByDoi: Boolean(candidate.doi),
            });
            break;
          }
          if (citedBy.length >= safeLimit) break;
        }
      } else if (includeCitations) {
        warnings.push('Library has no paper_references table; local citations are empty.');
      }

      if (includeCoAuthors) {
        const normalizeAuthor = (value) =>
          cleanString(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const targetAuthors = new Set(targetPaper.authors.map(normalizeAuthor).filter(Boolean));
        if (targetAuthors.size > 0) {
          const matches = [];
          for (const other of papersList) {
            if (other.id === targetPaper.id) continue;
            const shared = other.authors.filter((name) => targetAuthors.has(normalizeAuthor(name)));
            if (shared.length > 0) {
              matches.push({
                ...summarizePaper(other),
                sharedAuthors: [...new Set(shared)],
              });
            }
          }
          matches.sort((a, b) => b.sharedAuthors.length - a.sharedAuthors.length || (Number(b.year) || 0) - (Number(a.year) || 0));
          coAuthors.push(...matches.slice(0, safeLimit));
        }
      }
    } finally {
      db.close();
    }

    if (includeSemantic) {
      const ragDb = this.getRagDb({ withVec: false });
      if (!ragDb) {
        warnings.push('RAG database not found; semanticNeighbors degraded to empty.');
      } else {
        try {
          if (getTableColumns(ragDb, 'rag_document_vectors').size === 0) {
            warnings.push('RAG document vectors table not found; semanticNeighbors degraded to empty.');
          } else {
            const embeddingConfig = this.resolveEmbeddingConfig();
            const preferredKey = embeddingConfig ? buildEmbeddingModelKey(embeddingConfig) : '';
            if (preferredKey) {
              const hasPreferred = Boolean(
                ragDb.prepare('SELECT 1 FROM rag_document_vectors WHERE embedding_model_key = ? LIMIT 1').get(preferredKey),
              );
              embeddingModelKey = hasPreferred ? preferredKey : null;
            }
            if (!embeddingModelKey) {
              const fallbackRow = ragDb.prepare(`
                SELECT embedding_model_key AS modelKey, COUNT(*) AS n
                FROM rag_document_vectors
                GROUP BY embedding_model_key
                ORDER BY n DESC
                LIMIT 1
              `).get();
              embeddingModelKey = fallbackRow?.modelKey ? String(fallbackRow.modelKey) : null;
            }

            if (!embeddingModelKey) {
              warnings.push('No document vectors indexed yet; semanticNeighbors degraded to empty.');
            } else {
              const edges = listDocumentSimilarities(ragDb, {
                embeddingModelKey,
                strategy: 'mutual-knn',
                k: safeK,
                minCenteredCosine: safeMinCosine,
                bridge: Boolean(bridge),
              });
              const targetKeys = new Set([id, `native-library:${id}`]);
              const incident = edges
                .filter((edge) => targetKeys.has(edge.sourceDocumentKey) || targetKeys.has(edge.targetDocumentKey))
                .sort((a, b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0));

              for (const edge of incident) {
                const otherKey = targetKeys.has(edge.sourceDocumentKey)
                  ? edge.targetDocumentKey
                  : edge.sourceDocumentKey;
                const neighborId = resolvePaperId(otherKey);
                const neighbor = paperById.get(neighborId);
                if (!neighbor || neighbor.id === id) continue;
                semantic.push({
                  ...summarizePaper(neighbor),
                  similarity: Number(edge.similarity) || 0,
                  rankWeight: Number(edge.rankWeight) || 0,
                  isBridge: Boolean(edge.isBridge),
                });
                if (semantic.length >= safeLimit) break;
              }
            }
          }
        } catch (ragError) {
          warnings.push(`Semantic neighbor computation degraded: ${ragError?.message || String(ragError)}`);
        } finally {
          ragDb.close();
        }
      }
    }

    if (includeCustomRelations) {
      try {
        const relations = listCustomRelations(this.appPaths);
        const targetNodeId = `paper:${id}`;
        for (const rel of relations) {
          const isSource = rel.source === targetNodeId || rel.source === id;
          const isTarget = rel.target === targetNodeId || rel.target === id;
          if (!isSource && !isTarget) continue;
          const otherNodeId = isSource ? rel.target : rel.source;
          const neighborPaper = otherNodeId.startsWith('paper:')
            ? paperById.get(otherNodeId.slice('paper:'.length))
            : null;
          customRelations.push({
            id: rel.id,
            direction: isSource ? 'outgoing' : 'incoming',
            label: rel.label,
            description: rel.description || null,
            weight: rel.weight ?? null,
            targetNodeId: otherNodeId,
            ...(neighborPaper ? { neighborPaper: summarizePaper(neighborPaper) } : {}),
          });
          if (customRelations.length >= safeLimit) break;
        }
      } catch (relError) {
        warnings.push(`Custom relations unavailable: ${relError?.message || String(relError)}`);
      }
    }

    if (includeNotes) {
      const notesDb = this.getNotesDb();
      if (!notesDb) {
        warnings.push('Notes database not found; linkedNotes degraded to empty.');
      } else {
        try {
          const noteCols = getTableColumns(notesDb, 'notes');
          if (noteCols.size > 0) {
            const predicate = buildPaperNotesPredicate(notesDb, id);
            const whereClause = `deleted_at IS NULL AND ${predicate.sql}`;
            const params = [...predicate.params, safeLimit];
            const noteRows = notesDb.prepare(`
              SELECT id, title, type, page_kind AS pageKind, updated_at AS updatedAt
              FROM notes
              WHERE ${whereClause}
              ORDER BY updated_at DESC
              LIMIT ?
            `).all(...params);
            for (const row of noteRows) {
              linkedNotes.push({
                noteId: row.id,
                title: row.title || '',
                type: row.type || 'standalone',
                pageKind: row.pageKind || null,
                updatedAt: Number(row.updatedAt) || 0,
              });
            }
          }
        } catch (noteError) {
          warnings.push(`Notes lookup degraded: ${noteError?.message || String(noteError)}`);
        } finally {
          notesDb.close();
        }
      }
    }

    return {
      paper: targetPaperSummary,
      citations: {
        cites,
        citedBy,
      },
      semanticNeighbors: semantic,
      customRelations,
      coAuthors,
      linkedNotes,
      meta: {
        geometryVersion: DOCUMENT_GEOMETRY_VERSION,
        embeddingModelKey,
        limits: {
          semanticNeighbors: safeK,
          minCenteredCosine: safeMinCosine,
          bridge: Boolean(bridge),
          limit: safeLimit,
        },
        counts: {
          cites: cites.length,
          citedBy: citedBy.length,
          semanticNeighbors: semantic.length,
          customRelations: customRelations.length,
          coAuthors: coAuthors.length,
          linkedNotes: linkedNotes.length,
        },
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /** 按 paperIds 导出 BibTeX / RIS / CSL-JSON，字段映射与桌面端导出保持一致。 */
  exportCitations({ paperIds = [], format = 'bibtex', includeAbstract = true } = {}) {
    const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean))];
    if (ids.length === 0) throw new Error('paperIds is required');
    if (ids.length > 50) throw new Error('At most 50 papers can be exported per call');
    const normalizedFormat = cleanString(format).toLowerCase() || 'bibtex';
    if (!['bibtex', 'ris', 'csl-json'].includes(normalizedFormat)) {
      throw new Error(`Unsupported citation format: ${format}. Use bibtex, ris, or csl-json.`);
    }

    const db = this.getLibraryDb();
    if (!db) throw new Error(`Library database not found at: ${this.appPaths.libraryDatabasePath}`);

    try {
      const placeholders = ids.map(() => '?').join(', ');
      const rows = db.prepare(`SELECT * FROM papers WHERE id IN (${placeholders})`).all(...ids);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const authorRows = db.prepare(`
        SELECT paper_id, name, given_name AS givenName, family_name AS familyName
        FROM authors WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...ids);
      const keywordRows = db.prepare(`
        SELECT paper_id, keyword FROM paper_keywords WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...ids);
      const authorsByPaper = new Map();
      for (const row of authorRows) {
        if (!authorsByPaper.has(row.paper_id)) authorsByPaper.set(row.paper_id, []);
        authorsByPaper.get(row.paper_id).push({ name: row.name, givenName: row.givenName, familyName: row.familyName });
      }
      const keywordsByPaper = new Map();
      for (const row of keywordRows) {
        if (!keywordsByPaper.has(row.paper_id)) keywordsByPaper.set(row.paper_id, []);
        keywordsByPaper.get(row.paper_id).push(row.keyword);
      }

      const papers = ids
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((row) => ({
          id: row.id,
          title: row.title,
          titleZh: row.title_zh || null,
          authors: authorsByPaper.get(row.id) || [],
          year: row.year || null,
          publication: row.publication || null,
          doi: row.doi || null,
          url: row.url || null,
          language: row.language || null,
          citationKey: row.citation_key || null,
          itemType: row.item_type || 'journalArticle',
          publisher: row.publisher || null,
          institution: row.institution || null,
          reportNumber: row.report_number || null,
          volume: row.volume || null,
          issue: row.issue || null,
          pages: row.pages || null,
          isbn: row.isbn || null,
          issn: row.issn || null,
          abstractText: row.abstract_text || null,
          keywords: keywordsByPaper.get(row.id) || [],
        }));

      const { formatBibtex, formatRis, formatCslJson } = require('./citationFormat.cjs');
      const text = normalizedFormat === 'ris'
        ? formatRis(papers)
        : normalizedFormat === 'csl-json'
          ? formatCslJson(papers)
          : formatBibtex(papers, { includeAbstract: includeAbstract !== false, includeKeywords: true });
      const missingIds = ids.filter((id) => !byId.has(id));

      return {
        format: normalizedFormat,
        count: papers.length,
        text,
        ...(missingIds.length > 0 ? { missingPaperIds: missingIds } : {}),
      };
    } finally {
      db.close();
    }
  }

  /** PDF 高亮与区域批注，按页码排序，供精读与写作引用。 */
  listAnnotations({ paperId = '', type = 'all', pageNumber = null, limit = 50, offset = 0 } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');
    const safeLimit = boundedInt(limit, 50, 1, 100);
    const safeOffset = boundedInt(offset, 0, 0, 100000);
    const wantedType = cleanString(type).toLowerCase() || 'all';
    if (!['all', 'highlight', 'area'].includes(wantedType)) {
      throw new Error(`Unsupported annotation type: ${type}. Use all, highlight, or area.`);
    }

    const notesDb = this.getNotesDb();
    if (!notesDb) {
      return { paperId: id, annotations: [], total: 0, message: `Notes database not found at: ${this.appPaths.notesDatabasePath}` };
    }

    try {
      const columns = getTableColumns(notesDb, 'notes');
      if (columns.size === 0) return { paperId: id, annotations: [], total: 0 };
      const conditions = ["deleted_at IS NULL", "type IN ('highlight', 'area')", 'paper_id = ?'];
      const params = [id];
      if (wantedType !== 'all') {
        conditions[1] = 'type = ?';
        params.unshift(wantedType);
      }
      if (pageNumber !== null && pageNumber !== undefined && pageNumber !== '') {
        const page = Number(pageNumber);
        if (!Number.isInteger(page) || page < 1) throw new Error('pageNumber must be a positive integer');
        conditions.push('pdf_page_number = ?');
        params.push(page);
      }
      const where = conditions.join(' AND ');
      const total = Number(notesDb.prepare(`SELECT COUNT(*) AS n FROM notes WHERE ${where}`).get(...params)?.n) || 0;
      const rows = notesDb.prepare(`
        SELECT id, type, title, excerpt, content_text AS contentText, content,
          pdf_page_number AS pageNumber, highlight_color AS highlightColor,
          pdf_bbox AS bbox, created_at AS createdAt, updated_at AS updatedAt
        FROM notes WHERE ${where}
        ORDER BY COALESCE(pdf_page_number, 0), created_at
        LIMIT ? OFFSET ?
      `).all(...params, safeLimit, safeOffset);

      const annotations = rows.map((row) => {
        let bbox = null;
        if (typeof row.bbox === 'string' && row.bbox.trim()) {
          try { bbox = JSON.parse(row.bbox); } catch { bbox = row.bbox; }
        }
        return {
          noteId: row.id,
          type: row.type,
          title: row.title || null,
          pageNumber: row.pageNumber == null ? null : Number(row.pageNumber),
          pageIndex: row.pageNumber == null ? null : Number(row.pageNumber) - 1,
          excerpt: row.excerpt || null,
          comment: row.contentText || row.content || '',
          color: row.highlightColor || null,
          bbox,
          createdAt: Number(row.createdAt) || 0,
          updatedAt: Number(row.updatedAt) || 0,
        };
      });

      return {
        paperId: id,
        annotations,
        total,
        ...(safeOffset + annotations.length < total ? { nextOffset: safeOffset + annotations.length } : {}),
      };
    } finally {
      notesDb.close();
    }
  }

  /** 一次调用给出单篇文献的精读上下文：元数据、索引状态、大纲、批注、笔记与参考文献。 */
  getPaperBrief({
    paperId = '',
    includeOutline = true,
    outlineLimit = 30,
    outlineMaxDepth = 2,
    includeAiSummary = true,
    includeAnnotations = true,
    annotationLimit = 5,
    referenceLimit = 10,
  } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');
    const details = this.getPaperDetails({ paperId: id });
    if (!details) throw new Error(`Paper does not exist: ${id}`);

    let index = { available: false, indexed: false };
    const ragDb = this.getRagDb();
    if (ragDb) {
      try {
        if (getTableColumns(ragDb, 'rag_indexes').size > 0) {
          const row = ragDb.prepare(`
            SELECT status, total_chunk_count AS totalChunks, indexed_chunk_count AS indexedChunks, indexed_at AS indexedAt
            FROM rag_indexes WHERE document_key = ? AND source_type != 'note'
            ORDER BY indexed_at DESC LIMIT 1
          `).get(id);
          index = row
            ? {
                available: true,
                indexed: row.status === 'ready',
                status: row.status,
                totalChunks: Number(row.totalChunks) || 0,
                indexedChunks: Number(row.indexedChunks) || 0,
                indexedAt: Number(row.indexedAt) || 0,
              }
            : { available: true, indexed: false, status: 'missing' };
        }
      } finally {
        ragDb.close();
      }
    }

    const notesStats = this.getNotesStats({ paperId: id }).notes;
    const references = this.listPaperReferences({ paperId: id, limit: boundedInt(referenceLimit, 10, 1, 50), resolveInLibrary: true });
    const annotations = includeAnnotations
      ? this.listAnnotations({ paperId: id, limit: boundedInt(annotationLimit, 5, 1, 20) })
      : null;
    const safeOutlineLimit = boundedInt(outlineLimit, 30, 1, 200);
    const outline = includeOutline
      ? this.getPaperOutline({ paperId: id, maxDepth: boundedInt(outlineMaxDepth, 2, 1, 6) })
      : null;

    return {
      paper: {
        paperId: details.id,
        title: details.title,
        titleZh: details.titleZh,
        authors: details.authors,
        year: details.year,
        publication: details.publication,
        doi: details.doi,
        itemType: details.itemType,
        keywords: details.keywords,
        tags: details.tags,
        categoryIds: details.categoryIds,
        ragEnabled: details.ragEnabled,
        aiSummary: includeAiSummary ? details.aiSummary : null,
        userNote: details.userNote,
        updatedAt: details.updatedAt,
      },
      aiSummaryMeta: {
        generatedByAi: true,
        charCount: typeof details.aiSummary === 'string' ? details.aiSummary.length : 0,
        included: Boolean(includeAiSummary),
        notice: 'AI-derived navigation summary; verify exact numbers and claims against source pages/figures.',
      },
      attachments: details.attachments,
      knowledgeBase: index,
      notes: notesStats,
      ...(outline ? { outline: { source: outline.source, total: outline.total, sections: outline.sections.slice(0, safeOutlineLimit), truncated: outline.total > safeOutlineLimit, returned: outline.sections.slice(0, safeOutlineLimit).length } } : {}),
      ...(annotations ? { annotations: { total: annotations.total, items: annotations.annotations } } : {}),
      references: { total: references.total, items: references.references },
    };
  }

  getPaperDetails({ paperId } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');

    const db = this.getLibraryDb();
    if (!db) {
      throw new Error(`Library database not found at: ${this.appPaths.libraryDatabasePath}`);
    }

    try {
      const paper = db.prepare(`
        SELECT * FROM papers WHERE id = ?
      `).get(id);

      if (!paper) {
        return null;
      }

      const authorCols = getTableColumns(db, 'authors');
      const affiliationSelect = authorCols.has('affiliation') ? 'affiliation' : 'NULL AS affiliation';
      const orcidSelect = authorCols.has('orcid') ? 'orcid' : 'NULL AS orcid';
      const authors = db.prepare(`
        SELECT id, name, given_name AS givenName, family_name AS familyName,
          ${affiliationSelect}, ${orcidSelect}, sort_order AS sortOrder
        FROM authors WHERE paper_id = ? ORDER BY sort_order
      `).all(id);

      const tags = db.prepare(`
        SELECT id, name, color FROM tags WHERE paper_id = ? ORDER BY sort_order
      `).all(id);

      const keywords = db.prepare(`
        SELECT keyword FROM paper_keywords WHERE paper_id = ? ORDER BY sort_order
      `).all(id).map((r) => r.keyword);

      const categoryIds = db.prepare(`
        SELECT category_id FROM paper_categories WHERE paper_id = ? ORDER BY sort_order
      `).all(id).map((r) => r.category_id);

      const attachments = db.prepare(`
        SELECT id, kind, stored_path AS storedPath, relative_path AS relativePath,
          file_name AS fileName, file_size AS fileSize, missing
        FROM attachments WHERE paper_id = ? ORDER BY created_at
      `).all(id).map((att) => ({
        ...att,
        missing: Boolean(att.missing),
      }));

      return {
        id: paper.id,
        title: paper.title,
        titleZh: paper.title_zh || null,
        authors: authors.map((a) => a.name),
        authorDetails: authors,
        year: paper.year || null,
        publication: paper.publication || null,
        doi: paper.doi || null,
        url: paper.url || null,
        language: paper.language || null,
        citationKey: paper.citation_key || null,
        itemType: paper.item_type || 'journalArticle',
        publisher: paper.publisher || null,
        institution: paper.institution || null,
        reportNumber: paper.report_number || null,
        volume: paper.volume || null,
        issue: paper.issue || null,
        pages: paper.pages || null,
        isbn: paper.isbn || null,
        issn: paper.issn || null,
        abstractText: paper.abstract_text || null,
        keywords,
        categoryIds,
        tags: tags.map((t) => t.name),
        userNote: paper.user_note || null,
        aiSummary: paper.ai_summary || null,
        citation: paper.citation || null,
        isFavorite: Boolean(paper.is_favorite),
        ragEnabled: paper.rag_enabled == null ? true : paper.rag_enabled !== 0,
        updatedAt: Number(paper.updated_at) || 0,
        attachments,
      };
    } finally {
      db.close();
    }
  }

  // 从渲染层持久化的阅读器配置中读取 embedding 设置（settings + secrets）。
  // 与桌面端共用同一份配置，用户在应用内修改后 MCP 下次调用即生效。
  resolveEmbeddingConfig() {
    try {
      if (!fs.existsSync(this.appPaths.configPath)) {
        return null;
      }

      const raw = JSON.parse(fs.readFileSync(this.appPaths.configPath, 'utf8'));
      const settings = raw?.settings ?? {};
      const secrets = resolveReaderConfigSecrets(raw, this.appPaths) ?? {};

      // MCP 允许 apiKey 为空（模型键只取决于 baseUrl/model/dimensions），
      // 默认超时保持 60s，但用户在设置中显式配置时以设置为准。
      return resolveEmbeddingConfigFromDocument({ settings, secrets }, {
        requireApiKey: false,
        defaultTimeoutSeconds: 60,
      });
    } catch {
      return null;
    }
  }

  pickVectorDimension(ragDb, modelKey) {
    let registered;
    try {
      registered = new Set(
        ragDb.prepare('SELECT dimension FROM rag_vec_dimensions').all()
          .map((row) => Number(row.dimension))
          .filter((d) => Number.isSafeInteger(d) && d > 0),
      );
    } catch {
      return null;
    }

    if (registered.size === 0) {
      return null;
    }

    const rows = ragDb.prepare(`
      SELECT embedding_dimension AS dimension, embedding_model_key AS modelKey,
             COUNT(DISTINCT document_key) AS documentCount
      FROM rag_indexes
      WHERE status = 'ready' AND source_type != 'note'
      GROUP BY embedding_dimension, embedding_model_key
    `).all().filter((row) => registered.has(Number(row.dimension)));

    if (rows.length === 0) {
      return null;
    }

    const exact = rows.find((row) => row.modelKey === modelKey);
    if (exact) {
      return { dimension: Number(exact.dimension), modelKeyMatched: true };
    }

    return { dimension: null, modelKeyMatched: false };
  }

  // 单条 KNN 查询（可按 document_key/source_type 约束），不再按索引源逐篇查询。
  // 保留既有 `{ rows, truncated }` 返回契约，便于调用方/测试覆盖。
  retrieveVectorChunks(ragDb, { queryVector, dimension, modelKey, paperId, candidateLimit, excludedPaperIds }) {
    const rows = searchVectorChunks(ragDb, {
      queryVector,
      dimension,
      limit: candidateLimit,
      documentKey: paperId || null,
      sourceType: null,
      modelKey,
      excludedDocumentKeys: excludedPaperIds,
      requireReady: true,
    });
    return { rows, truncated: false };
  }

  async embedQuery(queryText, config) {
    const vector = await this.embedFn(queryText, config);
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error('Embedding service returned an empty query vector');
    }
    return vector;
  }

  async searchKnowledgeBase({ query, paperId = '', limit = 8, mode = 'auto', maxChunksPerPaper } = {}) {
    const cleanQuery = cleanString(query);
    if (!cleanQuery) throw new Error('query is required');

    const retrievalMode = normalizeRetrievalMode(mode);
    const embeddingDisabled = cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off';
    const wantsHybrid = retrievalMode !== 'keyword' && !embeddingDisabled;

    const ragDb = this.getRagDb({ withVec: wantsHybrid });
    if (!ragDb) {
      return {
        query: cleanQuery,
        retrievalMode: 'keyword',
        results: [],
        total: 0,
        message: `RAG database not found at: ${this.appPaths.ragDatabasePath}`,
      };
    }

    const libraryDb = this.getLibraryDb();
    const paperTitles = new Map();
    if (libraryDb) {
      try {
        const rows = libraryDb.prepare('SELECT id, title FROM papers').all();
        for (const r of rows) {
          paperTitles.set(r.id, r.title);
          paperTitles.set(`native-library:${r.id}`, r.title);
        }
      } finally {
        libraryDb.close();
      }
    }

    try {
      const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
      const candidateLimit = Math.min(100, Math.max(safeLimit * 3, 24));
      const hasIndexStatus = getTableColumns(ragDb, 'rag_indexes').has('status');
      const readyMode = hasIndexStatus ? 'exists' : 'none';
      const targetPaperId = cleanString(paperId);
      let excludedPaperIds = this.getExcludedPaperIds();
      const matchQuery = buildFtsMatchQuery(cleanQuery);
      const channelLimit = candidateLimit;
      let warning;
      let embeddingModel;
      let vectorExecuted = false;

      // 1. FTS5 全文搜索（关键词通道）+ 受控精确/短词兜底通道（覆盖单篇与全库作用域）。
      let ftsOnlyRows = [];
      if (matchQuery) {
        const fts = searchFtsChunks(ragDb, {
          matchQuery,
          documentKey: targetPaperId || null,
          limit: channelLimit,
          excludedDocumentKeys: excludedPaperIds,
          readyMode,
        });
        if (fts.status === 'searched') ftsOnlyRows = fts.rows;
      }

      let exactRows = [];
      if (!targetPaperId || !excludedPaperIds.has(targetPaperId)) {
        exactRows = searchExactSignalChunks(ragDb, {
          queryText: cleanQuery,
          documentKey: targetPaperId || null,
          limit: channelLimit,
          excludedDocumentKeys: excludedPaperIds,
          readyMode,
        });
      }
      const ftsOnlyKeys = new Set(ftsOnlyRows.map(ragResultKey));
      const exactKeys = new Set(exactRows.map(ragResultKey));
      let ftsRows = mergeRankedRows(exactRows, ftsOnlyRows, channelLimit);

      // 2. 向量通道：查询向量化 + 单条 KNN 查询。
      let vectorRows = [];
      if (wantsHybrid) {
        const config = this.resolveEmbeddingConfig();

        if (!config) {
          if (retrievalMode === 'hybrid') {
            warning = 'Embedding 未在 PaperQuay 中配置，已降级为关键词检索。';
          }
        } else {
          try {
            embeddingModel = config.model;
            // 签名只计算一次：维度探测与 KNN 复用同一个 model key。
            const embeddingModelKey = buildEmbeddingModelKey(config);
            const pick = this.pickVectorDimension(ragDb, embeddingModelKey);

            if (!pick) {
              warning = 'RAG 知识库中没有已完成的向量索引，已降级为关键词检索。';
            } else if (!pick.modelKeyMatched) {
              warning = '当前 Embedding 模型没有匹配的向量索引，已降级为关键词检索。';
            } else {
              const queryVector = await this.embedQuery(cleanQuery, config);

              excludedPaperIds = this.getExcludedPaperIds();
              ftsRows = ftsRows.filter((row) => !excludedPaperIds.has(row.documentKey));

              if (queryVector.length !== pick.dimension) {
                warning = `查询向量维度 (${queryVector.length}) 与索引维度 (${pick.dimension}) 不一致，已降级为关键词检索。`;
              } else {
                const vectorResult = this.retrieveVectorChunks(ragDb, {
                  queryVector,
                  dimension: pick.dimension,
                  modelKey: embeddingModelKey,
                  paperId: targetPaperId,
                  candidateLimit,
                  excludedPaperIds,
                });
                vectorRows = (vectorResult?.rows ?? [])
                  .map((row) => ({ ...row, documentKey: row.documentKey || row.paperId }))
                  .filter((row) => !excludedPaperIds.has(row.documentKey))
                  .slice(0, candidateLimit);
                vectorExecuted = true;
              }
            }
          } catch (error) {
            warning = `向量检索失败，已降级为关键词检索：${error.message}`;
          }
        }
      }

      excludedPaperIds = this.getExcludedPaperIds();
      ftsRows = ftsRows.filter((row) => !excludedPaperIds.has(row.documentKey));
      vectorRows = vectorRows.filter((row) => !excludedPaperIds.has(row.documentKey));

      // 关键词命中可能在异步 embedding 期间被替换：一次批量查询校验当前分块，
      // 不再为每个结果单独 get（避免 O(结果数) 的 SQL 往返）。
      if (ftsRows.length > 0) {
        const chunkConditions = [];
        const chunkParams = [];
        for (const row of ftsRows) {
          chunkConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
          chunkParams.push(row.documentKey, row.sourceType, row.chunkId);
        }
        const currentRows = ragDb.prepare(`
          -- mcp:validate-chunks
          SELECT document_key AS documentKey, source_type AS sourceType, chunk_id AS chunkId,
                 text, page_index AS pageIndex, block_id AS blockId
          FROM rag_chunks
          WHERE ${chunkConditions.join(' OR ')}
        `).all(...chunkParams);
        const currentByKey = new Map(currentRows.map((row) => [ragResultKey(row), row]));
        ftsRows = ftsRows.filter((row) => {
          const current = currentByKey.get(ragResultKey(row));
          return current && current.text === row.text
            && current.pageIndex === row.pageIndex && current.blockId === row.blockId;
        });
      }

      if (hasIndexStatus && (ftsRows.length > 0 || vectorRows.length > 0)) {
        const readyConditions = [];
        const readyParams = [];
        for (const row of [...ftsRows, ...vectorRows]) {
          readyConditions.push('(document_key = ? AND source_type = ?)');
          readyParams.push(row.documentKey, row.sourceType);
        }
        const readyRows = ragDb.prepare(`
          -- mcp:ready-check
          SELECT DISTINCT document_key AS documentKey, source_type AS sourceType
          FROM rag_indexes
          WHERE status = 'ready' AND (${readyConditions.join(' OR ')})
        `).all(...readyParams);
        const readyKeys = new Set(readyRows.map((row) => JSON.stringify([row.documentKey, row.sourceType])));
        const isReady = (row) => readyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
        ftsRows = ftsRows.filter(isReady);
        vectorRows = vectorRows.filter(isReady);
      }

      // 3. 融合排序：向量 + FTS/exact 双通道走共享 RRF，再统一执行跨源同页去重与单篇多样性配额。
      const tagChannels = (row, vectorKeySet) => {
        const key = ragResultKey(row);
        const channels = [];
        if (vectorKeySet && vectorKeySet.has(key)) channels.push('vector');
        if (ftsOnlyKeys.has(key)) channels.push('fts');
        if (exactKeys.has(key) || row.exactMatched) channels.push('exact');
        return { ...row, channels: channels.length > 0 ? channels : ['fts'] };
      };

      let candidateResults = [];
      if (vectorExecuted) {
        const vectorKeys = new Set(vectorRows.map(ragResultKey));
        if (vectorRows.length > 0 && ftsRows.length > 0) {
          candidateResults = rrfFuse(vectorRows, ftsRows, { queryText: cleanQuery })
            .map((row) => tagChannels(row, vectorKeys));
        } else if (vectorRows.length > 0) {
          candidateResults = vectorRows.map((row) => ({ ...row, channels: ['vector'] }));
        } else {
          candidateResults = ftsRows.map((row) => tagChannels(row, null));
        }
      } else {
        candidateResults = ftsRows.map((row) => tagChannels(row, null));
      }

      const dedupedResults = dedupeCrossSourceByPage(candidateResults);
      let results = targetPaperId
        ? dedupedResults.slice(0, safeLimit)
        : applyPerPaperDiversityQuota(dedupedResults, safeLimit, { maxChunksPerPaper });

      // 4. 如果 FTS/向量均未命中，使用 LIKE 降级。
      let likeFallbackUsed = false;
      if (results.length === 0) {
        likeFallbackUsed = true;
        const likeRows = searchLikeChunks(ragDb, {
          query: cleanQuery,
          documentKey: targetPaperId || null,
          limit: safeLimit,
          excludedDocumentKeys: excludedPaperIds,
          readyMode,
        });
        results = likeRows.map((row) => ({ ...row, channels: ['like'] }));
      }

      // 5. 一次性补齐邻接片段，并同时暴露规范字段与既有别名。
      const snippets = assembleNeighborSnippets(ragDb, results);
      const mappedResults = results.map((row) => ({
        documentKey: row.documentKey,
        paperId: row.documentKey,
        paperTitle: paperTitles.get(row.documentKey) || row.documentKey,
        chunkId: row.chunkId,
        text: row.text,
        snippet: snippets.get(ragResultKey(row)) ?? row.text,
        score: row.score,
        pageIndex: row.pageIndex ?? null,
        pageNumber: row.pageIndex !== null && row.pageIndex !== undefined ? Number(row.pageIndex) + 1 : null,
        sourceType: row.sourceType,
        blockId: row.blockId || null,
        channels: row.channels,
      }));

      return {
        query: cleanQuery,
        retrievalMode: vectorExecuted && !likeFallbackUsed ? 'hybrid' : 'keyword',
        ...(embeddingModel && vectorExecuted && !likeFallbackUsed ? { embeddingModel } : {}),
        ...(warning ? { warning } : {}),
        results: mappedResults,
        total: mappedResults.length,
      };
    } finally {
      ragDb.close();
    }
  }

  readPaperContent({ paperId, pageIndex = null, pageNumber = null, pageStart = null, pageEnd = null, offset = 0, limit = 20, sourceType = 'auto' } = {}) {
    const id = cleanString(paperId);
    if (!id) throw new Error('paperId is required');

    if (!['auto', 'mineru-markdown', 'pdf-text', 'all'].includes(sourceType)) throw new Error(`Invalid sourceType: ${sourceType}`);

    const hasPageIndex = pageIndex !== null && pageIndex !== undefined;
    const hasPageNumber = pageNumber !== null && pageNumber !== undefined;
    const hasRange = pageStart != null || pageEnd != null;
    if (hasPageIndex && hasPageNumber) throw new Error('pageIndex and pageNumber are mutually exclusive');
    if (hasRange && (hasPageIndex || hasPageNumber)) throw new Error('pageStart/pageEnd are mutually exclusive with pageIndex/pageNumber');
    for (const [name, value] of Object.entries({ pageIndex, pageNumber, pageStart, pageEnd, offset })) {
      if (value != null && (!Number.isSafeInteger(value) || value < (name === 'pageIndex' || name === 'offset' ? 0 : 1))) {
        throw new Error(`${name} must be an integer >= ${name === 'pageIndex' || name === 'offset' ? 0 : 1}`);
      }
    }
    const rangeStart = pageStart ?? pageEnd;
    const rangeEnd = pageEnd ?? pageStart;
    if (hasRange && rangeStart > rangeEnd) throw new Error('pageStart must be <= pageEnd');
    if (hasRange && rangeEnd - rangeStart + 1 > 20) throw new Error('Page range must span at most 20 pages');
    const wantedPage = hasPageNumber ? pageNumber - 1 : pageIndex;
    const emptyPaging = { matchedTotal: 0, offset, hasMore: false, nextOffset: null };

    if (this.getExcludedPaperIds().has(id)) {
      return { paperId: id, chunks: [], total: 0, ...emptyPaging };
    }

    const ragDb = this.getRagDb();
    if (!ragDb) {
      return {
        chunks: [],
        total: 0,
        ...emptyPaging,
        message: `RAG database not found at: ${this.appPaths.ragDatabasePath}`,
      };
    }

    try {
      const safeLimit = boundedInt(limit, 20, 1, 100);
      const blockTypeSelect = getTableColumns(ragDb, 'rag_chunks').has('block_type') ? ', c.block_type' : '';
      const ready = getTableColumns(ragDb, 'rag_indexes').has('status');
      const readyClause = ready ? "AND EXISTS (SELECT 1 FROM rag_indexes i WHERE i.document_key = c.document_key AND i.source_type = c.source_type AND i.status = 'ready')" : '';
      const sourceSql = ready
        ? "SELECT DISTINCT source_type AS sourceType FROM rag_indexes WHERE document_key = ? AND source_type != 'note' AND status = 'ready' ORDER BY source_type"
        : "SELECT DISTINCT source_type AS sourceType FROM rag_chunks WHERE document_key = ? AND source_type != 'note' ORDER BY source_type";
      const availableSources = ragDb.prepare(sourceSql).all(id).map((row) => row.sourceType);
      const hasPage = hasPageIndex || hasPageNumber;
      const conditions = ["c.document_key = ?", "c.source_type != 'note'"];
      const params = [id];
      if (hasPage) { conditions.push('c.page_index = ?'); params.push(wantedPage); }
      if (hasRange) { conditions.push('c.page_index BETWEEN ? AND ?'); params.push(rangeStart - 1, rangeEnd - 1); }
      if (sourceType !== 'all' && sourceType !== 'auto') { conditions.push('c.source_type = ?'); params.push(sourceType); }
      const dual = sourceType === 'auto' && availableSources.includes('mineru-markdown') && availableSources.includes('pdf-text');
      if (dual) {
        conditions.push("(c.source_type = 'mineru-markdown' OR (c.source_type = 'pdf-text' AND NOT EXISTS (SELECT 1 FROM rag_chunks m WHERE m.document_key = c.document_key AND m.source_type = 'mineru-markdown' AND m.page_index IS c.page_index)))");
      } else if (sourceType === 'auto' && availableSources.length) {
        conditions.push('c.source_type = ?'); params.push(availableSources[0]);
      }
      const order = sourceType === 'all' ? 'c.source_type ASC, c.chunk_index ASC' : 'COALESCE(c.page_index, 999999), c.chunk_index';
      const matchedTotal = Number(ragDb.prepare(`SELECT COUNT(*) AS n FROM rag_chunks c WHERE ${conditions.join(' AND ')} ${readyClause}`).get(...params)?.n) || 0;
      const rows = ragDb.prepare(`SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex, c.page_index AS pageIndex, c.block_id AS blockId, c.text${blockTypeSelect} FROM rag_chunks c WHERE ${conditions.join(' AND ')} ${readyClause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, safeLimit, offset);
      const chunks = rows.map((row) => ({ ...row, pageIndex: row.pageIndex !== null ? Number(row.pageIndex) : null, pageNumber: row.pageIndex !== null ? Number(row.pageIndex) + 1 : null }));
      const fallbackPages = dual ? [...new Set(chunks.filter((row) => row.sourceType === 'pdf-text' && row.pageIndex !== null).map((row) => row.pageIndex + 1))].sort((x, y) => x - y) : [];
      const returnedSources = [...new Set(chunks.map((row) => row.sourceType))];
      const effectiveSource = sourceType === 'all' ? 'all' : sourceType !== 'auto' ? sourceType : returnedSources.length > 1 ? 'mixed' : returnedSources[0] || availableSources[0] || null;
      const hasMore = offset + chunks.length < matchedTotal;
      const headingOnly = hasPage && chunks.length > 0 && chunks.every((chunk) =>
        chunk.block_type === 'title' || /^(?:#{1,6}[^\S\r\n]+[^\r\n]+(?:\r?\n|$))+$/u.test(String(chunk.text).trim()));
      return { paperId: id, chunks, matchedTotal, offset, hasMore, nextOffset: hasMore ? offset + chunks.length : null,
        ...(headingOnly ? { pageNotice: 'This page only contains heading chunk(s). Body text may continue from the previous page or begin on the next page.' } : {}), total: chunks.length, availableSources, effectiveSource, fallbackUsed: dual && chunks.some((row) => row.sourceType === 'pdf-text'), fallbackPages };
    } finally {
      ragDb.close();
    }
  }

  getNote(request = {}) {
    const id = cleanString(request.noteId);
    if (!id) throw new Error('noteId is required');
    const offset = Number(request.offset ?? 0);
    const limit = Number(request.limit ?? 12000);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) {
      throw new Error('offset must be non-negative and limit must be between 1 and 20000');
    }
    const db = this.getNotesDb();
    if (!db) throw new Error('Notes database not found');
    try {
      const row = db.prepare('SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL').get(id);
      if (!row) return { note: null };
      const text = String(row.content_text ?? row.content ?? '');
      let rawAnchors = [];
      try { rawAnchors = JSON.parse(row.anchors || '[]'); } catch {}
      const anchors = (Array.isArray(rawAnchors) ? rawAnchors : []).filter((anchor) => anchor && typeof anchor === 'object').slice(0, 100).map((anchor) => ({
        id: anchor.id, paperId: anchor.paperId ?? null, label: anchor.label,
        pageIndex: anchor.pageIndex ?? null, blockId: anchor.blockId ?? null,
        source: anchor.source ?? null, sourceTitle: anchor.sourceTitle ?? null,
        excerpt: String(anchor.excerpt ?? '').slice(0, 1000),
      }));
      const tags = db.prepare('SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag').all(id).map((item) => item.tag);
      const rawLinks = db.prepare('SELECT target_note_id AS noteId, link_text AS label FROM note_links WHERE source_note_id = ? ORDER BY target_note_id LIMIT 101').all(id);
      const links = rawLinks.slice(0, 100);
      // 结构化正文是笔记的唯一事实源；Markdown/纯文本只是交换格式。返回完整
      // Tiptap JSON 供 update_note 原样往返，超大文档降级为分页文本。
      let contentJson = null;
      let contentJsonTruncated = false;
      if (row.content_json) {
        try {
          const parsed = JSON.parse(row.content_json);
          if (parsed && typeof parsed === 'object') {
            if (JSON.stringify(parsed).length <= 2_000_000) {
              contentJson = parsed;
            } else {
              contentJsonTruncated = true;
            }
          }
        } catch {}
      }
      const nextOffset = offset + limit < text.length ? offset + limit : null;
      return { note: { id: row.id, title: row.title, paperId: row.paper_id, pageKind: row.page_kind ?? null,
        folderId: row.folder_id ?? null, tags, links, anchors,
        updatedAt: Number(row.updated_at) || 0,
        contentFormat: contentJson ? 'tiptap-json' : 'text',
        contentJson,
        contentJsonTruncated,
        contentText: text.slice(offset, offset + limit),
        offset, nextOffset, truncated: nextOffset !== null, totalCharacters: text.length,
        anchorsTruncated: Array.isArray(rawAnchors) && rawAnchors.length > anchors.length,
        linksTruncated: rawLinks.length > links.length } };
    } finally { db.close(); }
  }

  searchNotes(request = {}) {
    const { resolveNoteEmbedding } = require('../backend/noteEmbedding.cjs');
    const { keywordNotes, eligibleNoteRows } = require('../backend/noteSearch.cjs');
    const { hybridNotes } = require('../backend/noteHybridSearch.cjs');
    const query = cleanString(request.query);
    const limit = Math.max(1, Math.min(50, Number(request.limit) || 10));
    // Keep unconfigured/keyword calls synchronous for existing local integrations.
    const embeddingDisabled = cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off';
    const embedding = request.mode === 'keyword' || embeddingDisabled
      ? null : resolveNoteEmbedding(this.appPaths);
    const db = this.getNotesDb();
    if (!db) return {
      notes: [], total: 0, message: `Notes database not found at: ${this.appPaths.notesDatabasePath}`, retrievalMode: 'keyword',
      ...(query && request.mode !== 'keyword' ? { warning: '笔记库不可用，已降级为关键词检索。' } : {}),
    };
    let keyword;
    try {
      keyword = keywordNotes(db, { ...request, query, limit: embedding ? Math.min(100, limit * 2) : limit });
    } catch (error) {
      db.close();
      throw error;
    }
    const mapNote = (row, channels, score) => ({
      id: row.id, paperId: row.paper_id, type: row.type, pageKind: row.page_kind ?? null,
      title: row.title, content: row.content_text || row.content, excerpt: row.excerpt || null,
      pageNumber: row.pdf_page_number || null, highlightColor: row.highlight_color || null,
      isFavorite: Boolean(row.is_favorite), updatedAt: row.updated_at, channels,
      ...(score === undefined ? {} : { score }),
    });
    if (!query || !embedding) {
      const notes = keyword.rows.map((row) => mapNote(row, [keyword.channel]));
      db.close();
      const warning = [query && request.mode !== 'keyword' ? 'Embedding 未配置或已禁用，已降级为关键词检索。' : '', keyword.warning].filter(Boolean).join(' ');
      return { notes, total: notes.length, retrievalMode: 'keyword', ...(keyword.ftsHealth ? { ftsHealth: keyword.ftsHealth } : {}), ...(warning ? { warning } : {}) };
    }
    const run = async () => {
      let ragDb;
      try {
        const result = await hybridNotes({
          query, limit, keyword, embedding,
          eligible: () => eligibleNoteRows(db, request),
          embed: (text, config) => this.embedQuery(text, config),
          retrieve: (args) => {
            ragDb = this.getRagDb({ withVec: true });
            if (!ragDb) return [];
            return require('../backend/noteVectors.cjs').retrieveNoteVectors(ragDb, args);
          },
        });
        // Recheck after network/worker awaits: a concurrent delete must invalidate the hit.
        const notes = result.notes.filter((row) => db.prepare('SELECT 1 FROM notes WHERE id = ? AND deleted_at IS NULL').get(row.id))
          .map((row) => mapNote(row, row.channels, row.score));
        const warning = [result.warning, keyword.warning].filter(Boolean).join(' ');
        return { ...result, notes, total: notes.length, ...(keyword.ftsHealth ? { ftsHealth: keyword.ftsHealth } : {}), ...(warning ? { warning } : {}) };
      } finally { ragDb?.close(); db.close(); }
    };
    return run();
  }

  async zoteroListCollections({ dataDir = '' } = {}) {
    const collections = await this.zotero.listLocalCollections({ dataDir });
    return {
      collections,
      total: collections.length,
      dataDir: dataDir || (await this.zotero.detectLocalZoteroDataDir()),
    };
  }

  async zoteroSearchItems({ dataDir = '', query = '', collectionKey = '', limit = 50 } = {}) {
    const items = await this.zotero.searchLocalLibraryItems({
      dataDir,
      query,
      collectionKey,
      limit,
    });
    return {
      items: items.map((item) => ({
        itemKey: item.itemKey,
        title: item.title,
        creators: item.creators,
        authors: item.authors,
        year: item.year,
        doi: item.doi || null,
        publication: item.publication || null,
        abstractNote: item.abstractNote || null,
        itemType: item.itemType,
        language: item.language || null,
        citationKey: citationKeyFromZoteroExtra(item.extra),
        extra: item.extra || null,
        hasLocalPdf: Boolean(item.localPdfPath && fs.existsSync(item.localPdfPath)),
        localPdfPath: item.localPdfPath || null,
        attachmentFilename: item.attachmentFilename || null,
      })),
      total: items.length,
      query: cleanString(query),
      collectionKey: cleanString(collectionKey) || null,
    };
  }

  async zoteroPreviewSync({ dataDir = '', itemKeys = [], collectionKey = '' } = {}) {
    const targetKeys = Array.isArray(itemKeys) ? itemKeys.map(cleanString).filter(Boolean) : [];
    const targetCollection = cleanString(collectionKey);

    let candidates = [];
    if (targetKeys.length > 0) {
      candidates = await this.zotero.getLocalItemsByKeys({ dataDir, itemKeys: targetKeys });
    } else if (targetCollection) {
      candidates = await this.zotero.listLocalCollectionItems({ dataDir, collectionKey: targetCollection });
    } else {
      candidates = await this.zotero.listLocalLibraryItems({ dataDir, limit: 100 });
    }

    const db = this.getLibraryDb();
    const existingDois = new Set();
    const existingTitles = new Set();
    const existingHashes = new Set();

    if (db) {
      try {
        const rows = db.prepare(`
          SELECT p.id, p.title, p.doi, a.content_hash AS contentHash
          FROM papers p
          LEFT JOIN attachments a ON a.paper_id = p.id
        `).all();

        for (const row of rows) {
          if (row.doi) existingDois.add(cleanString(row.doi).toLowerCase());
          if (row.title) existingTitles.add(cleanString(row.title).toLowerCase());
          if (row.contentHash) existingHashes.add(row.contentHash);
        }
      } finally {
        db.close();
      }
    }

    const ready = [];
    const alreadyExists = [];
    const missingPdf = [];

    for (const item of candidates) {
      if (!item.localPdfPath || !fs.existsSync(item.localPdfPath)) {
        missingPdf.push({
          itemKey: item.itemKey,
          title: item.title,
          year: item.year,
          creators: item.creators,
          language: item.language || null,
          citationKey: citationKeyFromZoteroExtra(item.extra),
          reason: 'Zotero 中无本地 PDF 附件或文件已丢失',
        });
        continue;
      }

      let isDuplicate = false;
      let duplicateReason = '';

      if (item.doi && existingDois.has(cleanString(item.doi).toLowerCase())) {
        isDuplicate = true;
        duplicateReason = `DOI 重复 (${item.doi})`;
      } else if (item.title && existingTitles.has(cleanString(item.title).toLowerCase())) {
        isDuplicate = true;
        duplicateReason = `标题重复 (${item.title})`;
      } else {
        try {
          const bytes = fs.readFileSync(item.localPdfPath);
          const hash = hashBytes(bytes);
          if (existingHashes.has(hash)) {
            isDuplicate = true;
            duplicateReason = 'PDF 文件内容 Hash 重复';
          }
        } catch {
          // ignore read error
        }
      }

      if (isDuplicate) {
        alreadyExists.push({
          itemKey: item.itemKey,
          title: item.title,
          year: item.year,
          creators: item.creators,
          doi: item.doi || null,
          language: item.language || null,
          citationKey: citationKeyFromZoteroExtra(item.extra),
          reason: duplicateReason,
        });
      } else {
        ready.push({
          itemKey: item.itemKey,
          title: item.title,
          year: item.year,
          creators: item.creators,
          doi: item.doi || null,
          publication: item.publication || null,
          language: item.language || null,
          citationKey: citationKeyFromZoteroExtra(item.extra),
          hasLocalPdf: true,
          localPdfPath: item.localPdfPath,
          attachmentFilename: item.attachmentFilename || null,
        });
      }
    }

    return {
      summary: {
        total: candidates.length,
        readyCount: ready.length,
        alreadyExistsCount: alreadyExists.length,
        missingPdfCount: missingPdf.length,
      },
      ready,
      alreadyExists,
      missingPdf,
    };
  }

  async paperquaySyncFromZotero({
    dataDir = '',
    itemKeys = [],
    collectionKey = '',
    targetCategoryId = '',
    createCollectionCategory = true,
    allowWhileAppRunning = false,
  } = {}) {
    const guard = this.assertWritable(allowWhileAppRunning);
    const targetKeys = Array.isArray(itemKeys) ? itemKeys.map(cleanString).filter(Boolean) : [];
    const targetCollection = cleanString(collectionKey);

    let candidates = [];
    if (targetKeys.length > 0) {
      candidates = await this.zotero.getLocalItemsByKeys({ dataDir, itemKeys: targetKeys });
    } else if (targetCollection) {
      candidates = await this.zotero.listLocalCollectionItems({ dataDir, collectionKey: targetCollection });
    } else {
      throw new Error('Must provide either itemKeys or collectionKey to sync');
    }

    if (candidates.length === 0) {
      return {
        summary: {
          totalRequested: 0,
          importedCount: 0,
          duplicateCount: 0,
          missingPdfCount: 0,
          failedCount: 0,
        },
        importedPapers: [],
        duplicates: [],
        missingPdfs: [],
        errors: [],
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    }

    const store = this.getLibraryStore();
    try {
      const snapshot = store.load();
      const settings = snapshot.settings || {};
      const storageDir = settings.storageDir || path.join(this.appPaths.dataDir, 'paperquay-data');
      fs.mkdirSync(storageDir, { recursive: true });

      const wantedCategoryId = cleanString(targetCategoryId);
      if (wantedCategoryId) {
        const target = snapshot.categories.find((item) => item.id === wantedCategoryId);
        if (!target) throw new Error(`Category does not exist: ${wantedCategoryId}`);
        if (target.isSystem) throw new Error(`系统分类不能作为同步目标分类: ${target.name}`);
      }

      // Resolve Zotero collection membership so the MCP sync assigns the same
      // nested categories (and unfiled category) as the desktop import.
      let collections = [];
      const collectionKeysByIdentity = new Map();
      if (!wantedCategoryId && createCollectionCategory !== false) {
        collections = await this.zotero.listLocalCollections({ dataDir });
        if (targetCollection) {
          for (const item of candidates) {
            collectionKeysByIdentity.set(zoteroItemIdentity(item), [targetCollection]);
          }
        } else {
          for (const collection of collections) {
            const items = await this.zotero.listLocalCollectionItems({
              dataDir,
              collectionKey: collection.collectionKey,
            });
            for (const item of items) {
              const identity = zoteroItemIdentity(item);
              if (!identity) continue;
              const keys = collectionKeysByIdentity.get(identity) ?? [];
              if (!keys.includes(collection.collectionKey)) keys.push(collection.collectionKey);
              collectionKeysByIdentity.set(identity, keys);
            }
          }
        }
      }

      const candidatesWithMembership = candidates.map((item) => ({
        ...item,
        collectionKeys: collectionKeysByIdentity.get(zoteroItemIdentity(item)) ?? [],
      }));

      const categoryIdByCollectionKey = new Map();
      const categoryIdByPath = new Map();
      let unfiledCategoryId = null;

      if (!wantedCategoryId && createCollectionCategory !== false) {
        const plan = buildZoteroImportPlan({
          collections,
          items: candidatesWithMembership,
          existingCategories: snapshot.categories,
        });
        for (const [collectionKey, categoryId] of Object.entries(plan.categoryIdByCollectionKey)) {
          if (categoryId) categoryIdByCollectionKey.set(collectionKey, categoryId);
        }
        for (const [pathKey, categoryId] of Object.entries(plan.existingCategoryIdByPath)) {
          categoryIdByPath.set(pathKey, categoryId);
        }

        for (const entry of plan.categoriesToCreate) {
          const parentPathKey = zoteroCategoryPathKey(entry.parentPath);
          const parentId = entry.parentPath.length > 0 ? categoryIdByPath.get(parentPathKey) : null;
          if (entry.parentPath.length > 0 && !parentId) {
            throw new Error(`Zotero category parent does not exist: ${entry.parentPath.join(' / ')}`);
          }
          const existing = snapshot.categories.find((category) => (
            !category.isSystem
            && (category.parentId ?? null) === (parentId ?? null)
            && category.name.trim().toLowerCase() === entry.name.trim().toLowerCase()
          ));
          const category = existing ?? store.saveCategory({
            id: id('cat'),
            name: entry.name,
            parentId,
            sortOrder: snapshot.categories.filter((item) => (item.parentId ?? null) === (parentId ?? null)).length,
            isSystem: false,
            systemKey: null,
            createdAt: now(),
            updatedAt: now(),
          });
          if (!existing) snapshot.categories.push(category);
          const pathKey = zoteroCategoryPathKey([...entry.parentPath, entry.name]);
          categoryIdByPath.set(pathKey, category.id);
          if (entry.collectionKey) categoryIdByCollectionKey.set(entry.collectionKey, category.id);
        }

        if (plan.unfiledCategory) {
          unfiledCategoryId = plan.unfiledCategory.existingCategoryId
            ?? categoryIdByPath.get(zoteroCategoryPathKey([plan.unfiledCategory.name]))
            ?? null;
        }

        // Collections with identical names under the same parent share one category.
        for (const collection of collections) {
          if (categoryIdByCollectionKey.has(collection.collectionKey)) continue;
          const path = plan.categoryPathByCollectionKey[collection.collectionKey];
          const categoryId = path ? categoryIdByPath.get(zoteroCategoryPathKey(path)) : null;
          if (categoryId) categoryIdByCollectionKey.set(collection.collectionKey, categoryId);
        }
      }

      const resolvedCategoryId = wantedCategoryId
        || (targetCollection ? categoryIdByCollectionKey.get(targetCollection) ?? null : null);

      const categoryIdsForItem = (item) => {
        if (wantedCategoryId) return [wantedCategoryId];
        const keys = Array.isArray(item.collectionKeys) ? item.collectionKeys : [];
        const ids = keys
          .map((collectionKey) => categoryIdByCollectionKey.get(collectionKey))
          .filter(Boolean);
        if (ids.length > 0) return [...new Set(ids)];
        return unfiledCategoryId ? [unfiledCategoryId] : [];
      };

      const papers = [...snapshot.papers];
      const importedPapers = [];
      const duplicates = [];
      const missingPdfs = [];
      const errors = [];
      let assignmentsChanged = false;

      for (const item of candidatesWithMembership) {
        if (!item.localPdfPath || !fs.existsSync(item.localPdfPath)) {
          missingPdfs.push({
            itemKey: item.itemKey,
            title: item.title,
            reason: '本地无 PDF 附件',
          });
          continue;
        }

        let storedPath = null;
        try {
          const sourcePath = item.localPdfPath;
          if (!isPdf(sourcePath)) {
            missingPdfs.push({ itemKey: item.itemKey, title: item.title, reason: '附件非 PDF 文件' });
            continue;
          }

          const bytes = fs.readFileSync(sourcePath);
          const contentHash = hashBytes(bytes);
          const metadata = buildZoteroItemMetadata(item);
          const categoryIds = categoryIdsForItem(item);
          const duplicate = findDuplicatePaper({
            papers,
            contentHash,
            doi: metadata.doi,
            title: metadata.title,
          });

          if (duplicate) {
            const addedCategoryIds = categoryIds.filter(
              (categoryId) => !(duplicate.paper.categoryIds ?? []).includes(categoryId),
            );
            if (addedCategoryIds.length > 0) {
              duplicate.paper.categoryIds = [...(duplicate.paper.categoryIds ?? []), ...addedCategoryIds];
              duplicate.paper.updatedAt = Math.max(now(), Number(duplicate.paper.updatedAt || 0) + 1);
              store.savePaper(duplicate.paper);
              assignmentsChanged = true;
            }
            duplicates.push({
              itemKey: item.itemKey,
              title: item.title,
              existingPaperId: duplicate.paper.id,
              reason: '文献已在文库中存在',
              ...(addedCategoryIds.length > 0 ? { assignedCategoryIds: addedCategoryIds } : {}),
            });
            continue;
          }

          const paperId = id('paper');
          const attachmentId = id('att');
          const fileName = safeFileName(item.attachmentFilename || fileNameFromPath(sourcePath));
          const storedName = buildImportedAttachmentFileName({
            settings,
            paperId,
            attachmentId,
            fileName,
            metadata,
          });
          storedPath = path.join(storageDir, storedName);
          fs.copyFileSync(sourcePath, storedPath);

          const relativePath = path.relative(storageDir, storedPath);
          const stat = fs.statSync(storedPath);

          const paper = buildImportedPaperRecord({
            paperId,
            attachmentId,
            metadata,
            source: 'zotero',
            sortOrder: Math.min(0, ...papers.map((entry) => entry.sortOrder ?? 0)) - 1,
            categoryIds,
            attachment: {
              originalPath: sourcePath,
              storedPath,
              relativePath,
              fileName,
              fileSize: stat.size,
              contentHash,
            },
          });

          store.savePaper(paper);
          papers.push(paper);
          importedPapers.push({
            id: paper.id,
            title: paper.title,
            year: paper.year,
            doi: paper.doi,
            zoteroItemKey: item.itemKey,
            categoryId: categoryIds[0] ?? null,
            updatedAt: paper.updatedAt,
          });
        } catch (err) {
          if (storedPath) {
            try {
              fs.rmSync(storedPath, { force: true });
            } catch {}
          }
          errors.push({
            itemKey: item.itemKey,
            title: item.title,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (importedPapers.length > 0 || assignmentsChanged) this.markExternalWrite('library');

      return {
        summary: {
          totalRequested: candidates.length,
          importedCount: importedPapers.length,
          duplicateCount: duplicates.length,
          missingPdfCount: missingPdfs.length,
          failedCount: errors.length,
        },
        importedPapers,
        duplicates,
        missingPdfs,
        errors,
        categoryId: resolvedCategoryId,
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  // ---- 文库写入工具 ----
  // 写入语义与 electron/backend/libraryCommands.cjs 的对应命令保持一致，
  // 但不再全表重写：元数据/分类/附件/删除都是目标记录写 + 版本检查。

  // 写操作护栏：运行状态未知时默认拒绝。allowWhileAppRunning 是显式"受检并行写"开关：
  // 应用运行期间必须携带 expectedUpdatedAt/预览版本，冲突会被拒绝而不是静默覆盖。
  assertWritable(allowWhileAppRunning) {
    if (String(process.env.PAPERQUAY_MCP_WRITE || '').trim().toLowerCase() === 'off') {
      throw new Error('MCP write tools are disabled (PAPERQUAY_MCP_WRITE=off)');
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
        // 运行或状态未知时强制执行版本检查；只有确认未运行才保留旧客户端兼容路径。
        requireVersion: running !== false,
        warning: running === true
          ? '已显式允许在 PaperQuay 运行期间写入；这是受检并行写，版本冲突会拒绝并返回 PAPER_CONFLICT/NOTE_CONFLICT。'
          : running === null
            ? '无法确认 PaperQuay 是否正在运行；已按受检并行写处理，缺少版本会拒绝。'
            : null,
      };
    }

    if (running === true) {
      throw new Error(
        '检测到 PaperQuay 桌面应用正在运行，已拒绝写入。'
        + '如需并行写入，显式传入 allowWhileAppRunning: true，并携带 expectedUpdatedAt（或删除预览版本）；'
        + '版本冲突会拒绝，不会静默覆盖。'
        + '也可以先关闭 PaperQuay 再重试。',
      );
    }
    if (running === null) {
      throw new Error(
        '无法确认 PaperQuay 桌面应用是否正在运行，已保守拒绝写入。'
        + '请关闭可能运行的桌面实例后重试；若确认需要并行写，可显式传入 allowWhileAppRunning: true 并携带版本。',
      );
    }

    return { running: false, requireVersion: false, warning: null };
  }

  /** 提交后写外部写入标记，桌面应用据此刷新列表与编辑器。 */
  markExternalWrite(scope) {
    try {
      recordExternalWrite(this.appPaths.dataDir, scope, { source: 'mcp' });
    } catch (error) {
      console.error(`[PaperQuay MCP] Failed to record external ${scope} write:`, error);
      return false;
    }
    return true;
  }

  // 笔记库与文库不同：noteStore 逐条 SQL 写入而非全量重写，桌面应用不会
  // 静默覆盖外部写入。但应用内的笔记列表/编辑器持有内存快照，外部写入后
  // 界面需重新加载才能看到；因此仍走同一道「显式拒绝 + 可覆盖」护栏。
  withWritableNoteStore(mutator, { allowWhileAppRunning = false } = {}) {
    const guard = this.assertWritable(allowWhileAppRunning);
    const store = createNoteStore(this.appPaths);
    store.setMutationListener((note) => {
      require('../backend/noteEmbedding.cjs').enqueueExternalNote(this.appPaths, note);
    });
    try {
      const result = mutator(store, guard);
      if (guard.warning && result && typeof result === 'object' && !Array.isArray(result)) {
        return { ...result, warning: guard.warning };
      }
      return result;
    } finally {
      store.close();
    }
  }

  // ---- 笔记写入工具 ----
  // 复用 noteStore 写路径：FTS 同步、双链解析、标签归一化全部与桌面端一致。

  createNote({ title = '', content = '', tags = [], paperId = '', type = '', pageKind = '', folderId = '', allowWhileAppRunning = false } = {}) {
    const cleanTitle = cleanString(title);
    const cleanContent = typeof content === 'string' ? content : String(content ?? '');
    if (!cleanTitle && !cleanContent.trim()) {
      throw new Error('create_note requires a non-empty title or content');
    }
    const cleanTags = (Array.isArray(tags) ? tags : [])
      .map((tag) => cleanString(tag).replace(/^#/, ''))
      .filter(Boolean)
      .slice(0, 30);
    const noteType = cleanString(type);
    if (noteType && !['highlight', 'area', 'standalone', 'ai-chat'].includes(noteType)) {
      throw new Error(`Unsupported note type: ${noteType}`);
    }
    if (pageKind && !['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'].includes(pageKind)) {
      throw new Error(`Unsupported note page kind: ${pageKind}`);
    }
    return this.withWritableNoteStore((store) => {
      const library = this.getLibraryStore().load();
      const notes = store.listNotes({ includeDeleted: false });
      const note = store.createNote({
        paperId: cleanString(paperId) || 'global-notes',
        type: noteType || 'standalone',
        pageKind: pageKind || null,
        // 空标题保持空串，由 PaperQuay 界面按语言显示未命名笔记；
        // 不再把英文哨兵写进共享笔记库。
        title: cleanTitle || '',
        content: cleanContent,
        contentText: cleanContent,
        contentJson: parseMarkdownToTiptap(cleanContent, {
          papers: Array.isArray(library?.papers) ? library.papers : [],
          notes,
        }),
        contentHtml: null,
        tags: cleanTags,
        folderId: cleanString(folderId) || null,
        assertPaperExists: (targetPaperId) => this.paperExists(targetPaperId),
      });
      this.markExternalWrite('notes');
      return { note: slimNote(note), noteId: note.id, updatedAt: note.updatedAt };
    }, { allowWhileAppRunning });
  }

  updateNote({
    noteId = '',
    title,
    content,
    contentJson,
    tags,
    pageKind,
    folderId,
    paperId,
    expectedUpdatedAt,
    allowWhileAppRunning = false,
  } = {}) {
    const idValue = cleanString(noteId);
    if (!idValue) throw new Error('update_note requires noteId');
    if (typeof content === 'string' && contentJson !== undefined) {
      throw new Error('update_note accepts either content (Markdown) or contentJson (structured Tiptap JSON), not both');
    }
    if (contentJson !== undefined && (
      !contentJson
      || typeof contentJson !== 'object'
      || contentJson.type !== 'doc'
      || !Array.isArray(contentJson.content)
    )) {
      throw new Error('update_note contentJson must be a Tiptap doc object with a content array');
    }
    const patch = {};
    if (typeof title === 'string') patch.title = title;
    if (typeof content === 'string') {
      patch.content = content;
      patch.contentText = content;
      // Markdown is parsed at the write boundary so the stored JSON remains authoritative.
      patch.contentHtml = null;
    }
    if (contentJson !== undefined) {
      // 结构化正文直接写入；contentText 由 noteStore 从 JSON 派生，避免两份正文漂移。
      patch.contentJson = contentJson;
      patch.content = '';
      patch.contentText = null;
      patch.contentHtml = null;
    }
    if (Array.isArray(tags)) {
      patch.tags = tags.map((tag) => cleanString(tag).replace(/^#/, '')).filter(Boolean).slice(0, 30);
    }
    if (typeof pageKind === 'string') {
      if (pageKind && !['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'].includes(pageKind)) {
        throw new Error(`Unsupported note page kind: ${pageKind}`);
      }
      patch.pageKind = pageKind || null;
    }
    // 传空字符串表示移动到「未分类」。
    if (typeof folderId === 'string') {
      patch.folderId = cleanString(folderId) || null;
    }
    if (typeof paperId === 'string') {
      patch.paperId = cleanString(paperId) || 'global-notes';
    }
    if (Object.keys(patch).length === 0) {
      throw new Error('update_note requires at least one of title, content, contentJson, tags, pageKind, folderId, paperId');
    }
    return this.withWritableNoteStore((store, guard) => {
      const existing = store.getNote({ id: idValue });
      if (!existing) throw new Error(`Note does not exist: ${idValue}`);
      assertRecordVersion('note', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));

      const existingAnchorIds = (Array.isArray(existing.anchors) ? existing.anchors : [])
        .map((anchor) => cleanString(anchor?.id))
        .filter(Boolean);

      if (typeof content === 'string' && existingAnchorIds.length > 0) {
        // 锚点块和原文快照无法从 Markdown 重建：正文更新必须保留每个已有锚点链接。
        const missingAnchorIds = existingAnchorIds
          .filter((anchorId) => !content.includes(`paperquay://anchor/${anchorId}`));
        if (missingAnchorIds.length > 0) {
          const error = new Error(
            `NOTE_ANCHOR_MISSING: content is missing anchors ${missingAnchorIds.join(', ')}. `
            + 'Keep each anchor link (paperquay://anchor/<id>), or update only title/tags/folder/pageKind.',
          );
          error.code = 'NOTE_ANCHOR_MISSING';
          error.details = { noteId: idValue, missingAnchorIds, retry: 'preserve-anchors' };
          throw error;
        }
      }

      if (contentJson !== undefined && existingAnchorIds.length > 0) {
        const nextAnchorIds = extractNoteAnchorIds(contentJson);
        const missingAnchorIds = existingAnchorIds.filter((anchorId) => !nextAnchorIds.has(anchorId));
        if (missingAnchorIds.length > 0) {
          const error = new Error(
            `NOTE_ANCHOR_MISSING: contentJson is missing anchors ${missingAnchorIds.join(', ')}. `
            + 'Keep every noteAnchorBlock/noteAnchorLink, or update only title/tags/folder/pageKind.',
          );
          error.code = 'NOTE_ANCHOR_MISSING';
          error.details = { noteId: idValue, missingAnchorIds, retry: 'preserve-anchors' };
          throw error;
        }
      }

      const library = this.getLibraryStore().load();
      if (typeof content === 'string') {
        patch.contentJson = parseMarkdownToTiptap(content, {
          papers: Array.isArray(library?.papers) ? library.papers : [],
          notes: store.listNotes({ includeDeleted: false }),
          anchors: existing.anchors ?? [],
        });
      }
      const note = store.updateNote({
        id: idValue,
        patch,
        ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
          ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
          : {}),
        assertPaperExists: (targetPaperId) => this.paperExists(targetPaperId),
      });
      this.markExternalWrite('notes');
      return { note: slimNote(note), noteId: note.id, updatedAt: note.updatedAt };
    }, { allowWhileAppRunning });
  }

  deleteNote({ noteId = '', expectedUpdatedAt, allowWhileAppRunning = false } = {}) {
    const idValue = cleanString(noteId);
    if (!idValue) throw new Error('delete_note requires noteId');
    return this.withWritableNoteStore((store, guard) => {
      const existing = store.getNote({ id: idValue });
      if (!existing) throw new Error(`Note does not exist: ${idValue}`);
      assertRecordVersion('note', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
      const result = store.deleteNote({
        id: idValue,
        ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
          ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
          : {}),
      });
      this.markExternalWrite('notes');
      return {
        deleted: true,
        noteId: idValue,
        title: existing.title,
        updatedAt: result?.deletedAt ?? Date.now(),
      };
    }, { allowWhileAppRunning });
  }


  resolveMineruCacheDir() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.appPaths.configPath, 'utf8'));
      const configured = cleanString(raw?.settings?.mineruCacheDir);
      if (configured) return configured;
    } catch {}
    return path.join(this.appPaths.dataDir, '.mineru-cache');
  }

  /** 按 paperId + blockId 读取 MinerU 图表资产；pageIndex 仅作回退定位。 */
  readPaperFigure({ paperId = '', blockId = '', pageIndex = null, pageNumber = null } = {}) {
    const targetId = cleanString(paperId);
    if (!targetId) throw new Error('paperId is required');
    const wantedBlockId = cleanString(blockId);
    const hasPageIndex = pageIndex !== null && pageIndex !== undefined;
    const hasPageNumber = pageNumber !== null && pageNumber !== undefined;
    if (hasPageIndex && (!Number.isSafeInteger(pageIndex) || pageIndex < 0)) throw new Error('pageIndex must be a non-negative integer');
    if (hasPageNumber && (!Number.isSafeInteger(pageNumber) || pageNumber < 1)) throw new Error('pageNumber must be a positive integer');
    if (hasPageIndex && hasPageNumber && pageNumber !== pageIndex + 1) throw new Error('pageNumber must equal pageIndex + 1');
    const wantedPage = hasPageNumber ? pageNumber - 1 : hasPageIndex ? pageIndex : null;
    if (!wantedBlockId && wantedPage === null) {
      throw new Error('read_paper_figure requires blockId, pageIndex, or pageNumber');
    }

    const details = this.getPaperDetails({ paperId: targetId });
    if (!details) throw new Error(`Paper does not exist: ${targetId}`);

    const cacheRoot = this.resolveMineruCacheDir();
    const { located, cacheDir } = locateMineruFigureBlock({
      cacheRoot,
      paperId: targetId,
      paperTitle: details.title,
      blockId: wantedBlockId,
      pageIndex: wantedPage,
    });

    if (!located) {
      return {
        paperId: targetId,
        blockId: wantedBlockId || null,
        pageIndex: wantedPage,
        pageNumber: wantedPage == null ? null : wantedPage + 1,
        found: false,
        reason: 'No matching MinerU block was found in the cached content list.',
        title: details.title,
      };
    }

    const type = cleanString(located.block.type) || 'text';
    const evidenceKind = type === 'table' ? 'table' : type === 'image' || type === 'chart' ? 'image' : 'text';
    const computedBlockId = `page-${located.pageIndex + 1}-block-${located.blockIndex + 1}`;
    const caption = blockCaptionText(located.block);
    const base = {
      paperId: targetId,
      paperTitle: details.title,
      blockId: computedBlockId,
      pageIndex: located.pageIndex,
      pageNumber: located.pageIndex == null ? null : located.pageIndex + 1,
      type,
      evidenceKind,
      caption,
      found: true,
    };

    if (type === 'table') {
      const content = located.block.content && typeof located.block.content === 'object' ? located.block.content : {};
      const tableText = stripHtmlText(content.html ?? content.table_body ?? '');
      return {
        ...base,
        imageAvailable: false,
        tableText: tableText.slice(0, 20_000),
        note: 'Table evidence is returned as structured text; no image binary is attached.',
      };
    }

    const assetPath = blockAssetPath(located.block);
    if (!assetPath) {
      return {
        ...base,
        imageAvailable: false,
        note: 'This block has no MinerU image asset; only the caption and metadata are available.',
      };
    }

    const resolvedAsset = resolveMineruFigureAsset(cacheDir, assetPath);
    if (resolvedAsset.reason === 'invalid') {
      return {
        ...base,
        imageAvailable: false,
        note: 'The MinerU image asset path is invalid or outside the MinerU cache directory; only the caption and metadata are available.',
      };
    }
    if (resolvedAsset.reason === 'missing') {
      return {
        ...base,
        imageAvailable: false,
        note: 'The cached MinerU image file is missing; only the caption and metadata are available.',
      };
    }

    const absolutePath = resolvedAsset.path;
    let stat;
    try {
      stat = fs.statSync(absolutePath);
    } catch {
      return {
        ...base,
        imageAvailable: false,
        note: 'The cached MinerU image file is missing; only the caption and metadata are available.',
      };
    }

    if (!stat.isFile() || stat.size <= 0) {
      return { ...base, imageAvailable: false, note: 'The cached MinerU image file is empty or invalid.' };
    }

    if (stat.size > MAX_FIGURE_IMAGE_BYTES) {
      return {
        ...base,
        imageAvailable: false,
        imageBytes: stat.size,
        note: `Image exceeds the ${MAX_FIGURE_IMAGE_BYTES} byte transfer limit; only metadata and caption are returned.`,
      };
    }

    let base64;
    try {
      base64 = fs.readFileSync(absolutePath).toString('base64');
    } catch {
      return { ...base, imageAvailable: false, note: 'Failed to read the cached MinerU image file.' };
    }

    return {
      ...base,
      imageAvailable: true,
      mimeType: imageMimeType(absolutePath),
      imageBytes: stat.size,
      base64,
    };
  }

  listNoteTags({ paperId = '' } = {}) {
    // 读工具不建库：notes 库缺失时按空结果返回，避免 MCP 探测改变磁盘状态。
    const db = this.getNotesDb();
    if (!db) return { tags: [], total: 0 };
    try {
      const tags = queryNoteTags(db, { paperId: cleanString(paperId) });
      return { tags, total: tags.length };
    } finally {
      db.close();
    }
  }

  // ---- 笔记文件夹工具 ----
  // 文件夹树已入库（note_folders 表），外部 agent 可与桌面端维护同一套组织结构。

  listNoteFolders() {
    const db = this.getNotesDb();
    if (!db) return { folders: [], total: 0 };
    try {
      const folders = queryNoteFolders(db);
      return { folders, total: folders.length };
    } finally {
      db.close();
    }
  }

  createNoteFolder({ name = '', parentId = '', allowWhileAppRunning = false } = {}) {
    const cleanName = cleanString(name);
    if (!cleanName) throw new Error('create_note_folder requires a non-empty name');
    return this.withWritableNoteStore((store) => {
      const folder = store.createFolder({ name: cleanName, parentId: cleanString(parentId) || null });
      this.markExternalWrite('notes');
      return { folder, folderId: folder.id, updatedAt: folder.updatedAt };
    }, { allowWhileAppRunning });
  }

  renameNoteFolder({
    folderId = '',
    name = '',
    expectedUpdatedAt,
    allowWhileAppRunning = false,
  } = {}) {
    const idValue = cleanString(folderId);
    const cleanName = cleanString(name);
    if (!idValue) throw new Error('rename_note_folder requires folderId');
    if (!cleanName) throw new Error('rename_note_folder requires a non-empty name');
    return this.withWritableNoteStore((store, guard) => {
      const existing = store.listFolders().find((folder) => folder.id === idValue);
      if (!existing) throw new Error(`Folder does not exist: ${idValue}`);
      assertRecordVersion('folder', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
      const folder = store.renameFolder({
        id: idValue,
        name: cleanName,
        ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
          ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
          : {}),
      });
      this.markExternalWrite('notes');
      return { folder, folderId: folder.id, updatedAt: folder.updatedAt };
    }, { allowWhileAppRunning });
  }

  deleteNoteFolder({
    folderId = '',
    expectedUpdatedAt,
    expectedFolderVersions,
    allowWhileAppRunning = false,
  } = {}) {
    const idValue = cleanString(folderId);
    if (!idValue) throw new Error('delete_note_folder requires folderId');
    return this.withWritableNoteStore((store, guard) => {
      const folders = store.listFolders();
      const existing = folders.find((folder) => folder.id === idValue);
      if (!existing) throw new Error(`Folder does not exist: ${idValue}`);
      assertRecordVersion('folder', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
      if (isVersionRequiredWrite(guard) && !expectedFolderVersions) {
        const error = new Error(
          'delete_note_folder requires expectedFolderVersions while PaperQuay is running. '
          + 'Read list_note_folders first and pass every affected folder version.',
        );
        error.code = 'NOTE_CONFLICT';
        error.details = { folderId: idValue, reason: 'missing-version-snapshot', retry: 're-read' };
        throw error;
      }
      const result = store.deleteFolder({
        id: idValue,
        ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
          ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
          : {}),
        ...(expectedFolderVersions && typeof expectedFolderVersions === 'object'
          ? { expectedFolderVersions }
          : {}),
      });
      this.markExternalWrite('notes');
      return {
        deleted: true,
        deletedFolderIds: result.deletedFolderIds,
        affectedNoteIds: result.affectedNoteIds ?? [],
        notes: result.notes ?? [],
      };
    }, { allowWhileAppRunning });
  }

  // 只读：列出全部分类（含系统分类）及文献计数，供写工具发现 categoryId。
  listCategories() {
    if (!fs.existsSync(this.appPaths.libraryDatabasePath)) {
      return {
        categories: [],
        total: 0,
        message: `Library database not found at: ${this.appPaths.libraryDatabasePath}`,
      };
    }
    const store = this.getLibraryStore();
    try {
      const categories = store.listCategoriesWithCounts().map((category) => ({
        id: category.id,
        name: category.name,
        parentId: category.parentId ?? null,
        sortOrder: category.sortOrder ?? 0,
        isSystem: Boolean(category.isSystem),
        systemKey: category.systemKey ?? null,
        paperCount: category.paperCount ?? 0,
        updatedAt: category.updatedAt ?? null,
      }));
      return { categories, total: categories.length };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  // 与 library_import_pdfs 对齐：查重（contentHash，另加元数据 DOI/标题）→ 复制/移动/引用 → 建记录。
  // 目标记录写：每篇文献单独 UPSERT，不再全表重写；文件先复制到受管目录再提交数据库，
  // move 模式只在数据库提交成功后删除源文件。重复文献只返回 existingPaperId，不改动已有分类。
  importPdfs({
    paths = [],
    metadata = {},
    targetCategoryId = '',
    categoryName = '',
    importMode = '',
    allowWhileAppRunning = false,
  } = {}) {
    const sourcePaths = (Array.isArray(paths) ? paths : []).map(cleanString).filter(Boolean);
    if (sourcePaths.length === 0) {
      throw new Error('paths must be a non-empty array of local PDF file paths');
    }
    const metadataByPath = metadata && typeof metadata === 'object' ? metadata : {};
    const wantedCategoryId = cleanString(targetCategoryId);
    const wantedCategoryName = cleanString(categoryName);
    if (wantedCategoryId && wantedCategoryName) {
      throw new Error('targetCategoryId and categoryName are mutually exclusive');
    }
    const mode = cleanString(importMode).toLowerCase();
    if (mode && !['copy', 'move', 'keep'].includes(mode)) {
      throw new Error(`importMode must be one of: copy, move, keep (got: ${importMode})`);
    }

    const guard = this.assertWritable(allowWhileAppRunning);
    const store = this.getLibraryStore();
    try {
      const snapshot = store.load();
      const settings = snapshot.settings || {};
      const storageDir = settings.storageDir || path.join(this.appPaths.dataDir, 'paperquay-data');
      fs.mkdirSync(storageDir, { recursive: true });

      let resolvedCategoryId = null;
      if (wantedCategoryId) {
        const target = snapshot.categories.find((item) => item.id === wantedCategoryId);
        if (!target) throw new Error(`Category does not exist: ${wantedCategoryId}`);
        if (target.isSystem) {
          throw new Error(`系统分类由应用自动维护，不能作为导入目标分类: ${target.name} (${wantedCategoryId})`);
        }
        resolvedCategoryId = target.id;
      } else if (wantedCategoryName) {
        const existing = snapshot.categories.find(
          (item) => !item.isSystem && item.parentId === null
            && item.name.toLowerCase() === wantedCategoryName.toLowerCase(),
        );
        if (existing) {
          resolvedCategoryId = existing.id;
        } else {
          const category = store.saveCategory({
            id: id('cat'),
            name: wantedCategoryName,
            parentId: null,
            sortOrder: snapshot.categories.filter((item) => item.parentId === null && !item.isSystem).length,
            isSystem: false,
            systemKey: null,
            createdAt: now(),
            updatedAt: now(),
          });
          snapshot.categories.push(category);
          resolvedCategoryId = category.id;
        }
      }

      const effectiveMode = mode || settings.importMode || 'copy';
      const papers = [...snapshot.papers];
      const imported = [];
      const duplicates = [];
      const errors = [];

      for (const sourcePath of sourcePaths) {
        let storedPath = null;
        let movedFromSource = false;
        try {
          if (!isPdf(sourcePath)) throw new Error('Only PDF files can be imported');
          if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
            throw new Error(`File not found: ${sourcePath}`);
          }

          const bytes = fs.readFileSync(sourcePath);
          const contentHash = hashBytes(bytes);
          const itemMeta = metadataByPath[sourcePath] && typeof metadataByPath[sourcePath] === 'object'
            ? metadataByPath[sourcePath]
            : {};

          const duplicate = findDuplicatePaper({
            papers,
            contentHash,
            doi: itemMeta.doi,
            title: itemMeta.title,
          });

          if (duplicate) {
            // 分类变更必须走带版本检查的 set_paper_categories，这里不隐式补挂。
            duplicates.push({
              sourcePath,
              existingPaperId: duplicate.paper.id,
              title: duplicate.paper.title,
              reason: '文献已在文库中存在（内容哈希/DOI/标题匹配）',
            });
            continue;
          }

          const paperId = id('paper');
          const attachmentId = id('att');
          const fileName = safeFileName(fileNameFromPath(sourcePath));
          storedPath = sourcePath;
          let relativePath = null;
          if (effectiveMode !== 'keep') {
            const storedName = buildImportedAttachmentFileName({
              settings,
              paperId,
              attachmentId,
              fileName,
              metadata: itemMeta,
            });
            storedPath = path.join(storageDir, storedName);
            fs.copyFileSync(sourcePath, storedPath);
            relativePath = path.relative(storageDir, storedPath);
          }
          const stat = fs.statSync(storedPath);

          const paper = buildImportedPaperRecord({
            paperId,
            attachmentId,
            metadata: itemMeta,
            source: 'local',
            sortOrder: Math.min(0, ...papers.map((item) => item.sortOrder ?? 0)) - 1,
            categoryIds: resolvedCategoryId ? [resolvedCategoryId] : [],
            attachment: {
              originalPath: sourcePath,
              storedPath,
              relativePath,
              fileName,
              fileSize: stat.size,
              contentHash,
            },
          });

          store.savePaper(paper);
          papers.push(paper);
          if (effectiveMode === 'move' && storedPath !== sourcePath) {
            try {
              fs.unlinkSync(sourcePath);
              movedFromSource = true;
            } catch (error) {
              errors.push({
                sourcePath,
                error: `Imported but could not remove the source file: ${error instanceof Error ? error.message : String(error)}`,
                importedPaperId: paperId,
                partial: true,
              });
            }
          }
          imported.push({
            id: paperId,
            title: paper.title,
            sourcePath,
            storedPath,
            categoryId: resolvedCategoryId,
            updatedAt: paper.updatedAt,
          });
        } catch (error) {
          if (storedPath && storedPath !== sourcePath && !movedFromSource) {
            try {
              fs.rmSync(storedPath, { force: true });
            } catch {}
          }
          errors.push({
            sourcePath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (imported.length > 0) this.markExternalWrite('library');

      return {
        summary: {
          totalRequested: sourcePaths.length,
          importedCount: imported.length,
          duplicateCount: duplicates.length,
          failedCount: errors.filter((error) => error.partial !== true).length,
          partialFailureCount: errors.filter((error) => error.partial === true).length,
        },
        imported,
        duplicates,
        errors,
        categoryId: resolvedCategoryId,
        importMode: effectiveMode,
        ...(errors.some((error) => error.partial === true) ? { partialFailure: true } : {}),
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  // 与 library_update_paper 对齐的元数据白名单更新；未知字段显式拒绝。
  // 目标记录写 + 乐观并发检查：应用运行时缺版本直接拒绝，版本变化返回 PAPER_CONFLICT。
  updatePaper({ paperId, expectedUpdatedAt, allowWhileAppRunning = false, ...patch } = {}) {
    const targetId = cleanString(paperId);
    if (!targetId) throw new Error('paperId is required');
    const specialFields = ['keywords', 'authors', 'tags', 'isFavorite'];
    const unknown = Object.keys(patch).filter(
      (key) => !UPDATABLE_PAPER_FIELDS.includes(key) && !specialFields.includes(key),
    );
    if (unknown.length > 0) {
      throw new Error(
        `Unsupported update fields: ${unknown.join(', ')}. `
        + `Updatable fields: ${[...UPDATABLE_PAPER_FIELDS, ...specialFields].join(', ')}`,
      );
    }
    if (Object.keys(patch).length === 0) throw new Error('No fields to update');

    const guard = this.assertWritable(allowWhileAppRunning);
    const store = this.getLibraryStore();
    try {
      const updated = store.applyPaperChange({
        paperId: targetId,
        expectedUpdatedAt,
        requireVersion: isVersionRequiredWrite(guard),
        change(paper) {
          applyPaperMetadataPatch(paper, patch);
        },
      });
      this.markExternalWrite('library');

      return {
        paper: {
          id: updated.id,
          title: updated.title,
          titleZh: updated.titleZh ?? null,
          year: updated.year ?? null,
          doi: updated.doi ?? null,
          categoryIds: updated.categoryIds ?? [],
          updatedAt: updated.updatedAt,
        },
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  // 批量分配/移除/重设非系统分类。系统分类由应用维护，显式拒绝。
  // 每篇文献可携带预期版本（expectedUpdatedAt: number 或 {paperId: updatedAt}）；
  // 任一冲突则整批拒绝，不会留下部分写入。
  setPaperCategories({
    paperIds = [],
    add = [],
    remove = [],
    replace,
    expectedUpdatedAt,
    allowWhileAppRunning = false,
  } = {}) {
    const ids = (Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean);
    if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
    const cleanIdList = (value) => (Array.isArray(value) ? value.map(cleanString).filter(Boolean) : []);
    const addIds = cleanIdList(add);
    const removeIds = cleanIdList(remove);
    const replaceIds = replace === undefined ? null : cleanIdList(replace);
    if (replaceIds && (addIds.length > 0 || removeIds.length > 0)) {
      throw new Error('replace cannot be combined with add/remove');
    }
    if (!replaceIds && addIds.length === 0 && removeIds.length === 0) {
      throw new Error('Provide add, remove, or replace with at least one category ID');
    }

    const guard = this.assertWritable(allowWhileAppRunning);
    const expectedVersions = readExpectedVersions(expectedUpdatedAt, ids);
    const store = this.getLibraryStore();
    try {
      const categories = store.listCategoriesWithCounts();
      const requestedIds = [...new Set(replaceIds ?? [...addIds, ...removeIds])];
      for (const categoryId of requestedIds) {
        const category = categories.find((item) => item.id === categoryId);
        if (!category) throw new Error(`Category does not exist: ${categoryId}`);
        if (category.isSystem) {
          throw new Error(`系统分类不可手动分配: ${category.name} (${categoryId})。收藏请使用 update_paper 的 isFavorite 字段。`);
        }
      }

      const updated = store.applyPaperChanges({
        requireVersion: isVersionRequiredWrite(guard),
        changes: ids.map((targetId) => ({
          paperId: targetId,
          expectedUpdatedAt: expectedVersions?.get(targetId),
          change(paper) {
            let next = replaceIds ? [...replaceIds] : [...(paper.categoryIds || [])];
            for (const categoryId of addIds) {
              if (!next.includes(categoryId)) next.push(categoryId);
            }
            next = next.filter((categoryId) => !removeIds.includes(categoryId));
            paper.categoryIds = next;
          },
        })),
      }).map((paper) => ({
        id: paper.id,
        title: paper.title,
        categoryIds: paper.categoryIds ?? [],
        updatedAt: paper.updatedAt,
      }));
      this.markExternalWrite('library');

      return { updated, total: updated.length, ...(guard.warning ? { warning: guard.warning } : {}) };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  // 分类管理：create / rename / move / delete。delete 与应用一致级联删除子孙分类，
  // 文献仅解除关联，不删除文献本身。系统分类显式拒绝修改/删除。
  // rename/move 使用目标分类 expectedUpdatedAt；级联删除校验目标与全部受影响分类版本。
  manageCategory({
    action,
    categoryId = '',
    name = '',
    parentId,
    sortOrder,
    expectedUpdatedAt,
    expectedCategoryVersions,
    allowWhileAppRunning = false,
  } = {}) {
    const op = cleanString(action);
    if (!['create', 'rename', 'move', 'delete'].includes(op)) {
      throw new Error(`action must be one of: create, rename, move, delete (got: ${action})`);
    }

    const guard = this.assertWritable(allowWhileAppRunning);
    const requireVersion = isVersionRequiredWrite(guard);
    const store = this.getLibraryStore();
    try {
      const categories = store.listCategoriesWithCounts();

      if (op === 'create') {
        const categoryName = cleanString(name);
        if (!categoryName) throw new Error('name is required for create');
        let parent = null;
        const wantedParentId = cleanString(parentId);
        if (wantedParentId) {
          parent = categories.find((item) => item.id === wantedParentId) || null;
          if (!parent) throw new Error(`Parent category does not exist: ${wantedParentId}`);
          if (parent.isSystem) throw new Error('系统分类不能作为父级分类');
        }
        const category = {
          id: id('cat'),
          name: categoryName,
          parentId: parent ? parent.id : null,
          sortOrder: categories.filter(
            (item) => (item.parentId ?? null) === (parent ? parent.id : null) && !item.isSystem,
          ).length,
          isSystem: false,
          systemKey: null,
          createdAt: now(),
          updatedAt: now(),
        };
        const saved = store.saveCategory(category);
        this.markExternalWrite('library');
        return { category: saved, ...(guard.warning ? { warning: guard.warning } : {}) };
      }

      const target = categories.find((item) => item.id === cleanString(categoryId));
      if (!target) throw new Error(`Category does not exist: ${categoryId}`);
      if (target.isSystem) throw new Error('系统分类不能修改或删除');

      if (op === 'rename') {
        const nextName = cleanString(name);
        if (!nextName) throw new Error('name is required for rename');
        const saved = store.saveCategory(
          { ...target, name: nextName },
          { expectedUpdatedAt, requireVersion },
        );
        this.markExternalWrite('library');
        return { category: saved, ...(guard.warning ? { warning: guard.warning } : {}) };
      }

      if (op === 'move') {
        const nextParentId = cleanString(parentId) || null;
        if (nextParentId) {
          if (nextParentId === target.id) throw new Error('分类不能移动到自身之下');
          const parent = categories.find((item) => item.id === nextParentId);
          if (!parent) throw new Error(`Parent category does not exist: ${nextParentId}`);
          if (parent.isSystem) throw new Error('系统分类不能作为父级分类');
          // 环检测：目标父级不能位于 target 的子树内
          const seen = new Set([target.id]);
          let cursor = parent;
          while (cursor) {
            if (seen.has(cursor.id)) throw new Error('分类不能移动到其子分类之下');
            seen.add(cursor.id);
            cursor = categories.find((item) => item.id === cursor.parentId) || null;
          }
        }
        const saved = store.saveCategory(
          {
            ...target,
            parentId: nextParentId,
            sortOrder: sortOrder != null ? sortOrder : target.sortOrder,
          },
          { expectedUpdatedAt, requireVersion },
        );
        this.markExternalWrite('library');
        return { category: saved, ...(guard.warning ? { warning: guard.warning } : {}) };
      }

      // delete：级联收集子孙分类，文献解除关联（与 library_delete_category 一致）
      const removeIds = new Set([target.id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const category of categories) {
          if (category.parentId && removeIds.has(category.parentId) && !removeIds.has(category.id)) {
            removeIds.add(category.id);
            changed = true;
          }
        }
      }

      const versions = {};
      for (const category of categories) {
        if (!removeIds.has(category.id)) continue;
        const supplied = expectedCategoryVersions && typeof expectedCategoryVersions === 'object'
          ? expectedCategoryVersions[category.id]
          : undefined;
        if (supplied !== undefined && supplied !== null) versions[category.id] = Number(supplied);
      }
      // 目标分类必须提供版本（应用运行时）；未提供子孙快照时只校验目标版本。
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null) {
        versions[target.id] = Number(expectedUpdatedAt);
      }

      const result = store.deleteCategories({
        categoryIds: [...removeIds],
        expectedVersions: Object.keys(versions).length > 0 ? versions : null,
        requireVersion,
      });
      this.markExternalWrite('library');

      return {
        deletedCategoryIds: [...removeIds],
        affectedCategoryCount: removeIds.size,
        affectedPaperCount: result.affectedPaperIds.length,
        affectedPaperIds: result.affectedPaperIds,
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  /**
   * 删除预览（只读）：列出目标文献的版本、附件与将删除/保留的文件。
   * 确认删除时把 previewVersion 传回 delete_papers，同一事务校验文献与附件状态。
   */
  previewDeletePapers({ paperIds = [], deleteFiles = false, deleteFilePaperIds = [] } = {}) {
    const ids = (Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean);
    if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
    const explicitFileIds = (Array.isArray(deleteFilePaperIds) ? deleteFilePaperIds : [])
      .map(cleanString).filter(Boolean);
    const unknownFileIds = explicitFileIds.filter((paperId) => !ids.includes(paperId));
    if (unknownFileIds.length > 0) {
      throw new Error(`deleteFilePaperIds must be a subset of paperIds: ${unknownFileIds.join(', ')}`);
    }

    // 预览是只读操作：库缺失时返回空预览，存在时用只读连接，绝不触发建库/迁移。
    const db = openReadOnlyDb(this.appPaths.libraryDatabasePath);
    if (!db) {
      return {
        previewVersion: '',
        papers: [],
        summary: {
          paperCount: 0,
          attachmentCount: 0,
          fileCount: 0,
          sharedFileCount: 0,
          unmanagedFileCount: 0,
        },
        files: [],
        sharedFiles: [],
        unmanagedFiles: [],
        message: `Library database not found at: ${this.appPaths.libraryDatabasePath}`,
      };
    }
    try {
      const settings = loadLibrarySettingsFromDb(db);
      const papers = ids.map((paperId) => {
        const paper = getPaperFromDb(db, paperId);
        if (!paper) throw new Error(`Paper does not exist: ${paperId}`);
        return paper;
      });
      return this.describeDeletePreview({
        papers,
        settings,
        findAttachmentsByStoredPath: (storedPath) => findAttachmentsByStoredPathInDb(db, storedPath),
        deleteFiles: deleteFiles === true,
        deleteFilePaperIds: explicitFileIds,
      });
    } finally {
      db.close();
    }
  }

  describeDeletePreview({ papers: sourcePapers, settings, findAttachmentsByStoredPath, deleteFiles, deleteFilePaperIds }) {
    const explicitFileIds = new Set(deleteFilePaperIds);
    const papers = [];
    const sharedFiles = [];
    const unmanagedFiles = [];
    const filesToDelete = new Map();

    for (const paper of sourcePapers) {
      const attachments = (paper.attachments || []).map((attachment) => {
        const references = findAttachmentsByStoredPath(attachment.storedPath || '');
        const shared = references.some((entry) => entry.id !== attachment.id);
        const managed = attachment.storedPath ? isRealManagedFilePathSync(attachment.storedPath, settings) : false;
        const selectedForRemoval = deleteFiles === true || explicitFileIds.has(paper.id);
        const willDelete = selectedForRemoval && !shared && managed;
        if (shared && attachment.storedPath) {
          sharedFiles.push({ paperId: paper.id, attachmentId: attachment.id, storedPath: attachment.storedPath });
        } else if (selectedForRemoval && attachment.storedPath && !managed) {
          unmanagedFiles.push({ paperId: paper.id, attachmentId: attachment.id, storedPath: attachment.storedPath });
        }
        if (willDelete && attachment.storedPath) {
          filesToDelete.set(attachment.storedPath, { path: attachment.storedPath, paperId: paper.id, attachmentId: attachment.id });
        }
        return {
          id: attachment.id,
          kind: attachment.kind || 'pdf',
          fileName: attachment.fileName ?? null,
          storedPath: attachment.storedPath ?? null,
          fileSize: attachment.fileSize ?? 0,
          missing: Boolean(attachment.missing),
          shared,
          managed,
          willDelete,
        };
      });
      papers.push({
        paperId: paper.id,
        title: paper.title,
        updatedAt: paper.updatedAt,
        attachments,
      });
    }

    const files = [...filesToDelete.values()];
    const previewVersion = hashBytes(Buffer.from(JSON.stringify({
      papers: papers.map((paper) => ({
        paperId: paper.paperId,
        updatedAt: paper.updatedAt,
        attachments: paper.attachments.map((attachment) => ({
          id: attachment.id,
          kind: attachment.kind,
          fileSize: attachment.fileSize,
          missing: attachment.missing,
          storedPath: attachment.storedPath,
        })),
      })),
      deleteFiles,
      deleteFilePaperIds: [...explicitFileIds].sort(),
    })));

    return {
      previewVersion,
      papers,
      summary: {
        paperCount: papers.length,
        attachmentCount: papers.reduce((count, paper) => count + paper.attachments.length, 0),
        fileCount: files.length,
        sharedFileCount: sharedFiles.length,
        unmanagedFileCount: unmanagedFiles.length,
      },
      files,
      sharedFiles,
      unmanagedFiles,
    };
  }

  /**
   * MCP 删除文献时同步清理 RAG 索引；否则已删除论文会继续被
   * search_knowledge_base / read_paper_content 命中。
   */
  removeRagIndexes(paperIds) {
    const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean))];
    if (ids.length === 0 || !fs.existsSync(this.appPaths.ragDatabasePath)) {
      return;
    }

    let ragStore = null;
    try {
      const { createRagStore } = require('../backend/ragStore.cjs');
      ragStore = createRagStore(this.appPaths);
      for (const paperId of ids) {
        ragStore.removeDocumentIndex({ documentKey: paperId });
      }
    } catch (error) {
      console.warn('[paperquay-mcp] Failed to remove RAG indexes for deleted papers.', error);
    } finally {
      try {
        ragStore?.close();
      } catch {}
    }
  }

  // 删除文献记录；deleteFilePaperIds（或 deleteFiles=true）时删除库内受管且未被共用的附件文件。
  // 受检并行写：应用运行时必须携带 preview_delete_papers 返回的 previewVersion。
  deletePapers({
    paperIds = [],
    deleteFiles = false,
    deleteFilePaperIds = [],
    previewVersion = '',
    allowWhileAppRunning = false,
  } = {}) {
    const ids = (Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean);
    if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
    const explicitFileIds = (Array.isArray(deleteFilePaperIds) ? deleteFilePaperIds : [])
      .map(cleanString).filter(Boolean);
    const missingFileIds = explicitFileIds.filter((paperId) => !ids.includes(paperId));
    if (missingFileIds.length > 0) {
      throw new Error(`deleteFilePaperIds must be a subset of paperIds: ${missingFileIds.join(', ')}`);
    }

    const guard = this.assertWritable(allowWhileAppRunning);
    const requireVersion = isVersionRequiredWrite(guard);
    const expectedPreview = cleanString(previewVersion);
    if (requireVersion && !expectedPreview) {
      const error = new Error(
        'delete_papers requires previewVersion while PaperQuay is running. '
        + 'Call preview_delete_papers first, confirm with the user, then pass the previewVersion.',
      );
      error.code = 'PAPER_CONFLICT';
      error.details = { reason: 'missing-preview-version', retry: 'preview' };
      throw error;
    }

    const store = this.getLibraryStore();
    try {
      const description = store.deletePapersWithPreview({
        paperIds: ids,
        expectedPreviewVersion: expectedPreview || null,
        requirePreview: requireVersion,
        describe: ({ papers, settings, findAttachmentsByStoredPath }) => this.describeDeletePreview({
          papers,
          settings,
          findAttachmentsByStoredPath,
          deleteFiles: deleteFiles === true,
          deleteFilePaperIds: explicitFileIds,
        }),
      });
      this.markExternalWrite('library');
      this.removeRagIndexes(ids);

      const filesToDelete = description.files;
      const fileErrors = [];
      for (const file of filesToDelete) {
        try {
          fs.rmSync(file.path, { force: true });
        } catch (error) {
          fileErrors.push({ path: file.path, error: error instanceof Error ? error.message : String(error) });
        }
      }

      return {
        deleted: description.papers,
        total: description.papers.length,
        deletedFileCount: filesToDelete.length - fileErrors.length,
        fileErrors,
        filesToDelete: filesToDelete.map((file) => file.path),
        ...(fileErrors.length > 0 ? { partialFailure: true } : {}),
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  async attachTranslatedPdf({
    paperId = '',
    sourcePath = '',
    expectedUpdatedAt,
    allowWhileAppRunning = false,
  } = {}) {
    const guard = this.assertWritable(allowWhileAppRunning);
    const targetId = cleanString(paperId);
    if (!targetId) throw new Error('paperId is required');
    const cleanSource = cleanString(sourcePath);
    if (!cleanSource) throw new Error('sourcePath is required');

    const store = this.getLibraryStore();
    try {
      const paper = store.getPaper(targetId);
      if (!paper) throw new Error(`Paper does not exist: ${targetId}`);
      if (isVersionRequiredWrite(guard)) {
        assertRecordVersion('paper', targetId, expectedUpdatedAt, paper.updatedAt, true);
      }
      const settings = store.loadSettings();
      let persisted = null;

      const result = await addTranslatedPdfAttachment({
        paper,
        sourcePath: cleanSource,
        settings: settings || {},
        appPaths: this.appPaths,
        persist: async () => {
          persisted = store.applyPaperChange({
            paperId: targetId,
            expectedUpdatedAt,
            requireVersion: isVersionRequiredWrite(guard),
            change(current) {
              current.attachments = paper.attachments;
            },
          });
        },
        listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
      });
      if (persisted) this.markExternalWrite('library');

      return {
        paperId: paper.id,
        attachmentId: result.attachment.id,
        storedPath: result.attachment.storedPath,
        relativePath: result.attachment.relativePath,
        fileName: result.attachment.fileName,
        replaced: result.replaced,
        pageCountMismatch: result.pageCountMismatch,
        updatedAt: persisted?.updatedAt ?? paper.updatedAt,
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }

  async removeTranslatedPdf({
    paperId = '',
    deleteFile = true,
    expectedUpdatedAt,
    allowWhileAppRunning = false,
  } = {}) {
    const guard = this.assertWritable(allowWhileAppRunning);
    const targetId = cleanString(paperId);
    if (!targetId) throw new Error('paperId is required');

    const store = this.getLibraryStore();
    try {
      const paper = store.getPaper(targetId);
      if (!paper) throw new Error(`Paper does not exist: ${targetId}`);
      if (isVersionRequiredWrite(guard)) {
        assertRecordVersion('paper', targetId, expectedUpdatedAt, paper.updatedAt, true);
      }
      const attachment = (paper.attachments || [])
        .filter((item) => item.kind === 'translated-pdf')
        .sort((left, right) => Number(right.createdAt) - Number(left.createdAt))[0];
      if (!attachment) throw new Error('Translated PDF attachment does not exist');
      const settings = store.loadSettings();
      let persisted = null;

      const result = await removeTranslatedPdfAttachment({
        paper,
        attachmentId: attachment.id,
        deleteFile,
        settings: settings || {},
        appPaths: this.appPaths,
        persist: async () => {
          persisted = store.applyPaperChange({
            paperId: targetId,
            expectedUpdatedAt,
            requireVersion: isVersionRequiredWrite(guard),
            change(current) {
              current.attachments = paper.attachments;
            },
          });
        },
        listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
      });
      this.markExternalWrite('library');

      return {
        paperId: paper.id,
        attachmentId: result.attachment.id,
        deletedFile: deleteFile !== false,
        updatedAt: persisted?.updatedAt ?? paper.updatedAt,
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    } finally {
      // 复用服务级 store：由 close()/dispose() 统一释放。
    }
  }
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
