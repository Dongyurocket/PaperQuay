'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { computeBlockFingerprintFromParts } = require('../../../src/shared/parseEditFingerprint.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  applyPdfjsRepairPatchToBlocks,
  getUnpatchedMineruBlockContent,
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
} = require('../../../src/shared/pdfjsBlockRepairCore.cjs');
const { sanitizeHeadingTextLite } = require('../../../src/shared/typographyNormalize.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../../src/shared/mineruCachePaths.cjs');
const {
  flattenNormalizedMineruPages,
  normalizeMineruJsonPages,
} = require('../../../src/shared/mineruBlockAdapter.cjs');
const { resolveMineruAssetPath: resolveMineruAssetPathShared } = require('../../backend/mineruAssetPaths.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');
const { computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const {
  blockCaptionText,
  blockFootnoteText,
  blockHeadingLevel,
  blockHeadingText,
  extractBlockTableHtml,
  resolveMatchingFigureParseEdit,
  stripHtmlText,
} = require('./mineruTableHelpers.cjs');

const MAX_FIGURE_IMAGE_BYTES = 8 * 1024 * 1024;

/** @returns {any} */
function loadParseEditCommands() {
  return require('../../backend/parseEditCommands.cjs');
}

/** @param {any} parsed */
function flattenMineruBlocks(parsed) {
  return flattenNormalizedMineruPages(normalizeMineruJsonPages(parsed));
}

/** @param {string} jsonPath */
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

/**
 * @param {string} jsonPath
 * @param {any} parsed
 */
function loadNormalizedMineruBlocks(jsonPath, parsed) {
  const blocks = flattenMineruBlocks(parsed);
  const patch = readMatchingPdfjsRepairPatch(jsonPath);
  if (!patch) return blocks;
  for (const entry of blocks) {
    /** @type {any} */
    const candidate = { ...entry.block, blockId: entry.blockId, pageIndex: entry.pageIndex, blockIndex: entry.blockIndex };
    const patched = applyPdfjsRepairPatchToBlocks([candidate], patch, { pageIndex: entry.pageIndex })[0];
    if (patched !== candidate) {
      entry.block.content = /** @type {Record<string, unknown>} */ (patched.content);
    }
  }
  return blocks;
}

/**
 * 加载桌面端持久化的 MinerU 解析编辑。
 * 桌面端按解析目录（`path.dirname(jsonPath)`）算 SHA-256 键；仅当目录键文件不存在时
 * 回退兼容旧版按 `jsonPath` 落盘的编辑文件。
 * @param {string} dataDir
 * @param {string} jsonPath
 */
function loadMineruParseEdits(dataDir, jsonPath) {
  if (!dataDir || !jsonPath) return {};
  const { parseEditFilePath, sanitizeParseEdits } = loadParseEditCommands();
  const cacheDir = path.dirname(jsonPath);
  const parseKeys = cacheDir && cacheDir !== jsonPath ? [cacheDir, jsonPath] : [jsonPath];
  for (const parseKey of parseKeys) {
    let editPath;
    try {
      editPath = parseEditFilePath({ dataDir }, parseKey);
    } catch {
      continue;
    }
    if (!fs.existsSync(editPath)) continue;
    try {
      const editFile = JSON.parse(fs.readFileSync(editPath, 'utf8'));
      return sanitizeParseEdits(editFile?.blocks).blocks;
    } catch {
      return {};
    }
  }
  return {};
}

/** @param {any} block */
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
 * @param {string} cacheDir
 * @param {string} assetPath
 */
function resolveMineruFigureAsset(cacheDir, assetPath) {
  return resolveMineruAssetPathShared(cacheDir, assetPath);
}

/** @param {string} filePath */
function imageMimeType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  return 'image/jpeg';
}

/**
 * 按 paperId + blockId/pageIndex 在 MinerU 缓存中定位块。
 * @param {{ cacheRoot: string; dataDir?: string; paperId: string; paperTitle?: string; blockId?: string; pageIndex?: number | null }} options
 */
function locateMineruFigureBlock({ cacheRoot, dataDir = '', paperId, paperTitle, blockId, pageIndex }) {
  const canonicalId = canonicalPaperId(paperId);
  /** @type {Array<any>} */
  const candidateCaches = [];
  const seenDirectories = new Set();

  for (const item of [
    { workspaceId: `native-library:${canonicalId}`, itemKey: canonicalId, title: paperTitle },
    { workspaceId: canonicalId, itemKey: canonicalId, title: paperTitle },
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

      const blocks = loadNormalizedMineruBlocks(jsonPath, parsed);
      const edits = loadMineruParseEdits(dataDir, jsonPath);
      let deletedCandidateCount = 0;
      /** @type {any} */
      let matchedEdit;
      const match = blocks.find((/** @type {any} */ entry) => {
        const computedId = entry.blockId;
        const isCandidate = blockId
          ? computedId === blockId
          : (entry.pageIndex === pageIndex
            && (entry.block.type === 'image' || entry.block.type === 'chart' || entry.block.type === 'table'));
        if (!isCandidate) return false;
        const edit = resolveMatchingFigureParseEdit(entry.block, edits[computedId]);
        if (edit?.deleted) {
          deletedCandidateCount += 1;
          return false;
        }
        matchedEdit = edit;
        return true;
      });

      if (match) {
        return { located: match, edit: matchedEdit, cacheDir: cachePaths.directory, deleted: false };
      }
      if (deletedCandidateCount > 0) {
        return { located: null, edit: undefined, cacheDir: cachePaths.directory, deleted: true };
      }
    }
  }

  return { located: null, edit: undefined, cacheDir: '', deleted: false };
}

/**
 * 从 MinerU 缓存提取章节标题（content_list / content_list_v2 / middle.json）。
 * @param {{ cacheRoot: string; dataDir: string; paperId: string; paperTitle?: string; maxDepth: number }} options
 */
function collectMineruOutline({ cacheRoot, dataDir, paperId, paperTitle, maxDepth }) {
  const canonicalId = canonicalPaperId(paperId);
  /** @type {Array<any>} */
  const candidateCaches = [];
  const seenDirectories = new Set();

  for (const item of [
    { workspaceId: `native-library:${canonicalId}`, itemKey: canonicalId, title: paperTitle },
    { workspaceId: canonicalId, itemKey: canonicalId, title: paperTitle },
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

      const normalizedBlocks = loadNormalizedMineruBlocks(jsonPath, parsed);
      const edits = loadMineruParseEdits(dataDir, jsonPath);

      /** @type {Array<Record<string, any>>} */
      const sections = [];
      for (const entry of normalizedBlocks) {
        const { block, pageIndex, blockId } = entry;
        if (!block || typeof block !== 'object') continue;
        const level = blockHeadingLevel(block);
        const isHeading = block.type === 'title' || (block.type === 'text' && level !== null);
        if (!isHeading) continue;
        let edit = edits[blockId];
        const repairedHeadingText = blockHeadingText(block);
        const originalBlock = {
          ...block,
          content: getUnpatchedMineruBlockContent(block.content),
        };
        const rawHeadingText = blockHeadingText(originalBlock);
        if (edit && /^[0-9a-f]{16}$/i.test(edit.hash)) {
          const candidates = [rawHeadingText, sanitizeHeadingTextLite(rawHeadingText)];
          const spans = /** @type {any} */ (originalBlock.content)?.title_content;
          if (Array.isArray(spans)) {
            const inlineSpans = spans.map((/** @type {any} */ item) => (typeof item === 'string'
              ? item
              : item?.type === 'equation_inline' ? `$${item.content}$` : item?.content))
              .filter((/** @type {any} */ item) => typeof item === 'string');
            for (const separator of ['', ' ']) {
              const blockHeadingTextWithInlineMath = inlineSpans.join(separator).trim();
              candidates.push(blockHeadingTextWithInlineMath, sanitizeHeadingTextLite(blockHeadingTextWithInlineMath));
            }
          }
          const headingTypes = [...new Set([
            block.type,
            ...(block.rawType && block.rawType !== block.type ? [block.rawType] : []),
          ])];
          const matchedHash = headingTypes.some((candidateType) =>
            candidates.some((text) => computeBlockFingerprintFromParts(candidateType, text, '') === edit.hash.toLowerCase()),
          );
          if (!matchedHash) {
            edit = undefined;
          }
        }
        if (edit?.deleted) continue;
        const override = typeof edit?.text === 'string' ? edit.text.trim() : '';
        const title = override
          ? override.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim()
          : sanitizeHeadingTextLite(repairedHeadingText);
        if (!title) continue;
        const effectiveLevel = level ?? 1;
        if (effectiveLevel > maxDepth) continue;
        sections.push({
          level: effectiveLevel,
          title: title.slice(0, 300),
          pageIndex,
          pageNumber: pageIndex !== null && pageIndex !== undefined ? pageIndex + 1 : null,
          blockId,
        });
      }

      if (sections.length > 0) {
        /** @type {Array<Record<string, any>>} */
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

/** @param {any} service */
function resolveMineruCacheDir(service) {
  try {
    const raw = JSON.parse(fs.readFileSync(service.appPaths.configPath, 'utf8'));
    const configured = cleanString(raw?.settings?.mineruCacheDir);
    if (configured) return configured;
  } catch {}
  return path.join(service.appPaths.dataDir, '.mineru-cache');
}

/**
 * 解析 `rag_chunks.section_path`：优先按 JSON 数组字符串解析，非 JSON 数组时回退按 `>` 拆分。
 * @param {unknown} rawValue
 * @returns {{ parts: string[]; fromJsonArray: boolean }}
 */
function parseRagSectionPath(rawValue) {
  const trimmed = cleanString(rawValue);
  if (!trimmed) {
    return { parts: [], fromJsonArray: false };
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const parts = parsed
          .filter((part) => typeof part === 'string')
          .map((part) => part.trim())
          .filter(Boolean);
        return { parts, fromJsonArray: true };
      }
    } catch {
      // Fall back to legacy `>`-delimited path parsing.
    }
  }
  return {
    parts: trimmed.split('>').map((part) => part.trim()).filter(Boolean),
    fromJsonArray: false,
  };
}

/**
 * 章节大纲：优先 MinerU 标题块，缺省时回退到 RAG 的 section_path 聚合。
 * @param {any} service
 * @param {{ paperId?: string; maxDepth?: number }} [options]
 */
function getPaperOutline(service, { paperId = '', maxDepth = 3 } = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const details = service.getPaperDetails({ paperId: id });
  if (!details) throw new Error(`Paper does not exist: ${id}`);
  const depth = boundedInt(maxDepth, 3, 1, 6);

  const mineru = collectMineruOutline({
    cacheRoot: service.resolveMineruCacheDir(),
    dataDir: service.appPaths.dataDir,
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

  const ragDb = details.ragEnabled === false ? null : service.getRagDb();
  if (ragDb) {
    try {
      if (getTableColumns(ragDb, 'rag_chunks').has('section_path')) {
        const docCandidates = paperIdCandidates(id);
        const docPlaceholders = docCandidates.map(() => '?').join(', ');
        const rows = ragDb.prepare(`
          SELECT section_path AS sectionPath,
            MIN(page_index) AS pageIndex,
            MIN(chunk_index) AS firstChunk,
            COUNT(*) AS chunkCount
          FROM rag_chunks
          WHERE document_key IN (${docPlaceholders}) AND source_type != 'note'
            AND section_path IS NOT NULL AND length(trim(section_path)) > 0
          GROUP BY section_path
          ORDER BY firstChunk
          LIMIT 300
        `).all(...docCandidates);
        const sections = rows.map((/** @type {any} */ row, /** @type {number} */ index) => {
          const pathValue = cleanString(row.sectionPath);
          const { parts, fromJsonArray } = parseRagSectionPath(pathValue);
          if (parts.length === 0) return null;
          return {
            index,
            level: Math.max(1, parts.length),
            title: parts[parts.length - 1] || pathValue,
            sectionPath: fromJsonArray ? parts.join(' > ') : pathValue,
            pageIndex: row.pageIndex == null ? null : Number(row.pageIndex),
            pageNumber: row.pageIndex == null ? null : Number(row.pageIndex) + 1,
            chunkCount: Number(row.chunkCount) || 0,
          };
        }).filter((/** @type {any} */ section) => Boolean(section) && section.level <= depth);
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

/**
 * 按 paperId + blockId 读取 MinerU 图表资产；pageIndex 仅作回退定位。
 * @param {any} service
 * @param {{ paperId?: string; blockId?: string; pageIndex?: number | null; pageNumber?: number | null }} [options]
 */
function readPaperFigure(service, { paperId = '', blockId = '', pageIndex = null, pageNumber = null } = {}) {
  const targetId = canonicalPaperId(paperId);
  if (!targetId) throw new Error('paperId is required');
  const wantedBlockId = cleanString(blockId);
  const hasPageIndex = pageIndex !== null && pageIndex !== undefined;
  const hasPageNumber = pageNumber !== null && pageNumber !== undefined;
  if (hasPageIndex && (!Number.isSafeInteger(pageIndex) || /** @type {number} */ (pageIndex) < 0)) throw new Error('pageIndex must be a non-negative integer');
  if (hasPageNumber && (!Number.isSafeInteger(pageNumber) || /** @type {number} */ (pageNumber) < 1)) throw new Error('pageNumber must be a positive integer');
  if (hasPageIndex && hasPageNumber && pageNumber !== /** @type {number} */ (pageIndex) + 1) throw new Error('pageNumber must equal pageIndex + 1');
  const wantedPage = hasPageNumber ? /** @type {number} */ (pageNumber) - 1 : hasPageIndex ? pageIndex : null;
  if (!wantedBlockId && wantedPage === null) {
    throw new Error('read_paper_figure requires blockId, pageIndex, or pageNumber');
  }

  const details = service.getPaperDetails({ paperId: targetId });
  if (!details) throw new Error(`Paper does not exist: ${targetId}`);

  const cacheRoot = service.resolveMineruCacheDir();
  const { located, edit, cacheDir, deleted } = locateMineruFigureBlock({
    cacheRoot,
    dataDir: service.appPaths.dataDir,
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
      reason: deleted
        ? 'This MinerU block was deleted by user parse edits.'
        : 'No matching MinerU block was found in the cached content list.',
      title: details.title,
    };
  }

  const type = cleanString(located.block.type) || 'text';
  const evidenceKind = type === 'table' ? 'table' : type === 'image' || type === 'chart' ? 'image' : 'text';
  const computedBlockId = `page-${located.pageIndex + 1}-block-${located.blockIndex + 1}`;
  const editedText = typeof edit?.text === 'string' ? edit.text.trim() : '';
  let caption = blockCaptionText(located.block);
  if (editedText) {
    if (type === 'table') {
      const firstLine = editedText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
      if (firstLine && !firstLine.startsWith('|')) {
        caption = firstLine;
      }
    } else {
      caption = editedText;
    }
  }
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
    const tableHtml = extractBlockTableHtml(located.block) || cleanString(content.html) || cleanString(content.table_body) || '';
    const tableText = editedText || stripHtmlText(tableHtml);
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

  const absolutePath = /** @type {string} */ (resolvedAsset.path);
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

/**
 * List normalized MinerU evidence blocks without opening any write-capable
 * store. The same normalization, PDF.js patch overlay, and parse-edit
 * matching used by readPaperFigure/getPaperOutline are intentionally reused.
 *
 * @param {any} service
 * @param {{
 *   paperId?: string;
 *   kinds?: string[];
 *   pageStart?: number|null;
 *   pageEnd?: number|null;
 *   limit?: number;
 *   offset?: number;
 * }} [options]
 */
function listPaperFiguresAndTables(service, {
  paperId = '',
  kinds = null,
  pageStart = null,
  pageEnd = null,
  limit = 50,
  offset = 0,
} = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const details = service.getPaperDetails({ paperId: id });
  if (!details) throw new Error(`Paper does not exist: ${id}`);
  const allowedKinds = new Set(['image', 'table', 'equation', 'chart']);
  const requestedKinds = kinds == null ? [...allowedKinds] : [...new Set(kinds)];
  if (!Array.isArray(kinds) && kinds != null) throw new Error('kinds must be an array');
  if (requestedKinds.some((kind) => !allowedKinds.has(kind))) {
    throw new Error('kinds must contain only image, table, equation, or chart');
  }
  const safeLimit = boundedInt(limit, 50, 1, 200);
  const safeOffset = boundedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const start = pageStart == null ? null : Number(pageStart);
  const end = pageEnd == null ? null : Number(pageEnd);
  if (start != null && (!Number.isSafeInteger(start) || start < 1)) throw new Error('pageStart must be a positive integer');
  if (end != null && (!Number.isSafeInteger(end) || end < 1)) throw new Error('pageEnd must be a positive integer');
  if (start != null && end != null && start > end) throw new Error('pageStart must be <= pageEnd');

  const cacheRoot = service.resolveMineruCacheDir();
  const seenDirectories = new Set();
  /** @type {Array<Record<string, any>>} */
  const allItems = [];
  const candidateCaches = [];
  for (const item of [
    { workspaceId: `native-library:${id}`, itemKey: id, title: details.title },
    { workspaceId: id, itemKey: id, title: details.title },
  ]) {
    for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, item)) {
      if (seenDirectories.has(cachePaths.directory)) continue;
      seenDirectories.add(cachePaths.directory);
      candidateCaches.push(cachePaths);
    }
  }

  const textFromValue = (value) => {
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) {
      return value.map((item) => typeof item === 'string' ? item : item?.content ?? item?.text ?? '')
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    }
    return '';
  };
  const classify = (block) => {
    const type = cleanString(block?.type).toLowerCase();
    const rawType = cleanString(block?.rawType || block?.content?.raw_type).toLowerCase();
    const caption = blockCaptionText(block);
    const content = block?.content && typeof block.content === 'object' ? block.content : {};
    const hasEquationField = Object.keys(content).some((key) => /equation|formula|latex|math_content/i.test(key));
    if (type === 'table' || rawType === 'table') return 'table';
    if (type === 'chart' || rawType === 'chart' || /chart|plot|graph/i.test(caption)) return 'chart';
    if (/equation|formula/i.test(type) || hasEquationField) return 'equation';
    if (type === 'image' || rawType === 'image' || type === 'figure') return 'image';
    return null;
  };

  for (const cachePaths of candidateCaches) {
    for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        continue;
      }
      const blocks = loadNormalizedMineruBlocks(jsonPath, parsed);
      const edits = loadMineruParseEdits(service.appPaths.dataDir, jsonPath);
      for (const entry of blocks) {
        const { block, pageIndex, blockId } = entry;
        const kind = classify(block);
        if (!kind) continue;
        const edit = resolveMatchingFigureParseEdit(block, edits[blockId]);
        if (edit?.deleted) continue;
        const pageNumber = pageIndex == null ? null : Number(pageIndex) + 1;
        const caption = typeof edit?.text === 'string' && edit.text.trim()
          ? edit.text.trim()
          : blockCaptionText(block);
        const tableHtml = extractBlockTableHtml(block);
        const content = block?.content && typeof block.content === 'object' ? block.content : {};
        const previewText = kind === 'table'
          ? stripHtmlText(tableHtml) || caption
          : kind === 'equation'
            ? textFromValue(
              content.math_content
              ?? content.equation_content
              ?? content.equation
              ?? content.formula
              ?? content.latex
              ?? content.text
              ?? /** @type {any} */ (block)?.text
              ?? '',
            )
            : [caption, blockFootnoteText(block)].filter(Boolean).join(' — ');
        const asset = blockAssetPath(block);
        const assetResolution = asset ? resolveMineruFigureAsset(cachePaths.directory, asset) : null;
        allItems.push({
          blockId,
          pageIndex: pageIndex == null ? null : Number(pageIndex),
          pageNumber,
          type: cleanString(block?.type) || kind,
          kind,
          caption: caption || null,
          hasImageAsset: Boolean(assetResolution?.path && fs.existsSync(assetResolution.path)),
          previewText: String(previewText || '').slice(0, 1000),
          locatorState: computeLocatorState({ paperId: id, pageIndex, blockId }),
        });
      }
      if (allItems.length > 0) break;
    }
    if (allItems.length > 0) break;
  }

  const total = allItems.length;
  const filtered = allItems.filter((item) => {
    if (!requestedKinds.includes(item.kind)) return false;
    if (start != null && (item.pageNumber == null || item.pageNumber < start)) return false;
    if (end != null && (item.pageNumber == null || item.pageNumber > end)) return false;
    return true;
  });
  const items = filtered.slice(safeOffset, safeOffset + safeLimit);
  const countsByKind = Object.fromEntries([...allowedKinds].map((kind) => [
    kind,
    filtered.filter((item) => item.kind === kind).length,
  ]));
  const hasMore = safeOffset + items.length < filtered.length;
  return {
    paperId: id,
    items,
    total,
    matchedTotal: filtered.length,
    offset: safeOffset,
    hasMore,
    nextOffset: hasMore ? safeOffset + items.length : null,
    countsByKind,
  };
}

const { findMineruBlockForPaper } = require('./mineruBlockLookup.cjs');

module.exports = {
  collectMineruOutline,
  findMineruBlockForPaper,
  getPaperOutline,
  listPaperFiguresAndTables,
  loadNormalizedMineruBlocks,
  loadMineruParseEdits,
  locateMineruFigureBlock,
  readMatchingPdfjsRepairPatch,
  readPaperFigure,
  resolveMineruCacheDir,
};
