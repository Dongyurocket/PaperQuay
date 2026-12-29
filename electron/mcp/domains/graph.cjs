'use strict';

const { blockedSince } = require('../../backend/rag/sourceBarrier.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { buildEmbeddingModelKey } = require('../../../src/shared/embeddingConfig.cjs');
const { resolveAuthorIdentity } = require('../../../src/shared/authorIdentity.cjs');
const { boundedInt, cleanString, getTableColumns, sourceSnapshot } = require('./shared.cjs');
const {
  filterLiveMcpRelations,
  listGraphRelations,
  manageAuthorAlias,
  manageGraphRelation,
} = require('./graphRelations.cjs');
const { getLibraryGraphSummary, listAuthorAliases, loadAuthorAliasMap } = require('./graphSummary.cjs');

/** @returns {any} */
function loadKnowledgeGraphCommands() {
  return require('../../backend/knowledgeGraphCommands.cjs');
}

/** @returns {any} */
function loadRagRetrieval() {
  return require('../../backend/rag/retrieval.cjs');
}

/** @returns {any} */
function loadNoteSearch() {
  return require('../../backend/noteSearch.cjs');
}

/**
 * 某篇文献的参考文献列表（paper_references），可标记哪些已在文库内。
 * @param {any} service
 * @param {{ paperId?: string; limit?: number; offset?: number; resolveInLibrary?: boolean }} [options]
 */
function listPaperReferences(service, { paperId = '', limit = 50, offset = 0, resolveInLibrary = true } = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const safeLimit = boundedInt(limit, 50, 1, 200);
  const safeOffset = boundedInt(offset, 0, 0, 100000);
  const db = service.getLibraryDb();
  if (!db) throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);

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

    const {
      buildLocalPaperReferenceIndex,
      findReferencedPaper,
      normalizeReferenceCandidate,
    } = loadKnowledgeGraphCommands();

    let refIndex = null;
    const sourcePaperStub = { id };
    if (resolveInLibrary && rows.length > 0) {
      const paperRows = db.prepare('SELECT id, title, doi, year FROM papers').all();
      /** @type {Map<string, string[]>} */
      const authorsByPaper = new Map();
      if (getTableColumns(db, 'authors').size > 0) {
        for (const authorRow of db.prepare('SELECT paper_id AS paperId, name FROM authors ORDER BY paper_id, sort_order').all()) {
          const list = authorsByPaper.get(authorRow.paperId) ?? [];
          if (authorRow.name) list.push(authorRow.name);
          authorsByPaper.set(authorRow.paperId, list);
        }
      }
      refIndex = buildLocalPaperReferenceIndex(paperRows.map((/** @type {any} */ p) => ({
        id: p.id,
        title: p.title || '',
        doi: p.doi || null,
        year: p.year ?? null,
        authors: authorsByPaper.get(p.id) ?? [],
      })));
    }

    const references = rows.map((/** @type {any} */ row) => {
      let matchedPaperId = null;
      if (refIndex) {
        const candidate = normalizeReferenceCandidate({
          doi: row.doi || null,
          title: row.title || null,
          authors: row.authors || null,
          year: row.year || null,
          unstructured: row.unstructured || null,
        });
        const matched = candidate ? findReferencedPaper(candidate, sourcePaperStub, refIndex) : null;
        matchedPaperId = matched ? matched.id : null;
      }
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

/**
 * Read-only local knowledge-graph neighborhood for one paper.
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getPaperGraphNeighbors(service, {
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
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const safeLimit = boundedInt(limit, 20, 1, 50);
  const safeK = boundedInt(semanticNeighbors, 8, 1, 20);
  const parsedMinCosine = Number(minCenteredCosine);
  const safeMinCosine = Number.isFinite(parsedMinCosine)
    ? Math.max(0, Math.min(0.95, parsedMinCosine))
    : 0.15;

  const db = service.getLibraryDb();
  if (!db) throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);

  const {
    buildLocalPaperReferenceIndex,
    extractPaperReferenceCandidates,
    findReferencedPaper,
    listCustomRelations,
  } = loadKnowledgeGraphCommands();
  const { DOCUMENT_GEOMETRY_VERSION, listDocumentSimilarities } = loadRagRetrieval();
  const { buildPaperNotesPredicate } = loadNoteSearch();

  /** @type {string[]} */
  const warnings = [];
  /** @type {Record<string, any> | null} */
  let targetPaperSummary = null;
  /** @type {Array<Record<string, any>>} */
  const cites = [];
  /** @type {Array<Record<string, any>>} */
  const citedBy = [];
  /** @type {Array<Record<string, any>>} */
  const semantic = [];
  /** @type {Array<Record<string, any>>} */
  const customRelations = [];
  /** @type {Array<Record<string, any>>} */
  const coAuthors = [];
  /** @type {Array<Record<string, any>>} */
  const linkedNotes = [];
  /** @type {string | null} */
  let embeddingModelKey = null;

  /** @type {Map<string, any>} */
  const paperById = new Map();
  /** @param {unknown} docKey */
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
  /** @param {any} paper */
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

    /** @type {Map<string, string[]>} */
    const authorsByPaper = new Map();
    /** @type {Map<string, Array<Record<string, any>>>} */
    const authorDetailsByPaper = new Map();
    const authorCols = getTableColumns(db, 'authors');
    if (authorCols.size > 0) {
      const orcidSelect = authorCols.has('orcid') ? ', orcid' : '';
      const rorSelect = authorCols.has('ror_id') ? ', ror_id AS rorId' : '';
      const affiliationSelect = authorCols.has('affiliation') ? ', affiliation' : '';
      const authorRows = db.prepare(`
        SELECT paper_id AS paperId, name${orcidSelect}${rorSelect}${affiliationSelect}
        FROM authors
        ORDER BY paper_id, sort_order
      `).all();
      for (const row of authorRows) {
        const name = cleanString(row.name);
        if (!name) continue;
        const list = authorsByPaper.get(row.paperId) ?? [];
        list.push(name);
        authorsByPaper.set(row.paperId, list);

        const detailList = authorDetailsByPaper.get(row.paperId) ?? [];
        detailList.push({
          name,
          orcid: row.orcid || null,
          rorId: row.rorId || null,
          affiliation: row.affiliation || null,
        });
        authorDetailsByPaper.set(row.paperId, detailList);
      }
    }
    const aliasMap = loadAuthorAliasMap(db);

    const papersList = paperRows.map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title || row.id,
      doi: cleanString(row.doi) || null,
      year: row.year ?? null,
      publication: cleanString(row.publication) || null,
      ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Number(row.ragEnabled) !== 0,
      authors: authorsByPaper.get(row.id) ?? [],
      authorDetails: authorDetailsByPaper.get(row.id) ?? [],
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
      const refCols = getTableColumns(db, 'paper_references');
      const hasUnstructured = refCols.has('unstructured');
      const unstructuredSelect = hasUnstructured ? ', unstructured' : '';
      const mapRefRow = (/** @type {any} */ row) => ({
        doi: row.doi || null,
        title: row.title || null,
        authors: row.authors || null,
        year: row.year || null,
        unstructured: row.unstructured || null,
        seq: row.seq ?? null,
      });

      const refIndex = buildLocalPaperReferenceIndex(papersList);
      const citesSeen = new Set();
      // 出边仅查 WHERE paper_id = ?，避免全表扫描 paper_references。
      const targetRefRows = db.prepare(`
        SELECT paper_id AS paperId, seq, doi, title, authors, year${unstructuredSelect}
        FROM paper_references
        WHERE paper_id = ?
        ORDER BY seq
      `).all(targetPaper.id);
      const targetCandidates = extractPaperReferenceCandidates({
        references: targetRefRows.map(mapRefRow),
      });
      for (const candidate of targetCandidates) {
        const matched = findReferencedPaper(candidate, targetPaper, refIndex);
        if (!matched || matched.id === targetPaper.id || citesSeen.has(matched.id)) continue;
        citesSeen.add(matched.id);
        const matchedByDoi = Boolean(candidate.doi && refIndex.paperByDoi.get(candidate.doi)?.id === matched.id);
        cites.push({
          ...summarizePaper(matched),
          matchedByDoi,
        });
        if (cites.length >= safeLimit) break;
      }

      // 入边 citedBy：先在 SQL 中按 targetPaper 的规范化 DOI 或标题核心词初筛候选集，再走 JS 模糊匹配。
      const prefilterClauses = [];
      /** @type {Array<string | number>} */
      const prefilterParams = [targetPaper.id];
      const normalizedDoi = cleanString(targetPaper.doi)
        .toLowerCase()
        .replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '')
        .replace(/^doi:\s*/, '');
      if (normalizedDoi) {
        prefilterClauses.push('LOWER(doi) LIKE ?');
        prefilterParams.push(`%${normalizedDoi}%`);
        if (hasUnstructured) {
          prefilterClauses.push('LOWER(unstructured) LIKE ?');
          prefilterParams.push(`%${normalizedDoi}%`);
        }
      }
      const titleTokens = cleanString(targetPaper.title)
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((token) => token.length >= 4)
        .sort((left, right) => right.length - left.length);
      const uniqueCoreTokens = [...new Set(titleTokens)].slice(0, 3);
      for (const token of uniqueCoreTokens) {
        prefilterClauses.push('LOWER(title) LIKE ?');
        prefilterParams.push(`%${token}%`);
        if (hasUnstructured) {
          prefilterClauses.push('LOWER(unstructured) LIKE ?');
          prefilterParams.push(`%${token}%`);
        }
      }
      if (prefilterClauses.length === 0) {
        const cleanTitle = cleanString(targetPaper.title).toLowerCase();
        if (cleanTitle) {
          prefilterClauses.push('LOWER(title) LIKE ?');
          prefilterParams.push(`%${cleanTitle}%`);
          if (hasUnstructured) {
            prefilterClauses.push('LOWER(unstructured) LIKE ?');
            prefilterParams.push(`%${cleanTitle}%`);
          }
        }
      }

      if (prefilterClauses.length > 0) {
        const incomingRows = db.prepare(`
          SELECT paper_id AS paperId, seq, doi, title, authors, year${unstructuredSelect}
          FROM paper_references
          WHERE paper_id != ? AND (${prefilterClauses.join(' OR ')})
          ORDER BY paper_id, seq
        `).all(...prefilterParams);
        /** @type {Map<string, Array<Record<string, any>>>} */
        const incomingByPaper = new Map();
        for (const row of incomingRows) {
          const list = incomingByPaper.get(row.paperId) ?? [];
          list.push(mapRefRow(row));
          incomingByPaper.set(row.paperId, list);
        }

        const citedBySeen = new Set();
        for (const [sourcePaperId, sourceRefs] of incomingByPaper) {
          const sourcePaper = paperById.get(sourcePaperId);
          if (!sourcePaper || sourcePaper.id === targetPaper.id) continue;
          const candidates = extractPaperReferenceCandidates({ references: sourceRefs });
          for (const candidate of candidates) {
            const matched = findReferencedPaper(candidate, sourcePaper, refIndex);
            if (!matched || matched.id !== targetPaper.id || citedBySeen.has(sourcePaper.id)) continue;
            citedBySeen.add(sourcePaper.id);
            const matchedByDoi = Boolean(candidate.doi && refIndex.paperByDoi.get(candidate.doi)?.id === matched.id);
            citedBy.push({
              ...summarizePaper(sourcePaper),
              matchedByDoi,
            });
            break;
          }
          if (citedBy.length >= safeLimit) break;
        }
      }
    } else if (includeCitations) {
      warnings.push('Library has no paper_references table; local citations are empty.');
    }

    if (includeCoAuthors) {
      /** @type {Map<string, string>} */
      const targetAuthors = new Map();
      for (const detail of targetPaper.authorDetails ?? []) {
        const identity = resolveAuthorIdentity(detail, aliasMap);
        if (identity.key && identity.key.length >= 2) {
          targetAuthors.set(identity.key, identity.displayName || detail.name);
        }
      }
      if (targetAuthors.size > 0) {
        /** @type {Array<Record<string, any>>} */
        const matches = [];
        for (const other of papersList) {
          if (other.id === targetPaper.id) continue;
          /** @type {string[]} */
          const shared = [];
          const seenKeys = new Set();
          for (const detail of other.authorDetails ?? []) {
            const identity = resolveAuthorIdentity(detail, aliasMap);
            if (!identity.key || !targetAuthors.has(identity.key) || seenKeys.has(identity.key)) continue;
            seenKeys.add(identity.key);
            shared.push(targetAuthors.get(identity.key) || identity.displayName || detail.name);
          }
          if (shared.length > 0) {
            matches.push({
              ...summarizePaper(other),
              sharedAuthors: shared,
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
    const ragDb = service.getRagDb({ withVec: false });
    if (!ragDb) {
      warnings.push('RAG database not found; semanticNeighbors degraded to empty.');
    } else {
      try {
        if (getTableColumns(ragDb, 'rag_document_vectors').size === 0) {
          warnings.push('RAG document vectors table not found; semanticNeighbors degraded to empty.');
        } else {
          const beforeSnapshot = sourceSnapshot(service, ragDb);
          /** @type {Set<string>} */
          const preBlocked = new Set(beforeSnapshot.blocked);
          for (const excludedKey of service.getExcludedPaperIds?.() ?? []) {
            const cid = canonicalPaperId(excludedKey);
            if (cid) preBlocked.add(cid);
          }
          const buildActiveDocumentKeys = (/** @type {Set<string>} */ blockedIds) => [...new Set(
            [...paperById.values()]
              .filter((paper) => paper.ragEnabled !== false && !blockedIds.has(paper.id))
              .flatMap((paper) => paperIdCandidates(paper.id)),
          )];
          const activeDocumentKeys = buildActiveDocumentKeys(preBlocked);
          const activeKeysJson = JSON.stringify(activeDocumentKeys);
          const embeddingConfig = service.resolveEmbeddingConfig();
          const preferredKey = embeddingConfig ? buildEmbeddingModelKey(embeddingConfig) : '';
          if (preferredKey && activeDocumentKeys.length > 0) {
            const hasPreferred = Boolean(
              ragDb.prepare(`
                SELECT 1 FROM rag_document_vectors
                WHERE embedding_model_key = ? AND document_key IN (SELECT value FROM json_each(?))
                LIMIT 1
              `).get(preferredKey, activeKeysJson),
            );
            embeddingModelKey = hasPreferred ? preferredKey : null;
          }
          if (!embeddingModelKey && activeDocumentKeys.length > 0) {
            const fallbackRow = ragDb.prepare(`
              SELECT embedding_model_key AS modelKey, COUNT(*) AS n
              FROM rag_document_vectors
              WHERE document_key IN (SELECT value FROM json_each(?))
              GROUP BY embedding_model_key
              ORDER BY n DESC
              LIMIT 1
            `).get(activeKeysJson);
            embeddingModelKey = fallbackRow?.modelKey ? String(fallbackRow.modelKey) : null;
          }

          if (!embeddingModelKey) {
            warnings.push('No document vectors indexed yet; semanticNeighbors degraded to empty.');
          } else {
            const computeEdges = (/** @type {string[]} */ docKeys, /** @type {Set<string>} */ blockedIds) => (
              docKeys.length >= 2
                ? listDocumentSimilarities(ragDb, {
                    documentKeys: docKeys,
                    excludedDocumentKeys: [...blockedIds].flatMap((pid) => paperIdCandidates(pid)),
                    embeddingModelKey,
                    strategy: 'mutual-knn',
                    k: safeK,
                    minCenteredCosine: safeMinCosine,
                    bridge: Boolean(bridge),
                  })
                : []
            );
            let edges = computeEdges(activeDocumentKeys, preBlocked);
            const afterSnapshot = sourceSnapshot(service, ragDb);
            /** @type {Set<string>} */
            const postBlocked = new Set([
              ...preBlocked,
              ...blockedSince(beforeSnapshot, afterSnapshot),
            ]);
            for (const excludedKey of service.getExcludedPaperIds?.() ?? []) {
              const cid = canonicalPaperId(excludedKey);
              if (cid) postBlocked.add(cid);
            }
            if (postBlocked.size > preBlocked.size) {
              const retryKeys = buildActiveDocumentKeys(postBlocked);
              edges = computeEdges(retryKeys, postBlocked);
              const finalBlocked = new Set([
                ...postBlocked,
                ...blockedSince(beforeSnapshot, sourceSnapshot(service, ragDb)),
              ]);
              edges = edges.filter((/** @type {any} */ edge) =>
                !finalBlocked.has(resolvePaperId(edge.sourceDocumentKey))
                && !finalBlocked.has(resolvePaperId(edge.targetDocumentKey)),
              );
            }
            const targetKeys = new Set(paperIdCandidates(id));
            const incident = edges
              .filter((/** @type {any} */ edge) => targetKeys.has(edge.sourceDocumentKey) || targetKeys.has(edge.targetDocumentKey))
              .sort((/** @type {any} */ a, /** @type {any} */ b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0));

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
        const message = ragError instanceof Error ? ragError.message : String(ragError);
        warnings.push(`Semantic neighbor computation degraded: ${message}`);
      } finally {
        ragDb.close();
      }
    }
  }

  if (includeCustomRelations) {
    try {
      const relations = filterLiveMcpRelations(
        service,
        listCustomRelations(service.appPaths, { readOnly: true }),
        { livePaperIds: new Set(paperById.keys()) },
      );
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
      const message = relError instanceof Error ? relError.message : String(relError);
      warnings.push(`Custom relations unavailable: ${message}`);
    }
  }

  if (includeNotes) {
    const notesDb = service.getNotesDb();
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
        const message = noteError instanceof Error ? noteError.message : String(noteError);
        warnings.push(`Notes lookup degraded: ${message}`);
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

module.exports = {
  getLibraryGraphSummary,
  getPaperGraphNeighbors,
  listAuthorAliases,
  listGraphRelations,
  listPaperReferences,
  manageAuthorAlias,
  manageGraphRelation,
};
