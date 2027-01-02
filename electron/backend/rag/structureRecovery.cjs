'use strict';

const { createHash } = require('node:crypto');
const { buildDocumentOutlineTree } = require('../../../src/shared/longDocOutline.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { cleanString } = require('../textUtils.cjs');

const MAX_OUTLINE_NODES = 5000;
const MAX_DERIVED_PAGE_COUNT = 5000;

// This module also runs on read-only legacy databases, before any schema migration.
function structureTables(db) {
  return new Set(db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table'
      AND name IN ('rag_documents', 'rag_nodes', 'rag_indexes', 'rag_chunks')
  `).all().map((row) => row.name));
}

function excludedKeys(values, exactPhysicalKey) {
  const blocked = new Set();
  if (!Array.isArray(values) && !(values instanceof Set)) return blocked;
  for (const value of values) {
    const key = cleanString(value);
    if (!key) continue;
    if (exactPhysicalKey) {
      // Membership follows the canonical paper even when source lookup is pinned.
      blocked.add(canonicalPaperId(key));
    } else {
      blocked.add(key);
      for (const alias of paperIdCandidates(key)) blocked.add(alias);
    }
  }
  return blocked;
}

function mapDocument(row) {
  if (!row) return null;
  return {
    documentKey: row.document_key,
    sourceType: row.source_type,
    pageCount: Number(row.page_count) || 0,
    headingCount: Number(row.heading_count) || 0,
    totalChunkCount: Number(row.total_chunk_count) || 0,
    docType: row.doc_type || 'paper',
    isLongDocument: Boolean(row.is_long_document),
    longDocOverride: row.long_doc_override == null ? null : Boolean(row.long_doc_override),
    outlinePreferred: Boolean(row.outline_preferred),
    structureSource: row.structure_source || 'synthetic',
    structureConfidence: Number(row.structure_confidence) || 0,
    overviewStatus: row.overview_status || 'none',
    overviewJson: row.overview_json ?? null,
    overviewModelKey: row.overview_model_key ?? null,
    updatedAt: Number(row.updated_at) || 0,
    ...(row.title != null ? { title: row.title } : {}),
  };
}

function sourceRank(sourceType) {
  if (sourceType === 'mineru-markdown') return 0;
  if (sourceType === 'pdf-text') return 1;
  return 2;
}

function resolveOverviewSource(db, request, options = {}) {
  const documentKey = cleanString(request?.documentKey);
  const requested = cleanString(request?.sourceType);
  if (!documentKey || requested === 'note') return null;
  const exact = options.exactPhysicalKey === true;
  const keys = exact
    ? [documentKey]
    : [...new Set([documentKey, ...paperIdCandidates(documentKey)])];
  const blocked = excludedKeys(request?.excludedDocumentKeys, exact);
  const allowed = keys.filter((key) => !blocked.has(exact ? canonicalPaperId(key) : key));
  if (!allowed.length) return null;

  const tables = structureTables(db);
  const pinned = requested && requested !== 'auto';
  const where = `document_key IN (${allowed.map(() => '?').join(', ')})
    AND ${pinned ? 'source_type = ?' : "source_type != 'note'"}`;
  const params = pinned ? [...allowed, requested] : allowed;
  function rows(table, projection = '*') {
    if (!tables.has(table)) return [];
    return db.prepare(`SELECT ${projection} FROM ${table} WHERE ${where}`).all(...params);
  }

  const pairs = new Map();
  function candidate(row) {
    const key = JSON.stringify([row.document_key, row.source_type]);
    if (!pairs.has(key)) {
      pairs.set(key, {
        documentKey: row.document_key, sourceType: row.source_type,
        indexRow: null, document: null, hasNodes: false,
      });
    }
    return pairs.get(key);
  }

  const indexes = rows('rag_indexes');
  for (const row of indexes) candidate(row).indexRow = row;
  for (const row of rows('rag_documents')) candidate(row).document = mapDocument(row);
  const distinctPairs = 'DISTINCT document_key, source_type';
  for (const row of rows('rag_nodes', distinctPairs)) candidate(row).hasNodes = true;
  // Only fixtures without any matching index row may introduce a chunks-only source.
  if (!indexes.length) {
    for (const row of rows('rag_chunks', distinctPairs)) candidate(row);
  }

  const probe = tables.has('rag_chunks') ? db.prepare(`
    SELECT EXISTS(SELECT 1 FROM rag_chunks WHERE document_key = ? AND source_type = ?) AS hasChunks,
           EXISTS(SELECT 1 FROM rag_chunks WHERE document_key = ? AND source_type = ?
             AND trim(COALESCE(text, ''), ' ' || char(9) || char(10) || char(13)) != '') AS hasNonEmptyText
  `) : null;
  const ranked = [];
  for (const pair of pairs.values()) {
    const { documentKey: key, sourceType, indexRow, document, hasNodes } = pair;
    const flags = probe?.get(key, sourceType, key, sourceType);
    const hasChunks = Boolean(flags?.hasChunks);
    const hasNonEmptyText = Boolean(flags?.hasNonEmptyText);
    if (!hasNodes && !document && !hasChunks) continue;
    const ready = indexRow?.status === 'ready' || indexRow?.lexical_ready_at != null;
    let tier = 3;
    if (hasNodes && hasNonEmptyText) tier = 1;
    else if (hasNonEmptyText && (ready || !indexes.length)) tier = 2;
    ranked.push({
      tier,
      source: {
        documentKey: key, sourceType,
        sourceSignature: indexRow?.source_signature ?? null,
        title: cleanString(indexRow?.title) || cleanString(document?.title),
        hasNodes, hasChunks, hasNonEmptyText, hasDocumentMeta: Boolean(document), document,
      },
    });
  }
  ranked.sort((a, b) => a.tier - b.tier
    || sourceRank(a.source.sourceType) - sourceRank(b.source.sourceType)
    || Number(b.source.documentKey === documentKey) - Number(a.source.documentKey === documentKey)
    || a.source.sourceType.localeCompare(b.source.sourceType));
  return ranked[0]?.source ?? null;
}

function readStructureBuildInputs(db, { documentKey, sourceType, title }) {
  const tables = structureTables(db);
  const document = tables.has('rag_documents')
    ? mapDocument(db.prepare('SELECT * FROM rag_documents WHERE document_key = ? AND source_type = ?')
      .get(documentKey, sourceType))
    : null;
  const columns = new Set(db.prepare('PRAGMA table_info(rag_chunks)').all().map((row) => row.name));
  // Guard in SQLite before even decoding an oversized INTEGER into a JS number.
  const chunks = columns.size ? db.prepare(`
    SELECT chunk_id AS chunkId, chunk_index AS chunkIndex,
           CASE WHEN page_index >= 0 AND page_index < ? THEN page_index END AS pageIndex,
           text, ${columns.has('section_path') ? 'section_path' : 'NULL'} AS sectionPath
    FROM rag_chunks WHERE document_key = ? AND source_type = ?
    ORDER BY chunk_index ASC, chunk_id ASC
  `).all(MAX_DERIVED_PAGE_COUNT, documentKey, sourceType) : [];
  return {
    chunks,
    title: cleanString(title) || cleanString(document?.title),
    docType: document?.docType ?? 'paper',
    longDocOverride: document?.longDocOverride ?? null,
    document,
    hasNonEmptyText: chunks.some((chunk) => cleanString(chunk.text) !== ''),
  };
}

function parseSectionPath(value) {
  if (!value) return [];
  try {
    const path = JSON.parse(value);
    return Array.isArray(path) ? path.map(cleanString).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function outlineNode(node, row) {
  const summaryText = row?.summary_text ?? null;
  const compact = cleanString(summaryText).replace(/\s+/g, ' ');
  return {
    ...node,
    pageNumber: node.pageStart == null ? null : node.pageStart + 1,
    pageStartIndex: node.pageStart,
    pageEndIndex: node.pageEnd,
    hasSummary: Boolean(compact),
    summaryStatus: row?.summary_status || 'none',
    summaryText,
    summaryPreview: compact.length > 240 ? `${compact.slice(0, 239).trimEnd()}…` : compact || null,
    summaryModelKey: row?.summary_model_key ?? null,
    summaryInputFingerprint: row?.summary_input_fingerprint ?? null,
  };
}

function mapOutlineNodeRow(row) {
  return outlineNode({
    nodeId: row.node_id,
    parentNodeId: row.parent_node_id ?? null,
    depth: Number(row.depth) || 1,
    ordinal: Number(row.ordinal) || 0,
    title: row.title,
    sectionPath: parseSectionPath(row.section_path_json),
    role: row.role || 'body',
    pageStart: row.page_start == null ? null : Number(row.page_start),
    pageEnd: row.page_end == null ? null : Number(row.page_end),
    chunkStart: row.chunk_start == null ? null : Number(row.chunk_start),
    chunkEnd: row.chunk_end == null ? null : Number(row.chunk_end),
    chunkCount: Number(row.chunk_count) || 0,
    tokenEstimate: Number(row.token_estimate) || 0,
  }, row);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function computeStructureFingerprint(nodes, structureSource) {
  const tuples = nodes.map((node) => [
    node.nodeId, node.parentNodeId, node.depth, node.ordinal, node.title, node.role,
    node.pageStart, node.pageEnd, node.chunkStart, node.chunkEnd, node.chunkCount,
  ]);
  tuples.sort((a, b) => a[3] - b[3] || compareIds(a[0], b[0]));
  return createHash('sha256').update(JSON.stringify([structureSource, tuples])).digest('hex');
}

function computeNodeChunkFingerprint(chunks) {
  const tuples = chunks.map((chunk) => [
    chunk.chunkId ?? chunk.chunk_id, chunk.chunkIndex ?? chunk.chunk_index,
    chunk.pageIndex ?? chunk.page_index, chunk.text,
  ]);
  tuples.sort((a, b) => a[1] - b[1] || compareIds(a[0], b[0]));
  const hash = createHash('sha256');
  for (const tuple of tuples) hash.update(JSON.stringify(tuple));
  return hash.digest('hex');
}

function outlineResult(source, origin, unavailableReason, nodes = [], totalCount = 0, explicitFingerprint = null) {
  const document = source.document ?? null;
  const structureSource = unavailableReason === 'excluded'
    ? 'excluded'
    : document?.structureSource ?? 'synthetic';
  const structureFingerprint = unavailableReason
    ? ''
    : (explicitFingerprint ?? computeStructureFingerprint(nodes, structureSource));
  return {
    origin, unavailableReason,
    documentKey: source.documentKey,
    sourceType: source.sourceType,
    sourceSignature: source.sourceSignature ?? null,
    structureFingerprint,
    document, nodes, totalCount, truncated: totalCount > MAX_OUTLINE_NODES,
    structureSource,
    structureConfidence: document?.structureConfidence ?? 0,
    isLongDocument: document?.isLongDocument ?? false,
    outlinePreferred: document?.outlinePreferred ?? false,
    pageCount: document?.pageCount ?? 0,
    docType: document?.docType ?? 'paper',
  };
}

function buildDerivedOverviewOutline(db, request) {
  const target = {
    documentKey: cleanString(request?.documentKey),
    sourceType: cleanString(request?.sourceType) || 'auto',
  };
  const exactPhysicalKey = request?.exactPhysicalKey === true;
  const blocked = excludedKeys(request?.excludedDocumentKeys, exactPhysicalKey);
  if (blocked.has(exactPhysicalKey ? canonicalPaperId(target.documentKey) : target.documentKey)) {
    return outlineResult(target, 'unavailable', 'excluded');
  }
  const resolved = resolveOverviewSource(db, request, { exactPhysicalKey });
  if (!resolved) return outlineResult(target, 'unavailable', 'not_indexed');
  if (resolved.hasNodes) {
    const { documentKey, sourceType } = resolved;
    const rows = db.prepare(`
      SELECT * FROM rag_nodes WHERE document_key = ? AND source_type = ?
      ORDER BY ordinal ASC, node_id ASC LIMIT ?
    `).all(documentKey, sourceType, MAX_OUTLINE_NODES);
    const mapped = rows.map(mapOutlineNodeRow);
    const structureSource = resolved.document?.structureSource ?? 'synthetic';
    let totalCount = rows.length;
    let structureFingerprint = computeStructureFingerprint(mapped, structureSource);
    if (rows.length >= MAX_OUTLINE_NODES) {
      // Fingerprint the complete persisted tree so estimate and generation share one identity even > 5,000 nodes.
      const allMetaRows = db.prepare(`
        SELECT node_id, parent_node_id, depth, ordinal, title, role,
               page_start, page_end, chunk_start, chunk_end, chunk_count
        FROM rag_nodes WHERE document_key = ? AND source_type = ?
        ORDER BY ordinal ASC, node_id ASC
      `).all(documentKey, sourceType);
      totalCount = allMetaRows.length;
      if (totalCount > rows.length) {
        structureFingerprint = computeStructureFingerprint(
          allMetaRows.map((row) => ({
            nodeId: row.node_id,
            parentNodeId: row.parent_node_id ?? null,
            depth: Number(row.depth) || 1,
            ordinal: Number(row.ordinal) || 0,
            title: row.title,
            role: row.role || 'body',
            pageStart: row.page_start == null ? null : Number(row.page_start),
            pageEnd: row.page_end == null ? null : Number(row.page_end),
            chunkStart: row.chunk_start == null ? null : Number(row.chunk_start),
            chunkEnd: row.chunk_end == null ? null : Number(row.chunk_end),
            chunkCount: Number(row.chunk_count) || 0,
          })),
          structureSource,
        );
      }
    }
    return outlineResult(resolved, 'persisted', null, mapped, totalCount, structureFingerprint);
  }
  if (!resolved.hasNonEmptyText) {
    return outlineResult(resolved, 'unavailable', resolved.hasChunks ? 'no_text' : 'not_indexed');
  }

  const inputs = readStructureBuildInputs(db, resolved);
  const tree = buildDocumentOutlineTree({
    chunks: inputs.chunks,
    title: inputs.title,
    itemType: request?.itemType,
    isbn: request?.isbn,
    publisher: request?.publisher,
    institution: request?.institution,
    reportNumber: request?.reportNumber,
    printedToc: request?.printedToc,
    tocPageRanges: request?.tocPageRanges,
    tableBboxes: request?.tableBboxes,
    docType: request?.docType || inputs.docType,
    longDocOverride: inputs.longDocOverride,
  });
  const document = {
    documentKey: resolved.documentKey,
    sourceType: resolved.sourceType,
    overviewStatus: 'none', overviewJson: null, overviewModelKey: null, updatedAt: 0,
    ...resolved.document,
    title: inputs.title,
    longDocOverride: inputs.longDocOverride,
    pageCount: tree.pageCount,
    headingCount: tree.headingCount,
    totalChunkCount: tree.totalChunkCount,
    docType: tree.docType,
    isLongDocument: tree.isLongDocument,
    outlinePreferred: tree.outlinePreferred,
    structureSource: tree.structureSource,
    structureConfidence: tree.structureConfidence,
  };
  const fullFingerprint = computeStructureFingerprint(tree.nodes, tree.structureSource);
  const nodes = tree.nodes.slice(0, MAX_OUTLINE_NODES).map((node) => outlineNode(node));
  return outlineResult({ ...resolved, document }, 'derived', null, nodes, tree.nodes.length, fullFingerprint);
}

module.exports = {
  MAX_OUTLINE_NODES,
  MAX_DERIVED_PAGE_COUNT,
  resolveOverviewSource,
  readStructureBuildInputs,
  buildDerivedOverviewOutline,
  computeStructureFingerprint,
  computeNodeChunkFingerprint,
  mapOutlineNodeRow,
};
