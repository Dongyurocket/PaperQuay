'use strict';

const { cleanString } = require('./utils.cjs');

/**
 * 文库 SQL 下推查询（方案 P2-1）：筛选/搜索/排序/分页在 SQLite 内完成，
 * 不再把全库加载进 JS。语义对齐 libraryStore.cjs 的 paperMatches/sortPapers，
 * 已知的可控差异：
 * - 排序使用 SQLite 序列（BINARY/lower()），与 JS localeCompare 在非 ASCII
 *   并列时可能不同；分页稳定性的唯一兜底是 p.id ASC。
 * - recent 系统分类同毫秒导入的并列顺序可能不同。
 */

const RECENT_CATEGORY_SIZE = 30;
const MAX_QUERY_LIMIT = 5000;
const DEFAULT_QUERY_LIMIT = 300;

const SEARCH_COLUMNS = ['title', 'title_zh', 'year', 'publication', 'doi', 'abstract_text', 'citation_key', 'user_note'];

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function normalizePage(request = {}) {
  const rawLimit = Number(request.limit);
  const rawOffset = Number(request.offset);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.trunc(rawLimit)))
    : DEFAULT_QUERY_LIMIT;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;

  return { limit, offset };
}

/**
 * 构建筛选 WHERE 片段。返回 { cteSql, whereSql, params }，params 顺序与
 * SQL 文本中的占位符顺序一致（递归 CTE 的参数在最前）。
 */
function buildLibraryFilter(db, request = {}) {
  const where = [];
  const params = [];
  let cteSql = '';

  const categoryId = cleanString(request.categoryId);
  if (categoryId) {
    const category = db
      .prepare(
        'SELECT id, system_key AS systemKey FROM categories WHERE id = ? OR (is_system = 1 AND system_key = ?)',
      )
      .get(categoryId, categoryId);

    if (category?.systemKey === 'recent') {
      where.push(
        `p.id IN (SELECT id FROM papers ORDER BY imported_at DESC, title ASC LIMIT ${RECENT_CATEGORY_SIZE})`,
      );
    } else if (category?.systemKey === 'uncategorized') {
      where.push('NOT EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id)');
    } else if (category?.systemKey === 'favorites') {
      where.push('p.is_favorite = 1');
    } else if (category?.systemKey === 'all') {
      // "所有文献"系统分类：不限制分类，与 JS paperMatches 语义保持一致。
    } else if (category && !category.systemKey) {
      cteSql = `WITH RECURSIVE filter_cat_ids(id) AS (
        SELECT ?
        UNION
        SELECT c.id FROM categories c JOIN filter_cat_ids f ON c.parent_id = f.id
      )`;
      params.push(category.id);
      where.push(
        'EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id AND pc.category_id IN (SELECT id FROM filter_cat_ids))',
      );
    } else {
      // 未知分类：与 JS paperMatches 一致，匹配为空。
      where.push('1 = 0');
    }
  }

  if (request.ragEnabled === true) {
    where.push('COALESCE(p.rag_enabled, 1) != 0');
  } else if (request.ragEnabled === false) {
    where.push('p.rag_enabled = 0');
  }

  const tagId = cleanString(request.tagId);
  if (tagId) {
    where.push('EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND t.id = ?)');
    params.push(tagId);
  }

  if (typeof request.favorite === 'boolean') {
    where.push('p.is_favorite = ?');
    params.push(request.favorite ? 1 : 0);
  }
  if (Array.isArray(request.tagIds) && request.tagIds.length > 0) {
    const cleanTagIds = [...new Set(request.tagIds.map(cleanString).filter(Boolean))];
    if (cleanTagIds.length > 0) {
      if (request.tagMatchMode === 'all') {
        for (const idValue of cleanTagIds) {
          where.push('EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND t.id = ?)');
          params.push(idValue);
        }
      } else {
        where.push('EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND t.id IN (SELECT value FROM json_each(?)))');
        params.push(JSON.stringify(cleanTagIds));
      }
    }
  }
  if (Array.isArray(request.excludeTagIds) && request.excludeTagIds.length > 0) {
    const cleanExcludeIds = [...new Set(request.excludeTagIds.map(cleanString).filter(Boolean))];
    if (cleanExcludeIds.length > 0) {
      where.push('NOT EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND t.id IN (SELECT value FROM json_each(?)))');
      params.push(JSON.stringify(cleanExcludeIds));
    }
  }
  if (Array.isArray(request.tiers) && request.tiers.length > 0) {
    const cleanTiers = [...new Set(request.tiers.map(cleanString).filter(Boolean))];
    const includeUnassigned = cleanTiers.includes('unassigned');
    const assignedTiers = cleanTiers.filter((value) => value !== 'unassigned');
    if (includeUnassigned && assignedTiers.length > 0) {
      where.push("(p.tier IS NULL OR TRIM(p.tier) = '' OR p.tier IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(assignedTiers));
    } else if (includeUnassigned) {
      where.push("(p.tier IS NULL OR TRIM(p.tier) = '')");
    } else if (assignedTiers.length > 0) {
      where.push('p.tier IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(assignedTiers));
    }
  }
  if (Array.isArray(request.itemTypes) && request.itemTypes.length > 0) {
    where.push('p.item_type IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(request.itemTypes));
  }
  if (Array.isArray(request.paperIds)) {
    where.push('p.id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(request.paperIds));
  }
  if (Number.isInteger(request.yearFrom) || Number.isInteger(request.yearTo)) {
    where.push("p.year GLOB '[0-9][0-9][0-9][0-9]'");
    if (Number.isInteger(request.yearFrom)) { where.push('CAST(p.year AS INTEGER) >= ?'); params.push(request.yearFrom); }
    if (Number.isInteger(request.yearTo)) { where.push('CAST(p.year AS INTEGER) <= ?'); params.push(request.yearTo); }
  }
  if (request.readStatus === 'finished') {
    where.push('COALESCE(p.reading_progress, 0) >= 1');
  } else if (request.readStatus === 'reading') {
    where.push('(p.last_read_at IS NOT NULL OR COALESCE(p.reading_progress, 0) > 0) AND COALESCE(p.reading_progress, 0) < 1');
  } else if (request.readStatus === 'unread') {
    where.push('p.last_read_at IS NULL AND COALESCE(p.reading_progress, 0) <= 0');
  }
  if (Number.isFinite(request.readAfter)) { where.push('p.last_read_at >= ?'); params.push(request.readAfter); }
  for (const [field, predicate] of [
    ['hasPdf', "a.kind = 'pdf' AND a.missing = 0"],
    ['hasTranslatedPdf', "a.kind = 'translated-pdf' AND a.missing = 0"],
    ['missingFile', 'a.missing != 0'],
  ]) {
    if (typeof request[field] === 'boolean') {
      where.push(`${request[field] ? '' : 'NOT '}EXISTS (SELECT 1 FROM attachments a WHERE a.paper_id = p.id AND ${predicate})`);
    }
  }
  if (typeof request.hasSummary === 'boolean') {
    // SQLite trim 默认只处理空格；列出 ECMAScript String.trim 的所有空白字符。
    where.push(`${request.hasSummary ? '' : 'NOT '}(length(trim(COALESCE(p.ai_summary, ''), ?)) > 0)`);
    params.push('\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff');
  }
  const mineruStatus = cleanString(request.mineruStatus).toLowerCase();
  if (mineruStatus === 'parsed' || mineruStatus === 'available') {
    where.push("EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status IN ('parsed', 'available'))");
  } else if (mineruStatus === 'missing') {
    where.push("EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status = 'missing')");
  } else if (mineruStatus === 'unknown') {
    where.push("NOT EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status IN ('parsed', 'available', 'missing'))");
  }
  if (typeof request.mineruParsed === 'boolean') {
    where.push(
      request.mineruParsed
        ? "EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status IN ('parsed', 'available'))"
        : "NOT EXISTS (SELECT 1 FROM paper_processing_status pps WHERE pps.paper_id = p.id AND pps.mineru_status IN ('parsed', 'available'))",
    );
  }
  const source = cleanString(request.source);
  if (source) { where.push('p.source = ?'); params.push(source); }

  const search = cleanString(request.search).toLowerCase();
  if (search) {
    const like = `%${escapeLike(search)}%`;
    const clauses = SEARCH_COLUMNS.map(
      (column) => `lower(COALESCE(p.${column}, '')) LIKE ? ESCAPE '\\'`,
    );
    clauses.push(
      `EXISTS (SELECT 1 FROM paper_keywords k WHERE k.paper_id = p.id AND lower(k.keyword) LIKE ? ESCAPE '\\')`,
    );
    clauses.push(
      `EXISTS (SELECT 1 FROM authors a WHERE a.paper_id = p.id AND lower(a.name) LIKE ? ESCAPE '\\')`,
    );
    clauses.push(
      `EXISTS (SELECT 1 FROM tags t WHERE t.paper_id = p.id AND lower(t.name) LIKE ? ESCAPE '\\')`,
    );
    where.push(`(${clauses.join(' OR ')})`);
    for (let index = 0; index < clauses.length; index += 1) params.push(like);
  }

  return {
    cteSql,
    whereSql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

/**
 * 排序子句。所有排序都以 p.id ASC 兜底，保证分页边界稳定（方案 §3.2）。
 * manual 固定升序，与 JS sortPapers 一致。
 */
function libraryOrderClause(request = {}) {
  const sortBy = cleanString(request.sortBy) || 'manual';
  const direction = request.sortDirection === 'asc' ? 'ASC' : 'DESC';

  switch (sortBy) {
    case 'title':
      return `ORDER BY CASE WHEN p.title IS NULL OR TRIM(p.title) = '' THEN 1 ELSE 0 END ASC, lower(TRIM(COALESCE(p.title, ''))) ${direction}, p.id ASC`;
    case 'year':
      return `ORDER BY CASE WHEN p.year IS NULL OR TRIM(p.year) = '' THEN 1 ELSE 0 END ASC, TRIM(COALESCE(p.year, '')) ${direction}, p.id ASC`;
    case 'author': {
      const firstAuthor = '(SELECT a.name FROM authors a WHERE a.paper_id = p.id ORDER BY a.sort_order LIMIT 1)';
      return `ORDER BY CASE WHEN ${firstAuthor} IS NULL OR TRIM(${firstAuthor}) = '' THEN 1 ELSE 0 END ASC, lower(TRIM(COALESCE(${firstAuthor}, ''))) ${direction}, p.id ASC`;
    }
    case 'tier':
      return `ORDER BY CASE WHEN p.tier IS NULL OR TRIM(p.tier) = '' THEN 1 ELSE 0 END ASC, CASE p.tier WHEN 'T1' THEN 1 WHEN 'T2' THEN 2 WHEN 'T3' THEN 3 WHEN 'ref' THEN 4 WHEN 'archive' THEN 5 ELSE 6 END ${direction}, p.id ASC`;
    case 'updatedAt':
      return `ORDER BY CASE WHEN p.updated_at IS NULL THEN 1 ELSE 0 END ASC, p.updated_at ${direction}, p.id ASC`;
    case 'lastReadAt':
      return `ORDER BY CASE WHEN p.last_read_at IS NULL THEN 1 ELSE 0 END ASC, COALESCE(p.last_read_at, 0) ${direction}, p.id ASC`;
    case 'importedAt':
      return `ORDER BY CASE WHEN p.imported_at IS NULL THEN 1 ELSE 0 END ASC, p.imported_at ${direction}, p.id ASC`;
    default:
      return 'ORDER BY p.sort_order ASC, p.id ASC';
  }
}

module.exports = {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  RECENT_CATEGORY_SIZE,
  buildLibraryFilter,
  escapeLike,
  libraryOrderClause,
  normalizePage,
};
