'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { buildEmbeddingModelKey } = require('../../../src/shared/embeddingConfig.cjs');
const { aggregateRagIndexStatus, groupRagIndexStatuses } = require('../../../src/shared/ragIndexStatus.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../../../src/shared/ragIndexVersions.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');

const VALID_RAG_INDEX_STATUS_FILTERS = new Set([
  'none',
  'lexical-only',
  'pending',
  'ready',
  'stale',
  'failed',
]);

const VALID_MINERU_STATUS_FILTERS = new Set(['parsed', 'missing', 'unknown']);

/**
 * @param {unknown} value
 * @returns {'parsed' | 'missing' | 'unknown'}
 */
function normalizeMineruStatus(value) {
  const cleaned = cleanString(value).toLowerCase();
  if (cleaned === 'parsed' || cleaned === 'available') return 'parsed';
  if (cleaned === 'missing') return 'missing';
  return 'unknown';
}

/**
 * Read RAG index entries and `rag_pdf_sources` revision stamps for computing
 * aggregated status per canonical paper ID consistent with `sourceBarrier`.
 * @param {any} service
 * @returns {{
 *   available: boolean;
 *   grouped: Record<string, any[]>;
 *   embeddingModelKey: string | null;
 *   indexedRevisions: Map<string, number>;
 * }}
 */
function readRagStatusesForSearch(service) {
  let embeddingModelKey = null;
  try {
    const config = typeof service.resolveEmbeddingConfig === 'function'
      ? service.resolveEmbeddingConfig()
      : null;
    if (config) {
      embeddingModelKey = buildEmbeddingModelKey(config);
    }
  } catch {
    embeddingModelKey = null;
  }

  const ragDb = typeof service.getRagDb === 'function' ? service.getRagDb({ withVec: false }) : null;
  if (!ragDb) {
    return { available: false, grouped: {}, embeddingModelKey, indexedRevisions: new Map() };
  }
  try {
    const cols = getTableColumns(ragDb, 'rag_indexes');
    if (cols.size === 0) {
      return { available: false, grouped: {}, embeddingModelKey, indexedRevisions: new Map() };
    }
    const rows = ragDb.prepare(`
      SELECT
        document_key AS documentKey,
        source_type AS sourceType,
        source_signature AS sourceSignature,
        embedding_model_key AS embeddingModelKey,
        ${cols.has('embedding_dimension') ? 'embedding_dimension AS embeddingDimension,' : '0 AS embeddingDimension,'}
        ${cols.has('indexed_chunk_count') ? 'indexed_chunk_count AS indexedChunkCount,' : '0 AS indexedChunkCount,'}
        ${cols.has('lexical_ready_at') ? 'lexical_ready_at AS lexicalReadyAt,' : 'NULL AS lexicalReadyAt,'}
        ${cols.has('status') ? 'status AS status,' : "'ready' AS status,"}
        ${cols.has('extractor_version') ? 'extractor_version AS extractorVersion' : 'NULL AS extractorVersion'}
      FROM rag_indexes
      WHERE source_type != 'note'
    `).all();
    const normalized = rows.map((/** @type {any} */ row) => ({
      ...row,
      documentKey: canonicalPaperId(row.documentKey) || row.documentKey,
      embeddingDimension: Number(row.embeddingDimension) || 0,
      indexedChunkCount: Number(row.indexedChunkCount) || 0,
      lexicalReadyAt: row.lexicalReadyAt === null || row.lexicalReadyAt === undefined ? null : Number(row.lexicalReadyAt),
    }));

    /** @type {Map<string, number>} */
    const indexedRevisions = new Map();
    const ragSourceCols = getTableColumns(ragDb, 'rag_pdf_sources');
    if (ragSourceCols.size > 0) {
      const revRows = ragDb.prepare('SELECT paper_id AS paperId, source_revision AS sourceRevision FROM rag_pdf_sources').all();
      for (const revRow of revRows) {
        const cid = canonicalPaperId(revRow.paperId) || cleanString(revRow.paperId);
        if (cid) {
          indexedRevisions.set(cid, Number(revRow.sourceRevision) || 0);
        }
      }
    }

    return {
      available: true,
      grouped: /** @type {Record<string, any[]>} */ (groupRagIndexStatuses(normalized)),
      embeddingModelKey,
      indexedRevisions,
    };
  } finally {
    ragDb.close();
  }
}

/**
 * Read `paper_pdf_sources` & original-PDF ambiguity state from the already-open library DB,
 * matching `sourceBarrier` (`readSourceBarrier`), `service.getExcludedPaperIds()`, and `listRagIndexStatuses`.
 * @param {any} db
 * @param {{ sourceCols: Set<string>; attachmentCols: Set<string>; paperIds?: string[] | null }} opts
 */
function readPdfSourceStateForSearch(db, { sourceCols, attachmentCols, paperIds = null }) {
  /** @type {Map<string, number>} */
  const origPdfCountByPaper = new Map();
  if (attachmentCols.size > 0) {
    const hasFilter = Array.isArray(paperIds) && paperIds.length > 0;
    const placeholders = hasFilter ? paperIds.map(() => '?').join(', ') : '';
    const origRows = db.prepare(`
      SELECT paper_id AS paperId, COUNT(*) AS cnt
      FROM attachments
      WHERE ${hasFilter ? `paper_id IN (${placeholders}) AND ` : ''}(kind = 'pdf' OR kind IS NULL OR trim(kind) = '')
      GROUP BY paper_id
    `).all(...(hasFilter ? paperIds : []));
    for (const row of origRows) {
      origPdfCountByPaper.set(row.paperId, Number(row.cnt) || 0);
    }
  }

  /** @type {Map<string, { primaryAttachmentId: string | null; sourceRevision: number; sourcePaused: boolean; sourceStatus: string | null }>} */
  const sourceMetaByPaper = new Map();
  if (sourceCols.size > 0) {
    const hasFilter = Array.isArray(paperIds) && paperIds.length > 0;
    const placeholders = hasFilter ? paperIds.map(() => '?').join(', ') : '';
    const srcRows = db.prepare(`
      SELECT
        paper_id AS paperId,
        primary_attachment_id AS primaryAttachmentId,
        COALESCE(source_revision, 0) AS sourceRevision,
        COALESCE(source_paused, 0) AS sourcePaused,
        ${sourceCols.has('source_status') ? 'source_status AS sourceStatus' : 'NULL AS sourceStatus'}
      FROM paper_pdf_sources
      ${hasFilter ? `WHERE paper_id IN (${placeholders})` : ''}
    `).all(...(hasFilter ? paperIds : []));
    for (const row of srcRows) {
      sourceMetaByPaper.set(row.paperId, {
        primaryAttachmentId: cleanString(row.primaryAttachmentId) || null,
        sourceRevision: Number(row.sourceRevision) || 0,
        sourcePaused: Boolean(row.sourcePaused),
        sourceStatus: cleanString(row.sourceStatus) || null,
      });
    }
  }

  return { origPdfCountByPaper, sourceMetaByPaper };
}

/**
 * Compute effective RAG status for one paper aligned with `sourceBarrier` & `listRagIndexStatuses`.
 * @param {{
 *   paperId: string;
 *   ragEnabled: boolean;
 *   origPdfCount: number;
 *   sourceMeta?: { primaryAttachmentId: string | null; sourceRevision: number; sourcePaused: boolean; sourceStatus: string | null } | null;
 *   ragSnap: { available: boolean; grouped: Record<string, any[]>; indexedRevisions: Map<string, number> };
 *   statusOptions: Record<string, any>;
 * }} input
 * @returns {{ effectiveStatus: string; sourceBlocked: boolean }}
 */
function resolvePaperEffectiveRagStatus({
  paperId,
  ragEnabled,
  origPdfCount,
  sourceMeta,
  ragSnap,
  statusOptions,
}) {
  const cid = canonicalPaperId(paperId) || paperId;
  const isAmbiguous = sourceMeta?.sourceStatus === 'ambiguous' || origPdfCount > 1;
  if (isAmbiguous) {
    return { effectiveStatus: 'ambiguous', sourceBlocked: true };
  }
  if (!ragEnabled) {
    return { effectiveStatus: 'excluded', sourceBlocked: true };
  }
  if (sourceMeta?.sourcePaused) {
    return { effectiveStatus: 'paused', sourceBlocked: true };
  }

  const sourceRevision = sourceMeta ? sourceMeta.sourceRevision : 0;
  const primaryAttachmentId = sourceMeta ? sourceMeta.primaryAttachmentId : null;
  const hasIndexedStamp = ragSnap.indexedRevisions.has(cid);
  const missingPrimaryAfterRevision = Boolean(
    sourceMeta && !primaryAttachmentId && (sourceRevision > 0 || hasIndexedStamp),
  );
  if (missingPrimaryAfterRevision) {
    return { effectiveStatus: 'none', sourceBlocked: true };
  }

  if (!ragSnap.available) {
    return { effectiveStatus: 'none', sourceBlocked: false };
  }

  // When a paper's PDF source revision advanced past the stamped RAG revision,
  // `sourceBarrier` hides its old index rows until rebuilt.
  const indexedRevision = ragSnap.indexedRevisions.get(cid) ?? 0;
  if (sourceMeta && sourceRevision !== indexedRevision) {
    return { effectiveStatus: 'none', sourceBlocked: false };
  }

  return {
    effectiveStatus: aggregateRagIndexStatus(ragSnap.grouped[cid], statusOptions),
    sourceBlocked: false,
  };
}

const VALID_MISSING_FIELDS = new Set([
  'doi',
  'abstract',
  'year',
  'publication',
  'authors',
  'affiliation',
  'titleZh',
  'category',
  'references',
  'pdf',
]);

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function searchPapers(service, {
  query = '',
  tag = '',
  tags = [],
  tagMatchMode = 'all',
  excludeTags = [],
  tier = '',
  tiers = [],
  itemType = null,
  missingFields = [],
  missingMode = 'any',
  categoryId = '',
  limit = 10,
  offset = 0,
  author = '',
  yearFrom = null,
  yearTo = null,
  ragEnabled = null,
  ragIndexStatus = null,
  mineruStatus = null,
  includeProcessingStatus = false,
  sort = '',
} = {}) {
  const db = service.getLibraryDb();
  if (!db) {
    return {
      papers: [],
      total: 0,
      matchedTotal: 0,
      offset: 0,
      hasMore: false,
      nextOffset: null,
      message: `Library database not found at: ${service.appPaths.libraryDatabasePath}`,
    };
  }

  try {
    const cleanQuery = cleanString(query).toLowerCase();
    const cleanTag = cleanString(tag).toLowerCase();
    const cleanTags = [...new Set((Array.isArray(tags) ? tags : []).map((t) => cleanString(t).toLowerCase()).filter(Boolean))];
    const cleanExcludeTags = [...new Set((Array.isArray(excludeTags) ? excludeTags : []).map((t) => cleanString(t).toLowerCase()).filter(Boolean))];
    const normalizedTagMatchMode = cleanString(tagMatchMode).toLowerCase() || 'all';
    if (!['any', 'all'].includes(normalizedTagMatchMode)) {
      throw new Error(`Unsupported tagMatchMode: ${tagMatchMode}. Use any or all.`);
    }
    const cleanItemTypes = Array.isArray(itemType)
      ? [...new Set(itemType.map(cleanString).filter(Boolean))]
      : cleanString(itemType) ? [cleanString(itemType)] : [];
    const tierLookup = new Map([['t1', 'T1'], ['t2', 'T2'], ['t3', 'T3'], ['ref', 'ref'], ['archive', 'archive'], ['unassigned', 'unassigned']]);
    const rawTierInputs = [
      ...(cleanString(tier) ? [cleanString(tier)] : []),
      ...(Array.isArray(tiers) ? tiers.map(cleanString).filter(Boolean) : []),
    ];
    const cleanTiers = [...new Set(rawTierInputs.map((value) => {
      const normalized = tierLookup.get(value.toLowerCase());
      if (!normalized) throw new Error(`Unsupported tier filter: ${value}. Allowed: T1, T2, T3, ref, archive, unassigned.`);
      return normalized;
    }))];
    const cleanMissingFields = [...new Set((Array.isArray(missingFields) ? missingFields : []).map(cleanString).filter(Boolean))];
    for (const field of cleanMissingFields) {
      if (!VALID_MISSING_FIELDS.has(field)) {
        throw new Error(`Unsupported missingFields entry: ${field}`);
      }
    }
    const normalizedMissingMode = cleanString(missingMode).toLowerCase() || 'any';
    if (!['any', 'all'].includes(normalizedMissingMode)) {
      throw new Error(`Unsupported missingMode: ${missingMode}. Use any or all.`);
    }

    const rawRagIndexFilters = Array.isArray(ragIndexStatus)
      ? ragIndexStatus
      : (ragIndexStatus !== null && ragIndexStatus !== undefined && cleanString(ragIndexStatus) !== '' ? [ragIndexStatus] : []);
    const cleanRagIndexStatuses = [...new Set(rawRagIndexFilters.map((value) => {
      const normalized = cleanString(value).toLowerCase();
      if (!VALID_RAG_INDEX_STATUS_FILTERS.has(normalized)) {
        throw new Error(
          `Unsupported ragIndexStatus filter: ${value}. Allowed: ${[...VALID_RAG_INDEX_STATUS_FILTERS].join(', ')}.`,
        );
      }
      return normalized;
    }))];

    const rawMineruFilters = Array.isArray(mineruStatus)
      ? mineruStatus
      : (mineruStatus !== null && mineruStatus !== undefined && cleanString(mineruStatus) !== '' ? [mineruStatus] : []);
    const cleanMineruStatuses = [...new Set(rawMineruFilters.map((value) => {
      const cleaned = cleanString(value).toLowerCase();
      const mapped = cleaned === 'available' ? 'parsed' : cleaned;
      if (!VALID_MINERU_STATUS_FILTERS.has(mapped)) {
        throw new Error(
          `Unsupported mineruStatus filter: ${value}. Allowed: ${[...VALID_MINERU_STATUS_FILTERS].join(', ')}.`,
        );
      }
      return mapped;
    }))];

    const shouldAttachProcessingStatus = Boolean(
      includeProcessingStatus === true
      || cleanRagIndexStatuses.length > 0
      || cleanMineruStatuses.length > 0,
    );

    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 10));
    const paperCols = getTableColumns(db, 'papers');
    const authorCols = getTableColumns(db, 'authors');
    const attachmentCols = getTableColumns(db, 'attachments');
    const referenceCols = getTableColumns(db, 'paper_references');
    const paperCategoryCols = getTableColumns(db, 'paper_categories');
    const ppsCols = getTableColumns(db, 'paper_processing_status');
    const sourceCols = getTableColumns(db, 'paper_pdf_sources');

    /** @type {string[]} */
    const conditions = [];
    /** @type {any[]} */
    const params = [];

    if (cleanTag) {
      conditions.push(`p.id IN (SELECT paper_id FROM tags WHERE lower(name) = ?)`);
      params.push(cleanTag);
    }

    if (cleanTags.length > 0) {
      if (normalizedTagMatchMode === 'any') {
        const placeholders = cleanTags.map(() => '?').join(', ');
        conditions.push(`EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND lower(t.name) IN (${placeholders}))`);
        params.push(...cleanTags);
      } else {
        for (const t of cleanTags) {
          conditions.push(`EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND lower(t.name) = ?)`);
          params.push(t);
        }
      }
    }

    if (cleanExcludeTags.length > 0) {
      const placeholders = cleanExcludeTags.map(() => '?').join(', ');
      conditions.push(`NOT EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND lower(t.name) IN (${placeholders}))`);
      params.push(...cleanExcludeTags);
    }

    if (cleanTiers.length > 0) {
      if (paperCols.has('tier')) {
        const includeUnassigned = cleanTiers.includes('unassigned');
        const assignedTiers = cleanTiers.filter((value) => value !== 'unassigned');
        if (includeUnassigned && assignedTiers.length > 0) {
          const placeholders = assignedTiers.map(() => '?').join(', ');
          conditions.push(`(p.tier IS NULL OR TRIM(p.tier) = '' OR p.tier IN (${placeholders}))`);
          params.push(...assignedTiers);
        } else if (includeUnassigned) {
          conditions.push(`(p.tier IS NULL OR TRIM(p.tier) = '')`);
        } else {
          const placeholders = assignedTiers.map(() => '?').join(', ');
          conditions.push(`p.tier IN (${placeholders})`);
          params.push(...assignedTiers);
        }
      } else if (!cleanTiers.includes('unassigned')) {
        conditions.push('1 = 0');
      }
    }

    if (cleanItemTypes.length > 0) {
      if (paperCols.has('item_type')) {
        const placeholders = cleanItemTypes.map(() => '?').join(', ');
        conditions.push(`COALESCE(p.item_type, 'journalArticle') IN (${placeholders})`);
        params.push(...cleanItemTypes);
      } else if (!cleanItemTypes.includes('journalArticle')) {
        conditions.push('1 = 0');
      }
    }

    if (cleanMissingFields.length > 0) {
      /** @type {string[]} */
      const missingClauses = [];
      for (const field of cleanMissingFields) {
        switch (field) {
          case 'doi':
            missingClauses.push(`TRIM(COALESCE(p.doi, '')) = ''`);
            break;
          case 'abstract':
            missingClauses.push(`TRIM(COALESCE(p.abstract_text, '')) = ''`);
            break;
          case 'year':
            missingClauses.push(`TRIM(COALESCE(p.year, '')) = ''`);
            break;
          case 'publication':
            missingClauses.push(`TRIM(COALESCE(p.publication, '')) = ''`);
            break;
          case 'authors':
            missingClauses.push(authorCols.size > 0 ? `NOT EXISTS (SELECT 1 FROM authors a WHERE a.paper_id = p.id)` : '1 = 1');
            break;
          case 'affiliation':
            missingClauses.push(
              authorCols.has('affiliation')
                ? `NOT EXISTS (SELECT 1 FROM authors a WHERE a.paper_id = p.id AND TRIM(COALESCE(a.affiliation, '')) != '')`
                : '1 = 1',
            );
            break;
          case 'titleZh':
            missingClauses.push(paperCols.has('title_zh') ? `TRIM(COALESCE(p.title_zh, '')) = ''` : '1 = 1');
            break;
          case 'category':
            missingClauses.push(
              paperCategoryCols.size > 0
                ? `NOT EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id)`
                : '1 = 1',
            );
            break;
          case 'references':
            missingClauses.push(
              referenceCols.size > 0
                ? `NOT EXISTS (SELECT 1 FROM paper_references pr WHERE pr.paper_id = p.id)`
                : '1 = 1',
            );
            break;
          case 'pdf':
            missingClauses.push(
              attachmentCols.size > 0
                ? `NOT EXISTS (SELECT 1 FROM attachments att WHERE att.paper_id = p.id AND att.kind = 'pdf' AND att.missing = 0)`
                : '1 = 1',
            );
            break;
          default:
            break;
        }
      }
      if (missingClauses.length > 0) {
        const joiner = normalizedMissingMode === 'all' ? ' AND ' : ' OR ';
        conditions.push(`(${missingClauses.join(joiner)})`);
      }
    }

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
    }

    const titleZhMatch = paperCols.has('title_zh') ? "OR lower(COALESCE(p.title_zh, '')) LIKE ?" : '';

    const cleanAuthor = cleanString(author).toLowerCase();
    if (cleanAuthor) {
      conditions.push(`p.id IN (SELECT paper_id FROM authors WHERE lower(name) LIKE ?)`);
      params.push(`%${cleanAuthor}%`);
    }

    const parsedYearFrom = Number(yearFrom);
    if (Number.isFinite(parsedYearFrom) && parsedYearFrom > 0) {
      conditions.push(`TRIM(COALESCE(p.year, '')) != '' AND CAST(p.year AS INTEGER) >= ?`);
      params.push(Math.floor(parsedYearFrom));
    }
    const parsedYearTo = Number(yearTo);
    if (Number.isFinite(parsedYearTo) && parsedYearTo > 0) {
      conditions.push(`TRIM(COALESCE(p.year, '')) != '' AND CAST(p.year AS INTEGER) > 0 AND CAST(p.year AS INTEGER) <= ?`);
      params.push(Math.floor(parsedYearTo));
    }

    if (ragEnabled === true || ragEnabled === false) {
      if (paperCols.has('rag_enabled')) {
        conditions.push(ragEnabled ? 'p.rag_enabled != 0' : 'p.rag_enabled = 0');
      } else if (ragEnabled === false) {
        conditions.push('1 = 0');
      }
    }

    if (cleanMineruStatuses.length > 0) {
      if (ppsCols.has('mineru_status')) {
        /** @type {string[]} */
        const mineruClauses = [];
        if (cleanMineruStatuses.includes('parsed')) {
          mineruClauses.push(
            `EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status IN ('parsed', 'available'))`,
          );
        }
        if (cleanMineruStatuses.includes('missing')) {
          mineruClauses.push(
            `EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status = 'missing')`,
          );
        }
        if (cleanMineruStatuses.includes('unknown')) {
          mineruClauses.push(
            `(NOT EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id) OR EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status NOT IN ('parsed', 'available', 'missing')))`,
          );
        }
        conditions.push(`(${mineruClauses.join(' OR ')})`);
      } else if (!cleanMineruStatuses.includes('unknown')) {
        conditions.push('1 = 0');
      }
    }

    /** @type {{ available: boolean; grouped: Record<string, any[]>; embeddingModelKey: string | null; indexedRevisions: Map<string, number> } | null} */
    let ragStatusSnapshot = null;
    if (cleanRagIndexStatuses.length > 0) {
      ragStatusSnapshot = readRagStatusesForSearch(service);
      const wantedSet = new Set(cleanRagIndexStatuses);
      const statusOptions = {
        extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
        ...(ragStatusSnapshot.embeddingModelKey ? { embeddingModelKey: ragStatusSnapshot.embeddingModelKey } : {}),
      };
      const ragEnabledCol = paperCols.has('rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled';
      const allPaperRows = db.prepare(`SELECT id, ${ragEnabledCol} FROM papers`).all();
      const { origPdfCountByPaper, sourceMetaByPaper } = readPdfSourceStateForSearch(db, {
        sourceCols,
        attachmentCols,
      });
      /** @type {string[]} */
      const matchingIds = [];
      for (const row of allPaperRows) {
        const isEnabled = row.ragEnabled !== 0 && row.ragEnabled !== false;
        const { effectiveStatus, sourceBlocked } = resolvePaperEffectiveRagStatus({
          paperId: row.id,
          ragEnabled: isEnabled,
          origPdfCount: origPdfCountByPaper.get(row.id) || 0,
          sourceMeta: sourceMetaByPaper.get(row.id) ?? null,
          ragSnap: ragStatusSnapshot,
          statusOptions,
        });
        if (sourceBlocked) continue;
        if (wantedSet.has(effectiveStatus)) {
          matchingIds.push(row.id);
        }
      }
      if (matchingIds.length === 0) {
        conditions.push('1 = 0');
      } else {
        conditions.push('p.id IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(matchingIds));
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
    const matchCount = conditions.length > 0
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM papers p ${whereClause}`).get(...params)?.n) || 0
      : Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n) || 0;
    const safeOffset = boundedInt(offset, 0, 0, 100000);
    const orderBy = sort === 'recent'
      ? `${paperCols.has('imported_at') ? 'p.imported_at' : 'p.updated_at'} DESC, p.title, p.id ASC`
      : sort === 'year'
        ? 'CAST(p.year AS INTEGER) DESC, p.title, p.id ASC'
        : sort === 'title'
          ? 'lower(p.title), p.id ASC'
          : 'p.sort_order, p.updated_at DESC, p.id ASC';
    const titleZhSelect = paperCols.has('title_zh') ? 'p.title_zh AS titleZh,' : 'NULL AS titleZh,';
    const itemTypeSelect = paperCols.has('item_type') ? 'p.item_type AS itemType,' : "'journalArticle' AS itemType,";
    const tierSelect = paperCols.has('tier') ? 'p.tier AS tier,' : 'NULL AS tier,';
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
        ${tierSelect}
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

    const paperIds = rows.map((/** @type {any} */ r) => r.id);
    /** @type {Map<string, string[]>} */
    const authorsByPaper = new Map();
    /** @type {Map<string, string[]>} */
    const affiliationsByPaper = new Map();
    /** @type {Map<string, string[]>} */
    const tagsByPaper = new Map();
    /** @type {Map<string, string[]>} */
    const categoryIdsByPaper = new Map();
    /** @type {Map<string, number>} */
    const referenceCountByPaper = new Map();
    /** @type {Set<string>} */
    const translatedPdfPaperIds = new Set();

    if (paperIds.length > 0) {
      const placeholders = paperIds.map(() => '?').join(', ');
      const affiliationSelect = authorCols.has('affiliation') ? ', affiliation' : '';
      const authorRows = db.prepare(`
        SELECT paper_id, name${affiliationSelect} FROM authors WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...paperIds);
      for (const row of authorRows) {
        const list = authorsByPaper.get(row.paper_id) ?? [];
        list.push(row.name);
        authorsByPaper.set(row.paper_id, list);

        const aff = cleanString(row.affiliation);
        if (aff) {
          const affList = affiliationsByPaper.get(row.paper_id) ?? [];
          if (!affList.includes(aff)) {
            affList.push(aff);
            affiliationsByPaper.set(row.paper_id, affList);
          }
        }
      }

      const tagRows = db.prepare(`
        SELECT paper_id, name FROM tags WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...paperIds);
      for (const row of tagRows) {
        const list = tagsByPaper.get(row.paper_id) ?? [];
        list.push(row.name);
        tagsByPaper.set(row.paper_id, list);
      }

      if (paperCategoryCols.size > 0) {
        const catRows = db.prepare(`
          SELECT paper_id, category_id FROM paper_categories WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
        `).all(...paperIds);
        for (const row of catRows) {
          const list = categoryIdsByPaper.get(row.paper_id) ?? [];
          list.push(row.category_id);
          categoryIdsByPaper.set(row.paper_id, list);
        }
      }

      if (referenceCols.size > 0) {
        const refRows = db.prepare(`
          SELECT paper_id, COUNT(*) AS cnt FROM paper_references WHERE paper_id IN (${placeholders}) GROUP BY paper_id
        `).all(...paperIds);
        for (const row of refRows) {
          referenceCountByPaper.set(row.paper_id, Number(row.cnt) || 0);
        }
      }

      if (attachmentCols.size > 0) {
        const transRows = db.prepare(`
          SELECT DISTINCT paper_id FROM attachments
          WHERE paper_id IN (${placeholders}) AND kind = 'translated-pdf' AND missing = 0
        `).all(...paperIds);
        for (const row of transRows) {
          translatedPdfPaperIds.add(row.paper_id);
        }
      }
    }

    /** @type {Map<string, string>} */
    const mineruStatusByPaper = new Map();
    /** @type {Map<string, string>} */
    const sourceStatusByPaper = new Map();
    /** @type {Map<string, string>} */
    const ragIndexStatusByPaper = new Map();

    if (shouldAttachProcessingStatus && paperIds.length > 0) {
      const placeholders = paperIds.map(() => '?').join(', ');
      if (ppsCols.has('mineru_status')) {
        const ppsRows = db.prepare(`
          SELECT paper_id AS paperId, mineru_status AS mineruStatus
          FROM paper_processing_status
          WHERE paper_id IN (${placeholders})
        `).all(...paperIds);
        for (const row of ppsRows) {
          mineruStatusByPaper.set(row.paperId, normalizeMineruStatus(row.mineruStatus));
        }
      }

      const { origPdfCountByPaper, sourceMetaByPaper } = readPdfSourceStateForSearch(db, {
        sourceCols,
        attachmentCols,
        paperIds,
      });

      for (const pid of paperIds) {
        const origCount = origPdfCountByPaper.get(pid) || 0;
        const srcMeta = sourceMetaByPaper.get(pid);
        const computedSourceStatus = srcMeta?.sourceStatus === 'ambiguous' || origCount > 1
          ? 'ambiguous'
          : (srcMeta?.sourceStatus || (srcMeta?.primaryAttachmentId || origCount === 1 ? 'single' : 'missing'));
        sourceStatusByPaper.set(pid, computedSourceStatus);
      }

      const ragSnap = ragStatusSnapshot ?? readRagStatusesForSearch(service);
      const statusOptions = {
        extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
        ...(ragSnap.embeddingModelKey ? { embeddingModelKey: ragSnap.embeddingModelKey } : {}),
      };
      for (const row of rows) {
        const isEnabled = row.ragEnabled !== 0 && row.ragEnabled !== false;
        const { effectiveStatus } = resolvePaperEffectiveRagStatus({
          paperId: row.id,
          ragEnabled: isEnabled,
          origPdfCount: origPdfCountByPaper.get(row.id) || 0,
          sourceMeta: sourceMetaByPaper.get(row.id) ?? null,
          ragSnap,
          statusOptions,
        });
        ragIndexStatusByPaper.set(row.id, effectiveStatus);
      }
    }

    const papers = rows.map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title,
      titleZh: row.titleZh || null,
      authors: authorsByPaper.get(row.id) || [],
      affiliations: affiliationsByPaper.get(row.id) || [],
      year: row.year || null,
      publication: row.publication || null,
      doi: row.doi || null,
      url: row.url || null,
      language: row.language || null,
      citationKey: row.citationKey || null,
      itemType: row.itemType || 'journalArticle',
      tier: row.tier || null,
      categoryIds: categoryIdsByPaper.get(row.id) || [],
      tags: tagsByPaper.get(row.id) || [],
      referenceCount: referenceCountByPaper.get(row.id) || 0,
      hasTranslatedPdf: translatedPdfPaperIds.has(row.id),
      isFavorite: Boolean(row.isFavorite),
      ragEnabled: row.ragEnabled !== 0 && row.ragEnabled !== false,
      updatedAt: Number(row.updatedAt) || 0,
      ...(shouldAttachProcessingStatus
        ? {
          ragIndexStatus: ragIndexStatusByPaper.get(row.id) || 'none',
          mineruStatus: mineruStatusByPaper.get(row.id) || 'unknown',
          sourceStatus: sourceStatusByPaper.get(row.id) || 'missing',
        }
        : {}),
    }));

    const hasMore = safeOffset + papers.length < matchCount;
    return {
      papers,
      total: papers.length,
      matchedTotal: matchCount,
      offset: safeOffset,
      hasMore,
      nextOffset: hasMore ? safeOffset + papers.length : null,
    };
  } finally {
    db.close();
  }
}

module.exports = {
  searchPapers,
};
