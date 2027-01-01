'use strict';

const { estimateTextTokens } = require('./qaTokenEstimate.cjs');

const DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET = 3_200;
const DEFAULT_SINGLE_DOC_PAGE_BAND_SIZE = 15;
const LONG_DOC_PAGE_THRESHOLD = 50;
const LONG_DOC_CHUNK_THRESHOLD = 180;
const SINGLE_DOC_CHAPTER_THRESHOLD = 3;
const SOURCE_ID_PATTERN = /\[(S\d+)\]/g;
const SOURCE_ID_VALUE_PATTERN = /^(?:S|cite:)?([1-9]\d*)$/i;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeSourceId(value) {
  const raw = clean(value).replace(/^\[|\]$/g, '').trim();
  const match = raw.match(SOURCE_ID_VALUE_PATTERN);
  return match ? `S${match[1]}` : '';
}

function sourceIdOf(source) {
  if (source?.sourceType === 'note' || source?.sourceType === 'annotation') {
    return '';
  }
  for (const candidate of [source?.sourceId, source?.citationId, source?.label, source?.id]) {
    const normalized = normalizeSourceId(candidate);
    if (normalized) return normalized;
  }
  return '';
}

function parseSectionPathSegments(sectionPath) {
  if (Array.isArray(sectionPath)) {
    return sectionPath.map((item) => clean(item)).filter(Boolean);
  }
  const raw = clean(sectionPath);
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => clean(item)).filter(Boolean);
      }
    } catch {
      // fall through to delimiter split
    }
  }
  return raw
    .split(/\s*(?:>|\/|›|»)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function resolvePageNumber(source) {
  const rawPageNumber = Number(source?.pageNumber);
  if (Number.isInteger(rawPageNumber) && rawPageNumber >= 1) return rawPageNumber;
  const rawPageStart = Number(source?.pageStart);
  if (Number.isInteger(rawPageStart) && rawPageStart >= 1) return rawPageStart;
  const rawPageIndex = Number(source?.pageIndex);
  if (Number.isInteger(rawPageIndex) && rawPageIndex >= 0) return rawPageIndex + 1;
  return null;
}

function resolvePageEndNumber(source, fallbackStart) {
  const rawPageEnd = Number(source?.pageEnd);
  if (Number.isInteger(rawPageEnd) && rawPageEnd >= 1) return rawPageEnd;
  const rawPageEndIndex = Number(source?.pageEndIndex);
  if (Number.isInteger(rawPageEndIndex) && rawPageEndIndex >= 0) return rawPageEndIndex + 1;
  return fallbackStart;
}

function slugChapterKey(value) {
  const normalized = clean(value)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .slice(0, 64);
  return normalized || 'section';
}

function normalizeSource(source, fallbackPaperId = '') {
  const paperId = clean(source?.paperId) || clean(fallbackPaperId);
  const sourceId = sourceIdOf(source);
  const text = clean(source?.text) || clean(source?.previewText) || clean(source?.content);
  const pageIndex = typeof source?.pageIndex === 'number' && Number.isFinite(source.pageIndex)
    ? source.pageIndex
    : null;
  return {
    paperId,
    sourceId,
    paperTitle: clean(source?.paperTitle) || clean(source?.title),
    ...(pageIndex !== null ? { pageIndex } : {}),
    text,
  };
}

function asAllowedMap(allowedByKey) {
  const result = new Map();
  if (allowedByKey instanceof Map) {
    for (const [key, values] of allowedByKey.entries()) {
      result.set(
        clean(key),
        new Set(
          (values instanceof Set ? [...values] : Array.isArray(values) ? values : [])
            .map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase()),
        ),
      );
    }
  } else if (allowedByKey && typeof allowedByKey === 'object') {
    for (const [key, values] of Object.entries(allowedByKey)) {
      const ids = values?.sourceIds ?? values?.sources ?? values;
      result.set(
        clean(key),
        new Set(
          (Array.isArray(ids) ? ids : [])
            .map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase()),
        ),
      );
    }
  }
  return result;
}

function groupSynthesisSourcesByPaper(sources, options = {}) {
  const budget = Number.isFinite(Number(options.tokenBudget)) && Number(options.tokenBudget) > 200
    ? Math.floor(Number(options.tokenBudget)) : DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET;
  const groups = new Map();
  for (const raw of Array.isArray(sources) ? sources : []) {
    const source = normalizeSource(raw);
    if (!source.paperId || !source.sourceId) continue;
    if (!groups.has(source.paperId)) groups.set(source.paperId, {
      paperId: source.paperId,
      paperTitle: source.paperTitle,
      sources: [],
    });
    groups.get(source.paperId).sources.push(source);
  }
  const normalizedGroups = [...groups.values()];
  const batches = [];
  let current = [];
  let currentTokens = 0;
  for (const group of normalizedGroups) {
    const groupTokens = estimateTextTokens(JSON.stringify(group));
    if (current.length && currentTokens + groupTokens > budget) {
      batches.push({ batchIndex: batches.length + 1, papers: current });
      current = [];
      currentTokens = 0;
    }
    if (groupTokens > budget && group.sources.length > 1) {
      let part = [];
      let partTokens = 0;
      for (const source of group.sources) {
        const sourceTokens = estimateTextTokens(JSON.stringify(source));
        if (part.length && partTokens + sourceTokens > budget) {
          batches.push({ batchIndex: batches.length + 1, papers: [{ ...group, sources: part }] });
          part = [];
          partTokens = 0;
        }
        part.push(source);
        partTokens += sourceTokens;
      }
      if (part.length) {
        current.push({ ...group, sources: part });
        currentTokens += partTokens;
      }
      continue;
    }
    current.push(group);
    currentTokens += groupTokens;
  }
  if (current.length) batches.push({ batchIndex: batches.length + 1, papers: current });
  return { groups: normalizedGroups, batches, tokenBudget: budget };
}

/**
 * Group sources from a single long document by chapter/outline node (`nodeId`,
 * top-level `sectionPath` / `chapterTitle`, or page-band fallback `pages-X-Y`),
 * splitting oversized chapter groups to stay within `tokenBudget`.
 */
function groupSynthesisSourcesByNode(sources, options = {}) {
  const budget = Number.isFinite(Number(options.tokenBudget)) && Number(options.tokenBudget) > 200
    ? Math.floor(Number(options.tokenBudget))
    : DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET;
  const pageBandSize = Number.isFinite(Number(options.pageBandSize)) && Number(options.pageBandSize) >= 1
    ? Math.floor(Number(options.pageBandSize))
    : DEFAULT_SINGLE_DOC_PAGE_BAND_SIZE;
  const fallbackPaperId = clean(options.paperId) || 'current-document';
  const fallbackPaperTitle = clean(options.paperTitle);

  const groupsMap = new Map();
  let appearanceOrder = 0;

  for (const raw of Array.isArray(sources) ? sources : []) {
    const normalized = normalizeSource(raw, fallbackPaperId);
    if (!normalized.sourceId) continue;

    const explicitNodeId = clean(raw?.chapterNodeId) || clean(raw?.rootNodeId) || clean(raw?.nodeId);
    const segments = parseSectionPathSegments(raw?.sectionPath);
    const explicitChapterTitle = clean(raw?.chapterTitle) || segments[0] || '';
    const pageNum = resolvePageNumber(raw);
    const pageEndNum = resolvePageEndNumber(raw, pageNum);

    let groupId;
    let nodeId;
    let chapterTitle;
    let bandStart = pageNum;
    let bandEnd = pageEndNum;

    if (explicitNodeId) {
      groupId = explicitNodeId;
      nodeId = explicitNodeId;
      chapterTitle = explicitChapterTitle || explicitNodeId;
    } else if (explicitChapterTitle) {
      groupId = `chapter:${slugChapterKey(explicitChapterTitle)}`;
      nodeId = groupId;
      chapterTitle = explicitChapterTitle;
    } else if (pageNum !== null) {
      const start = Math.floor((pageNum - 1) / pageBandSize) * pageBandSize + 1;
      const end = start + pageBandSize - 1;
      groupId = `pages-${start}-${end}`;
      nodeId = groupId;
      chapterTitle = `Pages ${start}-${end}`;
      bandStart = start;
      bandEnd = end;
    } else {
      groupId = 'pages-unknown';
      nodeId = groupId;
      chapterTitle = 'Document Section';
    }

    const paperTitle = normalized.paperTitle || fallbackPaperTitle;
    const sourceEntry = {
      ...normalized,
      paperTitle,
      ...(pageNum !== null && normalized.pageIndex === undefined ? { pageIndex: pageNum - 1 } : {}),
    };

    if (!groupsMap.has(groupId)) {
      groupsMap.set(groupId, {
        groupId,
        nodeId,
        chapterTitle,
        pageStart: bandStart,
        pageEnd: bandEnd,
        paperId: normalized.paperId || fallbackPaperId,
        paperTitle,
        sources: [],
        _order: appearanceOrder,
      });
      appearanceOrder += 1;
    }

    const bucket = groupsMap.get(groupId);
    bucket.sources.push(sourceEntry);
    if (pageNum !== null) {
      bucket.pageStart = bucket.pageStart === null ? pageNum : Math.min(bucket.pageStart, pageNum);
    }
    if (pageEndNum !== null) {
      bucket.pageEnd = bucket.pageEnd === null ? pageEndNum : Math.max(bucket.pageEnd, pageEndNum);
    }
    if (!bucket.paperTitle && paperTitle) {
      bucket.paperTitle = paperTitle;
    }
  }

  const normalizedGroups = [...groupsMap.values()]
    .sort((left, right) => {
      const leftPage = left.pageStart ?? Number.POSITIVE_INFINITY;
      const rightPage = right.pageStart ?? Number.POSITIVE_INFINITY;
      if (leftPage !== rightPage) return leftPage - rightPage;
      return left._order - right._order;
    })
    .map(({ _order, ...group }) => group);

  const batches = [];
  let current = [];
  let currentTokens = 0;

  for (const group of normalizedGroups) {
    const groupTokens = estimateTextTokens(JSON.stringify(group));
    if (current.length && currentTokens + groupTokens > budget) {
      batches.push({ batchIndex: batches.length + 1, groups: current });
      current = [];
      currentTokens = 0;
    }
    if (groupTokens > budget && group.sources.length > 1) {
      let part = [];
      let partTokens = 0;
      for (const source of group.sources) {
        const sourceTokens = estimateTextTokens(JSON.stringify(source));
        if (part.length && partTokens + sourceTokens > budget) {
          batches.push({ batchIndex: batches.length + 1, groups: [{ ...group, sources: part }] });
          part = [];
          partTokens = 0;
        }
        part.push(source);
        partTokens += sourceTokens;
      }
      if (part.length) {
        current.push({ ...group, sources: part });
        currentTokens += partTokens;
      }
      continue;
    }
    current.push(group);
    currentTokens += groupTokens;
  }

  if (current.length) {
    batches.push({ batchIndex: batches.length + 1, groups: current });
  }

  return {
    groups: normalizedGroups,
    batches,
    tokenBudget: budget,
    groupingMode: 'node',
  };
}

/**
 * Decide whether synthesis Map-Reduce should run, and whether to group by paper (multi-paper)
 * or by chapter/node (single long document).
 */
function shouldUseSynthesisMapReduce(options = {}) {
  const scopeMode = clean(options.scopeMode).toLowerCase();
  const sources = Array.isArray(options.sources) ? options.sources : null;

  const uniquePaperIds = new Set();
  if (options.paperIds instanceof Set) {
    for (const id of options.paperIds) {
      const cleaned = clean(id);
      if (cleaned) uniquePaperIds.add(cleaned);
    }
  } else if (Array.isArray(options.paperIds)) {
    for (const id of options.paperIds) {
      const cleaned = clean(id);
      if (cleaned) uniquePaperIds.add(cleaned);
    }
  }
  if (uniquePaperIds.size === 0 && sources) {
    for (const source of sources) {
      const pid = clean(source?.paperId);
      if (pid) uniquePaperIds.add(pid);
    }
  }

  if (scopeMode !== 'current' && uniquePaperIds.size >= 2) {
    return {
      enabled: true,
      groupingMode: 'paper',
      reason: 'multi-paper',
    };
  }

  const effectiveSingleDoc = scopeMode === 'current' || uniquePaperIds.size <= 1;
  if (!effectiveSingleDoc) {
    return {
      enabled: false,
      groupingMode: 'none',
      reason: 'insufficient-papers',
    };
  }

  if (sources && sources.length === 0) {
    return {
      enabled: false,
      groupingMode: 'none',
      reason: 'no-sources',
    };
  }

  const distinctChapters = sources ? groupSynthesisSourcesByNode(sources).groups.length : 0;
  const pageCount = Number(options.pageCount);
  const totalChunkCount = Number(options.totalChunkCount);

  if (options.isLongDocument === true) {
    return { enabled: true, groupingMode: 'node', reason: 'long-document-flag' };
  }
  if (Number.isFinite(pageCount) && pageCount >= LONG_DOC_PAGE_THRESHOLD) {
    return { enabled: true, groupingMode: 'node', reason: 'page-count-threshold' };
  }
  if (Number.isFinite(totalChunkCount) && totalChunkCount >= LONG_DOC_CHUNK_THRESHOLD) {
    return { enabled: true, groupingMode: 'node', reason: 'chunk-count-threshold' };
  }
  if (distinctChapters >= SINGLE_DOC_CHAPTER_THRESHOLD) {
    return { enabled: true, groupingMode: 'node', reason: 'chapter-count-threshold' };
  }

  return {
    enabled: false,
    groupingMode: 'none',
    reason: 'short-single-document',
  };
}

/** @param {{question?: string; responseLanguage?: string; papers?: unknown; batch?: unknown}} [options] */
function buildSynthesisMapPrompt(options = {}) {
  const question = clean(options.question);
  const language = clean(options.responseLanguage) || 'Simplified Chinese';
  return [
    'You are the Map stage of a provenance-preserving multi-paper synthesis.',
    `Answer in ${language}.`,
    question ? `Question: ${question}` : '',
    'The user message provides a JSON array of papers with shape [{"paperId":"...","paperTitle":"...","sources":[{"sourceId":"S1","pageIndex":0,"text":"..."}]}].',
    'Return JSON only with this exact shape: {"papers":[{"paperId":"...","paperTitle":"...","claims":[{"dimension":"problem|method|conditions|results|limitations|other","statement":"...","sourceIds":["S1"],"condition":"...","limit":"..."}]}]}.',
    'Every sourceIds entry must be copied exactly from the registered source IDs for the same paper. Never move an ID across papers, invent an ID, or cite bibliography numbers.',
    'Use one claim per evidence-backed statement. Use an empty array when the batch contains no support. Keep condition and limit explicit when evidence is conditional or incomplete.',
  ].filter(Boolean).join('\n');
}

/** @param {{question?: string; responseLanguage?: string; paperTitle?: string}} [options] */
function buildSingleDocSynthesisMapPrompt(options = {}) {
  const question = clean(options.question);
  const language = clean(options.responseLanguage) || 'Simplified Chinese';
  const paperTitle = clean(options.paperTitle);
  return [
    'You are the Map stage of a provenance-preserving single long-document chapter-grouped synthesis.',
    `Answer in ${language}.`,
    paperTitle ? `Document: ${paperTitle}` : '',
    question ? `Question: ${question}` : '',
    'The user message provides a JSON array of chapter groups with shape [{"groupId":"...","nodeId":"...","chapterTitle":"...","pageStart":1,"pageEnd":20,"paperId":"...","paperTitle":"...","sources":[{"sourceId":"S1","pageIndex":0,"text":"..."}]}].',
    'Return JSON only with this exact shape: {"groups":[{"groupId":"...","nodeId":"...","chapterTitle":"...","pageStart":1,"pageEnd":20,"paperId":"...","paperTitle":"...","claims":[{"dimension":"problem|method|conditions|results|limitations|assumptions|other","statement":"...","sourceIds":["S1"],"condition":"...","limit":"..."}]}]}.',
    'Every sourceIds entry must be copied verbatim from the registered source IDs for the EXACT SAME chapter group (groupId/nodeId). Never move an [Sn] ID across chapters, invent an ID, or cite bibliography numbers.',
    'Use one claim per evidence-backed statement. Preserve exact equations, numerical values, assumptions, and operating conditions. Return an empty claims array when a chapter group contains no support.',
  ].filter(Boolean).join('\n');
}

function parseJson(rawText) {
  const text = clean(rawText).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(text); } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]); } catch { return null; }
  }
}

function parseAndValidateSingleDocMapOutput(rawText, allowedByGroup) {
  const allowed = asAllowedMap(allowedByGroup);
  const parsed = parseJson(rawText);
  const rawGroups = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.groups)
      ? parsed.groups
      : (Array.isArray(parsed?.chapters) ? parsed.chapters : parsed?.papers));
  const groups = [];
  const filteredSourceIds = [];
  const invalidClaims = [];
  if (!Array.isArray(rawGroups)) {
    return {
      groups: [],
      papers: [],
      filteredCount: 0,
      filteredSourceIds,
      invalidClaims: [{ reason: 'invalid_json_shape' }],
      valid: false,
    };
  }
  for (const rawGroup of rawGroups) {
    const groupId = clean(rawGroup?.groupId) || clean(rawGroup?.nodeId) || clean(rawGroup?.paperId);
    const nodeId = clean(rawGroup?.nodeId) || groupId;
    if (!groupId) continue;
    const groupAllowed = allowed.get(groupId) ?? allowed.get(nodeId) ?? new Set();
    const claims = [];
    for (const rawClaim of Array.isArray(rawGroup?.claims) ? rawGroup.claims : []) {
      const ids = Array.isArray(rawClaim?.sourceIds)
        ? rawClaim.sourceIds.map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase())
        : [];
      const validIds = ids.filter((id) => groupAllowed.has(id));
      const invalidIds = ids.filter((id) => !groupAllowed.has(id));
      if (invalidIds.length) {
        filteredSourceIds.push(...invalidIds.map((id) => ({
          groupId,
          nodeId,
          paperId: clean(rawGroup?.paperId) || groupId,
          sourceId: id,
        })));
      }
      if (!validIds.length) {
        invalidClaims.push({ groupId, nodeId, sourceIds: invalidIds, reason: 'no_valid_source_ids' });
        continue;
      }
      claims.push({
        dimension: clean(rawClaim?.dimension) || 'other',
        statement: clean(rawClaim?.statement),
        sourceIds: [...new Set(validIds)],
        ...(clean(rawClaim?.condition) ? { condition: clean(rawClaim.condition) } : {}),
        ...(clean(rawClaim?.limit) ? { limit: clean(rawClaim.limit) } : {}),
      });
    }
    if (claims.length) {
      const pageStart = Number.isInteger(Number(rawGroup?.pageStart)) && Number(rawGroup.pageStart) >= 1
        ? Number(rawGroup.pageStart)
        : null;
      const pageEnd = Number.isInteger(Number(rawGroup?.pageEnd)) && Number(rawGroup.pageEnd) >= 1
        ? Number(rawGroup.pageEnd)
        : pageStart;
      groups.push({
        groupId,
        nodeId,
        chapterTitle: clean(rawGroup?.chapterTitle) || clean(rawGroup?.title) || groupId,
        pageStart,
        pageEnd,
        paperId: clean(rawGroup?.paperId) || 'current-document',
        paperTitle: clean(rawGroup?.paperTitle),
        claims,
      });
    }
  }
  return {
    groups,
    papers: groups,
    filteredCount: filteredSourceIds.length,
    filteredSourceIds,
    invalidClaims,
    valid: invalidClaims.every((item) => item.reason !== 'invalid_json_shape'),
  };
}

function parseAndValidateSynthesisMapOutput(rawText, allowedByPaper) {
  const allowed = asAllowedMap(allowedByPaper);
  const parsed = parseJson(rawText);
  if (parsed && !Array.isArray(parsed) && !Array.isArray(parsed.papers) && (Array.isArray(parsed.groups) || Array.isArray(parsed.chapters))) {
    return parseAndValidateSingleDocMapOutput(rawText, allowedByPaper);
  }
  const rawPapers = Array.isArray(parsed) ? parsed : parsed?.papers;
  const papers = [];
  const filteredSourceIds = [];
  const invalidClaims = [];
  if (!Array.isArray(rawPapers)) {
    return { papers: [], filteredCount: 0, filteredSourceIds, invalidClaims: [{ reason: 'invalid_json_shape' }], valid: false };
  }
  for (const rawPaper of rawPapers) {
    const paperId = clean(rawPaper?.paperId);
    if (!paperId) continue;
    const paperAllowed = allowed.get(paperId) ?? new Set();
    const claims = [];
    for (const rawClaim of Array.isArray(rawPaper?.claims) ? rawPaper.claims : []) {
      const ids = Array.isArray(rawClaim?.sourceIds) ? rawClaim.sourceIds.map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase()) : [];
      const validIds = ids.filter((id) => paperAllowed.has(id));
      const invalidIds = ids.filter((id) => !paperAllowed.has(id));
      if (invalidIds.length) {
        filteredSourceIds.push(...invalidIds.map((id) => ({ paperId, sourceId: id })));
      }
      if (!validIds.length) {
        invalidClaims.push({ paperId, sourceIds: invalidIds, reason: 'no_valid_source_ids' });
        continue;
      }
      claims.push({
        dimension: clean(rawClaim?.dimension) || 'other',
        statement: clean(rawClaim?.statement),
        sourceIds: [...new Set(validIds)],
        ...(clean(rawClaim?.condition) ? { condition: clean(rawClaim.condition) } : {}),
        ...(clean(rawClaim?.limit) ? { limit: clean(rawClaim.limit) } : {}),
      });
    }
    if (claims.length) papers.push({ paperId, paperTitle: clean(rawPaper?.paperTitle), claims });
  }
  return {
    papers,
    filteredCount: filteredSourceIds.length,
    filteredSourceIds,
    invalidClaims,
    valid: invalidClaims.every((item) => item.reason !== 'invalid_json_shape'),
  };
}

function flattenMapRecords(mapRecords) {
  const records = Array.isArray(mapRecords)
    ? mapRecords
    : (mapRecords?.groups ?? mapRecords?.papers ?? []);
  const result = [];
  for (const record of records) {
    if (record?.groups) {
      result.push(...flattenMapRecords(record.groups));
      continue;
    }
    if (record?.papers) {
      result.push(...flattenMapRecords(record.papers));
      continue;
    }
    const groupId = clean(record?.groupId) || clean(record?.nodeId);
    const paperId = clean(record?.paperId);
    const ownerId = groupId || paperId;
    if (!ownerId) continue;
    const chapterTitle = clean(record?.chapterTitle);
    const paperTitle = clean(record?.paperTitle);
    for (const claim of Array.isArray(record?.claims) ? record.claims : []) {
      for (const sourceId of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
        result.push({
          ownerId,
          groupId,
          nodeId: clean(record?.nodeId),
          chapterTitle,
          pageStart: record?.pageStart ?? null,
          pageEnd: record?.pageEnd ?? null,
          paperId: paperId || ownerId,
          paperTitle,
          sourceId: String(sourceId).replace(/^\[|\]$/g, '').toUpperCase(),
          claim,
        });
      }
    }
  }
  return result;
}

/** @param {{question?: string; mapRecords?: unknown; responseLanguage?: string; groupingMode?: 'paper' | 'node'}} [options] */
function buildSynthesisReducePrompt(options = {}) {
  const { question, responseLanguage, groupingMode = 'paper' } = options;
  const cleanedQuestion = clean(question);
  if (groupingMode === 'node') {
    return [
      'You are the Reduce stage of a provenance-preserving single long-document chapter-grouped synthesis.',
      `Answer in ${clean(responseLanguage) || 'Simplified Chinese'}.`,
      cleanedQuestion ? `Question: ${cleanedQuestion}` : '',
      'The user message provides JSON with shape {"groups":[{"groupId":"...","nodeId":"...","chapterTitle":"...","pageStart":1,"pageEnd":20,"claims":[{"dimension":"...","statement":"...","sourceIds":["S1"],"condition":"...","limit":"..."}]}],"sourceRegistry":[{"groupId":"...","nodeId":"...","chapterTitle":"...","sourceId":"S1"}]}.',
      'Use only the validated chapter Map records and sourceRegistry provided in the user message. Preserve every [Sn] source mapping and name the owning chapter or section in the same sentence or table row. Do not invent or renumber source IDs. Return a coherent cross-chapter synthesis followed by a concise chapter coverage note.',
    ].filter(Boolean).join('\n');
  }
  return [
    'You are the Reduce stage of a provenance-preserving multi-paper synthesis.',
    `Answer in ${clean(responseLanguage) || 'Simplified Chinese'}.`,
    cleanedQuestion ? `Question: ${cleanedQuestion}` : '',
    'The user message provides JSON with shape {"papers":[{"paperId":"...","paperTitle":"...","claims":[{"dimension":"...","statement":"...","sourceIds":["S1"],"condition":"...","limit":"..."}]}],"sourceRegistry":[{"paperId":"...","paperTitle":"...","sourceId":"S1"}]}.',
    'Use only the validated Map records and sourceRegistry provided in the user message. Preserve every [Sn] source mapping and name the owning paper in the same sentence or table row. Do not invent or renumber source IDs. Return a coherent synthesis followed by a concise coverage note.',
  ].filter(Boolean).join('\n');
}

function formatBackfillRecordLabel(record) {
  if (record.chapterTitle) {
    const pageTag = Number.isInteger(record.pageStart)
      ? (Number.isInteger(record.pageEnd) && record.pageEnd > record.pageStart
        ? ` (pp. ${record.pageStart}-${record.pageEnd})`
        : ` (p. ${record.pageStart})`)
      : '';
    return `${record.chapterTitle}${pageTag} [${record.sourceId}]`;
  }
  return `${record.paperTitle || record.paperId} [${record.sourceId}]`;
}

function verifyAndBackfillSynthesisReduce(reduceText, mapRecords) {
  const text = String(reduceText ?? '').trim();
  const records = flattenMapRecords(mapRecords);
  const knownIds = new Set(records.map((record) => record.sourceId));
  const referencedIds = new Set([...text.matchAll(SOURCE_ID_PATTERN)].map((match) => match[1].toUpperCase()));
  const fabricatedSourceIds = [...referencedIds].filter((id) => !knownIds.has(id));
  const uniqueRecords = [...new Map(records.map((record) => [`${record.ownerId}/${record.sourceId}`, record])).values()];
  const droppedSources = uniqueRecords
    .filter((record) => !referencedIds.has(record.sourceId))
    .map((record) => [record.ownerId, record.sourceId]);
  const appendixParts = [];
  if (droppedSources.length) {
    appendixParts.push(
      '### Provenance coverage appendix',
      'The following validated Map sources were not explicitly cited in the Reduce text:',
      ...uniqueRecords
        .filter((record) => droppedSources.some(([ownerId, sourceId]) => ownerId === record.ownerId && sourceId === record.sourceId))
        .map((record) => `- ${formatBackfillRecordLabel(record)}`),
    );
  }
  if (fabricatedSourceIds.length) {
    appendixParts.push(
      '### Provenance audit warning',
      `The Reduce text cited source IDs that were not registered in Map: ${fabricatedSourceIds.map((id) => `[${id}]`).join(', ')}.`,
    );
  }
  const appendix = appendixParts.length ? `\n\n${appendixParts.join('\n')}` : '';
  const augmentedText = `${text}${appendix}`;
  const totalMapSources = uniqueRecords.length;
  const droppedCount = droppedSources.length;
  const fabricatedCount = fabricatedSourceIds.length;
  const preservedCount = totalMapSources;
  const directFidelityRate = totalMapSources
    ? Math.max(0, totalMapSources - droppedCount) / totalMapSources
    : 0;
  const backfilledCoverageRate = totalMapSources ? preservedCount / totalMapSources : 0;
  return {
    fabricatedSourceIds,
    droppedSources,
    augmentedText,
    provenanceSummary: {
      totalMapSources,
      preservedCount,
      fidelityRate: backfilledCoverageRate,
      directFidelityRate,
      backfilledCoverageRate,
      droppedCount,
      fabricatedCount,
      fabricatedSourceIds,
      droppedSources,
      backfilled: Boolean(appendix || fabricatedSourceIds.length),
    },
  };
}

module.exports = {
  DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET,
  DEFAULT_SINGLE_DOC_PAGE_BAND_SIZE,
  groupSynthesisSourcesByPaper,
  groupSynthesisSourcesByNode,
  shouldUseSynthesisMapReduce,
  buildSynthesisMapPrompt,
  buildSingleDocSynthesisMapPrompt,
  parseAndValidateSynthesisMapOutput,
  parseAndValidateSingleDocMapOutput,
  buildSynthesisReducePrompt,
  verifyAndBackfillSynthesisReduce,
};
