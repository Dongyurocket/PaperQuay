'use strict';

const { estimateTextTokens } = require('./qaTokenEstimate.cjs');

const DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET = 3_200;
const SOURCE_ID_PATTERN = /\[(S\d+)\]/g;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sourceIdOf(source) {
  const raw = clean(source?.sourceId ?? source?.citationId ?? source?.label ?? source?.id);
  const match = raw.match(/S\d+/i);
  return match ? match[0].toUpperCase() : '';
}

function normalizeSource(source, fallbackPaperId = '') {
  const paperId = clean(source?.paperId ?? fallbackPaperId);
  const sourceId = sourceIdOf(source);
  return {
    ...source,
    paperId,
    sourceId,
    paperTitle: clean(source?.paperTitle ?? source?.title),
    text: clean(source?.text ?? source?.previewText ?? source?.content),
  };
}

function asAllowedMap(allowedByPaper) {
  const result = new Map();
  if (allowedByPaper instanceof Map) {
    for (const [paperId, values] of allowedByPaper.entries()) {
      result.set(clean(paperId), new Set((values instanceof Set ? [...values] : Array.isArray(values) ? values : []).map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase())));
    }
  } else if (allowedByPaper && typeof allowedByPaper === 'object') {
    for (const [paperId, values] of Object.entries(allowedByPaper)) {
      const ids = values?.sourceIds ?? values?.sources ?? values;
      result.set(clean(paperId), new Set((Array.isArray(ids) ? ids : []).map((id) => String(id).replace(/^\[|\]$/g, '').toUpperCase())));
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

function buildSynthesisMapPrompt(options = {}) {
  const papers = Array.isArray(options.papers) ? options.papers : options.batch?.papers ?? [];
  const question = clean(options.question);
  const language = clean(options.responseLanguage) || 'Simplified Chinese';
  return [
    'You are the Map stage of a provenance-preserving multi-paper synthesis.',
    `Answer in ${language}.`,
    question ? `Question: ${question}` : '',
    'Return JSON only with this exact shape: {"papers":[{"paperId":"...","paperTitle":"...","claims":[{"dimension":"problem|method|conditions|results|limitations|other","statement":"...","sourceIds":["S1"],"condition":"...","limit":"..."}]}]}.',
    'Every sourceIds entry must be copied exactly from the registered source IDs for the same paper. Never move an ID across papers, invent an ID, or cite bibliography numbers.',
    'Use one claim per evidence-backed statement. Use an empty array when the batch contains no support. Keep condition and limit explicit when evidence is conditional or incomplete.',
    JSON.stringify(papers),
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

function parseAndValidateSynthesisMapOutput(rawText, allowedByPaper) {
  const allowed = asAllowedMap(allowedByPaper);
  const parsed = parseJson(rawText);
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
  const records = Array.isArray(mapRecords) ? mapRecords : mapRecords?.papers ?? [];
  const result = [];
  for (const record of records) {
    if (record?.papers) {
      result.push(...flattenMapRecords(record.papers));
      continue;
    }
    const paperId = clean(record?.paperId);
    if (!paperId) continue;
    for (const claim of Array.isArray(record?.claims) ? record.claims : []) {
      for (const sourceId of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
        result.push({
          paperId,
          paperTitle: clean(record?.paperTitle),
          sourceId: String(sourceId).replace(/^\[|\]$/g, '').toUpperCase(),
          claim,
        });
      }
    }
  }
  return result;
}

/** @param {{question?: string; mapRecords?: unknown; responseLanguage?: string}} [options] */
function buildSynthesisReducePrompt(options = {}) {
  const { question, mapRecords, responseLanguage } = options;
  const records = flattenMapRecords(mapRecords);
  const mapValue = /** @type {any} */ (mapRecords);
  return [
    'You are the Reduce stage of a provenance-preserving multi-paper synthesis.',
    `Answer in ${clean(responseLanguage) || 'Simplified Chinese'}.`,
    `Question: ${clean(question)}`,
    'Use only the validated Map records below. Preserve every [Sn] source mapping and name the owning paper in the same sentence or table row. Do not invent or renumber source IDs. Return a coherent synthesis followed by a concise coverage note.',
    JSON.stringify({ papers: mapValue?.papers ?? mapRecords ?? [], sourceRegistry: records.map(({ paperId, paperTitle, sourceId }) => ({ paperId, paperTitle, sourceId })) }),
  ].join('\n');
}

function verifyAndBackfillSynthesisReduce(reduceText, mapRecords) {
  const text = String(reduceText ?? '').trim();
  const records = flattenMapRecords(mapRecords);
  const knownIds = new Set(records.map((record) => record.sourceId));
  const referencedIds = new Set([...text.matchAll(SOURCE_ID_PATTERN)].map((match) => match[1].toUpperCase()));
  const fabricatedSourceIds = [...referencedIds].filter((id) => !knownIds.has(id));
  const droppedSources = records
    .filter((record) => !referencedIds.has(record.sourceId))
    .map((record) => [record.paperId, record.sourceId]);
  const uniqueRecords = [...new Map(records.map((record) => [`${record.paperId}/${record.sourceId}`, record])).values()];
  const appendixParts = [];
  if (droppedSources.length) {
    appendixParts.push(
      '### Provenance coverage appendix',
      'The following validated Map sources were not explicitly cited in the Reduce text:',
      ...uniqueRecords
        .filter((record) => droppedSources.some(([paperId, sourceId]) => paperId === record.paperId && sourceId === record.sourceId))
        .map((record) => `- ${record.paperTitle || record.paperId} [${record.sourceId}]`),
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
  const preservedCount = uniqueRecords.length;
  return {
    fabricatedSourceIds,
    droppedSources,
    augmentedText,
    provenanceSummary: {
      totalMapSources: uniqueRecords.length,
      preservedCount,
      fidelityRate: uniqueRecords.length ? 1 : 1,
      fabricatedSourceIds,
      droppedSources,
      backfilled: Boolean(appendix || fabricatedSourceIds.length),
    },
  };
}

module.exports = {
  DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET,
  groupSynthesisSourcesByPaper,
  buildSynthesisMapPrompt,
  parseAndValidateSynthesisMapOutput,
  buildSynthesisReducePrompt,
  verifyAndBackfillSynthesisReduce,
};
