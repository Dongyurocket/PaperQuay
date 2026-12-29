'use strict';

const { blockedSince } = require('../../backend/rag/sourceBarrier.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  buildAuthorAliasMap,
  findAuthorVariantCandidates,
  resolveAuthorIdentity,
} = require('../../../src/shared/authorIdentity.cjs');
const { detectGraphCommunities } = require('../../../src/shared/graphCommunities.cjs');
const { boundedInt, cleanString, getTableColumns, sourceSnapshot } = require('./shared.cjs');
const { filterLiveMcpRelations, normalizeGraphNodeId } = require('./graphRelations.cjs');

/** @returns {any} */
function loadKnowledgeGraphCommands() {
  return require('../../backend/knowledgeGraphCommands.cjs');
}

/** @param {any} db */
function loadAuthorAliasMap(db) {
  if (!db || getTableColumns(db, 'author_aliases').size === 0) {
    return null;
  }
  const rows = db.prepare(`
    SELECT alias_key AS aliasKey, canonical_key AS canonicalKey,
      canonical_name AS canonicalName, canonical_orcid AS canonicalOrcid
    FROM author_aliases
  `).all();
  return buildAuthorAliasMap(rows);
}

/**
 * Read-only library-wide knowledge graph summary: citation hubs, suspected author variants,
 * tag co-occurrence, institution/research-group coverage, isolated papers, custom relations,
 * optional communities, and RAG-enabled semantic coverage.
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getLibraryGraphSummary(service, {
  topN = 15,
  includeCitationHubs = true,
  includeAuthorVariants = true,
  includeTagCooccurrence = true,
  includeInstitutions = true,
  includeCommunities = false,
  includeIsolated = true,
} = {}) {
  const safeTopN = boundedInt(topN, 15, 1, 50);
  const db = service.getLibraryDb();
  if (!db) throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);

  const {
    buildLocalPaperReferenceIndex,
    extractPaperInstitutions,
    extractPaperReferenceCandidates,
    findReferencedPaper,
    listCustomRelations,
  } = loadKnowledgeGraphCommands();

  /** @type {string[]} */
  const warnings = [];
  /** @type {Array<{ id: string; [key: string]: any }>} */
  let papersList = [];
  /** @type {Map<string, any>} */
  const paperById = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const refsByPaper = new Map();
  /** @type {any} */
  let aliasMap = null;
  let totalReferences = 0;

  try {
    const paperCols = getTableColumns(db, 'papers');
    const paperRows = db.prepare(`
      SELECT
        id,
        title,
        ${paperCols.has('title_zh') ? 'title_zh AS titleZh' : 'NULL AS titleZh'},
        ${paperCols.has('doi') ? 'doi' : 'NULL AS doi'},
        ${paperCols.has('year') ? 'year' : 'NULL AS year'},
        ${paperCols.has('publication') ? 'publication' : 'NULL AS publication'},
        ${paperCols.has('institution') ? 'institution' : 'NULL AS institution'},
        ${paperCols.has('tier') ? 'tier' : 'NULL AS tier'},
        ${paperCols.has('rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled'}
      FROM papers
      ORDER BY id ASC
    `).all();

    /** @type {Map<string, Array<Record<string, any>>>} */
    const authorsByPaper = new Map();
    const authorCols = getTableColumns(db, 'authors');
    if (authorCols.size > 0) {
      const orcidSelect = authorCols.has('orcid') ? ', orcid' : '';
      const rorSelect = authorCols.has('ror_id') ? ', ror_id AS rorId' : '';
      const affSelect = authorCols.has('affiliation') ? ', affiliation' : '';
      for (const row of db.prepare(`SELECT paper_id AS paperId, name${orcidSelect}${rorSelect}${affSelect} FROM authors ORDER BY paper_id, sort_order`).all()) {
        const name = cleanString(row.name);
        if (!name) continue;
        const list = authorsByPaper.get(row.paperId) ?? [];
        list.push({
          name,
          orcid: row.orcid || null,
          rorId: row.rorId || null,
          affiliation: row.affiliation || null,
        });
        authorsByPaper.set(row.paperId, list);
      }
    }

    /** @type {Map<string, string[]>} */
    const tagsByPaper = new Map();
    if (getTableColumns(db, 'tags').size > 0) {
      for (const row of db.prepare('SELECT paper_id AS paperId, name FROM tags ORDER BY paper_id, sort_order').all()) {
        const name = cleanString(row.name);
        if (!name) continue;
        const list = tagsByPaper.get(row.paperId) ?? [];
        list.push(name);
        tagsByPaper.set(row.paperId, list);
      }
    }

    aliasMap = loadAuthorAliasMap(db);

    papersList = paperRows.map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title || row.id,
      titleZh: row.titleZh || null,
      doi: cleanString(row.doi) || null,
      year: row.year ?? null,
      publication: cleanString(row.publication) || null,
      institution: cleanString(row.institution) || null,
      tier: row.tier || null,
      ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Number(row.ragEnabled) !== 0,
      authors: authorsByPaper.get(row.id) ?? [],
      tags: tagsByPaper.get(row.id) ?? [],
    }));
    for (const paper of papersList) paperById.set(paper.id, paper);

    if (getTableColumns(db, 'paper_references').size > 0) {
      const refCols = getTableColumns(db, 'paper_references');
      const unstructuredSelect = refCols.has('unstructured') ? ', unstructured' : '';
      const refRows = db.prepare(`
        SELECT paper_id AS paperId, seq, doi, title, authors, year${unstructuredSelect}
        FROM paper_references
        ORDER BY paper_id, seq
      `).all();
      totalReferences = refRows.length;
      for (const row of refRows) {
        const list = refsByPaper.get(row.paperId) ?? [];
        list.push({
          doi: row.doi || null,
          title: row.title || null,
          authors: row.authors || null,
          year: row.year || null,
          unstructured: row.unstructured || null,
          seq: row.seq ?? null,
        });
        refsByPaper.set(row.paperId, list);
      }
    }
  } finally {
    db.close();
  }

  /** @type {Array<Record<string, any>>} */
  let customRelations = [];
  try {
    customRelations = filterLiveMcpRelations(
      service,
      listCustomRelations(service.appPaths, { readOnly: true }),
      { livePaperIds: new Set(paperById.keys()) },
    );
  } catch (error) {
    warnings.push(`Custom relations unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** @type {Record<string, number>} */
  const customRelationByLabel = {};
  /** @type {Set<string>} */
  const connectedPaperIds = new Set();
  for (const rel of customRelations) {
    const label = cleanString(rel.label) || 'related';
    customRelationByLabel[label] = (customRelationByLabel[label] ?? 0) + 1;
    const s = normalizeGraphNodeId(rel.source);
    const t = normalizeGraphNodeId(rel.target);
    if (s?.kind === 'paper' && paperById.has(s.rawId)) connectedPaperIds.add(s.rawId);
    if (t?.kind === 'paper' && paperById.has(t.rawId)) connectedPaperIds.add(t.rawId);
  }

  /** @type {Map<string, Set<string>>} */
  const citesByPaper = new Map();
  /** @type {Map<string, Set<string>>} */
  const citedByPaper = new Map();
  /** @type {Array<{ source: string; target: string; type: string; weight: number }>} */
  const citationEdges = [];
  if (refsByPaper.size > 0 && (includeCitationHubs || includeIsolated || includeCommunities)) {
    const refIndex = buildLocalPaperReferenceIndex(papersList);
    for (const paper of papersList) {
      const candidates = extractPaperReferenceCandidates({ references: refsByPaper.get(paper.id) ?? [] });
      for (const candidate of candidates) {
        const target = findReferencedPaper(candidate, paper, refIndex);
        if (!target || target.id === paper.id) continue;
        if (!citesByPaper.has(paper.id)) citesByPaper.set(paper.id, new Set());
        if (!citedByPaper.has(target.id)) citedByPaper.set(target.id, new Set());
        if (!citesByPaper.get(paper.id)?.has(target.id)) {
          citesByPaper.get(paper.id)?.add(target.id);
          citedByPaper.get(target.id)?.add(paper.id);
          connectedPaperIds.add(paper.id);
          connectedPaperIds.add(target.id);
          citationEdges.push({
            source: `paper:${paper.id}`,
            target: `paper:${target.id}`,
            type: 'paper_cites_paper',
            weight: 0.78,
          });
        }
      }
    }
  }

  /** @type {Array<{ source: string; target: string; type: string; weight: number }>} */
  const coAuthorEdges = [];
  if (includeIsolated || includeCommunities) {
    /** @type {Map<string, Set<string>>} */
    const papersByAuthorKey = new Map();
    for (const paper of papersList) {
      for (const author of paper.authors) {
        const identity = resolveAuthorIdentity(author, aliasMap);
        if (!identity.key || identity.key.length < 2) continue;
        if (!papersByAuthorKey.has(identity.key)) papersByAuthorKey.set(identity.key, new Set());
        papersByAuthorKey.get(identity.key)?.add(paper.id);
      }
    }
    const seenCoAuthorPairs = new Set();
    for (const paperSet of papersByAuthorKey.values()) {
      if (paperSet.size < 2 || paperSet.size > 80) continue;
      const ids = [...paperSet].sort();
      for (const pid of ids) connectedPaperIds.add(pid);
      if (includeCommunities) {
        for (let i = 0; i < ids.length; i += 1) {
          for (let j = i + 1; j < ids.length; j += 1) {
            const pairKey = `${ids[i]}::${ids[j]}`;
            if (seenCoAuthorPairs.has(pairKey)) continue;
            seenCoAuthorPairs.add(pairKey);
            coAuthorEdges.push({
              source: `paper:${ids[i]}`,
              target: `paper:${ids[j]}`,
              type: 'co_author',
              weight: 0.58,
            });
          }
        }
      }
    }
  }

  const ragEnabledPapers = papersList.filter((p) => p.ragEnabled !== false);
  const ragExcludedPapers = papersList.length - ragEnabledPapers.length;

  let semanticIndexedCount = 0;
  let semanticAvailable = false;
  const ragDb = service.getRagDb({ withVec: false });
  if (ragDb) {
    try {
      const ragIndexCols = getTableColumns(ragDb, 'rag_indexes');
      if (ragIndexCols.size > 0) {
        semanticAvailable = true;
        const beforeSnapshot = sourceSnapshot(service, ragDb);
        /** @type {Set<string>} */
        const preBlocked = new Set(beforeSnapshot.blocked);
        for (const excludedKey of service.getExcludedPaperIds?.() ?? []) {
          const cid = canonicalPaperId(excludedKey);
          if (cid) preBlocked.add(cid);
        }
        const activeCandidates = [...new Set(
          ragEnabledPapers
            .filter((p) => !preBlocked.has(p.id))
            .flatMap((p) => paperIdCandidates(p.id)),
        )];
        if (activeCandidates.length > 0) {
          const rows = ragDb.prepare(`
            SELECT DISTINCT document_key AS docKey
            FROM rag_indexes
            WHERE status = 'ready' AND source_type != 'note'
              AND document_key IN (SELECT value FROM json_each(?))
          `).all(JSON.stringify(activeCandidates));
          const postBlocked = new Set([
            ...preBlocked,
            ...blockedSince(beforeSnapshot, sourceSnapshot(service, ragDb)),
          ]);
          for (const excludedKey of service.getExcludedPaperIds?.() ?? []) {
            const cid = canonicalPaperId(excludedKey);
            if (cid) postBlocked.add(cid);
          }
          const indexedPapers = new Set();
          for (const row of rows) {
            const cid = canonicalPaperId(row.docKey);
            if (cid && !postBlocked.has(cid) && paperById.has(cid) && paperById.get(cid).ragEnabled !== false) {
              indexedPapers.add(cid);
            }
          }
          semanticIndexedCount = indexedPapers.size;
        }
      }
    } catch (error) {
      warnings.push(`Semantic coverage unavailable: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      ragDb.close();
    }
  }

  /** @type {Record<string, any>} */
  const result = {
    overview: {
      totalPapers: papersList.length,
      ragEnabledPapers: ragEnabledPapers.length,
      ragExcludedPapers,
      totalReferences,
      internalCitationEdges: citationEdges.length,
      customRelationCount: customRelations.length,
      customRelationByLabel,
      semanticCoverage: {
        available: semanticAvailable,
        indexedRagEnabledPapers: semanticIndexedCount,
        totalRagEnabledPapers: ragEnabledPapers.length,
      },
    },
  };

  if (includeCitationHubs) {
    /** @param {any} paper */
    const hubRow = (paper) => ({
      paperId: paper.id,
      title: paper.title,
      year: paper.year,
      doi: paper.doi,
      tier: paper.tier,
      citedByCount: citedByPaper.get(paper.id)?.size ?? 0,
      citesCount: citesByPaper.get(paper.id)?.size ?? 0,
    });
    const topCited = papersList
      .map(hubRow)
      .filter((item) => item.citedByCount > 0)
      .sort((a, b) => b.citedByCount - a.citedByCount || b.citesCount - a.citesCount || a.paperId.localeCompare(b.paperId))
      .slice(0, safeTopN);
    const topCiting = papersList
      .map(hubRow)
      .filter((item) => item.citesCount > 0)
      .sort((a, b) => b.citesCount - a.citesCount || b.citedByCount - a.citedByCount || a.paperId.localeCompare(b.paperId))
      .slice(0, safeTopN);
    result.citationHubs = { topCited, topCiting };
  }

  if (includeAuthorVariants) {
    result.authorVariants = findAuthorVariantCandidates(papersList, aliasMap, { limit: safeTopN });
  }

  if (includeTagCooccurrence) {
    /** @type {Map<string, { tagA: string; tagB: string; count: number; samplePaperIds: string[] }>} */
    const pairMap = new Map();
    for (const paper of papersList) {
      const uniqueTags = [...new Map(
        (paper.tags ?? []).map((/** @type {string} */ t) => [t.toLowerCase(), t]),
      ).values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      for (let i = 0; i < uniqueTags.length; i += 1) {
        for (let j = i + 1; j < uniqueTags.length; j += 1) {
          const key = `${uniqueTags[i].toLowerCase()}::${uniqueTags[j].toLowerCase()}`;
          let entry = pairMap.get(key);
          if (!entry) {
            entry = { tagA: uniqueTags[i], tagB: uniqueTags[j], count: 0, samplePaperIds: [] };
            pairMap.set(key, entry);
          }
          entry.count += 1;
          if (entry.samplePaperIds.length < 5) entry.samplePaperIds.push(paper.id);
        }
      }
    }
    result.tagCooccurrence = [...pairMap.values()]
      .sort((a, b) => b.count - a.count || a.tagA.localeCompare(b.tagA))
      .slice(0, safeTopN);
  }

  if (includeInstitutions) {
    /** @type {Map<string, { key: string; label: string; rorId: string | null; kind: string; paperIds: Set<string>; authorKeys: Set<string> }>} */
    const instMap = new Map();
    /** @type {Map<string, { sourceKey: string; sourceLabel: string; targetKey: string; targetLabel: string; paperIds: string[] }>} */
    const crossPairs = new Map();
    let papersWithAffiliation = 0;
    let papersWithRor = 0;
    let papersWithGroupTag = 0;
    let papersCovered = 0;

    for (const paper of papersList) {
      const extracted = extractPaperInstitutions(paper, { includeGroupTags: true, aliasMap });
      if (extracted.hasAffiliation) papersWithAffiliation += 1;
      if (extracted.hasRor) papersWithRor += 1;
      if (extracted.hasGroupTag) papersWithGroupTag += 1;
      if (extracted.institutions.length > 0) papersCovered += 1;

      const keysOnPaper = [];
      for (const inst of extracted.institutions) {
        keysOnPaper.push(inst.key);
        let entry = instMap.get(inst.key);
        if (!entry) {
          entry = {
            key: inst.key,
            label: inst.label,
            rorId: inst.rorId,
            kind: inst.kind,
            paperIds: new Set(),
            authorKeys: new Set(),
          };
          instMap.set(inst.key, entry);
        }
        entry.paperIds.add(paper.id);
        for (const ak of inst.authorKeys) entry.authorKeys.add(ak);
      }

      const sortedKeys = [...new Set(keysOnPaper)].sort();
      for (let i = 0; i < sortedKeys.length; i += 1) {
        for (let j = i + 1; j < sortedKeys.length; j += 1) {
          const pk = `${sortedKeys[i]}::${sortedKeys[j]}`;
          let pair = crossPairs.get(pk);
          if (!pair) {
            pair = {
              sourceKey: sortedKeys[i],
              sourceLabel: instMap.get(sortedKeys[i])?.label || sortedKeys[i],
              targetKey: sortedKeys[j],
              targetLabel: instMap.get(sortedKeys[j])?.label || sortedKeys[j],
              paperIds: [],
            };
            crossPairs.set(pk, pair);
          }
          pair.paperIds.push(paper.id);
        }
      }
    }

    const topInstitutions = [...instMap.values()]
      .map((entry) => ({
        key: entry.key,
        label: entry.label,
        rorId: entry.rorId,
        kind: entry.kind,
        paperCount: entry.paperIds.size,
        authorCount: entry.authorKeys.size,
        samplePaperIds: [...entry.paperIds].slice(0, 5),
      }))
      .sort((a, b) => b.paperCount - a.paperCount || b.authorCount - a.authorCount || a.label.localeCompare(b.label))
      .slice(0, safeTopN);

    const crossInstitutionCoAuthorships = [...crossPairs.values()]
      .map((pair) => ({
        sourceKey: pair.sourceKey,
        sourceLabel: pair.sourceLabel,
        targetKey: pair.targetKey,
        targetLabel: pair.targetLabel,
        paperCount: pair.paperIds.length,
        samplePaperIds: pair.paperIds.slice(0, 5),
      }))
      .sort((a, b) => b.paperCount - a.paperCount || a.sourceLabel.localeCompare(b.sourceLabel))
      .slice(0, safeTopN);

    result.institutions = {
      coverage: {
        papersWithAffiliation,
        papersWithRor,
        papersWithGroupTag,
        papersCovered,
        totalPapers: papersList.length,
        institutionCount: instMap.size,
      },
      topInstitutions,
      crossInstitutionCoAuthorships,
    };
  }

  if (includeIsolated) {
    const isolated = papersList
      .filter((paper) => !connectedPaperIds.has(paper.id))
      .map((paper) => ({
        paperId: paper.id,
        title: paper.title,
        year: paper.year,
        tier: paper.tier,
        ragEnabled: paper.ragEnabled,
      }));
    result.isolatedPapers = {
      count: isolated.length,
      papers: isolated.slice(0, safeTopN),
    };
  }

  if (includeCommunities) {
    const graphNodes = papersList.map((paper) => ({
      id: `paper:${paper.id}`,
      type: 'paper',
      paperId: paper.id,
      label: paper.title,
      tags: paper.tags,
    }));
    const customPaperEdges = customRelations
      .map((rel) => {
        const s = normalizeGraphNodeId(rel.source);
        const t = normalizeGraphNodeId(rel.target);
        if (s?.kind !== 'paper' || t?.kind !== 'paper') return null;
        return { source: s.nodeId, target: t.nodeId, type: 'custom_relation', weight: Number(rel.weight) || 0.6 };
      })
      .filter(Boolean);
    const detected = detectGraphCommunities(graphNodes, [...citationEdges, ...coAuthorEdges, ...customPaperEdges]);
    result.communities = (detected?.communities ?? []).slice(0, safeTopN).map((/** @type {any} */ c) => ({
      id: c.id,
      label: c.label,
      size: c.size,
      keywords: c.keywords ?? [],
      topTags: c.topTags ?? [],
      representativePaperId: c.representativePaperId ?? null,
      representativeTitle: c.representativeTitle ?? null,
    }));
  }

  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

/**
 * Read-only listing of persisted author alias rules plus detected suspected author variant clusters
 * (with paper counts, affiliations, ORCID, and East Asian concatenated/hyphenated variant detection).
 * @param {any} service
 * @param {{ includeVariantCandidates?: boolean; limit?: number }} [options]
 */
function listAuthorAliases(service, { includeVariantCandidates = true, limit = 30 } = {}) {
  const safeLimit = boundedInt(limit, 30, 1, 100);
  const db = service.getLibraryDb();
  if (!db) throw new Error(`Library database not found at: ${service.appPaths.libraryDatabasePath}`);

  try {
    /** @type {Array<Record<string, any>>} */
    let aliases = [];
    if (getTableColumns(db, 'author_aliases').size > 0) {
      const rows = db.prepare(`
        SELECT
          alias_key AS aliasKey,
          canonical_key AS canonicalKey,
          canonical_name AS canonicalName,
          canonical_orcid AS canonicalOrcid,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM author_aliases
        ORDER BY canonical_name ASC, alias_key ASC
      `).all();
      aliases = rows.map((/** @type {any} */ row) => ({
        aliasKey: String(row.aliasKey),
        canonicalKey: String(row.canonicalKey),
        canonicalName: String(row.canonicalName),
        canonicalOrcid: row.canonicalOrcid || null,
        createdAt: Number(row.createdAt) || 0,
        updatedAt: Number(row.updatedAt) || 0,
      }));
    }

    if (!includeVariantCandidates) {
      return {
        aliases,
        totalAliases: aliases.length,
      };
    }

    /** @type {Map<string, Array<Record<string, any>>>} */
    const authorsByPaper = new Map();
    const authorCols = getTableColumns(db, 'authors');
    if (authorCols.size > 0) {
      const orcidSelect = authorCols.has('orcid') ? ', orcid' : '';
      const rorSelect = authorCols.has('ror_id') ? ', ror_id AS rorId' : '';
      const affSelect = authorCols.has('affiliation') ? ', affiliation' : '';
      const authorRows = db.prepare(`
        SELECT paper_id AS paperId, name${orcidSelect}${rorSelect}${affSelect}
        FROM authors
        ORDER BY paper_id, sort_order
      `).all();
      for (const row of authorRows) {
        const name = cleanString(row.name);
        if (!name) continue;
        const list = authorsByPaper.get(row.paperId) ?? [];
        list.push({
          name,
          orcid: row.orcid || null,
          rorId: row.rorId || null,
          affiliation: row.affiliation || null,
        });
        authorsByPaper.set(row.paperId, list);
      }
    }

    const paperRows = getTableColumns(db, 'papers').size > 0
      ? db.prepare('SELECT id FROM papers ORDER BY id ASC').all()
      : [];
    const papers = paperRows.map((/** @type {any} */ row) => ({
      id: String(row.id),
      authors: authorsByPaper.get(row.id) ?? [],
    }));

    const aliasMap = buildAuthorAliasMap(aliases);
    const variantCandidates = findAuthorVariantCandidates(papers, aliasMap, { limit: safeLimit });

    return {
      aliases,
      totalAliases: aliases.length,
      variantCandidates,
      totalVariantCandidates: variantCandidates.length,
    };
  } finally {
    db.close();
  }
}

module.exports = {
  getLibraryGraphSummary,
  listAuthorAliases,
  loadAuthorAliasMap,
};
