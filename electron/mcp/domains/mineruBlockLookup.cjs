'use strict';

const fs = require('node:fs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../../src/shared/mineruCachePaths.cjs');
const { cleanString, getTableColumns } = require('./shared.cjs');
const {
  blockCaptionText,
  blockFootnoteText,
  blockHeadingText,
  extractBlockTableHtml,
  resolveMatchingFigureParseEdit,
  stripHtmlText,
} = require('./mineruTableHelpers.cjs');

/**
 * Extract plain readable text for a normalized MinerU block (used for anchor verification excerpts).
 * @param {any} block
 * @param {any} [edit]
 */
function extractMineruBlockExcerpt(block, edit = null) {
  if (typeof edit?.text === 'string' && edit.text.trim()) {
    return edit.text.trim();
  }
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  const fromValue = (/** @type {unknown} */ value) => {
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) {
      return value
        .map((item) => (typeof item === 'string' ? item : item?.content ?? item?.text ?? ''))
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return '';
  };
  const candidates = [
    blockHeadingText(block),
    blockCaptionText(block),
    stripHtmlText(extractBlockTableHtml(block)),
    fromValue(content.text),
    fromValue(content.title_content),
    fromValue(content.paragraph_content),
    fromValue(content.list_items),
    fromValue(content.math_content ?? content.equation_content ?? content.equation ?? content.formula ?? content.latex),
    fromValue(block?.text),
    blockFootnoteText(block),
  ];
  for (const text of candidates) {
    if (text && text.trim()) return text.trim().slice(0, 800);
  }
  return '';
}

/**
 * Verify that `blockId` genuinely exists in a paper's MinerU cache (preferred) or `rag_chunks` fallback.
 * @param {any} service
 * @param {string} paperId
 * @param {string} blockId
 * @param {string} [paperTitle]
 * @param {{ loadNormalizedMineruBlocks: Function; loadMineruParseEdits: Function }} [deps]
 */
function findMineruBlockForPaper(service, paperId, blockId, paperTitle = '', deps = undefined) {
  const id = canonicalPaperId(paperId);
  const targetBlockId = cleanString(blockId);
  if (!id || !targetBlockId) return { found: false };

  const mineru = deps ?? require('./mineru.cjs');
  const title = cleanString(paperTitle) || (() => {
    try {
      return cleanString(service.getPaperDetails({ paperId: id })?.title);
    } catch {
      return '';
    }
  })();

  const cacheRoot = service.resolveMineruCacheDir();
  const seenDirectories = new Set();
  for (const item of [
    { workspaceId: `native-library:${id}`, itemKey: id, title },
    { workspaceId: id, itemKey: id, title },
  ]) {
    for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, item)) {
      if (seenDirectories.has(cachePaths.directory)) continue;
      seenDirectories.add(cachePaths.directory);
      for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch {
          continue;
        }
        const blocks = mineru.loadNormalizedMineruBlocks(jsonPath, parsed);
        const edits = mineru.loadMineruParseEdits(service.appPaths.dataDir, jsonPath);
        for (const entry of blocks) {
          if (entry.blockId !== targetBlockId) continue;
          const edit = resolveMatchingFigureParseEdit(entry.block, edits[targetBlockId]);
          if (edit?.deleted) continue;
          const pageIndex = Number.isInteger(entry.pageIndex) && entry.pageIndex >= 0
            ? Number(entry.pageIndex)
            : null;
          return {
            found: true,
            source: 'blocks',
            pageIndex,
            pageNumber: pageIndex === null ? null : pageIndex + 1,
            excerpt: extractMineruBlockExcerpt(entry.block, edit),
          };
        }
      }
    }
  }

  const ragDb = service.getRagDb({ withVec: false });
  if (ragDb) {
    try {
      const cols = getTableColumns(ragDb, 'rag_chunks');
      if (cols.has('block_id') && cols.has('document_key')) {
        const candidates = paperIdCandidates(id);
        const placeholders = candidates.map(() => '?').join(', ');
        const row = ragDb.prepare(`
          SELECT
            ${cols.has('page_index') ? 'page_index AS pageIndex' : 'NULL AS pageIndex'},
            ${cols.has('text') ? 'text' : "'' AS text"},
            ${cols.has('source_type') ? 'source_type AS sourceType' : "'mineru' AS sourceType"}
          FROM rag_chunks
          WHERE document_key IN (${placeholders}) AND block_id = ?
          LIMIT 1
        `).get(...candidates, targetBlockId);
        if (row) {
          const parsedPage = Number(row.pageIndex);
          const pageIndex = Number.isInteger(parsedPage) && parsedPage >= 0 ? parsedPage : null;
          return {
            found: true,
            source: row.sourceType === 'pdf-text' ? 'pdf' : 'blocks',
            pageIndex,
            pageNumber: pageIndex === null ? null : pageIndex + 1,
            excerpt: cleanString(row.text).slice(0, 800),
          };
        }
      }
    } finally {
      ragDb.close();
    }
  }

  return { found: false };
}

module.exports = {
  extractMineruBlockExcerpt,
  findMineruBlockForPaper,
};
