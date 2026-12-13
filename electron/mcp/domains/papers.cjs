'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');

/** @returns {any} */
function loadLibraryDatabaseStore() {
  return require('../../backend/libraryDatabaseStore.cjs');
}

/** @returns {any} */
function loadCitationFormat() {
  return require('../citationFormat.cjs');
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function searchPapers(service, {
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
  const db = service.getLibraryDb();
  if (!db) {
    return {
      papers: [],
      total: 0,
      message: `Library database not found at: ${service.appPaths.libraryDatabasePath}`,
    };
  }

  try {
    const cleanQuery = cleanString(query).toLowerCase();
    const cleanTag = cleanString(tag).toLowerCase();
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
    const paperCols = getTableColumns(db, 'papers');

    /** @type {string[]} */
    const conditions = [];
    /** @type {any[]} */
    const params = [];

    if (cleanTag) {
      conditions.push(`p.id IN (SELECT paper_id FROM tags WHERE lower(name) = ?)`);
      params.push(cleanTag);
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

    const paperIds = rows.map((/** @type {any} */ r) => r.id);
    /** @type {Map<string, string[]>} */
    const authorsByPaper = new Map();
    /** @type {Map<string, string[]>} */
    const tagsByPaper = new Map();

    if (paperIds.length > 0) {
      const placeholders = paperIds.map(() => '?').join(', ');
      const authorRows = db.prepare(`
        SELECT paper_id, name FROM authors WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...paperIds);
      for (const row of authorRows) {
        const list = authorsByPaper.get(row.paper_id) ?? [];
        list.push(row.name);
        authorsByPaper.set(row.paper_id, list);
      }

      const tagRows = db.prepare(`
        SELECT paper_id, name FROM tags WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
      `).all(...paperIds);
      for (const row of tagRows) {
        const list = tagsByPaper.get(row.paper_id) ?? [];
        list.push(row.name);
        tagsByPaper.set(row.paper_id, list);
      }
    }

    const papers = rows.map((/** @type {any} */ row) => ({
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

/**
 * 文库家底：文献、分类、附件、索引与笔记的汇总统计。
 * @param {any} service
 * @param {{ includeTags?: boolean; recentLimit?: number; topCategories?: number }} [options]
 */
function getLibraryOverview(service, { includeTags = false, recentLimit = 5, topCategories = 10 } = {}) {
  const db = service.getLibraryDb();
  if (!db) {
    return {
      available: false,
      message: `Library database not found at: ${service.appPaths.libraryDatabasePath}`,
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
        `).all(safeCategories).map((/** @type {any} */ row) => ({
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
    `).all(safeRecent).map((/** @type {any} */ row) => ({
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
        `).all().map((/** @type {any} */ row) => ({ name: row.name, count: Number(row.count) || 0 }))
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
      ...service.getKnowledgeBaseStats(),
      ...service.getNotesStats(),
    };
  } finally {
    db.close();
  }
}

/**
 * 按 paperIds 导出 BibTeX / RIS / CSL-JSON，字段映射与桌面端导出保持一致。
 * @param {any} service
 * @param {{ paperIds?: string[]; format?: string; includeAbstract?: boolean }} [options]
 */
function exportCitations(service, { paperIds = [], format = 'bibtex', includeAbstract = true } = {}) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (ids.length === 0) throw new Error('paperIds is required');
  if (ids.length > 50) throw new Error('At most 50 papers can be exported per call');
  const normalizedFormat = cleanString(format).toLowerCase() || 'bibtex';
  if (!['bibtex', 'ris', 'csl-json'].includes(normalizedFormat)) {
    throw new Error(`Unsupported citation format: ${format}. Use bibtex, ris, or csl-json.`);
  }

  const db = service.getLibraryDb();
  if (!db) throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);

  try {
    const placeholders = ids.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM papers WHERE id IN (${placeholders})`).all(...ids);
    const byId = new Map(rows.map((/** @type {any} */ row) => [row.id, row]));
    const authorRows = db.prepare(`
      SELECT paper_id, name, given_name AS givenName, family_name AS familyName
      FROM authors WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
    `).all(...ids);
    const keywordRows = db.prepare(`
      SELECT paper_id, keyword FROM paper_keywords WHERE paper_id IN (${placeholders}) ORDER BY paper_id, sort_order
    `).all(...ids);
    /** @type {Map<string, Array<Record<string, any>>>} */
    const authorsByPaper = new Map();
    for (const row of authorRows) {
      const list = authorsByPaper.get(row.paper_id) ?? [];
      list.push({ name: row.name, givenName: row.givenName, familyName: row.familyName });
      authorsByPaper.set(row.paper_id, list);
    }
    /** @type {Map<string, string[]>} */
    const keywordsByPaper = new Map();
    for (const row of keywordRows) {
      const list = keywordsByPaper.get(row.paper_id) ?? [];
      list.push(row.keyword);
      keywordsByPaper.set(row.paper_id, list);
    }

    const papers = ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((/** @type {any} */ row) => ({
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

    const { formatBibtex, formatRis, formatCslJson } = loadCitationFormat();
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

/**
 * PDF 高亮与区域批注，按页码排序，供精读与写作引用。
 * @param {any} service
 * @param {{ paperId?: string; type?: string; pageNumber?: number | string | null; limit?: number; offset?: number }} [options]
 */
function listAnnotations(service, { paperId = '', type = 'all', pageNumber = null, limit = 50, offset = 0 } = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const safeLimit = boundedInt(limit, 50, 1, 100);
  const safeOffset = boundedInt(offset, 0, 0, 100000);
  const wantedType = cleanString(type).toLowerCase() || 'all';
  if (!['all', 'highlight', 'area'].includes(wantedType)) {
    throw new Error(`Unsupported annotation type: ${type}. Use all, highlight, or area.`);
  }

  const notesDb = service.getNotesDb();
  if (!notesDb) {
    return { paperId: id, annotations: [], total: 0, message: `Notes database not found at: ${service.appPaths.notesDatabasePath}` };
  }

  try {
    const columns = getTableColumns(notesDb, 'notes');
    if (columns.size === 0) return { paperId: id, annotations: [], total: 0 };
    const candidates = paperIdCandidates(id);
    const placeholders = candidates.map(() => '?').join(', ');
    const conditions = ['deleted_at IS NULL', "type IN ('highlight', 'area')", `paper_id IN (${placeholders})`];
    /** @type {any[]} */
    const params = [...candidates];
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

    const annotations = rows.map((/** @type {any} */ row) => {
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

/**
 * 一次调用给出单篇文献的精读上下文：元数据、索引状态、大纲、批注、笔记与参考文献。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getPaperBrief(service, {
  paperId = '',
  includeOutline = true,
  outlineLimit = 30,
  outlineMaxDepth = 2,
  includeAiSummary = true,
  includeAnnotations = true,
  annotationLimit = 5,
  referenceLimit = 10,
} = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const details = service.getPaperDetails({ paperId: id });
  if (!details) throw new Error(`Paper does not exist: ${id}`);

  /** @type {Record<string, any>} */
  let index = details.ragEnabled === false
    ? { available: false, indexed: false, status: 'excluded', preservedIndex: false }
    : { available: false, indexed: false };
  const ragDb = service.getRagDb();
  if (ragDb) {
    try {
      const ragIndexColumns = getTableColumns(ragDb, 'rag_indexes');
      if (ragIndexColumns.size > 0) {
        const docCandidates = paperIdCandidates(id);
        const docPlaceholders = docCandidates.map(() => '?').join(', ');
        const totalChunksExpression = ragIndexColumns.has('total_chunk_count')
          ? 'total_chunk_count'
          : 'NULL';
        const indexedChunksExpression = ragIndexColumns.has('indexed_chunk_count')
          ? 'indexed_chunk_count'
          : 'NULL';
        const indexedAtExpression = ragIndexColumns.has('indexed_at')
          ? 'indexed_at'
          : 'NULL';
        const row = ragDb.prepare(`
          SELECT status, ${totalChunksExpression} AS totalChunks,
            ${indexedChunksExpression} AS indexedChunks,
            ${indexedAtExpression} AS indexedAt
          FROM rag_indexes WHERE document_key IN (${docPlaceholders}) AND source_type != 'note'
          ORDER BY CASE WHEN status = 'ready' THEN 0 ELSE 1 END,
            CASE WHEN document_key = ? THEN 0 ELSE 1 END,
            ${indexedAtExpression} DESC LIMIT 1
        `).get(...docCandidates, id);
        if (details.ragEnabled === false) {
          index = row
            ? {
                available: true,
                indexed: false,
                status: 'excluded',
                preservedIndex: row.status === 'ready',
                preservedStatus: row.status,
                totalChunks: Number(row.totalChunks) || 0,
                indexedChunks: Number(row.indexedChunks) || 0,
                indexedAt: Number(row.indexedAt) || 0,
              }
            : {
                available: true,
                indexed: false,
                status: 'excluded',
                preservedIndex: false,
              };
        } else {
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
      }
    } finally {
      ragDb.close();
    }
  }

  const notesStats = service.getNotesStats({ paperId: id }).notes;
  const references = service.listPaperReferences({ paperId: id, limit: boundedInt(referenceLimit, 10, 1, 50), resolveInLibrary: true });
  const annotations = includeAnnotations
    ? service.listAnnotations({ paperId: id, limit: boundedInt(annotationLimit, 5, 1, 20) })
    : null;
  const safeOutlineLimit = boundedInt(outlineLimit, 30, 1, 200);
  const outline = includeOutline
    ? service.getPaperOutline({ paperId: id, maxDepth: boundedInt(outlineMaxDepth, 2, 1, 6) })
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
    ...(outline
      ? {
          outline: {
            source: outline.source,
            total: outline.total,
            sections: outline.sections.slice(0, safeOutlineLimit),
            truncated: outline.total > safeOutlineLimit,
            returned: outline.sections.slice(0, safeOutlineLimit).length,
          },
        }
      : {}),
    ...(annotations ? { annotations: { total: annotations.total, items: annotations.annotations } } : {}),
    references: { total: references.total, items: references.references },
  };
}

/**
 * @param {any} service
 * @param {{ paperId?: string }} [options]
 */
function getPaperDetails(service, { paperId } = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');

  const db = service.getLibraryDb();
  if (!db) {
    throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);
  }

  try {
    const paper = db.prepare(`SELECT * FROM papers WHERE id = ?`).get(id);
    if (!paper) return null;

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
    `).all(id).map((/** @type {any} */ r) => r.keyword);

    const categoryIds = db.prepare(`
      SELECT category_id FROM paper_categories WHERE paper_id = ? ORDER BY sort_order
    `).all(id).map((/** @type {any} */ r) => r.category_id);

    const attCols = getTableColumns(db, 'attachments');
    const attLanguageSelect = attCols.has('language') ? 'language,' : 'NULL AS language,';
    const attachments = db.prepare(`
      SELECT id, kind, ${attLanguageSelect} stored_path AS storedPath, relative_path AS relativePath,
        file_name AS fileName, file_size AS fileSize, missing
      FROM attachments WHERE paper_id = ? ORDER BY created_at
    `).all(id).map((/** @type {any} */ att) => ({
      ...att,
      language: att.language ?? null,
      missing: Boolean(att.missing),
    }));

    return {
      id: paper.id,
      title: paper.title,
      titleZh: paper.title_zh || null,
      authors: authors.map((/** @type {any} */ a) => a.name),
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
      tags: tags.map((/** @type {any} */ t) => t.name),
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

/**
 * 只读：列出全部分类（含系统分类）及文献计数，供写工具发现 categoryId。
 * @param {any} service
 */
function listCategories(service) {
  const db = service.getLibraryDb();
  if (!db) {
    return {
      categories: [],
      total: 0,
      message: `Library database not found at: ${service.appPaths.libraryDatabasePath}`,
    };
  }
  try {
    if (getTableColumns(db, 'categories').size === 0) {
      return { categories: [], total: 0 };
    }
    const { listCategoriesWithCountsFromDb } = loadLibraryDatabaseStore();
    const categories = listCategoriesWithCountsFromDb(db).map((/** @type {any} */ category) => ({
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
    db.close();
  }
}

module.exports = {
  exportCitations,
  getLibraryOverview,
  getPaperBrief,
  getPaperDetails,
  listAnnotations,
  listCategories,
  searchPapers,
};
